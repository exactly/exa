import { useCallback } from "react";

import { useQuery } from "@tanstack/react-query";
import { nullish, object, optional, safeParse, string } from "valibot";

import queryClient from "./queryClient";
import reportError from "./reportError";
import { getBridgeLink, getRampProviders, origin, type KYCStatus, type RampProviders } from "./server";
import useIsBusiness from "./useIsBusiness";

import type { InferOutput } from "valibot";

export default function useBusiness(poll = false) {
  const business = useIsBusiness();
  const redirectURL = `${origin}/business`;
  const profile = useQuery<KYCStatus>({
    queryKey: ["kyc", "status"],
    enabled: business,
    refetchOnMount: poll ? "always" : true,
  });
  const application = useQuery<KYCStatus>({
    queryKey: ["kyc", "panda-business"],
    enabled: business,
    refetchOnMount: poll ? "always" : true,
  });
  const providersOptions = {
    queryKey: ["ramp", "providers", redirectURL],
    queryFn: () => getRampProviders(undefined, redirectURL),
  };
  const providers = useQuery({
    ...providersOptions,
    enabled: business,
    refetchOnMount: poll ? "always" : true,
  });
  const refresh = useCallback(() => {
    if (!business) return;
    const state = safeParse(KYB, queryClient.getQueryData(["kyc", "panda-business"]));
    const stale = [
      waiting(profileStep(queryClient.getQueryData<KYCStatus>(["kyc", "status"]))) && ["kyc", "status"],
      waiting(cardStep(state.success ? state.output : undefined)) && ["kyc", "panda-business"],
      waiting(transfersStep(queryClient.getQueryData<RampProviders>(["ramp", "providers", redirectURL])?.bridge)) && [
        "ramp",
        "providers",
        redirectURL,
      ],
    ];
    for (const queryKey of stale) {
      if (queryKey)
        queryClient.invalidateQueries({ queryKey, exact: true }, { cancelRefetch: false }).catch(reportError);
    }
  }, [business, redirectURL]);
  const kyb = safeParse(KYB, application.data);
  const status = business ? profile.data : undefined;
  const locked = profileStep(status) !== "completed";
  const card = cardStep(kyb.success ? kyb.output : undefined);
  const approved = kyb.success && approvedCompany(kyb.output);
  const requirement =
    kyb.success && (kyb.output.code === "terms" || kyb.output.code === "representative") ? kyb.output.code : undefined;
  const transfers = transfersStep(providers.data?.bridge);
  const tasks = [
    { id: "profile" as const, step: profileStep(status) },
    { id: "card" as const, step: card },
    { id: "transfers" as const, step: transfers },
  ];
  return {
    redirectURL,
    refresh,
    profile: profileStep(status),
    card,
    cardLink: approved ? undefined : kybLink(application.data),
    reasons: (["ownership", "owners", "details", "documents", "photos", "selfie"] as const).filter(
      (reason) => kyb.success && kyb.output.reason?.split(",").some((code) => reasons.get(code.trim()) === reason),
    ),
    approved,
    requirement,
    transfers,
    tosLink:
      providers.data?.bridge.status === "NOT_STARTED" &&
      "tosLink" in providers.data.bridge &&
      providers.data.bridge.tosLink.startsWith("https://")
        ? providers.data.bridge.tosLink
        : undefined,
    kycLink:
      providers.data?.bridge.status === "ONBOARDING" && "kycLink" in providers.data.bridge
        ? providers.data.bridge.kycLink
        : undefined,
    getKYCLink: async () => {
      await queryClient.cancelQueries({ queryKey: providersOptions.queryKey, exact: true });
      return getBridgeLink({ ...providersOptions, staleTime: 0 }, (bridge) =>
        bridge.status === "ONBOARDING" && "kycLink" in bridge ? bridge.kycLink : undefined,
      );
    },
    locked,
    current: (["action", "review", "failed", "unavailable", "pending"] as const)
      .flatMap((step) =>
        tasks
          .filter((task) => task.step === step && (task.id === "profile" || !locked))
          .map(({ id }) => ({ id, step })),
      )
      .at(0),
  };
}

const Link = object({
  params: object({ lang: optional(string()), signature: string(), userId: string() }),
  url: string(),
});

const KYB = object({
  code: string(),
  completionLink: nullish(Link),
  reason: nullish(string()),
  status: nullish(string()),
  verificationLink: nullish(Link),
});

export function kybLink(payload: unknown) {
  const kyb = safeParse(KYB, payload);
  if (!kyb.success) return;
  const link = kyb.output.verificationLink ?? kyb.output.completionLink;
  if (!link?.url.startsWith("https://")) return;
  return `${link.url}?${String(new URLSearchParams(link.params))}`;
}

const reasons = new Map(
  Object.entries({
    ADDITIONAL_DOCUMENT_REQUIRED: "documents",
    BACK_SIDE_MISSING: "documents",
    BAD_PROOF_OF_ADDRESS: "documents",
    BAD_PROOF_OF_IDENTITY: "documents",
    BAD_SELFIE: "selfie",
    BAD_VIDEO_SELFIE: "selfie",
    BLACK_AND_WHITE: "photos",
    CAMERA_OR_LIGHTING_ISSUES: "selfie",
    COMPANY_DATA_MISMATCH: "details",
    COMPANY_INCORRECT_DATA: "details",
    COMPANY_NOT_DEFINED_BENEFICIARIES: "ownership",
    COMPANY_NOT_DEFINED_OWNERSHIP_STRUCTURE: "ownership",
    COMPANY_NOT_DEFINED_REPRESENTATIVES: "ownership",
    COMPANY_NOT_DEFINED_STRUCTURE: "ownership",
    COMPANY_NOT_VALIDATED_BENEFICIAL_OWNERS: "owners",
    COMPANY_NOT_VALIDATED_BENEFICIARIES: "owners",
    COMPANY_NOT_VALIDATED_DIRECTORS: "owners",
    COMPANY_NOT_VALIDATED_REPRESENTATIVES: "owners",
    DIGITAL_DOCUMENT: "documents",
    DOCUMENT_DAMAGED: "documents",
    DOCUMENT_MISSING: "documents",
    DOCUMENT_PAGE_MISSING: "documents",
    EXPIRATION_DATE: "documents",
    FRONT_SIDE_MISSING: "documents",
    ID_INVALID: "documents",
    INCOMPATIBLE_LANGUAGE: "documents",
    INCOMPLETE_DOCUMENT: "documents",
    INCORRECT_SOCIAL_NUMBER: "details",
    LOW_QUALITY: "photos",
    MORE_DOCUMENTS_REQUIRED: "documents",
    NO_SUITABLE_DOCS: "documents",
    NOT_DOCUMENT: "documents",
    OUTDATED_DOCUMENT_VERSION: "documents",
    REQUESTED_DATA_MISMATCH: "details",
    SCREENSHOTS: "photos",
    UNFILLED_ID: "documents",
    UNSATISFACTORY_PHOTOS: "photos",
    UNSUITABLE_DOCUMENT: "documents",
    WRONG_ADDRESS: "details",
  } as const),
);

export type Step = "action" | "completed" | "failed" | "pending" | "review" | "unavailable";

const waiting = (step?: Step) => step === "action" || step === "review";

function profileStep(status?: KYCStatus): Step | undefined {
  switch (status && "code" in status ? status.code : undefined) {
    case "ok":
      return "completed";
    case "not started":
      return "pending";
    case "processing":
      return "review";
    case "kyc rejected":
      return "failed";
    case "not supported":
      return "unavailable";
  }
}

function approvedCompany(application: InferOutput<typeof KYB>) {
  return (
    application.code === "ok" ||
    application.code === "terms" ||
    application.code === "representative" ||
    application.code === "kyc rejected" ||
    (application.code === "processing" && !application.status)
  );
}

function cardStep(application?: InferOutput<typeof KYB>): Step | undefined {
  if (!application) return;
  if (application.code === "ok") return "completed";
  if (application.code === "not started" || application.code === "terms" || application.code === "representative")
    return "pending";
  if (application.code === "kyb rejected" || application.code === "kyc rejected") return "failed";
  if (application.code === "processing" && !application.status) return "review";
  switch (application.status) {
    case "approved":
      return "completed";
    case "needsInformation":
    case "needsVerification":
    case "notStarted":
      return "action";
    case "manualReview":
    case "pending":
    case "unknown":
      return "review";
    case "canceled":
    case "denied":
    case "locked":
      return "failed";
  }
}

function transfersStep(bridge?: { kycLink?: string; status: string }): Step | undefined {
  switch (bridge?.status) {
    case "NOT_STARTED":
      return "pending";
    case "ONBOARDING":
      return bridge.kycLink === undefined ? "review" : "action";
    case "ACTIVE":
      return "completed";
    case "CONTACT_SUPPORT":
      return "failed";
    case "NOT_AVAILABLE":
      return "unavailable";
  }
}
