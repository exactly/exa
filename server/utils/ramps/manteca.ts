import { captureException, getActiveSpan, logger, SPAN_STATUS_ERROR } from "@sentry/core";
import { rawTimeZones } from "@vvo/tzdb";
import { sql } from "drizzle-orm";
import {
  array,
  boolean,
  nullish,
  object,
  optional,
  parse,
  parseJson,
  picklist,
  pipe,
  record,
  safeParse,
  string,
  transform,
  union,
  unknown,
  uuid,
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
  type Log,
} from "viem";
import { getUserOperationReceipt, UserOperationReceiptNotFoundError } from "viem/account-abstraction";
import { base, baseSepolia, optimism, optimismSepolia } from "viem/chains";

import chain, { marketAbi, marketUSDCAddress } from "@exactly/common/generated/chain";
import { Address, type Hash } from "@exactly/common/validation";

import { transactions } from "../../database/schema";
import { mantecaCountries } from "../persona";
import publicClient from "../publicClient";
import ServiceError from "../ServiceError";

import type createPersona from "../persona";
import type { AccountOutput, IdentityDocument } from "../persona";
import type { Redis } from "ioredis";

export const name = "manteca" as const;
export const offramp = "offramp-" as const;
export const sweep = { onramp: "onramp-", retry: "retry-", return: "return-" } as const;
export const transfer = "transfer-" as const;

export default function manteca(key: string, url: string) {
  let company:
    | undefined
    | { expiry: number; response: Promise<{ at: number; value: InferOutput<typeof CompanyResponse> }> };
  let minimum: undefined | { expiry: number; response: Promise<undefined | { at: number; value?: string }> };
  let principals: undefined | { expiry: number; response: Promise<string[]> };
  let live: undefined | { at: number; value: string[] };
  let sampled = 0;
  return {
    acceptTermsAndConditions,
    assignVirtualAccount,
    balances,
    checkCredit,
    convertBalanceToUsdc,
    createOrder,
    executePayment,
    getDeposit,
    getDepositDetails,
    getLimits,
    getMinimum,
    getOwner,
    getPayCountries,
    getPaymentLock,
    getProvider,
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
    initiateOnboarding,
    lockPayment,
    onboarding,
    rampOn,
    refundPayment,
    topUp,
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
      switch (internalStatus(error)) {
        case "BANK_ACCOUNT_EXISTS": {
          const existing = await getVirtualAccount(account, currency);
          if (existing) return existing;
          throw new Error("owner conflict", { cause: error });
        }
        case "USER_STATUS":
          throw new Error("wallet not active", { cause: error });
        case "OWNER_CONFLICT":
          throw new Error("owner conflict", { cause: error });
      }
      throw error;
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
      CRYPTO_ARG: 40_000_000n,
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
  async function convertBalanceToUsdc(userNumberId: string, against: string, { skipEmpty = false } = {}) {
    const userBalances = await balances(userNumberId);
    const assetBalance = userBalances.balance[against as keyof typeof userBalances.balance];
    if (!assetBalance || Number(assetBalance) <= 0) {
      if (skipEmpty && against in BalancesResponse.entries.balance.entries) return;
      throw new Error("asset balance not found");
    }

    await createOrder({
      userAnyId: userNumberId,
      side: "BUY",
      disallowDebt: true,
      asset: "USDC",
      against,
      againstAmount: assetBalance,
    }).catch((error: unknown) => {
      if (error instanceof ServiceError && typeof error.cause === "string" && error.cause.includes("MIN_SIZE")) {
        throw new Error("invalid order size", { cause: error });
      }
      throw error;
    });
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

      if (!destination.ok) {
        const errorText = await destination.text().catch(() => "no error text");
        throw new Error(
          `Destination upload failed: ${destination.status} ${destination.statusText}${
            errorText ? ` – ${errorText}` : ""
          }`,
        );
      }
    } finally {
      clearTimeout(timeout);
    }
  }
  function getExchange(countryCode: string): (typeof exchanges)[number] {
    if (isDevelopment()) return "ARGENTINA";
    const result = safeParse(picklist(mantecaCountries), countryCode);
    if (!result.success) throw new Error(`Invalid country: ${countryCode}`);
    return exchangeByCountry[result.output];
  }
  async function getDeposit(id: string) {
    return await request(DepositResponse, `/crypto/v2/deposits/${id}`, {}, undefined, "GET", 10_000);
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
    return await request(PaymentLockResponse, `/crypto/v2/payment-locks/${code}`, {}, undefined, "GET", 10_000).catch(
      (error: unknown) => {
        if (error instanceof ServiceError && error.status === 404) return;
        if (error instanceof ServiceError && typeof error.cause === "string" && error.cause.includes("EXPIRED_LOCK")) {
          return null;
        }
        throw error;
      },
    );
  }
  async function getProvider(account: Address, countryCode?: string) {
    if (supportedChains[chain.id] !== "OPTIMISM") {
      return { onramp: { currencies: [] }, status: "NOT_AVAILABLE" as const };
    }

    const currencies = getSupported(countryCode);
    const mantecaUser = await getUser(account);
    if (!mantecaUser) {
      return { onramp: { currencies }, status: "NOT_STARTED" as const };
    }
    const status = classify("user", userStatuses, mantecaUser.status, "UNKNOWN");
    if (status === "ACTIVE") {
      switch (walletStatus(mantecaUser)) {
        case "ONBOARDING": {
          const steps = walletSteps(mantecaUser);
          return {
            onramp: { currencies },
            status: steps.data || steps.liveness ? ("NOT_STARTED" as const) : ("ONBOARDING" as const),
          };
        }
        case "INACTIVE":
        case "UNKNOWN":
          return { onramp: { currencies }, status: "CONTACT_SUPPORT" as const };
      }
      for (const currency of currenciesByExchange[mantecaUser.exchange].filter(isVirtual)) {
        const virtual = await getVirtualAccount(account, currency).catch((error: unknown) => {
          captureException(error, { level: "error" });
        });
        if (virtual === null) return { onramp: { currencies }, status: "NOT_STARTED" as const };
        switch (virtual && classify("virtual account", virtualAccountStatuses, virtual.status ?? "", "UNKNOWN")) {
          case "PENDING":
          case "UNKNOWN":
            return { onramp: { currencies }, status: "ONBOARDING" as const };
          case "FAILED":
          case "INACTIVE":
            return { onramp: { currencies }, status: "CONTACT_SUPPORT" as const };
        }
      }
      const exchange = mantecaUser.exchange;
      const limits = await getLimits(mantecaUser.numberId).catch((error: unknown) => {
        captureException(error, { level: "error" });
      });
      const exchangeLimits = limits?.find((limit) => limit.type === "EXCHANGE");
      return {
        onramp: {
          currencies: currenciesByExchange[exchange],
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
        status: "ACTIVE" as const,
      };
    }
    if (status === "INACTIVE") {
      return { onramp: { currencies: [] }, status: "NOT_AVAILABLE" as const };
    }
    if (status === "UNKNOWN") return { onramp: { currencies }, status: "CONTACT_SUPPORT" as const };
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
    const hasFailedTasks = tasks.some((task) => task.required && task.status === "FAILED");
    if (hasFailedTasks) {
      captureException(new Error("has failed tasks"), {
        level: "warning",
        fingerprint: ["{{ default }}", "has failed tasks"],
        contexts: { onboarding: mantecaUser.onboarding },
      });
      return { onramp: { currencies }, status: "CONTACT_SUPPORT" as const };
    }
    const repeatable = new Set<string>(["IDENTITY_VALIDATION", "TYC_ACCEPTANCE"] satisfies (keyof InferOutput<
      typeof UserOnboardingTasks
    >)[]);
    if (tasks.some((task) => task.required && task.status === "EXPIRED" && !repeatable.has(task.step))) {
      captureException(new Error("has expired tasks"), {
        level: "warning",
        fingerprint: ["{{ default }}", "has expired tasks"],
        contexts: { onboarding: mantecaUser.onboarding },
      });
      return { onramp: { currencies }, status: "CONTACT_SUPPORT" as const };
    }
    const hasPendingTasks = tasks.some(
      (task) => task.required && (task.status === "PENDING" || task.status === "EXPIRED") && repeatable.has(task.step),
    );
    if (hasPendingTasks) {
      captureException(new Error("has pending tasks"), {
        level: "warning",
        fingerprint: ["{{ default }}", "has pending tasks"],
        contexts: { onboarding: mantecaUser.onboarding },
      });
      return { onramp: { currencies }, status: "NOT_STARTED" as const };
    }
    if (
      !tasks.some((task) => task.status === "IN_PROGRESS") &&
      tasks.some((task) => task.required && task.status === "PENDING")
    ) {
      captureException(new Error("has waiting tasks"), {
        level: "warning",
        fingerprint: ["{{ default }}", "has waiting tasks"],
        contexts: { onboarding: mantecaUser.onboarding },
      });
    }
    return { onramp: { currencies }, status: "ONBOARDING" as const };
  }
  async function getOwner(address: string) {
    const { externalId } = await request(
      AccountResponse,
      `/wallet/v1/accounts/${encodeURIComponent(address)}`,
      {},
      undefined,
      "GET",
      10_000,
    );
    const owner = safeParse(Address, `0x${externalId?.split("-")[0]}`);
    return owner.success ? owner.output : undefined;
  }
  async function getRampSynthetic(id: string) {
    return await request(RampSyntheticResponse, `/crypto/v2/synthetics/${id}`, {}, undefined, "GET", 10_000);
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
  async function getQuote(coinPair: string) {
    const quote = await request(
      QuoteResponse,
      `/crypto/v2/prices/direct/${coinPair}`,
      {},
      undefined,
      "GET",
      10_000,
    ).catch((error: unknown) => {
      captureException(error, { level: "error" });
    });
    if (!quote) return;
    return { buyRate: quote.buy, sellRate: quote.sell };
  }
  async function getSettlement(asset: string) {
    const { [asset]: settlements } = await getSettlements();
    if (!settlements) throw new Error("not supported currency");
    return settlements[0];
  }
  async function getSettlements() {
    const find = await getAddresses();
    return Object.fromEntries(
      Object.entries(companies).flatMap(([asset, { entity }]) => {
        const [first, ...others] = find("SETTLEMENT", entity);
        return first ? [[asset, [first, ...others] satisfies [Address, ...Address[]]] as const] : [];
      }),
    );
  }
  async function getAddresses() {
    if (!company || Date.now() >= company.expiry) {
      const previous = company?.response;
      company = {
        expiry: Date.now() + 10 * 60_000,
        response: request(CompanyResponse, "/crypto/v2/company", {}, undefined, "GET", 10_000).then(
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
    const network = supportedChains[chain.id];
    return (kind: "COLLECT" | "SETTLEMENT", entity: string) =>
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
    const result = safeParse(picklist(mantecaCountries), countryCode);
    if (!result.success) return [];
    return currenciesByExchange[exchangeByCountry[result.output]];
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
    return await request(PaymentLockResponse, "/crypto/v2/payment-locks", {}, lock, "POST", 10_000).catch(
      (error: unknown) => {
        if (error instanceof ServiceError && typeof error.cause === "string") {
          if (error.cause.includes("amount has wrong value")) throw new Error("invalid amount", { cause: error });
          if (error.cause.includes("PAYMENT_DESTINATION")) throw new Error("invalid pay", { cause: error });
          if (error.cause.includes("PAYER_BLOCKED")) throw new Error("no document", { cause: error });
        }
        throw error;
      },
    );
  }
  async function activate(
    account: Address,
    user: InferInput<typeof UserResponse>,
    credentialId: string,
    persona: ReturnType<typeof createPersona>,
    redis: Redis,
  ) {
    switch (walletStatus(user)) {
      case "ONBOARDING":
        return (await walletOnboarding(user, credentialId, persona, redis)) ?? ("pending" as const);
      case "INACTIVE":
      case "UNKNOWN":
        throw new Error("manteca user inactive");
    }
    for (const currency of currenciesByExchange[user.exchange].filter(isVirtual)) {
      const pending = await assignVirtualAccount(account, currency).then(
        ({ status: assigned }) => {
          if (!assigned) return true;
          switch (classify("virtual account", virtualAccountStatuses, assigned, "UNKNOWN")) {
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
      );
      if (pending) return "pending" as const;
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
    const personaAccount = await persona.getAccount(credentialId, "manteca");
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
      if (newStatus === "ACTIVE" && onboarded(user)) return await activate(account, user, credentialId, persona, redis);
      if (newStatus === "INACTIVE" || newStatus === "UNKNOWN") throw new Error("manteca user inactive");
    }

    const document = await persona.getDocument(identityDocument.id_document_id.value);
    const frontDocumentURL = document.attributes["front-photo"]?.url;
    if (!frontDocumentURL) throw new Error("front document URL not found");
    const backDocumentURL = document.attributes["back-photo"]?.url;

    const results = await Promise.allSettled([
      uploadIdentityFile(
        externalId,
        "FRONT",
        document.attributes["front-photo"]?.filename ?? "front-photo.jpg",
        frontDocumentURL,
      ),
      uploadIdentityFile(
        externalId,
        "BACK",
        document.attributes["back-photo"]?.filename ?? "back-photo.jpg",
        backDocumentURL,
      ),
      acceptTermsAndConditions(externalId),
    ]);

    for (const result of results) {
      result.status === "rejected" && captureException(result.reason, { level: "error", extra: { account } });
    }
  }
  async function walletOnboarding(
    user: InferInput<typeof UserResponse>,
    credentialId: string,
    persona: ReturnType<typeof createPersona>,
    redis: Redis,
  ) {
    const steps = walletSteps(user);
    if (!steps.data && !steps.liveness) return;
    const cache = `manteca:wallet:${user.numberId}`;
    const link = steps.liveness ? await redis.get(cache).catch(skipCache) : null;
    const result = await walletActions(user, link ? { ...steps, liveness: false } : steps, credentialId, persona);
    if (link) return { url: link };
    if (result && result !== "not ready") await redis.set(cache, result.url, "EX", 300).catch(skipCache);
    return result;
  }
  async function walletActions(
    user: InferInput<typeof UserResponse>,
    steps: ReturnType<typeof walletSteps>,
    credentialId: string,
    persona: ReturnType<typeof createPersona>,
  ) {
    const userAnyId = user.externalId ?? user.numberId;
    if (steps.data) {
      if (user.onboarding.BASIC_PERSONAL_DATA_DEFINITION_VA?.status === "FAILED") {
        captureException(new Error("manteca personal data failed"), { level: "warning" });
      }
      const personaAccount = await persona.getAccount(credentialId, "manteca");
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
      object({ url: string() }),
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
  async function rampOn(account: Address, tin: string, id: string, against: string, againstAmount: string) {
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
          declaration: {
            ownerCategory: "NON_VASP", // cspell:ignore VASP
            type: "SELF_CUSTODY",
            holder: { personType: "REAL", isNational: against === "BRL", legalId: tin },
          },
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
    currency: (typeof payCurrencies)[number],
  ) {
    if (!refundCurrencies.includes(currency)) throw new Error("not supported currency");
    const { user, entity } = companies[currency];
    const network = supportedChains[chain.id];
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
      .then(
        ({
          balances: {
            [entity]: { USDC: balance },
          },
        }) => {
          // TODO size the refund cash with the team
          if (parseUnits(balance, 6) < 1_000_000_000n) {
            captureException(new Error("pay refund balance low"), {
              level: "warning",
              contexts: { refund: { balance, userOpHash, withdraw: withdraw.id } },
            });
          }
        },
      )
      .catch((error: unknown) => {
        captureException(error, { level: "error", contexts: { refund: { userOpHash, withdraw: withdraw.id } } });
      });
    return { created: true, ...withdraw };
  }
  async function topUp(userOpHash: string, amount: bigint, currency: (typeof payCurrencies)[number]) {
    const network = supportedChains[chain.id];
    if (!network) throw new Error("not supported chain id");
    const [address, ...others] = new Set((await getAddresses())("COLLECT", companies[currency].entity));
    if (!address) throw new Error("missing collect address");
    if (others.length > 0) throw new Error("ambiguous collect address");
    await request(
      object({}),
      "/crypto/v2/accounting/withdraws",
      {},
      {
        externalId: `topup-${userOpHash}`,
        group: companies[currency].entity,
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
    return parse(schema, JSON.parse(new TextDecoder().decode(rawBody)));
  }
  async function uploadIdentityFile(
    userAnyId: string,
    side: "BACK" | "FRONT",
    fileName: string,
    documentURL?: null | string,
  ): Promise<void> {
    if (!documentURL) return;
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
    }: {
      amount: string;
      cap?: boolean;
      externalId: string;
      legalEntity?: string;
      network?: (typeof networks)[number];
    },
  ) {
    if (parseUnits(amount, 18) <= 0n) return;
    const userBalances = await balances(userNumberId);
    const assetBalance = userBalances.balance[asset as keyof typeof userBalances.balance] ?? "0";
    const short = parseUnits(assetBalance, 18) < parseUnits(amount, 18);
    if (short) {
      if (await getWithdraw(externalId)) return;
      captureException(new Error("manteca withdraw above balance"), {
        level: "warning",
        contexts: { withdraw: { externalId, amount, balance: assetBalance } },
      });
      if (!cap || parseUnits(assetBalance, 18) * 100n < parseUnits(amount, 18) * 99n) {
        throw new Error("asset balance not found");
      }
    }

    if (!network && supportedChains[chain.id] !== "OPTIMISM") {
      captureException(new Error("manteca not supported chain id"), { level: "error", contexts: { chain } });
      throw new Error("not supported chain id");
    }

    await withdrawOrder({
      externalId,
      userAnyId: userNumberId,
      legalEntity,
      asset,
      amount: short ? assetBalance : amount,
      destination: { address, network: network ?? "OPTIMISM" },
    }).catch((error: unknown) => {
      if (error instanceof ServiceError && typeof error.cause === "string" && error.cause.includes("WITHDRAW_EXISTS")) {
        return;
      }
      throw error;
    });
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
        const status = virtual && classify("virtual account", virtualAccountStatuses, virtual.status ?? "", "UNKNOWN");
        const beneficiaryName = virtual?.qrCode && merchant(virtual.qrCode);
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

export const currencies = ["ARS", "BRL", "USD"] as const;
const developmentChainIds = [baseSepolia.id, optimismSepolia.id] as const;
export const networks = ["BASE", "OPTIMISM"] as const;

const supportedChains: Record<number, (typeof networks)[number] | undefined> = {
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
  sender: optional(object({ legalId: string() })),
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
});

export const RampSyntheticResponse = object({
  id: string(),
  userExternalId: string(),
  userNumberId: string(),
  details: optional(object({ assetAmountOperated: optional(string()), againstAmountOperated: optional(string()) }), {}),
  stages: record(
    string(),
    object({
      stageType: string(),
      against: nullish(string()),
      legalEntity: nullish(string()),
      assetToRefund: nullish(string()),
      amountToRefund: nullish(string()),
      internalRefund: nullish(boolean()),
      depositIds: nullish(array(string())),
    }),
  ),
});

export const DepositResponse = object({ network: nullish(string()) });

const AccountResponse = object({
  externalId: nullish(string()),
  qrCode: nullish(string()),
  status: nullish(string()),
});
const TransferResponse = object({ to: nullish(string()) });

const CompanyResponse = object({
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
  ...countries: string[]
) {
  const accepted = documents
    .map(({ value }) => value)
    .filter(({ id_class: { value: idClass }, id_issuing_country: { value: issuer } }) =>
      issuer === "AR" ? idClass === "id" || !countries.includes("AR") : issuer !== "BR" || !countries.includes("BR"),
    );
  const document = ["id", "pp"]
    .map((idClass) => {
      const ofClass = accepted.filter(({ id_class: { value } }) => value === idClass);
      return ofClass.findLast(({ id_issuing_country: { value } }) => countries.includes(value)) ?? ofClass.at(-1);
    })
    .find((found) => found !== undefined);
  return document && { legalId: document.id_number.value, legalIdNationality: document.id_issuing_country.value };
}

export const payCurrencies = ["ARS", "BRL"] as const;
const companies = {
  ARS: { user: "Exactly-argentina", entity: "WALLET_ARG" },
  BRL: { user: "Exactly-brazil", entity: "CRYPTO_GLOBAL" },
} as const satisfies Record<(typeof payCurrencies)[number], { entity: string; user: string }>;
export function payCountry(currency: (typeof payCurrencies)[number]) {
  return parse(string(), Principals.get(companies[currency].user));
}
export const CompanyUser = picklist(Object.values(companies).map(({ user }) => user));
export const refundCurrencies: (typeof payCurrencies)[number][] = ["ARS"];

export const QuoteResponse = object({ ticker: string(), timestamp: string(), buy: string(), sell: string() });

export const limitTypes = ["EXCHANGE", "REMITTANCE"] as const;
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
  balances: optional(
    object({
      WALLET_ARG: optional(object({ USDC: optional(string(), "0") }), {}),
      CRYPTO_GLOBAL: optional(object({ USDC: optional(string(), "0") }), {}),
    }),
    {},
  ),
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
  platformStatus: optional(object({ WALLET: optional(string()) })),
  type: picklist(["INDIVIDUAL", "BUSINESS"]),
  exchange: picklist(exchanges),
  onboarding: UserOnboardingTasks,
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
  account: PromiseSettledResult<AccountOutput<"basic"> | undefined> | undefined,
  {
    userOpHash,
    sender,
    nonce,
    success,
    lock: settled,
    logs,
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
  const withdraws = parseEventLogs({ abi: marketAbi, eventName: "Withdraw", logs }).filter(
    ({ address, args }) =>
      isAddressEqual(address, marketUSDCAddress) &&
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
    return { code: lock === null ? "expired lock" : "invalid payment" };
  }
  if (account?.status === "rejected") throw account.reason;
  const personaAccount = account?.value;
  const { sender: payer } = lock;
  if (
    !payer ||
    !personaAccount?.attributes.fields.documents.value.some(
      ({ value }) =>
        (value.id_class.value === "id" || value.id_class.value === "pp") &&
        legalId(value.id_number.value) === legalId(payer.legalId),
    )
  ) {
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
    return { code: "invalid payment" };
  }
  const { [lock.paymentAsset]: receivers } = settlements;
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
    return { code: "invalid payment" };
  }
  if (rejected) {
    outcome("rejected", code);
    return { code: "invalid payment" };
  }
  await accept(lock);
  return await ramp.executePayment(code, userOpHash).catch(async (error: unknown) => {
    if (
      !(error instanceof ServiceError) ||
      error.status >= 500 ||
      error.status === 401 ||
      error.status === 403 ||
      error.status === 408 ||
      error.status === 429 ||
      (typeof error.cause === "string" &&
        (error.cause.includes("SYNTHETIC_EXISTS") || error.cause.includes("DUPLICATE_REQUEST")))
    ) {
      throw error;
    }
    const response = safeParse(pipe(string(), parseJson(), object({ internalStatus: string() })), error.cause);
    outcome("rejected", code);
    captureException(error, {
      level: "error",
      tags: { ...tags, cause: "rejected", ...(response.success && { rejection: response.output.internalStatus }) },
      contexts: { payment: { ...contexts.payment, code, status: error.status } },
    });
    await reject(response.success ? response.output.internalStatus : String(error.status));
    return { code: "invalid payment" };
  });
}

export function extend(body: object) {
  return {
    hashes: sql`${transactions.hashes} || ARRAY[${zeroHash}]::text[]`,
    payload: sql`jsonb_set(${transactions.payload}, '{bodies}', COALESCE(${transactions.payload}->'bodies', '[]'::jsonb) || ${JSON.stringify([{ ...body, createdAt: new Date().toISOString() }])}::jsonb)`,
  };
}

export async function findOperation(hash: string | undefined) {
  if (!hash || !isHash(hash)) return;
  return await getUserOperationReceipt(publicClient, { hash }).catch((error: unknown) => {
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

export function decodeNonceKey(nonce: bigint) {
  const key = numberToHex(nonce >> 64n, { size: 24 });
  if (!key.startsWith(nonceKeyPrefix)) return;
  const id = key.slice(nonceKeyPrefix.length);
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
}

export function isVirtual(currency: string): currency is (typeof virtualCurrencies)[number] {
  return new Set<string>(virtualCurrencies).has(currency);
}

function walletStatus(user: InferInput<typeof UserResponse>) {
  const wallet = user.platformStatus?.WALLET;
  if (wallet === undefined || !currenciesByExchange[user.exchange].some((currency) => isVirtual(currency))) return;
  return classify("wallet platform", userStatuses, wallet, "UNKNOWN");
}

function skipCache(error: unknown) {
  captureException(error, { level: "warning", fingerprint: ["{{ default }}", "manteca-wallet-cache"] });
  return null;
}

function walletSteps({ onboarding }: InferInput<typeof UserResponse>) {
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

function merchant(code: string) {
  for (let index = 0; index + 4 <= code.length; ) {
    const size = code.slice(index + 2, index + 4);
    if (!/^\d{2}$/.test(size)) return;
    const length = Number(size);
    if (code.slice(index, index + 2) === "59") return code.slice(index + 4, index + 4 + length) || undefined;
    index += 4 + length;
  }
}

function legalId(value: string) {
  return value.toLowerCase().replaceAll(/[.-]/g, "");
}

const nonceKeyPrefix = stringToHex("exa", { size: 8 });
