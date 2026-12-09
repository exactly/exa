import { captureException, getActiveSpan, logger, SPAN_STATUS_ERROR } from "@sentry/core";
import {
  array,
  boolean,
  custom,
  is,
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
  type Log,
} from "viem";
import { getUserOperationReceipt, UserOperationReceiptNotFoundError } from "viem/account-abstraction";
import { base, baseSepolia, optimism, optimismSepolia } from "viem/chains";

import chain, { marketAbi, marketUSDCAddress } from "@exactly/common/generated/chain";
import { Address, type Hash } from "@exactly/common/validation";

import { MantecaCountryCode } from "../persona";
import publicClient from "../publicClient";
import ServiceError from "../ServiceError";

import type createPersona from "../persona";
import type { IdentityDocument } from "../persona";

export const name = "manteca" as const;
export const offramp = "offramp-" as const;
export const sweep = { onramp: "onramp-", retry: "retry-", return: "return-" } as const;

export default function manteca(key: string, url: string) {
  let company:
    | undefined
    | { expiry: number; response: Promise<{ at: number; value: InferOutput<typeof CompanyResponse> }> };
  let minimum: undefined | { expiry: number; response: Promise<undefined | { at: number; value?: string }> };
  return {
    acceptTermsAndConditions,
    balances,
    convertBalanceToUsdc,
    createOrder,
    executePayment,
    getDeposit,
    getDepositDetails,
    getLimits,
    getMinimum,
    getPaymentDestination,
    getPaymentLock,
    getProvider,
    getRampSynthetic,
    getRefund,
    getQuote,
    getSettlement,
    getSettlements,
    getSynthetic,
    getTopUp,
    getUser,
    initiateOnboarding,
    lockPayment,
    onboarding,
    refundPayment,
    topUp,
    uploadIdentityFile,
    withdrawBalance,
    withdrawOrder,
  };

  async function acceptTermsAndConditions(userAnyId: string) {
    return await request(object({}), `/crypto/v2/onboarding-actions/accept-tyc`, {}, { userAnyId }, "POST", 10_000);
  }
  async function balances(userAnyId: string) {
    return await request(BalancesResponse, `/crypto/v2/user-balances/${userAnyId}`, {}, undefined, "GET", 10_000);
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
      if (!(error instanceof ServiceError)) throw error;
      if (error.status < 500) {
        if (error.name === "MantecaBlockedUif") throw new Error(ErrorCodes.BLOCKED_UIF, { cause: error });
        if (error.name === "MantecaUserNeedsExtraDoc")
          throw new Error(ErrorCodes.USER_NEEDS_EXTRA_DOC, { cause: error });
      }
      if (typeof error.cause === "string" && error.cause.includes(MantecaApiErrorCodes.INVALID_ORDER_SIZE)) {
        throw new Error(ErrorCodes.INVALID_ORDER_SIZE, { cause: error });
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
        (error.cause.includes(MantecaApiErrorCodes.SYNTHETIC_EXISTS) ||
          error.cause.includes(MantecaApiErrorCodes.DUPLICATE_REQUEST))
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
  function getExchange(countryCode: string): (typeof Exchange)[number] {
    if (isDevelopment()) return "ARGENTINA";
    const result = safeParse(picklist(MantecaCountryCode), countryCode);
    if (!result.success) throw new Error(`Invalid country: ${countryCode}`);
    return ExchangeByCountry[result.output];
  }
  async function getDeposit(id: string) {
    return await request(DepositResponse, `/crypto/v2/deposits/${id}`, {}, undefined, "GET", 10_000);
  }
  async function getLimits(userNumberId: string) {
    return await request(LimitsResponse, `/crypto/v2/limits/${userNumberId}`, {}, undefined, "GET", 10_000);
  }
  function getNationality(countryCode: string): string {
    if (isDevelopment()) return "Argentina";
    const result = safeParse(picklist(MantecaCountryCode), countryCode);
    if (!result.success) throw new Error(`Invalid country: ${countryCode}`);
    return Nationality[result.output];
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
  async function getPaymentDestination(destination: string) {
    return await request(
      object({ paymentAsset: string(), paymentExchange: optional(string()) }),
      `/crypto/v2/info/payment-destination?paymentDestination=${encodeURIComponent(destination)}`,
      {},
      undefined,
      "GET",
      10_000,
    ).catch((error: unknown) => {
      if (
        error instanceof ServiceError &&
        typeof error.cause === "string" &&
        error.cause.includes(MantecaApiErrorCodes.INVALID_QR)
      ) {
        throw new Error(ErrorCodes.INVALID_PAY, { cause: error });
      }
      throw error;
    });
  }
  async function getPaymentLock(code: string) {
    return await request(PaymentLockResponse, `/crypto/v2/payment-locks/${code}`, {}, undefined, "GET", 10_000).catch(
      (error: unknown) => {
        if (error instanceof ServiceError && error.status === 404) return;
        if (
          error instanceof ServiceError &&
          typeof error.cause === "string" &&
          error.cause.includes(MantecaApiErrorCodes.EXPIRED_LOCK)
        ) {
          return null;
        }
        throw error;
      },
    );
  }
  async function getProvider(account: Address, countryCode?: string) {
    if (Supported[chain.id] !== "OPTIMISM") {
      captureException(new Error("manteca not supported chain id"), { level: "error", contexts: { chain } });
      return { onramp: { currencies: [] }, status: "NOT_AVAILABLE" as const };
    }

    const currencies = getSupported(countryCode);
    const mantecaUser = await getUser(account);
    if (!mantecaUser) {
      return { onramp: { currencies }, status: "NOT_STARTED" as const };
    }
    const status = classify("user", UserStatus, mantecaUser.status, "UNKNOWN");
    if (status === "ACTIVE") {
      const exchange = mantecaUser.exchange;
      const limits = await getLimits(mantecaUser.numberId).catch((error: unknown) => {
        captureException(error, { level: "error" });
      });
      const exchangeLimits = limits?.find((limit) => limit.type === "EXCHANGE");
      return {
        onramp: {
          currencies: CurrenciesByExchange[exchange],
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
    const tasks = Object.entries(mantecaUser.onboarding).map(([step, { required, status: value }]) => {
      let taskStatus = statuses.get(value);
      if (taskStatus === undefined) {
        taskStatus = classify("task", onboardingTaskStatus, value, "IN_PROGRESS");
        statuses.set(value, taskStatus);
      }
      return { step, required, status: taskStatus };
    });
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
    const hasExpiredTasks = tasks.some(
      (task) => task.required && task.status === "EXPIRED" && !repeatable.has(task.step),
    );
    if (hasExpiredTasks) {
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
  async function getRampSynthetic(id: string) {
    return await request(RampSyntheticResponse, `/crypto/v2/synthetics/${id}`, {}, undefined, "GET", 10_000);
  }
  async function getRefund(userOpHash: string) {
    return await getWithdraw(`refund-${userOpHash}`);
  }
  async function getTopUp(userOpHash: string) {
    return await getWithdraw(`topup-${userOpHash}`);
  }
  async function getWithdraw(externalId: string) {
    return await request(WithdrawResponse, `/crypto/v2/withdraws/${externalId}`, {}, undefined, "GET", 10_000).catch(
      (error: unknown) => {
        if (
          error instanceof ServiceError &&
          typeof error.cause === "string" &&
          error.cause.includes(MantecaApiErrorCodes.WITHDRAW_NOT_FOUND)
        ) {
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
      if (
        error instanceof ServiceError &&
        typeof error.cause === "string" &&
        error.cause.includes(MantecaApiErrorCodes.PRICE_NOT_FOUND)
      ) {
        throw new Error(ErrorCodes.NOT_SUPPORTED_CURRENCY, { cause: error });
      }
      captureException(error, { level: "error" });
    });
    if (!quote) return;
    return { buyRate: quote.buy, sellRate: quote.sell };
  }
  async function getSettlement(currency: string) {
    const { [entityOf(currency)]: settlements } = await getSettlements();
    if (!settlements) throw new Error(ErrorCodes.NOT_SUPPORTED_CURRENCY);
    return settlements[0];
  }
  async function getSettlements() {
    const find = await getAddresses();
    return Object.fromEntries(
      (["WALLET_ARG", "CRYPTO_GLOBAL"] as const).flatMap((entity) => {
        const [first, ...others] = find("SETTLEMENT", entity);
        return first ? [[entity, [first, ...others] satisfies [Address, ...Address[]]] as const] : [];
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
    const network = Supported[chain.id];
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
        if (
          error instanceof ServiceError &&
          typeof error.cause === "string" &&
          error.cause.includes(MantecaApiErrorCodes.SYNTHETIC_NOT_FOUND)
        ) {
          return null;
        }
        throw error;
      },
    );
  }
  function getSupported(countryCode?: string): (typeof MantecaCurrency)[number][] {
    if (!countryCode) return [];
    if (isDevelopment()) return CurrenciesByExchange.ARGENTINA;
    const result = safeParse(picklist(MantecaCountryCode), countryCode);
    if (!result.success) return [];
    return CurrenciesByExchange[ExchangeByCountry[result.output]];
  }
  async function getUser(account: Address): Promise<InferInput<typeof UserResponse> | null> {
    const externalId = account.replace("0x", "");
    return await request(UserResponse, `/crypto/v2/users/${externalId}`, {}, undefined, "GET", 10_000).catch(
      (error: unknown) => {
        if (
          error instanceof ServiceError &&
          typeof error.cause === "string" &&
          error.cause.includes(MantecaApiErrorCodes.USER_NOT_FOUND)
        ) {
          return null;
        }
        throw error;
      },
    );
  }
  async function initiateOnboarding(user: InferInput<typeof UserOnboarding>) {
    return await request(NewUserResponse, "/crypto/v2/onboarding-actions/initial", {}, user, "POST", 10_000);
  }
  // eslint-disable-next-line unicorn/consistent-function-scoping
  function isDevelopment(): boolean {
    return DevelopmentChainIds.includes(chain.id as (typeof DevelopmentChainIds)[number]);
  }
  async function lockPayment(lock: InferInput<typeof PaymentLock>) {
    if (!Supported[chain.id]) {
      captureException(new Error("manteca not supported chain id"), { level: "error", contexts: { chain } });
      throw new Error(ErrorCodes.NOT_SUPPORTED_CHAIN_ID);
    }
    return await request(PaymentLockResponse, "/crypto/v2/payment-locks", {}, lock, "POST", 10_000).catch(
      (error: unknown) => {
        if (error instanceof ServiceError && typeof error.cause === "string") {
          const { cause } = error;
          if (cause.includes(MantecaApiErrorCodes.INVALID_AMOUNT))
            throw new Error(ErrorCodes.INVALID_AMOUNT, { cause: error });
          if (cause.includes(MantecaApiErrorCodes.INVALID_QR))
            throw new Error(ErrorCodes.INVALID_PAY, { cause: error });
          if (
            error.status === 403 &&
            cause.includes(MantecaApiErrorCodes.PERMISSIONS) &&
            /not enabled for qr payments/i.test(cause)
          ) {
            captureException(error, { level: "warning", fingerprint: ["pay-country-not-enabled"] });
            throw new Error(ErrorCodes.NOT_SUPPORTED_CURRENCY, { cause: error });
          }
          const rejection = (
            ["INVALID_LEGAL_ID", "PAYER_BLOCKED", "PAYER_NAME_MISMATCH", "RESTRICTED_NATIONALITY"] as const
          ).find((status) => cause.includes(MantecaApiErrorCodes[status]));
          if (rejection) {
            getActiveSpan()?.setAttributes({ "pay.rejection": rejection });
            captureException(new Error(rejection), {
              level: "warning",
              fingerprint: ["pay-payer-rejected", rejection],
            });
            throw new Error(ErrorCodes.PAYER_REJECTED, { cause: error });
          }
        }
        throw error;
      },
    );
  }
  async function onboarding(account: Address, credentialId: string, persona: PersonaService) {
    const externalId = account.replace("0x", "");
    if (Supported[chain.id] !== "OPTIMISM") {
      captureException(new Error("manteca not supported chain id"), { level: "error", contexts: { chain } });
      throw new Error(ErrorCodes.NOT_SUPPORTED_CHAIN_ID);
    }

    const mantecaUser = await getUser(account);
    const status = mantecaUser && classify("user", UserStatus, mantecaUser.status, "UNKNOWN");
    if (status === "ACTIVE") return;
    if (status === "INACTIVE" || status === "UNKNOWN") throw new Error(ErrorCodes.MANTECA_USER_INACTIVE);
    const personaAccount = await persona.getAccount(credentialId, "manteca");
    if (!personaAccount) throw new Error(ErrorCodes.NO_PERSONA_ACCOUNT);
    const countryCode = personaAccount.attributes["country-code"];

    const identityDocument = await persona.getDocumentForManteca(
      personaAccount.attributes.fields.documents.value,
      countryCode,
    );
    if (!identityDocument) {
      throw new Error(ErrorCodes.NO_DOCUMENT, {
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
        },
      }).catch((error: unknown) => {
        if (
          error instanceof ServiceError &&
          typeof error.cause === "string" &&
          error.cause.includes(MantecaApiErrorCodes.INVALID_LEGAL_ID)
        ) {
          throw new Error(ErrorCodes.INVALID_LEGAL_ID, { cause: error });
        }
        throw error;
      });
      const newStatus = classify("user", UserStatus, user.status, "UNKNOWN");
      if (newStatus === "INACTIVE" || newStatus === "UNKNOWN") throw new Error(ErrorCodes.MANTECA_USER_INACTIVE);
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
  async function refundPayment(userOpHash: string, address: Address, amount: bigint, currency: string) {
    if (!(RefundCurrency as readonly string[]).includes(currency)) throw new Error(ErrorCodes.NOT_SUPPORTED_CURRENCY);
    const user = "Exactly-argentina";
    const entity = entityOf(currency);
    const network = Supported[chain.id];
    if (!network) throw new Error(ErrorCodes.NOT_SUPPORTED_CHAIN_ID);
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
        if (error.cause.includes(MantecaApiErrorCodes.WITHDRAW_EXISTS)) {
          const existing = await getRefund(userOpHash);
          if (existing) return { ...existing, created: false };
        }
        if (error.cause.includes(MantecaApiErrorCodes.NO_FUNDS)) throw new Error(ErrorCodes.NO_FUNDS, { cause: error });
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
  async function topUp(userOpHash: string, amount: bigint, currency: string) {
    const network = Supported[chain.id];
    if (!network) throw new Error(ErrorCodes.NOT_SUPPORTED_CHAIN_ID);
    const [address, ...others] = new Set((await getAddresses())("COLLECT", entityOf(currency)));
    if (!address) throw new Error("missing collect address");
    if (others.length > 0) throw new Error("ambiguous collect address");
    await request(
      object({}),
      "/crypto/v2/accounting/withdraws",
      {},
      {
        externalId: `topup-${userOpHash}`,
        group: entityOf(currency),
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
        if (error.cause.includes(MantecaApiErrorCodes.WITHDRAW_EXISTS)) return;
        if (error.cause.includes(MantecaApiErrorCodes.DUPLICATE_REQUEST)) {
          throw new Error(ErrorCodes.DUPLICATE_REQUEST, { cause: error });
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
      network?: (typeof Network)[number];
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

    if (!network && Supported[chain.id] !== "OPTIMISM") {
      captureException(new Error("manteca not supported chain id"), { level: "error", contexts: { chain } });
      throw new Error(ErrorCodes.NOT_SUPPORTED_CHAIN_ID);
    }

    await withdrawOrder({
      externalId,
      userAnyId: userNumberId,
      legalEntity,
      asset,
      amount: short ? assetBalance : amount,
      destination: { address, network: network ?? "OPTIMISM" },
    }).catch((error: unknown) => {
      if (
        error instanceof ServiceError &&
        typeof error.cause === "string" &&
        error.cause.includes(MantecaApiErrorCodes.WITHDRAW_EXISTS)
      ) {
        return;
      }
      throw error;
    });
  }
  async function withdrawOrder(withdraw: InferInput<typeof Withdraw>) {
    return await request(WithdrawResponse, "/crypto/v2/withdraws", {}, withdraw, "POST", 10_000);
  }
  // eslint-disable-next-line unicorn/consistent-function-scoping
  function getDepositDetails(currency: (typeof MantecaCurrency)[number], exchange: (typeof Exchange)[number]) {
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
      case "BRL-BRAZIL":
        return [
          {
            beneficiaryName: "JUST PAGAMENTOS LTDA", // cspell:ignore PAGAMENTOS LTDA
            merchantCity: "São Paulo",
            displayName: "PIX KEY",
            estimatedProcessingTime: "300",
            fee: "0.0",
            network: "PIX",
            pixKey: "100d6f24-c507-43a1-935c-ba3fb9d1c16d", // gitleaks:allow public PIX deposit key; not a credential
            postalCode: "09751-000",
          } as const,
        ];
      default:
        captureException(new Error("manteca not supported currency"), {
          level: "error",
          contexts: { details: { currency, exchange } },
        });
        throw new Error(ErrorCodes.NOT_SUPPORTED_CURRENCY);
    }
  }
}

// #region schemas
export const Currency = ["ARS", "BRL", "USD"] as const;
const DevelopmentChainIds = [baseSepolia.id, optimismSepolia.id] as const;
export const Network = ["BASE", "OPTIMISM"] as const;

const Supported: Record<number, (typeof Network)[number] | undefined> = {
  [base.id]: "BASE",
  [baseSepolia.id]: "BASE",
  [optimism.id]: "OPTIMISM",
  [optimismSepolia.id]: "OPTIMISM",
} as const;

export const WithdrawStatus = ["PENDING", "EXECUTED", "CANCELLED"] as const;
export const Withdraw = object({
  externalId: optional(string()),
  userAnyId: string(),
  legalEntity: optional(string()),
  asset: string(),
  amount: string(),
  withdrawLockCode: optional(string()),
  destination: object({ address: Address, network: picklist(Network) }),
});

const WithdrawLocks = record(string(), object({ code: string(), cost: string() }));

export const WithdrawResponse = object({
  id: string(),
  numberId: string(),
  userExternalId: optional(string()),
  amount: string(),
  status: picklist(WithdrawStatus),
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

export const OrderStatus = ["PENDING", "COMPLETED", "CANCELLED"] as const;
export const OrderResponse = object({
  id: string(),
  numberId: string(),
  userExternalId: optional(string()),
  status: picklist(OrderStatus),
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
  sender: optional(object({ legalId: string(), legalIdNationality: nullish(string()) })),
  paymentRecipientName: optional(string()),
  paymentRecipientLegalId: optional(string()),
  paymentAssetAmount: string(),
  paymentAsset: string(),
  paymentPrice: optional(string()),
  paymentAgainstAmount: string(),
  expireAt: string(),
  creationTime: string(),
});

export const SyntheticStatus = ["STARTING", "ACTIVE", "PAUSED", "WAITING", "COMPLETED", "CANCELLED"] as const;
export const SyntheticState = union([
  picklist(SyntheticStatus),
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
  stages: record(
    string(),
    object({
      stageType: string(),
      side: nullish(string()),
      legalEntity: nullish(string()),
      assetToRefund: nullish(string()),
      amountToRefund: nullish(string()),
      internalRefund: nullish(boolean()),
      depositIds: nullish(array(string())),
    }),
  ),
});

export const DepositResponse = object({ network: nullish(string()) });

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

export const PayCurrency = pipe(string(), regex(/^[A-Z]{3}$/));
export const CompanyUser = custom<`Exactly-${string}`>(
  (value) => typeof value === "string" && /^Exactly-[a-z-]+$/.test(value),
);
export const RefundCurrency = ["ARS"] as const satisfies readonly ["ARS"];

export const QuoteResponse = object({ ticker: string(), timestamp: string(), buy: string(), sell: string() });

export const LimitType = ["EXCHANGE", "REMITTANCE"] as const;
export const LimitsResponse = array(
  object({
    exchangeCountry: string(),
    asset: string(),
    type: picklist(LimitType),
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

export const Exchange = [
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

type CountryCode = (typeof MantecaCountryCode)[number];

export const ExchangeByCountry: Record<CountryCode, (typeof Exchange)[number]> = {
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
export const Nationality: Record<CountryCode, string> = {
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

export const MantecaCurrency = ["ARS", "USD", "BRL"] as const satisfies readonly (typeof Currency)[number][];

export const CurrenciesByExchange: Record<(typeof Exchange)[number], (typeof MantecaCurrency)[number][]> = {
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
    exchange: picklist(Exchange),
    onboarding: UserOnboardingTasks,
    creationTime: string(),
    updatedAt: string(),
  }),
});

export const UserStatus = ["ONBOARDING", "ACTIVE", "INACTIVE"] as const;
export const UserResponse = object({
  id: string(),
  numberId: string(),
  externalId: optional(string()),
  sessionId: optional(string()),
  status: string(),
  type: picklist(["INDIVIDUAL", "BUSINESS"]),
  exchange: picklist(Exchange),
  onboarding: UserOnboardingTasks,
  creationTime: string(),
  updatedAt: string(),
});

export const UserOnboarding = object({
  externalId: optional(string()),
  email: string(),
  legalId: string(),
  type: picklist(["INDIVIDUAL", "BUSINESS"]),
  exchange: picklist(Exchange),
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
// #endregion schemas

// #region utils
export async function pay(
  ramp: ReturnType<typeof manteca>,
  persona: Pick<ReturnType<typeof createPersona>, "getAccount">,
  credentialId: string,
  {
    userOpHash,
    sender,
    nonce,
    success,
    lock,
    logs,
    refund,
    settlements,
  }: {
    lock: InferOutput<typeof PaymentLockResponse> | null | undefined;
    logs: Log[];
    nonce: bigint;
    refund: boolean;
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
    return { code: ErrorCodes.INVALID_PAYMENT };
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
    return { code: ErrorCodes.INVALID_PAYMENT };
  }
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
    return {
      code: lock === null ? ErrorCodes.EXPIRED_LOCK : ErrorCodes.INVALID_PAYMENT,
      cause: lock === null ? "expired" : "lock",
    };
  }
  const personaAccount = await persona.getAccount(credentialId, "basic");
  const payer = lock.sender;
  if (
    !payer ||
    !payerDocuments(personaAccount?.attributes.fields.documents.value ?? [], lock.paymentAsset).some((document) =>
      isSender(document, payer),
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
    return { code: ErrorCodes.INVALID_PAYMENT, cause: "payer" };
  }
  const { [entityOf(lock.paymentAsset)]: receivers } = settlements;
  if (!receivers) throw new Error(ErrorCodes.NOT_SUPPORTED_CURRENCY);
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
    return { code: ErrorCodes.INVALID_PAYMENT, cause: "amount" };
  }
  return await ramp.executePayment(code, userOpHash).catch((error: unknown) => {
    if (
      !(error instanceof ServiceError) ||
      error.status >= 500 ||
      error.status === 401 ||
      error.status === 403 ||
      error.status === 408 ||
      error.status === 429 ||
      (typeof error.cause === "string" &&
        (error.cause.includes(MantecaApiErrorCodes.SYNTHETIC_EXISTS) ||
          error.cause.includes(MantecaApiErrorCodes.DUPLICATE_REQUEST)))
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
    return { code: ErrorCodes.INVALID_PAYMENT, cause: "rejected" };
  });
}

export function payerDocuments(
  documents: readonly { value: InferOutput<typeof IdentityDocument> }[],
  currency: string,
) {
  if (!is(PayCurrency, currency)) return [];
  return (
    currency === "ARS"
      ? ([
          ["id", (country: string) => country === "AR"],
          ["id", (country: string) => country !== "AR"],
        ] as const)
      : ([
          ["id", (country: string) => currency !== "BRL" || country !== "BR"],
          ["pp", (country: string) => country === "AR"],
        ] as const)
  ).flatMap(([idClass, allowed]) =>
    documents
      .toReversed()
      .filter(({ value }) => value.id_class.value === idClass && allowed(value.id_issuing_country.value))
      .map(({ value }) => ({ legalId: value.id_number.value, legalIdNationality: value.id_issuing_country.value })),
  );
}

export function isSender(
  document: { legalId: string; legalIdNationality: string },
  sender: { legalId: string; legalIdNationality?: null | string },
) {
  return (
    legalId(document.legalId) === legalId(sender.legalId) &&
    (!sender.legalIdNationality || document.legalIdNationality === sender.legalIdNationality)
  );
}

export function entityOf(currency: string) {
  return currency === "ARS" ? "WALLET_ARG" : "CRYPTO_GLOBAL";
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

function legalId(value: string) {
  return value.toLowerCase().replaceAll(/[.-]/g, "");
}

const nonceKeyPrefix = stringToHex("exa", { size: 8 });
// #endregion utils

export const ErrorCodes = {
  NOT_SUPPORTED_CHAIN_ID: "not supported chain id",
  NOT_SUPPORTED_CURRENCY: "not supported currency",
  PAYER_REJECTED: "payer rejected",
  MANTECA_USER_INACTIVE: "manteca user inactive",
  BLOCKED_UIF: "blocked uif",
  USER_NEEDS_EXTRA_DOC: "user needs extra doc",
  DUPLICATE_REQUEST: "duplicate request",
  EXPIRED_LOCK: "expired lock",
  INVALID_AMOUNT: "invalid amount",
  INVALID_LEGAL_ID: "invalid legal id",
  INVALID_ORDER_SIZE: "invalid order size",
  INVALID_PAYMENT: "invalid payment",
  INVALID_PAY: "invalid pay",
  NO_FUNDS: "no funds",
  NO_PERSONA_ACCOUNT: "no persona account",
  NO_DOCUMENT: "no document",
};

const MantecaApiErrorCodes = {
  DUPLICATE_REQUEST: "DUPLICATE_REQUEST",
  EXPIRED_LOCK: "EXPIRED_LOCK",
  INVALID_AMOUNT: "amount has wrong value",
  INVALID_LEGAL_ID: "legalId has wrong value",
  INVALID_ORDER_SIZE: "MIN_SIZE",
  INVALID_QR: "PAYMENT_DESTINATION",
  NO_FUNDS: "NO_FUNDS",
  PAYER_BLOCKED: "PAYER_BLOCKED",
  PAYER_NAME_MISMATCH: "PAYER_NAME_MISMATCH",
  PERMISSIONS: "PERMISSIONS",
  PRICE_NOT_FOUND: "PRICE_NF",
  RESTRICTED_NATIONALITY: "RESTRICTED_NATIONALITY",
  SYNTHETIC_EXISTS: "SYNTHETIC_EXISTS",
  SYNTHETIC_NOT_FOUND: "SYNTHETIC_NF",
  USER_NOT_FOUND: "USER_NF",
  WITHDRAW_EXISTS: "WITHDRAW_EXISTS",
  WITHDRAW_NOT_FOUND: "WITHDRAW_NF",
} as const;

type PersonaService = Pick<ReturnType<typeof createPersona>, "getAccount" | "getDocument" | "getDocumentForManteca">;
