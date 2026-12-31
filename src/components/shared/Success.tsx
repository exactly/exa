import React, { use, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";

import { Square, XStack, YStack } from "tamagui";

import chain, { marketUSDCAddress } from "@exactly/common/generated/chain";

import Animation from "./Animation";
import GradientScrollView from "./GradientScrollView";
import IconButton from "./IconButton";
import Tile from "./Tile";
import useCascade from "./useCascade";
import View from "./View";
import { Check } from "../../generated/icons/Check";
import { X } from "../../generated/icons/X";
import OutcomeContext from "../context/OutcomeContext";
import AssetLogo from "../shared/AssetLogo";
import Text from "../shared/Text";
import TransactionDetails from "../shared/TransactionDetails";

import type { Hex } from "@exactly/common/validation";

export default function Success({
  amount,
  chainId = chain.id,
  fee,
  repayAssets,
  currency,
  maturity,
  timestamp,
  selectedAsset,
  onClose,
  queued,
}: {
  amount: number;
  chainId?: number;
  currency?: string;
  fee?: string;
  maturity: bigint;
  onClose: () => void;
  queued: boolean;
  repayAssets: bigint;
  selectedAsset?: Hex;
  timestamp: bigint;
}) {
  const cascade = useCascade();
  const {
    t,
    i18n: { language },
  } = useTranslation();
  return (
    <GradientScrollView variant={queued ? "info" : "success"}>
      <View flex={1}>
        <YStack gap="s5" justifyContent="space-between">
          <YStack>
            <IconButton alignSelf="flex-start" icon={X} aria-label={t("Close")} onPress={onClose} />
            <YStack gap="s7" paddingBottom="s9">
              <XStack {...cascade(0)} justifyContent="center" alignItems="center">
                {queued ? (
                  <Animation
                    ref={use(OutcomeContext)?.to}
                    name="pending"
                    width="s11"
                    height="s11"
                    margin={-8}
                    fallback={
                      <Square borderRadius="r4" backgroundColor="interactiveBaseInformationSoftDefault" size="s10">
                        <Check size={48} color="uiSuccessSecondary" strokeWidth={2} />
                      </Square>
                    }
                  />
                ) : (
                  <Tile tone="success" />
                )}
              </XStack>
              <YStack gap="s4_5" justifyContent="center" alignItems="center">
                <Text {...cascade(1)} secondary body>
                  {queued ? t("Processing") : t("Paid")}&nbsp;
                  <Text emphasized primary body color={maturity <= timestamp ? "uiErrorSecondary" : "uiNeutralPrimary"}>
                    {t("Due {{date}}", {
                      date: useMemo(
                        () =>
                          new Date(Number(maturity) * 1000).toLocaleDateString(language, {
                            year: "numeric",
                            month: "short",
                            day: "numeric",
                          }),
                        [maturity, language],
                      ),
                    })}
                  </Text>
                </Text>
                <XStack {...cascade(2)} gap="s2" alignItems="center">
                  <Text title primary color="uiNeutralPrimary">
                    {(Number(repayAssets) / 1e6).toLocaleString(language, {
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2,
                      useGrouping: false,
                    })}
                  </Text>
                  <Text title primary color="uiNeutralPrimary">
                    &nbsp;USDC&nbsp;
                  </Text>
                  <AssetLogo symbol="USDC" width={28} height={28} />
                </XStack>
                {currency !== "USDC" && (
                  <XStack {...cascade(3)} gap="s2" alignItems="center">
                    <Text headline primary color="uiNeutralPrimary">
                      {t("with")}&nbsp;
                    </Text>
                    <Text title2 primary color="uiNeutralPrimary">
                      {amount.toLocaleString(language, {
                        maximumFractionDigits: selectedAsset && selectedAsset === marketUSDCAddress ? 2 : 8,
                      })}
                    </Text>
                    <Text title2 primary color="uiNeutralPrimary">
                      &nbsp;{currency}&nbsp;
                    </Text>
                    {currency && <AssetLogo height={22} width={22} symbol={currency} chainId={chainId} />}
                  </XStack>
                )}
              </YStack>
            </YStack>
            <View {...cascade(4)}>
              <TransactionDetails chainId={chainId} fee={fee} />
            </View>
          </YStack>
        </YStack>
        <View flex={2} justifyContent="flex-end">
          <YStack {...cascade(5)} alignItems="center" gap="s4">
            <Pressable onPress={onClose}>
              <Text emphasized footnote color="uiBrandSecondary">
                {t("Close")}
              </Text>
            </Pressable>
          </YStack>
        </View>
      </View>
    </GradientScrollView>
  );
}
