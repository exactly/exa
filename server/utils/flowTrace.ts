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

import { isTraceId, rootSpanId, sampleRand } from "@exactly/common/flowTrace";

export function flowTrace(traceId: string | undefined, transaction?: string) {
  if (!isTraceId(traceId)) return;
  const spanId = rootSpanId(traceId);
  const client = getClient();
  return {
    traceId,
    spanId,
    sentryTrace: `${traceId}-${spanId}-1`,
    baggage: dynamicSamplingContextToSentryBaggageHeader({
      ...(client && getDynamicSamplingContextFromClient(traceId, client)),
      trace_id: traceId,
      transaction,
      sampled: "true",
      sample_rate: "1",
      sample_rand: String(sampleRand(traceId)),
    }),
  };
}

export function inFlowTrace<T>(traceId: string | undefined, transaction: string | undefined, callback: () => T) {
  const trace = flowTrace(traceId, transaction);
  return trace ? continueTrace({ sentryTrace: trace.sentryTrace, baggage: trace.baggage }, callback) : callback();
}

export function sendFlowRoot(
  traceId: string | undefined,
  transaction: string,
  start: number,
  status: SpanStatus,
  attributes: SpanAttributes,
  end?: number,
) {
  const trace = flowTrace(traceId, transaction);
  if (!trace) return;
  const root = new SentrySpan({
    traceId: trace.traceId,
    spanId: trace.spanId,
    sampled: true,
    name: transaction,
    startTimestamp: start / 1000,
    attributes: {
      [SEMANTIC_ATTRIBUTE_SENTRY_OP]: transaction,
      [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: "manual",
      [SEMANTIC_ATTRIBUTE_SENTRY_SOURCE]: "custom",
      [SEMANTIC_ATTRIBUTE_SENTRY_SAMPLE_RATE]: 1,
      ...attributes,
    },
  });
  setCapturedScopesOnSpan(root, getCurrentScope(), getIsolationScope());
  root.setStatus(status);
  root.end(end === undefined ? undefined : end / 1000);
}

export function linked(span: Span | undefined, type: string) {
  return span ? [{ context: span.spanContext(), attributes: { "sentry.link.type": type } }] : [];
}
