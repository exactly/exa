import React from "react";
import { useTranslation } from "react-i18next";
import { PixelRatio, Pressable } from "react-native";
import { FadeIn, FadeOut, LinearTransition } from "react-native-reanimated";

import { useRouter } from "expo-router";

import { Spinner, XStack, YStack } from "tamagui";

import { formatUnits } from "viem";

import chain from "@exactly/common/generated/chain";

import { ArrowDownToLine } from "../../generated/icons/ArrowDownToLine";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { ChevronRight } from "../../generated/icons/ChevronRight";
import { Headset } from "../../generated/icons/Headset";
import { IdCard } from "../../generated/icons/IdCard";
import { Info } from "../../generated/icons/Info";
import { RefreshCw } from "../../generated/icons/RefreshCw";
import errorToast from "../../utils/errorToast";
import reportError from "../../utils/reportError";
import useAccount from "../../utils/useAccount";
import useBeginKYC from "../../utils/useBeginKYC";
import useMove, { contactSupport, moveTitle } from "../../utils/useMove";
import useOnboardingSteps from "../../utils/useOnboardingSteps";
import AnimatedView from "../shared/AnimatedView";
import ChainLogo from "../shared/ChainLogo";
import Text from "../shared/Text";
import View from "../shared/View";

import type { KYCState } from "../../utils/useKYC";

export default function GettingStarted({ isDeployed, kyc }: { isDeployed: boolean; kyc: KYCState }) {
  const router = useRouter();
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const { mutate: beginKYC, isPending } = useBeginKYC();
  const step = useOnboardingSteps({ kyc, isDeployed }).find(({ status }) => status !== "completed");
  const { address: account } = useAccount();
  const { left, move, network, source, status, symbol } = useMove();
  const moving = step?.id === "add-funds" ? status : undefined;
  const busy = moving === "moving" || moving === "setup";
  const stuck = moving === "late" || moving === "failed";
  const warning = stuck || moving === "refunded";
  const amount =
    source &&
    `${Number(formatUnits(source.amount, source.decimals)).toLocaleString(language, { maximumFractionDigits: 2 })} ${source.symbol}`;
  const title = moving ? moveTitle(t, moving, symbol, network) : step ? t(step.title, { chain: chain.name }) : "";
  const description =
    moving === "idle"
      ? amount
      : moving === "moving"
        ? t("About {{count}} min left", { count: left })
        : moving === "setup"
          ? t("Your card will be ready in a few minutes.")
          : moving === "refunded"
            ? t("The move did not finish. Your funds are safe. Try again.")
            : stuck
              ? t("Contact support and we will help you.")
              : step?.id === "verify-identity" && source
                ? t("Your {{symbol}} on {{network}} is safe. After verification, you can use it with your Exa Card.", {
                    symbol,
                    network,
                  })
                : undefined;
  function handleStepPress() {
    if (isPending) return;
    if (moving === "idle" || moving === "refunded") {
      router.setParams({ move: "true" });
      return;
    }
    if (stuck && account && move) {
      contactSupport(t, account, move);
      return;
    }
    switch (step?.status === "pending" ? step.id : undefined) {
      case "add-funds":
        router.push("/add-funds");
        break;
      case "verify-identity":
        beginKYC(undefined, {
          onError(error) {
            errorToast(error, t("Error verifying identity"), { duration: 1000 });
            reportError(error);
          },
        });
        break;
      default:
        router.push("/getting-started");
    }
  }

  return (
    <AnimatedView
      entering={FadeIn}
      exiting={FadeOut}
      layout={LinearTransition}
      backgroundColor="backgroundBrandSoft"
      borderWidth={1}
      borderColor="borderBrandSoft"
      borderRadius="r3"
    >
      <XStack justifyContent="space-between" alignItems="center" padding="s4">
        <Text emphasized headline color="uiBrandSecondary" maxFontSizeMultiplier={1.3}>
          {t("Getting Started")}
        </Text>
        <Pressable hitSlop={15}>
          <XStack gap="s1" alignItems="center">
            <Pressable
              hitSlop={15}
              onPress={() => {
                router.push("/getting-started");
              }}
            >
              <Text emphasized footnote color="interactiveBaseBrandDefault">
                {t("View all steps")}
              </Text>
            </Pressable>
            <ChevronRight size={14 * PixelRatio.getFontScale()} color="interactiveTextBrandDefault" />
          </XStack>
        </Pressable>
      </XStack>
      <XStack justifyContent="space-between" alignItems="center" padding="s4">
        <XStack gap="s3" alignItems="center" flex={1}>
          {moving === "idle" ? (
            <ChainLogo chainId={source?.chainId ?? chain.id} size={32} />
          ) : busy ? (
            <Spinner color="uiBrandSecondary" />
          ) : warning ? (
            <Info size={24 * PixelRatio.getFontScale()} color="uiWarningSecondary" />
          ) : step?.id === "add-funds" ? (
            <ArrowDownToLine size={24 * PixelRatio.getFontScale()} color="uiBrandSecondary" />
          ) : (
            <IdCard size={24 * PixelRatio.getFontScale()} color="uiBrandSecondary" />
          )}
          <YStack flex={1} gap="s1">
            <Text
              emphasized
              headline
              color={warning ? "uiWarningSecondary" : "uiBrandSecondary"}
              maxFontSizeMultiplier={1.3}
            >
              {title}
            </Text>
            {description && (
              <Text footnote secondary>
                {description}
              </Text>
            )}
          </YStack>
        </XStack>
        {!busy && (
          <Pressable hitSlop={15} onPress={handleStepPress}>
            <View
              width={44}
              height={44}
              backgroundColor="interactiveBaseBrandDefault"
              borderRadius="r3"
              justifyContent="center"
              alignItems="center"
            >
              {isPending ? (
                <Spinner color="interactiveOnBaseBrandDefault" size="small" />
              ) : moving === "refunded" ? (
                <RefreshCw size={24 * PixelRatio.getFontScale()} color="interactiveOnBaseBrandDefault" />
              ) : stuck ? (
                <Headset size={24 * PixelRatio.getFontScale()} color="interactiveOnBaseBrandDefault" />
              ) : (
                <ArrowRight size={24 * PixelRatio.getFontScale()} color="interactiveOnBaseBrandDefault" />
              )}
            </View>
          </Pressable>
        )}
      </XStack>
    </AnimatedView>
  );
}
