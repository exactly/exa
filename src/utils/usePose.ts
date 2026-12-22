import { createContext, use } from "react";
import { Platform } from "react-native";
import { SafeAreaFrameContext, SafeAreaInsetsContext } from "react-native-safe-area-context";

export default function usePose() {
  const pose = useWindowPose();
  return use(PoseContext) ?? pose;
}

export function useWindowPose() {
  if (Platform.OS !== "ios") return;
  const frame = use(SafeAreaFrameContext);
  const insets = use(SafeAreaInsetsContext);
  const open = !!frame && frame.width >= 600;
  if (insets && insets.left + insets.right > 0) return open ? "wide" : "closed";
  return open ? "tall" : undefined;
}

export function useOpen() {
  const pose = usePose();
  return pose === "wide" || pose === "tall";
}

export const PoseContext = createContext<"closed" | undefined>(undefined);
