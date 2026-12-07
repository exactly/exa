import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { AccessibilityInfo } from "react-native";

import { useIsFocused } from "expo-router";

import { queryOptions, useQueries, useQuery } from "@tanstack/react-query";
import { digits, number, object, optional, pipe, safeParse, string, transform } from "valibot";
import { formatUnits } from "viem";

import { alchemyChains } from "@exactly/common/generated/chain";

import executionOptions from "./executionOptions";
import { lifiChainsOptions, statusOptions } from "./lifi";
import networkOptions from "./networkOptions";
import queryClient from "./queryClient";
import reportError from "./reportError";
import useAccount from "./useAccount";

import type { StatusResponse } from "@lifi/sdk";
import type { Address, Hex } from "viem";

export default function useBridges() {
  const { t, i18n } = useTranslation();
  const name = useChainName();
  const { address: account } = useAccount();
  const focused = useIsFocused();
  const { data: bridges = [] } = useQuery(bridgesOptions(account));
  const { data: hidden } = useQuery<boolean>({ queryKey: ["settings", "sensitive"] });
  const open = bridges.filter(({ result }) => !result);
  const now = useNow(open.length > 0);
  const executions = useQueries({
    queries: open.map(({ fromChain, proposal }) =>
      executionOptions(fromChain, account, proposal?.proposalManager, proposal?.nonce, proposal?.since, 60_000),
    ),
    combine: (results) => new Map(open.map(({ id }, index) => [id, results[index]?.data])),
    subscribed: focused,
  });
  const sent = open.flatMap((bridge) => {
    const hash = bridge.proposal ? executions.get(bridge.id)?.hash : bridge.id;
    return hash ? [{ ...bridge, hash }] : [];
  });
  const statuses = useQueries({
    queries: sent.map(({ hash, toChain, tool, fromChain, duration }) =>
      statusOptions(hash, toChain, tool, fromChain, duration, 300_000),
    ),
    combine: (results) => new Map(sent.map(({ id }, index) => [id, results[index]?.data])),
    subscribed: focused,
  });
  const states = bridges.map((bridge) => ({
    ...bridge,
    state: stateOf(bridge, executions.get(bridge.id)?.executed, statuses.get(bridge.id), now),
  }));
  const changes = states
    .filter(({ result, state }) => !result && state !== "pending" && state !== "unknown" && state !== "waiting")
    .map(({ id, state }) => `${id}:${state}`)
    .join(",");
  useEffect(() => {
    if (!account || !changes) return;
    const done = new Set<Hex>();
    const results = new Map<Hex, Pick<Bridge, "amount" | "quoted" | "result" | "toToken">>();
    const settled = new Set<number>();
    for (const { id, state, result, amount, toToken, fromChain, toChain } of states) {
      if (result) continue;
      const key = `${id}:${state}`;
      const received =
        state === "done" || state === "partial" || state === "refunded" ? receivedOf(statuses.get(id)) : undefined;
      const values = {
        amount: hidden
          ? "***"
          : formatAmount(
              received ? { amount: received.amount, toToken: received.token } : { amount, toToken },
              i18n.language,
            ),
        symbol: received?.token.symbol ?? toToken.symbol,
        from: name(fromChain),
        to: name(toChain),
      };
      if ((state === "done" || state === "failed" || state === "late") && !announced.has(key)) {
        announced.add(key);
        AccessibilityInfo.announceForAccessibility(
          state === "done"
            ? t("{{amount}} {{symbol}} arrived on {{to}}", values)
            : state === "failed"
              ? t("{{amount}} {{symbol}} to {{to}} failed", values)
              : t("{{amount}} {{symbol}} from {{from}} is taking longer than usual", values),
        );
      }
      if ((state !== "done" && state !== "failed" && state !== "refunded" && state !== "partial") || applied.has(key)) {
        continue;
      }
      applied.add(key);
      if (state === "done") done.add(id);
      else {
        const { decimals, logoURI, symbol } = received?.token ?? toToken;
        results.set(id, {
          amount: received?.amount ?? amount,
          result: state,
          toToken: { decimals, logoURI, symbol },
          ...(state === "refunded" && !received && { quoted: true }),
        });
      }
      settled.add(fromChain).add(toChain);
    }
    if (done.size === 0 && results.size === 0) return;
    queryClient.setQueryData(bridgesOptions(account).queryKey, (old = []) =>
      old.flatMap((bridge) => {
        if (done.has(bridge.id)) return [];
        const update = results.get(bridge.id);
        return update && !bridge.result ? [{ ...bridge, ...update }] : [bridge];
      }),
    );
    queryClient.invalidateQueries({ queryKey: ["lifi", "balances"] }).catch(reportError);
    for (const id of settled) {
      queryClient.invalidateQueries({ queryKey: networkOptions(account, id).queryKey }).catch(reportError);
    }
  }, [account, changes]); // eslint-disable-line @eslint-react/exhaustive-deps -- runs once per state change
  return {
    bridges: states.flatMap((bridge) => (bridge.state === "done" ? [] : [{ ...bridge, state: bridge.state }])),
    now,
  };
}

export function bridgesOptions(account: Address | undefined) {
  return queryOptions<Bridge[]>({ queryKey: ["bridges", account], enabled: !!account });
}

export function track(account: Address | undefined, bridge: Omit<Bridge, "result" | "timestamp">) {
  if (!account || bridge.fromChain === bridge.toChain) return;
  const {
    proposal,
    toToken: { decimals, logoURI, symbol },
  } = bridge;
  queryClient.setQueryData(bridgesOptions(account).queryKey, (old = []) => [
    ...old.filter((item) => item.id !== bridge.id),
    {
      ...bridge,
      proposal: proposal && { nonce: proposal.nonce, proposalManager: proposal.proposalManager, since: proposal.since },
      toToken: { decimals, logoURI, symbol },
      timestamp: Date.now(),
    },
  ]);
}

export function dismiss(account: Address | undefined, id: Hex) {
  if (!account) return;
  queryClient.setQueryData(bridgesOptions(account).queryKey, (old = []) => old.filter((bridge) => bridge.id !== id));
}

export function refresh() {
  return Promise.all([
    queryClient.refetchQueries({ queryKey: ["lifi", "status"], type: "active" }),
    queryClient.refetchQueries({ queryKey: ["proposal", "execution"], type: "active" }),
  ]);
}

function stateOf(
  { duration, result, timestamp }: Bridge,
  executed: boolean | undefined,
  status: undefined | { status?: string; substatus?: string }, // cspell:ignore substatus
  now: number,
): BridgeState {
  if (result) return result;
  if (executed === false || status?.status === "FAILED") return "failed";
  if (status?.substatus === "REFUNDED") return "refunded";
  if (status?.status === "DONE") return status.substatus === "PARTIAL" ? "partial" : "done";
  if (status?.substatus === "REFUND_IN_PROGRESS") return "refunding";
  const elapsed = now - timestamp;
  if (elapsed > Math.max(unconfirmed, (duration ?? 0) * 3000)) return "unconfirmed";
  if (!duration) return "unknown";
  if (elapsed > duration * 2000) return "late";
  if (status?.substatus === "WAIT_DESTINATION_TRANSACTION") return "waiting";
  if (elapsed > duration * 1000) return "unknown";
  return "pending";
}

export function useChainName() {
  const { data: chains } = useQuery(lifiChainsOptions);
  return (id: number) => chains?.find((item) => item.id === id)?.name ?? alchemyChains.get(id)?.name ?? String(id);
}

export function formatAmount({ amount, toToken }: Pick<Bridge, "amount" | "toToken">, language: string) {
  return Number(formatUnits(amount, toToken.decimals)).toLocaleString(language, { maximumFractionDigits: 4 });
}

function receivedOf(status: StatusResponse | undefined) {
  const result = safeParse(Received, status && "receiving" in status ? status.receiving : undefined);
  return result.success ? result.output : undefined;
}

function useNow(active: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now()); // eslint-disable-line @eslint-react/set-state-in-effect
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

export type Bridge = {
  amount: bigint;
  duration?: number;
  fromChain: number;
  id: Hex;
  proposal?: { nonce: bigint; proposalManager: Address; since: bigint };
  quoted?: boolean;
  receiver?: Address;
  result?: Result;
  timestamp: number;
  toChain: number;
  tool?: string;
  toToken: { decimals: number; logoURI?: string; symbol: string };
  wallet?: boolean;
};

export type Tracked = Bridge & { state: Exclude<BridgeState, "done"> };

export type BridgeState = "done" | "late" | "pending" | "refunding" | "unconfirmed" | "unknown" | "waiting" | Result;

type Result = "failed" | "partial" | "refunded";

const Received = object({
  amount: pipe(string(), digits(), transform<string, bigint>(BigInt)),
  token: object({ decimals: number(), logoURI: optional(string()), symbol: string() }),
});

const announced = new Set<string>();
const applied = new Set<string>();
const unconfirmed = 30 * 60_000;
