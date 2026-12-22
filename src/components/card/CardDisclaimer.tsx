import React from "react";
import { Trans, useTranslation } from "react-i18next";
import { Pressable, StyleSheet } from "react-native";

import { YStack } from "tamagui";

import exaCardBlob from "../../assets/images/exa-card-blob.svg";
import exaCard from "../../assets/images/exa-card.svg";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { X } from "../../generated/icons/X";
import { presentArticle } from "../../utils/intercom";
import openBrowser from "../../utils/openBrowser";
import reportError from "../../utils/reportError";
import usePose from "../../utils/usePose";
import Art from "../shared/Art";
import IconButton from "../shared/IconButton";
import ModalSheet, { Inset, ScrollView } from "../shared/ModalSheet";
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
  const pose = usePose();
  return (
    <ModalSheet
      open={open}
      onClose={onClose}
      heightPercent={pose ? undefined : 100}
      backgroundColor="backgroundMild"
      scrollsUnderInset
    >
      <SafeView paddingTop="s0" fullScreen>
        <View position="absolute" top="s5" right="s5" zIndex={100_000}>
          <IconButton icon={X} size={25} color="uiNeutralSecondary" aria-label={t("Close")} onPress={onClose} />
        </View>
        <ScrollView maxHeight="web:100vh">
          <View fullScreen flex={1}>
            <YStack flex={1} paddingHorizontal="s4" paddingTop="s4" gap="s6">
              <YStack flex={1} justifyContent="center" gap="s4">
                <Art position="relative">
                  <View width="100%" height="100%">
                    <ThemedSvg xml={exaCardBlob} width="100%" height="100%" />
                  </View>
                  <View width="100%" height="100%" style={StyleSheet.absoluteFill}>
                    <ThemedSvg xml={exaCard} width="100%" height="100%" />
                  </View>
                </Art>
                <Text emphasized textAlign="center" color="interactiveTextBrandDefault" title>
                  {t("Activate your new Exa Card")}
                </Text>
              </YStack>
              <YStack gap="s4_5">
                <YStack gap="s4">
                  <Pressable
                    onPress={() => {
                      presentArticle("10707672").catch(reportError);
                    }}
                  >
                    <Text color="uiNeutralPlaceholder" footnote textAlign="center">
                      <Trans
                        i18nKey="By continuing, you accept both the notice below and the <terms>Terms and Conditions</terms> of the Exa Card."
                        components={{
                          terms: <Text color="interactiveTextBrandDefault" footnote />,
                        }}
                      />
                    </Text>
                  </Pressable>
                  <Button primary width="100%" onPress={onActionPress}>
                    <Button.Text>{t("Accept and enable card")}</Button.Text>
                    <Button.Icon>
                      <ArrowRight />
                    </Button.Icon>
                  </Button>
                </YStack>
                <Text color="interactiveOnDisabled" caption>
                  <Trans
                    i18nKey="The Exa Card is issued by Third National pursuant to a license from Visa. Any credit issued by <protocol>Exactly Protocol</protocol> subject to its separate terms and conditions. Third National is not a party to any agreement with <protocol>Exactly Protocol</protocol> and is not responsible for any funding or credit arrangement between user and <protocol>Exactly Protocol</protocol>."
                    components={{
                      protocol: (
                        <Text
                          role="link"
                          cursor="pointer"
                          caption
                          color="interactiveOnDisabled"
                          textDecorationLine="underline"
                          onPress={() => {
                            openBrowser("https://exact.ly/").catch(reportError);
                          }}
                        />
                      ),
                    }}
                  />
                </Text>
              </YStack>
            </YStack>
          </View>
          <Inset />
        </ScrollView>
      </SafeView>
    </ModalSheet>
  );
}
