import { padHex, zeroAddress, type Hex } from "viem";
import { optimismSepolia } from "viem/chains";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { trace, tracer } from "../../utils/traceClient";

const request = vi.fn();
const { traceCall } = trace({ request });
const slot = padHex("0x1");
const value = padHex("0x2");

beforeEach(() => request.mockReset());

describe("trace call state overrides", () => {
  it("sends slots and values", async () => {
    await traceCall({ to: zeroAddress, stateOverride: [{ address: zeroAddress, stateDiff: [{ slot, value }] }] });

    expect(request.mock.calls).toStrictEqual([
      [
        {
          method: "debug_traceCall",
          params: [
            expect.objectContaining({ to: zeroAddress }),
            "latest",
            {
              tracer: "callTracer",
              tracerConfig: { withLog: true },
              stateOverrides: { [zeroAddress]: { stateDiff: { [slot]: value } } },
            },
          ],
        },
      ],
    ]);
  });

  it.each<{ mapping: { slot: Hex; value: Hex }; name: string }>([
    { name: "slot", mapping: { slot: "0x1", value } },
    { name: "value", mapping: { slot, value: "0x2" } },
  ])("rejects a short $name before the request", async ({ mapping }) => {
    await expect(
      traceCall({ to: zeroAddress, stateOverride: [{ address: zeroAddress, stateDiff: [mapping] }] }),
    ).rejects.toStrictEqual(new Error("Hex is expected to be 66 hex long, but is 3 hex long."));

    expect(request).not.toHaveBeenCalled();
  });
});

describe("tracer", () => {
  it("throws for a chain without an alchemy rpc url", () => {
    expect(() => tracer(optimismSepolia)).toThrow("missing alchemy rpc url");
  });
});
