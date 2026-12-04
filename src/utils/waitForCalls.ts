import { getPublicClient } from "@wagmi/core";
import { waitForCallsStatus } from "@wagmi/core/actions";
import { hexToNumber, isHex, size, sliceHex, trim } from "viem";
import { waitForCallsStatus as waitForTransactions } from "viem/actions";

import type { Config } from "@wagmi/core";

export default function waitForCalls(config: Config, id: string) {
  const chainId =
    isHex(id) && size(id) >= 96 && id.endsWith(TX_MAGIC_ID.slice(2))
      ? hexToNumber(trim(sliceHex(id, -64, -32)))
      : undefined;
  const client = chainId === undefined ? undefined : getPublicClient(config, { chainId });
  if (chainId !== undefined && !client) return Promise.reject(new Error(`unsupported chain ${chainId}`));
  function wait(timeout?: number) {
    return client ? waitForTransactions(client, { id, timeout }) : waitForCallsStatus(config, { id, timeout });
  }
  return wait().catch(() => wait(10_000));
}

export const TX_MAGIC_ID = "0x5792579257925792579257925792579257925792579257925792579257925792";
export const UO_MAGIC_ID = "0x4337433743374337433743374337433743374337433743374337433743374337";
