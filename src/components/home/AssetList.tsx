import React from "react";
import { useTranslation } from "react-i18next";

import { useRouter } from "expo-router";

import { YStack } from "tamagui";

import { WAD } from "@exactly/lib";

import AssetSection from "./AssetSection";
import MarketRow from "./MarketRow";
import { useNetworkMarkets } from "../../utils/useDeposits";
import useMove from "../../utils/useMove";
import { cardNetworks } from "../../utils/useReceiveNetworks";
import Rate from "../shared/Rate";
import Text from "../shared/Text";

export default function AssetList({ titled = false }: { titled?: boolean }) {
  const { t } = useTranslation();
  const router = useRouter();
  const { markets, rates } = useNetworkMarkets();
  const { source, status } = useMove();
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
    );

  if (rows.length === 0) return null;
  const tagged =
    status !== undefined && rows.some(({ chainId, usdValue }) => !cardNetworks.has(chainId) && usdValue >= 1);

  return (
    <AssetSection
      title={titled ? t("Collateral assets") : undefined}
      description={
        tagged
          ? t("They serve as collateral and earn yield. Assets marked Exa Card back your card.")
          : t(
              "Used for payments with your Exa Card. They serve as collateral, earn yield and increase your credit limit.",
            )
      }
    >
      {rows
        .sort((a, b) => b.usdValue - a.usdValue)
        .map((market) => (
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
            <YStack alignItems="flex-end" gap="s1">
              {market.rate === undefined ? null : <Rate compact rate={market.rate} />}
              {tagged && market.usdValue >= 1 && (
                <Text
                  caption
                  color={cardNetworks.has(market.chainId) ? "uiBrandSecondary" : "uiNeutralSecondary"}
                  textAlign="right"
                >
                  {cardNetworks.has(market.chainId) ? t("Exa Card") : t("Not on card yet")}
                </Text>
              )}
              {status === "idle" && source?.chainId === market.chainId && source.market === market.market && (
                <Text
                  caption
                  emphasized
                  color="interactiveBaseBrandDefault"
                  textAlign="right"
                  cursor="pointer"
                  onPress={() => {
                    router.push({ pathname: "/(main)/(home)", params: { move: "true" } });
                  }}
                >
                  {t("Use with Exa Card")}
                </Text>
              )}
            </YStack>
          </MarketRow>
        ))}
    </AssetSection>
  );
}
