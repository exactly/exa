import React, { use, type ReactNode } from "react";

import { ScrollView, useWindowDimensions, YStack } from "tamagui";

import { Scroll } from "./ModalSheet";
import View from "./View";
import useInsets from "../../utils/useInsets";
import SheetContext from "../context/SheetContext";

export default function Hero({
  children,
  picture,
  ratio = 1,
}: {
  children: ReactNode;
  picture: ReactNode;
  ratio?: number;
}) {
  const { height } = useWindowDimensions();
  const { top } = useInsets();
  const sheet = use(SheetContext);
  return (
    <YStack flexGrow={1} flexShrink={1} {...(sheet && { maxHeight: height - top, paddingTop: "s5" })}>
      <View flexGrow={1} />
      <View width="100%" aspectRatio={ratio} flexShrink={1} alignSelf="center">
        {picture}
      </View>
      <View flexGrow={1} flexShrink={0} maxHeight="100%">
        {sheet ? (
          <Scroll>{children}</Scroll>
        ) : (
          <ScrollView contentContainerStyle={{ flexGrow: 1 }}>{children}</ScrollView>
        )}
      </View>
    </YStack>
  );
}
