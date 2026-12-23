import React from "react";
import { useTranslation } from "react-i18next";

import { Redirect, useLocalSearchParams, useRouter } from "expo-router";

import { getTokens, ScrollView, XStack, YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";
import { parseAbi } from "viem";
import { base } from "viem/chains";
import { useReadContract } from "wagmi";

import chain from "@exactly/common/generated/chain";

import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { Banknote } from "../../generated/icons/Banknote";
import { Blocks } from "../../generated/icons/Blocks";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import { presentArticle } from "../../utils/intercom";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import { getKYCStatus, getRampProviders, origin } from "../../utils/server";
import useAccount from "../../utils/useAccount";
import useBusiness from "../../utils/useBusiness";
import useExaPlugin from "../../utils/useExaPlugin";
import useInsets from "../../utils/useInsets";
import useIsBusiness from "../../utils/useIsBusiness";
import useKYC from "../../utils/useKYC";
import useProposalManager from "../../utils/useProposalManager";
import AddFundsOption from "../add-funds/AddFundsOption";
import Transfers from "../business/Transfers";
import RampButton from "../ramp/RampButton";
import IconButton from "../shared/IconButton";
import SafeView from "../shared/SafeView";
import Skeleton from "../shared/Skeleton";
import Text from "../shared/Text";
import View from "../shared/View";

export default function SendFunds() {
  const business = useIsBusiness();
  const { type } = useLocalSearchParams();
  const router = useRouter();
  const insets = useInsets();
  const { t } = useTranslation();

  const { address: account } = useAccount();
  const { plugin } = useExaPlugin(chain.id);
  const proposalManager = useProposalManager(chain.id);
  const { data: proposals } = useReadContract({
    chainId: chain.id,
    functionName: "proposals",
    abi: parseAbi([
      "function proposals(address account) view returns (uint256 amount, address market, address receiver, uint256 timestamp)",
    ]),
    address: plugin,
    args: account ? [account] : undefined,
    query: { enabled: !!account && !!plugin && proposalManager === null },
  });

  const { approved: isKYCApproved } = useKYC();

  const { data: countryCode } = useQuery({
    queryKey: ["user", "country"],
    queryFn: async () => {
      await getKYCStatus("basic", true);
      return queryClient.getQueryData<string>(["user", "country"]) ?? "";
    },
    staleTime: (query) => (query.state.data ? Infinity : 0),
    retry: false,
    enabled: !business && isKYCApproved,
  });
  const { transfers: step, locked, profile } = useBusiness();
  const transfers = locked ? profile : step;

  const redirectURL = `${origin}/send-funds`;
  const { data: providers, isPending } = useQuery({
    queryKey: ["ramp", "providers", countryCode, redirectURL],
    queryFn: () => getRampProviders(countryCode, redirectURL),
    enabled: business || !!countryCode,
    staleTime: 0,
  });

  const hasFiat =
    providers &&
    Object.values(providers).some(
      (provider) =>
        "off" in provider &&
        (provider.off.currencies.some((item) => typeof item === "string") ||
          ("kycCurrencies" in provider && !!provider.kycCurrencies?.off?.length) ||
          ("reviewCurrencies" in provider && !!provider.reviewCurrencies?.off?.length)),
    );

  function renderProviders(filter: "crypto" | "fiat") {
    if ((business || countryCode) && isPending) {
      return (
        <View justifyContent="center" alignItems="center">
          <Skeleton width="100%" height={82} />
        </View>
      );
    }
    if (!providers) return null;
    return (
      <YStack gap="s3_5">
        {Object.entries(providers).flatMap(([providerKey, provider]) => {
          if (!("off" in provider)) return [];
          return [
            ...provider.off.currencies
              .filter((item) => (filter === "crypto") === (typeof item === "object"))
              .map((item) => {
                const isCrypto = typeof item === "object";
                const currency = isCrypto ? item.currency : item;
                const network = isCrypto ? item.network : undefined;
                return (
                  <RampButton
                    key={`${providerKey}-${currency}-${network ?? "fiat"}`}
                    currency={currency}
                    direction="offramp"
                    network={network}
                    provider={providerKey as "bridge" | "manteca"}
                    status={provider.status}
                  />
                );
              }),
            ...(filter === "fiat" && "kycCurrencies" in provider ? (provider.kycCurrencies?.off ?? []) : []).map(
              (currency) => (
                <RampButton
                  key={`${providerKey}-${currency}-kyc`}
                  currency={currency}
                  direction="offramp"
                  provider={providerKey as "bridge" | "manteca"}
                  status="ONBOARDING"
                  verification="needed"
                />
              ),
            ),
            ...(filter === "fiat" && "reviewCurrencies" in provider ? (provider.reviewCurrencies?.off ?? []) : []).map(
              (currency) => (
                <RampButton
                  key={`${providerKey}-${currency}-review`}
                  currency={currency}
                  direction="offramp"
                  provider={providerKey as "bridge" | "manteca"}
                  status="ONBOARDING"
                  verification="review"
                />
              ),
            ),
          ];
        })}
      </YStack>
    );
  }

  if (proposals && proposals[0] > 0n) return <Redirect href="/pending-proposals" />;
  return (
    <SafeView fullScreen backgroundColor="backgroundMild" paddingBottom="s0">
      <View gap="s6" fullScreen padded paddingBottom="s0">
        <YStack gap="s4_5">
          <XStack flexDirection="row" gap="s3_5" justifyContent="space-between" alignItems="center">
            <IconButton
              icon={ArrowLeft}
              aria-label={t("Back")}
              onBack={() => {
                if (router.canGoBack()) router.back();
                else if (type === "fiat") router.replace("/send-funds");
                else router.dismissTo("/(main)/(home)");
              }}
            />
            <Text emphasized subHeadline primary>
              {t(type === "fiat" ? "Bank transfers" : "Send")}
            </Text>
            <IconButton
              icon={CircleHelp}
              aria-label={t("Help")}
              onPress={() => {
                presentArticle(
                  type === "fiat" ? (business ? "18925774" : "8950801") : business ? "18925786" : "9056481",
                ).catch(reportError);
              }}
            />
          </XStack>
        </YStack>
        <ScrollView flex={1} contentContainerStyle={{ paddingBottom: insets.bottom + getTokens().space.s4.val }}>
          <YStack flex={1} gap="s3_5">
            {type !== "fiat" && (
              <>
                <AddFundsOption
                  icon={<Blocks size={24} color="iconBrandDefault" />}
                  title={t("Digital assets")}
                  subtitle={t("USDC, ETH, stocks, and more")}
                  onPress={() => {
                    router.push("/send-funds/receiver");
                  }}
                />
                {business && transfers !== "completed" && (
                  <Transfers
                    step={transfers}
                    onPress={() => {
                      router.push("/business");
                    }}
                  />
                )}
                {(!business || transfers === "completed") &&
                  (business ? hasFiat : hasFiat !== false && chain.id !== base.id) && (
                    <AddFundsOption
                      icon={<Banknote size={24} color="iconBrandDefault" />}
                      title={t("Bank transfers")}
                      subtitle={t("Pesos, dollars, or euros")}
                      disabled={isKYCApproved && !hasFiat}
                      onPress={() => {
                        router.push(
                          isKYCApproved ? { pathname: "/send-funds", params: { type: "fiat" } } : "/send-funds/welcome",
                        );
                      }}
                    />
                  )}
              </>
            )}
            {type === "fiat" && renderProviders("fiat")}
          </YStack>
        </ScrollView>
      </View>
    </SafeView>
  );
}
