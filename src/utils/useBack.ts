import { useEffect, useRef } from "react";

import { useNavigation, type NativeStackNavigationProp } from "expo-router";

export default function useBack() {
  const navigation = useNavigation<NativeStackNavigationProp<Record<string, object | undefined>>>();
  const slideRef = useRef<"covered" | "returning">(undefined);
  useEffect(() => {
    const removeStart = navigation.addListener("transitionStart", ({ data: { closing } }) => {
      slideRef.current = closing ? undefined : slideRef.current && "returning";
    });
    const removeEnd = navigation.addListener("transitionEnd", ({ data: { closing } }) => {
      slideRef.current = closing ? "covered" : undefined;
    });
    return () => {
      removeStart();
      removeEnd();
    };
  }, [navigation]);
  function back(fallback: () => void) {
    if (!navigation.isFocused()) return;
    if (slideRef.current === "returning") {
      slideRef.current = undefined;
      return;
    }
    if (navigation.canGoBack()) navigation.goBack();
    else fallback();
  }
  return back;
}
