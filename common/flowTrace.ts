import { isHash, numberToHex, stringToHex, type Hex } from "viem";

const prefix = stringToHex("flow", { size: 8 });

export function isTraceId(id: unknown): id is string {
  return typeof id === "string" && /^[\da-f]{32}$/.test(id) && !/^0+$/.test(id);
}

export function flowKey(traceId: string): Hex {
  return `${prefix}${traceId}`;
}

export function decodeFlowKey(nonce: bigint) {
  const key = numberToHex(nonce >> 64n, { size: 24 });
  if (!key.startsWith(prefix)) return;
  const traceId = key.slice(prefix.length);
  return isTraceId(traceId) ? traceId : undefined;
}

export function rootSpanId(traceId: string) {
  return traceId.slice(16);
}

export function sampleRand(traceId: string) {
  return Number.parseInt(traceId.slice(19), 16) / 2 ** 52;
}

export function depositTraceId(hash: unknown) {
  return typeof hash === "string" && isHash(hash) ? hash.slice(2, 34).toLowerCase() : undefined;
}
