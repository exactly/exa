import { encodeEventTopics } from "viem";

import { proposalManagerAbi } from "@exactly/common/generated/hooks";

import type { Address, Hex } from "viem";

const [topic] = encodeEventTopics({ abi: proposalManagerAbi, eventName: "Proposed" });

export default function decodeProposal(receipt: {
  blockNumber: bigint;
  logs: readonly { address: Address; topics: readonly Hex[] }[];
}) {
  const log = receipt.logs.find(({ topics }) => topics[0] === topic);
  return log?.topics[2]
    ? { proposalManager: log.address, nonce: BigInt(log.topics[2]), since: receipt.blockNumber }
    : undefined;
}
