import { captureException } from "@sentry/node";
import { picklist, safeParse } from "valibot";

import { Address } from "@exactly/common/validation";

import type { Redis } from "ioredis";

const kinds = ["activity", "kyc", "pay", "ramp"] as const;
const Kind = picklist(kinds);
export type Kind = (typeof kinds)[number];

const listeners = new Map<Address, Map<(kind: "ready" | Kind) => unknown, () => void>>();
let closed = false;

export function emit(redis: Redis, account: Address, kind: Kind) {
  redis.publish(kind, account).catch((error: unknown) => captureException(error, { level: "error" }));
}

export function listen(redis: Redis) {
  const subscriber = redis.duplicate();
  let connected = false;
  subscriber.on("message", (channel: string, message: string) => {
    const kind = safeParse(Kind, channel);
    const account = safeParse(Address, message);
    if (kind.success && account.success) deliver(listeners.get(account.output), kind.output);
  });
  subscriber.on("ready", () => {
    if (connected) subscriber.subscribe(...kinds).then(resume, resume);
    connected = true;
  });
  return { ready: subscriber.subscribe(...kinds), close: () => subscriber.quit() };
}

export function subscribe(account: Address, listener: (kind: "ready" | Kind) => unknown, end: () => void) {
  if (closed) return;
  const current = listeners.get(account) ?? new Map<(kind: "ready" | Kind) => unknown, () => void>();
  listeners.set(account, current.set(listener, end));
  return () => {
    current.delete(listener);
    if (current.size === 0 && listeners.get(account) === current) listeners.delete(account);
  };
}

export function drain() {
  closed = true;
  for (const current of listeners.values()) for (const end of current.values()) end();
}

function resume() {
  for (const current of listeners.values()) deliver(current, "ready");
}

function deliver(current: Map<(kind: "ready" | Kind) => unknown, () => void> | undefined, kind: "ready" | Kind) {
  for (const listener of current?.keys() ?? []) listener(kind);
}
