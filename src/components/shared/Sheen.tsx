import React, { use, type ComponentProps } from "react";
import { StyleSheet } from "react-native";
import { useAnimatedStyle, type SharedValue } from "react-native-reanimated";

import { LinearGradient } from "expo-linear-gradient";

import { useTheme } from "tamagui";

import AnimatedView from "./AnimatedView";
import View from "./View";
import OutcomeContext from "../context/OutcomeContext";

export default function Sheen({
  backdrop = "backgroundMild",
  children,
  ...properties
}: ComponentProps<typeof View> & { backdrop?: "backgroundMild" | "backgroundSoft" }) {
  const outcome = use(OutcomeContext);
  return (
    <View {...properties}>
      {children}
      {outcome?.working && (
        <View position="absolute" inset={0} overflow="hidden" pointerEvents="none">
          <Band backdrop={backdrop} elapsed={outcome.elapsed} />
        </View>
      )}
    </View>
  );
}

function Band({ backdrop, elapsed }: { backdrop: "backgroundMild" | "backgroundSoft"; elapsed: SharedValue<number> }) {
  const color = useTheme()[backdrop].val;
  const sweep = useAnimatedStyle(
    /* istanbul ignore next */ () => ({
      transform: [{ translateX: elapsed.value < 470 ? -92 : (((elapsed.value - 470) % 1700) / 1000) * 480 - 92 }],
    }),
  );
  return (
    <AnimatedView position="absolute" top={0} bottom={0} left={0} width={92} style={sweep}>
      <LinearGradient
        colors={[`${color}00`, `${color}a6`, `${color}00`]}
        start={{ x: 0, y: 0.5 }}
        end={{ x: 1, y: 0.5 }}
        style={StyleSheet.absoluteFill}
      />
    </AnimatedView>
  );
}
