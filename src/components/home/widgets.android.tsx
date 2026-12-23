import React from "react";

import { Box, Column, Image, Row, Spacer, Text } from "@expo/ui/jetpack-compose"; // cspell:ignore jetpack
import {
  background,
  cornerRadius,
  fillMaxHeight,
  fillMaxSize,
  height,
  openURL,
  padding,
  size,
  width,
} from "@expo/ui/jetpack-compose/modifiers";
import { createWidget } from "expo-widgets";

import type { Actions, PayMode } from "./widgets";

export const actions = createWidget<Actions>(
  "QuickActions",
  /* istanbul ignore next */ (properties, { colorScheme, widgetSize }) => {
    "widget";
    const { card = "Card", deposit = "Deposit", qr, send = "Send" } = properties;
    const dark = colorScheme === "dark";
    const items = [
      ...(qr ? [{ icon: "widget_qr", label: qr, title: "QR", url: "exactly:///qr/setup" }] : []),
      { icon: "widget_deposit", label: deposit, title: deposit, url: "exactly:///add-funds" },
      { icon: "widget_send", label: send, title: send, url: "exactly:///send-funds" },
      { icon: "widget_card", label: card, title: card, url: "exactly:///card" },
    ];
    const space = (widgetSize?.width ?? 320) - 16;
    const visible = items.slice(0, Math.max(1, Math.floor(space / 60)));
    const labeled = (widgetSize?.height ?? 84) >= 72;
    const circle = Math.max(32, Math.min(60, (widgetSize?.height ?? 84) - (labeled ? 36 : 12)));
    return (
      <Row
        verticalAlignment="center"
        horizontalArrangement="center"
        modifiers={[fillMaxSize(), background(dark ? "#171918" : "#FBFDFC"), cornerRadius(24)]}
      >
        {visible.map(({ icon, label, title, url }, index) => (
          <Column
            key={url}
            horizontalAlignment="center"
            verticalArrangement="center"
            modifiers={[width(space / visible.length), fillMaxHeight(), openURL(url)]}
          >
            <Box
              contentAlignment="center"
              modifiers={[
                size(circle, circle),
                background(index === 0 ? "#12A594" : dark ? "#0D2D2A" : "#E0F8F3"),
                cornerRadius(circle / 2),
              ]}
            >
              <Image
                source={{ uri: icon }}
                tint={index === 0 ? (dark ? "#0D2D2A" : "#E0F8F3") : dark ? "#12A594" : "#008573"}
                contentDescription={label}
                modifiers={[size(24, 24)]}
              />
            </Box>
            {labeled ? (
              <Column horizontalAlignment="center">
                <Spacer modifiers={[height(circle < 60 ? 4 : 8)]} />
                <Text color={dark ? "#ECEEED" : "#1A211E"} maxLines={1} style={{ fontSize: 13, fontWeight: "500" }}>
                  {title}
                </Text>
              </Column>
            ) : null}
          </Column>
        ))}
      </Row>
    );
  },
);

export const payMode = createWidget<PayMode>(
  "PayMode",
  /* istanbul ignore next */ (properties, { colorScheme, widgetSize }) => {
    "widget";
    const { installments, mode, title = "Exa Card pay mode", updated } = properties;
    const dark = colorScheme === "dark";
    const color = mode === undefined ? (dark ? "#ECEEED" : "#1A211E") : mode > 0 ? "#FEFCFE" : "#EBF5FF";
    return (
      <Box
        modifiers={[
          fillMaxSize(),
          background(mode === undefined ? (dark ? "#171918" : "#FBFDFC") : mode > 0 ? "#8E4EC6" : "#2775CA"),
          cornerRadius(24),
          openURL("exactly:///"),
          padding(16, 16, 8, 16),
        ]}
      >
        {(widgetSize?.height ?? 160) < 130 ? null : (
          <Image
            source={{ uri: mode === undefined ? "widget_card" : mode > 0 ? "widget_later" : "widget_now" }}
            tint={color}
            modifiers={[size(28, 28)]}
          />
        )}
        <Column verticalArrangement="bottom" modifiers={[fillMaxSize()]}>
          <Text color={color} maxLines={3} style={{ fontSize: mode === undefined ? 17 : 20, fontWeight: "700" }}>
            {title}
          </Text>
          {installments ? (
            <Text color={color} maxLines={1} style={{ fontSize: 15, fontWeight: "500" }}>
              {installments}
            </Text>
          ) : null}
          {updated ? (
            <Text color={color} maxLines={2} style={{ fontSize: 10 }}>
              {updated}
            </Text>
          ) : null}
        </Column>
      </Box>
    );
  },
);
