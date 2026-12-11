import { useCallback } from "react";

import { useFocusEffect } from "expo-router";

import { TimeoutError } from "viem";

import queryClient from "./queryClient";
import reportError from "./reportError";

import type { Query } from "@tanstack/react-query";

const background = { predicate: (query: Query) => query.meta?.background === true };
const waiting = new Set<() => void>();
const bests = new Map<string, number>();
let cancelled: Query[] = [];
let holds = 0;
let since = 0;
let width = 4;
let running = 0;

export function enterPriority() {
  if (holds++ === 0) {
    since = Date.now();
    setTimeout(next, 15_000);
    cancelled = queryClient.getQueryCache().findAll({ ...background, fetchStatus: "fetching" });
    queryClient.cancelQueries(background).catch(reportError);
  }
  let left = false;
  return () => {
    if (left) return;
    left = true;
    if (--holds > 0) return;
    next();
    for (const { queryKey } of cancelled) {
      queryClient.invalidateQueries({ queryKey, exact: true, refetchType: "active" }).catch(reportError);
    }
    cancelled = [];
  };
}

export async function withPriority<T>(flow: () => Promise<T>) {
  const leave = enterPriority();
  try {
    return await flow();
  } finally {
    leave();
  }
}

export function usePriority(active = true) {
  useFocusEffect(useCallback(() => (active ? enterPriority() : undefined), [active]));
}

export function afterPriority(signal?: AbortSignal) {
  return wait(signal, () => !paused());
}

export async function laneFetch(input: RequestInfo | URL, init?: RequestInit) {
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  const { host } = new URL(input instanceof Request ? input.url : input);
  const admission = { full: false };
  await wait(signal, () => {
    if (paused() || running >= width) return false;
    admission.full = ++running === width;
    return true;
  });
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  const timeout = setTimeout(() => controller.abort(new TimeoutError({ body: {}, url: `https://${host}` })), 15_000);
  const start = Date.now();
  try {
    const response = await fetch(input, { ...init, signal: controller.signal });
    const body = await response.text();
    const elapsed = Date.now() - start;
    const best = bests.get(host);
    if (response.status === 429 || response.status === 503) width = Math.max(1, Math.floor(width / 2));
    else if (response.ok && best !== undefined) {
      if (elapsed > 2 * best) width = Math.max(1, Math.floor(width / 2));
      else if (admission.full) width = Math.min(32, width + 1);
    }
    if (response.ok) bests.set(host, Math.min(best ?? Infinity, elapsed));
    return new Response([204, 205, 304].includes(response.status) ? null : body, {
      headers: response.headers,
      status: response.status,
      statusText: response.statusText,
    });
  } catch (error) {
    if (!controller.signal.aborted || signal?.aborted) throw error;
    width = Math.max(1, Math.floor(width / 2));
    throw controller.signal.reason;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
    running--;
    if (running === 0 && waiting.size === 0) {
      bests.clear();
      width = 4;
    }
    next();
  }
}

export function inPriority() {
  return paused();
}

function paused() {
  return holds > 0 && Date.now() - since < 15_000;
}

function wait(signal: AbortSignal | undefined, ready: () => boolean) {
  if (signal?.aborted) return Promise.reject(signal.reason as Error);
  if (ready()) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const start = () => {
      if (!ready()) return;
      waiting.delete(start);
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    const abort = () => {
      waiting.delete(start);
      reject(signal?.reason as Error);
    };
    waiting.add(start);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function next() {
  for (const start of waiting) start();
}
