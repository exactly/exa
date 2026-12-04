import { alpha3ToAlpha2 } from "i18n-iso-countries";
import {
  is,
  length,
  literal,
  maxLength,
  minLength,
  object,
  optional,
  parse,
  picklist,
  pipe,
  regex,
  string,
  union,
  type InferOutput,
} from "valibot";
import { isAddressEqual } from "viem";

import { isBase } from "@exactly/common/generated/chain";

import ServiceError from "../ServiceError";

import type createPanda from "../panda";
import type { Address } from "@exactly/common/validation";

export const name = "panda" as const;

export const Currency = ["USD", "MXN", "BRL"] as const;
export const OfframpCurrency = ["USD", "MXN"] as const;

export async function getProvider(panda: Panda, pandaId: null | string) {
  const user = pandaId ? await panda.getUser(pandaId) : undefined;
  const approved = user?.applicationStatus === "approved";
  return {
    onramp: { currencies: approved ? [...Currency] : [] },
    offramp: { currencies: approved ? [...OfframpCurrency] : [] },
    status: approved ? ("ACTIVE" as const) : ("NOT_AVAILABLE" as const),
  };
}

export async function getQuote(panda: Panda, direction: "offramp" | "onramp", currency: (typeof Currency)[number]) {
  const { currency: fiatCurrency, rail: fiatRail } = fiat[currency];
  if (direction === "onramp") {
    const { exchangeRate } = await panda.getExchangeRate({
      sourceCurrency: fiatCurrency,
      sourceRail: fiatRail,
      destinationCurrency: "usdc",
      destinationRail: rail(),
    });
    const rate = String(1 / Number(exchangeRate));
    return { buyRate: rate, sellRate: rate };
  }
  const { exchangeRate } = await panda.getExchangeRate({
    sourceCurrency: "usdc",
    sourceRail: rail(),
    destinationCurrency: fiatCurrency,
    destinationRail: fiatRail,
  });
  return { buyRate: exchangeRate, sellRate: exchangeRate };
}

export async function getDepositDetails(
  panda: Panda,
  userId: string,
  account: Address,
  currency: (typeof Currency)[number],
) {
  const destination = rail();
  const source = fiat[currency];
  const routes = await panda.getPaymentRoutes(userId);
  const route = await (routes.find(
    (candidate) =>
      candidate.status !== "deleted" &&
      candidate.source.currency === source.currency &&
      candidate.destination.currency === "usdc" &&
      candidate.destination.rail === destination &&
      candidate.destination.address.type === "onchain" &&
      isAddressEqual(candidate.destination.address.address as Address, account),
  ) ??
    panda.createPaymentRoute({
      userId,
      source,
      destination: { currency: "usdc", rail: destination, address: { type: "onchain", address: account } },
    }));
  if (route.status !== "active") throw new Error(ErrorCodes.NOT_ACTIVE_ROUTE);
  return (route.depositAddresses ?? []).flatMap((deposit) => {
    const details = deposit.type === "fiat" ? fiatDeposit(deposit) : undefined;
    return details ? [details] : [];
  });
}

function fiatDeposit(deposit: Extract<NonNullable<PaymentRoute["depositAddresses"]>[number], { type: "fiat" }>) {
  if (deposit.rail === "mx_spei" && deposit.clabeNumber) {
    return {
      network: "SPEI" as const,
      displayName: "SPEI" as const,
      beneficiaryName: deposit.beneficiaryName ?? "",
      clabe: deposit.clabeNumber,
      fee: "0.0",
      estimatedProcessingTime: "300",
    };
  }
  if (deposit.rail === "br_pix" && deposit.pixKey) {
    return {
      network: "PIX" as const,
      displayName: "PIX KEY" as const,
      beneficiaryName: deposit.beneficiaryName ?? "",
      pixKey: deposit.pixKey,
      fee: "0.0",
      estimatedProcessingTime: "300",
    };
  }
  if (deposit.rail !== "ach" && deposit.rail !== "wire") return;
  if (!deposit.accountNumber || !deposit.routingNumber) return;
  const details = {
    beneficiaryName: deposit.beneficiaryName ?? "",
    routingNumber: deposit.routingNumber,
    accountNumber: deposit.accountNumber,
    bankName: deposit.beneficiaryBankName ?? "",
    bankAddress: deposit.beneficiaryBankAddress ?? "",
    beneficiaryAddress: deposit.beneficiaryAddress ?? "",
    fee: "0.0",
    estimatedProcessingTime: processing[deposit.rail],
  };
  return deposit.rail === "ach"
    ? { network: "ACH" as const, displayName: "ACH" as const, ...details }
    : { network: "WIRE" as const, displayName: "WIRE" as const, ...details };
}

export async function getOfframpDepositDetails(
  panda: Panda,
  userId: string,
  account: Address,
  externalAccountId: string,
  currency: (typeof OfframpCurrency)[number],
) {
  const source = rail();
  const routes = await panda.getPaymentRoutes(userId);
  const route = await (routes.find(
    (candidate) =>
      candidate.status !== "deleted" &&
      candidate.source.currency === "usdc" &&
      candidate.source.rail === source &&
      candidate.destination.address.type === "paymentAccount" &&
      candidate.destination.address.id === externalAccountId,
  ) ??
    (async () => {
      const paymentAccounts = await panda.getPaymentAccounts(userId);
      const paymentAccount = paymentAccounts.find(({ id }) => id === externalAccountId);
      if (!paymentAccount) throw new Error(ErrorCodes.EXTERNAL_ACCOUNT_NOT_FOUND);
      return offramp(panda, userId, account, paymentAccount.id, payout(paymentAccount.externalFiatAccount));
    })());
  if (route.destination.currency !== fiat[currency].currency) throw new Error(ErrorCodes.CURRENCY_MISMATCH);
  if (route.status !== "active") throw new Error(ErrorCodes.NOT_ACTIVE_ROUTE);
  const deposit = route.depositAddresses?.find(({ type }) => type === "onchain");
  if (deposit?.type !== "onchain") throw new Error(ErrorCodes.NOT_ACTIVE_ROUTE);
  return [
    {
      network: networks[source].network,
      displayName: networks[source].displayName,
      address: deposit.address as Address,
      fee: "0.0",
      estimatedProcessingTime: "300",
      rail: is(picklist(["ach", "wire"]), route.destination.rail) ? route.destination.rail : undefined,
      reference: route.transferMessage,
    },
  ];
}

export async function createExternalAccount(
  panda: Panda,
  userId: string,
  account: Address,
  input: InferOutput<typeof ExternalAccountInput>,
) {
  const owner =
    input.accountOwnerType === "business"
      ? { beneficiaryType: "business" as const, beneficiaryBusinessName: input.businessName }
      : {
          beneficiaryType: "individual" as const,
          beneficiaryFirstName: input.firstName,
          beneficiaryLastName: input.lastName,
        };
  const paymentAccount = await panda
    .createPaymentAccount(userId, { ...owner, ...bankAccount(input) }, ownerName(owner).slice(0, 64))
    .catch((error: unknown) => {
      if (error instanceof ServiceError && error.status === 400 && /routing number/i.test(error.message)) {
        throw new Error(ErrorCodes.INVALID_ROUTING_NUMBER, { cause: error });
      }
      throw error;
    });
  await offramp(panda, userId, account, paymentAccount.id, payout(paymentAccount.externalFiatAccount));
  return externalAccount(paymentAccount);
}

export async function listExternalAccounts(panda: Panda, userId: string) {
  const paymentAccounts = await panda.getPaymentAccounts(userId);
  return paymentAccounts
    .filter(({ externalFiatAccount }) => is(picklist(OfframpCurrency), externalFiatAccount.currency.toUpperCase()))
    .map((paymentAccount) => externalAccount(paymentAccount));
}

export async function removeExternalAccount(panda: Panda, userId: string, externalAccountId: string) {
  const [paymentAccounts, routes] = await Promise.all([
    panda.getPaymentAccounts(userId),
    panda.getPaymentRoutes(userId),
  ]);
  if (!paymentAccounts.some(({ id }) => id === externalAccountId)) {
    throw new Error(ErrorCodes.EXTERNAL_ACCOUNT_NOT_FOUND);
  }
  await Promise.all(
    routes
      .filter(
        ({ destination: { address }, status }) =>
          status !== "deleted" && address.type === "paymentAccount" && address.id === externalAccountId,
      )
      .map(({ id }) => panda.deletePaymentRoute(id)),
  );
  await panda.deletePaymentAccount(externalAccountId);
}

const Name = pipe(string(), minLength(1), maxLength(255));

const UsdAccount = {
  provider: literal("panda"),
  currency: literal("USD"),
  rail: optional(picklist(["ach", "wire"]), "ach"),
  accountNumber: pipe(string(), regex(/^\d{4,17}$/, "4-17 digits")),
  routingNumber: pipe(string(), regex(/^\d{9}$/, "9 digits")),
  checkingOrSavings: picklist(["checking", "savings"]),
  bankName: optional(Name),
  address: object({
    streetLine1: pipe(string(), minLength(1), maxLength(100)),
    streetLine2: optional(pipe(string(), minLength(1), maxLength(100))),
    city: pipe(string(), minLength(1), maxLength(50)),
    state: pipe(string(), minLength(1), maxLength(50)),
    postalCode: pipe(string(), minLength(1), maxLength(15)),
    country: pipe(string(), length(3, "3-letter iso 3166-1 code")),
  }),
};

const MxnAccount = {
  provider: literal("panda"),
  currency: literal("MXN"),
  clabe: pipe(string(), regex(/^\d{18}$/, "18 digits")), // cspell:ignore clabe
};

const Business = { accountOwnerType: literal("business"), businessName: Name };
const Individual = { accountOwnerType: optional(literal("individual"), "individual"), firstName: Name, lastName: Name };

export const ExternalAccountInput = union([
  object({ ...UsdAccount, ...Business }),
  object({ ...UsdAccount, ...Individual }),
  object({ ...MxnAccount, ...Business }),
  object({ ...MxnAccount, ...Individual }),
]);

export const ErrorCodes = {
  CURRENCY_MISMATCH: "currency mismatch",
  EXTERNAL_ACCOUNT_NOT_FOUND: "external account not found",
  INVALID_COUNTRY: "invalid country",
  INVALID_ROUTING_NUMBER: "invalid routing number",
  NOT_ACTIVE_ROUTE: "not active route",
};

function bankAccount(input: InferOutput<typeof ExternalAccountInput>) {
  if (input.currency === "MXN") {
    return { currency: "mxn" as const, rail: "mx_spei" as const, thirdParty: false, clabeNumber: input.clabe };
  }
  const countryCode = alpha3ToAlpha2(input.address.country);
  if (!countryCode) throw new Error(ErrorCodes.INVALID_COUNTRY);
  return {
    currency: "usd" as const,
    rail: input.rail,
    thirdParty: false,
    beneficiaryAddress: {
      addressLine1: input.address.streetLine1,
      addressLine2: input.address.streetLine2,
      city: input.address.city,
      region: input.address.state,
      postalCode: input.address.postalCode,
      countryCode,
    },
    bankName: input.bankName,
    accountNumber: input.accountNumber,
    routingNumber: input.routingNumber,
    bankAccountType: input.checkingOrSavings,
  };
}

function offramp(
  panda: Panda,
  userId: string,
  account: Address,
  paymentAccountId: string,
  fiatDestination: ReturnType<typeof payout>,
) {
  return panda.createPaymentRoute({
    userId,
    source: { currency: "usdc", rail: rail() },
    destination: { ...fiatDestination, address: { type: "paymentAccount", id: paymentAccountId } },
    refundAddress: account,
  });
}

function payout({ currency, rail: fiatRail }: { currency: string; rail: string }) {
  return currency === "mxn"
    ? { currency: "mxn" as const, rail: parse(literal("mx_spei"), fiatRail) }
    : { currency: parse(literal("usd"), currency), rail: parse(picklist(["ach", "wire"]), fiatRail) };
}

function externalAccount({ id, externalFiatAccount }: PaymentAccount) {
  return {
    id,
    currency: parse(picklist(OfframpCurrency), externalFiatAccount.currency.toUpperCase()),
    ownerName: ownerName(externalFiatAccount),
    bankName: externalFiatAccount.bankName,
    addressValid: true,
  };
}

function ownerName({
  beneficiaryBusinessName,
  beneficiaryFirstName,
  beneficiaryLastName,
}: {
  beneficiaryBusinessName?: string;
  beneficiaryFirstName?: string;
  beneficiaryLastName?: string;
}) {
  return beneficiaryBusinessName ?? [beneficiaryFirstName, beneficiaryLastName].filter(Boolean).join(" ");
}

function rail() {
  return isBase ? "base" : "optimism";
}

const fiat = {
  USD: { currency: "usd", rail: "ach" },
  MXN: { currency: "mxn", rail: "mx_spei" },
  BRL: { currency: "brl", rail: "br_pix" },
} as const;

const networks = {
  base: { network: "BASE", displayName: "Base" },
  optimism: { network: "OPTIMISM", displayName: "Optimism" },
} as const;

const processing = { ach: "1-3 business days", wire: "Same or next business day (US banking days)" } as const;

type Panda = ReturnType<typeof createPanda>;
type PaymentAccount = Awaited<ReturnType<Panda["getPaymentAccounts"]>>[number];
type PaymentRoute = Awaited<ReturnType<Panda["getPaymentRoutes"]>>[number];
