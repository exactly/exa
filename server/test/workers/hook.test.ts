import "../mocks/sentry";

import {
  captureException,
  continueTrace,
  getActiveSpan,
  getClient,
  setUser,
  spanToJSON,
  startSpan,
} from "@sentry/node";
import { Queue, QueueEvents } from "bullmq";
import { createHmac, randomBytes } from "node:crypto";
import { lookup } from "node:dns";
import { Socket } from "node:net";
import { env } from "node:process";
import tls from "node:tls";
import { Agent } from "undici";
import { instance, nonEmpty, object, parse, pipe, string } from "valibot";
import { padHex, zeroAddress, zeroHash } from "viem";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { Address } from "@exactly/common/validation";

import database, { cards, credentials, sources, transactions } from "../../database";
import createPanda from "../../utils/panda";
import redis, { bullmq } from "../../utils/redis";
import createHook from "../../workers/hook/queue";
import hookWorker from "../../workers/hook/worker";
import { connect } from "../../workers/worker";
import { finished, tip } from "../redis";

import type * as P from "../../utils/panda";
import type { Job as Hook } from "../../workers/hook/job";
import type * as C from "@exactly/common/generated/chain";
import type { Event } from "@sentry/node";
import type { JobsOptions } from "bullmq";
import type * as D from "node:dns";
import type * as U from "undici";

const secret = randomBytes(16).toString("hex");
const routedSecret = randomBytes(16).toString("hex");
const redisUrl = parse(pipe(string(), nonEmpty()), env.REDIS_URL);
const hook = createHook(redis);
const queue = new Queue<Hook, void, "hook">("hook", { connection: bullmq });
const events = new QueueEvents("hook", { connection: bullmq, lastEventId: await tip(bullmq, queue) });
const webhooks = new Map<string, unknown>();
const own = new Set<string>();
const traces = new Set<string>();
const unscoped = globalThis.fetch;
const reported: Event[] = [];
getClient()?.on("beforeSendEvent", (event) => {
  if (event.type === undefined) reported.push(event);
});

let worker: ReturnType<typeof hookWorker>;
let connection: ReturnType<typeof connect>;

afterAll(async () => {
  await Promise.all([queue.close(), events.close(), hook.close()]);
  await database.$client.end();
});

describe("hook queue", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("publishes hook jobs", async () => {
    await hook.enqueue(
      {
        account: parse(Address, padHex("0xfab1", { size: 20 })),
        receipt: { blockNumber: 7, chainId: 10, transactionHash: "0x1234" },
      },
      "wk-queue",
    );

    const job = await queue.getJob("wk-queue");
    if (!job) throw new Error("job not found");

    expect(job.id).toBe("wk-queue");
    expect(job.name).toBe("hook");
    expect(job.data).toStrictEqual({
      account: parse(Address, padHex("0xfab1", { size: 20 })),
      receipt: { blockNumber: 7, chainId: 10, transactionHash: "0x1234" },
      sentryBaggage: expect.any(String) as string,
      sentryTrace: expect.any(String) as string,
    });
    expect(job.opts).toStrictEqual({
      attempts: 3,
      backoff: { type: "exponential", delay: 500 },
      jobId: "wk-queue",
      removeOnComplete: true,
      removeOnFail: true,
    });
    await expect(job.getState()).resolves.toBe("waiting");
    expect(startSpan).toHaveBeenCalledWith(
      expect.objectContaining({ name: "hook", op: "queue.publish" }),
      expect.any(Function),
    );
    expect(captureException).not.toHaveBeenCalled();
    await job.remove();
  });

  it("uses more attempts on mainnet", async () => {
    vi.resetModules();
    vi.doMock("@exactly/common/generated/chain", async (importOriginal) => {
      const original = await importOriginal<typeof C>();
      return { ...original, default: { ...original.default, testnet: false } };
    });

    try {
      const { attempts } = await import("../../workers/hook/job");

      expect(attempts).toBe(20);
    } finally {
      vi.doUnmock("@exactly/common/generated/chain");
      vi.resetModules();
    }
  });

  it("propagates queue failures", async () => {
    const error = new Error("queue error");
    vi.spyOn(Queue.prototype, "add").mockRejectedValueOnce(error);

    const result = hook.enqueue({ account: parse(Address, padHex("0xfab1", { size: 20 })) }, "wk-queue-failure");

    await expect(result).rejects.toThrow(error);
    await expect(queue.getJob("wk-queue-failure")).resolves.toBeUndefined();
    expect(captureException).not.toHaveBeenCalled();
  });
});

const panda = createPanda({ key: "panda", url: "https://panda.test" }, { key: "base", url: "https://base.panda.test" });

describe("hook worker", () => {
  beforeAll(async () => {
    await database.transaction(async (tx) => {
      await tx.insert(sources).values([
        {
          id: "webhook-source",
          config: { type: "uphold", webhooks: { sandbox: { url: "https://exa.test", secret } } },
        },
        {
          id: "webhook-multi",
          config: {
            type: "integrator",
            webhooks: {
              sandbox: { url: "https://exa.test", secret },
              routed: {
                url: "https://routed.test",
                secret: routedSecret,
                transaction: { created: "https://routed.test/tx" },
                card: { updated: "https://routed.test/card" },
                user: { updated: "https://routed.test/user" },
              },
            },
          },
        },
        { id: "webhook-broken", config: { type: "uphold" } },
      ]);
      await tx.insert(credentials).values([
        {
          id: "webhook-cred",
          publicKey: new Uint8Array(),
          account: parse(Address, padHex("0xfab1", { size: 20 })),
          factory: zeroAddress,
          pandaId: "webhook-user",
          source: "webhook-source",
        },
        {
          id: "webhook-cred-multi",
          publicKey: new Uint8Array(),
          account: parse(Address, padHex("0xfab2", { size: 20 })),
          factory: zeroAddress,
          pandaId: "webhook-user-multi",
          source: "webhook-multi",
        },
        {
          id: "webhook-cred-broken",
          publicKey: new Uint8Array(),
          account: parse(Address, padHex("0xfab3", { size: 20 })),
          factory: zeroAddress,
          pandaId: "webhook-user-broken",
          source: "webhook-broken",
        },
        {
          id: "webhook-cred-sourceless",
          publicKey: new Uint8Array(),
          account: parse(Address, padHex("0xfab4", { size: 20 })),
          factory: zeroAddress,
          pandaId: "webhook-user-sourceless",
        },
      ]);
      await tx.insert(cards).values([
        { id: "webhook-card", credentialId: "webhook-cred", tenant: "OP", lastFour: "1234" },
        { id: "webhook-card-multi", credentialId: "webhook-cred-multi", tenant: "OP", lastFour: "1235" },
        { id: "webhook-card-broken", credentialId: "webhook-cred-broken", tenant: "OP", lastFour: "1236" },
        { id: "webhook-card-sourceless", credentialId: "webhook-cred-sourceless", tenant: "OP", lastFour: "1237" },
      ]);
    });
    connection = connect(redisUrl);
    worker = hookWorker({ bullmq: connection, database, panda });
    await worker.ready;
  });

  afterAll(async () => {
    await worker.close();
    await connection.quit();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    webhooks.clear();
    own.clear();
    traces.clear();
    mocks.getWebhook.mockReset().mockImplementation((id) => {
      const current = trace();
      if (current && own.has(id)) traces.add(current);
      return Promise.resolve(webhooks.get(id));
    });
    mocks.getBaseWebhook.mockReset().mockImplementation((id) => Promise.resolve(webhooks.get(id)));
  });

  it("delivers transaction created webhooks", async () => {
    transaction("wk-created", { exchangeRate: 1.17 });
    const mockFetch = deliveries().mockImplementation(() => Promise.resolve(new Response("OK")));

    await jobFinished("wk-created");

    expect(mockFetch).toHaveBeenCalledExactlyOnceWith(
      "https://exa.test",
      expect.objectContaining({
        method: "POST",
        redirect: "error",
        dispatcher: expect.any(Agent) as Agent,
        signal: expect.any(AbortSignal) as AbortSignal,
      }),
    );
    const options = mockFetch.mock.calls[0]?.[1];
    const { fetch: deliver } = await vi.importActual<typeof U>("undici");
    const dispatcher = parse(instance(Agent), options?.dispatcher);
    await expect(deliver("https://localhost", { dispatcher })).rejects.toMatchObject({
      cause: { message: "localhost is not public" },
    });
    await expect(deliver("https://[::ffff:127.0.0.1]", { dispatcher })).rejects.toMatchObject({
      cause: { message: "::ffff:7f00:1 is not public" },
    });
    vi.spyOn(tls, "connect").mockImplementation(((parameters: tls.ConnectionOptions) => {
      const socket = new Socket();
      parameters.lookup?.(String(parameters.host), { all: true }, (error, addresses) =>
        socket.destroy(error ?? Object.assign(new Error("dialed"), { addresses })),
      );
      return socket;
    }) as typeof tls.connect);
    vi.mocked(lookup).mockImplementationOnce(((_, __, callback: (error: null, addresses: D.LookupAddress[]) => void) =>
      callback(null, [{ address: "8.8.8.8", family: 4 }])) as typeof lookup);
    await expect(deliver("https://exa.test", { dispatcher })).rejects.toMatchObject({
      cause: { message: "dialed", addresses: [{ address: "8.8.8.8", family: 4 }] },
    });
    await expect(deliver("https://8.8.8.8", { dispatcher })).rejects.toMatchObject({
      cause: { message: "dialed", addresses: [{ address: "8.8.8.8", family: 4 }] },
    });
    vi.mocked(lookup).mockImplementationOnce(((_, __, callback: (error: Error) => void) =>
      callback(Object.assign(new Error("not found"), { code: "ENOTFOUND" }))) as typeof lookup);
    await expect(deliver("https://exa.test", { dispatcher })).rejects.toMatchObject({ cause: { code: "ENOTFOUND" } });
    const headers = parse(object({ Signature: string() }), options?.headers);
    const body = parse(string(), options?.body);
    expect(createHmac("sha256", secret).update(body).digest("hex")).toBe(headers.Signature);
    expect(JSON.parse(body)).toStrictEqual({
      id: "wk-created",
      timestamp: expect.any(String) as string,
      resource: "transaction",
      action: "created",
      body: { id: "tx-wk-created", type: "spend", spend: { ...spend, exchangeRate: 1.17 } },
    });
    expect(webhookLogger).toHaveBeenCalledExactlyOnceWith("%j", expect.objectContaining({ code: 200, response: "OK" }));
    expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: parse(Address, padHex("0xfab1", { size: 20 })) });
    expect(
      vi.mocked(continueTrace).mock.calls.filter(([{ baggage, sentryTrace }]) => !baggage && !sentryTrace),
    ).toStrictEqual([]);
    expect(captures()).toStrictEqual([]);
  });

  it("delivers without exchange rate on matching currencies", async () => {
    transaction("wk-same", { localAmount: 100, localCurrency: "usd" });
    const mockFetch = deliveries().mockImplementation(() => Promise.resolve(Response.json({ code: "ok" })));

    await jobFinished("wk-same");

    const body = parse(string(), mockFetch.mock.calls[0]?.[1]?.body);
    expect(JSON.parse(body)).toStrictEqual({
      id: "wk-same",
      timestamp: expect.any(String) as string,
      resource: "transaction",
      action: "created",
      body: { id: "tx-wk-same", type: "spend", spend: { ...spend, localAmount: 100, localCurrency: "usd" } },
    });
    expect(webhookLogger).toHaveBeenCalledExactlyOnceWith(
      "%j",
      expect.objectContaining({ code: 200, response: { code: "ok" } }),
    );
  });

  it("delivers transaction updated webhooks", async () => {
    transaction("wk-updated", { authorizationUpdateAmount: -2000, exchangeRate: 1.17, status: "reversed" }, "updated");
    const mockFetch = deliveries().mockImplementation(() => Promise.resolve(new Response("OK")));

    await jobFinished("wk-updated");

    const body = parse(string(), mockFetch.mock.calls[0]?.[1]?.body);
    expect(JSON.parse(body)).toStrictEqual({
      id: "wk-updated",
      timestamp: expect.any(String) as string,
      resource: "transaction",
      action: "updated",
      body: {
        id: "tx-wk-updated",
        type: "spend",
        spend: { ...spend, authorizationUpdateAmount: -2000, status: "reversed" },
      },
    });
  });

  it("delivers transaction completed webhooks with receipts", async () => {
    transaction("wk-completed", { exchangeRate: 1.17, status: "completed" }, "completed");
    const mockFetch = deliveries().mockImplementation(() => Promise.resolve(new Response("OK")));

    await jobFinished("wk-completed", undefined, {
      receipt: { blockNumber: 7, chainId: 10, transactionHash: "0x1234" },
    });

    const body = parse(string(), mockFetch.mock.calls[0]?.[1]?.body);
    expect(JSON.parse(body)).toStrictEqual({
      id: "wk-completed",
      timestamp: expect.any(String) as string,
      resource: "transaction",
      action: "completed",
      receipt: { blockNumber: 7, chainId: 10, transactionHash: "0x1234" },
      body: { id: "tx-wk-completed", type: "spend", spend: { ...spend, status: "completed", exchangeRate: 1.17 } },
    });
  });

  it("delivers transactions of cards held by another company user", async () => {
    transaction("wk-company", { userId: "webhook-company-user" });
    const mockFetch = deliveries().mockImplementation(() => Promise.resolve(new Response("OK")));

    await jobFinished("wk-company");

    expect(mockFetch).toHaveBeenCalledExactlyOnceWith("https://exa.test", expect.objectContaining({ method: "POST" }));
    expect(JSON.parse(parse(string(), mockFetch.mock.calls[0]?.[1]?.body))).toStrictEqual({
      id: "wk-company",
      timestamp: expect.any(String) as string,
      resource: "transaction",
      action: "created",
      body: { id: "tx-wk-company", type: "spend", spend },
    });
    expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: parse(Address, padHex("0xfab1", { size: 20 })) });
    expect(captures()).toStrictEqual([]);
  });

  it("fans out to routed and fallback urls", async () => {
    transaction("wk-multi", { cardId: "webhook-card-multi", exchangeRate: 1.17 });
    const mockFetch = deliveries().mockImplementation(() => Promise.resolve(new Response("OK")));

    await jobFinished("wk-multi");

    expect(mockFetch).toHaveBeenCalledTimes(2);
    const sandbox = mockFetch.mock.calls.find(([url]) => url === "https://exa.test");
    const routed = mockFetch.mock.calls.find(([url]) => url === "https://routed.test/tx");
    if (!sandbox || !routed) throw new Error("missing webhook call");
    expect(createHmac("sha256", secret).update(parse(string(), sandbox[1]?.body)).digest("hex")).toBe(
      parse(object({ Signature: string() }), sandbox[1]?.headers).Signature,
    );
    expect(createHmac("sha256", routedSecret).update(parse(string(), routed[1]?.body)).digest("hex")).toBe(
      parse(object({ Signature: string() }), routed[1]?.headers).Signature,
    );
    expect(sandbox[1]?.body).toBe(routed[1]?.body);
    expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: parse(Address, padHex("0xfab2", { size: 20 })) });
  });

  it.each([
    ["active", "ACTIVE"],
    ["locked", "LOCKED"],
    ["canceled", "DELETED"],
    ["notActivated", "INACTIVE"],
  ])("delivers card %s updates", async (status, mapped) => {
    card(`wk-card-${status}`, status);
    const mockFetch = deliveries().mockImplementation(() => Promise.resolve(new Response("OK")));

    await jobFinished(`wk-card-${status}`);

    const body = parse(string(), mockFetch.mock.calls[0]?.[1]?.body);
    expect(JSON.parse(body)).toStrictEqual({
      id: `wk-card-${status}`,
      timestamp: expect.any(String) as string,
      resource: "card",
      action: "updated",
      body: {
        id: "webhook-card",
        last4: "1234",
        limit: { amount: 1_000_000, frequency: "per7DayPeriod" },
        status: mapped,
        tokenWallets: ["Apple"],
      },
    });
  });

  it("routes card updates", async () => {
    card("wk-card-route", "active", { id: "webhook-card-multi" });
    const mockFetch = deliveries().mockImplementation(() => Promise.resolve(new Response("OK")));

    await jobFinished("wk-card-route");

    expect(mockFetch.mock.calls.map(([url]) => url).toSorted()).toStrictEqual([
      "https://exa.test",
      "https://routed.test/card",
    ]);
  });

  it("delivers card updates of cards held by another company user", async () => {
    card("wk-card-company", "active", { userId: "webhook-company-user" });
    const mockFetch = deliveries().mockImplementation(() => Promise.resolve(new Response("OK")));

    await jobFinished("wk-card-company");

    expect(mockFetch).toHaveBeenCalledExactlyOnceWith("https://exa.test", expect.objectContaining({ method: "POST" }));
    expect(JSON.parse(parse(string(), mockFetch.mock.calls[0]?.[1]?.body))).toStrictEqual({
      id: "wk-card-company",
      timestamp: expect.any(String) as string,
      resource: "card",
      action: "updated",
      body: {
        id: "webhook-card",
        last4: "1234",
        limit: { amount: 1_000_000, frequency: "per7DayPeriod" },
        status: "ACTIVE",
        tokenWallets: ["Apple"],
      },
    });
    expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: parse(Address, padHex("0xfab1", { size: 20 })) });
    expect(captures()).toStrictEqual([]);
  });

  it("delivers user updates with credential ids", async () => {
    user("wk-user", "webhook-user");
    const mockFetch = deliveries().mockImplementation(() => Promise.resolve(new Response("OK")));

    await jobFinished("wk-user");

    const body = parse(string(), mockFetch.mock.calls[0]?.[1]?.body);
    expect(JSON.parse(body)).toStrictEqual({
      id: "wk-user",
      timestamp: expect.any(String) as string,
      resource: "user",
      action: "updated",
      body: { credentialId: "webhook-cred", applicationReason: "", applicationStatus: "approved", isActive: true },
    });
  });

  it("reads base program webhooks from the base program", async () => {
    await database.insert(credentials).values({
      id: "webhook-cred-base",
      publicKey: new Uint8Array(),
      account: parse(Address, padHex("0xfab5", { size: 20 })),
      factory: zeroAddress,
      otherPandaId: "webhook-user-base",
      source: "webhook-source",
    });
    user("wk-user-base", "webhook-user-base");
    const mockFetch = vi.spyOn(globalThis, "fetch").mockImplementation(() => Promise.resolve(new Response("OK")));

    await jobFinished("wk-user-base", undefined, { tenant: "BASE" });

    expect(mocks.getBaseWebhook.mock.calls.filter(([id]) => own.has(id))).toStrictEqual([["wk-user-base"]]);
    expect(mocks.getWebhook.mock.calls.filter(([id]) => own.has(id))).toStrictEqual([]);
    const body = parse(string(), mockFetch.mock.calls[0]?.[1]?.body);
    expect(JSON.parse(body)).toStrictEqual({
      id: "wk-user-base",
      timestamp: expect.any(String) as string,
      resource: "user",
      action: "updated",
      body: { credentialId: "webhook-cred-base", applicationReason: "", applicationStatus: "approved", isActive: true },
    });
  });

  it("routes user updates", async () => {
    user("wk-user-route", "webhook-user-multi");
    const mockFetch = deliveries().mockImplementation(() => Promise.resolve(new Response("OK")));

    await jobFinished("wk-user-route");

    expect(mockFetch.mock.calls.map(([url]) => url).toSorted()).toStrictEqual([
      "https://exa.test",
      "https://routed.test/user",
    ]);
  });

  it.each([
    ["wk-reason", "webhook declined"],
    ["wk-tagged-reason", "webhook declined [v3-correlation]"],
  ])("delivers the saved local reason for %s when panda sends %s", async (id, declinedReason) => {
    await database.insert(transactions).values([
      {
        id: `tx-${id}`,
        cardId: "webhook-card",
        hashes: [zeroHash],
        payload: {
          type: "panda",
          bodies: [{ action: "requested", body: { spend: { declinedReason: "frozenCard" } } }],
        },
      },
    ]);
    transaction(id, { declinedReason, status: "declined" });
    const mockFetch = deliveries().mockImplementation(() => Promise.resolve(new Response("OK")));

    await jobFinished(id);

    const body = parse(string(), mockFetch.mock.calls[0]?.[1]?.body);
    expect(JSON.parse(body)).toMatchObject({ body: { spend: { declinedReason: "frozenCard", status: "declined" } } });
  });

  it("hides unmapped local requested reasons behind webhook declined", async () => {
    await database.insert(transactions).values([
      {
        id: "tx-wk-requested-reason",
        cardId: "webhook-card",
        hashes: [zeroHash],
        payload: {
          type: "panda",
          bodies: [{ action: "requested", body: { spend: {} }, reason: "high risk" }],
        },
      },
    ]);
    transaction("wk-requested-reason", { declinedReason: "webhook declined", status: "declined" });
    const mockFetch = deliveries().mockImplementation(() => Promise.resolve(new Response("OK")));

    await jobFinished("wk-requested-reason");

    const body = parse(string(), mockFetch.mock.calls[0]?.[1]?.body);
    expect(JSON.parse(body)).toMatchObject({ body: { spend: { declinedReason: "webhook declined" } } });
  });

  it("keeps webhook declined without a transaction", async () => {
    transaction("wk-no-tx", { declinedReason: "webhook declined", status: "declined" });
    const mockFetch = deliveries().mockImplementation(() => Promise.resolve(new Response("OK")));

    await jobFinished("wk-no-tx");

    const body = parse(string(), mockFetch.mock.calls[0]?.[1]?.body);
    expect(JSON.parse(body)).toMatchObject({ body: { spend: { declinedReason: "webhook declined" } } });
  });

  it("keeps webhook declined without a requested body", async () => {
    await database.insert(transactions).values([
      {
        id: "tx-wk-no-requested",
        cardId: "webhook-card",
        hashes: [zeroHash],
        payload: { type: "panda", bodies: [{ action: "created", body: { spend: {} } }] },
      },
    ]);
    transaction("wk-no-requested", { declinedReason: "webhook declined", status: "declined" });
    const mockFetch = deliveries().mockImplementation(() => Promise.resolve(new Response("OK")));

    await jobFinished("wk-no-requested");

    const body = parse(string(), mockFetch.mock.calls[0]?.[1]?.body);
    expect(JSON.parse(body)).toMatchObject({ body: { spend: { declinedReason: "webhook declined" } } });
  });

  it("keeps other declined reasons", async () => {
    transaction("wk-blocked", { declinedReason: "blocked mcc", status: "declined" });
    const mockFetch = deliveries().mockImplementation(() => Promise.resolve(new Response("OK")));

    await jobFinished("wk-blocked");

    const body = parse(string(), mockFetch.mock.calls[0]?.[1]?.body);
    expect(JSON.parse(body)).toMatchObject({ body: { spend: { declinedReason: "blocked mcc" } } });
  });

  it("skips requested transactions", async () => {
    transaction("wk-requested", {}, "requested");
    const mockFetch = deliveries().mockImplementation(() => Promise.resolve(new Response("OK")));

    await jobFinished("wk-requested");

    expect(mockFetch).not.toHaveBeenCalled();
    expect(setUser).not.toHaveBeenCalled();
    expect(captures()).toStrictEqual([]);
  });

  it("skips disputes", async () => {
    webhooks.set("wk-dispute", {
      id: "wk-dispute",
      requestBody: { resource: "dispute", action: "created", body: { id: "dispute" }, id: "wk-dispute" },
      requestSentAt: "2026-01-01T00:00:00.000Z",
    });
    const mockFetch = deliveries().mockImplementation(() => Promise.resolve(new Response("OK")));

    await jobFinished("wk-dispute");

    expect(mockFetch).not.toHaveBeenCalled();
    expect(setUser).not.toHaveBeenCalled();
    expect(captures()).toStrictEqual([]);
  });

  it("skips companies", async () => {
    webhooks.set("wk-company", {
      id: "wk-company",
      requestBody: { resource: "company", action: "updated", body: { id: "company" }, id: "wk-company" },
      requestSentAt: "2026-01-01T00:00:00.000Z",
    });
    const mockFetch = deliveries().mockImplementation(() => Promise.resolve(new Response("OK")));

    await jobFinished("wk-company");

    expect(mockFetch).not.toHaveBeenCalled();
    expect(setUser).not.toHaveBeenCalled();
    expect(captures()).toStrictEqual([]);
  });

  it("skips transfers", async () => {
    webhooks.set("wk-transfer", {
      id: "wk-transfer",
      requestBody: {
        resource: "transactionTransfer",
        action: "completed",
        body: {
          id: "transfer",
          transfer: { source: { amount: "1", currency: "usd" }, destination: { currency: "usdc" }, status: "settled" },
        },
        id: "wk-transfer",
      },
      requestSentAt: "2026-01-01T00:00:00.000Z",
    });
    const mockFetch = vi.spyOn(globalThis, "fetch").mockImplementation(() => Promise.resolve(new Response("OK")));

    await jobFinished("wk-transfer");

    expect(mockFetch).not.toHaveBeenCalled();
    expect(setUser).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("skips card notifications", async () => {
    webhooks.set("wk-notification", {
      id: "wk-notification",
      requestBody: {
        id: "wk-notification",
        resource: "card",
        action: "notification",
        body: {
          id: "notification",
          card: { id: "card-1", userId: "webhook-user" },
          tokenWallet: "Apple",
          reasonCode: "PROVISIONING_DECLINED",
        },
      },
      requestSentAt: "2026-01-01T00:00:00.000Z",
    });
    const mockFetch = deliveries().mockImplementation(() => Promise.resolve(new Response("OK")));

    await jobFinished("wk-notification");

    expect(mockFetch).not.toHaveBeenCalled();
    expect(setUser).not.toHaveBeenCalled();
    expect(captures()).toStrictEqual([]);
  });

  it("skips unknown cards", async () => {
    transaction("wk-ghost", { cardId: "webhook-ghost" });
    const mockFetch = deliveries().mockImplementation(() => Promise.resolve(new Response("OK")));

    await jobFinished("wk-ghost");

    expect(mockFetch).not.toHaveBeenCalled();
    expect(setUser).not.toHaveBeenCalled();
    expect(captures()).toStrictEqual([]);
  });

  it("skips unknown users", async () => {
    user("wk-ghost-user", "webhook-ghost");
    const mockFetch = deliveries().mockImplementation(() => Promise.resolve(new Response("OK")));

    await jobFinished("wk-ghost-user");

    expect(mockFetch).not.toHaveBeenCalled();
    expect(setUser).not.toHaveBeenCalled();
    expect(captures()).toStrictEqual([]);
  });

  it("skips sourceless users", async () => {
    transaction("wk-sourceless", { cardId: "webhook-card-sourceless" });
    const mockFetch = deliveries().mockImplementation(() => Promise.resolve(new Response("OK")));

    await jobFinished("wk-sourceless");

    expect(mockFetch).not.toHaveBeenCalled();
    expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: parse(Address, padHex("0xfab4", { size: 20 })) });
    expect(captures()).toStrictEqual([]);
  });

  it("fails without retries on invalid job data", async () => {
    const result = jobFinished("wk-bad-data", { attempts: 2, backoff: { type: "fixed", delay: 1 } }, {
      receipt: "bad",
    } as unknown as Hook);

    await expect(result).rejects.toBeDefined();
    expect(mocks.getWebhook).not.toHaveBeenCalledWith("wk-bad-data");
    expect(captures()).toStrictEqual([
      [
        expect.objectContaining({
          name: "UnrecoverableError",
          cause: expect.objectContaining({ name: "ValiError" }) as unknown,
        }),
        expect.objectContaining({ level: "fatal", fingerprint: ["{{ default }}", "hook.exhausted"] }),
      ],
    ]);
  });

  it("fails without retries on invalid configs", async () => {
    transaction("wk-bad-config", { cardId: "webhook-card-broken" });
    const mockFetch = deliveries().mockImplementation(() => Promise.resolve(new Response("OK")));

    const result = jobFinished("wk-bad-config", { attempts: 2, backoff: { type: "fixed", delay: 1 } });

    await expect(result).rejects.toBeDefined();
    expect(mockFetch).not.toHaveBeenCalled();
    expect(setUser).toHaveBeenCalledWith({ id: parse(Address, padHex("0xfab3", { size: 20 })) });
    expect(captures()).toStrictEqual([
      [
        expect.objectContaining({
          name: "UnrecoverableError",
          cause: expect.objectContaining({ name: "ValiError" }) as unknown,
        }),
        expect.objectContaining({ level: "fatal", fingerprint: ["{{ default }}", "hook.exhausted"] }),
      ],
    ]);
  });

  it("fails without retries on invalid webhook bodies", async () => {
    webhooks.set("wk-bad-body", {
      id: "wk-bad-body",
      requestBody: {
        id: "wk-bad-body",
        resource: "card",
        action: "updated",
        body: {
          id: "webhook-card",
          userId: "webhook-user",
          limit: { amount: 1, frequency: "per7DayPeriod" },
          status: "active",
        },
      },
      requestSentAt: "2026-01-01T00:00:00.000Z",
    });
    const mockFetch = deliveries().mockImplementation(() => Promise.resolve(new Response("OK")));

    const result = jobFinished("wk-bad-body", { attempts: 2, backoff: { type: "fixed", delay: 1 } });

    await expect(result).rejects.toBeDefined();
    expect(mockFetch).not.toHaveBeenCalled();
    expect(captures()).toStrictEqual([
      [
        expect.objectContaining({
          name: "UnrecoverableError",
          cause: expect.objectContaining({ name: "ValiError" }) as unknown,
        }),
        expect.objectContaining({ level: "fatal", fingerprint: ["{{ default }}", "hook.exhausted"] }),
      ],
    ]);
  });

  it("retries failed deliveries", async () => {
    transaction("wk-retry", {});
    const mockFetch = deliveries()
      .mockImplementationOnce(() => Promise.resolve(new Response("oops", { status: 500 })))
      .mockImplementation(() => Promise.resolve(new Response("OK")));

    await jobFinished("wk-retry", { attempts: 2, backoff: { type: "fixed", delay: 1 } });

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(webhookLogger).toHaveBeenCalledWith("%j", expect.objectContaining({ code: 500, response: "oops" }));
    expect(captures()).toStrictEqual([]);
  });

  it("captures terminal delivery failures", async () => {
    const account = parse(Address, padHex("0xfab1", { size: 20 }));
    transaction("wk-terminal", {});
    deliveries().mockImplementation(() => Promise.resolve(Response.json({ code: "err" }, { status: 500 })));

    const result = jobFinished(
      "wk-terminal",
      { removeOnFail: false },
      { account, sentryTrace: "fedcba9876543210fedcba9876543210-fedcba9876543210-1" }, // cspell:ignore fedcba
    );

    await expect(result).rejects.toThrow("webhook failed");
    await expect(queue.getJobState("wk-terminal")).resolves.toBe("failed");
    const job = await queue.getJob("wk-terminal");
    if (!job) throw new Error("job not found");
    expect(job.failedReason).toBe("webhook failed");
    expect(webhookLogger).toHaveBeenCalledExactlyOnceWith(
      "%j",
      expect.objectContaining({ code: 500, response: { code: "err" } }),
    );
    expect(captures()).toStrictEqual([
      [
        expect.objectContaining({ message: "webhook failed" }),
        {
          level: "fatal",
          fingerprint: ["{{ default }}", "hook.exhausted"],
          tags: { queue: "hook", job: "hook" },
          extra: { attempts: 1, id: "wk-terminal" },
        },
      ],
    ]);
    const event = await vi.waitUntil(() => reported.find(({ extra }) => extra?.id === "wk-terminal"));
    expect(event.user).toStrictEqual({ id: account });
    expect(event.contexts?.trace).toStrictEqual({
      data: { "thread.id": expect.any(String) as unknown, "thread.name": expect.any(String) as unknown },
      parent_span_id: expect.stringMatching(/^[\da-f]{16}$/) as unknown,
      span_id: expect.stringMatching(/^[\da-f]{16}$/) as unknown,
      trace_id: "fedcba9876543210fedcba9876543210",
    });
    await job.remove();
  });

  it("delivers remaining targets on partial failures", async () => {
    transaction("wk-partial", { cardId: "webhook-card-multi" });
    const routed = vi
      .fn<() => Promise<Response>>()
      .mockImplementationOnce(() => Promise.resolve(new Response("oops", { status: 500 })))
      .mockImplementation(() => Promise.resolve(new Response("OK")));
    const mockFetch = deliveries().mockImplementation((url) =>
      url === "https://routed.test/tx" ? routed() : Promise.resolve(new Response("OK")),
    );

    await jobFinished("wk-partial", { attempts: 2, backoff: { type: "fixed", delay: 1 } });

    expect(mockFetch.mock.calls.map(([url]) => url).toSorted()).toStrictEqual([
      "https://exa.test",
      "https://routed.test/tx",
      "https://routed.test/tx",
    ]);
    expect(webhookLogger).toHaveBeenCalledWith("%j", expect.objectContaining({ code: 500, response: "oops" }));
    expect(captures()).toStrictEqual([]);
  });

  it("logs delivery errors", async () => {
    transaction("wk-error", {});
    deliveries().mockRejectedValue(new Error("boom"));

    const result = jobFinished("wk-error");

    await expect(result).rejects.toThrow("webhook failed");
    expect(webhookLogger).toHaveBeenCalledExactlyOnceWith("%j", expect.objectContaining({ error: "boom" }));
  });

  it("skips logging non-error delivery failures", async () => {
    transaction("wk-non-error", {});
    deliveries().mockRejectedValue("boom");

    const result = jobFinished("wk-non-error");

    await expect(result).rejects.toThrow("webhook failed");
    expect(webhookLogger).not.toHaveBeenCalled();
  });

  it("continues sentry traces", async () => {
    transaction("wk-trace", {});
    deliveries().mockImplementation(() => Promise.resolve(new Response("OK")));

    await jobFinished("wk-trace", undefined, { sentryBaggage: "baggage", sentryTrace: "trace" });

    expect(continueTrace).toHaveBeenCalledWith({ sentryTrace: "trace", baggage: "baggage" }, expect.any(Function));
  });

  it("captures worker errors", () => {
    const error = new Error("worker error");
    const before = vi.mocked(captureException).mock.calls.length;

    worker.queue.emit("error", error);

    expect(vi.mocked(captureException).mock.calls.slice(before)).toStrictEqual([
      [error, { level: "error", tags: { queue: "hook" } }],
    ]);
  });

  it("captures failed events without a job", async () => {
    const error = new Error("failed event error");
    const before = vi.mocked(captureException).mock.calls.length;

    worker.queue.emit("failed", undefined, error, "active");

    expect(vi.mocked(captureException).mock.calls.slice(before)).toStrictEqual([
      [
        error,
        {
          level: "fatal",
          fingerprint: ["{{ default }}", "hook.exhausted"],
          tags: { queue: "hook", job: undefined },
          extra: { attempts: undefined, id: undefined },
        },
      ],
    ]);
    const event = await vi.waitUntil(() =>
      reported.find(({ exception }) => exception?.values?.[0]?.value === "failed event error"),
    );
    expect(event.user).toBeUndefined();
  });
});

const spend = {
  amount: 100,
  currency: "usd",
  cardId: "webhook-card",
  localAmount: 85,
  localCurrency: "eur",
  merchantCountry: "AR",
  merchantCategoryCode: "5411",
  merchantName: "merchant",
  authorizedAt: "2026-01-01T00:00:00.000Z",
  status: "pending",
};

const mocks = vi.hoisted(() => ({
  getBaseWebhook: vi.fn<(id: string) => Promise<unknown>>(),
  getWebhook: vi.fn<(id: string) => Promise<unknown>>(),
}));

vi.mock("../../utils/panda", async (importOriginal) => {
  const original = await importOriginal<typeof P>();
  return {
    ...original,
    default: ((...options) => {
      const programs = original.default(...options);
      Object.assign(programs.program("BASE"), { getWebhook: mocks.getBaseWebhook });
      return { ...programs, getWebhook: mocks.getWebhook };
    }) as typeof original.default,
  };
});

vi.mock("node:dns", async (importOriginal) => {
  const dns = await importOriginal<typeof D>();
  return { ...dns, lookup: vi.fn(dns.lookup) };
});

vi.mock("undici", async (importOriginal) => ({
  ...(await importOriginal<typeof U>()),
  fetch: (...parameters: Parameters<typeof fetch>) => fetch(...parameters),
}));

const webhookLogger = vi.hoisted(() => vi.fn());

vi.mock("debug", () => ({
  default: vi.fn((namespace: string) => (namespace === "exa:webhook" ? webhookLogger : vi.fn())),
}));

function transaction(id: string, override: Record<string, unknown>, action = "created") {
  webhooks.set(id, {
    id,
    requestBody: {
      id,
      resource: "transaction",
      action,
      body: { id: `tx-${id}`, type: "spend", spend: { ...spend, userId: "webhook-user", ...override } },
    },
    requestSentAt: "2026-01-01T00:00:00.000Z",
  });
}

function card(id: string, status: string, override: Record<string, unknown> = {}) {
  webhooks.set(id, {
    id,
    requestBody: {
      id,
      resource: "card",
      action: "updated",
      body: {
        id: "webhook-card",
        userId: "webhook-user",
        last4: "1234",
        limit: { amount: 1_000_000, frequency: "per7DayPeriod" },
        status,
        tokenWallets: ["Apple"],
        ...override,
      },
    },
    requestSentAt: "2026-01-01T00:00:00.000Z",
  });
}

function user(id: string, pandaId: string) {
  webhooks.set(id, {
    id,
    requestBody: {
      id,
      resource: "user",
      action: "updated",
      body: { id: pandaId, applicationReason: "", applicationStatus: "approved", isActive: true },
    },
    requestSentAt: "2026-01-01T00:00:00.000Z",
  });
}

function trace() {
  const span = getActiveSpan();
  return span && spanToJSON(span).trace_id;
}

function deliveries() {
  const delivered = vi.fn<typeof globalThis.fetch>();
  vi.spyOn(globalThis, "fetch").mockImplementation((...parameters) => {
    const current = trace();
    return current && traces.has(current) ? delivered(...parameters) : unscoped(...parameters);
  });
  return delivered;
}

function captures() {
  return vi
    .mocked(captureException)
    .mock.calls.filter(([, context]) =>
      own.has(String((context as undefined | { extra?: { id?: string } })?.extra?.id)),
    );
}

async function jobFinished(id: string, options?: JobsOptions, data: Partial<Hook> = {}) {
  own.add(id);
  const result = finished(events, id);
  await queue.add(
    "hook",
    { account: parse(Address, padHex("0xfab1", { size: 20 })), ...data },
    {
      attempts: 1,
      jobId: id,
      removeOnComplete: true,
      removeOnFail: true,
      ...options,
    },
  );
  await result.catch(async (error: unknown) => {
    await vi.waitUntil(() => captures().length > 0);
    throw error;
  });
}
