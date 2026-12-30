import { decodeEventLog, encodeEventTopics, isAddressEqual } from "viem";

import { proposalManagerAddress } from "@exactly/common/generated/chain";
import { proposalManagerAbi } from "@exactly/common/generated/hooks";

import type { Address, Hex } from "viem";

const [topic] = encodeEventTopics({ abi: proposalManagerAbi, eventName: "Proposed" });

export default function decodeProposal(
  receipt: { blockNumber: bigint; logs: readonly { address: Address; data: Hex; topics: readonly Hex[] }[] },
  account: Address,
  manager: Address | undefined,
) {
  return receipt.logs
    .flatMap(({ address: proposalManager, data, topics: [signature, ...rest] }) => {
      if (
        signature !== topic ||
        ![manager, proposalManagerAddress].some((trusted) => trusted && isAddressEqual(proposalManager, trusted))
      ) {
        return [];
      }
      try {
        return [
          {
            ...decodeEventLog({ abi: proposalManagerAbi, eventName: "Proposed", data, topics: [signature, ...rest] })
              .args,
            proposalManager,
            since: receipt.blockNumber,
          },
        ];
      } catch {
        return [];
      }
    })
    .find((proposal) => isAddressEqual(proposal.account, account));
}
