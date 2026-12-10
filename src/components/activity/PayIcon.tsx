import React from "react";

import { CircleHelp } from "../../generated/icons/CircleHelp";
import { CircleX } from "../../generated/icons/CircleX";
import { ClockAlert } from "../../generated/icons/ClockAlert";
import { Import } from "../../generated/icons/Import";
import { QrCode } from "../../generated/icons/QrCode";

import type payState from "./payState";

export default function PayIcon({ state, size }: { size: number; state: ReturnType<typeof payState> }) {
  switch (state) {
    case "refunded":
      return <Import size={size} color="uiSuccessSecondary" />;
    case "failed":
    case "refundFailed":
      return <CircleX size={size} color="uiErrorSecondary" />;
    case "unconfirmed":
      return <CircleHelp size={size} color="uiNeutralSecondary" />;
    case "processing":
    case "refunding":
      return <ClockAlert size={size} color="interactiveOnBaseWarningSoft" />;
    case "completed":
      return <QrCode size={size} color="uiNeutralPrimary" />;
  }
}
