import { useCallback, useMemo } from "react";

import { skipToken, useMutationState, useQueries, useQuery } from "@tanstack/react-query";
import { readContract } from "@wagmi/core/actions";
import { isAddressEqual, zeroAddress } from "viem";

import chain, { appPreviewerAbi, appPreviewerCode, chains } from "@exactly/common/generated/chain";
import ProposalType, {
  decodeCrossRepayAtMaturity,
  decodeRepayAtMaturity,
  decodeRollDebt,
} from "@exactly/common/ProposalType";

import useAccount from "./useAccount";
import useAsset from "./useAsset";
import { bridgesOptions, tracked } from "./useBridges";
import exa from "./wagmi/exa";

import type { RouteFrom } from "./lifi";
import type { MutationState, UseQueryResult } from "@tanstack/react-query";
import type { Address } from "viem";

export default function usePendingOperations() {
  const { address: exaAccount } = useAccount({ config: exa });
  const { address: account } = useAccount();
  const { data: bridges } = useQuery(bridgesOptions(account));
  const proposals = useQueries({
    queries: chainIds.map((chainId) => ({
      queryKey: ["proposals", exaAccount, chainId],
      queryFn: exaAccount
        ? async () => {
            const { wallet } = await readContract(exa, {
              chainId,
              abi: appPreviewerAbi,
              functionName: "preview",
              code: appPreviewerCode,
              args: [exaAccount, [], { auditor: zeroAddress, previewer: zeroAddress, ratePreviewer: zeroAddress }],
            });
            const { proposalManager, delay } = wallet.proposalManager;
            return wallet.proposals.map((proposal) => ({ ...proposal, chainId, proposalManager, delay }));
          }
        : skipToken,
      gcTime: 0,
      ...(chainId === chain.id ? { meta: { events: ["proposal"] } } : { refetchInterval: 30_000 }),
    })),
    combine: useCallback(
      <T extends { chainId: number; nonce: bigint; proposalManager: Address }>(results: UseQueryResult<T[]>[]) => ({
        data: results
          .flatMap(({ data }) => data ?? [])
          .filter(
            ({ chainId, nonce, proposalManager }) =>
              !bridges?.some(
                ({ fromChain, proposal }) =>
                  fromChain === chainId &&
                  proposal?.nonce === nonce &&
                  isAddressEqual(proposal.proposalManager, proposalManager),
              ),
          ),
        isFetching: results[0]?.isFetching ?? false,
        isPendingOn: (chainId: number) => results[chainIds.indexOf(chainId)]?.isPending ?? false,
        refetch: () => Promise.all(results.map(({ refetch }) => refetch())),
      }),
      [bridges],
    ),
  });

  const submissions = useMutationState<
    MutationState<unknown, Error, { at: number; route: RouteFrom }> & { id: number }
  >({
    filters: { mutationKey: ["bridge", "execute"], exact: true, status: "pending" },
    select: ({ state, mutationId }) => {
      return { ...state, id: mutationId, variables: state.variables as { at: number; route: RouteFrom } };
    },
  });

  const mutations = useMemo(() => {
    // TODO add other pending mutations if needed
    return submissions.filter(({ id }) => !bridges?.some((bridge) => bridge.id === tracked(id)));
  }, [submissions, bridges]);

  const isProcessing = useCallback(
    (maturity: bigint, chainId = chain.id) => {
      return proposals.data.some(({ chainId: proposalChainId, proposal }) => {
        if (proposalChainId !== chainId) return false;
        const { proposalType: type, data } = proposal;
        if (
          type === (ProposalType.RepayAtMaturity as number) ||
          type === (ProposalType.CrossRepayAtMaturity as number)
        ) {
          const decoded =
            type === (ProposalType.RepayAtMaturity as number)
              ? decodeRepayAtMaturity(data)
              : decodeCrossRepayAtMaturity(data);
          return decoded.maturity === maturity;
        }
        if (type === (ProposalType.RollDebt as number)) return decodeRollDebt(data).repayMaturity === maturity;
        return false;
      });
    },
    [proposals.data],
  );

  return {
    count: proposals.data.length + mutations.length,
    isProcessing,
    mutations,
    pending: proposals.data.length + mutations.length + (bridges?.filter(({ result }) => !result).length ?? 0),
    settled: bridges?.filter(({ result }) => result).length ?? 0,
    proposals,
  };
}

const chainIds = [chain.id, ...[...chains.keys()].filter((id) => id !== chain.id)];

export type PendingProposal = ReturnType<typeof usePendingOperations>["proposals"]["data"][number];

export function timingOf({ proposal, delay }: Pick<PendingProposal, "delay" | "proposal">, now: number) {
  const timestamp = Number(proposal.timestamp) * 1000;
  const duration = Number(delay);
  return { timestamp, duration, state: now < timestamp + duration * 1000 ? "pending" : "waiting" } as const;
}

export function useProposalAmount({ chainId, proposal }: Pick<PendingProposal, "chainId" | "proposal">) {
  const { market: asset } = useAsset(proposal.market, chainId);
  const symbol = asset && (asset.symbol.slice(3) === "WETH" ? "ETH" : asset.symbol.slice(3));
  const amount =
    proposal.proposalType === (ProposalType.Redeem as number) && asset && asset.totalFloatingDepositShares > 0n
      ? (proposal.amount * asset.totalFloatingDepositAssets) / asset.totalFloatingDepositShares
      : proposal.amount;
  return { market: asset, symbol, amount };
}
