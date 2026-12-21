import { getPublicClient } from "@wagmi/core";
import { waitForCallsStatus } from "@wagmi/core/actions";
import { hexToNumber, isHex, size, sliceHex, trim } from "viem";
import { waitForCallsStatus as waitForTransactions } from "viem/actions";

import type { Config } from "@wagmi/core";

export default async function waitForCalls(config: Config, id: string) {
  const client = publicClient(config, id);
  function wait(timeout?: number) {
    return client ? waitForTransactions(client, { id, timeout }) : waitForCallsStatus(config, { id, timeout });
  }
  return wait().catch(() => wait(10_000));
}

export function publicClient(config: Config, id: string) {
  const bundle = parseBundle(id);
  if (bundle?.magic !== TX_MAGIC_ID) return;
  const client = getPublicClient(config, { chainId: bundle.chainId });
  if (!client) throw new Error(`unsupported chain ${bundle.chainId}`);
  return client;
}

export function parseBundle(id: string) {
  if (!isHex(id) || size(id) < 96) return;
  const magic = sliceHex(id, -32);
  if (magic !== TX_MAGIC_ID && magic !== UO_MAGIC_ID) return;
  return { chainId: hexToNumber(trim(sliceHex(id, -64, -32))), magic };
}

export const TX_MAGIC_ID = "0x5792579257925792579257925792579257925792579257925792579257925792";
export const UO_MAGIC_ID = "0x4337433743374337433743374337433743374337433743374337433743374337";
