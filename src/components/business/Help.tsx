import React from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";

import { XStack } from "tamagui";

import { ChevronRight } from "../../generated/icons/ChevronRight";
import { presentCollection } from "../../utils/intercom";
import reportError from "../../utils/reportError";
import Text from "../shared/Text";

export default function Help() {
  const { t } = useTranslation();
  return (
    <Pressable
      role="button"
      style={{ alignSelf: "center" }}
      hitSlop={15}
      onPress={() => {
        presentCollection("19829680").catch(reportError);
      }}
    >
      <XStack alignItems="center" gap="s2">
        <Text emphasized footnote color="interactiveBaseBrandDefault">
          {t("Help center")}
        </Text>
        <ChevronRight size={16} color="interactiveBaseBrandDefault" />
      </XStack>
    </Pressable>
  );
}
