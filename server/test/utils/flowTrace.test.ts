import "../mocks/sentry";

import {
  getActiveSpan,
  getClient,
  getDynamicSamplingContextFromSpan,
  SPAN_STATUS_OK,
  spanToJSON,
  startSpan,
  type Span,
} from "@sentry/core";
import { hexToBigInt, stringToHex } from "viem";
import { describe, expect, it } from "vitest";

import { decodeFlowKey, flowKey } from "@exactly/common/flowTrace";

import { flowTrace, inFlowTrace, sendFlowRoot } from "../../utils/flowTrace";

const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";

describe("flow trace", () => {
  it("reads the trace id from a flow nonce key", () => {
    expect(decodeFlowKey((hexToBigInt(flowKey(traceId)) << 64n) + 3n)).toBe(traceId);
  });

  it("leaves other nonce keys out of any flow", () => {
    expect(decodeFlowKey(0n)).toBeUndefined();
    expect(decodeFlowKey(hexToBigInt(`${stringToHex("exa", { size: 8 })}${traceId}`) << 64n)).toBeUndefined();
    expect(decodeFlowKey(hexToBigInt(flowKey("0".repeat(32))) << 64n)).toBeUndefined();
  });

  it("leaves an id that is not a trace id out of any flow", () => {
    for (const id of [undefined, "", "not-a-trace", traceId.toUpperCase(), "0".repeat(32), `${traceId}00`]) {
      expect(flowTrace(id, "send")).toBeUndefined();
    }
    const [request, continued] = startSpan(
      { name: "request" },
      (span) => [span, inFlowTrace("nope", "send", () => getActiveSpan()?.spanContext().traceId)] as const,
    );

    expect(continued).toBe(request.spanContext().traceId);
  });

  it("continues the flow under its root span", () => {
    const ended: Span[] = [];
    const off = getClient()?.on("spanEnd", (span) => ended.push(span));

    inFlowTrace(traceId, "send", () => startSpan({ name: "exa.execute" }, () => undefined));
    sendFlowRoot(traceId, "send", Date.now(), { code: SPAN_STATUS_OK }, {});
    off?.();

    expect(ended.map((span) => spanToJSON(span))).toMatchObject([
      { description: "exa.execute", trace_id: traceId, parent_span_id: traceId.slice(16) },
      { description: "send", op: "send", trace_id: traceId, span_id: traceId.slice(16) },
    ]);
    expect(ended.map((span) => getDynamicSamplingContextFromSpan(span))).toMatchObject([
      { trace_id: traceId, transaction: "send", sample_rate: "1", sampled: "true" },
      { trace_id: traceId, transaction: "send", sample_rate: "1", sampled: "true" },
    ]);
  });
});
