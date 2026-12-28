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
  ValiError,
  variant,
  type InferInput,
  type InferOutput,
} from "valibot";
import { erc20Abi, isAddressEqual } from "viem";
import { base, baseSepolia } from "viem/chains";

import { chains, exaPreviewerAbi, marketAbi } from "@exactly/common/generated/chain";
import ProposalType, { decodeBorrowAtMaturity, decodeWithdraw } from "@exactly/common/ProposalType";
import { business } from "@exactly/common/tenants";
import { Address, type Hex } from "@exactly/common/validation";

import { settlementRail, type ExternalAccount } from "./bridge";
import { FiatAccount, type Customer } from "../panda";
import publicClient, { clients } from "../publicClient";
import ServiceError from "../ServiceError";

import type createPanda from "../panda";

export const name = "panda" as const;

const ended = new Set(["cancelled", "expired", "failed", "refunded", "settled"]);

export const currencies = ["USD", "MXN"] as const;
export const offrampCurrencies = ["USD", "MXN"] as const;

export async function getCustomer(
  programs: Programs,
  credential: { id: string; pandaId: null | string; salt: string },
) {
  if (parse(Address, credential.salt) === business) {
    const panda = programs;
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
  const panda = programs;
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
      return { buy: rate, sell: rate };
    }
    const { exchangeRate } = await panda.getExchangeRate({
      sourceCurrency: "usdc",
      sourceRail: rail(),
      destinationCurrency: fiatCurrency,
      destinationRail: fiatRail,
    });
    return { buy: exchangeRate, sell: exchangeRate };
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
  customer: Customer,
  account: Address,
  externalAccountId: string,
  currency: (typeof offrampCurrencies)[number],
) {
  const source = rail();
  const matching = settling(externalAccountId);
  const routes = await panda.getPaymentRoutes(customer);
  const route = await (current(routes, matching) ??
    (async () => {
      const paymentAccount = await panda
        .getPaymentAccounts(customer)
        .then((paymentAccounts) => paymentAccounts.find(({ id }) => id === externalAccountId));
      if (!paymentAccount || !current(routes, paying(externalAccountId))) {
        throw new Error("external account not found");
      }
      if (paymentAccount.externalFiatAccount.currency !== fiat[currency].currency) {
        throw new Error("currency mismatch");
      }
      return oldest(
        panda,
        customer,
        matching,
        await offramp(panda, customer, account, paymentAccount.id, recipient(paymentAccount.externalFiatAccount)),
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
  const [paymentAccount, created] = await save(
    panda,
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
  try {
    await usable(panda, customer, account, paymentAccount, created).catch(async (error: unknown) => {
      if (!created || !local(error, "pending route", "not active route")) throw error;
      await usable(
        panda,
        customer,
        account,
        paymentAccount,
        await oldest(panda, customer, settling(paymentAccount.id), created).catch((error_: unknown) => {
          if (created.status === "active") throw error_;
          captureException(error_, { level: "error" });
          return created;
        }),
      );
    });
  } catch (error) {
    if (local(error, "pending route")) return externalAccount(paymentAccount, { status: "pending" });
    if (created && local(error, "not active route")) {
      await panda
        .deletePaymentRoute(created.id)
        .catch(gone)
        .then(() => panda.deletePaymentAccount(paymentAccount.id).catch(gone))
        .catch((error_: unknown) => {
          captureException(error_, { level: "error" });
        });
    }
    throw error;
  }
  return externalAccount(paymentAccount);
}

export async function updateExternalAccount(
  panda: Panda,
  customer: Customer,
  account: Address,
  externalAccountId: string,
  update: InferOutput<typeof UpdateExternalAccountInput>,
) {
  const { paymentAccounts, saved, routes, all } = await idle(panda, customer, account, externalAccountId);
  if (routes.length === 0) throw new Error("external account not found");
  if (saved.externalFiatAccount.currency !== "usd") throw new Error("currency mismatch");
  const edited = safeParse(FiatAccount, {
    ...(present(saved.externalFiatAccount) as typeof saved.externalFiatAccount),
    ...(update.account?.routingNumber && { routingNumber: update.account.routingNumber }),
    ...(update.account?.checkingOrSavings && { bankAccountType: update.account.checkingOrSavings }),
    ...(update.address && { beneficiaryAddress: beneficiaryAddress(update.address) }),
  });
  if (!edited.success) throw new Error("not editable", { cause: new ValiError(edited.issues) });
  if (matches(saved.externalFiatAccount, edited.output)) {
    await usable(panda, customer, account, saved, current(routes, settling(externalAccountId)));
    return externalAccount(saved);
  }
  const [paymentAccount, created] = await save(
    panda,
    customer,
    account,
    paymentAccounts.filter(({ id }) => id !== externalAccountId),
    edited.output,
    saved.nickname,
  );
  const route =
    created ??
    current(all, settling(paymentAccount.id)) ??
    (await oldest(
      panda,
      customer,
      settling(paymentAccount.id),
      await offramp(panda, customer, account, paymentAccount.id, recipient(paymentAccount.externalFiatAccount)),
    ));
  const undo = async (error: unknown): Promise<never> => {
    if (created) {
      await panda
        .deletePaymentRoute(created.id)
        .catch(gone)
        .then(() => panda.deletePaymentAccount(paymentAccount.id).catch(gone))
        .catch((error_: unknown) => {
          captureException(error_, { level: "error" });
        });
    }
    throw error;
  };
  const review = await usable(panda, customer, account, paymentAccount, route)
    .catch(async (error: unknown) => {
      if (!created || !local(error, "pending route", "not active route")) throw error;
      await usable(
        panda,
        customer,
        account,
        paymentAccount,
        await oldest(panda, customer, settling(paymentAccount.id), created),
      );
    })
    .then(
      () => false,
      (error: unknown) => (local(error, "pending route") ? true : undo(error)),
    );
  const refused = await retire(panda, routes, externalAccountId).catch(async (error: unknown) => {
    const left = await panda.getPaymentRoutes(customer);
    return current(left, paying(externalAccountId)) ? undo(error) : lost(error);
  });
  if (refused) return undo(new Error("transfer in use"));
  await panda.deletePaymentAccount(externalAccountId).catch(leftover);
  return review ? externalAccount(paymentAccount, { status: "pending" }) : externalAccount(paymentAccount);
}

export async function listExternalAccounts({ panda, customer }: Pick<Found, "customer" | "panda">) {
  const [paymentAccounts, routes] = await Promise.all([
    panda.getPaymentAccounts(customer),
    panda.getPaymentRoutes(customer),
  ]);
  return paymentAccounts.flatMap((paymentAccount) => {
    const route = current(routes, settling(paymentAccount.id)) ?? current(routes, paying(paymentAccount.id));
    return is(picklist(offrampCurrencies), paymentAccount.externalFiatAccount.currency.toUpperCase()) && route
      ? [externalAccount(paymentAccount, route)]
      : [];
  });
}

export async function removeExternalAccount(
  panda: Panda,
  customer: Customer,
  account: Address,
  externalAccountId: string,
) {
  const { routes } = await idle(panda, customer, account, externalAccountId);
  const refused = await retire(panda, routes, externalAccountId).catch(async (error: unknown) => {
    const left = await panda.getPaymentRoutes(customer);
    if (current(left, paying(externalAccountId))) throw error;
    return lost(error);
  });
  if (refused) throw new Error("transfer in use");
  await panda.deletePaymentAccount(externalAccountId).catch(leftover);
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
    check((code) => alpha3ToAlpha2(code) !== undefined, "3-letter iso 3166-1 code"),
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

export const ExternalAccountInput = variant("currency", [
  variant("accountOwnerType", [object({ ...UsdAccount, ...Business }), object({ ...UsdAccount, ...Individual })]),
  variant("accountOwnerType", [object({ ...MxnAccount, ...Business }), object({ ...MxnAccount, ...Individual })]),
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
  if (wanted === undefined) return saved === undefined || saved === null;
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
    countryCode: parse(string(), alpha3ToAlpha2(address.country)),
  };
}

function offramp(
  panda: Panda,
  customer: Customer,
  account: Address,
  paymentAccountId: string,
  fiatDestination: ReturnType<typeof recipient>,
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

function recipient({ currency, rail: fiatRail }: { currency: string; rail: string }) {
  return currency === "mxn"
    ? { currency: "mxn" as const, rail: parse(literal("mx_spei"), fiatRail) }
    : { currency: parse(literal("usd"), currency), rail: parse(picklist(["ach", "wire"]), fiatRail) };
}

function externalAccount(
  { id, externalFiatAccount }: PaymentAccount,
  route?: Partial<Pick<PaymentRoute, "depositAddresses" | "source">> & Pick<PaymentRoute, "status">,
): InferOutput<typeof ExternalAccount> & { inReview?: true } {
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
  customer: Customer,
  account: Address,
  paymentAccounts: PaymentAccount[],
  details: InferInput<typeof FiatAccount>,
  nickname: string,
) {
  const existing = paymentAccounts.find(({ externalFiatAccount }) => matches(externalFiatAccount, details));
  if (existing) return [existing, undefined] as const;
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
    await offramp(panda, customer, account, paymentAccount.id, recipient(paymentAccount.externalFiatAccount)).catch(
      async (error: unknown) => {
        await panda.deletePaymentAccount(paymentAccount.id).catch((error_: unknown) => {
          captureException(error_, { level: "error" });
        });
        throw error;
      },
    ),
  ] as const;
}

function remove(panda: Panda, routes: PaymentRoute[]) {
  return Promise.all(
    routes.map(({ id }) =>
      panda.deletePaymentRoute(id).then(
        () => false,
        (error: unknown) => {
          if (!(error instanceof ServiceError) || error.status >= 500 || [401, 403, 429].includes(error.status)) {
            throw error;
          }
          if (error.status === 404) return false;
          captureException(error, { level: "error" });
          return true;
        },
      ),
    ),
  ).then((refused) => refused.includes(true));
}

async function retire(panda: Panda, routes: PaymentRoute[], paymentAccountId: string) {
  const candidates = [current(routes, settling(paymentAccountId)), current(routes, paying(paymentAccountId))];
  const kept =
    candidates.find((route) => route && reachable(route)) ??
    candidates.find((route) => route?.status === "active") ??
    candidates.find(Boolean);
  return (
    (await remove(
      panda,
      routes.filter((route) => route !== kept),
    )) ||
    (kept !== undefined && (await remove(panda, [kept])))
  );
}

async function idle(panda: Panda, customer: Customer, account: Address, externalAccountId: string) {
  const deployment = chains.get(publicClient.chain.id);
  if (!deployment) throw new Error("unsupported network");
  const [paymentAccounts, routes, proposals, asset] = await Promise.all([
    panda.getPaymentAccounts(customer),
    panda.getPaymentRoutes(customer),
    publicClient.readContract({
      address: deployment.exaPreviewer,
      abi: exaPreviewerAbi,
      functionName: "pendingProposals",
      args: [account],
    }),
    publicClient.readContract({ address: deployment.marketUSDC, abi: marketAbi, functionName: "asset" }),
  ]);
  const saved = paymentAccounts.find(({ id }) => id === externalAccountId);
  if (!saved) throw new Error("external account not found");
  const linked = routes.filter((route) => route.status !== "deleted" && paying(externalAccountId)(route));
  const deposits = linked.flatMap(
    ({ depositAddresses }) =>
      depositAddresses
        ?.filter((deposit) => deposit.type === "onchain")
        .filter(({ address }) => is(Address, address))
        .map(({ address, rail: network }) => ({ address: parse(Address, address), network })) ?? [],
  );
  const home = rail();
  const views = [
    { network: home, client: publicClient, proposals, asset },
    ...(await Promise.all(
      [...new Set(deposits.map(({ network }) => network))]
        .filter((network) => network !== home)
        .map(async (network) => {
          const found = [...chains].find(([id]) => id !== publicClient.chain.id && settlementRail(id) === network);
          const client = found && clients.get(found[0]);
          if (!found || !client) return;
          const { exaPreviewer, marketUSDC } = found[1];
          const [pending, token] = await Promise.all([
            client.readContract({
              address: exaPreviewer,
              abi: exaPreviewerAbi,
              functionName: "pendingProposals",
              args: [account],
            }),
            client.readContract({ address: marketUSDC, abi: marketAbi, functionName: "asset" }),
          ]);
          return { network, client, proposals: pending, asset: token };
        }),
    ).then((reads) => reads.filter((view) => view !== undefined))),
  ];
  const queued = views.some(({ proposals: pending }) =>
    pending.some(({ proposal: { proposalType, data } }) => {
      let to: Hex | undefined;
      try {
        if (proposalType === (ProposalType.BorrowAtMaturity as number)) to = decodeBorrowAtMaturity(data).receiver;
        else if (
          proposalType === (ProposalType.Withdraw as number) ||
          proposalType === (ProposalType.Redeem as number)
        ) {
          to = decodeWithdraw(data);
        }
      } catch {
        return false;
      }
      return to !== undefined && deposits.some(({ address }) => isAddressEqual(address, to));
    }),
  );
  if (queued) throw new Error("transfer in use");
  const balances = await Promise.all(
    deposits.map(async ({ address, network }) => {
      const view = views.find((candidate) => candidate.network === network);
      if (!view) return { address, network, balance: 0n };
      return {
        address,
        network,
        balance: await view.client.readContract({
          address: view.asset,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [address],
        }),
      };
    }),
  ).then((held) =>
    held
      .filter(({ balance }) => balance > 0n)
      .map(({ address, network, balance }) => ({ address, network, balance: String(balance) })),
  );
  if (balances.length > 0) {
    captureException(new Error("deposit balance"), {
      level: "warning",
      fingerprint: ["{{ default }}", "deposit balance"],
      contexts: { deposits: { externalAccountId, balances } },
    });
    throw new Error("transfer in use");
  }
  if (
    await panda
      .getTransfers(customer)
      .then((transfers) =>
        transfers.some(
          ({ transfer: { destination, status } }) =>
            destination.address?.type === "paymentAccount" &&
            destination.address.id === externalAccountId &&
            !ended.has(status),
        ),
      )
  ) {
    throw new Error("transfer in use");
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
            await offramp(panda, customer, account, paymentAccount.id, recipient(paymentAccount.externalFiatAccount)),
          ),
      ));
  if (settled.status === "pending") throw new Error("pending route");
  if (settled.status !== "active" || !onchain(settled)) throw new Error("not active route");
}

function present(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, field]) => (field === null ? [] : [[key, present(field)]])),
  );
}

function onchain({ depositAddresses, source }: Partial<Pick<PaymentRoute, "depositAddresses" | "source">>) {
  return depositAddresses?.find((deposit) => deposit.type === "onchain" && deposit.rail === source?.rail);
}

function local(error: unknown, ...messages: string[]): error is Error {
  return error instanceof Error && !(error instanceof ServiceError) && messages.includes(error.message);
}

function gone(error: unknown) {
  if (!(error instanceof ServiceError) || error.status !== 404) throw error;
}

function lost(error: unknown) {
  captureException(error, { level: "error" });
  return false;
}

function leftover(error: unknown) {
  if (!(error instanceof ServiceError) || error.status !== 404) captureException(error, { level: "error" });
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
  return (
    candidates.find((route) => reachable(route)) ??
    candidates.find(({ status }) => status === "active") ??
    candidates.at(0)
  );
}

function reachable({ status, depositAddresses, source }: PaymentRoute) {
  return status === "active" && (depositAddresses?.some((deposit) => deposit.rail === source.rail) ?? false);
}

function rail() {
  return publicClient.chain.id === base.id || publicClient.chain.id === baseSepolia.id ? "base" : "optimism";
}

const fiat = {
  USD: { currency: "usd", rail: "ach" },
  MXN: { currency: "mxn", rail: "mx_spei" },
} as const;

const networks = {
  base: { network: "BASE", displayName: "Base" },
  optimism: { network: "OPTIMISM", displayName: "Optimism" },
} as const;

type Programs = ReturnType<typeof createPanda>;
type Panda = Programs;
type PaymentAccount = Awaited<ReturnType<Panda["getPaymentAccounts"]>>[number];
type PaymentRoute = Awaited<ReturnType<Panda["getPaymentRoutes"]>>[number];
