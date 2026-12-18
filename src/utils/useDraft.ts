import { useEffect, useRef, useState } from "react";

import { useNavigation } from "expo-router";

import queryClient from "./queryClient";
import { draft } from "./update";

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- typed read of the saved snapshot
export function useRestore<T>(key: string) {
  const [restored] = useState(() => queryClient.getQueryData<T>(["draft", key]));
  return restored;
}

export default function useDraft(key: string, snapshot: () => unknown) {
  const navigation = useNavigation();
  const ref = useRef(snapshot);
  useEffect(() => {
    ref.current = snapshot;
  });
  useEffect(() => {
    queryClient.removeQueries({ queryKey: ["draft", key], exact: true });
    return draft(key, () => (navigation.isFocused() ? ref.current() : undefined));
  }, [key, navigation]);
}
