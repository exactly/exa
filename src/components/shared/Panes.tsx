import React, { use, useMemo, type ReactNode } from "react";
import { useWindowDimensions } from "react-native";

import { XStack } from "tamagui";

import View from "./View";
import useInsets, { InsetsContext } from "../../utils/useInsets";
import usePose from "../../utils/usePose";
import TabBarContext from "../context/TabBarContext";

export default function Panes({ children, side }: { children: ReactNode; side?: ReactNode }) {
  const pose = usePose();
  const { width } = useWindowDimensions();
  const insets = useInsets();
  const bottom = use(TabBarContext);
  const tall = pose === "tall";
  const split = !!side;
  const main = useMemo(() => (split ? { ...insets, right: 0 } : insets), [insets, split]);
  const aside = useMemo(
    () => ({ top: tall ? 0 : insets.top, bottom, left: 0, right: insets.right }),
    [bottom, insets, tall],
  );
  if (!pose) return children;
  return (
    <XStack flex={1}>
      <InsetsContext value={main}>
        <View width={split ? (tall ? 290 : width / 2) : "100%"}>{children}</View>
      </InsetsContext>
      {split && (
        <InsetsContext value={aside}>
          <View
            flex={1}
            marginTop={tall ? 0 : -insets.top}
            borderTopLeftRadius={tall ? "r6" : "r0"}
            overflow="hidden"
            backgroundColor="backgroundMild"
          >
            {side}
          </View>
        </InsetsContext>
      )}
    </XStack>
  );
}
