import React from "react";
import { Trans, useTranslation } from "react-i18next";
import { FadeIn, FadeOut } from "react-native-reanimated";

import { useLocalSearchParams, useRouter } from "expo-router";

import { ScrollView, XStack, YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import AssetList from "./AssetList";
import DepositsAlert from "./DepositsAlert";
import ExternalAssets from "./ExternalAssets";
import Stocks from "./Stocks";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { BriefcaseBusiness } from "../../generated/icons/BriefcaseBusiness";
import { ChartNoAxesCombined } from "../../generated/icons/ChartNoAxesCombined";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import { ShieldCheck } from "../../generated/icons/ShieldCheck";
import { revalidateUnsupported } from "../../utils/deployedOptions";
import { presentArticle } from "../../utils/intercom";
import { balancesOptions, isStock } from "../../utils/lifi";
import { refreshNetworks } from "../../utils/networkOptions";
import openBrowser from "../../utils/openBrowser";
import reportError from "../../utils/reportError";
import useAccount from "../../utils/useAccount";
import useAllowlists from "../../utils/useAllowlists";
import useBack from "../../utils/useBack";
import useDeposits from "../../utils/useDeposits";
import useInsets from "../../utils/useInsets";
import usePortfolio from "../../utils/usePortfolio";
import Amount from "../shared/Amount";
import AnimatedView from "../shared/AnimatedView";
import IconButton from "../shared/IconButton";
import Rate from "../shared/Rate";
import RefreshControl from "../shared/RefreshControl";
import SafeView from "../shared/SafeView";
import Skeleton from "../shared/Skeleton";
import Tabs from "../shared/Tabs";
import Text from "../shared/Text";
import View from "../shared/View";

import type { PortfolioAsset } from "../../utils/usePortfolio";

export default function Portfolio() {
  const { address } = useAccount();
  const deposits = useDeposits();
  const { averageRate, collateralUSD, totalBalanceUSD, allAssets, isPending } = usePortfolio({
    deposits: deposits.data,
  });
  const allowlists = useAllowlists();
  const router = useRouter();
  const back = useBack();
  const insets = useInsets();
  const { t } = useTranslation();
  const { tab: selected } = useLocalSearchParams();
  const tab = selected === "collateral" || selected === "stocks" ? selected : "all";

  const { refetch: refetchBalances, isFetching: isBalancesFetching } = useQuery(balancesOptions(address));

  const stocks = allAssets.flatMap<PortfolioAsset>((asset) => {
    if (asset.type === "external") return isStock(allowlists, asset) ? [asset] : [];
    if (tab !== "stocks" || !isStock(allowlists, { address: asset.asset, chainId: asset.chainId })) return [];
    return [
      {
        ...asset,
        usdValue: Number((asset.floatingDepositAssets * asset.displayPrice) / BigInt(10 ** asset.decimals)) / 1e18,
      },
    ];
  });

  return (
    <SafeView fullScreen backgroundColor="backgroundSoft" paddingBottom="s0">
      <View padded flexDirection="row" gap="s3_5" paddingBottom="s4" justifyContent="space-between" alignItems="center">
        <IconButton
          icon={ArrowLeft}
          aria-label={t("Back")}
          onBack={() => {
            back(() => {
              router.dismissTo("/(main)/(home)");
            });
          }}
        />
        <Text emphasized subHeadline color="uiNeutralPrimary">
          {t("Portfolio")}
        </Text>
        <IconButton
          icon={CircleHelp}
          aria-label={t("Help")}
          onPress={() => {
            presentArticle("10985188").catch(reportError);
          }}
        />
      </View>
      <ScrollView
        backgroundColor="backgroundSoft"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ paddingBottom: insets.bottom }}
        refreshControl={
          <RefreshControl
            onRefresh={() =>
              address ? Promise.all([refetchBalances(), revalidateUnsupported(), refreshNetworks()]) : Promise.resolve()
            }
          />
        }
      >
        {deposits.failed.length > 0 && (
          <View paddingHorizontal="s4" paddingTop="s5">
            <DepositsAlert failed={deposits.failed} />
          </View>
        )}
        <YStack paddingTop="s5" gap="s6" alignItems="center">
          {isPending || deposits.isPending ? (
            <YStack key="portfolio-skeleton" gap="s4_5" alignItems="center">
              <Skeleton height={40} width={180} />
              <Skeleton height={20} width={100} />
            </YStack>
          ) : (
            <YStack key="portfolio-balance" gap="s4_5" alignItems="center">
              <Amount
                animated
                amount={
                  {
                    all: Number(totalBalanceUSD) / 1e18,
                    collateral: Number(collateralUSD) / 1e18,
                    stocks: stocks.reduce((sum, asset) => sum + asset.usdValue, 0),
                  }[tab]
                }
              />
              {tab !== "stocks" && averageRate !== undefined ? (
                <AnimatedView entering={FadeIn.duration(200)} exiting={FadeOut.duration(150)}>
                  <Rate
                    rate={averageRate}
                    onPress={() => {
                      presentArticle("12633694").catch(reportError);
                    }}
                  />
                </AnimatedView>
              ) : null}
            </YStack>
          )}
          <Tabs
            items={[
              { key: "all", label: t("All"), Icon: BriefcaseBusiness },
              { key: "collateral", label: t("Collateral"), Icon: ShieldCheck },
              { key: "stocks", label: t("Stocks"), Icon: ChartNoAxesCombined },
            ]}
            value={tab}
            onChange={(value) => {
              router.setParams({ tab: value === "all" ? undefined : value });
            }}
          />
        </YStack>
        {isPending ? (
          <YStack key="list-skeleton" paddingRight="s4" paddingBottom="s4" paddingLeft="s4" paddingTop="s5" gap="s6">
            {Array.from({ length: 4 }, (_, index) => (
              <XStack key={index} alignItems="center" gap="s3_5">
                <Skeleton height={40} width={40} radius="round" />
                <YStack gap="s2" flex={1}>
                  <Skeleton height={15} width={110} />
                  <Skeleton height={12} width={70} />
                </YStack>
                <YStack gap="s2" alignItems="flex-end">
                  <Skeleton height={15} width={70} />
                  <Skeleton height={12} width={40} />
                </YStack>
              </XStack>
            ))}
          </YStack>
        ) : (
          <>
            {tab === "stocks" ? null : <AssetList titled={tab === "all"} />}
            {tab === "collateral" ? null : (
              <Stocks titled={tab === "all"} assets={stocks} pending={isBalancesFetching || deposits.isPending} />
            )}
            {tab === "all" ? (
              <ExternalAssets
                assets={allAssets.filter((asset) =>
                  asset.type === "external" ? !isStock(allowlists, asset) : asset.nonCollateral,
                )}
              />
            ) : null}
          </>
        )}
        {tab === "stocks" ? null : (
          <View padding="s4">
            <Text caption2 color="interactiveOnDisabled">
              <Trans
                i18nKey="Performance is variable, not guaranteed, and powered by <protocol>Exactly Protocol</protocol>. Yields depend on protocol performance and network activity. Past performance does not guarantee future results."
                components={{
                  protocol: (
                    <Text
                      cursor="pointer"
                      caption2
                      color="interactiveOnDisabled"
                      textDecorationLine="underline"
                      aria-label={t("Exactly protocol website")}
                      role="link"
                      onPress={() => {
                        openBrowser(`https://exact.ly/`).catch(reportError);
                      }}
                    />
                  ),
                }}
              />
            </Text>
          </View>
        )}
      </ScrollView>
    </SafeView>
  );
}
