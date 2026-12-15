import React, { useEffect, useState, type ComponentPropsWithoutRef } from "react";
import { useTranslation } from "react-i18next";
import { Platform, useWindowDimensions, type TextStyle } from "react-native";
import { useReducedMotion } from "react-native-reanimated";

import { useTheme, XStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";
import { NumberFlow } from "number-flow-react-native";

import Text, { tabular } from "./Text";

export default function Amount({
  amount,
  animated,
  label,
  status = "neutral",
  ...properties
}: ComponentPropsWithoutRef<typeof XStack> & {
  amount: number;
  animated?: boolean;
  label?: string;
  status?: "danger" | "neutral" | "success";
}) {
  const {
    i18n: { language },
  } = useTranslation();
  const { data: hidden } = useQuery<boolean>({ queryKey: ["settings", "sensitive"] });
  const theme = useTheme();
  const cents = Math.round(Number((amount * 100).toPrecision(15)));
  const { fontScale } = useWindowDimensions();
  const reduced = useReducedMotion();
  const [ready, setReady] = useState(Platform.OS === "web");
  useEffect(() => {
    if (!animated) return;
    const frame = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(frame);
  }, [animated]);
  const shown = ready ? cents : 0;
  const formatted = amount.toLocaleString(language, {
    style: "decimal",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const { color, wholeColor } = palette[status];
  const whole = formatted.slice(0, -3) || "0";
  const decimal = formatted.slice(-3);
  const web = Platform.OS === "web";
  const a11y = hidden ? "***" : (label ?? `$${formatted}`);

  return (
    <XStack
      alignItems="center"
      position="relative"
      overflow={animated ? "visible" : "hidden"}
      aria-label={web ? undefined : a11y}
      tabIndex={0}
      {...properties}
    >
      <Text
        sensitive
        aria-label={web ? a11y : undefined}
        aria-hidden={!web}
        position="absolute"
        opacity={0}
        pointerEvents="none"
      >
        {`$${formatted}`}
      </Text>
      <Text aria-hidden fontSize={17} lineHeight="17px" color={color} maxFontSizeMultiplier={1} marginBottom="ios:s2">
        $
      </Text>
      {animated && !reduced && !hidden && cents >= 0 && fontScale <= 1 ? (
        <XStack aria-hidden importantForAccessibility="no-hide-descendants" accessibilityElementsHidden height={36}>
          <NumberFlow
            value={Math.trunc(shown / 100)}
            locales={language}
            format={{ maximumFractionDigits: 0 }}
            style={{ ...font, fontSize: 36, lineHeight: 36, color: theme[wholeColor].get() }}
          />
          <NumberFlow
            value={shown % 100}
            locales={language}
            format={{ minimumIntegerDigits: 2, useGrouping: false }}
            prefix={decimal[0]}
            style={{ ...font, fontSize: 17, lineHeight: 17, color: theme[color].get() }}
            containerStyle={{ alignSelf: "flex-start", marginTop: Platform.OS === "ios" ? 0 : 4 }}
          />
        </XStack>
      ) : (
        <>
          <Text
            aria-hidden
            sensitive
            maxFontSizeMultiplier={1}
            numberOfLines={1}
            fontSize={36}
            color={wholeColor}
            lineHeight="36px"
          >
            {whole}
          </Text>
          <Text
            aria-hidden
            sensitive
            fontSize={17}
            lineHeight="17px"
            color={color}
            maxFontSizeMultiplier={1}
            alignSelf="flex-start"
            marginTop="s1 ios:s0"
          >
            {decimal}
          </Text>
        </>
      )}
    </XStack>
  );
}

const font: TextStyle = {
  fontFamily: "SplineSans-Regular",
  fontVariant: tabular,
  includeFontPadding: false,
};

const palette = {
  neutral: { color: "uiNeutralSecondary", wholeColor: "uiNeutralPrimary" },
  danger: { color: "uiErrorTertiary", wholeColor: "uiErrorSecondary" },
  success: { color: "uiSuccessTertiary", wholeColor: "uiSuccessSecondary" },
} as const;
