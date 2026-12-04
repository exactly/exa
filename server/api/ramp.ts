import { captureException, getActiveSpan, getRootSpan, logger, setUser } from "@sentry/core";
import { getCountryCode } from "@vvo/tzdb";
import { and, desc, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { resolver, validator as vValidator } from "hono-openapi/valibot";
import {
  array,
  boolean,
  check,
  decimal,
  is,
  literal,
  maxLength,
  nonEmpty,
  object,
  optional,
  parse,
  picklist,
  pipe,
  safeParse,
  string,
  toLowerCase,
  transform,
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
import { credentials, transactions } from "../database/schema";
import { BusinessApplicationError } from "../utils/panda";
import { sendPayRoot } from "../utils/payTrace";
import {
  ADDRESS_TEMPLATE,
  getAllowedMantecaIds,
  idClassToBridge,
  identificationClasses,
  isMissingOrNull,
  MANTECA_TEMPLATE_EXTRA_FIELDS,
  MANTECA_TEMPLATE_WITH_ID_CLASS,
  PANDA_TEMPLATE,
  syncing,
} from "../utils/persona";
import publicClient from "../utils/publicClient";
import {
  evmNetworks,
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
  payCountry,
  payCurrencies,
  payDocument,
  syntheticStatuses,
  userStatuses,
} from "../utils/ramps/manteca";
import * as Panda from "../utils/ramps/panda";
import ServiceError from "../utils/ServiceError";
import validatorHook from "../utils/validatorHook";
import { checkDelay, inWindow, refunding } from "../workers/pay/job";

import type * as schema from "../database/schema";
import type { Auth } from "../middleware/auth";
import type createPanda from "../utils/panda";
import type createPersona from "../utils/persona";
import type createBridge from "../utils/ramps/bridge";
import type createManteca from "../utils/ramps/manteca";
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
  function getBasicAccount(credentialId: string) {
    return persona.getAccount(credentialId, "basic").catch((error: unknown) => {
      if (error instanceof ValiError && error.issues.every((issue: BaseIssue<unknown>) => isMissingOrNull(issue))) {
        return;
      }
      throw error;
    });
  }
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
        const kept = <T>(listed: undefined | { offramp: T[]; onramp: T[] }) => {
          if (!listed) return;
          const onramp = listed.onramp.filter((item) => typeof item !== "string" || !replaced.onramp.has(item));
          const offramp = listed.offramp.filter((item) => typeof item !== "string" || !replaced.offramp.has(item));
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
            if (query.direction === "pay") {
              try {
                const [quote, min] = await Promise.all([
                  manteca.getQuote(`USDC_${query.currency}`),
                  manteca.getMinimum(),
                ]);
                if (!quote) return c.json({ code: "no quote" }, 503);
                return c.json({ quote, depositInfo: [], min } satisfies InferOutput<typeof RampResponse>, 200);
              } catch (error) {
                if (error instanceof Error && error.message === "not supported currency") {
                  return c.json({ code: error.message }, 400);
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
              const depositInfo: InferOutput<typeof RampResponse>["depositInfo"] = manteca.getDepositDetails(
                query.currency,
                mantecaUser.exchange,
              );
              return c.json(
                {
                  quote: (await manteca.getQuote(`USDC_${query.currency}`)) satisfies QuoteResponse,
                  depositInfo,
                },
                200,
              );
            } catch (error) {
              captureException(error, { level: "error", contexts: { credential } });
              if (error instanceof Error && error.message === "not supported currency") {
                return c.json({ code: error.message }, 400);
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
                if (error instanceof Error && !(error instanceof ServiceError) && error.message === "not supported")
                  return c.json({ code: error.message }, 400);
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
            if (!found) return c.json({ code: "not started" }, 400);
            if (!(await found.approved())) return c.json({ code: "not approved" }, 400);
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
              await manteca.onboarding(account, credentialId, persona);
            } catch (error) {
              if (error instanceof Error && error.message === "manteca user inactive") {
                return c.json({ code: "not approved" }, 400);
              }
              if (!(error instanceof Error && error.message === "no document")) {
                captureException(error, { level: "error", contexts: { credential } });
              }
              if (error instanceof Error) {
                switch (error.message) {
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
                !(error instanceof Error && (error.message === "missing fields" || error.message === "no document"))
              ) {
                captureException(error, { level: "error", contexts: { credential } });
              }
              if (error instanceof ServiceError && error.status === 422) return c.json({ code: "not supported" }, 400);
              if (error instanceof Error) {
                switch (error.message) {
                  case "denylisted country":
                  case "email already exists":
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
Whether the authenticated user can pay where the device is, and the currencies the user can pay in. Send the IANA time zone of the device in the \`time-zone\` header. \`currencies\` lists the currencies of the countries where pay is live and where the user has a document that can pay, as the lock takes it. Pay is available when the country of that time zone is the country of one of them.
        `,
        tags: ["Pay"],
        security: [{ credentialAuth: [] }],
        validateResponse: true,
        responses: {
          200: {
            description: "Pay availability",
            content: { "application/json": { schema: resolver(PayAvailability, { errorMode: "ignore" }) } },
          },
          400: {
            description: "Bad request",
            content: {
              "application/json": {
                schema: resolver(object({ code: picklist(["no credential"]) }), { errorMode: "ignore" }),
              },
            },
          },
        },
      }),
      vValidator("header", PayHeaders, validatorHook()),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");
        const reads = Promise.allSettled([manteca.getPayCountries(), getBasicAccount(credentialId)]);
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true, salt: true },
        });
        if (!credential) return c.json({ code: "no credential" }, 400);
        setUser({ id: parse(Address, credential.account) });
        if (parse(Address, credential.salt) === business) {
          return c.json({ available: false, currencies: [] } satisfies InferOutput<typeof PayAvailability>, 200);
        }
        const [live, account] = await reads;
        if (live.status === "rejected") throw live.reason;
        if (account.status === "rejected") throw account.reason;
        const countries = live.value;
        const personaAccount = account.value;
        const documents = personaAccount?.attributes.fields.documents.value ?? [];
        const payable = currenciesOf(countries).filter((currency) => !!payDocument(documents, payCountry(currency)));
        const country = c.req.valid("header")?.["time-zone"];
        return c.json(
          {
            available: payable.some((currency) => payCountry(currency) === country),
            currencies: payable,
          } satisfies InferOutput<typeof PayAvailability>,
          200,
        );
      },
    )
    .post(
      "/pay",
      auth,
      describeRoute({
        summary: "Lock payment",
        description: `
Lock the payment to the merchant destination \`pay\` for the authenticated user, with a document of the user as sender. Send the IANA time zone of the device in the \`time-zone\` header. When pay isn't live in the country of that time zone, it returns \`400\` with \`not available\`. The sender is a national id, then a passport, of any country, but an Argentine document is a national id only in Argentina and a Brazilian one can't pay in Brazil. When pay isn't live in the country of the currency of the destination either, it returns \`400\` with \`not available\`. When that document doesn't fit the country of the currency of the destination, the sender is a document that fits both. Without such a document, it returns \`400\` with \`no document\`. When manteca blocks the sender, it returns \`400\` with \`no document\` too. When manteca rejects the sender for another reason, or locks with a sender that isn't that document, it returns \`400\` with \`payer rejected\`. Among documents of the same class, one issued in one of those countries goes first, then the newest.

Send the \`amount\` in the currency of the destination when the destination has none. Without it, such a destination returns \`206\` with the recipient, the currency of the destination as \`asset\` and the price of one USDC in it as \`price\`, when manteca quotes it. A destination in a country where manteca has payments disabled returns \`400\` with \`not supported currency\`.

The locked payment charges \`amount\` USDC for \`assetAmount\` in \`asset\`, the currency of the destination. Pay the lock with a user operation that withdraws at least \`amount\` USDC to \`receiver\` before \`expireAt\`, using \`nonceKey\` as the key of its nonce. The server executes the payment once the withdraw is onchain.

A lock whose \`amount\` is below the minimum order returns \`400\` with \`invalid order size\`, since its payment could never execute. When the minimum order is unavailable, it returns \`503\` with \`no quote\`.

A lock to the same recipient for the same \`assetAmount\` in \`asset\` as a payment of the account that is still pending returns \`409\` with \`payment pending\` and the \`userOpHash\` of that payment. A payment counts once the server records it as accepted for execution, after its user operation is mined and its withdraw checked, so a user operation still in the bundler or mined but not yet accepted does not count, and neither does a payment the server refused, or one whose record failed to save until a redelivery saves it. A payment is pending until its synthetic completes or is cancelled, its refund is executed or cancelled, or manteca rejects its execution and no overlapping delivery executes it. A later delivery never retries a rejected payment, and holds one whose rejection it can't read. Only the payments of the last ~20 minutes count. When the payments can't be read, it returns \`555\` with \`unexpected error\` instead of a lock.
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
                  object({ recipient: optional(string()), asset: payCurrencies, price: optional(string()) }),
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
                      "no credential",
                      "not supported",
                      "invalid amount",
                      "invalid order size",
                      "invalid pay",
                      "no document",
                      "no persona account",
                      "not available",
                      "not supported currency",
                      "payer rejected",
                    ]),
                    asset: optional(payCurrencies),
                  }),
                  { errorMode: "ignore" },
                ),
              },
            },
          },
          409: {
            description: "Payment pending",
            content: { "application/json": { schema: resolver(PayPending, { errorMode: "ignore" }) } },
          },
          503: {
            description: "Minimum order unavailable",
            content: {
              "application/json": {
                schema: resolver(object({ code: literal("no quote") }), { errorMode: "ignore" }),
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

        const country = c.req.valid("header")?.["time-zone"];
        if (!country) return c.json({ code: "not available" }, 400);
        const [personaAccount, countries] = await Promise.all([
          getBasicAccount(credentialId),
          manteca.getPayCountries(),
        ]);
        if (!personaAccount) return c.json({ code: "no persona account" }, 400);
        if (!countries.includes(country)) return c.json({ code: "not available" }, 400);
        const documents = personaAccount.attributes.fields.documents.value;
        const document = payDocument(documents, country);
        if (!document) return c.json({ code: "no document" }, 400);
        getActiveSpan()?.setAttributes({ "pay.input": payment.amount });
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
          let lock = await lockWith(sender);
          const asset = lock.paymentAsset;
          if (!is(payCurrencies, asset)) {
            return c.json({ code: "not supported currency" }, 400);
          }
          const currencyCountry = payCountry(asset);
          if (!countries.includes(currencyCountry)) return c.json({ code: "not available" }, 400);
          const sent = documents.filter(
            ({ value }) =>
              value.id_number.value === document.legalId &&
              value.id_issuing_country.value === document.legalIdNationality,
          );
          if (!payDocument(sent, country, currencyCountry)) {
            const both = payDocument(documents, country, currencyCountry);
            if (!both) return c.json({ code: "no document", asset }, 400);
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
          const [payments, min, receiver] = await Promise.all([
            database
              .select({ id: transactions.id, payload: transactions.payload })
              .from(transactions)
              .where(
                and(
                  eq(transactions.credentialId, credentialId),
                  sql`${transactions.payload}->>'type' = 'pay'`,
                  sql`(${transactions.payload}->'bodies'->0->>'createdAt')::timestamptz > ${new Date(Date.now() - (checkDelay + 300) * 1000).toISOString()}::timestamptz`, // cspell:ignore timestamptz
                  sql`NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${transactions.payload}->'bodies') AS body WHERE body->>'status' IN ('COMPLETED', 'CANCELLED') OR body->>'refund' IN ('EXECUTED', 'CANCELLED') OR (body ? 'rejected' AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${transactions.payload}->'bodies') AS executed WHERE executed ? 'synthetic' OR executed ? 'status')))`,
                ),
              )
              .orderBy(desc(sql`${transactions.payload}->'bodies'->0->>'createdAt'`)),
            manteca.getMinimum(),
            manteca.getSettlement(asset),
          ]);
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
            (error.message === "invalid amount" ||
              error.message === "invalid pay" ||
              error.message === "no document" ||
              error.message === "not supported currency" ||
              error.message === "payer rejected")
          ) {
            if (error.message === "no document") captureException(new Error("payer blocked"), { level: "warning" });
            return c.json({ code: error.message }, 400);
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
                schema: resolver(object({ code: picklist(["bad request", "no credential"]) }), {
                  errorMode: "ignore",
                }),
              },
            },
          },
          404: {
            description: "Payment not found or not executed",
            content: {
              "application/json": {
                schema: resolver(object({ code: picklist(["payment not executed", "payment not found"]) }), {
                  errorMode: "ignore",
                }),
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

        const operation = await findOperation(userOpHash);
        if (!operation || !isAddressEqual(operation.sender, account)) {
          return c.json({ code: "payment not found" }, 404);
        }
        const code = decodeNonceKey(BigInt(operation.nonce)); // eslint-disable-line @typescript-eslint/no-unnecessary-type-conversion -- viem keeps the rpc hex
        if (!code) return c.json({ code: "payment not found" }, 404);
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
            return c.json({ status: refundStatus[refund.status] } satisfies InferOutput<typeof Payment>, 200);
          }
          const job = await pay.getJob(userOpHash);
          if (!job && !synthetic) {
            return (await publicClient
              .getBlock({ blockNumber: operation.receipt.blockNumber })
              .then(({ timestamp }) => inWindow(Date.now(), Number(timestamp))))
              ? c.json({ code: "payment not executed" }, 404)
              : c.json({ status: "EXPIRED" } satisfies InferOutput<typeof Payment>, 200);
          }
          const automatic = await refunding(job, manteca);
          if (synthetic && automatic === "none") {
            return c.json({ id: synthetic.id, status: synthetic.status } satisfies InferOutput<typeof Payment>, 200);
          }
          return c.json(
            { status: automatic === "none" ? "EXPIRED" : "REFUNDING" } satisfies InferOutput<typeof Payment>,
            200,
          );
        }
        return c.json({ code: "payment not executed" }, 404);
      },
    )
    .post(
      "/external-account",
      auth,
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
            return c.json(await Panda.createExternalAccount(found.panda, redis, found, account, payload), 200);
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
    .get("/external-account", auth, vValidator("query", External, validatorHook({ legacy: false })), async (c) => {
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
        return c.json(await Panda.listExternalAccounts(found, redis, parse(Address, credential.account)), 200);
      }
      if (!credential.bridgeId) return c.json({ code: "not started" }, 400);

      const bridgeUser = await bridge.getCustomer(credential.bridgeId);
      if (!bridgeUser) return c.json({ code: "not started" }, 400);
      if (bridgeUser.status !== "active") return c.json({ code: "not approved" }, 400);

      return c.json(await bridge.listExternalAccounts(credential.bridgeId), 200);
    })
    .patch(
      "/external-account/:id",
      auth,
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
            await Panda.removeExternalAccount(found.panda, redis, found.customer, account, c.req.valid("param").id);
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
        transform((zone) => getCountryCode(zone)),
      ),
    ),
  }),
);

const PayAvailability = object({ available: boolean(), currencies: array(payCurrencies) });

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

const PayPending = object({ code: literal("payment pending"), userOpHash: Hash });

const Payment = union([
  object({ id: string(), status: picklist(syntheticStatuses) }),
  object({ status: picklist(["EXPIRED", "FAILED", "REFUNDING", "REFUNDED"]) }),
]);

const refundStatus = { PENDING: "REFUNDING", EXECUTED: "REFUNDED", CANCELLED: "EXPIRED" } as const;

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

const ProviderStatus = picklist(["ACTIVE", "CONTACT_SUPPORT", "NOT_AVAILABLE", "NOT_STARTED", "ONBOARDING"]);

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const ProviderInfo = variant("provider", [
  object({
    provider: literal("manteca"),
    onramp: object({
      currencies: array(picklist(currencies)),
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
