import React, { useEffect, useState } from "react";

import { Stack, usePathname } from "expo-router";

import { startNewTrace } from "@sentry/browser";
import { spanToJSON, startInactiveSpan, type Span } from "@sentry/react-native";

import SendTraceContext from "../../../components/context/SendTraceContext";
import queryClient from "../../../utils/queryClient";
import useBackgroundColor from "../../../utils/useBackgroundColor";

export default function SendFundsLayout() {
  useBackgroundColor();
  const pathname = usePathname();
  const [trace] = useState<{ busy?: boolean; closed?: boolean; root?: Span; screen?: Span }>({});
  useEffect(() => {
    const [section, screen = "index"] = pathname.split("/").filter(Boolean);
    if (section !== "send-funds") return;
    const kind = sends.has(screen) ? "send" : banks.has(screen) ? "offramp" : undefined;
    trace.screen?.end();
    trace.screen = undefined;
    if (!trace.busy && trace.root?.isRecording() && spanToJSON(trace.root).op !== kind) {
      if (!spanToJSON(trace.root).status) trace.root.setStatus({ code: 2, message: "cancelled" });
      trace.root.end();
    }
    if (!kind) return;
    if (!trace.root?.isRecording()) {
      trace.root = startNewTrace(() =>
        startInactiveSpan({
          name: kind,
          op: kind,
          attributes:
            kind === "send"
              ? { "send.mode": queryClient.getQueryData(["settings", "advanced-mode"]) ? "advanced" : "basic" }
              : undefined,
        }),
      );
    }
    trace.root.setAttribute(`${kind}.screen`, screen);
    trace.screen = startInactiveSpan({ name: `${kind}.${screen}`, op: `${kind}.screen`, parentSpan: trace.root });
  }, [pathname, trace]);
  useEffect(
    () => () => {
      trace.closed = true;
      trace.screen?.end();
      if (trace.busy || !trace.root?.isRecording()) return;
      if (!spanToJSON(trace.root).status) trace.root.setStatus({ code: 2, message: "cancelled" });
      trace.root.end();
    },
    [trace],
  );
  return (
    <SendTraceContext value={trace}>
      <Stack screenOptions={{ headerShown: false }}>
        <Stack.Screen name="index" />
        <Stack.Screen name="receiver" />
        <Stack.Screen name="onboard" />
        <Stack.Screen name="welcome" />
        <Stack.Screen name="kyc" />
        <Stack.Screen name="status" />
        <Stack.Screen name="recipients" />
        <Stack.Screen name="new-recipient" />
        <Stack.Screen name="send-amount" />
        <Stack.Screen name="review" />
        <Stack.Screen name="qr" />
        <Stack.Screen name="asset" />
        <Stack.Screen name="amount" />
        <Stack.Screen name="confirm" />
      </Stack>
    </SendTraceContext>
  );
}

const sends = new Set(["receiver", "qr", "asset", "amount", "confirm"]);
const banks = new Set(["recipients", "new-recipient", "edit-recipient", "send-amount", "review"]);
