import React from "react";
import { useTranslation } from "react-i18next";

import { Square, XStack, YStack } from "tamagui";

import { skipToken, useQuery } from "@tanstack/react-query";
import {
  encodeEventTopics,
  formatLog,
  isAddressEqual,
  numberToHex,
  pad,
  parseEventLogs,
  zeroAddress,
  type Address,
} from "viem";

import { marketAbi } from "@exactly/common/generated/hooks";
import shortenHex from "@exactly/common/shortenHex";

import TransactionDetails, { AddressRow } from "./TransactionDetails";
import { ArrowDownToLine } from "../../../generated/icons/ArrowDownToLine";
import publicClient from "../../../utils/publicClient";
import useAccount from "../../../utils/useAccount";
import useMarkets from "../../../utils/useMarkets";
import AssetLogo from "../../shared/AssetLogo";
import Text from "../../shared/Text";

import type { ActivityItem } from "../../../utils/queryClient";
import type { Activity } from "../../../utils/server";

export default function ReceivedActivity({ item }: { item: Extract<ActivityItem, { type: "received" }> }) {
  const { id, amount, usdAmount, currency } = item;
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const { address: account } = useAccount();
  const { markets } = useMarkets();
  const { data: activity } = useQuery<Activity>({ queryKey: ["activity"] });
  const found = markets?.find(({ symbol }) => symbol.slice(3) === currency);
  const market = found && { asset: found.asset, decimals: found.decimals, market: found.market };
  let previous: string | undefined;
  for (const entry of activity ?? []) {
    if (entry.type !== "received" || entry.currency !== currency || !before(entry.id, id)) continue;
    if (!previous || before(previous, entry.id)) previous = entry.id;
  }
  const { data: sender, isLoading } = useQuery({
    queryKey: ["sender", id, amount, account, market, previous],
    queryFn: account && market && activity ? () => findSender({ account, amount, id, market, previous }) : skipToken,
    staleTime: ({ state }) => (state.data === null ? 60_000 : Infinity),
    meta: { warnError: () => true },
  });
  return (
    <>
      <YStack gap="s7" paddingBottom="s9">
        <XStack justifyContent="center" alignItems="center">
          <Square borderRadius="r4" backgroundColor="backgroundStrong" size="s10">
            <ArrowDownToLine size={48} color="interactiveOnBaseSuccessSoft" strokeWidth={2} />
          </Square>
        </XStack>
        <YStack gap="s4_5" justifyContent="center" alignItems="center">
          <Text secondary body>
            {sender ? t("Received from") : t("Received")}
            {sender && (
              <Text emphasized primary body>
                &nbsp;
                {shortenHex(sender)}
              </Text>
            )}
          </Text>
          <Text title primary color="uiSuccessSecondary">
            {`$${usdAmount.toLocaleString(language, { style: "decimal", minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
          </Text>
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
          {(isLoading || sender) && <AddressRow label={t("From")} address={sender ?? undefined} />}
        </TransactionDetails>
      </YStack>
    </>
  );
}

function position(id: string) {
  const [, block = "0", , index = "0"] = id.split(":");
  return { block: BigInt(block), index: Number(index) };
}

function before(a: string, b: string) {
  const x = position(a);
  const y = position(b);
  return x.block < y.block || (x.block === y.block && x.index < y.index);
}

const topics = (["Transfer", "Withdraw", "BorrowAtMaturity"] as const).map(
  (eventName) => encodeEventTopics({ abi: marketAbi, eventName })[0],
);

// a received item is the auto-deposit, not the transfer that brought the funds. the sender is shown only
// when exactly one token transfer reached the account since the previous deposit of the same token, and
// its amount equals the deposit. otherwise it is null, and also when the funds were minted, or come from
// the user's own swap, withdraw or loan (the same transaction moves the user's funds, e.g. a lifi swap).
async function findSender({
  account,
  amount,
  id,
  market: { asset, decimals, market },
  previous,
}: {
  account: Address;
  amount: number;
  id: string;
  market: { asset: Address; decimals: number; market: Address };
  previous?: string;
}) {
  const from = previous ? position(previous) : undefined;
  const to = position(id);
  const raw = await publicClient.request({
    method: "eth_getLogs",
    params: [
      {
        address: [asset, market],
        topics: [topics, null, pad(account)],
        fromBlock: numberToHex(from?.block ?? 0n),
        toBlock: numberToHex(to.block),
      },
    ],
  });
  const logs = parseEventLogs({ abi: marketAbi, strict: true, logs: raw.map((log) => formatLog(log)) });
  const transfers = logs.filter(
    (log): log is Extract<(typeof logs)[number], { eventName: "Transfer" }> =>
      log.eventName === "Transfer" &&
      isAddressEqual(log.address, asset) &&
      (!from || log.blockNumber > from.block || log.logIndex > from.index) &&
      (log.blockNumber < to.block || log.logIndex < to.index),
  );
  const [transfer] = transfers;
  if (transfers.length !== 1 || !transfer) return null;
  if (Number(transfer.args.amount) / 10 ** decimals !== amount) return null;
  if (isAddressEqual(transfer.args.from, zeroAddress)) return null;
  const { logs: receipt } = await publicClient.getTransactionReceipt({ hash: transfer.transactionHash });
  const own = parseEventLogs({ abi: marketAbi, eventName: ["Transfer", "Withdraw"], logs: receipt }).some((log) =>
    isAddressEqual(log.eventName === "Transfer" ? log.args.from : log.args.owner, account),
  );
  if (own) return null;
  if (!isAddressEqual(transfer.args.from, market)) return transfer.args.from;
  const source = logs.find(
    (log) =>
      log.eventName !== "Transfer" &&
      log.transactionHash === transfer.transactionHash &&
      isAddressEqual(log.address, market),
  );
  const owner =
    source?.eventName === "Withdraw"
      ? source.args.owner
      : source?.eventName === "BorrowAtMaturity"
        ? source.args.borrower
        : undefined;
  return owner && !isAddressEqual(owner, account) ? owner : null;
}
