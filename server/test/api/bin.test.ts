import { Hono } from "hono";
import { Redis } from "ioredis";
import { env } from "node:process";
import { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import appId from "@exactly/common/onesignalAppId.web";
import modules from "@exactly/infra/utils/modules";

import type * as Supervise from "../../supervise";

const bridge = {};
const intercom = vi.fn();
const manteca = {};
const maturity = { close: vi.fn<() => Promise<void>>(), ready: Promise.resolve() };
const onesignal = {};
const panda = {};
const pax = {};
const persona = {};
const sardine = {};
const segment = { close: vi.fn<() => Promise<void>>() };
const walletExtension = {};
if (!env.POSTGRES_URL) throw new Error("missing postgres url");
const postgresUrl = env.POSTGRES_URL;
if (!env.REDIS_URL) throw new Error("missing redis url");
const redisUrl = env.REDIS_URL;
const database = expect.objectContaining({ $client: expect.any(Pool) as unknown }) as object;
const mocks = {
  api: vi.fn<(config: Record<string, unknown>) => Hook>(),
  bridge: vi.fn<(key: string, url: string) => object>(),
  intercom: vi.fn<(key: string) => typeof intercom>(),
  manteca: vi.fn<(key: string, url: string) => object>(),
  maturity: vi.fn<(clients: { bullmq: Redis; database: { $client: Pool }; onesignal: object }) => typeof maturity>(),
  onesignal: vi.fn<(key: string) => object>(),
  panda: vi.fn<(config: { key: string; url: string }) => object>(),
  pax: vi.fn<(config: { associateKey: string; key: string; url: string }) => object>(),
  persona: vi.fn<(key: string, url: string) => object>(),
  sardine: vi.fn<(key: string, url: string) => object>(),
  secret: vi.fn<(name: string, secrets: object) => Promise<string>>(),
  segment: vi.fn<(key: string) => typeof segment>(),
  supervise: vi.fn<(name: string, created: Promise<Handle>) => void>(),
  walletExtension: vi.fn<(secret: string) => object>(),
  web: vi.fn<(routes: Hono) => Hono>(),
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

beforeEach(() => {
  vi.resetModules();
  mocks.api.mockReset().mockReturnValue({
    app: new Hono().get("/", (c) => c.json({ status: "ok" })),
    ready: Promise.resolve(),
  });
  mocks.bridge.mockReset().mockReturnValue(bridge);
  mocks.intercom.mockReset().mockReturnValue(intercom);
  mocks.manteca.mockReset().mockReturnValue(manteca);
  mocks.maturity.mockReset().mockReturnValue(maturity);
  maturity.close.mockReset().mockResolvedValue();
  mocks.onesignal.mockReset().mockReturnValue(onesignal);
  mocks.panda.mockReset().mockReturnValue(panda);
  mocks.pax.mockReset().mockReturnValue(pax);
  mocks.persona.mockReset().mockReturnValue(persona);
  mocks.sardine.mockReset().mockReturnValue(sardine);
  mocks.secret.mockReset().mockImplementation((name) => {
    if (name === "api-events-redis-urls") return Promise.resolve(JSON.stringify([redisUrl]));
    if (name === "api-onesignal-api-keys") return Promise.resolve(JSON.stringify({ [appId]: "onesignal" }));
    if (name.endsWith("-postgres-url")) return Promise.resolve(postgresUrl);
    return Promise.resolve(name === "redis-url" ? redisUrl : name);
  });
  mocks.segment.mockReset().mockReturnValue(segment);
  segment.close.mockReset();
  mocks.supervise.mockReset();
  mocks.walletExtension.mockReset().mockReturnValue(walletExtension);
  mocks.web.mockReset().mockImplementation((routes) => routes);
  vi.doMock("../../api", () => ({ default: mocks.api, web: mocks.web }));
  vi.doMock("../../supervise", async (importOriginal) => ({
    ...(await importOriginal<typeof Supervise>()),
    default: mocks.supervise,
  }));
  vi.doMock("../../utils/intercom", () => ({ default: mocks.intercom }));
  vi.doMock("../../utils/onesignal", () => ({ default: mocks.onesignal }));
  vi.doMock("../../utils/panda", () => ({ default: mocks.panda }));
  vi.doMock("../../utils/pax", () => ({ default: mocks.pax }));
  vi.doMock("../../utils/persona", () => ({ default: mocks.persona }));
  vi.doMock("../../utils/ramps/bridge", () => ({ default: mocks.bridge }));
  vi.doMock("../../utils/ramps/manteca", async (importOriginal) => ({
    ...(await importOriginal<object>()),
    default: mocks.manteca,
  }));
  vi.doMock("../../utils/sardine", () => ({ default: mocks.sardine }));
  vi.doMock("../../utils/secret", () => ({ default: mocks.secret }));
  vi.doMock("../../utils/segment", () => ({ default: mocks.segment }));
  vi.doMock("../../utils/walletExtension", () => ({ default: mocks.walletExtension }));
  vi.doMock("../../workers/maturity/worker", () => ({ default: mocks.maturity }));
});

describe("api bin", () => {
  it("resolves private config before constructing and supervising the api", async () => {
    const quit = vi.spyOn(Redis.prototype, "quit");
    await import("../../api/bin");
    const created = mocks.supervise.mock.calls[0]?.[1];
    if (!created) throw new Error("missing api");
    const handle = await created;

    expect(mocks.secret.mock.calls.map(([secret]) => secret)).toStrictEqual([
      "redis-url",
      "api-auth-secret",
      "api-events-redis-urls",
      "api-bridge-api-key",
      "bridge-api-url",
      "api-postgres-url",
      "api-intercom-identity-key",
      "api-manteca-api-key",
      "manteca-api-url",
      "api-onesignal-api-keys",
      "api-panda-api-key",
      "panda-api-url",
      "pax-associate-id-key",
      "api-pax-api-key",
      "pax-api-url",
      "api-persona-api-key",
      "persona-api-url",
      "api-sardine-api-key",
      "sardine-api-url",
      "api-segment-write-key",
      "api-wallet-extension-secret",
    ]);
    expect(new Set(mocks.secret.mock.calls.map(([secret]) => secret))).toStrictEqual(
      new Set(modules.services.api.secrets.filter((secret) => secret !== "sentry-dsn")),
    );
    expect(new Set(mocks.secret.mock.calls.map(([, secrets]) => secrets)).size).toBe(1);
    const queue = expect.objectContaining({
      close: expect.any(Function) as unknown,
      enqueue: expect.any(Function) as unknown,
    }) as object;
    expect(mocks.api).toHaveBeenCalledExactlyOnceWith({
      authSecret: "api-auth-secret",
      bridge,
      business: true,
      credit: queue,
      database,
      intercom,
      manteca,
      panda,
      pax,
      persona,
      pay: queue,
      redis: expect.any(Redis) as Redis,
      sardine,
      segment,
      subscribe: queue,
      walletExtension,
    });
    const redis = mocks.api.mock.calls[0]?.[0].redis;
    if (!(redis instanceof Redis)) throw new Error("missing redis");
    expect(redis.options.maxRetriesPerRequest).toBe(20);
    const { database: server } = mocks.api.mock.calls[0]?.[0] as { database: { $client: Pool } };
    const { rows } = await server.$client.query("select current_database()");
    expect(rows).toStrictEqual([{ current_database: "postgres" }]);
    expect(mocks.onesignal).toHaveBeenCalledExactlyOnceWith("onesignal");
    expect(mocks.maturity).toHaveBeenCalledExactlyOnceWith({ bullmq: expect.any(Redis) as Redis, database, onesignal });
    expect(mocks.maturity.mock.calls[0]?.[0].database.$client).toBe(server.$client);
    const bullmq = mocks.maturity.mock.calls[0]?.[0].bullmq;
    if (!bullmq) throw new Error("missing bullmq");
    expect(bullmq).not.toBe(redis);
    expect(bullmq.options.maxRetriesPerRequest).toBeNull();
    expect(mocks.supervise).toHaveBeenCalledExactlyOnceWith("api", created);
    const response = await handle.app.request("/api");
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ status: "ok" });

    await handle.ready;
    const closing: PromiseWithResolvers<void> = Promise.withResolvers();
    maturity.close.mockReturnValueOnce(closing.promise);
    const closed = handle.close();
    await vi.waitFor(() => {
      expect(maturity.close).toHaveBeenCalledOnce();
      expect(segment.close).toHaveBeenCalledOnce();
      expect(quit.mock.contexts).toContain(redis);
    });
    expect(server.$client.ending).toBe(false);
    expect(quit.mock.contexts).not.toContain(bullmq);
    closing.resolve();
    await closed;
    expect(server.$client.ended).toBe(true);
    expect(segment.close).toHaveBeenCalledOnce();
    expect(quit.mock.contexts).toContain(redis);
    expect(
      quit.mock.contexts.filter((client) => client instanceof Redis && client.options.maxRetriesPerRequest === null),
    ).toHaveLength(1);
    expect(quit.mock.invocationCallOrder[quit.mock.contexts.indexOf(bullmq)]).toBeGreaterThan(
      maturity.close.mock.invocationCallOrder[0] ?? Infinity,
    );
    await expect(redis.ping()).rejects.toThrow("Connection is closed.");
    await expect(bullmq.ping()).rejects.toThrow("Connection is closed.");
  });

  it.each(["onesignal", "[]", JSON.stringify({ other: "onesignal" }), JSON.stringify({ [appId]: "" })])(
    "rejects invalid onesignal api keys %s",
    async (keys) => {
      mocks.secret.mockImplementation((name) => {
        if (name === "api-events-redis-urls") return Promise.resolve(JSON.stringify([redisUrl]));
        return Promise.resolve(name === "api-onesignal-api-keys" ? keys : name === "redis-url" ? redisUrl : name);
      });

      await import("../../api/bin");

      await expect(mocks.supervise.mock.calls[0]?.[1]).rejects.toThrow(new Error("invalid onesignal api keys"));
      expect(mocks.onesignal).not.toHaveBeenCalled();
    },
  );

  it("fails ready when maturity fails to start", async () => {
    const quit = vi.spyOn(Redis.prototype, "quit");
    mocks.maturity.mockImplementation(() => ({
      close: maturity.close,
      ready: Promise.reject(new Error("maturity down")),
    }));

    await import("../../api/bin");
    const handle = await mocks.supervise.mock.calls[0]?.[1];
    if (!handle) throw new Error("missing api");

    await expect(handle.ready).rejects.toThrow("maturity down");
    await handle.close();
    expect(maturity.close).toHaveBeenCalledOnce();
    expect(mocks.maturity.mock.calls[0]?.[0].database.$client.ended).toBe(true);
    expect(segment.close).toHaveBeenCalledOnce();
    expect(quit.mock.contexts).toStrictEqual(
      expect.arrayContaining([mocks.api.mock.calls[0]?.[0].redis, mocks.maturity.mock.calls[0]?.[0].bullmq]),
    );
  });

  it("closes the rest when maturity fails to close", async () => {
    const quit = vi.spyOn(Redis.prototype, "quit");
    const closing: PromiseWithResolvers<void> = Promise.withResolvers();
    maturity.close.mockReturnValueOnce(closing.promise);

    await import("../../api/bin");
    const handle = await mocks.supervise.mock.calls[0]?.[1];
    if (!handle) throw new Error("missing api");

    await handle.ready;
    const closed = handle.close();
    await vi.waitFor(() => expect(maturity.close).toHaveBeenCalledOnce());
    expect(mocks.maturity.mock.calls[0]?.[0].database.$client.ending).toBe(false);
    expect(quit.mock.contexts).not.toContain(mocks.maturity.mock.calls[0]?.[0].bullmq);
    closing.reject(new Error("maturity stuck"));
    await expect(closed).rejects.toThrow("maturity stuck");
    expect(mocks.maturity.mock.calls[0]?.[0].database.$client.ended).toBe(true);
    expect(segment.close).toHaveBeenCalledOnce();
    expect(quit.mock.contexts).toStrictEqual(
      expect.arrayContaining([mocks.api.mock.calls[0]?.[0].redis, mocks.maturity.mock.calls[0]?.[0].bullmq]),
    );
  });

  it("stops waiting for maturity to close after five seconds", async () => {
    const quit = vi.spyOn(Redis.prototype, "quit");
    const closing: PromiseWithResolvers<void> = Promise.withResolvers();
    maturity.close.mockReturnValueOnce(closing.promise);

    await import("../../api/bin");
    const handle = await mocks.supervise.mock.calls[0]?.[1];
    if (!handle) throw new Error("missing api");
    const bullmq = mocks.maturity.mock.calls[0]?.[0].bullmq;
    if (!bullmq) throw new Error("missing bullmq");

    await handle.ready;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const closed = handle.close();
      closed.catch(() => undefined);
      await vi.waitFor(() => expect(maturity.close).toHaveBeenCalledOnce());
      expect(mocks.maturity.mock.calls[0]?.[0].database.$client.ending).toBe(false);
      await vi.advanceTimersByTimeAsync(5000);
      await expect(closed).rejects.toThrow("maturity close timed out");
      expect(mocks.maturity.mock.calls[0]?.[0].database.$client.ended).toBe(true);
      expect(segment.close).toHaveBeenCalledOnce();
      expect(quit.mock.contexts).not.toContain(bullmq);
    } finally {
      vi.useRealTimers();
      closing.resolve();
    }
    await vi.waitFor(() => expect(quit.mock.contexts).toContain(bullmq));
  });

  it("serves the web around the api", async () => {
    await import("../../api/bin");
    const handle = await mocks.supervise.mock.calls[0]?.[1];
    if (!handle) throw new Error("missing api");

    const response = await handle.app.request("/api");

    expect(mocks.web).toHaveBeenCalledOnce();
    expect(handle.app).toBe(mocks.web.mock.results[0]?.value);
    expect([response.status, await response.json()]).toStrictEqual([200, { status: "ok" }]);

    await handle.ready;
    await handle.close();
  });

  it("disables business when its module is disabled", async () => {
    vi.stubEnv("DISABLED_MODULES", "business");

    await import("../../api/bin");
    await mocks.supervise.mock.calls[0]?.[1];

    expect(mocks.api).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ business: false }));
  });

  it("skips pax when its module is disabled", async () => {
    vi.stubEnv("DISABLED_MODULES", "pax");

    await import("../../api/bin");
    const handle = await mocks.supervise.mock.calls[0]?.[1];
    if (!handle) throw new Error("missing api");

    expect(mocks.secret.mock.calls.map(([secret]) => secret)).toStrictEqual([
      "redis-url",
      "api-auth-secret",
      "api-events-redis-urls",
      "api-bridge-api-key",
      "bridge-api-url",
      "api-postgres-url",
      "api-intercom-identity-key",
      "api-manteca-api-key",
      "manteca-api-url",
      "api-onesignal-api-keys",
      "api-panda-api-key",
      "panda-api-url",
      "api-persona-api-key",
      "persona-api-url",
      "api-sardine-api-key",
      "sardine-api-url",
      "api-segment-write-key",
      "api-wallet-extension-secret",
    ]);
    expect(mocks.pax).not.toHaveBeenCalled();
    const queue = expect.objectContaining({
      close: expect.any(Function) as unknown,
      enqueue: expect.any(Function) as unknown,
    }) as object;
    expect(mocks.api).toHaveBeenCalledExactlyOnceWith({
      authSecret: "api-auth-secret",
      bridge,
      business: true,
      credit: queue,
      database,
      intercom,
      manteca,
      panda,
      pax: undefined,
      persona,
      pay: queue,
      redis: expect.any(Redis) as Redis,
      sardine,
      segment,
      subscribe: queue,
      walletExtension,
    });

    await handle.ready;
    await handle.close();
  });

  it("skips maturity when its module is disabled", async () => {
    vi.stubEnv("DISABLED_MODULES", "maturity");
    const connect = vi.spyOn(Redis.prototype, "connect");

    await import("../../api/bin");
    const handle = await mocks.supervise.mock.calls[0]?.[1];
    if (!handle) throw new Error("missing api");

    expect(mocks.secret.mock.calls.map(([secret]) => secret)).toStrictEqual([
      "redis-url",
      "api-auth-secret",
      "api-events-redis-urls",
      "api-bridge-api-key",
      "bridge-api-url",
      "api-postgres-url",
      "api-intercom-identity-key",
      "api-manteca-api-key",
      "manteca-api-url",
      "api-panda-api-key",
      "panda-api-url",
      "pax-associate-id-key",
      "api-pax-api-key",
      "pax-api-url",
      "api-persona-api-key",
      "persona-api-url",
      "api-sardine-api-key",
      "sardine-api-url",
      "api-segment-write-key",
      "api-wallet-extension-secret",
    ]);
    expect(mocks.onesignal).not.toHaveBeenCalled();
    expect(mocks.maturity).not.toHaveBeenCalled();
    const response = await handle.app.request("/api");
    expect([response.status, await response.json()]).toStrictEqual([200, { status: "ok" }]);

    await handle.ready;
    await handle.close();
    expect(maturity.close).not.toHaveBeenCalled();
    expect((mocks.api.mock.calls[0]?.[0].database as { $client: Pool }).$client.ended).toBe(true);
    expect(segment.close).toHaveBeenCalledOnce();
    expect(
      connect.mock.contexts.filter((client) => client instanceof Redis && client.options.maxRetriesPerRequest === null),
    ).toHaveLength(1);
  });
});

type Hook = {
  app: Hono;
  ready: Promise<unknown>;
};
type Handle = Hook & { close(): Promise<unknown> };
