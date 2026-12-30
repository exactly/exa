import React from "react";
import { useTranslation } from "react-i18next";

import { useRouter } from "expo-router";

import chain from "@exactly/common/generated/chain";

import { bridgeMethods, currencies } from "../../utils/currencies";
import networkLogos from "../../utils/networkLogos";
import useIsBusiness from "../../utils/useIsBusiness";
import AddFundsOption from "../add-funds/AddFundsOption";
import AssetLogo from "../shared/AssetLogo";
import Image from "../shared/Image";
import Text from "../shared/Text";
import View from "../shared/View";

export default function RampButton({
  currency,
  declaration,
  direction,
  network,
  provider,
  status,
  verification,
}: {
  currency: string;
  declaration?: "rejected" | "required" | "review";
  direction: "offramp" | "onramp";
  network?: string;
  provider: "bridge" | "manteca";
  status: "ACTIVE" | "CONTACT_SUPPORT" | "NOT_AVAILABLE" | "NOT_STARTED" | "ONBOARDING";
  verification?: "needed" | "review";
}) {
  const business = useIsBusiness();
  const { t } = useTranslation();
  const router = useRouter();
  const isCrypto = !!network;
  const offramp = direction === "offramp";

  if (status === "NOT_AVAILABLE") return null;

  function handlePress() {
    if (business && status !== "ACTIVE") {
      router.navigate("/business");
      return;
    }
    const params = { currency, provider, ...(network && { network }) };
    switch (status) {
      case "NOT_STARTED":
        if (declaration) {
          router.navigate({
            pathname: offramp ? "/send-funds/kyc" : "/add-funds/kyc",
            params: { ...params, kycCode: "missing fields", direction },
          });
          break;
        }
        router.navigate({ pathname: offramp ? "/send-funds/onboard" : "/add-funds/onboard", params });
        break;
      case "ONBOARDING":
        router.navigate({
          pathname: offramp ? "/send-funds/status" : "/add-funds/status",
          params: { ...params, status: "ONBOARDING", direction },
        });
        break;
      case "CONTACT_SUPPORT":
        router.navigate({
          pathname: offramp ? "/send-funds/status" : "/add-funds/status",
          params: { ...params, status: "CONTACT_SUPPORT", direction },
        });
        break;
      case "ACTIVE":
        router.navigate({
          pathname: offramp
            ? provider === "manteca"
              ? "/send-funds/offramp-recipient"
              : "/send-funds/recipients"
            : isCrypto
              ? "/add-funds/add-crypto"
              : "/add-funds/ramp",
          params,
        });
        break;
    }
  }

  if (isCrypto) {
    return (
      <AddFundsOption
        disabled={offramp}
        icon={
          <View position="relative" width="s5" height="s5">
            <AssetLogo symbol={currency} width={24} height={24} />
            {network && network in networkLogos && (
              <View
                position="absolute"
                bottom={-4}
                right={-4}
                borderRadius="r_0"
                borderWidth={1}
                borderColor="white"
                overflow="hidden"
              >
                <Image source={{ uri: networkLogos[network] }} width={14} height={14} borderRadius="r_0" />
              </View>
            )}
          </View>
        }
        title={
          offramp
            ? t("{{currency}} via {{network}}", { currency, network })
            : t("{{currency}} from {{network}}", { currency, network })
        }
        subtitle={offramp ? t("Send USDC") : t("Receive USDC on {{chain}}", { chain: chain.name })}
        onPress={handlePress}
      />
    );
  }

  const info = currency in currencies ? currencies[currency as keyof typeof currencies] : undefined;
  const emoji = info?.emoji ?? "💰";
  const shortName = t(info?.shortName ?? currency);
  const method = currency in bridgeMethods ? bridgeMethods[currency as keyof typeof bridgeMethods] : undefined;
  const title =
    provider === "bridge" && method
      ? t("{{currency}} via {{method}}", { currency: shortName, method: t(method) })
      : !offramp && provider === "manteca" && currency === "USD"
        ? t("{{currency}} from Argentina", { currency: shortName })
        : shortName;

  return (
    <AddFundsOption
      icon={<Text>{emoji}</Text>}
      title={title}
      subtitle={
        verification === "needed" || (declaration && declaration !== "review")
          ? t("Verification needed")
          : verification === "review" || declaration === "review"
            ? t("Verification in review")
            : offramp
              ? t("Send USDC")
              : t("Receive USDC")
      }
      onPress={handlePress}
    />
  );
}
