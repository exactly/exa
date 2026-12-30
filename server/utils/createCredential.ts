import { captureException, setUser } from "@sentry/node";
import { eq, inArray, or } from "drizzle-orm";
import crypto from "node:crypto";
import { parse } from "valibot";
import { hexToBytes, isAddress, zeroAddress } from "viem";

import deriveAddress from "@exactly/common/deriveAddress";
import { exaAccountFactoryAddress, factories } from "@exactly/common/generated/chain";
import { Address } from "@exactly/common/validation";

import decodePublicKey from "./decodePublicKey";
import { session, SESSION_TTL, signals } from "./sardine";
import { tenant } from "./segment";
import { credentials } from "../database/schema";

import type { signIn as createSignIn } from "./auth";
import type { IPAddress } from "./clientIP";
import type { passkey } from "./sardine";
import type createSardine from "./sardine";
import type createSegment from "./segment";
import type * as schema from "../database/schema";
import type createSubscribe from "../workers/subscribe/queue";
import type { WebAuthnCredential } from "@simplewebauthn/server";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Context } from "hono";
import type { Redis } from "ioredis";

export default function createCredential({
  database,
  redis,
  sardine,
  segment,
  signIn,
  subscribe,
}: {
  database: NodePgDatabase<typeof schema>;
  redis: Redis;
  sardine: ReturnType<typeof createSardine>;
  segment: ReturnType<typeof createSegment>;
  signIn: ReturnType<typeof createSignIn>;
  subscribe: ReturnType<typeof createSubscribe>;
}) {
  return async function credential<C extends string>(
    c: Context,
    credentialId: C,
    options?: {
      factory?: Address;
      ip?: IPAddress;
      salt?: Address;
      source?: string;
      tags?: ReturnType<typeof passkey>;
      webauthn?: WebAuthnCredential;
    },
  ) {
    const factory = options?.factory ?? exaAccountFactoryAddress;
    const publicKey =
      options?.webauthn?.publicKey ?? (isAddress(credentialId) ? new Uint8Array(hexToBytes(credentialId)) : undefined);
    if (!publicKey) throw new Error("bad credential");
    const { x, y } = decodePublicKey(publicKey);
    const salt = parse(Address, options?.salt ?? zeroAddress);
    const account = deriveAddress(factory, { x, y, salt });
    const owned = isAddress(credentialId)
      ? await database.query.credentials.findMany({
          columns: { id: true, salt: true },
          where: or(
            eq(credentials.id, credentialId),
            inArray(
              credentials.account,
              [...factories.versions, ...factories.legacy].map((f) => deriveAddress(f, { x, y, salt })),
            ),
          ),
        })
      : [];
    const id = owned.find((row) => row.salt === salt)?.id ?? (owned.length > 0 ? account : credentialId);

    setUser({ id: account });
    await database.insert(credentials).values([
      {
        account,
        id,
        publicKey,
        factory,
        salt,
        transports: options?.webauthn?.transports,
        source: options?.source,
      },
    ]);
    const expires = await signIn(c, id).catch(async (error: unknown) => {
      await database
        .delete(credentials)
        .where(eq(credentials.id, id))
        .catch((error_: unknown) => captureException(error_, { level: "error" }));
      throw error;
    });

    const device = signals(c, options?.ip);
    const sessionKey = crypto.randomUUID();
    sardine
      .customer({
        flow: { name: "signup", type: "signup" },
        sessionKey,
        checkpoints: ["customer"],
        customer: {
          id,
          tags: [
            { name: "source", value: options?.source ?? "EXA", type: "string" },
            { name: "auth_method", value: isAddress(credentialId) ? "siwe" : "webauthn", type: "string" },
            ...(options?.tags ?? []),
          ],
        },
        ...(device && { device }),
      })
      .catch((error: unknown) => captureException(error, { level: "error" }));
    redis
      .set(session(id), sessionKey, "EX", SESSION_TTL)
      .catch((error: unknown) => captureException(error, { level: "error" }));

    await subscribe.enqueue(account).catch(() => undefined);

    segment.identify(account, salt);
    segment.track({
      userId: account,
      event: "AccountCreated",
      properties: { source: options?.source ?? null, tenant: tenant(salt) },
    });
    return { id, credentialId, factory: parse(Address, factory), x, y, salt, auth: expires.getTime() };
  };
}
