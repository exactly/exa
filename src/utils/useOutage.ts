import { useSyncExternalStore } from "react";

import { onlineManager, useQuery } from "@tanstack/react-query";

export default function useOutage() {
  const online = useSyncExternalStore(
    subscribe,
    () => onlineManager.isOnline(),
    () => true,
  );
  const { data: internet } = useQuery<boolean>({ queryKey: ["banner", "internet"] });
  if (!online) return internet ? "exa" : "internet";
}

export function subscribe(listener: () => void) {
  return onlineManager.subscribe(listener);
}
