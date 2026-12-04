import { captureException } from "@sentry/core";
import { alpha3ToAlpha2 } from "i18n-iso-countries";
import {
  boolean,
  check,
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
  safeParse,
  string,
  transform,
  union,
  ValiError,
  type InferInput,
  type InferOutput,
} from "valibot";
import { isAddressEqual } from "viem";

import { exaPreviewerAbi, exaPreviewerAddress, isBase } from "@exactly/common/generated/chain";
import ProposalType, { decodeWithdraw } from "@exactly/common/ProposalType";
import { business } from "@exactly/common/tenants";
import { Address } from "@exactly/common/validation";

import { FiatAccount, home, type Customer } from "../panda";
import publicClient from "../publicClient";
import ServiceError from "../ServiceError";

import type createPanda from "../panda";
import type { Redis } from "ioredis";

export const name = "panda" as const;

export function payouts(paymentAccountId: string) {
  return `panda:payouts:${paymentAccountId}`;
}

export function edits(paymentAccountId: string) {
  return `panda:edits:${paymentAccountId}`;
}

export function replaced(paymentAccountId: string) {
  return `panda:replaced:${paymentAccountId}`;
}

export function retired(paymentAccountId: string) {
  return `panda:retired:${paymentAccountId}`;
}

export function deferred(paymentAccountId: string) {
  return `panda:deferred:${paymentAccountId}`;
}

export const ended = new Set(["cancelled", "expired", "failed", "refunded", "settled"]);

export const Currency = ["USD", "MXN", "BRL"] as const;
export const OfframpCurrency = ["USD", "MXN"] as const;

export async function getCustomer(
  programs: Programs,
  credential: { id: string; pandaId: null | string; salt: string },
) {
  if (parse(Address, credential.salt) === business) {
    const panda = programs.program("BASE");
    const application = await panda.getCompanyApplication(credential.id);
    if (!application) return;
    return {
      panda,
      customer: { companyId: application.id },
      approved: () => Promise.resolve(application.applicationStatus === "approved"),
      holder: () =>
        panda
          .getCompany(application.id)
          .then((company) => ({ beneficiaryType: "business" as const, name: company.name })),
    };
  }
  const { pandaId } = credential;
  if (!pandaId) return;
  const panda = programs.program(home());
  let user: ReturnType<Panda["getUser"]> | undefined;
  const getUser = () => (user ??= panda.getUser(pandaId));
  return {
    panda,
    customer: { userId: pandaId },
    approved: () => getUser().then(({ applicationStatus }) => applicationStatus === "approved"),
    holder: () =>
      getUser().then(({ firstName, lastName }) => ({
        beneficiaryType: "individual" as const,
        name: `${firstName} ${lastName}`,
      })),
  };
}

export type Found = NonNullable<Awaited<ReturnType<typeof getCustomer>>>;

export async function getProvider(programs: Programs, credential: Parameters<typeof getCustomer>[1]) {
  const found = await getCustomer(programs, credential);
  if (!found || !(await found.approved())) {
    return { onramp: { currencies: [] }, offramp: { currencies: [] }, status: "NOT_AVAILABLE" as const };
  }
  return {
    onramp: { currencies: [...Currency] },
    offramp: { currencies: [...OfframpCurrency] },
    status: "ACTIVE" as const,
    holder: await found.holder().catch((error: unknown): undefined => {
      captureException(error, { level: "error" });
    }),
  };
}

export async function getQuote(
  panda: Panda,
  direction: "offramp" | "onramp",
  currency: (typeof Currency)[number],
  fiatRail: "ach" | "wire" | (typeof fiat)[keyof typeof fiat]["rail"] = fiat[currency].rail,
) {
  const fiatCurrency = fiat[currency].currency;
  try {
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
  } catch (error) {
    captureException(error, { level: "error" });
  }
}

export async function getDepositDetails(
  panda: Panda,
  customer: Customer,
  account: Address,
  currency: (typeof Currency)[number],
) {
  const destination = rail();
  const source = fiat[currency];
  const matching = (candidate: PaymentRoute) =>
    candidate.source.currency === source.currency &&
    candidate.destination.currency === "usdc" &&
    candidate.destination.rail === destination &&
    candidate.destination.address.type === "onchain" &&
    candidate.destination.address.address.toLowerCase() === account.toLowerCase();
  const route =
    current(await panda.getPaymentRoutes(customer), matching) ??
    (await oldest(
      panda,
      customer,
      matching,
      await panda
        .createPaymentRoute(customer, {
          source,
          destination: { currency: "usdc", rail: destination, address: { type: "onchain", address: account } },
        })
        .catch(declined),
    ));
  if (route.status === "pending") throw new Error(ErrorCodes.PENDING_ROUTE);
  if (route.status !== "active") throw new Error(ErrorCodes.NOT_ACTIVE_ROUTE);
  const details = (route.depositAddresses ?? []).flatMap((deposit) => {
    const detail = deposit.type === "fiat" ? fiatDeposit(deposit) : undefined;
    return detail ? [detail] : [];
  });
  if (details.length === 0) throw new Error(ErrorCodes.NOT_ACTIVE_ROUTE);
  return details;
}

export async function getOfframpDepositDetails(
  panda: Panda,
  redis: Redis,
  customer: Customer,
  account: Address,
  externalAccountId: string,
  currency: (typeof OfframpCurrency)[number],
) {
  const source = rail();
  const matching = settling(externalAccountId);
  const [routes, mark] = await Promise.all([
    panda.getPaymentRoutes(customer),
    redis.exists(retired(externalAccountId)),
  ]);
  if (mark) throw new Error(ErrorCodes.EXTERNAL_ACCOUNT_NOT_FOUND);
  const route = await (current(routes, matching) ??
    (async () => {
      const paymentAccount = await panda
        .getPaymentAccounts(customer)
        .then((paymentAccounts) => paymentAccounts.find(({ id }) => id === externalAccountId));
      if (!paymentAccount) throw new Error(ErrorCodes.EXTERNAL_ACCOUNT_NOT_FOUND);
      if (paymentAccount.externalFiatAccount.currency !== fiat[currency].currency) {
        throw new Error(ErrorCodes.CURRENCY_MISMATCH);
      }
      return oldest(
        panda,
        customer,
        matching,
        await offramp(panda, customer, account, paymentAccount.id, payout(paymentAccount.externalFiatAccount)),
      );
    })());
  if (route.destination.currency !== fiat[currency].currency) throw new Error(ErrorCodes.CURRENCY_MISMATCH);
  if (route.status === "pending") throw new Error(ErrorCodes.PENDING_ROUTE);
  if (route.status !== "active") throw new Error(ErrorCodes.NOT_ACTIVE_ROUTE);
  const deposit = onchain(route);
  if (deposit?.type !== "onchain") throw new Error(ErrorCodes.NOT_ACTIVE_ROUTE);
  return [
    {
      network: networks[source].network,
      displayName: networks[source].displayName,
      address: parse(Address, deposit.address),
      fee: "0.0",
      estimatedProcessingTime: "300",
      rail: is(picklist(["ach", "wire"]), route.destination.rail) ? route.destination.rail : undefined,
      reference: route.transferMessage,
    },
  ];
}

export async function createExternalAccount(
  panda: Panda,
  redis: Redis,
  { customer }: Found,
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
  const [paymentAccount, route] = await save(
    panda,
    redis,
    customer,
    account,
    await panda.getPaymentAccounts(customer),
    { ...owner, ...bankAccount(input), thirdParty: !input.ownAccount },
    ownerName(owner),
  );
  try {
    await usable(panda, customer, account, paymentAccount, route);
  } catch (error) {
    if (error instanceof Error && error.message === ErrorCodes.PENDING_ROUTE) {
      return externalAccount(paymentAccount, { status: "pending" });
    }
    throw error;
  }
  return externalAccount(paymentAccount);
}

export async function updateExternalAccount(
  panda: Panda,
  redis: Redis,
  customer: Customer,
  account: Address,
  externalAccountId: string,
  update: InferOutput<typeof UpdateExternalAccountInput>,
) {
  const [{ paymentAccounts, saved, routes, all }, previous, dropped] = await Promise.all([
    idle(panda, redis, customer, account, externalAccountId),
    redis.get(replaced(externalAccountId)),
    redis.exists(retired(externalAccountId)),
  ]);
  if (dropped) throw new Error(ErrorCodes.EXTERNAL_ACCOUNT_NOT_FOUND);
  if (saved.externalFiatAccount.currency !== "usd") throw new Error(ErrorCodes.CURRENCY_MISMATCH);
  const pending =
    previous && (await redis.get(edits(previous))) === externalAccountId
      ? paymentAccounts.find(({ id }) => id === previous)
      : undefined;
  const edited = safeParse(FiatAccount, {
    ...(pending ?? saved).externalFiatAccount,
    ...(update.account?.routingNumber && { routingNumber: update.account.routingNumber }),
    ...(update.account?.checkingOrSavings && { bankAccountType: update.account.checkingOrSavings }),
    ...(update.address && { beneficiaryAddress: beneficiaryAddress(update.address) }),
  });
  if (!edited.success) throw new Error(ErrorCodes.NOT_EDITABLE, { cause: new ValiError(edited.issues) });
  if (matches(saved.externalFiatAccount, edited.output)) {
    await usable(panda, customer, account, saved, current(routes, settling(externalAccountId)));
    if (previous) await drop(panda, redis, all, externalAccountId, previous);
    return externalAccount(saved);
  }
  const [paymentAccount, created] = await save(
    panda,
    redis,
    customer,
    account,
    paymentAccounts.filter(({ id }) => id !== externalAccountId),
    edited.output,
    saved.nickname,
  );
  const listed = created ? undefined : current(all, settling(paymentAccount.id));
  const route =
    created ??
    listed ??
    (await oldest(
      panda,
      customer,
      settling(paymentAccount.id),
      await offramp(panda, customer, account, paymentAccount.id, payout(paymentAccount.externalFiatAccount)),
    ));
  const own = route !== listed || paymentAccount.id === pending?.id;
  let took = false;
  try {
    try {
      await usable(panda, customer, account, paymentAccount, route);
    } catch (error) {
      if (
        !(
          error instanceof Error &&
          (error.message === ErrorCodes.PENDING_ROUTE || error.message === ErrorCodes.NOT_ACTIVE_ROUTE) &&
          own
        )
      ) {
        throw error;
      }
      await link(redis, paymentAccount.id, externalAccountId);
      try {
        await usable(
          panda,
          customer,
          account,
          paymentAccount,
          await oldest(panda, customer, settling(paymentAccount.id), route),
        );
      } catch (error_) {
        if (error_ instanceof Error && error_.message === ErrorCodes.PENDING_ROUTE) {
          return externalAccount(paymentAccount, { status: "pending" });
        }
        throw error_;
      }
    }
    try {
      const replacement = await replace(panda, redis, routes, externalAccountId, paymentAccount, own);
      took = true;
      return replacement;
    } catch (error) {
      if (own && error instanceof Error && error.message === ErrorCodes.PENDING_ROUTE) {
        return externalAccount(paymentAccount, { status: "pending" });
      }
      throw error;
    }
  } finally {
    if (
      previous &&
      previous !== paymentAccount.id &&
      (took || (await redis.get(replaced(externalAccountId))) !== previous)
    ) {
      await drop(panda, redis, all, externalAccountId, previous);
    }
  }
}

export async function finishEdit(
  { panda, customer }: Found,
  redis: Redis,
  account: Address,
  paymentAccountId: string,
  activated?: PaymentRoute,
) {
  const original = await redis.get(edits(paymentAccountId));
  if (!original) return true;
  if ((await redis.get(replaced(original))) !== paymentAccountId) {
    await retire(panda, redis, await panda.getPaymentRoutes(customer), original, paymentAccountId);
    return true;
  }
  let replacing = false;
  try {
    const { paymentAccounts, routes, all } = await idle(panda, redis, customer, account, original);
    const replacement = paymentAccounts.find(({ id }) => id === paymentAccountId);
    if (!replacement) {
      await unlink(redis, original, paymentAccountId);
      return true;
    }
    const settles = settling(paymentAccountId);
    const listed = current(all, settles);
    const lagging = (route?: PaymentRoute) => route === undefined || route.status === "pending";
    await usable(
      panda,
      customer,
      account,
      replacement,
      activated &&
        settles(activated) &&
        listed?.status !== "active" &&
        lagging(all.find(({ id }) => id === activated.id))
        ? activated
        : listed,
    );
    replacing = true;
    await replace(panda, redis, routes, original, replacement, false);
    const newer = await redis.get(replaced(original));
    if (newer && newer !== paymentAccountId) {
      await redis.eval(
        HANDOVER,
        3,
        edits(newer),
        replaced(paymentAccountId),
        replaced(original),
        original,
        paymentAccountId,
        newer,
      );
    }
    return true;
  } catch (error) {
    if (error instanceof Error && error.message === ErrorCodes.EXTERNAL_ACCOUNT_NOT_FOUND) {
      await unlink(redis, original, paymentAccountId);
      return true;
    }
    if (
      !(
        error instanceof Error &&
        [ErrorCodes.TRANSFER_IN_USE, ErrorCodes.PENDING_ROUTE, ErrorCodes.NOT_ACTIVE_ROUTE].includes(error.message)
      )
    ) {
      throw error;
    }
    if (error.message === ErrorCodes.TRANSFER_IN_USE && error.cause !== "proposal") {
      await redis.set(deferred(paymentAccountId), "1", "EX", 2_592_000);
    }
    return replacing;
  }
}

export async function listExternalAccounts(
  found: Found,
  redis: Redis,
  account: Address,
  settled = false,
): Promise<ReturnType<typeof externalAccount>[]> {
  const { panda, customer } = found;
  const [paymentAccounts, routes] = await Promise.all([
    panda.getPaymentAccounts(customer),
    panda.getPaymentRoutes(customer),
  ]);
  const ids = new Set(paymentAccounts.map(({ id }) => id));
  const [originals, marks, waits] =
    paymentAccounts.length > 0
      ? await Promise.all([
          redis.mget(paymentAccounts.map(({ id }) => edits(id))), // cspell:ignore mget
          redis.mget(paymentAccounts.map(({ id }) => retired(id))),
          redis.mget(paymentAccounts.map(({ id }) => deferred(id))),
        ])
      : [[], [], []];
  const approved = settled
    ? []
    : paymentAccounts.filter(({ id }, index) => {
        const original = originals[index];
        return (
          original &&
          ids.has(original) &&
          !marks[index] &&
          !waits[index] &&
          current(routes, settling(id))?.status === "active"
        );
      });
  if (approved.length > 0) {
    const changed = await Promise.all(
      approved.map(({ id }) =>
        finishEdit(found, redis, account, id).catch((error: unknown) => {
          captureException(error, { level: "error" });
          return true;
        }),
      ),
    );
    if (changed.includes(true)) return listExternalAccounts(found, redis, account, true);
  }
  return paymentAccounts.flatMap((paymentAccount, index) => {
    const original = originals[index];
    if ((original && ids.has(original)) || marks[index]) return [];
    const route = current(routes, settling(paymentAccount.id)) ?? current(routes, paying(paymentAccount.id));
    return is(picklist(OfframpCurrency), paymentAccount.externalFiatAccount.currency.toUpperCase()) && route
      ? [externalAccount(paymentAccount, route)]
      : [];
  });
}

export async function removeExternalAccount(
  panda: Panda,
  redis: Redis,
  customer: Customer,
  account: Address,
  externalAccountId: string,
) {
  const [{ paymentAccounts, routes, all }, replacement] = await Promise.all([
    idle(panda, redis, customer, account, externalAccountId),
    redis.get(replaced(externalAccountId)),
  ]);
  const pending = paymentAccounts.find(({ id }) => id === replacement)?.id;
  await Promise.all([
    ...routes.map(({ id }) => panda.deletePaymentRoute(id).catch(gone)),
    pending && discard(panda, redis, all, pending),
  ]);
  await panda.deletePaymentAccount(externalAccountId).catch(gone);
  if (replacement) await redis.del(edits(replacement), replaced(externalAccountId));
}

const Name = pipe(string(), minLength(1), maxLength(255));

const AddressInput = object({
  streetLine1: pipe(string(), minLength(1), maxLength(100)),
  streetLine2: optional(pipe(string(), minLength(1), maxLength(100))),
  city: pipe(string(), minLength(1), maxLength(50)),
  state: pipe(string(), minLength(1), maxLength(50)),
  postalCode: pipe(string(), minLength(1), maxLength(15)),
  country: pipe(
    string(),
    length(3, "3-letter iso 3166-1 code"),
    transform((code) => alpha3ToAlpha2(code)),
    string("3-letter iso 3166-1 code"),
  ),
});

const RoutingNumber = pipe(string(), regex(/^\d{9}$/, "9 digits"));

const UsdAccount = {
  provider: literal("panda"),
  currency: literal("USD"),
  rail: optional(picklist(["ach", "wire"]), "ach"),
  accountNumber: pipe(string(), regex(/^\d{4,17}$/, "4-17 digits")),
  routingNumber: RoutingNumber,
  checkingOrSavings: picklist(["checking", "savings"]),
  bankName: optional(Name),
  address: AddressInput,
};

const MxnAccount = {
  provider: literal("panda"),
  currency: literal("MXN"),
  clabe: pipe(string(), regex(/^\d{18}$/, "18 digits")), // cspell:ignore clabe
};

const Business = { accountOwnerType: literal("business"), businessName: Name, ownAccount: optional(boolean(), false) };
const Individual = {
  accountOwnerType: optional(literal("individual"), "individual"),
  firstName: Name,
  lastName: Name,
  ownAccount: optional(boolean(), false),
};

export const ExternalAccountInput = union([
  object({ ...UsdAccount, ...Business }),
  object({ ...UsdAccount, ...Individual }),
  object({ ...MxnAccount, ...Business }),
  object({ ...MxnAccount, ...Individual }),
]);

export const UpdateExternalAccountInput = pipe(
  object({
    provider: literal("panda"),
    currency: literal("USD"),
    address: optional(AddressInput),
    account: optional(
      object({
        checkingOrSavings: optional(picklist(["checking", "savings"])),
        routingNumber: optional(RoutingNumber),
      }),
    ),
  }),
  check(
    ({ address, account }) => !!address || !!account?.checkingOrSavings || !!account?.routingNumber,
    "address or account is required",
  ),
);

export const ErrorCodes = {
  CURRENCY_MISMATCH: "currency mismatch",
  EXTERNAL_ACCOUNT_NOT_FOUND: "external account not found",
  INVALID_ROUTING_NUMBER: "invalid routing number",
  NOT_ACTIVE_ROUTE: "not active route",
  NOT_EDITABLE: "not editable",
  PENDING_ROUTE: "pending route",
  TRANSFER_IN_USE: "transfer in use",
};

function matches(saved: unknown, wanted: unknown): boolean {
  if (typeof wanted !== "object" || wanted === null) return saved === wanted;
  if (typeof saved !== "object" || saved === null) return false;
  return Object.entries(wanted).every(([key, value]) => matches((saved as Record<string, unknown>)[key], value));
}

function bankAccount(input: InferOutput<typeof ExternalAccountInput>) {
  if (input.currency === "MXN") {
    return { currency: "mxn" as const, rail: "mx_spei" as const, clabeNumber: input.clabe };
  }
  return {
    currency: "usd" as const,
    rail: input.rail,
    beneficiaryAddress: beneficiaryAddress(input.address),
    bankName: input.bankName,
    accountNumber: input.accountNumber,
    routingNumber: input.routingNumber,
    bankAccountType: input.checkingOrSavings,
  };
}

function beneficiaryAddress(address: InferOutput<typeof AddressInput>) {
  return {
    addressLine1: address.streetLine1,
    addressLine2: address.streetLine2,
    city: address.city,
    region: address.state,
    postalCode: address.postalCode,
    countryCode: address.country,
  };
}

function offramp(
  panda: Panda,
  customer: Customer,
  account: Address,
  paymentAccountId: string,
  fiatDestination: ReturnType<typeof payout>,
) {
  return panda
    .createPaymentRoute(customer, {
      source: { currency: "usdc", rail: rail() },
      destination: { ...fiatDestination, address: { type: "paymentAccount", id: paymentAccountId } },
      refundAddress: account,
    })
    .catch(declined);
}

function declined(error: unknown): never {
  if (
    error instanceof ServiceError &&
    (error.status === 400 ||
      error.status === 422 ||
      (error.status === 403 &&
        typeof error.cause === "string" &&
        (error.cause.includes("REGION_RESTRICTED") || error.cause.includes("INDUSTRY_RESTRICTED"))))
  ) {
    captureException(error, { level: "error" });
    throw new Error(ErrorCodes.NOT_ACTIVE_ROUTE, { cause: error });
  }
  throw error;
}

async function oldest(
  panda: Panda,
  customer: Customer,
  match: (route: PaymentRoute) => boolean,
  created: PaymentRoute,
) {
  const routes = await panda.getPaymentRoutes(customer);
  return current(routes.some(({ id }) => id === created.id) ? routes : [...routes, created], match) ?? created;
}

function payout({ currency, rail: fiatRail }: { currency: string; rail: string }) {
  return currency === "mxn"
    ? { currency: "mxn" as const, rail: parse(literal("mx_spei"), fiatRail) }
    : { currency: parse(literal("usd"), currency), rail: parse(picklist(["ach", "wire"]), fiatRail) };
}

function externalAccount(
  { id, externalFiatAccount }: PaymentAccount,
  route?: Partial<Pick<PaymentRoute, "depositAddresses" | "source">> & Pick<PaymentRoute, "status">,
) {
  return {
    id,
    currency: parse(picklist(OfframpCurrency), externalFiatAccount.currency.toUpperCase()),
    ownerName: ownerName(externalFiatAccount),
    bankName: externalFiatAccount.bankName,
    addressValid: !route || (route.status === "active" && !!onchain(route)),
    ...(route?.status === "pending" && { inReview: true }),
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

async function save(
  panda: Panda,
  redis: Redis,
  customer: Customer,
  account: Address,
  paymentAccounts: PaymentAccount[],
  details: InferInput<typeof FiatAccount>,
  nickname: string,
) {
  const existing = paymentAccounts.find(({ externalFiatAccount }) => matches(externalFiatAccount, details));
  if (existing) {
    if (await redis.exists(retired(existing.id))) {
      await redis.eval(
        DETACH,
        3,
        edits(existing.id),
        retired(existing.id),
        deferred(existing.id),
        existing.id,
        replaced(""),
      );
    }
    return [existing] as const;
  }
  const paymentAccount = await panda
    .createPaymentAccount(customer, details, nickname.slice(0, 64))
    .catch((error: unknown) => {
      if (error instanceof ServiceError && error.status === 400 && /routing number/i.test(error.message)) {
        throw new Error(ErrorCodes.INVALID_ROUTING_NUMBER, { cause: error });
      }
      throw error;
    });
  return [
    paymentAccount,
    await offramp(panda, customer, account, paymentAccount.id, payout(paymentAccount.externalFiatAccount)),
  ] as const;
}

async function replace(
  panda: Panda,
  redis: Redis,
  routes: PaymentRoute[],
  externalAccountId: string,
  paymentAccount: PaymentAccount,
  created: boolean,
) {
  const refused = await Promise.all(routes.map(({ id }) => panda.deletePaymentRoute(id).then(() => false, refusal)));
  if (refused.includes(true)) {
    if (created) await link(redis, paymentAccount.id, externalAccountId);
    await redis.set(deferred(paymentAccount.id), "1", "EX", 2_592_000);
    throw new Error(ErrorCodes.PENDING_ROUTE);
  }
  await abandon(panda, redis, externalAccountId);
  await unlink(redis, externalAccountId, paymentAccount.id);
  return externalAccount(paymentAccount);
}

async function drop(panda: Panda, redis: Redis, routes: PaymentRoute[], externalAccountId: string, previous: string) {
  await release(redis, externalAccountId, previous);
  await retire(panda, redis, routes, externalAccountId, previous).catch(async (error: unknown) => {
    captureException(error, { level: "error" });
    await redis.set(retired(previous), "1").catch((error_: unknown) => {
      captureException(error_, { level: "error" });
    });
  });
}

async function retire(panda: Panda, redis: Redis, routes: PaymentRoute[], externalAccountId: string, previous: string) {
  if ((await redis.get(edits(previous))) !== externalAccountId) return;
  const refused = await Promise.all(
    routes
      .filter((route) => route.status !== "deleted" && paying(previous)(route))
      .map(({ id }) => panda.deletePaymentRoute(id).then(() => false, refusal)),
  );
  if (refused.includes(true)) {
    await redis.set(retired(previous), "1");
    await release(redis, externalAccountId, previous);
    return;
  }
  await abandon(panda, redis, previous);
  await unlink(redis, externalAccountId, previous);
}

async function abandon(panda: Panda, redis: Redis, paymentAccountId: string) {
  if (await panda.deletePaymentAccount(paymentAccountId).then(() => false, refusal)) {
    await redis.set(retired(paymentAccountId), "1");
  }
}

async function discard(panda: Panda, redis: Redis, routes: PaymentRoute[], paymentAccountId: string) {
  await Promise.all(
    routes
      .filter((route) => route.status !== "deleted" && paying(paymentAccountId)(route))
      .map(({ id }) => panda.deletePaymentRoute(id).catch(gone)),
  );
  await panda.deletePaymentAccount(paymentAccountId).catch(gone);
  await redis.del(edits(paymentAccountId));
}

async function link(redis: Redis, replacementId: string, originalId: string) {
  await redis
    .multi()
    .set(edits(replacementId), originalId, "EX", 2_592_000)
    .set(replaced(originalId), replacementId, "EX", 2_592_000)
    .exec();
}

const RELEASE = 'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) end return 0';

const UNLINK = `
local keys = { KEYS[2] }
local linked = redis.call("get", KEYS[1])
if linked then keys[2] = ARGV[2] .. linked end
redis.call("del", KEYS[1], KEYS[3])
for _, key in ipairs(keys) do
  if redis.call("get", key) == ARGV[1] then redis.call("del", key) end
end`; // cspell:ignore ipairs

const DETACH = `
local linked = redis.call("get", KEYS[1])
redis.call("del", KEYS[1], KEYS[2], KEYS[3])
if linked and redis.call("get", ARGV[2] .. linked) == ARGV[1] then redis.call("del", ARGV[2] .. linked) end`;

const HANDOVER = `
if redis.call("get", KEYS[1]) ~= ARGV[1] or redis.call("get", KEYS[3]) ~= ARGV[3] or redis.call("exists", KEYS[2]) == 1 then
  return 0
end
redis.call("set", KEYS[1], ARGV[2], "EX", 2592000)
redis.call("set", KEYS[2], ARGV[3], "EX", 2592000)
redis.call("del", KEYS[3])
return 1`;

async function unlink(redis: Redis, originalId: string, replacementId: string) {
  await redis.eval(
    UNLINK,
    3,
    edits(replacementId),
    replaced(originalId),
    deferred(replacementId),
    replacementId,
    replaced(""),
  );
}

async function release(redis: Redis, originalId: string, replacementId: string) {
  await redis.eval(RELEASE, 1, replaced(originalId), replacementId);
}

async function idle(panda: Panda, redis: Redis, customer: Customer, account: Address, externalAccountId: string) {
  const [paymentAccounts, routes, recorded, transfers, proposals] = await Promise.all([
    panda.getPaymentAccounts(customer),
    panda.getPaymentRoutes(customer),
    redis.hgetall(payouts(externalAccountId)), // cspell:ignore hgetall
    panda.getTransfers(customer),
    publicClient.readContract({
      address: exaPreviewerAddress,
      abi: exaPreviewerAbi,
      functionName: "pendingProposals",
      args: [account],
    }),
  ]);
  const saved = paymentAccounts.find(({ id }) => id === externalAccountId);
  if (!saved) throw new Error(ErrorCodes.EXTERNAL_ACCOUNT_NOT_FOUND);
  const paid = transfers.filter(
    ({ transfer: { destination } }) =>
      destination.address?.type === "paymentAccount" && destination.address.id === externalAccountId,
  );
  const listed = new Set(paid.map(({ id }) => id));
  if (
    paid.some(({ id, transfer: { status } }) => !ended.has(status) && recorded[id] !== "completed") ||
    Object.entries(recorded).some(([id, state]) => state === "pending" && !listed.has(id))
  ) {
    throw new Error(ErrorCodes.TRANSFER_IN_USE);
  }
  const linked = routes.filter((route) => route.status !== "deleted" && paying(externalAccountId)(route));
  const deposits = linked.flatMap(
    ({ depositAddresses }) => depositAddresses?.filter((deposit) => deposit.type === "onchain") ?? [],
  );
  if (
    proposals.some(
      ({ proposal: { proposalType, data } }) =>
        (proposalType === (ProposalType.Withdraw as number) || proposalType === (ProposalType.Redeem as number)) &&
        deposits.some(({ address }) => isAddressEqual(parse(Address, address), decodeWithdraw(data))),
    )
  ) {
    throw new Error(ErrorCodes.TRANSFER_IN_USE, { cause: "proposal" });
  }
  return { paymentAccounts, saved, routes: linked, all: routes };
}

async function usable(
  panda: Panda,
  customer: Customer,
  account: Address,
  paymentAccount: PaymentAccount,
  route?: PaymentRoute,
) {
  const settled = await (route ??
    panda
      .getPaymentRoutes(customer)
      .then(
        async (all) =>
          current(all, settling(paymentAccount.id)) ??
          oldest(
            panda,
            customer,
            settling(paymentAccount.id),
            await offramp(panda, customer, account, paymentAccount.id, payout(paymentAccount.externalFiatAccount)),
          ),
      ));
  if (settled.status === "pending") throw new Error(ErrorCodes.PENDING_ROUTE);
  if (settled.status !== "active" || !onchain(settled)) throw new Error(ErrorCodes.NOT_ACTIVE_ROUTE);
}

function onchain({ depositAddresses, source }: Partial<Pick<PaymentRoute, "depositAddresses" | "source">>) {
  return depositAddresses?.find(
    (deposit) => deposit.type === "onchain" && deposit.rail === source?.rail && is(Address, deposit.address),
  );
}

function gone(error: unknown) {
  if (!(error instanceof ServiceError) || error.status !== 404) throw error;
}

function refusal(error: unknown) {
  if (!(error instanceof ServiceError) || error.status >= 500 || error.status === 429) throw error;
  if (error.status === 404) return false;
  captureException(error, { level: "error" });
  return true;
}

function settling(paymentAccountId: string) {
  const source = rail();
  return (route: PaymentRoute) =>
    route.source.currency === "usdc" && route.source.rail === source && paying(paymentAccountId)(route);
}

function paying(paymentAccountId: string) {
  return ({ destination: { address } }: PaymentRoute) =>
    address.type === "paymentAccount" && address.id === paymentAccountId;
}

function current(routes: PaymentRoute[], match: (route: PaymentRoute) => boolean) {
  const candidates = routes
    .filter((route) => route.status !== "deleted" && match(route))
    .toSorted((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? "") || a.id.localeCompare(b.id));
  return candidates.find(({ status }) => status === "active") ?? candidates.at(0);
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
    estimatedProcessingTime: (
      { ach: "1-3 business days", wire: "Same or next business day (US banking days)" } as const
    )[deposit.rail],
  };
  return deposit.rail === "ach"
    ? { network: "ACH" as const, displayName: "ACH" as const, ...details }
    : { network: "WIRE" as const, displayName: "WIRE" as const, ...details };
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

type Programs = ReturnType<typeof createPanda>;
type Panda = ReturnType<Programs["program"]>;
type PaymentAccount = Awaited<ReturnType<Panda["getPaymentAccounts"]>>[number];
type PaymentRoute = Awaited<ReturnType<Panda["getPaymentRoutes"]>>[number];
