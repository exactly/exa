import React from "react";
import { useTranslation } from "react-i18next";

import { router } from "expo-router";

import { getTokens, Square, XStack, YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";
import { format } from "date-fns";
import { getName, registerLocale } from "i18n-iso-countries/index";
import en from "i18n-iso-countries/langs/en.json";
import es from "i18n-iso-countries/langs/es.json";
import pt from "i18n-iso-countries/langs/pt.json";
import { titleCase } from "title-case";
import { isAddressEqual, type Address } from "viem";

import deriveAddress from "@exactly/common/deriveAddress";
import { alchemyChains } from "@exactly/common/generated/chain";
import nonEVMAddress from "@exactly/common/nonEVMAddress";
import shortenHex from "@exactly/common/shortenHex";

import CategoryIcon from "./CategoryIcon";
import PayIcon from "./PayIcon";
import payState from "./payState";
import { ArrowDownToLine } from "../../generated/icons/ArrowDownToLine";
import { ArrowLeftRight } from "../../generated/icons/ArrowLeftRight";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { ArrowUpFromLine } from "../../generated/icons/ArrowUpFromLine";
import { ArrowUpRight } from "../../generated/icons/ArrowUpRight";
import { CircleDollarSign } from "../../generated/icons/CircleDollarSign";
import { ClockAlert } from "../../generated/icons/ClockAlert";
import { HandCoins } from "../../generated/icons/HandCoins";
import { Import } from "../../generated/icons/Import";
import { RefreshCw } from "../../generated/icons/RefreshCw";
import { ShoppingCart } from "../../generated/icons/ShoppingCart";
import { SquareDashed } from "../../generated/icons/SquareDashed";
import { TriangleAlert } from "../../generated/icons/TriangleAlert";
import isProcessing from "../../utils/isProcessing";
import { lifiChainsOptions } from "../../utils/lifi";
import overcharge from "../../utils/overcharge";
import useAccount from "../../utils/useAccount";
import Image from "../shared/Image";
import Text from "../shared/Text";

import type { ActivityItem as Item } from "../../utils/queryClient";
import type { Credential } from "@exactly/common/validation";
import type { ExtendedChain } from "@lifi/sdk";
import type { TFunction } from "i18next";

registerLocale(en);
registerLocale(es);
registerLocale(pt);

export default function ActivityItem({
  item,
  height,
  isLast,
  stackProps,
}: {
  height?: number;
  isLast: boolean;
  item: Item;
  stackProps?: React.ComponentProps<typeof XStack>;
}) {
  const { data: country } = useQuery({ queryKey: ["user", "country"] });
  const pay = item.type === "pay" ? payState(item) : undefined;
  const declined = (item.type === "panda" && item.status === "declined") || pay === "failed";
  const refundFailed = pay === "refundFailed";
  const processing =
    (item.type === "panda" && !declined && country === "US" && isProcessing(item.timestamp)) ||
    pay === "processing" ||
    pay === "refunding";
  const refund = (item.type === "panda" && item.usdAmount < 0) || pay === "refunded";
  const address = useActivityAccount();
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const extra =
    !declined && "markup" in item && item.markup && item.usdAmount > 0
      ? overcharge(item.usdAmount, item.markup, language)
      : undefined;
  return (
    <XStack
      height={height}
      gap="s4"
      alignItems="center"
      paddingHorizontal="s4"
      paddingTop="s3"
      paddingBottom={isLast ? "s4" : "s3"}
      cursor="pointer"
      onPress={() => {
        router.push({ pathname: "/activity-details", params: { id: item.id } });
      }}
      backgroundColor="backgroundMild"
      {...stackProps}
    >
      <YStack
        width="s7"
        height="s7"
        backgroundColor="backgroundStrong"
        borderRadius="r3"
        justifyContent="center"
        alignItems="center"
      >
        {getActivityIcon(item, processing, refund, address)}
      </YStack>
      <YStack flex={1} gap="s2">
        <XStack justifyContent="space-between" alignItems="center" gap="s4">
          <YStack gap="s2" flexShrink={1}>
            <Text primary subHeadline numberOfLines={1}>
              {getActivityTitle(
                item,
                t,
                address,
                useQuery({ ...lifiChainsOptions, enabled: needsLifiChains(item) }).data,
              )}
            </Text>
            <Text
              secondary
              caption
              numberOfLines={1}
              sensitive={!!extra && !processing}
              color={
                processing || extra
                  ? "interactiveOnBaseWarningSoft"
                  : declined || refundFailed
                    ? "uiErrorSecondary"
                    : "uiNeutralSecondary"
              }
            >
              {declined
                ? t("Payment failed")
                : refundFailed
                  ? t("Refund failed")
                  : refund
                    ? pay
                      ? t("Payment refunded")
                      : t("Refund")
                    : processing
                      ? pay === "refunding"
                        ? t("Refunding...")
                        : t("Processing...")
                      : extra
                        ? extra.exact
                          ? t("Likely {{extra}} extra", { extra: extra.low })
                          : t("Likely {{low}} to {{high}} extra", { low: extra.low, high: extra.high })
                        : (item.type === "card" || item.type === "panda") &&
                          titleCase(
                            [
                              item.merchant.city,
                              item.merchant.state,
                              item.merchant.country && getName(item.merchant.country, language.split("-")[0] ?? "en"),
                            ]
                              .filter((field) => field && field !== "null")
                              .join(", ")
                              .toLowerCase(),
                          )}
              {item.type !== "card" &&
                item.type !== "panda" &&
                (!pay || pay === "completed") &&
                "timestamp" in item &&
                format(item.timestamp, "yyyy-MM-dd")}
            </Text>
          </YStack>
          {"usdAmount" in item || "amount" in item ? (
            <YStack gap="s2">
              {"usdAmount" in item && item.usdAmount !== undefined && (
                <XStack alignItems="center" justifyContent="flex-end">
                  <Text
                    sensitive
                    emphasized
                    subHeadline
                    textAlign="right"
                    strikeThrough={item.type === "pay" ? refund : declined}
                    color="uiNeutralPrimary"
                  >
                    {`$${Math.abs(item.usdAmount).toLocaleString(language, {
                      style: "decimal",
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2,
                    })}`}
                  </Text>
                </XStack>
              )}
              {"amount" in item && item.amount ? (
                <Text sensitive secondary caption textAlign="right">
                  {`${"currency" in item && item.currency ? item.currency : ""} ${Math.abs(item.amount).toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: item.type === "pay" || ("currency" in item && item.currency === "USDC") ? 2 : 8 })}`}
                </Text>
              ) : null}
            </YStack>
          ) : null}
        </XStack>
      </YStack>
    </XStack>
  );
}

function getActivityIcon(item: Item, processing: boolean, refund: boolean, address?: Address) {
  switch (item.type) {
    case "pay":
      return <PayIcon state={payState(item)} size={getTokens().iconSize.lg.val} />;
    case "card":
      return <ShoppingCart color="uiNeutralPrimary" />;
    case "received":
      return <ArrowDownToLine color="interactiveOnBaseSuccessSoft" />;
    case "sent":
      return <ArrowUpFromLine color="interactiveOnBaseErrorSoft" />;
    case "repay":
      return <CircleDollarSign color="interactiveOnBaseErrorSoft" />;
    case "loan":
      return <HandCoins color="interactiveOnBaseSuccessSoft" />;
    case "rollover":
      return <RefreshCw color="uiNeutralPrimary" />;
    case "swap":
      return <ArrowLeftRight color="uiNeutralPrimary" />;
    case "liquidation":
      return <TriangleAlert color="interactiveOnBaseErrorSoft" />;
    case "bridge": {
      const direction = bridgeDirection(item, address);
      if (direction === "moved") return <ArrowRight color="uiNeutralPrimary" />;
      if (direction === "received") return <ArrowDownToLine color="interactiveOnBaseSuccessSoft" />;
      return <ArrowUpRight color="uiNeutralPrimary" />;
    }
    case "panda":
      if (refund) return <Import color="uiSuccessSecondary" />;
      if (processing) return <ClockAlert color="interactiveOnBaseWarningSoft" />;
      if (item.merchant.icon)
        return (
          <Square size="s7" borderRadius="r3" backgroundColor="white">
            <Image source={{ uri: item.merchant.icon }} width={26} height={26} contentFit="contain" />
          </Square>
        );
      return <CategoryIcon mcc={item.merchant.mcc} color="uiNeutralPrimary" />;
    default:
      return <SquareDashed color="uiNeutralPrimary" />;
  }
}

function getActivityTitle(item: Item, t: TFunction, address?: Address, chains?: Chains) {
  let title;
  switch (item.type) {
    case "card":
    case "panda":
      title = item.merchant.name;
      break;
    case "received":
      title = t("Received");
      break;
    case "sent":
      title = t("Sent");
      break;
    case "repay":
      title = t("Debt payment");
      break;
    case "pay":
      title = item.merchant?.name ?? t("Payment");
      break;
    case "loan":
      title = t("Loan");
      break;
    case "rollover":
      title = t("Debt rollover");
      break;
    case "swap":
      title = t("Swapped {{from}} for {{to}}", { from: item.from.currency, to: item.currency });
      break;
    case "liquidation":
      title = t("Liquidation");
      break;
    case "bridge":
      title = bridgeTitle(item, t, address, chains);
      break;
    default:
      title = undefined;
  }
  title ??= t("Unknown");
  return title;
}

export function useActivityAccount() {
  const { data: credential } = useQuery<Credential>({ queryKey: ["credential"] });
  return useAccount().address ?? (credential && deriveAddress(credential.factory, credential));
}

export function bridgeDirection(item: Extract<Item, { type: "bridge" }>, address?: Address) {
  if (item.sender && isAddressEqual(item.sender, item.receiver)) return "moved";
  if (address) return isAddressEqual(item.receiver, address) ? "received" : "sent";
  return item.sender ? "sent" : "received";
}

export function bridgeTitle(item: Extract<Item, { type: "bridge" }>, t: TFunction, address?: Address, chains?: Chains) {
  switch (bridgeDirection(item, address)) {
    case "moved":
      return t("Moved to {{network}}", { network: networkName(item.destinationChainId, chains) });
    case "received":
      return t("Received from {{origin}}", { origin: bridgeOrigin(item, chains) });
    case "sent":
      return t("Sent to {{recipient}}", { recipient: bridgeRecipient(item, chains) });
  }
}

type Chains = ExtendedChain[];

export function bridgeRecipient(item: Extract<Item, { type: "bridge" }>, chains?: Chains) {
  if (item.nonEVMReceiver) return shortenHex(item.nonEVMReceiver, item.nonEVMReceiver.startsWith("0x") ? 4 : 2);
  return isAddressEqual(item.receiver, nonEVMAddress)
    ? networkName(item.destinationChainId, chains)
    : shortenHex(item.receiver);
}

export function bridgeOrigin(item: Extract<Item, { type: "bridge" }>, chains?: Chains) {
  return item.sender ? shortenHex(item.sender) : networkName(item.sourceChainId, chains);
}

export function needsLifiChains(item: Item) {
  return (
    item.type === "bridge" && !(alchemyChains.has(item.sourceChainId) && alchemyChains.has(item.destinationChainId))
  );
}

export function networkName(chainId: number, chains?: Chains) {
  return alchemyChains.get(chainId)?.name ?? chains?.find(({ id }) => id === chainId)?.name ?? String(chainId);
}
