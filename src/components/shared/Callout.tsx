import type React from "react";

import { XStack, type ColorTokens } from "tamagui";

import View from "./View";

export default function Callout({
  background,
  children,
  icon,
}: {
  background: ColorTokens;
  children: React.ReactNode;
  icon: React.ReactElement;
}) {
  return (
    <XStack
      backgroundColor={background}
      borderRadius="r5"
      paddingHorizontal="s4"
      paddingVertical="s3_5"
      gap="s4"
      alignItems="flex-start"
    >
      <View>{icon}</View>
      <XStack flex={1}>{children}</XStack>
    </XStack>
  );
}
