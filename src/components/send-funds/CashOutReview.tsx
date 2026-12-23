import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Redirect, useIsFocused, useLocalSearchParams, useRouter } from "expo-router";

import { toast } from "@tamagui/toast";
import { getTokens, ScrollView, XStack, YStack } from "tamagui";

import { useMutation, useQuery } from "@tanstack/react-query";
import { safeParse } from "valibot";
import { encodeFunctionData, formatUnits } from "viem";

import chain, { marketUSDCAddress } from "@exactly/common/generated/chain";
import ProposalType from "@exactly/common/ProposalType";
import { Address } from "@exactly/common/validation";

import Retry from "./Retry";
import ARS from "../../assets/images/ars.svg";
import BRL from "../../assets/images/brl.svg";
import COP from "../../assets/images/cop.svg";
import { ArrowDown } from "../../generated/icons/ArrowDown";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import { TriangleAlert } from "../../generated/icons/TriangleAlert";
import { X } from "../../generated/icons/X";
import { presentArticle } from "../../utils/intercom";
import {
  destinationLabel,
  fiatFor,
  format,
  formatFiat,
  isDestination,
  offrampCurrency,
  usdcFor,
  useCashOutDestination,
  useOfframpHolder,
  useOfframpQuote,
  useReach,
  useRetainedOrder,
  type OfframpAttempt,
  type OfframpCurrency,
} from "../../utils/offramp";
import parseAmount from "../../utils/parseAmount";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import { APIError, startOfframp } from "../../utils/server";
import useAccount from "../../utils/useAccount";
import useAsset from "../../utils/useAsset";
import useBack from "../../utils/useBack";
import useCover from "../../utils/useCover";
import useDraft from "../../utils/useDraft";
import useSend from "../../utils/useSend";
import useSimulateProposal from "../../utils/useSimulateProposal";
import useSingleMutation from "../../utils/useSingleMutation";
import exa from "../../utils/wagmi/exa";
import AssetLogo from "../shared/AssetLogo";
import IconButton from "../shared/IconButton";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

export default function CashOutReview() {
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const router = useRouter();
  const back = useBack();
  const { currency: currencyParameter, amount: amountParameter } = useLocalSearchParams();
  const currency = offrampCurrency(currencyParameter);
  const amountString = typeof amountParameter === "string" ? amountParameter : "0";
  const restored = useDraft(
    "send-funds/cash-out-review",
    (): ReviewDraft => ({
      currency: currency ?? "",
      destination: destinationString,
      amount: amountString,
      attempt: queryClient.getQueryData<OfframpAttempt>(attemptKey),
    }),
  );
  const destinationString = useCashOutDestination(restored?.destination);
  const {
    name: holderName,
    legalId: legalIdString,
    refused,
    failed: holderFailed,
    retry: retryHolder,
  } = useOfframpHolder(destinationString, currency);
  const nameString = holderName ?? "";
  const fiat = parseAmount(amountString);
  const ready = !!currency && isDestination(destinationString, currency) && fiat > 0n;

  const { rate, minimum, error: quoteError, retry: retryQuote } = useOfframpQuote(currency);
  const usdc = usdcFor(fiat, rate);

  const attemptKey = ["offramp", "attempt", currency, destinationString, String(fiat)];
  const { data: attempt } = useQuery<OfframpAttempt>({
    queryKey: attemptKey,
    initialData: () =>
      (restored?.destination === destinationString &&
      restored.currency === currency &&
      parseAmount(restored.amount) === fiat
        ? restored.attempt
        : undefined) ?? { id: crypto.randomUUID() },
  });
  const { id } = attempt;
  const stored = attempt.order && { ...attempt.order, amount: BigInt(attempt.order.amount) };
  const retained = useRetainedOrder(attempt.order);
  const reach = useReach();
  const [live, setLive] = useState(false);
  const [changed, setChanged] = useState(false);
  const order = live ? stored : undefined;
  const held = live || !retained ? undefined : { ...retained, amount: BigInt(retained.amount) };
  const sentRef = useRef(false);
  const start = useMutation({
    mutationFn: ({ id: attemptId, amount }: { amount: bigint; id: string }) =>
      startOfframp({
        id: attemptId,
        currency: currency ?? "ARS",
        amount: formatUnits(amount, 6),
        to: destinationString,
        ...(legalIdString && { recipient: { name: nameString, legalId: legalIdString } }),
      }),
    onMutate: () => {
      sentRef.current = false;
      setLive(false);
      setChanged(false);
      transfer.reset();
    },
    onSuccess: (offramp, { id: attemptId, amount }) => {
      const address = safeParse(Address, offramp.address);
      if (!address.success) throw new Error("bad offramp address");
      const ordered = parseAmount(offramp.amount, 6);
      queryClient.setQueryData<OfframpAttempt>(attemptKey, {
        id: attemptId,
        order: {
          address: address.output,
          amount: String(ordered),
          expireAt: new Date(offramp.expireAt).getTime(),
          price: offramp.price,
        },
      });
      setLive(ordered === amount);
      setChanged(ordered !== amount);
    },
    onError: (error) => {
      if (error instanceof APIError && error.text === "offramp expired") {
        queryClient.setQueryData<OfframpAttempt>(attemptKey, { id: crypto.randomUUID() });
      }
      if (!(error instanceof APIError) || error.code >= 500) reportError(error);
    },
  });

  const { address: userAddress } = useAccount({ config: exa });
  const {
    request: proposeSimulation,
    error: simulationError,
    delay,
  } = useSimulateProposal({
    account: userAddress,
    chainId: chain.id,
    amount: order?.amount,
    market: marketUSDCAddress,
    proposalType: ProposalType.Withdraw,
    receiver: order?.address,
    enabled: !!userAddress && !!order,
  });

  const { sendCalls, submitted, status, queryKey } = useSend(chain.id, { key: ["offramp", userAddress, id] });
  const transfer = useSingleMutation({
    mutationFn: async () => {
      if (!submitted && !proposeSimulation) throw new Error("propose not ready");
      if (!submitted && order && order.expireAt - Date.now() < (Number(delay ?? 0n) + 100) * 1000) {
        throw new Error("order expired");
      }
      await sendCalls(
        submitted || !proposeSimulation
          ? []
          : [{ to: proposeSimulation.address, data: encodeFunctionData(proposeSimulation) }],
      );
      return order?.amount;
    },
    onSuccess: () => {
      queryClient.setQueryData<OfframpAttempt>(attemptKey, { id: crypto.randomUUID() });
      queryClient.invalidateQueries({ queryKey: ["activity"] }).catch(reportError);
    },
    onError: (error) => {
      if (error.message === "order expired") return;
      reportError(error);
      if (queryClient.getQueryData(queryKey)) return;
      toast.error(t("Transfer failed"), { duration: 3000 });
    },
  });

  const expiredOrder = transfer.error?.message === "order expired";
  const lapsed = expiredOrder || ((transfer.isError || !!simulationError) && !submitted && !retained);
  const kept = lapsed ? undefined : (order ?? held);
  const dryAmount = kept?.amount ?? usdc;
  const { available, markets } = useAsset(marketUSDCAddress);
  const insufficient = !!markets && dryAmount > available;
  const {
    request: dryRun,
    error: dryRunError,
    refetch: refetchDryRun,
  } = useSimulateProposal({
    account: userAddress,
    chainId: chain.id,
    amount: dryAmount,
    market: marketUSDCAddress,
    proposalType: ProposalType.Withdraw,
    receiver: userAddress,
    enabled: !!userAddress && dryAmount > 0n && !insufficient,
  });

  useEffect(() => {
    if (!order || !proposeSimulation || delay === undefined || sentRef.current) return;
    sentRef.current = true;
    transfer.mutate();
  }, [order, proposeSimulation, delay, transfer]);

  useEffect(() => {
    if (simulationError && order && !submitted) reportError(simulationError);
  }, [simulationError, order, submitted]);

  const shownRate = kept ? parseAmount(kept.price, 18) : rate;
  const meetsMinimum = !!kept || minimum === undefined || usdc >= minimum;
  const blocked = !holderName || !shownRate || !meetsMinimum || insufficient || !userAddress || (!kept && !!quoteError);
  const retryRef = useRef(false);
  function confirm() {
    const expired = expiredOrder || (!!attempt.order && !retained);
    const attemptId = expired ? crypto.randomUUID() : id;
    if (attemptId !== id) queryClient.setQueryData<OfframpAttempt>(attemptKey, { id: attemptId });
    start.mutate({ id: attemptId, amount: (expired ? undefined : (order ?? held))?.amount ?? usdc });
  }
  useEffect(() => {
    if (!retryRef.current || !dryRun) return;
    retryRef.current = false;
    if (!blocked) confirm();
  });

  const failed = !!order && !submitted && (transfer.isError || !!simulationError);
  const sending =
    start.isPending || (!!order && !failed && !transfer.isError) || transfer.isPending || status.isFetching;
  const sent = transfer.isSuccess || status.data?.status === "success";
  const focused = useIsFocused();
  useCover(focused && (sending || sent || !!submitted));
  useEffect(() => {
    if (!focused || dryRunError || blocked) retryRef.current = false;
  }, [focused, dryRunError, blocked]);

  if (!ready || (refused && !order && !held && !submitted)) return <Redirect href="/send-funds" />;

  function changeAmount() {
    back(() => {
      router.replace({ pathname: "/send-funds/cash-out-amount", params: { currency, amount: amountString } });
    });
  }

  const code: string | undefined = start.error instanceof APIError ? start.error.text : undefined;
  const startError = start.isError
    ? code === "offramp open"
      ? t("You already have an open quote. Try again in a few minutes.")
      : code === "offramp pending"
        ? t("A previous withdrawal is still being processed.")
        : code === "offramp expired"
          ? t("The quote expired. Confirm again to get a new one.")
          : code === "balance pending"
            ? t("Funds from a previous withdrawal are being returned to your account.")
            : code === "not owner"
              ? t("You can only send to an account in your name.")
              : code === "invalid order size"
                ? t("This amount is outside the allowed limits.")
                : code === "offramp held"
                  ? t("This transfer needs a review. Please contact support.")
                  : t("Couldn't start the transfer. Please try again.")
    : failed
      ? expiredOrder
        ? t("The quote expired. Confirm again to get a new one.")
        : t("Transfer failed")
      : dryRunError
        ? t("Couldn't start the transfer. Please try again.")
        : changed
          ? t("The quote changed. Review the amount and confirm again.")
          : undefined;

  if (start.isPending || (order && !failed) || submitted || sent) {
    return (
      <SafeView fullScreen backgroundColor="backgroundMild">
        <View gap="s5" fullScreen padded>
          <XStack minHeight="s5" justifyContent="space-between" alignItems="center">
            {sent ? (
              <IconButton
                icon={X}
                aria-label={t("Close")}
                onClose={() => {
                  router.dismissTo("/(main)/(home)");
                }}
              />
            ) : (
              <View width="s5" />
            )}
            <Text emphasized subHeadline primary>
              {sent ? t("Sent") : sending ? t("Sending") : t("Send")}
            </Text>
            <View width="s5" />
          </XStack>
          <ScrollView flex={1}>
            <Hero
              currency={currency}
              amount={fiat}
              name={nameString}
              destination={destinationString}
              legalId={legalIdString}
            />
            {!sent && !sending && (
              <XStack gap="s3" alignItems="center" justifyContent="center" paddingTop="s6">
                <TriangleAlert size={getTokens().size.s4.val} color="uiWarningSecondary" />
                <Text secondary caption>
                  {t("Couldn't confirm this transfer yet.")}
                </Text>
              </XStack>
            )}
          </ScrollView>
          {sent || !sending ? (
            <YStack gap="s4" alignItems="center">
              <Button
                primary
                width="100%"
                onPress={() => {
                  if (sent) router.dismissTo("/activity");
                  else transfer.mutate();
                }}
              >
                <Button.Text>{sent ? t("View pending requests") : t("Check status")}</Button.Text>
                <Button.Icon>
                  <ArrowRight />
                </Button.Icon>
              </Button>
              <Text
                cursor="pointer"
                emphasized
                footnote
                color="uiBrandSecondary"
                onPress={() => {
                  router.dismissTo("/(main)/(home)");
                }}
              >
                {t("Close")}
              </Text>
            </YStack>
          ) : (
            <Button primary width="100%" loading cursor="progress" aria-busy>
              <Button.Text>{order ? t("Sending...") : t("Getting your quote...")}</Button.Text>
              <Button.Icon>
                <ArrowRight />
              </Button.Icon>
            </Button>
          )}
        </View>
      </SafeView>
    );
  }

  return (
    <SafeView fullScreen backgroundColor="backgroundMild">
      <View gap="s5" fullScreen padded>
        <XStack gap="s3_5" justifyContent="space-between" alignItems="center">
          <IconButton
            icon={ArrowLeft}
            aria-label={t("Back")}
            onBack={() => {
              back(() => {
                router.replace({ pathname: "/send-funds/destination", params: { currency } });
              });
            }}
          />
          <Text emphasized subHeadline primary>
            {t("Send")}
          </Text>
          <IconButton
            icon={CircleHelp}
            aria-label={t("Help")}
            onPress={() => {
              presentArticle("8950801").catch(reportError);
            }}
          />
        </XStack>

        <ScrollView flex={1}>
          <Hero
            currency={currency}
            amount={fiat}
            name={nameString}
            destination={destinationString}
            legalId={legalIdString}
          />
        </ScrollView>

        <YStack gap="s4">
          <YStack gap="s2">
            <XStack justifyContent="space-between" alignItems="center">
              <Text footnote secondary>
                {t("Exchange rate")}
              </Text>
              <Text subHeadline primary>
                {shownRate ? `${currency} ${formatFiat(shownRate, language, 18)} = USDC 1` : "—"}
              </Text>
            </XStack>
            <Text caption color="uiNeutralPlaceholder">
              {t("The final amount in {{currency}} depends on the market price when the transfer runs.", { currency })}
            </Text>
          </YStack>
          <XStack
            justifyContent="space-between"
            alignItems="center"
            paddingTop="s4"
            borderTopWidth={1}
            borderTopColor="borderNeutralSoft"
          >
            <Text footnote secondary>
              {t("You pay")}
            </Text>
            <XStack gap="s2" alignItems="center">
              <AssetLogo symbol="USDC" width={getTokens().iconSize.lg.val} height={getTokens().iconSize.lg.val} />
              <Text title2 primary>
                {shownRate ? `${format(kept?.amount ?? usdc, language)} USDC` : "—"}
              </Text>
            </XStack>
          </XStack>
        </YStack>

        {holderFailed && <Retry message={t("Couldn't load the account holder.")} onRetry={retryHolder} />}
        {!kept && !!quoteError && <Retry message={t("Couldn't load the exchange rate.")} onRetry={retryQuote} />}
        {!!shownRate && !meetsMinimum && (
          <Retry
            message={t("Minimum amount is {{minimum}}.", {
              minimum: `${currency} ${formatFiat(fiatFor(minimum, rate) ?? 0n, language)}`,
            })}
            action={t("Change amount")}
            onRetry={changeAmount}
          />
        )}
        {!!shownRate && meetsMinimum && insufficient && held && (
          <XStack gap="s3" alignItems="flex-start">
            <TriangleAlert size={getTokens().size.s4.val} color="uiErrorSecondary" />
            <Text secondary caption flex={1}>
              {t("You don't have enough USDC for this quote. You can change the amount after {{time}}.", {
                time: new Intl.DateTimeFormat(language, { hour: "2-digit", minute: "2-digit" }).format(
                  held.expireAt - reach,
                ),
              })}
            </Text>
          </XStack>
        )}
        {!!shownRate && meetsMinimum && insufficient && !held && (
          <Retry
            message={t("You don't have enough USDC for this amount.")}
            action={t("Change amount")}
            onRetry={changeAmount}
          />
        )}
        {startError && (
          <XStack gap="s3" alignItems="flex-start">
            <TriangleAlert size={getTokens().size.s4.val} color="uiErrorSecondary" />
            <Text secondary caption flex={1}>
              {startError}
            </Text>
          </XStack>
        )}

        <Button
          primary
          disabled={blocked || (!dryRun && !dryRunError)}
          onPress={() => {
            if (dryRun) {
              confirm();
              return;
            }
            retryRef.current = true;
            refetchDryRun().then(
              (results) => {
                if (errored(results)) retryRef.current = false;
              },
              (error: unknown) => {
                retryRef.current = false;
                reportError(error);
              },
            );
          }}
        >
          <Button.Text>{t("Send {{symbol}}", { symbol: currency })}</Button.Text>
          <Button.Icon>
            <ArrowRight />
          </Button.Icon>
        </Button>
      </View>
    </SafeView>
  );
}

function Hero({
  currency,
  amount,
  name,
  destination,
  legalId,
}: {
  amount: bigint;
  currency: OfframpCurrency;
  destination: string;
  legalId?: string;
  name: string;
}) {
  const {
    i18n: { language },
  } = useTranslation();
  const flagSize = getTokens().size.s7.val;
  const Flag = flags[currency];
  return (
    <YStack gap="s5" paddingTop="s4" alignItems="center">
      <YStack gap="s4" alignItems="center">
        <Flag width={flagSize} height={flagSize} viewBox="72 76 144 144" />
        <Text largeTitle primary textAlign="center">
          {`${currency} ${formatFiat(amount, language)}`}
        </Text>
      </YStack>
      <ArrowDown size={getTokens().iconSize.lg.val} color="uiNeutralSecondary" />
      <YStack gap="s4" alignItems="center">
        <Text title2 primary textAlign="center">
          {name}
        </Text>
        <YStack gap="s3_5" alignItems="center">
          <Text subHeadline secondary textAlign="center">
            {`${destinationLabel(destination, currency)} ${destination}`}
          </Text>
          {legalId && (
            <Text subHeadline secondary textAlign="center">
              {legalId}
            </Text>
          )}
        </YStack>
      </YStack>
    </YStack>
  );
}

function errored(result: unknown): boolean {
  return Array.isArray(result)
    ? result.some((item) => errored(item))
    : typeof result === "object" && result !== null && "isError" in result && result.isError === true;
}

const flags = { ARS, BRL, COP };

type ReviewDraft = { amount: string; attempt?: OfframpAttempt; currency: string; destination: string };
