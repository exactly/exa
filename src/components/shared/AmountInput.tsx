import React, { useEffect, useRef, useState, type ComponentProps } from "react";
import { PixelRatio, Platform } from "react-native";

import { useLocales } from "expo-localization";

import { View, XStack } from "tamagui";

import Digits from "./Digits";
import Input from "./Input";

export default function AmountInput({
  decimals,
  onChangeText,
  value,
  ...properties
}: Omit<ComponentProps<typeof Input>, "inputMode" | "keyboardType" | "onChange" | "onChangeText" | "value"> & {
  decimals: number;
  onChangeText: (value: string) => void;
  value: string;
}) {
  const separator = useLocales()[0].decimalSeparator ?? ".";
  const endRef = useRef(value.length);
  const sizesRef = useRef({ room: 0, used: 0 });
  const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const text = value.replace(".", separator);
  const { flex, flexShrink, width, minWidth, maxWidth, alignSelf, opacity, ...input } = properties;
  const [overflow, setOverflow] = useState(false);
  useEffect(() => () => clearTimeout(timerRef.current), []);
  const measure = (size: Partial<typeof sizesRef.current>) => {
    Object.assign(sizesRef.current, size);
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      setOverflow(sizesRef.current.used > sizesRef.current.room + 1 + text.length / PixelRatio.get());
    }, 200);
  };
  return (
    <View
      flex={flex}
      flexShrink={flexShrink}
      width={width}
      minWidth={minWidth}
      maxWidth={maxWidth}
      alignSelf={alignSelf}
      opacity={opacity}
    >
      <Input
        height="auto"
        lineHeight="web:normal"
        {...input}
        color={overflow ? (input.color ?? "uiNeutralPrimary") : "rgba(255, 255, 255, 0)"}
        caretColor={input.color ?? "uiNeutralPrimary"}
        tabular
        autoComplete="off"
        inputMode="decimal"
        value={text}
        onSelectionChange={({ nativeEvent: { selection } }) => {
          endRef.current = selection.end;
        }}
        onChange={({ target }) => {
          const raw = target.value.trim().replaceAll(separator, ".").replaceAll(",", ".");
          const next =
            !value.startsWith(raw) &&
            (Platform.OS === "web" ? target.selectionEnd === target.value.length : endRef.current >= value.length)
              ? raw.replace(/^0+(?=\d)/, "")
              : raw;
          if (!/^\d*(?:\.\d*)?$/.test(next)) return;
          const fraction = next.split(".")[1]?.length ?? 0;
          if (fraction > decimals && fraction > (value.split(".")[1]?.length ?? 0)) return;
          onChangeText(next === "." ? "0." : next);
        }}
      />
      <XStack
        position="absolute"
        inset={0}
        paddingHorizontal={input.paddingHorizontal ?? input.padding ?? "s3"}
        pointerEvents="none"
        aria-hidden
        opacity={overflow ? 0 : 1}
      >
        <XStack
          flex={1}
          alignItems="center"
          justifyContent={
            input.textAlign === "right" ? "flex-end" : input.textAlign === "center" ? "center" : "flex-start"
          }
          onLayout={({ nativeEvent }) => {
            measure({ room: nativeEvent.layout.width });
          }}
        >
          <XStack
            flexShrink={0}
            onLayout={({ nativeEvent }) => {
              measure({ used: nativeEvent.layout.width });
            }}
          >
            <Digits
              text={text}
              color={input.color ?? "uiNeutralPrimary"}
              fontSize={input.fontSize ?? 15}
              fontWeight={input.fontWeight}
              letterSpacing={input.letterSpacing ?? "4"}
              maxFontSizeMultiplier={input.maxFontSizeMultiplier ?? undefined}
            />
          </XStack>
        </XStack>
      </XStack>
    </View>
  );
}
