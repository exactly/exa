import "../mocks/auth";
import "../mocks/sentry";

import { captureException } from "@sentry/node";
import { Redis } from "ioredis";
import { once } from "node:events";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { env } from "node:process";
import { promisify } from "node:util";
import { parse, parseJson, pipe, string, tuple } from "valibot";
import { hexToBytes, padHex, zeroHash } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";

import deriveAddress from "@exactly/common/deriveAddress";
import chain, { exaAccountFactoryAddress } from "@exactly/common/generated/chain";

import route from "../../api/events";
import database, { credentials } from "../../database";
import authenticate from "../../middleware/auth";
import { drain, emit, listen, subscribe } from "../../utils/events";
import redis from "../../utils/redis";

const app = route({ auth: authenticate("auth", {} as never), database });
const owner = privateKeyToAddress(padHex("0xe7e"));
const account = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner), y: zeroHash });
const other = deriveAddress(exaAccountFactoryAddress, { x: padHex(privateKeyToAddress(padHex("0xe7f"))), y: zeroHash });
const [firstUrl, secondUrl] = parse(pipe(string(), parseJson(), tuple([string(), string()])), env.EVENTS_REDIS_URLS);
const second = new Redis(secondUrl);
const events = listen(JSON.stringify([firstUrl, secondUrl].map((url) => `${url}?connectionName=events-test`)));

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
    await Promise.all(
      [redis, second].map((client) =>
        vi.waitUntil(async () => / name=events-test .*sub=6 /.test(String(await client.client("LIST")))),
      ),
    );
  });

  afterAll(async () => {
    await Promise.all([events.close(), second.quit()]);
  });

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

    emit(redis, account, "proposal", { block: 123n, chainId: chain.id });

    await expect(stream.next()).resolves.toBe("event: proposal\ndata: 123\n\n");
    await stream.close();
  });

  it("sends events of another network without their block", async () => {
    const stream = await open();
    await expect(stream.next()).resolves.toBe("event: ready\ndata: \n\n");

    emit(redis, account, "proposal", { block: 123n, chainId: chain.id + 1 });

    await expect(stream.next()).resolves.toBe("event: proposal\ndata: \n\n");
    await stream.close();
  });

  it("streams the events of every redis", async () => {
    const stream = await open();
    await expect(stream.next()).resolves.toBe("event: ready\ndata: \n\n");

    emit(second, account, "proposal", { block: 5n, chainId: chain.id });
    await expect(stream.next()).resolves.toBe("event: proposal\ndata: 5\n\n");
    emit(redis, account, "proposal", { block: 6n, chainId: chain.id });
    await expect(stream.next()).resolves.toBe("event: proposal\ndata: 6\n\n");
    await stream.close();
  });

  it("starts without a redis that is down and streams its events once it is up", async () => {
    const { port: target } = new URL(secondUrl);
    const down = createServer().listen(0, "localhost");
    await once(down, "listening");
    const { port } = down.address() as AddressInfo;
    await promisify(down.close.bind(down))();
    const emitted = vi.spyOn(Redis.prototype, "emit");
    const late = listen(JSON.stringify([firstUrl, `redis://localhost:${port}`]));
    onTestFinished(async () => {
      emitted.mockRestore();
      await late.close();
    });
    await late.ready;
    await vi.waitUntil(() => emitted.mock.calls.filter(([event]) => event === "error").length > 1);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("events redis unreachable"), {
      level: "error",
    });
    const stream = await open();
    await expect(stream.next()).resolves.toBe("event: ready\ndata: \n\n");

    const sockets: Socket[] = [];
    const up = createServer((socket) => {
      const upstream = connect(Number(target), "localhost");
      sockets.push(socket, upstream);
      socket.pipe(upstream).pipe(socket);
    }).listen(port, "localhost");

    await expect(stream.next()).resolves.toBe("event: ready\ndata: \n\n");
    emit(second, account, "kyc");
    await expect(stream.next()).resolves.toBe("event: kyc\ndata: \n\n");
    await expect(stream.next()).resolves.toBe("event: kyc\ndata: \n\n");
    await stream.close();

    up.close();
    for (const socket of sockets) socket.destroy();
    await vi.waitFor(() => expect(captureException).toHaveBeenCalledTimes(2));
  });

  it.each(["", "invalid", "[]", '[""]', "{}"])("throws when its redis urls are %j", (urls) => {
    expect(() => listen(urls)).toThrow(new Error("invalid events redis urls"));
  });

  it("drops a block that is not a number", async () => {
    const stream = await open();
    await expect(stream.next()).resolves.toBe("event: ready\ndata: \n\n");

    await redis.publish("proposal", JSON.stringify({ account, block: "invalid", chainId: chain.id }));
    emit(redis, account, "proposal", { block: 7n, chainId: chain.id });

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

    emit(redis, account, "pay", { block: 42n, chainId: chain.id, data: pay });

    await expect(stream.next()).resolves.toBe(`event: pay\ndata: ${JSON.stringify({ block: "42", data: pay })}\n\n`);
    await stream.close();
  });

  it("ends the stream when the session expires", async () => {
    const stream = await open({ expires: Date.now() + 100 });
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

  it("ends the earlier stream of the same client", async () => {
    const earlier = await open({ client: "events-client" });
    await expect(earlier.next()).resolves.toBe("event: ready\ndata: \n\n");
    const elsewhere = await open({ client: "events-elsewhere" });
    await expect(elsewhere.next()).resolves.toBe("event: ready\ndata: \n\n");
    const unnamed = await open();
    await expect(unnamed.next()).resolves.toBe("event: ready\ndata: \n\n");

    const later = await open({ client: "events-client" });
    await expect(later.next()).resolves.toBe("event: ready\ndata: \n\n");

    await expect(earlier.next()).resolves.toBeUndefined();
    emit(redis, account, "card");
    await expect(later.next()).resolves.toBe("event: card\ndata: \n\n");
    await expect(elsewhere.next()).resolves.toBe("event: card\ndata: \n\n");
    await expect(unnamed.next()).resolves.toBe("event: card\ndata: \n\n");
    await later.close();
    const reopened = await open({ client: "events-client" });
    await expect(reopened.next()).resolves.toBe("event: ready\ndata: \n\n");
    emit(redis, account, "kyc");
    await expect(reopened.next()).resolves.toBe("event: kyc\ndata: \n\n");
    await expect(elsewhere.next()).resolves.toBe("event: kyc\ndata: \n\n");
    await Promise.all([reopened.close(), elsewhere.close(), unnamed.close()]);
  });

  it("ends a stream whose lookup finishes after a newer one of the same client opened", async () => {
    const findFirst = database.query.credentials.findFirst.bind(database.query.credentials);
    let unlock: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    const lookup = vi
      .spyOn(database.query.credentials, "findFirst")
      .mockImplementationOnce((config) => gate.then(() => findFirst(config)) as never);
    const stale = app.request("/?client=events-race", { headers: { "test-credential-id": "events-test" } });
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce());

    const later = await open({ client: "events-race" });
    await expect(later.next()).resolves.toBe("event: ready\ndata: \n\n");
    unlock?.();
    const response = await stale;

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("");
    emit(redis, account, "ramp");
    await expect(later.next()).resolves.toBe("event: ramp\ndata: \n\n");
    await later.close();
  });

  it("answers no credential to a request with a client", async () => {
    const missing = await app.request("/?client=events-missing", {
      headers: { "test-credential-id": "events-missing" },
    });
    expect(missing.status).toBe(500);
    await expect(missing.json()).resolves.toStrictEqual({ code: "no credential" });
  });

  it("opens a client after a request of it failed its lookup", async () => {
    const error = new Error("database down");
    vi.spyOn(database.query.credentials, "findFirst").mockReturnValueOnce(Promise.reject(error) as never);

    const failed = await app.request("/?client=events-failed", { headers: { "test-credential-id": "events-test" } });

    expect(failed.status).toBe(500);
    const stream = await open({ client: "events-failed" });
    await expect(stream.next()).resolves.toBe("event: ready\ndata: \n\n");
    await stream.close();
  });

  it.each([
    ["empty", "", "must not be empty"],
    ["long", "a".repeat(65), "must be at most 64 characters"],
  ])("returns 400 for an %s client", async (_, client, message) => {
    const response = await app.request(`/?client=${client}`, { headers: { "test-credential-id": "events-test" } });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toStrictEqual({ code: "bad request" });
    expect(captureException).toHaveBeenCalledWith(new Error("bad request"), {
      fingerprint: ["{{ default }}", "bad request"],
      contexts: {
        validation: expect.objectContaining({ success: false, flatten: { nested: { client: [message] } } }) as unknown,
      },
    });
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

async function open({ client, expires }: { client?: string; expires?: number } = {}) {
  const controller = new AbortController();
  const response = await app.request(client === undefined ? "/" : `/?client=${client}`, {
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
