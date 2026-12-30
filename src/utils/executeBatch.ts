import { encodeFunctionData, type Address, type Hex } from "viem";

import { upgradeableModularAccountAbi } from "@exactly/common/generated/hooks";

export default function executeBatch(calls: readonly { data?: Hex; to: Address; value?: bigint }[]) {
  return encodeFunctionData({
    abi: upgradeableModularAccountAbi,
    functionName: "executeBatch",
    args: [calls.map(({ to, data = "0x", value = 0n }) => ({ target: to, value, data }))],
  });
}
