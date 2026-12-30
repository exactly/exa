import React from "react";
import { useTranslation } from "react-i18next";

import Text from "./Text";

export default function UpgradeNote() {
  const { t } = useTranslation();
  return (
    <Text caption secondary centered>
      {t("This will also upgrade your account.")}
    </Text>
  );
}
