import { useEffect } from "react";
import { AppState } from "react-native";

import { hashKey } from "@tanstack/react-query";
import { createParser } from "eventsource-parser";
import { fetch } from "expo/fetch";

import { base } from "./connectivity";
import queryClient, { isServer, type EventKind } from "./queryClient";
import reportError from "./reportError";

export default function useEvents() {
  useEffect(() => {
    if (isServer) return;
    let request: AbortController | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let flush: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    let rejected: number | undefined;
    let opened = false;
    let live = false;
    const pending = new Set<EventKind>();

    const appState = AppState.addEventListener("change", update);
    const unsubscribe = queryClient.getQueryCache().subscribe(({ query: { queryHash } }) => {
      if (queryHash === authHash) update();
    });
    update();
    return () => {
      appState.remove();
      unsubscribe();
      disconnect();
      clearTimeout(flush);
    };

    function update() {
      if (AppState.currentState !== "background" && authenticated()) {
        if (!request && retry === undefined) connect();
      } else {
        disconnect();
      }
    }

    function authenticated() {
      const expires = queryClient.getQueryData<number>(["auth"]);
      return expires !== undefined && expires !== rejected && Date.now() < expires;
    }

    function schedule(events: readonly EventKind[]) {
      for (const kind of events) pending.add(kind);
      flush ??= setTimeout(() => {
        flush = undefined;
        invalidate([...pending]);
        pending.clear();
      }, 250);
    }

    function drop() {
      if (!live) return;
      live = false;
      invalidate(kinds, false);
    }

    function connect() {
      const controller = new AbortController();
      const auth = queryClient.getQueryData<number>(["auth"]);
      const parser = createParser({
        onEvent: ({ event }) => {
          if (event === "ready") {
            live = true;
            attempts = 0;
            if (opened) schedule(kinds);
            opened = true;
            return;
          }
          const kind = kinds.find((candidate) => candidate === event);
          if (kind) schedule([kind]);
        },
        onComment: () => {
          queryClient
            .refetchQueries({
              predicate: ({ meta, state }) => state.status === "error" && !!meta?.events,
              type: "active",
            })
            .catch(reportError);
        },
      });
      let stall: ReturnType<typeof setTimeout> | undefined;
      request = controller;
      watch();
      stream(`${base}/events`, controller.signal, (chunk) => {
        watch();
        parser.feed(chunk);
      }).then(end, () => end(0));

      function watch() {
        clearTimeout(stall);
        stall = setTimeout(() => controller.abort(), 70_000);
      }

      function end(status: number) {
        clearTimeout(stall);
        if (request !== controller) return;
        request = undefined;
        if (status === 401) rejected = auth;
        drop();
        if (status === 401) return;
        retry = setTimeout(
          () => {
            retry = undefined;
            if (authenticated()) schedule(kinds);
            update();
          },
          Math.min(1000 * 2 ** attempts++, 30_000),
        );
      }
    }

    function disconnect() {
      drop();
      clearTimeout(retry);
      retry = undefined;
      const current = request;
      request = undefined;
      current?.abort();
    }
  }, []);
}

async function stream(url: string, signal: AbortSignal, feed: (chunk: string) => void) {
  const response = await fetch(url, { credentials: "include", headers: { Accept: "text/event-stream" }, signal });
  if (!response.ok || !response.body) return response.status;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return response.status;
    feed(decoder.decode(value, { stream: true }));
  }
}

function invalidate(events: readonly EventKind[], refetch = true) {
  queryClient
    .invalidateQueries({
      predicate: ({ meta }) => !!meta?.events?.some((kind) => events.includes(kind)),
      refetchType: refetch ? "active" : "none",
    })
    .catch(reportError);
}

const kinds: readonly EventKind[] = ["pay"];
const authHash = hashKey(["auth"]);
