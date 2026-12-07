import { decodeEventLog, erc20Abi, formatUnits, hexToBigInt, hexToNumber, isAddressEqual, type Address } from "viem";
import { getAbiItem, isHex, parseUnits, toEventSelector } from "viem/utils";

import { mockSwapperAbi, swapperAddress } from "@exactly/common/generated/chain";

import anvil, { readContract, writeContract } from "../anvil";
import { activity } from "../server";

declare const account: string | undefined;
declare const asset: string | undefined;
declare const destination: string | undefined;
declare const network: string | undefined;
declare const to: string | undefined;
declare const amount: string | undefined;

if (!to) throw new Error("bad to");
if (!amount || Number.isNaN(Number(amount))) throw new Error("bad amount");

const nonEVM =
  destination && !isHex(to)
    ? (
        JSON.parse(http.get("http://localhost:3000/e2e/lifi/v1/chains").body) as {
          chains: { chainType: string; id: number; name: string }[];
        }
      ).chains.find(({ chainType, name }) => chainType !== "EVM" && name === destination)
    : undefined;
if (nonEVM) {
  if (!account || !isHex(account)) throw new Error("bad account");
  let transfer = started(nonEVM.id, account);
  for (const deadline = Date.now() + 30_000; !transfer; transfer = started(nonEVM.id, account)) {
    if (Date.now() >= deadline) throw new Error(`no ${destination} transfer`);
  }
  const { bridgeData, status, toAddress } = transfer;
  if (status !== "DONE" || toAddress !== to) throw new Error("bad receiver");
  const { tokens } = JSON.parse(http.get("http://localhost:3000/e2e/lifi/v1/tokens").body) as {
    tokens: Record<number, { decimals: number; symbol: string }[]>;
  };
  const token = tokens[nonEVM.id]?.find(({ symbol }) => symbol === asset);
  if (!token) throw new Error("bad token");
  const expected = parseUnits(amount, token.decimals);
  const { minAmount } = bridgeData;
  if (minAmount < (expected * 98n) / 100n || minAmount > (expected * 102n) / 100n) throw new Error("bad amount");
} else {
  if (!isHex(to)) throw new Error("bad to");
  let transfer = pending(to);
  for (const deadline = Date.now() + 30_000; !transfer; transfer = pending(to)) {
    if (Date.now() >= deadline) throw new Error("timeout waiting for bridge");
  }
  const { transactionId, sendingAssetId, minAmount, destinationChainId, referrer } = transfer.bridgeData;
  if (destinationChainId !== hexToBigInt(anvil("eth_chainId", [], destination))) throw new Error("bad destination");
  const { tokens } = JSON.parse(http.get("http://localhost:3000/e2e/lifi/v1/tokens").body) as {
    tokens: Record<number, { address: Address; symbol: string }[]>;
  };
  const source = tokens[hexToNumber(anvil("eth_chainId", [], network))]?.find(
    ({ address }) => address === sendingAssetId,
  );
  const token = tokens[Number(destinationChainId)]?.find(({ symbol }) =>
    asset
      ? symbol === asset
      : (source?.symbol === "USDC.e" && symbol === "USDC") || (source?.symbol === "USDC" && symbol === "USDC.e"),
  )?.address;
  if (!token || !isAddressEqual(referrer, token)) throw new Error("bad token");
  const decimals = readContract({ address: token, functionName: "decimals", abi: erc20Abi }, destination);
  const balance = readContract({ address: token, functionName: "balanceOf", abi: erc20Abi, args: [to] }, destination);
  const hash = writeContract(
    {
      address: swapperAddress,
      functionName: "completeBridgeTokensViaMock",
      abi: mockSwapperAbi,
      args: [transactionId, token, to, minAmount],
    },
    destination,
  );
  const delivered =
    readContract({ address: token, functionName: "balanceOf", abi: erc20Abi, args: [to] }, destination) - balance;
  const expected = parseUnits(amount, decimals);
  if (delivered < (expected * 98n) / 100n || delivered > (expected * 102n) / 100n) throw new Error("bad delivery");
  activity(token, to, Number(formatUnits(delivered, decimals)), hash, destination);
}

function started(chainId: number, from: Address) {
  for (const { bridgeData, hash } of transfers(({ destinationChainId }) => destinationChainId === BigInt(chainId))) {
    const { fromAddress, status, toAddress } = JSON.parse(
      http.get(`http://localhost:3000/e2e/lifi/v1/status?txHash=${hash}`).body,
    ) as { fromAddress?: Address; status: string; toAddress?: string };
    if (fromAddress && isAddressEqual(fromAddress, from)) return { bridgeData, status, toAddress };
  }
}

function pending(receiver: Address) {
  const latest = bridge((data) => isAddressEqual(data.receiver, receiver));
  if (
    latest &&
    !readContract(
      {
        address: swapperAddress,
        functionName: "completed",
        abi: mockSwapperAbi,
        args: [latest.bridgeData.transactionId],
      },
      destination,
    )
  ) {
    return latest;
  }
}

function bridge(match: Parameters<typeof transfers>[0]) {
  return transfers(match)[0];
}

function transfers(match: (data: { destinationChainId: bigint; receiver: Address }) => boolean) {
  const matches = [];
  for (const { data, topics, transactionHash } of anvil(
    "eth_getLogs",
    [
      {
        address: swapperAddress,
        fromBlock: "0x0",
        topics: [toEventSelector(getAbiItem({ abi: mockSwapperAbi, name: "LiFiTransferStarted" }))],
      },
    ],
    network,
  )) {
    const { bridgeData } = decodeEventLog({ abi: mockSwapperAbi, eventName: "LiFiTransferStarted", data, topics }).args;
    if (match(bridgeData)) matches.unshift({ bridgeData, hash: transactionHash });
  }
  return matches;
}
