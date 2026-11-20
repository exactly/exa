import { queryOptions, skipToken } from "@tanstack/react-query";
import { readContract } from "@wagmi/core/actions";
import { getContractAddress, isAddress, zeroAddress, zeroHash } from "viem";

import {
  allowlists,
  appPreviewerAbi,
  appPreviewerCode,
  appPreviewerDeployedCode,
  chains,
} from "@exactly/common/generated/chain";

import { lifiTokensOptions } from "./lifi";
import queryClient from "./queryClient";
import exaConfig from "./wagmi/exa";

import type { Address } from "viem";

export default function networkOptions(account: Address | undefined, chainId: number) {
  return queryOptions({
    queryKey: ["network", chainId, account],
    queryFn: account
      ? async () => {
          const received = Date.now();
          const tokens = queryClient.getQueryData(lifiTokensOptions.queryKey);
          const previous = queryClient.getQueryData<{ markets?: { logoURI?: string; market: string }[] }>([
            "network",
            chainId,
            account,
          ]);
          const contracts = chains.get(chainId);
          const { wallet, protocol } = await readContract(exaConfig, {
            chainId,
            abi: appPreviewerAbi,
            address: appPreviewerAddress,
            functionName: "preview",
            args: [
              account,
              [
                ...new Set(
                  [
                    ...(allowlists[chainId] ?? []),
                    ...(tokens ?? [])
                      .filter(
                        (token) => (token.chainId as number) === chainId && isAddress(token.address, { strict: false }),
                      )
                      .map(({ address }) => address),
                  ].map((target) => target.toLowerCase() as Address),
                ),
              ],
              contracts
                ? { auditor: contracts.auditor, previewer: contracts.previewer, ratePreviewer: contracts.ratePreviewer }
                : { auditor: zeroAddress, previewer: zeroAddress, ratePreviewer: zeroAddress },
            ],
            stateOverride: [{ address: appPreviewerAddress, code: appPreviewerDeployedCode }],
          });
          return {
            allowlist:
              wallet.proposalManager.proposalManager === zeroAddress
                ? null
                : wallet.allowed.map((target) => target.toLowerCase()),
            collateral: protocol.markets
              .filter(({ isFrozen, nonCollateral }) => !isFrozen && !nonCollateral)
              .flatMap(({ market: { asset, symbol } }) => [
                asset.toLowerCase(),
                ...(symbol === "exaWETH" ? [zeroAddress] : []),
              ]),
            lifi: tokens !== undefined,
            proposalManager: wallet.proposalManager.proposalManager,
            received,
            timestamp: wallet.timestamp,
            balances: Object.fromEntries([
              [zeroAddress, wallet.balance],
              ...protocol.markets.map(({ market: { asset }, balance }) => [asset.toLowerCase(), balance] as const),
            ]) as Record<Address, bigint>,
            ...(contracts && {
              markets: protocol.markets.map(({ market, isFrozen, nonCollateral, balance }) => ({
                ...market,
                balance,
                isCollateral: market.isCollateral && !nonCollateral,
                isFrozen,
                nonCollateral,
                chainId,
                logoURI:
                  tokens?.find(
                    (token) =>
                      !!token.logoURI &&
                      (token.chainId as number) === chainId &&
                      token.address.toLowerCase() === market.asset.toLowerCase(),
                  )?.logoURI ?? previous?.markets?.find(({ market: address }) => address === market.market)?.logoURI,
              })),
              snapshot: protocol.rates.length > 0 ? protocol.rates : undefined,
              floatingAssetsAverage:
                protocol.markets.find(({ market }) => market.market === contracts.marketUSDC)?.floatingAssetsAverage ??
                0n,
            }),
          };
        }
      : skipToken,
    staleTime: 10_000,
    gcTime: Infinity,
    refetchInterval: ({ state }) => (state.status === "error" ? 60_000 : false),
    meta: { events: ["activity", "card", "pay", "proposal"], reportOnce: true, rerun: true },
  });
}

const appPreviewerAddress = getContractAddress({
  bytecode: appPreviewerCode,
  from: zeroAddress,
  opcode: "CREATE2",
  salt: zeroHash,
});

export function refreshNetworks() {
  return queryClient.invalidateQueries({
    queryKey: ["network"],
    refetchType: "active",
    predicate: ({ queryKey }) => chains.has(Number(queryKey[1])),
  });
}

export function marketWETH(chainId: number) {
  return chains.get(chainId)?.marketWETH;
}

export function network(chainId: number) {
  const found = chains.get(chainId);
  if (!found) throw new Error(`unknown network ${chainId}`);
  return found;
}
