import React from "react";
import { useTranslation } from "react-i18next";
import { Platform, Pressable, useWindowDimensions } from "react-native";

import Button from "./StyledButton";
import Text from "./Text";
import { Share } from "../../generated/icons/Share";
import reportError from "../../utils/reportError";

export const supported =
  Platform.OS !== "web" || ("canShare" in navigator ? navigator.canShare({ text: "" }) : "share" in navigator);

export default function ShareButton({
  disabled,
  link,
  onPress,
}: {
  disabled?: boolean;
  link?: boolean;
  onPress: () => Promise<unknown>;
}) {
  const { t } = useTranslation();
  const { fontScale } = useWindowDimensions();
  if (!supported) return null;
  function share() {
    onPress().catch((error: unknown) => {
      if (!(error instanceof Error && error.name === "AbortError")) {
        reportError(error);
        return;
      }
      if (!/cancel/i.test(error.message)) reportError(error, { level: "warning" });
    });
  }
  if (link) {
    return (
      <Pressable role="button" hitSlop={12} disabled={disabled} style={{ flex: 1 }} onPress={share}>
        <Text emphasized footnote brand centered>
          {t("Share")}
        </Text>
      </Pressable>
    );
  }
  return (
    <Button secondary flex={1} disabled={disabled} onPress={share}>
      <Button.Text>{t("Share")}</Button.Text>
      <Button.Icon>
        <Share size={18 * fontScale} />
      </Button.Icon>
    </Button>
  );
}
