import { useCallback } from "react";

import { useQueries, useQuery, type UseQueryResult } from "@tanstack/react-query";
import { safeParse } from "valibot";

import { Address } from "@exactly/common/validation";

import create3Options from "./create3Options";
import exaOptions from "./exaOptions";
import useAccount from "./useAccount";

export default function useDestinations(receiver: unknown, chainIds: number[]) {
  const { address } = useAccount();
  const account = safeParse(Address, receiver);
  const own = account.success && account.output.toLowerCase() === address?.toLowerCase();
  const enabled = !own && chainIds.length > 0;
  const {
    data: isExa,
    isError,
    isPending: isExaPending,
  } = useQuery({ ...exaOptions(account.success ? account.output : undefined), enabled });
  const lookup = enabled && account.success && isExaPending;
  const { unsupported, isPending } = useQueries({
    queries: own || isExa || isError ? chainIds.map((chainId) => create3Options(chainId)) : [],
    combine: useCallback(
      (results: UseQueryResult<boolean>[]) => ({
        unsupported: chainIds.slice(0, results.length).filter((_, index) => !results[index]?.data),
        isPending: results.some((result) => result.isPending),
      }),
      [chainIds],
    ),
  });
  return { unsupported: lookup ? chainIds : unsupported, isLoading: chainIds.length > 0 && (lookup || isPending) };
}
