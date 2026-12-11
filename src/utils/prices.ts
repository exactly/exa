import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { array, boolean, nullish, object, parse, string } from "valibot";
import {
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  formatUnits,
  getAddress,
  zeroAddress,
} from "viem";
import { arbitrum, base, bsc, mainnet, optimism, polygon } from "viem/chains";
import { useReadContract } from "wagmi";

import alchemyAPIKey from "@exactly/common/alchemyAPIKey";
import chain, { alchemyChains, chains, pricePreviewerAbi, pricePreviewerCode } from "@exactly/common/generated/chain";

import { isStock, marketOpen, type Allowlists } from "./lifi";
import { afterPriority, laneFetch } from "./priority";
import useAllowlists from "./useAllowlists";

export const ranges = { "1D": 24 * 60 * 60, "1W": 7 * 24 * 60 * 60, "1M": 30 * 24 * 60 * 60 } as const;

export function defaultRange(allowlists: Allowlists, token: { address: string; chainId: number }): keyof typeof ranges {
  return isStock(allowlists, token) && !marketOpen() ? "1W" : "1D";
}

export function useHistory(
  token: { address: string; chainId: number; symbol: string },
  range: keyof typeof ranges,
  { count = 289, inverse = false } = {},
) {
  const feed = useFeed(token, inverse);
  const onchain = useReadContract({
    abi: pricePreviewerAbi,
    functionName: "prices",
    code: pricePreviewerCode,
    chainId: token.chainId,
    args: feed ? [feed.address, BigInt(ranges[range] / (count - 1)), BigInt(count)] : undefined,
    query: {
      enabled: !!feed,
      staleTime: 60_000,
      placeholderData: (previous, query) => {
        const args = query?.queryKey[1].args;
        return Array.isArray(args) && args[0] === feed?.address ? previous : undefined;
      },
      retry: (failures, error) =>
        failures < 3 &&
        !(error instanceof ContractFunctionExecutionError && error.cause instanceof ContractFunctionRevertedError),
      meta: {
        dropError: (error) =>
          error instanceof ContractFunctionExecutionError &&
          error.cause instanceof ContractFunctionRevertedError &&
          (error.cause.raw ?? "0x") === "0x" &&
          (!error.cause.reason || error.cause.reason === "execution reverted"),
        warnError: () => true,
      },
      select: ([decimals, updated, prices]) =>
        updated
          ? {
              points: prices.flatMap(({ timestamp, answer }) =>
                timestamp
                  ? [{ timestamp: Number(timestamp) * 1000, value: Number(formatUnits(answer, decimals)) }]
                  : [],
              ),
              updated: Number(updated) * 1000,
            }
          : null,
    },
  });
  const fallback =
    !inverse &&
    (feed === null ||
      (onchain.error instanceof ContractFunctionExecutionError &&
        onchain.error.cause instanceof ContractFunctionRevertedError));
  const alchemy = useQuery({
    queryKey: ["prices", token.chainId, token.address.toLowerCase(), token.symbol, range],
    enabled: fallback,
    staleTime: 60_000,
    placeholderData: keepPreviousData,
    meta: { background: true, warnError: () => true },
    queryFn: async ({ signal }) => {
      await afterPriority(signal);
      const url = alchemyChains.get(token.chainId)?.rpcUrls.alchemy.http[0];
      if (!url || !alchemyAPIKey) return null;
      const now = Math.floor(Date.now() / 1000);
      const response = await laneFetch(`https://api.g.alchemy.com/prices/v1/${alchemyAPIKey}/tokens/historical`, {
        method: "POST",
        signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...(token.address === zeroAddress
            ? { symbol: token.symbol }
            : { network: new URL(url).hostname.split(".")[0], address: token.address }),
          startTime: new Date((now - ranges[range]) * 1000).toISOString(),
          endTime: new Date(now * 1000).toISOString(),
          interval: range === "1D" ? "5m" : "1h",
        }),
      });
      if (response.status === 400 || response.status === 404) return null;
      if (!response.ok) {
        throw Object.assign(new Error(`alchemy prices failed: ${response.status}`), { body: await response.text() });
      }
      const points = parse(
        object({ data: array(object({ timestamp: string(), value: string() })) }),
        await response.json(),
      ).data.map(({ timestamp, value }) => ({ timestamp: new Date(timestamp).getTime(), value: Number(value) }));
      const last = points.at(-1);
      return last ? { points, updated: last.timestamp } : null;
    },
  });
  return fallback ? alchemy : onchain;
}

export function useFeed(token?: { address: string; chainId: number; symbol: string }, inverse = false) {
  const chainId = token?.chainId ?? chain.id;
  const auditor = chains.get(chainId)?.auditor;
  const allowlists = useAllowlists();
  const markets = useReadContract({
    abi: pricePreviewerAbi,
    functionName: "feeds",
    code: pricePreviewerCode,
    chainId,
    args: auditor ? [auditor] : undefined,
    query: { enabled: !!auditor, staleTime: 24 * 60 * 60_000 },
  });
  const feeds = useQuery({
    queryKey: ["feeds", chainId],
    staleTime: 24 * 60 * 60_000,
    gcTime: Infinity,
    meta: { warnError: () => true },
    queryFn: async () => {
      const directory = new Map<number, string>([
        [mainnet.id, "mainnet"],
        [optimism.id, "ethereum-mainnet-optimism-1"],
        [bsc.id, "bsc-mainnet"],
        [polygon.id, "matic-mainnet"],
        [base.id, "ethereum-mainnet-base-1"],
        [arbitrum.id, "ethereum-mainnet-arbitrum-1"],
      ]).get(chainId);
      if (!directory) return {};
      const response = await fetch(`https://reference-data-directory.vercel.app/feeds-${directory}.json`);
      if (response.status !== 200) {
        throw Object.assign(new Error(`feeds failed: ${response.status}`), { body: await response.text() });
      }
      return Object.fromEntries(
        parse(
          array(
            object({
              docs: object({
                assetSubClass: nullish(string()),
                hidden: nullish(boolean()),
                shutdownDate: nullish(string()),
              }),
              ens: nullish(string()),
              path: string(),
              proxyAddress: nullish(string()),
              secondaryProxyAddress: nullish(string()),
              secondaryProxyEns: nullish(string()),
            }),
          ),
          await response.json(),
        )
          .filter(({ docs }) => !docs.hidden && !docs.shutdownDate)
          .flatMap(({ docs, ens, path, proxyAddress, secondaryProxyAddress, secondaryProxyEns }) =>
            [
              [secondaryProxyEns, secondaryProxyAddress],
              [ens, proxyAddress],
              [path, proxyAddress],
            ].flatMap(([name, address]) => {
              const asset = name && (/^(.+)-usd$/.exec(name)?.[1] ?? /^usd-.+$/.exec(name)?.[0]);
              return asset && address
                ? [[asset, { address: getAddress(address), stablecoin: docs.assetSubClass === "Stablecoin" }] as const]
                : [];
            }),
          ),
      );
    },
  });
  if (!token) return null;
  if ((auditor && !markets.isFetched) || !feeds.isFetched) return;
  const symbol = token.symbol.toLowerCase();
  const alias =
    new Map([
      ["usdc.e", "usdc"],
      ["usdt0", "usdt"],
      ["wars", "ars"],
      ["wbtc", "btc"],
      ["weth", "eth"],
    ]).get(symbol) ?? symbol;
  const address = getAddress(token.address);
  const market = markets.data?.find(({ asset }) => asset === address)?.feed;
  if (address !== zeroAddress && !market && !allowlists[chainId]?.has(address.toLowerCase())) return null;
  if (inverse) return feeds.data?.[`usd-${alias}`] ?? null;
  const named = isStock(allowlists, token)
    ? feeds.data?.[`cb${symbol.slice(0, -1)}`]
    : (feeds.data?.[symbol] ?? feeds.data?.[alias]);
  return market ? { address: market, stablecoin: !!named?.stablecoin } : (named ?? null);
}
