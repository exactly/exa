import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AppState, Linking, Platform } from "react-native";

import { applicationId } from "expo-application";
import { ActivityAction, startActivityAsync } from "expo-intent-launcher";
import { getEnrolledLevelAsync, SecurityLevel } from "expo-local-authentication";

import { toast } from "@tamagui/toast";

import { useIsMutating, useMutation } from "@tanstack/react-query";
import { disconnect, getConnection, switchChain } from "@wagmi/core";
import { UserRejectedRequestError } from "viem";
import { base } from "viem/chains";
import { useConnect } from "wagmi";

import chain from "@exactly/common/generated/chain";
import tenants from "@exactly/common/tenants";

import { isContractOwner } from "./accountClient";
import alchemyConnector from "./alchemyConnector";
import errorToast from "./errorToast";
import queryClient, { type AuthMethod } from "./queryClient";
import reportError, { classifyError } from "./reportError";
import { track } from "./segment";
import { APIError, createCredential, getCredential, isUnlinked, origin } from "./server";
import { cover } from "./update";
import ownerConfig, { getConnector as getOwnerConnector, reconnected } from "./wagmi/owner";
import { connectWallet } from "./wallet";

import type { Credential } from "@exactly/common/validation";
import type { TFunction } from "i18next";

export default function useAuth(onSuccess?: (credential: Credential) => unknown) {
  const { t } = useTranslation();
  const [issue, setIssue] = useState<SignInIssue>("domain");
  const [open, setOpen] = useState(false);
  const [hybrid, setHybrid] = useState(false);
  const [brand, setBrand] = useState<string>();
  const [local, setLocal] = useState(false);
  const cancelSettingsRef = useRef<() => void>(undefined);
  useEffect(() => () => cancelSettingsRef.current?.(), []);
  const { mutateAsync: connectExa } = useConnect();
  const { mutateAsync: connectOwner } = useConnect({ config: ownerConfig });
  const { mutate, ...mutation } = useMutation({
    mutationKey: ["auth"],
    mutationFn: async ({
      method,
      register,
      hints,
      wallet,
    }: {
      hints?: string[];
      method: AuthMethod;
      register?: boolean;
      wallet?: boolean;
    }) => {
      queryClient.setQueryData(["method"], isPasskeyEnabled ? method : "siwe");
      if (method === "siwe") {
        await reconnected();
        const connection = getConnection(ownerConfig);
        if (wallet && connection.connector?.id !== "walletConnect") {
          if (!(await connectWallet())) throw new UserRejectedRequestError(new Error("wallet connection cancelled"));
        } else if (connection.isDisconnected || !connection.address) {
          await connectOwner({ connector: await getOwnerConnector() });
        }
        const { chainId, connector } = getConnection(ownerConfig);
        if (chainId !== chain.id && (connector?.id !== "walletConnect" || (await isContractOwner(chain.id)))) {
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
    onMutate: () => {
      cancelSettingsRef.current?.();
    },
    onSuccess,
    onError: (error: unknown, { method, register, wallet }) => {
      const { connector } = getConnection(ownerConfig);
      if (wallet && connector?.id === "walletConnect" && classifyError(error).walletRejected)
        disconnect(ownerConfig, { connector }).catch(reportError);
      return handleError(
        error,
        (value) => {
          setIssue(value);
          setHybrid(value === "backup" && hybridTransport);
          setBrand(value === "backup" ? brands[aaguid(error) ?? ""] : undefined);
          setLocal(
            value === "unlinked" &&
              error instanceof APIError &&
              "backupEligible" in error &&
              error.backupEligible === false,
          );
          setOpen(true);
        },
        t,
        method === "siwe" || !register,
      );
    },
  });
  function signIn(variables: Parameters<typeof mutate>[0]) {
    if (queryClient.isMutating({ mutationKey: ["auth"] }) > 0) return;
    mutate(variables);
  }
  function openSettings(launch: () => Promise<void>) {
    cancelSettingsRef.current?.();
    const uncover = cover({ native: true });
    let left = false;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "background") left = true;
      else if (state === "active" && left) retry(true);
    });
    function cancel() {
      subscription.remove();
      uncover();
      if (cancelSettingsRef.current !== cancel) return;
      cancelSettingsRef.current = undefined;
    }
    cancelSettingsRef.current = cancel;
    launch().catch((error: unknown) => {
      if (cancelSettingsRef.current !== cancel) return;
      reportError(error);
      retry();
    });
  }
  function retry(settings = false) {
    cancelSettingsRef.current?.();
    if (!mutation.variables) return;
    if (issue === "backup") track("Passkey Backup Retried", { hybrid, settings });
    signIn({ ...mutation.variables, hints: hybrid ? ["hybrid"] : undefined });
  }
  return {
    signIn,
    dialog: {
      issue,
      open,
      hybrid,
      brand,
      local,
      onClose: () => {
        setOpen(false);
      },
      onRetry: () => {
        retry();
      },
      onProviders: () => {
        openSettings(async () => {
          await startActivityAsync(ActivityAction.CREDENTIAL_PROVIDER, { data: `package:${applicationId}` }).catch(() =>
            Linking.sendIntent("android.settings.SYNC_SETTINGS"),
          );
        });
      },
      onLock: () => {
        openSettings(() =>
          Linking.sendIntent("android.app.action.SET_NEW_PASSWORD").catch(() =>
            Linking.sendIntent("android.settings.SECURITY_SETTINGS"),
          ),
        );
      },
    },
    ...mutation,
    isPending: useIsMutating({ mutationKey: ["auth"] }) > 0,
  };
}

export const isPasskeyEnabled = chain.id !== base.id || Object.hasOwn(tenants, origin);

function handleError(
  error: unknown,
  onIssue: (issue: SignInIssue) => void,
  t: TFunction,
  auth: boolean,
  lock?: null | SecurityLevel,
): Promise<void> | undefined {
  if (
    lock === undefined &&
    error instanceof Error &&
    error.message.startsWith("androidx.credentials.exceptions.domerrors.ConstraintError")
  ) {
    return getEnrolledLevelAsync().then(
      (level) => handleError(error, onIssue, t, auth, level),
      (lookupError: unknown) => {
        reportError(lookupError);
        return handleError(error, onIssue, t, auth, null);
      },
    );
  }
  const passkey =
    error instanceof Error
      ? ("code" in error && error.code === "ERR_BIOMETRIC") || error.message.includes("Biometrics must be enabled")
        ? "biometrics"
        : error.message.includes("Stolen Device Protection is enabled")
          ? "stolen"
          : ("code" in error && error.code === "ERR_PENDING_PASSKEY_REQUEST") ||
              error.message.includes("There is already a pending passkey request")
            ? "pending"
            : error.message === "Error connecting to Web Authentication service."
              ? "unavailable"
              : error.message === "An unknown error occurred while talking to the credential manager."
                ? "manager"
                : lock === SecurityLevel.NONE
                  ? "lock"
                  : undefined
      : undefined;
  if (passkey) {
    if (!auth) reportError(error, passkey === "lock" ? { level: "warning" } : undefined);
    queryClient.setQueryData(["method"], undefined);
    onIssue(passkey);
    return;
  }
  const { authKnown, bundleCancelled, passkeyCancelled, passkeyNotAllowed, walletIncomplete, walletRejected } =
    classifyError(error);
  if (authKnown) {
    const cancelled = bundleCancelled || passkeyCancelled || passkeyNotAllowed || walletRejected;
    if (!cancelled && !auth) reportError(error);
    queryClient.setQueryData(["method"], undefined);
    toast.error(
      error instanceof Error && "abandoned" in error
        ? auth
          ? t("Sign-in timed out. Please try again.")
          : t("Something went wrong. Please try again.")
        : t("Authentication cancelled"),
      { duration: 1000 },
    );
    return;
  }
  if (error instanceof APIError && error.text === "backup eligibility required") {
    reportError(error, { level: "warning" });
    track("Passkey Backup Rejected", { aaguid: aaguid(error) });
    onIssue("backup");
    return;
  }
  if (
    error instanceof Error &&
    (error.message.startsWith("The operation couldn’t be completed. Application with identifier") ||
      error.message.startsWith("androidx.credentials.exceptions.domerrors.DataError") ||
      error.message.startsWith("androidx.credentials.exceptions.domerrors.SecurityError"))
  ) {
    onIssue("domain");
  } else if (walletIncomplete) {
    onIssue("wallet");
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

export type SignInIssue =
  | "backup"
  | "biometrics"
  | "domain"
  | "lock"
  | "manager"
  | "passkey"
  | "pending"
  | "stolen"
  | "tenant"
  | "unavailable"
  | "unlinked"
  | "wallet";

const brands: Record<string, string> = {
  "584d4354-4150-2d30-3030-303030303032": "Xiaomi",
  "7669766f-7061-7373-6b65-796775696430": "vivo",
};

function aaguid(error: unknown) {
  return error instanceof APIError && "aaguid" in error && typeof error.aaguid === "string" ? error.aaguid : undefined;
}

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
