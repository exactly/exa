import { decodeEventLog, erc20Abi, formatUnits, hexToNumber, numberToHex, padHex, type Address, type Hex } from "viem";
import { getAbiItem, isHex, toEventSelector } from "viem/utils";

import anvil from "../anvil";

declare const asset: string | undefined;
declare const atLeast: string | undefined;
declare const from: string | undefined;
declare const fromBlock: string | undefined;
declare const network: string | undefined;
declare const to: string | undefined;
declare const output: { nextBlock: number; transferred: number };

if (!from || !isHex(from)) throw new Error("bad from");
if (!to || !isHex(to)) throw new Error("bad to");

const chainId = hexToNumber(anvil("eth_chainId", [], network));
const { ok, status, body } = http.get(`http://localhost:3000/hooks/mockfi/v1/tokens?chains=${chainId}`);
if (!ok) throw new Error(`${status} ${body}`);
const token = (
  JSON.parse(body) as { tokens: Record<number, { address: Address; decimals: number; symbol: string }[]> }
).tokens[chainId]?.find(({ symbol }) => symbol === asset);
if (!token) throw new Error("bad asset");

const minimum = Number(atLeast ?? 0);
if (Number.isNaN(minimum)) throw new Error("bad atLeast");
const start = numberToHex(Number(fromBlock ?? 0));
output.nextBlock = hexToNumber(anvil("eth_blockNumber", [], network)) + 1;
if (fromBlock !== undefined) {
  let transferred = read(token, from, to);
  for (const deadline = Date.now() + 60_000; transferred < minimum; transferred = read(token, from, to)) {
    if (Date.now() >= deadline) throw new Error("timeout waiting for transfer");
  }
  output.transferred = transferred;
}

function read({ address, decimals }: { address: Address; decimals: number }, sender: Hex, receiver: Hex) {
  let total = 0n;
  for (const { data, topics } of anvil(
    "eth_getLogs",
    [
      {
        address,
        fromBlock: start,
        topics: [toEventSelector(getAbiItem({ abi: erc20Abi, name: "Transfer" })), padHex(sender), padHex(receiver)],
      },
    ],
    network,
  )) {
    total += decodeEventLog({ abi: erc20Abi, eventName: "Transfer", data, topics }).args.value;
  }
  return Number(formatUnits(total, decimals));
}
