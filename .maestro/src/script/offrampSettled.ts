import { decodeEventLog, formatUnits, padHex } from "viem";
import { getAbiItem, isAddress, toEventSelector } from "viem/utils";

import { marketAbi, marketUSDCAddress } from "@exactly/common/generated/chain";

import anvil from "../anvil";

declare const account: string | undefined;
declare const amount: string | undefined;
declare const receiver: string | undefined;

if (!account || !isAddress(account)) throw new Error("bad account");
if (!amount) throw new Error("bad amount");
if (!receiver || !isAddress(receiver)) throw new Error("bad receiver");

let withdrawn = 0n;
for (const { data, topics } of anvil("eth_getLogs", [
  {
    address: marketUSDCAddress,
    fromBlock: "0x0",
    topics: [
      toEventSelector(getAbiItem({ abi: marketAbi, name: "Withdraw" })),
      null,
      padHex(receiver),
      padHex(account),
    ],
  },
])) {
  withdrawn += decodeEventLog({ abi: marketAbi, eventName: "Withdraw", data, topics }).args.assets;
}
if (formatUnits(withdrawn, 6) !== amount) {
  throw new Error(`expected ${amount} usdc from ${account} to ${receiver}, got ${formatUnits(withdrawn, 6)}`);
}
