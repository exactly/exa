import React from "react";
import { useTranslation } from "react-i18next";

import { router } from "expo-router";

import { XStack, YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";
import { format } from "date-fns";
import { getName, registerLocale } from "i18n-iso-countries/index";
import en from "i18n-iso-countries/langs/en.json";
import es from "i18n-iso-countries/langs/es.json";
import pt from "i18n-iso-countries/langs/pt.json";
import { titleCase } from "title-case";

import ActivityIcon from "./ActivityIcon";
import payState from "./payState";
import { useProcessing } from "../../utils/isProcessing";
import overcharge from "../../utils/overcharge";
import usePose from "../../utils/usePose";
import Text from "../shared/Text";

import type { ActivityItem as Item } from "../../utils/queryClient";
import type { TFunction } from "i18next";

registerLocale(en);
registerLocale(es);
registerLocale(pt);

export default function ActivityItem({
  item,
  height,
  isLast,
  selected,
  stackProps,
}: {
  height?: number;
  isLast: boolean;
  item: Item;
  selected?: boolean;
  stackProps?: React.ComponentProps<typeof XStack>;
}) {
  const pose = usePose();
  const { data: country } = useQuery({ queryKey: ["user", "country"] });
  const pay = item.type === "pay" ? payState(item) : undefined;
  const declined = (item.type === "panda" && item.status === "declined") || pay === "failed";
  const refundFailed = pay === "refundFailed";
  const pending = useProcessing(item.type === "panda" && !declined && country === "US" ? item.timestamp : undefined);
  const processing = pending || pay === "processing" || pay === "refunding";
  const refund = (item.type === "panda" && item.usdAmount < 0) || pay === "refunded";
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const extra =
    !declined && item.usdAmount > 0 && "markup" in item && item.markup
      ? overcharge(item.usdAmount, item.markup, language)
      : undefined;
  return (
    <XStack
      height={height}
      gap="s4"
      alignItems="center"
      paddingHorizontal="s4"
      {...(selected !== undefined && { paddingHorizontal: "s3_5", marginHorizontal: "s2", borderRadius: "r3" })}
      paddingTop="s3"
      paddingBottom={isLast ? "s4" : "s3"}
      cursor="pointer"
      onPress={() => {
        if (["card", "pay", "received", "sent", "repay", "panda"].includes(item.type)) {
          if (pose === "wide" || pose === "tall") router.dismissTo({ pathname: "/activity", params: { id: item.id } });
          else router.push({ pathname: "/activity-details", params: { id: item.id } });
        }
      }}
      aria-selected={selected}
      backgroundColor={selected ? "interactiveBaseBrandSoftDefault" : pose ? "backgroundSoft" : "backgroundMild"}
      {...stackProps}
    >
      <ActivityIcon item={item} pay={pay} processing={processing} refund={refund} variant="row" />
      <YStack flex={1} gap="s2">
        <XStack justifyContent="space-between" alignItems="center" gap="s4">
          <YStack gap="s2" flexShrink={1}>
            <Text primary subHeadline numberOfLines={1}>
              {getActivityTitle(item, t)}
            </Text>
            <Text
              secondary
              caption
              numberOfLines={1}
              sensitive={!!extra && !processing}
              color={
                processing || extra
                  ? "interactiveOnBaseWarningSoft"
                  : declined || refundFailed
                    ? "uiErrorSecondary"
                    : "uiNeutralSecondary"
              }
            >
              {declined
                ? t("Payment failed")
                : refundFailed
                  ? t("Refund failed")
                  : refund
                    ? pay
                      ? t("Payment refunded")
                      : t("Refund")
                    : processing
                      ? pay === "refunding"
                        ? t("Refunding...")
                        : t("Processing...")
                      : extra
                        ? extra.exact
                          ? t("Likely {{extra}} extra", { extra: extra.low })
                          : t("Likely {{low}} to {{high}} extra", { low: extra.low, high: extra.high })
                        : (item.type === "card" || item.type === "panda") &&
                          titleCase(
                            [
                              item.merchant.city,
                              item.merchant.state,
                              item.merchant.country && getName(item.merchant.country, language.split("-")[0] ?? "en"),
                            ]
                              .filter((field) => field && field !== "null")
                              .join(", ")
                              .toLowerCase(),
                          )}
              {item.type !== "card" &&
                item.type !== "panda" &&
                (!pay || pay === "completed") &&
                "timestamp" in item &&
                format(item.timestamp, "yyyy-MM-dd")}
            </Text>
          </YStack>
          {"usdAmount" in item ? (
            <YStack gap="s2">
              <XStack alignItems="center" justifyContent="flex-end">
                <Text
                  sensitive
                  emphasized
                  subHeadline
                  textAlign="right"
                  strikeThrough={item.type === "pay" ? refund : declined}
                  color="uiNeutralPrimary"
                >
                  {`$${Math.abs(item.usdAmount).toLocaleString(language, {
                    style: "decimal",
                    minimumFractionDigits: 2,
                    maximumFractionDigits: 2,
                  })}`}
                </Text>
              </XStack>
              {"amount" in item && item.amount ? (
                <Text sensitive secondary caption textAlign="right">
                  {`${"currency" in item && item.currency ? item.currency : ""} ${Math.abs(item.amount).toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: item.type === "pay" || ("currency" in item && item.currency === "USDC") ? 2 : 8 })}`}
                </Text>
              ) : null}
            </YStack>
          ) : null}
        </XStack>
      </YStack>
    </XStack>
  );
}

function getActivityTitle(item: Item, t: TFunction) {
  let title;
  switch (item.type) {
    case "card":
    case "panda":
      title = item.merchant.name;
      break;
    case "received":
      title = t("Received");
      break;
    case "sent":
      title = t("Sent");
      break;
    case "repay":
      title = t("Debt payment");
      break;
    case "pay":
      title = item.merchant?.name ?? t("Payment");
      break;
    default:
      title = undefined;
  }
  title ??= t("Unknown");
  return title;
}
