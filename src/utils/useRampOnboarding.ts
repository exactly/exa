import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";

import { useLocalSearchParams, useRouter } from "expo-router";

import { toast } from "@tamagui/toast";

import { useMutation, useQuery } from "@tanstack/react-query";

import completeOnboarding from "./completeOnboarding";
import { flowStep } from "./flow";
import { APIError } from "./queryClient";
import { endRampFlow, rampFlow, startRampFlow } from "./rampFlow";
import reportError from "./reportError";
import { getKYCStatus, getRampProviders, origin } from "./server";

export default function useRampOnboarding(direction: "offramp" | "onramp" = "onramp") {
  const { t } = useTranslation();
  const router = useRouter();
  const { currency, network, provider } = useLocalSearchParams();
  const offramp = direction === "offramp";
  const isBridge = provider === "bridge";
  const isManteca = !offramp && provider === "manteca";
  const [tosLink, setTOSLink] = useState<string>();

  const { data: countryCode } = useQuery<string>({ queryKey: ["user", "country"] });
  const redirectURL = `${origin}/${offramp ? "send-funds" : "add-funds"}`;

  const { data: providers } = useQuery({
    queryKey: ["ramp", "providers", countryCode, redirectURL],
    queryFn: () => getRampProviders(countryCode, redirectURL),
    enabled: isBridge && !!countryCode,
    staleTime: 60_000,
  });
  const bridge = providers?.bridge;
  const providerTOSLink = bridge && "tosLink" in bridge ? bridge.tosLink : undefined;

  const { mutateAsync: handleBridgeOnboarding, isPending: isBridgePending } = useMutation({
    mutationKey: ["ramp", "onboarding", "bridge"],
    mutationFn: async (signedAgreementId: string) => {
      if (typeof currency !== "string" || !currency) return;
      return await completeOnboarding(
        router,
        currency,
        "bridge",
        signedAgreementId,
        typeof network === "string" ? network : undefined,
        direction,
      );
    },
  });

  const { mutateAsync: handleMantecaOnboarding, isPending: isMantecaPending } = useMutation({
    mutationKey: ["ramp", "onboarding", "manteca"],
    async mutationFn() {
      if (typeof currency !== "string" || !currency) return;
      const status = await flowStep(rampFlow(direction, "manteca"), "kyc.status", () =>
        getKYCStatus("manteca").catch((error: unknown) => {
          if (error instanceof APIError) return { code: error.text };
          throw error;
        }),
      );
      const kycCode = "code" in status ? status.code : "not started";

      if (kycCode === "not started") {
        router.replace({
          pathname: offramp ? "/send-funds/kyc" : "/add-funds/kyc",
          params: { currency, provider, direction },
        });
        return;
      }

      if (kycCode === "ok" || kycCode === "processing") {
        await completeOnboarding(router, currency, "manteca", undefined, undefined, direction);
        return;
      }

      router.replace({
        pathname: offramp ? "/send-funds/status" : "/add-funds/status",
        params: { status: "error", currency, provider, direction },
      });
    },
  });

  const isPending = isBridgePending || isMantecaPending;

  const handleTOSRedirect = useCallback(
    (url: string) => {
      let signedAgreementId: string | undefined;
      try {
        signedAgreementId = new URL(url).searchParams.get("signed_agreement_id") ?? undefined;
      } catch {} // eslint-disable-line no-empty
      if (!signedAgreementId) {
        endRampFlow(direction, "bridge", "failed", { "flow.reason": "terms" });
        toast.error(t("Something went wrong. Please try again."), { duration: 1000 });
        return;
      }
      handleBridgeOnboarding(signedAgreementId).catch(reportError);
    },
    [direction, handleBridgeOnboarding, t],
  );

  const handleContinue = useCallback(async () => {
    if (isBridge) {
      if (!providerTOSLink) return;
      startRampFlow(direction, "bridge");
      setTOSLink(providerTOSLink);
      return;
    }
    if (!isManteca) return;
    startRampFlow(direction, "manteca");
    await handleMantecaOnboarding();
  }, [direction, handleMantecaOnboarding, isBridge, isManteca, providerTOSLink]);

  return { handleContinue, handleTOSRedirect, isPending, providerTOSLink, redirectURL, setTOSLink, tosLink };
}
