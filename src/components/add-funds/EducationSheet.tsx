import React from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";

import { YStack } from "tamagui";

import { ThumbsUp } from "../../generated/icons/ThumbsUp";
import { presentArticle } from "../../utils/intercom";
import reportError from "../../utils/reportError";
import ModalSheet, { Inset, ScrollView } from "../shared/ModalSheet";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";

export default function EducationSheet({
  article,
  children,
  onClose,
  open,
  title,
}: {
  article: string;
  children: React.ReactNode;
  onClose: () => void;
  open: boolean;
  title: string;
}) {
  const { t } = useTranslation();
  return (
    <ModalSheet open={open} onClose={onClose} scrollsUnderInset>
      <ScrollView showsVerticalScrollIndicator={false}>
        <SafeView backgroundColor="backgroundSoft" paddingHorizontal="s5" paddingTop="s7">
          <YStack gap="s5">
            <Text emphasized primary headline>
              {title}
            </Text>
            {children}
            <YStack gap="s4">
              <Button primary width="100%" onPress={onClose}>
                <Button.Text>{t("Got it!")}</Button.Text>
                <Button.Icon>
                  <ThumbsUp />
                </Button.Icon>
              </Button>
              <Pressable
                onPress={() => {
                  presentArticle(article).catch(reportError);
                }}
              >
                <Text emphasized footnote color="uiBrandSecondary" centered>
                  {t("Learn more")}
                </Text>
              </Pressable>
            </YStack>
          </YStack>
        </SafeView>
        <Inset />
      </ScrollView>
    </ModalSheet>
  );
}
