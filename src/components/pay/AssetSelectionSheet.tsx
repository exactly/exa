import React from "react";

import AssetSelector from "../shared/AssetSelector";
import ModalSheet, { ScrollView } from "../shared/ModalSheet";
import SafeView from "../shared/SafeView";
import View from "../shared/View";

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
  return (
    <ModalSheet open={open} onClose={onClose} backgroundColor="backgroundMild">
      <SafeView paddingTop="s0" fullScreen>
        <ScrollView>
          <View padded paddingTop="s6" paddingBottom="s0">
            <AssetSelector
              chainId={chainId}
              sortBy="usdcFirst"
              onSubmit={(market, isExternalAsset) => {
                onAssetSelected(market, isExternalAsset);
                onClose();
              }}
            />
          </View>
        </ScrollView>
      </SafeView>
    </ModalSheet>
  );
}
