import React, { useMemo } from "react";
import type { Ref } from "react";
import { useTranslation } from "react-i18next";

import { Square, XStack, YStack } from "tamagui";
import type { TamaguiElement } from "tamagui";

import { marketUSDCAddress } from "@exactly/common/generated/chain";

import Animation from "./Animation";
import GradientScrollView from "./GradientScrollView";
import IconButton from "./IconButton";
import useCascade from "./useCascade";
import { X } from "../../generated/icons/X";
import AssetLogo from "../shared/AssetLogo";
import ExaSpinner from "../shared/Spinner";
import Text from "../shared/Text";
import View from "../shared/View";

import type { Hex } from "@exactly/common/validation";

export default function Pending({
  amount,
  chainId,
  repayAssets,
  currency,
  maturity,
  timestamp,
  selectedAsset,
  onClose,
  target,
}: {
  amount: number;
  chainId: number;
  currency?: string;
  maturity: bigint;
  onClose: () => void;
  repayAssets: bigint;
  selectedAsset?: Hex;
  target?: Ref<TamaguiElement>;
  timestamp: bigint;
}) {
  const cascade = useCascade();
  const {
    t,
    i18n: { language },
  } = useTranslation();
  return (
    <GradientScrollView variant="neutral">
      <View flex={1}>
        <YStack gap="s7" paddingBottom="s9">
          <IconButton alignSelf="flex-start" icon={X} aria-label={t("Close")} onPress={onClose} />
          <XStack {...cascade(0)} justifyContent="center" alignItems="center">
            <Animation
              ref={target}
              name="pending"
              width="s11"
              height="s11"
              margin={-8}
              fallback={
                <Square borderRadius="r4" backgroundColor="backgroundStrong" size="s10">
                  <ExaSpinner backgroundColor="transparent" color="uiNeutralPrimary" />
                </Square>
              }
            />
          </XStack>
          <YStack gap="s4_5" justifyContent="center" alignItems="center">
            <Text {...cascade(1)} secondary body>
              {t("Processing")}&nbsp;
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
      </View>
    </GradientScrollView>
  );
}
