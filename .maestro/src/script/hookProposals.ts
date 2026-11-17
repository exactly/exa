import {
  decodeEventLog,
  encodeEventTopics,
  erc20Abi,
  formatUnits,
  hexToBigInt,
  keccak256,
  pad,
  slice,
  toBytes,
  toFunctionSelector,
  toHex,
  zeroAddress,
} from "viem";
import { getAbiItem, isAddress, isHex, toEventSelector } from "viem/utils";

import {
  exaPluginAbi,
  marketAbi,
  marketWETHAddress,
  proposalManagerAbi,
  upgradeableModularAccountAbi,
  usdcAddress,
} from "@exactly/common/generated/chain";

import anvil, { readContract } from "../anvil";
import { activity } from "../server";

declare const account: string | undefined;
declare const amount: string | undefined;
declare const assetOut: string | undefined;
declare const beneficiary: string | undefined;
declare const count: string | undefined;
declare const market: string | undefined;
declare const manteca: string | undefined;
declare const max: string | undefined;
declare const network: string | undefined;
declare const output: { proposals?: Record<string, number>; redeemed?: string; sent?: string; shares?: string };
declare const receiver: string | undefined;

if (!account || !isHex(account)) throw new Error("bad account");
if (count !== undefined && !(Number.isSafeInteger(Number(count)) && Number(count) > 0)) throw new Error("bad count");
if (receiver !== undefined && !isAddress(receiver)) throw new Error("bad receiver");
if ((receiver ?? beneficiary ?? manteca) !== undefined && !amount && !max) throw new Error("bad amount");

const { plugin } = readContract(
  {
    address: account,
    functionName: "getExecutionFunctionConfig",
    args: [toFunctionSelector(getAbiItem({ abi: exaPluginAbi, name: "collectDebit" }))],
    abi: upgradeableModularAccountAbi,
  },
  network,
);
if (plugin === zeroAddress) throw new Error("no plugin");
const proposalManager = readContract({ address: plugin, functionName: "proposalManager", abi: exaPluginAbi }, network);
const proposalDelay = readContract(
  { address: proposalManager, functionName: "delay", abi: proposalManagerAbi },
  network,
);
const queued = () =>
  readContract(
    { address: proposalManager, functionName: "queueNonces", abi: proposalManagerAbi, args: [account] },
    network,
  );
const chainId = anvil("eth_chainId", [], network);
const remote = chainId === anvil("eth_chainId", []) ? undefined : network;
const size = BigInt(count ?? "1");
output.proposals ??= {};
const seen = output.proposals;
const key = `${chainId}:${account.toLowerCase()}:${proposalManager.toLowerCase()}`;
for (const deadline = Date.now() + 30_000; queued() < BigInt(seen[key] ?? 0) + size; ) {
  if (Date.now() >= deadline) throw new Error("timeout waiting for queued proposals");
}
const last = queued();
const first = last - size;
const proposals = Array.from({ length: Number(last - first) }, (_, index) => {
  const [, address] = readContract(
    {
      address: proposalManager,
      functionName: "proposals",
      abi: proposalManagerAbi,
      args: [account, first + BigInt(index)],
    },
    network,
  );
  return { market: address };
});
if (market !== undefined) {
  const expected = `exa${market === "ETH" ? "WETH" : market}`;
  const markets = proposals
    .map(({ market: address }) => readContract({ address, functionName: "symbol", abi: erc20Abi }, network))
    .join(", ");
  if (markets !== expected) throw new Error(`expected ${expected} proposal, got [${markets}]`);
}
const [proposed] = anvil(
  "eth_getLogs",
  [
    {
      address: proposalManager,
      fromBlock: "0x0",
      topics: encodeEventTopics({ abi: proposalManagerAbi, eventName: "Proposed", args: { account, nonce: first } }),
    },
  ],
  network,
);
if (!proposed?.blockNumber) throw new Error("missing proposed event");
const fromBlock = toHex(hexToBigInt(proposed.blockNumber) + 1n);
const executed = () =>
  readContract(
    { address: proposalManager, functionName: "nonces", abi: proposalManagerAbi, args: [account] },
    network,
  ) >= last;

if (!executed()) anvil("anvil_mine", [1, Number(proposalDelay) + (max ? 86_400 : 0)], network);
for (const deadline = Date.now() + 60_000; !executed(); ) {
  if (Date.now() >= deadline) throw new Error("timeout waiting for proposals");
}
const toBlock = anvil("eth_blockNumber", [], network);
seen[key] = Number(last);
let assets = 0n;
let redeemed: string | undefined;
if (max) {
  const withdraw = toEventSelector(getAbiItem({ abi: marketAbi, name: "Withdraw" }));
  for (const { market: address } of proposals) {
    const shares = readContract({ address, functionName: "balanceOf", abi: erc20Abi, args: [account] }, network);
    if (shares !== 0n) throw new Error(`expected no shares left in ${address}, got ${shares}`);
    const decimals = readContract({ address, functionName: "decimals", abi: erc20Abi }, network);
    for (const log of anvil(
      "eth_getLogs",
      [{ address, fromBlock, toBlock, topics: [withdraw, null, null, pad(account)] }],
      network,
    )) {
      const { args } = decodeEventLog({ abi: marketAbi, eventName: "Withdraw", data: log.data, topics: log.topics });
      const scale = 10n ** BigInt(Math.max(decimals - 8, 0));
      assets += args.assets;
      redeemed = formatUnits(((args.assets + scale / 2n) / scale) * scale, decimals);
      output.redeemed = redeemed;
      output.shares = formatUnits(((args.shares + scale / 2n) / scale) * scale, decimals);
    }
  }
}
const transfer = toEventSelector(getAbiItem({ abi: erc20Abi, name: "Transfer" }));
const logs = anvil("eth_getLogs", [{ fromBlock, toBlock, topics: [transfer, null, pad(account)] }], network);
if (
  assetOut !== undefined &&
  !logs.some(({ address }) => readContract({ address, functionName: "symbol", abi: erc20Abi }, network) === assetOut)
) {
  throw new Error(`expected ${assetOut} transfer to ${account}`);
}
for (const log of logs) {
  const decimals = readContract({ address: log.address, functionName: "decimals", abi: erc20Abi }, network);
  activity(log.address, account, Number(BigInt(log.data)) / 10 ** decimals, undefined, remote);
}
const to =
  receiver ??
  (beneficiary && slice(keccak256(toBytes(JSON.stringify(JSON.parse(beneficiary)))), 12)) ??
  (manteca && slice(keccak256(toBytes(`manteca:${account.slice(2)}`)), 12));
if (to) {
  const eth = proposals.every(({ market: address }) => address === marketWETHAddress);
  const received = eth
    ? hexToBigInt(anvil("eth_getBalance", [to, toBlock], network)) -
      hexToBigInt(anvil("eth_getBalance", [to, proposed.blockNumber], network))
    : anvil(
        "eth_getLogs",
        [{ address: usdcAddress, fromBlock, toBlock, topics: [transfer, null, pad(to)] }],
        network,
      ).reduce((total, { data }) => total + BigInt(data), 0n);
  const decimals = eth ? 18 : 6;
  const withdrawn = formatUnits(received, decimals);
  if (max ? received !== assets : withdrawn !== amount) {
    const expected = max ? formatUnits(assets, decimals) : amount;
    throw new Error(
      `expected ${expected} ${eth ? "eth" : "usdc"} to ${receiver ?? beneficiary ?? to}, got ${withdrawn}`,
    );
  }
  output.sent = redeemed ?? withdrawn;
}
