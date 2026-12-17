import React from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";

import { YStack } from "tamagui";

import { BASE_PRODUCT_ID, CLASSIC_PRODUCT_ID, PLATINUM_PRODUCT_ID } from "@exactly/common/panda";

import CardContents from "./CardContents";
import { Zap } from "../../../generated/icons/Zap";
import Text from "../../shared/Text";
import View from "../../shared/View";

export default function ExaCard({
  disabled = false,
  frozen,
  lastFour,
  mode,
  onModePress,
  onPress,
  productId,
  revealing,
}: {
  disabled?: boolean;
  frozen: boolean;
  lastFour?: string;
  mode?: number;
  onModePress?: () => void;
  onPress?: () => void;
  productId?: string;
  revealing: boolean;
}) {
  const { t } = useTranslation();
  const credit = (mode ?? 0) > 0;
  const corporate = productId === CLASSIC_PRODUCT_ID;
  const background =
    productId === PLATINUM_PRODUCT_ID
      ? "black"
      : productId === BASE_PRODUCT_ID
        ? "baseBlue"
        : corporate
          ? "cardBusinessBackground"
          : "cardBackground";
  return (
    <YStack width="100%" borderRadius="r4" borderWidth={0}>
      <Pressable onPress={onPress}>
        <View
          zIndex={3}
          backgroundColor={background}
          borderColor={background}
          borderRadius="r4"
          borderWidth={1}
          overflow="hidden"
        >
          <CardContents
            isCredit={credit}
            disabled={disabled}
            frozen={frozen}
            lastFour={lastFour}
            revealing={revealing}
            productId={productId}
          />
          {onModePress && !frozen && !disabled && (
            <View position="absolute" right="s4" bottom="s4" zIndex={4}>
              <Pressable role="button" aria-label={t("Pay mode")} hitSlop={8} onPress={onModePress}>
                <View
                  width={36}
                  height={36}
                  borderRadius="r2"
                  alignItems="center"
                  justifyContent="center"
                  backgroundColor={credit ? "cardCreditInteractive" : "cardDebitInteractive"}
                >
                  {credit ? (
                    <Text headline emphasized color="cardCreditText" maxFontSizeMultiplier={1}>
                      {mode}
                    </Text>
                  ) : (
                    <Zap size={20} color="cardDebitText" />
                  )}
                </View>
              </Pressable>
            </View>
          )}
        </View>
      </Pressable>
    </YStack>
  );
}
