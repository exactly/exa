import React from "react";

import { Redirect, Stack } from "expo-router";

import useBackgroundColor from "../../../utils/useBackgroundColor";
import useIsBusiness from "../../../utils/useIsBusiness";
import usePose from "../../../utils/usePose";

export default function PaymentLayout() {
  useBackgroundColor();
  const business = useIsBusiness();
  const pose = usePose();
  if (business) return <Redirect href="/(main)/(home)" />;
  return (
    <Stack screenOptions={{ headerShown: false }}>
      <Stack.Screen name="index" />
      <Stack.Screen
        name="pay"
        options={pose ? { presentation: "transparentModal", animation: "slide_from_bottom" } : undefined}
      />
      <Stack.Screen name="setup" options={pose ? { presentation: "fullScreenModal" } : undefined} />
    </Stack>
  );
}
