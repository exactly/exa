import { optimismSepolia } from "viem/chains";
import { describe, expect, it } from "vitest";

import { tracer } from "../../utils/traceClient";

describe("tracer", () => {
  it("throws for a chain without an alchemy rpc url", () => {
    expect(() => tracer(optimismSepolia)).toThrow("missing alchemy rpc url");
  });
});
