import React from "react";
import { useTranslation } from "react-i18next";
import { Platform, useWindowDimensions } from "react-native";
import { FadeIn, FadeOut } from "react-native-reanimated";

import { useRouter } from "expo-router";

import { getTokens, XStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import AssetLogo from "./AssetLogo";
import Bleed from "./Bleed";
import BridgeBanner, {
  describe,
  minutesLeft,
  palette,
  Progress,
  progressOf,
  toneOf,
  useLogoSize,
} from "./BridgeBanner";
import { ChevronRight } from "../../generated/icons/ChevronRight";
import useBridges, { useChainName } from "../../utils/useBridges";
import usePendingOperations from "../../utils/usePendingOperations";
import AnimatedView from "../shared/AnimatedView";
import Text from "../shared/Text";
import View from "../shared/View";

function ProposalBanner() {
  const { t, i18n } = useTranslation();
  const router = useRouter();
  const name = useChainName();
  const size = useLogoSize();
  const { width } = useWindowDimensions();
  const { count: requests } = usePendingOperations();
  const { bridges, now } = useBridges();
  const { data: hidden } = useQuery<boolean>({ queryKey: ["settings", "sensitive"] });
  if (requests + bridges.length === 0) return null;
  const [single] = bridges.length === 1 && requests === 0 ? bridges : [];
  const failed = bridges.filter(({ state }) => state === "failed").length;
  const refunded = bridges.filter(({ state }) => state === "refunded").length;
  const partial = bridges.filter(({ state }) => state === "partial").length;
  const settled = failed + refunded + partial;
  const open = bridges.filter(({ state }) => state !== "failed" && state !== "refunded" && state !== "partial");
  const strip = open.length > 0 ? open : bridges;
  const count = requests + bridges.length - settled;
  const late = bridges.some(({ state }) => state === "late");
  const [last] = bridges
    .filter(({ state, duration }) => (state === "pending" || state === "waiting") && duration)
    .sort((a, b) => b.timestamp + (b.duration ?? 0) * 1000 - a.timestamp - (a.duration ?? 0) * 1000);
  const tracked = single ?? last;
  const tones = new Set(bridges.map(({ state }) => toneOf(state)));
  const [background, color] = palette(
    (["error", "warning", "success"] as const).find((tone) => tones.has(tone)) ?? "information",
  );
  const progress = tracked && progressOf(tracked, now);
  const right = failed
    ? t("{{count}} failed", { count: failed })
    : refunded
      ? t("{{count}} refunded", { count: refunded })
      : partial
        ? t("{{count}} other token", { count: partial })
        : late
          ? t("Delayed")
          : last
            ? t("~{{minutes}} min", { minutes: minutesLeft(last, now) })
            : undefined;
  return (
    <AnimatedView
      entering={FadeIn}
      exiting={FadeOut}
      accessible
      role="button"
      {...(Platform.OS === "web" && { "aria-live": "polite" as const })}
      aria-label={
        single
          ? describe(single, now, t, name, i18n.language, hidden)
          : count === 0
            ? t("{{count}} transfers to review", { count: settled })
            : last && !settled && !late
              ? t("{{count}} pending operations, the last arrives in about {{minutes}} min", {
                  count,
                  minutes: minutesLeft(last, now),
                })
              : [t("{{count}} pending operations", { count }), settled ? right : undefined].filter(Boolean).join(", ")
      }
      backgroundColor={background}
      cursor="pointer"
      onPress={() => {
        router.navigate("/pending-proposals");
      }}
    >
      <Bleed backgroundColor={background} />
      <XStack
        alignItems="center"
        gap="s3"
        minHeight={getTokens().size[4].val}
        paddingVertical="s2"
        paddingHorizontal="s4"
      >
        {single ? (
          <BridgeBanner bridge={single} now={now} />
        ) : (
          <>
            {bridges.length > 0 && (
              <XStack alignItems="center">
                {strip
                  .toReversed()
                  .slice(0, 3)
                  .map(({ id, toToken, toChain }, index, logos) => (
                    <View
                      key={id}
                      marginLeft={index ? "-s2" : "s0"}
                      zIndex={logos.length - index}
                      borderRadius="r_0"
                      borderWidth={1.5}
                      borderColor={background}
                    >
                      <AssetLogo
                        uri={toToken.logoURI}
                        symbol={toToken.symbol}
                        chainId={toToken.chainId ?? toChain}
                        width={size}
                        height={size}
                      />
                    </View>
                  ))}
                {strip.length > 3 && (
                  <Text caption2 emphasized color={color} marginLeft="s2">
                    {`+${strip.length - 3}`}
                  </Text>
                )}
              </XStack>
            )}
            <Text emphasized footnote color={color} flexShrink={1}>
              {count === 0
                ? t("To review → {{count}}", { count: settled })
                : width < 360
                  ? t("{{count}} pending", { count })
                  : t("Pending operations → {{count}}", { count })}
            </Text>
            <View flex={1} />
            {right && (
              <Text footnote color={color} flexShrink={0}>
                {right}
              </Text>
            )}
            <ChevronRight size={16} color={color} />
          </>
        )}
      </XStack>
      {progress !== undefined && tracked && (
        <Progress color={color} value={progress} duration={tracked.duration} timestamp={tracked.timestamp} />
      )}
    </AnimatedView>
  );
}

export default ProposalBanner;
