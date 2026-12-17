import { queryOptions, skipToken } from "@tanstack/react-query";
import { encodeFunctionData, getAbiItem, isAddressEqual } from "viem";
import { getLogs, getTransaction } from "viem/actions";

import chain from "@exactly/common/generated/chain";
import { exaPluginAbi, marketAbi, proposalManagerAbi } from "@exactly/common/generated/hooks";

import { marketWETH } from "./networkOptions";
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
            const client = exaConfig.getClient({ chainId });
            const [log] = await getLogs(client, {
              address: proposalManager,
              event: getAbiItem({ abi: proposalManagerAbi, name: "ProposalNonceSet" }),
              args: { account, nonce: nonce + 1n },
              fromBlock: since,
              toBlock: "latest",
            });
            if (!log) return null;
            if (log.args.executed) return { executed: true, hash: log.transactionHash };
            const market = marketWETH(chainId);
            if (market) {
              const withdraws = await getLogs(client, {
                address: market,
                event: getAbiItem({ abi: marketAbi, name: "Withdraw" }),
                args: { owner: account },
                fromBlock: since,
                toBlock: log.blockNumber,
              });
              const execution = encodeFunctionData({
                abi: exaPluginAbi,
                functionName: "executeProposal",
                args: [nonce],
              });
              for (const { transactionHash } of withdraws) {
                const { input, to } = await getTransaction(client, { hash: transactionHash });
                if (to && isAddressEqual(to, account) && input.startsWith(execution)) {
                  return { executed: true, hash: transactionHash };
                }
              }
            }
            return { executed: false, hash: log.transactionHash };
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
