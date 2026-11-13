import React from "react";
import { useTranslation } from "react-i18next";

import { Separator, XStack, YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import shortenHex from "@exactly/common/shortenHex";

import TransactionDetails from "./TransactionDetails";
import { Share } from "../../../generated/icons/Share";
import { keyLabel, offrampAmount, offrampCurrencies, offrampState } from "../../../utils/offramp";
import OfframpReceipt, { legalIdLabel, receiptOf, shareable, useShareReceipt } from "../../send-funds/OfframpReceipt";
import AssetLogo from "../../shared/AssetLogo";
import Button from "../../shared/StyledButton";
import Text from "../../shared/Text";
import ActivityIcon from "../ActivityIcon";

import type { ActivityItem } from "../../../utils/queryClient";
import type { CardDetails } from "../../../utils/server";

export default function SentActivity({ item }: { item: Extract<ActivityItem, { type: "sent" }> }) {
  const { amount, usdAmount, currency, offramp } = item;
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const { data: card } = useQuery<CardDetails>({ queryKey: ["card", "details"], enabled: !!offramp });
  const { ref, share } = useShareReceipt();
  const state = offramp && offrampState(offramp);
  const fiatAmount = offramp && offrampAmount(offramp, amount);
  const fiat = offrampCurrencies.find((code) => code === offramp?.currency);
  const to = offramp?.to ?? offramp?.destination;
  const money = (value: number) =>
    `${offramp?.currency} ${value.toLocaleString(language, {
      minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
      maximumFractionDigits: 2,
    })}`;
  const total = fiatAmount
    ? money(fiatAmount)
    : usdAmount === undefined
      ? undefined
      : `$${usdAmount.toLocaleString(language, { style: "decimal", minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const shared =
    shareable &&
    offramp &&
    state === "completed" &&
    fiat &&
    offramp.amount !== undefined &&
    offramp.id &&
    offramp.recipient &&
    to
      ? receiptOf({
          amount: offramp.amount,
          at: Date.parse(item.timestamp),
          currency: fiat,
          to,
          id: offramp.id,
          legalId: offramp.recipient.legalId,
          name: offramp.recipient.name,
          payer: card?.displayName,
        })
      : undefined;
  return (
    <>
      {shared && <OfframpReceipt ref={ref} language={shared.locale} receipt={shared.receipt} />}
      <YStack gap="s7" paddingBottom="s9">
        <XStack justifyContent="center" alignItems="center">
          <ActivityIcon
            item={item}
            offramp={offramp && state && { currency: offramp.currency, state }}
            variant="details"
          />
        </XStack>
        <YStack gap="s4_5" justifyContent="center" alignItems="center">
          <Text
            body
            textAlign="center"
            color={
              state === "failed"
                ? "uiErrorSecondary"
                : state === "processing"
                  ? "interactiveOnBaseWarningSoft"
                  : "uiNeutralSecondary"
            }
          >
            {state === "failed" ? t("Transfer failed") : state === "processing" ? t("Processing...") : t("Sent to")}
            {state !== "failed" && state !== "processing" && (
              <Text emphasized primary body>
                &nbsp;
                {offramp?.recipient?.name ?? to ?? shortenHex(item.receiver)}
              </Text>
            )}
          </Text>
          {total !== undefined && (
            <Text title primary strikeThrough={state === "failed"} color="uiErrorSecondary">
              {total}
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
        {offramp &&
          [fiatAmount, offramp.quote, offramp.recipient, to, offramp.id, offramp.transfer].some(
            (value) => value !== undefined,
          ) && (
            <YStack gap="s4">
              <YStack gap="s4">
                <Text emphasized headline>
                  {t("Transfer details")}
                </Text>
                <Separator height={1} borderColor="borderNeutralSoft" />
              </YStack>
              <YStack gap="s3_5">
                {fiatAmount !== undefined && <Row label={t("Amount")} value={money(fiatAmount)} />}
                {offramp.quote !== undefined && (
                  <Row
                    label={t("Exchange rate")}
                    value={`1 USDC = ${offramp.quote.toLocaleString(language, { maximumFractionDigits: 2 })} ${offramp.currency}`}
                  />
                )}
                {offramp.recipient && <Row label={t("Recipient")} value={offramp.recipient.name} />}
                {offramp.recipient && fiat && <Row label={legalIdLabel(fiat)} value={offramp.recipient.legalId} />}
                {to && <Row label={fiat ? keyLabel(to, fiat) : t("Destination")} value={to} />}
                {offramp.id && <Row label={t("Operation number")} value={offramp.id} />}
                {offramp.transfer && <Row label={t("Bank transfer ID")} value={offramp.transfer} />}
              </YStack>
            </YStack>
          )}
        <TransactionDetails item={item} />
        {shared && (
          <Button
            outlined
            disabled={share.isPending}
            onPress={() => {
              share.mutate(shared);
            }}
          >
            <Button.Text>{t("Share receipt")}</Button.Text>
            <Button.Icon>
              <Share />
            </Button.Icon>
          </Button>
        )}
      </YStack>
    </>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <XStack justifyContent="space-between" gap="s4">
      <Text emphasized footnote color="uiNeutralSecondary">
        {label}
      </Text>
      <Text callout color="uiNeutralPrimary" flexShrink={1} minWidth={0} textAlign="right">
        {value}
      </Text>
    </XStack>
  );
}
