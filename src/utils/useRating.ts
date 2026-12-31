import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect, useRef } from "react";
import { AppState } from "react-native";

import { isAvailableAsync, requestReview } from "expo-store-review";

import { offrampState } from "./offramp";
import queryClient, { type ActivityItem } from "./queryClient";
import reportError from "./reportError";
import { busy, cover } from "./update";
import payState from "../components/activity/payState";

let earnedAt = 0;

export default function useRating(state: "failure" | "form" | "pending" | "success") {
  const startedRef = useRef<number>(undefined);
  useEffect(() => {
    switch (state) {
      case "form":
        startedRef.current = 0;
        break;
      case "pending":
        if (startedRef.current === 0) startedRef.current = Date.now();
        break;
      case "success":
        if (startedRef.current && Date.now() - startedRef.current <= 20_000) earnedAt = Date.now();
        break;
      case "failure":
        postponeRating();
    }
  }, [state]);
}

export function postponeRating() {
  AsyncStorage.setItem("rating.postponed", String(Date.now())).catch(reportError);
}

export async function requestRating(signal: AbortSignal) {
  if (Date.now() - earnedAt > 5 * 60_000) return;
  const activity = (queryClient.getQueryData<ActivityItem[]>(["activity"]) ?? []).map((item) => ({
    age: Date.now() - Date.parse(item.timestamp),
    state:
      item.type === "pay"
        ? payState(item)
        : item.type === "sent"
          ? item.offramp && offrampState(item.offramp)
          : "status" in item
            ? item.status
            : undefined,
    type: item.type,
  }));
  if (
    !activity.some(({ age }) => age >= WEEK) ||
    activity.some(
      ({ age, state }) =>
        age < WEEK && state && ["declined", "failed", "refunded", "refundFailed", "refunding"].includes(state),
    ) ||
    activity.filter(
      ({ state, type }) => type !== "received" && (!state || ["completed", "pending", "settled"].includes(state)),
    ).length < 3
  )
    return;
  const [requested, postponed] = await Promise.all([
    AsyncStorage.getItem("rating.requested"),
    AsyncStorage.getItem("rating.postponed"),
  ]);
  if (Date.now() - Number(requested) < 120 * 24 * 60 * 60_000 || Date.now() - Number(postponed) < WEEK) return;
  if (!(await isAvailableAsync())) return;
  if (
    signal.aborted ||
    busy() ||
    queryClient.getQueryData<number>(["lock"]) ||
    queryClient.getQueryData<boolean>(["onesignal", "prompt"]) ||
    AppState.currentState !== "active"
  )
    return;
  earnedAt = 0;
  const uncover = cover();
  try {
    await AsyncStorage.setItem("rating.requested", String(Date.now()));
    await requestReview();
  } catch (error: unknown) {
    await AsyncStorage.removeItem("rating.requested");
    throw error;
  } finally {
    setTimeout(uncover, 3000);
  }
}

const WEEK = 7 * 24 * 60 * 60_000;
