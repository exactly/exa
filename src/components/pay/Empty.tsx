import React from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native";

import exaCardBlob from "../../assets/images/exa-card-blob.svg";
import exaCard from "../../assets/images/exa-card.svg";
import EmptyState from "../shared/Empty";
import ThemedSvg from "../shared/ThemedSvg";
import View from "../shared/View";

export default function Empty() {
  const { t } = useTranslation();
  return (
    <EmptyState
      title={t("No payments pending")}
      description={t("You’re all caught up! Start using your card in Pay Later mode to see payments listed here.")}
      fallback={
        <View width="100%" aspectRatio={1} justifyContent="center" alignItems="center" position="relative">
          <View style={StyleSheet.absoluteFill}>
            <ThemedSvg xml={exaCardBlob} width="100%" height="100%" />
          </View>
          <View style={StyleSheet.absoluteFill}>
            <ThemedSvg xml={exaCard} width="100%" height="100%" />
          </View>
        </View>
      }
    />
  );
}
