import React, { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { Redirect, useLocalSearchParams, useRouter } from "expo-router";

import { getTokens, ScrollView, XStack, YStack } from "tamagui";

import { ChainType } from "@lifi/sdk";
import { useQuery } from "@tanstack/react-query";
import { ContractFunctionExecutionError, ContractFunctionRevertedError, zeroAddress } from "viem";
import { base } from "viem/chains";
import { useReadContract } from "wagmi";

import chain, { alchemyChains, auditorAbi, auditorAddress, firewallAbi } from "@exactly/common/generated/chain";
import { withdrawLimit } from "@exactly/lib";

import NetworkSheet from "./NetworkSheet";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { BriefcaseBusiness } from "../../generated/icons/BriefcaseBusiness";
import { ChartNoAxesCombined } from "../../generated/icons/ChartNoAxesCombined";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import { Clock } from "../../generated/icons/Clock";
import { Ellipsis } from "../../generated/icons/Ellipsis";
import { Search } from "../../generated/icons/Search";
import { TrendingUp } from "../../generated/icons/TrendingUp";
import { isUnsupported, revalidateUnsupported } from "../../utils/deployedOptions";
import { presentArticle } from "../../utils/intercom";
import {
  isSendable,
  isStock,
  lifiChainsOptions,
  lifiTokensOptions,
  networkTokensOptions,
  reachOptions,
  tokenOptions,
} from "../../utils/lifi";
import { marketWETH } from "../../utils/networkOptions";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import useAccount from "../../utils/useAccount";
import useAllowlists from "../../utils/useAllowlists";
import useDeployments from "../../utils/useDeployments";
import { useNetworkMarkets, useWithdrawableDeposits } from "../../utils/useDeposits";
import useDestinations from "../../utils/useDestinations";
import useDraft from "../../utils/useDraft";
import useInsets from "../../utils/useInsets";
import useIsBusiness from "../../utils/useIsBusiness";
import usePortfolio, { type PortfolioAsset } from "../../utils/usePortfolio";
import AssetLogo from "../shared/AssetLogo";
import ChainLogo from "../shared/ChainLogo";
import Chip from "../shared/Chip";
import IconButton from "../shared/IconButton";
import NetworkFilter, { NetworkFilterSheet } from "../shared/NetworkFilter";
import SafeView from "../shared/SafeView";
import SearchInput from "../shared/SearchInput";
import SetupSheet from "../shared/SetupSheet";
import Skeleton from "../shared/Skeleton";
import Text from "../shared/Text";
import UnsupportedSheet from "../shared/UnsupportedSheet";
import View from "../shared/View";

export default function AssetSelection() {
  const business = useIsBusiness();
  const router = useRouter();
  const insets = useInsets();
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const { receiver, ens, chainType, network, filter: selected } = useLocalSearchParams();
  const restored = useDraft("send-funds/asset", (): string => query);
  const [query, setQuery] = useState(restored ?? "");
  const locked = typeof network === "string" ? Number(network) : undefined;
  const filter = locked ?? (selected === "stocks" ? selected : selected ? Number(selected) : undefined);
  function setFilter(value?: "stocks" | number) {
    router.setParams({ filter: value === undefined ? undefined : String(value) });
  }
  const [networks, setNetworks] = useState(false);
  const [unsupported, setUnsupported] = useState<null | { asset: PortfolioAsset; chainName: string }>(null);
  const [reason, setReason] = useState<"network" | "token">("network");
  const [blocked, setBlocked] = useState<null | { compatible: boolean; id: number; name: string }>(null);
  const [setup, setSetup] = useState({ chainId: chain.id, open: false });
  const { address } = useAccount();
  const withdrawable = useWithdrawableDeposits();
  const { markets: networkMarkets } = useNetworkMarkets();
  const { allAssets, isPending, isBalancesPending } = usePortfolio({ deposits: withdrawable });
  const { data: advanced } = useQuery<boolean>({ queryKey: ["settings", "advanced-mode"] });
  const { data: chains } = useQuery(lifiChainsOptions);
  const { data: reach, isError: reachFailed, refetch: refetchReach } = useQuery(reachOptions);
  const allowlists = useAllowlists();
  const search = query.trim().toLowerCase();
  const top = useQuery(lifiTokensOptions);
  const searched = useQuery({
    ...networkTokensOptions(typeof filter === "number" ? filter : undefined),
    enabled: !!advanced && !!search && filter !== "stocks",
  });
  const tokens = (searched.isEnabled ? searched.data : undefined) ?? top.data;
  const {
    isLoading: isTokensLoading,
    isLoadingError: isTokensError,
    refetch: refetchTokens,
  } = searched.isEnabled ? searched : top;

  const { hidden, pending } = useMemo(() => {
    const weth = marketWETH(chain.id);
    const deposited = new Map(
      networkMarkets
        .get(chain.id)
        ?.filter(({ isFrozen }) => !isFrozen)
        .flatMap((market) => [
          [market.asset.toLowerCase(), market] as const,
          ...(market.market === weth ? [[zeroAddress, market] as const] : []),
        ]),
    );
    const assets = allAssets.flatMap((asset) => {
      if (asset.type !== "external" || asset.chainId !== chain.id) return [];
      const market = deposited.get(asset.address.toLowerCase());
      if (!market) return [];
      const { totalFloatingDepositAssets: total, totalFloatingDepositShares: shares } = market;
      return (asset.amount ?? 0n) * (total > 0n ? shares : 1n) >= (total > 0n ? total : 1n)
        ? [{ asset, held: market.floatingDepositShares }]
        : [];
    });
    return {
      hidden: new Set<PortfolioAsset>(assets.map(({ asset }) => asset)),
      pending: assets.map(({ asset: { address: token, amount }, held }) => `${token}:${amount}:${held}`).join(","),
    };
  }, [allAssets, networkMarkets]);
  const { data: fresh = true } = useQuery({
    queryKey: ["deposits", address, pending],
    queryFn: ({ queryKey }) => queryClient.getQueryData(queryKey) === undefined,
    enabled: !advanced && !!pending,
    staleTime: Infinity,
    gcTime: Infinity,
    refetchInterval: ({ state }) => (state.data ? 30_000 : false),
    refetchIntervalInBackground: true,
  });
  const { data: firewall } = useReadContract({
    address: auditorAddress,
    abi: auditorAbi,
    functionName: "firewall",
    query: {
      enabled: !advanced && !!pending,
      retry: false,
      meta: {
        dropError: (error) =>
          error instanceof ContractFunctionExecutionError &&
          error.cause instanceof ContractFunctionRevertedError &&
          (error.cause.raw ?? "0x") === "0x" &&
          (!error.cause.reason || error.cause.reason === "execution reverted"),
      },
    },
  });
  const { data: allowed } = useReadContract({
    address: firewall,
    abi: firewallAbi,
    functionName: "isAllowed",
    args: address ? [address] : undefined,
    query: { enabled: !advanced && !!pending && !!address && !!firewall && firewall !== zeroAddress },
  });
  const waiting = !advanced && !!pending && fresh && !(firewall && firewall !== zeroAddress && allowed === false);

  const crossChainIds = useMemo(
    () => [
      ...new Set(
        allAssets.flatMap((asset) =>
          asset.chainId !== chain.id && alchemyChains.get(asset.chainId)?.smartAccount ? [asset.chainId] : [],
        ),
      ),
    ],
    [allAssets],
  );
  const { deployedChains, pendingChains, deployableChains } = useDeployments(address, crossChainIds);
  const held = useMemo(() => new Set(allAssets.map(({ chainId }) => chainId)), [allAssets]);
  const funded = useMemo(() => {
    const totals = new Map<number, number>();
    for (const asset of allAssets) {
      if (asset.type === "protocol" && asset.usdValue <= 0) continue;
      totals.set(asset.chainId, (totals.get(asset.chainId) ?? 0) + asset.usdValue);
    }
    return totals;
  }, [allAssets]);
  const reached = useMemo(
    () =>
      new Set(
        [chain.id, ...held].flatMap((id) => (id === chain.id || deployedChains.get(id) ? (reach?.[id] ?? []) : [])),
      ),
    [deployedChains, held, reach],
  );
  const remote = useMemo(
    () =>
      [...reached].filter(
        (id) => id !== chain.id && chains?.find((item) => item.id === id)?.chainType === ChainType.EVM,
      ),
    [chains, reached],
  );
  const { unsupported: gated, isLoading: checking } = useDestinations(receiver, remote);
  const targets = useMemo(() => new Set([...reached].filter((id) => !gated.includes(id))), [gated, reached]);

  const compatible = useCallback(
    (id: number) => {
      if (typeof chainType !== "string") return true;
      const known = chains?.find((item) => item.id === id);
      return known ? known.chainType === (chainType as ChainType) : chainType === (ChainType.EVM as string);
    },
    [chainType, chains],
  );

  const reachable = useMemo(
    () =>
      (chains ?? [])
        .filter((item) => (locked === undefined || item.id === locked) && (held.has(item.id) || targets.has(item.id)))
        .sort((a, b) => {
          if (a.id === chain.id) return -1;
          if (b.id === chain.id) return 1;
          return a.name.localeCompare(b.name);
        })
        .map((item) => ({
          ...item,
          disabled:
            !compatible(item.id) ||
            (held.has(item.id) && !deployableChains.has(item.id) && isUnsupported(item.id, deployedChains)),
        })),
    [chains, compatible, deployableChains, deployedChains, held, locked, targets],
  );

  const chips = useMemo(
    () =>
      advanced
        ? [...reachable].sort((a, b) => {
            if (a.id === chain.id) return -1;
            if (b.id === chain.id) return 1;
            if (a.id === base.id) return -1;
            if (b.id === base.id) return 1;
            return (
              Number(a.chainType === ChainType.EVM) - Number(b.chainType === ChainType.EVM) ||
              a.name.localeCompare(b.name)
            );
          })
        : reachable
            .filter((item) => funded.has(item.id))
            .sort((a, b) => (funded.get(b.id) ?? 0) - (funded.get(a.id) ?? 0)),
    [advanced, funded, reachable],
  );

  const pills = useMemo(
    () => [...chips.slice(0, 10), ...chips.slice(10).filter((item) => item.id === filter)],
    [chips, filter],
  );

  const { owned, masked } = useMemo(() => {
    const matching =
      filter === "stocks"
        ? []
        : allAssets.filter((asset) => {
            const { chainId } = asset;
            if (filter !== undefined && chainId !== filter) return false;
            if (!compatible(chainId)) return false;
            return (
              (asset.type === "external" || asset.usdValue > 0) &&
              (!search || asset.symbol.toLowerCase().includes(search))
            );
          });
    if (!waiting) return { owned: matching, masked: false };
    return {
      owned: matching.filter((asset) => !hidden.has(asset)),
      masked: matching.some((asset) => hidden.has(asset)),
    };
  }, [allAssets, compatible, filter, hidden, search, waiting]);

  const trending = useMemo(() => {
    if (!advanced) return [];
    const ids = new Set(
      [...targets].filter((id) => compatible(id) && (filter === undefined || filter === "stocks" || id === filter)),
    );
    const keys = new Set(
      owned.flatMap((asset) => {
        if (asset.type === "external") return [`${asset.chainId}:${asset.address.toLowerCase()}`];
        const native = chains?.find((item) => item.id === asset.chainId)?.nativeToken;
        return [
          `${asset.chainId}:${asset.asset.toLowerCase()}`,
          ...(asset.symbol === native?.symbol ? [`${asset.chainId}:${native.address.toLowerCase()}`] : []),
        ];
      }),
    );
    const names = new Map<number, string>((chains ?? []).map((item) => [item.id, item.name]));
    const ranks = new Map<number, number>();
    return (tokens ?? [])
      .filter(
        (token) =>
          ids.has(token.chainId) &&
          (filter !== "stocks" || isStock(allowlists, token)) &&
          !keys.has(`${token.chainId}:${token.address.toLowerCase()}`) &&
          (!search ||
            token.symbol.toLowerCase().includes(search) ||
            token.name.toLowerCase().includes(search) ||
            token.address.toLowerCase() === search),
      )
      .map((token) => {
        const rank = ranks.get(token.chainId) ?? 0;
        ranks.set(token.chainId, rank + 1);
        return { token, rank };
      })
      .sort(
        (a, b) =>
          a.rank - b.rank ||
          Number(b.token.chainId === (chain.id as typeof b.token.chainId)) -
            Number(a.token.chainId === (chain.id as typeof a.token.chainId)) ||
          (names.get(a.token.chainId) ?? "").localeCompare(names.get(b.token.chainId) ?? ""),
      )
      .slice(0, 20)
      .map(({ token }) => token);
  }, [advanced, allowlists, chains, compatible, tokens, targets, filter, owned, search]);

  if (typeof receiver !== "string" || !receiver) return <Redirect href="/send-funds/receiver" />;

  return (
    <SafeView fullScreen paddingBottom="s0">
      <View gap="s4_5" fullScreen padded paddingBottom="s0">
        <XStack gap="s3_5" justifyContent="space-between" alignItems="center">
          <IconButton
            icon={ArrowLeft}
            aria-label={t("Back")}
            onBack={() => {
              if (router.canGoBack()) router.back();
              else
                router.replace({
                  pathname: "/send-funds/receiver",
                  params: typeof receiver === "string" ? { receiver, network } : {},
                });
            }}
          />
          <Text emphasized subHeadline primary>
            {t("Select asset to send")}
          </Text>
          <IconButton
            icon={CircleHelp}
            aria-label={t("Help")}
            onPress={() => {
              presentArticle(business ? "18925786" : advanced ? "17069822" : "9056481").catch(reportError);
            }}
          />
        </XStack>
        <XStack
          alignItems="center"
          gap="s2"
          paddingLeft="s3_5"
          borderWidth={1}
          borderColor="borderNeutralSoft"
          borderRadius="r3"
          overflow="hidden"
        >
          <Search size={20} color="uiNeutralPlaceholder" />
          <SearchInput
            flex={1}
            borderWidth={0}
            backgroundColor="transparent"
            placeholder={t("Search assets")}
            placeholderTextColor="uiNeutralPlaceholder"
            value={query}
            onChangeText={setQuery}
          />
          {locked === undefined && (
            <NetworkFilter
              chains={chips}
              value={typeof filter === "number" ? filter : undefined}
              icon={
                filter === "stocks" ? <ChartNoAxesCombined size={18} color="interactiveOnBaseBrandSoft" /> : undefined
              }
              onOpenChange={setNetworks}
            />
          )}
        </XStack>
        {chips.length > 0 && (
          <ScrollView
            horizontal
            flexGrow={0}
            flexShrink={0}
            showsHorizontalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
          >
            <XStack gap="s3" alignItems="center">
              {(advanced && locked === undefined
                ? [...pills.slice(0, 2), "stocks" as const, ...pills.slice(2)]
                : pills
              ).map((item) =>
                item === "stocks" ? (
                  <Chip
                    key={item}
                    disabled={!compatible(base.id)}
                    icon={<ChartNoAxesCombined size={16} color="uiNeutralPrimary" />}
                    label={t("Stocks")}
                    selected={filter === "stocks"}
                    onPress={() => {
                      if (!compatible(base.id)) {
                        setBlocked({
                          compatible: false,
                          id: base.id,
                          name: chains?.find((known) => known.id === base.id)?.name ?? base.name,
                        });
                        return;
                      }
                      setFilter(filter === "stocks" ? undefined : "stocks");
                    }}
                  />
                ) : (
                  <Chip
                    key={item.id}
                    disabled={item.disabled}
                    icon={<ChainLogo chainId={item.id} size={16} />}
                    label={item.name}
                    selected={filter === item.id}
                    onPress={
                      locked === undefined || item.disabled
                        ? () => {
                            if (item.disabled) {
                              setBlocked({ compatible: compatible(item.id), id: item.id, name: item.name });
                              return;
                            }
                            setFilter(filter === item.id ? undefined : item.id);
                          }
                        : undefined
                    }
                  />
                ),
              )}
              {chips.length > pills.length && (
                <Chip
                  icon={<Ellipsis size={16} color="uiNeutralPrimary" />}
                  label={t("More")}
                  selected={false}
                  onPress={() => {
                    setNetworks(true);
                  }}
                />
              )}
            </XStack>
          </ScrollView>
        )}
        {locked !== undefined &&
          !search &&
          owned.length === 0 &&
          trending.length === 0 &&
          !isPending &&
          !isBalancesPending &&
          !isTokensLoading &&
          !masked &&
          !checking &&
          !isTokensError &&
          !reachFailed && (
            <XStack padding="s3_5" borderRadius="r3" backgroundColor="uiNeutralTertiary">
              <Text flex={1} subHeadline color="uiNeutralSecondary">
                {t("This QR code is for {{network}}. You have nothing to send there.", {
                  network:
                    chains?.find((item) => item.id === locked)?.name ?? alchemyChains.get(locked)?.name ?? network,
                })}
              </Text>
            </XStack>
          )}
        {reachFailed && (
          <XStack
            gap="s3"
            alignItems="center"
            justifyContent="space-between"
            padding="s3_5"
            borderRadius="r3"
            backgroundColor="uiNeutralTertiary"
          >
            <Text flex={1} subHeadline color="uiNeutralSecondary">
              {t("Couldn't load networks. Please try again.")}
            </Text>
            <Text
              emphasized
              subHeadline
              role="button"
              aria-label={t("Retry")}
              cursor="pointer"
              color="interactiveBaseBrandDefault"
              opacity="press:0.7"
              onPress={() => {
                refetchReach().catch(reportError);
              }}
            >
              {t("Retry")}
            </Text>
          </XStack>
        )}
        <ScrollView
          flex={1}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingBottom: insets.bottom + getTokens().space.s4.val }}
        >
          <YStack flex={1} gap="s6">
            {(owned.length > 0 || isPending || isBalancesPending || masked) && (
              <YStack gap="s5">
                <XStack gap="s3" alignItems="center">
                  <BriefcaseBusiness size={16} color="uiNeutralPlaceholder" />
                  <Text subHeadline color="uiNeutralPlaceholder">
                    {t("Your assets")}
                  </Text>
                </XStack>
                {owned.map((asset) => {
                  const { chainId } = asset;
                  const payMarkets = networkMarkets.get(chainId);
                  const available =
                    asset.type === "external"
                      ? (asset.amount ?? 0n)
                      : payMarkets
                        ? withdrawLimit(payMarkets, asset.market)
                        : 0n;
                  const usdPrice = asset.type === "external" ? Number(asset.priceUSD) : Number(asset.usdPrice) / 1e18;
                  const balance = (Number(available) / 10 ** asset.decimals).toLocaleString(language, {
                    maximumFractionDigits: Math.min(
                      8,
                      Math.max(0, asset.decimals - Math.ceil(Math.log10(Math.max(1, usdPrice)))),
                    ),
                  });
                  const chainName =
                    chains?.find((item) => item.id === chainId)?.name ?? alchemyChains.get(chainId)?.name ?? chain.name;
                  const sendable =
                    !!advanced ||
                    asset.type !== "external" ||
                    chainId !== chain.id ||
                    isSendable(allowlists[chain.id], asset.address);
                  const deployable = deployableChains.has(chainId);
                  return (
                    <Row
                      key={`${asset.chainId}:${asset.type === "external" ? asset.address : asset.market}`}
                      logo={
                        <AssetLogo
                          uri={asset.type === "external" ? asset.logoURI : undefined}
                          symbol={asset.symbol}
                          width={40}
                          height={40}
                          chainId={chainId}
                          network
                        />
                      }
                      title={asset.symbol}
                      subtitle={
                        asset.type === "external"
                          ? asset.name
                          : asset.assetName === "Wrapped Ether"
                            ? "Ether"
                            : asset.assetName
                      }
                      value={
                        advanced
                          ? undefined
                          : `$${asset.usdValue.toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                      }
                      detail={advanced ? undefined : balance}
                      label={
                        advanced
                          ? t("{{symbol}} on {{network}}", { symbol: asset.symbol, network: chainName })
                          : t("{{symbol}}, {{balance}} available", { symbol: asset.symbol, balance })
                      }
                      disabled={!sendable || (!deployable && isUnsupported(chainId, deployedChains))}
                      pending={pendingChains.has(chainId)}
                      setup={deployable}
                      onPress={() => {
                        if (deployable) {
                          revalidateUnsupported().catch(reportError);
                          setSetup({ chainId, open: true });
                          return;
                        }
                        if (isUnsupported(chainId, deployedChains)) {
                          setReason("network");
                          setUnsupported({ asset, chainName });
                          return;
                        }
                        if (asset.type === "external" && !sendable) {
                          setReason("token");
                          setUnsupported({ asset, chainName: chain.name });
                          return;
                        }
                        router.push({
                          pathname: "/send-funds/amount",
                          params: {
                            receiver,
                            ens,
                            chainType,
                            network,
                            toChain: String(chainId),
                            toToken:
                              asset.type === "external"
                                ? asset.address
                                : asset.market === marketWETH(chainId)
                                  ? zeroAddress
                                  : asset.asset,
                            ...(advanced
                              ? {}
                              : {
                                  asset: asset.type === "external" ? asset.address : asset.market,
                                  fromChain: String(chainId),
                                }),
                          },
                        });
                      }}
                    />
                  );
                })}
                {(isPending || isBalancesPending || masked) && <Skeleton width="100%" height={40} />}
              </YStack>
            )}
            {advanced && (
              <YStack gap="s5">
                <XStack gap="s3" alignItems="center">
                  <TrendingUp size={16} color="uiNeutralPlaceholder" />
                  <Text subHeadline color="uiNeutralPlaceholder">
                    {t("Trending last 24h")}
                  </Text>
                </XStack>
                {isTokensError && (
                  <XStack
                    gap="s3"
                    alignItems="center"
                    justifyContent="space-between"
                    padding="s3_5"
                    borderRadius="r3"
                    backgroundColor="uiNeutralTertiary"
                  >
                    <Text flex={1} subHeadline color="uiNeutralSecondary">
                      {t("Couldn't load trending assets. Please try again.")}
                    </Text>
                    <Text
                      emphasized
                      subHeadline
                      role="button"
                      aria-label={t("Retry")}
                      cursor="pointer"
                      color="interactiveBaseBrandDefault"
                      opacity="press:0.7"
                      onPress={() => {
                        refetchTokens().catch(reportError);
                      }}
                    >
                      {t("Retry")}
                    </Text>
                  </XStack>
                )}
                {trending.map((token) => {
                  const chainName =
                    chains?.find((item) => item.id === (token.chainId as number))?.name ??
                    alchemyChains.get(token.chainId)?.name ??
                    chain.name;
                  return (
                    <Row
                      key={`${token.chainId}:${token.address}`}
                      logo={
                        <AssetLogo
                          uri={token.logoURI}
                          symbol={token.symbol}
                          width={40}
                          height={40}
                          chainId={token.chainId}
                          network
                        />
                      }
                      title={token.symbol}
                      subtitle={token.name}
                      label={t("{{symbol}} on {{network}}", { symbol: token.symbol, network: chainName })}
                      onPress={() => {
                        queryClient.setQueryData(tokenOptions(token.chainId, token.address).queryKey, token);
                        router.push({
                          pathname: "/send-funds/amount",
                          params: {
                            receiver,
                            ens,
                            chainType,
                            network,
                            toChain: String(token.chainId),
                            toToken: token.address,
                          },
                        });
                      }}
                    />
                  );
                })}
                {(isTokensLoading || (checking && !isTokensError)) && <Skeleton width="100%" height={40} />}
              </YStack>
            )}
          </YStack>
        </ScrollView>
      </View>
      <NetworkFilterSheet
        chains={chips}
        value={typeof filter === "number" ? filter : undefined}
        open={networks}
        onChange={setFilter}
        onOpenChange={setNetworks}
      />
      <NetworkSheet
        open={blocked !== null}
        compatible={blocked?.compatible}
        id={blocked?.id}
        name={blocked?.name}
        onClose={() => {
          setBlocked(null);
        }}
      />
      <UnsupportedSheet
        open={unsupported !== null}
        asset={unsupported?.asset}
        chainName={unsupported?.chainName}
        reason={reason}
        onClose={() => {
          setUnsupported(null);
        }}
      />
      <SetupSheet
        open={setup.open}
        account={address}
        chainId={setup.chainId}
        onClose={() => {
          setSetup({ ...setup, open: false });
        }}
      />
    </SafeView>
  );
}

function Row({
  logo,
  title,
  subtitle,
  value,
  detail,
  disabled,
  label,
  pending,
  setup,
  onPress,
}: {
  detail?: string;
  disabled?: boolean;
  label: string;
  logo: React.ReactNode;
  onPress: () => void;
  pending?: boolean;
  setup?: boolean;
  subtitle: string;
  title: string;
  value?: string;
}) {
  const { t } = useTranslation();
  return (
    <XStack
      gap="s3"
      alignItems="center"
      opacity={pending ? 0.7 : disabled ? "0.5 press:0.7" : "1 press:0.7"}
      cursor={pending ? "default" : "pointer"}
      role="button"
      aria-label={
        setup
          ? t("{{label}}, account setup in progress", { label })
          : disabled
            ? t("{{label}}, not available", { label })
            : label
      }
      aria-busy={pending}
      onPress={pending ? undefined : onPress}
    >
      {logo}
      <YStack gap="s2" flex={1}>
        <Text emphasized callout primary numberOfLines={1}>
          {title}
        </Text>
        <Text footnote secondary numberOfLines={1}>
          {subtitle}
        </Text>
      </YStack>
      {!!value && (
        <YStack gap="s2" alignItems="flex-end">
          <Text emphasized callout primary>
            {value}
          </Text>
          <Text caption secondary>
            {detail}
          </Text>
        </YStack>
      )}
      {setup && <Clock size={16} color="interactiveOnBaseBrandSoft" />}
    </XStack>
  );
}
