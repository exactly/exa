import * as sentry from "@sentry/node";
import { once } from "node:events";
import { createRequire } from "node:module";
import { afterEach, beforeAll, expect, it, vi } from "vitest";

import config from "../../instrument.cjs";
import redis from "../../utils/redis";

import type { TransactionEvent } from "@sentry/core";

const require = createRequire(import.meta.url);

beforeAll(async () => {
  if (redis.status !== "ready") await once(redis, "ready");
});

afterEach(async () => {
  await sentry.close();
  vi.unstubAllEnvs();
});

it("traces every redis command on localhost", async () => {
  expect(await trace(config)).toStrictEqual([
    ["redis-get", []],
    ["redis-get", []],
    ["redis-get", []],
    ["redis-connect", ["db.redis", "db.redis", "db.redis"]],
    ["redis-quit", []],
    ["request", ["db.redis"]],
    ["continued 1", ["db.redis"]],
  ]);
});

it("traces redis commands only under a parent span outside localhost", async () => {
  vi.stubEnv("APP_STACK", "sandbox");
  const init = vi.spyOn(require("@sentry/node") as typeof sentry, "init").mockImplementation(() => undefined);
  reload();
  vi.resetModules();
  const { default: sandbox } = (await import("../../instrument.cjs").finally(() => {
    init.mockRestore();
    reload();
  })) as { default: typeof config };

  expect(await trace(sandbox)).toStrictEqual([
    ["request", ["db.redis"]],
    ["continued 1", ["db.redis"]],
  ]);
});

async function trace(options: typeof config) {
  const transactions: TransactionEvent[] = [];
  sentry.init({
    ...options,
    dsn: "https://public@sentry.invalid/1",
    integrations: [],
    beforeSendTransaction(event) {
      transactions.push(event);
      return null;
    },
  });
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
  return transactions.map(({ transaction, spans }) => [transaction, spans?.map(({ op }) => op)]);
}

function reload() {
  for (const id of ["@exactly/common/domain", "@exactly/common/stack", "../../instrument.cjs"]) {
    Reflect.deleteProperty(require.cache, require.resolve(id));
  }
}
