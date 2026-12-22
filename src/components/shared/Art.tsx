import React from "react";

import View, { type ViewProperties } from "./View";
import usePose from "../../utils/usePose";

export default function Art({ width = "100%", ...properties }: ViewProperties) {
  const pose = usePose();
  return (
    <View
      width={pose === "closed" ? 200 : pose ? 240 : width}
      aspectRatio={1}
      alignSelf="center"
      alignItems="center"
      justifyContent="center"
      {...properties}
    />
  );
}
