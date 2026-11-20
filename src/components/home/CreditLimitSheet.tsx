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

export default function CreditLimitSheet({ onClose, open }: { onClose: () => void; open: boolean }) {
  const { t } = useTranslation();
  return (
    <ModalSheet open={open} onClose={onClose} disableDrag scrollsUnderInset>
      <Scroll>
        <YStack gap="s7" borderTopLeftRadius="r5" borderTopRightRadius="r5" backgroundColor="backgroundSoft">
          <YStack gap="s4" paddingTop="s5" paddingHorizontal="s5">
            <YStack gap="s4">
              <XStack justifyContent="space-between" alignItems="center" gap="s3">
                <Text emphasized headline flex={1}>
                  {t("Credit limit")}
                </Text>
                <IconButton icon={X} aria-label={t("Close")} onPress={onClose} />
              </XStack>
              <YStack gap="s4">
                <Text subHeadline secondary>
                  <Trans
                    i18nKey="The maximum amount you can spend using <highlight>Pay Later</highlight>. It’s based on the value of your collateral assets on {{chain}} and updates as their value changes."
                    values={{ chain: chain.name }}
                    components={{ highlight: <Text subHeadline emphasized color="cardCreditInteractive" /> }}
                  />
                </Text>
                <Text subHeadline secondary>
                  {t(
                    "Each asset has a different borrowing power, so $100 in USDC gives you more credit than $100 in OP.",
                  )}
                </Text>
                <Text subHeadline secondary>
                  {t(
                    "Your limit adds up the borrowing power of each collateral asset on {{chain}}. Deposits on other networks don’t count toward it. Any outstanding Pay Later balance also reduces your available credit limit.",
                    { chain: chain.name },
                  )}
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
