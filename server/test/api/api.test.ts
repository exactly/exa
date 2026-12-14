/// <reference types="vite/client" />
import "../mocks/sentry";

import { captureException } from "@sentry/node";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { uniqueSymbol } from "hono-openapi";
import assert from "node:assert";
import { createHmac } from "node:crypto";
import { env } from "node:process";
import { object, parse, string } from "valibot";
import { padHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { afterAll, afterEach, beforeAll, describe, expect, expectTypeOf, it, onTestFinished, vi } from "vitest";

import chain from "@exactly/common/generated/chain";

import database, { organizations, sources, users } from "../../database";
import authSecret from "../../utils/authSecret";

import type { ErrorCode, ExaAPI } from "../../api";
import type { Env, Schema } from "hono";
import type { hc, InferResponseType } from "hono/client";
import type { SuccessStatusCode } from "hono/utils/http-status";

vi.mock("../../utils/wallet", () => ({ default: vi.fn() }));
vi.mock("node:dns/promises", () => ({
  resolve4: vi.fn().mockResolvedValue(["1.1.1.1"]),
  resolve6: vi.fn().mockResolvedValue([]),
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
      const app = new Hono().route(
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
          walletExtension: undefined as never,
        }).app,
      );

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
      const user = await context.internalAdapter.createUser({
        name: "origin",
        email: `${crypto.randomUUID()}@example.com`,
        emailVerified: true,
      });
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
      walletExtension: undefined as never,
    });
    const authentication = createAuth(authSecret);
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

  it("sends its receive and send times in ms on every response", async () => {
    const [{ default: api }, { default: appOrigin }] = await Promise.all([
      import("../../api"),
      import("../../utils/appOrigin"),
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
      walletExtension: undefined as never,
    });
    const before = Date.now();
    const response = await app.request("http://internal/activity", { headers: { origin: appOrigin } });
    const after = Date.now();

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized", legacy: "unauthorized" });
    expect(response.headers.get("access-control-expose-headers")).toContain("Server-Time");
    const [received, sent] = response.headers.get("server-time")?.split(" ").map(Number) ?? [];
    expect(received).toBeGreaterThanOrEqual(before);
    expect(sent).toBeGreaterThanOrEqual(received ?? Infinity);
    expect(sent).toBeLessThanOrEqual(after);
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
