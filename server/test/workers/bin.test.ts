import { env } from "node:process";
import { Pool } from "pg";
import { padHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import modules from "@exactly/infra/utils/modules";

import type * as Supervise from "../../supervise";

const alchemy = {};
const allower = privateKeyToAccount(padHex("0xa11"));
const refunder = privateKeyToAccount(padHex("0xfee"));
if (!env.POSTGRES_URL) throw new Error("missing postgres url");
const postgresUrl = env.POSTGRES_URL;
const database = expect.objectContaining({ $client: expect.any(Pool) as unknown }) as { $client: Pool };
const manteca = {};
const onesignal = {};
const panda = {};
const poker = privateKeyToAccount(padHex("0xb0b"));
const sardine = {};
const segment = { close: vi.fn<() => Promise<void>>() };
const whatsapp = {};
const mocks = {
  alchemy: vi.fn<(key: string) => object>(),
  allow: vi.fn<(config: { allower: typeof allower; bullmq: object; database: typeof database }) => Handle>(),
  chat: vi.fn<(config: { anthropicKey: string; bullmq: object; whatsapp: object }) => Handle>(),
  close: vi.fn<() => Promise<void>>(),
  closeSecrets: vi.fn<() => Promise<void>>(),
  credit: vi.fn<(config: { bullmq: object; database: typeof database; onesignal: object }) => Handle>(),
  hook: vi.fn<(config: { bullmq: object; database: typeof database; panda: object }) => Handle>(),
  manteca: vi.fn<(key: string, url: string) => object>(),
  mockfi: vi.fn<(config: { bridger: typeof refunder; bullmq: object; database: typeof database }) => Handle>(),
  onesignal: vi.fn<(key: string) => object>(),
  panda: vi.fn<(config: { key: string; url: string }) => object>(),
  pay: vi.fn<(config: { bullmq: object; manteca: object }) => Handle>(),
  quit: vi.fn<() => Promise<void>>(),
  poke: vi.fn<
    (config: { bullmq: object; onesignal: object; poker: typeof poker; segment: typeof segment }) => Handle
  >(),
  refund:
    vi.fn<
      (config: {
        bullmq: object;
        database: typeof database;
        onesignal: object;
        panda: object;
        refunder: typeof refunder;
        sardine: object;
        segment: typeof segment;
      }) => Handle
    >(),
  secret: vi.fn<(name: string, secrets: object) => Promise<string>>(),
  segment: vi.fn<(key: string) => typeof segment>(),
  signer: vi.fn<(name: string) => Promise<typeof refunder>>(),
  sardine: vi.fn<(key: string, url: string) => object>(),
  subscribe: vi.fn<(config: { alchemy: object; bullmq: object; database: typeof database }) => Handle>(),
  supervise: vi.fn<(name: string, created: Promise<Handle>) => void>(),
  whatsapp: vi.fn<(config: { from: string; token: string }) => object>(),
};

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  vi.resetModules();
  mocks.alchemy.mockReset().mockReturnValue(alchemy);
  mocks.allow.mockReset().mockReturnValue({ close: mocks.close, ready: Promise.resolve() });
  mocks.close.mockReset().mockResolvedValue();
  mocks.closeSecrets.mockReset().mockResolvedValue();
  mocks.credit.mockReset().mockReturnValue({ close: mocks.close, ready: Promise.resolve() });
  mocks.hook.mockReset().mockReturnValue({ close: mocks.close, ready: Promise.resolve() });
  mocks.manteca.mockReset().mockReturnValue(manteca);
  mocks.onesignal.mockReset().mockReturnValue(onesignal);
  mocks.panda.mockReset().mockReturnValue(panda);
  mocks.pay.mockReset().mockReturnValue({ close: mocks.close, ready: Promise.resolve() });
  mocks.quit.mockReset().mockResolvedValue();
  mocks.poke.mockReset().mockReturnValue({ close: mocks.close, ready: Promise.resolve() });
  mocks.chat.mockReset().mockReturnValue({ close: mocks.close, ready: Promise.resolve() });
  mocks.refund.mockReset().mockReturnValue({ close: mocks.close, ready: Promise.resolve() });
  mocks.mockfi.mockReset().mockReturnValue({ close: mocks.close, ready: Promise.resolve() });
  mocks.sardine.mockReset().mockReturnValue(sardine);
  mocks.secret
    .mockReset()
    .mockImplementation((name) => Promise.resolve(name.endsWith("-postgres-url") ? postgresUrl : name));
  mocks.segment.mockReset().mockReturnValue(segment);
  mocks.signer
    .mockReset()
    .mockImplementation((name) => Promise.resolve(name === "allower" ? allower : name === "poker" ? poker : refunder));
  mocks.subscribe.mockReset().mockReturnValue({ close: mocks.close, ready: Promise.resolve() });
  mocks.supervise.mockReset();
  mocks.whatsapp.mockReset().mockReturnValue(whatsapp);
  vi.doMock("@google-cloud/secret-manager", () => ({
    SecretManagerServiceClient: class {
      close = mocks.closeSecrets;
    },
  }));
  vi.doMock("ioredis", () => ({
    Redis: class {
      constructor(
        readonly redisUrl: string,
        readonly options: { maxRetriesPerRequest: null },
      ) {}
      quit = mocks.quit;
    },
  }));
  vi.doMock("../../supervise", async (importOriginal) => ({
    ...(await importOriginal<typeof Supervise>()),
    default: mocks.supervise,
  }));
  vi.doMock("../../utils/alchemy", () => ({ default: mocks.alchemy }));
  vi.doMock("../../utils/onesignal", () => ({ default: mocks.onesignal }));
  vi.doMock("../../utils/panda", () => ({ default: mocks.panda }));
  vi.doMock("../../utils/sardine", () => ({ default: mocks.sardine }));
  vi.doMock("../../utils/secret", () => ({ default: mocks.secret }));
  vi.doMock("../../utils/segment", () => ({ default: mocks.segment }));
  vi.doMock("../../utils/wallet", () => ({ signer: mocks.signer }));
  vi.doMock("../../utils/whatsapp", () => ({ default: mocks.whatsapp }));
  vi.doMock("../../workers/allow/worker", () => ({ default: mocks.allow }));
  vi.doMock("../../workers/chat/worker", () => ({ default: mocks.chat }));
  vi.doMock("../../workers/credit/worker", () => ({ default: mocks.credit }));
  vi.doMock("../../workers/hook/worker", () => ({ default: mocks.hook }));
  vi.doMock("../../utils/ramps/manteca", async (importOriginal) => ({
    ...(await importOriginal<object>()),
    default: mocks.manteca,
  }));
  vi.doMock("../../workers/mockfi/worker", () => ({ default: mocks.mockfi }));
  vi.doMock("../../workers/pay/worker", () => ({ default: mocks.pay }));
  vi.doMock("../../workers/poke/worker", () => ({ default: mocks.poke }));
  vi.doMock("../../workers/refund/worker", () => ({ default: mocks.refund }));
  vi.doMock("../../workers/subscribe/worker", () => ({ default: mocks.subscribe }));
});

describe("bin", () => {
  it("resolves allow private config before constructing and supervising its worker", async () => {
    await import("../../workers/allow/bin");

    const created = mocks.supervise.mock.calls[0]?.[1];
    if (!created) throw new Error("missing worker");
    expect(mocks.supervise).toHaveBeenCalledExactlyOnceWith("allow", created);
    await created;
    expect(mocks.secret.mock.calls.map(([secret]) => secret)).toStrictEqual(["redis-url", "allow-postgres-url"]);
    expect(new Set(mocks.secret.mock.calls.map(([, secrets]) => secrets)).size).toBe(1);
    expect(mocks.signer.mock.calls.map(([signer]) => signer)).toStrictEqual(["allower"]);
    expect(mocks.panda).not.toHaveBeenCalled();
    expect(mocks.allow).toHaveBeenCalledExactlyOnceWith({
      allower,
      bullmq: expect.objectContaining({ redisUrl: "redis-url", options: { maxRetriesPerRequest: null } }) as object,
      database,
    });
  });

  it("fails before constructing the allow worker without its allower account", async () => {
    const error = new Error("missing allower");
    mocks.signer.mockRejectedValueOnce(error);
    mocks.supervise.mockImplementation((_, created) => {
      created.catch(() => undefined);
    });

    await import("../../workers/allow/bin");
    const created = mocks.supervise.mock.calls[0]?.[1];
    if (!created) throw new Error("missing worker");

    await expect(created).rejects.toBe(error);
    expect(mocks.signer.mock.calls.map(([signer]) => signer)).toStrictEqual(["allower"]);
    expect(mocks.allow).not.toHaveBeenCalled();
  });

  it("resolves mockfi private config before constructing and supervising its worker", async () => {
    await import("../../workers/mockfi/bin");
    const created = mocks.supervise.mock.calls[0]?.[1];
    if (!created) throw new Error("missing worker");

    expect(mocks.supervise).toHaveBeenCalledExactlyOnceWith("mockfi", created);
    const handle = await created;
    expect(mocks.secret.mock.calls.map(([secret]) => secret)).toStrictEqual(["redis-url", "mockfi-postgres-url"]);
    expect(new Set(mocks.secret.mock.calls.map(([, secrets]) => secrets)).size).toBe(1);
    expect(mocks.signer.mock.calls.map(([signer]) => signer)).toStrictEqual(["bridger"]);
    expect(mocks.mockfi).toHaveBeenCalledExactlyOnceWith({
      bridger: refunder,
      bullmq: expect.objectContaining({ redisUrl: "redis-url", options: { maxRetriesPerRequest: null } }) as object,
      database,
    });
    const pool = mocks.mockfi.mock.calls[0]?.[0].database.$client;
    if (!pool) throw new Error("missing database");
    const { rows } = await pool.query("select current_database()");
    expect(rows).toStrictEqual([{ current_database: "postgres" }]);

    await handle.close();
    expect(mocks.close).toHaveBeenCalledOnce();
    expect(pool.ended).toBe(true);
  });

  it("fails before constructing the mockfi worker without its bridger account", async () => {
    const error = new Error("missing bridger");
    mocks.signer.mockRejectedValueOnce(error);
    mocks.supervise.mockImplementation((_, created) => {
      created.catch(() => undefined);
    });

    await import("../../workers/mockfi/bin");
    const created = mocks.supervise.mock.calls[0]?.[1];
    if (!created) throw new Error("missing worker");

    await expect(created).rejects.toBe(error);
    expect(mocks.mockfi).not.toHaveBeenCalled();
  });

  it("resolves chat config before constructing and supervising its worker", async () => {
    await import("../../workers/chat/bin");

    const created = mocks.supervise.mock.calls[0]?.[1];
    if (!created) throw new Error("missing worker");
    expect(mocks.supervise).toHaveBeenCalledExactlyOnceWith("chat", created);
    await created;
    expect(mocks.secret.mock.calls.map(([secret]) => secret)).toStrictEqual([
      "chat-anthropic-api-key",
      "redis-url",
      "chat-whatsapp-access-token",
    ]);
    expect(new Set(mocks.secret.mock.calls.map(([, secrets]) => secrets)).size).toBe(1);
    expect(mocks.chat).toHaveBeenCalledExactlyOnceWith({
      anthropicKey: "chat-anthropic-api-key",
      bullmq: expect.objectContaining({ redisUrl: "redis-url", options: { maxRetriesPerRequest: null } }) as object,
      whatsapp,
    });
    expect(mocks.whatsapp).toHaveBeenCalledExactlyOnceWith({
      from: "whatsapp",
      token: "chat-whatsapp-access-token",
    });
  });

  it("resolves credit private config before constructing and supervising its worker", async () => {
    await import("../../workers/credit/bin");

    const created = mocks.supervise.mock.calls[0]?.[1];
    if (!created) throw new Error("missing worker");
    expect(mocks.supervise).toHaveBeenCalledExactlyOnceWith("credit", created);
    await created;
    expect(mocks.secret.mock.calls.map(([secret]) => secret)).toStrictEqual([
      "redis-url",
      "credit-postgres-url",
      "credit-onesignal-api-keys",
    ]);
    expect(new Set(mocks.secret.mock.calls.map(([, secrets]) => secrets)).size).toBe(1);
    expect(mocks.onesignal).toHaveBeenCalledExactlyOnceWith("credit-onesignal-api-keys");
    expect(mocks.credit).toHaveBeenCalledExactlyOnceWith({
      bullmq: expect.objectContaining({ redisUrl: "redis-url", options: { maxRetriesPerRequest: null } }) as object,
      database,
      onesignal,
    });
  });

  it("resolves poke private config before constructing and supervising its worker", async () => {
    await import("../../workers/poke/bin");

    const created = mocks.supervise.mock.calls[0]?.[1];
    if (!created) throw new Error("missing worker");
    expect(mocks.supervise).toHaveBeenCalledExactlyOnceWith("poke", created);
    await created;
    expect(mocks.secret.mock.calls.map(([secret]) => secret)).toStrictEqual([
      "redis-url",
      "poke-onesignal-api-keys",
      "poke-segment-write-key",
    ]);
    expect(new Set(mocks.secret.mock.calls.map(([, secrets]) => secrets)).size).toBe(1);
    expect(mocks.onesignal).toHaveBeenCalledExactlyOnceWith("poke-onesignal-api-keys");
    expect(mocks.segment).toHaveBeenCalledExactlyOnceWith("poke-segment-write-key");
    expect(mocks.signer.mock.calls.map(([signer]) => signer)).toStrictEqual(["poker"]);
    expect(mocks.poke).toHaveBeenCalledExactlyOnceWith({
      bullmq: expect.objectContaining({ redisUrl: "redis-url", options: { maxRetriesPerRequest: null } }) as object,
      onesignal,
      poker,
      segment,
    });
  });

  it("fails before constructing the poke worker without its poker account", async () => {
    const error = new Error("missing poker");
    mocks.signer.mockRejectedValueOnce(error);
    mocks.supervise.mockImplementation((_, created) => {
      created.catch(() => undefined);
    });

    await import("../../workers/poke/bin");
    const created = mocks.supervise.mock.calls[0]?.[1];
    if (!created) throw new Error("missing worker");

    await expect(created).rejects.toBe(error);
    expect(mocks.signer.mock.calls.map(([signer]) => signer)).toStrictEqual(["poker"]);
    expect(mocks.poke).not.toHaveBeenCalled();
  });

  it("resolves refund private config before constructing and supervising its worker", async () => {
    await import("../../workers/refund/bin");

    const created = mocks.supervise.mock.calls[0]?.[1];
    if (!created) throw new Error("missing worker");
    expect(mocks.supervise).toHaveBeenCalledExactlyOnceWith("refund", created);
    await created;
    expect(mocks.secret.mock.calls.map(([secret]) => secret)).toStrictEqual([
      "redis-url",
      "refund-postgres-url",
      "refund-onesignal-api-keys",
      "refund-panda-api-key",
      "panda-api-url",
      "refund-panda-base-api-key",
      "panda-base-api-url",
      "refund-sardine-api-key",
      "sardine-api-url",
      "refund-segment-write-key",
    ]);
    expect(new Set(mocks.secret.mock.calls.map(([, secrets]) => secrets)).size).toBe(1);
    expect(mocks.signer.mock.calls.map(([signer]) => signer)).toStrictEqual(["refunder"]);
    expect(mocks.panda).toHaveBeenCalledExactlyOnceWith(
      { key: "refund-panda-api-key", url: "panda-api-url" },
      { key: "refund-panda-base-api-key", url: "panda-base-api-url" },
    );
    expect(mocks.refund).toHaveBeenCalledExactlyOnceWith({
      bullmq: expect.objectContaining({ redisUrl: "redis-url", options: { maxRetriesPerRequest: null } }) as object,
      database,
      onesignal,
      panda,
      refunder,
      sardine,
      segment,
    });
  });

  it("fails before constructing the refund worker without its refunder account", async () => {
    const error = new Error("missing refunder");
    mocks.signer.mockRejectedValue(error);
    mocks.supervise.mockImplementation((_, created) => {
      created.catch(() => undefined);
    });

    await import("../../workers/refund/bin");
    const created = mocks.supervise.mock.calls[0]?.[1];
    if (!created) throw new Error("missing worker");

    await expect(created).rejects.toBe(error);
    expect(mocks.refund).not.toHaveBeenCalled();
  });

  it("resolves hook private config before constructing and supervising its worker", async () => {
    await import("../../workers/hook/bin");

    const created = mocks.supervise.mock.calls[0]?.[1];
    if (!created) throw new Error("missing worker");
    expect(mocks.supervise).toHaveBeenCalledExactlyOnceWith("hook", created);
    await created;
    expect(mocks.secret.mock.calls.map(([secret]) => secret)).toStrictEqual([
      "redis-url",
      "hook-postgres-url",
      "hook-panda-api-key",
      "panda-api-url",
      "hook-panda-base-api-key",
      "panda-base-api-url",
    ]);
    expect(new Set(mocks.secret.mock.calls.map(([, secrets]) => secrets)).size).toBe(1);
    expect(mocks.panda).toHaveBeenCalledExactlyOnceWith(
      { key: "hook-panda-api-key", url: "panda-api-url" },
      { key: "hook-panda-base-api-key", url: "panda-base-api-url" },
    );
    expect(mocks.hook).toHaveBeenCalledExactlyOnceWith({
      bullmq: expect.objectContaining({ redisUrl: "redis-url", options: { maxRetriesPerRequest: null } }) as object,
      database,
      panda,
    });
  });

  it("fails before constructing the hook worker without its secrets", async () => {
    const error = new Error("missing secret");
    mocks.secret.mockRejectedValue(error);
    mocks.supervise.mockImplementation((_, created) => {
      created.catch(() => undefined);
    });

    await import("../../workers/hook/bin");
    const created = mocks.supervise.mock.calls[0]?.[1];
    if (!created) throw new Error("missing worker");

    await expect(created).rejects.toBe(error);
    expect(mocks.hook).not.toHaveBeenCalled();
  });

  it("resolves pay private config before constructing and supervising its worker", async () => {
    await import("../../workers/pay/bin");

    const created = mocks.supervise.mock.calls[0]?.[1];
    if (!created) throw new Error("missing worker");
    expect(mocks.supervise).toHaveBeenCalledExactlyOnceWith("pay", created);
    const handle = await created;
    expect(mocks.secret.mock.calls.map(([secret]) => secret)).toStrictEqual([
      "redis-url",
      "pay-manteca-api-key",
      "manteca-api-url",
    ]);
    expect(new Set(mocks.secret.mock.calls.map(([secret]) => secret))).toStrictEqual(
      new Set(modules.workers.pay.secrets.filter((secret) => secret !== "sentry-dsn")),
    );
    expect(new Set(mocks.secret.mock.calls.map(([, secrets]) => secrets)).size).toBe(1);
    expect(mocks.manteca).toHaveBeenCalledExactlyOnceWith("pay-manteca-api-key", "manteca-api-url");
    expect(mocks.pay).toHaveBeenCalledExactlyOnceWith({
      bullmq: expect.objectContaining({ redisUrl: "redis-url", options: { maxRetriesPerRequest: null } }) as object,
      manteca,
    });

    await handle.close();
    expect(mocks.close).toHaveBeenCalledOnce();
    expect(mocks.quit).toHaveBeenCalledOnce();
    expect(mocks.closeSecrets).toHaveBeenCalledOnce();
  });

  it("resolves subscribe private config before constructing and supervising its worker", async () => {
    await import("../../workers/subscribe/bin");

    const created = mocks.supervise.mock.calls[0]?.[1];
    if (!created) throw new Error("missing worker");
    expect(mocks.supervise).toHaveBeenCalledExactlyOnceWith("subscribe", created);
    await created;
    expect(mocks.secret.mock.calls.map(([secret]) => secret)).toStrictEqual([
      "subscribe-alchemy-webhooks-key",
      "redis-url",
      "subscribe-postgres-url",
    ]);
    expect(new Set(mocks.secret.mock.calls.map(([, secrets]) => secrets)).size).toBe(1);
    expect(mocks.alchemy).toHaveBeenCalledExactlyOnceWith("subscribe-alchemy-webhooks-key");
    expect(mocks.subscribe).toHaveBeenCalledExactlyOnceWith({
      alchemy,
      bullmq: expect.objectContaining({ redisUrl: "redis-url", options: { maxRetriesPerRequest: null } }) as object,
      database,
    });
  });
});

type Handle = {
  close(): Promise<void>;
  ready: Promise<void>;
};
