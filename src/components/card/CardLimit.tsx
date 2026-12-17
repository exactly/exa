import React, { useRef } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";

import { YStack } from "tamagui";

import OnHidden from "./OnHidden";
import { Headset } from "../../generated/icons/Headset";
import ModalSheet from "../shared/ModalSheet";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";

export default function CardLimit({ open, onClose }: { onClose: () => void; open: boolean }) {
  const { t } = useTranslation();
  const messageRef = useRef<null | string>(null);
  return (
    <ModalSheet open={open} onClose={onClose}>
      <YStack gap="s7" borderTopLeftRadius="r5" borderTopRightRadius="r5" backgroundColor="backgroundSoft">
        <YStack gap="s4" paddingTop="s5" paddingHorizontal="s5">
          <Text emphasized headline>
            {t("Want more Exa Cards?")}
          </Text>
          <Text subHeadline secondary>
            {t("Your account has all the cards it includes. If you need more, support can review your account.")}
          </Text>
        </YStack>
        <YStack gap="s4" paddingHorizontal="s4" paddingBottom="s5">
          <Button
            primary
            width="100%"
            onPress={() => {
              messageRef.current = t("Hi! I’d like more Exa Cards. Could you review my account?");
              onClose();
            }}
          >
            <Button.Text>{t("Contact support")}</Button.Text>
            <Button.Icon>
              <Headset />
            </Button.Icon>
          </Button>
          <Pressable onPress={onClose}>
            <Text emphasized footnote color="interactiveBaseBrandDefault" alignSelf="center">
              {t("Close")}
            </Text>
          </Pressable>
        </YStack>
      </YStack>
      <OnHidden message={messageRef} />
    </ModalSheet>
  );
}
