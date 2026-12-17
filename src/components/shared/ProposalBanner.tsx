import React from "react";
import { useTranslation } from "react-i18next";
import { Platform, useWindowDimensions } from "react-native";
import { FadeIn, FadeOut } from "react-native-reanimated";

import { useRouter } from "expo-router";

import { getTokens, XStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import ProposalType, { decodeWithdraw } from "@exactly/common/ProposalType";
import shortenHex from "@exactly/common/shortenHex";

import AssetLogo from "./AssetLogo";
import BridgeBanner, {
  describe,
  minutesLeft,
  palette,
  Progress,
  progressOf,
  short,
  toneOf,
  useLogoSize,
} from "./BridgeBanner";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { ChevronRight } from "../../generated/icons/ChevronRight";
import { ensNameOptions } from "../../utils/ensOptions";
import useBridges, { formatAmount, useChainName } from "../../utils/useBridges";
import usePendingOperations, {
  timingOf,
  useProposalAmount,
  type PendingProposal,
} from "../../utils/usePendingOperations";
import AnimatedView from "../shared/AnimatedView";
import Text from "../shared/Text";
import View from "../shared/View";

import type { TFunction } from "i18next";

function ProposalBanner() {
  const { t, i18n } = useTranslation();
  const router = useRouter();
  const name = useChainName();
  const size = useLogoSize();
  const { width } = useWindowDimensions();
  const {
    count: requests,
    proposals: { data: proposals },
  } = usePendingOperations();
  const { bridges, now } = useBridges(proposals.length > 0);
  const { data: hidden } = useQuery<boolean>({ queryKey: ["settings", "sensitive"] });
  if (requests + bridges.length === 0) return null;
  const [single] = bridges.length === 1 && requests === 0 ? bridges : [];
  const [solo] = bridges.length === 0 && requests === 1 ? proposals : [];
  const failed = bridges.filter(({ state }) => state === "failed").length;
  const refunded = bridges.filter(({ state }) => state === "refunded").length;
  const partial = bridges.filter(({ state }) => state === "partial").length;
  const settled = failed + refunded + partial;
  const open = bridges.filter(({ state }) => state !== "failed" && state !== "refunded" && state !== "partial");
  const strip = open.length > 0 ? open : bridges;
  const count = requests + bridges.length - settled;
  const late = bridges.some(({ state }) => state === "late");
  const [last] = [
    ...bridges,
    ...proposals.map((proposal) => timingOf(proposal, now)).filter(({ state }) => state === "pending"),
  ]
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
        router.push("/pending-proposals");
      }}
    >
      <XStack
        alignItems="center"
        gap="s3"
        minHeight={getTokens().size[4].val}
        paddingVertical="s2"
        paddingHorizontal="s4"
      >
        {single ? (
          <BridgeBanner bridge={single} now={now} />
        ) : solo ? (
          <ProposalStrip item={solo} now={now} hidden={hidden} />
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

function ProposalStrip({ item, now, hidden }: { hidden?: boolean; item: PendingProposal; now: number }) {
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const size = useLogoSize();
  const [, color] = palette("information");
  const { chainId, proposal } = item;
  const { market, symbol, amount } = useProposalAmount(item);
  const send =
    proposal.proposalType === (ProposalType.Withdraw as number) ||
    proposal.proposalType === (ProposalType.Redeem as number);
  const receiver = send ? decodeWithdraw(proposal.data) : undefined;
  const { data: name } = useQuery(ensNameOptions(receiver, chainId));
  return (
    <>
      <XStack alignItems="center" gap="s3" flexShrink={1}>
        {market && symbol && (
          <>
            <AssetLogo symbol={symbol} chainId={chainId} width={size} height={size} />
            <Text emphasized footnote color={color} flexShrink={0}>
              {`${hidden ? "***" : formatAmount({ amount, toToken: { decimals: market.decimals, symbol } }, language)} ${symbol}`}
            </Text>
          </>
        )}
        {receiver && (
          <XStack alignItems="center" gap="s3" flexShrink={1}>
            <ArrowRight size={12} color={color} />
            <Text footnote color={color} numberOfLines={1} flexShrink={1}>
              {name ?? shortenHex(receiver)}
            </Text>
          </XStack>
        )}
      </XStack>
      <View flex={1} />
      <Text footnote color={color} flexShrink={0}>
        {remaining(item, now, t)}
      </Text>
    </>
  );
}

export function remaining(item: PendingProposal, now: number, t: TFunction) {
  const timing = timingOf(item, now);
  return timing.state === "pending" ? short(timing, now, t) : t("Processing");
}

export default ProposalBanner;
