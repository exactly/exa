import { captureException } from "@sentry/core";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthEndpoint, createAuthMiddleware } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { organization, siwe } from "better-auth/plugins";
import { createAccessControl } from "better-auth/plugins/access";
import { adminAc, defaultStatements, memberAc, ownerAc } from "better-auth/plugins/organization/access";
import { DrizzleQueryError, eq } from "drizzle-orm";
import { deleteCookie, getSignedCookie } from "hono/cookie";
import { randomBytes } from "node:crypto";
import { array, object, safeParse, string, union } from "valibot";
import { parseSiweMessage } from "viem/siwe";

import AUTH_EXPIRY from "@exactly/common/AUTH_EXPIRY";
import domain from "@exactly/common/domain";
import chain from "@exactly/common/generated/chain";
import { Address, Hex } from "@exactly/common/validation";

import appOrigin from "./appOrigin";
import publicClient from "./publicClient";
import * as schema from "../database/schema";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Context } from "hono";

const ac = createAccessControl({
  ...defaultStatements,
  webhook: ["create", "delete", "read", "update"],
  kyc: ["create", "delete", "read"],
});

export default function auth(database: NodePgDatabase<typeof schema>, secret: string) {
  return betterAuth({
    database: drizzleAdapter(database, {
      provider: "pg",
      schema: {
        user: schema.users,
        session: schema.sessions,
        account: schema.authenticators,
        verification: schema.verifications,
        walletAddress: schema.walletAddresses,
        organization: schema.organizations,
        member: schema.members,
        invitation: schema.invitations,
      },
    }),
    baseURL: appOrigin,
    trustedOrigins: [appOrigin],
    secret,
    rateLimit: { enabled: false },
    hooks: {
      before: createAuthMiddleware(async (context) => {
        const { path, request } = context;
        if (request && path !== "/sign-out") {
          const token = await context.getSignedCookie(context.context.authCookies.sessionToken.name, secret);
          if (token && (await credential(database, token))) {
            throw new APIError("UNAUTHORIZED", { code: "unauthorized" });
          }
        }
        const invitation = safeParse(object({ role: union([string(), array(string())]) }), context.body);
        if (path !== "/organization/invite-member" || !invitation.success) return { context: {} };
        const roles = [invitation.output.role].flat().join(",").split(",");
        return { context: { body: { role: roles.map((role) => role.trim()).join(",") } } };
      }),
    },
    plugins: [
      {
        id: "credential",
        endpoints: {
          signInCredential: createAuthEndpoint.serverOnly(
            { method: "POST", body: object({ id: string() }) },
            async (context) => {
              const { id } = context.body;
              const upsert = () =>
                database
                  .insert(schema.users)
                  .values({ id, name: id, email: email(id) })
                  .onConflictDoUpdate({
                    target: schema.users.id,
                    set: { id },
                    setWhere: eq(schema.users.email, email(id)),
                  })
                  .returning();
              const [user] = await upsert().catch((error: unknown) => {
                if (
                  error instanceof DrizzleQueryError &&
                  error.cause &&
                  "code" in error.cause &&
                  error.cause.code === "23505"
                ) {
                  return upsert();
                }
                throw error;
              });
              if (!user) throw new Error("credential id taken");
              const session = await context.context.internalAdapter.createSession(
                id,
                false,
                { expiresAt: new Date(Date.now() + AUTH_EXPIRY) },
                true,
              );
              await setSessionCookie(context, { session, user }, false, { ...cookie, maxAge: AUTH_EXPIRY / 1000 });
              return context.json({ expires: session.expiresAt });
            },
          ),
        },
      },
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
    ],
  });
}

export function signIn(provider: ReturnType<typeof auth>) {
  return async function signInCredential(c: Context, id: string) {
    const { headers, response } = await provider.api.signInCredential({
      body: { id },
      headers: c.req.raw.headers,
      returnHeaders: true,
    });
    for (const header of headers.getSetCookie()) c.header("set-cookie", header, { append: true });
    deleteCookie(c, "credential_id", cookie);
    return response.expires;
  };
}

export function credentialSession(provider: ReturnType<typeof auth>, database: NodePgDatabase<typeof schema>) {
  return async function find(c: Context) {
    const { authCookies, secret } = await provider.$context;
    const token = await getSignedCookie(c, secret, authCookies.sessionToken.name);
    if (!token) return;
    const found = await credential(database, token);
    if (!found || found.expiresAt.getTime() < Date.now()) return;
    return { credentialId: found.id, expires: found.expiresAt.getTime() };
  };
}

async function credential(database: NodePgDatabase<typeof schema>, token: string) {
  const [found] = await database
    .select({ id: schema.users.id, email: schema.users.email, expiresAt: schema.sessions.expiresAt })
    .from(schema.sessions)
    .innerJoin(schema.users, eq(schema.users.id, schema.sessions.userId))
    .where(eq(schema.sessions.token, token))
    .limit(1);
  return found && isCredential(found) ? found : undefined;
}

export const email = (id: string) => `${Buffer.from(id).toString("hex")}@credential.invalid`;

export function isCredential(user: { email: string; id: string }) {
  return user.email === email(user.id);
}

const cookie = {
  httpOnly: true,
  path: "/",
  ...(domain === "localhost"
    ? { sameSite: "lax" as const, secure: false }
    : { sameSite: "none" as const, secure: true, partitioned: true }),
};
