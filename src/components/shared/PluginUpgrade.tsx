import React from "react";
import { useTranslation } from "react-i18next";

import { toast } from "@tamagui/toast";

import { useIsMutating, useMutation } from "@tanstack/react-query";
import { useBytecode, useSendCalls } from "wagmi";

import chain, { exaPluginAddress } from "@exactly/common/generated/chain";

import InfoAlert from "./InfoAlert";
import reportError, { classifyError } from "../../utils/reportError";
import useAccount from "../../utils/useAccount";
import useExaPlugin from "../../utils/useExaPlugin";
import useProposalManager from "../../utils/useProposalManager";
import useSingleMutation from "../../utils/useSingleMutation";
import { useUpgradeCalls } from "../../utils/useUpgrade";
import exa from "../../utils/wagmi/exa";
import waitForCalls from "../../utils/waitForCalls";

export default function PluginUpgrade() {
  const { t } = useTranslation();
  const { mutateAsync: mutateSendCalls } = useSendCalls();
  const { address } = useAccount();
  const { data: bytecode } = useBytecode({ address, chainId: chain.id, query: { enabled: !!address } });
  const { plugin, refetch: refetchPlugin } = useExaPlugin(chain.id);
  const proposalManager = useProposalManager(chain.id);
  const { upgrade } = useUpgradeCalls(address, chain.id, bytecode ? plugin : undefined);
  const upgrading = useIsMutating({ mutationKey: ["plugin", "upgrade"] }) > 0;
  const sent = useIsMutating({ mutationKey: ["plugin", "upgrade", "sent"] }) > 0;
  const { mutateAsync: confirmUpgrade } = useMutation({
    mutationKey: ["plugin", "upgrade", "sent"],
    mutationFn: async (id: string) => {
      const { status } = await waitForCalls(exa, id);
      if (status === "failure") throw new Error("failed to upgrade plugin");
      for (let attempt = 1; (await refetchPlugin()) !== exaPluginAddress && attempt < 5; ++attempt) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
      }
    },
  });
  const { mutate: updatePlugin } = useSingleMutation({
    mutationKey: ["plugin", "upgrade"],
    mutationFn: async () => {
      const { id } = await mutateSendCalls({ chainId: chain.id, calls: upgrade });
      await confirmUpgrade(id);
    },
    onSuccess() {
      toast.success(t("Account upgraded!"), { duration: 1000 });
    },
    meta: {
      toast: (error) =>
        classifyError(error).authKnown ? undefined : [t("Error upgrading account"), { duration: 1000 }],
    },
    onError(error) {
      reportError(error);
    },
  });

  if (upgrade.length === 0 || proposalManager !== null || sent) return null;

  return (
    <InfoAlert
      title={t("An account upgrade is required to access the latest features.")}
      actionText={t("Upgrade account now")}
      loading={upgrading}
      onPress={() => {
        updatePlugin();
      }}
    />
  );
}
