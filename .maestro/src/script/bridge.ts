import { decodeEventLog, erc20Abi, formatUnits, isAddressEqual, type Address, type Hex } from "viem";
import { getAbiItem, hexToNumber, isHex, numberToHex, pad, parseUnits, toEventSelector } from "viem/utils";

import { mockSwapperAbi, swapperAddress } from "@exactly/common/generated/chain";

import anvil, { readContract } from "../anvil";
import { activity } from "../server";

declare const account: string | undefined;
declare const asset: string | undefined;
declare const destination: string | undefined;
declare const after: string | undefined;
declare const network: string | undefined;
declare const to: string | undefined;
declare const amount: string | undefined;

if (!to) throw new Error("bad to");
if (!amount || Number.isNaN(Number(amount))) throw new Error("bad amount");
if (!after || !/^\d+$/.test(after)) throw new Error("bad after");

const nonEVM =
  destination && !isHex(to)
    ? (
        JSON.parse(http.get("http://localhost:3000/hooks/mockfi/v1/chains").body) as {
          chains: { chainType: string; id: number; name: string }[];
        }
      ).chains.find(({ chainType, name }) => chainType !== "EVM" && name === destination)
    : undefined;
if (nonEVM) {
  if (!account || !isHex(account)) throw new Error("bad account");
  let transfer = sent(nonEVM.id, account);
  for (const deadline = Date.now() + 30_000; !transfer; transfer = sent(nonEVM.id, account)) {
    if (Date.now() >= deadline) throw new Error(`no ${destination} transfer`);
  }
  const { bridgeData, status, toAddress } = transfer;
  if (status !== "DONE" || toAddress !== to) throw new Error("bad receiver");
  const { tokens } = JSON.parse(http.get(`http://localhost:3000/hooks/mockfi/v1/tokens?chains=${nonEVM.id}`).body) as {
    tokens: Record<number, { decimals: number; symbol: string }[]>;
  };
  const token = tokens[nonEVM.id]?.find(({ symbol }) => symbol === asset);
  if (!token) throw new Error("bad token");
  const expected = parseUnits(amount, token.decimals);
  const { minAmount } = bridgeData;
  if (minAmount < (expected * 98n) / 100n || minAmount > (expected * 102n) / 100n) throw new Error("bad amount");
} else {
  if (!isHex(to)) throw new Error("bad to");
  let started = latest((bridgeData) => isAddressEqual(bridgeData.receiver, to))[0]?.bridgeData;
  for (
    const deadline = Date.now() + 30_000;
    !started;
    started = latest((bridgeData) => isAddressEqual(bridgeData.receiver, to))[0]?.bridgeData
  ) {
    if (Date.now() >= deadline) throw new Error("timeout waiting for bridge");
  }
  let completed = completion(started.transactionId);
  for (const deadline = Date.now() + 60_000; !completed; completed = completion(started.transactionId)) {
    if (Date.now() >= deadline) throw new Error("timeout waiting for delivery");
  }
  const { hash, receivingAssetId, amount: delivered } = completed;
  if (!isAddressEqual(completed.receiver, to)) throw new Error("bad receiver");
  if (
    asset &&
    readContract({ address: receivingAssetId, functionName: "symbol", abi: erc20Abi }, destination) !== asset
  ) {
    throw new Error("bad token");
  }
  const decimals = readContract({ address: receivingAssetId, functionName: "decimals", abi: erc20Abi }, destination);
  const expected = parseUnits(amount, decimals);
  if (delivered < (expected * 98n) / 100n || delivered > (expected * 102n) / 100n) throw new Error("bad delivery");
  activity(receivingAssetId, to, Number(formatUnits(delivered, decimals)), hash, destination);
}

function sent(chainId: number, from: Address) {
  const fromChain = hexToNumber(anvil("eth_chainId", [], network));
  const paid = new Set(
    anvil(
      "eth_getLogs",
      [
        {
          fromBlock: numberToHex(Number(after) + 1),
          topics: [toEventSelector(getAbiItem({ abi: erc20Abi, name: "Transfer" })), pad(from)],
        },
      ],
      network,
    ).map(({ transactionHash }) => transactionHash),
  );
  for (const { bridgeData, hash } of latest(({ destinationChainId }) => destinationChainId === BigInt(chainId))) {
    if (!paid.has(hash)) continue;
    const { status, toAddress } = JSON.parse(
      http.get(`http://localhost:3000/hooks/mockfi/v1/status?fromChain=${fromChain}&txHash=${hash}`).body,
    ) as { status: string; toAddress?: string };
    return { bridgeData, status, toAddress };
  }
}

function latest(match: (bridgeData: { destinationChainId: bigint; receiver: Address }) => boolean) {
  if (hexToNumber(anvil("eth_blockNumber", [], network)) <= Number(after)) return [];
  const found = [];
  for (const { data, topics, transactionHash } of anvil(
    "eth_getLogs",
    [
      {
        address: swapperAddress,
        fromBlock: numberToHex(Number(after) + 1),
        topics: [toEventSelector(getAbiItem({ abi: mockSwapperAbi, name: "LiFiTransferStarted" }))],
      },
    ],
    network,
  )) {
    const { bridgeData } = decodeEventLog({ abi: mockSwapperAbi, eventName: "LiFiTransferStarted", data, topics }).args;
    if (match(bridgeData)) found.unshift({ bridgeData, hash: transactionHash });
  }
  return found;
}

function completion(id: Hex) {
  const [log] = anvil(
    "eth_getLogs",
    [
      {
        address: swapperAddress,
        fromBlock: "0x0",
        topics: [toEventSelector(getAbiItem({ abi: mockSwapperAbi, name: "LiFiTransferCompleted" })), id],
      },
    ],
    destination,
  );
  if (!log) return;
  const { args } = decodeEventLog({ abi: mockSwapperAbi, eventName: "LiFiTransferCompleted", ...log });
  return { ...args, hash: log.transactionHash ?? undefined };
}
