import React from "react";
import { useTranslation } from "react-i18next";

import { selectionAsync } from "expo-haptics";
import { useRouter } from "expo-router";

import { getTokens, XStack, YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import { ChevronRight } from "../../generated/icons/ChevronRight";
import { getTokenLogoURI } from "../../utils/assetLogos";
import { selectBalance } from "../../utils/isProcessing";
import reportError from "../../utils/reportError";
import Amount from "../shared/Amount";
import AssetLogo from "../shared/AssetLogo";
import Skeleton from "../shared/Skeleton";
import Text from "../shared/Text";

import type { ActivityItem } from "../../utils/queryClient";
import type { PortfolioAsset } from "../../utils/usePortfolio";

export default function PortfolioSummary({
  assets,
  averageRate,
  pending,
  totalBalanceUSD,
}: {
  assets: PortfolioAsset[];
  averageRate?: bigint;
  pending: boolean;
  totalBalanceUSD: bigint;
}) {
  const router = useRouter();
  const { data: country } = useQuery({ queryKey: ["user", "country"] });
  const {
    t,
    i18n: { language },
  } = useTranslation();

  const { data: processingBalance } = useQuery<ActivityItem[], Error, number>({
    queryKey: ["activity"],
    enabled: country === "US",
    select: selectBalance,
  });

  const uniqueAssets = assets.filter(
    (asset, index, all) => all.findIndex(({ symbol }) => symbol === asset.symbol) === index,
  );
  const visible = uniqueAssets.slice(0, 3);
  const extra = uniqueAssets.length - 3;

  return (
    <YStack
      gap="s5"
      cursor="pointer"
      group="portfolio"
      onPress={() => {
        selectionAsync().catch(reportError);
        router.navigate("/portfolio");
      }}
    >
      <XStack justifyContent="space-between" alignItems="center" width="100%">
        <Text emphasized headline>
          {t("Portfolio")}
        </Text>
        <XStack alignItems="center" gap="s1" opacity="group-press/portfolio:0.7">
          <Text emphasized subHeadline color="interactiveBaseBrandDefault">
            {t("Manage portfolio")}
          </Text>
          <ChevronRight size={16} color="interactiveBaseBrandDefault" />
        </XStack>
      </XStack>
      <XStack justifyContent="space-between" alignItems="center" width="100%">
        <YStack>
          {pending ? <Skeleton height={40} width={180} /> : <Amount animated amount={Number(totalBalanceUSD) / 1e18} />}
          {country === "US" && processingBalance ? (
            <XStack
              borderWidth={1}
              borderColor="borderNeutralSoft"
              borderRadius="r_0"
              padding="s3"
              cursor="pointer"
              hitSlop={20}
              onPress={() => {
                router.navigate("/activity");
              }}
              gap="s2"
              alignItems="center"
            >
              <Text emphasized subHeadline secondary>
                {t("Processing balance {{amount}}", {
                  amount: `$${processingBalance.toLocaleString(language, { style: "decimal", minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
                })}
              </Text>
              <ChevronRight size={16} color="uiNeutralSecondary" />
            </XStack>
          ) : pending || averageRate === undefined ? null : (
            <Text emphasized subHeadline color="interactiveBaseBrandDefault">
              {t("{{rate}} APR", {
                rate: (Number(averageRate) / 1e18).toLocaleString(language, {
                  style: "percent",
                  minimumFractionDigits: 0,
                  maximumFractionDigits: 2,
                }),
              })}
            </Text>
          )}
        </YStack>
        {visible.length > 0 && (
          <XStack alignItems="center">
            {visible.map((asset, index) => (
              <XStack
                key={asset.type === "protocol" ? asset.market : `${asset.chainId}:${asset.address}`}
                marginLeft={index ? -getTokens().space.s3.val : 0}
                zIndex={visible.length - index}
                borderRadius="r_0"
                borderWidth="s1"
                borderColor="backgroundSoft"
              >
                <AssetLogo
                  chainId={asset.chainId}
                  symbol={asset.symbol}
                  uri={
                    asset.type === "external"
                      ? asset.logoURI
                      : (getTokenLogoURI([], asset.symbol, asset.chainId) ?? asset.logoURI)
                  }
                  width={32}
                  height={32}
                />
              </XStack>
            ))}
            {extra > 0 && (
              <Text emphasized footnote secondary marginLeft="s2">
                +{extra}
              </Text>
            )}
          </XStack>
        )}
      </XStack>
    </YStack>
  );
}
