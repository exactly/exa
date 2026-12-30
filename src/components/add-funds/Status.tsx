import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Platform, Pressable } from "react-native";

import { Redirect, useLocalSearchParams, useRouter } from "expo-router";

import { toast } from "@tamagui/toast";
import { ScrollView, Spinner, YStack } from "tamagui";

import { spanToJSON, startNewTrace } from "@sentry/browser";
import { startInactiveSpan, type Span } from "@sentry/react-native";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";

import BridgeDisclaimer from "./BridgeDisclaimer";
import MantecaDisclaimer from "./MantecaDisclaimer";
import RampWebView from "./RampWebView";
import denied from "../../assets/images/denied.svg";
import documents from "../../assets/images/documents.webp";
import faceId from "../../assets/images/face-id.svg";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { Headset } from "../../generated/icons/Headset";
import { X } from "../../generated/icons/X";
import completeOnboarding, { livenessResult, onboardingIntentKey } from "../../utils/completeOnboarding";
import { isValidCurrency } from "../../utils/currencies";
import fundingExit from "../../utils/fundingExit";
import { newMessage } from "../../utils/intercom";
import openBrowser from "../../utils/openBrowser";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import { getBridgeLink, getRampProviders, origin, startRampOnboarding, type RampProviders } from "../../utils/server";
import useBack from "../../utils/useBack";
import IconButton from "../shared/IconButton";
import Image from "../shared/Image";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import ThemedSvg from "../shared/ThemedSvg";
import View from "../shared/View";

export default function Status() {
  const { t } = useTranslation();
  const router = useRouter();
  const back = useBack();

  const { currency, network, status, pending, poll, provider, direction, liveness } = useLocalSearchParams<{
    currency?: string;
    direction?: string;
    liveness?: string;
    network?: string;
    pending?: string;
    poll?: string;
    provider?: string;
    status: string;
  }>();
  const validCurrency = isValidCurrency(currency);
  const isCrypto = !!network;
  const isOnboarding = status === "ONBOARDING";
  const isPending = pending === "true";
  const offramp = direction === "offramp";
  const ramp = offramp ? "offramp" : "onramp";
  const typedProvider = provider === "bridge" || (offramp && provider !== "manteca") ? "bridge" : "manteca";
  const intentKey = onboardingIntentKey(typedProvider, ramp);
  const intent = queryClient.getQueryData<{ acceptedTermsId?: string }>(intentKey);
  const acceptedTermsId = intent?.acceptedTermsId;

  const [timedOut, setTimedOut] = useState(!isPending);
  const traceRef = useRef<Span>(undefined);
  useEffect(() => {
    const key = ["ramp", "trace", typedProvider, ramp];
    const link = queryClient.getQueryData<Span>(key);
    queryClient.removeQueries({ queryKey: key, exact: true });
    if (!isOnboarding && !isPending && status !== "CONTACT_SUPPORT") return;
    const attributes = {
      "ramp.provider": typedProvider,
      "ramp.direction": ramp,
      "ramp.currency": currency,
      "ramp.network": network,
      "ramp.status": status,
      "ramp.pending": isPending,
    };
    const root = link
      ? startInactiveSpan({
          name: "ramp.status",
          op: "ramp.status",
          attributes,
          parentSpan: link,
          forceTransaction: true,
        })
      : startNewTrace(() => startInactiveSpan({ name: "ramp.status", op: "ramp.status", attributes }));
    traceRef.current = root;
    return () => {
      if (!spanToJSON(root).status) root.setStatus({ code: 2, message: "cancelled" });
      root.end();
    };
  }, []); // eslint-disable-line @eslint-react/exhaustive-deps -- one trace per visit
  const [verificationURI, setVerificationURI] = useState<string>();
  useEffect(() => {
    if (!verificationURI) return;
    return () => {
      queryClient.invalidateQueries({ queryKey: ["ramp", "providers"] }).catch(reportError);
    };
  }, [verificationURI]);
  useEffect(() => {
    if (!isPending) return;
    const timeout = setTimeout(() => setTimedOut(true), 5000);
    return () => clearTimeout(timeout);
  }, [isPending]);

  const { data: countryCode } = useQuery<string>({ queryKey: ["user", "country"] });
  const redirectURL = `${origin}/${offramp ? "send-funds" : "add-funds"}`;
  const providersOptions = {
    queryKey: ["ramp", "providers", countryCode, redirectURL],
    queryFn: () => getRampProviders(countryCode, redirectURL),
  };
  const repairKey = ["ramp", "repair", typedProvider, ramp, currency];
  const { data: repair } = useQuery<"done" | "review" | null>({
    queryKey: repairKey,
    queryFn: () => null,
    initialData: null,
    staleTime: Infinity,
  });
  function blocked(data?: RampProviders) {
    if (!currency || !isOnboarding || typedProvider !== "bridge" || data?.bridge.status !== "ACTIVE") return;
    return {
      review:
        "reviewCurrencies" in data.bridge &&
        !!(data.bridge.reviewCurrencies?.[offramp ? "off" : "on"] as readonly string[] | undefined)?.includes(currency),
      kyc:
        "kycCurrencies" in data.bridge &&
        !!(data.bridge.kycCurrencies?.[offramp ? "off" : "on"] as readonly string[] | undefined)?.includes(currency),
    };
  }
  const {
    data: providers,
    isFetching,
    isFetchedAfterMount,
  } = useQuery({
    ...providersOptions,
    enabled: (isPending ? timedOut : isOnboarding) && !!countryCode,
  });
  const bridge = providers?.bridge;
  const kycLink = bridge && "kycLink" in bridge ? bridge.kycLink : undefined;
  const providerStatus = providers?.[typedProvider].status;
  const declaration = isOnboarding && typedProvider === "manteca" ? providers?.manteca.declaration : undefined;
  const received = declaration === "review";
  const blocking = blocked(providers);
  const inReview = !!blocking && (blocking.review || (repair === "review" && blocking.kyc));
  const needsMoreInfo =
    isOnboarding &&
    typedProvider === "bridge" &&
    kycLink !== undefined &&
    !inReview &&
    (providerStatus !== "ACTIVE" || !!blocking?.kyc);
  const needsSupport = status === "CONTACT_SUPPORT" || providerStatus === "CONTACT_SUPPORT";
  const [opening, setOpening] = useState(false);
  if (
    !opening &&
    isOnboarding &&
    typedProvider === "manteca" &&
    providerStatus === "ONBOARDING" &&
    (!liveness || isFetchedAfterMount)
  ) {
    setOpening(true);
  }
  const needsLiveness =
    isOnboarding &&
    typedProvider === "manteca" &&
    !opening &&
    !!intent &&
    !!liveness &&
    (providerStatus === "NOT_STARTED" || (providerStatus === undefined && liveness === "required"));
  const { data: linkOpened } = useQuery<boolean>({
    queryKey: ["ramp", "liveness", "opened"],
    queryFn: () => false,
    initialData: false,
    staleTime: Infinity,
  });
  const { data: isMiniApp } = useQuery<boolean>({ queryKey: ["is-miniapp"] });
  const {
    data: link,
    dataUpdatedAt: linkUpdatedAt,
    isFetching: fetchingLink,
    isStale: staleLink,
    // eslint-disable-next-line @tanstack/query/exhaustive-deps -- router is stable
  } = useQuery({
    queryKey: ["ramp", "liveness", "manteca"],
    queryFn: async ({ signal }) => {
      const result = livenessResult(await startRampOnboarding({ provider: "manteca" }, undefined, { signal }));
      if (result?.code === "liveness pending" && !signal.aborted)
        router.setParams({ liveness: "pending", poll: "true" });
      return result?.code === "liveness required" ? result.url : null;
    },
    enabled: Platform.OS === "web" && needsLiveness && liveness === "required" && !linkOpened,
    staleTime: 60_000,
  });
  const livenessLink = staleLink ? undefined : link;

  const pendingPollsRef = useRef(0);
  // eslint-disable-next-line @tanstack/query/exhaustive-deps -- router is stable
  const { data: onboarding } = useQuery({
    queryKey: ["ramp", "onboarding", typedProvider, acceptedTermsId, currency, network, offramp],
    queryFn:
      !declaration &&
      ((poll === "true" && !!intent) || (opening && providerStatus === "NOT_STARTED")) &&
      currency &&
      timedOut
        ? async ({ signal }) => {
            const result =
              (await completeOnboarding(
                router,
                currency,
                typedProvider,
                acceptedTermsId,
                network,
                offramp ? "offramp" : "onramp",
                { poll: true, signal, trace: traceRef.current },
              )) ?? null;
            pendingPollsRef.current = result === "liveness pending" ? pendingPollsRef.current + 1 : 0;
            return result;
          }
        : skipToken,
    refetchInterval: ({ state }) =>
      state.data === "liveness pending"
        ? Math.min(5000 * 2 ** Math.max(pendingPollsRef.current - 1, 0), 60_000)
        : false,
    gcTime: 0,
    meta: { events: ["kyc", "ramp"] },
  });
  useEffect(() => {
    if (onboarding === "liveness pending" && liveness !== "pending") router.setParams({ liveness: "pending" });
  }, [onboarding, liveness, router]);
  const bridgeAvailable =
    !!currency &&
    !!bridge &&
    bridge[offramp ? "off" : "on"].currencies.some(
      (item) => (typeof item === "string" ? item : item.currency) === currency,
    );

  useEffect(() => {
    if ((isOnboarding || isPending) && providerStatus === "ACTIVE" && currency) {
      if (typedProvider === "bridge" && (offramp || !isCrypto) && !bridgeAvailable) return;
      const root = traceRef.current;
      root?.setAttribute("ramp.state", "active").setStatus({ code: 1 }).end();
      queryClient.removeQueries({ queryKey: onboardingIntentKey(typedProvider, offramp ? "offramp" : "onramp") });
      if (offramp && typedProvider === "manteca") {
        router.replace({ pathname: "/send-funds/offramp-recipient", params: { currency } });
      } else if (offramp) {
        router.replace({ pathname: "/send-funds/recipients", params: { currency, provider: typedProvider } });
      } else if (isCrypto) {
        router.replace({
          pathname: "/add-funds/add-crypto",
          params: { provider: typedProvider, currency, network },
        });
      } else {
        if (root) queryClient.setQueryData(["ramp", "trace", typedProvider, "onramp"], root);
        router.replace({ pathname: "/add-funds/ramp", params: { currency, provider: typedProvider } });
      }
    }
  }, [
    isOnboarding,
    isPending,
    currency,
    isCrypto,
    network,
    router,
    typedProvider,
    offramp,
    bridgeAvailable,
    providerStatus,
  ]);

  const abortRef = useRef<AbortController>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    abortRef.current = controller;
    return () => controller.abort();
  }, []);

  const ready = !isPending || (timedOut && (!isFetching || isFetchedAfterMount));
  const shown = needsMoreInfo
    ? "needs info"
    : inReview || received
      ? "in review"
      : needsSupport
        ? "support"
        : isOnboarding
          ? "waiting"
          : "failed";
  useEffect(() => {
    if (ready) traceRef.current?.setAttribute("ramp.state", shown);
  }, [ready, shown]);

  const { mutate: verify, isPending: verifying } = useMutation({
    mutationFn: async (popup?: "browser" | null | Window) => {
      const before = queryClient.getQueryState(["ramp", "liveness", "manteca"])?.dataUpdatedAt;
      let url: string | undefined;
      try {
        if (!currency) return;
        await completeOnboarding(router, currency, "manteca", undefined, network, ramp, {
          signal: abortRef.current?.signal,
        });
        const state = queryClient.getQueryState<null | string>(["ramp", "liveness", "manteca"]);
        if (state?.data && state.dataUpdatedAt !== before) url = state.data;
      } finally {
        if (popup === "browser") {
          if (url) await openBrowser(url).then(setLinkOpened, reportError);
        } else if (popup === null) {
          if (url && openTab(url)) setLinkOpened();
          else if (url) toast.error(t("Allow pop-ups for this site, then tap again."));
        } else if (popup && url) {
          setLinkOpened();
          popup.opener = null;
          popup.location.href = url;
        } else popup?.close();
      }
    },
  });

  const { mutate: launch, isPending: launching } = useMutation({
    mutationFn: (url: string) => openBrowser(url),
    onSuccess: () => setLinkOpened(),
    onError: (error) => reportError(error),
  });

  const { mutate: openKYC, isPending: openingKYC } = useMutation({
    mutationFn: () => getBridgeLink(providersOptions, (item) => ("kycLink" in item ? item.kycLink : undefined)),
    onSuccess: setVerificationURI,
    onError: () => {
      toast.error(t("Something went wrong. Please try again."), { duration: 1000 });
    },
  });

  if (!validCurrency && !isCrypto) return <Redirect href={offramp ? "/send-funds" : "/add-funds"} />;
  if (declaration && !received && isFetchedAfterMount) {
    return (
      <Redirect
        href={{
          pathname: offramp ? "/send-funds/kyc" : "/add-funds/kyc",
          params: { currency, provider: typedProvider, kycCode: "missing fields", direction: ramp },
        }}
      />
    );
  }

  function handleClose() {
    queryClient.removeQueries({ queryKey: intentKey });
    router.dismissTo(fundingExit("/(main)/(home)"));
  }

  if (verificationURI) {
    return (
      <SafeView fullScreen>
        <View padded alignSelf="flex-start">
          <IconButton icon={ArrowLeft} aria-label={t("Back")} onClose={() => setVerificationURI(undefined)} />
        </View>
        <RampWebView
          uri={verificationURI}
          redirectURL={redirectURL}
          onRedirect={(_, completed) => {
            traceRef.current?.setAttribute("ramp.link", completed ? "complete" : "exit");
            setVerificationURI(undefined);
            if (!completed || providerStatus !== "ACTIVE") return;
            queryClient.setQueryData(repairKey, "review");
            setTimeout(() => queryClient.setQueryData(repairKey, "done"), 60_000);
          }}
          onError={() => {
            traceRef.current?.setAttribute("ramp.link", "error");
            setVerificationURI(undefined);
            toast.error(t("Something went wrong. Please try again."), { duration: 1000 });
          }}
        />
      </SafeView>
    );
  }

  return (
    <SafeView fullScreen>
      <View gap="s4_5" fullScreen padded>
        {needsMoreInfo || needsLiveness ? (
          <View alignItems="flex-start">
            <IconButton
              icon={ArrowLeft}
              aria-label={t("Back")}
              onBack={() => {
                queryClient.removeQueries({ queryKey: intentKey });
                back(() => {
                  router.dismissTo("/(main)/(home)");
                });
              }}
            />
          </View>
        ) : null}
        <ScrollView flex={1}>
          <View flex={1} gap="s4_5">
            <YStack flex={1} padding="s4" gap="s6">
              <YStack flex={1} justifyContent="center">
                <View width="100%" aspectRatio={1} justifyContent="center" alignItems="center">
                  {needsMoreInfo || received ? (
                    <Image source={documents} contentFit="contain" width="100%" height="100%" paddingHorizontal="s7" />
                  ) : isOnboarding || needsSupport ? (
                    <ThemedSvg xml={faceId} width="100%" height="100%" />
                  ) : (
                    <ThemedSvg xml={denied} width="100%" height="100%" />
                  )}
                </View>
                <YStack gap="s4" alignSelf="center">
                  <Text title emphasized textAlign="center" color="interactiveTextBrandDefault">
                    {needsMoreInfo
                      ? t("Bridge needs more information")
                      : needsLiveness
                        ? t("Verify your identity")
                        : inReview
                          ? t("Verification in review")
                          : needsSupport
                            ? t("We couldn’t complete your verification")
                            : isOnboarding
                              ? received
                                ? t("We got your declaration")
                                : t("Almost there!")
                              : t("Verification failed")}
                  </Text>
                  <Text
                    color={needsSupport || needsMoreInfo ? "uiNeutralSecondary" : "uiNeutralPlaceholder"}
                    footnote
                    textAlign="center"
                  >
                    {needsMoreInfo
                      ? providerStatus === "ACTIVE" && currency
                        ? t("Bridge needs a few more details to enable {{currency}}.", { currency })
                        : t("Bridge needs a few more details before creating your account.")
                      : needsLiveness
                        ? liveness === "pending"
                          ? Platform.OS === "web"
                            ? t("Your selfie check is almost ready.")
                            : t("Your selfie check is almost ready. It opens in a few seconds.")
                          : linkOpened
                            ? t("We’re checking your selfie. If you didn’t finish it, continue your verification.")
                            : currency === "BRL"
                              ? t("Take a quick selfie so we can open an account in your name.")
                              : offramp
                                ? t("Complete your verification to send funds.")
                                : t("Complete your verification to add funds.")
                        : inReview
                          ? t("Bridge is reviewing your details. {{currency}} will be available soon.", { currency })
                          : needsSupport
                            ? t("Reach out to our support team and we’ll get you back on track.")
                            : isOnboarding
                              ? received
                                ? offramp
                                  ? t("Manteca is reviewing it. We’ll let you know when you can send {{currency}}.", {
                                      currency,
                                    })
                                  : t(
                                      "Manteca is reviewing it. We’ll let you know when you can receive {{currency}}.",
                                      { currency },
                                    )
                                : opening && !!liveness
                                  ? offramp
                                    ? t("We’re opening your account in your name. You’ll be able to send funds soon.")
                                    : t("We’re opening your account in your name. You’ll be able to add funds soon.")
                                  : offramp
                                    ? t("We’re verifying your information. You’ll be able to send funds soon.")
                                    : t("We’re verifying your information. You’ll be able to add funds soon.")
                              : t("There was an error verifying your information.")}
                  </Text>
                </YStack>
              </YStack>
            </YStack>
          </View>
        </ScrollView>
        {!needsSupport && (typedProvider === "bridge" ? <BridgeDisclaimer /> : <MantecaDisclaimer offramp={offramp} />)}
        {ready ? (
          needsLiveness ? (
            <Button
              onPress={() => {
                if (link && liveness === "required" && Date.now() - linkUpdatedAt < 60_000) {
                  if (Platform.OS !== "web" || isMiniApp) launch(link);
                  else if (openTab(link)) setLinkOpened();
                  else toast.error(t("Allow pop-ups for this site, then tap again."));
                  return;
                }
                verify(Platform.OS === "web" ? (isMiniApp ? "browser" : window.open("", "_blank")) : undefined);
              }}
              loading={verifying || launching || (fetchingLink && !livenessLink)}
              disabled={verifying || launching || liveness === "pending" || (fetchingLink && !livenessLink)}
              primary
            >
              <Button.Text>{t("Continue verification")}</Button.Text>
              <Button.Icon>
                <ArrowRight size={24} />
              </Button.Icon>
            </Button>
          ) : needsMoreInfo ? (
            <Button
              onPress={() => {
                openKYC();
              }}
              loading={openingKYC}
              primary
            >
              <Button.Text>{t("Continue")}</Button.Text>
              <Button.Icon>
                <ArrowRight size={24} />
              </Button.Icon>
            </Button>
          ) : needsSupport ? (
            <YStack gap="s4" alignItems="center">
              <Button
                width="100%"
                onPress={() => {
                  newMessage(t("I need help completing my verification")).catch(reportError);
                }}
                primary
              >
                <Button.Text>{t("Contact support")}</Button.Text>
                <Button.Icon>
                  <Headset size={24} />
                </Button.Icon>
              </Button>
              <Pressable onPress={handleClose}>
                <Text emphasized footnote color="interactiveTextBrandDefault">
                  {t("Close")}
                </Text>
              </Pressable>
            </YStack>
          ) : (
            <Button onPress={handleClose} primary>
              <Button.Text>{t("Close")}</Button.Text>
              <Button.Icon>
                <X size={24} />
              </Button.Icon>
            </Button>
          )
        ) : (
          <Button disabled primary>
            <Button.Text>{t("Verifying...")}</Button.Text>
            <Spinner color="interactiveOnDisabled" />
          </Button>
        )}
      </View>
    </SafeView>
  );
}

function openTab(url: string) {
  const tab = window.open(url, "_blank");
  if (tab) tab.opener = null;
  return !!tab;
}

function setLinkOpened() {
  queryClient.setQueryData(["ramp", "liveness", "opened"], true);
}
