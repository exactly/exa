import React from "react";
import { useTranslation } from "react-i18next";

import { YStack } from "tamagui";

import verifyIdentity from "../../assets/images/verify-identity.webp";
import { Headset } from "../../generated/icons/Headset";
import { newMessage } from "../../utils/intercom";
import reportError from "../../utils/reportError";
import Art from "../shared/Art";
import Image from "../shared/Image";
import ModalSheet, { Inset, ScrollView } from "../shared/ModalSheet";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

export default function VerificationFailure({ open, onClose }: { onClose: () => void; open: boolean }) {
  const { t } = useTranslation();
  return (
    <ModalSheet open={open} onClose={onClose} backgroundColor="backgroundMild" scrollsUnderInset>
      <SafeView paddingTop="s0" fullScreen>
        <ScrollView maxHeight="web:100vh">
          <View fullScreen flex={1}>
            <YStack flex={1} paddingHorizontal="s4" paddingTop="s4">
              <YStack flex={1} justifyContent="center" gap="s4">
                <Art>
                  <Image
                    source={verifyIdentity}
                    contentFit="contain"
                    width="100%"
                    height="100%"
                    paddingHorizontal="s8"
                  />
                </Art>
              </YStack>
              <YStack gap="s4_5">
                <Text emphasized textAlign="center" color="interactiveTextBrandDefault" title>
                  {t("We couldn’t verify your identity")}
                </Text>
                <Text color="uiNeutralPlaceholder" footnote textAlign="center">
                  {t("This may be due to missing or incorrect information. Please contact support to resolve it.")}
                </Text>
                <Button
                  primary
                  width="100%"
                  onPress={() => {
                    newMessage(t("My identity verification failed. Can you help me?")).catch(reportError);
                  }}
                >
                  <Button.Text>{t("Contact support")}</Button.Text>
                  <Button.Icon>
                    <Headset />
                  </Button.Icon>
                </Button>
              </YStack>
            </YStack>
          </View>
          <Inset />
        </ScrollView>
      </SafeView>
    </ModalSheet>
  );
}
