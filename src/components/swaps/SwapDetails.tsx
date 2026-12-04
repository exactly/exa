import React from "react";
import { useTranslation } from "react-i18next";

import { XStack, YStack } from "tamagui";

import estimate from "../../utils/estimate";
import Skeleton from "../shared/Skeleton";
import Text from "../shared/Text";

import type { Token } from "@lifi/sdk";

export default function SwapDetails({
  exchange,
  fee,
  slippage,
  exchangeRate,
  fromToken,
  toToken,
  networkFeeUSD,
  ownerPays,
  duration,
}: {
  duration?: null | number;
  exchange: string;
  exchangeRate: number;
  fee?: number;
  fromToken: Token;
  networkFeeUSD?: number;
  ownerPays?: boolean;
  slippage: bigint;
  toToken: Token;
}) {
  const {
    t,
    i18n: { language },
  } = useTranslation();
  return (
    <YStack gap="s4" paddingHorizontal="s4">
      <YStack gap="s3_5">
        <XStack justifyContent="space-between">
          <Text caption color="uiNeutralSecondary">
            {t("Exchange rate")}
          </Text>
          <Text caption color="uiNeutralPrimary">
            1 {fromToken.symbol} = {exchangeRate.toLocaleString(language, { maximumSignificantDigits: 6 })}{" "}
            {toToken.symbol}
          </Text>
        </XStack>
        <XStack justifyContent="space-between">
          <Text caption color="uiNeutralSecondary">
            {t("Network fee")}
          </Text>
          {ownerPays ? (
            <Text caption color="uiNeutralPrimary">
              {t("Paid by your wallet")}
            </Text>
          ) : networkFeeUSD === undefined ? (
            <Skeleton width={60} height={17} />
          ) : networkFeeUSD ? (
            <Text caption color="uiNeutralPrimary">
              {`$${networkFeeUSD.toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
            </Text>
          ) : (
            <Text caption color="uiSuccessSecondary">
              {t("FREE")}
            </Text>
          )}
        </XStack>
        {duration === undefined ? null : (
          <XStack justifyContent="space-between">
            <Text caption color="uiNeutralSecondary">
              {t("Estimated time")}
            </Text>
            {duration === null ? (
              <Skeleton width={60} height={17} />
            ) : (
              <Text caption color={estimate(duration).slow ? "uiWarningSecondary" : "uiNeutralPrimary"}>
                {t("~{{minutes}} min", { minutes: estimate(duration).minutes })}
              </Text>
            )}
          </XStack>
        )}
        <XStack justifyContent="space-between">
          <Text caption color="uiNeutralSecondary">
            {t("Swap via")}
          </Text>
          <Text caption color="uiNeutralPrimary" textTransform="uppercase">
            {exchange}
          </Text>
        </XStack>
        {fee === undefined ? null : (
          <XStack justifyContent="space-between">
            <Text caption color="uiNeutralSecondary">
              {t("Swap fee")}
            </Text>
            <Text caption color="uiNeutralPrimary">
              {fee.toLocaleString(language, { style: "percent", minimumFractionDigits: 2, maximumFractionDigits: 3 })}
            </Text>
          </XStack>
        )}
        <XStack justifyContent="space-between">
          <Text caption color="uiNeutralSecondary">
            {t("Max slippage")}
          </Text>
          <Text caption color="uiNeutralPrimary">
            {(Number(slippage) / 1000).toLocaleString(language, {
              style: "percent",
              minimumFractionDigits: 1,
              maximumFractionDigits: 2,
            })}
          </Text>
        </XStack>
      </YStack>
    </YStack>
  );
}
