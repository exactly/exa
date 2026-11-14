import React, { type ReactNode } from "react";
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
import Skeleton from "../../shared/Skeleton";
import Text from "../../shared/Text";

import type { ActivityItem } from "../../../utils/queryClient";
import type { CreditActivity, DebitActivity, InstallmentsActivity } from "@exactly/server/api/activity";

export default function TransactionDetails({
  item,
  children,
}: {
  children?: ReactNode;
  item: ActivityItem | CreditActivity | DebitActivity | InstallmentsActivity;
}) {
  const { t } = useTranslation();
  const [operation] = item.type === "pay" ? item.operations : [];
  const chainId = operation
    ? Number(operation.id.split(":")[0])
    : item.type === "bridge"
      ? item.sourceChainId
      : (("chainId" in item ? item.chainId : undefined) ?? chain.id);
  const { data: source } = useQuery({
    ...lifiChainsOptions,
    select: (supported) => supported.find(({ id }) => id === chainId),
  });
  const local = chainId === chain.id ? chain : alchemyChains.get(chainId);
  const network = local
    ? { name: local.name, explorer: local.blockExplorers?.default.url }
    : { name: source?.name ?? String(chainId), explorer: source?.metamask.blockExplorerUrls[0]?.replace(/\/$/, "") };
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
        {item.type === "sent" && <AddressRow label={t("To")} address={item.receiver} />}
        {children}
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
                textDecorationLine={network.explorer ? "underline" : "none"}
                callout
                color="uiNeutralPrimary"
                cursor={network.explorer ? "pointer" : undefined}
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
                  setStringAsync(
                    network.explorer ? `${network.explorer}/tx/${item.transactionHash}` : item.transactionHash,
                  )
                    .then(() => {
                      toast.success(t(network.explorer ? "Link copied!" : "Copied!"), { duration: 1000 });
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

export function AddressRow({ label, address, name }: { address?: null | string; label: string; name?: null | string }) {
  const { t } = useTranslation();
  return (
    <XStack justifyContent="space-between" alignItems="center" gap="s4">
      <Text emphasized footnote color="uiNeutralSecondary">
        {label}
      </Text>
      {address ? (
        <XStack
          alignItems="center"
          gap="s3"
          flexShrink={1}
          onPress={() => {
            setStringAsync(address)
              .then(() => {
                toast.success(t("Address copied!"), { duration: 1000 });
              })
              .catch(reportError);
          }}
        >
          <Text callout textDecorationLine="underline" numberOfLines={1} flexShrink={1}>
            {name ?? shortenHex(address)}
          </Text>
          <Copy size={20} color="uiNeutralSecondary" />
        </XStack>
      ) : (
        <Skeleton width={getTokens().size[10].val} height={getTokens().size.s4.val} />
      )}
    </XStack>
  );
}
