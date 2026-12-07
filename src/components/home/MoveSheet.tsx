import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { useRouter } from "expo-router";

import { XStack, YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";
import { encodeFunctionData, formatUnits } from "viem";
import { useSendCalls } from "wagmi";

import chain, { alchemyChains } from "@exactly/common/generated/chain";
import ProposalType from "@exactly/common/ProposalType";

import { ArrowRight } from "../../generated/icons/ArrowRight";
import { X } from "../../generated/icons/X";
import { estimateCalls } from "../../utils/accountClient";
import errorToast from "../../utils/errorToast";
import estimateDuration from "../../utils/estimate";
import { classify, getRouteFrom, lifiChainsOptions, lifiTokensOptions, quoteValidity } from "../../utils/lifi";
import networkOptions from "../../utils/networkOptions";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import useAccount from "../../utils/useAccount";
import { useNetworkMarkets } from "../../utils/useDeposits";
import useMove, { moveKey, type Move } from "../../utils/useMove";
import useSimulateProposal from "../../utils/useSimulateProposal";
import useSingleMutation from "../../utils/useSingleMutation";
import exaConfig from "../../utils/wagmi/exa";
import Conversion from "../shared/Conversion";
import IconButton from "../shared/IconButton";
import ModalSheet from "../shared/ModalSheet";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";
import { defaultSwap, type Swap } from "../swaps/Swaps";

export default function MoveSheet({ open, onClose }: { onClose: () => void; open: boolean }) {
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const router = useRouter();
  const { address: account } = useAccount();
  const { source, status } = useMove();
  const { markets } = useNetworkMarkets();
  const target = markets.get(chain.id)?.find(({ symbol }) => symbol === source?.token);
  const neutral = source && markets.get(source.chainId)?.find(({ asset }) => asset !== source.asset)?.asset;
  const enabled = open && !!account && !!source && !!target;
  const [denied, setDenied] = useState<string[]>([]);
  useEffect(() => {
    if (open && status === "refunded") queryClient.setQueryData(moveKey(account), null);
  }, [account, open, status]);
  function close() {
    setDenied([]);
    onClose();
  }
  const sourceChain = source?.chainId;
  const sourceAsset = source?.asset;
  const fromAmount = source?.amount;
  const targetAsset = target?.asset;
  const {
    data: route,
    error: routeError,
    dataUpdatedAt,
  } = useQuery({
    queryKey: ["lifi", "route", "move", account, sourceChain, sourceAsset, fromAmount, targetAsset, denied],
    queryFn: () => {
      if (!account || sourceChain === undefined || !sourceAsset || fromAmount === undefined || !targetAsset) {
        throw new Error("implementation error");
      }
      return getRouteFrom({
        fromChainId: sourceChain,
        toChainId: chain.id,
        fromTokenAddress: sourceAsset,
        toTokenAddress: targetAsset,
        fromAmount,
        fromAddress: account,
        toAddress: account,
        nativeless: true, // cspell:ignore nativeless
        denyBridges: denied,
      });
    },
    enabled,
    refetchInterval: ({ state }) => (state.error && classify(state.error) !== "quote" ? false : 20_000),
    retry: false,
    staleTime: 10_000,
    meta: { dropError: () => true },
  });
  const spend = source && { amount: 0n, token: source.market };
  const {
    request,
    error: proposalError,
    delay,
    queued,
  } = useSimulateProposal({
    account,
    chainId: source?.chainId ?? chain.id,
    amount: source?.amount,
    market: source?.market,
    proposalType: ProposalType.Swap,
    assetOut: neutral,
    minAmountOut: 0n,
    route: route?.data,
    fresh: () => Date.now() < dataUpdatedAt + quoteValidity,
    poll: true,
    enabled: enabled && !!route && !!neutral,
  });

  const tool = route?.tool;
  if (proposalError && !queued && tool && !denied.includes(tool) && denied.length < 3) setDenied([...denied, tool]);
  const exhausted = !!proposalError && !!route && (!tool || denied.length >= 3 || denied.includes(tool));
  const calls = request && [
    {
      to: request.address,
      data: encodeFunctionData({ abi: request.abi, functionName: request.functionName, args: request.args }),
    },
  ];
  const { data: estimate, error: estimateError } = useQuery({
    queryKey: ["estimateCalls", source, calls, spend],
    queryFn: () => {
      if (!source || !calls) throw new Error("implementation error");
      return estimateCalls(exaConfig, source.chainId, calls, spend);
    },
    enabled: enabled && !!calls,
    retry: false,
    meta: { dropError: () => true },
  });
  const { data: chains } = useQuery({ ...lifiChainsOptions, enabled });
  const nativeToken = chains?.find(({ id }) => id === source?.chainId)?.nativeToken;
  const { mutateAsync: submit } = useSendCalls();
  const duration = route && delay !== undefined ? route.estimate.executionDuration + Number(delay) : undefined;
  const { mutate: move, isPending } = useSingleMutation({
    async mutationFn() {
      if (!account || !source || !target || !route || !calls || duration === undefined) {
        throw new Error("implementation error");
      }
      if (Date.now() >= dataUpdatedAt + quoteValidity) throw new Error("quote expired");
      const { id } = await submit({ chainId: source.chainId, calls, capabilities: { spend } });
      queryClient.setQueryData<Move>(moveKey(account), {
        at: Date.now(),
        bundle: id,
        chainId: source.chainId,
        decimals: target.decimals,
        duration,
        received: route.toAmount,
        symbol: source.symbol,
        tool: route.tool,
      });
    },
    onSuccess() {
      for (const id of [source?.chainId, chain.id]) {
        if (id !== undefined)
          queryClient.invalidateQueries({ queryKey: networkOptions(account, id).queryKey }).catch(reportError);
      }
      close();
    },
    onError(error) {
      if (reportError(error).authKnown) return;
      errorToast(error, t("Your funds did not move. Try again."));
    },
  });
  if (!source || !target) return null;
  const network = alchemyChains.get(source.chainId)?.name ?? "";
  const format = (amount: bigint, decimals: number) =>
    Number(formatUnits(amount, decimals)).toLocaleString(language, { maximumFractionDigits: 2 });
  const amount = `${format(source.amount, source.decimals)} ${source.symbol}`;
  const failure = routeError
    ? classify(routeError) === "quote"
      ? undefined
      : t("We can’t move this amount right now. Try again later.")
    : queued
      ? t("You have a pending request. Wait for it to be processed before you move your funds.")
      : exhausted || !!estimateError || !!estimate?.shortfall
        ? t("We can’t move your funds right now. Try again later.")
        : undefined;
  const fee =
    estimate === undefined
      ? undefined
      : estimate.owner
        ? t("Paid by your wallet")
        : estimate.sponsored
          ? t("Free")
          : nativeToken
            ? `$${(Number(formatUnits(estimate.cost, nativeToken.decimals)) * Number(nativeToken.priceUSD)).toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
            : undefined;
  const ready = !!calls && fee !== undefined && duration !== undefined && !failure;
  return (
    <ModalSheet open={open} onClose={close} disableDrag>
      <SafeView paddingTop="s0" borderTopLeftRadius="r4" borderTopRightRadius="r4" backgroundColor="backgroundSoft">
        <View borderRadius="r5" borderWidth={4} borderColor="backgroundSoft" overflow="hidden">
          <Conversion
            symbol={source.symbol}
            chainId={source.chainId}
            target={source.symbol}
            borderRadius="r5"
            paddingVertical="s7"
          />
          <View position="absolute" top="s3" right="s3">
            <IconButton icon={X} aria-label={t("Close")} onPress={close} />
          </View>
        </View>
        <YStack gap="s5" padding="s5">
          <YStack gap="s4" alignItems="center">
            <XStack
              backgroundColor="interactiveBaseSuccessDefault"
              minHeight="s4_5"
              borderRadius="r2"
              alignItems="center"
              paddingHorizontal="s2"
            >
              <Text color="interactiveOnBaseSuccessDefault" caption2 emphasized textTransform="uppercase">
                {t("{{symbol}} on {{network}}", { symbol: source.symbol, network })}
              </Text>
            </XStack>
            <Text emphasized title color="interactiveTextBrandDefault" textAlign="center">
              {t("Use your {{symbol}} on {{network}} with your Exa Card", { symbol: source.symbol, network })}
            </Text>
            <Text footnote secondary textAlign="center">
              {t(
                "Your Exa Card spends funds on {{chain}}. We move them there and set up your account on {{chain}} automatically.",
                { chain: chain.name },
              )}
            </Text>
          </YStack>
          <YStack
            borderWidth={1}
            borderColor="borderNeutralSoft"
            borderRadius="r3"
            paddingHorizontal="s4"
            paddingVertical="s2"
          >
            <Detail label={t("You move")} value={`${amount} · ${network}`} />
            <Detail
              label={t("You receive")}
              value={route ? `~${format(route.toAmount, target.decimals)} ${source.symbol} · ${chain.name}` : undefined}
            />
            <Detail
              label={t("Arrives in")}
              value={
                duration === undefined
                  ? undefined
                  : t("About {{count}} min", { count: estimateDuration(duration).minutes })
              }
            />
            <Detail label={t("Network fee")} value={fee} />
          </YStack>
          {failure && (
            <Text footnote color="uiErrorSecondary" textAlign="center">
              {failure}
            </Text>
          )}
          <Button
            primary
            loading={isPending || (!ready && !failure)}
            disabled={!ready || isPending}
            onPress={() => {
              move();
            }}
          >
            <Button.Text>{t("Move {{amount}}", { amount })}</Button.Text>
            <Button.Icon>
              <ArrowRight />
            </Button.Icon>
          </Button>
          <Text
            cursor="pointer"
            emphasized
            footnote
            color="interactiveBaseBrandDefault"
            textAlign="center"
            onPress={() => {
              const from = queryClient
                .getQueryData(lifiTokensOptions.queryKey)
                ?.find(
                  (token) =>
                    (token.chainId as number) === source.chainId &&
                    token.address.toLowerCase() === source.asset.toLowerCase(),
                );
              queryClient.setQueryData<Swap>(["swap"], {
                ...defaultSwap,
                fromToken: from && { external: false, token: from },
              });
              close();
              router.push("/swaps");
            }}
          >
            {t("Change amount")}
          </Text>
        </YStack>
      </SafeView>
    </ModalSheet>
  );
}

function Detail({ label, value }: { label: string; value?: string }) {
  return (
    <XStack justifyContent="space-between" alignItems="center" paddingVertical="s2" gap="s3">
      <Text footnote secondary>
        {label}
      </Text>
      <Text footnote emphasized textAlign="right" flexShrink={1}>
        {value ?? "…"}
      </Text>
    </XStack>
  );
}
