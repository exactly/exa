import React, { lazy, Suspense, useMemo, useSyncExternalStore } from "react";
import type { SvgProps } from "react-native-svg";

import { View } from "tamagui";

import { onlineManager } from "@tanstack/react-query";

import reportError from "../../utils/reportError";
import { subscribe } from "../shared/OfflineBanner";
import Skeleton from "../shared/Skeleton";
import Text from "../shared/Text";

export default function Flag({ currency, size }: { currency: string; size: number }) {
  const country = currency.slice(0, 2).toLowerCase();
  const online = useSyncExternalStore(
    subscribe,
    () => onlineManager.isOnline(),
    () => true,
  );
  const Svg = useMemo(() => flagSVG(currency, online), [currency, online]);
  return (
    <View width={size} height={size} borderRadius="r_0" overflow="hidden" alignItems="center" justifyContent="center">
      {Svg ? (
        <Suspense fallback={<Skeleton width={size} height={size} radius="round" />}>
          <Svg width={size} height={size} />
        </Suspense>
      ) : (
        <Text fontSize={size * 1.4} lineHeight={`${size * 1.4}px`} letterSpacing={0} maxFontSizeMultiplier={1}>
          {String.fromCodePoint(0x1_f1_85 + (country.codePointAt(0) ?? 0), 0x1_f1_85 + (country.codePointAt(1) ?? 0))}
        </Text>
      )}
    </View>
  );
}

export function flagSVG(currency: string, online = true) {
  const country = currency.slice(0, 2).toLowerCase();
  const file = files.get(country);
  if (!file) return;
  let component = loaded.get(country);
  if (!component || (online && failed.has(country))) {
    failed.delete(country);
    component = lazy(() =>
      (svgs(file) as Promise<{ default: React.FC<SvgProps> }>).catch((error: unknown) => {
        reportError(error);
        failed.add(country);
        return {
          default: ({ width }: SvgProps) => <Skeleton width={Number(width)} height={Number(width)} radius="round" />,
        };
      }),
    );
    loaded.set(country, component);
  }
  return component;
}

const svgs = require.context("../../../node_modules/flag-icons/flags/1x1", false, /^\.\/[a-z]{2}\.svg$/, "lazy"); // eslint-disable-line unicorn/prefer-module
const files = new Map(svgs.keys().map((key) => [key.slice(-6, -4), key]));
const loaded = new Map<string, React.LazyExoticComponent<React.FC<SvgProps>>>();
const failed = new Set<string>();
