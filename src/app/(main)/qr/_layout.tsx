import React from "react";

import { Redirect, Stack } from "expo-router";

import useBackgroundColor from "../../../utils/useBackgroundColor";
import useIsBusiness from "../../../utils/useIsBusiness";

export default function PaymentLayout() {
  useBackgroundColor();
  const business = useIsBusiness();
  if (business) return <Redirect href="/(main)/(home)" />;
  return (
    <Stack screenOptions={{ headerShown: false }}>
      <Stack.Screen name="index" />
      <Stack.Screen name="pay" />
      <Stack.Screen name="setup" />
    </Stack>
  );
}
