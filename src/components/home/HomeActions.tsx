import React, { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { useRouter } from "expo-router";

import { toast } from "@tamagui/toast";
import { XStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";
import { useBytecode, useReadContract } from "wagmi";
import { readContractQueryOptions } from "wagmi/query";

import chain from "@exactly/common/generated/chain";
import { upgradeableModularAccountAbi } from "@exactly/common/generated/hooks";

import { ArrowDownToLine } from "../../generated/icons/ArrowDownToLine";
import { ArrowUpRight } from "../../generated/icons/ArrowUpRight";
import { HandCoins } from "../../generated/icons/HandCoins";
import { Repeat } from "../../generated/icons/Repeat";
import deployedOptions from "../../utils/deployedOptions";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import useAccount from "../../utils/useAccount";
import useExaPlugin from "../../utils/useExaPlugin";
import useMove from "../../utils/useMove";
import { useProposalManagerQuery } from "../../utils/useProposalManager";
import exa from "../../utils/wagmi/exa";
import Button from "../shared/StyledButton";

export default function HomeActions() {
  const router = useRouter();
  const { address: account } = useAccount();
  const { data: bytecode } = useBytecode({ address: account, chainId: chain.id, query: { enabled: !!account } });
  const { t } = useTranslation();
  const { source } = useMove();
  const { data: elsewhere } = useQuery(deployedOptions(bytecode ? undefined : account, source?.chainId));
  const remote = !bytecode && !!elsewhere;
  const actions = useMemo(
    () => [
      { key: "deposit", title: t("Deposit"), Icon: ArrowDownToLine },
      { key: "send", title: t("Send", { context: "home" }), Icon: ArrowUpRight },
      ...(bytecode || remote ? [{ key: "swap" as const, title: t("Swap", { context: "home" }), Icon: Repeat }] : []),
      ...(bytecode ? [{ key: "borrow" as const, title: t("Borrow", { context: "home" }), Icon: HandCoins }] : []),
    ],
    [bytecode, remote, t],
  );
  const [column, setColumn] = useState(0);
  const [labels, setLabels] = useState<Record<string, number>>({});
  const widest = Math.max(0, ...actions.map(({ title }) => labels[title] ?? 0));
  const scale = column && widest ? Math.min(1, (column * 0.94) / widest) : 1;

  const { plugin, refetch: refetchPlugin } = useExaPlugin(chain.id);
  const { proposalManager, failed: managerFailed, refetch: refetchManager } = useProposalManagerQuery(chain.id);
  const retryingRef = useRef(false);
  const [retrying, setRetrying] = useState(false);
  const { isPending } = useReadContract({
    chainId: chain.id,
    functionName: "proposals",
    abi: legacyAbi,
    address: plugin,
    args: account ? [account] : undefined,
    query: { enabled: !!account && !!plugin && proposalManager === null },
  });

  const handleSend = async () => {
    let manager = proposalManager;
    if (manager === undefined) {
      if (!managerFailed || retryingRef.current) return;
      retryingRef.current = true;
      setRetrying(true);
      manager = await refetchManager().finally(() => {
        retryingRef.current = false;
        setRetrying(false);
      });
      if (manager === undefined) {
        toast.error(t("An error occurred. Please try again later."), { duration: 1000 });
        return;
      }
    }
    if (manager) {
      router.push("/send-funds");
    } else {
      if (proposalManager === null && isPending) return;
      const found = plugin ?? (await refetchPlugin());
      const proposals = await queryClient
        .fetchQuery({
          ...readContractQueryOptions(exa, {
            chainId: chain.id,
            functionName: "proposals",
            abi: legacyAbi,
            address: found,
            args: account ? [account] : undefined,
          }),
          retry: 2,
        })
        .catch(() => undefined);
      if (!proposals) {
        toast.error(t("An error occurred. Please try again later."), { duration: 1000 });
        return;
      }
      router.push(proposals[0] > 0n ? "/pending-proposals" : "/send-funds");
    }
  };
  return (
    <XStack gap="s3" justifyContent="space-between" width="100%">
      {actions
        .filter(({ title }) => !labels[title])
        .map(({ title }) => (
          <Button.Label
            key={title}
            aria-hidden
            position="absolute"
            opacity={0}
            pointerEvents="none"
            fontSize={probe}
            onLayout={({ nativeEvent }) => {
              if (!nativeEvent.layout.width) return;
              setLabels((current) => ({ ...current, [title]: nativeEvent.layout.width }));
            }}
          >
            {title}
          </Button.Label>
        ))}
      {actions.map(({ key, title, Icon }) => {
        const disabled = key !== "deposit" && !bytecode && !remote;
        const loading =
          key === "send" &&
          !!bytecode &&
          (proposalManager === undefined ? !managerFailed || retrying : proposalManager === null && isPending);
        const handlePress = disabled
          ? undefined
          : () => {
              switch (key) {
                case "deposit":
                  router.push("/add-funds");
                  break;
                case "send":
                  if (remote) {
                    router.push("/send-funds");
                    break;
                  }
                  handleSend().catch(reportError);
                  break;
                case "swap":
                  router.push("/swaps");
                  break;
                case "borrow":
                  router.push("/loan");
                  break;
              }
            };
        return (
          <Button.Column
            key={key}
            primary={key === "deposit"}
            secondary={key !== "deposit"}
            disabled={disabled}
            loading={loading}
            flex={1}
            flexBasis={0}
            aria-label={title}
            role="button"
            aria-disabled={disabled || loading}
            onPress={handlePress}
            onLayout={({ nativeEvent }) => {
              setColumn(nativeEvent.layout.width);
            }}
          >
            <Button width="100%" padding="s3_5" justifyContent="center" minHeight="auto">
              <Button.Icon>
                <Icon />
              </Button.Icon>
            </Button>
            <Button.Label fontSize={probe * scale}>{title}</Button.Label>
          </Button.Column>
        );
      })}
    </XStack>
  );
}

const probe = 14;

const legacyAbi = [
  ...upgradeableModularAccountAbi,
  {
    type: "function",
    inputs: [{ name: "account", internalType: "address", type: "address" }],
    name: "proposals",
    outputs: [
      { name: "amount", internalType: "uint256", type: "uint256" },
      { name: "market", internalType: "contract IMarket", type: "address" },
      { name: "receiver", internalType: "address", type: "address" },
      { name: "timestamp", internalType: "uint256", type: "uint256" },
    ],
    stateMutability: "view",
  },
] as const;
