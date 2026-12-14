import React from "react";
import { Pressable } from "react-native";

import { XStack } from "tamagui";

import { ChevronRight } from "../../generated/icons/ChevronRight";
import { presentArticle } from "../../utils/intercom";
import reportError from "../../utils/reportError";
import Text from "../shared/Text";

export default function Article({ id, label, center }: { center?: boolean; id: string; label: string }) {
  return (
    <Pressable
      role="link"
      style={{ alignSelf: center ? "center" : "flex-start" }}
      hitSlop={15}
      onPress={() => {
        presentArticle(id).catch(reportError);
      }}
    >
      <XStack alignItems="center" gap="s2">
        <Text emphasized footnote color="interactiveBaseBrandDefault">
          {label}
        </Text>
        <ChevronRight size={16} color="interactiveBaseBrandDefault" />
      </XStack>
    </Pressable>
  );
}
