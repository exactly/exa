import React from "react";
import { useTranslation } from "react-i18next";

import { Separator, XStack, YStack } from "tamagui";

import shortenHex from "@exactly/common/shortenHex";

import TransactionDetails from "./TransactionDetails";
import AssetLogo from "../../shared/AssetLogo";
import Text from "../../shared/Text";
import ActivityIcon from "../ActivityIcon";
import offrampState from "../offrampState";

import type { ActivityItem } from "../../../utils/queryClient";

export default function SentActivity({ item }: { item: Extract<ActivityItem, { type: "sent" }> }) {
  const { amount, usdAmount, currency, offramp } = item;
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const state = offramp && offrampState(offramp);
  const fiat = (value: number) =>
    value.toLocaleString(language, {
      style: "currency",
      currency: offramp?.currency,
      minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
      maximumFractionDigits: 2,
    });
  return (
    <>
      <YStack gap="s7" paddingBottom="s9">
        <XStack justifyContent="center" alignItems="center">
          <ActivityIcon
            item={item}
            offramp={offramp && state && { currency: offramp.currency, state }}
            variant="details"
          />
        </XStack>
        <YStack gap="s4_5" justifyContent="center" alignItems="center">
          <Text
            body
            textAlign="center"
            color={
              state === "failed"
                ? "uiErrorSecondary"
                : state === "processing"
                  ? "interactiveOnBaseWarningSoft"
                  : "uiNeutralSecondary"
            }
          >
            {state === "failed" ? t("Transfer failed") : state === "processing" ? t("Processing...") : t("Sent to")}
            {state !== "failed" && state !== "processing" && (
              <Text emphasized primary body>
                &nbsp;
                {offramp ? (offramp.destination ?? offramp.currency) : shortenHex(item.receiver)}
              </Text>
            )}
          </Text>
          <Text title primary strikeThrough={state === "failed"} color="uiErrorSecondary">
            {offramp?.amount
              ? fiat(offramp.amount)
              : `$${usdAmount.toLocaleString(language, { style: "decimal", minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
          </Text>
          <XStack gap="s3" alignItems="center">
            <Text emphasized subHeadline color="uiNeutralSecondary">
              {amount.toLocaleString(language, { maximumFractionDigits: 8, minimumFractionDigits: 0 })}
              &nbsp;
              {currency}
            </Text>
            <AssetLogo symbol={currency} width={16} height={16} />
          </XStack>
        </YStack>
      </YStack>
      <YStack flex={1} gap="s7">
        {offramp && (
          <YStack gap="s4">
            <YStack gap="s4">
              <Text emphasized headline>
                {t("Transfer details")}
              </Text>
              <Separator height={1} borderColor="borderNeutralSoft" />
            </YStack>
            <YStack gap="s3_5">
              {offramp.amount !== undefined && (
                <XStack justifyContent="space-between">
                  <Text emphasized footnote color="uiNeutralSecondary">
                    {t("Amount")}
                  </Text>
                  <Text callout color="uiNeutralPrimary">
                    {fiat(offramp.amount)}
                  </Text>
                </XStack>
              )}
              {offramp.quote !== undefined && (
                <XStack justifyContent="space-between">
                  <Text emphasized footnote color="uiNeutralSecondary">
                    {t("Exchange rate")}
                  </Text>
                  <Text callout color="uiNeutralPrimary">
                    {`1 USDC = ${offramp.quote.toLocaleString(language, { maximumFractionDigits: 2 })} ${offramp.currency}`}
                  </Text>
                </XStack>
              )}
              {offramp.destination && (
                <XStack justifyContent="space-between" gap="s4">
                  <Text emphasized footnote color="uiNeutralSecondary">
                    {t("Destination")}
                  </Text>
                  <Text callout color="uiNeutralPrimary" flexShrink={1} textAlign="right">
                    {offramp.destination}
                  </Text>
                </XStack>
              )}
            </YStack>
          </YStack>
        )}
        <TransactionDetails item={item} />
      </YStack>
    </>
  );
}
