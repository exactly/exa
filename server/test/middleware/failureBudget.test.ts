import "../mocks/sentry";

import { getIsolationScope, withIsolationScope } from "@sentry/node";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import failureBudget from "../../middleware/failureBudget";

import type { Event } from "@sentry/node";

const app = new Hono().use(failureBudget).get("/", (c) => c.body(null, 400));

function scope(ip?: string) {
  return withIsolationScope(async () => {
    const response = await app.request("/", { headers: ip ? { "do-connecting-ip": ip } : {} });
    expect(response.status).toBe(400);
    await expect(response.text()).resolves.toBe("");
    return getIsolationScope().getScopeData().eventProcessors;
  });
}

async function send(ip: string, event: Event, times = 1) {
  const kept: boolean[] = [];
  for (let index = 0; index < times; index++) {
    const processors = await scope(ip);
    kept.push(processors.every((processor) => processor(event, {}) === event));
  }
  return kept;
}

function trace(status: number): Event {
  return {
    type: "transaction",
    contexts: { trace: { trace_id: "0", span_id: "0", data: { "http.response.status_code": status } } },
  };
}

const first = (kept: number, total: number) => Array.from({ length: total }, (_, index) => index < kept);

describe("failure budget", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-16T16:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("drops handled errors of a client past ten in a minute", async () => {
    await expect(send("203.0.113.7", {}, 12)).resolves.toStrictEqual(first(10, 12));
    await expect(send("203.0.113.8", {})).resolves.toStrictEqual([true]);
  });

  it("keeps unhandled errors past the budget", async () => {
    await send("203.0.113.9", {}, 10);

    await expect(send("203.0.113.9", { tags: { unhandled: true } })).resolves.toStrictEqual([true]);
    await expect(
      send("203.0.113.9", { exception: { values: [{ mechanism: { type: "test", handled: false } }] } }),
    ).resolves.toStrictEqual([true]);
    await expect(
      send("203.0.113.9", { exception: { values: [{ mechanism: { type: "test", handled: true } }] } }),
    ).resolves.toStrictEqual([false]);
  });

  it("drops traces of failed requests past ten in a minute", async () => {
    await send("203.0.113.10", {}, 10);

    await expect(send("203.0.113.10", trace(400), 12)).resolves.toStrictEqual(first(10, 12));
    await expect(send("203.0.113.10", trace(200))).resolves.toStrictEqual([true]);
    await expect(send("203.0.113.10", trace(555))).resolves.toStrictEqual([true]);
    await expect(send("203.0.113.10", { type: "transaction" })).resolves.toStrictEqual([true]);
    await expect(send("203.0.113.10", { type: "feedback" })).resolves.toStrictEqual([true]);
  });

  it("starts a new budget every minute", async () => {
    await send("203.0.113.11", {}, 10);
    vi.setSystemTime(new Date("2026-12-16T16:01:00Z"));

    await expect(send("203.0.113.11", {})).resolves.toStrictEqual([true]);
  });

  it("leaves clients without an address alone", async () => {
    await expect(scope()).resolves.toHaveLength(0);
  });
});
