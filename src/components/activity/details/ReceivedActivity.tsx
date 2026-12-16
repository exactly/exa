import React from "react";
import { useTranslation } from "react-i18next";

import { XStack, YStack } from "tamagui";

import { skipToken, useQuery } from "@tanstack/react-query";
import { getPublicClient } from "@wagmi/core";
import { encodeEventTopics, formatLog, isAddressEqual, numberToHex, pad, parseEventLogs, zeroAddress } from "viem";
import { toCoinType } from "viem/ens";

import chain from "@exactly/common/generated/chain";
import { marketAbi } from "@exactly/common/generated/hooks";
import shortenHex from "@exactly/common/shortenHex";

import TransactionDetails, { AddressRow } from "./TransactionDetails";
import { client, ensName } from "../../../utils/ensOptions";
import useAccount from "../../../utils/useAccount";
import useMarkets from "../../../utils/useMarkets";
import exa from "../../../utils/wagmi/exa";
import AssetLogo from "../../shared/AssetLogo";
import Text from "../../shared/Text";
import ActivityIcon from "../ActivityIcon";

import type { ActivityItem } from "../../../utils/queryClient";
import type { Activity } from "../../../utils/server";

export default function ReceivedActivity({
  item,
  activity,
}: {
  activity?: Activity;
  item: Extract<ActivityItem, { type: "received" }>;
}) {
  const { id, amount, usdAmount, currency } = item;
  const chainId = item.chainId ?? chain.id;
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const { address: account } = useAccount();
  const { markets } = useMarkets(undefined, chainId);
  const found = markets?.find(({ assetSymbol }) => assetSymbol === currency);
  const market = found && { asset: found.asset, decimals: found.decimals, market: found.market };
  let previous: string | undefined;
  for (const entry of activity ?? []) {
    if (
      entry.type !== "received" ||
      (entry.chainId ?? chain.id) !== chainId ||
      entry.currency !== currency ||
      position(entry.id) >= position(id)
    ) {
      continue;
    }
    if (!previous || position(previous) < position(entry.id)) previous = entry.id;
  }
  const { data: sender, isLoading } = useQuery({
    queryKey: ["sender", chainId, id, amount, account, market, previous],
    queryFn:
      account && market && activity
        ? async () => {
            const publicClient = getPublicClient(exa, { chainId });
            if (!publicClient) throw new Error(`unsupported chain ${chainId}`);
            const from = previous ? position(previous) : 0n;
            const to = position(id);
            const raw = await publicClient.request({
              method: "eth_getLogs",
              params: [
                {
                  address: [market.asset, market.market],
                  topics: [
                    (["Transfer", "Deposit"] as const).map(
                      (eventName) => encodeEventTopics({ abi: marketAbi, eventName })[0],
                    ),
                    null,
                    pad(account),
                  ],
                  fromBlock: numberToHex(from >> 32n),
                  toBlock: numberToHex(to >> 32n),
                },
              ],
            });
            const logs = parseEventLogs({
              abi: marketAbi,
              strict: true,
              logs: raw.map((log) => formatLog(log)),
            }).filter((log) => order(log) < to);
            const deposit = logs.findLast(
              (log) => log.eventName === "Deposit" && isAddressEqual(log.address, market.market),
            );
            const [transfer, ...rest] = logs.filter(
              (log): log is Extract<(typeof logs)[number], { eventName: "Transfer" }> =>
                log.eventName === "Transfer" &&
                isAddressEqual(log.address, market.asset) &&
                order(log) > (deposit ? order(deposit) : from),
            );
            if (
              !transfer ||
              rest.length > 0 ||
              isAddressEqual(transfer.args.from, zeroAddress) ||
              Number(transfer.args.amount) / 10 ** market.decimals !== amount
            ) {
              return null;
            }
            const { logs: receipt } = await publicClient.getTransactionReceipt({ hash: transfer.transactionHash });
            const events = parseEventLogs({
              abi: marketAbi,
              eventName: ["Transfer", "Withdraw", "WithdrawAtMaturity", "Borrow", "BorrowAtMaturity"],
              logs: receipt,
            });
            if (
              events.some((log) =>
                log.eventName === "Transfer"
                  ? isAddressEqual(log.args.from, account)
                  : log.eventName === "Withdraw" && isAddressEqual(log.args.owner, account),
              )
            ) {
              return null;
            }
            if (!isAddressEqual(transfer.args.from, market.market)) return transfer.args.from;
            const [source, ...others] = events.flatMap((log) =>
              log.eventName === "Transfer" ||
              !isAddressEqual(log.address, market.market) ||
              !isAddressEqual(log.args.receiver, account)
                ? []
                : [
                    log.eventName === "Withdraw" || log.eventName === "WithdrawAtMaturity"
                      ? log.args.owner
                      : log.args.borrower,
                  ],
            );
            return source && others.length === 0 && !isAddressEqual(source, account) ? source : null;
          }
        : skipToken,
    staleTime: ({ state }) => (state.data === null ? 60_000 : Infinity),
    meta: { warnError: () => true },
  });
  const { data: name } = useQuery({
    queryKey: ["ens", "primary", sender, chainId],
    queryFn: sender
      ? async () => {
          const primary =
            (await client.getEnsName({ address: sender, coinType: toCoinType(chainId) })) ??
            (await client.getEnsName({ address: sender }));
          return primary && ensName(primary) === primary ? primary : null;
        }
      : skipToken,
    meta: { warnError: () => true },
    retry: false,
    staleTime: 60_000,
  });
  return (
    <>
      <YStack gap="s7" paddingBottom="s9">
        <XStack justifyContent="center" alignItems="center">
          <ActivityIcon item={item} variant="details" />
        </XStack>
        <YStack gap="s4_5" justifyContent="center" alignItems="center">
          <Text secondary body textAlign="center">
            {sender ? t("Received from") : t("Received")}
            {sender && (
              <Text emphasized primary body>
                &nbsp;
                {name ?? shortenHex(sender)}
              </Text>
            )}
          </Text>
          {usdAmount !== undefined && (
            <Text title primary color="uiSuccessSecondary">
              {`$${usdAmount.toLocaleString(language, { style: "decimal", minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
            </Text>
          )}
          <XStack gap="s3" alignItems="center">
            <Text emphasized subHeadline color="uiNeutralSecondary">
              {amount.toLocaleString(language, { maximumFractionDigits: 8, minimumFractionDigits: 0 })}
              &nbsp;
              {currency}
            </Text>
            <AssetLogo symbol={currency} width={16} height={16} />
          </XStack>
        </YStack>
      </YStack>
      <YStack flex={1} gap="s7">
        <TransactionDetails item={item}>
          {(isLoading || sender) && <AddressRow label={t("From")} address={sender} name={name} />}
        </TransactionDetails>
      </YStack>
    </>
  );
}

function position(id: string) {
  const [, block = "0", , index = "0"] = id.split(":");
  return order({ blockNumber: BigInt(block), logIndex: Number(index) });
}

function order({ blockNumber, logIndex }: { blockNumber: bigint; logIndex: number }) {
  return (blockNumber << 32n) + BigInt(logIndex);
}
