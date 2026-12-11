import * as sentry from "@sentry/node";
import { once } from "node:events";
import { afterAll, beforeAll, expect, it } from "vitest";

import config from "../../instrument.cjs";
import redis from "../../utils/redis";

import type { StreamedSpanJSON } from "@sentry/core";

const spans: StreamedSpanJSON[] = [];

sentry.init({
  ...config,
  dsn: "https://public@sentry.invalid/1",
  integrations: [],
  transport: (options) => sentry.createTransport(options, () => Promise.resolve({})),
  beforeSendSpan(span) {
    spans.push(span);
    return span;
  },
});

beforeAll(async () => {
  if (redis.status !== "ready") await once(redis, "ready");
});

afterAll(() => sentry.close());

it("traces redis commands only under a parent span", async () => {
  await redis.get("root");
  await redis.pipeline().get("root").get("root").exec();
  const client = redis.duplicate();
  await once(client, "ready");
  await client.quit();
  await sentry.startSpan({ name: "request" }, () => redis.get("child"));
  for (const sampled of [0, 1]) {
    await sentry.continueTrace(
      { sentryTrace: `${"a".repeat(32)}-${"b".repeat(16)}-${sampled}`, baggage: undefined },
      () => sentry.startSpan({ name: `continued ${sampled}` }, () => redis.get("continued")),
    );
  }
  await sentry.flush();

  expect(spans).toHaveLength(4);
  expect(
    spans
      .filter(({ is_segment }) => is_segment)
      .map(({ name, span_id }) => [
        name,
        spans
          .filter(({ parent_span_id }) => parent_span_id === span_id)
          .map(({ attributes }) => attributes["sentry.op"]),
      ]),
  ).toStrictEqual([
    ["request", ["db.query"]],
    ["continued 1", ["db.query"]],
  ]);
});
