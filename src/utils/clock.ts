import { timestampInSeconds, type Event, type Integration } from "@sentry/core";

const clock: Integration = {
  name: "Clock",
  processEvent(event: Event) {
    const { at: now, gap } = stamp();
    const [best] = samples
      .filter((s) => s.at >= now - 600 && Math.abs(s.gap - gap) <= s.delay + resolution)
      .sort((a, b) => a.delay - b.delay);
    if (!best) return event;
    const wall = best.offset - gap;
    const relayed = Math.abs(wall) >= relayThreshold ? wall : 0;
    const skip =
      Math.abs(Math.abs(wall) - relayThreshold) < relayMargin || event.contexts?.trace?.origin?.endsWith(".app.start");
    const correct = (drift: number) => (skip ? 0 : (Math.abs(drift) > best.delay / 2 ? drift : 0) - relayed);
    const spans = correct(best.offset);
    const dates = correct(wall);
    const shift = event.type === "transaction" ? spans : dates;
    if (event.start_timestamp !== undefined) event.start_timestamp += shift;
    if (event.timestamp !== undefined) event.timestamp += shift;
    for (const span of event.spans ?? []) {
      span.start_timestamp += spans;
      if (span.timestamp !== undefined) span.timestamp += spans;
    }
    event.breadcrumbs = event.breadcrumbs?.map((breadcrumb) =>
      breadcrumb.timestamp === undefined ? breadcrumb : { ...breadcrumb, timestamp: breadcrumb.timestamp + dates },
    );
    event.contexts = {
      ...event.contexts,
      clock: {
        offset: Math.round(best.offset * 1000),
        wall: Math.round(wall * 1000),
        delay: Math.round(best.delay * 1000),
        shift: Math.round(shift * 1000),
      },
    };
    return event;
  },
};

export default clock;

export function sample(start: ReturnType<typeof stamp>, header: null | string) {
  const end = stamp();
  const [received, sent] = header?.split(" ").map((ms) => Number(ms) / 1000) ?? [];
  if (received === undefined || sent === undefined || !(sent >= received)) return;
  const delay = end.at - start.at - (sent - received);
  if (!(delay >= 0) || Math.abs(end.gap - start.gap) > delay + resolution) return;
  samples.push({ at: end.at, delay, gap: end.gap, offset: (received - start.at + sent - end.at) / 2 });
  while (samples.length > 16 || (samples[0] && samples[0].at < end.at - 600)) samples.shift();
}

export function stamp() {
  const at = timestampInSeconds();
  return { at, gap: Date.now() / 1000 - at };
}

const relayThreshold = 55 * 60;
const resolution = 0.002;
const relayMargin = 5 * 60;
const samples: { at: number; delay: number; gap: number; offset: number }[] = [];
