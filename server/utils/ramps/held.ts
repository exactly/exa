// cspell:ignore hgetall hdel hset
import { captureEvent, captureException } from "@sentry/core";
import { object, optional, parse, string } from "valibot";
import { formatUnits, parseUnits } from "viem";

import ServiceError from "../ServiceError";

import type createManteca from "./manteca";
import type { Address } from "@exactly/common/validation";
import type { Redis } from "ioredis";

const ttl = 30 * 24 * 60 * 60;
const Entry = object({ amount: optional(string()), asset: string(), userNumberId: string() });

export function heldKey(account: Address) {
  return `manteca:held:${account}`;
}

export async function hold(
  redis: Redis,
  account: Address,
  { amount, asset, id, userNumberId }: { amount?: string; asset: string; id: string; userNumberId: string },
) {
  const key = heldKey(account);
  await redis.multi().hset(key, id, JSON.stringify({ amount, asset, userNumberId })).expire(key, ttl).exec();
}

export async function forget(redis: Redis, account: Address, asset: string) {
  const key = heldKey(account);
  const held = await redis.hgetall(key);
  const ids = Object.entries(held)
    .filter(([, value]) => read(value)?.asset === asset)
    .map(([id]) => id);
  if (ids.length > 0) await redis.hdel(key, ...ids);
}

export async function release(redis: Redis, manteca: ReturnType<typeof createManteca>, account: Address) {
  const key = heldKey(account);
  const groups = new Map<string, { asset: string; userNumberId: string; values: Record<string, string> }>();
  for (const [id, value] of Object.entries(await redis.hgetall(key))) {
    const entry = read(value);
    if (!entry) {
      await redis.hdel(key, id);
      continue;
    }
    const group = groups.get(`${entry.userNumberId}:${entry.asset}`) ?? {
      asset: entry.asset,
      userNumberId: entry.userNumberId,
      values: {},
    };
    group.values[id] = value;
    groups.set(`${entry.userNumberId}:${entry.asset}`, group);
  }
  for (const { asset, userNumberId, values } of groups.values()) {
    const entries: Record<string, string> = {};
    let total: bigint | null = 0n;
    for (const [id, value] of Object.entries(values)) {
      if ((await redis.hdel(key, id)) === 0) continue;
      entries[id] = value;
      const amount = units(read(value)?.amount);
      total = total === null || amount === null ? null : total + amount;
    }
    const ids = Object.keys(entries);
    if (ids.length === 0) continue;
    try {
      await manteca.convertBalanceToUsdc(userNumberId, asset, {
        skipEmpty: true,
        ...(total !== null && { upTo: formatUnits(total, 18) }),
      });
    } catch (error: unknown) {
      if (error instanceof Error && error.message === "invalid order size") {
        captureEvent({ message: "MantecaInvalidOrderSize", level: "error", contexts: { held: { asset, ids } } });
        continue;
      }
      if (
        !(error instanceof Error) ||
        (error.message !== "blocked uif" &&
          error.message !== "user needs extra doc" &&
          !(
            error instanceof ServiceError &&
            error.status < 500 &&
            typeof error.cause === "string" &&
            error.cause.includes("NO_FUNDS")
          ))
      ) {
        captureException(error, {
          level: "error",
          fingerprint: ["manteca-held-release"],
          contexts: { held: { account, asset, ids } },
        });
      }
      await redis
        .multi()
        .hset(key, entries)
        .expire(key, ttl)
        .exec()
        .catch((restoreError: unknown) =>
          captureException(restoreError, {
            level: "error",
            fingerprint: ["manteca-held-restore"],
            contexts: { held: { account, asset, ids } },
          }),
        );
    }
  }
}

function units(amount: string | undefined) {
  if (amount === undefined) return null;
  try {
    return parseUnits(amount, 18);
  } catch {
    return null;
  }
}

function read(value: string) {
  try {
    return parse(Entry, JSON.parse(value));
  } catch {
    return null;
  }
}
