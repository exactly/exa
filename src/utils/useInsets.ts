import { createContext, use } from "react";
import { Platform } from "react-native";
import { SafeAreaFrameContext, useSafeAreaInsets, type EdgeInsets } from "react-native-safe-area-context"; // eslint-disable-line no-restricted-imports -- single entry point for insets

import { sdk } from "@farcaster/miniapp-sdk";
import { useQuery } from "@tanstack/react-query";

import reportError from "./reportError";
import usePose, { useOpen } from "./usePose";

export default function useInsets() {
  const scoped = use(InsetsContext);
  const insets = useWindowInsets();
  const frame = use(SafeAreaFrameContext);
  const open = useOpen();
  if (scoped) return scoped;
  if (!open || !frame) return insets;
  const margin = (frame.width - column) / 2;
  const { top, bottom, left, right } = insets;
  return { top, bottom, left: Math.max(left, margin), right: Math.max(right, margin) };
}

export function useEdges() {
  const insets = useWindowInsets();
  return use(InsetsContext) ?? insets;
}

export const useWindowInsets = Platform.OS === "web" ? useWebInsets : useDeviceInsets;

export function useCorner() {
  const { left, right } = useWindowInsets();
  return usePose() === "closed" ? { left, right } : { left: 0, right: 0 };
}

export const InsetsContext = createContext<EdgeInsets | undefined>(undefined);
export const narrow = 440;
const column = 560;

function useDeviceInsets() {
  const insets = useSafeAreaInsets();
  return Platform.OS === "ios" && insets.left + insets.right > 0 ? { ...insets, top: Math.max(insets.top, 8) } : insets;
}

function useWebInsets() {
  const device = useSafeAreaInsets();
  const { data: isMiniApp } = useQuery({ queryKey: ["is-miniapp"] });
  const { data: miniApp } = useQuery({
    queryKey: ["miniapp-insets"],
    queryFn: miniAppInsets,
    enabled: !!isMiniApp,
    staleTime: Infinity,
    retry: false,
  });
  return isMiniApp && miniApp ? miniApp : device;
}

async function miniAppInsets() {
  try {
    const { client } = await sdk.context;
    return client.safeAreaInsets ?? null;
  } catch (error) {
    reportError(error);
    return null;
  }
}
