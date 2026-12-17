import { zeroAddress, type Hash } from "viem";
import { afterEach, vi } from "vitest";

import type * as traceClient from "../../utils/traceClient";

let tracing = false;
const traced = new Set<Hash>();

vi.mock("../../utils/traceClient", async (importOriginal) => {
  const original = await importOriginal<typeof traceClient>();
  return {
    ...original,
    trace: (...parameters: Parameters<typeof original.trace>) => {
      const actions = original.trace(...parameters);
      return { ...actions, traceTransaction: suppress(actions.traceTransaction) };
    },
    default: {
      ...original.default,
      traceTransaction: suppress((hash) => original.default.traceTransaction(hash)),
    },
  };
});

export const failedTraces: traceClient.CallFrame[] = [];

export function enableTracing(...hashes: Hash[]) {
  if (hashes.length === 0) tracing = true;
  for (const hash of hashes) traced.add(hash);
}

afterEach(() => {
  tracing = false;
  failedTraces.length = 0;
});

function suppress(traceTransaction: (hash: Hash) => Promise<traceClient.CallFrame>) {
  return (hash: Hash) =>
    tracing || traced.has(hash)
      ? traceTransaction(hash).then((frame) => {
          if (frame.error) failedTraces.push(frame);
          return frame;
        })
      : Promise.resolve(emptyTrace);
}

const emptyTrace = {
  from: zeroAddress,
  gas: "0x0",
  gasUsed: "0x0",
  input: "0x",
  output: "0x",
  to: zeroAddress,
  type: "CALL",
} satisfies traceClient.CallFrame;
