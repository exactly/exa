import { queryOptions, skipToken } from "@tanstack/react-query";
import { createPublicClient, fallback, getAddress, http } from "viem";
import { anvil, mainnet } from "viem/chains";
import { normalize, toCoinType } from "viem/ens";

import alchemyAPIKey from "@exactly/common/alchemyAPIKey";
import chain, { alchemyChains } from "@exactly/common/generated/chain";
import multicall3 from "@exactly/common/multicall3";

export default function ensOptions(name: string | undefined, chainId: number) {
  return queryOptions({
    queryKey: ["ens", name, chainId],
    queryFn: name
      ? chain.id === anvil.id
        ? () => null
        : async () => {
            const address =
              (await client.getEnsAddress({ name, coinType: toCoinType(chainId) })) ??
              (await client.getEnsAddress({ name }));
            return address && getAddress(address);
          }
      : skipToken,
    meta: { warnError: () => true },
    retry: false,
    staleTime: 60_000,
  });
}

export function ensName(input: string) {
  const value = input.trim();
  if (!value.includes(".")) return;
  try {
    return normalize(value);
  } catch {} // eslint-disable-line no-empty -- rejects malformed names
}

const alchemyURL = alchemyChains.get(mainnet.id)?.rpcUrls.alchemy.http[0];
export const client = createPublicClient({
  chain: mainnet,
  transport: alchemyURL ? fallback([multicall3(http(`${alchemyURL}/${alchemyAPIKey}`)), http()]) : http(),
});
