import React from "react";
import { Platform } from "react-native";

import View, { type ViewProperties } from "./View";
import useInsets from "../../utils/useInsets";

export default function Bleed(properties: ViewProperties) {
  const { left, right } = useInsets();
  if (Platform.OS === "web" || left + right === 0) return null;
  return (
    <View
      position="absolute"
      top={0}
      bottom={0}
      left={-left}
      right={-right}
      backgroundColor="backgroundSoft"
      {...properties}
    />
  );
}
