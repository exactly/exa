import {
  encodeEventTopics,
  erc20Abi,
  erc4626Abi,
  formatUnits,
  keccak256,
  pad,
  slice,
  toBytes,
  toFunctionSelector,
  zeroAddress,
  type Address,
} from "viem";
import { getAbiItem, isAddress, isHex, toEventSelector } from "viem/utils";

import {
  appPreviewerAbi,
  appPreviewerCode,
  exaPluginAbi,
  marketUSDCAddress,
  proposalManagerAbi,
  upgradeableModularAccountAbi,
  usdcAddress,
} from "@exactly/common/generated/chain";

import anvil, { readContract } from "../anvil";
import { activity, block } from "../server";

declare const account: string | undefined;
declare const amount: string | undefined;
declare const assetOut: string | undefined;
declare const beneficiary: string | undefined;
declare const count: string | undefined;
declare const market: string | undefined;
declare const manteca: string | undefined;
declare const max: string | undefined;
declare const output: { sent?: string };
declare const receiver: string | undefined;

if (!account || !isHex(account)) throw new Error("bad account");
if (count !== undefined && !(Number.isSafeInteger(Number(count)) && Number(count) > 0)) throw new Error("bad count");
if (receiver !== undefined && !isAddress(receiver)) throw new Error("bad receiver");
if ((receiver ?? beneficiary ?? manteca) !== undefined && !amount && !max) throw new Error("bad amount");

const { plugin } = readContract({
  address: account,
  functionName: "getExecutionFunctionConfig",
  args: [toFunctionSelector(getAbiItem({ abi: exaPluginAbi, name: "collectDebit" }))],
  abi: upgradeableModularAccountAbi,
});
if (plugin === zeroAddress) throw new Error("no plugin");
const proposalManager = readContract({ address: plugin, functionName: "proposalManager", abi: exaPluginAbi });
const proposalDelay = readContract({ address: proposalManager, functionName: "delay", abi: proposalManagerAbi });
let proposals = pending(account);
for (const deadline = Date.now() + 30_000; proposals.length < Number(count ?? "1"); proposals = pending(account)) {
  if (Date.now() >= deadline) throw new Error("timeout waiting for queued proposals");
}
if (market !== undefined) {
  const expected = `exa${market === "ETH" ? "WETH" : market}`;
  const markets = proposals
    .map(({ market: address }) => readContract({ address, functionName: "symbol", abi: erc20Abi }))
    .join(", ");
  if (markets !== expected) throw new Error(`expected ${expected} proposal, got [${markets}]`);
}

const deposit = max
  ? readContract({
      address: marketUSDCAddress,
      functionName: "convertToAssets",
      abi: erc4626Abi,
      args: [readContract({ address: marketUSDCAddress, functionName: "balanceOf", abi: erc20Abi, args: [account] })],
    })
  : 0n;
const accrual = max ? 86_400 : 0;
anvil("anvil_mine", [1, Number(proposalDelay) + accrual]);
const { timestamp } = anvil("eth_getBlockByNumber", ["latest", false]);
const fromBlock = anvil("eth_blockNumber", []);
block(account, proposals, proposalManager, Number(timestamp));

const nonceSet = encodeEventTopics({
  abi: proposalManagerAbi,
  eventName: "ProposalNonceSet",
  args: { account, nonce: (proposals[0]?.nonce ?? 0n) + BigInt(proposals.length) },
});
let toBlock = anvil("eth_blockNumber", []);
for (
  const deadline = Date.now() + 30_000;
  anvil("eth_getLogs", [{ address: proposalManager, fromBlock, toBlock, topics: nonceSet }]).length === 0;
  toBlock = anvil("eth_blockNumber", [])
) {
  if (Date.now() >= deadline) throw new Error("timeout waiting for proposals");
}
if (max) {
  for (const { market: address } of proposals) {
    const shares = readContract({ address, functionName: "balanceOf", abi: erc20Abi, args: [account] });
    if (shares !== 0n) throw new Error(`expected no shares left in ${address}, got ${shares}`);
  }
}
const transfer = toEventSelector(getAbiItem({ abi: erc20Abi, name: "Transfer" }));
const logs = anvil("eth_getLogs", [{ fromBlock, toBlock, topics: [transfer, null, pad(account)] }]);
if (
  assetOut !== undefined &&
  !logs.some(({ address }) => readContract({ address, functionName: "symbol", abi: erc20Abi }) === assetOut)
) {
  throw new Error(`expected ${assetOut} transfer to ${account}`);
}
for (const log of logs) {
  const decimals = readContract({ address: log.address, functionName: "decimals", abi: erc20Abi });
  activity(log.address, account, Number(BigInt(log.data)) / 10 ** decimals);
}
const to =
  receiver ??
  (beneficiary && slice(keccak256(toBytes(JSON.stringify(JSON.parse(beneficiary)))), 12)) ??
  (manteca && slice(keccak256(toBytes(`manteca:${account.slice(2)}`)), 12));
if (to) {
  const received = anvil("eth_getLogs", [
    { address: usdcAddress, fromBlock, toBlock, topics: [transfer, null, pad(to)] },
  ]).reduce((total, { data }) => total + BigInt(data), 0n);
  const withdrawn = formatUnits(received, 6);
  if (max ? received < deposit : withdrawn !== amount) {
    const expected = max ? `at least ${formatUnits(deposit, 6)}` : amount;
    throw new Error(`expected ${expected} usdc to ${receiver ?? beneficiary ?? to}, got ${withdrawn}`);
  }
  output.sent = withdrawn;
}

function pending(address: Address) {
  return readContract({
    code: appPreviewerCode,
    functionName: "preview",
    args: [address, [], { auditor: zeroAddress, previewer: zeroAddress, ratePreviewer: zeroAddress }],
    abi: appPreviewerAbi,
  }).wallet.proposals.map(({ nonce, proposal }) => ({ ...proposal, nonce, unlock: 0n }));
}
