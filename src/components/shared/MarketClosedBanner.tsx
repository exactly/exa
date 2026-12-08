import React from "react";
import { Trans } from "react-i18next";
import { Keyboard } from "react-native";
import { FadeIn, FadeOut } from "react-native-reanimated";

import AnimatedView from "./AnimatedView";
import Text from "./Text";
import { TriangleAlert } from "../../generated/icons/TriangleAlert";
import { presentArticle } from "../../utils/intercom";
import reportError from "../../utils/reportError";

export default function MarketClosedBanner({ open }: { open: boolean }) {
  if (!open) return null;
  return (
    <AnimatedView
      entering={FadeIn}
      exiting={FadeOut}
      flexDirection="row"
      gap="s3"
      alignItems="flex-start"
      backgroundColor="interactiveBaseWarningSoftDefault"
      borderRadius="r3"
      paddingHorizontal="s4"
      paddingVertical="s3"
    >
      <TriangleAlert size={16} color="uiWarningSecondary" y={1} style={{ flexShrink: 0 }} />
      <Text caption color="uiWarningSecondary" flex={1}>
        <Trans
          i18nKey="The stock market is closed. This price is set by token trading and may not match the stock’s last close or its price when the market reopens.<learn> Learn more about tokenized stocks.</learn>"
          components={{
            learn: (
              <Text
                role="link"
                caption
                color="uiNeutralPrimary"
                cursor="pointer"
                onPress={() => {
                  Keyboard.dismiss();
                  presentArticle("17155255").catch(reportError);
                }}
              />
            ),
          }}
        />
      </Text>
    </AnimatedView>
  );
}
