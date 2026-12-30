import { useEffect, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { is } from "valibot";
import { formatUnits, type Address, type Hex } from "viem";

import { BreBKey, CBUKey, PixKey } from "@exactly/common/validation";
import { WAD } from "@exactly/lib";

import parseAmount from "./parseAmount";
import reportError from "./reportError";
import { APIError, getRampProviders, getRampQuote, getRecipient } from "./server";

import type { ActivityItem } from "./queryClient";

export const offrampCurrencies = ["ARS", "BRL", "COP"] as const;

export type OfframpCurrency = (typeof offrampCurrencies)[number];

export function offrampCurrency(currency: unknown) {
  return offrampCurrencies.find((item) => item === currency);
}

export function isKey(to: string, currency: OfframpCurrency | undefined) {
  switch (currency) {
    case "ARS":
      return is(CBUKey, to);
    case "BRL":
      return is(PixKey, to);
    case "COP":
      return is(BreBKey, to);
    default:
      return false;
  }
}

export function recipientQuery(to: string, currency: OfframpCurrency) {
  return {
    queryKey: ["ramp", "to", currency, to],
    queryFn: () => getRecipient(to, currency),
    staleTime: 60_000,
  } as const;
}

export function useOfframpRecipient(to: string, currency: OfframpCurrency | undefined) {
  const { data, error, refetch } = useQuery({
    ...recipientQuery(to, currency ?? "ARS"),
    enabled: isKey(to, currency),
  });
  const refused = error instanceof APIError && error.text === "invalid key";
  const recipient = refused ? undefined : data;
  return {
    name: recipient?.name,
    legalId: recipient?.legalId,
    refused,
    failed: !data && !!error && !refused,
    retry: () => {
      refetch().catch(reportError);
    },
  };
}

export function useOfframpTo(restored?: string) {
  const { data } = useQuery<string>({ queryKey: ["offramp", "to"], initialData: restored });
  return data ?? "";
}

export function keyLabel(to: string, currency: OfframpCurrency) {
  if (currency === "BRL") return "Pix";
  if (currency === "COP") return "Bre-B";
  if (!/^\d{22}$/.test(to)) return "Alias";
  return to.startsWith("000") ? "CVU" : "CBU";
}

export const reach = 30_000;

export function useRetainedOrder<T extends { expireAt: number }>(order: T | undefined) {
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
  }, [order]);
  return order && order.expireAt - reach > now ? order : undefined;
}

export type OfframpAttempt = {
  id: string;
  order?: { amount: string; chainId?: number; expireAt: number; nonceKey: Hex; price: string; receiver: Address };
};

export type OfframpUnsure = {
  amount: string;
  attempt: OfframpAttempt;
  currency: OfframpCurrency;
  signed?: number;
  to: string;
  until?: number;
};

export type OfframpRecent = {
  currency: OfframpCurrency;
  date: number;
  name: string;
  to: string;
};

const refresh = 30_000;

export function useOfframpOffered(currency: OfframpCurrency | undefined) {
  const { data, isSuccess, isFetchedAfterMount, isError, refetch } = useQuery({
    queryKey: ["ramp", "providers", "offramp"],
    queryFn: () => getRampProviders(),
    enabled: !!currency,
    staleTime: 0,
  });
  const [last, setLast] = useState(() =>
    currency !== undefined &&
    isSuccess &&
    data.manteca.status === "ACTIVE" &&
    data.manteca.off.currencies.includes(currency)
      ? true
      : undefined,
  );
  const answer =
    currency && isSuccess && isFetchedAfterMount && !(last && data.manteca.status === "NOT_AVAILABLE")
      ? data.manteca.status === "ACTIVE" && data.manteca.off.currencies.includes(currency)
      : undefined;
  if (answer !== undefined && answer !== last) setLast(answer);
  return {
    offered: answer ?? last,
    failed: isError && last === undefined,
    retry: () => {
      refetch().catch(reportError);
    },
  };
}

export function useOfframpQuote(currency: OfframpCurrency | undefined) {
  const { data, error, isPending, dataUpdatedAt, refetch } = useQuery({
    queryKey: ["ramp", "quote", "offramp", "manteca", currency],
    queryFn: () => getRampQuote({ provider: "manteca", currency: currency ?? "ARS", direction: "off" }),
    enabled: !!currency,
    refetchInterval: refresh,
  });
  const sell = data?.quote?.sell;
  const min = data && "min" in data ? data.min : undefined;
  const network = data && "chainId" in data ? data.chainId : undefined;
  return {
    rate: sell ? parseAmount(sell, 18) : undefined,
    minimum: typeof min === "string" ? parseAmount(min, 6) : undefined,
    chainId: typeof network === "number" ? network : undefined,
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

export function format(amount: bigint, language: string, decimals = 6) {
  return Number(formatUnits(amount, decimals)).toLocaleString(language, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

type Offramp = NonNullable<Extract<ActivityItem, { type: "sent" }>["offramp"]>;

export function offrampState({ status }: Offramp) {
  if (status === "COMPLETED") return "completed";
  if (status === "CANCELLED") return "failed";
  return "processing";
}

export function offrampAmount(offramp: Offramp, usdc: number) {
  if (offramp.amount !== undefined || offramp.quote === undefined || offrampState(offramp) !== "processing") {
    return offramp.amount;
  }
  return Math.round(usdc * offramp.quote * 100) / 100;
}
