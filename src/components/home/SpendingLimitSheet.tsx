import React from "react";
import { Trans, useTranslation } from "react-i18next";
import { Pressable } from "react-native";

import { XStack, YStack } from "tamagui";

import chain from "@exactly/common/generated/chain";

import { ExternalLink } from "../../generated/icons/ExternalLink";
import { X } from "../../generated/icons/X";
import { presentArticle } from "../../utils/intercom";
import reportError from "../../utils/reportError";
import IconButton from "../shared/IconButton";
import ModalSheet, { Scroll } from "../shared/ModalSheet";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";

export default function SpendingLimitSheet({ onClose, open }: { onClose: () => void; open: boolean }) {
  const { t } = useTranslation();
  return (
    <ModalSheet open={open} onClose={onClose} disableDrag scrollsUnderInset>
      <Scroll>
        <YStack gap="s7" borderTopLeftRadius="r5" borderTopRightRadius="r5" backgroundColor="backgroundSoft">
          <YStack gap="s4" paddingTop="s5" paddingHorizontal="s5">
            <YStack gap="s4">
              <XStack justifyContent="space-between" alignItems="center" gap="s3">
                <Text emphasized headline flex={1}>
                  {t("Spending limit")}
                </Text>
                <IconButton icon={X} aria-label={t("Close")} onPress={onClose} />
              </XStack>
              <YStack gap="s4">
                <Text subHeadline secondary>
                  <Trans
                    i18nKey="The maximum amount you can spend using <highlight>Pay Now</highlight>. Each purchase is deducted from your USDC balance on {{chain}} immediately."
                    values={{ chain: chain.name }}
                    components={{ highlight: <Text subHeadline emphasized color="cardDebitInteractive" /> }}
                  />
                </Text>
                <Text subHeadline secondary>
                  {t("Other assets and USDC on other networks don’t count toward this limit.")}
                </Text>
                <Text subHeadline secondary>
                  {t("Any outstanding Pay Later balance also reduces your available spending limit.")}
                </Text>
              </YStack>
            </YStack>
          </YStack>
          <YStack gap="s5" paddingHorizontal="s4">
            <Button
              onPress={() => {
                presentArticle("9922633").catch(reportError);
              }}
              primary
              width="100%"
            >
              <Button.Text>{t("Learn more")}</Button.Text>
              <Button.Icon>
                <ExternalLink />
              </Button.Icon>
            </Button>
            <Pressable onPress={onClose}>
              <Text emphasized footnote color="interactiveBaseBrandDefault" alignSelf="center">
                {t("Close")}
              </Text>
            </Pressable>
          </YStack>
        </YStack>
      </Scroll>
    </ModalSheet>
  );
}
