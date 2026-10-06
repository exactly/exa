import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Platform } from "react-native";

import { toast } from "@tamagui/toast";

import { useMutation } from "@tanstack/react-query";
import { getConnection, switchChain } from "@wagmi/core";
import { base } from "viem/chains";
import { useConnect } from "wagmi";

import chain from "@exactly/common/generated/chain";
import tenants from "@exactly/common/tenants";

import alchemyConnector from "./alchemyConnector";
import errorToast from "./errorToast";
import queryClient, { type AuthMethod } from "./queryClient";
import reportError, { classifyError } from "./reportError";
import { track } from "./segment";
import { APIError, createCredential, getCredential, isUnlinked, origin } from "./server";
import ownerConfig, { getConnector as getOwnerConnector, reconnected } from "./wagmi/owner";

import type { Credential } from "@exactly/common/validation";
import type { TFunction } from "i18next";

export default function useAuth(onSuccess?: (credential: Credential) => unknown) {
  const { t } = useTranslation();
  const [issue, setIssue] = useState<SignInIssue>("domain");
  const [open, setOpen] = useState(false);
  const [hybrid, setHybrid] = useState(false);
  const { mutateAsync: connectExa } = useConnect();
  const { mutateAsync: connectOwner } = useConnect({ config: ownerConfig });
  const { mutate: signIn, ...mutation } = useMutation({
    mutationFn: async ({ method, register, hints }: { hints?: string[]; method: AuthMethod; register?: boolean }) => {
      queryClient.setQueryData(["method"], isPasskeyEnabled ? method : "siwe");
      if (method === "siwe") {
        await reconnected();
        const connection = getConnection(ownerConfig);
        if (connection.isDisconnected || !connection.address) {
          await connectOwner({ connector: await getOwnerConnector() });
        }
        if (getConnection(ownerConfig).chainId !== chain.id) {
          await switchChain(ownerConfig, { chainId: chain.id }).catch((error: unknown) => {
            if (!classifyError(error).walletRejected) reportError(error, { level: "warning" });
          });
        }
      }
      const credential = method === "siwe" || !register ? await getCredential() : await createCredential(hints);
      if (register && method !== "siwe") track("Account Created");
      queryClient.setQueryData<Credential>(["credential"], credential);
      await connectExa({ connector: alchemyConnector });
      return credential;
    },
    onSuccess,
    onError: (error: unknown, { method, register }) => {
      handleError(
        error,
        (value) => {
          setIssue(value);
          setHybrid(value === "backup" && hybridTransport);
          setOpen(true);
        },
        t,
        method === "siwe" || !register,
      );
    },
  });
  return {
    signIn,
    dialog: {
      issue,
      open,
      hybrid,
      onClose: () => {
        setOpen(false);
      },
      onRetry: () => {
        if (!mutation.variables) return;
        if (issue === "backup") track("Passkey Backup Retried", { hybrid });
        signIn({ ...mutation.variables, hints: hybrid ? ["hybrid"] : undefined });
      },
    },
    ...mutation,
  };
}

export const isPasskeyEnabled = chain.id !== base.id || Object.hasOwn(tenants, origin);

function handleError(error: unknown, onIssue: (issue: SignInIssue) => void, t: TFunction, auth: boolean) {
  const passkey =
    error instanceof Error
      ? ("code" in error && error.code === "ERR_BIOMETRIC") || error.message.includes("Biometrics must be enabled")
        ? "biometrics"
        : error.message.includes("Stolen Device Protection is enabled")
          ? "stolen"
          : ("code" in error && error.code === "ERR_PENDING_PASSKEY_REQUEST") ||
              error.message.includes("There is already a pending passkey request")
            ? "pending"
            : undefined
      : undefined;
  if (passkey) {
    if (!auth) reportError(error);
    queryClient.setQueryData(["method"], undefined);
    onIssue(passkey);
    return;
  }
  const { authKnown, bundleCancelled, passkeyCancelled, passkeyNotAllowed, walletRejected } = classifyError(error);
  if (authKnown) {
    const cancelled = bundleCancelled || passkeyCancelled || passkeyNotAllowed || walletRejected;
    if (!cancelled && !auth) reportError(error);
    queryClient.setQueryData(["method"], undefined);
    toast.error(t("Authentication cancelled"), { duration: 1000 });
    return;
  }
  if (error instanceof APIError && error.text === "backup eligibility required") {
    reportError(error, { level: "warning" });
    track("Passkey Backup Rejected");
    onIssue("backup");
    return;
  }
  if (
    error instanceof Error &&
    error.message.startsWith("The operation couldn’t be completed. Application with identifier")
  ) {
    onIssue("domain");
  } else if (error instanceof Error && error.message === "NoCredentials") {
    onIssue("passkey");
  } else if (isUnlinked(error)) {
    onIssue("unlinked");
  } else if (error instanceof APIError && error.text === "other tenant") {
    onIssue("tenant");
    return;
  } else if (error instanceof APIError && error.text === "no authentication") {
    toast.error(t("Sign-in timed out. Please try again."), { duration: 1000 });
  } else {
    errorToast(error, t("Something went wrong. Please try again."), { duration: 1000 });
  }
  if (auth && queryClient.getQueryState(["auth"])?.error === error) return;
  reportError(error);
}

export type SignInIssue = "backup" | "biometrics" | "domain" | "passkey" | "pending" | "stolen" | "tenant" | "unlinked";

let hybridTransport = false;
if (
  Platform.OS === "web" &&
  typeof PublicKeyCredential !== "undefined" &&
  "getClientCapabilities" in PublicKeyCredential &&
  (navigator as { userAgentData?: { mobile: boolean } }).userAgentData?.mobile === false
) {
  PublicKeyCredential.getClientCapabilities()
    .then(({ hybridTransport: available }) => {
      hybridTransport = available === true;
    })
    .catch(reportError);
}
