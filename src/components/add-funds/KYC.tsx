import React, { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";

import { Redirect, useLocalSearchParams, useRouter } from "expo-router";

import { ScrollView, YStack } from "tamagui";

import { spanToJSON, startNewTrace } from "@sentry/browser";
import { startInactiveSpan, type Span } from "@sentry/react-native";
import { useMutation, useQuery } from "@tanstack/react-query";

import BridgeDisclaimer from "./BridgeDisclaimer";
import MantecaDisclaimer from "./MantecaDisclaimer";
import documents from "../../assets/images/documents.webp";
import faceId from "../../assets/images/face-id.svg";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import completeOnboarding, { onboardingIntentKey } from "../../utils/completeOnboarding";
import { isValidCurrency } from "../../utils/currencies";
import { startAddressKYC, startMantecaKYC } from "../../utils/persona";
import queryClient, { APIError } from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import { getRampProviders, origin } from "../../utils/server";
import useBack from "../../utils/useBack";
import IconButton from "../shared/IconButton";
import Image from "../shared/Image";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import ThemedSvg from "../shared/ThemedSvg";
import View from "../shared/View";

export default function KYC() {
  const { t } = useTranslation();
  const router = useRouter();
  const back = useBack();
  const { currency, network, provider, kycCode, direction } = useLocalSearchParams();
  const validCurrency = isValidCurrency(currency);
  const isCrypto = !!network;
  const isBridge = provider === "bridge";
  const offramp = direction === "offramp";
  const directionKey = offramp ? "offramp" : "onramp";
  const intentKey = onboardingIntentKey(isBridge ? "bridge" : "manteca", directionKey);
  const isAddress = kycCode === "invalid address";
  const storedTokens = kycCode
    ? queryClient.getQueryData<{ inquiryId: string; sessionToken: string }>([
        "ramp",
        "kyc-tokens",
        provider,
        directionKey,
      ])
    : undefined;
  const { data: countryCode } = useQuery<string>({ queryKey: ["user", "country"] });
  const redirectURL = `${origin}/${offramp ? "send-funds" : "add-funds"}`;
  const declarable = !isBridge && kycCode === "missing fields";
  const { data: providers } = useQuery({
    queryKey: ["ramp", "providers", countryCode, redirectURL],
    queryFn: () => getRampProviders(countryCode, redirectURL),
    enabled: declarable && !!countryCode,
  });
  const declaration = declarable ? providers?.manteca.declaration : undefined;
  const update = !!kycCode && kycCode !== "missing fields";
  const undocumented = kycCode === "no document";
  const abortRef = useRef<AbortController>(undefined);
  const linkRef = useRef<Span>(undefined);
  useEffect(() => {
    const key = ["ramp", "trace", provider, directionKey];
    linkRef.current = queryClient.getQueryData<Span>(key);
    queryClient.removeQueries({ queryKey: key, exact: true });
  }, [provider, directionKey]);
  const traceRef = useRef<Span>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    abortRef.current = controller;
    return () => {
      controller.abort();
      const root = traceRef.current;
      if (root?.isRecording() && !spanToJSON(root).status) root.setStatus({ code: 2, message: "cancelled" }).end();
    };
  }, []);

  const { mutateAsync: handleContinue, isPending } = useMutation({
    mutationKey: ["kyc", "complete", provider],
    async mutationFn() {
      if (typeof currency !== "string") return;
      traceRef.current?.setStatus({ code: 2, message: "cancelled" }).end();
      const attributes = {
        "ramp.provider": isBridge ? "bridge" : "manteca",
        "ramp.direction": directionKey,
        "ramp.currency": currency,
        "ramp.network": typeof network === "string" ? network : undefined,
        "ramp.kyc": typeof kycCode === "string" ? kycCode : "not started",
      };
      const root = linkRef.current
        ? startInactiveSpan({
            name: "ramp.verify",
            op: "ramp.verify",
            attributes,
            parentSpan: linkRef.current,
            forceTransaction: true,
          })
        : startNewTrace(() => startInactiveSpan({ name: "ramp.verify", op: "ramp.verify", attributes }));
      traceRef.current = root;

      function fail() {
        queryClient.removeQueries({ queryKey: ["ramp", "kyc-tokens", provider, directionKey] });
        queryClient.removeQueries({ queryKey: intentKey });
        router.replace({
          pathname: offramp ? "/send-funds/status" : "/add-funds/status",
          params: { status: "error", currency, provider, network, direction },
        });
      }

      function onboard(resume?: boolean) {
        if (typeof currency !== "string") return;
        return completeOnboarding(
          router,
          currency,
          isBridge ? "bridge" : "manteca",
          queryClient.getQueryData<{ acceptedTermsId?: string }>(intentKey)?.acceptedTermsId,
          typeof network === "string" ? network : undefined,
          directionKey,
          { resume, signal: abortRef.current?.signal, trace: root },
        );
      }

      let reason = kycCode;
      let tokens = storedTokens;
      if (!tokens && kycCode) {
        if (!declaration && !queryClient.getQueryData(intentKey)) {
          root.setStatus({ code: 2, message: "permission_denied" }).end();
          fail();
          return;
        }
        const resumed = await onboard(true);
        if (typeof resumed !== "object") {
          root.end();
          return;
        }
        ({ code: reason, ...tokens } = resumed);
      }
      const inquiry = startInactiveSpan({ name: "ramp.inquiry", op: "ramp.inquiry", parentSpan: root });
      const result = await (reason === "invalid address" ? startAddressKYC : startMantecaKYC)(tokens).catch(
        (error: unknown) => {
          if (error instanceof APIError && error.text === "already approved") return { status: "complete" as const };
          inquiry.setStatus({ code: 2, message: "internal_error" }).end();
          root.setStatus({ code: 2, message: "internal_error" }).end();
          throw error;
        },
      );
      inquiry
        .setStatus(
          result.status === "complete"
            ? { code: 1 }
            : { code: 2, message: result.status === "cancel" ? "cancelled" : "internal_error" },
        )
        .end();
      root.setAttribute("ramp.inquiry", result.status);
      if (result.status === "cancel") {
        root.setStatus({ code: 2, message: "cancelled" }).end();
        if (declaration) await queryClient.invalidateQueries({ queryKey: ["ramp", "providers"] });
        return;
      }
      if (result.status !== "complete") {
        root.setStatus({ code: 2, message: "internal_error" }).end();
        if (!abortRef.current?.signal.aborted) fail();
        return;
      }
      queryClient.removeQueries({ queryKey: ["ramp", "kyc-tokens", provider, directionKey] });
      if (declaration) {
        root.setStatus({ code: 1 }).end();
        await queryClient.invalidateQueries({ queryKey: ["ramp", "providers"] });
        return;
      }
      await onboard();
      root.end();
    },
  });

  if (!validCurrency && !isCrypto) return <Redirect href={offramp ? "/send-funds" : "/add-funds"} />;
  if (declaration === "review") {
    return (
      <Redirect
        href={{
          pathname: offramp ? "/send-funds/status" : "/add-funds/status",
          params: { status: "ONBOARDING", currency, provider, direction },
        }}
      />
    );
  }
  const copy =
    declaration &&
    (declaration === "rejected"
      ? {
          title: t("Your declaration needs a change"),
          body: t("Manteca couldn’t accept it. Check the reason and sign it again."),
          action: t("Review declaration"),
        }
      : {
          title: t("Sign your declaration"),
          body: offramp
            ? t("Manteca needs a sworn statement about your work. Complete it in a minute to send {{currency}}.", {
                currency,
              })
            : t("Manteca needs a sworn statement about your work. Complete it in a minute to receive {{currency}}.", {
                currency,
              }),
          action: t("Complete declaration"),
        });

  function handlePress() {
    handleContinue().catch(reportError);
  }

  return (
    <SafeView fullScreen>
      <View gap="s4_5" fullScreen padded>
        <View gap="s4_5">
          <View flexDirection="row" gap="s3" justifyContent="space-between" alignItems="center">
            <IconButton
              icon={ArrowLeft}
              aria-label={t("Back")}
              onBack={() => {
                queryClient.removeQueries({ queryKey: ["ramp", "kyc-tokens", provider, directionKey] });
                queryClient.removeQueries({ queryKey: intentKey });
                back(() => {
                  router.dismissTo("/(main)/(home)");
                });
              }}
            />
          </View>
        </View>
        <ScrollView flex={1}>
          <View flex={1} gap="s4_5">
            <YStack flex={1} padding="s4" gap="s6">
              <YStack flex={1} justifyContent="center">
                <View width="100%" aspectRatio={1} justifyContent="center" alignItems="center">
                  {declaration ? (
                    <Image source={documents} contentFit="contain" width="100%" height="100%" paddingHorizontal="s7" />
                  ) : (
                    <ThemedSvg xml={faceId} width="100%" height="100%" />
                  )}
                </View>
                <YStack gap="s4" alignSelf="center">
                  <Text title emphasized textAlign="center" color="interactiveTextBrandDefault">
                    {update
                      ? isAddress
                        ? t("Your address needs to be verified")
                        : undocumented
                          ? t("Verify your identity")
                          : t("Your ID needs to be updated")
                      : (copy?.title ?? t("We need more information about you"))}
                  </Text>
                  <Text color="uiNeutralPlaceholder" footnote textAlign="center">
                    {update
                      ? isAddress
                        ? t("There was an issue with your address. Please update your information to continue.")
                        : undocumented
                          ? t("We need a passport, national ID or driver’s license. Please verify one to continue.")
                          : t("There was an issue with your tax ID. Please update your information to continue.")
                      : (copy?.body ?? t("You’ll be able to add funds soon."))}
                  </Text>
                </YStack>
              </YStack>
            </YStack>
          </View>
        </ScrollView>
        {isBridge ? <BridgeDisclaimer /> : <MantecaDisclaimer />}
        <Button onPress={handlePress} primary disabled={isPending} loading={isPending}>
          <Button.Text>
            {isPending
              ? t("Starting...")
              : update && !undocumented
                ? t("Update information")
                : (copy?.action ?? t("Continue verification"))}
          </Button.Text>
          <Button.Icon>
            <ArrowRight />
          </Button.Icon>
        </Button>
      </View>
    </SafeView>
  );
}
