import React from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";

import { setStringAsync } from "expo-clipboard";

import { toast } from "@tamagui/toast";
import { getTokens, Separator, Square, XStack, YStack } from "tamagui";

import { format } from "date-fns";

import shortenHex from "@exactly/common/shortenHex";

import TransactionDetails from "./TransactionDetails";
import { Copy } from "../../../generated/icons/Copy";
import { QrCode } from "../../../generated/icons/QrCode";
import reportError from "../../../utils/reportError";
import Text from "../../shared/Text";
import PayIcon from "../PayIcon";
import payState from "../payState";

import type { ActivityItem } from "../../../utils/queryClient";

export default function PayActivity({ item }: { item: Extract<ActivityItem, { type: "pay" }> }) {
  const { amount, currency, id, merchant, rate, timestamp, usdAmount } = item;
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
                  : state === "refunded"
                    ? "uiNeutralSecondary"
                    : "uiNeutralPrimary"
            }
          >
            {
              {
                completed: t("Paid"),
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
          {state === "refundFailed" && (
            <Text footnote color="uiNeutralSecondary" textAlign="center">
              {t("Contact our support team for more details.")}
            </Text>
          )}
        </YStack>
      </YStack>
      <YStack flex={1} gap="s7">
        <YStack gap="s4">
          <YStack gap="s4">
            <Text emphasized headline>
              {t("Purchase details")}
            </Text>
            <Separator height={1} borderColor="borderNeutralSoft" />
          </YStack>
          <YStack gap="s3_5">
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
            <XStack justifyContent="space-between">
              <Text emphasized footnote color="uiNeutralSecondary">
                {t("ID")}
              </Text>
              <Pressable
                onPress={() => {
                  setStringAsync(id)
                    .then(() => {
                      toast.success(t("Operation ID copied!"), { duration: 1000 });
                    })
                    .catch(reportError);
                }}
                hitSlop={15}
              >
                <XStack gap="s3">
                  <Text callout color="uiNeutralPrimary">
                    {shortenHex(id)}
                  </Text>
                  <Copy size={getTokens().iconSize.md.val} color="uiNeutralPrimary" />
                </XStack>
              </Pressable>
            </XStack>
            <XStack justifyContent="space-between">
              <Text emphasized footnote color="uiNeutralSecondary">
                {t("Date")}
              </Text>
              <Text callout color="uiNeutralPrimary">
                {format(timestamp, "yyyy-MM-dd")}
              </Text>
            </XStack>
            <XStack justifyContent="space-between">
              <Text emphasized footnote color="uiNeutralSecondary">
                {t("Time")}
              </Text>
              <Text callout color="uiNeutralPrimary">
                {format(timestamp, "HH:mm:ss")}
              </Text>
            </XStack>
          </YStack>
        </YStack>
        <YStack gap="s4">
          <YStack gap="s4">
            <Text emphasized headline>
              {t("Payment details")}
            </Text>
            <Separator height={1} borderColor="borderNeutralSoft" />
          </YStack>
          <XStack justifyContent="space-between">
            <Text emphasized footnote color="uiNeutralSecondary">
              {t("Mode")}
            </Text>
            <XStack alignItems="center" gap="s2">
              <Text primary callout>
                {t("QR code")}
              </Text>
              <QrCode size={getTokens().iconSize.md.val} color="uiBrandPrimary" />
            </XStack>
          </XStack>
        </YStack>
        {item.operations
          .filter((operation) => operation.usdAmount < 0)
          .map((refund) => (
            <YStack key={refund.id} gap="s4">
              <YStack gap="s4">
                <Text emphasized headline>
                  {t("Refund details")}
                </Text>
                <Separator height={1} borderColor="borderNeutralSoft" />
              </YStack>
              <YStack gap="s3_5">
                <XStack justifyContent="space-between">
                  <Text emphasized footnote color="uiNeutralSecondary">
                    {t("Amount")}
                  </Text>
                  <Text callout color="uiNeutralPrimary">
                    {`${refund.currency} ${Math.abs(refund.amount).toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
                  </Text>
                </XStack>
                {refund.timestamp && (
                  <>
                    <XStack justifyContent="space-between">
                      <Text emphasized footnote color="uiNeutralSecondary">
                        {t("Date")}
                      </Text>
                      <Text callout color="uiNeutralPrimary">
                        {format(refund.timestamp, "yyyy-MM-dd")}
                      </Text>
                    </XStack>
                    <XStack justifyContent="space-between">
                      <Text emphasized footnote color="uiNeutralSecondary">
                        {t("Time")}
                      </Text>
                      <Text callout color="uiNeutralPrimary">
                        {format(refund.timestamp, "HH:mm:ss")}
                      </Text>
                    </XStack>
                  </>
                )}
              </YStack>
            </YStack>
          ))}
        <TransactionDetails item={item} />
      </YStack>
    </>
  );
}
