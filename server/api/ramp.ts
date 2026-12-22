import {
  captureException,
  getActiveSpan,
  getRootSpan,
  logger,
  setUser,
  spanToJSON,
  startInactiveSpan,
  startSpan,
} from "@sentry/core";
import { getCountryCode, rawTimeZones } from "@vvo/tzdb";
import { and, desc, eq, sql } from "drizzle-orm";
import { Hono, type Next } from "hono";
import { bodyLimit } from "hono/body-limit";
import { describeRoute, resolver } from "hono-openapi";
import { v5 } from "uuid";
import {
  array,
  boolean,
  check,
  decimal,
  getDotPath,
  is,
  literal,
  maxLength,
  minLength,
  never,
  nonEmpty,
  number,
  object,
  optional,
  parse,
  picklist,
  pipe,
  record,
  regex,
  safeParse,
  strictObject,
  string,
  toLowerCase,
  transform,
  tuple,
  union,
  url,
  uuid,
  ValiError,
  variant,
  type BaseIssue,
  type InferInput,
  type InferOutput,
  type PicklistOptions,
} from "valibot";
import { isAddressEqual, parseUnits } from "viem";
import { entryPoint06Abi, entryPoint06Address } from "viem/account-abstraction";

import chain from "@exactly/common/generated/chain";
import { BrebKey, CbuKey, compact, PixKey } from "@exactly/common/offramp";
import parsePay from "@exactly/common/pay";
import { business } from "@exactly/common/tenants";
import { Address, Hash, Hex } from "@exactly/common/validation";

import { canRetry } from "./kyc";
import { credentials, transactions } from "../database/schema";
import clientIP from "../utils/clientIP";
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
  encodeOfframpNonceKey,
  findOperation,
  isSender,
  licenseWins,
  offramp,
  offrampFiats,
  OfframpQuote,
  offramps,
  payCountry,
  payCurrencies,
  payDocument,
  payerDocuments,
  payStep,
  quoteExpiry,
  taxCountries,
  userStatuses,
  withLicenses,
  words,
} from "../utils/ramps/manteca";
import * as Panda from "../utils/ramps/panda";
import { session, signals } from "../utils/sardine";
import { tenant } from "../utils/segment";
import ServiceError from "../utils/ServiceError";
import prepareUserOp, { UserOp } from "../utils/userOp";
import vValidator from "../utils/validator";
import validatorHook from "../utils/validatorHook";
import { checkDelay, getPayment, PayCompleted, Payment } from "../workers/pay/job";

import type * as schema from "../database/schema";
import type { Auth } from "../middleware/auth";
import type createPanda from "../utils/panda";
import type createPersona from "../utils/persona";
import type createBridge from "../utils/ramps/bridge";
import type createManteca from "../utils/ramps/manteca";
import type createSardine from "../utils/sardine";
import type createSegment from "../utils/segment";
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
  segment,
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
  segment: ReturnType<typeof createSegment>;
}) {
  function getBasicAccount(credentialId: string) {
    return persona.getAccount(credentialId, "basic").catch((error: unknown): undefined => {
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
      describeRoute({
        summary: "Get ramp providers",
        description:
          "Get the onramp and offramp currencies and the onboarding status of the authenticated user in each provider. `include` limits the response to the given providers and directions, and names the directions `on` and `off`, also in `kycCurrencies` and `reviewCurrencies`. Without it, the response lists the bridge onramp and offramp and the manteca onramp, with their `onramp` and `offramp` names.",
        tags: ["Ramp"],
        security: [{ credentialAuth: [] }],
        responses: {
          200: {
            description: "Ramp providers",
            content: {
              "application/json": {
                schema: resolver(union([object({ manteca: ProviderInfo, bridge: ProviderInfo }), ProviderSides])),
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
          include: optional(union([RampSide, array(RampSide)])),
          redirectURL: optional(pipe(string(), url())),
        }),
        validatorHook(),
      ),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");

        const { countryCode, include, redirectURL } = c.req.valid("query");
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true, bridgeId: true, pandaId: true, salt: true },
        });
        if (!credential) return c.json({ code: "no credential" }, 400);
        const account = parse(Address, credential.account);
        setUser({ id: account });

        const accountType = parse(Address, credential.salt) === business ? "business" : "consumer";
        const mantecaInfo = () =>
          accountType === "business"
            ? { onramp: { currencies: [] }, offramp: { currencies: [] }, status: "NOT_AVAILABLE" as const }
            : manteca.getProvider(account, countryCode).catch((error: unknown) => {
                captureException(error, { level: "error", contexts: { credential, params: { countryCode } } });
                return { onramp: { currencies: [] }, offramp: { currencies: [] }, status: "NOT_AVAILABLE" as const };
              });
        const bridgeInfo = () =>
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
            });

        if (include === undefined) {
          const [mantecaProvider, bridgeProvider] = await Promise.all([mantecaInfo(), bridgeInfo()]);
          return c.json(
            {
              manteca: {
                provider: "manteca" as const,
                onramp: mantecaProvider.onramp,
                status: mantecaProvider.status,
              } satisfies InferInput<typeof ProviderInfo>,
              bridge: { provider: "bridge" as const, ...bridgeProvider } satisfies InferInput<typeof ProviderInfo>,
            },
            200,
          );
        }
        const sides = new Set(typeof include === "string" ? [include] : include);
        const mantecaOn = sides.has("manteca-on");
        const mantecaOff = sides.has("manteca-off");
        const bridgeOn = sides.has("bridge-on");
        const bridgeOff = sides.has("bridge-off");
        const pandaOn = sides.has("panda-on");
        const pandaOff = sides.has("panda-off");
        const lookup =
          credential.bridgeId && (credential.pandaId || accountType === "business") ? credential.bridgeId : undefined;
        const unknown = (error: unknown): undefined => {
          captureException(error, { level: "error", contexts: { credential } });
        };
        const [mantecaProvider, bridgeProvider, pandaProvider, onrampAccounts, offrampAccounts] = await Promise.all([
          mantecaOn || mantecaOff || pandaOn ? mantecaInfo() : undefined,
          bridgeOn || bridgeOff ? bridgeInfo() : undefined,
          pandaOn || pandaOff
            ? Panda.getProvider(panda, { ...credential, id: credentialId }).catch((error: unknown) => {
                captureException(error, { level: "error", contexts: { credential } });
                return { onramp: { currencies: [] }, offramp: { currencies: [] }, status: "NOT_AVAILABLE" as const };
              })
            : undefined,
          lookup && bridgeOn && pandaOn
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
          lookup && bridgeOff && pandaOff
            ? bridge
                .listExternalAccounts(lookup)
                .then((externalAccounts) => externalAccounts.map(({ currency }) => currency))
                .catch(unknown)
            : [],
        ]);

        const pandaSides = {
          onramp: pandaOn ? pandaProvider?.onramp.currencies : undefined,
          offramp: pandaOff ? pandaProvider?.offramp.currencies : undefined,
        };
        const covered = (ramp: "offramp" | "onramp") =>
          fiatCurrencies.filter(
            (currency) =>
              (bridgeProvider?.[ramp].currencies as readonly unknown[] | undefined)?.includes(currency) &&
              (pandaSides[ramp] as readonly string[] | undefined)?.includes(currency),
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
            pandaSides.onramp?.filter(
              (currency) => !(replacedCurrencies.onramp as readonly string[]).includes(currency),
            ),
          ),
          offramp: new Set<string>(
            pandaSides.offramp?.filter(
              (currency) => !(replacedCurrencies.offramp as readonly string[]).includes(currency),
            ),
          ),
        };
        const kept = <T>(listed: undefined | { offramp: T[]; onramp: T[] }) => {
          if (!listed) return;
          const on = listed.onramp.filter((item) => typeof item !== "string" || !replaced.onramp.has(item));
          const off = listed.offramp.filter((item) => typeof item !== "string" || !replaced.offramp.has(item));
          return { ...(bridgeOn && { on }), ...(bridgeOff && { off }) };
        };
        const kycCurrencies = kept(
          bridgeProvider && "kycCurrencies" in bridgeProvider ? bridgeProvider.kycCurrencies : undefined,
        );
        const reviewCurrencies = kept(
          bridgeProvider && "reviewCurrencies" in bridgeProvider ? bridgeProvider.reviewCurrencies : undefined,
        );
        const replacing =
          (bridgeOn && replacedCurrencies.onramp.length > 0) || (bridgeOff && replacedCurrencies.offramp.length > 0)
            ? {
                ...(bridgeOn && { on: replacedCurrencies.onramp }),
                ...(bridgeOff && { off: replacedCurrencies.offramp }),
              }
            : undefined;
        return c.json(
          {
            ...(mantecaProvider &&
              (mantecaOn || mantecaOff) && {
                manteca: {
                  provider: "manteca" as const,
                  ...(mantecaOn && { on: mantecaProvider.onramp }),
                  ...(mantecaOff && { off: mantecaProvider.offramp }),
                  status: mantecaProvider.status,
                },
              }),
            ...(bridgeProvider && {
              bridge: {
                provider: "bridge" as const,
                ...(bridgeOn && {
                  on: {
                    currencies: bridgeProvider.onramp.currencies.filter(
                      (item) => typeof item !== "string" || !replaced.onramp.has(item),
                    ),
                  },
                }),
                ...(bridgeOff && {
                  off: {
                    currencies: bridgeProvider.offramp.currencies.filter(
                      (item) => typeof item !== "string" || !replaced.offramp.has(item),
                    ),
                  },
                }),
                status: bridgeProvider.status,
                ...("tosLink" in bridgeProvider && bridgeProvider.tosLink && { tosLink: bridgeProvider.tosLink }),
                ...("kycLink" in bridgeProvider && bridgeProvider.kycLink && { kycLink: bridgeProvider.kycLink }),
                ...(kycCurrencies && { kycCurrencies }),
                ...(reviewCurrencies && { reviewCurrencies }),
                ...("futureRequirement" in bridgeProvider &&
                  bridgeProvider.futureRequirement && { futureRequirement: bridgeProvider.futureRequirement }),
                ...(replacing && { replacedCurrencies: replacing }),
              },
            }),
            ...(pandaProvider && {
              panda: {
                provider: "panda" as const,
                ...(pandaOn && {
                  on: {
                    currencies:
                      mantecaProvider &&
                      (mantecaProvider.status === "ACTIVE" ||
                        mantecaProvider.status === "NOT_STARTED" ||
                        mantecaProvider.status === "ONBOARDING") &&
                      (mantecaProvider.onramp.currencies as readonly string[]).includes("BRL")
                        ? pandaProvider.onramp.currencies.filter((currency) => currency !== "BRL")
                        : pandaProvider.onramp.currencies,
                  },
                }),
                ...(pandaOff && { off: pandaProvider.offramp }),
                status: pandaProvider.status,
                ...("holder" in pandaProvider && pandaProvider.holder && { holder: pandaProvider.holder }),
              },
            }),
          } satisfies InferInput<typeof ProviderSides>,
          200,
        );
      },
    )
    .get(
      "/quote",
      Object.assign(
        (c: Parameters<Auth>[0], next: Next) =>
          c.req.query("provider") === undefined ||
          (c.req.query("provider") === "manteca" && c.req.query("direction") === "pay")
            ? next().then(() => c.res)
            : auth(c, next),
        auth,
      ) satisfies Auth,
      describeRoute({
        summary: "Get ramp quote",
        description:
          "Get the quote and the deposit details of `currency` in `provider` for the authenticated user. A currency the provider doesn't support returns `400` with `unsupported currency`. The `pay` quote is the same for every user, has no deposit details and needs no authentication. Without parameters, it returns the `pay` `buy` and `sell` prices and the minimum of every currency where pay is live, leaving out the ones without a quote, and an empty object when pay is live nowhere. When a quote failed, shared caches keep the answer for at most 10 seconds. It is at most 1 minute old, and shared caches keep it only for what is left of that minute. `min` is the smallest `amount`, in USDC, that the pay or offramp accepts, and on the `manteca` onramp the smallest deposit manteca converts: a deposit below it stays unconverted. With `direction` `on` or `off`, `quote` has `buy` and `sell`; with any other `direction` or none, it has `buyRate` and `sellRate`.",
        tags: ["Ramp"],
        security: [{ credentialAuth: [] }, {}],
        responses: {
          200: {
            description: "Quote and deposit details, or the `pay` prices by currency without parameters",
            content: {
              "application/json": { schema: resolver(union([RampResponse, OfframpQuoteResponse, PayQuotes])) },
            },
          },
          400: {
            description: "Quote not available",
            content: {
              "application/json": {
                schema: resolver(
                  object({
                    code: picklist([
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
        quoteQuery(["onramp", "on"], ["offramp", "off"]),
        validatorHook(),
        quoteQuery(["on"], ["off"], true),
      ),
      async (c) => {
        const query = c.req.valid("query");
        if (query.provider === undefined || query.direction === "pay") {
          const currency = query.provider === undefined ? undefined : query.currency;
          if (
            currency !== undefined &&
            (!Intl.supportedValuesOf("currency").includes(currency) ||
              !rawTimeZones.some(({ countryCode }) => countryCode === payCountry(currency)))
          ) {
            return c.json({ code: "unsupported currency" }, 400);
          }
          const settle = (list: readonly string[]) =>
            Promise.allSettled(list.map(async (code) => [code, await manteca.getQuote(`USDC_${code}`)] as const));
          const [results, min] = await Promise.all([
            currency === undefined ? manteca.getPayCountries().then(currenciesOf).then(settle) : settle([currency]),
            manteca.getMinimum(),
          ]);
          const unsupported = (result: PromiseSettledResult<unknown>) =>
            result.status === "rejected" &&
            result.reason instanceof Error &&
            result.reason.message === "not supported currency";
          if (currency !== undefined && results.every((result) => unsupported(result))) {
            return c.json({ code: "unsupported currency" }, 400);
          }
          const quotes = results.flatMap((result) => {
            if (result.status === "rejected") return [];
            const [code, quote] = result.value;
            return quote ? [[code, quote] as const] : [];
          });
          if (results.length > 0 && quotes.length === 0) {
            const failure = results.find(
              (result): result is PromiseRejectedResult => result.status === "rejected" && !unsupported(result),
            );
            if (failure) throw failure.reason;
            return c.json({ code: "no quote" }, 503);
          }
          const expiry = Math.min(
            Date.now() + 60_000,
            ...quotes.map(([, quote]) => quoteExpiry(quote)),
            ...(results.some((result) => (result.status === "fulfilled" ? !result.value[1] : !unsupported(result)))
              ? [Date.now() + 10_000]
              : []),
          );
          c.header(
            "Cache-Control",
            `public, max-age=${Math.max(0, Math.ceil((expiry - Date.now()) / 1000))}, must-revalidate`,
          );
          if (currency !== undefined) {
            return c.json(
              { quote: rates(quotes[0]?.[1]), depositInfo: [], min } satisfies InferOutput<typeof RampResponse>,
              200,
            );
          }
          return c.json(
            Object.fromEntries(quotes.map(([code, { buy, sell }]) => [code, { buy, sell, min }])) satisfies InferOutput<
              typeof PayQuotes
            >,
            200,
          );
        }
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
            if (query.direction !== undefined && query.direction !== "onramp" && query.direction !== "on") {
              try {
                const [quote, min] = await Promise.all([
                  manteca.getQuote(`USDC_${query.currency}`),
                  manteca.getMinimum(),
                ]);
                if (!quote) return c.json({ code: "no quote" }, 503);
                return c.json(
                  {
                    quote: query.direction === "off" ? quote : rates(quote),
                    depositInfo: [],
                    min,
                  } satisfies InferOutput<typeof OfframpQuoteResponse>,
                  200,
                );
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
              const depositInfo: InferOutput<typeof RampResponse>["depositInfo"] = manteca.getDepositDetails(
                query.currency,
                mantecaUser.exchange,
              );
              const [quote, min] = await Promise.all([
                manteca.getQuote(`USDC_${query.currency}`).catch(() => undefined),
                manteca.getMinimum(),
              ]);
              return c.json(
                { quote: query.direction === "on" ? quote : rates(quote satisfies QuoteResponse), depositInfo, min },
                200,
              );
            } catch (error) {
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
            const price = (await bridge.getQuote("USD", query.currency)) satisfies QuoteResponse;
            const quote = query.direction === "on" || query.direction === "off" ? price : rates(price);

            if (query.direction === "offramp" || query.direction === "off") {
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
              if (query.direction === "offramp" || query.direction === "off") {
                const depositInfo = await Panda.getOfframpDepositDetails(
                  found.panda,
                  found.customer,
                  account,
                  query.externalAccountId,
                  query.currency,
                );
                const quote = await Panda.getQuote(found.panda, "offramp", query.currency, depositInfo[0]?.rail);
                if (!quote) return c.json({ code: "no quote" }, 503);
                return c.json(
                  { quote: query.direction === "off" ? quote : rates(quote), depositInfo } satisfies InferOutput<
                    typeof RampResponse
                  >,
                  200,
                );
              }
              const [quote, depositInfo] = await Promise.all([
                Panda.getQuote(found.panda, "onramp", query.currency),
                Panda.getDepositDetails(found.panda, found.customer, account, query.currency),
              ]);
              return c.json(
                { quote: query.direction === "on" ? quote : rates(quote), depositInfo } satisfies InferOutput<
                  typeof RampResponse
                >,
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

Returns \`pending\` while a verification is in review. When the provider needs more information, returns \`400\` with the persona inquiry to complete in \`inquiryId\` and \`sessionToken\`.
        `,
        tags: ["Ramp"],
        security: [{ credentialAuth: [] }],
        responses: {
          200: {
            description: "Onboarding started",
            content: { "application/json": { schema: resolver(object({ code: picklist(["ok", "pending"]) })) } },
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
          columns: { account: true, bridgeId: true, salt: true, source: true },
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
              const customer = await bridge.onboarding(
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
              if (customer) {
                segment.track({
                  userId: account,
                  event: "RampAccountUpdated",
                  messageId: v5(`https://exact.ly/bridge-customer/${customer.id}/created`, v5.URL),
                  properties: {
                    provider: "bridge",
                    source: credential.source,
                    status: customer.status,
                    tenant: tenant(credential.salt),
                  },
                });
              }
            } catch (error) {
              if (
                error instanceof Error &&
                !(error instanceof ServiceError) &&
                (error.message === "bad kyb" ||
                  error.message === "bad request" ||
                  error.message === "not started" ||
                  error.message === "processing")
              ) {
                return c.json({ code: error.message }, 400);
              }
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
        const country = c.req.valid("header")?.["time-zone"];
        const exit =
          !credential.pandaId && !credential.otherPandaId
            ? "kyc"
            : parse(Address, credential.salt) === business
              ? "business"
              : undefined;
        if (exit) {
          getActiveSpan()?.setAttributes({ "pay.available": false, "pay.country": country, "pay.exit": exit });
          return c.json(availability([], []), 200);
        }
        const [live, account] = await Promise.allSettled([manteca.getPayCountries(), getBasicAccount(credentialId)]);
        if (live.status === "rejected") throw live.reason;
        if (account.status === "rejected") throw account.reason;
        const result = availability(
          live.value,
          await payDocuments(persona, live.value, account.value),
          account.value,
          country,
        );
        getActiveSpan()?.setAttributes({
          "pay.available": result.available,
          "pay.country": country,
          "pay.currencies": result.currencies.join(","),
          "pay.step": result.step,
        });
        return c.json(result, 200);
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
      "/to",
      auth,
      describeRoute({
        summary: "Get offramp recipient",
        description:
          "Get the holder of `key`, the account an offramp to `currency` pays out to: a CBU, CVU or alias for ARS, a pix key for BRL or a bre-b key for COP, as `POST /ramp/off` takes them. The response has the holder's `name` and masked `legalId` as manteca resolves them, the same `recipient` an offramp to an account held by someone else sends. It answers for any holder, not only the user. A user without an approved kyc returns `400` with `no kyc`. Only users with an active manteca account in the country of `currency` can look up a key. A key manteca can't pay out in `currency`, or one it returns without a holder name or tax id, returns `400` with `invalid key`.",
        tags: ["Ramp"],
        security: [{ credentialAuth: [] }],
        responses: {
          200: {
            description: "Recipient",
            content: { "application/json": { schema: resolver(object({ name: string(), legalId: string() })) } },
          },
          400: {
            description: "Bad request",
            content: {
              "application/json": {
                schema: resolver(
                  object({
                    code: picklist([
                      "bad request",
                      "invalid key",
                      "no credential",
                      "no kyc",
                      "not active",
                      "not supported",
                    ]),
                  }),
                ),
              },
            },
          },
        },
      }),
      vValidator(
        "query",
        variant("currency", [
          object({ currency: literal("ARS"), key: CbuKey }),
          object({ currency: literal("BRL"), key: PixKey }),
          object({ currency: literal("COP"), key: BrebKey }),
        ]),
        validatorHook(),
      ),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");
        const { currency, key } = c.req.valid("query");
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true, otherPandaId: true, pandaId: true, salt: true },
        });
        if (!credential) return c.json({ code: "no credential" }, 400);
        const account = parse(Address, credential.account);
        setUser({ id: account });
        if (!credential.pandaId && !credential.otherPandaId) return c.json({ code: "no kyc" }, 400);
        if (parse(Address, credential.salt) === business) return c.json({ code: "not supported" }, 400);
        const user = await manteca.getUser(account);
        if (user?.status !== "ACTIVE") return c.json({ code: "not active" }, 400);
        if (user.exchange !== offramps[currency].exchange) return c.json({ code: "not supported" }, 400);
        const destination = await manteca.getDestination(payoutKey(currency, key), offramps[currency].exchange);
        if (destination?.asset !== currency || !destination.recipientName || !destination.recipientLegalId) {
          return c.json({ code: "invalid key" }, 400);
        }
        return c.json({ name: destination.recipientName, legalId: destination.recipientLegalId }, 200);
      },
    )
    .post(
      "/off",
      auth,
      describeRoute({
        summary: "Start offramp",
        description: `
Start an offramp of \`amount\` USDC to \`currency\`, paid out to \`to\`, an account of the authenticated user: a CBU, CVU or alias for ARS, a pix key for BRL (cpf, phone with \`+55\`, email or random key), or a bre-b key for COP (\`@\` alias, id number, phone with \`+57\` or email). A phone key needs its country code: without it, it reads as an id number. Only users with an active manteca account in the country of \`currency\` (Argentina for ARS, Brazil for BRL, Colombia for COP) can offramp, and only to an account whose holder matches the user's tax id and name. An ARS offramp may pay out to an account held by someone else, as a transfer from the user to its holder, by sending as \`recipient\` the holder's \`name\` and masked \`legalId\` exactly as manteca resolves them for \`to\`, once the user confirmed them. Otherwise an account held by someone else, or whose holder has no name or tax id, returns \`400\` with \`not owner\`, and so does any BRL or COP account held by someone else, even with a \`recipient\`, while manteca doesn't enable those payouts.

The response locks the \`price\` in \`currency\` per USDC until \`expireAt\`. Pay the offramp with a user operation that withdraws exactly \`amount\` USDC to \`receiver\`, using \`nonceKey\` as the key of its nonce. The withdraw needs no proposal, and the server starts the payout once it is onchain, at the locked \`price\` when it reaches manteca before \`expireAt\` and the withdraw is at most \`amount\`, otherwise at the market price: the time the server reaches manteca counts, not the block of the withdraw. When manteca refuses the payout after the withdraw, because the holder of \`to\` changed, the destination or the amount isn't valid, or the payout is held for compliance, the offramp ends canceled and the USDC goes back to the user from the company; the user is told to contact support only when that refund can't go out. An amount below the minimum order returns \`400\` with \`invalid order size\`, and when the minimum order is unavailable it returns \`503\` with \`no quote\`. With \`userOp\` set to \`true\` in the body, the response carries the plan that pays it in \`operations\`, as \`POST /ramp/pay\` does: each entry names its \`chainId\`, \`receiver\` and \`amount\`, with its user operation in \`userOp\`, sponsored and ready to sign with an empty \`signature\`. Without \`operations\`, the server couldn't prepare them, its failure is reported, and the client retries or prepares the operation itself.

\`id\` identifies the attempt and is case-insensitive: a retry with the same \`id\` returns the same offramp, whatever \`amount\` and \`to\` it sends, with a new \`price\` and \`expireAt\` once the last ones expired, until a user operation with its \`nonceKey\` is onchain. After that, it returns \`409\` with \`offramp pending\`, or \`409\` with \`offramp expired\` when every such operation reverted: start a new attempt with a new \`id\`. A retry with the \`id\` of an offramp started before this flow also returns \`409\` with \`offramp expired\`. Offramps don't wait for each other: a user can start a new one while another pays out.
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
            description: "Offramp pending or expired",
            content: {
              "application/json": {
                schema: resolver(object({ code: picklist(["offramp expired", "offramp pending"]) }), {
                  errorMode: "ignore",
                }),
              },
            },
          },
          503: {
            description: "Minimum order unavailable",
            content: {
              "application/json": { schema: resolver(object({ code: literal("no quote") }), { errorMode: "ignore" }) },
            },
          },
        },
      }),
      bodyLimit({
        maxSize: 1024,
        onError: (c) => c.json({ code: "bad offramp" }, 400),
      }),
      vValidator(
        "json",
        variant("currency", [
          object({
            ...OfframpRequest,
            currency: literal("ARS"),
            destination: CbuKey,
            to: optional(never()),
          }),
          object({
            ...OfframpRequest,
            currency: literal("ARS"),
            to: CbuKey,
            destination: optional(never()),
          }),
          object({ ...OfframpRequest, currency: literal("BRL"), destination: PixKey, to: optional(never()) }),
          object({ ...OfframpRequest, currency: literal("BRL"), to: PixKey, destination: optional(never()) }),
          object({ ...OfframpRequest, currency: literal("COP"), destination: BrebKey, to: optional(never()) }),
          object({ ...OfframpRequest, currency: literal("COP"), to: BrebKey, destination: optional(never()) }),
        ]),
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
        variant("currency", [
          object({ ...OfframpRequest, currency: literal("ARS"), to: CbuKey }),
          object({ ...OfframpRequest, currency: literal("BRL"), to: PixKey }),
          object({ ...OfframpRequest, currency: literal("COP"), to: BrebKey }),
        ]),
      ),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");
        const request = c.req.valid("json");
        const span = getActiveSpan();
        const root = span && getRootSpan(span);
        const key = request.to ?? request.destination;
        const payee = payoutKey(request.currency, key);
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true, salt: true },
        });
        if (!credential) {
          root?.setAttribute("offramp.code", "no credential");
          return c.json({ code: "no credential" }, 400);
        }
        const account = parse(Address, credential.account);
        setUser({ id: account });
        if (parse(Address, credential.salt) === business) {
          root?.setAttribute("offramp.code", "not supported");
          return c.json({ code: "not supported" }, 400);
        }

        const externalId = `${offramp}${v5(`${account}/${request.id}`, v5.URL)}`;
        root?.setAttribute("ramp.id", externalId);
        using eligibility = overlap([
          manteca.getUser(account),
          database.query.transactions.findFirst({
            where: and(eq(transactions.id, externalId), eq(transactions.credentialId, credentialId)),
            columns: { hashes: true, payload: true },
          }),
        ]);
        using attempt = overlap([
          manteca.getMinimum(),
          manteca.getDestination(payee, offramps[request.currency].exchange),
          persona.getAccount(credentialId, "manteca").catch((error: unknown) => {
            if (!(error instanceof ValiError)) throw error;
            if (error.issues.every((issue: BaseIssue<unknown>) => isMissingOrNull(issue))) return;
            throw new Error("unexpected persona account", {
              cause: error.issues.map((issue: BaseIssue<unknown>) => ({ type: issue.type, path: getDotPath(issue) })),
            });
          }),
        ]);
        using settlement = overlap([
          manteca.getSettlement(request.currency, chain.id, offramps[request.currency].group),
        ]);
        const [userRead, rowRead] = await eligibility.settled;
        const user = unwrap(userRead);
        if (user?.status !== "ACTIVE") {
          root?.setAttribute("offramp.code", "not active");
          return c.json({ code: "not active" }, 400);
        }
        if (user.exchange !== offramps[request.currency].exchange) {
          root?.setAttribute("offramp.code", "not supported");
          return c.json({ code: "not supported" }, 400);
        }
        const row = unwrap(rowRead);
        if (row) {
          const quoted = safeParse(OfframpQuote, row.payload);
          if (!quoted.success) {
            root?.setAttribute("offramp.code", "offramp expired");
            return c.json({ code: "offramp expired" }, 409);
          }
          if (row.hashes.length > 0) {
            root?.setAttribute("offramp.code", "offramp pending");
            return c.json({ code: "offramp pending" }, 409);
          }
          const nonce = BigInt(encodeOfframpNonceKey(externalId));
          const sequence = await publicClient.readContract({
            address: entryPoint06Address,
            abi: entryPoint06Abi,
            functionName: "getNonce",
            args: [account, nonce],
          });
          if (sequence !== nonce << 64n) {
            const operations = await publicClient
              .getContractEvents({
                address: entryPoint06Address,
                abi: entryPoint06Abi,
                eventName: "UserOperationEvent",
                args: { sender: account },
                fromBlock: 0n,
              })
              .then((events) => events.filter(({ args }) => args.nonce !== undefined && args.nonce >> 64n === nonce));
            const reverted = operations.length > 0 && operations.every(({ args: { success } }) => !success);
            root?.setAttribute("offramp.code", reverted ? "offramp expired" : "offramp pending");
            return c.json({ code: reverted ? "offramp expired" : "offramp pending" }, 409);
          }
          if (Date.parse(quoted.output.priceExpireAt) > Date.now()) {
            return await respond(quoted.output);
          }
          const lock = await manteca.createPriceLock(user.numberId, quoted.output.currency);
          const relocked = {
            ...quoted.output,
            price: lock.price,
            priceCode: lock.code,
            priceExpireAt: lock.expireAt,
          } satisfies InferOutput<typeof OfframpQuote>;
          const [updated] = await database
            .update(transactions)
            .set({
              payload: sql`${transactions.payload} || ${JSON.stringify({ price: lock.price, priceCode: lock.code, priceExpireAt: lock.expireAt })}::jsonb`,
            })
            .where(
              and(
                eq(transactions.id, externalId),
                sql`cardinality(${transactions.hashes}) = 0`,
                sql`${transactions.payload}->>'priceCode' = ${quoted.output.priceCode}`,
              ),
            )
            .returning({ id: transactions.id });
          const current = updated
            ? relocked
            : await database.query.transactions
                .findFirst({
                  where: and(eq(transactions.id, externalId), sql`cardinality(${transactions.hashes}) = 0`),
                  columns: { payload: true },
                })
                .then((found) => {
                  const stored = safeParse(OfframpQuote, found?.payload);
                  return stored.success ? stored.output : undefined;
                });
          if (!current) {
            root?.setAttribute("offramp.code", "offramp pending");
            return c.json({ code: "offramp pending" }, 409);
          }
          return await respond(current);
        }
        const [minRead, destinationRead, personaRead] = await attempt.settled;
        const min = unwrap(minRead);
        const destination = unwrap(destinationRead);
        const personaAccount = unwrap(personaRead);
        if (!min) {
          root?.setAttribute("offramp.code", "no quote");
          return c.json({ code: "no quote" }, 503);
        }
        if (parseUnits(request.amount, 8) < parseUnits(min, 8)) {
          root?.setAttribute("offramp.code", "invalid order size");
          return c.json({ code: "invalid order size" }, 400);
        }
        if (destination?.asset !== request.currency) {
          root?.setAttribute("offramp.code", "invalid destination");
          return c.json({ code: "invalid destination" }, 400);
        }
        if (!personaAccount) {
          root?.setAttribute("offramp.code", "no persona account");
          return c.json({ code: "no persona account" }, 400);
        }
        const holder = /^(\d+)\*+(\d+)$/.exec(destination.recipientLegalId ?? "");
        const tin = personaAccount.attributes.fields.tin.value.replaceAll(/\D/g, "");
        const recipient = new Set(words(destination.recipientName ?? ""));
        const { first, last } = personaAccount.attributes.fields.name.value;
        const reason =
          !holder?.[1] ||
          !holder[2] ||
          (holder.input.length !== tin.length &&
            (request.currency === "COP" || holder.input.length !== tin.length + 1)) ||
          (request.currency === "COP" && (holder[1].length < 2 || holder[2].length < 2)) ||
          !tin.startsWith(holder[1]) ||
          !tin.endsWith(holder[2])
            ? "tin"
            : !named(last.value, recipient) || !named(first.value, recipient)
              ? "name"
              : undefined;
        if (
          reason &&
          (request.currency !== "ARS" ||
            !request.recipient ||
            request.recipient.name !== destination.recipientName ||
            request.recipient.legalId !== destination.recipientLegalId)
        ) {
          captureException(new Error("offramp destination not owned"), {
            level: "warning",
            tags: { reason },
            contexts: { offramp: { accountType: destination.accountType, reason } },
          });
          root?.setAttribute("offramp.code", "not owner");
          return c.json({ code: "not owner" }, 400);
        }
        if (reason) logger.info("offramp third party", { "ramp.id": externalId, reason });
        const lock = await manteca.createPriceLock(user.numberId, request.currency);
        const quote = {
          type: "offramp",
          currency: request.currency,
          usdc: request.amount,
          to: payee,
          holder: { name: destination.recipientName, legalId: destination.recipientLegalId },
          price: lock.price,
          priceCode: lock.code,
          priceExpireAt: lock.expireAt,
          ...(request.currency === "BRL" && { tin }),
          ...(reason && { sender: { legalId: tin, name: first.value, surname: last.value } }),
        } satisfies InferOutput<typeof OfframpQuote>;
        const [stored] = await database
          .insert(transactions)
          .values({ id: externalId, credentialId, hashes: [], payload: quote })
          .onConflictDoNothing()
          .returning({ id: transactions.id });
        if (!stored) {
          const raced = await database.query.transactions.findFirst({
            where: and(eq(transactions.id, externalId), eq(transactions.credentialId, credentialId)),
            columns: { payload: true },
          });
          if (!raced) throw new Error("offramp quote not stored");
          return await respond(parse(OfframpQuote, raced.payload));
        }
        return await respond(quote);

        async function respond(quoted: InferOutput<typeof OfframpQuote>) {
          const [receiverRead] = await settlement.settled;
          const receiver = quoted.sender ? await manteca.getSettlement(quoted.currency) : unwrap(receiverRead);
          const nonceKey = encodeOfframpNonceKey(externalId);
          const userOp = request.userOp
            ? await startSpan(
                { name: "offramp userOp", op: "offramp.userOp", attributes: { "ramp.id": externalId } },
                () =>
                  prepareUserOp(
                    credentialId,
                    account,
                    Promise.resolve(receiver),
                  )({ amount: quoted.usdc, nonceKey, receiver }),
              ).catch((error: unknown): undefined => {
                const known = error instanceof Error && MISSES.has(error.message) ? error.message : undefined;
                captureException(error, {
                  level: known ? "warning" : "error",
                  fingerprint: known ? [known] : undefined,
                  contexts: { offramp: { id: externalId } },
                });
              })
            : undefined;
          logger.info("offramp start", {
            "ramp.id": externalId,
            amount: quoted.usdc,
            price: quoted.price,
            expireAt: quoted.priceExpireAt,
          });
          return c.json(
            {
              receiver,
              nonceKey,
              amount: quoted.usdc,
              currency: quoted.currency,
              price: quoted.price,
              expireAt: quoted.priceExpireAt,
              ...(userOp && { operations: [{ chainId: chain.id, receiver, amount: quoted.usdc, userOp }] }),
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
Lock the payment to the merchant destination \`pay\` for the authenticated user, with a document of the user as sender. Send the IANA time zone of the device in the \`time-zone\` header. When pay isn't live in the country of that time zone, it returns \`400\` with \`not available\`. Older builds send no time zone: without the header, the device is taken to be in Argentina, as before. The sender is a national id of any country, then the CPF of a Brazilian driver license, then the CUIT or CUIL of the user's Argentine national id or driver license, added as tax id, then a passport of any country, but outside Argentina a passport goes before a tax id, and an Argentine document pays in Argentina only as a national id or a tax id, and a Brazilian one can't pay in Brazil. The license is read only when its CPF would go before every other document, and a failed read leaves it out, unless no other document fits, where the request fails. The order follows the country of the time zone, and among documents of the class that goes first, one that also fits every country where pay is live goes first. When pay isn't live in the country of the currency of the destination either, it returns \`400\` with \`not available\` and that currency in \`asset\`. When that document doesn't fit the country of the currency of the destination, the sender is a document that fits both. A destination that states its currency is checked before the lock, where a Brazilian document, which manteca rejects in Brazil, returns \`400\` with \`payer rejected\` and that currency in \`asset\`. Without such a document, it returns \`400\` with \`no document\`, or with \`no persona account\` for a user that isn't verified, and the country of the time zone in \`country\`. When manteca rejects or blocks the sender, or locks with a sender that isn't that document, it returns \`400\` with \`payer rejected\`. Among documents of the same class, one issued in one of those countries goes first, then the newest.

Send the \`amount\` in the currency of the destination when the destination has none. Without it, such a destination returns \`206\` with the recipient, the currency of the destination as \`asset\` and the price of one USDC in it as \`price\`, when manteca quotes it. A destination in a country where manteca has payments disabled, or in a currency manteca hasn't enabled for exa, returns \`400\` with \`unsupported currency\`. A destination whose amount the merchant hasn't entered yet returns \`400\` with \`missing amount\` until it does, and an expired one \`400\` with \`expired pay\`. A merchant manteca blocks returns \`400\` with \`merchant blocked\`, and an amount above manteca's maximum \`400\` with \`amount too high\`. When manteca can't decode destinations for a while, it returns \`503\` with \`pay unavailable\`, so the app can try again.

The locked payment charges \`amount\` USDC for \`assetAmount\` in \`asset\`, the currency of the destination. Pay the lock with a user operation that sends at least \`amount\` USDC to \`receiver\` before \`expireAt\`, using \`nonceKey\` as the key of its nonce, by withdrawing it, by borrowing it at a fixed rate in installments, or both. The server executes the payment once the user operation is onchain. With \`userOp\` set to \`true\` in the body, the lock carries the plan that pays it in \`operations\`: each entry names its \`chainId\`, \`receiver\` and \`amount\`, with its user operation in \`userOp\`, sponsored and ready to sign with an empty \`signature\`: sign each hash, set the signature and send it on its chain before its sponsorship expires. Today the plan has one entry, the whole payment on the home network, withdrawn. Without \`operations\`, the server couldn't prepare them, its failure is reported, and the client locks again or prepares the operation itself.

A lock whose \`amount\` is below the minimum order returns \`400\` with \`invalid order size\`, since its payment could never execute. When the minimum order is unavailable, it returns \`503\` with \`no quote\`.

A lock to the same recipient for the same \`assetAmount\` in \`asset\` as a payment of the account that is still pending returns \`409\` with \`payment pending\` and the \`userOpHash\` of that payment. A payment counts once the server records it as accepted for execution, after its user operation is mined and the USDC it sends checked, so a user operation still in the bundler or mined but not yet accepted does not count, and neither does a payment the server refused, or one whose record failed to save until a redelivery saves it. A payment is pending until its synthetic completes or is cancelled, its refund is executed or cancelled, or manteca rejects its execution or a delivery finds its lock expired without a synthetic, and no overlapping delivery executes it. A later delivery never retries a rejected payment, and holds one whose rejection it can't read. A payment that manteca rejects because the company is over its debt limit stays pending until its refund is executed or cancelled, even after a delivery finds its lock expired, so the user does not pay again into the same block. With nothing to refund, like a payment outside the ARS settlement whose lock is unknown or expired, it stays pending for the ~20 minutes that payments count, while its status already answers \`EXPIRED\`. Only the payments of the last ~20 minutes count. When the payments can't be read, it returns \`555\` with \`unexpected error\` instead of a lock.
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
          userOp: optional(boolean()),
        }),
        validatorHook({ code: "bad pay" }),
      ),
      vValidator("header", PayHeaders, validatorHook({ code: "bad pay" })),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");
        const payment = c.req.valid("json");
        const country = c.req.valid("header")?.["time-zone"] ?? "AR";
        const qr = parsePay(payment.pay);
        const activeSpan = getActiveSpan();
        if (activeSpan) {
          activeSpan.setAttributes({
            "pay.country": country,
            "pay.input": payment.amount,
            "pay.qr.length": payment.pay.length,
            "pay.qr.valid": !!qr,
            "pay.qr.open": qr?.open,
            "pay.qr.currency": qr?.currency,
            "pay.qr.currencyCode": qr?.currencyCode,
          });
        }
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true, salt: true },
        });
        if (!credential) {
          activeSpan?.setAttributes({ "pay.exit": "no credential" });
          return c.json({ code: "no credential" }, 400);
        }
        setUser({ id: parse(Address, credential.account) });
        if (parse(Address, credential.salt) === business) {
          activeSpan?.setAttributes({ "pay.exit": "not supported" });
          return c.json({ code: "not supported" }, 400);
        }

        if (!country) {
          activeSpan?.setAttributes({ "pay.exit": "not available" });
          return c.json({ code: "not available" }, 400);
        }
        const [account, countries] = await Promise.allSettled([
          getBasicAccount(credentialId),
          manteca.getPayCountries(),
        ]);
        if (countries.status === "rejected") throw countries.reason;
        if (!countries.value.includes(country)) {
          activeSpan?.setAttributes({ "pay.exit": "not available" });
          return c.json({ code: "not available" }, 400);
        }
        if (account.status === "rejected") throw account.reason;
        const personaAccount = account.value;
        if (!personaAccount) {
          activeSpan?.setAttributes({ "pay.exit": "no persona account" });
          return c.json({ code: "no persona account", country }, 400);
        }
        const verified = payerDocuments(personaAccount);
        const [licenses] = await Promise.allSettled([
          withLicenses(persona, verified, ...countries.value.map((live) => [country, live])),
        ]);
        const documents = licenses.status === "fulfilled" ? licenses.value : verified;
        const document = payDocument(documents, country, countries.value);
        if (!document) {
          if (licenses.status === "rejected") throw licenses.reason;
          activeSpan?.setAttributes({ "pay.exit": "no document" });
          return c.json({ code: "no document", country }, 400);
        }
        const declared = qr?.currency && countries.value.includes(payCountry(qr.currency)) ? qr.currency : undefined;
        if (declared && !payDocument(documents, [country, payCountry(declared)])) {
          if (licenses.status === "rejected") {
            if (licenseWins(verified, [country, payCountry(declared)])) {
              throw new Error("license read failed", { cause: licenses.reason });
            }
            captureException(licenses.reason, { level: "warning" });
          }
          if (payCountry(declared) === "BR") {
            activeSpan?.setAttributes({ "pay.exit": "payer rejected" });
            return c.json({ code: "payer rejected", asset: declared }, 400);
          }
          activeSpan?.setAttributes({ "pay.exit": "no document" });
          return c.json({ code: "no document", asset: declared, country }, 400);
        }
        if (licenses.status === "rejected") captureException(licenses.reason, { level: "warning" });
        const buildUserOp = payment.userOp
          ? prepareUserOp(
              credentialId,
              parse(Address, credential.account),
              manteca.getSettlements().then((settlements) => {
                const [settlement] = Object.values(settlements).flat();
                if (!settlement) throw new Error("missing settlement");
                return settlement;
              }),
            )
          : undefined;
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
            getActiveSpan()?.setAttributes({ "pay.exit": "unsupported currency" });
            return c.json({ code: "unsupported currency" }, 400);
          }
          const currencyCountry = payCountry(asset);
          if (!countries.value.includes(currencyCountry)) {
            getActiveSpan()?.setAttributes({ "pay.exit": "not available" });
            return c.json({ code: "not available", asset }, 400);
          }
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
              getActiveSpan()?.setAttributes({ "pay.exit": "no document" });
              return c.json({ code: "no document", asset, country }, 400);
            }
            getActiveSpan()?.setAttributes({ "pay.relock": lock.code }); // cspell:ignore relock
            sender = both;
            lock = await lockWith(sender);
            if (lock.paymentAsset !== asset) throw new Error("lock currency changed");
          }
          if (!lock.code) {
            getActiveSpan()?.setAttributes({ "pay.exit": "no amount" });
            return c.json({ recipient: lock.paymentRecipientName, asset, price: lock.paymentPrice }, 206);
          }
          if (!lock.sender) throw new Error("lock without sender");
          if (!isSender(sender, lock.sender)) {
            getActiveSpan()?.setAttributes({ "pay.rejection": "SENDER_MISMATCH" });
            captureException(new Error("pay sender mismatch"), {
              level: "warning",
              fingerprint: ["pay-payer-rejected", "SENDER_MISMATCH"],
            });
            getActiveSpan()?.setAttributes({ "pay.exit": "payer rejected" });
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
            getActiveSpan()?.setAttributes({ "pay.exit": "payment pending" });
            return c.json(
              { code: "payment pending", userOpHash: parse(Hash, pending.id) } satisfies InferOutput<typeof PayPending>,
              409,
            );
          }
          if (!min) {
            getActiveSpan()?.setAttributes({ "pay.exit": "no quote" });
            return c.json({ code: "no quote" }, 503);
          }
          if (parseUnits(lock.paymentAgainstAmount, 8) < parseUnits(min, 8)) {
            getActiveSpan()?.setAttributes({ "pay.exit": "invalid order size" });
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
          const paying = {
            code: lock.code,
            nonceKey: encodeNonceKey(lock.code),
            amount: lock.paymentAgainstAmount,
            expireAt: lock.expireAt,
            recipient: lock.paymentRecipientName,
            receiver,
            asset,
            assetAmount: lock.paymentAssetAmount,
          };
          const userOp = buildUserOp
            ? await startSpan({ name: "pay userOp", op: "pay.userOp", attributes: { "pay.code": lock.code } }, () =>
                buildUserOp(paying),
              ).catch((error: unknown): undefined => {
                const known = error instanceof Error && MISSES.has(error.message) ? error.message : undefined;
                captureException(error, {
                  level: known ? "warning" : "error",
                  fingerprint: known ? [known] : undefined,
                  contexts: { pay: { code: lock.code } },
                });
              })
            : undefined;
          return c.json(
            {
              ...paying,
              ...(userOp && { operations: [{ chainId: chain.id, receiver, amount: paying.amount, userOp }] }),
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
            getActiveSpan()?.setAttributes({ "pay.exit": error.message });
            return c.json({ code: error.message }, 400);
          }
          if (error instanceof Error && error.message === "max amount") {
            getActiveSpan()?.setAttributes({ "pay.exit": "amount too high" });
            return c.json({ code: "amount too high" }, 400);
          }
          if (error instanceof Error && error.message === "not supported currency") {
            getActiveSpan()?.setAttributes({ "pay.exit": "unsupported currency" });
            return c.json({ code: "unsupported currency" }, 400);
          }
          if (error instanceof Error && error.message === "not available") {
            getActiveSpan()?.setAttributes({ "pay.exit": "currency not enabled" });
            return c.json({ code: "unsupported currency" }, 400);
          }
          if (error instanceof Error && error.message === "pay unavailable") {
            getActiveSpan()?.setAttributes({ "pay.exit": error.message });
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

Returns the synthetic of the payment once the server executed it, or \`FAILED\` when the user operation reverted. When the lock expired before the execution, manteca refused the execution or the merchant cancelled the synthetic, the server refunds to the account the USDC that went to the settlement of the currency of the lock, when that currency is ARS, or any other while the server can still read the lock, and returns \`REFUNDING\` while the refund is pending, \`REFUNDED\` once it is sent, or \`EXPIRED\` if it is cancelled. When nothing is refunded, like for a payment whose lock is unknown or expired outside the ARS settlement, it returns the cancelled synthetic, or \`EXPIRED\` when the lock expired or manteca refused the execution. When the synthetic was cancelled after manteca tried to pay the merchant, \`reason\` carries manteca's code for why the payment failed (\`P1\` to \`P8\`). Returns 404 with \`payment not executed\` while the server has not processed the payment yet.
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
            operation.client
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
                  }),
                ),
              },
            },
          },
        },
      }),
      vValidator("json", variant("provider", [Panda.ExternalAccountInput, ExternalAccountInput]), validatorHook()),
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
          await bridge
            .createOfframpTransfer(
              bridgeUser.id,
              credential.account,
              externalAccount.id,
              externalAccount.currency,
              payload.currency === "USD" ? payload.rail : undefined,
              payload.reference,
            )
            .catch(async (error: unknown) => {
              await bridge.removeExternalAccount(bridgeUser, externalAccount.id).catch((error_: unknown) => {
                captureException(error_, { level: "error", contexts: { bridge: { id: externalAccount.id } } });
              });
              throw error;
            });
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
                  }),
                ),
              },
            },
          },
        },
      }),
      vValidator("query", External, validatorHook()),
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
        variant("provider", [Panda.UpdateExternalAccountInput, UpdateExternalAccountInput]),
        validatorHook(),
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
        description:
          "Remove the offramp bank account `id` of the authenticated user. With `provider` `panda`, an account that no longer exists answers `ok`, so repeating a removal succeeds.",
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
                  }),
                ),
              },
            },
          },
        },
      }),
      vValidator("param", object({ id: ExternalAccountId }), validatorHook()),
      vValidator("query", External, validatorHook()),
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

type QuoteResponse = undefined | { buy: string; sell: string };

function rates(quote: NonNullable<QuoteResponse>): { buyRate: string; sellRate: string };
function rates(quote: QuoteResponse): undefined | { buyRate: string; sellRate: string };
function rates(quote: QuoteResponse) {
  return quote && { buyRate: quote.buy, sellRate: quote.sell };
}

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

function named(name: string, recipient: Set<string>) {
  const parts = words(name).filter(
    (word) => !["DA", "DAS", "DE", "DEL", "DI", "DO", "DOS", "LA", "LAS", "LOS", "Y"].includes(word),
  );
  return [...parts, parts.join("")].some((word) => recipient.has(word));
}

function payoutKey(currency: keyof typeof offramps, key: string) {
  return currency === "ARS" ? key : compact(key);
}

function quoteQuery<const On extends PicklistOptions, const Off extends PicklistOptions>(
  on: On,
  off: Off,
  documented = false,
) {
  const direction = documented ? picklist(on) : optional(picklist(on));
  return variant("provider", [
    object({
      currency: picklist(currencies),
      direction,
      provider: literal("manteca"),
    }),
    ...(documented
      ? []
      : [object({ currency: payCurrencies, direction: literal("pay"), provider: literal("manteca") })]),
    strictObject({ provider: optional(never()) }),
    object({
      currency: OfframpCurrency,
      direction: picklist(off),
      provider: literal("manteca"),
    }),
    object({
      currency: picklist(Panda.currencies),
      direction,
      provider: literal("panda"),
    }),
    object({
      currency: picklist(Panda.offrampCurrencies),
      direction: picklist(off),
      externalAccountId: ExternalAccountId,
      provider: literal("panda"),
    }),
    object({
      currency: picklist(fiatCurrencies),
      direction,
      provider: literal("bridge"),
    }),
    object({
      currency: picklist(fiatCurrencies),
      direction: picklist(off),
      externalAccountId: ExternalAccountId,
      provider: literal("bridge"),
      source: optional(picklist(SourceNetwork)),
    }),
    object({
      address: Address,
      currency: literal("USDC"),
      direction: picklist(off),
      network: literal("BASE"),
      provider: literal("bridge"),
      source: optional(picklist(SourceNetwork)),
    }),
    object({
      address: string(),
      currency: literal("USDC"),
      direction: picklist(off),
      network: literal("SOLANA"),
      provider: literal("bridge"),
      source: optional(picklist(SourceNetwork)),
    }),
    object({
      address: string(),
      currency: literal("USDC"),
      direction: picklist(off),
      memo: string(),
      network: literal("STELLAR"),
      provider: literal("bridge"),
      source: optional(picklist(SourceNetwork)),
    }),
    object({
      address: string(),
      currency: literal("USDT"),
      direction: picklist(off),
      network: literal("TRON"),
      provider: literal("bridge"),
      source: optional(picklist(SourceNetwork)),
    }),
    object({
      currency: literal("USDT"),
      direction,
      network: literal("TRON"),
      provider: literal("bridge"),
    }),
    object({
      currency: literal("USDC"),
      direction,
      network: picklist([...evmNetworks, "SOLANA", "STELLAR"]),
      provider: literal("bridge"),
    }),
  ]);
}

const Amount = pipe(string(), maxLength(24), regex(/^\d+$|^\d+\.\d{1,6}$/), regex(/[1-9]/));

const OfframpCurrency = picklist(offrampFiats);

const OfframpResponse = object({
  receiver: Address,
  nonceKey: Hex,
  amount: string(),
  currency: OfframpCurrency,
  price: string(),
  expireAt: string(),
  operations: optional(array(object({ chainId: number(), receiver: Address, amount: string(), userOp: UserOp }))),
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
  operations: optional(array(object({ chainId: number(), receiver: Address, amount: string(), userOp: UserOp }))),
});

const MISSES = new Set(["pay userOp undeployed", "pay userOp nonce used", "pay userOp insufficient"]);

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

const Recipient = optional(
  object({ name: pipe(string(), minLength(1), maxLength(100)), legalId: pipe(string(), minLength(1), maxLength(20)) }),
);

const OfframpRequest = {
  id: pipe(string(), uuid(), toLowerCase()),
  amount: Amount,
  recipient: Recipient,
  userOp: optional(boolean()),
};

const PayPending = object({ code: literal("payment pending"), userOpHash: Hash });

const OfframpQuoteResponse = object({
  quote: union([object({ buy: string(), sell: string() }), object({ buyRate: string(), sellRate: string() })]),
  depositInfo: tuple([]),
  min: optional(string()),
});

const PayQuotes = record(string(), object({ buy: string(), sell: string(), min: optional(string()) }));

const RampResponse = object({
  quote: optional(
    union([object({ buy: string(), sell: string() }), object({ buyRate: string(), sellRate: string() })]),
  ),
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

const RampExternalAccount = object({ ...ExternalAccount.entries, inReview: optional(literal(true)) });

const ProviderStatus = picklist(["ACTIVE", "CONTACT_SUPPORT", "NOT_AVAILABLE", "NOT_STARTED", "ONBOARDING"]);

const MantecaOnramp = object({
  currencies: array(picklist(currencies)),
  limits: optional(
    object({
      monthly: object({ available: string(), limit: string(), symbol: string() }),
      yearly: object({ available: string(), limit: string(), symbol: string() }),
    }),
  ),
});
const BridgeOfframp = object({
  currencies: array(
    union([
      picklist(fiatCurrencies),
      variant("currency", [
        object({ currency: literal("USDT"), network: literal("TRON") }),
        object({ currency: literal("USDC"), network: picklist(["BASE", "SOLANA", "STELLAR"]) }),
      ]),
    ]),
  ),
});
const BridgeOnramp = object({
  currencies: array(
    union([
      picklist(fiatCurrencies),
      variant("currency", [
        object({ currency: literal("USDT"), network: literal("TRON") }),
        object({ currency: literal("USDC"), network: picklist([...evmNetworks, "SOLANA", "STELLAR"]) }),
      ]),
    ]),
  ),
});
const BridgeAccount = {
  status: ProviderStatus,
  tosLink: optional(string()),
  kycLink: optional(string()),
  futureRequirement: optional(object({ url: string(), date: string() })),
};

const ProviderInfo = variant("provider", [
  object({ provider: literal("manteca"), onramp: MantecaOnramp, status: ProviderStatus }),
  object({
    provider: literal("bridge"),
    offramp: BridgeOfframp,
    onramp: BridgeOnramp,
    ...BridgeAccount,
    kycCurrencies: optional(
      object({ onramp: array(picklist(fiatCurrencies)), offramp: array(picklist(fiatCurrencies)) }),
    ),
    reviewCurrencies: optional(
      object({ onramp: array(picklist(fiatCurrencies)), offramp: array(picklist(fiatCurrencies)) }),
    ),
  }),
]);

const RampSide = picklist(["bridge-on", "bridge-off", "manteca-on", "manteca-off", "panda-on", "panda-off"]);

const ProviderSides = object({
  manteca: optional(
    object({
      provider: literal("manteca"),
      on: optional(MantecaOnramp),
      off: optional(object({ currencies: array(OfframpCurrency) })),
      status: ProviderStatus,
    }),
  ),
  bridge: optional(
    object({
      provider: literal("bridge"),
      on: optional(BridgeOnramp),
      off: optional(BridgeOfframp),
      ...BridgeAccount,
      kycCurrencies: optional(
        object({ on: optional(array(picklist(fiatCurrencies))), off: optional(array(picklist(fiatCurrencies))) }),
      ),
      reviewCurrencies: optional(
        object({ on: optional(array(picklist(fiatCurrencies))), off: optional(array(picklist(fiatCurrencies))) }),
      ),
      replacedCurrencies: optional(
        object({ on: optional(array(picklist(fiatCurrencies))), off: optional(array(picklist(fiatCurrencies))) }),
      ),
    }),
  ),
  panda: optional(
    object({
      provider: literal("panda"),
      on: optional(object({ currencies: array(picklist(Panda.currencies)) })),
      off: optional(object({ currencies: array(picklist(Panda.offrampCurrencies)) })),
      status: ProviderStatus,
      holder: optional(object({ beneficiaryType: picklist(["business", "individual"]), name: string() })),
    }),
  ),
});
