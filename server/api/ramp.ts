import {
  captureException,
  getActiveSpan,
  getIsolationScope,
  getRootSpan,
  logger,
  setUser,
  spanToJSON,
  startInactiveSpan,
} from "@sentry/core";
import { getCountryCode } from "@vvo/tzdb";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { describeRoute, resolver } from "hono-openapi";
import { v5 } from "uuid";
import {
  array,
  boolean,
  check,
  decimal,
  fallback,
  getDotPath,
  is,
  literal,
  maxLength,
  nonEmpty,
  object,
  optional,
  parse,
  picklist,
  pipe,
  regex,
  safeParse,
  string,
  toLowerCase,
  transform,
  trim,
  union,
  url,
  uuid,
  ValiError,
  variant,
  type BaseIssue,
  type InferInput,
  type InferOutput,
} from "valibot";
import { isAddressEqual, parseUnits } from "viem";

import chain, {
  exaPreviewerAbi,
  exaPreviewerAddress,
  marketAbi,
  marketUSDCAddress,
} from "@exactly/common/generated/chain";
import parsePay from "@exactly/common/pay";
import ProposalType, { decodeWithdraw } from "@exactly/common/ProposalType";
import { business } from "@exactly/common/tenants";
import { Address, Hash, Hex } from "@exactly/common/validation";
import { proposalManager } from "@exactly/plugin/deploy.json";

import { canRetry } from "./kyc";
import { credentials, transactions } from "../database/schema";
import clientIP from "../utils/clientIP";
import { BusinessApplicationError } from "../utils/panda";
import { inPayTrace, linked } from "../utils/payTrace";
import {
  ADDRESS_TEMPLATE,
  getAllowedMantecaIds,
  idClassToBridge,
  identificationClasses,
  isMissingOrNull,
  MANTECA_TEMPLATE_EXTRA_FIELDS,
  MANTECA_TEMPLATE_WITH_ID_CLASS,
  PANDA_TEMPLATE,
  PAY_TEMPLATE,
  syncing,
} from "../utils/persona";
import publicClient from "../utils/publicClient";
import {
  evmNetworks,
  ExternalAccount,
  ExternalAccountId,
  ExternalAccountInput,
  fiatByBridgeCurrency,
  fiatCurrencies,
  settlementRail,
  SourceNetwork,
  UpdateExternalAccountInput,
} from "../utils/ramps/bridge";
import {
  classify,
  currencies,
  currenciesOf,
  decodeNonceKey,
  encodeNonceKey,
  findOperation,
  isSender,
  licenseWins,
  offramp,
  offrampAmount,
  offrampExpiry,
  offrampPrice,
  payCountry,
  payCurrencies,
  payDocument,
  payerDocuments,
  payStep,
  taxCountries,
  userStatuses,
  withdrawable,
  withLicenses,
} from "../utils/ramps/manteca";
import * as Panda from "../utils/ramps/panda";
import { session, signals } from "../utils/sardine";
import ServiceError from "../utils/ServiceError";
import vValidator from "../utils/validator";
import validatorHook from "../utils/validatorHook";
import { checkDelay, getPayment, PayCompleted, Payment } from "../workers/pay/job";

import type * as schema from "../database/schema";
import type { Auth } from "../middleware/auth";
import type createPanda from "../utils/panda";
import type createPersona from "../utils/persona";
import type createBridge from "../utils/ramps/bridge";
import type createManteca from "../utils/ramps/manteca";
import type { DestinationResponse, OfframpSynthetic } from "../utils/ramps/manteca";
import type createSardine from "../utils/sardine";
import type createPay from "../workers/pay/queue";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";

export default function route({
  auth,
  bridge,
  database,
  manteca,
  panda,
  persona,
  pay,
  redis,
  sardine,
}: {
  auth: Auth;
  bridge: ReturnType<typeof createBridge>;
  database: NodePgDatabase<typeof schema>;
  manteca: ReturnType<typeof createManteca>;
  panda: ReturnType<typeof createPanda>;
  pay: ReturnType<typeof createPay>;
  persona: ReturnType<typeof createPersona>;
  redis: Redis;
  sardine: ReturnType<typeof createSardine>;
}) {
  function getBasicAccount(credentialId: string) {
    return persona.getAccount(credentialId, "basic").catch((error: unknown): undefined => {
      if (error instanceof ValiError && error.issues.every((issue: BaseIssue<unknown>) => isMissingOrNull(issue))) {
        return;
      }
      throw error;
    });
  }
  function getMantecaAccount(credentialId: string) {
    return persona.getAccount(credentialId, "manteca").catch((error: unknown) => {
      if (!(error instanceof ValiError)) throw error;
      if (error.issues.every((issue: BaseIssue<unknown>) => isMissingOrNull(issue))) return;
      throw new Error("unexpected persona account", {
        cause: error.issues.map((issue: BaseIssue<unknown>) => ({ type: issue.type, path: getDotPath(issue) })),
      });
    });
  }
  return new Hono()
    .get(
      "/",
      auth,
      describeRoute({
        summary: "Get ramp providers",
        description:
          "Get the onramp and offramp currencies and the onboarding status of the authenticated user in each provider. Manteca offramp currencies are listed only with `offramp=manteca`, sent by clients that can cash out through manteca. Any other `offramp` value is ignored.",
        tags: ["Ramp"],
        security: [{ credentialAuth: [] }],
        responses: {
          200: {
            description: "Ramp providers",
            content: {
              "application/json": {
                schema: resolver(object({ manteca: ProviderInfo, bridge: ProviderInfo, panda: ProviderInfo })),
              },
            },
          },
          400: {
            description: "Bad request",
            content: {
              "application/json": {
                schema: resolver(
                  object({
                    code: picklist(["bad request", "no credential"]),
                    legacy: optional(string()),
                    message: optional(array(string())),
                  }),
                ),
              },
            },
          },
        },
      }),
      vValidator(
        "query",
        object({
          countryCode: optional(string()),
          offramp: fallback(optional(literal("manteca")), () => undefined),
          redirectURL: optional(pipe(string(), url())),
          panda: optional(literal("true")),
        }),
        validatorHook(),
      ),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");

        const countryCode = c.req.valid("query").countryCode;
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true, bridgeId: true, pandaId: true, salt: true },
        });
        if (!credential) return c.json({ code: "no credential" }, 400);
        const account = parse(Address, credential.account);
        setUser({ id: account });

        const redirectURL = c.req.valid("query").redirectURL;
        const accountType = parse(Address, credential.salt) === business ? "business" : "consumer";
        const lookup =
          credential.bridgeId && c.req.valid("query").panda && (credential.pandaId || accountType === "business")
            ? credential.bridgeId
            : undefined;
        const unknown = (error: unknown): undefined => {
          captureException(error, { level: "error", contexts: { credential } });
        };
        const [mantecaProvider, bridgeProvider, pandaProvider, onrampAccounts, offrampAccounts] = await Promise.all([
          accountType === "business"
            ? { onramp: { currencies: [] }, offramp: { currencies: [] }, status: "NOT_AVAILABLE" as const }
            : manteca.getProvider(account, countryCode).catch((error: unknown) => {
                captureException(error, { level: "error", contexts: { credential, params: { countryCode } } });
                return { onramp: { currencies: [] }, offramp: { currencies: [] }, status: "NOT_AVAILABLE" as const };
              }),
          bridge
            .getProvider(
              {
                accountType,
                credentialId,
                customerId: credential.bridgeId,
                countryCode,
                redirectURL,
              },
              persona,
            )
            .catch((error: unknown) => {
              captureException(error, { level: "error", contexts: { credential, params: { countryCode } } });
              return {
                onramp: { currencies: [] },
                offramp: { currencies: [] },
                status: "NOT_AVAILABLE" as const,
              };
            }),
          c.req.valid("query").panda
            ? Panda.getProvider(panda, { ...credential, id: credentialId }).catch((error: unknown) => {
                captureException(error, { level: "error", contexts: { credential } });
                return { onramp: { currencies: [] }, offramp: { currencies: [] }, status: "NOT_AVAILABLE" as const };
              })
            : { onramp: { currencies: [] }, offramp: { currencies: [] }, status: "NOT_AVAILABLE" as const },
          lookup
            ? bridge
                .getVirtualAccounts(lookup)
                .then((virtualAccounts) =>
                  virtualAccounts.flatMap(({ destination, source_deposit_instructions, status }) => {
                    const currency = fiatByBridgeCurrency[source_deposit_instructions.currency];
                    return status === "activated" && destination.payment_rail === settlementRail() && currency
                      ? [currency]
                      : [];
                  }),
                )
                .catch(unknown)
            : [],
          lookup
            ? bridge
                .listExternalAccounts(lookup)
                .then((externalAccounts) => externalAccounts.map(({ currency }) => currency))
                .catch(unknown)
            : [],
        ]);

        const covered = (ramp: "offramp" | "onramp") =>
          fiatCurrencies.filter(
            (currency) =>
              (bridgeProvider[ramp].currencies as readonly unknown[]).includes(currency) &&
              (pandaProvider[ramp].currencies as readonly string[]).includes(currency),
          );
        const shared = { onramp: covered("onramp"), offramp: covered("offramp") };
        const existing = {
          onramp: onrampAccounts ?? shared.onramp,
          offramp: offrampAccounts ?? shared.offramp,
        };
        const replacedCurrencies = {
          onramp: shared.onramp.filter((currency) => existing.onramp.includes(currency)),
          offramp: shared.offramp.filter((currency) => existing.offramp.includes(currency)),
        };
        const replaced = {
          onramp: new Set<string>(
            pandaProvider.onramp.currencies.filter(
              (currency) => !(replacedCurrencies.onramp as readonly string[]).includes(currency),
            ),
          ),
          offramp: new Set<string>(
            pandaProvider.offramp.currencies.filter(
              (currency) => !(replacedCurrencies.offramp as readonly string[]).includes(currency),
            ),
          ),
        };
        const kept = <T>(listed: undefined | { offramp: T[]; onramp: T[] }) => {
          if (!listed) return;
          const on = listed.onramp.filter((item) => typeof item !== "string" || !replaced.onramp.has(item));
          const off = listed.offramp.filter((item) => typeof item !== "string" || !replaced.offramp.has(item));
          return on.length > 0 || off.length > 0 ? { onramp: on, offramp: off } : undefined;
        };
        const kycCurrencies = kept("kycCurrencies" in bridgeProvider ? bridgeProvider.kycCurrencies : undefined);
        const reviewCurrencies = kept(
          "reviewCurrencies" in bridgeProvider ? bridgeProvider.reviewCurrencies : undefined,
        );
        return c.json(
          {
            manteca: {
              provider: "manteca" as const,
              ...mantecaProvider,
              ...(c.req.valid("query").offramp !== "manteca" && { offramp: { currencies: [] } }),
            } satisfies InferInput<typeof ProviderInfo>,
            bridge: {
              provider: "bridge" as const,
              ...bridgeProvider,
              onramp: {
                currencies: bridgeProvider.onramp.currencies.filter(
                  (item) => typeof item !== "string" || !replaced.onramp.has(item),
                ),
              },
              offramp: {
                currencies: bridgeProvider.offramp.currencies.filter(
                  (item) => typeof item !== "string" || !replaced.offramp.has(item),
                ),
              },
              kycCurrencies,
              reviewCurrencies,
              ...((replacedCurrencies.onramp.length > 0 || replacedCurrencies.offramp.length > 0) && {
                replacedCurrencies,
              }),
            } satisfies InferInput<typeof ProviderInfo>,
            panda: {
              provider: "panda" as const,
              ...pandaProvider,
              onramp: {
                currencies:
                  (mantecaProvider.status === "ACTIVE" ||
                    mantecaProvider.status === "NOT_STARTED" ||
                    mantecaProvider.status === "ONBOARDING") &&
                  (mantecaProvider.onramp.currencies as readonly string[]).includes("BRL")
                    ? pandaProvider.onramp.currencies.filter((currency) => currency !== "BRL")
                    : pandaProvider.onramp.currencies,
              },
            } satisfies InferInput<typeof ProviderInfo>,
          },
          200,
        );
      },
    )
    .get(
      "/quote",
      auth,
      describeRoute({
        summary: "Get ramp quote",
        description:
          "Get the quote and the deposit details of `currency` in `provider` for the authenticated user. A currency the provider doesn't support returns `400` with `unsupported currency`.",
        tags: ["Ramp"],
        security: [{ credentialAuth: [] }],
        responses: {
          200: {
            description: "Quote and deposit details",
            content: { "application/json": { schema: resolver(RampResponse) } },
          },
          400: {
            description: "Quote not available",
            content: {
              "application/json": {
                schema: resolver(
                  object({
                    code: picklist([
                      "account pending",
                      "bad request",
                      "external account currency mismatch",
                      "external account not found",
                      "external account not supported",
                      "invalid deposit address",
                      "no credential",
                      "not approved",
                      "not available",
                      "not started",
                      "not supported",
                      "unsupported currency",
                      "route in review",
                      "route on hold",
                      "transfer not found",
                      "unavailable currency",
                    ]),
                    legacy: optional(string()),
                    message: optional(array(string())),
                  }),
                ),
              },
            },
          },
          503: {
            description: "Quote unavailable",
            content: { "application/json": { schema: resolver(object({ code: literal("no quote") })) } },
          },
        },
      }),
      vValidator(
        "query",
        variant("provider", [
          object({
            currency: picklist(currencies),
            direction: optional(literal("onramp")),
            provider: literal("manteca"),
          }),
          object({
            currency: payCurrencies,
            direction: literal("pay"),
            provider: literal("manteca"),
          }),
          object({
            currency: literal("ARS"),
            direction: literal("offramp"),
            provider: literal("manteca"),
          }),
          object({
            currency: picklist(Panda.currencies),
            direction: optional(literal("onramp")),
            provider: literal("panda"),
          }),
          object({
            currency: picklist(Panda.offrampCurrencies),
            direction: literal("offramp"),
            externalAccountId: ExternalAccountId,
            provider: literal("panda"),
          }),
          object({
            currency: picklist(fiatCurrencies),
            direction: optional(literal("onramp")),
            provider: literal("bridge"),
          }),
          object({
            currency: picklist(fiatCurrencies),
            direction: literal("offramp"),
            externalAccountId: ExternalAccountId,
            provider: literal("bridge"),
            source: optional(picklist(SourceNetwork)),
          }),
          object({
            address: Address,
            currency: literal("USDC"),
            direction: literal("offramp"),
            network: literal("BASE"),
            provider: literal("bridge"),
            source: optional(picklist(SourceNetwork)),
          }),
          object({
            address: string(),
            currency: literal("USDC"),
            direction: literal("offramp"),
            network: literal("SOLANA"),
            provider: literal("bridge"),
            source: optional(picklist(SourceNetwork)),
          }),
          object({
            address: string(),
            currency: literal("USDC"),
            direction: literal("offramp"),
            memo: string(),
            network: literal("STELLAR"),
            provider: literal("bridge"),
            source: optional(picklist(SourceNetwork)),
          }),
          object({
            address: string(),
            currency: literal("USDT"),
            direction: literal("offramp"),
            network: literal("TRON"),
            provider: literal("bridge"),
            source: optional(picklist(SourceNetwork)),
          }),
          object({
            currency: literal("USDT"),
            direction: optional(literal("onramp")),
            network: literal("TRON"),
            provider: literal("bridge"),
          }),
          object({
            currency: literal("USDC"),
            direction: optional(literal("onramp")),
            network: picklist([...evmNetworks, "SOLANA", "STELLAR"]),
            provider: literal("bridge"),
          }),
        ]),
        validatorHook(),
      ),
      async (c) => {
        const query = c.req.valid("query");
        const { credentialId } = c.req.valid("cookie");
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true, bridgeId: true, pandaId: true, salt: true },
        });
        if (!credential) return c.json({ code: "no credential" }, 400);
        const account = parse(Address, credential.account);
        setUser({ id: account });

        switch (query.provider) {
          case "manteca": {
            if (query.direction === "pay" || query.direction === "offramp") {
              try {
                const [quote, min] = await Promise.all([
                  manteca.getQuote(`USDC_${query.currency}`),
                  manteca.getMinimum(),
                ]);
                if (!quote) return c.json({ code: "no quote" }, 503);
                return c.json({ quote, depositInfo: [], min } satisfies InferOutput<typeof RampResponse>, 200);
              } catch (error) {
                if (error instanceof Error && error.message === "not supported currency") {
                  return c.json({ code: "unsupported currency" }, 400);
                }
                throw error;
              }
            }
            const mantecaUser = await manteca.getUser(account);
            if (!mantecaUser) return c.json({ code: "not started" }, 400);
            if (classify("user", userStatuses, mantecaUser.status, "UNKNOWN") !== "ACTIVE") {
              return c.json({ code: "not approved" }, 400);
            }
            try {
              const [details, quote] = await Promise.all([
                manteca.getDepositDetails(account, query.currency, mantecaUser.exchange),
                manteca.getQuote(`USDC_${query.currency}`).catch(() => undefined),
              ]);
              const depositInfo: InferOutput<typeof RampResponse>["depositInfo"] = details;
              return c.json({ quote: quote satisfies QuoteResponse, depositInfo }, 200);
            } catch (error) {
              if (error instanceof Error && error.message === "account pending") {
                return c.json({ code: error.message }, 400);
              }
              captureException(error, { level: "error", contexts: { credential } });
              if (error instanceof Error && error.message === "not supported currency") {
                return c.json({ code: "unsupported currency" }, 400);
              }
              throw error;
            }
          }
          case "bridge": {
            if (!credential.bridgeId) return c.json({ code: "not started" }, 400);
            const bridgeUser = await bridge.getCustomer(credential.bridgeId);
            if (!bridgeUser) return c.json({ code: "not started" }, 400);
            if (bridgeUser.status !== "active") return c.json({ code: "not approved" }, 400);
            const quote = (await bridge.getQuote("USD", query.currency)) satisfies QuoteResponse;

            if (query.direction === "offramp") {
              if ("network" in query) {
                try {
                  return c.json(
                    {
                      quote,
                      depositInfo: await bridge.getCryptoOfframpDepositDetails(
                        query.currency,
                        query.network,
                        query.address,
                        parse(Address, credential.account),
                        bridgeUser,
                        query.network === "STELLAR" ? query.memo : undefined,
                        query.source,
                      ),
                    } satisfies InferOutput<typeof RampResponse>,
                    200,
                  );
                } catch (error) {
                  if (
                    error instanceof Error &&
                    !(error instanceof ServiceError) &&
                    is(picklist(["invalid deposit address", "not supported"]), error.message)
                  )
                    return c.json({ code: error.message }, 400);
                  throw error;
                }
              }
              try {
                return c.json(
                  {
                    quote,
                    depositInfo: await bridge.getOfframpDepositDetails(
                      query.externalAccountId,
                      credential.account,
                      bridgeUser,
                      query.currency,
                      query.source,
                    ),
                  } satisfies InferOutput<typeof RampResponse>,
                  200,
                );
              } catch (error) {
                if (
                  error instanceof Error &&
                  !(error instanceof ServiceError) &&
                  is(
                    picklist([
                      "external account not found",
                      "external account not supported",
                      "external account currency mismatch",
                      "transfer not found",
                    ]),
                    error.message,
                  )
                )
                  return c.json({ code: error.message }, 400);
                throw error;
              }
            }

            if ("network" in query) {
              try {
                return c.json(
                  {
                    quote,
                    depositInfo: await bridge.getCryptoDepositDetails(
                      query.currency,
                      query.network,
                      credential.account,
                      bridgeUser,
                    ),
                  } satisfies InferOutput<typeof RampResponse>,
                  200,
                );
              } catch (error) {
                if (
                  error instanceof Error &&
                  !(error instanceof ServiceError) &&
                  (error.message === "not supported" || error.message === "not available")
                )
                  return c.json({ code: error.message }, 400);
                throw error;
              }
            }

            try {
              return c.json(
                {
                  quote,
                  depositInfo: await bridge.getDepositDetails(query.currency, credential.account, bridgeUser),
                } satisfies InferOutput<typeof RampResponse>,
                200,
              );
            } catch (error) {
              if (
                error instanceof Error &&
                !(error instanceof ServiceError) &&
                is(picklist(["not available", "unavailable currency"]), error.message)
              )
                return c.json({ code: error.message }, 400);
              throw error;
            }
          }
          case "panda": {
            const found = await Panda.getCustomer(panda, { ...credential, id: credentialId });
            if (!found) return c.json({ code: "not started" }, 400);
            if (!(await found.approved())) return c.json({ code: "not approved" }, 400);
            try {
              if (query.direction === "offramp") {
                const depositInfo = await Panda.getOfframpDepositDetails(
                  found.panda,
                  found.customer,
                  account,
                  query.externalAccountId,
                  query.currency,
                );
                const quote = await Panda.getQuote(found.panda, "offramp", query.currency, depositInfo[0]?.rail);
                if (!quote) return c.json({ code: "no quote" }, 503);
                return c.json({ quote, depositInfo } satisfies InferOutput<typeof RampResponse>, 200);
              }
              const [quote, depositInfo] = await Promise.all([
                Panda.getQuote(found.panda, "onramp", query.currency),
                Panda.getDepositDetails(found.panda, found.customer, account, query.currency),
              ]);
              return c.json({ quote, depositInfo } satisfies InferOutput<typeof RampResponse>, 200);
            } catch (error) {
              if (error instanceof ServiceError) throw error;
              if (error instanceof Error && error.message === "external account not found") {
                return c.json({ code: "external account not found" }, 400);
              }
              if (error instanceof Error && error.message === "currency mismatch") {
                return c.json({ code: "external account currency mismatch" }, 400);
              }
              if (error instanceof Error && error.message === "pending route") {
                return c.json({ code: "route in review" }, 400);
              }
              if (error instanceof Error && error.message === "not active route") {
                return c.json({ code: "route on hold" }, 400);
              }
              throw error;
            }
          }
        }
      },
    )
    .post(
      "/",
      auth,
      describeRoute({
        summary: "Start ramp onboarding",
        description: `
Onboard the authenticated user in \`provider\`.

Returns \`pending\` while a verification is in review. When manteca needs a liveness check, returns \`liveness required\` with the link to open in \`url\`, or \`liveness pending\` while the link is not ready yet. When the provider needs more information, returns \`400\` with the persona inquiry to complete in \`inquiryId\` and \`sessionToken\`.
        `,
        tags: ["Ramp"],
        security: [{ credentialAuth: [] }],
        responses: {
          200: {
            description: "Onboarding started",
            content: {
              "application/json": {
                schema: resolver(
                  union([
                    object({ code: picklist(["ok", "pending", "liveness pending"]) }),
                    object({ code: literal("liveness required"), url: string() }),
                  ]),
                ),
              },
            },
          },
          400: {
            description: "Onboarding not available",
            content: {
              "application/json": {
                schema: resolver(
                  object({
                    code: picklist([
                      "already onboarded",
                      "bad kyb",
                      "bad onboarding",
                      "bad request",
                      "denylisted country",
                      "email already exists",
                      "failed",
                      "invalid address",
                      "invalid legal id",
                      "missing fields",
                      "no credential",
                      "no document",
                      "not approved",
                      "not available",
                      "not enabled",
                      "not started",
                      "not supported",
                      "not supported chain id",
                      "processing",
                    ]),
                    legacy: optional(string()),
                    message: optional(array(string())),
                    inquiryId: optional(string()),
                    sessionToken: optional(string()),
                  }),
                ),
              },
            },
          },
        },
      }),
      vValidator(
        "json",
        variant("provider", [
          object({ provider: literal("bridge"), acceptedTermsId: string() }),
          object({ provider: literal("manteca") }),
        ]),
        validatorHook({ code: "bad onboarding" }),
      ),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");
        const onboarding = c.req.valid("json");
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true, bridgeId: true, salt: true },
        });
        if (!credential) return c.json({ code: "no credential" }, 400);
        const account = parse(Address, credential.account);
        setUser({ id: account });

        const accountType = parse(Address, credential.salt) === business ? "business" : "consumer";
        switch (onboarding.provider) {
          case "manteca":
            if (accountType === "business") return c.json({ code: "not supported" }, 400);
            try {
              const result = await manteca.onboarding(account, credentialId, persona, redis);
              if (result === "pending") return c.json({ code: "pending" }, 200);
              if (result === "not ready") return c.json({ code: "liveness pending" }, 200);
              if (result) return c.json({ code: "liveness required", url: result.url }, 200);
            } catch (error) {
              if (error instanceof Error && error.message === "manteca user inactive") {
                return c.json({ code: "not approved" }, 400);
              }
              if (
                !(
                  error instanceof Error &&
                  is(picklist(["missing fields", "no document", "not supported chain id"]), error.message)
                )
              ) {
                captureException(error, { level: "error", contexts: { credential } });
              }
              if (error instanceof Error) {
                switch (error.message) {
                  case "not supported chain id":
                    return c.json({ code: error.message }, 400);
                  case "missing fields": {
                    let template: Awaited<ReturnType<(typeof persona)["getPendingInquiryTemplate"]>>;
                    try {
                      template = await persona.getPendingInquiryTemplate(credentialId, "manteca");
                    } catch (templateError: unknown) {
                      if (templateError instanceof Error && templateError.message === "not supported") {
                        return c.json({ code: templateError.message }, 400);
                      }
                      throw templateError;
                    }
                    if (!template) return c.json({ code: "pending" }, 200);
                    const inquiry = await persona.getLatestInquiry(credentialId, template);
                    if (
                      syncing(inquiry) ||
                      inquiry?.attributes.status === "completed" ||
                      inquiry?.attributes.status === "needs_review"
                    ) {
                      return c.json({ code: "pending" }, 200);
                    }
                    if (
                      inquiry?.attributes.status === "declined" ||
                      (inquiry?.attributes.status === "failed" && !(await canRetry(credentialId, template, persona)))
                    ) {
                      return c.json({ code: "failed" }, 400);
                    }
                    const { inquiryId, sessionToken } = await getOrCreateInquiry(
                      credentialId,
                      template,
                      persona,
                      inquiry,
                    );
                    return c.json({ code: error.message, inquiryId, sessionToken }, 400);
                  }
                  case "owner conflict":
                    return c.json({ code: "not approved" }, 400);
                  case "no document": {
                    const verification = await persona.getLatestInquiry(credentialId, MANTECA_TEMPLATE_WITH_ID_CLASS);
                    const idClass = verification?.attributes.fields?.["selected-id-class-1"];
                    const documents = is(object({ country: string(), idClasses: array(string()) }), error.cause)
                      ? error.cause
                      : undefined;
                    const allowed =
                      !!documents && !!getAllowedMantecaIds(documents.country)?.some(({ id }) => id === idClass);
                    const documented = allowed && verification?.attributes.status === "approved";
                    if (
                      ((verification?.attributes.status === "completed" ||
                        verification?.attributes.status === "needs_review") &&
                        (allowed || !idClass)) ||
                      (allowed && syncing(verification))
                    ) {
                      return c.json({ code: "pending" }, 200);
                    }
                    const message = documented
                      ? typeof idClass === "string" && documents.idClasses.includes(idClass)
                        ? "document unusable"
                        : "document not added"
                      : error.message;
                    captureException(documented ? new Error(message, { cause: error }) : error, {
                      level: documented ? "error" : "warning",
                      fingerprint: ["{{ default }}", message],
                      contexts: {
                        credential,
                        inquiry: { id: verification?.id, status: verification?.attributes.status, idClass },
                      },
                    });
                    return c.json({ code: error.message }, 400);
                  }
                  case "invalid legal id": {
                    const { inquiryId, sessionToken } = await getOrCreateInquiry(
                      credentialId,
                      MANTECA_TEMPLATE_EXTRA_FIELDS,
                      persona,
                      await persona.getInquiry(credentialId, MANTECA_TEMPLATE_EXTRA_FIELDS),
                    );
                    return c.json({ code: error.message, inquiryId, sessionToken }, 400);
                  }
                }
              }
              throw error;
            }
            break;
          case "bridge":
            try {
              await bridge.onboarding(
                {
                  accountType,
                  acceptedTermsId: onboarding.acceptedTermsId,
                  credentialId,
                  customerId: credential.bridgeId,
                },
                database,
                persona,
                async () => {
                  const headers = safeParse(clientIP({}), c.req.header());
                  const device = signals(c, headers.success ? headers.output.ip : undefined);
                  const sessionKey = await redis.get(session(credentialId)).catch((error: unknown) => {
                    captureException(error, { level: "error" });
                    return null;
                  });
                  const risk = await sardine.customer({
                    flow: { name: "bridge onboarding", type: "onboarding" },
                    checkpoints: ["onboarding"],
                    ...(sessionKey && { sessionKey }),
                    customer: { id: credentialId, type: "customer" },
                    ...(device && { device }),
                  });
                  if (risk.status !== "Success") throw new Error("sardine timeout");
                  getActiveSpan()?.setAttributes({ "exa.risk": risk.level, "exa.score": risk.customer?.score });
                  if (risk.level === "very_high") throw new Error("not available");
                },
              );
            } catch (error) {
              if (error instanceof BusinessApplicationError) return c.json({ code: error.code }, 400);
              const inquiry =
                error instanceof Error &&
                (error.message === "missing fields" ||
                  (error.message === "not enabled" && error.cause === "missing fields"))
                  ? await persona
                      .getLatestInquiry(credentialId, PANDA_TEMPLATE)
                      .catch((personaError: unknown): undefined => {
                        if (error.message !== "not enabled") throw personaError;
                        captureException(personaError, { level: "error", contexts: { credential } });
                      })
                  : undefined;
              if (syncing(inquiry)) return c.json({ code: "pending" }, 200);
              if (
                !(
                  error instanceof Error &&
                  (error.message === "missing fields" ||
                    error.message === "no document" ||
                    error.message === "not available")
                )
              ) {
                captureException(error, { level: "error", contexts: { credential } });
              }
              if (error instanceof ServiceError && error.status === 422) return c.json({ code: "not supported" }, 400);
              if (error instanceof Error) {
                switch (error.message) {
                  case "denylisted country":
                  case "email already exists":
                  case "not available":
                  case "not enabled":
                  case "not supported chain id":
                    return c.json({ code: error.message }, 400);
                  case "invalid address": {
                    const { inquiryId, sessionToken } = await getOrCreateInquiry(
                      credentialId,
                      ADDRESS_TEMPLATE,
                      persona,
                      await persona.getInquiry(credentialId, ADDRESS_TEMPLATE),
                    );
                    return c.json({ code: error.message, inquiryId, sessionToken }, 400);
                  }
                  case "no document": {
                    const verification = await persona.getLatestInquiry(credentialId, MANTECA_TEMPLATE_WITH_ID_CLASS);
                    const idClass = safeParse(
                      picklist(identificationClasses),
                      verification?.attributes.fields?.["selected-id-class-1"],
                    );
                    const documented =
                      verification?.attributes.status === "approved" &&
                      idClass.success &&
                      !!idClassToBridge[idClass.output];
                    if (
                      verification?.attributes.status === "completed" ||
                      verification?.attributes.status === "needs_review" ||
                      (documented && syncing(verification))
                    ) {
                      return c.json({ code: "pending" }, 200);
                    }
                    captureException(documented ? new Error("document not added", { cause: error }) : error, {
                      level: documented ? "error" : "warning",
                      fingerprint: ["{{ default }}", documented ? "document not added" : "no document"],
                      contexts: {
                        credential,
                        inquiry: {
                          id: verification?.id,
                          status: verification?.attributes.status,
                          idClass: idClass.output,
                        },
                      },
                    });
                    if (
                      verification?.attributes.status === "declined" ||
                      (verification?.attributes.status === "failed" &&
                        !(await canRetry(credentialId, MANTECA_TEMPLATE_WITH_ID_CLASS, persona)))
                    ) {
                      return c.json({ code: "failed" }, 400);
                    }
                    const { inquiryId, sessionToken } = await getOrCreateInquiry(
                      credentialId,
                      MANTECA_TEMPLATE_WITH_ID_CLASS,
                      persona,
                      verification,
                    );
                    return c.json({ code: error.message, inquiryId, sessionToken }, 400);
                  }
                  case "missing fields": {
                    if (inquiry?.attributes.status === "completed" || inquiry?.attributes.status === "needs_review") {
                      return c.json({ code: "pending" }, 200);
                    }
                    if (
                      inquiry?.attributes.status === "declined" ||
                      (inquiry?.attributes.status === "failed" &&
                        !(await canRetry(credentialId, PANDA_TEMPLATE, persona)))
                    ) {
                      return c.json({ code: "failed" }, 400);
                    }
                    const { inquiryId, sessionToken } = await getOrCreateInquiry(
                      credentialId,
                      PANDA_TEMPLATE,
                      persona,
                      inquiry,
                    );
                    return c.json({ code: error.message, inquiryId, sessionToken }, 400);
                  }
                }
              }
              throw error;
            }
            break;
        }
        return c.json({ code: "ok" }, 200);
      },
    )
    .get(
      "/pay",
      auth,
      describeRoute({
        summary: "Get pay availability",
        description: `
Whether the authenticated user can pay where the device is, and the currencies the user can pay in. A user with no panda account on either deployment, because kyc isn't approved and no application was submitted, can't pay yet, and gets that answer without the server calling any provider. Send the IANA time zone of the device in the \`time-zone\` header. \`currencies\` lists the currencies of the countries where pay is live and where the user has a document that can pay, as the lock takes it. Pay is available when the country of that time zone is the country of one of them. When it isn't, but pay is live there and the user can get a document that pays there, \`step\` says what to add: \`cuit\` for an Argentine tax id through \`POST /ramp/pay/tax\`, or \`document\` for a national id or a passport through \`POST /ramp/pay/document\`. A user with only Brazilian documents in Brazil gets no step.
        `,
        tags: ["Pay"],
        security: [{ credentialAuth: [] }],
        responses: {
          200: {
            description: "Pay availability",
            content: { "application/json": { schema: resolver(PayAvailability) } },
          },
          400: {
            description: "Bad request",
            content: {
              "application/json": {
                schema: resolver(object({ code: picklist(["no credential"]) })),
              },
            },
          },
        },
      }),
      vValidator("header", PayHeaders, validatorHook()),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true, salt: true, pandaId: true, otherPandaId: true },
        });
        if (!credential) return c.json({ code: "no credential" }, 400);
        setUser({ id: parse(Address, credential.account) });
        if ((!credential.pandaId && !credential.otherPandaId) || parse(Address, credential.salt) === business) {
          return c.json(availability([], []), 200);
        }
        const [live, account] = await Promise.allSettled([manteca.getPayCountries(), getBasicAccount(credentialId)]);
        if (live.status === "rejected") throw live.reason;
        if (account.status === "rejected") throw account.reason;
        return c.json(
          availability(
            live.value,
            await payDocuments(persona, live.value, account.value),
            account.value,
            c.req.valid("header")?.["time-zone"],
          ),
          200,
        );
      },
    )
    .post(
      "/pay/tax",
      auth,
      describeRoute({
        summary: "Add pay tax id",
        description: `
Add the tax id \`tin\` of the authenticated user, an Argentine CUIT or CUIL, as the user's pay sender, when pay availability returns \`cuit\` as \`step\`, or it returns \`400\` with \`not needed\`. The tax id must belong to an Argentine national id or driver license of the user, or it returns \`400\` with \`bad tax id\`. A user that already has another tax id gets \`400\` with \`tax id exists\`, and the tax id stays as it was. Send the IANA time zone of the device in the \`time-zone\` header. Returns the pay availability with the tax id.
        `,
        tags: ["Pay"],
        security: [{ credentialAuth: [] }],
        responses: {
          200: {
            description: "Pay availability",
            content: { "application/json": { schema: resolver(PayAvailability) } },
          },
          400: {
            description: "Bad request",
            content: {
              "application/json": {
                schema: resolver(
                  object({
                    code: picklist([
                      "bad tax id",
                      "no credential",
                      "no persona account",
                      "not needed",
                      "not supported",
                      "tax id exists",
                    ]),
                    legacy: optional(string()),
                    message: optional(array(string())),
                  }),
                ),
              },
            },
          },
        },
      }),
      vValidator(
        "json",
        object({
          tin: pipe(
            string(),
            transform((tin) => tin.replaceAll(/\D/g, "")),
          ),
        }),
        validatorHook({ code: "bad tax id" }),
      ),
      vValidator("header", PayHeaders, validatorHook()),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");
        const { tin } = c.req.valid("json");
        const reads = Promise.allSettled([manteca.getPayCountries(), getBasicAccount(credentialId)]);
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true, salt: true },
        });
        if (!credential) return c.json({ code: "no credential" }, 400);
        setUser({ id: parse(Address, credential.account) });
        if (parse(Address, credential.salt) === business) return c.json({ code: "not supported" }, 400);
        const [live, account] = await reads;
        if (live.status === "rejected") throw live.reason;
        if (account.status === "rejected") throw account.reason;
        const personaAccount = account.value;
        if (!personaAccount) return c.json({ code: "no persona account" }, 400);
        const zone = c.req.valid("header")?.["time-zone"];
        const existing = personaAccount.attributes.fields.tin?.value?.replaceAll(/\D/g, "");
        if (existing && existing !== tin) return c.json({ code: "tax id exists" }, 400);
        const documents = await payDocuments(persona, live.value, personaAccount);
        if (existing) return c.json(availability(live.value, documents, personaAccount, zone), 200);
        const current = availability(live.value, documents, personaAccount, zone);
        if (current.step !== "cuit") return c.json({ code: "not needed" }, 400);
        const withTin = {
          ...personaAccount,
          attributes: {
            ...personaAccount.attributes,
            fields: { ...personaAccount.attributes.fields, tin: { value: tin } },
          },
        };
        if (
          !taxCountries(tin).includes("AR") ||
          !payerDocuments(withTin).some(
            ({ value }) => value.id_class.value === "tin" && value.id_issuing_country.value === "AR",
          )
        ) {
          return c.json({ code: "bad tax id" }, 400);
        }
        const added = availability(
          live.value,
          [...documents, ...payerDocuments(withTin).filter(({ value }) => value.id_class.value === "tin")],
          withTin,
          zone,
        );
        await persona.updateTaxId(personaAccount.id, tin);
        return c.json(added, 200);
      },
    )
    .post(
      "/pay/document",
      auth,
      describeRoute({
        summary: "Add pay document",
        description: `
Start or resume the persona inquiry where the authenticated user adds a national id or a passport, when pay availability returns \`document\` as \`step\`, or it returns \`400\` with \`not needed\`. Send the IANA time zone of the device in the \`time-zone\` header. Returns the inquiry to complete in \`inquiryId\` and \`sessionToken\`, or \`pending\` while the last one is in review or its document is still being added. When the user can't retry, it returns \`400\` with \`failed\`.
        `,
        tags: ["Pay"],
        security: [{ credentialAuth: [] }],
        responses: {
          200: {
            description: "Pay document inquiry",
            content: {
              "application/json": {
                schema: resolver(
                  union([
                    object({ code: literal("pending") }),
                    object({ inquiryId: string(), sessionToken: string() }),
                  ]),
                ),
              },
            },
          },
          400: {
            description: "Bad request",
            content: {
              "application/json": {
                schema: resolver(
                  object({ code: picklist(["failed", "no credential", "not needed", "not supported"]) }),
                ),
              },
            },
          },
        },
      }),
      vValidator("header", PayHeaders, validatorHook()),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");
        const reads = Promise.allSettled([
          manteca.getPayCountries(),
          getBasicAccount(credentialId),
          persona.getLatestInquiry(credentialId, PAY_TEMPLATE),
        ]);
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true, salt: true },
        });
        if (!credential) return c.json({ code: "no credential" }, 400);
        setUser({ id: parse(Address, credential.account) });
        if (parse(Address, credential.salt) === business) return c.json({ code: "not supported" }, 400);
        const [live, account, latest] = await reads;
        if (live.status === "rejected") throw live.reason;
        if (account.status === "rejected") throw account.reason;
        if (latest.status === "rejected") throw latest.reason;
        const { step } = availability(
          live.value,
          await payDocuments(persona, live.value, account.value),
          account.value,
          c.req.valid("header")?.["time-zone"],
        );
        if (step !== "document") return c.json({ code: "not needed" }, 400);
        const inquiry = latest.value;
        if (
          inquiry?.attributes.status === "completed" ||
          inquiry?.attributes.status === "needs_review" ||
          syncing(inquiry)
        ) {
          return c.json({ code: "pending" as const }, 200);
        }
        if (
          inquiry?.attributes.status === "declined" ||
          (inquiry?.attributes.status === "failed" && !(await canRetry(credentialId, PAY_TEMPLATE, persona)))
        ) {
          return c.json({ code: "failed" }, 400);
        }
        return c.json(await getOrCreateInquiry(credentialId, PAY_TEMPLATE, persona, inquiry), 200);
      },
    )
    .get(
      "/off/destination",
      auth,
      describeRoute({
        summary: "Get offramp destination",
        description:
          "Get the holder name of `destination`, a CBU, CVU or alias, to show before starting an offramp to it. Only users with an active manteca account in Argentina can look up a destination, and only one whose holder tax id and name match the user's: any other, or one manteca returns without a holder name, returns `400` with `not owner`, without its holder. A destination manteca can't pay out in ARS returns `400` with `invalid destination`.",
        tags: ["Ramp"],
        security: [{ credentialAuth: [] }],
        responses: {
          200: {
            description: "Destination",
            content: { "application/json": { schema: resolver(object({ name: string() })) } },
          },
          400: {
            description: "Bad request",
            content: {
              "application/json": {
                schema: resolver(
                  object({
                    code: picklist([
                      "bad request",
                      "invalid destination",
                      "no credential",
                      "no persona account",
                      "not active",
                      "not owner",
                      "not supported",
                    ]),
                    legacy: optional(string()),
                    message: optional(array(string())),
                  }),
                ),
              },
            },
          },
        },
      }),
      vValidator("query", object({ destination: OfframpDestination }), validatorHook()),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true, salt: true },
        });
        if (!credential) return c.json({ code: "no credential" }, 400);
        const account = parse(Address, credential.account);
        setUser({ id: account });
        if (parse(Address, credential.salt) === business) return c.json({ code: "not supported" }, 400);
        const user = await manteca.getUser(account);
        if (user?.status !== "ACTIVE") return c.json({ code: "not active" }, 400);
        if (user.exchange !== "ARGENTINA") return c.json({ code: "not supported" }, 400);
        const [destination, personaAccount] = await Promise.all([
          manteca.getDestination(c.req.valid("query").destination),
          getMantecaAccount(credentialId),
        ]);
        if (destination?.asset !== "ARS") return c.json({ code: "invalid destination" }, 400);
        if (!personaAccount) return c.json({ code: "no persona account" }, 400);
        const name = destination.recipientName;
        if (!name || unowned(destination, personaAccount.attributes.fields)) {
          return c.json({ code: "not owner" }, 400);
        }
        return c.json({ name }, 200);
      },
    )
    .post(
      "/off",
      async (c, next) => {
        getIsolationScope().setSDKProcessingMetadata({ ignoreRequestBody: true });
        await next();
        if (c.res.status === 200) return;
        const body = safeParse(
          object({ code: string() }),
          await c.res
            .clone()
            .json()
            .catch(() => null),
        );
        const span = getActiveSpan();
        if (body.success && span) getRootSpan(span).setAttribute("offramp.code", body.output.code);
      },
      auth,
      describeRoute({
        summary: "Start offramp",
        description: `
Start an offramp of \`amount\` USDC to ARS, paid out to \`destination\`, a CBU, CVU or alias of a bank account of the authenticated user. Only users with an active manteca account in Argentina can offramp, and only to an account whose holder tax id matches the user's.

The response carries the \`address\` to withdraw exactly \`amount\` USDC to, the quoted \`price\` in ARS per USDC and \`expireAt\`. A withdraw that executes later than ~30 s before \`expireAt\` is skipped and the funds stay in the account. One that executes before it sells at the market price, which may differ from the quoted one.

\`id\` identifies the attempt and is case-insensitive: a retry with the same \`id\` returns the same offramp, whatever \`amount\` and \`destination\` it sends. A retry with the \`id\` of an offramp that can no longer execute, because it ended or expires before a withdraw signed in the next ~3 minutes could reach it, returns \`409\` with \`offramp expired\`: start a new attempt with a new \`id\`. A request with a new \`id\` returns \`409\` with \`offramp active\` while another offramp of the user could still take a withdraw signed in the next ~3 minutes, that is, until ~3 minutes before its \`expireAt\`, or \`409\` with \`offramp pending\` while funds are on their way to one, including a withdraw that already executed to an offramp manteca still lists. Of overlapping attempts, any whose offramp expires before another one answered for the user returns \`409\` with \`offramp active\`, retries included, since only the offramp that expires last can take the withdraw. A request with a new \`id\` also returns \`409\` with \`offramp pending\` when funds were withdrawn to the deposit address of a live offramp in the last ~2 minutes. When USDC of a previous offramp is still in the user's manteca balance, it returns \`409\` with \`balance pending\` and that \`amount\`. This request does not move it.
        `,
        tags: ["Ramp"],
        security: [{ credentialAuth: [] }],
        responses: {
          200: {
            description: "Offramp",
            content: { "application/json": { schema: resolver(OfframpResponse, { errorMode: "ignore" }) } },
          },
          400: {
            description: "Bad request",
            content: {
              "application/json": {
                schema: resolver(
                  object({
                    code: picklist([
                      "bad offramp",
                      "invalid destination",
                      "invalid order size",
                      "no credential",
                      "no persona account",
                      "not active",
                      "not owner",
                      "not supported",
                    ]),
                  }),
                  { errorMode: "ignore" },
                ),
              },
            },
          },
          409: {
            description: "Offramp or balance pending",
            content: {
              "application/json": {
                schema: resolver(
                  union([
                    object({ code: picklist(["offramp active", "offramp expired", "offramp pending"]) }),
                    BalancePending,
                  ]),
                  { errorMode: "ignore" },
                ),
              },
            },
          },
        },
      }),
      bodyLimit({ maxSize: 1024, onError: (c) => c.json({ code: "bad offramp" }, 400) }),
      vValidator(
        "json",
        object({
          id: pipe(string(), uuid(), toLowerCase()),
          currency: literal("ARS"),
          amount: pipe(string(), maxLength(24), regex(/^\d+$|^\d+\.\d{1,6}$/), regex(/[1-9]/)),
          destination: OfframpDestination,
        }),
        (result, c) => {
          if (result.success) return;
          captureException(new Error("bad offramp"), {
            fingerprint: ["{{ default }}", "bad offramp"],
            contexts: {
              validation: { issues: result.issues.map((issue) => ({ type: issue.type, path: getDotPath(issue) })) },
            },
          });
          return c.json({ code: "bad offramp" }, 400);
        },
      ),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");
        const request = c.req.valid("json");
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true, salt: true },
        });
        if (!credential) return c.json({ code: "no credential" }, 400);
        const account = parse(Address, credential.account);
        setUser({ id: account });
        if (parse(Address, credential.salt) === business) return c.json({ code: "not supported" }, 400);

        const userAnyId = account.replace("0x", "");
        const externalId = `${offramp}${v5(`${account}/${request.id}`, v5.URL)}`;
        const span = getActiveSpan();
        if (span) getRootSpan(span).setAttribute("ramp.id", externalId);
        using eligibility = overlap([manteca.getUser(account)]);
        using found = overlap([manteca.getOfframp(externalId)]);
        using listed = overlap([manteca.getOfframps(userAnyId)]);
        const [userRead] = await eligibility.settled;
        const user = unwrap(userRead);
        if (user?.status !== "ACTIVE") return c.json({ code: "not active" }, 400);
        if (user.exchange !== "ARGENTINA") return c.json({ code: "not supported" }, 400);
        const [ownRead] = await found.settled;
        const own = unwrap(ownRead);
        if (own) return await respond(own);
        const [liveRead] = await listed.settled;
        const mine =
          liveRead.status === "fulfilled"
            ? liveRead.value.find((synthetic) => synthetic.externalId === externalId)
            : undefined;
        if (mine) return await respond(mine);
        const live = unwrap(liveRead);
        if (live.some(({ status }) => status === "WAITING" || status === "PAUSED")) {
          return c.json({ code: "offramp pending" }, 409);
        }
        const ids = live.map(({ externalId: id }) => id);
        if (
          ids.length > 0 &&
          (await database.query.transactions.findFirst({
            where: and(inArray(transactions.id, ids), sql`${transactions.payload}->>'claim' IS NOT NULL`),
            columns: { id: true },
          }))
        ) {
          return c.json({ code: "offramp pending" }, 409);
        }
        if (
          live.some((synthetic) => {
            const expireAt = offrampExpiry(synthetic);
            return !!expireAt && Date.now() + reach < new Date(expireAt).getTime();
          })
        ) {
          return c.json({ code: "offramp active" }, 409);
        }
        using attempt = overlap([
          manteca.getMinimum(),
          manteca.getDestination(request.destination),
          getMantecaAccount(credentialId),
        ]);
        using funds = overlap([manteca.balances(user.numberId)]);
        using safety = overlap([
          publicClient.readContract({
            address: exaPreviewerAddress,
            functionName: "pendingProposals",
            abi: exaPreviewerAbi,
            args: [account],
          }),
          database.query.transactions.findFirst({
            where: and(eq(transactions.credentialId, credentialId), sql`${transactions.payload}->>'type' = 'offramp'`),
            orderBy: sql`(${transactions.payload}->>'expireAt')::bigint DESC NULLS LAST, ${transactions.id} COLLATE "C" DESC`,
            columns: { payload: true },
          }),
        ]);
        using tip = overlap([publicClient.getBlock({ blockTag: "latest" })]);
        const [balanceRead] = await funds.settled;
        const { balances } = unwrap(balanceRead);
        const free = balances.CRYPTO_ARG?.USDC ?? "0";
        if (withdrawable(parseUnits(free, 18)) > 0n)
          return c.json({ code: "balance pending", amount: free } satisfies InferOutput<typeof BalancePending>, 409);
        const [pendingRead, quoteRead] = await safety.settled;
        const pending = unwrap(pendingRead);
        const recent = safeParse(object({ address: Address }), unwrap(quoteRead)?.payload);
        const addresses = [
          ...live.map(({ details }) => details.depositAddress),
          recent.success && recent.output.address,
        ].flatMap((candidate) => {
          const address = safeParse(Address, candidate);
          return address.success ? [address.output] : [];
        });
        if (
          pending.some(({ proposal: { market, proposalType, data } }) => {
            if (
              !isAddressEqual(market, marketUSDCAddress) ||
              (proposalType !== (ProposalType.Withdraw as number) && proposalType !== (ProposalType.Redeem as number))
            ) {
              return false;
            }
            const receiver = safeParse(
              Address,
              (() => {
                try {
                  return decodeWithdraw(data);
                } catch {
                  return null;
                }
              })(),
            );
            return receiver.success && addresses.some((address) => isAddressEqual(address, receiver.output));
          })
        ) {
          return c.json({ code: "offramp pending" }, 409);
        }
        if (addresses.length > 0) {
          const [blockRead] = await tip.settled;
          const head = unwrap(blockRead);
          const withdraws = await publicClient.getContractEvents({
            abi: marketAbi,
            eventName: "Withdraw",
            address: marketUSDCAddress,
            args: { owner: account, receiver: addresses },
            fromBlock: head.number - 60n,
            toBlock: "latest",
          });
          if (withdraws.length > 0) return c.json({ code: "offramp pending" }, 409);
        }
        const [minRead, destinationRead, personaRead] = await attempt.settled;
        const min = unwrap(minRead);
        const destination = unwrap(destinationRead);
        const personaAccount = unwrap(personaRead);
        if (min && parseUnits(request.amount, 8) < parseUnits(min, 8)) {
          return c.json({ code: "invalid order size" }, 400);
        }
        if (destination?.asset !== "ARS") return c.json({ code: "invalid destination" }, 400);
        if (!personaAccount) return c.json({ code: "no persona account" }, 400);
        const reason = unowned(destination, personaAccount.attributes.fields);
        if (reason) {
          captureException(new Error("offramp destination not owned"), {
            level: "warning",
            tags: { reason },
            contexts: { offramp: { accountType: destination.accountType, reason } },
          });
          return c.json({ code: "not owner" }, 400);
        }

        try {
          const created = await manteca.createOfframp({
            externalId,
            userAnyId,
            asset: "USDC",
            against: "ARS",
            assetAmount: request.amount,
            disallowDebt: true,
            useOverflow: false,
            destination: { address: request.destination, network: "BANK_TRANSFER" },
          });
          return await respond(created, "existing" in created ? undefined : request.amount);
        } catch (error) {
          if (
            error instanceof Error &&
            (error.message === "invalid destination" || error.message === "invalid order size")
          ) {
            return c.json({ code: error.message }, 400);
          }
          throw error;
        }

        async function respond(synthetic: InferOutput<typeof OfframpSynthetic>, amount?: string) {
          if (synthetic.status === "WAITING" || synthetic.status === "PAUSED") {
            return c.json({ code: "offramp pending" }, 409);
          }
          if (synthetic.status !== "ACTIVE" && synthetic.status !== "STARTING") {
            return c.json({ code: "offramp expired" }, 409);
          }
          const deposit = safeParse(Address, synthetic.details.depositAddress);
          const sold = offrampAmount(synthetic);
          const expireAt = offrampExpiry(synthetic);
          const price = offrampPrice(synthetic);
          if (synthetic.status === "STARTING" && (!deposit.success || sold === undefined || !price || !expireAt)) {
            return c.json({ code: "offramp pending" }, 409);
          }
          if (
            !deposit.success ||
            synthetic.userExternalId?.toLowerCase() !== userAnyId.toLowerCase() ||
            synthetic.externalId !== externalId ||
            sold === undefined ||
            (amount !== undefined && parseUnits(sold, 6) !== parseUnits(amount, 6)) ||
            !price ||
            !expireAt
          ) {
            throw new Error("unexpected offramp", {
              cause: {
                status: synthetic.status,
                fields: Object.entries({
                  address: !deposit.success,
                  user: synthetic.userExternalId?.toLowerCase() !== userAnyId.toLowerCase(),
                  externalId: synthetic.externalId !== externalId,
                  amount: sold === undefined || (amount !== undefined && parseUnits(sold, 6) !== parseUnits(amount, 6)),
                  price: !price,
                  expireAt: !expireAt,
                }).flatMap(([field, failed]) => (failed ? [field] : [])),
              },
            });
          }

          const address = deposit.output;
          if (!(Date.now() + reach < new Date(expireAt).getTime())) return c.json({ code: "offramp expired" }, 409);
          const quoted = await database.query.transactions.findFirst({
            where: eq(transactions.id, externalId),
            columns: { id: true, payload: true },
          });
          if (quoted && safeParse(object({ claim: string() }), quoted.payload).success) {
            return c.json({ code: "offramp pending" }, 409);
          }
          if (!quoted) {
            const { timestamp } = await publicClient.getBlock({ blockTag: "latest" });
            await database
              .insert(transactions)
              .values({
                id: externalId,
                credentialId,
                hashes: [],
                payload: { type: "offramp", address, at: Number(timestamp), expireAt: new Date(expireAt).getTime() },
              })
              .onConflictDoNothing();
          }
          const newer = await database.query.transactions.findFirst({
            where: and(
              eq(transactions.credentialId, credentialId),
              sql`${transactions.payload}->>'type' = 'offramp'`,
              sql`((${transactions.payload}->>'expireAt')::bigint, ${transactions.id} COLLATE "C") > (${new Date(expireAt).getTime()}::bigint, ${externalId}::text COLLATE "C")`,
            ),
            columns: { id: true },
          });
          if (newer) return c.json({ code: "offramp active" }, 409);
          logger.info("offramp start", { "ramp.id": externalId, amount: sold, price, expireAt });
          return c.json(
            {
              address,
              amount: sold,
              currency: "ARS" as const,
              price,
              expireAt,
            } satisfies InferOutput<typeof OfframpResponse>,
            200,
          );
        }
      },
    )
    .post(
      "/pay",
      auth,
      describeRoute({
        summary: "Lock payment",
        description: `
Lock the payment to the merchant destination \`pay\` for the authenticated user, with a document of the user as sender. Send the IANA time zone of the device in the \`time-zone\` header. When pay isn't live in the country of that time zone, it returns \`400\` with \`not available\`. Older builds send no time zone: without the header, the device is taken to be in Argentina, as before. The sender is a national id of any country, then the CPF of a Brazilian driver license, then the CUIT or CUIL of the user's Argentine national id or driver license, added as tax id, then a passport of any country, but outside Argentina a passport goes before a tax id, and an Argentine document pays in Argentina only as a national id or a tax id, and a Brazilian one can't pay in Brazil. The license is read only when its CPF would go before every other document, and a failed read leaves it out, unless no other document fits, where the request fails. The order follows the country of the time zone, and among documents of the class that goes first, one that also fits every country where pay is live goes first. When pay isn't live in the country of the currency of the destination either, it returns \`400\` with \`not available\`. When that document doesn't fit the country of the currency of the destination, the sender is a document that fits both. Without such a document, it returns \`400\` with \`no document\`, or with \`no persona account\` for a user that isn't verified, and the country of the time zone in \`country\`. When manteca rejects or blocks the sender, or locks with a sender that isn't that document, it returns \`400\` with \`payer rejected\`. Among documents of the same class, one issued in one of those countries goes first, then the newest.

Send the \`amount\` in the currency of the destination when the destination has none. Without it, such a destination returns \`206\` with the recipient, the currency of the destination as \`asset\` and the price of one USDC in it as \`price\`, when manteca quotes it. A destination in a country where manteca has payments disabled returns \`400\` with \`unsupported currency\`. A destination whose amount the merchant hasn't entered yet returns \`400\` with \`missing amount\` until it does, and an expired one \`400\` with \`expired pay\`. A merchant manteca blocks returns \`400\` with \`merchant blocked\`, and an amount above manteca's maximum \`400\` with \`amount too high\`. When manteca can't decode destinations for a while, it returns \`503\` with \`pay unavailable\`, so the app can try again.

The locked payment charges \`amount\` USDC for \`assetAmount\` in \`asset\`, the currency of the destination. Pay the lock with a user operation that withdraws at least \`amount\` USDC to \`receiver\` before \`expireAt\`, using \`nonceKey\` as the key of its nonce. The server executes the payment once the withdraw is onchain.

A lock whose \`amount\` is below the minimum order returns \`400\` with \`invalid order size\`, since its payment could never execute. When the minimum order is unavailable, it returns \`503\` with \`no quote\`.

A lock to the same recipient for the same \`assetAmount\` in \`asset\` as a payment of the account that is still pending returns \`409\` with \`payment pending\` and the \`userOpHash\` of that payment. A payment counts once the server records it as accepted for execution, after its user operation is mined and its withdraw checked, so a user operation still in the bundler or mined but not yet accepted does not count, and neither does a payment the server refused, or one whose record failed to save until a redelivery saves it. A payment is pending until its synthetic completes or is cancelled, its refund is executed or cancelled, or manteca rejects its execution or a delivery finds its lock expired without a synthetic, and no overlapping delivery executes it. A later delivery never retries a rejected payment, and holds one whose rejection it can't read. A payment that manteca rejects because the company is over its debt limit stays pending until its refund is executed or cancelled, even after a delivery finds its lock expired, so the user does not pay again into the same block. With nothing to refund, like a payment to the BRL settlement, it stays pending for the ~20 minutes that payments count, while its status already answers \`EXPIRED\`. Only the payments of the last ~20 minutes count. When the payments can't be read, it returns \`555\` with \`unexpected error\` instead of a lock.
        `,
        tags: ["Pay"],
        security: [{ credentialAuth: [] }],
        responses: {
          200: {
            description: "Locked payment",
            content: { "application/json": { schema: resolver(PayLock) } },
          },
          206: {
            description: "Destination without amount",
            content: {
              "application/json": {
                schema: resolver(
                  object({ recipient: optional(string()), asset: payCurrencies, price: optional(string()) }),
                ),
              },
            },
          },
          400: {
            description: "Bad request",
            content: {
              "application/json": {
                schema: resolver(
                  object({
                    code: picklist([
                      "bad pay",
                      "no credential",
                      "not supported",
                      "invalid amount",
                      "invalid order size",
                      "invalid pay",
                      "amount too high",
                      "merchant blocked",
                      "missing amount",
                      "expired pay",
                      "no document",
                      "no persona account",
                      "not available",
                      "unsupported currency",
                      "payer rejected",
                    ]),
                    asset: optional(payCurrencies),
                    country: optional(pipe(string(), regex(/^[A-Z]{2}$/))),
                    legacy: optional(string()),
                    message: optional(array(string())),
                  }),
                ),
              },
            },
          },
          409: {
            description: "Payment pending",
            content: { "application/json": { schema: resolver(PayPending, { errorMode: "ignore" }) } },
          },
          503: {
            description: "Minimum order or destination decoding unavailable",
            content: {
              "application/json": {
                schema: resolver(object({ code: picklist(["no quote", "pay unavailable"]) })),
              },
            },
          },
        },
      }),
      vValidator(
        "json",
        object({
          pay: pipe(
            string(),
            maxLength(512),
            check((value) => value.isWellFormed()),
          ),
          amount: optional(pipe(string(), nonEmpty())),
        }),
        validatorHook({ code: "bad pay" }),
      ),
      vValidator("header", PayHeaders, validatorHook({ code: "bad pay" })),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");
        const payment = c.req.valid("json");
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true, salt: true },
        });
        if (!credential) return c.json({ code: "no credential" }, 400);
        setUser({ id: parse(Address, credential.account) });
        if (parse(Address, credential.salt) === business) return c.json({ code: "not supported" }, 400);

        const country = c.req.valid("header")?.["time-zone"] ?? "AR";
        if (!country) return c.json({ code: "not available" }, 400);
        const [account, countries] = await Promise.allSettled([
          getBasicAccount(credentialId),
          manteca.getPayCountries(),
        ]);
        if (countries.status === "rejected") throw countries.reason;
        if (!countries.value.includes(country)) return c.json({ code: "not available" }, 400);
        if (account.status === "rejected") throw account.reason;
        const personaAccount = account.value;
        if (!personaAccount) return c.json({ code: "no persona account", country }, 400);
        const verified = payerDocuments(personaAccount);
        const [licenses] = await Promise.allSettled([
          withLicenses(persona, verified, ...countries.value.map((live) => [country, live])),
        ]);
        const documents = licenses.status === "fulfilled" ? licenses.value : verified;
        const document = payDocument(documents, country, countries.value);
        if (!document) {
          if (licenses.status === "rejected") throw licenses.reason;
          return c.json({ code: "no document", country }, 400);
        }
        if (licenses.status === "rejected") captureException(licenses.reason, { level: "warning" });
        const activeSpan = getActiveSpan();
        if (activeSpan) {
          const qr = parsePay(payment.pay);
          activeSpan.setAttributes({
            "pay.input": payment.amount,
            "pay.qr.length": payment.pay.length,
            "pay.qr.valid": !!qr,
            "pay.qr.open": qr?.open,
            "pay.qr.currency": qr?.currency,
            "pay.qr.currencyCode": qr?.currencyCode,
          });
        }
        const name = personaAccount.attributes.fields.name.value;
        async function lockWith({ legalId, legalIdNationality }: NonNullable<typeof document>) {
          const locked = await manteca.lockPayment({
            paymentDestination: payment.pay,
            amount: payment.amount,
            against: "USDC",
            sender: {
              legalId,
              legalIdNationality,
              name: name.first.value,
              surname: name.last.value,
            },
          });
          getActiveSpan()?.setAttributes({
            "pay.code": locked.code,
            "pay.asset": locked.paymentAsset,
            "pay.amount": locked.paymentAssetAmount,
            "pay.price": locked.paymentPrice,
            "pay.usdc": locked.paymentAgainstAmount,
            "pay.expiry": locked.expireAt,
          });
          return locked;
        }
        try {
          let sender = document;
          const settled = await Promise.allSettled([
            lockWith(sender),
            manteca.getMinimum(),
            manteca.getSettlements(),
            database
              .select({ id: transactions.id, payload: transactions.payload })
              .from(transactions)
              .where(
                and(
                  eq(transactions.credentialId, credentialId),
                  sql`${transactions.payload}->>'type' = 'pay'`,
                  sql`(${transactions.payload}->'bodies'->0->>'createdAt')::timestamptz > ${new Date(Date.now() - (checkDelay + 300) * 1000).toISOString()}::timestamptz`, // cspell:ignore timestamptz
                  sql`NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${transactions.payload}->'bodies') AS body WHERE body->>'status' IN ('COMPLETED', 'CANCELLED') OR body->>'refund' IN ('EXECUTED', 'CANCELLED') OR (body ? 'rejected' AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${transactions.payload}->'bodies') AS executed WHERE executed ? 'synthetic' OR executed ? 'status' OR executed->>'rejected' = 'DEBT_BLOCKED')))`,
                ),
              )
              .orderBy(desc(sql`${transactions.payload}->'bodies'->0->>'createdAt'`)),
          ]);
          const [locked] = settled;
          const read = settled[3];
          if (locked.status === "rejected") throw locked.reason;
          let lock = locked.value;
          const asset = lock.paymentAsset;
          if (!is(payCurrencies, asset)) {
            return c.json({ code: "unsupported currency" }, 400);
          }
          const currencyCountry = payCountry(asset);
          if (!countries.value.includes(currencyCountry)) return c.json({ code: "not available" }, 400);
          const sent = documents.filter(
            ({ value }) =>
              value.id_number.value === document.legalId &&
              value.id_issuing_country.value === document.legalIdNationality,
          );
          if (!payDocument(sent, [country, currencyCountry])) {
            const both = payDocument(documents, [country, currencyCountry]);
            if (!both) {
              if (licenses.status === "rejected" && licenseWins(verified, [country, currencyCountry])) {
                throw new Error("license read failed", { cause: licenses.reason });
              }
              return c.json({ code: "no document", asset, country }, 400);
            }
            getActiveSpan()?.setAttributes({ "pay.relock": lock.code }); // cspell:ignore relock
            sender = both;
            lock = await lockWith(sender);
            if (lock.paymentAsset !== asset) throw new Error("lock currency changed");
          }
          if (!lock.code) return c.json({ recipient: lock.paymentRecipientName, asset, price: lock.paymentPrice }, 206);
          if (!lock.sender) throw new Error("lock without sender");
          if (!isSender(sender, lock.sender)) {
            getActiveSpan()?.setAttributes({ "pay.rejection": "SENDER_MISMATCH" });
            captureException(new Error("pay sender mismatch"), {
              level: "warning",
              fingerprint: ["pay-payer-rejected", "SENDER_MISMATCH"],
            });
            return c.json({ code: "payer rejected" }, 400);
          }
          if (read.status === "rejected") throw read.reason;
          const payments = read.value;
          const [min, receiver] = await Promise.all([manteca.getMinimum(), manteca.getSettlement(asset)]);
          const pending = payments.find(({ id, payload }) => {
            const parsed = safeParse(PayBodies, payload);
            if (!parsed.success) {
              captureException(new ValiError(parsed.issues), { level: "error", contexts: { pay: { id } } });
              return false;
            }
            return parsed.output.bodies.some(
              (body) =>
                body.paymentRecipientLegalId !== undefined &&
                body.paymentRecipientLegalId === lock.paymentRecipientLegalId &&
                (body.paymentRecipientName === undefined ||
                  lock.paymentRecipientName === undefined ||
                  body.paymentRecipientName === lock.paymentRecipientName) &&
                body.paymentAsset === asset &&
                body.paymentAssetAmount !== undefined &&
                parseUnits(body.paymentAssetAmount, 8) === parseUnits(lock.paymentAssetAmount, 8),
            );
          });
          if (pending) {
            return c.json(
              { code: "payment pending", userOpHash: parse(Hash, pending.id) } satisfies InferOutput<typeof PayPending>,
              409,
            );
          }
          if (!min) return c.json({ code: "no quote" }, 503);
          if (parseUnits(lock.paymentAgainstAmount, 8) < parseUnits(min, 8)) {
            return c.json({ code: "invalid order size" }, 400);
          }
          const attributes = {
            "pay.code": lock.code,
            "pay.asset": asset,
            "pay.amount": lock.paymentAssetAmount,
            "pay.usdc": lock.paymentAgainstAmount,
            "pay.expiry": lock.expireAt,
          };
          const active = getActiveSpan();
          const request = active && getRootSpan(active);
          inPayTrace(lock.code, () => {
            const span = startInactiveSpan({
              name: "pay lock",
              op: "pay.lock",
              startTime: request && spanToJSON(request).start_timestamp,
              attributes,
              links: linked(request, "request"),
            });
            request?.addLink({ context: span.spanContext(), attributes: { "sentry.link.type": "pay" } });
            span.end();
          });
          logger.info("pay lock", attributes);
          return c.json(
            {
              code: lock.code,
              nonceKey: encodeNonceKey(lock.code),
              amount: lock.paymentAgainstAmount,
              expireAt: lock.expireAt,
              recipient: lock.paymentRecipientName,
              receiver,
              asset,
              assetAmount: lock.paymentAssetAmount,
            } satisfies InferOutput<typeof PayLock>,
            200,
          );
        } catch (error) {
          if (
            error instanceof Error &&
            (error.message === "invalid amount" ||
              error.message === "invalid pay" ||
              error.message === "merchant blocked" ||
              error.message === "missing amount" ||
              error.message === "expired pay" ||
              error.message === "payer rejected")
          ) {
            return c.json({ code: error.message }, 400);
          }
          if (error instanceof Error && error.message === "max amount") return c.json({ code: "amount too high" }, 400);
          if (error instanceof Error && error.message === "not supported currency") {
            return c.json({ code: "unsupported currency" }, 400);
          }
          if (error instanceof Error && error.message === "pay unavailable") {
            return c.json({ code: error.message }, 503);
          }
          throw error;
        }
      },
    )
    .get(
      "/pay/:userOpHash",
      auth,
      describeRoute({
        summary: "Get payment",
        description: `
Retrieve the status of the payment made by the user operation \`userOpHash\` of the authenticated user.

Returns the synthetic of the payment once the server executed it, or \`FAILED\` when the user operation reverted. When the lock expired before the execution, manteca refused the execution or the merchant cancelled the synthetic, the server refunds to the account the USDC that went to the settlement of the currency of the lock, when that currency is ARS, or BOB, COP, PEN, PYG or VES while the server can still read the lock, and returns \`REFUNDING\` while the refund is pending, \`REFUNDED\` once it is sent, or \`EXPIRED\` if it is cancelled. When nothing is refunded, like for a payment in BRL, or one whose lock is unknown or expired outside the ARS settlement, it returns the cancelled synthetic, or \`EXPIRED\` when the lock expired or manteca refused the execution. When the synthetic was cancelled after manteca tried to pay the merchant, \`reason\` carries manteca's code for why the payment failed (\`P1\` to \`P8\`). Returns 404 with \`payment not executed\` while the server has not processed the payment yet.
        `,
        tags: ["Pay"],
        security: [{ credentialAuth: [] }],
        responses: {
          200: {
            description: "Payment status",
            content: { "application/json": { schema: resolver(Payment) } },
          },
          400: {
            description: "Bad request",
            content: {
              "application/json": {
                schema: resolver(
                  object({
                    code: picklist(["bad request", "no credential"]),
                    legacy: optional(string()),
                    message: optional(array(string())),
                  }),
                ),
              },
            },
          },
          404: {
            description: "Payment not found or not executed",
            content: {
              "application/json": {
                schema: resolver(object({ code: picklist(["payment not executed", "payment not found"]) })),
              },
            },
          },
        },
      }),
      vValidator("param", object({ userOpHash: pipe(string(), toLowerCase(), Hash) }), validatorHook()),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");
        const { userOpHash } = c.req.valid("param");
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true },
        });
        if (!credential) return c.json({ code: "no credential" }, 400);
        const account = parse(Address, credential.account);
        setUser({ id: account });

        const recorded = await database.query.transactions.findFirst({
          where: and(eq(transactions.id, userOpHash), eq(transactions.credentialId, credentialId)),
          columns: { payload: true },
        });
        const completed = safeParse(PayCompleted, recorded?.payload);
        if (completed.success && completed.output) {
          return c.json({ id: completed.output, status: "COMPLETED" } satisfies InferOutput<typeof Payment>, 200);
        }
        const operation = await findOperation(userOpHash);
        if (!operation || !isAddressEqual(operation.sender, account)) {
          return c.json({ code: "payment not found" }, 404);
        }
        const code = decodeNonceKey(BigInt(operation.nonce)); // eslint-disable-line @typescript-eslint/no-unnecessary-type-conversion -- viem keeps the rpc hex
        if (!code) return c.json({ code: "payment not found" }, 404);
        const payment = await getPayment(manteca, (id) => pay.getJob(id), {
          timestamp: () =>
            publicClient
              .getBlock({ blockNumber: operation.receipt.blockNumber })
              .then((block) => Number(block.timestamp)),
          code,
          payload: () => Promise.resolve(recorded?.payload),
          success: operation.success,
          userOpHash,
        });
        if (payment?.reason) getActiveSpan()?.setAttributes({ "pay.failure": payment.reason });
        if (payment) return c.json(payment satisfies InferOutput<typeof Payment>, 200);
        return c.json({ code: "payment not executed" }, 404);
      },
    )
    .post(
      "/external-account",
      auth,
      describeRoute({
        summary: "Add external account",
        description: "Add a bank account of the authenticated user as an offramp destination.",
        tags: ["Ramp"],
        security: [{ credentialAuth: [] }],
        responses: {
          200: {
            description: "External account",
            content: { "application/json": { schema: resolver(RampExternalAccount) } },
          },
          400: {
            description: "Bad request",
            content: {
              "application/json": {
                schema: resolver(
                  object({
                    code: picklist([
                      "bad request",
                      "external account already exists",
                      "invalid bank name",
                      "invalid routing number",
                      "no credential",
                      "not approved",
                      "not started",
                      "postal code required",
                      "route in review",
                      "route on hold",
                    ]),
                    legacy: optional(string()),
                    message: optional(array(string())),
                  }),
                ),
              },
            },
          },
        },
      }),
      vValidator("json", union([Panda.ExternalAccountInput, ExternalAccountInput]), validatorHook({ legacy: false })),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true, bridgeId: true, pandaId: true, salt: true },
        });
        if (!credential) return c.json({ code: "no credential" }, 400);
        const account = parse(Address, credential.account);
        setUser({ id: account });

        const payload = c.req.valid("json");
        if (payload.provider === "panda") {
          const found = await Panda.getCustomer(panda, { ...credential, id: credentialId });
          if (!found) return c.json({ code: "not started" }, 400);
          if (!(await found.approved())) return c.json({ code: "not approved" }, 400);
          try {
            return c.json(await Panda.createExternalAccount(found.panda, found, account, payload), 200);
          } catch (error) {
            if (error instanceof ServiceError) throw error;
            if (error instanceof Error && error.message === "invalid routing number") {
              return c.json({ code: "invalid routing number" }, 400);
            }
            if (error instanceof Error && error.message === "pending route") {
              return c.json({ code: "route in review" }, 400);
            }
            if (error instanceof Error && error.message === "not active route") {
              return c.json({ code: "route on hold" }, 400);
            }
            throw error;
          }
        }
        if (!credential.bridgeId) return c.json({ code: "not started" }, 400);

        const bridgeUser = await bridge.getCustomer(credential.bridgeId);
        if (!bridgeUser) return c.json({ code: "not started" }, 400);
        if (bridgeUser.status !== "active") return c.json({ code: "not approved" }, 400);

        try {
          const externalAccount = await bridge.createExternalAccount(bridgeUser, payload);
          await bridge.createOfframpTransfer(
            bridgeUser.id,
            credential.account,
            externalAccount.id,
            externalAccount.currency,
            payload.currency === "USD" ? payload.rail : undefined,
            payload.reference,
          );
          return c.json(externalAccount, 200);
        } catch (error) {
          if (
            error instanceof Error &&
            !(error instanceof ServiceError) &&
            is(
              picklist([
                "not approved",
                "invalid bank name",
                "postal code required",
                "external account already exists",
              ]),
              error.message,
            )
          )
            return c.json({ code: error.message }, 400);
          throw error;
        }
      },
    )
    .get(
      "/external-account",
      auth,
      describeRoute({
        summary: "Get external accounts",
        description: "Get the offramp bank accounts of the authenticated user.",
        tags: ["Ramp"],
        security: [{ credentialAuth: [] }],
        responses: {
          200: {
            description: "External accounts",
            content: { "application/json": { schema: resolver(array(RampExternalAccount)) } },
          },
          400: {
            description: "Bad request",
            content: {
              "application/json": {
                schema: resolver(
                  object({
                    code: picklist(["bad request", "no credential", "not approved", "not started"]),
                    message: optional(array(string())),
                  }),
                ),
              },
            },
          },
        },
      }),
      vValidator("query", External, validatorHook({ legacy: false })),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true, bridgeId: true, pandaId: true, salt: true },
        });
        if (!credential) return c.json({ code: "no credential" }, 400);
        setUser({ id: parse(Address, credential.account) });
        if (c.req.valid("query").provider === "panda") {
          const found = await Panda.getCustomer(panda, { ...credential, id: credentialId });
          if (!found) return c.json({ code: "not started" }, 400);
          return c.json(await Panda.listExternalAccounts(found), 200);
        }
        if (!credential.bridgeId) return c.json({ code: "not started" }, 400);

        const bridgeUser = await bridge.getCustomer(credential.bridgeId);
        if (!bridgeUser) return c.json({ code: "not started" }, 400);
        if (bridgeUser.status !== "active") return c.json({ code: "not approved" }, 400);

        return c.json(await bridge.listExternalAccounts(credential.bridgeId), 200);
      },
    )
    .patch(
      "/external-account/:id",
      auth,
      describeRoute({
        summary: "Update external account",
        description: "Update the offramp bank account `id` of the authenticated user.",
        tags: ["Ramp"],
        security: [{ credentialAuth: [] }],
        responses: {
          200: {
            description: "External account",
            content: { "application/json": { schema: resolver(RampExternalAccount) } },
          },
          400: {
            description: "Bad request",
            content: {
              "application/json": {
                schema: resolver(
                  object({
                    code: picklist([
                      "bad request",
                      "external account currency mismatch",
                      "external account not found",
                      "external account not supported",
                      "invalid routing number",
                      "no credential",
                      "not approved",
                      "not started",
                      "route in review",
                      "route on hold",
                      "withdrawal in progress",
                    ]),
                    legacy: optional(string()),
                    message: optional(array(string())),
                  }),
                ),
              },
            },
          },
        },
      }),
      vValidator("param", object({ id: ExternalAccountId }), validatorHook()),
      vValidator(
        "json",
        union([Panda.UpdateExternalAccountInput, UpdateExternalAccountInput]),
        validatorHook({ legacy: false }),
      ),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true, bridgeId: true, pandaId: true, salt: true },
        });
        if (!credential) return c.json({ code: "no credential" }, 400);
        const account = parse(Address, credential.account);
        setUser({ id: account });
        const update = c.req.valid("json");
        if (update.provider === "panda") {
          const found = await Panda.getCustomer(panda, { ...credential, id: credentialId });
          if (!found) return c.json({ code: "not started" }, 400);
          if (!(await found.approved())) return c.json({ code: "not approved" }, 400);
          try {
            return c.json(
              await Panda.updateExternalAccount(found.panda, found.customer, account, c.req.valid("param").id, update),
              200,
            );
          } catch (error) {
            if (error instanceof ServiceError) throw error;
            if (error instanceof Error && error.message === "external account not found") {
              return c.json({ code: "external account not found" }, 400);
            }
            if (error instanceof Error && error.message === "currency mismatch") {
              return c.json({ code: "external account currency mismatch" }, 400);
            }
            if (error instanceof Error && error.message === "invalid routing number") {
              return c.json({ code: "invalid routing number" }, 400);
            }
            if (error instanceof Error && error.message === "not editable") {
              return c.json({ code: "external account not supported" }, 400);
            }
            if (error instanceof Error && error.message === "pending route") {
              return c.json({ code: "route in review" }, 400);
            }
            if (error instanceof Error && error.message === "not active route") {
              return c.json({ code: "route on hold" }, 400);
            }
            if (error instanceof Error && error.message === "transfer in use") {
              return c.json({ code: "withdrawal in progress" }, 400);
            }
            throw error;
          }
        }
        if (!credential.bridgeId) return c.json({ code: "not started" }, 400);

        const bridgeUser = await bridge.getCustomer(credential.bridgeId);
        if (!bridgeUser) return c.json({ code: "not started" }, 400);
        if (bridgeUser.status !== "active") return c.json({ code: "not approved" }, 400);
        try {
          return c.json(await bridge.updateExternalAccount(bridgeUser, c.req.valid("param").id, update), 200);
        } catch (error) {
          if (error instanceof Error && error.message === "external account not found")
            return c.json({ code: error.message }, 400);
          throw error;
        }
      },
    )
    .delete(
      "/external-account/:id",
      auth,
      describeRoute({
        summary: "Remove external account",
        description: "Remove the offramp bank account `id` of the authenticated user.",
        tags: ["Ramp"],
        security: [{ credentialAuth: [] }],
        responses: {
          200: {
            description: "External account removed",
            content: { "application/json": { schema: resolver(object({ code: literal("ok") })) } },
          },
          400: {
            description: "Bad request",
            content: {
              "application/json": {
                schema: resolver(
                  object({
                    code: picklist([
                      "bad request",
                      "external account not found",
                      "no credential",
                      "not approved",
                      "not started",
                      "withdrawal in progress",
                    ]),
                    legacy: optional(string()),
                    message: optional(array(string())),
                  }),
                ),
              },
            },
          },
        },
      }),
      vValidator("param", object({ id: ExternalAccountId }), validatorHook()),
      vValidator("query", External, validatorHook({ legacy: false })),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true, bridgeId: true, pandaId: true, salt: true },
        });
        if (!credential) return c.json({ code: "no credential" }, 400);
        const account = parse(Address, credential.account);
        setUser({ id: account });
        if (c.req.valid("query").provider === "panda") {
          const found = await Panda.getCustomer(panda, { ...credential, id: credentialId });
          if (!found) return c.json({ code: "not started" }, 400);
          try {
            await Panda.removeExternalAccount(found.panda, found.customer, account, c.req.valid("param").id);
          } catch (error) {
            if (error instanceof ServiceError) throw error;
            if (error instanceof Error && error.message === "external account not found") {
              return c.json({ code: "ok" }, 200);
            }
            if (error instanceof Error && error.message === "transfer in use") {
              return c.json({ code: "withdrawal in progress" }, 400);
            }
            throw error;
          }
          return c.json({ code: "ok" }, 200);
        }
        if (!credential.bridgeId) return c.json({ code: "not started" }, 400);

        const bridgeUser = await bridge.getCustomer(credential.bridgeId);
        if (!bridgeUser) return c.json({ code: "not started" }, 400);
        if (bridgeUser.status !== "active") return c.json({ code: "not approved" }, 400);

        try {
          await bridge.removeExternalAccount(bridgeUser, c.req.valid("param").id);
        } catch (error) {
          if (
            error instanceof Error &&
            !(error instanceof ServiceError) &&
            is(picklist(["external account not found", "withdrawal in progress"]), error.message)
          )
            return c.json({ code: error.message }, 400);
          throw error;
        }
        return c.json({ code: "ok" }, 200);
      },
    );
}

async function getOrCreateInquiry(
  credentialId: string,
  template: string,
  persona: ReturnType<typeof createPersona>,
  existing: Awaited<ReturnType<ReturnType<typeof createPersona>["getInquiry"]>>,
) {
  const { data: inquiry } =
    existing?.attributes.status === "created" ||
    existing?.attributes.status === "pending" ||
    existing?.attributes.status === "expired"
      ? { data: { id: existing.id } }
      : await persona.createInquiry(credentialId, template);
  const { meta } = await persona.resumeInquiry(inquiry.id);
  return { inquiryId: inquiry.id, sessionToken: meta["session-token"] };
}

type QuoteResponse = undefined | { buyRate: string; sellRate: string };

const PayHeaders = optional(
  object({
    "time-zone": optional(
      pipe(
        string(),
        transform((zone) => getCountryCode(zone) ?? ""),
      ),
    ),
  }),
);

const PayAvailability = object({
  available: boolean(),
  currencies: array(payCurrencies),
  step: optional(picklist(["cuit", "document"])),
});

function payDocuments(
  persona: Pick<ReturnType<typeof createPersona>, "getDocument">,
  countries: readonly string[],
  account?: Parameters<typeof payerDocuments>[0],
) {
  const documents = payerDocuments(account);
  return withLicenses(
    persona,
    documents,
    ...currenciesOf(countries)
      .map((currency) => [payCountry(currency)])
      .filter((group) => !payDocument(documents, group)),
  );
}

function availability(
  countries: readonly string[],
  documents: Awaited<ReturnType<typeof payDocuments>>,
  account?: Parameters<typeof payerDocuments>[0],
  country?: string,
): InferOutput<typeof PayAvailability> {
  const payable = currenciesOf(countries).filter((currency) => !!payDocument(documents, payCountry(currency)));
  if (payable.some((currency) => payCountry(currency) === country)) return { available: true, currencies: payable };
  const step =
    country && countries.includes(country) && account
      ? payStep(documents, country, account.attributes.fields.tin?.value)
      : undefined;
  return { available: false, currencies: payable, ...(step && { step }) };
}

const reach =
  (((proposalManager.delay as Record<number, number>)[chain.id] ?? proposalManager.delay.default) + 10 + 30 + 180) *
  1000;

const unwrapped = new WeakSet<PromiseSettledResult<unknown>>();

function overlap<const T extends readonly unknown[]>(
  reads: T,
): Disposable & { readonly settled: Promise<{ -readonly [K in keyof T]: PromiseSettledResult<Awaited<T[K]>> }> } {
  const settled = Promise.allSettled(reads);
  return {
    settled,
    [Symbol.dispose]() {
      settled
        .then((results) => {
          for (const result of results) {
            if (result.status === "rejected" && !unwrapped.has(result)) {
              captureException(result.reason, {
                level: "error",
                fingerprint:
                  result.reason instanceof ServiceError && result.reason.status < 500
                    ? ["{{ default }}", result.reason.name, result.reason.message]
                    : undefined,
              });
            }
          }
        })
        .catch(captureException);
    },
  };
}

function unwrap<T>(result: PromiseSettledResult<T>) {
  unwrapped.add(result);
  if (result.status === "rejected") throw result.reason;
  return result.value;
}

function unowned(
  destination: InferOutput<typeof DestinationResponse>,
  fields: { name: { value: { first: { value: string }; last: { value: string } } }; tin: { value: string } },
) {
  const holder = /^(\d+)\*+(\d+)$/.exec(destination.recipientLegalId ?? "");
  const tin = fields.tin.value.replaceAll(/\D/g, "");
  const recipient = new Set(words(destination.recipientName ?? ""));
  const { first, last } = fields.name.value;
  return !holder?.[1] ||
    !holder[2] ||
    (holder.input.length !== tin.length && holder.input.length !== tin.length + 1) ||
    !tin.startsWith(holder[1]) ||
    !tin.endsWith(holder[2])
    ? "tin"
    : !named(last.value, recipient) || !named(first.value, recipient)
      ? "name"
      : undefined;
}

function named(name: string, recipient: Set<string>) {
  const parts = words(name).filter(
    (word) => !["DA", "DAS", "DE", "DEL", "DI", "DO", "DOS", "LA", "LAS", "LOS", "Y"].includes(word),
  );
  return [...parts, parts.join("")].some((word) => recipient.has(word));
}

function words(name: string) {
  return name
    .normalize("NFD")
    .replaceAll(/\p{M}/gu, "")
    .toUpperCase()
    .split(/[^A-Z]+/)
    .filter(Boolean);
}

const OfframpDestination = pipe(
  string(),
  trim(),
  regex(/^(?:(?!000)\d{22}|000\d{19}|[\d.a-z-]{6,20})$/i), // cspell:ignore
);

const OfframpResponse = object({
  address: Address,
  amount: string(),
  currency: literal("ARS"),
  price: string(),
  expireAt: string(),
});

const PayLock = object({
  code: string(),
  nonceKey: Hex,
  amount: string(),
  expireAt: string(),
  recipient: optional(string()),
  receiver: Address,
  asset: payCurrencies,
  assetAmount: string(),
});

const PayBodies = object({
  bodies: array(
    object({
      paymentRecipientName: optional(string()),
      paymentRecipientLegalId: optional(string()),
      paymentAsset: optional(string()),
      paymentAssetAmount: optional(pipe(string(), decimal())),
    }),
  ),
});

const BalancePending = object({ code: literal("balance pending"), amount: string() });

const PayPending = object({ code: literal("payment pending"), userOpHash: Hash });

const RampResponse = object({
  quote: optional(object({ buyRate: string(), sellRate: string() })),
  depositInfo: array(
    variant("network", [
      object({
        network: literal("ARG_FIAT_TRANSFER"),
        depositAlias: optional(string()),
        cbu: string(),
        displayName: picklist(["CBU", "CVU"]),
        beneficiaryName: optional(string()),
        fee: string(),
        estimatedProcessingTime: string(),
      }),
      object({
        network: literal("PIX"),
        pixKey: string(),
        displayName: literal("PIX KEY"),
        beneficiaryName: string(),
        postalCode: optional(string()),
        merchantCity: optional(string()),
        fee: string(),
        estimatedProcessingTime: string(),
      }),
      object({
        network: literal("PIX-BR"),
        brCode: string(),
        displayName: literal("PIX BR"),
        beneficiaryName: string(),
        fee: string(),
        estimatedProcessingTime: string(),
      }),
      object({
        network: literal("ACH"),
        displayName: literal("ACH"),
        beneficiaryName: string(),
        routingNumber: string(),
        accountNumber: string(),
        bankName: string(),
        bankAddress: string(),
        beneficiaryAddress: string(),
        fee: string(),
        estimatedProcessingTime: string(),
      }),
      object({
        network: literal("WIRE"),
        displayName: literal("WIRE"),
        beneficiaryName: string(),
        routingNumber: string(),
        accountNumber: string(),
        bankAddress: string(),
        bankName: string(),
        beneficiaryAddress: string(),
        fee: string(),
        estimatedProcessingTime: string(),
      }),
      object({
        network: literal("SEPA"), // cspell:ignore sepa
        displayName: literal("SEPA"),
        beneficiaryName: string(),
        iban: string(), // cspell:ignore iban
        fee: string(),
        estimatedProcessingTime: string(),
      }),
      object({
        network: literal("SPEI"), // cspell:ignore spei
        displayName: literal("SPEI"),
        beneficiaryName: string(),
        clabe: string(), // cspell:ignore clabe
        fee: string(),
        estimatedProcessingTime: string(),
      }),
      ...evmNetworks.map((network) =>
        object({
          network: literal(network),
          displayName: literal(network),
          address: Address,
          fee: string(),
          estimatedProcessingTime: string(),
        }),
      ),
      object({
        network: picklist(["BASE", "OPTIMISM"]),
        displayName: picklist(["Base", "Optimism"]),
        address: Address,
        fee: string(),
        estimatedProcessingTime: string(),
        rail: optional(picklist(["ach", "wire"])),
        reference: optional(string()),
      }),
      object({
        network: literal("TRON"),
        displayName: literal("TRON"),
        address: string(),
        fee: string(),
        estimatedProcessingTime: string(),
      }),
      object({
        network: literal("SOLANA"),
        displayName: literal("SOLANA"),
        address: string(),
        fee: string(),
        estimatedProcessingTime: string(),
      }),
      object({
        network: literal("STELLAR"),
        displayName: literal("STELLAR"),
        address: string(),
        fee: string(),
        estimatedProcessingTime: string(),
        memo: string(),
      }),
      object({
        network: literal("FASTER_PAYMENTS"),
        displayName: literal("Faster Payments"),
        accountNumber: string(),
        sortCode: string(),
        accountHolderName: string(),
        bankName: string(),
        bankAddress: string(),
        fee: string(),
        estimatedProcessingTime: string(),
      }),
    ]),
  ),
  min: optional(string()),
});

const External = object({ provider: optional(picklist(["bridge", "panda"])) });

const RampExternalAccount = object({ ...ExternalAccount.entries, inReview: optional(literal(true)) });

const ProviderStatus = picklist(["ACTIVE", "CONTACT_SUPPORT", "NOT_AVAILABLE", "NOT_STARTED", "ONBOARDING"]);

const ProviderInfo = variant("provider", [
  object({
    provider: literal("manteca"),
    onramp: object({
      currencies: array(picklist(currencies)),
      pending: optional(
        array(
          object({
            currency: picklist(currencies),
            status: picklist(["CONTACT_SUPPORT", "NOT_STARTED", "ONBOARDING"]),
          }),
        ),
      ),
      limits: optional(
        object({
          monthly: object({ available: string(), limit: string(), symbol: string() }),
          yearly: object({ available: string(), limit: string(), symbol: string() }),
        }),
      ),
    }),
    offramp: object({ currencies: array(picklist(currencies)) }),
    status: ProviderStatus,
  }),
  object({
    provider: literal("panda"),
    onramp: object({ currencies: array(picklist(Panda.currencies)) }),
    offramp: object({ currencies: array(picklist(Panda.offrampCurrencies)) }),
    status: ProviderStatus,
    holder: optional(object({ beneficiaryType: picklist(["business", "individual"]), name: string() })),
  }),
  object({
    provider: literal("bridge"),
    offramp: object({
      currencies: array(
        union([
          picklist(fiatCurrencies),
          variant("currency", [
            object({ currency: literal("USDT"), network: literal("TRON") }),
            object({ currency: literal("USDC"), network: picklist(["BASE", "SOLANA", "STELLAR"]) }),
          ]),
        ]),
      ),
    }),
    onramp: object({
      currencies: array(
        union([
          picklist(fiatCurrencies),
          variant("currency", [
            object({ currency: literal("USDT"), network: literal("TRON") }),
            object({ currency: literal("USDC"), network: picklist([...evmNetworks, "SOLANA", "STELLAR"]) }),
          ]),
        ]),
      ),
    }),
    status: ProviderStatus,
    tosLink: optional(string()),
    kycLink: optional(string()),
    kycCurrencies: optional(
      object({ onramp: array(picklist(fiatCurrencies)), offramp: array(picklist(fiatCurrencies)) }),
    ),
    reviewCurrencies: optional(
      object({ onramp: array(picklist(fiatCurrencies)), offramp: array(picklist(fiatCurrencies)) }),
    ),
    futureRequirement: optional(object({ url: string(), date: string() })),
    replacedCurrencies: optional(
      object({ onramp: array(picklist(fiatCurrencies)), offramp: array(picklist(fiatCurrencies)) }),
    ),
  }),
]);
