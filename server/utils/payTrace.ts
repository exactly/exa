import {
  continueTrace,
  dynamicSamplingContextToSentryBaggageHeader,
  getClient,
  getCurrentScope,
  getDynamicSamplingContextFromClient,
  getIsolationScope,
  SEMANTIC_ATTRIBUTE_SENTRY_OP,
  SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN,
  SEMANTIC_ATTRIBUTE_SENTRY_SAMPLE_RATE,
  SEMANTIC_ATTRIBUTE_SENTRY_SOURCE,
  SentrySpan,
  setCapturedScopesOnSpan,
  type Span,
  type SpanAttributes,
  type SpanStatus,
} from "@sentry/core";
import { is, pipe, string, uuid } from "valibot";

export function payTrace(code: string | undefined) {
  if (!is(pipe(string(), uuid()), code)) return;
  const traceId = code.replaceAll("-", "").toLowerCase();
  const spanId = traceId.slice(16);
  const client = getClient();
  return {
    traceId,
    spanId,
    sentryTrace: `${traceId}-${spanId}-1`,
    baggage: dynamicSamplingContextToSentryBaggageHeader({
      ...(client && getDynamicSamplingContextFromClient(traceId, client)),
      trace_id: traceId,
      transaction: "pay",
      sampled: "true",
      sample_rate: "1",
      sample_rand: String(Number.parseInt(spanId.slice(3), 16) / 2 ** 52),
    }),
  };
}

export function inPayTrace<T>(code: string | undefined, callback: () => T) {
  const trace = payTrace(code);
  return trace ? continueTrace({ sentryTrace: trace.sentryTrace, baggage: trace.baggage }, callback) : callback();
}

export function linked(span: Span | undefined, type: string) {
  return span ? [{ context: span.spanContext(), attributes: { "sentry.link.type": type } }] : [];
}

export function sendPayRoot(code: string | undefined, start: number, status: SpanStatus, attributes: SpanAttributes) {
  const trace = payTrace(code);
  if (!trace) return;
  const root = new SentrySpan({
    traceId: trace.traceId,
    spanId: trace.spanId,
    sampled: true,
    name: "pay",
    startTimestamp: start / 1000,
    attributes: {
      [SEMANTIC_ATTRIBUTE_SENTRY_OP]: "pay",
      [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: "manual",
      [SEMANTIC_ATTRIBUTE_SENTRY_SOURCE]: "custom",
      [SEMANTIC_ATTRIBUTE_SENTRY_SAMPLE_RATE]: 1,
      ...attributes,
    },
  });
  setCapturedScopesOnSpan(root, getCurrentScope(), getIsolationScope());
  root.setStatus(status);
  root.end();
}
