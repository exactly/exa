import React from "react";
import { Trans, useTranslation } from "react-i18next";

import { XStack, YStack } from "tamagui";

import { Info } from "../../generated/icons/Info";
import openBrowser from "../../utils/openBrowser";
import reportError from "../../utils/reportError";
import Text from "../shared/Text";

export default function MantecaDisclaimer({ brief, offramp }: { brief?: boolean; offramp?: boolean }) {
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
                ? "Service provided by <provider>Manteca</provider> (Sixalime SAS), subject to <terms>Terms and Conditions</terms>. Exa Labs SAS does not custody fiat funds."
                : offramp
                  ? "The fiat withdrawal services are provided by <provider>Manteca</provider> (Sixalime SAS) and are subject to <terms>Terms and Conditions</terms>. Exa Labs SAS does not custody fiat funds."
                  : "The fiat deposit services are provided by <provider>Manteca</provider> (Sixalime SAS) and are subject to <terms>Terms and Conditions</terms>. Exa Labs SAS does not custody fiat funds."
            }
            components={{
              provider: (
                <Text
                  role="link"
                  color="interactiveTextBrandDefault"
                  caption2
                  cursor="pointer"
                  onPress={() => {
                    openBrowser("https://manteca.dev/").catch(reportError);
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
                      `https://help.exactly.app/${language.split("-")[0] ?? "en"}/articles/13616694-fiat-on-ramp-terms-and-conditions`,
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
