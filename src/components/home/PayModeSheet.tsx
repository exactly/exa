import React from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";

import { XStack, YStack } from "tamagui";

import { CalendarDays } from "../../generated/icons/CalendarDays";
import { ExternalLink } from "../../generated/icons/ExternalLink";
import { X } from "../../generated/icons/X";
import { Zap } from "../../generated/icons/Zap";
import { presentArticle } from "../../utils/intercom";
import reportError from "../../utils/reportError";
import useCardInstallments from "../../utils/useCardInstallments";
import Animation from "../shared/Animation";
import IconButton from "../shared/IconButton";
import ModalSheet, { Scroll } from "../shared/ModalSheet";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";

export default function PayModeSheet({ onClose, open }: { onClose: () => void; open: boolean }) {
  const { t } = useTranslation();
  const { max } = useCardInstallments();
  return (
    <ModalSheet open={open} onClose={onClose} disableDrag scrollsUnderInset>
      <Scroll>
        <YStack gap="s7" borderTopLeftRadius="r5" borderTopRightRadius="r5" backgroundColor="backgroundSoft">
          <YStack gap="s5" paddingTop="s5" paddingHorizontal="s5">
            <YStack gap="s4">
              <XStack justifyContent="space-between" alignItems="center" gap="s3">
                <Text emphasized headline flex={1}>
                  {t("Exa Card pay mode")}
                </Text>
                <IconButton icon={X} aria-label={t("Close")} onPress={onClose} />
              </XStack>
              <Text subHeadline secondary>
                {t("Change the pay mode before each purchase and pay how you want.")}
              </Text>
              <Animation name="mode" alignSelf="center" width="s12" height="s10" />
            </YStack>
            <YStack gap="s3_5">
              <YStack
                borderWidth={1}
                borderColor="borderNeutralSoft"
                borderRadius="r6"
                paddingTop="s4"
                paddingHorizontal="s4"
                paddingBottom="s4_5"
                alignItems="center"
                gap="s4"
              >
                <XStack
                  backgroundColor="cardDebitInteractive"
                  borderRadius="r_0"
                  height="s7"
                  alignItems="center"
                  justifyContent="center"
                  gap="s3"
                  paddingHorizontal="s4"
                  width="100%"
                >
                  <Zap size={20} color="cardDebitText" />
                  <Text subHeadline emphasized color="cardDebitText">
                    {t("Now")}
                  </Text>
                </XStack>
                <Text subHeadline secondary textAlign="center">
                  {t("Pay instantly using your available USDC.")}
                </Text>
              </YStack>
              <YStack
                borderWidth={1}
                borderColor="borderNeutralSoft"
                borderRadius="r6"
                paddingTop="s4"
                paddingHorizontal="s4"
                paddingBottom="s4_5"
                alignItems="center"
                gap="s4"
              >
                <XStack
                  backgroundColor="cardCreditInteractive"
                  borderRadius="r_0"
                  height="s7"
                  alignItems="center"
                  justifyContent="center"
                  gap="s3"
                  paddingHorizontal="s4"
                  width="100%"
                >
                  <CalendarDays size={20} color="cardCreditText" />
                  <Text subHeadline emphasized color="cardCreditText">
                    {t("Later")}
                  </Text>
                </XStack>
                <Text subHeadline secondary textAlign="center">
                  {t(
                    "Pay without selling your crypto. Use it as collateral to unlock a credit limit and split purchases into up to {{max}} installments.",
                    { max },
                  )}
                </Text>
              </YStack>
            </YStack>
          </YStack>
          <YStack gap="s5" paddingHorizontal="s4">
            <Button
              onPress={() => {
                presentArticle("9465994").catch(reportError);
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
