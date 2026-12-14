import { is, pipe, string, uuid } from "valibot";

import { flowTrace, inFlowTrace, sendFlowRoot } from "./flowTrace";

import type { SpanAttributes, SpanStatus } from "@sentry/core";

function traceId(code: string | undefined) {
  return is(pipe(string(), uuid()), code) ? code.replaceAll("-", "").toLowerCase() : undefined;
}

export function payTrace(code: string | undefined) {
  return flowTrace(traceId(code), "pay");
}

export function inPayTrace<T>(code: string | undefined, callback: () => T) {
  return inFlowTrace(traceId(code), "pay", callback);
}

export function sendPayRoot(code: string | undefined, start: number, status: SpanStatus, attributes: SpanAttributes) {
  sendFlowRoot(traceId(code), "pay", start, status, attributes);
}
