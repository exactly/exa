import React, { memo, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Platform } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";

import { useTheme, XStack, YStack } from "tamagui";

import { ChevronRight } from "../../generated/icons/ChevronRight";
import Text from "../shared/Text";

import type { Benefit } from "./BenefitsSection";

type BenefitCardProperties = {
  benefit: Benefit;
  onPress: () => void;
};

export default memo(function BenefitCard({ benefit, onPress }: BenefitCardProperties) {
  const { t } = useTranslation();
  const { uiNeutralPrimary } = useTheme();
  const BenefitLogo = benefit.logo;
  const tap = useMemo(() => Gesture.Tap().runOnJS(true).onEnd(onPress), [onPress]);
  return (
    <GestureDetector gesture={tap}>
      <YStack
        borderRadius="r4"
        borderWidth={1}
        borderColor="borderNeutralSoft"
        backgroundColor="backgroundSoft"
        padding="s4"
        height={160}
        justifyContent="space-between"
        cursor="pointer"
        overflow="hidden"
        role="button"
        tabIndex={0}
        accessible={false}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          onPress();
        }}
      >
        <benefit.Background />
        <YStack gap="s3_5" maxWidth="60%">
          <XStack alignItems="center" gap="s2">
            <BenefitLogo width={20} height={20} color={uiNeutralPrimary.val} />
            <Text
              subHeadline
              secondary
              numberOfLines={1}
              {...(Platform.OS === "ios" && { lineHeight: "fit" })}
              adjustsFontSizeToFit
              flexShrink={1}
            >
              {t(benefit.partner)}
            </Text>
          </XStack>
          <Text
            emphasized
            title2
            numberOfLines={2}
            {...(Platform.OS === "ios" && { lineHeight: "fit" })}
            adjustsFontSizeToFit
          >
            {t(benefit.title)}
          </Text>
        </YStack>
        <XStack justifyContent="space-between">
          <XStack alignItems="center" gap="s1">
            <Text emphasized footnote color="interactiveBaseBrandDefault">
              {benefit.linkText ? t(benefit.linkText) : t("Get now")}
            </Text>
            <ChevronRight color="interactiveBaseBrandDefault" size={16} />
          </XStack>
        </XStack>
      </YStack>
    </GestureDetector>
  );
});
