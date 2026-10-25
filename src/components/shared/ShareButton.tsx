import React from "react";
import { useTranslation } from "react-i18next";
import { PixelRatio, Platform } from "react-native";

import Button from "./StyledButton";
import { Share } from "../../generated/icons/Share";
import reportError from "../../utils/reportError";

const supported =
  Platform.OS !== "web" || ("canShare" in navigator ? navigator.canShare({ text: "" }) : "share" in navigator);

export default function ShareButton({ disabled, onPress }: { disabled?: boolean; onPress: () => Promise<unknown> }) {
  const { t } = useTranslation();
  if (!supported) return null;
  return (
    <Button
      secondary
      flex={1}
      disabled={disabled}
      onPress={() => {
        onPress().catch((error: unknown) => {
          if (!(error instanceof Error && error.name === "AbortError")) {
            reportError(error);
            return;
          }
          if (!/cancel/i.test(error.message)) reportError(error, { level: "warning" });
        });
      }}
    >
      <Button.Text>{t("Share")}</Button.Text>
      <Button.Icon>
        <Share size={18 * PixelRatio.getFontScale()} />
      </Button.Icon>
    </Button>
  );
}
