import { captureException, setContext, setUser } from "@sentry/node";
import {
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  type AuthenticatorTransportFuture,
  type VerifiedAuthenticationResponse,
} from "@simplewebauthn/server";
import { and, DrizzleQueryError, eq, inArray, or } from "drizzle-orm";
import { Hono } from "hono";
import { deleteCookie, setCookie, setSignedCookie } from "hono/cookie";
import { describeRoute, resolver } from "hono-openapi";
import { randomBytes, randomUUID } from "node:crypto";
import {
  any,
  array,
  description,
  digits,
  fallback,
  literal,
  maxLength,
  metadata,
  minValue,
  nullable,
  number,
  object,
  optional,
  parse,
  picklist,
  pipe,
  record,
  safeInteger,
  string,
  title,
  transform,
  union,
  unknown,
  variant,
  type InferOutput,
} from "valibot";
import { hexToBytes, isAddress, zeroAddress } from "viem";
import { createSiweMessage, parseSiweMessage, validateSiweMessage } from "viem/siwe";

import AUTH_EXPIRY from "@exactly/common/AUTH_EXPIRY";
import deriveAddress from "@exactly/common/deriveAddress";
import domain from "@exactly/common/domain";
import chain, { factories } from "@exactly/common/generated/chain";
import rpId, { accepted } from "@exactly/common/rpId";
import tenants from "@exactly/common/tenants";
import { Address, Base64URL, Credential, Hex } from "@exactly/common/validation";

import { credentials } from "../../database/schema";
import androidOrigins from "../../utils/android/origins";
import { origin, origins } from "../../utils/appOrigin";
import clientIP from "../../utils/clientIP";
import { cookie } from "../../utils/createCredential";
import decodePublicKey from "../../utils/decodePublicKey";
import publicClient from "../../utils/publicClient";
import { passkey, session, SESSION_TTL, signals } from "../../utils/sardine";
import vValidator from "../../utils/validator";
import validatorHook from "../../utils/validatorHook";

import type * as schema from "../../database/schema";
import type createCredentialFactory from "../../utils/createCredential";
import type createIntercom from "../../utils/intercom";
import type createSardine from "../../utils/sardine";
import type createSegment from "../../utils/segment";
import type createWalletExtension from "../../utils/walletExtension";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";

const Cookie = optional(
  object({ session_id: optional(pipe(Base64URL, title("Session identifier"), description("HTTP-only cookie."))) }),
  {},
);

export const WalletChain = pipe(
  string(),
  digits(),
  transform(Number),
  safeInteger(),
  minValue(1),
  title("Wallet chain identifier"),
  description("Chain written into the Sign-in with Ethereum message. Defaults to the server chain."),
);

const AuthenticationOptions = variant("method", [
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
      challenge: pipe(string(), title("Cryptographic challenge"), description("Random bytes to be signed.")),
      timeout: pipe(optional(number()), title("Time limit"), description("Maximum time to complete authentication.")),
      rpId: pipe(optional(string()), title("Service domain"), description("Domain being authenticated with.")),
      allowCredentials: pipe(
        optional(
          array(
            object({
              id: pipe(
                Base64URL,
                title("Credential identifier"),
                description("Unique identifier for the authenticator."),
              ),
              type: pipe(
                literal("public-key"),
                title("Credential type"),
                description("Always `public-key` for WebAuthn."),
              ),
              transports: pipe(
                optional(array(string())),
                title("Transport methods"),
                description("How the authenticator can be used."),
                metadata({ examples: ["usb", "nfc", "ble", "hybrid", "cable", "smart-card", "internal"] }),
              ),
            }),
          ),
        ),
        title("Valid authenticators"),
        description("List of authenticators that can be used for authentication."),
      ),
      userVerification: pipe(
        optional(picklist(["discouraged", "preferred", "required"])),
        title("User verification"),
        description("Whether user presence must be verified."),
      ),
      extensions: pipe(
        optional(record(string(), unknown())),
        title("Extensions"),
        description("Additional features to enable."),
      ),
    }),
    title("WebAuthn"),
  ),
]);

export const Authentication = object({
  ...Credential.entries,
  auth: pipe(number(), title("Session expiry"), description("When the authenticated session will expire.")),
  intercomToken: pipe(nullable(string()), description("Intercom Identity Verification Token")),
  walletExtension: optional(
    object({
      token: pipe(string(), description("Apple Wallet Extension bearer token.")),
      expire: pipe(number(), description("Apple Wallet Extension bearer token expiry.")),
    }),
  ),
});

export const LegacyAuthentication = object({
  ...Authentication.entries,
  expires: pipe(
    number(),
    title("Session expiry (legacy)"),
    description("This field is deprecated in favor of `auth` and will be removed in the next major version."),
  ),
});

const LogoutResponse = object({ code: literal("ok") });

export default function route({
  authSecret,
  business,
  createCredential,
  database,
  intercom,
  redis,
  sardine,
  segment,
  walletExtension,
}: {
  authSecret: string;
  business: boolean;
  createCredential: ReturnType<typeof createCredentialFactory>;
  database: NodePgDatabase<typeof schema>;
  intercom: ReturnType<typeof createIntercom>;
  redis: Redis;
  sardine: ReturnType<typeof createSardine>;
  segment: ReturnType<typeof createSegment>;
  walletExtension: ReturnType<typeof createWalletExtension>;
}) {
  return new Hono()
    .get(
      "/",
      describeRoute({
        summary: "Get authentication options",
        description: `
Initiates WebAuthn authentication by generating authentication options for a user. Sets a session HTTP-only cookie. This endpoint provides the necessary challenge, relying party info, and credential parameters required for client-side WebAuthn authentication.

**SIWE Flow**

When called with an Ethereum address as \`credentialId\`, this endpoint creates a SIWE challenge message that proves ownership of the address. The server generates a cryptographic nonce, sets it as a short-lived HTTP-only \`session_id\` cookie, and returns a formatted SIWE message containing the challenge, domain, and expiration time.
`,
        responses: {
          200: {
            description: "WebAuthn authentication options",
            content: {
              "application/json": { schema: resolver(AuthenticationOptions) },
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
        object({
          credentialId: optional(
            union([
              pipe(
                Address,
                title("Ethereum address"),
                description("Address to sign in with. Required for Sign-in with Ethereum."),
              ),
              pipe(
                Base64URL,
                title("Credential identifier"),
                description("Credential identifier to sign in with. Optional for WebAuthn."),
              ),
            ]),
          ),
          chainId: optional(WalletChain),
        }),
        validatorHook({ code: "bad credential" }),
      ),
      async (c) => {
        const timeout = 10 * 60_000;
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
        const { credentialId, chainId } = c.req.valid("query");
        if (credentialId && (isAddress as (address: string) => address is Address)(credentialId)) {
          const url = new URL(origin(c.req.raw));
          const message = createSiweMessage({
            resources: ["https://exactly.github.io/exa"],
            statement: "Sign-in to the Exa App",
            expirationTime: expires,
            address: credentialId,
            chainId: chainId ?? chain.id,
            nonce: sessionId,
            uri: url.origin,
            version: "1",
            issuedAt,
            domain: url.host,
            scheme: url.protocol.slice(0, -1),
          });
          await redis.set(`session:${sessionId}`, message, "PX", timeout);
          return c.json(
            { method: "siwe" as const, address: credentialId, message } satisfies InferOutput<
              typeof AuthenticationOptions
            >,
            200,
          );
        }
        const options = await generateAuthenticationOptions({
          rpID: rpId,
          allowCredentials: credentialId ? [{ id: credentialId }] : undefined,
          timeout,
          userVerification: "required",
        });
        await redis.set(`session:${sessionId}`, options.challenge, "PX", timeout);
        return c.json(
          {
            method: "webauthn" as const,
            ...options,
            extensions: options.extensions as Extract<
              InferOutput<typeof AuthenticationOptions>,
              { method: "webauthn" }
            >["extensions"],
          } satisfies InferOutput<typeof AuthenticationOptions>,
          200,
        );
      },
    )
    .post(
      "/",
      describeRoute({
        summary: "Authenticate",
        description: `
Authenticates a user using a WebAuthn credential. This endpoint verifies the authentication response from the client and sets a signed cookie for the authenticated session.

**SIWE Authentication**

Submit the signed SIWE message to prove ownership of an Ethereum address. The server validates the signature against the original challenge message, verifies the domain and nonce match the session, and checks the message hasn't expired. On successful verification, a signed HTTP-only \`credential_id\` cookie is set for authenticated API access.

`,
        responses: {
          200: {
            description: "Authentication response with session expiry",
            content: { "application/json": { schema: resolver(LegacyAuthentication) } },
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
                      "bad authentication",
                      "no authentication",
                      "no credential",
                      "other tenant",
                    ]),
                  }),
                ),
              },
            },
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
            "client-fid": optional(pipe(string(), maxLength(36))),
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
              method: pipe(optional(literal("webauthn"), "webauthn"), title("Method"), description("WebAuthn.")),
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
                  description("Authentication data from the client."),
                ),
                authenticatorData: pipe(
                  Base64URL,
                  title("Authenticator data"),
                  description("Data from the authenticator."),
                ),
                signature: pipe(
                  Base64URL,
                  title("Signature"),
                  description("Cryptographic signature of the challenge."),
                ),
                userHandle: optional(
                  pipe(Base64URL, title("User handle"), description("Optional identifier for the user.")),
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
                description("Results of optional features enabled during authentication."),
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
        validatorHook({ code: "bad authentication" }),
      ),
      async (c) => {
        const assertion = c.req.valid("json");
        const headers = c.req.valid("header");
        const factory = c.req.valid("query")?.factory ?? undefined;
        setContext("auth", assertion);
        const sessionId = headers?.["x-session-id"] ?? c.req.valid("cookie").session_id;
        if (!sessionId) return c.json({ code: "bad session" }, 400);
        const allowedOrigin = origin(c.req.raw);
        const salt = parse(
          Address,
          business && Object.hasOwn(tenants, allowedOrigin) ? tenants[allowedOrigin] : zeroAddress,
        );
        const publicKey = assertion.method === "siwe" ? new Uint8Array(hexToBytes(assertion.id)) : undefined;
        const owner = publicKey && decodePublicKey(publicKey);
        const where = and(
          eq(credentials.salt, salt),
          publicKey && owner
            ? and(
                eq(credentials.publicKey, publicKey),
                or(
                  eq(credentials.id, assertion.id),
                  inArray(
                    credentials.account,
                    [...factories.versions, ...factories.legacy].map((f) => deriveAddress(f, { ...owner, salt })),
                  ),
                ),
              )
            : eq(credentials.id, assertion.id),
        );
        const columns = {
          id: true,
          publicKey: true,
          account: true,
          factory: true,
          salt: true,
          transports: true,
        } as const;
        const [found, challenge] = await Promise.all([
          database.query.credentials.findFirst({ columns, where }),
          redis.getdel(`session:${sessionId}`),
        ]);
        if (!challenge) return c.json({ code: "no authentication" }, 400);
        if (assertion.method !== "siwe" && isAddress(assertion.id, { strict: false })) {
          return c.json({ code: "no credential" }, 400);
        }
        let credential = found;
        if (!credential) {
          if (assertion.method !== "siwe") {
            return (await database.query.credentials.findFirst({
              columns: { id: true },
              where: eq(credentials.id, assertion.id),
            }))
              ? c.json({ code: "other tenant" }, 400)
              : c.json({ code: "no credential" }, 400);
          }
          try {
            const message = parseSiweMessage(challenge);
            const url = new URL(origin(c.req.raw));
            if (
              !validateSiweMessage({
                message,
                address: assertion.id,
                nonce: sessionId,
                domain: url.host,
                scheme: url.protocol.slice(0, -1),
              }) ||
              !(await publicClient.verifySiweMessage({
                message: challenge,
                address: assertion.id,
                signature: assertion.signature,
              }))
            ) {
              return c.json({ code: "bad authentication" }, 400);
            }
            if (factory && !factories.versions.includes(factory)) return c.json({ code: "bad factory" }, 400);
            const create = () =>
              createCredential(c, assertion.id, {
                factory,
                source: headers?.["client-fid"],
                ip: headers?.ip,
                salt,
              });
            const { id, ...result } = await create().catch((error: unknown) => {
              if (conflict(error)) return create();
              throw error;
            });
            const account = deriveAddress(result.factory, { x: result.x, y: result.y, salt: result.salt });
            const intercomToken = await intercom(account, result.auth, result.salt);
            return c.json(
              {
                ...result,
                expires: result.auth,
                intercomToken,
                ...(headers?.["client-platform"] === "ios" ? await walletExtension.create(id) : {}),
              } satisfies InferOutput<typeof LegacyAuthentication>,
              200,
            );
          } catch (error) {
            if (conflict(error)) {
              credential = await database.query.credentials.findFirst({ columns, where });
            } else {
              captureException(error, { level: "error", tags: { unhandled: true } });
              return c.json({ code: "ouch" }, 500);
            }
          }
          if (!credential) return c.json({ code: "no credential" }, 400);
        }
        if (factory && factory !== parse(Address, credential.factory)) return c.json({ code: "bad factory" }, 400);
        setUser({ id: parse(Address, credential.account) });

        let rp: string | undefined;
        let tags: ReturnType<typeof passkey> = [];
        try {
          switch (assertion.method) {
            case "siwe": {
              const message = parseSiweMessage(challenge);
              const url = new URL(origin(c.req.raw));
              if (
                !validateSiweMessage({
                  message,
                  address: assertion.id,
                  nonce: sessionId,
                  domain: url.host,
                  scheme: url.protocol.slice(0, -1),
                }) ||
                !(await publicClient.verifySiweMessage({
                  message: challenge,
                  address: assertion.id,
                  signature: assertion.signature,
                }))
              ) {
                return c.json({ code: "bad authentication" }, 400);
              }
              break;
            }
            default: {
              let verification: VerifiedAuthenticationResponse;
              try {
                verification = await verifyAuthenticationResponse({
                  response: assertion,
                  expectedRPID: accepted,
                  expectedOrigin: [...origins, ...androidOrigins],
                  expectedChallenge: challenge,
                  credential: {
                    id: assertion.id,
                    publicKey: credential.publicKey,
                    transports: (credential.transports as AuthenticatorTransportFuture[] | undefined) ?? undefined,
                    counter: 0,
                  },
                });
              } catch (error) {
                captureException(error, { level: "warning", fingerprint: ["bad-authentication"] });
                return c.json({ code: "bad authentication" }, 400);
              }
              const { verified, authenticationInfo } = verification;
              if (!verified || authenticationInfo.credentialID !== assertion.id) {
                return c.json({ code: "bad authentication" }, 400);
              }
              rp = authenticationInfo.rpID;
              tags = passkey({
                ...authenticationInfo,
                attachment: assertion.authenticatorAttachment,
                transports: credential.transports ?? undefined,
                platform: headers?.["client-platform"],
              });
            }
          }
        } catch (error) {
          captureException(error, { level: "error", tags: { unhandled: true } });
          return c.json({ code: "ouch" }, 500);
        }

        const sessionKey = randomUUID();
        const device = signals(c, headers?.ip);
        Promise.all([
          redis.set(session(credential.id), sessionKey, "EX", SESSION_TTL),
          sardine.customer({
            flow: { name: "login", type: "login" },
            sessionKey,
            checkpoints: ["login"],
            customer: {
              id: credential.id,
              tags: [
                { name: "auth_method", value: assertion.method === "siwe" ? "siwe" : "webauthn", type: "string" },
                ...tags,
              ],
            },
            ...(device && { device }),
          }),
        ]).catch((error: unknown) => captureException(error, { level: "error" }));

        segment.identify(parse(Address, credential.account), parse(Address, credential.salt));
        const expires = new Date(Date.now() + AUTH_EXPIRY);
        const [intercomToken] = await Promise.all([
          intercom(parse(Address, credential.account), expires, parse(Address, credential.salt)),
          setSignedCookie(c, "credential_id", `${credential.id}.${expires.getTime()}`, authSecret, {
            expires,
            ...cookie,
          }),
        ]);

        return c.json(
          {
            credentialId: assertion.id,
            factory: parse(Address, credential.factory),
            ...decodePublicKey(credential.publicKey),
            salt: parse(Address, credential.salt),
            ...(rp && { rpId: rp }),
            auth: expires.getTime(),
            expires: expires.getTime(),
            intercomToken,
            ...(headers?.["client-platform"] === "ios" ? await walletExtension.create(credential.id) : {}),
          } satisfies InferOutput<typeof LegacyAuthentication>,
          200,
        );
      },
    )
    .delete(
      "/",
      describeRoute({
        summary: "Log out",
        description:
          "Ends the session on this client by removing its `credential_id` cookie. Succeeds without a session too.",
        responses: {
          200: {
            description: "Logged out",
            content: { "application/json": { schema: resolver(LogoutResponse) } },
          },
        },
        tags: ["Credential"],
      }),
      (c) => {
        deleteCookie(c, "credential_id", cookie);
        return c.json({ code: "ok" } satisfies InferOutput<typeof LogoutResponse>, 200);
      },
    );
}

function conflict(error: unknown) {
  return error instanceof DrizzleQueryError && !!error.cause && "code" in error.cause && error.cause.code === "23505";
}
