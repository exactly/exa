import { endFlow, startFlow, type Flow, type FlowOutcome } from "./flow";

import type { SpanAttributes } from "@sentry/core";

type Direction = "offramp" | "onramp";
type Provider = "bridge" | "manteca";

const flows = new Map<string, { at: number; flow: Flow }>();

export function startRampFlow(direction: Direction, provider: Provider) {
  endRampFlow(direction, provider, "cancelled", { "flow.reason": "restarted" });
  const flow = startFlow(direction, { provider });
  flows.set(`${direction}:${provider}`, { at: Date.now(), flow });
}

export function rampFlow(direction: Direction, provider: Provider) {
  const key = `${direction}:${provider}`;
  const entry = flows.get(key);
  if (!entry || Date.now() - entry.at < STALE) return entry?.flow;
  flows.delete(key);
  endFlow(entry.flow, "cancelled", { "flow.reason": "stale" });
}

export function endRampFlow(
  direction: Direction,
  provider: Provider,
  outcome: FlowOutcome,
  attributes?: SpanAttributes,
) {
  endFlow(rampFlow(direction, provider), outcome, attributes);
  flows.delete(`${direction}:${provider}`);
}

const STALE = 60 * 60_000;
