import React from "react";
import { Trans, useTranslation } from "react-i18next";

import { XStack, YStack } from "tamagui";

import { Info } from "../../generated/icons/Info";
import openBrowser from "../../utils/openBrowser";
import reportError from "../../utils/reportError";
import Text from "../shared/Text";

export default function BridgeDisclaimer({ brief }: { brief?: boolean }) {
  const {
    i18n: { language },
  } = useTranslation();
  return (
    <XStack alignItems="center" gap={brief ? "s4" : "s3"}>
      <YStack flexShrink={0}>
        <Info size={16} color={brief ? "uiNeutralPrimary" : "uiInfoSecondary"} />
      </YStack>
      <YStack flex={1} flexShrink={1}>
        <Text color={brief ? "uiNeutralSecondary" : "uiNeutralPlaceholder"} caption2>
          <Trans
            i18nKey={
              brief
                ? "Service provided by <provider>Bridge</provider>, subject to <terms>Terms and Conditions</terms>. Exa Labs SAS does not custody fiat funds."
                : "The deposit services are provided by <provider>Bridge</provider> and are subject to <terms>Terms and Conditions</terms>. Exa Labs SAS does not custody fiat funds."
            }
            components={{
              provider: (
                <Text
                  role="link"
                  color="interactiveTextBrandDefault"
                  caption2
                  cursor="pointer"
                  onPress={() => {
                    openBrowser("https://www.bridge.xyz/").catch(reportError);
                  }}
                />
              ),
              terms: (
                <Text
                  role="link"
                  color="interactiveTextBrandDefault"
                  caption2
                  cursor="pointer"
                  onPress={() => {
                    openBrowser(
                      `https://help.exactly.app/${language.split("-", 1)[0] ?? "en"}/articles/13862897-bridge-terms-and-conditions`,
                    ).catch(reportError);
                  }}
                />
              ),
            }}
          />
        </Text>
      </YStack>
    </XStack>
  );
}
