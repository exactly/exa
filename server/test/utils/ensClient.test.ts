import { padHex } from "viem";
import { describe, expect, it } from "vitest";

import ensClient from "../../utils/ensClient";

describe("ens client", () => {
  it("resolves the name of an address", async () => {
    await expect(ensClient.getEnsName({ address: padHex("0xdead", { size: 20 }) })).resolves.toBe("dead.test");
  });

  it("resolves no name for an unknown address", async () => {
    await expect(ensClient.getEnsName({ address: padHex("0xbeef", { size: 20 }) })).resolves.toBeNull();
  });
});
