import type React from "react";
import { memo, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Platform } from "react-native";
import { Stop } from "react-native-svg";
import { LineChart } from "react-native-wagmi-charts";

import { impactAsync, ImpactFeedbackStyle, selectionAsync } from "expo-haptics";

import { useTheme, XStack, YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";
import { curveStep } from "d3-shape";
import { formatDistanceToNowStrict } from "date-fns";

import Chip from "./Chip";
import Skeleton from "./Skeleton";
import Text from "./Text";
import { ArrowLeftRight } from "../../generated/icons/ArrowLeftRight";
import { ChartLine } from "../../generated/icons/ChartLine";
import { ChevronRight } from "../../generated/icons/ChevronRight";
import { TrendingDown } from "../../generated/icons/TrendingDown";
import { TrendingUp } from "../../generated/icons/TrendingUp";
import { date } from "../../i18n";
import { isStock, marketOpen, statsOptions } from "../../utils/lifi";
import { defaultRange, ranges, useFeed, useHistory } from "../../utils/prices";
import reportError from "../../utils/reportError";
import useAllowlists from "../../utils/useAllowlists";

import type { Token } from "@lifi/sdk";

export default function PriceChart({
  token,
  name,
  symbol,
  logo,
}: {
  logo: React.ReactNode;
  name: string;
  symbol: string;
  token: { address: string; chainId: number; priceUSD: string; symbol: string };
}) {
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const theme = useTheme();
  const allowlists = useAllowlists();
  const [picked, setPicked] = useState<keyof typeof ranges>();
  const range = picked ?? defaultRange(allowlists, token);
  const [width, setWidth] = useState(0);
  const [selected, setSelected] = useState(-1);
  const formats = useMemo(
    () => ({
      day: new Intl.DateTimeFormat(language, { weekday: "short", day: "numeric", month: "short" }),
      time: new Intl.DateTimeFormat(language, { timeStyle: "short" }),
    }),
    [language],
  );
  const [flipped, setFlipped] = useState(true);
  const invertible = !!useFeed(token, true);
  const inverse = invertible && flipped;
  const { data, isError, isPlaceholderData, refetch } = useHistory(token, range, { inverse: invertible });
  const closed = !!useFeed(token) && isStock(allowlists, token) && !marketOpen();
  const { data: onchain } = useQuery({
    ...statsOptions(token.chainId, token.address),
    enabled: closed,
    select: ({ priceUSD }) => (priceUSD ? Number(priceUSD) : undefined),
  });
  const points = useMemo(
    () => (invertible && !inverse ? data?.points.map((p) => ({ ...p, value: 1 / p.value })) : data?.points),
    [data, invertible, inverse],
  );
  const first = points?.[0];
  const last = points?.at(-1);
  const point = points?.[selected] ?? last;
  const base = first?.value;
  const change = base !== undefined && point ? delta(base, point.value) : 0;
  const direction = inverse ? -1 : 1;
  const x =
    selected === -1 || !point || !first || !last
      ? undefined
      : ((point.timestamp - first.timestamp) / (last.timestamp - first.timestamp || 1)) * width;
  const spot = Number(token.priceUSD);
  const value = point?.value ?? (inverse && spot > 0 ? 1 / spot : spot);
  const digits = decimals(value);
  const price = usd(value, language).slice(1);
  const amount = (quote: number) => (inverse ? `${usd(quote, language).slice(1)} ${symbol}` : usd(quote, language));
  return (
    <YStack gap="s4">
      <YStack gap="s4">
        <XStack alignItems="center" gap="s4">
          <YStack flex={1} gap="s1">
            <Text title3 numberOfLines={1} {...(Platform.OS === "ios" && { lineHeight: "fit" })} adjustsFontSizeToFit>
              {name}
            </Text>
            <Text footnote color="uiNeutralSecondary">
              {symbol}
            </Text>
          </YStack>
          {logo}
        </XStack>
        {point || data === null || isError ? (
          <XStack alignItems="center" aria-label={amount(value)}>
            {!inverse && (
              <Text aria-hidden callout color="uiNeutralSecondary">
                $
              </Text>
            )}
            <Text aria-hidden largeTitle numberOfLines={1}>
              {price.slice(0, -digits - 1)}
            </Text>
            <Text aria-hidden callout color="uiNeutralSecondary" alignSelf="flex-start">
              {price.slice(-digits - 1)}
            </Text>
            {inverse && (
              <Text aria-hidden callout color="uiNeutralSecondary">
                {` ${symbol}`}
              </Text>
            )}
          </XStack>
        ) : (
          <Skeleton width={140} height={47} />
        )}
        {data === null || (isError && !points) ? null : base !== undefined && point && !isPlaceholderData ? (
          <Text subHeadline emphasized color={tint(direction * change)}>
            {`${sign(rounded(point.value - base))}${amount(Math.abs(point.value - base))} (${sign(change)}${percent(Math.abs(change), language)})`}
          </Text>
        ) : (
          <Skeleton width={180} height={21} />
        )}
        {closed && onchain !== undefined && last && (
          <XStack gap="s2" alignItems="center" flexWrap="wrap">
            <Text caption color="uiNeutralSecondary">
              {t("Onchain price: {{price}}", { price: usd(onchain, language) })}
            </Text>
            <Change from={last.value} to={onchain} label={t("vs. last close")} />
          </XStack>
        )}
      </YStack>
      <YStack
        height={height + 16}
        opacity={isPlaceholderData ? 0.5 : 1}
        role="img"
        aria-label={
          first && last
            ? `${amount(last.value)}, ${percent(delta(first.value, last.value), language)}, ${t(periods[range])}`
            : undefined
        }
        onLayout={({ nativeEvent }) => {
          setWidth(nativeEvent.layout.width);
        }}
      >
        <YStack height="s4">
          {x !== undefined && point && (
            <Text
              caption2
              color="uiNeutralSecondary"
              position="absolute"
              width={160}
              left={Math.min(Math.max(x - 80, 0), width - 160)}
              textAlign="center"
              numberOfLines={1}
            >
              {`${formats.day.format(point.timestamp)} - ${formats.time.format(point.timestamp)}`}
            </Text>
          )}
        </YStack>
        {data === null ? (
          <YStack flex={1} alignItems="center" justifyContent="center" gap="s3">
            <ChartLine size={24} color="uiNeutralPlaceholder" />
            <Text footnote color="uiNeutralSecondary">
              {t("Price history unavailable")}
            </Text>
          </YStack>
        ) : isError && !points ? (
          <YStack flex={1} alignItems="center" justifyContent="center" gap="s3">
            <Text footnote color="uiNeutralSecondary">
              {t("Price history unavailable")}
            </Text>
            <Chip
              icon={null}
              label={t("Retry")}
              selected={false}
              onPress={() => {
                refetch().catch(reportError);
              }}
            />
          </YStack>
        ) : width > 0 && points && first && last ? (
          <Plot
            points={points}
            width={width}
            color={theme[tint(direction * delta(first.value, last.value))].val}
            onSelect={setSelected}
          />
        ) : (
          <Skeleton width="100%" height={height} />
        )}
      </YStack>
      <XStack gap="s3" justifyContent="center">
        {(Object.keys(ranges) as (keyof typeof ranges)[]).map((key) => (
          <XStack
            key={key}
            padding="s3"
            borderRadius="r3"
            backgroundColor={key === range ? "interactiveBaseBrandSoftDefault" : "transparent"}
            cursor="pointer"
            role="button"
            aria-label={t(key)}
            opacity="press:0.7"
            onPress={() => {
              selectionAsync().catch(reportError);
              setPicked(key);
            }}
          >
            <Text footnote color={key === range ? "interactiveOnBaseBrandSoft" : "uiNeutralSecondary"}>
              {t(key)}
            </Text>
          </XStack>
        ))}
        {invertible && (
          <XStack
            render="button"
            {...(Platform.OS === "web" ? { type: "button" as const } : { accessible: true })}
            padding="s3"
            gap="s2"
            alignItems="center"
            borderRadius="r3"
            borderWidth={0}
            backgroundColor="transparent"
            cursor="pointer"
            role="button"
            aria-label={inverse ? `USD/${symbol}` : `${symbol}/USD`}
            opacity="press:0.7"
            onPress={() => {
              selectionAsync().catch(reportError);
              setFlipped(!flipped);
            }}
          >
            <ArrowLeftRight size={12} color="uiNeutralSecondary" />
            <Text footnote color="uiNeutralSecondary">
              {inverse ? `USD/${symbol}` : `${symbol}/USD`}
            </Text>
          </XStack>
        )}
      </XStack>
      {data && (
        <Text caption2 color="uiNeutralPlaceholder" textAlign="center">
          {t("Last updated: {{time}}", {
            time: formatDistanceToNowStrict(data.updated, { addSuffix: true, locale: date() }),
          })}
        </Text>
      )}
    </YStack>
  );
}

export function PriceSummary({ token, onPress }: { onPress: () => void; token: Token }) {
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const range = defaultRange(useAllowlists(), token);
  const { data, isError } = useHistory(token, range, { count: 2 });
  const first = data?.points[0];
  const last = data?.points.at(-1);
  return (
    <XStack
      alignItems="center"
      gap="s4"
      padding="s4"
      borderWidth={1}
      borderColor="borderNeutralSoft"
      borderRadius="r3"
      cursor="pointer"
      role="button"
      aria-label={t("{{symbol}} price", { symbol: token.symbol })}
      opacity="press:0.7"
      onPress={onPress}
    >
      <YStack flex={1} gap="s2">
        <Text footnote color="uiNeutralSecondary">
          {t("{{symbol}} price", { symbol: token.symbol })}
        </Text>
        {data === null || (isError && !data) ? (
          <Text headline emphasized>
            {usd(Number(token.priceUSD), language)}
          </Text>
        ) : first && last ? (
          <>
            <Text headline emphasized>
              {usd(last.value, language)}
            </Text>
            <Change from={first.value} to={last.value} label={t(periods[range])} />
          </>
        ) : (
          <Skeleton width={120} height={36} />
        )}
      </YStack>
      <ChevronRight size={16} color="interactiveOnBaseBrandSoft" />
    </XStack>
  );
}

export function Trend({ chainId, address, symbol }: { address: string; chainId: number; symbol: string }) {
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const { data, isPending } = useHistory({ address, chainId, symbol }, "1D", { count: 2 });
  if (isPending) return <Skeleton height={17} width={70} />;
  const first = data?.points[0];
  const last = data?.points.at(-1);
  if (!first || !last) return null;
  const change = delta(first.value, last.value);
  return (
    <XStack gap="s2" alignItems="center">
      {change > 0 ? <TrendingUp size={16} color={tint(change)} /> : null}
      {change < 0 ? <TrendingDown size={16} color={tint(change)} /> : null}
      <Text caption emphasized color={tint(change)}>
        {`${sign(change)}${percent(Math.abs(change), language)}`}
      </Text>
      <Text caption color="uiNeutralSecondary">
        {t("24h")}
      </Text>
    </XStack>
  );
}

const Plot = memo(
  ({
    points,
    width,
    color,
    onSelect,
  }: {
    color: string;
    onSelect: (index: number) => void;
    points: { timestamp: number; value: number }[];
    width: number;
  }) => {
    const theme = useTheme();
    return (
      <LineChart.Provider
        data={points}
        xDomain={[points[0]?.timestamp ?? 0, points.at(-1)?.timestamp ?? 0]}
        onCurrentIndexChange={(index) => {
          onSelect(index);
          if (index !== -1) selectionAsync().catch(reportError);
        }}
      >
        <LineChart width={width} height={height} yGutter={24} xAxisLabelHeight={0} shape={curveStep}>
          <LineChart.Path color={color} width={2}>
            <LineChart.Gradient>
              <Stop offset="0%" stopColor={color} stopOpacity={0.3} />
              <Stop offset="50%" stopColor={color} stopOpacity={0.1} />
              <Stop offset="100%" stopColor={color} stopOpacity={0} />
            </LineChart.Gradient>
            <LineChart.HorizontalLine
              at={{ value: points[0]?.value ?? 0 }}
              color={theme.uiNeutralSecondary.val}
              lineProps={{ strokeWidth: 0.5, strokeDasharray: "6 4" }}
            />
          </LineChart.Path>
          <LineChart.CursorLine
            color={theme.uiNeutralPlaceholder.val}
            showLabel={false}
            lineProps={{ strokeWidth: 1, strokeDasharray: undefined }}
          />
          <LineChart.CursorCrosshair
            snapToPoint
            color={color}
            size={12}
            outerSize={40}
            onActivated={() => {
              impactAsync(ImpactFeedbackStyle.Light).catch(reportError);
            }}
            onEnded={() => {
              impactAsync(ImpactFeedbackStyle.Light).catch(reportError);
            }}
          />
        </LineChart>
      </LineChart.Provider>
    );
  },
);
Plot.displayName = "Plot";

function Change({ from, to, label }: { from: number; label: string; to: number }) {
  const {
    i18n: { language },
  } = useTranslation();
  const change = delta(from, to);
  return (
    <XStack gap="s2" alignItems="center">
      <Text caption emphasized color={tint(change)}>
        {`${sign(rounded(to - from))}${usd(Math.abs(to - from), language)} (${sign(change)}${percent(Math.abs(change), language)})`}
      </Text>
      <Text caption color="uiNeutralSecondary" numberOfLines={1} flexShrink={1}>
        {label}
      </Text>
    </XStack>
  );
}

function delta(from: number, to: number) {
  return Number((to / from - 1).toFixed(precision + 2)) || 0;
}

function sign(change: number) {
  if (change > 0) return "+";
  if (change < 0) return "-";
  return "";
}

function tint(change: number) {
  if (change > 0) return "uiSuccessSecondary";
  if (change < 0) return "uiErrorSecondary";
  return "uiNeutralSecondary";
}

function usd(value: number, language: string) {
  const digits = decimals(value);
  return `$${value.toLocaleString(language, { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

function rounded(value: number) {
  return Number(value.toFixed(decimals(Math.abs(value)))) || 0;
}

function decimals(value: number) {
  return value >= 1e-6 && value < 0.01 ? 1 - Math.floor(Math.log10(value)) : 2;
}

function percent(value: number, language: string) {
  return value.toLocaleString(language, {
    style: "percent",
    minimumFractionDigits: precision,
    maximumFractionDigits: precision,
  });
}

const precision = 2;

const height = 173;

const periods = { "1D": "Past day", "1W": "Past week", "1M": "Past month" } as const;
