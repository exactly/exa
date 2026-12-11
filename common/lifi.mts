import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { array, integer, literal, minValue, number, object, parse, pipe, string } from "valibot";

const { chains } = parse(
  object({
    chains: array(object({ chainType: literal("EVM"), id: pipe(number(), integer(), minValue(1)), key: string() })),
  }),
  await fetch("https://li.quest/v1/chains?chainTypes=EVM").then((response) => response.json()),
);
const json = `${JSON.stringify(Object.fromEntries(chains.map(({ id, key }) => [id, key])), null, 2)}\n`;
if (!existsSync("lifi.json") || readFileSync("lifi.json", "utf8") !== json) {
  if (process.argv.includes("--check")) {
    console.error("lifi networks changed, run generate:lifi"); // eslint-disable-line no-console -- cli output
    process.exitCode = 1;
  } else {
    writeFileSync("lifi.json", json);
    writeFileSync("../.changeset/lifi-networks.md", `---\n"@exactly/common": patch\n---\n\n🔧 update lifi networks\n`);
  }
}
