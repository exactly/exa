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

export const ttl = 2_592_000;

const margin = 3600;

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

export function finalizing(paymentAccountId: string) {
  return `panda:finalizing:${paymentAccountId}`;
}

export const ended = new Set(["cancelled", "expired", "failed", "refunded", "settled"]);

export const currencies = ["USD", "MXN", "BRL"] as const;
export const offrampCurrencies = ["USD", "MXN"] as const;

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
    onramp: { currencies: [...currencies] },
    offramp: { currencies: [...offrampCurrencies] },
    status: "ACTIVE" as const,
    holder: await found.holder().catch((error: unknown): undefined => {
      captureException(error, { level: "error" });
    }),
  };
}

export async function getQuote(
  panda: Panda,
  direction: "offramp" | "onramp",
  currency: (typeof currencies)[number],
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
  currency: (typeof currencies)[number],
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
  if (route.status === "pending") throw new Error("pending route");
  if (route.status !== "active") throw new Error("not active route");
  const details = (route.depositAddresses ?? [])
    .map((deposit) => {
      if (deposit.type !== "fiat") return;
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
      if ((deposit.rail !== "ach" && deposit.rail !== "wire") || !deposit.accountNumber || !deposit.routingNumber) {
        return;
      }
      return {
        ...(deposit.rail === "ach"
          ? { network: "ACH" as const, displayName: "ACH" as const }
          : { network: "WIRE" as const, displayName: "WIRE" as const }),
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
    })
    .filter((detail) => detail !== undefined);
  if (details.length === 0) throw new Error("not active route");
  return details;
}

export async function getOfframpDepositDetails(
  panda: Panda,
  redis: Redis,
  customer: Customer,
  account: Address,
  externalAccountId: string,
  currency: (typeof offrampCurrencies)[number],
) {
  const source = rail();
  const matching = settling(externalAccountId);
  const [routes, mark] = await Promise.all([
    panda.getPaymentRoutes(customer),
    redis.exists(retired(externalAccountId)),
  ]);
  if (mark) throw new Error("external account not found");
  const route = await (current(routes, matching) ??
    (async () => {
      const paymentAccount = await panda
        .getPaymentAccounts(customer)
        .then((paymentAccounts) => paymentAccounts.find(({ id }) => id === externalAccountId));
      if (!paymentAccount) throw new Error("external account not found");
      if (paymentAccount.externalFiatAccount.currency !== fiat[currency].currency) {
        throw new Error("currency mismatch");
      }
      return oldest(
        panda,
        customer,
        matching,
        await offramp(panda, customer, account, paymentAccount.id, payout(paymentAccount.externalFiatAccount)),
      );
    })());
  if (route.destination.currency !== fiat[currency].currency) throw new Error("currency mismatch");
  if (route.status === "pending") throw new Error("pending route");
  if (route.status !== "active") throw new Error("not active route");
  const deposit = onchain(route);
  if (deposit?.type !== "onchain") throw new Error("not active route");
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
  const [paymentAccount, route, detached] = await save(
    panda,
    redis,
    customer,
    account,
    await panda.getPaymentAccounts(customer),
    {
      ...owner,
      ...(input.currency === "MXN"
        ? { currency: "mxn" as const, rail: "mx_spei" as const, clabeNumber: input.clabe }
        : {
            currency: "usd" as const,
            rail: input.rail,
            beneficiaryAddress: beneficiaryAddress(input.address),
            bankName: input.bankName,
            accountNumber: input.accountNumber,
            routingNumber: input.routingNumber,
            bankAccountType: input.checkingOrSavings,
          }),
      thirdParty: !input.ownAccount,
    },
    ownerName(owner),
  );
  if (detached) await detach(redis, paymentAccount.id);
  try {
    await usable(panda, customer, account, paymentAccount, route);
  } catch (error) {
    if (local(error, "pending route")) return externalAccount(paymentAccount, { status: "pending" });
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
  const finishing = await redis.get(replaced(externalAccountId));
  if (
    finishing &&
    (await redis.get(finalizing(finishing))) === externalAccountId &&
    (await panda
      .getPaymentAccounts(customer)
      .then((owned) => owned.some(({ id }) => id === externalAccountId || id === finishing)))
  ) {
    await finishEdit({ panda, customer }, redis, account, finishing);
    if (await redis.exists(finalizing(finishing))) throw new Error("transfer in use");
  }
  if (await redis.exists(retired(externalAccountId))) throw new Error("external account not found");
  const [{ paymentAccounts, saved, routes, all }, previous] = await Promise.all([
    idle(panda, redis, customer, account, externalAccountId),
    redis.get(replaced(externalAccountId)),
  ]);
  if (saved.externalFiatAccount.currency !== "usd") throw new Error("currency mismatch");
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
  if (!edited.success) throw new Error("not editable", { cause: new ValiError(edited.issues) });
  if (matches(saved.externalFiatAccount, edited.output)) {
    await usable(panda, customer, account, saved, current(routes, settling(externalAccountId)));
    if (previous) await drop(panda, redis, all, externalAccountId, previous);
    return externalAccount(saved);
  }
  const [paymentAccount, created, detached] = await save(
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
  const own = route !== listed || paymentAccount.id === pending?.id || detached;
  if (detached) await detach(redis, paymentAccount.id, externalAccountId);
  let took = false;
  try {
    try {
      await usable(panda, customer, account, paymentAccount, route);
    } catch (error) {
      if (!(own && local(error, "pending route", "not active route"))) throw error;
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
        if (local(error_, "pending route")) {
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
      if (own && local(error, "pending route")) {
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
  { panda, customer }: Pick<Found, "customer" | "panda">,
  redis: Redis,
  account: Address,
  paymentAccountId: string,
  activated?: PaymentRoute,
) {
  const [linked, record] = await redis.mget(edits(paymentAccountId), finalizing(paymentAccountId));
  const finishing = linked ? undefined : record;
  const original = linked ?? finishing;
  if (!original) return true;
  if (!finishing && (await redis.get(replaced(original))) !== paymentAccountId) {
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
    await redis.del(deferred(paymentAccountId));
    if (!finishing) {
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
    }
    if (
      !finishing &&
      !(await redis.eval(
        CLAIM,
        3,
        replaced(original),
        edits(paymentAccountId),
        finalizing(paymentAccountId),
        paymentAccountId,
        original,
      ))
    ) {
      return true;
    }
    replacing = true;
    await replace(panda, redis, routes, original, replacement, false, true).catch(async (error: unknown) => {
      if (local(error, "pending route")) await link(redis, paymentAccountId, original, true);
      throw error;
    });
    await settle(redis, original, paymentAccountId);
    return true;
  } catch (error) {
    if (local(error, "external account not found")) {
      await unlink(redis, original, paymentAccountId, !!finishing);
      if (finishing) await settle(redis, original, paymentAccountId);
      return true;
    }
    if (!local(error, "transfer in use", "pending route", "not active route")) throw error;
    if (error.message === "transfer in use") {
      const unlock = typeof error.cause === "number" ? error.cause : undefined;
      await (unlock === undefined
        ? redis.set(deferred(paymentAccountId), "1", "EX", ttl)
        : redis.set(
            deferred(paymentAccountId),
            "proposal",
            "EX",
            Math.max(unlock - Math.floor(Date.now() / 1000), 0) + margin,
          ));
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
  const states =
    paymentAccounts.length > 0
      ? await redis.mget(
          // cspell:ignore mget
          [edits, retired, deferred, finalizing].flatMap((key) => paymentAccounts.map(({ id }) => key(id))),
        )
      : [];
  const [linked, marks, waits, finishing] = [0, 1, 2, 3].map((part) =>
    states.slice(part * paymentAccounts.length, (part + 1) * paymentAccounts.length),
  ) as [(null | string)[], (null | string)[], (null | string)[], (null | string)[]];
  const originals = linked.map((original, index) => original ?? finishing[index]);
  const approved = settled
    ? []
    : paymentAccounts.filter(({ id }, index) => {
        const original = originals[index];
        return (
          !marks[index] &&
          !waits[index] &&
          ((linked[index] === null && finishing[index] !== null) ||
            (original && ids.has(original) && current(routes, settling(id))?.status === "active"))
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
    return is(picklist(offrampCurrencies), paymentAccount.externalFiatAccount.currency.toUpperCase()) && route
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
  if (replacement) await redis.del(edits(replacement), finalizing(replacement), replaced(externalAccountId));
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

function matches(saved: unknown, wanted: unknown): boolean {
  if (typeof wanted !== "object" || wanted === null) return saved === wanted;
  if (typeof saved !== "object" || saved === null) return false;
  return Object.entries(wanted).every(([key, value]) => matches((saved as Record<string, unknown>)[key], value));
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
    !(error instanceof ServiceError) ||
    (error.status !== 400 &&
      error.status !== 422 &&
      !(
        error.status === 403 &&
        typeof error.cause === "string" &&
        (error.cause.includes("REGION_RESTRICTED") || error.cause.includes("INDUSTRY_RESTRICTED"))
      ))
  ) {
    throw error;
  }
  if (error.status !== 403) captureException(error, { level: "error" });
  throw new Error("not active route", { cause: error });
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
    currency: parse(picklist(offrampCurrencies), externalFiatAccount.currency.toUpperCase()),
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
  if (existing) return [existing, undefined, (await redis.exists(retired(existing.id))) === 1] as const;
  const paymentAccount = await panda
    .createPaymentAccount(customer, details, nickname.slice(0, 64))
    .catch((error: unknown) => {
      if (error instanceof ServiceError && error.status === 400 && /routing number/i.test(error.message)) {
        throw new Error("invalid routing number", { cause: error });
      }
      throw error;
    });
  return [
    paymentAccount,
    await offramp(panda, customer, account, paymentAccount.id, payout(paymentAccount.externalFiatAccount)),
    false,
  ] as const;
}

async function replace(
  panda: Panda,
  redis: Redis,
  routes: PaymentRoute[],
  externalAccountId: string,
  paymentAccount: PaymentAccount,
  created: boolean,
  finishing = false,
) {
  const usableRoute = current(routes, settling(externalAccountId)) ?? current(routes, paying(externalAccountId));
  const remove = (targets: PaymentRoute[]) =>
    Promise.all(targets.map(({ id }) => panda.deletePaymentRoute(id).then(() => false, refusal))).then((refused) =>
      refused.includes(true),
    );
  if (
    (await remove(routes.filter((route) => route !== usableRoute))) ||
    (usableRoute && (await remove([usableRoute])))
  ) {
    if (created) await link(redis, paymentAccount.id, externalAccountId);
    await redis.set(deferred(paymentAccount.id), "1", "EX", ttl);
    throw new Error("pending route");
  }
  await abandon(panda, redis, externalAccountId);
  await unlink(redis, externalAccountId, paymentAccount.id, finishing);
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
  await redis.set(retired(paymentAccountId), "1");
  if (await panda.deletePaymentAccount(paymentAccountId).then(() => false, refusal)) return;
  await redis.del(retired(paymentAccountId));
}

async function discard(panda: Panda, redis: Redis, routes: PaymentRoute[], paymentAccountId: string) {
  await Promise.all(
    routes
      .filter((route) => route.status !== "deleted" && paying(paymentAccountId)(route))
      .map(({ id }) => panda.deletePaymentRoute(id).catch(gone)),
  );
  await panda.deletePaymentAccount(paymentAccountId).catch(gone);
  await redis.del(edits(paymentAccountId), finalizing(paymentAccountId));
}

async function link(redis: Redis, replacementId: string, originalId: string, restore = false) {
  const linking = redis.multi().set(edits(replacementId), originalId);
  await (
    restore
      ? linking.set(replaced(originalId), replacementId, "NX").del(finalizing(replacementId))
      : linking.set(replaced(originalId), replacementId)
  ).exec();
}

const RELEASE = 'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) end return 0';

const UNLINK = `
local keys = { KEYS[2] }
local linked = redis.call("get", KEYS[1])
if linked then keys[2] = ARGV[2] .. linked end
redis.call("del", KEYS[1], KEYS[3])
if KEYS[4] then redis.call("del", KEYS[4]) end
for _, key in ipairs(keys) do
  if redis.call("get", key) == ARGV[1] then redis.call("del", key) end
end`; // cspell:ignore ipairs

const DETACH = `
local linked = redis.call("get", KEYS[1])
redis.call("del", KEYS[1], KEYS[2], KEYS[3])
if linked and redis.call("get", ARGV[2] .. linked) == ARGV[1] then redis.call("del", ARGV[2] .. linked) end
if KEYS[4] then
  redis.call("set", KEYS[1], ARGV[3])
  redis.call("set", KEYS[4], ARGV[1])
end`;

const CLAIM = `
if redis.call("get", KEYS[1]) ~= ARGV[1] or redis.call("get", KEYS[2]) ~= ARGV[2] then return 0 end
redis.call("rename", KEYS[2], KEYS[3])
return 1`;

const SETTLE = `
local newer = redis.call("get", KEYS[1])
if newer and newer ~= ARGV[2] and redis.call("exists", KEYS[3]) == 0 and redis.call("get", ARGV[3] .. newer) == ARGV[1] then
  redis.call("set", ARGV[3] .. newer, ARGV[2])
  redis.call("set", KEYS[3], newer)
  redis.call("del", KEYS[1])
end
redis.call("del", KEYS[2])`;

async function detach(redis: Redis, paymentAccountId: string, originalId?: string) {
  const keys = [edits(paymentAccountId), retired(paymentAccountId), deferred(paymentAccountId)];
  await (originalId === undefined
    ? redis.eval(DETACH, 3, ...keys, paymentAccountId, replaced(""))
    : redis.eval(DETACH, 4, ...keys, replaced(originalId), paymentAccountId, replaced(""), originalId));
}

async function unlink(redis: Redis, originalId: string, replacementId: string, finishing = false) {
  const keys = [edits(replacementId), replaced(originalId), deferred(replacementId)];
  await (finishing
    ? redis.eval(UNLINK, 3, ...keys, replacementId, replaced(""))
    : redis.eval(UNLINK, 4, ...keys, finalizing(replacementId), replacementId, replaced("")));
}

async function settle(redis: Redis, originalId: string, replacementId: string) {
  await redis.eval(
    SETTLE,
    3,
    replaced(originalId),
    finalizing(replacementId),
    replaced(replacementId),
    originalId,
    replacementId,
    edits(""),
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
  if (!saved) throw new Error("external account not found");
  const paid = transfers.filter(
    ({ transfer: { destination } }) =>
      destination.address?.type === "paymentAccount" && destination.address.id === externalAccountId,
  );
  const listed = new Set(paid.map(({ id }) => id));
  if (
    paid.some(({ id, transfer: { status } }) => !ended.has(status) && recorded[id] !== "completed") ||
    Object.entries(recorded).some(([id, state]) => state === "pending" && !listed.has(id))
  ) {
    throw new Error("transfer in use");
  }
  const linked = routes.filter((route) => route.status !== "deleted" && paying(externalAccountId)(route));
  const deposits = linked.flatMap(
    ({ depositAddresses }) =>
      depositAddresses?.flatMap((deposit) =>
        deposit.type === "onchain" && is(Address, deposit.address) ? [deposit.address] : [],
      ) ?? [],
  );
  const queued = proposals.filter(
    ({ proposal: { proposalType, data } }) =>
      (proposalType === (ProposalType.Withdraw as number) || proposalType === (ProposalType.Redeem as number)) &&
      deposits.some((address) => isAddressEqual(parse(Address, address), decodeWithdraw(data))),
  );
  if (queued.length > 0) {
    throw new Error("transfer in use", { cause: Math.max(...queued.map(({ unlock }) => Number(unlock))) });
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
  if (settled.status === "pending") throw new Error("pending route");
  if (settled.status !== "active" || !onchain(settled)) throw new Error("not active route");
}

function onchain({ depositAddresses, source }: Partial<Pick<PaymentRoute, "depositAddresses" | "source">>) {
  return depositAddresses?.find(
    (deposit) => deposit.type === "onchain" && deposit.rail === source?.rail && is(Address, deposit.address),
  );
}

function local(error: unknown, ...messages: string[]): error is Error {
  return error instanceof Error && !(error instanceof ServiceError) && messages.includes(error.message);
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
