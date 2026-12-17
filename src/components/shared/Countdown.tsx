import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import Text from "./Text";

export default function Countdown({ until }: { until: number }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <Text secondary caption>
      {t("Updates in {{seconds}}s", { seconds: Math.max(0, Math.ceil((until - now) / 1000)) })}
    </Text>
  );
}
