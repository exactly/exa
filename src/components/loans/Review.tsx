import React, { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { FadeOut } from "react-native-reanimated";

import { Redirect, useIsFocused, useLocalSearchParams, useRouter } from "expo-router";

import { ScrollView, Separator, Square, XStack, YStack } from "tamagui";

import { parse } from "valibot";
import { encodeAbiParameters, encodeFunctionData, type Address, type Hex } from "viem";
import { useBytecode, useSendCalls } from "wagmi";

import chain, { previewerAddress } from "@exactly/common/generated/chain";
import {
  exaPluginAbi,
  upgradeableModularAccountAbi,
  useReadPreviewerPreviewBorrowAtMaturity,
} from "@exactly/common/generated/hooks";
import ProposalType from "@exactly/common/ProposalType";
import shortenHex from "@exactly/common/shortenHex";
import { MATURITY_INTERVAL, WAD } from "@exactly/lib";

import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { Check } from "../../generated/icons/Check";
import { ChevronRight } from "../../generated/icons/ChevronRight";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import { X } from "../../generated/icons/X";
import { presentArticle } from "../../utils/intercom";
import Loan from "../../utils/Loan";
import reportError from "../../utils/reportError";
import useAccount from "../../utils/useAccount";
import useAsset from "../../utils/useAsset";
import useBack from "../../utils/useBack";
import useCover from "../../utils/useCover";
import useInsets from "../../utils/useInsets";
import useInstallments from "../../utils/useInstallments";
import useMarkets from "../../utils/useMarkets";
import useProposalManager from "../../utils/useProposalManager";
import { postponeRating } from "../../utils/useRating";
import useSingleMutation from "../../utils/useSingleMutation";
import exa from "../../utils/wagmi/exa";
import waitForCalls from "../../utils/waitForCalls";
import AnimatedView from "../shared/AnimatedView";
import Animation from "../shared/Animation";
import AssetLogo from "../shared/AssetLogo";
import GradientScrollView from "../shared/GradientScrollView";
import IconButton from "../shared/IconButton";
import PaymentScheduleSheet from "../shared/PaymentScheduleSheet";
import SafeView from "../shared/SafeView";
import ExaSpinner from "../shared/Spinner";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import useCascade from "../shared/useCascade";
import useTakeover from "../shared/useTakeover";
import View from "../shared/View";

export default function Review() {
  const cascade = useCascade();
  const router = useRouter();
  const back = useBack();
  const insets = useInsets();
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const { address } = useAccount();
  const [paymentScheduleShown, setPaymentScheduleShown] = useState(false);
  const { amount, installments: count, maturity, market, receiver } = parse(Loan, useLocalSearchParams());
  const { market: assetMarket, markets, timestamp, firstMaturity, borrowAvailable, maxInstallments } = useAsset(market);
  const {
    isFetching: isMarketsFetching,
    isFetchedAfterMount: isMarketsFetchedAfterMount,
    isError: isMarketsError,
  } = useMarkets({ refetchInterval: 20_000 });

  const symbol = assetMarket?.symbol.slice(3) === "WETH" ? "ETH" : assetMarket?.symbol.slice(3);
  const singleInstallment = count === 1;

  const { data: bytecode, isFetching: isBytecodeFetching } = useBytecode({
    address,
    chainId: chain.id,
    query: { enabled: !!address },
  });

  const {
    data: borrow,
    isFetching: isBorrowFetching,
    isFetchedAfterMount: isBorrowFetchedAfterMount,
    isError: isBorrowError,
  } = useReadPreviewerPreviewBorrowAtMaturity({
    address: previewerAddress,
    chainId: chain.id,
    args: market && maturity && amount ? [market, maturity, amount] : undefined,
    query: {
      enabled: !!address && !!bytecode && !!maturity && !!amount && singleInstallment,
      refetchInterval: 20_000,
    },
  });

  const { data: split, isFetching: isInstallmentsPending } = useInstallments({
    totalAmount: amount ?? 0n,
    installments: count ?? 0,
    marketAddress: market,
    maturity,
  });

  const totalAmount = singleInstallment
    ? (borrow?.assets ?? 0n)
    : (split?.installments.reduce((accumulator, current) => accumulator + current, 0n) ?? 0n);

  const installmentsAmount = singleInstallment
    ? totalAmount
    : split
      ? totalAmount / BigInt(split.installments.length)
      : 0n;

  const feeAmount = totalAmount === 0n ? 0n : totalAmount - (amount ?? 0n);

  const { mutateAsync: mutateSendCalls } = useSendCalls();
  const {
    mutateAsync: propose,
    isPending: isProposingBorrowInstallments,
    isSuccess: isProposingBorrowInstallmentsSuccess,
    error: proposeBorrowInstallmentsError,
    reset: resetProposal,
  } = useSingleMutation({
    async mutationFn() {
      if (!address) throw new Error("no account");
      if (!market) throw new Error("no market");
      if (!receiver) throw new Error("no receiver");
      if (!singleInstallment && !split) throw new Error("no installment data");
      const calls: { data: Hex; to: Address }[] = [];
      for (let index = 0; index < (count ?? 0); index++) {
        const borrowAmount = singleInstallment ? amount : split?.amounts[index];
        const borrowMaturity = BigInt(Number(maturity) + index * MATURITY_INTERVAL);
        const repayAmount = singleInstallment ? borrow?.assets : split?.installments[index];
        if (!borrowAmount || !repayAmount) throw new Error("no installment amount");
        const data = encodeFunctionData({
          functionName: "propose",
          abi: [...upgradeableModularAccountAbi, ...exaPluginAbi],
          args: [
            market,
            borrowAmount,
            ProposalType.BorrowAtMaturity,
            encodeAbiParameters(
              [
                { name: "maturity", internalType: "uint256", type: "uint256" },
                { name: "maxAssets", internalType: "uint256", type: "uint256" },
                { name: "receiver", internalType: "address", type: "address" },
              ],
              [borrowMaturity, repayAmount + (repayAmount - borrowAmount + 1n) / 2n, receiver],
            ),
          ],
        });
        calls.push({ to: address, data });
      }
      const { id } = await mutateSendCalls({
        chainId: chain.id,
        calls,
      });
      const { status } = await waitForCalls(exa, id);
      if (status === "failure") throw new Error("failed to submit borrow proposal");
    },
    onError(error) {
      if (reportError(error).authKnown) resetProposal();
      else postponeRating();
    },
  });

  const maturityLabel = useMemo(
    () =>
      new Date(Number(maturity) * 1000).toLocaleDateString(language, {
        year: "numeric",
        month: "short",
        day: "numeric",
      }),
    [maturity, language],
  );
  const rate = singleInstallment
    ? borrow && amount
      ? Number((feeAmount * WAD * 31_536_000n) / (amount * (borrow.maturity - timestamp))) / 1e18
      : 0
    : split
      ? Number(split.effectiveRate) / 1e18
      : 0;

  const pending =
    (isMarketsFetching && !isMarketsFetchedAfterMount) ||
    isBytecodeFetching ||
    (singleInstallment ? isBorrowFetching && !isBorrowFetchedAfterMount : isInstallmentsPending) ||
    (singleInstallment ? isBorrowError : isMarketsError);
  const processing = isProposingBorrowInstallments;
  const success = isProposingBorrowInstallmentsSuccess;
  const error = !!proposeBorrowInstallmentsError;
  const disabled =
    pending ||
    !address ||
    !receiver ||
    !assetMarket ||
    !bytecode ||
    (!singleInstallment && !split) ||
    (singleInstallment && !borrow);
  const statusMessage = error
    ? t("Funding failed")
    : success
      ? t("Funding request sent")
      : t("Funding request processing");

  const proposalManager = useProposalManager(chain.id);
  const takeover = useTakeover(
    error ? "error" : success ? "success" : "processing",
    error ? "error" : success && !proposalManager ? "success" : undefined,
  );

  const focused = useIsFocused();
  useCover(focused && (processing || success || error));

  if (!market || !amount || !count || !maturity || !receiver || (markets && !assetMarket))
    return <Redirect href="/loan" />;
  if (!processing && !error && !success) {
    const maturityIndex = (Number(maturity) - firstMaturity) / MATURITY_INTERVAL;
    if (markets && (maturityIndex < 0 || maturityIndex + count > maxInstallments))
      return (
        <Redirect
          href={{ pathname: "/loan/maturity", params: { market, amount: String(amount), installments: String(count) } }}
        />
      );
    if (markets && amount > borrowAvailable)
      return <Redirect href={{ pathname: "/loan/amount", params: { market, amount: String(amount) } }} />;
    return (
      <AnimatedView flex={1} exiting={FadeOut.duration(250)}>
        <SafeView fullScreen paddingBottom="s0">
          <View
            padded
            flexDirection="row"
            gap="s3_5"
            paddingBottom="s4"
            justifyContent="space-between"
            alignItems="center"
          >
            <IconButton
              icon={ArrowLeft}
              aria-label={t("Back")}
              onBack={() => {
                back(() => {
                  router.replace({
                    pathname: "/loan/receiver",
                    params: {
                      market,
                      amount: String(amount),
                      installments: String(count),
                      maturity: String(maturity),
                      receiver,
                    },
                  });
                });
              }}
            />
            <IconButton
              icon={CircleHelp}
              aria-label={t("Help")}
              onPress={() => {
                presentArticle("11541409").catch(reportError);
              }}
            />
          </View>
          <ScrollView
            backgroundColor="backgroundMild"
            showsVerticalScrollIndicator={false}
            contentContainerStyle={{ flexGrow: 1, paddingBottom: insets.bottom }}
          >
            <YStack padding="s4" gap="s4" flex={1} justifyContent="space-between">
              <YStack gap="s4">
                <Text primary emphasized body>
                  {t("Review terms")}
                </Text>
                <XStack gap="s4" alignItems="center" justifyContent="space-between">
                  <Text footnote color="uiNeutralSecondary">
                    {receiver === address ? t("You receive") : t("You send")}
                  </Text>
                  <XStack alignItems="center" gap="s2">
                    <AssetLogo height={16} symbol={symbol} width={16} />
                    <Text title3 color="uiNeutralPrimary">
                      {(Number(amount) / 10 ** (assetMarket?.decimals ?? 6)).toLocaleString(language, {
                        minimumFractionDigits: 2,
                        maximumFractionDigits: 2,
                      })}
                    </Text>
                  </XStack>
                </XStack>
                <XStack gap="s4" alignItems="center" justifyContent="space-between">
                  <Text footnote color="uiNeutralSecondary">
                    {t("Fixed {{rate}} APR", {
                      rate: rate.toLocaleString(language, {
                        style: "percent",
                        minimumFractionDigits: 2,
                        maximumFractionDigits: 2,
                      }),
                    })}
                  </Text>
                  <XStack alignItems="center" gap="s2">
                    <AssetLogo height={16} symbol={symbol} width={16} />
                    <Text title3 color="uiNeutralPrimary">
                      {(Number(feeAmount) / 10 ** (assetMarket?.decimals ?? 6)).toLocaleString(language, {
                        minimumFractionDigits: 2,
                        maximumFractionDigits: 2,
                      })}
                    </Text>
                  </XStack>
                </XStack>
                <Separator height={1} borderColor="borderNeutralSoft" />
                <YStack>
                  <XStack gap="s4" alignItems="center" justifyContent="space-between">
                    <Text footnote color="uiNeutralSecondary">
                      {t("You repay {{count}} installments of", { count })}
                    </Text>
                    <XStack alignItems="center" gap="s2">
                      <XStack alignItems="center" gap="s2">
                        <AssetLogo height={16} symbol={symbol} width={16} />
                        <Text title3 color="uiNeutralPrimary">
                          {(Number(installmentsAmount) / 10 ** (assetMarket?.decimals ?? 6)).toLocaleString(language, {
                            minimumFractionDigits: 2,
                            maximumFractionDigits: 2,
                          })}
                        </Text>
                      </XStack>
                    </XStack>
                  </XStack>
                  {singleInstallment ? null : (
                    <XStack gap="s4" alignItems="center" justifyContent="flex-end">
                      <Text footnote color="uiNeutralSecondary">
                        {t("each")}
                      </Text>
                    </XStack>
                  )}
                </YStack>
                {singleInstallment ? null : (
                  <XStack gap="s4" alignItems="center" justifyContent="space-between">
                    <Text footnote color="uiNeutralSecondary">
                      {t("Total")}
                    </Text>
                    <XStack alignItems="center" gap="s2">
                      <AssetLogo height={16} symbol={symbol} width={16} />
                      <Text title3 color="uiNeutralPrimary">
                        {(Number(totalAmount) / 10 ** (assetMarket?.decimals ?? 6)).toLocaleString(language, {
                          minimumFractionDigits: 2,
                          maximumFractionDigits: 2,
                        })}
                      </Text>
                    </XStack>
                  </XStack>
                )}
                <Separator height={1} borderColor="borderNeutralSoft" />
                <XStack gap="s4" alignItems="center" justifyContent="space-between">
                  <Text footnote color="uiNeutralSecondary">
                    {singleInstallment ? t("Installment due") : t("First installment due")}
                  </Text>
                  <Text headline color="uiNeutralPrimary">
                    {maturityLabel}
                  </Text>
                </XStack>
                {!singleInstallment && (
                  <YStack>
                    <XStack gap="s4" justifyContent="space-between">
                      <Text footnote color="uiNeutralSecondary">
                        {t("Following installments due")}
                      </Text>
                      <YStack alignItems="flex-end">
                        <Text headline color="uiNeutralPrimary">
                          {t("Every 28 days")}
                        </Text>
                      </YStack>
                    </XStack>
                    <XStack alignItems="center" justifyContent="flex-end">
                      <Text
                        cursor="pointer"
                        subHeadline
                        color="interactiveBaseBrandDefault"
                        onPress={() => {
                          setPaymentScheduleShown(true);
                        }}
                      >
                        {t("payment schedule")}
                      </Text>
                      <ChevronRight size={12} color="interactiveBaseBrandDefault" strokeWidth={2} />
                    </XStack>
                  </YStack>
                )}
                <Separator height={1} borderColor="borderNeutralSoft" />
                <XStack gap="s4" alignItems="center" justifyContent="space-between">
                  <Text footnote color="uiNeutralSecondary">
                    {t("Receiving address")}
                  </Text>
                  <Text headline color="uiNeutralPrimary">
                    {receiver === address ? t("Your Exa account") : shortenHex(receiver, 6, 8)}
                  </Text>
                </XStack>
              </YStack>
              <YStack>
                <Button
                  primary
                  onPress={() => {
                    propose(undefined, {}).catch(reportError);
                  }}
                  loading={pending}
                  disabled={disabled}
                >
                  <Button.Text>
                    {receiver === address
                      ? t("Confirm and receive {{symbol}}", { symbol })
                      : t("Confirm and borrow {{symbol}}", { symbol })}
                  </Button.Text>
                  <Button.Icon>
                    <ArrowRight />
                  </Button.Icon>
                </Button>
              </YStack>
            </YStack>
          </ScrollView>
          {singleInstallment ? null : (
            <PaymentScheduleSheet
              installmentsAmount={installmentsAmount}
              open={paymentScheduleShown}
              onClose={() => {
                setPaymentScheduleShown(false);
              }}
            />
          )}
        </SafeView>
      </AnimatedView>
    );
  }
  return (
    <View flex={1}>
      {takeover.hold(
        <GradientScrollView variant={error ? "error" : success ? (proposalManager ? "info" : "success") : "neutral"}>
          <View flex={1}>
            <YStack gap="s7" paddingBottom="s9">
              <IconButton
                alignSelf="flex-start"
                icon={X}
                aria-label={t("Close")}
                onPress={() => {
                  if (error) {
                    back(() => {
                      router.dismissTo("/activity");
                    });
                  } else {
                    router.dismissTo("/activity");
                  }
                }}
              />
              <XStack {...cascade(0)} justifyContent="center" alignItems="center">
                <Animation
                  ref={takeover.to}
                  name="status"
                  trigger={error ? "fail" : success ? "succeed" : "wait"}
                  colors={
                    success && proposalManager
                      ? { success: "uiInfoSecondary", successSoft: "interactiveBaseInformationSoftDefault" }
                      : undefined
                  }
                  width="s11"
                  height="s11"
                  margin={-8}
                  fallback={
                    <Square
                      size="s10"
                      borderRadius="r4"
                      backgroundColor={
                        error
                          ? "interactiveBaseErrorSoftDefault"
                          : success
                            ? proposalManager
                              ? "interactiveBaseInformationSoftDefault"
                              : "interactiveBaseSuccessSoftDefault"
                            : "backgroundStrong"
                      }
                    >
                      {processing && <ExaSpinner backgroundColor="transparent" color="uiNeutralPrimary" />}
                      {success && !!proposalManager && <Check size={48} color="uiInfoSecondary" strokeWidth={2} />}
                      {success && !proposalManager && <Check size={48} color="uiSuccessSecondary" strokeWidth={2} />}
                      {error && <X size={48} color="uiErrorSecondary" strokeWidth={2} />}
                    </Square>
                  }
                />
              </XStack>
              <YStack gap="s4_5" justifyContent="center" alignItems="center">
                <Text {...cascade(1)} emphasized primary body>
                  {statusMessage}
                </Text>
                <XStack {...cascade(2)} gap="s2" alignItems="center" justifyContent="center">
                  <AssetLogo height={32} symbol={symbol} width={32} />
                  <Text primary fontSize={34}>
                    {(Number(totalAmount) / 10 ** (assetMarket?.decimals ?? 6)).toLocaleString(language, {
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2,
                    })}
                  </Text>
                </XStack>
              </YStack>
            </YStack>
          </View>
          {!processing && (
            <YStack flex={2} justifyContent="flex-end" gap="s5">
              {success && (
                <Button
                  primary
                  onPress={() => {
                    router.navigate("/pending-proposals");
                  }}
                >
                  <Button.Text>{t("Go to Requests")}</Button.Text>
                  <Button.Icon>
                    <ArrowRight />
                  </Button.Icon>
                </Button>
              )}
              <Text
                hitSlop={20}
                cursor="pointer"
                alignSelf="center"
                emphasized
                footnote
                color="uiBrandSecondary"
                onPress={() => {
                  if (error) {
                    back(() => {
                      router.dismissTo("/activity");
                    });
                  } else {
                    router.dismissTo("/activity");
                  }
                }}
              >
                {error ? t("Go back") : t("Close")}
              </Text>
            </YStack>
          )}
        </GradientScrollView>,
      )}
      {takeover.overlay}
    </View>
  );
}
