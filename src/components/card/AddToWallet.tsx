import React, { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { AppState, Platform } from "react-native";

import { requireNativeModule } from "expo";

import { Spinner, XStack, YStack } from "tamagui";

import {
  addCardToAppleWallet,
  addCardToGoogleWallet,
  addListener,
  AddToWalletButton,
  canAddCardToAppleWallet,
  checkWalletAvailability,
  getCardStatusBySuffix,
  getSecureWalletInfo,
  hasEligibleTokenizationTarget,
  listTokens,
  presentAppleWalletPass,
  resumeAddCardToGoogleWallet,
} from "@expensify/react-native-wallet";
import { useQuery } from "@tanstack/react-query";

import { Check } from "../../generated/icons/Check";
import queryClient from "../../utils/queryClient";
import reportError, { classifyError } from "../../utils/reportError";
import { getProvisioning } from "../../utils/server";
import { cover } from "../../utils/update";
import useSingleMutation from "../../utils/useSingleMutation";
import Text from "../shared/Text";

export default function AddToWallet({ displayName, lastFour }: { displayName: string; lastFour: string }) {
  const { t } = useTranslation();
  const { data: wallet } = useWallet(lastFour);
  const { mutate: add, isPending: isAdding } = useSingleMutation({
    mutationFn: async () => {
      try {
        if (wallet?.status === "requireActivation") {
          if (Platform.OS === "ios") {
            await presentAppleWalletPass(lastFour);
            return;
          }
          const status = await open(async () => {
            const tokens = await listTokens();
            const token = tokens.find(({ lastDigits }) => lastDigits === lastFour);
            if (!token) throw new Error("missing wallet token");
            return resumeAddCardToGoogleWallet({
              cardHolderName: "Exa Card",
              network,
              tokenReferenceID: token.identifier,
            });
          });
          if (status === "error") throw new Error("google wallet activation error");
          return;
        }
        if (Platform.OS === "ios") {
          const { id, secret } = await getProvisioning();
          const { errorCode, errorDomain, status } = await open(async () => {
            const { identifier, receipt } = await tokenization.start(id, secret);
            return addCardToAppleWallet(
              {
                cardDescription: "Exa Card",
                cardHolderName: displayName,
                lastDigits: lastFour,
                network,
                primaryAccountIdentifier: identifier,
              },
              (nonce, signature, certificates) => tokenization.finish(receipt, certificates, nonce, signature),
            );
          });
          if (status === "error") throw new Error(`apple wallet error ${errorDomain} ${errorCode}`);
          return;
        }
        const { deviceID, walletAccountID } = await open(getSecureWalletInfo);
        const { opaquePaymentCard } = await encrypt(walletAccountID, deviceID);
        const status = await open(() =>
          addCardToGoogleWallet(
            {
              cardHolderName: "Exa Card",
              isGoogleOpaquePaymentCardSupported: true,
              lastDigits: lastFour,
              network,
              opaquePaymentCard,
              userAddress: {
                addressOne: "",
                administrativeArea: "",
                countryCode: "",
                locality: "",
                name: "",
                phoneNumber: "",
                postalCode: "",
              },
            },
            ({ serverSessionId, stableHardwareId, walletId }) =>
              encrypt(walletId, stableHardwareId ?? deviceID, serverSessionId),
          ),
        );
        if (status === "error") throw new Error("google wallet error");
      } catch (error) {
        if (
          error instanceof Error &&
          /Wallet could not be initialized|addPassHandler unavailable/.test(error.message)
        ) {
          return;
        }
        throw error;
      }
    },
    meta: {
      toast: (error) => (classifyError(error).authKnown ? undefined : [t("Something went wrong. Please try again.")]),
    },
    onError: (error) => {
      reportError(error);
    },
    onSettled: refresh,
  });
  useEffect(() => {
    const activation = addListener("onCardActivated", () => {
      refresh().catch(reportError);
    });
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") refresh().catch(reportError);
    });
    return () => {
      activation.remove();
      subscription.remove();
    };
  }, []);
  if (!wallet) return null;
  return (
    <YStack minHeight="s8" justifyContent="center">
      {isAdding ? (
        <Spinner color="interactiveBaseBrandDefault" />
      ) : wallet.addable ? (
        <AddToWalletButton
          buttonStyle="blackOutline"
          buttonType="badge"
          style={{ height: 48, width: 209 }}
          onPress={() => {
            add();
          }}
        />
      ) : (
        <XStack
          alignItems="center"
          gap="s2"
          {...(Platform.OS === "ios" && {
            role: "button",
            onPress: () => {
              presentAppleWalletPass(lastFour).catch(reportError);
            },
          })}
        >
          <Check size={16} color="uiSuccessSecondary" />
          <Text caption color="uiNeutralSecondary">
            {Platform.OS === "ios" ? t("Added to Apple Wallet") : t("Added to Google Wallet")}
          </Text>
        </XStack>
      )}
    </YStack>
  );
}

export function useWallet(lastFour = "", enabled = true) {
  return useQuery({
    queryKey: ["card", "wallet", lastFour],
    enabled: enabled && !!lastFour,
    queryFn: async () => {
      if (!(await checkWalletAvailability())) return null;
      const status = await getCardStatusBySuffix(lastFour);
      const addable =
        status === "requireActivation" ||
        (Platform.OS === "ios"
          ? await canAddCardToAppleWallet(lastFour, lastFour)
          : status === "not found" ||
            (status === "active" &&
              (await tokenization
                .issuer(lastFour)
                .then((issuer) => hasEligibleTokenizationTarget(lastFour, network, issuer))
                .catch((error: unknown) => {
                  reportError(error, { level: "warning" });
                  return false;
                }))));
      return addable || status !== "not found" ? { addable, status } : null;
    },
  });
}

const network = "VISA";
const tokenization = requireNativeModule<{
  encrypt: (
    id: string,
    secret: string,
    wallet: string,
    device: string,
    session?: string,
  ) => Promise<{ googleOpaquePaymentCard: string; opaquePaymentCard: string }>;
  finish: (
    receipt: string,
    certificates: string[],
    nonce: string,
    signature: string,
  ) => Promise<{ activationData: string; encryptedPassData: string; ephemeralPublicKey: string }>;
  issuer: (lastFour: string) => Promise<string>;
  start: (id: string, secret: string) => Promise<{ identifier?: string; receipt: string }>;
}>("Tokenization");

async function encrypt(wallet: string, device: string, session?: string) {
  const { id, secret } = await getProvisioning();
  return tokenization.encrypt(id, secret, wallet, device, session);
}

async function open<T>(sheet: () => Promise<T>) {
  const uncover = cover({ native: true, timeout: 60_000 });
  try {
    return await sheet();
  } finally {
    uncover();
  }
}

function refresh() {
  return queryClient.invalidateQueries({ queryKey: ["card", "wallet"] });
}
