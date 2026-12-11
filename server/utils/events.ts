import { captureException } from "@sentry/node";
import { picklist, safeParse } from "valibot";

import { Address } from "@exactly/common/validation";

import type { Redis } from "ioredis";

const kinds = ["activity", "card", "kyc", "pay", "proposal", "ramp"] as const;
const Kind = picklist(kinds);
export type Kind = (typeof kinds)[number];

type Listener = (kind: "ready" | Kind, block?: string) => unknown;

const listeners = new Map<Address, Map<Listener, () => void>>();
let closed = false;

export function emit(redis: Redis, account: Address, kind: Kind, block?: bigint | number) {
  redis
    .publish(kind, block === undefined ? account : `${account}:${block}`)
    .catch((error: unknown) => captureException(error, { level: "error" }));
}

export function listen(redis: Redis) {
  const subscriber = redis.duplicate();
  let connected = false;
  subscriber.on("message", (channel: string, message: string) => {
    const [address, block] = message.split(":");
    const kind = safeParse(Kind, channel);
    const account = safeParse(Address, address);
    if (kind.success && account.success) {
      deliver(listeners.get(account.output), kind.output, block && /^\d+$/.test(block) ? block : undefined);
    }
  });
  subscriber.on("ready", () => {
    if (connected) subscriber.subscribe(...kinds).then(resume, resume);
    connected = true;
  });
  return { ready: subscriber.subscribe(...kinds), close: () => subscriber.quit() };
}

export function subscribe(account: Address, listener: Listener, end: () => void) {
  if (closed) return;
  const current = listeners.get(account) ?? new Map<Listener, () => void>();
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

function deliver(current: Map<Listener, () => void> | undefined, kind: "ready" | Kind, block?: string) {
  for (const listener of current?.keys() ?? []) {
    if (block === undefined) listener(kind);
    else listener(kind, block);
  }
}
