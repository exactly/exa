import React, { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { AppState } from "react-native";

import { Redirect, useIsFocused, useLocalSearchParams, useRouter } from "expo-router";

import { toast } from "@tamagui/toast";
import { getTokens, ScrollView, XStack, YStack } from "tamagui";

import { startSpan } from "@sentry/react-native";
import { useQuery } from "@tanstack/react-query";
import { is, object, pipe, regex, safeParse, string } from "valibot";
import { BaseError, encodeFunctionData, formatUnits, HttpRequestError, TimeoutError } from "viem";

import { chains, marketAbi } from "@exactly/common/generated/chain";
import { BreBKey, CBUKey, PixKey } from "@exactly/common/validation";
import { WAD } from "@exactly/lib";

import OfframpReceipt, { receiptOf, shareable as receiptShareable, useShareReceipt } from "./OfframpReceipt";
import Retry from "./Retry";
import { ArrowDown } from "../../generated/icons/ArrowDown";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import { Share } from "../../generated/icons/Share";
import { TriangleAlert } from "../../generated/icons/TriangleAlert";
import { X } from "../../generated/icons/X";
import { isSponsored, isUsable } from "../../utils/accountClient";
import { present, presentArticle } from "../../utils/intercom";
import {
  fiatFor,
  format,
  formatFiat,
  isKey,
  keyLabel,
  offrampCurrency,
  reach,
  usdcFor,
  useOfframpOffered,
  useOfframpQuote,
  useOfframpRecipient,
  useOfframpTo,
  useRetainedOrder,
  type OfframpAttempt,
  type OfframpCurrency,
  type OfframpRecent,
  type OfframpUnsure,
} from "../../utils/offramp";
import parseAmount from "../../utils/parseAmount";
import queryClient, { persist } from "../../utils/queryClient";
import reportError, { classifyError } from "../../utils/reportError";
import { APIError, startOfframp, type CardDetails } from "../../utils/server";
import useAccount from "../../utils/useAccount";
import useAsset from "../../utils/useAsset";
import useBack from "../../utils/useBack";
import useCover from "../../utils/useCover";
import useDraft from "../../utils/useDraft";
import useRating, { postponeRating } from "../../utils/useRating";
import useSend from "../../utils/useSend";
import useSingleMutation from "../../utils/useSingleMutation";
import exa from "../../utils/wagmi/exa";
import Flag from "../qr/Flag";
import AssetLogo from "../shared/AssetLogo";
import IconButton from "../shared/IconButton";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

export default function OfframpReview() {
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const router = useRouter();
  const back = useBack();
  const { currency: currencyParameter, amount: amountParameter } = useLocalSearchParams();
  const { address: userAddress } = useAccount({ config: exa });
  const unsureKey = ["offramp", "unsure", userAddress];
  const { data: unsure } = useQuery<null | OfframpUnsure>({ queryKey: unsureKey });
  const [pinned, setPinned] = useState(unsure);
  if (unsure && unsure !== pinned) setPinned(unsure);
  const [paid, setPaid] = useState<bigint>();
  const [done, setDone] = useState<{ at: number; id: string; usdc?: bigint }>();
  const settledRef = useRef<string>(undefined);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const { data: card } = useQuery<CardDetails>({ queryKey: ["card", "details"] });
  const shown = unsure ?? (paid === undefined ? undefined : pinned);
  const currency = offrampCurrency(shown?.currency ?? currencyParameter);
  const amountString = shown?.amount ?? (typeof amountParameter === "string" ? amountParameter : "0");
  const restored = useDraft(
    "send-funds/offramp-review",
    (): ReviewDraft => ({
      currency: currency ?? "",
      to,
      amount: amountString,
      attempt: queryClient.getQueryData<OfframpAttempt>(attemptKey),
    }),
  );
  const chosen = useOfframpTo(restored?.to);
  const to = shown?.to ?? chosen;
  const {
    name: recipientName,
    legalId: legalIdString,
    refused,
    failed: recipientFailed,
    retry: retryRecipient,
  } = useOfframpRecipient(to, currency);
  const nameString = recipientName ?? "";
  const fiat = parseAmount(amountString);

  const { offered, failed: offerFailed, retry: retryOffer } = useOfframpOffered(currency);
  const { rate, minimum, chainId: quotedChain, error: quoteError, retry: retryQuote } = useOfframpQuote(currency);
  const usdc = usdcFor(fiat, rate);

  const attemptKey = ["offramp", "attempt", userAddress, currency, to, String(fiat)];
  const { data: attempt } = useQuery<OfframpAttempt>({
    queryKey: attemptKey,
    initialData: () =>
      shown?.attempt ??
      (restored?.to === to && restored.currency === currency && parseAmount(restored.amount) === fiat
        ? restored.attempt
        : undefined) ?? { id: crypto.randomUUID() },
  });
  const { id } = attempt;
  const retained = useRetainedOrder(attempt.order);
  const [live, setLive] = useState(false);
  const [dropped, setDropped] = useState(false);
  const order = useMemo(
    () => (live && attempt.order ? { ...attempt.order, amount: BigInt(attempt.order.amount) } : undefined),
    [live, attempt.order],
  );
  const held = live || !retained ? undefined : { ...retained, amount: BigInt(retained.amount) };
  const sentRef = useRef(false);
  async function request(attemptId: string, userOp: boolean) {
    const offramp = await startOfframp({
      id: attemptId,
      currency: currency ?? "ARS",
      amount: formatUnits(fiat / 10_000n, 2),
      to,
      ...(userOp && { userOp }),
      ...(legalIdString && { recipient: { name: nameString, legalId: legalIdString } }),
    });
    if (!is(OfframpAnswer, offramp)) throw new Error("offramp without assets");
    return offramp;
  }
  const start = useSingleMutation({
    mutationFn: async ({ id: attemptId }: Attempted) => {
      const offramp = await request(attemptId, true);
      if (parseAmount(offramp.amount) !== fiat) throw new Error("offramp amount changed");
      return offramp;
    },
    onMutate: () => {
      setLive(false);
      transfer.reset();
    },
    onSuccess: answered,
    onError: rejected,
  });
  function answered(offramp: Awaited<ReturnType<typeof startOfframp>>, { id: attemptId, check }: Attempted) {
    if (settledRef.current !== undefined || (check && !mountedRef.current)) return;
    const current = queryClient.getQueryData<OfframpAttempt>(attemptKey);
    if (current && current.id !== attemptId) return;
    const record = queryClient.getQueryData<null | OfframpUnsure>(unsureKey);
    if (record?.attempt.id === attemptId) {
      if (record.until === undefined || offramp.served === undefined || offramp.served <= record.until + 60_000) return;
      drop(record);
      if (!mountedRef.current) {
        toast.error(t("This transfer wasn't sent. No USDC left your account."), { duration: 3000 });
      }
      return;
    }
    const ordered = parseAmount(offramp.assets, 6);
    const [planned, ...rest] = offramp.operations ?? [];
    operations.set(
      attemptId,
      planned &&
        rest.length === 0 &&
        planned.chainId === offramp.chainId &&
        planned.assets === offramp.assets &&
        isSponsored(planned.userOp, offramp.chainId) &&
        isUsable(planned.userOp, null)
        ? planned.userOp
        : undefined,
    );
    queryClient.setQueryData<OfframpAttempt>(attemptKey, {
      id: attemptId,
      order: {
        amount: String(ordered),
        chainId: offramp.chainId,
        expireAt: new Date(offramp.expireAt).getTime() - (offramp.served ?? offramp.received) + offramp.received,
        nonceKey: offramp.nonceKey,
        price: offramp.price,
        receiver: offramp.receiver,
      },
    });
    setLive(false);
  }
  function drop(record: OfframpUnsure) {
    queryClient.setQueryData(["offramp", "to"], record.to);
    queryClient.setQueryData<null | OfframpUnsure>(unsureKey, null);
    queryClient.setQueryData<OfframpAttempt>(attemptKey, { id: crypto.randomUUID() });
    transfer.reset();
    setDropped(true);
  }
  function rejected(error: Error, { id: attemptId, check }: Attempted) {
    if (check && !mountedRef.current) return;
    if (
      check &&
      settledRef.current === undefined &&
      error instanceof APIError &&
      (error.text === "not active" || error.text === "not supported" || error.text === "invalid order size")
    ) {
      const current = queryClient.getQueryData<OfframpAttempt>(attemptKey);
      const record = queryClient.getQueryData<null | OfframpUnsure>(unsureKey);
      if (
        (!current || current.id === attemptId) &&
        record?.attempt.id === attemptId &&
        record.until !== undefined &&
        "served" in error &&
        typeof error.served === "number" &&
        error.served > record.until + 60_000
      ) {
        drop(record);
        return;
      }
    }
    if (
      settledRef.current === undefined &&
      error instanceof APIError &&
      (error.text === "offramp expired" || error.text === "offramp pending")
    ) {
      const current = queryClient.getQueryData<OfframpAttempt>(attemptKey);
      const stored = queryClient.getQueryData<null | OfframpUnsure>(unsureKey);
      const record = stored?.attempt.id === attemptId ? stored : undefined;
      if (error.text === "offramp pending") {
        setPaid(locked);
        settledRef.current = attemptId;
        const placed = record?.attempt.order ?? (current?.id === attemptId ? current.order : undefined);
        setDone({ at: record?.signed ?? Date.now(), id: attemptId, usdc: placed && BigInt(placed.amount) });
        queryClient.invalidateQueries({ queryKey: ["activity"] }).catch(reportError);
      }
      if (!current || current.id === attemptId) {
        if (!mountedRef.current) {
          if (error.text === "offramp pending") toast.success(t("Transfer sent"), { duration: 3000 });
          else toast.error(t("This transfer wasn't sent. No USDC left your account."), { duration: 3000 });
        }
        if (record) {
          queryClient.setQueryData(["offramp", "to"], record.to);
          queryClient.setQueryData<null | OfframpUnsure>(unsureKey, null);
        }
        queryClient.setQueryData<OfframpAttempt>(attemptKey, { id: crypto.randomUUID() });
        if (error.text === "offramp expired") {
          transfer.reset();
          setDropped(true);
        }
      }
    }
    if (!check && error instanceof APIError && error.text === "invalid order size") retryQuote();
    if (!check && (!(error instanceof APIError) || error.code >= 500)) {
      reportError(error);
      postponeRating();
    }
  }

  const chainId = attempt.order?.chainId ?? quotedChain;
  const contracts = chainId === undefined ? undefined : chains.get(chainId);
  const { sendCalls, submitted, status, queryKey } = useSend(chainId ?? 0, { key: ["offramp", userAddress, id] });
  const transfer = useSingleMutation({
    mutationFn: () =>
      startSpan(
        {
          name: "offramp send",
          op: "offramp.send",
          attributes: { "offramp.id": id, "offramp.nonce": order?.nonceKey ?? attempt.order?.nonceKey },
        },
        async (span): Promise<"unconfirmed" | undefined> => {
          if (!submitted && (!order || !userAddress || !contracts)) throw new Error("offramp not ready");
          if (!submitted && order && Date.now() >= order.expireAt - reach) throw new Error("order expired");
          const signs: number[] = [];
          let unsigned: null | OfframpUnsure | undefined;
          try {
            await sendCalls(
              submitted || !order || !userAddress || !contracts
                ? []
                : [
                    {
                      to: contracts.marketUSDC,
                      data: encodeFunctionData({
                        abi: marketAbi,
                        functionName: "withdraw",
                        args: [order.amount, order.receiver, userAddress],
                      }),
                    },
                  ],
              {
                parent: span,
                ...(order && {
                  capabilities: {
                    nonceKey: order.nonceKey,
                    deadline: order.expireAt - reach,
                    operation: operations.get(id),
                    signed: (at: number, end: number, validUntil?: number) => {
                      signs.push(at);
                      if (!currency) return;
                      const record = queryClient.getQueryData<null | OfframpUnsure>(unsureKey);
                      if (record && record.attempt.id !== id) throw new Error("offramp unconfirmed");
                      unsigned = record ?? null;
                      const until = Math.max(record?.until ?? 0, (validUntil ?? 0) * 1000);
                      queryClient.setQueryData<null | OfframpUnsure>(unsureKey, {
                        ...(record ?? { amount: amountString, currency, to }),
                        attempt: queryClient.getQueryData<OfframpAttempt>(attemptKey) ?? attempt,
                        signed: end * 1000,
                        ...(until > 0 && { until }),
                      });
                      return persist().catch((error: unknown) => {
                        queryClient.setQueryData<null | OfframpUnsure>(unsureKey, record ?? null);
                        throw error;
                      });
                    },
                  },
                }),
              },
            );
          } catch (error: unknown) {
            if (submitted || queryClient.getQueryData(queryKey) || !order || !userAddress) throw error;
            if (
              signs.length > 0 &&
              !classifyError(error).authKnown &&
              error instanceof BaseError &&
              error.walk((cause) => cause instanceof HttpRequestError || cause instanceof TimeoutError)
            ) {
              reportError(new Error("offramp unconfirmed", { cause: error }));
              return "unconfirmed";
            }
            if (
              error instanceof BaseError &&
              error.walk((cause) => cause instanceof Error && cause.message === "deadline exceeded")
            ) {
              if (unsigned !== undefined) {
                queryClient.setQueryData<null | OfframpUnsure>(unsureKey, unsigned);
                persist().catch(reportError);
              }
              throw new Error("order expired", { cause: error });
            }
            throw error;
          }
        },
      ),
    onSuccess: (result) => {
      operations.delete(id);
      if (result !== "unconfirmed") settle();
    },
    onError: (error) => {
      operations.delete(id);
      if (error.message === "order expired") {
        setLive(false);
        return;
      }
      if (reportError(error, { contexts: { offramp: { id, nonceKey: attempt.order?.nonceKey } } }).authKnown) {
        setLive(false);
        transfer.reset();
        return;
      }
      if (queryClient.getQueryData(queryKey)) return;
      if (queryClient.getQueryData<null | OfframpUnsure>(unsureKey)?.attempt.id === id) return;
      postponeRating();
      toast.error(t("Transfer failed"), { duration: 3000 });
    },
  });

  const { ref: receiptRef, share } = useShareReceipt();

  const expiredOrder = transfer.error?.message === "order expired";
  const kept = expiredOrder || (transfer.isError && !submitted && !retained) ? undefined : (order ?? held);
  const { available, markets } = useAsset(contracts?.marketUSDC, chainId);
  const insufficient = !!contracts && !!markets && (kept?.amount ?? usdc) > available;

  useEffect(() => {
    if (!order || sentRef.current) return;
    sentRef.current = true;
    transfer.mutate();
  }, [order, transfer]);

  const landed = status.data?.status === "success";
  useEffect(() => {
    if (landed) settle();
  }, [landed]); // eslint-disable-line @eslint-react/exhaustive-deps -- settle changes every render

  const shownRate = kept ? parseAmount(kept.price, 18) : rate;
  const amount = kept ? (kept.amount * parseAmount(kept.price, 18)) / WAD : (paid ?? fiat);
  const locked = attempt.order ? (BigInt(attempt.order.amount) * parseAmount(attempt.order.price, 18)) / WAD : amount;
  const meetsMinimum = !!kept || minimum === undefined || usdc >= minimum;
  function settle() {
    if (settledRef.current !== undefined || !mountedRef.current) return;
    const stored = queryClient.getQueryData<null | OfframpUnsure>(unsureKey);
    const record = stored ?? pinned;
    const signed = record && (record.attempt.id === id || !stored) ? record : undefined;
    const sentId = signed?.attempt.id ?? id;
    settledRef.current = sentId;
    setPaid(locked); // eslint-disable-line @eslint-react/set-state-in-effect -- bundle landed while away
    const placed = signed?.attempt.order;
    setDone({ at: signed?.signed ?? Date.now(), id: sentId, usdc: placed ? BigInt(placed.amount) : kept?.amount }); // eslint-disable-line @eslint-react/set-state-in-effect -- bundle landed while away
    queryClient.setQueryData<OfframpAttempt>(attemptKey, { id: crypto.randomUUID() });
    if (stored?.attempt.id === sentId) queryClient.setQueryData<null | OfframpUnsure>(unsureKey, null);
    queryClient.invalidateQueries({ queryKey: ["activity"] }).catch(reportError);
  }
  const startCode = start.error instanceof APIError ? start.error.text : undefined;
  const keyRefused = startCode === "invalid destination";
  const accountRefused =
    startCode === "not active" || startCode === "not supported" || startCode === "no persona account";
  const blocked =
    keyRefused ||
    accountRefused ||
    !recipientName ||
    !shownRate ||
    !meetsMinimum ||
    insufficient ||
    !userAddress ||
    !contracts ||
    (!kept && offered !== true) ||
    (!kept && !!quoteError);
  const unconfirmed = unsure?.attempt.id === id && !start.isPending && !transfer.isPending;
  const failed = !!order && !submitted && transfer.isError;
  const sending =
    !unconfirmed && ((!!order && !failed && !transfer.isError) || transfer.isPending || status.isFetching);
  const sent =
    (transfer.isSuccess && !unconfirmed) ||
    status.data?.status === "success" ||
    (start.error instanceof APIError && start.error.text === "offramp pending") ||
    done !== undefined;
  const focused = useIsFocused();
  useCover(focused && (sending || sent || !!submitted));
  useRating(sent ? "success" : failed ? "failure" : sending || submitted || unconfirmed ? "pending" : "form");
  const lockedRef = useRef<string>(undefined);
  const expireAt = attempt.order?.expireAt;
  const [lapsed, setLapsed] = useState<number>();
  useEffect(() => {
    if (expireAt === undefined) return;
    const timer = setTimeout(
      () => {
        setLapsed(expireAt);
      },
      Math.max(0, expireAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [expireAt]);
  const lockKey = `${id}:${expireAt ?? 0}:${lapsed === expireAt}`;
  const active = useSyncExternalStore(
    subscribe,
    () => AppState.currentState === "active",
    () => true,
  );
  const lockable =
    focused &&
    active &&
    !!recipientName &&
    !!userAddress &&
    offered === true &&
    meetsMinimum &&
    !insufficient &&
    !held &&
    !live &&
    !unsure &&
    !submitted &&
    !sent &&
    !start.isPending &&
    !start.isError &&
    lockedRef.current !== lockKey;
  useEffect(() => {
    if (!lockable) return;
    lockedRef.current = lockKey;
    start.mutate({ id });
  }, [lockable, lockKey, id, start]);
  useEffect(() => {
    if (!done || !currency || !recipientName || !userAddress) return;
    const schema = { ARS: CBUKey, BRL: PixKey, COP: BreBKey }[currency];
    const keyOf = (value: string) => {
      const parsed = safeParse(schema, value);
      return (parsed.success ? parsed.output : value).toLowerCase();
    };
    const key = keyOf(to);
    queryClient.setQueryData<OfframpRecent[]>(["contacts", "offramp", userAddress], (old = []) => [
      { currency, to, name: recipientName, date: done.at },
      ...old.filter((item) => item.currency === currency && keyOf(item.to) !== key).slice(0, 2),
      ...old.filter((item) => item.currency !== currency),
    ]);
  }, [done, currency, to, recipientName, userAddress]);

  const [checking, setChecking] = useState(false);
  const screenId = useId();
  // eslint-disable-next-line @tanstack/query/exhaustive-deps -- a check reads the stored attempt when it runs
  const recheck = useQuery({
    queryKey: ["offramp", "status", id, screenId],
    queryFn: async () => {
      const variables = { id, check: true };
      try {
        answered(await request(id, false), variables);
      } catch (error: unknown) {
        if (!(error instanceof Error)) throw error;
        rejected(error, variables);
        if (!(error instanceof APIError && (error.text === "offramp expired" || error.text === "offramp pending"))) {
          throw error;
        }
      }
      return null;
    },
    enabled: focused && unconfirmed,
    retry: false,
    gcTime: 0,
    meta: { events: ["activity"], reportOnce: true },
  });
  const checkCode = recheck.error instanceof APIError ? recheck.error.text : undefined;
  const checkRefused =
    checkCode === "not active" || checkCode === "not supported" || checkCode === "no persona account";

  if (
    !currency ||
    !isKey(to, currency) ||
    fiat <= 0n ||
    ((refused || offered === false) && !order && !held && !submitted && !unsure && !sent && !dropped && !start.isError)
  )
    return <Redirect href="/send-funds" />;

  function changeAmount() {
    router.dismissTo({ pathname: "/send-funds/offramp-amount", params: { currency, amount: amountString } });
  }

  const code = startCode;
  const startError = start.isError
    ? keyRefused || accountRefused
      ? undefined
      : code === "offramp expired"
        ? t("The quote expired. Confirm again to get a new one.")
        : code === "not owner"
          ? t("You can only send to an account in your name.")
          : code === "invalid order size"
            ? t("This amount is outside the allowed limits.")
            : t("Couldn't start the transfer. Please try again.")
    : failed
      ? expiredOrder
        ? t("The quote expired. Confirm again to get a new one.")
        : t("Transfer failed")
      : dropped
        ? t("This transfer wasn't sent. No USDC left your account.")
        : undefined;

  if ((order && !failed) || submitted || sent || unconfirmed) {
    const { locale, message, receipt } = receiptOf({
      amount: Number(formatUnits(amount, 6)),
      at: done?.at,
      currency,
      to,
      id: done?.id ?? id,
      legalId: legalIdString,
      name: nameString,
      payer: card?.displayName,
    });
    const shareable = receiptShareable && !!recipientName;
    return (
      <SafeView fullScreen backgroundColor="backgroundMild">
        {sent && shareable && <OfframpReceipt ref={receiptRef} language={locale} receipt={receipt} />}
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
              amount={amount}
              usdc={sent ? done?.usdc : undefined}
              name={nameString}
              to={to}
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
            {!sent && !sending && start.isError && startError && (
              <Text secondary caption textAlign="center" paddingTop="s3">
                {startError}
              </Text>
            )}
            {!sent &&
              !sending &&
              unconfirmed &&
              recheck.isError &&
              !recheck.isFetching &&
              !(start.isError && startError) &&
              (checkRefused ? (
                <YStack paddingTop="s4">
                  <Retry
                    message={t("Transfers aren't available for your account right now.")}
                    action={t("Contact support")}
                    onRetry={() => {
                      present().catch(reportError);
                    }}
                  />
                </YStack>
              ) : (
                <Text secondary caption textAlign="center" paddingTop="s3">
                  {t("Something went wrong. Please try again.")}
                </Text>
              ))}
            {!sending && recipientFailed && (
              <YStack paddingTop="s4">
                <Retry message={t("Couldn't load the account holder.")} onRetry={retryRecipient} />
              </YStack>
            )}
          </ScrollView>
          {sent || !sending ? (
            <YStack gap="s4" alignItems="center">
              <Button
                primary
                width="100%"
                loading={checking && !sent}
                onPress={() => {
                  if (sent && shareable) {
                    share.mutate({ message, receipt });
                  } else if (sent) router.dismissTo("/(main)/(home)");
                  else if (unconfirmed) {
                    setChecking(true);
                    recheck
                      .refetch()
                      .then(() => {
                        setChecking(false);
                      })
                      .catch(reportError);
                  } else transfer.mutate();
                }}
              >
                <Button.Text>{sent ? (shareable ? t("Share receipt") : t("Close")) : t("Check status")}</Button.Text>
                <Button.Icon>{sent && shareable ? <Share /> : <ArrowRight />}</Button.Icon>
              </Button>
              {(!sent || shareable) && (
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
              )}
            </YStack>
          ) : (
            <Button primary width="100%" loading cursor="progress" aria-busy>
              <Button.Text>{t("Sending...")}</Button.Text>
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
                router.replace({ pathname: "/send-funds/offramp-recipient", params: { currency } });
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
          <Hero currency={currency} amount={amount} name={nameString} to={to} legalId={legalIdString} />
        </ScrollView>

        <YStack gap="s4">
          <XStack justifyContent="space-between" alignItems="center">
            <Text footnote secondary>
              {t("Exchange rate")}
            </Text>
            <Text subHeadline primary>
              {shownRate ? `${currency} ${formatFiat(shownRate, language, 18)} ≈ USDC 1` : "—"}
            </Text>
          </XStack>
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
                {shownRate ? `${kept ? "" : "≈ "}${format(kept?.amount ?? usdc, language)} USDC` : "—"}
              </Text>
            </XStack>
          </XStack>
        </YStack>

        {recipientFailed && <Retry message={t("Couldn't load the account holder.")} onRetry={retryRecipient} />}
        {!kept && !!quoteError && <Retry message={t("Couldn't load the exchange rate.")} onRetry={retryQuote} />}
        {!kept && offerFailed && (
          <Retry message={t("Couldn't check if this transfer is available.")} onRetry={retryOffer} />
        )}
        {!!shownRate && !meetsMinimum && (
          <Retry
            message={t("Minimum amount is {{minimum}}.", {
              minimum: `${currency} ${formatFiat(fiatFor(minimum, rate) ?? 0n, language)}`,
            })}
            action={t("Change amount")}
            onRetry={changeAmount}
          />
        )}
        {!!shownRate && meetsMinimum && insufficient && (
          <Retry
            message={t("You don't have enough USDC for this amount.")}
            action={t("Change amount")}
            onRetry={changeAmount}
          />
        )}
        {keyRefused && (
          <Retry
            message={t("This account can't receive transfers. Choose another one.")}
            action={t("Change account")}
            onRetry={() => {
              router.replace({ pathname: "/send-funds/offramp-recipient", params: { currency } });
            }}
          />
        )}
        {(accountRefused || (dropped && offered === false)) && (
          <Retry
            message={t("Transfers aren't available for your account right now.")}
            action={t("Contact support")}
            onRetry={() => {
              present().catch(reportError);
            }}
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
          disabled={blocked || start.isPending}
          loading={start.isPending}
          onPress={() => {
            if (!kept) {
              start.mutate({ id });
              return;
            }
            if (order) {
              transfer.mutate();
              return;
            }
            sentRef.current = false;
            setDropped(false);
            setPaid(undefined);
            setPinned(null);
            setDone(undefined);
            settledRef.current = undefined;
            setLive(true);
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
  usdc,
  name,
  to,
  legalId,
}: {
  amount: bigint;
  currency: OfframpCurrency;
  legalId?: string;
  name: string;
  to: string;
  usdc?: bigint;
}) {
  const {
    i18n: { language },
  } = useTranslation();
  return (
    <YStack gap="s5" paddingTop="s4" alignItems="center">
      <YStack gap="s4" alignItems="center">
        <Flag currency={currency} size={getTokens().size.s7.val} />
        <Text largeTitle primary textAlign="center">
          {`${currency} ${formatFiat(amount, language)}`}
        </Text>
        {usdc !== undefined && (
          <Text subHeadline secondary textAlign="center">
            {`${format(usdc, language)} USDC`}
          </Text>
        )}
      </YStack>
      <ArrowDown size={getTokens().iconSize.lg.val} color="uiNeutralSecondary" />
      <YStack gap="s4" alignItems="center">
        <Text title2 primary textAlign="center">
          {name}
        </Text>
        <YStack gap="s3_5" alignItems="center">
          <Text subHeadline secondary textAlign="center">
            {`${keyLabel(to, currency)} ${to}`}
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

function subscribe(listener: () => void) {
  const subscription = AppState.addEventListener("change", listener);
  return () => subscription.remove();
}

const OfframpAnswer = object({ assets: pipe(string(), regex(/^\d+(?:\.\d{1,6})?$/), regex(/[1-9]/)) });

const operations = new Map<string, OfframpOperation | undefined>();

type OfframpOperation = NonNullable<Awaited<ReturnType<typeof startOfframp>>["operations"]>[number]["userOp"];

type Attempted = { check?: boolean; id: string };

type ReviewDraft = { amount: string; attempt?: OfframpAttempt; currency: string; to: string };
