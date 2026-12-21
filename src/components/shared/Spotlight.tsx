import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Modal, Platform, Pressable, StatusBar, StyleSheet, useWindowDimensions } from "react-native";
import SVG, { Defs, Mask, Rect } from "react-native-svg";

import { Theme, useThemeName, View, YStack, type TamaguiElement } from "tamagui";

import { useQuery } from "@tanstack/react-query";

export default function Spotlight({
  children,
  label,
  onDismiss,
  onPress,
  targetRef,
}: {
  children: React.ReactNode;
  label: string;
  onDismiss: () => void;
  onPress?: () => void;
  targetRef: React.RefObject<null | TamaguiElement>;
}) {
  const { t } = useTranslation();
  const theme = useThemeName();
  const { data: lock } = useQuery<number>({ queryKey: ["lock"] });
  const { width: screenWidth, height: windowHeight } = useWindowDimensions();
  const statusBarHeight = Platform.OS === "android" ? (StatusBar.currentHeight ?? 0) : 0;
  const screenHeight = windowHeight + statusBarHeight;
  const [target, setTarget] = useState<{ height: number; width: number; x: number; y: number }>();
  useEffect(() => {
    let attempts = 0;
    let previous: undefined | { height: number; width: number; x: number; y: number };
    const id = setInterval(() => {
      if (++attempts > 40) {
        clearInterval(id);
        return;
      }
      targetRef.current?.measureInWindow((x, y, width, height) => {
        const valid = width > 0 && height > 0 && y >= 0 && y + height <= screenHeight;
        if (valid && previous?.x === x && previous.y === y && previous.width === width && previous.height === height) {
          clearInterval(id);
          setTarget({ x, y, width, height });
          return;
        }
        previous = valid ? { x, y, width, height } : undefined;
      });
    }, 120);
    return () => clearInterval(id);
  }, [screenHeight, targetRef]);
  if (!target || lock) return null;
  const cutout = {
    x: target.x - 8,
    y: target.y - 8 + statusBarHeight,
    width: target.width + 16,
    height: target.height + 16,
  };
  const cutoutRadius = cutout.height / 2;
  const tooltipTop = cutout.y + cutout.height + 12;
  const tooltipLeft = Math.max(16, Math.min(cutout.x + cutout.width / 2 - 100, screenWidth - 216));
  const arrowLeft = cutout.x + cutout.width / 2 - tooltipLeft - 6;
  const backdrop = (
    <SVG width={screenWidth} height={screenHeight}>
      <Defs>
        <Mask id="cutout">
          <Rect width={screenWidth} height={screenHeight} fill="white" />
          <Rect
            transform={[{ translateX: cutout.x }, { translateY: cutout.y }]}
            width={cutout.width}
            height={cutout.height}
            rx={cutoutRadius}
            fill="black"
          />
        </Mask>
      </Defs>
      <Rect width={screenWidth} height={screenHeight} fill="rgba(0,0,0,0.56)" mask="url(#cutout)" />
      <Rect
        transform={[{ translateX: cutout.x }, { translateY: cutout.y }]}
        width={cutout.width}
        height={cutout.height}
        rx={cutoutRadius}
        fill="none"
        stroke="white"
        strokeWidth={2}
      />
    </SVG>
  );
  return (
    <Modal transparent visible animationType="fade" statusBarTranslucent onRequestClose={onDismiss}>
      <Pressable style={StyleSheet.absoluteFill} aria-label={t("Dismiss")} onPress={onDismiss}>
        {backdrop}
      </Pressable>
      <Pressable
        aria-label={label}
        style={[
          styles.cutoutPress,
          { top: cutout.y, left: cutout.x, width: cutout.width, height: cutout.height, borderRadius: cutoutRadius },
        ]}
        onPress={() => {
          onPress?.();
          onDismiss();
        }}
      />
      <Theme name={theme === "dark" ? "light" : null}>
        <YStack
          position="absolute"
          top={tooltipTop}
          left={tooltipLeft}
          width={200}
          backgroundColor="backgroundSoft"
          borderRadius="r3"
          padding="s4"
          shadowColor="uiNeutralSecondary"
          shadowOffset={{ width: 0, height: 2 }}
          shadowOpacity={0.15}
          shadowRadius="s3"
          onPress={() => {
            onPress?.();
            onDismiss();
          }}
        >
          <View
            position="absolute"
            top={-6}
            left={arrowLeft}
            width="s3_5"
            height="s3_5"
            backgroundColor="backgroundSoft"
            borderRadius="r1"
            transform={[{ rotate: "45deg" }]}
          />
          {children}
        </YStack>
      </Theme>
    </Modal>
  );
}

const styles = StyleSheet.create({ cutoutPress: { position: "absolute" } });
