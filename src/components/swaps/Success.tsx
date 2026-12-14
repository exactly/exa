import React from "react";
import type { Ref } from "react";
import { Trans, useTranslation } from "react-i18next";
import { Pressable } from "react-native";

import { LinearGradient } from "expo-linear-gradient";
import { useRouter } from "expo-router";

import { ScrollView, Square, styled, useTheme, XStack, YStack } from "tamagui";
import type { TamaguiElement } from "tamagui";

import { ArrowDown } from "../../generated/icons/ArrowDown";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { Check } from "../../generated/icons/Check";
import { X } from "../../generated/icons/X";
import formatTokenAmount from "../../utils/formatTokenAmount";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import Animation from "../shared/Animation";
import AssetLogo from "../shared/AssetLogo";
import IconButton from "../shared/IconButton";
import SafeView from "../shared/SafeView";
import ExaSpinner from "../shared/Spinner";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import TransactionDetails from "../shared/TransactionDetails";
import useCascade from "../shared/useCascade";
import View from "../shared/View";

import type { Token } from "@lifi/sdk";

export default function Success({
  chainId,
  completed,
  fee,
  fromUsdAmount,
  fromAmount,
  fromToken,
  hash,
  toUsdAmount,
  toAmount,
  toToken,
  onClose,
  target,
}: {
  chainId: number;
  completed: boolean;
  fee?: string;
  fromAmount: bigint;
  fromToken: Token;
  fromUsdAmount: number;
  hash?: string;
  onClose: () => void;
  target?: Ref<TamaguiElement>;
  toAmount: bigint;
  toToken: Token;
  toUsdAmount: number;
}) {
  const cascade = useCascade();
  const theme = useTheme();
  const router = useRouter();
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
        colors={[completed ? theme.uiSuccessSecondary.val : theme.uiInfoSecondary.val, theme.backgroundSoft.val]}
      />
      <SafeView flex={1} backgroundColor="transparent">
        <ScrollView showsVerticalScrollIndicator={false} flex={1} padding="s4">
          <YStack gap="s7" paddingBottom="s9">
            <IconButton
              alignSelf="flex-start"
              icon={X}
              aria-label={t("Close")}
              onPress={() => {
                invalidateSwap();
                onClose();
              }}
            />
            <XStack {...cascade(0)} justifyContent="center" alignItems="center">
              <Animation
                ref={target}
                name="status"
                trigger={completed ? "succeed" : "wait"}
                colors={{ info: "uiInfoSecondary", infoSoft: "interactiveBaseInformationSoftDefault" }}
                width="s11"
                height="s11"
                margin={-8}
                fallback={
                  <Square
                    borderRadius="r4"
                    backgroundColor={
                      completed ? "interactiveBaseSuccessSoftDefault" : "interactiveBaseInformationSoftDefault"
                    }
                    size="s10"
                  >
                    {completed ? (
                      <Check size={48} color="uiSuccessSecondary" strokeWidth={2} />
                    ) : (
                      <ExaSpinner backgroundColor="transparent" color="uiInfoSecondary" />
                    )}
                  </Square>
                }
              />
            </XStack>
            <YStack gap="s4_5" justifyContent="center" alignItems="center">
              <Text {...cascade(1)} secondary body>
                <Trans
                  i18nKey={completed ? "Swap <em>completed</em>" : "Swap request <em>sent</em>"}
                  components={{ em: <Text secondary body emphasized /> }}
                />
              </Text>
              <Text {...cascade(2)} title primary color="uiNeutralPrimary">
                {`$${fromUsdAmount.toLocaleString(language, { style: "decimal", minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
              </Text>
              <XStack {...cascade(3)} gap="s2" alignItems="center">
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
              <View {...cascade(4)}>
                <ArrowDown size={24} color="interactiveBaseBrandDefault" />
              </View>
              <Text {...cascade(5)} title primary color="uiNeutralPrimary">
                {`$${toUsdAmount.toLocaleString(language, { style: "decimal", minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
              </Text>
              <XStack {...cascade(6)} gap="s2" alignItems="center">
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
          <TransactionDetails chainId={chainId} fee={fee} hash={hash} />
        </ScrollView>
        <YStack alignItems="center" gap="s4" padding="s4">
          {!completed && (
            <Button
              primary
              width="100%"
              onPress={() => {
                invalidateSwap();
                router.dismissTo("/pending-proposals");
              }}
            >
              <Button.Text>{t("View pending request")}</Button.Text>
              <Button.Icon>
                <ArrowRight />
              </Button.Icon>
            </Button>
          )}
          <Pressable
            onPress={() => {
              invalidateSwap();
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

function invalidateSwap() {
  queryClient.invalidateQueries({ queryKey: ["swap"] }).catch(reportError);
}

const StyledGradient = styled(LinearGradient, {});
