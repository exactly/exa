import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { AccessibilityInfo } from "react-native";

import { useIsFocused } from "expo-router";

import { toast } from "@tamagui/toast";

import { continueTrace } from "@sentry/browser";
import { startInactiveSpan } from "@sentry/react-native";
import { queryOptions, skipToken, useQueries, useQuery } from "@tanstack/react-query";
import { getCallsStatus } from "@wagmi/core/actions";
import { digits, number, object, optional, pipe, safeParse, string, transform } from "valibot";
import { BaseError, ContractFunctionRevertedError, decodeErrorResult, formatUnits, isHex, stringToHex } from "viem";
import { getBlock, getCallsStatus as getTransactions, simulateContract } from "viem/actions";

import { alchemyChains } from "@exactly/common/generated/chain";
import {
  auditorAbi,
  exaPluginAbi,
  marketAbi,
  proposalManagerAbi,
  upgradeableModularAccountAbi,
} from "@exactly/common/generated/hooks";

import decodeProposal from "./decodeProposal";
import executionOptions from "./executionOptions";
import { lifiChainsOptions, statusOptions } from "./lifi";
import networkOptions from "./networkOptions";
import queryClient from "./queryClient";
import reportError from "./reportError";
import useAccount from "./useAccount";
import exa from "./wagmi/exa";
import ownerConfig from "./wagmi/owner";
import { publicClient } from "./waitForCalls";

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
  const calls = useQueries({
    queries: open.map(({ bundle, manager, wallet }) =>
      queryOptions({
        queryKey: ["calls", bundle, account, manager],
        retry: false,
        meta: { reportOnce: true },
        queryFn: bundle
          ? async () => {
              const config = wallet ? ownerConfig : exa;
              const client = publicClient(config, bundle);
              const { receipts, status } = await (client
                ? getTransactions(client, { id: bundle })
                : getCallsStatus(config, { id: bundle }));
              const proposal =
                status === "success" && manager && account
                  ? receipts?.map((receipt) => decodeProposal(receipt, account, manager)).find(Boolean)
                  : undefined;
              if (proposal) {
                const { nonce, proposalManager, since } = proposal;
                queryClient.setQueryData(bridgesOptions(account).queryKey, (old = []) =>
                  old.map((item) =>
                    item.bundle === bundle ? { ...item, proposal: { nonce, proposalManager, since } } : item,
                  ),
                );
              }
              return {
                failed: status === "failure",
                hash: status === "success" ? receipts?.at(-1)?.transactionHash : undefined,
              };
            }
          : skipToken,
        refetchInterval: ({ state }) => (state.data?.failed || state.data?.hash ? false : 10_000),
      }),
    ),
    combine: (results) => new Map(open.map(({ id }, index) => [id, results[index]?.data])),
    subscribed: focused,
  });
  const sent = open.flatMap((bridge) => {
    const hash = bridge.proposal
      ? executions.get(bridge.id)?.hash
      : bridge.bundle
        ? calls.get(bridge.id)?.hash
        : bridge.id;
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
    state: stateOf(
      bridge,
      calls.get(bridge.id)?.failed ? false : executions.get(bridge.id)?.executed,
      statuses.get(bridge.id),
      now,
    ),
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
    for (const { id, state, result, amount, toToken, fromChain, toChain, tool, trace } of states) {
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
        const message =
          state === "done"
            ? received
              ? t("{{amount}} {{symbol}} arrived on {{to}}", values)
              : t("Transfer arrived on {{to}}", values)
            : state === "failed"
              ? t("{{amount}} {{symbol}} to {{to}} failed", values)
              : t("{{amount}} {{symbol}} from {{from}} is taking longer than usual", values);
        AccessibilityInfo.announceForAccessibility(message);
        if (state === "done") toast.success(message, { duration: 3000 });
      }
      if ((state !== "done" && state !== "failed" && state !== "refunded" && state !== "partial") || applied.has(key)) {
        continue;
      }
      applied.add(key);
      if (trace) {
        continueTrace({ sentryTrace: trace.parent, baggage: trace.baggage }, () =>
          startInactiveSpan({
            name: "bridge.arrival",
            op: "bridge.arrival",
            startTime: trace.start,
            attributes: {
              "bridge.state": state,
              "bridge.provider": tool,
              "bridge.to": toChain,
              "bridge.seen.delay": received?.timestamp && Date.now() - received.timestamp * 1000,
            },
          })
            .setStatus(state === "done" || state === "partial" ? { code: 1 } : { code: 2, message: "internal_error" })
            .end(received?.timestamp && Math.max(received.timestamp * 1000, trace.start)),
        );
      }
      if (state === "done") done.add(id);
      else {
        const { decimals, logoURI, symbol } = received?.token ?? toToken;
        results.set(id, {
          amount: received?.amount ?? amount,
          result: state,
          toToken: { decimals, logoURI, symbol, ...(received?.chainId !== undefined && { chainId: received.chainId }) },
          ...(!received && state !== "failed" && { quoted: true }),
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
  const { data: watched = [] } = useQuery(executionsOptions(account));
  const outcomes = useQueries({
    queries: watched.map(({ chainId, proposal: { nonce, proposalManager, since } }) =>
      executionOptions(chainId, account, proposalManager, nonce, since, 60_000),
    ),
    combine: (results) => results.map(({ data }) => data),
    subscribed: focused,
  });
  const executed = watched.flatMap(({ trace }, index) => (outcomes[index] ? [trace.parent] : [])).join(",");
  useEffect(() => {
    if (!account || !executed) return;
    for (const [index, { chainId, proposal, trace, type }] of watched.entries()) {
      const outcome = outcomes[index];
      if (!outcome || observed.has(trace.parent)) continue;
      observed.add(trace.parent);
      const client = exa.getClient({ chainId });
      const { block } = outcome;
      Promise.all([
        getBlock(client, { blockNumber: block }).then(
          ({ timestamp }) => Number(timestamp) * 1000,
          () => undefined,
        ),
        outcome.executed
          ? undefined
          : simulateContract(client, {
              account,
              address: account,
              abi: executionAbi,
              functionName: "executeProposal",
              args: [proposal.nonce],
              blockNumber: block - 1n,
            }).then(() => "skipped", revertOf),
      ])
        .then(([time, failure]) => {
          continueTrace({ sentryTrace: trace.parent, baggage: trace.baggage }, () =>
            startInactiveSpan({
              name: "proposal.execution",
              op: "proposal.execution",
              startTime: trace.start,
              attributes: {
                "proposal.type": type,
                "proposal.failure": failure,
                "proposal.seen.delay": time && Date.now() - time,
              },
            })
              .setStatus(outcome.executed ? { code: 1 } : { code: 2, message: "internal_error" })
              .end(time && Math.min(Math.max(time, trace.start), Date.now())),
          );
          queryClient.setQueryData(executionsOptions(account).queryKey, (old = []) =>
            old.filter((item) => item.trace.parent !== trace.parent),
          );
        })
        .catch(reportError);
    }
  }, [account, executed]); // eslint-disable-line @eslint-react/exhaustive-deps -- runs once per execution
  return {
    bridges: states.flatMap((bridge) => (bridge.state === "done" ? [] : [{ ...bridge, state: bridge.state }])),
    now,
  };
}

export function bridgesOptions(account: Address | undefined) {
  return queryOptions<Bridge[]>({ queryKey: ["bridges", account], enabled: !!account });
}

export function executionsOptions(account: Address | undefined) {
  return queryOptions<Execution[]>({ queryKey: ["executions", account], enabled: !!account });
}

export function watch(account: Address | undefined, execution: Execution) {
  if (!account) return;
  queryClient.setQueryData(executionsOptions(account).queryKey, (old = []) => [
    ...old.filter(({ trace }) => trace.parent !== execution.trace.parent && Date.now() - trace.start < 7 * 86_400_000),
    execution,
  ]);
}

export function track(
  account: Address | undefined,
  bridge: Omit<Bridge, "result" | "timestamp">,
  { replaces, submission, trace }: { replaces?: Hex; submission?: number; trace?: Bridge["trace"] } = {},
) {
  if (!account || bridge.fromChain === bridge.toChain) return;
  if (submission !== undefined) submissions.set(submission, bridge.id);
  const {
    proposal,
    toToken: { decimals, logoURI, symbol },
  } = bridge;
  queryClient.setQueryData(bridgesOptions(account).queryKey, (old = []) => [
    ...old.filter((item) => item.id !== bridge.id && item.id !== replaces),
    {
      ...bridge,
      proposal: proposal && { nonce: proposal.nonce, proposalManager: proposal.proposalManager, since: proposal.since },
      toToken: { decimals, logoURI, symbol },
      timestamp: Date.now(),
      trace: trace ?? old.find((item) => item.id === bridge.id || item.id === replaces)?.trace,
    },
  ]);
}

export function bundleId(bundle: string) {
  return isHex(bundle) ? bundle : stringToHex(bundle);
}

export function tracked(submission: number) {
  return submissions.get(submission);
}

export function dismiss(account: Address | undefined, id: Hex) {
  if (!account) return;
  queryClient.setQueryData(bridgesOptions(account).queryKey, (old = []) => old.filter((bridge) => bridge.id !== id));
}

export function fail(account: Address | undefined, id: Hex) {
  if (!account) return;
  queryClient.setQueryData(bridgesOptions(account).queryKey, (old = []) =>
    old.map((bridge) => (bridge.id === id ? { ...bridge, result: "failed" } : bridge)),
  );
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
  if (elapsed > Math.max(unconfirmed, (duration ?? 0) * 3000)) {
    return status?.status === "PENDING" ? "late" : "unconfirmed";
  }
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
  const value = Number(formatUnits(amount, toToken.decimals));
  return value.toLocaleString(
    language,
    value > 0 && value < 0.000_05 ? { maximumSignificantDigits: 2 } : { maximumFractionDigits: 4 },
  );
}

function revertOf(error: unknown) {
  const revert =
    error instanceof BaseError ? error.walk((cause) => cause instanceof ContractFunctionRevertedError) : null;
  if (!(revert instanceof ContractFunctionRevertedError)) return "unknown";
  const { data, reason, signature } = revert;
  if (data?.errorName === "WrappedError") {
    try {
      return `WrappedError:${decodeErrorResult({ abi: executionAbi, data: data.args?.[2] as Hex }).errorName}`;
    } catch {
      return "WrappedError";
    }
  }
  return data?.errorName ?? reason ?? signature ?? "unknown";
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
  bundle?: string;
  duration?: number;
  fromChain: number;
  id: Hex;
  manager?: Address;
  proposal?: { nonce: bigint; proposalManager: Address; since: bigint };
  quoted?: boolean;
  receiver?: string;
  result?: Result;
  timestamp: number;
  toChain: number;
  tool?: string;
  toToken: { chainId?: number; decimals: number; logoURI?: string; symbol: string };
  trace?: { baggage?: string; parent: string; start: number };
  wallet?: boolean;
};

export type Execution = {
  chainId: number;
  proposal: { nonce: bigint; proposalManager: Address; since: bigint };
  trace: { baggage?: string; parent: string; start: number };
  type?: string;
};

export type Tracked = Bridge & { state: Exclude<BridgeState, "done"> };

export type BridgeState = "done" | "late" | "pending" | "refunding" | "unconfirmed" | "unknown" | "waiting" | Result;

type Result = "failed" | "partial" | "refunded";

const Received = object({
  amount: pipe(string(), digits(), transform<string, bigint>(BigInt)),
  chainId: optional(number()),
  timestamp: optional(number()),
  token: object({ decimals: number(), logoURI: optional(string()), symbol: string() }),
});

const executionAbi = [
  ...exaPluginAbi,
  ...upgradeableModularAccountAbi,
  ...proposalManagerAbi,
  ...auditorAbi,
  ...marketAbi,
  { type: "error", name: "ExpiredTransaction", inputs: [] },
  { type: "error", name: "InsufficientAmountOut", inputs: [] },
  {
    type: "error",
    name: "MinimalOutputBalanceViolation",
    inputs: [
      { name: "token", type: "address" },
      { name: "amount", type: "uint256" },
    ],
  },
  {
    type: "error",
    name: "WrappedError",
    inputs: [
      { name: "target", type: "address" },
      { name: "selector", type: "bytes4" },
      { name: "reason", type: "bytes" },
      { name: "details", type: "bytes" },
    ],
  },
] as const;
const observed = new Set<string>();
const announced = new Set<string>();
const submissions = new Map<number, Hex>();
const applied = new Set<string>();
const unconfirmed = 30 * 60_000;
