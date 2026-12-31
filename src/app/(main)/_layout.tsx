import React, { useEffect } from "react";
import { Platform } from "react-native";

import { Stack } from "expo-router";

import { useQuery } from "@tanstack/react-query";

import AppSheet from "../../components/apps/AppSheet";
import Intro from "../../components/business/Intro";
import View from "../../components/shared/View";
import { enablePrompt } from "../../utils/onesignal";
import useBackgroundColor from "../../utils/useBackgroundColor";
import useBeginKYC from "../../utils/useBeginKYC";
import useEvents from "../../utils/useEvents";
import useIntents from "../../utils/useIntents";
import useIsBusiness from "../../utils/useIsBusiness";

import type { KYCStatus } from "../../utils/server";

export default function AppLayout() {
  const business = useIsBusiness();
  useBackgroundColor();
  useEvents();
  useIntents();
  const { mutate: beginKYC, isPending: beginning } = useBeginKYC();
  useEffect(() => {
    enablePrompt();
  }, []);
  const { data, isPending } = useQuery<KYCStatus>({ queryKey: ["kyc", "status"], enabled: business });
  if (business && isPending) {
    return (
      <View fullScreen justifyContent="center" alignItems="center" backgroundColor="backgroundSoft">
        {Platform.OS === "web" && React.createElement("div", { className: "spinner" })}
      </View>
    );
  }
  if (business && data && "code" in data && data.code === "not started")
    return <Intro beginKYC={beginKYC} beginning={beginning} />;
  return (
    <>
      <Stack screenOptions={{ headerShown: false }} />
      <AppSheet />
    </>
  );
}
