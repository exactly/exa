import React, { lazy, Suspense } from "react";
import type { SvgProps } from "react-native-svg";

import { View, XStack } from "tamagui";

import reportError from "../../utils/reportError";
import Skeleton from "../shared/Skeleton";
import Text from "../shared/Text";

export default function Flag({ currency, size }: { currency: string; size: number }) {
  const country = currency.slice(0, 2);
  const Svg = flags[country];
  if (!Svg) {
    return (
      <Text fontSize={size * 0.8}>
        {String.fromCodePoint(0x1_f1_a5 + (country.codePointAt(0) ?? 0), 0x1_f1_a5 + (country.codePointAt(1) ?? 0))}
      </Text>
    );
  }
  return (
    <View width={size} height={size} borderRadius="r_0" overflow="hidden">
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

const flags: Partial<Record<string, React.LazyExoticComponent<React.FC<SvgProps>>>> = {
  AR: load(() => import("flag-icons/flags/1x1/ar.svg")),
  BR: load(() => import("flag-icons/flags/1x1/br.svg")),
};

function load(svg: () => Promise<{ default: React.FC<SvgProps> }>) {
  return lazy(() =>
    svg().catch((error: unknown) => {
      reportError(error);
      return {
        default: ({ width, height }: SvgProps) => (
          <Skeleton width={Number(width)} height={Number(height)} radius="round" />
        ),
      };
    }),
  );
}
