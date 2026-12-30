import "../expect";

import sardineCustomer from "../mocks/sardine";
import { identify, track } from "../mocks/segment";
import "../mocks/sentry";

import { captureException, getActiveSpan } from "@sentry/node";
import { verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import { decodeCredentialPublicKey, isoCBOR } from "@simplewebauthn/server/helpers";
import { DrizzleQueryError, eq } from "drizzle-orm";
import { Hono } from "hono";
import { hc } from "hono/client";
import { testClient } from "hono/testing";
import { decodeJwt, decodeProtectedHeader, jwtVerify } from "jose";
import assert from "node:assert";
import { createHash } from "node:crypto";
import { env } from "node:process";
import { nonEmpty, object, parse, pipe, string, type InferOutput } from "valibot";
import { getAddress, hexToBytes, keccak256, padHex, slice, toBytes, verifyMessage, zeroAddress, zeroHash } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { parseSiweMessage, validateSiweMessage } from "viem/siwe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import AUTH_EXPIRY from "@exactly/common/AUTH_EXPIRY";
import deriveAddress, * as derive from "@exactly/common/deriveAddress";
import domain from "@exactly/common/domain";
import chain, { exaAccountFactoryAddress, factories } from "@exactly/common/generated/chain";
import tenants from "@exactly/common/tenants";
import { Address } from "@exactly/common/validation";

import authentication, { Authentication, LegacyAuthentication } from "../../api/auth/authentication";
import registration from "../../api/auth/registration";
import database, { credentials, sessions, users } from "../../database";
import androidOrigins from "../../utils/android/origins";
import appOrigin, { origins } from "../../utils/appOrigin";
import createBetterAuth, { signIn as createSignIn, credentialSession } from "../../utils/auth";
import authSecret from "../../utils/authSecret";
import createCredentialFactory from "../../utils/createCredential";
import decodePublicKey from "../../utils/decodePublicKey";
import createIntercom from "../../utils/intercom";
import * as publicClient from "../../utils/publicClient";
import redis from "../../utils/redis";
import createSardine, { session } from "../../utils/sardine";
import createSegment from "../../utils/segment";
import createWalletExtension from "../../utils/walletExtension";
import createSubscribe from "../../workers/subscribe/queue";

import type * as GeneratedChain from "@exactly/common/generated/chain";
import type { Span } from "@sentry/node";
import type * as SimpleWebAuthn from "@simplewebauthn/server";
import type * as SimpleWebAuthnHelpers from "@simplewebauthn/server/helpers";
import type * as ViemSiwe from "viem/siwe";

const WALLET_EXTENSION_EXPIRY = 60 * 24 * 60 * 60_000;

vi.mock("@sentry/node", { spy: true });
vi.mock("@exactly/common/generated/chain", async (importOriginal) => {
  const original = await importOriginal<typeof GeneratedChain>();
  return { ...original, factories: { ...original.factories, legacy: [...original.factories.legacy, legacyFactory] } };
});

const legacyFactory = vi.hoisted(() => "0x0000000000000000000000000000000000012345" as const);

const walletExtension = createWalletExtension(parse(pipe(string(), nonEmpty()), env.WALLET_EXTENSION_SECRET));
const tenant = parse(Address, "0xB527Bc180aC0c64602a79e62D0403660225b8198");
const consumer = "https://web.exactly.app";
const business = "https://business.localhost";
const unregistered = "https://corporate.exactly.app";
const foreign = "https://business.exactly.app";
const queue = createSubscribe(redis);
const subscribe = { ...queue, enqueue: vi.fn(queue.enqueue) };
const sardine = createSardine(
  parse(pipe(string(), nonEmpty()), env.SARDINE_API_KEY),
  parse(pipe(string(), nonEmpty()), env.SARDINE_API_URL),
);
const segment = createSegment(parse(pipe(string(), nonEmpty()), env.SEGMENT_WRITE_KEY));
const betterAuth = createBetterAuth(database, authSecret);
const signIn = createSignIn(betterAuth);
const find = credentialSession(betterAuth, database);
const createCredential = createCredentialFactory({ database, redis, sardine, segment, signIn, subscribe });
const intercomKey = parse(pipe(string(), nonEmpty()), env.INTERCOM_IDENTITY_KEY);
const intercom = createIntercom(intercomKey);
const appClient = testClient(
  authentication({
    business: true,
    createCredential,
    database,
    intercom,
    redis,
    sardine,
    segment,
    signIn,
    walletExtension,
  }),
);
const registrationAppClient = testClient(
  registration({ business: true, createCredential, intercom, redis, walletExtension }),
);

afterAll(() => subscribe.close());

function expectWalletExtensionExpire(expire: number, auth: number, start: number) {
  expect(expire).toBeGreaterThan(auth);
  expect(expire).toBeGreaterThan(start + WALLET_EXTENSION_EXPIRY - 1000);
  expect(expire).toBeLessThanOrEqual(Date.now() + WALLET_EXTENSION_EXPIRY);
}

describe("authentication", () => {
  beforeAll(async () => {
    await database.insert(credentials).values([
      {
        id: "dGVzdC1jcmVkLWlk",
        publicKey: new Uint8Array(),
        account: zeroAddress,
        factory: parse(Address, exaAccountFactoryAddress),
        transports: [],
      },
    ]);
  });

  beforeEach(async () => {
    await redis.set("session:test-session", "test-challenge");
  });

  afterEach(async () => {
    await redis.del("session:test-session");
  });

  it.each(origins)("accepts related-origin passkey authentication from %s", async (origin) => {
    const salt = Object.hasOwn(tenants, origin) ? tenant : zeroAddress;
    const id = salt === zeroAddress ? "dGVzdC1jcmVkLWlk" : own(Buffer.from(`auth:${origin}`).toString("base64url"));
    if (salt !== zeroAddress) {
      const factory = parse(Address, exaAccountFactoryAddress);
      await database.insert(credentials).values({
        id,
        publicKey: new Uint8Array(),
        account: deriveAddress(factory, { x: zeroHash, y: zeroHash, salt }),
        factory,
        salt,
        transports: [],
      });
      vi.mocked(verifyAuthenticationResponse).mockResolvedValueOnce({
        verified: true,
        authenticationInfo: {
          credentialID: id,
          newCounter: 0,
          userVerified: true,
          credentialDeviceType: "multiDevice",
          credentialBackedUp: true,
          origin,
          rpID: domain,
        },
      });
    }
    const json = {
      method: "webauthn" as const,
      id,
      rawId: id,
      response: { clientDataJSON: "dGVzdA", authenticatorData: "dGVzdA", signature: "dGVzdA" },
      clientExtensionResults: {},
      type: "public-key" as const,
    };
    const response = await appClient.index.$post({ json }, { headers: { origin, cookie: "session_id=test-session" } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ salt });
    expect(response.headers.get("set-cookie")).not.toContain("Domain=");
    expect(verifyAuthenticationResponse).toHaveBeenCalledExactlyOnceWith({
      response: json,
      expectedRPID: [domain],
      expectedOrigin: [...origins, ...androidOrigins],
      expectedChallenge: "test-challenge",
      credential: { id: json.id, publicKey: Buffer.alloc(0), transports: [], counter: 0 },
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each(origins)("issues wallet challenges for %s", async (origin) => {
    const siwe = await vi.importActual<typeof ViemSiwe>("viem/siwe");
    for (const client of [appClient, registrationAppClient]) {
      const response = await client.index.$get({ query: { credentialId: zeroAddress } }, { headers: { origin } });
      expect(response.status).toBe(200);
      const message = siwe.parseSiweMessage(parse(object({ message: string() }), await response.json()).message);
      expect(message.address).toBe(zeroAddress);
      expect(message.chainId).toBe(chain.id);
      expect(message.domain).toBe(new URL(origin).host);
      expect(message.scheme).toBe(new URL(origin).protocol.slice(0, -1));
      expect(message.uri).toBe(origin);
      expect(message.nonce).toBe(response.headers.get("x-session-id"));
      expect(siwe.validateSiweMessage({ message, domain: new URL(origin).host, address: zeroAddress })).toBe(true);
      expect(response.headers.get("set-cookie")).not.toContain("Domain=");
    }
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each(origins)("issues unpredictable session ids from %s", async (origin) => {
    const ids: string[] = [];
    for (const client of [appClient, registrationAppClient]) {
      for (const query of [{}, { credentialId: zeroAddress }]) {
        const response = await client.index.$get({ query }, { headers: { origin } });
        expect(response.status).toBe(200);
        ids.push(parse(string(), response.headers.get("x-session-id")));
      }
    }
    for (const [index, id] of ids.entries()) {
      expect(id).toMatch(/^[\da-f]{64}$/);
      expect(id.slice(0, -1)).not.toBe(ids[index - 1]?.slice(1));
    }
    expect(new Set(ids).size).toBe(ids.length);
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each(origins)("verifies wallet signup, login, and registration from %s", async (origin) => {
    const siwe = await vi.importActual<typeof ViemSiwe>("viem/siwe");
    const verify = vi
      .spyOn(publicClient.default, "verifySiweMessage")
      .mockImplementation((args) => verifyMessage({ ...args, address: parse(Address, args.address) }));
    onTestFinished(() => verify.mockRestore());
    for (const client of [appClient, appClient, registrationAppClient]) {
      const account = privateKeyToAccount(
        keccak256(toBytes(`${origin}:${client === appClient ? "authentication" : "registration"}`)),
      );
      const response = await client.index.$get(
        { query: { credentialId: own(account.address) } },
        { headers: { origin } },
      );
      expect(response.status).toBe(200);
      const message = parse(object({ message: string() }), await response.json()).message;
      const sessionId = response.headers.get("x-session-id");
      assert.ok(sessionId);
      await expect(redis.get(`session:${sessionId}`)).resolves.toBe(message);
      vi.mocked(parseSiweMessage).mockImplementationOnce(siwe.parseSiweMessage);
      vi.mocked(validateSiweMessage).mockImplementationOnce(siwe.validateSiweMessage);
      const signed = await client.index.$post(
        { json: { method: "siwe", id: account.address, signature: await account.signMessage({ message }) } },
        { headers: { origin, "x-session-id": sessionId } },
      );
      expect(signed.status).toBe(200);
      expect(parse(Authentication, await signed.json()).credentialId).toBe(account.address);
      expect(
        await database.query.credentials.findFirst({
          columns: { id: true },
          where: eq(credentials.id, account.address),
        }),
      ).toStrictEqual({ id: account.address });
      await expect(redis.exists(`session:${sessionId}`)).resolves.toBe(0);
    }
    expect(verify).toHaveBeenCalledTimes(3);
    expect(sardineCustomer).toHaveBeenCalledTimes(3);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("verifies wallet challenges issued on the wallet chain", async () => {
    const siwe = await vi.importActual<typeof ViemSiwe>("viem/siwe");
    const verify = vi.spyOn(publicClient.default, "verifySiweMessage");
    onTestFinished(() => verify.mockRestore());
    for (const client of [appClient, registrationAppClient]) {
      const account = privateKeyToAccount(
        keccak256(toBytes(`wallet-chain:${client === appClient ? "authentication" : "registration"}`)),
      );
      const response = await client.index.$get(
        { query: { credentialId: own(account.address), chainId: "42161" } },
        { headers: { origin: appOrigin } },
      );
      expect(response.status).toBe(200);
      const message = parse(object({ message: string() }), await response.json()).message;
      expect(siwe.parseSiweMessage(message).chainId).toBe(42_161);
      const sessionId = response.headers.get("x-session-id");
      assert.ok(sessionId);
      vi.mocked(parseSiweMessage).mockImplementationOnce(siwe.parseSiweMessage);
      vi.mocked(validateSiweMessage).mockImplementationOnce(siwe.validateSiweMessage);
      const signed = await client.index.$post(
        { json: { method: "siwe", id: account.address, signature: await account.signMessage({ message }) } },
        { headers: { origin: appOrigin, "x-session-id": sessionId } },
      );
      expect(signed.status).toBe(200);
    }
    expect(verify).toHaveBeenCalledTimes(2);
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["0", "Invalid value: Expected >=1 but received 0"],
    ["-1", 'Invalid digits: Received "-1"'],
    ["1.5", 'Invalid digits: Received "1.5"'],
    ["0x1", 'Invalid digits: Received "0x1"'],
    ["chain", 'Invalid digits: Received "chain"'],
    ["9007199254740992", "Invalid safe integer: Received 9007199254740992"],
  ])("rejects wallet chain %s", async (chainId, message) => {
    for (const client of [appClient, registrationAppClient]) {
      const response = await client.index.$get(
        { query: { credentialId: zeroAddress, chainId } },
        { headers: { origin: appOrigin } },
      );
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "bad credential" });
      expect(response.headers.get("x-session-id")).toBeNull();
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(captureException).toHaveBeenLastCalledWith(new Error("bad credential"), {
        fingerprint: ["{{ default }}", "bad credential"],
        contexts: {
          validation: expect.objectContaining({
            success: false,
            flatten: { nested: { chainId: [message] } },
          }) as unknown,
        },
      });
    }
    expect(captureException).toHaveBeenCalledTimes(2);
  });

  it.each([
    { name: "siwe", query: { credentialId: zeroAddress } },
    { name: "webauthn", query: {} },
  ])("stores the bare $name challenge, ignoring the origin", async ({ query }) => {
    const response = await appClient.index.$get({ query }, { headers: { origin: business } });
    const sessionId = response.headers.get("X-Session-Id") ?? "";
    assert.ok(response.status === 200);
    const body = await response.json();
    onTestFinished(async () => {
      await redis.del(`session:${sessionId}`);
    });

    expect(sessionId).not.toBe("");
    await expect(redis.get(`session:${sessionId}`)).resolves.toBe(
      body.method === "siwe" ? body.message : body.challenge,
    );
  });

  describe("with slow providers", () => {
    it("keeps the webauthn challenge", async () => {
      await expect(slowChallenge({})).resolves.toStrictEqual({
        method: "webauthn",
        rpId: domain,
        challenge: expect.any(String) as unknown,
        timeout: 10 * 60_000,
        userVerification: "required",
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("keeps the siwe challenge", async () => {
      const siwe = await vi.importActual<typeof ViemSiwe>("viem/siwe");
      const message = siwe.parseSiweMessage(
        parse(object({ message: string() }), await slowChallenge({ credentialId: zeroAddress })).message,
      );
      expect(message.expirationTime?.getTime()).toBe((message.issuedAt?.getTime() ?? 0) + 10 * 60_000);
      expect(captureException).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["cross-platform", { "client-platform": "ios" }, [{ name: "passkey_attachment", value: "cross-platform" }], "ios"],
    ["unknown", {}, [], "web"],
  ])("tags a %s authenticator attachment on login", async (attachment, headers, extra, platform) => {
    const response = await appClient.index.$post(
      {
        json: {
          method: "webauthn",
          id: "dGVzdC1jcmVkLWlk",
          rawId: "dGVzdC1jcmVkLWlk",
          response: { clientDataJSON: "dGVzdA", authenticatorData: "dGVzdA", signature: "dGVzdA" },
          authenticatorAttachment: attachment as "cross-platform",
          clientExtensionResults: {},
          type: "public-key",
        },
      },
      { headers: { cookie: "session_id=test-session", origin: consumer, ...headers } },
    );

    expect(response.status).toBe(200);
    expect(sardineCustomer.mock.calls[0]?.[0].customer?.tags).toStrictEqual([
      { name: "auth_method", value: "webauthn", type: "string" },
      ...passkeyTags.slice(0, 3),
      ...extra.map((tag) => ({ ...tag, type: "string" })),
      { name: "app_platform", value: platform, type: "string" },
      ...passkeyTags.slice(4),
    ]);
  });

  it("tags stored transports on login", async () => {
    await database
      .update(credentials)
      .set({ transports: ["internal", "hybrid"] })
      .where(eq(credentials.id, "dGVzdC1jcmVkLWlk"));
    onTestFinished(async () => {
      await database.update(credentials).set({ transports: [] }).where(eq(credentials.id, "dGVzdC1jcmVkLWlk"));
    });
    const response = await appClient.index.$post(
      {
        json: {
          method: "webauthn",
          id: "dGVzdC1jcmVkLWlk",
          rawId: "dGVzdC1jcmVkLWlk",
          response: { clientDataJSON: "dGVzdA", authenticatorData: "dGVzdA", signature: "dGVzdA" },
          clientExtensionResults: {},
          type: "public-key",
        },
      },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(200);
    expect(sardineCustomer.mock.calls[0]?.[0].customer?.tags).toStrictEqual([
      { name: "auth_method", value: "webauthn", type: "string" },
      ...passkeyTags.slice(0, 3),
      { name: "passkey_transports", value: "hybrid,internal", type: "string" },
      ...passkeyTags.slice(3),
    ]);
  });

  it("returns intercom token on successful login", async () => {
    const response = await appClient.index.$post(
      {
        json: {
          method: "webauthn",
          id: "dGVzdC1jcmVkLWlk",
          rawId: "dGVzdC1jcmVkLWlk",
          response: { clientDataJSON: "dGVzdA", authenticatorData: "dGVzdA", signature: "dGVzdA" },
          clientExtensionResults: {},
          type: "public-key",
        },
      },
      { headers: { cookie: "session_id=test-session", origin: consumer, "client-ip": "203.0.113.42" } },
    );

    expect(response.status).toBe(200);

    const authResponse = parse(Authentication, await response.json());

    assert.ok(authResponse.intercomToken);

    const payload = decodeJwt(authResponse.intercomToken);
    const nowInSeconds = Math.floor(Date.now() / 1000);

    expect(payload.user_id).toBe(zeroAddress);
    expect(payload.sub).toBe(zeroAddress);
    expect(payload).not.toHaveProperty("exa_profile");
    expect(payload.exp).toBeGreaterThan(nowInSeconds + AUTH_EXPIRY / 1000 - 400);
    expect(payload.exp).toBeLessThan(nowInSeconds + AUTH_EXPIRY / 1000 + 100);
    const sessionKey = sardineCustomer.mock.calls[0]?.[0].sessionKey;
    expect(sardineCustomer).toHaveBeenCalledExactlyOnceWith({
      flow: { name: "login", type: "login" },
      sessionKey,
      checkpoints: ["login"],
      customer: {
        id: "dGVzdC1jcmVkLWlk",
        tags: [{ name: "auth_method", value: "webauthn", type: "string" }, ...passkeyTags],
      },
      device: { ip: "203.0.113.42" },
    });
    await vi.waitFor(() => expect(redis.get(session("dGVzdC1jcmVkLWlk"))).resolves.toBe(sessionKey));
    expect(identify).toHaveBeenCalledExactlyOnceWith(zeroAddress, zeroAddress);
    await expect(redis.exists("session:test-session")).resolves.toBe(0);
  });

  it("skips login tracking when sign-in fails", async () => {
    const error = new Error("session down");
    vi.spyOn(betterAuth.api, "signInCredential").mockRejectedValueOnce(error);
    await redis.del(session("dGVzdC1jcmVkLWlk"));
    const app = new Hono()
      .onError((thrown, c) => c.json({ code: thrown === error ? "session down" : "other" }, 500))
      .route(
        "/",
        authentication({
          business: true,
          createCredential,
          database,
          intercom,
          redis,
          sardine,
          segment,
          signIn,
          walletExtension,
        }),
      );

    const response = await app.request("/", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "session_id=test-session", origin: consumer },
      body: JSON.stringify({
        method: "webauthn",
        id: "dGVzdC1jcmVkLWlk",
        rawId: "dGVzdC1jcmVkLWlk",
        response: { clientDataJSON: "dGVzdA", authenticatorData: "dGVzdA", signature: "dGVzdA" },
        clientExtensionResults: {},
        type: "public-key",
      }),
    });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toStrictEqual({ code: "session down" });
    expect(response.headers.getSetCookie()).toStrictEqual([]);
    expect(sardineCustomer).not.toHaveBeenCalled();
    expect(identify).not.toHaveBeenCalled();
    await expect(redis.exists(session("dGVzdC1jcmVkLWlk"))).resolves.toBe(0);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("keeps the session for three days", async () => {
    const before = Date.now();
    const response = await appClient.index.$post(
      {
        json: {
          method: "webauthn",
          id: "dGVzdC1jcmVkLWlk",
          rawId: "dGVzdC1jcmVkLWlk",
          response: { clientDataJSON: "dGVzdA", authenticatorData: "dGVzdA", signature: "dGVzdA" },
          clientExtensionResults: {},
          type: "public-key",
        },
      },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );
    const after = Date.now();

    expect(response.status).toBe(200);
    const { auth, expires } = parse(LegacyAuthentication, await response.json());
    expect(auth).toBeGreaterThanOrEqual(before + 3 * 86_400_000);
    expect(auth).toBeLessThanOrEqual(after + 3 * 86_400_000);
    const name = await cookieName();
    expect(
      /max-age=(\d+)/i.exec(response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`)) ?? "")?.[1],
    ).toBe(String(3 * 86_400));
    await expect(signedIn(response)).resolves.toStrictEqual({ id: "dGVzdC1jcmVkLWlk", expires: auth });
    expect(expires).toBe(auth);
    await vi.waitFor(() => expect(redis.ttl(session("dGVzdC1jcmVkLWlk"))).resolves.toBeGreaterThan(3 * 86_400 - 60));
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "sardine",
      error: new Error("sardine down"),
      stored: true,
      fail: (error: Error) => {
        sardineCustomer.mockRejectedValueOnce(error);
      },
    },
    {
      name: "redis",
      error: new Error("redis down"),
      stored: false,
      fail: (error: Error) => {
        vi.spyOn(redis, "set").mockRejectedValueOnce(error);
      },
    },
  ])("captures $name failures on login monitoring", async ({ error, fail, stored }) => {
    fail(error);
    const response = await appClient.index.$post(
      {
        json: {
          method: "webauthn",
          id: "dGVzdC1jcmVkLWlk",
          rawId: "dGVzdC1jcmVkLWlk",
          response: { clientDataJSON: "dGVzdA", authenticatorData: "dGVzdA", signature: "dGVzdA" },
          clientExtensionResults: {},
          type: "public-key",
        },
      },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toContain(`${await cookieName()}=`);
    assert.ok(parse(Authentication, await response.json()).intercomToken);
    await vi.waitFor(() => expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" }));
    const sessionKey = sardineCustomer.mock.calls[0]?.[0].sessionKey;
    expect(sardineCustomer).toHaveBeenCalledExactlyOnceWith({
      flow: { name: "login", type: "login" },
      sessionKey,
      checkpoints: ["login"],
      customer: {
        id: "dGVzdC1jcmVkLWlk",
        tags: [{ name: "auth_method", value: "webauthn", type: "string" }, ...passkeyTags],
      },
    });
    await expect(redis.get(session("dGVzdC1jcmVkLWlk")).then((key) => key === sessionKey)).resolves.toBe(stored);
  });

  it("returns wallet extension token on ios login", async () => {
    const start = Date.now();
    const response = await appClient.index.$post(
      {
        json: {
          method: "webauthn",
          id: "dGVzdC1jcmVkLWlk",
          rawId: "dGVzdC1jcmVkLWlk",
          response: { clientDataJSON: "dGVzdA", authenticatorData: "dGVzdA", signature: "dGVzdA" },
          clientExtensionResults: {},
          type: "public-key",
        },
      },
      { headers: { cookie: "session_id=test-session", origin: consumer, "Client-Platform": "ios" } },
    );

    expect(response.status).toBe(200);
    const json = await response.json();
    const authResponse = parse(Authentication, json);

    assert.ok(authResponse.walletExtension);
    const { token } = authResponse.walletExtension;
    const payload = decodeJwt(token);
    const header = decodeProtectedHeader(token);
    expectWalletExtensionExpire(authResponse.walletExtension.expire, authResponse.auth, start);
    await expect(walletExtension.verify(token)).resolves.toStrictEqual({
      credentialId: "dGVzdC1jcmVkLWlk",
      scope: "card:provisioning",
    });
    await expect(
      jwtVerify(token, new TextEncoder().encode(authSecret), {
        audience: "wallet-extension",
      }),
    ).rejects.toThrow();
    expect(payload.exp).toBe(Math.floor(authResponse.walletExtension.expire / 1000));
    expect(payload.iss).toBe("exa-server");
    expect(header.alg).toBe("HS256");
  });

  it("captures invalid wallet extension token verification", async () => {
    await expect(walletExtension.verify("invalid")).resolves.toBeNull();

    expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(Error), { level: "warning" });
  });

  it("rejects short wallet extension secrets", () => {
    expect(() => createWalletExtension("short")).toThrow("wallet extension secret too short for HS256");
  });

  it("returns wallet extension token on ios siwe signup", async () => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(true);
    const id = own(parse(Address, slice(keccak256(toBytes("auth:ios-siwe-signup")), 12)));
    const start = Date.now();
    const response = await appClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: consumer, "Client-Platform": "ios" } },
    );

    expect(response.status).toBe(200);
    const json = await response.json();
    const authResponse = parse(Authentication, json);

    assert.ok(authResponse.walletExtension);
    expectWalletExtensionExpire(authResponse.walletExtension.expire, authResponse.auth, start);
    await expect(walletExtension.verify(authResponse.walletExtension.token)).resolves.toStrictEqual({
      credentialId: id,
      scope: "card:provisioning",
    });
  });

  it("rejects unknown client platform login", async () => {
    const response = await appClient.index.$post(
      {
        json: {
          method: "webauthn",
          id: "dGVzdC1jcmVkLWlk",
          rawId: "dGVzdC1jcmVkLWlk",
          response: { clientDataJSON: "dGVzdA", authenticatorData: "dGVzdA", signature: "dGVzdA" },
          clientExtensionResults: {},
          type: "public-key",
        },
      },
      { headers: { cookie: "session_id=test-session", origin: consumer, "Client-Platform": "desktop" } },
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toStrictEqual({ code: "bad headers" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bad headers"), {
      fingerprint: ["{{ default }}", "bad headers"],
      contexts: {
        validation: expect.objectContaining({
          success: false,
          flatten: { nested: { "client-platform": ['Invalid type: Expected "ios" but received "desktop"'] } },
        }) as unknown,
      },
    });
    expect(sardineCustomer).not.toHaveBeenCalled();
  });

  it("omits wallet extension token without client platform", async () => {
    const response = await appClient.index.$post(
      {
        json: {
          method: "webauthn",
          id: "dGVzdC1jcmVkLWlk",
          rawId: "dGVzdC1jcmVkLWlk",
          response: { clientDataJSON: "dGVzdA", authenticatorData: "dGVzdA", signature: "dGVzdA" },
          clientExtensionResults: {},
          type: "public-key",
        },
      },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(200);
    const authResponse = await response.json();

    expect(authResponse).not.toHaveProperty("walletExtension");
  });

  it("returns 400 if authentication challenge is missing", async () => {
    await redis.del("session:test-session");

    const response = await appClient.index.$post(
      {
        json: {
          method: "webauthn",
          id: "dGVzdC1jcmVkLWlk",
          rawId: "dGVzdC1jcmVkLWlk",
          response: { clientDataJSON: "dGVzdA", authenticatorData: "dGVzdA", signature: "dGVzdA" },
          clientExtensionResults: {},
          type: "public-key",
        },
      },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual(expect.objectContaining({ code: "no authentication" }));
  });

  it("returns 400 without consuming keys outside the session namespace", async () => {
    await redis.set("test-key", "test-challenge");
    onTestFinished(async () => {
      await redis.del("test-key");
    });

    const response = await appClient.index.$post(
      {
        json: {
          method: "webauthn",
          id: "dGVzdC1jcmVkLWlk",
          rawId: "dGVzdC1jcmVkLWlk",
          response: { clientDataJSON: "dGVzdA", authenticatorData: "dGVzdA", signature: "dGVzdA" },
          clientExtensionResults: {},
          type: "public-key",
        },
      },
      { headers: { "x-session-id": "test-key" } },
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toStrictEqual({ code: "no authentication" });
    await expect(redis.get("test-key")).resolves.toBe("test-challenge");
    await expect(redis.get("session:test-session")).resolves.toBe("test-challenge");
    expect(verifyAuthenticationResponse).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("rejects a tenant credential from another origin", async () => {
    const id = own(Buffer.from("auth:business-authentication").toString("base64url"));
    const factory = parse(Address, exaAccountFactoryAddress);
    await database.insert(credentials).values({
      id,
      publicKey: new Uint8Array(65),
      account: deriveAddress(factory, { x: zeroHash, y: zeroHash, salt: tenant }),
      factory,
      salt: tenant,
      transports: [],
    });
    await redis.set("session:test-session", "test-challenge");

    const response = await appClient.index.$post(
      {
        json: {
          method: "webauthn",
          id,
          rawId: id,
          response: { clientDataJSON: "dGVzdA", authenticatorData: "dGVzdA", signature: "dGVzdA" },
          clientExtensionResults: {},
          type: "public-key",
        },
      },
      { headers: { cookie: "session_id=test-session", origin: unregistered } },
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toStrictEqual({ code: "other tenant" });
    expect(verifyAuthenticationResponse).not.toHaveBeenCalled();
    await expect(redis.exists("session:test-session")).resolves.toBe(0);
  });

  it("verifies base-sepolia passkeys against both relying parties", async () => {
    onTestFinished(() => {
      vi.doUnmock("@exactly/common/domain");
      vi.resetModules();
    });
    vi.doMock("@exactly/common/domain", () => ({ default: "base-sepolia.exactly.app" }));
    vi.resetModules();
    const { verifyAuthenticationResponse: verify } = await import("@simplewebauthn/server");
    const { default: create } = await import("../../api/auth/authentication");
    const client = testClient(
      create({
        business: true,
        createCredential,
        database,
        intercom,
        redis,
        sardine,
        segment,
        signIn,
        walletExtension,
      }),
    );
    vi.mocked(verify).mockResolvedValueOnce({
      verified: true,
      authenticationInfo: {
        credentialID: "dGVzdC1jcmVkLWlk",
        newCounter: 0,
        userVerified: true,
        credentialDeviceType: "multiDevice",
        credentialBackedUp: true,
        origin: "https://base-sepolia.exactly.app",
        rpID: "base-sepolia.exactly.app",
      },
    });
    const json = {
      method: "webauthn" as const,
      id: "dGVzdC1jcmVkLWlk",
      rawId: "dGVzdC1jcmVkLWlk",
      response: { clientDataJSON: "dGVzdA", authenticatorData: "dGVzdA", signature: "dGVzdA" },
      clientExtensionResults: {},
      type: "public-key" as const,
    };

    const response = await client.index.$post(
      { json },
      { headers: { cookie: "session_id=test-session", origin: "https://base-sepolia.exactly.app" } },
    );

    expect(response.status).toBe(200);
    expect(verify).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ expectedRPID: ["sandbox.exactly.app", "base-sepolia.exactly.app"] }),
    );
    await expect(response.json()).resolves.toMatchObject({ rpId: "base-sepolia.exactly.app" });
  });

  it("returns 400 for missing credential with non-siwe assertion", async () => {
    const response = await appClient.index.$post(
      {
        json: {
          method: "webauthn",
          id: "bWlzc2luZy1jcmVk", // cspell:ignore Wlzc
          rawId: "bWlzc2luZy1jcmVk", // cspell:ignore Wlzc
          response: { clientDataJSON: "dGVzdA", authenticatorData: "dGVzdA", signature: "dGVzdA" },
          clientExtensionResults: {},
          type: "public-key",
        },
      },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual(expect.objectContaining({ code: "no credential" }));
    await expect(redis.exists("session:test-session")).resolves.toBe(0);
  });

  it("consumes challenge after failed authentication to prevent replay", async () => {
    const firstResponse = await appClient.index.$post(
      {
        json: {
          method: "webauthn",
          id: "bWlzc2luZy1jcmVk", // cspell:ignore Wlzc
          rawId: "bWlzc2luZy1jcmVk", // cspell:ignore Wlzc
          response: { clientDataJSON: "dGVzdA", authenticatorData: "dGVzdA", signature: "dGVzdA" },
          clientExtensionResults: {},
          type: "public-key",
        },
      },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );
    const secondResponse = await appClient.index.$post(
      {
        json: {
          method: "webauthn",
          id: "bWlzc2luZy1jcmVk", // cspell:ignore Wlzc
          rawId: "bWlzc2luZy1jcmVk", // cspell:ignore Wlzc
          response: { clientDataJSON: "dGVzdA", authenticatorData: "dGVzdA", signature: "dGVzdA" },
          clientExtensionResults: {},
          type: "public-key",
        },
      },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(firstResponse.status).toBe(400);
    expect(await firstResponse.json()).toEqual(expect.objectContaining({ code: "no credential" }));
    expect(secondResponse.status).toBe(400);
    expect(await secondResponse.json()).toEqual(expect.objectContaining({ code: "no authentication" }));
  });

  it("rejects responses from other origins and consumes the challenge", async () => {
    const { verifyAuthenticationResponse: verify } =
      await vi.importActual<typeof SimpleWebAuthn>("@simplewebauthn/server");
    vi.mocked(verifyAuthenticationResponse).mockImplementationOnce(verify);

    const firstResponse = await appClient.index.$post(
      {
        json: {
          method: "webauthn",
          id: "dGVzdC1jcmVkLWlk",
          rawId: "dGVzdC1jcmVkLWlk",
          response: {
            clientDataJSON: clientData("webauthn.get", "https://evil.example"),
            authenticatorData: "dGVzdA",
            signature: "dGVzdA",
          },
          clientExtensionResults: {},
          type: "public-key",
        },
      },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );
    const secondResponse = await appClient.index.$post(
      {
        json: {
          method: "webauthn",
          id: "dGVzdC1jcmVkLWlk",
          rawId: "dGVzdC1jcmVkLWlk",
          response: {
            clientDataJSON: clientData("webauthn.get", "https://evil.example"),
            authenticatorData: "dGVzdA",
            signature: "dGVzdA",
          },
          clientExtensionResults: {},
          type: "public-key",
        },
      },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(firstResponse.status).toBe(400);
    await expect(firstResponse.json()).resolves.toStrictEqual({ code: "bad authentication" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      new Error(
        `Unexpected authentication response origin "https://evil.example", expected one of: ${[...origins, ...androidOrigins].join(", ")}`,
      ),
      { level: "warning", fingerprint: ["bad-authentication"] },
    );
    expect(secondResponse.status).toBe(400);
    expect(await secondResponse.json()).toEqual(expect.objectContaining({ code: "no authentication" }));
  });

  it("consumes challenge after unverified authentication response to prevent replay", async () => {
    vi.mocked(verifyAuthenticationResponse).mockResolvedValueOnce({
      verified: false,
      authenticationInfo: { credentialID: "dGVzdC1jcmVkLWlk" },
    } as Awaited<ReturnType<typeof verifyAuthenticationResponse>>);

    const firstResponse = await appClient.index.$post(
      {
        json: {
          method: "webauthn",
          id: "dGVzdC1jcmVkLWlk",
          rawId: "dGVzdC1jcmVkLWlk",
          response: { clientDataJSON: "dGVzdA", authenticatorData: "dGVzdA", signature: "dGVzdA" },
          clientExtensionResults: {},
          type: "public-key",
        },
      },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );
    const secondResponse = await appClient.index.$post(
      {
        json: {
          method: "webauthn",
          id: "dGVzdC1jcmVkLWlk",
          rawId: "dGVzdC1jcmVkLWlk",
          response: { clientDataJSON: "dGVzdA", authenticatorData: "dGVzdA", signature: "dGVzdA" },
          clientExtensionResults: {},
          type: "public-key",
        },
      },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(firstResponse.status).toBe(400);
    expect(await firstResponse.json()).toStrictEqual({ code: "bad authentication" });
    expect(secondResponse.status).toBe(400);
    expect(await secondResponse.json()).toEqual(expect.objectContaining({ code: "no authentication" }));
    expect(identify).not.toHaveBeenCalled();
  });

  it("consumes challenge after mismatched authentication credential id to prevent replay", async () => {
    vi.mocked(verifyAuthenticationResponse).mockResolvedValueOnce({
      verified: true,
      authenticationInfo: { credentialID: "another-credential" },
    } as Awaited<ReturnType<typeof verifyAuthenticationResponse>>);

    const firstResponse = await appClient.index.$post(
      {
        json: {
          method: "webauthn",
          id: "dGVzdC1jcmVkLWlk",
          rawId: "dGVzdC1jcmVkLWlk",
          response: { clientDataJSON: "dGVzdA", authenticatorData: "dGVzdA", signature: "dGVzdA" },
          clientExtensionResults: {},
          type: "public-key",
        },
      },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );
    const secondResponse = await appClient.index.$post(
      {
        json: {
          method: "webauthn",
          id: "dGVzdC1jcmVkLWlk",
          rawId: "dGVzdC1jcmVkLWlk",
          response: { clientDataJSON: "dGVzdA", authenticatorData: "dGVzdA", signature: "dGVzdA" },
          clientExtensionResults: {},
          type: "public-key",
        },
      },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(firstResponse.status).toBe(400);
    expect(await firstResponse.json()).toStrictEqual({ code: "bad authentication" });
    expect(secondResponse.status).toBe(400);
    expect(await secondResponse.json()).toEqual(expect.objectContaining({ code: "no authentication" }));
    expect(identify).not.toHaveBeenCalled();
  });

  it("handles exceptions in no-credential siwe authentication path", async () => {
    vi.mocked(parseSiweMessage).mockImplementationOnce(() => {
      throw new Error("boom");
    });
    const id = "0x1234567890123456789012345678901234567897";

    const firstResponse = await appClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );
    const secondResponse = await appClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(firstResponse.status).toBe(500);
    expect(await firstResponse.json()).toEqual(expect.objectContaining({ code: "ouch" }));
    expect(secondResponse.status).toBe(400);
    expect(await secondResponse.json()).toEqual(expect.objectContaining({ code: "no authentication" }));
  });

  it("creates a credential with source and ip using siwe", async () => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(true);
    const id = own(parse(Address, slice(keccak256(toBytes("auth:siwe-source-ip")), 12)));
    const response = await appClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      {
        headers: {
          cookie: "session_id=test-session",
          origin: consumer,
          "Client-Fid": "12345",
          "client-ip": "203.0.113.42",
        },
      },
    );

    expect(response.status).toBe(200);

    expect(sardineCustomer).toHaveBeenCalledWith(
      expect.objectContaining({
        flow: { name: "signup", type: "signup" },
        checkpoints: ["customer"],
        customer: {
          id,
          tags: [
            { name: "source", value: "12345", type: "string" },
            { name: "auth_method", value: "siwe", type: "string" },
          ],
        },
        device: { ip: "203.0.113.42" },
      }),
    );

    const credential = await database.query.credentials.findFirst({
      where: eq(credentials.id, id),
      columns: { source: true },
    });
    expect(credential?.source).toBe("12345");
    await expect(redis.exists("session:test-session")).resolves.toBe(0);
  });

  it("omits an invalid signup ip from Sardine", async () => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(true);
    const id = own(parse(Address, slice(keccak256(toBytes("auth:siwe-invalid-ip")), 12)));

    const response = await appClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: consumer, "client-ip": "not-an-ip" } },
    );

    expect(response.status).toBe(200);
    expect(sardineCustomer).toHaveBeenCalledWith({
      flow: { name: "signup", type: "signup" },
      sessionKey: await redis.get(session(id)),
      checkpoints: ["customer"],
      customer: {
        id,
        tags: [
          { name: "source", value: "EXA", type: "string" },
          { name: "auth_method", value: "siwe", type: "string" },
        ],
      },
    });
  });

  it.each([
    ["client-fid", "1".repeat(37), "Invalid length: Expected <=36 but received 37"],
    ["x-session-id", "bull:maturity:id", "bad base64url"],
  ])("rejects an invalid %s on siwe signup", async (header, value, message) => {
    const verify = vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(true);
    const id = own(parse(Address, slice(keccak256(toBytes(`auth:siwe-invalid-${header}`)), 12)));

    const response = await appClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", [header]: value } },
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toStrictEqual({ code: "bad headers" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bad headers"), {
      fingerprint: ["{{ default }}", "bad headers"],
      contexts: {
        validation: expect.objectContaining({
          success: false,
          flatten: { nested: { [header]: [message] } },
        }) as unknown,
      },
    });
    expect(verify).not.toHaveBeenCalled();
    expect(sardineCustomer).not.toHaveBeenCalled();
    await expect(database.query.credentials.findFirst({ where: eq(credentials.id, id) })).resolves.toBeUndefined();
    await expect(redis.exists("session:test-session")).resolves.toBe(1);
  });

  it("creates a credential using siwe", async () => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(true);
    const id = own(parse(Address, slice(keccak256(toBytes("auth:siwe-authentication")), 12)));

    const response = await appClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(200);

    expect(sardineCustomer).toHaveBeenCalledWith(
      expect.objectContaining({
        flow: { name: "signup", type: "signup" },
        checkpoints: ["customer"],
        customer: {
          id,
          tags: [
            { name: "source", value: "EXA", type: "string" },
            { name: "auth_method", value: "siwe", type: "string" },
          ],
        },
      }),
    );

    const credential = await database.query.credentials.findFirst({
      where: eq(credentials.id, id),
      columns: { id: true },
    });
    expect(credential?.id).toBe(id);
    await expect(redis.exists("session:test-session")).resolves.toBe(0);
  });

  it("refuses siwe signup when another user holds the credential id", async () => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(true);
    const id = own(parse(Address, slice(keccak256(toBytes("auth:siwe-collision")), 12)));
    await database.insert(users).values({ id, name: "other", email: "other@example.com" });
    onTestFinished(async () => {
      await database.delete(users).where(eq(users.id, id));
    });

    const response = await appClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toStrictEqual({ code: "ouch" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("credential id taken"), {
      level: "error",
      tags: { unhandled: true },
    });
    expect(sardineCustomer).not.toHaveBeenCalled();
    expect(subscribe.enqueue).not.toHaveBeenCalled();
    expect(identify).not.toHaveBeenCalled();
    expect(track).not.toHaveBeenCalled();
    expect(response.headers.getSetCookie()).toStrictEqual([]);
    await expect(
      database.query.credentials.findFirst({ where: eq(credentials.id, id), columns: { id: true } }),
    ).resolves.toBeUndefined();
    await expect(
      database.query.sessions.findFirst({ where: eq(sessions.userId, id), columns: { id: true } }),
    ).resolves.toBeUndefined();
    await expect(
      database.query.users.findFirst({ where: eq(users.id, id), columns: { email: true } }),
    ).resolves.toStrictEqual({ email: "other@example.com" });
  });

  it("requires the owner key on siwe sign-in", async () => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(true);
    const id = own(parse(Address, slice(keccak256(toBytes("auth:siwe-owner-key")), 12)));
    await database.insert(credentials).values({
      id,
      publicKey: new Uint8Array(65),
      account: parse(Address, slice(keccak256(toBytes("auth:siwe-owner-key-account")), 12)),
      factory: parse(Address, exaAccountFactoryAddress),
    });

    const response = await appClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toStrictEqual({ code: "no credential" });
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("requires the owner key on siwe sign-in by account", async () => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(true);
    const owner = parse(Address, slice(keccak256(toBytes("auth:siwe-owner-key-by-account")), 12));
    const factory = parse(Address, exaAccountFactoryAddress);
    own(owner);
    own("c2l3ZS1vd25lci1rZXktYnktYWNjb3VudA"); // cspell:ignore Ynkt
    await database.insert(credentials).values({
      id: "c2l3ZS1vd25lci1rZXktYnktYWNjb3VudA",
      publicKey: new Uint8Array(65),
      account: deriveAddress(factory, { x: padHex(owner, { size: 32 }), y: zeroHash, salt: zeroAddress }),
      factory,
    });

    const response = await appClient.index.$post(
      { json: { method: "siwe", id: owner, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toStrictEqual({ code: "no credential" });
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("rejects address ids on passkey sign-in", async () => {
    vi.mocked(verifyAuthenticationResponse).mockClear();
    const id = own(parse(Address, slice(keccak256(toBytes("auth:webauthn-address-sign-in")), 12)));
    await database.insert(credentials).values({
      id,
      publicKey: new Uint8Array(hexToBytes(id)),
      account: parse(Address, slice(keccak256(toBytes("auth:webauthn-address-sign-in-account")), 12)),
      factory: parse(Address, exaAccountFactoryAddress),
    });

    const response = await appClient.index.$post(
      {
        json: {
          method: "webauthn",
          id,
          rawId: id,
          response: { clientDataJSON: "dGVzdA", authenticatorData: "dGVzdA", signature: "dGVzdA" },
          clientExtensionResults: {},
          type: "public-key",
        },
      },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toStrictEqual({ code: "no credential" });
    expect(verifyAuthenticationResponse).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("accepts a registered origin using siwe", async () => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(true);
    const id = own(parse(Address, slice(keccak256(toBytes("auth:siwe-app-origin")), 12)));

    const response = await appClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(200);
    const credential = await database.query.credentials.findFirst({
      where: eq(credentials.id, id),
      columns: { salt: true },
    });
    expect(credential?.salt).toBe(zeroAddress);
  });

  it("creates a credential with the tenant salt from the origin using siwe", async () => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(true);
    const id = own(parse(Address, slice(keccak256(toBytes("auth:siwe-business-origin")), 12)));

    const response = await appClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: business } },
    );

    expect(response.status).toBe(200);
    const credential = await database.query.credentials.findFirst({
      where: eq(credentials.id, id),
      columns: { account: true, salt: true },
    });
    if (!credential) throw new Error("missing credential");
    expect(credential.salt).toBe(tenant);
    const json = parse(Authentication, await response.json());
    expect(json).toEqual(expect.objectContaining({ salt: credential.salt }));
    assert.ok(json.intercomToken);
    const { payload } = await jwtVerify(json.intercomToken, new TextEncoder().encode(intercomKey));
    expect(payload).toStrictEqual({
      sub: credential.account,
      user_id: credential.account,
      exa_profile: "business",
      iat: expect.any(Number) as unknown,
      exp: expect.any(Number) as unknown,
    });
    expect(credential.account).toBe(
      deriveAddress(exaAccountFactoryAddress, { x: padHex(id, { size: 32 }), y: zeroHash, salt: credential.salt }),
    );
    expect(identify).toHaveBeenCalledExactlyOnceWith(credential.account, tenant);
    await expect(redis.exists("session:test-session")).resolves.toBe(0);
  });

  it("creates a personal credential from the tenant origin when business is disabled using siwe", async () => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(true);
    const id = own(parse(Address, slice(keccak256(toBytes("auth:siwe-business-disabled")), 12)));

    const response = await testClient(
      authentication({
        business: false,
        createCredential,
        database,
        intercom,
        redis,
        sardine,
        segment,
        signIn,
        walletExtension,
      }),
    ).index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: business } },
    );

    expect(response.status).toBe(200);
    const credential = await database.query.credentials.findFirst({
      where: eq(credentials.id, id),
      columns: { salt: true },
    });
    expect(credential?.salt).toBe(zeroAddress);
    const { intercomToken } = parse(Authentication, await response.json());
    assert.ok(intercomToken);
    const { payload } = await jwtVerify(intercomToken, new TextEncoder().encode(intercomKey));
    expect(payload).not.toHaveProperty("exa_profile");
  });

  it("creates a credential with the tenant salt from the tenant host using siwe", async () => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(true);
    const id = own(parse(Address, slice(keccak256(toBytes("auth:siwe-tenant-host")), 12)));
    const app = authentication({
      business: true,
      createCredential,
      database,
      intercom,
      redis,
      sardine,
      segment,
      signIn,
      walletExtension,
    });

    const response = await hc<typeof app>(`http://${new URL(business).host}`, { fetch: app.request }).index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session" } },
    );

    expect(response.status).toBe(200);
    const credential = await database.query.credentials.findFirst({
      where: eq(credentials.id, id),
      columns: { salt: true },
    });
    expect(credential?.salt).toBe(tenant);
  });

  it("creates a personal credential from a tenant origin outside the app origins using siwe", async () => {
    expect(origins).not.toContain(foreign);
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(true);
    const id = own(parse(Address, slice(keccak256(toBytes("auth:siwe-foreign-tenant")), 12)));

    const response = await appClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: foreign } },
    );

    expect(response.status).toBe(200);
    const credential = await database.query.credentials.findFirst({
      where: eq(credentials.id, id),
      columns: { salt: true },
    });
    expect(credential?.salt).toBe(zeroAddress);
  });

  it("keeps a personal and a business account for the same owner using siwe", async () => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(true);
    const factory = parse(Address, exaAccountFactoryAddress);
    const id = own(parse(Address, slice(keccak256(toBytes("auth:siwe-both-tenants")), 12)));
    const publicKey = new Uint8Array(hexToBytes(id));
    const owner = decodePublicKey(publicKey);
    const personal = own(deriveAddress(factory, { ...owner, salt: zeroAddress }));
    await database
      .insert(credentials)
      .values([{ id, publicKey, factory, salt: tenant, account: deriveAddress(factory, { ...owner, salt: tenant }) }]);

    async function authenticate(header: Record<string, string>) {
      await redis.set("session:test-session", "test-challenge");
      const response = await appClient.index.$post(
        { json: { method: "siwe", id, signature: "0xdeadbeef" } },
        { headers: { cookie: "session_id=test-session", ...header } },
      );
      expect(response.status).toBe(200);
      const json = parse(Authentication, await response.json());
      const found = await signedIn(response);
      expect(found?.expires).toBe(json.auth);
      assert.ok(json.intercomToken);
      const { payload } = await jwtVerify(json.intercomToken, new TextEncoder().encode(intercomKey));
      return { cookie: found?.id, json, profile: payload.exa_profile };
    }

    const created = await authenticate({});
    expect(created).toStrictEqual({
      cookie: personal,
      json: expect.objectContaining({ credentialId: id, factory, ...owner, salt: zeroAddress }) as unknown,
      profile: undefined,
    });
    const sessionKey = await redis.get(session(personal));
    assert.ok(sessionKey);
    expect(sardineCustomer).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey, customer: expect.objectContaining({ id: personal }) as unknown }),
    );
    await expect(redis.exists(session(id))).resolves.toBe(0);
    await expect(authenticate({ origin: business })).resolves.toStrictEqual({
      cookie: id,
      json: expect.objectContaining({ credentialId: id, factory, ...owner, salt: tenant }) as unknown,
      profile: "business",
    });
    await expect(authenticate({ origin: consumer })).resolves.toStrictEqual({
      cookie: personal,
      json: expect.objectContaining({ credentialId: id, factory, ...owner, salt: zeroAddress }) as unknown,
      profile: undefined,
    });
    expect(identify.mock.calls).toStrictEqual([
      [personal, zeroAddress],
      [deriveAddress(factory, { ...owner, salt: tenant }), tenant],
      [personal, zeroAddress],
    ]);
    await expect(
      database.query.credentials.findMany({
        where: eq(credentials.publicKey, publicKey),
        columns: { id: true, account: true, salt: true },
        orderBy: credentials.salt,
      }),
    ).resolves.toStrictEqual([
      { id: personal, account: personal, salt: zeroAddress },
      { id, account: deriveAddress(factory, { ...owner, salt: tenant }), salt: tenant },
    ]);
  });

  it.each<{ header: Record<string, string>; name: string }>([
    { header: { origin: "http://localhost:8081" }, name: "the local origin" },
    { header: { origin: unregistered }, name: "an unregistered origin" },
    { header: {}, name: "no origin" },
  ])("creates a personal credential with $name using siwe", async ({ header, name }) => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(true);
    const id = own(parse(Address, slice(keccak256(toBytes(`auth:siwe-${name}`)), 12)));
    const response = await appClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", ...header } },
    );

    expect(response.status).toBe(200);
    const credential = await database.query.credentials.findFirst({
      where: eq(credentials.id, id),
      columns: { salt: true },
    });
    expect(credential?.salt).toBe(zeroAddress);
    const { intercomToken } = parse(Authentication, await response.json());
    assert.ok(intercomToken);
    const { payload } = await jwtVerify(intercomToken, new TextEncoder().encode(intercomKey));
    expect(payload).not.toHaveProperty("exa_profile");
  });

  it("returns 400 if the siwe message is invalid", async () => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(false);
    const id = "0xaBcDef1234567890123456789012345678901234";

    const response = await appClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toStrictEqual({ code: "bad authentication" });
    await expect(redis.exists("session:test-session")).resolves.toBe(0);
  });

  it("consumes challenge after failed siwe authentication to prevent replay", async () => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(false);
    const id = "0x1234567890123456789012345678901234567894";

    const firstResponse = await appClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );
    const secondResponse = await appClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(firstResponse.status).toBe(400);
    expect(await firstResponse.json()).toStrictEqual({ code: "bad authentication" });
    expect(secondResponse.status).toBe(400);
    expect(await secondResponse.json()).toEqual(expect.objectContaining({ code: "no authentication" }));
  });

  it("reports siwe signature check failures on an existing credential", async () => {
    const error = new Error("rpc down");
    vi.spyOn(publicClient.default, "verifySiweMessage").mockRejectedValueOnce(error);
    const id = own(parse(Address, slice(keccak256(toBytes("auth:siwe-check-failure")), 12)));
    const publicKey = new Uint8Array(hexToBytes(id));
    const factory = parse(Address, exaAccountFactoryAddress);
    await database.insert(credentials).values([
      {
        id,
        publicKey,
        factory,
        account: deriveAddress(factory, { ...decodePublicKey(publicKey), salt: zeroAddress }),
      },
    ]);

    const response = await appClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toStrictEqual({ code: "ouch" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error", tags: { unhandled: true } });
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(identify).not.toHaveBeenCalled();
  });

  it("rejects a bad siwe signature on an existing credential", async () => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(false);
    const id = own(parse(Address, slice(keccak256(toBytes("auth:siwe-bad-signature")), 12)));
    const publicKey = new Uint8Array(hexToBytes(id));
    const factory = parse(Address, exaAccountFactoryAddress);
    await database.insert(credentials).values([
      {
        id,
        publicKey,
        factory,
        account: deriveAddress(factory, { ...decodePublicKey(publicKey), salt: zeroAddress }),
      },
    ]);

    const response = await appClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toStrictEqual({ code: "bad authentication" });
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(identify).not.toHaveBeenCalled();
  });

  it("creates a credential with factory using siwe", async () => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(true);
    const factory = factories.versions.find((f) => f !== exaAccountFactoryAddress);
    assert.ok(factory);
    const id = own(parse(Address, slice(keccak256(toBytes("auth:siwe-factory")), 12)));
    const response = await appClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" }, query: { factory } },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(200);

    const credential = await database.query.credentials.findFirst({
      where: eq(credentials.id, id),
      columns: { factory: true },
    });
    expect(credential?.factory).toBe(factory);
    await expect(redis.exists("session:test-session")).resolves.toBe(0);
  });

  it("returns 400 for invalid factory using siwe", async () => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(true);
    const id = "0xFace000000000000000000000000000000000002";
    const response = await appClient.index.$post(
      {
        json: { method: "siwe", id, signature: "0xdeadbeef" },
        query: { factory: getAddress(padHex("0xdead", { size: 20 })) },
      },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toStrictEqual({ code: "bad factory" });
    await expect(redis.exists("session:test-session")).resolves.toBe(0);
  });

  it("signs in to a legacy factory account using siwe", async () => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(true);
    const id = own(parse(Address, slice(keccak256(toBytes("auth:siwe-legacy-factory")), 12)));
    const publicKey = new Uint8Array(hexToBytes(id));
    const owner = decodePublicKey(publicKey);
    const account = own(deriveAddress(legacyFactory, { ...owner, salt: tenant }));
    await database
      .insert(credentials)
      .values([{ id: account, publicKey, factory: legacyFactory, salt: tenant, account }]);

    const response = await appClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: business } },
    );

    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toStrictEqual({
      credentialId: id,
      factory: legacyFactory,
      ...owner,
      salt: tenant,
      auth: expect.any(Number) as number,
      expires: expect.any(Number) as number,
      intercomToken: expect.any(String) as string,
    });
    await expect(signedIn(response)).resolves.toStrictEqual({
      id: account,
      expires: "expires" in body && body.expires,
    });
    await expect(
      database.query.credentials.findMany({
        where: eq(credentials.publicKey, publicKey),
        columns: { id: true, account: true, factory: true, salt: true },
      }),
    ).resolves.toStrictEqual([{ id: account, account, factory: legacyFactory, salt: tenant }]);
    await vi.waitUntil(() => sardineCustomer.mock.calls.length > 0, 5000);
    const sessionKey = await vi.waitUntil(() => redis.get(session(account)), 5000);
    expect(sardineCustomer).toHaveBeenCalledExactlyOnceWith({
      flow: { name: "login", type: "login" },
      sessionKey,
      checkpoints: ["login"],
      customer: { id: account, tags: [{ name: "auth_method", value: "siwe", type: "string" }] },
    });
    await expect(redis.exists(session(id))).resolves.toBe(0);
    expect(identify).toHaveBeenCalledExactlyOnceWith(account, tenant);
    expect(subscribe.enqueue).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("rejects new accounts on a legacy factory using siwe", async () => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(true);
    const id = parse(Address, slice(keccak256(toBytes("auth:siwe-legacy-new")), 12));
    const response = await appClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" }, query: { factory: legacyFactory } },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toStrictEqual({ code: "bad factory" });
    await expect(
      database.query.credentials.findMany({ where: eq(credentials.publicKey, new Uint8Array(hexToBytes(id))) }),
    ).resolves.toStrictEqual([]);
    expect(sardineCustomer).not.toHaveBeenCalled();
    expect(identify).not.toHaveBeenCalled();
    expect(subscribe.enqueue).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("signs in when another backend creates the siwe credential first", async () => {
    const factory = factories.versions.find((f) => f !== exaAccountFactoryAddress);
    assert.ok(factory);
    const id = own(parse(Address, slice(keccak256(toBytes("auth:siwe-race")), 12)));
    const publicKey = new Uint8Array(hexToBytes(id));
    const account = deriveAddress(factory, { ...decodePublicKey(publicKey), salt: zeroAddress });
    const verify = vi
      .spyOn(publicClient.default, "verifySiweMessage")
      .mockResolvedValue(true)
      .mockImplementationOnce(async () => {
        await database.insert(credentials).values([{ account, factory, id, publicKey }]);
        return true;
      });

    const response = await appClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toStrictEqual({
      credentialId: id,
      factory,
      ...decodePublicKey(publicKey),
      salt: zeroAddress,
      auth: expect.any(Number) as number,
      expires: expect.any(Number) as number,
      intercomToken: expect.any(String) as string,
    });
    await expect(signedIn(response)).resolves.toStrictEqual({ id, expires: expect.any(Number) as number });
    expect(verify).toHaveBeenCalledTimes(2);
    await expect(
      database.query.credentials.findMany({
        where: eq(credentials.id, id),
        columns: { account: true, factory: true },
      }),
    ).resolves.toStrictEqual([{ account, factory }]);
    expect(sardineCustomer.mock.calls.map(([{ flow }]) => flow.name)).toStrictEqual(["login"]);
    expect(identify).toHaveBeenCalledExactlyOnceWith(account, zeroAddress);
    expect(subscribe.enqueue).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    await expect(redis.exists("session:test-session")).resolves.toBe(0);
  });

  it("creates a personal account when another backend creates the business one first using siwe", async () => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(true);
    const factory = parse(Address, exaAccountFactoryAddress);
    const id = own(parse(Address, slice(keccak256(toBytes("auth:siwe-tenant-race")), 12)));
    const publicKey = new Uint8Array(hexToBytes(id));
    const owner = decodePublicKey(publicKey);
    const personal = own(deriveAddress(factory, { ...owner, salt: zeroAddress }));
    const insert = database.insert.bind(database);
    vi.spyOn(database, "insert").mockImplementationOnce(
      () =>
        ({
          values: async () => {
            await insert(credentials).values([
              { id, publicKey, factory, salt: tenant, account: deriveAddress(factory, { ...owner, salt: tenant }) },
            ]);
            throw new DrizzleQueryError(
              "insert into credentials",
              [],
              Object.assign(new Error("duplicate key"), { code: "23505" }),
            );
          },
        }) as unknown as ReturnType<typeof database.insert>,
    );

    const response = await appClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(expect.objectContaining({ credentialId: id, salt: zeroAddress }));
    await expect(signedIn(response)).resolves.toStrictEqual({ id: personal, expires: expect.any(Number) as number });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns 400 when a siwe credential conflict leaves no credential", async () => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(true);
    const error = new DrizzleQueryError(
      "insert into credentials",
      [],
      Object.assign(new Error("duplicate key"), { code: "23505" }),
    );
    vi.spyOn(database, "insert")
      .mockImplementationOnce(() => {
        throw error;
      })
      .mockImplementationOnce(() => {
        throw error;
      });
    const id = own(parse(Address, slice(keccak256(toBytes("auth:siwe-conflict")), 12)));

    const response = await appClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toStrictEqual({ code: "no credential" });
    expect(response.headers.getSetCookie().some((cookie) => cookie.startsWith("credential_id="))).toBe(false);
    await expect(database.query.credentials.findFirst({ where: eq(credentials.id, id) })).resolves.toBeUndefined();
    expect(sardineCustomer).not.toHaveBeenCalled();
    expect(subscribe.enqueue).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    await expect(redis.exists("session:test-session")).resolves.toBe(0);
  });

  it.each([
    ["no cause", undefined],
    ["a cause without code", new Error("boom")],
    ["another database error", Object.assign(new Error("foreign key"), { code: "23503" })],
  ])("reports siwe authentication database errors with %s", async (_, cause) => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(true);
    const error = new DrizzleQueryError("insert into credentials", [], cause);
    vi.spyOn(database, "insert").mockImplementationOnce(() => {
      throw error;
    });
    const id = own(parse(Address, slice(keccak256(toBytes("auth:siwe-database-error")), 12)));

    const response = await appClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(500);
    expect(await response.json()).toStrictEqual({ code: "ouch" });
    expect(response.headers.getSetCookie().some((cookie) => cookie.startsWith("credential_id="))).toBe(false);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error", tags: { unhandled: true } });
    await expect(database.query.credentials.findFirst({ where: eq(credentials.id, id) })).resolves.toBeUndefined();
    expect(sardineCustomer).not.toHaveBeenCalled();
    expect(subscribe.enqueue).not.toHaveBeenCalled();
  });

  it("authenticates existing credential with matching factory", async () => {
    const factory = parse(Address, exaAccountFactoryAddress);
    const response = await appClient.index.$post(
      {
        json: {
          method: "webauthn",
          id: "dGVzdC1jcmVkLWlk",
          rawId: "dGVzdC1jcmVkLWlk",
          response: { clientDataJSON: "dGVzdA", authenticatorData: "dGVzdA", signature: "dGVzdA" },
          clientExtensionResults: {},
          type: "public-key",
        },
        query: { factory },
      },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(200);
    const json = (await response.json()) as InferOutput<typeof Authentication>;
    expect(json.factory).toBe(factory);
    await expect(redis.exists("session:test-session")).resolves.toBe(0);
  });

  it("returns 400 if factory mismatches existing credential", async () => {
    const factory = factories.versions.find((f) => f !== parse(Address, exaAccountFactoryAddress));
    assert.ok(factory);
    const response = await appClient.index.$post(
      {
        json: {
          method: "webauthn",
          id: "dGVzdC1jcmVkLWlk",
          rawId: "dGVzdC1jcmVkLWlk",
          response: { clientDataJSON: "dGVzdA", authenticatorData: "dGVzdA", signature: "dGVzdA" },
          clientExtensionResults: {},
          type: "public-key",
        },
        query: { factory },
      },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(400);
    await expect(redis.exists("session:test-session")).resolves.toBe(0);
  });
});

describe("registration", () => {
  beforeEach(async () => {
    await redis.set("session:test-session", "test-challenge");
  });

  afterEach(async () => {
    await redis.del("session:test-session");
  });

  it.each(origins)("accepts related-origin passkey registration from %s", async (origin) => {
    const id = own(Buffer.from(origin).toString("base64url"));
    const json = registrationWebauthnAssertion({ id, rawId: id });
    const response = await registrationAppClient.index.$post(
      { json },
      { headers: { origin, cookie: "session_id=test-session" } },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ rpId: domain });
    expect(response.headers.get("set-cookie")).not.toContain("Domain=");
    expect(verifyRegistrationResponse).toHaveBeenCalledExactlyOnceWith({
      response: json,
      expectedRPID: domain,
      expectedOrigin: [...origins, ...androidOrigins],
      expectedChallenge: "test-challenge",
      supportedAlgorithmIDs: [-7],
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    { name: "siwe", query: { credentialId: zeroAddress } },
    { name: "webauthn", query: {} },
  ])("stores the bare $name challenge, ignoring the origin", async ({ query }) => {
    const response = await registrationAppClient.index.$get({ query }, { headers: { origin: business } });
    const sessionId = response.headers.get("X-Session-Id") ?? "";
    assert.ok(response.status === 200);
    const body = await response.json();
    onTestFinished(async () => {
      await redis.del(`session:${sessionId}`);
    });

    expect(sessionId).not.toBe("");
    await expect(redis.get(`session:${sessionId}`)).resolves.toBe(
      body.method === "siwe" ? body.message : body.challenge,
    );
  });

  it("refuses passkey registration when another user holds the credential id", async () => {
    const id = own(Buffer.from("registration-collision").toString("base64url"));
    await database.insert(users).values({ id, name: "other", email: "registration-other@example.com" });
    onTestFinished(async () => {
      await database.delete(users).where(eq(users.id, id));
    });

    const response = await registrationAppClient.index.$post(
      { json: registrationWebauthnAssertion({ id, rawId: id }) },
      { headers: { origin: appOrigin, cookie: "session_id=test-session" } },
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toStrictEqual({ code: "ouch" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("credential id taken"), {
      level: "error",
      tags: { unhandled: true },
    });
    expect(sardineCustomer).not.toHaveBeenCalled();
    expect(subscribe.enqueue).not.toHaveBeenCalled();
    expect(identify).not.toHaveBeenCalled();
    expect(track).not.toHaveBeenCalled();
    expect(response.headers.getSetCookie()).toStrictEqual([]);
    await expect(
      database.query.credentials.findFirst({ where: eq(credentials.id, id), columns: { id: true } }),
    ).resolves.toBeUndefined();
    await expect(
      database.query.sessions.findFirst({ where: eq(sessions.userId, id), columns: { id: true } }),
    ).resolves.toBeUndefined();
  });

  it("requires user verification in webauthn registration options", async () => {
    const response = await registrationAppClient.index.$get({ query: {} }, { headers: { origin: business } });
    onTestFinished(async () => {
      await redis.del(`session:${response.headers.get("X-Session-Id") ?? ""}`);
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    { name: "business passkeys from the tenant", business: true, origin: business, prefix: "Business " },
    { name: "business passkeys from the tenant host", business: true, host: business, prefix: "Business " },
    { name: "personal passkeys from the tenant with business disabled", business: false, origin: business, prefix: "" },
    { name: "personal passkeys from the app", business: true, origin: consumer, prefix: "" },
  ])("names $name", async ({ business: enabled, origin, host, prefix }) => {
    onTestFinished(() => {
      vi.unstubAllEnvs();
      vi.resetModules();
    });
    vi.stubEnv("APP_ORIGINS", `${business},${consumer}`);
    vi.resetModules();
    const { default: create } = await import("../../api/auth/registration");
    const app = create({ business: enabled, createCredential, intercom, redis, walletExtension });
    const before = new Date().toISOString().slice(0, 16);

    const response = await (
      host ? hc<typeof app>(`http://${new URL(host).host}`, { fetch: app.request }) : testClient(app)
    ).index.$get({ query: {} }, origin ? { headers: { origin } } : undefined);
    onTestFinished(async () => {
      await redis.del(`session:${response.headers.get("X-Session-Id") ?? ""}`);
    });
    const after = new Date().toISOString().slice(0, 16);

    assert.ok(response.status === 200);
    const body = await response.json();
    assert.ok(body.method === "webauthn");
    expect([`${prefix}${before}`, `${prefix}${after}`]).toContain(body.user.name);
    expect(body.user.displayName).toBe(body.user.name);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("rejects registration on a legacy factory using siwe", async () => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(true);
    const id = parse(Address, slice(keccak256(toBytes("auth:siwe-legacy-registration")), 12));
    const response = await registrationAppClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" }, query: { factory: legacyFactory } },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toStrictEqual({ code: "bad factory" });
    await expect(redis.get("session:test-session")).resolves.toBe("test-challenge");
    await expect(
      database.query.credentials.findMany({ where: eq(credentials.publicKey, new Uint8Array(hexToBytes(id))) }),
    ).resolves.toStrictEqual([]);
    expect(sardineCustomer).not.toHaveBeenCalled();
    expect(identify).not.toHaveBeenCalled();
    expect(subscribe.enqueue).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns 400 if registration challenge is missing", async () => {
    await redis.del("session:test-session");
    const response = await postRegistrationWebauthn();

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual(expect.objectContaining({ code: "no registration" }));
  });

  it("returns 400 for unlisted factory without consuming the challenge", async () => {
    const response = await registrationAppClient.index.$post(
      { json: registrationWebauthnAssertion(), query: { factory: getAddress(padHex("0xdead", { size: 20 })) } },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toStrictEqual({ code: "bad factory" });
    await expect(redis.get("session:test-session")).resolves.toBe("test-challenge");
    expect(verifyRegistrationResponse).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    expect(sardineCustomer).not.toHaveBeenCalled();
    expect(subscribe.enqueue).not.toHaveBeenCalled();
  });

  it("returns 400 without consuming keys outside the session namespace", async () => {
    await redis.set("test-key", "test-challenge");
    onTestFinished(async () => {
      await redis.del("test-key");
    });

    const response = await registrationAppClient.index.$post(
      { json: registrationWebauthnAssertion() },
      { headers: { "x-session-id": "test-key" } },
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toStrictEqual({ code: "no registration" });
    await expect(redis.get("test-key")).resolves.toBe("test-challenge");
    await expect(redis.get("session:test-session")).resolves.toBe("test-challenge");
    expect(verifyRegistrationResponse).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("rejects responses from other origins and consumes the challenge", async () => {
    const { verifyRegistrationResponse: verify } =
      await vi.importActual<typeof SimpleWebAuthn>("@simplewebauthn/server");
    vi.mocked(verifyRegistrationResponse).mockImplementationOnce(verify);
    const response = { clientDataJSON: clientData("webauthn.create", "https://evil.example") };

    const firstResponse = await postRegistrationWebauthn({ response });
    const secondResponse = await postRegistrationWebauthn({ response });

    expect(firstResponse.status).toBe(400);
    await expect(firstResponse.json()).resolves.toStrictEqual({ code: "bad registration" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      new Error(
        `Unexpected registration response origin "https://evil.example", expected one of: ${[...origins, ...androidOrigins].join(", ")}`,
      ),
      { level: "warning", fingerprint: ["bad-registration"] },
    );
    expect(secondResponse.status).toBe(400);
    expect(await secondResponse.json()).toEqual(expect.objectContaining({ code: "no registration" }));
  });

  it.each(["android-key", "apple", "fido-u2f", "packed"])("ignores %s attestation certificates", async (fmt) => {
    const { verifyRegistrationResponse: verify } =
      await vi.importActual<typeof SimpleWebAuthn>("@simplewebauthn/server");
    vi.mocked(verifyRegistrationResponse).mockImplementationOnce(verify);
    const fetch = vi.spyOn(globalThis, "fetch");
    onTestFinished(() => fetch.mockRestore());
    const challenge = Buffer.from("test-challenge").toString("base64url");
    await redis.set("session:test-session", challenge);
    const rawId = Buffer.from(`attestation:${fmt}`);
    const id = own(rawId.toString("base64url"));
    const authData = Buffer.concat([
      createHash("sha256").update(domain).digest(),
      Buffer.from([0x5d]),
      Buffer.alloc(20),
      Buffer.from([0, rawId.length]),
      rawId,
      isoCBOR.encode(
        new Map<number, number | Uint8Array>([
          [1, 2],
          [3, -7],
          [-1, 1],
          [-2, Buffer.from("6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296", "hex")],
          [-3, Buffer.from("4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5", "hex")],
        ]),
      ),
    ]);
    const attestation = (format: string, statement: Map<string, number | Uint8Array | Uint8Array[]>) =>
      Buffer.from(
        isoCBOR.encode(
          new Map<string, string | typeof statement | Uint8Array>([
            ["fmt", format],
            ["attStmt", statement],
            ["authData", authData],
          ]),
        ),
      ).toString("base64url");

    const response = await postRegistrationWebauthn({
      id,
      rawId: id,
      response: {
        clientDataJSON: Buffer.from(
          JSON.stringify({ type: "webauthn.create", challenge, origin: origins[0] }),
        ).toString("base64url"),
        attestationObject: attestation(
          fmt,
          new Map<string, number | Uint8Array | Uint8Array[]>([
            ["alg", -7],
            ["sig", new Uint8Array(1)],
            ["x5c", [certificate, certificate]],
          ]),
        ),
      },
    });

    expect(fetch).not.toHaveBeenCalledWith("http://crl.invalid/");
    expect(response.status).toBe(200);
    expect(verifyRegistrationResponse).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        response: expect.objectContaining({
          response: expect.objectContaining({ attestationObject: attestation("none", new Map()) }) as unknown,
        }) as unknown,
      }),
    );
    expect(captureException).not.toHaveBeenCalled();
    await expect(database.query.credentials.findFirst({ where: eq(credentials.id, id) })).resolves.toMatchObject({
      id,
    });
  });

  it("consumes challenge after bad registration to prevent replay", async () => {
    vi.mocked(verifyRegistrationResponse).mockResolvedValueOnce({
      verified: false,
    } as Awaited<ReturnType<typeof verifyRegistrationResponse>>);

    const firstResponse = await postRegistrationWebauthn();
    const secondResponse = await postRegistrationWebauthn();

    expect(firstResponse.status).toBe(400);
    expect(await firstResponse.json()).toStrictEqual({ code: "bad registration" });
    expect(secondResponse.status).toBe(400);
    expect(await secondResponse.json()).toEqual(expect.objectContaining({ code: "no registration" }));
  });

  it("rejects address ids on passkey registration", async () => {
    const id = own("0x5141A57C4d6C8567f04c5005e9E839Da5942Df6A");

    const response = await postRegistrationWebauthn({ id, rawId: id });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toStrictEqual({ code: "bad registration" });
    await expect(database.query.credentials.findFirst({ where: eq(credentials.id, id) })).resolves.toBeUndefined();
  });

  it("rejects public keys off the curve on passkey registration", async () => {
    const owner = parse(Address, slice(keccak256(toBytes("auth:registration-curve-owner")), 12));
    vi.mocked(decodeCredentialPublicKey).mockReturnValueOnce(
      new Map<number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, hexToBytes(padHex(owner, { size: 32 }))],
        [-3, new Uint8Array(32)],
      ]) as ReturnType<typeof decodeCredentialPublicKey>,
    );

    const response = await postRegistrationWebauthn({
      id: "YXV0aDpyZWdpc3RyYXRpb24tY3VydmU", // cspell:ignore Wdpc Vydm
      rawId: "YXV0aDpyZWdpc3RyYXRpb24tY3VydmU", // cspell:ignore Wdpc Vydm
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toStrictEqual({ code: "bad registration" });
    await expect(
      database.query.credentials.findFirst({ where: eq(credentials.id, "YXV0aDpyZWdpc3RyYXRpb24tY3VydmU") }), // cspell:ignore Wdpc Vydm
    ).resolves.toBeUndefined();
  });

  it("consumes challenge after mismatched registration credential id to prevent replay", async () => {
    vi.mocked(verifyRegistrationResponse).mockResolvedValueOnce({
      verified: true,
      registrationInfo: {
        credential: {
          id: "another-credential",
          publicKey: new Uint8Array(65),
          transports: ["internal"],
        },
        credentialDeviceType: "multiDevice",
      },
    } as Awaited<ReturnType<typeof verifyRegistrationResponse>>);

    const firstResponse = await postRegistrationWebauthn();
    const secondResponse = await postRegistrationWebauthn();

    expect(firstResponse.status).toBe(400);
    expect(await firstResponse.json()).toStrictEqual({ code: "bad registration" });
    expect(secondResponse.status).toBe(400);
    expect(await secondResponse.json()).toEqual(expect.objectContaining({ code: "no registration" }));
  });

  it("consumes challenge after single-device registration to prevent replay", async () => {
    vi.mocked(captureException).mockClear();
    const setAttributes = vi.fn<Span["setAttributes"]>();
    vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttributes } as unknown as Span);
    vi.mocked(verifyRegistrationResponse).mockResolvedValueOnce({
      verified: true,
      registrationInfo: {
        aaguid: "08987058-cadc-4b81-b6e1-30de50dcbe96",
        credential: {
          id: "dGVzdC1jcmVkLWlk2",
          publicKey: new Uint8Array(65),
          transports: ["internal"],
        },
        credentialDeviceType: "singleDevice",
      },
    } as Awaited<ReturnType<typeof verifyRegistrationResponse>>);

    const firstResponse = await postRegistrationWebauthn();
    const secondResponse = await postRegistrationWebauthn();

    expect(setAttributes).toHaveBeenCalledExactlyOnceWith({
      "webauthn.aaguid": "08987058-cadc-4b81-b6e1-30de50dcbe96",
      "webauthn.device_type": "singleDevice",
    });
    expect(firstResponse.status).toBe(400);
    expect(await firstResponse.json()).toEqual(
      expect.objectContaining({ code: "backup eligibility required", aaguid: "08987058-cadc-4b81-b6e1-30de50dcbe96" }),
    );
    expect(secondResponse.status).toBe(400);
    expect(await secondResponse.json()).toEqual(expect.objectContaining({ code: "no registration" }));
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["no cause", undefined],
    ["a cause without code", new Error("boom")],
    ["another database error", Object.assign(new Error("foreign key"), { code: "23503" })],
  ])("reports registration database errors with %s", async (_, cause) => {
    const error = new DrizzleQueryError("insert into credentials", [], cause);
    vi.spyOn(derive, "default").mockImplementationOnce(() => {
      throw error;
    });

    const response = await postRegistrationWebauthn();

    expect(response.status).toBe(500);
    expect(await response.json()).toStrictEqual({ code: "ouch" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error", tags: { unhandled: true } });
  });

  it("handles exceptions in post-verification registration path", async () => {
    vi.spyOn(derive, "default").mockImplementationOnce(() => {
      throw new Error("boom");
    });

    const firstResponse = await postRegistrationWebauthn();
    const secondResponse = await postRegistrationWebauthn();

    expect(firstResponse.status).toBe(500);
    expect(await firstResponse.json()).toEqual(expect.objectContaining({ code: "ouch" }));
    expect(secondResponse.status).toBe(400);
    expect(await secondResponse.json()).toEqual(expect.objectContaining({ code: "no registration" }));
  });

  it("reports siwe signature check failures on registration", async () => {
    const error = new Error("rpc down");
    vi.spyOn(publicClient.default, "verifySiweMessage").mockRejectedValueOnce(error);
    const id = own(parse(Address, slice(keccak256(toBytes("auth:siwe-registration-check-failure")), 12)));

    const response = await registrationAppClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toStrictEqual({ code: "ouch" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error", tags: { unhandled: true } });
    await expect(database.query.credentials.findFirst({ where: eq(credentials.id, id) })).resolves.toBeUndefined();
  });

  it("creates a credential using siwe", async () => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(true);
    const id = own(parse(Address, slice(keccak256(toBytes("auth:siwe-registration")), 12)));

    const response = await registrationAppClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(200);
    expect(sardineCustomer).toHaveBeenCalledWith(
      expect.objectContaining({
        flow: { name: "signup", type: "signup" },
        checkpoints: ["customer"],
        customer: {
          id,
          tags: [
            { name: "source", value: "EXA", type: "string" },
            { name: "auth_method", value: "siwe", type: "string" },
          ],
        },
      }),
    );

    const credential = await database.query.credentials.findFirst({
      where: eq(credentials.id, id),
      columns: { id: true },
    });
    expect(credential?.id).toBe(id);
    await expect(redis.exists("session:test-session")).resolves.toBe(0);
  });

  it("rejects siwe registration of a registered credential", async () => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(true);
    const id = own(parse(Address, slice(keccak256(toBytes("auth:siwe-registered")), 12)));
    const first = await registrationAppClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );
    expect(first.status).toBe(200);
    expect(sardineCustomer).toHaveBeenCalledOnce();
    expect(subscribe.enqueue).toHaveBeenCalledOnce();
    expect(identify).toHaveBeenCalledOnce();
    sardineCustomer.mockClear();
    subscribe.enqueue.mockClear();
    identify.mockClear();
    await redis.set("session:test-session", "test-challenge");

    const response = await registrationAppClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toStrictEqual({ code: "already registered" });
    expect(sardineCustomer).not.toHaveBeenCalled();
    expect(subscribe.enqueue).not.toHaveBeenCalled();
    expect(identify).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("rejects siwe registration of a second account in the same tenant", async () => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(true);
    const factory = parse(Address, exaAccountFactoryAddress);
    const other = factories.versions.find((f) => f !== factory);
    assert.ok(other);
    const id = own(parse(Address, slice(keccak256(toBytes("auth:siwe-second-factory")), 12)));
    const publicKey = new Uint8Array(hexToBytes(id));
    const owner = decodePublicKey(publicKey);
    const account = own(deriveAddress(factory, { ...owner, salt: tenant }));
    await database.insert(credentials).values([
      { id, publicKey, factory, salt: zeroAddress, account: deriveAddress(factory, { ...owner, salt: zeroAddress }) },
      { id: account, publicKey, factory, salt: tenant, account },
    ]);

    const response = await registrationAppClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" }, query: { factory: other } },
      { headers: { cookie: "session_id=test-session", origin: business } },
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toStrictEqual({ code: "already registered" });
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(sardineCustomer).not.toHaveBeenCalled();
    expect(subscribe.enqueue).not.toHaveBeenCalled();
    expect(identify).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    await expect(
      database.query.credentials.findMany({
        where: eq(credentials.publicKey, publicKey),
        columns: { id: true, factory: true, salt: true },
        orderBy: credentials.salt,
      }),
    ).resolves.toStrictEqual([
      { id, factory, salt: zeroAddress },
      { id: account, factory, salt: tenant },
    ]);
  });

  it("rejects siwe registration of a second account in a tenant with a legacy factory account", async () => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(true);
    const factory = parse(Address, exaAccountFactoryAddress);
    const id = own(parse(Address, slice(keccak256(toBytes("auth:siwe-legacy-tenant")), 12)));
    const publicKey = new Uint8Array(hexToBytes(id));
    const owner = decodePublicKey(publicKey);
    const account = own(deriveAddress(legacyFactory, { ...owner, salt: tenant }));
    await database.insert(credentials).values([
      { id, publicKey, factory, salt: zeroAddress, account: deriveAddress(factory, { ...owner, salt: zeroAddress }) },
      { id: account, publicKey, factory: legacyFactory, salt: tenant, account },
    ]);

    const response = await registrationAppClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: business } },
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toStrictEqual({ code: "already registered" });
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(sardineCustomer).not.toHaveBeenCalled();
    expect(subscribe.enqueue).not.toHaveBeenCalled();
    expect(identify).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    await expect(
      database.query.credentials.findMany({
        where: eq(credentials.publicKey, publicKey),
        columns: { id: true, factory: true, salt: true },
        orderBy: credentials.salt,
      }),
    ).resolves.toStrictEqual([
      { id, factory, salt: zeroAddress },
      { id: account, factory: legacyFactory, salt: tenant },
    ]);
  });

  it("consumes challenge after failed siwe registration to prevent replay", async () => {
    vi.spyOn(publicClient.default, "verifySiweMessage").mockResolvedValue(false);
    const id = "0x1234567890123456789012345678901234567896";

    const firstResponse = await registrationAppClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );
    const secondResponse = await registrationAppClient.index.$post(
      { json: { method: "siwe", id, signature: "0xdeadbeef" } },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(firstResponse.status).toBe(400);
    expect(await firstResponse.json()).toStrictEqual({ code: "bad registration" });
    expect(secondResponse.status).toBe(400);
    expect(await secondResponse.json()).toEqual(expect.objectContaining({ code: "no registration" }));
  });

  it.each([
    ["203.0.113.42", "dGVzdC1jcmVkLWlk2", {}, {}],
    [
      "2001:db8::42",
      "aXB2Ni1jcmVkLWlk",
      { "user-agent": "Exa/1.0", "accept-language": "es-AR" },
      { userAgent: "Exa/1.0", language: "es-AR" },
    ],
  ])("creates a credential using webauthn from %s", async (ip, id, headers, signals) => {
    own(id);
    vi.spyOn(derive, "default").mockReturnValue(parse(Address, slice(keccak256(toBytes(`auth:${id}`)), 12)));
    const response = await registrationAppClient.index.$post(
      { json: registrationWebauthnAssertion({ id, rawId: id }) },
      {
        headers: {
          cookie: "session_id=test-session",
          origin: consumer,
          "Client-Fid": "12345",
          "client-ip": ip,
          ...headers,
        },
      },
    );

    expect(response.status).toBe(200);

    expect(sardineCustomer).toHaveBeenCalledWith({
      flow: { name: "signup", type: "signup" },
      sessionKey: await redis.get(session(id)),
      checkpoints: ["customer"],
      customer: {
        id,
        tags: [
          { name: "source", value: "12345", type: "string" },
          { name: "auth_method", value: "webauthn", type: "string" },
          ...signupTags,
        ],
      },
      device: { ip, ...signals },
    });

    const credential = await database.query.credentials.findFirst({
      where: eq(credentials.id, id),
      columns: { source: true },
    });
    expect(credential?.source).toBe("12345");
    await expect(redis.exists("session:test-session")).resolves.toBe(0);
  });

  it.each([
    ["no signals", "aW52YWxpZC1pcC1pZA", {}, {}],
    ["user agent", "dWEtb25seS1pZA", { "user-agent": "Exa/1.0" }, { device: { userAgent: "Exa/1.0" } }],
    ["language", "bGFuZ3VhZ2U", { "accept-language": "es-AR" }, { device: { language: "es-AR" } }],
  ])("omits an invalid signup ip from Sardine with %s", async (_, credential, headers, device) => {
    const id = own(credential);
    vi.spyOn(derive, "default").mockReturnValue(parse(Address, slice(keccak256(toBytes(`auth:${id}`)), 12)));
    const response = await registrationAppClient.index.$post(
      { json: registrationWebauthnAssertion({ id, rawId: id }) },
      {
        headers: { cookie: "session_id=test-session", origin: consumer, "client-ip": "not-an-ip", ...headers },
      },
    );

    expect(response.status).toBe(200);
    expect(sardineCustomer).toHaveBeenCalledWith({
      flow: { name: "signup", type: "signup" },
      sessionKey: await redis.get(session(id)),
      checkpoints: ["customer"],
      customer: {
        id,
        tags: [
          { name: "source", value: "EXA", type: "string" },
          { name: "auth_method", value: "webauthn", type: "string" },
          ...signupTags,
        ],
      },
      ...device,
    });
  });

  it.each([
    ["client-fid", "1".repeat(37), "Invalid length: Expected <=36 but received 37"],
    ["x-session-id", "bull:maturity:id", "bad base64url"],
  ])("rejects an invalid %s on webauthn registration", async (header, value, message) => {
    const id = own(Buffer.from(`invalid-${header}`).toString("base64url"));
    const response = await registrationAppClient.index.$post(
      { json: registrationWebauthnAssertion({ id, rawId: id }) },
      { headers: { cookie: "session_id=test-session", [header]: value } },
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toStrictEqual({ code: "bad headers" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bad headers"), {
      fingerprint: ["{{ default }}", "bad headers"],
      contexts: {
        validation: expect.objectContaining({
          success: false,
          flatten: { nested: { [header]: [message] } },
        }) as unknown,
      },
    });
    expect(verifyRegistrationResponse).not.toHaveBeenCalled();
    expect(sardineCustomer).not.toHaveBeenCalled();
    await expect(database.query.credentials.findFirst({ where: eq(credentials.id, id) })).resolves.toBeUndefined();
    await expect(redis.exists("session:test-session")).resolves.toBe(1);
  });

  it("returns wallet extension token on ios webauthn registration", async () => {
    const id = own("aW9zLXJlZ2lzdHJhdGlvbg"); // cspell:ignore Glvbg
    vi.spyOn(derive, "default").mockReturnValue(parse(Address, slice(keccak256(toBytes(`auth:${id}`)), 12)));
    const start = Date.now();
    const response = await registrationAppClient.index.$post(
      { json: registrationWebauthnAssertion({ id, rawId: id }) },
      { headers: { cookie: "session_id=test-session", origin: consumer, "Client-Platform": "ios" } },
    );

    expect(response.status).toBe(200);
    const json = await response.json();
    const authResponse = parse(Authentication, json);

    assert.ok(authResponse.walletExtension);
    expectWalletExtensionExpire(authResponse.walletExtension.expire, authResponse.auth, start);
    await expect(walletExtension.verify(authResponse.walletExtension.token)).resolves.toStrictEqual({
      credentialId: id,
      scope: "card:provisioning",
    });
  });

  it("omits wallet extension token without client platform webauthn registration", async () => {
    const id = own("bm8tcGxhdGZvcm0tcmVnaXN0cmF0aW9u"); // cspell:ignore bm8tcGxhdGZvcm0tcmVnaXN0cmF0aW9u
    vi.spyOn(derive, "default").mockReturnValue(parse(Address, slice(keccak256(toBytes(`auth:${id}`)), 12)));
    const response = await registrationAppClient.index.$post(
      { json: registrationWebauthnAssertion({ id, rawId: id }) },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(response.status).toBe(200);
    const json = await response.json();

    expect(json).not.toHaveProperty("walletExtension");
  });

  it("rejects unknown client platform webauthn registration", async () => {
    const id = own("ZGVza3RvcC1yZWdpc3RyYXRpb24"); // cspell:ignore ZGVza3RvcC1yZWdpc3RyYXRpb24
    vi.spyOn(derive, "default").mockReturnValue(parse(Address, slice(keccak256(toBytes(`auth:${id}`)), 12)));
    const response = await registrationAppClient.index.$post(
      { json: registrationWebauthnAssertion({ id, rawId: id }) },
      { headers: { cookie: "session_id=test-session", origin: consumer, "Client-Platform": "desktop" } },
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toStrictEqual({ code: "bad headers" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bad headers"), {
      fingerprint: ["{{ default }}", "bad headers"],
      contexts: {
        validation: expect.objectContaining({
          success: false,
          flatten: { nested: { "client-platform": ['Invalid type: Expected "ios" but received "desktop"'] } },
        }) as unknown,
      },
    });
    expect(sardineCustomer).not.toHaveBeenCalled();
    await expect(database.query.credentials.findFirst({ where: eq(credentials.id, id) })).resolves.toBeUndefined();
  });

  it.each<{ header: Record<string, string>; name: string }>([
    { header: { origin: consumer }, name: "a consumer origin" },
    { header: { origin: "http://localhost:8081" }, name: "the local origin" },
    { header: {}, name: "no origin" },
  ])("creates a personal credential with $name", async ({ header }) => {
    const id = own("cGVyc29uYWwtcmVnaXN0cmF0aW9u"); // cspell:ignore cGVyc29uYWwtcmVnaXN0cmF0aW9u
    await redis.set("session:test-session", "test-challenge");
    const response = await registrationAppClient.index.$post(
      { json: registrationWebauthnAssertion({ id, rawId: id }) },
      { headers: { cookie: "session_id=test-session", ...header } },
    );

    expect(response.status).toBe(200);
    const credential = await database.query.credentials.findFirst({
      where: eq(credentials.id, id),
      columns: { salt: true },
    });
    expect(credential?.salt).toBe(zeroAddress);
    await expect(redis.exists("session:test-session")).resolves.toBe(0);
  });

  it("accepts a registered origin using webauthn", async () => {
    const id = own("ZGVwbG95bWVudC1vcmlnaW4"); // cspell:ignore ZGVwbG95bWVudC1vcmlnaW4
    await redis.set("session:test-session", "test-challenge");
    const setAttributes = vi.fn<Span["setAttributes"]>();
    vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttributes } as unknown as Span);
    vi.mocked(verifyRegistrationResponse).mockResolvedValueOnce({
      verified: true,
      registrationInfo: {
        aaguid: "fbfc3007-154e-4ecc-8c0b-6e020557d7bd",
        credential: { id, publicKey: new Uint8Array(65), transports: ["internal"] },
        credentialBackedUp: true,
        credentialDeviceType: "multiDevice",
        origin: consumer,
        userVerified: true,
      },
    } as Awaited<ReturnType<typeof verifyRegistrationResponse>>);
    const response = await registrationAppClient.index.$post(
      { json: registrationWebauthnAssertion({ id, rawId: id }) },
      { headers: { cookie: "session_id=test-session", origin: consumer } },
    );

    expect(setAttributes).toHaveBeenCalledExactlyOnceWith({
      "webauthn.aaguid": "fbfc3007-154e-4ecc-8c0b-6e020557d7bd",
      "webauthn.device_type": "multiDevice",
    });
    expect(response.status).toBe(200);
    const credential = await database.query.credentials.findFirst({
      where: eq(credentials.id, id),
      columns: { salt: true },
    });
    expect(credential?.salt).toBe(zeroAddress);
  });

  it.each([
    { header: { origin: unregistered }, name: "an unregistered origin" },
    { header: { origin: "toString" }, name: "an inherited object key" },
  ])("creates a credential with the consumer salt for $name using webauthn", async ({ header }) => {
    const id = own("dW5yZWdpc3RlcmVkLW9yaWdpbg"); // cspell:ignore dW5yZWdpc3RlcmVkLW9yaWdpbg
    await redis.set("session:test-session", "test-challenge");
    const response = await registrationAppClient.index.$post(
      { json: registrationWebauthnAssertion({ id, rawId: id }) },
      { headers: { cookie: "session_id=test-session", ...header } },
    );

    expect(response.status).toBe(200);
    const credential = await database.query.credentials.findFirst({
      where: eq(credentials.id, id),
      columns: { salt: true },
    });
    expect(credential?.salt).toBe(zeroAddress);
  });

  it("creates a credential using webauthn", async () => {
    const id = own("YW5vdGhlci1jcmVkLWlk2"); // cspell:ignore YW5vdGhlci1jcmVkLWlk2
    vi.spyOn(derive, "default").mockReturnValue(parse(Address, slice(keccak256(toBytes(`auth:${id}`)), 12)));
    const response = await postRegistrationWebauthn({
      id,
      rawId: id,
    });

    expect(response.status).toBe(200);

    expect(sardineCustomer).toHaveBeenCalledWith(
      expect.objectContaining({
        flow: { name: "signup", type: "signup" },
        checkpoints: ["customer"],
        customer: {
          id,
          tags: [
            { name: "source", value: "EXA", type: "string" },
            { name: "auth_method", value: "webauthn", type: "string" },
            ...signupTags,
          ],
        },
      }),
    );
    const credential = await database.query.credentials.findFirst({
      where: eq(credentials.id, id),
      columns: { source: true },
    });
    expect(credential).toBeDefined();
    expect(credential?.source).toBeNull();
    await expect(redis.exists("session:test-session")).resolves.toBe(0);
  });

  it("creates a credential with the tenant salt from the tenant host using webauthn", async () => {
    const id = own("dGVuYW50LWhvc3QtcmVnaXN0cmF0aW9u"); // cspell:ignore dGVuYW50LWhvc3QtcmVnaXN0cmF0aW9u
    await redis.set("session:test-session", "test-challenge");
    const app = registration({ business: true, createCredential, intercom, redis, walletExtension });

    const response = await hc<typeof app>(`http://${new URL(business).host}`, { fetch: app.request }).index.$post(
      { json: registrationWebauthnAssertion({ id, rawId: id }) },
      { headers: { cookie: "session_id=test-session" } },
    );

    expect(response.status).toBe(200);
    const credential = await database.query.credentials.findFirst({
      where: eq(credentials.id, id),
      columns: { salt: true },
    });
    expect(credential?.salt).toBe(tenant);
    await expect(redis.exists("session:test-session")).resolves.toBe(0);
  });

  it("creates a credential with the tenant salt from the origin using webauthn", async () => {
    const id = own("YnVzaW5lc3MtcmVnaXN0cmF0aW9u"); // cspell:ignore YnVzaW5lc3MtcmVnaXN0cmF0aW9u
    await redis.set("session:test-session", "test-challenge");
    const response = await registrationAppClient.index.$post(
      { json: registrationWebauthnAssertion({ id, rawId: id }) },
      { headers: { cookie: "session_id=test-session", origin: business } },
    );

    expect(response.status).toBe(200);
    const credential = await database.query.credentials.findFirst({
      where: eq(credentials.id, id),
      columns: { account: true, salt: true },
    });
    if (!credential) throw new Error("missing credential");
    expect(credential.salt).toBe(tenant);
    const json = parse(Authentication, await response.json());
    expect(json).toEqual(expect.objectContaining({ salt: credential.salt }));
    assert.ok(json.intercomToken);
    const { payload } = await jwtVerify(json.intercomToken, new TextEncoder().encode(intercomKey));
    expect(payload).toStrictEqual({
      sub: credential.account,
      user_id: credential.account,
      exa_profile: "business",
      iat: expect.any(Number) as unknown,
      exp: expect.any(Number) as unknown,
    });
    expect(credential.account).toBe(
      deriveAddress(exaAccountFactoryAddress, { x: zeroHash, y: zeroHash, salt: credential.salt }),
    );
    expect(identify).toHaveBeenCalledExactlyOnceWith(credential.account, tenant);
    await expect(redis.exists("session:test-session")).resolves.toBe(0);
  });

  it("creates a personal credential from the tenant origin when business is disabled using webauthn", async () => {
    const id = own("ZGlzYWJsZWQtYnVzaW5lc3MtcmVnaXN0cmF0aW9u"); // cspell:ignore ZGlzYWJsZWQtYnVzaW5lc3MtcmVnaXN0cmF0aW9u
    await redis.set("session:test-session", "test-challenge");
    const response = await testClient(
      registration({ business: false, createCredential, intercom, redis, walletExtension }),
    ).index.$post(
      { json: registrationWebauthnAssertion({ id, rawId: id }) },
      { headers: { cookie: "session_id=test-session", origin: business } },
    );

    expect(response.status).toBe(200);
    const credential = await database.query.credentials.findFirst({
      where: eq(credentials.id, id),
      columns: { salt: true },
    });
    expect(credential?.salt).toBe(zeroAddress);
    const { intercomToken } = parse(Authentication, await response.json());
    assert.ok(intercomToken);
    const { payload } = await jwtVerify(intercomToken, new TextEncoder().encode(intercomKey));
    expect(payload).not.toHaveProperty("exa_profile");
  });

  it("creates a personal credential from a tenant origin outside the app origins using webauthn", async () => {
    expect(origins).not.toContain(foreign);
    const id = own("Zm9yZWlnbi10ZW5hbnQtcmVnaXN0cmF0aW9u"); // cspell:ignore Zm9yZWlnbi10ZW5hbnQtcmVnaXN0cmF0aW9u
    await redis.set("session:test-session", "test-challenge");
    const response = await registrationAppClient.index.$post(
      { json: registrationWebauthnAssertion({ id, rawId: id }) },
      { headers: { cookie: "session_id=test-session", origin: foreign } },
    );

    expect(response.status).toBe(200);
    const credential = await database.query.credentials.findFirst({
      where: eq(credentials.id, id),
      columns: { salt: true },
    });
    expect(credential?.salt).toBe(zeroAddress);
    await expect(redis.exists("session:test-session")).resolves.toBe(0);
  });

  it("ignores the referer when creating a credential using webauthn", async () => {
    const id = own("cmVmZXJlci1yZWdpc3RyYXRpb24"); // cspell:ignore cmVmZXJlci1yZWdpc3RyYXRpb24
    await redis.set("session:test-session", "test-challenge");
    const response = await registrationAppClient.index.$post(
      { json: registrationWebauthnAssertion({ id, rawId: id }) },
      { headers: { cookie: "session_id=test-session", origin: consumer, referer: business } },
    );

    expect(response.status).toBe(200);
    const credential = await database.query.credentials.findFirst({
      where: eq(credentials.id, id),
      columns: { salt: true },
    });
    expect(credential?.salt).toBe(zeroAddress);
    await expect(redis.exists("session:test-session")).resolves.toBe(0);
  });
});

const certificate = Buffer.from(
  "MIIBmDCCAT6gAwIBAgIUWxrpoUw+dhjAtIrNd6Gg4acJ8zowCgYIKoZIzj0EAwIwDzENMAsGA1UEAwwEdGVzdDAgFw0yNjEyMjcxMzA1MDJaGA8yMTI2MTIwMzEzMDUwMlowDzENMAsGA1UEAwwEdGVzdDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABP1MKpHxdVAMaApftAx9YcSWL9MMgqFwTY/bjIakGY6PDAi8g66w1q3QmqM2XVHS1eDGvmPgJgXw+TtCT/PsWdqjdjB0MB0GA1UdDgQWBBRp98YY+TTtC3V9uKupPYjmvmWfEjAfBgNVHSMEGDAWgBRp98YY+TTtC3V9uKupPYjmvmWfEjAkBgNVHR8EHTAbMBmgF6AVhhNodHRwOi8vY3JsLmludmFsaWQvMAwGA1UdEwEB/wQCMAAwCgYIKoZIzj0EAwIDSAAwRQIhAPYgW95x8kAIrZ+HosbYpy4Slszp2fFJYNVi/nmUYm5DAiAE2KacJ1t3AmPEkXSrFZ9lWd7ZhLcCEu4vVaPwvuLprA==", // cspell:disable-line
  "base64",
);

const passkeyTags = [
  { name: "passkey_backed_up", value: "true", type: "string" },
  { name: "passkey_device_type", value: "multiDevice", type: "string" },
  { name: "passkey_user_verified", value: "true", type: "string" },
  { name: "app_platform", value: "web", type: "string" },
  { name: "rp_id", value: "localhost", type: "string" },
];

const signupTags = [
  ...passkeyTags.slice(0, 3),
  { name: "passkey_aaguid", value: "ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4", type: "string" },
  { name: "passkey_transports", value: "hybrid,internal", type: "string" },
  ...passkeyTags.slice(3),
];

vi.mock("@simplewebauthn/server", async (importOriginal) => {
  const actual = await importOriginal<typeof SimpleWebAuthn>();
  return {
    ...actual,
    verifyAuthenticationResponse: vi.fn<typeof actual.verifyAuthenticationResponse>().mockResolvedValue({
      verified: true,
      authenticationInfo: {
        credentialID: "dGVzdC1jcmVkLWlk",
        newCounter: 0,
        userVerified: true,
        credentialDeviceType: "multiDevice",
        credentialBackedUp: true,
        origin: "http://localhost",
        rpID: "localhost",
      },
    }),
    verifyRegistrationResponse: vi
      .fn<
        (options: { response: { id: string } }) => Promise<{
          registrationInfo: {
            aaguid: string;
            credential: { id: string; publicKey: Uint8Array; transports: string[] };
            credentialBackedUp: boolean;
            credentialDeviceType: string;
            origin: string;
            rpID: string;
            userVerified: boolean;
          };
          verified: boolean;
        }>
      >()
      .mockImplementation((options: { response: { id: string } }) =>
        Promise.resolve({
          verified: true,
          registrationInfo: {
            aaguid: "ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4",
            credential: {
              id: options.response.id,
              publicKey: new Uint8Array(65),
              transports: ["internal", "hybrid"],
            },
            credentialBackedUp: true,
            credentialDeviceType: "multiDevice",
            origin: "http://localhost",
            rpID: "localhost",
            userVerified: true,
          },
        }),
      ),
  };
});

vi.mock("@simplewebauthn/server/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof SimpleWebAuthnHelpers>();
  return {
    ...original,
    decodeCredentialPublicKey: vi.fn<() => Map<number, number | Uint8Array>>().mockReturnValue(
      new Map<number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from("6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296", "hex")],
        [-3, Buffer.from("4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5", "hex")],
      ]),
    ),
    cose: { ...original.cose, isCOSEPublicKeyEC2: () => true, COSEKEYS: { x: -2, y: -3 } },
  };
});

vi.mock("viem/siwe", async (importOriginal) => {
  const original = await importOriginal<typeof ViemSiwe>();
  const { default: network } = await import("@exactly/common/generated/chain");
  return {
    ...original,
    validateSiweMessage: vi.fn<() => boolean>().mockReturnValue(true),
    parseSiweMessage: vi.fn<() => ViemSiwe.SiweMessage>().mockReturnValue({
      address: zeroAddress,
      chainId: network.id,
      domain: "localhost",
      nonce: "test-nonce",
      uri: "http://localhost",
      version: "1",
    }),
  };
});

type RegistrationWebauthnAssertion = {
  clientExtensionResults: Record<string, never>;
  id: string;
  rawId: string;
  response: { attestationObject: string; clientDataJSON: string; transports: string[] };
  type: "public-key";
};

type RegistrationWebauthnAssertionOverride = Partial<Omit<RegistrationWebauthnAssertion, "response">> & {
  response?: Partial<RegistrationWebauthnAssertion["response"]>;
};

function registrationWebauthnAssertion(
  override: RegistrationWebauthnAssertionOverride = {},
): RegistrationWebauthnAssertion {
  const base: RegistrationWebauthnAssertion = {
    id: "dGVzdC1jcmVkLWlk2",
    rawId: "dGVzdC1jcmVkLWlk2",
    response: {
      clientDataJSON: "dGVzdA",
      attestationObject: "o2NmbXRkbm9uZWdhdHRTdG10oGhhdXRoRGF0YUR0ZXN0", // cspell:disable-line
      transports: ["internal"],
    },
    clientExtensionResults: {},
    type: "public-key",
  };
  return { ...base, ...override, response: { ...base.response, ...override.response } };
}

function clientData(type: string, origin: string) {
  return Buffer.from(JSON.stringify({ type, challenge: "test-challenge", origin })).toString("base64url");
}

function postRegistrationWebauthn(override: RegistrationWebauthnAssertionOverride = {}) {
  return registrationAppClient.index.$post(
    { json: registrationWebauthnAssertion(override) },
    { headers: { cookie: "session_id=test-session", origin: consumer } },
  );
}

async function signedIn(response: Response) {
  const cookie = response.headers
    .getSetCookie()
    .filter((value) => !value.startsWith("credential_id=") && !value.startsWith("session_id="))
    .map((value) => value.split(";")[0])
    .join("; ");
  const found = await new Hono()
    .get("/", async (c) => c.json((await find(c)) ?? null))
    .request("/", { headers: { cookie } });
  const body = (await found.json()) as null | { credentialId: string; expires: number };
  return body && { id: body.credentialId, expires: body.expires };
}

async function cookieName() {
  const { authCookies } = await betterAuth.$context;
  return authCookies.sessionToken.name;
}

function own<T extends string>(id: T) {
  onTestFinished(async () => {
    await database.delete(credentials).where(eq(credentials.id, id));
  });
  return id;
}

async function slowChallenge(query: { credentialId?: string }) {
  const before = Date.now();
  const response = await appClient.index.$get({ query }, { headers: { origin: consumer } });
  const after = Date.now();
  const sessionId = response.headers.get("X-Session-Id") ?? "";
  onTestFinished(async () => {
    await redis.del(`session:${sessionId}`);
  });
  expect(response.status).toBe(200);
  const expires = Date.parse(/expires=([^;]+)/i.exec(response.headers.get("set-cookie") ?? "")?.[1] ?? "");
  expect(expires).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000 + 10 * 60_000);
  expect(expires).toBeLessThanOrEqual(after + 10 * 60_000);
  await expect(redis.pttl(`session:${sessionId}`)).resolves.toBeGreaterThan(9 * 60_000); // cspell:ignore pttl
  return response.json();
}
