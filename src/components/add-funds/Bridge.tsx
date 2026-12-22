import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";
import { FadeOut } from "react-native-reanimated";

import { useIsFocused, useLocalSearchParams, useRouter } from "expo-router";

import { toast } from "@tamagui/toast";
import { ScrollView, Spinner, Square, XStack, YStack } from "tamagui";

import { spanToTraceHeader, startNewTrace } from "@sentry/browser";
import { startInactiveSpan, startSpan, type Span } from "@sentry/react-native";
import { keepPreviousData, useQueries, useQuery } from "@tanstack/react-query";
import { disconnect, switchChain } from "@wagmi/core";
import { is, literal, object } from "valibot";
import {
  BaseError,
  CallExecutionError,
  ContractFunctionRevertedError,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  getAddress,
  isAddress,
  isHex,
  maxUint256,
  MethodNotFoundRpcError,
  parseAbi,
  stringToHex,
  UnsupportedProviderMethodError,
  zeroAddress,
} from "viem";
import { mainnet } from "viem/chains";
import { useCapabilities, useEnsName, useReadContract, useSendCalls } from "wagmi";

import chain, { chains as protocols } from "@exactly/common/generated/chain";
import shortenHex from "@exactly/common/shortenHex";
import { WAD } from "@exactly/lib";

import AssetMatchSheet from "./AssetMatchSheet";
import AssetSelectSheet from "./AssetSelectSheet";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { Check } from "../../generated/icons/Check";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import { Clock } from "../../generated/icons/Clock";
import { Info } from "../../generated/icons/Info";
import { OctagonX } from "../../generated/icons/OctagonX";
import { Repeat } from "../../generated/icons/Repeat";
import { Wallet } from "../../generated/icons/Wallet";
import { X } from "../../generated/icons/X";
import { callsResult, callsStatus, estimateCalls, sendOwnerCalls } from "../../utils/accountClient";
import fundingExit from "../../utils/fundingExit";
import {
  balancesOptions,
  bridgeSlippage,
  gasReserveBuffer,
  getBridgeSources,
  getRouteFrom,
  isRestricted,
  lifiChainsOptions,
  lifiTokensOptions,
  quoteValidity,
  routeCalls,
  tokenAmountsToBalances,
  tokenCorrelation,
  type RouteFrom,
  type TokenBalance,
} from "../../utils/lifi";
import networkOptions from "../../utils/networkOptions";
import openBrowser from "../../utils/openBrowser";
import parseAmount from "../../utils/parseAmount";
import { display, format } from "../../utils/precision";
import queryClient, { type AuthMethod } from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import useAccount from "../../utils/useAccount";
import useAllowlists from "../../utils/useAllowlists";
import useBack from "../../utils/useBack";
import { fail, track } from "../../utils/useBridges";
import useCover from "../../utils/useCover";
import useDeployments from "../../utils/useDeployments";
import useDraft from "../../utils/useDraft";
import useKYC from "../../utils/useKYC";
import usePortfolio from "../../utils/usePortfolio";
import useReserve from "../../utils/useReserve";
import useSingleMutation from "../../utils/useSingleMutation";
import exaConfig from "../../utils/wagmi/exa";
import ownerConfig from "../../utils/wagmi/owner";
import useEstimateContractGas from "../../utils/wagmi/useEstimateContractGas";
import { connectWallet } from "../../utils/wallet";
import AnimatedView from "../shared/AnimatedView";
import Animation from "../shared/Animation";
import AssetLogo from "../shared/AssetLogo";
import ChainLogo from "../shared/ChainLogo";
import GradientScrollView from "../shared/GradientScrollView";
import IconButton from "../shared/IconButton";
import RefreshControl from "../shared/RefreshControl";
import SafeView from "../shared/SafeView";
import Skeleton from "../shared/Skeleton";
import ExaSpinner from "../shared/Spinner";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import useCascade from "../shared/useCascade";
import useTakeover from "../shared/useTakeover";
import View from "../shared/View";
import TokenInput from "../swaps/TokenInput";

import type { Chain, Token } from "@lifi/sdk";

export default function Bridge() {
  const router = useRouter();
  const back = useBack();
  const rawParameters = useLocalSearchParams();
  const params = {
    sender: Array.isArray(rawParameters.sender) ? rawParameters.sender[0] : rawParameters.sender,
    sourceChain: Array.isArray(rawParameters.sourceChain) ? rawParameters.sourceChain[0] : rawParameters.sourceChain,
    sourceToken: Array.isArray(rawParameters.sourceToken) ? rawParameters.sourceToken[0] : rawParameters.sourceToken,
    destinationChain: Array.isArray(rawParameters.destinationChain)
      ? rawParameters.destinationChain[0]
      : rawParameters.destinationChain,
    destinationToken: Array.isArray(rawParameters.destinationToken)
      ? rawParameters.destinationToken[0]
      : rawParameters.destinationToken,
    destinationSource: Array.isArray(rawParameters.destinationSource)
      ? rawParameters.destinationSource[0]
      : rawParameters.destinationSource,
  };
  const {
    t,
    i18n: { language },
  } = useTranslation();

  const [assetSheetOpen, setAssetSheetOpen] = useState(false);
  const [assetMatch, setAssetMatch] = useState<{
    chainId: number;
    destination: { address: string; chain: number; symbol: string };
    token: Token;
  }>();
  const [destinationModalOpen, setDestinationModalOpen] = useState(false);

  const { address: account } = useAccount();

  const selectedSource = useMemo(() => {
    if (!params.sourceChain || !params.sourceToken) return;
    const chainId = Number(params.sourceChain);
    if (!Number.isInteger(chainId) || chainId <= 0) return;
    if (!isAddress(params.sourceToken)) return;
    return { chain: chainId, address: params.sourceToken.toLowerCase() };
  }, [params.sourceChain, params.sourceToken]);
  function setSelectedSource({ chain: chainId, address }: { address: string; chain: number }) {
    if (chainId === selectedSource?.chain && address === selectedSource.address) return;
    router.setParams({ sourceChain: String(chainId), sourceToken: address });
  }
  const selectedDestination = useMemo(() => {
    const chainId = Number(params.destinationChain);
    if (!params.destinationToken || !params.destinationSource || !Number.isInteger(chainId) || chainId <= 0) return;
    return { address: params.destinationToken, chain: chainId, source: params.destinationSource };
  }, [params.destinationChain, params.destinationToken, params.destinationSource]);
  function setSelectedDestination({
    address,
    chain: chainId,
    source,
  }: {
    address: string;
    chain: number;
    source: string;
  }) {
    router.setParams({ destinationChain: String(chainId), destinationToken: address, destinationSource: source });
  }
  const restored = useDraft(
    "add-funds/bridge",
    (): { amount: bigint; source?: { address: string; chain: number }; whole: boolean } => requested,
  );
  const [requested, setRequested] = useState(restored ?? { amount: 0n, whole: false });

  const [bridgeStatus, setBridgeStatus] = useState<string | undefined>();
  const [refreshed, setRefreshed] = useState<string>();
  const sourceKeptRef = useRef(false);
  const mountedRef = useRef(true);
  const traceRef = useRef<Span>(undefined);
  const sendingRef = useRef(false);
  const failedRef = useRef(false);
  const [bridgePreview, setBridgePreview] = useState<
    undefined | { operation: "bridge" | "swap" | "transfer"; sourceAmount: bigint; sourceToken: Token }
  >();

  const isExaSender = params.sender === "exa";
  const senderConfig = isExaSender ? exaConfig : ownerConfig;
  const { address: senderAddress } = useAccount({ config: senderConfig });
  const { data: method } = useQuery<AuthMethod>({ queryKey: ["method"] });
  const { data: senderEnsName } = useEnsName({
    config: ownerConfig,
    chainId: mainnet.id,
    address: isExaSender ? undefined : senderAddress,
    query: {
      staleTime: 24 * 60 * 60 * 1000,
      retry: false,
      meta: {
        dropError: (error) => {
          if (!(error instanceof BaseError)) return false;
          const revert = error.walk((cause) => cause instanceof ContractFunctionRevertedError);
          if (
            revert instanceof ContractFunctionRevertedError &&
            (revert.raw !== undefined || !revert.reason || revert.reason.startsWith("execution reverted"))
          ) {
            return true;
          }
          const lookup = error.walk((cause) => cause instanceof BaseError && cause.name === "OffchainLookupError"); // cspell:ignore offchain
          const callback =
            lookup instanceof BaseError ? lookup.walk((cause) => cause instanceof CallExecutionError) : null;
          if (callback) reportError(callback.cause ?? callback);
          return !!lookup;
        },
      },
    },
  });
  const { data: capabilities, isLoading: isCapabilitiesLoading } = useCapabilities({
    config: ownerConfig,
    account: senderAddress,
    query: {
      enabled: !isExaSender && !!senderAddress,
      staleTime: 5 * 60_000,
      retry: false,
      meta: {
        dropError: (error) =>
          error instanceof UnsupportedProviderMethodError || error instanceof MethodNotFoundRpcError,
      },
    },
  });
  const { mutateAsync: sendCallsTx } = useSendCalls({ config: senderConfig });
  const { protocolSymbols, protocolAssets, externalAssets, markets } = usePortfolio();
  const { data: accountBalances } = useQuery(balancesOptions(account));
  const { data: country } = useQuery<string>({ queryKey: ["user", "country"] });
  const allowlists = useAllowlists();
  const { approved, legacy, isFetched: isKYCFetched } = useKYC();
  const isKYCApproved = approved && !legacy;
  const { data: remoteMarkets, isLoading: isRemoteMarketsLoading } = useQueries({
    queries: remotes.map((chainId) => networkOptions(account, chainId)),
    combine: byNetwork,
  });
  const marketsOn = useCallback(
    (id: number) => (id === chain.id ? markets : remoteMarkets[id]),
    [markets, remoteMarkets],
  );

  const {
    data: balances,
    isError: isBalancesError,
    isFetching: isBalancesFetching,
    refetch: refetchBalances,
  } = useQuery({
    ...balancesOptions(senderAddress),
    refetchInterval: 60_000,
    refetchIntervalInBackground: true,
  });
  const { data: lifiChains, isError: isChainsError, refetch: refetchChains } = useQuery(lifiChainsOptions);
  const { data: lifiTokens, isPending: isTokensPending, refetch: refetchTokens } = useQuery(lifiTokensOptions);
  const bridge = useMemo(
    () =>
      balances && lifiChains && !isTokensPending && protocolSymbols.length > 0
        ? getBridgeSources(balances, lifiChains, lifiTokens ?? [])
        : undefined,
    [balances, lifiChains, lifiTokens, isTokensPending, protocolSymbols.length],
  );
  const [streamedSender, setStreamedSender] = useState<string>();
  const streamed = !!senderAddress && streamedSender === senderAddress;
  if (!streamed && !!balances && !isBalancesFetching) setStreamedSender(senderAddress);
  async function refresh() {
    if (!senderAddress) return;
    await refetchTokens();
    if (isChainsError) await refetchChains();
    await Promise.all([refetchBalances(), queryClient.refetchQueries({ queryKey: ["network"], type: "active" })]);
  }
  function switchWallet() {
    disconnect(ownerConfig)
      .then(connectWallet)
      .then((connected) => {
        if (connected) return;
        back(() => {
          router.dismissTo("/(main)/(home)");
        });
      })
      .catch(reportError);
  }
  const sameChainBalances = balances?.[chain.id];

  const chains = bridge?.chains;
  const balancesByChain = bridge?.balancesByChain;
  const usdByToken = bridge?.usdByToken;

  const sameChainAssets = useMemo(
    () => (sameChainBalances ? tokenAmountsToBalances(sameChainBalances) : []),
    [sameChainBalances],
  );

  const assetGroups = useMemo(() => {
    const next: { assets: TokenBalance[]; chain: Pick<Chain, "id" | "logoURI" | "name"> }[] = [];
    const sameChainSource = sameChainAssets.length > 0 ? sameChainAssets : (balancesByChain?.[chain.id] ?? []);
    if (sameChainSource.length > 0) {
      const chainInfo = chains?.find((c) => c.id === chain.id) ?? { id: chain.id, name: chain.name };
      next.push({ chain: chainInfo, assets: sameChainSource });
    }
    if (chains) {
      for (const chainItem of chains) {
        if (chainItem.id === chain.id) continue;
        const assets = balancesByChain?.[chainItem.id] ?? [];
        if (assets.length > 0) next.push({ chain: chainItem, assets });
      }
    }
    return next;
  }, [chains, balancesByChain, sameChainAssets]);

  const source = useMemo(() => {
    if (assetGroups.length === 0) return;
    if (selectedSource) {
      const matched = assetGroups
        .find((group) => group.chain.id === selectedSource.chain)
        ?.assets.find((asset) => asset.token.address.toLowerCase() === selectedSource.address);
      if (matched) return { chain: selectedSource.chain, address: matched.token.address };
      if ((!bridge && !isChainsError) || (!streamed && !isBalancesError)) return;
    }
    const defaultGroup = bridge?.defaultChainId
      ? assetGroups.find((group) => group.chain.id === bridge.defaultChainId)
      : undefined;
    const defaultAsset = defaultGroup?.assets.find((asset) => asset.token.address === bridge?.defaultTokenAddress);
    const group = defaultAsset ? defaultGroup : assetGroups[0];
    const asset = defaultAsset ?? assetGroups[0]?.assets[0];
    if (group && asset) return { chain: group.chain.id, address: asset.token.address };
  }, [assetGroups, selectedSource, streamed, isBalancesError, bridge, isChainsError]);
  const isSourcesPending = (!bridge || (!source && !streamed)) && !isBalancesError && !isChainsError;
  const entry =
    requested.source?.chain === source?.chain && requested.source?.address === source?.address.toLowerCase()
      ? requested
      : { amount: 0n, whole: false };

  function changeAmount(amount: bigint, all = false) {
    const picked = source && { chain: source.chain, address: source.address.toLowerCase() };
    if (picked) setSelectedSource(picked);
    setRequested({ amount, source: picked, whole: all && amount > 0n });
  }

  const selectedGroup = assetGroups.find((group) => group.chain.id === source?.chain);
  const selectedAsset = selectedGroup?.assets.find((asset) => asset.token.address === source?.address);

  const sourceToken = selectedAsset?.token;
  const sourceBalance = selectedAsset?.balance ?? 0n;
  const { deployedChains, pendingChains, deployableChains } = useDeployments(account, remotes);
  const collateralAssets = useMemo(
    () =>
      new Map(
        networks.map((id) => [
          id,
          new Set(
            (id === chain.id || deployedChains.get(id) || deployableChains.has(id) ? (marketsOn(id) ?? []) : [])
              .filter(
                ({ asset, isFrozen, nonCollateral, symbol }) =>
                  !isFrozen &&
                  !nonCollateral &&
                  symbol !== "exaDAI" &&
                  !isRestricted(country, allowlists, { address: asset, chainId: id }),
              )
              .map(({ asset, symbol }) =>
                symbol === "exaWETH" && (protocols.get(id) ?? chain).nativeCurrency.symbol === "ETH"
                  ? zeroAddress
                  : asset.toLowerCase(),
              ),
          ),
        ]),
      ),
    [marketsOn, country, allowlists, deployedChains, deployableChains],
  );
  const tokensByChain = bridge?.tokensByChain;
  const collateralTokens = useMemo(
    () =>
      new Map(
        networks.map((id) => [
          id,
          (tokensByChain?.[id] ?? []).filter((token) => collateralAssets.get(id)?.has(token.address.toLowerCase())),
        ]),
      ),
    [tokensByChain, collateralAssets],
  );
  const destinationFor = useCallback(
    (chainId: number, { address, symbol }: Token) => {
      if (!isExaSender && chainId === chain.id) return { address, chain: chainId, symbol };
      if (!markets) return;
      const correlated =
        symbol in tokenCorrelation ? tokenCorrelation[symbol as keyof typeof tokenCorrelation] : undefined;
      const wanted = [...new Set([symbol, correlated ?? symbol])];
      for (const target of wanted) {
        const found = pick(chain.id, collateralTokens.get(chain.id), target);
        if (found) return found;
      }
      if (isRemoteMarketsLoading || pendingChains.size > 0 || !isKYCFetched) return;
      for (const id of isKYCApproved ? remotes : []) {
        if (!isExaSender && id === chainId) {
          if (collateralAssets.get(id)?.has(address.toLowerCase())) return { address, chain: id, symbol };
          continue;
        }
        for (const target of wanted) {
          const found = pick(id, collateralTokens.get(id), target);
          if (found) return found;
        }
      }
      const local = tokensByChain?.[chain.id];
      return (correlated ? pick(chain.id, local, correlated) : undefined) ?? pick(chain.id, local, "USDC");
    },
    [
      tokensByChain,
      collateralAssets,
      collateralTokens,
      markets,
      isRemoteMarketsLoading,
      pendingChains,
      isKYCFetched,
      isKYCApproved,
      isExaSender,
    ],
  );

  const sourceKey = source && keyOf(source.chain, source.address);
  const effectiveDestination =
    selectedDestination &&
    selectedDestination.source === sourceKey &&
    ((!isExaSender &&
      selectedDestination.chain === chain.id &&
      keyOf(selectedDestination.chain, selectedDestination.address) === sourceKey) ||
      collateralAssets.get(selectedDestination.chain)?.has(selectedDestination.address.toLowerCase()))
      ? selectedDestination
      : source && sourceToken
        ? destinationFor(source.chain, sourceToken)
        : undefined;

  const destinationChainId = effectiveDestination?.chain ?? chain.id;
  const destinationNetwork =
    chains?.find(({ id }) => id === destinationChainId)?.name ?? (protocols.get(destinationChainId) ?? chain).name;
  const isRemoteDestination = destinationChainId !== chain.id;
  const destinationTokens = tokensByChain?.[destinationChainId] ?? [];
  const isSameChain = !!effectiveDestination && source?.chain === effectiveDestination.chain;
  const isSwap = isSameChain && isExaSender;
  const isTransfer = isSameChain && !isExaSender;
  const sourceChain = chains?.find((chainItem) => chainItem.id === source?.chain);
  const nativeAddress = sourceChain?.nativeToken.address.toLowerCase();
  const isNativeSource = nativeAddress
    ? source?.address.toLowerCase() === nativeAddress
    : source?.address === zeroAddress;
  const sourceCapabilities: unknown =
    !isExaSender && source ? { ...capabilities?.[0], ...capabilities?.[source.chain] } : undefined;

  const destinationToken = destinationTokens.find((token) => token.address === effectiveDestination?.address);
  const receiveToken = isTransfer ? sourceToken : destinationToken;
  const pair = `${source?.chain}:${sourceToken?.address}:${destinationChainId}:${destinationToken?.address}`;
  const {
    amount: sourceAmount,
    reserve,
    reserved: gasReserve,
    reset,
  } = useReserve(sourceToken, sourceBalance, entry.amount, entry.whole, pair);
  function maximize(amount: bigint) {
    reset();
    changeAmount(amount, true);
  }
  const quoteInputs = `${pair}:${sourceAmount}`;
  const destinationMarketSymbol = receiveToken?.symbol === "WETH" ? "ETH" : receiveToken?.symbol;
  const destinationBalance = receiveToken
    ? destinationChainId === chain.id
      ? (externalAssets.find((asset) => asset.address.toLowerCase() === receiveToken.address.toLowerCase())?.amount ??
          0n) + (protocolAssets.find((asset) => asset.symbol === destinationMarketSymbol)?.floatingDepositAssets ?? 0n)
      : (accountBalances?.[destinationChainId]?.find(
          (item) => item.address.toLowerCase() === receiveToken.address.toLowerCase(),
        )?.amount ?? 0n) +
        (remoteMarkets[destinationChainId]?.find(({ asset, symbol }) =>
          receiveToken.address === zeroAddress
            ? symbol === "exaWETH"
            : asset.toLowerCase() === receiveToken.address.toLowerCase(),
        )?.floatingDepositAssets ?? 0n)
    : 0n;

  const destinationAssetGroups = useMemo(
    () =>
      networks.flatMap((id) => {
        const collateral = collateralAssets.get(id);
        const assets = (
          !isExaSender && id === source?.chain
            ? sourceToken && (id === chain.id || collateral?.has(sourceToken.address.toLowerCase()))
              ? [sourceToken]
              : []
            : (collateralTokens.get(id) ?? []).filter((token) => token.logoURI)
        ).map((token) => {
          const tokenAddress = token.address.toLowerCase();
          return {
            token: token.symbol === "wstETH" ? { ...token, name: "Wrapped Staked ETH" } : token,
            balance: balances?.[id]?.find((item) => item.address.toLowerCase() === tokenAddress)?.amount ?? 0n,
            usdValue: usdByToken?.[`${id}:${tokenAddress}`] ?? 0,
          };
        });
        if (assets.length === 0) return [];
        const chainData: Pick<Chain, "id" | "logoURI" | "name"> = chains?.find((item) => item.id === id) ?? {
          id,
          name: (protocols.get(id) ?? chain).name,
          logoURI: undefined,
        };
        return [
          {
            chain: chainData,
            assets,
            note:
              id === chain.id || !isKYCApproved
                ? undefined
                : t("Deposits on {{network}} earn yield. They are not used for your Exa Card.", {
                    network: chainData.name,
                  }),
          },
        ];
      }),
    [
      chains,
      balances,
      collateralTokens,
      collateralAssets,
      usdByToken,
      isExaSender,
      sourceToken,
      source?.chain,
      isKYCApproved,
      t,
    ],
  );

  const bridgeQuoteEnabled =
    !!senderAddress &&
    !!account &&
    !!source &&
    !!sourceToken &&
    !!destinationToken &&
    sourceAmount > 0n &&
    sourceAmount <= sourceBalance &&
    !isTransfer;

  const {
    data: bridgeQuote,
    dataUpdatedAt: quoteUpdatedAt,
    error: bridgeQuoteError,
    isFetching: isBridgeQuoteFetching,
    refetch: refetchQuote,
    // eslint-disable-next-line @tanstack/query/exhaustive-deps -- the trace only observes the quote
  } = useQuery<RouteFrom>({
    queryKey: [
      "bridge",
      "quote",
      senderAddress,
      account,
      source,
      sourceToken,
      destinationChainId,
      destinationToken,
      sourceAmount,
      isTransfer,
    ],
    queryFn: ({ queryKey }) => {
      if (
        !senderAddress ||
        !account ||
        !source ||
        !sourceToken ||
        !destinationToken ||
        sourceAmount === 0n ||
        isTransfer
      )
        throw new Error("invalid bridge parameters");
      return startSpan(
        {
          name: "bridge.quote",
          op: "bridge.quote",
          parentSpan: queryClient.getQueryData(queryKey) === undefined ? traceRef.current : null,
          onlyIfParent: true,
        },
        () =>
          getRouteFrom({
            fromChainId: source.chain,
            toChainId: destinationChainId,
            fromTokenAddress: sourceToken.address,
            toTokenAddress: destinationToken.address,
            fromAmount: sourceAmount,
            fromAddress: senderAddress,
            toAddress: account,
          }),
      );
    },
    enabled: bridgeQuoteEnabled,
    refetchInterval: 15_000,
    meta: { warnError: () => true },
  });

  const quote = bridgeQuote && !bridgeQuoteError ? bridgeQuote : undefined;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!quoteUpdatedAt) return;
    const timer = setTimeout(
      () => setNow(Math.max(Date.now(), quoteUpdatedAt + quoteValidity)),
      quoteUpdatedAt + quoteValidity - Date.now(),
    );
    return () => clearTimeout(timer);
  }, [quoteUpdatedAt]);
  const quoteExpired = !!quote && now >= quoteUpdatedAt + quoteValidity;
  useEffect(() => {
    mountedRef.current = true;
    const root = startNewTrace(() => startInactiveSpan({ name: "bridge", op: "bridge" }));
    traceRef.current = root;
    return () => {
      mountedRef.current = false;
      if (!sendingRef.current && root.isRecording()) {
        root.setStatus({ code: 2, message: failedRef.current ? "internal_error" : "cancelled" }).end();
      }
      if (sourceKeptRef.current) switchChain(ownerConfig, { chainId: chain.id }).catch(reportError);
    };
  }, []);
  function report(error: unknown) {
    sendingRef.current = false;
    const { authKnown } = reportError(error);
    if (!authKnown) failedRef.current = true;
    if (!mountedRef.current) {
      traceRef.current?.setStatus({ code: 2, message: failedRef.current ? "internal_error" : "cancelled" }).end();
    }
    return authKnown;
  }
  const toAmount = isTransfer
    ? sourceAmount
    : quote
      ? BigInt(quote.estimate.toAmount)
      : sourceAmount === 0n
        ? 0n
        : undefined;
  const approvalTokenAddress = source?.address && isAddress(source.address) ? source.address : undefined;
  const approvalSpenderAddress = quote?.estimate.approvalAddress;
  const approvalChainId = quote?.chainId;

  const canReadAllowance =
    !!senderAddress &&
    !!approvalTokenAddress &&
    approvalTokenAddress !== zeroAddress &&
    !isNativeSource &&
    !!approvalChainId &&
    !!approvalSpenderAddress &&
    approvalSpenderAddress !== zeroAddress &&
    isAddress(approvalSpenderAddress);

  const { data: allowanceData, refetch: refetchAllowance } = useReadContract({
    config: senderConfig,
    abi: erc20Abi,
    address: canReadAllowance ? approvalTokenAddress : undefined,
    chainId: canReadAllowance ? approvalChainId : undefined,
    functionName: "allowance",
    args: canReadAllowance ? ([senderAddress, approvalSpenderAddress] as const) : undefined,
    query: { enabled: canReadAllowance, staleTime: 0 },
  });

  const approvalRequired = canReadAllowance && (allowanceData ?? 0n) < sourceAmount;
  const lifiFeeUSD = (quote?.estimate.feeCosts ?? []).reduce((sum, { amountUSD }) => sum + Number(amountUSD), 0);
  const transactionFeeUSD = (quote?.estimate.gasCosts ?? [])
    .filter(({ type }) => type !== "APPROVE" || approvalRequired)
    .reduce((sum, { amountUSD }) => sum + Number(amountUSD), 0);

  const nativeGasReserve = useMemo(() => {
    if (!quote?.estimate.gasCosts || !nativeAddress) return 0n;
    const estimatedNativeGas = quote.estimate.gasCosts
      .filter(
        ({ type, token }) => (type !== "APPROVE" || approvalRequired) && token.address.toLowerCase() === nativeAddress,
      )
      .reduce((sum, { amount }) => sum + BigInt(amount), 0n);
    return (estimatedNativeGas * gasReserveBuffer) / 100n;
  }, [approvalRequired, quote, nativeAddress]);
  const nativeBalance =
    source && nativeAddress
      ? (bridge?.balancesByChain[source.chain]?.find((item) => item.token.address.toLowerCase() === nativeAddress)
          ?.balance ?? 0n)
      : 0n;
  const upfront = nativeGasReserve + (quote?.value ?? 0n);
  const relayed =
    !isNativeSource &&
    upfront > nativeBalance &&
    is(object({ alternateGasFees: object({ supported: literal(true) }) }), sourceCapabilities);

  const erc20GasReserve = useMemo(() => {
    if (!relayed || nativeGasReserve === 0n || !sourceChain || !sourceToken) return 0n;
    const nativeUsd = parseAmount(sourceChain.nativeToken.priceUSD, 18);
    const tokenUsd = parseAmount(sourceToken.priceUSD, 18);
    if (nativeUsd <= 0n || tokenUsd <= 0n) return 0n;
    return (
      (nativeGasReserve * nativeUsd * 10n ** BigInt(sourceToken.decimals)) /
      (tokenUsd * 10n ** BigInt(sourceChain.nativeToken.decimals))
    );
  }, [relayed, nativeGasReserve, sourceChain, sourceToken]);

  const reserveInSource = !!sourceToken && erc20GasReserve > 0n;
  const spend = isExaSender ? quote?.spend : undefined;
  const batch =
    isExaSender && quote && source
      ? routeCalls(quote, canReadAllowance ? (allowanceData ?? 0n) : maxUint256)
      : undefined;
  const {
    data: exaEstimate,
    isPlaceholderData: stale,
    isError: isEstimateError,
  } = useQuery({
    queryKey: ["bridge", "estimate", source, batch, spend],
    queryFn: () => {
      if (!source || !batch) throw new Error("missing bridge context");
      return estimateCalls(exaConfig, source.chain, batch, spend);
    },
    enabled: () => !!batch && Date.now() < quoteUpdatedAt + quoteValidity,
    placeholderData: keepPreviousData,
    retry: false,
    meta: { warnError: () => true },
  });
  const deficit = isExaSender && !stale ? exaEstimate?.shortfall : undefined;
  const shortfall = relayed ? (quote?.value ?? 0n) - nativeBalance : 0n;
  let insufficientBalance: boolean;
  if (isExaSender) {
    insufficientBalance = sourceAmount > sourceBalance || !!deficit;
  } else if (isNativeSource) {
    insufficientBalance = sourceAmount + nativeGasReserve > sourceBalance || upfront > nativeBalance;
  } else if (reserveInSource) {
    insufficientBalance = sourceAmount + erc20GasReserve > sourceBalance || shortfall > 0n;
  } else {
    insufficientBalance = sourceAmount > sourceBalance || upfront > nativeBalance;
  }

  const withinBalance = sourceAmount <= sourceBalance;
  const fee =
    deficit && withinBalance
      ? {
          reserve: deficit.amount,
          token: deficit.token,
          chain: deficit.native && !isNativeSource ? sourceChain?.name : undefined,
        }
      : shortfall > 0n && sourceChain
        ? { reserve: shortfall, token: sourceChain.nativeToken, chain: sourceChain.name }
        : reserveInSource && withinBalance
          ? { reserve: erc20GasReserve, token: sourceToken, chain: undefined }
          : !isExaSender && sourceChain && withinBalance
            ? {
                reserve: upfront - (isNativeSource && quote ? sourceAmount : 0n),
                token: sourceChain.nativeToken,
                chain: isNativeSource ? undefined : sourceChain.name,
              }
            : undefined;

  const reducible =
    insufficientBalance &&
    !!fee &&
    fee.token.address.toLowerCase() === source?.address.toLowerCase() &&
    fee.reserve < sourceBalance;
  if (reducible) reserve(fee.reserve);
  const feeMessage = fee
    ? t(
        fee.chain
          ? "Add ~{{amount}} {{symbol}} on {{chain}} for network fees."
          : "Keep ~{{amount}} {{symbol}} for network fees.",
        {
          amount: format(fee.reserve, fee.token, language),
          symbol: fee.token.symbol,
          chain: fee.chain,
        },
      )
    : t("Amount exceeds available balance.");

  const transferSimulationEnabled =
    isTransfer &&
    !isNativeSource &&
    !!senderAddress &&
    !!account &&
    !!sourceToken &&
    sourceAmount > 0n &&
    !insufficientBalance;

  const {
    data: transferSimulation,
    error: transferSimulationError,
    isPending: isSimulatingTransfer,
  } = useEstimateContractGas({
    config: senderConfig,
    account: senderAddress,
    chainId: transferSimulationEnabled ? source.chain : undefined,
    address: transferSimulationEnabled ? getAddress(source.address) : undefined,
    abi: parseAbi(["function transfer(address to, uint256 amount)"]),
    functionName: "transfer",
    args: transferSimulationEnabled ? ([getAddress(account), sourceAmount] as const) : undefined,
    query: { enabled: transferSimulationEnabled, meta: { warnError: () => true } },
  });

  const {
    mutateAsync: executeBridge,
    isPending: isBridging,
    isSuccess: isBridgeSuccess,
    isError: isBridgeError,
    reset: resetBridgeMutation,
  } = useSingleMutation<unknown, unknown, { at: number; route: RouteFrom }>({
    retry: false,
    mutationKey: ["bridge", "execute"],
    onMutate: ({ route }) => {
      if (!sourceToken || !destinationToken) return;
      setBridgePreview({
        operation: isSwap ? "swap" : "bridge",
        sourceToken,
        sourceAmount: BigInt(route.estimate.fromAmount),
      });
    },
    mutationFn: async (variables, { client }) => {
      const { at, route: from } = variables;
      const submission = client
        .getMutationCache()
        .find({ predicate: ({ state }) => state.variables === variables })?.mutationId;
      if (!senderAddress || !source || !account) throw new Error("missing bridge context");
      if (isTransfer) throw new Error("invalid bridge context");
      const root = traceRef.current;
      sendingRef.current = true;
      root?.setAttributes({
        "bridge.operation": isSwap ? "swap" : "bridge",
        "bridge.sender": isExaSender ? "exa" : "wallet",
        "bridge.provider": from.tool,
        "bridge.from": source.chain,
        "bridge.to": destinationChainId,
        "bridge.asset": sourceToken?.symbol,
        "bridge.quote.age": Date.now() - at,
      });
      const spender = from.estimate.approvalAddress;
      const requiresApproval =
        !!spender &&
        spender !== zeroAddress &&
        source.address !== zeroAddress &&
        isAddress(spender) &&
        isAddress(source.address);

      let currentAllowance = allowanceData;
      if (requiresApproval) {
        setBridgeStatus(t("Checking allowance..."));
        try {
          const result = await startSpan({ name: "bridge.allowance", op: "bridge.allowance", parentSpan: root }, () =>
            refetchAllowance(),
          );
          if (result.data !== undefined) {
            currentAllowance = result.data;
          }
        } catch (error) {
          reportError(error);
          currentAllowance = 0n;
        }
      }
      if (!isExaSender) {
        setBridgeStatus(
          t("Switching to {{chain}}...", { chain: selectedGroup?.chain.name ?? `Chain ${from.chainId}` }),
        );
        await startSpan({ name: "wallet.switch", op: "wallet.switch", parentSpan: root }, () =>
          switchChain(senderConfig, { chainId: source.chain }),
        );
      }
      sourceKeptRef.current = false;
      let expired = false;
      try {
        if (Date.now() >= at + quoteValidity) {
          expired = true;
          setRefreshed(quoteInputs);
          refetchQuote().catch(reportError);
          return false;
        }
        setBridgeStatus(t("Submitting bridge transaction..."));
        const calls = routeCalls(from, requiresApproval ? (currentAllowance ?? 0n) : maxUint256);
        const forceAtomic = is(object({ atomic: object({ status: literal("supported") }) }), sourceCapabilities);
        const sent = await startSpan({ name: "wallet.send", op: "wallet.send", parentSpan: root }, () =>
          isExaSender
            ? sendCallsTx({
                chainId: source.chain,
                forceAtomic,
                calls,
                capabilities: {
                  spend: from.spend,
                  retry: () => setBridgeStatus(t("Retrying bridge transaction...")),
                },
              })
            : sendOwnerCalls({
                account: senderAddress,
                chainId: source.chain,
                forceAtomic,
                experimental_fallback: true,
                calls,
              }),
        );
        const tracked = destinationToken && {
          amount: from.toAmount,
          duration: from.estimate.executionDuration,
          fromChain: source.chain,
          toChain: destinationChainId,
          tool: from.tool,
          toToken: destinationToken,
          wallet: !isExaSender,
        };
        const bundle = isHex(sent.id) ? sent.id : stringToHex(sent.id);
        if (tracked) {
          track(
            account,
            { ...tracked, bundle: sent.id, id: bundle },
            { submission, trace: root && { parent: spanToTraceHeader(root), start: Date.now() } },
          );
        }
        const { status, hash } = await startSpan(
          { name: "wallet.receipt", op: "wallet.receipt", parentSpan: root },
          () => callsResult(senderConfig, sent.id),
        );
        if (status === "failure") {
          fail(account, bundle);
          throw new Error("failed to submit bridge transaction");
        }
        if (hash && tracked) track(account, { ...tracked, id: hash }, { replaces: bundle, submission });
        setBridgeStatus(t("Bridge transaction submitted"));
      } finally {
        const keep = !isExaSender && expired && mountedRef.current;
        sourceKeptRef.current = keep;
        if (!isExaSender && !keep) await switchChain(senderConfig, { chainId: chain.id }).catch(reportError);
      }
    },
    onSuccess: (sent) => {
      sendingRef.current = false;
      if (sent === false) {
        if (!mountedRef.current) {
          traceRef.current
            ?.setAttribute("bridge.reason", "quote expired")
            .setStatus({ code: 2, message: "cancelled" })
            .end();
        }
        toast.warning(
          mountedRef.current
            ? t("The quote expired. Review the new amount and confirm again.")
            : t("The quote expired. Nothing was sent. Please try again."),
          { duration: 3000 },
        );
        setBridgePreview(undefined);
        resetBridgeMutation();
        return;
      }
      traceRef.current?.setStatus({ code: 1 }).end();
      toast.success(
        bridgePreview?.operation === "swap" ? t("Swap transaction submitted") : t("Bridge transaction submitted"),
        { duration: 1000 },
      );
      const accounts = senderAddress ? [senderAddress] : [];
      if (account && account.toLowerCase() !== senderAddress?.toLowerCase()) accounts.push(account);
      Promise.all(
        accounts.map((item) =>
          queryClient
            .cancelQueries({ queryKey: balancesOptions(item).queryKey })
            .then(() => queryClient.fetchQuery({ ...balancesOptions(item), staleTime: 0 }))
            .catch(reportError),
        ),
      ).catch(reportError);
    },
    onError(error) {
      if (report(error)) {
        setBridgePreview(undefined);
        resetBridgeMutation();
        return;
      }
      toast.error(
        bridgePreview?.operation === "swap"
          ? t("Swap failed. Please try again.")
          : t("Bridge failed. Please try again."),
        { duration: 1000 },
      );
    },
    onSettled: () => {
      setBridgeStatus(undefined);
    },
  });

  const {
    mutateAsync: executeTransfer,
    isPending: isTransferring,
    isSuccess: isTransferSuccess,
    isError: isTransferError,
    reset: resetTransferMutation,
  } = useSingleMutation<unknown, unknown>({
    retry: false,
    mutationKey: ["bridge", "transfer"],
    onMutate: () => {
      if (!sourceToken) return;
      setBridgePreview({ operation: "transfer", sourceToken, sourceAmount });
    },
    mutationFn: async () => {
      if (!senderAddress || !source || !account) throw new Error("missing transfer context");
      if (!isTransfer) throw new Error("transfer mutation invoked for different chains");
      const root = traceRef.current;
      sendingRef.current = true;
      root?.setAttributes({
        "bridge.operation": "transfer",
        "bridge.sender": "wallet",
        "bridge.from": source.chain,
        "bridge.to": source.chain,
        "bridge.asset": sourceToken?.symbol,
      });
      await startSpan({ name: "wallet.switch", op: "wallet.switch", parentSpan: root }, () =>
        switchChain(senderConfig, { chainId: source.chain }),
      );
      try {
        setBridgeStatus(t("Submitting transfer transaction..."));
        if (!isNativeSource && !transferSimulation) throw new Error("missing transfer simulation");
        const call =
          transferSimulation && !isNativeSource
            ? {
                to: transferSimulation.request.address,
                data: encodeFunctionData(transferSimulation.request),
                dataSuffix: transferSimulation.request.dataSuffix,
              }
            : { to: getAddress(account), value: sourceAmount };
        const { id } = await startSpan({ name: "wallet.send", op: "wallet.send", parentSpan: root }, () =>
          sendOwnerCalls({ account: senderAddress, chainId: source.chain, experimental_fallback: true, calls: [call] }),
        );
        if (
          (await startSpan({ name: "wallet.receipt", op: "wallet.receipt", parentSpan: root }, () =>
            callsStatus(senderConfig, id),
          )) === "failure"
        ) {
          throw new Error("failed to submit transfer transaction");
        }
        setBridgeStatus(t("Transfer transaction submitted"));
      } finally {
        if (source.chain !== chain.id) await switchChain(senderConfig, { chainId: chain.id }).catch(reportError);
      }
    },
    onSuccess: async () => {
      toast.success(t("Transfer transaction submitted"), { duration: 1000 });
      await startSpan({ name: "balance", op: "balance", parentSpan: traceRef.current }, () =>
        Promise.all([
          queryClient.invalidateQueries({ queryKey: balancesOptions(senderAddress).queryKey }),
          queryClient.invalidateQueries({
            queryKey: balancesOptions(account).queryKey,
            refetchType:
              isNativeSource ||
              marketsOn(destinationChainId)?.some(({ asset }) => asset.toLowerCase() === source?.address.toLowerCase())
                ? "none"
                : "active",
          }),
        ]),
      );
      sendingRef.current = false;
      traceRef.current?.setStatus({ code: 1 }).end();
    },
    onError(error) {
      if (report(error)) {
        setBridgePreview(undefined);
        resetTransferMutation();
        return;
      }
      toast.error(t("Transfer failed. Please try again."), { duration: 1000 });
    },
    onSettled: () => {
      setBridgeStatus(undefined);
    },
  });

  const isLoadingAssets = isSourcesPending && (!bridge || assetGroups.length === 0);
  const isTransferSimulationPending = transferSimulationEnabled && isSimulatingTransfer;
  const isBridgeQuoteLoading = bridgeQuoteEnabled && isBridgeQuoteFetching;

  const bridgeQuoteReady = !!quote;
  const canShowBridgeQuote = !isTransfer && bridgeQuoteReady;
  const processing =
    !!bridgePreview &&
    (isBridging || isBridgeSuccess || isBridgeError || isTransferring || isTransferSuccess || isTransferError);

  const isActionDisabled =
    isSourcesPending ||
    isLoadingAssets ||
    isBridgeQuoteLoading ||
    isBridging ||
    isTransferring ||
    (isTransfer && !isNativeSource && (!transferSimulation || !!transferSimulationError)) ||
    !senderAddress ||
    !account ||
    !sourceToken ||
    sourceAmount === 0n ||
    insufficientBalance ||
    (!!batch && (!exaEstimate || stale)) ||
    (isRemoteDestination && !isKYCFetched) ||
    (!isTransfer && (!bridgeQuoteReady || quoteExpired));

  const statusMessage =
    isBridging || isTransferring
      ? (bridgeStatus ?? (isTransferring ? t("Transferring...") : t("Bridging...")))
      : isTransferSimulationPending
        ? t("Simulating transfer...")
        : isBridgeQuoteLoading || (!isTransfer && quoteExpired)
          ? t("Fetching best route...")
          : undefined;

  const focused = useIsFocused();
  useCover(focused && processing);

  if (processing) {
    const status =
      isBridgeError || isTransferError ? "error" : isBridgeSuccess || isTransferSuccess ? "success" : "pending";
    const errorTitle = {
      bridge: t("Bridge failed"),
      swap: t("Swap failed"),
      transfer: t("Transfer failed"),
    }[bridgePreview.operation];

    const amount = Number(formatUnits(bridgePreview.sourceAmount, bridgePreview.sourceToken.decimals));
    const price = Number(bridgePreview.sourceToken.priceUSD);
    const usdValue = Number.isNaN(amount) || Number.isNaN(price) ? 0 : amount * price;
    return (
      <ProcessingScreen
        status={status}
        title={
          status === "error"
            ? errorTitle
            : status === "success"
              ? t("Add funds request sent")
              : t("Processing add funds request")
        }
        symbol={bridgePreview.sourceToken.symbol}
        logoURI={bridgePreview.sourceToken.logoURI}
        chainId={bridgePreview.sourceToken.chainId}
        amount={`${amount.toLocaleString(language, {
          maximumFractionDigits: Math.min(6, bridgePreview.sourceToken.decimals),
        })} ${bridgePreview.sourceToken.symbol}`}
        usdValue={`$${usdValue.toLocaleString(language, { style: "decimal", minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
        onClose={() => {
          if (status !== "pending") {
            setRequested({ amount: 0n, whole: false });
            setBridgePreview(undefined);
            resetBridgeMutation();
            resetTransferMutation();
          }
          router.dismissTo(fundingExit("/activity"));
        }}
      />
    );
  }

  return (
    <AnimatedView flex={1} exiting={FadeOut.duration(250)}>
      <SafeView fullScreen keyboard>
        <View fullScreen>
          <View
            padded
            flexDirection="row"
            gap="s3_5"
            paddingBottom="s4"
            justifyContent="space-between"
            alignItems="center"
          >
            <IconButton
              icon={ArrowLeft}
              aria-label={t("Back")}
              onBack={() => {
                back(() => {
                  router.dismissTo("/(main)/(home)");
                });
              }}
            />
            <Text primary emphasized subHeadline>
              {t("Deposit")}
            </Text>
            <IconButton
              icon={CircleHelp}
              aria-label={t("Help")}
              onPress={() => {
                openBrowser("https://li.fi/").catch(reportError); // TODO replace with article
              }}
            />
          </View>
          <ScrollView
            showsVerticalScrollIndicator={false}
            flex={1}
            refreshControl={<RefreshControl onRefresh={refresh} />}
          >
            <View padded>
              <YStack gap="s5">
                {(isLoadingAssets || assetGroups.length === 0) && (
                  <View
                    borderWidth={1}
                    borderColor={isLoadingAssets ? "borderNeutralSoft" : "borderWarningStrong"}
                    backgroundColor={isLoadingAssets ? "backgroundSoft" : "interactiveBaseWarningSoftDefault"}
                    borderRadius="r3"
                    padding="s4"
                    gap="s3"
                  >
                    {isLoadingAssets ? (
                      <>
                        <Skeleton height={20} width="60%" />
                        <Skeleton height={16} width="80%" />
                        <Skeleton height={48} width="100%" radius={12} />
                      </>
                    ) : (
                      <>
                        <Text emphasized callout color="interactiveOnBaseWarningSoft">
                          {t("No external assets detected")}
                        </Text>
                        <Text footnote color="interactiveOnBaseWarningSoft">
                          {t("Top up an external wallet supported by LI.FI to unlock bridging into {{chain}}.", {
                            chain: chain.name,
                          })}
                        </Text>
                      </>
                    )}
                    {assetGroups.length === 0 && !isExaSender && method !== "siwe" && (
                      <Text
                        role="button"
                        tabIndex={0}
                        alignSelf="flex-start"
                        cursor="pointer"
                        opacity="press:0.7"
                        emphasized
                        footnote
                        color="interactiveTextBrandDefault"
                        hitSlop={16}
                        onPress={switchWallet}
                        onKeyDown={(event) => {
                          if (event.key !== "Enter" && event.key !== " ") return;
                          event.preventDefault();
                          switchWallet();
                        }}
                      >
                        {t("Choose another wallet")}
                      </Text>
                    )}
                  </View>
                )}
                {assetGroups.length > 0 && (
                  <TokenInput
                    label={t("Send from")}
                    subLabel={
                      senderEnsName
                        ? `${senderEnsName} | ${shortenHex(senderAddress ?? zeroAddress, 4, 6)}`
                        : shortenHex(senderAddress ?? zeroAddress, 4, 6)
                    }
                    token={sourceToken}
                    amount={sourceAmount}
                    balance={sourceBalance}
                    isLoading={isSourcesPending}
                    disabled={!sourceToken}
                    isActive
                    max={entry.whole}
                    onTokenSelect={() => {
                      if (assetGroups.length > 0) setAssetSheetOpen(true);
                    }}
                    onChange={changeAmount}
                    onUseMax={maximize}
                  />
                )}
                {!isTransfer && !isSourcesPending && assetGroups.length > 0 && destinationTokens.length === 0 && (
                  <View
                    borderWidth={1}
                    borderColor="borderWarningStrong"
                    backgroundColor="interactiveBaseWarningSoftDefault"
                    borderRadius="r3"
                    padding="s4"
                    gap="s3"
                  >
                    <Text emphasized callout color="interactiveOnBaseWarningSoft">
                      {t("Something went wrong. Please try again.")}
                    </Text>
                  </View>
                )}
                {receiveToken && (
                  <YStack
                    borderWidth={1}
                    borderColor={destinationModalOpen ? "borderBrandStrong" : "borderNeutralSoft"}
                    backgroundColor="backgroundSoft"
                    borderRadius="r3"
                    padding="s4_5"
                    gap="s3"
                  >
                    <XStack alignItems="center" justifyContent="space-between">
                      <YStack gap="s1">
                        <Text emphasized subHeadline color="uiNeutralPrimary">
                          {t("Receive on")}
                        </Text>
                        <Text footnote color="uiNeutralSecondary">
                          {t("Exa Account on {{network}}", { network: destinationNetwork })} |{" "}
                          {shortenHex(account ?? zeroAddress, 4, 6)}
                        </Text>
                      </YStack>
                    </XStack>
                    <YStack gap="s3_5">
                      <Pressable
                        role="button"
                        aria-label={t("Select asset to receive")}
                        onPress={() => {
                          if (destinationTokens.length > 0) setDestinationModalOpen(true);
                        }}
                        hitSlop={10}
                        style={({ pressed }) => ({ opacity: pressed ? 0.85 : 1, width: "100%" })}
                      >
                        <XStack gap="s3_5" alignItems="center" justifyContent="space-between" flex={1}>
                          <XStack gap="s3_5" alignItems="center" flex={1}>
                            <View width="s7" height="s7" position="relative">
                              <AssetLogo
                                symbol={receiveToken.symbol}
                                uri={receiveToken.logoURI}
                                chainId={receiveToken.chainId}
                                width={40}
                                height={40}
                              />
                              <View
                                position="absolute"
                                bottom="s0"
                                right="s0"
                                borderWidth={1}
                                borderColor="white"
                                borderRadius="r_0"
                                overflow="hidden"
                              >
                                <ChainLogo chainId={destinationChainId} size={20} />
                              </View>
                            </View>
                            <YStack flex={1}>
                              {!!account && sourceAmount > 0n && !insufficientBalance && isBridgeQuoteLoading ? (
                                <Skeleton height={28} width="60%" />
                              ) : (
                                <Text
                                  primary
                                  emphasized
                                  title
                                  textAlign="left"
                                  flex={1}
                                  width="100%"
                                  color="uiNeutralSecondary"
                                >
                                  {toAmount === undefined
                                    ? "—"
                                    : Number(formatUnits(toAmount, receiveToken.decimals)).toLocaleString(language, {
                                        minimumFractionDigits: 0,
                                        maximumFractionDigits: receiveToken.decimals,
                                        useGrouping: false,
                                      })}
                                </Text>
                              )}
                              <XStack justifyContent="space-between" alignItems="center" flex={1}>
                                {!!account && sourceAmount > 0n && !insufficientBalance && isBridgeQuoteLoading ? (
                                  <Skeleton height={16} width={100} />
                                ) : (
                                  <Text callout color="uiNeutralPlaceholder">
                                    {toAmount === undefined
                                      ? "—"
                                      : `≈$${Number(
                                          formatUnits(
                                            (toAmount * parseAmount(receiveToken.priceUSD, 18)) / WAD,
                                            receiveToken.decimals,
                                          ),
                                        ).toLocaleString(language, {
                                          style: "decimal",
                                          minimumFractionDigits: 2,
                                          maximumFractionDigits: 2,
                                        })}`}
                                  </Text>
                                )}
                                <Text footnote color="uiNeutralSecondary" textAlign="right">
                                  {t("Balance: {{value}}", {
                                    value: `$${Number(
                                      formatUnits(
                                        (destinationBalance * parseAmount(receiveToken.priceUSD, 18)) / WAD,
                                        receiveToken.decimals,
                                      ),
                                    ).toLocaleString(language, {
                                      style: "decimal",
                                      minimumFractionDigits: 2,
                                      maximumFractionDigits: 2,
                                    })}`,
                                  })}
                                </Text>
                              </XStack>
                            </YStack>
                          </XStack>
                        </XStack>
                      </Pressable>
                      {isRemoteDestination && isKYCApproved && (
                        <Text footnote color="uiNeutralSecondary">
                          {t("Deposits on {{network}} earn yield. They are not used for your Exa Card.", {
                            network: destinationNetwork,
                          })}
                        </Text>
                      )}
                    </YStack>
                  </YStack>
                )}
                {senderAddress &&
                  account &&
                  sourceToken &&
                  destinationToken &&
                  !isBridgeQuoteLoading &&
                  canShowBridgeQuote &&
                  sourceAmount > 0n &&
                  !insufficientBalance && (
                    <YStack gap="s3_5">
                      {quote.estimate.toAmountMin && (
                        <QuoteRow
                          label={t("Minimum received")}
                          value={`${Number(
                            formatUnits(BigInt(quote.estimate.toAmountMin), destinationToken.decimals),
                          ).toLocaleString(language, { maximumSignificantDigits: 6 })} ${destinationToken.symbol}`}
                        />
                      )}
                      <QuoteRow
                        label={t("LI.FI fee")}
                        value={`US$ ${lifiFeeUSD.toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
                      />
                      <QuoteRow
                        label={t("Transaction fee")}
                        value={`US$ ${transactionFeeUSD.toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
                      />
                      <QuoteRow label={t("Bridge and swap via")} value={quote.tool ?? quote.estimate.tool} />
                      <QuoteRow label={t("Max slippage")} value={`${bridgeSlippage * 100}%`} />
                    </YStack>
                  )}
                {statusMessage && (
                  <XStack gap="s3" alignItems="center">
                    <Spinner color="uiBrandSecondary" size="small" />
                    <Text footnote color="uiNeutralSecondary">
                      {statusMessage}
                    </Text>
                  </XStack>
                )}
                {refreshed === quoteInputs && !isBridging && (
                  <Text caption2 color="interactiveOnBaseWarningSoft">
                    {t("The quote expired. Review the new amount and confirm again.")}
                  </Text>
                )}
                {bridgeQuoteError && senderAddress && account && sourceAmount > 0n && !insufficientBalance && (
                  <Text caption2 color="interactiveOnBaseWarningSoft">
                    {t("Unable to fetch a bridge quote right now. Please adjust the amount or try again later.")}
                  </Text>
                )}
                {isEstimateError && senderAddress && account && sourceAmount > 0n && !insufficientBalance && (
                  <Text caption2 color="interactiveOnBaseWarningSoft">
                    {t("We couldn’t estimate the network fee. Please adjust the amount or try again later.")}
                  </Text>
                )}
                {transferSimulationError &&
                  isTransfer &&
                  !isNativeSource &&
                  sourceAmount > 0n &&
                  !insufficientBalance && (
                    <Text caption2 color="interactiveOnBaseWarningSoft">
                      {t("Unable to simulate a transfer right now. Please adjust the amount or try again later.")}
                    </Text>
                  )}
              </YStack>
            </View>
          </ScrollView>
          <View padded>
            <YStack
              gap="s4"
              borderTopWidth={quote?.estimate.approvalAddress ? 1 : 0}
              borderColor="borderNeutralSoft"
              paddingTop="s3"
            >
              {quote?.estimate.approvalAddress && (
                <YStack>
                  <XStack gap="s4" alignItems="flex-start" paddingTop="s3">
                    <View>
                      <Clock size={16} width={16} height={16} color="uiInfoSecondary" />
                    </View>
                    <XStack flex={1}>
                      <Text caption2 color="uiNeutralPlaceholder">
                        {t("Bridging assets may take up to 10 minutes.")}
                      </Text>
                    </XStack>
                  </XStack>
                </YStack>
              )}
              {!isExaSender && (isTransfer || !!quote) && (
                <XStack gap="s4" alignItems="flex-start">
                  <View>
                    <Wallet size={16} width={16} height={16} color="uiInfoSecondary" />
                  </View>
                  <XStack flex={1}>
                    <Text caption2 color="uiNeutralPlaceholder">
                      {t("You must confirm the transactions on your external wallet.")}
                    </Text>
                  </XStack>
                </XStack>
              )}
              {isRemoteDestination && isKYCFetched && !isKYCApproved && (
                <View
                  borderWidth={1}
                  borderColor="borderWarningStrong"
                  backgroundColor="interactiveBaseWarningSoftDefault"
                  borderRadius="r3"
                  padding="s4"
                  gap="s3"
                >
                  <Text emphasized callout color="interactiveOnBaseWarningSoft">
                    {t("Verify your identity to use these funds")}
                  </Text>
                  <Text footnote color="interactiveOnBaseWarningSoft">
                    {t(
                      "Funds you send to {{network}} stay in your Exa Account on {{network}}. They do not earn yield until you verify your identity.",
                      { network: destinationNetwork },
                    )}
                  </Text>
                </View>
              )}
              {insufficientBalance && !isCapabilitiesLoading ? (
                <XStack
                  gap="s4"
                  alignItems="center"
                  backgroundColor="interactiveBaseErrorSoftDefault"
                  borderRadius="r3"
                  paddingHorizontal="s4"
                  paddingVertical="s3"
                >
                  <OctagonX size={16} color="uiErrorSecondary" />
                  <Text caption2 color="uiErrorSecondary" flex={1}>
                    {feeMessage}
                  </Text>
                  {reducible && !gasReserve && (
                    <View
                      role="button"
                      cursor="pointer"
                      hitSlop={16}
                      onPress={() => {
                        maximize(sourceBalance);
                      }}
                    >
                      <Text caption2 emphasized color="uiErrorSecondary">
                        {t("Use max")}
                      </Text>
                    </View>
                  )}
                </XStack>
              ) : (
                gasReserve > 0n &&
                sourceToken && (
                  <XStack
                    gap="s4"
                    alignItems="center"
                    backgroundColor="interactiveBaseInformationSoftDefault"
                    borderRadius="r3"
                    paddingHorizontal="s4"
                    paddingVertical="s3"
                  >
                    <Info size={16} color="uiInfoSecondary" />
                    <Text caption2 color="uiInfoSecondary" flex={1}>
                      {t("MAX keeps ~{{amount}} {{symbol}} for network fees.", {
                        amount: display(gasReserve, sourceToken.decimals, language),
                        symbol: sourceToken.symbol,
                      })}
                    </Text>
                  </XStack>
                )
              )}
              <Button
                primary
                width="100%"
                alignItems="center"
                onPress={() => {
                  if (isTransfer) {
                    executeTransfer().catch(reportError);
                    return;
                  }
                  if (!quote) return;
                  setRefreshed(undefined);
                  executeBridge({ at: quoteUpdatedAt, route: quote }).catch(reportError);
                }}
                disabled={isActionDisabled}
                loading={isBridging || isTransferring}
              >
                <Button.Text>
                  {sourceToken
                    ? isTransfer
                      ? t("Transfer {{symbol}}", { symbol: sourceToken.symbol })
                      : isSwap
                        ? t("Swap {{symbol}}", { symbol: sourceToken.symbol })
                        : t("Bridge {{symbol}}", { symbol: sourceToken.symbol })
                    : t("Select token")}
                </Button.Text>
                <Button.Icon>
                  <Repeat />
                </Button.Icon>
              </Button>
            </YStack>
          </View>
          <AssetSelectSheet
            label={t("Select asset to send")}
            open={assetSheetOpen}
            onClose={() => {
              setAssetSheetOpen(false);
            }}
            groups={assetGroups}
            selected={source}
            onSelect={(chainId, token) => {
              const correlatedSymbol =
                token.symbol in tokenCorrelation
                  ? tokenCorrelation[token.symbol as keyof typeof tokenCorrelation]
                  : undefined;
              const destination = destinationFor(chainId, token);
              if (
                destination &&
                destination.symbol === correlatedSymbol &&
                destination.symbol !== token.symbol &&
                (isExaSender || chainId !== destination.chain)
              ) {
                setAssetMatch({ chainId, destination, token });
                return;
              }
              if (keyOf(chainId, token.address) !== sourceKey) setRequested({ amount: 0n, whole: false });
              setSelectedSource({ chain: chainId, address: token.address.toLowerCase() });
            }}
          />
          <AssetMatchSheet
            open={assetMatch !== undefined}
            sourceSymbol={assetMatch?.token.symbol ?? ""}
            sourceChainId={assetMatch?.chainId}
            destinationChainId={assetMatch?.destination.chain}
            destinationSymbol={assetMatch?.destination.symbol ?? ""}
            onClose={() => setAssetMatch(undefined)}
            onConfirm={() => {
              if (!assetMatch) return;
              if (keyOf(assetMatch.chainId, assetMatch.token.address) !== sourceKey) {
                setRequested({ amount: 0n, whole: false });
              }
              setSelectedSource({ chain: assetMatch.chainId, address: assetMatch.token.address.toLowerCase() });
              setSelectedDestination({
                address: assetMatch.destination.address,
                chain: assetMatch.destination.chain,
                source: keyOf(assetMatch.chainId, assetMatch.token.address),
              });
              setAssetMatch(undefined);
            }}
            onSelectAnother={() => {
              setAssetMatch(undefined);
              setAssetSheetOpen(true);
            }}
          />
          <AssetSelectSheet
            hideBalances
            label={t("Select asset to receive")}
            open={destinationModalOpen}
            onClose={() => {
              setDestinationModalOpen(false);
            }}
            groups={destinationAssetGroups}
            selected={receiveToken ? { chain: destinationChainId, address: receiveToken.address } : undefined}
            onSelect={(chainId, token) => {
              if (sourceKey) setSelectedDestination({ chain: chainId, address: token.address, source: sourceKey });
              setDestinationModalOpen(false);
            }}
          />
        </View>
      </SafeView>
    </AnimatedView>
  );
}

function QuoteRow({ label, value }: { label: string; value: string }) {
  return (
    <XStack justifyContent="space-between" alignItems="flex-start" flexWrap="wrap" gap="s2">
      <Text caption color="uiNeutralSecondary">
        {label}
      </Text>
      <Text caption color="uiNeutralPrimary" textAlign="right" flexShrink={1}>
        {value}
      </Text>
    </XStack>
  );
}

function ProcessingScreen({
  amount,
  chainId,
  logoURI,
  onClose,
  status,
  symbol,
  title,
  usdValue,
}: {
  amount: string;
  chainId: number;
  logoURI?: string;
  onClose: () => void;
  status: "error" | "pending" | "success";
  symbol: string;
  title: string;
  usdValue: string;
}) {
  const cascade = useCascade();
  const { t } = useTranslation();
  const takeover = useTakeover(status, status === "pending" ? undefined : status);
  const pending = status === "pending";
  return (
    <View flex={1}>
      {takeover.hold(
        <GradientScrollView variant={status === "error" ? "error" : status === "success" ? "success" : "neutral"}>
          <View flex={1}>
            <YStack gap="s7" paddingBottom="s9">
              <IconButton alignSelf="flex-start" icon={X} aria-label={t("Close")} onPress={onClose} />
              <YStack gap="s4_5" justifyContent="center" alignItems="center">
                <Animation
                  {...cascade(0)}
                  ref={takeover.to}
                  name="status"
                  trigger={status === "error" ? "fail" : status === "success" ? "succeed" : "wait"}
                  width="s11"
                  height="s11"
                  margin={-8}
                  fallback={
                    <Square
                      size="s10"
                      borderRadius="r4"
                      backgroundColor={
                        status === "error"
                          ? "interactiveBaseErrorSoftDefault"
                          : status === "success"
                            ? "interactiveBaseSuccessSoftDefault"
                            : "backgroundStrong"
                      }
                    >
                      {pending && <ExaSpinner backgroundColor="transparent" color="uiNeutralPrimary" />}
                      {status === "success" && <Check size={48} color="uiSuccessSecondary" strokeWidth={2} />}
                      {status === "error" && <X size={48} color="uiErrorSecondary" strokeWidth={2} />}
                    </Square>
                  }
                />
                <YStack {...cascade(1)} gap="s3" justifyContent="center" alignItems="center">
                  <Text secondary body>
                    {title}
                  </Text>
                </YStack>
                <XStack {...cascade(2)} gap="s3" alignItems="center">
                  <AssetLogo symbol={symbol} uri={logoURI} chainId={chainId} width={32} height={32} />
                  <Text title primary color="uiNeutralPrimary">
                    {amount}
                  </Text>
                </XStack>
                <Text {...cascade(3)} emphasized secondary body textAlign="center">
                  {usdValue}
                </Text>
              </YStack>
            </YStack>
          </View>
          {!pending && (
            <YStack flex={2} justifyContent="flex-end" gap="s5" alignItems="center" paddingBottom="s6">
              {status === "success" && (
                <Button primary width="100%" onPress={onClose}>
                  <Button.Text>{t("View requests")}</Button.Text>
                  <Button.Icon>
                    <ArrowRight />
                  </Button.Icon>
                </Button>
              )}
              <Pressable onPress={onClose}>
                <Text emphasized footnote color="uiBrandSecondary" textAlign="center">
                  {t("Close")}
                </Text>
              </Pressable>
            </YStack>
          )}
        </GradientScrollView>,
      )}
      {takeover.overlay}
    </View>
  );
}

const networks = [chain.id, ...[...protocols.keys()].filter((id) => id !== chain.id)];
const remotes = networks.slice(1);

function byNetwork<T>(results: { data?: { markets?: T }; isLoading: boolean }[]): {
  data: Partial<Record<number, T>>;
  isLoading: boolean;
} {
  return {
    data: Object.fromEntries(remotes.map((chainId, index) => [chainId, results[index]?.data?.markets])),
    isLoading: results.some(({ isLoading }) => isLoading),
  };
}

function pick(id: number, tokens: Token[] | undefined, symbol: string) {
  const token = tokens?.find((candidate) => candidate.symbol === symbol);
  return token && { address: token.address, chain: id, symbol: token.symbol };
}

function keyOf(chainId: number, address: string) {
  return `${chainId}:${address.toLowerCase()}`;
}
