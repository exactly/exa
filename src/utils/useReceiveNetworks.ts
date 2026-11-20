import { useMemo } from "react";

import { queryOptions, skipToken, useQueries, useQuery } from "@tanstack/react-query";
import { getBytecode } from "@wagmi/core/actions";
import { arbitrum, base, bsc, mainnet, polygon } from "viem/chains";

import chain, { alchemyChains, chains } from "@exactly/common/generated/chain";

import { lifiChainsOptions } from "./lifi";
import exaConfig from "./wagmi/exa";

import type { Credential } from "@exactly/common/validation";

export default function useReceiveNetworks(ids: { has: (id: number) => boolean }) {
  const { data: lifiChains } = useQuery(lifiChainsOptions);
  const candidates = useMemo(() => {
    const supported = (lifiChains ?? []).filter(
      (c) =>
        c.id !== chain.id &&
        c.mainnet &&
        ids.has(c.id) &&
        alchemyChains.get(c.id)?.smartAccount &&
        !alchemyChains.get(c.id)?.testnet,
    );
    return [
      ...pinned.flatMap((id) => supported.find((c) => c.id === id) ?? []),
      ...supported.filter(({ id }) => !pinned.includes(id)).sort((a, b) => a.name.localeCompare(b.name)),
    ];
  }, [lifiChains, ids]);
  const { deployable, isPending } = useDeployable(candidates.map(({ id }) => id));
  return {
    networks: candidates.filter(({ id }) => deployable.has(id)),
    isPending: !lifiChains || isPending,
  };
}

export function useDeployable(ids: readonly number[]) {
  const { data: credential } = useQuery<Credential>({ queryKey: ["credential"] });
  return useQueries({
    queries: ids.map((id) =>
      queryOptions({
        queryKey: ["factory", credential?.factory, id],
        queryFn: credential
          ? async () => !!(await getBytecode(exaConfig, { address: credential.factory, chainId: id }))
          : skipToken,
        staleTime: (query) => (query.state.data ? Infinity : 24 * 60 * 60 * 1000),
        gcTime: Infinity,
        retry: false,
      }),
    ),
    combine: (results) => ({
      deployable: new Set(ids.filter((_, index) => results[index]?.data)),
      isPending: results.some(({ isLoading }) => isLoading),
    }),
  });
}

export function useCardNetworks() {
  const { deployable, isPending } = useDeployable(remotes);
  return { networks: new Set([chain.id, ...deployable]), isPending };
}

const remotes = [...chains.keys()].filter((id) => id !== chain.id);

const pinned: number[] = [mainnet.id, base.id, arbitrum.id, polygon.id, bsc.id];
