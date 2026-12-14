import { useEffect, useRef } from "react";

import { useNavigation } from "expo-router";

export default function useBack() {
  const navigation = useNavigation();
  const leavingRef = useRef(false);
  useEffect(
    () =>
      navigation.addListener("state", () => {
        leavingRef.current = false;
      }),
    [navigation],
  );
  function back(fallback: () => void) {
    if (leavingRef.current || !navigation.isFocused()) return;
    leavingRef.current = true;
    if (navigation.canGoBack()) navigation.goBack();
    else fallback();
  }
  return back;
}
