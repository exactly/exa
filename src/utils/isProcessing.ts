import { useEffect, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { isAfter, subDays } from "date-fns";

import type { ActivityItem } from "./queryClient";

export function useProcessing(timestamp?: number | string) {
  const [now, setNow] = useState(Date.now);
  const processing = timestamp !== undefined && isProcessing(timestamp, now);
  useReset(processing, now, setNow);
  return processing;
}

export function useProcessingBalance(enabled: boolean) {
  const [now, setNow] = useState(Date.now);
  const { data } = useQuery<ActivityItem[], Error, number>({
    queryKey: ["activity"],
    enabled,
    select: (activity) =>
      activity.reduce(
        (total, item) =>
          item.type === "panda" && item.status !== "declined" && isProcessing(item.timestamp, now)
            ? total + item.usdAmount
            : total,
        0,
      ),
  });
  useReset(enabled, now, setNow);
  return data;
}

function useReset(active: boolean, now: number, setNow: (now: number) => void) {
  useEffect(() => {
    if (!active) return;
    const midnight = new Date(now).setUTCHours(24, 0, 0, 0);
    const timer = setTimeout(() => setNow(Date.now()), midnight - Date.now());
    return () => clearTimeout(timer);
  }, [active, now, setNow]);
}

function isProcessing(timestamp: number | string, now: number) {
  const nextReset = subDays(new Date(now), 1);
  nextReset.setUTCHours(13, 0, 0, 0);
  return isAfter(new Date(timestamp), nextReset);
}
