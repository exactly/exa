import { entryPoint06Abi, entryPoint06Address } from "viem/account-abstraction";
import { decodeFunctionData, encodeEventTopics, hexToNumber, isAddressEqual, isHex, sliceHex } from "viem/utils";

import anvil from "../anvil";

declare const account: string | undefined;
declare const owner: string | undefined;

if (!account || !isHex(account)) throw new Error("bad account");

const operation = anvil("eth_getLogs", [
  {
    address: entryPoint06Address,
    fromBlock: "0x0",
    topics: encodeEventTopics({ abi: entryPoint06Abi, eventName: "UserOperationEvent", args: { sender: account } }),
  },
]).pop();
if (!operation?.transactionHash) throw new Error("no user operation");
const transaction = anvil("eth_getTransactionByHash", [operation.transactionHash]);
if (!transaction) throw new Error("no transaction");
const { functionName, args } = decodeFunctionData({ abi: entryPoint06Abi, data: transaction.input });
if (functionName !== "handleOps") throw new Error(`unexpected ${functionName}`);
const signature = args[0].find(({ sender }) => isAddressEqual(sender, account))?.signature;
if (!signature) throw new Error("no signature");
const index = hexToNumber(sliceHex(signature, 0, 1));
if (index !== Number(owner)) throw new Error(`signed by owner ${index}, expected ${owner}`);
