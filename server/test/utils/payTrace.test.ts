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
import { describe, expect, it } from "vitest";

import { inPayTrace, payTrace, sendPayRoot } from "../../utils/payTrace";

describe("pay trace", () => {
  it("leaves a code that is not a uuid out of any payment trace", () => {
    const ended: Span[] = [];
    const off = getClient()?.on("spanEnd", (span) => ended.push(span));

    const [request, traceId] = startSpan({ name: "request" }, (span) => {
      sendPayRoot("not-a-uuid", Date.now(), { code: SPAN_STATUS_OK }, { "pay.code": "not-a-uuid" });
      return [span, inPayTrace("not-a-uuid", () => getActiveSpan()?.spanContext().traceId)] as const;
    });
    off?.();

    expect(payTrace("not-a-uuid")).toBeUndefined();
    expect(traceId).toBe(request.spanContext().traceId);
    expect(ended.map((span) => spanToJSON(span).description)).toStrictEqual(["request"]);
    expect(spanToJSON(request).links).toBeUndefined();
  });

  it("names the payment in the sampling context of every span in its trace", () => {
    const ended: Span[] = [];
    const off = getClient()?.on("spanEnd", (span) => ended.push(span));

    inPayTrace("95e769be-4708-4aec-8c4a-59695da97d4a", () => startSpan({ name: "pay hook" }, () => undefined));
    sendPayRoot("95e769be-4708-4aec-8c4a-59695da97d4a", Date.now(), { code: SPAN_STATUS_OK }, {});
    off?.();

    expect(ended.map((span) => getDynamicSamplingContextFromSpan(span))).toMatchObject([
      { trace_id: "95e769be47084aec8c4a59695da97d4a", transaction: "pay", sample_rate: "1", sampled: "true" },
      { trace_id: "95e769be47084aec8c4a59695da97d4a", transaction: "pay", sample_rate: "1", sampled: "true" },
    ]);
  });

  it("starts the payment root when it is sent if its start time is not finite", () => {
    const ended: Span[] = [];
    const off = getClient()?.on("spanEnd", (span) => ended.push(span));
    const before = Date.now() / 1000;

    sendPayRoot("95e769be-4708-4aec-8c4a-59695da97d4a", Number.NaN, { code: SPAN_STATUS_OK }, {});
    off?.();

    const [root] = ended.map((span) => spanToJSON(span));
    expect(root).toMatchObject({ description: "pay", trace_id: "95e769be47084aec8c4a59695da97d4a" });
    expect(root?.start_timestamp).toBeGreaterThanOrEqual(before);
    expect(root?.start_timestamp).toBeLessThanOrEqual(root?.timestamp ?? 0);
  });
});
