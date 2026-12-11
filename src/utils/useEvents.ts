import { useEffect } from "react";
import { AppState } from "react-native";

import { hashKey, type Query } from "@tanstack/react-query";
import { getBlockNumber } from "@wagmi/core";
import { createParser } from "eventsource-parser";
import { fetch } from "expo/fetch";

import chain from "@exactly/common/generated/chain";

import { base } from "./connectivity";
import queryClient, { isServer } from "./queryClient";
import reportError from "./reportError";
import exa from "./wagmi/exa";

import type { EventKind } from "@exactly/server/api"; // eslint-disable-line @nx/enforce-module-boundaries

export default function useEvents() {
  useEffect(() => {
    if (isServer) return;
    let request: AbortController | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let flush: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    let rejected: number | undefined;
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
        const batch = new Set(pending);
        pending.clear();
        invalidate(({ meta }) => !!meta?.events?.some((kind) => batch.has(kind)));
      }, 250);
    }

    function catchUp(since?: number) {
      if (since !== undefined) {
        invalidate(({ meta, state }) => !!meta?.events && state.dataUpdatedAt < since);
        return;
      }
      queryClient
        .refetchQueries(
          { predicate: ({ meta }) => !!meta?.events, stale: true, type: "active" },
          { cancelRefetch: false },
        )
        .catch(reportError);
    }

    function connect() {
      const controller = new AbortController();
      const auth = queryClient.getQueryData<number>(["auth"]);
      let since = Date.now();
      const parser = createParser({
        onEvent: ({ event, data }) => {
          if (event === "ready") {
            live = true;
            attempts = 0;
            catchUp(since);
            since = Infinity;
            return;
          }
          const kind = kinds.find((candidate) => candidate === event);
          if (!kind) return;
          if (/^\d+$/.test(data)) hold(kind, BigInt(data));
          else schedule([kind]);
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
      let target: bigint | undefined;
      const held = new Set<EventKind>();
      request = controller;
      watch();
      stream(`${base}/events`, controller.signal, (chunk) => {
        watch();
        parser.feed(chunk);
      }).then(end, () => end(0));

      function hold(kind: EventKind, block: bigint) {
        held.add(kind);
        if (target !== undefined) {
          if (block > target) target = block;
          return;
        }
        target = block;
        reached(() => target ?? block, controller.signal)
          .catch(reportError)
          .finally(() => {
            target = undefined;
            if (controller.signal.aborted) return;
            schedule([...held]);
            held.clear();
          });
      }

      function watch() {
        clearTimeout(stall);
        stall = setTimeout(() => controller.abort(), 70_000);
      }

      function end(status: number) {
        clearTimeout(stall);
        if (request !== controller) return;
        request = undefined;
        controller.abort();
        if (status === 401) rejected = auth;
        const failed = !live;
        live = false;
        if (status === 401) return;
        if (failed && authenticated()) catchUp();
        retry = setTimeout(
          () => {
            retry = undefined;
            update();
          },
          Math.min(1000 * 2 ** attempts++, 30_000) * (0.5 + Math.random() / 2),
        );
      }
    }

    function disconnect() {
      live = false;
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

function invalidate(predicate: (query: Query) => boolean) {
  const fetching = queryClient.getQueryCache().findAll({ predicate, fetchStatus: "fetching" });
  queryClient.invalidateQueries({ predicate, refetchType: "active" }, { cancelRefetch: false }).catch(reportError);
  for (const { promise, queryKey } of fetching) {
    const settle = () => {
      queryClient.invalidateQueries({ queryKey, exact: true }, { cancelRefetch: false }).catch(reportError);
    };
    promise?.then(settle, settle);
  }
}

async function reached(target: () => bigint, signal: AbortSignal) {
  for (let attempt = 0; attempt < 30 && !signal.aborted; attempt++) {
    if ((await getBlockNumber(exa, { chainId: chain.id, cacheTime: 0 })) >= target()) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

const kinds: readonly EventKind[] = ["activity", "card", "kyc", "pay", "proposal", "ramp"];
const authHash = hashKey(["auth"]);
