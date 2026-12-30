import { renderToBuffer } from "@react-pdf/renderer";

import { vValidator } from "@hono/valibot-validator";
import {
  captureException,
  captureMessage,
  getActiveSpan,
  SEMANTIC_ATTRIBUTE_SENTRY_OP,
  setContext,
  setUser,
} from "@sentry/node";
import { and, eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import { v5 } from "uuid";
import {
  array,
  check,
  email,
  integer,
  ip,
  isoTimestamp,
  literal,
  looseObject,
  minLength,
  minValue,
  nonEmpty,
  nullable,
  nullish,
  number,
  object,
  optional,
  parse,
  picklist,
  pipe,
  safeParse,
  string,
  transform,
  trim,
  union,
} from "valibot";
import { bytesToHex } from "viem";

import domain from "@exactly/common/domain";
import { chains, isBase } from "@exactly/common/generated/chain";
import { CLASSIC_PRODUCT_ID } from "@exactly/common/panda";
import { Address } from "@exactly/common/validation";

import { cards, credentials } from "../database/schema";
import Declaration from "../utils/Declaration";
import { emit } from "../utils/events";
import { cardName } from "../utils/identity";
import issueCard from "../utils/issueCard";
import {
  ADDRESS_TEMPLATE,
  BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE,
  BUSINESS_TEMPLATE,
  CARD_LIMIT_CASE_TEMPLATE,
  CARD_LIMIT_TEMPLATE,
  CRYPTOMATE_TEMPLATE,
  DECLARATION_TEMPLATE,
  headerValidator,
  MANTECA_TEMPLATE_EXTRA_FIELDS,
  MANTECA_TEMPLATE_WITH_ID_CLASS,
  PANDA_BUSINESS_CHECKBOX_TEMPLATE,
  PANDA_TEMPLATE,
  PAY_TEMPLATE,
} from "../utils/persona";
import { tenant } from "../utils/segment";
import ServiceError from "../utils/ServiceError";
import validatorHook from "../utils/validatorHook";
import { name as creditName } from "../workers/credit/job";

import type * as schema from "../database/schema";
import type createPanda from "../utils/panda";
import type createPax from "../utils/pax";
import type createPersona from "../utils/persona";
import type createManteca from "../utils/ramps/manteca";
import type createSardine from "../utils/sardine";
import type createSegment from "../utils/segment";
import type createAllow from "../workers/allow/queue";
import type createCredit from "../workers/credit/queue";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";
import type { InferOutput } from "valibot";

const Session = pipe(
  object({
    type: literal("inquiry-session"),
    attributes: object({
      createdAt: pipe(string(), isoTimestamp()),
      startedAt: nullish(pipe(string(), isoTimestamp())),
      ipAddress: pipe(string(), ip()),
    }),
  }),
  transform((x) => {
    return {
      ...x,
      attributes: {
        createdAt: x.attributes.createdAt,
        startedAt: x.attributes.startedAt,
        IPAddress: x.attributes.ipAddress,
      },
    };
  }),
);

export default function hook({
  allow,
  credit,
  database,
  manteca,
  panda,
  pax,
  persona,
  personaWebhookSecret,
  redis,
  sardine,
  segment,
}: {
  allow: ReturnType<typeof createAllow>;
  credit: ReturnType<typeof createCredit>;
  database: NodePgDatabase<typeof schema>;
  manteca: ReturnType<typeof createManteca>;
  panda: ReturnType<typeof createPanda>;
  pax?: ReturnType<typeof createPax>;
  persona: ReturnType<typeof createPersona>;
  personaWebhookSecret: string;
  redis: Redis;
  sardine: ReturnType<typeof createSardine>;
  segment: ReturnType<typeof createSegment>;
}) {
  const app = new Hono().post(
    "/",
    headerValidator(personaWebhookSecret),
    vValidator(
      "json",
      object({
        data: object({
          id: string(),
          attributes: object({
            payload: union([
              pipe(
                object({
                  data: object({
                    id: string(),
                    attributes: object({
                      status: literal("approved"),
                      referenceId: string(),
                      note: nullish(string()),
                      startedAt: nullish(string()),
                      completedAt: nullish(string()),
                      decisionedAt: nullish(string()),
                      emailAddress: string(),
                      phoneNumber: string(),
                      birthdate: string(),
                      nameFirst: string(),
                      nameMiddle: nullable(string()),
                      nameLast: string(),
                      addressStreet1: string(),
                      addressStreet2: nullable(string()),
                      addressCity: string(),
                      addressSubdivision: string(),
                      addressSubdivisionAbbr: nullable(string()),
                      addressPostalCode: string(),
                      fields: pipe(
                        object({
                          accountPurpose: object({ value: string() }),
                          annualSalary: object({ value: nullable(string()) }),
                          annualSalaryRangesUs150000: optional(object({ value: optional(string()) })),
                          expectedMonthlyVolume: object({ value: nullable(string()) }),
                          inputSelect: object({ value: string() }),
                          monthlyPurchasesRange: optional(object({ value: string() })),
                          addressCountryCode: object({ value: string() }),
                          birthdate: object({ value: string() }),
                          identificationNumber: object({ value: string() }),
                          nameFirst: object({ value: string() }),
                          nameLast: object({ value: string() }),
                          emailAddress: object({ value: string() }),
                          phoneNumber: optional(object({ value: string() })),
                          identificationClass: object({ value: string() }),
                          currentGovernmentId: object({ value: object({ id: string() }) }),
                          selectedCountryCode: object({ value: string() }),
                        }),
                        check(
                          (fields) => !!fields.annualSalaryRangesUs150000?.value || !!fields.annualSalary.value,
                          "Either annualSalary or annualSalaryRangesUs150000 must have a value",
                        ),
                        check(
                          (fields) => !!fields.monthlyPurchasesRange?.value || !!fields.expectedMonthlyVolume.value,
                          "Either monthlyPurchasesRange or expectedMonthlyVolume must have a value",
                        ),
                      ),
                    }),
                    relationships: object({
                      inquiryTemplate: object({
                        data: object({
                          id: literal(PANDA_TEMPLATE),
                        }),
                      }),
                    }),
                  }),
                  included: pipe(
                    array(looseObject({ type: string() })),
                    minLength(1),
                    transform((incl) => {
                      return incl
                        .reduce<InferOutput<typeof Session>[]>((sessions, item) => {
                          const s = safeParse(Session, item);
                          if (s.success) return [...sessions, s.output];
                          return sessions;
                        }, [])
                        .toSorted(
                          (a, b) =>
                            Date.parse(a.attributes.startedAt ?? a.attributes.createdAt) -
                            Date.parse(b.attributes.startedAt ?? b.attributes.createdAt),
                        );
                    }),
                    minLength(1),
                  ),
                }),
                transform((payload) => {
                  if (payload.included.length === 0) throw new Error("no valid sessions");
                  const session = payload.included[0];
                  const latest = payload.included.at(-1);
                  if (!session || !latest) throw new Error("no valid session");

                  const annualSalary =
                    payload.data.attributes.fields.annualSalaryRangesUs150000?.value ??
                    payload.data.attributes.fields.annualSalary.value;
                  const expectedMonthlyVolume =
                    payload.data.attributes.fields.monthlyPurchasesRange?.value ??
                    payload.data.attributes.fields.expectedMonthlyVolume.value;

                  if (!expectedMonthlyVolume) throw new Error("no monthly volume");
                  if (!annualSalary) throw new Error("no annual salary");

                  return {
                    template: "panda" as const,
                    ...payload,
                    session,
                    latest,
                    annualSalary,
                    expectedMonthlyVolume,
                  };
                }),
              ),
              pipe(
                object({
                  data: object({
                    id: string(),
                    attributes: object({
                      status: literal("approved"),
                      referenceId: string(),
                      fields: object({
                        selectedCountryCode: object({ value: string() }),
                        currentGovernmentId1: object({ value: object({ id: string() }) }),
                        selectedIdClass1: object({ value: string() }),
                        identificationNumber: object({ value: string() }),
                      }),
                    }),
                    relationships: object({
                      inquiryTemplate: object({
                        data: object({
                          id: picklist([MANTECA_TEMPLATE_WITH_ID_CLASS, PAY_TEMPLATE]),
                        }),
                      }),
                    }),
                  }),
                }),
                transform((payload) => ({ template: "manteca" as const, ...payload })),
              ),
              pipe(
                object({
                  data: object({
                    type: literal("case"),
                    id: string(),
                    attributes: object({
                      status: picklist(["Approved", "Declined", "Open", "Pending"]),
                      fields: looseObject({
                        cardLimitUsd: optional(
                          object({ type: literal("integer"), value: nullable(pipe(number(), integer(), minValue(1))) }),
                        ),
                      }),
                    }),
                    relationships: object({
                      caseTemplate: object({ data: object({ id: literal(CARD_LIMIT_CASE_TEMPLATE) }) }),
                      inquiries: object({
                        data: array(object({ type: literal("inquiry"), id: string() })),
                      }),
                    }),
                  }),
                }),
                transform((payload) => ({ template: "cardLimit" as const, ...payload })),
              ),
              pipe(
                object({
                  data: object({
                    id: string(),
                    attributes: object({
                      status: string(),
                      referenceId: string(),
                      note: nullish(string()),
                      fields: object({
                        authUserEmail: object({ value: pipe(string(), email()) }),
                        authUserLastName: object({ value: pipe(string(), trim(), nonEmpty()) }),
                        authUserName: object({ value: pipe(string(), trim(), nonEmpty()) }),
                        weeklyCardLimit: optional(object({ value: nullable(pipe(number(), minValue(1))) })),
                      }),
                    }),
                    relationships: object({
                      inquiryTemplate: object({
                        data: object({ id: literal(BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE) }),
                      }),
                    }),
                  }),
                }),
                transform((payload) => ({ template: "representative" as const, ...payload })),
              ),
              pipe(
                object({
                  data: object({
                    id: string(),
                    attributes: object({
                      status: picklist(["completed", "declined", "expired", "failed", "needs_review"]),
                      referenceId: string(),
                    }),
                    relationships: object({
                      inquiryTemplate: object({
                        data: object({ id: picklist([MANTECA_TEMPLATE_WITH_ID_CLASS, PANDA_TEMPLATE, PAY_TEMPLATE]) }),
                      }),
                    }),
                  }),
                }),
                transform((payload) => ({ template: "status" as const, ...payload })),
              ),
              pipe(
                object({
                  data: object({
                    id: string(),
                    attributes: object({ status: string(), referenceId: string() }),
                    relationships: object({
                      inquiryTemplate: object({
                        data: object({
                          id: picklist([
                            BUSINESS_TEMPLATE,
                            MANTECA_TEMPLATE_EXTRA_FIELDS,
                            PANDA_BUSINESS_CHECKBOX_TEMPLATE,
                          ]),
                        }),
                      }),
                    }),
                  }),
                }),
                transform((payload) => ({ template: "status" as const, ...payload })),
              ),
              pipe(
                object({
                  data: object({
                    id: string(),
                    attributes: object({
                      status: literal("completed"),
                      referenceId: string(),
                      completedAt: pipe(string(), isoTimestamp()),
                      fields: object({
                        nameFirst: object({ value: pipe(string(), nonEmpty()) }),
                        nameLast: object({ value: pipe(string(), nonEmpty()) }),
                        identificationNumber: object({ value: pipe(string(), nonEmpty()) }),
                        fepStatus: object({ value: picklist(["no", "yes"]) }),
                        fepReason: optional(object({ value: nullish(string()) })),
                        fepReasonOther: optional(object({ value: nullish(string()) })),
                        fepStartDate: optional(object({ value: nullish(string()) })),
                      }),
                    }),
                    relationships: object({
                      inquiryTemplate: object({ data: object({ id: literal(DECLARATION_TEMPLATE) }) }),
                    }),
                  }),
                }),
                transform((payload) => ({ template: "declaration" as const, ...payload })),
              ),
              pipe(
                object({
                  data: object({
                    id: string(),
                    attributes: object({
                      status: picklist([
                        "approved",
                        "created",
                        "declined",
                        "expired",
                        "failed",
                        "needs_review",
                        "pending",
                      ]),
                      referenceId: string(),
                    }),
                    relationships: object({
                      inquiryTemplate: object({ data: object({ id: literal(DECLARATION_TEMPLATE) }) }),
                    }),
                  }),
                }),
                transform((payload) => ({ template: "ignored" as const, ...payload })),
              ),
              pipe(
                object({
                  data: object({
                    id: string(),
                    attributes: object({ status: string(), referenceId: string() }),
                    relationships: object({
                      inquiryTemplate: object({
                        data: object({
                          id: picklist([ADDRESS_TEMPLATE, CARD_LIMIT_TEMPLATE, CRYPTOMATE_TEMPLATE]),
                        }),
                      }),
                    }),
                  }),
                }),
                transform((payload) => ({ template: "ignored" as const, ...payload })),
              ),
            ]),
          }),
        }),
      }),
      validatorHook({ code: "bad persona", status: 200 }),
    ),
    async (c) => {
      const payload = c.req.valid("json").data.attributes.payload;

      if (payload.template === "ignored") return c.json({ code: "ok" }, 200);
      if (
        payload.template === "status" ||
        (payload.template === "representative" && (!isBase || payload.data.attributes.status !== "approved"))
      ) {
        getActiveSpan()?.setAttributes({
          [SEMANTIC_ATTRIBUTE_SENTRY_OP]: "persona.inquiry.status",
          "exa.inquiryId": payload.data.id,
          "persona.status": payload.data.attributes.status,
        });
        const credential = await database.query.credentials.findFirst({
          columns: { account: true, salt: true, source: true },
          where: eq(credentials.id, payload.data.attributes.referenceId),
        });
        if (credential) {
          const account = parse(Address, credential.account);
          emit(redis, account, "kyc");
          const flow = new Map<string, "kyb" | "representative" | "terms">([
            [BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE, "representative"],
            [BUSINESS_TEMPLATE, "kyb"],
            [PANDA_BUSINESS_CHECKBOX_TEMPLATE, "terms"],
          ]).get(payload.data.relationships.inquiryTemplate.data.id);
          if (flow && isBase) {
            segment.track({
              userId: account,
              event: "VerificationUpdated",
              messageId: v5(
                `https://exact.ly/persona-inquiry/${payload.data.id}/${payload.data.attributes.status}`,
                v5.URL,
              ),
              properties: {
                flow,
                source: credential.source,
                status: payload.data.attributes.status,
                tenant: tenant(credential.salt),
              },
            });
          }
        }
        return c.json({ code: "ok" }, 200);
      }
      if (payload.template === "declaration") {
        getActiveSpan()?.setAttributes({
          [SEMANTIC_ATTRIBUTE_SENTRY_OP]: "persona.inquiry.declaration",
          "exa.inquiryId": payload.data.id,
        });
        const { completedAt, fields, referenceId } = payload.data.attributes;
        const credential = await database.query.credentials.findFirst({
          columns: { account: true },
          where: eq(credentials.id, referenceId),
        });
        if (!credential) return c.json({ code: "no credential" }, 200);
        const account = parse(Address, credential.account);
        setUser({ id: account });
        await manteca.uploadDeclaration(
          account,
          new Uint8Array(
            await renderToBuffer(
              Declaration({
                document: fields.identificationNumber.value,
                name: `${fields.nameFirst.value} ${fields.nameLast.value}`,
                reason: fields.fepReason?.value === "Otra" ? fields.fepReasonOther?.value : fields.fepReason?.value, // cspell:ignore Otra
                signedAt: new Date(completedAt),
                since: fields.fepStartDate?.value,
                subject: fields.fepStatus.value === "yes",
              }),
            ),
          ),
        );
        emit(redis, account, "ramp");
        return c.json({ code: "ok" }, 200);
      }
      if (payload.template === "cardLimit") {
        getActiveSpan()?.setAttribute(SEMANTIC_ATTRIBUTE_SENTRY_OP, "persona.case.card-limit");
        if (payload.data.attributes.status !== "Approved") return c.json({ code: "ok" }, 200);
        const eventLimitUsd = payload.data.attributes.fields.cardLimitUsd?.value;
        if (eventLimitUsd == null) return c.json({ code: "no limit" }, 200);
        const inquiryId = payload.data.relationships.inquiries.data[0]?.id;
        if (!inquiryId) return c.json({ code: "no inquiry" }, 200);
        const { "reference-id": referenceId, note } = await persona
          .getInquiryById(inquiryId)
          .then((r) => r.data.attributes);
        const credential = await database.query.credentials.findFirst({
          columns: { pandaId: true },
          where: eq(credentials.id, referenceId),
          with: {
            cards: {
              columns: { id: true },
              where: and(inArray(cards.status, ["ACTIVE", "FROZEN"]), eq(cards.tenant, isBase ? "BASE" : "OP")),
              limit: 1,
            },
          },
        });
        if (!credential) {
          if (note && note !== domain) return c.json({ code: "other domain" }, 200);
          captureException(new Error("no credential"), { level: "error", contexts: { credential: { referenceId } } });
          return c.json({ code: "ok" }, 200);
        }
        const cases = await persona.getCardLimitCases(referenceId);
        const current = cases.find(({ id }) => id === payload.data.id)?.attributes;
        if (current && current.status !== "Approved") {
          captureMessage("card limit case no longer approved", {
            level: "warning",
            contexts: { cardLimitCase: { caseId: payload.data.id } },
          });
          return c.json({ code: "ok" }, 200);
        }
        if (!current?.fields["card-limit-usd"]) {
          captureException(new Error(current ? "invalid card limit" : "card limit case not listed"), {
            level: "error",
            contexts: { cardLimitCase: { caseId: payload.data.id } },
          });
        }
        const latest = cases
          .filter(({ attributes }) => attributes.status === "Approved")
          .map(({ id, attributes: { fields, ...attributes } }) => ({
            decidedAt: Date.parse(attributes["resolved-at"] ?? attributes["created-at"]),
            limitUsd: (fields["card-limit-usd"] ?? { value: id === payload.data.id ? eventLimitUsd : null }).value,
          }))
          .filter(({ limitUsd }) => limitUsd)
          .toSorted((a, b) => b.decidedAt - a.decidedAt)[0];
        const limitUsd = current ? latest?.limitUsd : eventLimitUsd;
        if (limitUsd == null) {
          captureMessage("approved card limit case without limit", {
            level: "warning",
            contexts: { cardLimitCase: { caseId: payload.data.id } },
          });
          return c.json({ code: "no limit" }, 200);
        }
        await persona.updateCardLimit(referenceId, limitUsd).catch((error: unknown) => {
          captureException(error, {
            level: "error",
            contexts: {
              cardLimitDrift: {
                referenceId,
                limitUsd,
                pandaId: credential.pandaId ?? null,
                cardId: credential.cards[0]?.id ?? null,
              },
            },
          });
          throw error;
        });
        if (credential.pandaId && credential.cards[0]) {
          await panda
            .updateCard({
              id: credential.cards[0].id,
              limit: { amount: limitUsd * 100, frequency: "per7DayPeriod" },
            })
            .catch((error: unknown) => {
              captureException(error, {
                level: "error",
                contexts: {
                  cardLimitDrift: {
                    referenceId,
                    limitUsd,
                    pandaId: credential.pandaId,
                    cardId: credential.cards[0]?.id ?? null,
                  },
                },
              });
              throw error;
            });
        }
        return c.json({ code: "ok" }, 200);
      }
      if (payload.template === "manteca") {
        getActiveSpan()?.setAttribute(
          SEMANTIC_ATTRIBUTE_SENTRY_OP,
          payload.data.relationships.inquiryTemplate.data.id === PAY_TEMPLATE
            ? "persona.inquiry.pay"
            : "persona.inquiry.manteca",
        );
        await persona.addDocument(payload.data.attributes.referenceId, {
          id_class: { value: payload.data.attributes.fields.selectedIdClass1.value },
          id_number: { value: payload.data.attributes.fields.identificationNumber.value },
          id_issuing_country: { value: payload.data.attributes.fields.selectedCountryCode.value },
          id_document_id: { value: payload.data.attributes.fields.currentGovernmentId1.value.id },
        });
        const credential = await database.query.credentials.findFirst({
          columns: { account: true },
          where: eq(credentials.id, payload.data.attributes.referenceId),
        });
        if (credential) emit(redis, parse(Address, credential.account), "kyc");
        return c.json({ code: "ok" }, 200);
      }
      if (payload.template === "representative") {
        getActiveSpan()?.setAttribute(SEMANTIC_ATTRIBUTE_SENTRY_OP, "persona.inquiry.representative");
        const { referenceId, note } = payload.data.attributes;
        const credential = await database.query.credentials.findFirst({
          columns: { account: true, factory: true, pandaId: true, publicKey: true, salt: true, source: true },
          where: eq(credentials.id, referenceId),
          with: {
            cards: {
              columns: { id: true },
              where: and(inArray(cards.status, ["ACTIVE", "FROZEN"]), eq(cards.tenant, "BASE")),
            },
          },
        });
        if (!credential) {
          if (note && note !== domain) return c.json({ code: "other domain" }, 200);
          captureException(new Error("no credential"), { level: "error", contexts: { credential: { referenceId } } });
          return c.json({ code: "no credential" }, 200);
        }
        if (tenant(credential.salt) !== "business") {
          captureMessage("representative inquiry on personal credential", {
            level: "warning",
            contexts: { credential: { referenceId } },
          });
          return c.json({ code: "not business" }, 200);
        }
        const account = parse(Address, credential.account);
        setUser({ id: account });
        segment.track({
          userId: account,
          event: "VerificationUpdated",
          messageId: v5(
            `https://exact.ly/persona-inquiry/${payload.data.id}/${payload.data.attributes.status}`,
            v5.URL,
          ),
          properties: {
            flow: "representative",
            source: credential.source,
            status: payload.data.attributes.status,
            tenant: tenant(credential.salt),
          },
        });
        try {
          if (credential.cards.length > 0) return c.json({ code: "already created" }, 200);
          const application = await panda.getCompanyApplication(referenceId);
          if (application?.applicationStatus !== "approved") return c.json({ code: "not approved" }, 200);
          const pandaId: string =
            credential.pandaId ??
            (await panda
              .getCompanyUsers(application.id)
              .then((users) =>
                users.find(({ walletAddress }) => walletAddress && parse(Address, walletAddress) === account),
              )
              .then((user) => {
                if (!user) throw new Error("company user not found");
                return database
                  .update(credentials)
                  .set({ pandaId: user.id })
                  .where(eq(credentials.id, referenceId))
                  .then(() => user.id);
              }));
          await Promise.all(
            [...chains.keys()].map((chainId) =>
              allow.enqueue({
                account,
                chainId,
                factory: parse(Address, credential.factory),
                publicKey: bytesToHex(credential.publicKey),
                salt: parse(Address, credential.salt),
                source: credential.source,
              }),
            ),
          );
          const { value: mail } = payload.data.attributes.fields.authUserEmail;
          try {
            const holder = await panda.getCompanyUsers(application.id, { email: mail }).then(async (users) => {
              const user = users.find((companyUser) => companyUser.email?.toLowerCase() === mail.toLowerCase());
              if (user?.address) return user;
              const { address } = await panda.getCompany(application.id);
              if (user) return panda.updateCompanyUser(user.id, address);
              return panda.createCompanyUser(
                application.id,
                {
                  address,
                  email: mail,
                  firstName: payload.data.attributes.fields.authUserName.value,
                  lastName: payload.data.attributes.fields.authUserLastName.value,
                },
                c.req.valid("json").data.id,
              );
            });
            await issueCard({
              credentialId: referenceId,
              database,
              holder: holder.id,
              idempotencyKey: c.req.valid("json").data.id,
              panda,
              productId: CLASSIC_PRODUCT_ID,
              details: () => ({
                limit:
                  payload.data.attributes.fields.weeklyCardLimit?.value == null
                    ? undefined
                    : Math.round(payload.data.attributes.fields.weeklyCardLimit.value * 100),
                name: () =>
                  cardName(
                    {
                      first: payload.data.attributes.fields.authUserName.value,
                      last: payload.data.attributes.fields.authUserLastName.value,
                    },
                    holder.address?.countryCode ?? application.address?.countryCode ?? "",
                  ),
              }),
            });
            await credit.enqueue(account).catch((error: unknown) =>
              captureException(error, {
                level: "error",
                tags: { queue: creditName, job: creditName },
                extra: { account },
              }),
            );
            return c.json({ code: "ok" }, 200);
          } catch (error) {
            if (
              error instanceof ServiceError &&
              error.status === 400 &&
              error.message.includes("maximum number of cards allowed")
            ) {
              captureException(error, {
                level: "warning",
                fingerprint: ["card-limit-reached"],
                extra: { referenceId, pandaId },
              });
              return c.json({ code: "card limit reached" }, 200);
            }
            throw error;
          }
        } finally {
          emit(redis, account, "kyc");
        }
      }

      getActiveSpan()?.setAttribute(SEMANTIC_ATTRIBUTE_SENTRY_OP, "persona.inquiry");
      const {
        data: { id: personaShareToken, attributes },
        included,
        session,
        latest,
        annualSalary,
        expectedMonthlyVolume,
      } = payload;
      const { referenceId, note, fields } = attributes;

      const credential = await database.query.credentials.findFirst({
        columns: { account: true, factory: true, pandaId: true, publicKey: true, salt: true, source: true },
        where: eq(credentials.id, referenceId),
      });
      if (!credential) {
        if (note && note !== domain) return c.json({ code: "other domain" }, 200);
        captureException(new Error("no credential"), { level: "error", contexts: { credential: { referenceId } } });
        getActiveSpan()?.setAttribute(SEMANTIC_ATTRIBUTE_SENTRY_OP, "persona.inquiry.no-credential");
        return c.json({ code: "no credential" }, 200);
      }
      if (tenant(credential.salt) === "business") {
        captureMessage("personal inquiry on business credential", {
          level: "warning",
          contexts: { credential: { referenceId } },
        });
        getActiveSpan()?.setAttribute(SEMANTIC_ATTRIBUTE_SENTRY_OP, "persona.inquiry.business");
        return c.json({ code: "not personal" }, 200);
      }
      setUser({ id: credential.account });
      const completed = Date.parse(attributes.completedAt ?? "");
      const decisioned = Date.parse(attributes.decisionedAt ?? "");
      getActiveSpan()?.setAttributes({
        "exa.inquiryId": personaShareToken,
        "persona.inquiry.seconds": (completed - Date.parse(attributes.startedAt ?? "")) / 1000 || undefined,
        "persona.review.seconds": (decisioned - completed) / 1000 || undefined,
        "persona.hook.seconds": (Date.now() - decisioned) / 1000 || undefined,
      });

      const account = safeParse(Address, credential.account);
      async function enqueueAllow(current: NonNullable<typeof credential>) {
        if (account.success)
          await Promise.all(
            [...chains.keys()].map((chainId) =>
              allow.enqueue({
                account: account.output,
                chainId,
                factory: parse(Address, current.factory),
                publicKey: bytesToHex(current.publicKey),
                salt: parse(Address, current.salt),
                source: current.source,
              }),
            ),
          );
      }
      if (credential.pandaId) {
        await enqueueAllow(credential);
        if (account.success) emit(redis, account.output, "kyc");
        getActiveSpan()?.setAttribute(SEMANTIC_ATTRIBUTE_SENTRY_OP, "persona.inquiry.already-created");
        return c.json({ code: "already created" }, 200);
      }

      const risk = await sardine
        .customer({
          flow: { name: "inquiry.approved", type: "onboarding" },
          checkpoints: ["customer", "onboarding"],
          customer: {
            id: referenceId,
            type: "customer",
            firstName: attributes.nameFirst,
            lastName: attributes.nameLast,
            income: {
              amount:
                { " < US$ 30.000": 30_000, "US$ 30.000 - US$ 70.000": 70_000, "US$ 70.000 - US$ 150.000": 150_000 }[
                  annualSalary
                ] ?? 300_000,
              currencyCode: "USD",
            },
            address: {
              street1: attributes.addressStreet1,
              city: attributes.addressCity,
              postalCode: attributes.addressPostalCode,
              countryCode: fields.addressCountryCode.value,
              ...(attributes.addressStreet2 && { street2: attributes.addressStreet2 }),
              ...(attributes.addressSubdivisionAbbr && { regionCode: attributes.addressSubdivisionAbbr }),
            },
            phone: attributes.phoneNumber.replaceAll(" ", ""),
            emailAddress: attributes.emailAddress,
            dateOfBirth: attributes.birthdate,
            tags: [
              {
                name: "expected_monthly_volume",
                value:
                  { " < US$ 3000": 3000, "US$ 3.000 - US$ 7.000": 7000, "US$ 7.000 - US$ 15.000": 15_000 }[
                    expectedMonthlyVolume
                  ] ?? 30_000,
                type: "int",
              },
              {
                name: "source",
                value: "EXA",
                type: "string",
              },
            ],
            ...(attributes.nameMiddle && { middleName: attributes.nameMiddle }),
          },
          device: { ip: latest.attributes.IPAddress },
          customString: { kycStartIP: session.attributes.IPAddress },
          customNumber: {
            kycIPSessions: included.length,
            kycIPs: new Set(included.map(({ attributes: { IPAddress } }) => IPAddress)).size,
          },
        })
        .catch((error: unknown) => {
          captureException(error, { level: "error" });
        });

      if (risk) {
        getActiveSpan()?.setAttributes({ "exa.risk": risk.level, "exa.score": risk.customer?.score });
        if (risk.level === "very_high") {
          if (account.success) emit(redis, account.output, "kyc");
          return c.json({ code: "very high risk" }, 200);
        }
      }

      await enqueueAllow(credential);

      // TODO implement error handling to return 200 if event should not be retried
      const { id } = await panda.createUser(
        {
          accountPurpose: fields.accountPurpose.value,
          annualSalary,
          expectedMonthlyVolume,
          ipAddress: session.attributes.IPAddress,
          isTermsOfServiceAccepted: true,
          occupation: fields.inputSelect.value,
          personaShareToken,
        },
        c.req.valid("json").data.id,
      );

      await database.update(credentials).set({ pandaId: id }).where(eq(credentials.id, referenceId));

      getActiveSpan()?.setAttributes({ "exa.pandaId": id });
      setContext("persona", { inquiryId: personaShareToken, pandaId: id });

      if (account.success) {
        pax
          ?.addCapita({
            birthdate: fields.birthdate.value,
            document: fields.identificationNumber.value,
            firstName: fields.nameFirst.value,
            lastName: fields.nameLast.value,
            email: fields.emailAddress.value,
            phone: fields.phoneNumber?.value ?? "",
            internalId: pax.deriveAssociateId(account.output),
            product: "travel insurance",
          })
          .catch((error: unknown) => {
            captureException(error, { level: "error", extra: { pandaId: id, referenceId } });
          });
      } else {
        captureException(new Error("invalid account address"), {
          extra: { pandaId: id, referenceId, account: credential.account },
          level: "error",
        });
      }
      persona
        .addDocument(referenceId, {
          id_class: { value: fields.identificationClass.value },
          id_number: { value: fields.identificationNumber.value },
          id_issuing_country: { value: fields.selectedCountryCode.value },
          id_document_id: { value: fields.currentGovernmentId.value.id },
        })
        .catch((error: unknown) => {
          captureException(error, { level: "fatal", extra: { referenceId } });
        })
        .finally(() => {
          if (account.success) emit(redis, account.output, "kyc");
        });

      return c.json({ id }, 200);
    },
  );
  return { app, ready: Promise.resolve() };
}
