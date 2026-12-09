import { captureException, getActiveSpan, getRootSpan, logger, setUser } from "@sentry/core";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { resolver, validator as vValidator } from "hono-openapi/valibot";
import {
  array,
  is,
  literal,
  nonEmpty,
  object,
  optional,
  parse,
  picklist,
  pipe,
  safeParse,
  string,
  toLowerCase,
  union,
  url,
  ValiError,
  variant,
  type BaseIssue,
  type InferInput,
  type InferOutput,
} from "valibot";
import { isAddressEqual, parseUnits } from "viem";

import { business } from "@exactly/common/tenants";
import { Address, Hash, Hex } from "@exactly/common/validation";

import { canRetry } from "./kyc";
import { credentials } from "../database/schema";
import { BusinessApplicationError } from "../utils/panda";
import { sendPayRoot } from "../utils/payTrace";
import {
  ADDRESS_TEMPLATE,
  getAllowedMantecaIds,
  IdClassToBridge,
  IdentificationClasses,
  isMissingOrNull,
  MANTECA_TEMPLATE_EXTRA_FIELDS,
  MANTECA_TEMPLATE_WITH_ID_CLASS,
  PANDA_TEMPLATE,
  syncing,
} from "../utils/persona";
import publicClient from "../utils/publicClient";
import * as Bridge from "../utils/ramps/bridge";
import { decodeNonceKey, encodeNonceKey, findOperation, isSender, payerDocuments } from "../utils/ramps/manteca";
import * as Manteca from "../utils/ramps/manteca";
import * as Panda from "../utils/ramps/panda";
import ServiceError from "../utils/ServiceError";
import validatorHook from "../utils/validatorHook";
import { inWindow, refunding } from "../workers/pay/job";

import type * as schema from "../database/schema";
import type { Auth } from "../middleware/auth";
import type createPanda from "../utils/panda";
import type createPersona from "../utils/persona";
import type createBridge from "../utils/ramps/bridge";
import type createManteca from "../utils/ramps/manteca";
import type createPay from "../workers/pay/queue";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";

const ErrorCodes = {
  EXTERNAL_ACCOUNT_ALREADY_EXISTS: "external account already exists",
  EXTERNAL_ACCOUNT_CURRENCY_MISMATCH: "external account currency mismatch",
  EXTERNAL_ACCOUNT_NOT_FOUND: "external account not found",
  EXTERNAL_ACCOUNT_NOT_SUPPORTED: "external account not supported",
  INVALID_BANK_NAME: "invalid bank name",
  INVALID_DEPOSIT_ADDRESS: "invalid deposit address",
  INVALID_ROUTING_NUMBER: "invalid routing number",
  NO_CREDENTIAL: "no credential",
  NO_QUOTE: "no quote",
  NOT_APPROVED: "not approved",
  NOT_STARTED: "not started",
  NOT_SUPPORTED: "not supported",
  PAYMENT_NOT_EXECUTED: "payment not executed",
  PAYMENT_NOT_FOUND: "payment not found",
  POSTAL_CODE_REQUIRED: "postal code required",
  ROUTE_IN_REVIEW: "route in review",
  ROUTE_ON_HOLD: "route on hold",
  TRANSFER_NOT_FOUND: "transfer not found",
  WITHDRAWAL_IN_PROGRESS: "withdrawal in progress",
};

export default function route({
  auth,
  bridge,
  database,
  manteca,
  panda,
  persona,
  pay,
  redis,
}: {
  auth: Auth;
  bridge: ReturnType<typeof createBridge>;
  database: NodePgDatabase<typeof schema>;
  manteca: ReturnType<typeof createManteca>;
  panda: ReturnType<typeof createPanda>;
  pay: ReturnType<typeof createPay>;
  persona: ReturnType<typeof createPersona>;
  redis: Redis;
}) {
  return new Hono()
    .get(
      "/",
      auth,
      vValidator(
        "query",
        object({
          countryCode: optional(string()),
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
        if (!credential) return c.json({ code: ErrorCodes.NO_CREDENTIAL }, 400);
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
            ? { onramp: { currencies: [] }, status: "NOT_AVAILABLE" as const }
            : manteca.getProvider(account, countryCode).catch((error: unknown) => {
                captureException(error, { level: "error", contexts: { credential, params: { countryCode } } });
                return { onramp: { currencies: [] }, status: "NOT_AVAILABLE" as const };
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
                  virtualAccounts.flatMap(({ source_deposit_instructions, status }) => {
                    const currency = Bridge.FiatByBridgeCurrency[source_deposit_instructions.currency];
                    return status === "activated" && currency ? [currency] : [];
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
          Bridge.FiatCurrency.filter(
            (currency) =>
              (bridgeProvider[ramp].currencies as readonly unknown[]).includes(currency) &&
              (pandaProvider[ramp].currencies as readonly string[]).includes(currency),
          );
        const overlap = { onramp: covered("onramp"), offramp: covered("offramp") };
        const existing = {
          onramp: onrampAccounts ?? overlap.onramp,
          offramp: offrampAccounts ?? overlap.offramp,
        };
        const replacedCurrencies = {
          onramp: overlap.onramp.filter((currency) => existing.onramp.includes(currency)),
          offramp: overlap.offramp.filter((currency) => existing.offramp.includes(currency)),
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
        const kept = <T>(currencies: undefined | { offramp: T[]; onramp: T[] }) => {
          if (!currencies) return;
          const onramp = currencies.onramp.filter((item) => typeof item !== "string" || !replaced.onramp.has(item));
          const offramp = currencies.offramp.filter((item) => typeof item !== "string" || !replaced.offramp.has(item));
          return onramp.length > 0 || offramp.length > 0 ? { onramp, offramp } : undefined;
        };
        const kycCurrencies = kept("kycCurrencies" in bridgeProvider ? bridgeProvider.kycCurrencies : undefined);
        const reviewCurrencies = kept(
          "reviewCurrencies" in bridgeProvider ? bridgeProvider.reviewCurrencies : undefined,
        );
        return c.json(
          {
            manteca: { provider: "manteca" as const, ...mantecaProvider } satisfies InferInput<typeof ProviderInfo>,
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
      vValidator(
        "query",
        variant("provider", [
          object({
            currency: picklist(Manteca.Currency),
            direction: optional(literal("onramp")),
            provider: literal("manteca"),
          }),
          object({ currency: Manteca.PayCurrency, direction: literal("pay"), provider: literal("manteca") }),
          object({
            currency: picklist(Panda.Currency),
            direction: optional(literal("onramp")),
            provider: literal("panda"),
          }),
          object({
            currency: picklist(Panda.OfframpCurrency),
            direction: literal("offramp"),
            externalAccountId: Bridge.ExternalAccountId,
            provider: literal("panda"),
          }),
          object({
            currency: picklist(Bridge.FiatCurrency),
            direction: optional(literal("onramp")),
            provider: literal("bridge"),
          }),
          object({
            currency: picklist(Bridge.FiatCurrency),
            direction: literal("offramp"),
            externalAccountId: Bridge.ExternalAccountId,
            provider: literal("bridge"),
            source: optional(picklist(Bridge.SourceNetwork)),
          }),
          object({
            address: Address,
            currency: literal("USDC"),
            direction: literal("offramp"),
            network: literal("BASE"),
            provider: literal("bridge"),
            source: optional(picklist(Bridge.SourceNetwork)),
          }),
          object({
            address: string(),
            currency: literal("USDC"),
            direction: literal("offramp"),
            network: literal("SOLANA"),
            provider: literal("bridge"),
            source: optional(picklist(Bridge.SourceNetwork)),
          }),
          object({
            address: string(),
            currency: literal("USDC"),
            direction: literal("offramp"),
            memo: string(),
            network: literal("STELLAR"),
            provider: literal("bridge"),
            source: optional(picklist(Bridge.SourceNetwork)),
          }),
          object({
            address: string(),
            currency: literal("USDT"),
            direction: literal("offramp"),
            network: literal("TRON"),
            provider: literal("bridge"),
            source: optional(picklist(Bridge.SourceNetwork)),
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
            network: picklist([...Bridge.EVMNetwork, "SOLANA", "STELLAR"]),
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
        if (!credential) return c.json({ code: ErrorCodes.NO_CREDENTIAL }, 400);
        const account = parse(Address, credential.account);
        setUser({ id: account });

        switch (query.provider) {
          case "manteca": {
            if (query.direction === "pay") {
              try {
                const [quote, min] = await Promise.all([
                  manteca.getQuote(`USDC_${query.currency}`),
                  manteca.getMinimum(),
                ]);
                if (!quote) return c.json({ code: ErrorCodes.NO_QUOTE }, 503);
                return c.json({ quote, depositInfo: [], min } satisfies InferOutput<typeof RampResponse>, 200);
              } catch (error) {
                if (error instanceof Error && error.message === Manteca.ErrorCodes.NOT_SUPPORTED_CURRENCY) {
                  return c.json({ code: error.message }, 400);
                }
                throw error;
              }
            }
            const mantecaUser = await manteca.getUser(account);
            if (!mantecaUser) return c.json({ code: ErrorCodes.NOT_STARTED }, 400);
            if (Manteca.classify("user", Manteca.UserStatus, mantecaUser.status, "UNKNOWN") !== "ACTIVE") {
              return c.json({ code: ErrorCodes.NOT_APPROVED }, 400);
            }
            try {
              const depositInfo: InferOutput<typeof RampResponse>["depositInfo"] = manteca.getDepositDetails(
                query.currency,
                mantecaUser.exchange,
              );
              return c.json(
                {
                  quote: (await manteca.getQuote(`USDC_${query.currency}`).catch((error: unknown) => {
                    captureException(error, { level: "error" });
                    return undefined; // eslint-disable-line unicorn/no-useless-undefined -- void fails satisfies
                  })) satisfies QuoteResponse,
                  depositInfo,
                },
                200,
              );
            } catch (error) {
              captureException(error, { level: "error", contexts: { credential } });
              if (error instanceof Error && Object.values(Manteca.ErrorCodes).includes(error.message)) {
                switch (error.message) {
                  case Manteca.ErrorCodes.NOT_SUPPORTED_CURRENCY:
                    return c.json({ code: error.message }, 400);
                }
              }
              throw error;
            }
          }
          case "bridge": {
            if (!credential.bridgeId) return c.json({ code: ErrorCodes.NOT_STARTED }, 400);
            const bridgeUser = await bridge.getCustomer(credential.bridgeId);
            if (!bridgeUser) return c.json({ code: ErrorCodes.NOT_STARTED }, 400);
            if (bridgeUser.status !== "active") return c.json({ code: ErrorCodes.NOT_APPROVED }, 400);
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
                  if (error instanceof Error && error.message === Bridge.ErrorCodes.INVALID_DEPOSIT_ADDRESS) {
                    return c.json({ code: ErrorCodes.INVALID_DEPOSIT_ADDRESS }, 400);
                  }
                  if (error instanceof Error && error.message === Bridge.ErrorCodes.NOT_AVAILABLE_CRYPTO_PAYMENT_RAIL) {
                    return c.json({ code: ErrorCodes.NOT_SUPPORTED }, 400);
                  }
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
                if (error instanceof Error && error.message === Bridge.ErrorCodes.EXTERNAL_ACCOUNT_NOT_FOUND) {
                  return c.json({ code: ErrorCodes.EXTERNAL_ACCOUNT_NOT_FOUND }, 400);
                }
                if (error instanceof Error && error.message === Bridge.ErrorCodes.NOT_AVAILABLE_CURRENCY) {
                  return c.json({ code: ErrorCodes.EXTERNAL_ACCOUNT_NOT_SUPPORTED }, 400);
                }
                if (error instanceof Error && error.message === Bridge.ErrorCodes.EXTERNAL_ACCOUNT_CURRENCY_MISMATCH) {
                  return c.json({ code: ErrorCodes.EXTERNAL_ACCOUNT_CURRENCY_MISMATCH }, 400);
                }
                if (error instanceof Error && error.message === Bridge.ErrorCodes.OFFRAMP_TRANSFER_NOT_FOUND) {
                  return c.json({ code: ErrorCodes.TRANSFER_NOT_FOUND }, 400);
                }
                if (error instanceof Error && error.message === Bridge.ErrorCodes.TRANSFER_IN_USE) {
                  return c.json({ code: ErrorCodes.WITHDRAWAL_IN_PROGRESS }, 400);
                }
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
                if (error instanceof Error && error.message === Bridge.ErrorCodes.NOT_AVAILABLE_CRYPTO_PAYMENT_RAIL) {
                  return c.json({ code: ErrorCodes.NOT_SUPPORTED }, 400);
                }
                throw error;
              }
            }

            return c.json(
              {
                quote,
                depositInfo: await bridge.getDepositDetails(query.currency, credential.account, bridgeUser),
              } satisfies InferOutput<typeof RampResponse>,
              200,
            );
          }
          case "panda": {
            const found = await Panda.getCustomer(panda, { ...credential, id: credentialId });
            if (!found) return c.json({ code: ErrorCodes.NOT_STARTED }, 400);
            if (!(await found.approved())) return c.json({ code: ErrorCodes.NOT_APPROVED }, 400);
            try {
              if (query.direction === "offramp") {
                const depositInfo = await Panda.getOfframpDepositDetails(
                  found.panda,
                  redis,
                  found.customer,
                  account,
                  query.externalAccountId,
                  query.currency,
                );
                const quote = await Panda.getQuote(found.panda, "offramp", query.currency, depositInfo[0]?.rail);
                if (!quote) return c.json({ code: ErrorCodes.NO_QUOTE }, 503);
                return c.json({ quote, depositInfo } satisfies InferOutput<typeof RampResponse>, 200);
              }
              const [quote, depositInfo] = await Promise.all([
                Panda.getQuote(found.panda, "onramp", query.currency),
                Panda.getDepositDetails(found.panda, found.customer, account, query.currency),
              ]);
              return c.json({ quote, depositInfo } satisfies InferOutput<typeof RampResponse>, 200);
            } catch (error) {
              if (error instanceof Error && error.message === Panda.ErrorCodes.EXTERNAL_ACCOUNT_NOT_FOUND) {
                return c.json({ code: ErrorCodes.EXTERNAL_ACCOUNT_NOT_FOUND }, 400);
              }
              if (error instanceof Error && error.message === Panda.ErrorCodes.CURRENCY_MISMATCH) {
                return c.json({ code: ErrorCodes.EXTERNAL_ACCOUNT_CURRENCY_MISMATCH }, 400);
              }
              if (error instanceof Error && error.message === Panda.ErrorCodes.PENDING_ROUTE) {
                return c.json({ code: ErrorCodes.ROUTE_IN_REVIEW }, 400);
              }
              if (error instanceof Error && error.message === Panda.ErrorCodes.NOT_ACTIVE_ROUTE) {
                return c.json({ code: ErrorCodes.ROUTE_ON_HOLD }, 400);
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
        if (!credential) return c.json({ code: ErrorCodes.NO_CREDENTIAL }, 400);
        const account = parse(Address, credential.account);
        setUser({ id: account });

        const accountType = parse(Address, credential.salt) === business ? "business" : "consumer";
        switch (onboarding.provider) {
          case "manteca":
            if (accountType === "business") return c.json({ code: ErrorCodes.NOT_SUPPORTED }, 400);
            try {
              await manteca.onboarding(account, credentialId, persona);
            } catch (error) {
              if (error instanceof Error && error.message === Manteca.ErrorCodes.MANTECA_USER_INACTIVE) {
                return c.json({ code: ErrorCodes.NOT_APPROVED }, 400);
              }
              if (!(error instanceof Error && error.message === Manteca.ErrorCodes.NO_DOCUMENT)) {
                captureException(error, { level: "error", contexts: { credential } });
              }
              if (error instanceof Error && Object.values(Manteca.ErrorCodes).includes(error.message)) {
                switch (error.message) {
                  case Manteca.ErrorCodes.NO_DOCUMENT: {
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
                  case Manteca.ErrorCodes.INVALID_LEGAL_ID: {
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
              );
            } catch (error) {
              if (error instanceof BusinessApplicationError) return c.json({ code: error.code }, 400);
              const inquiry =
                error instanceof Error &&
                (error.message === Bridge.ErrorCodes.MISSING_FIELDS ||
                  (error.message === Bridge.ErrorCodes.NOT_ENABLED && error.cause === Bridge.ErrorCodes.MISSING_FIELDS))
                  ? await persona
                      .getLatestInquiry(credentialId, PANDA_TEMPLATE)
                      .catch((personaError: unknown): undefined => {
                        if (error.message !== Bridge.ErrorCodes.NOT_ENABLED) throw personaError;
                        captureException(personaError, { level: "error", contexts: { credential } });
                      })
                  : undefined;
              if (syncing(inquiry)) return c.json({ code: "pending" }, 200);
              if (
                !(
                  error instanceof Error &&
                  (error.message === Bridge.ErrorCodes.MISSING_FIELDS ||
                    error.message === Bridge.ErrorCodes.NO_DOCUMENT)
                )
              ) {
                captureException(error, { level: "error", contexts: { credential } });
              }
              if (error instanceof ServiceError && error.status === 422)
                return c.json({ code: ErrorCodes.NOT_SUPPORTED }, 400);
              if (error instanceof Error && Object.values(Bridge.ErrorCodes).includes(error.message)) {
                switch (error.message) {
                  case Bridge.ErrorCodes.ALREADY_ONBOARDED:
                  case Bridge.ErrorCodes.DENYLISTED_COUNTRY:
                  case Bridge.ErrorCodes.EMAIL_ALREADY_EXISTS:
                  case Bridge.ErrorCodes.NOT_ENABLED:
                  case Bridge.ErrorCodes.NOT_SUPPORTED_CHAIN_ID:
                    return c.json({ code: error.message }, 400);
                  case Bridge.ErrorCodes.INVALID_ADDRESS: {
                    const { inquiryId, sessionToken } = await getOrCreateInquiry(
                      credentialId,
                      ADDRESS_TEMPLATE,
                      persona,
                      await persona.getInquiry(credentialId, ADDRESS_TEMPLATE),
                    );
                    return c.json({ code: error.message, inquiryId, sessionToken }, 400);
                  }
                  case Bridge.ErrorCodes.NO_DOCUMENT: {
                    const verification = await persona.getLatestInquiry(credentialId, MANTECA_TEMPLATE_WITH_ID_CLASS);
                    const idClass = safeParse(
                      picklist(IdentificationClasses),
                      verification?.attributes.fields?.["selected-id-class-1"],
                    );
                    const documented =
                      verification?.attributes.status === "approved" &&
                      idClass.success &&
                      !!IdClassToBridge[idClass.output];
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
                  case Bridge.ErrorCodes.MISSING_FIELDS: {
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
    .post(
      "/pay",
      auth,
      describeRoute({
        summary: "Lock payment",
        description: `
Lock the payment to the merchant destination \`pay\` for the authenticated user, with a document of the user as sender. The currency of the destination comes from the provider. A destination in ARS takes an Argentine national id, then a national id of any other country. A destination in BRL takes a national id of any country but Brazil, then an Argentine passport. Any other destination takes a national id of any country, then an Argentine passport. Each document is tried in that order, newest first, while the provider rejects the payer. Without such a document for the currency of the destination, it returns \`400\` with \`no document\` and the currency of the destination as \`asset\`, and when the provider rejects every document, \`400\` with \`payer rejected\`.

Send the \`amount\` in the currency of the destination when the destination has none. Without it, such a destination returns \`206\` with the recipient, the currency of the destination as \`asset\` and the price of one USDC in it as \`price\`, when the provider quotes it. A destination in a country without payments enabled, or in a currency without settlement, returns \`400\` with \`not supported currency\`.

The locked payment charges \`amount\` USDC for \`assetAmount\` in \`asset\`, the currency of the destination. Pay the lock with a user operation that withdraws at least \`amount\` USDC to \`receiver\` before \`expireAt\`, using \`nonceKey\` as the key of its nonce. The server executes the payment once the withdraw is onchain.

A lock whose \`amount\` is below the minimum order returns \`400\` with \`invalid order size\`, since its payment could never execute. When the minimum order is unavailable, it returns \`503\` with \`no quote\`.
        `,
        tags: ["Pay"],
        security: [{ credentialAuth: [] }],
        validateResponse: true,
        responses: {
          200: {
            description: "Locked payment",
            content: { "application/json": { schema: resolver(PayLock, { errorMode: "ignore" }) } },
          },
          206: {
            description: "Destination without amount",
            content: {
              "application/json": {
                schema: resolver(
                  object({ recipient: optional(string()), asset: Manteca.PayCurrency, price: optional(string()) }),
                  { errorMode: "ignore" },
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
                      ErrorCodes.NO_CREDENTIAL,
                      ErrorCodes.NOT_SUPPORTED,
                      Manteca.ErrorCodes.INVALID_AMOUNT,
                      Manteca.ErrorCodes.INVALID_ORDER_SIZE,
                      Manteca.ErrorCodes.INVALID_PAY,
                      Manteca.ErrorCodes.NO_DOCUMENT,
                      Manteca.ErrorCodes.NO_PERSONA_ACCOUNT,
                      Manteca.ErrorCodes.NOT_SUPPORTED_CURRENCY,
                      Manteca.ErrorCodes.PAYER_REJECTED,
                    ]),
                    asset: optional(Manteca.PayCurrency),
                  }),
                  { errorMode: "ignore" },
                ),
              },
            },
          },
          503: {
            description: "Minimum order unavailable",
            content: {
              "application/json": {
                schema: resolver(object({ code: literal(ErrorCodes.NO_QUOTE) }), { errorMode: "ignore" }),
              },
            },
          },
        },
      }),
      vValidator(
        "json",
        object({ pay: string(), amount: optional(pipe(string(), nonEmpty())) }),
        validatorHook({ code: "bad pay" }),
      ),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");
        const payment = c.req.valid("json");
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true, salt: true },
        });
        if (!credential) return c.json({ code: ErrorCodes.NO_CREDENTIAL }, 400);
        setUser({ id: parse(Address, credential.account) });
        if (parse(Address, credential.salt) === business) return c.json({ code: ErrorCodes.NOT_SUPPORTED }, 400);

        try {
          const [account, destination] = await Promise.allSettled([
            persona.getAccount(credentialId, "basic").catch((error: unknown) => {
              if (
                error instanceof ValiError &&
                error.issues.every((issue: BaseIssue<unknown>) => isMissingOrNull(issue))
              ) {
                return;
              }
              throw error;
            }),
            manteca.getPaymentDestination(payment.pay),
          ]);
          if (
            destination.status === "rejected" &&
            destination.reason instanceof Error &&
            destination.reason.message === Manteca.ErrorCodes.INVALID_PAY
          ) {
            return c.json({ code: Manteca.ErrorCodes.INVALID_PAY }, 400);
          }
          if (account.status === "rejected") throw account.reason;
          if (!account.value) return c.json({ code: Manteca.ErrorCodes.NO_PERSONA_ACCOUNT }, 400);
          if (destination.status === "rejected") throw destination.reason;
          const { documents, name } = account.value.attributes.fields;
          const { paymentAsset, paymentExchange } = destination.value;
          getActiveSpan()?.setAttributes({
            "pay.input": payment.amount,
            "pay.asset": paymentAsset,
            "pay.exchange": paymentExchange,
          });
          if (!is(Manteca.PayCurrency, paymentAsset)) {
            return c.json({ code: Manteca.ErrorCodes.NOT_SUPPORTED_CURRENCY }, 400);
          }
          const [first, ...others] = payerDocuments(documents.value, paymentAsset).map((document) => ({
            ...document,
            name: name.value.first.value,
            surname: name.value.last.value,
          }));
          if (!first) return c.json({ code: Manteca.ErrorCodes.NO_DOCUMENT, asset: paymentAsset }, 400);
          const { document, lock } = await others.reduce(
            (attempt, next) =>
              attempt.catch((error: unknown) => {
                if (error instanceof Error && error.message === Manteca.ErrorCodes.PAYER_REJECTED) return locking(next);
                throw error;
              }),
            locking(first),
          );
          getActiveSpan()?.setAttributes({
            "pay.code": lock.code,
            "pay.asset": lock.paymentAsset,
            "pay.amount": lock.paymentAssetAmount,
            "pay.price": lock.paymentPrice,
            "pay.usdc": lock.paymentAgainstAmount,
            "pay.expiry": lock.expireAt,
          });
          const asset = lock.paymentAsset;
          if (!is(Manteca.PayCurrency, asset)) {
            return c.json({ code: Manteca.ErrorCodes.NOT_SUPPORTED_CURRENCY }, 400);
          }
          if (
            !payerDocuments(documents.value, asset).some(
              ({ legalId, legalIdNationality }) =>
                legalId === document.legalId && legalIdNationality === document.legalIdNationality,
            )
          ) {
            return c.json({ code: Manteca.ErrorCodes.NO_DOCUMENT, asset }, 400);
          }
          if (!lock.code) return c.json({ recipient: lock.paymentRecipientName, asset, price: lock.paymentPrice }, 206);
          if (!lock.sender) throw new Error("lock without sender");
          if (!isSender(document, lock.sender)) {
            getActiveSpan()?.setAttributes({ "pay.rejection": "SENDER_MISMATCH" });
            captureException(new Error("pay sender mismatch"), {
              level: "warning",
              fingerprint: ["pay-payer-rejected", "SENDER_MISMATCH"],
            });
            return c.json({ code: Manteca.ErrorCodes.PAYER_REJECTED }, 400);
          }
          const [min, receiver] = await Promise.all([manteca.getMinimum(), manteca.getSettlement(asset)]);
          if (!min) return c.json({ code: ErrorCodes.NO_QUOTE }, 503);
          if (parseUnits(lock.paymentAgainstAmount, 8) < parseUnits(min, 8)) {
            return c.json({ code: Manteca.ErrorCodes.INVALID_ORDER_SIZE }, 400);
          }
          const attributes = {
            "pay.code": lock.code,
            "pay.asset": asset,
            "pay.amount": lock.paymentAssetAmount,
            "pay.usdc": lock.paymentAgainstAmount,
            "pay.expiry": lock.expireAt,
          };
          const active = getActiveSpan();
          sendPayRoot(lock.code, active && getRootSpan(active), attributes);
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
            (error.message === Manteca.ErrorCodes.INVALID_AMOUNT ||
              error.message === Manteca.ErrorCodes.INVALID_PAY ||
              error.message === Manteca.ErrorCodes.NOT_SUPPORTED_CURRENCY ||
              error.message === Manteca.ErrorCodes.PAYER_REJECTED)
          ) {
            return c.json({ code: error.message }, 400);
          }
          throw error;
        }

        function locking(sender: InferInput<typeof Manteca.PaymentLock>["sender"]) {
          return manteca
            .lockPayment({ paymentDestination: payment.pay, amount: payment.amount, against: "USDC", sender })
            .then((lock) => ({ document: sender, lock }));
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

Returns the synthetic of the payment once the server executed it, or \`FAILED\` when the user operation reverted. When the lock expired before the execution or the merchant cancelled the synthetic, the server refunds to the account the USDC that went to the ARS settlement and returns \`REFUNDING\` while the refund is pending, \`REFUNDED\` once it is sent, or \`EXPIRED\` if it is cancelled. When nothing is refunded, like for a payment to the BRL settlement or one below the minimum order, it returns the cancelled synthetic, or \`EXPIRED\` when the lock expired. Returns 404 with \`payment not executed\` while the server has not processed the payment yet.
        `,
        tags: ["Pay"],
        security: [{ credentialAuth: [] }],
        validateResponse: true,
        responses: {
          200: {
            description: "Payment status",
            content: { "application/json": { schema: resolver(Payment, { errorMode: "ignore" }) } },
          },
          400: {
            description: "Bad request",
            content: {
              "application/json": {
                schema: resolver(object({ code: picklist(["bad request", ErrorCodes.NO_CREDENTIAL]) }), {
                  errorMode: "ignore",
                }),
              },
            },
          },
          404: {
            description: "Payment not found or not executed",
            content: {
              "application/json": {
                schema: resolver(
                  object({ code: picklist([ErrorCodes.PAYMENT_NOT_EXECUTED, ErrorCodes.PAYMENT_NOT_FOUND]) }),
                  { errorMode: "ignore" },
                ),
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
        if (!credential) return c.json({ code: ErrorCodes.NO_CREDENTIAL }, 400);
        const account = parse(Address, credential.account);
        setUser({ id: account });

        const operation = await findOperation(userOpHash);
        if (!operation || !isAddressEqual(operation.sender, account)) {
          return c.json({ code: ErrorCodes.PAYMENT_NOT_FOUND }, 404);
        }
        const code = decodeNonceKey(BigInt(operation.nonce)); // eslint-disable-line @typescript-eslint/no-unnecessary-type-conversion -- viem keeps the rpc hex
        if (!code) return c.json({ code: ErrorCodes.PAYMENT_NOT_FOUND }, 404);
        if (!operation.success) return c.json({ status: "FAILED" } satisfies InferOutput<typeof Payment>, 200);
        const executed = await manteca.getSynthetic(userOpHash);
        const lock = executed ? undefined : await manteca.getPaymentLock(code);
        const synthetic = executed ?? (lock ? null : await manteca.getSynthetic(userOpHash));
        if (synthetic && synthetic.status !== "CANCELLED") {
          return c.json({ id: synthetic.id, status: synthetic.status } satisfies InferOutput<typeof Payment>, 200);
        }
        if (!lock || synthetic) {
          const refund = await manteca.getRefund(userOpHash);
          if (refund) {
            return c.json({ status: RefundStatus[refund.status] } satisfies InferOutput<typeof Payment>, 200);
          }
          const check = await pay.getJob(userOpHash);
          if (!check && !synthetic) {
            return (await publicClient
              .getBlock({ blockNumber: operation.receipt.blockNumber })
              .then(({ timestamp }) => inWindow(Date.now(), Number(timestamp))))
              ? c.json({ code: ErrorCodes.PAYMENT_NOT_EXECUTED }, 404)
              : c.json({ status: "EXPIRED" } satisfies InferOutput<typeof Payment>, 200);
          }
          const automatic = await refunding(check, manteca);
          if (synthetic && automatic === "none") {
            return c.json({ id: synthetic.id, status: synthetic.status } satisfies InferOutput<typeof Payment>, 200);
          }
          return c.json(
            { status: automatic === "none" ? "EXPIRED" : "REFUNDING" } satisfies InferOutput<typeof Payment>,
            200,
          );
        }
        return c.json({ code: ErrorCodes.PAYMENT_NOT_EXECUTED }, 404);
      },
    )
    .post(
      "/external-account",
      auth,
      vValidator(
        "json",
        union([Panda.ExternalAccountInput, Bridge.ExternalAccountInput]),
        validatorHook({ legacy: false }),
      ),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true, bridgeId: true, pandaId: true, salt: true },
        });
        if (!credential) return c.json({ code: ErrorCodes.NO_CREDENTIAL }, 400);
        const account = parse(Address, credential.account);
        setUser({ id: account });

        const payload = c.req.valid("json");
        if (payload.provider === "panda") {
          const found = await Panda.getCustomer(panda, { ...credential, id: credentialId });
          if (!found) return c.json({ code: ErrorCodes.NOT_STARTED }, 400);
          if (!(await found.approved())) return c.json({ code: ErrorCodes.NOT_APPROVED }, 400);
          try {
            return c.json(await Panda.createExternalAccount(found.panda, redis, found, account, payload), 200);
          } catch (error) {
            if (error instanceof Error && error.message === Panda.ErrorCodes.INVALID_ROUTING_NUMBER) {
              return c.json({ code: ErrorCodes.INVALID_ROUTING_NUMBER }, 400);
            }
            if (error instanceof Error && error.message === Panda.ErrorCodes.PENDING_ROUTE) {
              return c.json({ code: ErrorCodes.ROUTE_IN_REVIEW }, 400);
            }
            if (error instanceof Error && error.message === Panda.ErrorCodes.NOT_ACTIVE_ROUTE) {
              return c.json({ code: ErrorCodes.ROUTE_ON_HOLD }, 400);
            }
            throw error;
          }
        }
        if (!credential.bridgeId) return c.json({ code: ErrorCodes.NOT_STARTED }, 400);

        const bridgeUser = await bridge.getCustomer(credential.bridgeId);
        if (!bridgeUser) return c.json({ code: ErrorCodes.NOT_STARTED }, 400);
        if (bridgeUser.status !== "active") return c.json({ code: ErrorCodes.NOT_APPROVED }, 400);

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
          if (error instanceof Error && error.message === Bridge.ErrorCodes.NO_ENDORSEMENT) {
            return c.json({ code: ErrorCodes.NOT_APPROVED }, 400);
          }
          if (error instanceof Error && error.message === Bridge.ErrorCodes.INVALID_BANK_NAME) {
            return c.json({ code: ErrorCodes.INVALID_BANK_NAME }, 400);
          }
          if (error instanceof Error && error.message === Bridge.ErrorCodes.POSTAL_CODE_REQUIRED) {
            return c.json({ code: ErrorCodes.POSTAL_CODE_REQUIRED }, 400);
          }
          if (error instanceof Error && error.message === Bridge.ErrorCodes.EXTERNAL_ACCOUNT_ALREADY_EXISTS) {
            return c.json({ code: ErrorCodes.EXTERNAL_ACCOUNT_ALREADY_EXISTS }, 400);
          }
          throw error;
        }
      },
    )
    .get("/external-account", auth, vValidator("query", External, validatorHook({ legacy: false })), async (c) => {
      const { credentialId } = c.req.valid("cookie");
      const credential = await database.query.credentials.findFirst({
        where: eq(credentials.id, credentialId),
        columns: { account: true, bridgeId: true, pandaId: true, salt: true },
      });
      if (!credential) return c.json({ code: ErrorCodes.NO_CREDENTIAL }, 400);
      setUser({ id: parse(Address, credential.account) });
      if (c.req.valid("query").provider === "panda") {
        const found = await Panda.getCustomer(panda, { ...credential, id: credentialId });
        if (!found) return c.json({ code: ErrorCodes.NOT_STARTED }, 400);
        return c.json(await Panda.listExternalAccounts(found, redis, parse(Address, credential.account)), 200);
      }
      if (!credential.bridgeId) return c.json({ code: ErrorCodes.NOT_STARTED }, 400);

      const bridgeUser = await bridge.getCustomer(credential.bridgeId);
      if (!bridgeUser) return c.json({ code: ErrorCodes.NOT_STARTED }, 400);
      if (bridgeUser.status !== "active") return c.json({ code: ErrorCodes.NOT_APPROVED }, 400);

      return c.json(await bridge.listExternalAccounts(credential.bridgeId), 200);
    })
    .patch(
      "/external-account/:id",
      auth,
      vValidator("param", object({ id: Bridge.ExternalAccountId }), validatorHook()),
      vValidator(
        "json",
        union([Panda.UpdateExternalAccountInput, Bridge.UpdateExternalAccountInput]),
        validatorHook({ legacy: false }),
      ),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true, bridgeId: true, pandaId: true, salt: true },
        });
        if (!credential) return c.json({ code: ErrorCodes.NO_CREDENTIAL }, 400);
        const account = parse(Address, credential.account);
        setUser({ id: account });
        const update = c.req.valid("json");
        if (update.provider === "panda") {
          const found = await Panda.getCustomer(panda, { ...credential, id: credentialId });
          if (!found) return c.json({ code: ErrorCodes.NOT_STARTED }, 400);
          if (!(await found.approved())) return c.json({ code: ErrorCodes.NOT_APPROVED }, 400);
          try {
            return c.json(
              await Panda.updateExternalAccount(
                found.panda,
                redis,
                found.customer,
                account,
                c.req.valid("param").id,
                update,
              ),
              200,
            );
          } catch (error) {
            if (error instanceof Error && error.message === Panda.ErrorCodes.EXTERNAL_ACCOUNT_NOT_FOUND) {
              return c.json({ code: ErrorCodes.EXTERNAL_ACCOUNT_NOT_FOUND }, 400);
            }
            if (error instanceof Error && error.message === Panda.ErrorCodes.CURRENCY_MISMATCH) {
              return c.json({ code: ErrorCodes.EXTERNAL_ACCOUNT_CURRENCY_MISMATCH }, 400);
            }
            if (error instanceof Error && error.message === Panda.ErrorCodes.INVALID_ROUTING_NUMBER) {
              return c.json({ code: ErrorCodes.INVALID_ROUTING_NUMBER }, 400);
            }
            if (error instanceof Error && error.message === Panda.ErrorCodes.NOT_EDITABLE) {
              return c.json({ code: ErrorCodes.EXTERNAL_ACCOUNT_NOT_SUPPORTED }, 400);
            }
            if (error instanceof Error && error.message === Panda.ErrorCodes.PENDING_ROUTE) {
              return c.json({ code: ErrorCodes.ROUTE_IN_REVIEW }, 400);
            }
            if (error instanceof Error && error.message === Panda.ErrorCodes.NOT_ACTIVE_ROUTE) {
              return c.json({ code: ErrorCodes.ROUTE_ON_HOLD }, 400);
            }
            if (error instanceof Error && error.message === Panda.ErrorCodes.TRANSFER_IN_USE) {
              return c.json({ code: ErrorCodes.WITHDRAWAL_IN_PROGRESS }, 400);
            }
            throw error;
          }
        }
        if (!credential.bridgeId) return c.json({ code: ErrorCodes.NOT_STARTED }, 400);

        const bridgeUser = await bridge.getCustomer(credential.bridgeId);
        if (!bridgeUser) return c.json({ code: ErrorCodes.NOT_STARTED }, 400);
        if (bridgeUser.status !== "active") return c.json({ code: ErrorCodes.NOT_APPROVED }, 400);
        try {
          return c.json(await bridge.updateExternalAccount(bridgeUser, c.req.valid("param").id, update), 200);
        } catch (error) {
          if (error instanceof Error && error.message === Bridge.ErrorCodes.EXTERNAL_ACCOUNT_NOT_FOUND) {
            return c.json({ code: ErrorCodes.EXTERNAL_ACCOUNT_NOT_FOUND }, 400);
          }
          throw error;
        }
      },
    )
    .delete(
      "/external-account/:id",
      auth,
      vValidator("param", object({ id: Bridge.ExternalAccountId }), validatorHook()),
      vValidator("query", External, validatorHook({ legacy: false })),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true, bridgeId: true, pandaId: true, salt: true },
        });
        if (!credential) return c.json({ code: ErrorCodes.NO_CREDENTIAL }, 400);
        const account = parse(Address, credential.account);
        setUser({ id: account });
        if (c.req.valid("query").provider === "panda") {
          const found = await Panda.getCustomer(panda, { ...credential, id: credentialId });
          if (!found) return c.json({ code: ErrorCodes.NOT_STARTED }, 400);
          try {
            await Panda.removeExternalAccount(found.panda, redis, found.customer, account, c.req.valid("param").id);
          } catch (error) {
            if (error instanceof Error && error.message === Panda.ErrorCodes.EXTERNAL_ACCOUNT_NOT_FOUND) {
              return c.json({ code: "ok" }, 200);
            }
            if (error instanceof Error && error.message === Panda.ErrorCodes.TRANSFER_IN_USE) {
              return c.json({ code: ErrorCodes.WITHDRAWAL_IN_PROGRESS }, 400);
            }
            throw error;
          }
          return c.json({ code: "ok" }, 200);
        }
        if (!credential.bridgeId) return c.json({ code: ErrorCodes.NOT_STARTED }, 400);

        const bridgeUser = await bridge.getCustomer(credential.bridgeId);
        if (!bridgeUser) return c.json({ code: ErrorCodes.NOT_STARTED }, 400);
        if (bridgeUser.status !== "active") return c.json({ code: ErrorCodes.NOT_APPROVED }, 400);

        try {
          await bridge.removeExternalAccount(bridgeUser, c.req.valid("param").id);
        } catch (error) {
          if (error instanceof Error && error.message === Bridge.ErrorCodes.EXTERNAL_ACCOUNT_NOT_FOUND) {
            return c.json({ code: ErrorCodes.EXTERNAL_ACCOUNT_NOT_FOUND }, 400);
          }
          if (error instanceof Error && error.message === Bridge.ErrorCodes.TRANSFER_IN_USE) {
            return c.json({ code: ErrorCodes.WITHDRAWAL_IN_PROGRESS }, 400);
          }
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

const PayLock = object({
  code: string(),
  nonceKey: Hex,
  amount: string(),
  expireAt: string(),
  recipient: optional(string()),
  receiver: Address,
  asset: Manteca.PayCurrency,
  assetAmount: string(),
});

const Payment = union([
  object({ id: string(), status: picklist(Manteca.SyntheticStatus) }),
  object({ status: picklist(["EXPIRED", "FAILED", "REFUNDING", "REFUNDED"]) }),
]);

const RefundStatus = { PENDING: "REFUNDING", EXECUTED: "REFUNDED", CANCELLED: "EXPIRED" } as const;

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const RampResponse = object({
  quote: optional(object({ buyRate: string(), sellRate: string() })),
  depositInfo: array(
    variant("network", [
      object({
        network: literal("ARG_FIAT_TRANSFER"),
        depositAlias: optional(string()),
        cbu: string(),
        displayName: picklist(["CBU", "CVU"]),
        beneficiaryName: string(),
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
      ...Bridge.EVMNetwork.map((network) =>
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

const ProviderStatus = picklist(["ACTIVE", "CONTACT_SUPPORT", "NOT_AVAILABLE", "NOT_STARTED", "ONBOARDING"]);

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const ProviderInfo = variant("provider", [
  object({
    provider: literal("manteca"),
    onramp: object({
      currencies: array(picklist(Manteca.Currency)),
      limits: optional(
        object({
          monthly: object({ available: string(), limit: string(), symbol: string() }),
          yearly: object({ available: string(), limit: string(), symbol: string() }),
        }),
      ),
    }),
    status: ProviderStatus,
  }),
  object({
    provider: literal("panda"),
    onramp: object({ currencies: array(picklist(Panda.Currency)) }),
    offramp: object({ currencies: array(picklist(Panda.OfframpCurrency)) }),
    status: ProviderStatus,
    holder: optional(object({ beneficiaryType: picklist(["business", "individual"]), name: string() })),
  }),
  object({
    provider: literal("bridge"),
    offramp: object({
      currencies: array(
        union([
          picklist(Bridge.FiatCurrency),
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
          picklist(Bridge.FiatCurrency),
          variant("currency", [
            object({ currency: literal("USDT"), network: literal("TRON") }),
            object({ currency: literal("USDC"), network: picklist([...Bridge.EVMNetwork, "SOLANA", "STELLAR"]) }),
          ]),
        ]),
      ),
    }),
    status: ProviderStatus,
    tosLink: optional(string()),
    kycLink: optional(string()),
    kycCurrencies: optional(
      object({ onramp: array(picklist(Bridge.FiatCurrency)), offramp: array(picklist(Bridge.FiatCurrency)) }),
    ),
    reviewCurrencies: optional(
      object({ onramp: array(picklist(Bridge.FiatCurrency)), offramp: array(picklist(Bridge.FiatCurrency)) }),
    ),
    futureRequirement: optional(object({ url: string(), date: string() })),
    replacedCurrencies: optional(
      object({ onramp: array(picklist(Bridge.FiatCurrency)), offramp: array(picklist(Bridge.FiatCurrency)) }),
    ),
  }),
]);
