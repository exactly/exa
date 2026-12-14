import React from "react";
import type { Ref } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";

import { LinearGradient } from "expo-linear-gradient";

import { ScrollView, Square, styled, useTheme, XStack, YStack } from "tamagui";
import type { TamaguiElement } from "tamagui";

import { ArrowDown } from "../../generated/icons/ArrowDown";
import { X } from "../../generated/icons/X";
import formatTokenAmount from "../../utils/formatTokenAmount";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import Animation from "../shared/Animation";
import AssetLogo from "../shared/AssetLogo";
import IconButton from "../shared/IconButton";
import SafeView from "../shared/SafeView";
import Text from "../shared/Text";
import useCascade from "../shared/useCascade";
import View from "../shared/View";

import type { Token } from "@lifi/sdk";

export default function Failure({
  fromUsdAmount,
  fromAmount,
  fromToken,
  toUsdAmount,
  toAmount,
  toToken,
  onClose,
  target,
}: {
  fromAmount: bigint;
  fromToken: Token;
  fromUsdAmount: number;
  onClose: () => void;
  target?: Ref<TamaguiElement>;
  toAmount: bigint;
  toToken: Token;
  toUsdAmount: number;
}) {
  const cascade = useCascade();
  const theme = useTheme();
  const {
    t,
    i18n: { language },
  } = useTranslation();
  return (
    <View fullScreen backgroundColor="backgroundSoft">
      <StyledGradient
        locations={[0.5, 1]}
        position="absolute"
        top="s0"
        left="s0"
        right="s0"
        height={220}
        opacity={0.2}
        colors={[theme.uiErrorSecondary.val, theme.backgroundSoft.val]}
      />
      <SafeView flex={1} backgroundColor="transparent">
        <ScrollView showsVerticalScrollIndicator={false} flex={1} padding="s4">
          <YStack gap="s7" paddingBottom="s9">
            <IconButton
              alignSelf="flex-start"
              icon={X}
              aria-label={t("Close")}
              onPress={() => {
                queryClient.invalidateQueries({ queryKey: ["swap"] }).catch(reportError);
                onClose();
              }}
            />
            <XStack {...cascade(0)} justifyContent="center" alignItems="center">
              <Animation
                ref={target}
                name="failure"
                width="s11"
                height="s11"
                margin={-8}
                fallback={
                  <Square borderRadius="r4" backgroundColor="interactiveBaseErrorSoftDefault" size="s10">
                    <X size={48} color="uiErrorSecondary" strokeWidth={2} />
                  </Square>
                }
              />
            </XStack>
            <YStack gap="s4_5" justifyContent="center" alignItems="center">
              <Text {...cascade(1)} secondary body>
                {t("Failed")}
              </Text>
              <Text {...cascade(2)} title primary color="uiNeutralPrimary">
                {`$${fromUsdAmount.toLocaleString(language, { style: "decimal", minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
              </Text>
              <XStack {...cascade(3)} gap="s2" alignItems="center">
                <Text emphasized secondary subHeadline>
                  {formatTokenAmount(fromAmount, fromToken.decimals, language)}
                </Text>
                <Text emphasized secondary subHeadline>
                  {fromToken.symbol}
                </Text>
                <AssetLogo
                  uri={fromToken.logoURI}
                  symbol={fromToken.symbol}
                  chainId={fromToken.chainId}
                  width={16}
                  height={16}
                />
              </XStack>
              <View {...cascade(4)}>
                <ArrowDown size={24} color="uiNeutralPrimary" />
              </View>
              <Text {...cascade(5)} title primary color="uiNeutralPrimary">
                {`$${toUsdAmount.toLocaleString(language, { style: "decimal", minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
              </Text>
              <XStack {...cascade(6)} gap="s2" alignItems="center">
                <Text emphasized secondary subHeadline>
                  {formatTokenAmount(toAmount, toToken.decimals, language)}
                </Text>
                <Text emphasized secondary subHeadline>
                  {toToken.symbol}
                </Text>
                <AssetLogo
                  uri={toToken.logoURI}
                  symbol={toToken.symbol}
                  chainId={toToken.chainId}
                  width={16}
                  height={16}
                />
              </XStack>
            </YStack>
          </YStack>
        </ScrollView>
        <YStack alignItems="center" gap="s4" padding="s4">
          <Pressable
            onPress={() => {
              queryClient.invalidateQueries({ queryKey: ["swap"] }).catch(reportError);
              onClose();
            }}
          >
            <Text emphasized footnote color="uiBrandSecondary">
              {t("Close")}
            </Text>
          </Pressable>
        </YStack>
      </SafeView>
    </View>
  );
}

const StyledGradient = styled(LinearGradient, {});
