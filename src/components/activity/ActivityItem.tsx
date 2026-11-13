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

import chain from "@exactly/common/generated/chain";

import ActivityIcon from "./ActivityIcon";
import payState from "./payState";
import isProcessing from "../../utils/isProcessing";
import { offrampAmount, offrampState } from "../../utils/offramp";
import overcharge from "../../utils/overcharge";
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
  stackProps,
}: {
  height?: number;
  isLast: boolean;
  item: Item;
  stackProps?: React.ComponentProps<typeof XStack>;
}) {
  const { data: country } = useQuery({ queryKey: ["user", "country"] });
  const pay = item.type === "pay" ? payState(item) : undefined;
  const record = item.type === "sent" ? item.offramp : undefined;
  const offramp = record && ({ currency: record.currency, state: offrampState(record) } as const);
  const fiatAmount =
    record && "amount" in item && item.amount !== undefined ? offrampAmount(record, Math.abs(item.amount)) : undefined;
  const declined =
    (item.type === "panda" && item.status === "declined") || pay === "failed" || offramp?.state === "failed";
  const refundFailed = pay === "refundFailed";
  const processing =
    (item.type === "panda" && !declined && country === "US" && isProcessing(item.timestamp)) ||
    pay === "processing" ||
    pay === "refunding" ||
    offramp?.state === "processing";
  const refund = (item.type === "panda" && item.usdAmount < 0) || pay === "refunded";
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const extra =
    !declined && "markup" in item && item.markup && item.usdAmount > 0
      ? overcharge(item.usdAmount, item.markup, language)
      : undefined;
  return (
    <XStack
      height={height}
      gap="s4"
      alignItems="center"
      paddingHorizontal="s4"
      paddingTop="s3"
      paddingBottom={isLast ? "s4" : "s3"}
      cursor="pointer"
      onPress={() => {
        router.navigate({ pathname: "/activity-details", params: { id: item.id } });
      }}
      backgroundColor="backgroundMild"
      {...stackProps}
    >
      <ActivityIcon item={item} offramp={offramp} pay={pay} processing={processing} refund={refund} variant="row" />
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
                ? offramp
                  ? t("Transfer failed")
                  : t("Payment failed")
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
                (!offramp || offramp.state === "completed") &&
                "timestamp" in item &&
                format(item.timestamp, "yyyy-MM-dd")}
            </Text>
          </YStack>
          {"usdAmount" in item || "amount" in item ? (
            <YStack gap="s2">
              {"usdAmount" in item && item.usdAmount !== undefined && (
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
              )}
              {record && fiatAmount ? (
                <Text sensitive secondary caption textAlign="right">
                  {`${record.currency} ${fiatAmount.toLocaleString(language, {
                    minimumFractionDigits: Number.isInteger(fiatAmount) ? 0 : 2,
                    maximumFractionDigits: 2,
                  })}`}
                </Text>
              ) : "amount" in item && item.amount ? (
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
      title = item.offramp ? t("Bank transfer") : t("Sent");
      break;
    case "repay":
      title = t("Debt payment");
      break;
    case "pay":
      title = item.merchant?.name ?? t("Payment");
      break;
    case "loan":
      title = t("Loan");
      break;
    case "rollover":
      title = t("Debt rollover");
      break;
    case "swap":
      title = t("Swapped {{from}} for {{to}}", { from: item.from.currency, to: item.currency });
      break;
    case "liquidation":
      title = t("Liquidation");
      break;
    case "bridge":
      title = item.destinationChainId === chain.id ? t("Received from another network") : t("Sent to another network");
      break;
    default:
      title = undefined;
  }
  title ??= t("Unknown");
  return title;
}
