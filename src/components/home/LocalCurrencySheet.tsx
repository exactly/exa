import React from "react";
import { useTranslation } from "react-i18next";

import { YStack } from "tamagui";

import { AlertTriangle } from "../../generated/icons/AlertTriangle";
import { X } from "../../generated/icons/X";
import Animation from "../shared/Animation";
import IconButton from "../shared/IconButton";
import ModalSheet from "../shared/ModalSheet";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

export default function LocalCurrencySheet({ open, onClose }: { onClose: () => void; open: boolean }) {
  const { t } = useTranslation();
  return (
    <ModalSheet open={open} onClose={onClose} queued>
      <SafeView paddingTop="s0" borderTopLeftRadius="r4" borderTopRightRadius="r4" backgroundColor="backgroundSoft">
        <View padded gap="s4">
          <IconButton
            alignSelf="flex-end"
            icon={X}
            color="uiNeutralSecondary"
            aria-label={t("Close")}
            onPress={onClose}
          />
          <YStack alignItems="center" gap="s5">
            <Animation
              name="warning"
              width="s9"
              height="s9"
              margin={-8}
              fallback={<AlertTriangle size={48} color="interactiveOnBaseWarningSoft" strokeWidth={2} />}
            />
            <Text emphasized title centered>
              {t("Always pay in local currency")}
            </Text>
            <Text callout secondary centered>
              {t(
                "When a terminal asks whether to pay in dollars or in local currency, choose local currency. Paying in dollars lets the merchant’s bank set its own exchange rate, which can cost up to 18% more.",
              )}
            </Text>
          </YStack>
          <Button primary onPress={onClose}>
            <Button.Text>{t("Got it!")}</Button.Text>
          </Button>
        </View>
      </SafeView>
    </ModalSheet>
  );
}
