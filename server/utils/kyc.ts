import { captureException, startSpan } from "@sentry/node";
import { SQL } from "drizzle-orm";
import { is, maxLength, nullish, parse, pipe, regex, safeParse, string, toUpperCase, trim } from "valibot";

import accountInit from "@exactly/common/accountInit";
import {
  exaAccountFactoryAddress,
  exaPluginAddress,
  upgradeableModularAccountAbi,
} from "@exactly/common/generated/chain";
import { business } from "@exactly/common/tenants";
import { Address } from "@exactly/common/validation";

import decodePublicKey from "./decodePublicKey";
import { emitLatest } from "./events";
import {
  BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE,
  BUSINESS_TEMPLATE,
  CRYPTOMATE_TEMPLATE,
  PANDA_BUSINESS_CHECKBOX_TEMPLATE,
  PANDA_TEMPLATE,
  syncing,
} from "./persona";
import publicClient from "./publicClient";

import type createPanda from "./panda";
import type createPersona from "./persona";
import type * as schema from "../database/schema";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";

export const MAX_FAILED_INQUIRIES = 3;

export const businessSteps = [
  ["terms", PANDA_BUSINESS_CHECKBOX_TEMPLATE],
  ["representative", BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE],
] as const;

export const scopes = ["basic", "bridge", "business", "cardLimit", "manteca", "panda", "panda-business"] as const;

export default async function getKYC(
  scope: (typeof scopes)[number],
  credential: {
    account: string;
    factory: string;
    id: string;
    pandaId: null | string;
    publicKey: Uint8Array<ArrayBuffer>;
    salt: string;
  },
  {
    panda,
    persona,
  }: {
    panda: Pick<ReturnType<typeof createPanda>, "getCompanyApplication">;
    persona: ReturnType<typeof createPersona>;
  },
  { lang, withCountry }: { lang?: "es"; withCountry?: boolean } = {},
) {
  const account = parse(Address, credential.account);
  let country: string | undefined;
  function reply<const B, const S extends 200 | 400>(body: B, status: S) {
    return { body, country, status };
  }
  if (scope === "panda" || scope === "panda-business") {
    const application = await panda.getCompanyApplication(credential.id);
    if (!application) return reply({ code: "not started" }, 400);
    const status = application.applicationStatus ?? "unknown";
    const code =
      status === "approved"
        ? "ok"
        : status === "denied" || status === "locked" || status === "canceled"
          ? "bad kyb"
          : "processing";
    const state = {
      completionLink: localize(application.applicationCompletionLink, lang),
      reason: application.applicationReason ?? "unknown",
      status,
      verificationLink: localize(application.applicationExternalVerificationLink, lang),
    };
    if (code === "bad kyb") return reply({ ...state, code }, 400);
    if (code === "processing") return reply({ ...state, code }, 200);
    for (const [step, template] of businessSteps) {
      const inquiry = await persona.getInquiry(credential.id, template);
      if (!inquiry) return reply({ code: step }, 400);
      switch (inquiry.attributes.status) {
        case "approved":
          break;
        case "created":
        case "pending":
        case "expired":
          return reply({ code: step }, 400);
        case "completed":
        case "needs_review":
          return reply({ code: "processing" }, 400);
        case "failed":
        case "declined":
          return reply({ code: "bad kyc" }, 400);
        default:
          throw new Error("unknown inquiry status");
      }
    }
    return reply({ ...state, code }, 200);
  }

  if (scope === "cardLimit") {
    const unknownAccount = withCountry
      ? await persona.getUnknownAccount(credential.id).catch((error: unknown): undefined => {
          captureException(error, {
            level: "error",
            contexts: { details: { credentialId: credential.id, scope: "cardLimit" } },
          });
        })
      : undefined;
    const countryCode = unknownAccount?.data[0]?.attributes["country-code"];
    if (countryCode) country = countryCode;
    const cardLimit = await persona.getCardLimitStatus(credential.id, unknownAccount);

    switch (cardLimit.status) {
      case "resolved":
        return reply({ code: "ok" }, 200);
      case "noTemplate":
        return reply({ code: "no kyc" }, 400);
      case "noInquiry":
      case "created":
      case "pending":
      case "expired":
        return reply({ code: "not started" }, 400);
      case "approved":
      case "completed":
      case "needs_review":
        return reply({ code: "processing" }, 400);
      case "failed":
      case "declined":
        return reply({ code: "bad kyc" }, 400);
      default:
        throw new Error("unknown inquiry status");
    }
  }

  if (scope === "basic" && credential.pandaId) {
    if (withCountry) {
      const unknownAccount = await persona.getUnknownAccount(credential.id).catch((error: unknown) => {
        captureException(error, { level: "error", contexts: { details: { credentialId: credential.id, scope } } });
      });
      const countryCode = unknownAccount?.data[0]?.attributes["country-code"];
      if (countryCode) country = countryCode;
    }
    return reply({ code: "ok", legacy: "ok" }, 200);
  }

  if (await isLegacy(credential.id, account, credential.factory, credential.publicKey, credential.salt, persona)) {
    return reply({ code: "legacy kyc", legacy: "legacy kyc" }, 200);
  }

  const unknownAccount =
    scope !== "business" && withCountry ? await persona.getUnknownAccount(credential.id) : undefined;
  let inquiryTemplateId: Awaited<ReturnType<(typeof persona)["getPendingInquiryTemplate"]>>;
  try {
    inquiryTemplateId = unknownAccount
      ? await persona.evaluateAccount(unknownAccount, scope)
      : await persona.getPendingInquiryTemplate(credential.id, scope);
  } catch (error: unknown) {
    if (error instanceof Error && error.message === "not supported") {
      return reply({ code: "not supported" }, 400);
    }
    throw error;
  }
  if (!inquiryTemplateId) {
    const countryCode =
      scope === "business"
        ? withCountry &&
          (await Promise.all([
            persona.getAccount(credential.id, scope),
            persona.getInquiry(credential.id, BUSINESS_TEMPLATE),
          ])
            .then(([personaAccount, inquiry]) => {
              const result = safeParse(
                pipe(string(), trim(), toUpperCase(), regex(/^[A-Z]{2}$/)),
                merge(personaAccount?.attributes.fields, inquiry?.attributes.fields).country_code_2,
              );
              return result.success ? result.output : undefined;
            })
            .catch((error: unknown) => {
              captureException(error, {
                level: "error",
                contexts: { details: { credentialId: credential.id, scope } },
              });
            }))
        : unknownAccount?.data[0]?.attributes["country-code"];
    if (countryCode) country = countryCode;
    return reply({ code: "ok", legacy: "ok" }, 200);
  }
  const inquiry = await persona.getInquiry(credential.id, inquiryTemplateId);
  if (
    !inquiry ||
    (inquiry.attributes.status === "failed" &&
      scope !== "business" &&
      (await canRetry(credential.id, inquiryTemplateId, persona)))
  ) {
    return reply({ code: "not started", legacy: "kyc not started" }, 400);
  }
  switch (inquiry.attributes.status) {
    case "approved":
      if (!syncing(inquiry)) {
        captureException(new Error("inquiry approved but account not updated"), {
          level: "error",
          contexts: { inquiry: { templateId: inquiryTemplateId, referenceId: credential.id } },
        });
      }
      return reply({ code: "ok", legacy: "ok" }, 200);
    case "created":
    case "pending":
    case "expired":
      return reply({ code: "not started", legacy: "kyc not started" }, 400);
    case "completed":
    case "needs_review":
      return reply({ code: "processing", legacy: "kyc not approved" }, 400);
    case "failed":
    case "declined":
      return reply({ code: "bad kyc", legacy: "kyc not approved" }, 400);
    default:
      throw new Error("unknown inquiry status");
  }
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

export async function canRetry(credentialId: string, templateId: string, persona: ReturnType<typeof createPersona>) {
  const failed = await persona.getFailedInquiries(credentialId, templateId, MAX_FAILED_INQUIRIES);
  return failed.length < MAX_FAILED_INQUIRIES;
}

export function localize<T extends { params: Record<string, string> }>(link: null | T | undefined, lang?: "es") {
  if (!link) return;
  return lang ? { ...link, params: { ...link.params, lang } } : link;
}

export function merge(account: Record<string, unknown> = {}, inquiry: Record<string, unknown> = {}) {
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

export function publishKYC(
  database: NodePgDatabase<typeof schema>,
  redis: Redis,
  providers: Parameters<typeof getKYC>[2],
  target: Parameters<typeof getKYC>[1] | SQL,
) {
  (target instanceof SQL
    ? database.query.credentials.findFirst({
        columns: { account: true, factory: true, id: true, pandaId: true, publicKey: true, salt: true },
        where: target,
      })
    : Promise.resolve(target)
  )
    .then((credential) => {
      if (!credential) return;
      const account = safeParse(Address, credential.account);
      if (!account.success) return;
      return emitLatest(redis, account.output, "kyc", "status", () =>
        parse(Address, credential.salt) === business
          ? Promise.all([
              getKYC("business", credential, providers, { withCountry: true }),
              getKYC("panda", credential, providers),
            ]).then(([company, application]) => ({
              business: { code: company.body.code },
              country: company.country,
              panda: application.body,
            }))
          : getKYC("basic", credential, providers, { withCountry: true }).then(({ body, country }) => ({
              basic: { code: body.code },
              country,
            })),
      );
    })
    .catch((error: unknown) => captureException(error, { level: "error" }));
}
