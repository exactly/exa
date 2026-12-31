/// <reference types="vite/client" />
import "../mocks/sentry";

import { captureException } from "@sentry/node";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { uniqueSymbol } from "hono-openapi";
import assert from "node:assert";
import { createHmac } from "node:crypto";
import { env } from "node:process";
import { object, parse, string } from "valibot";
import { keccak256, padHex, slice, toHex, zeroAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { createSiweMessage } from "viem/siwe";
import { afterAll, afterEach, beforeAll, describe, expect, expectTypeOf, it, onTestFinished, vi } from "vitest";

import chain from "@exactly/common/generated/chain";

import database, { credentials, organizations, sessions, sources, users } from "../../database";
import androidFingerprints from "../../utils/android/fingerprints";
import authSecret from "../../utils/authSecret";

import type createApi from "../../api";
import type { ErrorCode, ExaAPI } from "../../api";
import type { ServeStaticOptions } from "@hono/node-server/serve-static";
import type { Context, Env, Next, Schema } from "hono";
import type { hc, InferResponseType } from "hono/client";
import type { SuccessStatusCode } from "hono/utils/http-status";

vi.mock("../../utils/wallet", () => ({ default: vi.fn() }));
vi.mock("node:dns/promises", () => ({
  resolve4: vi.fn().mockResolvedValue(["1.1.1.1"]),
  resolve6: vi.fn().mockResolvedValue([]),
}));

const { files, modified } = vi.hoisted(() => ({
  files: new Set([
    "/",
    "/+not-found.html",
    "/_expo/static/js/web/entry-0.js",
    "/about.html",
    "/assets/icon.0.png",
    "/docs/",
    "/v1.0/page.html",
  ]),
  modified: new Date(0).toUTCString(),
}));

vi.mock("@hono/node-server/serve-static", () => ({
  serveStatic:
    ({ rewriteRequestPath }: ServeStaticOptions) =>
    (c: Context<Env>, next: Next) => {
      if (c.req.method !== "GET" && c.req.method !== "HEAD") return next();
      const path = rewriteRequestPath?.(c.req.path, c) ?? c.req.path;
      return files.has(path) ? c.body(path, 200, { "Last-Modified": modified }) : next();
    },
}));

afterAll(() => {
  vi.unstubAllEnvs();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock("@exactly/common/domain");
  vi.resetModules();
});

beforeAll(() => {
  vi.resetModules();
  for (const name of Object.keys(env)) vi.stubEnv(name, undefined); // eslint-disable-line unicorn/no-useless-undefined
});

describe("api", () => {
  it("loads the factory without environment variables", async () => {
    await expect(import("../../api").then(({ default: api }) => api)).resolves.toBeTypeOf("function");
    const { default: origin, origins } = await import("../../utils/appOrigin");
    expect(origins).toStrictEqual([origin]);
  });

  it("resolves only configured frontend origins, including behind a tls proxy", async () => {
    vi.stubEnv("APP_ORIGINS", "https://secondary.example");
    vi.resetModules();
    const { default: appOrigin, origin, origins } = await import("../../utils/appOrigin");

    expect(origins).toStrictEqual([appOrigin, "https://secondary.example"]);
    expect(origin(new Request("http://secondary.example/api"))).toBe("https://secondary.example");
    expect(origin(new Request("http://internal/api", { headers: { origin: "https://secondary.example" } }))).toBe(
      "https://secondary.example",
    );
    expect(origin(new Request("http://internal/api"))).toBe(appOrigin);
    expect(origin(new Request("http://internal/api", { headers: { origin: "https://untrusted.example" } }))).toBe(
      appOrigin,
    );
    expect(origin(new Request("http://internal/api", { headers: { origin: "toString" } }))).toBe(appOrigin);
  });

  it("uses the localhost frontend authority without an origin header", async () => {
    vi.stubEnv("APP_ORIGINS", "");
    vi.doMock("@exactly/common/domain", () => ({ default: "localhost" }));
    vi.resetModules();
    try {
      const { default: appOrigin, origin, origins } = await import("../../utils/appOrigin");
      expect(appOrigin).toBe("http://localhost:8081");
      expect(origins).toStrictEqual([appOrigin]);
      expect(origin(new Request("http://internal/api"))).toBe(appOrigin);
    } finally {
      vi.doUnmock("@exactly/common/domain");
      vi.resetModules();
    }
  });

  it.each(["", "  ", " , , "])("ignores empty configured origins: %j", async (value) => {
    vi.stubEnv("APP_ORIGINS", value);
    vi.resetModules();
    const { default: appOrigin, origins } = await import("../../utils/appOrigin");
    expect(origins).toStrictEqual([appOrigin]);
  });

  it("normalizes and deduplicates configured origins", async () => {
    const { default: appOrigin } = await import("../../utils/appOrigin");
    vi.stubEnv(
      "APP_ORIGINS",
      ` ${appOrigin}/, HTTPS://SECONDARY.example:443/, https://user:password@secondary.example/app?query=value#fragment, http://localhost:8081/, https://secondary.example:8443/, , `,
    );
    vi.resetModules();
    const { origin, origins } = await import("../../utils/appOrigin");

    expect(origins).toStrictEqual([
      appOrigin,
      "https://secondary.example",
      "http://localhost:8081",
      "https://secondary.example:8443",
    ]);
    expect(origin(new Request("http://internal/api", { headers: { origin: "https://secondary.example" } }))).toBe(
      "https://secondary.example",
    );
  });

  it.each(["invalid", "https://secondary.example:invalid", "file:///frontend"])(
    "rejects invalid configured origins: %s",
    async (value) => {
      vi.stubEnv("APP_ORIGINS", value);
      vi.resetModules();
      await expect(import("../../utils/appOrigin")).rejects.toThrow();
    },
  );

  it.each([
    {
      domain: "base-sepolia.exactly.app",
      id: "sandbox.exactly.app",
      accepted: ["sandbox.exactly.app", "base-sepolia.exactly.app"],
      related: [],
    },
    {
      domain: "base.exactly.app",
      id: "web.exactly.app",
      accepted: ["web.exactly.app", "base.exactly.app"],
      related: [],
    },
    {
      domain: "sandbox.exactly.app",
      id: "sandbox.exactly.app",
      accepted: ["sandbox.exactly.app"],
      related: ["https://base-sepolia.exactly.app"],
    },
    {
      domain: "web.exactly.app",
      id: "web.exactly.app",
      accepted: ["web.exactly.app"],
      related: ["https://base.exactly.app", "https://business.exactly.app"],
    },
    {
      domain: "exa.localhost",
      id: "exa.localhost",
      accepted: ["exa.localhost"],
      related: ["https://business.localhost"],
    },
  ])("binds passkeys on $domain to $id", async ({ domain, id, accepted, related }) => {
    vi.stubEnv("APP_ORIGINS", "");
    vi.doMock("@exactly/common/domain", () => ({ default: domain }));
    vi.resetModules();
    const rp = await import("@exactly/common/rpId");
    const appOrigin = await import("../../utils/appOrigin");
    expect(rp.default).toBe(id);
    expect(rp.accepted).toStrictEqual(accepted);
    expect(appOrigin.related).toStrictEqual(related);
  });

  it.each(["localhost", "sandbox.exactly.app"])(
    "keeps integrator authentication on primary domain %s",
    async (domain) => {
      vi.stubEnv("APP_ORIGINS", "https://secondary.example");
      vi.doMock("@exactly/common/domain", () => ({ default: domain }));
      vi.resetModules();
      const [{ default: api }, authentication, { default: origin }, { default: client }] = await Promise.all([
        import("../../api"),
        import("../../utils/auth"),
        import("../../utils/appOrigin"),
        import("../../utils/publicClient"),
      ]);
      const auth = authentication.default(database, authSecret);
      const context = await auth.$context;
      vi.spyOn(authentication, "default").mockReturnValue(auth);
      const app = mount(api);

      expect(authentication.default).toHaveBeenCalledExactlyOnceWith(database, authSecret);
      expect(auth.options.baseURL).toBe(origin);
      expect(auth.options.trustedOrigins).toStrictEqual([origin]);
      expect(auth.options.plugins.find((plugin) => plugin.id === "siwe")?.options.domain).toBe(new URL(origin).host);
      const account = privateKeyToAccount(padHex("0xa11ce"));
      const nonce = await app.request(`${origin}/api/auth/siwe/nonce`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ walletAddress: account.address, chainId: chain.id }),
      });
      expect(nonce.status).toBe(200);
      const message = createSiweMessage({
        address: account.address,
        chainId: chain.id,
        domain: "secondary.example",
        nonce: parse(object({ nonce: string() }), await nonce.json()).nonce,
        scheme: "https",
        uri: "https://secondary.example",
        version: "1",
      });
      vi.spyOn(client, "verifyMessage").mockResolvedValue(false);
      const secondary = await app.request(`${origin}/api/auth/siwe/verify`, {
        method: "POST",
        headers: { origin: "https://secondary.example", "content-type": "application/json" },
        body: JSON.stringify({
          walletAddress: account.address,
          chainId: chain.id,
          message,
          signature: await account.signMessage({ message }),
        }),
      });
      expect(secondary.status).toBe(401);
      await expect(secondary.json()).resolves.toStrictEqual({
        code: "UNAUTHORIZED_SIWE_MESSAGE_MISMATCH",
        message: "Unauthorized: SIWE message does not match the expected nonce, domain, address, or chain ID",
        status: 401,
      });
      expect(client.verifyMessage).not.toHaveBeenCalled();
      const user = await context.internalAdapter.createUser(
        { name: "origin", email: `${crypto.randomUUID()}@example.com`, emailVerified: true },
        { method: "siwe" },
      );
      onTestFinished(async () => {
        await database.delete(users).where(eq(users.id, user.id));
      });
      const session = await context.internalAdapter.createSession(user.id);
      assert.ok(session);
      const signature = createHmac("sha256", authSecret).update(session.token).digest("base64");
      const headers = new Headers({
        origin,
        cookie: `${context.authCookies.sessionToken.name}=${encodeURIComponent(`${session.token}.${signature}`)}`,
      });
      const organization = await auth.api.createOrganization({
        headers,
        body: { name: "origin", slug: crypto.randomUUID() },
      });
      assert.ok(organization);
      onTestFinished(async () => {
        await database.delete(sources).where(eq(sources.id, organization.id));
        await database.delete(organizations).where(eq(organizations.id, organization.id));
      });

      const cookies = new Headers(headers);
      cookies.delete("origin");
      for (const options of [{ headers }, { headers: cookies }]) {
        const login = await app.request(`${origin}/api/auth/get-session`, options);
        expect(login.status).toBe(200);
        await expect(login.json()).resolves.toStrictEqual(
          await Response.json(await auth.api.getSession(options)).json(),
        );

        const empty = await app.request(`${origin}/api/webhook`, options);
        expect(empty.status).toBe(200);
        await expect(empty.json()).resolves.toStrictEqual({});
      }

      const post = await app.request(`${origin}/api/webhook/test`, {
        method: "POST",
        headers: new Headers({ ...Object.fromEntries(headers), "content-type": "application/json" }),
        body: JSON.stringify({ url: "https://example.com" }),
      });
      expect(post.status).toBe(201);
      const created = parse(object({ name: string(), url: string(), secret: string() }), await post.json());
      expect(created).toStrictEqual({
        name: "test",
        url: "https://example.com",
        secret: expect.stringMatching(/^[\da-f]{64}$/) as unknown,
      });
      expect(await database.query.sources.findFirst({ where: eq(sources.id, organization.id) })).toStrictEqual({
        id: organization.id,
        config: { type: "integrator", webhooks: { test: { url: created.url, secret: created.secret } } },
      });

      const patch = await app.request(`${origin}/api/webhook/test`, {
        method: "PATCH",
        headers: new Headers({ ...Object.fromEntries(headers), "content-type": "application/json" }),
        body: JSON.stringify({ url: "https://updated.example.com" }),
      });
      expect(patch.status).toBe(200);
      await expect(patch.json()).resolves.toStrictEqual({ name: "test", url: "https://updated.example.com" });
      const get = await app.request(`${origin}/api/webhook/test`, { headers });
      expect(get.status).toBe(200);
      await expect(get.json()).resolves.toStrictEqual({ url: "https://updated.example.com" });
      const remove = await app.request(`${origin}/api/webhook/test`, { method: "DELETE", headers });
      expect(remove.status).toBe(200);
      await expect(remove.json()).resolves.toStrictEqual({ code: "ok" });
      expect(await database.query.sources.findFirst({ where: eq(sources.id, organization.id) })).toBeUndefined();

      const unauthorized = await app.request("http://internal/api/webhook");
      expect(unauthorized.status).toBe(401);
      await expect(unauthorized.json()).resolves.toStrictEqual({ code: "unauthorized" });
      expect(captureException).not.toHaveBeenCalled();
    },
  );

  it("forbids app sessions on better-auth routes but sign-out", async () => {
    const [{ default: api }, { default: createAuth }, { default: origin }] = await Promise.all([
      import("../../api"),
      import("../../utils/auth"),
      import("../../utils/appOrigin"),
    ]);
    const app = mount(api);
    const context = await createAuth(database, authSecret).$context;
    const user = await context.internalAdapter.createUser(
      { name: "app", email: `${crypto.randomUUID()}@example.com`, emailVerified: false },
      { method: "webauthn" },
    );
    const credential = crypto.randomUUID();
    await database.insert(credentials).values({
      id: credential,
      publicKey: new Uint8Array(20),
      factory: zeroAddress,
      account: slice(keccak256(toHex(credential)), 12),
    });
    onTestFinished(async () => {
      await database.delete(users).where(eq(users.id, user.id));
      await database.delete(credentials).where(eq(credentials.id, credential));
    });
    const session = await context.internalAdapter.createSession(user.id, false, { credentialId: credential });
    assert.ok(session);
    const { expiresIn, updateAge } = context.sessionConfig;
    await database
      .update(sessions)
      .set({ expiresAt: new Date(Date.now() + (expiresIn - updateAge) * 1000 - 1000) })
      .where(eq(sessions.token, session.token));
    const stored = await database.query.sessions.findFirst({ where: eq(sessions.token, session.token) });
    const signature = createHmac("sha256", authSecret).update(session.token).digest("base64");
    const cookie = `${context.authCookies.sessionToken.name}=${encodeURIComponent(`${session.token}.${signature}`)}`;
    const before = await database.query.users.findFirst({ where: eq(users.id, user.id) });

    for (const [method, path] of [
      ["GET", "get-session"],
      ["GET", "list-sessions"],
      ["GET", "list-accounts"],
      ["GET", "organization/list"],
      ["POST", "organization/create"],
      ["POST", "update-user"],
      ["POST", "revoke-sessions"],
      ["POST", "sign-out/"],
      ["POST", "signout"],
      ["POST", "siwe/verify"],
    ] as const) {
      const forbidden = await app.request(`${origin}/api/auth/${path}`, {
        method,
        ...(method === "POST"
          ? {
              headers: { cookie, "content-type": "application/json" },
              body: JSON.stringify({ name: "forbidden", slug: crypto.randomUUID() }),
            }
          : { headers: { cookie } }),
      });
      expect(forbidden.status, `${method} ${path}`).toBe(403);
      expect(forbidden.headers.getSetCookie()).toStrictEqual([]);
      await expect(forbidden.json()).resolves.toStrictEqual({ code: "forbidden" });
    }
    await expect(
      database.query.sessions.findFirst({ where: eq(sessions.token, session.token) }),
    ).resolves.toStrictEqual(stored);
    await expect(database.query.users.findFirst({ where: eq(users.id, user.id) })).resolves.toStrictEqual(before);

    const out = await app.request(`${origin}/api/auth/sign-out`, {
      method: "POST",
      headers: { origin, cookie },
    });
    expect(out.status).toBe(200);
    await expect(out.json()).resolves.toStrictEqual({ success: true });
    await expect(
      database.query.sessions.findFirst({ where: eq(sessions.token, session.token) }),
    ).resolves.toBeUndefined();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("preserves every client response type", () => {
    expectTypeOf<AnyResponses<ReturnType<typeof hc<ExaAPI>>>>().toBeNever();
  });

  it("documents every route", async () => {
    const [{ default: api }, { default: createAuth }] = await Promise.all([
      import("../../api"),
      import("../../middleware/auth"),
    ]);
    const { app } = api({
      authSecret,
      database,
      bridge: undefined as never,
      business: true,
      credit: undefined as never,
      intercom: undefined as never,
      manteca: undefined as never,
      panda: undefined as never,
      pax: undefined as never,
      persona: undefined as never,
      pay: undefined as never,
      redis: undefined as never,
      sardine: undefined as never,
      segment: undefined as never,
      subscribe: undefined as never,
      views: database,
      walletExtension: undefined as never,
    });
    const authentication = createAuth({} as never);
    const shared = uniqueSymbol in authentication ? authentication[uniqueSymbol] : undefined;
    const documented = new Set(
      app.routes
        .filter(
          ({ handler }) =>
            uniqueSymbol in handler && handler[uniqueSymbol] !== shared && "spec" in (handler[uniqueSymbol] as object),
        )
        .map(({ method, path }) => `${method} ${path}`),
    );
    expect([
      ...new Set(
        app.routes
          .filter(({ method }) => method !== "ALL")
          .map(({ method, path }) => `${method} ${path}`)
          .filter((route) => !documented.has(route)),
      ),
    ]).toStrictEqual([]);
  });

  it("types validator hook codes", () => {
    expectTypeOf<
      Extract<InferResponseType<ReturnType<typeof hc<ExaAPI>>["ramp"]["$post"], 400>, { code: "bad onboarding" }>
    >().not.toBeNever();
  });

  it("narrows every error code", () => {
    expectTypeOf<WideCodes<ExaAPI extends Hono<Env, infer S> ? S : never>>().toBeNever();
    expectTypeOf<"bad onboarding">().toExtend<ErrorCode>();
  });
});

describe("web", () => {
  it("serves routes before the web", async () => {
    const app = await site(
      new Hono().get("/api", (c) => c.json({ api: true })).post("/hooks/panda", (c) => c.json({ hook: "panda" })),
    );

    const responses = await Promise.all([app.request("/api"), app.request("/hooks/panda", { method: "POST" })]);

    expect(
      await Promise.all(
        responses.map(async (response) => [
          response.status,
          Object.fromEntries(response.headers),
          await response.json(),
        ]),
      ),
    ).toStrictEqual([
      [200, { "content-type": "application/json" }, { api: true }],
      [200, { "content-type": "application/json" }, { hook: "panda" }],
    ]);
  });

  it("serves well-known documents", async () => {
    const [{ default: appOrigin, origins, related }, { default: domain }] = await Promise.all([
      import("../../utils/appOrigin"),
      import("@exactly/common/domain"),
    ]);
    const app = await site();

    const responses = await Promise.all(
      [
        "/.well-known/webauthn",
        "/.well-known/apple-app-site-association",
        "/.well-known/assetlinks.json",
        "/.well-known/farcaster.json",
      ].map(async (path) => {
        const response = await app.request(path);
        return [response.status, await response.json()];
      }),
    );

    expect(responses).toStrictEqual([
      [200, { origins: [...origins.slice(1), ...related, appOrigin] }],
      [200, { webcredentials: { apps: ["665NDX7LBZ.app.exactly"] } }],
      [
        200,
        [
          {
            relation: ["delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"],
            target: {
              namespace: "android_app",
              package_name: "app.exactly",
              sha256_cert_fingerprints: androidFingerprints,
            },
          },
        ],
      ],
      [
        200,
        {
          miniapp: {
            version: "1",
            homeUrl: appOrigin,
            canonicalDomain: domain,
            name: "Exa App",
            ogTitle: "Exa App",
            tagline: "What finance should be today",
            subtitle: "What finance should be today",
            description: "A Card. A Wallet. A DeFi Protocol. All of it together.",
            ogDescription: "A Card. A Wallet. A DeFi Protocol. All of it together.",
            buttonTitle: "Get your card",
            iconUrl: `${appOrigin}/assets/src/assets/icon.ee8db558f86485a670692d730dc29e85.png`,
            imageUrl: "https://assets.exactly.app/miniapp-image.webp",
            ogImageUrl: "https://assets.exactly.app/og-image.webp",
            heroImageUrl: "https://assets.exactly.app/og-image.webp",
            splashImageUrl: "https://assets.exactly.app/miniapp-splash.webp",
            splashBackgroundColor: "#FBFDFC",
            requiredChains: [`eip155:${chain.id}`],
            primaryCategory: "finance",
            tags: ["defi", "card", "yield", "credit", "earn"],
            noindex: chain.id !== base.id,
          },
          accountAssociation: {
            header: isoBase64URL.fromUTF8String(
              `{"fid":1331679,"type":"custody","key":"0x5041Ec4691686c5756249deC0A08A3F00605B1b5"}`,
            ),
            payload: isoBase64URL.fromUTF8String(`{"domain":"${domain}"}`),
            signature:
              "MHhiMzMwY2QyN2Y4NDFkNjQ4NzZmNmI2OTMyYzY0YWExMjljNGQ5MWM4OTkyNjM0NzY4MzhhMzE5YmRhMzcxMmZjMjE2NzdiZjdlZTJkZDE5MDc5MmUzNzYwZjc1Yzg3NmVkMmQ5YmRhZTdhZjg5MzVmMTgyNDdlYzBkNzg3MzI4OTFj",
          },
          baseBuilder: { allowedAddresses: ["0xCc6565b0222f59102291B94b0D4F8292038811C5"] },
        },
      ],
    ]);
    expect(domain).toBe("sandbox.exactly.app");
  });

  it("serves static pages", async () => {
    const app = await site();

    const responses = await Promise.all(
      ["/", "/about", "/docs", "/docs/", "/v1.0/page", "/assets/icon.0.png"].map(async (path) => {
        const response = await app.request(path);
        return [response.status, await response.text()];
      }),
    );

    expect(responses).toStrictEqual([
      [200, "/"],
      [200, "/about.html"],
      [200, "/docs/"],
      [200, "/docs/"],
      [200, "/v1.0/page.html"],
      [200, "/assets/icon.0.png"],
    ]);
  });

  it("redirects trailing slashes and renders the not found page", async () => {
    const app = await site();

    const [redirect, post, page, missing, script, image] = await Promise.all([
      app.request("/about/"),
      app.request("/about/", { method: "POST" }),
      app.request("/about", { method: "POST" }),
      app.request("/missing"),
      app.request("/_expo/static/js/web/missing.js"),
      app.request("/assets/missing.png"),
    ]);

    expect([redirect.status, redirect.headers.get("location")]).toStrictEqual([301, "http://localhost/about"]);
    expect([post.status, await post.text()]).toStrictEqual([404, "/+not-found.html"]);
    expect([page.status, await page.text()]).toStrictEqual([404, "/+not-found.html"]);
    expect([missing.status, await missing.text()]).toStrictEqual([404, "/+not-found.html"]);
    expect(missing.headers.get("cache-control")).toBe("no-cache");
    expect(missing.headers.get("content-security-policy-report-only")).toMatch(/^default-src 'self'; /);
    expect([script.status, script.headers.get("cache-control")]).toStrictEqual([404, "no-cache"]);
    expect([image.status, image.headers.get("cache-control")]).toStrictEqual([404, "no-cache"]);
  });

  it("caches hashed assets and revalidates the rest", async () => {
    const app = await site();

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
    { domain: "web.exactly.app", environment: "production" },
    { domain: "sandbox.exactly.app", environment: "sandbox" },
    { domain: "localhost", environment: "localhost" },
  ])("reports csp violations on $domain to $environment", async ({ domain: host, environment }) => {
    const response = await home(host);

    expect(response.headers.get("reporting-endpoints")).toBe(
      `sentry="https://o1351734.ingest.us.sentry.io/api/4506186349674496/security/?sentry_key=ac8875331e4cecd67dd0a7519a36dfeb&sentry_environment=${environment}"`,
    );
  });

  it.each([
    { domain: "localhost", local: true },
    { domain: "exa.localhost", local: true },
    { domain: "notlocalhost", local: false }, // cspell:ignore notlocalhost
    { domain: "web.exactly.app", local: false },
  ])("allows local services on $domain: $local", async ({ domain: host, local }) => {
    const deployed = await connectSources("web.exactly.app");
    const allowed = await connectSources(host);

    expect(deployed).toContain("https://*.g.alchemy.com");
    expect(
      deployed.filter((source) => source !== "'self'" && !/^(?:https|wss):\/\/(?:\*\.)?[\w-]+\.[\w.-]+$/.test(source)),
    ).toStrictEqual([]);
    expect(allowed.filter((source) => deployed.includes(source))).toStrictEqual(deployed);
    expect(allowed.filter((source) => !deployed.includes(source))).toStrictEqual(
      local ? ["http://localhost:3000", "http://localhost:8969", "http://127.0.0.1:8545", "http://127.0.0.1:9944"] : [],
    );
  });
});

async function home(host: string) {
  vi.resetModules();
  vi.doMock("@exactly/common/domain", () => ({ default: host }));
  const app = await site();
  const response = await app.request("/");
  expect(response.status).toBe(200);
  return response;
}

async function site(routes = new Hono()) {
  const { web } = await import("../../api");
  return web(routes);
}

async function connectSources(host: string) {
  const response = await home(host);
  return (
    response.headers
      .get("content-security-policy-report-only")
      ?.split(";")
      .map((directive) => directive.trim().split(" "))
      .find(([name]) => name === "connect-src")
      ?.slice(1) ?? []
  );
}

function mount(api: typeof createApi) {
  return new Hono().route(
    "/api",
    api({
      authSecret,
      database,
      bridge: undefined as never,
      business: true,
      credit: undefined as never,
      intercom: undefined as never,
      manteca: undefined as never,
      panda: undefined as never,
      pax: undefined as never,
      persona: undefined as never,
      pay: undefined as never,
      redis: undefined as never,
      sardine: undefined as never,
      segment: undefined as never,
      subscribe: undefined as never,
      views: database,
      walletExtension: undefined as never,
    }).app,
  );
}

type WideCodes<S> =
  S extends Record<infer Path, Schema>
    ? Path extends string
      ? string extends Path
        ? never
        : { [Method in keyof S[Path] & string]: WideCode<S[Path][Method], `${Method} ${Path}`> }[keyof S[Path] & string]
      : never
    : never;

type WideCode<Endpoint, Name extends string> = Endpoint extends { output: infer Output; status: infer Status }
  ? Status extends SuccessStatusCode
    ? never
    : WideOutput<Output, Name>
  : never;

type WideOutput<Output, Name extends string> = Output extends unknown
  ? "code" extends keyof Output
    ? string extends Output["code" & keyof Output]
      ? Name
      : never
    : never
  : never;

type AnyResponses<Client, Path extends string = ""> = {
  [Key in keyof Client & string]: Key extends `$${string}`
    ? Client[Key] extends (...parameters: never[]) => Promise<infer Response>
      ? AnyOutput<Response, `${Path}${Key}`>
      : never
    : Client[Key] extends object
      ? AnyResponses<Client[Key], `${Path}/${Key}`>
      : never;
}[keyof Client & string];

type AnyOutput<Response, Path extends string> = Response extends { json(): Promise<infer Output> }
  ? boolean extends (Output extends never ? true : false)
    ? Path
    : never
  : never;
