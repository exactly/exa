import React, { use, useState } from "react";
import type { NativeScrollEvent, NativeSyntheticEvent } from "react-native";

import View from "./View";
import useInsets, { useWindowInsets } from "../../utils/useInsets";
import usePose from "../../utils/usePose";
import TabBarContext from "../context/TabBarContext";

export default function useClock() {
  const { top } = useInsets();
  const { right } = useWindowInsets();
  const pose = usePose();
  const tab = use(TabBarContext) > 0;
  const [scrolled, setScrolled] = useState(false);
  if (pose !== "closed" || !tab) return;
  return {
    clock: (
      <View
        position="absolute"
        top={16 - top}
        {...(right > 0 ? { right: 18 } : { left: 18 })}
        width={60}
        height={146}
        borderRadius="r_0"
        borderWidth={1}
        borderColor="borderNeutralMild"
        backgroundColor="backgroundSoft"
        pointerEvents="none"
        transition={{ preset: "default", properties: "opacity" }}
        opacity={scrolled ? 1 : 0}
      />
    ),
    events: {
      scrollEventThrottle: 16,
      onScroll: ({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>) => {
        setScrolled(nativeEvent.contentOffset.y > 8);
      },
    },
  };
}
