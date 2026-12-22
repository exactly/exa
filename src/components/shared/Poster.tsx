import React, { type ReactNode } from "react";
import { useWindowDimensions } from "react-native";

import { ScrollView, YStack } from "tamagui";

import Art from "./Art";
import SafeView from "./SafeView";
import View from "./View";
import { narrow, useWindowInsets } from "../../utils/useInsets";
import useKeyboard from "../../utils/useKeyboard";
import usePose, { useOpen } from "../../utils/usePose";

export default function Poster({
  children,
  compact = false,
  footer,
  gap,
  header,
  picture,
}: {
  children: ReactNode;
  compact?: boolean;
  footer: ReactNode;
  gap?: "s6";
  header?: ReactNode;
  picture: ReactNode;
}) {
  const open = useOpen();
  const pose = usePose();
  const wide = pose === "wide";
  const window = useWindowDimensions();
  const keyboard = useKeyboard();
  const { top, bottom, left, right } = useWindowInsets();
  if (!open) {
    const closed = pose === "closed";
    const raised = closed && keyboard > 0;
    return (
      <SafeView fullScreen keyboard>
        <View gap="s4_5" fullScreen padded>
          {header ? <View alignItems="flex-start">{header}</View> : null}
          <ScrollView flex={1}>
            <YStack flex={1} padding="s4" paddingVertical={raised ? "s0" : "s4"} gap={gap} justifyContent="center">
              {raised ? null : (
                <Art width={compact ? "70%" : undefined} {...(closed && compact && { maxWidth: 144, maxHeight: 144 })}>
                  {picture}
                </Art>
              )}
              {children}
            </YStack>
          </ScrollView>
          {footer}
        </View>
      </SafeView>
    );
  }
  return (
    <View fullScreen flexDirection={wide ? "row" : "column"} backgroundColor="backgroundSoft">
      <View
        display={wide || !keyboard ? "flex" : "none"}
        {...(wide ? { width: window.width / 2, paddingLeft: left } : { height: window.height / 2, paddingTop: top })}
        alignItems="center"
        justifyContent="center"
        backgroundColor="interactiveBaseBrandSoftDefault"
      >
        <View width={wide ? 360 : 320} aspectRatio={1} alignItems="center" justifyContent="center">
          {picture}
        </View>
      </View>
      <View
        flex={1}
        paddingRight={right}
        paddingTop={wide || keyboard ? top : 0}
        paddingBottom={keyboard || bottom}
        alignItems="center"
      >
        <View flex={1} width="100%" maxWidth={narrow} padding="s5" gap="s5">
          <ScrollView
            flex={1}
            showsVerticalScrollIndicator={false}
            contentContainerStyle={{ flexGrow: 1, justifyContent: "center" }}
          >
            {children}
          </ScrollView>
          {footer}
        </View>
      </View>
      {header ? (
        <View position="absolute" top={top + 12} left={left + 16}>
          {header}
        </View>
      ) : null}
    </View>
  );
}
