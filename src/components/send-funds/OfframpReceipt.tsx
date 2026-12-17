import React, { Suspense, useRef, type Ref } from "react";
import { useTranslation } from "react-i18next";
import { Platform, StyleSheet } from "react-native";
import { Circle, ClipPath, Defs, G, Line, Rect, Svg, Text, type TextProps } from "react-native-svg";

import { toast } from "@tamagui/toast";
import { Theme, useTheme, View } from "tamagui";

import i18next from "i18next";

import ExaLogoSignature from "../../assets/images/exa-logo-signature.svg";
import ExaLogo from "../../assets/images/exa-logo.svg";
import { keyLabel, type OfframpCurrency } from "../../utils/offramp";
import openShare from "../../utils/openShare";
import reportError from "../../utils/reportError";
import useSingleMutation from "../../utils/useSingleMutation";
import { flagSVG } from "../qr/Flag";
import { supported } from "../shared/ShareButton";

export default function OfframpReceipt({
  language,
  receipt,
  ref,
}: {
  language: string;
  receipt: {
    amount: string;
    currency: string;
    date: string;
    id: string;
    name: string;
    payer?: string;
    recipient?: string;
    sender?: string;
    to: string;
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

export const shareable = supported && Platform.OS !== "android";

export function receiptOf({
  amount,
  at,
  currency,
  to,
  id,
  legalId,
  name,
  payer,
}: {
  amount: number;
  at: number | undefined;
  currency: OfframpCurrency;
  id: string;
  legalId: string | undefined;
  name: string;
  payer: string | undefined;
  to: string;
}) {
  const locale = locales[currency];
  const rt = i18next.getFixedT(locale);
  const receipt = {
    currency,
    amount: amount.toLocaleString(locale, {
      style: "currency",
      currency,
      minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
      maximumFractionDigits: 2,
    }),
    date:
      at === undefined
        ? ""
        : `${new Intl.DateTimeFormat(locale, { day: "2-digit", month: "2-digit", year: "numeric" }).format(at)} • ${new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at)}`,
    payer,
    sender: currency === "ARS" ? "Sixalime SAS" : undefined,
    name,
    recipient: legalId ? `${legalIdLabel(currency)}: ${legalId}` : undefined,
    to: `${keyLabel(to, currency)}: ${to}`,
    id,
  };
  const from = receipt.payer ?? receipt.sender;
  const message = [
    rt("Transfer sent"),
    receipt.date,
    receipt.amount,
    from && `${rt("From:")} ${from}`,
    receipt.payer && receipt.sender,
    `${rt("To:")} ${receipt.name}`,
    receipt.recipient,
    receipt.to,
    rt("Operation number: {{id}}", { id: receipt.id }),
  ]
    .filter(Boolean)
    .join("\n");
  return { locale, message, receipt };
}

export function legalIdLabel(currency: OfframpCurrency) {
  if (currency === "ARS") return "CUIT/CUIL";
  if (currency === "COP") return "CC/NIT";
  return "CPF";
}

export function useShareReceipt() {
  const { t } = useTranslation();
  const ref = useRef<Svg>(null);
  const share = useSingleMutation({
    mutationFn: async ({ message, receipt }: Pick<ReturnType<typeof receiptOf>, "message" | "receipt">) => {
      const svg = ref.current;
      const base64 = svg
        ? await new Promise<string>((resolve) => {
            const timeout = setTimeout(() => {
              reportError(new Error("receipt image timed out"));
              resolve("");
            }, 3000);
            svg.toDataURL(
              (data) => {
                clearTimeout(timeout);
                resolve(data);
              },
              Platform.OS === "web" ? receiptSize(receipt) : undefined,
            );
          })
        : "";
      if (base64 && Platform.OS !== "web") return openShare({ url: `data:image/png;base64,${base64}` });
      if (base64 && "canShare" in navigator) {
        const file = new File(
          [Uint8Array.from(atob(base64), (char) => char.codePointAt(0) ?? 0)],
          `exa-${receipt.id}.png`,
          { type: "image/png" },
        );
        if (navigator.canShare({ files: [file] })) return navigator.share({ files: [file] });
      }
      return openShare({ message });
    },
    onError: (error) => {
      if (error.name === "AbortError" || /cancel/i.test(error.message)) return;
      reportError(error);
      toast.error(t("Couldn't share the receipt."), { duration: 3000 });
    },
  });
  return { ref, share };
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
  receipt: Parameters<typeof OfframpReceipt>[0]["receipt"];
  svgRef: Ref<Svg>;
}) {
  const { t } = useTranslation(undefined, { lng: language });
  const theme = useTheme();
  const primary = theme.uiNeutralPrimary.val;
  const secondary = theme.uiNeutralSecondary.val;
  const divider = theme.borderNeutralSoft.val;
  const FlagSVG = flagSVG(receipt.currency);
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
        <ExaLogo width={100} height={100} viewBox="2 2 16 16" color="#19181A" />
        <G transform="translate(130 28)">
          <ExaLogoSignature width={120} height={44.25} viewBox="0 0 57.8 21.3" color="#19181A" />
        </G>
      </G>
      <Label x={1000} y={120} textAnchor="end" fontSize={40} fill={primary} strong>
        {t("Transfer sent")}
      </Label>
      <Label x={1000} y={168} textAnchor="end" fontSize={32} fill={secondary}>
        {receipt.date}
      </Label>
      <Line x1={80} y1={260} x2={1000} y2={260} stroke={divider} strokeWidth={2} />
      {FlagSVG && (
        <G clipPath="url(#receipt-flag)">
          <G transform="translate(80 340)">
            <Suspense>
              <FlagSVG width={80} height={80} />
            </Suspense>
          </G>
        </G>
      )}
      <Label x={FlagSVG ? 176 : 80} y={415} fontSize={96} fill={primary}>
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
      {receipt.recipient && (
        <Label x={80} y={966 - shift} fontSize={32} fill={secondary}>
          {receipt.recipient}
        </Label>
      )}
      <Label x={80} y={(receipt.recipient ? 1013 : 966) - shift} fontSize={fit(receipt.to, 32)} fill={secondary}>
        {receipt.to}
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

function fit(text: string, size = 64) {
  const wide = text.match(/[\dA-Z@]/g)?.length ?? 0;
  return Math.min(size, Math.floor(920 / (wide * 0.72 + (text.length - wide) * 0.56)));
}

const WIDTH = 1080;
const HEIGHT = 1270;
const ENTITY = 63;
const FROM = 221;

const styles = StyleSheet.create({
  hidden: { position: "absolute", left: 0, top: 0, opacity: 0, zIndex: -1 },
});

const locales = { ARS: "es-AR", BRL: "pt-BR", COP: "es-CO" } as const satisfies Record<OfframpCurrency, string>;
