import React, { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Platform, useColorScheme } from "react-native";

import { Stack } from "expo-router";

import { useIsMutating, useQuery } from "@tanstack/react-query";

import Intro from "../../components/business/Intro";
import { actions, payMode } from "../../components/home/widgets";
import { availabilityOptions } from "../../components/qr/RateSheet";
import View from "../../components/shared/View";
import { enablePrompt } from "../../utils/onesignal";
import reportError from "../../utils/reportError";
import useBackgroundColor from "../../utils/useBackgroundColor";
import useBeginKYC from "../../utils/useBeginKYC";
import useEvents from "../../utils/useEvents";
import useIntents from "../../utils/useIntents";
import useIsBusiness from "../../utils/useIsBusiness";
import useTimeZone from "../../utils/useTimeZone";

import type { CardDetails, KYCStatus } from "../../utils/server";

export default function AppLayout() {
  const business = useIsBusiness();
  useBackgroundColor();
  useEvents();
  useIntents();
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const { data: pay, isPending: loading } = useQuery({ ...availabilityOptions(useTimeZone()), enabled: false });
  const { data: card, dataUpdatedAt } = useQuery<CardDetails>({ queryKey: ["card", "details"], enabled: false });
  const changing = useIsMutating({ mutationKey: ["card", "mode"] }) > 0;
  const scheme = useColorScheme();
  const available = !business && !!pay && (pay.available || pay.step !== undefined);
  const unknown = !business && loading;
  const mode = card?.mode;
  useEffect(() => {
    if (unknown) return;
    try {
      actions.updateSnapshot({
        card: t("Card"),
        deposit: t("Deposit"),
        send: t("Send", { context: "home" }),
        ...(available && { qr: t("Pay with QR") }),
      });
    } catch (error) {
      reportError(error);
    }
  }, [available, scheme, t, unknown]);
  useEffect(() => {
    if (card === undefined || changing) return;
    try {
      payMode.updateSnapshot(
        mode === undefined
          ? { title: t("Exa Card pay mode") }
          : {
              mode,
              title: mode > 0 ? t("Pay Later") : t("Pay Now"),
              updated: t("Updated {{time}}", {
                time: new Date(dataUpdatedAt).toLocaleString(language, {
                  day: "numeric",
                  hour: "numeric",
                  minute: "2-digit",
                  month: "short",
                }),
              }),
              ...(mode > 0 && { installments: t("in {{count}} payments", { count: mode }) }),
            },
      );
    } catch (error) {
      reportError(error);
    }
  }, [card, changing, dataUpdatedAt, language, mode, scheme, t]);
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
  return <Stack screenOptions={{ headerShown: false }} />;
}
