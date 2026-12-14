import "./mocks/sentry";

import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as Supervise from "../supervise";
import type { Context } from "hono";

const hooks = {
  activity: vi.fn<() => Hook>(),
  block: vi.fn<() => Hook>(),
  bridge: vi.fn<() => Hook>(),
  manteca: vi.fn<() => Hook>(),
  panda: vi.fn<() => Hook>(),
  persona: vi.fn<() => Hook>(),
  sardine: vi.fn<() => Hook>(),
};
const workers = { hook: vi.fn<() => Worker>(), maturity: vi.fn<() => Worker>(), pay: vi.fn<() => Worker>() };
const closers = {
  hook: vi.fn<() => Promise<void>>(),
  maturity: vi.fn<() => Promise<void>>(),
  pay: vi.fn<() => Promise<void>>(),
};
const mocks = {
  api: vi.fn<() => Hook>(),
  supervise: vi.fn<(name: string, created: Promise<Handle>) => void>(),
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock("@exactly/common/domain");
  vi.doUnmock("@hono/node-server/serve-static");
});

beforeEach(() => {
  vi.resetModules();
  mocks.api.mockReset().mockReturnValue({ app: new Hono(), ready: Promise.resolve() });
  mocks.supervise.mockReset();
  for (const [name, create] of Object.entries(hooks)) {
    create.mockReset().mockReturnValue({
      app: new Hono().post("/", (c) => c.json({ hook: name })),
      ready: Promise.resolve(),
    });
    vi.doMock(`../hooks/${name}`, () => ({ default: create }));
  }
  for (const name of ["hook", "maturity", "pay"] as const) {
    closers[name].mockReset().mockResolvedValue();
    workers[name].mockReset().mockReturnValue({ close: closers[name], ready: Promise.resolve() });
  }
  vi.doMock("../api", () => ({ default: mocks.api }));
  vi.doMock("../supervise", async (importOriginal) => ({
    ...(await importOriginal<typeof Supervise>()),
    default: mocks.supervise,
  }));
  vi.doMock("../utils/maturity", () => ({ default: workers.maturity }));
  vi.doMock("../workers/hook/worker", () => ({ default: workers.hook }));
  vi.doMock("../workers/pay/worker", () => ({ default: workers.pay }));
});

describe("server", () => {
  it.each([
    {
      disabled: undefined,
      enabled: ["activity", "block", "bridge", "manteca", "panda", "persona", "hook", "maturity", "pay"],
    },
    {
      disabled: "",
      enabled: ["activity", "block", "bridge", "manteca", "panda", "persona", "hook", "maturity", "pay"],
    },
    { disabled: "activity,maturity,hook,pay", enabled: ["block", "bridge", "manteca", "panda", "persona"] },
  ])("starts only enabled modules when disabling $disabled", async ({ disabled, enabled }) => {
    if (disabled !== undefined) vi.stubEnv("DISABLED_MODULES", disabled);

    const { default: app } = await import("../index");
    const created = mocks.supervise.mock.calls[0]?.[1];
    if (!created) throw new Error("missing server");
    const handle = await created;

    await expect(handle.ready).resolves.toHaveLength(9 + enabled.length);
    expect(mocks.api).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ business: true }));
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
    await handle.close();
    for (const [name, close] of Object.entries(closers)) {
      expect(close).toHaveBeenCalledTimes(enabled.includes(name) ? 1 : 0);
    }
  });

  it.each([
    { secret: "sardine", disabled: undefined, status: 200, calls: [[{ webhookSecret: "sardine" }]] },
    { secret: "sardine", disabled: "sardine", status: 404, calls: [] },
    { secret: "", disabled: "sardine", status: 404, calls: [] },
  ])(
    "serves sardine hook with secret $secret when disabling $disabled",
    async ({ secret, disabled, status, calls }) => {
      vi.stubEnv("SARDINE_WEBHOOK_SECRET", secret);
      if (disabled !== undefined) vi.stubEnv("DISABLED_MODULES", disabled);

      const { default: app } = await import("../index");
      const created = mocks.supervise.mock.calls[0]?.[1];
      if (!created) throw new Error("missing server");
      const handle = await created;
      const response = await app.request("/hooks/sardine", { method: "POST" });

      expect(response.status).toBe(status);
      expect(hooks.sardine.mock.calls).toMatchObject(calls);
      await handle.close();
    },
  );

  it("disables business", async () => {
    vi.stubEnv("DISABLED_MODULES", "business");
    vi.stubEnv("SARDINE_WEBHOOK_SECRET", "sardine");

    await import("../index");

    expect(mocks.api).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ business: false }));
    for (const create of Object.values({ ...hooks, ...workers })) expect(create).toHaveBeenCalledOnce();
  });

  it("disables pax without its config", async () => {
    vi.stubEnv("DISABLED_MODULES", "pax");
    vi.stubEnv("PAX_API_KEY", "");
    vi.stubEnv("PAX_API_URL", "");
    vi.stubEnv("PAX_ASSOCIATE_ID_KEY", "");
    vi.stubEnv("SARDINE_WEBHOOK_SECRET", "sardine");

    await import("../index");

    expect(mocks.api).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ business: true, pax: undefined }));
    expect(hooks.persona).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pax: undefined }));
    for (const create of Object.values({ ...hooks, ...workers })) expect(create).toHaveBeenCalledOnce();
  });

  it.each([
    { name: "PAX_API_KEY", error: "pax key" },
    { name: "PAX_API_URL", error: "pax url" },
    { name: "PAX_ASSOCIATE_ID_KEY", error: "pax associate" },
  ])("rejects missing $name before starting", async ({ name, error }) => {
    vi.stubEnv(name, "");

    await expect(import("../index")).rejects.toThrow(error);
    for (const create of Object.values({ ...hooks, ...workers })) expect(create).not.toHaveBeenCalled();
    expect(mocks.supervise).not.toHaveBeenCalled();
  });

  it("rejects unknown modules before starting any", async () => {
    vi.stubEnv("DISABLED_MODULES", "activity,chat");

    await expect(import("../index")).rejects.toThrow("unknown module");
    for (const create of Object.values({ ...hooks, ...workers })) expect(create).not.toHaveBeenCalled();
    expect(mocks.supervise).not.toHaveBeenCalled();
  });

  it("caches hashed assets and revalidates the rest", async () => {
    const modified = new Date(0).toUTCString();
    const page = (c: Context) => c.body("app", 200, { "Last-Modified": modified });
    vi.doMock("@hono/node-server/serve-static", () => ({ serveStatic: () => page }));

    const { default: app } = await import("../index");
    const responses = await Promise.all([
      app.request("/_expo/static/js/web/entry-0.js"),
      app.request("/assets/icon.0.png"),
      app.request("/"),
      app.request("/", { headers: { "If-Modified-Since": modified } }),
      app.request("/", { headers: { "If-Modified-Since": new Date(1000).toUTCString() } }),
      app.request("/", { headers: { "If-Modified-Since": modified, "If-None-Match": '"other"' } }),
    ]);

    expect(responses.map(({ status, headers }) => [status, headers.get("cache-control")])).toStrictEqual([
      [200, "public, max-age=31536000, immutable"],
      [200, "public, max-age=31536000, immutable"],
      [200, "no-cache"],
      [304, "no-cache"],
      [200, "no-cache"],
      [200, "no-cache"],
    ]);
  });

  it.each([
    { domain: "localhost", local: true },
    { domain: "exa.localhost", local: true },
    { domain: "notlocalhost", local: false }, // cspell:ignore notlocalhost
    { domain: "web.exactly.app", local: false },
  ])("allows local services on $domain: $local", async ({ domain, local }) => {
    const deployed = await connectSources("web.exactly.app");
    const sources = await connectSources(domain);

    expect(deployed).toContain("https://*.g.alchemy.com");
    expect(
      deployed.filter((source) => source !== "'self'" && !/^(?:https|wss):\/\/(?:\*\.)?[\w-]+\.[\w.-]+$/.test(source)),
    ).toStrictEqual([]);
    expect(sources.filter((source) => deployed.includes(source))).toStrictEqual(deployed);
    expect(sources.filter((source) => !deployed.includes(source))).toStrictEqual(
      local ? ["http://localhost:3000", "http://localhost:8969", "http://127.0.0.1:8545", "http://127.0.0.1:9944"] : [],
    );
  });
});

type Hook = { app: Hono; ready: Promise<unknown> };
type Worker = { close: () => Promise<void>; ready: Promise<unknown> };
type Handle = { app: Hono; close(): Promise<unknown>; ready: Promise<unknown[]> };

async function connectSources(domain: string) {
  vi.resetModules();
  vi.doMock("@exactly/common/domain", () => ({ default: domain }));
  vi.doMock("@hono/node-server/serve-static", () => ({ serveStatic: () => staticPage }));
  const { default: app } = await import("../index");
  const response = await app.request("/");
  expect(response.status).toBe(200);
  return (
    response.headers
      .get("content-security-policy-report-only")
      ?.split(";")
      .map((directive) => directive.trim().split(" "))
      .find(([name]) => name === "connect-src")
      ?.slice(1) ?? []
  );
}

function staticPage(c: Context) {
  return c.body("app");
}
