import { useQuery } from "@tanstack/react-query";

import type { KYCStatus } from "./server";

export default function useKYC(enabled = true) {
  const { data, error, isFetched, isFetching, refetch } = useQuery<KYCStatus>({ queryKey: ["kyc", "status"], enabled });
  const code = data && "code" in data ? data.code : undefined;
  const approved = code === "ok" || code === "legacy kyc";
  return {
    approved,
    status: (approved
      ? "approved"
      : code === "processing"
        ? "review"
        : code === "kyc rejected"
          ? "failed"
          : "pending") as KYCState,
    legacy: code === "legacy kyc",
    review: code === "processing",
    failed: code === "kyc rejected",
    unverified: code === "not started" || code === "no kyc",
    error,
    isFetched,
    isFetching,
    refetch,
  };
}

export type KYCState = "approved" | "failed" | "pending" | "review";
