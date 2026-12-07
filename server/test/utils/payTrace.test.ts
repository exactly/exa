import "../mocks/sentry";

import { getActiveSpan, getClient, spanToJSON, startSpan, type Span } from "@sentry/core";
import { describe, expect, it } from "vitest";

import { inPayTrace, payTrace, sendPayRoot } from "../../utils/payTrace";

describe("pay trace", () => {
  it("leaves a code that is not a uuid out of any payment trace", () => {
    const ended: Span[] = [];
    const off = getClient()?.on("spanEnd", (span) => ended.push(span));

    const [request, traceId] = startSpan({ name: "request" }, (span) => {
      sendPayRoot("not-a-uuid", span, { "pay.code": "not-a-uuid" });
      return [span, inPayTrace("not-a-uuid", () => getActiveSpan()?.spanContext().traceId)] as const;
    });
    off?.();

    expect(payTrace("not-a-uuid")).toBeUndefined();
    expect(traceId).toBe(request.spanContext().traceId);
    expect(ended.map((span) => spanToJSON(span).description)).toStrictEqual(["request"]);
    expect(spanToJSON(request).links).toBeUndefined();
  });
});
