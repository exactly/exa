import React, { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, useWindowDimensions } from "react-native";
import {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";

import { XStack, type ColorTokens } from "tamagui";

import { useQuery } from "@tanstack/react-query";
import { formatUnits } from "viem";

import { alchemyChains } from "@exactly/common/generated/chain";

import AnimatedView from "./AnimatedView";
import AssetLogo from "./AssetLogo";
import ChainLogo from "./ChainLogo";
import Text from "./Text";
import View from "./View";
import { lifiChainsOptions } from "../../utils/lifi";

import type { Bridge, BridgeState, Tracked } from "../../utils/useBridges";
import type { TFunction } from "i18next";

export default function BridgeBanner({ bridge, now }: { bridge: Tracked; now: number }) {
  const { t, i18n } = useTranslation();
  const size = useLogoSize();
  const [, color] = palette(toneOf(bridge.state));
  const amount = formatAmount(bridge, i18n.language);
  return (
    <>
      <XStack alignItems="center" gap="s3" flexWrap="wrap">
        <AssetLogo
          uri={bridge.toToken.logoURI}
          symbol={bridge.toToken.symbol}
          chainId={bridge.toChain}
          width={size}
          height={size}
        />
        <Text emphasized footnote color={color} flexShrink={0}>
          {`${amount} ${bridge.toToken.symbol}`}
        </Text>
        <XStack alignItems="center" gap="s2" aria-hidden>
          <ChainLogo chainId={bridge.fromChain} size={size} />
          <Text footnote color={color}>
            →
          </Text>
          <ChainLogo chainId={bridge.toChain} size={size} />
        </XStack>
      </XStack>
      <View flex={1} />
      <Text footnote color={color} flexShrink={0} numberOfLines={1}>
        {short(bridge, now, t)}
      </Text>
    </>
  );
}

export function describe(bridge: Tracked, now: number, t: TFunction, name: (id: number) => string, language: string) {
  const values = {
    amount: formatAmount(bridge, language),
    symbol: bridge.toToken.symbol,
    from: name(bridge.fromChain),
    to: name(bridge.toChain),
  };
  switch (bridge.state) {
    case "pending":
      return t("{{amount}} {{symbol}} on its way from {{from}} to {{to}}, about {{minutes}} min", {
        ...values,
        minutes: minutesLeft(bridge, now),
      });
    case "unknown":
    case "waiting":
      return t("{{amount}} {{symbol}} on its way from {{from}} to {{to}}", values);
    case "late":
      return t("{{amount}} {{symbol}} from {{from}} is taking longer than usual", values);
    case "unconfirmed":
      return t("{{amount}} {{symbol}} from {{from}} to {{to}}, no update yet", values);
    case "refunding":
      return t("{{amount}} {{symbol}} from {{from}}, refunding your funds", values);
    case "failed":
      return t("{{amount}} {{symbol}} transfer failed on {{to}}", values);
    case "refunded":
      return t("{{amount}} {{symbol}} refunded to your account", values);
    case "partial":
      return t("{{amount}} {{symbol}} delivered on {{to}} with different tokens", values);
    case "done":
      return t("{{amount}} {{symbol}} arrived on {{to}}", values);
  }
}

export function short(bridge: Tracked, now: number, t: TFunction) {
  switch (bridge.state) {
    case "pending":
      return t("~{{minutes}} min", { minutes: minutesLeft(bridge, now) });
    case "unknown":
      return t("In transit");
    case "waiting":
      return t("Arriving");
    case "late":
      return t("Delayed");
    case "unconfirmed":
      return t("No update");
    case "refunding":
      return t("Refunding");
    case "failed":
      return t("Failed");
    case "refunded":
      return t("Refunded");
    case "partial":
      return t("Other token");
    case "done":
      return t("Arrived");
  }
}

export function toneOf(state: BridgeState): Tone {
  switch (state) {
    case "failed":
    case "refunding":
    case "refunded":
      return "error";
    case "late":
    case "unconfirmed":
      return "warning";
    case "partial":
    case "done":
      return "success";
    default:
      return "information";
  }
}

export function worst(tones: Tone[]): Tone {
  return (["error", "warning", "success"] as const).find((tone) => tones.includes(tone)) ?? "information";
}

export function palette(tone: Tone) {
  switch (tone) {
    case "error":
      return ["interactiveBaseErrorSoftDefault", "interactiveOnBaseErrorSoft"] as const;
    case "warning":
      return ["interactiveBaseWarningSoftDefault", "interactiveOnBaseWarningSoft"] as const;
    case "success":
      return ["interactiveBaseSuccessSoftDefault", "interactiveOnBaseSuccessSoft"] as const;
    case "information":
      return ["interactiveBaseInformationSoftDefault", "interactiveOnBaseInformationSoft"] as const;
  }
}

export function useChainName() {
  const { data: chains } = useQuery(lifiChainsOptions);
  return (id: number) => chains?.find((item) => item.id === id)?.name ?? alchemyChains.get(id)?.name ?? String(id);
}

export function useLogoSize() {
  const { fontScale } = useWindowDimensions();
  return Math.round(16 * Math.min(Math.max(fontScale, 1), 2));
}

export function formatAmount({ amount, toToken }: Bridge, language: string) {
  return Number(formatUnits(amount, toToken.decimals)).toLocaleString(language, { maximumFractionDigits: 4 });
}

export function minutesLeft({ timestamp, duration = 0 }: Bridge, now: number) {
  return Math.max(1, Math.ceil((timestamp + duration * 1000 - now) / 60_000));
}

export function progressOf({ state, timestamp, duration }: Tracked, now: number) {
  if (state === "unknown" || state === "refunding") return "indeterminate";
  if ((state !== "pending" && state !== "waiting" && state !== "late") || !duration) return;
  return Math.min(1, Math.max(0, (now - timestamp) / (duration * 1000)));
}

export function Progress({
  color,
  value,
  duration,
  timestamp,
}: {
  color: ColorTokens;
  duration?: number;
  timestamp?: number;
  value: "indeterminate" | number;
}) {
  const { t } = useTranslation();
  const reduced = useReducedMotion();
  const indeterminate = value === "indeterminate";
  const progress = useSharedValue(indeterminate ? 0 : value);
  const shimmer = useSharedValue(0);
  useEffect(() => {
    if (indeterminate) return;
    progress.value = value;
    if (reduced || !duration || timestamp === undefined || value >= 1) return;
    const remaining = Math.max(0, timestamp + duration * 1000 - Date.now());
    progress.value = withTiming(1, { duration: remaining, easing: Easing.linear });
  }, [duration, indeterminate, progress, reduced, timestamp, value]);
  useEffect(() => {
    if (reduced) return;
    shimmer.value = withRepeat(withTiming(1, { duration: 1500, easing: Easing.inOut(Easing.ease) }), -1);
  }, [reduced, shimmer]);
  /* istanbul ignore next */
  const fill = useAnimatedStyle(() => ({ width: `${progress.value * 100}%` }));
  /* istanbul ignore next */
  const glow = useAnimatedStyle(() => ({ transform: [{ translateX: `${shimmer.value * 433 - 100}%` }] }));
  /* istanbul ignore next */
  const segment = useAnimatedStyle(() => ({ transform: [{ translateX: `${shimmer.value * 357 - 100}%` }] }));
  return (
    <View
      height={3}
      overflow="hidden"
      role="progressbar"
      aria-label={t("Progress")}
      aria-busy={indeterminate}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={indeterminate ? undefined : Math.round(value * 100)}
    >
      <View style={StyleSheet.absoluteFill} backgroundColor={color} opacity={0.2} />
      {indeterminate ? (
        <AnimatedView
          position="absolute"
          top={0}
          bottom={0}
          left={reduced ? "35%" : 0}
          width="28%"
          borderRadius="r_0"
          backgroundColor={color}
          style={reduced ? undefined : segment}
        />
      ) : (
        <AnimatedView
          position="absolute"
          top={0}
          bottom={0}
          left={0}
          overflow="hidden"
          backgroundColor={color}
          style={fill}
        >
          {!reduced && value < 1 && (
            <AnimatedView
              position="absolute"
              top={0}
              bottom={0}
              left={0}
              width="30%"
              backgroundColor="backgroundSoft"
              opacity={0.5}
              style={glow}
            />
          )}
        </AnimatedView>
      )}
    </View>
  );
}

export type Tone = "error" | "information" | "success" | "warning";
