import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Breadcrumb, Event, Integration } from "@sentry/core";

const time = vi.hoisted(() => ({ sentry: 0, wall: 0 }));
vi.mock("@sentry/core", () => ({ timestampInSeconds: () => time.sentry }));

beforeEach(() => {
  vi.resetModules();
  vi.spyOn(Date, "now").mockImplementation(() => time.wall * 1000);
  time.sentry = 997;
  time.wall = 1000;
});

describe("clock", () => {
  it("aligns spans with the server clock", async () => {
    const clock = await setup(0);
    const event = process(clock, transaction());
    expect(event.start_timestamp).toBeCloseTo(1000.2);
    expect(event.spans?.[0]?.start_timestamp).toBeCloseTo(1000.2);
    expect(event.contexts?.clock).toMatchObject({ offset: 3000, delay: 90, shift: 3000 });
  });

  it.each([0.05, 0.09])("keeps a sample when the clocks diverge %s s during its request", async (suspend) => {
    const clock = await setup(suspend);
    expect(process(clock, transaction()).contexts?.clock).toMatchObject({ offset: 3000, delay: 90 });
  });

  it.each([0.1, 30])("drops a sample when the clocks diverge %s s during its request", async (suspend) => {
    const clock = await setup(suspend);
    const event = process(clock, transaction());
    expect(event.start_timestamp).toBe(transaction().start_timestamp);
    expect(event.contexts?.clock).toBeUndefined();
  });

  it("skips a sample when the clocks diverge after its request", async () => {
    const clock = await setup(0);
    time.wall += 30;
    const event = process(clock, transaction());
    expect(event.start_timestamp).toBe(transaction().start_timestamp);
    expect(event.contexts?.clock).toBeUndefined();
  });

  it("shifts error breadcrumbs by the wall clock without changing the scope's", async () => {
    const clock = await setup(0, 5);
    const breadcrumb: Breadcrumb = { timestamp: 999 };
    const first = process(clock, { timestamp: 1000.2, breadcrumbs: [breadcrumb] });
    const second = process(clock, { timestamp: 1000.2, breadcrumbs: [breadcrumb] });
    expect(breadcrumb.timestamp).toBe(999);
    expect(first.breadcrumbs?.[0]?.timestamp).toBeCloseTo(1004);
    expect(second.breadcrumbs?.[0]?.timestamp).toBeCloseTo(1004);
    expect(second.timestamp).toBeCloseTo(1005.2);
  });

  it("shifts transaction breadcrumbs by the wall clock", async () => {
    const clock = await setup(0, 5);
    const event = process(clock, { ...transaction(), breadcrumbs: [{ timestamp: 999 }] });
    expect(event.start_timestamp).toBeCloseTo(1005.2);
    expect(event.breadcrumbs?.[0]?.timestamp).toBeCloseTo(1004);
  });

  it("leaves app start transactions on their native clock", async () => {
    const clock = await setup(0);
    const event = process(clock, {
      ...transaction(),
      contexts: { trace: { origin: "auto.app.start", span_id: "0", trace_id: "0" } },
    });
    expect(event.start_timestamp).toBe(transaction().start_timestamp);
    expect(event.contexts?.clock).toMatchObject({ shift: 0 });
  });

  it.each([3, -3])("leaves relay its part when the wall clock is %s h off", async (hours) => {
    const clock = await setup(0, hours * 3600);
    const span = process(clock, transaction());
    const error = process(clock, { timestamp: 1000.2, breadcrumbs: [{ timestamp: 999 }, {}] });
    expect(span.start_timestamp).toBeCloseTo(1000.2);
    expect(error.timestamp).toBeCloseTo(1000.2);
    expect(error.breadcrumbs).toStrictEqual([{ timestamp: 999 }, {}]);
  });

  it("leaves events near the relay threshold as is", async () => {
    const clock = await setup(0, 55 * 60);
    const event = process(clock, transaction());
    expect(event.start_timestamp).toBe(transaction().start_timestamp);
    expect(event.contexts?.clock).toMatchObject({ wall: 3_300_000, shift: 0 });
  });
});

async function setup(suspend: number, skew = 0) {
  const { default: clock, sample, stamp } = await import("../../src/utils/clock");
  const start = stamp();
  const received = time.wall + skew + 0.045;
  time.sentry += 0.1;
  time.wall += 0.1 + suspend;
  sample(start, `${received * 1000} ${(received + 0.01) * 1000}`);
  time.sentry += 0.1;
  time.wall += 0.1;
  return clock;
}

function process(clock: Integration, event: Event) {
  return clock.processEvent?.(event, {}, {} as Parameters<NonNullable<Integration["processEvent"]>>[2]) as Event;
}

function transaction(): Event {
  return {
    type: "transaction",
    start_timestamp: 997.2,
    timestamp: 997.3,
    spans: [{ data: {}, span_id: "0", start_timestamp: 997.2, timestamp: 997.3, trace_id: "0" }],
  };
}
