import { continueTrace, getTraceData } from "@sentry/browser";
import { startInactiveSpan, type Span } from "@sentry/react-native";

import type { Hex } from "@exactly/common/validation";

export function startPaySpan(nonceKey: Hex, options: Omit<Parameters<typeof startInactiveSpan>[0], "parentSpan">) {
  const traceId = nonceKey.slice(-32).toLowerCase();
  const spanId = traceId.slice(16);
  const { baggage = "" } = getTraceData();
  return continueTrace(
    {
      sentryTrace: `${traceId}-${spanId}-1`,
      baggage: [
        ...baggage
          .split(",")
          .filter((entry) => entry && !/^sentry-(?:trace_id|sampled|sample_rate|sample_rand|transaction)=/.test(entry)),
        `sentry-trace_id=${traceId}`,
        "sentry-sampled=true",
        "sentry-sample_rate=1",
        `sentry-sample_rand=${Number.parseInt(spanId.slice(3), 16) / 2 ** 52}`,
      ].join(","),
    },
    () => startInactiveSpan({ ...options, parentSpan: null, forceTransaction: true }),
  );
}

export async function traceRequest<T>(
  parent: Span | undefined,
  name: string,
  op: string,
  run: (headers?: Record<string, string>) => Promise<T>,
) {
  if (!parent) return run();
  const span = startInactiveSpan({ name, op, parentSpan: parent });
  const { "sentry-trace": trace, baggage } = getTraceData({ span });
  try {
    return await run(trace ? { "sentry-trace": trace, ...(baggage && { baggage }) } : undefined);
  } catch (error) {
    span.setStatus({ code: 2, message: "internal_error" });
    throw error;
  } finally {
    span.end();
  }
}
