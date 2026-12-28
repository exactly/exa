import { erc20Abi, formatUnits, pad } from "viem";
import { getAbiItem, isAddress, toEventSelector } from "viem/utils";

import { marketUSDCAddress, usdcAddress } from "@exactly/common/generated/chain";

import anvil from "../anvil";

declare const amount: string | undefined;
declare const receiver: string | undefined;

if (!amount) throw new Error("bad amount");
if (!receiver || !isAddress(receiver)) throw new Error("bad receiver");

let received = 0n;
for (const { data } of anvil("eth_getLogs", [
  {
    address: usdcAddress,
    fromBlock: "0x0",
    topics: [toEventSelector(getAbiItem({ abi: erc20Abi, name: "Transfer" })), pad(marketUSDCAddress), pad(receiver)],
  },
])) {
  received += BigInt(data);
}
if (formatUnits(received, 6) !== amount) {
  throw new Error(`expected ${amount} usdc to ${receiver}, got ${formatUnits(received, 6)}`);
}
