import React, { use } from "react";

import { getTokens, Square } from "tamagui";

import Animation from "./Animation";
import ExaSpinner from "./Spinner";
import { Check } from "../../generated/icons/Check";
import { X } from "../../generated/icons/X";
import OutcomeContext from "../context/OutcomeContext";

export default function Tile({ tone }: { tone: "error" | "pending" | "processing" | "success" }) {
  const outcome = use(OutcomeContext);
  const { iconSize, iconStroke } = getTokens();
  const { background, color, trigger } = tones[tone];
  const Icon = tone === "success" ? Check : X;
  const settled = tone === "success" || tone === "error";
  const covered = settled && outcome?.covered;
  const square = (
    <Square ref={covered ? outcome.to : undefined} size="s10" borderRadius="r4" backgroundColor={background}>
      {settled ? (
        <Icon size={iconSize.xxl.val} color={color} strokeWidth={iconStroke.xs.val} />
      ) : (
        <ExaSpinner backgroundColor="transparent" color={color} />
      )}
    </Square>
  );
  if (covered) return square;
  return (
    <Animation
      ref={outcome?.to}
      name="status"
      trigger={trigger}
      colors={tone === "processing" ? { info: color, infoSoft: background } : undefined}
      width="s11"
      height="s11"
      margin={-8}
      fallback={square}
    />
  );
}

const tones = {
  error: { background: "interactiveBaseErrorSoftDefault", color: "uiErrorSecondary", trigger: "fail" },
  pending: { background: "backgroundStrong", color: "uiNeutralPrimary", trigger: "wait" },
  processing: { background: "interactiveBaseInformationSoftDefault", color: "uiInfoSecondary", trigger: "wait" },
  success: { background: "interactiveBaseSuccessSoftDefault", color: "uiSuccessSecondary", trigger: "succeed" },
} as const;
