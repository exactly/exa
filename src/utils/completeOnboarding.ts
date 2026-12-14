import { Platform } from "react-native";

import type { ImperativeRouter } from "expo-router";

import { setHttpStatus } from "@sentry/browser";
import { literal, object, pipe, safeParse, startsWith, string, union } from "valibot";

import openBrowser from "./openBrowser";
import queryClient, { APIError } from "./queryClient";
import reportError from "./reportError";
import { startRampOnboarding } from "./server";

import type { Credential } from "@exactly/common/validation";
import type { Span } from "@sentry/react-native";

export default async function completeOnboarding(
  router: ImperativeRouter,
  currency: string,
  provider: "bridge" | "manteca" = "manteca",
  acceptedTermsId?: string,
  network?: string,
  direction: "offramp" | "onramp" = "onramp",
  { poll, resume, signal, trace }: { poll?: boolean; resume?: boolean; signal?: AbortSignal; trace?: Span } = {},
) {
  const offramp = direction === "offramp";
  const credentialId = queryClient.getQueryData<Credential>(["credential"])?.credentialId;
  const cancelled = () =>
    !!signal?.aborted || queryClient.getQueryData<Credential>(["credential"])?.credentialId !== credentialId;
  const intentKey = onboardingIntentKey(provider, direction);
  try {
    if (provider === "bridge" && !acceptedTermsId) throw new Error("missing acceptedTermsId for bridge");
    const onboarding: Parameters<typeof startRampOnboarding>[0] =
      provider === "bridge" ? { provider: "bridge", acceptedTermsId: acceptedTermsId ?? "" } : { provider: "manteca" };
    const result = await startRampOnboarding(onboarding, trace, { signal });
    trace?.setAttribute("ramp.answer", result.code);
    queryClient.invalidateQueries({ queryKey: ["ramp", "providers"] }).catch(reportError);
    if (cancelled()) {
      trace?.setStatus({ code: 2, message: "cancelled" });
      return;
    }
    if ("inquiryId" in result) {
      const { code, inquiryId, sessionToken } = result;
      queryClient.setQueryData(["ramp", "kyc-tokens", provider, direction], { inquiryId, sessionToken });
      queryClient.setQueryData(intentKey, { acceptedTermsId });
      if (resume) return { code, inquiryId, sessionToken };
      trace?.setStatus({ code: 1 });
      if (trace) queryClient.setQueryData(["ramp", "trace", provider, direction], trace);
      router.replace({
        pathname: offramp ? "/send-funds/kyc" : "/add-funds/kyc",
        params: {
          currency,
          provider,
          network,
          kycCode: result.code,
          direction,
        },
      });
      return;
    }
    const liveness = livenessResult(result);
    const raw: string = result.code;
    if (!liveness && raw.startsWith("liveness")) throw new Error("bad liveness answer");
    const code = liveness?.code ?? result.code;
    if (code === "pending" || liveness) queryClient.setQueryData(intentKey, { acceptedTermsId });
    else queryClient.removeQueries({ queryKey: intentKey });
    if (poll && (code === "pending" || code === "liveness pending")) return code;
    if (liveness?.code === "liveness required") {
      queryClient.setQueryData(["ramp", "liveness", provider], liveness.url);
      if (Platform.OS !== "web") {
        await openBrowser(liveness.url).then(() => {
          queryClient.setQueryData(["ramp", "liveness", "opened"], true);
          queryClient.invalidateQueries({ queryKey: ["ramp", "providers"] }).catch(reportError);
        }, reportError);
      }
    }
    if (cancelled()) {
      trace?.setStatus({ code: 2, message: "cancelled" });
      return;
    }
    trace?.setStatus({ code: 1 });
    if (trace) queryClient.setQueryData(["ramp", "trace", provider, direction], trace);
    router.replace({
      pathname: offramp ? "/send-funds/status" : "/add-funds/status",
      params: {
        status: "ONBOARDING",
        currency,
        provider,
        pending: code === "liveness required" ? undefined : "true",
        network,
        direction,
        poll: code === "pending" || code === "liveness pending" ? "true" : undefined,
        liveness: code === "liveness pending" ? "pending" : code === "liveness required" ? "required" : undefined,
      },
    });
  } catch (error) {
    if (trace) {
      trace.setAttribute("ramp.answer", error instanceof APIError ? (error.text ?? String(error.code)) : "error");
      if (cancelled()) trace.setStatus({ code: 2, message: "cancelled" });
      else if (error instanceof APIError) setHttpStatus(trace, error.code);
      else trace.setStatus({ code: 2, message: "internal_error" });
    }
    if (cancelled()) return;
    queryClient.removeQueries({ queryKey: intentKey });
    reportError(error);
    if (trace) queryClient.setQueryData(["ramp", "trace", provider, direction], trace);
    router.replace({
      pathname: offramp ? "/send-funds/status" : "/add-funds/status",
      params: {
        status: "error",
        currency,
        provider,
        network,
        direction,
      },
    });
  }
}

export function onboardingIntentKey(provider: "bridge" | "manteca", direction: "offramp" | "onramp") {
  return ["ramp", "onboarding-intent", provider, direction] as const;
}

export function livenessResult(result: unknown) {
  const parsed = safeParse(Liveness, result);
  return parsed.success ? parsed.output : undefined;
}

const Liveness = union([
  object({ code: literal("liveness required"), url: pipe(string(), startsWith("https://")) }),
  object({ code: literal("liveness pending") }),
]);
