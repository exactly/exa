import React, { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { AccessibilityInfo, Alert, Platform, StyleSheet } from "react-native";
import {
  cancelAnimation,
  Easing,
  FadeOut,
  ReduceMotion,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSequence,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";

import { setStringAsync } from "expo-clipboard";
import { impactAsync, ImpactFeedbackStyle, notificationAsync, NotificationFeedbackType } from "expo-haptics";
import { useIsFocused, useLocalSearchParams, useRouter } from "expo-router";

import { toast } from "@tamagui/toast";
import { AnimatePresence, ScrollView, Separator, Square, XStack, YStack } from "tamagui";

import { ChainType } from "@lifi/sdk";
import { keepPreviousData, skipToken, useQuery } from "@tanstack/react-query";
import { getTransactionReceipt, readContract } from "@wagmi/core/actions";
import { parse, safeParse } from "valibot";
import {
  encodeFunctionData,
  erc20Abi,
  erc4626Abi,
  formatUnits,
  getAddress,
  isAddress,
  isAddressEqual,
  maxUint256,
  parseAbi,
  parseEventLogs,
  zeroAddress as viemZeroAddress,
  zeroHash,
} from "viem";
import { useReadContract } from "wagmi";

import dollars from "@exactly/common/dollars";
import chain, { alchemyChains, proposalManagerAddress } from "@exactly/common/generated/chain";
import { proposalManagerAbi } from "@exactly/common/generated/hooks";
import ProposalType from "@exactly/common/ProposalType";
import shortenHex from "@exactly/common/shortenHex";
import { Address } from "@exactly/common/validation";
import { WAD, withdrawLimit } from "@exactly/lib";

import { ArrowDown } from "../../generated/icons/ArrowDown";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { Check } from "../../generated/icons/Check";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import { Info } from "../../generated/icons/Info";
import { OctagonX } from "../../generated/icons/OctagonX";
import { TriangleAlert } from "../../generated/icons/TriangleAlert";
import { X } from "../../generated/icons/X";
import { estimateCalls } from "../../utils/accountClient";
import decodeProposal from "../../utils/decodeProposal";
import ensOptions, { ensName } from "../../utils/ensOptions";
import estimate from "../../utils/estimate";
import executionOptions from "../../utils/executionOptions";
import floorCents from "../../utils/floorCents";
import { presentArticle } from "../../utils/intercom";
import {
  balancesOptions,
  classify,
  getRouteFrom,
  lifiChainsOptions,
  lifiTokensOptions,
  quoteValidity,
  routeCalls,
  statsOptions,
  statusOptions,
  trackable,
} from "../../utils/lifi";
import networkOptions, { marketWETH } from "../../utils/networkOptions";
import parseAmount from "../../utils/parseAmount";
import { format } from "../../utils/precision";
import queryClient, { migrateAccount } from "../../utils/queryClient";
import reportError, { classifyError } from "../../utils/reportError";
import useAccount from "../../utils/useAccount";
import useBack from "../../utils/useBack";
import { bundleId, fail, track } from "../../utils/useBridges";
import useCover from "../../utils/useCover";
import useDestinations from "../../utils/useDestinations";
import useIsBusiness from "../../utils/useIsBusiness";
import useRating, { postponeRating } from "../../utils/useRating";
import useSend from "../../utils/useSend";
import useSimulateProposal from "../../utils/useSimulateProposal";
import useSingleMutation from "../../utils/useSingleMutation";
import exa from "../../utils/wagmi/exa";
import useEstimateContractGas from "../../utils/wagmi/useEstimateContractGas";
import AnimatedView from "../shared/AnimatedView";
import Animation from "../shared/Animation";
import AssetLogo from "../shared/AssetLogo";
import ChainLogo from "../shared/ChainLogo";
import GradientScrollView from "../shared/GradientScrollView";
import IconButton from "../shared/IconButton";
import SafeView from "../shared/SafeView";
import Skeleton from "../shared/Skeleton";
import ExaSpinner from "../shared/Spinner";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import TransactionDetails from "../shared/TransactionDetails";
import useCascade from "../shared/useCascade";
import useTakeover from "../shared/useTakeover";
import View from "../shared/View";

import type { ExtendedTransactionInfo } from "@lifi/sdk";
import type { Hex, Log } from "viem";

export default function Confirm() {
  const cascade = useCascade();
  const business = useIsBusiness();
  const router = useRouter();
  const back = useBack();
  const { address } = useAccount();
  const {
    t,
    i18n: { language },
  } = useTranslation();

  const {
    asset: assetParameter,
    fromChain,
    toChain,
    toToken,
    amount,
    entry,
    fromAmount: fromAmountParameter,
    max: maxParameter,
    receiver: receiverParameter,
    ens: ensParameter,
    chainType,
    network,
    display,
  } = useLocalSearchParams();
  const payParse = safeParse(Address, assetParameter);
  const pay = payParse.success ? payParse.output : undefined;
  const zeroAddress = parse(Address, viemZeroAddress);
  const receiver = typeof receiverParameter === "string" ? receiverParameter : "";
  const name = typeof ensParameter === "string" ? ensName(ensParameter) : undefined;
  const receiverParse = safeParse(Address, receiverParameter);
  const receiverHex = receiverParse.success ? receiverParse.output : undefined;
  const payChain = typeof fromChain === "string" ? Number(fromChain) : chain.id;
  const destinationChain = typeof toChain === "string" ? Number(toChain) : chain.id;
  const requestedAmount = typeof amount === "string" && /^\d+$/.test(amount) ? BigInt(amount) : 0n;
  const {
    data: resolved,
    isLoading: isResolving,
    isError: isResolveError,
    isFetching: isResolveFetching,
    refetch: refetchResolved,
  } = useQuery(ensOptions(name, destinationChain));
  const remote = useMemo(() => (destinationChain === chain.id ? [] : [destinationChain]), [destinationChain]);
  const { unsupported, isLoading: isGateLoading } = useDestinations(receiverParameter, remote);
  const blocked = unsupported.length > 0;
  const unverified =
    !!name &&
    (isResolveError || (resolved !== undefined && !(resolved && receiverHex && isAddressEqual(resolved, receiverHex))));
  const ens = name && resolved === receiverHex ? name : "";

  const { data: balances } = useQuery(balancesOptions(address));
  const payNetworkOptions = networkOptions(address, payChain);
  const { data: payMarkets } = useQuery({ ...payNetworkOptions, select: ({ markets }) => markets });
  const { data: manager } = useQuery({ ...payNetworkOptions, select: ({ proposalManager }) => proposalManager });
  const market = payMarkets?.find((candidate) => candidate.market === pay);
  const [paid, setPaid] = useState<NonNullable<typeof balances>[number][number]>();
  const external =
    paid ?? balances?.[payChain]?.find((token) => token.address.toLowerCase() === pay?.toLowerCase()) ?? null;
  const paySymbol = market ? (market.symbol.slice(3) === "WETH" ? "ETH" : market.symbol.slice(3)) : external?.symbol;
  const payDecimals = market?.decimals ?? external?.decimals ?? 18;
  const payUnderlying = market?.asset ?? external?.address;
  const payDelivered = market && market.market === marketWETH(payChain) ? zeroAddress : payUnderlying;

  const externalAddress = useMemo(() => {
    const { success, output } = safeParse(Address, external?.address);
    return success ? output : zeroAddress;
  }, [external?.address, zeroAddress]);

  const isNativeTransfer = !!external && externalAddress === zeroAddress;

  const { data: chains } = useQuery(lifiChainsOptions);
  const { data: tokens, isFetching: isTokensFetching, refetch: refetchTokens } = useQuery(lifiTokensOptions);
  const routed =
    destinationChain !== payChain ||
    (typeof toToken === "string" && toToken.toLowerCase() !== payDelivered?.toLowerCase());
  const { data: destinationStats } = useQuery({
    ...statsOptions(destinationChain, typeof toToken === "string" ? toToken : zeroAddress),
    enabled: typeof toToken === "string" && routed && !!payDelivered,
  });
  const { data: payStats } = useQuery({
    ...statsOptions(payChain, external?.address ?? zeroAddress),
    enabled: !market && !!external,
  });
  const sourceDollar = market ? dollars.has(market.symbol.slice(3)) : external?.displayPrice !== undefined;
  const sourceQuote = market ? market.usdPrice : parseAmount(payStats?.priceUSD ?? external?.priceUSD, 18);
  const sourcePrice = market
    ? market.displayPrice
    : parseAmount(external?.displayPrice ?? payStats?.priceUSD ?? external?.priceUSD, 18);
  const { data: advanced } = useQuery<boolean>({ queryKey: ["settings", "advanced-mode"] });
  const networkName =
    chains?.find((item) => item.id === destinationChain)?.name ??
    alchemyChains.get(destinationChain)?.name ??
    chain.name;
  const destination = useMemo(() => {
    if (typeof toToken !== "string") return;
    if (
      destinationChain === payChain &&
      payDelivered &&
      paySymbol &&
      toToken.toLowerCase() === payDelivered.toLowerCase()
    ) {
      return {
        address: payDelivered,
        decimals: payDecimals,
        logoURI: external?.logoURI,
        price: sourcePrice,
        quote: sourceQuote,
        dollar: sourceDollar,
        symbol: paySymbol,
      };
    }
    const token = tokens?.find(
      (item) =>
        item.chainId === (destinationChain as typeof item.chainId) &&
        item.address.toLowerCase() === toToken.toLowerCase(),
    );
    if (token) {
      return {
        address: token.address,
        decimals: token.decimals,
        logoURI: token.logoURI,
        price: parseAmount(token.displayPrice ?? destinationStats?.priceUSD ?? token.priceUSD, 18),
        quote: parseAmount(destinationStats?.priceUSD ?? token.priceUSD, 18),
        dollar: token.displayPrice !== undefined,
        symbol: token.symbol,
      };
    }
  }, [
    toToken,
    tokens,
    destinationStats?.priceUSD,
    destinationChain,
    payChain,
    payDelivered,
    paySymbol,
    payDecimals,
    sourcePrice,
    sourceQuote,
    sourceDollar,
    external?.logoURI,
  ]);

  const destinationAddress = destination?.address;
  const sponsored = payChain === chain.id;
  const [gasReserve, setGasReserve] = useState(0n);
  const [fit, setFit] = useState(false);
  const balance = external && !sponsored ? external.amount : undefined;
  const redeem =
    !routed &&
    maxParameter === "true" &&
    !!market &&
    market.floatingDepositShares > 0n &&
    !!payMarkets &&
    withdrawLimit(payMarkets, market.market) >= market.floatingDepositAssets;
  const requestedFrom = routed
    ? typeof fromAmountParameter === "string" && /^\d+$/.test(fromAmountParameter)
      ? BigInt(fromAmountParameter)
      : 0n
    : redeem
      ? market.floatingDepositAssets
      : requestedAmount;
  const whole = balance !== undefined && (fit || requestedFrom === balance);
  const fromAmount = whole ? balance - gasReserve : requestedFrom;
  const destinationAmount = routed ? requestedAmount : fromAmount;

  const [confirmed, setConfirmed] = useState<Awaited<ReturnType<typeof getRouteFrom>>>();
  const [denied, setDenied] = useState<string[]>([]);
  const [enableSimulations, setEnableSimulations] = useState(true);
  const [room, setRoom] = useState(0);
  const [longest, setLongest] = useState(0);

  const {
    request: proposeSimulation,
    error: proposeError,
    delay: proposeDelay,
    isPending: isProposePending,
    queued,
    refetch: refetchPropose,
  } = useSimulateProposal({
    account: address,
    chainId: payChain,
    amount: redeem ? market.floatingDepositShares : fromAmount,
    market: market?.market,
    ...(redeem ? { proposalType: ProposalType.Redeem, assets: fromAmount } : { proposalType: ProposalType.Withdraw }),
    receiver: receiverHex,
    enabled:
      enableSimulations &&
      !routed &&
      !!market &&
      !!address &&
      fromAmount > 0n &&
      !!receiverHex &&
      receiverHex !== zeroAddress,
  });

  const {
    data: quote,
    dataUpdatedAt: routeUpdatedAt,
    error: routeError,
    errorUpdatedAt: routeErroredAt,
    errorUpdateCount: routeErrors,
    isFetching: isRouteFetching,
    refetch: refetchRoute,
  } = useQuery({
    queryKey: [
      "lifi",
      "route",
      "send",
      address,
      payChain,
      payUnderlying,
      destinationChain,
      destinationAddress,
      receiver,
      denied,
      String(fromAmount),
      !!market,
    ],
    queryFn: () => {
      if (!address || !payUnderlying || !destinationAddress) throw new Error("missing route parameters");
      return getRouteFrom({
        fromChainId: payChain,
        toChainId: destinationChain,
        fromTokenAddress: payUnderlying,
        toTokenAddress: destinationAddress,
        fromAmount,
        fromAddress: address,
        toAddress: receiver,
        denyBridges: destinationChain === payChain ? undefined : denied,
        denyExchanges:
          destinationChain === payChain ? Object.fromEntries(denied.map((tool) => [tool, true])) : undefined,
        nativeless: !!market, // cspell:ignore nativeless
      }).catch((error: unknown) => {
        reportError(error, {
          level: "warning",
          extra: { lifi: (error as { cause?: { responseBody?: unknown } }).cause?.responseBody },
        });
        throw error;
      });
    },
    enabled:
      routed &&
      confirmed === undefined &&
      !!address &&
      !!payUnderlying &&
      !!destinationAddress &&
      fromAmount > 0n &&
      !!receiver &&
      !blocked &&
      !unverified,
    refetchInterval: ({ state }) => (state.error && classify(state.error) !== "quote" ? false : quoteValidity / 3),
    retry: false,
    meta: { dropError: () => true },
  });
  const route = confirmed ?? quote;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!routeUpdatedAt && !confirmed) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [routeUpdatedAt, confirmed]);
  const quoteSeconds = route
    ? Math.max(0, Math.ceil((routeUpdatedAt + quoteValidity / 3 - Math.max(now, routeUpdatedAt)) / 1000))
    : undefined;
  const quoteExpired = !!route && now >= routeUpdatedAt + quoteValidity;

  const neutralAsset = useMemo(() => {
    const { success, output } = safeParse(Address, payMarkets?.find(({ asset }) => asset !== payUnderlying)?.asset);
    return success ? output : undefined;
  }, [payMarkets, payUnderlying]);

  const {
    request: bridgePropose,
    error: bridgeProposeError,
    delay: bridgeDelay,
    refetch: refetchBridgePropose,
  } = useSimulateProposal({
    account: address,
    chainId: payChain,
    amount: fromAmount,
    market: market?.market,
    proposalType: ProposalType.Swap,
    assetOut: neutralAsset,
    minAmountOut: 0n,
    route: route?.data,
    fresh: () => !!confirmed || Date.now() < routeUpdatedAt + quoteValidity,
    enabled: enableSimulations && routed && !!market && !!address && !!route && !!neutralAsset && fromAmount > 0n,
  });

  const payNetwork = chains?.find((item) => item.id === payChain);
  const {
    data: wrap,
    error: lookupError,
    isEnabled: isWrapEnabled,
    isFetching: isWrapFetching,
    refetch: refetchWrap,
  } = useQuery({
    queryKey: ["lifi", "wrapper", payChain],
    queryFn: async () => {
      const networks = await queryClient.ensureQueryData(lifiChainsOptions);
      const { diamondAddress } = networks.find((item) => item.id === payChain) ?? {};
      if (!diamondAddress) throw new Error(`unsupported chain ${payChain}`);
      const diamond = getAddress(diamondAddress);
      const wrapper = await readContract(exa, {
        address: diamond,
        chainId: payChain,
        abi: parseAbi(["function getPeripheryContract(string name) view returns (address)"]),
        functionName: "getPeripheryContract",
        args: ["TokenWrapper"],
      });
      return {
        diamond,
        wrapper,
        token: await readContract(exa, {
          address: wrapper,
          chainId: payChain,
          abi: parseAbi(["function wrappedToken() view returns (address)"]),
          functionName: "wrappedToken",
        }).catch(async () => {
          const abi = parseAbi([
            "function WRAPPED_TOKEN() view returns (address)",
            "function CONVERTER() view returns (address)",
          ]);
          const [token, converter] = await Promise.all([
            readContract(exa, { address: wrapper, chainId: payChain, abi, functionName: "WRAPPED_TOKEN" }),
            readContract(exa, { address: wrapper, chainId: payChain, abi, functionName: "CONVERTER" }),
          ]);
          if (converter !== token) throw new Error("unsupported wrapper");
          return token;
        }),
      };
    },
    enabled: isNativeTransfer && !routed,
    staleTime: Infinity,
  });
  const wrapError = isWrapEnabled && !wrap ? lookupError : null;

  const {
    data: erc20TransferSimulation,
    error: erc20TransferError,
    isFetching: isErc20TransferSimulating,
    refetch: refetchErc20Transfer,
  } = useEstimateContractGas({
    address: externalAddress,
    chainId: payChain,
    abi: parseAbi(["function transfer(address to, uint256 amount)"]),
    functionName: "transfer",
    args: receiverHex ? [receiverHex, fromAmount] : undefined,
    query: {
      enabled:
        enableSimulations &&
        !routed &&
        !!external &&
        !isNativeTransfer &&
        !!address &&
        fromAmount > 0n &&
        !!receiverHex &&
        receiverHex !== zeroAddress,
    },
  });

  const { data: approved, refetch: refetchAllowance } = useReadContract({
    address: payUnderlying ? getAddress(payUnderlying) : undefined,
    chainId: payChain,
    abi: erc20Abi,
    functionName: "allowance",
    args: address && route ? [address, getAddress(route.estimate.approvalAddress)] : undefined,
    query: { enabled: routed && !isNativeTransfer && !!address && !!payUnderlying && !!route, staleTime: 0 },
  });
  const calls = useMemo(() => {
    if (market) {
      const proposal = routed ? bridgePropose : proposeSimulation;
      if (sponsored || !proposal) return;
      const { address: to, abi, functionName, args } = proposal;
      return [{ to, data: encodeFunctionData({ abi, functionName, args }) }];
    }
    if (!external || !address || fromAmount <= 0n) return;
    if (routed) {
      if (!route || !payUnderlying || (!isNativeTransfer && approved === undefined)) return;
      return routeCalls(route, isNativeTransfer ? maxUint256 : (approved ?? 0n));
    }
    if (!receiverHex || receiverHex === zeroAddress) return;
    if (isNativeTransfer) {
      if (!wrap) return;
      return [
        {
          to: wrap.token,
          value: fromAmount,
          data: encodeFunctionData({ abi: parseAbi(["function deposit() payable"]), functionName: "deposit" }),
        },
        {
          to: wrap.token,
          data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [wrap.diamond, fromAmount] }),
        },
        {
          to: wrap.diamond,
          data: encodeFunctionData({
            abi: parseAbi([
              "struct SwapData { address callTo; address approveTo; address sendingAssetId; address receivingAssetId; uint256 fromAmount; bytes callData; bool requiresDeposit; }",
              "function swapTokensSingleV3ERC20ToNative(bytes32 transactionId, string integrator, string referrer, address receiver, uint256 minAmountOut, SwapData swapData)",
            ]),
            functionName: "swapTokensSingleV3ERC20ToNative",
            args: [
              zeroHash,
              "exa_app",
              "",
              receiverHex,
              fromAmount,
              {
                callTo: wrap.wrapper,
                approveTo: wrap.wrapper,
                sendingAssetId: wrap.token,
                receivingAssetId: zeroAddress,
                fromAmount,
                callData: encodeFunctionData({ abi: parseAbi(["function withdraw()"]), functionName: "withdraw" }),
                requiresDeposit: true,
              },
            ],
          }),
        },
      ];
    }
    return [
      {
        to: externalAddress,
        data: encodeFunctionData({
          abi: parseAbi(["function transfer(address to, uint256 amount)"]),
          functionName: "transfer",
          args: [receiverHex, fromAmount],
        }),
      },
    ];
  }, [
    address,
    approved,
    bridgePropose,
    external,
    externalAddress,
    fromAmount,
    isNativeTransfer,
    market,
    payUnderlying,
    proposeSimulation,
    receiverHex,
    route,
    routed,
    sponsored,
    wrap,
    zeroAddress,
  ]);
  const spend = external
    ? fromAmount > 0n
      ? routed
        ? route?.spend
        : { amount: fromAmount, token: externalAddress }
      : undefined
    : market
      ? { amount: 0n, token: getAddress(market.market) }
      : undefined;
  const {
    data: transferEstimate,
    error: transferEstimateError,
    isFetching: isTransferEstimating,
    isPlaceholderData: isTransferEstimateStale,
    refetch: refetchTransferEstimate,
  } = useQuery({
    queryKey: [
      "estimateCalls",
      payChain,
      calls,
      spend,
      balances?.[payChain]?.map((token) => [token.address, token.amount]),
    ],
    queryFn: () => {
      if (!calls) throw new Error("no calls ready");
      return estimateCalls(exa, payChain, calls, spend);
    },
    enabled: () => enableSimulations && !!calls && (!route || Date.now() < routeUpdatedAt + quoteValidity),
    placeholderData: keepPreviousData,
  });

  const nativeToken = payNetwork?.nativeToken;
  const networkCost = sponsored ? 0n : nativeToken ? transferEstimate?.cost : undefined;
  const networkFeeUSD = sponsored
    ? 0
    : networkCost !== undefined && nativeToken
      ? Number(formatUnits(networkCost, nativeToken.decimals)) * Number(nativeToken.priceUSD)
      : undefined;
  const deficit = isTransferEstimateStale ? undefined : transferEstimate?.shortfall;
  const ownerPays = !isTransferEstimateStale && !!transferEstimate?.owner;
  const reducible =
    balance !== undefined &&
    !!deficit &&
    (deficit.native ? isNativeTransfer : deficit.token.address.toLowerCase() === externalAddress.toLowerCase()) &&
    deficit.amount < balance;
  if (whole && reducible && deficit.amount > gasReserve) setGasReserve(deficit.amount);
  const insufficientGas = !!deficit;
  useQuery({
    ...balancesOptions(address),
    refetchInterval: deficit ? quoteValidity / 3 : false,
    notifyOnChangeProps: [],
  });
  const {
    sendCalls,
    submitted,
    ownerSent,
    status,
    queryKey: sendKey,
  } = useSend(payChain, {
    key: ["transfer", address, pay, destinationChain, toToken, receiverHex ?? receiver, String(entry ?? amount)],
    spend,
  });
  const { data: submission } = useQuery<{ amount: bigint; at: number; paid?: typeof paid; route?: typeof route }>({
    queryKey: [...sendKey, "sent"],
    queryFn: skipToken,
  });
  const [resumed, setResumed] = useState(!!submitted);
  if (resumed && submission?.route && !confirmed) setConfirmed(submission.route);
  if (resumed && submission?.paid && !paid) setPaid(submission.paid);
  if (resumed && enableSimulations) setEnableSimulations(false);
  const sentRef = useRef<typeof submission>(undefined);
  const onSent = () => queryClient.setQueryData([...sendKey, "sent"], sentRef.current);
  const {
    mutate: send,
    data: sentReceipt,
    isPending: sending,
    isSuccess: delivered,
    isError: sendFailed,
    submittedAt: mutatedAt,
    reset,
  } = useSingleMutation({
    onMutate(resume: boolean) {
      setResumed(false);
      setEnableSimulations(false);
      if (external) setPaid(external);
      if (!resume) {
        sentRef.current = {
          amount: destinationAmount,
          at: Date.now(),
          paid: external ?? undefined,
          route: routed ? route : undefined,
        };
      }
    },
    onSuccess() {
      if (Platform.OS !== "web") notificationAsync(NotificationFeedbackType.Success).catch(reportError);
      if (external) queryClient.invalidateQueries({ queryKey: ["lifi", "balances"] }).catch(reportError);
    },
    async mutationFn(resume: boolean) {
      if (resume) return sendCalls([], { onFailure: (bundle) => fail(address, bundleId(bundle)) });
      if ((!sendReady && !submitted) || !receiver) throw new Error("not ready");
      if (routed) {
        if (!route || !payUnderlying) throw new Error("no route ready");
        setConfirmed(route);
        const callbacks = {
          onFailure: (bundle: string) => fail(address, bundleId(bundle)),
          onSent: (bundle: string) => {
            onSent();
            if (!address || !destination) return;
            track(address, {
              amount: route.toAmount,
              bundle,
              duration: arrival,
              fromChain: payChain,
              id: bundleId(bundle),
              manager,
              receiver: receiverHex && isAddressEqual(receiverHex, address) ? undefined : (receiverHex ?? receiver),
              toChain: destinationChain,
              tool: route.tool,
              toToken: destination,
            });
          },
        };
        if (bridgePropose) {
          const { address: to, abi, functionName, args } = bridgePropose;
          return sendCalls([{ to, data: encodeFunctionData({ abi, functionName, args }) }], callbacks);
        }
        const { data: allowed = 0n } = isNativeTransfer ? { data: maxUint256 } : await refetchAllowance();
        return sendCalls(routeCalls(route, allowed), callbacks);
      }
      if (proposeSimulation) {
        const { address: to, abi, functionName, args } = proposeSimulation;
        return sendCalls([{ to, data: encodeFunctionData({ abi, functionName, args }) }], { onSent });
      }
      if (isNativeTransfer && calls) return sendCalls(calls, { onSent });
      if (erc20TransferSimulation) {
        const { address: to, abi, functionName, args } = erc20TransferSimulation.request;
        return sendCalls([{ to, data: encodeFunctionData({ abi, functionName, args }) }], { onSent });
      }
      throw new Error("no simulation ready");
    },
    onError(error) {
      setEnableSimulations(true);
      if (!queryClient.getQueryData(sendKey)) setPaid(undefined);
      if (reportError(error).authKnown) retry();
      else postponeRating();
    },
  });
  const restored = resumed ? status : undefined;
  const pending = sending || !!restored?.isFetching;
  const success = delivered || restored?.data?.status === "success";
  const sendError = sendFailed || !!restored?.isError || (!!restored?.data && restored.data.status !== "success");
  const receipt = sentReceipt ?? (restored?.data?.status === "success" ? restored.data.receipts?.[0] : undefined);
  const submittedAt = submission?.at ?? mutatedAt;

  const web = Platform.OS === "web";
  const reduced = useReducedMotion();
  const hold = useSharedValue(0);
  const shake = useSharedValue(0);
  const size = useSharedValue(0);
  const pressRef = useRef<{ id: number; phase?: "armed" | "holding"; released?: boolean }>({ id: 0 });
  const [holding, setHolding] = useState(false);
  const [armed, setArmed] = useState(false);
  const [hint, setHint] = useState<string>();

  function retry() {
    hold.value = 0;
    if (submitted) {
      send(true);
      return;
    }
    setResumed(false);
    setConfirmed(undefined);
    setPaid(undefined);
    setEnableSimulations(true);
    reset();
  }

  function arm(id: number) {
    if (pressRef.current.id !== id || pressRef.current.phase !== "holding") return;
    pressRef.current.phase = "armed";
    setArmed(true);
    impactAsync(ImpactFeedbackStyle.Heavy).catch(reportError);
  }

  function cancel(message?: string) {
    setArmed(false);
    setHolding(false);
    if (!pressRef.current.phase) return;
    pressRef.current.phase = undefined;
    cancelAnimation(hold);
    hold.value = withTiming(0, { duration: 200 });
    if (!message) return;
    setHint(message);
    AccessibilityInfo.announceForAccessibility(message);
    notificationAsync(NotificationFeedbackType.Error).catch(reportError);
    shake.value = withSequence(...[8, -8, 6, -6, 0].map((x) => withTiming(x, { duration: 50 })));
  }

  const fillStyle = useAnimatedStyle(
    /* istanbul ignore next */ () => ({
      width: (reduced ? Math.floor(hold.value) : hold.value) * size.value,
    }),
  );
  const shakeStyle = useAnimatedStyle(/* istanbul ignore next */ () => ({ transform: [{ translateX: shake.value }] }));

  const sendReady = useMemo(() => {
    if (
      fromAmount <= 0n ||
      !destination ||
      insufficientGas ||
      quoteExpired ||
      isGateLoading ||
      isResolving ||
      blocked ||
      unverified
    ) {
      return false;
    }
    const estimated = !!transferEstimate && !isTransferEstimateStale && networkCost !== undefined;
    const gasReady = sponsored || estimated;
    if (routed) return !!route && (market ? !!bridgePropose && gasReady : !!payUnderlying && estimated);
    return market
      ? !!proposeSimulation && gasReady
      : !!external && estimated && (isNativeTransfer || !!erc20TransferSimulation);
  }, [
    blocked,
    bridgePropose,
    destination,
    external,
    fromAmount,
    insufficientGas,
    isGateLoading,
    isNativeTransfer,
    isResolving,
    isTransferEstimateStale,
    market,
    networkCost,
    payUnderlying,
    proposeSimulation,
    quoteExpired,
    route,
    routed,
    sponsored,
    erc20TransferSimulation,
    transferEstimate,
    unverified,
  ]);

  const hash = receipt?.transactionHash;
  const proposal = useMemo(
    () => receipt && address && decodeProposal(receipt, address, manager),
    [receipt, address, manager],
  );
  const { data: execution } = useQuery(
    executionOptions(payChain, address, proposal?.proposalManager, proposal?.nonce, proposal?.since),
  );
  const executionHash = execution?.executed ? execution.hash : undefined;
  const { data: withdrawn } = useQuery({
    queryKey: ["proposal", "withdrawn", payChain, executionHash, address, market?.market],
    queryFn:
      executionHash && address && !routed && market
        ? async () => {
            const { logs } = await getTransactionReceipt(exa, { hash: executionHash, chainId: payChain });
            const [log] = parseEventLogs({
              abi: erc4626Abi,
              eventName: "Withdraw",
              args: { owner: address },
              logs: emitted(logs, market.market),
            });
            return log?.args.assets ?? null;
          }
        : skipToken,
    staleTime: Infinity,
  });
  const moved = useMemo(() => {
    if (!receipt || !address || routed) return;
    const { logs } = receipt;
    if (market) {
      if (typeof withdrawn === "bigint") return withdrawn;
      const [log] = parseEventLogs({
        abi: proposalManagerAbi,
        eventName: "Proposed",
        args: { account: address },
        logs: emitted(logs, proposal?.proposalManager ?? proposalManagerAddress),
      });
      if (!log) return;
      const { proposalType, amount: proposed } = log.args;
      return proposalType === (ProposalType.Redeem as number) && market.totalFloatingDepositShares > 0n
        ? (proposed * market.totalFloatingDepositAssets) / market.totalFloatingDepositShares
        : proposed;
    }
    if (isNativeTransfer) {
      const [log] = parseEventLogs({ abi: wrapAbi, args: { dst: address }, logs: emitted(logs, wrap?.token) });
      return log?.args.wad;
    }
    const [log] = parseEventLogs({
      abi: erc20Abi,
      eventName: "Transfer",
      args: { from: address, to: receiverHex },
      logs: emitted(logs, externalAddress),
    });
    return log?.args.value;
  }, [
    receipt,
    address,
    routed,
    market,
    withdrawn,
    proposal?.proposalManager,
    isNativeTransfer,
    wrap?.token,
    externalAddress,
    receiverHex,
  ]);
  const { data: routeStatus } = useQuery(
    statusOptions(
      routed ? (proposal ? executionHash : hash) : undefined,
      destinationChain,
      route?.tool,
      payChain,
      route?.estimate.executionDuration,
    ),
  );
  const failed =
    (sendError && !submitted) ||
    execution?.executed === false ||
    routeStatus?.status === "FAILED" ||
    routeStatus?.substatus === "REFUNDED"; // cspell:ignore substatus
  const processing =
    !failed &&
    (routed && destinationChain !== payChain
      ? trackable && routeStatus?.status !== "DONE"
      : !!proposal && !executionHash);
  const takeover = useTakeover(
    failed ? "failed" : success ? (processing ? "processing" : "sent") : sendError ? "unconfirmed" : "pending",
    failed ? "error" : success && !processing ? "success" : undefined,
  );
  useRating(
    failed ? "failure" : success && !processing ? "success" : pending || success || sendError ? "pending" : "form",
  );
  useEffect(() => {
    if (routeStatus?.status !== "DONE" && routeStatus?.status !== "FAILED") return;
    queryClient.invalidateQueries({ queryKey: ["lifi", "balances"] }).catch(reportError);
  }, [routeStatus?.status]);
  useEffect(() => {
    if (!executionHash) return;
    queryClient.invalidateQueries({ queryKey: payNetworkOptions.queryKey }).catch(reportError);
  }, [executionHash]); // eslint-disable-line @eslint-react/exhaustive-deps -- query key changes every render
  const exit = market ? "/activity" : "/";

  useEffect(() => {
    if (!resumed || !success) return;
    queryClient.invalidateQueries({ queryKey: ["lifi", "balances"] }).catch(reportError);
  }, [resumed, success]);

  useEffect(() => {
    if (!success || !receiver) return;
    migrateAccount(address);
    queryClient.setQueryData<undefined | { address: string; chainType?: ChainType; date?: number; ens: string }[]>(
      ["contacts", "recent", address],
      (old) =>
        [
          {
            address: receiver,
            chainType: typeof chainType === "string" ? (chainType as ChainType) : ChainType.EVM,
            ens,
            date: Date.now(),
          },
          ...(old ?? []).filter((contact) => contact.address !== receiver),
        ].slice(0, 3),
    );
  }, [success, receiver, chainType, ens, address]);

  const { data: sends } = useQuery<Record<string, number> | undefined>({ queryKey: ["sends"] });
  const sendPrefix = `${address}:${destinationChain}:${destinationAddress}:${receiver.toLowerCase()}`;
  const amountKey = `${sendPrefix}:${String(amount)}`;
  const entryKey = `${sendPrefix}:${String(entry ?? amount)}`;
  const repeated = Math.max(sends?.[amountKey] ?? 0, sends?.[entryKey] ?? 0) > now - 3_600_000;
  const recordRef = useRef<{ before: Record<string, number>; keys: string[] }>(undefined);
  useEffect(() => {
    if (!submitted) return;
    queryClient.setQueryData<Record<string, number>>(["sends"], (old = {}) => {
      recordRef.current ??= { before: old, keys: [amountKey, entryKey] };
      const date = Date.now();
      return { ...old, [amountKey]: date, [entryKey]: date };
    });
  }, [submitted, amountKey, entryKey]);
  useEffect(() => {
    if (!failed || !recordRef.current) return;
    const { before, keys } = recordRef.current;
    recordRef.current = undefined;
    queryClient.setQueryData<Record<string, number>>(["sends"], (old = {}) =>
      Object.fromEntries([
        ...Object.entries(old).filter(([key]) => !keys.includes(key)),
        ...Object.entries(before).filter(([key]) => keys.includes(key)),
      ]),
    );
  }, [failed]);

  const sentAmount = (pending || success || sendError ? submission?.amount : undefined) ?? destinationAmount;
  const received = useMemo(() => {
    const settled =
      routeStatus && "receiving" in routeStatus ? (routeStatus.receiving as ExtendedTransactionInfo) : undefined;
    if (settled?.amount) {
      return {
        amount: BigInt(settled.amount),
        decimals: settled.token?.decimals ?? destination?.decimals ?? 18,
        logoURI: settled.token?.logoURI ?? destination?.logoURI,
        price:
          settled.token && dollars.has(settled.token.coinKey ?? "")
            ? WAD
            : settled.token?.priceUSD
              ? parseAmount(settled.token.priceUSD, 18)
              : (destination?.price ?? 0n),
        symbol: settled.token?.symbol ?? destination?.symbol,
      };
    }
    const quoted = routed ? route?.toAmount : (moved ?? sentAmount);
    return destination && quoted !== undefined ? { ...destination, amount: quoted } : undefined;
  }, [routeStatus, routed, route?.toAmount, destination, moved, sentAmount]);
  const receivedTokens = received ? Number(formatUnits(received.amount, received.decimals)) : 0;
  const receivedUSD = received
    ? Number(formatUnits(floorCents((received.amount * received.price) / 10n ** BigInt(received.decimals)), 18))
    : 0;
  const receivedAmount = receivedTokens.toLocaleString(language, { maximumFractionDigits: 8 });
  const receivedSymbol = received?.symbol ?? "";
  const receivedSize = room && longest ? Math.min(30, Math.max(14, Math.floor((probe * room * 0.9) / longest))) : 30;

  const totalAmount = route ? BigInt(route.estimate.fromAmount) : fromAmount;
  const par = sourceDollar && !!destination?.dollar;
  const feePercent = useMemo(() => {
    if (!route || !destination) return;
    const sent =
      Number(formatUnits((BigInt(route.estimate.fromAmount) * (par ? sourcePrice : sourceQuote)) / WAD, payDecimals)) ||
      Number(route.estimate.fromAmountUSD);
    const settled =
      Number(
        formatUnits((route.toAmount * (par ? destination.price : destination.quote)) / WAD, destination.decimals),
      ) || Number(route.estimate.toAmountUSD);
    if (sent <= 0 || settled <= 0) return;
    return Math.max(0, ((sent - settled) / sent) * 100);
  }, [route, destination, par, payDecimals, sourcePrice, sourceQuote]);
  const proposalDelay = routed ? bridgeDelay : proposeDelay;
  const arrival =
    (routed && !route) || (market && proposalDelay === undefined)
      ? undefined
      : (routed && route ? route.estimate.executionDuration : 0) + (market ? Number(proposalDelay) : 0);
  const arrivalEstimate = arrival === undefined ? undefined : estimate(arrival);
  const destinationFailure = routed && !destination && !isTokensFetching;
  const transient =
    !!routeError &&
    classify(routeError) === "quote" &&
    (route ? routeErroredAt < routeUpdatedAt + quoteValidity : routeErrors < 3);
  const prepareError = routed
    ? market
      ? (bridgeProposeError ?? transferEstimateError)
      : transferEstimateError
    : market
      ? (proposeError ?? transferEstimateError)
      : (erc20TransferError ?? wrapError ?? transferEstimateError);
  const tool = route?.tool;
  const { data: dust } = useReadContract({
    address: route?.wrapped && route.spend.token !== zeroAddress ? route.spend.token : undefined,
    chainId: payChain,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: route ? [route.to] : undefined,
    query: { enabled: !!route?.wrapped, refetchInterval: quoteValidity / 3 },
  });
  const stalled = !!prepareError && !!route?.wrapped && !!dust && dust > 0n;
  const outage = !!prepareError && classifyError(prepareError).network !== undefined;
  const expired = useEffectEvent(() => !!route && Date.now() >= routeUpdatedAt + quoteValidity);
  const estimateFailed = !!market && prepareError === transferEstimateError;
  const reverted = routed
    ? undefined
    : /Untransferable|0x072b78c7\b|sUSD retired/.test(prepareError?.message ?? "")
      ? "asset"
      : !market && prepareError?.message.includes("transfer amount exceeds balance")
        ? "balance"
        : undefined;
  useEffect(() => {
    if (!prepareError) return;
    if (expired()) return;
    reportError(prepareError, { level: "warning" });
    if (!routed || !tool || stalled || outage || estimateFailed) return;
    setDenied((current) => (current.includes(tool) ? current : [...current, tool].slice(0, 3))); // eslint-disable-line @eslint-react/set-state-in-effect
  }, [outage, prepareError, routed, stalled, tool, estimateFailed]);
  const failure =
    blocked && !isGateLoading
      ? "route"
      : unverified
        ? "ens"
        : routeError && !transient
          ? classify(routeError)
          : prepareError
            ? stalled
              ? undefined
              : (reverted ??
                (routed && tool && !outage && !estimateFailed
                  ? denied.length < 3 && !denied.includes(tool)
                    ? undefined
                    : "route"
                  : queued
                    ? "queued"
                    : "prepare"))
            : destinationFailure
              ? "quote"
              : undefined;
  const highFee = feePercent !== undefined && feePercent > 3;
  const retrying = stalled
    ? t("This route is temporarily unavailable. Retrying automatically...")
    : denied.length > 0 && !route && isRouteFetching
      ? t("Trying another route...")
      : transient
        ? t("Retrying quote...")
        : undefined;
  const shortfall = deficit
    ? t(
        deficit.native
          ? "You need ~{{amount}} {{symbol}} on {{network}} for network fees."
          : "Keep ~{{amount}} {{symbol}} for network fees.",
        {
          amount: format(deficit.amount, deficit.token, language),
          symbol: deficit.token.symbol,
          network: payNetwork?.name ?? String(payChain),
        },
      )
    : undefined;
  const sendable = sendReady && !failure && !shortfall;
  const sendableRef = useRef(sendable);
  const changed = t("Details changed. Review and hold again.");
  const interrupt = useEffectEvent(() => cancel(changed));
  function confirm() {
    if (!sendable) return;
    Alert.alert(
      t("Send {{symbol}}?", { symbol: destination?.symbol ?? "" }),
      t("This transaction can't be reversed."),
      [
        { text: t("Cancel"), style: "cancel" },
        {
          text: t("Send"),
          onPress: () => {
            if (sendableRef.current) send(false);
          },
        },
      ],
    );
  }
  useEffect(() => {
    sendableRef.current = sendable;
    if (sendable || submitted || pending) return;
    interrupt();
  }, [pending, sendable, submitted]);

  const focused = useIsFocused();
  useCover(focused && (pending || success || sendError));

  const invalidReceiver = !receiver || receiverHex === zeroAddress || (!routed && !receiverHex);
  if (invalidReceiver || !pay) {
    return (
      <SafeView fullScreen>
        <View gap="s5" fullScreen padded justifyContent="center" alignItems="center">
          <Text body primary color="uiNeutralPrimary">
            {invalidReceiver ? t("Invalid receiver address") : t("Invalid asset address")}
          </Text>
          <Button
            dangerSecondary
            alignSelf="center"
            onPress={() => {
              back(() => {
                router.replace("/send-funds/asset");
              });
            }}
          >
            <Button.Text>{t("Go back")}</Button.Text>
            <Button.Icon>
              <ArrowLeft size={24} color="uiNeutralPrimary" />
            </Button.Icon>
          </Button>
        </View>
      </SafeView>
    );
  }

  if (!pending && !sendError && !success) {
    return (
      <AnimatedView flex={1} exiting={FadeOut.duration(250)}>
        <SafeView fullScreen>
          <View gap="s4_5" fullScreen padded>
            <XStack gap="s3_5" justifyContent="space-between" alignItems="center">
              <IconButton
                icon={ArrowLeft}
                aria-label={t("Back")}
                onBack={() => {
                  back(() => {
                    const [kind, units, places = String(destination?.decimals ?? 18)] =
                      typeof entry === "string" ? entry.split(":") : [];
                    if (kind === "max")
                      queryClient.setQueryData(["draft", "send-funds/amount"], { mode: "max", text: "" });
                    else if (
                      (kind === "usd" || kind === "token") &&
                      units &&
                      /^\d+$/.test(units) &&
                      /^\d+$/.test(places)
                    ) {
                      queryClient.setQueryData(["draft", "send-funds/amount"], {
                        mode: kind,
                        text: formatUnits(BigInt(units), kind === "usd" ? 18 : Number(places)),
                      });
                    }
                    router.replace({
                      pathname: "/send-funds/amount",
                      params: {
                        receiver: receiverParameter,
                        ens: ensParameter,
                        chainType,
                        network,
                        asset: assetParameter,
                        fromChain,
                        toChain,
                        toToken,
                        ...((display === undefined ? kind === "usd" : display === "usd") && { mode: "usd" }),
                      },
                    });
                  });
                }}
              />
              {!failure && (
                <Text emphasized subHeadline primary>
                  {t("Send")}
                </Text>
              )}
              <IconButton
                icon={CircleHelp}
                aria-label={t("Help")}
                onPress={() => {
                  presentArticle(business ? "18925786" : advanced ? "17069822" : "9056481").catch(reportError);
                }}
              />
            </XStack>
            <YStack flex={1} position="relative" gap="s4">
              <ScrollView
                flex={1}
                showsVerticalScrollIndicator={false}
                onLayout={({ nativeEvent }) => {
                  setRoom(nativeEvent.layout.width);
                }}
                contentContainerStyle={{ flexGrow: 1, justifyContent: "space-between", gap: "s5" }}
              >
                <YStack gap="s4" alignItems="center" paddingTop="s3_5">
                  <YStack gap="s2" alignItems="center" width="100%">
                    {received ? (
                      <>
                        <YStack
                          aria-hidden
                          position="absolute"
                          opacity={0}
                          onLayout={({ nativeEvent }) => {
                            setLongest(nativeEvent.layout.width);
                          }}
                        >
                          <Text fontSize={probe} numberOfLines={1}>
                            {receivedAmount}
                          </Text>
                          <Text fontSize={probe} numberOfLines={1}>
                            {receivedSymbol}
                          </Text>
                        </YStack>
                        <AssetLogo
                          uri={received.logoURI}
                          symbol={received.symbol}
                          width={40}
                          height={40}
                          chainId={destinationChain}
                        />
                        <Text
                          primary
                          width="100%"
                          textAlign="center"
                          numberOfLines={2}
                          fontSize={receivedSize}
                          lineHeight={`${Math.round(receivedSize * 1.3)}px`}
                        >
                          {`${receivedAmount} ${receivedSymbol}`}
                        </Text>
                        <Text title3 secondary>
                          {`$${receivedUSD.toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
                        </Text>
                      </>
                    ) : (
                      <Skeleton width={220} height={39} />
                    )}
                  </YStack>
                  <ArrowDown size={24} color="uiBrandSecondary" />
                  <Recipient address={receiverHex ?? receiver} name={ens} />
                </YStack>
                <YStack gap="s4">
                  {!shortfall && !highFee && !retrying && (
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
                        {t("Make sure the recipient's address supports {{network}} network.", { network: networkName })}
                      </Text>
                    </XStack>
                  )}
                  <YStack gap="s3" paddingHorizontal="s3">
                    <Detail label={t("Network")}>
                      <XStack gap="s2" alignItems="center" flexShrink={1}>
                        <ChainLogo chainId={destinationChain} size={16} />
                        <Text subHeadline primary flexShrink={1}>
                          {networkName}
                        </Text>
                      </XStack>
                    </Detail>
                    <Detail label={t("Fees")}>
                      {ownerPays ? (
                        <Text subHeadline primary>
                          {t("Paid by your wallet")}
                        </Text>
                      ) : sponsored ? (
                        <Text subHeadline color="uiSuccessSecondary">
                          {t("Free")}
                        </Text>
                      ) : networkFeeUSD === undefined ? (
                        <Skeleton width={60} height={21} />
                      ) : (
                        <Text subHeadline primary>
                          {`$${networkFeeUSD.toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
                        </Text>
                      )}
                    </Detail>
                    {routed && (
                      <>
                        <Detail
                          label={t("Swap fees")}
                          hint={route && t("(via {{provider}})", { provider: route.tool })}
                        >
                          {feePercent === undefined ? (
                            <Skeleton width={60} height={21} />
                          ) : (
                            <Text subHeadline color={highFee ? "uiWarningSecondary" : "uiNeutralPrimary"}>
                              {`${feePercent.toLocaleString(language, { maximumFractionDigits: 2 })}%`}
                            </Text>
                          )}
                        </Detail>
                        <Detail label={t("Quote refreshes in")}>
                          {quoteSeconds === undefined ? (
                            <Skeleton width={60} height={21} />
                          ) : (
                            <Text subHeadline color={quoteExpired ? "uiErrorSecondary" : "uiNeutralPrimary"}>
                              {`${Math.floor(quoteSeconds / 60)}:${String(quoteSeconds % 60).padStart(2, "0")}`}
                            </Text>
                          )}
                        </Detail>
                        <Detail label={t("Minimum received")}>
                          {route?.estimate.toAmountMin && received ? (
                            <Text subHeadline primary textAlign="right">
                              {`${Number(formatUnits(BigInt(route.estimate.toAmountMin), received.decimals)).toLocaleString(language, { maximumFractionDigits: 8 })} ${received.symbol}`}
                            </Text>
                          ) : (
                            <Skeleton width={60} height={21} />
                          )}
                        </Detail>
                      </>
                    )}
                    <Detail label={t("Estimated arrival")}>
                      {arrivalEstimate === undefined ? (
                        <Skeleton width={60} height={21} />
                      ) : (
                        <Text subHeadline color={arrivalEstimate.slow ? "uiWarningSecondary" : "uiNeutralPrimary"}>
                          {t("~{{minutes}} min", { minutes: arrivalEstimate.minutes })}
                        </Text>
                      )}
                    </Detail>
                    {routed && (
                      <>
                        <Separator borderColor="borderNeutralSoft" marginVertical="s2" />
                        <Detail label={t("Total")}>
                          {route ? (
                            <YStack gap="s2" alignItems="flex-end" flexShrink={1}>
                              <XStack gap="s3" alignItems="center">
                                <AssetLogo
                                  uri={external?.logoURI}
                                  symbol={paySymbol}
                                  width={24}
                                  height={24}
                                  chainId={payChain}
                                  network
                                />
                                <Text title2 primary flexShrink={1} textAlign="right">
                                  {`${Number(formatUnits(totalAmount, payDecimals)).toLocaleString(language, { maximumFractionDigits: 8 })} ${paySymbol}`}
                                </Text>
                              </XStack>
                              <Text subHeadline secondary>
                                {`$${Number(formatUnits(floorCents((totalAmount * (par ? sourcePrice : sourceQuote)) / 10n ** BigInt(payDecimals)), 18)).toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
                              </Text>
                            </YStack>
                          ) : (
                            <Skeleton width={140} height={30} />
                          )}
                        </Detail>
                      </>
                    )}
                  </YStack>
                </YStack>
              </ScrollView>
              {repeated && (
                <XStack
                  gap="s4"
                  alignItems="center"
                  backgroundColor="interactiveBaseWarningSoftDefault"
                  borderRadius="r3"
                  paddingHorizontal="s4"
                  paddingVertical="s3"
                >
                  <TriangleAlert size={16} color="uiWarningSecondary" />
                  <Text caption2 color="uiWarningSecondary" flex={1}>
                    {t("You recently sent this amount to this address. Check your activity before sending it again.")}
                  </Text>
                </XStack>
              )}
              {shortfall ? (
                <XStack
                  gap="s4"
                  alignItems="center"
                  backgroundColor="interactiveBaseErrorSoftDefault"
                  borderRadius="r3"
                  paddingHorizontal="s4"
                  paddingVertical="s3"
                >
                  <TriangleAlert size={16} color="uiErrorSecondary" />
                  <Text caption2 color="uiErrorSecondary" flex={1}>
                    {shortfall}
                  </Text>
                  {reducible && !whole && (
                    <Text
                      caption2
                      emphasized
                      color="uiErrorSecondary"
                      cursor="pointer"
                      role="button"
                      onPress={() => {
                        setFit(true);
                      }}
                    >
                      {t("Use max")}
                    </Text>
                  )}
                </XStack>
              ) : highFee && !transient ? (
                <XStack
                  gap="s4"
                  alignItems="center"
                  backgroundColor="interactiveBaseWarningSoftDefault"
                  borderRadius="r3"
                  paddingHorizontal="s4"
                  paddingVertical="s3"
                >
                  <TriangleAlert size={16} color="uiWarningSecondary" />
                  <Text caption2 color="uiWarningSecondary" flex={1}>
                    {t("High swap fee of {{percent}}%. Proceed with caution.", {
                      percent: feePercent.toLocaleString(language, { maximumFractionDigits: 2 }),
                    })}
                  </Text>
                </XStack>
              ) : retrying ? (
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
                    {retrying}
                  </Text>
                </XStack>
              ) : null}
              <AnimatePresence>
                {hint && (
                  <YStack
                    key={hint}
                    transition={{ preset: "quick", properties: "opacity, transform" }}
                    opacity="1 enter:0 exit:0"
                    transform="translateY(0px) enter:translateY(8px) exit:translateY(8px)"
                  >
                    <Text caption2 secondary centered>
                      {hint}
                    </Text>
                  </YStack>
                )}
              </AnimatePresence>
              <AnimatedView style={shakeStyle}>
                <Button
                  primary
                  disabled={!holding && !sendable}
                  loading={
                    !holding &&
                    (isGateLoading ||
                      isResolving ||
                      (routed
                        ? route
                          ? !market && !transferEstimate && isTransferEstimating
                          : isRouteFetching || (!destination && isTokensFetching)
                        : market
                          ? !proposeSimulation && !proposeError && isProposePending
                          : isErc20TransferSimulating || isWrapFetching || isTransferEstimating))
                  }
                  overflow="hidden"
                  onLayout={({ nativeEvent }) => {
                    size.value = nativeEvent.layout.width;
                  }}
                  {...(web
                    ? {
                        onPress: () => {
                          send(false);
                        },
                      }
                    : {
                        accessibilityHint: t("Hold until the bar fills, then release."),
                        ...(Platform.OS === "ios"
                          ? { onAccessibilityTap: confirm }
                          : {
                              accessibilityActions: [{ name: "activate" }],
                              onAccessibilityAction: confirm,
                            }),
                        pressRetentionOffset: slop,
                        onPressIn: () => {
                          const id = pressRef.current.id + 1;
                          pressRef.current = { id, phase: "holding" };
                          setHolding(true);
                          setHint(undefined);
                          impactAsync(ImpactFeedbackStyle.Light).catch(reportError);
                          hold.value = withTiming(
                            1,
                            { duration: 1200, easing: Easing.linear, reduceMotion: ReduceMotion.Never },
                            /* istanbul ignore next */ (finished) => {
                              if (finished) scheduleOnRN(arm, id);
                            },
                          );
                        },
                        onResponderRelease: () => {
                          if (pressRef.current.phase === "holding") pressRef.current.released = true;
                          if (pressRef.current.phase !== "armed") return;
                          if (!sendableRef.current) {
                            cancel(changed);
                            return;
                          }
                          pressRef.current.phase = undefined;
                          send(false);
                        },
                        onPressOut: () => {
                          const { phase, released } = pressRef.current;
                          cancel(phase === "holding" && released ? t("Hold until the bar fills.") : undefined);
                        },
                      })}
                >
                  {!web && (
                    <AnimatedView
                      style={[StyleSheet.absoluteFill, fillStyle]}
                      backgroundColor="interactiveOnBaseBrandDefault"
                      opacity={0.2}
                      borderTopRightRadius="r3"
                      borderBottomRightRadius="r3"
                      pointerEvents="none"
                    />
                  )}
                  <Button.Text>
                    {web
                      ? t("Send {{symbol}}", { symbol: destination?.symbol ?? "" })
                      : armed
                        ? t("Release to send {{symbol}}", { symbol: destination?.symbol ?? "" })
                        : holding && reduced
                          ? t("Keep holding...")
                          : t("Hold to send {{symbol}}", { symbol: destination?.symbol ?? "" })}
                  </Button.Text>
                  <Button.Icon>
                    <ArrowRight size={20} />
                  </Button.Icon>
                </Button>
              </AnimatedView>
              <AnimatePresence>
                {failure && (
                  <YStack
                    key={failure}
                    position="absolute"
                    top="s0"
                    left="s0"
                    right="s0"
                    bottom="s0"
                    backgroundColor="backgroundMild"
                    transition={{ preset: "default", properties: "opacity" }}
                    opacity="1 enter:0 exit:0"
                  >
                    <YStack flex={1} gap="s6" alignItems="center" padding="s7">
                      <OctagonX size={48} color="uiErrorSecondary" />
                      <Text title primary textAlign="center">
                        {failure === "asset"
                          ? t("This asset can’t be sent")
                          : failure === "balance"
                            ? t("Insufficient balance")
                            : failure === "route"
                              ? t("No route available for this transfer.")
                              : failure === "liquidity"
                                ? t("Not enough liquidity for this amount currently")
                                : failure === "queued"
                                  ? t("You have a pending request")
                                  : failure === "prepare"
                                    ? t("We couldn’t prepare this transfer")
                                    : failure === "ens"
                                      ? t("We couldn’t confirm {{name}} on {{network}}", { name, network: networkName })
                                      : t("We can’t get a quote right now")}
                      </Text>
                      <Text body secondary textAlign="center">
                        {failure === "asset"
                          ? t("Try sending a different asset")
                          : failure === "balance"
                            ? t("Your balance is now lower than this amount")
                            : failure === "route"
                              ? t("Try sending a different asset or network")
                              : failure === "liquidity"
                                ? t("Try sending a smaller amount")
                                : failure === "queued"
                                  ? t("Wait for it to be processed before sending again")
                                  : failure === "ens" && !isResolveError
                                    ? t("Check the recipient and try again")
                                    : t("Try again in a moment")}
                      </Text>
                    </YStack>
                    <Button
                      primary
                      loading={
                        failure === "ens"
                          ? isResolveFetching
                          : failure !== "asset" &&
                            failure !== "balance" &&
                            failure !== "route" &&
                            failure !== "liquidity" &&
                            (isRouteFetching ||
                              isTokensFetching ||
                              isErc20TransferSimulating ||
                              isWrapFetching ||
                              isTransferEstimating)
                      }
                      onPress={() => {
                        switch (failure) {
                          case "balance":
                            queryClient.invalidateQueries({ queryKey: ["lifi", "balances"] }).catch(reportError);
                            queryClient.invalidateQueries({ queryKey: payNetworkOptions.queryKey }).catch(reportError);
                          // falls through
                          case "asset":
                          case "route":
                            router.dismissTo({
                              pathname: "/send-funds/asset",
                              params: { receiver: receiverParameter, ens: ensParameter, chainType, network },
                            });
                            break;
                          case "liquidity":
                            router.dismissTo({
                              pathname: "/send-funds/amount",
                              params: { asset: assetParameter, fromChain, toChain, toToken },
                            });
                            break;
                          case "prepare":
                          case "queued":
                            if (market) {
                              ((routed ? bridgeProposeError : proposeError)
                                ? routed
                                  ? refetchBridgePropose()
                                  : refetchPropose()
                                : refetchTransferEstimate()
                              ).catch(reportError);
                            } else {
                              (wrapError
                                ? refetchWrap()
                                : routed
                                  ? refetchTransferEstimate()
                                  : isNativeTransfer
                                    ? refetchTransferEstimate().then(({ error }) => error && refetchWrap())
                                    : Promise.all([refetchErc20Transfer(), refetchTransferEstimate()])
                              ).catch(reportError);
                            }
                            break;
                          case "ens":
                            if (isResolveError) refetchResolved().catch(reportError);
                            else router.dismissTo("/send-funds/receiver");
                            break;
                          default:
                            (destinationFailure ? refetchTokens() : refetchRoute()).catch(reportError);
                        }
                      }}
                    >
                      <Button.Text>
                        {failure === "asset" || failure === "balance" || failure === "route"
                          ? t("Change send asset")
                          : failure === "liquidity"
                            ? t("Change send amount")
                            : failure === "ens" && !isResolveError
                              ? t("Change recipient")
                              : t("Try again")}
                      </Button.Text>
                      <Button.Icon>
                        <ArrowRight size={20} />
                      </Button.Icon>
                    </Button>
                  </YStack>
                )}
              </AnimatePresence>
            </YStack>
          </View>
        </SafeView>
      </AnimatedView>
    );
  }

  return (
    <View flex={1}>
      {takeover.hold(
        <GradientScrollView variant={failed ? "error" : success ? (processing ? "info" : "success") : "neutral"}>
          <View flex={1}>
            <YStack gap="s7" paddingBottom="s9">
              <IconButton
                alignSelf="flex-start"
                icon={X}
                aria-label={t("Close")}
                onPress={() => {
                  router.dismissTo(exit);
                }}
              />
              <XStack {...cascade(0)} justifyContent="center" alignItems="center">
                <Animation
                  ref={takeover.to}
                  name="status"
                  trigger={failed ? "fail" : success && !processing ? "succeed" : "wait"}
                  colors={
                    success ? { info: "uiInfoSecondary", infoSoft: "interactiveBaseInformationSoftDefault" } : undefined
                  }
                  width="s11"
                  height="s11"
                  margin={-8}
                  fallback={
                    <Square
                      size="s10"
                      borderRadius="r4"
                      backgroundColor={
                        failed
                          ? "interactiveBaseErrorSoftDefault"
                          : success
                            ? processing
                              ? "interactiveBaseInformationSoftDefault"
                              : "interactiveBaseSuccessSoftDefault"
                            : "backgroundStrong"
                      }
                    >
                      {(pending || (sendError && !!submitted)) && (
                        <ExaSpinner backgroundColor="transparent" color="uiNeutralPrimary" />
                      )}
                      {success && processing && <ExaSpinner backgroundColor="transparent" color="uiInfoSecondary" />}
                      {success && !processing && !failed && (
                        <Check size={48} color="uiSuccessSecondary" strokeWidth={2} />
                      )}
                      {failed && <X size={48} color="uiErrorSecondary" strokeWidth={2} />}
                    </Square>
                  }
                />
              </XStack>
              <YStack gap="s4_5" justifyContent="center" alignItems="center">
                <Text {...cascade(1)} secondary body textAlign={sendError && !failed ? "center" : undefined}>
                  <Trans
                    i18nKey={
                      pending
                        ? "Sending to <em>{{recipient}}</em>"
                        : failed
                          ? "Failed to send to <em>{{recipient}}</em>"
                          : sendError
                            ? "Couldn't confirm send to <em>{{recipient}}</em>"
                            : processing
                              ? "Processing send to <em>{{recipient}}</em>"
                              : "Sent to <em>{{recipient}}</em>"
                    }
                    values={{ recipient: ens || shortenHex(receiver, 5, 7) }}
                    components={{ em: <Text emphasized primary body color="uiNeutralPrimary" /> }}
                  />
                </Text>
                <Text {...cascade(2)} title primary color="uiNeutralPrimary">
                  {`$${receivedUSD.toLocaleString(language, { style: "decimal", minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
                </Text>
                <XStack {...cascade(3)} gap="s2" alignItems="center">
                  <Text emphasized secondary subHeadline>
                    {receivedAmount}
                  </Text>
                  <Text emphasized secondary subHeadline>
                    &nbsp;{receivedSymbol}&nbsp;
                  </Text>
                  <AssetLogo
                    height={16}
                    uri={received?.logoURI}
                    symbol={received?.symbol}
                    width={16}
                    chainId={destinationChain}
                  />
                </XStack>
                {routed && success && (
                  <Text {...cascade(4)} caption secondary textAlign="center">
                    {routeStatus?.substatus === "REFUNDED"
                      ? t("Funds refunded to your account")
                      : routeStatus?.substatus === "PARTIAL"
                        ? t("Delivered on {{network}} with different tokens", { network: networkName })
                        : routeStatus?.status === "DONE"
                          ? t("Funds delivered on {{network}}", { network: networkName })
                          : routeStatus?.status === "FAILED"
                            ? t("Transfer failed on {{network}}", { network: networkName })
                            : routeStatus?.substatus === "WAIT_DESTINATION_TRANSACTION"
                              ? t("Waiting for {{network}}", { network: networkName })
                              : routeStatus?.substatus === "REFUND_IN_PROGRESS"
                                ? t("Refunding your funds")
                                : t("Delivering on {{network}}", { network: networkName })}
                  </Text>
                )}
                {routed && processing && arrivalEstimate !== undefined && (
                  <Text {...cascade(5)} caption secondary textAlign="center">
                    {now - submittedAt > arrivalEstimate.minutes * 120_000
                      ? t("Taking longer than expected. You can close this screen safely.")
                      : t("Estimated arrival ~{{minutes}} min", { minutes: arrivalEstimate.minutes })}
                  </Text>
                )}
              </YStack>
            </YStack>
            {(success || sendError) && (
              <TransactionDetails
                hash={execution?.hash ?? hash}
                chainId={payChain}
                fee={
                  ownerSent
                    ? t("Paid by your wallet")
                    : sponsored
                      ? undefined
                      : networkFeeUSD === undefined || ownerPays
                        ? "—"
                        : `$${networkFeeUSD.toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                }
              />
            )}
          </View>
          {!pending && (
            <YStack flex={2} justifyContent="flex-end" gap="s5">
              {success && (
                <View padded alignItems="center">
                  <Text
                    emphasized
                    footnote
                    color="interactiveBaseBrandDefault"
                    alignSelf="center"
                    hitSlop={20}
                    cursor="pointer"
                    onPress={() => {
                      router.dismissTo(exit);
                    }}
                  >
                    {processing && proposal ? t("View pending requests") : t("Close")}
                  </Text>
                </View>
              )}
              {sendError && (
                <View padded gap="s4">
                  <Button primary onPress={retry}>
                    <Button.Text>{submitted ? t("Check status") : t("Try again")}</Button.Text>
                    <Button.Icon>
                      <ArrowRight size={20} />
                    </Button.Icon>
                  </Button>
                  <Text
                    emphasized
                    footnote
                    color="interactiveBaseBrandDefault"
                    alignSelf="center"
                    hitSlop={20}
                    cursor="pointer"
                    onPress={() => {
                      router.dismissTo(exit);
                    }}
                  >
                    {t("Close")}
                  </Text>
                </View>
              )}
            </YStack>
          )}
        </GradientScrollView>,
      )}
      {takeover.overlay}
    </View>
  );
}

function Recipient({ address, name }: { address: string; name?: string }) {
  const { t } = useTranslation();
  const evm = isAddress(address);
  const groups = (evm ? address.slice(2) : address).match(/.{1,4}/g) ?? [];
  return (
    <YStack gap="s2" alignItems="center" width="100%">
      {!!name && (
        <Text title2 primary width="100%" textAlign="center">
          {name}
        </Text>
      )}
      <XStack
        gap="s2"
        cursor="pointer"
        opacity="press:0.7"
        hitSlop={10}
        role="button"
        aria-label={`${t("Copy address")} ${address}`}
        onPress={() => {
          setStringAsync(address)
            .then(() => {
              toast.success(t("Address copied!"), { duration: 1000 });
            })
            .catch(reportError);
        }}
      >
        {evm && (
          <Text callout primary mono maxFontSizeMultiplier={1}>
            0x
          </Text>
        )}
        <Text callout secondary mono maxFontSizeMultiplier={1} flexShrink={1} textAlign="center">
          <Text callout primary mono>
            {groups[0]}
          </Text>
          {evm
            ? ` ${groups.slice(1, 5).join(" ")}\n${groups.slice(5, -1).join(" ")} `
            : ` ${groups.slice(1, -1).join(" ")} `}
          <Text callout primary mono>
            {groups.at(-1)}
          </Text>
        </Text>
      </XStack>
    </YStack>
  );
}

function Detail({ label, hint, children }: { children: React.ReactNode; hint?: string; label: string }) {
  return (
    <XStack gap="s2" alignItems="center" flexWrap="wrap">
      <Text footnote secondary flexShrink={1}>
        {label}
      </Text>
      {!!hint && (
        <Text footnote color="interactiveOnDisabled" numberOfLines={1} flexGrow={1} flexBasis={0} minWidth="s7">
          {hint}
        </Text>
      )}
      <XStack flexShrink={1} marginLeft="auto">
        {children}
      </XStack>
    </XStack>
  );
}

const probe = 12;

const wrapAbi = parseAbi(["event Deposit(address indexed dst, uint256 wad)"]);

function emitted(logs: readonly { address: Hex; data: Hex; topics: readonly Hex[] }[], emitter: string | undefined) {
  return logs.flatMap(({ address, data, topics: [signature, ...rest] }): Log[] =>
    signature && address.toLowerCase() === emitter?.toLowerCase()
      ? [
          {
            address,
            data,
            topics: [signature, ...rest],
            blockHash: null,
            blockNumber: null,
            logIndex: null,
            removed: false,
            transactionHash: null,
            transactionIndex: null,
          },
        ]
      : [],
  );
}
const slop = 24;
