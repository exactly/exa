import { captureException, setContext, withScope } from "@sentry/core";
import { and, eq } from "drizzle-orm";
import { alpha2ToAlpha3 } from "i18n-iso-countries";
import crypto from "node:crypto";
import {
  array,
  boolean,
  check,
  email,
  flatten,
  length,
  literal,
  maxLength,
  minLength,
  nullish,
  number,
  object,
  optional,
  parse,
  picklist,
  pipe,
  record,
  regex,
  safeParse,
  string,
  transform,
  trim,
  union,
  unknown,
  url as urlValidator,
  ValiError,
  variant,
  type BaseIssue,
  type BaseSchema,
  type InferInput,
  type InferOutput,
} from "valibot";
import { withRetry } from "viem";
import { base, baseSepolia, optimism, optimismSepolia } from "viem/chains";

import domain from "@exactly/common/domain";
import chain from "@exactly/common/generated/chain";
import { Address } from "@exactly/common/validation";

import { credentials } from "../../database/schema";
import exceptionType from "../exceptionType";
import { latinAddress, latinName, normalizePostalCode } from "../identity";
import { BusinessApplicationError } from "../panda";
import {
  BridgeAccount,
  BUSINESS_TEMPLATE,
  idClassToBridge,
  identificationClasses,
  isMissingOrNull,
  issuerIdClassToBridge,
  throwInvalid,
} from "../persona";
import ServiceError from "../ServiceError";

import type * as schema from "../../database/schema";
import type createPersona from "../persona";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

export const name = "bridge" as const;

export const evmNetworks = ["BASE"] as const;
export const networks = [...evmNetworks, "SOLANA", "STELLAR", "TRON"] as const;

export default function bridge(key: string, url: string) {
  return {
    agreementLink,
    createCustomer,
    createExternalAccount,
    createLiquidationAddress,
    createOfframpTransfer,
    createTransfer,
    createVirtualAccount,
    deactivateVirtualAccounts,
    getCryptoDepositDetails,
    getCryptoOfframpDepositDetails,
    getCustomer,
    getDepositDetails,
    getDepositEvents,
    getExternalAccount,
    getKYCLink,
    getLiquidationAddresses,
    getOfframpDepositDetails,
    getProvider,
    getQuote,
    getStaticTemplates,
    getTemplateTransfers,
    getTransfers,
    getVirtualAccounts,
    listExternalAccounts,
    onboarding,
    removeExternalAccount,
    updateCustomer,
    updateExternalAccount,
  };

  async function agreementLink(redirectUri?: string) {
    const response = await request(
      AgreementLinkResponse,
      `/customers/tos_links`,
      {},
      undefined,
      "POST",
      10_000,
      crypto.randomUUID(),
    );
    const link = new URL(response.url);
    if (redirectUri) link.searchParams.set("redirect_uri", redirectUri);
    return String(link);
  }
  // eslint-disable-next-line unicorn/consistent-function-scoping
  function containsRequirement(node: unknown, targets: Set<string>): boolean {
    if (typeof node === "string") return targets.has(node);
    if (safeParse(object({ object_type: literal("associated_person") }), node).success) return false;
    const allOf = safeParse(object({ all_of: array(unknown()) }), node);
    if (allOf.success) return allOf.output.all_of.some((child) => containsRequirement(child, targets));
    const anyOf = safeParse(object({ any_of: array(unknown()) }), node);
    if (anyOf.success) return anyOf.output.any_of.some((child) => containsRequirement(child, targets));
    return false;
  }
  async function createCustomer(customer: InferInput<typeof CreateCustomer>, idempotencyKey: string) {
    return await withRetry(() => request(NewCustomer, "/customers", {}, customer, "POST", 15_000, idempotencyKey), {
      retryCount: 2,
      shouldRetry: ({ error }) => {
        const retryable =
          (error instanceof Error && error.name === "TimeoutError") ||
          (error instanceof ServiceError && error.status >= 500);
        if (retryable) captureException(error, { level: "warning" });
        return retryable;
      },
    }).catch((error: unknown) => {
      if (error instanceof ServiceError && typeof error.cause === "string") {
        if (error.cause.includes("A customer with this email already exists")) {
          throw new Error("email already exists", { cause: error });
        }
        if (error.cause.includes("invalid_parameters") && error.cause.includes("residential_address")) {
          withScope((scope) => {
            scope.addEventProcessor(exceptionType("invalid address"));
            captureException(error, {
              level: "warning",
              fingerprint: ["{{ default }}", "invalid address"],
            });
          });
          throw new Error("invalid address", { cause: error });
        }
      }
      throw error;
    });
  }
  async function claimCustomer(error: unknown, address: string, credentialId: string) {
    if (!(error instanceof Error) || error.message !== "email already exists") throw error;
    const { data } = await request(
      object({ data: array(ListedCustomer) }),
      `/customers?${String(new URLSearchParams({ email: address }))}`,
    );
    const customer = data.find((candidate) => candidate.client_reference_id === credentialId);
    if (!customer) throw error;
    return customer;
  }
  async function createExternalAccount(
    customer: InferOutput<typeof CustomerResponse>,
    externalAccount: InferInput<typeof ExternalAccountInput>,
  ) {
    const approved = customer.endorsements.some(
      (endorsement) =>
        endorsement.status === "approved" && fiat(endorsement.name, "offramp").includes(externalAccount.currency),
    );
    if (!approved) throw new Error("not approved");
    return await request(
      BridgeExternalAccount,
      `/customers/${customer.id}/external_accounts`,
      {},
      ((): InferInput<typeof BridgeCreateExternalAccount> => {
        switch (externalAccount.currency) {
          case "USD":
            return {
              account_type: "us",
              currency: "usd",
              account_owner_name: externalAccount.accountOwnerName,
              bank_name: externalAccount.bankName,
              account: {
                account_number: externalAccount.accountNumber,
                routing_number: externalAccount.routingNumber,
                checking_or_savings: externalAccount.checkingOrSavings,
              },
              address: {
                city: externalAccount.address.city,
                country: externalAccount.address.country,
                street_line_1: externalAccount.address.streetLine1,
                street_line_2: externalAccount.address.streetLine2,
                state: externalAccount.address.state,
                postal_code: externalAccount.address.postalCode,
              },
            };
          case "EUR":
            return externalAccount.accountOwnerType === "individual"
              ? {
                  account_type: "iban",
                  address: externalAccount.address
                    ? {
                        city: externalAccount.address.city,
                        country: externalAccount.address.country,
                        street_line_1: externalAccount.address.streetLine1,
                        street_line_2: externalAccount.address.streetLine2,
                        state: externalAccount.address.state,
                        postal_code: externalAccount.address.postalCode,
                      }
                    : undefined,
                  currency: "eur",
                  account_owner_name: externalAccount.accountOwnerName,
                  account_owner_type: "individual",
                  first_name: externalAccount.firstName,
                  last_name: externalAccount.lastName,
                  bank_name: externalAccount.bankName,
                  iban: {
                    account_number: externalAccount.accountNumber,
                    bic: externalAccount.bic,
                    country: externalAccount.country,
                  },
                }
              : {
                  account_type: "iban",
                  address: externalAccount.address
                    ? {
                        city: externalAccount.address.city,
                        country: externalAccount.address.country,
                        street_line_1: externalAccount.address.streetLine1,
                        street_line_2: externalAccount.address.streetLine2,
                        state: externalAccount.address.state,
                        postal_code: externalAccount.address.postalCode,
                      }
                    : undefined,
                  currency: "eur",
                  account_owner_name: externalAccount.accountOwnerName,
                  account_owner_type: "business",
                  business_name: externalAccount.businessName,
                  bank_name: externalAccount.bankName,
                  iban: {
                    account_number: externalAccount.accountNumber,
                    bic: externalAccount.bic,
                    country: externalAccount.country,
                  },
                };
          case "MXN":
            return {
              account_type: "clabe",
              address: externalAccount.address
                ? {
                    city: externalAccount.address.city,
                    country: externalAccount.address.country,
                    street_line_1: externalAccount.address.streetLine1,
                    street_line_2: externalAccount.address.streetLine2,
                    state: externalAccount.address.state,
                    postal_code: externalAccount.address.postalCode,
                  }
                : undefined,
              currency: "mxn",
              account_owner_name: externalAccount.accountOwnerName,
              bank_name: externalAccount.bankName,
              clabe: { account_number: externalAccount.clabe },
            };
          case "BRL":
            return "pixKey" in externalAccount.account
              ? {
                  account_type: "pix",
                  address: externalAccount.address
                    ? {
                        city: externalAccount.address.city,
                        country: externalAccount.address.country,
                        street_line_1: externalAccount.address.streetLine1,
                        street_line_2: externalAccount.address.streetLine2,
                        state: externalAccount.address.state,
                        postal_code: externalAccount.address.postalCode,
                      }
                    : undefined,
                  currency: "brl",
                  account_owner_name: externalAccount.accountOwnerName,
                  bank_name: externalAccount.bankName,
                  pix_key: {
                    pix_key: externalAccount.account.pixKey,
                    document_number: externalAccount.account.documentNumber,
                  },
                }
              : {
                  account_type: "pix",
                  address: externalAccount.address
                    ? {
                        city: externalAccount.address.city,
                        country: externalAccount.address.country,
                        street_line_1: externalAccount.address.streetLine1,
                        street_line_2: externalAccount.address.streetLine2,
                        state: externalAccount.address.state,
                        postal_code: externalAccount.address.postalCode,
                      }
                    : undefined,
                  currency: "brl",
                  account_owner_name: externalAccount.accountOwnerName,
                  bank_name: externalAccount.bankName,
                  br_code: {
                    br_code: externalAccount.account.brCode,
                    document_number: externalAccount.account.documentNumber,
                  },
                };
          case "GBP":
            if (!("accountOwnerType" in externalAccount)) {
              return {
                account_type: "gb",
                address: externalAccount.address
                  ? {
                      city: externalAccount.address.city,
                      country: externalAccount.address.country,
                      street_line_1: externalAccount.address.streetLine1,
                      street_line_2: externalAccount.address.streetLine2,
                      state: externalAccount.address.state,
                      postal_code: externalAccount.address.postalCode,
                    }
                  : undefined,
                currency: "gbp",
                account_owner_name: externalAccount.accountOwnerName,
                bank_name: externalAccount.bankName,
                account: { account_number: externalAccount.accountNumber, sort_code: externalAccount.sortCode },
              };
            }
            return externalAccount.accountOwnerType === "individual"
              ? {
                  account_type: "gb",
                  address: externalAccount.address
                    ? {
                        city: externalAccount.address.city,
                        country: externalAccount.address.country,
                        street_line_1: externalAccount.address.streetLine1,
                        street_line_2: externalAccount.address.streetLine2,
                        state: externalAccount.address.state,
                        postal_code: externalAccount.address.postalCode,
                      }
                    : undefined,
                  currency: "gbp",
                  account_owner_name: externalAccount.accountOwnerName,
                  account_owner_type: "individual",
                  first_name: externalAccount.firstName,
                  last_name: externalAccount.lastName,
                  bank_name: externalAccount.bankName,
                  account: { account_number: externalAccount.accountNumber, sort_code: externalAccount.sortCode },
                }
              : {
                  account_type: "gb",
                  address: externalAccount.address
                    ? {
                        city: externalAccount.address.city,
                        country: externalAccount.address.country,
                        street_line_1: externalAccount.address.streetLine1,
                        street_line_2: externalAccount.address.streetLine2,
                        state: externalAccount.address.state,
                        postal_code: externalAccount.address.postalCode,
                      }
                    : undefined,
                  currency: "gbp",
                  account_owner_name: externalAccount.accountOwnerName,
                  account_owner_type: "business",
                  business_name: externalAccount.businessName,
                  bank_name: externalAccount.bankName,
                  account: { account_number: externalAccount.accountNumber, sort_code: externalAccount.sortCode },
                };
        }
      })(),
      "POST",
      10_000,
      crypto.randomUUID(),
    )
      .catch((error: unknown) => {
        if (error instanceof ServiceError && typeof error.cause === "string") {
          if (error.cause.includes("duplicate_external_account")) {
            throw new Error("external account already exists", { cause: error });
          }
          if (error.cause.includes("invalid_parameters")) {
            if (error.cause.includes("bank_name")) throw new Error("invalid bank name", { cause: error });
            if (error.cause.includes("address.postal_code")) throw new Error("postal code required", { cause: error });
          }
        }
        throw error;
      })
      .then(
        ({ beneficiary_address_valid, bank_name, currency, id, account_owner_name }) =>
          ({
            addressValid: beneficiary_address_valid ?? undefined,
            bankName: bank_name ?? undefined,
            currency: parse(picklist(fiatCurrencies), fiatByBridgeCurrency[currency]),
            id,
            ownerName: account_owner_name,
          }) satisfies InferOutput<typeof ExternalAccount>,
      );
  }
  async function createLiquidationAddress(customerId: string, data: InferInput<typeof CreateLiquidationAddress>) {
    return await request(
      LiquidationAddress,
      `/customers/${customerId}/liquidation_addresses`,
      {},
      data,
      "POST",
      10_000,
      crypto.randomUUID(),
    );
  }
  async function createOfframpTransfer(
    customerId: string,
    account: string,
    externalAccountId: string,
    currency: (typeof fiatCurrencies)[number],
    rail?: "ach" | "wire",
    reference?: string,
  ) {
    const supportedChain = supportedChains[chain.id];
    if (!supportedChain) {
      captureException(new Error("bridge not supported chain id"), { contexts: { chain }, level: "error" });
      throw new Error("not supported chain id");
    }
    const paymentRail = rail ?? paymentRailByBridgeCurrency[currencyToBridge[currency]];
    if (!paymentRail) throw new Error("unavailable currency");
    return await createTransfer(
      {
        on_behalf_of: customerId,
        client_reference_id: account,
        source: { currency: "usdc", payment_rail: supportedChain },
        destination: {
          currency: currencyToBridge[currency],
          payment_rail: paymentRail,
          external_account_id: externalAccountId,
          ach_reference: paymentRail === "ach" ? reference : undefined,
          wire_message: paymentRail === "wire" ? reference : undefined,
          sepa_reference: paymentRail === "sepa" ? reference : undefined,
          spei_reference: paymentRail === "spei" ? reference : undefined,
          reference: paymentRail === "pix" || paymentRail === "faster_payments" ? reference : undefined,
        },
        features: { flexible_amount: true, static_template: true, allow_any_from_address: true },
      },
      crypto.randomUUID(),
    );
  }
  async function checkDepositRail(
    {
      id,
      source_deposit_instructions: { payment_rail, currency },
    }: { id: string; source_deposit_instructions: { currency: string; payment_rail: string } },
    rail: string,
  ) {
    if (payment_rail === rail && currency === "usdc") return;
    await request(unknown(), `/transfers/${id}`, {}, undefined, "DELETE", 10_000).catch((error: unknown) => {
      captureException(error, { level: "warning" });
    });
    throw new Error("deposit rail mismatch");
  }
  async function createTransfer(data: InferInput<typeof CreateTransfer>, idempotencyKey: string) {
    return await request(Transfer, "/transfers", {}, data, "POST", 15_000, idempotencyKey);
  }
  async function createVirtualAccount(customerId: string, data: InferInput<typeof CreateVirtualAccount>) {
    return await request(
      VirtualAccount,
      `/customers/${customerId}/virtual_accounts`,
      {},
      data,
      "POST",
      10_000,
      crypto.randomUUID(),
    );
  }
  async function deactivateVirtualAccounts(customerId: string) {
    const virtualAccounts = await getVirtualAccounts(customerId);
    return await Promise.all(
      virtualAccounts.map(async (virtualAccount) =>
        virtualAccount.status === "activated"
          ? request(
              VirtualAccount,
              `/customers/${customerId}/virtual_accounts/${virtualAccount.id}/deactivate`,
              {},
              undefined,
              "POST",
              10_000,
              crypto.randomUUID(),
            )
          : virtualAccount,
      ),
    );
  }
  // eslint-disable-next-line unicorn/consistent-function-scoping
  async function encodeFile(file: File) {
    return file
      .arrayBuffer()
      .then((buffer) => Buffer.from(buffer).toString("base64"))
      .then((base64) => `data:${file.type || "image/jpeg"};base64,${base64}`);
  }
  async function fetchAndEncodeFile(source: string, fileName: string) {
    const response = await fetch(source);
    if (!response.ok) throw new ServiceError("Bridge", response.status, await response.text());
    const file = await response.blob();
    return encodeFile(new File([file], fileName));
  }
  function futureRequirement(bridgeUser: InferOutput<typeof CustomerResponse>, redirectUri: string | undefined) {
    const next = bridgeUser.endorsements
      .flatMap((endorsement) => endorsement.future_requirements ?? [])
      .flatMap((requirement) => {
        if (requirement.pending.length > 0) return [];
        if (!requirement.effective_date) return [];
        if (new Date(requirement.effective_date).getTime() - Date.now() > 30 * 24 * 60 * 60 * 1000) return [];
        return [requirement.effective_date];
      })
      .toSorted((a, b) => new Date(a).getTime() - new Date(b).getTime())[0];
    if (!next) return;
    return getKYCLink(bridgeUser.id, redirectUri)
      .then((link) => ({ url: link, date: next }))
      .catch((error: unknown): undefined => {
        captureException(error, { level: "error" });
      });
  }
  async function getCryptoDepositDetails(
    currency: "USDC" | "USDT",
    network: (typeof networks)[number],
    account: string,
    customer: InferOutput<typeof CustomerResponse>,
  ) {
    const supportedChainId = supportedChains[chain.id];
    if (!supportedChainId) {
      captureException(new Error("bridge not supported chain id"), { contexts: { chain }, level: "error" });
      throw new Error("not supported chain id");
    }
    if (customer.status !== "active") throw new Error("not active customer");

    const paymentRail = networkToCryptoPaymentRail[network];
    if (network === nativeNetwork[supportedChainId].network || !currencyByPaymentRail[paymentRail].includes(currency)) {
      throw new Error("not supported");
    }

    const [virtualAccounts, addresses] = await Promise.allSettled([
      getVirtualAccounts(customer.id),
      getLiquidationAddresses(customer.id),
    ]);
    if (virtualAccounts.status === "rejected") throw virtualAccounts.reason;
    if (blocked(virtualAccounts.value)) {
      captureException(new Error("bridge deposit blocked"), {
        level: "warning",
        contexts: { bridge: { customerId: customer.id, currency, network } },
      });
      throw new Error("not available");
    }
    if (addresses.status === "rejected") throw addresses.reason;

    let liquidationAddress = addresses.value.find(
      ({ chain: bridgeChain, currency: bridgeCurrency, destination_payment_rail }) =>
        bridgeChain === paymentRail &&
        currencyToBridge[currency] === bridgeCurrency &&
        destination_payment_rail === supportedChainId,
    );

    liquidationAddress ??= await createLiquidationAddress(
      customer.id,
      parse(CreateLiquidationAddress, {
        destination_address: account,
        destination_currency: "usdc",
        destination_payment_rail: supportedChainId,
        currency: currencyToBridge[currency],
        chain: paymentRail,
      }),
    );

    return getDepositDetailsFromLiquidationAddress(
      liquidationAddress,
      account,
      paymentRail === "evm" ? parse(picklist(evmNetworks), network) : undefined,
    );
  }
  async function getCryptoOfframpDepositDetails(
    currency: "USDC" | "USDT",
    network: (typeof networks)[number],
    toAddress: string,
    account: Address,
    customer: InferOutput<typeof CustomerResponse>,
    memo?: string,
    source?: (typeof SourceNetwork)[number],
  ) {
    if (customer.status !== "active") throw new Error("not active customer");
    const supportedChain = sourceRail(source);

    const paymentRail = parse(picklist(["solana", "stellar", "tron", "base"]), networkToOfframpRail[network]);
    if (network === nativeNetwork[supportedChain].network || !currencyByPaymentRail[paymentRail].includes(currency)) {
      throw new Error("not supported");
    }

    const transfer = await createTransfer(
      {
        on_behalf_of: customer.id,
        client_reference_id: account,
        source: { currency: "usdc", payment_rail: supportedChain },
        destination: {
          currency: currencyToBridge[currency],
          payment_rail: paymentRail,
          to_address: toAddress,
          blockchain_memo: memo,
        },
        features: { flexible_amount: true, allow_any_from_address: true },
      },
      crypto.randomUUID(),
    ).catch((error: unknown) => {
      if (
        error instanceof ServiceError &&
        typeof error.cause === "string" &&
        error.cause.includes("invalid_parameters") &&
        error.cause.includes("to_address")
      ) {
        throw new Error("invalid deposit address", { cause: error });
      }
      throw error;
    });
    await checkDepositRail(transfer, supportedChain);

    return [
      {
        network: nativeNetwork[supportedChain].network,
        displayName: nativeNetwork[supportedChain].displayName,
        address: parse(Address, transfer.source_deposit_instructions.to_address),
        fee: "0.0",
        estimatedProcessingTime: "300",
      },
    ];
  }
  async function getCustomer(customerId: string) {
    return await request(CustomerResponse, `/customers/${customerId}`, {}, undefined, "GET", 10_000).catch(
      (error: unknown) => {
        if (
          error instanceof ServiceError &&
          error.status === 404 &&
          typeof error.cause === "string" &&
          error.cause.includes("not_found")
        ) {
          return;
        }
        throw error;
      },
    );
  }
  async function getDepositDetails(
    currency: (typeof fiatCurrencies)[number],
    account: string,
    customer: InferOutput<typeof CustomerResponse>,
  ) {
    const supportedChainId = supportedChains[chain.id];
    if (!supportedChainId) {
      captureException(new Error("bridge not supported chain id"), { contexts: { chain }, level: "error" });
      throw new Error("not supported chain id");
    }
    if (customer.status !== "active") throw new Error("not active customer");

    const available = customer.endorsements.some(
      (endorsement) => endorsement.status === "approved" && fiat(endorsement.name, "onramp").includes(currency),
    );
    if (!available) throw new Error("unavailable currency");
    const virtualAccounts = await getVirtualAccounts(customer.id);
    let virtualAccount = virtualAccounts.find(
      ({ destination, source_deposit_instructions, status }) =>
        source_deposit_instructions.currency === currencyToBridge[currency] &&
        destination.payment_rail === supportedChainId &&
        status === "activated",
    );
    if (!virtualAccount && blocked(virtualAccounts)) {
      captureException(new Error("bridge deposit blocked"), {
        level: "warning",
        contexts: { bridge: { customerId: customer.id, currency } },
      });
      throw new Error("not available");
    }

    virtualAccount ??= await createVirtualAccount(customer.id, {
      source: { currency: currencyToBridge[currency] },
      developer_fee_percentage: "0.0",
      destination: { currency: "usdc", payment_rail: supportedChainId, address: account },
      travel_rule_data: {
        beneficiary: {
          is_self: true,
          wallet_type: "self_custodied", // cspell:ignore custodied
          wallet_attested_ownership_at: new Date().toISOString(),
        },
      },
    });

    return getDepositDetailsFromVirtualAccount(virtualAccount, account);
  }
  // eslint-disable-next-line unicorn/consistent-function-scoping
  function getDepositDetailsFromLiquidationAddress(
    liquidationAddress: InferOutput<typeof LiquidationAddress>,
    account: string,
    evmNetwork?: (typeof evmNetworks)[number],
  ) {
    if (liquidationAddress.destination_address.toLowerCase() !== account.toLowerCase()) {
      throw new Error("invalid destination account");
    }

    switch (liquidationAddress.chain) {
      case "evm":
        if (!evmNetwork) throw new Error("not available evm network");
        return [
          {
            network: evmNetwork,
            displayName: evmNetwork,
            address: parse(Address, liquidationAddress.address),
            fee: "0.0",
            estimatedProcessingTime: "300",
          },
        ];
      case "tron":
        return [
          {
            network: "TRON" as const,
            displayName: "TRON" as const,
            address: liquidationAddress.address,
            fee: "0.0",
            estimatedProcessingTime: "300",
          },
        ];
      case "solana":
        return [
          {
            network: "SOLANA" as const,
            displayName: "SOLANA" as const,
            address: liquidationAddress.address,
            fee: "0.0",
            estimatedProcessingTime: "300",
          },
        ];
      case "stellar":
        if (!liquidationAddress.blockchain_memo) throw new Error("missing stellar memo");
        return [
          {
            network: "STELLAR" as const,
            displayName: "STELLAR" as const,
            address: liquidationAddress.address,
            fee: "0.0",
            estimatedProcessingTime: "300",
            memo: liquidationAddress.blockchain_memo,
          },
        ];
    }
    throw new Error("not supported");
  }
  // eslint-disable-next-line unicorn/consistent-function-scoping
  function getDepositDetailsFromVirtualAccount(virtualAccount: InferOutput<typeof VirtualAccount>, account: string) {
    if (virtualAccount.destination.address.toLowerCase() !== account.toLowerCase()) {
      throw new Error("invalid destination account");
    }
    switch (virtualAccount.source_deposit_instructions.currency) {
      case "usd":
        return [
          {
            network: "ACH" as const,
            displayName: "ACH" as const,
            beneficiaryName: virtualAccount.source_deposit_instructions.bank_beneficiary_name,
            routingNumber: virtualAccount.source_deposit_instructions.bank_routing_number,
            accountNumber: virtualAccount.source_deposit_instructions.bank_account_number,
            bankAddress: virtualAccount.source_deposit_instructions.bank_address,
            beneficiaryAddress: virtualAccount.source_deposit_instructions.bank_beneficiary_address,
            bankName: virtualAccount.source_deposit_instructions.bank_name,
            fee: "0.0",
            estimatedProcessingTime: "1-3 business days",
          },
          {
            network: "WIRE" as const,
            displayName: "WIRE" as const,
            beneficiaryName: virtualAccount.source_deposit_instructions.bank_beneficiary_name,
            routingNumber: virtualAccount.source_deposit_instructions.bank_routing_number,
            accountNumber: virtualAccount.source_deposit_instructions.bank_account_number,
            bankAddress: virtualAccount.source_deposit_instructions.bank_address,
            beneficiaryAddress: virtualAccount.source_deposit_instructions.bank_beneficiary_address,
            bankName: virtualAccount.source_deposit_instructions.bank_name,
            fee: "0.0",
            estimatedProcessingTime: "Same or next business day (US banking days)",
          },
        ];
      case "eur":
        return [
          {
            network: "SEPA" as const,
            displayName: "SEPA" as const,
            beneficiaryName: virtualAccount.source_deposit_instructions.account_holder_name,
            iban: virtualAccount.source_deposit_instructions.iban,
            fee: "0.0",
            estimatedProcessingTime: "1-2 business days",
          },
        ];
      case "mxn":
        return [
          {
            network: "SPEI" as const,
            displayName: "SPEI" as const,
            beneficiaryName: virtualAccount.source_deposit_instructions.account_holder_name,
            clabe: virtualAccount.source_deposit_instructions.clabe,
            fee: "0.0",
            estimatedProcessingTime: "300",
          },
        ];
      case "brl":
        return [
          {
            network: "PIX-BR" as const,
            displayName: "PIX BR" as const,
            beneficiaryName: virtualAccount.source_deposit_instructions.account_holder_name,
            brCode: virtualAccount.source_deposit_instructions.br_code,
            fee: "0.0",
            estimatedProcessingTime: "300",
          },
        ];
      case "gbp":
        return [
          {
            network: "FASTER_PAYMENTS" as const,
            displayName: "Faster Payments" as const,
            accountNumber: virtualAccount.source_deposit_instructions.account_number,
            sortCode: virtualAccount.source_deposit_instructions.sort_code,
            accountHolderName: virtualAccount.source_deposit_instructions.account_holder_name,
            bankName: virtualAccount.source_deposit_instructions.bank_name,
            bankAddress: virtualAccount.source_deposit_instructions.bank_address,
            fee: "0.0",
            estimatedProcessingTime: "300",
          },
        ];
    }
  }
  async function getDepositEvents(depositId: string) {
    return await request(VirtualAccountEvents, `/virtual_accounts/history?deposit_id=${encodeURIComponent(depositId)}`);
  }
  async function getExternalAccount(customerId: string, externalAccountId: string) {
    return await request(
      BridgeExternalAccount,
      `/customers/${customerId}/external_accounts/${externalAccountId}`,
      {},
      undefined,
      "GET",
      10_000,
    ).catch((error: unknown) => {
      if (error instanceof ServiceError && typeof error.cause === "string" && error.cause.includes("not_found")) {
        return;
      }
      throw error;
    });
  }
  async function getKYCLink(
    customerId: string,
    redirectUri?: string,
    endorsement?: (typeof endorsementTypes)[number],
    dedicated?: boolean,
  ) {
    const query = new URLSearchParams();
    if (endorsement) query.set("endorsement", endorsement);
    if (dedicated) query.set("dedicated", "true");
    if (redirectUri) query.set("redirect_uri", redirectUri);
    const result = await request(
      object({ url: pipe(string(), urlValidator()) }),
      `/customers/${customerId}/kyc_link${String(query) ? `?${String(query)}` : ""}`,
      {},
      undefined,
      "GET",
      10_000,
    );
    return result.url;
  }
  async function getLiquidationAddresses(customerId: string) {
    const path = `/customers/${customerId}/liquidation_addresses` as const;
    const first = await request(LiquidationAddresses, `${path}?limit=20`, {}, undefined, "GET", 10_000);
    const all = [...first.data];
    if (first.data.length < first.count)
      captureException(new Error("bridge liquidation addresses pagination"), {
        level: "warning",
        contexts: { bridge: { customerId, count: first.count } },
      });
    while (all.length < first.count) {
      const last = all.at(-1);
      if (!last) break;
      const page = await request(
        LiquidationAddresses,
        `${path}?limit=20&starting_after=${last.id}`,
        {},
        undefined,
        "GET",
        10_000,
      );
      if (page.data.length === 0) {
        captureException(new Error("bridge liquidation addresses empty page"), {
          level: "warning",
          contexts: { bridge: { customerId, count: first.count, fetched: all.length } },
        });
        break;
      }
      all.push(...page.data);
    }
    return all;
  }
  async function getOfframpDepositDetails(
    externalAccountId: string,
    account: string,
    customer: InferOutput<typeof CustomerResponse>,
    currency: (typeof supportedCurrencies)[number],
    source?: (typeof SourceNetwork)[number],
  ) {
    if (customer.status !== "active") throw new Error("not active customer");
    const supportedChain = sourceRail(source);

    const externalAccount = await getExternalAccount(customer.id, externalAccountId);
    if (!externalAccount?.active) throw new Error("external account not found");
    if (externalAccount.currency !== currencyToBridge[currency]) {
      throw new Error("external account currency mismatch");
    }
    const paymentRail = paymentRailByBridgeCurrency[externalAccount.currency];
    if (!paymentRail) throw new Error("external account not supported");
    const staticTemplates = await getStaticTemplates(customer.id);
    const templates = staticTemplates.filter(
      ({ destination, source: { currency: sourceCurrency }, state }) =>
        destination.external_account_id === externalAccountId && sourceCurrency === "usdc" && state !== "canceled",
    );
    const template =
      templates[0] ??
      staticTemplates.find(
        ({ destination, source: { currency: sourceCurrency } }) =>
          destination.external_account_id === externalAccountId && sourceCurrency === "usdc",
      );
    if (!template) throw new Error("transfer not found");
    const canceled = staticTemplates.filter(
      ({ destination, state }) => destination.external_account_id === externalAccountId && state === "canceled",
    ).length;
    const transfer =
      templates.find(({ source: { payment_rail } }) => payment_rail === supportedChain) ??
      (await createTransfer(
        {
          on_behalf_of: customer.id,
          client_reference_id: account,
          source: { currency: "usdc", payment_rail: supportedChain },
          destination: {
            currency: template.destination.currency,
            payment_rail: template.destination.payment_rail,
            external_account_id: externalAccountId,
            ach_reference: template.destination.ach_reference ?? undefined,
            wire_message: template.destination.wire_message ?? undefined,
            sepa_reference: template.destination.sepa_reference ?? undefined,
            spei_reference: template.destination.spei_reference ?? undefined,
            reference: template.destination.reference ?? undefined,
          },
          features: { flexible_amount: true, static_template: true, allow_any_from_address: true },
        },
        `${externalAccountId}-${supportedChain}-${canceled}`,
      ).catch(async (error: unknown) => {
        const relisted = await getStaticTemplates(customer.id).catch(() => {
          throw error;
        });
        const existing = relisted.find(
          ({ destination, source: { currency: sourceCurrency, payment_rail }, state }) =>
            destination.external_account_id === externalAccountId &&
            sourceCurrency === "usdc" &&
            payment_rail === supportedChain &&
            state !== "canceled",
        );
        if (!existing) throw error;
        captureException(error, { level: "warning" });
        return existing;
      }));
    await checkDepositRail(transfer, supportedChain);

    return [
      {
        network: nativeNetwork[supportedChain].network,
        displayName: nativeNetwork[supportedChain].displayName,
        address: parse(Address, transfer.source_deposit_instructions.to_address),
        fee: "0.0",
        estimatedProcessingTime: "300",
        rail:
          transfer.destination.payment_rail === "ach" || transfer.destination.payment_rail === "wire"
            ? transfer.destination.payment_rail
            : undefined,
        reference:
          transfer.destination.ach_reference ??
          transfer.destination.wire_message ??
          transfer.destination.sepa_reference ??
          transfer.destination.spei_reference ??
          transfer.destination.reference ??
          undefined,
      },
    ];
  }
  async function getProvider(
    params: {
      accountType: "business" | "consumer";
      countryCode?: string;
      credentialId: string;
      customerId?: null | string;
      redirectURL?: string;
    },
    persona: ReturnType<typeof createPersona>,
  ) {
    const supportedChain = supportedChains[chain.id];
    if (!supportedChain) {
      captureException(new Error("bridge not supported chain id"), { contexts: { chain }, level: "error" });
      return { onramp: { currencies: [] }, offramp: { currencies: [] }, status: "NOT_AVAILABLE" as const };
    }

    const currencies = {
      onramp: [
        ...evmNetworks.map((network) => ({ currency: "USDC" as const, network })),
        { currency: "USDC" as const, network: "SOLANA" as const },
        { currency: "USDC" as const, network: "STELLAR" as const },
        { currency: "USDT" as const, network: "TRON" as const },
      ].filter(({ network }) => network !== nativeNetwork[supportedChain].network),
      offramp: [
        { currency: "USDC" as const, network: "BASE" as const },
        { currency: "USDC" as const, network: "SOLANA" as const },
        { currency: "USDC" as const, network: "STELLAR" as const },
        { currency: "USDT" as const, network: "TRON" as const },
      ].filter(({ network }) => network !== nativeNetwork[supportedChain].network),
    };

    const bridgeUser = params.customerId ? await getCustomer(params.customerId) : undefined;
    if (params.customerId && !bridgeUser) {
      captureException(new Error("bridge customer not found"), {
        contexts: { bridge: { bridgeId: params.customerId } },
        level: "warning",
      });
    }
    if (bridgeUser) {
      switch (bridgeUser.status) {
        case "deposits_restricted":
        case "offboarded":
          captureException(new Error("bridge user not available"), { contexts: { bridgeUser }, level: "warning" });
          return {
            status: params.accountType === "business" ? ("NOT_AVAILABLE" as const) : ("CONTACT_SUPPORT" as const),
            onramp: { currencies: [] },
            offramp: { currencies: [] },
          };
        case "paused":
        case "rejected":
        case "under_review":
        case "awaiting_questionnaire":
        case "awaiting_ubo":
        case "incomplete":
        case "not_started":
          captureException(new Error("bridge user onboarding"), { contexts: { bridgeUser }, level: "warning" });
          return {
            status: "ONBOARDING" as const,
            onramp: {
              currencies: [...currencies.onramp, ...currencyByEndorsement.base.currencies],
            },
            offramp: {
              currencies: [...currencies.offramp, ...currencyByEndorsement.base.currencies],
            },
            kycLink: await maybeKYCLink(
              bridgeUser,
              (() => {
                if (!params.redirectURL) return;
                const redirect = new URL(params.redirectURL);
                redirect.searchParams.set("provider", "bridge");
                return String(redirect);
              })(),
              params.accountType,
            ),
          };
        case "active":
          if (
            bridgeUser.endorsements.length > 0 &&
            bridgeUser.endorsements.every((endorsement) => endorsement.status === "incomplete")
          ) {
            return {
              status: "ONBOARDING" as const,
              onramp: { currencies: [...currencies.onramp, ...currencyByEndorsement.base.currencies] },
              offramp: { currencies: [...currencies.offramp, ...currencyByEndorsement.base.currencies] },
              kycLink: await maybeKYCLink(
                bridgeUser,
                (() => {
                  if (!params.redirectURL) return;
                  const redirect = new URL(params.redirectURL);
                  redirect.searchParams.set("provider", "bridge");
                  return String(redirect);
                })(),
                params.accountType,
              ),
            };
          }
          break;
      }

      const approved = bridgeUser.endorsements.flatMap((endorsement) => {
        if (endorsement.status !== "approved") {
          // TODO handle pending tasks
          captureException(new Error("endorsement not approved"), {
            contexts: { bridge: { bridgeId: params.customerId, endorsement } },
            level: "warning",
          });
          return [];
        }

        if (endorsement.additional_requirements?.length) {
          // TODO handle additional requirements
          captureException(new Error("additional requirements"), {
            contexts: { bridge: { bridgeId: params.customerId, endorsement } },
            level: "warning",
          });
        }

        if (endorsement.requirements.missing) {
          captureException(new Error("requirements missing"), {
            contexts: { bridge: { bridgeId: params.customerId, endorsement } },
            level: "warning",
          });
        }

        return [endorsement.name];
      });
      const redirectURL = (() => {
        if (!params.redirectURL) return;
        const redirect = new URL(params.redirectURL);
        redirect.searchParams.set("provider", "bridge");
        return String(redirect);
      })();
      const onramp = [...new Set(approved.flatMap((endorsement) => fiat(endorsement, "onramp")))];
      const offramp = [...new Set(approved.flatMap((endorsement) => fiat(endorsement, "offramp")))];
      const fixable =
        params.accountType === "business"
          ? []
          : bridgeUser.endorsements.filter(
              ({ status, requirements }) =>
                status === "incomplete" &&
                !unfixable(bridgeUser) &&
                !requirements.issues.includes("endorsement_not_available_in_customers_region") &&
                requirements.issues.some((issue) => hasIssue(issue)),
            );
      const reviewing =
        params.accountType === "business" || unfixable(bridgeUser)
          ? []
          : bridgeUser.endorsements.filter(
              ({ status, requirements, additional_requirements }) =>
                status === "incomplete" &&
                !additional_requirements?.length &&
                !requirements.missing &&
                requirements.issues.length === 0 &&
                requirements.pending.length > 0,
            );
      const kycCurrencies = {
        onramp: [...new Set(fixable.flatMap((endorsement) => fiat(endorsement.name, "onramp")))].filter(
          (currency) => !onramp.includes(currency),
        ),
        offramp: [...new Set(fixable.flatMap((endorsement) => fiat(endorsement.name, "offramp")))].filter(
          (currency) => !offramp.includes(currency),
        ),
      };
      const [requirement, fix] = await Promise.all([
        futureRequirement(bridgeUser, redirectURL),
        kycCurrencies.onramp.length > 0 || kycCurrencies.offramp.length > 0
          ? getKYCLink(bridgeUser.id, redirectURL, undefined, true)
              .then((kycLink) => ({ kycLink, kycCurrencies }))
              .catch((error: unknown): undefined => {
                captureException(error, { level: "error" });
              })
          : undefined,
      ]);
      const reviewCurrencies = {
        onramp: [
          ...new Set(
            [...reviewing, ...(fix ? [] : fixable)].flatMap((endorsement) => fiat(endorsement.name, "onramp")),
          ),
        ].filter((currency) => !onramp.includes(currency) && !fix?.kycCurrencies.onramp.includes(currency)),
        offramp: [
          ...new Set(
            [...reviewing, ...(fix ? [] : fixable)].flatMap((endorsement) => fiat(endorsement.name, "offramp")),
          ),
        ].filter((currency) => !offramp.includes(currency) && !fix?.kycCurrencies.offramp.includes(currency)),
      };

      return {
        status: "ACTIVE" as const,
        onramp: { currencies: [...currencies.onramp, ...onramp] },
        offramp: { currencies: [...currencies.offramp, ...offramp] },
        futureRequirement: requirement,
        ...fix,
        ...((reviewCurrencies.onramp.length > 0 || reviewCurrencies.offramp.length > 0) && { reviewCurrencies }),
      };
    }

    if (params.accountType === "business") {
      return {
        status: "NOT_STARTED" as const,
        tosLink: await agreementLink(
          (() => {
            if (!params.redirectURL) return;
            const redirect = new URL(params.redirectURL);
            redirect.searchParams.set("provider", "bridge");
            return String(redirect);
          })(),
        ),
        onramp: {
          currencies: [
            ...currencies.onramp,
            ...businessEndorsements.flatMap((endorsement) => currencyByEndorsement[endorsement].currencies),
          ],
        },
        offramp: {
          currencies: [
            ...currencies.offramp,
            ...businessEndorsements.flatMap((endorsement) => currencyByEndorsement[endorsement].currencies),
          ],
        },
      };
    }

    const {
      data: [account],
    } = await persona.getUnknownAccount(params.credentialId);
    if (!account) throw new Error("no persona account");
    if (account.attributes["country-code"] && denylist.has(account.attributes["country-code"])) {
      return { onramp: { currencies: [] }, offramp: { currencies: [] }, status: "NOT_AVAILABLE" as const };
    }
    if (account.attributes.fields?.bridge_enable?.value !== true) {
      if (params.customerId) {
        return { status: "CONTACT_SUPPORT" as const, onramp: { currencies: [] }, offramp: { currencies: [] } };
      }
      return {
        status: "ONBOARDING" as const,
        onramp: { currencies: [...currencies.onramp, ...currencyByEndorsement.base.currencies] },
        offramp: { currencies: [...currencies.offramp, ...currencyByEndorsement.base.currencies] },
      };
    }

    const result = safeParse(BridgeAccount, account);
    if (!result.success && !result.issues.every((issue) => isMissingOrNull(issue))) {
      throwInvalid(result.issues);
    }
    const countryCode = account.attributes["country-code"];
    if (countryCode && !alpha2ToAlpha3(countryCode)) throw new Error("no country alpha3");
    if (countryCode === "US" && !account.attributes["social-security-number"]) {
      throw new Error("no social security number");
    }

    const endorsements = [
      "base" as const,
      "sepa" as const,
      ...(countryCode === "MX" ? ["spei" as const] : []),
      ...(countryCode === "BR" ? ["pix_offramp" as const, "pix_onramp" as const] : []),
      ...(countryCode === "GB" ? ["faster_payments" as const] : []),
    ];

    return {
      status: "NOT_STARTED" as const,
      tosLink: await agreementLink(
        (() => {
          if (!params.redirectURL) return;
          const redirect = new URL(params.redirectURL);
          redirect.searchParams.set("provider", "bridge");
          return String(redirect);
        })(),
      ),
      onramp: {
        currencies: [...currencies.onramp, ...endorsements.flatMap((endorsement) => fiat(endorsement, "onramp"))],
      },
      offramp: {
        currencies: [...currencies.offramp, ...endorsements.flatMap((endorsement) => fiat(endorsement, "offramp"))],
      },
    };
  }
  async function getQuote(from: "USD", to: (typeof quoteCurrencies)[number]) {
    if (["USDC", "USD"].includes(to)) return { buyRate: "1.0", sellRate: "1.0" };
    const quote = await request(
      Quote,
      `/exchange_rates?from=${currencyToBridge[from]}&to=${currencyToBridge[to]}`,
      {},
      undefined,
      "GET",
      10_000,
    ).catch((error: unknown) => {
      captureException(error, { level: "error" });
    });
    if (!quote) return;
    return { buyRate: quote.buy_rate, sellRate: quote.sell_rate };
  }
  async function getStaticTemplates(customerId: string) {
    const path = `/customers/${customerId}/transfers/static_templates` as const;
    const all: InferOutput<typeof StaticTemplates>["data"] = [];
    for (;;) {
      const last = all.at(-1)?.id;
      const page = await request(
        StaticTemplates,
        last ? `${path}?limit=100&starting_after=${last}` : `${path}?limit=100`,
        {},
        undefined,
        "GET",
        10_000,
      );
      if (page.data.some(({ id }) => all.some((template) => template.id === id))) {
        captureException(new Error("bridge static templates repeated page"), {
          level: "warning",
          contexts: { bridge: { customerId, fetched: all.length } },
        });
        return all;
      }
      all.push(...page.data);
      if (page.data.length < 100) return all;
    }
  }
  async function getTemplateTransfers(templateId: string) {
    const all: InferOutput<typeof Transfers>["data"] = [];
    for (;;) {
      const last = all.at(-1)?.id;
      const page = await request(
        Transfers,
        `/transfers?template_id=${templateId}&limit=100${last ? `&starting_after=${last}` : ""}`,
        {},
        undefined,
        "GET",
        10_000,
      );
      if (page.data.some(({ id }) => all.some((transfer) => transfer.id === id))) {
        throw new Error("bridge template transfers repeated page");
      }
      all.push(...page.data);
      if (page.data.length < 100) return all;
    }
  }
  async function getTransfers(customerId: string) {
    return await request(Transfers, `/customers/${customerId}/transfers`, {}, undefined, "GET");
  }
  async function getVirtualAccounts(customerId: string) {
    const path = `/customers/${customerId}/virtual_accounts` as const;
    const first = await request(VirtualAccounts, `${path}?limit=20`, {}, undefined, "GET", 10_000);
    const all = [...first.data];
    if (first.data.length < first.count)
      captureException(new Error("bridge virtual accounts pagination"), {
        level: "warning",
        contexts: { bridge: { customerId, count: first.count } },
      });
    while (all.length < first.count) {
      const last = all.at(-1);
      if (!last) break;
      const page = await request(
        VirtualAccounts,
        `${path}?limit=20&starting_after=${last.id}`,
        {},
        undefined,
        "GET",
        10_000,
      );
      if (page.data.length === 0) {
        captureException(new Error("bridge virtual accounts empty page"), {
          level: "warning",
          contexts: { bridge: { customerId, count: first.count, fetched: all.length } },
        });
        break;
      }
      all.push(...page.data);
    }
    return all;
  }
  // eslint-disable-next-line unicorn/consistent-function-scoping
  function unfixable(bridgeUser: InferOutput<typeof CustomerResponse>) {
    return (
      bridgeUser.status === "offboarded" ||
      bridgeUser.endorsements.some((endorsement) =>
        endorsement.requirements.issues.includes("blocklist_check_failed"),
      ) ||
      (bridgeUser.endorsements.length > 0 &&
        bridgeUser.endorsements.every((endorsement) =>
          endorsement.requirements.issues.includes("endorsement_not_available_in_customers_region"),
        ))
    );
  }
  // eslint-disable-next-line unicorn/consistent-function-scoping
  function hasIssue(node: unknown): boolean {
    if (typeof node === "string") return issues.has(node);
    const list = safeParse(array(unknown()), node);
    if (list.success) return list.output.some((child) => hasIssue(child));
    const fields = safeParse(record(string(), unknown()), node);
    if (fields.success) return Object.values(fields.output).some((child) => hasIssue(child));
    return false;
  }
  async function listExternalAccounts(customerId: string) {
    const path = `/customers/${customerId}/external_accounts` as const;
    const [first, templates] = await Promise.all([
      request(ExternalAccounts, `${path}?limit=20`, {}, undefined, "GET", 10_000),
      getStaticTemplates(customerId),
    ]);
    const accounts = [...first.data];
    if (first.data.length < first.count)
      captureException(new Error("bridge external accounts pagination"), {
        level: "warning",
        contexts: { bridge: { customerId, count: first.count } },
      });
    while (accounts.length < first.count) {
      const last = accounts.at(-1);
      if (!last) break;
      const page = await request(
        ExternalAccounts,
        `${path}?limit=20&starting_after=${last.id}`,
        {},
        undefined,
        "GET",
        10_000,
      );
      if (page.data.length === 0) {
        captureException(new Error("bridge external accounts empty page"), {
          level: "warning",
          contexts: { bridge: { customerId, count: first.count, fetched: accounts.length } },
        });
        break;
      }
      accounts.push(...page.data);
    }
    return accounts.flatMap((account) => {
      const currency = fiatByBridgeCurrency[account.currency];
      if (!currency) return [];
      if (!account.active) return [];
      if (
        !templates.some(
          ({ destination, source }) =>
            destination.external_account_id === account.id &&
            (bridgeChains as readonly string[]).includes(source.payment_rail) &&
            source.currency === "usdc",
        )
      ) {
        return [];
      }
      return [
        {
          addressValid: account.beneficiary_address_valid ?? undefined,
          bankName: account.bank_name ?? undefined,
          currency,
          id: account.id,
          ownerName: account.account_owner_name,
        } satisfies InferOutput<typeof ExternalAccount>,
      ];
    });
  }
  function maybeKYCLink(
    bridgeUser: InferOutput<typeof CustomerResponse>,
    redirectUri: string | undefined,
    accountType: "business" | "consumer",
  ) {
    if (unfixable(bridgeUser)) return;

    if (
      bridgeUser.endorsements.some(
        (endorsement) =>
          containsRequirement(
            endorsement.requirements.missing,
            new Set(
              (() => {
                switch (accountType) {
                  case "business":
                    return [
                      "address_of_incorporation",
                      "address_of_operation",
                      "associated_persons",
                      "business_description",
                      "business_formation_document",
                      "business_ownership_documents",
                      "business_type",
                      "business_website",
                      "control_person_ownership_attestation",
                      "proof_of_address",
                      "proof_of_nature_of_business_document",
                      "source_of_funds_questionnaire",
                      "tax_identification_number",
                    ];
                  case "consumer":
                    return [
                      "gov_id_address_to_residential_address_match",
                      "proof_of_address_document",
                      "selfie_document_in_persona",
                      "selfie_verification",
                      "sof_individual_primary_purpose",
                      "source_of_funds_questionnaire",
                      "tax_identification_number",
                    ];
                }
              })(),
            ),
          ) || endorsement.requirements.issues.some((issue) => hasIssue(issue)),
      )
    ) {
      return getKYCLink(bridgeUser.id, redirectUri).catch((error: unknown): undefined => {
        captureException(error, { level: "error" });
      });
    }
  }
  async function onboarding(
    params: {
      acceptedTermsId: string;
      accountType: "business" | "consumer";
      credentialId: string;
      customerId: null | string;
    },
    database: NodePgDatabase<typeof schema>,
    persona: ReturnType<typeof createPersona>,
    screen: () => Promise<void>,
  ) {
    if (params.customerId) {
      const stored = await getCustomer(params.customerId).then(Boolean, (error: unknown) => {
        captureException(error, {
          contexts: { bridge: { credentialId: params.credentialId, bridgeId: params.customerId } },
          level: "warning",
        });
        return true;
      });
      if (stored) return;
    }

    if (!supportedChains[chain.id]) {
      captureException(new Error("bridge not supported chain id"), { contexts: { chain }, level: "error" });
      throw new Error("not supported chain id");
    }

    let customer: { id: string };
    switch (params.accountType) {
      case "business": {
        const inquiry = await persona.getInquiry(params.credentialId, BUSINESS_TEMPLATE);
        if (!inquiry) throw new BusinessApplicationError("business inquiry not started", "not started");
        if (inquiry.attributes["reference-id"] !== params.credentialId)
          throw new BusinessApplicationError("business inquiry does not match credential", "bad request");
        switch (inquiry.attributes.status) {
          case "created":
          case "expired":
          case "pending":
            throw new BusinessApplicationError("business inquiry is not started", "not started");
          case "failed":
          case "declined":
            throw new BusinessApplicationError("business inquiry failed", "bad kyb");
          case "completed":
          case "needs_review":
            throw new BusinessApplicationError("business inquiry is not complete", "processing");
          case "approved":
            break;
        }
        const profile = parse(
          object({
            "business-name": pipe(string(), trim(), minLength(1)),
            "primary-contact-email": pipe(string(), trim(), email()),
          }),
          inquiry.attributes.fields,
        );
        customer = await createCustomer(
          {
            business_legal_name: profile["business-name"],
            client_reference_id: params.credentialId,
            email: profile["primary-contact-email"],
            endorsements: [...businessEndorsements],
            signed_agreement_id: params.acceptedTermsId,
            type: "business",
          },
          crypto.randomUUID(),
        ).catch((error: unknown) => claimCustomer(error, profile["primary-contact-email"], params.credentialId));
        break;
      }
      case "consumer": {
        const personaAccount = await persona.getAccount(params.credentialId, "bridge").catch(async (error: unknown) => {
          if (error instanceof ValiError && error.issues.every((issue: BaseIssue<unknown>) => isMissingOrNull(issue))) {
            const {
              data: [account],
            } = await persona.getUnknownAccount(params.credentialId);
            const countryCode = account?.attributes["country-code"];
            if (countryCode && denylist.has(countryCode)) throw new Error("denylisted country");
            if (account?.attributes.fields?.bridge_enable?.value !== true) {
              throw new Error("not enabled", { cause: "missing fields" });
            }
            throw new Error("missing fields");
          }
          throw error;
        });
        if (!personaAccount) throw new Error("no persona account");

        const countryCode = personaAccount.attributes["country-code"];
        if (denylist.has(countryCode)) {
          captureException(new Error("bridge denylisted country"), {
            contexts: { bridge: { credentialId: params.credentialId, countryCode } },
            level: "warning",
          });
          throw new Error("denylisted country");
        }

        if (personaAccount.attributes.fields.bridge_enable?.value !== true) {
          captureException(new Error("bridge not enabled"), {
            contexts: { bridge: { credentialId: params.credentialId } },
            level: "warning",
          });
          throw new Error("not enabled");
        }

        const validDocument = persona.getDocumentForBridge(personaAccount.attributes.fields.documents.value);
        if (!validDocument) throw new Error("no document");
        await screen();

        const endorsements: (typeof endorsementTypes)[number][] = ["base", "sepa"];
        if (countryCode === "MX") endorsements.push("spei");
        if (countryCode === "BR") endorsements.push("pix_offramp", "pix_onramp");
        if (countryCode === "GB") endorsements.push("faster_payments");

        const identityDocument = await persona.getDocument(validDocument.id_document_id.value);
        const frontDocumentURL = identityDocument.attributes["front-photo"]?.url;
        if (!frontDocumentURL) throw new Error("no document file");
        const backDocumentURL = identityDocument.attributes["back-photo"]?.url;
        const [frontFileEncoded, backFileEncoded] = await Promise.all([
          fetchAndEncodeFile(
            frontDocumentURL,
            identityDocument.attributes["front-photo"]?.filename ?? "front-photo.jpg",
          ),
          backDocumentURL
            ? fetchAndEncodeFile(
                backDocumentURL,
                identityDocument.attributes["back-photo"]?.filename ?? "back-photo.jpg",
              )
            : undefined,
        ]);
        const idClass = safeParse(picklist(identificationClasses), validDocument.id_class.value);
        const bridgeIdType =
          idClass.success &&
          (issuerIdClassToBridge[validDocument.id_issuing_country.value]?.[idClass.output] ??
            idClassToBridge[idClass.output]);
        if (!bridgeIdType) throw new Error("not found identification class");
        const country = alpha2ToAlpha3(countryCode);
        if (!country) throw new Error("no country alpha3");
        const identifyingInformation: (InferInput<typeof IdentityDocument> | InferInput<typeof TIN>)[] = [
          {
            type: bridgeIdType,
            issuing_country: validDocument.id_issuing_country.value,
            number: validDocument.id_number.value,
            image_front: frontFileEncoded,
            image_back: backFileEncoded,
          },
        ];
        if (countryCode === "US") {
          const ssn = personaAccount.attributes["social-security-number"];
          if (!ssn) throw new Error("no social security number");
          identifyingInformation.push({
            type: "ssn",
            number: ssn,
            issuing_country: "USA",
          });
        }
        const address = {
          street1: personaAccount.attributes["address-street-1"],
          street2: personaAccount.attributes["address-street-2"] ?? undefined,
          postalCode: normalizePostalCode(personaAccount.attributes["address-postal-code"]),
          city: personaAccount.attributes["address-city"],
        };
        const subdivision = countryCode === "US" ? personaAccount.attributes["address-subdivision"] : undefined;
        const romanizedName = latinName(
          {
            first: personaAccount.attributes.fields.name.value.first.value,
            last: personaAccount.attributes.fields.name.value.last.value,
          },
          validDocument.id_issuing_country.value,
          { first: identityDocument.attributes["name-first"], last: identityDocument.attributes["name-last"] },
        );
        const romanizedAddress = latinAddress(address, countryCode);
        const idempotencyKey = crypto.randomUUID();
        customer = await createCustomer(
          {
            type: "individual",
            client_reference_id: params.credentialId,
            first_name: personaAccount.attributes.fields.name.value.first.value,
            last_name: personaAccount.attributes.fields.name.value.last.value,
            transliterated_first_name: romanizedName?.first,
            transliterated_last_name: romanizedName?.last,
            email: personaAccount.attributes["email-address"],
            phone: personaAccount.attributes.fields.phone_number.value,
            residential_address: {
              street_line_1: address.street1,
              street_line_2: address.street2,
              postal_code: address.postalCode,
              subdivision,
              country,
              city: address.city,
            },
            transliterated_residential_address: romanizedAddress && {
              street_line_1: romanizedAddress.street1,
              street_line_2: romanizedAddress.street2,
              postal_code: romanizedAddress.postalCode,
              subdivision,
              country,
              city: romanizedAddress.city,
            },
            birth_date: personaAccount.attributes.fields.birthdate.value,
            signed_agreement_id: params.acceptedTermsId,
            endorsements,
            nationality: country,
            identifying_information: identifyingInformation,
          },
          idempotencyKey,
        ).catch((error: unknown) =>
          claimCustomer(error, personaAccount.attributes["email-address"], params.credentialId),
        );
        break;
      }
    }
    const updated = await database
      .update(credentials)
      .set({ bridgeId: customer.id })
      .where(
        and(
          eq(credentials.id, params.credentialId),
          params.customerId ? eq(credentials.bridgeId, params.customerId) : undefined,
        ),
      )
      .returning({ id: credentials.id });
    if (params.customerId && updated.length > 0) {
      captureException(new Error("bridge customer replaced"), {
        contexts: { bridge: { credentialId: params.credentialId, stale: params.customerId, bridgeId: customer.id } },
        level: "warning",
      });
    }
  }
  async function removeExternalAccount(customer: InferOutput<typeof CustomerResponse>, externalAccountId: string) {
    const [externalAccount, templates] = await Promise.all([
      getExternalAccount(customer.id, externalAccountId),
      getStaticTemplates(customer.id),
    ]);
    if (!externalAccount) throw new Error("external account not found");
    const transfers = templates.filter(
      ({ destination, state }) => destination.external_account_id === externalAccountId && state !== "canceled",
    );
    if (transfers.some(({ state }) => state !== "awaiting_funds")) throw new Error("withdrawal in progress");
    await Promise.all(
      transfers.map(({ id }) => request(unknown(), `/transfers/${id}`, {}, undefined, "DELETE", 10_000)),
    );
    await request(
      unknown(),
      `/customers/${customer.id}/external_accounts/${externalAccountId}`,
      {},
      undefined,
      "DELETE",
      10_000,
    );
  }
  async function request<
    TInput,
    TOutput,
    TIssue extends BaseIssue<unknown>,
    TMethod extends "DELETE" | "GET" | "PATCH" | "POST" | "PUT" = "GET",
  >(
    schema: BaseSchema<TInput, TOutput, TIssue>,
    path: `/${string}`,
    headers = {},
    body?: unknown,
    method?: TMethod,
    timeout = 10_000,
    ...[idempotencyKey]: TMethod extends "POST" ? [idempotencyKey: string] : []
  ) {
    const response = await fetch(`${url}${path}`, {
      method: method ?? "GET",
      headers: {
        ...headers,
        "api-key": key,
        ...(idempotencyKey && { "Idempotency-Key": idempotencyKey }),
        accept: "application/json",
        "content-type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout),
    });

    if (!response.ok) throw new ServiceError("Bridge", response.status, await response.text());
    const rawBody = await response.arrayBuffer();
    if (rawBody.byteLength === 0) return parse(schema, {});
    const result = safeParse(schema, JSON.parse(new TextDecoder().decode(rawBody)));
    if (!result.success) {
      setContext("validation", { ...result, flatten: flatten(result.issues) });
      throw new ValiError(result.issues);
    }
    return result.output;
  }
  async function updateCustomer(customerId: string, user: Partial<InferInput<typeof CreateCustomer>>) {
    return await request(NewCustomer, `/customers/${customerId}`, {}, user, "PUT");
  }
  async function updateExternalAccount(
    customer: InferOutput<typeof CustomerResponse>,
    externalAccountId: string,
    update: InferInput<typeof UpdateExternalAccountInput>,
  ) {
    try {
      const externalAccount = await request(
        BridgeExternalAccount,
        `/customers/${customer.id}/external_accounts/${externalAccountId}`,
        {},
        {
          address: update.address && {
            street_line_1: update.address.streetLine1,
            street_line_2: update.address.streetLine2,
            city: update.address.city,
            state: update.address.state,
            postal_code: update.address.postalCode,
            country: update.address.country,
          },
          account:
            update.currency === "USD" && update.account
              ? { checking_or_savings: update.account.checkingOrSavings, routing_number: update.account.routingNumber }
              : undefined,
        } satisfies InferInput<typeof BridgeUpdateExternalAccount>,
        "PUT",
        10_000,
      );
      return {
        addressValid: externalAccount.beneficiary_address_valid ?? undefined,
        bankName: externalAccount.bank_name ?? undefined,
        currency: parse(picklist(fiatCurrencies), fiatByBridgeCurrency[externalAccount.currency]),
        id: externalAccount.id,
        ownerName: externalAccount.account_owner_name,
      } satisfies InferOutput<typeof ExternalAccount>;
    } catch (error) {
      if (error instanceof ServiceError && typeof error.cause === "string" && error.cause.includes("not_found")) {
        throw new Error("external account not found", { cause: error });
      }
      throw error;
    }
  }
}

const paymentRailByBridgeCurrency: Partial<
  Record<(typeof bridgeCurrencies)[number], (typeof transferPaymentRails)[number]>
> = {
  usd: "ach",
  eur: "sepa",
  mxn: "spei",
  brl: "pix",
  gbp: "faster_payments",
};

const issues = new Set([
  "database_check_failed_on_address",
  "database_check_failed_on_birth_date",
  "government_id_verification_failed",
  "invalid_brazilian_tax_id",
  "place_of_birth_missing",
]);

const denylist = new Set(["ID"]);
const endorsementTypes = ["base", "faster_payments", "pix", "pix_offramp", "pix_onramp", "sepa", "spei"] as const; // cspell:ignore spei, sepa

const businessEndorsements = ["base", "sepa"] as const;

export const bridgeCurrencies = ["brl", "eur", "gbp", "mxn", "usd", "usdc", "usdt"] as const;

const virtualAccountStatuses = ["activated", "deactivated"] as const;

export const fiatCurrencies = ["BRL", "EUR", "GBP", "MXN", "USD"] as const;
export const cryptoCurrencies = ["USDT", "USDC"] as const;
export const supportedCurrencies = [...fiatCurrencies, ...cryptoCurrencies] as const;

export const quoteCurrencies = [
  "BRL",
  "EUR",
  "GBP",
  "MXN",
  "USD",
  "USDC",
  "USDT",
] as const satisfies readonly (typeof supportedCurrencies)[number][];

const currencyToBridge: Record<(typeof supportedCurrencies)[number], (typeof bridgeCurrencies)[number]> = {
  BRL: "brl",
  EUR: "eur",
  GBP: "gbp",
  MXN: "mxn",
  USD: "usd",
  USDC: "usdc",
  USDT: "usdt",
} as const;

export const currencyByEndorsement: Record<
  (typeof endorsementTypes)[number],
  { currencies: (typeof fiatCurrencies)[number][]; only?: "offramp" | "onramp" }
> = {
  base: { currencies: ["USD"] },
  faster_payments: { currencies: ["GBP"] },
  pix: { currencies: ["BRL"] },
  pix_offramp: { currencies: ["BRL"], only: "offramp" },
  pix_onramp: { currencies: ["BRL"], only: "onramp" },
  sepa: { currencies: ["EUR"] },
  spei: { currencies: ["MXN"] },
};

function fiat(endorsement: (typeof endorsementTypes)[number], ramp: "offramp" | "onramp") {
  const { currencies, only } = currencyByEndorsement[endorsement];
  return only && only !== ramp ? [] : currencies;
}

export const cryptoPaymentRails = ["evm", "solana", "stellar", "tron", "base"] as const;
export const bridgeChains = ["base", "optimism"] as const;
export const SourceNetwork = ["BASE", "OPTIMISM"] as const;

const SourceRail = { BASE: "base", OPTIMISM: "optimism" } as const satisfies Record<
  (typeof SourceNetwork)[number],
  (typeof bridgeChains)[number]
>;

const currencyByPaymentRail: Record<(typeof cryptoPaymentRails)[number], (typeof cryptoCurrencies)[number][]> = {
  base: ["USDC"],
  evm: ["USDC"],
  solana: ["USDC"],
  stellar: ["USDC"],
  tron: ["USDT"],
};

const networkToCryptoPaymentRail: Record<(typeof networks)[number], (typeof cryptoPaymentRails)[number]> = {
  BASE: "evm",
  SOLANA: "solana",
  STELLAR: "stellar",
  TRON: "tron",
} as const;

const networkToOfframpRail: Record<(typeof networks)[number], (typeof cryptoPaymentRails)[number]> = {
  BASE: "base",
  SOLANA: "solana",
  STELLAR: "stellar",
  TRON: "tron",
} as const;

const supportedChains: Record<number, (typeof bridgeChains)[number]> = {
  [base.id]: "base",
  [baseSepolia.id]: "base",
  [optimism.id]: "optimism",
  [optimismSepolia.id]: "optimism",
} as const;

function sourceRail(source?: (typeof SourceNetwork)[number]) {
  if (source) return SourceRail[source];
  const supportedChain = supportedChains[chain.id];
  if (!supportedChain) {
    captureException(new Error("bridge not supported chain id"), { contexts: { chain }, level: "error" });
    throw new Error("not supported chain id");
  }
  return supportedChain;
}

export function settlementRail() {
  return supportedChains[chain.id];
}

const nativeNetwork = {
  base: { network: "BASE", displayName: "Base" },
  optimism: { network: "OPTIMISM", displayName: "Optimism" },
} as const satisfies Record<(typeof bridgeChains)[number], { displayName: string; network: string }>;

export const tinTypes = [
  "drivers_license",
  "matriculate_id",
  "military_id",
  "national_id",
  "passport",
  "permanent_residency_id",
  "state_or_provincial_id",
  "visa",
  "abn",
  "acn",
  "ahv",
  "ak",
  "aom",
  "arbn", // cspell:ignore arbn
  "avs",
  "bc",
  "bce",
  "bin",
  "bir",
  "bp",
  "brn",
  "bsn",
  "bvn",
  "cc",
  "cdi",
  "cedula_juridica", // cspell:ignore cedula_juridica
  "cf",
  "cif",
  "cin",
  "cipc", // cspell:ignore cipc
  "cn",
  "cnp",
  "cnpj", // cspell:ignore cnpj
  "cpf",
  "cpr",
  "crc",
  "crib",
  "crn",
  "cro",
  "cui",
  "cuil", // cspell:ignore cuil
  "curp", // cspell:ignore curp
  "cuit", // cspell:ignore cuit
  "cvr",
  "edrpou", // cspell:ignore edrpou
  "ein",
  "embg", // cspell:ignore embg
  "emirates_id",
  "en",
  "fin",
  "fn",
  "gstin", // cspell:ignore gstin
  "gui",
  "hetu", // cspell:ignore hetu
  "hkid", // cspell:ignore hkid
  "hn",
  "ic",
  "ico",
  "id",
  "id_broj", // cspell:ignore id_broj
  "idno", // cspell:ignore idno
  "idnp", // cspell:ignore idnp
  "idnr", // cspell:ignore idnr
  "if",
  "iin",
  "ik",
  "inn",
  "ird",
  "itin", // cspell:ignore itin
  "itr",
  "iva",
  "jmbg", // cspell:ignore jmbg
  "kbo",
  "kvk",
  "matricule", // cspell:ignore matricule
  "mf",
  "mn",
  "ms",
  "mst",
  "nic",
  "nicn", // cspell:ignore nicn
  "nie",
  "nif",
  "nin",
  "nino", // cspell:ignore nino
  "nip",
  "nipc", // cspell:ignore nipc
  "nipt", // cspell:ignore nipt
  "nit",
  "npwp", // cspell:ignore npwp
  "nric", // cspell:ignore nric
  "nrn",
  "nrt",
  "tn",
  "nuit", // cspell:ignore nuit
  "nzbn", // cspell:ignore nzbn
  "oib",
  "org",
  "other",
  "pan",
  "partita_iva",
  "pesel", // cspell:ignore pesel
  "pib",
  "pin",
  "pk",
  "ppsn", // cspell:ignore ppsn
  "qid",
  "rc",
  "regon", // cspell:ignore regon
  "rfc",
  "ricn", // cspell:ignore ricn
  "rif",
  "rn",
  "rnc",
  "rnokpp", // cspell:ignore rnokpp
  "rp",
  "rrn",
  "rtn",
  "ruc",
  "rut",
  "si",
  "sin",
  "siren",
  "siret",
  "spi",
  "ssm",
  "ssn",
  "steuer_id", // cspell:ignore steuer_id
  "strn", // cspell:ignore strn
  "tckn", // cspell:ignore tckn
  "tfn",
  "tin",
  "tpin", // cspell:ignore tpin
  "trn",
  "ucn",
  "uen",
  "uic",
  "uid",
  "usc",
  "ust_idnr",
  "utr",
  "vat",
  "vkn",
  "voen", // cspell:ignore voen
  "y_tunnus", // cspell:ignore y_tunnus
] as const;

const customerStatuses = [
  "awaiting_questionnaire",
  "awaiting_ubo",
  "under_review",
  "not_started",
  "incomplete",
  "offboarded",
  "rejected",
  "paused",
  "deposits_restricted",
  "active",
] as const;

const additionalRequirements = [
  "kyc_with_proof_of_address",
  "tos_v2_acceptance",
  "tos_acceptance",
  "kyc_approval",
] as const;

const endorsementStatuses = ["incomplete", "approved", "revoked"] as const;

const Quote = object({ midmarket_rate: string(), buy_rate: string(), sell_rate: string() }); // cspell:ignore midmarket

const AgreementLinkResponse = object({ url: string() });

const CustomerResponse = object({
  id: string(),
  email: string(),
  status: picklist(customerStatuses),
  endorsements: pipe(
    array(
      object({
        name: string(),
        status: picklist(endorsementStatuses),
        additional_requirements: optional(array(picklist(additionalRequirements))),
        requirements: object({
          complete: array(union([string(), unknown()])),
          pending: array(union([string(), unknown()])),
          missing: nullish(unknown()),
          issues: array(union([string(), unknown()])),
        }),
        future_requirements: optional(
          array(
            object({
              effective_date: pipe(
                string(),
                transform((value) => {
                  if (!Number.isNaN(new Date(value).getTime())) return value;
                  captureException(new Error("invalid bridge future requirement effective date"), {
                    contexts: { bridge: { effectiveDate: value } },
                    level: "error",
                  });
                }),
              ),
              pending: array(string()),
            }),
          ),
        ),
      }),
    ),
    transform((endorsements) =>
      endorsements.flatMap((endorsement) => {
        const parsed = safeParse(picklist(endorsementTypes), endorsement.name);
        if (parsed.success) return [{ ...endorsement, name: parsed.output }];
        captureException(new Error("unknown bridge endorsement"), {
          contexts: { bridge: { endorsement: endorsement.name } },
          level: "error",
        });
        return [];
      }),
    ),
  ),
});

const IdentityDocument = object({
  type: string(),
  issuing_country: string(),
  number: string(),
  image_front: string(),
  image_back: optional(string()),
  expiration: optional(string()),
});

const TIN = object({
  type: picklist(tinTypes),
  number: string(),
  issuing_country: string(),
});

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const CreateCustomer = variant("type", [
  object({
    type: literal("individual"),
    client_reference_id: string(),
    first_name: string(),
    middle_name: optional(string()),
    last_name: string(),
    transliterated_first_name: optional(string()),
    transliterated_middle_name: optional(string()),
    transliterated_last_name: optional(string()),
    email: string(),
    phone: string(),
    residential_address: object({
      street_line_1: string(),
      street_line_2: optional(string()),
      city: string(),
      subdivision: optional(string()),
      postal_code: optional(string()),
      country: string(),
    }),
    transliterated_residential_address: optional(
      object({
        street_line_1: optional(string()),
        street_line_2: optional(string()),
        city: optional(string()),
        subdivision: optional(string()),
        postal_code: optional(string()),
        country: optional(string()),
      }),
    ),
    birth_date: string(),
    signed_agreement_id: string(),
    nationality: string(),
    identifying_information: array(union([IdentityDocument, TIN])),
    endorsements: optional(array(picklist(endorsementTypes))),
  }),
  object({
    type: literal("business"),
    business_legal_name: string(),
    client_reference_id: string(),
    email: string(),
    endorsements: array(picklist(endorsementTypes)),
    signed_agreement_id: string(),
  }),
]);

const NewCustomer = object({ status: picklist(customerStatuses), id: string() });

const ListedCustomer = object({ id: string(), client_reference_id: nullish(string()) });

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const CreateVirtualAccount = object({
  developer_fee_percentage: optional(string()),
  source: object({
    currency: picklist(bridgeCurrencies),
  }),
  destination: object({
    currency: picklist(["usdc"]),
    payment_rail: picklist(bridgeChains),
    address: Address,
  }),
  travel_rule_data: object({
    beneficiary: object({
      is_self: boolean(),
      wallet_type: picklist(["external", "hosted", "self_custodied"]), // cspell:ignore custodied
      wallet_attested_ownership_at: string(),
    }),
  }),
});

const VirtualAccount = object({
  id: string(),
  status: picklist(virtualAccountStatuses),
  developer_fee_percentage: optional(string()),
  source_deposit_instructions: variant("currency", [
    object({
      currency: literal("brl" as const satisfies (typeof bridgeCurrencies)[number]),
      account_holder_name: string(),
      br_code: string(),
    }),
    object({
      currency: literal("usd" as const satisfies (typeof bridgeCurrencies)[number]),
      bank_name: string(),
      bank_address: string(),
      bank_routing_number: string(),
      bank_account_number: string(),
      bank_beneficiary_name: string(),
      bank_beneficiary_address: string(),
    }),
    object({
      currency: literal("eur" as const satisfies (typeof bridgeCurrencies)[number]),
      bank_name: string(),
      bank_address: string(),
      account_holder_name: string(),
      iban: string(), // cspell:ignore iban
      bic: string(),
    }),
    object({
      currency: literal("mxn" as const satisfies (typeof bridgeCurrencies)[number]),
      account_holder_name: string(),
      clabe: string(), // cspell:ignore clabe
    }),
    object({
      currency: literal("gbp" as const satisfies (typeof bridgeCurrencies)[number]),
      account_number: string(),
      sort_code: string(),
      account_holder_name: string(),
      bank_name: string(),
      bank_address: string(),
    }),
  ]),
  destination: object({
    address: Address,
    payment_rail: string(),
  }),
});
const VirtualAccounts = object({ count: number(), data: array(VirtualAccount) });

const VirtualAccountEvents = object({ data: array(object({ type: string() })) });

function blocked(virtualAccounts: { status: string }[]) {
  return virtualAccounts.length > 0 && virtualAccounts.every(({ status }) => status === "deactivated");
}

const CreateLiquidationAddress = object({
  currency: picklist(["usdc", "usdt"]),
  chain: picklist([...cryptoPaymentRails]),
  destination_payment_rail: picklist(bridgeChains),
  destination_currency: picklist(["usdc"]),
  destination_address: Address,
});

const LiquidationAddress = object({
  id: string(),
  currency: picklist(["usdc", "usdt", "any"]),
  chain: picklist([...cryptoPaymentRails]),
  address: string(),
  destination_address: Address,
  destination_payment_rail: string(),
  blockchain_memo: optional(string()),
});

const LiquidationAddresses = object({ count: number(), data: array(LiquidationAddress) });

const AccountOwnerName = pipe(string(), minLength(1), maxLength(256));
const BankName = pipe(string(), minLength(1), maxLength(256));
const RoutingNumber = pipe(string(), regex(/^\d{9}$/, "9 digits"));
const DocumentNumber = pipe(string(), regex(/^\d+$/, "digits only"));
const CountryCode = pipe(string(), length(3, "3-letter iso 3166-1 code"));
const SepaReference = pipe(
  string(),
  minLength(6, "6-140 characters"),
  maxLength(140, "6-140 characters"),
  regex(/^[\dA-Z &./-]+$/i, "letters, digits, spaces and & - . /"),
);
const IBAN = pipe(
  string(),
  maxLength(64, "IBAN"),
  transform((value) =>
    value
      .normalize("NFKC")
      .replaceAll(/[\s.\p{Cf}\p{Pd}\u2043\u2212]/gu, "")
      .replace(/^iban:?/i, "")
      .toUpperCase(),
  ),
  regex(/^[A-Z]{2}\d{2}[\dA-Z]{11,30}$/, "IBAN"),
  check((value) => {
    let rest = 0;
    for (const char of value.slice(4) + value.slice(0, 4)) {
      rest = (rest * (char <= "9" ? 10 : 100) + Number.parseInt(char, 36)) % 97;
    }
    return rest === 1;
  }, "IBAN checksum"),
);
const FasterPaymentsReference = pipe(string(), minLength(1), maxLength(18, "1-18 characters"));

const AddressInput = object({
  streetLine1: pipe(string(), minLength(4), maxLength(35)),
  streetLine2: optional(pipe(string(), maxLength(35))),
  city: pipe(string(), minLength(1)),
  state: optional(pipe(string(), minLength(1), maxLength(3, "1-3 character iso 3166-2 code"))),
  postalCode: optional(pipe(string(), minLength(1))),
  country: CountryCode,
});

const UsdAccount = object({
  currency: literal("USD"),
  accountOwnerName: AccountOwnerName,
  accountNumber: pipe(string(), minLength(1)),
  routingNumber: RoutingNumber,
  checkingOrSavings: optional(picklist(["checking", "savings"])),
  bankName: optional(BankName),
  address: object({
    ...AddressInput.entries,
    state: pipe(string(), minLength(1), maxLength(3, "1-3 character iso 3166-2 code")),
  }),
});

export const ExternalAccountInput = variant("currency", [
  object({
    provider: optional(literal("bridge")),
    ...UsdAccount.entries,
    rail: literal("wire"),
    reference: optional(
      pipe(
        string(),
        minLength(1),
        check(
          (value) => value.split("\n").every((line, index) => index < 4 && line.length <= 35),
          "up to 4 lines of 35 characters",
        ),
      ),
    ),
  }),
  object({
    provider: optional(literal("bridge")),
    ...UsdAccount.entries,
    rail: optional(literal("ach")),
    reference: optional(
      pipe(
        string(),
        minLength(1),
        maxLength(10, "1-10 characters"),
        regex(/^[\dA-Z ]+$/i, "letters, digits and spaces"),
      ),
    ),
  }),
  object({
    provider: optional(literal("bridge")),
    currency: literal("EUR"),
    address: optional(AddressInput),
    accountOwnerName: AccountOwnerName,
    accountOwnerType: literal("individual"),
    firstName: pipe(string(), minLength(1)),
    lastName: pipe(string(), minLength(1)),
    accountNumber: IBAN,
    bic: optional(pipe(string(), minLength(1))),
    country: CountryCode,
    bankName: optional(BankName),
    reference: optional(SepaReference),
  }),
  object({
    provider: optional(literal("bridge")),
    currency: literal("EUR"),
    address: optional(AddressInput),
    accountOwnerName: AccountOwnerName,
    accountOwnerType: literal("business"),
    businessName: pipe(string(), minLength(1)),
    accountNumber: IBAN,
    bic: optional(pipe(string(), minLength(1))),
    country: CountryCode,
    bankName: optional(BankName),
    reference: optional(SepaReference),
  }),
  object({
    provider: optional(literal("bridge")),
    currency: literal("MXN"),
    address: optional(AddressInput),
    accountOwnerName: AccountOwnerName,
    clabe: pipe(string(), regex(/^\d{18}$/, "18 digits")),
    bankName: optional(BankName),
    reference: optional(
      pipe(
        string(),
        minLength(1),
        maxLength(40, "1-40 characters"),
        regex(/^[\dA-Z ]+$/i, "letters, digits and spaces"),
      ),
    ),
  }),
  object({
    provider: optional(literal("bridge")),
    currency: literal("BRL"),
    address: optional(AddressInput),
    accountOwnerName: AccountOwnerName,
    account: union([
      object({ pixKey: pipe(string(), minLength(1)), documentNumber: optional(DocumentNumber) }),
      object({ brCode: pipe(string(), minLength(1)), documentNumber: optional(DocumentNumber) }),
    ]),
    bankName: optional(BankName),
    reference: optional(pipe(string(), minLength(1), maxLength(100, "1-100 characters"))),
  }),
  object({
    provider: optional(literal("bridge")),
    currency: literal("GBP"),
    address: optional(AddressInput),
    accountOwnerName: AccountOwnerName,
    accountOwnerType: literal("individual"),
    firstName: pipe(string(), minLength(1)),
    lastName: pipe(string(), minLength(1)),
    accountNumber: pipe(string(), regex(/^\d{8}$/, "8 digits")),
    sortCode: pipe(string(), regex(/^\d{6}$/, "6 digits, no hyphens")),
    bankName: optional(BankName),
    reference: optional(FasterPaymentsReference),
  }),
  object({
    provider: optional(literal("bridge")),
    currency: literal("GBP"),
    address: optional(AddressInput),
    accountOwnerName: AccountOwnerName,
    accountOwnerType: literal("business"),
    businessName: pipe(string(), minLength(1)),
    accountNumber: pipe(string(), regex(/^\d{8}$/, "8 digits")),
    sortCode: pipe(string(), regex(/^\d{6}$/, "6 digits, no hyphens")),
    bankName: optional(BankName),
    reference: optional(FasterPaymentsReference),
  }),
  object({
    provider: optional(literal("bridge")),
    currency: literal("GBP"),
    address: optional(AddressInput),
    accountOwnerName: AccountOwnerName,
    accountNumber: pipe(string(), regex(/^\d{8}$/, "8 digits")),
    sortCode: pipe(string(), regex(/^\d{6}$/, "6 digits, no hyphens")),
    bankName: optional(BankName),
    reference: optional(FasterPaymentsReference),
  }),
]);

export const UpdateExternalAccountInput = variant("currency", [
  pipe(
    object({
      provider: optional(literal("bridge")),
      currency: literal("USD"),
      address: optional(AddressInput),
      account: optional(
        pipe(
          object({
            checkingOrSavings: optional(picklist(["checking", "savings"])),
            routingNumber: optional(RoutingNumber),
          }),
          check(
            ({ checkingOrSavings, routingNumber }) => checkingOrSavings !== undefined || routingNumber !== undefined,
            "account requires at least one field",
          ),
        ),
      ),
    }),
    check(({ address, account }) => address !== undefined || account !== undefined, "address or account is required"),
  ),
  object({
    provider: optional(literal("bridge")),
    currency: picklist(["BRL", "EUR", "GBP", "MXN"]),
    address: AddressInput,
  }),
]);

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- type-only usage
const BridgeCreateExternalAccount = variant("account_type", [
  object({
    account_type: literal("us"),
    currency: literal("usd"),
    account_owner_name: string(),
    bank_name: optional(string()),
    account: object({
      account_number: string(),
      routing_number: string(),
      checking_or_savings: optional(picklist(["checking", "savings"])),
    }),
    address: object({
      city: string(),
      country: string(),
      postal_code: optional(string()),
      state: optional(string()),
      street_line_1: string(),
      street_line_2: optional(string()),
    }),
  }),
  object({
    account_type: literal("iban"),
    address: optional(
      object({
        city: string(),
        country: string(),
        postal_code: optional(string()),
        state: optional(string()),
        street_line_1: string(),
        street_line_2: optional(string()),
      }),
    ),
    currency: literal("eur"),
    account_owner_name: string(),
    account_owner_type: literal("individual"),
    first_name: string(),
    last_name: string(),
    bank_name: optional(string()),
    iban: object({ account_number: string(), bic: optional(string()), country: string() }),
  }),
  object({
    account_type: literal("iban"),
    address: optional(
      object({
        city: string(),
        country: string(),
        postal_code: optional(string()),
        state: optional(string()),
        street_line_1: string(),
        street_line_2: optional(string()),
      }),
    ),
    currency: literal("eur"),
    account_owner_name: string(),
    account_owner_type: literal("business"),
    business_name: string(),
    bank_name: optional(string()),
    iban: object({ account_number: string(), bic: optional(string()), country: string() }),
  }),
  object({
    account_type: literal("clabe"),
    address: optional(
      object({
        city: string(),
        country: string(),
        postal_code: optional(string()),
        state: optional(string()),
        street_line_1: string(),
        street_line_2: optional(string()),
      }),
    ),
    currency: literal("mxn"),
    account_owner_name: string(),
    bank_name: optional(string()),
    clabe: object({ account_number: string() }),
  }),
  object({
    account_type: literal("pix"),
    address: optional(
      object({
        city: string(),
        country: string(),
        postal_code: optional(string()),
        state: optional(string()),
        street_line_1: string(),
        street_line_2: optional(string()),
      }),
    ),
    currency: literal("brl"),
    account_owner_name: string(),
    bank_name: optional(string()),
    pix_key: object({ pix_key: string(), document_number: optional(string()) }),
  }),
  object({
    account_type: literal("pix"),
    address: optional(
      object({
        city: string(),
        country: string(),
        postal_code: optional(string()),
        state: optional(string()),
        street_line_1: string(),
        street_line_2: optional(string()),
      }),
    ),
    currency: literal("brl"),
    account_owner_name: string(),
    bank_name: optional(string()),
    br_code: object({ br_code: string(), document_number: optional(string()) }),
  }),
  object({
    account_type: literal("gb"),
    address: optional(
      object({
        city: string(),
        country: string(),
        postal_code: optional(string()),
        state: optional(string()),
        street_line_1: string(),
        street_line_2: optional(string()),
      }),
    ),
    currency: literal("gbp"),
    account_owner_name: string(),
    account_owner_type: literal("individual"),
    first_name: string(),
    last_name: string(),
    bank_name: optional(string()),
    account: object({ account_number: string(), sort_code: string() }),
  }),
  object({
    account_type: literal("gb"),
    address: optional(
      object({
        city: string(),
        country: string(),
        postal_code: optional(string()),
        state: optional(string()),
        street_line_1: string(),
        street_line_2: optional(string()),
      }),
    ),
    currency: literal("gbp"),
    account_owner_name: string(),
    account_owner_type: literal("business"),
    business_name: string(),
    bank_name: optional(string()),
    account: object({ account_number: string(), sort_code: string() }),
  }),
  object({
    account_type: literal("gb"),
    address: optional(
      object({
        city: string(),
        country: string(),
        postal_code: optional(string()),
        state: optional(string()),
        street_line_1: string(),
        street_line_2: optional(string()),
      }),
    ),
    currency: literal("gbp"),
    account_owner_name: string(),
    bank_name: optional(string()),
    account: object({ account_number: string(), sort_code: string() }),
  }),
]);

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- type-only usage
const BridgeUpdateExternalAccount = object({
  address: optional(
    object({
      street_line_1: string(),
      street_line_2: optional(string()),
      city: string(),
      state: optional(string()),
      postal_code: optional(string()),
      country: string(),
    }),
  ),
  account: optional(
    object({ checking_or_savings: optional(picklist(["checking", "savings"])), routing_number: optional(string()) }),
  ),
});

const BridgeExternalAccount = object({
  id: string(),
  customer_id: string(),
  account_type: string(),
  currency: picklist(bridgeCurrencies),
  account_owner_name: string(),
  bank_name: nullish(string()),
  active: boolean(),
  beneficiary_address_valid: nullish(boolean()),
});

const ExternalAccounts = object({ count: number(), data: array(BridgeExternalAccount) });

export const ExternalAccountId = pipe(string(), regex(/^[\w-]+$/));

export const ExternalAccount = object({
  addressValid: optional(boolean()),
  bankName: optional(string()),
  currency: picklist(fiatCurrencies),
  id: string(),
  ownerName: string(),
});

export const fiatByBridgeCurrency: Partial<Record<(typeof bridgeCurrencies)[number], (typeof fiatCurrencies)[number]>> =
  {
    brl: "BRL",
    eur: "EUR",
    gbp: "GBP",
    mxn: "MXN",
    usd: "USD",
  };

const transferCurrencies = [
  "brl",
  "cop",
  "dai",
  "eur",
  "eurc", // cspell:ignore eurc
  "gbp",
  "mxn",
  "pyusd", // cspell:ignore pyusd
  "usd",
  "usdb", // cspell:ignore usdb
  "usdc",
  "usdt",
] as const;

const transferPaymentRails = [
  "ach",
  "ach_push",
  "ach_same_day",
  "arbitrum",
  "avalanche_c_chain",
  "base",
  "bre_b", // cspell:ignore bre_b
  "bridge_wallet",
  "celo",
  "co_bank_transfer",
  "ethereum",
  "faster_payments",
  "fiat_deposit_return",
  "optimism",
  "pix",
  "polygon",
  "sepa",
  "solana",
  "spei",
  "stellar",
  "swift",
  "tempo",
  "tron",
  "wire",
] as const;

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const CreateTransfer = object({
  on_behalf_of: string(),
  client_reference_id: optional(string()),
  amount: optional(string()),
  developer_fee: optional(string()),
  developer_fee_percent: optional(string()),
  features: optional(
    object({
      flexible_amount: optional(boolean()),
      static_template: optional(boolean()),
      allow_any_from_address: optional(boolean()),
    }),
  ),
  source: object({
    currency: picklist(transferCurrencies),
    payment_rail: picklist(transferPaymentRails),
    from_address: optional(Address),
    bridge_wallet_id: optional(string()),
  }),
  destination: object({
    currency: picklist(transferCurrencies),
    payment_rail: picklist(transferPaymentRails),
    external_account_id: optional(string()),
    bridge_wallet_id: optional(string()),
    to_address: optional(string()),
    amount: optional(string()),
    wire_message: optional(string()),
    sepa_reference: optional(string()),
    swift_reference: optional(string()),
    spei_reference: optional(string()),
    ach_reference: optional(string()),
    reference: optional(string()),
    blockchain_memo: optional(string()),
    swift_charges: optional(picklist(["ben", "our", "sha"])),
  }),
});

const Transfer = object({
  id: string(),
  client_reference_id: optional(string()),
  state: string(),
  amount: nullish(string()),
  currency: optional(picklist(transferCurrencies)),
  developer_fee: optional(string()),
  developer_fee_percent: optional(string()),
  on_behalf_of: string(),
  source: object({
    payment_rail: picklist(transferPaymentRails),
    currency: picklist(transferCurrencies),
    from_address: nullish(string()),
  }),
  destination: object({
    ach_reference: nullish(string()),
    blockchain_memo: nullish(string()),
    currency: picklist(transferCurrencies),
    external_account_id: nullish(string()),
    payment_rail: picklist(transferPaymentRails),
    reference: nullish(string()),
    sepa_reference: nullish(string()),
    spei_reference: nullish(string()),
    to_address: nullish(string()),
    wire_message: nullish(string()),
  }),
  source_deposit_instructions: object({
    payment_rail: picklist(transferPaymentRails),
    currency: picklist(transferCurrencies),
    from_address: nullish(string()),
    to_address: nullish(string()),
  }),
  receipt: nullish(object({ final_amount: nullish(string()), source_tx_hash: nullish(string()) })),
});

const Transfers = object({ count: number(), data: array(Transfer) });

const StaticTemplates = object({ count: number(), data: array(Transfer) });

/* eslint-disable @typescript-eslint/prefer-nullish-coalescing -- ignore empty string */
export const publicKey =
  {
    "web.exactly.app": `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA3iaPv91f5xNeSu41hSi/
cMIvCPmrezsW/ZTzE8CxOTBTd+jFokCoOm5PCd6FKRz/So/gUeQP4ejvK81CVXTX
gAnsg/+By1XUc0HFs6X8F8iQEgzpLlT47ulh1yIiTTop14QPwApG7b8YafvNZgdB
LW/SeDREQ9RqxJCpCPboRrZGiD2JZzisrrk6uPuDLq4yy59uWg+EoIop/qSKjbe+
ZNEUuNgaDl+kjNq7kDXsvyoKWeS05dtxpWljhxMCsBVTawiCWhg3wTEMPa+Ui8Gg
PBs4homDyXrVIA3aw7JYEZJLtJkmWKgSyQtDc8yZnUPyBj+pNmWBqqq1IIeYJ4QF
1QIDAQAB
-----END PUBLIC KEY-----`,
    "base.exactly.app": `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAtQuCZrrYRNB1mHiH4Hto
QDmbm5IRc3qYEQ46mLqPioPt2OxWlCcPlhlqtwwc6Pt5uMvy0QcmxBKE6QmkO/le
dXOY3zfKlYzhxcq/yUUZE8IPD8fR7aOtIjkS+tC/RmT/v71snDZvTr2ORCNvN+Kz
HiUZ0gYHXWgcLCXTQeYe0KZ0uD3J3je0WkjnvHRBku8Y8GEvWpZHVVH/a4XwPwbG
xYcemUp5TQfsXOjDGKKh8inKZ5frGW0WAAuWGn712cF/1BD/bfsSq30Z9/uMnrSx
WGihh4AgaFgjz/opw/1+A8uSx4EWN3TOXceeWcJfeT6tE4OGs6Qm7NRd4p79jLK8
SwIDAQAB
-----END PUBLIC KEY-----`,
    "sandbox.exactly.app": `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxrV+s8CvC0+s1W6vZG52
5eozo6W6HzkTcLQMWDoEzQX+ulEoYH2fPuXeupi11MdVLpEqNqYas8LD3BIf/c9H
kK54V8vnXNwoHa5ROp/Gjp3B17q3wGfjLa8bQJoJZFWd9W+e3TjUohCDNpeD/qv+
bkY2y3b1QixmXKK3REw35sfiEe5NkGMU4aEfXhZieIZ1mKXLsIgsgrIpv9BFwQr5
+h3R7Vv3hGKVgSZHnRMa9F1/go8v5Au8gj+9w0LxxRJikoJCubI6igaTCivibxuo
QXWfFylw6m7eQTvZDQz70pnUEakofRlvKasetbyKmvLzMhuRHeqsxgi8C4ZCx7MP
dwIDAQAB
-----END PUBLIC KEY-----`,
  }[domain] ||
  `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxrV+s8CvC0+s1W6vZG52
5eozo6W6HzkTcLQMWDoEzQX+ulEoYH2fPuXeupi11MdVLpEqNqYas8LD3BIf/c9H
kK54V8vnXNwoHa5ROp/Gjp3B17q3wGfjLa8bQJoJZFWd9W+e3TjUohCDNpeD/qv+
bkY2y3b1QixmXKK3REw35sfiEe5NkGMU4aEfXhZieIZ1mKXLsIgsgrIpv9BFwQr5
+h3R7Vv3hGKVgSZHnRMa9F1/go8v5Au8gj+9w0LxxRJikoJCubI6igaTCivibxuo
QXWfFylw6m7eQTvZDQz70pnUEakofRlvKasetbyKmvLzMhuRHeqsxgi8C4ZCx7MP
dwIDAQAB
-----END PUBLIC KEY-----`;
/* eslint-enable @typescript-eslint/prefer-nullish-coalescing */
