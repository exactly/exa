import { captureException, setUser } from "@sentry/node";
import { eq, inArray, or } from "drizzle-orm";
import { setSignedCookie } from "hono/cookie";
import { parse } from "valibot";
import { hexToBytes, isAddress, zeroAddress } from "viem";

import AUTH_EXPIRY from "@exactly/common/AUTH_EXPIRY";
import deriveAddress from "@exactly/common/deriveAddress";
import domain from "@exactly/common/domain";
import { exaAccountFactoryAddress, factories } from "@exactly/common/generated/chain";
import { business } from "@exactly/common/tenants";
import { Address } from "@exactly/common/validation";

import decodePublicKey from "./decodePublicKey";
import { credentials } from "../database/schema";

import type { IpAddress } from "./sardine";
import type createSardine from "./sardine";
import type createSegment from "./segment";
import type * as schema from "../database/schema";
import type createSubscribe from "../workers/subscribe/queue";
import type { WebAuthnCredential } from "@simplewebauthn/server";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Context } from "hono";

export default function createCredential({
  authSecret,
  database,
  sardine,
  segment,
  subscribe,
}: {
  authSecret: string;
  database: NodePgDatabase<typeof schema>;
  sardine: ReturnType<typeof createSardine>;
  segment: ReturnType<typeof createSegment>;
  subscribe: ReturnType<typeof createSubscribe>;
}) {
  return async function credential<C extends string>(
    c: Context,
    credentialId: C,
    options?: { factory?: Address; ip?: IpAddress; salt?: Address; source?: string; webauthn?: WebAuthnCredential },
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
    const expires = new Date(Date.now() + AUTH_EXPIRY);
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

    const userAgent = c.req.header("user-agent");
    const language = c.req.header("accept-language");
    const device =
      options?.ip || userAgent || language
        ? {
            ...(options?.ip && { ip: options.ip }),
            ...(userAgent && { userAgent }),
            ...(language && { language }),
          }
        : undefined;
    await Promise.all([
      setSignedCookie(c, "credential_id", `${id}.${expires.getTime()}`, authSecret, {
        expires,
        httpOnly: true,
        ...(domain === "localhost"
          ? { sameSite: "lax", secure: false }
          : { sameSite: "none", secure: true, partitioned: true }),
      }),
      sardine
        .customer({
          flow: { name: "signup", type: "signup" },
          checkpoints: ["customer"],
          customer: {
            id,
            tags: [
              { name: "source", value: options?.source ?? "EXA", type: "string" },
              { name: "auth_method", value: isAddress(credentialId) ? "siwe" : "webauthn", type: "string" },
            ],
          },
          ...(device && { device }),
        })
        .catch((error: unknown) => captureException(error, { level: "error" })),
    ]);

    await subscribe.enqueue(account).catch(() => undefined);

    segment.identify({ userId: account, traits: { business: salt === business } });
    return { id, credentialId, factory: parse(Address, factory), x, y, salt, auth: expires.getTime() };
  };
}
