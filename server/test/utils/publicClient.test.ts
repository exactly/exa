import { anvil } from "viem/chains";
import { describe, expect, it } from "vitest";

import chain from "@exactly/common/generated/chain";

import publicClient, { alchemyClient, networkClient } from "../../utils/publicClient";

describe("alchemy client", () => {
  it("throws without an alchemy rpc url", () => {
    expect(() => alchemyClient({ ...anvil, rpcUrls: { default: anvil.rpcUrls.default } })).toThrow(
      "missing alchemy rpc url",
    );
  });
});

describe("network client", () => {
  it("answers the home client on the home network", () => {
    expect(networkClient(chain.id)).toBe(publicClient);
  });

  it("throws on an unknown network", () => {
    expect(() => networkClient(Number.MAX_SAFE_INTEGER)).toThrow(`unknown network ${Number.MAX_SAFE_INTEGER}`);
  });
});
