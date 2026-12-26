import React from "react";
import { useTranslation } from "react-i18next";

import { YStack } from "tamagui";

import AssetSelector from "../shared/AssetSelector";
import ModalSheet, { Header, Inset, ScrollView } from "../shared/ModalSheet";
import Text from "../shared/Text";

import type { Address } from "@exactly/common/validation";

export default function AssetSelectionSheet({
  chainId,
  open,
  onClose,
  onAssetSelected,
}: {
  chainId: number;
  onAssetSelected: (market: Address, external: boolean) => void;
  onClose: () => void;
  open: boolean;
}) {
  const { t } = useTranslation();
  return (
    <ModalSheet open={open} onClose={onClose} backgroundColor="backgroundMild" scrollsUnderInset>
      <YStack flexShrink={1} paddingHorizontal="s4">
        <Header paddingTop="s7" paddingBottom="s4_5">
          <Text emphasized subHeadline primary textAlign="center">
            {t("Select an asset")}
          </Text>
        </Header>
        <ScrollView showsVerticalScrollIndicator={false}>
          <AssetSelector
            chainId={chainId}
            sortBy="usdcFirst"
            onSubmit={(market, isExternalAsset) => {
              onAssetSelected(market, isExternalAsset);
              onClose();
            }}
          />
          <Inset />
        </ScrollView>
      </YStack>
    </ModalSheet>
  );
}
