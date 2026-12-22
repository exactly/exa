import React, { use, useEffect, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { FadeIn, FadeOut, LinearTransition } from "react-native-reanimated";

import { selectionAsync } from "expo-haptics";
import { useLocalSearchParams, useRouter } from "expo-router";

import { toast } from "@tamagui/toast";
import { Separator, Spinner, Square, XStack, YStack, type ScrollView } from "tamagui";

import { startNewTrace } from "@sentry/browser";
import { startInactiveSpan, startSpan, withActiveSpan, type Span } from "@sentry/react-native";
import { CancelledError, useMutation, useQuery } from "@tanstack/react-query";
import { useBytecode } from "wagmi";

import chain from "@exactly/common/generated/chain";

import CardDetails from "./CardDetails";
import CardDisclaimer from "./CardDisclaimer";
import CardFreezeSheet from "./CardFreezeSheet";
import CardPIN from "./CardPIN";
import ExaCard from "./exa-card/ExaCard";
import SpendingLimits from "./SpendingLimits";
import TimeoutSheet from "./TimeoutSheet";
import Unavailable from "./Unavailable";
import VerificationFailure from "./VerificationFailure";
import { ChevronRight } from "../../generated/icons/ChevronRight";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import { ClockAlert } from "../../generated/icons/ClockAlert";
import { CreditCard } from "../../generated/icons/CreditCard";
import { DollarSign } from "../../generated/icons/DollarSign";
import { Eye } from "../../generated/icons/Eye";
import { EyeOff } from "../../generated/icons/EyeOff";
import { Hash } from "../../generated/icons/Hash";
import { LockKeyhole } from "../../generated/icons/LockKeyhole";
import { Snowflake } from "../../generated/icons/Snowflake";
import errorToast from "../../utils/errorToast";
import { presentArticle } from "../../utils/intercom";
import { refreshNetworks } from "../../utils/networkOptions";
import openBrowser from "../../utils/openBrowser";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import {
  APIError,
  createCard,
  isUnavailable,
  refusal,
  setCardStatus,
  type CardActivity,
  type CardDetails as CardDetailsData,
  type CardSecrets,
  type KYCStatus,
} from "../../utils/server";
import useAccount from "../../utils/useAccount";
import useBeginKYC from "../../utils/useBeginKYC";
import useBusiness from "../../utils/useBusiness";
import useCardLimit from "../../utils/useCardLimit";
import useExaPlugin from "../../utils/useExaPlugin";
import useInsets, { useCorner } from "../../utils/useInsets";
import useIsBusiness from "../../utils/useIsBusiness";
import useKYC from "../../utils/useKYC";
import usePose from "../../utils/usePose";
import useTabPress from "../../utils/useTabPress";
import Banner from "../business/Banner";
import TabBarContext from "../context/TabBarContext";
import AnimatedView from "../shared/AnimatedView";
import Band from "../shared/Band";
import IconButton from "../shared/IconButton";
import InfoAlert from "../shared/InfoAlert";
import InsetScroll from "../shared/InsetScroll";
import LatestActivity from "../shared/LatestActivity";
import Panes from "../shared/Panes";
import PluginUpgrade from "../shared/PluginUpgrade";
import RefreshControl from "../shared/RefreshControl";
import SafeView from "../shared/SafeView";
import Skeleton from "../shared/Skeleton";
import Switch from "../shared/Switch";
import Text from "../shared/Text";
import View from "../shared/View";

import type { Credential } from "@exactly/common/validation";

export default function Card() {
  const business = useIsBusiness();
  const [displayPIN, setDisplayPIN] = useState(false);
  const router = useRouter();
  const { activate } = useLocalSearchParams();
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const [disclaimerShown, setDisclaimerShown] = useState(false);
  const [verificationFailureShown, setVerificationFailureShown] = useState(false);
  const [unavailableShown, setUnavailableShown] = useState(false);
  const [cardLimitShown, setCardLimitShown] = useState(false);
  const [refusedShown, setRefusedShown] = useState(false);
  const [freezeConfirmOpen, setFreezeConfirmOpen] = useState(false);
  const [signal, setSignal] = useState(0);

  const { data: cardDetailsOpen } = useQuery<boolean>({ queryKey: ["card-details-open"] });
  const [spendingLimitsOpen, setSpendingLimitsOpen] = useState(false);
  const { data: hidden } = useQuery<boolean>({ queryKey: ["settings", "sensitive"] });
  const { data: localCurrencyTipDismissed } = useQuery<boolean>({ queryKey: ["settings", "local-currency-tip"] });

  const { data: credential } = useQuery<Credential>({ queryKey: ["credential"] });
  const { data: purchases, isPending: purchasesPending } = useQuery<CardActivity[]>({
    queryKey: ["activity", "card"],
  });

  const {
    data: cardDetails,
    error: cardError,
    refetch: refetchCard,
    isFetching: isFetchingCard,
    isPending: isCardPending,
  } = useQuery<CardDetailsData>({ queryKey: ["card", "details"], retry: false, gcTime: 0, staleTime: 0 });

  const { increase, limit, spent, pending, processing, period } = useCardLimit(cardDetails, !!cardDetails);

  const { address } = useAccount();
  const {
    data: bytecode,
    isSuccess: isBytecodeFetched,
    refetch: refetchBytecode,
  } = useBytecode({
    address,
    chainId: chain.id,
    query: { enabled: !!address },
  });
  const { approved: isKYCApproved, review: isKYCInReview, isFetched: isKYCFetched } = useKYC();
  const { data: cardApplication } = useQuery<KYCStatus>({
    queryKey: ["kyc", "panda"],
    enabled: !business && isKYCApproved && cardDetails === null,
  });
  const refused = cardDetails === null ? refusal(cardApplication) : undefined;
  const unsupported = refused === "region";
  const reviewing = cardDetails === null && cardApplication?.code === "processing";
  const { refetch: refetchPlugin } = useExaPlugin(chain.id);

  const { card: step, approved: companyApproved, locked, profile, requirement } = useBusiness();
  const application = locked ? profile : step;

  const scrollRef = useRef<ScrollView>(null);
  const sideRef = useRef<ScrollView>(null);
  const insets = useInsets();
  const corner = useCorner();
  const bottom = use(TabBarContext);
  const pose = usePose();
  const wide = pose === "wide";
  const tall = pose === "tall";
  const traceRef = useRef<Span>(undefined);
  useEffect(
    () => () => {
      if (traceRef.current?.isRecording()) traceRef.current.setStatus({ code: 2, message: "cancelled" }).end();
    },
    [],
  );
  const refresh = () =>
    Promise.all([
      refetchCard(),
      queryClient.invalidateQueries({ queryKey: ["activity", "card"], exact: true }),
      queryClient.invalidateQueries({ queryKey: ["kyc", "cardLimit"], exact: true }),
      queryClient.invalidateQueries({ queryKey: ["kyc", "status"], exact: true }),
      queryClient.invalidateQueries({ queryKey: ["kyc", "panda"], exact: true }),
      business ? queryClient.invalidateQueries({ queryKey: ["kyc", "panda-business"], exact: true }) : undefined,
      address ? refetchBytecode() : undefined,
      address && credential ? refetchPlugin() : undefined,
      refreshNetworks(),
    ]);
  useTabPress("card", () => {
    scrollRef.current?.scrollTo({ y: 0, animated: true });
    sideRef.current?.scrollTo({ y: 0, animated: true });
    refresh().catch(reportError);
  });

  const beginKYC = useBeginKYC();

  async function offerCard(root?: Span) {
    const latest = await startSpan({ name: "kyc.panda", op: "kyc.panda", parentSpan: root }, () =>
      queryClient.fetchQuery<KYCStatus>({ queryKey: ["kyc", "panda"] }),
    ).catch((error: unknown) => {
      withActiveSpan(root ?? null, () => reportError(error));
      return null;
    });
    if (refusal(latest)) {
      root?.setAttribute("card.exit", "refused").setStatus({ code: 2, message: "failed_precondition" }).end();
      setRefusedShown(true);
      return;
    }
    if (latest?.code === "processing") {
      root?.setAttribute("card.exit", "review").setStatus({ code: 2, message: "failed_precondition" }).end();
      return;
    }
    setDisclaimerShown(true);
  }

  const {
    mutateAsync: revealCard,
    isPending: isRevealing,
    error: revealError,
  } = useMutation({
    mutationKey: ["card", "reveal"],
    mutationFn: async function handleReveal() {
      if (queryClient.isMutating({ mutationKey: ["card", "create"] })) return;
      if (isUnavailable(cardError)) {
        setUnavailableShown(true);
        return;
      }
      if (traceRef.current?.isRecording()) traceRef.current.setStatus({ code: 2, message: "cancelled" }).end();
      const root = cardDetails ? undefined : startNewTrace(() => startInactiveSpan({ name: "card", op: "card" }));
      traceRef.current = root;
      if (business && !cardDetails) {
        const { data, error, isSuccess } = await startSpan(
          { name: "card.details", op: "card.details", parentSpan: root },
          () => refetchCard(),
        );
        root
          ?.setAttribute("card.exit", isUnavailable(error) ? "offboarded" : data ? "existing" : "business")
          .setStatus(data ? { code: 1 } : { code: 2, message: isSuccess ? "failed_precondition" : "internal_error" })
          .end();
        if (isUnavailable(error)) setUnavailableShown(true);
        else if (data) queryClient.setQueryData(["card-details-open"], true);
        else if (isSuccess) router.navigate("/business");
        else errorToast(error, t("An error occurred. Please try again later."), { duration: 1000 });
        return;
      }
      if (refused) {
        root?.setAttribute("card.exit", "refused").setStatus({ code: 2, message: "failed_precondition" }).end();
        setRefusedShown(true);
        return;
      }
      if (!cardDetails) {
        const {
          data: code,
          isSuccess,
          error,
        } = await startSpan({ name: "card.account", op: "card.account", parentSpan: root }, () => refetchBytecode());
        if (!code) {
          root
            ?.setAttribute("card.exit", "no account")
            .setStatus({ code: 2, message: isSuccess ? "failed_precondition" : "internal_error" })
            .end();
          if (isSuccess) {
            router.navigate("/(main)/getting-started");
          } else {
            errorToast(error, t("An error occurred. Please try again later."), { duration: 1000 });
          }
          return;
        }
      }
      try {
        const fetchSecrets = () =>
          queryClient.fetchQuery<CardSecrets>({
            queryKey: ["card", "secrets", cardDetails?.cardId],
            staleTime: 0,
            retry: false,
          });
        const data = await (root
          ? startSpan({ name: "card.secrets", op: "card.secrets", parentSpan: root }, fetchSecrets)
          : fetchSecrets());
        if (data) {
          root?.setAttribute("card.exit", "existing").setStatus({ code: 1 }).end();
          queryClient.setQueryData(["card-details-open"], true);
          return;
        }
      } catch (error) {
        if (error instanceof CancelledError) {
          root?.setStatus({ code: 2, message: "cancelled" }).end();
          return;
        }
        if (error instanceof APIError && isUnavailable(error)) {
          root?.setAttribute("card.exit", error.text).setStatus({ code: 2, message: "failed_precondition" }).end();
          setUnavailableShown(true);
          return;
        }
        if (!(error instanceof APIError) || (error.text !== "not started" && error.text !== "no kyc")) {
          root?.setStatus({ code: 2, message: "internal_error" }).end();
          withActiveSpan(root ?? null, () => reportError(error));
          errorToast(error, t("An error occurred. Please try again later."), { duration: 1000 });
          return;
        }
      }
      const status = await startSpan({ name: "kyc.status", op: "kyc.status", parentSpan: root }, () =>
        queryClient.fetchQuery<KYCStatus>({ queryKey: ["kyc", "status"], staleTime: 0 }),
      ).catch((error: unknown) => {
        root?.setStatus({ code: 2, message: "internal_error" }).end();
        withActiveSpan(root ?? null, () => reportError(error));
        errorToast(error, t("An error occurred. Please try again later."), { duration: 1000 });
      });
      if (!status) return;
      const code = "code" in status ? status.code : undefined;
      root?.setAttribute("kyc.code", code);
      if (code === "ok" || code === "legacy kyc") {
        await offerCard(root);
        return;
      }
      if (code !== "not started" && code !== "no kyc") {
        root?.setAttribute("card.exit", "kyc").setStatus({ code: 2, message: "failed_precondition" }).end();
        if (code === "bad kyc") setVerificationFailureShown(true);
        else router.navigate("/(main)/getting-started");
        return;
      }
      const result = await beginKYC.mutateAsync(root).catch((error: unknown) => {
        root?.setStatus({ code: 2, message: "internal_error" }).end();
        errorToast(error, t("An error occurred. Please try again later."), { duration: 1000 });
        withActiveSpan(root ?? null, () => reportError(error));
      });
      if (!result) return;
      if (result.status === "cancel") {
        root?.setAttribute("card.exit", "kyc").setStatus({ code: 2, message: "cancelled" }).end();
        return;
      }
      const after = "code" in result.kyc ? result.kyc.code : undefined;
      root?.setAttribute("kyc.code", after);
      if (result.status === "blocked") {
        root?.setAttribute("card.exit", "kyc").setStatus({ code: 2, message: "failed_precondition" }).end();
        if (after === "bad kyc") setVerificationFailureShown(true);
        else router.navigate("/(main)/getting-started");
        return;
      }
      if (after === "ok" || after === "legacy kyc") await offerCard(root);
    },
  });

  const isRevealBusy = () =>
    reviewing ||
    isRevealing ||
    queryClient.isMutating({ mutationKey: ["card", "reveal"] }) ||
    beginKYC.isPending ||
    queryClient.getQueryData(["card-details-open"]);

  useEffect(() => {
    if (activate !== "true" || isCardPending) return;
    router.setParams({ activate: undefined });
    if (reviewing) return;
    revealCard().catch(reportError);
  }, [activate, isCardPending, revealCard, reviewing, router]);

  const {
    mutate: changeCardStatus,
    isPending: isSettingCardStatus,
    variables: optimisticCardStatus,
  } = useMutation({
    mutationKey: ["card", "status"],
    mutationFn: setCardStatus,
    meta: { toast: () => [t("An error occurred. Please try again later."), { duration: 1000 }] },
    onError: (error) => {
      reportError(error);
    },
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: ["card", "details"] });
    },
  });

  const {
    mutate: generateCard,
    isPending: isGeneratingCard,
    failureCount: generateCardFailures,
    submittedAt: generateSubmittedAt,
  } = useMutation({
    mutationKey: ["card", "create"],
    retry: (failureCount, error) => {
      if (
        !(error instanceof APIError) ||
        error.code === 409 ||
        error.code === 504 ||
        error.text === "already created" ||
        isUnavailable(error)
      ) {
        return false;
      }
      if (error.text !== "kyc not approved" && error.text !== "no panda") return true;
      const state = queryClient.getQueryState<KYCStatus>(["kyc", "panda"]);
      const issuer = state?.status === "success" ? state.data : undefined;
      if (refusal(issuer)) return false;
      return failureCount < 4 || issuer?.code === "ok";
    },
    retryDelay: (failureCount, error) => (error instanceof APIError ? failureCount * 5000 : 1000),
    mutationFn: async () => {
      if (!credential) return;
      await startSpan({ name: "card.create", op: "card.create", parentSpan: traceRef.current }, () =>
        createCard(),
      ).catch(async (error: unknown) => {
        if (error instanceof APIError && (error.text === "kyc not approved" || error.text === "no panda")) {
          await startSpan({ name: "kyc.panda", op: "kyc.panda", parentSpan: traceRef.current }, () =>
            queryClient.fetchQuery<KYCStatus>({ queryKey: ["kyc", "panda"], staleTime: 0 }),
          ).catch((refetchError: unknown) => {
            withActiveSpan(traceRef.current ?? null, () => reportError(refetchError));
          });
        }
        throw error;
      });
    },
    onSuccess: async () => {
      toast.success(t("Card activated!"), { duration: 1000 });
      queryClient.setQueryData<boolean>(["settings", "card-support-contacted"], false);
      const { data: card } = await startSpan(
        { name: "card.details", op: "card.details", parentSpan: traceRef.current },
        () => refetchCard(),
      );
      traceRef.current?.setAttribute("card.exit", "created").setStatus({ code: 1 }).end();
      if (card) queryClient.setQueryData(["card-details-open"], true);
    },
    onError: async (error: Error) => {
      if (!(error instanceof APIError)) {
        traceRef.current?.setStatus({ code: 2, message: "internal_error" }).end();
        withActiveSpan(traceRef.current ?? null, () => reportError(error));
        errorToast(error, t("Error activating card"), { duration: 1000 });
        return;
      }
      traceRef.current?.setAttribute("card.reason", error.text);
      if (error.text === "already created") {
        traceRef.current?.setAttribute("card.exit", "existing").setStatus({ code: 1 }).end();
        queryClient.setQueryData<boolean>(["settings", "card-support-contacted"], false);
        await queryClient.refetchQueries({ queryKey: ["card", "details"] });
        await queryClient.setQueryData(["card-details-open"], true);
        return;
      }
      if (isUnavailable(error) || error.text === "no panda") {
        traceRef.current
          ?.setAttribute("card.exit", error.text === "no panda" ? "no panda" : "offboarded")
          .setStatus({ code: 2, message: "failed_precondition" })
          .end();
        setUnavailableShown(true);
        return;
      }
      if (error.text === "card limit reached") {
        traceRef.current
          ?.setAttribute("card.exit", "card limit")
          .setStatus({ code: 2, message: "resource_exhausted" })
          .end();
        setCardLimitShown(true);
        return;
      }
      if (error.text === "kyc not approved") {
        const review = queryClient.getQueryData<KYCStatus>(["kyc", "panda"])?.code === "processing";
        traceRef.current
          ?.setAttribute("card.exit", review ? "review" : "kyc")
          .setStatus({ code: 2, message: "failed_precondition" })
          .end();
        if (!review) setRefusedShown(true);
        return;
      }
      traceRef.current?.setStatus({ code: 2, message: "internal_error" }).end();
      withActiveSpan(traceRef.current ?? null, () => reportError(error));
      errorToast(error, t("Error activating card"), { duration: 1000 });
    },
  });

  const displayStatus = isSettingCardStatus ? optimisticCardStatus : cardDetails?.status;
  const feed = (
    <AnimatedView layout={LinearTransition} gap="s5">
      <LatestActivity
        activity={purchases}
        loading={purchasesPending}
        title={t("Latest purchases")}
        emptyComponent={
          <YStack alignItems="center" justifyContent="center" gap="s4_5" padding="s4" paddingTop="s0">
            <Text textAlign="center" color="uiNeutralSecondary" emphasized title>
              💳
            </Text>
            <Text textAlign="center" color="uiBrandSecondary" emphasized headline>
              {t("Make your first purchase today!")}
            </Text>
            <Text textAlign="center" color="uiNeutralSecondary" subHeadline>
              {t("Your transactions will show up here once you start using your card.")}
            </Text>
          </YStack>
        }
      />
      <XStack gap="s4" alignItems="flex-start" paddingTop="s3" flexWrap="wrap">
        <Text caption2 color="interactiveOnDisabled">
          <Trans
            i18nKey="The Exa Card is issued by Third National pursuant to a license from Visa. Any credit issued by <protocol>Exactly Protocol</protocol> subject to its separate terms and conditions. Third National is not a party to any agreement with <protocol>Exactly Protocol</protocol> and is not responsible for any funding or credit arrangement between user and <protocol>Exactly Protocol</protocol>."
            components={{
              protocol: (
                <Text
                  role="link"
                  cursor="pointer"
                  caption2
                  color="interactiveOnDisabled"
                  textDecorationLine="underline"
                  onPress={() => {
                    openBrowser("https://exact.ly/").catch(reportError);
                  }}
                />
              ),
            }}
          />
        </Text>
      </XStack>
    </AnimatedView>
  );
  return (
    <SafeView fullScreen tab paddingLeft="s0" paddingRight="s0" backgroundColor="backgroundSoft">
      <View fullScreen backgroundColor={wide ? "backgroundSoft" : "backgroundMild"}>
        <View position="absolute" top="s0" left="s0" right="s0" height="50%" backgroundColor="backgroundSoft" />
        <Panes
          side={
            wide ? (
              <InsetScroll
                ref={sideRef}
                contentContainerStyle={{ paddingBottom: bottom }}
                refreshControl={<RefreshControl onRefresh={refresh} reloads />}
              >
                <View padding="s4" paddingTop={insets.top + 16}>
                  {feed}
                </View>
              </InsetScroll>
            ) : undefined
          }
        >
          <InsetScroll
            ref={scrollRef}
            backgroundColor="transparent"
            contentContainerStyle={{
              backgroundColor: wide ? "backgroundSoft" : "backgroundMild",
              paddingBottom: bottom,
            }}
            refreshControl={<RefreshControl onRefresh={refresh} reloads />}
          >
            <View fullScreen>
              <View flex={1} gap="s5" paddingBottom="s5">
                <Band alignItems="center" gap="s4" width="100%" paddingVertical="s4">
                  <XStack gap="s3_5" justifyContent="space-between" alignItems="center" width="100%">
                    <Text fontSize={20} emphasized>
                      {t("My Exa Card")}
                    </Text>
                    <View display="flex" flexDirection="row" alignItems="center" gap="s4">
                      <IconButton
                        icon={hidden ? EyeOff : Eye}
                        color="uiNeutralSecondary"
                        aria-label={hidden ? t("Show sensitive") : t("Hide sensitive")}
                        onPress={() => {
                          queryClient.setQueryData(["settings", "sensitive"], !hidden);
                        }}
                      />
                      <IconButton
                        icon={CircleHelp}
                        color="uiNeutralSecondary"
                        aria-label={t("Help")}
                        onPress={() => {
                          presentArticle(business ? (cardDetails ? "18925769" : "18925766") : "10022626").catch(
                            reportError,
                          );
                        }}
                      />
                    </View>
                  </XStack>
                  {!cardDetails &&
                    (application === "pending" || application === "review" || application === "action") && (
                      <AnimatedView entering={FadeIn} exiting={FadeOut} alignSelf="stretch">
                        <Banner
                          step={application}
                          title={t("Get a business Exa Card")}
                          description={
                            application === "pending"
                              ? requirement === "terms"
                                ? t("Your business is approved. Accept the terms to continue.")
                                : requirement === "representative"
                                  ? t("Add the details of the person who will use the card.")
                                  : t("Finish your business account set up")
                              : application === "review"
                                ? companyApproved
                                  ? t("We’re reviewing the card user. Your card will be issued once approved.")
                                  : t("Review takes 3 to 5 business days.")
                                : t("We need more information before we can continue.")
                          }
                          onPress={() => {
                            router.navigate("/business");
                          }}
                        />
                      </AnimatedView>
                    )}
                  {!business && (isKYCInReview || reviewing) && !cardDetails && (
                    <InfoAlert
                      variant="warning"
                      icon={ClockAlert}
                      title={t(
                        "We’re reviewing your documents. Your card will be ready once your identity is verified.",
                      )}
                    />
                  )}
                  {!business && refused && (
                    <InfoAlert
                      title={
                        unsupported
                          ? t("We can’t issue cards for your ID’s issuing country or country of residence yet")
                          : t("We can’t issue a card for your account")
                      }
                      actionText={t("Learn more")}
                      onPress={() => {
                        setRefusedShown(true);
                      }}
                    />
                  )}
                  {!business &&
                    isKYCFetched &&
                    !isKYCInReview &&
                    !cardDetails &&
                    !refused &&
                    ((isBytecodeFetched && !bytecode) || !isKYCApproved) && (
                      <InfoAlert
                        title={t("Your card is awaiting activation. Follow the steps to enable it.")}
                        actionText={t("Get started")}
                        onPress={() => {
                          router.navigate("/(main)/getting-started");
                        }}
                      />
                    )}
                  <PluginUpgrade />
                  {cardDetails && !localCurrencyTipDismissed && (
                    <InfoAlert
                      title={t(
                        "When a terminal asks, always pay in local currency. Paying in dollars can cost up to 18% more.",
                      )}
                      onDismiss={() => {
                        queryClient.setQueryData(["settings", "local-currency-tip"], true);
                      }}
                    />
                  )}
                  <AnimatedView
                    layout={LinearTransition}
                    alignItems="center"
                    gap="s4"
                    width="100%"
                    {...(tall && { flexDirection: "row" })}
                  >
                    <View width={tall ? "50%" : "100%"} flexShrink={tall ? 1 : undefined}>
                      <ExaCard
                        disabled={unsupported}
                        revealing={isRevealing || isGeneratingCard || beginKYC.isPending}
                        frozen={displayStatus === "FROZEN"}
                        onPress={() => {
                          if (isRevealBusy()) return;
                          if (isGeneratingCard) {
                            refetchCard()
                              .then(({ data, error }) => {
                                if (error) reportError(error);
                                else if (data) queryClient.setQueryData(["card-details-open"], true);
                                else setSignal((previous) => previous + 1);
                              })
                              .catch(reportError);
                            return;
                          }
                          revealCard().catch(reportError);
                        }}
                      />
                    </View>
                    <YStack
                      borderRadius="r3"
                      borderWidth={1}
                      borderColor="borderNeutralSoft"
                      {...(tall
                        ? { width: "50%", flexShrink: 1 }
                        : { alignSelf: "stretch", marginLeft: -corner.left, marginRight: -corner.right })}
                      paddingHorizontal="s4"
                    >
                      <XStack
                        alignItems="center"
                        paddingVertical="s4"
                        justifyContent="space-between"
                        cursor={reviewing ? "default" : "pointer"}
                        opacity={reviewing || unsupported ? 0.5 : 1}
                        aria-disabled={reviewing}
                        onPress={() => {
                          if (isRevealBusy()) return;
                          selectionAsync().catch(reportError);
                          revealCard().catch(reportError);
                        }}
                      >
                        <XStack gap="s3" justifyContent="flex-start" alignItems="center">
                          <CreditCard size={24} color="interactiveBaseBrandDefault" fontWeight="bold" />
                          <Text subHeadline color="uiNeutralPrimary">
                            {t("Card details")}
                          </Text>
                        </XStack>
                        {unsupported ? (
                          <LockKeyhole color="uiNeutralSecondary" size={24} />
                        ) : (
                          <ChevronRight color="uiBrandSecondary" size={24} />
                        )}
                      </XStack>

                      {!unsupported && <Separator borderColor="borderNeutralSoft" />}

                      {cardDetails && (
                        <>
                          <XStack
                            role="switch"
                            aria-checked={displayStatus === "FROZEN"}
                            aria-label={t("Freeze card")}
                            aria-disabled={isFetchingCard || isSettingCardStatus}
                            justifyContent="space-between"
                            paddingVertical="s4"
                            alignItems="center"
                            cursor="pointer"
                            onPress={() => {
                              if (isFetchingCard || queryClient.isMutating({ mutationKey: ["card", "status"] })) return;
                              selectionAsync().catch(reportError);
                              if (cardDetails.status === "FROZEN") {
                                changeCardStatus("ACTIVE");
                                return;
                              }
                              setFreezeConfirmOpen(true);
                            }}
                          >
                            <XStack alignItems="center" gap="s3">
                              <Square size="s5">
                                {isSettingCardStatus ? (
                                  <Spinner width="s5" color="interactiveBaseBrandDefault" alignSelf="flex-start" />
                                ) : (
                                  <Snowflake size={24} color="interactiveBaseBrandDefault" fontWeight="bold" />
                                )}
                              </Square>
                              <Text subHeadline color="uiNeutralPrimary">
                                {t("Freeze card")}
                              </Text>
                            </XStack>
                            <Switch checked={displayStatus === "FROZEN"}>
                              <Switch.Thumb />
                            </Switch>
                          </XStack>
                          <Separator borderColor="borderNeutralSoft" />
                        </>
                      )}

                      {cardDetails && (
                        <>
                          <XStack
                            alignItems="center"
                            paddingVertical="s4"
                            justifyContent="space-between"
                            cursor="pointer"
                            onPress={() => {
                              selectionAsync().catch(reportError);
                              if (isUnavailable(cardError)) {
                                setUnavailableShown(true);
                                return;
                              }
                              setDisplayPIN(true);
                            }}
                          >
                            <XStack gap="s3" justifyContent="flex-start" alignItems="center">
                              <Hash size={24} color="backgroundBrand" />
                              <Text subHeadline color="uiNeutralPrimary">
                                {t("View PIN number")}
                              </Text>
                            </XStack>
                            <ChevronRight color="uiBrandSecondary" size={24} />
                          </XStack>
                          <Separator borderColor="borderNeutralSoft" />
                        </>
                      )}

                      {!unsupported && (
                        <XStack
                          alignItems="center"
                          paddingVertical="s4"
                          justifyContent="space-between"
                          cursor="pointer"
                          gap="s3"
                          onPress={() => {
                            if (!limit) return;
                            selectionAsync().catch(reportError);
                            setSpendingLimitsOpen(true);
                          }}
                        >
                          <XStack flexShrink={1} gap="s3" justifyContent="flex-start" alignItems="center">
                            <DollarSign size={24} color="backgroundBrand" />
                            <Text flexShrink={1} subHeadline color="uiNeutralPrimary">
                              {period.limit}
                            </Text>
                          </XStack>
                          <XStack alignItems="center">
                            {limit ? (
                              <>
                                <Text caption emphasized color="uiBrandSecondary">
                                  {`$${(limit - spent).toLocaleString(language, {
                                    style: "decimal",
                                    maximumFractionDigits: 0,
                                  })}`}
                                </Text>
                                <ChevronRight color="uiBrandSecondary" size={24} />
                              </>
                            ) : isFetchingCard ? (
                              <Skeleton width={100} height={16} />
                            ) : null}
                          </XStack>
                        </XStack>
                      )}
                    </YStack>
                  </AnimatedView>
                  {revealError && (
                    <Text color="uiErrorPrimary" emphasized>
                      {revealError.message}
                    </Text>
                  )}
                </Band>
                {!wide && <View paddingHorizontal="s4">{feed}</View>}
              </View>
            </View>
          </InsetScroll>
        </Panes>
        <CardDetails
          open={cardDetailsOpen ?? false}
          onClose={() => {
            queryClient.setQueryData(["card-details-open"], false);
          }}
          onUnavailable={() => {
            queryClient.setQueryData(["card-details-open"], false);
            setUnavailableShown(true);
          }}
        />
        <SpendingLimits
          open={spendingLimitsOpen}
          limit={limit}
          spent={spent}
          title={period.title}
          increase={increase}
          pending={pending}
          processing={processing}
          onClose={() => {
            setSpendingLimitsOpen(false);
          }}
        />
        <CardPIN
          open={displayPIN}
          onClose={() => {
            setDisplayPIN(false);
          }}
          onUnavailable={() => {
            setDisplayPIN(false);
            setUnavailableShown(true);
          }}
        />
        <CardDisclaimer
          open={disclaimerShown}
          onActionPress={() => {
            setDisclaimerShown(false);
            if (queryClient.isMutating({ mutationKey: ["card", "create"] })) return;
            generateCard();
          }}
          onClose={() => {
            if (!queryClient.isMutating({ mutationKey: ["card", "create"] })) {
              traceRef.current
                ?.setAttribute("card.exit", "disclaimer")
                .setStatus({ code: 2, message: "cancelled" })
                .end();
            }
            setDisclaimerShown(false);
          }}
        />
        <VerificationFailure
          open={verificationFailureShown}
          onClose={() => {
            setVerificationFailureShown(false);
          }}
        />
        <CardFreezeSheet
          open={freezeConfirmOpen}
          onClose={() => {
            setFreezeConfirmOpen(false);
          }}
          onConfirm={() => {
            setFreezeConfirmOpen(false);
            if (queryClient.isMutating({ mutationKey: ["card", "status"] })) return;
            changeCardStatus("FROZEN");
          }}
        />
        <Unavailable
          open={unavailableShown}
          onClose={() => {
            setUnavailableShown(false);
          }}
        />
        <Unavailable
          open={cardLimitShown}
          message={t(
            "Hi! I can’t activate my Exa Card because I’ve reached the maximum number of cards. Could you help me?",
          )}
          onClose={() => {
            setCardLimitShown(false);
          }}
        />
        <Unavailable
          open={refusedShown}
          refusal={refusal(cardApplication)}
          onClose={() => {
            setRefusedShown(false);
          }}
        />
        <TimeoutSheet
          failureCount={generateCardFailures}
          signal={signal}
          pending={isGeneratingCard}
          submittedAt={generateSubmittedAt}
        />
      </View>
    </SafeView>
  );
}
