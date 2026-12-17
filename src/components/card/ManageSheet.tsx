import React from "react";
import { useTranslation } from "react-i18next";

import { Separator, XStack, YStack } from "tamagui";

import { CreditCard } from "../../generated/icons/CreditCard";
import { Hash } from "../../generated/icons/Hash";
import { Trash2 } from "../../generated/icons/Trash2";
import { X } from "../../generated/icons/X";
import IconButton from "../shared/IconButton";
import ModalSheet from "../shared/ModalSheet";
import Text from "../shared/Text";
import View from "../shared/View";

export default function ManageSheet({
  displayName,
  lastFour,
  onClose,
  onDelete,
  onPIN,
  open,
}: {
  displayName?: string;
  lastFour?: string;
  onClose: () => void;
  onDelete: () => void;
  onPIN: () => void;
  open: boolean;
}) {
  const { t } = useTranslation();
  return (
    <ModalSheet open={open} onClose={onClose}>
      <YStack
        borderTopLeftRadius="r5"
        borderTopRightRadius="r5"
        backgroundColor="backgroundSoft"
        padding="s5"
        paddingBottom="s7"
        gap="s4"
      >
        <XStack alignItems="center" gap="s4">
          <View
            width="s9"
            height="s9"
            borderRadius="r3"
            backgroundColor="backgroundMild"
            alignItems="center"
            justifyContent="center"
          >
            <CreditCard size={24} color="interactiveBaseBrandDefault" />
          </View>
          <YStack flex={1} gap="s1">
            {displayName && (
              <Text headline emphasized numberOfLines={1}>
                {displayName}
              </Text>
            )}
            {lastFour && (
              <Text subHeadline secondary mono>
                {`•••• ${lastFour}`}
              </Text>
            )}
          </YStack>
          <IconButton icon={X} aria-label={t("Close")} onPress={onClose} />
        </XStack>
        <Separator borderColor="borderNeutralSoft" />
        <XStack role="button" alignItems="center" gap="s3" paddingVertical="s3" cursor="pointer" onPress={onPIN}>
          <Hash size={24} color="interactiveBaseBrandDefault" />
          <Text subHeadline color="uiNeutralPrimary">
            {t("View PIN")}
          </Text>
        </XStack>
        <Separator borderColor="borderNeutralSoft" />
        <XStack role="button" alignItems="center" gap="s3" paddingVertical="s3" cursor="pointer" onPress={onDelete}>
          <Trash2 size={24} color="uiErrorSecondary" />
          <Text subHeadline color="uiNeutralPrimary">
            {t("Delete card")}
          </Text>
        </XStack>
      </YStack>
    </ModalSheet>
  );
}
