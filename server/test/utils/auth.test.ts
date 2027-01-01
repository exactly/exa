import "../mocks/sentry";

import { captureException } from "@sentry/core";
import assert from "node:assert";
import { padHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import domain from "@exactly/common/domain";
import chain from "@exactly/common/generated/chain";

import database from "../../database";
import appOrigin from "../../utils/appOrigin";
import createAuth from "../../utils/auth";
import authSecret from "../../utils/authSecret";
import publicClient from "../../utils/publicClient";

import type { SIWEPluginOptions } from "better-auth/plugins/siwe";
import type { PrivateKeyAccount } from "viem";

vi.mock("@sentry/core", { spy: true });

const auth = createAuth(database, authSecret);
const verifySiweMessage = auth.options.plugins.find((plugin) => plugin.id === "siwe")?.options.verifyMessage;
if (!verifySiweMessage) throw new Error("siwe plugin not registered");

const account = privateKeyToAccount(padHex("0xa11ce"));
const nonce = "abcdef0123456789";

async function verifyInput(
  overrides: Partial<Parameters<SIWEPluginOptions["verifyMessage"]>[0]> & {
    messageChainId?: number;
    messageDomain?: string;
    messageNonce?: string;
  } = {},
) {
  const messageChainId = overrides.messageChainId ?? chain.id;
  const messageDomain = overrides.messageDomain ?? domain;
  const messageNonce = overrides.messageNonce ?? nonce;
  const message =
    overrides.message ??
    createSiweMessage({
      address: account.address,
      chainId: messageChainId,
      domain: messageDomain,
      nonce: messageNonce,
      uri: `https://${messageDomain}`,
      version: "1",
    });
  const signature = overrides.signature ?? (await account.signMessage({ message }));
  const cacao =
    "cacao" in overrides
      ? overrides.cacao
      : ({
          h: { t: "caip122" }, // cspell:ignore caip122
          p: { domain, aud: `https://${domain}`, nonce, iss: `did:pkh:eip155:${chain.id}:${account.address}` },
          s: { t: "eip191", s: signature },
        } as const);
  return {
    address: overrides.address ?? account.address,
    chainId: overrides.chainId ?? chain.id,
    message,
    signature,
    cacao,
  };
}

describe("siwe verifyMessage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns false when request chainId does not match project chain", async () => {
    const verify = vi.spyOn(publicClient, "verifyMessage");
    const args = await verifyInput({ chainId: chain.id + 1 });

    await expect(verifySiweMessage(args)).resolves.toBe(false);
    expect(verify).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns false when address is invalid", async () => {
    const verify = vi.spyOn(publicClient, "verifyMessage");
    const args = await verifyInput({ address: "not-an-address" });

    await expect(verifySiweMessage(args)).resolves.toBe(false);
    expect(verify).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns false when signature is not hex", async () => {
    const verify = vi.spyOn(publicClient, "verifyMessage");
    const args = await verifyInput({ signature: "not-a-signature" });

    await expect(verifySiweMessage(args)).resolves.toBe(false);
    expect(verify).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns false when cacao is missing", async () => {
    const verify = vi.spyOn(publicClient, "verifyMessage");
    const args = await verifyInput({ cacao: undefined });

    await expect(verifySiweMessage(args)).resolves.toBe(false);
    expect(verify).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns false when siwe nonce does not match cacao nonce", async () => {
    const verify = vi.spyOn(publicClient, "verifyMessage");
    const args = await verifyInput({ messageNonce: "abcdef0123456798" });

    await expect(verifySiweMessage(args)).resolves.toBe(false);
    expect(verify).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns false when siwe domain does not match project domain", async () => {
    const verify = vi.spyOn(publicClient, "verifyMessage");
    const args = await verifyInput({ messageDomain: "evil.example" });

    await expect(verifySiweMessage(args)).resolves.toBe(false);
    expect(verify).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("keeps integrator authentication on the primary origin", async () => {
    const options = auth.options.plugins.find((plugin) => plugin.id === "siwe")?.options;
    assert.ok(options);
    expect(auth.options.baseURL).toBe(appOrigin);
    expect(auth.options.trustedOrigins).toStrictEqual([appOrigin]);
    expect(options.domain).toBe(new URL(appOrigin).host);
    const verify = vi.spyOn(publicClient, "verifyMessage");
    await expect(options.verifyMessage(await verifyInput({ messageDomain: "secondary.example:8443" }))).resolves.toBe(
      false,
    );
    expect(verify).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns false when siwe chainId does not match project chain", async () => {
    const verify = vi.spyOn(publicClient, "verifyMessage");
    const args = await verifyInput({ messageChainId: chain.id + 1 });

    await expect(verifySiweMessage(args)).resolves.toBe(false);
    expect(verify).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns false when public client rejects the signature", async () => {
    const verify = vi.spyOn(publicClient, "verifyMessage").mockResolvedValueOnce(false);
    const args = await verifyInput();

    await expect(verifySiweMessage(args)).resolves.toBe(false);
    expect(verify).toHaveBeenCalledWith({
      address: account.address,
      message: args.message,
      signature: args.signature,
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns true when public client accepts the signature", async () => {
    const verify = vi.spyOn(publicClient, "verifyMessage").mockResolvedValueOnce(true);
    const args = await verifyInput();

    await expect(verifySiweMessage(args)).resolves.toBe(true);
    expect(verify).toHaveBeenCalledWith({
      address: account.address,
      message: args.message,
      signature: args.signature,
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("captures exception and returns false when verifier throws", async () => {
    const verify = vi.spyOn(publicClient, "verifyMessage").mockRejectedValueOnce(new Error("boom"));
    const args = await verifyInput();

    await expect(verifySiweMessage(args)).resolves.toBe(false);
    expect(verify).toHaveBeenCalledOnce();
    expect(captureException).toHaveBeenCalledWith(new Error("boom"), { level: "error" });
  });
});

describe("siwe getNonce", () => {
  it("issues unpredictable siwe nonces", async () => {
    const getNonce = auth.options.plugins.find((plugin) => plugin.id === "siwe")?.options.getNonce;
    assert.ok(getNonce);
    const nonces = [await getNonce(), await getNonce(), await getNonce()];

    for (const [index, value] of nonces.entries()) {
      expect(value).toMatch(/^[\da-f]{64}$/);
      expect(value.slice(0, -1)).not.toBe(nonces[index - 1]?.slice(1));
      expect(
        createSiweMessage({
          address: account.address,
          chainId: chain.id,
          domain,
          nonce: value,
          uri: appOrigin,
          version: "1",
        }),
      ).toContain(`Nonce: ${value}`);
    }
    expect(new Set(nonces).size).toBe(nonces.length);
  });
});

describe("organization invitations", () => {
  const organizer = { headers: new Headers(), email: "" };
  const admin = { headers: new Headers(), email: "" };
  let organizationId = "";

  async function signIn(wallet: PrivateKeyAccount) {
    const { nonce: siweNonce } = await auth.api.getSiweNonce({});
    const message = createSiweMessage({
      address: wallet.address,
      chainId: chain.id,
      domain,
      nonce: siweNonce,
      uri: appOrigin,
      version: "1",
    });
    const response = await auth.api.verifySiweMessage({
      body: {
        message,
        signature: await wallet.signMessage({ message }),
      },
      request: new Request(appOrigin),
      asResponse: true,
    });
    const headers = new Headers({ cookie: String(response.headers.get("set-cookie")) });
    const session = await auth.api.getSession({ headers });
    assert.ok(session);
    return { headers, email: session.user.email };
  }

  function invite(headers: Headers, email: string, role: string | string[]) {
    return auth.handler(
      new Request(`${appOrigin}/api/auth/organization/invite-member`, {
        method: "POST",
        headers: { cookie: String(headers.get("cookie")), "content-type": "application/json", origin: appOrigin },
        body: JSON.stringify({ email, role, organizationId }),
      }),
    );
  }

  beforeAll(async () => {
    Object.assign(organizer, await signIn(privateKeyToAccount(padHex("0x0a91"))));
    Object.assign(admin, await signIn(privateKeyToAccount(padHex("0x0a92"))));
    const created = await auth.api.createOrganization({
      headers: organizer.headers,
      body: { name: "Invitations", slug: "invitations" },
    });
    organizationId = created.id;
    const invitation = await auth.api.createInvitation({
      headers: organizer.headers,
      body: { email: admin.email, role: "admin", organizationId },
    });
    await auth.api.acceptInvitation({ headers: admin.headers, body: { invitationId: invitation.id } });
  });

  it.each([
    ["owner"],
    [" owner"],
    ["owner "],
    ["\towner\n"],
    ["\u00A0owner"],
    ["admin, owner"],
    ["admin ,owner , member"],
    [["admin", " owner"]],
    [["admin, owner"]],
  ])("rejects an owner invitation from an admin with role %j", async (role) => {
    const response = await invite(admin.headers, "rejected@external.com", role);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({
      code: "YOU_ARE_NOT_ALLOWED_TO_INVITE_USER_WITH_THIS_ROLE",
      message: "You are not allowed to invite a user with this role",
    });
    const invitations = await auth.api.listInvitations({ headers: admin.headers, query: { organizationId } });
    expect(invitations.filter(({ email }) => email === "rejected@external.com")).toStrictEqual([]);
  });

  it("rejects an unknown role", async () => {
    const response = await invite(admin.headers, "unknown@external.com", "admin, superuser");

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toStrictEqual({ message: "ROLE_NOT_FOUND: superuser" });
  });

  it("rejects a role that is not text", async () => {
    const response = await invite(admin.headers, "number@external.com", 1 as never);

    expect(response.status).toBe(400);
  });

  it("lets an admin invite a member", async () => {
    const response = await invite(admin.headers, "member@external.com", "member");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ email: "member@external.com", role: "member" });
  });

  it("lets an owner invite another owner with a spaced role list", async () => {
    const guest = await signIn(privateKeyToAccount(padHex("0x0a93")));
    const response = await invite(organizer.headers, guest.email, "admin, owner");
    expect(response.status).toBe(200);
    const invitation = (await response.json()) as { id: string; role: string };
    expect(invitation.role).toBe("admin,owner");

    const accepted = await auth.api.acceptInvitation({
      headers: guest.headers,
      body: { invitationId: invitation.id },
    });

    expect(accepted.member.role).toBe("admin,owner");
  });
});

describe("options", () => {
  it("disables rate limit", () => {
    expect(auth.options.rateLimit).toStrictEqual({ enabled: false });
  });
});

describe("siwe compatibility", () => {
  const message = createSiweMessage({
    address: account.address,
    chainId: chain.id,
    domain,
    nonce: "abcdef0123456789",
    uri: appOrigin,
    version: "1",
  });

  it.each([
    ["another address", { message, walletAddress: padHex("0xbad", { size: 20 }) }],
    ["a non-string address", { message, walletAddress: 1 }],
    ["another chain", { message, chainId: chain.id + 1 }],
    ["no message", { walletAddress: account.address }],
    ["a message without an address", { message: "exa", walletAddress: account.address }],
  ])("rejects legacy fields with %s", async (_, body) => {
    const response = await siwe("verify", { signature: "0x", ...body });
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({
      code: "UNAUTHORIZED_SIWE_MESSAGE_MISMATCH",
      message: "Unauthorized: SIWE message does not match the expected nonce, domain, address, or chain ID",
      status: 401,
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("drops matching legacy fields", async () => {
    const response = await siwe("nonce", { walletAddress: account.address, chainId: chain.id });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ nonce: expect.stringMatching(/^[\da-f]{64}$/) as string });
  });

  it("drops the legacy nonce address", async () => {
    const response = await siwe("nonce", { address: account.address, chainId: chain.id });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ nonce: expect.stringMatching(/^[\da-f]{64}$/) as string });
  });

  it.each([
    ["checksummed", (address: string) => address],
    ["lowercase", (address: string) => address.toLowerCase()],
  ])("signs in with a matching %s legacy address", async (_, format) => {
    const wallet = privateKeyToAccount(padHex("0xa11ce5"));
    const issued = await siwe("nonce", { walletAddress: wallet.address });
    const { nonce: siweNonce } = (await issued.json()) as { nonce: string };
    const signed = createSiweMessage({
      address: wallet.address,
      chainId: chain.id,
      domain,
      nonce: siweNonce,
      uri: appOrigin,
      version: "1",
    });
    const response = await siwe("verify", {
      message: signed,
      signature: await wallet.signMessage({ message: signed }),
      walletAddress: format(wallet.address),
      chainId: chain.id,
    });
    expect(response.status).toBe(200);
    const session = await auth.api.getSession({
      headers: new Headers({ cookie: String(response.headers.get("set-cookie")) }),
    });
    expect(session?.user).toStrictEqual({
      id: expect.any(String) as string,
      name: wallet.address,
      email: `${wallet.address.toLowerCase()}@${domain}`,
      emailVerified: false,
      image: "",
      createdAt: expect.any(Date) as Date,
      updatedAt: expect.any(Date) as Date,
    });
  });

  it("leaves a body that is not an object to validation", async () => {
    const response = await siwe("nonce", 1);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toStrictEqual({
      code: "VALIDATION_ERROR",
      message: "[body] Invalid input: expected object, received number",
    });
  });

  it("ignores requests without a body", async () => {
    const response = await auth.handler(new Request(`${appOrigin}/api/auth/siwe/nonce`, { method: "POST" }));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ nonce: expect.stringMatching(/^[\da-f]{64}$/) as string });
  });
});

function siwe(path: string, body: unknown) {
  return auth.handler(
    new Request(`${appOrigin}/api/auth/siwe/${path}`, {
      method: "POST",
      headers: { origin: appOrigin, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}
