import { captureException, getActiveSpan, setContext } from "@sentry/node";
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  type AuthenticatorTransportFuture,
  type VerifiedRegistrationResponse,
  type WebAuthnCredential,
} from "@simplewebauthn/server";
import { cose, decodeAttestationObject, isoCBOR } from "@simplewebauthn/server/helpers";
import { DrizzleQueryError } from "drizzle-orm";
import { Hono } from "hono";
import { setCookie } from "hono/cookie";
import { describeRoute, resolver } from "hono-openapi";
import { createPublicKey, randomBytes } from "node:crypto";
import {
  any,
  array,
  boolean,
  description,
  fallback,
  literal,
  nullish,
  number,
  object,
  optional,
  picklist,
  pipe,
  record,
  string,
  title,
  unknown,
  variant,
  type InferOutput,
} from "valibot";
import { isAddress } from "viem";
import { createSiweMessage, parseSiweMessage, validateSiweMessage } from "viem/siwe";

import AUTH_EXPIRY from "@exactly/common/AUTH_EXPIRY";
import deriveAddress from "@exactly/common/deriveAddress";
import domain from "@exactly/common/domain";
import chain, { factories } from "@exactly/common/generated/chain";
import rpId from "@exactly/common/rpId";
import tenants from "@exactly/common/tenants";
import { Address, Base64URL, Hex } from "@exactly/common/validation";

import { Authentication, WalletChain } from "./authentication";
import androidOrigins from "../../utils/android/origins";
import { origin, origins } from "../../utils/appOrigin";
import ClientFid from "../../utils/ClientFid";
import clientIP from "../../utils/clientIP";
import decodePublicKey from "../../utils/decodePublicKey";
import publicClient from "../../utils/publicClient";
import { passkey } from "../../utils/sardine";
import vValidator from "../../utils/validator";
import validatorHook from "../../utils/validatorHook";

import type createCredentialFactory from "../../utils/createCredential";
import type createIntercom from "../../utils/intercom";
import type createWalletExtension from "../../utils/walletExtension";
import type { Redis } from "ioredis";

const Cookie = optional(
  object({ session_id: optional(pipe(Base64URL, title("Session identifier"), description("HTTP-only cookie."))) }),
  {},
);

const RegistrationOptions = variant("method", [
  pipe(
    object({
      method: pipe(literal("siwe"), title("Method"), description("Sign-in with Ethereum.")),
      address: pipe(Address, title("Address"), description("Address to sign in with.")),
      message: pipe(string(), title("Message"), description("Message to sign.")),
    }),
    title("Sign-in with Ethereum"),
  ),
  pipe(
    object({
      method: pipe(literal("webauthn"), title("Method"), description("WebAuthn.")),
      rp: pipe(
        object({
          name: pipe(string(), title("Service name"), description("Name of the service being registered with.")),
          id: pipe(
            optional(string()),
            title("Service domain"),
            description("Domain of the service being registered with."),
          ),
        }),
        title("Service"),
        description("Service the credential is being created for."),
      ),
      user: pipe(
        object({
          id: pipe(string(), title("User identifier"), description("Unique identifier in the service.")),
          name: pipe(string(), title("Username"), description("Username in the service.")),
          displayName: pipe(string(), title("Display name"), description("Name to be shown to the user.")),
        }),
        title("User"),
        description("Account information."),
      ),
      challenge: pipe(string(), title("Cryptographic challenge"), description("Random bytes to be signed.")),
      pubKeyCredParams: array(
        object({
          type: pipe(literal("public-key"), title("Credential type"), description("Always `public-key` for WebAuthn.")),
          alg: pipe(
            literal(cose.COSEALG.ES256),
            title("Cryptographic algorithm"),
            description("Should be `ES256` (-7) for Ethereum-compatible cryptography."),
          ),
        }),
      ),
      timeout: optional(pipe(number(), title("Time limit"), description("Maximum time to complete registration."))),
      excludeCredentials: optional(
        array(
          object({
            id: pipe(string(), title("Credential identifier"), description("Identifier of an existing credential.")),
            type: pipe(
              literal("public-key"),
              title("Credential type"),
              description("Always `public-key` for WebAuthn."),
            ),
            transports: optional(
              pipe(array(string()), title("Transport methods"), description("How the credential can be used.")),
            ),
          }),
        ),
      ),
      authenticatorSelection: optional(
        object({
          authenticatorAttachment: optional(
            pipe(string(), title("Authenticator type"), description("Type of authenticator to use.")),
          ),
          residentKey: optional(
            pipe(string(), title("Resident key"), description("Whether to create a discoverable credential.")),
          ),
          userVerification: optional(
            pipe(string(), title("User verification"), description("Whether user presence must be verified.")),
          ),
          requireResidentKey: optional(
            pipe(
              boolean(),
              title("Require resident key"),
              description("Whether a discoverable credential is required."),
            ),
          ),
        }),
      ),
      hints: optional(pipe(array(string()), title("UI hints"), description("Type of authentication UI to show."))),
      attestation: optional(
        pipe(string(), title("Attestation"), description("How to handle authenticator attestation.")),
      ),
      attestationFormats: optional(
        pipe(array(string()), title("Attestation formats"), description("What attestation formats to accept.")),
      ),
      extensions: optional(
        pipe(record(string(), unknown()), title("Extensions"), description("Additional features to enable.")),
      ),
    }),
    title("WebAuthn"),
  ),
]);

export default function route({
  business,
  createCredential,
  intercom,
  redis,
  walletExtension,
}: {
  business: boolean;
  createCredential: ReturnType<typeof createCredentialFactory>;
  intercom: ReturnType<typeof createIntercom>;
  redis: Redis;
  walletExtension: ReturnType<typeof createWalletExtension>;
}) {
  return new Hono()
    .get(
      "/",
      describeRoute({
        summary: "Get registration options",
        description:
          "Initiates WebAuthn registration by generating credential creation options for a new user. Sets a session HTTP-only cookie.",
        responses: {
          200: {
            description:
              "WebAuthn registration options containing challenge, relying party info, and credential parameters for client-side credential creation",
            content: {
              "application/json": { schema: resolver(RegistrationOptions) },
            },
          },
          400: {
            description: "Bad request",
            content: {
              "application/json": {
                schema: resolver(
                  object({
                    code: picklist(["bad credential"]),
                  }),
                ),
              },
            },
          },
        },
        tags: ["Credential"],
      }),
      vValidator(
        "query",
        optional(
          object({
            credentialId: optional(
              pipe(
                Address,
                title("Ethereum address"),
                description("Address to register with, if using Sign-in with Ethereum."),
              ),
            ),
            chainId: optional(WalletChain),
          }),
        ),
        validatorHook({ code: "bad credential" }),
      ),
      async (c) => {
        const timeout = 5 * 60_000;
        const sessionId = randomBytes(32).toString("hex");
        const issuedAt = new Date();
        const expires = new Date(issuedAt.getTime() + timeout);
        setCookie(c, "session_id", sessionId, {
          path: "/",
          expires,
          httpOnly: true,
          sameSite: domain === "localhost" ? "lax" : "none",
          secure: domain !== "localhost",
        });
        c.header("X-Session-Id", sessionId);
        const query = c.req.valid("query");
        if (query?.credentialId) {
          const url = new URL(origin(c.req.raw));
          const message = createSiweMessage({
            resources: ["https://exactly.github.io/exa"],
            statement: "Sign-in to the Exa App",
            expirationTime: expires,
            address: query.credentialId,
            chainId: query.chainId ?? chain.id,
            nonce: sessionId,
            uri: url.origin,
            version: "1",
            issuedAt,
            domain: url.host,
            scheme: url.protocol.slice(0, -1),
          });
          await redis.set(`session:${sessionId}`, message, "PX", timeout);
          return c.json({ method: "siwe" as const, address: query.credentialId, message }, 200);
        }
        const userName = `${business && Object.hasOwn(tenants, origin(c.req.raw)) ? "Business " : ""}${new Date().toISOString().slice(0, 16)}`;
        const options = await generateRegistrationOptions({
          rpID: rpId,
          rpName: "exactly",
          userName,
          userDisplayName: userName,
          supportedAlgorithmIDs: [cose.COSEALG.ES256],
          authenticatorSelection: { residentKey: "required", userVerification: "required" },
          // TODO excludeCredentials?
          timeout,
        });
        await redis.set(`session:${sessionId}`, options.challenge, "PX", timeout);
        return c.json(
          {
            method: "webauthn" as const,
            ...options,
            extensions: options.extensions as Extract<
              InferOutput<typeof RegistrationOptions>,
              { method: "webauthn" }
            >["extensions"],
          } satisfies InferOutput<typeof RegistrationOptions>,
          200,
        );
      },
    )
    .post(
      "/",
      describeRoute({
        summary: "Register",
        description: "Registers a new WebAuthn credential for a user.",
        responses: {
          200: {
            description: "WebAuthn registration response containing credential identifier and factory address.",
            content: { "application/json": { schema: resolver(Authentication) } },
          },
          400: {
            description: "Bad request",
            content: {
              "application/json": {
                schema: resolver(
                  object({
                    code: picklist([
                      "bad session",
                      "bad headers",
                      "bad factory",
                      "bad registration",
                      "no registration",
                      "backup eligibility required",
                    ]),
                    aaguid: optional(string()),
                  }),
                ),
              },
            },
          },
          409: {
            description: "Conflict",
            content: { "application/json": { schema: resolver(object({ code: picklist(["already registered"]) })) } },
          },
          500: {
            description: "Internal server error",
            content: {
              "application/json": {
                schema: resolver(object({ code: picklist(["ouch"]) })),
              },
            },
          },
        },
        tags: ["Credential"],
      }),
      // http-only cookie
      vValidator("cookie", Cookie, validatorHook({ code: "bad session" })),
      vValidator(
        "header",
        optional(
          clientIP({
            "client-fid": optional(ClientFid),
            "client-platform": optional(literal("ios")),
            "x-session-id": optional(Base64URL),
          }),
        ),
        validatorHook({ code: "bad headers" }),
      ),
      vValidator(
        "query",
        optional(
          object({
            factory: optional(pipe(Address, title("Factory"), description("Account factory address."))),
          }),
        ),
        validatorHook({ code: "bad factory" }),
      ),
      vValidator(
        "json",
        variant("method", [
          pipe(
            object({
              method: pipe(literal("siwe"), title("Method"), description("Sign-in with Ethereum.")),
              id: pipe(Address, title("Address"), description("Address to sign in with.")),
              signature: pipe(
                Hex,
                title("Signature"),
                description("Signature of the cryptographic challenge message."),
              ),
            }),
            title("Sign-in with Ethereum"),
          ),
          pipe(
            object({
              method: pipe(optional(literal("webauthn")), title("Method"), description("WebAuthn.")),
              id: pipe(
                Base64URL,
                title("Credential identifier"),
                description("Unique identifier for the authenticator."),
              ),
              rawId: pipe(Base64URL, title("Raw identifier"), description("Raw bytes of the credential identifier.")),
              response: object({
                clientDataJSON: pipe(
                  Base64URL,
                  title("Client data"),
                  description("Registration data from the client."),
                ),
                attestationObject: pipe(
                  Base64URL,
                  title("Attestation data"),
                  description("Data from the authenticator."),
                ),
                transports: nullish(
                  array(pipe(string(), title("Transport methods"), description("How the authenticator can be used."))),
                ),
              }),
              authenticatorAttachment: pipe(
                fallback(optional(picklist(["platform", "cross-platform"])), () => undefined),
                title("Authenticator attachment"),
                description("Whether the authenticator is built into the device or roams from another one."),
              ),
              clientExtensionResults: pipe(
                any(),
                title("Extension results"),
                description("Results of optional features enabled during registration."),
              ),
              type: pipe(
                literal("public-key"),
                title("Credential type"),
                description("Always `public-key` for WebAuthn."),
              ),
            }),
            title("WebAuthn"),
          ),
        ]),
        validatorHook({ code: "bad registration" }),
      ),
      async (c) => {
        const attestation = c.req.valid("json");
        const factory = c.req.valid("query")?.factory ?? undefined;
        const headers = c.req.valid("header");
        setContext("auth", attestation);
        const sessionId = headers?.["x-session-id"] ?? c.req.valid("cookie").session_id;
        if (!sessionId) return c.json({ code: "bad session" }, 400);
        if (factory && !factories.versions.includes(factory)) return c.json({ code: "bad factory" }, 400);
        const challenge = await redis.getdel(`session:${sessionId}`);
        if (!challenge) return c.json({ code: "no registration" }, 400);

        let webauthn: undefined | WebAuthnCredential;
        let tags: ReturnType<typeof passkey> = [];
        try {
          switch (attestation.method) {
            case "siwe": {
              const message = parseSiweMessage(challenge);
              const url = new URL(origin(c.req.raw));
              if (
                !validateSiweMessage({
                  message,
                  address: attestation.id,
                  nonce: sessionId,
                  domain: url.host,
                  scheme: url.protocol.slice(0, -1),
                }) ||
                !(await publicClient.verifySiweMessage({
                  message: challenge,
                  address: attestation.id,
                  signature: attestation.signature,
                }))
              ) {
                return c.json({ code: "bad registration" }, 400);
              }
              break;
            }
            default: {
              let verification: VerifiedRegistrationResponse;
              try {
                verification = await verifyRegistrationResponse({
                  response: {
                    ...attestation,
                    response: {
                      ...attestation.response,
                      attestationObject: Buffer.from(
                        isoCBOR.encode(
                          new Map<string, Map<string, never> | string | Uint8Array>([
                            ["fmt", "none"],
                            ["attStmt", new Map<string, never>()],
                            [
                              "authData",
                              decodeAttestationObject(
                                Buffer.from(attestation.response.attestationObject, "base64url"),
                              ).get("authData"),
                            ],
                          ]),
                        ),
                      ).toString("base64url"),
                      transports:
                        (attestation.response.transports as AuthenticatorTransportFuture[] | undefined) ?? undefined,
                    },
                  },
                  expectedRPID: rpId,
                  expectedOrigin: [...origins, ...androidOrigins],
                  expectedChallenge: challenge,
                  supportedAlgorithmIDs: [cose.COSEALG.ES256],
                });
              } catch (error) {
                captureException(error, { level: "warning", fingerprint: ["bad-registration"] });
                return c.json({ code: "bad registration" }, 400);
              }
              const { verified, registrationInfo } = verification;
              if (!verified) return c.json({ code: "bad registration" }, 400);
              const { aaguid, credential, credentialDeviceType } = registrationInfo;
              getActiveSpan()?.setAttributes({
                "webauthn.aaguid": aaguid,
                "webauthn.device_type": credentialDeviceType,
              });
              if (
                credential.id !== attestation.id ||
                isAddress(attestation.id, { strict: false }) ||
                !onCurve(credential.publicKey)
              ) {
                return c.json({ code: "bad registration" }, 400);
              }
              if (credentialDeviceType !== "multiDevice") {
                return c.json({ code: "backup eligibility required", aaguid }, 400);
              }
              webauthn = credential;
              tags = passkey({
                ...registrationInfo,
                attachment: attestation.authenticatorAttachment,
                platform: headers?.["client-platform"],
                transports: credential.transports,
              });
            }
          }
        } catch (error) {
          captureException(error, { level: "error", tags: { unhandled: true } });
          return c.json({ code: "ouch" }, 500);
        }

        const allowedOrigin = origin(c.req.raw);
        try {
          const { id, ...result } = await createCredential(c, attestation.id, {
            factory,
            webauthn,
            source: headers?.["client-fid"],
            ip: headers?.ip,
            tags,
            ...(business && Object.hasOwn(tenants, allowedOrigin) && { salt: tenants[allowedOrigin] }),
          });
          const account = deriveAddress(result.factory, { x: result.x, y: result.y, salt: result.salt });
          const intercomToken = await intercom(account, new Date(Date.now() + AUTH_EXPIRY), result.salt);
          return c.json(
            {
              ...result,
              ...(webauthn && { rpId }),
              intercomToken,
              ...(headers?.["client-platform"] === "ios" ? await walletExtension.create(id) : {}),
            } satisfies InferOutput<typeof Authentication>,
            200,
          );
        } catch (error) {
          if (
            error instanceof DrizzleQueryError &&
            error.cause &&
            "code" in error.cause &&
            error.cause.code === "23505"
          ) {
            return c.json({ code: "already registered" }, 409);
          }
          captureException(error, { level: "error", tags: { unhandled: true } });
          return c.json({ code: "ouch" }, 500);
        }
      },
    );
}

function onCurve(publicKey: Uint8Array<ArrayBuffer>) {
  try {
    const { x, y } = decodePublicKey(publicKey, (bytes) => bytes);
    if (x.length !== 32 || y.length !== 32) return false;
    createPublicKey({
      key: {
        kty: "EC",
        crv: "P-256",
        x: Buffer.from(x).toString("base64url"),
        y: Buffer.from(y).toString("base64url"),
      },
      format: "jwk",
    });
    return true;
  } catch {
    return false;
  }
}
