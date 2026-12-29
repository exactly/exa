import React from "react";

import {
  AccessoryWidgetBackground,
  Button,
  HStack,
  Image,
  Link,
  Spacer,
  Text,
  VStack,
  ZStack,
} from "@expo/ui/swift-ui";
import {
  accessibilityHidden,
  accessibilityLabel,
  background,
  buttonStyle,
  containerBackground,
  contentShape,
  font,
  foregroundStyle,
  frame,
  invalidatableContent,
  lineLimit,
  minimumScaleFactor,
  multilineTextAlignment,
  opacity,
  padding,
  shapes,
  widgetURL,
} from "@expo/ui/swift-ui/modifiers";
import { createWidget } from "expo-widgets";

import translations from "./widgetLabels";

import type { Actions, PayMode, Scan } from "./widgets"; // cspell:ignore invalidatable

export const actions = createWidget<Actions>(
  "QuickActions",
  /* istanbul ignore next */ ({ labels, qr }, { colorScheme, widgetContentMargins, widgetRenderingMode }) => {
    "widget";
    const { card, deposit, scan, send } =
      labels[new Intl.DateTimeFormat().resolvedOptions().locale.slice(0, 2)] ?? labels.en;
    const dark = colorScheme === "dark";
    const items = [
      ...(qr ? [{ icon: "qrcode" as const, label: scan, title: "QR", url: "exactly:///qr/setup" }] : []),
      { icon: "arrow.down.to.line" as const, label: deposit, url: "exactly:///add-funds" },
      { icon: "arrow.up.right" as const, label: send, url: "exactly:///send-funds" },
      { icon: "creditcard" as const, label: card, url: "exactly:///card" }, // cspell:ignore creditcard
    ];
    const full = widgetRenderingMode === "fullColor";
    return (
      <HStack
        spacing={0}
        modifiers={[
          ...(widgetContentMargins ? [] : [padding({ all: 16 })]),
          containerBackground(dark ? "#171918" : "#FBFDFC", "widget"),
        ]}
      >
        {items.map(({ icon, label, title = label, url }, index) => {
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
  { labels: translations },
);

export const scan = createWidget<Scan>(
  "PayWithQR",
  /* istanbul ignore next */ ({ labels }, { widgetContentMargins, widgetFamily }) => {
    "widget";
    const { scan: title } = labels[new Intl.DateTimeFormat().resolvedOptions().locale.slice(0, 2)] ?? labels.en;
    if (widgetFamily === "accessoryCircular") {
      return (
        <ZStack
          modifiers={[
            containerBackground("clear", "widget"),
            widgetURL("exactly:///qr/setup"),
            accessibilityLabel(title),
          ]}
        >
          <AccessoryWidgetBackground />
          <Image systemName="qrcode" size={24} />
        </ZStack>
      );
    }
    return (
      <VStack
        alignment="leading"
        spacing={0}
        modifiers={[
          frame({ maxWidth: Infinity, maxHeight: Infinity, alignment: "leading" }),
          ...(widgetContentMargins ? [] : [padding({ all: 16 })]),
          containerBackground("#12A594", "widget"),
          widgetURL("exactly:///qr/setup"),
        ]}
      >
        <Image systemName="qrcode" size={44} color="#FBFDFC" modifiers={[accessibilityHidden()]} />
        <Spacer />
        <Text
          modifiers={[
            font({ size: 20, weight: "bold" }),
            foregroundStyle("#FBFDFC"),
            lineLimit(2),
            minimumScaleFactor(0.7),
            accessibilityLabel(title),
          ]}
        >
          {title.replace(" ", "\n")}
        </Text>
      </VStack>
    );
  },
  { labels: translations },
);

export const payMode = createWidget<PayMode>(
  "PayMode",
  /* istanbul ignore next */ (
    { answer, api, expires = 0, labels, last, lost, mode: known, options = [], refresh, refreshed: read = 0, updated },
    { colorScheme, date = new Date(), widgetContentMargins, widgetFamily, widgetRenderingMode },
  ) => {
    "widget";
    const device = new Intl.DateTimeFormat().resolvedOptions().locale.slice(0, 2);
    const translated = labels[device];
    const locale = translated ? device : "en";
    const { apr, later, mode: title, now, payments, promo, units, updated: refreshed } = translated ?? labels.en;
    // the chain answers once for each count, with each maturity and what an equal part of the amount costs there. the rate
    // is the one that the equal payments pay
    const words = /"result":"0x([\da-f]+)"/.exec(answer ?? "")?.[1]?.match(/.{64}/g) ?? [];
    const counts = Number(`0x${words[1]}`);
    const stride = (words.length - 2) / counts - 1;
    const solve = (count: number) => {
      const start = 2 + counts + (count - 1) * stride + 5; // 5 words of flags, offsets and lengths come first
      const legs = Array.from({ length: (stride - 5) / 3 }, (_, index) => ({
        owed: (Number(`0x${words[start + index * 3 + 1]}`) * count) / (refresh?.amount ?? 1),
        years: (Number(`0x${words[start + index * 3]}`) - read / 1000) / 31_536_000,
      }))
        .filter(({ years }) => years >= 7 / 365)
        .slice(0, count);
      if (legs.length < count) return;
      const payment = 1 / legs.reduce((sum, { owed }) => sum + 1 / owed, 0);
      let [low, high] = [0, 10];
      for (let step = 0; step < 50; step++) {
        const middle = (low + high) / 2;
        if (legs.reduce((sum, { years }) => sum + payment / (1 + middle * years), 0) > 1) low = middle;
        else high = middle;
      }
      return low;
    };
    const describe = (count: number) => {
      const option = options[count - 1];
      if (!option) return;
      const rate = solve(count);
      const form = count === 1 ? 0 : 1;
      return {
        payments: payments[form].replace("{{count}}", String(count)),
        rate: option.promo
          ? promo
          : rate === undefined
            ? undefined
            : apr.replace(
                "{{rate}}",
                rate.toLocaleString(locale, {
                  style: "percent",
                  minimumFractionDigits: 2,
                  maximumFractionDigits: 2,
                }),
              ),
        unit: units[form],
      };
    };
    const dark = colorScheme === "dark";
    const full = widgetRenderingMode === "fullColor";
    const mode = lost ? undefined : known;
    const label = mode === undefined ? title : mode > 0 ? later : now;
    const option = describe(mode ?? 0);
    const icon = mode === undefined ? "creditcard" : mode > 0 ? "calendar" : "bolt.fill";
    if (widgetFamily === "accessoryInline") return <Text modifiers={[widgetURL("exactly:///")]}>{label}</Text>;
    if (widgetFamily === "accessoryCircular") {
      return (
        <ZStack
          modifiers={[
            containerBackground("clear", "widget"),
            widgetURL("exactly:///"),
            accessibilityLabel(option ? `${label} ${option.payments}` : label),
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
              {label}
            </Text>
            {option ? <Text modifiers={[font({ size: 13 }), lineLimit(1)]}>{option.payments}</Text> : null}
          </VStack>
          <Spacer />
        </HStack>
      );
    }
    const container = dark ? "#171918" : "#FBFDFC";
    const surface = [
      ...(widgetContentMargins ? [] : [background(container)]),
      containerBackground(container, "widget"),
      widgetURL("exactly:///"),
    ];
    if (mode === undefined) {
      const color = dark ? "#ECEEED" : "#1A211E";
      return (
        <VStack
          alignment="leading"
          spacing={2}
          modifiers={[
            frame({ maxWidth: Infinity, maxHeight: Infinity, alignment: "leading" }),
            foregroundStyle(color),
            padding({ all: 16 }),
            ...surface,
          ]}
        >
          <Image systemName={icon} size={28} color={color} />
          <Spacer />
          <Text modifiers={[font({ size: 20, weight: "bold" }), lineLimit(3), minimumScaleFactor(0.7)]}>{label}</Text>
        </VStack>
      );
    }
    const wide = widgetFamily === "systemMedium";
    const active = date.getTime() < expires;
    const live = active && api !== undefined;
    const note = active
      ? option?.rate
      : updated !== undefined &&
        refreshed.replace(
          "{{time}}",
          new Intl.DateTimeFormat(locale, {
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
            month: "short",
          }).format(updated),
        );
    const color = mode > 0 ? "#FEFCFE" : "#EBF5FF";
    const soft = "#FFFFFF26";
    const muted = dark ? "#ADB5B2" : "#5F6563";
    const Tiles = wide ? HStack : VStack;
    const Tile = wide ? VStack : HStack;
    const press = (next: number) => () => ({
      request: {
        url: `${api}/card`,
        method: "PATCH",
        body: { mode: next },
        accept: ["already set"],
        done: next > 0 ? { last: next, mode: next, picked: next } : { mode: next },
        denied: { expires: 0 },
        lost: { lost: true },
      },
    });
    const next = mode > 0 ? 0 : last;
    const other = (
      <Tile
        spacing={wide ? 8 : 7}
        modifiers={[
          frame(wide ? { width: 84 } : { height: 34 }),
          frame(wide ? { maxHeight: Infinity } : { maxWidth: Infinity }),
          background(full ? (dark ? "#272A29" : "#ECEEED") : soft, shapes.roundedRectangle({ cornerRadius: 16 })),
          contentShape(shapes.rectangle()),
        ]}
      >
        <Image systemName={mode > 0 ? "bolt.fill" : "calendar"} size={wide ? 22 : 15} color={muted} />
        <Text
          modifiers={[
            font({ size: wide ? 12 : 13, weight: "semibold" }),
            foregroundStyle(muted),
            lineLimit(wide ? 2 : 1),
            minimumScaleFactor(0.7),
            ...(wide ? [multilineTextAlignment("center"), padding({ horizontal: 8 })] : []),
          ]}
        >
          {mode > 0 ? now : later}
        </Text>
      </Tile>
    );
    const change =
      live && next !== undefined ? (
        <Button
          key="other"
          target={mode > 0 ? "now" : "later"}
          onPress={press(next)}
          modifiers={[buttonStyle("plain")]}
        >
          {other}
        </Button>
      ) : (
        other
      );
    return (
      <Tiles spacing={wide ? 8 : 6} modifiers={[padding({ all: 8 }), ...surface]}>
        {mode > 0 ? change : null}
        <HStack
          key="current"
          spacing={4}
          modifiers={[
            padding({ horizontal: 12, vertical: 10 }),
            frame({ maxWidth: Infinity, maxHeight: Infinity }),
            foregroundStyle(color),
            background(full ? (mode > 0 ? "#8E4EC6" : "#2775CA") : soft, shapes.roundedRectangle({ cornerRadius: 16 })),
          ]}
        >
          <VStack alignment="leading" spacing={0} modifiers={[invalidatableContent()]}>
            {mode > 0 ? null : <Image systemName={icon} size={wide ? 36 : 28} color={color} />}
            {mode > 0 ? null : <Spacer />}
            <Text
              modifiers={[
                font(
                  mode > 0 ? { size: wide ? 14 : 12, weight: "semibold" } : { size: wide ? 24 : 17, weight: "bold" },
                ),
                lineLimit(1),
                minimumScaleFactor(0.7),
              ]}
            >
              {label}
            </Text>
            {mode > 0 ? <Spacer /> : null}
            {mode > 0 ? (
              <HStack spacing={10}>
                <Text
                  modifiers={[
                    font({ size: wide ? 56 : 40, weight: "bold" }),
                    lineLimit(1),
                    minimumScaleFactor(0.5),
                    ...(option ? [accessibilityLabel(option.payments)] : []),
                  ]}
                >
                  {String(mode)}
                </Text>
                {wide && option ? (
                  <VStack alignment="leading" spacing={0}>
                    <Text
                      modifiers={[
                        accessibilityHidden(),
                        font({ size: 17, weight: "semibold" }),
                        lineLimit(1),
                        minimumScaleFactor(0.7),
                      ]}
                    >
                      {option.unit}
                    </Text>
                    {note ? (
                      <Text
                        modifiers={[
                          font({ size: 14, weight: "medium" }),
                          opacity(0.85),
                          lineLimit(1),
                          minimumScaleFactor(0.7),
                        ]}
                      >
                        {note}
                      </Text>
                    ) : null}
                  </VStack>
                ) : null}
              </HStack>
            ) : null}
            {note && (mode === 0 || !wide) ? (
              <Text
                modifiers={[font({ size: 11, weight: "medium" }), opacity(0.85), lineLimit(1), minimumScaleFactor(0.7)]}
              >
                {note}
              </Text>
            ) : null}
          </VStack>
          <Spacer />
          {live && mode > 0 ? (
            <VStack spacing={0} modifiers={[background(soft, shapes.capsule())]}>
              {(["plus", "minus"] as const).map((sign) => {
                const count = sign === "plus" ? mode + 1 : mode - 1;
                const target = describe(count);
                const content = (
                  <Image
                    systemName={sign}
                    size={16}
                    color={color}
                    modifiers={[
                      frame({ width: wide ? 44 : 36 }),
                      frame({ maxHeight: Infinity }),
                      contentShape(shapes.rectangle()),
                      ...(target ? [accessibilityLabel(target.payments)] : [opacity(0.4)]),
                    ]}
                  />
                );
                // at the limit it is still a button, because a tap outside of a button opens the app
                return (
                  <Button
                    key={sign}
                    target={sign}
                    onPress={target ? press(count) : () => ({})}
                    modifiers={[buttonStyle("plain"), ...(target ? [] : [accessibilityHidden()])]}
                  >
                    {content}
                  </Button>
                );
              })}
            </VStack>
          ) : null}
        </HStack>
        {mode > 0 ? null : change}
      </Tiles>
    );
  },
  { labels: translations },
);
