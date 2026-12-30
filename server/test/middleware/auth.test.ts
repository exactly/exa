import { DrizzleQueryError, eq } from "drizzle-orm";
import { Hono } from "hono";
import { serializeSigned } from "hono/utils/cookie";
import { describeRoute, resolver } from "hono-openapi";
import { number, object, string } from "valibot";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import AUTH_EXPIRY from "@exactly/common/AUTH_EXPIRY";

import database, { sessions, users } from "../../database";
import createAuth from "../../middleware/auth";
import createOrg from "../../middleware/org";
import createBetterAuth, { credentialSession, email, signIn } from "../../utils/auth";
import authSecret from "../../utils/authSecret";

const betterAuth = createBetterAuth(database, authSecret);
const app = new Hono()
  .post("/session/:id", async (c) => {
    const expires = await signIn(betterAuth)(c, c.req.param("id"));
    return c.json({ expires: expires.getTime() });
  })
  .get(
    "/",
    createAuth(authSecret, credentialSession(betterAuth, database)),
    describeRoute({
      responses: {
        200: {
          description: "Credential",
          content: { "application/json": { schema: resolver(object({ credentialId: string(), expires: number() })) } },
        },
      },
    }),
    (c) => c.json(c.req.valid("cookie")),
  );

describe("auth middleware", () => {
  it("accepts unexpired cookie", async () => {
    const expires = Date.now() + 60_000;
    const response = await request(`credential.${expires}`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ credentialId: "credential", expires });
  });

  it("rejects expired cookie", async () => {
    const response = await request(`credential.${Date.now() - 1}`);
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
  });

  it("accepts expiry issued by a server with a skewed clock", async () => {
    const response = await request(`credential.${Date.now() + AUTH_EXPIRY + 5000}`);
    expect(response.status).toBe(200);
  });

  it("rejects expiry beyond session lifetime", async () => {
    const response = await request(`credential.${Date.now() + 2 * AUTH_EXPIRY}`);
    expect(response.status).toBe(401);
  });

  it("rejects unbounded expiry", async () => {
    const response = await request(`credential.${"9".repeat(400)}`);
    expect(response.status).toBe(401);
  });

  it("rejects cookie without expiry", async () => {
    const response = await request("credential");
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
  });

  it("rejects cookie with tampered expiry", async () => {
    const expires = Date.now() + 60_000;
    const cookie = await serializeSigned("credential_id", `credential.${expires}`, authSecret);
    const tampered = cookie.replace(`.${expires}.`, `.${expires + 60_000}.`);
    expect(tampered).not.toBe(cookie);
    const response = await app.request("/", { headers: { cookie: tampered } });
    expect(response.status).toBe(401);
  });

  it("takes credential up to last separator", async () => {
    const expires = Date.now() + 60_000;
    const response = await request(`a.1.${expires}`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ credentialId: "a.1", expires });
  });

  it("rejects non-numeric expiry", async () => {
    const response = await request(`credential.${Date.now() + 60_000}ms`);
    expect(response.status).toBe(401);
  });

  it("rejects missing cookie", async () => {
    const response = await app.request("/");
    expect(response.status).toBe(401);
  });

  it("accepts session", async () => {
    const before = Date.now();
    const { cookie, expires } = await session("session-accepted");
    expect(expires).toBeGreaterThanOrEqual(before + AUTH_EXPIRY);
    expect(expires).toBeLessThanOrEqual(Date.now() + AUTH_EXPIRY);
    const response = await app.request("/", { headers: { cookie } });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ credentialId: "session-accepted", expires });
  });

  it("keeps credentials apart by case", async () => {
    const upper = await session("Session-Case");
    const lower = await session("session-case");
    const responses = [
      await app.request("/", { headers: { cookie: upper.cookie } }),
      await app.request("/", { headers: { cookie: lower.cookie } }),
    ];
    await expect(Promise.all(responses.map((response) => response.json()))).resolves.toStrictEqual([
      { credentialId: "Session-Case", expires: upper.expires },
      { credentialId: "session-case", expires: lower.expires },
    ]);
  });

  it("accepts each session of one credential", async () => {
    const first = await session("session-twice");
    const second = await session("session-twice");
    expect(second.cookie).not.toBe(first.cookie);
    const responses = [
      await app.request("/", { headers: { cookie: first.cookie } }),
      await app.request("/", { headers: { cookie: second.cookie } }),
    ];
    expect(responses.map(({ status }) => status)).toStrictEqual([200, 200]);
    await expect(Promise.all(responses.map((response) => response.json()))).resolves.toStrictEqual([
      { credentialId: "session-twice", expires: first.expires },
      { credentialId: "session-twice", expires: second.expires },
    ]);
  });

  it("prefers session over expired legacy cookie", async () => {
    const { cookie, expires } = await session("session-legacy");
    const legacy = await serializeSigned("credential_id", `legacy.${Date.now() - 1}`, authSecret);
    const response = await app.request("/", { headers: { cookie: `${legacy}; ${cookie}` } });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ credentialId: "session-legacy", expires });
  });

  it("rejects revoked session", async () => {
    const { cookie } = await session("session-revoked");
    await betterAuth.api.revokeSessions({ headers: new Headers({ cookie }) });
    const response = await app.request("/", { headers: { cookie } });
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
  });

  it("rejects session after sign out", async () => {
    const { cookie } = await session("session-out");
    const out = await betterAuth.handler(
      new Request(new URL("/api/auth/sign-out", betterAuth.options.baseURL), {
        method: "POST",
        headers: { cookie, origin: betterAuth.options.baseURL },
      }),
    );
    expect(out.status).toBe(200);
    const response = await app.request("/", { headers: { cookie } });
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
  });

  it("keeps session expiry", async () => {
    const { cookie, expires } = await session("session-fixed");
    await app.request("/", { headers: { cookie } });
    const response = await app.request("/", { headers: { cookie } });
    await expect(response.json()).resolves.toStrictEqual({ credentialId: "session-fixed", expires });
    await expect(
      database.query.sessions.findFirst({ where: eq(sessions.userId, "session-fixed"), columns: { expiresAt: true } }),
    ).resolves.toStrictEqual({ expiresAt: new Date(expires) });
  });

  it("rejects expired session", async () => {
    const { cookie } = await session("session-expired");
    await database
      .update(sessions)
      .set({ expiresAt: new Date(Date.now() - 1) })
      .where(eq(sessions.userId, "session-expired"));
    const response = await app.request("/", { headers: { cookie } });
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
  });

  it("keeps credential sessions off organization routes", async () => {
    const { cookie, expires } = await session("session-org");
    const organization = await new Hono()
      .get("/", createOrg(betterAuth), (c) => c.json({ code: "ok" }))
      .request("/", { headers: { cookie } });
    expect(organization.status).toBe(401);
    await expect(organization.json()).resolves.toStrictEqual({ code: "unauthorized" });
    expect(organization.headers.getSetCookie()).toStrictEqual([]);
    await expect(
      database.query.sessions.findFirst({ where: eq(sessions.userId, "session-org"), columns: { expiresAt: true } }),
    ).resolves.toStrictEqual({ expiresAt: new Date(expires) });
    const found = await betterAuth.handler(
      new Request(new URL("/api/auth/get-session", betterAuth.options.baseURL), { headers: { cookie } }),
    );
    expect(found.status).toBe(401);
    await expect(found.json()).resolves.toStrictEqual({ code: "unauthorized" });
    expect(found.headers.getSetCookie()).toStrictEqual([]);
    await expect(
      database.query.sessions.findFirst({ where: eq(sessions.userId, "session-org"), columns: { expiresAt: true } }),
    ).resolves.toStrictEqual({ expiresAt: new Date(expires) });
  });

  it("keeps credential sessions off organization routes at expiry", async () => {
    const { cookie } = await session("session-org-expiry");
    const expiresAt = new Date(Date.now() + 60_000);
    await database.update(sessions).set({ expiresAt }).where(eq(sessions.userId, "session-org-expiry"));
    vi.useFakeTimers({ toFake: ["Date"], now: expiresAt });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const response = await new Hono()
      .get("/", createOrg(betterAuth), (c) => c.json({ code: "ok" }))
      .request("/", { headers: { cookie } });
    expect(response.status).toBe(401);
    await expect(
      database.query.sessions.findFirst({
        where: eq(sessions.userId, "session-org-expiry"),
        columns: { expiresAt: true },
      }),
    ).resolves.toStrictEqual({ expiresAt });
  });

  it("keeps organization sessions sliding", async () => {
    const id = "session-org-user";
    await database.insert(users).values({ id, name: id, email: "org-user@example.com" });
    onTestFinished(async () => {
      await database.delete(users).where(eq(users.id, id));
    });
    const { authCookies, internalAdapter } = await betterAuth.$context;
    const { token } = await internalAdapter.createSession(
      id,
      false,
      { expiresAt: new Date(Date.now() + 86_400_000) },
      true,
    );
    const signed = await serializeSigned(authCookies.sessionToken.name, token, authSecret, { secure: true });
    const cookie = signed.split(";")[0] ?? "";
    const response = await new Hono()
      .get("/", createOrg(betterAuth), (c) => c.json({ expires: c.get("session").session.expiresAt.getTime() }))
      .request("/", { headers: { cookie } });
    expect(response.status).toBe(200);
    const found = await database.query.sessions.findFirst({
      where: eq(sessions.token, token),
      columns: { expiresAt: true },
    });
    expect(found?.expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * 86_400_000);
    await expect(response.json()).resolves.toStrictEqual({ expires: found?.expiresAt.getTime() });
  });

  it("prefers unexpired legacy cookie over session", async () => {
    const { cookie } = await session("session-shadowed");
    const expires = Date.now() + AUTH_EXPIRY;
    const legacy = await serializeSigned("credential_id", `legacy-first.${expires}`, authSecret);
    const response = await app.request("/", { headers: { cookie: `${legacy.split(";")[0] ?? ""}; ${cookie}` } });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ credentialId: "legacy-first", expires });
  });

  it("stores the request address and user agent on the session", async () => {
    const id = "session-client";
    const response = await app.request(`/session/${id}`, {
      method: "POST",
      headers: { "user-agent": "exa-test", "x-forwarded-for": "203.0.113.7" },
    });
    expect(response.status).toBe(200);
    await expect(
      database.query.sessions.findMany({
        where: eq(sessions.userId, id),
        columns: { ipAddress: true, userAgent: true },
      }),
    ).resolves.toStrictEqual([{ ipAddress: "203.0.113.7", userAgent: "exa-test" }]);
  });

  it("marks credential users with a case-safe email", async () => {
    await session("Session-Email");
    await expect(
      database.query.users.findFirst({ where: eq(users.id, "Session-Email"), columns: { email: true } }),
    ).resolves.toStrictEqual({ email: email("Session-Email") });
    expect(email("Session-Email")).toBe(email("Session-Email").toLowerCase());
    expect(email("Session-Email")).not.toBe(email("session-email"));
  });

  it("refuses session for user of another kind", async () => {
    const id = "session-taken-user";
    await database.insert(users).values({ id, name: id, email: `${id}@example.com` });
    const response = await app.request(`/session/${id}`, { method: "POST" });
    expect(response.status).toBe(500);
    expect(response.headers.getSetCookie()).toStrictEqual([]);
    await expect(database.query.sessions.findMany({ where: eq(sessions.userId, id) })).resolves.toStrictEqual([]);
  });

  it("signs in when a concurrent first sign-in creates the user", async () => {
    const id = "session-concurrent";
    const insert = vi.spyOn(database, "insert").mockImplementationOnce(
      () =>
        ({
          values: () => ({
            onConflictDoUpdate: () => ({
              returning: async () => {
                await database.insert(users).values({ id, name: id, email: email(id) });
                throw new DrizzleQueryError(
                  "insert into users",
                  [],
                  Object.assign(new Error("duplicate key"), { code: "23505" }),
                );
              },
            }),
          }),
        }) as unknown as ReturnType<typeof database.insert>,
    );
    const { cookie, expires } = await session(id);
    expect(insert.mock.calls.filter(([table]) => table === users)).toHaveLength(3);
    const response = await app.request("/", { headers: { cookie } });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ credentialId: id, expires });
    await expect(
      database.query.users.findMany({ where: eq(users.id, id), columns: { email: true } }),
    ).resolves.toStrictEqual([{ email: email(id) }]);
    await expect(database.query.sessions.findMany({ where: eq(sessions.userId, id) })).resolves.toHaveLength(1);
  });

  it("refuses session when the retried user insert conflicts again", async () => {
    const id = "session-conflict-twice";
    const conflict = () =>
      ({
        values: () => ({
          onConflictDoUpdate: () => ({
            returning: () =>
              Promise.reject(
                new DrizzleQueryError(
                  "insert into users",
                  [],
                  Object.assign(new Error("duplicate key"), { code: "23505" }),
                ),
              ),
          }),
        }),
      }) as unknown as ReturnType<typeof database.insert>;
    const insert = vi.spyOn(database, "insert").mockImplementationOnce(conflict).mockImplementationOnce(conflict);
    const response = await app.request(`/session/${id}`, { method: "POST" });
    expect(response.status).toBe(500);
    await expect(response.text()).resolves.toBe("Internal Server Error");
    expect(insert).toHaveBeenCalledTimes(2);
    expect(response.headers.getSetCookie()).toStrictEqual([]);
    await expect(database.query.sessions.findMany({ where: eq(sessions.userId, id) })).resolves.toStrictEqual([]);
  });

  it.each([
    { name: "plain", error: new Error("database down") },
    { name: "uncaused", error: new DrizzleQueryError("insert into users", []) },
    { name: "codeless", error: new DrizzleQueryError("insert into users", [], new Error("connection lost")) },
    {
      name: "other",
      error: new DrizzleQueryError("insert into users", [], Object.assign(new Error("not null"), { code: "23502" })),
    },
  ])("refuses session when the user insert fails with $name error", async ({ name, error }) => {
    const id = `session-insert-${name}`;
    const insert = vi.spyOn(database, "insert").mockImplementationOnce(
      () =>
        ({
          values: () => ({ onConflictDoUpdate: () => ({ returning: () => Promise.reject(error) }) }),
        }) as unknown as ReturnType<typeof database.insert>,
    );
    const response = await app.request(`/session/${id}`, { method: "POST" });
    expect(response.status).toBe(500);
    await expect(response.text()).resolves.toBe("Internal Server Error");
    expect(insert).toHaveBeenCalledOnce();
    expect(response.headers.getSetCookie()).toStrictEqual([]);
    await expect(database.query.users.findFirst({ where: eq(users.id, id) })).resolves.toBeUndefined();
    await expect(database.query.sessions.findMany({ where: eq(sessions.userId, id) })).resolves.toStrictEqual([]);
  });

  it.each([
    { name: "credential", status: 200 },
    { name: "foreign", status: 401 },
    { name: "borrowed", status: 401 },
  ])("answers $status to session of $name user", async ({ name, status }) => {
    const context = await betterAuth.$context;
    const id = `session-${name}-user`;
    await database.insert(users).values({
      id,
      name,
      email: { credential: email(id), foreign: `${id}@example.com`, borrowed: email(`${id}-other`) }[name] ?? "",
    });
    const { token, expiresAt } = await context.internalAdapter.createSession(id);
    const signed = await serializeSigned(context.authCookies.sessionToken.name, token, authSecret, { secure: true });
    const response = await app.request("/", { headers: { cookie: signed.split(";")[0] ?? "" } });
    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toStrictEqual(
      status === 200 ? { credentialId: id, expires: expiresAt.getTime() } : { code: "unauthorized" },
    );
  });
});

async function session(id: string) {
  const response = await app.request(`/session/${id}`, { method: "POST" });
  expect(response.status).toBe(200);
  const { expires } = (await response.json()) as { expires: number };
  const cookies = response.headers.getSetCookie();
  const { authCookies } = await betterAuth.$context;
  expect(cookies.map((cookie) => cookie.replace(/^([^=]+=)[^;]+/, "$1<token>"))).toStrictEqual([
    `${authCookies.sessionToken.name}=<token>; Max-Age=${AUTH_EXPIRY / 1000}; Path=/; HttpOnly; Secure; SameSite=None; Partitioned`,
    "credential_id=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=None; Partitioned",
  ]);
  return {
    expires,
    cookie: cookies
      .filter((cookie) => !cookie.startsWith("credential_id="))
      .map((cookie) => cookie.split(";")[0])
      .join("; "),
  };
}

async function request(value: string) {
  return app.request("/", { headers: { cookie: await serializeSigned("credential_id", value, authSecret) } });
}
