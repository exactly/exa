export function isTraceId(id: unknown): id is string {
  return typeof id === "string" && /^[\da-f]{32}$/.test(id) && !/^0+$/.test(id);
}

export function rootSpanId(traceId: string) {
  return traceId.slice(16);
}

export function sampleRand(traceId: string) {
  return Number.parseInt(traceId.slice(19), 16) / 2 ** 52;
}
