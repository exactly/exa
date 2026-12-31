import React, { useState, type ComponentProps, type RefObject } from "react";
import { Platform } from "react-native";

import { useLocales } from "expo-localization";

import { XStack, YStack, type TamaguiElement } from "tamagui";

import AmountInput from "./AmountInput";
import Text from "./Text";

export default function AmountField({
  color,
  gap = "s2",
  ref,
  suffix = false,
  symbol,
  value,
  ...properties
}: Omit<ComponentProps<typeof AmountInput>, "color" | "fontSize" | "height" | "ref"> & {
  color: ComponentProps<typeof Text>["color"];
  gap?: ComponentProps<typeof XStack>["gap"];
  ref: RefObject<null | TamaguiElement>;
  suffix?: boolean;
  symbol?: string;
}) {
  const separator = useLocales()[0].decimalSeparator ?? ".";
  const [room, setRoom] = useState(0);
  const [digits, setDigits] = useState(0);
  const [unit, setUnit] = useState(0);
  const [line, setLine] = useState(0);
  const size = room && digits ? Math.min(56, Math.max(20, Math.floor((probe * room * 0.9) / (digits + unit)))) : 56;
  const label = !!symbol && (
    <Text fontSize={size} color={color} maxFontSizeMultiplier={1}>
      {symbol}
    </Text>
  );
  return (
    <YStack
      alignSelf="stretch"
      alignItems="center"
      onLayout={({ nativeEvent }) => {
        setRoom(nativeEvent.layout.width);
      }}
    >
      <Text
        aria-hidden
        position="absolute"
        opacity={0}
        fontSize={probe}
        numberOfLines={1}
        maxFontSizeMultiplier={1}
        tabular
        onLayout={({ nativeEvent }) => {
          setDigits(nativeEvent.layout.width);
        }}
      >
        {value.replace(".", separator) || "0"}
      </Text>
      <Text
        aria-hidden
        position="absolute"
        opacity={0}
        fontSize={probe}
        numberOfLines={1}
        maxFontSizeMultiplier={1}
        onLayout={({ nativeEvent }) => {
          setUnit(nativeEvent.layout.width);
        }}
      >
        {symbol ?? ""}
      </Text>
      {Platform.OS === "ios" && (
        <Text
          aria-hidden
          position="absolute"
          opacity={0}
          fontSize={size}
          numberOfLines={1}
          maxFontSizeMultiplier={1}
          onLayout={({ nativeEvent }) => {
            setLine(nativeEvent.layout.height / size);
          }}
        >
          0
        </Text>
      )}
      <YStack
        minHeight="7"
        maxWidth="100%"
        justifyContent="center"
        hitSlop={12}
        onPress={() => {
          ref.current?.focus();
        }}
      >
        <XStack gap={gap} alignItems="baseline" justifyContent="center">
          {!suffix && label}
          <AmountInput
            ref={ref}
            placeholder="0"
            value={value}
            fontSize={size}
            maxFontSizeMultiplier={1}
            width={(digits * size) / probe + size / 2}
            marginHorizontal={-size / 4}
            height={line ? line * size : "auto"}
            padding="s0"
            borderWidth={0}
            backgroundColor="transparent"
            textAlign="center"
            maxWidth="100%"
            color={color}
            placeholderTextColor="uiNeutralPlaceholder"
            {...properties}
          />
          {suffix && label}
        </XStack>
      </YStack>
    </YStack>
  );
}

const probe = 12;
