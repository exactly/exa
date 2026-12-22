import React, { type Ref } from "react";

import { ScrollView, type GetProps } from "tamagui";

import useClock from "./useClock";
import useInsets from "../../utils/useInsets";

export default function InsetScroll({
  contentContainerStyle,
  ...properties
}: GetProps<typeof ScrollView> & { ref?: Ref<ScrollView> }) {
  const { left, right } = useInsets();
  const covered = useClock();
  return (
    <>
      <ScrollView
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ paddingLeft: left, paddingRight: right, ...(contentContainerStyle as object) }}
        {...covered?.events}
        {...properties}
      />
      {covered?.clock}
    </>
  );
}
