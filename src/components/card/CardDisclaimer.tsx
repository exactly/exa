import React from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native";

import { ScrollView, YStack } from "tamagui";

import CardTerms from "./CardTerms";
import exaCardBlob from "../../assets/images/exa-card-blob.svg";
import exaCard from "../../assets/images/exa-card.svg";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { X } from "../../generated/icons/X";
import IconButton from "../shared/IconButton";
import ModalSheet, { Inset } from "../shared/ModalSheet";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import ThemedSvg from "../shared/ThemedSvg";
import View from "../shared/View";

export default function CardDisclaimer({
  open,
  onClose,
  onActionPress,
}: {
  onActionPress: () => void;
  onClose: () => void;
  open: boolean;
}) {
  const { t } = useTranslation();
  return (
    <ModalSheet open={open} onClose={onClose} backgroundColor="backgroundMild" scrollsUnderInset>
      <SafeView paddingTop="s0" fullScreen borderTopLeftRadius="r4" borderTopRightRadius="r4">
        <View position="absolute" top="s5" right="s5" zIndex={100_000}>
          <IconButton icon={X} size={25} color="uiNeutralSecondary" aria-label={t("Close")} onPress={onClose} />
        </View>
        <ScrollView maxHeight="web:100vh">
          <View fullScreen flex={1}>
            <YStack flex={1} paddingHorizontal="s4" paddingTop="s4" gap="s6">
              <YStack flex={1} justifyContent="center" gap="s4">
                <View width="100%" aspectRatio={1} justifyContent="center" alignItems="center" position="relative">
                  <View width="100%" height="100%">
                    <ThemedSvg xml={exaCardBlob} width="100%" height="100%" />
                  </View>
                  <View width="100%" height="100%" style={StyleSheet.absoluteFill}>
                    <ThemedSvg xml={exaCard} width="100%" height="100%" />
                  </View>
                </View>
                <Text emphasized textAlign="center" color="interactiveTextBrandDefault" title>
                  {t("Activate your new Exa Card")}
                </Text>
              </YStack>
              <CardTerms>
                <Button primary width="100%" onPress={onActionPress}>
                  <Button.Text>{t("Accept and enable card")}</Button.Text>
                  <Button.Icon>
                    <ArrowRight />
                  </Button.Icon>
                </Button>
              </CardTerms>
            </YStack>
          </View>
          <Inset />
        </ScrollView>
      </SafeView>
    </ModalSheet>
  );
}
