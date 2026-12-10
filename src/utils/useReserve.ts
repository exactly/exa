import { useState } from "react";

import { ceil, trim } from "./precision";

import type { Token } from "@lifi/sdk";

export default function useReserve(
  token: Token | undefined,
  balance: bigint,
  requested: bigint,
  whole: boolean,
  route: string,
) {
  const [kept, setKept] = useState<{ amount: bigint; route: string }>();
  const fee = kept?.route === route ? kept.amount : 0n;
  function reserve(amount: bigint) {
    if (!token || amount >= balance || (amount <= fee && fee < balance)) return;
    const rounded = ceil(amount, token);
    setKept({ amount: rounded < balance ? rounded : amount, route });
  }
  function reset() {
    setKept(undefined);
  }
  const reserved = whole && fee < requested ? fee : 0n;
  return {
    amount: reserved > 0n && token ? trim(requested - reserved, token.decimals) : requested,
    reserved,
    reserve,
    reset,
  };
}
