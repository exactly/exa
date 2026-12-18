import { Hono } from "hono";
import { Redis } from "ioredis";
import { once } from "node:events";
import { env } from "node:process";
import { Pool } from "pg";
import { padHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import modules from "@exactly/infra/utils/modules";

import type * as Supervise from "../../supervise";
import type * as Chain from "@exactly/common/generated/chain";

const account = privateKeyToAccount(padHex("0x69"));
const issuer = privateKeyToAccount(padHex("0x420"));
const alchemy = {};
const bridge = {};
const manteca = {};
const onesignal = {};
const panda = {};
const pax = {};
const persona = {};
const sardine = { sardine: true };
const segment = { close: vi.fn<() => Promise<void>>() };
if (!env.POSTGRES_URL) throw new Error("missing postgres url");
const postgresUrl = env.POSTGRES_URL;
if (!env.REDIS_URL) throw new Error("missing redis url");
const redisUrl = env.REDIS_URL;
const database = expect.objectContaining({ $client: expect.any(Pool) as unknown }) as Database;
const queue = expect.objectContaining({
  close: expect.any(Function) as unknown,
  enqueue: expect.any(Function) as unknown,
}) as object;
const mocks = {
  alchemy: vi.fn<(key: string) => object>(),
  bridge: vi.fn<(key: string, url: string) => object>(),
  closeSecrets: vi.fn<() => Promise<void>>(),
  hook: vi.fn<(config: Record<string, unknown>) => Handle>(),
  manteca: vi.fn<(key: string, url: string) => object>(),
  onesignal: vi.fn<(key: string) => object>(),
  panda: vi.fn<(config: { key: string; url: string }, baseConfig?: { key: string; url: string }) => object>(),
  pax: vi.fn<(config: { associateKey: string; key: string; url: string }) => object>(),
  persona: vi.fn<(key: string, url: string) => object>(),
  sardine: vi.fn<(key: string, url: string) => object>(),
  secret: vi.fn<(name: string, secrets: object) => Promise<string>>(),
  segment: vi.fn<(key: string) => typeof segment>(),
  signer: vi.fn<(name: string, kms: object) => Promise<typeof account>>(),
  supervise: vi.fn<(name: string, created: Promise<Handle>) => void>(),
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

beforeEach(() => {
  vi.resetModules();
  segment.close.mockReset();
  mocks.alchemy.mockReset().mockReturnValue(alchemy);
  mocks.bridge.mockReset().mockReturnValue(bridge);
  mocks.closeSecrets.mockReset().mockResolvedValue();
  mocks.hook.mockReset().mockReturnValue({
    app: new Hono().get("/", (c) => c.json({ status: "ok" })),
    close: vi.fn<() => Promise<void>>().mockResolvedValue(),
    ready: Promise.resolve(),
  });
  mocks.manteca.mockReset().mockReturnValue(manteca);
  mocks.onesignal.mockReset().mockReturnValue(onesignal);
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
  mocks.signer.mockReset().mockImplementation((name) => Promise.resolve(name === "issuer" ? issuer : account));
  mocks.supervise.mockReset();
  vi.doMock("@google-cloud/secret-manager", () => ({
    SecretManagerServiceClient: class {
      close = mocks.closeSecrets;
    },
  }));
  vi.doMock("../../hooks/activity", () => ({ default: mocks.hook }));
  vi.doMock("../../hooks/block", () => ({ default: mocks.hook }));
  vi.doMock("../../hooks/bridge", () => ({ default: mocks.hook }));
  vi.doMock("../../hooks/chat", () => ({ default: mocks.hook }));
  vi.doMock("../../hooks/manteca", () => ({ default: mocks.hook }));
  vi.doMock("../../hooks/mockfi", () => ({ default: mocks.hook }));
  vi.doMock("../../hooks/panda", () => ({ default: mocks.hook }));
  vi.doMock("../../hooks/persona", () => ({ default: mocks.hook }));
  vi.doMock("../../hooks/sponsor", () => ({ default: mocks.hook }));
  vi.doMock("../../supervise", async (importOriginal) => ({
    ...(await importOriginal<typeof Supervise>()),
    default: mocks.supervise,
  }));
  vi.doMock("../../utils/alchemy", () => ({ default: mocks.alchemy }));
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
  vi.doMock("../../utils/wallet", () => ({ signer: mocks.signer }));
});

describe("hook bin", () => {
  it.each([
    {
      accounts: [],
      config: {
        alchemy,
        database,
        onesignal,
        poke: queue,
        redis: expect.any(Redis) as Redis,
        sardine,
      },
      load: () => import("../../hooks/bin/activity"),
      name: "activity",
      secrets: [
        "activity-alchemy-webhooks-key",
        "activity-postgres-url",
        "activity-onesignal-api-keys",
        "redis-url",
        "activity-sardine-api-key",
        "sardine-api-url",
      ],
    },
    {
      accounts: ["executor"],
      config: {
        alchemy,
        database,
        executor: account,
        manteca,
        onesignal,
        checks: queue,
        persona,
        redis: expect.any(Redis) as Redis,
        segment,
        source: "indexer",
        views: database,
      },
      load: () => import("../../hooks/bin/block"),
      name: "block",
      secrets: [
        "block-alchemy-webhooks-key",
        "block-postgres-url",
        "block-manteca-api-key",
        "manteca-api-url",
        "block-onesignal-api-keys",
        "block-persona-api-key",
        "persona-api-url",
        "redis-url",
        "block-segment-write-key",
      ],
    },
    {
      accounts: [],
      config: {
        bridge,
        bridgeWebhookKey: "bridge-webhook-public-key",
        database,
        onesignal,
        persona,
        redis: expect.any(Redis) as Redis,
        sardine,
        segment,
      },
      load: () => import("../../hooks/bin/bridge"),
      name: "bridge",
      secrets: [
        "bridge-bridge-api-key",
        "bridge-api-url",
        "bridge-postgres-url",
        "bridge-onesignal-api-keys",
        "bridge-persona-api-key",
        "persona-api-url",
        "bridge-sardine-api-key",
        "sardine-api-url",
        "redis-url",
        "bridge-segment-write-key",
        "bridge-webhook-public-key",
      ],
    },
    {
      accounts: [],
      config: {
        database,
        manteca,
        mantecaWebhookKey: "manteca-webhooks-key",
        onesignal,
        pay: queue,
        redis: expect.any(Redis) as Redis,
        sardine,
        segment,
      },
      load: () => import("../../hooks/bin/manteca"),
      name: "manteca",
      secrets: [
        "manteca-postgres-url",
        "manteca-manteca-api-key",
        "manteca-api-url",
        "manteca-webhooks-key",
        "manteca-onesignal-api-keys",
        "redis-url",
        "manteca-sardine-api-key",
        "sardine-api-url",
        "manteca-segment-write-key",
      ],
    },
    {
      accounts: [],
      config: { database },
      load: () => import("../../hooks/bin/mockfi"),
      name: "mockfi",
      secrets: ["mockfi-postgres-url"],
    },
    {
      accounts: ["issuer", "settler"],
      config: {
        database,
        issuer,
        onesignal,
        panda,
        redis: expect.any(Redis) as Redis,
        refund: queue,
        sardine,
        segment,
        settler: account,
        webhook: queue,
        webhookKey: "panda-webhooks-key",
      },
      load: () => import("../../hooks/bin/panda"),
      name: "panda",
      secrets: [
        "panda-postgres-url",
        "panda-onesignal-api-keys",
        "panda-panda-api-key",
        "panda-api-url",
        "panda-panda-base-api-key",
        "panda-base-api-url",
        "panda-webhooks-key",
        "redis-url",
        "panda-sardine-api-key",
        "sardine-api-url",
        "panda-segment-write-key",
      ],
    },
    {
      accounts: [],
      config: {
        allow: queue,
        database,
        panda,
        pax,
        persona,
        personaWebhookSecret: "persona-persona-webhook-secret",
        redis: expect.any(Redis) as Redis,
        sardine,
        segment,
      },
      load: () => import("../../hooks/bin/persona"),
      name: "persona",
      secrets: [
        "persona-postgres-url",
        "persona-panda-api-key",
        "panda-api-url",
        "persona-panda-base-api-key",
        "panda-base-api-url",
        "pax-associate-id-key",
        "persona-pax-api-key",
        "pax-api-url",
        "persona-persona-api-key",
        "persona-api-url",
        "persona-persona-webhook-secret",
        "redis-url",
        "persona-sardine-api-key",
        "sardine-api-url",
        "persona-segment-write-key",
      ],
    },
    {
      accounts: [],
      config: {
        redis: expect.any(Redis) as Redis,
        whatsappFrom: "whatsapp",
        whatsappSecret: "chat-whatsapp-app-secret",
        whatsappVerifyToken: "chat-whatsapp-verify-token",
      },
      load: () => import("../../hooks/bin/chat"),
      name: "chat",
      secrets: ["redis-url", "chat-whatsapp-app-secret", "chat-whatsapp-verify-token"],
    },
    {
      accounts: [],
      config: { database, signingKey: "sponsor-token" },
      load: () => import("../../hooks/bin/sponsor"),
      name: "sponsor",
      secrets: ["sponsor-postgres-url", "sponsor-token"],
    },
  ])(
    "resolves config before constructing and supervising the $name hook",
    async ({ accounts, config, load, name, secrets }) => {
      const connect = vi.spyOn(Redis.prototype, "connect");
      const quit = vi.spyOn(Redis.prototype, "quit");
      await load();
      const created = mocks.supervise.mock.calls[0]?.[1];
      if (!created) throw new Error(`missing ${name} hook`);
      const handle = await created;

      expect(mocks.secret.mock.calls.map(([secret]) => secret)).toStrictEqual(secrets);
      expect(new Set(mocks.secret.mock.calls.map(([, client]) => client)).size).toBe(1);
      expect(mocks.signer.mock.calls.map(([role]) => role)).toStrictEqual(accounts);
      const grants = modules.services[name as keyof typeof modules.services];
      expect(new Set(secrets)).toStrictEqual(
        new Set(grants.secrets.filter((secret) => secret !== "sentry-dsn" && secret !== `${name}-onesignal-api-key`)),
      );
      expect(new Set(accounts)).toStrictEqual(new Set(grants.signers));
      const response = await handle.app.request("/");
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ status: "ok" });
      expect(mocks.hook).toHaveBeenCalledExactlyOnceWith(config);
      expect(mocks.sardine.mock.calls).toStrictEqual(
        "sardine" in config ? [[`${name}-sardine-api-key`, "sardine-api-url"]] : [],
      );
      expect(mocks.panda.mock.calls).toStrictEqual(
        "panda" in config
          ? [
              [
                { key: `${name}-panda-api-key`, url: "panda-api-url" },
                { key: `${name}-panda-base-api-key`, url: "panda-base-api-url" },
              ],
            ]
          : [],
      );
      expect(mocks.supervise).toHaveBeenCalledExactlyOnceWith(name, created);
      const pool = hooked()?.$client;
      const result = await pool?.query("select current_database()");
      expect(result?.rows).toStrictEqual("database" in config ? [{ current_database: "postgres" }] : undefined);

      await handle.ready;
      await Promise.all(
        connect.mock.contexts
          .filter((redis): redis is Redis => redis instanceof Redis && redis.status !== "ready")
          .map((redis) => once(redis, "ready")),
      );
      await handle.close();
      expect(pool?.ended).toStrictEqual("database" in config ? true : undefined);
      expect(segment.close).toHaveBeenCalledTimes("segment" in config ? 1 : 0);
      expect(quit).toHaveBeenCalledTimes(secrets.includes("redis-url") ? 1 : 0);
      const clients = Object.values(mocks.hook.mock.calls[0]?.[0] ?? {}).filter((value) => value instanceof Redis);
      const pings = await Promise.allSettled(clients.map((client) => client.ping()));
      expect(pings.map(({ status }) => status)).toStrictEqual(clients.map(() => "rejected"));
    },
  );

  it("skips pax in the persona hook when its module is disabled", async () => {
    vi.stubEnv("DISABLED_MODULES", "pax");

    await import("../../hooks/bin/persona");
    const handle = await mocks.supervise.mock.calls[0]?.[1];
    if (!handle) throw new Error("missing persona hook");

    expect(mocks.secret.mock.calls.map(([secret]) => secret)).toStrictEqual([
      "persona-postgres-url",
      "persona-panda-api-key",
      "panda-api-url",
      "persona-panda-base-api-key",
      "panda-base-api-url",
      "persona-persona-api-key",
      "persona-api-url",
      "persona-persona-webhook-secret",
      "redis-url",
      "persona-sardine-api-key",
      "sardine-api-url",
      "persona-segment-write-key",
    ]);
    expect(mocks.pax).not.toHaveBeenCalled();
    expect(mocks.panda).toHaveBeenCalledExactlyOnceWith(
      { key: "persona-panda-api-key", url: "panda-api-url" },
      { key: "persona-panda-base-api-key", url: "panda-base-api-url" },
    );
    expect(mocks.hook).toHaveBeenCalledExactlyOnceWith({
      allow: queue,
      database,
      panda,
      pax: undefined,
      persona,
      personaWebhookSecret: "persona-persona-webhook-secret",
      redis: expect.any(Redis) as Redis,
      sardine,
      segment,
    });

    await handle.ready;
    await handle.close();
    expect(segment.close).toHaveBeenCalledOnce();
  });

  it("reads the block hook from alchemy on mainnet", async () => {
    vi.doMock("@exactly/common/generated/chain", async (importOriginal) => {
      const original = await importOriginal<typeof Chain>();
      return { ...original, default: { ...original.default, testnet: false } };
    });

    await import("../../hooks/bin/block");
    const handle = await mocks.supervise.mock.calls[0]?.[1];
    if (!handle) throw new Error("missing block hook");

    expect(mocks.hook).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ source: "alchemy" }));

    await handle.ready;
    await handle.close();
    vi.doUnmock("@exactly/common/generated/chain");
  });

  it("releases the database and secrets when the sponsor hook closes", async () => {
    await import("../../hooks/bin/sponsor");
    const handle = await mocks.supervise.mock.calls[0]?.[1];
    if (!handle) throw new Error("missing sponsor hook");

    await handle.close();

    expect(hooked()?.$client.ended).toBe(true);
    expect(mocks.closeSecrets).toHaveBeenCalledOnce();
  });

  it("disconnects redis without waiting for the pay queue when the manteca hook closes before redis is ready", async () => {
    const connect = vi.spyOn(Redis.prototype, "connect");
    const quit = vi.spyOn(Redis.prototype, "quit");
    const disconnect = vi.spyOn(Redis.prototype, "disconnect");
    mocks.secret.mockImplementation((name) =>
      Promise.resolve(
        name === "redis-url" ? "redis://127.0.0.1:1" : name.endsWith("-postgres-url") ? postgresUrl : name,
      ),
    );
    await import("../../hooks/bin/manteca");
    const handle = await mocks.supervise.mock.calls[0]?.[1];
    if (!handle) throw new Error("missing manteca hook");
    const redis = connect.mock.contexts.find((client): client is Redis => client instanceof Redis);
    if (!redis) throw new Error("missing redis");
    if (redis.status !== "reconnecting") await new Promise((resolve) => redis.once("reconnecting", resolve));
    redis.get("key").catch(() => undefined);

    await handle.close();

    expect(quit).not.toHaveBeenCalled();
    expect(disconnect).toHaveBeenCalledOnce();
    expect(hooked()?.$client.ended).toBe(true);
    expect(segment.close).toHaveBeenCalledOnce();
    expect(mocks.closeSecrets).toHaveBeenCalledOnce();
  });

  it.each([
    { accounts: ["executor"], load: () => import("../../hooks/bin/block"), name: "block", role: "executor" },
    { accounts: ["issuer", "settler"], load: () => import("../../hooks/bin/panda"), name: "panda", role: "issuer" },
    { accounts: ["issuer", "settler"], load: () => import("../../hooks/bin/panda"), name: "panda", role: "settler" },
  ])("fails before constructing the $name hook without its $role account", async ({ accounts, load, name, role }) => {
    const error = new Error(`missing ${role}`);
    mocks.signer.mockImplementation((accountName) =>
      accountName === role ? Promise.reject(error) : Promise.resolve(accountName === "issuer" ? issuer : account),
    );
    mocks.supervise.mockImplementation((_, created) => {
      created.catch(() => undefined);
    });

    await load();
    const created = mocks.supervise.mock.calls[0]?.[1];
    if (!created) throw new Error(`missing ${name} hook`);

    await expect(created).rejects.toBe(error);
    expect(mocks.signer.mock.calls.map(([accountName]) => accountName)).toStrictEqual(accounts);
    expect(mocks.hook).not.toHaveBeenCalled();
  });
});

function hooked() {
  return mocks.hook.mock.calls[0]?.[0].database as Database | undefined;
}

type Database = { $client: Pool };
type Handle = {
  app: Hono;
  close(): Promise<unknown>;
  ready: Promise<unknown>;
};
