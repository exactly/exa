import React from "react";

import { Box, Column, Image, Row, Spacer, Text } from "@expo/ui/jetpack-compose"; // cspell:ignore jetpack
import {
  background,
  clickable,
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

import translations from "./widgetLabels";

import type { Actions, PayMode, Scan } from "./widgets";

export const actions = createWidget<Actions>(
  "QuickActions",
  /* istanbul ignore next */ ({ labels, qr }, { colorScheme, widgetSize = { width: 320, height: 84 } }) => {
    "widget";
    const { card, deposit, scan, send } =
      labels[new Intl.DateTimeFormat().resolvedOptions().locale.slice(0, 2)] ?? labels.en;
    const dark = colorScheme === "dark";
    const items = [
      ...(qr ? [{ icon: "widget_qr", label: scan, title: "QR", url: "exactly:///qr/setup" }] : []),
      { icon: "widget_deposit", label: deposit, url: "exactly:///add-funds" },
      { icon: "widget_send", label: send, url: "exactly:///send-funds" },
      { icon: "widget_card", label: card, url: "exactly:///card" },
    ];
    const space = widgetSize.width - 16;
    const visible = items.slice(0, Math.max(1, Math.floor(space / 60)));
    const labeled = widgetSize.height >= 72;
    const circle = Math.max(32, Math.min(60, widgetSize.height - (labeled ? 36 : 12)));
    return (
      <Row
        verticalAlignment="center"
        horizontalArrangement="center"
        modifiers={[fillMaxSize(), background(dark ? "#171918" : "#FBFDFC"), cornerRadius(24)]}
      >
        {visible.map(({ icon, label, title = label, url }, index) => (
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
                contentDescription={labeled && title === label ? undefined : label}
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
  { labels: translations },
);

export const scan = createWidget<Scan>(
  "PayWithQR",
  /* istanbul ignore next */ ({ labels }, { widgetSize = { width: 64, height: 64 } }) => {
    "widget";
    const { scan: title } = labels[new Intl.DateTimeFormat().resolvedOptions().locale.slice(0, 2)] ?? labels.en;
    const small = widgetSize.width < 110 || widgetSize.height < 130;
    const icon = small ? Math.max(24, Math.min(40, Math.min(widgetSize.width, widgetSize.height) / 2)) : 44;
    return (
      <Box
        contentAlignment={small ? "center" : "topStart"}
        modifiers={[
          fillMaxSize(),
          background("#12A594"),
          cornerRadius(24),
          openURL("exactly:///qr/setup"),
          ...(small ? [] : [padding(16, 16, 16, 16)]),
        ]}
      >
        <Image
          source={{ uri: "widget_qr" }}
          tint="#FBFDFC"
          contentDescription={small ? title : undefined}
          modifiers={[size(icon, icon)]}
        />
        {small ? null : (
          <Column verticalArrangement="bottom" modifiers={[fillMaxSize()]}>
            <Text color="#FBFDFC" maxLines={2} style={{ fontSize: 20, fontWeight: "700" }}>
              {title.replace(" ", "\n")}
            </Text>
          </Column>
        )}
      </Box>
    );
  },
  { labels: translations },
);

export const payMode = createWidget<PayMode>(
  "PayMode",
  /* istanbul ignore next */ (
    {
      answer,
      api,
      busy = 0,
      expires = 0,
      labels,
      last,
      lost,
      mode: known,
      options = [],
      refresh,
      refreshed: read = 0,
      updated,
    },
    { colorScheme, date = new Date(), widgetSize = { width: 158, height: 158 } },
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
    const surface = [fillMaxSize(), background(dark ? "#171918" : "#FBFDFC"), cornerRadius(24), openURL("exactly:///")];
    const waiting = date.getTime() < busy;
    const mode = lost || (busy > 0 && !waiting) ? undefined : known;
    if (mode === undefined) {
      const color = dark ? "#ECEEED" : "#1A211E";
      return (
        <Box modifiers={[...surface, padding(16, 16, 8, 16)]}>
          {widgetSize.height < 130 ? null : (
            <Image source={{ uri: "widget_card" }} tint={color} modifiers={[size(28, 28)]} />
          )}
          <Column verticalArrangement="bottom" modifiers={[fillMaxSize()]}>
            <Text color={color} maxLines={3} style={{ fontSize: 17, fontWeight: "700" }}>
              {title}
            </Text>
          </Column>
        </Box>
      );
    }
    const wide = widgetSize.width >= 288;
    const active = date.getTime() < expires;
    const option = describe(mode);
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
    const color = `${mode > 0 ? "#FEFCFE" : "#EBF5FF"}${waiting ? "80" : ""}`;
    const muted = dark ? "#ADB5B2" : "#5F6563";
    const box = {
      width: widgetSize.width - 16 - (wide ? 92 : 0),
      height: widgetSize.height - 16 - (wide ? 0 : 40),
    };
    const short = box.height < 84;
    const Stepper = short ? Row : Column;
    const inset = short ? 8 : 10;
    const stepper = { width: short ? 60 : wide ? 44 : 36, height: box.height - 2 * inset };
    const edge = short || box.width < 120 ? 8 : 12;
    const room = box.width - 2 * edge - (live && mode > 0 ? stepper.width : 0);
    const fit = (text: string, sizes: number[], space = room) =>
      sizes.find((value) => text.length * value * 0.53 <= space);
    const line = fit(later, [12, 10]);
    const tight = box.height < (line ? 14 : 29) + (active ? 13 : 26) + 63;
    const press = (target: string, next: number) => ({
      ...clickable(() => ({
        busy: Date.now() + 10_000,
        request: {
          url: `${api}/card`,
          method: "PATCH",
          body: { mode: next },
          accept: ["already set"],
          done: next > 0 ? { busy: 0, last: next, mode: next, picked: next } : { busy: 0, mode: next },
          denied: { busy: 0, expires: 0 },
          failed: { busy: 0 },
          lost: { busy: 0, lost: true },
        },
      })),
      target,
    });
    const next = mode > 0 ? 0 : last;
    const otherIcon = (
      <Image
        source={{ uri: mode > 0 ? "widget_now" : "widget_later" }}
        tint={muted}
        modifiers={[size(wide ? 24 : 16, wide ? 24 : 16)]}
      />
    );
    const otherLabel = (
      <Text
        color={muted}
        maxLines={wide ? 2 : 1}
        style={{
          fontSize: wide ? 12 : (fit(mode > 0 ? now : later, [13, 12], box.width - 31) ?? 11),
          fontWeight: "500",
          textAlign: "center",
        }}
      >
        {mode > 0 ? now : later}
      </Text>
    );
    const other = (
      <Box
        contentAlignment="center"
        modifiers={[
          size(wide ? 84 : box.width, wide ? box.height : 34),
          background(dark ? "#272A29" : "#ECEEED"),
          cornerRadius(16),
          ...(live && next !== undefined ? [press(mode > 0 ? "now" : "later", next)] : []),
        ]}
      >
        {wide ? (
          <Column horizontalAlignment="center" modifiers={[width(60)]}>
            {otherIcon}
            <Spacer modifiers={[height(8)]} />
            {otherLabel}
          </Column>
        ) : (
          <Row verticalAlignment="center">
            {otherIcon}
            <Spacer modifiers={[width(7)]} />
            {otherLabel}
          </Row>
        )}
      </Box>
    );
    const caption =
      note && !(short && mode > 0) ? (
        <Text
          color={color}
          maxLines={active ? 1 : 2}
          style={{
            fontSize:
              wide && mode > 0
                ? (fit(option?.rate ?? "", [14, 12], room - 43) ?? 11)
                : wide
                  ? 14
                  : active
                    ? (fit(note, [11]) ?? 10)
                    : 11,
            fontWeight: "500",
          }}
        >
          {note}
        </Text>
      ) : null;
    const current = (
      <Row
        verticalAlignment="center"
        modifiers={[
          size(box.width, box.height),
          background(mode > 0 ? "#8E4EC6" : "#2775CA"),
          cornerRadius(16),
          padding(edge, inset, edge, inset),
        ]}
      >
        <Box modifiers={[width(room), fillMaxHeight()]}>
          {mode > 0 ? (
            short || (!wide && !(line && active) && box.height < 92) ? null : (
              <Text
                color={color}
                maxLines={2}
                style={{ fontSize: wide ? 14 : (line ?? (tight ? 10 : 12)), fontWeight: "500" }}
              >
                {later}
              </Text>
            )
          ) : short || (!active && box.height < 92) ? null : (
            <Image
              source={{ uri: "widget_now" }}
              tint={waiting ? "#89B5E5" : color}
              modifiers={[size(wide ? 36 : 28, wide ? 36 : 28)]}
            />
          )}
          <Column verticalArrangement="bottom" modifiers={[fillMaxSize()]}>
            {mode > 0 ? (
              <Row verticalAlignment="center">
                <Text
                  color={color}
                  maxLines={1}
                  style={{ fontSize: short ? 28 : wide ? 52 : tight ? 28 : 36, fontWeight: "700" }}
                >
                  {String(mode)}
                </Text>
                {wide && option ? (
                  <Row>
                    <Spacer modifiers={[width(10)]} />
                    <Column>
                      <Text
                        color={color}
                        maxLines={1}
                        style={{ fontSize: fit(option.unit, [17, 15], room - 43) ?? 13, fontWeight: "500" }}
                      >
                        {option.unit}
                      </Text>
                      {caption}
                    </Column>
                  </Row>
                ) : null}
              </Row>
            ) : (
              <Text
                color={color}
                maxLines={1}
                style={{ fontSize: fit(now, wide ? [24, 20] : [17, 15]) ?? 13, fontWeight: "700" }}
              >
                {now}
              </Text>
            )}
            {wide && mode > 0 ? null : caption}
          </Column>
        </Box>
        {live && mode > 0 ? (
          <Stepper
            modifiers={[
              size(stepper.width, stepper.height),
              background("#FFFFFF26"),
              cornerRadius(short ? stepper.height / 2 : stepper.width / 2),
            ]}
          >
            {(short ? ["minus", "plus"] : ["plus", "minus"]).map((sign) => {
              const count = sign === "plus" ? mode + 1 : mode - 1;
              const target = describe(count);
              return (
                <Box
                  key={sign}
                  contentAlignment="center"
                  modifiers={[
                    size(short ? stepper.width / 2 : stepper.width, short ? stepper.height : stepper.height / 2),
                    // at the limit it still takes the tap, because one outside of a button opens the app
                    target ? press(sign, count) : { ...clickable(() => ({})), target: sign },
                  ]}
                >
                  <Image
                    source={{ uri: `widget_${sign}` }}
                    tint={target ? (waiting ? "#CFB2E6" : color) : "#C5A3E1"}
                    contentDescription={(target ?? option)?.payments}
                    modifiers={[size(18, 18)]}
                  />
                </Box>
              );
            })}
          </Stepper>
        ) : null}
      </Row>
    );
    const Tiles = wide ? Row : Column;
    return (
      <Tiles modifiers={[...surface, padding(8, 8, 8, 8)]}>
        {mode > 0 ? other : current}
        <Spacer modifiers={[wide ? width(8) : height(6)]} />
        {mode > 0 ? current : other}
      </Tiles>
    );
  },
  { labels: translations },
);
