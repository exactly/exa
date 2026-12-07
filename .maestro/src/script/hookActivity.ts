import { erc20Abi, formatUnits, hexToBigInt, parseEventLogs, stringToHex, type Address, type Hex } from "viem";
import { entryPoint06Abi, entryPoint06Address } from "viem/account-abstraction";
import { encodeEventTopics, isAddress, isHex } from "viem/utils";

import { marketAbi, marketUSDCAddress } from "@exactly/common/generated/chain";

import anvil, { readContract } from "../anvil";
import { activity, block } from "../server";

declare const account: string | undefined;
declare const amount: string | undefined;
declare const asset: string | undefined;
declare const pay: string | undefined;
declare const receiver: string | undefined;
declare const repay: string | undefined;

if (!account || !isHex(account)) throw new Error("bad account");
if (receiver !== undefined && !isAddress(receiver)) throw new Error("bad receiver");
if (receiver !== undefined && !amount) throw new Error("bad amount");
if (receiver !== undefined && !asset) throw new Error("bad asset");

const payKey = hexToBigInt(stringToHex("exa", { size: 8 }));
let operation = last(account);
for (
  const deadline = Date.now() + 30_000;
  pay && (operation?.args.nonce ?? 0n) >> 192n !== payKey;
  operation = last(account)
) {
  if (Date.now() >= deadline) throw new Error("timeout waiting for payment");
}
if (!operation?.transactionHash) throw new Error("no user operation");
const logs = anvil("eth_getTransactionReceipt", [operation.transactionHash])?.logs ?? [];

if (receiver) {
  const [sent, ...rest] = transfers({ from: account, to: receiver });
  if (
    !sent ||
    rest.length > 0 ||
    symbol(sent.address) !== asset ||
    formatUnits(sent.args.value, decimals(sent.address)) !== amount
  ) {
    throw new Error(`expected one ${amount} ${asset} transfer to ${receiver}`);
  }
}
if (pay) {
  const [paid, ...rest] = parseEventLogs({
    abi: marketAbi,
    eventName: "Withdraw",
    args: { owner: account },
    logs,
  }).filter(({ address }) => address.toLowerCase() === marketUSDCAddress.toLowerCase());
  if (!paid || rest.length > 0 || formatUnits(paid.args.assets, 6) !== pay) {
    throw new Error(`expected one ${pay} usdc payment`);
  }
  block([
    {
      topics: paid.topics,
      data: paid.data,
      account: { address: paid.address },
      transaction: { hash: paid.transactionHash },
    },
  ]);
}
if (repay) {
  if (!transfers({ from: account }).some(({ address }) => symbol(address) === repay))
    throw new Error(`no ${repay} spent`);
  const [repaid] = parseEventLogs({ abi: marketAbi, eventName: "RepayAtMaturity", args: { borrower: account }, logs });
  if (!repaid) throw new Error("no repay");
  const [principal, fee] = readContract({
    address: repaid.address,
    functionName: "fixedBorrowPositions",
    args: [repaid.args.maturity, account],
    abi: marketAbi,
  });
  if (principal + fee !== 0n) throw new Error(`debt left: ${principal + fee}`);
}
for (const { address, args, transactionHash } of transfers({ to: account })) {
  activity(address, account, Number(formatUnits(args.value, decimals(address))), transactionHash);
}

function last(sender: Hex) {
  return parseEventLogs({
    abi: entryPoint06Abi,
    eventName: "UserOperationEvent",
    logs: anvil("eth_getLogs", [
      {
        address: entryPoint06Address,
        fromBlock: "0x0",
        topics: encodeEventTopics({ abi: entryPoint06Abi, eventName: "UserOperationEvent", args: { sender } }),
      },
    ]),
  }).pop();
}

function transfers(args: { from?: Address; to?: Address }) {
  return parseEventLogs({ abi: erc20Abi, eventName: "Transfer", args, logs });
}

function symbol(address: Address) {
  return readContract({ address, functionName: "symbol", abi: erc20Abi });
}

function decimals(address: Address) {
  return readContract({ address, functionName: "decimals", abi: erc20Abi });
}
