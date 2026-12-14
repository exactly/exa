import React, { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";

import { Redirect, useLocalSearchParams, useRouter } from "expo-router";

import { ScrollView, YStack } from "tamagui";

import { useMutation } from "@tanstack/react-query";

import BridgeDisclaimer from "./BridgeDisclaimer";
import MantecaDisclaimer from "./MantecaDisclaimer";
import faceId from "../../assets/images/face-id.svg";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import completeOnboarding from "../../utils/completeOnboarding";
import { isValidCurrency } from "../../utils/currencies";
import { flowStep } from "../../utils/flow";
import { startAddressKYC, startMantecaKYC } from "../../utils/persona";
import queryClient, { APIError } from "../../utils/queryClient";
import { endRampFlow, rampFlow } from "../../utils/rampFlow";
import reportError from "../../utils/reportError";
import IconButton from "../shared/IconButton";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import ThemedSvg from "../shared/ThemedSvg";
import View from "../shared/View";

export default function KYC() {
  const { t } = useTranslation();
  const router = useRouter();
  const { currency, network, provider, kycCode, acceptedTermsId, direction } = useLocalSearchParams();
  const validCurrency = isValidCurrency(currency);
  const isCrypto = !!network;
  const isBridge = provider === "bridge";
  const offramp = direction === "offramp";
  const directionKey = offramp ? "offramp" : "onramp";
  const isAddress = kycCode === "invalid address";
  const storedTokens = kycCode
    ? queryClient.getQueryData<{ inquiryId: string; sessionToken: string }>([
        "ramp",
        "kyc-tokens",
        provider,
        directionKey,
      ])
    : undefined;
  const update = !!kycCode && kycCode !== "missing fields";
  const undocumented = kycCode === "no document";
  const abortRef = useRef<AbortController>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    abortRef.current = controller;
    return () => controller.abort();
  }, []);

  const { mutateAsync: handleContinue, isPending } = useMutation({
    mutationKey: ["kyc", "complete", provider],
    async mutationFn() {
      if (typeof currency !== "string") return;

      const ramp = isBridge ? "bridge" : "manteca";
      function fail() {
        queryClient.removeQueries({ queryKey: ["ramp", "kyc-tokens", provider, directionKey] });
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
          ramp,
          typeof acceptedTermsId === "string" ? acceptedTermsId : undefined,
          typeof network === "string" ? network : undefined,
          directionKey,
          { resume, signal: abortRef.current?.signal },
        );
      }

      let reason = kycCode;
      let tokens = storedTokens;
      if (!tokens && kycCode) {
        const resumed = await onboard(true);
        if (typeof resumed !== "object") return;
        ({ code: reason, ...tokens } = resumed);
      }
      const flow = rampFlow(directionKey, ramp);
      const result = await flowStep(flow, "kyc.persona", () =>
        (reason === "invalid address" ? startAddressKYC : startMantecaKYC)(tokens).catch((error: unknown) => {
          if (error instanceof APIError && error.text === "already approved") return { status: "complete" as const };
          throw error;
        }),
      );
      flow?.root.setAttribute("kyc.status", result.status);
      if (result.status === "cancel") return;
      if (result.status !== "complete") {
        fail();
        return;
      }
      queryClient.removeQueries({ queryKey: ["ramp", "kyc-tokens", provider, directionKey] });
      await onboard();
    },
  });

  if (!validCurrency && !isCrypto) return <Redirect href={offramp ? "/send-funds" : "/add-funds"} />;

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
              onPress={() => {
                queryClient.removeQueries({ queryKey: ["ramp", "kyc-tokens", provider, directionKey] });
                endRampFlow(directionKey, isBridge ? "bridge" : "manteca", "cancelled", { "flow.reason": "left" });
                if (router.canGoBack()) {
                  router.back();
                } else {
                  router.dismissTo("/(main)/(home)");
                }
              }}
            />
          </View>
        </View>
        <ScrollView flex={1}>
          <View flex={1} gap="s4_5">
            <YStack flex={1} padding="s4" gap="s6">
              <YStack flex={1} justifyContent="center">
                <View width="100%" aspectRatio={1} justifyContent="center" alignItems="center">
                  <ThemedSvg xml={faceId} width="100%" height="100%" />
                </View>
                <YStack gap="s4" alignSelf="center">
                  <Text title emphasized textAlign="center" color="interactiveTextBrandDefault">
                    {update
                      ? isAddress
                        ? t("Your address needs to be verified")
                        : undocumented
                          ? t("Verify your identity")
                          : t("Your ID needs to be updated")
                      : t("We need more information about you")}
                  </Text>
                  <Text color="uiNeutralPlaceholder" footnote textAlign="center">
                    {update
                      ? isAddress
                        ? t("There was an issue with your address. Please update your information to continue.")
                        : undocumented
                          ? t("We need a passport, national ID or driver’s license. Please verify one to continue.")
                          : t("There was an issue with your tax ID. Please update your information to continue.")
                      : t("You’ll be able to add funds soon.")}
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
                : t("Continue verification")}
          </Button.Text>
          <Button.Icon>
            <ArrowRight />
          </Button.Icon>
        </Button>
      </View>
    </SafeView>
  );
}
