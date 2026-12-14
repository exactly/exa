import { useId, useState } from "react";

import { queryOptions, skipToken, useQuery } from "@tanstack/react-query";
import { useSendCalls } from "wagmi";

import chain from "@exactly/common/generated/chain";

import { flowStep, type Flow } from "./flow";
import queryClient from "./queryClient";
import exa from "./wagmi/exa";
import waitForCalls, { UO_MAGIC_ID } from "./waitForCalls";

import type { Spend } from "./lifi";
import type { Address, Hex } from "viem";

export default function useSend(
  chainId: number,
  { flow, key, spend }: { flow?: Flow; key?: readonly unknown[]; spend?: Spend } = {},
) {
  const mountId = useId();
  const queryKey = ["send", chainId, ...(key ?? [mountId])];
  const { data: submitted } = useQuery<null | string>({ queryKey, queryFn: skipToken });
  const [bundle, setBundle] = useState(submitted);
  if (submitted && submitted !== bundle) setBundle(submitted);
  const status = useQuery(statusOptions(bundle));
  const { mutateAsync } = useSendCalls();
  async function sendCalls(
    calls: readonly { data?: Hex; to: Address; value?: bigint }[],
    { onFailure, onSent }: { onFailure?: (id: string) => void; onSent?: (id: string) => void } = {},
  ) {
    let id = queryClient.getQueryData<null | string>(queryKey);
    if (!id) {
      setBundle(null);
      ({ id } = await mutateAsync({
        chainId,
        calls,
        capabilities: { ...(flow && { flow: flow.traceId }), ...(spend && { spend }) },
      }));
      setBundle(id);
      queryClient.setQueryData(queryKey, id);
      onSent?.(id);
    }
    return flowStep(flow, "wallet.receipt", async () => {
      const result = await queryClient.fetchQuery(statusOptions(id));
      if (result.status !== "success") {
        onFailure?.(id);
        throw new Error("failed to send");
      }
      return result.receipts?.[0];
    });
  }
  const ownerSent = bundle ? chainId !== chain.id && !bundle.endsWith(UO_MAGIC_ID.slice(2)) : undefined;
  return { sendCalls, submitted, status, queryKey, ownerSent };
}

function statusOptions(id?: null | string) {
  return queryOptions({
    queryKey: ["send", "status", id],
    queryFn: id
      ? async () => {
          const result = await waitForCalls(exa, id);
          queryClient.setQueriesData({ queryKey: ["send"], predicate: ({ state }) => state.data === id }, null);
          return result;
        }
      : skipToken,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
}
