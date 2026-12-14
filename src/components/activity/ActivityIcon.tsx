import React from "react";
import { useTranslation } from "react-i18next";
import { Platform } from "react-native";

import { getTokens, Square } from "tamagui";

import CategoryIcon, { category } from "./CategoryIcon";
import PayIcon, { payIcons } from "./PayIcon";
import { ArrowDownToLine } from "../../generated/icons/ArrowDownToLine";
import { ArrowUpFromLine } from "../../generated/icons/ArrowUpFromLine";
import { CircleDollarSign } from "../../generated/icons/CircleDollarSign";
import { CircleX } from "../../generated/icons/CircleX";
import { ClockAlert } from "../../generated/icons/ClockAlert";
import { Import } from "../../generated/icons/Import";
import { SquareDashed } from "../../generated/icons/SquareDashed";
import Flag from "../qr/Flag";
import Animation from "../shared/Animation";
import Image from "../shared/Image";
import View from "../shared/View";

import type payState from "./payState";
import type { offrampState } from "../../utils/offramp";
import type { ActivityItem } from "../../utils/queryClient";

export default function ActivityIcon({
  item,
  offramp,
  pay,
  processing = false,
  refund = false,
  variant,
}: {
  item: Pick<ActivityItem, "type"> & {
    merchant?: { icon?: string | undefined; mcc?: string | undefined; name: string };
  };
  offramp?: undefined | { currency: string; state: ReturnType<typeof offrampState> };
  pay?: ReturnType<typeof payState>;
  processing?: boolean;
  refund?: boolean;
  variant: keyof typeof variants;
}) {
  const { t } = useTranslation();
  const size = variants[variant];
  const card = item.type === "panda" || (item.type === "card" && variant === "details");
  const uri = card && !refund && !processing ? item.merchant?.icon : undefined;
  const square = (
    <Square size={size.frame} borderRadius={size.radius} backgroundColor={uri ? "white" : "backgroundStrong"}>
      {pay ? (
        <PayIcon state={pay} size={getTokens().iconSize[size.pay].val} />
      ) : offramp?.state === "failed" ? (
        <CircleX size={getTokens().iconSize[size.pay].val} color="uiErrorSecondary" />
      ) : offramp?.state === "processing" ? (
        <ClockAlert {...size.icon} color="interactiveOnBaseWarningSoft" />
      ) : offramp ? (
        <Flag currency={offramp.currency} size={getTokens().iconSize[size.pay].val} />
      ) : uri ? (
        <Image source={{ uri }} recyclingKey={uri} width={size.logo} height={size.logo} contentFit="contain" />
      ) : refund ? (
        <Import {...size.icon} color="uiSuccessSecondary" />
      ) : processing ? (
        <ClockAlert {...size.icon} color="interactiveOnBaseWarningSoft" />
      ) : card || item.type === "card" ? (
        <CategoryIcon {...size.icon} mcc={card ? item.merchant?.mcc : undefined} color="uiNeutralPrimary" />
      ) : item.type === "received" ? (
        <ArrowDownToLine {...size.icon} color="interactiveOnBaseSuccessSoft" />
      ) : item.type === "sent" ? (
        <ArrowUpFromLine {...size.icon} color="interactiveOnBaseErrorSoft" />
      ) : item.type === "repay" ? (
        <CircleDollarSign {...size.icon} color="interactiveOnBaseErrorSoft" />
      ) : (
        <SquareDashed {...size.icon} color="uiNeutralPrimary" />
      )}
    </Square>
  );
  if (variant !== "details" || uri || offramp) return square;
  const [icon, label] = category(item.merchant?.mcc);
  const artboard = pay
    ? payIcons[pay]
    : refund
      ? payIcons.refunded
      : processing
        ? payIcons.processing
        : card
          ? ({ name: icon, color: "uiNeutralPrimary", label: t(label) } as const)
          : undefined;
  if (!artboard) {
    return item.type === "received" || item.type === "sent" ? (
      <Animation name={item.type} width="s11" height="s11" margin={-8} fallback={square} />
    ) : (
      square
    );
  }
  const animation = (
    <Animation
      name="icons"
      artboard={artboard.name}
      colors={{ accent: artboard.color }}
      width="s11"
      height="s11"
      margin={-8}
      fallback={square}
    />
  );
  if (!("label" in artboard)) return animation;
  return (
    <View accessible role="img" aria-label={artboard.label} {...(Platform.OS === "web" && { title: artboard.label })}>
      {animation}
    </View>
  );
}

const variants = {
  row: { frame: "s7", radius: "r3", logo: 26, pay: "lg", icon: {} },
  details: { frame: "s10", radius: "r4", logo: 52, pay: "xxl", icon: { size: 48, strokeWidth: 2 } },
} as const;
