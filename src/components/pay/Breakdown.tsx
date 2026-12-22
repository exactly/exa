import React, { useMemo } from "react";
import { useTranslation } from "react-i18next";

import { useRouter } from "expo-router";

import { Separator, XStack, YStack } from "tamagui";

import { MATURITY_INTERVAL } from "@exactly/lib";

import { Coins } from "../../generated/icons/Coins";
import { CreditCard } from "../../generated/icons/CreditCard";
import { FileText } from "../../generated/icons/FileText";
import { ReceiptText } from "../../generated/icons/ReceiptText";
import reportError from "../../utils/reportError";
import statement from "../../utils/statement";
import useStatement from "../../utils/useStatement";
import InfoAlert from "../shared/InfoAlert";
import Skeleton from "../shared/Skeleton";
import Text from "../shared/Text";

export default function Breakdown({
  maturity,
  onBack,
  onClose,
}: {
  maturity: number;
  onBack?: () => void;
  onClose: () => void;
}) {
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const router = useRouter();
  const { data, isLoading, isError, isFetching, refetch } = useStatement(maturity);
  const { cards, paid, discount, due } = useMemo(() => statement(data ?? []), [data]);

  const money = (value: number) => value.toLocaleString(language, { style: "currency", currency: "USD" });
  const day = (value: number) =>
    new Date(value * 1000).toLocaleDateString(language, { year: "numeric", month: "long", day: "numeric" });

  return (
    <YStack gap="s5">
      <YStack gap="s2">
        <XStack justifyContent="space-between" alignItems="center">
          <Text emphasized title3>
            {t("Summary")}
          </Text>
          <XStack
            gap="s2"
            alignItems="center"
            cursor="pointer"
            onPress={() => {
              onClose();
              router.navigate({ pathname: "/statement", params: { maturity: String(maturity) } });
            }}
          >
            <Text emphasized subHeadline color="interactiveBaseBrandDefault">
              {t("View statement")}
            </Text>
            <FileText size={20} color="interactiveBaseBrandDefault" />
          </XStack>
        </XStack>
        <Text footnote color="uiNeutralSecondary">
          {t("{{start}} to {{end}}", { start: day(maturity - MATURITY_INTERVAL), end: day(maturity) })}
        </Text>
      </YStack>

      {isLoading ? (
        <YStack gap="s3">
          <Skeleton height={44} width="100%" radius={12} />
          <Skeleton height={44} width="100%" radius={12} />
          <Skeleton height={44} width="100%" radius={12} />
        </YStack>
      ) : isError && !data ? (
        <InfoAlert
          variant="error"
          exiting={null}
          title={t("Couldn't load your statement. Please try again.")}
          actionText={t("Retry")}
          loading={isFetching}
          onPress={() => {
            refetch().catch(reportError);
          }}
        />
      ) : (
        <YStack gap="s4">
          {cards.map((card) => (
            <XStack key={card.id} gap="s3" alignItems="center">
              <CreditCard size={16} color="uiNeutralSecondary" />
              <Text flex={1} subHeadline color="uiNeutralPrimary">
                {t("**** {{lastFour}} installments", { lastFour: card.lastFour })}
              </Text>
              <Text sensitive emphasized subHeadline color="uiNeutralPrimary">
                {money(card.total)}
              </Text>
            </XStack>
          ))}
          <Separator borderColor="borderNeutralSoft" />
          {paid > 0 && (
            <>
              <XStack gap="s3" alignItems="center">
                <Coins size={16} color="uiNeutralSecondary" />
                <YStack flex={1} gap="s1">
                  <Text subHeadline color="uiNeutralPrimary">
                    {t("Payments")}
                  </Text>
                  {discount >= 0.01 && (
                    <Text footnote color="uiSuccessSecondary">
                      {t("{{amount}} discount", { amount: money(discount) })}
                    </Text>
                  )}
                </YStack>
                <Text sensitive emphasized subHeadline color="uiNeutralPrimary">
                  {money(-paid)}
                </Text>
              </XStack>
              <Separator borderColor="borderNeutralSoft" />
            </>
          )}
          <XStack gap="s3" alignItems="center">
            <ReceiptText size={16} color="uiNeutralSecondary" />
            <YStack flex={1} gap="s1">
              <Text emphasized subHeadline color="uiNeutralPrimary">
                {t("Total due")}
              </Text>
              <Text footnote color="uiNeutralSecondary">
                {day(maturity)}
              </Text>
            </YStack>
            <Text sensitive emphasized title3 color="uiNeutralPrimary">
              {money(due)}
            </Text>
          </XStack>
        </YStack>
      )}

      {onBack && (
        <Text
          emphasized
          subHeadline
          color="interactiveBaseBrandDefault"
          cursor="pointer"
          alignSelf="center"
          paddingVertical="s3"
          onPress={onBack}
        >
          {t("Back")}
        </Text>
      )}
    </YStack>
  );
}
