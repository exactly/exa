import React from "react";
import { useTranslation } from "react-i18next";

import { getTokens, XStack } from "tamagui";

import { TriangleAlert } from "../../generated/icons/TriangleAlert";
import Text from "../shared/Text";

export default function Retry({ message, action, onRetry }: { action?: string; message: string; onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <XStack gap="s3" alignItems="center">
      <TriangleAlert size={getTokens().size.s4.val} color="uiErrorSecondary" />
      <Text secondary caption flex={1}>
        {message}
      </Text>
      <Text
        emphasized
        caption
        color="interactiveTextBrandDefault"
        role="button"
        tabIndex={0}
        cursor="pointer"
        hitSlop={8}
        onPress={onRetry}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          onRetry();
        }}
      >
        {action ?? t("Try again")}
      </Text>
    </XStack>
  );
}
