import {
  continueTrace,
  dynamicSamplingContextToSentryBaggageHeader,
  getClient,
  getDynamicSamplingContextFromClient,
  SEMANTIC_ATTRIBUTE_SENTRY_OP,
  SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN,
  SEMANTIC_ATTRIBUTE_SENTRY_SAMPLE_RATE,
  SEMANTIC_ATTRIBUTE_SENTRY_SOURCE,
  SentrySpan,
  SPAN_STATUS_OK,
  spanToJSON,
  type Span,
  type SpanAttributes,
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

export function sendPayRoot(code: string, request: Span | undefined, attributes: SpanAttributes) {
  const trace = payTrace(code);
  if (!trace) return;
  const root = new SentrySpan({
    traceId: trace.traceId,
    spanId: trace.spanId,
    sampled: true,
    name: "pay",
    startTimestamp: request && spanToJSON(request).start_timestamp,
    attributes: {
      [SEMANTIC_ATTRIBUTE_SENTRY_OP]: "pay",
      [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: "manual",
      [SEMANTIC_ATTRIBUTE_SENTRY_SOURCE]: "custom",
      [SEMANTIC_ATTRIBUTE_SENTRY_SAMPLE_RATE]: 1,
      ...attributes,
    },
    links: linked(request, "request"),
  });
  request?.addLink({ context: root.spanContext(), attributes: { "sentry.link.type": "pay" } });
  root.setStatus({ code: SPAN_STATUS_OK });
  root.end();
}
