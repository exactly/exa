import React, { useState, type ComponentPropsWithoutRef } from "react";
import { Platform } from "react-native";
import { FadeInDown, FadeOut, LayoutAnimationConfig, LinearTransition } from "react-native-reanimated";

import { XStack } from "tamagui";

import AnimatedView from "./AnimatedView";
import Text from "./Text";

export default function Digits({
  text,
  wrap,
  ...properties
}: Omit<ComponentPropsWithoutRef<typeof Text>, "children"> & { text: string; wrap?: boolean }) {
  const [previous, setPrevious] = useState(() => ({
    text,
    keys: Array.from(text, (_, index) => index),
    next: text.length,
  }));
  let current = previous;
  if (text !== previous.text) {
    let start = 0;
    while (start < text.length && start < previous.text.length && text[start] === previous.text[start]) start++;
    let end = 0;
    while (
      end < text.length - start &&
      end < previous.text.length - start &&
      text[text.length - 1 - end] === previous.text[previous.text.length - 1 - end]
    )
      end++;
    const added = text.length - start - end;
    current = {
      text,
      keys: [
        ...previous.keys.slice(0, start),
        ...Array.from({ length: added }, (_, index) => previous.next + index),
        ...previous.keys.slice(previous.keys.length - end),
      ],
      next: previous.next + added,
    };
    setPrevious(current);
  }
  return (
    <LayoutAnimationConfig skipEntering>
      <XStack accessible aria-label={text} pointerEvents="none" {...(wrap && { flexShrink: 1, flexWrap: "wrap" })}>
        {Array.from(text, (character, index) => (
          <AnimatedView key={current.keys[index]} entering={entering} exiting={exiting} layout={layout}>
            <Text {...properties} tabular>
              {character}
            </Text>
          </AnimatedView>
        ))}
      </XStack>
    </LayoutAnimationConfig>
  );
}

const entering = FadeInDown.duration(220);
const exiting = Platform.OS === "web" ? undefined : FadeOut.duration(120);
const layout = LinearTransition.duration(180);
