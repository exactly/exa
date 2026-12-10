import { useEffect, useRef, useState } from "react";

import { useNavigation } from "expo-router";

import queryClient from "./queryClient";
import { draft } from "./update";

export default function useDraft<T>(key: string, snapshot: () => T) {
  const [restored] = useState(() => queryClient.getQueryData<T>(["draft", key]));
  const navigation = useNavigation();
  const ref = useRef(snapshot);
  useEffect(() => {
    ref.current = snapshot;
  });
  useEffect(() => {
    queryClient.removeQueries({ queryKey: ["draft", key], exact: true });
    return draft(key, () => (navigation.isFocused() ? ref.current() : undefined));
  }, [key, navigation]);
  return restored;
}
