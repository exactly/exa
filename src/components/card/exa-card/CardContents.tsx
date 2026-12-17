import React from "react";
import { useTranslation } from "react-i18next";
import { Platform } from "react-native";
import { useAnimatedStyle, useSharedValue } from "react-native-reanimated";

import { AnimatePresence, XStack, YStack } from "tamagui";

import { marketUSDCAddress } from "@exactly/common/generated/chain";
import { BASE_PRODUCT_ID, CLASSIC_PRODUCT_ID, PLATINUM_PRODUCT_ID } from "@exactly/common/panda";
import { borrowLimit, withdrawLimit } from "@exactly/lib";

import CorporateCard from "../../../assets/images/card-corporate.svg";
import BaseCard from "../../../assets/images/card-signature-base.svg";
import SignatureCard from "../../../assets/images/card-signature.svg";
import Card from "../../../assets/images/card.svg";
import { Loader } from "../../../generated/icons/Loader";
import { LockKeyhole } from "../../../generated/icons/LockKeyhole";
import { Snowflake } from "../../../generated/icons/Snowflake";
import useMarkets from "../../../utils/useMarkets";
import AnimatedView from "../../shared/AnimatedView";
import Text from "../../shared/Text";
import View from "../../shared/View";

export default function CardContents({
  isCredit,
  disabled,
  frozen,
  lastFour,
  revealing,
  productId,
}: {
  disabled: boolean;
  frozen: boolean;
  isCredit: boolean;
  lastFour?: string;
  productId?: string;
  revealing: boolean;
}) {
  const { markets } = useMarkets();
  const {
    t,
    i18n: { language },
  } = useTranslation();

  const rotation = useSharedValue(0);
  const rStyle = useAnimatedStyle(
    /* istanbul ignore next */ () => {
      rotation.value += 1;
      const rotationValue = `${rotation.value % 360}deg`;
      return { transform: [{ rotate: rotationValue }] };
    },
  );
  return (
    <XStack
      height={160}
      transition={{ preset: "default", properties: "opacity" }}
      justifyContent="space-between"
      padding="s4"
      opacity={disabled ? 0.5 : 1}
    >
      <YStack height="100%" justifyContent="space-between" alignItems="flex-start" flex={1} width="100%" zIndex={1}>
        <AnimatePresence mode="wait">
          {disabled ? (
            <LockKeyhole size={40} strokeWidth={2} color="white" />
          ) : revealing ? (
            <AnimatedView style={rStyle}>
              <Loader size={40} strokeWidth={2} color="white" />
            </AnimatedView>
          ) : frozen ? null : isCredit ? (
            <View
              key="credit"
              transition="default"
              opacity="1 enter:0 exit:0"
              transform="translateX(0px) enter:translateX(-100px) exit:translateX(-100px)"
            >
              <Text sensitive color="white" title maxFontSizeMultiplier={1} numberOfLines={1}>
                {`$${(markets ? Number(borrowLimit(markets, marketUSDCAddress)) / 1e6 : 0).toLocaleString(language, {
                  style: "decimal",
                  minimumFractionDigits: 2,
                  maximumFractionDigits: 2,
                })}`}
              </Text>
              <View>
                <Text color="white" emphasized caption maxFontSizeMultiplier={1} textTransform="uppercase">
                  {t("Available balance")}
                </Text>
              </View>
            </View>
          ) : (
            <View
              key="debit"
              transition="default"
              opacity="1 enter:0 exit:0"
              transform="translateX(0px) enter:translateX(100px) exit:translateX(100px)"
            >
              <Text sensitive color="white" title maxFontSizeMultiplier={1} numberOfLines={1}>
                {`$${(markets ? Number(withdrawLimit(markets, marketUSDCAddress)) / 1e6 : 0).toLocaleString(language, {
                  style: "decimal",
                  minimumFractionDigits: 2,
                  maximumFractionDigits: 2,
                })}`}
              </Text>
              <View>
                <Text color="white" emphasized caption maxFontSizeMultiplier={1} textTransform="uppercase">
                  {t("Available balance")}
                </Text>
              </View>
            </View>
          )}
        </AnimatePresence>
        {lastFour && (
          <Text color="white" mono footnote maxFontSizeMultiplier={1}>
            {`•••• ${lastFour}`}
          </Text>
        )}
      </YStack>
      <XStack
        transition="default"
        position="absolute"
        right="s0"
        left="s0"
        top="s0"
        bottom="s0"
        justifyContent="flex-end"
      >
        {productId === PLATINUM_PRODUCT_ID ? (
          <Card
            width="100%"
            height="100%"
            preserveAspectRatio="xMaxYMid"
            {...(Platform.OS === "web" ? undefined : { shouldRasterizeIOS: true })}
          />
        ) : productId === BASE_PRODUCT_ID ? (
          <BaseCard
            width="100%"
            height="100%"
            preserveAspectRatio="xMaxYMid"
            {...(Platform.OS === "web" ? undefined : { shouldRasterizeIOS: true })}
          />
        ) : productId === CLASSIC_PRODUCT_ID ? (
          <CorporateCard
            width="100%"
            height="100%"
            preserveAspectRatio="xMaxYMid"
            {...(Platform.OS === "web" ? undefined : { shouldRasterizeIOS: true })}
          />
        ) : (
          <SignatureCard
            width="100%"
            height="100%"
            preserveAspectRatio="xMaxYMid"
            {...(Platform.OS === "web" ? undefined : { shouldRasterizeIOS: true })}
          />
        )}
      </XStack>
      <AnimatePresence>
        {frozen && !disabled && !revealing && (
          <View
            key="frozen"
            position="absolute"
            top="s0"
            left="s0"
            right="s0"
            bottom="s0"
            backgroundColor="rgba(0,0,0,0.4)"
            zIndex={2}
            pointerEvents="none"
            transition={{ preset: "default", properties: "opacity" }}
            opacity="1 enter:0 exit:0"
          >
            <View position="absolute" top="s4" left="s4">
              <Snowflake size={40} strokeWidth={2} color="white" />
            </View>
          </View>
        )}
      </AnimatePresence>
    </XStack>
  );
}
