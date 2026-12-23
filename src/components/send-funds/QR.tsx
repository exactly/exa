import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { useRouter } from "expo-router";

import Scanner, { ScanError } from "./Scanner";
import { follow } from "../../utils/apps";
import scannedReceiver from "../../utils/scannedReceiver";
import useBack from "../../utils/useBack";
import View from "../shared/View";

export default function QR() {
  const router = useRouter();
  const back = useBack();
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
          back(() => {
            router.replace("/send-funds");
          });
        }}
        onScan={(data) => {
          if (follow(data)) {
            router.dismissTo("/(main)/(home)");
            return true;
          }
          const scanned = scannedReceiver(data);
          if (!scanned) {
            setInvalid(true);
            return false;
          }
          router.dismissTo({ pathname: "/send-funds/receiver", params: scanned });
          return true;
        }}
      >
        {invalid && <ScanError>{t("This QR code isn't an address. Try another one.")}</ScanError>}
      </Scanner>
    </View>
  );
}
