import { getTraceData } from "@sentry/browser";
import { startInactiveSpan, type Span } from "@sentry/react-native";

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
