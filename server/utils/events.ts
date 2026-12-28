import { captureException } from "@sentry/node";
import {
  digits,
  intersect,
  object,
  optional,
  picklist,
  pipe,
  safeParse,
  string,
  unknown,
  type InferOutput,
} from "valibot";

import { Address, Hash } from "@exactly/common/validation";

import { Payment } from "../workers/ramp/job";

import type { Redis } from "ioredis";

const kinds = ["activity", "card", "kyc", "pay", "proposal", "ramp"] as const;
const Kind = picklist(kinds);
export type Kind = (typeof kinds)[number];

export const EventData = { pay: intersect([object({ userOpHash: Hash }), Payment]) };
export type Data = { [K in keyof typeof EventData]: InferOutput<(typeof EventData)[K]> };
type Detail<K extends Kind> = (K extends keyof Data ? { data?: Data[K] } : object) & { block?: bigint | number };

type Listener = (kind: "ready" | Kind, event?: { block?: string; data?: unknown }) => unknown;

const listeners = new Map<Address, Map<Listener, () => void>>();
let closed = false;

export function emit<K extends Kind>(redis: Redis, account: Address, kind: K, detail?: Detail<K>) {
  const block = detail?.block === undefined ? undefined : String(detail.block);
  const data = detail && "data" in detail ? detail.data : undefined;
  redis
    .publish(prefix(redis) + kind, JSON.stringify({ account, block, data }))
    .catch((error: unknown) => captureException(error, { level: "error" }));
}

export function listen(redis: Redis) {
  const subscriber = redis.duplicate();
  const scope = prefix(subscriber);
  const channels = kinds.map((kind) => scope + kind);
  let connected = false;
  subscriber.on("message", (channel: string, message: string) => {
    const kind = safeParse(Kind, channel.slice(scope.length));
    if (!kind.success) return;
    const event = decode(message);
    if (event) deliver(listeners.get(event.account), kind.output, event.detail);
  });
  subscriber.on("ready", () => {
    if (connected) subscriber.subscribe(...channels).then(resume, resume);
    connected = true;
  });
  return { ready: subscriber.subscribe(...channels), close: () => subscriber.quit() };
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

const prefix = (redis: Redis) => (redis.options.db ? `${redis.options.db}:` : "");

function resume() {
  for (const current of listeners.values()) deliver(current, "ready");
}

function deliver(
  current: Map<Listener, () => void> | undefined,
  kind: "ready" | Kind,
  detail?: { block?: string; data?: unknown },
) {
  for (const listener of current?.keys() ?? []) {
    if (detail === undefined) listener(kind);
    else listener(kind, detail);
  }
}

function decode(message: string) {
  let json: unknown;
  try {
    json = JSON.parse(message);
  } catch {
    return;
  }
  const event = safeParse(Message, json);
  if (!event.success) return;
  const { account, block, data } = event.output;
  return {
    account,
    detail: { ...(block !== undefined && { block }), ...(data !== undefined && { data }) },
  };
}

const Message = object({ account: Address, block: optional(pipe(string(), digits())), data: optional(unknown()) });
