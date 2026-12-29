import React, { useMemo } from "react";

import { LinearGradient } from "expo-linear-gradient";

import { getTokens, ScrollView, styled, useTheme } from "tamagui";

import SafeView from "./SafeView";
import useInsets from "../../utils/useInsets";

export default function GradientScrollView({
  children,
  variant = "neutral",
  stickyHeader = false,
}: {
  children: React.ReactNode;
  stickyHeader?: boolean;
  variant?: "error" | "info" | "neutral" | "success";
}) {
  const theme = useTheme();
  const insets = useInsets();
  const config = VARIANTS[variant];
  const gradientColors = useMemo((): [string, string] => {
    const [mainColor, secondaryColor] = config.gradientColors;
    const main = theme[mainColor as keyof typeof theme];
    const secondary = theme[secondaryColor as keyof typeof theme];
    if (!main || !secondary) return [theme.backgroundStrong.val, theme.backgroundSoft.val];
    return [String(main.val), String(secondary.val)];
  }, [theme, config.gradientColors]);
  return (
    <SafeView fullScreen backgroundColor={config.backgroundColor} paddingBottom="s0">
      <StyledGradient
        locations={[0.5, 1]}
        position="absolute"
        top="s0"
        left="s0"
        right="s0"
        height={220}
        opacity={config.gradientOpacity}
        colors={gradientColors}
      />
      <ScrollView
        paddingTop="s4"
        paddingHorizontal="s4"
        showsVerticalScrollIndicator={false}
        stickyHeaderIndices={stickyHeader ? [0] : undefined}
        stickyHeaderHiddenOnScroll={stickyHeader}
        contentContainerStyle={{
          flexGrow: 1,
          flexDirection: "column",
          justifyContent: "space-between",
          gap: "s4_5",
          paddingBottom: insets.bottom + getTokens().space.s4.val,
        }}
      >
        {children}
      </ScrollView>
    </SafeView>
  );
}

const StyledGradient = styled(LinearGradient, {});

const VARIANTS = {
  error: {
    backgroundColor: "backgroundSoft",
    textColor: "uiErrorPrimary",
    gradientColors: ["uiErrorSecondary", "backgroundSoft"] as const,
    gradientOpacity: 0.2,
  },
  success: {
    backgroundColor: "backgroundSoft",
    textColor: "uiSuccessPrimary",
    gradientColors: ["uiSuccessSecondary", "backgroundSoft"] as const,
    gradientOpacity: 0.2,
  },
  info: {
    backgroundColor: "backgroundSoft",
    textColor: "uiInfoPrimary",
    gradientColors: ["uiInfoSecondary", "backgroundSoft"] as const,
    gradientOpacity: 0.2,
  },
  neutral: {
    backgroundColor: "backgroundSoft",
    textColor: "uiNeutralPrimary",
    gradientColors: ["backgroundStrong", "backgroundSoft"] as const,
    gradientOpacity: 0.8,
  },
} as const;
