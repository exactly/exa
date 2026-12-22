import React from "react";

import { getTokens } from "tamagui";

import Bleed from "./Bleed";
import View, { type ViewProperties } from "./View";
import { useCorner } from "../../utils/useInsets";

export default function Band({ children, pad = "s4", ...properties }: ViewProperties & { pad?: "s0" | "s4" | "s6" }) {
  const { left, right } = useCorner();
  const padding = getTokens().space[pad].val;
  return (
    <View backgroundColor="backgroundSoft" paddingLeft={padding + left} paddingRight={padding + right} {...properties}>
      <Bleed />
      {children}
    </View>
  );
}
