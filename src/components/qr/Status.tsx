import React from "react";
import { useTranslation } from "react-i18next";
import Animated, { FadeIn } from "react-native-reanimated";

import { getTokens, XStack, YStack } from "tamagui";

import { X } from "../../generated/icons/X";
import AssetLogo from "../shared/AssetLogo";
import GradientScrollView from "../shared/GradientScrollView";
import IconButton from "../shared/IconButton";
import Text from "../shared/Text";
import Tile from "../shared/Tile";
import useCascade from "../shared/useCascade";
import View from "../shared/View";

export default function Status({
  amount,
  children,
  description,
  onClose,
  title,
  usdc,
  variant,
}: {
  amount?: string;
  children?: React.ReactNode;
  description?: string;
  onClose?: () => void;
  title: React.ReactNode;
  usdc?: string;
  variant: "error" | "pending" | "success";
}) {
  const cascade = useCascade();
  const { t } = useTranslation();
  return (
    <GradientScrollView variant={variant === "pending" ? "neutral" : variant}>
      <View flex={1}>
        <YStack gap="s7" paddingBottom="s9">
          <View height="s5" alignItems="flex-start">
            {onClose && (
              <Animated.View entering={FadeIn}>
                <IconButton icon={X} aria-label={t("Close")} onPress={onClose} />
              </Animated.View>
            )}
          </View>
          <XStack justifyContent="center" alignItems="center" {...cascade(0)}>
            <Tile tone={variant} />
          </XStack>
          <YStack gap="s4" alignItems="center">
            <Text headline primary textAlign="center" {...cascade(1)}>
              {title}
            </Text>
            {amount && (
              <Text title emphasized primary {...cascade(2)}>
                {amount}
              </Text>
            )}
            {usdc && (
              <XStack gap="s2" alignItems="center" {...cascade(3)}>
                <AssetLogo symbol="USDC" width={getTokens().space.s4.val} height={getTokens().space.s4.val} />
                <Text footnote color="uiNeutralSecondary">
                  {usdc}
                </Text>
              </XStack>
            )}
            {description && (
              <Text subHeadline secondary textAlign="center" {...cascade(4)}>
                {description}
              </Text>
            )}
          </YStack>
        </YStack>
        <YStack flex={1} justifyContent="flex-end" alignItems="center" gap="s4" {...cascade(5)}>
          {children}
        </YStack>
      </View>
    </GradientScrollView>
  );
}
