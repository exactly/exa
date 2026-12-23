import { useEffect, useRef } from "react";
import type { NativeScrollEvent, NativeSyntheticEvent } from "react-native";

import reportError from "./reportError";

type TabName = "activity" | "card" | "index" | "pay-mode";

const subscribers = new Map<TabName, Set<() => void>>();

export default function useTabPress(name: TabName, onPress: () => void) {
  const handlerRef = useRef(onPress);
  handlerRef.current = onPress;

  useEffect(() => {
    const handler: () => void = () => handlerRef.current();
    let handlers = subscribers.get(name);
    if (!handlers) {
      handlers = new Set();
      subscribers.set(name, handlers);
    }
    handlers.add(handler);
    return () => {
      subscribers.get(name)?.delete(handler);
    };
  }, [name]);
}

export function useTabScroll(name: TabName, scrollToTop: () => void, refresh: () => Promise<unknown>) {
  const offsetRef = useRef(0);
  const pendingRef = useRef(false);
  useTabPress(name, () => {
    if (offsetRef.current <= 0) {
      refresh().catch(reportError);
      return;
    }
    pendingRef.current = true;
    scrollToTop();
  });
  function settle({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>) {
    offsetRef.current = nativeEvent.contentOffset.y;
    if (!pendingRef.current) return;
    pendingRef.current = false;
    refresh().catch(reportError);
  }
  return {
    scrollEventThrottle: 100,
    onScroll: ({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>) => {
      offsetRef.current = nativeEvent.contentOffset.y;
    },
    onScrollEndDrag: settle,
    onMomentumScrollEnd: settle,
  };
}

export function emitTabPress(name: TabName) {
  const handlers = subscribers.get(name);
  if (handlers) {
    for (const handler of handlers) {
      try {
        handler();
      } catch (error) {
        reportError(error);
      }
    }
  }
}
