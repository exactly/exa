import React from "react";
import { useTranslation } from "react-i18next";

import { Square, XStack, YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import PaymentDetails from "./PaymentDetails";
import PurchaseDetails from "./PurchaseDetails";
import TransactionDetails from "./TransactionDetails";
import { ClockAlert } from "../../../generated/icons/ClockAlert";
import { Import } from "../../../generated/icons/Import";
import isProcessing from "../../../utils/isProcessing";
import overcharge from "../../../utils/overcharge";
import Image from "../../shared/Image";
import InfoAlert from "../../shared/InfoAlert";
import Text from "../../shared/Text";
import CategoryIcon from "../CategoryIcon";

import type { CreditActivity, DebitActivity, InstallmentsActivity, PandaActivity } from "@exactly/server/api/activity";

export default function CardActivity({
  item,
}: {
  item: CreditActivity | DebitActivity | InstallmentsActivity | PandaActivity;
}) {
  const { data: country } = useQuery({ queryKey: ["user", "country"] });
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const processing = country === "US" && isProcessing(item.timestamp);
  const refund = item.usdAmount < 0;
  const extra =
    item.usdAmount > 0 && "markup" in item && item.markup && !("status" in item && item.status === "declined")
      ? overcharge(item.usdAmount, item.markup, language)
      : undefined;
  return (
    <>
      <YStack gap="s7" paddingBottom="s9">
        <XStack justifyContent="center" alignItems="center">
          <Square borderRadius="r4" backgroundColor="backgroundStrong" size="s10">
            {refund ? (
              <Import size={48} color="uiSuccessSecondary" strokeWidth={2} />
            ) : processing ? (
              <ClockAlert size={48} color="interactiveOnBaseWarningSoft" strokeWidth={2} />
            ) : item.merchant.icon ? (
              <Square size="s10" borderRadius="r4" backgroundColor="white">
                <Image source={{ uri: item.merchant.icon }} width={52} height={52} contentFit="contain" />
              </Square>
            ) : (
              <CategoryIcon mcc={item.merchant.mcc} size={48} color="uiNeutralPrimary" strokeWidth={2} />
            )}
          </Square>
        </XStack>
        <YStack gap="s4_5" justifyContent="center" alignItems="center">
          <Text
            body
            color={refund ? "uiNeutralSecondary" : processing ? "interactiveOnBaseWarningSoft" : "uiNeutralPrimary"}
          >
            {refund ? t("Refund") : processing ? t("Processing...") : t("Paid")}
            <Text emphasized primary body whiteSpace="web:normal">
              &nbsp;
              {item.merchant.name}
            </Text>
          </Text>
          <Text title primary color={refund ? "uiSuccessSecondary" : "uiNeutralPrimary"}>
            {`$${Math.abs(item.usdAmount).toLocaleString(language, { style: "decimal", minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
          </Text>
          <Text secondary body>
            {item.merchant.name}
          </Text>
        </YStack>
      </YStack>
      <YStack gap="s7">
        {extra && (
          <InfoAlert
            exiting={null}
            variant="warning"
            title={
              extra.exact
                ? t(
                    "Looks like you paid about {{extra}} extra. The merchant charged this purchase in dollars at its own exchange rate. Next time the terminal asks, choose the local currency.",
                    { extra: extra.low },
                  )
                : t(
                    "Looks like you paid {{low}} to {{high}} extra. The merchant charged this purchase in dollars at its own exchange rate. Next time the terminal asks, choose the local currency.",
                    { low: extra.low, high: extra.high },
                  )
            }
          />
        )}
        {item.type === "panda" ? (
          <>
            {item.operations.map((operation) => (
              <YStack key={operation.transactionHash} gap="s7">
                <PurchaseDetails item={operation} />
                {item.usdAmount > 0 && <PaymentDetails item={operation} />}
              </YStack>
            ))}
            {item.operations[0] && <TransactionDetails item={item.operations[0]} />}
          </>
        ) : (
          <>
            <PurchaseDetails item={item} />
            <PaymentDetails item={item} />
            <TransactionDetails item={item} />
          </>
        )}
      </YStack>
    </>
  );
}
