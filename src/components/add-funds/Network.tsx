import React, { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { Redirect, useLocalSearchParams, useRouter } from "expo-router";

import { getTokens, ScrollView, XStack, YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";
import { optimism } from "viem/chains";

import chain, { chains } from "@exactly/common/generated/chain";

import AddFundsOption from "./AddFundsOption";
import ReceiveGuideSheet from "./ReceiveGuideSheet";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import { presentArticle } from "../../utils/intercom";
import { lifiTokensOptions, tokenCorrelation } from "../../utils/lifi";
import networkNames from "../../utils/networkNames";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import useAllowlists from "../../utils/useAllowlists";
import useBack from "../../utils/useBack";
import { useNetworkMarkets } from "../../utils/useDeposits";
import useInsets from "../../utils/useInsets";
import useIsBusiness from "../../utils/useIsBusiness";
import useMarkets from "../../utils/useMarkets";
import useReceiveNetworks, { useCardNetworks } from "../../utils/useReceiveNetworks";
import ChainLogo from "../shared/ChainLogo";
import IconButton from "../shared/IconButton";
import SafeView from "../shared/SafeView";
import Skeleton from "../shared/Skeleton";
import Text from "../shared/Text";
import View from "../shared/View";

import type { CardDetails } from "../../utils/server";

export default function Network() {
  const business = useIsBusiness();
  const router = useRouter();
  const back = useBack();
  const insets = useInsets();
  const { t } = useTranslation();
  const { asset: assetParameter } = useLocalSearchParams();
  const asset = typeof assetParameter === "string" ? assetParameter : "";
  const [pending, setPending] = useState<{
    chainId: number;
    symbol: string;
    variant: "bridge" | "bridgeSwap" | "swap";
  }>();
  const { data: tokens } = useQuery(lifiTokensOptions);
  const { data: card } = useQuery<CardDetails>({ queryKey: ["card", "details"] });
  const { data: bridgeAcknowledged } = useQuery<boolean>({ queryKey: ["settings", "bridge-needed-shown"] });
  const { data: swapAcknowledged } = useQuery<boolean>({ queryKey: ["settings", "swap-needed-shown"] });
  const { data: bridgeSwapAcknowledged } = useQuery<boolean>({ queryKey: ["settings", "bridge-swap-needed-shown"] });
  const { supportedAssets, isPending } = useMarkets();
  const allowlists = useAllowlists();
  const { markets: networkMarkets, loading } = useNetworkMarkets();
  const matches = useMemo(() => {
    const matched = new Map<number, string>();
    for (const token of tokens ?? []) {
      const correlated =
        token.symbol in tokenCorrelation ? tokenCorrelation[token.symbol as keyof typeof tokenCorrelation] : undefined;
      if (token.symbol !== asset && correlated !== asset) continue;
      const allowed = allowlists[String(token.chainId)];
      if (!allowed?.has(token.address.toLowerCase())) continue;
      if (token.symbol === asset || !matched.has(token.chainId)) matched.set(token.chainId, token.symbol);
    }
    return matched;
  }, [tokens, allowlists, asset]);
  const remotes = useMemo(
    () =>
      new Set(
        [...networkMarkets].flatMap(([id, markets]) =>
          id !== chain.id &&
          markets?.some(
            ({ isFrozen, nonCollateral, symbol }) =>
              !isFrozen &&
              !nonCollateral &&
              symbol !== "exaDAI" &&
              (symbol === "exaWETH" ? "ETH" : symbol.slice(3)) === asset,
          )
            ? [id]
            : [],
        ),
      ),
    [networkMarkets, asset],
  );
  const others = useMemo(() => new Set([...matches.keys()].filter((id) => !remotes.has(id))), [matches, remotes]);
  const { networks: deployable } = useReceiveNetworks(others);
  const { networks: cards, isPending: checking } = useCardNetworks();
  if (!asset) return <Redirect href="/add-funds/assets" />;
  const collateral = supportedAssets.includes(asset);
  const receivable = isPending || !tokens || collateral || matches.has(chain.id);
  const usable = [...chains.values()].filter(({ id }) =>
    id === chain.id ? collateral : remotes.has(id) && cards.has(id),
  );
  const native = usable.length > 0 ? usable : receivable ? [chain] : [];
  const names = networkNames(
    t,
    native.map(({ name }) => name),
  );
  const receiving = usable.length > 0 && receivable && !usable.some(({ id }) => id === chain.id) ? [chain] : [];
  const listed = [...receiving, ...deployable];
  const settled = !isPending && !checking && [...cards].every((id) => id === chain.id || !loading.has(id));
  function navigate(chainId: number, symbol: string, variant?: "bridge" | "bridgeSwap" | "swap") {
    const target = variant === "bridge" ? { target: names } : {};
    router.navigate({
      pathname: "/add-funds/add-crypto",
      params:
        chainId === chain.id ? { asset, symbol, ...target } : { asset, chainId: String(chainId), symbol, ...target },
    });
  }
  function selectNetwork(chainId: number) {
    const supported = isPending || supportedAssets.includes(asset);
    const usableHere = chainId === chain.id ? supported : remotes.has(chainId) && cards.has(chainId);
    const symbol = usableHere && (chainId === chain.id || asset === "ETH") ? asset : (matches.get(chainId) ?? asset);
    const variant = usableHere
      ? undefined
      : usable.length > 0
        ? "bridge"
        : chainId === chain.id
          ? "swap"
          : "bridgeSwap";
    const acknowledged = { bridge: bridgeAcknowledged, bridgeSwap: bridgeSwapAcknowledged, swap: swapAcknowledged };
    if (variant && !acknowledged[variant]) {
      setPending({ chainId, symbol, variant });
      return;
    }
    navigate(chainId, symbol, variant);
  }
  return (
    <SafeView fullScreen backgroundColor="backgroundMild" paddingBottom="s0">
      <View gap="s6" fullScreen padded paddingBottom="s0">
        <XStack gap="s3_5" justifyContent="space-between" alignItems="center">
          <IconButton
            icon={ArrowLeft}
            aria-label={t("Back")}
            onBack={() => {
              back(() => {
                router.replace("/add-funds/assets");
              });
            }}
          />
          <Text emphasized subHeadline primary>
            {t("Select network")}
          </Text>
          <IconButton
            icon={CircleHelp}
            aria-label={t("Help")}
            onPress={() => {
              presentArticle(business ? "18925786" : "8950801").catch(reportError);
            }}
          />
        </XStack>
        <ScrollView
          flex={1}
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{ paddingBottom: insets.bottom + getTokens().space.s4.val }}
        >
          <YStack gap="s7">
            {!settled && (
              <YStack gap="s4">
                <Skeleton height={20} width={160} />
                <Skeleton height={56} width="100%" />
              </YStack>
            )}
            {settled && native.length > 0 && (
              <YStack gap="s4">
                <YStack gap="s2">
                  <Text emphasized primary headline>
                    {usable.length > 0 ? t("Exa Card networks") : t("Native network")}
                  </Text>
                  <Text footnote secondary>
                    {t(
                      usable.length > 0
                        ? card === null
                          ? "Deposit {{asset}} on {{chain}} to activate your Exa Card."
                          : "{{asset}} on {{chain}} can be used with your Exa Card. It serves as collateral, earns yield and increases your credit limit."
                        : "{{asset}} on {{chain}} can’t be used with your Exa Card. Once it arrives, swap it in-app to a collateral asset.",
                      { asset, chain: names },
                    )}
                  </Text>
                </YStack>
                <YStack gap="s3_5">
                  {native.map(({ id, name }) => (
                    <AddFundsOption
                      key={id}
                      icon={<ChainLogo chainId={id} size={24} />}
                      title={id === optimism.id ? "Optimism" : name}
                      subtitle={id === optimism.id ? optimism.name : undefined}
                      badge={t("Recommended")}
                      onPress={() => selectNetwork(id)}
                    />
                  ))}
                </YStack>
              </YStack>
            )}
            {settled && listed.length > 0 && (
              <YStack gap="s4">
                <YStack gap="s2">
                  <Text emphasized primary headline>
                    {t("Other networks")}
                  </Text>
                  <Text footnote secondary>
                    {t(
                      usable.length > 0
                        ? "{{asset}} on these networks can’t be used with your Exa Card. Once it arrives, bridge it in-app to {{chain}}."
                        : "{{asset}} on these networks can’t be used with your Exa Card. Once it arrives, bridge it in-app to {{chain}} and swap it to a collateral asset.",
                      { asset, chain: usable.length > 0 ? names : chain.name },
                    )}
                  </Text>
                </YStack>
                <YStack gap="s3_5">
                  {listed.map((c) => (
                    <AddFundsOption
                      key={c.id}
                      icon={<ChainLogo chainId={c.id} size={24} />}
                      title={c.id === optimism.id ? "Optimism" : c.name}
                      subtitle={c.id === optimism.id ? optimism.name : undefined}
                      onPress={() => selectNetwork(c.id)}
                    />
                  ))}
                </YStack>
              </YStack>
            )}
          </YStack>
        </ScrollView>
        <ReceiveGuideSheet
          open={pending !== undefined}
          variant={pending?.variant ?? "bridge"}
          asset={asset}
          symbol={pending?.symbol ?? asset}
          target={usable.length > 0 ? names : chain.name}
          chainId={pending && pending.chainId !== chain.id ? pending.chainId : undefined}
          network={
            pending?.chainId === chain.id ? chain.name : (listed.find((c) => c.id === pending?.chainId)?.name ?? "")
          }
          onClose={() => setPending(undefined)}
          onContinue={(hide) => {
            if (pending) {
              if (hide) queryClient.setQueryData(["settings", settingsKeys[pending.variant]], true);
              navigate(pending.chainId, pending.symbol, pending.variant);
            }
            setPending(undefined);
          }}
        />
      </View>
    </SafeView>
  );
}

const settingsKeys = {
  bridge: "bridge-needed-shown",
  bridgeSwap: "bridge-swap-needed-shown",
  swap: "swap-needed-shown",
};
