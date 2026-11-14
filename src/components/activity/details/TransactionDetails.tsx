import React from "react";
import { useTranslation } from "react-i18next";

import { setStringAsync } from "expo-clipboard";

import { toast } from "@tamagui/toast";
import { getTokens, Separator, XStack, YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";
import { format } from "date-fns";

import chain, { alchemyChains } from "@exactly/common/generated/chain";
import shortenHex from "@exactly/common/shortenHex";

import { Copy } from "../../../generated/icons/Copy";
import { lifiChainsOptions } from "../../../utils/lifi";
import openBrowser from "../../../utils/openBrowser";
import reportError from "../../../utils/reportError";
import ChainLogo from "../../shared/ChainLogo";
import Text from "../../shared/Text";

import type { ActivityItem } from "../../../utils/queryClient";
import type { CreditActivity, DebitActivity, InstallmentsActivity } from "@exactly/server/api/activity";

export default function TransactionDetails({
  item,
}: {
  item: ActivityItem | CreditActivity | DebitActivity | InstallmentsActivity;
}) {
  const { t } = useTranslation();
  const chainId =
    item.type === "bridge" ? item.sourceChainId : (("chainId" in item ? item.chainId : undefined) ?? chain.id);
  const { data: source } = useQuery({
    ...lifiChainsOptions,
    select: (chains) => chains.find(({ id }) => id === chainId),
  });
  const network =
    chainId === chain.id
      ? { name: chain.name, explorer: chain.blockExplorers?.default.url }
      : {
          name: source?.name ?? alchemyChains.get(chainId)?.name ?? String(chainId),
          explorer: (
            source?.metamask.blockExplorerUrls[0] ?? alchemyChains.get(chainId)?.blockExplorers?.default.url
          )?.replace(/\/$/, ""),
        };
  return (
    <YStack gap="s4">
      <YStack gap="s4">
        <Text emphasized headline>
          {t("Transaction details")}
        </Text>
        <Separator height={1} borderColor="borderNeutralSoft" />
      </YStack>
      <YStack gap="s3_5">
        <XStack justifyContent="space-between">
          <Text emphasized footnote color="uiNeutralSecondary">
            {t("Network fee")}
          </Text>
          <Text callout color="uiSuccessSecondary">
            {t("FREE")}
          </Text>
        </XStack>
        <XStack justifyContent="space-between">
          <Text emphasized footnote color="uiNeutralSecondary">
            {t("Network")}
          </Text>
          <XStack gap="s3" alignItems="center">
            <Text callout color="uiNeutralPrimary" alignContent="center">
              {network.name}
            </Text>
            <ChainLogo chainId={chainId} size={20} />
          </XStack>
        </XStack>
        {item.type === "sent" && (
          <XStack justifyContent="space-between">
            <Text emphasized footnote color="uiNeutralSecondary">
              {t("To")}
            </Text>
            <XStack
              alignItems="center"
              gap="s3"
              onPress={() => {
                setStringAsync(item.receiver)
                  .then(() => {
                    toast.success(t("Address copied!"), { duration: 1000 });
                  })
                  .catch(reportError);
              }}
            >
              <Text callout textDecorationLine="underline">
                {shortenHex(item.receiver)}
              </Text>
              <Copy size={20} color="uiNeutralSecondary" />
            </XStack>
          </XStack>
        )}
        {item.timestamp && item.type !== "card" && item.type !== "pay" && (
          <>
            <XStack justifyContent="space-between">
              <Text emphasized footnote color="uiNeutralSecondary">
                {t("Date")}
              </Text>
              <Text callout color="uiNeutralPrimary">
                {format(item.timestamp, "yyyy-MM-dd")}
              </Text>
            </XStack>
            <XStack justifyContent="space-between">
              <Text emphasized footnote color="uiNeutralSecondary">
                {t("Time")}
              </Text>
              <Text callout color="uiNeutralPrimary">
                {format(item.timestamp, "HH:mm:ss")}
              </Text>
            </XStack>
          </>
        )}
        {item.type !== "panda" && (
          <XStack justifyContent="space-between">
            <Text emphasized footnote color="uiNeutralSecondary">
              {t("Transaction hash")}
            </Text>
            <XStack alignItems="center" gap="s3">
              <Text
                textDecorationLine="underline"
                callout
                color="uiNeutralPrimary"
                cursor="pointer"
                onPress={() => {
                  if (!network.explorer) return;
                  openBrowser(`${network.explorer}/tx/${item.transactionHash}`).catch(reportError);
                }}
              >
                {shortenHex(item.transactionHash)}
              </Text>
              <XStack
                cursor="pointer"
                onPress={() => {
                  if (!network.explorer) return;
                  setStringAsync(`${network.explorer}/tx/${item.transactionHash}`)
                    .then(() => {
                      toast.success(t("Link copied!"), { duration: 1000 });
                    })
                    .catch(reportError);
                }}
              >
                <Copy
                  size={getTokens().iconSize.md.val}
                  strokeWidth={getTokens().iconStroke.md.val}
                  color="interactiveBaseBrandDefault"
                />
              </XStack>
            </XStack>
          </XStack>
        )}
      </YStack>
    </YStack>
  );
}
