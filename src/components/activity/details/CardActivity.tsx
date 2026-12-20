import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";

import { XStack, YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import PaymentDetails from "./PaymentDetails";
import PurchaseDetails from "./PurchaseDetails";
import TransactionDetails from "./TransactionDetails";
import { Info } from "../../../generated/icons/Info";
import { useProcessing } from "../../../utils/isProcessing";
import overcharge from "../../../utils/overcharge";
import LocalCurrencySheet from "../../home/LocalCurrencySheet";
import Text from "../../shared/Text";
import ActivityIcon from "../ActivityIcon";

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
  const [learn, setLearn] = useState(false);
  const processing = useProcessing(country === "US" ? item.timestamp : undefined);
  const refund = item.usdAmount < 0;
  const extra =
    item.usdAmount > 0 && "markup" in item && item.markup && !("status" in item && item.status === "declined")
      ? overcharge(item.usdAmount, item.markup, language)
      : undefined;
  return (
    <>
      <YStack gap="s7" paddingBottom="s9">
        <XStack justifyContent="center" alignItems="center">
          <ActivityIcon item={item} processing={processing} refund={refund} variant="details" />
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
          <XStack gap="s4" padding="s4" borderRadius="r4" backgroundColor="interactiveBaseWarningSoftDefault">
            <Info size={16} color="interactiveOnBaseWarningSoft" />
            <YStack gap="s3" flex={1}>
              <Text emphasized subHeadline>
                {extra.exact
                  ? t("You paid about {{extra}} extra", { extra: extra.low })
                  : t("You paid {{low}} to {{high}} extra", { low: extra.low, high: extra.high })}
              </Text>
              <Text footnote secondary>
                {extra.exact
                  ? t(
                      "This purchase was charged in dollars instead of local currency. Next time, choose local currency to pay about {{price}}.",
                      { price: extra.price },
                    )
                  : t(
                      "This purchase was charged in dollars instead of local currency. Next time, choose local currency to pay less.",
                    )}
              </Text>
              <Pressable
                role="button"
                onPress={() => {
                  setLearn(true);
                }}
              >
                <Text emphasized footnote color="interactiveOnBaseWarningSoft">
                  {t("Learn more")}
                </Text>
              </Pressable>
            </YStack>
          </XStack>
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
      <LocalCurrencySheet
        open={learn}
        onClose={() => {
          setLearn(false);
        }}
      />
    </>
  );
}
