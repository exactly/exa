import { useEffect } from "react";

import { useNavigation, useRoute, type NativeStackNavigationProp } from "expo-router";

export default function useBlurReset(parameters: Record<string, undefined>, enabled: boolean) {
  const navigation = useNavigation<NativeStackNavigationProp<Record<string, Record<string, undefined>>>>();
  const { key } = useRoute();
  useEffect(() => {
    if (!enabled) return;
    return navigation.addListener("blur", () => {
      const { index, routes } = navigation.getState();
      if (routes[index]?.key !== key) navigation.setParams(parameters);
    });
  }, [enabled, key, navigation, parameters]);
}
