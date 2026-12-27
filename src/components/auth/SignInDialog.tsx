import React from "react";
import { useTranslation } from "react-i18next";
import { Linking, Platform } from "react-native";

import rpId, { domains } from "@exactly/common/rpId";
import tenants from "@exactly/common/tenants";

import { ExternalLink } from "../../generated/icons/ExternalLink";
import { RefreshCw } from "../../generated/icons/RefreshCw";
import { Settings } from "../../generated/icons/Settings";
import { loginUnidentified, newMessage, present } from "../../utils/intercom";
import openBrowser from "../../utils/openBrowser";
import reportError from "../../utils/reportError";
import { origin } from "../../utils/server";
import ownerConfig from "../../utils/wagmi/owner";
import ErrorDialog from "../shared/ErrorDialog";

import type { SignInIssue } from "../../utils/useAuth";

export default function SignInDialog({
  brand,
  hybrid,
  issue,
  local,
  open,
  onClose,
  onLock,
  onProviders,
  onRetry,
}: {
  brand?: string;
  hybrid: boolean;
  issue: SignInIssue;
  local: boolean;
  onClose: () => void;
  onLock: () => void;
  onProviders: () => void;
  onRetry: () => void;
  open: boolean;
}) {
  const { t } = useTranslation();
  switch (issue) {
    case "biometrics":
      return (
        <ErrorDialog
          open={open}
          title={t("Turn on Face ID")}
          description={t(
            "Your passkey is unlocked with Face ID or Touch ID. Open Settings, go to Face ID & Passcode and check that Face ID or Touch ID is set up. If it is locked, unlock your phone with your passcode. Then come back and try again.",
          )}
          action={{
            icon: <Settings />,
            label: t("Go to Settings"),
            onPress: () => {
              onClose();
              Linking.openSettings().catch(reportError);
            },
          }}
          onClose={onClose}
        />
      );
    case "lock":
      return (
        <ErrorDialog
          open={open}
          title={t("Set up a screen lock")}
          description={t(
            "Your passkey needs a screen lock to keep it safe. Open Settings and set up a PIN, pattern or password. Then come back and try again.",
          )}
          action={{
            icon: <Settings />,
            label: t("Go to Settings"),
            onPress: () => {
              onClose();
              onLock();
            },
          }}
          onClose={onClose}
        />
      );
    case "stolen":
      return (
        <ErrorDialog
          open={open}
          title={t("Use Face ID or Touch ID")}
          description={t(
            "Stolen Device Protection is on, so away from familiar places like home or work your passkey can only be unlocked with Face ID or Touch ID, not your passcode. Try again and unlock it with Face ID or Touch ID.",
          )}
          action={{
            icon: <RefreshCw />,
            label: t("Try again"),
            onPress: () => {
              onClose();
              onRetry();
            },
          }}
          onClose={onClose}
        />
      );
    case "pending":
      return (
        <ErrorDialog
          open={open}
          title={t("Another passkey request is open")}
          description={t(
            "Finish or close the passkey prompt that is already open, then try again. If you don’t see one, close the app completely and open it again.",
          )}
          action={{
            icon: <RefreshCw />,
            label: t("Try again"),
            onPress: () => {
              onClose();
              onRetry();
            },
          }}
          onClose={onClose}
        />
      );
    case "passkey":
      return (
        <ErrorDialog
          open={open}
          title={t("No passkey found on this device")}
          description={t(
            "If you already have an account, your passkey is saved in the password manager you used to create it, like Google Password Manager or 1Password. Make sure that password manager is installed on this device, signed in to the same account and turned on in your passwords settings. Then try again.",
          )}
          action={{
            icon: <RefreshCw />,
            label: t("Try again"),
            onPress: () => {
              onClose();
              onRetry();
            },
          }}
          onClose={onClose}
          onContact={() => {
            onClose();
            loginUnidentified()
              .then(() => newMessage(t("I can’t sign in. No passkey was found on my device.")))
              .catch(reportError);
          }}
        />
      );
    case "manager":
      return (
        <ErrorDialog
          open={open}
          title={t("We couldn’t use your password manager")}
          description={t(
            "Exa keeps your passkey in a password manager, like Google Password Manager or 1Password. Make sure one is set up and unlocked on this device, then try again. If it keeps happening, update your browser and Google Play services.",
          )}
          action={{
            icon: <RefreshCw />,
            label: t("Try again"),
            onPress: () => {
              onClose();
              onRetry();
            },
          }}
          onClose={onClose}
          onContact={() => {
            onClose();
            loginUnidentified()
              .then(() => newMessage(t("I can’t create or use my passkey. My password manager didn’t work.")))
              .catch(reportError);
          }}
        />
      );
    case "unavailable":
      return (
        <ErrorDialog
          open={open}
          title={t("Passkeys aren’t available right now")}
          description={t(
            "Your browser couldn’t reach the service that keeps your passkeys. Close and reopen your browser, then try again. If you opened Exa from a link inside another app, open it in your browser instead.",
          )}
          action={{
            icon: <RefreshCw />,
            label: t("Try again"),
            onPress: () => {
              onClose();
              onRetry();
            },
          }}
          onClose={onClose}
          onContact={() => {
            onClose();
            loginUnidentified()
              .then(() => newMessage(t("I can’t sign in. My browser can’t reach my passkeys.")))
              .catch(reportError);
          }}
        />
      );
    case "wallet":
      return (
        <ErrorDialog
          open={open}
          title={t("Finish setting up your wallet")}
          description={`${t(
            "Your browser wallet doesn’t have an account yet. Open its extension, create or import a wallet, then come back and try again.",
          )}${ownerConfig.connectors.filter(({ id, type }) => type === "injected" && id !== "injected").length > 1 ? ` ${t("You have more than one wallet in this browser. To use another one, turn off the extension that has no account, then reload this page.")}` : ""}`}
          action={{
            icon: <RefreshCw />,
            label: t("Try again"),
            onPress: () => {
              onClose();
              onRetry();
            },
          }}
          onClose={onClose}
        />
      );
    case "backup":
      return (
        <ErrorDialog
          open={open}
          title={t("This passkey can’t be backed up")}
          description={
            Platform.OS === "android"
              ? brand
                ? t(
                    "The password manager built into your {{brand}} phone keeps this passkey only on this phone, so losing the phone would mean losing your account. Choose a password manager that syncs, like Google Password Manager, 1Password or Bitwarden, and save your passkey there.",
                    { brand },
                  )
                : t(
                    "The password manager you picked keeps this passkey only on this device, so losing the device would mean losing your account. Choose a password manager that syncs, like Google Password Manager, 1Password or Bitwarden, and save your passkey there.",
                  )
              : `${t(
                  "The password manager you picked keeps this passkey only on this device, so losing the device would mean losing your account. Try again and save it to a password manager that syncs, like Google Password Manager, iCloud Keychain or 1Password.",
                )}${hybrid ? ` ${t("On a computer, trying again shows a QR code: scan it with your phone to save the passkey there.")}` : Platform.OS === "web" ? ` ${t("You can also save it on your phone.")}` : ""}`
          }
          action={
            Platform.OS === "android"
              ? {
                  icon: <Settings />,
                  label: t("Choose password manager"),
                  onPress: () => {
                    onClose();
                    onProviders();
                  },
                }
              : {
                  icon: <RefreshCw />,
                  label: t("Try again"),
                  onPress: () => {
                    onClose();
                    onRetry();
                  },
                }
          }
          onClose={onClose}
          onContact={() => {
            onClose();
            loginUnidentified()
              .then(() => newMessage(t("I can’t create my account. My password manager can’t back up passkeys.")))
              .catch(reportError);
          }}
        />
      );
    case "unlinked":
      return (
        <ErrorDialog
          open={open}
          title={t("This passkey isn’t linked to an account")}
          description={
            local
              ? t(
                  "It was saved only on this device, so it couldn’t be used to create an account. If you have an account, try again and pick the passkey you created it with. If not, create your account again and save the passkey to a password manager that syncs.",
                )
              : t(
                  "If you have an account, try again and pick the passkey you created it with. If not, create your account.",
                )
          }
          action={{
            icon: <RefreshCw />,
            label: t("Try again"),
            onPress: () => {
              onClose();
              onRetry();
            },
          }}
          onClose={onClose}
          onContact={() => {
            onClose();
            loginUnidentified()
              .then(() => newMessage(t("I can’t sign in. My passkey isn’t linked to an account.")))
              .catch(reportError);
          }}
        />
      );
    case "tenant": {
      const tenant = Object.hasOwn(tenants, origin);
      const retry = {
        icon: <RefreshCw />,
        label: t("Try again"),
        onPress: () => {
          onClose();
          onRetry();
        },
      };
      const business =
        !tenant && businessOrigin
          ? {
              icon: <ExternalLink />,
              label: t("Open Exa for Business"),
              onPress: () => {
                if (Platform.OS === "web") {
                  window.location.assign(businessOrigin);
                  return;
                }
                openBrowser(businessOrigin, { external: true }).then(onClose).catch(reportError);
              },
            }
          : undefined;
      return (
        <ErrorDialog
          open={open}
          title={tenant ? t("This passkey is for a personal account") : t("This passkey is for a business account")}
          description={
            tenant
              ? t("Use it to sign in on the Exa app. Here, pick the passkey you created your business account with.")
              : t("Use it to sign in on Exa for Business. Here, pick the passkey you created this account with.")
          }
          action={business ?? retry}
          secondary={business && retry}
          onClose={onClose}
          onContact={() => {
            onClose();
            loginUnidentified().then(present).catch(reportError);
          }}
        />
      );
    }
    case "domain":
      return (
        <ErrorDialog
          open={open}
          title={t("Verification failed")}
          description={t(
            "Please check your internet connection and try again in a moment. If the problem persists, reinstalling the app may help.",
          )}
          onClose={onClose}
          onContact={() => {
            onClose();
            loginUnidentified().then(present).catch(reportError);
          }}
        />
      );
  }
}

export const businessOrigin = Object.keys(tenants).find((tenant) => {
  const { hostname } = new URL(tenant);
  const id = domains[hostname] ?? hostname;
  return id === rpId || id.endsWith(`.${rpId}`);
});
