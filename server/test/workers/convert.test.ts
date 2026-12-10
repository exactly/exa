import sendPushNotificationMock from "../mocks/onesignal";
import "../mocks/sentry";

import { captureException } from "@sentry/node";
import { Queue, QueueEvents } from "bullmq";
import { v5 } from "uuid";
import { padHex } from "viem";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import t, { f } from "../../i18n";
import createOnesignal from "../../utils/onesignal";
import createManteca from "../../utils/ramps/manteca";
import { bullmq } from "../../utils/redis";
import createConvert from "../../workers/convert/queue";
import convertWorker from "../../workers/convert/worker";
import { finished, tip } from "../redis";

import type { Job as Convert } from "../../workers/convert/job";
import type { Address } from "@exactly/common/validation";
import type { JobsOptions } from "bullmq";

const account = padHex("0xc0de", { size: 20 }) as Address;
const manteca = createManteca("manteca", "https://manteca.test");
const onesignal = createOnesignal("onesignal");
const convert = createConvert(bullmq);
const queue = new Queue<Convert, void, "convert">("convert", { connection: bullmq });
const events = new QueueEvents("convert", { connection: bullmq, lastEventId: await tip(bullmq, queue) });
const deposit = {
  account,
  amount: "1000",
  asset: "ARS",
  id: "deposit123",
  kind: "deposit",
  userNumberId: "456",
} as const satisfies Omit<Convert, "sentryBaggage" | "sentryTrace">;
let worker: ReturnType<typeof convertWorker>;

beforeEach(() => {
  vi.restoreAllMocks();
  vi.mocked(captureException).mockClear();
  sendPushNotificationMock.mockReset().mockResolvedValue({});
});

afterAll(async () => {
  await Promise.all([queue.close(), events.close(), convert.close()]);
});

describe("convert queue", () => {
  it("retries a held deposit an hour later", async () => {
    await expect(convert.enqueue(deposit)).resolves.toBeUndefined();

    const job = await queue.getJob("deposit-deposit123");
    if (!job) throw new Error("job not found");
    expect(job.data).toStrictEqual({
      ...deposit,
      sentryBaggage: expect.any(String) as string,
      sentryTrace: expect.any(String) as string,
    });
    expect(job.opts).toMatchObject({
      attempts: 7 * 24,
      backoff: { type: "fixed", delay: 3_600_000 },
      delay: 3_600_000,
      jobId: "deposit-deposit123",
    });
    await expect(job.getState()).resolves.toBe("delayed");
    await job.remove();
  });
});

describe("convert worker", () => {
  beforeAll(async () => {
    worker = convertWorker({ bullmq, manteca, onesignal });
    await worker.ready;
  });

  afterAll(async () => {
    await worker.close();
  });

  it("converts the held balance once manteca accepts it and tells the user", async () => {
    const convertBalance = vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValueOnce("1500");

    await run("convert-released");

    expect(convertBalance).toHaveBeenCalledExactlyOnceWith("456", "ARS", { skipEmpty: true });
    expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
      userId: account,
      headings: t("Deposited funds"),
      contents: t("{{amount}} {{asset}} deposited", { amount: f("1500"), asset: "ARS" }),
      idempotencyKey: v5("https://exact.ly/manteca-deposit/deposit123/released", v5.URL),
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["the balance is already converted", () => Promise.resolve<string | undefined>(undefined)], // eslint-disable-line unicorn/no-useless-undefined -- skipped conversion resolves undefined
    ["the balance is below the minimum", () => Promise.reject(new Error("invalid order size"))],
  ])("ends without a push when %s", async (_, outcome) => {
    vi.spyOn(manteca, "convertBalanceToUsdc").mockImplementationOnce(outcome);

    await run(`convert-${_.replaceAll(" ", "-")}`);

    expect(sendPushNotificationMock).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each(["blocked uif", "user needs extra doc"])("retries while manteca still answers %s", async (reason) => {
    vi.spyOn(manteca, "convertBalanceToUsdc").mockRejectedValue(new Error(reason));

    await expect(run(`convert-${reason.replaceAll(" ", "-")}`, { attempts: 2, backoff: 0 })).rejects.toThrow(reason);

    await vi.waitUntil(() => vi.mocked(captureException).mock.calls.length > 0);
    expect(manteca.convertBalanceToUsdc).toHaveBeenCalledTimes(2);
    expect(sendPushNotificationMock).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledWith(new Error(reason), {
      level: "error",
      fingerprint: ["manteca-held-unconverted"],
      contexts: { deposit: { id: "deposit123", amount: "1000", asset: "ARS", attempts: 2 } },
      tags: { queue: "convert" },
    });
  });

  it("keeps the conversion when the push fails", async () => {
    vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValueOnce("1500");
    const error = new Error("push failed");
    sendPushNotificationMock.mockRejectedValueOnce(error);

    await run("convert-push-failed");

    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
  });
});

async function run(id: string, options?: JobsOptions) {
  const result = finished(events, id);
  await queue.add("convert", deposit, {
    attempts: 1,
    jobId: id,
    removeOnComplete: true,
    removeOnFail: true,
    ...options,
  });
  await result;
}
