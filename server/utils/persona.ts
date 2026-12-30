import { vValidator } from "@hono/valibot-validator";
import { captureEvent, setContext } from "@sentry/core";
import { captureException } from "@sentry/node";
import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "node:process";
import {
  array,
  boolean,
  fallback,
  flatten,
  integer,
  is,
  isoTimestamp,
  literal,
  looseObject,
  minValue,
  nullable,
  nullish,
  number,
  object,
  optional,
  picklist,
  pipe,
  record,
  safeParse,
  string,
  transform,
  unknown,
  ValiError,
  type BaseIssue,
  type BaseSchema,
  type InferOutput,
  type IssuePathItem,
} from "valibot";
import { baseSepolia, optimismSepolia } from "viem/chains";

import domain from "@exactly/common/domain";
import chain from "@exactly/common/generated/chain";

import appOrigin from "./appOrigin";
import ServiceError from "./ServiceError";

export const CARD_LIMIT_CASE_TEMPLATE = "ctmpl_5cCoj56PD6NpsX3H3ZoMynZVfXbF"; // cspell:ignore ctmpl_5cCoj56PD6NpsX3H3ZoMynZVfXbF
export const CARD_LIMIT_TEMPLATE = "itmpl_HSA4M3SwiH2wiWVpvFn4ny1kPws2"; // cspell:ignore itmpl_HSA4M3SwiH2wiWVpvFn4ny1kPws2
export const CRYPTOMATE_TEMPLATE = "itmpl_8uim4FvD5P3kFpKHX37CW817";
export const PANDA_TEMPLATE = "itmpl_1igCJVqgf3xuzqKYD87HrSaDavU2";
export const BUSINESS_TEMPLATE = "itmpl_AWN3X1RWCb3p8frTdiMmi8Y3mxRjNE";
export const BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE = "itmpl_AWN3X1Rf5Qg7tHSAsT6toxZbCGenVo";
export const PANDA_BUSINESS_CHECKBOX_TEMPLATE = "itmpl_AWN3X1RFC36VkwnvPJzMF26DUMwmjV";
export const MANTECA_TEMPLATE_EXTRA_FIELDS = "itmpl_gjYZshv7bc1DK8DNL8YYTQ1muejo";
export const MANTECA_TEMPLATE_WITH_ID_CLASS = "itmpl_TjaqJdQYkht17v645zNFUfkaWNan";
export const DECLARATION_TEMPLATE = "itmpl_AWN3X1RvTdimMZMeoKP5ezEvV4yC5J";
export const ADDRESS_TEMPLATE = "itmpl_FTHNSXqJjoMvUTBc85QECGHogrZx";
export const PAY_TEMPLATE = "itmpl_AWN3X1RgpHX9XdMybSZJcZuHopa9uh";

const PERSONA_API_VERSION = "2023-01-05";

export default function persona(key: string, url: string) {
  return {
    addDocument,
    createDeclaration,
    createInquiry,
    evaluateAccount,
    getAccount,
    getAccounts,
    getCardLimitCases,
    getCardLimitStatus,
    getDocument,
    getDocumentForBridge,
    getDocumentForManteca,
    getFailedInquiries,
    getInquiry,
    getInquiryById,
    getLatestInquiry,
    getPendingInquiryTemplate,
    getUnknownAccount,
    getValidDocumentForManteca,
    resumeInquiry,
    searchAccounts,
    updateCardLimit,
  };

  async function addDocument(referenceId: string, identityDocument: InferOutput<typeof IdentityDocument>) {
    const account = await getAccount(referenceId, "document");
    if (!account) throw new Error("account not found");
    const existingDocument = account.attributes.fields.documents.value.find(
      (document) => document.value.id_document_id.value === identityDocument.id_document_id.value,
    );
    if (existingDocument) {
      captureEvent({ message: "document-already-exists", contexts: { id: existingDocument.value.id_document_id } });
      return;
    }
    return request(
      object({ data: object({ id: string() }) }),
      `/accounts/${account.id}`,
      {
        data: {
          attributes: {
            fields: {
              documents: [
                ...account.attributes.fields.documents.value.map((document) => ({
                  id_class: document.value.id_class.value,
                  id_number: document.value.id_number.value,
                  id_issuing_country: document.value.id_issuing_country.value,
                  id_document_id: document.value.id_document_id.value,
                })),
                {
                  id_class: identityDocument.id_class.value,
                  id_number: identityDocument.id_number.value,
                  id_issuing_country: identityDocument.id_issuing_country.value,
                  id_document_id: identityDocument.id_document_id.value,
                },
              ],
            },
          },
        },
      },
      "PATCH",
      10_000,
    );
  }
  async function createDeclaration(referenceId: string, reason?: string, idempotencyKey?: string) {
    const account = await getAccount(referenceId, "pay");
    if (!account) throw new Error("account not found");
    const { documents, name, tin } = account.attributes.fields;
    return createInquiry(
      referenceId,
      DECLARATION_TEMPLATE,
      undefined,
      {
        "name-first": name.value.first.value,
        "name-last": name.value.last.value,
        "identification-number":
          documents.value.findLast(
            ({ value }) => value.id_class.value === "id" && value.id_issuing_country.value === "AR",
          )?.value.id_number.value ??
          /^(?=\d{11}$)\d{2}0?(\d+)\d$/.exec(tin?.value?.replaceAll(/\D/g, "") ?? "")?.[1] ??
          "",
        "rejection-reason": reason ?? "",
      },
      idempotencyKey,
    );
  }
  function createInquiry(
    referenceId: string,
    templateId: string,
    redirectURI?: string,
    fields?: Record<string, string>,
    idempotencyKey?: string,
  ) {
    const create = () =>
      request(
        CreateInquiryResponse,
        "/inquiries",
        {
          data: {
            attributes: {
              "inquiry-template-id": templateId,
              "redirect-uri": `${redirectURI ?? appOrigin}/card`,
              note: domain,
              ...(fields && { fields }),
            },
          },
          meta: { "auto-create-account": true, "auto-create-account-reference-id": referenceId },
        },
        "POST",
        10_000,
        idempotencyKey === undefined ? {} : { "Idempotency-Key": idempotencyKey },
      );
    if (idempotencyKey === undefined) return create();
    return create().catch(async (error: unknown) => {
      if (!(error instanceof Error && error.name === "TimeoutError")) throw error;
      const inquiry = await create().catch((retryError: unknown) => {
        throw retryError instanceof ServiceError && (retryError.status === 400 || retryError.status >= 500)
          ? error
          : retryError;
      });
      captureException(error, { level: "warning", fingerprint: ["{{ default }}", "persona.retry"] });
      return inquiry;
    });
  }
  async function evaluateAccount(
    unknownAccount: InferOutput<typeof UnknownAccount>,
    scope: AccountScope,
  ): Promise<
    | typeof BUSINESS_TEMPLATE
    | typeof CARD_LIMIT_TEMPLATE
    | typeof MANTECA_TEMPLATE_EXTRA_FIELDS
    | typeof MANTECA_TEMPLATE_WITH_ID_CLASS
    | typeof PANDA_TEMPLATE
    | undefined
  > {
    switch (scope) {
      case "business": {
        const account = unknownAccount.data[0];
        if (!account) return BUSINESS_TEMPLATE;
        const { data } = await request(
          GetInquiriesResponse,
          `/inquiries?page[size]=1&filter[account-id]=${account.id}&filter[inquiry-template-id]=${BUSINESS_TEMPLATE}&filter[status]=approved`,
          undefined,
          "GET",
          10_000,
        );
        return data[0] ? undefined : BUSINESS_TEMPLATE;
      }
      case "document":
      case "pay":
        throw new Error(`${scope} account scope not supported`);
      case "cardLimit":
        return (await evaluateAccount(unknownAccount, "basic")) ?? CARD_LIMIT_TEMPLATE;
      case "basic": {
        const result = safeParse(accountScopeSchemas[scope], unknownAccount);
        if (!result.success) {
          const notMissingFieldsIssues = result.issues.filter((issue) => !isMissingOrNull(issue));
          if (notMissingFieldsIssues.length === 0) return PANDA_TEMPLATE;

          setContext("validation", { flatten: flatten(result.issues) });
          throw new Error("invalid scope validation");
        }
        if (!result.output.data[0]) return PANDA_TEMPLATE;
        return;
      }
      case "manteca": {
        const requiredTemplate = await evaluateAccount(unknownAccount, "basic");
        // TODO use an unified template for panda + manteca
        if (requiredTemplate) return requiredTemplate;

        const basicAccount = safeParse(accountScopeSchemas.basic, unknownAccount);
        if (!basicAccount.success) {
          setContext("validation", { flatten: flatten(basicAccount.issues) });
          throw new Error("invalid scope validation");
        }

        const countryCode = basicAccount.output.data[0]?.attributes["country-code"];
        if (!countryCode) throw new Error("invalid account");
        const allowedIds = getAllowedMantecaIds(countryCode);
        if (!allowedIds) throw new Error("not supported");

        const documents = basicAccount.output.data[0]?.attributes.fields.documents.value ?? [];
        const validDocument = await getValidDocumentForManteca(documents, allowedIds);
        const hasValidDocument = validDocument !== undefined;

        const result = safeParse(accountScopeSchemas[scope], unknownAccount);
        if (!result.success) {
          const notMissingFieldsIssues = result.issues.filter((issue) => !isMissingOrNull(issue));
          if (notMissingFieldsIssues.length === 0) {
            return hasValidDocument ? MANTECA_TEMPLATE_EXTRA_FIELDS : MANTECA_TEMPLATE_WITH_ID_CLASS;
          }
          setContext("validation", { flatten: flatten(result.issues) });
          throw new Error("invalid scope validation");
        }
        if (!hasValidDocument) return MANTECA_TEMPLATE_WITH_ID_CLASS;

        return;
      }
      case "bridge": {
        const requiredTemplate = await evaluateAccount(unknownAccount, "basic");
        if (requiredTemplate) return requiredTemplate;

        const bridgeAccount = safeParse(accountScopeSchemas.bridge, unknownAccount);
        if (!bridgeAccount.success) {
          setContext("validation", { flatten: flatten(bridgeAccount.issues) });
          throw new Error("invalid scope validation");
        }

        if (!getDocumentForBridge(bridgeAccount.output.data[0]?.attributes.fields.documents.value ?? [])) {
          throw new Error("not supported");
        }

        return;
      }
      default: {
        const exhaustive: never = scope;
        throw new Error(`unhandled account scope: ${exhaustive as string}`);
      }
    }
  }
  async function getAccount<T extends AccountScope>(
    referenceId: string,
    scope: T,
  ): Promise<AccountOutput<T> | undefined> {
    const { data } = await getAccounts(referenceId, scope);
    return data[0];
  }
  function getAccounts<T extends AccountScope>(referenceId: string, scope: T) {
    return request<unknown, AccountResponse<T>, BaseIssue<unknown>>(
      accountScopeSchemas[scope],
      `/accounts?page[size]=1&filter[reference-id]=${referenceId}`,
      undefined,
      "GET",
      10_000,
    );
  }
  async function getCardLimitStatus(referenceId: string, account?: UnknownAccountOutput) {
    const unknownAccount =
      account ??
      (await getUnknownAccount(referenceId).catch((error: unknown) => {
        captureException(error, { level: "error", contexts: { details: { referenceId, scope: "cardLimit" } } });
        throw error;
      }));
    if (parseAccount(unknownAccount)?.attributes.fields.card_limit_usd?.value != null)
      return { status: "resolved" as const };
    if ((await evaluateAccount(unknownAccount, "cardLimit")) !== CARD_LIMIT_TEMPLATE)
      return { status: "noTemplate" as const };
    const inquiry = await getInquiry(referenceId, CARD_LIMIT_TEMPLATE);
    if (!inquiry) return { status: "noInquiry" as const };
    return { status: inquiry.attributes.status, id: inquiry.id };
  }
  async function getDocument(documentId: string) {
    const { data } = await request(
      GetDocumentResponse,
      `/document/government-ids/${encodeURIComponent(documentId)}`,
      undefined,
      "GET",
      10_000,
    );
    return data;
  }
  // eslint-disable-next-line unicorn/consistent-function-scoping
  function getDocumentForBridge<T extends { id_class: { value: string } }>(documents: { value: T }[]): T | undefined {
    const classDocuments = documents.filter(({ value: { id_class } }) => {
      const result = safeParse(picklist(identificationClasses), id_class.value);
      return result.success && idClassToBridge[result.output];
    });
    if (classDocuments.length === 0) return;
    return classDocuments.at(-1)?.value;
  }
  async function getDocumentForManteca(
    documents: InferOutput<typeof AccountBasicFields>["documents"]["value"],
    country: string,
  ): Promise<InferOutput<typeof IdentityDocument> | undefined> {
    const allowedIds = getAllowedMantecaIds(country);
    if (!allowedIds) return undefined;
    return getValidDocumentForManteca(documents, allowedIds);
  }
  async function getFailedInquiries(referenceId: string, templateId: string, size: number) {
    const { data } = await request(
      GetInquiriesResponse,
      `/inquiries?page[size]=${size}&filter[reference-id]=${referenceId}&filter[inquiry-template-id]=${templateId}&filter[status]=failed`,
      undefined,
      "GET",
      10_000,
    );
    return data;
  }
  async function getInquiry(referenceId: string, templateId: string) {
    const { data: approvedInquiries } = await request(
      GetInquiriesResponse,
      `/inquiries?page[size]=1&filter[reference-id]=${referenceId}&filter[inquiry-template-id]=${templateId}&filter[status]=approved`,
      undefined,
      "GET",
      10_000,
    );
    if (approvedInquiries[0]) return approvedInquiries[0];
    return getLatestInquiry(referenceId, templateId);
  }
  async function getLatestInquiry(referenceId: string, templateId: string) {
    const { data: inquiries } = await request(
      GetInquiriesResponse,
      `/inquiries?page[size]=1&filter[reference-id]=${referenceId}&filter[inquiry-template-id]=${templateId}`,
      undefined,
      "GET",
      10_000,
    );
    return inquiries[0];
  }
  async function getCardLimitCases(referenceId: string) {
    const { data } = await request(
      CardLimitCases,
      `/cases?page[size]=100&filter[reference-id]=${referenceId}&filter[case-template-id]=${CARD_LIMIT_CASE_TEMPLATE}`,
      undefined,
      "GET",
      3000,
    );
    return data;
  }
  function getInquiryById(inquiryId: string) {
    return request(
      object({ data: object({ attributes: object({ "reference-id": string(), note: nullish(string()) }) }) }),
      `/inquiries/${inquiryId}`,
      undefined,
      "GET",
      10_000,
    );
  }
  async function getPendingInquiryTemplate(referenceId: string, scope: AccountScope) {
    const unknownAccount = await getUnknownAccount(referenceId);
    return evaluateAccount(unknownAccount, scope);
  }
  function getUnknownAccount(referenceId: string) {
    return request(
      UnknownAccount,
      `/accounts?page[size]=1&filter[reference-id]=${referenceId}`,
      undefined,
      "GET",
      10_000,
    );
  }
  async function getValidDocumentForManteca(
    documents: InferOutput<typeof AccountBasicFields>["documents"]["value"],
    allowedIds: readonly MantecaId[],
  ): Promise<InferOutput<typeof IdentityDocument> | undefined> {
    for (const { id: idClass, side } of allowedIds) {
      const classDocuments = documents.filter(({ value: { id_class } }) => id_class.value === idClass);
      if (classDocuments.length === 0) continue;
      for (const document of classDocuments.toReversed()) {
        if (side === "front") return document.value;
        const { attributes } = await getDocument(document.value.id_document_id.value);
        if (attributes["front-photo"]?.url && attributes["back-photo"]?.url) {
          return document.value;
        }
      }
    }

    return undefined;
  }
  async function request<TInput, TOutput, TIssue extends BaseIssue<unknown>>(
    schema: BaseSchema<TInput, TOutput, TIssue>,
    path: `/${string}`,
    body?: unknown,
    method: "GET" | "PATCH" | "POST" | "PUT" = body === undefined ? "GET" : "POST",
    timeout = 10_000,
    headers: Record<string, string> = {},
  ) {
    const response = await fetch(`${url}${path}`, {
      method,
      headers: {
        ...headers,
        authorization: `Bearer ${key}`,
        accept: "application/json",
        "content-type": "application/json",
        "persona-version": PERSONA_API_VERSION,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) throw new ServiceError("Persona", response.status, await response.text());
    const result = safeParse(schema, await response.json());
    if (!result.success) throwInvalid(result.issues);
    return result.output;
  }
  function resumeInquiry(inquiryId: string) {
    return request(ResumeInquiryResponse, `/inquiries/${inquiryId}/resume`, undefined, "POST", 10_000);
  }
  async function searchAccounts(email: string) {
    const { data } = await request(
      object({ data: array(object({ attributes: object({ "reference-id": string() }) })) }),
      "/accounts/search",
      { query: { attribute: "fields.email_address", operator: "eq", value: email } },
      "POST",
      10_000,
    );
    return data;
  }
  async function updateCardLimit(referenceId: string, limitUsd: number) {
    const account = await getAccount(referenceId, "cardLimit");
    if (!account) throw new Error("account not found");
    return request(
      object({ data: object({ id: string() }) }),
      `/accounts/${account.id}`,
      { data: { attributes: { fields: { card_limit_usd: limitUsd } } } },
      "PATCH",
      10_000,
    );
  }
}

export const identificationClasses = ["dl", "id", "pp", "pr", "rp", "visa", "wp"] as const;

const File = object({
  filename: string(),
  url: string(),
});

export const Document = object({
  id: string(),
  attributes: object({
    "back-photo": nullable(File),
    "front-photo": nullable(File),
    "selfie-photo": nullable(File),
    "id-class": string(),
    "document-number": optional(nullable(string())),
    "name-first": optional(nullable(string())),
    "name-last": optional(nullable(string())),
  }),
});

export const GetDocumentResponse = object({ data: Document });

const AccountMantecaFields = object({
  isnotfacta: object({ value: boolean() }), // cspell:ignore isnotfacta
  tin: object({ value: string() }),
  sex_1: object({ value: picklist(["Male", "Female", "Prefer not to say", "Rather not say"]) }),
  manteca_t_c: object({ value: boolean() }),
});

export const IdentityDocument = object({
  id_class: object({ value: string() }),
  id_number: object({ value: string() }),
  id_issuing_country: object({ value: string() }),
  id_document_id: object({ value: string() }),
});

const AccountBasicFields = object({
  name: object({
    value: object({
      first: object({ value: string() }),
      middle: object({ value: nullable(string()) }),
      last: object({ value: string() }),
    }),
  }),
  address: object({
    value: object({
      street_1: object({ value: string() }),
      street_2: object({ value: nullable(string()) }),
      city: object({ value: string() }),
      subdivision: object({ value: string() }),
      postal_code: object({ value: string() }),
      country_code: object({ value: string() }),
    }),
  }),
  birthdate: object({ value: string() }),
  phone_number: object({ value: string() }),
  email_address: object({ value: string() }),
  selfie_photo: object({ value: File }),
  rain_e_sign_consent: object({ value: boolean() }),
  exa_card_tc: object({ value: boolean() }),
  privacy__policy: object({ value: boolean() }),
  account_opening_disclosure: object({ value: nullable(boolean()) }),
  economic_activity: object({ value: string() }),
  annual_salary: object({ value: string() }),
  expected_monthly_volume: object({ value: string() }),
  accurate_info_confirmation: object({ value: boolean() }),
  non_unauthorized_solicitation: object({ value: boolean() }),
  non_illegal_activities_2: object({ value: picklist(["Yes", "No"]) }),
  documents: object({
    value: array(
      object({
        value: object({
          id_class: object({ value: string() }),
          id_number: object({ value: string() }),
          id_issuing_country: object({ value: string() }),
          id_document_id: object({ value: string() }),
        }),
      }),
    ),
  }),
});

const BaseAccountAttributes = object({
  fields: AccountBasicFields,
  "country-code": string(),
  "name-first": string(),
  "name-middle": nullable(string()),
  "name-last": string(),
  "address-street-1": string(),
  "address-street-2": nullable(string()),
  "address-city": string(),
  "address-subdivision": string(),
  "address-postal-code": string(),
  "social-security-number": nullable(string()),
  "phone-number": string(),
  "email-address": string(),
  birthdate: string(),
});

const BaseAccount = object({
  id: string(),
  type: literal("account"),
  attributes: BaseAccountAttributes,
});

const Documents = nullish(object({ value: nullish(array(object({ value: IdentityDocument })), []) }), { value: [] });

const DocumentAccount = object({
  id: string(),
  type: literal("account"),
  attributes: object({ fields: object({ documents: Documents }) }),
});

const PayAccount = object({
  id: string(),
  type: literal("account"),
  attributes: object({
    fields: object({
      name: object({ value: object({ first: object({ value: string() }), last: object({ value: string() }) }) }),
      documents: Documents,
      tin: nullish(object({ value: nullish(string()) })),
    }),
  }),
});

const MantecaAccount = object({
  ...BaseAccount.entries,
  attributes: object({
    ...BaseAccountAttributes.entries,
    fields: object({ ...AccountBasicFields.entries, ...AccountMantecaFields.entries }),
  }),
});

export const BridgeAccount = object({
  ...BaseAccount.entries,
  attributes: object({
    ...BaseAccountAttributes.entries,
    fields: object({
      ...AccountBasicFields.entries,
      bridge_enable: nullish(object({ value: nullable(boolean()) })),
    }),
  }),
});

const UnknownAccount = object({
  data: array(
    object({
      id: string(),
      type: literal("account"),
      attributes: looseObject({
        "country-code": nullish(string()),
        fields: nullish(looseObject({ bridge_enable: nullish(looseObject({ value: optional(unknown()) })) })),
      }),
    }),
  ),
});
export type UnknownAccountOutput = InferOutput<typeof UnknownAccount>;

const CardLimitCases = object({
  data: array(
    object({
      id: string(),
      attributes: object({
        status: string(),
        "created-at": pipe(string(), isoTimestamp()),
        "resolved-at": nullish(pipe(string(), isoTimestamp())),
        fields: object({
          "card-limit-usd": fallback(
            nullish(object({ value: nullable(pipe(number(), integer(), minValue(1))) })),
            null,
          ),
        }),
      }),
    }),
  ),
});

const CardLimitAccount = object({
  id: string(),
  type: literal("account"),
  attributes: object({
    "country-code": nullish(string()),
    "name-first": nullish(string()),
    "name-last": nullish(string()),
    fields: object({
      card_limit_usd: optional(object({ value: nullable(pipe(number(), minValue(1))) })),
      documents: fallback(
        optional(
          object({
            value: array(
              object({
                value: object({
                  id_class: object({ value: string() }),
                  id_document_id: object({ value: string() }),
                  id_issuing_country: object({ value: string() }),
                }),
              }),
            ),
          }),
        ),
        undefined, // eslint-disable-line unicorn/no-useless-undefined
      ),
    }),
  }),
});

const flat = pipe(
  record(string(), object({ value: unknown() })),
  transform((fields) => Object.fromEntries(Object.entries(fields).map(([name, { value }]) => [name, value]))),
);

const BusinessAccount = object({
  attributes: object({
    fields: optional(flat),
    "reference-id": optional(string()),
  }),
  id: string(),
  type: literal("account"),
});

const accountScopeSchemas = {
  basic: object({ data: array(BaseAccount) }),
  bridge: object({ data: array(BridgeAccount) }),
  business: object({ data: array(BusinessAccount) }),
  cardLimit: object({ data: array(CardLimitAccount) }),
  document: object({ data: array(DocumentAccount) }),
  manteca: object({ data: array(MantecaAccount) }),
  pay: object({ data: array(PayAccount) }),
} as const;

export type AccountScope = keyof typeof accountScopeSchemas;
type AccountResponse<T extends AccountScope> = InferOutput<(typeof accountScopeSchemas)[T]>;
export type AccountOutput<T extends AccountScope> = AccountResponse<T>["data"][number];

export function parseAccount(unknownAccount: UnknownAccountOutput) {
  const result = safeParse(accountScopeSchemas.cardLimit, unknownAccount);
  return result.success ? result.output.data[0] : undefined;
}

export const Inquiry = object({
  id: string(),
  type: literal("inquiry"),
  attributes: object({
    fields: optional(flat),
    "completed-at": nullish(string()),
    "decisioned-at": nullish(string()),
    "reference-id": string(),
    status: picklist(["created", "pending", "expired", "failed", "needs_review", "declined", "completed", "approved"]),
  }),
});

const GetInquiriesResponse = object({
  data: array(Inquiry),
});
const ResumeInquiryResponse = object({
  data: object({
    id: string(),
    type: literal("inquiry"),
  }),
  meta: object({ "session-token": string() }),
});
const CreateInquiryResponse = object({
  data: object({
    id: string(),
    type: literal("inquiry"),
    attributes: object({ status: literal("created"), "reference-id": string() }),
  }),
});

export function headerValidator(secret = getWebhookSecret()) {
  return vValidator("header", object({ "persona-signature": string() }), async (r, c) => {
    if (!r.success) return c.text("bad request", 400);
    const body = await c.req.text();
    const t = r.output["persona-signature"].split(",")[0]?.split("=")[1];
    const hmac = Buffer.from(createHmac("sha256", secret).update(`${t}.${body}`).digest("hex"));
    const isVerified = r.output["persona-signature"]
      .split(" ")
      .map((pair) => pair.split("v1=")[1])
      .filter((s) => s !== undefined)
      .some((signature) => {
        const received = Buffer.from(signature);
        return received.length === hmac.length && timingSafeEqual(hmac, received);
      });
    return isVerified ? undefined : c.text("unauthorized", 401);
  });
}

export function syncing(inquiry: undefined | { attributes: { "decisioned-at"?: null | string; status: string } }) {
  const decisionedAt = inquiry?.attributes["decisioned-at"];
  return (
    inquiry?.attributes.status === "approved" &&
    decisionedAt != null &&
    Date.now() - new Date(decisionedAt).getTime() < 300_000
  );
}

export function signed(inquiry: undefined | { attributes: { status: string } }) {
  return is(picklist(["approved", "completed", "needs_review"]), inquiry?.attributes.status);
}

export function reviewing(inquiry: undefined | { attributes: { "completed-at"?: null | string; status: string } }) {
  const completedAt = inquiry?.attributes["completed-at"];
  return signed(inquiry) && (completedAt == null || Date.now() - new Date(completedAt).getTime() < 86_400_000);
}

export function isMissingOrNull<TInput>(issue: BaseIssue<TInput>): boolean {
  if (issue.kind === "schema" && (issue.received === "null" || issue.received === "undefined")) return true;
  if (issue.kind === "validation" && issue.type === "min_length" && issue.received === "0") return true;
  return issue.issues?.every((subIssue) => isMissingOrNull(subIssue)) ?? false;
}

export function throwInvalid(issues: [BaseIssue<unknown>, ...BaseIssue<unknown>[]]): never {
  setContext("validation", { flatten: flatten(issues) });
  throw new ValiError(
    issues.map(({ kind, type, expected, received, message, path }) => ({
      kind,
      type,
      input: undefined,
      expected,
      received,
      message,
      path: path?.map(({ type: item, origin, key }) => ({ type: item, origin, key }) as IssuePathItem),
    })) as [BaseIssue<unknown>, ...BaseIssue<unknown>[]],
  );
}

export const mantecaCountries = ["AR", "CL", "BR", "CO", "PA", "CR", "GT", "MX", "PH", "BO"] as const;

type MantecaId = { id: (typeof identificationClasses)[number]; side: "both" | "front" };
const mantecaIds: Partial<Record<(typeof mantecaCountries)[number], readonly MantecaId[]>> = {
  AR: [
    { id: "id", side: "both" },
    { id: "pp", side: "front" },
  ],
  BR: [
    { id: "dl", side: "both" },
    { id: "pp", side: "front" },
    { id: "id", side: "both" },
  ],
};

export function getAllowedMantecaIds(country: string): readonly MantecaId[] | undefined {
  if (country === "US" && (chain.id === baseSepolia.id || chain.id === optimismSepolia.id)) {
    return [{ id: "dl", side: "front" }];
  }
  return is(picklist(mantecaCountries), country) ? mantecaIds[country] : undefined;
}

export const bridgeIdentityDocumentTypes = [
  "drivers_license",
  "matriculate_id",
  "military_id",
  "national_id",
  "passport",
  "permanent_residency_id",
  "state_or_provincial_id",
  "visa",
] as const;

export const idClassToBridge: Record<
  (typeof identificationClasses)[number],
  (typeof bridgeIdentityDocumentTypes)[number] | undefined
> = {
  id: "national_id",
  pp: "passport",
  dl: "drivers_license",
  wp: undefined,
  rp: undefined,
  pr: "permanent_residency_id",
  visa: "visa",
};

export const issuerIdClassToBridge: Partial<Record<string, Partial<typeof idClassToBridge>>> = {
  US: { id: "state_or_provincial_id" },
};

function getWebhookSecret() {
  if (!env.PERSONA_WEBHOOK_SECRET) throw new Error("missing persona webhook secret");
  return env.PERSONA_WEBHOOK_SECRET;
}
