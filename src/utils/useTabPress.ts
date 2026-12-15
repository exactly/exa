import { useEffect, useEffectEvent } from "react";

import reportError from "./reportError";

type TabName = "activity" | "card" | "index" | "pay-mode";

const subscribers = new Map<TabName, Set<() => void>>();

export default function useTabPress(name: TabName, onPress: () => void) {
  const press = useEffectEvent(onPress);

  useEffect(() => {
    const handler: () => void = () => press();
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
