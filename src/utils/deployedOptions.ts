import { getEntryPoint } from "@aa-sdk/core";
import { queryOptions, skipToken } from "@tanstack/react-query";
import { getBytecode, readContract } from "@wagmi/core/actions";

import chain, { alchemyChains } from "@exactly/common/generated/chain";

import queryClient from "./queryClient";
import exaConfig from "./wagmi/exa";

import type { TFunction } from "i18next";
import type { Address } from "viem";

export default function deployedOptions(address: Address | undefined, chainId: number | undefined) {
  return queryOptions({
    queryKey: ["deployed", address, chainId],
    queryFn:
      address !== undefined && chainId !== undefined
        ? async () => !!(await getBytecode(exaConfig, { address, chainId }))
        : skipToken,
    staleTime: (query) => (query.state.data ? Infinity : 0),
    gcTime: Infinity,
  });
}

export function stakedOptions(factory: Address | undefined, chainId: number | undefined) {
  return queryOptions({
    queryKey: ["staked", factory, chainId],
    queryFn:
      factory !== undefined && chainId !== undefined && alchemyChains.get(chainId)?.smartAccount
        ? async () => {
            const target = alchemyChains.get(chainId);
            if (!target?.smartAccount) throw new Error("unsupported chain");
            const { address, abi } = getEntryPoint(target);
            const { staked } = await readContract(exaConfig, {
              address,
              abi,
              functionName: "getDepositInfo",
              args: [factory],
              chainId,
            });
            return staked;
          }
        : skipToken,
  });
}

export function isUnsupported(chainId: number, deployedChains: Map<number, boolean>) {
  return chainId !== chain.id && (!alchemyChains.get(chainId)?.smartAccount || deployedChains.get(chainId) === false);
}

export function revalidateUnsupported() {
  return queryClient.invalidateQueries({ queryKey: ["deployed"], predicate: (query) => query.state.data === false });
}

export function deploymentMessage(t: TFunction, account: Address, chainId: number) {
  return t(
    "Hi! My account isn't set up on {{network}} yet, so I can't use my funds there.\n\nNetwork: {{network}} (chain ID {{chainId}})\nAccount: {{account}}",
    { network: alchemyChains.get(chainId)?.name ?? chainId, chainId, account },
  );
}
