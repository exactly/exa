import { useEffect } from "react";
import { AppState } from "react-native";

import { hashKey } from "@tanstack/react-query";

import { base } from "./connectivity";
import queryClient, { isServer } from "./queryClient";
import reportError from "./reportError";
import { authenticated, expire, stale } from "./server";

import type { Kind } from "@exactly/server/api/events";

const onchain = [
  ["balance"],
  ["deployed"],
  ["getBytecode"],
  ["network"],
  ["readContract"],
  ["readContracts"],
  ["simulateBlocks"],
  ["lifi", "balances"],
];
const targets: Record<Kind, readonly (readonly string[])[]> = {
  activity: [["activity"], ...onchain],
  card: [["activity"], ["card", "details"], ["kyc", "cardLimit"], ...onchain],
  kyc: [
    ["card", "details"],
    ["kyc", "cardLimit"],
    ["kyc", "panda-business"],
    ["kyc", "status"],
    ["ramp", "providers"],
  ],
  proposals: [["activity"], ["proposal"], ["proposals"], ...onchain],
  ramp: [["activity"], ["ramp", "external-accounts"], ["ramp", "providers"], ["ramp", "quote"]],
};
const everything = [...new Set(Object.values(targets).flat())];
const unauthenticated = [["proposal"], ["proposals"], ...onchain];
const authHash = hashKey(["auth"]);

export default function useEvents() {
  useEffect(() => {
    if (isServer) return;
    let request: undefined | XMLHttpRequest;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    let rejected: unknown;
    let state = AppState.currentState;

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
      const resumed = state === "background" && AppState.currentState !== "background";
      state = AppState.currentState;
      if (state !== "background" && authenticated() && queryClient.getQueryData(["auth"]) !== rejected) {
        if (!request && retry === undefined) connect();
      } else {
        disconnect();
        if (resumed) invalidate(unauthenticated);
      }
    }

    function connect() {
      const current = new XMLHttpRequest();
      const auth = queryClient.getQueryData<number>(["auth"]);
      let offset = 0;
      let buffer = "";
      let ready = false;
      let stall: ReturnType<typeof setTimeout> | undefined;
      request = current;
      watch();
      // eslint-disable-next-line @eslint-react/web-api/no-leaked-event-listener -- dropped with its request
      current.addEventListener("progress", () => {
        watch();
        buffer += current.responseText.slice(offset);
        offset = current.responseText.length;
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop() ?? "";
        for (const block of blocks) {
          const event = /^event: (.+)$/m.exec(block)?.[1];
          if (event === "ready") {
            ready = true;
            attempts = 0;
            invalidate(everything);
          } else {
            for (const [kind, prefixes] of Object.entries(targets)) if (kind === event) invalidate(prefixes);
          }
        }
      });
      // eslint-disable-next-line @eslint-react/web-api/no-leaked-event-listener -- dropped with its request
      current.addEventListener("loadend", () => {
        clearTimeout(stall);
        if (request !== current) return;
        request = undefined;
        if (!ready) invalidate(unauthenticated);
        if (current.status === 401) {
          rejected = auth;
          if (stale(auth)) expire(auth, current.responseText);
          update();
          return;
        }
        retry = setTimeout(
          () => {
            retry = undefined;
            update();
            if (!request) invalidate(unauthenticated);
          },
          Math.min(1000 * 2 ** attempts++, 30_000),
        );
      });
      current.open("GET", `${base}/events`);
      current.withCredentials = true;
      current.send();

      function watch() {
        clearTimeout(stall);
        stall = setTimeout(() => current.abort(), 70_000);
      }
    }

    function disconnect() {
      clearTimeout(retry);
      retry = undefined;
      const current = request;
      request = undefined;
      current?.abort();
    }
  }, []);
}

function invalidate(prefixes: readonly (readonly string[])[]) {
  queryClient
    .invalidateQueries({
      predicate: ({ queryKey, state }) =>
        !(queryKey[0] === "deployed" && state.data === true) &&
        prefixes.some((prefix) => prefix.every((part, index) => queryKey[index] === part)),
    })
    .catch(reportError);
}
