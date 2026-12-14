import React from "react";

import { CircleX } from "../../generated/icons/CircleX";
import { ClockAlert } from "../../generated/icons/ClockAlert";
import { Import } from "../../generated/icons/Import";
import { QrCode } from "../../generated/icons/QrCode";

import type payState from "./payState";

export default function PayIcon({ state, size }: { size: number; state: ReturnType<typeof payState> }) {
  const { icon: Icon, color } = payIcons[state];
  return <Icon size={size} color={color} />;
}

export const payIcons = {
  completed: { icon: QrCode, name: "QrCode", color: "uiNeutralPrimary" },
  failed: { icon: CircleX, name: "CircleX", color: "uiErrorSecondary" },
  processing: { icon: ClockAlert, name: "ClockAlert", color: "interactiveOnBaseWarningSoft" },
  refundFailed: { icon: CircleX, name: "CircleX", color: "uiErrorSecondary" },
  refunded: { icon: Import, name: "Import", color: "uiSuccessSecondary" },
  refunding: { icon: ClockAlert, name: "ClockAlert", color: "interactiveOnBaseWarningSoft" },
} as const;
