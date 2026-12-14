import {
  Client,
  createTransport,
  getDynamicSamplingContextFromSpan,
  setCurrentClient,
  startInactiveSpan,
  timestampInSeconds,
  type ClientOptions,
  type Event,
} from "@sentry/core";
import { hexToBigInt } from "viem";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { decodeFlowKey, rootSpanId, sampleRand } from "@exactly/common/flowTrace";

import { endFlow, flowLate, flowStep, startFlow } from "../../src/utils/flow";

vi.mock("@sentry/react-native", () => ({ startInactiveSpan }));

const sent: Event[] = [];

class TestClient extends Client {
  // eslint-disable-next-line @typescript-eslint/no-useless-constructor -- public for the test
  constructor(options: ClientOptions) {
    super(options);
  }
  eventFromException() {
    return Promise.resolve({});
  }
  eventFromMessage() {
    return Promise.resolve({});
  }
}

beforeAll(() => {
  const client = new TestClient({
    dsn: "https://key@sentry.test/1",
    tracesSampleRate: 1,
    integrations: [],
    stackParser: () => [],
    transport: () => createTransport({ recordDroppedEvent: () => undefined }, () => Promise.resolve({})),
    beforeSendTransaction: (event) => {
      sent.push(event);
      return null;
    },
  } as ClientOptions);
  setCurrentClient(client);
  client.init();
});

afterEach(() => {
  sent.length = 0;
});

describe("flow", () => {
  it("sends the root with the span id the server continues under", async () => {
    const flow = startFlow("send", { "chain.id": 10 });
    await flowStep(flow, "wallet.sign", () => Promise.resolve());
    endFlow(flow, "done");
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    expect(decodeFlowKey(hexToBigInt(flow.key) << 64n)).toBe(flow.traceId);
    expect(getDynamicSamplingContextFromSpan(flow.root)).toMatchObject({
      trace_id: flow.traceId,
      sample_rand: String(sampleRand(flow.traceId)),
      transaction: "send",
    });
    expect(sent[0]).toMatchObject({
      transaction: "send",
      contexts: {
        trace: {
          trace_id: flow.traceId,
          span_id: rootSpanId(flow.traceId),
          op: "send",
          status: "ok",
          data: { "flow.status": "done", "chain.id": 10 },
        },
      },
      spans: [{ op: "wallet.sign", parent_span_id: rootSpanId(flow.traceId) }],
    });
  });

  it("marks a failed step and keeps its error", async () => {
    const flow = startFlow("send");
    const error = new Error("rejected");
    await expect(flowStep(flow, "wallet.submit", () => Promise.reject(error))).rejects.toBe(error);
    expect(() =>
      flowStep(flow, "wallet.prepare", () => {
        throw error;
      }),
    ).toThrow(error);
    endFlow(flow, "failed");
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    expect(sent[0]?.contexts?.trace).toMatchObject({ status: "internal_error", data: { "flow.status": "failed" } });
    expect(sent[0]?.spans?.map(({ op, status }) => [op, status])).toStrictEqual([
      ["wallet.submit", "internal_error"],
      ["wallet.prepare", "internal_error"],
    ]);
  });

  it("cancels steps still open when the flow ends", async () => {
    const flow = startFlow("send");
    const pending = flowStep(flow, "wallet.sign", () => new Promise(() => undefined));
    endFlow(flow, "cancelled", { "flow.reason": "left" });
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    expect(pending).toBeInstanceOf(Promise);
    expect(sent[0]?.contexts?.trace).toMatchObject({ status: "cancelled", data: { "flow.reason": "left" } });
    expect(sent[0]?.spans?.map(({ op, status }) => [op, status])).toStrictEqual([["wallet.sign", "cancelled"]]);
  });

  it("runs steps of an ended flow without a span", () => {
    const flow = startFlow("send");
    endFlow(flow, "done");
    endFlow(flow, "failed");

    expect(flowStep(flow, "wallet.sign", () => 1)).toBe(1);
    expect(flowStep(undefined, "wallet.sign", () => 2)).toBe(2);
  });

  it("ends the oldest flow at its last step when too many are open", async () => {
    const [oldest, ...rest] = Array.from({ length: 8 }, () => startFlow("send"));
    await flowStep(oldest, "wallet.sign", () => Promise.resolve());
    const pending = flowStep(oldest, "wallet.submit", () => new Promise(() => undefined));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const evictor = startFlow("send");
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    expect(pending).toBeInstanceOf(Promise);
    expect(sent[0]?.contexts?.trace).toMatchObject({
      trace_id: oldest?.traceId,
      status: "cancelled",
      data: { "flow.reason": "abandoned" },
    });
    const submit = sent[0]?.spans?.find(({ op }) => op === "wallet.submit");
    expect(submit).toMatchObject({ status: "cancelled", timestamp: submit?.start_timestamp });
    expect(sent[0]?.timestamp).toBe(submit?.start_timestamp);
    expect(timestampInSeconds() - (sent[0]?.timestamp ?? 0)).toBeGreaterThanOrEqual(0.04);
    for (const flow of [...rest, evictor]) endFlow(flow, "cancelled");
  });

  it("sends a late step in the trace of an ended flow", async () => {
    const flow = startFlow("bridge");
    endFlow(flow, "done");
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const link = startInactiveSpan({ name: "deposit" });
    link.end();

    const startedAt = Date.now() / 1000 - 60;
    const gap = Date.now() / 1000 - timestampInSeconds();
    flowLate(flow.traceId, "bridge.arrival", startedAt, "done", { provider: "lifi" }, [
      { context: link.spanContext(), attributes: { "sentry.link.type": "deposit" } },
    ]);
    flowLate("not-a-trace", "bridge.arrival", Date.now() / 1000, "done");
    await vi.waitFor(() => expect(sent.length).toBeGreaterThanOrEqual(2));

    const late = sent.find(({ transaction }) => transaction === "bridge.arrival");
    expect(late?.contexts?.trace).toMatchObject({
      trace_id: flow.traceId,
      parent_span_id: rootSpanId(flow.traceId),
      op: "bridge.arrival",
      status: "ok",
      data: { provider: "lifi" },
      links: [{ span_id: link.spanContext().spanId, attributes: { "sentry.link.type": "deposit" } }],
    });
    expect(late?.start_timestamp).toBeCloseTo(startedAt - gap, 1);
    expect(sent.filter(({ transaction }) => transaction === "bridge.arrival")).toHaveLength(1);
  });
});
