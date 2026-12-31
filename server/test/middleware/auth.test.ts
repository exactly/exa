import "../mocks/sentry";

import { captureException } from "@sentry/node";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import { DrizzleQueryError, eq } from "drizzle-orm";
import { Hono } from "hono";
import { serializeSigned } from "hono/utils/cookie";
import { describeRoute, resolver } from "hono-openapi";
import { createHash } from "node:crypto";
import { number, object, string } from "valibot";
import {
  bytesToHex,
  concat,
  createWalletClient,
  getAddress,
  hexToBigInt,
  hexToBytes,
  http,
  isAddress,
  keccak256,
  padHex,
  slice,
  toHex,
  zeroAddress,
  zeroHash,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { anvil } from "viem/chains";
import { describe, expect, it, vi } from "vitest";

import AUTH_EXPIRY from "@exactly/common/AUTH_EXPIRY";
import deriveAddress from "@exactly/common/deriveAddress";
import {
  exaAccountFactoryAbi,
  exaAccountFactoryAddress,
  webauthnOwnerPluginAbi,
} from "@exactly/common/generated/chain";

import database, { authenticators, credentials, sessions, users } from "../../database";
import createAuth from "../../middleware/auth";
import createBetterAuth, { signIn } from "../../utils/auth";
import authSecret from "../../utils/authSecret";
import anvilClient from "../anvilClient";

const betterAuth = createBetterAuth(database, authSecret);

const documented = describeRoute({
  responses: {
    200: {
      description: "Credential",
      content: { "application/json": { schema: resolver(object({ credentialId: string(), expires: number() })) } },
    },
  },
});

const app = new Hono()
  .post("/sign-in/:id", async (c) => {
    const id = c.req.param("id");
    const found = await database.query.credentials.findFirst({ where: eq(credentials.id, id) });
    if (!found) return c.body(null, 404);
    await signIn(betterAuth, database, c, id, found.publicKey);
    return c.body(null);
  })
  .get("/", createAuth({ betterAuth, database, views: database }), documented, (c) => c.json(c.req.valid("cookie")));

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
    expect(captureException).not.toHaveBeenCalled();
  });

  it("keys a wallet owner by its address", async () => {
    const id = getAddress("0x1d2a8e7a8c4b1e3f5d6c7b8a9f0e1d2c3b4a5f60");
    const address = id.toLowerCase();
    await session(id);
    await expect(
      database.query.users.findFirst({
        where: eq(users.id, address),
        columns: { name: true, email: true, emailVerified: true },
      }),
    ).resolves.toStrictEqual({ name: address, email: `${address}@siwe.placeholder.invalid`, emailVerified: false });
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
      database.query.users.findFirst({
        where: eq(users.id, owner(id)),
        columns: { name: true, email: true, emailVerified: true },
      }),
    ).resolves.toStrictEqual({
      name: owner(id),
      email: `${owner(id)}@webauthn.placeholder.invalid`,
      emailVerified: false,
    });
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
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie().filter((value) => value.startsWith("credential_id="))).toStrictEqual([
      "credential_id=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=None; Partitioned",
    ]);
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

  it("rejects a session once its owner is removed onchain", async () => {
    const [wallet, next] = [generatePrivateKey(), generatePrivateKey()].map((key) =>
      createWalletClient({ chain: anvil, transport: http(), account: privateKeyToAccount(key) }),
    );
    if (!wallet || !next) throw new Error("no wallet");
    await anvilClient.setBalance({ address: wallet.account.address, value: 10n ** 24n });
    const account = deriveAddress(exaAccountFactoryAddress, { x: padHex(wallet.account.address), y: zeroHash });
    const created = await anvilClient.waitForTransactionReceipt({
      hash: await wallet.writeContract({
        address: exaAccountFactoryAddress,
        abi: exaAccountFactoryAbi,
        functionName: "createAccount",
        args: [0n, [{ x: hexToBigInt(wallet.account.address), y: 0n }]],
      }),
    });
    await indexed(created.blockNumber);
    const added = await anvilClient.waitForTransactionReceipt({
      hash: await wallet.writeContract({
        address: account,
        abi: webauthnOwnerPluginAbi,
        functionName: "updateOwners",
        args: [[next.account.address], []],
      }),
    });
    expect(added.status).toBe("success");
    await indexed(added.blockNumber);
    const { cookie, token } = await session(wallet.account.address, undefined, account);
    const elsewhere = await session(`middleware-elsewhere-${wallet.account.address}`, wallet.account.address);
    const accepted = await app.request("/", { headers: { cookie } });
    expect(accepted.status).toBe(200);
    const found = await database.query.sessions.findFirst({ where: eq(sessions.token, token) });
    await expect(accepted.json()).resolves.toStrictEqual({
      credentialId: wallet.account.address,
      expires: found?.expiresAt.getTime(),
    });

    const removed = await anvilClient.waitForTransactionReceipt({
      hash: await wallet.writeContract({
        address: account,
        abi: webauthnOwnerPluginAbi,
        functionName: "updateOwners",
        args: [[], [wallet.account.address]],
      }),
    });
    expect(removed.status).toBe("success");
    await indexed(removed.blockNumber);
    const response = await app.request("/", { headers: { cookie } });
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
    await expect(database.query.sessions.findFirst({ where: eq(sessions.token, token) })).resolves.toBeUndefined();

    const kept = await app.request("/", { headers: { cookie: elsewhere.cookie } });
    expect(kept.status).toBe(200);
    const other = await database.query.sessions.findFirst({ where: eq(sessions.token, elsewhere.token) });
    await expect(kept.json()).resolves.toStrictEqual({
      credentialId: `middleware-elsewhere-${wallet.account.address}`,
      expires: other?.expiresAt.getTime(),
    });
  });

  it("accepts a passkey owner of a deployed account", async () => {
    const id = "middleware-deployed";
    const key = { x: bytesToHex(coordinate("x", id)), y: bytesToHex(coordinate("y", id)) };
    const account = deriveAddress(exaAccountFactoryAddress, key);
    const sender = createWalletClient({
      chain: anvil,
      transport: http(),
      account: privateKeyToAccount(generatePrivateKey()),
    });
    await anvilClient.setBalance({ address: sender.account.address, value: 10n ** 24n });
    const created = await anvilClient.waitForTransactionReceipt({
      hash: await sender.writeContract({
        address: exaAccountFactoryAddress,
        abi: exaAccountFactoryAbi,
        functionName: "createAccount",
        args: [0n, [{ x: hexToBigInt(key.x), y: hexToBigInt(key.y) }]],
      }),
    });
    await indexed(created.blockNumber);
    const { cookie, token } = await session(id, undefined, account);
    const response = await app.request("/", { headers: { cookie } });
    expect(response.status).toBe(200);
    const found = await database.query.sessions.findFirst({ where: eq(sessions.token, token) });
    await expect(response.json()).resolves.toStrictEqual({ credentialId: id, expires: found?.expiresAt.getTime() });
  });

  it("fails when the session lookup fails", async () => {
    const { cookie } = await session("middleware-failure");
    const { internalAdapter } = await betterAuth.$context;
    vi.spyOn(internalAdapter, "findSession").mockRejectedValueOnce(new Error("down"));
    const response = await app.request("/", { headers: { cookie } });
    expect(response.status).toBe(500);
    await expect(response.text()).resolves.toBe("Internal Server Error");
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
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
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
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
  });

  it("ends the sessions of a deleted credential", async () => {
    const { cookie, token } = await session("middleware-deleted");
    await database.delete(credentials).where(eq(credentials.id, "middleware-deleted"));
    await expect(database.query.sessions.findFirst({ where: eq(sessions.token, token) })).resolves.toBeUndefined();
    const response = await app.request("/", { headers: { cookie } });
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
  });

  it("passes a session while indexer owners are missing", async () => {
    const id = "middleware-indexer-down";
    const { cookie, token } = await session(id);
    const error = new DrizzleQueryError(
      "select from indexer.owners",
      [],
      Object.assign(new Error('relation "indexer.owners" does not exist'), { code: "42P01" }),
    );
    const views = {
      select: () => ({ from: () => ({ where: () => Promise.reject(error) }) }),
    } as unknown as typeof database;
    const response = await new Hono()
      .get("/", createAuth({ betterAuth, database, views }), documented, (c) => c.json(c.req.valid("cookie")))
      .request("/", { headers: { cookie } });
    expect(response.status).toBe(200);
    const found = await database.query.sessions.findFirst({ where: eq(sessions.token, token) });
    await expect(response.json()).resolves.toStrictEqual({ credentialId: id, expires: found?.expiresAt.getTime() });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
  });

  it.each([
    ["57014", "canceling statement due to statement timeout"],
    ["42501", "permission denied for view owners"],
    ["42703", "column owners.x does not exist"],
    ["3F000", 'schema "indexer" does not exist'],
  ])("fails when the indexer read fails with %s", async (code, message) => {
    const { cookie } = await session(`middleware-indexer-failure-${code}`);
    const error = new DrizzleQueryError("select from indexer.owners", [], Object.assign(new Error(message), { code }));
    const views = {
      select: () => ({ from: () => ({ where: () => Promise.reject(error) }) }),
    } as unknown as typeof database;
    const response = await new Hono()
      .get("/", createAuth({ betterAuth, database, views }), documented, (c) => c.json(c.req.valid("cookie")))
      .request("/", { headers: { cookie } });
    expect(response.status).toBe(500);
    await expect(response.text()).resolves.toBe("Internal Server Error");
    expect(captureException).not.toHaveBeenCalled();
  });

  it("rejects missing cookie", async () => {
    const response = await app.request("/");
    expect(response.status).toBe(401);
  });
});

async function session(id: string, wallet?: Hex, account?: Hex) {
  await credential(id, wallet, account);
  const response = await app.request(`/sign-in/${id}`, { method: "POST" });
  expect(response.status).toBe(200);
  const [cookie = ""] = response.headers.getSetCookie().map((value) => value.split(";")[0]);
  const token = decodeURIComponent(cookie.slice(cookie.indexOf("=") + 1)).split(".")[0] ?? "";
  return { cookie, token };
}

async function credential(
  id: string,
  wallet = isAddress(id) ? id : undefined,
  account: Hex = slice(keccak256(toHex(id)), 12),
) {
  await database
    .insert(credentials)
    .values({
      id,
      publicKey: wallet ? new Uint8Array(hexToBytes(wallet)) : publicKey(id),
      factory: zeroAddress,
      account,
    })
    .onConflictDoNothing();
}

async function indexed(block: bigint) {
  await vi.waitFor(
    async () => {
      const status = (await fetch("http://localhost:42069/status").then((response) => response.json())) as Record<
        string,
        { block: { number: number } }
      >;
      expect(status[anvil.name]?.block.number).toBeGreaterThanOrEqual(Number(block));
    },
    { timeout: 30_000 },
  );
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
