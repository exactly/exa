import { captureException, getActiveSpan, setUser } from "@sentry/core";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { resolver, validator as vValidator } from "hono-openapi/valibot";
import {
  array,
  digits,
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
import { decodeNonceKey, encodeNonceKey, findOperation } from "../utils/ramps/manteca";
import * as Manteca from "../utils/ramps/manteca";
import * as Panda from "../utils/ramps/panda";
import ServiceError from "../utils/ServiceError";
import validatorHook from "../utils/validatorHook";
import { inWindow } from "../workers/pay/job";

import type * as schema from "../database/schema";
import type { Auth } from "../middleware/auth";
import type createPanda from "../utils/panda";
import type createPersona from "../utils/persona";
import type createBridge from "../utils/ramps/bridge";
import type createManteca from "../utils/ramps/manteca";
import type createPay from "../workers/pay/queue";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

const ErrorCodes = {
  EXTERNAL_ACCOUNT_ALREADY_EXISTS: "external account already exists",
  EXTERNAL_ACCOUNT_CURRENCY_MISMATCH: "external account currency mismatch",
  EXTERNAL_ACCOUNT_NOT_FOUND: "external account not found",
  EXTERNAL_ACCOUNT_NOT_SUPPORTED: "external account not supported",
  INVALID_BANK_NAME: "invalid bank name",
  INVALID_COUNTRY: "invalid country",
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
}: {
  auth: Auth;
  bridge: ReturnType<typeof createBridge>;
  database: NodePgDatabase<typeof schema>;
  manteca: ReturnType<typeof createManteca>;
  panda: ReturnType<typeof createPanda>;
  pay: ReturnType<typeof createPay>;
  persona: ReturnType<typeof createPersona>;
}) {
  return new Hono()
    .get(
      "/",
      auth,
      vValidator(
        "query",
        object({ countryCode: optional(string()), redirectURL: optional(pipe(string(), url())) }),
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
        const [mantecaProvider, bridgeProvider, pandaProvider] = await Promise.all([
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
          Panda.getProvider(panda, accountType === "business" ? null : credential.pandaId).catch((error: unknown) => {
            captureException(error, { level: "error", contexts: { credential } });
            return { onramp: { currencies: [] }, offramp: { currencies: [] }, status: "NOT_AVAILABLE" as const };
          }),
        ]);

        const replaced = {
          onramp: new Set<string>(pandaProvider.onramp.currencies),
          offramp: new Set<string>(pandaProvider.offramp.currencies),
        };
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
            } satisfies InferInput<typeof ProviderInfo>,
            panda: { provider: "panda" as const, ...pandaProvider } satisfies InferInput<typeof ProviderInfo>,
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
          object({ currency: picklist(Manteca.PayCurrency), direction: literal("pay"), provider: literal("manteca") }),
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
          }),
          object({
            address: Address,
            currency: literal("USDC"),
            direction: literal("offramp"),
            network: literal("BASE"),
            provider: literal("bridge"),
          }),
          object({
            address: string(),
            currency: literal("USDC"),
            direction: literal("offramp"),
            network: literal("SOLANA"),
            provider: literal("bridge"),
          }),
          object({
            address: string(),
            currency: literal("USDC"),
            direction: literal("offramp"),
            memo: string(),
            network: literal("STELLAR"),
            provider: literal("bridge"),
          }),
          object({
            address: string(),
            currency: literal("USDT"),
            direction: literal("offramp"),
            network: literal("TRON"),
            provider: literal("bridge"),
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
        ]),
        validatorHook(),
      ),
      async (c) => {
        const query = c.req.valid("query");
        const { credentialId } = c.req.valid("cookie");
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true, bridgeId: true, pandaId: true },
        });
        if (!credential) return c.json({ code: ErrorCodes.NO_CREDENTIAL }, 400);
        const account = parse(Address, credential.account);
        setUser({ id: account });

        switch (query.provider) {
          case "manteca": {
            if (query.direction === "pay") {
              const [quote, min] = await Promise.all([
                manteca.getQuote(`USDC_${query.currency}`),
                manteca.getMinimum(),
              ]);
              if (!quote) return c.json({ code: ErrorCodes.NO_QUOTE }, 503);
              return c.json({ quote, depositInfo: [], min } satisfies InferOutput<typeof RampResponse>, 200);
            }
            const mantecaUser = await manteca.getUser(account);
            if (!mantecaUser) return c.json({ code: ErrorCodes.NOT_STARTED }, 400);
            if (mantecaUser.status !== "ACTIVE") return c.json({ code: ErrorCodes.NOT_APPROVED }, 400);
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
            if (!credential.pandaId) return c.json({ code: ErrorCodes.NOT_STARTED }, 400);
            const pandaUser = await panda.getUser(credential.pandaId);
            if (pandaUser.applicationStatus !== "approved") return c.json({ code: ErrorCodes.NOT_APPROVED }, 400);
            try {
              const [quote, depositInfo] = await Promise.all([
                Panda.getQuote(panda, query.direction ?? "onramp", query.currency),
                query.direction === "offramp"
                  ? Panda.getOfframpDepositDetails(
                      panda,
                      credential.pandaId,
                      account,
                      query.externalAccountId,
                      query.currency,
                    )
                  : Panda.getDepositDetails(panda, credential.pandaId, account, query.currency),
              ]);
              return c.json({ quote, depositInfo } satisfies InferOutput<typeof RampResponse>, 200);
            } catch (error) {
              if (error instanceof Error && error.message === Panda.ErrorCodes.EXTERNAL_ACCOUNT_NOT_FOUND) {
                return c.json({ code: ErrorCodes.EXTERNAL_ACCOUNT_NOT_FOUND }, 400);
              }
              if (error instanceof Error && error.message === Panda.ErrorCodes.CURRENCY_MISMATCH) {
                return c.json({ code: ErrorCodes.EXTERNAL_ACCOUNT_CURRENCY_MISMATCH }, 400);
              }
              if (error instanceof Error && error.message === Panda.ErrorCodes.NOT_ACTIVE_ROUTE) {
                return c.json({ code: ErrorCodes.NOT_APPROVED }, 400);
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
                  case Bridge.ErrorCodes.NOT_SUPPORTED_ACCOUNT_TYPE:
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
Lock the payment to the merchant destination \`pay\` for the authenticated user, with the national id of the user as sender.

Send the \`amount\` in the currency of the destination when the destination has none. Without it, such a destination returns \`206\` with the recipient and the currency of the destination as \`asset\`. A destination in a currency without settlement returns \`400\`.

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
                schema: resolver(object({ recipient: optional(string()), asset: picklist(Manteca.PayCurrency) }), {
                  errorMode: "ignore",
                }),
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
                    ]),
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

        const personaAccount = await persona.getAccount(credentialId, "basic").catch((error: unknown) => {
          if (error instanceof ValiError && error.issues.every((issue: BaseIssue<unknown>) => isMissingOrNull(issue))) {
            return;
          }
          throw error;
        });
        if (!personaAccount) return c.json({ code: Manteca.ErrorCodes.NO_PERSONA_ACCOUNT }, 400);
        const document = personaAccount.attributes.fields.documents.value.find(
          ({ value }) => value.id_class.value === "id" && value.id_issuing_country.value === "AR",
        )?.value;
        if (!document) return c.json({ code: Manteca.ErrorCodes.NO_DOCUMENT }, 400);
        getActiveSpan()?.setAttributes({ "pay.input": payment.amount });
        try {
          const lock = await manteca.lockPayment({
            paymentDestination: payment.pay,
            amount: payment.amount,
            against: "USDC",
            sender: {
              legalIdNationality: document.id_issuing_country.value,
              legalId: document.id_number.value,
              name: personaAccount.attributes.fields.name.value.first.value,
              surname: personaAccount.attributes.fields.name.value.last.value,
            },
          });
          getActiveSpan()?.setAttributes({
            "pay.code": lock.code,
            "pay.asset": lock.paymentAsset,
            "pay.amount": lock.paymentAssetAmount,
            "pay.price": lock.paymentPrice,
            "pay.usdc": lock.paymentAgainstAmount,
            "pay.expiry": lock.expireAt,
          });
          const asset = lock.paymentAsset;
          if (!is(picklist(Manteca.PayCurrency), asset)) {
            return c.json({ code: Manteca.ErrorCodes.NOT_SUPPORTED_CURRENCY }, 400);
          }
          if (!lock.code) return c.json({ recipient: lock.paymentRecipientName, asset }, 206);
          if (!lock.sender) throw new Error("lock without sender");
          const [min, receiver] = await Promise.all([manteca.getMinimum(), manteca.getSettlement(asset)]);
          if (!min) return c.json({ code: ErrorCodes.NO_QUOTE }, 503);
          if (parseUnits(lock.paymentAgainstAmount, 8) < parseUnits(min, 8)) {
            return c.json({ code: Manteca.ErrorCodes.INVALID_ORDER_SIZE }, 400);
          }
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
            (error.message === Manteca.ErrorCodes.INVALID_AMOUNT || error.message === Manteca.ErrorCodes.INVALID_PAY)
          ) {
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
        const lock = await manteca.getPaymentLock(code);
        const synthetic = await manteca.getSynthetic(userOpHash);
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
          const open = check && !check.finishedOn && inWindow(check.timestamp, check.data.timestamp);
          const amount =
            open && is(object({ amount: pipe(string(), digits()) }), check.data)
              ? BigInt(check.data.amount)
              : undefined;
          const min = amount ? await manteca.getMinimum() : undefined;
          const pending =
            open && (amount === undefined || (amount > 0n && (min === undefined || amount >= parseUnits(min, 6))));
          if (synthetic && !pending) {
            return c.json({ id: synthetic.id, status: synthetic.status } satisfies InferOutput<typeof Payment>, 200);
          }
          return c.json({ status: pending ? "REFUNDING" : "EXPIRED" } satisfies InferOutput<typeof Payment>, 200);
        }
        return c.json({ code: ErrorCodes.PAYMENT_NOT_EXECUTED }, 404);
      },
    )
    .post(
      "/external-account",
      auth,
      vValidator("json", union([Panda.ExternalAccountInput, Bridge.ExternalAccountInput]), validatorHook()),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true, bridgeId: true, pandaId: true },
        });
        if (!credential) return c.json({ code: ErrorCodes.NO_CREDENTIAL }, 400);
        const account = parse(Address, credential.account);
        setUser({ id: account });

        const payload = c.req.valid("json");
        if ("provider" in payload) {
          if (!credential.pandaId) return c.json({ code: ErrorCodes.NOT_STARTED }, 400);
          const pandaUser = await panda.getUser(credential.pandaId);
          if (pandaUser.applicationStatus !== "approved") return c.json({ code: ErrorCodes.NOT_APPROVED }, 400);
          try {
            return c.json(await Panda.createExternalAccount(panda, credential.pandaId, account, payload), 200);
          } catch (error) {
            if (error instanceof Error && error.message === Panda.ErrorCodes.INVALID_COUNTRY) {
              return c.json({ code: ErrorCodes.INVALID_COUNTRY }, 400);
            }
            if (error instanceof Error && error.message === Panda.ErrorCodes.INVALID_ROUTING_NUMBER) {
              return c.json({ code: ErrorCodes.INVALID_ROUTING_NUMBER }, 400);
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
    .get("/external-account", auth, vValidator("query", External, validatorHook()), async (c) => {
      const { credentialId } = c.req.valid("cookie");
      const credential = await database.query.credentials.findFirst({
        where: eq(credentials.id, credentialId),
        columns: { account: true, bridgeId: true, pandaId: true },
      });
      if (!credential) return c.json({ code: ErrorCodes.NO_CREDENTIAL }, 400);
      setUser({ id: parse(Address, credential.account) });
      if (c.req.valid("query").provider === "panda") {
        if (!credential.pandaId) return c.json({ code: ErrorCodes.NOT_STARTED }, 400);
        return c.json(await Panda.listExternalAccounts(panda, credential.pandaId), 200);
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
      vValidator("json", Bridge.UpdateExternalAccountInput, validatorHook()),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true, bridgeId: true },
        });
        if (!credential) return c.json({ code: ErrorCodes.NO_CREDENTIAL }, 400);
        if (!credential.bridgeId) return c.json({ code: ErrorCodes.NOT_STARTED }, 400);
        setUser({ id: parse(Address, credential.account) });

        const bridgeUser = await bridge.getCustomer(credential.bridgeId);
        if (!bridgeUser) return c.json({ code: ErrorCodes.NOT_STARTED }, 400);
        if (bridgeUser.status !== "active") return c.json({ code: ErrorCodes.NOT_APPROVED }, 400);
        try {
          return c.json(
            await bridge.updateExternalAccount(bridgeUser, c.req.valid("param").id, c.req.valid("json")),
            200,
          );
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
      vValidator("query", External, validatorHook()),
      async (c) => {
        const { credentialId } = c.req.valid("cookie");
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.id, credentialId),
          columns: { account: true, bridgeId: true, pandaId: true },
        });
        if (!credential) return c.json({ code: ErrorCodes.NO_CREDENTIAL }, 400);
        setUser({ id: parse(Address, credential.account) });
        if (c.req.valid("query").provider === "panda") {
          if (!credential.pandaId) return c.json({ code: ErrorCodes.NOT_STARTED }, 400);
          try {
            await Panda.removeExternalAccount(panda, credential.pandaId, c.req.valid("param").id);
          } catch (error) {
            if (error instanceof Error && error.message === Panda.ErrorCodes.EXTERNAL_ACCOUNT_NOT_FOUND) {
              return c.json({ code: ErrorCodes.EXTERNAL_ACCOUNT_NOT_FOUND }, 400);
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
  asset: picklist(Manteca.PayCurrency),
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
    futureRequirement: optional(object({ url: string(), date: string() })),
  }),
  object({
    provider: literal("panda"),
    onramp: object({ currencies: array(picklist(Panda.Currency)) }),
    offramp: object({ currencies: array(picklist(Panda.OfframpCurrency)) }),
    status: ProviderStatus,
  }),
]);
