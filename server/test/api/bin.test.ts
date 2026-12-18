import { Hono } from "hono";
import { Redis } from "ioredis";
import { env } from "node:process";
import { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import modules from "@exactly/infra/utils/modules";

import type * as Supervise from "../../supervise";

const bridge = {};
const intercom = vi.fn();
const manteca = {};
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
  panda: vi.fn<(config: { key: string; url: string }, baseConfig?: { key: string; url: string }) => object>(),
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
  mocks.panda.mockReset().mockReturnValue(panda);
  mocks.pax.mockReset().mockReturnValue(pax);
  mocks.persona.mockReset().mockReturnValue(persona);
  mocks.sardine.mockReset().mockReturnValue(sardine);
  mocks.secret
    .mockReset()
    .mockImplementation((name) =>
      Promise.resolve(name === "redis-url" ? redisUrl : name.endsWith("-postgres-url") ? postgresUrl : name),
    );
  mocks.segment.mockReset().mockReturnValue(segment);
  mocks.supervise.mockReset();
  mocks.walletExtension.mockReset().mockReturnValue(walletExtension);
  mocks.web.mockReset().mockImplementation((routes) => routes);
  vi.doMock("../../api", () => ({ default: mocks.api, web: mocks.web }));
  vi.doMock("../../supervise", async (importOriginal) => ({
    ...(await importOriginal<typeof Supervise>()),
    default: mocks.supervise,
  }));
  vi.doMock("../../utils/intercom", () => ({ default: mocks.intercom }));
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
});

describe("api bin", () => {
  it("resolves private config before constructing and supervising the api", async () => {
    await import("../../api/bin");
    const created = mocks.supervise.mock.calls[0]?.[1];
    if (!created) throw new Error("missing api");
    const handle = await created;

    expect(mocks.secret.mock.calls.map(([secret]) => secret)).toStrictEqual([
      "redis-url",
      "api-auth-secret",
      "api-bridge-api-key",
      "bridge-api-url",
      "api-postgres-url",
      "api-intercom-identity-key",
      "api-manteca-api-key",
      "manteca-api-url",
      "api-panda-api-key",
      "panda-api-url",
      "api-panda-base-api-key",
      "panda-base-api-url",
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
    expect(mocks.panda).toHaveBeenCalledExactlyOnceWith(
      { key: "api-panda-api-key", url: "panda-api-url" },
      { key: "api-panda-base-api-key", url: "panda-base-api-url" },
    );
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
      views: database,
      walletExtension,
    });
    const redis = mocks.api.mock.calls[0]?.[0].redis;
    if (!(redis instanceof Redis)) throw new Error("missing redis");
    expect(redis.options.maxRetriesPerRequest).toBe(20);
    const { database: server, views } = mocks.api.mock.calls[0]?.[0] as Record<"database" | "views", { $client: Pool }>;
    const { rows } = await server.$client.query("select current_database()");
    expect(rows).toStrictEqual([{ current_database: "postgres" }]);
    expect(views.$client).toBe(server.$client);
    expect(mocks.supervise).toHaveBeenCalledExactlyOnceWith("api", created);
    const response = await handle.app.request("/api");
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ status: "ok" });

    await handle.ready;
    await handle.close();
    expect(server.$client.ended).toBe(true);
    expect(segment.close).toHaveBeenCalledOnce();
    await expect(redis.ping()).rejects.toThrow("Connection is closed.");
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
      "api-bridge-api-key",
      "bridge-api-url",
      "api-postgres-url",
      "api-intercom-identity-key",
      "api-manteca-api-key",
      "manteca-api-url",
      "api-panda-api-key",
      "panda-api-url",
      "api-panda-base-api-key",
      "panda-base-api-url",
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
      views: database,
      walletExtension,
    });

    await handle.ready;
    await handle.close();
  });
});

type Hook = {
  app: Hono;
  ready: Promise<unknown>;
};
type Handle = Hook & { close(): Promise<unknown> };
