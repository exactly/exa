import { queryOptions, skipToken } from "@tanstack/react-query";
import { readContract } from "@wagmi/core/actions";

import chain, { appPreviewerAbi, appPreviewerCode, chains } from "@exactly/common/generated/chain";

import exaConfig from "./wagmi/exa";

import type { Address } from "viem";

export default function exaOptions(address: Address | undefined) {
  return queryOptions({
    queryKey: ["exa", address],
    queryFn: address
      ? async () => {
          const found = await Promise.all(
            [...new Set([chain.id, ...chains.keys()])].map((chainId) =>
              readContract(exaConfig, {
                chainId,
                abi: appPreviewerAbi,
                functionName: "isExaAccount",
                code: appPreviewerCode,
                args: [address],
              }).catch(() => false),
            ),
          );
          return found.includes(true);
        }
      : skipToken,
    staleTime: (query) => (query.state.data ? Infinity : 0),
    gcTime: Infinity,
  });
}
