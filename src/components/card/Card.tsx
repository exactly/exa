import React, { use, useEffect, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { FadeIn, FadeOut, LinearTransition } from "react-native-reanimated";

import { selectionAsync } from "expo-haptics";
import { useLocalSearchParams, useRouter } from "expo-router";

import { toast } from "@tamagui/toast";
import { ScrollView, Separator, XStack, YStack } from "tamagui";

import { startNewTrace } from "@sentry/browser";
import { startInactiveSpan, startSpan, withActiveSpan, type Span } from "@sentry/react-native";
import { CancelledError, useMutation, useQuery } from "@tanstack/react-query";
import { useBytecode } from "wagmi";

import chain from "@exactly/common/generated/chain";
import { PLATINUM_PRODUCT_ID } from "@exactly/common/panda";

import CardCarousel from "./CardCarousel";
import CardDetails from "./CardDetails";
import CardDisclaimer from "./CardDisclaimer";
import CardPIN from "./CardPIN";
import ConfirmSheet from "./ConfirmSheet";
import ManageSheet from "./ManageSheet";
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
import { Plus } from "../../generated/icons/Plus";
import { Settings } from "../../generated/icons/Settings";
import { Snowflake } from "../../generated/icons/Snowflake";
import { Trash2 } from "../../generated/icons/Trash2";
import errorToast from "../../utils/errorToast";
import { presentArticle } from "../../utils/intercom";
import { refreshNetworks } from "../../utils/networkOptions";
import openBrowser from "../../utils/openBrowser";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import {
  APIError,
  createCard,
  isOffboarded,
  setCardStatus,
  type CardActivity,
  type CardDetails as CardDetailsData,
  type Cards,
  type CardSecrets,
  type KYCStatus,
} from "../../utils/server";
import useAccount from "../../utils/useAccount";
import useBeginKYC from "../../utils/useBeginKYC";
import useBusiness from "../../utils/useBusiness";
import useCardLimit from "../../utils/useCardLimit";
import useExaPlugin from "../../utils/useExaPlugin";
import useIsBusiness from "../../utils/useIsBusiness";
import useKYC from "../../utils/useKYC";
import useTabPress from "../../utils/useTabPress";
import Banner from "../business/Banner";
import TabBarContext from "../context/TabBarContext";
import AnimatedView from "../shared/AnimatedView";
import IconButton from "../shared/IconButton";
import InfoAlert from "../shared/InfoAlert";
import LatestActivity from "../shared/LatestActivity";
import PluginUpgrade from "../shared/PluginUpgrade";
import RefreshControl from "../shared/RefreshControl";
import SafeView from "../shared/SafeView";
import Skeleton from "../shared/Skeleton";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

import type { Credential } from "@exactly/common/validation";

export default function Card() {
  const business = useIsBusiness();
  const [displayPIN, setDisplayPIN] = useState(false);
  const router = useRouter();
  const { activate, focus } = useLocalSearchParams();
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const [disclaimerShown, setDisclaimerShown] = useState(false);
  const [verificationFailureShown, setVerificationFailureShown] = useState(false);
  const [unavailableShown, setUnavailableShown] = useState(false);
  const [cardLimitShown, setCardLimitShown] = useState(false);
  const [freezeConfirmOpen, setFreezeConfirmOpen] = useState(false);
  const [manageOpen, setManageOpen] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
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
  const { data: cards } = useQuery<Cards>({ queryKey: ["cards"], enabled: false });
  const [focusId, setFocusId] = useState<string>();
  if (typeof focus === "string" && focus !== focusId) setFocusId(focus);
  useEffect(() => {
    if (focus) router.setParams({ focus: undefined });
  }, [focus, router]);
  const listed = cardDetails
    ? cards?.some(({ cardId }) => cardId === cardDetails.cardId)
      ? cards.map((card) => (card.cardId === cardDetails.cardId ? cardDetails : card))
      : [cardDetails]
    : [];
  const focused = listed.find(({ cardId }) => cardId === focusId) ?? cardDetails;

  const { increase, limit, spent, pending, processing, period } = useCardLimit(focused, !!focused);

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
  const { refetch: refetchPlugin } = useExaPlugin(chain.id);

  const { card: step, approved: companyApproved, locked, profile, requirement } = useBusiness();
  const application = locked ? profile : step;

  const scrollRef = useRef<ScrollView>(null);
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
      business ? queryClient.invalidateQueries({ queryKey: ["kyc", "panda-business"], exact: true }) : undefined,
      address ? refetchBytecode() : undefined,
      address && credential ? refetchPlugin() : undefined,
      refreshNetworks(),
    ]);
  useTabPress("card", () => {
    scrollRef.current?.scrollTo({ y: 0, animated: true });
    refresh().catch(reportError);
  });

  const beginKYC = useBeginKYC();

  const {
    mutateAsync: revealCard,
    isPending: isRevealing,
    error: revealError,
  } = useMutation({
    mutationKey: ["card", "reveal"],
    mutationFn: async function handleReveal() {
      if (queryClient.isMutating({ mutationKey: ["card", "create"] })) return;
      if (isOffboarded(cardError)) {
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
          ?.setAttribute("card.exit", isOffboarded(error) ? "offboarded" : data ? "existing" : "business")
          .setStatus(data ? { code: 1 } : { code: 2, message: isSuccess ? "failed_precondition" : "internal_error" })
          .end();
        if (isOffboarded(error)) setUnavailableShown(true);
        else if (data) queryClient.setQueryData(["card-details-open"], true);
        else if (isSuccess) router.push("/business");
        else errorToast(error, t("An error occurred. Please try again later."), { duration: 1000 });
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
            router.push("/(main)/getting-started");
          } else {
            errorToast(error, t("An error occurred. Please try again later."), { duration: 1000 });
          }
          return;
        }
      }
      try {
        const fetchSecrets = () =>
          queryClient.fetchQuery<CardSecrets>({
            queryKey: ["card", "secrets", focused?.cardId],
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
        if (isOffboarded(error)) {
          root?.setAttribute("card.exit", "offboarded").setStatus({ code: 2, message: "failed_precondition" }).end();
          setUnavailableShown(true);
          return;
        }
        if (error instanceof APIError && error.text === "no card") {
          const result = await startSpan({ name: "card.details", op: "card.details", parentSpan: root }, () =>
            refetchCard(),
          );
          if (!result.isSuccess) {
            root?.setStatus({ code: 2, message: "internal_error" }).end();
            errorToast(result.error, t("An error occurred. Please try again later."), { duration: 1000 });
            return;
          }
          if (result.data) {
            root?.setAttribute("card.exit", "existing").setStatus({ code: 1 }).end();
            queryClient.setQueryData(["card-details-open"], true);
            return;
          }
        } else if (!(error instanceof APIError) || (error.text !== "not started" && error.text !== "no kyc")) {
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
        setDisclaimerShown(true);
        return;
      }
      if (code !== "not started" && code !== "no kyc") {
        root?.setAttribute("card.exit", "kyc").setStatus({ code: 2, message: "failed_precondition" }).end();
        if (code === "bad kyc") setVerificationFailureShown(true);
        else router.push("/(main)/getting-started");
        return;
      }
      beginKYC.mutate(root, {
        onSuccess(result) {
          if (result.status === "cancel") {
            root?.setAttribute("card.exit", "kyc").setStatus({ code: 2, message: "cancelled" }).end();
            return;
          }
          const after = "code" in result.kyc ? result.kyc.code : undefined;
          root?.setAttribute("kyc.code", after);
          if (result.status === "blocked") {
            root?.setAttribute("card.exit", "kyc").setStatus({ code: 2, message: "failed_precondition" }).end();
            if (after === "bad kyc") setVerificationFailureShown(true);
            else router.push("/(main)/getting-started");
            return;
          }
          if (after === "ok" || after === "legacy kyc") setDisclaimerShown(true);
        },
        onError(error) {
          root?.setStatus({ code: 2, message: "internal_error" }).end();
          errorToast(error, t("An error occurred. Please try again later."), { duration: 1000 });
          withActiveSpan(root ?? null, () => reportError(error));
        },
      });
    },
  });

  const isRevealBusy = () =>
    isRevealing ||
    queryClient.isMutating({ mutationKey: ["card", "reveal"] }) ||
    beginKYC.isPending ||
    queryClient.getQueryData(["card-details-open"]);

  useEffect(() => {
    if (activate !== "true" || isCardPending) return;
    router.setParams({ activate: undefined });
    revealCard().catch(reportError);
  }, [activate, isCardPending, revealCard, router]);

  const {
    mutate: changeCardStatus,
    isPending: isSettingCardStatus,
    variables: optimisticCardStatus,
  } = useMutation({
    mutationKey: ["card", "status"],
    mutationFn: ({ cardId, status }: { cardId: string; status: "ACTIVE" | "DELETED" | "FROZEN" }) =>
      setCardStatus(status, cardId),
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
    retry: (_, error) => error instanceof APIError && error.code !== 409 && error.code !== 504 && !isOffboarded(error),
    retryDelay: (failureCount, error) => (error instanceof APIError ? failureCount * 5000 : 1000),
    mutationFn: async () => {
      if (!credential) return;
      await startSpan({ name: "card.create", op: "card.create", parentSpan: traceRef.current }, () => createCard());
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
      if (error instanceof APIError) traceRef.current?.setAttribute("card.reason", error.text);
      if (error instanceof APIError && error.text === "card limit reached") {
        const { data: card } = await startSpan(
          { name: "card.details", op: "card.details", parentSpan: traceRef.current },
          () => refetchCard(),
        );
        if (card) {
          traceRef.current?.setAttribute("card.exit", "existing").setStatus({ code: 1 }).end();
          queryClient.setQueryData<boolean>(["settings", "card-support-contacted"], false);
          queryClient.setQueryData(["card-details-open"], true);
          return;
        }
      }
      if (isOffboarded(error)) {
        traceRef.current
          ?.setAttribute("card.exit", "offboarded")
          .setStatus({ code: 2, message: "failed_precondition" })
          .end();
        setUnavailableShown(true);
        return;
      }
      if (error instanceof APIError && error.text === "card limit reached") {
        traceRef.current
          ?.setAttribute("card.exit", "card limit")
          .setStatus({ code: 2, message: "resource_exhausted" })
          .end();
        setCardLimitShown(true);
        return;
      }
      traceRef.current?.setStatus({ code: 2, message: "internal_error" }).end();
      withActiveSpan(traceRef.current ?? null, () => reportError(error));
      errorToast(error, t("Error activating card"), { duration: 1000 });
    },
  });

  const displayStatus =
    isSettingCardStatus && optimisticCardStatus.cardId === focused?.cardId
      ? optimisticCardStatus.status
      : focused?.status;
  return (
    <SafeView fullScreen tab backgroundColor="backgroundSoft">
      <View fullScreen backgroundColor="backgroundMild">
        <View position="absolute" top="s0" left="s0" right="s0" height="50%" backgroundColor="backgroundSoft" />
        <ScrollView
          ref={scrollRef}
          backgroundColor="transparent"
          contentContainerStyle={{ backgroundColor: "backgroundMild", paddingBottom: use(TabBarContext) }}
          showsVerticalScrollIndicator={false}
          refreshControl={<RefreshControl onRefresh={refresh} reloads />}
        >
          <View fullScreen>
            <View flex={1} gap="s5" paddingBottom="s5">
              <View alignItems="center" gap="s4" width="100%" backgroundColor="backgroundSoft" padded>
                <XStack gap="s3_5" justifyContent="space-between" alignItems="center" width="100%">
                  <Text fontSize={20} fontWeight="bold">
                    {t("My Exa Card")}
                  </Text>
                  <View display="flex" flexDirection="row" alignItems="center" gap="s4">
                    {cardDetails &&
                      !business &&
                      !(cards ?? [cardDetails]).some(({ productId }) => productId === PLATINUM_PRODUCT_ID) && (
                        <XStack
                          role="button"
                          alignItems="center"
                          gap="s2"
                          cursor="pointer"
                          onPress={() => {
                            router.push("/new-card");
                          }}
                        >
                          <Text footnote emphasized color="interactiveBaseBrandDefault">
                            {t("Add new card")}
                          </Text>
                          <Plus size={16} color="interactiveBaseBrandDefault" />
                        </XStack>
                      )}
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
                          router.push("/business");
                        }}
                      />
                    </AnimatedView>
                  )}
                {!business && isKYCInReview && !cardDetails && (
                  <InfoAlert
                    variant="warning"
                    icon={ClockAlert}
                    title={t("We’re reviewing your documents. Your card will be ready once your identity is verified.")}
                  />
                )}
                {!business &&
                  isKYCFetched &&
                  !isKYCInReview &&
                  !cardDetails &&
                  ((isBytecodeFetched && !bytecode) || !isKYCApproved) && (
                    <InfoAlert
                      title={t("Your card is awaiting activation. Follow the steps to enable it.")}
                      actionText={t("Get started")}
                      onPress={() => {
                        router.push("/(main)/getting-started");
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
                <AnimatedView layout={LinearTransition} alignItems="center" gap="s4" width="100%">
                  <CardCarousel
                    cards={listed}
                    selected={focused?.cardId}
                    revealing={isRevealing || isGeneratingCard || beginKYC.isPending}
                    frozen={displayStatus === "FROZEN"}
                    locked={isSettingCardStatus}
                    onSelect={({ cardId }) => {
                      setFocusId(cardId);
                    }}
                    onModePress={({ cardId }) => {
                      selectionAsync().catch(reportError);
                      router.push({ pathname: "/card-mode", params: { id: cardId } });
                    }}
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
                  {focused && (
                    <XStack gap="s3" width="100%" justifyContent="center">
                      <Action
                        icon={CreditCard}
                        label={t("Details")}
                        onPress={() => {
                          if (isRevealBusy()) return;
                          selectionAsync().catch(reportError);
                          revealCard().catch(reportError);
                        }}
                      />
                      <Action
                        icon={Snowflake}
                        loading={isSettingCardStatus}
                        label={displayStatus === "FROZEN" ? t("Unfreeze") : t("Freeze")}
                        role="switch"
                        aria-checked={displayStatus === "FROZEN"}
                        aria-disabled={isFetchingCard || isSettingCardStatus}
                        onPress={() => {
                          if (isFetchingCard || queryClient.isMutating({ mutationKey: ["card", "status"] })) return;
                          selectionAsync().catch(reportError);
                          if (focused.status === "FROZEN") {
                            changeCardStatus({ cardId: focused.cardId, status: "ACTIVE" });
                            return;
                          }
                          setFreezeConfirmOpen(true);
                        }}
                      />
                      <Action
                        icon={Settings}
                        label={t("Manage")}
                        onPress={() => {
                          selectionAsync().catch(reportError);
                          setManageOpen(true);
                        }}
                      />
                    </XStack>
                  )}
                  <YStack
                    borderRadius="r3"
                    borderWidth={1}
                    borderColor="borderNeutralSoft"
                    width="100%"
                    paddingHorizontal="s4"
                  >
                    {!cardDetails && (
                      <>
                        <XStack
                          alignItems="center"
                          paddingVertical="s4"
                          justifyContent="space-between"
                          cursor="pointer"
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
                          <ChevronRight color="uiBrandSecondary" size={24} />
                        </XStack>
                        <Separator borderColor="borderNeutralSoft" />
                      </>
                    )}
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
                      <XStack gap="s3" justifyContent="flex-start" alignItems="center">
                        <DollarSign size={24} color="backgroundBrand" />
                        <Text subHeadline color="uiNeutralPrimary">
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
                  </YStack>
                  {revealError && (
                    <Text color="uiErrorPrimary" fontWeight="bold">
                      {revealError.message}
                    </Text>
                  )}
                </AnimatedView>
              </View>
              <AnimatedView layout={LinearTransition} paddingHorizontal="s4" gap="s5">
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
            </View>
          </View>
        </ScrollView>
        <CardDetails
          card={focused}
          open={cardDetailsOpen ?? false}
          onClose={() => {
            queryClient.setQueryData(["card-details-open"], false);
          }}
          onOffboarded={() => {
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
          cardId={focused?.cardId}
          open={displayPIN}
          onClose={() => {
            setDisplayPIN(false);
          }}
          onOffboarded={() => {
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
        <ConfirmSheet
          open={freezeConfirmOpen}
          title={t("Freeze your card?")}
          description={t("Your card will be temporarily paused. You can unfreeze it anytime.")}
          label={t("Freeze card")}
          icon={Snowflake}
          onClose={() => {
            setFreezeConfirmOpen(false);
          }}
          onConfirm={() => {
            setFreezeConfirmOpen(false);
            if (!focused || queryClient.isMutating({ mutationKey: ["card", "status"] })) return;
            changeCardStatus({ cardId: focused.cardId, status: "FROZEN" });
          }}
        />
        <ManageSheet
          open={manageOpen}
          displayName={focused?.displayName}
          lastFour={focused?.lastFour}
          onClose={() => {
            setManageOpen(false);
          }}
          onPIN={() => {
            setManageOpen(false);
            if (isOffboarded(cardError)) {
              setUnavailableShown(true);
              return;
            }
            setDisplayPIN(true);
          }}
          onDelete={() => {
            setManageOpen(false);
            setDeleteConfirmOpen(true);
          }}
        />
        <ConfirmSheet
          danger
          open={deleteConfirmOpen}
          title={t("Delete card?")}
          description={
            focused?.lastFour
              ? t("This action can’t be undone. You are deleting card number •••• {{lastFour}}.", {
                  lastFour: focused.lastFour,
                })
              : t("This action can’t be undone.")
          }
          label={t("Delete card")}
          icon={Trash2}
          onClose={() => {
            setDeleteConfirmOpen(false);
          }}
          onConfirm={() => {
            setDeleteConfirmOpen(false);
            if (!focused || queryClient.isMutating({ mutationKey: ["card", "status"] })) return;
            changeCardStatus(
              { cardId: focused.cardId, status: "DELETED" },
              {
                onSuccess: () => {
                  toast.success(t("Card deleted"), { duration: 1000 });
                },
              },
            );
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

function Action({
  icon: Icon,
  label,
  ...properties
}: {
  "aria-checked"?: boolean;
  "aria-disabled"?: boolean;
  icon: typeof Settings;
  label: string;
  loading?: boolean;
  onPress: () => void;
  role?: "switch";
}) {
  return (
    <Button.Column secondary flex={1} flexBasis={0} gap="s2" aria-label={label} {...properties}>
      <Button
        render="div"
        accessible={false}
        width="100%"
        padding="s3_5"
        justifyContent="center"
        minHeight="auto"
        aria-hidden
      >
        <Button.Icon>
          <Icon />
        </Button.Icon>
      </Button>
      <Button.Label color="uiNeutralPrimary">{label}</Button.Label>
    </Button.Column>
  );
}
