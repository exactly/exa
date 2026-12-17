import { useEffect, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { is } from "valibot";
import { formatUnits, type Address } from "viem";

import chain, { proposalManagerAddress } from "@exactly/common/generated/chain";
import { useReadProposalManagerDelay } from "@exactly/common/generated/hooks";
import { BrebKey, CbuKey, offrampReach, PixKey } from "@exactly/common/offramp";
import { WAD } from "@exactly/lib";

import parseAmount from "./parseAmount";
import reportError from "./reportError";
import { APIError, getRampQuote, getRecipient } from "./server";

export const offrampCurrencies = ["ARS", "BRL", "COP"] as const;

export type OfframpCurrency = (typeof offrampCurrencies)[number];

export const offrampLocales = { ARS: "es-AR", BRL: "pt-BR", COP: "es-CO" } as const satisfies Record<
  OfframpCurrency,
  string
>;

export const offrampSenders: Partial<Record<OfframpCurrency, string>> = { ARS: "Sixalime SAS" };

export function offrampCurrency(currency: unknown) {
  return offrampCurrencies.find((item) => item === currency);
}

export function isDestination(destination: string, currency: OfframpCurrency | undefined) {
  switch (currency) {
    case "ARS":
      return is(CbuKey, destination);
    case "BRL":
      return is(PixKey, destination);
    case "COP":
      return is(BrebKey, destination);
    default:
      return false;
  }
}

export function holderQuery(destination: string, currency: OfframpCurrency) {
  return {
    queryKey: ["ramp", "off", "destination", currency, destination],
    queryFn: () => getRecipient(destination, currency),
    staleTime: 60_000,
  } as const;
}

export function useOfframpHolder(destination: string, currency: OfframpCurrency | undefined) {
  const { data, error, refetch } = useQuery({
    ...holderQuery(destination, currency ?? "ARS"),
    enabled: isDestination(destination, currency),
  });
  const refused = error instanceof APIError && error.text === "invalid key";
  const holder = refused ? undefined : data;
  return {
    name: holder?.name,
    legalId: holder?.legalId,
    refused,
    failed: !data && !!error && !refused,
    retry: () => {
      refetch().catch(reportError);
    },
  };
}

export function useCashOutDestination(restored?: string) {
  const { data } = useQuery<string>({ queryKey: ["offramp", "destination"], initialData: restored });
  return data ?? "";
}

export function destinationLabel(destination: string, currency: OfframpCurrency) {
  if (currency === "BRL") return "Pix";
  if (currency === "COP") return "Bre-B";
  if (!/^\d{22}$/.test(destination)) return "Alias";
  return destination.startsWith("000") ? "CVU" : "CBU";
}

export function legalIdLabel(legalId: string, currency: OfframpCurrency) {
  if (currency === "ARS") return "CUIT";
  if (currency === "COP") return "NIT";
  return legalId.replaceAll(/\D/g, "").length > 11 ? "CNPJ" : "CPF";
}

export function useReach() {
  const { data: delay } = useReadProposalManagerDelay({
    address: proposalManagerAddress,
    chainId: chain.id,
    query: { staleTime: Infinity },
  });
  return offrampReach(Number(delay ?? 60n));
}

export function useRetainedOrder<T extends { expireAt: number }>(order: T | undefined) {
  const reach = useReach();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!order) return;
    const timer = setTimeout(
      () => {
        setNow(Date.now());
      },
      Math.max(0, order.expireAt - reach - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [order, reach]);
  return order && order.expireAt - reach > now ? order : undefined;
}

export type OfframpAttempt = {
  id: string;
  order?: { address: Address; amount: string; expireAt: number; price: string };
};

const refresh = 30_000;

export function useOfframpQuote(currency: OfframpCurrency | undefined) {
  const { data, error, isPending, dataUpdatedAt, refetch } = useQuery({
    queryKey: ["ramp", "quote", "offramp", "manteca", currency],
    queryFn: () => getRampQuote({ provider: "manteca", currency: currency ?? "ARS", direction: "off" }),
    enabled: !!currency,
    refetchInterval: refresh,
  });
  const sell = data?.quote?.sell;
  const rate = sell ? parseAmount(sell, 18) : undefined;
  const min = data && "min" in data ? data.min : undefined;
  const minimum = typeof min === "string" ? parseAmount(min, 6) : undefined;
  return {
    rate,
    minimum,
    error,
    isPending,
    refreshAt: data ? dataUpdatedAt + refresh : undefined,
    retry: () => {
      refetch().catch(reportError);
    },
  };
}

export function fiatFor(minimum: bigint | undefined, rate: bigint | undefined) {
  return rate && minimum !== undefined
    ? ((minimum * rate + WAD * 10_000n - 1n) / (WAD * 10_000n)) * 10_000n
    : undefined;
}

export function usdcFor(fiat: bigint, rate: bigint | undefined) {
  return rate ? (fiat * WAD + rate - 1n) / rate : 0n;
}

export function formatFiat(amount: bigint, language: string, decimals = 6) {
  const value = Number(formatUnits(amount, decimals));
  return value.toLocaleString(language, {
    minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

export function formatMoney(amount: bigint, currency: OfframpCurrency) {
  const value = Number(formatUnits(amount, 6));
  return value.toLocaleString(offrampLocales[currency], {
    style: "currency",
    currency,
    minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

export function format(amount: bigint, language: string, decimals = 6) {
  return Number(formatUnits(amount, decimals)).toLocaleString(language, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}
