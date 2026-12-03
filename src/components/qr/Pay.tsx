import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { KeyboardAvoidingView, Platform } from "react-native";

import { notificationAsync, NotificationFeedbackType } from "expo-haptics";
import { Redirect, useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";

import { getTokens, XStack, YStack } from "tamagui";

import { getEntryPoint } from "@aa-sdk/core";
import { useQuery } from "@tanstack/react-query";
import { waitForCallsStatus } from "@wagmi/core/actions";
import {
  BaseError,
  encodeFunctionData,
  formatUnits,
  hexToBigInt,
  HttpRequestError,
  isHex,
  sliceHex,
  TimeoutError,
  type Address,
  type Hex,
} from "viem";
import { useSendCalls } from "wagmi";

import emv from "@exactly/common/emv";
import chain, { marketAbi, marketUSDCAddress } from "@exactly/common/generated/chain";
import { WAD } from "@exactly/lib";

import RateSheet, { Flag, format, quotesOptions } from "./RateSheet";
import Status from "./Status";
import { ArrowDownToLine } from "../../generated/icons/ArrowDownToLine";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import { Clock } from "../../generated/icons/Clock";
import { RefreshCw } from "../../generated/icons/RefreshCw";
import { TriangleAlert } from "../../generated/icons/TriangleAlert";
import { X } from "../../generated/icons/X";
import { prepareCalls, sponsorshipExpiry } from "../../utils/accountClient";
import { getSymbol } from "../../utils/currencies";
import errorToast from "../../utils/errorToast";
import { returnAfterFunding } from "../../utils/fundingExit";
import { present } from "../../utils/intercom";
import parseAmount from "../../utils/parseAmount";
import publicClient from "../../utils/publicClient";
import queryClient, { persist } from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import { APIError, getPayment, lockPayment } from "../../utils/server";
import useAccount from "../../utils/useAccount";
import useAsset from "../../utils/useAsset";
import useBeginKYC from "../../utils/useBeginKYC";
import useSingleMutation from "../../utils/useSingleMutation";
import exa from "../../utils/wagmi/exa";
import AmountInput from "../shared/AmountInput";
import AssetLogo from "../shared/AssetLogo";
import IconButton from "../shared/IconButton";
import SafeView from "../shared/SafeView";
import Skeleton from "../shared/Skeleton";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

export default function Pay() {
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const router = useRouter();
  const { qr } = useLocalSearchParams();
  const code = typeof qr === "string" ? qr : "";
  const scanned = useMemo(() => emv(code), [code]);
  const [amount, setAmount] = useState("");
  const [submitted, setSubmitted] = useState<string>();
  const [rates, setRates] = useState(false);
  const [now, setNow] = useState(Date.now);
  const [sentAt, setSentAt] = useState<number>();
  const [fresh, setFresh] = useState(false);
  const [resumed, setResumed] = useState<Pending>();
  const [sending, setSending] = useState(false);

  const { address: account } = useAccount({ config: exa });
  const { available, markets, queryKey: marketsQueryKey } = useAsset(marketUSDCAddress);
  const { data: quotes } = useQuery(quotesOptions);
  const beginKYC = useBeginKYC();
  const { data: payable } = useQuery<null | string[]>({ queryKey: ["user", "pay"] });
  const unsupported = !!scanned?.currency && !!payable && !payable.includes(scanned.currency);
  const [focused, setFocused] = useState(false);
  const focusedRef = useRef(false);
  const depositingRef = useRef(false);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      focusedRef.current = true;
      returnAfterFunding();
      if (depositingRef.current) {
        depositingRef.current = false;
        queryClient.invalidateQueries({ queryKey: marketsQueryKey }).catch(reportError);
      }
      return () => {
        setFocused(false);
        focusedRef.current = false;
      };
    }, [marketsQueryKey]),
  );
  useEffect(() => () => returnAfterFunding(), []);
  const { mutateAsync: mutateSendCalls } = useSendCalls();
  const payment = useSingleMutation({
    mutationFn: async (target: Lock): Promise<{ hash: Hex; validUntil: number }> => {
      if (!target.code || !account) throw new Error("payment not ready");
      const { nonceKey, receiver } = target;
      const sender = account;
      const cost = owed(target);
      setSentAt(undefined);
      const preparedKey = prepareKeyOf(target);
      const state = queryClient.getQueryState<Prepared>(preparedKey);
      const prepared =
        state?.data ??
        (state?.fetchStatus === "fetching"
          ? await queryClient
              .fetchQuery({ queryKey: preparedKey, queryFn: prepare, staleTime: Infinity })
              .catch(() => undefined)
          : undefined);
      const paid =
        prepared?.paid ??
        (await sent(sender, nonceKey).catch((error: unknown) => {
          throw new UnsentError("nonce lookup failed", { cause: error });
        }));
      if (paid) throw new UnconfirmedError("payment already sent");
      const deadline = Date.parse(target.expireAt) - 30_000;
      const key = `${sender}:${code}`;
      const entry = {
        nonceKey,
        validUntil: Date.now() + 6 * 60_000,
        submittedAt: Date.now(),
        amount: display.amount,
        usdc: formatUSDC(cost),
        rate: display.rate,
        currency: display.currency,
        recipient: [scanned?.merchant, target.recipient].find((name) => !!name?.trim()) ?? "",
      };
      remember(key, entry);
      const { id, capabilities } = await mutateSendCalls({
        chainId: chain.id,
        calls: [withdraw(cost, receiver, sender)],
        capabilities: { nonceKey, deadline, ...(prepared && { operation: prepared.operation }) },
      }).catch(async (error: unknown) => {
        const lost =
          error instanceof BaseError &&
          !!error.walk((cause) => cause instanceof HttpRequestError || cause instanceof TimeoutError);
        if (lost || (await sent(sender, nonceKey).catch(() => true)))
          throw new UnconfirmedError("payment unconfirmed", { cause: error });
        forget(key);
        if (Date.now() >= deadline) throw new ExpiredError("payment price expired", { cause: error });
        throw new UnsentError("payment not sent", { cause: error });
      });
      setSentAt(Date.now());
      if (!isHex(id)) throw new Error("bad calls id");
      const hash = sliceHex(id, 0, 32);
      const validUntil =
        typeof capabilities?.validUntil === "number" ? capabilities.validUntil * 1000 : entry.validUntil;
      remember(key, { ...entry, hash, validUntil });
      const { status } = await waitForCallsStatus(exa, { id }).catch((error: unknown) => {
        reportError(error);
        return { status: "pending" };
      });
      if (status === "failure") {
        forget(key);
        throw new Error("payment failed");
      }
      return { hash, validUntil };
    },
    onSuccess() {
      queryClient.invalidateQueries({ queryKey: ["activity"] }).catch(reportError);
      queryClient.invalidateQueries({ queryKey: marketsQueryKey }).catch(reportError);
    },
    onError(error) {
      queryClient.removeQueries({ queryKey: ["ramp", "pay", "prepare"] });
      const unsent = error instanceof UnsentError;
      if (error instanceof ExpiredError || reportError(unsent ? error.cause : error).authKnown) payment.reset();
      else if (unsent) {
        payment.reset();
        errorToast(error.cause, t("Something went wrong. Please try again."));
      }
    },
  });

  const { data: pays } = useQuery<Record<string, Pending> | undefined>({ queryKey: ["pays"] });
  const payKey = `${account}:${code}`;
  const saved = !resumed && account ? pays?.[payKey] : undefined;
  const own =
    payment.error instanceof UnconfirmedError && payment.variables?.code ? payment.variables.nonceKey : undefined;
  const stored = saved && ((!fresh && payment.isIdle) || (!!own && saved.nonceKey === own)) ? saved : undefined;
  const live = stored && stored.submittedAt + 3_600_000 > now ? stored : undefined;

  const {
    data: lock,
    error: lockError,
    isFetching: locking,
    refetch: refresh,
  } = useQuery({
    queryKey: ["ramp", "pay", "lock", code, submitted],
    queryFn: () => lockPayment(code, submitted),
    enabled: !!scanned?.currency && !unsupported && !live && !resumed,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchInterval: ({ state: { data, status } }) =>
      status === "success" && data?.code && focused && payment.isIdle
        ? Math.max(1, Date.parse(data.expireAt) - 30_000 - Date.now())
        : false,
  });

  const locked = lock?.code && !locking ? lock : undefined;
  const open = submitted !== undefined || (!!lock && !lock.code);
  const fixed = !!locked && submitted === undefined;
  const valid = !!locked && (fixed || submitted === amount);
  const recipient = [scanned?.merchant, lock?.recipient].find((name) => !!name?.trim()) ?? "";
  const currency = lock?.asset ?? scanned?.currency;
  const symbol = currency ? getSymbol(currency) : "$";
  const lockRate =
    valid && parseAmount(locked.amount, 8) > 0n
      ? formatUnits((parseAmount(locked.assetAmount, 18) * 10n ** 8n) / parseAmount(locked.amount, 8), 18)
      : undefined;
  const rate = valid ? lockRate : currency === "ARS" || currency === "BRL" ? quotes?.[currency] : undefined;
  const price = rate && Number(rate) > 0 ? rate : undefined;
  const assets = valid ? owed(locked) : undefined;
  const estimate = price && amount ? (parseAmount(amount) * WAD) / parseAmount(price, 18) : undefined;
  const usdc = assets ?? estimate;
  const local = open ? amount : lock?.code ? lock.assetAmount : scanned?.amount;
  const expireAt = valid ? Date.parse(locked.expireAt) : undefined;
  const remaining = expireAt === undefined ? undefined : Math.max(0, expireAt - 30_000 - now);
  const expired = remaining === 0;
  const insufficient = !!markets && assets !== undefined && assets > available;
  const display = {
    amount: local
      ? `${symbol}${Number(local).toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
      : undefined,
    usdc: usdc === undefined ? undefined : formatUSDC(usdc),
    rate: price,
    currency,
  };

  function formatUSDC(value: bigint) {
    return `${Number(formatUnits(value, 6)).toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDC`;
  }

  function prepareKeyOf(target?: Extract<Lock, { code: string }>) {
    return ["ramp", "pay", "prepare", account, target?.code, target?.amount, target?.expireAt] as const;
  }
  const prepareKey = prepareKeyOf(locked);
  async function prepare(): Promise<Prepared> {
    if (!valid || !assets || !account) throw new Error("payment not ready");
    const [paid, operation] = await Promise.all([
      sent(account, locked.nonceKey),
      prepareCalls(exa, chain.id, [withdraw(assets, locked.receiver, account)], locked.nonceKey),
    ]);
    return { paid, operation };
  }
  useQuery({
    queryKey: prepareKey,
    queryFn: prepare,
    enabled: valid && !expired && !insufficient && !!account && focused && payment.isIdle,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchInterval: ({ state: { data, status } }) => {
      const expiry = status === "success" && data ? sponsorshipExpiry(data.operation) : undefined;
      return expiry === undefined ? false : Math.max(1000, expiry * 1000 - 60_000 - Date.now());
    },
  });

  useEffect(() => {
    if (sentAt === undefined) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, sentAt + 5000 - Date.now()));
    return () => clearTimeout(timer);
  }, [sentAt]);

  const ticking = expireAt !== undefined || !!resumed;
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);

  const pending = resumed ?? live;
  const tracked = payment.data ? { ...payment.data, submittedAt: payment.submittedAt } : pending;
  const uncertain = payment.data || pending?.hash ? undefined : pending;
  const {
    data: landing,
    dataUpdatedAt: checkedAt,
    isError: orphaned,
  } = useQuery({
    queryKey: ["ramp", "pay", "landing", account, uncertain?.nonceKey, uncertain?.submittedAt],
    queryFn: () => (account && uncertain?.nonceKey ? landed(account, uncertain.nonceKey, uncertain.submittedAt) : null),
    enabled: !!uncertain?.nonceKey,
    refetchInterval: ({ state }) =>
      uncertain &&
      ((state.data === null && state.dataUpdatedAt <= uncertain.validUntil + 60_000) ||
        (state.data === undefined && state.status === "error"))
        ? 5000
        : false,
  });
  const vanished = !!uncertain && landing === null && checkedAt > uncertain.validUntil + 60_000;
  const hash = tracked?.hash ?? landing ?? undefined;
  const {
    data: synthetic,
    dataUpdatedAt,
    isError: untracked,
  } = useQuery({
    queryKey: ["ramp", "pay", "payment", hash],
    queryFn: () => (hash ? getPayment(hash) : null),
    enabled: !!hash,
    refetchInterval: ({ state }) => {
      if (
        !tracked ||
        (state.data && terminal.has(state.data.status)) ||
        (state.data?.status === "NOT_FOUND" && state.dataUpdatedAt > tracked.validUntil + 60_000)
      ) {
        return false;
      }
      const elapsed = Date.now() - tracked.submittedAt;
      return elapsed < 60_000 ? 2000 : elapsed < CONFIRM_TIMEOUT && state.data?.status !== "REFUNDING" ? 5000 : 30_000;
    },
  });
  const over =
    vanished ||
    (!!tracked &&
      !!synthetic &&
      (terminal.has(synthetic.status) ||
        (synthetic.status === "NOT_FOUND" && dataUpdatedAt > tracked.validUntil + 60_000)));
  const remembered = !!pays?.[payKey];
  useEffect(() => {
    if (live && (synthetic !== undefined || untracked || landing === null || orphaned)) setResumed(live); // eslint-disable-line @eslint-react/set-state-in-effect
    if (over && remembered) forget(payKey);
  }, [over, remembered, payKey, live, synthetic, untracked, landing, orphaned]);

  const active = payment.data || resumed ? synthetic : undefined;
  const completed = active?.status === "COMPLETED";
  const refunding = active?.status === "REFUNDING";
  const refunded = active?.status === "REFUNDED";
  const refreshedRef = useRef(false);
  useEffect(() => {
    if (!(completed || refunded) || refreshedRef.current) return;
    refreshedRef.current = true;
    if (completed && Platform.OS !== "web") notificationAsync(NotificationFeedbackType.Success).catch(reportError);
    queryClient.invalidateQueries({ queryKey: ["activity"] }).catch(reportError);
    queryClient.invalidateQueries({ queryKey: marketsQueryKey }).catch(reportError);
  }, [completed, refunded, marketsQueryKey]);

  const reverted = payment.isError && !(payment.error instanceof UnconfirmedError);
  const dropped =
    (active?.status === "NOT_FOUND" && !!tracked && dataUpdatedAt > tracked.validUntil + 60_000) ||
    (!!resumed && vanished);
  const failed = reverted || dropped || active?.status === "FAILED";
  const stuck = active?.status === "CANCELLED" || active?.status === "EXPIRED";
  const unconfirmed =
    (payment.error instanceof UnconfirmedError && !resumed) ||
    ((!!payment.data || !!resumed) &&
      !!tracked &&
      !completed &&
      !refunding &&
      !refunded &&
      now - tracked.submittedAt > CONFIRM_TIMEOUT);
  const another = !!resumed && !scanned?.dynamic && (
    <Button
      primary
      width="100%"
      onPress={() => {
        queryClient.removeQueries({ queryKey: ["ramp", "pay", "lock", code] });
        payment.reset();
        setSubmitted(undefined);
        setAmount("");
        setResumed(undefined);
        setFresh(true);
      }}
    >
      <Button.Text>{t("Make another payment")}</Button.Text>
      <Button.Icon>
        <ArrowRight />
      </Button.Icon>
    </Button>
  );
  const shown = resumed ?? { ...display, recipient };

  if (!scanned?.currency) return <Redirect href="/qr" />;

  function close() {
    router.dismissTo("/(main)/(home)");
  }

  function scanAgain() {
    router.dismissTo("/qr");
  }

  function showRates() {
    setRates(true);
  }

  const rejection = submitted !== undefined && lockError instanceof APIError ? lockError.text : undefined;
  const invalid = rejection === "invalid amount" || rejection === "invalid order size";
  const minimum =
    rejection === "invalid order size" && quotes?.min && price
      ? `${symbol}${(Math.ceil(Number(quotes.min) * Number(price) * 100) / 100).toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
      : undefined;
  const blocked = unsupported && payment.isIdle && !live && !resumed;
  if (blocked || (lockError && !invalid)) {
    const failure = blocked ? "no document" : lockError instanceof APIError ? lockError.text : undefined;
    const unverified = failure === "no persona account" || failure === "no document";
    const verifiable = failure === "no persona account";
    const transient = !blocked && (!(lockError instanceof APIError) || lockError.code >= 500);
    const refused = failure === "payer rejected";
    const ineligible = refused || (unverified && !verifiable);
    return (
      <Status
        variant="error"
        title={t("We couldn't process this QR code")}
        description={
          unverified
            ? scanned.currency === "BRL"
              ? verifiable
                ? t("Verify your identity to unlock QR payments in Brazil.")
                : t("QR payments in Brazil aren't available for your account yet.")
              : t("QR payments are available for verified accounts with an Argentine ID.")
            : refused
              ? t("The ID on your account can't pay this QR code.")
              : transient
                ? t("Try again in a moment")
                : t("Try scanning it again. If the problem persists, contact support.")
        }
        onClose={close}
      >
        {transient ? (
          <Button
            primary
            width="100%"
            disabled={locking}
            loading={locking}
            onPress={() => {
              refresh().catch(reportError);
            }}
          >
            <Button.Text>{t("Try again")}</Button.Text>
            <Button.Icon>
              <RefreshCw />
            </Button.Icon>
          </Button>
        ) : verifiable ? (
          <Button
            primary
            width="100%"
            disabled={beginKYC.isPending || locking}
            loading={beginKYC.isPending || locking}
            onPress={() => {
              beginKYC.mutate(undefined, {
                onSuccess(result) {
                  if (result.status === "cancel") return;
                  if (result.status === "blocked") {
                    router.push("/(main)/getting-started");
                    return;
                  }
                  refresh().catch(reportError);
                },
                onError(error) {
                  reportError(error);
                },
              });
            }}
          >
            <Button.Text>{t("Verify your identity")}</Button.Text>
            <Button.Icon>
              <ArrowRight />
            </Button.Icon>
          </Button>
        ) : ineligible ? (
          <Button primary width="100%" onPress={close}>
            <Button.Text>{t("Close")}</Button.Text>
            <Button.Icon>
              <X />
            </Button.Icon>
          </Button>
        ) : (
          <Button primary width="100%" onPress={scanAgain}>
            <Button.Text>{t("Scan again")}</Button.Text>
            <Button.Icon>
              <RefreshCw />
            </Button.Icon>
          </Button>
        )}
        {!ineligible && (
          <Text emphasized footnote color="uiBrandSecondary" cursor="pointer" onPress={close}>
            {t("Close")}
          </Text>
        )}
      </Status>
    );
  }

  if (refunding || refunded) {
    return (
      <Status
        variant={refunded ? "success" : "pending"}
        title={
          shown.recipient ? (
            <Trans
              i18nKey={
                refunded
                  ? "Payment to <em>{{recipient}}</em> refunded"
                  : "Refunding the payment to <em>{{recipient}}</em>"
              }
              values={{ recipient: shown.recipient }}
              components={{ em: <Text headline primary emphasized /> }}
            />
          ) : refunded ? (
            t("Payment refunded")
          ) : (
            t("Refunding the payment")
          )
        }
        amount={shown.amount}
        description={
          refunded
            ? t("The merchant didn't receive the payment. We returned your USDC to your account.")
            : t(
                "The merchant didn't receive the payment. We're returning your USDC to your account. You can close this screen.",
              )
        }
        onClose={close}
      >
        {refunded && (
          <Button primary width="100%" onPress={scanAgain}>
            <Button.Text>{t("Scan again")}</Button.Text>
            <Button.Icon>
              <RefreshCw />
            </Button.Icon>
          </Button>
        )}
        {refunding && another}
        <Text emphasized footnote color="uiBrandSecondary" cursor="pointer" onPress={close}>
          {t("Close")}
        </Text>
      </Status>
    );
  }

  if (failed || stuck || unconfirmed) {
    return (
      <Status
        variant="error"
        title={
          shown.recipient ? (
            <Trans
              i18nKey={
                failed || stuck
                  ? "Payment to <em>{{recipient}}</em> failed"
                  : "We couldn't confirm the payment to <em>{{recipient}}</em>"
              }
              values={{ recipient: shown.recipient }}
              components={{ em: <Text headline primary emphasized /> }}
            />
          ) : failed || stuck ? (
            t("The payment failed")
          ) : (
            t("We couldn't confirm the payment")
          )
        }
        amount={shown.amount}
        usdc={shown.usdc}
        description={
          failed
            ? t("No funds were moved. Try scanning the QR code again.")
            : stuck
              ? t("The merchant didn't receive the payment. Contact support to get your USDC back.")
              : t("Contact support so we can check what happened.")
        }
        onClose={close}
      >
        {failed ? (
          <Button primary width="100%" onPress={scanAgain}>
            <Button.Text>{t("Scan again")}</Button.Text>
            <Button.Icon>
              <RefreshCw />
            </Button.Icon>
          </Button>
        ) : (
          <Button
            primary
            width="100%"
            onPress={() => {
              present().catch(reportError);
            }}
          >
            <Button.Text>{t("Contact support")}</Button.Text>
            <Button.Icon>
              <ArrowRight />
            </Button.Icon>
          </Button>
        )}
        <Text emphasized footnote color="uiBrandSecondary" cursor="pointer" onPress={close}>
          {t("Close")}
        </Text>
      </Status>
    );
  }

  if (payment.isPending || payment.isSuccess || resumed) {
    const paid = completed;
    const closable =
      paid ||
      !!resumed ||
      (!!synthetic && synthetic.status !== "NOT_FOUND") ||
      (sentAt !== undefined && now - sentAt >= 5000);
    return (
      <Status
        variant={paid ? "success" : "pending"}
        title={
          shown.recipient ? (
            <Trans
              i18nKey={paid ? "Paid to <em>{{recipient}}</em>" : "Paying <em>{{recipient}}</em>"}
              values={{ recipient: shown.recipient }}
              components={{ em: <Text headline primary emphasized /> }}
            />
          ) : paid ? (
            t("Payment completed")
          ) : (
            t("Paying...")
          )
        }
        amount={shown.amount}
        usdc={shown.usdc}
        description={paid ? undefined : t("This can take a few seconds.")}
        onClose={closable && !paid ? close : undefined}
      >
        {paid ? (
          <>
            {shown.rate && shown.currency && (
              <XStack alignSelf="stretch" justifyContent="space-between" alignItems="center" gap="s3">
                <XStack gap="s2" alignItems="center">
                  <Flag currency={shown.currency} size={getTokens().space.s4.val} />
                  <Text caption secondary>
                    {t("Exchange rate")}
                  </Text>
                </XStack>
                <Text caption secondary>
                  {format(shown.rate, shown.currency, language)}
                </Text>
              </XStack>
            )}
            <Button primary width="100%" onPress={close}>
              <Button.Text>{t("Close")}</Button.Text>
              <Button.Icon>
                <X />
              </Button.Icon>
            </Button>
          </>
        ) : (
          another
        )}
      </Status>
    );
  }

  const ready = valid && !expired && !insufficient && !!account;
  const entered = parseAmount(amount) > 0n;
  const rejected = submitted !== undefined && submitted === amount && !locking && (invalid || (!!lock && !lock.code));

  return (
    <SafeView fullScreen backgroundColor="backgroundSoft">
      <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
        <View gap="s5" fullScreen padded>
          <XStack justifyContent="space-between" alignItems="center">
            <IconButton
              icon={ArrowLeft}
              aria-label={t("Back")}
              onPress={() => {
                if (router.canGoBack()) router.back();
                else router.replace("/qr");
              }}
            />
            <IconButton icon={CircleHelp} aria-label={t("QR payments exchange rate")} onPress={showRates} />
          </XStack>

          <YStack flex={1} gap="s7" paddingTop="s7" alignItems="center">
            {recipient ? (
              <Text emphasized subHeadline primary textAlign="center">
                {t("Pay {{recipient}}", { recipient })}
              </Text>
            ) : lock || lockError ? null : (
              <Skeleton width={120} height={16} />
            )}
            <YStack gap="s5" alignItems="center" alignSelf="stretch">
              {open ? (
                <XStack alignItems="baseline" justifyContent="center" gap="s2" width="80%">
                  <Text title color={insufficient ? "interactiveBaseErrorDefault" : "uiNeutralPlaceholder"}>
                    {symbol}
                  </Text>
                  <AmountInput
                    aria-label={t("Amount")}
                    placeholder="0.00"
                    value={amount}
                    decimals={2}
                    onChangeText={setAmount}
                    readOnly={sending}
                    fontSize="9"
                    fontWeight="400"
                    letterSpacing="9"
                    borderWidth={0}
                    backgroundColor="transparent"
                    textAlign="center"
                    color={insufficient ? "interactiveBaseErrorDefault" : "uiNeutralPrimary"}
                    flex={1}
                  />
                </XStack>
              ) : display.amount ? (
                <Text largeTitle color="uiNeutralPrimary">
                  {display.amount}
                </Text>
              ) : (
                <Skeleton width={200} height={47} />
              )}
              <XStack gap="s2" alignItems="center">
                <AssetLogo symbol="USDC" width={24} height={24} />
                {open || valid || lockError ? (
                  <Text subHeadline color={insufficient ? "uiErrorSecondary" : "uiNeutralSecondary"}>
                    {`${valid ? "" : "≈ "}${display.usdc ?? `${(0).toFixed(2)} USDC`}`}
                  </Text>
                ) : (
                  <Skeleton width={90} height={16} />
                )}
              </XStack>
            </YStack>
          </YStack>

          <YStack gap="s3">
            {insufficient && (
              <XStack gap="s2" alignItems="center">
                <TriangleAlert size={16} color="uiErrorSecondary" />
                <Text caption secondary flex={1}>
                  {t("You don't have enough USDC for this payment.")}
                </Text>
              </XStack>
            )}
            {rejected && !insufficient && (
              <XStack gap="s2" alignItems="center">
                <TriangleAlert size={16} color="uiErrorSecondary" />
                <Text caption secondary flex={1}>
                  {minimum
                    ? t("The minimum payment is {{amount}}. Try a higher amount.", { amount: minimum })
                    : rejection === "invalid order size"
                      ? t("This amount is below the minimum. Try a higher amount.")
                      : t("This amount can't be paid. Try a different one.")}
                </Text>
              </XStack>
            )}
            {remaining !== undefined && !insufficient && (
              <XStack gap="s2" alignItems="center">
                <Clock size={16} color={expired ? "uiErrorSecondary" : "uiNeutralSecondary"} />
                <Text caption secondary flex={1}>
                  {expired
                    ? t("The price expired. Update it to continue.")
                    : t("Price valid for {{time}}", {
                        time: `${Math.floor(remaining / 60_000)}:${String(Math.floor(remaining / 1000) % 60).padStart(2, "0")}`,
                      })}
                </Text>
              </XStack>
            )}
            <XStack justifyContent="space-between" alignItems="center" gap="s3" cursor="pointer" onPress={showRates}>
              <XStack gap="s2" alignItems="center">
                {currency && <Flag currency={currency} size={getTokens().space.s4.val} />}
                <Text caption secondary>
                  {t("Exchange rate")}
                </Text>
              </XStack>
              <Text caption secondary>
                {price && currency ? format(price, currency, language) : "—"}
              </Text>
            </XStack>
          </YStack>

          {valid && insufficient ? (
            <Button
              primary
              onPress={() => {
                depositingRef.current = true;
                returnAfterFunding({ pathname: "/qr/pay", params: { qr: code } });
                router.push("/add-funds");
              }}
            >
              <Button.Text>{t("Add funds")}</Button.Text>
              <Button.Icon>
                <ArrowDownToLine />
              </Button.Icon>
            </Button>
          ) : valid && expired ? (
            <Button
              primary
              loading={locking}
              disabled={locking}
              onPress={() => {
                refresh().catch(reportError);
              }}
            >
              <Button.Text>{t("Update price")}</Button.Text>
              <Button.Icon>
                <RefreshCw />
              </Button.Icon>
            </Button>
          ) : valid ? (
            <Button
              primary
              disabled={!ready}
              onPress={() => {
                if (expireAt !== undefined && expireAt - 30_000 <= Date.now()) {
                  setNow(Date.now());
                  return;
                }
                payment.mutate(locked);
              }}
            >
              <Button.Text>{t("Pay")}</Button.Text>
              <Button.Icon>
                <ArrowRight />
              </Button.Icon>
            </Button>
          ) : (
            <Button
              primary
              loading={sending || (locking && (!open || submitted !== undefined))}
              disabled={sending || locking || !open || !entered}
              onPress={() => {
                const value = amount;
                const quoted = estimate;
                setSending(true);
                queryClient
                  .fetchQuery({
                    queryKey: ["ramp", "pay", "lock", code, value],
                    queryFn: () => lockPayment(code, value),
                    retry: false,
                  })
                  .then((target) => {
                    if (!focusedRef.current || !target.code || !markets || owed(target) > available) return;
                    if (quoted === undefined || owed(target) * 100n > quoted * 101n) return;
                    payment.mutate(target);
                  })
                  .finally(() => {
                    setSending(false);
                  })
                  .catch(() => undefined);
                setSubmitted(value);
              }}
            >
              <Button.Text>{open && !entered ? t("Enter amount") : t("Pay")}</Button.Text>
              <Button.Icon>
                <ArrowRight />
              </Button.Icon>
            </Button>
          )}
        </View>
      </KeyboardAvoidingView>
      <RateSheet
        open={rates}
        onClose={() => {
          setRates(false);
        }}
      />
    </SafeView>
  );
}

const terminal = new Set(["COMPLETED", "CANCELLED", "EXPIRED", "FAILED", "REFUNDED"]);
const CONFIRM_TIMEOUT = 300_000;

function owed({ amount }: { amount: string }) {
  return (parseAmount(amount, 8) + 99n) / 100n;
}

type Lock = Awaited<ReturnType<typeof lockPayment>>;

class UnconfirmedError extends Error {}
class ExpiredError extends Error {}
class UnsentError extends Error {}

type Pending = {
  amount?: string;
  currency?: string;
  hash?: Hex;
  nonceKey?: Hex;
  rate?: string;
  recipient: string;
  submittedAt: number;
  usdc?: string;
  validUntil: number;
};

type Prepared = { operation: Awaited<ReturnType<typeof prepareCalls>>; paid: boolean };

async function sent(sender: Address, nonceKey: Hex) {
  const { address, abi } = getEntryPoint(chain);
  const key = hexToBigInt(nonceKey);
  const nonce = await publicClient.readContract({ address, abi, functionName: "getNonce", args: [sender, key] });
  return nonce !== key << 64n;
}

async function landed(sender: Address, nonceKey: Hex, since: number) {
  if (!(await sent(sender, nonceKey))) return null;
  const { address, abi } = getEntryPoint(chain);
  const latest = await publicClient.getBlockNumber();
  const events = await publicClient.getContractEvents({
    address,
    abi,
    eventName: "UserOperationEvent",
    args: { sender },
    fromBlock: latest - BigInt(Math.ceil((Date.now() - since) / 1000) + 60),
    toBlock: latest,
  });
  const nonce = hexToBigInt(nonceKey) << 64n;
  const event = events.find(({ args }) => args.nonce === nonce);
  if (!event?.args.userOpHash) throw new Error("operation not found");
  return event.args.userOpHash;
}

function remember(key: string, entry: Pending) {
  queryClient.setQueryData<Record<string, Pending>>(["pays"], (old = {}) => ({ ...old, [key]: entry }));
  persist().catch(reportError);
}

function forget(key: string) {
  queryClient.setQueryData<Record<string, Pending>>(["pays"], (old = {}) =>
    Object.fromEntries(Object.entries(old).filter(([entry]) => entry !== key)),
  );
}

function withdraw(assets: bigint, receiver: Address, owner: Address) {
  return {
    to: marketUSDCAddress,
    data: encodeFunctionData({ abi: marketAbi, functionName: "withdraw", args: [assets, receiver, owner] }),
  };
}
