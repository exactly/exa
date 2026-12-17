import React, { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { KeyboardAvoidingView, Platform } from "react-native";

import { selectionAsync } from "expo-haptics";
import { Redirect, useLocalSearchParams, useRouter } from "expo-router";

import { ScrollView, XStack, YStack, type TamaguiElement } from "tamagui";

import { focusManager, useQueries, useQuery } from "@tanstack/react-query";
import { safeParse } from "valibot";
import { formatUnits, zeroAddress } from "viem";

import dollars from "@exactly/common/dollars";
import chain, { alchemyChains } from "@exactly/common/generated/chain";
import { Address } from "@exactly/common/validation";
import { WAD, withdrawLimit } from "@exactly/lib";

import PaySheet from "./PaySheet";
import SwapSheet from "./SwapSheet";
import { ArrowDownUp } from "../../generated/icons/ArrowDownUp";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { ArrowUp } from "../../generated/icons/ArrowUp";
import { ChevronRight } from "../../generated/icons/ChevronRight";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import { CircleX } from "../../generated/icons/CircleX";
import { TriangleAlert } from "../../generated/icons/TriangleAlert";
import deployedOptions from "../../utils/deployedOptions";
import floorCents from "../../utils/floorCents";
import { presentArticle } from "../../utils/intercom";
import {
  isSendable,
  lifiChainsOptions,
  lifiTokensOptions,
  priceAge,
  reachOptions,
  statsOptions,
} from "../../utils/lifi";
import networkOptions, { marketWETH } from "../../utils/networkOptions";
import parseAmount from "../../utils/parseAmount";
import reportError from "../../utils/reportError";
import useAccount from "../../utils/useAccount";
import useAllowlists from "../../utils/useAllowlists";
import { useWithdrawableDeposits } from "../../utils/useDeposits";
import useDraft from "../../utils/useDraft";
import useIsBusiness from "../../utils/useIsBusiness";
import usePortfolio, { type PortfolioAsset } from "../../utils/usePortfolio";
import AmountInput from "../shared/AmountInput";
import AssetLogo from "../shared/AssetLogo";
import IconButton from "../shared/IconButton";
import SafeView from "../shared/SafeView";
import Skeleton from "../shared/Skeleton";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

export default function Amount() {
  const business = useIsBusiness();
  const router = useRouter();
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const {
    asset: assetParameter,
    fromChain,
    toChain,
    toToken,
    receiver,
    ens,
    chainType,
    network,
    mode: display,
  } = useLocalSearchParams();
  const payParse = safeParse(Address, assetParameter);
  const payOverride = payParse.success ? payParse.output : undefined;
  const payChainParameter = typeof fromChain === "string" ? Number(fromChain) : chain.id;
  const destinationChain = typeof toChain === "string" ? Number(toChain) : chain.id;

  const inputRef = useRef<null | TamaguiElement>(null);
  const restored = useDraft("send-funds/amount", (): Entry => entry);
  const [entry, setEntry] = useState(restored ?? empty);
  const mode = display === "usd" ? "usd" : "token";
  const [room, setRoom] = useState(0);
  const [digits, setDigits] = useState(0);
  const [unit, setUnit] = useState(0);
  const [payOpen, setPayOpen] = useState(false);
  const [swapOpen, setSwapOpen] = useState(false);
  const [priceErrors] = useState<PriceErrors>(() => new WeakMap());

  const { address } = useAccount();
  const deposits = useWithdrawableDeposits();
  const { allAssets } = usePortfolio({ deposits });
  const { data: chains } = useQuery(lifiChainsOptions);
  const { data: reach } = useQuery(reachOptions);
  const allowlists = useAllowlists();
  const {
    data: tokens,
    isPending: isTokensPending,
    isFetching: isTokensFetching,
    isError: isTokensError,
    refetch: refetchTokens,
  } = useQuery(lifiTokensOptions);
  const { data: swapSheetHidden } = useQuery<boolean>({ queryKey: ["settings", "swap-sheet"] });
  const { data: banner = 0 } = useQuery<number>({ queryKey: ["banner"] });
  const { data: advanced } = useQuery<boolean>({ queryKey: ["settings", "advanced-mode"] });

  const destinationToken = useMemo(
    () =>
      typeof toToken === "string"
        ? tokens?.find(
            (token) =>
              token.chainId === (destinationChain as typeof token.chainId) &&
              token.address.toLowerCase() === toToken.toLowerCase(),
          )
        : undefined,
    [tokens, toToken, destinationChain],
  );

  const payChains = useMemo(
    () =>
      [
        ...new Set(
          allAssets.flatMap((item) =>
            item.chainId !== chain.id && alchemyChains.get(item.chainId)?.smartAccount ? [item.chainId] : [],
          ),
        ),
      ].sort((a, b) => a - b),
    [allAssets],
  );
  const deployedChains = useQueries({
    queries: payChains.map((id) => deployedOptions(address, id)),
    combine: (results) => payChains.filter((_, index) => results[index]?.data === true),
  });
  const candidates = useMemo(
    () =>
      allAssets.filter((item) => {
        const from = item.chainId;
        return (
          (item.type === "external" || item.usdValue > 0 || item.market === payOverride) &&
          (from === chain.id || deployedChains.includes(from)) &&
          (!!advanced ||
            item.type !== "external" ||
            from !== chain.id ||
            isSendable(allowlists[chain.id], item.address)) &&
          (from === destinationChain || !reach || !!reach[from]?.includes(destinationChain))
        );
      }),
    [advanced, allAssets, allowlists, deployedChains, destinationChain, payOverride, reach],
  );

  const pay = useMemo(() => {
    const picked = payOverride ? { asset: payOverride, chain: payChainParameter } : entry.pick;
    if (picked) {
      return candidates.find(
        (item) =>
          (item.type === "external" ? item.address : item.market) === picked.asset && item.chainId === picked.chain,
      );
    }
    if (!destinationToken) return;
    const held = candidates.filter((item) => item.usdValue > 0);
    return (
      held.find(
        (item) =>
          item.chainId === destinationChain &&
          deliveredToken(item).toLowerCase() === destinationToken.address.toLowerCase(),
      ) ??
      held.find((item) => item.symbol.replace(/^WETH$/, "ETH") === destinationToken.symbol.replace(/^WETH$/, "ETH")) ??
      held[0]
    );
  }, [candidates, destinationChain, destinationToken, entry.pick, payOverride, payChainParameter]);

  const payChain = pay?.chainId ?? chain.id;
  const { data: payMarkets } = useQuery({ ...networkOptions(address, payChain), select: ({ markets }) => markets });
  const paySymbol = pay?.symbol;
  const payDecimals = pay?.decimals ?? 18;
  const payDelivered = pay && deliveredToken(pay);
  const direct =
    !!payDelivered &&
    destinationChain === payChain &&
    typeof toToken === "string" &&
    toToken.toLowerCase() === payDelivered.toLowerCase();
  const destinationStats = useQuery({
    ...statsOptions(destinationChain, typeof toToken === "string" ? toToken : zeroAddress),
    enabled: !!destinationToken && !direct,
    refetchInterval: (query) => refetchPrice(query, priceErrors),
    refetchIntervalInBackground: true,
    retry: retryPrice,
  });
  const payStats = useQuery({
    ...statsOptions(payChain, pay?.type === "external" ? pay.address : zeroAddress),
    enabled: pay?.type === "external" && (typeof toToken !== "string" || !!destinationToken),
    refetchInterval: (query) => refetchPrice(query, priceErrors),
    refetchIntervalInBackground: true,
    retry: retryPrice,
  });
  const par =
    !!pay &&
    (pay.type === "external" ? pay.displayPrice !== undefined : dollars.has(pay.symbol)) &&
    (direct || !destinationToken || destinationToken.displayPrice !== undefined);
  const payPrice = pay
    ? par
      ? WAD
      : pay.type === "external"
        ? parseAmount(payStats.data?.priceUSD ?? pay.priceUSD, 18)
        : pay.usdPrice
    : 0n;
  const payLogoURI = pay?.type === "external" ? pay.logoURI : undefined;
  const available = pay
    ? pay.type === "external"
      ? (pay.amount ?? 0n)
      : payMarkets
        ? withdrawLimit(payMarkets, pay.market)
        : 0n
    : 0n;
  const payUSD = (available * payPrice) / 10n ** BigInt(payDecimals);
  const payMarket = pay?.type === "protocol" ? payMarkets?.find(({ market }) => market === pay.market) : undefined;

  const destination = destinationToken
    ? {
        address: destinationToken.address,
        decimals: destinationToken.decimals,
        logoURI: destinationToken.logoURI,
        price:
          direct && payPrice > 0n
            ? payPrice
            : par
              ? WAD
              : parseAmount(destinationStats.data?.priceUSD ?? destinationToken.priceUSD, 18),
        symbol: destinationToken.symbol,
      }
    : payDelivered && paySymbol && (typeof toToken !== "string" || direct)
      ? {
          address: payDelivered,
          decimals: payDecimals,
          logoURI: payLogoURI,
          price: payPrice,
          symbol: paySymbol,
        }
      : undefined;

  const routed =
    !!destination &&
    !!payDelivered &&
    (destinationChain !== payChain || destination.address.toLowerCase() !== payDelivered.toLowerCase());

  const max = entry.mode === "max";
  const destinationDecimals = destination?.decimals ?? 18;
  const destinationUnit = 10n ** BigInt(destinationDecimals);
  const amount = max ? available : parseAmount(entry.text, entry.mode === "usd" ? 18 : destinationDecimals);
  const token = max ? !routed : entry.mode === "token";
  const usdAmount = max && routed ? payUSD : token ? (amount * (destination?.price ?? 0n)) / destinationUnit : amount;
  const destinationAmount =
    !destination || (!token && destination.price <= 0n)
      ? 0n
      : token
        ? amount
        : (usdAmount * destinationUnit + destination.price - 1n) / destination.price;
  const converted =
    mode === "usd"
      ? formatAmount(usdAmount, 18, 2)
      : formatAmount(destinationAmount, destinationDecimals, Math.min(8, destinationDecimals));
  const maxUSD = routed ? payUSD : (available * (destination?.price ?? 0n)) / destinationUnit;
  const maxText =
    mode === "usd"
      ? formatAmount(maxUSD, 18, 2)
      : formatAmount(
          routed
            ? destination.price > 0n
              ? (maxUSD * destinationUnit + destination.price - 1n) / destination.price
              : 0n
            : available,
          destinationDecimals,
          Math.min(8, destinationDecimals),
        );
  const value = !max && (mode === entry.mode || entry.text === "") ? entry.text : converted;
  const fromAmount = max
    ? available
    : routed
      ? payPrice > 0n
        ? (usdAmount * 10n ** BigInt(payDecimals)) / payPrice
        : 0n
      : destinationAmount;
  const exceeds = !!pay && fromAmount > available;
  const sentUSD = destination ? floorCents((destinationAmount * destination.price) / destinationUnit) : 0n;
  const coarse = entry.mode === "usd" && !routed && amount > 0n && sentUSD > amount;
  const unavailable = typeof toToken === "string" && !isTokensPending && !destination;
  const expired = [
    ...(routed && entry.mode === "token" ? [destinationStats] : []),
    ...(!max && pay?.type === "external" && (routed || entry.mode === "usd") ? [payStats] : []),
  ].filter(({ data, isEnabled, isStale }) => isEnabled && (!data || isStale));
  const priceFailed = expired.some(({ isFetchedAfterMount, isSuccess }) => isFetchedAfterMount && !isSuccess);
  const unpriced =
    !priceFailed && !!destination && destination.price <= 0n && (mode === "usd" || entry.mode === "usd" || routed);
  const unpricedPay = !priceFailed && !unpriced && routed && !!paySymbol && payPrice <= 0n;
  const blocked = unavailable || priceFailed;
  const failed = isTokensError || priceFailed;
  const waiting = (typeof toToken === "string" && isTokensPending) || expired.length > 0;

  if (!payOverride && typeof toToken !== "string") return <Redirect href="/send-funds/asset" />;

  const networkName =
    chains?.find((item) => item.id === destinationChain)?.name ??
    alchemyChains.get(destinationChain)?.name ??
    chain.name;
  const color = exceeds ? "uiErrorSecondary" : amount > 0n ? "uiNeutralPrimary" : "uiNeutralPlaceholder";
  const size = room && digits ? Math.min(56, Math.max(20, Math.floor((probe * room * 0.9) / (digits + unit)))) : 56;

  const pick =
    entry.pick ??
    (pay && !payOverride
      ? { asset: pay.type === "external" ? pay.address : pay.market, chain: pay.chainId }
      : undefined);

  function change(text: string) {
    if (text.replace(".", "").length > 30) return;
    setEntry(
      maxText !== "0" && text === maxText
        ? { mode: "max", pick, text: "", typed: true }
        : { mode, pick: text ? pick : undefined, text },
    );
  }

  function proceed() {
    if (!pay || !destination || expired.length > 0) return;
    router.push({
      pathname: "/send-funds/confirm",
      params: {
        receiver,
        ens,
        chainType,
        network,
        asset: pay.type === "external" ? pay.address : pay.market,
        fromChain: String(payChain),
        toChain: String(destinationChain),
        toToken: destination.address,
        toSymbol: destination.symbol,
        amount: String(destinationAmount),
        entry: max ? "max" : token ? `token:${String(amount)}:${destinationDecimals}` : `usd:${String(amount)}`,
        fromAmount: String(fromAmount),
        display: mode,
        ...(max && !routed && payMarket && available >= payMarket.floatingDepositAssets && { max: "true" }),
      },
    });
  }

  return (
    <SafeView fullScreen>
      <KeyboardAvoidingView
        behavior="padding"
        keyboardVerticalOffset={Platform.OS === "ios" ? banner : 0}
        style={{ flex: 1 }}
      >
        <View gap="s4_5" fullScreen padded>
          <XStack gap="s3_5" justifyContent="space-between" alignItems="center">
            <IconButton
              icon={ArrowLeft}
              aria-label={t("Back")}
              onBack={() => {
                if (router.canGoBack()) router.back();
                else router.replace({ pathname: "/send-funds/asset", params: { receiver, ens, chainType, network } });
              }}
            />
            {destination || unavailable ? (
              <Text
                emphasized
                subHeadline
                primary
                numberOfLines={1}
                onPress={() => {
                  inputRef.current?.blur();
                }}
              >
                {destination
                  ? t("Send {{symbol}} on {{network}}", { symbol: destination.symbol, network: networkName })
                  : t("Send on {{network}}", { network: networkName })}
              </Text>
            ) : (
              <Skeleton width={200} height={21} />
            )}
            <IconButton
              icon={CircleHelp}
              aria-label={t("Help")}
              onPress={() => {
                presentArticle(business ? "18925786" : advanced ? "17069822" : "9056481").catch(reportError);
              }}
            />
          </XStack>
          <ScrollView
            flex={1}
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{ flexGrow: 1 }}
            onLayout={({ nativeEvent }) => {
              setRoom(nativeEvent.layout.width);
            }}
          >
            <YStack flex={1} gap="s6" alignItems="center" justifyContent="center">
              <Text
                aria-hidden
                position="absolute"
                opacity={0}
                fontSize={probe}
                numberOfLines={1}
                onLayout={({ nativeEvent }) => {
                  setDigits(nativeEvent.layout.width);
                }}
              >
                {value || "0"}
              </Text>
              <Text
                aria-hidden
                position="absolute"
                opacity={0}
                fontSize={probe}
                numberOfLines={1}
                onLayout={({ nativeEvent }) => {
                  setUnit(nativeEvent.layout.width);
                }}
              >
                {mode === "usd" ? "$" : (destination?.symbol ?? "")}
              </Text>
              <XStack
                gap="s2"
                alignItems="center"
                justifyContent="center"
                maxWidth="100%"
                hitSlop={12}
                onPress={() => {
                  inputRef.current?.focus();
                }}
              >
                {mode === "usd" && (
                  <Text fontSize={size} lineHeight="64px" color={color}>
                    $
                  </Text>
                )}
                <AmountInput
                  ref={inputRef}
                  aria-label={t("Amount")}
                  value={value}
                  decimals={mode === "usd" ? 2 : destinationDecimals}
                  selection={max && !entry.typed ? { start: 0, end: value.length } : undefined}
                  onChangeText={change}
                  placeholder="0"
                  fontSize={size}
                  width={(digits * size) / probe}
                  height="s9"
                  padding="s0"
                  borderWidth={0}
                  backgroundColor="transparent"
                  textAlign="center"
                  maxWidth="100%"
                  color={color}
                  placeholderTextColor="uiNeutralPlaceholder"
                />
                {mode === "token" && !!destination && (
                  <Text fontSize={size} lineHeight="64px" color={color}>
                    {destination.symbol}
                  </Text>
                )}
              </XStack>
              <XStack
                gap="s3"
                alignItems="center"
                cursor="pointer"
                hitSlop={12}
                role="button"
                aria-label={t("Switch amount currency")}
                opacity="press:0.7"
                onPress={() => {
                  selectionAsync().catch(reportError);
                  router.setParams({ mode: mode === "token" ? "usd" : undefined });
                }}
              >
                <ArrowDownUp size={20} color="interactiveBaseBrandDefault" />
                <Text title3 color="uiNeutralPlaceholder">
                  {mode === "usd"
                    ? `${Number(formatUnits(destinationAmount, destinationDecimals)).toLocaleString(language, { maximumFractionDigits: 8 })} ${destination?.symbol ?? ""}`
                    : `$${Number(formatUnits(floorCents(usdAmount), 18)).toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
                </Text>
              </XStack>
            </YStack>
            <YStack gap="s3" marginTop="s4_5">
              {(!!advanced || !!pay) && (
                <>
                  <Text emphasized subHeadline primary paddingHorizontal="s4">
                    {t("Pay with")}
                  </Text>
                  <XStack alignItems="center" borderWidth={1} borderColor="borderNeutralStrong" borderRadius="r3">
                    <XStack
                      flex={1}
                      gap="s3"
                      padding="s4"
                      alignItems="center"
                      cursor={advanced ? "pointer" : undefined}
                      role={advanced ? "button" : undefined}
                      aria-label={advanced ? t("Select an asset") : undefined}
                      opacity={advanced ? "press:0.7" : undefined}
                      onPress={
                        advanced
                          ? () => {
                              setPayOpen(true);
                            }
                          : undefined
                      }
                    >
                      {paySymbol ? (
                        <>
                          <AssetLogo
                            uri={payLogoURI}
                            symbol={paySymbol}
                            width={32}
                            height={32}
                            chainId={payChain}
                            network
                          />
                          <YStack gap="s2" flex={1}>
                            <Text callout primary>
                              {paySymbol}
                            </Text>
                            <Text footnote secondary>
                              {`$${Number(formatUnits(floorCents(payUSD), 18)).toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} `}
                              <Text footnote color="uiNeutralPlaceholder">
                                {`(${Number(formatUnits(available, payDecimals)).toLocaleString(language, { maximumFractionDigits: 8 })})`}
                              </Text>
                            </Text>
                          </YStack>
                        </>
                      ) : (
                        <>
                          <View width="s6" height="s6" borderRadius="r_0" backgroundColor="interactiveDisabled" />
                          <Text flex={1} callout primary>
                            {t("Select an asset")}
                          </Text>
                        </>
                      )}
                    </XStack>
                    {!!pay && (
                      <View
                        alignSelf="stretch"
                        justifyContent="center"
                        paddingRight={advanced ? "s2" : "s4"}
                        cursor="pointer"
                        role="button"
                        accessible
                        opacity="press:0.85"
                        {...(Platform.OS === "web" && {
                          onMouseDown: (event: { preventDefault: () => void }) => {
                            event.preventDefault();
                          },
                        })}
                        onPress={() => {
                          selectionAsync().catch(reportError);
                          setEntry({ mode: "max", pick, text: "" });
                        }}
                      >
                        <View
                          paddingVertical="s2"
                          paddingHorizontal="s3"
                          borderRadius="r2"
                          backgroundColor={max ? "interactiveBaseBrandDefault" : "interactiveBaseBrandSoftDefault"}
                        >
                          <Text
                            emphasized
                            footnote
                            color={max ? "interactiveOnBaseBrandDefault" : "interactiveOnBaseBrandSoft"}
                          >
                            {t("MAX")}
                          </Text>
                        </View>
                      </View>
                    )}
                    {advanced && (
                      <View
                        aria-hidden
                        alignSelf="stretch"
                        justifyContent="center"
                        paddingRight="s4"
                        cursor="pointer"
                        opacity="press:0.7"
                        onPress={() => {
                          setPayOpen(true);
                        }}
                      >
                        <ChevronRight size={20} color="interactiveBaseBrandDefault" />
                      </View>
                    )}
                  </XStack>
                </>
              )}
              {exceeds && (
                <XStack
                  gap="s4"
                  alignItems="center"
                  backgroundColor="interactiveBaseErrorSoftDefault"
                  borderRadius="r3"
                  paddingHorizontal="s4"
                  paddingVertical="s3_5"
                >
                  <CircleX size={16} color="uiErrorSecondary" />
                  <Text caption2 color="uiErrorSecondary" flex={1}>
                    {t("Insufficient balance. Try a different amount.")}
                  </Text>
                </XStack>
              )}
              {coarse && !exceeds && (
                <XStack
                  gap="s4"
                  alignItems="center"
                  backgroundColor="interactiveBaseWarningSoftDefault"
                  borderRadius="r3"
                  paddingHorizontal="s4"
                  paddingVertical="s3_5"
                >
                  <TriangleAlert size={16} color="uiWarningSecondary" />
                  <Text caption2 color="uiWarningSecondary" flex={1}>
                    {t("{{symbol}} can’t represent this amount. ${{amount}} will be sent.", {
                      symbol: destination?.symbol,
                      amount: Number(formatUnits(sentUSD, 18)).toLocaleString(language, {
                        minimumFractionDigits: 2,
                        maximumFractionDigits: 2,
                      }),
                    })}
                  </Text>
                </XStack>
              )}
              {unpriced && (
                <XStack
                  gap="s4"
                  alignItems="center"
                  backgroundColor="interactiveBaseErrorSoftDefault"
                  borderRadius="r3"
                  paddingHorizontal="s4"
                  paddingVertical="s3_5"
                >
                  <CircleX size={16} color="uiErrorSecondary" />
                  <Text caption2 color="uiErrorSecondary" flex={1}>
                    {t("Price unavailable for {{symbol}}. Choose another asset to send.", {
                      symbol: destination.symbol,
                    })}
                  </Text>
                </XStack>
              )}
              {unpricedPay && (
                <XStack
                  gap="s4"
                  alignItems="center"
                  backgroundColor="interactiveBaseErrorSoftDefault"
                  borderRadius="r3"
                  paddingHorizontal="s4"
                  paddingVertical="s3_5"
                >
                  <CircleX size={16} color="uiErrorSecondary" />
                  <Text caption2 color="uiErrorSecondary" flex={1}>
                    {t("Price unavailable for {{symbol}}. Choose another asset to pay with.", { symbol: paySymbol })}
                  </Text>
                </XStack>
              )}
              {blocked && (
                <XStack
                  gap="s4"
                  alignItems="center"
                  backgroundColor="interactiveBaseErrorSoftDefault"
                  borderRadius="r3"
                  paddingHorizontal="s4"
                  paddingVertical="s3_5"
                >
                  <CircleX size={16} color="uiErrorSecondary" />
                  <Text caption2 color="uiErrorSecondary" flex={1}>
                    {failed
                      ? t("Couldn't load asset details. Please try again.")
                      : t("This asset is no longer available on {{network}}. Choose another asset to send.", {
                          network: networkName,
                        })}
                  </Text>
                </XStack>
              )}
            </YStack>
          </ScrollView>
          {blocked && (
            <Button
              primary
              loading={priceFailed ? expired.some(({ isFetching }) => isFetching) : isTokensError && isTokensFetching}
              onPress={() => {
                if (priceFailed) for (const { refetch } of expired) refetch().catch(reportError);
                else if (isTokensError) refetchTokens().catch(reportError);
                else router.dismissTo({ pathname: "/send-funds/asset", params: { receiver, ens, chainType, network } });
              }}
            >
              <Button.Text>{failed ? t("Try again") : t("Change send asset")}</Button.Text>
              <Button.Icon>
                <ArrowRight size={20} />
              </Button.Icon>
            </Button>
          )}
          {!exceeds && !unpriced && !unpricedPay && !blocked && (
            <Button
              primary
              loading={waiting}
              disabled={destinationAmount <= 0n || fromAmount <= 0n || !pay || !destination || waiting}
              onPress={() => {
                if (routed && !swapSheetHidden) {
                  setSwapOpen(true);
                  return;
                }
                proceed();
              }}
            >
              <Button.Text>
                {destinationAmount <= 0n ? t("Enter amount") : pay ? t("Review") : t("Select an asset")}
              </Button.Text>
              <Button.Icon>
                {destinationAmount > 0n && pay ? <ArrowRight size={20} /> : <ArrowUp size={20} />}
              </Button.Icon>
            </Button>
          )}
        </View>
      </KeyboardAvoidingView>
      <PaySheet
        open={payOpen}
        assets={candidates}
        onClose={() => {
          setPayOpen(false);
        }}
        onSelect={(selected, chainId) => {
          router.setParams({
            asset: selected,
            fromChain: String(chainId),
            toChain: String(destinationChain),
            ...(destination && { toToken: destination.address }),
          });
        }}
      />
      <SwapSheet
        open={swapOpen}
        onClose={() => {
          setSwapOpen(false);
        }}
        onContinue={() => {
          setSwapOpen(false);
          proceed();
        }}
        payChain={payChain}
        paySymbol={paySymbol}
        payUri={payLogoURI}
        toChain={destinationChain}
        toSymbol={destination?.symbol}
        toUri={destination?.logoURI}
      />
    </SafeView>
  );
}

const probe = 12;

function deliveredToken(item: PortfolioAsset) {
  if (item.type === "external") return item.address;
  return item.market === marketWETH(item.chainId) ? zeroAddress : item.asset;
}

function formatAmount(value: bigint, decimals: number, digits: number) {
  const [whole = "0", part = ""] = formatUnits(value, decimals).split(".");
  let result = `${whole}.${part.slice(0, digits)}`;
  while (result.includes(".") && (result.endsWith("0") || result.endsWith("."))) result = result.slice(0, -1);
  return result;
}

const empty: Entry = { mode: "token", text: "" };

type Entry = { mode: "max" | "token" | "usd"; pick?: { asset: string; chain: number }; text: string; typed?: boolean };

type PriceErrors = WeakMap<WeakKey, [dataUpdatedAt: number, errorUpdateCount: number]>;

function refetchPrice(query: { state: { dataUpdatedAt: number; errorUpdateCount: number } }, priceErrors: PriceErrors) {
  const { dataUpdatedAt, errorUpdateCount } = query.state;
  const left = dataUpdatedAt + priceAge - 30_000 - Date.now();
  if (left > 0) return left;
  let since = priceErrors.get(query);
  if (since?.[0] !== dataUpdatedAt) priceErrors.set(query, (since = [dataUpdatedAt, errorUpdateCount]));
  return errorUpdateCount - since[1] < 30 && 10_000;
}

function retryPrice(failureCount: number) {
  return failureCount < 1 && focusManager.isFocused();
}
