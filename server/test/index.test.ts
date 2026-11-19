import "./mocks/sentry";

import { Hono } from "hono";
import { anvil, optimism, optimismSepolia } from "viem/chains";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import appOrigin, { origins, related } from "../utils/appOrigin";

import type * as Api from "../api";
import type * as Supervise from "../supervise";
import type * as Events from "../utils/events";
import type * as Chain from "@exactly/common/generated/chain";

const hooks = {
  activity: vi.fn<() => Hook>(),
  block: vi.fn<() => Hook>(),
  bridge: vi.fn<() => Hook>(),
  manteca: vi.fn<() => Hook>(),
  panda: vi.fn<() => Hook>(),
  persona: vi.fn<() => Hook>(),
};
const workers = { hook: vi.fn<() => Worker>(), maturity: vi.fn<() => Worker>(), ramp: vi.fn<() => Worker>() };
const closers = {
  block: vi.fn<() => Promise<void>>(),
  hook: vi.fn<() => Promise<void>>(),
  maturity: vi.fn<() => Promise<void>>(),
  ramp: vi.fn<() => Promise<void>>(),
};
const mocks = {
  api: vi.fn<(config: { business: boolean }) => Hook>(),
  listen: vi.fn<typeof Events.listen>(),
  supervise: vi.fn<(name: string, created: Promise<Handle>) => void>(),
};

afterEach(() => {
  vi.unstubAllEnvs();
});

beforeEach(() => {
  vi.resetModules();
  mocks.api
    .mockReset()
    .mockReturnValue({ app: new Hono().get("/", (c) => c.json({ api: true })), ready: Promise.resolve() });
  mocks.supervise.mockReset();
  for (const [name, create] of Object.entries(hooks)) {
    create.mockReset().mockReturnValue({
      app: new Hono().post("/", (c) => c.json({ hook: name })),
      ready: Promise.resolve(),
      ...(name === "block" && { close: closers.block }),
    });
    vi.doMock(`../hooks/${name}`, () => ({ default: create }));
  }
  closers.block.mockReset().mockResolvedValue();
  for (const name of ["hook", "maturity", "ramp"] as const) {
    closers[name].mockReset().mockResolvedValue();
    workers[name].mockReset().mockReturnValue({ close: closers[name], ready: Promise.resolve() });
  }
  vi.doMock("../api", async (importOriginal) => ({ ...(await importOriginal<typeof Api>()), default: mocks.api }));
  vi.doMock("../utils/events", async (importOriginal) => {
    const events = await importOriginal<typeof Events>();
    mocks.listen.mockReset().mockImplementation(events.listen);
    return { ...events, listen: mocks.listen };
  });
  vi.doMock("../supervise", async (importOriginal) => ({
    ...(await importOriginal<typeof Supervise>()),
    default: mocks.supervise,
  }));
  vi.doMock("../workers/hook/worker", () => ({ default: workers.hook }));
  vi.doMock("../workers/maturity/worker", () => ({ default: workers.maturity }));
  vi.doMock("../workers/ramp/worker", () => ({ default: workers.ramp }));
});

describe("server", () => {
  it.each([
    {
      disabled: undefined,
      enabled: ["api", "web", "activity", "block", "bridge", "manteca", "panda", "persona", "hook", "maturity", "ramp"],
    },
    {
      disabled: "",
      enabled: ["api", "web", "activity", "block", "bridge", "manteca", "panda", "persona", "hook", "maturity", "ramp"],
    },
    {
      disabled: "activity,maturity,hook,ramp",
      enabled: ["api", "web", "block", "bridge", "manteca", "panda", "persona"],
    },
    {
      disabled: "api",
      enabled: ["web", "activity", "block", "bridge", "manteca", "panda", "persona", "hook", "maturity", "ramp"],
    },
    {
      disabled: "web",
      enabled: ["api", "activity", "block", "bridge", "manteca", "panda", "persona", "hook", "maturity", "ramp"],
    },
    {
      disabled: "api,web",
      enabled: ["activity", "block", "bridge", "manteca", "panda", "persona", "hook", "maturity", "ramp"],
    },
  ])("starts only enabled modules when disabling $disabled", async ({ disabled, enabled }) => {
    if (disabled !== undefined) vi.stubEnv("DISABLED_MODULES", disabled);

    const { default: app } = await import("../index");
    const created = mocks.supervise.mock.calls[0]?.[1];
    if (!created) throw new Error("missing server");
    const handle = await created;

    await expect(handle.ready).resolves.toHaveLength(
      9 + enabled.filter((name) => name in { ...hooks, ...workers }).length,
    );
    expect(mocks.api.mock.calls.map(([{ business }]) => business)).toStrictEqual(enabled.includes("api") ? [true] : []);
    expect(mocks.listen).toHaveBeenCalledTimes(enabled.includes("api") ? 1 : 0);
    for (const [name, create] of Object.entries({ ...hooks, ...workers })) {
      expect(create).toHaveBeenCalledTimes(enabled.includes(name) ? 1 : 0);
    }
    const responses = await Promise.all(
      Object.keys(hooks).map(async (name) => {
        const response = await app.request(`/hooks/${name}`, { method: "POST" });
        return [name, response.status, await response.text()];
      }),
    );
    const page = await app.request("/+not-found.html");
    const body = await page.text();
    expect(responses).toStrictEqual(
      Object.keys(hooks).map((name) =>
        enabled.includes(name) ? [name, 200, JSON.stringify({ hook: name })] : [name, 404, body],
      ),
    );
    expect(page.headers.get("content-security-policy-report-only") ?? "absent").toMatch(
      enabled.includes("web") ? /^default-src 'self'; / : /^absent$/,
    );
    const [api, webauthn] = await Promise.all([app.request("/api"), app.request("/.well-known/webauthn")]);
    expect([api.status, await api.text()]).toStrictEqual(
      enabled.includes("api") ? [200, JSON.stringify({ api: true })] : [404, body],
    );
    expect([webauthn.status, await webauthn.text()]).toStrictEqual(
      enabled.includes("web")
        ? [200, JSON.stringify({ origins: [...origins.slice(1), ...related, appOrigin] })]
        : [404, body],
    );
    await handle.close();
    for (const [name, close] of Object.entries(closers)) {
      expect(close).toHaveBeenCalledTimes(enabled.includes(name) ? 1 : 0);
    }
  });

  it.each([
    { id: anvil.id, testnet: true, source: "indexer" },
    { id: optimismSepolia.id, testnet: true, source: "indexer" },
    { id: optimism.id, testnet: false, source: "alchemy" },
  ])("reads hooks from $source on chain $id", async ({ id, testnet, source }) => {
    vi.doMock("@exactly/common/generated/chain", async (importOriginal) => {
      const original = await importOriginal<typeof Chain>();
      return { ...original, default: { ...original.default, id, testnet } };
    });

    await import("../index");

    expect(hooks.block).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ source }));
    vi.doUnmock("@exactly/common/generated/chain");
  });

  it.each([
    { key: undefined, tenants: ["OP"] },
    { key: "base", tenants: ["OP", "BASE"] },
  ])("serves the base program when its key is $key", async ({ key, tenants }) => {
    if (key) {
      vi.stubEnv("PANDA_BASE_API_KEY", key);
      vi.stubEnv("PANDA_BASE_API_URL", "https://base.panda.test");
    }

    await import("../index");

    const [options] = mocks.api.mock.calls[0] as unknown as [{ panda: { tenants: () => string[] } }];
    expect(options.panda.tenants()).toStrictEqual(tenants);
  });

  it("disables business", async () => {
    vi.stubEnv("DISABLED_MODULES", "business");

    await import("../index");

    expect(mocks.api).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ business: false }));
    for (const create of Object.values({ ...hooks, ...workers })) expect(create).toHaveBeenCalledOnce();
  });

  it("disables api without its config", async () => {
    vi.stubEnv("DISABLED_MODULES", "api");
    vi.stubEnv("AUTH_SECRET", "");
    vi.stubEnv("INTERCOM_IDENTITY_KEY", "");
    vi.stubEnv("WALLET_EXTENSION_SECRET", "");

    await import("../index");
    const handle = await mocks.supervise.mock.calls[0]?.[1];
    if (!handle) throw new Error("missing server");

    expect(mocks.api).not.toHaveBeenCalled();
    expect(mocks.listen).not.toHaveBeenCalled();
    for (const create of Object.values({ ...hooks, ...workers })) expect(create).toHaveBeenCalledOnce();
    await handle.ready;
    await handle.close();
  });

  it("disables pax without its config", async () => {
    vi.stubEnv("DISABLED_MODULES", "pax");
    vi.stubEnv("PAX_API_KEY", "");
    vi.stubEnv("PAX_API_URL", "");
    vi.stubEnv("PAX_ASSOCIATE_ID_KEY", "");

    await import("../index");

    expect(mocks.api).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ business: true, pax: undefined }));
    expect(hooks.persona).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pax: undefined }));
    for (const create of Object.values({ ...hooks, ...workers })) expect(create).toHaveBeenCalledOnce();
  });

  it.each([
    { name: "AUTH_SECRET", error: "auth" },
    { name: "INTERCOM_IDENTITY_KEY", error: "intercom" },
    { name: "PAX_API_KEY", error: "pax key" },
    { name: "PAX_API_URL", error: "pax url" },
    { name: "PAX_ASSOCIATE_ID_KEY", error: "pax associate" },
    { name: "WALLET_EXTENSION_SECRET", error: "wallet" },
  ])("rejects missing $name before starting", async ({ name, error }) => {
    vi.stubEnv(name, "");

    await expect(import("../index")).rejects.toThrow(error);
    expect(mocks.api).not.toHaveBeenCalled();
    for (const create of Object.values({ ...hooks, ...workers })) expect(create).not.toHaveBeenCalled();
    expect(mocks.supervise).not.toHaveBeenCalled();
  });

  it("rejects unknown modules before starting any", async () => {
    vi.stubEnv("DISABLED_MODULES", "activity,unknown");

    await expect(import("../index")).rejects.toThrow("unknown module");
    for (const create of Object.values({ ...hooks, ...workers })) expect(create).not.toHaveBeenCalled();
    expect(mocks.supervise).not.toHaveBeenCalled();
  });
});

type Hook = { app: Hono; close?: () => Promise<void>; ready: Promise<unknown> };
type Worker = { close: () => Promise<void>; ready: Promise<unknown> };
type Handle = { app: Hono; close(): Promise<unknown>; ready: Promise<unknown[]> };
