import React, { type ReactNode } from "react";
import { useWindowDimensions } from "react-native";

import { getTokens, View } from "tamagui";

import { InsetsContext, narrow, useWindowInsets } from "../../utils/useInsets";
import useKeyboard from "../../utils/useKeyboard";
import { useWindowPose } from "../../utils/usePose";

export default function Panel({
  backgroundColor = "backgroundSoft",
  children,
  docked = false,
  flexGrow = 1,
  onDismiss,
}: {
  backgroundColor?: "backgroundMild" | "backgroundSoft" | "black";
  children: ReactNode;
  docked?: boolean;
  flexGrow?: number;
  onDismiss?: () => void;
}) {
  const { width, height } = useWindowDimensions();
  const { top, left, right } = useWindowInsets();
  const pose = useWindowPose();
  const raised = useKeyboard();
  const keyboard = docked && pose !== "tall" ? 0 : raised;
  const { space } = getTokens();
  const gap = space.s3_5.val;
  const offset = docked ? 0 : top; // a sheet starts below the top inset
  return (
    <View
      height={docked || flexGrow || pose === "tall" ? height - offset : undefined}
      maxHeight={height - offset}
      alignItems="center"
      justifyContent={pose === "tall" ? "center" : "flex-end"}
      paddingTop={
        docked && pose === "tall" && !keyboard ? height * 0.46 : Math.max(top, onDismiss ? space.s8.val : gap) - offset
      }
      paddingBottom={keyboard + gap}
      paddingLeft={(pose === "wide" ? width / 2 : left) + gap}
      paddingRight={right + gap}
    >
      {onDismiss && <View position="absolute" top={0} left={0} right={0} bottom={0} onPress={onDismiss} />}
      <InsetsContext value={onDismiss ? handled : flush}>
        <View
          width="100%"
          {...(!docked && { maxWidth: narrow })}
          flexGrow={flexGrow}
          flexShrink={1}
          borderRadius="r6"
          overflow="hidden"
          backgroundColor={backgroundColor}
        >
          {children}
        </View>
      </InsetsContext>
    </View>
  );
}

const flush = { top: 0, right: 0, bottom: 0, left: 0 };
const handled = { ...flush, top: 40 };
