import React from "react";
import { useTranslation } from "react-i18next";
import { ScrollView } from "react-native";

import { useRouter } from "expo-router";

import { getTokens, XStack, YStack } from "tamagui";

import { useQuery, type MutationState } from "@tanstack/react-query";
import { extractChain, type Chain } from "viem";
import * as chains from "viem/chains";

import chain from "@exactly/common/generated/chain";
import ProposalType, {
  decodeBorrowAtMaturity,
  decodeCrossRepayAtMaturity,
  decodeRepayAtMaturity,
  decodeRollDebt,
  decodeWithdraw,
} from "@exactly/common/ProposalType";
import shortenHex from "@exactly/common/shortenHex";

import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { ArrowLeftRight } from "../../generated/icons/ArrowLeftRight";
import { ArrowUpRight } from "../../generated/icons/ArrowUpRight";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import { Coins } from "../../generated/icons/Coins";
import { RefreshCw } from "../../generated/icons/RefreshCw";
import { SearchSlash } from "../../generated/icons/SearchSlash";
import { Shuffle } from "../../generated/icons/Shuffle";
import { X } from "../../generated/icons/X";
import { ensLabel, ensNameOptions } from "../../utils/ensOptions";
import { presentArticle } from "../../utils/intercom";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import useAccount from "../../utils/useAccount";
import useBridges, { dismiss, formatAmount, useChainName } from "../../utils/useBridges";
import usePendingOperations, {
  timingOf,
  useProposalAmount,
  type PendingProposal,
} from "../../utils/usePendingOperations";
import AssetLogo from "../shared/AssetLogo";
import { describe, palette, Progress, progressOf, short, toneOf, useLogoSize } from "../shared/BridgeBanner";
import ChainLogo from "../shared/ChainLogo";
import IconButton from "../shared/IconButton";
import { remaining } from "../shared/ProposalBanner";
import RefreshControl from "../shared/RefreshControl";
import SafeView from "../shared/SafeView";
import Text from "../shared/Text";
import View from "../shared/View";

import type { RouteFrom } from "../../utils/lifi";
import type { Tracked } from "../../utils/useBridges";
import type { TFunction } from "i18next";

type Proposal = {
  amount: bigint;
  data: `0x${string}`;
  market: `0x${string}`;
  proposalType: ProposalType;
  timestamp: bigint;
};

type ProposalWithMetadata = Proposal & {
  decoded?:
    | ReturnType<typeof decodeBorrowAtMaturity>
    | ReturnType<typeof decodeCrossRepayAtMaturity>
    | ReturnType<typeof decodeRepayAtMaturity>
    | ReturnType<typeof decodeRollDebt>
    | { receiver: ReturnType<typeof decodeWithdraw> };
  icon: React.ReactNode;
  label: string;
};

function getProposalLabel(proposalType: ProposalType, t: TFunction): string {
  switch (proposalType) {
    case ProposalType.BorrowAtMaturity:
      return t("Protocol borrow");
    case ProposalType.RepayAtMaturity:
    case ProposalType.CrossRepayAtMaturity:
      return t("Debt payment");
    case ProposalType.RollDebt:
      return t("Debt rollover");
    case ProposalType.Swap:
      return t("Swapping");
    case ProposalType.Redeem:
    case ProposalType.Withdraw:
      return t("Sending to");
    default:
      return t("Unknown");
  }
}

function getProposal(proposal: Proposal, t: TFunction): ProposalWithMetadata {
  const { data, proposalType } = proposal;
  switch (proposalType) {
    case ProposalType.BorrowAtMaturity:
      return {
        ...proposal,
        label: getProposalLabel(proposalType, t),
        icon: <Coins color="interactiveOnBaseInformationSoft" />,
        decoded: decodeBorrowAtMaturity(data),
      };
    case ProposalType.RepayAtMaturity:
      return {
        ...proposal,
        label: getProposalLabel(proposalType, t),
        icon: <Coins color="interactiveOnBaseInformationSoft" />,
        decoded: decodeRepayAtMaturity(data),
      };
    case ProposalType.CrossRepayAtMaturity:
      return {
        ...proposal,
        label: getProposalLabel(proposalType, t),
        icon: <Coins color="interactiveOnBaseInformationSoft" />,
        decoded: decodeCrossRepayAtMaturity(data),
      };
    case ProposalType.RollDebt:
      return {
        ...proposal,
        label: getProposalLabel(proposalType, t),
        icon: <RefreshCw color="interactiveOnBaseInformationSoft" />,
        decoded: decodeRollDebt(data),
      };
    case ProposalType.Swap:
      return {
        ...proposal,
        label: getProposalLabel(proposalType, t),
        icon: <ArrowLeftRight color="interactiveOnBaseInformationSoft" />,
        decoded: undefined,
      };
    case ProposalType.Redeem:
    case ProposalType.Withdraw:
      return {
        ...proposal,
        label: getProposalLabel(proposalType, t),
        icon: <ArrowUpRight color="interactiveOnBaseInformationSoft" />,
        decoded: { receiver: decodeWithdraw(data) },
      };
    default:
      return {
        ...proposal,
        label: getProposalLabel(proposalType, t),
        icon: <SearchSlash color="interactiveOnBaseInformationSoft" />,
        decoded: undefined,
      };
  }
}

export default function PendingProposals() {
  const { t } = useTranslation();
  const router = useRouter();
  const {
    count,
    mutations,
    proposals: { refetch: refetchPendingProposals, data: pendingProposals },
  } = usePendingOperations();
  const { bridges, now } = useBridges(pendingProposals.length > 0);
  return (
    <SafeView fullScreen>
      <View fullScreen padded>
        <View flexDirection="row" gap="s3_5" paddingBottom="s4" justifyContent="space-between" alignItems="center">
          <IconButton
            icon={ArrowLeft}
            aria-label={t("Back")}
            onBack={() => {
              if (router.canGoBack()) {
                router.back();
              } else {
                router.dismissTo("/(main)/(home)");
              }
            }}
          />
          <View flexDirection="row" alignItems="center">
            <Text color="uiNeutralSecondary" fontSize={15} fontWeight="bold">
              {t("Pending operations")}
            </Text>
          </View>
          <IconButton
            icon={CircleHelp}
            aria-label={t("Help")}
            onPress={() => {
              presentArticle("10752721").catch(reportError);
            }}
          />
        </View>
        <ScrollView
          showsVerticalScrollIndicator={false}
          refreshControl={
            <RefreshControl
              onRefresh={() =>
                Promise.all([
                  refetchPendingProposals(),
                  queryClient.refetchQueries({ queryKey: ["calls"], type: "active" }),
                  queryClient.refetchQueries({ queryKey: ["lifi", "status"], type: "active" }),
                  queryClient.refetchQueries({ queryKey: ["proposal", "execution"], type: "active" }),
                ])
              }
            />
          }
        >
          <View flex={1}>
            {count === 0 && bridges.length === 0 && (
              <YStack alignItems="center" justifyContent="center" gap="s4" paddingTop="s4">
                <Text textAlign="center" color="uiNeutralSecondary" emphasized headline>
                  🙌
                </Text>
                <Text textAlign="center" color="uiNeutralSecondary" footnote>
                  {t("There are no pending operations!")}
                </Text>
              </YStack>
            )}
            {bridges.length > 0 && (
              <Text caption emphasized color="uiNeutralSecondary" paddingTop="s2">
                {t("Bridges")}
              </Text>
            )}
            {bridges.map((bridge) => (
              <BridgeItem key={bridge.id} bridge={bridge} now={now} />
            ))}
            {count > 0 && bridges.length > 0 && (
              <Text caption emphasized color="uiNeutralSecondary" paddingTop="s4">
                {t("Requests")}
              </Text>
            )}
            {pendingProposals.map((item) => (
              <ProposalItem key={`${item.chainId}:${item.nonce}`} item={item} now={now} />
            ))}
            {mutations.map((mutation) => {
              return <MutationItem key={mutation.id} mutation={mutation} />;
            })}
            {count > 0 && (
              <View paddingHorizontal="s8" paddingTop="s4">
                <Text color="uiNeutralPlaceholder" caption2 textAlign="center">
                  {t("Each request takes about 1 minute to complete and is processed in order.")}
                </Text>
              </View>
            )}
          </View>
        </ScrollView>
      </View>
    </SafeView>
  );
}

function BridgeItem({ bridge, now }: { bridge: Tracked; now: number }) {
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const { address } = useAccount();
  const name = useChainName();
  const size = useLogoSize();
  const { data: hidden } = useQuery<boolean>({ queryKey: ["settings", "sensitive"] });
  const [, color] = palette(toneOf(bridge.state));
  const progress = progressOf(bridge, now);
  const dismissible = bridge.result !== undefined || bridge.state === "unconfirmed";
  const label = describe(bridge, now, t, name, language, hidden);
  const { data: receiverName } = useQuery(ensNameOptions(bridge.receiver, bridge.toChain));
  const onDismiss = () => {
    dismiss(address, bridge.id);
  };
  return (
    <XStack
      gap="s4"
      paddingVertical="s3"
      alignItems="flex-start"
      accessible
      aria-label={
        bridge.receiver
          ? t("{{label}}, to {{receiver}}", { label, receiver: ensLabel(bridge.receiver, receiverName) })
          : label
      }
      {...(dismissible && {
        accessibilityActions: [{ name: "dismiss", label: t("Dismiss") }],
        onAccessibilityAction: onDismiss,
      })}
    >
      <AssetLogo
        uri={bridge.toToken.logoURI}
        symbol={bridge.toToken.symbol}
        chainId={bridge.toToken.chainId ?? bridge.toChain}
        width={getTokens().size.s6.val}
        height={getTokens().size.s6.val}
      />
      <YStack flex={1} gap="s2">
        <XStack alignItems="center" justifyContent="space-between" gap="s3">
          <Text subHeadline numberOfLines={1} flexShrink={1}>
            {bridge.quoted
              ? t("Transfer")
              : `${hidden ? "***" : formatAmount(bridge, language)} ${bridge.toToken.symbol}`}
          </Text>
          <Text footnote emphasized numberOfLines={1} flexShrink={0} color={color}>
            {short(bridge, now, t)}
          </Text>
        </XStack>
        <XStack alignItems="center" justifyContent="space-between" gap="s3">
          <XStack alignItems="center" gap="s2" flexShrink={1}>
            <ChainLogo chainId={bridge.fromChain} size={size} />
            <Text footnote color="uiNeutralSecondary">
              →
            </Text>
            <ChainLogo chainId={bridge.toChain} size={size} />
            {bridge.receiver && <ReceiverLabel address={bridge.receiver} name={receiverName} />}
          </XStack>
          {dismissible && (
            <IconButton
              icon={X}
              size={getTokens().size.s4.val}
              color="uiNeutralSecondary"
              aria-label={t("Dismiss")}
              onPress={onDismiss}
            />
          )}
        </XStack>
        {progress !== undefined && (
          <Progress color={color} value={progress} duration={bridge.duration} timestamp={bridge.timestamp} />
        )}
      </YStack>
    </XStack>
  );
}

function ProposalItem({ item, now }: { item: PendingProposal; now: number }) {
  const { chainId, proposal } = item;
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const { label, icon, decoded, proposalType } = getProposal(proposal, t);
  const { market, symbol, amount } = useProposalAmount(item);
  const usdValue = market ? (amount * market.usdPrice) / BigInt(10 ** market.decimals) : 0n;
  const timing = timingOf(item, now);
  const [, color] = palette("information");
  const progress = progressOf(timing, now);
  const receiver = decoded && "receiver" in decoded ? decoded.receiver : undefined;
  const { data: receiverName } = useQuery(ensNameOptions(receiver, chainId));

  const renderMaturity = () => {
    if (!decoded) return null;
    if ("maturity" in decoded) {
      return new Date(Number(decoded.maturity) * 1000).toLocaleDateString(language, {
        month: "short",
        day: "numeric",
      });
    }
    if ("repayMaturity" in decoded && "borrowMaturity" in decoded) {
      return `${new Date(Number(decoded.repayMaturity) * 1000).toLocaleDateString(language, {
        month: "short",
        day: "numeric",
      })} → ${new Date(Number(decoded.borrowMaturity) * 1000).toLocaleDateString(language, {
        month: "short",
        day: "numeric",
      })}`;
    }
    return null;
  };

  const rendersAmount =
    proposalType === ProposalType.RepayAtMaturity ||
    proposalType === ProposalType.CrossRepayAtMaturity ||
    proposalType === ProposalType.BorrowAtMaturity ||
    proposalType === ProposalType.Redeem ||
    proposalType === ProposalType.Withdraw;

  const maturityDisplay = renderMaturity();

  return (
    <XStack gap="s4" paddingVertical="s3">
      <View
        width="s7"
        height="s7"
        borderRadius="r3"
        backgroundColor="interactiveBaseInformationSoftDefault"
        justifyContent="center"
        alignItems="center"
      >
        {icon}
      </View>
      <YStack flex={1} gap="s2">
        <XStack justifyContent="space-between">
          <YStack flex={1}>
            <Text subHeadline maxFontSizeMultiplier={1} numberOfLines={1}>
              {label}
            </Text>
            {maturityDisplay ? (
              <Text footnote maxFontSizeMultiplier={1} color="uiNeutralSecondary" numberOfLines={1}>
                {maturityDisplay}
              </Text>
            ) : (
              receiver && (
                <ReceiverLabel address={receiver} name={receiverName} start={5} end={5} maxFontSizeMultiplier={1} />
              )
            )}
          </YStack>
          <YStack alignItems="flex-end">
            <Text primary emphasized subHeadline numberOfLines={1}>
              {`$${(Number(usdValue) / 1e18).toLocaleString(language, { style: "decimal", minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
            </Text>
            {rendersAmount ? (
              <Text secondary footnote maxFontSizeMultiplier={1} numberOfLines={1}>
                {`${(Number(amount) / 10 ** (market?.decimals ?? 18)).toLocaleString(language, {
                  minimumFractionDigits: 0,
                  maximumFractionDigits: Math.min(
                    8,
                    Math.max(0, (market?.decimals ?? 18) - Math.ceil(Math.log10(Math.max(1, Number(amount) / 1e18)))),
                  ),
                })} ${symbol}`}
              </Text>
            ) : null}
          </YStack>
        </XStack>
        <XStack alignItems="center" gap="s3">
          <View flex={1}>
            {progress !== undefined && (
              <Progress color={color} value={progress} duration={timing.duration} timestamp={timing.timestamp} />
            )}
          </View>
          <Text footnote emphasized color={color} flexShrink={0}>
            {remaining(item, now, t)}
          </Text>
        </XStack>
      </YStack>
    </XStack>
  );
}

function ReceiverLabel({
  address,
  name,
  start,
  end,
  maxFontSizeMultiplier,
}: {
  address: string;
  end?: number;
  maxFontSizeMultiplier?: number;
  name?: null | string;
  start?: number;
}) {
  return (
    <XStack alignItems="center" gap="s2" flexShrink={1}>
      {name && (
        <Text
          footnote
          emphasized
          primary
          numberOfLines={1}
          flexShrink={1}
          maxFontSizeMultiplier={maxFontSizeMultiplier}
        >
          {name}
        </Text>
      )}
      <Text
        footnote
        color="uiNeutralSecondary"
        numberOfLines={1}
        flexShrink={0}
        maxFontSizeMultiplier={maxFontSizeMultiplier}
      >
        {shortenHex(address, start, end)}
      </Text>
    </XStack>
  );
}

function MutationItem({
  mutation,
}: {
  mutation: MutationState<unknown, Error, { at: number; route: RouteFrom }> & { id: number };
}) {
  const { t } = useTranslation();
  const { name: sourceChainName } = extractChain({
    chains: Object.values(chains) as unknown as readonly [Chain, ...Chain[]],
    id: mutation.variables?.route.chainId ?? 0,
  });
  // TODO map values to other supported mutations
  return (
    <XStack gap="s4" paddingVertical="s3">
      <View
        width="s7"
        height="s7"
        borderRadius="r3"
        backgroundColor="interactiveBaseInformationSoftDefault"
        justifyContent="center"
        alignItems="center"
      >
        <Shuffle color="interactiveOnBaseInformationSoft" />
      </View>
      <XStack justifyContent="space-between" flex={1}>
        <YStack flex={1}>
          <Text subHeadline maxFontSizeMultiplier={1} numberOfLines={1}>
            {t("Bridge")}
          </Text>
          <Text footnote maxFontSizeMultiplier={1} color="uiNeutralSecondary" numberOfLines={1}>
            {sourceChainName} → {chain.name}
          </Text>
        </YStack>
      </XStack>
    </XStack>
  );
}
