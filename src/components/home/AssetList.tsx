import React from "react";
import { useTranslation } from "react-i18next";

import { chains } from "@exactly/common/generated/chain";
import { WAD } from "@exactly/lib";

import AssetSection from "./AssetSection";
import MarketRow from "./MarketRow";
import { useNetworkMarkets } from "../../utils/useDeposits";
import { cardNetworks } from "../../utils/useReceiveNetworks";
import Rate from "../shared/Rate";

export default function AssetList({ cardOnly = false, titled = false }: { cardOnly?: boolean; titled?: boolean }) {
  const { t } = useTranslation();
  const { markets, rates } = useNetworkMarkets();
  const rows = [...markets]
    .flatMap(([chainId, network = []]) =>
      network.map((market) => ({
        ...market,
        chainId,
        rate:
          market.reserveFactor >= WAD
            ? undefined
            : rates.get(chainId)?.find(({ market: address }) => address === market.market)?.rate,
        symbol: market.symbol.slice(3) === "WETH" ? "ETH" : market.symbol.slice(3),
        usdValue: Number((market.floatingDepositAssets * market.usdPrice) / BigInt(10 ** market.decimals)) / 1e18,
      })),
    )
    .filter(
      (market) =>
        !market.nonCollateral &&
        (market.floatingDepositAssets > 0n || (!market.isFrozen && market.reserveFactor < WAD)),
    )
    .sort((a, b) => b.usdValue - a.usdValue);

  const renderRow = (market: (typeof rows)[number]) => (
    <MarketRow
      key={`${market.chainId}:${market.market}`}
      asset={market.asset}
      chainId={market.chainId}
      decimals={market.decimals}
      floatingDepositAssets={market.floatingDepositAssets}
      market={market.market}
      symbol={market.symbol}
      value={market.usdValue}
    >
      {market.rate === undefined ? null : <Rate compact rate={market.rate} />}
    </MarketRow>
  );
  const card = rows.filter(({ chainId }) => cardNetworks.has(chainId));
  const earning = cardOnly ? [] : rows.filter(({ chainId }) => !cardNetworks.has(chainId));

  return (
    <>
      {card.length > 0 && (
        <AssetSection
          title={titled ? t("Collateral assets") : undefined}
          description={t(
            "Used for payments with your Exa Card. They serve as collateral, earn yield and increase your credit limit.",
          )}
        >
          {card.map((market) => renderRow(market))}
        </AssetSection>
      )}
      {earning.length > 0 && (
        <AssetSection
          title={t("Earning yield")}
          description={t("Deposits on {{network}} earn yield. They are not used for your Exa Card.", {
            network: [...new Set(earning.map(({ chainId }) => chains.get(chainId)?.name))].join(", "),
          })}
        >
          {earning.map((market) => renderRow(market))}
        </AssetSection>
      )}
    </>
  );
}
