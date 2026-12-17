import React from "react";
import { Pressable } from "react-native";

import { YStack } from "tamagui";

import { BASE_PRODUCT_ID, CLASSIC_PRODUCT_ID, PLATINUM_PRODUCT_ID } from "@exactly/common/panda";

import CardContents from "./CardContents";
import View from "../../shared/View";

export default function ExaCard({
  disabled = false,
  frozen,
  lastFour,
  mode,
  onPress,
  productId,
  revealing,
}: {
  disabled?: boolean;
  frozen: boolean;
  lastFour?: string;
  mode?: number;
  onPress?: () => void;
  productId?: string;
  revealing: boolean;
}) {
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
            isCredit={(mode ?? 0) > 0}
            disabled={disabled}
            frozen={frozen}
            lastFour={lastFour}
            revealing={revealing}
            productId={productId}
          />
        </View>
      </Pressable>
    </YStack>
  );
}
