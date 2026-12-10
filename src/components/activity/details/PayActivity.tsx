import React from "react";
import { useTranslation } from "react-i18next";

import { getTokens, Separator, Square, XStack, YStack } from "tamagui";

import TransactionDetails from "./TransactionDetails";
import Text from "../../shared/Text";
import PayIcon from "../PayIcon";
import payState from "../payState";

import type { ActivityItem } from "../../../utils/queryClient";

export default function PayActivity({ item }: { item: Extract<ActivityItem, { type: "pay" }> }) {
  const { amount, currency, merchant, rate, usdAmount } = item;
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const state = payState(item);
  return (
    <>
      <YStack gap="s7" paddingBottom="s9">
        <XStack justifyContent="center" alignItems="center">
          <Square borderRadius="r4" backgroundColor="backgroundStrong" size="s10">
            <PayIcon state={state} size={getTokens().iconSize.xxl.val} />
          </Square>
        </XStack>
        <YStack gap="s4_5" justifyContent="center" alignItems="center">
          <Text
            body
            textAlign="center"
            color={
              state === "failed" || state === "refundFailed"
                ? "uiErrorSecondary"
                : state === "processing" || state === "refunding"
                  ? "interactiveOnBaseWarningSoft"
                  : state === "refunded" || state === "unconfirmed"
                    ? "uiNeutralSecondary"
                    : "uiNeutralPrimary"
            }
          >
            {
              {
                completed: t("Paid"),
                unconfirmed: t("Payment unconfirmed"),
                failed: t("Payment failed"),
                processing: t("Processing..."),
                refundFailed: t("Refund failed"),
                refunded: t("Payment refunded"),
                refunding: t("Refunding..."),
              }[state]
            }
            {merchant && (
              <Text emphasized primary body whiteSpace="web:normal">
                &nbsp;
                {merchant.name}
              </Text>
            )}
          </Text>
          <Text title primary strikeThrough={state === "refunded"} color="uiNeutralPrimary">
            {`$${usdAmount.toLocaleString(language, { style: "decimal", minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
          </Text>
          {amount !== undefined && currency && (
            <Text emphasized subHeadline color="uiNeutralSecondary">
              {`${currency} ${amount.toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
            </Text>
          )}
          {(state === "refundFailed" || state === "unconfirmed") && (
            <Text footnote color="uiNeutralSecondary" textAlign="center">
              {t("Contact our support team for more details.")}
            </Text>
          )}
        </YStack>
      </YStack>
      <YStack flex={1} gap="s7">
        {(merchant ?? (amount !== undefined && currency)) && (
          <YStack gap="s4">
            <YStack gap="s4">
              <Text emphasized headline>
                {t("Payment details")}
              </Text>
              <Separator height={1} borderColor="borderNeutralSoft" />
            </YStack>
            <YStack gap="s3_5">
              {merchant && (
                <XStack justifyContent="space-between" gap="s4">
                  <Text emphasized footnote color="uiNeutralSecondary">
                    {t("Merchant")}
                  </Text>
                  <Text callout color="uiNeutralPrimary" textAlign="right" flexShrink={1}>
                    {merchant.name}
                  </Text>
                </XStack>
              )}
              {amount !== undefined && currency && (
                <XStack justifyContent="space-between">
                  <Text emphasized footnote color="uiNeutralSecondary">
                    {t("Amount")}
                  </Text>
                  <Text callout color="uiNeutralPrimary">
                    {`${currency} ${amount.toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
                  </Text>
                </XStack>
              )}
              {rate !== undefined && currency && (
                <XStack justifyContent="space-between">
                  <Text emphasized footnote color="uiNeutralSecondary">
                    {t("Exchange rate")}
                  </Text>
                  <Text callout color="uiNeutralPrimary">
                    {`1 USD = ${rate.toLocaleString(language, { maximumFractionDigits: 2 })} ${currency}`}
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
