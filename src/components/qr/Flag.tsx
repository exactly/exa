import React, { lazy, Suspense } from "react";
import type { SvgProps } from "react-native-svg";

import { View, XStack } from "tamagui";

import reportError from "../../utils/reportError";
import Skeleton from "../shared/Skeleton";

export default function Flag({ currency, size }: { currency: string; size: number }) {
  const Svg = flagSvg(currency);
  if (!Svg) return <Skeleton width={size} height={size} radius="round" />;
  return (
    <View width={size} height={size} borderRadius="r_0" overflow="hidden" alignItems="center" justifyContent="center">
      <Suspense fallback={<Skeleton width={size} height={size} radius="round" />}>
        <Svg width={size} height={size} />
      </Suspense>
    </View>
  );
}

export function Flags({ currencies, size }: { currencies: readonly string[]; size: number }) {
  return (
    <XStack alignItems="center">
      {currencies.map((currency, index) => (
        <View key={currency} marginLeft={index === 0 ? 0 : -size / 4} zIndex={currencies.length - index}>
          <Flag currency={currency} size={size} />
        </View>
      ))}
    </XStack>
  );
}

export function flagSvg(currency: string) {
  const country = currency.slice(0, 2).toLowerCase();
  if (!svgs.keys().includes(`./${country}.svg`)) return;
  let Svg = loaded.get(country);
  if (!Svg) {
    Svg = lazy(async () => {
      for (let attempt = 1; ; ++attempt) {
        try {
          return await (svgs(`./${country}.svg`) as Promise<{ default: React.FC<SvgProps> }>);
        } catch (error: unknown) {
          if (attempt >= 3) {
            reportError(error);
            loaded.delete(country);
            return {
              default: ({ width }: SvgProps) => (
                <Skeleton width={Number(width)} height={Number(width)} radius="round" />
              ),
            };
          }
          await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
        }
      }
    });
    loaded.set(country, Svg);
  }
  return Svg;
}

const svgs = require.context("../../../node_modules/flag-icons/flags/1x1", false, /^\.\/[a-z]{2}\.svg$/, "lazy"); // eslint-disable-line unicorn/prefer-module
const loaded = new Map<string, React.LazyExoticComponent<React.FC<SvgProps>>>();
