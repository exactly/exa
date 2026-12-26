import React from "react";
import { useTranslation } from "react-i18next";

import { XStack, YStack } from "tamagui";

import chain, { previewerAddress } from "@exactly/common/generated/chain";
import { useReadPreviewerPreviewBorrowAtMaturity } from "@exactly/common/generated/hooks";

import AssetLogo from "./AssetLogo";
import Skeleton from "./Skeleton";
import Text from "./Text";
import { Check } from "../../generated/icons/Check";
import useAsset from "../../utils/useAsset";
import useInstallments from "../../utils/useInstallments";

import type { Hex } from "@exactly/common/validation";

export default function InstallmentSelector({
  value,
  onSelect,
  market,
  totalAmount,
}: {
  market: Hex;
  onSelect: (installments: number) => void;
  totalAmount: bigint;
  value: number;
}) {
  const { market: assetMarket, account, maxInstallments } = useAsset(market);
  return (
    <YStack gap="s3">
      {Array.from({ length: maxInstallments }, (_, index) => index + 1).map((installment) => (
        <Installment
          key={installment}
          installment={installment}
          market={assetMarket}
          account={account}
          totalAmount={totalAmount}
          onSelect={onSelect}
          selected={value === installment}
        />
      ))}
    </YStack>
  );
}

function Installment({
  installment,
  market,
  account,
  totalAmount,
  onSelect,
  selected,
}: {
  account: Awaited<ReturnType<typeof useAsset>>["account"];
  installment: number;
  market: Awaited<ReturnType<typeof useAsset>>["market"];
  onSelect: (value: number) => void;
  selected: boolean;
  totalAmount: bigint;
}) {
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const hasInstallments = installment > 0;
  const isBorrow = installment === 1;
  const symbol = market?.symbol.slice(3) === "WETH" ? "ETH" : market?.symbol.slice(3);

  const {
    data: installments,
    firstMaturity,
    isFetching: isInstallmentsPending,
    tooSmall,
  } = useInstallments({ totalAmount, installments: installment, marketAddress: market?.market });

  const { data: borrow, isFetching: isBorrowPending } = useReadPreviewerPreviewBorrowAtMaturity({
    address: previewerAddress,
    chainId: chain.id,
    args: market ? [market.market, BigInt(firstMaturity), totalAmount] : undefined,
    query: { enabled: isBorrow && totalAmount > 0n && !!market && !!account && !!firstMaturity },
  });

  const installmentAmount = !isBorrow && installments ? (installments.installments[0] ?? 0n) : (borrow?.assets ?? 0n);
  const unavailable = !isBorrow && !isInstallmentsPending && !installments;
  const selectable = isBorrow || !!installments;
  return (
    <XStack
      key={installment}
      minHeight={72}
      backgroundColor={selected ? "interactiveBaseBrandSoftDefault" : "backgroundSoft"}
      borderRadius="r4"
      gap="s3"
      alignItems="center"
      padding="s4"
      cursor={selectable ? "pointer" : "default"}
      opacity={unavailable ? 0.5 : 1}
      aria-disabled={!selectable}
      onPress={
        selectable
          ? () => {
              onSelect(installment);
            }
          : undefined
      }
      flex={1}
    >
      <XStack gap="s3_5" alignItems="center" flex={1}>
        <XStack
          backgroundColor={selected ? "interactiveBaseBrandDefault" : "backgroundStrong"}
          width="s4"
          height="s4"
          padding="s2"
          borderRadius="r_0"
          alignItems="center"
          justifyContent="center"
        >
          {selected && <Check size={12} color="interactiveOnBaseBrandDefault" />}
        </XStack>
        <Text headline color={hasInstallments ? "uiNeutralSecondary" : "uiNeutralPrimary"}>
          {hasInstallments ? t("{{count}} installments of", { count: installment }) : t("Pay Now")}
        </Text>
      </XStack>
      {unavailable ? (
        <Text footnote secondary textAlign="right" flex={1}>
          {tooSmall ? t("Amount too small") : t("Not available")}
        </Text>
      ) : (
        <XStack gap="s2" alignItems="center" justifyContent="flex-end" flex={1}>
          <AssetLogo height={16} symbol={symbol} chainId={chain.id} width={16} />
          <XStack>
            {hasInstallments &&
              (isInstallmentsPending || (isBorrow && isBorrowPending) ? (
                <Skeleton height={18} />
              ) : (
                <Text headline numberOfLines={1}>
                  {(Number(installmentAmount) / 10 ** (market?.decimals ?? 6)).toLocaleString(language, {
                    minimumFractionDigits: 2,
                    maximumFractionDigits: 2,
                  })}
                </Text>
              ))}
          </XStack>
        </XStack>
      )}
    </XStack>
  );
}
