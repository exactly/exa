import { queryOptions, skipToken } from "@tanstack/react-query";
import { createPublicClient, fallback, getAddress, http, isAddress, isAddressEqual } from "viem";
import { anvil, mainnet } from "viem/chains";
import { normalize, toCoinType } from "viem/ens";

import alchemyAPIKey from "@exactly/common/alchemyAPIKey";
import chain, { alchemyChains } from "@exactly/common/generated/chain";
import shortenHex from "@exactly/common/shortenHex";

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

export function ensNameOptions(address: null | string | undefined, chainId: number) {
  return queryOptions({
    queryKey: ["ens", "primary", address, chainId],
    queryFn:
      address && isAddress(address, { strict: false }) && chainId >= 0 && chainId < 2 ** 31
        ? chain.id === anvil.id
          ? () => null
          : async () => {
              const coinType = toCoinType(chainId);
              if (coinType === 60n) return checked(await client.getEnsName({ address }));
              const name = await client.getEnsName({ address, coinType }).catch(() => null);
              if (name) return checked(name);
              const primary = checked(await client.getEnsName({ address }));
              if (!primary) return null;
              const resolved = await client.getEnsAddress({ name: primary, coinType });
              return !resolved || isAddressEqual(resolved, address) ? primary : null;
            }
        : skipToken,
    meta: { warnError: () => true },
    retry: false,
    staleTime: ({ state }) => (state.data ? 600_000 : 60_000),
  });
}

function checked(name: null | string) {
  return name && ensName(name) === name ? name : null;
}

export function ensLabel(address: string, name?: null | string, start?: number, end?: number) {
  const short = shortenHex(address, start, end);
  return name ? `${name}, ${short}` : short;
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
  batch: { multicall: true },
  chain: mainnet,
  transport: alchemyURL && alchemyAPIKey ? fallback([http(`${alchemyURL}/${alchemyAPIKey}`), http()]) : http(),
});
