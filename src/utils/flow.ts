import {
  continueTrace,
  dynamicSamplingContextToSentryBaggageHeader,
  generateTraceId,
  getClient,
  getCurrentScope,
  getDynamicSamplingContextFromClient,
  getIsolationScope,
  getSpanDescendants,
  SEMANTIC_ATTRIBUTE_SENTRY_OP,
  SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN,
  SEMANTIC_ATTRIBUTE_SENTRY_SAMPLE_RATE,
  SEMANTIC_ATTRIBUTE_SENTRY_SOURCE,
  SentrySpan,
  setCapturedScopesOnSpan,
  SPAN_STATUS_ERROR,
  SPAN_STATUS_OK,
  spanToJSON,
  type Span,
  type SpanAttributes,
  type SpanLink,
  type SpanStatus,
} from "@sentry/core";
import { startInactiveSpan } from "@sentry/react-native";

import { flowKey, isTraceId, rootSpanId, sampleRand } from "@exactly/common/flowTrace";

import { stamp } from "./clock";

import type { Hex } from "viem";

const open: Flow[] = [];

export type Flow = { key: Hex; name: string; root: Span; traceId: string };
export type FlowOutcome = "cancelled" | "done" | "failed";

export function startFlow(name: string, attributes?: SpanAttributes): Flow {
  const traceId = generateTraceId();
  const scope = getCurrentScope().clone();
  scope.setPropagationContext({ traceId, sampleRand: sampleRand(traceId) });
  const root = new SentrySpan({
    traceId,
    spanId: rootSpanId(traceId),
    sampled: true,
    name,
    attributes: {
      [SEMANTIC_ATTRIBUTE_SENTRY_OP]: name,
      [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: "manual",
      [SEMANTIC_ATTRIBUTE_SENTRY_SOURCE]: "custom",
      [SEMANTIC_ATTRIBUTE_SENTRY_SAMPLE_RATE]: 1,
      ...attributes,
    },
  });
  setCapturedScopesOnSpan(root, scope, getIsolationScope());
  const flow = { key: flowKey(traceId), name, root, traceId };
  open.push(flow);
  while (open.length > 8) abandon(open[0]);
  return flow;
}

function abandon(flow: Flow | undefined) {
  const spans = flow ? getSpanDescendants(flow.root).map((span) => spanToJSON(span)) : [];
  const last = Math.max(...spans.map(({ start_timestamp: start, timestamp }) => timestamp ?? start));
  endFlow(flow, "cancelled", { "flow.reason": "abandoned" }, last);
}

export function endFlow(flow: Flow | undefined, outcome: FlowOutcome, attributes?: SpanAttributes, endTime?: number) {
  const index = flow ? open.indexOf(flow) : -1;
  if (!flow || index === -1) return;
  open.splice(index, 1);
  for (const span of getSpanDescendants(flow.root)) {
    if (span === flow.root || spanToJSON(span).timestamp !== undefined) continue;
    span.setStatus({ code: SPAN_STATUS_ERROR, message: "cancelled" });
    span.end(endTime);
  }
  flow.root.setAttributes({ "flow.status": outcome, ...attributes });
  flow.root.setStatus(status(outcome));
  flow.root.end(endTime);
}

export function findFlow(traceId: unknown) {
  return open.find((flow) => flow.traceId === traceId);
}

export function openRoot(flow: Flow | undefined) {
  return flow && open.includes(flow) ? flow.root : undefined;
}

export function flowStep<T>(flow: Flow | undefined, op: string, run: () => T, attributes?: SpanAttributes): T {
  const parentSpan = openRoot(flow);
  if (!parentSpan) return run();
  const span = startInactiveSpan({ name: op, op, parentSpan, attributes });
  function fail(error: unknown): never {
    span.setStatus({ code: SPAN_STATUS_ERROR, message: "internal_error" });
    span.end();
    throw error;
  }
  let result: T;
  try {
    result = run();
  } catch (error) {
    fail(error);
  }
  if (!(result instanceof Promise)) {
    span.end();
    return result;
  }
  return result.then((value: unknown) => {
    span.end();
    return value;
  }, fail) as T;
}

export function flowLate(
  traceId: string,
  op: string,
  startedAt: number,
  outcome: FlowOutcome,
  attributes?: SpanAttributes,
  links?: SpanLink[],
) {
  if (!isTraceId(traceId)) return;
  const client = getClient();
  continueTrace(
    {
      sentryTrace: `${traceId}-${rootSpanId(traceId)}-1`,
      baggage: dynamicSamplingContextToSentryBaggageHeader({
        ...(client && getDynamicSamplingContextFromClient(traceId, client)),
        trace_id: traceId,
        sampled: "true",
        sample_rate: "1",
        sample_rand: String(sampleRand(traceId)),
      }),
    },
    () => {
      const span = startInactiveSpan({
        name: op,
        op,
        startTime: startedAt - stamp().gap,
        forceTransaction: true,
        attributes,
        links,
      });
      span.setStatus(status(outcome));
      span.end();
    },
  );
}

function status(outcome: FlowOutcome): SpanStatus {
  return outcome === "done"
    ? { code: SPAN_STATUS_OK }
    : { code: SPAN_STATUS_ERROR, message: outcome === "cancelled" ? "cancelled" : "internal_error" };
}
