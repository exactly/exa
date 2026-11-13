import { concatHex, padHex, size, sliceHex, toHex, type Hex } from "viem";

export default function logger(count: number): Hex {
  const loads = Array.from({ length: count }, (_, index) =>
    concatHex(["0x60", toHex((count - 1 - index) * 32, { size: 1 }), "0x35"]),
  );
  return concatHex([
    "0x60",
    toHex(count * 32, { size: 1 }),
    "0x3603",
    "0x80",
    "0x60",
    toHex(count * 32, { size: 1 }),
    "0x600037",
    ...loads,
    toHex(0x80 + count, { size: 1 }),
    "0x6000",
    toHex(0xa0 + count, { size: 1 }),
    "0x00",
  ]);
}

export function fixedLogger(topics: readonly Hex[], data: Hex): Hex {
  const words = Array.from({ length: size(data) / 32 }, (_, index) => sliceHex(data, index * 32, (index + 1) * 32));
  return concatHex([
    ...words.flatMap((word, index) => ["0x7f", word, "0x60", toHex(index * 32, { size: 1 }), "0x52"] as Hex[]),
    ...topics.toReversed().flatMap((topic) => ["0x7f", padHex(topic)] as Hex[]),
    "0x60",
    toHex(size(data), { size: 1 }),
    "0x6000",
    toHex(0xa0 + topics.length, { size: 1 }),
    "0x00",
  ]);
}
