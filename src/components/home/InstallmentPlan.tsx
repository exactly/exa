import React from "react";
import type { ComponentPropsWithoutRef } from "react";
import { useTranslation } from "react-i18next";

import { XStack, YStack } from "tamagui";

import { Info } from "../../generated/icons/Info";
import { presentArticle } from "../../utils/intercom";
import { getPromoMonths, isPromoted } from "../../utils/promo";
import reportError from "../../utils/reportError";
import IconButton from "../shared/IconButton";
import Skeleton from "../shared/Skeleton";
import Text from "../shared/Text";

import type useInstallmentRates from "../../utils/useInstallmentRates";

export default function InstallmentPlan({
  installment,
  rates,
  selected,
  ...properties
}: ComponentPropsWithoutRef<typeof YStack> & {
  installment: number;
  rates: ReturnType<typeof useInstallmentRates>;
  selected: boolean;
}) {
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const entry = rates?.installments[installment - 1];
  const rateLabel =
    entry?.payments === undefined
      ? null
      : t("{{rate}} APR", {
          rate: (Number(entry.rate) / 1e18).toLocaleString(language, {
            style: "percent",
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          }),
        });
  const promoted = isPromoted(installment) && rateLabel !== null;
  const accentColor = promoted ? "interactiveBaseSuccessDefault" : "cardCreditInteractive";
  return (
    <YStack
      role="radio"
      aria-checked={selected}
      borderRadius="r3"
      alignItems="center"
      justifyContent="center"
      gap="s3_5"
      backgroundColor={selected ? accentColor : "transparent"}
      borderWidth={1}
      borderColor={selected || promoted ? accentColor : "cardCreditBorder"}
      transition={{ preset: "quick", properties: "transform" }}
      scale="press:0.96"
      cursor="pointer"
      {...properties}
    >
      <Text title2 emphasized color={selected ? "cardCreditText" : accentColor}>
        {installment}
      </Text>
      {promoted ? (
        <YStack alignItems="center" gap="s1">
          <Text caption2 emphasized color={selected ? "cardCreditText" : accentColor} numberOfLines={1}>
            {t("0% APR*")}
          </Text>
          <Text
            caption2
            color={selected ? "cardCreditText" : "uiNeutralSecondary"}
            numberOfLines={1}
            textDecorationLine="line-through"
            opacity={0.6}
          >
            {rateLabel}
          </Text>
        </YStack>
      ) : rates ? (
        <Text caption2 color={selected ? "cardCreditText" : "uiNeutralSecondary"} numberOfLines={1}>
          {rateLabel ?? t("N/A")}
        </Text>
      ) : (
        <Skeleton height={12} width={48} />
      )}
    </YStack>
  );
}

export function PromoNote() {
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const { promoEnd, refund } = getPromoMonths(language);
  return (
    <YStack backgroundColor="interactiveBaseSuccessDefault" borderRadius="r3" padding="s4" gap="s1" alignItems="center">
      <XStack alignItems="center" gap="s2">
        <Text emphasized subHeadline color="interactiveOnBaseSuccessDefault">
          {t("*0% interest promo through {{month}}", { month: promoEnd })}
        </Text>
        <IconButton
          icon={Info}
          size={16}
          color="interactiveOnBaseSuccessDefault"
          aria-label={t("More info")}
          onPress={() => {
            presentArticle("14424639").catch(reportError);
          }}
        />
      </XStack>
      <Text caption2 color="interactiveOnBaseSuccessDefault">
        {t("Applies only for 1, 2, or 3 installments. Interest is reimbursed in early {{month}}.", {
          month: refund,
        })}
      </Text>
    </YStack>
  );
}
