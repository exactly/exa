import { isoCBOR } from "@simplewebauthn/server/helpers";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { serializeSigned } from "hono/utils/cookie";
import { describeRoute, resolver } from "hono-openapi";
import { createHash } from "node:crypto";
import { number, object, string } from "valibot";
import {
  bytesToHex,
  concat,
  getAddress,
  hexToBytes,
  isAddress,
  keccak256,
  slice,
  toHex,
  zeroAddress,
  type Hex,
} from "viem";
import { describe, expect, it, vi } from "vitest";

import AUTH_EXPIRY from "@exactly/common/AUTH_EXPIRY";

import database, { authenticators, credentials, sessions, users } from "../../database";
import createAuth from "../../middleware/auth";
import createBetterAuth, { signIn } from "../../utils/auth";
import authSecret from "../../utils/authSecret";

const betterAuth = createBetterAuth(database, authSecret);

const app = new Hono()
  .post("/sign-in/:id", async (c) => {
    const id = c.req.param("id");
    const found = await database.query.credentials.findFirst({ where: eq(credentials.id, id) });
    if (!found) return c.body(null, 404);
    await signIn(betterAuth, database, c, id, found.publicKey);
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

  it("keys a wallet owner by its address", async () => {
    const id = getAddress("0x1d2a8e7a8c4b1e3f5d6c7b8a9f0e1d2c3b4a5f60");
    const address = id.toLowerCase();
    await session(id);
    await expect(
      database.query.users.findFirst({ where: eq(users.id, address), columns: { email: true } }),
    ).resolves.toStrictEqual({ email: `${address}@siwe.placeholder.invalid` });
    await expect(
      database.query.authenticators.findMany({
        where: eq(authenticators.userId, address),
        columns: { providerId: true, accountId: true },
      }),
    ).resolves.toStrictEqual([{ providerId: "siwe", accountId: address }]);
  });

  it("keys a passkey owner by its public key", async () => {
    const id = "middleware-passkey";
    await session(id);
    await expect(
      database.query.users.findFirst({ where: eq(users.id, owner(id)), columns: { email: true } }),
    ).resolves.toStrictEqual({ email: `${owner(id)}@webauthn.placeholder.invalid` });
    await expect(
      database.query.authenticators.findMany({
        where: eq(authenticators.userId, owner(id)),
        columns: { providerId: true, accountId: true },
      }),
    ).resolves.toStrictEqual([{ providerId: "webauthn", accountId: id }]);
  });

  it("shares the owner across its accounts", async () => {
    const wallet = getAddress("0x2e3b9f8b9d5c2f4a6e7d8c9b0a1f2e3d4c5b6a71");
    const first = await session(wallet);
    const second = await session(getAddress("0x3f4caa9cae6d3a5b7f8e9dac1b2a3f4e5d6c7b82"), wallet);
    await expect(
      database.query.sessions.findMany({
        where: eq(sessions.userId, wallet.toLowerCase()),
        columns: { token: true, credentialId: true },
      }),
    ).resolves.toStrictEqual(
      expect.arrayContaining([
        { token: first.token, credentialId: wallet },
        { token: second.token, credentialId: getAddress("0x3f4caa9cae6d3a5b7f8e9dac1b2a3f4e5d6c7b82") },
      ]),
    );
    await expect(database.$count(authenticators, eq(authenticators.userId, wallet.toLowerCase()))).resolves.toBe(1);
  });

  it("clears the credential cookie on sign-in", async () => {
    await credential("middleware-clear");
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
    await expect(database.$count(authenticators, eq(authenticators.userId, owner(id)))).resolves.toBe(1);
    await expect(database.$count(sessions, eq(sessions.userId, owner(id)))).resolves.toBe(2);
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
      database.query.sessions.findMany({ where: eq(sessions.userId, owner(id)), columns: { token: true } }),
    ).resolves.toStrictEqual(expect.arrayContaining([{ token: active.token }, { token: next.token }]));
    await expect(database.$count(sessions, eq(sessions.userId, owner(id)))).resolves.toBe(2);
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

  it("passes a session without a credential as its user", async () => {
    const id = "middleware-integrator";
    const { cookie, token } = await session(id);
    await database.update(sessions).set({ credentialId: null }).where(eq(sessions.token, token));
    const response = await app.request("/", { headers: { cookie } });
    expect(response.status).toBe(200);
    const found = await database.query.sessions.findFirst({ where: eq(sessions.token, token) });
    await expect(response.json()).resolves.toStrictEqual({
      credentialId: owner(id),
      expires: found?.expiresAt.getTime(),
    });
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

async function session(id: string, wallet?: Hex) {
  await credential(id, wallet);
  const response = await app.request(`/sign-in/${id}`, { method: "POST" });
  expect(response.status).toBe(200);
  const [cookie = ""] = response.headers.getSetCookie().map((value) => value.split(";")[0]);
  const token = decodeURIComponent(cookie.slice(cookie.indexOf("=") + 1)).split(".")[0] ?? "";
  return { cookie, token };
}

async function credential(id: string, wallet = isAddress(id) ? id : undefined) {
  await database
    .insert(credentials)
    .values({
      id,
      publicKey: wallet ? new Uint8Array(hexToBytes(wallet)) : publicKey(id),
      factory: zeroAddress,
      account: slice(keccak256(toHex(id)), 12),
    })
    .onConflictDoNothing();
}

function publicKey(id: string) {
  return new Uint8Array(
    isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, coordinate("x", id)],
        [-3, coordinate("y", id)],
      ]),
    ),
  );
}

function owner(id: string) {
  return concat([bytesToHex(coordinate("x", id)), bytesToHex(coordinate("y", id))]);
}

function coordinate(axis: string, id: string) {
  return createHash("sha256").update(`${axis}:${id}`).digest();
}
