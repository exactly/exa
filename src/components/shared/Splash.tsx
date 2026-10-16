import React, { useEffect, useState } from "react";
import {
  cancelAnimation,
  Easing,
  interpolate,
  ReduceMotion,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";

import { hide, setOptions } from "expo-splash-screen";

import { useTheme, View } from "tamagui";

import AnimatedView from "./AnimatedView";
import Wordmark from "../../assets/images/wordmark.svg";

export default function Splash({ isReady }: { isReady: boolean }) {
  const theme = useTheme();
  const isReducedMotion = useReducedMotion();
  const [isDone, setIsDone] = useState(false);
  const intro = useSharedValue(0);
  const zoom = useSharedValue(0);

  useEffect(() => {
    if (!isReady) return;
    const finish = /* istanbul ignore next */ (finished?: boolean) => {
      "worklet";
      if (finished) scheduleOnRN(setIsDone, true);
    };
    cancelAnimation(intro);
    if (isReducedMotion) {
      zoom.value = withTiming(1, { duration: 240, reduceMotion: ReduceMotion.Never }, finish);
      return;
    }
    intro.value = withTiming(1, { duration: 260, easing: Easing.out(Easing.cubic) });
    zoom.value = withTiming(1, { duration: 480, easing: Easing.bezier(0.33, 0, 0.67, 0) }, finish);
  }, [intro, isReady, isReducedMotion, zoom]);

  const overlayStyle = useAnimatedStyle(
    /* istanbul ignore next */ () => ({
      opacity: interpolate(zoom.value, isReducedMotion ? [0, 1] : [0.2, 1], [1, 0], "clamp"),
    }),
  );
  const logoStyle = useAnimatedStyle(
    /* istanbul ignore next */ () => ({
      opacity: interpolate(zoom.value, [0.1, 0.7], [1, 0], "clamp"),
      transform: [{ scale: isReducedMotion ? 1 : 1 + zoom.value * 1.2 }],
    }),
  );
  const tileStyle = useAnimatedStyle(
    /* istanbul ignore next */ () => ({ transform: [{ translateX: -SHIFT * intro.value }] }),
  );
  const wordmarkStyle = useAnimatedStyle(
    /* istanbul ignore next */ () => ({
      opacity: interpolate(intro.value, [0.35, 1], [0, 1], "clamp"),
      transform: [{ translateX: -(1 - intro.value) * (WORDMARK + GAP) }],
    }),
  );

  if (isDone) return null;
  return (
    <AnimatedView
      position="absolute"
      inset={0}
      alignItems="center"
      justifyContent="center"
      backgroundColor="backgroundSoft"
      pointerEvents={isReady ? "none" : "auto"}
      importantForAccessibility="no-hide-descendants"
      accessibilityElementsHidden
      style={overlayStyle}
      onLayout={() => {
        setOptions({ duration: 0, fade: false });
        hide();
        if (isReducedMotion || isReady) return;
        intro.value = withTiming(1, { duration: 760, easing: Easing.bezier(0.65, 0, 0.35, 1) });
      }}
    >
      <AnimatedView width={TILE} height={TILE} style={logoStyle}>
        <View
          position="absolute"
          left={TILE + (GAP - WORDMARK) / 2}
          top={(TILE - WORDMARK / 2.5) / 2}
          width={WORDMARK}
          height={WORDMARK / 2.5}
          overflow="hidden"
        >
          <AnimatedView style={wordmarkStyle}>
            <Wordmark width={WORDMARK} height={WORDMARK / 2.5} color={theme.uiNeutralPrimary.val} />
          </AnimatedView>
        </View>
        <AnimatedView
          position="absolute"
          inset={0}
          borderRadius={1.2 * UNIT}
          backgroundColor="uiNeutralPrimary"
          style={tileStyle}
        >
          {GLYPH.map(([x, y, w, h]) => (
            <View
              key={`${x}-${y}-${w}`}
              position="absolute"
              left={x * UNIT}
              top={y * UNIT}
              width={w * UNIT}
              height={h * UNIT}
              borderRadius={0.4 * UNIT}
              backgroundColor="backgroundSoft"
            />
          ))}
        </AnimatedView>
      </AnimatedView>
    </AnimatedView>
  );
}

const TILE = 96;
const UNIT = TILE / 18;
const GAP = 0.31 * TILE;
const WORDMARK = 1.15 * TILE;
const SHIFT = (GAP + WORDMARK) / 2;
const GLYPH = [
  [3, 3, 12, 2],
  [5, 8, 8, 2],
  [3, 3, 2, 3],
  [13, 3, 2, 3],
  [3, 13, 12, 2],
  [3, 12, 2, 3],
  [13, 12, 2, 3],
] as const;
