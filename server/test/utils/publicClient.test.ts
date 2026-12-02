import { anvil } from "viem/chains";
import { describe, expect, it } from "vitest";

import chain from "@exactly/common/generated/chain";

import { alchemyClient } from "../../utils/publicClient";

describe("alchemyClient", () => {
  it("uses the alchemy rpc url of the network", () => {
    const client = alchemyClient(chain);

    expect(client.chain).toBe(chain);
    expect(client.transport.url).toBe(`${chain.rpcUrls.alchemy.http[0]}/ `);
  });

  it("fails on a network without alchemy", () => {
    expect(() => alchemyClient({ ...anvil, rpcUrls: { default: anvil.rpcUrls.default } })).toThrow(
      new Error("missing alchemy rpc url"),
    );
  });

  it("fails on a network without alchemy urls", () => {
    expect(() => alchemyClient({ ...anvil, rpcUrls: { ...anvil.rpcUrls, alchemy: { http: [] } } })).toThrow(
      new Error("missing alchemy rpc url"),
    );
  });
});
