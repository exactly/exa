import { captureException, getActiveSpan, setContext } from "@sentry/node";
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  type AuthenticatorTransportFuture,
} from "@simplewebauthn/server";
import { cose } from "@simplewebauthn/server/helpers";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { resolver, validator as vValidator } from "hono-openapi/valibot";
import { randomUUID } from "node:crypto";
import { object, pipe, title, type InferOutput } from "valibot";
import { isAddress } from "viem";

import rpId from "@exactly/common/rpId";
import { Base64URL, Hash } from "@exactly/common/validation";

import { Attestation, onCurve } from "./registration";
import { credentials, passkeys } from "../../database/schema";
import androidOrigins from "../../utils/android/origins";
import { origins } from "../../utils/appOrigin";
import decodePublicKey from "../../utils/decodePublicKey";
import validatorHook from "../../utils/validatorHook";

import type * as schema from "../../database/schema";
import type { Auth } from "../../middleware/auth";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";

const Passkey = pipe(
  object({
    credentialId: pipe(Base64URL, title("Credential identifier of the new passkey")),
    x: pipe(Hash, title("Public key x coordinate")),
    y: pipe(Hash, title("Public key y coordinate")),
  }),
  title("New owner passkey"),
);

export default function route({
  auth,
  database,
  redis,
}: {
  auth: Auth;
  database: NodePgDatabase<typeof schema>;
  redis: Redis;
}) {
  return new Hono()
    .get(
      "/",
      describeRoute({
        summary: "Get owner registration options",
        description:
          "Initiates the registration of another passkey for the authenticated account. The new passkey signs only once the account adds it as an owner onchain.",
        tags: ["Credential"],
      }),
      auth,
      async (c) => {
        const timeout = 5 * 60_000;
        const userName = new Date().toISOString().slice(0, 16);
        const options = await generateRegistrationOptions({
          rpID: rpId,
          rpName: "exactly",
          userName,
          userDisplayName: userName,
          supportedAlgorithmIDs: [cose.COSEALG.ES256],
          authenticatorSelection: { residentKey: "required", userVerification: "required" },
          timeout,
        });
        await redis.set(`owner:${c.req.valid("cookie").credentialId}`, options.challenge, "PX", timeout);
        return c.json(options, 200);
      },
    )
    .post(
      "/",
      describeRoute({
        summary: "Register owner passkey",
        description:
          "Registers another passkey for the authenticated account. It signs in only while it is an owner of the account onchain.",
        responses: {
          200: {
            description: "Identifier and public key of the new passkey, to add as an owner onchain.",
            content: { "application/json": { schema: resolver(Passkey, { errorMode: "ignore" }) } },
          },
        },
        tags: ["Credential"],
        validateResponse: true,
      }),
      auth,
      vValidator("json", Attestation, validatorHook({ code: "bad registration" })),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");
        const attestation = c.req.valid("json");
        setContext("auth", attestation);
        const challenge = await redis.getdel(`owner:${credentialId}`);
        if (!challenge) return c.json({ code: "no registration" }, 400);
        try {
          const { verified, registrationInfo } = await verifyRegistrationResponse({
            response: {
              ...attestation,
              response: {
                ...attestation.response,
                transports:
                  (attestation.response.transports as AuthenticatorTransportFuture[] | undefined) ?? undefined,
              },
            },
            expectedRPID: rpId,
            expectedOrigin: [...origins, ...androidOrigins],
            expectedChallenge: challenge,
            supportedAlgorithmIDs: [cose.COSEALG.ES256],
          });
          if (!verified) return c.json({ code: "bad registration" }, 400);
          const { aaguid, credential, credentialDeviceType } = registrationInfo;
          getActiveSpan()?.setAttributes({ "webauthn.aaguid": aaguid, "webauthn.device_type": credentialDeviceType });
          if (
            credential.id !== attestation.id ||
            isAddress(attestation.id, { strict: false }) ||
            !onCurve(credential.publicKey)
          ) {
            return c.json({ code: "bad registration" }, 400);
          }
          if (credentialDeviceType !== "multiDevice") return c.json({ code: "backup eligibility required" }, 400);
          const inserted = await database.transaction(async (tx) => {
            if (
              await tx.query.credentials.findFirst({ columns: { id: true }, where: eq(credentials.id, credential.id) })
            ) {
              return false;
            }
            const rows = await tx
              .insert(passkeys)
              .values({
                id: randomUUID(),
                publicKey: Buffer.from(credential.publicKey).toString("base64"),
                userId: credentialId,
                credentialId: credential.id,
                counter: credential.counter,
                deviceType: credentialDeviceType,
                backedUp: registrationInfo.credentialBackedUp,
                transports: credential.transports?.join(","),
                aaguid,
              })
              .onConflictDoNothing()
              .returning({ id: passkeys.id });
            return rows.length > 0;
          });
          if (!inserted) return c.json({ code: "already registered" }, 409);
          return c.json(
            { credentialId: credential.id, ...decodePublicKey(credential.publicKey) } satisfies InferOutput<
              typeof Passkey
            >,
            200,
          );
        } catch (error) {
          captureException(error, { level: "error", tags: { unhandled: true } });
          return c.json({ code: "ouch" }, 500);
        }
      },
    );
}
