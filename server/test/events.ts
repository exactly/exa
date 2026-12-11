import { parse } from "valibot";
import { afterAll, beforeAll, onTestFinished, vi } from "vitest";

import { Address } from "@exactly/common/validation";

import { emit, subscribe, listen as watch, type Kind } from "../utils/events";
import redis from "../utils/redis";

const events = watch(redis);
beforeAll(() => events.ready);
afterAll(() => events.close());

const barrier = parse(Address, "0x00000000000000000000000000000000000ba221");

export default async function listen(account: string) {
  await events.ready;
  await flush();
  const listener = vi.fn<(kind: Kind, block?: string) => void>();
  const unsubscribe = subscribe(
    parse(Address, account),
    (kind, block) => {
      if (kind === "ready") return;
      if (block === undefined) listener(kind);
      else listener(kind, block);
    },
    () => undefined,
  );
  if (unsubscribe) onTestFinished(unsubscribe);
  return listener;
}

export async function flush() {
  const { promise, resolve } = Promise.withResolvers<Kind>();
  const unsubscribe = subscribe(
    barrier,
    (kind) => {
      if (kind !== "ready") resolve(kind);
    },
    () => undefined,
  );
  emit(redis, barrier, "pay");
  await promise;
  unsubscribe?.();
}
