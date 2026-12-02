import React from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";

import { ScrollView, XStack, YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import chain, { chains as protocols } from "@exactly/common/generated/chain";

import { ArrowRight } from "../../generated/icons/ArrowRight";
import { Check } from "../../generated/icons/Check";
import { CheckCircle } from "../../generated/icons/CheckCircle";
import { lifiChainsOptions } from "../../utils/lifi";
import AssetLogo from "../shared/AssetLogo";
import ChainLogo from "../shared/ChainLogo";
import ModalSheet, { Inset } from "../shared/ModalSheet";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

export default function AssetMatchSheet({
  destinationChainId,
  destinationSymbol,
  onClose,
  onConfirm,
  onSelectAnother,
  open,
  sourceChainId,
  sourceSymbol,
}: {
  destinationChainId?: number;
  destinationSymbol: string;
  onClose: () => void;
  onConfirm: () => void;
  onSelectAnother: () => void;
  open: boolean;
  sourceChainId?: number;
  sourceSymbol: string;
}) {
  const { t } = useTranslation();
  const { data: lifiChains } = useQuery(lifiChainsOptions);
  const networkName = (id = chain.id) =>
    lifiChains?.find((c) => c.id === id)?.name ?? (protocols.get(id) ?? chain).name;
  return (
    <ModalSheet open={open} onClose={onClose} disableDrag scrollsUnderInset>
      <ScrollView showsVerticalScrollIndicator={false} maxHeight="web:100vh">
        <SafeView
          borderTopLeftRadius="r4"
          borderTopRightRadius="r4"
          backgroundColor="backgroundSoft"
          paddingHorizontal="s5"
          paddingTop="web:s7"
        >
          <YStack gap="s5">
            <XStack gap="s3" alignItems="center">
              <CheckCircle size={20} color="uiBrandSecondary" />
              <Text emphasized primary headline>
                {t("Supported asset match")}
              </Text>
            </XStack>
            <Text subHeadline secondary>
              {t(
                "{{source}} on {{network}} matches {{destination}} on {{chain}}. You can swap and bridge between these assets or just select another supported asset.",
                {
                  source: sourceSymbol,
                  network: networkName(sourceChainId),
                  destination: destinationSymbol,
                  chain: networkName(destinationChainId),
                },
              )}
            </Text>
            <XStack justifyContent="center" alignItems="center" gap="s5" paddingVertical="s4">
              <View position="relative">
                <AssetLogo symbol={sourceSymbol} chainId={sourceChainId} width={48} height={48} />
                {sourceChainId !== undefined && (
                  <View position="absolute" bottom={-4} right={-4}>
                    <ChainLogo chainId={sourceChainId} size={20} borderRadius="r_0" />
                  </View>
                )}
              </View>
              <ArrowRight size={24} color="uiBrandSecondary" />
              <View position="relative">
                <AssetLogo symbol={destinationSymbol} width={48} height={48} />
                <View position="absolute" bottom={-4} right={-4}>
                  <ChainLogo chainId={destinationChainId} size={20} borderRadius="r_0" />
                </View>
              </View>
            </XStack>
            <Button primary width="100%" onPress={onConfirm}>
              <Button.Text>
                {t("Swap and bridge {{source}} to {{destination}}", {
                  source: sourceSymbol,
                  destination: destinationSymbol,
                })}
              </Button.Text>
              <Button.Icon>
                <Check />
              </Button.Icon>
            </Button>
            <Pressable onPress={onSelectAnother}>
              <Text emphasized footnote color="uiBrandSecondary" centered>
                {t("Select another asset")}
              </Text>
            </Pressable>
          </YStack>
        </SafeView>
        <Inset />
      </ScrollView>
    </ModalSheet>
  );
}
