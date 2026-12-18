import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { useLocalSearchParams, useRouter } from "expo-router";

import { toast } from "@tamagui/toast";

import { spanToJSON, startNewTrace } from "@sentry/browser";
import { startInactiveSpan, type Span } from "@sentry/react-native";
import { useMutation, useQuery } from "@tanstack/react-query";

import completeOnboarding from "./completeOnboarding";
import queryClient, { APIError } from "./queryClient";
import reportError from "./reportError";
import { getKYCStatus, getRampProviders, origin } from "./server";

import type { Credential } from "@exactly/common/validation";

export default function useRampOnboarding(direction: "offramp" | "onramp" = "onramp") {
  const { t } = useTranslation();
  const router = useRouter();
  const { currency, network, provider } = useLocalSearchParams();
  const offramp = direction === "offramp";
  const isBridge = provider === "bridge";
  const isManteca = !offramp && provider === "manteca";
  const [tosLink, setTOSLink] = useState<string>();
  const traceRef = useRef<Span>(undefined);
  const termsRef = useRef<Span>(undefined);
  useEffect(
    () => () => {
      termsRef.current?.setStatus({ code: 2, message: "cancelled" }).end();
      const root = traceRef.current;
      if (root?.isRecording() && !spanToJSON(root).status) root.setStatus({ code: 2, message: "cancelled" }).end();
    },
    [],
  );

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
      const root = traceRef.current;
      if (typeof currency !== "string" || !currency) return;
      await completeOnboarding(
        router,
        currency,
        "bridge",
        signedAgreementId,
        typeof network === "string" ? network : undefined,
        direction,
        { trace: root },
      );
      root?.end();
    },
  });

  const { mutateAsync: handleMantecaOnboarding, isPending: isMantecaPending } = useMutation({
    mutationKey: ["ramp", "onboarding", "manteca"],
    async mutationFn() {
      const root = traceRef.current;
      if (typeof currency !== "string" || !currency) return;
      const credentialId = queryClient.getQueryData<Credential>(["credential"])?.credentialId;
      const status = await getKYCStatus("manteca", false, root).catch((error: unknown) => {
        if (error instanceof APIError) return { code: error.text };
        root?.setStatus({ code: 2, message: "internal_error" }).end();
        throw error;
      });
      if (queryClient.getQueryData<Credential>(["credential"])?.credentialId !== credentialId) {
        root?.setStatus({ code: 2, message: "cancelled" }).end();
        return;
      }
      const kycCode = "code" in status ? status.code : "not started";
      root?.setAttribute("ramp.kyc", kycCode);

      if (kycCode === "not started") {
        root?.setStatus({ code: 1 }).end();
        if (root) queryClient.setQueryData(["ramp", "trace", "manteca", direction], root);
        router.replace({
          pathname: offramp ? "/send-funds/kyc" : "/add-funds/kyc",
          params: { currency, provider, direction },
        });
        return;
      }

      if (kycCode === "ok" || kycCode === "processing") {
        await completeOnboarding(router, currency, "manteca", undefined, undefined, direction, { trace: root });
        root?.end();
        return;
      }

      root?.setStatus({ code: 2, message: "invalid_argument" }).end();
      if (root) queryClient.setQueryData(["ramp", "trace", "manteca", direction], root);
      router.replace({
        pathname: offramp ? "/send-funds/status" : "/add-funds/status",
        params: { status: "error", currency, provider, direction },
      });
    },
  });

  const isPending = isBridgePending || isMantecaPending;

  const handleTOSRedirect = useCallback(
    (url: string) => {
      setTOSLink(undefined);
      let signedAgreementId: string | undefined;
      try {
        signedAgreementId = new URL(url).searchParams.get("signed_agreement_id") ?? undefined;
      } catch {} // eslint-disable-line no-empty
      termsRef.current?.setStatus(signedAgreementId ? { code: 1 } : { code: 2, message: "invalid_argument" }).end();
      termsRef.current = undefined;
      if (!signedAgreementId) {
        traceRef.current?.setStatus({ code: 2, message: "invalid_argument" }).end();
        toast.error(t("Something went wrong. Please try again."), { duration: 1000 });
        return;
      }
      handleBridgeOnboarding(signedAgreementId).catch(reportError);
    },
    [handleBridgeOnboarding, t],
  );

  const closeTOS = useCallback((failed?: boolean) => {
    setTOSLink(undefined);
    const status = { code: 2, message: failed ? "internal_error" : "cancelled" } as const;
    termsRef.current?.setStatus(status).end();
    termsRef.current = undefined;
    traceRef.current?.setStatus(status).end();
  }, []);

  const handleContinue = useCallback(async () => {
    if ((isBridge && !providerTOSLink) || (!isBridge && !isManteca)) return;
    traceRef.current?.setStatus({ code: 2, message: "cancelled" }).end();
    const root = startNewTrace(() =>
      startInactiveSpan({
        name: "ramp",
        op: "ramp",
        attributes: {
          "ramp.provider": typeof provider === "string" ? provider : undefined,
          "ramp.direction": direction,
          "ramp.currency": typeof currency === "string" ? currency : undefined,
          "ramp.network": typeof network === "string" ? network : undefined,
        },
      }),
    );
    traceRef.current = root;
    if (isBridge) {
      termsRef.current = startInactiveSpan({ name: "ramp.terms", op: "ramp.terms", parentSpan: root });
      setTOSLink(providerTOSLink);
      return;
    }
    await handleMantecaOnboarding();
  }, [currency, direction, handleMantecaOnboarding, isBridge, isManteca, network, provider, providerTOSLink]);

  return { closeTOS, handleContinue, handleTOSRedirect, isPending, providerTOSLink, redirectURL, tosLink };
}
