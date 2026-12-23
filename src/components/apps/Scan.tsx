import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { useRouter } from "expo-router";

import { follow } from "../../utils/apps";
import useBack from "../../utils/useBack";
import Scanner, { ScanError } from "../send-funds/Scanner";
import View from "../shared/View";

export default function Scan() {
  const router = useRouter();
  const back = useBack();
  const { t } = useTranslation();
  const [invalid, setInvalid] = useState(false);

  useEffect(() => {
    if (!invalid) return;
    const timer = setTimeout(() => setInvalid(false), 2000);
    return () => clearTimeout(timer);
  }, [invalid]);

  function leave() {
    back(() => {
      router.replace("/settings/apps");
    });
  }
  return (
    <View fullScreen position="relative" backgroundColor="backgroundSoft">
      <Scanner
        onClose={leave}
        onScan={(data) => {
          if (!follow(data)) {
            setInvalid(true);
            return false;
          }
          leave();
          return true;
        }}
      >
        {invalid && <ScanError>{t("This code doesn’t connect to an app. Try another one.")}</ScanError>}
      </Scanner>
    </View>
  );
}
