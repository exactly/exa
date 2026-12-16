import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { InputAccessoryView, Keyboard, Platform } from "react-native";
import { FadeOut, useReducedMotion } from "react-native-reanimated";

import { notificationAsync, NotificationFeedbackType } from "expo-haptics";
import { Redirect, useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";

import { getTokens, XStack, YStack, type TamaguiElement } from "tamagui";

import { getEntryPoint } from "@aa-sdk/core";
import { continueTrace, getTraceData } from "@sentry/browser";
import { timestampInSeconds } from "@sentry/core";
import { startInactiveSpan, type Span } from "@sentry/react-native";
import { skipToken, useQueries, useQuery } from "@tanstack/react-query";
import { readContract } from "@wagmi/core/actions";
import { getName } from "i18n-iso-countries/index";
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

import chain, { chains, marketAbi, marketUSDCAddress } from "@exactly/common/generated/chain";
import parsePay from "@exactly/common/pay";
import { maxV, WAD, withdrawLimit } from "@exactly/lib";

import RateSheet, { availabilityOptions, flag, format, quotesOptions } from "./RateSheet";
import Status from "./Status";
import { ArrowDownToLine } from "../../generated/icons/ArrowDownToLine";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import { Clock } from "../../generated/icons/Clock";
import { Headset } from "../../generated/icons/Headset";
import { RefreshCw } from "../../generated/icons/RefreshCw";
import { TriangleAlert } from "../../generated/icons/TriangleAlert";
import { X } from "../../generated/icons/X";
import { baseFeeOptions, isSponsored, isUsable } from "../../utils/accountClient";
import { getSymbol } from "../../utils/currencies";
import errorToast from "../../utils/errorToast";
import { returnAfterFunding } from "../../utils/fundingExit";
import { present } from "../../utils/intercom";
import networkOptions, { network, refreshNetworks } from "../../utils/networkOptions";
import parseAmount from "../../utils/parseAmount";
import publicClient from "../../utils/publicClient";
import queryClient from "../../utils/queryClient";
import reportError, { classifyError } from "../../utils/reportError";
import { APIError, getPayment, lockPayment } from "../../utils/server";
import useAccount from "../../utils/useAccount";
import useBeginKYC from "../../utils/useBeginKYC";
import useCover from "../../utils/useCover";
import useDraft from "../../utils/useDraft";
import useSingleMutation from "../../utils/useSingleMutation";
import useTimeZone from "../../utils/useTimeZone";
import exa from "../../utils/wagmi/exa";
import waitForCalls from "../../utils/waitForCalls";
import AmountInput from "../shared/AmountInput";
import AnimatedView from "../shared/AnimatedView";
import AssetLogo from "../shared/AssetLogo";
import Digits from "../shared/Digits";
import IconButton from "../shared/IconButton";
import SafeView from "../shared/SafeView";
import Skeleton from "../shared/Skeleton";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import useTakeover from "../shared/useTakeover";
import View from "../shared/View";

import type { EventData } from "@exactly/server/api"; // eslint-disable-line @nx/enforce-module-boundaries

export default function Pay() {
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const router = useRouter();
  const accessoryId = useId();
  const { qr } = useLocalSearchParams();
  const code = typeof qr === "string" ? qr : "";
  const scanned = useMemo(() => parsePay(code), [code]);
  const restored = useDraft(`qr/pay/${code}`, (): string => amount);
  const [amount, setAmount] = useState(restored ?? "");
  const [submitted, setSubmitted] = useState<string>();
  const [rates, setRates] = useState(false);
  const [now, setNow] = useState(Date.now);
  const [animated, setAnimated] = useState(false);
  const reduced = useReducedMotion();
  const [submission, setSubmission] = useState<{
    at: number;
    chainId: number;
    hash: Hex;
    landed?: boolean;
    validUntil?: number;
  }>();
  const [sending, setSending] = useState(false);

  const { address: account } = useAccount({ config: exa });
  const timeZone = useTimeZone();
  const { data: pay, isFetching: checkingAvailability } = useQuery(availabilityOptions(timeZone));
  const { data: quotes } = useQuery(quotesOptions(pay?.currencies));
  const beginKYC = useBeginKYC();
  const [focused, setFocused] = useState(false);
  const inputRef = useRef<null | TamaguiElement>(null);
  const [room, setRoom] = useState(0);
  const [digits, setDigits] = useState(0);
  const [unit, setUnit] = useState(0);
  const focusedRef = useRef(false);
  const depositingRef = useRef(false);
  const settingUpRef = useRef(false);
  const payingRef = useRef(false);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      focusedRef.current = true;
      returnAfterFunding();
      if (settingUpRef.current) {
        settingUpRef.current = false;
        queryClient.invalidateQueries({ queryKey: ["ramp", "pay", "lock"] }).catch(reportError);
      }
      if (depositingRef.current) {
        depositingRef.current = false;
        refreshNetworks().catch(reportError);
        queryClient.invalidateQueries({ queryKey: ["ramp", "pay", "lock"] }).catch(reportError);
      }
      return () => {
        setFocused(false);
        focusedRef.current = false;
      };
    }, []),
  );
  useEffect(() => () => returnAfterFunding(), []);
  useEffect(
    () => () => {
      cancel(code, "LEFT");
      screens.get(code)?.end();
      screens.delete(code);
    },
    [code],
  );
  const { mutateAsync: mutateSendCalls } = useSendCalls();
  const payment = useSingleMutation({
    mutationFn: async (target: Lock): Promise<"unconfirmed" | undefined> => {
      payingRef.current = true;
      if (!target.code || !account) throw new Error("payment not ready");
      const { nonceKey } = target;
      const sender = account;
      setSubmission(undefined);
      cancel(code, "REPLACED");
      const view = screen(code);
      const root = startPaySpan(nonceKey, {
        name: "payment",
        op: "pay.payment",
        attributes: { "pay.nonce": nonceKey, "pay.resumed": false, "pay.open": submitted !== undefined },
        links: [{ context: view.spanContext(), attributes: { "sentry.link.type": "screen" } }],
      });
      view.addLink({ context: root.spanContext(), attributes: { "sentry.link.type": "payment" } });
      const trace: Trace = { code, root: view, span: root };
      traces.set(nonceKey, trace);
      const preparedKey = prepareKeyOf(target);
      const state = queryClient.getQueryState<Prepared>(preparedKey);
      const prepared = state?.data ?? served(target, via(target));
      if (!prepared) {
        const error = new Error("no user operation");
        finish(nonceKey, "FAILED", "internal_error");
        queryClient.removeQueries({ queryKey: ["ramp", "pay", "prepare"] });
        relocked.add(code);
        refresh().catch(reportError);
        reportError(error);
        payment.reset();
        errorToast(error, t("Something went wrong. Please try again."));
        return;
      }
      const { chainId, operation, receiver } = prepared;
      const deadline = Date.parse(target.expireAt) - 30_000;
      const signs: [number, number][] = [];
      let calls: Awaited<ReturnType<typeof mutateSendCalls>>;
      try {
        calls = await traced("send", { nonce: nonceKey, parent: root }, async (span) => {
          const started = timestampInSeconds();
          tried.add(target.code);
          try {
            return await mutateSendCalls({
              chainId,
              calls: [withdraw(owed(target), receiver, sender, chainId)],
              capabilities: {
                nonceKey,
                deadline,
                signed: (start: number, end: number) => signs.push([start, end]),
                operation,
                fresh: true,
              },
            });
          } finally {
            const first = signs[0];
            const last = signs.at(-1);
            if (first && last) {
              for (const [step, start, end] of [
                ["build", started, first[0]],
                ...signs.map(([signing, signed]) => ["sign", signing, signed] as const),
                ["submit", last[1], timestampInSeconds()],
              ] as const) {
                startInactiveSpan({
                  name: `pay ${step}`,
                  op: `pay.${step}`,
                  parentSpan: span,
                  startTime: start,
                  attributes: { "pay.nonce": nonceKey },
                }).end(end);
              }
            }
          }
        });
      } catch (error: unknown) {
        const unsure =
          signs.length > 0 &&
          ((error instanceof BaseError &&
            !!error.walk((cause) => cause instanceof HttpRequestError || cause instanceof TimeoutError)) ||
            (await sent(sender, nonceKey, chainId).catch(() => true)));
        const late = !unsure && Date.now() >= deadline;
        const cancelled = classifyError(error).authKnown;
        finish(nonceKey, cancelled ? "CANCELLED" : "FAILED", cancelled ? "cancelled" : "internal_error");
        queryClient.removeQueries({ queryKey: ["ramp", "pay", "prepare"] });
        if (unsure) {
          reportError(new Error("payment unconfirmed", { cause: error }));
          if (!cancelled) return "unconfirmed";
        } else if (!late) {
          if (cancelled) tried.delete(target.code);
          else {
            relocked.add(code);
            refresh().catch(reportError);
          }
          reportError(error);
        }
        payment.reset();
        if (!unsure && !late && !cancelled) errorToast(error, t("Something went wrong. Please try again."));
        return;
      }
      const { id, capabilities } = calls;
      if (!isHex(id)) throw new Error("bad calls id");
      const hash = sliceHex(id, 0, 32);
      trace.hash = hash;
      setSubmission({
        at: Date.now(),
        chainId,
        hash,
        validUntil: typeof capabilities?.validUntil === "number" ? capabilities.validUntil * 1000 : undefined,
      });
      const { status } = await traced(
        "receipt",
        { nonce: nonceKey, parent: root, tag: (receipt) => ({ "pay.receipt": receipt.status }) },
        () => waitForCalls(exa, id),
      ).catch((error: unknown) => {
        reportError(error);
        return { status: "pending" };
      });
      if (status === "success" && traces.get(nonceKey) === trace)
        trace.settle = startInactiveSpan({
          name: "pay settle",
          op: "pay.settle",
          parentSpan: root,
          attributes: { "pay.nonce": nonceKey },
        });
      queryClient
        .invalidateQueries({ queryKey: ["ramp", "pay", "payment", sender, code, hash] }, { cancelRefetch: false })
        .catch(reportError);
      if (status === "failure") throw new Error("payment failed");
      if (status === "success") setSubmission((current) => current && { ...current, landed: true });
    },
    onSettled() {
      payingRef.current = false;
    },
    onError(error, target) {
      if (target.code) {
        const cancelled = classifyError(error).authKnown;
        finish(target.nonceKey, cancelled ? "CANCELLED" : "FAILED", cancelled ? "cancelled" : "internal_error");
      }
      queryClient.removeQueries({ queryKey: ["ramp", "pay", "prepare"] });
      if (reportError(error).authKnown) payment.reset();
    },
  });

  const {
    data: lock,
    error: lockError,
    errorUpdatedAt: lockErrorAt,
    failureReason: lockFailure,
    isFetching: locking,
    refetch: refresh,
  } = useQuery({
    queryKey: ["ramp", "pay", "lock", code, submitted],
    queryFn: () => lockFor(code, submitted),
    enabled: !!code,
    staleTime: Infinity,
    gcTime: 0,
    meta: { warnError: rejected },
    retry: (count, error) => count < 14 && error instanceof APIError && error.text === "missing amount",
    retryDelay: (count) => Math.min(3000 * 1.5 ** count, 15_000),
    refetchInterval: ({ state: { data, status } }) =>
      status === "success" && data?.code && focused && payment.isIdle
        ? Math.max(1, Date.parse(data.expireAt) - 30_000 - Date.now())
        : false,
  });
  const step = pay?.step;
  const stepRef = useRef(step);
  useEffect(() => {
    const previous = stepRef.current;
    stepRef.current = step;
    if (previous && !step && lockError instanceof APIError && lockError.text === "no document") {
      refresh().catch(reportError);
    }
  }, [step, lockError, refresh]);

  const { data: destination } = useQuery<Lock>({
    queryKey: ["ramp", "pay", "destination", code],
    queryFn: skipToken,
    staleTime: Infinity,
    gcTime: 0,
  });
  const known = lock ?? destination;

  const locked = lock?.code && !locking ? lock : undefined;
  const open = submitted !== undefined || (!!lock && !lock.code);
  const valid = !!locked && (submitted === undefined || submitted === amount);
  const recipient = (/\p{L}/u.test(known?.recipient ?? "") ? known?.recipient : scanned?.merchant)?.trim() ?? "";
  const currency =
    known?.asset ??
    (lockError instanceof APIError && "asset" in lockError && typeof lockError.asset === "string"
      ? lockError.asset
      : undefined) ??
    scanned?.currency;
  const device =
    lockError instanceof APIError && "country" in lockError && typeof lockError.country === "string"
      ? lockError.country
      : undefined;
  const merchant = scanned?.country && /^[A-Z]{2}$/.test(scanned.country) ? scanned.country : undefined;
  const origin =
    (merchant &&
    (currency?.startsWith(merchant) || (pay !== undefined && !pay.currencies.some((live) => live.startsWith(merchant))))
      ? getName(merchant, language.split("-")[0] ?? "en")
      : undefined) ??
    (currency && currency !== "USD" ? getName(currency.slice(0, 2), language.split("-")[0] ?? "en") : undefined);
  const symbol = currency ? getSymbol(currency) : "$";
  const rate = valid
    ? parseAmount(locked.amount, 8) > 0n
      ? formatUnits((parseAmount(locked.assetAmount, 18) * 10n ** 8n) / parseAmount(locked.amount, 8), 18)
      : undefined
    : known && "price" in known && known.price
      ? known.price
      : currency
        ? quotes?.rates[currency]
        : undefined;
  const price = rate && Number(rate) > 0 ? rate : undefined;
  const assets = valid ? owed(locked) : undefined;
  const estimate = price && amount ? (parseAmount(amount) * WAD) / parseAmount(price, 18) : undefined;
  const small = open && !!estimate && typeof quotes?.min === "string" && estimate < parseAmount(quotes.min);
  const usdc = assets ?? estimate;
  const expireAt = valid ? Date.parse(locked.expireAt) : undefined;
  const remaining = expireAt === undefined ? undefined : Math.max(0, expireAt - 30_000 - now);
  const expired = remaining === 0;
  const balances = useQueries({ queries: networks.map((id) => networkOptions(account, id)) });
  const limits = networks.map((id, index) => {
    const markets = balances[index]?.data?.markets;
    return markets && withdrawLimit(markets, network(id).marketUSDC);
  });
  const short = valid && !covers(locked);
  const stranded = short && relocked.has(code) && !locking;
  const funded = short && !stranded && limits.some((limit) => limit !== undefined && limit >= owed(locked));
  const searching =
    short && !funded && (stranded ? limits[networks.indexOf(chain.id)] === undefined : limits.includes(undefined));
  const insufficient = short && !funded && !searching;
  const unread = searching ? networks.filter((_, index) => balances[index]?.isFetched && !balances[index].data) : [];
  const spendable =
    lock?.code && (covers(lock) || stranded)
      ? limits[networks.indexOf(via(lock))]
      : limits.every((limit) => limit !== undefined)
        ? maxV(limits)
        : undefined;
  const display = {
    amount: money(open ? amount : lock?.code ? lock.assetAmount : scanned?.amount),
    usdc:
      usdc === undefined
        ? undefined
        : `${Number(formatUnits(usdc, 6)).toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDC`,
    rate: price,
    currency,
  };

  function money(value: number | string | undefined) {
    if (value === undefined || value === "") return;
    try {
      return Number(value).toLocaleString(language, { style: "currency", currency, currencyDisplay: "narrowSymbol" });
    } catch {
      return `${symbol}${Number(value).toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    }
  }

  function covers(target: Extract<Lock, { code: string }>) {
    return !!target.operations?.length || owed(target) <= (limits[networks.indexOf(chain.id)] ?? 0n);
  }
  function via(target: Extract<Lock, { code: string }>) {
    const [first] = target.operations ?? [];
    return first && chains.has(first.chainId) ? first.chainId : chain.id;
  }
  function prepareKeyOf(target?: Extract<Lock, { code: string }>) {
    return [
      "ramp",
      "pay",
      "prepare",
      account,
      target?.code,
      target?.amount,
      target?.expireAt,
      target && via(target),
    ] as const;
  }
  async function prepare(): Promise<Prepared> {
    if (!valid || !account) throw new Error("payment not ready");
    const previous = queryClient.getQueryData<Prepared>(prepareKeyOf(locked));
    if (previous) {
      const baseFee =
        previous.chainId === chain.id ? await queryClient.fetchQuery(baseFeeOptions).catch(() => null) : null;
      if (payingRef.current || isUsable(previous.operation, baseFee)) return previous;
      tried.add(locked.code);
      refresh().catch(reportError);
      throw new Error("user operation outdated");
    }
    const server = served(locked, via(locked));
    if (!server) {
      if (!relocked.has(code)) {
        relocked.add(code);
        refresh().catch(reportError);
      }
      throw new Error("no user operation");
    }
    relocked.delete(code);
    return server;
  }
  useQuery({
    queryKey: prepareKeyOf(locked),
    queryFn: prepare,
    enabled:
      valid &&
      !expired &&
      !insufficient &&
      !(searching && unread.length === 0) &&
      !!account &&
      focused &&
      payment.isIdle,
    staleTime: Infinity,
    gcTime: 0,
    retry: 1,
    refetchInterval: ({ state: { data, status } }) => (data ? (status === "error" ? 30_000 : 5000) : false),
  });

  const sentAt = submission?.at;
  useEffect(() => {
    if (sentAt === undefined) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, sentAt + 5000 - Date.now()));
    return () => clearTimeout(timer);
  }, [sentAt]);

  const pending =
    lockError instanceof APIError &&
    lockError.text === "payment pending" &&
    "userOpHash" in lockError &&
    isHex(lockError.userOpHash)
      ? lockError.userOpHash
      : undefined;
  const ticking = expireAt !== undefined || !!pending;
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);

  const tracked = submission
    ? { ...submission, submittedAt: payment.submittedAt }
    : pending
      ? { at: lockErrorAt, hash: pending, landed: true, validUntil: undefined, submittedAt: lockErrorAt }
      : undefined;
  useCover(focused && (!!tracked || !payment.isIdle));
  const lapsed = (at: number) =>
    !tracked?.landed && tracked?.validUntil !== undefined && at > tracked.validUntil + 60_000;
  const hash = tracked?.hash;
  const { data: synthetic } = useQuery({
    queryKey: ["ramp", "pay", "payment", account, code, hash],
    queryFn: () => {
      if (!hash) return null;
      const trace = [...traces.values()].find((candidate) => candidate.hash === hash);
      return getPayment(hash, trace?.settle ?? trace?.span);
    },
    enabled: !!hash,
    initialData: payment.isPending ? null : undefined,
    staleTime: ({ state }) => (state.data === null ? Infinity : 0),
    meta: {
      events: ["pay"],
      receive: {
        pay: ({ userOpHash, ...received }: EventData["pay"], current?: Awaited<ReturnType<typeof getPayment>>) =>
          userOpHash.toLowerCase() !== hash?.toLowerCase() ||
          current?.status === "REFUNDED" ||
          current?.status === "FAILED" ||
          (current?.status === "COMPLETED" && received.status !== "REFUNDING" && received.status !== "REFUNDED")
            ? current
            : received,
      },
    },
  });
  const settled =
    tracked && synthetic && (terminal.has(synthetic.status) || (synthetic.status === "NOT_FOUND" && lapsed(now)))
      ? synthetic.status
      : undefined;
  const sentKey = payment.variables?.code ? payment.variables.nonceKey : undefined;
  useEffect(() => {
    if (settled && sentKey) finish(sentKey, settled);
  }, [settled, sentKey]);

  const active = tracked ? synthetic : undefined;
  const reason = active && "reason" in active ? active.reason : undefined;
  const why =
    reason === "P2"
      ? t("The merchant's bank rejected the payment.")
      : reason === "P3"
        ? t("The QR code expired before the payment went through.")
        : reason === "P4"
          ? t("The merchant's account can't receive this payment.")
          : reason === "P5"
            ? t("This QR code isn't valid.")
            : reason === "P6"
              ? t("The merchant's PIX key isn't valid.")
              : reason
                ? t("The payment network had a temporary problem.")
                : undefined;
  const completed = active?.status === "COMPLETED";
  const refunding = active?.status === "REFUNDING";
  const refunded = active?.status === "REFUNDED";
  const deadline = tracked?.hash && !tracked.landed ? tracked.validUntil : undefined;
  useEffect(() => {
    if (deadline === undefined) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, deadline + 60_001 - Date.now()));
    return () => clearTimeout(timer);
  }, [deadline]);
  const refreshedRef = useRef(false);
  useEffect(() => {
    if (!(completed || refunded) || refreshedRef.current) return;
    refreshedRef.current = true;
    if (completed && Platform.OS !== "web") notificationAsync(NotificationFeedbackType.Success).catch(reportError);
  }, [completed, refunded]);

  const missing = active?.status === "NOT_FOUND" && lapsed(now);
  const onchain = useQuery({
    queryKey: ["ramp", "pay", "landed", account, sentKey, submission?.chainId],
    queryFn: () => (account && sentKey ? sent(account, sentKey, submission?.chainId) : null),
    enabled: missing && !!account && !!sentKey,
    staleTime: Infinity,
    retry: 2,
  });
  const failed = payment.isError || (missing && onchain.data === false) || active?.status === "FAILED";
  const stuck = active?.status === "CANCELLED" || active?.status === "EXPIRED";
  const unconfirmed =
    payment.data === "unconfirmed" ||
    (missing && (onchain.data === true || onchain.isError)) ||
    (!!tracked && !completed && !refunding && !refunded && now - tracked.submittedAt > CONFIRM_TIMEOUT);
  const shown = { ...display, recipient };
  const rejection = submitted !== undefined && lockError instanceof APIError ? lockError.text : undefined;
  const invalid =
    rejection === "invalid amount" || rejection === "invalid order size" || rejection === "amount too high";
  const waiting = locking && lockFailure instanceof APIError && lockFailure.text === "missing amount";
  const refused = lockError instanceof APIError ? (lockError.text ?? String(lockError.code)) : lockError?.name;
  const stage =
    tracked || !payment.isIdle
      ? "submitted"
      : waiting
        ? "waiting amount"
        : lockError && !invalid
          ? "rejected"
          : valid
            ? insufficient
              ? "insufficient"
              : expired
                ? "expired"
                : "ready"
            : open
              ? parseAmount(amount) > 0n
                ? "amount entered"
                : "no amount"
              : "loading";
  const blocked =
    stage === "amount entered"
      ? sending || locking
        ? "locking"
        : small
          ? "minimum"
          : account
            ? undefined
            : "loading"
      : undefined;
  useEffect(() => {
    if (code) screen(code).setAttributes({ "pay.stage": stage, "pay.refused": refused, "pay.blocked": blocked });
  }, [code, stage, refused, blocked]);
  const phase =
    refunding || refunded
      ? "refund"
      : failed || stuck || unconfirmed
        ? "failed"
        : payment.isPending || payment.isSuccess || pending
          ? completed
            ? "paid"
            : "pending"
          : "form";
  const takeover = useTakeover(phase, phase === "paid" ? "success" : phase === "failed" ? "error" : undefined);

  if (!code) return <Redirect href="/qr" />;

  function close() {
    router.dismissTo("/(main)/(home)");
  }

  function scanAgain() {
    router.dismissTo("/qr");
  }

  function showRates() {
    setRates(true);
  }

  const minimum =
    (small || (lockError instanceof APIError && lockError.text === "invalid order size")) && quotes?.min && price
      ? money(Math.ceil(Number(quotes.min) * Number(price) * 100) / 100)
      : undefined;
  if (waiting) {
    return (
      <Status
        variant="pending"
        title={t("Waiting for the amount")}
        amount={recipient}
        description={t("Ask the cashier to enter the amount. This screen updates once they do.")}
        onClose={close}
      >
        <Button secondary width="100%" onPress={scanAgain}>
          <Button.Text>{t("Scan again")}</Button.Text>
          <Button.Icon>
            <RefreshCw />
          </Button.Icon>
        </Button>
      </Status>
    );
  }
  if (lockError && !invalid && !pending && payment.isIdle) {
    const transient = !(lockError instanceof APIError) || lockError.code >= 500 || lockError.text === "missing amount";
    const brazilian =
      lockError instanceof APIError &&
      lockError.text === "payer rejected" &&
      currency === "BRL" &&
      "asset" in lockError;
    const nowhere = lockError instanceof APIError && lockError.text === "not available" && !("asset" in lockError);
    return (
      <Status
        variant="error"
        title={t("We couldn't process this QR code")}
        description={
          lockError instanceof APIError && (lockError.text === "no persona account" || lockError.text === "no document")
            ? lockError.text === "no document" && pay?.step === "cuit" && currency === "ARS" && device === "AR"
              ? t("Add your CUIT or CUIL to pay with QR")
              : currency === "BRL" && device === "BR"
                ? t("Verify a national ID or passport not issued in Brazil to pay QR codes in Brazil.")
                : currency === "ARS" && device === "AR"
                  ? t(
                      "Verify a national ID from any country, or a passport not issued in Argentina, to pay QR codes in Argentina.",
                    )
                  : t("Verify your identity to pay this QR code.")
            : brazilian
              ? t("Paying PIX QR codes with Brazilian documents isn’t available yet.")
              : lockError instanceof APIError && lockError.text === "payer rejected"
                ? t("The ID on your account can't pay this QR code.")
                : lockError instanceof APIError && lockError.text === "merchant blocked"
                  ? t("This merchant can't receive payments. Pay another way.")
                  : lockError instanceof APIError && lockError.text === "amount too high"
                    ? t("This QR code is for more than the maximum payment.")
                    : lockError instanceof APIError && lockError.text === "pay unavailable"
                      ? t("Payments are paused for a moment. Try again in a few minutes.")
                      : nowhere
                        ? t("Paying QR codes isn't available where you are yet.")
                        : lockError instanceof APIError &&
                            (lockError.text === "unsupported currency" || lockError.text === "not available")
                          ? origin
                            ? t("Paying QR codes from {{country}} isn't available yet.", { country: origin })
                            : t("Paying QR codes from this country isn't available yet.")
                          : lockError instanceof APIError && lockError.text === "invalid order size"
                            ? minimum
                              ? t("The minimum payment is {{amount}}, and this QR code is for less.", {
                                  amount: minimum,
                                })
                              : t("This QR code is for less than the minimum payment.")
                            : lockError instanceof APIError && lockError.text === "missing amount"
                              ? t("The cashier hasn't entered the amount yet.")
                              : lockError instanceof APIError && lockError.text === "expired pay"
                                ? t("This QR code expired. Ask the merchant for a new one.")
                                : lockError instanceof APIError && lockError.text === "invalid pay"
                                  ? t(
                                      "If the merchant is still entering the amount, wait a few seconds and scan again.",
                                    )
                                  : lockError instanceof APIError && lockError.text === "bad pay"
                                    ? t("This QR code isn't supported yet. Try another one.")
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
        ) : lockError instanceof APIError && lockError.text === "no persona account" ? (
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
        ) : lockError instanceof APIError && lockError.text === "no document" ? (
          checkingAvailability && !pay?.step ? (
            <Button primary width="100%" disabled loading>
              <Button.Text>{t("Please wait...")}</Button.Text>
              <Button.Icon>
                <ArrowRight />
              </Button.Icon>
            </Button>
          ) : pay?.step ? (
            <Button
              primary
              width="100%"
              onPress={() => {
                queryClient.invalidateQueries({ queryKey: ["ramp", "pay", "available"] }).catch(reportError);
                settingUpRef.current = true;
                router.push({ pathname: "/qr/setup", params: { resume: "1" } });
              }}
            >
              <Button.Text>{pay.step === "cuit" ? t("Add CUIT or CUIL") : t("Add document")}</Button.Text>
              <Button.Icon>
                <ArrowRight />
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
                <Headset />
              </Button.Icon>
            </Button>
          )
        ) : brazilian ? (
          <Button
            primary
            width="100%"
            onPress={() => {
              present().catch(reportError);
            }}
          >
            <Button.Text>{t("Contact support")}</Button.Text>
            <Button.Icon>
              <Headset />
            </Button.Icon>
          </Button>
        ) : nowhere || (lockError instanceof APIError && lockError.text === "invalid order size") ? null : (
          <Button primary width="100%" onPress={scanAgain}>
            <Button.Text>{t("Scan again")}</Button.Text>
            <Button.Icon>
              <RefreshCw />
            </Button.Icon>
          </Button>
        )}
        <Text emphasized footnote color="uiBrandSecondary" cursor="pointer" onPress={close}>
          {t("Close")}
        </Text>
      </Status>
    );
  }

  if (takeover.shown === "refund") {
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
          why
            ? `${why} ${refunded ? t("We returned your USDC to your account.") : t("We're returning your USDC to your account. You can close this screen.")}`
            : refunded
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
        <Text emphasized footnote color="uiBrandSecondary" cursor="pointer" onPress={close}>
          {t("Close")}
        </Text>
      </Status>
    );
  }

  if (takeover.shown === "failed") {
    return (
      <View flex={1}>
        <Status
          target={takeover.to}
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
                ? why
                  ? `${why} ${t("Contact support to get your USDC back.")}`
                  : t("The merchant didn't receive the payment. Contact support to get your USDC back.")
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
        {takeover.overlay}
      </View>
    );
  }

  if (takeover.shown === "pending" || takeover.shown === "paid") {
    const paid = takeover.shown === "paid";
    return (
      <View flex={1}>
        <Status
          target={takeover.to}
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
          onClose={
            !paid &&
            ((!!synthetic && synthetic.status !== "NOT_FOUND") || (tracked !== undefined && now - tracked.at >= 5000))
              ? close
              : undefined
          }
        >
          {paid && (
            <>
              {shown.rate && shown.currency && (
                <XStack alignSelf="stretch" justifyContent="space-between" alignItems="center" gap="s3">
                  <XStack gap="s2" alignItems="center">
                    <Text caption>{flag(shown.currency)}</Text>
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
          )}
          {!paid && animated && (
            <View ref={takeover.from} alignSelf="stretch">
              <Button primary width="100%" pointerEvents="none" backgroundColor="interactiveBaseBrandPressed">
                <Button.Text>{t("Paying...")}</Button.Text>
              </Button>
            </View>
          )}
        </Status>
        {takeover.overlay}
      </View>
    );
  }

  const entered = parseAmount(amount) > 0n;
  const color = insufficient ? "uiErrorSecondary" : entered ? "uiNeutralPrimary" : "uiNeutralPlaceholder";
  const size = room && digits ? Math.min(56, Math.max(20, Math.floor((probe * room * 0.9) / (digits + unit)))) : 56;

  return (
    <AnimatedView flex={1} exiting={FadeOut.duration(250)}>
      <SafeView fullScreen backgroundColor="backgroundMild">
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
              <Skeleton width={getTokens().space.s12.val} height={getTokens().space.s4.val} />
            )}
            <YStack
              gap="s5"
              alignItems="center"
              alignSelf="stretch"
              onLayout={({ nativeEvent }) => {
                setRoom(nativeEvent.layout.width);
              }}
            >
              {open ? (
                <XStack
                  gap="s2"
                  alignItems="center"
                  justifyContent="center"
                  maxWidth="100%"
                  hitSlop={12}
                  onPress={() => {
                    inputRef.current?.focus();
                  }}
                >
                  <Text
                    aria-hidden
                    position="absolute"
                    opacity={0}
                    fontSize={probe}
                    numberOfLines={1}
                    tabular
                    onLayout={({ nativeEvent }) => {
                      setDigits(nativeEvent.layout.width);
                    }}
                  >
                    {amount || "0"}
                  </Text>
                  <Text
                    aria-hidden
                    position="absolute"
                    opacity={0}
                    fontSize={probe}
                    numberOfLines={1}
                    onLayout={({ nativeEvent }) => {
                      setUnit(nativeEvent.layout.width);
                    }}
                  >
                    {symbol}
                  </Text>
                  <Text fontSize={size} lineHeight="64px" color={color}>
                    {symbol}
                  </Text>
                  <AmountInput
                    ref={inputRef}
                    aria-label={t("Amount")}
                    placeholder="0"
                    value={amount}
                    decimals={2}
                    onChangeText={setAmount}
                    readOnly={sending}
                    enterKeyHint="done"
                    inputAccessoryViewID={accessoryId}
                    fontSize={size}
                    width={Platform.OS === "web" || !amount ? (digits * size) / probe : undefined}
                    height="s9"
                    paddingVertical="s0"
                    paddingHorizontal={Platform.OS === "web" || !amount ? "s0" : "s2"}
                    borderWidth={0}
                    backgroundColor="transparent"
                    textAlign="center"
                    maxWidth="100%"
                    color={color}
                    placeholderTextColor="uiNeutralPlaceholder"
                  />
                  {Platform.OS === "ios" && !sending && (
                    // eslint-disable-next-line @typescript-eslint/no-deprecated -- react native names no replacement yet
                    <InputAccessoryView
                      nativeID={accessoryId}
                      style={{ pointerEvents: "box-none" }} // HACK react/react-native#59354
                    >
                      <XStack
                        justifyContent="flex-end"
                        paddingHorizontal="s4"
                        paddingVertical="s3"
                        backgroundColor="backgroundSoft"
                        borderTopWidth={1}
                        borderColor="borderNeutralSoft"
                      >
                        <Text
                          emphasized
                          callout
                          color="interactiveOnBaseBrandSoft"
                          role="button"
                          hitSlop={8}
                          onPress={() => Keyboard.dismiss()}
                        >
                          {t("Done")}
                        </Text>
                      </XStack>
                    </InputAccessoryView>
                  )}
                </XStack>
              ) : display.amount ? (
                <Text largeTitle color="uiNeutralPrimary">
                  {display.amount}
                </Text>
              ) : (
                <Skeleton width={getTokens().space.s14.val} height={getTokens().space.s8.val} />
              )}
              <XStack gap="s2" alignItems="center">
                <AssetLogo symbol="USDC" width={getTokens().iconSize.lg.val} height={getTokens().iconSize.lg.val} />
                {open || valid || lockError ? (
                  <XStack>
                    {!valid && (
                      <Text subHeadline color={insufficient ? "uiErrorSecondary" : "uiNeutralSecondary"}>
                        ≈{" "}
                      </Text>
                    )}
                    <Digits
                      subHeadline
                      color={insufficient ? "uiErrorSecondary" : "uiNeutralSecondary"}
                      text={
                        display.usdc ??
                        `${(0).toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDC`
                      }
                    />
                  </XStack>
                ) : (
                  <Skeleton width={getTokens().space.s10.val} height={getTokens().space.s4.val} />
                )}
              </XStack>
            </YStack>
            <YStack
              alignSelf="stretch"
              gap="s3_5"
              padding="s4"
              borderRadius="r3"
              backgroundColor="backgroundStrong"
              shadowColor="backgroundStrong"
              shadowOpacity={0.6}
              shadowRadius="s4"
              shadowOffset={{ width: 0, height: 6 }}
            >
              <XStack gap="s2" alignItems="center">
                <Text emphasized subHeadline primary flex={1}>
                  {t("Paying with")}
                </Text>
                <AssetLogo symbol="USDC" width={getTokens().space.s4.val} height={getTokens().space.s4.val} />
                <Text emphasized subHeadline primary>
                  USDC
                </Text>
              </XStack>
              <XStack gap="s3_5" alignItems="center">
                <Text caption primary flex={1}>
                  {t("Available")}
                </Text>
                {spendable === undefined ? (
                  <Skeleton width={getTokens().space.s10.val} height={getTokens().space.s3.val} />
                ) : (
                  <Text caption primary>
                    {`${Number(formatUnits(spendable, 6)).toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDC`}
                  </Text>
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
            {unread.length > 0 && (
              <XStack gap="s2" alignItems="center">
                <TriangleAlert size={16} color="uiErrorSecondary" />
                <Text caption secondary flex={1}>
                  {t("Couldn't load your deposits on {{networks}}. Your balance may be incomplete.", {
                    networks: unread.map((id) => network(id).name).join(", "),
                  })}
                </Text>
              </XStack>
            )}
            {(small ||
              (submitted !== undefined && submitted === amount && !locking && (invalid || (!!lock && !lock.code)))) &&
              !insufficient && (
                <XStack gap="s2" alignItems="center">
                  <TriangleAlert size={16} color="uiErrorSecondary" />
                  <Text caption secondary flex={1}>
                    {minimum
                      ? t("The minimum payment is {{amount}}. Try a higher amount.", { amount: minimum })
                      : rejection === "invalid order size"
                        ? t("This amount is below the minimum. Try a higher amount.")
                        : rejection === "amount too high"
                          ? t("This amount is above the maximum. Try a lower amount.")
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
                {currency && <Text caption>{flag(currency)}</Text>}
                <Text caption secondary>
                  {t("Exchange rate")}
                </Text>
              </XStack>
              <Text caption secondary>
                {price && currency ? format(price, currency, language) : "—"}
              </Text>
            </XStack>
          </YStack>

          {valid && (insufficient || (unread.length > 0 && relocked.has(code))) ? (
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
              loading={searching}
              disabled={expired || insufficient || searching || !account}
              onPress={() => {
                if (expireAt !== undefined && expireAt - 30_000 <= Date.now()) {
                  setNow(Date.now());
                  return;
                }
                Keyboard.dismiss();
                setAnimated(!reduced);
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
              disabled={sending || locking || !open || !entered || small || !account}
              onPress={() => {
                const value = amount;
                const quoted = estimate;
                Keyboard.dismiss();
                setAnimated(!reduced);
                setSending(true);
                queryClient
                  .fetchQuery({
                    queryKey: ["ramp", "pay", "lock", code, value],
                    queryFn: () => lockFor(code, value),
                    retry: false,
                    meta: { warnError: rejected },
                  })
                  .then(
                    (target) => {
                      if (
                        focusedRef.current &&
                        target.code &&
                        covers(target) &&
                        quoted !== undefined &&
                        owed(target) * 100n <= quoted * 101n
                      )
                        payment.mutateAsync(target).then(
                          () => setSending(false),
                          () => setSending(false),
                        );
                      else setSending(false);
                    },
                    () => {
                      setSending(false);
                    },
                  );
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
        <RateSheet
          open={rates}
          onClose={() => {
            setRates(false);
          }}
        />
        {takeover.overlay}
      </SafeView>
    </AnimatedView>
  );
}

const terminal = new Set(["COMPLETED", "CANCELLED", "EXPIRED", "FAILED", "REFUNDED"]);
const CONFIRM_TIMEOUT = 300_000;

function rejected(error: unknown) {
  return error instanceof APIError && rejections.has(error.text);
}

const rejections = new Set<string | undefined>([
  "amount too high",
  "bad pay",
  "expired pay",
  "invalid amount",
  "invalid order size",
  "invalid pay",
  "merchant blocked",
  "not available",
  "pay unavailable",
  "unsupported currency",
]);

function owed({ amount }: { amount: string }) {
  return (parseAmount(amount, 8) + 99n) / 100n;
}

type Lock = Awaited<ReturnType<typeof lockPayment>>;

type Prepared = {
  chainId: number;
  operation: NonNullable<Extract<Lock, { code: string }>["operations"]>[number]["userOp"];
  receiver: Address;
};
const networks = [...chains.keys()];
const tried = new Set<string>();
const relocked = new Set<string>();

function served({ code, amount, operations }: Extract<Lock, { code: string }>, chainId: number) {
  const [planned, ...rest] = operations ?? [];
  const route: Prepared | undefined =
    planned && rest.length === 0 && planned.chainId === chainId && planned.amount === amount
      ? { chainId, operation: planned.userOp, receiver: planned.receiver }
      : undefined;
  return route && !tried.has(code) && isSponsored(route.operation, chainId) && isUsable(route.operation, null)
    ? route
    : undefined;
}

async function sent(sender: Address, nonceKey: Hex, chainId = chain.id) {
  const { address, abi } = getEntryPoint(chain);
  const key = hexToBigInt(nonceKey);
  const args = [sender, key] as const;
  const nonce =
    chainId === chain.id
      ? await publicClient.readContract({ address, abi, functionName: "getNonce", args })
      : await readContract(exa, { chainId, address, abi, functionName: "getNonce", args });
  return nonce !== key << 64n;
}

type Trace = { code: string; hash?: Hex; root: Span; settle?: Span; span: Span };
const screens = new Map<string, Span>();
const traces = new Map<Hex, Trace>();

async function lockFor(code: string, value?: string) {
  const result = await traced("lock", { parent: screen(code), tag: nonceTag }, (span) =>
    lockPayment(code, value, span),
  ).catch((error: unknown) => {
    if (error instanceof APIError && error.text === "no document") {
      queryClient.invalidateQueries({ queryKey: ["ramp", "pay", "available"] }).catch(reportError);
    }
    throw error;
  });
  if (value === undefined) queryClient.setQueryData(["ramp", "pay", "destination", code], result);
  return result;
}

function screen(code: string) {
  let span = screens.get(code);
  if (!span) {
    span = startInactiveSpan({ name: "pay", op: "pay", forceTransaction: true });
    screens.set(code, span);
  }
  return span;
}

function cancel(code: string, status: string, error?: string) {
  for (const [nonceKey, trace] of traces) if (trace.code === code) finish(nonceKey, status, error);
}

function finish(nonceKey: Hex, status: string, error?: string) {
  const trace = traces.get(nonceKey);
  if (!trace) return;
  traces.delete(nonceKey);
  for (const span of [trace.settle, trace.span, error ? undefined : trace.root]) {
    span?.setAttribute("pay.status", status);
    if (error) span?.setStatus({ code: 2, message: error });
    span?.end();
  }
  if (!error && screens.get(trace.code) === trace.root) screens.delete(trace.code);
}

function nonceTag(lock: Lock) {
  return { "pay.nonce": lock.code ? lock.nonceKey : undefined };
}

async function traced<T>(
  step: string,
  { nonce, parent, tag }: { nonce?: Hex; parent?: Span; tag?: (result: T) => Record<string, string | undefined> },
  run: (span: Span) => Promise<T>,
) {
  const options = { name: `pay ${step}`, op: `pay.${step}`, attributes: { "pay.nonce": nonce } };
  const span = parent || !nonce ? startInactiveSpan({ ...options, parentSpan: parent }) : startPaySpan(nonce, options);
  try {
    const result = await run(span);
    if (tag) span.setAttributes(tag(result));
    return result;
  } catch (error) {
    span.setStatus({ code: 2, message: "internal_error" });
    throw error;
  } finally {
    span.end();
  }
}

function startPaySpan(nonceKey: Hex, options: Omit<Parameters<typeof startInactiveSpan>[0], "parentSpan">) {
  const traceId = nonceKey.slice(-32).toLowerCase();
  const spanId = traceId.slice(16);
  return continueTrace(
    {
      sentryTrace: `${traceId}-${spanId}-1`,
      baggage: [
        ...(getTraceData().baggage ?? "")
          .split(",")
          .filter((entry) => entry && !/^sentry-(?:trace_id|sampled|sample_rate|sample_rand|transaction)=/.test(entry)),
        `sentry-trace_id=${traceId}`,
        "sentry-sampled=true",
        "sentry-sample_rate=1",
        `sentry-sample_rand=${Number.parseInt(spanId.slice(3), 16) / 2 ** 52}`,
      ].join(","),
    },
    () => startInactiveSpan({ ...options, parentSpan: null, forceTransaction: true }),
  );
}

function withdraw(assets: bigint, receiver: Address, owner: Address, chainId = chain.id) {
  return {
    to: chainId === chain.id ? marketUSDCAddress : network(chainId).marketUSDC,
    data: encodeFunctionData({ abi: marketAbi, functionName: "withdraw", args: [assets, receiver, owner] }),
  };
}

const probe = 12;
