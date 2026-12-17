import React from "react";
import { useTranslation } from "react-i18next";

import { XStack, YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import chain from "@exactly/common/generated/chain";
import shortenHex from "@exactly/common/shortenHex";

import TransactionDetails from "./TransactionDetails";
import { ensNameOptions } from "../../../utils/ensOptions";
import AssetLogo from "../../shared/AssetLogo";
import Text from "../../shared/Text";
import ActivityIcon from "../ActivityIcon";

import type { ActivityItem } from "../../../utils/queryClient";

export default function SentActivity({ item }: { item: Extract<ActivityItem, { type: "sent" }> }) {
  const { amount, usdAmount, currency } = item;
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const { data: name } = useQuery(ensNameOptions(item.receiver, chain.id));
  return (
    <>
      <YStack gap="s7" paddingBottom="s9">
        <XStack justifyContent="center" alignItems="center">
          <ActivityIcon item={item} variant="details" />
        </XStack>
        <YStack gap="s4_5" justifyContent="center" alignItems="center">
          <YStack gap="s2" alignItems="center">
            <Text secondary body>
              {t("Sent to")}
              <Text emphasized primary body>
                &nbsp;
                {name ?? shortenHex(item.receiver)}
              </Text>
            </Text>
            {!!name && (
              <Text footnote secondary mono>
                {shortenHex(item.receiver)}
              </Text>
            )}
          </YStack>
          <Text title primary color="uiErrorSecondary">
            {`$${usdAmount.toLocaleString(language, { style: "decimal", minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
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
        <TransactionDetails item={item} />
      </YStack>
    </>
  );
}
