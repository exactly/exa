import { captureException } from "@sentry/node";
import { picklist, safeParse } from "valibot";

import { Address } from "@exactly/common/validation";

import type { Redis } from "ioredis";

const Kind = picklist(["activity", "card", "kyc", "proposals", "ramp"]);
export type Kind = (typeof Kind.options)[number];

const channel = "events";
const listeners = new Map<Address, Map<(kind: Kind) => unknown, () => void>>();
const closers = new Set<() => void>();
let closed = false;
let subscribed = true;
let publish = deliver;

export function emit(account: Address, kind: Kind) {
  publish(`${kind}:${account}`);
}

export function publisher(redis: Redis) {
  publish = (message) => {
    redis.publish(channel, message).catch((error: unknown) => captureException(error, { level: "error" }));
  };
  return redis;
}

export function listen(redis: Redis) {
  const subscriber = redis.duplicate({ autoResubscribe: false });
  let failures = 0;
  let retry: NodeJS.Timeout | undefined;
  const resubscribe = () =>
    subscriber.subscribe(channel).then(() => {
      clearTimeout(retry);
      subscribed = true;
      failures = 0;
    });
  let connected = false;
  subscribed = false;
  subscriber.on("message", (_, message: string) => deliver(message));
  subscriber.on("close", () => {
    subscribed = false;
    endAll();
  });
  subscriber.on("ready", () => {
    if (connected) {
      resubscribe().catch((error: unknown) => {
        captureException(error, { level: "error" });
        retry = setTimeout(
          () => {
            if (subscriber.status === "ready") subscriber.disconnect(true);
          },
          Math.min(1000 * 2 ** failures++, 30_000),
        );
      });
    }
    connected = true;
  });
  return {
    ready: resubscribe(),
    close: () => {
      clearTimeout(retry);
      return subscriber.quit();
    },
  };
}

export function subscribe(account: Address, listener: (kind: Kind) => unknown, end: () => void) {
  if (closed || !subscribed || closers.size >= maxStreams) return;
  const current = listeners.get(account) ?? new Map<(kind: Kind) => unknown, () => void>();
  for (const [oldest, stop] of current) {
    if (current.size < maxAccountStreams) break;
    current.delete(oldest);
    closers.delete(stop);
    stop();
  }
  listeners.set(account, current.set(listener, end));
  closers.add(end);
  return () => {
    current.delete(listener);
    if (current.size === 0 && listeners.get(account) === current) listeners.delete(account);
    closers.delete(end);
  };
}

export function close() {
  closed = true;
  endAll();
}

function endAll() {
  for (const stop of closers) stop();
}

function deliver(message: string) {
  const separator = message.indexOf(":");
  const kind = safeParse(Kind, message.slice(0, separator));
  const account = safeParse(Address, message.slice(separator + 1));
  if (!kind.success || !account.success) return;
  for (const listener of listeners.get(account.output)?.keys() ?? []) listener(kind.output);
}

const maxStreams = 1000;
const maxAccountStreams = 8;
