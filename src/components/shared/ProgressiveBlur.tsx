import MaskedView from "@react-native-masked-view/masked-view";
import React, { type ComponentRef, type RefObject } from "react";
import { Platform, StyleSheet, type View as NativeView } from "react-native";

import { BlurView } from "expo-blur";
import { LinearGradient } from "expo-linear-gradient";

import { useTheme } from "tamagui";

import View from "./View";

const radii = [0.5, 1, 2, 4, 8, 16, 32];
const intensities = [2, 4, 8, 14, 22, 32];

export default function ProgressiveBlur({
  height,
  color,
  target,
}: {
  color: "backgroundMild" | "backgroundSoft";
  height: number;
  target?: RefObject<ComponentRef<typeof NativeView> | null>;
}) {
  const theme = useTheme();
  const tint = (alpha: number) =>
    `${theme[color].val}${Math.round(alpha * 0.4 * 255)
      .toString(16)
      .padStart(2, "0")}`;
  return (
    <View position="absolute" left="s0" right="s0" bottom="s0" height={height} pointerEvents="none">
      {Platform.OS === "web"
        ? radii.map((radius, index) => {
            const step = 100 / radii.length;
            const mask = `linear-gradient(to bottom, transparent ${index * step}%, black ${(index + 1) * step}%, black ${(index + 2) * step}%, transparent ${(index + 3) * step}%)`;
            return React.createElement("div", {
              key: radius,
              className: "blur-layer",
              style: {
                position: "absolute",
                inset: 0,
                backdropFilter: `blur(${radius}px)`,
                WebkitBackdropFilter: `blur(${radius}px)`,
                maskImage: mask,
                WebkitMaskImage: mask,
              },
            });
          })
        : intensities.map((intensity, index) => (
            // @ts-expect-error -- masked-view types predate react native 0.89
            <MaskedView
              key={intensity}
              style={StyleSheet.absoluteFill}
              maskElement={
                <LinearGradient
                  colors={["transparent", "black"]}
                  locations={[index / (intensities.length + 1), (index + 2) / (intensities.length + 1)]}
                  style={StyleSheet.absoluteFill}
                />
              }
            >
              <BlurView
                intensity={intensity}
                blurTarget={target}
                blurMethod="dimezisBlurViewSdk31Plus" // cspell:ignore dimezis
                style={StyleSheet.absoluteFill}
              />
            </MaskedView>
          ))}
      <LinearGradient
        colors={[
          tint(0),
          tint(0.05),
          tint(0.16),
          tint(0.32),
          tint(0.5),
          tint(0.68),
          tint(0.82),
          tint(0.92),
          tint(0.97),
        ]}
        testID="blur-tint"
        style={StyleSheet.absoluteFill}
      />
    </View>
  );
}
