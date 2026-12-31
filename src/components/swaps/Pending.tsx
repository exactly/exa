import React, { use } from "react";
import { Trans, useTranslation } from "react-i18next";

import { LinearGradient } from "expo-linear-gradient";

import { ScrollView, Square, styled, useTheme, XStack, YStack } from "tamagui";

import { ArrowDown } from "../../generated/icons/ArrowDown";
import { X } from "../../generated/icons/X";
import estimate from "../../utils/estimate";
import formatTokenAmount from "../../utils/formatTokenAmount";
import OutcomeContext from "../context/OutcomeContext";
import AssetLogo from "../shared/AssetLogo";
import IconButton from "../shared/IconButton";
import SafeView from "../shared/SafeView";
import ExaSpinner from "../shared/Spinner";
import Text from "../shared/Text";
import useCascade from "../shared/useCascade";
import View from "../shared/View";

import type { Token } from "@lifi/sdk";

export default function Pending({
  fromUsdAmount,
  fromAmount,
  fromToken,
  toUsdAmount,
  toAmount,
  toToken,
  network,
  duration,
  onClose,
}: {
  duration?: number;
  fromAmount: bigint;
  fromToken: Token;
  fromUsdAmount: number;
  network?: string;
  onClose: () => void;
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
        opacity={0.8}
        colors={[theme.backgroundStrong.val, theme.backgroundSoft.val]}
      />
      <SafeView flex={1} backgroundColor="transparent">
        <ScrollView showsVerticalScrollIndicator={false} flex={1} padding="s4">
          <YStack gap="s7" paddingBottom="s9">
            <IconButton alignSelf="flex-start" icon={X} aria-label={t("Close")} onPress={onClose} />
            <XStack {...cascade(0)} justifyContent="center" alignItems="center">
              <View
                ref={use(OutcomeContext)?.to}
                width="s11"
                height="s11"
                margin={-8}
                alignItems="center"
                justifyContent="center"
              >
                <Square borderRadius="r4" backgroundColor="backgroundStrong" size="s10">
                  <ExaSpinner backgroundColor="transparent" color="uiNeutralPrimary" />
                </Square>
              </View>
            </XStack>
            <YStack gap="s4_5" justifyContent="center" alignItems="center">
              <Text {...cascade(1)} secondary body>
                <Trans
                  i18nKey="Processing <em>swap request</em>"
                  components={{ em: <Text secondary body emphasized /> }}
                />
              </Text>
              {network ? (
                <Text {...cascade(2)} footnote secondary textAlign="center">
                  {duration
                    ? t("Funds are on their way to {{network}}. This can take ~{{minutes}} min.", {
                        network,
                        minutes: estimate(duration).minutes,
                      })
                    : t("Funds are on their way to {{network}}. This can take a few minutes.", { network })}
                </Text>
              ) : null}
              <Text {...cascade(3)} title primary color="uiNeutralPrimary">
                {`$${fromUsdAmount.toLocaleString(language, { style: "decimal", minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
              </Text>
              <XStack {...cascade(4)} gap="s2" alignItems="center">
                <AssetLogo
                  uri={fromToken.logoURI}
                  symbol={fromToken.symbol}
                  chainId={fromToken.chainId}
                  width={16}
                  height={16}
                />
                <Text emphasized secondary subHeadline>
                  {formatTokenAmount(fromAmount, fromToken.decimals, language)}
                </Text>
              </XStack>
              <View {...cascade(5)}>
                <ArrowDown size={24} color="interactiveBaseBrandDefault" />
              </View>
              <Text {...cascade(6)} title primary color="uiNeutralPrimary">
                {`$${toUsdAmount.toLocaleString(language, { style: "decimal", minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
              </Text>
              <XStack {...cascade(7)} gap="s2" alignItems="center">
                <AssetLogo
                  uri={toToken.logoURI}
                  symbol={toToken.symbol}
                  chainId={toToken.chainId}
                  width={16}
                  height={16}
                />
                <Text emphasized secondary subHeadline>
                  {formatTokenAmount(toAmount, toToken.decimals, language)}
                </Text>
              </XStack>
            </YStack>
          </YStack>
        </ScrollView>
      </SafeView>
    </View>
  );
}

const StyledGradient = styled(LinearGradient, {});
