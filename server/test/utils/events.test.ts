import "../mocks/sentry";

import { captureException } from "@sentry/node";
import { env } from "node:process";
import { Pool } from "pg";
import { parse } from "valibot";
import { padHex, toHex } from "viem";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";

import { Address } from "@exactly/common/validation";

import { emit, listen, publisher, subscribe, type Kind } from "../../utils/events";

const account = parse(Address, padHex("0xe7e473", { size: 20 }));
const pool = new Pool({ application_name: "events test", connectionString: env.POSTGRES_URL });

describe("events", () => {
  let events: ReturnType<typeof listen>;

  beforeAll(async () => {
    publisher({ $client: pool });
    events = listen(pool);
    await events.ready;
  });

  afterAll(async () => {
    await events.close();
    await pool.end();
  });

  it("delivers events through postgres", async () => {
    const listener = vi.fn<(kind: Kind) => void>();
    onTestFinished(subscribe(account, listener, () => undefined) ?? (() => undefined));

    emit(account, "card");

    await vi.waitFor(() => expect(listener).toHaveBeenCalledWith("card"));
  });

  it("ignores malformed notifications", async () => {
    const listener = vi.fn<(kind: Kind) => void>();
    onTestFinished(subscribe(account, listener, () => undefined) ?? (() => undefined));

    await pool.query("select pg_notify('events', $1)", [`unknown:${account}`]);
    await pool.query("select pg_notify('events', 'card:0xbad')");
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

    await pool.query(
      `select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'events test' and query = 'LISTEN "events"'`,
    );

    await vi.waitFor(() => expect(end).toHaveBeenCalledOnce());
    await vi.waitFor(async () => {
      emit(account, "ramp");
      await vi.waitFor(() => expect(listener).toHaveBeenCalledWith("ramp"), { timeout: 200 });
    });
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
    vi.spyOn(pool as { query: (text: string, values: unknown[]) => Promise<unknown> }, "query").mockRejectedValueOnce(
      error,
    );

    emit(account, "activity");

    await vi.waitFor(() => expect(captureException).toHaveBeenCalledWith(error, { level: "error" }));
  });
});
