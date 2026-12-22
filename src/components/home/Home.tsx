import React, { use, useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { FadeIn, FadeOut, LinearTransition } from "react-native-reanimated";

import { useFocusEffect, useNavigation, useRouter, type NativeStackNavigationProp } from "expo-router";

import { toast } from "@tamagui/toast";
import type { ScrollView } from "tamagui";

import { TimeToFullDisplay } from "@sentry/react-native";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useBytecode } from "wagmi";

import chain, { alchemyChains, marketUSDCAddress } from "@exactly/common/generated/chain";
import { PLATINUM_PRODUCT_ID } from "@exactly/common/panda";
import { borrowLimit, healthFactor, WAD, withdrawLimit } from "@exactly/lib";

import ArrivalSheet from "./ArrivalSheet";
import CardStatus from "./CardStatus";
import CreditLimitSheet from "./CreditLimitSheet";
import DepositsAlert from "./DepositsAlert";
import GettingStarted from "./GettingStarted";
import HomeActions from "./HomeActions";
import HomeDisclaimer from "./HomeDisclaimer";
import InstallmentsSheet from "./InstallmentsSheet";
import LocalCurrencySheet from "./LocalCurrencySheet";
import PayModeSheet from "./PayModeSheet";
import PortfolioSummary from "./PortfolioSummary";
import PromoSheet from "./PromoSheet";
import SpendingLimitSheet from "./SpendingLimitSheet";
import VisaSignatureBanner from "./VisaSignatureBanner";
import VisaSignatureModal from "./VisaSignatureSheet";
import { isUnsupported, revalidateUnsupported } from "../../utils/deployedOptions";
import errorToast from "../../utils/errorToast";
import { balancesOptions, restrictedCountries } from "../../utils/lifi";
import { refreshNetworks } from "../../utils/networkOptions";
import { moveOn } from "../../utils/onesignal";
import { isPromoActive, PROMO } from "../../utils/promo";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import { cardModeMutationOptions, isUnavailable, refusal } from "../../utils/server";
import { check } from "../../utils/update";
import useAccount from "../../utils/useAccount";
import useBeginKYC from "../../utils/useBeginKYC";
import useBusiness from "../../utils/useBusiness";
import useCardInstallments from "../../utils/useCardInstallments";
import useCardLimit from "../../utils/useCardLimit";
import useDebts from "../../utils/useDebts";
import useDeployments from "../../utils/useDeployments";
import useDeposits from "../../utils/useDeposits";
import useInsets, { useCorner } from "../../utils/useInsets";
import useIsBusiness from "../../utils/useIsBusiness";
import useKYC from "../../utils/useKYC";
import useMarkets from "../../utils/useMarkets";
import usePendingOperations from "../../utils/usePendingOperations";
import usePortfolio from "../../utils/usePortfolio";
import usePose from "../../utils/usePose";
import useTabPress from "../../utils/useTabPress";
import BenefitsSection from "../benefits/BenefitsSection";
import Banner from "../business/Banner";
import CardDetailsSheet from "../card/CardDetails";
import Unavailable from "../card/Unavailable";
import TabBarContext from "../context/TabBarContext";
import ManualRepaymentSheet from "../pay/ManualRepaymentSheet";
import OverduePayments from "../pay/OverduePayments";
import PaymentSheet from "../pay/PaymentSheet";
import RolloverIntroSheet from "../pay/RolloverIntroSheet";
import UpcomingPayments from "../pay/UpcomingPayments";
import AnimatedView from "../shared/AnimatedView";
import Band from "../shared/Band";
import InfoAlert from "../shared/InfoAlert";
import InsetScroll from "../shared/InsetScroll";
import LatestActivity from "../shared/LatestActivity";
import LiquidationAlert from "../shared/LiquidationAlert";
import Panes from "../shared/Panes";
import PluginUpgrade from "../shared/PluginUpgrade";
import ProfileHeader from "../shared/ProfileHeader";
import ProposalBanner from "../shared/ProposalBanner";
import RefreshControl from "../shared/RefreshControl";
import SafeView from "../shared/SafeView";
import View from "../shared/View";
import { defaultSwap, type Swap } from "../swaps/Swaps";

import type { ActivityItem } from "../../utils/queryClient";
import type { CardDetails, KYCStatus } from "../../utils/server";

const HEALTH_FACTOR_THRESHOLD = (WAD * 11n) / 10n;

export default function Home() {
  const business = useIsBusiness();
  const router = useRouter();
  const navigation = useNavigation<NativeStackNavigationProp<Record<string, object>>>();
  const { t } = useTranslation();
  const [creditLimitSheetOpen, setCreditLimitSheetOpen] = useState(false);
  const [installmentsSheetOpen, setInstallmentsSheetOpen] = useState(false);
  const [payModeSheetOpen, setPayModeSheetOpen] = useState(false);
  const [spendingLimitSheetOpen, setSpendingLimitSheetOpen] = useState(false);
  const [cardDetailsOpen, setCardDetailsOpen] = useState(false);
  const [unavailableShown, setUnavailableShown] = useState(false);
  const [visaSignatureModalOpen, setVisaSignatureModalOpen] = useState(false);
  const [manualRepaymentSheetOpen, setManualRepaymentSheetOpen] = useState(false);
  const [rolloverIntro, setRolloverIntro] = useState<{ chainId: number; maturity: string }>();
  const pendingModeRef = useRef(0);
  const pendingSheetOpenRef = useRef(false);

  useFocusEffect(
    useCallback(() => {
      check().catch(reportError);
      return moveOn;
    }, []),
  );

  const { address: account } = useAccount();
  const { data: bytecode, refetch: refetchBytecode } = useBytecode({
    address: account,
    chainId: chain.id,
    query: { enabled: !!account },
  });
  const deposits = useDeposits();
  const { portfolio, averageRate, allAssets, totalBalanceUSD, isPending } = usePortfolio({ deposits: deposits.data });
  const remoteChains = useMemo(
    () => [
      ...new Set(
        allAssets.flatMap(({ type, chainId }) =>
          type === "external" && chainId !== chain.id && alchemyChains.get(chainId)?.smartAccount ? [chainId] : [],
        ),
      ),
    ],
    [allAssets],
  );
  const { deployedChains, pendingChains, deployableChains } = useDeployments(account, remoteChains);
  const funded = allAssets.some(
    ({ type, chainId, usdValue }) =>
      usdValue > 0 &&
      (type === "protocol" ||
        deployableChains.has(chainId) ||
        (!pendingChains.has(chainId) && !isUnsupported(chainId, deployedChains))),
  );

  const { data: activity, isPending: activityPending } = useQuery<ActivityItem[]>({ queryKey: ["activity"] });
  const {
    isProcessing,
    proposals: { refetch: refetchPendingProposals },
  } = usePendingOperations();
  const { markets } = useMarkets();
  const { approved: isKYCApproved, status: kycStatus, isFetched: isKYCFetched } = useKYC();
  const { mutate: beginKYC, isPending: beginning } = useBeginKYC();
  const {
    data: card,
    error: cardError,
    refetch: refetchCard,
  } = useQuery<CardDetails>({
    queryKey: ["card", "details"],
    enabled: !!account && !!bytecode,
  });
  const {
    data: application,
    isFetched: applicationFetched,
    failureCount: applicationFailures,
  } = useQuery<KYCStatus>({
    queryKey: ["kyc", "panda"],
    enabled: !business && isKYCApproved && card === null,
  });
  const { current, approved, requirement, refresh: refreshBusiness } = useBusiness();
  useFocusEffect(refreshBusiness);
  const {
    increase: increaseLimit,
    usage,
    pending: cardLimitPending,
    processing: cardLimitProcessing,
    period: cardLimitPeriod,
  } = useCardLimit(card);
  const { max: maxInstallments, last: lastInstallments } = useCardInstallments();
  const { data: country } = useQuery<string>({ queryKey: ["user", "country"] });
  const stocksAvailable = !restrictedCountries.has(country ?? "");
  const [abroad] =
    activity?.flatMap((item) =>
      item.type === "panda" && item.markup && item.usdAmount > 0 && item.status !== "declined" && item.merchant.country
        ? [item.merchant.country]
        : [],
    ) ?? [];
  const { mutate: mutateMode } = useMutation({
    ...cardModeMutationOptions,
    onSuccess: (_data, mode) => {
      toast.success(mode === 0 ? t("Pay Now selected") : t("Installments selected", { count: mode }));
    },
    meta: { toast: () => [t("Failed to update pay mode")] },
  });

  function changeMode(selected: number) {
    const mode = Math.min(selected, maxInstallments);
    const pending = queryClient
      .getMutationCache()
      .findAll({ mutationKey: cardModeMutationOptions.mutationKey, status: "pending" });
    if (pending.at(-1)?.state.variables === mode) return;
    mutateMode(mode);
  }

  const { data: manualRepaymentAcknowledged } = useQuery<boolean>({ queryKey: ["manual-repayment-acknowledged"] });
  function handleModeChange(mode: number) {
    if (mode === 0 || manualRepaymentAcknowledged || (card?.mode ?? 0) > 0) {
      changeMode(mode);
      return;
    }
    pendingModeRef.current = mode;
    setManualRepaymentSheetOpen(true);
  }
  function openInstallments() {
    if (!card || card.status === "FROZEN") return;
    const inNowMode = card.mode === 0;
    if (inNowMode && !manualRepaymentAcknowledged) {
      pendingSheetOpenRef.current = true;
      handleModeChange(lastInstallments);
      return;
    }
    if (inNowMode) handleModeChange(lastInstallments);
    setInstallmentsSheetOpen(true);
  }
  function selectPayment(maturity: bigint, chainId: number) {
    navigation.setParams({ maturity: String(maturity), chainId: String(chainId) });
  }
  function openStocks() {
    queryClient.setQueryData<Swap>(["swap"], { ...defaultSwap, tokenModalOpen: true });
    router.navigate({ pathname: "/swaps", params: { filter: "stocks" } });
  }

  const overdue = useDebts().debts.find(
    ({ chainId, maturity, overdue: due }) => due && !isProcessing(maturity, chainId),
  );

  const scrollRef = useRef<ScrollView>(null);
  const sideRef = useRef<ScrollView>(null);
  const insets = useInsets();
  const corner = useCorner();
  const bottom = use(TabBarContext);
  const pose = usePose();
  const wide = pose === "wide";
  const tall = pose === "tall";
  const open = wide || tall;
  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ["activity"], exact: true }),
      queryClient.invalidateQueries({ queryKey: ["card", "details"], exact: true }),
      queryClient.invalidateQueries({ queryKey: ["kyc", "cardLimit"], exact: true }),
      queryClient.invalidateQueries({ queryKey: ["kyc", "status"], exact: true }),
      queryClient.invalidateQueries({ queryKey: ["kyc", "panda"], exact: true }),
      queryClient.invalidateQueries({ queryKey: ["ramp", "providers"] }),
      queryClient.invalidateQueries({ queryKey: balancesOptions(account).queryKey }),
      business ? queryClient.invalidateQueries({ queryKey: ["kyc", "panda-business"], exact: true }) : undefined,
      revalidateUnsupported(),
      refreshNetworks(),
      account ? refetchBytecode() : undefined,
      account && bytecode ? refetchPendingProposals() : undefined,
    ]);
  useTabPress("index", () => {
    scrollRef.current?.scrollTo({ y: 0, animated: true });
    sideRef.current?.scrollTo({ y: 0, animated: true });
    refresh().catch(reportError);
  });

  const status = (card ?? (!business && isKYCFetched && (!isKYCApproved || !bytecode))) && (
    <View gap="s5">
      {card && (
        <CardStatus
          collateral={portfolio.collateralUSD}
          creditLimit={markets ? borrowLimit(markets, marketUSDCAddress) : 0n}
          mode={card.mode}
          onCardPress={() => {
            router.navigate("/card");
          }}
          onCreditLimitInfoPress={() => {
            setCreditLimitSheetOpen(true);
          }}
          onDetailsPress={() => {
            if (isUnavailable(cardError)) {
              setUnavailableShown(true);
              return;
            }
            if (card.displayName) {
              setCardDetailsOpen(true);
              return;
            }
            refetchCard()
              .then(({ data, error }) => {
                if (isUnavailable(error)) {
                  setUnavailableShown(true);
                  return;
                }
                if (data?.displayName) {
                  setCardDetailsOpen(true);
                  return;
                }
                errorToast(error, t("An error occurred. Please try again later."), { duration: 1000 });
              })
              .catch(reportError);
          }}
          onInstallmentsPress={() => {
            setInstallmentsSheetOpen(true);
          }}
          onLearnMorePress={() => {
            setPayModeSheetOpen(true);
          }}
          onModeChange={handleModeChange}
          onSpendingLimitInfoPress={() => {
            setSpendingLimitSheetOpen(true);
          }}
          spendingLimit={markets ? withdrawLimit(markets, marketUSDCAddress) : 0n}
        />
      )}
      {card?.productId === PLATINUM_PRODUCT_ID && (
        <VisaSignatureBanner
          onPress={() => {
            setVisaSignatureModalOpen(true);
          }}
        />
      )}
      {!business && isKYCFetched && (!isKYCApproved || !bytecode) && (
        <GettingStarted beginKYC={beginKYC} beginning={beginning} isDeployed={!!bytecode} kyc={kycStatus} />
      )}
    </View>
  );
  const benefits = isKYCFetched && (
    <BenefitsSection
      onExaPress={() => {
        if (card && card.status !== "FROZEN") openInstallments();
        else router.navigate("/card");
      }}
      onStocksPress={stocksAvailable ? openStocks : undefined}
    />
  );
  const payments = (
    <>
      <OverduePayments onSelect={selectPayment} />
      <UpcomingPayments showEmpty onSelect={selectPayment} />
    </>
  );
  const latest = (
    <>
      <LatestActivity activity={activity} loading={activityPending} />
      <HomeDisclaimer />
    </>
  );
  return (
    <SafeView fullScreen tab paddingLeft="s0" paddingRight="s0" backgroundColor="backgroundSoft">
      <View fullScreen backgroundColor="backgroundMild">
        <View position="absolute" top="s0" left="s0" right="s0" height="50%" backgroundColor="backgroundSoft" />
        <Panes
          side={
            wide ? (
              <InsetScroll
                ref={sideRef}
                contentContainerStyle={{ paddingBottom: bottom }}
                refreshControl={<RefreshControl onRefresh={refresh} reloads />}
              >
                <AnimatedView layout={LinearTransition} paddingVertical="s4" paddingTop={insets.top + 16} gap="s5">
                  <View paddingHorizontal="s4" gap="s5">
                    {payments}
                  </View>
                  {benefits}
                  <View paddingHorizontal="s4" gap="s5">
                    {latest}
                  </View>
                </AnimatedView>
              </InsetScroll>
            ) : undefined
          }
        >
          <View paddingLeft={insets.left + corner.left} paddingRight={wide ? 0 : insets.right + corner.right}>
            <ProposalBanner />
          </View>
          <InsetScroll
            ref={scrollRef}
            backgroundColor="transparent"
            contentContainerStyle={{
              backgroundColor: "backgroundMild",
              paddingBottom: bottom,
            }}
            refreshControl={<RefreshControl onRefresh={refresh} reloads />}
          >
            <Band pad="s0">
              <ProfileHeader />
            </Band>
            <Band paddingVertical="s4" gap="s4">
              {overdue && (
                <InfoAlert
                  variant="error"
                  title={t("You have an overdue payment. Pay now to avoid additional interest.")}
                  actionText={t("Pay now")}
                  onPress={() => {
                    navigation.setParams({ maturity: String(overdue.maturity), chainId: String(overdue.chainId) });
                  }}
                />
              )}
              {markets && healthFactor(markets) < HEALTH_FACTOR_THRESHOLD && <LiquidationAlert />}
              {usage >= 0.9 && !cardLimitPending && !cardLimitProcessing && (
                <InfoAlert
                  variant="warning"
                  title={cardLimitPeriod.warning}
                  actionText={t("Increase spending limit")}
                  onPress={increaseLimit}
                />
              )}
              <PluginUpgrade />
              {current && (
                <AnimatedView entering={FadeIn} exiting={FadeOut}>
                  <Banner
                    step={current.step}
                    title={
                      current.id === "profile"
                        ? t("Business profile")
                        : current.id === "card"
                          ? t("Get a business Exa Card")
                          : t("Enable bank transfers")
                    }
                    description={
                      current.step === "pending"
                        ? current.id === "card" && requirement === "terms"
                          ? t("Your business is approved. Accept the terms to continue.")
                          : current.id === "card" && requirement === "representative"
                            ? t("Add the details of the person who will use the card.")
                            : t("Verify your business")
                        : current.step === "review"
                          ? current.id === "card" && approved
                            ? t("We’re reviewing the card user. Your card will be issued once approved.")
                            : t("Review takes 3 to 5 business days.")
                          : current.step === "failed" || current.step === "unavailable"
                            ? t("Contact support to continue.")
                            : t("We need more information before we can continue.")
                    }
                    onPress={() => {
                      router.navigate("/business");
                    }}
                  />
                </AnimatedView>
              )}
              {!business &&
                isKYCApproved &&
                !!bytecode &&
                card === null &&
                (applicationFetched || applicationFailures > 0) &&
                !refusal(application) &&
                application?.code !== "processing" && (
                  <InfoAlert
                    title={t("Your Exa Card is ready. Activate it to make your first purchase.")}
                    actionText={t("Activate Exa Card")}
                    onPress={() => {
                      router.navigate({ pathname: "/card", params: { activate: "true" } });
                    }}
                  />
                )}
              {deposits.failed.length > 0 && <DepositsAlert failed={deposits.failed} />}
              <AnimatedView layout={LinearTransition} gap={tall ? "s6" : "s5"} {...(tall && { flexDirection: "row" })}>
                <View {...(tall && { width: "100%", flexShrink: 1 })}>
                  <PortfolioSummary
                    averageRate={averageRate}
                    assets={allAssets}
                    pending={isPending || deposits.isPending}
                    totalBalanceUSD={totalBalanceUSD}
                  />
                </View>
                <View
                  justifyContent="flex-end"
                  marginLeft={-corner.left}
                  marginRight={-corner.right}
                  {...(tall && { width: "100%", flexShrink: 1 })}
                >
                  <HomeActions deployed={!!bytecode} funded={funded} />
                </View>
              </AnimatedView>
            </Band>
            <View flex={1} gap="s5" paddingVertical={open ? "s4" : "s5"}>
              {tall ? (
                <>
                  <View flexDirection="row" alignItems="flex-start" gap="s4" paddingHorizontal="s4">
                    {status && (
                      <View width="100%" flexShrink={1} gap="s5">
                        {status}
                      </View>
                    )}
                    <View width="100%" flexShrink={1} gap="s5">
                      {payments}
                    </View>
                  </View>
                  {benefits}
                  <View paddingHorizontal="s4" gap="s5">
                    {latest}
                  </View>
                </>
              ) : (
                <>
                  {status && <View paddingHorizontal="s4">{status}</View>}
                  {!wide && (
                    <>
                      {benefits}
                      <View paddingHorizontal="s4" gap="s5">
                        {payments}
                        {latest}
                      </View>
                    </>
                  )}
                </>
              )}
            </View>
          </InsetScroll>
        </Panes>
        <CardDetailsSheet
          open={cardDetailsOpen}
          onClose={() => {
            setCardDetailsOpen(false);
          }}
          onUnavailable={() => {
            setCardDetailsOpen(false);
            setUnavailableShown(true);
          }}
        />
        <Unavailable
          open={unavailableShown}
          onClose={() => {
            setUnavailableShown(false);
          }}
        />
        <PaymentSheet onRolloverIntro={setRolloverIntro} />
        <RolloverIntroSheet payment={rolloverIntro} onClose={() => setRolloverIntro(undefined)} />
        <InstallmentsSheet
          mode={card?.mode ?? 1}
          open={installmentsSheetOpen}
          onClose={() => {
            setInstallmentsSheetOpen(false);
          }}
          onModeChange={handleModeChange}
        />
        <Announcements abroad={abroad} promoted={!!card && card.status !== "FROZEN"} onPromoPress={openInstallments} />
        <CreditLimitSheet
          open={creditLimitSheetOpen}
          onClose={() => {
            setCreditLimitSheetOpen(false);
          }}
        />
        <ManualRepaymentSheet
          open={manualRepaymentSheetOpen}
          onClose={() => {
            pendingSheetOpenRef.current = false;
            setManualRepaymentSheetOpen(false);
          }}
          onActionPress={() => {
            queryClient.setQueryData(["manual-repayment-acknowledged"], true);
            if (card?.mode !== Math.min(pendingModeRef.current, maxInstallments)) changeMode(pendingModeRef.current);
            setManualRepaymentSheetOpen(false);
            if (pendingSheetOpenRef.current) {
              pendingSheetOpenRef.current = false;
              setInstallmentsSheetOpen(true);
            }
          }}
          penaltyRate={markets?.find(({ market }) => market === marketUSDCAddress)?.penaltyRate}
        />
        <PayModeSheet
          open={payModeSheetOpen}
          onClose={() => {
            setPayModeSheetOpen(false);
          }}
        />
        <SpendingLimitSheet
          open={spendingLimitSheetOpen}
          onClose={() => {
            setSpendingLimitSheetOpen(false);
          }}
        />
        <VisaSignatureModal
          open={visaSignatureModalOpen}
          onClose={() => {
            setVisaSignatureModalOpen(false);
          }}
        />
        <TimeToFullDisplay ready={!!markets && !!activity} />
      </View>
    </SafeView>
  );
}

function Announcements({
  abroad,
  promoted,
  onPromoPress,
}: {
  abroad?: string;
  onPromoPress: () => void;
  promoted: boolean;
}) {
  const [focused, setFocused] = useState(false);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => {
        setFocused(false);
      };
    }, []),
  );
  const { data: promoSeen } = useQuery<boolean>({ queryKey: ["settings", "promo-seen", PROMO.id] });
  const promoSheetOpen = isPromoActive() && !promoSeen && promoted && focused;
  const { data: localCurrencySeen } = useQuery<boolean>({
    queryKey: ["settings", "local-currency", abroad],
    enabled: !!abroad,
  });
  const localCurrencyOpen = !!abroad && localCurrencySeen === false && focused && !promoSheetOpen;
  return (
    <>
      <LocalCurrencySheet
        open={localCurrencyOpen}
        onClose={() => queryClient.setQueryData(["settings", "local-currency", abroad], true)}
      />
      <PromoSheet
        open={promoSheetOpen}
        onClose={() => queryClient.setQueryData(["settings", "promo-seen", PROMO.id], true)}
        onActionPress={onPromoPress}
      />
      <ArrivalSheet focused={focused && !promoSheetOpen && !localCurrencyOpen} />
    </>
  );
}
