import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AppState, Linking, Platform } from "react-native";

import { toast } from "@tamagui/toast";

import { startNewTrace } from "@sentry/browser";
import { startInactiveSpan, startSpan, withActiveSpan, type Span } from "@sentry/react-native";
import { useIsMutating, useMutation } from "@tanstack/react-query";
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
import { cover } from "./update";
import ownerConfig, { getConnector as getOwnerConnector, reconnected } from "./wagmi/owner";

import type { Credential } from "@exactly/common/validation";
import type { TFunction } from "i18next";

export default function useAuth(onSuccess?: (credential: Credential) => unknown) {
  const { t } = useTranslation();
  const [issue, setIssue] = useState<SignInIssue>("domain");
  const [open, setOpen] = useState(false);
  const [hybrid, setHybrid] = useState(false);
  const [brand, setBrand] = useState<string>();
  const [local, setLocal] = useState(false);
  const cancelProvidersRef = useRef<() => void>(undefined);
  const traceRef = useRef<Span>(undefined);
  useEffect(() => () => cancelProvidersRef.current?.(), []);
  const { mutateAsync: connectExa } = useConnect();
  const { mutateAsync: connectOwner } = useConnect({ config: ownerConfig });
  const { mutate, ...mutation } = useMutation({
    mutationKey: ["auth"],
    mutationFn: async ({ method, register, hints }: { hints?: string[]; method: AuthMethod; register?: boolean }) => {
      queryClient.setQueryData(["method"], isPasskeyEnabled ? method : "siwe");
      const root = startNewTrace(() =>
        startInactiveSpan({
          name: "auth",
          op: "auth",
          attributes: {
            "auth.kind": register ? "sign up" : "sign in",
            "auth.method": queryClient.getQueryData<AuthMethod>(["method"]),
            "auth.hybrid": hints?.includes("hybrid") ?? false,
          },
        }),
      );
      traceRef.current = root;
      if (method === "siwe") {
        await startSpan({ name: "wallet.connect", op: "wallet.connect", parentSpan: root }, async () => {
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
        });
      }
      const credential =
        method === "siwe" || !register ? await getCredential(root) : await createCredential(hints, root);
      queryClient.setQueryData<Credential>(["credential"], credential);
      await startSpan({ name: "auth.account", op: "auth.account", parentSpan: root }, () =>
        connectExa({ connector: alchemyConnector }),
      );
      root.setStatus({ code: 1 }).end();
      return credential;
    },
    onMutate: () => {
      cancelProvidersRef.current?.();
    },
    onSuccess,
    onError: (error: unknown, { method, register }) => {
      const root = traceRef.current;
      const status = withActiveSpan(root ?? null, () =>
        handleError(
          error,
          (value) => {
            root?.setAttribute("auth.issue", value);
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
        ),
      );
      root?.setStatus({ code: 2, message: status }).end();
    },
  });
  function signIn(variables: Parameters<typeof mutate>[0]) {
    if (queryClient.isMutating({ mutationKey: ["auth"] }) > 0) return;
    mutate(variables);
  }
  function retry(settings = false) {
    cancelProvidersRef.current?.();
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
        cancelProvidersRef.current?.();
        const uncover = cover({ native: true });
        let left = false;
        const subscription = AppState.addEventListener("change", (state) => {
          if (state === "background") left = true;
          else if (state === "active" && left) retry(true);
        });
        function cancel() {
          subscription.remove();
          uncover();
          if (cancelProvidersRef.current !== cancel) return;
          cancelProvidersRef.current = undefined;
        }
        cancelProvidersRef.current = cancel;
        Linking.sendIntent("android.settings.SYNC_SETTINGS").catch((error: unknown) => {
          if (cancelProvidersRef.current !== cancel) return;
          reportError(error);
          retry();
        });
      },
    },
    ...mutation,
    isPending: useIsMutating({ mutationKey: ["auth"] }) > 0,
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
    return "failed_precondition";
  }
  const { authKnown, bundleCancelled, passkeyCancelled, passkeyNotAllowed, walletRejected } = classifyError(error);
  if (authKnown) {
    const cancelled = bundleCancelled || passkeyCancelled || passkeyNotAllowed || walletRejected;
    if (!cancelled && !auth) reportError(error);
    queryClient.setQueryData(["method"], undefined);
    toast.error(t("Authentication cancelled"), { duration: 1000 });
    return cancelled ? "cancelled" : "internal_error";
  }
  if (error instanceof APIError && error.text === "backup eligibility required") {
    reportError(error, { level: "warning" });
    track("Passkey Backup Rejected", { aaguid: aaguid(error) });
    onIssue("backup");
    return "failed_precondition";
  }
  let status = "internal_error";
  if (
    error instanceof Error &&
    (error.message.startsWith("The operation couldn’t be completed. Application with identifier") ||
      error.message.startsWith("androidx.credentials.exceptions.domerrors.DataError"))
  ) {
    onIssue("domain");
    status = "failed_precondition";
  } else if (error instanceof Error && error.message === "NoCredentials") {
    onIssue("passkey");
    status = "not_found";
  } else if (isUnlinked(error)) {
    onIssue("unlinked");
    status = "not_found";
  } else if (error instanceof APIError && error.text === "other tenant") {
    onIssue("tenant");
    return "failed_precondition";
  } else if (error instanceof APIError && error.text === "no authentication") {
    toast.error(t("Sign-in timed out. Please try again."), { duration: 1000 });
    status = "deadline_exceeded";
  } else {
    errorToast(error, t("Something went wrong. Please try again."), { duration: 1000 });
    if (classifyError(error).network !== undefined) status = "unavailable";
  }
  if (!auth || queryClient.getQueryState(["auth"])?.error !== error) reportError(error);
  return status;
}

export type SignInIssue = "backup" | "biometrics" | "domain" | "passkey" | "pending" | "stolen" | "tenant" | "unlinked";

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
