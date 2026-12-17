import React from "react";
import { useTranslation } from "react-i18next";

import { Redirect, useLocalSearchParams, useRouter } from "expo-router";

import { ScrollView, XStack, YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";
import { BaseError, CallExecutionError, ContractFunctionRevertedError, isAddress } from "viem";
import { base, mainnet } from "viem/chains";
import { useEnsName } from "wagmi";

import chain from "@exactly/common/generated/chain";
import shortenHex from "@exactly/common/shortenHex";

import AddFundsOption from "./AddFundsOption";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { Banknote } from "../../generated/icons/Banknote";
import { Blocks } from "../../generated/icons/Blocks";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import { Info } from "../../generated/icons/Info";
import { Wallet } from "../../generated/icons/Wallet";
import fundingExit from "../../utils/fundingExit";
import { newMessage, presentArticle } from "../../utils/intercom";
import queryClient, { type AuthMethod } from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import { getKYCStatus, getRampProviders, origin } from "../../utils/server";
import useBusiness from "../../utils/useBusiness";
import useIsBusiness from "../../utils/useIsBusiness";
import useKYC from "../../utils/useKYC";
import ownerConfig from "../../utils/wagmi/owner";
import Transfers from "../business/Transfers";
import RampButton from "../ramp/RampButton";
import IconButton from "../shared/IconButton";
import InfoAlert from "../shared/InfoAlert";
import SafeView from "../shared/SafeView";
import Skeleton from "../shared/Skeleton";
import Text from "../shared/Text";
import View from "../shared/View";

import type { Credential } from "@exactly/common/validation";

export default function AddFunds() {
  const business = useIsBusiness();
  const { type } = useLocalSearchParams();
  const router = useRouter();
  const { t } = useTranslation();
  const { data: credential } = useQuery<Credential>({ queryKey: ["credential"] });
  const ownerAccount = credential && isAddress(credential.credentialId) ? credential.credentialId : undefined;
  const { data: ensName } = useEnsName({
    config: ownerConfig,
    chainId: mainnet.id,
    address: ownerAccount,
    query: {
      staleTime: 24 * 60 * 60 * 1000,
      retry: false,
      meta: {
        dropError: (error) => {
          if (!(error instanceof BaseError)) return false;
          const revert = error.walk((cause) => cause instanceof ContractFunctionRevertedError);
          if (
            revert instanceof ContractFunctionRevertedError &&
            (revert.raw !== undefined || !revert.reason || revert.reason.startsWith("execution reverted"))
          ) {
            return true;
          }
          const lookup = error.walk((cause) => cause instanceof BaseError && cause.name === "OffchainLookupError"); // cspell:ignore offchain
          const callback =
            lookup instanceof BaseError ? lookup.walk((cause) => cause instanceof CallExecutionError) : null;
          if (callback) reportError(callback.cause ?? callback);
          return !!lookup;
        },
      },
    },
  });

  const { data: method } = useQuery<AuthMethod>({ queryKey: ["method"] });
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

  const redirectURL = `${origin}/add-funds`;
  const {
    data: providers,
    isPending,
    isRefetching,
  } = useQuery({
    queryKey: ["ramp", "providers", countryCode, redirectURL],
    queryFn: () => getRampProviders(countryCode, redirectURL),
    enabled: business || !!countryCode,
    staleTime: 0,
  });

  const hasFiat =
    providers &&
    (providers.bridge.status === "CONTACT_SUPPORT" ||
      Object.values(providers).some(
        (p) =>
          p.onramp.currencies.some((item) => typeof item === "string") ||
          ("kycCurrencies" in p && !!p.kycCurrencies?.onramp.length) ||
          ("reviewCurrencies" in p && !!p.reviewCurrencies?.onramp.length),
      ));
  if (type === "crypto") return <Redirect href="/add-funds/assets" />;
  return (
    <SafeView fullScreen backgroundColor="backgroundMild">
      <View gap="s6" fullScreen padded>
        <YStack gap="s4_5">
          <XStack flexDirection="row" gap="s3_5" justifyContent="space-between" alignItems="center">
            <IconButton
              icon={ArrowLeft}
              aria-label={t("Back")}
              onBack={() => {
                if (router.canGoBack()) {
                  router.back();
                } else if (type === "fiat") {
                  router.replace("/add-funds");
                } else {
                  router.dismissTo(fundingExit("/(main)/(home)"));
                }
              }}
            />
            <Text emphasized subHeadline primary>
              {t(type === "fiat" ? "Bank transfers" : "Deposit")}
            </Text>
            <IconButton
              icon={CircleHelp}
              aria-label={t("Help")}
              onPress={() => {
                presentArticle(business ? (type === "fiat" ? "18925772" : "18925906") : "8950801").catch(reportError);
              }}
            />
          </XStack>
        </YStack>
        <ScrollView flex={1}>
          <YStack flex={1} gap="s3_5">
            {type !== "crypto" && type !== "fiat" && (
              <>
                {method === "siwe" && (
                  <AddFundsOption
                    icon={<Wallet width={40} height={40} color="iconBrandDefault" />}
                    title={t("With connected wallet")}
                    subtitle={
                      ownerAccount &&
                      (ensName ? `${ensName} | ${shortenHex(ownerAccount, 4, 6)}` : shortenHex(ownerAccount, 4, 6))
                    }
                    onPress={() => {
                      router.push("/add-funds/bridge");
                    }}
                  />
                )}
                <AddFundsOption
                  icon={<Blocks size={24} color="iconBrandDefault" />}
                  title={t("Digital assets")}
                  subtitle={t("USDC, ETH, stocks, and more")}
                  onPress={() => {
                    router.push("/add-funds/assets");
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
                {(!business ||
                  transfers === "completed" ||
                  (providers && "panda" in providers && providers.panda.status === "ACTIVE")) &&
                  (business ? hasFiat : hasFiat !== false && chain.id !== base.id) && (
                    <AddFundsOption
                      icon={<Banknote size={24} color="iconBrandDefault" />}
                      title={t("Bank transfers")}
                      subtitle={t("Pesos, dollars, or euros")}
                      disabled={isKYCApproved && !hasFiat}
                      onPress={() => {
                        router.push(
                          isKYCApproved ? { pathname: "/add-funds", params: { type: "fiat" } } : "/add-funds/welcome",
                        );
                      }}
                    />
                  )}
              </>
            )}
            {type === "fiat" && (business || countryCode) && isPending && (
              <View justifyContent="center" alignItems="center">
                <Skeleton width="100%" height={82} />
              </View>
            )}
            {type === "fiat" && providers && (
              <YStack gap="s5">
                {(["manteca", "bridge", "panda"] as const).map((key) => {
                  if (!(key in providers)) return null;
                  const provider = providers[key];
                  if (provider.status === "NOT_AVAILABLE") return null;
                  if (key === "bridge" && provider.status === "CONTACT_SUPPORT") {
                    if ("panda" in providers && providers.panda.status === "ACTIVE") return null;
                    return (
                      <YStack key={key} gap="s3_5">
                        <Text footnote color="uiNeutralSecondary">
                          {t("From any account")}
                        </Text>
                        <InfoAlert
                          title={t("Bank deposits aren’t available for your account.")}
                          actionText={t("Contact support")}
                          onPress={() => {
                            newMessage(t("Bank deposits aren’t available for my account.")).catch(reportError);
                          }}
                        />
                      </YStack>
                    );
                  }
                  const fiatCurrencies = provider.onramp.currencies.filter((item) => typeof item === "string");
                  const kycCurrencies = "kycCurrencies" in provider ? (provider.kycCurrencies?.onramp ?? []) : [];
                  const reviewCurrencies =
                    "reviewCurrencies" in provider ? (provider.reviewCurrencies?.onramp ?? []) : [];
                  const replacedCurrencies: readonly string[] =
                    "replacedCurrencies" in provider ? (provider.replacedCurrencies?.onramp ?? []) : [];
                  const pending = "pending" in provider.onramp ? (provider.onramp.pending ?? []) : [];
                  if (
                    fiatCurrencies.length === 0 &&
                    kycCurrencies.length === 0 &&
                    reviewCurrencies.length === 0 &&
                    pending.length === 0
                  ) {
                    return null;
                  }
                  return (
                    <YStack key={key} gap="s3_5">
                      <Text footnote color="uiNeutralSecondary">
                        {key === "manteca"
                          ? countryCode === "AR"
                            ? t("From any Argentine bank account in your name")
                            : t("From any account in your name")
                          : key === "panda"
                            ? t("From any bank account")
                            : t("From any account")}
                      </Text>
                      <YStack gap="s3_5">
                        {pending.map(({ currency, status }) => (
                          <RampButton
                            key={currency}
                            currency={currency}
                            direction="onramp"
                            provider={key}
                            status={status}
                          />
                        ))}
                        {fiatCurrencies.map((item) => {
                          if (typeof item !== "string") return null;
                          return (
                            <RampButton
                              key={item}
                              currency={item}
                              direction="onramp"
                              pending={isRefetching}
                              provider={key}
                              replaced={replacedCurrencies.includes(item)}
                              status={provider.status}
                            />
                          );
                        })}
                        {kycCurrencies.map((item) => (
                          <RampButton
                            key={item}
                            currency={item}
                            direction="onramp"
                            provider={key}
                            status="ONBOARDING"
                            verification="needed"
                          />
                        ))}
                        {reviewCurrencies.map((item) => (
                          <RampButton
                            key={item}
                            currency={item}
                            direction="onramp"
                            provider={key}
                            status="ONBOARDING"
                            verification="review"
                          />
                        ))}
                      </YStack>
                    </YStack>
                  );
                })}
              </YStack>
            )}
          </YStack>
        </ScrollView>
        <XStack gap="s4" alignItems="flex-start" borderTopWidth={1} borderTopColor="borderNeutralSoft" paddingTop="s3">
          <View>
            <Info size={16} width={16} height={16} color="uiInfoSecondary" />
          </View>
          <XStack flex={1}>
            <Text emphasized caption2 color="uiNeutralPlaceholder">
              {t("Only collateral assets earn yield and increase your credit limit.")}
              <Text
                role="link"
                cursor="pointer"
                emphasized
                caption2
                color="uiBrandSecondary"
                onPress={() => {
                  presentArticle(business ? "18925786" : "8950805").catch(reportError);
                }}
              >
                &nbsp;{t("Learn more about collateral.")}
              </Text>
            </Text>
          </XStack>
        </XStack>
      </View>
    </SafeView>
  );
}
