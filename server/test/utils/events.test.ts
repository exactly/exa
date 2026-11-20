import "../mocks/sentry";

import { captureException } from "@sentry/node";
import { Redis } from "ioredis";
import { env } from "node:process";
import { parse } from "valibot";
import { padHex, toHex } from "viem";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";

import { Address } from "@exactly/common/validation";

import { emit, listen, publisher, subscribe, type Kind } from "../../utils/events";

const account = parse(Address, padHex("0xe7e473", { size: 20 }));
if (!env.REDIS_URL) throw new Error("missing redis url");
const redis = new Redis(env.REDIS_URL, { connectionName: "events" });

describe("events", () => {
  let events: ReturnType<typeof listen>;
  let subscriber: Redis;

  beforeAll(async () => {
    publisher(redis);
    const duplicate = redis.duplicate.bind(redis);
    vi.spyOn(redis, "duplicate").mockImplementationOnce((options) => (subscriber = duplicate(options)));
    events = listen(redis);
    await events.ready;
  });

  afterAll(async () => {
    await events.close();
    await redis.quit();
  });

  it("delivers events through redis", async () => {
    const listener = vi.fn<(kind: Kind) => void>();
    onTestFinished(subscribe(account, listener, () => undefined) ?? (() => undefined));

    emit(account, "card");

    await vi.waitFor(() => expect(listener).toHaveBeenCalledWith("card"));
  });

  it("ignores malformed notifications", async () => {
    const listener = vi.fn<(kind: Kind) => void>();
    onTestFinished(subscribe(account, listener, () => undefined) ?? (() => undefined));

    await redis.publish("events", `unknown:${account}`);
    await redis.publish("events", "card:0xbad");
    emit(account, "kyc");

    await vi.waitFor(() => expect(listener).toHaveBeenCalledWith("kyc"));
    expect(listener).toHaveBeenCalledOnce();
  });

  it("ends open streams when the connection drops", async () => {
    const end = vi.fn();
    const unsubscribe = subscribe(account, vi.fn(), end);
    onTestFinished(unsubscribe ?? (() => undefined));
    const listener = vi.fn<(kind: Kind) => void>();
    onTestFinished(subscribe(account, listener, () => undefined) ?? (() => undefined));

    const clients = String(await redis.call("CLIENT", "LIST", "TYPE", "pubsub"));
    const id = /id=(\d+) .*name=events /.exec(clients)?.[1];
    if (!id) throw new Error("missing subscriber");
    await redis.call("CLIENT", "KILL", "ID", id);

    await vi.waitFor(() => expect(end).toHaveBeenCalledOnce());
    await vi.waitFor(async () => {
      emit(account, "ramp");
      await vi.waitFor(() => expect(listener).toHaveBeenCalledWith("ramp"), { timeout: 200 });
    });
  });

  it("refuses streams until the subscriber is back", async () => {
    const end = vi.fn();
    onTestFinished(subscribe(account, vi.fn(), end) ?? (() => undefined));

    subscriber.disconnect();

    await vi.waitFor(() => expect(end).toHaveBeenCalledOnce());
    expect(subscribe(account, vi.fn(), vi.fn())).toBeUndefined();

    await subscriber.connect();
    const listener = vi.fn<(kind: Kind) => void>();
    await vi.waitFor(() => {
      const unsubscribe = subscribe(account, listener, () => undefined);
      expect(unsubscribe).toBeDefined();
      onTestFinished(unsubscribe ?? (() => undefined));
    });
    emit(account, "ramp");

    await vi.waitFor(() => expect(listener).toHaveBeenCalledExactlyOnceWith("ramp"));
  });

  it("backs off while subscribing again fails", async () => {
    const error = new Error("denied");
    vi.spyOn(subscriber, "subscribe").mockRejectedValueOnce(error).mockRejectedValueOnce(error);
    const timeout = vi.spyOn(globalThis, "setTimeout");

    subscriber.disconnect(true);

    await vi.waitFor(() => expect(captureException).toHaveBeenCalledTimes(2), { timeout: 5000 });
    expect(timeout).toHaveBeenCalledWith(expect.any(Function), 1000);
    expect(timeout).toHaveBeenCalledWith(expect.any(Function), 2000);
    const listener = vi.fn<(kind: Kind) => void>();
    await vi.waitFor(
      () => {
        const unsubscribe = subscribe(account, listener, () => undefined);
        expect(unsubscribe).toBeDefined();
        onTestFinished(unsubscribe ?? (() => undefined));
      },
      { timeout: 5000 },
    );
    emit(account, "card");

    await vi.waitFor(() => expect(listener).toHaveBeenCalledExactlyOnceWith("card"));
  });

  it("keeps a subscriber that recovers before its retry", async () => {
    vi.spyOn(subscriber, "subscribe").mockRejectedValueOnce(new Error("denied"));
    subscriber.disconnect(true);
    await vi.waitFor(() => expect(captureException).toHaveBeenCalledOnce());

    subscriber.disconnect(true);
    const end = vi.fn();
    await vi.waitFor(() => {
      const unsubscribe = subscribe(account, vi.fn(), end);
      expect(unsubscribe).toBeDefined();
      onTestFinished(unsubscribe ?? (() => undefined));
    });
    await new Promise((resolve) => setTimeout(resolve, 1500));

    expect(end).not.toHaveBeenCalled();
  });

  it("ends the oldest stream of an account over its bound", async () => {
    const ends = Array.from({ length: 8 }, () => vi.fn());
    const oldest = vi.fn<(kind: Kind) => void>();
    for (const [index, end] of ends.entries()) {
      onTestFinished(subscribe(account, index ? vi.fn() : oldest, end) ?? (() => undefined));
    }
    const listener = vi.fn<(kind: Kind) => void>();

    onTestFinished(subscribe(account, listener, vi.fn()) ?? (() => undefined));
    emit(account, "card");

    await vi.waitFor(() => expect(listener).toHaveBeenCalledWith("card"));
    expect(ends.map((end) => end.mock.calls.length)).toStrictEqual([1, 0, 0, 0, 0, 0, 0, 0]);
    expect(oldest).not.toHaveBeenCalled();
  });

  it("bounds streams per service", () => {
    for (let index = 0; index < 1000; index++) {
      const unsubscribe = subscribe(parse(Address, padHex(toHex(index + 1), { size: 20 })), vi.fn(), vi.fn());
      expect(unsubscribe).toBeDefined();
      onTestFinished(unsubscribe ?? (() => undefined));
    }

    expect(subscribe(account, vi.fn(), vi.fn())).toBeUndefined();
  });

  it("reports publish failures", async () => {
    const error = new Error("down");
    vi.spyOn(redis, "publish").mockRejectedValueOnce(error);

    emit(account, "activity");

    await vi.waitFor(() => expect(captureException).toHaveBeenCalledWith(error, { level: "error" }));
  });
});
