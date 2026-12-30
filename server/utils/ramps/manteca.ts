import { captureEvent, captureException, getActiveSpan, logger, SPAN_STATUS_ERROR } from "@sentry/core";
import { getCountryCode, rawTimeZones } from "@vvo/tzdb";
import { countries as world } from "countries-list";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { v5 } from "uuid";
import {
  array,
  boolean,
  check,
  custom,
  fallback,
  getDotPath,
  is,
  literal,
  looseObject,
  nullable,
  nullish,
  object,
  optional,
  parse,
  parseJson,
  picklist,
  pipe,
  record,
  regex,
  safeParse,
  string,
  transform,
  union,
  unknown,
  uuid,
  ValiError,
  type BaseIssue,
  type BaseSchema,
  type InferInput,
  type InferOutput,
} from "valibot";
import {
  concat,
  formatUnits,
  InvalidParamsRpcError,
  isAddressEqual,
  isHash,
  numberToHex,
  parseEventLogs,
  parseUnits,
  stringToHex,
  withRetry,
  zeroHash,
  type Hex,
  type Log,
  type PublicClient,
} from "viem";
import { getUserOperationReceipt, UserOperationReceiptNotFoundError } from "viem/account-abstraction";
import { base, baseSepolia, optimism, optimismSepolia } from "viem/chains";

import chain, { marketAbi, marketUSDCAddress } from "@exactly/common/generated/chain";
import parsePay from "@exactly/common/pay";
import { Address, type Hash } from "@exactly/common/validation";

import { credentials, transactions } from "../../database/schema";
import t from "../../i18n";
import { DECLARATION_TEMPLATE, getAllowedMantecaIds, isMissingOrNull, mantecaCountries, reviewing } from "../persona";
import publicClient from "../publicClient";
import ServiceError from "../ServiceError";

import type * as schema from "../../database/schema";
import type createOnesignal from "../onesignal";
import type createPersona from "../persona";
import type { AccountOutput, IdentityDocument } from "../persona";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";

export const name = "manteca" as const;
export const offramp = "offramp-" as const;
export const sweep = { onramp: "onramp-", retry: "retry-", return: "return-" } as const;
export const recover = "recover-" as const;
export const reclaim = "reclaim-" as const;
export const transfer = "transfer-" as const;

export default function manteca(key: string, url: string) {
  let company:
    | undefined
    | { expiry: number; response: Promise<{ at: number; value: InferOutput<typeof BankingResponse> }> };
  let minimum: undefined | { expiry: number; response: Promise<undefined | { at: number; value?: string }> };
  let principals: undefined | { expiry: number; response: Promise<string[]> };
  let live: undefined | { at: number; value: string[] };
  const quotes = new Map<string, Quote>();
  let sampled = 0;
  const holds = new WeakMap<object, string>();
  return {
    acceptTermsAndConditions,
    assignVirtualAccount,
    balances,
    cashingOut,
    checkCredit,
    convertBalanceToUsdc,
    convertFiat,
    createOfframp,
    createOrder,
    createPriceLock,
    executePayment,
    getDeposit,
    getDepositDetails,
    getDestination,
    getLimits,
    getMinimum,
    getOfframp,
    getOrder,
    getOwner,
    getPayCountries,
    getPaymentLock,
    getProvider,
    getFullWithdraw,
    getRampSynthetic,
    getRefund,
    getQuote,
    getSettlement,
    getSettlements,
    getSynthetic,
    getTopUp,
    getTransfer,
    getUser,
    getVirtualAccount,
    holdOn,
    initiateOnboarding,
    lockPayment,
    offrampState,
    onboarding,
    rampOn,
    refundPayment,
    topUp,
    uploadDeclaration,
    uploadIdentityFile,
    withdrawBalance,
    withdrawOrder,
  };

  async function acceptTermsAndConditions(userAnyId: string) {
    return await request(object({}), `/crypto/v2/onboarding-actions/accept-tyc`, {}, { userAnyId }, "POST", 10_000);
  }
  async function assignVirtualAccount(account: Address, currency: (typeof virtualCurrencies)[number]) {
    return await request(
      AccountResponse,
      "/wallet/v1/user-actions/assign-virtual-account",
      {},
      { userAnyId: account.replace("0x", ""), asset: currency, externalId: virtualAccountId(account, currency) },
      "POST",
      10_000,
    ).catch(async (error: unknown) => {
      if (isDisabled(error)) return false as const;
      switch (internalStatus(error)) {
        case "BANK_ACCOUNT_EXISTS": {
          const existing = await getVirtualAccount(account, currency);
          if (existing !== null) return existing;
          throw new Error("owner conflict", { cause: error });
        }
        case "USER_STATUS":
          throw new Error("wallet not active", { cause: error });
        case "OWNER_CONFLICT":
          throw new Error("owner conflict", { cause: error });
      }
      if (!(error instanceof Error && error.name === "TimeoutError")) throw error;
      const assigned = await getVirtualAccount(account, currency).catch((error_: unknown) => {
        captureException(error_, {
          level: "warning",
          fingerprint: ["{{ default }}", "manteca virtual account read-back"],
        });
        return null;
      });
      if (!assigned) throw error;
      captureException(error, { level: "warning", fingerprint: ["{{ default }}", "manteca virtual account timeout"] });
      return assigned;
    });
  }
  async function balances(userAnyId: string) {
    return await request(BalancesResponse, `/crypto/v2/user-balances/${userAnyId}`, {}, undefined, "GET", 10_000);
  }
  function checkCredit() {
    if (Date.now() - sampled < 60_000) return;
    sampled = Date.now();
    for (const [group, floor] of Object.entries({
      WALLET_ARG: 1_000_000_000n,
      CRYPTO_GLOBAL: 100_000_000n,
      CRYPTO_ARG: 1_000_000_000n,
    })) {
      request(object({ USDT: optional(string(), "0") }), `/crypto/v2/accounting/net-balance?group=${group}`)
        .then(({ USDT: balance }) => {
          if (parseUnits(balance, 6) < floor) {
            captureException(new Error("pay credit low"), {
              level: "warning",
              fingerprint: ["pay-credit-low", group],
              tags: { group },
              contexts: { credit: { group, balance } },
            });
          }
        })
        .catch((error: unknown) => {
          captureException(new Error("pay credit unavailable", { cause: error }), {
            level: "error",
            fingerprint: ["pay-credit-unavailable", group],
            tags: { group },
          });
        });
    }
  }
  async function convertBalanceToUsdc(
    userNumberId: string,
    against: string,
    { externalId, limit, skipEmpty = false }: { externalId?: string; limit?: bigint; skipEmpty?: boolean } = {},
  ) {
    const userBalances = await balances(userNumberId);
    const assetBalance = userBalances.balance[against as keyof typeof userBalances.balance];
    if (!assetBalance || Number(assetBalance) <= 0) {
      if (skipEmpty && against in BalancesResponse.entries.balance.entries) return;
      throw new Error("asset balance not found");
    }
    const held = parseUnits(assetBalance, 18);
    if (limit === undefined || held <= limit) {
      await buyUsdc(userNumberId, against, assetBalance, externalId);
      return;
    }
    await buyUsdc(userNumberId, against, formatUnits(limit, 18), externalId);
    const rest = `${recover}${randomUUID()}`;
    await buyUsdc(userNumberId, against, formatUnits(held - limit, 18), rest).catch((error: unknown) => {
      if (error instanceof Error && error.message === "invalid order size") return;
      captureException(error, { level: "error", contexts: { order: { against, externalId: rest } } });
    });
  }
  async function buyUsdc(userAnyId: string, against: string, againstAmount: string, externalId?: string) {
    await createOrder({
      ...(externalId && { externalId }),
      userAnyId,
      side: "BUY",
      disallowDebt: true,
      asset: "USDC",
      against,
      againstAmount,
    }).catch((error: unknown) => {
      if (!(error instanceof ServiceError)) throw error;
      if (error.status < 500) {
        const refusal = safeParse(pipe(string(), parseJson(), object({ internalStatus: string() })), error.cause);
        if (refusal.success && refusal.output.internalStatus === "BLOCKED_UIF") {
          throw new Error("blocked uif", { cause: error });
        }
        if (refusal.success && refusal.output.internalStatus === "USER_NEEDS_EXTRA_DOC") {
          throw new Error("user needs extra doc", { cause: error });
        }
      }
      if (typeof error.cause === "string" && error.cause.includes("MIN_SIZE")) {
        throw new Error("invalid order size", { cause: error });
      }
      throw error;
    });
  }
  function holdOn(last: Awaited<ReturnType<typeof lastOfframp>> & object) {
    return holds.get(last) ?? last.synthetic;
  }
  async function offrampState(last?: Awaited<ReturnType<typeof lastOfframp>>) {
    if (!last || last.settled) return "idle";
    holds.delete(last);
    const synthetic = await getOfframp(last.synthetic);
    const ended = synthetic?.status === "COMPLETED" || synthetic?.status === "CANCELLED";
    if (!last.claimed) return synthetic && !ended ? "open" : "idle";
    async function queued(row: NonNullable<typeof last>) {
      for (const id of row.queued ?? []) {
        const later = await getOfframp(id);
        if (later && later.status !== "COMPLETED" && later.status !== "CANCELLED") {
          holds.set(row, id);
          return true;
        }
      }
      return false;
    }
    if (!synthetic) {
      if (last.quoted) return (await queued(last)) ? "paying" : "idle";
      captureException(new Error("manteca offramp not found"), {
        level: "error",
        contexts: { offramp: { id: last.synthetic } },
      });
      return "missing";
    }
    if (!ended) return "paying";
    captureException(new Error("manteca offramp unsettled"), {
      level: "warning",
      contexts: { offramp: { id: last.synthetic, status: synthetic.status } },
    });
    if (await queued(last)) return "paying";
    return "unsettled";
  }
  async function cashingOut(last?: Awaited<ReturnType<typeof lastOfframp>>) {
    const state = await offrampState(last);
    return state === "paying" || state === "missing";
  }
  async function convertFiat(
    userAnyId: string,
    last?: Awaited<ReturnType<typeof lastOfframp>>,
    refused?: (asset: string, error: Error) => Promise<void>,
  ) {
    const state = await offrampState(last);
    if (state === "missing") return false;
    if (state !== "idle") return;
    const { balance } = await balances(userAnyId);
    let reclaimed = !!last?.reclaimable;
    const retry = new Set<string>();
    const failures: unknown[] = [];
    const refusals: { asset: string; error: Error }[] = [];
    const buy = (asset: string, amount: string, reclaiming: boolean) =>
      buyUsdc(userAnyId, asset, amount, `${reclaiming ? reclaim : recover}${randomUUID()}`).then(
        () => true,
        (error: unknown) => {
          if (
            error instanceof Error &&
            (error.message === "blocked uif" ||
              error.message === "user needs extra doc" ||
              error.message === "invalid order size")
          ) {
            if (!reclaiming) refusals.push({ asset, error });
            return false;
          }
          if (noFunds(error)) return true;
          captureException(error, {
            level: "error",
            fingerprint: ["manteca-convert-fiat"],
            contexts: { fiat: { asset } },
          });
          failures.push(error);
          if (reclaiming) retry.add(asset);
          return false;
        },
      );
    for (const asset of new Set([...currencies, ...Offramp.entries.against.options])) {
      const amount = balance[asset];
      if (!amount || Number(amount) <= 0) continue;
      const refund = last?.reclaimable ? last.reclaimable[asset] : undefined;
      if (!refund || Number(refund) <= 0 || !is(Offramp.entries.against, asset)) {
        await buy(asset, amount, false);
        continue;
      }
      const held = parseUnits(amount, 18);
      const owed = parseUnits(refund, 18);
      if (!(await buy(asset, held > owed ? refund : amount, true))) reclaimed = false;
      if (held > owed) await buy(asset, formatUnits(held - owed, 18), false);
    }
    for (const { asset, error } of refusals) {
      await refused?.(asset, error).catch((error_: unknown) => captureException(error_, { level: "error" }));
    }
    if (failures.length > 0 && (!last?.reclaimable || retry.size > 0))
      throw new Error("manteca fiat conversion failed", { cause: failures });
    return reclaimed;
  }
  async function createOfframp(ramp: InferInput<typeof Offramp>) {
    return await request(OfframpSynthetic, "/crypto/v2/synthetics/ramp-off", {}, ramp, "POST", 10_000).catch(
      async (error: unknown) => {
        if (!(error instanceof ServiceError)) return shapeless(error);
        if (error.status < 500) {
          const refusal = safeParse(pipe(string(), parseJson(), object({ internalStatus: string() })), error.cause);
          if (refusal.success && refusal.output.internalStatus === "BLOCKED_UIF") throw new Error("blocked uif");
          if (refusal.success && refusal.output.internalStatus === "DEBT_BLOCKED") {
            throw new Error("offramp unfunded", { cause: error });
          }
          if (
            ramp.recipient &&
            error.status === 403 &&
            refusal.success &&
            refusal.output.internalStatus === "PERMISSIONS"
          ) {
            captureException(error, { level: "warning", fingerprint: ["offramp-third-party-refused"] });
            throw new Error("third party refused", { cause: error });
          }
        }
        const cause = String(error.cause);
        if (cause.includes("SYNTHETIC_EXISTS") || cause.includes("DUPLICATE_REQUEST")) {
          const synthetic = await getOfframp(ramp.externalId);
          if (synthetic) return { ...synthetic, existing: true as const };
        }
        if (cause.includes("MIN_SIZE")) throw new Error("invalid order size");
        if (cause.includes("EXPIRED_LOCK") || cause.includes("PRICE_LOCK_NF")) {
          throw new Error("expired lock", { cause: error });
        }
        if (cause.includes("WITHDRAW_DESTINATION") || cause.includes("ADDRESS_LOOP")) {
          throw new Error("invalid destination");
        }
        return shapeless(error);
      },
    );
  }
  async function createPriceLock(userAnyId: string, against: string) {
    return await request(
      PriceLockResponse,
      "/crypto/v2/price-locks",
      {},
      { userAnyId, side: "SELL", asset: "USDC", against },
      "POST",
      10_000,
    );
  }
  async function createOrder(order: InferInput<typeof Order>) {
    return await request(OrderResponse, "/crypto/v2/orders", {}, order, "POST", 10_000);
  }
  async function executePayment(qrCode: string, externalId: string) {
    return await request(
      SyntheticResponse,
      "/crypto/v2/synthetics/qr-payment",
      {},
      { qrCode, externalId, disallowBalance: true, skipDeposit: true },
      "POST",
      10_000,
    ).catch(async (error: unknown) => {
      if (
        error instanceof ServiceError &&
        typeof error.cause === "string" &&
        (error.cause.includes("SYNTHETIC_EXISTS") || error.cause.includes("DUPLICATE_REQUEST"))
      ) {
        const synthetic = await getSynthetic(externalId);
        if (synthetic) return synthetic;
      }
      throw error;
    });
  }
  async function forwardFileToURL(sourceURL: string, destinationURL: string): Promise<void> {
    const abort = new AbortController();
    const timeout = setTimeout(() => {
      abort.abort();
    }, 10_000);

    try {
      const source = await fetch(sourceURL, { headers: { "accept-encoding": "identity" }, signal: abort.signal });
      if (!source.ok || !source.body) throw new Error(`Source fetch failed: ${source.status} ${source.statusText}`);
      const sourceContentType = source.headers.get("content-type") ?? "application/octet-stream";
      const sourceContentLength = source.headers.get("content-length");
      const readable = source.body;
      const headers = new Headers({ "content-type": sourceContentType });
      if (sourceContentLength) headers.set("content-length", sourceContentLength);

      const destination = await fetch(destinationURL, {
        method: "PUT",
        headers,
        body: readable,
        // eslint-disable-next-line @typescript-eslint/ban-ts-comment
        // @ts-ignore not supported by react-native
        duplex: "half",
        signal: abort.signal,
      });

      await uploaded(destination);
    } finally {
      clearTimeout(timeout);
    }
  }
  function getExchange(countryCode: string): (typeof exchanges)[number] {
    if (isDevelopment()) return "ARGENTINA";
    const exchange = countryExchange(countryCode);
    if (!exchange) throw new Error(`Invalid country: ${countryCode}`);
    return exchange;
  }
  async function getDeposit(id: string) {
    return await request(DepositResponse, `/crypto/v2/deposits/${id}`, {}, undefined, "GET", 10_000);
  }
  async function getDestination(destination: string, country: (typeof offramps)[keyof typeof offramps]["exchange"]) {
    return await request(
      DestinationResponse,
      `/crypto/v2/info/withdraw-destination/${encodeURIComponent(destination)}?country=${country}`,
      {},
      undefined,
      "GET",
      10_000,
    ).catch((error: unknown) => {
      if (
        error instanceof ServiceError &&
        typeof error.cause === "string" &&
        error.cause.includes("WITHDRAW_DESTINATION")
      ) {
        return null;
      }
      return shapeless(error);
    });
  }
  async function getLimits(userNumberId: string) {
    return await request(LimitsResponse, `/crypto/v2/limits/${userNumberId}`, {}, undefined, "GET", 10_000);
  }
  function getNationality(countryCode: string): string {
    if (isDevelopment()) return "Argentina";
    const result = safeParse(picklist(mantecaCountries), countryCode);
    if (!result.success) throw new Error(`Invalid country: ${countryCode}`);
    return nationalities[result.output];
  }
  async function getMinimum() {
    if (!minimum || Date.now() >= minimum.expiry) {
      const previous = minimum?.response;
      minimum = {
        expiry: Date.now() + 10 * 60_000,
        response: request(OperationLimits, "/crypto/v2/info/operation-limits", {}, undefined, "GET", 5000).then(
          ({ order: { currency, min } }) => {
            if (currency === "USD") return { at: Date.now(), value: min };
            captureException(new Error("unsupported pay minimum currency"), {
              level: "warning",
              fingerprint: ["unsupported-pay-minimum-currency", currency],
              contexts: { order: { currency, min } },
            });
            return { at: Date.now() };
          },
          async (error: unknown) => {
            captureException(error, { level: "warning" });
            const last = await previous;
            if (!last || Date.now() - last.at >= 60 * 60_000) {
              minimum = undefined;
              return;
            }
            if (minimum) minimum.expiry = Math.min(minimum.expiry, last.at + 60 * 60_000);
            return last;
          },
        ),
      };
    }
    return await minimum.response.then((cached) => cached?.value);
  }
  async function getPayCountries() {
    if (!principals || Date.now() >= principals.expiry) {
      const entry: NonNullable<typeof principals> = {
        expiry: Date.now() + 10 * 60_000,
        response: Promise.all(
          Array.from({ length: Math.ceil(Principals.size / 50) }, (_, index) => {
            const ids = [...Principals.keys()].slice(index * 50, (index + 1) * 50);
            const query = new URLSearchParams([["limit", String(ids.length)], ...ids.map((id) => ["userAnyId", id])]);
            return request(PrincipalsResponse, `/crypto/v2/users?${String(query)}`, {}, undefined, "GET", 10_000);
          }),
        )
          .then((pages) => {
            const users = pages.flatMap(({ data }) => data);
            if (users.length === 0) throw new Error("unexpected manteca principals");
            const value = [
              ...new Set(users.filter(({ status }) => status === "ACTIVE").map(({ externalId }) => externalId)),
            ].toSorted();
            live = { at: Date.now(), value };
            return value;
          })
          .catch((error: unknown) => {
            if (!live || Date.now() - live.at >= 60 * 60_000) {
              entry.expiry = Date.now() + 30_000;
              throw error;
            }
            captureException(error, { level: "warning" });
            entry.expiry = Math.min(entry.expiry, live.at + 60 * 60_000);
            return live.value;
          }),
      };
      principals = entry;
    }
    return await principals.response;
  }
  async function getPaymentLock(code: string) {
    const lock = await request(
      PaymentLockResponse,
      `/crypto/v2/payment-locks/${code}`,
      {},
      undefined,
      "GET",
      10_000,
    ).catch((error: unknown) => {
      if (error instanceof ServiceError && error.status === 404) return;
      if (error instanceof ServiceError && typeof error.cause === "string" && error.cause.includes("EXPIRED_LOCK")) {
        return null;
      }
      throw error;
    });
    return lock && { ...lock, paymentAsset: localDollars.get(lock.paymentAsset) ?? lock.paymentAsset };
  }
  async function getProvider(
    account: Address,
    countryCode: string | undefined,
    credentialId: string,
    persona: ReturnType<typeof createPersona>,
  ) {
    if (supportedChains[chain.id] !== "OPTIMISM") {
      return { onramp: { currencies: [] }, offramp: { currencies: [] }, status: "NOT_AVAILABLE" as const };
    }

    const currencies = getSupported(countryCode);
    const mantecaUser = await getUser(account);
    const status = mantecaUser && classify("user", userStatuses, mantecaUser.status, "UNKNOWN");
    const accountCurrencies =
      status === "INACTIVE"
        ? []
        : (mantecaUser ? currenciesByExchange[mantecaUser.exchange] : currencies).filter(isVirtual);
    const flagged = mantecaUser && declaring(mantecaUser);
    const declaration = flagged && onboarded(mantecaUser) ? flagged : undefined;
    const [accounts, reviewed] = await Promise.all([
      Promise.all(
        accountCurrencies.map((currency) =>
          getVirtualAccount(account, currency).catch((error: unknown) => {
            captureException(error, { level: "error" });
          }),
        ),
      ),
      declaration &&
        (declaration.status === "IN_PROGRESS" ||
          persona.getLatestInquiry(credentialId, DECLARATION_TEMPLATE).then(reviewing, (error: unknown) => {
            captureException(error, { level: "error" });
          })),
    ]);
    const hidden = new Set<string>(accountCurrencies.filter((_, index) => accounts[index] === false));
    if (!mantecaUser) {
      return {
        onramp: { currencies: currencies.filter((currency) => !hidden.has(currency)) },
        offramp: {
          currencies:
            countryCode && getAllowedMantecaIds(countryCode)
              ? offrampCurrencies(isDevelopment() ? "ARGENTINA" : countryExchange(countryCode))
              : [],
        },
        status: "NOT_STARTED" as const,
      };
    }
    const known = currenciesByExchange[mantecaUser.exchange].filter((currency) => !hidden.has(currency));
    const sells = { currencies: offrampCurrencies(mantecaUser.exchange) };
    if (status === "ACTIVE") {
      if (accounts.some((virtual) => virtual !== false)) {
        switch (walletStatus(mantecaUser)) {
          case "ONBOARDING": {
            const steps = kycSteps(mantecaUser);
            return {
              onramp: { currencies: known },
              offramp: sells,
              status: steps.data || steps.liveness ? ("NOT_STARTED" as const) : ("ONBOARDING" as const),
            };
          }
          case "INACTIVE":
          case "UNKNOWN":
            return { onramp: { currencies: known }, offramp: sells, status: "CONTACT_SUPPORT" as const };
        }
      }
      for (const virtual of accounts) {
        if (virtual === null) {
          return { onramp: { currencies: known }, offramp: sells, status: "NOT_STARTED" as const };
        }
        switch (virtual && classify("virtual account", virtualAccountStatuses, virtual.status ?? "", "UNKNOWN")) {
          case "PENDING":
          case "UNKNOWN":
            return { onramp: { currencies: known }, offramp: sells, status: "ONBOARDING" as const };
          case "FAILED":
          case "INACTIVE":
            return { onramp: { currencies: known }, offramp: sells, status: "CONTACT_SUPPORT" as const };
        }
      }
      const limits = await getLimits(mantecaUser.numberId).catch((error: unknown) => {
        captureException(error, { level: "error" });
      });
      const exchangeLimits = limits?.find((limit) => limit.type === "EXCHANGE");
      return {
        onramp: {
          currencies: known,
          ...(exchangeLimits
            ? {
                limits: {
                  monthly: {
                    available: exchangeLimits.availableMonthlyLimit,
                    limit: exchangeLimits.monthlyLimit,
                    symbol: exchangeLimits.asset,
                  },
                  yearly: {
                    available: exchangeLimits.availableYearlyLimit,
                    limit: exchangeLimits.yearlyLimit,
                    symbol: exchangeLimits.asset,
                  },
                },
              }
            : {}),
        },
        offramp: sells,
        status: "ACTIVE" as const,
      };
    }
    if (status === "INACTIVE") {
      return { onramp: { currencies: [] }, offramp: { currencies: [] }, status: "NOT_AVAILABLE" as const };
    }
    if (status === "UNKNOWN")
      return { onramp: { currencies: known }, offramp: sells, status: "CONTACT_SUPPORT" as const };
    if (declaration) {
      if (reviewed !== false) {
        return {
          onramp: { currencies: known },
          offramp: sells,
          status: "ONBOARDING" as const,
          ...(reviewed && { declaration: "review" as const }),
        };
      }
      return {
        onramp: { currencies: known },
        offramp: sells,
        status: "NOT_STARTED" as const,
        declaration: declaration.status === "FAILED" ? ("rejected" as const) : ("required" as const),
      };
    }
    const statuses = new Map<string, (typeof onboardingTaskStatus)[number]>();
    const tasks: { required?: boolean; status: (typeof onboardingTaskStatus)[number]; step: string }[] = [];
    for (const [step, { required, status: value }] of Object.entries(mantecaUser.onboarding)) {
      let taskStatus = statuses.get(value);
      if (taskStatus === undefined) {
        taskStatus = classify("task", onboardingTaskStatus, value, "IN_PROGRESS");
        statuses.set(value, taskStatus);
      }
      tasks.push({ step, required, status: taskStatus });
    }
    const reason = flagged ? undefined : halted(mantecaUser.onboarding);
    if (reason) {
      captureException(new Error(reason), {
        level: "warning",
        fingerprint: ["{{ default }}", reason],
        contexts: { onboarding: mantecaUser.onboarding },
      });
      return { onramp: { currencies: known }, offramp: sells, status: "CONTACT_SUPPORT" as const };
    }
    const hasPendingTasks = tasks.some(
      (task) => task.required && (task.status === "PENDING" || task.status === "EXPIRED") && repeatable.has(task.step),
    );
    if (hasPendingTasks) {
      captureException(new Error("manteca onboarding incomplete"), {
        level: "warning",
        fingerprint: ["{{ default }}", "manteca onboarding incomplete"],
        contexts: { onboarding: mantecaUser.onboarding },
      });
      return { onramp: { currencies: known }, offramp: sells, status: "NOT_STARTED" as const };
    }
    if (
      !tasks.some((task) => task.status === "IN_PROGRESS") &&
      tasks.some((task) => task.required && task.status === "PENDING")
    ) {
      captureException(new Error("manteca onboarding stuck"), {
        level: "warning",
        fingerprint: ["{{ default }}", "manteca onboarding stuck"],
        contexts: { onboarding: mantecaUser.onboarding },
      });
    }
    return { onramp: { currencies: known }, offramp: sells, status: "ONBOARDING" as const };
  }
  async function getOfframp(externalId: string) {
    return await request(OfframpSynthetic, `/crypto/v2/synthetics/${externalId}`, {}, undefined, "GET", 10_000).catch(
      (error: unknown) => {
        if (error instanceof ServiceError && typeof error.cause === "string" && error.cause.includes("SYNTHETIC_NF")) {
          return null;
        }
        return shapeless(error);
      },
    );
  }
  async function getOrder(orderAnyId: string) {
    return await request(PublicOrder, `/crypto/v2/orders/${orderAnyId}`, {}, undefined, "GET", 10_000);
  }
  async function getOwner(address: string) {
    const virtual = await request(
      AccountResponse,
      `/wallet/v1/accounts/${encodeURIComponent(address)}`,
      {},
      undefined,
      "GET",
      10_000,
    ).catch((error: unknown) => {
      if (error instanceof ServiceError && typeof error.cause === "string" && error.cause.includes("ACCOUNT_NF")) {
        return null;
      }
      throw error;
    });
    const owner = safeParse(Address, `0x${virtual?.externalId?.split("-")[0]}`);
    return owner.success ? owner.output : undefined;
  }
  async function getRampSynthetic(id: string) {
    return await request(RampSyntheticResponse, `/crypto/v2/synthetics/${id}`, {}, undefined, "GET", 10_000);
  }
  async function getFullWithdraw(id: string) {
    return await request(
      looseObject({ nationalId: optional(string()) }),
      `/crypto/v2/stats/withdraws/${id}`,
      {},
      undefined,
      "GET",
      10_000,
    );
  }
  async function getRefund(userOpHash: string) {
    return await getWithdraw(`refund-${userOpHash}`);
  }
  async function getTopUp(userOpHash: string) {
    return await getWithdraw(`topup-${userOpHash}`);
  }
  async function getTransfer(id: string) {
    return await request(TransferResponse, `/wallet/v1/transfers/${id}`, {}, undefined, "GET", 10_000);
  }
  async function getWithdraw(externalId: string) {
    return await request(WithdrawResponse, `/crypto/v2/withdraws/${externalId}`, {}, undefined, "GET", 10_000).catch(
      (error: unknown) => {
        if (error instanceof ServiceError && typeof error.cause === "string" && error.cause.includes("WITHDRAW_NF")) {
          return null;
        }
        throw error;
      },
    );
  }
  async function getPrice(ticker: string) {
    return await request(QuoteResponse, `/crypto/v2/prices/direct/${ticker}`, {}, undefined, "GET", 10_000);
  }
  async function getQuote(coinPair: string) {
    const cached = quotes.get(coinPair);
    if (cached && Date.now() < cached.expiry) return await cached.response;
    const entry: Quote = {
      expiry: Date.now() + 60_000,
      response: getPrice(coinPair)
        .catch(async (error: unknown) => {
          const [coin, currency = ""] = coinPair.split("_");
          const dollar = `${currency.slice(0, 1)}USD`;
          if (localDollars.get(dollar) !== currency || !unpriced(error)) throw error;
          const currencies = currenciesOf(await getPayCountries());
          if (!currencies.includes(currency)) throw error;
          return await getPrice(`${coin}_${dollar}`);
        })
        .then(
          (quote) => {
            const value = { buy: quote.buy, sell: quote.sell };
            expiries.set(value, entry.expiry);
            return value;
          },
          (error: unknown): undefined => {
            if (unpriced(error)) {
              captureException(error, { level: "warning", fingerprint: ["{{ default }}", "PRICE_NF"] });
              throw new Error("not supported currency", { cause: error });
            }
            captureException(error, { level: "error" });
            entry.expiry = Date.now() + 10_000;
          },
        ),
    };
    quotes.set(coinPair, entry);
    return await entry.response;
  }
  async function getSettlement(currency: string, entity = entityOf(currency)) {
    const { [entity]: settlements } = await getSettlements();
    if (!settlements) throw new Error("missing settlement");
    return settlements[0];
  }
  async function getSettlements(chainId: number = chain.id) {
    const find = await getAddresses(chainId);
    return Object.fromEntries(
      entities.flatMap((entity) => {
        const [first, ...others] = find("SETTLEMENT", entity);
        return first ? [[entity, [first, ...others] satisfies [Address, ...Address[]]] as const] : [];
      }),
    );
  }
  async function getAddresses(chainId: number) {
    if (!company || Date.now() >= company.expiry) {
      const previous = company?.response;
      company = {
        expiry: Date.now() + 10 * 60_000,
        response: request(BankingResponse, "/crypto/v2/company", {}, undefined, "GET", 10_000).then(
          (value) => ({ at: Date.now(), value }),
          async (error: unknown) => {
            const last = await previous;
            if (!last || Date.now() - last.at >= 60 * 60_000) {
              company = undefined;
              throw error;
            }
            captureException(error, { level: "warning" });
            if (company) company.expiry = Math.min(company.expiry, last.at + 60 * 60_000);
            return last;
          },
        ),
      };
    }
    const {
      value: { banking },
    } = await company.response;
    const network = supportedChains[chainId];
    return (kind: "SETTLEMENT", entity: string) =>
      banking.addresses
        .filter(
          ({ acceptedNetworks, address, legalEntity, type }) =>
            type === kind &&
            legalEntity === entity &&
            network !== undefined &&
            acceptedNetworks.includes(network) &&
            safeParse(Address, address).success,
        )
        .map(({ address }) => parse(Address, address));
  }
  async function getSynthetic(externalId: string) {
    return await request(SyntheticResponse, `/crypto/v2/synthetics/${externalId}`, {}, undefined, "GET", 10_000).catch(
      (error: unknown) => {
        if (error instanceof ServiceError && typeof error.cause === "string" && error.cause.includes("SYNTHETIC_NF")) {
          return null;
        }
        throw error;
      },
    );
  }
  function getSupported(countryCode?: string): (typeof mantecaCurrencies)[number][] {
    if (!countryCode) return [];
    if (isDevelopment()) return currenciesByExchange.ARGENTINA;
    const exchange = countryExchange(countryCode);
    return exchange ? currenciesByExchange[exchange] : [];
  }
  async function getUser(account: Address): Promise<InferInput<typeof UserResponse> | null> {
    const externalId = account.replace("0x", "");
    return await request(UserResponse, `/crypto/v2/users/${externalId}`, {}, undefined, "GET", 10_000).catch(
      (error: unknown) => {
        if (error instanceof ServiceError && typeof error.cause === "string" && error.cause.includes("USER_NF")) {
          return null;
        }
        throw error;
      },
    );
  }
  async function getVirtualAccount(account: Address, currency: (typeof virtualCurrencies)[number]) {
    return await request(
      AccountResponse,
      `/wallet/v1/accounts/${virtualAccountId(account, currency)}`,
      {},
      undefined,
      "GET",
      10_000,
    ).then(
      (virtual) => (virtual.externalId === virtualAccountId(account, currency) ? virtual : null),
      (error: unknown) => {
        if (internalStatus(error) === "ACCOUNT_NF") return null;
        if (isDisabled(error)) return false as const;
        throw error;
      },
    );
  }
  async function initiateOnboarding(user: InferInput<typeof UserOnboarding>) {
    return await request(NewUserResponse, "/crypto/v2/onboarding-actions/initial", {}, user, "POST", 10_000);
  }
  // eslint-disable-next-line unicorn/consistent-function-scoping
  function isDevelopment(): boolean {
    return developmentChainIds.includes(chain.id as (typeof developmentChainIds)[number]);
  }
  async function lockPayment(lock: InferInput<typeof PaymentLock>) {
    if (!supportedChains[chain.id]) {
      captureException(new Error("manteca not supported chain id"), { level: "error", contexts: { chain } });
      throw new Error("not supported chain id");
    }
    const locked = await request(PaymentLockResponse, "/crypto/v2/payment-locks", {}, lock, "POST", 10_000).catch(
      (error: unknown) => {
        if (error instanceof ServiceError && typeof error.cause === "string") {
          const { cause } = error;
          if (cause.includes("amount has wrong value")) throw new Error("invalid amount", { cause: error });
          const refused = lockRefusals.find((status) => cause.includes(status));
          if (refused) {
            getActiveSpan()?.setAttributes({ "pay.rejection": refused });
            captureException(new Error(refused), { level: "warning", fingerprint: ["pay-lock-refused", refused] });
            throw new Error(lockRefusal[refused], { cause: error });
          }
          if (error.status < 500) {
            const refusal = safeParse(pipe(string(), parseJson(), object({ internalStatus: string() })), cause);
            const status = refusal.success ? refusal.output.internalStatus : undefined;
            switch (status) {
              case "PAYMENT_DESTINATION_MISSING_AMOUNT":
                getActiveSpan()?.setAttributes({ "pay.rejection": status });
                throw new Error("missing amount", { cause: error });
              case "PAYMENT_DESTINATION_EXPIRED":
                getActiveSpan()?.setAttributes({ "pay.rejection": status });
                throw new Error("expired pay", { cause: error });
              case "PAYMENT_DESTINATION_DECODING_ERROR":
              case "PAYMENT_DESTINATION_NOT_FOUND":
                if (lock.amount === undefined && parsePay(lock.paymentDestination)?.open) {
                  getActiveSpan()?.setAttributes({ "pay.rejection": status, "pay.pending": true });
                  throw new Error("missing amount", { cause: error });
                }
                getActiveSpan()?.setAttributes({ "pay.rejection": status });
                throw new Error("invalid pay", { cause: error });

              case "PAYMENT_DESTINATION":
              case "PAYMENT_DESTINATION_AMOUNT":
                getActiveSpan()?.setAttributes({ "pay.rejection": status });
                throw new Error("invalid pay", { cause: error });
            }
            if (cause.includes("PAYMENT_DESTINATION")) {
              getActiveSpan()?.setAttributes({ "pay.rejection": "unknown" });
              captureException(error, {
                level: "warning",
                fingerprint: ["pay-destination-unknown", status ?? "unknown"],
              });
              throw new Error("invalid pay", { cause: error });
            }
          }
          if (error.status === 403 && cause.includes("PERMISSIONS") && /not enabled for qr payments/i.test(cause)) {
            captureException(error, { level: "warning", fingerprint: ["pay-country-not-enabled"] });
            throw new Error("not supported currency", { cause: error });
          }
          if (error.status === 403 && cause.includes("PERMISSIONS") && /company has no such permission/i.test(cause)) {
            captureException(error, {
              level: "warning",
              fingerprint: ["pay-company-not-enabled", parsePay(lock.paymentDestination)?.currency ?? "unknown"],
            });
            throw new Error("not available", { cause: error });
          }
          const rejection = cause.includes("legalId has wrong value")
            ? "INVALID_LEGAL_ID"
            : (["PAYER_BLOCKED", "PAYER_NAME_MISMATCH", "RESTRICTED_NATIONALITY"] as const).find((status) =>
                cause.includes(status),
              );
          if (rejection) {
            getActiveSpan()?.setAttributes({ "pay.rejection": rejection });
            captureException(new Error(rejection), {
              level: "warning",
              fingerprint: ["pay-payer-rejected", rejection],
            });
            throw new Error("payer rejected", { cause: error });
          }
        }
        throw error;
      },
    );
    return { ...locked, paymentAsset: localDollars.get(locked.paymentAsset) ?? locked.paymentAsset };
  }
  async function activate(
    account: Address,
    user: InferInput<typeof UserResponse>,
    credentialId: string,
    persona: ReturnType<typeof createPersona>,
    redis: Redis,
    personaAccount?: PersonaAccount,
  ) {
    const accountCurrencies = currenciesByExchange[user.exchange].filter(isVirtual);
    const wallet = walletStatus(user);
    if (wallet && wallet !== "ACTIVE") {
      const accounts = await Promise.all(
        accountCurrencies.map((currency) =>
          getVirtualAccount(account, currency).catch((error: unknown) => {
            captureException(error, { level: "error" });
          }),
        ),
      );
      if (accounts.every((virtual) => virtual === false)) return;
    }
    switch (wallet) {
      case "ONBOARDING":
        return (await getKYCLink(account, user, credentialId, persona, redis, personaAccount)) ?? ("pending" as const);
      case "INACTIVE":
      case "UNKNOWN":
        throw new Error("manteca user inactive");
    }
    for (const currency of accountCurrencies) {
      if (
        await assignVirtualAccount(account, currency).then(
          (assigned) => {
            if (assigned === false) return false;
            if (!assigned.status) return true;
            switch (classify("virtual account", virtualAccountStatuses, assigned.status, "UNKNOWN")) {
              case "ACTIVE":
                return false;
              case "FAILED":
              case "INACTIVE":
                throw new Error("manteca user inactive");
              default:
                return true;
            }
          },
          (error: unknown) => {
            if (error instanceof Error && error.message === "wallet not active") return true;
            throw error;
          },
        )
      )
        return "pending" as const;
    }
  }
  async function onboarding(
    account: Address,
    credentialId: string,
    persona: ReturnType<typeof createPersona>,
    redis: Redis,
  ) {
    const externalId = account.replace("0x", "");
    if (supportedChains[chain.id] !== "OPTIMISM") throw new Error("not supported chain id");

    const mantecaUser = await getUser(account);
    const status = mantecaUser && classify("user", userStatuses, mantecaUser.status, "UNKNOWN");
    if (mantecaUser && status === "ACTIVE" && onboarded(mantecaUser)) {
      return await activate(account, mantecaUser, credentialId, persona, redis);
    }
    if (status === "INACTIVE" || status === "UNKNOWN") throw new Error("manteca user inactive");
    const declaration = mantecaUser && onboarded(mantecaUser) ? declaring(mantecaUser) : undefined;
    if (declaration?.status === "IN_PROGRESS") return "pending";
    if (declaration) throw new Error("missing declaration", { cause: declaration.reason });
    const personaAccount = await getPersonaAccount(persona, credentialId);
    if (!personaAccount) throw new Error("no persona account");
    const countryCode = personaAccount.attributes["country-code"];

    const identityDocument = await persona.getDocumentForManteca(
      personaAccount.attributes.fields.documents.value,
      countryCode,
    );
    if (!identityDocument) {
      throw new Error("no document", {
        cause: {
          country: countryCode,
          idClasses: personaAccount.attributes.fields.documents.value.map(({ value }) => value.id_class.value),
        },
      });
    }

    if (!mantecaUser) {
      const { user } = await initiateOnboarding({
        email: personaAccount.attributes["email-address"],
        legalId: personaAccount.attributes.fields.tin.value,
        externalId,
        type: "INDIVIDUAL",
        exchange: getExchange(countryCode),
        personalData: {
          birthDate: personaAccount.attributes.fields.birthdate.value,
          nationality: getNationality(countryCode),
          phoneNumber: personaAccount.attributes.fields.phone_number.value,
          surname: personaAccount.attributes.fields.name.value.last.value,
          name: personaAccount.attributes.fields.name.value.first.value,
          maritalStatus: "Soltero", // cspell:ignore soltero
          sex:
            personaAccount.attributes.fields.sex_1.value === "Male"
              ? "M"
              : personaAccount.attributes.fields.sex_1.value === "Female"
                ? "F"
                : "X",
          isFacta: !personaAccount.attributes.fields.isnotfacta.value, // cspell:ignore isnotfacta
          isPep: false,
          isFep: false,
          work: personaAccount.attributes.fields.economic_activity.value,
          ...(getExchange(countryCode) === "BRAZIL" && { address: getAddress(personaAccount) }),
        },
      }).catch(async (error: unknown) => {
        if (
          error instanceof ServiceError &&
          typeof error.cause === "string" &&
          error.cause.includes("legalId has wrong value")
        ) {
          throw new Error("invalid legal id", { cause: error });
        }
        if (!(error instanceof Error && error.name === "TimeoutError")) throw error;
        const created = await getUser(account).catch((error_: unknown) => {
          captureException(error_, {
            level: "warning",
            fingerprint: ["{{ default }}", "manteca onboarding read-back"],
          });
          return null;
        });
        if (!created) throw error;
        captureException(error, { level: "warning", fingerprint: ["{{ default }}", "manteca onboarding timeout"] });
        return { user: created };
      });
      const newStatus = classify("user", userStatuses, user.status, "UNKNOWN");
      if (newStatus === "ACTIVE" && onboarded(user)) {
        return await activate(account, user, credentialId, persona, redis, personaAccount);
      }
      if (newStatus === "INACTIVE" || newStatus === "UNKNOWN") throw new Error("manteca user inactive");
    }

    const document = await persona.getDocument(identityDocument.id_document_id.value);
    const front = document.attributes["front-photo"];
    if (!front?.url) throw new Error("front document URL not found");
    const back = document.attributes["back-photo"]?.url ? document.attributes["back-photo"] : front;

    const results = await Promise.allSettled([
      uploadIdentityFile(externalId, "FRONT", front.filename, front.url),
      uploadIdentityFile(externalId, "BACK", back.filename, back.url),
      acceptTermsAndConditions(externalId),
    ]);

    for (const result of results) {
      result.status === "rejected" && captureException(result.reason, { level: "error", extra: { account } });
    }
  }
  async function getKYCLink(
    account: Address,
    user: InferInput<typeof UserResponse>,
    credentialId: string,
    persona: ReturnType<typeof createPersona>,
    redis: Redis,
    personaAccount?: PersonaAccount,
  ) {
    const steps = kycSteps(user);
    if (!steps.data && !steps.liveness) return;
    const cache = `kyc:link:${account}`;
    const link = steps.liveness ? await redis.get(cache).catch(skipCache) : null;
    const result = await sendKYCSteps(
      user,
      link ? { ...steps, liveness: false } : steps,
      credentialId,
      persona,
      personaAccount,
    );
    if (link) return { url: link };
    if (result && result !== "not ready") await redis.set(cache, result.url, "EX", 300).catch(skipCache);
    return result;
  }
  async function sendKYCSteps(
    user: InferInput<typeof UserResponse>,
    steps: ReturnType<typeof kycSteps>,
    credentialId: string,
    persona: ReturnType<typeof createPersona>,
    known?: PersonaAccount,
  ) {
    const userAnyId = user.externalId ?? user.numberId;
    if (steps.data) {
      if (user.onboarding.BASIC_PERSONAL_DATA_DEFINITION_VA?.status === "FAILED") {
        captureException(new Error("manteca personal data failed"), { level: "warning" });
      }
      const personaAccount = known ?? (await getPersonaAccount(persona, credentialId));
      if (!personaAccount) throw new Error("no persona account");
      await request(
        object({}),
        "/wallet/v1/onboarding-actions/define-personal-data",
        {},
        {
          userAnyId,
          personalData: {
            nationality: getNationality(personaAccount.attributes["country-code"]),
            address: getAddress(personaAccount),
          },
        },
        "POST",
        10_000,
      ).catch((error: unknown) => {
        if (internalStatus(error) !== "USER_IS_ACTIVE") throw error;
      });
    }
    if (!steps.liveness) return;
    return await request(
      object({
        url: pipe(
          string(),
          check((link) => URL.canParse(link) && new URL(link).protocol === "https:", "invalid liveness link"),
        ),
      }),
      "/wallet/v1/onboarding-actions/perform-external-liveness",
      {},
      { userAnyId },
      "POST",
      10_000,
    ).then(
      (link) => link,
      (error: unknown) => {
        switch (internalStatus(error)) {
          case "USER_STATUS":
            captureException(error, { level: "warning" });
            return "not ready" as const;
          case "LIVENESS_URL_NOT_READY":
          case "LIVENESS_RESTART_FAILED":
            return "not ready" as const;
        }
        throw error;
      },
    );
  }
  async function rampOn(account: Address, tin: string | undefined, id: string, against: string, againstAmount: string) {
    const network = supportedChains[chain.id];
    if (!network) throw new Error("not supported chain id");
    const externalId = `${transfer}${id}`;
    return await request(
      SyntheticResponse,
      "/crypto/v2/synthetics/ramp-on",
      {},
      {
        externalId,
        userAnyId: account.replace("0x", ""),
        asset: "USDC",
        against,
        againstAmount,
        balanceSource: "VIRTUAL_ACCOUNT",
        destination: {
          address: account,
          network,
          ...(against === "BRL" &&
            tin && {
              declaration: {
                ownerCategory: "NON_VASP", // cspell:ignore VASP
                type: "SELF_CUSTODY",
                holder: { personType: "REAL", isNational: true, legalId: tin },
              },
            }),
        },
      },
      "POST",
      10_000,
    ).catch(async (error: unknown) => {
      if (error instanceof ServiceError && typeof error.cause === "string") {
        if (error.cause.includes("SYNTHETIC_EXISTS") || error.cause.includes("DUPLICATE_REQUEST")) {
          const synthetic = await getSynthetic(externalId);
          if (synthetic) return synthetic;
        }
        const { cause } = error;
        const rejection = (
          [
            ["BLOCKED_UIF", "blocked uif"],
            ["MIN_SIZE", "invalid order size"],
            ["NO_FUNDS", "no funds"],
            ["OPERATION_BLOCKED", "operation blocked"],
            ["USER_BLOCKED", "user blocked"],
            ["USER_NEEDS_EXTRA_DOC", "user needs extra doc"],
          ] as const
        ).find(([code]) => cause.includes(code));
        if (rejection) throw new Error(rejection[1], { cause: error });
      }
      throw error;
    });
  }
  async function refundPayment(
    userOpHash: string,
    address: Address,
    amount: bigint,
    currency: string,
    chainId: number,
  ) {
    const user = principal(payCountry(currency));
    if (!user) throw new Error("not supported currency");
    const entity = entityOf(currency);
    const network = supportedChains[chainId];
    if (!network) throw new Error("not supported chain id");
    const destination = { address, network };
    const { [network]: lock } = await request(
      WithdrawLocks,
      "/crypto/v2/withdraw-locks",
      {},
      { userAnyId: user, asset: "USDC", destination },
      "POST",
      10_000,
    );
    if (!lock) throw new Error("missing withdraw lock");
    const withdraw = await withdrawOrder({
      externalId: `refund-${userOpHash}`,
      userAnyId: user,
      legalEntity: entity,
      asset: "USDC",
      amount: formatUnits(amount, 6),
      withdrawLockCode: lock.code,
      destination,
    }).catch(async (error: unknown) => {
      if (error instanceof ServiceError && typeof error.cause === "string") {
        if (error.cause.includes("WITHDRAW_EXISTS")) {
          const existing = await getRefund(userOpHash);
          if (existing) return { ...existing, created: false };
        }
        if (error.cause.includes("NO_FUNDS")) throw new Error("no funds", { cause: error });
      }
      throw error;
    });
    if (parseUnits(withdraw.amount, 6) !== amount) {
      captureException(new Error("pay refund amount mismatch"), {
        level: "warning",
        contexts: {
          refund: { userOpHash, address, amount: String(amount), withdraw: withdraw.id, withdrawn: withdraw.amount },
        },
      });
    }
    await balances(user)
      .then(({ balances: { [entity]: { USDC: balance = "0" } = {} } }) => {
        const value = parseUnits(balance, 6);
        if (value < 500_000_000n) {
          const level = value < 250_000_000n ? "error" : "warning";
          captureException(new Error("pay reserve low"), {
            level,
            fingerprint: ["pay-reserve-low", entity, user, level],
            tags: { entity, principal: user },
            contexts: { reserve: { balance, userOpHash, withdraw: withdraw.id } },
          });
        }
      })
      .catch((error: unknown) => {
        captureException(error, { level: "error", contexts: { refund: { userOpHash, withdraw: withdraw.id } } });
      });
    return { created: true, ...withdraw };
  }
  async function topUp(userOpHash: string, amount: bigint, currency: string) {
    const network = supportedChains[chain.id];
    if (!network) throw new Error("not supported chain id");
    const user = principal(payCountry(currency));
    if (!user) throw new Error("not supported currency");
    const entity = entityOf(currency);
    const { banking } = await request(BankingResponse, `/crypto/v2/users/${user}`, {}, undefined, "GET", 10_000);
    const [address, ...others] = new Set(
      banking.addresses
        .filter(
          (deposit) =>
            deposit.type === "DEPOSIT" &&
            deposit.legalEntity === entity &&
            deposit.acceptedNetworks.includes(network) &&
            safeParse(Address, deposit.address).success,
        )
        .map((deposit) => parse(Address, deposit.address)),
    );
    if (!address) throw new Error("missing deposit address");
    if (others.length > 0) throw new Error("ambiguous deposit address");
    await request(
      object({}),
      "/crypto/v2/accounting/withdraws",
      {},
      {
        externalId: `topup-${userOpHash}`,
        group: entity,
        asset: "USDC",
        amount: formatUnits(amount, 6),
        network,
        source: "CREDIT",
        address,
      },
      "POST",
      10_000,
    ).catch((error: unknown) => {
      if (error instanceof ServiceError && typeof error.cause === "string") {
        if (error.cause.includes("WITHDRAW_EXISTS")) return;
        if (error.cause.includes("DUPLICATE_REQUEST")) {
          throw new Error("duplicate request", { cause: error });
        }
      }
      throw error;
    });
  }
  async function request<TInput, TOutput, TIssue extends BaseIssue<unknown>>(
    schema: BaseSchema<TInput, TOutput, TIssue>,
    path: `/${string}`,
    headers = {},
    body?: unknown,
    method: "GET" | "PATCH" | "POST" | "PUT" = body === undefined ? "GET" : "POST",
    timeout = 10_000,
  ) {
    const response = await fetch(`${url}${path}`, {
      method,
      headers: {
        ...headers,
        "md-api-key": key,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout),
    });

    if (!response.ok) {
      const text = await response.text();
      const json = text.replaceAll(
        /(?<!\bamount )has wrong value(?:\\.|[^"\\])*?(?=\. Value should |"|$)/g,
        "has wrong value ***",
      );
      let raw = text.replaceAll(/(?<!\bamount )has wrong value.*?(?=\. Value should |$)/gm, "has wrong value ***");
      let type: string | undefined;
      let detail: string | undefined;
      try {
        const payload = JSON.parse(json) as unknown;
        raw = json;
        if (typeof payload === "object" && payload !== null && !Array.isArray(payload)) {
          const p = payload as Record<string, unknown>;
          if (typeof p.internalStatus === "string" && p.internalStatus)
            type = p.internalStatus.toLowerCase().replaceAll(/(?:^|_)\w/g, (c) => c.slice(-1).toUpperCase());
          if (Array.isArray(p.errors) && typeof p.errors[0] === "string" && p.errors[0])
            detail = p.errors[0].replace(/(has wrong value).*/, "$1");
          else if (typeof p.message === "string" && p.message) detail = p.message;
        }
      } catch {} // eslint-disable-line no-empty -- non-json manteca errors use fallback classification
      throw new ServiceError("Manteca", response.status, raw, type, detail);
    }
    const rawBody = await response.arrayBuffer();
    if (rawBody.byteLength === 0) return parse(schema, {});
    const payload = (() => {
      try {
        return JSON.parse(new TextDecoder().decode(rawBody)) as unknown;
      } catch {
        throw new Error("unexpected manteca body");
      }
    })();
    return parse(schema, payload);
  }
  async function uploadDeclaration(account: Address, file: Uint8Array<ArrayBuffer>) {
    const { url: destination } = await request(
      UploadIdentityFileResponse,
      "/crypto/v2/onboarding-actions/upload-fep-documentation",
      {},
      { userAnyId: account.replace("0x", ""), fileName: "declaration.pdf" },
      "POST",
      10_000,
    );
    const response = await fetch(destination, {
      method: "PUT",
      headers: { "content-type": "application/pdf" },
      body: file,
      signal: AbortSignal.timeout(10_000),
    });
    await uploaded(response);
  }
  async function uploadIdentityFile(
    userAnyId: string,
    side: "BACK" | "FRONT",
    fileName: string,
    documentURL: string,
  ): Promise<void> {
    await withRetry(
      async () => {
        const { url: presignedURL } = await request(
          UploadIdentityFileResponse,
          "/crypto/v2/onboarding-actions/upload-identity-image",
          {},
          { userAnyId, fileName, side },
          "POST",
          10_000,
        );
        await forwardFileToURL(documentURL, presignedURL);
      },
      {
        delay: 1000,
        retryCount: 2,
        shouldRetry: ({ error }) => {
          captureException(error, { level: "warning", fingerprint: ["{{ default }}", "upload identity file"] });
          return true;
        },
      },
    );
  }
  async function withdrawBalance(
    userNumberId: string,
    asset: string,
    address: Address,
    {
      amount,
      cap = false,
      externalId,
      legalEntity,
      network,
      retry = true,
    }: {
      amount: string;
      cap?: boolean;
      externalId: string;
      legalEntity?: string;
      network?: (typeof networks)[number];
      retry?: boolean;
    },
  ) {
    if (parseUnits(amount, 18) <= 0n) return false;
    const userBalances = await balances(userNumberId);
    const assetBalance =
      (legalEntity
        ? userBalances.balances[legalEntity]?.[asset]
        : userBalances.balance[asset as keyof typeof userBalances.balance]) ?? "0";
    const short = parseUnits(assetBalance, 18) < parseUnits(amount, 18);
    if (short) {
      const existing = await getWithdraw(externalId);
      if (existing) return existing.status !== "CANCELLED";
      captureException(new Error(retry ? "manteca withdraw above balance" : "manteca leftover not returned"), {
        level: retry ? "warning" : "error",
        fingerprint: [
          retry ? "manteca-withdraw-above-balance" : "manteca-leftover-not-returned",
          legalEntity ?? "total",
        ],
        tags: { legalEntity: legalEntity ?? "total" },
        contexts: { withdraw: { externalId, asset, legalEntity, amount, balance: assetBalance } },
      });
      if (!retry) return false;
      if (!cap || parseUnits(assetBalance, 18) * 100n < parseUnits(amount, 18) * 99n) {
        throw new Error("manteca balance short");
      }
    }

    if (!network && supportedChains[chain.id] !== "OPTIMISM") {
      captureException(new Error("manteca not supported chain id"), { level: "error", contexts: { chain } });
      throw new Error("not supported chain id");
    }

    return await withdrawOrder({
      externalId,
      userAnyId: userNumberId,
      legalEntity,
      asset,
      amount: short ? assetBalance : amount,
      destination: { address, network: network ?? "OPTIMISM" },
    }).then(
      (withdraw) => withdraw.status !== "CANCELLED",
      async (error: unknown) => {
        if (
          error instanceof ServiceError &&
          typeof error.cause === "string" &&
          error.cause.includes("WITHDRAW_EXISTS")
        ) {
          const existing = await getWithdraw(externalId);
          return existing !== null && existing.status !== "CANCELLED";
        }
        throw error;
      },
    );
  }
  async function withdrawOrder(withdraw: InferInput<typeof Withdraw>) {
    return await request(WithdrawResponse, "/crypto/v2/withdraws", {}, withdraw, "POST", 10_000);
  }
  async function getDepositDetails(
    account: Address,
    currency: (typeof mantecaCurrencies)[number],
    exchange: (typeof exchanges)[number],
  ) {
    const network = `${currency}-${exchange}` as const;
    switch (network) {
      case "ARS-ARGENTINA":
        return [
          {
            beneficiaryName: "Sixalime Sas", // cspell:ignore Sixalime
            cbu: "0000234100000000000529",
            depositAlias: "exa.ars",
            displayName: "CVU",
            estimatedProcessingTime: "300",
            fee: "0.0",
            network: "ARG_FIAT_TRANSFER",
          } as const,
        ];
      case "USD-ARGENTINA":
        return [
          {
            beneficiaryName: "Sixalime Sas", // cspell:ignore Sixalime
            cbu: "4310009942700000124934",
            depositAlias: "exa.usd",
            displayName: "CBU",
            estimatedProcessingTime: "300",
            fee: "0.0",
            network: "ARG_FIAT_TRANSFER",
          } as const,
        ];
      case "BRL-BRAZIL": {
        const virtual = await getVirtualAccount(account, "BRL");
        if (virtual === false) throw new Error("not supported currency");
        const status = virtual && classify("virtual account", virtualAccountStatuses, virtual.status ?? "", "UNKNOWN");
        const beneficiaryName = virtual?.qrCode && parsePay(virtual.qrCode)?.merchant;
        if (status === "ACTIVE" && virtual?.qrCode && beneficiaryName) {
          return [
            {
              network: "PIX-BR",
              displayName: "PIX BR",
              beneficiaryName,
              brCode: virtual.qrCode,
              fee: "0.0",
              estimatedProcessingTime: "300",
            } as const,
          ];
        }
        if (status && status !== "PENDING") {
          captureException(new Error("virtual account unavailable"), {
            level: "error",
            contexts: { details: { currency, status, qrCode: !!virtual.qrCode } },
          });
        }
        throw new Error("account pending");
      }
      default:
        captureException(new Error("manteca not supported currency"), {
          level: "error",
          contexts: { details: { currency, exchange } },
        });
        throw new Error("not supported currency");
    }
  }
}

export async function lastOfframp(
  database: NodePgDatabase<typeof schema>,
  credentialId: string,
): Promise<null | {
  claimed: boolean;
  queued?: string[];
  quoted?: true;
  reclaimable: false | Record<string, string>;
  settled: boolean;
  synthetic: string;
}> {
  const row = await database.query.transactions.findFirst({
    where: and(
      eq(transactions.credentialId, credentialId),
      sql`${transactions.payload}->>'type' = 'offramp'`,
      sql`(${transactions.payload} ? 'expireAt' OR ${transactions.payload} ? 'operation')`,
    ),
    orderBy: sql`((${transactions.payload} ? 'claim' OR ${transactions.payload} ? 'operation') AND coalesce(${transactions.payload}->>'status', '') NOT IN ('COMPLETED', 'CANCELLED')) DESC, CASE WHEN ${transactions.payload} ? 'operation' AND coalesce(${transactions.payload}->>'status', '') NOT IN ('COMPLETED', 'CANCELLED') THEN (${transactions.payload}->>'priceExpireAt')::timestamptz END ASC NULLS LAST, (${transactions.payload} ? 'reclaimable' AND NOT ${transactions.payload} ? 'reclaimed') DESC, coalesce((${transactions.payload}->>'expireAt')::bigint, (extract(epoch from (${transactions.payload}->>'priceExpireAt')::timestamptz) * 1000)::bigint) DESC, ${transactions.id} COLLATE "C" DESC`, // cspell:ignore timestamptz
    columns: { id: true, payload: true },
  });
  if (!row) return null;
  const reclaimable = safeParse(Reclaimable, row.payload);
  const settled = is(object({ status: picklist(["COMPLETED", "CANCELLED"]) }), row.payload);
  const quoted = is(object({ operation: string(), priceCode: string() }), row.payload);
  const queued =
    quoted && !settled
      ? await database.query.transactions.findMany({
          where: and(
            eq(transactions.credentialId, credentialId),
            ne(transactions.id, row.id),
            sql`${transactions.payload}->>'type' = 'offramp'`,
            sql`(${transactions.payload} ? 'claim' OR ${transactions.payload} ? 'operation')`,
            sql`coalesce(${transactions.payload}->>'status', '') NOT IN ('COMPLETED', 'CANCELLED')`,
          ),
          orderBy: sql`(${transactions.payload}->>'priceExpireAt')::timestamptz ASC NULLS LAST, ${transactions.id} COLLATE "C"`,
          columns: { id: true },
        })
      : [];
  return {
    claimed: is(object({ claim: string() }), row.payload) || is(object({ operation: string() }), row.payload),
    ...(is(object({ priceCode: string() }), row.payload) && { quoted: true as const }),
    ...(queued.length > 0 && { queued: queued.map(({ id }) => id) }),
    settled,
    reclaimable:
      reclaimable.success && !is(object({ reclaimed: boolean() }), row.payload)
        ? reclaimable.output.reclaimable
        : false,
    synthetic: row.id,
  };
}

const Reclaimable = object({ reclaimable: record(string(), string()) });

export async function topUpOfframp(
  provider: Pick<ReturnType<typeof manteca>, "topUp">,
  id: string,
  account: Address,
  amount: bigint,
  currency: string,
) {
  await provider.topUp(id, amount, currency).catch((error: unknown) => {
    captureException(new Error("offramp top up failed", { cause: error }), {
      level: "error",
      fingerprint: ["offramp-top-up-failed"],
      contexts: { refund: { id, account, amount: String(amount), currency } },
    });
  });
}

export async function refundOfframp(
  provider: Pick<ReturnType<typeof manteca>, "getRefund" | "refundPayment" | "topUp">,
  id: string,
  account: Address,
  amount: bigint,
  currency: string,
  chainId: number,
) {
  const refund = await provider.refundPayment(id, account, amount, currency, chainId).catch(async (error: unknown) => {
    let refused: Error;
    if (
      error instanceof Error &&
      ["missing withdraw lock", "no funds", "not supported chain id", "not supported currency"].includes(error.message)
    ) {
      refused = error;
    } else if (
      error instanceof ServiceError &&
      error.status >= 400 &&
      error.status < 500 &&
      ![401, 403, 408, 429].includes(error.status) &&
      !(typeof error.cause === "string" && /DUPLICATE_REQUEST|WITHDRAW_EXISTS/.test(error.cause))
    ) {
      refused = new Error("refund refused", { cause: error });
    } else {
      throw error;
    }
    return (await provider.getRefund(id)) ?? refused;
  });
  if (refund instanceof Error) return refund;
  if (refund.status === "CANCELLED") return new Error("refund canceled");
  await topUpOfframp(provider, id, account, amount, currency);
  return refund;
}

export async function recoverFiat(
  database: NodePgDatabase<typeof schema>,
  provider: Pick<ReturnType<typeof manteca>, "convertFiat">,
  credentialId: string,
  userAnyId: string,
  refused?: (asset: string, error: Error) => Promise<void>,
  known?: Awaited<ReturnType<typeof lastOfframp>>,
  onesignal?: Pick<ReturnType<typeof createOnesignal>, "sendPushNotification">,
  own?: string,
) {
  const last = known === undefined ? await lastOfframp(database, credentialId) : known;
  const pending = await database.query.transactions.findMany({
    where: and(
      eq(transactions.credentialId, credentialId),
      sql`${transactions.payload}->>'type' = 'offramp'`,
      sql`${transactions.payload} ? 'reclaimable'`,
      sql`NOT ${transactions.payload} ? 'reclaimed'`,
    ),
    columns: { id: true, payload: true },
  });
  const owed = new Map<string, bigint>();
  for (const { payload } of pending) {
    if (!is(Reclaimable, payload)) continue;
    for (const [asset, amount] of Object.entries(payload.reclaimable)) {
      owed.set(asset, (owed.get(asset) ?? 0n) + parseUnits(amount, 18));
    }
  }
  const state =
    last && owed.size > 0
      ? {
          ...last,
          reclaimable: Object.fromEntries([...owed].map(([asset, amount]) => [asset, formatUnits(amount, 18)])),
        }
      : last;
  const reclaimed = await (refused
    ? provider.convertFiat(userAnyId, state, refused)
    : provider.convertFiat(userAnyId, state));
  if (reclaimed !== undefined && pending.length > 0) {
    await database
      .update(transactions)
      .set({ payload: sql`${transactions.payload} || ${JSON.stringify({ reclaimed })}::jsonb` })
      .where(
        inArray(
          transactions.id,
          pending.map(({ id }) => id),
        ),
      );
    const told = pending.filter(({ id }) => id !== own);
    if (!reclaimed && onesignal && told.length > 0) {
      const fiat = new Map<string, bigint>();
      for (const { payload } of told) {
        if (!is(Reclaimable, payload)) continue;
        for (const [asset, amount] of Object.entries(payload.reclaimable)) {
          fiat.set(asset, (fiat.get(asset) ?? 0n) + parseUnits(amount, 18));
        }
      }
      captureEvent({
        message: "MantecaOfframpReclaimRefused",
        level: "error",
        contexts: {
          reclaim: {
            offramps: told.map(({ id }) => id),
            fiat: Object.fromEntries([...fiat].map(([asset, amount]) => [asset, formatUnits(amount, 18)])),
          },
        },
      });
      const account = await database.query.credentials
        .findFirst({ columns: { account: true }, where: eq(credentials.id, credentialId) })
        .then((credential) => credential?.account);
      for (const { id } of told) {
        if (!account) break;
        await onesignal
          .sendPushNotification({
            userId: account,
            headings: t("Withdraw canceled"),
            contents: t("Contact support to recover your funds."),
            idempotencyKey: v5(`https://exact.ly/offramp/${id}/reclaim`, v5.URL),
          })
          .catch((error: unknown) => captureException(error, { level: "error" }));
      }
    }
  }
  return reclaimed;
}

export function noFunds(error: unknown) {
  return (
    error instanceof ServiceError &&
    error.status < 500 &&
    typeof error.cause === "string" &&
    error.cause.includes("NO_FUNDS")
  );
}

export const currencies = ["ARS", "BRL", "USD"] as const;
const developmentChainIds = [baseSepolia.id, optimismSepolia.id] as const;
export const networks = ["BASE", "OPTIMISM"] as const;

export const supportedChains: Record<number, (typeof networks)[number] | undefined> = {
  [base.id]: "BASE",
  [baseSepolia.id]: "BASE",
  [optimism.id]: "OPTIMISM",
  [optimismSepolia.id]: "OPTIMISM",
} as const;

export const withdrawStatuses = ["PENDING", "EXECUTED", "CANCELLED"] as const;
export const Withdraw = object({
  externalId: optional(string()),
  userAnyId: string(),
  legalEntity: optional(string()),
  asset: string(),
  amount: string(),
  withdrawLockCode: optional(string()),
  destination: object({ address: Address, network: picklist(networks) }),
});

const WithdrawLocks = record(string(), object({ code: string(), cost: string() }));

export const WithdrawResponse = object({
  id: string(),
  numberId: string(),
  userExternalId: optional(string()),
  amount: string(),
  status: picklist(withdrawStatuses),
});

export const Order = object({
  externalId: optional(string()),
  userAnyId: string(),
  side: picklist(["BUY", "SELL"]),
  asset: string(),
  against: string(),
  againstAmount: string(),
  disallowDebt: boolean(),
});

export const orderStatuses = ["PENDING", "COMPLETED", "CANCELLED"] as const;
export const OrderResponse = object({
  id: string(),
  numberId: string(),
  userExternalId: optional(string()),
  status: picklist(orderStatuses),
});

export const OnRampSynthetic = object({
  userAnyId: string(),
  asset: string(),
  against: string(),
  againstAmount: string(),
  priceCode: optional(string()),
  disallowDebt: boolean(),
  destination: object({
    address: Address,
    network: picklist(["ETHEREUM", "BINANCE", "POLYGON", "OPTIMISM", "INTERNAL"]),
  }),
});

export const PaymentLock = object({
  paymentDestination: string(),
  amount: optional(string()),
  against: optional(string()),
  sender: object({ legalIdNationality: string(), legalId: string(), name: string(), surname: string() }),
});

export const PaymentLockResponse = object({
  code: optional(string()),
  type: string(),
  companyId: string(),
  userId: string(),
  userNumberId: string(),
  userExternalId: optional(string()),
  sender: optional(object({ legalId: string(), exchange: nullish(string()) })),
  paymentRecipientName: optional(string()),
  paymentRecipientLegalId: optional(string()),
  paymentAssetAmount: string(),
  paymentAsset: string(),
  paymentPrice: optional(string()),
  paymentAgainstAmount: string(),
  expireAt: string(),
  creationTime: string(),
});

export const syntheticStatuses = ["STARTING", "ACTIVE", "PAUSED", "WAITING", "COMPLETED", "CANCELLED"] as const;
export const SyntheticState = union([
  picklist(syntheticStatuses),
  pipe(
    unknown(),
    transform((status) => {
      captureException(new Error("unknown synthetic status"), {
        level: "error",
        fingerprint: ["manteca-unknown-synthetic-status", typeof status === "string" ? status : typeof status],
        contexts: { synthetic: { status } },
      });
      return "WAITING" as const;
    }),
  ),
]);
export const SyntheticResponse = object({
  id: string(),
  numberId: string(),
  externalId: optional(string()),
  status: SyntheticState,
  type: string(),
  details: optional(
    fallback(nullable(object({ refundedByRecipient: optional(fallback(nullable(boolean()), null)) })), null),
  ),
  stages: optional(
    fallback(
      nullable(
        record(
          string(),
          object({
            stageType: optional(fallback(nullable(string()), null)),
            errors: optional(fallback(nullable(array(string())), null)),
            internalRefund: optional(fallback(nullable(boolean()), null)),
          }),
        ),
      ),
      null,
    ),
  ),
});

const lockRefusal = {
  MERCHANT_BLOCKED: "merchant blocked",
  PAYMENT_MAX_AMOUNT: "max amount",
  PAYMENT_DESTINATION_DECODING_DISABLED: "pay unavailable",
  FAILED_TO_CONNECT_WITH_PROVIDER: "pay unavailable",
} as const;
const lockRefusals = Object.keys(lockRefusal) as (keyof typeof lockRefusal)[];

export const payFailures = ["P1", "P2", "P3", "P4", "P5", "P6", "P7", "P8"] as const;
export function payFailure(
  stages: null | Record<string, { errors?: null | readonly string[]; stageType?: null | string }> | undefined,
) {
  const last = Object.values(stages ?? {})
    .filter(({ stageType }) => stageType === "WITHDRAW")
    .flatMap(({ errors }) => errors ?? [])
    .at(-1);
  const code = last && /^(P\d+)\s*:/.exec(last)?.[1];
  return payFailures.find((failure) => failure === code);
}

export const Amount = pipe(
  string(),
  regex(/^(?:\d+|\d*\.\d+)$/),
  check((value) => Number.isFinite(Number(value)) && Number(value) > 0),
);

const Nationality = picklist(["ARGENTINA", "BRAZIL", "COLOMBIA"]);
export const Offramp = object({
  externalId: string(),
  userAnyId: string(),
  asset: literal("USDC"),
  against: picklist(["ARS", "BRL", "COP"]),
  assetAmount: string(),
  priceCode: optional(string()),
  skipDeposit: literal(true),
  disallowBalance: literal(true),
  originDeclaration: optional(
    object({
      ownerCategory: literal("NON_VASP"), // cspell:ignore VASP
      type: literal("SELF_CUSTODY"),
      holder: object({ personType: literal("REAL"), isNational: literal(true), legalId: string() }),
    }),
  ),
  destination: object({ address: string(), network: picklist(["BANK_TRANSFER", "BREB", "PIX"]) }),
  sender: optional(
    object({
      legalIdNationality: Nationality,
      legalId: string(),
      name: string(),
      surname: string(),
    }),
  ),
  recipient: optional(object({ legalIdNationality: Nationality })),
});

export const offramps = {
  ARS: { exchange: "ARGENTINA", group: "CRYPTO_ARG", network: "BANK_TRANSFER" },
  BRL: { exchange: "BRAZIL", group: "CRYPTO_GLOBAL", network: "PIX" },
  COP: { exchange: "COLOMBIA", group: "CRYPTO_GLOBAL", network: "BREB" },
} as const satisfies Record<
  InferInput<typeof Offramp>["against"],
  { exchange: (typeof exchanges)[number]; group: string; network: InferInput<typeof Offramp>["destination"]["network"] }
>;

function shapeless(error: unknown): never {
  if (error instanceof ValiError) {
    throw new Error("unexpected manteca response", {
      cause: error.issues.map((issue: BaseIssue<unknown>) => ({ type: issue.type, path: getDotPath(issue) })),
    });
  }
  if (error instanceof ServiceError)
    throw Object.assign(new ServiceError(error.service, error.status), { name: error.name });
  throw error;
}

export const PriceLockResponse = object({ code: string(), price: Amount, expireAt: string() });

export const OfframpQuote = object({
  type: literal("offramp"),
  currency: picklist(["ARS", "BRL", "COP"]),
  usdc: string(),
  assetAmount: optional(string()),
  limit: optional(string()),
  to: string(),
  holder: object({ name: optional(string()), legalId: optional(string()) }),
  price: string(),
  priceCode: string(),
  priceExpireAt: string(),
  tin: optional(string()),
  sender: optional(object({ legalId: string(), name: string(), surname: string() })),
});

export const OfframpSynthetic = object({
  externalId: optional(string()),
  userExternalId: optional(string()),
  status: SyntheticState,
  expireAt: optional(string()),
  details: nullish(object({ depositAddress: optional(unknown()), price: optional(unknown()) }), {}),
  stages: optional(
    object({
      "1": optional(object({ stageType: string(), expireAt: optional(string()) })),
      "2": optional(
        object({
          stageType: string(),
          side: optional(string()),
          asset: optional(string()),
          against: optional(string()),
          assetAmount: optional(Amount),
          price: optional(unknown()),
        }),
      ),
    }),
    {},
  ),
});

export function offrampExpiry(synthetic: InferOutput<typeof OfframpSynthetic>) {
  return synthetic.expireAt ?? synthetic.stages["1"]?.expireAt;
}

export function offrampPrice(synthetic: InferOutput<typeof OfframpSynthetic>) {
  return [synthetic.stages["2"]?.price, synthetic.details.price].find((quoted) => is(Amount, quoted));
}

export function offrampAmount(synthetic: InferOutput<typeof OfframpSynthetic>) {
  return offrampOrder(synthetic)?.amount;
}

export function offrampOrder(synthetic: InferOutput<typeof OfframpSynthetic>) {
  const order = synthetic.stages["2"];
  if (
    order?.stageType !== "ORDER" ||
    order.side !== "SELL" ||
    order.asset !== "USDC" ||
    !is(Offramp.entries.against, order.against) ||
    !order.assetAmount ||
    order.assetAmount.split(".")[1]?.slice(6).replaceAll("0", "")
  ) {
    return;
  }
  return { amount: order.assetAmount, currency: order.against };
}

export function withdrawable(amount: bigint) {
  return amount - (amount % 10n ** 12n);
}

export const DestinationResponse = looseObject({
  exchange: string(),
  asset: string(),
  destination: string(),
  recipientName: optional(string()),
  recipientLegalId: optional(string()),
  accountType: optional(string()),
});

export const RampSyntheticResponse = looseObject({
  id: string(),
  userExternalId: string(),
  userNumberId: string(),
  details: optional(
    looseObject({ assetAmountOperated: optional(string()), againstAmountOperated: optional(string()) }),
    {},
  ),
  stages: record(
    string(),
    looseObject({
      stageType: string(),
      against: nullish(string()),
      legalEntity: nullish(string()),
      amount: nullish(string()),
      asset: nullish(string()),
      assetToRefund: nullish(string()),
      amountToRefund: nullish(string()),
      internalRefund: nullish(boolean()),
      depositIds: nullish(array(string())),
      detectedAmount: nullish(string()),
      orderId: nullish(string()),
      destination: optional(unknown()),
    }),
  ),
});

export const PublicOrder = object({
  id: string(),
  userNumberId: string(),
  legalEntity: nullish(string()),
  status: picklist(orderStatuses),
  side: picklist(["BUY", "SELL"]),
  asset: string(),
  assetAmount: string(),
  filledAmount: string(),
});

export const DepositResponse = object({ network: nullish(string()) });

const AccountResponse = object({
  externalId: nullish(string()),
  qrCode: nullish(string()),
  status: nullish(string()),
});
const TransferResponse = object({ to: nullish(string()) });

const BankingResponse = object({
  banking: object({
    addresses: array(
      object({
        acceptedNetworks: optional(array(string()), []),
        address: string(),
        legalEntity: string(),
        type: string(),
      }),
    ),
  }),
});

const Principals = new Map(
  rawTimeZones.map(({ countryCode, countryName }) => [
    `Exactly-${countryName
      .normalize("NFD")
      .replaceAll(/[\u0300-\u036F]/g, "")
      .toLowerCase()
      .replaceAll(/[^a-z]+/g, "-")
      .replaceAll(/^-|-$/g, "")}`,
    countryCode,
  ]),
);
export function payDocument(
  documents: readonly { value: InferOutput<typeof IdentityDocument> }[],
  countries: readonly string[] | string,
  live: readonly string[] = [],
) {
  const fits = (value: InferOutput<typeof IdentityDocument>, group: readonly string[]) =>
    value.id_issuing_country.value === "AR"
      ? payClass(value) === "id" || payClass(value) === "dl" || !group.includes("AR")
      : value.id_issuing_country.value !== "BR" || !group.includes("BR");
  const required = typeof countries === "string" ? [countries] : countries;
  const accepted = documents.map(({ value }) => value).filter((value) => fits(value, required));
  const document = ["id", "cpf", "pp", "dl"]
    .map((idClass) => {
      const ofClass = accepted.filter((value) => payClass(value) === idClass);
      const shared = ofClass.filter((value) => fits(value, live));
      return (
        shared.findLast(({ id_issuing_country: { value } }) => required.includes(value)) ??
        shared.findLast(({ id_issuing_country: { value } }) => live.includes(value)) ??
        shared.at(-1) ??
        ofClass.findLast(({ id_issuing_country: { value } }) => required.includes(value)) ??
        ofClass.at(-1)
      );
    })
    .find((found) => found !== undefined);
  return (
    document && {
      legalId:
        payClass(document) === "dl" ? document.id_number.value.replaceAll(/[.\s]/g, "") : document.id_number.value,
      legalIdNationality: document.id_issuing_country.value,
    }
  );
}

export function payClass({
  id_class: { value: idClass },
  id_number: { value: number },
  id_issuing_country: { value: issuer },
}: InferOutput<typeof IdentityDocument>) {
  if (idClass === "id" || idClass === "pp") return idClass;
  if (idClass === "cpf" && issuer === "BR" && isCPF(number)) return idClass;
  if (idClass === "dl" && issuer === "AR" && /^(?!0+$)\d{7,8}$/.test(number.replaceAll(/[.\s]/g, ""))) return idClass;
}

export function isCPF(value: string) {
  const digits = value.replaceAll(/[\s./-]/g, "");
  return (
    /^(?!(\d)\1{10}$)\d{11}$/.test(digits) &&
    [9, 10].every(
      (length) =>
        ((Array.from({ length }, (_, index) => length + 1 - index).reduce(
          (total, weight, index) => total + weight * Number(digits[index]),
          0,
        ) *
          10) %
          11) %
          10 ===
        Number(digits[length]),
    )
  );
}

export async function withLicenses(
  persona: Pick<ReturnType<typeof createPersona>, "getDocument">,
  documents: readonly { value: InferOutput<typeof IdentityDocument> }[],
  ...groups: (readonly string[])[]
) {
  if (!licenseWins(documents, ...groups)) return documents;
  return [...documents, ...(await licenseDocuments(persona, documents))];
}

export function licenseWins(
  documents: readonly { value: InferOutput<typeof IdentityDocument> }[],
  ...groups: (readonly string[])[]
) {
  if (documents.some(({ value }) => value.id_class.value === "cpf")) return false;
  const probes = documents
    .filter(({ value }) => value.id_class.value === "dl" && value.id_issuing_country.value === "BR")
    .map(({ value }) => ({ value: { ...value, id_class: { value: "cpf" }, id_number: { value: "11144477735" } } }));
  return groups.some((countries) => payDocument([...documents, ...probes], countries)?.legalId === "11144477735");
}

export async function licenseDocuments(
  persona: Pick<ReturnType<typeof createPersona>, "getDocument">,
  documents: readonly { value: InferOutput<typeof IdentityDocument> }[],
) {
  const licenses = await Promise.all(
    documents
      .filter(({ value }) => value.id_class.value === "dl" && value.id_issuing_country.value === "BR")
      .map(async ({ value }) => {
        const { attributes } = await persona.getDocument(value.id_document_id.value);
        const number = attributes["document-number"]?.replaceAll(/\D/g, "");
        return number && isCPF(number)
          ? [{ value: { ...value, id_class: { value: "cpf" }, id_number: { value: number } } }]
          : [];
      }),
  );
  return licenses.flat();
}

export function payStep(documents: readonly { value: InferOutput<typeof IdentityDocument> }[], country: string) {
  if (payDocument(documents, country)) return;
  const issuers = new Set(documents.map(({ value }) => value.id_issuing_country.value));
  if (country !== "BR" || issuers.size === 0 || [...issuers].some((issuer) => issuer !== "BR")) return "document";
}

export async function payAvailability(
  credentialId: string,
  country: string | undefined,
  { getPayCountries }: Pick<ReturnType<typeof manteca>, "getPayCountries">,
  persona: Pick<ReturnType<typeof createPersona>, "getAccount" | "getDocument">,
): Promise<InferOutput<typeof PayAvailability>> {
  const [countries, account] = await Promise.all([getPayCountries(), getPayAccount(credentialId, persona)]);
  if (!account) getActiveSpan()?.setAttributes({ "pay.exit": "no persona account" });
  const stored = account?.attributes.fields.documents.value ?? [];
  const live = currenciesOf(countries);
  const documents = await withLicenses(
    persona,
    stored,
    ...live.map((currency) => [payCountry(currency)]).filter((group) => !payDocument(stored, group)),
  );
  const payable = live.filter((currency) => !!payDocument(documents, payCountry(currency)));
  if (payable.some((currency) => payCountry(currency) === country)) return { available: true, currencies: payable };
  const step = country && countries.includes(country) && account ? payStep(documents, country) : undefined;
  return { available: false, currencies: payable, ...(step && { step }) };
}

export async function getPayAccount(
  credentialId: string,
  persona: Pick<ReturnType<typeof createPersona>, "getAccount">,
) {
  return persona.getAccount(credentialId, "pay").catch((error: unknown): undefined => {
    if (error instanceof ValiError && error.issues.every((issue: BaseIssue<unknown>) => isMissingOrNull(issue))) {
      return;
    }
    throw error;
  });
}

export const payCurrencies = pipe(string(), regex(/^[A-Z]{3}$/));

export const PayAvailability = object({
  available: boolean(),
  currencies: array(payCurrencies),
  step: optional(literal("document")),
});

export const TimeZone = optional(
  pipe(
    string(),
    transform((zone) => getCountryCode(zone) ?? ""),
  ),
);

const localDollars = new Map(
  Object.entries(world).flatMap(([country, { currency: tenders }]) =>
    tenders.includes("USD")
      ? tenders
          .filter((tender) => tender !== "USD" && tender.startsWith(country))
          .map((tender): [string, string] => [`${tender.slice(0, 1)}USD`, tender])
      : [],
  ),
);
export function payCountry(currency: string) {
  return currency.slice(0, 2);
}
export function currenciesOf(countries: readonly string[]) {
  return Intl.supportedValuesOf("currency").filter((currency) => countries.includes(payCountry(currency)));
}
const entities = ["WALLET_ARG", "CRYPTO_GLOBAL", "CRYPTO_ARG"] as const;
export function entityOf(currency: string) {
  return currency === "ARS" ? "WALLET_ARG" : "CRYPTO_GLOBAL";
}
function principal(country: string) {
  return [...Principals].find(([, code]) => code === country)?.[0];
}
export const CompanyUser = custom<`Exactly-${string}`>((value) => typeof value === "string" && Principals.has(value));
export function refundCurrency(
  sent: readonly { receiver: Address }[],
  settlements: Partial<Record<string, readonly Address[]>> | undefined,
  paid = "ARS",
) {
  return sent.some(({ receiver }) => settlements?.[entityOf(paid)]?.includes(receiver)) ? paid : undefined;
}

export const QuoteResponse = object({ ticker: string(), timestamp: string(), buy: string(), sell: string() });

export const limitTypes = ["EXCHANGE", "REMITTANCE", "VIRTUAL_ACCOUNTS"] as const;
export const LimitsResponse = array(
  object({
    exchangeCountry: string(),
    asset: string(),
    type: picklist(limitTypes),
    yearlyLimit: string(),
    availableYearlyLimit: string(),
    monthlyLimit: string(),
    availableMonthlyLimit: string(),
  }),
);

const OperationLimits = object({ order: object({ min: string(), max: optional(string()), currency: string() }) });

export const BalancesResponse = object({
  userId: string(),
  userNumberId: string(),
  userExternalId: optional(string()),
  balance: object({
    ARS: optional(string()),
    USD: optional(string()),
    BRL: optional(string()),
    CLP: optional(string()),
    COP: optional(string()),
    PUSD: optional(string()),
    CRC: optional(string()),
    MXN: optional(string()),
    PHP: optional(string()),
    BOB: optional(string()),

    USDC: optional(string()),
  }),
  balances: optional(record(string(), record(string(), string())), {}),
  updatedAt: string(),
});

function onboarded({
  onboarding: tasks,
}: {
  onboarding: Partial<Record<"IDENTITY_VALIDATION" | "TYC_ACCEPTANCE", { required?: boolean; status: string }>>;
}) {
  for (const task of [tasks.IDENTITY_VALIDATION, tasks.TYC_ACCEPTANCE]) {
    if (!task?.required) continue;
    const status = classify("task", onboardingTaskStatus, task.status, "IN_PROGRESS");
    if (status !== "COMPLETED" && status !== "IN_PROGRESS") return false;
  }
  return true;
}

async function uploaded(response: Response) {
  if (response.ok) return;
  const errorText = await response.text().catch(() => "no error text");
  throw new Error(
    `Destination upload failed: ${response.status} ${response.statusText}${errorText ? ` – ${errorText}` : ""}`,
  );
}

export function declaring({
  exchange,
  onboarding: { FEP_DOCUMENTATION_VALIDATION: declaration, ...tasks },
  status,
}: {
  exchange: string;
  onboarding: InferInput<typeof UserOnboardingTasks>;
  status: string;
}) {
  if (status !== "ONBOARDING" || exchange !== "ARGENTINA" || !declaration?.required || halted(tasks)) return;
  if (!is(picklist(["FAILED", "IN_PROGRESS", "PENDING"]), declaration.status)) return;
  return {
    status: declaration.status,
    reason: declaration.rejectionReason?.trim()
      ? declaration.rejectionReason
      : declaration.status === "FAILED"
        ? "Manteca no nos dio el motivo. Revisá tus respuestas y firmá de nuevo." // cspell:ignore motivo Revisá respuestas firmá nuevo
        : undefined,
  };
}

const repeatable = new Set<string>(["IDENTITY_VALIDATION", "TYC_ACCEPTANCE"] satisfies (keyof InferOutput<
  typeof UserOnboardingTasks
>)[]);
const documentation = new Set<string>([
  "FEP_DOCUMENTATION_VALIDATION",
  "PEP_DOCUMENTATION_VALIDATION",
] satisfies (keyof InferOutput<typeof UserOnboardingTasks>)[]);
function halted(onboarding: InferInput<typeof UserOnboardingTasks>) {
  const tasks = Object.entries(onboarding).filter(([, { required }]) => required);
  if (tasks.some(([, { status }]) => status === "FAILED")) return "manteca onboarding failed";
  if (tasks.some(([step, { status }]) => status === "EXPIRED" && !repeatable.has(step))) {
    return "manteca onboarding expired";
  }
  if (tasks.some(([step, { status }]) => status === "PENDING" && documentation.has(step))) {
    return "manteca documentation pending";
  }
}

const onboardingTaskStatus = ["PENDING", "COMPLETED", "FAILED", "IN_PROGRESS", "EXPIRED"] as const;
const OnboardingTaskInfo = optional(
  object({
    required: optional(boolean(), false),
    status: string(),
    rejectionReason: optional(string()),
  }),
);
export const UserOnboardingTasks = object({
  EMAIL_VALIDATION: OnboardingTaskInfo,
  IDENTITY_DECLARATION: OnboardingTaskInfo,
  BASIC_PERSONAL_DATA_DEFINITION: OnboardingTaskInfo,
  BASIC_PERSONAL_DATA_DEFINITION_VA: OnboardingTaskInfo,
  TYC_ACCEPTANCE: OnboardingTaskInfo,
  POLITICAL_CONSTRAINTS_VALIDATION: OnboardingTaskInfo,
  SECURITY_VALIDATION: OnboardingTaskInfo,
  BANK_ACCOUNT_DEFINITION: OnboardingTaskInfo,
  FEP_DOCUMENTATION_VALIDATION: OnboardingTaskInfo,
  PEP_DOCUMENTATION_VALIDATION: OnboardingTaskInfo,
  SELFIE_VALIDATION: OnboardingTaskInfo,
  EXTERNAL_LIVENESS_VALIDATION: OnboardingTaskInfo,
  IDENTITY_VALIDATION: OnboardingTaskInfo,
});

export const exchanges = [
  "ARGENTINA",
  "CHILE",
  "BRAZIL",
  "COLOMBIA",
  "PANAMA",
  "COSTA_RICA", // cspell:ignore rica
  "GUATEMALA",
  "MEXICO",
  "PHILIPPINES",
  "BOLIVIA",
] as const;

type CountryCode = (typeof mantecaCountries)[number];
type PersonaAccount = AccountOutput<"manteca">;

export const exchangeByCountry: Record<CountryCode, (typeof exchanges)[number]> = {
  AR: "ARGENTINA",
  CL: "CHILE",
  BR: "BRAZIL",
  CO: "COLOMBIA",
  PA: "PANAMA",
  CR: "COSTA_RICA",
  GT: "GUATEMALA",
  MX: "MEXICO",
  PH: "PHILIPPINES",
  BO: "BOLIVIA",
};

// TODO replace with i8n lib
export const nationalities: Record<CountryCode, string> = {
  AR: "Argentina",
  CL: "Chile",
  BR: "Brasil",
  CO: "Colombia",
  PA: "Panamá", // cspell:ignore Panamá
  CR: "Costa Rica", // cspell:ignore Rica
  GT: "Guatemala",
  MX: "México", // cspell:ignore México
  PH: "Filipinas", // cspell:ignore Filipinas
  BO: "Bolivia",
};

export const mantecaCurrencies = ["ARS", "USD", "BRL"] as const satisfies readonly (typeof currencies)[number][];

export const virtualCurrencies = ["BRL"] as const satisfies readonly (typeof mantecaCurrencies)[number][];
export const virtualAccountStatuses = ["PENDING", "ACTIVE", "FAILED", "INACTIVE"] as const;

export const currenciesByExchange: Record<(typeof exchanges)[number], (typeof mantecaCurrencies)[number][]> = {
  ARGENTINA: ["ARS", "USD"],
  CHILE: [],
  BRAZIL: ["BRL"],
  COLOMBIA: [],
  PANAMA: [],
  COSTA_RICA: [],
  GUATEMALA: [],
  MEXICO: [],
  PHILIPPINES: [],
  BOLIVIA: [],
};

export const NewUserResponse = object({
  user: object({
    id: string(),
    numberId: string(),
    externalId: optional(string()),
    sessionId: optional(string()),
    status: string(),
    type: picklist(["INDIVIDUAL", "BUSINESS"]),
    exchange: picklist(exchanges),
    onboarding: UserOnboardingTasks,
    creationTime: string(),
    updatedAt: string(),
  }),
});

export const userStatuses = ["ONBOARDING", "ACTIVE", "INACTIVE"] as const;
const PrincipalsResponse = object({
  data: array(
    object({
      externalId: pipe(
        string(),
        transform((id) => Principals.get(id)),
        string(),
      ),
      status: picklist(userStatuses),
    }),
  ),
});
export const UserResponse = object({
  id: string(),
  numberId: string(),
  externalId: optional(string()),
  sessionId: optional(string()),
  status: string(),
  type: picklist(["INDIVIDUAL", "BUSINESS"]),
  exchange: picklist(exchanges),
  onboarding: UserOnboardingTasks,
  platformStatus: nullish(object({ CRIPTO: nullish(string()), WALLET: nullish(string()) })), // cspell:ignore CRIPTO
  creationTime: string(),
  updatedAt: string(),
});

export const UserOnboarding = object({
  externalId: optional(string()),
  email: string(),
  legalId: string(),
  type: picklist(["INDIVIDUAL", "BUSINESS"]),
  exchange: picklist(exchanges),
  personalData: object({
    name: string(),
    surname: string(),
    sex: picklist(["M", "F", "X"]),
    work: string(),
    birthDate: string(),
    isPep: boolean(),
    isFacta: boolean(),
    isFep: boolean(),
    phoneNumber: string(),
    nationality: string(),
    maritalStatus: picklist(["Soltero"]), // cspell:ignore Soltero
    address: optional(
      object({
        street: string(),
        numeration: optional(string()),
        postalCode: optional(string()),
        locality: optional(string()),
        province: optional(string()),
        floor: optional(string()),
        apartment: optional(string()),
      }),
    ),
  }),
});

export const UploadIdentityFile = object({
  userAnyId: string(),
  side: picklist(["FRONT", "BACK"]),
  fileName: string(),
});

export const UploadIdentityFileResponse = object({ url: string() });

export async function pay(
  ramp: ReturnType<typeof manteca>,
  account: PromiseSettledResult<AccountOutput<"pay"> | undefined> | undefined,
  {
    userOpHash,
    sender,
    nonce,
    success,
    lock: settled,
    logs,
    persona,
    refund,
    settlements,
    accept,
    reject,
    rejected,
  }: {
    accept: (lock: InferOutput<typeof PaymentLockResponse>) => Promise<unknown>;
    lock: PromiseSettledResult<InferOutput<typeof PaymentLockResponse> | null | undefined> | undefined;
    logs: Log[];
    nonce: bigint;
    persona: Pick<ReturnType<typeof createPersona>, "getDocument">;
    refund: boolean;
    reject: (rejection: string) => Promise<unknown>;
    rejected: boolean;
    sender: Address;
    settlements: Record<string, [Address, ...Address[]]>;
    success: boolean;
    userOpHash: Hash;
  },
) {
  function outcome(cause: string, code?: string) {
    const span = getActiveSpan();
    span?.setAttribute("pay.outcome", cause);
    span?.setStatus({ code: SPAN_STATUS_ERROR, message: "failed_precondition" });
    logger.warn("pay not executed", { "pay.code": code, "pay.userOpHash": userOpHash, "pay.outcome": cause });
  }
  if (!success) {
    outcome("reverted");
    return { code: "invalid payment" };
  }
  const withdraws = outflows(logs).filter(
    ({ args }) =>
      isAddressEqual(args.owner, sender) &&
      Object.values(settlements)
        .flat()
        .some((settlement) => isAddressEqual(settlement, args.receiver)),
  );
  const paid = withdraws.reduce((total, { args }) => total + args.assets, 0n);
  const contexts = { payment: { account: sender, userOpHash, amount: String(paid) } };
  const tags = { refund: refund ? "automatic" : "manual", userOpHash };
  const code = decodeNonceKey(nonce);
  if (!code) {
    outcome("unlocked");
    if (paid > 0n) {
      captureException(new Error("usdc sent to settlement without pay lock"), {
        level: "error",
        tags: { userOpHash },
        contexts,
      });
    }
    return { code: "invalid payment" };
  }
  if (settled?.status === "rejected") throw settled.reason;
  const lock = settled?.value;
  if (!lock) {
    const synthetic = await ramp.getSynthetic(userOpHash);
    if (synthetic) return synthetic;
    if (paid > 0n) {
      captureException(new Error("pay not executed"), {
        level: refund ? "info" : "error",
        fingerprint: ["pay-not-executed", tags.refund],
        tags: { ...tags, cause: lock === null ? "expired" : "lock" },
        contexts: {
          payment: {
            ...contexts.payment,
            code,
            cause: lock === null ? "expired" : "lock",
            ...(refund && { refund: "automatic" }),
          },
        },
      });
    }
    outcome(lock === null ? "expired" : "lock", code);
    if (lock === null && paid > 0n) await reject("expired");
    return {
      code: lock === null ? "expired lock" : "invalid payment",
      cause: lock === null ? "expired" : "lock",
    };
  }
  if (account?.status === "rejected") throw account.reason;
  const personaAccount = account?.value;
  const { sender: payer } = lock;
  const documents = personaAccount?.attributes.fields.documents.value ?? [];
  const paidBy = (lockSender: NonNullable<typeof payer>, list: typeof documents) =>
    list.some(
      ({ value }) =>
        !!payClass(value) &&
        isSender({ legalId: value.id_number.value, legalIdNationality: value.id_issuing_country.value }, lockSender),
    );
  if (!payer || (!paidBy(payer, documents) && !paidBy(payer, await licenseDocuments(persona, documents)))) {
    outcome("payer", code);
    if (paid > 0n) {
      captureException(new Error("pay not executed"), {
        level: refund ? "info" : "error",
        fingerprint: ["pay-not-executed", tags.refund],
        tags: { ...tags, cause: "payer" },
        contexts: {
          payment: {
            ...contexts.payment,
            code,
            cause: "payer",
            persona: personaAccount?.id,
            ...(refund && { refund: "automatic" }),
          },
        },
      });
    }
    return { code: "invalid payment", cause: "payer" };
  }
  const { [entityOf(lock.paymentAsset)]: receivers } = settlements;
  if (!receivers) throw new Error("not supported currency");
  const assets = withdraws
    .filter(({ args }) => receivers.some((receiver) => isAddressEqual(args.receiver, receiver)))
    .reduce((total, { args }) => total + args.assets, 0n);
  if (assets * 100n < parseUnits(lock.paymentAgainstAmount, 8)) {
    outcome("amount", code);
    if (paid > 0n) {
      captureException(new Error("pay not executed"), {
        level: refund ? "info" : "error",
        fingerprint: ["pay-not-executed", tags.refund],
        tags: { ...tags, cause: "amount" },
        contexts: {
          payment: {
            ...contexts.payment,
            code,
            cause: "amount",
            assets: String(assets),
            lock: lock.paymentAgainstAmount,
            ...(refund && { refund: "automatic" }),
          },
        },
      });
    }
    return { code: "invalid payment", cause: "amount" };
  }
  if (rejected) {
    outcome("rejected", code);
    return { code: "invalid payment", cause: "rejected" };
  }
  await accept(lock);
  return await ramp.executePayment(code, userOpHash).catch(async (error: unknown) => {
    const response = safeParse(
      pipe(string(), parseJson(), object({ internalStatus: string() })),
      error instanceof ServiceError ? error.cause : undefined,
    );
    if (
      !(error instanceof ServiceError) ||
      error.status >= 500 ||
      error.status === 401 ||
      (error.status === 403 && !(response.success && response.output.internalStatus === "DEBT_BLOCKED")) ||
      error.status === 408 ||
      error.status === 429 ||
      (typeof error.cause === "string" &&
        (error.cause.includes("SYNTHETIC_EXISTS") || error.cause.includes("DUPLICATE_REQUEST")))
    ) {
      throw error;
    }
    outcome("rejected", code);
    captureException(error, {
      level: "error",
      tags: { ...tags, cause: "rejected", ...(response.success && { rejection: response.output.internalStatus }) },
      contexts: { payment: { ...contexts.payment, code, status: error.status } },
    });
    await reject(response.success ? response.output.internalStatus : String(error.status));
    return { code: "invalid payment", cause: "rejected" };
  });
}

export function extend(body: object) {
  return {
    hashes: sql`${transactions.hashes} || ARRAY[${zeroHash}]::text[]`,
    payload: sql`jsonb_set(${transactions.payload}, '{bodies}', COALESCE(${transactions.payload}->'bodies', '[]'::jsonb) || ${JSON.stringify([{ ...body, createdAt: new Date().toISOString() }])}::jsonb)`,
  };
}

export function outflows(logs: Log[], market: `0x${string}` = marketUSDCAddress) {
  return parseEventLogs({ abi: marketAbi, eventName: ["Withdraw", "BorrowAtMaturity"], logs })
    .filter(({ address }) => isAddressEqual(address, market))
    .map((log) => ({
      ...log,
      args: {
        owner: log.eventName === "Withdraw" ? log.args.owner : log.args.borrower,
        receiver: log.args.receiver,
        assets: log.args.assets,
      },
    }));
}

export async function findOperation(hash: string | undefined, client: PublicClient = publicClient) {
  if (!hash || !isHash(hash)) return;
  return await getUserOperationReceipt(client, { hash }).catch((error: unknown) => {
    if (error instanceof UserOperationReceiptNotFoundError || error instanceof InvalidParamsRpcError) return;
    throw error;
  });
}

export function classify<const T extends string, const F extends string>(
  field: string,
  known: readonly T[],
  value: string,
  otherwise: F,
) {
  const match = known.find((option) => option === value);
  if (match) return match;
  captureException(new Error("unknown manteca value"), {
    level: "warning",
    fingerprint: ["{{ default }}", field, value],
    contexts: { manteca: { field, value } },
  });
  return otherwise;
}

export function encodeNonceKey(code: string) {
  return concat([nonceKeyPrefix, `0x${parse(pipe(string(), uuid()), code).split("-").join("")}`]);
}

export function decodeNonceKey(nonce: bigint, prefix: Hex = nonceKeyPrefix) {
  const key = numberToHex(nonce >> 64n, { size: 24 });
  if (!key.startsWith(prefix)) return;
  const id = key.slice(prefix.length);
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
}

export function encodeOfframpNonceKey(externalId: string) {
  return concat([
    offrampNonceKeyPrefix,
    `0x${parse(pipe(string(), uuid()), externalId.slice(offramp.length)).split("-").join("")}`,
  ]);
}

export function decodeOfframpNonceKey(nonce: bigint) {
  const id = decodeNonceKey(nonce, offrampNonceKeyPrefix);
  return id && `${offramp}${id}`;
}

export const offrampFiats = Object.keys(offramps) as [keyof typeof offramps, ...(keyof typeof offramps)[]];

export function offrampCurrencies(exchange?: (typeof exchanges)[number]) {
  return offrampFiats.filter((currency) => offramps[currency].exchange === exchange);
}

export function countryExchange(country: string) {
  const result = safeParse(picklist(mantecaCountries), country);
  return result.success ? exchangeByCountry[result.output] : undefined;
}

export function isSender(
  document: { legalId: string; legalIdNationality: string },
  sender: { exchange?: null | string; legalId: string },
) {
  if (legalId(document.legalId) !== legalId(sender.legalId)) return false;
  const exchange = countryExchange(document.legalIdNationality);
  if (!exchange || !sender.exchange) {
    getActiveSpan()?.setAttribute("pay.exchange", sender.exchange ? "unmapped" : "missing");
    if (exchange) {
      captureException(new Error("pay lock without exchange"), {
        level: "warning",
        fingerprint: ["pay-lock-exchange", "missing"],
      });
    }
    return true;
  }
  if (sender.exchange === exchange) return true;
  getActiveSpan()?.setAttributes({
    "pay.exchange": "mismatch",
    "pay.exchange.document": exchange,
    "pay.exchange.lock": sender.exchange,
  });
  return false;
}

function unpriced(error: unknown) {
  return error instanceof ServiceError && typeof error.cause === "string" && error.cause.includes("PRICE_NF");
}

export function isVirtual(currency: string): currency is (typeof virtualCurrencies)[number] {
  return new Set<string>(virtualCurrencies).has(currency);
}

async function getPersonaAccount(persona: ReturnType<typeof createPersona>, credentialId: string) {
  return await persona.getAccount(credentialId, "manteca").catch((error: unknown) => {
    if (error instanceof ValiError && error.issues.every((issue: BaseIssue<unknown>) => isMissingOrNull(issue))) {
      throw new Error("missing fields", { cause: error });
    }
    throw error;
  });
}

function walletStatus(user: InferInput<typeof UserResponse>) {
  const wallet = user.platformStatus?.WALLET;
  if (
    wallet === undefined ||
    wallet === null ||
    !currenciesByExchange[user.exchange].some((currency) => isVirtual(currency))
  )
    return;
  return classify("wallet platform", userStatuses, wallet, "UNKNOWN");
}

function skipCache(error: unknown) {
  captureException(error, { level: "warning", fingerprint: ["{{ default }}", "manteca-kyc-link"] });
  return null;
}

function kycSteps({ onboarding }: InferInput<typeof UserResponse>) {
  const { BASIC_PERSONAL_DATA_DEFINITION_VA: data, EXTERNAL_LIVENESS_VALIDATION: liveness } = onboarding;
  return {
    data: data?.status !== "COMPLETED" && data?.status !== "IN_PROGRESS",
    liveness: liveness?.status !== "COMPLETED",
  };
}

function getAddress({
  attributes,
}: {
  attributes: Record<"address-city" | "address-postal-code" | "address-street-1" | "address-subdivision", string> & {
    "address-street-2": null | string;
  };
}) {
  const street = attributes["address-street-1"].trim();
  const comma = street.indexOf(",");
  const match = comma === -1 ? null : streetNumber(street.slice(comma + 1));
  return {
    street: match ? street.slice(0, comma).trim() : street,
    numeration: match?.number ?? "S/N",
    postalCode: attributes["address-postal-code"].replaceAll(/\D/g, ""),
    locality: attributes["address-city"],
    province: attributes["address-subdivision"].replace(/^.*-/u, ""),
    floor: "",
    apartment: [match?.rest, attributes["address-street-2"]].filter(Boolean).join(", "),
  };
}

function streetNumber(line: string) {
  const match = /^([\d.]+)([a-z]?)(?=$|[\s,-])(.*)$/iu.exec(line.trim().replace(/^n[º°o]?\.?\s*(?=\d)/iu, ""));
  if (!match) return null;
  const [, digits, letter, rest] = match as unknown as [string, string, string, string];
  const [head, ...groups] = digits.replace(/\.+$/u, "").split(".") as [string, ...string[]];
  if (!/^\d+$/.test(head)) return null;
  if (groups.length > 0 && (head.length > 3 || letter || !groups.every((group) => /^\d{3}$/.test(group)))) return null;
  return { number: `${head}${groups.join("")}${letter}`, rest: rest.replace(/^[\s,-]*/u, "").trim() };
}

export function virtualAccountId(account: Address, currency: (typeof virtualCurrencies)[number]) {
  return `${account.replace("0x", "")}-${currency}`;
}

function internalStatus(error: unknown) {
  if (!(error instanceof ServiceError)) return;
  const response = safeParse(pipe(string(), parseJson(), object({ internalStatus: string() })), error.cause);
  return response.success ? response.output.internalStatus : undefined;
}

function isDisabled(error: unknown) {
  return (
    error instanceof ServiceError &&
    error.status === 403 &&
    ["FORBIDDEN", "PERMISSIONS"].includes(internalStatus(error) ?? "")
  );
}

function legalId(value: string) {
  return value.toLowerCase().replaceAll(/[\s.-]/g, "");
}

const nonceKeyPrefix = stringToHex("exa", { size: 8 });
const offrampNonceKeyPrefix = stringToHex("exa:off", { size: 8 });

type Quote = { expiry: number; response: Promise<undefined | { buy: string; sell: string }> };
const expiries = new WeakMap<object, number>();
export function quoteExpiry(quote: object) {
  return expiries.get(quote) ?? Date.now() + 60_000;
}

export function words(text: string) {
  return text
    .normalize("NFD")
    .replaceAll(/\p{M}/gu, "")
    .toUpperCase()
    .split(/[^A-Z]+/)
    .filter(Boolean);
}
