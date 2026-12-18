import { encodeAbiParameters, erc20Abi, formatUnits, hexToNumber, keccak256, numberToHex, type Address } from "viem";
import { isHex, parseUnits } from "viem/utils";

import { swapperAddress } from "@exactly/common/generated/chain";

import anvil, { readContract } from "../anvil";

declare const asset: string | undefined;
declare const owner: string | undefined;
declare const amount: string | undefined;
declare const network: string | undefined;
declare const output: { allowance: number };

if (!owner || !isHex(owner)) throw new Error("bad owner");
const holder = owner;

const { ok, status, body } = http.get("http://localhost:3000/e2e/lifi/v1/tokens");
if (!ok) throw new Error(`${status} ${body}`);
const token = (
  JSON.parse(body) as { tokens: Record<number, { address: Address; decimals: number; symbol: string }[]> }
).tokens[hexToNumber(anvil("eth_chainId", [], network))]?.find(({ symbol }) => symbol === asset);
if (!token) throw new Error("bad asset");
const { address, decimals } = token;

function allowance() {
  return readContract({ address, abi: erc20Abi, functionName: "allowance", args: [holder, swapperAddress] }, network);
}

if (amount) {
  const value = parseUnits(amount, decimals);
  const found = Array.from({ length: 10 }, (_, slot) => BigInt(slot)).some((slot) => {
    const key = keccak256(
      encodeAbiParameters(
        [{ type: "address" }, { type: "bytes32" }],
        [swapperAddress, keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [holder, slot]))],
      ),
    );
    const previous = anvil("eth_getStorageAt", [address, key, "latest"], network);
    anvil("anvil_setStorageAt", [address, key, numberToHex(value, { size: 32 })], network);
    if (allowance() === value) return true;
    anvil("anvil_setStorageAt", [address, key, previous], network);
    return false;
  });
  if (!found) throw new Error("allowance slot not found");
}

output.allowance = Number(formatUnits(allowance(), decimals));
