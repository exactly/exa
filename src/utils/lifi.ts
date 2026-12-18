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
  type ChainId,
  type Estimate,
  type ExtendedChain,
  type Token,
  type TokenAmount,
} from "@lifi/sdk";
import { base58, bech32, bech32m, createBase58check } from "@scure/base";
import { queryOptions, skipToken, experimental_streamedQuery as streamedQuery } from "@tanstack/react-query";
import {
  array,
  assert,
  boolean,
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
import { base } from "viem/chains";

import alchemyAPIKey from "@exactly/common/alchemyAPIKey";
import chain, {
  alchemyChains,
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
import queryClient, { isServer } from "./queryClient";
import reportError, { classifyError } from "./reportError";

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

export const lifiTokensOptions = queryOptions({
  queryKey: ["lifi", "tokens"],
  staleTime: Infinity,
  gcTime: Infinity,
  retry: 3,
  queryFn: async () => {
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
      return marketTokens(markets);
    }
    ensureConfig();
    const { tokens } = await getTokens({ chainTypes, orderBy: "volumeUSD24H" });
    const allTokens = Object.values(tokens)
      .flat()
      .filter((token) => token.verificationStatus !== "flagged")
      .sort((a, b) => Number(b.address === exaAddress) - Number(a.address === exaAddress));
    if (!allTokens.some((token) => token.chainId === (chain.id as typeof token.chainId))) {
      throw new Error("missing destination tokens");
    }
    return allTokens;
  },
});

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
        const [chains, lifiTokens] = await Promise.all([config.getChains(), queryClient.fetchQuery(lifiTokensOptions)]);
        const known =
          knownTokens.get(lifiTokens) ??
          new Map(lifiTokens.map((token) => [`${token.chainId}:${token.address.toLowerCase()}`, token]));
        knownTokens.set(lifiTokens, known);
        const list = queryClient.getQueryState(lifiTokensOptions.queryKey);
        const listAt = list?.data === lifiTokens ? list.dataUpdatedAt : 0;
        const fresh = Date.now() - listAt <= priceAge;
        const saved = queryClient.getQueryData<Record<number, HeldToken[]>>(queryKey);
        const repricing: Promise<Record<number, HeldToken[]> | undefined>[] = [];
        for await (const [id, holdings, at] of getWalletBalances(account, lifiTokens, chains, signal)) {
          const held = holdings.flatMap(({ address, amount }) => {
            const token = known.get(`${id}:${address.toLowerCase()}`);
            if (!token) return [];
            if (fresh) return [{ ...token, amount, at }];
            const priceUSD =
              heldPrice(token, listAt) ??
              saved?.[id]?.find((entry) => entry.address === token.address && entry.at > listAt)?.priceUSD ??
              token.priceUSD;
            return [{ ...token, priceUSD, amount, at }];
          });
          if (!fresh) {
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

export function routeCalls(route: RouteFrom, allowed: bigint, atomic = true) {
  const { amount: required, token } = route.spend;
  const approve = (value: bigint) => ({
    to: token,
    data: encodeFunctionData({
      abi: erc20Abi,
      functionName: "approve",
      args: [getAddress(route.estimate.approvalAddress), value],
    }),
  });
  return [
    ...(allowed >= required ? [] : allowed > 0n && !nonzeroApprovals.has(token) ? [0n, required] : [required]).map(
      (value) => approve(value),
    ),
    { to: route.to, data: route.data, value: route.value },
    ...(atomic && token !== zeroAddress && !nonzeroApprovals.has(token) ? [approve(0n)] : []),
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
export class RouteMismatchError extends Error {}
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
  const transaction = parse(QuoteTransaction, { chainId: request.fromChain, value: "0", ...transactionRequest });
  const mismatch = (reason: string, expected: bigint | string, actual: bigint | string) => {
    const error = new RouteMismatchError(reason);
    reportError(error, {
      fingerprint: [reason],
      extra: { chainId: request.fromChain, tool, expected: String(expected), actual: String(actual) },
    });
    return error;
  };
  if (getAddress(estimate.approvalAddress) !== transaction.to) {
    throw mismatch("approval address mismatch", transaction.to, estimate.approvalAddress);
  }
  const target = lifiContract(request.fromChain);
  if (!target || !isAddressEqual(transaction.to, target) || transaction.chainId !== request.fromChain) {
    throw mismatch(
      "route target mismatch",
      `${target ?? "none"}@${request.fromChain}`,
      `${transaction.to}@${transaction.chainId}`,
    );
  }
  if (BigInt(estimate.fromAmount) !== fromAmount) {
    throw mismatch("route amount mismatch", fromAmount, estimate.fromAmount);
  }
  const token = getAddress(fromTokenAddress);
  const fees = (estimate.feeCosts ?? []).reduce(
    (sum, { amount, included, token: fee }) => (!included && fee.address === zeroAddress ? sum + BigInt(amount) : sum),
    0n,
  );
  const limit = (token === zeroAddress ? fromAmount : 0n) + fees;
  if (transaction.value > limit) throw mismatch("route value mismatch", limit, transaction.value);
  return {
    ...transaction,
    spend: { amount: BigInt(estimate.fromAmount), token },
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
    if (message === nativeFeeRoute || (message !== undefined && routeMismatches.has(message))) return "route";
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
        const key = `${id}:${token.address.toLowerCase()}`;
        usdByToken[key] = usdValue;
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

async function* getWalletBalances(account: Address, lifiTokens: Token[], chains: ExtendedChain[], signal: AbortSignal) {
  const balanceOf = encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [account] });
  const getEthBalance = encodeFunctionData({ abi: multicall3Abi, functionName: "getEthBalance", args: [account] });
  const tokensByChain: Partial<Record<number, Token[]>> = {};
  for (const token of lifiTokens) (tokensByChain[token.chainId] ??= []).push(token);
  const failures: { active: boolean; error: unknown; id: number }[] = [];
  let scanned = 0;
  const pending = new Set(
    chains.map(async ({ chainType, id, mainnet, multicallAddress }) => {
      if (!mainnet || chainType !== ChainType.EVM || !lifiContract(id) || !multicallAddress) return;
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
              const listed = (tokensByChain[id] ?? []).filter(({ address }) => address !== zeroAddress);
              for (const page of typeof first !== "string" && first.pageKey
                ? await Promise.all(
                    Array.from({ length: Math.ceil(listed.length / 100) }, (_, chunk) =>
                      rpc(
                        url,
                        "alchemy_getTokenBalances",
                        [account, listed.slice(chunk * 100, chunk * 100 + 100).map(({ address }) => address)],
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
              return [id, held, at] as const;
            }
          } catch (error) {
            if (id !== chain.id) throw error;
          }
        }
        const listed = tokensByChain[id] ?? [];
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
        ).then((results) => [id, results.flat(), at] as const);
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
    return error?.code === -32_600 && error.message.includes("not enabled") ? unsupportedMethod : undefined;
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

const knownTokens = new WeakMap<Token[], Map<string, Token>>();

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
  feeCosts: optional(
    array(
      object({
        amount: pipe(string(), digits()),
        amountUSD: pipe(string(), decimal()),
        included: boolean(),
        percentage: pipe(string(), decimal()),
        token: object({ address: string() }),
      }),
    ),
  ),
  gasCosts: optional(array(object({ amount: pipe(string(), digits()), amountUSD: pipe(string(), decimal()) }))),
});

export function lifiContract(chainId: number) {
  return lifiContracts[chain.id] ? lifiContracts[chainId] : swapperAddress;
}

const routeMismatches = new Set([
  "approval address mismatch",
  "route target mismatch",
  "route amount mismatch",
  "route value mismatch",
]);

const nonzeroApprovals = new Set<Address>(["0xB8c77482e45F1F44dE1745F52C74426C631bDD52"]);

const lifiContracts: Partial<Record<number, Address>> = {
  ...Object.fromEntries(
    [
      1, 10, 25, 30, 56, 100, 122, 137, 146, 196, 252, 480, 1329, 5000, 8453, 13_371, 34_443, 42_161, 42_220, 43_114,
      534_352,
    ].map((id) => [id, "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE" as const]),
  ),
  14: "0x198FC70Dfe05E755C81e54bd67Bff3F729344B9b",
  40: "0xa7cd44521903C65915648385E3FE881E49171582",
  50: "0x055d4612Ec74aD799C6cB4dF72C0Ab8dbDBCBAfa",
  88: "0x198FC70Dfe05E755C81e54bd67Bff3F729344B9b",
  130: "0x864b314D4C5a0399368609581d3E8933a63b9232",
  143: "0x026F252016A7C47CDEf1F05a3Fc9E20C92a49C37",
  324: "0x341e94069f53234fe6dabef707ad424830525715",
  747: "0x026F252016A7C47CDEf1F05a3Fc9E20C92a49C37",
  988: "0x026F252016A7C47CDEf1F05a3Fc9E20C92a49C37",
  999: "0x0a0758d937d1059c356D4714e57F5df0239bce1A",
  1088: "0x24ca98fB6972F5eE05f0dB00595c7f68D9FaFd68",
  1480: "0x198FC70Dfe05E755C81e54bd67Bff3F729344B9b",
  1672: "0xFf70F4A1d11995621854F3692acF286d8aCd04b2",
  1776: "0xeCeC3970Ca674278DA8D9B1c484ACaF6B20181F5",
  1868: "0x864b314D4C5a0399368609581d3E8933a63b9232",
  2020: "0x452Cf1B8597E6319Cd21abd847312bF17E26d8d1",
  2818: "0xF7aB42D00D2399f8A4Fba2F15466Be40709fe307",
  4217: "0x2cAcAE8e22418E65dcf7651c67aEbe6288EB8243",
  4326: "0x026F252016A7C47CDEf1F05a3Fc9E20C92a49C37",
  4663: "0xB477751B76CF82d00a686A1232f5fCD772414Af3",
  5031: "0x0bc413CAe89C5b3Ba3AA87FB98dCA23425E1828f",
  5042: "0xA4072583658Fae592A3506A42431cb6316a8d40b",
  8217: "0x1255d17c1bc2f764d087536410879f2d0d8772fd",
  9745: "0x026F252016A7C47CDEf1F05a3Fc9E20C92a49C37",
  16_661: "0x213A83c67E1Fc0334eF684571ABCB820708A6536",
  33_139: "0x2dea447e7dc6cd2f10b31bF10dCB30F87E838417",
  42_170: "0xFf70F4A1d11995621854F3692acF286d8aCd04b2",
  42_793: "0x977474593c982cFa8b197cAE302e6d01f789435b",
  43_111: "0x026F252016A7C47CDEf1F05a3Fc9E20C92a49C37",
  57_073: "0x864b314D4C5a0399368609581d3E8933a63b9232",
  59_144: "0xde1e598b81620773454588b85d6b5d4eec32573e",
  80_094: "0xf909c4Ae16622898b885B89d7F839E0244851c66",
  98_866: "0x6f5C8Bb0C5Fe4ECeAC40EE1C238EaB6bbb29761c",
  99_901: "0x24E6dA91AA4A8FEe2447F542c92E006243bd6Dc5",
  747_474: "0xC59fe32C9549e3E8B5dCcdAbC45BD287Bd5bA2bc",
};

const QuoteTransaction = object({
  chainId: number(),
  to: AddressSchema,
  data: Hex,
  value: pipe(string(), transform(BigInt as (input: string) => bigint)),
});
