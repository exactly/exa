import { queryOptions, skipToken } from "@tanstack/react-query";
import { readContract } from "@wagmi/core/actions";

import { appPreviewerAbi, appPreviewerCode, chains } from "@exactly/common/generated/chain";

import exaConfig from "./wagmi/exa";

import type { Address } from "viem";

export default function exaOptions(address: Address | undefined) {
  return queryOptions({
    queryKey: ["exa", address],
    queryFn: address
      ? async () => {
          const results = await Promise.allSettled(
            Object.values(chains)
              .filter(({ startBlock }) => startBlock !== undefined)
              .map(({ id: chainId }) =>
                readContract(exaConfig, {
                  chainId,
                  abi: appPreviewerAbi,
                  functionName: "isExaAccount",
                  code: appPreviewerCode,
                  args: [address],
                }),
              ),
          );
          if (results.some((result) => result.status === "fulfilled" && result.value)) return true;
          const failure = results.find((result) => result.status === "rejected");
          if (failure) throw failure.reason;
          return false;
        }
      : skipToken,
    staleTime: (query) => (query.state.data ? Infinity : 0),
    gcTime: Infinity,
    retry: 2,
    meta: { warnError: () => true },
  });
}
