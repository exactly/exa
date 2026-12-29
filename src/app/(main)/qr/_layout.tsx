import React from "react";
import { useTranslation } from "react-i18next";

import { Stack, useRouter } from "expo-router";

import Status from "../../../components/qr/Status";
import Button from "../../../components/shared/StyledButton";
import useBack from "../../../utils/useBack";
import useBackgroundColor from "../../../utils/useBackgroundColor";
import useIsBusiness from "../../../utils/useIsBusiness";

export default function PaymentLayout() {
  const { t } = useTranslation();
  const router = useRouter();
  const back = useBack();
  useBackgroundColor();
  const business = useIsBusiness();
  if (business) {
    const close = () => {
      back(() => {
        router.replace("/(main)/(home)");
      });
    };
    return (
      <Status variant="error" title={t("Pay with QR is not available for your account.")} onClose={close}>
        <Button primary width="100%" onPress={close}>
          <Button.Text>{t("Go home")}</Button.Text>
        </Button>
      </Status>
    );
  }
  return (
    <Stack screenOptions={{ headerShown: false }}>
      <Stack.Screen name="index" />
      <Stack.Screen name="pay" />
      <Stack.Screen name="setup" />
    </Stack>
  );
}
