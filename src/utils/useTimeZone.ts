import { useSyncExternalStore } from "react";
import { AppState } from "react-native";

import { getCalendars } from "expo-localization";

const listeners = new Set<() => void>();
let current = read();

function read() {
  return getCalendars()[0].timeZone ?? null;
}

function refresh() {
  const next = read();
  if (next !== current) {
    current = next;
    for (const listener of listeners) listener();
  }
  return current;
}

AppState.addEventListener("change", (state) => {
  if (state === "active") refresh();
});

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export default function useTimeZone() {
  return useSyncExternalStore(subscribe, () => current);
}
