import React from "react";
import { useTranslation } from "react-i18next";

import { toast } from "@tamagui/toast";

import { useMutation, useQueries, useQuery } from "@tanstack/react-query";
import { readContract } from "@wagmi/core/actions";
import { zeroAddress } from "viem";

import { chains, exaPreviewerAbi } from "@exactly/common/generated/chain";

import formatTokenAmount from "../../utils/formatTokenAmount";
import { balancesOptions } from "../../utils/lifi";
import networkOptions from "../../utils/networkOptions";
import { kycMutationOptions } from "../../utils/persona";
import reportError from "../../utils/reportError";
import useAccount from "../../utils/useAccount";
import exaConfig from "../../utils/wagmi/exa";
import InfoAlert from "../shared/InfoAlert";

export default function WaitingAlert() {
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const { address } = useAccount();
  const { data: balances } = useQuery(balancesOptions(address));
  const previews = useQueries({ queries: networks.map(({ id }) => networkOptions(address, id)) });
  const firewalls = useQueries({
    queries: networks.map(({ id, exaPreviewer }) => ({
      queryKey: ["firewall", id],
      queryFn: async () => {
        const { firewall } = await readContract(exaConfig, {
          chainId: id,
          address: exaPreviewer,
          abi: exaPreviewerAbi,
          functionName: "discover",
          args: [[]],
        });
        return firewall !== zeroAddress;
      },
      staleTime: Infinity,
      meta: { reportOnce: true },
    })),
  });
  const { mutate: beginKYC, isPending } = useMutation(kycMutationOptions());
  return networks.map(({ id, name }, index) => {
    if (!firewalls[index]?.data) return null;
    const collateral = previews[index]?.data?.collateral;
    const tokens = (balances?.[id] ?? []).flatMap(({ address: asset, amount, ...token }) =>
      amount && collateral?.includes(asset.toLowerCase()) ? [{ ...token, amount }] : [],
    );
    if (tokens.length === 0) return null;
    return (
      <InfoAlert
        key={id}
        title={t(
          "Your {{assets}} on {{network}} is not deposited yet. Verify your identity and we deposit it for you.",
          {
            count: tokens.length,
            assets: tokens
              .map(({ amount, decimals, symbol }) => `${formatTokenAmount(amount, decimals, language)} ${symbol}`)
              .join(", "),
            network: name,
          },
        )}
        actionText={t("Verify your identity")}
        loading={isPending}
        onPress={() => {
          beginKYC(undefined, {
            onError(error) {
              toast.error(t("Error verifying identity"), { duration: 1000 });
              reportError(error);
            },
          });
        }}
      />
    );
  });
}

const networks = [...chains.values()];
