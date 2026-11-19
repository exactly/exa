import { captureException, setContext, setUser, withScope } from "@sentry/node";
import anyAscii from "any-ascii";
import { Mutex } from "async-mutex";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { describeRoute, resolver } from "hono-openapi";
import {
  any,
  array,
  check,
  integer,
  is,
  literal,
  looseObject,
  maxValue,
  metadata,
  minValue,
  nullable,
  number,
  object,
  optional,
  parse,
  picklist,
  pipe,
  safeParse,
  strictObject,
  string,
  transform,
  union,
  uuid,
  variant,
  type InferInput,
  type InferOutput,
} from "valibot";
import { bytesToHex, isAddressEqual } from "viem";
import { base, optimism } from "viem/chains";
import { createSiweMessage, parseSiweMessage, verifySiweMessage } from "viem/siwe";

import chain, { marketAbi, marketUSDCAddress } from "@exactly/common/generated/chain";
import MAX_INSTALLMENTS from "@exactly/common/MAX_INSTALLMENTS";
import {
  BASE_PRODUCT_ID,
  CLASSIC_PRODUCT_ID,
  PHYSICAL_SIGNATURE_PRODUCT_ID,
  PLATINUM_PRODUCT_ID,
  SIGNATURE_PRODUCT_ID,
} from "@exactly/common/panda";
import { business } from "@exactly/common/tenants";
import { Address, Base64URL, Hex } from "@exactly/common/validation";

import { cards, credentials } from "../database/schema";
import { origin } from "../utils/appOrigin";
import clientIP from "../utils/clientIP";
import exceptionType from "../utils/exceptionType";
import { cardName, lossless, normalizePostalCode } from "../utils/identity";
import issueCard from "../utils/issueCard";
import { home, partner, pickCard, Shipping } from "../utils/panda";
import publicClient from "../utils/publicClient";
import { session, signals } from "../utils/sardine";
import ServiceError from "../utils/ServiceError";
import { transliterateAddress } from "../utils/transliterate";
import vValidator from "../utils/validator";
import validatorHook from "../utils/validatorHook";
import { name as creditName } from "../workers/credit/job";

import type * as schema from "../database/schema";
import type { Auth } from "../middleware/auth";
import type createPanda from "../utils/panda";
import type createPax from "../utils/pax";
import type createPersona from "../utils/persona";
import type createSardine from "../utils/sardine";
import type createSegment from "../utils/segment";
import type createWalletExtension from "../utils/walletExtension";
import type createCredit from "../workers/credit/queue";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Context } from "hono";
import type { Redis } from "ioredis";

const CardResponse = object({
  cardId: pipe(string(), uuid(), metadata({ examples: ["123e4567-e89b-12d3-a456-426655440000"] })),
  displayName: pipe(string(), metadata({ examples: ["John Doe"] })),
  encryptedPan: optional(object({ data: string(), iv: string() })),
  encryptedCvc: optional(object({ data: string(), iv: string() })),
  expirationMonth: pipe(string(), metadata({ examples: ["12"] })),
  expirationYear: pipe(string(), metadata({ examples: ["2025"] })),
  lastFour: pipe(string(), metadata({ examples: ["1234"] })),
  mode: pipe(number(), metadata({ examples: [0] })),
  pin: optional(nullable(object({ data: string(), iv: string() }))),
  provider: pipe(literal("panda"), metadata({ examples: ["panda"] })),
  status: pipe(picklist(["ACTIVE", "FROZEN"]), metadata({ examples: ["ACTIVE", "FROZEN"] })),
  limit: object({
    amount: number(),
    frequency: picklist([
      "per24HourPeriod",
      "per7DayPeriod",
      "per30DayPeriod",
      "perYearPeriod",
      "allTime",
      "perAuthorization",
    ]),
  }),
  productId: pipe(
    picklist([
      BASE_PRODUCT_ID,
      CLASSIC_PRODUCT_ID,
      PHYSICAL_SIGNATURE_PRODUCT_ID,
      PLATINUM_PRODUCT_ID,
      SIGNATURE_PRODUCT_ID,
    ]),
    metadata({
      examples: [
        BASE_PRODUCT_ID,
        CLASSIC_PRODUCT_ID,
        PHYSICAL_SIGNATURE_PRODUCT_ID,
        PLATINUM_PRODUCT_ID,
        SIGNATURE_PRODUCT_ID,
      ],
    }),
  ),
  challenge: optional(pipe(string(), metadata({ examples: ["1a2b3c"] }))),
  provisioning: optional(
    object({
      id: pipe(string(), metadata({ examples: ["card_abc123"] })),
      secret: pipe(string(), metadata({ examples: ["otp_xyz"] })),
    }),
  ),
});

const CreatedCardResponse = object({
  lastFour: pipe(string(), metadata({ examples: ["1234"] })),
  cardId: pipe(string(), uuid(), metadata({ examples: ["123e4567-e89b-12d3-a456-426655440000"] })),
  status: pipe(picklist(["ACTIVE", "FROZEN"]), metadata({ examples: ["ACTIVE", "FROZEN"] })),
  productId: pipe(
    picklist([
      BASE_PRODUCT_ID,
      CLASSIC_PRODUCT_ID,
      PHYSICAL_SIGNATURE_PRODUCT_ID,
      PLATINUM_PRODUCT_ID,
      SIGNATURE_PRODUCT_ID,
    ]),
    metadata({
      examples: [
        BASE_PRODUCT_ID,
        CLASSIC_PRODUCT_ID,
        PHYSICAL_SIGNATURE_PRODUCT_ID,
        PLATINUM_PRODUCT_ID,
        SIGNATURE_PRODUCT_ID,
      ],
    }),
  ),
});

const CreateCard = optional(
  strictObject({
    shipping: optional(
      pipe(
        looseObject({
          displayName: optional(string()),
          line1: string(),
          line2: optional(string()),
          city: string(),
          region: string(),
          postalCode: string(),
          countryCode: string(),
          phoneNumber: string(),
        }),
        transform(({ displayName, line2, ...shipping }) => {
          const romanize = (text: string) =>
            transliterateAddress(text, shipping.countryCode)
              .normalize("NFD")
              .replaceAll(/\p{M}/gu, "")
              .replaceAll(/[^\u0020-\u007E°]/gu, (character) => anyAscii(character));
          return {
            ...shipping,
            ...(displayName !== undefined && { displayName: romanize(displayName).replaceAll("'", "") }),
            line1: romanize(shipping.line1),
            ...(line2?.trim() && { line2: romanize(line2) }),
            city: romanize(shipping.city),
            region: romanize(shipping.region),
            postalCode:
              shipping.countryCode === "US"
                ? normalizePostalCode(shipping.postalCode).replace(/^(\d{5})-(\d{4})$/, "$1$2")
                : normalizePostalCode(shipping.postalCode),
          };
        }),
        Shipping,
      ),
    ),
  }),
  {},
);

const UpdateCard = union([
  pipe(
    strictObject({
      cardId: optional(pipe(string(), uuid())),
      mode: pipe(number(), integer(), minValue(0), maxValue(MAX_INSTALLMENTS)),
    }),
    transform((patch) => ({ ...patch, type: "mode" as const })),
  ),
  pipe(
    strictObject({ cardId: optional(pipe(string(), uuid())), status: picklist(["ACTIVE", "DELETED", "FROZEN"]) }),
    transform((patch) => ({ ...patch, type: "status" as const })),
  ),
  pipe(
    strictObject({ cardId: optional(pipe(string(), uuid())), data: string(), iv: string(), sessionId: string() }),
    transform((patch) => ({ ...patch, type: "pin" as const })),
  ),
  pipe(
    variant("method", [
      object({
        cardId: optional(pipe(string(), uuid())),
        method: literal("siwe"),
        message: string(),
        signature: Hex,
      }),
      object({
        cardId: optional(pipe(string(), uuid())),
        method: literal("webauthn"),
        assertion: object({
          id: Base64URL,
          rawId: Base64URL,
          response: object({
            clientDataJSON: Base64URL,
            authenticatorData: Base64URL,
            signature: Base64URL,
            userHandle: optional(Base64URL),
          }),
          clientExtensionResults: any(),
          type: literal("public-key"),
        }),
      }),
    ]),
    transform((signature) => ({ ...signature, type: "signature" as const })),
  ),
]);

const UpdatedCardResponse = union([
  object({ data: string(), iv: string() }),
  object({ mode: pipe(number(), metadata({ examples: [0] })) }),
  object({
    status: pipe(picklist(["ACTIVE", "DELETED", "FROZEN"]), metadata({ examples: ["ACTIVE", "DELETED", "FROZEN"] })),
  }),
  object({ verification: literal("OK") }),
]);

const Scopes = picklist(["provisioning", "siwe", "webauthn"]);

export default function route({
  auth,
  credit,
  database,
  panda,
  pax,
  persona,
  redis,
  sardine,
  segment,
  walletExtension,
}: {
  auth: Auth;
  credit: ReturnType<typeof createCredit>;
  database: NodePgDatabase<typeof schema>;
  panda: ReturnType<typeof createPanda>;
  pax?: ReturnType<typeof createPax>;
  persona: ReturnType<typeof createPersona>;
  redis: Redis;
  sardine: ReturnType<typeof createSardine>;
  segment: ReturnType<typeof createSegment>;
  walletExtension: ReturnType<typeof createWalletExtension>;
}) {
  function report(
    c: Context,
    credentialId: string,
    flow: { name: string; type: "account_update" | "other" | "payment_method_link" },
    transaction?: Parameters<typeof sardine.customer>[0]["transaction"],
  ) {
    const headers = safeParse(clientIP({}), c.req.header());
    const device = signals(c, headers.success ? headers.output.ip : undefined);
    redis
      .get(session(credentialId))
      .catch((error: unknown) => {
        captureException(error, { level: "error" });
        return null;
      })
      .then((sessionKey) =>
        sardine.customer({
          flow,
          ...(sessionKey && { sessionKey }),
          customer: { id: credentialId, type: "customer" },
          ...(device && { device }),
          ...(transaction && { transaction }),
        }),
      )
      .catch((error: unknown) => captureException(error, { level: "error" }));
  }

  const mutexes = new Map<string, Mutex>();
  function createMutex(credentialId: string) {
    const mutex = new Mutex();
    mutexes.set(credentialId, mutex);
    return mutex;
  }
  return new Hono()
    .get(
      "/",
      describeRoute({
        summary: "Get card information",
        description: `
Retrieve the card profile, encrypted card data, and (optionally) a signature challenge for an authenticated user.

The \`sessionid\` header and the \`scope\` query parameter are independent and may be used together or separately:
- Provide \`sessionid\` to receive \`encryptedPan\`, \`encryptedCvc\`, and \`pin\`. Without it, only the card profile is returned.
- Provide \`scope=siwe\` or \`scope=webauthn\` to receive a \`challenge\` to be signed and submitted via \`PATCH /\`. \`siwe\` and \`webauthn\` are mutually exclusive within a single request.

Successful responses include push-provisioning credentials in the \`provisioning\` field only when the \`scope=provisioning\` query parameter is sent.

Provide the \`cardId\` query parameter to retrieve a specific card listed by \`GET /cards\`. Without it, the user's card is returned.

**Retrieving encrypted card details**
1. **Generate a session ID**: Encrypt a 32‑character hexadecimal secret (no spaces/dashes) with the provided public RSA key using RSA‑OAEP.
2. **Send the request**: Include the encrypted secret in the header \`sessionid\` when calling this endpoint.
3. **Decrypt the response**: Use the original secret to decrypt \`encryptedPan\`, \`encryptedCvc\`, and \`pin\` (each returned as \`{ data, iv }\`).

**Requesting a signature challenge**

Pass \`scope=siwe\` to receive a fully formed Sign-In with Ethereum message in \`challenge\`, or \`scope=webauthn\` to receive the plain authorization statement to be signed by a passkey. The signed result is submitted to \`PATCH /\` to bind the card to the user.

**Step 1: Generate a sessionid and secret**

\`\`\`typescript
import crypto from "node:crypto";

function session(): { sessionid: string; secret: string } {
  const secret = crypto.randomUUID().replaceAll("-", "");
  const secretKeyBase64 = Buffer.from(secret, "hex").toString("base64");
  const secretKeyBase64Buffer = Buffer.from(secretKeyBase64, "utf8");
  const secretKeyBase64BufferEncrypted = crypto.publicEncrypt(
    { key: pem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING },
    secretKeyBase64Buffer,
  );
  return {
    sessionid: secretKeyBase64BufferEncrypted.toString("base64"),
    secret,
  };
}
\`\`\`

The \`sessionid\` is required to make an API request.
The \`secret\` will be needed for decryption later.

**Step 2: Send the request**

Use the \`sessionid\` in the header when calling this endpoint.

**Step 3: Decrypt the response**

Use the \`secret\` from Step 1 to decrypt the data.

\`\`\`typescript
import crypto from "node:crypto";

function decrypt(base64Secret: string, base64Iv: string, secretKey: string): string {
  const secret = Buffer.from(base64Secret, "base64");
  const iv = Buffer.from(base64Iv, "base64");
  const decipher = crypto.createDecipheriv("aes-128-gcm", Buffer.from(secretKey, "hex"), iv);
  decipher.setAutoPadding(false);
  decipher.setAuthTag(secret.subarray(-16));
  return Buffer.concat([decipher.update(secret.subarray(0, -16)), decipher.final()]).toString("utf8");
}
\`\`\`

      `,
        tags: ["Card"],
        security: [{ credentialAuth: [] }],
        responses: {
          200: {
            description: "Card information",
            content: { "application/json": { schema: resolver(CardResponse) } },
          },
          400: {
            description: "Bad request",
            content: {
              "application/json": {
                schema: resolver(
                  object({
                    code: picklist(["bad request", "bad session id"]),
                  }),
                ),
              },
            },
          },
          403: {
            description: "Forbidden",
            content: {
              "application/json": {
                schema: resolver(
                  union([
                    object({ code: literal("no panda") }),
                    object({ code: literal("offboarded") }),
                    object({ code: literal("card not active") }),
                  ]),
                ),
              },
            },
          },
          404: {
            description: "Not found",
            content: {
              "application/json": {
                schema: resolver(object({ code: literal("no card") })),
              },
            },
          },
          500: {
            description: "Credential not found",
            content: { "application/json": { schema: resolver(object({ code: literal("no credential") })) } },
          },
        },
      }),
      vValidator(
        "header",
        object({ sessionid: optional(string()) }),
        validatorHook({ code: "bad session id", status: 400 }),
      ),
      vValidator(
        "query",
        optional(
          object({
            cardId: optional(pipe(string(), uuid())),
            scope: optional(
              union([
                Scopes,
                pipe(
                  array(Scopes),
                  check((scopes) => !(scopes.includes("siwe") && scopes.includes("webauthn")), "bad scope"),
                ),
              ]),
            ),
          }),
          {},
        ),
        validatorHook(),
      ),
      auth,
      async (c) => {
        const query = c.req.valid("query");
        function include(type: InferInput<typeof Scopes>) {
          return Array.isArray(query.scope) ? query.scope.includes(type) : query.scope === type;
        }
        const { credentialId } = c.req.valid("cookie");
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true, otherPandaId: true, pandaId: true, publicKey: true, source: true },
          with: {
            cards: {
              columns: { id: true, lastFour: true, status: true, mode: true, productId: true, tenant: true },
              where: and(
                inArray(cards.status, ["ACTIVE", "FROZEN"]),
                query.cardId ? eq(cards.id, query.cardId) : undefined,
                inArray(cards.tenant, panda.tenants()),
              ),
              orderBy: sql`${cards.productId} = ${PHYSICAL_SIGNATURE_PRODUCT_ID}`,
            },
          },
        });
        if (!credential) return c.json({ code: "no credential" }, 500);
        const account = parse(Address, credential.account);
        setUser({ id: account });
        const found = pickCard(credential, credential.cards);
        if (!found && !panda.applicant(credential)) return c.json({ code: "no panda" }, 403);
        const sessionid = c.req.valid("header").sessionid;
        if (found) {
          const { id, lastFour, status, mode, pandaId, productId } = found;
          const program = panda.program(found.tenant);
          if (status === "DELETED") throw new Error("card deleted");
          if (!is(CardUUID, id)) return c.json({ code: "no card" }, 404);
          const details = program.getCard(id).then(async (card) => {
            if (card.status === "canceled") return;
            return {
              ...card,
              user: await program.getUser(card.userId).catch((error: unknown) => {
                const issue = noUser(error);
                if (!issue) throw error;
                const shouldCapture = issue.error.status === 404 || status === "ACTIVE";
                if (shouldCapture) {
                  withScope((s) => {
                    s.addEventProcessor(exceptionType(issue.type));
                    captureException(issue.error, {
                      level: "warning",
                      fingerprint: ["{{ default }}", issue.type],
                      extra: {
                        cardId: id,
                        credentialId,
                        pandaId,
                        status,
                        shouldCapture,
                        userIssue: issue.type,
                      },
                    });
                  });
                }
                return issue.error;
              }),
            };
          });
          const extras = Promise.all([
            sessionid && program.getSecrets(id, sessionid),
            sessionid && program.getPIN(id, sessionid),
            (async () => {
              if (include("siwe")) {
                return program.getNonce(pandaId).then(({ nonce }) =>
                  createSiweMessage({
                    domain: new URL(origin(c.req.raw)).host,
                    address: parse(Address, bytesToHex(credential.publicKey)),
                    statement: `I authorize the account ${account} to be linked with the card ending in ${lastFour} for my user (${pandaId})`,
                    uri: origin(c.req.raw),
                    version: "1",
                    chainId: chain.id,
                    nonce,
                  }),
                );
              } else if (include("webauthn")) {
                return `I authorize the account ${account} to be linked with the card ending in ${lastFour} for my user (${pandaId})`;
              }
            })(),
            include("provisioning")
              ? program.getProcessorDetails(id).then(({ processorCardId, timeBasedSecret }) => ({
                  id: processorCardId,
                  secret: timeBasedSecret,
                }))
              : undefined,
          ]);
          const settled = Promise.allSettled([extras]);
          const card = await details;
          if (!card) {
            await database.update(cards).set({ status: "DELETED" }).where(eq(cards.id, id));
            return c.json({ code: "no card" }, 404);
          }
          const { expirationMonth, expirationYear, limit, user } = card;
          if (user instanceof ServiceError && user.status === 404) return c.json({ code: "offboarded" }, 403);
          if (sessionid && card.status !== "active") return c.json({ code: "card not active" }, 403);
          const [result] = await settled;
          if (result.status === "rejected") throw result.reason;
          const [pan, pin, challenge, provisioning] = result.value;
          if (user instanceof ServiceError) return c.json({ code: "no panda" }, 403);
          if (include("siwe") || include("webauthn") || include("provisioning")) c.header("Cache-Control", "no-store");
          if (sessionid) report(c, credentialId, { name: "card.details", type: "other" });
          if (provisioning) report(c, credentialId, { name: "card.provisioning", type: "payment_method_link" });

          return c.json(
            {
              ...(pan && { ...pan }),
              ...(pin && { ...pin }),
              cardId: id,
              displayName: `${user.firstName} ${user.lastName}`,
              expirationMonth,
              expirationYear,
              lastFour,
              mode,
              provider: "panda" as const,
              status,
              limit,
              productId: parse(CardResponse.entries.productId, productId),
              ...(challenge && { challenge }),
              ...(provisioning && { provisioning }),
            } satisfies InferOutput<typeof CardResponse>,
            200,
          );
        } else return c.json({ code: "no card" }, 404);
      },
    )
    .get(
      "/provisioning",
      describeRoute({
        summary: "Get wallet extension card provisioning information",
        description: `
Retrieve push-provisioning credentials for Apple Wallet Extension callers.

This endpoint only accepts Wallet Extension bearer access. It does not accept \`credential_id\` cookies, Better Auth sessions, or \`sessionid\`.
    `,
        tags: ["Card"],
        security: [{ extensionAuth: [] }],
        responses: {
          200: {
            description: "Card provisioning information",
            content: {
              "application/json": {
                schema: resolver(
                  object({
                    id: pipe(string(), metadata({ examples: ["card_abc123"] })),
                    secret: pipe(string(), metadata({ examples: ["otp_xyz"] })),
                  }),
                ),
              },
            },
          },
          401: {
            description: "Unauthorized",
            content: {
              "application/json": {
                schema: resolver(object({ code: literal("unauthorized") })),
              },
            },
          },
          403: {
            description: "Forbidden",
            content: {
              "application/json": { schema: resolver(object({ code: literal("no panda") })) },
            },
          },
          404: {
            description: "Not found",
            content: {
              "application/json": { schema: resolver(object({ code: literal("no card") })) },
            },
          },
        },
      }),
      createMiddleware<{
        Variables: { walletExtension: NonNullable<Awaited<ReturnType<(typeof walletExtension)["verify"]>>> };
      }>(async (c, next) => {
        const authorization = c.req.header("authorization");
        if (!authorization) return c.json({ code: "unauthorized" }, 401);
        if (!/^Bearer \S+$/i.test(authorization)) return c.json({ code: "unauthorized" }, 401);
        if (c.req.header("cookie") || c.req.header("sessionid")) return c.json({ code: "unauthorized" }, 401);
        const verified = await walletExtension.verify(authorization.slice("Bearer ".length));
        if (!verified) return c.json({ code: "unauthorized" }, 401);
        c.set("walletExtension", verified);
        await next();
      }),
      async (c) => {
        c.header("Cache-Control", "no-store");
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, c.get("walletExtension").credentialId),
          columns: { otherPandaId: true, pandaId: true },
          with: {
            cards: {
              columns: { id: true, tenant: true },
              where: and(inArray(cards.status, ["ACTIVE", "FROZEN"]), inArray(cards.tenant, panda.tenants())),
              orderBy: sql`${cards.productId} = ${PHYSICAL_SIGNATURE_PRODUCT_ID}`,
            },
          },
        });
        if (!credential) return c.json({ code: "unauthorized" }, 401);
        if (credential.cards.length === 0) return c.json({ code: "no card" }, 404);
        const card = pickCard(credential, credential.cards);
        if (!card) return c.json({ code: "no panda" }, 403);
        const program = panda.program(card.tenant);
        const provider = await program.getCard(card.id).catch((error: unknown) => {
          if (error instanceof ServiceError && error.status === 404) return null;
          throw error;
        });
        if (!provider) return c.json({ code: "no card" }, 404);
        if (provider.status !== "active" && provider.status !== "locked") return c.json({ code: "no card" }, 404);
        try {
          const { processorCardId, timeBasedSecret } = await program.getProcessorDetails(card.id);
          report(c, c.get("walletExtension").credentialId, { name: "card.provisioning", type: "payment_method_link" });
          return c.json(
            {
              id: processorCardId,
              secret: timeBasedSecret,
            } satisfies InferOutput<typeof CardResponse>["provisioning"],
            200,
          );
        } catch (error) {
          if (error instanceof ServiceError && error.status === 404) return c.json({ code: "no card" }, 404);
          if (error instanceof ServiceError && error.status === 403) return c.json({ code: "no panda" }, 403);
          throw error;
        }
      },
    )
    .post(
      "/",
      auth,
      describeRoute({
        summary: "Create card",
        description: `
Issue a card for the authenticated user.

Without a body, a virtual card is issued and can be used right away.

Send a \`shipping\` object with the address, and optionally the \`displayName\` to emboss, to order a physical card instead. Physical cards ship to that address and are created \`FROZEN\`: once delivered, activate one by unfreezing it with \`PATCH /card\` and its \`cardId\`. Addresses and names are romanized to latin characters, and postal codes are limited to 9 characters.
        `,
        tags: ["Card"],
        security: [{ credentialAuth: [] }],
        responses: {
          200: {
            description: "Card created",
            content: { "application/json": { schema: resolver(CreatedCardResponse) } },
          },
          400: {
            description: "Bad request",
            content: {
              "application/json": {
                schema: resolver(object({ code: literal("bad request") })),
              },
            },
          },
          403: {
            description: "Forbidden",
            content: {
              "application/json": {
                schema: resolver(
                  union([
                    object({ code: literal("business") }),
                    object({ code: literal("no panda") }),
                    object({ code: literal("offboarded") }),
                    object({ code: literal("kyc not approved") }),
                  ]),
                ),
              },
            },
          },
          409: {
            description: "Conflict",
            content: {
              "application/json": {
                schema: resolver(object({ code: literal("card limit reached") })),
              },
            },
          },
          500: {
            description: "Credential not found",
            content: { "application/json": { schema: resolver(object({ code: literal("no credential") })) } },
          },
        },
      }),
      async (c, next) => {
        if (!(await c.req.raw.clone().text())) c.req.raw = new Request(c.req.raw, { method: "POST", body: "{}" });
        else if (!/^application\/(?:json|[\w.-]+\+json)(?:;|$)/i.test(c.req.header("content-type") ?? "")) {
          return c.json({ code: "bad request" }, 400);
        }
        await next();
      },
      vValidator("json", CreateCard, validatorHook()),
      async (c) => {
        const json = c.req.valid("json");
        const { credentialId } = c.req.valid("cookie");
        const mutex = mutexes.get(credentialId) ?? createMutex(credentialId);
        return mutex
          .runExclusive(async () => {
            const credential = await database.query.credentials.findFirst({
              where: eq(credentials.id, credentialId),
              columns: { account: true, otherPandaId: true, pandaId: true, salt: true, source: true },
              with: {
                cards: {
                  columns: { id: true, status: true, productId: true, tenant: true },
                  where: and(
                    inArray(cards.status, ["ACTIVE", "FROZEN", "DELETED"]),
                    inArray(cards.tenant, panda.tenants()),
                  ),
                },
              },
            });
            if (!credential) return c.json({ code: "no credential" }, 500);
            const account = parse(Address, credential.account);
            setUser({ id: account });

            if (isAddressEqual(parse(Address, credential.salt), business)) return c.json({ code: "business" }, 403);
            const applicant = panda.applicant(credential);
            if (!applicant) return c.json({ code: "no panda" }, 403);
            const { tenant, pandaId } = applicant;
            const program = panda.program(tenant);
            const network = tenant === home() ? chain.id : base.id;
            const owned = credential.cards.filter((card) => card.tenant === tenant);

            await Promise.all(
              owned
                .filter(({ status }) => status !== "DELETED")
                .map(async (card) => {
                  if (is(CardUUID, card.id)) {
                    try {
                      const { status } = await program.getCard(card.id);
                      if (status !== "canceled") return;
                    } catch (error) {
                      if (!(error instanceof ServiceError && error.status === 404)) throw error;
                    }
                  }
                  await database.update(cards).set({ status: "DELETED" }).where(eq(cards.id, card.id));
                  card.status = "DELETED";
                  setContext("cryptomate card deleted", { id: card.id });
                }),
            );

            const productId =
              "shipping" in json
                ? PHYSICAL_SIGNATURE_PRODUCT_ID
                : network === base.id && credential.source !== partner
                  ? BASE_PRODUCT_ID
                  : SIGNATURE_PRODUCT_ID;

            if (
              owned.filter((known) => known.status !== "DELETED" && known.productId === productId).length >=
              ((limits[network]?.[credential.source ?? "exa"] ?? limits[network]?.exa ?? { [SIGNATURE_PRODUCT_ID]: 1 })[
                productId
              ] ?? 0)
            ) {
              return c.json({ code: "card limit reached" }, 409);
            }
            let kyc: Awaited<ReturnType<typeof program.getApplicationStatus>> | undefined;
            try {
              kyc = await program.getApplicationStatus(pandaId);
              if (kyc.applicationStatus !== "approved") {
                return c.json({ code: "kyc not approved" }, 403);
              }
              await Promise.all(
                owned
                  .filter(
                    (known) =>
                      !("shipping" in json) && known.status !== "DELETED" && known.productId === PLATINUM_PRODUCT_ID,
                  )
                  .map(async ({ id }) => {
                    await program.updateCard({ id, status: "canceled" });
                    const [deleted] = await database
                      .update(cards)
                      .set({ status: "DELETED" })
                      .where(and(eq(cards.id, id), ne(cards.status, "DELETED")))
                      .returning({ id: cards.id });
                    if (!deleted) return;
                    segment.track({
                      userId: account,
                      event: "CardDeleted",
                      properties: { cardId: id, source: credential.source },
                    });
                  }),
              );
              const card = await issueCard({
                credentialId,
                database,
                holder: pandaId,
                known: owned.map(({ id }) => id),
                panda: program,
                productId,
                shipping: json.shipping,
                source: credential.source,
                tenant,
                details: async () => {
                  const profile = await persona
                    .getAccount(credentialId, "cardLimit")
                    .catch((error: unknown): undefined => {
                      captureException(error, {
                        level: "error",
                        contexts: { details: { credentialId, scope: "cardLimit" } },
                      });
                    });
                  const name =
                    profile?.attributes["name-first"] && profile.attributes["name-last"]
                      ? { first: profile.attributes["name-first"], last: profile.attributes["name-last"] }
                      : undefined;
                  return {
                    limit:
                      profile?.attributes.fields.card_limit_usd?.value == null
                        ? undefined
                        : profile.attributes.fields.card_limit_usd.value * 100,
                    name: async () => {
                      const identity =
                        name && !(lossless(name.first) && lossless(name.last))
                          ? persona.getDocumentForBridge(profile?.attributes.fields.documents?.value ?? [])
                          : undefined;
                      const document =
                        identity === undefined
                          ? undefined
                          : await persona
                              .getDocument(identity.id_document_id.value)
                              .then(({ attributes }) => ({
                                first: attributes["name-first"],
                                last: attributes["name-last"],
                              }))
                              .catch((error: unknown): undefined => {
                                captureException(error, { level: "warning", contexts: { details: { credentialId } } });
                              });
                      return (
                        name &&
                        cardName(
                          name,
                          identity?.id_issuing_country.value ?? profile?.attributes["country-code"] ?? "",
                          document,
                        )
                      );
                    },
                  };
                },
              });
              await credit.enqueue(account).catch((error: unknown) =>
                captureException(error, {
                  level: "error",
                  tags: { queue: creditName, job: creditName },
                  extra: { account },
                }),
              );

              if (
                pax &&
                owned.some((known) => known.productId === PLATINUM_PRODUCT_ID) &&
                owned.every(
                  (known) =>
                    known.productId !== SIGNATURE_PRODUCT_ID && known.productId !== PHYSICAL_SIGNATURE_PRODUCT_ID,
                )
              ) {
                handlePlatinumUpgrade(credentialId, account, pax, persona);
              }

              segment.track({
                event: "CardIssued",
                userId: account,
                properties: { cardId: card.id, productId, source: credential.source },
              });

              report(
                c,
                credentialId,
                { name: "card.issued", type: "payment_method_link" },
                {
                  id: card.id,
                  paymentMethod: {
                    type: "card",
                    card: {
                      hash: card.id,
                      last4: card.last4,
                      expiryMonth: card.expirationMonth,
                      expiryYear: card.expirationYear,
                      type: card.type,
                    },
                  },
                },
              );

              return c.json(
                {
                  lastFour: card.last4,
                  status: "shipping" in json ? "FROZEN" : "ACTIVE",
                  cardId: card.id,
                  productId,
                } satisfies InferOutput<typeof CreatedCardResponse>,
                200,
              );
            } catch (error) {
              if (
                error instanceof ServiceError &&
                error.status === 400 &&
                error.message.includes("maximum number of cards allowed")
              ) {
                captureException(error, {
                  level: "warning",
                  fingerprint: ["card-limit-reached"],
                  extra: { credentialId, pandaId },
                });
                return c.json({ code: "card limit reached" }, 409);
              }
              const issue = noUser(error);
              if (!issue) throw error;
              const hasCardHistory = owned.length > 0;
              const shouldCapture = issue.error.status === 404 || hasCardHistory;
              if (shouldCapture) {
                withScope((scope) => {
                  scope.addEventProcessor(exceptionType(issue.type));
                  captureException(issue.error, {
                    level: "warning",
                    fingerprint: ["{{ default }}", issue.type],
                    extra: {
                      credentialId,
                      hasCardHistory,
                      pandaId,
                      statuses: owned.map(({ status }) => status),
                      userIssue: issue.type,
                    },
                  });
                });
              }
              return c.json({ code: !kyc && issue.error.status === 404 ? "offboarded" : "no panda" }, 403);
            }
          })
          .finally(() => {
            if (!mutex.isLocked()) mutexes.delete(credentialId);
          });
      },
    )
    .patch(
      "/",
      auth,
      describeRoute({
        summary: "Update card",
        tags: ["Card"],
        security: [{ credentialAuth: [] }],
        description: `
Update the card status, installments mode, or PIN, or submit a signed challenge to bind the card to the authenticated user.

Include the optional \`cardId\` field in the body to update a specific card listed by \`GET /cards\`. Without it, the user's card is updated.

**Updating the card status**

- ACTIVE: The card is active and can be used.
- FROZEN: The card is frozen and cannot be used but may be active in the future.
- DELETED: The card is deleted and cannot be used permanently.

**Updating the installments mode**

\`mode\` 0 pays purchases with debit, and 1 or more splits each purchase into that many installments, up to one less than the USDC market's future pools. A higher mode returns \`{ "code": "too many installments", "max": <max> }\` with HTTP 400.

**Updating the card PIN**

1. **Encrypt the PIN**: Format and encrypt the PIN using the session secret.
2. **Submit the update**: Send the encrypted PIN with the \`sessionId\` to update the card.

**Submitting a signature**

Use \`method: "siwe"\` or \`method: "webauthn"\` to verify the \`challenge\` previously obtained from \`GET /?scope=...\`. On success the response is \`{ "verification": "OK" }\`; an invalid or unverifiable signature returns \`{ "code": "bad signature" }\` with HTTP 400.

- **siwe**: Sign the SIWE message with the account's wallet and submit \`{ method: "siwe", message, signature }\`. The server checks the message's \`statement\`, \`domain\`, and \`chainId\` against the expected values, validates the signature on-chain, and forwards it to the provider.
- **webauthn**: Sign the statement with a passkey and submit \`{ method: "webauthn", assertion }\`, where \`assertion\` is the WebAuthn assertion (\`id\`, \`rawId\`, \`response\`, \`clientExtensionResults\`, \`type\`).

**PIN Requirements**
- Length must be between 4–12 digits.
- No simple sequences (e.g., 1234, 0000)
- No repeated numbers (e.g., 1111, 2222)

**PIN Encryption Format**

\`\`\`typescript
async function encryptPIN(pin: string) {
  if (pin.length < 4 || pin.length > 12) throw new Error("PIN must be between 4–12 digits");
  const data = \`2\${pin.length.toString(16)}\${pin}\${"F".repeat(14 - pin.length)}\`;

  const secret = crypto.randomUUID().replaceAll("-", "");
  const secretKeyBase64 = Buffer.from(secret, "hex").toString("base64");
  const secretKeyBase64Buffer = Buffer.from(secretKeyBase64, "utf8");
  const secretKeyBase64BufferEncrypted = crypto.publicEncrypt(
    { key: pem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING },
    secretKeyBase64Buffer,
  );
  const sessionId = secretKeyBase64BufferEncrypted.toString("base64");

  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-128-gcm", Buffer.from(secret, "hex"), iv);
  const encrypted = Buffer.concat([cipher.update(data, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    data: Buffer.concat([encrypted, authTag]).toString("base64"),
    iv: iv.toString("base64"),
    sessionId,
  };
}
\`\`\`

`,
        responses: {
          200: {
            description: "Card updated",
            content: { "application/json": { schema: resolver(UpdatedCardResponse) } },
          },
          400: {
            description: "Bad request",
            content: {
              "application/json": {
                schema: resolver(
                  union([
                    object({ code: literal("bad request") }),
                    object({ code: literal("bad signature") }),
                    object({ code: literal("already set"), mode: number() }),
                    object({ code: literal("already set"), status: picklist(["ACTIVE", "DELETED", "FROZEN"]) }),
                    object({ code: literal("too many installments"), max: number() }),
                    object({ code: literal("weak pin") }),
                  ]),
                ),
              },
            },
          },
          403: {
            description: "Forbidden",
            content: {
              "application/json": { schema: resolver(object({ code: literal("no panda") })) },
            },
          },
          404: {
            description: "Not found",
            content: {
              "application/json": { schema: resolver(object({ code: literal("no card") })) },
            },
          },
          500: {
            description: "Credential not found",
            content: { "application/json": { schema: resolver(object({ code: literal("no credential") })) } },
          },
        },
      }),
      vValidator("json", UpdateCard, validatorHook()),
      async (c) => {
        const patch = c.req.valid("json");
        const { credentialId } = c.req.valid("cookie");
        const mutex = mutexes.get(credentialId) ?? createMutex(credentialId);
        return mutex
          .runExclusive(async () => {
            const credential = await database.query.credentials.findFirst({
              columns: {
                account: true,
                factory: true,
                otherPandaId: true,
                pandaId: true,
                publicKey: true,
                salt: true,
                source: true,
                transports: true,
              },
              where: eq(credentials.id, credentialId),
              with: {
                cards: {
                  columns: { id: true, mode: true, status: true, lastFour: true, productId: true, tenant: true },
                  where: and(
                    ne(cards.status, "DELETED"),
                    patch.cardId ? eq(cards.id, patch.cardId) : undefined,
                    inArray(cards.tenant, panda.tenants()),
                  ),
                  orderBy: sql`${cards.productId} = ${PHYSICAL_SIGNATURE_PRODUCT_ID}`,
                },
              },
            });
            if (!credential) return c.json({ code: "no credential" }, 500);
            const account = parse(Address, credential.account);
            setUser({ id: account });
            if (credential.cards.length === 0) return c.json({ code: "no card" }, 404);
            const card = pickCard(credential, credential.cards);
            if (!card) return c.json({ code: "no panda" }, 403);
            const program = panda.program(card.tenant);
            switch (patch.type) {
              case "mode": {
                const { mode } = patch;
                if (card.mode === mode) return c.json({ code: "already set", mode }, 400);
                if (mode > 0) {
                  const pools = await publicClient.readContract({
                    address: marketUSDCAddress,
                    abi: marketAbi,
                    functionName: "maxFuturePools",
                  });
                  const max = Math.min(MAX_INSTALLMENTS, pools - 1);
                  if (mode > max) return c.json({ code: "too many installments", max }, 400);
                }
                await database.update(cards).set({ mode }).where(eq(cards.id, card.id));
                return c.json({ mode } satisfies InferOutput<typeof UpdatedCardResponse>, 200);
              }
              case "status": {
                const { status } = patch;
                if (card.status === status) return c.json({ code: "already set", status }, 400);
                if (status === "DELETED") await program.updateCard({ id: card.id, status: "canceled" });
                if (status === "ACTIVE" && card.productId === PHYSICAL_SIGNATURE_PRODUCT_ID) {
                  const provider = await program.getCard(card.id);
                  if (provider.status === "notActivated") await program.updateCard({ id: card.id, status: "active" });
                }
                const [updated] = await database
                  .update(cards)
                  .set({ status })
                  .where(and(eq(cards.id, card.id), ne(cards.status, "DELETED")))
                  .returning({ id: cards.id });
                if (updated) {
                  segment.track({
                    userId: account,
                    event: ({ ACTIVE: "CardUnfrozen", DELETED: "CardDeleted", FROZEN: "CardFrozen" } as const)[status],
                    properties: { cardId: card.id, source: credential.source },
                  });
                  report(c, credentialId, {
                    name: ({ ACTIVE: "card.unfrozen", DELETED: "card.deleted", FROZEN: "card.frozen" } as const)[
                      status
                    ],
                    type: "account_update",
                  });
                } else if (status !== "DELETED") {
                  return c.json({ code: "no card" }, 404);
                }
                return c.json({ status } satisfies InferOutput<typeof UpdatedCardResponse>, 200);
              }
              case "pin": {
                const { sessionId, data, iv } = patch;
                try {
                  await program.setPIN(card.id, sessionId, { data, iv });
                } catch (error) {
                  if (error instanceof Error && error.message.includes("Weak PIN")) {
                    return c.json({ code: "weak pin" }, 400);
                  }
                  throw error;
                }
                report(c, credentialId, { name: "card.pin", type: "account_update" });
                return c.json({ data, iv } satisfies InferOutput<typeof UpdatedCardResponse>, 200);
              }
              case "signature": {
                const { pandaId } = card;
                const statement = `I authorize the account ${account} to be linked with the card ending in ${card.lastFour} for my user (${pandaId})`;
                switch (patch.method) {
                  case "siwe": {
                    const verified = await Promise.resolve()
                      .then(() => parseSiweMessage(patch.message))
                      .then((m) => {
                        if (
                          m.statement !== statement ||
                          m.chainId !== chain.id ||
                          m.domain !== new URL(origin(c.req.raw)).host
                        ) {
                          return false;
                        }
                        return verifySiweMessage(publicClient, {
                          address: parse(Address, bytesToHex(credential.publicKey)),
                          domain: new URL(origin(c.req.raw)).host,
                          message: patch.message,
                          signature: patch.signature,
                        });
                      })
                      .catch((error: unknown) => {
                        captureException(error, { level: "error" });
                        return false;
                      });
                    if (!verified) return c.json({ code: "bad signature" }, 400);
                    try {
                      await program.verify(pandaId, {
                        message: patch.message,
                        signature: patch.signature,
                        authType: "siwe",
                      });
                    } catch (error) {
                      if (error instanceof ServiceError && error.status === 401) {
                        return c.json({ code: "bad signature" }, 400);
                      }
                      throw error;
                    }
                    return c.json({ verification: "OK" } satisfies InferOutput<typeof UpdatedCardResponse>, 200);
                  }

                  case "webauthn":
                    try {
                      await program.verify(pandaId, {
                        authType: "webauthn",
                        credential: {
                          publicKey: { type: "Buffer", data: [...credential.publicKey] },
                          transports: credential.transports,
                        },
                        assertion: patch.assertion,
                        factory: credential.factory,
                        salt: parse(Address, credential.salt),
                        statement,
                      });
                    } catch (error) {
                      if (error instanceof ServiceError && error.status === 401) {
                        return c.json({ code: "bad signature" }, 400);
                      }
                      throw error;
                    }
                    return c.json({ verification: "OK" } satisfies InferOutput<typeof UpdatedCardResponse>, 200);
                }
              }
            }
          })
          .finally(() => {
            if (!mutex.isLocked()) mutexes.delete(credentialId);
          });
      },
    );
}

const CardUUID = pipe(string(), uuid());

function noUser(error: unknown) {
  if (!(error instanceof ServiceError)) return;
  if (error.status === 404 && error.name.includes("NotFound")) return { error, type: error.name };
  if (
    error.status === 403 &&
    error.name.includes("Forbidden") &&
    error.message.toLowerCase().includes("not approved")
  ) {
    return { error, type: error.name };
  }
}

function handlePlatinumUpgrade(
  credentialId: string,
  account: InferOutput<typeof Address>,
  pax: ReturnType<typeof createPax>,
  persona: ReturnType<typeof createPersona>,
) {
  persona
    .getAccount(credentialId, "basic")
    .then((personaAccount) => {
      if (!personaAccount) throw new Error("no persona account found");
      const attributes = personaAccount.attributes;
      const documents = attributes.fields.documents.value;
      if (!documents[0]) throw new Error("no identity document found");

      return pax.addCapita({
        firstName: attributes["name-first"],
        lastName: attributes["name-last"],
        birthdate: attributes.birthdate,
        document: documents[0].value.id_number.value,
        email: attributes["email-address"],
        phone: attributes["phone-number"],
        internalId: pax.deriveAssociateId(account),
        product: "travel insurance",
      });
    })
    .catch((error: unknown) => {
      const isPaxConfigError = error instanceof Error && error.message.includes("missing pax");
      if (isPaxConfigError) {
        withScope((scope) => {
          scope.addEventProcessor(exceptionType("missing pax"));
          captureException(error, {
            level: "warning",
            fingerprint: ["{{ default }}", "missing pax"],
            extra: { credentialId, account, productId: SIGNATURE_PRODUCT_ID, scope: "basic", isPaxConfigError },
          });
        });
        return;
      }
      captureException(error, {
        level: "error",
        extra: { credentialId, account, productId: SIGNATURE_PRODUCT_ID, scope: "basic", isPaxConfigError },
      });
    });
}

const limits: Record<number, Record<string, Record<string, number>>> = {
  [base.id]: {
    exa: { [BASE_PRODUCT_ID]: 1 },
    "5lu2sNu0v0ZElC2m77QR3rAZBHLr8PoG": { [SIGNATURE_PRODUCT_ID]: 1, [PHYSICAL_SIGNATURE_PRODUCT_ID]: 1 }, // cspell:ignore azbh
  },
  [optimism.id]: { exa: { [SIGNATURE_PRODUCT_ID]: 1 } },
};
