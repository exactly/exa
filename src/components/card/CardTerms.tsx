import React, { type ReactNode } from "react";
import { Trans } from "react-i18next";
import { Pressable } from "react-native";

import { YStack } from "tamagui";

import { presentArticle } from "../../utils/intercom";
import openBrowser from "../../utils/openBrowser";
import reportError from "../../utils/reportError";
import Text from "../shared/Text";

export default function CardTerms({ children }: { children: ReactNode }) {
  return (
    <YStack gap="s4_5">
      <YStack gap="s4">
        <Pressable
          onPress={() => {
            presentArticle("10707672").catch(reportError);
          }}
        >
          <Text color="uiNeutralPlaceholder" footnote textAlign="center">
            <Trans
              i18nKey="By continuing, you accept both the notice below and the <terms>Terms and Conditions</terms> of the Exa Card."
              components={{ terms: <Text color="interactiveTextBrandDefault" footnote /> }}
            />
          </Text>
        </Pressable>
        {children}
      </YStack>
      <Text color="interactiveOnDisabled" caption>
        <Trans
          i18nKey="The Exa Card is issued by Third National pursuant to a license from Visa. Any credit issued by <protocol>Exactly Protocol</protocol> subject to its separate terms and conditions. Third National is not a party to any agreement with <protocol>Exactly Protocol</protocol> and is not responsible for any funding or credit arrangement between user and <protocol>Exactly Protocol</protocol>."
          components={{
            protocol: (
              <Text
                role="link"
                cursor="pointer"
                caption
                color="interactiveOnDisabled"
                textDecorationLine="underline"
                onPress={() => {
                  openBrowser("https://exact.ly/").catch(reportError);
                }}
              />
            ),
          }}
        />
      </Text>
    </YStack>
  );
}
