import { captureException } from "@sentry/core";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { createInternalAdapter } from "better-auth/db";
import { organization, siwe } from "better-auth/plugins";
import { createAccessControl } from "better-auth/plugins/access";
import { adminAc, defaultStatements, memberAc, ownerAc } from "better-auth/plugins/organization/access";
import { deleteCookie, getCookie, setSignedCookie } from "hono/cookie";
import { randomBytes } from "node:crypto";
import { array, object, safeParse, string, union } from "valibot";
import { bytesToHex, concat } from "viem";
import { parseSiweMessage } from "viem/siwe";

import AUTH_EXPIRY from "@exactly/common/AUTH_EXPIRY";
import domain from "@exactly/common/domain";
import chain from "@exactly/common/generated/chain";
import { Address, Hex } from "@exactly/common/validation";

import appOrigin from "./appOrigin";
import decodePublicKey from "./decodePublicKey";
import publicClient from "./publicClient";
import * as schema from "../database/schema";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Context } from "hono";

const ac = createAccessControl({
  ...defaultStatements,
  webhook: ["create", "delete", "read", "update"],
  kyc: ["create", "delete", "read"],
});

const tables = {
  user: schema.users,
  session: schema.sessions,
  account: schema.authenticators,
  verification: schema.verifications,
  walletAddress: schema.walletAddresses,
  organization: schema.organizations,
  member: schema.members,
  invitation: schema.invitations,
};

export default function auth(database: NodePgDatabase<typeof schema>, secret: string) {
  return betterAuth({
    database: drizzleAdapter(database, { provider: "pg", schema: tables }),
    baseURL: appOrigin,
    trustedOrigins: [appOrigin],
    secret,
    rateLimit: { enabled: false },
    session: {
      expiresIn: AUTH_EXPIRY / 1000,
      additionalFields: { credentialId: { type: "string", required: false, input: false } },
    },
    advanced: {
      database: { joins: true },
      ...(domain === "localhost"
        ? { defaultCookieAttributes: { sameSite: "lax", secure: false } }
        : {
            useSecureCookies: false,
            cookies: { session_token: { name: "__Host-better-auth.session_token" } },
            defaultCookieAttributes: { sameSite: "none", secure: true, partitioned: true },
          }),
    },
    hooks: {
      before: createAuthMiddleware(({ path, body }) => {
        const invitation = safeParse(object({ role: union([string(), array(string())]) }), body);
        if (path !== "/organization/invite-member" || !invitation.success) return Promise.resolve({ context: {} });
        const roles = [invitation.output.role].flat().join(",").split(",");
        return Promise.resolve({ context: { body: { role: roles.map((role) => role.trim()).join(",") } } });
      }),
    },
    plugins: [
      siwe({
        domain: new URL(appOrigin).host,
        emailDomainName: domain === "localhost" ? "localhost.com" : domain,
        anonymous: true,
        getNonce: () => Promise.resolve(randomBytes(32).toString("hex")),
        verifyMessage: async ({ message, signature, address, chainId, cacao }) => {
          if (chainId !== chain.id) return false;
          const parsedAddress = safeParse(Address, address);
          const parsedSignature = safeParse(Hex, signature);
          if (!parsedAddress.success || !parsedSignature.success) return false;
          if (!cacao) return false;
          const siweMessage = parseSiweMessage(message);
          if (
            siweMessage.nonce !== cacao.p.nonce ||
            siweMessage.domain !== new URL(appOrigin).host ||
            siweMessage.chainId !== chain.id
          ) {
            return false;
          }
          try {
            return await publicClient.verifyMessage({
              address: parsedAddress.output,
              message,
              signature: parsedSignature.output,
            });
          } catch (error) {
            captureException(error, { level: "error" });
            return false;
          }
        },
      }),
      organization({
        ac,
        roles: {
          admin: ac.newRole({
            webhook: ["create", "delete", "read", "update"],
            kyc: ["create"],
            ...adminAc.statements,
          }),
          owner: ac.newRole({
            webhook: ["create", "delete", "read", "update"],
            kyc: ["create"],
            ...ownerAc.statements,
          }),
          member: ac.newRole({
            ...memberAc.statements,
          }),
        },
        additionalFields: {
          role: { type: "string", required: false, input: false },
        },
        allowUserToCreateOrganization: () => true,
      }),
      {
        id: "exa",
        hooks: {
          before: [
            {
              matcher: ({ path }) => path === "/siwe/nonce" || path === "/siwe/get-nonce" || path === "/siwe/verify",
              handler: createAuthMiddleware((context) => {
                if (!context.body || typeof context.body !== "object") return Promise.resolve();
                const body = context.body as Record<string, unknown>;
                const { walletAddress, chainId, address } = body;
                const verify = context.path === "/siwe/verify";
                if (walletAddress === undefined && chainId === undefined && (verify || address === undefined)) {
                  return Promise.resolve();
                }
                if (verify) {
                  const message = typeof body.message === "string" ? parseSiweMessage(body.message) : undefined;
                  if (
                    !message?.address ||
                    (walletAddress !== undefined &&
                      (typeof walletAddress !== "string" ||
                        walletAddress.toLowerCase() !== message.address.toLowerCase())) ||
                    (chainId !== undefined && chainId !== message.chainId)
                  ) {
                    throw APIError.fromStatus("UNAUTHORIZED", {
                      message:
                        "Unauthorized: SIWE message does not match the expected nonce, domain, address, or chain ID",
                      status: 401,
                      code: "UNAUTHORIZED_SIWE_MESSAGE_MISMATCH",
                    });
                  }
                }
                delete body.walletAddress;
                delete body.chainId;
                if (!verify) delete body.address;
                return Promise.resolve();
              }),
            },
          ],
        },
      },
    ],
  });
}

export async function signIn(
  instance: ReturnType<typeof auth>,
  database: Parameters<typeof drizzleAdapter>[0],
  c: Context,
  id: string,
  publicKey: Uint8Array<ArrayBuffer>,
) {
  const context = await instance.$context;
  const db = drizzleAdapter(database, { provider: "pg", schema: tables })(context.options);
  const adapter = createInternalAdapter(db, { ...context, hooks: [] });
  const wallet = publicKey.length === 20;
  const owner = wallet ? bytesToHex(publicKey) : concat(Object.values(decodePublicKey(publicKey)));
  const method = { providerId: wallet ? "siwe" : "webauthn", accountId: wallet ? owner : id };
  if (await adapter.findUserById(owner)) {
    if (!(await adapter.findAccountByKey(method))) await adapter.linkAccount({ userId: owner, ...method });
    await db.deleteMany({
      model: "session",
      where: [
        { field: "userId", value: owner },
        { field: "expiresAt", operator: "lt", value: new Date() },
      ],
    });
  } else {
    const user = { id: owner, name: owner, email: `${owner}@${method.providerId}.placeholder.invalid` };
    await adapter.createOAuthUser({ ...user, emailVerified: false }, method);
  }
  const session = await adapter.createSession(owner, false, { credentialId: id });
  const { name, attributes } = context.authCookies.sessionToken;
  await setSignedCookie(c, name, session.token, context.secret, attributes);
  if (getCookie(c, "credential_id") !== undefined) deleteCookie(c, "credential_id", attributes);
  return session.expiresAt;
}
