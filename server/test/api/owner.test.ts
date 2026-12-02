import "../expect";

import "../mocks/auth";
import "../mocks/sentry";

import { isoCBOR } from "@simplewebauthn/server/helpers";
import { eq } from "drizzle-orm";
import { testClient } from "hono/testing";
import { parseSigned } from "hono/utils/cookie";
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { env } from "node:process";
import { nonEmpty, parse, pipe, string } from "valibot";
import { bytesToHex, hexToBigInt, padHex, zeroHash, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAddress } from "viem/accounts";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import deriveAddress from "@exactly/common/deriveAddress";
import {
  exaAccountFactoryAbi,
  exaAccountFactoryAddress,
  webauthnOwnerPluginAbi,
} from "@exactly/common/generated/chain";
import rpId from "@exactly/common/rpId";

import authentication, { Authentication } from "../../api/auth/authentication";
import owner from "../../api/auth/owner";
import database, { credentials, passkeys } from "../../database";
import createAuth from "../../middleware/auth";
import { origins } from "../../utils/appOrigin";
import authSecret from "../../utils/authSecret";
import createCredentialFactory from "../../utils/createCredential";
import createIntercom from "../../utils/intercom";
import redis from "../../utils/redis";
import createSardine from "../../utils/sardine";
import createSegment from "../../utils/segment";
import createWalletExtension from "../../utils/walletExtension";
import anvilClient from "../anvilClient";

import type createSubscribe from "../../workers/subscribe/queue";
import type { Address } from "@exactly/common/validation";

const origin = origins[0] ?? "http://localhost:8081";
const auth = createAuth(authSecret);
const ownerClient = testClient(owner({ auth, database, redis }));
const authenticationClient = testClient(
  authentication({
    authSecret,
    business: false,
    createCredential: createCredentialFactory({
      authSecret,
      database,
      sardine: createSardine(
        parse(pipe(string(), nonEmpty()), env.SARDINE_API_KEY),
        parse(pipe(string(), nonEmpty()), env.SARDINE_API_URL),
      ),
      segment: createSegment(parse(pipe(string(), nonEmpty()), env.SEGMENT_WRITE_KEY)),
      subscribe: {
        close: vi.fn<ReturnType<typeof createSubscribe>["close"]>().mockResolvedValue(),
        ready: vi.fn<() => Promise<void>>().mockResolvedValue(),
        enqueue: vi.fn<ReturnType<typeof createSubscribe>["enqueue"]>().mockResolvedValue(),
      },
    }),
    database,
    intercom: createIntercom(parse(pipe(string(), nonEmpty()), env.INTERCOM_IDENTITY_KEY)),
    redis,
    walletExtension: createWalletExtension(parse(pipe(string(), nonEmpty()), env.WALLET_EXTENSION_SECRET)),
  }),
);

describe("owner passkeys", () => {
  it("signs in with a second passkey once it owns the account onchain", async () => {
    const { account, id } = await deployAccount();
    const passkey = authenticator();

    const added = await register(id, passkey);

    expect(added.status).toBe(200);
    await expect(added.json()).resolves.toStrictEqual({ credentialId: passkey.id, ...passkey.key });

    const early = await signIn(passkey);

    expect(early.status).toBe(400);
    await expect(early.json()).resolves.toStrictEqual({ code: "no owner" });

    await addOwner(account, passkey.key);
    const response = await signIn(passkey);

    expect(response.status).toBe(200);
    const body = parse(Authentication, await response.json());
    expect(body.credentialId).toBe(passkey.id);
    expect(body.signer).toStrictEqual(passkey.key);
    expect(deriveAddress(body.factory, { x: body.x, y: body.y, salt: body.salt })).toBe(account);
    const cookie = response.headers.get("set-cookie") ?? "";
    const signed = await parseSigned(cookie, authSecret, "credential_id");
    expect(String(signed.credential_id).split(".")[0]).toBe(id);
  });

  it("rejects an owner passkey that reuses an account credential id", async () => {
    const { id } = await deployAccount();

    const response = await register(id, authenticator(id));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toStrictEqual({ code: "already registered" });
  });

  it("rejects an owner passkey without backup eligibility", async () => {
    const { id } = await deployAccount();

    const response = await register(id, authenticator(undefined, false));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toStrictEqual({ code: "backup eligibility required" });
  });

  it("rejects an owner registration without its challenge", async () => {
    const { id } = await deployAccount();
    const passkey = authenticator();

    const response = await ownerClient.index.$post(
      { json: passkey.attest(bytesToBase64URL(randomBytes(32))) },
      { headers: { origin, "test-credential-id": id } },
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toStrictEqual({ code: "no registration" });
  });
});

async function deployAccount() {
  const eoa = privateKeyToAddress(generatePrivateKey());
  const sender = privateKeyToAddress(generatePrivateKey());
  await anvilClient.setBalance({ address: sender, value: 10n ** 18n });
  await anvilClient.impersonateAccount({ address: sender });
  await anvilClient.waitForTransactionReceipt({
    hash: await anvilClient.writeContract({
      address: exaAccountFactoryAddress,
      abi: exaAccountFactoryAbi,
      functionName: "createAccount",
      args: [0n, [{ x: hexToBigInt(eoa), y: 0n }]],
      account: sender,
    }),
  });
  await anvilClient.stopImpersonatingAccount({ address: sender });
  const account = deriveAddress(exaAccountFactoryAddress, { x: padHex(eoa), y: zeroHash });
  const id = `owner-${eoa}`;
  await database.insert(credentials).values({
    id,
    publicKey: new Uint8Array(Buffer.from(eoa.slice(2), "hex")),
    account,
    factory: exaAccountFactoryAddress,
  });
  onTestFinished(async () => {
    await database.delete(passkeys).where(eq(passkeys.userId, id));
    await database.delete(credentials).where(eq(credentials.id, id));
  });
  return { account, id };
}

async function addOwner(account: Address, { x, y }: { x: Hex; y: Hex }) {
  await anvilClient.setBalance({ address: account, value: 10n ** 18n });
  await anvilClient.impersonateAccount({ address: account });
  await anvilClient.waitForTransactionReceipt({
    hash: await anvilClient.writeContract({
      address: account,
      abi: webauthnOwnerPluginAbi,
      functionName: "updateOwnersPublicKeys",
      args: [[{ x: hexToBigInt(x), y: hexToBigInt(y) }], []],
      account,
    }),
  });
  await anvilClient.stopImpersonatingAccount({ address: account });
}

async function register(credentialId: string, passkey: ReturnType<typeof authenticator>) {
  const options = await ownerClient.index.$get({}, { headers: { "test-credential-id": credentialId } });
  const { challenge } = (await options.json()) as { challenge: string };
  return ownerClient.index.$post(
    { json: passkey.attest(challenge) },
    { headers: { origin, "test-credential-id": credentialId } },
  );
}

async function signIn(passkey: ReturnType<typeof authenticator>) {
  const options = await authenticationClient.index.$get({ query: { credentialId: passkey.id } });
  const sessionId = options.headers.get("x-session-id") ?? "";
  const body = await options.json();
  if (body.method !== "webauthn") throw new Error("unexpected method");
  return authenticationClient.index.$post(
    { json: passkey.assert(body.challenge) },
    { headers: { origin, "x-session-id": sessionId } },
  );
}

function authenticator(id = bytesToBase64URL(randomBytes(16)), backup = true) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const x = Buffer.from(jwk.x ?? "", "base64url");
  const y = Buffer.from(jwk.y ?? "", "base64url");
  const rpIdHash = createHash("sha256").update(rpId).digest();
  const flags = 0x01 | 0x04 | (backup ? 0x08 | 0x10 : 0);
  const rawId = Buffer.from(id, "base64url");
  return {
    id,
    key: { x: bytesToHex(x), y: bytesToHex(y) },
    attest(challenge: string) {
      const clientDataJSON = clientData("webauthn.create", challenge);
      const cose = isoCBOR.encode(
        new Map<number, number | Uint8Array>([
          [1, 2],
          [3, -7],
          [-1, 1],
          [-2, new Uint8Array(x)],
          [-3, new Uint8Array(y)],
        ]),
      );
      const length = Buffer.alloc(2);
      length.writeUInt16BE(rawId.length);
      const authData = Buffer.concat([
        rpIdHash,
        Buffer.from([flags | 0x40]),
        Buffer.alloc(4),
        Buffer.alloc(16),
        length,
        rawId,
        Buffer.from(cose),
      ]);
      const attestationObject = isoCBOR.encode(
        new Map<string, unknown>([
          ["fmt", "none"],
          ["attStmt", new Map()],
          ["authData", new Uint8Array(authData)],
        ]) as Parameters<typeof isoCBOR.encode>[0],
      );
      return {
        method: "webauthn" as const,
        id,
        rawId: id,
        response: {
          clientDataJSON: clientDataJSON.toString("base64url"),
          attestationObject: Buffer.from(attestationObject).toString("base64url"),
          transports: ["internal"],
        },
        clientExtensionResults: {},
        type: "public-key" as const,
      };
    },
    assert(challenge: string) {
      const clientDataJSON = clientData("webauthn.get", challenge);
      const authenticatorData = Buffer.concat([rpIdHash, Buffer.from([flags]), Buffer.alloc(4)]);
      return {
        method: "webauthn" as const,
        id,
        rawId: id,
        response: {
          clientDataJSON: clientDataJSON.toString("base64url"),
          authenticatorData: authenticatorData.toString("base64url"),
          signature: signature(privateKey, authenticatorData, clientDataJSON).toString("base64url"),
        },
        clientExtensionResults: {},
        type: "public-key" as const,
      };
    },
  };
}

function clientData(type: string, challenge: string) {
  return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
}

function signature(key: KeyObject, authenticatorData: Buffer, clientDataJSON: Buffer) {
  return sign("sha256", Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]), key);
}

function bytesToBase64URL(bytes: Uint8Array) {
  return Buffer.from(bytes).toString("base64url");
}
