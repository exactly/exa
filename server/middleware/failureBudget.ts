import { getIsolationScope } from "@sentry/node";
import { parse } from "valibot";

import clientIP from "../utils/clientIP";

import type { Context, Next } from "hono";

export default function failureBudget(c: Context, next: Next) {
  const { ip } = parse(clientIP({}), c.req.header());
  if (ip) {
    getIsolationScope().addEventProcessor((event) => {
      if (event.tags?.unhandled || event.exception?.values?.some(({ mechanism }) => mechanism?.handled === false)) {
        return event;
      }
      const status: unknown = event.contexts?.trace?.data?.["http.response.status_code"];
      const counts =
        event.type === "transaction"
          ? typeof status === "number" && status >= 400 && status < 500
            ? traces
            : undefined
          : event.type
            ? undefined
            : errors;
      if (!counts) return event;
      const now = Math.floor(Date.now() / 60_000);
      if (now !== minute) {
        minute = now;
        errors.clear();
        traces.clear();
      }
      const count = (counts.get(ip) ?? 0) + 1;
      counts.set(ip, count);
      return count > 10 ? null : event;
    });
  }
  return next();
}

let minute = 0;
const errors = new Map<string, number>();
const traces = new Map<string, number>();
