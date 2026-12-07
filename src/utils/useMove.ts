import { useMemo } from "react";

import { skipToken, useQuery } from "@tanstack/react-query";
import { encodeEventTopics } from "viem";

import chain, { alchemyChains } from "@exactly/common/generated/chain";
import { proposalManagerAbi } from "@exactly/common/generated/hooks";
import { WAD, withdrawLimit } from "@exactly/lib";

import deployedOptions from "./deployedOptions";
import executionOptions from "./executionOptions";
import { newMessage } from "./intercom";
import { statusOptions } from "./lifi";
import queryClient from "./queryClient";
import reportError from "./reportError";
import useAccount from "./useAccount";
import { useNetworkMarkets } from "./useDeposits";
import useIsBusiness from "./useIsBusiness";
import useKYC from "./useKYC";
import { cardNetworks } from "./useReceiveNetworks";
import exaConfig from "./wagmi/exa";
import waitForCalls from "./waitForCalls";

import type { TFunction } from "i18next";
import type { Address } from "viem";

export type Move = {
  at: number;
  bundle: string;
  chainId: number;
  decimals: number;
  duration: number;
  nonce?: bigint;
  notified?: boolean;
  proposalManager?: Address;
  received: bigint;
  reverted?: boolean;
  since?: bigint;
  symbol: string;
  tool?: string;
};

export default function useMove({ track = false }: { track?: boolean } = {}) {
  const { address: account } = useAccount();
  const { approved } = useKYC();
  const business = useIsBusiness();
  const { markets } = useNetworkMarkets();
  const { data: move } = useQuery<Move | null>({ queryKey: moveKey(account), enabled: !!account });
  useQuery({
    queryKey: ["move", "sent", account, move?.bundle],
    queryFn:
      move && move.nonce === undefined && !move.reverted
        ? async () => {
            const result = await waitForCalls(exaConfig, move.bundle);
            const receipt = result.status === "success" ? result.receipts?.[0] : undefined;
            const log = receipt?.logs.find(({ topics }) => topics[0] === proposed);
            const sent =
              receipt && log?.topics[2]
                ? { nonce: BigInt(log.topics[2]), proposalManager: log.address, since: receipt.blockNumber }
                : { reverted: true };
            queryClient.setQueryData<Move | null>(moveKey(account), (current) =>
              current?.bundle === move.bundle ? { ...current, ...sent } : current,
            );
            return sent;
          }
        : skipToken,
    staleTime: Infinity,
    retry: false,
    meta: { warnError: () => true },
  });
  const execution = executionOptions(
    move?.chainId ?? chain.id,
    account,
    move?.proposalManager,
    move?.nonce,
    move?.since,
  );
  const { data: executed, dataUpdatedAt: executedAt } = useQuery(
    track ? execution : { ...execution, refetchInterval: false },
  );
  const { data: deployed, dataUpdatedAt: checkedAt } = useQuery({
    ...deployedOptions(account, chain.id),
    refetchInterval: ({ state }) =>
      track && move && state.data === false && Date.now() < deadline(move, true) + 60_000 ? 10_000 : false,
  });
  const delivery = statusOptions(
    executed?.executed ? executed.hash : undefined,
    chain.id,
    move?.tool,
    move?.chainId,
    move?.duration,
  );
  const { data: route, dataUpdatedAt: trackedAt } = useQuery(
    track ? delivery : { ...delivery, refetchInterval: false },
  );
  const source = useMemo(() => {
    const targets = markets.get(chain.id) ?? [];
    return [...markets]
      .filter(([chainId]) => !cardNetworks.has(chainId))
      .flatMap(([chainId, network = []]) =>
        network
          .filter(
            ({ floatingDepositAssets, nonCollateral, symbol }) =>
              !nonCollateral && floatingDepositAssets > 0n && targets.some((target) => target.symbol === symbol),
          )
          .map(({ asset, decimals, market, symbol, usdPrice }) => {
            const amount = withdrawLimit(network, market, safeHealth);
            return {
              amount,
              asset,
              chainId,
              decimals,
              market,
              symbol: symbol.slice(3) === "WETH" ? "ETH" : symbol.slice(3),
              token: symbol,
              usd: Number((amount * usdPrice) / 10n ** BigInt(decimals)) / 1e18,
            };
          }),
      )
      .filter(({ usd }) => usd >= 1)
      .sort((a, b) => b.usd - a.usd)[0];
  }, [markets]);
  const refunded = !!move?.reverted || executed?.executed === false || route?.substatus === "REFUNDED"; // cspell:ignore substatus
  const arrived = route?.status === "DONE" && !refunded;
  const now = move ? Math.max(move.at, executedAt, trackedAt, checkedAt) : 0;
  const status = ((): MoveStatus | undefined => {
    if (deployed !== false || !approved || business) return;
    if (!move) return source && "idle";
    if (refunded) return source && "refunded";
    if (route?.status === "FAILED") return "failed";
    if (now > deadline(move, arrived)) return "late";
    return arrived ? "setup" : "moving";
  })();
  const left = move && Math.max(1, Math.ceil((move.at + move.duration * 1000 - now) / 60_000));
  const receiving = arrived && "receiving" in route && "token" in route.receiving ? route.receiving : undefined;
  const received =
    receiving?.amount && receiving.token
      ? { amount: BigInt(receiving.amount), decimals: receiving.token.decimals, symbol: receiving.token.symbol }
      : move && { amount: move.received, decimals: move.decimals, symbol: move.symbol };
  const symbol = move?.symbol ?? source?.symbol ?? "";
  const network = alchemyChains.get(move?.chainId ?? source?.chainId ?? chain.id)?.name ?? "";
  return { arrived, deployed, left, move, network, received, refunded, source, status, symbol };
}

export type MoveStatus = "failed" | "idle" | "late" | "moving" | "refunded" | "setup";

export function moveKey(account?: Address) {
  return ["settings", "move", account] as const;
}

export function moveTitle(t: TFunction, status: MoveStatus, symbol: string, network: string) {
  switch (status) {
    case "idle":
      return t("Use your {{symbol}} on {{network}} with your Exa Card", { symbol, network });
    case "moving":
      return t("Your {{symbol}} is on its way to {{chain}}", { symbol, chain: chain.name });
    case "setup":
      return t("Setting up your account on {{chain}}", { chain: chain.name });
    case "refunded":
      return t("Your {{symbol}} is back on {{network}}", { symbol, network });
    case "late":
      return t("Your move is taking longer than usual");
    case "failed":
      return t("Your move did not finish");
  }
}

export function contactSupport(t: TFunction, account: Address, move: Move) {
  newMessage(
    t(
      "Hi! I moved my {{symbol}} from {{network}} to {{chain}} and it did not finish.\n\nNetwork: {{network}} (chain ID {{chainId}})\nAccount: {{account}}",
      {
        symbol: move.symbol,
        network: alchemyChains.get(move.chainId)?.name,
        chain: chain.name,
        chainId: move.chainId,
        account,
      },
    ),
  ).catch(reportError);
}

function deadline(move: Move, arrived: boolean) {
  return move.at + Math.max(LATE, move.duration * 3000) + (arrived ? SETUP : 0);
}

const LATE = 30 * 60_000;
const SETUP = 15 * 60_000;

const safeHealth = (WAD * 115n) / 100n;
const [proposed] = encodeEventTopics({ abi: proposalManagerAbi, eventName: "Proposed" });
