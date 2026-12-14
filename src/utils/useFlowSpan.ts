import { useEffect } from "react";

import { startInactiveSpan } from "@sentry/react-native";

import { openRoot, type Flow } from "./flow";

export default function useFlowSpan(flow: Flow | undefined, op: string, active: boolean) {
  useEffect(() => {
    const parentSpan = openRoot(flow);
    if (!active || !parentSpan) return;
    const span = startInactiveSpan({ name: op, op, parentSpan });
    return () => span.end();
  }, [active, flow, op]);
}
