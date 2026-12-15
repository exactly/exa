import React from "react";
import { PixelRatio, useWindowDimensions } from "react-native";

import { getTokens, XStack, YStack } from "tamagui";

import Skeleton from "../shared/Skeleton";

export default function LoadingRow({ isLast = false }: { isLast?: boolean }) {
  const { fontScale } = useWindowDimensions();
  return (
    <XStack
      height={PixelRatio.roundToNearestPixel(Math.max(40, 38 * fontScale + 4)) + (isLast ? 24 : 16)}
      gap="s4"
      alignItems="center"
      paddingHorizontal="s4"
      paddingTop="s3"
      paddingBottom={isLast ? "s4" : "s3"}
    >
      <Skeleton width={getTokens().space.s7.val} height={getTokens().space.s7.val} radius={getTokens().radius.r3.val} />
      <YStack flex={1} gap="s2">
        <Skeleton width="45%" height={14} />
        <Skeleton width="30%" height={12} />
      </YStack>
      <YStack gap="s2" alignItems="flex-end">
        <Skeleton width={64} height={14} />
        <Skeleton width={40} height={12} />
      </YStack>
    </XStack>
  );
}
