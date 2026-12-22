import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { array, boolean, integer, minValue, number, object, optional, parse, pipe, string } from "valibot";
import { getAddress } from "viem";

const { chains } = parse(
  object({
    chains: array(
      object({
        diamondAddress: optional(string()),
        id: pipe(number(), integer(), minValue(1)),
        mainnet: boolean(),
      }),
    ),
  }),
  await fetch("https://li.quest/v1/chains?chainTypes=EVM").then((response) => response.json()),
);
const json = `${JSON.stringify(
  Object.fromEntries(
    chains.flatMap(({ diamondAddress, id, mainnet }) =>
      mainnet && diamondAddress ? [[id, getAddress(diamondAddress)] as const] : [],
    ),
  ),
  null,
  2,
)}\n`;
if (!existsSync("lifi.json") || readFileSync("lifi.json", "utf8") !== json) {
  if (process.argv.includes("--check")) {
    console.error("lifi diamonds changed, verify each new address with lifi, then run generate:lifi"); // eslint-disable-line no-console -- cli output
    process.exitCode = 1;
  } else {
    writeFileSync("lifi.json", json);
    writeFileSync("../.changeset/lifi-diamonds.md", `---\n"@exactly/common": patch\n---\n\n🔧 update lifi diamonds\n`);
  }
}
