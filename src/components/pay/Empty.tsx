import React from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native";

import { useIsFocused } from "expo-router";

import { YStack } from "tamagui";

import exaCardBlob from "../../assets/images/exa-card-blob.svg";
import exaCard from "../../assets/images/exa-card.svg";
import Animation from "../shared/Animation";
import Text from "../shared/Text";
import ThemedSvg from "../shared/ThemedSvg";
import View from "../shared/View";

export default function Empty() {
  const { t } = useTranslation();
  const focused = useIsFocused();
  return (
    <View fullScreen padding="s5" alignItems="center" justifyContent="center" backgroundColor="backgroundSoft">
      <YStack gap="s6" alignItems="center" justifyContent="center">
        <Animation
          name="empty"
          paused={!focused}
          width="70%"
          aspectRatio={1}
          fallback={
            <View width="100%" aspectRatio={1} justifyContent="center" alignItems="center" position="relative">
              <View style={StyleSheet.absoluteFill}>
                <ThemedSvg xml={exaCardBlob} width="100%" height="100%" />
              </View>
              <View style={StyleSheet.absoluteFill}>
                <ThemedSvg xml={exaCard} width="100%" height="100%" />
              </View>
            </View>
          }
        />
        <YStack alignItems="center" justifyContent="center" gap="s6">
          <Text emphasized title color="interactiveTextBrandDefault" textAlign="center">
            {t("No payments pending")}
          </Text>
          <Text footnote secondary textAlign="center">
            {t("You’re all caught up! Start using your card in Pay Later mode to see payments listed here.")}
          </Text>
        </YStack>
      </YStack>
    </View>
  );
}
