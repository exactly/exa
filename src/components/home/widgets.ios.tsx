import React from "react";

import { AccessoryWidgetBackground, HStack, Image, Link, Spacer, Text, VStack, ZStack } from "@expo/ui/swift-ui";
import {
  accessibilityLabel,
  background,
  containerBackground,
  contentShape,
  font,
  foregroundStyle,
  frame,
  lineLimit,
  minimumScaleFactor,
  opacity,
  padding,
  shapes,
  widgetURL,
} from "@expo/ui/swift-ui/modifiers";
import { createWidget } from "expo-widgets";

import type { Actions, PayMode } from "./widgets";

export const actions = createWidget<Actions>(
  "QuickActions",
  /* istanbul ignore next */ (properties, { colorScheme, widgetContentMargins, widgetFamily, widgetRenderingMode }) => {
    "widget";
    const { card = "Card", deposit = "Deposit", qr, send = "Send" } = properties;
    const items = [
      ...(qr ? [{ icon: "qrcode" as const, label: qr, title: "QR", url: "exactly:///qr/setup" }] : []),
      { icon: "arrow.down.to.line" as const, label: deposit, title: deposit, url: "exactly:///add-funds" },
      { icon: "arrow.up.right" as const, label: send, title: send, url: "exactly:///send-funds" },
      { icon: "creditcard" as const, label: card, title: card, url: "exactly:///card" }, // cspell:ignore creditcard
    ];
    if (widgetFamily === "accessoryCircular") {
      return (
        <ZStack
          modifiers={[
            containerBackground("clear", "widget"),
            widgetURL(qr ? "exactly:///qr/setup" : "exactly:///send-funds"),
            accessibilityLabel(qr ?? send),
          ]}
        >
          <AccessoryWidgetBackground />
          <Image systemName={qr ? "qrcode" : "arrow.up.right"} size={24} />
        </ZStack>
      );
    }
    const dark = colorScheme === "dark";
    const full = widgetRenderingMode === undefined || widgetRenderingMode === "fullColor";
    return (
      <HStack
        spacing={0}
        modifiers={[
          ...(widgetContentMargins ? [] : [padding({ all: 16 })]),
          containerBackground(dark ? "#171918" : "#FBFDFC", "widget"),
        ]}
      >
        {items.map(({ icon, label, title, url }, index) => {
          const primary = full && index === 0;
          return (
            <Link key={url} destination={url} modifiers={[accessibilityLabel(label)]}>
              <VStack
                spacing={8}
                modifiers={[frame({ maxWidth: Infinity, maxHeight: Infinity }), contentShape(shapes.rectangle())]}
              >
                <Image
                  systemName={icon}
                  size={24}
                  color={primary ? (dark ? "#0D2D2A" : "#E0F8F3") : dark ? "#12A594" : "#008573"}
                  modifiers={[
                    frame({ width: 60, height: 60 }),
                    background(
                      full ? (primary ? "#12A594" : dark ? "#0D2D2A" : "#E0F8F3") : "#FFFFFF26",
                      shapes.circle(),
                    ),
                  ]}
                />
                <Text
                  modifiers={[
                    font({ size: 13, weight: "medium" }),
                    foregroundStyle(dark ? "#ECEEED" : "#1A211E"),
                    lineLimit(1),
                    minimumScaleFactor(0.7),
                  ]}
                >
                  {title}
                </Text>
              </VStack>
            </Link>
          );
        })}
      </HStack>
    );
  },
  {},
);

export const payMode = createWidget<PayMode>(
  "PayMode",
  /* istanbul ignore next */ (properties, { colorScheme, widgetContentMargins, widgetFamily }) => {
    "widget";
    const { installments, mode, title = "Exa Card pay mode", updated } = properties;
    const icon = mode === undefined ? "creditcard" : mode > 0 ? "calendar" : "bolt.fill";
    if (widgetFamily === "accessoryInline") return <Text modifiers={[widgetURL("exactly:///")]}>{title}</Text>;
    if (widgetFamily === "accessoryCircular") {
      return (
        <ZStack
          modifiers={[
            containerBackground("clear", "widget"),
            widgetURL("exactly:///"),
            accessibilityLabel(installments ? `${title} ${installments}` : title),
          ]}
        >
          <AccessoryWidgetBackground />
          <Image systemName={icon} size={24} />
        </ZStack>
      );
    }
    if (widgetFamily === "accessoryRectangular") {
      return (
        <HStack spacing={8} modifiers={[containerBackground("clear", "widget"), widgetURL("exactly:///")]}>
          <Image systemName={icon} size={24} />
          <VStack alignment="leading" spacing={2}>
            <Text modifiers={[font({ size: 16, weight: "semibold" }), lineLimit(2), minimumScaleFactor(0.7)]}>
              {title}
            </Text>
            {installments ? <Text modifiers={[font({ size: 13 }), lineLimit(1)]}>{installments}</Text> : null}
          </VStack>
          <Spacer />
        </HStack>
      );
    }
    const dark = colorScheme === "dark";
    const color = mode === undefined ? (dark ? "#ECEEED" : "#1A211E") : mode > 0 ? "#FEFCFE" : "#EBF5FF";
    const container = mode === undefined ? (dark ? "#171918" : "#FBFDFC") : mode > 0 ? "#8E4EC6" : "#2775CA";
    return (
      <VStack
        alignment="leading"
        spacing={2}
        modifiers={[
          frame({ maxWidth: Infinity, maxHeight: Infinity, alignment: "leading" }),
          foregroundStyle(color),
          ...(widgetContentMargins ? [] : [padding({ all: 16 }), background(container)]),
          containerBackground(container, "widget"),
          widgetURL("exactly:///"),
        ]}
      >
        <Image systemName={icon} size={28} color={color} />
        <Spacer />
        <Text modifiers={[font({ size: 20, weight: "bold" }), lineLimit(2), minimumScaleFactor(0.7)]}>{title}</Text>
        {installments ? (
          <Text modifiers={[font({ size: 15, weight: "medium" }), lineLimit(1)]}>{installments}</Text>
        ) : null}
        {updated ? (
          <Text modifiers={[font({ size: 11 }), opacity(0.8), lineLimit(1), minimumScaleFactor(0.7)]}>{updated}</Text>
        ) : null}
      </VStack>
    );
  },
  {},
);
