import { useEffect, useEffectEvent } from "react";

import { endFlow, type Flow, type FlowOutcome } from "./flow";

import type { SpanAttributes } from "@sentry/core";

export default function useFlowEnd(
  flow: Flow | undefined,
  { attributes, exit, outcome }: { attributes?: SpanAttributes; exit: FlowOutcome; outcome?: FlowOutcome },
) {
  const finish = useEffectEvent((reason?: string) => {
    endFlow(flow, outcome ?? exit, { ...attributes, ...(reason && { "flow.reason": reason }) });
  });
  useEffect(() => {
    if (outcome) finish();
  }, [outcome]);
  useEffect(() => () => finish("left"), []);
}
