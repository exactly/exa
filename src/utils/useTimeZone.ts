import { useSyncExternalStore } from "react";
import { AppState } from "react-native";

import { getCalendars } from "expo-localization";

export default function useTimeZone() {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

const listeners = new Set<() => void>();
let current = read();

AppState.addEventListener("change", (state) => {
  if (state !== "active") return;
  const next = read();
  if (next === current) return;
  current = next;
  for (const listener of listeners) listener();
});

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function snapshot() {
  return current;
}

function read() {
  return getCalendars()[0].timeZone ?? null;
}
