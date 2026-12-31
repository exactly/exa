import React, { Fragment, use, useEffect, useState, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Platform } from "react-native";
import {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";

import { LinearGradient } from "expo-linear-gradient";

import { useTheme, XStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import AnimatedView from "./AnimatedView";
import Text from "./Text";
import LaunchContext from "../context/LaunchContext";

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
  const reduced = useReducedMotion();
  const progress = useSharedValue(-lead);
  const launched = use(LaunchContext);
  const [covered] = useState(!launched);
  useEffect(() => {
    if (!animated || !launched) return;
    progress.value = withDelay(
      covered ? 250 : 0, // the splash still covers the start
      withTiming(end, { duration: (end + lead) * 100, easing: Easing.linear }),
    );
  }, [animated, covered, launched, progress]);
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
      {animated && !reduced && !hidden && /^\d/.test(formatted) ? (
        <Roll decimal={decimal} progress={progress} whole={whole} color={color} wholeColor={wholeColor} />
      ) : (
        <>
          <Text
            aria-hidden
            fontSize={17}
            lineHeight="17px"
            color={color}
            maxFontSizeMultiplier={1}
            marginBottom="ios:s2"
          >
            $
          </Text>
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

function Roll({
  color,
  decimal,
  progress,
  whole,
  wholeColor,
}: {
  color: Color;
  decimal: string;
  progress: SharedValue<number>;
  whole: string;
  wholeColor: Color;
}) {
  const digits = whole.replaceAll(/\D/g, "");
  const marks = whole.split(/\d/); // the text before each digit
  const [initial] = useState(marks);
  const [columns, setColumns] = useState(marks);
  if (marks.length > columns.length) setColumns(marks);
  const fade = useAnimatedStyle(
    /* istanbul ignore next */ () => ({ opacity: roll(Math.min(1, Math.max(0, (progress.value + lead) / 1.5))) }),
    [progress],
  );
  return (
    <AnimatedView
      aria-hidden
      importantForAccessibility="no-hide-descendants"
      accessibilityElementsHidden
      flexDirection="row"
      alignItems="center"
      height={36}
      top={Platform.OS === "ios" ? -3.5 : 0}
      style={fade}
    >
      <Text fontSize={17} lineHeight="21px" letterSpacing={-0.2} color={color} maxFontSizeMultiplier={1}>
        $
      </Text>
      {columns.slice(0, -1).map((mark, index) => {
        const place = columns.length - 2 - index;
        const order = Math.max(0, initial.length - 2 - place);
        const grouped = !!initial.at(-2 - place);
        return (
          <Fragment key={place}>
            {mark && (
              <Column
                late={!grouped}
                progress={progress}
                shown={!!marks.at(-2 - place)}
                start={grouped ? order : -end}
                duration={1 / 3}
                height={48}
                width={mark === "." ? 7.036 : mark === "’" ? 10.6 : 8.584}
              >
                <Text fontSize={36} lineHeight="48px" letterSpacing={-0.2} color={wholeColor} maxFontSizeMultiplier={1}>
                  {mark}
                </Text>
              </Column>
            )}
            <Column
              late={place > initial.length - 2}
              progress={progress}
              shown={place < digits.length}
              start={order === 0 ? -end : grouped ? order + 1 / 3 : order}
              duration={place === 0 ? 2 : grouped ? 2 / 3 : 1}
              height={40}
              width={20.608}
            >
              <Digit
                color={wholeColor}
                late={place > initial.length - 2}
                order={order}
                progress={progress}
                rest={order === 0 ? 0 : 40}
                value={Number(digits.at(-1 - place) ?? 0)}
              />
            </Column>
          </Fragment>
        );
      })}
      <XStack alignSelf="flex-start" marginTop={-1.25}>
        <Text fontSize={17} lineHeight="24px" letterSpacing={-0.2} color={color} maxFontSizeMultiplier={1}>
          {decimal[0]}
        </Text>
        {[1, 2].map((index) => (
          <XStack key={index} width={9.626} height={24} overflow="hidden">
            <Digit
              small
              color={color}
              order={initial.length - 2 + index}
              progress={progress}
              value={Number(decimal[index])}
            />
          </XStack>
        ))}
      </XStack>
    </AnimatedView>
  );
}

function Column({
  children,
  duration,
  height,
  late,
  progress,
  shown,
  start,
  width,
}: {
  children: ReactNode;
  duration: number;
  height: number;
  late: boolean;
  progress: SharedValue<number>;
  shown: boolean;
  start: number;
  width: number;
}) {
  const presence = useSharedValue(!late && shown ? 1 : 0);
  useEffect(() => {
    presence.value = withTiming(shown ? 1 : 0, { duration: 600, easing: Easing.bezier(0.33, 1, 0.68, 1) });
  }, [presence, shown]);
  const style = useAnimatedStyle(
    /* istanbul ignore next */ () => {
      const elapsed = Math.min(1, Math.max(0, (progress.value - start) / duration));
      const opening = duration > 1 ? elapsed * (2 - elapsed) : elapsed;
      return { opacity: opening, width: opening * presence.value * width };
    },
    [duration, presence, progress, start, width],
  );
  return (
    <AnimatedView height={height} overflow="hidden" style={style}>
      {children}
    </AnimatedView>
  );
}

function Digit({
  color,
  late,
  order,
  progress,
  rest = 0,
  small,
  value,
}: {
  color: Color;
  late?: boolean;
  order: number;
  progress: SharedValue<number>;
  rest?: number;
  small?: boolean;
  value: number;
}) {
  const theme = useTheme();
  const background = theme.backgroundSoft.val;
  const height = small ? 24 : 40;
  const offset = useSharedValue(late ? 0 : -value * height);
  useEffect(() => {
    offset.value = withTiming(-value * height, { duration: 1000, easing: roll });
  }, [height, offset, value]);
  const style = useAnimatedStyle(
    /* istanbul ignore next */ () => {
      const rolled = roll(Math.min(1, Math.max(0, (progress.value - order) / 10)));
      return { transform: [{ translateY: rest + (offset.value - rest) * rolled }] };
    },
    [offset, order, progress, rest],
  );
  return (
    <>
      <AnimatedView position="absolute" top={small ? 0 : shift} left="s0" width={30} style={style}>
        <Text
          tabular
          fontSize={small ? 17 : 36}
          lineHeight={`${height}px`}
          letterSpacing={-0.2}
          color={color}
          maxFontSizeMultiplier={1}
        >
          {"0\n1\n2\n3\n4\n5\n6\n7\n8\n9"}
        </Text>
      </AnimatedView>
      <LinearGradient
        colors={[background, `${background}00`, `${background}00`, background]}
        locations={small ? [0, 0.252, 0.808, 1] : [0, 0.158, 0.837, 1]}
        style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}
      />
    </>
  );
}

const lead = 7 / 3;
const end = 22;
const shift = Platform.OS === "ios" ? 1.6 : 0; // ios keeps the baseline low when the line is shorter than the font
const roll = Easing.bezierFn(0.22, 1, 0.36, 1);

type Color = (typeof palette)[keyof typeof palette]["color" | "wholeColor"];

const palette = {
  neutral: { color: "uiNeutralSecondary", wholeColor: "uiNeutralPrimary" },
  danger: { color: "uiErrorTertiary", wholeColor: "uiErrorSecondary" },
  success: { color: "uiSuccessTertiary", wholeColor: "uiSuccessSecondary" },
} as const;
