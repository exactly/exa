import { useEffect } from "react";
import { AppState } from "react-native";

import { hashKey } from "@tanstack/react-query";

import { base } from "./connectivity";
import queryClient, { isServer } from "./queryClient";
import reportError from "./reportError";

export default function useEvents() {
  useEffect(() => {
    if (isServer) return;
    let request: undefined | XMLHttpRequest;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    let rejected: number | undefined;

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

    function drop() {
      if (!live) return;
      live = false;
      invalidate(everything, authenticated());
    }

    function connect() {
      const current = new XMLHttpRequest();
      const auth = queryClient.getQueryData<number>(["auth"]);
      let offset = 0;
      let buffer = "";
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
            live = true;
            attempts = 0;
            invalidate(everything);
          } else if (event && targets[event]) {
            invalidate(targets[event]);
          }
        }
      });
      // eslint-disable-next-line @eslint-react/web-api/no-leaked-event-listener -- dropped with its request
      current.addEventListener("loadend", () => {
        clearTimeout(stall);
        if (request !== current) return;
        request = undefined;
        if (current.status === 401) rejected = auth;
        drop();
        if (current.status === 401) return;
        retry = setTimeout(
          () => {
            retry = undefined;
            update();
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
      drop();
      clearTimeout(retry);
      retry = undefined;
      const current = request;
      request = undefined;
      current?.abort();
    }
  }, []);
}

export function streaming() {
  return live;
}

function invalidate(prefixes: readonly (readonly string[])[], refetch = true) {
  queryClient
    .invalidateQueries({
      predicate: ({ queryKey }) => prefixes.some((prefix) => prefix.every((part, index) => queryKey[index] === part)),
      refetchType: refetch ? "active" : "none",
    })
    .catch(reportError);
}

const targets: Record<string, readonly (readonly string[])[]> = {
  pay: [["activity"], ["ramp", "pay", "payment"]],
};
const everything = [...new Set(Object.values(targets).flat())];
const authHash = hashKey(["auth"]);
let live = false;
