import React, { useCallback, useEffect, useEffectEvent, useMemo, useReducer, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Redirect, useIsFocused, useLocalSearchParams, useRouter } from "expo-router";

import { toast } from "@tamagui/toast";
import { ScrollView, Separator, XStack, YStack } from "tamagui";

import { startNewTrace } from "@sentry/browser";
import { startInactiveSpan, startSpan, withActiveSpan, type Span } from "@sentry/react-native";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { digits, nonEmpty, parse, pipe, safeParse, string, transform } from "valibot";
import { ContractFunctionExecutionError, ContractFunctionRevertedError, encodeFunctionData, erc20Abi } from "viem";
import { useBytecode, useReadContract, useSendCalls } from "wagmi";

import { alchemyChains } from "@exactly/common/generated/chain";
import { integrationPreviewerAbi, marketAbi } from "@exactly/common/generated/hooks";
import ProposalType from "@exactly/common/ProposalType";
import { Address } from "@exactly/common/validation";
import { divWad, fixedRepayAssets, fixedRepayPosition, min, WAD } from "@exactly/lib";

import AssetSelectionSheet from "./AssetSelectionSheet";
import RepayAmountSelector from "./RepayAmountSelector";
import SafeView from "../../components/shared/SafeView";
import Button from "../../components/shared/StyledButton";
import Text from "../../components/shared/Text";
import View from "../../components/shared/View";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { ChevronRight } from "../../generated/icons/ChevronRight";
import { Coins } from "../../generated/icons/Coins";
import { RefreshCw } from "../../generated/icons/RefreshCw";
import { estimateCalls } from "../../utils/accountClient";
import decodeProposal from "../../utils/decodeProposal";
import executionOptions from "../../utils/executionOptions";
import { balancesOptions, getRoute, getRouteFrom, quoteValidity } from "../../utils/lifi";
import { network } from "../../utils/networkOptions";
import paidFee from "../../utils/paidFee";
import { format } from "../../utils/precision";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import useAccount from "../../utils/useAccount";
import useAsset from "../../utils/useAsset";
import useBack from "../../utils/useBack";
import useCover from "../../utils/useCover";
import useDraft from "../../utils/useDraft";
import useInsets from "../../utils/useInsets";
import useNetwork from "../../utils/useNetwork";
import usePortfolio from "../../utils/usePortfolio";
import useProposalManager from "../../utils/useProposalManager";
import useSimulateProposal, { useProposalPreview } from "../../utils/useSimulateProposal";
import useSingleMutation from "../../utils/useSingleMutation";
import exa from "../../utils/wagmi/exa";
import waitForCalls from "../../utils/waitForCalls";
import AssetLogo from "../shared/AssetLogo";
import Failure from "../shared/Failure";
import IconButton from "../shared/IconButton";
import Pending from "../shared/Pending";
import Sheen from "../shared/Sheen";
import Skeleton from "../shared/Skeleton";
import Stage from "../shared/Stage";
import Success from "../shared/Success";
import useOutcome from "../shared/useOutcome";
import Working from "../shared/Working";

export default function Repay() {
  const insets = useInsets();
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const { address: account } = useAccount();
  const router = useRouter();
  const back = useBack();
  const chainId = useNetwork();
  const { balancerVault, integrationPreviewer, marketUSDC, swapper } = network(chainId);
  const { assets } = usePortfolio({ chainId, sortBy: "usdcFirst" });
  const { market: exaUSDC, timestamp } = useAsset(marketUSDC, chainId);
  const usdc = exaUSDC?.asset;
  const [enableSimulations, setEnableSimulations] = useState(true);
  const [fee, setFee] = useState<Awaited<ReturnType<typeof paidFee>>>();
  const [assetSelectionOpen, setAssetSelectionOpen] = useState(false);
  const [denyExchanges, addDeniedExchange] = useReducer(
    (state: Record<string, boolean>, tool: string) => (state[tool] ? state : { ...state, [tool]: true }),
    {},
  );
  const { maturity: maturityQuery, asset: assetQuery, external: externalQuery } = useLocalSearchParams();
  const manuallySelectedAsset = useMemo<{ address?: Address; external: boolean }>(() => {
    const parsed = safeParse(Address, assetQuery);
    return parsed.success ? { address: parsed.output, external: externalQuery === "true" } : { external: true };
  }, [assetQuery, externalQuery]);
  const selectedAsset = useMemo(() => {
    if (manuallySelectedAsset.address) return manuallySelectedAsset;
    if (!assets[0]) return manuallySelectedAsset;
    const { type } = assets[0];
    return {
      address: type === "external" ? parse(Address, assets[0].address) : parse(Address, assets[0].market),
      external: type === "external",
    };
  }, [manuallySelectedAsset, assets]);
  const restored = useDraft(`pay/${String(maturityQuery)}`, (): bigint | undefined => selectedRepayAssets);
  const [selectedRepayAssets, setSelectedRepayAssets] = useState(restored);
  const {
    markets,
    externalAsset,
    available: externalAssetAvailable,
    isFetching: isFetchingAsset,
    queryKey: assetQueryKey,
  } = useAsset(selectedAsset.address, chainId);
  const [displayValues, setDisplayValues] = useState<{
    amount: number;
    asset?: Address;
    currency?: string;
    repayAssets: bigint;
    usdAmount: number;
  }>({ amount: 0, repayAssets: 0n, usdAmount: 0 });
  const { mutateAsync: mutateSendCalls } = useSendCalls();
  const traceRef = useRef<Span>(undefined);
  const prepareRef = useRef<Span>(undefined);
  const executionRef = useRef<Span>(undefined);
  const failedRef = useRef(false);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    traceRef.current = startNewTrace(() => startInactiveSpan({ name: "repay", op: "repay" }));
    return () => {
      mountedRef.current = false;
      leave();
    };
  }, []);
  useEffect(() => {
    const root = traceRef.current;
    if (!root?.isRecording() || prepareRef.current?.isRecording()) return;
    prepareRef.current = startInactiveSpan({ name: "repay.prepare", op: "repay.prepare", parentSpan: root });
  }, [selectedAsset.address]);
  const { data: bytecode } = useBytecode({ address: account, chainId, query: { enabled: !!account } });
  const withUSDC = selectedAsset.address === marketUSDC;
  const mode = selectedAsset.address
    ? selectedAsset.external
      ? "external"
      : withUSDC
        ? "repay"
        : "crossRepay"
    : "none";

  const maturity = useMemo(() => {
    const { success, output } = safeParse(
      pipe(string(), nonEmpty("no maturity"), digits("bad maturity"), transform(BigInt as (input: string) => bigint)),
      maturityQuery,
    );
    if (success) return output;
  }, [maturityQuery]);

  const { data: fixedRepaySnapshot } = useReadContract({
    address: integrationPreviewer,
    chainId,
    abi: integrationPreviewerAbi,
    functionName: "fixedRepaySnapshot",
    args: account ? [account, marketUSDC, maturity ?? 0n] : undefined,
    query: { enabled: !!account && !!bytecode && !!maturity },
  });

  const proposalManager = useProposalManager(chainId);
  const proposalPreview = useProposalPreview({ account, chainId, poll: true });
  const proposalPreviewFailed = !!proposalPreview.error && proposalPreview.delay === undefined;
  const proposalPreviewToastedRef = useRef(false);
  const [retryingProposalPreview, setRetryingProposalPreview] = useState(false);
  useEffect(() => {
    if (!proposalPreviewFailed) {
      proposalPreviewToastedRef.current = false;
      return;
    }
    if (retryingProposalPreview || proposalPreviewToastedRef.current) return;
    proposalPreviewToastedRef.current = true;
    toast.error(t("An error occurred. Please try again later."), { duration: 1000 });
  }, [proposalPreviewFailed, retryingProposalPreview, t]);
  const simulationTimestamp =
    proposalPreview.delay === undefined ? undefined : Number(timestamp) + Number(proposalPreview.delay);

  const borrow = exaUSDC?.fixedBorrowPositions.find((b) => b.maturity === maturity);
  const previewValueUSD =
    borrow && exaUSDC ? (borrow.previewValue * exaUSDC.usdPrice) / 10n ** BigInt(exaUSDC.decimals) : 0n;

  const positionValue = borrow ? borrow.position.principal + borrow.position.fee : 0n;

  const positions = markets
    ?.map((market) => ({
      ...market,
      usdValue: (market.floatingDepositAssets * market.usdPrice) / BigInt(10 ** market.decimals),
    }))
    .filter(({ floatingDepositAssets }) => floatingDepositAssets > 0n);

  const repayMarket = positions?.find((p) => p.market === selectedAsset.address);
  const symbol =
    repayMarket?.symbol.slice(3) === "WETH" ? "ETH" : (repayMarket?.symbol.slice(3) ?? externalAsset?.symbol);
  const repayMarketAvailable =
    repayMarket && selectedAsset.address && !selectedAsset.external ? repayMarket.floatingDepositAssets : 0n;

  const { data: balancerUSDCBalance } = useReadContract({
    address: usdc,
    chainId,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: balancerVault ? [balancerVault] : undefined,
    query: {
      enabled: !!account && !!bytecode && !!balancerVault,
      select: (data) => (data * (WAD * 990n)) / 1000n / WAD,
      refetchInterval: 20_000,
    },
  });

  // eslint-disable-next-line @tanstack/query/exhaustive-deps -- the trace only observes the query
  const { data: routeFrom, isFetching: isRouteFromFetching } = useQuery({
    queryKey: [
      "lifi",
      "routeFrom",
      chainId,
      usdc,
      mode,
      account,
      selectedAsset.address,
      repayMarket,
      denyExchanges,
      externalAsset ? !!externalAssetAvailable : !!repayMarketAvailable,
    ],
    queryFn: () =>
      startSpan(
        {
          name: "repay.available",
          op: "repay.available",
          parentSpan: prepareRef.current?.isRecording() ? prepareRef.current : null,
          onlyIfParent: true,
        },
        () => {
          switch (mode) {
            case "crossRepay":
              if (!account || !usdc || !repayMarket || !repayMarketAvailable) {
                throw new Error("implementation error");
              }
              return getRouteFrom({
                fromChainId: chainId,
                toChainId: chainId,
                fromTokenAddress: repayMarket.asset,
                toTokenAddress: usdc,
                fromAmount: repayMarketAvailable,
                fromAddress: account,
                toAddress: account,
                denyExchanges,
              });
            case "external":
              if (!externalAssetAvailable) throw new Error("no external asset available");
              if (!account || !usdc || !selectedAsset.address) throw new Error("implementation error");
              if (!externalAsset) throw new Error("not external asset");
              return getRouteFrom({
                fromChainId: chainId,
                toChainId: chainId,
                fromTokenAddress: selectedAsset.address,
                toTokenAddress: usdc,
                fromAmount: externalAssetAvailable,
                fromAddress: account,
                toAddress: account,
                denyExchanges,
              });
            default:
              throw new Error("implementation error");
          }
        },
      ),
    enabled:
      enableSimulations &&
      (externalAsset ? !!externalAssetAvailable : !!repayMarketAvailable) &&
      (mode === "crossRepay" || mode === "external"),
    refetchInterval: 20_000,
    placeholderData: keepPreviousData,
  });

  const availableForRepayment = useMemo(() => ((routeFrom?.toAmount ?? 0n) * 97n) / 100n, [routeFrom?.toAmount]);

  const availableUSDC = repayMarket?.market === exaUSDC?.market ? repayMarketAvailable : availableForRepayment;
  const effectiveAvailable = balancerUSDCBalance ? min(balancerUSDCBalance, availableUSDC) : availableUSDC;

  const repayAssetsForFullDebt =
    fixedRepaySnapshot && simulationTimestamp && positionValue > 0n
      ? fixedRepayAssets(fixedRepaySnapshot, Number(maturity ?? 0n), positionValue, simulationTimestamp)
      : undefined;

  const maxRepayInput = repayAssetsForFullDebt ? min(effectiveAvailable, repayAssetsForFullDebt) : 0n;

  const repayAssets = selectedRepayAssets === undefined ? maxRepayInput : min(selectedRepayAssets, maxRepayInput);

  const positionAssets =
    fixedRepaySnapshot && repayAssets && simulationTimestamp && positionValue > 0n
      ? pad(fixedRepayPosition(fixedRepaySnapshot, Number(maturity ?? 0n), repayAssets, simulationTimestamp))
      : 0n;

  const discountOrPenalty = repayAssets && positionAssets ? divWad(repayAssets, positionAssets) : 0n;
  const discountOrPenaltyPercentage = Number(((WAD - discountOrPenalty) * 10n ** 8n) / WAD) / Number(10n ** 8n);

  const maxRepay = borrow ? (repayAssets ? pad(repayAssets, SLIPPAGE_DIVISOR) : undefined) : 0n;
  const {
    data: route,
    dataUpdatedAt: routeUpdatedAt,
    error: routeError,
    isPending: isRoutePending,
    isFetching: isRouteFetching,
    // eslint-disable-next-line @tanstack/query/exhaustive-deps -- the trace only observes the query
  } = useQuery({
    queryKey: [
      "lifi",
      "route",
      chainId,
      usdc,
      mode,
      account,
      selectedAsset.address,
      repayMarket,
      denyExchanges,
      maxRepay,
    ],
    queryFn: () => {
      if (!maxRepay) throw new Error("no max repay");
      return startSpan(
        {
          name: "repay.quote",
          op: "repay.quote",
          parentSpan: prepareRef.current?.isRecording() ? prepareRef.current : null,
          onlyIfParent: true,
        },
        () => {
          switch (mode) {
            case "crossRepay":
              if (!account || !usdc || !repayMarket) throw new Error("implementation error");
              return getRoute(chainId, repayMarket.asset, usdc, maxRepay, account, account, denyExchanges);
            case "external":
              if (!account || !usdc || !selectedAsset.address) throw new Error("implementation error");
              return getRoute(chainId, selectedAsset.address, usdc, maxRepay, account, account, denyExchanges);
            default:
              throw new Error("implementation error");
          }
        },
      );
    },
    enabled: enableSimulations && !!maxRepay && (mode === "crossRepay" || mode === "external") && positionAssets > 0n,
    refetchInterval: 20_000,
  });

  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!routeUpdatedAt) return;
    const timer = setTimeout(
      () => setNow(Math.max(Date.now(), routeUpdatedAt + quoteValidity)),
      routeUpdatedAt + quoteValidity - Date.now(),
    );
    return () => clearTimeout(timer);
  }, [routeUpdatedAt]);
  const quoteExpired = !!route && now >= routeUpdatedAt + quoteValidity;

  const maxAmountIn = route?.fromAmount ? pad(route.fromAmount, SLIPPAGE_DIVISOR) + 69n : undefined; // HACK try to avoid ZERO_SHARES on dust deposit

  const externalCalls =
    mode === "external" && account && maturity && selectedAsset.address && usdc && route?.fromAmount && maxRepay
      ? [
          {
            to: selectedAsset.address,
            data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [swapper, route.fromAmount] }),
          },
          { to: swapper, data: route.data },
          {
            to: usdc,
            data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [marketUSDC, maxRepay] }),
          },
          {
            to: marketUSDC,
            data: encodeFunctionData({
              abi: marketAbi,
              functionName: "repayAtMaturity",
              args: [maturity, positionAssets, maxRepay, account],
            }),
          },
        ]
      : undefined;
  const { data: balances } = useQuery(balancesOptions(account));
  const {
    data: estimate,
    error: estimateError,
    isPlaceholderData: isEstimateStale,
    // eslint-disable-next-line @tanstack/query/exhaustive-deps -- the trace only observes the query
  } = useQuery({
    queryKey: [
      "estimateCalls",
      chainId,
      externalCalls,
      route?.fromAmount,
      selectedAsset.address,
      balances?.[chainId]?.map((token) => [token.address, token.amount]),
    ],
    queryFn: () => {
      if (!externalCalls || !route?.fromAmount || !selectedAsset.address) throw new Error("no calls ready");
      const spend = { amount: route.fromAmount, token: selectedAsset.address };
      return startSpan(
        {
          name: "repay.estimate",
          op: "repay.estimate",
          parentSpan: prepareRef.current?.isRecording() ? prepareRef.current : null,
          onlyIfParent: true,
        },
        () => estimateCalls(exa, chainId, externalCalls, spend),
      );
    },
    enabled: enableSimulations && !!externalCalls && positionAssets > 0n,
    placeholderData: keepPreviousData,
  });
  const deficit = isEstimateStale ? undefined : estimate?.shortfall;
  useQuery({
    ...balancesOptions(account),
    refetchInterval: deficit ? quoteValidity / 3 : false,
    notifyOnChangeProps: [],
  });
  const shortfall = deficit
    ? t(
        deficit.native
          ? "You need ~{{amount}} {{symbol}} on {{network}} for network fees."
          : "Keep ~{{amount}} {{symbol}} for network fees.",
        {
          amount: format(deficit.amount, deficit.token, language),
          symbol: deficit.token.symbol,
          network: alchemyChains.get(chainId)?.name ?? String(chainId),
        },
      )
    : undefined;

  const {
    request: repayPropose,
    error: repayExecuteProposalError,
    isPending: isSimulatingRepay,
  } = useSimulateProposal({
    account,
    chainId,
    amount: maxRepay,
    market: selectedAsset.address,
    proposalType: ProposalType.RepayAtMaturity,
    maturity,
    positionAssets,
    enabled: enableSimulations && mode === "repay" && positionAssets > 0n,
  });

  const {
    request: crossRepayPropose,
    error: crossRepayExecuteProposalError,
    isPending: isSimulatingCrossRepay,
  } = useSimulateProposal({
    account,
    chainId,
    amount: maxAmountIn,
    market: selectedAsset.address,
    proposalType: ProposalType.CrossRepayAtMaturity,
    marketOut: marketUSDC,
    maturity,
    positionAssets,
    maxRepay,
    route: route?.data,
    enabled: enableSimulations && mode === "crossRepay" && positionAssets > 0n && !!route,
    fresh: () => Date.now() < routeUpdatedAt + quoteValidity,
  });

  const pressed = {
    amount: withUSDC ? repayAssets : route?.fromAmount,
    proposal: mode === "repay" ? repayPropose : mode === "crossRepay" ? crossRepayPropose : undefined,
  };
  const {
    mutate: repay,
    isPending: isRepaying,
    isSuccess: isRepaySuccess,
    data: repayReceipt,
    error: writeContractError,
    reset: resetRepay,
  } = useSingleMutation({
    async mutationFn({ amount, proposal }: typeof pressed) {
      const root = traceRef.current;
      if (route) root?.setAttribute("repay.quote.age", Date.now() - routeUpdatedAt);
      if (!repayMarket) throw new Error("no repay market");
      if (!amount) throw new Error("no route");
      if (!proposal) throw new Error(mode === "crossRepay" ? "no cross repay simulation" : "no repay simulation");
      const { address, abi, functionName, args } = proposal;
      const { id } = await startSpan({ name: "wallet.send", op: "wallet.send", parentSpan: root }, () =>
        mutateSendCalls({
          chainId,
          calls: [{ to: address, data: encodeFunctionData({ abi, functionName, args }) }],
          capabilities: { spend: { amount, token: repayMarket.market } },
        }),
      );
      const { receipts, status } = await startSpan(
        { name: "wallet.receipt", op: "wallet.receipt", parentSpan: root },
        () => waitForCalls(exa, id),
      );
      if (status === "failure") throw new Error("failed to repay");
      paidFee(chainId, account, receipts?.flatMap(({ logs }) => logs) ?? [])
        .then(setFee)
        .catch(reportError);
      return receipts?.at(-1);
    },
    onMutate({ amount }) {
      setEnableSimulations(false);
      setFee(undefined);
      if (!repayMarket) return;
      if (!amount) return;
      setDisplayValues({
        amount: Number(amount) / 10 ** repayMarket.decimals,
        asset: selectedAsset.address,
        currency: symbol,
        repayAssets,
        usdAmount: Number(previewValueUSD) / 1e18,
      });
    },
    onSuccess() {
      queryClient.invalidateQueries({ queryKey: assetQueryKey }).catch(reportError);
      queryClient.invalidateQueries({ queryKey: ["activity", "statement"] }).catch(reportError);
      traceRef.current?.setAttribute("repay.failure", undefined);
      if (!mountedRef.current) traceRef.current?.setAttribute("repay.state", "processing").setStatus({ code: 1 }).end();
    },
    onSettled() {
      setEnableSimulations(true);
    },
    onError(error) {
      if (report(error)) resetRepay();
    },
  });

  const {
    mutateAsync: repayWithExternalAsset,
    isPending: isExternalRepaying,
    isSuccess: isExternalRepaySuccess,
    error: externalRepayError,
    reset: resetExternalRepay,
  } = useSingleMutation({
    async mutationFn() {
      if (!account) throw new Error("no account");
      if (!externalAsset) throw new Error("no external asset");
      if (!selectedAsset.address) throw new Error("no selected asset");
      if (!selectedAsset.external) throw new Error("not external asset");
      if (!route?.fromAmount) throw new Error("no route from amount");
      if (!positionAssets) throw new Error("no position assets");
      if (!externalCalls) throw new Error("no calls");
      const root = traceRef.current;
      root?.setAttribute("repay.quote.age", Date.now() - routeUpdatedAt);
      const { id } = await startSpan({ name: "wallet.send", op: "wallet.send", parentSpan: root }, () =>
        mutateSendCalls({
          chainId,
          calls: externalCalls,
          capabilities: { spend: { amount: route.fromAmount, token: selectedAsset.address } },
        }),
      );
      const { receipts, status } = await startSpan(
        { name: "wallet.receipt", op: "wallet.receipt", parentSpan: root },
        () => waitForCalls(exa, id),
      );
      if (status === "failure") throw new Error("failed to repay with external asset");
      paidFee(chainId, account, receipts?.flatMap(({ logs }) => logs) ?? [])
        .then(setFee)
        .catch(reportError);
    },
    onMutate() {
      setEnableSimulations(false);
      setFee(undefined);
      if (!externalAsset) return;
      if (!route?.fromAmount) return;
      setDisplayValues({
        amount: Number(route.fromAmount) / 10 ** externalAsset.decimals,
        asset: selectedAsset.address,
        currency: symbol,
        repayAssets,
        usdAmount: (Number(externalAsset.priceUSD) * Number(route.fromAmount)) / 10 ** externalAsset.decimals,
      });
    },
    onSuccess() {
      queryClient.invalidateQueries({ queryKey: assetQueryKey }).catch(reportError);
      queryClient.invalidateQueries({ queryKey: ["lifi", "balances"] }).catch(reportError);
      queryClient.invalidateQueries({ queryKey: ["activity", "statement"] }).catch(reportError);
      traceRef.current?.setAttribute("repay.failure", undefined).setStatus({ code: 1 }).end();
    },
    onSettled() {
      setEnableSimulations(true);
    },
    onError(error) {
      if (report(error)) resetExternalRepay();
    },
  });

  function report(error: unknown) {
    const { authKnown } = withActiveSpan(traceRef.current ?? null, () => reportError(error));
    failedRef.current = !authKnown;
    traceRef.current?.setAttribute("repay.failure", authKnown ? "signature" : "send");
    if (!mountedRef.current) {
      traceRef.current?.setStatus({ code: 2, message: authKnown ? "cancelled" : "internal_error" }).end();
    }
    return authKnown;
  }

  const simulationError = {
    repay: repayExecuteProposalError,
    crossRepay: crossRepayExecuteProposalError ?? routeError,
    external:
      routeError ??
      (route?.fromAmount && route.fromAmount > externalAssetAvailable ? new Error("insufficient funds") : undefined) ?? // TODO simulate with [eth_simulateV1](https://viem.sh/docs/actions/public/simulateCalls)
      estimateError,
    none: null,
  }[mode];
  const { preview } = proposalPreview;
  const queued = (mode === "repay" || mode === "crossRepay") && !!preview && preview.queueNonce > preview.nonce;
  const isSimulating = {
    repay: isSimulatingRepay,
    crossRepay: isSimulatingCrossRepay,
    external: !estimateError && (!estimate || isEstimateStale),
    none: false,
  }[mode];

  const expired = useEffectEvent(() => !!route && Date.now() >= routeUpdatedAt + quoteValidity);
  useEffect(() => {
    if (
      !simulationError ||
      queued ||
      !route?.tool ||
      !(simulationError instanceof ContractFunctionExecutionError) ||
      !(simulationError.cause instanceof ContractFunctionRevertedError) ||
      simulationError.cause.data?.errorName === "MarketFrozen"
    ) {
      return;
    }
    if (expired()) return;
    addDeniedExchange(route.tool);
  }, [addDeniedExchange, queued, route?.tool, simulationError]);

  const isPending = mode === "external" ? isExternalRepaying : isRepaying;
  const isSuccess = mode === "external" ? isExternalRepaySuccess : isRepaySuccess;
  const writeError = mode === "external" ? externalRepayError : writeContractError;

  const focused = useIsFocused();
  useCover(focused && (isPending || isSuccess || !!writeError));

  const handleAssetSelect = useCallback(
    (address: Address, external: boolean) => {
      router.setParams({ asset: address, external: String(external) });
    },
    [router],
  );

  const needsRoute = mode === "crossRepay" || mode === "external";
  const disabled =
    mode === "none" ||
    queued ||
    repayAssets === 0n ||
    isSimulating ||
    !!simulationError ||
    (mode !== "external" && !pressed.proposal) ||
    (needsRoute && (!route || quoteExpired)) ||
    !!shortfall;
  const loading =
    queued || isSimulating || isPending || (selectedAsset.external && isRoutePending) || (needsRoute && quoteExpired);

  const proposal = useMemo(
    () =>
      mode !== "external" && repayReceipt && account
        ? decodeProposal(repayReceipt, account, proposalManager ?? undefined)
        : undefined,
    [mode, repayReceipt, account, proposalManager],
  );
  const { data: execution } = useQuery(
    executionOptions(chainId, account, proposal?.proposalManager, proposal?.nonce, proposal?.since),
  );
  useEffect(() => {
    if (isPending || isSuccess || !traceRef.current?.isRecording()) return;
    traceRef.current.setAttributes({
      "repay.mode": mode,
      "repay.source": mode === "external" ? "wallet" : "deposit",
      "repay.provider": route?.tool,
      "repay.chain": chainId,
      "repay.asset": symbol,
      "repay.timing": repayAssets ? (discountOrPenaltyPercentage >= 0 ? "early" : "late") : undefined,
      "repay.full": repayAssets && repayAssetsForFullDebt ? repayAssets >= repayAssetsForFullDebt : undefined,
    });
  }, [
    isPending,
    isSuccess,
    mode,
    route?.tool,
    chainId,
    symbol,
    repayAssets,
    discountOrPenaltyPercentage,
    repayAssetsForFullDebt,
  ]);
  useEffect(() => {
    if (!disabled && prepareRef.current?.isRecording()) prepareRef.current.setStatus({ code: 1 }).end();
  }, [disabled, selectedAsset.address]);
  useEffect(() => {
    if (!proposal || !traceRef.current?.isRecording()) return;
    executionRef.current = startInactiveSpan({
      name: "proposal.execution",
      op: "proposal.execution",
      parentSpan: traceRef.current,
      attributes: { "proposal.type": ProposalType[proposal.proposalType]?.toLowerCase() },
    });
  }, [proposal]);
  useEffect(() => {
    const root = traceRef.current;
    if (!execution || !root?.isRecording()) return;
    const result = execution.executed ? ({ code: 1 } as const) : ({ code: 2, message: "internal_error" } as const);
    executionRef.current?.setStatus(result).end();
    root
      .setAttribute("repay.failure", execution.executed ? undefined : "execution")
      .setStatus(result)
      .end();
  }, [execution]);
  useEffect(() => {
    const root = traceRef.current;
    if (!isRepaySuccess || !root?.isRecording() || proposal) return;
    root.setAttribute("repay.state", "processing").setStatus({ code: 1 }).end();
  }, [isRepaySuccess, proposal]);
  const leave = useEffectEvent(() => {
    const [reason, message] = proposalPreviewFailed
      ? (["preview", "internal_error"] as const)
      : queued
        ? (["queued", "failed_precondition"] as const)
        : shortfall
          ? (["gas", "failed_precondition"] as const)
          : routeError
            ? (["route", "internal_error"] as const)
            : simulationError
              ? (["simulation", "internal_error"] as const)
              : ([undefined, "cancelled"] as const);
    const status = { code: 2, message } as const;
    if (prepareRef.current?.isRecording()) {
      prepareRef.current.setAttribute("repay.failure", reason).setStatus(status).end();
    }
    const root = traceRef.current;
    if (!root?.isRecording() || isPending) return;
    if (isSuccess) {
      executionRef.current?.setStatus({ code: 2, message: "cancelled" }).end();
      root.setAttribute("repay.state", "processing").setStatus({ code: 1 }).end();
      return;
    }
    if (writeError) {
      root.setStatus({ code: 2, message: failedRef.current ? "internal_error" : "cancelled" }).end();
      return;
    }
    if (reason) root.setAttribute("repay.failure", reason);
    root.setStatus(status).end();
  });
  const dueDateFormatted = useMemo(
    () =>
      maturity
        ? new Date(Number(maturity) * 1000).toLocaleDateString(language, {
            year: "numeric",
            month: "short",
            day: "numeric",
          })
        : "",
    [maturity, language],
  );

  const handleButtonText = () => {
    if (repayAssets === 0n) return t("Enter amount");
    if (queued) return t("Pending request...");
    if (simulationError || shortfall) return t("Cannot proceed");
    if (loading) return t("Please wait...");
    return t("Confirm payment");
  };

  const outcome = useOutcome(
    isPending ? "working" : isSuccess ? "success" : writeError ? "failure" : "form",
    t("Processing"),
    isSuccess && (mode === "external" || !proposalManager) ? "success" : !isPending && writeError ? "error" : undefined,
  );

  function close() {
    back(() => {
      router.dismissTo("/(main)/(home)");
    });
  }

  if (!maturity) return <Redirect href="/(main)/(home)" />;
  if (outcome.form)
    return (
      <Stage outcome={outcome} onClose={close}>
        <SafeView fullScreen backgroundColor="backgroundMild" paddingBottom="s0">
          <View fullScreen gap="s5" paddingTop="s4_5">
            <View flexDirection="row" gap="s3_5" justifyContent="space-around" alignItems="center">
              <View padded position="absolute" left="s0" {...outcome.faded}>
                <IconButton icon={ArrowLeft} aria-label={t("Back")} onBack={close} />
              </View>
              <Sheen>
                <Text color="uiNeutralPrimary" emphasized subHeadline textAlign="center">
                  {t("Pay due {{date}}", { date: dueDateFormatted })}
                </Text>
              </Sheen>
            </View>
            <ScrollView
              showsVerticalScrollIndicator={false}
              contentContainerStyle={{ flexGrow: 1, justifyContent: "space-between" }}
            >
              <View padded>
                <YStack gap="s4" paddingTop="s5">
                  <YStack gap="s4" {...outcome.faded}>
                    <XStack justifyContent="space-between" gap="s3" alignItems="center">
                      <Text secondary footnote textAlign="left">
                        {t("Debt")}
                      </Text>
                      <XStack alignItems="center" gap="s2">
                        <AssetLogo symbol="USDC" width={24} height={24} />
                        <Text primary title3 textAlign="right">
                          {(Number(positionValue) / 1e6).toLocaleString(language, {
                            minimumFractionDigits: 0,
                            maximumFractionDigits: 6,
                          })}
                        </Text>
                      </XStack>
                    </XStack>
                    <XStack justifyContent="space-between" gap="s3" alignItems="center">
                      <Text secondary footnote textAlign="left">
                        {t("Enter amount")}
                      </Text>
                    </XStack>
                  </YStack>

                  {proposalPreviewFailed ? (
                    <YStack alignItems="center" gap="s4" padding="s4">
                      <Text secondary footnote textAlign="center">
                        {t("An error occurred. Please try again later.")}
                      </Text>
                      <Button
                        primary
                        loading={retryingProposalPreview}
                        disabled={retryingProposalPreview}
                        onPress={() => {
                          proposalPreviewToastedRef.current = false;
                          setRetryingProposalPreview(true);
                          proposalPreview
                            .refetch()
                            .catch(reportError)
                            .finally(() => setRetryingProposalPreview(false));
                        }}
                      >
                        <Button.Text>{t("Retry")}</Button.Text>
                        <Button.Icon>
                          <RefreshCw />
                        </Button.Icon>
                      </Button>
                    </YStack>
                  ) : proposalPreview.delay === undefined ? (
                    <Skeleton height={180} width="100%" />
                  ) : (
                    <RepayAmountSelector
                      value={repayAssets}
                      onChange={setSelectedRepayAssets}
                      maxRepayInput={maxRepayInput}
                      totalPositionRepay={repayAssetsForFullDebt ?? 0n}
                      balancerBalance={balancerUSDCBalance}
                      positionValue={positionValue}
                    />
                  )}
                  {(!!positionAssets || !!repayAssets) && (
                    <YStack gap="s4" {...outcome.faded}>
                      {positionAssets ? (
                        <XStack justifyContent="space-between" gap="s3" alignItems="center">
                          <Text secondary footnote textAlign="left">
                            {t("Subtotal")}
                          </Text>
                          <XStack alignItems="center" gap="s3">
                            <AssetLogo symbol="USDC" width={20} height={20} />
                            {isRouteFetching ? (
                              <Skeleton height={25} width={40} />
                            ) : (
                              <Text title3 maxFontSizeMultiplier={1} numberOfLines={1} textAlign="right">
                                {(Number(positionAssets) / 1e6).toLocaleString(language, {
                                  minimumFractionDigits: 0,
                                  maximumFractionDigits: 2,
                                  useGrouping: false,
                                })}
                              </Text>
                            )}
                          </XStack>
                        </XStack>
                      ) : null}
                      {repayAssets ? (
                        <>
                          <XStack justifyContent="space-between" gap="s3" alignItems="center">
                            {discountOrPenaltyPercentage >= 0 ? (
                              <Text secondary footnote textAlign="left">
                                {t("Early repay discount")}{" "}
                                <Text color="uiSuccessSecondary" footnote textAlign="left">
                                  {t("{{discount}} off", {
                                    discount: Math.abs(discountOrPenaltyPercentage)
                                      .toLocaleString(language, {
                                        style: "percent",
                                        minimumFractionDigits: 2,
                                        maximumFractionDigits: 2,
                                      })
                                      .replaceAll(/\s+/g, ""),
                                  })}
                                </Text>
                              </Text>
                            ) : (
                              <Text secondary footnote textAlign="left">
                                {t("Late repay")}{" "}
                                <Text color="uiErrorSecondary" footnote textAlign="left">
                                  {t("Penalties {{percent}}", {
                                    percent: Math.abs(discountOrPenaltyPercentage)
                                      .toLocaleString(language, {
                                        style: "percent",
                                        minimumFractionDigits: 2,
                                        maximumFractionDigits: 2,
                                      })
                                      .replaceAll(/\s+/g, ""),
                                  })}
                                </Text>
                              </Text>
                            )}
                            <XStack alignItems="center" gap="s2">
                              <AssetLogo symbol="USDC" width={20} height={20} />
                              <Text
                                primary
                                title3
                                textAlign="right"
                                color={
                                  discountOrPenaltyPercentage >= 0
                                    ? "interactiveOnBaseSuccessSoft"
                                    : "interactiveOnBaseErrorSoft"
                                }
                              >
                                {Math.abs(Number(positionAssets - repayAssets) / 1e6).toLocaleString(language, {
                                  minimumFractionDigits: 0,
                                  maximumFractionDigits: 2,
                                })}
                              </Text>
                            </XStack>
                          </XStack>
                          <Separator height={1} borderColor="borderNeutralSoft" />
                          <XStack justifyContent="space-between" gap="s3" alignItems="center">
                            <Text secondary footnote textAlign="left">
                              {t("You will pay")}
                            </Text>
                            <YStack alignItems="flex-end">
                              <XStack alignItems="center" gap="s3">
                                <AssetLogo symbol="USDC" width={20} height={20} />
                                {isRouteFetching ? (
                                  <Skeleton height={25} width={40} />
                                ) : (
                                  <Text
                                    title3
                                    maxFontSizeMultiplier={1}
                                    numberOfLines={1}
                                    textAlign="right"
                                    color={discountOrPenaltyPercentage >= 0 ? "uiSuccessSecondary" : "uiErrorSecondary"}
                                  >
                                    {(Number(repayAssets) / 1e6).toLocaleString(language, {
                                      minimumFractionDigits: 2,
                                      maximumFractionDigits: 2,
                                      useGrouping: false,
                                    })}
                                  </Text>
                                )}
                              </XStack>
                              {route && (
                                <XStack gap="s3" alignItems="center" justifyContent="flex-end">
                                  <Text
                                    secondary
                                    footnote
                                    maxFontSizeMultiplier={1}
                                    numberOfLines={1}
                                    textAlign="right"
                                  >
                                    {`${(
                                      Number(route.fromAmount) /
                                      10 ** (externalAsset ? externalAsset.decimals : (repayMarket?.decimals ?? 18))
                                    ).toLocaleString(language, {
                                      minimumFractionDigits: 2,
                                      maximumFractionDigits: 8,
                                      useGrouping: false,
                                    })} ${symbol}`}
                                  </Text>
                                </XStack>
                              )}
                            </YStack>
                          </XStack>
                        </>
                      ) : null}
                    </YStack>
                  )}
                </YStack>
              </View>
            </ScrollView>
            <View padded>
              <View
                position="absolute"
                inset={0}
                backgroundColor="backgroundSoft"
                borderTopLeftRadius="r4"
                borderTopRightRadius="r4"
                {...outcome.faded}
              />
              <YStack gap="s4" paddingBottom={insets.bottom}>
                <YStack gap="s4" {...outcome.faded}>
                  <XStack
                    justifyContent="space-between"
                    gap="s3"
                    alignItems="center"
                    cursor="pointer"
                    onPress={() => {
                      setAssetSelectionOpen(true);
                    }}
                  >
                    <Text secondary callout textAlign="left">
                      {t("Pay with")}
                    </Text>
                    <XStack gap="s3" alignItems="center">
                      <AssetLogo height={16} symbol={symbol} chainId={chainId} width={16} />
                      <Text primary emphasized headline textAlign="right">
                        {symbol}
                      </Text>
                      <ChevronRight size={24} color="interactiveBaseBrandDefault" />
                    </XStack>
                  </XStack>
                  <XStack justifyContent="space-between" gap="s3">
                    <Text secondary callout textAlign="left">
                      {t("Portfolio balance")}
                    </Text>
                    <YStack gap="s2">
                      <XStack alignItems="center" gap="s2">
                        <AssetLogo height={16} symbol={symbol} chainId={chainId} width={16} />
                        {isFetchingAsset ? (
                          <Skeleton height={23} width={100} />
                        ) : (
                          <Text primary emphasized headline textAlign="right">
                            {(repayMarket
                              ? Number(repayMarketAvailable) / 10 ** repayMarket.decimals
                              : Number(externalAssetAvailable) / 10 ** (externalAsset?.decimals ?? 18)
                            ).toLocaleString(language, {
                              minimumFractionDigits: 0,
                              maximumFractionDigits: 8,
                              useGrouping: false,
                            })}
                          </Text>
                        )}
                      </XStack>
                    </YStack>
                  </XStack>
                  <XStack
                    justifyContent="space-between"
                    gap="s3"
                    opacity={selectedAsset.address === exaUSDC?.market ? 0 : 1}
                    pointerEvents={selectedAsset.address === exaUSDC?.market ? "none" : "auto"}
                  >
                    <Text secondary callout textAlign="left">
                      {t("Available for repayment")}
                    </Text>
                    <YStack gap="s2">
                      <XStack alignItems="center" gap="s2">
                        <AssetLogo symbol="USDC" width={16} height={16} />
                        {isRouteFromFetching ? (
                          <Skeleton height={23} width={50} />
                        ) : (
                          <Text emphasized headline primary textAlign="right">
                            {(Number(availableForRepayment) / 1e6).toLocaleString(language, {
                              minimumFractionDigits: 0,
                              maximumFractionDigits: 2,
                            })}
                          </Text>
                        )}
                      </XStack>
                    </YStack>
                  </XStack>

                  {shortfall && (
                    <Text caption2 color="uiErrorSecondary" textAlign="center">
                      {shortfall}
                    </Text>
                  )}
                </YStack>
                <Working>
                  <Button
                    primary
                    loading={loading && positionAssets > 0n}
                    disabled={disabled}
                    onPress={selectedAsset.external ? () => repayWithExternalAsset() : () => repay(pressed)}
                  >
                    <Button.Text>{handleButtonText()}</Button.Text>
                    <Button.Icon>
                      <Coins />
                    </Button.Icon>
                  </Button>
                </Working>
              </YStack>
            </View>
            <AssetSelectionSheet
              chainId={chainId}
              onAssetSelected={handleAssetSelect}
              open={assetSelectionOpen}
              onClose={() => {
                setAssetSelectionOpen(false);
              }}
            />
          </View>
        </SafeView>
      </Stage>
    );
  if (!displayValues.repayAssets) return null;
  return (
    <Stage outcome={outcome}>
      {isPending ? (
        <Pending
          chainId={chainId}
          maturity={maturity}
          timestamp={timestamp}
          amount={displayValues.amount}
          repayAssets={displayValues.repayAssets}
          currency={displayValues.currency}
          selectedAsset={displayValues.asset}
          onClose={close}
        />
      ) : isSuccess ? (
        <Success
          queued={mode !== "external" && !!proposalManager}
          chainId={chainId}
          fee={
            fee === null
              ? undefined
              : fee === undefined
                ? "—"
                : fee.price
                  ? `$${(fee.amount * Number(fee.price)).toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                  : `${fee.amount.toLocaleString(language, { maximumSignificantDigits: 4 })} ${fee.symbol}`
          }
          maturity={maturity}
          timestamp={timestamp}
          amount={displayValues.amount}
          repayAssets={displayValues.repayAssets}
          currency={displayValues.currency}
          selectedAsset={displayValues.asset}
          onClose={() => {
            router.dismissTo("/activity");
          }}
        />
      ) : (
        <Failure
          chainId={chainId}
          maturity={maturity}
          timestamp={timestamp}
          amount={displayValues.amount}
          repayAssets={displayValues.repayAssets}
          currency={displayValues.currency}
          selectedAsset={displayValues.asset}
          onClose={close}
        />
      )}
    </Stage>
  );
}

const SLIPPAGE_DIVISOR = 1000n; // 10 bps
const pad = (value: bigint, divisor = 1_000_000n) => value + (value / divisor || 1n);
