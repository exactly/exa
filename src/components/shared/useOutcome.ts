import { useEffect, useMemo, useRef, useState } from "react";
import { cancelAnimation, Easing, useReducedMotion, useSharedValue, withTiming } from "react-native-reanimated";

import type { TamaguiElement } from "tamagui";

export default function useOutcome(phase: string, label: string, tone?: "error" | "success") {
  const reduced = useReducedMotion();
  const result = phase === "working" && reduced ? "pending" : phase;
  const [state, setState] = useState<{
    active?: "error" | "success";
    covered: boolean;
    covers: number;
    seen: string;
    shown: string;
  }>({ covered: false, covers: 0, seen: result, shown: result });
  const { active, covered, covers, seen, shown } = state;
  if (seen !== result) {
    if (active && !covered) setState({ ...state, seen: result });
    else if (tone && !reduced && !active) setState({ ...state, active: tone, covered: false, seen: result });
    else setState({ ...state, active: tone && active, covered: covered && !!tone, seen: result, shown: result });
  }
  const working = shown === "working";
  const elapsed = useSharedValue(0);
  const time = useSharedValue(0);
  const fromRef = useRef<TamaguiElement>(null);
  const toRef = useRef<TamaguiElement>(null);
  useEffect(() => {
    if (!working) return;
    elapsed.value = 0;
    elapsed.value = withTiming(HOUR, { duration: HOUR, easing: Easing.linear });
    return () => cancelAnimation(elapsed);
  }, [elapsed, working]);
  useEffect(() => {
    if (!active) time.value = 0;
  }, [active, time]);
  return useMemo(
    () => ({
      covered,
      covers,
      elapsed,
      faded: { opacity: working ? 0 : 1, transition } as const,
      form: shown === "form" || working,
      from: fromRef,
      label,
      onCover: () =>
        setState((current) => ({ ...current, covered: true, covers: current.covers + 1, shown: current.seen })),
      onEnd: () => setState((current) => ({ ...current, active: undefined })),
      shown,
      time,
      to: toRef,
      tone: active,
      working,
    }),
    [active, covered, covers, elapsed, label, shown, time, working],
  );
}

const HOUR = 3_600_000;
const transition = { duration: 270, easing: "cubic-bezier(0.7, 0, 0.3, 0)", properties: "opacity" } as const;
