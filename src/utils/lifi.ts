import { AppState } from "react-native";

import {
  ChainType,
  config,
  createConfig as createLifiConfig,
  EVM,
  getChains,
  getQuote,
  getStatus,
  getToken,
  getTokens,
  getTools,
  HTTPError,
  SDKError,
  type ChainId,
  type Estimate,
  type ExtendedChain,
  type Token,
  type TokenAmount,
} from "@lifi/sdk";
import { base58, bech32, bech32m, createBase58check } from "@scure/base";
import { experimental_createQueryPersister as createQueryPersister } from "@tanstack/query-persist-client-core";
import { queryOptions, skipToken, experimental_streamedQuery as streamedQuery } from "@tanstack/react-query";
import {
  array,
  assert,
  check,
  decimal,
  digits,
  nullish,
  number,
  object,
  optional,
  parse,
  pipe,
  regex,
  safeParse,
  string,
  transform,
  trim,
  union,
  type GenericSchema,
} from "valibot";
import {
  createPublicClient,
  encodeDeployData,
  encodeFunctionData,
  erc20Abi,
  fallback,
  formatUnits,
  getAddress,
  http,
  HttpRequestError,
  isAddressEqual,
  multicall3Abi,
  parseAbi,
  sha256,
  zeroAddress,
  type Address,
} from "viem";
import { anvil, base } from "viem/chains";

import alchemyAPIKey from "@exactly/common/alchemyAPIKey";
import chain, {
  alchemyChains,
  allowlists as allowlisted,
  auditorAddress,
  exaAddress,
  exaPreviewerAbi,
  exaPreviewerCode,
  lifiURL,
  marketUSDCAddress,
  marketWETHAddress,
  mockSwapperAbi,
  proposalManagerAddress,
  chains as protocols,
  swapperAddress,
} from "@exactly/common/generated/chain";
import { Address as AddressSchema, Hex } from "@exactly/common/validation";
import { WAD } from "@exactly/lib";

import adaptiveFetch from "./adaptiveFetch";
import publicClient from "./publicClient";
import queryClient, { cacheStorage, isServer } from "./queryClient";
import reportError, { classifyError } from "./reportError";
import release from "../generated/release";

export const chainTypes = [ChainType.EVM, ChainType.MVM, ChainType.SVM, ChainType.TVM, ChainType.UTXO]; // cspell:ignore UTXO

export const lifiChainsOptions = queryOptions({
  queryKey: ["lifi", "chains"],
  staleTime: Infinity,
  gcTime: Infinity,
  enabled: !!lifiURL,
  queryFn: async () => {
    if (!lifiURL) return [];
    ensureConfig();
    return getChains({ chainTypes });
  },
});

export const reachOptions = queryOptions({
  queryKey: ["lifi", "reach"],
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: async () => {
    if (!lifiURL) return { [chain.id]: [chain.id] };
    ensureConfig();
    const { bridges } = await getTools();
    const reach = new Map<number, Set<number>>([[chain.id, new Set([chain.id])]]);
    for (const { supportedChains } of bridges) {
      for (const { fromChainId, toChainId } of supportedChains) {
        reach.set(fromChainId, (reach.get(fromChainId) ?? new Set([fromChainId])).add(toChainId));
      }
    }
    return Object.fromEntries([...reach].map(([id, ids]) => [id, [...ids]]));
  },
});

export const priceAge = 5 * 60_000;

const tokenCache = createQueryPersister({
  storage: lifiURL && chain.id !== anvil.id && !isServer ? cacheStorage : undefined,
  buster: release,
  prefix: `lifi-${chain.id}`,
  serialize: (query) => ((query.state.data as TokenList).partial ? "" : JSON.stringify(query)),
});

export const lifiTokensOptions = queryOptions({
  queryKey: ["lifi", "tokens"],
  staleTime: Infinity,
  gcTime: Infinity,
  retry: 3,
  persister: tokenCache.persisterFn,
  select: ({ tokens }: TokenList) => tokens,
  queryFn: async (): Promise<TokenList> => {
    const at = Date.now();
    if (!lifiURL) {
      if (!exaPreviewerCode) throw new Error("missing exa previewer code");
      const markets = await publicClient.readContract({
        abi: exaPreviewerAbi,
        functionName: "markets",
        code: encodeDeployData({
          abi: exaPreviewerAbi,
          bytecode: exaPreviewerCode,
          args: [auditorAddress, marketUSDCAddress, proposalManagerAddress],
        }),
      });
      return { at, complete: [chain.id], partial: false, tokens: marketTokens(markets), unlisted: [] };
    }
    ensureConfig();
    const home = [...protocols.keys()];
    const [top, full] = await Promise.all([
      getTokens({ chainTypes, orderBy: "volumeUSD24H", limit: topTokens }),
      getTokens({ chains: home as ChainId[], orderBy: "volumeUSD24H" }),
    ]);
    const lists = { ...top.tokens, ...full.tokens };
    if (!lists[chain.id]?.length) throw new Error("missing destination tokens");
    const complete = Object.entries(lists).flatMap(([id, { length }]) =>
      home.includes(Number(id)) || length < topTokens ? [Number(id)] : [],
    );
    const missing = await Promise.all(
      Object.entries(lists).flatMap(([id, listed]) =>
        complete.includes(Number(id))
          ? []
          : (allowlisted[id] ?? [])
              .filter((target) => !listed.some(({ address }) => address.toLowerCase() === target.toLowerCase()))
              .map((target) => queryClient.fetchQuery(listingOptions(Number(id), target)).catch(() => undefined)),
      ),
    );
    return {
      at,
      complete,
      partial: missing.includes(undefined),
      tokens: slim([...Object.values(lists).flat(), ...missing.filter((token) => !!token)]),
      unlisted: [],
    };
  },
});

export function networkTokensOptions(chainId?: number) {
  return queryOptions({
    queryKey: ["lifi", "network", chainId],
    staleTime: Infinity,
    gcTime: chainId === undefined ? 5 * 60_000 : Infinity,
    retry: 3,
    queryFn: async () => {
      ensureConfig();
      const list = await queryClient.fetchQuery(lifiTokensOptions);
      if (!lifiURL) return list.tokens;
      if (chainId !== undefined && list.complete.includes(chainId)) {
        return list.tokens.filter((token) => (token.chainId as number) === chainId);
      }
      const { tokens } = await getTokens({
        chainTypes,
        chains: chainId === undefined ? undefined : [chainId as ChainId],
        orderBy: "volumeUSD24H",
      });
      return slim(Object.values(tokens).flat());
    },
  });
}

export function tokenOptions(chainId: number, address: string | undefined) {
  return queryOptions({
    queryKey: ["lifi", "token", chainId, address?.toLowerCase()],
    staleTime: Infinity,
    retry: false,
    initialData: () => {
      const list = queryClient.getQueryData(lifiTokensOptions.queryKey);
      return address && list ? tokenIndex(list).get(tokenKey(chainId, address)) : undefined;
    },
    queryFn: address
      ? async () => {
          const list = await queryClient.fetchQuery(lifiTokensOptions);
          return (
            tokenIndex(list).get(tokenKey(chainId, address)) ??
            (list.complete.includes(chainId) ? null : queryClient.fetchQuery(listingOptions(chainId, address)))
          );
        }
      : skipToken,
  });
}

export function statsOptions(chainId: number, address: string) {
  return queryOptions({
    queryKey: ["lifi", "stats", chainId, address.toLowerCase()],
    staleTime: priceAge,
    meta: { reportOnce: true },
    queryFn: async () => {
      ensureConfig();
      return parse(
        object({
          priceUSD: nullish(string()),
          marketCapUSD: nullish(number()),
          volumeUSD24H: nullish(number()),
          fdvUSD: nullish(number()),
        }),
        lifiURL ? await getToken(chainId as ChainId, address) : {},
      );
    },
  });
}

export function isStock(allowlists: Allowlists, { address, chainId }: { address: string; chainId: number }) {
  return (
    chainId === base.id &&
    address.slice(0, 5).toLowerCase() === "0xb20" &&
    !!allowlists[base.id]?.has(address.toLowerCase())
  );
}

export const stockAbi = parseAbi(["function multiplier() view returns (uint256)"]);

export function toShares(amount: bigint, decimals: number, multiplier?: bigint) {
  return multiplier === undefined
    ? undefined
    : Math.round(Number(formatUnits((amount * multiplier) / WAD, decimals)) * 1e4) / 1e4;
}

export function marketOpen() {
  const now = new Date();
  const weekday = weekdays.format(now);
  const evening = Number(hours.format(now)) >= 20;
  return weekday === "Sun" ? evening : weekday === "Fri" ? !evening : weekday !== "Sat";
}

export const restrictedCountries = new Set(["AU", "CA", "GB", "SG", "US"]);

export function isRestricted(
  country: string | undefined,
  allowlists: Allowlists,
  token: { address: string; chainId: number },
) {
  return restrictedCountries.has(country ?? "") && isStock(allowlists, token);
}

export type HeldToken = TokenAmount & { at: number };

export function balancesOptions(account: Address | undefined) {
  return queryOptions({
    queryKey: ["lifi", "balances", account],
    staleTime: 30_000,
    gcTime: isServer ? Infinity : 60_000,
    enabled: !!account && !!lifiURL,
    meta: { events: ["activity", "card"] },
    queryFn: streamedQuery({
      refetchMode: "append",
      initialValue: {} as Record<number, HeldToken[]>,
      reducer: (balances, chunk: Record<number, HeldToken[]>) =>
        Object.fromEntries(Object.entries({ ...balances, ...chunk }).filter(([, tokens]) => tokens.length > 0)),
      async *streamFn({ queryKey, signal }) {
        if (!account) return;
        ensureConfig();
        const [chains, list] = await Promise.all([config.getChains(), queryClient.fetchQuery(lifiTokensOptions)]);
        const { at: listAt } = list;
        const known = tokenIndex(list);
        const found: Pick<TokenList, "complete" | "tokens" | "unlisted"> = { complete: [], tokens: [], unlisted: [] };
        const fresh = Date.now() - listAt <= priceAge;
        const saved = queryClient.getQueryData<Record<number, HeldToken[]>>(queryKey);
        const repricing: Promise<Record<number, HeldToken[]> | undefined>[] = [];
        for await (const [id, holdings, at, listed] of getWalletBalances(account, list, chains, signal)) {
          const extra = new Map(listed?.map((token) => [tokenKey(id, token.address), token]));
          const priced = ({ address }: { address: string }) =>
            fresh && (known.has(tokenKey(id, address)) || extra.has(tokenKey(id, address)));
          if (listed) {
            const keys = holdings.map(({ address }) => tokenKey(id, address)).filter((key) => !known.has(key));
            found.unlisted.push(...keys.filter((key) => !extra.has(key)));
            if (unsupported.has(id)) found.complete.push(id);
            found.tokens.push(
              ...(unsupported.has(id)
                ? listed.filter(({ address }) => !known.has(tokenKey(id, address)))
                : keys.flatMap((key) => extra.get(key) ?? [])),
            );
          }
          const held = holdings.flatMap(({ address, amount }) => {
            const key = tokenKey(id, address);
            const token =
              known.get(key) ??
              extra.get(key) ??
              (listed || list.complete.includes(id)
                ? undefined
                : saved?.[id]?.find((entry) => tokenKey(id, entry.address) === key));
            if (!token) return [];
            if (priced(token)) return [{ ...token, amount, at }];
            const priceUSD =
              heldPrice(token, listAt) ??
              saved?.[id]?.find((entry) => entry.address === token.address && entry.at > listAt)?.priceUSD ??
              token.priceUSD;
            return [{ ...token, priceUSD, amount, at }];
          });
          if (!held.every((token) => priced(token))) {
            repricing.push(
              Promise.all(
                held.map((token) => queryClient.prefetchQuery(statsOptions(token.chainId, token.address))),
              ).then(() => {
                const repriced = held.map((token) => ({
                  ...token,
                  priceUSD: heldPrice(token, listAt) ?? token.priceUSD,
                }));
                return repriced.some(({ priceUSD }, index) => priceUSD !== held[index]?.priceUSD)
                  ? { [id]: repriced }
                  : undefined;
              }),
            );
          }
          yield { [id]: held };
        }
        if (Object.values(found).some(({ length }) => length > 0)) {
          queryClient.setQueryData(
            lifiTokensOptions.queryKey,
            (current) =>
              current === list
                ? {
                    ...list,
                    complete: [...list.complete, ...found.complete],
                    tokens: [...list.tokens, ...found.tokens],
                    unlisted: [...new Set([...list.unlisted, ...found.unlisted])],
                  }
                : current,
            { updatedAt: listAt },
          );
          tokenCache.persistQueryByKey(lifiTokensOptions.queryKey, queryClient).catch(reportError);
        }
        for (const chunk of await Promise.all(repricing)) if (chunk) yield chunk;
      },
    }),
  });
}

function heldPrice({ chainId, address }: { address: string; chainId: number }, listAt: number) {
  const stats = queryClient.getQueryState(statsOptions(chainId, address).queryKey);
  return stats && stats.dataUpdatedAt > listAt ? stats.data?.priceUSD : undefined;
}

export const trackable = !!lifiURL;

export function statusOptions(
  txHash: string | undefined,
  toChain: number | undefined,
  bridge: string | undefined,
  fromChain: number = chain.id,
  duration = 0,
  exhausted: false | number = false,
) {
  return queryOptions({
    queryKey: ["lifi", "status", txHash, toChain, bridge, fromChain],
    retry: false,
    meta: { warnError: () => true },
    queryFn:
      txHash && trackable
        ? () => {
            ensureConfig();
            return getStatus({ txHash, fromChain, toChain, bridge });
          }
        : skipToken,
    refetchInterval: ({ state }) =>
      state.data?.status === "DONE" || state.data?.status === "FAILED"
        ? false
        : state.dataUpdateCount + state.errorUpdateCount >= Math.max(120, Math.ceil((duration * 3) / 10))
          ? exhausted
          : 10_000,
  });
}

export function receiverSchema(chainType: ChainType) {
  return receivers[chainType] ?? AddressSchema;
}

export function chainTypeOf(receiver: string) {
  return chainTypes.find((type) => safeParse(receiverSchema(type), receiver).success);
}

let configured = false;
function ensureConfig() {
  if (configured || !lifiURL) return;
  createLifiConfig({
    integrator: "exa_app",
    apiUrl: lifiURL,
    apiKey: "4bdb54aa-4f28-4c61-992a-a2fdc87b0a0b.251e33ad-ef5e-40cb-9b0f-52d634b99e8f",
    preloadChains: false,
    providers: [EVM({ getWalletClient: () => Promise.resolve(publicClient) })],
    rpcUrls: Object.fromEntries(Object.entries(alchemyURLs).map(([id, url]) => [id, [url]])),
  });
  config.loading = getChains({ chainTypes })
    .then((availableChains) => {
      config.setChains(availableChains);
      queryClient.setQueryData(lifiChainsOptions.queryKey, availableChains);
    })
    .catch((error: unknown) => {
      configured = false;
      reportError(error);
    });
  configured = true;
  queryClient.prefetchQuery(lifiTokensOptions).catch(reportError);
}

export async function getRoute(
  chainId: number,
  fromToken: Hex,
  toToken: Hex,
  toAmount: bigint,
  account: Hex,
  receiver: Hex,
  denyExchanges?: Record<string, boolean>,
) {
  ensureConfig();
  if (!lifiURL) {
    const fromAmount = await publicClient.readContract({
      abi: mockSwapperAbi,
      functionName: "getAmountIn",
      address: parse(Hex, swapperAddress),
      args: [fromToken, toAmount, toToken],
    });
    return {
      tool: "mockSwapper",
      fromAmount,
      data: parse(
        Hex,
        encodeFunctionData<typeof mockSwapperAbi>({
          abi: mockSwapperAbi,
          functionName: "swapExactAmountOut",
          args: [fromToken, fromAmount, toToken, toAmount, receiver],
        }),
      ),
    };
  }
  config.set({ integrator: "exa_app", userId: account });
  const { estimate, transactionRequest, tool } = await getQuote({
    fee: 0.0025,
    slippage: 0.015,
    integrator: "exa_app",
    fromChain: chainId,
    toChain: chainId,
    fromToken,
    toToken,
    toAmount: String(toAmount),
    fromAddress: account,
    toAddress: receiver,
    denyExchanges:
      denyExchanges &&
      Object.entries(denyExchanges)
        .filter(([_, value]) => value)
        .map(([key]) => key),
  });
  assert(QuoteEstimate, estimate);
  return {
    ...parse(QuoteTransaction, { chainId, value: "0", ...transactionRequest }),
    tool,
    estimate,
    toAmount: BigInt(estimate.toAmount),
    fromAmount: BigInt(estimate.fromAmount),
  };
}

export function swappable(allowlist: ReadonlySet<string> = new Set(), markets: readonly { asset: string }[] = []) {
  return new Set([...allowlist, ...markets.map((m) => m.asset.toLowerCase())]);
}

export function isSendable(allowlist: ReadonlySet<string> | undefined, address: string) {
  return address === zeroAddress || !!allowlist?.has(address.toLowerCase());
}

export function marketTokens(
  markets: readonly { asset: string; decimals: number; market: string; symbol: string; usdPrice: bigint }[],
) {
  return markets.flatMap(({ asset, decimals, market, symbol, usdPrice }): Token[] => {
    const token = {
      address: asset,
      chainId: chain.id as ChainId,
      decimals,
      name: symbol,
      priceUSD: formatUnits(usdPrice, 18),
      symbol,
    };
    return market === marketWETHAddress
      ? [token, { ...token, address: zeroAddress, name: "ETH", symbol: "ETH" }]
      : [token];
  });
}

export function allowTokens(
  tokens: readonly Token[],
  allowlist: ReadonlySet<string> | undefined,
  markets: readonly { asset: string }[] = [],
) {
  if (!lifiURL) return [];
  const allowed = swappable(allowlist, markets);
  return tokens
    .filter((token) => token.chainId === (chain.id as Token["chainId"]) && allowed.has(token.address.toLowerCase()))
    .sort((a, b) => Number(b.address === exaAddress) - Number(a.address === exaAddress));
}

export type Allowlists = Record<string, ReadonlySet<string> | undefined>;

export type RouteFrom = {
  chainId: number;
  data: Hex;
  estimate: Estimate;
  exchange?: string;
  spend: Spend;
  to: Address;
  toAmount: bigint;
  tool?: string;
  value: bigint;
  wrapped?: boolean;
};

export type Spend = { amount: bigint; token: Address };

export function routeCalls(route: RouteFrom, allowed: bigint) {
  const { amount: required, token } = route.spend;
  return [
    ...(allowed >= required ? [] : allowed > 0n ? [0n, required] : [required]).map((value) => ({
      to: token,
      data: encodeFunctionData({
        abi: erc20Abi,
        functionName: "approve",
        args: [getAddress(route.estimate.approvalAddress), value],
      }),
    })),
    { to: route.to, data: route.data, value: route.value },
  ];
}

export const bridgePolicyId = "97633483-b01d-4a91-bac5-11011a06b15d";
export const bridgePolicyTokens: Partial<Record<number, readonly string[]>> = {
  1: [
    "0x163f8c2467924be0ae7b5347228cabf260318753",
    "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599",
    "0x4c9edd5852cd905f086c759e8383e09bff1e68b3",
    "0x6b175474e89094c44da98b954eedeac495271d0f",
    "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
    "0xdac17f958d2ee523a2206206994597c13d831ec7",
  ],
  10: [
    "0x0b2c639c533813f4aa9d7837caf62653d097ff85",
    "0x4200000000000000000000000000000000000006",
    "0x5d3a1ff2b6bab83b63cd9ad0787074081a52ef34",
    "0x68f180fcce6836688e9084f035309e29bf0a2095",
    "0x94b008aa00579c1307b0ef2c499ad98a8ce58e58",
    "0xda10009cbd5d07dd0cecc66161fc93d7c9000da1",
    "0xdc6ff44d5d932cbd77b52e5612ba0529dc6226f1",
  ],
  25: ["0xc21223249ca28397b4b6541dffaecc539bff0c59"],
  56: ["0x1af3f329e8be154074d8769d1ffa4ee058b1dbc3", "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d"],
  130: ["0x078d782b760474a361dda0af3839290b0ef57ad6"],
  137: [
    "0x1bfd67037b42cf73acf2047067bd4f2c47d9bfd6",
    "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359",
    "0x7ceb23fd6bc0add59e62ac25578270cff1b9f619",
    "0x8f3cf7ad23cd3cadbd9735aff958023239c6a063",
    "0xc2132d05d31c914a87c6611c10748aeb04b58e8f",
  ],
  143: ["0x754704bc059f8c67012fed69bc8a327a5aafb603", "0xe7cd86e13ac4309349f30b3435a9d337750fc82d"],
  480: [
    "0x03c7054bcb39f7b2e5b2c7acb37583e32d70cfa3",
    "0x2cfc85d8e48f8eab294be644d9e25c3030863003",
    "0x4200000000000000000000000000000000000006",
    "0x79a02482a880bce3f13e09da970dc34db4cd24d1",
  ],
  988: ["0x779ded0c9e1022225f8e0630b35a9b54be713736"],
  999: ["0xb88339cb7199b77e23db6e890353e22632ba630f", "0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb"],
  4326: ["0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb"],
  5042: ["0x3600000000000000000000000000000000000000"],
  8453: [
    "0x4200000000000000000000000000000000000006",
    "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    "0xfde4c96c8593536e31f229ea8f37b2ada2699bb2",
  ],
  9745: ["0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb"],
  42_161: [
    "0x5d3a1ff2b6bab83b63cd9ad0787074081a52ef34",
    "0x82af49447d8a07e3bd95bd0d56f35241523fbab1",
    "0xaf88d065e77c8cc2239327c5edb3a432268e5831",
    "0xda10009cbd5d07dd0cecc66161fc93d7c9000da1",
    "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9",
  ],
  42_220: ["0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e", "0xceba9300f2b948710d2653dd7b07f33a8b32118c"],
  57_073: ["0x2d270e6886d130d724215a266106e6832161eaed"],
  80_094: ["0x0555e30da8f98308edb960aa94c0db47230d2b9c", "0x779ded0c9e1022225f8e0630b35a9b54be713736"],
} satisfies Partial<Record<ChainId, readonly Address[]>>;
export const bridgeSlippage = 0.02;
export const gasReserveBuffer = 300n;
export const nativeFeeRoute = "native fee route";
export const quoteValidity = 30_000;

export async function getRouteFrom({
  fromChainId,
  toChainId,
  fromTokenAddress,
  toTokenAddress,
  fromAmount,
  fromAddress,
  toAddress,
  denyBridges = [],
  denyExchanges,
  nativeless, // cspell:ignore nativeless
}: {
  denyBridges?: string[];
  denyExchanges?: Record<string, boolean>;
  fromAddress: Address;
  fromAmount: bigint;
  fromChainId?: number;
  fromTokenAddress: string;
  nativeless?: boolean;
  toAddress: string;
  toChainId?: number;
  toTokenAddress: string;
}): Promise<RouteFrom> {
  ensureConfig();
  if (!lifiURL) {
    const from = getAddress(fromTokenAddress);
    const to = getAddress(toTokenAddress);
    const toAmount = await publicClient.readContract({
      abi: mockSwapperAbi,
      functionName: "getAmountOut",
      address: swapperAddress,
      args: [from, fromAmount, to],
    });
    return {
      chainId: chain.id,
      spend: { amount: fromAmount, token: from },
      to: swapperAddress,
      value: 0n,
      toAmount,
      tool: "mockSwapper",
      data: encodeFunctionData({
        abi: mockSwapperAbi,
        functionName: "swapExactAmountIn",
        args: [from, fromAmount, to, toAmount, getAddress(toAddress)],
      }),
      estimate: {
        tool: "mockSwapper",
        fromAmount: String(fromAmount),
        toAmount: String(toAmount),
        toAmountMin: String(toAmount),
        approvalAddress: swapperAddress,
        executionDuration: 0,
      },
    };
  }
  config.set({ integrator: "exa_app", userId: fromAddress });
  const request = {
    fee: 0.0025,
    slippage: bridgeSlippage,
    integrator: "exa_app",
    order: (fromChainId ?? chain.id) === (toChainId ?? chain.id) ? undefined : ("FASTEST" as const),
    fromChain: fromChainId ?? chain.id,
    toChain: toChainId ?? chain.id,
    fromToken: fromTokenAddress,
    toToken: toTokenAddress,
    fromAmount: String(fromAmount),
    fromAddress,
    toAddress,
    denyExchanges:
      denyExchanges &&
      Object.entries(denyExchanges)
        .filter(([_, value]) => value)
        .map(([key]) => key),
  };
  const denied = [...denyBridges];
  let quote = await getQuote(denied.length > 0 ? { ...request, denyBridges: denied } : request);
  for (let attempt = 0; nativeless && BigInt(quote.transactionRequest?.value ?? 0) > 0n; attempt++) {
    const bridge = quote.includedSteps.find(({ type }) => type === "cross")?.tool;
    if (attempt >= 3 || !bridge || denied.includes(bridge)) throw new Error(nativeFeeRoute);
    denied.push(bridge);
    quote = await getQuote({ ...request, denyBridges: denied });
  }
  const { estimate, transactionRequest, tool } = quote;
  assert(QuoteEstimate, estimate);
  return {
    ...parse(QuoteTransaction, { chainId: request.fromChain, value: "0", ...transactionRequest }),
    spend: { amount: BigInt(estimate.fromAmount), token: getAddress(fromTokenAddress) },
    tool,
    exchange: quote.includedSteps.find(({ type }) => type === "swap")?.tool,
    estimate,
    toAmount: BigInt(estimate.toAmount),
    wrapped: quote.includedSteps.some((step) => step.tool === "wrapper"),
  };
}

export function classify(error: unknown) {
  let current = error;
  while (current && typeof current === "object") {
    const { cause, message, responseBody, status } = current as {
      cause?: unknown;
      message?: string;
      responseBody?: {
        code?: number;
        errors?: { failed?: { subpaths: Record<string, { code: string }[]> }[]; filteredOut?: { reason: string }[] };
      };
      status?: number;
    };
    if (message === nativeFeeRoute) return "route";
    if (responseBody?.code === 1002) {
      const { failed, filteredOut } = responseBody.errors ?? {};
      return failed?.some(({ subpaths }) =>
        Object.values(subpaths)
          .flat()
          .some(({ code }) => liquidityCodes.has(code)),
      ) || filteredOut?.some(({ reason }) => /price impact|amount/i.test(reason))
        ? "liquidity"
        : "route";
    }
    if (status === 404 || (message !== undefined && /no available quotes/i.test(message))) return "route";
    current = cause;
  }
  return "quote";
}

const liquidityCodes = new Set([
  "AMOUNT_TOO_HIGH",
  "AMOUNT_TOO_LOW",
  "FEES_HIGHER_THAN_AMOUNT",
  "INSUFFICIENT_LIQUIDITY",
]);

export type TokenBalance = { balance: bigint; token: Token; usdValue: number };

export function tokenAmountsToBalances(tokenAmounts: TokenAmount[]): TokenBalance[] {
  return tokenAmounts
    .filter((token): token is TokenAmount & { amount: bigint } => !!token.amount && token.amount > 0n)
    .map((token) => {
      const balance = token.amount;
      const rawUsd = Number(formatUnits(balance, token.decimals)) * Number(token.priceUSD);
      const usdValue = Number.isFinite(rawUsd) && rawUsd > 0 ? rawUsd : 0;
      return { token, balance, usdValue };
    })
    .sort((a, b) => {
      if (b.usdValue !== a.usdValue) return b.usdValue - a.usdValue;
      return a.token.symbol.localeCompare(b.token.symbol);
    });
}

export type BridgeSources = {
  balancesByChain: Record<number, TokenBalance[]>;
  chains: ExtendedChain[];
  defaultChainId?: number;
  defaultTokenAddress?: string;
  tokensByChain: Record<number, Token[]>;
  usdByChain: Record<number, number>;
  usdByToken: Record<string, number>;
};

export function getBridgeSources(
  allBalances: Record<number, TokenAmount[]>,
  supportedChains: ExtendedChain[],
  allTokens: Token[],
): BridgeSources {
  const usdByChain: Record<number, number> = {};
  const usdByToken: Record<string, number> = {};
  const networks = new Set<number>([chain.id, ...protocols.keys()]);
  const tokensByChain: Record<number, Token[]> = Object.fromEntries([...networks].map((id) => [id, []]));
  for (const token of allTokens) if (networks.has(token.chainId)) tokensByChain[token.chainId]?.push(token);
  const balancesByChain: Record<number, TokenBalance[]> = {};

  for (const [chainId, tokenAmounts] of Object.entries(allBalances)) {
    const id = Number(chainId);
    const balances = tokenAmountsToBalances(tokenAmounts);

    if (networks.has(id)) {
      for (const { token, usdValue } of balances) {
        usdByToken[tokenKey(id, token.address)] = usdValue;
      }
    }

    if (balances.length > 0) {
      balancesByChain[id] = balances;
    }

    const total = balances.reduce((sum, { usdValue }) => sum + usdValue, 0);
    if (total > 0) usdByChain[id] = total;
  }

  const chains = [...supportedChains]
    .filter(({ id }) => id in balancesByChain)
    .sort((a, b) => {
      const bValue = usdByChain[b.id] ?? 0;
      const aValue = usdByChain[a.id] ?? 0;
      if (bValue !== aValue) return bValue - aValue;
      return a.name.localeCompare(b.name);
    });

  const defaultChainId = chains[0]?.id;

  let defaultTokenAddress: string | undefined;
  if (defaultChainId !== undefined) {
    defaultTokenAddress = balancesByChain[defaultChainId]?.[0]?.token.address;
  }

  return {
    chains,
    tokensByChain,
    usdByChain,
    usdByToken,
    balancesByChain,
    defaultChainId,
    defaultTokenAddress,
  };
}

async function* getWalletBalances(account: Address, list: TokenList, chains: ExtendedChain[], signal: AbortSignal) {
  const balanceOf = encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [account] });
  const getEthBalance = encodeFunctionData({ abi: multicall3Abi, functionName: "getEthBalance", args: [account] });
  const known = tokenIndex(list);
  const unlisted = new Set(list.unlisted);
  const failures: { active: boolean; error: unknown; id: number }[] = [];
  let scanned = 0;
  const pending = new Set(
    chains.map(async ({ chainType, diamondAddress, id, mainnet, multicallAddress }) => {
      if (!mainnet || chainType !== ChainType.EVM || !diamondAddress || !multicallAddress) return;
      if (id !== chain.id) scanned++;
      const at = Date.now();
      const url = alchemyURLs[id];
      try {
        if (url && !unsupported.has(id)) {
          try {
            const [first, native] = await Promise.all([
              rpc(url, "alchemy_getTokenBalances", [account, "erc20"], signal),
              rpc(url, "eth_getBalance", [account, "latest"], signal),
            ]);
            if (first === unsupportedMethod) unsupported.add(id);
            else if (first && typeof native === "string") {
              const held: Holding[] = [];
              const balance = BigInt(native);
              if (balance > 0n) held.push({ address: zeroAddress, amount: balance });
              const paged = typeof first !== "string" && !!first.pageKey;
              const targets = (paged ? await queryClient.fetchQuery(networkTokensOptions(id)) : []).filter(
                ({ address }) => address !== zeroAddress,
              );
              for (const page of paged
                ? await Promise.all(
                    Array.from({ length: Math.ceil(targets.length / 100) }, (_, chunk) =>
                      rpc(
                        url,
                        "alchemy_getTokenBalances",
                        [account, targets.slice(chunk * 100, chunk * 100 + 100).map(({ address }) => address)],
                        signal,
                      ),
                    ),
                  )
                : [first]) {
                if (!page || page === unsupportedMethod) throw new Error("missing token balances");
                if (typeof page === "string") continue;
                for (const { contractAddress, tokenBalance } of page.tokenBalances) {
                  if (!tokenBalance) continue;
                  const amount = BigInt(tokenBalance);
                  if (amount > 0n) held.push({ address: contractAddress, amount });
                }
              }
              return [
                id,
                held,
                at,
                !list.complete.includes(id) &&
                held.some(({ address }) => {
                  const key = tokenKey(id, address);
                  return !known.has(key) && !unlisted.has(key);
                })
                  ? await queryClient.fetchQuery(networkTokensOptions(id)).catch(() => undefined)
                  : undefined,
              ] as const;
            }
          } catch (error) {
            if (id !== chain.id) throw error;
          }
        }
        const listed = await queryClient.fetchQuery(networkTokensOptions(id));
        const rpcUrls = url ? [url] : await config.getRPCUrls().then((urls) => urls[id as ChainId] ?? []);
        const client = createPublicClient({
          transport: fallback(
            rpcUrls.map((rpcUrl) => http(rpcUrl, { timeout: 0, fetchOptions: { signal }, fetchFn: adaptiveFetch })),
            { retryCount: 1, retryDelay: 300 },
          ),
        });
        return await Promise.all(
          Array.from({ length: Math.ceil(listed.length / 200) }, (_, chunk) =>
            listed.slice(chunk * 200, chunk * 200 + 200),
          ).map(async (calls) => {
            const results = await client.readContract({
              address: multicallAddress as Address,
              abi: multicall3Abi,
              functionName: "aggregate3",
              args: [
                calls.map(({ address }) =>
                  address === zeroAddress
                    ? { target: multicallAddress as Address, allowFailure: true, callData: getEthBalance }
                    : { target: address.toLowerCase() as Address, allowFailure: true, callData: balanceOf },
                ),
              ],
            });
            return calls.flatMap(({ address }, index) => {
              const result = results[index];
              const amount = result?.success && result.returnData.length === 66 ? BigInt(result.returnData) : 0n;
              return amount > 0n ? [{ address, amount }] : [];
            });
          }),
        ).then((results) => [id, results.flat(), at, list.complete.includes(id) ? null : listed] as const);
      } catch (error) {
        if (id === chain.id) throw error;
        failures.push({ active: AppState.currentState === "active", error, id });
      }
    }),
  );
  const home = [...pending][chains.findIndex(({ id }) => id === chain.id)];
  while (pending.size > 0) {
    const [settled, result] = await Promise.race(
      (home && pending.has(home) ? [home] : [...pending]).map((promise) =>
        promise.then((value) => [promise, value] as const),
      ),
    );
    pending.delete(settled);
    if (result) yield result;
  }
  if (signal.aborted) return;
  const groups = new Map<
    string,
    { active: boolean; error: unknown; failed: typeof failures; fingerprint: string[]; network: boolean }
  >();
  for (const failure of failures) {
    const { fingerprint = ["{{ default }}"], network } = classifyError(failure.error);
    const key = JSON.stringify([failure.active, fingerprint]);
    const group = groups.get(key) ?? {
      active: failure.active,
      error: failure.error,
      failed: [],
      fingerprint,
      network: network !== undefined,
    };
    group.failed.push(failure);
    groups.set(key, group);
  }
  for (const { active, error, failed, fingerprint, network } of groups.values()) {
    const failedChains = failed
      .map(({ id }) => id)
      .sort((a, b) => a - b)
      .join(",");
    if (!active) {
      reportError(error, {
        level: "info",
        tags: { chains: failedChains },
        fingerprint: [...fingerprint, "background"],
      });
    } else if (failed.length === scanned) {
      reportError(error, {
        level: network ? "info" : "warning",
        tags: { chains: failedChains },
        fingerprint: [...fingerprint, "every chain"],
      });
    } else if (network) {
      reportError(error, {
        level: "warning",
        tags: { chains: failedChains },
        fingerprint: [...fingerprint, "some chains"],
      });
    } else {
      for (const failure of failed) {
        reportError(failure.error, {
          level: "warning",
          tags: { chain: failure.id },
          fingerprint: [...fingerprint, String(failure.id)],
        });
      }
    }
  }
}

async function rpc(url: string, method: string, params: unknown[], signal: AbortSignal) {
  const response = await adaptiveFetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal,
  });
  if (response.status === 400) {
    const body = safeParse(
      object({ error: nullish(object({ code: number(), message: string() })) }),
      await response.json().catch(() => undefined),
    );
    const error = body.success ? body.output.error : undefined;
    return error?.code === -32_600 && /not enabled|unsupported method/i.test(error.message)
      ? unsupportedMethod
      : undefined;
  }
  if (!response.ok) {
    throw new HttpRequestError({ url: url.slice(0, url.lastIndexOf("/")), status: response.status, body: { method } });
  }
  return parse(Balances, await response.json()).result;
}

const unsupportedMethod = Symbol("unsupported method");
const unsupported = new Set<number>();

const alchemyURLs = Object.fromEntries(
  [...alchemyChains.values()].map(({ id, rpcUrls }) => [id, `${rpcUrls.alchemy.http[0]}/${alchemyAPIKey}`]),
);

const Balances = object({
  result: nullish(
    union([
      Hex,
      object({
        tokenBalances: array(object({ contractAddress: AddressSchema, tokenBalance: nullish(Hex) })),
        pageKey: nullish(string()),
      }),
    ]),
  ),
});

type TokenList = { at: number; complete: number[]; partial: boolean; tokens: Token[]; unlisted: string[] };

const topTokens = 50;
const indexes = new WeakMap<TokenList, Map<string, Token>>();

function tokenIndex(list: TokenList) {
  const index =
    indexes.get(list) ?? new Map(list.tokens.map((token) => [tokenKey(token.chainId, token.address), token]));
  indexes.set(list, index);
  return index;
}

export function tokenKey(chainId: number | string, address: string) {
  return `${chainId}:${address.toLowerCase()}`;
}

function listingOptions(chainId: number, address: string) {
  return queryOptions({
    queryKey: ["lifi", "listing", chainId, address.toLowerCase()],
    retry: 3,
    queryFn: async () => {
      ensureConfig();
      try {
        return slim([await getToken(chainId as ChainId, address)])[0] ?? null;
      } catch (error) {
        if (error instanceof SDKError && error.cause instanceof HTTPError && [400, 404].includes(error.cause.status)) {
          return null;
        }
        throw error;
      }
    },
  });
}

function slim(tokens: Token[]) {
  return tokens
    .filter(({ verificationStatus }) => verificationStatus !== "flagged")
    .map(({ address, chainId, decimals, logoURI, name, priceUSD, symbol }): Token => {
      return { address, chainId, decimals, logoURI, name, priceUSD, symbol };
    })
    .sort((a, b) => Number(b.address === exaAddress) - Number(a.address === exaAddress));
}

const weekdays = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short" });
const hours = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" });

type Holding = { address: string; amount: bigint };

export const tokenCorrelation = {
  ETH: "ETH",
  WETH: "ETH",
  "WETH.e": "ETH",

  USDT0: "USDT",
  "USD₮0": "USDT",

  // #region liquid staked ETH
  cbETH: "wstETH",
  ETHx: "wstETH",
  ezETH: "wstETH",
  osETH: "wstETH",
  rETH: "wstETH",
  sfrxETH: "wstETH", // cspell:ignore sfrxETH
  stETH: "wstETH",
  superOETHb: "wstETH",
  tETH: "wstETH",
  wBETH: "wstETH",
  weETH: "wstETH",
  wrsETH: "wstETH",
  wstETH: "wstETH",
  // #endregion

  // #region wrapped BTC
  BTCB: "WBTC",
  cbBTC: "WBTC",
  eBTC: "WBTC",
  FBTC: "WBTC", // cspell:ignore FBTC
  LBTC: "WBTC", // cspell:ignore LBTC
  tBTC: "WBTC",
  WBTC: "WBTC",
  "BTC.b": "WBTC",
  // #endregion
} as const;

const receivers: Partial<Record<ChainType, GenericSchema<string, string>>> = {
  EVM: pipe(
    string(),
    trim(),
    AddressSchema,
    check((input) => !isAddressEqual(input, zeroAddress), "bad address"),
  ),
  MVM: pipe(
    string(),
    trim(),
    regex(/^0x[\da-f]{64}$/i, "bad sui address"),
    check((input) => !/^0x0+$/.test(input), "bad address"),
  ),
  SVM: pipe(
    string(),
    trim(),
    check((input) => {
      const bytes = decoded(base58, input);
      return bytes.length === 32 && bytes.some((byte) => byte !== 0);
    }, "bad solana address"),
  ),
  TVM: pipe(
    string(),
    trim(),
    check((input) => legacy(input, 0x41), "bad tron address"),
  ),
  UTXO: pipe(
    string(),
    trim(),
    check(
      (input) =>
        legacy(input, 0, 5) ||
        witness(bech32, input, (version, size) => version === 0 && (size === 20 || size === 32)) ||
        witness(bech32m, input, (version, size) =>
          version === 1 ? size === 32 : version > 1 && version <= 16 && size >= 2 && size <= 40,
        ),
      "bad bitcoin address",
    ),
    transform((input) => (input.startsWith("BC1") ? input.toLowerCase() : input)),
  ), // cspell:ignore UTXO
};

const base58check = createBase58check((bytes: Uint8Array) => sha256(bytes, "bytes"));

function legacy(input: string, ...versions: number[]) {
  const bytes = decoded(base58check, input);
  return bytes.length === 21 && versions.includes(bytes[0] ?? -1) && bytes.subarray(1).some((byte) => byte !== 0);
}

function witness(coder: typeof bech32, input: string, valid: (version: number, size: number) => boolean) {
  const parsed = coder.decodeUnsafe(input as `${string}1${string}`);
  if (parsed?.prefix !== "bc") return false;
  const [version, ...program] = parsed.words;
  const bytes = coder.fromWordsUnsafe(program);
  return version !== undefined && bytes !== undefined && valid(version, bytes.length);
}

function decoded(coder: typeof base58, input: string) {
  try {
    return coder.decode(input);
  } catch {
    return new Uint8Array();
  }
}

const QuoteEstimate = object({
  fromAmount: pipe(string(), digits()),
  toAmountMin: pipe(string(), digits()),
  approvalAddress: AddressSchema,
  feeCosts: optional(array(object({ amountUSD: pipe(string(), decimal()), percentage: pipe(string(), decimal()) }))),
  gasCosts: optional(array(object({ amount: pipe(string(), digits()), amountUSD: pipe(string(), decimal()) }))),
});

const QuoteTransaction = object({
  chainId: number(),
  to: AddressSchema,
  data: Hex,
  value: pipe(string(), transform(BigInt as (input: string) => bigint)),
});
