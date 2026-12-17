import React, { Suspense, type Ref } from "react";
import { useTranslation } from "react-i18next";
import { Platform, StyleSheet } from "react-native";
import { Circle, ClipPath, Defs, G, Line, Rect, Svg, Text, type TextProps } from "react-native-svg";

import { Theme, useTheme, View } from "tamagui";

import ExaMark from "../../assets/images/exa-combination-mark.svg";
import { flagSvg } from "../qr/Flag";

export default function CashOutReceipt({
  language,
  receipt,
  ref,
}: {
  language: string;
  receipt: {
    amount: string;
    currency: string;
    date: string;
    destination: string;
    holder?: string;
    id: string;
    name: string;
    payer?: string;
    sender?: string;
  };
  ref: Ref<Svg>;
}) {
  return (
    <View style={styles.hidden} pointerEvents="none" aria-hidden>
      <Theme name="light">
        <Drawing language={language} receipt={receipt} svgRef={ref} />
      </Theme>
    </View>
  );
}

export function receiptSize({ payer, sender }: { payer?: string; sender?: string }) {
  return { width: WIDTH, height: HEIGHT - (payer && sender ? 0 : payer || sender ? ENTITY : FROM) };
}

function Drawing({
  language,
  receipt,
  svgRef,
}: {
  language: string;
  receipt: Parameters<typeof CashOutReceipt>[0]["receipt"];
  svgRef: Ref<Svg>;
}) {
  const { t } = useTranslation(undefined, { lng: language });
  const theme = useTheme();
  const primary = theme.uiNeutralPrimary.val;
  const secondary = theme.uiNeutralSecondary.val;
  const divider = theme.borderNeutralSoft.val;
  const FlagSvg = flagSvg(receipt.currency);
  const { height } = receiptSize(receipt);
  const from = receipt.payer ?? receipt.sender;
  const shift = HEIGHT - height;
  return (
    <Svg ref={svgRef} width={WIDTH / 3} height={height / 3} viewBox={`0 0 ${WIDTH} ${height}`}>
      <Defs>
        <ClipPath id="receipt-flag">
          <Circle cx={120} cy={380} r={40} />
        </ClipPath>
      </Defs>
      <Rect width={WIDTH} height={height} fill={theme.backgroundSoft.val} />
      <G transform="translate(80 80)">
        <ExaMark width={250} height={100} />
      </G>
      <Label x={1000} y={120} textAnchor="end" fontSize={40} fill={primary} strong>
        {t("Transfer sent")}
      </Label>
      <Label x={1000} y={168} textAnchor="end" fontSize={32} fill={secondary}>
        {receipt.date}
      </Label>
      <Line x1={80} y1={260} x2={1000} y2={260} stroke={divider} strokeWidth={2} />
      {FlagSvg && (
        <G clipPath="url(#receipt-flag)">
          <G transform="translate(80 340)">
            <Suspense>
              <FlagSvg width={80} height={80} />
            </Suspense>
          </G>
        </G>
      )}
      <Label x={FlagSvg ? 176 : 80} y={415} fontSize={96} fill={primary}>
        {receipt.amount}
      </Label>
      <Line x1={80} y1={500} x2={1000} y2={500} stroke={divider} strokeWidth={2} />
      {from && (
        <>
          <Label x={80} y={603} fontSize={32} fill={secondary} strong>
            {t("From:")}
          </Label>
          <Label x={80} y={682} fontSize={fit(from)} fill={primary}>
            {from}
          </Label>
          {receipt.payer && receipt.sender && (
            <Label x={80} y={745} fontSize={32} fill={secondary}>
              {receipt.sender}
            </Label>
          )}
        </>
      )}
      <Label x={80} y={824 - shift} fontSize={32} fill={secondary} strong>
        {t("To:")}
      </Label>
      <Label x={80} y={903 - shift} fontSize={fit(receipt.name)} fill={primary}>
        {receipt.name}
      </Label>
      {receipt.holder && (
        <Label x={80} y={966 - shift} fontSize={32} fill={secondary}>
          {receipt.holder}
        </Label>
      )}
      <Label x={80} y={(receipt.holder ? 1013 : 966) - shift} fontSize={32} fill={secondary}>
        {receipt.destination}
      </Label>
      <Line x1={80} y1={1093 - shift} x2={1000} y2={1093 - shift} stroke={divider} strokeWidth={2} />
      <Label x={WIDTH / 2} y={1189 - shift} textAnchor="middle" fontSize={24} fill={theme.uiNeutralPlaceholder.val}>
        {t("Operation number: {{id}}", { id: receipt.id })}
      </Label>
    </Svg>
  );
}

function Label({
  x,
  y,
  strong,
  ...properties
}: Omit<TextProps, "fontFamily" | "fontWeight" | "x" | "y"> & { strong?: boolean; x: number; y: number }) {
  return (
    <G transform={`translate(${x} ${y})`}>
      <Text
        {...properties}
        fontFamily={
          Platform.OS === "web" ? "Helvetica, Arial, sans-serif" : strong ? "SplineSans-SemiBold" : "SplineSans-Regular"
        }
        fontWeight={Platform.OS === "web" && strong ? 600 : undefined}
      />
    </G>
  );
}

function fit(text: string) {
  return Math.min(64, Math.floor(920 / (text.length * 0.55)));
}

const WIDTH = 1080;
const HEIGHT = 1270;
const ENTITY = 63;
const FROM = 221;

const styles = StyleSheet.create({
  hidden: { position: "absolute", left: 0, top: 0, opacity: 0, zIndex: -1 },
});
