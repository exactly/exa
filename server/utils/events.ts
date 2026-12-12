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

import { Payment } from "../workers/pay/job";

import type getKYC from "./kyc";
import type { CardLimit, ProductId } from "./panda";
import type createBridge from "./ramps/bridge";
import type createManteca from "./ramps/manteca";
import type { Redis } from "ioredis";

const kinds = ["activity", "card", "kyc", "pay", "proposal", "ramp"] as const;
const Kind = picklist(kinds);
export type Kind = (typeof kinds)[number];

export const EventData = { pay: intersect([object({ userOpHash: Hash }), Payment]) };
export type Data = { [K in keyof typeof EventData]: InferOutput<(typeof EventData)[K]> } & {
  card:
    | {
        cardId: string;
        expirationMonth: string;
        expirationYear: string;
        limit: InferOutput<typeof CardLimit>;
        mode: number;
        productId: InferOutput<typeof ProductId>;
        status: "ACTIVE" | "DELETED" | "FROZEN";
      }
    | { cardId: string; mode: number };
  kyc: Partial<Record<"basic" | "business", Pick<KYC, "code">> & Record<"panda", KYC>> & { country?: string };
  ramp: {
    bridge?: Awaited<ReturnType<ReturnType<typeof createBridge>["getProvider"]>>;
    manteca?: Awaited<ReturnType<ReturnType<typeof createManteca>["getState"]>>;
  };
};
type KYC = Awaited<ReturnType<typeof getKYC>>["body"];
type Detail<K extends Kind> = (K extends keyof Data ? { data?: Data[K] } : object) & { block?: bigint | number };

type Listener = (kind: "ready" | Kind, event?: { block?: string; data?: unknown }) => unknown;

const listeners = new Map<Address, Map<Listener, () => void>>();
let closed = false;

export function emit<K extends Kind>(redis: Redis, account: Address, kind: K, detail?: Detail<K>) {
  const block = detail?.block === undefined ? undefined : String(detail.block);
  const data = detail && "data" in detail ? detail.data : undefined;
  redis
    .publish(kind, JSON.stringify({ account, block, data }))
    .catch((error: unknown) => captureException(error, { level: "error" }));
}

export async function emitLatest<K extends keyof Data>(
  redis: Redis,
  account: Address,
  kind: K,
  source: string,
  read: () => Promise<Data[K] | undefined>,
) {
  const key = `events:${account}:${kind}:${source}`;
  const results = await redis.multi().incr(key).expire(key, 86_400).exec();
  const version = results?.[0]?.[1];
  const data = await read();
  if (data === undefined) return;
  const message = `${key}:${String(version)}`;
  const published = await redis
    .multi()
    .set(message, JSON.stringify({ account, data }), "PX", 60_000)
    .eval(latest, 2, key, message, String(version), kind)
    .exec();
  const error = published?.find(([failure]) => failure)?.[0];
  if (error) throw error;
}

const latest = `local message = redis.call("get", KEYS[2])
redis.call("del", KEYS[2])
if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("publish", ARGV[2], message) end
return 0`;

export function listen(redis: Redis) {
  const subscriber = redis.duplicate();
  let connected = false;
  subscriber.on("message", (channel: string, message: string) => {
    const kind = safeParse(Kind, channel);
    if (!kind.success) return;
    const event = decode(message);
    if (event) deliver(listeners.get(event.account), kind.output, event.detail);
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
