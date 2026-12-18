import React from "react";
import { useTranslation } from "react-i18next";

import { Settings } from "../../generated/icons/Settings";
import ErrorDialog from "../shared/ErrorDialog";

export default function ScreenLockDialog({
  open,
  onClose,
  onLock,
}: {
  onClose: () => void;
  onLock: () => void;
  open: boolean;
}) {
  const { t } = useTranslation();
  return (
    <ErrorDialog
      open={open}
      title={t("Set up a screen lock")}
      description={t(
        "Your passkey needs a screen lock to keep it safe. Open Settings and set up a PIN, pattern or password. Then come back and try again.",
      )}
      action={{
        icon: <Settings />,
        label: t("Go to Settings"),
        onPress: () => {
          onClose();
          onLock();
        },
      }}
      onClose={onClose}
    />
  );
}
