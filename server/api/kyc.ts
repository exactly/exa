import { captureException, getActiveSpan, setContext, setUser, startSpan } from "@sentry/node";
import createDebug from "debug";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import * as honoOpenapi from "hono-openapi";
import { resolver } from "hono-openapi";
import { v5 } from "uuid";
import {
  check,
  fallback,
  flatten,
  is,
  literal,
  maxLength,
  metadata,
  minLength,
  nullable,
  nullish,
  number,
  object,
  optional,
  parse,
  picklist,
  pipe,
  record,
  regex,
  safeParse,
  string,
  toUpperCase,
  transform,
  trim,
  union,
} from "valibot";
import { sha256, verifyMessage } from "viem";
import { parseSiweMessage } from "viem/siwe";

import accountInit from "@exactly/common/accountInit";
import {
  chains,
  exaAccountFactoryAddress,
  exaPluginAddress,
  upgradeableModularAccountAbi,
} from "@exactly/common/generated/chain";
import { Address, Hex } from "@exactly/common/validation";

import { credentials, walletAddresses } from "../database/schema";
import { origin } from "../utils/appOrigin";
import clientIP from "../utils/clientIP";
import decodePublicKey from "../utils/decodePublicKey";
import { Application, UpdateApplicationRequest as ApplicationUpdate, home } from "../utils/panda";
import {
  BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE,
  BUSINESS_TEMPLATE,
  CARD_LIMIT_TEMPLATE,
  CRYPTOMATE_TEMPLATE,
  PANDA_BUSINESS_CHECKBOX_TEMPLATE,
  PANDA_TEMPLATE,
  PAY_TEMPLATE,
  syncing,
} from "../utils/persona";
import publicClient from "../utils/publicClient";
import { payAvailability, TimeZone } from "../utils/ramps/manteca";
import { tenant } from "../utils/segment";
import ServiceError from "../utils/ServiceError";
import vValidator from "../utils/validator";
import validatorHook from "../utils/validatorHook";

import type * as schema from "../database/schema";
import type { Auth } from "../middleware/auth";
import type createPanda from "../utils/panda";
import type createPersona from "../utils/persona";
import type createManteca from "../utils/ramps/manteca";
import type createSegment from "../utils/segment";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";

const debug = createDebug("exa:kyc");
Object.assign(debug, { inspectOpts: { depth: undefined } });

const MAX_FAILED_INQUIRIES = 3;
const UNSETTLED_STATUSES = new Set([401, 408, 409, 429, 502, 503, 504]);

const canonicalize = import("canonicalize").then(({ default: serialize }) => serialize);

const KYCStatusResponse = object({
  code: pipe(string(), metadata({ examples: ["ok"] })),
  reason: pipe(string(), metadata({ examples: ["", "BAD_SELFIE"] })),
  status: pipe(string(), metadata({ examples: ["approved", "denied"] })),
});

const ApplicationLink = optional(object({ params: record(string(), string()), url: string() }));

const BusinessStatus = object({
  completionLink: ApplicationLink,
  reason: string(),
  status: string(),
  verificationLink: ApplicationLink,
});

const BusinessApplication = object({
  completionLink: ApplicationLink,
  type: literal("panda"),
  verificationLink: ApplicationLink,
});

const Language = fallback(
  optional(
    pipe(
      string(),
      transform((value) => (/^es(?:[-,;]|$)/i.test(value.trim()) ? ("es" as const) : undefined)),
    ),
  ),
  () => undefined,
);

const businessSteps = [
  ["terms", PANDA_BUSINESS_CHECKBOX_TEMPLATE],
  ["representative", BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE],
] as const;

export default function route({
  auth,
  business,
  database,
  manteca,
  panda,
  persona,
  redis,
  segment,
}: {
  auth: Auth;
  business: boolean;
  database: NodePgDatabase<typeof schema>;
  manteca: ReturnType<typeof createManteca>;
  panda: ReturnType<typeof createPanda>;
  persona: ReturnType<typeof createPersona>;
  redis: Redis;
  segment: ReturnType<typeof createSegment>;
}) {
  const Scope = pipe(
    picklist(["basic", "bridge", "business", "cardLimit", "manteca", "panda-business", "pay"]),
    check((scope) => business || !isBusinessScope(scope), "business disabled"),
  );
  const StatusScope = pipe(
    picklist([...Scope.options, "panda"]),
    check((scope) => business || !isBusinessScope(scope), "business disabled"),
  );
  return new Hono()
    .get(
      "/",
      auth,
      honoOpenapi.describeRoute({
        summary: "Get KYC status",
        description: `
Get the verification status of the authenticated user for \`scope\`, \`basic\` by default. The \`basic\` scope, and \`bridge\` or \`manteca\` while they still need its inquiry, need a personal account.

With \`countryCode=true\`, the \`User-Country\` header carries the country of the user when it is known.

The \`panda-business\` scope returns the state of the company application, and \`processing\` while it is in review.

The \`pay\` scope is the document that pays where the device is. Send the IANA time zone of the device in the \`time-zone\` header. It answers \`ok\` when the user already has one, \`not started\` when the user can add one, \`processing\` while it is in review, \`bad kyc\` when it was declined or failed too many times, \`no kyc\` before the user's kyc is approved, and \`not supported\` for a business account or where the user can't add one.

The \`business\` and \`panda-business\` scopes need a business account, and answer \`not supported\` otherwise.

The \`panda\` scope returns the state of the card issuer application of a personal account: \`ok\` once approved, \`denied\` when the issuer refuses it, with \`reason\` \`region\` when it does not serve the user's country and \`account\` otherwise, and \`processing\` while it decides.
        `,
        tags: ["KYC"],
        security: [{ credentialAuth: [] }],
        responses: {
          200: {
            description: "Verification status",
            content: {
              "application/json": {
                schema: resolver(
                  union([
                    object({ code: picklist(["ok", "legacy kyc"]) }),
                    object({ code: picklist(["ok", "processing"]), ...BusinessStatus.entries }),
                    object({ code: literal("processing") }),
                  ]),
                ),
              },
            },
          },
          400: {
            description: "Verification not approved or not supported",
            content: {
              "application/json": {
                schema: resolver(
                  union([
                    object({
                      code: picklist([
                        "bad kyc",
                        "bad request",
                        "no kyc",
                        "not started",
                        "not supported",
                        "processing",
                        "representative",
                        "terms",
                      ]),
                    }),
                    object({ code: literal("bad kyb"), ...BusinessStatus.entries }),
                    object({ code: literal("denied"), reason: picklist(["account", "region"]) }),
                  ]),
                ),
              },
            },
          },
          500: {
            description: "Credential not found",
            content: {
              "application/json": {
                schema: resolver(object({ code: literal("no credential") })),
              },
            },
          },
        },
      }),
      vValidator(
        "query",
        object({
          countryCode: optional(literal("true")),
          scope: optional(StatusScope),
        }),
        validatorHook(),
      ),
      vValidator("header", optional(object({ "accept-language": Language, "time-zone": TimeZone })), validatorHook()),
      async (c) => {
        const scope = c.req.valid("query").scope ?? "basic";

        const { credentialId } = c.req.valid("cookie");
        const credential = await database.query.credentials.findFirst({
          columns: {
            id: true,
            account: true,
            otherPandaId: true,
            pandaId: true,
            factory: true,
            publicKey: true,
            salt: true,
            source: true,
          },
          where: eq(credentials.id, credentialId),
        });
        if (!credential) return c.json({ code: "no credential" }, 500);
        if (isBusinessScope(scope) && tenant(credential.salt) !== "business") {
          return c.json({ code: "not supported" }, 400);
        }
        if (scope === "basic" && tenant(credential.salt) === "business") {
          return c.json({ code: "not supported" }, 400);
        }

        const account = parse(Address, credential.account);
        setUser({ id: account });
        setContext("exa", { credential });

        if (scope === "panda") {
          const applicant = panda.applicant(credential);
          if (!applicant) return c.json({ code: "not started" }, 400);
          const application = await panda
            .program(applicant.tenant)
            .getApplicationStatus(applicant.pandaId)
            .catch((error: unknown) => {
              if (error instanceof ServiceError && error.status === 404) return null;
              throw error;
            });
          if (!application) return c.json({ code: "not started" }, 400);
          setContext("panda", { reason: application.applicationReason, status: application.applicationStatus });
          switch (application.applicationStatus) {
            case "approved":
              return c.json({ code: "ok" }, 200);
            case "denied":
            case "locked":
            case "canceled": {
              const reason = application.applicationReason?.includes("WRONG_USER_REGION") ? "region" : "account";
              return c.json({ code: "denied", reason }, 400);
            }
            default:
              return c.json({ code: "processing" }, 200);
          }
        }

        if (scope === "panda-business") {
          const application = await panda.program("BASE").getCompanyApplication(credentialId);
          if (!application) return c.json({ code: "not started" }, 400);
          const status = application.applicationStatus ?? "unknown";
          const code =
            status === "approved"
              ? "ok"
              : status === "denied" || status === "locked" || status === "canceled"
                ? "bad kyb"
                : "processing";
          const state = {
            completionLink: localize(application.applicationCompletionLink, c.req.valid("header")?.["accept-language"]),
            reason: application.applicationReason ?? "unknown",
            status,
            verificationLink: localize(
              application.applicationExternalVerificationLink,
              c.req.valid("header")?.["accept-language"],
            ),
          };
          if (code === "bad kyb") return c.json({ ...state, code }, 400);
          if (code === "processing") return c.json({ ...state, code }, 200);
          for (const [step, template] of businessSteps) {
            const inquiry = await persona.getInquiry(credentialId, template);
            if (!inquiry) return c.json({ code: step }, 400);
            switch (inquiry.attributes.status) {
              case "approved":
                break;
              case "created":
              case "pending":
              case "expired":
                return c.json({ code: step }, 400);
              case "completed":
              case "needs_review":
                return c.json({ code: "processing" }, 400);
              case "failed":
              case "declined":
                return c.json({ code: "bad kyc" }, 400);
              default:
                throw new Error("unknown inquiry status");
            }
          }
          return c.json({ ...state, code }, 200);
        }

        if (scope === "cardLimit") {
          const unknownAccount = c.req.valid("query").countryCode
            ? await persona.getUnknownAccount(credentialId).catch((error: unknown): undefined => {
                captureException(error, {
                  level: "error",
                  contexts: { details: { credentialId, scope: "cardLimit" } },
                });
              })
            : undefined;
          const countryCode = unknownAccount?.data[0]?.attributes["country-code"];
          countryCode && c.header("User-Country", countryCode);
          const cardLimit = await persona.getCardLimitStatus(credentialId, unknownAccount);

          switch (cardLimit.status) {
            case "resolved":
              return c.json({ code: "ok" }, 200);
            case "noTemplate":
              return c.json({ code: "no kyc" }, 400);
            case "noInquiry":
            case "created":
            case "pending":
            case "expired":
              return c.json({ code: "not started" }, 400);
            case "approved":
            case "completed":
            case "needs_review":
              return c.json({ code: "processing" }, 400);
            case "failed":
            case "declined":
              return c.json({ code: "bad kyc" }, 400);
            default:
              throw new Error("unknown inquiry status");
          }
        }

        if (scope === "pay") {
          const { code } = await payStatus(credential, c.req.valid("header")?.["time-zone"], manteca, persona);
          return code === "ok" ? c.json({ code }, 200) : c.json({ code }, 400);
        }

        if (scope === "basic" && panda.applicant(credential)) {
          if (c.req.valid("query").countryCode) {
            const unknownAccount = await persona.getUnknownAccount(credentialId).catch((error: unknown) => {
              captureException(error, { level: "error", contexts: { details: { credentialId, scope } } });
            });
            const countryCode = unknownAccount?.data[0]?.attributes["country-code"];
            countryCode && c.header("User-Country", countryCode);
          }
          return c.json({ code: "ok" }, 200);
        }

        if (await isLegacy(credentialId, account, credential.factory, credential.publicKey, credential.salt, persona)) {
          return c.json({ code: "legacy kyc" }, 200);
        }

        const unknownAccount =
          scope !== "business" && c.req.valid("query").countryCode
            ? await persona.getUnknownAccount(credentialId)
            : undefined;
        let inquiryTemplateId: Awaited<ReturnType<(typeof persona)["getPendingInquiryTemplate"]>>;
        try {
          inquiryTemplateId = unknownAccount
            ? await persona.evaluateAccount(unknownAccount, scope)
            : await persona.getPendingInquiryTemplate(credentialId, scope);
        } catch (error: unknown) {
          if (error instanceof Error && error.message === "not supported") {
            return c.json({ code: "not supported" }, 400);
          }
          throw error;
        }
        if (inquiryTemplateId === PANDA_TEMPLATE && tenant(credential.salt) === "business") {
          return c.json({ code: "not supported" }, 400);
        }
        if (!inquiryTemplateId) {
          const countryCode =
            scope === "business"
              ? c.req.valid("query").countryCode &&
                (await Promise.all([
                  persona.getAccount(credentialId, scope),
                  persona.getInquiry(credentialId, BUSINESS_TEMPLATE),
                ])
                  .then(([personaAccount, inquiry]) => {
                    const result = safeParse(
                      pipe(string(), trim(), toUpperCase(), regex(/^[A-Z]{2}$/)),
                      merge(personaAccount?.attributes.fields, inquiry?.attributes.fields).country_code_2,
                    );
                    return result.success ? result.output : undefined;
                  })
                  .catch((error: unknown) => {
                    captureException(error, { level: "error", contexts: { details: { credentialId, scope } } });
                  }))
              : unknownAccount?.data[0]?.attributes["country-code"];
          countryCode && c.header("User-Country", countryCode);
          return c.json({ code: "ok" }, 200);
        }
        const inquiry = await persona.getInquiry(credentialId, inquiryTemplateId);
        if (
          !inquiry ||
          (inquiry.attributes.status === "failed" &&
            scope !== "business" &&
            (await canRetry(credentialId, inquiryTemplateId, persona)))
        ) {
          return c.json({ code: "not started" }, 400);
        }
        switch (inquiry.attributes.status) {
          case "approved":
            if (!syncing(inquiry)) {
              captureException(new Error("inquiry approved but account not updated"), {
                level: "error",
                contexts: { inquiry: { templateId: inquiryTemplateId, referenceId: credentialId } },
              });
            }
            return c.json({ code: "ok" }, 200);
          case "created":
          case "pending":
          case "expired":
            return c.json({ code: "not started" }, 400);
          case "completed":
          case "needs_review":
            return c.json({ code: "processing" }, 400);
          case "failed":
          case "declined":
            return c.json({ code: "bad kyc" }, 400);
          default:
            throw new Error("unknown inquiry status");
        }
      },
    )
    .post(
      "/",
      auth,
      honoOpenapi.describeRoute({
        summary: "Start KYC",
        description: `
Start or resume the verification of the authenticated user for \`scope\`, \`basic\` by default. The \`basic\` scope, and \`bridge\` or \`manteca\` while they still need its inquiry, need a personal account.

Returns the persona inquiry to complete, with its session token. The \`panda-business\` scope submits the company application and returns its state, or the next persona inquiry once the application is approved.

The \`pay\` scope adds a national id or a passport that pays where the device is. Send the IANA time zone of the device in the \`time-zone\` header. It answers \`already approved\` when the user already has one, \`processing\` while it is in review, \`failed\` when it was declined or failed too many times, \`not started\` before the user's kyc is approved, and \`not supported\` for a business account or where the user can't add one.

The \`business\` and \`panda-business\` scopes need a business account, and answer \`not supported\` otherwise.
        `,
        tags: ["KYC"],
        security: [{ credentialAuth: [] }],
        responses: {
          200: {
            description: "Inquiry to complete",
            content: {
              "application/json": {
                schema: resolver(
                  union([
                    object({ inquiryId: string(), sessionToken: string(), type: literal("persona") }),
                    object({ code: picklist(["ok", "processing"]), ...BusinessApplication.entries }),
                  ]),
                ),
              },
            },
          },
          400: {
            description: "Verification not available",
            content: {
              "application/json": {
                schema: resolver(
                  union([
                    object({
                      code: picklist([
                        "already approved",
                        "bad kyb",
                        "bad kyc",
                        "bad request",
                        "failed",
                        "not started",
                        "not supported",
                        "processing",
                      ]),
                    }),
                    object({ code: literal("bad kyb"), ...BusinessApplication.entries }),
                  ]),
                ),
              },
            },
          },
          409: {
            description: "Inquiry being created",
            content: { "application/json": { schema: resolver(object({ code: literal("processing") })) } },
          },
          500: {
            description: "Credential not found",
            content: {
              "application/json": {
                schema: resolver(object({ code: literal("no credential") })),
              },
            },
          },
        },
      }),
      vValidator(
        "header",
        optional(clientIP({ "accept-language": Language, "time-zone": TimeZone })),
        validatorHook({ debug }),
      ),
      vValidator(
        "json",
        object({
          redirectURI: optional(string()),
          scope: optional(Scope),
        }),
        validatorHook({ debug }),
      ),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");
        const payload = c.req.valid("json");
        const scope = payload.scope ?? "basic";
        const redirectURI = payload.redirectURI;
        const credential = await database.query.credentials.findFirst({
          columns: { id: true, account: true, pandaId: true, otherPandaId: true, salt: true, source: true },
          where: eq(credentials.id, credentialId),
        });
        if (!credential) return c.json({ code: "no credential" }, 500);
        if (isBusinessScope(scope) && tenant(credential.salt) !== "business") {
          return c.json({ code: "not supported" }, 400);
        }
        if (scope === "basic" && tenant(credential.salt) === "business") {
          return c.json({ code: "not supported" }, 400);
        }
        const account = parse(Address, credential.account);
        setUser({ id: account });
        setContext("exa", { credential });

        if (scope === "panda-business") {
          const ip = c.req.valid("header")?.ip;
          if (!ip) return c.json({ code: "bad request" }, 400);
          try {
            let application = await panda.program("BASE").getCompanyApplication(credentialId);
            if (!application) {
              const inquiry = await persona.getInquiry(credentialId, BUSINESS_TEMPLATE);
              if (!inquiry) return c.json({ code: "not started" }, 400);
              if (inquiry.attributes["reference-id"] !== credentialId) return c.json({ code: "bad request" }, 400);
              switch (inquiry.attributes.status) {
                case "created":
                case "expired":
                case "pending":
                  return c.json({ code: "not started" }, 400);
                case "failed":
                case "declined":
                  return c.json({ code: "bad kyb" }, 400);
                case "completed":
                case "needs_review":
                  return c.json({ code: "processing" }, 400);
                case "approved":
                  break;
              }
              const personaAccount = await persona.getAccount(credentialId, "business");
              if (!personaAccount) return c.json({ code: "not started" }, 400);
              if (personaAccount.attributes["reference-id"] !== credentialId)
                return c.json({ code: "processing" }, 400);
              const profile = merge(personaAccount.attributes.fields, inquiry.attributes.fields);
              const result = safeParse(BusinessFields, profile);
              if (!result.success) {
                setContext("validation", { flatten: flatten(result.issues) });
                if (
                  result.issues.every(
                    (issue) =>
                      (issue.kind === "schema" && (issue.received === "null" || issue.input === undefined)) ||
                      (issue.kind === "validation" && issue.received === "0"),
                  )
                )
                  return c.json({ code: "processing" }, 400);
                return c.json({ code: "bad request" }, 400);
              }
              const fields = result.output;
              const owners: Parameters<typeof panda.createCompanyApplication>[1]["ultimateBeneficialOwners"] = [];
              for (const index of [
                ...new Set(
                  Object.keys(profile)
                    .filter((key) => key.startsWith("ubo_"))
                    .map((key) => Number(/_(\d+)$/.exec(key)?.[1] ?? 1)),
                ),
              ].toSorted((a, b) => a - b)) {
                const address = index + 2;
                const block = {
                  birth_date: profile[index === 1 ? "ubo_birth_date" : `ubo_birth_date_${index}`],
                  city: profile[`city_${address}`],
                  country_code: profile[`country_code_${address}`],
                  country_id: profile[`ubo_country_id_${index}`],
                  email: profile[`ubo_email_${index}`],
                  id: profile[`ubo_id_${index}`],
                  last_name: profile[`ubo_last_name_${index}`],
                  name: profile[`ubo_name_${index}`],
                  postal_code: profile[`postal_code_${address}`],
                  street_1: profile[`street_1_${address}`],
                  street_2: profile[`street_2_${index + 1}`],
                  subdivision: profile[`subdivision_${address}`],
                };
                if (Object.values(block).every((value) => is(nullish(pipe(string(), trim(), maxLength(0))), value)))
                  continue;
                const parsed = safeParse(UboFields, block);
                if (!parsed.success) {
                  setContext("validation", { flatten: flatten(parsed.issues) });
                  if (
                    parsed.issues.every(
                      (issue) =>
                        (issue.kind === "schema" && (issue.received === "null" || issue.input === undefined)) ||
                        (issue.kind === "validation" && issue.received === "0"),
                    )
                  )
                    return c.json({ code: "processing" }, 400);
                  return c.json({ code: "bad request" }, 400);
                }
                const ubo = parsed.output;
                owners.push({
                  address: {
                    line1: ubo.street_1,
                    line2: ubo.street_2,
                    city: ubo.city,
                    region: ubo.subdivision,
                    postalCode: ubo.postal_code,
                    countryCode: ubo.country_code,
                  },
                  birthDate: ubo.birth_date,
                  countryOfIssue: ubo.country_id,
                  email: ubo.email,
                  firstName: ubo.name,
                  lastName: ubo.last_name,
                  nationalId: ubo.id,
                });
              }
              const [owner] = owners;
              if (!owner) return c.json({ code: "processing" }, 400);
              application = await panda.program("BASE").createCompanyApplication(credentialId, {
                name: fields.business_name,
                address: {
                  line1: fields.street_1_2,
                  line2: fields.street_2,
                  city: fields.city_2,
                  region: fields.subdivision_2,
                  postalCode: fields.postal_code_2,
                  countryCode: fields.country_code_2,
                },
                entity: {
                  name: fields.business_name,
                  description: fields.company_description,
                  industry: fields.company_industry_naics,
                  registrationNumber: fields.company_registration_number,
                  taxId: fields.company_tax_id,
                  website: fields.company_website,
                },
                initialUser: { ...owner, ipAddress: ip, walletAddress: account },
                representatives: [owner],
                ultimateBeneficialOwners: owners,
              });
              if (!application) return c.json({ code: "bad request" }, 400);
              segment.track({
                userId: account,
                event: "CompanyApplicationSubmitted",
                messageId: v5(`https://exact.ly/panda-application/${application.id}/submitted`, v5.URL),
                properties: {
                  country: fields.country_code_2,
                  industry: fields.company_industry_naics,
                  source: credential.source,
                  tenant: tenant(credential.salt),
                },
              });
            }
            const status = application.applicationStatus;
            const code =
              status === "approved"
                ? "ok"
                : status === "denied" || status === "locked" || status === "canceled"
                  ? "bad kyb"
                  : "processing";
            const state = {
              completionLink: localize(
                application.applicationCompletionLink,
                c.req.valid("header")?.["accept-language"],
              ),
              type: "panda" as const,
              verificationLink: localize(
                application.applicationExternalVerificationLink,
                c.req.valid("header")?.["accept-language"],
              ),
            };
            if (code === "bad kyb") return c.json({ ...state, code }, 400);
            if (code === "ok") {
              for (const [, template] of businessSteps) {
                const inquiry = await persona.getInquiry(credentialId, template);
                if (!inquiry) {
                  const { data } = await persona.createInquiry(credentialId, template, redirectURI);
                  return c.json(await generateInquiryTokens(data.id, persona), 200);
                }
                switch (inquiry.attributes.status) {
                  case "created":
                  case "pending":
                  case "expired":
                    return c.json(await generateInquiryTokens(inquiry.id, persona), 200);
                  case "completed":
                  case "needs_review":
                    return c.json({ code: "processing" }, 400);
                  case "failed":
                  case "declined":
                    return c.json({ code: "bad kyc" }, 400);
                  case "approved":
                    break;
                  default:
                    throw new Error("unknown inquiry status");
                }
              }
            }
            return c.json({ ...state, code }, 200);
          } catch (error: unknown) {
            if (error instanceof ServiceError && error.status === 400) {
              captureException(error, { level: "error" });
              return c.json({ code: "bad request" }, 400);
            }
            throw error;
          }
        }

        if (scope === "cardLimit") {
          const unknownAccount = await persona.getUnknownAccount(credentialId);
          const cardLimit = await persona.getCardLimitStatus(credentialId, unknownAccount);
          switch (cardLimit.status) {
            case "resolved":
              return c.json({ code: "already approved" }, 400);
            case "noTemplate":
              return c.json({ code: "not started" }, 400);
            case "noInquiry": {
              const names = safeParse(
                object({ "name-first": string(), "name-last": string() }),
                unknownAccount.data[0]?.attributes,
              );
              const { data } = await persona.createInquiry(
                credentialId,
                CARD_LIMIT_TEMPLATE,
                redirectURI,
                names.success ? names.output : undefined,
              );
              return c.json(await generateInquiryTokens(data.id, persona), 200);
            }
            case "approved":
            case "completed":
            case "needs_review":
              return c.json({ code: "processing" }, 400);
            case "pending":
            case "created":
            case "expired":
              return c.json(await generateInquiryTokens(cardLimit.id, persona), 200);
            case "failed":
            case "declined":
              return c.json({ code: "failed" }, 400);
            default:
              throw new Error("unknown inquiry status");
          }
        }

        const pay =
          scope === "pay"
            ? await payStatus(credential, c.req.valid("header")?.["time-zone"], manteca, persona)
            : undefined;
        switch (pay?.code) {
          case "ok":
            return c.json({ code: "already approved" }, 400);
          case "no kyc":
            return c.json({ code: "not started" }, 400);
          case "bad kyc":
            return c.json({ code: "failed" }, 400);
          case "processing":
          case "not supported":
            return c.json({ code: pay.code }, 400);
        }

        let inquiryTemplateId: Awaited<ReturnType<(typeof persona)["getPendingInquiryTemplate"]>> | typeof PAY_TEMPLATE;
        try {
          inquiryTemplateId =
            scope === "pay" ? PAY_TEMPLATE : await persona.getPendingInquiryTemplate(credentialId, scope);
        } catch (error: unknown) {
          if (error instanceof Error && error.message === "not supported") {
            return c.json({ code: "not supported" }, 400);
          }
          throw error;
        }
        if (inquiryTemplateId === PANDA_TEMPLATE && tenant(credential.salt) === "business") {
          return c.json({ code: "not supported" }, 400);
        }
        if (!inquiryTemplateId) {
          return c.json({ code: "already approved" }, 400);
        }

        const inquiry = pay ? pay.inquiry : await persona.getInquiry(credentialId, inquiryTemplateId);
        if (
          !inquiry ||
          (pay && inquiry.attributes.status === "approved") ||
          (inquiry.attributes.status === "failed" &&
            scope !== "business" &&
            (pay ?? (await canRetry(credentialId, inquiryTemplateId, persona))))
        ) {
          const attempt = `${credentialId}:${inquiryTemplateId}:${inquiry?.id ?? "initial"}`;
          const key = `kyc:inquiry:${attempt}`;
          if (!(await redis.set(key, "", "EX", 60, "NX"))) {
            const createdId = await redis.get(key);
            if (!createdId) return c.json({ code: "processing" }, 409);
            return c.json(await generateInquiryTokens(createdId, persona), 200);
          }
          const generation = Number(await redis.getex(`${key}:generation`, "EX", 86_400)); // cspell:ignore getex
          const { data } = await persona
            .createInquiry(credentialId, inquiryTemplateId, redirectURI, undefined, `${attempt}:${generation}`)
            .catch(async (error: unknown) => {
              if (error instanceof ServiceError && !UNSETTLED_STATUSES.has(error.status)) {
                await redis.multi().incr(`${key}:generation`).expire(`${key}:generation`, 86_400).del(key).exec();
              }
              throw error;
            });
          await redis.set(key, data.id, "EX", 86_400);
          return c.json(await generateInquiryTokens(data.id, persona), 200);
        }

        switch (inquiry.attributes.status) {
          case "approved":
            if (!syncing(inquiry)) {
              captureException(new Error("inquiry approved but account not updated"), {
                level: "error",
                contexts: { inquiry: { templateId: inquiryTemplateId, referenceId: credentialId } },
              });
            }
            return c.json({ code: "already approved" }, 400);
          case "failed":
          case "declined":
            return c.json({ code: "failed" }, 400);
          case "completed":
          case "needs_review":
            return c.json({ code: "processing" }, 400);
          case "pending":
          case "created":
          case "expired":
            return c.json(await generateInquiryTokens(inquiry.id, persona), 200);
          default:
            throw new Error("unknown inquiry status");
        }
      },
    )
    .post(
      "/application",
      auth,
      honoOpenapi.describeRoute({
        summary: "Submit KYC application",
        description: `
Submit information for KYC application. A business account gets \`400 not supported\`.

**Encrypted kyc payload**

When the payload includes the \`ciphertext\` field (alongside \`key\`, \`iv\`, \`tag\`), it is treated as encrypted. Encryption is auto-detected from the payload shape.

The steps to encrypt are:

1. Generate AES Key: Create a random 256-bit AES key
2. Encrypt Payload: Use AES-256-GCM to encrypt your KYC JSON data
3. Encrypt AES Key: Use Rain-provided RSA public key with OAEP padding
4. Encode Components: Base64-encode all encrypted components
5. Submit Request

KYC Encryption Public Key for sandbox is:

\`\`\`
-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAyZixoAuo015iMt+JND0y
usAvU2iJhtKRM+7uAxd8iXq7Z/3kXlGmoOJAiSNfpLnBAG0SCWslNCBzxf9+2p5t
HGbQUkZGkfrYvpAzmXKsoCrhWkk1HKk9f7hMHsyRlOmXbFmIgQHggEzEArjhkoXD
pl2iMP1ykCY0YAS+ni747DqcDOuFqLrNA138AxLNZdFsySHbxn8fzcfd3X0J/m/T
2dZuy6ChfDZhGZxSJMjJcintFyXKv7RkwrYdtXuqD3IQYakY3u6R1vfcKVZl0yGY
S2kN/NOykbyVL4lgtUzf0IfkwpCHWOrrpQA4yKk3kQRAenP7rOZThdiNNzz4U2BE
2wIDAQAB
-----END PUBLIC KEY-----
\`\`\`

KYC Encryption Public Key for production needs to be provided.

A working and tested [example is available in here](../../../organization-authentication/#how-to-create-the-encrypted-kyc-payload-with-siwe-statement)

**Payload structure before encryption**

1. Personal information (name, date of birth, address)
2. Identity verification documents
3. Compliance information (occupation, income, etc.)
4. Terms of service acceptance

Here's the markdown table with object notation for nested fields:

| fieldName | type | example | notes |
|-----------|------|---------|-------|
| email | string | user@domain.com | |
| lastName | string | Doe | |
| firstName | string | John | |
| nationalId | string | 123456789 | |
| birthDate | string | 1970-01-01 | |
| countryOfIssue | string | US | |
| phoneCountryCode | string | 1 | |
| phoneNumber | string | 5551234567 | |
| address.line1 | string | 123 Main Street | |
| address.line2 | string | Apt 4B | |
| address.city | string | New York | |
| address.region | string | NY | |
| address.postalCode | string | 10001 | |
| address.countryCode | string | US | |
| ipAddress | string | 192.168.1.100 | |
| occupation | string | 11-1011 | Ask for the mandatory occupation codes |
| annualSalary | string | 75000 | |
| accountPurpose | string | Personal Banking | |
| expectedMonthlyVolume | string | 5000 | |
| isTermsOfServiceAccepted | boolean | true | |

**Authentication and organization verification**

The exa account needs to be authenticated but also a member of the organization that submit the KYC application needs to probe that
belong to the organization and needs to have *kyc* permission, every owner and admin of an organization has this permission.

To probe the member of the organization needs to generate a SIWE message with the following statement and viem library is recommended:

"I apply for KYC approval on behalf of address [checksum address] with payload hash [hash]";

The hash is sha256(encryptedPayload.ciphertext)

The siwe message will be:

| fieldName | type | example | notes |
|-----------|------|---------|-------|
| verify.message | string | SIWE message that includes the statement | |
| verify.signature | Hex | signature of the message | |
| verify.walletAddress | Address | address of the member of the organization that signed the message | |
| verify.chainId | number | 11155420 | |

A working and tested [example is available in here](../../../organization-authentication/#how-to-create-the-encrypted-kyc-payload-with-siwe-statement)

Note that the member of the organization must be created, the organization must exist and the member must be added as admin by another admin or owner.

Working example about how to login is [here](../../../organization-authentication/#siwe-authentication)

The admin should add a member using [addMember method](https://www.better-auth.com/docs/plugins/organization#add-member).
`,
        tags: ["KYC"],
        responses: {
          200: {
            description: "KYC application submitted successfully",
            content: {
              "application/json": {
                schema: resolver(object({ status: string() })),
              },
            },
          },
          400: {
            description: "Bad request",
            content: {
              "application/json": {
                schema: resolver(
                  object({
                    code: picklist(["bad chain", "bad request", "invalid encryption", "no account", "not supported"]),
                  }),
                ),
              },
            },
          },
          401: {
            description: "Bad request",
            content: {
              "application/json": {
                schema: resolver(object({ code: picklist(["invalid payload", "unauthorized"]) })),
              },
            },
          },
          409: {
            description: "Conflict",
            content: {
              "application/json": {
                schema: resolver(object({ code: literal("already started") })),
              },
            },
          },
          403: {
            description: "Forbidden",
            content: {
              "application/json": {
                schema: resolver(object({ code: picklist(["no organization", "no permission"]) })),
              },
            },
          },
          500: {
            description: "Credential not found",
            content: {
              "application/json": {
                schema: resolver(object({ code: literal("no credential") })),
              },
            },
          },
        },
      }),
      vValidator(
        "json",
        union([
          object({
            ...Application.entries,
            verify: object({ message: string(), signature: Hex, walletAddress: Address, chainId: number() }),
          }),
          object({
            key: string(),
            iv: string(),
            ciphertext: string(),
            tag: string(),
            verify: object({ message: string(), signature: Hex, walletAddress: Address, chainId: number() }),
          }),
        ]),
        validatorHook({ debug }),
      ),
      async (c) => {
        const payload = c.req.valid("json");
        const { message, signature, walletAddress: address } = payload.verify;

        try {
          if (!(await verifyMessage({ address, message, signature }))) return c.json({ code: "no permission" }, 403);
        } catch (error) {
          captureException(error, { level: "warning", fingerprint: ["bad-kyc-signature"] });
          return c.json({ code: "no permission" }, 403);
        }
        const account = await database.query.walletAddresses.findFirst({
          where: eq(walletAddresses.address, address),
          with: {
            user: {
              columns: { id: true },
              with: {
                members: {
                  columns: { role: true },
                  with: { organization: { columns: { id: true, role: true } } },
                },
              },
            },
          },
        });

        if (!account) return c.json({ code: "no account" }, 400);
        const member = account.user.members[0];
        if (!member) return c.json({ code: "no organization" }, 403);
        if (member.role !== "admin" && member.role !== "owner") return c.json({ code: "no permission" }, 403);
        if (member.organization.role !== "kyc") return c.json({ code: "no permission" }, 403);

        const { credentialId } = c.req.valid("cookie");
        const credential = await database.query.credentials.findFirst({
          columns: { id: true, account: true, otherPandaId: true, pandaId: true, salt: true },
          where: eq(credentials.id, credentialId),
        });
        if (!credential) return c.json({ code: "no credential" }, 500);
        if (tenant(credential.salt) === "business") {
          return c.json({ code: "not supported" }, 400);
        }
        setUser({ id: parse(Address, credential.account) });
        setContext("exa", { credential });

        const siweMessage = parseSiweMessage(payload.verify.message);

        if (siweMessage.domain !== new URL(origin(c.req.raw)).host) return c.json({ code: "no permission" }, 403);

        if (!siweMessage.chainId || !chains.has(siweMessage.chainId)) return c.json({ code: "bad chain" }, 400);

        const { verify, ...body } = payload;
        const hash =
          "ciphertext" in body
            ? sha256(Buffer.from(body.ciphertext, "base64"))
            : await canonicalize.then((serialize) => {
                const canon = serialize(body);
                if (!canon) throw new Error("bad body");
                return sha256(Buffer.from(canon, "utf8"));
              });

        if (
          siweMessage.statement !==
          `I apply for KYC approval on behalf of address ${parse(Address, credential.account)} with payload hash ${hash}`
        ) {
          return c.json({ code: "no permission" }, 403);
        }

        if (panda.applicant({ ...credential, source: member.organization.id })) {
          return c.json({ code: "already started" }, 409);
        }
        const issuer = panda.issuing(member.organization.id);

        try {
          const application = await panda.program(issuer).submitApplication(body);
          await database
            .update(credentials)
            .set({
              ...(issuer === home() ? { pandaId: application.id } : { otherPandaId: application.id }),
              source: member.organization.id,
            })
            .where(eq(credentials.id, credentialId));
          return c.json({ status: application.applicationStatus }, 200);
        } catch (error) {
          if (error instanceof ServiceError) {
            switch (error.status) {
              case 400:
                captureException(error, { level: "error" });
                return c.json({ code: "invalid encryption" }, 400);
              case 401:
                captureException(error, { level: "error" });
                return c.json({ code: "invalid payload" }, 401);
            }
          }
          throw error;
        }
      },
    )
    .patch(
      "/application",
      auth,
      honoOpenapi.describeRoute({
        summary: "Update KYC application",
        description: "Update the KYC application. A business account gets `400 not supported`.",
        tags: ["KYC"],
        responses: {
          200: {
            description: "KYC application updated successfully",
            content: {
              "application/json": {
                schema: resolver(object({ code: literal("ok") })),
              },
            },
          },
          400: {
            description: "Bad request",
            content: {
              "application/json": {
                schema: resolver(object({ code: picklist(["bad request", "not started", "not supported"]) })),
              },
            },
          },
          500: {
            description: "Credential not found",
            content: {
              "application/json": {
                schema: resolver(object({ code: literal("no credential") })),
              },
            },
          },
        },
      }),
      vValidator("json", ApplicationUpdate, validatorHook({ debug })),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");
        const payload = c.req.valid("json");
        const credential = await database.query.credentials.findFirst({
          columns: { id: true, account: true, otherPandaId: true, pandaId: true, salt: true, source: true },
          where: eq(credentials.id, credentialId),
        });
        if (!credential) return c.json({ code: "no credential" }, 500);
        if (tenant(credential.salt) === "business") {
          return c.json({ code: "not supported" }, 400);
        }
        setUser({ id: parse(Address, credential.account) });
        setContext("exa", { credential });
        const applicant = panda.applicant(credential);
        if (!applicant) {
          return c.json({ code: "not started" }, 400);
        }
        try {
          await panda.program(applicant.tenant).updateApplication(applicant.pandaId, payload);
        } catch (error) {
          if (error instanceof ServiceError && error.status === 400) {
            captureException(error, { level: "error" });
            return c.json({ code: "bad request" }, 400);
          }
          throw error;
        }
        return c.json({ code: "ok" }, 200);
      },
    )
    .get(
      "/application",
      auth,
      honoOpenapi.describeRoute({
        summary: "Get KYC application status",
        description: "Get the status of the KYC application. A business account gets `400 not supported`.",
        tags: ["KYC"],
        responses: {
          200: {
            description: "KYC application status",
            content: {
              "application/json": {
                schema: resolver(KYCStatusResponse),
              },
            },
          },
          400: {
            description: "Bad request",
            content: {
              "application/json": {
                schema: resolver(object({ code: picklist(["not started", "not supported"]) })),
              },
            },
          },
          500: {
            description: "Credential not found",
            content: {
              "application/json": {
                schema: resolver(object({ code: literal("no credential") })),
              },
            },
          },
        },
      }),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");
        const credential = await database.query.credentials.findFirst({
          columns: { id: true, account: true, otherPandaId: true, pandaId: true, salt: true, source: true },
          where: eq(credentials.id, credentialId),
        });
        if (!credential) return c.json({ code: "no credential" }, 500);
        if (tenant(credential.salt) === "business") {
          return c.json({ code: "not supported" }, 400);
        }
        setUser({ id: parse(Address, credential.account) });
        setContext("exa", { credential });
        const applicant = panda.applicant(credential);
        if (!applicant) {
          return c.json({ code: "not started" }, 400);
        }
        const status = await panda.program(applicant.tenant).getApplicationStatus(applicant.pandaId);
        return c.json(
          { code: "ok", status: status.applicationStatus, reason: status.applicationReason ?? "unknown" },
          200,
        );
      },
    );
}

async function isLegacy(
  credentialId: string,
  account: Address,
  factory: string,
  publicKey: Uint8Array<ArrayBuffer>,
  salt: string,
  persona: ReturnType<typeof createPersona>,
): Promise<boolean> {
  if (factory === exaAccountFactoryAddress) return false;
  return await startSpan({ name: "exa.kyc", op: "isLegacy" }, async () => {
    const installedPlugin = await publicClient.readContract({
      address: account,
      functionName: "getInstalledPlugins",
      abi: upgradeableModularAccountAbi,
      factory: parse(Address, factory),
      factoryData: accountInit({ ...decodePublicKey(publicKey), salt }),
    });
    if (installedPlugin.length === 0) return false;
    if (installedPlugin.includes(exaPluginAddress)) return false;
    const [legacyKYC, inquiry] = await Promise.all([
      persona.getInquiry(credentialId, CRYPTOMATE_TEMPLATE),
      persona.getInquiry(credentialId, PANDA_TEMPLATE),
    ]);

    return legacyKYC?.attributes.status === "approved" && !inquiry;
  });
}

async function payStatus(
  {
    id,
    otherPandaId,
    pandaId,
    salt,
  }: Pick<typeof credentials.$inferSelect, "id" | "otherPandaId" | "pandaId" | "salt">,
  country: string | undefined,
  manteca: Pick<ReturnType<typeof createManteca>, "getPayCountries">,
  persona: ReturnType<typeof createPersona>,
) {
  if (tenant(salt) === "business") return { code: "not supported" as const };
  if (!pandaId && !otherPandaId) return { code: "no kyc" as const };
  const [{ available, step }, inquiry] = await Promise.all([
    payAvailability(id, country, manteca, persona),
    persona.getLatestInquiry(id, PAY_TEMPLATE),
  ]);
  if (available) return { code: "ok" as const };
  if (!step) return { code: "not supported" as const };
  const status = inquiry?.attributes.status;
  if (status === "completed" || status === "needs_review" || syncing(inquiry)) return { code: "processing" as const };
  if (status === "declined" || (status === "failed" && !(await canRetry(id, PAY_TEMPLATE, persona)))) {
    return { code: "bad kyc" as const };
  }
  return { code: "not started" as const, inquiry };
}

export async function canRetry(credentialId: string, templateId: string, persona: ReturnType<typeof createPersona>) {
  const failed = await persona.getFailedInquiries(credentialId, templateId, MAX_FAILED_INQUIRIES);
  return failed.length < MAX_FAILED_INQUIRIES;
}

async function generateInquiryTokens(inquiryId: string, persona: ReturnType<typeof createPersona>) {
  getActiveSpan()?.setAttribute("exa.inquiryId", inquiryId);
  const { meta: sessionTokenMeta } = await persona.resumeInquiry(inquiryId);
  return { inquiryId, sessionToken: sessionTokenMeta["session-token"], type: "persona" };
}

function localize<T extends { params: Record<string, string> }>(link: null | T | undefined, lang?: "es") {
  if (!link) return;
  return lang ? { ...link, params: { ...link.params, lang } } : link;
}

function merge(account: Record<string, unknown> = {}, inquiry: Record<string, unknown> = {}) {
  const profile = { ...account };
  for (const [name, value] of Object.entries(inquiry)) {
    const field = name.replaceAll("-", "_");
    if (
      is(nullish(pipe(string(), trim(), maxLength(0))), profile[field]) &&
      !is(nullish(pipe(string(), trim(), maxLength(0))), value)
    )
      profile[field] = value;
  }
  return profile;
}

const BusinessFields = object({
  business_name: pipe(string(), trim(), minLength(1)),
  city_2: pipe(string(), trim(), minLength(1)),
  company_description: pipe(string(), trim(), minLength(1)),
  company_industry_naics: pipe(string(), trim(), minLength(1)),
  company_registration_number: pipe(string(), trim(), minLength(1)),
  company_tax_id: pipe(string(), trim(), minLength(1)),
  company_website: pipe(string(), trim(), minLength(1)),
  country_code_2: pipe(string(), trim(), minLength(1)),
  postal_code_2: pipe(string(), trim(), minLength(1)),
  street_1_2: pipe(string(), trim(), minLength(1)),
  street_2: optional(
    pipe(
      nullable(string()),
      transform((value) => {
        const trimmed = value?.trim();
        return trimmed === "" ? undefined : trimmed;
      }),
    ),
  ),
  subdivision_2: pipe(string(), trim(), minLength(1)),
});

const UboFields = object({
  birth_date: pipe(string(), trim(), minLength(1)),
  city: pipe(string(), trim(), minLength(1)),
  country_code: pipe(string(), trim(), minLength(1)),
  country_id: pipe(string(), trim(), minLength(1)),
  email: pipe(string(), trim(), minLength(1)),
  id: pipe(string(), trim(), minLength(1)),
  last_name: pipe(string(), trim(), minLength(1)),
  name: pipe(string(), trim(), minLength(1)),
  postal_code: pipe(string(), trim(), minLength(1)),
  street_1: pipe(string(), trim(), minLength(1)),
  street_2: optional(
    pipe(
      nullable(string()),
      transform((value) => {
        const trimmed = value?.trim();
        return trimmed === "" ? undefined : trimmed;
      }),
    ),
  ),
  subdivision: pipe(string(), trim(), minLength(1)),
});

function isBusinessScope(scope: string) {
  return scope === "business" || scope === "panda-business";
}
