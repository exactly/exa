import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { useRouter } from "expo-router";

import Scanner, { ScanError } from "./Scanner";
import scannedReceiver from "../../utils/scannedReceiver";
import View from "../shared/View";

export default function QR() {
  const router = useRouter();
  const [invalid, setInvalid] = useState(false);
  const { t } = useTranslation();

  useEffect(() => {
    if (!invalid) return;
    const timer = setTimeout(() => setInvalid(false), 2000);
    return () => clearTimeout(timer);
  }, [invalid]);

  return (
    <View fullScreen position="relative" backgroundColor="backgroundSoft">
      <Scanner
        onClose={() => {
          if (router.canGoBack()) router.back();
          else router.replace("/send-funds");
        }}
        onScan={(data) => {
          const receiver = scannedReceiver(data);
          if (!receiver) {
            setInvalid(true);
            return false;
          }
          router.dismissTo({ pathname: "/send-funds/receiver", params: { receiver } });
          return true;
        }}
      >
        {invalid && <ScanError>{t("This QR code isn't an address. Try another one.")}</ScanError>}
      </Scanner>
    </View>
  );
}
