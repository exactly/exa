import React from "react";
import { useTranslation } from "react-i18next";

import activityEmpty from "../../assets/images/activity-empty.webp";
import EmptyState from "../shared/Empty";
import Image from "../shared/Image";

export default function Empty() {
  const { t } = useTranslation();
  return (
    <EmptyState
      title={t("No activity yet")}
      description={t(
        "Nothing to see here for now. Once you add funds or make a payment, all your account activity will appear in this section.",
      )}
      fallback={
        <Image source={activityEmpty} contentFit="contain" width="100%" aspectRatio={1} paddingHorizontal="s7" />
      }
    />
  );
}
