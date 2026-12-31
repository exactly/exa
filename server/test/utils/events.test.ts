import "../mocks/sentry";

import { captureException } from "@sentry/node";
import { Redis } from "ioredis";
import { env } from "node:process";
import { parse } from "valibot";
import { padHex } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { afterAll, describe, expect, it, onTestFinished, vi } from "vitest";

import chain from "@exactly/common/generated/chain";
import { Address } from "@exactly/common/validation";

import { emit, listen, subscribe } from "../../utils/events";
import redis from "../../utils/redis";

const account = parse(Address, privateKeyToAddress(padHex("0xdb1")));
const database = new URL("/1?connectionName=events-database", env.REDIS_URL).href;
const scoped = new Redis(database);

describe("events", () => {
  afterAll(() => scoped.quit());

  it("publishes on bare channels on database 0 and on channels of its database elsewhere", async () => {
    const observer = redis.duplicate();
    onTestFinished(async () => {
      await observer.quit();
    });
    const messages: [string, string][] = [];
    observer.on("message", (channel: string, message: string) => {
      if (message.includes(account)) messages.push([channel, message]);
    });
    await observer.subscribe("card", "1:card");

    emit(redis, account, "card", { block: 0n, chainId: chain.id });
    emit(scoped, account, "card", { block: 1n, chainId: chain.id });

    await vi.waitFor(() => expect(messages).toHaveLength(2));
    expect(Object.fromEntries(messages)).toStrictEqual({
      card: JSON.stringify({ account, block: "0", chainId: chain.id }),
      "1:card": JSON.stringify({ account, block: "1", chainId: chain.id }),
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("delivers events of its database only, also after reconnecting", async () => {
    const events = listen(JSON.stringify([database]));
    onTestFinished(async () => {
      await events.close();
    });
    await events.ready;
    const listener = vi.fn<(kind: string, event?: unknown) => void>();
    const end = vi.fn<() => void>();
    const unsubscribe = subscribe(account, listener, end);
    onTestFinished(() => unsubscribe?.());

    await redis.publish("kyc", JSON.stringify({ account }));
    await redis.publish("1:card", JSON.stringify({ account }));
    await vi.waitFor(() => expect(listener).toHaveBeenCalled());
    expect(listener).toHaveBeenCalledExactlyOnceWith("card", {});

    const [, id] = /^id=(\d+) .*name=events-database .* db=1 sub=6 /m.exec(String(await redis.client("LIST"))) ?? [];
    if (!id) throw new Error("missing subscriber");
    await redis.client("KILL", "ID", id);
    await vi.waitFor(() => expect(listener).toHaveBeenLastCalledWith("ready"));
    await redis.publish("activity", JSON.stringify({ account }));
    await redis.publish("1:activity", JSON.stringify({ account, block: "1", chainId: chain.id }));
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(3));

    expect(listener.mock.calls).toStrictEqual([["card", {}], ["ready"], ["activity", { block: "1" }]]);
    expect(end).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("keeps bare channels on database 0", async () => {
    const events = listen(JSON.stringify([env.REDIS_URL]));
    onTestFinished(async () => {
      await events.close();
    });
    await events.ready;
    const listener = vi.fn<(kind: string, event?: unknown) => void>();
    const unsubscribe = subscribe(account, listener, () => undefined);
    onTestFinished(() => unsubscribe?.());

    await redis.publish("1:kyc", JSON.stringify({ account }));
    await redis.publish("kyc", JSON.stringify({ account }));
    await vi.waitFor(() => expect(listener).toHaveBeenCalled());

    expect(listener).toHaveBeenCalledExactlyOnceWith("kyc", {});
    expect(captureException).not.toHaveBeenCalled();
  });
});
