import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { serializeSigned } from "hono/utils/cookie";
import { describeRoute, resolver } from "hono-openapi";
import { createHash } from "node:crypto";
import { number, object, string } from "valibot";
import { getAddress } from "viem";
import { describe, expect, it, vi } from "vitest";

import AUTH_EXPIRY from "@exactly/common/AUTH_EXPIRY";

import database, { authenticators, sessions, users } from "../../database";
import createAuth from "../../middleware/auth";
import createBetterAuth, { signIn } from "../../utils/auth";
import authSecret from "../../utils/authSecret";

const betterAuth = createBetterAuth(database, authSecret);

const app = new Hono()
  .post("/sign-in/:id", async (c) => {
    await signIn(betterAuth, database, c, c.req.param("id"));
    return c.body(null);
  })
  .get(
    "/",
    createAuth(betterAuth),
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
  it("accepts a session", async () => {
    const { cookie, token } = await session("middleware-accept");
    const response = await app.request("/", { headers: { cookie } });
    expect(response.status).toBe(200);
    const found = await database.query.sessions.findFirst({ where: eq(sessions.token, token) });
    await expect(response.json()).resolves.toStrictEqual({
      credentialId: "middleware-accept",
      expires: found?.expiresAt.getTime(),
    });
  });

  it("creates the user with a placeholder email and an account", async () => {
    const id = getAddress("0x1d2a8e7a8c4b1e3f5d6c7b8a9f0e1d2c3b4a5f60");
    await session(id);
    await expect(
      database.query.users.findFirst({ where: eq(users.id, id), columns: { email: true } }),
    ).resolves.toStrictEqual({ email: `${createHash("sha256").update(id).digest("hex")}@siwe.placeholder.invalid` });
    await expect(
      database.query.authenticators.findMany({
        where: eq(authenticators.userId, id),
        columns: { providerId: true, accountId: true },
      }),
    ).resolves.toStrictEqual([{ providerId: "siwe", accountId: id }]);
  });

  it("creates one user per credential", async () => {
    const lower = await session("middleware-email");
    const upper = await session("MIDDLEWARE-EMAIL");
    await expect(
      database.query.sessions.findFirst({ where: eq(sessions.token, lower.token), columns: { userId: true } }),
    ).resolves.toStrictEqual({ userId: "middleware-email" });
    await expect(
      database.query.sessions.findFirst({ where: eq(sessions.token, upper.token), columns: { userId: true } }),
    ).resolves.toStrictEqual({ userId: "MIDDLEWARE-EMAIL" });
  });

  it("clears the credential cookie on sign-in", async () => {
    const response = await app.request("/sign-in/middleware-clear", {
      method: "POST",
      headers: { cookie: "credential_id=old" },
    });
    expect(response.headers.getSetCookie().find((value) => value.startsWith("credential_id="))).toContain("Max-Age=0");
  });

  it("reuses the user on the next sign-in", async () => {
    const id = "middleware-reuse";
    const first = await session(id);
    const second = await session(id);
    expect(second.token).not.toBe(first.token);
    await expect(database.$count(authenticators, eq(authenticators.userId, id))).resolves.toBe(1);
    await expect(database.$count(sessions, eq(sessions.userId, id))).resolves.toBe(2);
  });

  it("deletes expired sessions on sign-in", async () => {
    const id = "middleware-cleanup";
    const expired = await session(id);
    const active = await session(id);
    await database
      .update(sessions)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(sessions.token, expired.token));
    const next = await session(id);
    await expect(
      database.query.sessions.findMany({ where: eq(sessions.userId, id), columns: { token: true } }),
    ).resolves.toStrictEqual(expect.arrayContaining([{ token: active.token }, { token: next.token }]));
    await expect(database.$count(sessions, eq(sessions.userId, id))).resolves.toBe(2);
  });

  it("lasts the session expiry", async () => {
    const before = Date.now();
    const { token } = await session("middleware-expiry");
    const found = await database.query.sessions.findFirst({ where: eq(sessions.token, token) });
    expect(found?.expiresAt.getTime()).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000 + AUTH_EXPIRY);
    expect(found?.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + AUTH_EXPIRY);
  });

  it("renews a session in use", async () => {
    const { cookie, token } = await session("middleware-renew");
    const aged = new Date(Date.now() + AUTH_EXPIRY - 2 * 86_400_000);
    await database.update(sessions).set({ expiresAt: aged }).where(eq(sessions.token, token));
    const response = await app.request("/", { headers: { cookie } });
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie().some((value) => value.includes("better-auth.session_token="))).toBe(true);
    const found = await database.query.sessions.findFirst({ where: eq(sessions.token, token) });
    expect(found?.expiresAt.getTime()).toBeGreaterThan(aged.getTime());
    await expect(response.json()).resolves.toStrictEqual({
      credentialId: "middleware-renew",
      expires: found?.expiresAt.getTime(),
    });
  });

  it("rejects a session revoked during renewal", async () => {
    const { cookie, token } = await session("middleware-race");
    await database
      .update(sessions)
      .set({ expiresAt: new Date(Date.now() + AUTH_EXPIRY - 2 * 86_400_000) })
      .where(eq(sessions.token, token));
    const { internalAdapter } = await betterAuth.$context;
    vi.spyOn(internalAdapter, "updateSession").mockResolvedValueOnce(null);
    const response = await app.request("/", { headers: { cookie } });
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
  });

  it("fails when the session lookup fails", async () => {
    const { cookie } = await session("middleware-failure");
    const { internalAdapter } = await betterAuth.$context;
    vi.spyOn(internalAdapter, "findSession").mockRejectedValueOnce(new Error("down"));
    const response = await app.request("/", { headers: { cookie } });
    expect(response.status).toBe(500);
  });

  it("rejects an expired session", async () => {
    const { cookie, token } = await session("middleware-expired");
    await database
      .update(sessions)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(sessions.token, token));
    const response = await app.request("/", { headers: { cookie } });
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
  });

  it("rejects a revoked session", async () => {
    const { cookie, token } = await session("middleware-revoked");
    await database.delete(sessions).where(eq(sessions.token, token));
    const response = await app.request("/", { headers: { cookie } });
    expect(response.status).toBe(401);
  });

  it("rejects the signed credential cookie", async () => {
    const cookie = await serializeSigned("credential_id", `credential.${Date.now() + 60_000}`, authSecret);
    const response = await app.request("/", { headers: { cookie } });
    expect(response.status).toBe(401);
  });

  it("rejects missing cookie", async () => {
    const response = await app.request("/");
    expect(response.status).toBe(401);
  });
});

async function session(id: string) {
  const response = await app.request(`/sign-in/${id}`, { method: "POST" });
  expect(response.status).toBe(200);
  const [cookie = ""] = response.headers.getSetCookie().map((value) => value.split(";")[0]);
  const token = decodeURIComponent(cookie.slice(cookie.indexOf("=") + 1)).split(".")[0] ?? "";
  return { cookie, token };
}
