import { captureException } from "@sentry/node";
import { safeParse } from "valibot";

import { Address } from "@exactly/common/validation";

import type { Redis } from "ioredis";

const channel = "pay";
const listeners = new Map<Address, Map<() => unknown, () => void>>();
let closed = false;

export function emit(redis: Redis, account: Address) {
  redis.publish(channel, account).catch((error: unknown) => captureException(error, { level: "error" }));
}

export function listen(redis: Redis) {
  const subscriber = redis.duplicate();
  let connected = false;
  subscriber.on("message", (_, message: string) => {
    const account = safeParse(Address, message);
    if (account.success) deliver(listeners.get(account.output));
  });
  subscriber.on("ready", () => {
    if (connected) subscriber.subscribe(channel).then(resume, resume);
    connected = true;
  });
  return { ready: subscriber.subscribe(channel), close: () => subscriber.quit() };
}

export function subscribe(account: Address, listener: () => unknown, end: () => void) {
  if (closed) return;
  const current = listeners.get(account) ?? new Map<() => unknown, () => void>();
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
  for (const current of listeners.values()) deliver(current);
}

function deliver(current?: Map<() => unknown, () => void>) {
  for (const listener of current?.keys() ?? []) listener();
}
