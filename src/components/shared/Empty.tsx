import React, { type ReactElement } from "react";

import { YStack } from "tamagui";

import Text from "./Text";
import View from "./View";
import usePose from "../../utils/usePose";

export default function Empty({
  description,
  picture,
  title,
}: {
  description: string;
  picture: ReactElement;
  title: string;
}) {
  const pose = usePose();
  const wide = pose === "wide";
  return (
    <View fullScreen padding="s5" alignItems="center" justifyContent="center" backgroundColor="backgroundSoft">
      <YStack
        gap="s6"
        alignItems="center"
        justifyContent="center"
        {...(wide && { flexDirection: "row", width: "100%" })}
      >
        <View width={wide ? "45%" : pose === "tall" ? 320 : pose ? 220 : "100%"}>{picture}</View>
        <YStack alignItems="center" justifyContent="center" gap="s6" {...(wide && { width: "55%", flexShrink: 1 })}>
          <Text emphasized title color="interactiveTextBrandDefault" textAlign="center">
            {title}
          </Text>
          <Text footnote secondary textAlign="center">
            {description}
          </Text>
        </YStack>
      </YStack>
    </View>
  );
}
