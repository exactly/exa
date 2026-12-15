import React from "react";

import { YStack } from "tamagui";
import type { RadiusTokens } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import chain from "@exactly/common/generated/chain";

import Image from "./Image";
import Text from "./Text";
import { lifiChainsOptions } from "../../utils/lifi";

export default function ChainLogo({
  chainId,
  size,
  borderRadius = "r_0",
  recycling,
}: {
  borderRadius?: RadiusTokens;
  chainId?: number;
  recycling?: boolean;
  size: number;
}) {
  const targetChainId = chainId ?? chain.id;
  const { data } = useQuery({
    ...lifiChainsOptions,
    select: (chains) => chains.find((c) => c.id === targetChainId),
  });
  if (!data?.logoURI) {
    const name = data?.name ?? (targetChainId === chain.id ? chain.name : undefined);
    return (
      <YStack
        width={size}
        height={size}
        borderRadius={borderRadius}
        backgroundColor="backgroundStrong"
        alignItems="center"
        justifyContent="center"
      >
        <Text fontSize={size * 0.4} fontWeight="bold" color="uiNeutralSecondary">
          {name ? name.slice(0, 2).toUpperCase() : "—"}
        </Text>
      </YStack>
    );
  }
  return (
    <Image
      source={{ uri: data.logoURI }}
      recyclingKey={recycling ? data.logoURI : undefined}
      width={size}
      height={size}
      borderRadius={borderRadius}
      overflow="hidden"
    />
  );
}
