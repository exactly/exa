import { useMemo } from "react";

import chain, { marketUSDCAddress } from "@exactly/common/generated/chain";
import { borrowLimit, max, min, withdrawLimit } from "@exactly/lib";

import { network } from "./networkOptions";
import useAccount from "./useAccount";
import { useNetworkMarkets } from "./useDeposits";

export default function useCardFunds() {
  const { address } = useAccount();
  const { markets } = useNetworkMarkets();
  return useMemo(() => {
    let collateral = 0n;
    let credit = 0n;
    let spending = 0n;
    for (const [chainId, data] of markets) {
      if (!data || data.length === 0) continue;
      const usdc = chainId === chain.id ? marketUSDCAddress : network(chainId).marketUSDC;
      credit += borrowLimit(data, usdc);
      const withdrawable = withdrawLimit(data, usdc);
      let available = 0n;
      for (const {
        decimals,
        floatingAssets,
        floatingBackupBorrowed,
        floatingDebt,
        floatingDepositAssets,
        market,
        nonCollateral,
        usdPrice,
      } of data) {
        if (market.toLowerCase() === usdc.toLowerCase())
          available = floatingAssets - floatingDebt - floatingBackupBorrowed;
        if (nonCollateral || floatingDepositAssets <= 0n) continue;
        collateral += (floatingDepositAssets * usdPrice) / 10n ** BigInt(decimals);
      }
      spending += min(withdrawable, max(available, 0n));
    }
    return { collateral, credit, spending, isPending: !!address && [...markets.values()].includes(undefined) };
  }, [address, markets]);
}
