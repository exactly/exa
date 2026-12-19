import type { ReactNode, Ref } from "react";
import { processColor } from "react-native";

import type { TamaguiElement, useTheme, Variable, ViewProps } from "tamagui";

import confetti from "../../assets/rive/confetti.riv";
import empty from "../../assets/rive/empty.riv";
import failure from "../../assets/rive/failure.riv";
import freeze from "../../assets/rive/freeze.riv";
import icons from "../../assets/rive/icons.riv";
import mode from "../../assets/rive/mode.riv";
import passkey from "../../assets/rive/passkey.riv";
import pay from "../../assets/rive/pay.riv";
import pending from "../../assets/rive/pending.riv";
import received from "../../assets/rive/received.riv";
import reveal from "../../assets/rive/reveal.riv";
import scanner from "../../assets/rive/scanner.riv";
import sent from "../../assets/rive/sent.riv";
import spinner from "../../assets/rive/spinner.riv";
import status from "../../assets/rive/status.riv";
import success from "../../assets/rive/success.riv";
import tabs from "../../assets/rive/tabs.riv";
import verify from "../../assets/rive/verify.riv";
import warning from "../../assets/rive/warning.riv";

import type config from "../../../tamagui.config";
import type { RiveFileSource, SchemaOf } from "@rive-app/react-native";

const animations = {
  confetti: entry(confetti, { accent: "uiSuccessSecondary" }),
  empty: entry(empty, { accent: "uiBrandSecondary", soft: "interactiveBaseBrandSoftDefault" }),
  failure: entry(failure, { accent: "uiErrorSecondary", soft: "interactiveBaseErrorSoftDefault" }),
  freeze: entry(freeze),
  icons: entry(icons, { accent: "uiNeutralPrimary", soft: "backgroundStrong" }),
  mode: entry(mode, { debit: "cardDebitText", credit: "cardCreditText" }),
  passkey: entry(passkey, { accent: "uiBrandSecondary", soft: "interactiveBaseBrandSoftDefault" }),
  pay: entry(pay, { accent: "interactiveBaseBrandDefault", deep: "interactiveBaseBrandPressed" }),
  pending: entry(pending, { accent: "uiInfoSecondary", soft: "interactiveBaseInformationSoftDefault" }),
  reveal: entry(reveal, { accent: "uiNeutralSecondary" }),
  received: entry(received, { accent: "interactiveOnBaseSuccessSoft", soft: "backgroundStrong" }),
  sent: entry(sent, { accent: "interactiveOnBaseErrorSoft", soft: "backgroundStrong" }),
  scanner: entry(scanner),
  spinner: entry(spinner, { accent: "uiBrandSecondary", soft: "interactiveBaseBrandSoftDefault" }),
  status: entry(status, {
    info: "uiNeutralPrimary",
    infoSoft: "backgroundStrong",
    success: "uiSuccessSecondary",
    successSoft: "interactiveBaseSuccessSoftDefault",
    error: "uiErrorSecondary",
    errorSoft: "interactiveBaseErrorSoftDefault",
  }),
  success: entry(success, { accent: "uiSuccessSecondary", soft: "interactiveBaseSuccessSoftDefault" }),
  tabs: entry(tabs, { accent: "uiNeutralPrimary" }),
  verify: entry(verify, { accent: "uiBrandSecondary", soft: "interactiveBaseBrandSoftDefault" }),
  warning: entry(warning, { accent: "interactiveOnBaseWarningSoft", soft: "interactiveBaseWarningSoftDefault" }),
};

export default animations;

export type AnimationName = keyof typeof animations;

export type AnimationProperties = ViewProps & {
  artboard?: string;
  colors?: Record<string, string>;
  fallback?: ReactNode;
  name: AnimationName;
  ref?: Ref<TamaguiElement>;
  stretch?: boolean;
  trigger?: string;
};

export function paint(
  name: AnimationName,
  overrides: Record<string, string> | undefined,
  theme: ReturnType<typeof useTheme>,
) {
  return Object.entries({ ...animations[name].colors, ...overrides }).flatMap(([path, token]) => {
    const value = token && processColor((theme[token as keyof typeof theme]?.val as string | undefined) ?? token);
    return typeof value === "number" ? [[path, value] as const] : [];
  });
}

function entry<T extends RiveFileSource>(
  source: T,
  colors?: Partial<ThemeColors<T>>,
): { colors?: Partial<Record<string, ThemeToken>>; source: RiveFileSource } {
  return { source, colors };
}

type ThemeColors<T> = SchemaOf<T>["viewModels"] extends { Theme: infer Properties }
  ? { [K in keyof Properties as Properties[K] extends "color" ? K : never]: ThemeToken }
  : Record<never, never>;

type ThemeToken = keyof {
  [K in keyof (typeof config)["themes"]["light"] as (typeof config)["themes"]["light"][K] extends string | Variable
    ? K
    : never]: true;
};
