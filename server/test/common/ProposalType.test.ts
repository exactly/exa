import { encodeAbiParameters, getAddress, padHex, type Hex } from "viem";
import { describe, expect, it } from "vitest";

import { decodeCrossRepayAtMaturity } from "@exactly/common/ProposalType";

const emptyRoute: Hex = "0x";

describe("cross repay at maturity proposal", () => {
  it.each([
    { name: "a long route", maxRepay: 420n, route: padHex("0x5a1ec7", { size: 300, dir: "right" }) },
    { name: "a max repay equal to the old route offset", maxRepay: 128n, route: padHex("0x5a1ec7", { size: 100 }) },
    { name: "an empty route", maxRepay: 420n, route: emptyRoute },
  ])("decodes the layout with market out and $name", ({ maxRepay, route }) => {
    const proposal = {
      maturity: 1_234_567n,
      positionAssets: 69n,
      marketOut: getAddress(padHex("0xe7e4", { size: 20 })),
      maxRepay,
      route,
    };

    expect(
      decodeCrossRepayAtMaturity(
        encodeAbiParameters(
          [
            {
              type: "tuple",
              components: [
                { name: "maturity", type: "uint256" },
                { name: "positionAssets", type: "uint256" },
                { name: "marketOut", type: "address" },
                { name: "maxRepay", type: "uint256" },
                { name: "route", type: "bytes" },
              ],
            },
          ],
          [proposal],
        ),
      ),
    ).toStrictEqual(proposal);
  });

  it.each([
    { name: "a long route", route: padHex("0x5a1ec7", { size: 300, dir: "right" }) },
    { name: "a route as long as the new route offset", route: padHex("0x5a1ec7", { size: 160, dir: "right" }) },
    {
      name: "a route as long as the new route offset that starts with a small word",
      route: padHex(padHex("0x40", { size: 32 }), { size: 160, dir: "right" }),
    },
    { name: "an empty route", route: emptyRoute },
  ])("decodes the layout without market out and $name", ({ route }) => {
    const proposal = { maturity: 1_234_567n, positionAssets: 69n, maxRepay: 420n, route };

    expect(
      decodeCrossRepayAtMaturity(
        encodeAbiParameters(
          [
            {
              type: "tuple",
              components: [
                { name: "maturity", type: "uint256" },
                { name: "positionAssets", type: "uint256" },
                { name: "maxRepay", type: "uint256" },
                { name: "route", type: "bytes" },
              ],
            },
          ],
          [proposal],
        ),
      ),
    ).toStrictEqual(proposal);
  });
});
