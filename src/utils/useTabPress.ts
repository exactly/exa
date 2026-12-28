import { useEffect, useRef, type RefObject } from "react";
import { makeMutable, scrollTo, useAnimatedReaction, useAnimatedRef } from "react-native-reanimated";

import reportError from "./reportError";

type TabName = "activity" | "card" | "index" | "pay-mode";

const subscribers = new Map<TabName, Set<RefObject<{ refresh: () => Promise<unknown>; scroll: () => void }>>>();

const opening = makeMutable<{ name?: TabName }>({});

export default function useTabPress(
  name: TabName,
  scrollRef: RefObject<unknown>,
  scroll: () => void,
  refresh: () => Promise<unknown>,
) {
  const handlerRef = useRef({ refresh, scroll });
  handlerRef.current = { refresh, scroll };

  useEffect(() => {
    let handlers = subscribers.get(name);
    if (!handlers) {
      handlers = new Set();
      subscribers.set(name, handlers);
    }
    handlers.add(handlerRef);
    return () => {
      subscribers.get(name)?.delete(handlerRef);
    };
  }, [name]);

  const animatedRef = useAnimatedRef();
  useEffect(() => {
    animatedRef(scrollRef.current as typeof animatedRef.current);
  }, [animatedRef, scrollRef]);
  useAnimatedReaction(
    /* istanbul ignore next */ () => opening.value,
    /* istanbul ignore next */ (next, previous) => {
      if (previous !== null && next !== previous && next.name === name) scrollTo(animatedRef, 0, 0, false);
    },
  );
}

/* istanbul ignore next */
export function openAtTop(name: TabName) {
  "worklet";
  opening.value = { name };
}

let frame = 0;

export function emitTabPress(name: TabName, scrolls: boolean) {
  cancelAnimationFrame(frame);
  const handlers = [...(subscribers.get(name) ?? [])];
  if (scrolls) for (const { current } of handlers) current.scroll();
  frame = requestAnimationFrame(() => {
    for (const { current } of handlers) current.refresh().catch(reportError);
  });
}
