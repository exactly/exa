import { captureException } from "@sentry/node";
import anyAscii from "any-ascii";
import { randomUUID } from "node:crypto";
import { Mutex } from "redis-semaphore";
import {
  array,
  boolean,
  check,
  digits,
  email,
  fallback,
  flatten,
  ip,
  ipv4,
  ipv6,
  isoTimestamp,
  length,
  literal,
  looseObject,
  maxLength,
  metadata,
  minLength,
  nonEmpty,
  nullable,
  nullish,
  number,
  object,
  omit,
  optional,
  parse,
  partial,
  picklist,
  pipe,
  regex,
  safeParse,
  strictObject,
  string,
  transform,
  trim,
  tuple,
  union,
  url as urlValidator,
  uuid,
  variant,
  type BaseIssue,
  type BaseSchema,
  type InferInput,
  type InferOutput,
} from "valibot";
import { recoverTypedDataAddress, withRetry, type LocalAccount } from "viem";
import { anvil, base, baseSepolia, moonbeamDev, optimism, optimismSepolia } from "viem/chains";

import chain, { isBase, issuerCheckerAddress } from "@exactly/common/generated/chain";
import {
  BASE_PRODUCT_ID,
  CLASSIC_PRODUCT_ID,
  PHYSICAL_SIGNATURE_PRODUCT_ID,
  PLATINUM_PRODUCT_ID,
  SIGNATURE_PRODUCT_ID,
} from "@exactly/common/panda";
import { Address, Hex } from "@exactly/common/validation";
import { accounts, proposalManager } from "@exactly/plugin/deploy.json";

import ServiceError from "./ServiceError";
import { cards } from "../database/schema";

import type { Redis } from "ioredis";

export default function panda(config: { key: string; url: string }, baseConfig?: { key: string; url: string }) {
  const remote = baseConfig && !isBase ? connect(baseConfig, () => base.id) : undefined;
  return Object.assign(connect(config), {
    tenants: (): Tenant[] => (remote ? [home(), other()] : [home()]),
    issuing: (source?: null | string): Tenant => (remote && source === partner ? other() : home()),
    applicant(credential: { otherPandaId: null | string; pandaId: null | string; source: null | string }) {
      for (const tenant of new Set([this.issuing(credential.source), home()])) {
        const pandaId = pandaUser(credential, tenant);
        if (pandaId) return { tenant, pandaId };
      }
    },
    program(this: ReturnType<typeof connect>, target: Tenant) {
      if (target === home()) return this;
      if (!remote) throw new Error(`no ${target} program`);
      return remote;
    },
  });
}

export function pandaUser(credential: { otherPandaId: null | string; pandaId: null | string }, target: Tenant) {
  return target === home() ? credential.pandaId : credential.otherPandaId;
}

export function homeFirst<T extends { tenant: Tenant }>(owned: readonly T[]) {
  return owned.toSorted((a, b) => Number(b.tenant === home()) - Number(a.tenant === home()));
}

export function pickCard<T extends { tenant: Tenant }>(
  credential: { otherPandaId: null | string; pandaId: null | string },
  owned: readonly T[],
) {
  for (const card of homeFirst(owned)) {
    const pandaId = pandaUser(credential, card.tenant);
    if (pandaId) return { ...card, pandaId };
  }
}

function connect({ key, url }: { key: string; url: string }, network = () => chain.id) {
  return {
    createCard,
    createCompanyApplication,
    createCompanyUser,
    createPaymentAccount,
    createPaymentRoute,
    createUser,
    deletePaymentAccount,
    deletePaymentRoute,
    getApplicationStatus,
    getCompany,
    getCompanyApplication,
    getCompanyUsers,
    getCard,
    getCards,
    getContracts,
    getExchangeRate,
    getNonce,
    getPaymentAccounts,
    getPaymentRoutes,
    getPIN,
    getProcessorDetails,
    getSecrets,
    getTransfers,
    getUser,
    getWebhook,
    getWithdrawal,
    setPIN,
    submitApplication,
    updateApplication,
    updateCard,
    updateCompanyUser,
    updateUser,
    verify,
    verifyPandaSignature,
  };

  async function createCard(
    userId: string,
    productId:
      | typeof BASE_PRODUCT_ID
      | typeof CLASSIC_PRODUCT_ID
      | typeof PHYSICAL_SIGNATURE_PRODUCT_ID
      | typeof PLATINUM_PRODUCT_ID
      | typeof SIGNATURE_PRODUCT_ID,
    amount = 1_000_000,
    idempotencyKey?: string,
    source?: null | string,
    displayName?: string,
    shipping?: InferInput<typeof Shipping>,
  ) {
    return await request(
      CardResponse,
      `/issuing/users/${userId}/cards`,
      idempotencyKey === undefined ? {} : { "Idempotency-Key": `card:${idempotencyKey}` },
      parse(CreateCardRequest, {
        type: productId === PHYSICAL_SIGNATURE_PRODUCT_ID ? "physical" : "virtual",
        status: productId === PHYSICAL_SIGNATURE_PRODUCT_ID ? "notActivated" : "active",
        limit: { amount, frequency: "per7DayPeriod" },
        configuration:
          productId === PHYSICAL_SIGNATURE_PRODUCT_ID
            ? {
                productId,
                displayName:
                  shipping?.displayName ??
                  (anyAscii(displayName ?? "")
                    .replaceAll(/[^\d a-z.-]/gi, "")
                    .slice(0, cardNameLimit)
                    .trim() ||
                    undefined),
              }
            : {
                displayName,
                productId,
                virtualCardArt:
                  chain.id === baseSepolia.id || chain.id === optimismSepolia.id
                    ? "0c515d7eb0a140fa8f938f8242b0780a"
                    : network() === base.id && productId === SIGNATURE_PRODUCT_ID && source === partner
                      ? "c4c03256d6764a8390f41b60561d27af"
                      : {
                          [BASE_PRODUCT_ID]: "79c1c868c3ae4b4dae2564295e75c357",
                          [CLASSIC_PRODUCT_ID]: "1f3e23aaeb024388a0373c59ff3a5a7e",
                          [PLATINUM_PRODUCT_ID]: "81e42f27affd4e328f19651d4f2b438e",
                          [SIGNATURE_PRODUCT_ID]: "398c4919514b4ec4927e6a9114a4c816",
                        }[productId],
              },
        ...(shipping && {
          shipping: {
            ...shipping,
            country: regions.of(shipping.countryCode) ?? shipping.countryCode,
            method: shipping.countryCode === "US" ? "standard" : "international",
          },
        }),
      }),
      "POST",
      10_000,
    );
  }
  function createPaymentAccount(customer: Customer, account: InferInput<typeof FiatAccount>, nickname: string) {
    return request(
      PaymentAccount,
      "/payment-accounts",
      {},
      {
        ...customer,
        type: "externalFiatAccount",
        nickname,
        externalFiatAccount: parse(FiatAccount, account),
      },
    );
  }
  function createPaymentRoute(customer: Customer, route: InferInput<typeof CreatePaymentRoute>) {
    return request(PaymentRoute, "/payment-routes", {}, { ...customer, ...parse(CreatePaymentRoute, route) });
  }
  async function createUser(
    user: {
      accountPurpose: string;
      annualSalary: string;
      expectedMonthlyVolume: string;
      ipAddress: string;
      isTermsOfServiceAccepted: true;
      occupation: string;
      personaShareToken: string;
    },
    idempotencyKey: string,
  ) {
    return await request(
      object({ id: string() }),
      "/issuing/applications/user",
      { "Idempotency-Key": `user:${idempotencyKey}` },
      user,
      "POST",
      10_000,
    );
  }
  async function createCompanyApplication(
    externalId: string,
    company: {
      address: Owner["address"];
      entity: {
        description: string;
        industry: string;
        name: string;
        registrationNumber: string;
        taxId: string;
        website: string;
      };
      initialUser: Owner & { ipAddress: string; walletAddress: Address };
      name: string;
      representatives: Owner[];
      ultimateBeneficialOwners: Owner[];
    },
  ) {
    const application = safeParse(CreateCompanyApplicationRequest, { ...company, sourceKey: "EXA", externalId });
    if (!application.success) {
      captureException(new Error("bad request"), {
        level: "error",
        contexts: { validation: { flatten: flatten(application.issues) } },
        fingerprint: ["{{ default }}", ...new Set(application.issues.map(({ path }) => String(path?.at(-1)?.key)))],
      });
      return;
    }
    return request(
      CompanyApplicationResponse,
      "/issuing/applications/company",
      { "Idempotency-Key": `business-application:${externalId}` },
      application.output,
      "POST",
      10_000,
    );
  }
  async function createCompanyUser(
    companyId: string,
    user: InferInput<typeof CreateCompanyUserRequest>,
    idempotencyKey: string,
  ) {
    return await request(
      CompanyUserResponse,
      `/issuing/companies/${companyId}/users`,
      { "Idempotency-Key": `company-user:${idempotencyKey}` },
      parse(CreateCompanyUserRequest, user),
      "POST",
      10_000,
    );
  }
  function getCompany(companyId: string) {
    return request(CompanyResponse, `/issuing/companies/${companyId}`);
  }
  async function getCompanyApplication(externalId: string) {
    const application = await request(
      CompanyApplicationStatusResponse,
      `/issuing/applications/company/external/${externalId}`,
    ).catch((error: unknown) => {
      if (error instanceof ServiceError && error.status === 404) return;
      throw error;
    });
    if (!application) return;
    if (application.externalId != null && application.externalId !== externalId)
      throw new Error("panda company external id mismatch");
    return application;
  }
  function getCompanyUsers(companyId: string, filter?: { email: string }) {
    return request(
      array(
        object({
          address: fallback(nullish(object({ countryCode: string() })), undefined), // eslint-disable-line unicorn/no-useless-undefined
          companyId: optional(string()),
          email: optional(string()),
          id: string(),
          walletAddress: optional(string()),
        }),
      ),
      `/issuing/users?${String(new URLSearchParams({ companyId, ...filter }))}`,
    );
  }
  function deletePaymentAccount(id: string) {
    return request(object({}), `/payment-accounts/${id}`, {}, undefined, "DELETE");
  }
  function deletePaymentRoute(id: string) {
    return request(object({}), `/payment-routes/${id}`, {}, undefined, "DELETE");
  }
  async function getApplicationStatus(applicationId: string) {
    return request(
      ApplicationStatusResponse,
      `/issuing/applications/user/${applicationId}`,
      {},
      undefined,
      "GET",
      10_000,
    );
  }
  async function getCard(cardId: string) {
    return await request(CardResponse, `/issuing/cards/${cardId}`, {}, undefined, "GET", 10_000);
  }
  async function getCards(userId: string) {
    return await request(CardsResponse, `/issuing/cards?userId=${userId}&limit=100`, {}, undefined, "GET", 10_000);
  }
  async function getContracts() {
    return await request(
      array(
        object({ chainId: number(), contractVersion: number(), controllerAddress: Address, proxyAddress: Address }),
      ),
      "/issuing/tenants/contracts",
    );
  }
  function getExchangeRate(query: {
    destinationCurrency: string;
    destinationRail: string;
    sourceCurrency: string;
    sourceRail: string;
  }) {
    return request(ExchangeRate, `/exchange-rates?${String(new URLSearchParams(query))}`);
  }
  function getNonce(userId: string) {
    return request(
      object({ nonce: string() }),
      `/issuing/users/${userId}/signatures/generate-nonce`,
      {},
      undefined,
      "GET",
      10_000,
    );
  }
  async function getPIN(cardId: string, sessionId: string) {
    try {
      return await request(
        PINResponse,
        `/issuing/cards/${cardId}/pin`,
        { SessionId: sessionId },
        undefined,
        "GET",
        10_000,
      );
    } catch (error) {
      if (error instanceof ServiceError && error.message.includes("Failed to get PIN, card does not have PIN set")) {
        return parse(PINResponse, { encryptedPin: null });
      }
      throw error;
    }
  }
  async function getPaymentAccounts(
    customer: Customer,
    cursor?: string,
  ): Promise<InferOutput<typeof PaymentAccount>[]> {
    const page = await request(array(PaymentAccount), `/payment-accounts?${list(customer, cursor)}`);
    const last = page.length === 100 ? page.at(-1) : undefined;
    if (!last || last.id === cursor) return page;
    const ids = new Set(page.map(({ id }) => id));
    const rest = await getPaymentAccounts(customer, last.id);
    return [...page, ...rest.filter(({ id }) => !ids.has(id))];
  }
  async function getPaymentRoutes(customer: Customer, cursor?: string): Promise<InferOutput<typeof PaymentRoute>[]> {
    const { paymentRoutes } = await request(
      object({ paymentRoutes: array(PaymentRoute) }),
      `/payment-routes?${list(customer, cursor)}`,
    );
    const last = paymentRoutes.length === 100 ? paymentRoutes.at(-1) : undefined;
    if (!last || last.id === cursor) return paymentRoutes;
    const ids = new Set(paymentRoutes.map(({ id }) => id));
    const rest = await getPaymentRoutes(customer, last.id);
    return [...paymentRoutes, ...rest.filter(({ id }) => !ids.has(id))];
  }
  async function getTransfers(customer: Customer, cursor?: string): Promise<InferOutput<typeof TransferTransaction>[]> {
    const page = await request(
      array(TransferTransaction),
      `/issuing/transactions?${list(customer, cursor)}&type=transfer`,
    );
    const last = page.length === 100 ? page.at(-1) : undefined;
    if (!last || last.id === cursor) return page;
    const ids = new Set(page.map(({ id }) => id));
    const rest = await getTransfers(customer, last.id);
    return [...page, ...rest.filter(({ id }) => !ids.has(id))];
  }
  function getProcessorDetails(cardId: string) {
    return request(
      object({ processorCardId: string(), timeBasedSecret: string() }),
      `/issuing/cards/${cardId}/processorDetails`,
      {},
      undefined,
      "GET",
      10_000,
    );
  }
  async function getSecrets(cardId: string, sessionId: string) {
    return await request(
      PANResponse,
      `/issuing/cards/${cardId}/secrets`,
      { SessionId: sessionId },
      undefined,
      "GET",
      10_000,
    );
  }
  async function getUser(userId: string) {
    return await request(UserResponse, `/issuing/users/${userId}`, {}, undefined, "GET", 10_000);
  }
  async function getWebhook(id: string) {
    return await request(
      object({
        id: string(),
        requestBody: Payload,
        requestSentAt: pipe(string(), isoTimestamp()),
        responseReceivedAt: optional(pipe(string(), isoTimestamp())),
      }),
      `/issuing/webhooks/${id}`,
    );
  }
  async function getWithdrawal(amount: number, recipient: Address, admin: Address, chainId: number, token: Address) {
    return await request(
      Withdrawal,
      `/issuing/tenants/signatures/withdrawals?token=${token}&amount=${amount}&recipientAddress=${recipient}&adminAddress=${admin}&chainId=${chainId}`,
    );
  }
  async function request<TInput, TOutput, TIssue extends BaseIssue<unknown>>(
    schema: BaseSchema<TInput, TOutput, TIssue>,
    path: `/${string}`,
    headers = {},
    body?: unknown,
    method: "DELETE" | "GET" | "PATCH" | "POST" | "PUT" = body === undefined ? "GET" : "POST",
    timeout = 10_000,
  ) {
    const signal = AbortSignal.timeout(timeout);
    return await withRetry(
      async () => {
        const response = await fetch(`${url}${path}`, {
          method,
          headers: {
            ...headers,
            "Api-Key": key,
            accept: "application/json",
            ...(body !== undefined && { "content-type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal,
        });

        if (!response.ok) {
          const raw = await response.text();
          let type: string | undefined;
          let message = raw;
          try {
            const payload = JSON.parse(raw) as unknown;
            if (typeof payload === "object" && payload !== null) {
              const { error, message: detail } = payload as { error?: unknown; message?: unknown };
              if (typeof error === "string") type = error;
              if (typeof detail === "string") message = detail;
            }
          } catch {} // eslint-disable-line no-empty -- non-json panda errors use fallback classification
          if (!type || (response.status === 404 && type === "Not Found")) {
            const lower = raw.toLowerCase();
            if (response.status === 404 && (!raw || lower.includes("not found"))) type = "NotFoundError";
            if (response.status === 403 && (!raw || lower.includes("not approved"))) type = "ForbiddenError";
          }
          if (message === "Not Found") {
            const entity = path.split("/")[2]?.replace(/s$/, "");
            if (entity) message = entity;
          }
          throw new ServiceError("Panda", response.status, raw, type, message);
        }
        const rawBody = await response.arrayBuffer();
        if (rawBody.byteLength === 0) return parse(schema, {});
        return parse(schema, JSON.parse(new TextDecoder().decode(rawBody)));
      },
      {
        signal,
        shouldRetry: ({ error }) => {
          const retryable =
            error instanceof ServiceError &&
            ((method === "GET" && error.status >= 500) ||
              (method === "DELETE" && (error.status >= 500 || error.status === 429)));
          if (retryable) captureException(error, { level: "warning", fingerprint: ["{{ default }}", "panda.retry"] });
          return retryable;
        },
      },
    );
  }
  async function setPIN(cardId: string, sessionId: string, pin: { data: string; iv: string }) {
    return await request(
      object({}),
      `/issuing/cards/${cardId}/pin`,
      { SessionId: sessionId },
      { encryptedPin: pin },
      "PUT",
      10_000,
    );
  }
  async function submitApplication(payload: InferInput<typeof SubmitApplicationRequest>) {
    return request(
      ApplicationResponse,
      "/issuing/applications/user",
      { ...("ciphertext" in payload && { encrypted: "true" }) },
      payload,
      "POST",
      10_000,
    );
  }
  async function updateApplication(applicationId: string, payload: InferInput<typeof UpdateApplicationRequest>) {
    return request(object({}), `/issuing/applications/user/${applicationId}`, {}, payload, "PATCH", 10_000);
  }
  async function updateCard(card: {
    billing?: {
      city: string;
      country?: string;
      countryCode: string;
      line1: string;
      line2?: string;
      postalCode: string;
      region: string;
    };
    configuration?: { virtualCardArt: string };
    id: string;
    limit?: {
      amount: number;
      frequency: "per7DayPeriod" | "per24HourPeriod" | "per30DayPeriod" | "perYearPeriod";
    };
    status?: "active" | "canceled" | "locked" | "notActivated";
  }) {
    return await request(CardResponse, `/issuing/cards/${card.id}`, {}, card, "PATCH", 10_000);
  }
  async function updateCompanyUser(userId: string, address: InferInput<typeof AddressSchema>) {
    return await request(
      CompanyUserResponse,
      `/issuing/users/${userId}`,
      {},
      { address: parse(AddressSchema, address) },
      "PATCH",
      10_000,
    );
  }
  async function updateUser(user: {
    address?: {
      city: string;
      country?: string;
      countryCode: string;
      line1: string;
      line2?: string;
      postalCode: string;
      region: string;
    };
    email?: string;
    firstName?: string;
    id: string;
    isActive?: boolean;
    lastName?: string;
    phoneCountryCode?: string;
    phoneNumber?: string;
  }) {
    return await request(UserResponse, `/issuing/users/${user.id}`, {}, user, "PATCH", 10_000);
  }
  function verify(
    userId: string,
    payload:
      | {
          assertion: {
            clientExtensionResults: Record<string, unknown>;
            id: string;
            rawId: string;
            response: { authenticatorData: string; clientDataJSON: string; signature: string; userHandle?: string };
            type: "public-key";
          };
          authType: "webauthn";
          credential: {
            publicKey: { data: number[]; type: "Buffer" };
            transports: null | string[];
          };
          factory: string;
          salt: string;
          statement: string;
        }
      | { authType: "siwe"; message: string; signature: string },
  ) {
    return request(object({}), `/issuing/users/${userId}/signatures/verify`, {}, payload, "PUT", 10_000);
  }
}

async function verifyPandaSignature(
  {
    account,
    amount,
    timestamp,
    signature,
  }: {
    account: Address;
    amount: bigint;
    signature: Hex;
    timestamp: number;
  },
  issuer: LocalAccount,
) {
  const recovered = await recoverTypedDataAddress({
    domain: {
      chainId: chain.id,
      name: "IssuerChecker",
      version: "1",
      verifyingContract: issuerCheckerAddress,
    },
    types: {
      Collection: [
        { name: "account", type: "address" },
        { name: "amount", type: "uint256" },
        { name: "timestamp", type: "uint40" },
      ],
      Refund: [
        { name: "account", type: "address" },
        { name: "amount", type: "uint256" },
        { name: "timestamp", type: "uint40" },
      ],
    },
    primaryType: amount < 0n ? "Refund" : "Collection",
    message: { account, amount: amount < 0n ? -amount : amount, timestamp },
    signature,
  });
  return parse(Address, recovered) === issuer.address;
}

const PANResponse = object({
  encryptedPan: object({ iv: string(), data: string() }),
  encryptedCvc: object({ iv: string(), data: string() }),
});

const BaseTransaction = object({
  id: string(),
  type: literal("spend"),
  spend: object({
    amount: number(),
    currency: literal("usd"),
    cardId: string(),
    cardType: picklist(["physical", "virtual"]),
    localAmount: number(),
    localCurrency: pipe(string(), length(3)),
    merchantCity: nullish(string()),
    merchantCountry: pipe(string(), length(2)),
    merchantCategory: nullish(string()),
    merchantCategoryCode: string(),
    merchantName: string(),
    merchantId: nullish(string()),
    authorizedAt: optional(pipe(string(), isoTimestamp())),
    authorizedAmount: nullish(number()),
    authorizationMethod: optional(string()),
    tokenizedSource: fallback(nullish(string()), null),
    threeDSecure: fallback(nullish(boolean()), null),
    iso8583: fallback(nullish(object({ de41: fallback(nullish(pipe(string(), trim())), null) })), null),
    userId: string(),
    signature: optional(Hex),
    timestamp: optional(number()),
  }),
});

export const Transaction = variant("action", [
  object({
    id: string(),
    resource: literal("transaction"),
    action: literal("created"),
    body: object({
      ...BaseTransaction.entries,
      spend: object({
        ...BaseTransaction.entries.spend.entries,
        status: picklist(["pending", "declined"]),
        declinedReason: optional(string()),
        exchangeRate: optional(number()),
      }),
    }),
  }),
  object({
    id: string(),
    resource: literal("transaction"),
    action: literal("updated"),
    body: object({
      ...BaseTransaction.entries,
      spend: object({
        ...BaseTransaction.entries.spend.entries,
        authorizationUpdateAmount: number(),
        authorizedAt: pipe(string(), isoTimestamp()),
        status: picklist(["declined", "pending", "reversed"]),
        declinedReason: nullish(string()),
        enrichedMerchantIcon: nullish(string()),
        enrichedMerchantName: nullish(string()),
        enrichedMerchantCategory: nullish(string()),
      }),
    }),
  }),
  object({
    id: string(),
    resource: literal("transaction"),
    action: literal("requested"),
    body: object({
      ...BaseTransaction.entries,
      id: optional(string()),
      spend: object({
        ...BaseTransaction.entries.spend.entries,
        authorizedAmount: number(),
        status: literal("pending"),
      }),
    }),
  }),
  object({
    id: string(),
    resource: literal("transaction"),
    action: literal("completed"),
    body: object({
      ...BaseTransaction.entries,
      spend: object({
        ...BaseTransaction.entries.spend.entries,
        authorizedAt: pipe(string(), isoTimestamp()),
        postedAt: pipe(string(), isoTimestamp()),
        status: literal("completed"),
        enrichedMerchantIcon: nullish(string()),
        enrichedMerchantName: nullish(string()),
        enrichedMerchantCategory: nullish(string()),
        exchangeRate: optional(number()),
      }),
    }),
  }),
]);

const Card = variant("action", [
  object({
    id: string(),
    resource: literal("card"),
    action: literal("updated"),
    body: object({
      expirationMonth: pipe(string(), minLength(1), maxLength(2)),
      expirationYear: pipe(string(), length(4)),
      id: string(),
      last4: pipe(string(), length(4)),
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
      status: picklist(["notActivated", "active", "locked", "canceled"]),
      tokenWallets: optional(union([array(literal("Apple")), array(literal("Google Pay"))])),
      type: picklist(["physical", "virtual"]),
      userId: string(),
    }),
  }),
  object({
    id: string(),
    resource: literal("card"),
    action: literal("notification"),
    body: object({
      id: string(),
      card: object({ id: string(), userId: nullable(string()) }),
      tokenWallet: string(),
      reasonCode: literal("PROVISIONING_DECLINED"),
      decisionReason: optional(object({ code: string(), description: optional(string()) })),
    }),
  }),
]);

export const Payload = variant("resource", [
  Transaction,
  Card,
  object({
    resource: literal("transactionTransfer"),
    action: picklist(["created", "updated", "completed"]),
    body: object({
      id: string(),
      transfer: object({
        userId: nullish(string()),
        companyId: nullish(string()),
        source: object({ amount: string(), currency: string() }),
        destination: object({
          amount: nullish(string()),
          currency: string(),
          address: optional(looseObject({ type: string(), id: optional(string()) })),
        }),
        status: string(),
      }),
    }),
    id: string(),
  }),
  object({
    resource: literal("paymentRoute"),
    action: string(),
    body: looseObject({
      id: string(),
      userId: nullish(string()),
      companyId: nullish(string()),
      status: optional(string()),
      destination: optional(looseObject({ address: looseObject({ type: string(), id: optional(string()) }) })),
    }),
    id: string(),
  }),
  object({ resource: literal("microDeposit"), action: string(), body: looseObject({ id: string() }), id: string() }),
  object({
    resource: literal("dispute"),
    action: string(),
    body: looseObject({ id: string() }),
    id: string(),
  }),
  object({
    resource: literal("company"),
    action: string(),
    body: looseObject({ applicationStatus: fallback(nullish(string()), null), id: string() }),
    id: string(),
  }),
  object({
    resource: literal("user"),
    action: literal("updated"),
    body: object({
      applicationReason: string(),
      applicationStatus: picklist([
        "approved",
        "pending",
        "needsInformation",
        "needsVerification",
        "manualReview",
        "denied",
        "locked",
        "canceled",
      ]),
      firstName: string(),
      id: string(),
      isActive: boolean(),
      isTermsOfServiceAccepted: boolean(),
      lastName: string(),
    }),
    id: string(),
  }),
]);

export const TransactionPayload = object(
  { bodies: array(looseObject({ action: string() }), "invalid transaction payload") },
  "invalid transaction payload",
);

const Withdrawal = object({
  parameters: tuple([Address, Address, pipe(string(), digits()), Address, number(), array(number()), Hex]),
});

export const PINResponse = pipe(
  object({
    encryptedPin: nullable(object({ iv: string(), data: string() })),
  }),
  transform(({ encryptedPin }) => ({ pin: encryptedPin })),
);

export const cardNameLimit = 26;

const regions = new Intl.DisplayNames(["en"], { type: "region" });

const latin = regex(/^[\d a-z.,#'/&()°-]+$/i, "only latin letters, numbers and basic punctuation");

export const Shipping = strictObject({
  displayName: optional(pipe(string(), minLength(1), maxLength(cardNameLimit), regex(/^[\d a-z.-]+$/i))),
  line1: pipe(string(), minLength(1), maxLength(100), latin),
  line2: optional(pipe(string(), minLength(1), maxLength(100), latin)),
  city: pipe(string(), minLength(1), maxLength(50), latin),
  region: pipe(string(), minLength(1), maxLength(50), latin),
  postalCode: pipe(string(), minLength(1), maxLength(9), regex(/^[\d a-z-]+$/i)),
  countryCode: pipe(string(), regex(/^[A-Z]{2}$/)),
  phoneNumber: pipe(string(), regex(/^\+[1-9]\d{1,14}$/)),
});

const BaseCardRequest = object({
  status: picklist(["active", "canceled", "locked", "notActivated"]),
  limit: object({
    amount: number(),
    frequency: picklist([
      "perAuthorization",
      "per24HourPeriod",
      "per7DayPeriod",
      "per30DayPeriod",
      "perYearPeriod",
      "allTime",
    ]),
  }),
});

const CreateCardRequest = variant("type", [
  object({
    type: literal("virtual"),
    ...BaseCardRequest.entries,
    configuration: object({
      displayName: optional(pipe(string(), maxLength(cardNameLimit))),
      productId: picklist([BASE_PRODUCT_ID, CLASSIC_PRODUCT_ID, PLATINUM_PRODUCT_ID, SIGNATURE_PRODUCT_ID]),
      virtualCardArt: string(),
    }),
  }),
  object({
    type: literal("physical"),
    ...BaseCardRequest.entries,
    configuration: object({
      productId: literal(PHYSICAL_SIGNATURE_PRODUCT_ID),
      displayName: Shipping.entries.displayName,
    }),
    shipping: object({
      ...omit(Shipping, ["displayName"]).entries,
      country: string(),
      method: picklist(["standard", "express", "international"]),
    }),
  }),
]);

const CardResponse = object({
  id: string(),
  userId: string(),
  type: picklist(["physical", "virtual"]),
  status: picklist(["active", "canceled", "locked", "notActivated"]),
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
  last4: pipe(string(), length(4)),
  expirationMonth: pipe(string(), minLength(1), maxLength(2)),
  expirationYear: pipe(string(), length(4)),
});

const CardsResponse = array(
  object({
    id: string(),
    type: picklist(["physical", "virtual"]),
    status: picklist(["notActivated", "active", "locked", "canceled"]),
    last4: pipe(string(), length(4)),
    expirationMonth: pipe(string(), minLength(1), maxLength(2)),
    expirationYear: pipe(string(), length(4)),
  }),
);

const UserResponse = object({
  id: string(),
  firstName: string(),
  lastName: string(),
  email: string(),
  isActive: boolean(),
  phoneCountryCode: optional(string()),
  phoneNumber: optional(string()),
  applicationStatus: picklist([
    "approved",
    "pending",
    "needsInformation",
    "needsVerification",
    "manualReview",
    "denied",
    "locked",
    "canceled",
  ]),
  applicationReason: string(),
});

export const partner = "5lu2sNu0v0ZElC2m77QR3rAZBHLr8PoG"; // cspell:ignore azbh

export function collectors(id: number = chain.id): [Address] {
  return [parse(Address, (accounts.collector as Partial<Record<number, string>>)[id] ?? accounts.collector.default)];
}

const declines = new Map(
  Object.entries({
    "account credit limit exceeded": "transaction declined",
    "associated original auth not found": "transaction declined",
    "bad collection": "transaction declined",
    "block atm (mcc 6011) transaction exceeding 250.00 usd": "atm limit reached. maximum 250 usd per transaction.",
    "block transaction from high-risk merchant category codes": "this merchant is not accepted",
    "block transaction from restricted countries": "merchants from this country are not accepted",
    "block transactions from specified high ecom merchant": "this merchant is not accepted", // cspell:ignore ecom
    "block transactions from specified high-risk e-commerce merchants": "this merchant is not accepted",
    "blocked merchant": "this merchant is not accepted",
    "blocked mcc": "this merchant is not accepted",
    "card canceled": "card canceled",
    "card enrolled to 3ds verification but verification failed": "transaction declined",
    "card locked": "card locked. contact support.",
    "card not activated": "card not active",
    "card spending limit exceeded": "card limit exceeded",
    "cvv mismatch": "transaction declined",
    "cvv2 match fail": "transaction declined",
    "expiry in de14 not matching database stored expiry for this card": "transaction declined",
    "expiry mismatch": "transaction declined",
    frozencard: "frozen card", // cspell:ignore frozencard
    "frozen card": "frozen card",
    "incorrect pin": "transaction declined",
    insufficientaccountliquidity: "insufficient funds", // cspell:ignore insufficientaccountliquidity
    insufficient_funds: "insufficient funds",
    "invalid pin": "transaction declined",
    "invalid pin attempt limit exceeded": "too many invalid pin attempts",
    merchant_blocked: "this merchant is not accepted",
    "no cvv, not chip, is recurring => de39=00": "transaction declined",
    "triggers for transactions from mcc 6050 and 6051": "this merchant is not accepted",
    "unexpected error": "transaction declined",
    "webhook declined": "transaction declined",
    "webhook timeout": "transaction timed out. try again.",
  }),
);

export function declineKey(reason?: null | string) {
  return reason
    ?.toLowerCase()
    .replaceAll(/\[[^\]]*\]/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
}

export function declineMessage(reason?: null | string) {
  const key = declineKey(reason);
  return key
    ? (declines.get(key) ??
        (
          [
            ["advertising services (mcc 7311) transaction velocity limit reached", "advertising limit reached"],
            ["atm (mcc 6011) transaction velocity limit reached", "atm limit reached"],
            ["automatic fuel dispenser velocity limit reached", "fuel limit reached"],
            ["transaction velocity limit reached", "too many transactions. try again later."],
          ] as const
        ).find(([pattern]) => key.includes(pattern))?.[1])
    : undefined;
}

export function markup(spend: {
  authorizationMethod?: null | string;
  localCurrency: string;
  merchantCountry?: null | string;
}) {
  if (
    spend.localCurrency.toLowerCase() !== "usd" ||
    !presentments.has(spend.authorizationMethod ?? "") ||
    !spend.merchantCountry
  )
    return;
  const country = spend.merchantCountry.toUpperCase();
  if (usdCountries.has(country)) return;
  return markups.get(country) ?? { low: 0.029, high: 0.179 };
}

const markups = new Map([
  ["BR", { low: 0.133, high: 0.133 }],
  ["ES", { low: 0.039, high: 0.039 }],
]);

const presentments = new Set(["00", "04", "Electronic Cash Register interface", "Normal presentment"]);

const usdCountries = new Set([
  "AS",
  "AW",
  "BQ",
  "CL",
  "CR",
  "CW",
  "DO",
  "EC",
  "FM",
  "GU",
  "IO",
  "KH",
  "LR",
  "MH",
  "MP",
  "PA",
  "PE",
  "PR",
  "PW",
  "SV",
  "TC",
  "TL",
  "UM",
  "US",
  "UY",
  "VG",
  "VI",
  "ZW",
]);

// TODO remove code below
export function signIssuerOp(
  { account, amount, timestamp }: { account: Address; amount: bigint; timestamp: number },
  issuer: LocalAccount,
  verifyingContract: Hex = issuerCheckerAddress,
  chainId: number = chain.id,
) {
  return issuer.signTypedData({
    domain: { chainId, name: "IssuerChecker", version: "1", verifyingContract },
    types: {
      Collection: [
        { name: "account", type: "address" },
        { name: "amount", type: "uint256" },
        { name: "timestamp", type: "uint40" },
      ],
      Refund: [
        { name: "account", type: "address" },
        { name: "amount", type: "uint256" },
        { name: "timestamp", type: "uint40" },
      ],
    },
    primaryType: amount < 0n ? "Refund" : "Collection",
    message: { account, amount: amount < 0n ? -amount : amount, timestamp },
  });
}

const timeout = ((proposalManager.delay as Record<number, number>)[chain.id] ?? proposalManager.delay.default) * 1000;
const retention = Math.max(timeout, proposalManager.delay.default * 1000);
export const E_DECLINED = new Error("declined");
const lockTimeout = 45 * 60_000;
const keyTimeout = 2 * lockTimeout;
const lockKey = (account: Address) => `card:{${account}}`;
const holdKey = (account: Address, identifier: string, field: string) => `card:{${account}}:${identifier}:${field}`;
const declinedKey = (id: string) => `card:{${id}}:declined`;
const unclaimed = `if redis.call("get", KEYS[1]) == ARGV[1] and redis.call("scard", KEYS[2]) == 0 then
  redis.call("del", KEYS[1])
end
return redis.call("exists", KEYS[1])`; // cspell:ignore scard
function mutex(redis: Redis, account: Address, identifier: string, wait?: number) {
  return new Mutex(redis, lockKey(account), {
    identifier,
    lockTimeout,
    refreshInterval: 0,
    ...(wait === undefined ? { acquiredExternally: true } : { acquireTimeout: wait, retryInterval: 200 }),
  });
}
function owner(redis: Redis, account: Address) {
  return redis.get(`mutex:${lockKey(account)}`);
}
function locked(redis: Redis, account: Address) {
  return redis
    .exists(`mutex:${lockKey(account)}`)
    .then((count) => count === 1)
    .catch((error: unknown): undefined => {
      captureException(error, { level: "warning" });
    });
}
function release(redis: Redis, account: Address, identifier: string) {
  return redis
    .eval(unclaimed, 2, `mutex:${lockKey(account)}`, holdKey(account, identifier, "claims"), identifier)
    .then((count) => count === 1);
}
function reject(redis: Redis, account: Address, identifier: string) {
  return Promise.all([
    redis.set(holdKey(account, identifier, "declined"), 1, "PX", keyTimeout),
    release(redis, account, identifier),
  ]);
}
export async function acquireMutex(
  redis: Redis,
  account: Address,
  id: string,
  lookup: () => Promise<boolean | null> = () => Promise.resolve(false),
  wait = timeout,
) {
  if (await redis.exists(declinedKey(id))) throw E_DECLINED;
  const identifier = `${id}:${randomUUID()}`;
  try {
    await mutex(redis, account, identifier, wait).acquire();
  } catch (error: unknown) {
    reject(redis, account, identifier).catch((error_: unknown) => captureException(error_, { level: "error" }));
    throw error;
  }
  const declined = await redis.exists(declinedKey(id)).catch(async (error: unknown) => {
    await reject(redis, account, identifier).catch((error_: unknown) => captureException(error_, { level: "error" }));
    throw error;
  });
  if (declined) {
    await reject(redis, account, identifier).catch((error: unknown) => captureException(error, { level: "error" }));
    throw E_DECLINED;
  }
  lookup()
    .then((incremental) => incremental !== null && classify(redis, account, identifier, incremental))
    .catch((error: unknown) => captureException(error, { level: "error" }));
  return () => release(redis, account, identifier);
}
async function classify(redis: Redis, account: Address, identifier: string, incremental: boolean) {
  if ((await owner(redis, account)) !== identifier) return;
  const key = holdKey(account, identifier, "incremental");
  if ((await redis.set(key, incremental ? 1 : 0, "PX", keyTimeout, "NX")) === "OK") return incremental;
  return (await redis.get(key)) === "1";
}
async function holder(redis: Redis, account: Address, id: string, lookup: () => Promise<boolean | null>) {
  const identifier = await owner(redis, account);
  if (!identifier?.startsWith(`${id}:`)) return;
  const stored = await redis.get(holdKey(account, identifier, "incremental"));
  if (stored !== null) return { identifier, incremental: stored === "1" };
  const looked = await lookup();
  if (looked === null) throw new Error("unclassified hold");
  const incremental = await classify(redis, account, identifier, looked);
  return incremental === undefined ? undefined : { identifier, incremental };
}
export async function claimMutex(
  redis: Redis,
  account: Address,
  id: string,
  event: string,
  when: (incremental: boolean) => boolean | Promise<boolean>,
  lookup: () => Promise<boolean | null>,
) {
  const hold = await holder(redis, account, id, lookup);
  if (!hold || !(await when(hold.incremental))) return;
  const { identifier, incremental } = hold;
  const claim = randomUUID();
  const claims = holdKey(account, identifier, "claims");
  const sent = holdKey(account, identifier, "sent");
  const declined = holdKey(account, identifier, "declined");
  const drop = async () => {
    await redis.srem(claims, claim); // cspell:ignore srem
    return (await redis.exists(declined)) ? release(redis, account, identifier) : locked(redis, account);
  };
  const refreshed = await redis
    .multi()
    .sadd(claims, claim)
    .pexpire(claims, keyTimeout) // cspell:ignore pexpire
    .pexpire(holdKey(account, identifier, "incremental"), keyTimeout)
    .pexpire(declined, keyTimeout)
    .pexpire(sent, keyTimeout)
    .exec()
    .then(() => mutex(redis, account, identifier).tryAcquire())
    .catch(async (error: unknown) => {
      await drop();
      throw error;
    });
  if (!refreshed) {
    await redis.srem(claims, claim);
    return;
  }
  return {
    sent: () => redis.multi().sadd(sent, event).pexpire(sent, keyTimeout).exec(),
    settle: async (collected: boolean, replayed = false) => {
      if (collected && !(replayed && incremental && (await redis.sismember(sent, event)) === 0)) {
        await redis.srem(claims, claim);
        await mutex(redis, account, identifier).release();
        return locked(redis, account);
      }
      return drop();
    },
  };
}
export async function declineMutex(
  redis: Redis,
  account: Address,
  id: string,
  incremental?: { lookup: () => Promise<boolean | null>; when: (incremental: boolean) => boolean },
) {
  await redis.set(declinedKey(id), 1, "PX", retention);
  const identifier = incremental
    ? await holder(redis, account, id, incremental.lookup).then((hold) =>
        hold && incremental.when(hold.incremental) ? hold.identifier : undefined,
      )
    : await owner(redis, account).then((current) => (current?.startsWith(`${id}:`) ? current : undefined));
  if (identifier === undefined) return locked(redis, account);
  await redis.set(holdKey(account, identifier, "declined"), 1, "PX", keyTimeout);
  return release(redis, account, identifier);
}

const AddressSchema = object({
  line1: pipe(string(), minLength(1), maxLength(100)),
  line2: optional(pipe(string(), minLength(1), maxLength(100))),
  city: pipe(string(), minLength(1), maxLength(50)),
  region: pipe(string(), minLength(1), maxLength(50)),
  country: optional(pipe(string(), minLength(1), maxLength(50))),
  postalCode: pipe(string(), minLength(1), maxLength(15), regex(/^[a-z0-9 -]{1,15}$/i)),
  countryCode: pipe(string(), length(2), regex(/^[A-Z]{2}$/i)),
});

const OnchainRail = picklist(["arbitrum", "avalanche", "base", "celo", "ethereum", "optimism", "polygon", "solana"]);

const PaymentAddress = object({
  addressLine1: pipe(string(), minLength(1), maxLength(100)),
  addressLine2: optional(pipe(string(), minLength(1), maxLength(100))),
  city: pipe(string(), minLength(1), maxLength(50)),
  region: optional(pipe(string(), minLength(1), maxLength(50))),
  postalCode: optional(pipe(string(), minLength(1), maxLength(15))),
  countryCode: pipe(string(), length(2), regex(/^[A-Z]{2}$/)),
});

const Individual = {
  beneficiaryType: literal("individual"),
  beneficiaryFirstName: pipe(string(), minLength(1), maxLength(255)),
  beneficiaryLastName: pipe(string(), minLength(1), maxLength(255)),
};

const Business = {
  beneficiaryType: literal("business"),
  beneficiaryBusinessName: pipe(string(), minLength(1), maxLength(255)),
};

const UsdBank = {
  currency: literal("usd"),
  rail: picklist(["ach", "wire"]),
  thirdParty: boolean(),
  beneficiaryAddress: PaymentAddress,
  bankName: optional(pipe(string(), minLength(1), maxLength(255))),
  accountNumber: pipe(string(), regex(/^\d{4,17}$/)),
  routingNumber: pipe(string(), regex(/^\d{9}$/)),
  bankAccountType: picklist(["checking", "savings"]),
};

const MxnBank = {
  currency: literal("mxn"),
  rail: literal("mx_spei"),
  thirdParty: boolean(),
  clabeNumber: pipe(string(), regex(/^\d{18}$/)), // cspell:ignore clabe
};

export const FiatAccount = union([
  object({ ...Individual, ...UsdBank }),
  object({ ...Business, ...UsdBank }),
  object({ ...Individual, ...MxnBank }),
  object({ ...Business, ...MxnBank }),
]);

const PaymentAccount = object({
  id: string(),
  nickname: string(),
  externalFiatAccount: looseObject({
    accountNumber: optional(string()),
    bankAccountType: optional(picklist(["checking", "savings"])),
    bankName: optional(string()),
    beneficiaryBusinessName: optional(string()),
    beneficiaryFirstName: optional(string()),
    beneficiaryLastName: optional(string()),
    beneficiaryType: optional(picklist(["individual", "business"])),
    clabeNumber: optional(string()),
    currency: string(),
    rail: string(),
    routingNumber: optional(string()),
    thirdParty: optional(boolean()),
  }),
});

const FiatSource = union([
  object({ currency: literal("usd"), rail: picklist(["ach", "wire"]) }),
  object({ currency: literal("mxn"), rail: literal("mx_spei") }),
  object({ currency: literal("brl"), rail: literal("br_pix") }),
]);

const PaymentAccountAddress = object({ type: literal("paymentAccount"), id: string() });

const CreatePaymentRoute = union([
  object({
    source: FiatSource,
    destination: object({
      currency: literal("usdc"),
      rail: OnchainRail,
      address: object({ type: literal("onchain"), address: Address }),
    }),
  }),
  object({
    source: object({ currency: literal("usdc"), rail: OnchainRail }),
    destination: union([
      object({ currency: literal("usd"), rail: picklist(["ach", "wire"]), address: PaymentAccountAddress }),
      object({ currency: literal("mxn"), rail: literal("mx_spei"), address: PaymentAccountAddress }),
    ]),
    refundAddress: Address,
  }),
]);

const PaymentRoute = object({
  id: string(),
  status: picklist(["active", "deactivated", "deleted", "frozen", "pending"]),
  source: object({ currency: string(), rail: string() }),
  destination: object({
    currency: string(),
    rail: string(),
    address: variant("type", [
      object({ type: literal("onchain"), address: string() }),
      object({ type: literal("paymentAccount"), id: string() }),
    ]),
  }),
  depositAddresses: optional(
    array(
      variant("type", [
        object({
          type: literal("fiat"),
          rail: string(),
          accountNumber: optional(string()),
          beneficiaryAddress: optional(string()),
          beneficiaryBankAddress: optional(string()),
          beneficiaryBankName: optional(string()),
          beneficiaryName: optional(string()),
          clabeNumber: optional(string()),
          pixKey: optional(string()),
          routingNumber: optional(string()),
        }),
        object({ type: literal("onchain"), rail: string(), address: Address }),
      ]),
    ),
  ),
  refundAddress: optional(string()),
  transferMessage: optional(string()),
  createdAt: optional(string()),
});

const TransferTransaction = object({
  id: string(),
  transfer: object({
    destination: object({ address: optional(looseObject({ type: string(), id: optional(string()) })) }),
    status: string(),
  }),
});

const ExchangeRate = object({
  exchangeRate: pipe(
    string(),
    regex(/^[\d.]+$/, "positive decimal"),
    check((rate) => Number.isFinite(Number(rate)) && Number.isFinite(1 / Number(rate)), "positive decimal"),
  ),
});

const BirthDate = pipe(
  string(),
  regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD format"),
  check((value) => {
    const date = new Date(value);
    return !Number.isNaN(date.getTime());
  }, "must be a valid date"),
);

const CorporatePerson = object({
  address: AddressSchema,
  birthDate: BirthDate,
  countryOfIssue: pipe(string(), length(2), regex(/^[A-Z]{2}$/i)),
  email: pipe(string(), email()),
  firstName: pipe(string(), trim(), nonEmpty(), maxLength(50)),
  lastName: pipe(string(), trim(), nonEmpty(), maxLength(50)),
  nationalId: pipe(string(), trim(), nonEmpty(), maxLength(50)),
});

const CreateCompanyApplicationRequest = object({
  address: AddressSchema,
  entity: object({
    description: pipe(string(), trim(), nonEmpty(), maxLength(500)),
    industry: pipe(string(), regex(/^\d{6}$/)),
    name: pipe(string(), trim(), nonEmpty(), maxLength(100)),
    registrationNumber: pipe(string(), trim(), nonEmpty(), maxLength(100)),
    taxId: pipe(string(), trim(), nonEmpty(), maxLength(100)),
    website: pipe(string(), trim(), nonEmpty(), maxLength(255), urlValidator()),
  }),
  externalId: string(),
  initialUser: object({
    ...CorporatePerson.entries,
    ipAddress: pipe(string(), maxLength(50), ip()),
    walletAddress: Address,
  }),
  name: pipe(string(), trim(), nonEmpty(), maxLength(100)),
  representatives: array(CorporatePerson),
  sourceKey: string(),
  ultimateBeneficialOwners: array(CorporatePerson),
});

const CreateCompanyUserRequest = object({
  address: optional(AddressSchema),
  birthDate: optional(BirthDate),
  email: pipe(string(), email()),
  externalId: optional(pipe(string(), minLength(1), maxLength(255))),
  firstName: pipe(string(), trim(), nonEmpty(), maxLength(50)),
  lastName: pipe(string(), trim(), nonEmpty(), maxLength(50)),
  phoneCountryCode: optional(string()),
  phoneNumber: optional(string()),
  solanaAddress: optional(pipe(string(), regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/))),
  walletAddress: optional(Address),
});

type Owner = InferInput<typeof CorporatePerson>;

const ApplicationLink = object({
  params: object({ signature: string(), userId: pipe(string(), uuid()) }),
  url: pipe(string(), urlValidator()),
});
const ApplicationReview = {
  applicationCompletionLink: optional(nullable(ApplicationLink)),
  applicationExternalVerificationLink: optional(nullable(ApplicationLink)),
  applicationReason: optional(nullable(string())),
};

export const kycStatus = [
  "needsVerification",
  "needsInformation",
  "manualReview",
  "notStarted",
  "approved",
  "canceled",
  "pending",
  "denied",
  "locked",
] as const;

const CompanyApplicationStatusResponse = object({
  ...ApplicationReview,
  address: fallback(nullish(object({ countryCode: string() })), undefined), // eslint-disable-line unicorn/no-useless-undefined
  applicationStatus: optional(nullable(picklist(kycStatus))),
  externalId: optional(nullable(string())),
  id: string(),
});

const CompanyResponse = object({
  address: object({
    ...AddressSchema.entries,
    country: fallback(AddressSchema.entries.country, undefined), // eslint-disable-line unicorn/no-useless-undefined
    line2: fallback(AddressSchema.entries.line2, undefined), // eslint-disable-line unicorn/no-useless-undefined
  }),
  externalId: optional(nullable(string())),
  name: string(),
});

const CompanyApplicationResponse = object({
  ...CompanyApplicationStatusResponse.entries,
  address: AddressSchema,
  name: string(),
  sourceKey: optional(nullable(string())),
  ultimateBeneficialOwners: optional(nullable(array(object({ ...ApplicationReview, id: string() })))),
});

const CompanyUserResponse = object({
  address: nullish(
    object({
      city: string(),
      country: nullish(string()),
      countryCode: string(),
      line1: string(),
      line2: nullish(string()),
      postalCode: string(),
      region: string(),
    }),
  ),
  applicationCompletionLink: nullish(
    object({
      params: object({ signature: string(), userId: pipe(string(), uuid()) }),
      url: pipe(string(), urlValidator()),
    }),
  ),
  applicationExternalVerificationLink: nullish(
    object({
      params: object({ signature: string(), userId: pipe(string(), uuid()) }),
      url: pipe(string(), urlValidator()),
    }),
  ),
  applicationReason: nullish(string()),
  applicationStatus: picklist([
    "approved",
    "pending",
    "needsInformation",
    "needsVerification",
    "manualReview",
    "denied",
    "locked",
    "canceled",
    "notStarted",
    "tosNotAccepted",
  ]),
  companyId: nullish(pipe(string(), uuid())),
  createdAt: nullish(pipe(string(), isoTimestamp())),
  email: string(),
  externalId: nullish(string()),
  firstName: string(),
  id: pipe(string(), uuid()),
  isActive: boolean(),
  lastName: string(),
  phoneCountryCode: nullish(string()),
  phoneNumber: nullish(string()),
  solanaAddress: nullish(string()),
  sourceKey: nullish(string()),
  updatedAt: nullish(pipe(string(), isoTimestamp())),
  walletAddress: nullish(string()),
});

export const Application = object({
  email: pipe(
    string(),
    email("Invalid email address"),
    metadata({ description: "Email address", examples: ["user@domain.com"] }),
  ),
  lastName: pipe(string(), maxLength(50), metadata({ description: "The person's last name" })),
  firstName: pipe(string(), maxLength(50), metadata({ description: "The person's first name" })),
  nationalId: pipe(string(), maxLength(50), metadata({ description: "The person's national ID" })),
  birthDate: pipe(BirthDate, metadata({ description: "Birth date (YYYY-MM-DD)", examples: ["1970-01-01"] })),
  countryOfIssue: pipe(
    string(),
    length(2),
    regex(/^[A-Z]{2}$/i, "Must be exactly 2 letters"),
    metadata({ description: "The person's country of issue of their national id, as a 2-letter country code" }),
  ),
  phoneCountryCode: pipe(
    string(),
    minLength(1),
    maxLength(3),
    regex(/^\d{1,3}$/, "Must be a valid country code"),
    metadata({ description: "The user's phone country code" }),
  ),
  phoneNumber: pipe(
    string(),
    minLength(1),
    maxLength(15),
    regex(/^\d{1,15}$/, "Must be a valid phone number"),
    metadata({ description: "The user's phone number" }),
  ),
  address: pipe(AddressSchema, metadata({ description: "The person's address" })),
  ipAddress: pipe(
    union([pipe(string(), maxLength(50), ipv4()), pipe(string(), maxLength(50), ipv6())]),
    metadata({ description: "The user's IP address (IPv4 or IPv6)" }),
  ),
  occupation: pipe(string(), maxLength(50), metadata({ description: "The user's occupation" })),
  annualSalary: pipe(string(), maxLength(50), metadata({ description: "The user's annual salary" })),
  accountPurpose: pipe(string(), maxLength(50), metadata({ description: "The user's account purpose" })),
  expectedMonthlyVolume: pipe(string(), maxLength(50), metadata({ description: "The user's expected monthly volume" })),
  isTermsOfServiceAccepted: pipe(
    boolean(),
    literal(true),
    metadata({ description: "Whether the user has accepted the terms of service" }),
  ),
});

export const SubmitApplicationRequest = union([
  Application,
  object({ key: string(), iv: string(), ciphertext: string(), tag: string() }),
]);

export const UpdateApplicationRequest = object({
  ...partial(omit(Application, ["email", "phoneCountryCode", "phoneNumber", "address"])).entries,
  address: optional(AddressSchema),
});

const ApplicationResponse = object({
  id: pipe(string(), maxLength(50)),
  applicationStatus: pipe(string(), maxLength(50)),
});

const ApplicationStatusResponse = object({
  id: string(),
  applicationStatus: picklist(kycStatus),
  applicationReason: optional(string()),
});

export type Customer = { companyId: string } | { userId: string };

function list(customer: Customer, cursor?: string) {
  return String(new URLSearchParams({ ...customer, limit: "100", ...(cursor && { cursor }) }));
}

export const Tenant = picklist(cards.tenant.enumValues);
export type Tenant = InferOutput<typeof Tenant>;

export const home = (): Tenant => (isBase ? "BASE" : "OP");

export const other = (): Tenant => (isBase ? "OP" : "BASE");

export const served = (): Tenant[] => (isBase ? [home()] : [home(), other()]);

export function programChain(tenant: Tenant) {
  if (tenant === home()) return chain.id;
  if (chain.id === anvil.id) return moonbeamDev.id;
  if (tenant === "BASE") return chain.testnet ? baseSepolia.id : base.id;
  return chain.testnet ? optimismSepolia.id : optimism.id;
}
