import React from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";

import { YStack } from "tamagui";

import ModalSheet from "../shared/ModalSheet";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";

import type { Snowflake } from "../../generated/icons/Snowflake";

export default function ConfirmSheet({
  danger = false,
  description,
  icon: Icon,
  label,
  onClose,
  onConfirm,
  open,
  title,
}: {
  danger?: boolean;
  description: string;
  icon: typeof Snowflake;
  label: string;
  onClose: () => void;
  onConfirm: () => void;
  open: boolean;
  title: string;
}) {
  const { t } = useTranslation();
  return (
    <ModalSheet open={open} onClose={onClose}>
      <YStack gap="s7" borderTopLeftRadius="r5" borderTopRightRadius="r5" backgroundColor="backgroundSoft">
        <YStack gap="s4" paddingTop="s5" paddingHorizontal="s5">
          <Text emphasized headline>
            {title}
          </Text>
          <Text subHeadline secondary>
            {description}
          </Text>
        </YStack>
        <YStack gap="s4" paddingHorizontal="s4">
          <Button primary={!danger} danger={danger} onPress={onConfirm}>
            <Button.Text>{label}</Button.Text>
            <Button.Icon>
              <Icon />
            </Button.Icon>
          </Button>
          <Pressable onPress={onClose}>
            <Text emphasized footnote color="interactiveBaseBrandDefault" alignSelf="center">
              {t("Cancel")}
            </Text>
          </Pressable>
        </YStack>
      </YStack>
    </ModalSheet>
  );
}
