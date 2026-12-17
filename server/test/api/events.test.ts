import "../mocks/auth";
import "../mocks/sentry";

import { captureException } from "@sentry/node";
import { hexToBytes, padHex, zeroHash } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";

import deriveAddress from "@exactly/common/deriveAddress";
import { exaAccountFactoryAddress } from "@exactly/common/generated/chain";

import route from "../../api/events";
import database, { credentials } from "../../database";
import authenticate from "../../middleware/auth";
import { drain, emit, listen, subscribe } from "../../utils/events";
import redis from "../../utils/redis";

const app = route({ auth: authenticate("auth"), database });
const owner = privateKeyToAddress(padHex("0xe7e"));
const account = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner), y: zeroHash });
const other = deriveAddress(exaAccountFactoryAddress, { x: padHex(privateKeyToAddress(padHex("0xe7f"))), y: zeroHash });
const source = redis.duplicate({ connectionName: "events-test" });
const events = listen(source);

describe("events api", () => {
  beforeAll(async () => {
    await database.insert(credentials).values([
      {
        id: "events-test",
        publicKey: new Uint8Array(hexToBytes(owner)),
        account,
        factory: exaAccountFactoryAddress,
      },
    ]);
    await events.ready;
  });

  afterAll(() => Promise.all([events.close(), source.quit()]));

  it("returns 401 without credential", async () => {
    const response = await app.request("/");

    expect(response.status).toBe(401);
  });

  it("returns 500 for no credential", async () => {
    const response = await app.request("/", { headers: { "test-credential-id": "events-missing" } });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toStrictEqual({ code: "no credential" });
  });

  it.each(["activity", "card", "kyc", "pay", "proposal", "ramp"] as const)(
    "streams %s events of the account only",
    async (kind) => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const stream = await open();
      await expect(stream.next()).resolves.toBe("event: ready\ndata: \n\n");
      let unsubscribe: (() => void) | undefined;
      const delivered = new Promise<void>((resolve) => {
        unsubscribe = subscribe(
          account,
          () => resolve(),
          () => undefined,
        );
      });

      await redis.publish(kind, "invalid");
      await redis.publish("other", account);
      emit(redis, other, kind);
      emit(redis, account, kind);
      await delivered;
      unsubscribe?.();
      await new Promise((resolve) => setImmediate(resolve));
      vi.advanceTimersByTime(30_000);

      await expect(stream.next()).resolves.toBe(`event: ${kind}\ndata: \n\n`);
      await expect(stream.next()).resolves.toBe(": \n\n");
      await stream.close();
    },
  );

  it("sends the block number of proposal events", async () => {
    const stream = await open();
    await expect(stream.next()).resolves.toBe("event: ready\ndata: \n\n");

    emit(redis, account, "proposal", { block: 123n });

    await expect(stream.next()).resolves.toBe("event: proposal\ndata: 123\n\n");
    await stream.close();
  });

  it("drops a block that is not a number", async () => {
    const stream = await open();
    await expect(stream.next()).resolves.toBe("event: ready\ndata: \n\n");

    await redis.publish("proposal", JSON.stringify({ account, block: "invalid" }));
    emit(redis, account, "proposal", { block: 7n });

    await expect(stream.next()).resolves.toBe("event: proposal\ndata: 7\n\n");
    await stream.close();
  });

  it("sends the data of pay events", async () => {
    const stream = await open();
    await expect(stream.next()).resolves.toBe("event: ready\ndata: \n\n");
    const pay = { userOpHash: padHex("0xab", { size: 32 }), id: "synthetic", status: "COMPLETED" } as const;

    emit(redis, account, "pay", { data: pay });

    await expect(stream.next()).resolves.toBe(`event: pay\ndata: ${JSON.stringify({ data: pay })}\n\n`);
    await stream.close();
  });

  it("sends the block of an event with its data", async () => {
    const stream = await open();
    await expect(stream.next()).resolves.toBe("event: ready\ndata: \n\n");
    const pay = { userOpHash: padHex("0xcd", { size: 32 }), status: "REFUNDING" } as const;

    emit(redis, account, "pay", { block: 42n, data: pay });

    await expect(stream.next()).resolves.toBe(`event: pay\ndata: ${JSON.stringify({ block: "42", data: pay })}\n\n`);
    await stream.close();
  });

  it("ends the stream when the session expires", async () => {
    const stream = await open(Date.now() + 100);
    await expect(stream.next()).resolves.toBe("event: ready\ndata: \n\n");

    await expect(stream.next()).resolves.toBeUndefined();
  });

  it("ends the stream after its lifetime", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
    onTestFinished(() => {
      random.mockRestore();
      vi.useRealTimers();
    });
    const stream = await open();
    await expect(stream.next()).resolves.toBe("event: ready\ndata: \n\n");

    vi.advanceTimersByTime(269_999);
    emit(redis, account, "pay");

    await expect(stream.next()).resolves.toBe("event: pay\ndata: \n\n");
    vi.advanceTimersByTime(1);
    await expect(stream.next()).resolves.toBeUndefined();
    expect(random).toHaveBeenCalled();
  });

  it("sends a ready event after the subscriber reconnects", async () => {
    const stream = await open();
    await expect(stream.next()).resolves.toBe("event: ready\ndata: \n\n");

    const clients = (await redis.client("LIST")) as string;
    const [, id] = /^id=(\d+) .*name=events-test .*sub=6 /m.exec(clients) ?? [];
    if (!id) throw new Error("missing subscriber");
    await redis.client("KILL", "ID", id);

    await expect(stream.next()).resolves.toBe("event: ready\ndata: \n\n");
    await expect(redis.client("LIST")).resolves.toMatch(/ name=events-test .*sub=6 /);
    emit(redis, account, "pay");
    await expect(stream.next()).resolves.toBe("event: pay\ndata: \n\n");
    await stream.close();
  });

  it("ends the stream when its request aborts", async () => {
    const stream = await open();
    await expect(stream.next()).resolves.toBe("event: ready\ndata: \n\n");

    stream.abort();

    await expect(stream.next()).resolves.toBeUndefined();
  });

  it("ends streams of requests aborted before they open", async () => {
    const controller = new AbortController();
    const request = app.request("/", { headers: { "test-credential-id": "events-test" }, signal: controller.signal });
    controller.abort();
    const response = await request;

    await expect(response.text()).resolves.toBe("");
  });

  it("reports publish failures", async () => {
    const error = new Error("redis down");
    vi.spyOn(redis, "publish").mockRejectedValueOnce(error);

    emit(redis, account, "pay");

    await vi.waitFor(() => expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" }));
  });

  it("keeps idle streams open", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const stream = await open();
    await expect(stream.next()).resolves.toBe("event: ready\ndata: \n\n");

    vi.advanceTimersByTime(30_000);

    await expect(stream.next()).resolves.toBe(": \n\n");
    await stream.close();
  });

  it("ends open streams on drain and refuses new ones", async () => {
    const stream = await open();
    await expect(stream.next()).resolves.toBe("event: ready\ndata: \n\n");

    drain();

    await expect(stream.next()).resolves.toBeUndefined();
    const refused = await open();
    await expect(refused.next()).resolves.toBeUndefined();
  });
});

async function open(expires?: number) {
  const controller = new AbortController();
  const response = await app.request("/", {
    headers: {
      "test-credential-id": "events-test",
      ...(expires === undefined ? {} : { "test-credential-expires": String(expires) }),
    },
    signal: controller.signal,
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  if (!response.body) throw new Error("no body");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  return {
    next: () => reader.read().then(({ value }) => value),
    abort: () => controller.abort(),
    close: () => {
      controller.abort();
      return reader.cancel();
    },
  };
}
