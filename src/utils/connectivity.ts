import { AppState, Platform } from "react-native";

import { addNetworkStateListener } from "expo-network";

import { onlineManager } from "@tanstack/react-query";

import domain from "@exactly/common/domain";
import chain from "@exactly/common/generated/chain";

import queryClient from "./queryClient";
import reportError from "./reportError";

const isServer = typeof window === "undefined";

export const origin = Platform.OS === "web" && !isServer ? window.location.origin : `https://${domain}`;
export const base = new URL(origin).hostname === "localhost" ? "http://localhost:3000/api" : `${origin}/api`;

let answers = 0;
let probe: Promise<void> | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

export function answered() {
  answers += 1;
}

export function ping() {
  if (probe) return probe;
  clearTimeout(timer);
  const before = answers;
  probe = (async () => {
    const internet = reach(chain.rpcUrls.alchemy.http[0]);
    const reached = await reach(base);
    if (!reached) queryClient.setQueryData(["banner", "internet"], await internet);
    const online = reached || answers !== before;
    probe = undefined;
    onlineManager.setOnline(online);
    if (!online && AppState.currentState === "active") timer = setTimeout(wake, 3000);
  })();
  return probe;
}

function reach(url: string) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  return fetch(url, { method: "HEAD", mode: "no-cors", cache: "no-store", signal: controller.signal })
    .then(
      () => true,
      () => false,
    )
    .finally(() => clearTimeout(timeout));
}

function wake() {
  ping().catch(reportError);
}

if (!isServer) {
  onlineManager.setEventListener(() => {
    const network = addNetworkStateListener(({ isConnected, isInternetReachable }) => {
      if (isConnected === false || isInternetReachable === false || !onlineManager.isOnline()) wake();
    });
    return () => network.remove();
  });
  AppState.addEventListener("change", (state) => {
    if (state !== "active") clearTimeout(timer);
    else if (!onlineManager.isOnline()) wake();
  });
}
