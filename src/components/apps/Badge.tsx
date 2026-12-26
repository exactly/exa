import React, { useState } from "react";
import { Platform } from "react-native";

import { Image } from "expo-image";

import Text from "../shared/Text";
import View from "../shared/View";

import type { App } from "../../utils/apps";

export default function Badge({ app: { icon, name }, large }: { app: App; large?: boolean }) {
  const [failed, setFailed] = useState(false);
  return (
    <View
      width={large ? "s9" : "s7"}
      height={large ? "s9" : "s7"}
      borderRadius={large ? "r6" : "r4"}
      overflow="hidden"
      backgroundColor="interactiveBaseBrandSoftDefault"
      alignItems="center"
      justifyContent="center"
    >
      {icon && !failed && Platform.OS !== "web" ? (
        <Image
          source={{ uri: icon }}
          contentFit="cover"
          style={{ width: "100%", height: "100%" }}
          onError={() => {
            setFailed(true);
          }}
        />
      ) : (
        <Text emphasized title={large} headline={!large} color="interactiveTextBrandDefault">
          {name.slice(0, 1).toUpperCase()}
        </Text>
      )}
    </View>
  );
}
