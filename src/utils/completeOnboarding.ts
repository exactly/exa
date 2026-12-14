import type { Router } from "expo-router";

import { flowStep } from "./flow";
import queryClient from "./queryClient";
import { rampFlow } from "./rampFlow";
import reportError from "./reportError";
import { startRampOnboarding } from "./server";

export default async function completeOnboarding(
  router: Router,
  currency: string,
  provider: "bridge" | "manteca" = "manteca",
  acceptedTermsId?: string,
  network?: string,
  direction: "offramp" | "onramp" = "onramp",
  { poll, resume, signal }: { poll?: boolean; resume?: boolean; signal?: AbortSignal } = {},
) {
  const offramp = direction === "offramp";
  try {
    if (provider === "bridge" && !acceptedTermsId) throw new Error("missing acceptedTermsId for bridge");
    const onboarding: Parameters<typeof startRampOnboarding>[0] =
      provider === "bridge" ? { provider: "bridge", acceptedTermsId: acceptedTermsId ?? "" } : { provider: "manteca" };
    const flow = rampFlow(direction, provider);
    const result = await flowStep(flow, "ramp.onboarding", () => startRampOnboarding(onboarding));
    flow?.root.setAttribute("ramp.code", result.code);
    queryClient.invalidateQueries({ queryKey: ["ramp", "providers"] }).catch(reportError);
    if (signal?.aborted) return;
    if ("inquiryId" in result) {
      const { code, inquiryId, sessionToken } = result;
      queryClient.setQueryData(["ramp", "kyc-tokens", provider, direction], { inquiryId, sessionToken });
      if (resume) return { code, inquiryId, sessionToken };
      router.replace({
        pathname: offramp ? "/send-funds/kyc" : "/add-funds/kyc",
        params: { currency, provider, network, kycCode: result.code, acceptedTermsId, direction },
      });
      return;
    }
    if (poll && result.code === "pending") return "pending";
    router.replace({
      pathname: offramp ? "/send-funds/status" : "/add-funds/status",
      params: {
        status: "ONBOARDING",
        currency,
        provider,
        pending: "true",
        network,
        direction,
        acceptedTermsId: result.code === "pending" ? acceptedTermsId : undefined,
        poll: result.code === "pending" ? "true" : undefined,
      },
    });
  } catch (error) {
    reportError(error);
    if (signal?.aborted) return;
    router.replace({
      pathname: offramp ? "/send-funds/status" : "/add-funds/status",
      params: { status: "error", currency, provider, network, direction },
    });
  }
}
