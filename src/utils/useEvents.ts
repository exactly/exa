import { useEffect } from "react";
import { AppState } from "react-native";

import { hashKey, type Query } from "@tanstack/react-query";
import { getBlockNumber } from "@wagmi/core";
import { createParser } from "eventsource-parser";
import { fetch } from "expo/fetch";
import { digits, object, optional, parse, pipe, string, unknown } from "valibot";

import chain from "@exactly/common/generated/chain";

import { base } from "./connectivity";
import queryClient, { APIError, isServer } from "./queryClient";
import reportError from "./reportError";
import exa from "./wagmi/exa";

import type { EventKind } from "@exactly/server/api"; // eslint-disable-line @nx/enforce-module-boundaries

const client = Math.random().toString(36).slice(2);

export default function useEvents() {
  useEffect(() => {
    if (isServer) return;
    let request: AbortController | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    let rejected: number | undefined;
    let live = false;

    const appState = AppState.addEventListener("change", update);
    const unsubscribe = queryClient.getQueryCache().subscribe(({ query: { queryHash } }) => {
      if (queryHash === authHash) update();
    });
    update();
    return () => {
      appState.remove();
      unsubscribe();
      disconnect();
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

    function refresh(events: readonly EventKind[]) {
      invalidate(({ meta }) => !!meta?.events?.some((kind) => events.includes(kind)));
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
          if (data.startsWith("{")) {
            const block = receive(kind, data);
            if (block !== undefined) hold(kind, block, false);
          } else if (/^\d+$/.test(data)) hold(kind, BigInt(data), true);
          else refresh([kind]);
        },
        onComment: () => {
          queryClient
            .refetchQueries({
              predicate: ({ meta, state }) =>
                state.status === "error" &&
                !!meta?.events &&
                !(
                  state.error instanceof APIError &&
                  state.error.code < 500 &&
                  state.error.code !== 408 &&
                  state.error.code !== 429
                ),
              type: "active",
            })
            .catch(reportError);
        },
      });
      let stall: ReturnType<typeof setTimeout> | undefined;
      let target: bigint | undefined;
      const held = new Map<EventKind, boolean>();
      request = controller;
      watch();
      stream(`${base}/events?client=${client}`, controller.signal, (chunk) => {
        watch();
        parser.feed(chunk);
      }).then(end, () => end(0));

      function hold(kind: EventKind, block: bigint, all: boolean) {
        held.set(kind, all || held.get(kind) === true);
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
            const done = new Map(held);
            held.clear();
            invalidate(
              ({ meta }) =>
                meta?.events?.some(
                  (event) =>
                    done.get(event) === true || (done.has(event) && !(meta.receive as Receivers | undefined)?.[event]),
                ) ?? false,
            );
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

function receive(kind: EventKind, data: string) {
  let event: { block?: string; data?: unknown };
  try {
    event = parse(Event, JSON.parse(data));
  } catch (error) {
    reportError(error);
    return;
  }
  const block = event.block === undefined ? undefined : BigInt(event.block);
  if (event.data === undefined) return block;
  const rerun: string[] = [];
  for (const query of queryClient
    .getQueryCache()
    .findAll({ predicate: ({ meta }) => !!meta?.events?.includes(kind) })) {
    const apply = (query.meta?.receive as Receivers | undefined)?.[kind];
    if (!apply) {
      if (query.meta?.rerun) rerun.push(query.queryHash);
      continue;
    }
    const { queryKey } = query;
    const write = () => {
      try {
        const current = queryClient.getQueryData(queryKey);
        const next = apply(event.data, current);
        if (next === undefined) return false;
        if (next !== current) queryClient.setQueryData(queryKey, next);
      } catch (error) {
        reportError(error);
      }
      return true;
    };
    const written = write();
    if (query.state.fetchStatus === "fetching") {
      const settle = () => {
        if (!write()) invalidate(({ queryHash }) => queryHash === query.queryHash);
      };
      query.promise?.then(settle, settle);
    } else if (!written) rerun.push(query.queryHash);
  }
  if (rerun.length > 0) invalidate(({ queryHash }) => rerun.includes(queryHash));
  return block;
}

const Event = object({
  block: optional(pipe(string(), digits())),
  data: optional(unknown()),
});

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

type Receivers = Partial<Record<EventKind, (data: unknown, current: unknown) => unknown>>;

const kinds: readonly EventKind[] = ["activity", "card", "kyc", "pay", "proposal", "ramp"];
const authHash = hashKey(["auth"]);
