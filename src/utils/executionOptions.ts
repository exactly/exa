import { queryOptions, skipToken } from "@tanstack/react-query";
import { getAbiItem } from "viem";
import { getLogs } from "viem/actions";

import chain from "@exactly/common/generated/chain";
import { proposalManagerAbi } from "@exactly/common/generated/hooks";

import exaConfig from "./wagmi/exa";

import type { Address } from "viem";

export default function executionOptions(
  chainId: number,
  account?: Address,
  proposalManager?: Address,
  nonce?: bigint,
  since?: bigint,
  exhausted: false | number = false,
) {
  return queryOptions({
    queryKey: ["proposal", "execution", chainId, account, proposalManager, String(nonce), String(since)],
    retry: false,
    meta: { warnError: () => true, ...(chainId === chain.id && { events: ["proposal"] as const }) },
    queryFn:
      account && proposalManager && nonce !== undefined && since !== undefined
        ? async () => {
            const [log] = await getLogs(exaConfig.getClient({ chainId }), {
              address: proposalManager,
              event: getAbiItem({ abi: proposalManagerAbi, name: "ProposalNonceSet" }),
              args: { account, nonce: nonce + 1n },
              fromBlock: since,
              toBlock: "latest",
            });
            return log ? { block: log.blockNumber, executed: !!log.args.executed, hash: log.transactionHash } : null;
          }
        : skipToken,
    refetchInterval: ({ state }) =>
      chainId === chain.id || state.data
        ? false
        : state.dataUpdateCount + state.errorUpdateCount >= 240
          ? exhausted
          : 5000,
  });
}
