import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";
import { LinearTransition } from "react-native-reanimated";

import { setStringAsync } from "expo-clipboard";
import { Redirect, useLocalSearchParams, useRouter } from "expo-router";

import { toast } from "@tamagui/toast";
import { ScrollView, Separator, Spinner, XStack, YStack } from "tamagui";

import { getPixKeyType, staticPixSchema, toStaticPix } from "@pix.js/qrcode";
import { setHttpStatus, startNewTrace } from "@sentry/browser";
import { startInactiveSpan, type Span } from "@sentry/react-native";
import { useMutation, useQuery } from "@tanstack/react-query";
import { parseISO } from "date-fns";

import { WAD } from "@exactly/lib";

import BridgeDisclaimer from "./BridgeDisclaimer";
import MantecaDisclaimer from "./MantecaDisclaimer";
import QR from "./QR";
import RampWebView from "./RampWebView";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { Banknote } from "../../generated/icons/Banknote";
import { Clock } from "../../generated/icons/Clock";
import { Copy } from "../../generated/icons/Copy";
import { RefreshCw } from "../../generated/icons/RefreshCw";
import { currencies, isValidCurrency } from "../../utils/currencies";
import { newMessage } from "../../utils/intercom";
import openShare from "../../utils/openShare";
import parseAmount from "../../utils/parseAmount";
import queryClient, { APIError } from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import { getBridgeLink, getRampProviders, getRampQuote, origin } from "../../utils/server";
import useInsets from "../../utils/useInsets";
import useIsBusiness from "../../utils/useIsBusiness";
import AnimatedView from "../shared/AnimatedView";
import Countdown from "../shared/Countdown";
import IconButton from "../shared/IconButton";
import InfoAlert from "../shared/InfoAlert";
import SafeView from "../shared/SafeView";
import ShareButton, { supported as shareSupported } from "../shared/ShareButton";
import Skeleton from "../shared/Skeleton";
import Text from "../shared/Text";
import View from "../shared/View";

export default function Ramp() {
  const business = useIsBusiness();
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const router = useRouter();
  const insets = useInsets();
  const [requirementURI, setRequirementURI] = useState<string>();
  const [mounted] = useState(Date.now);
  const { currency, provider } = useLocalSearchParams();

  const typedCurrency = isValidCurrency(currency) ? currency : undefined;
  const typedProvider = provider === "bridge" || provider === "manteca" || provider === "panda" ? provider : undefined;
  const traceRef = useRef<Span>(undefined);
  useEffect(() => {
    const key = ["ramp", "trace", typedProvider, "onramp"];
    const link = queryClient.getQueryData<Span>(key);
    queryClient.removeQueries({ queryKey: key, exact: true });
    const attributes = { "ramp.provider": typedProvider, "ramp.direction": "onramp", "ramp.currency": typedCurrency };
    const root = link
      ? startInactiveSpan({
          name: "ramp.details",
          op: "ramp.details",
          attributes,
          parentSpan: link,
          forceTransaction: true,
        })
      : startNewTrace(() => startInactiveSpan({ name: "ramp.details", op: "ramp.details", attributes }));
    traceRef.current = root;
    return () => {
      if (root.isRecording()) root.setStatus({ code: 2, message: "cancelled" }).end();
    };
  }, []); // eslint-disable-line @eslint-react/exhaustive-deps -- one trace per visit

  const { data: countryCode } = useQuery<string>({ queryKey: ["user", "country"] });

  const {
    data,
    isPending,
    isError,
    error: quoteError,
    dataUpdatedAt,
    errorUpdatedAt,
    isFetching,
    refetch,
    // eslint-disable-next-line @tanstack/query/exhaustive-deps -- the trace only observes the quote
  } = useQuery({
    queryKey: ["ramp", "quote", typedProvider, typedCurrency],
    queryFn: ({ client, queryKey }) =>
      getRampQuote(
        { provider: typedProvider, currency: typedCurrency, direction: "on" } as Parameters<typeof getRampQuote>[0],
        traceRef.current?.isRecording() ? traceRef.current : undefined,
      ).catch((error: unknown) => {
        if (error instanceof APIError && (error.text === "route on hold" || error.text === "route in review")) {
          client.getQueryCache().find({ queryKey, exact: true })?.setState({ data: undefined });
        }
        throw error;
      }),
    enabled: !!typedCurrency && !!typedProvider,
    refetchInterval: ({ state }) =>
      blocked(state.error) || (state.error instanceof APIError && state.error.text === "route on hold")
        ? false
        : refresh,
    staleTime: 10_000,
    meta: { dropError: (error) => blocked(error) || opening(error), events: ["ramp"] },
  });

  const redirectURL = `${origin}/add-funds`;
  const providersOptions = {
    queryKey: ["ramp", "providers", countryCode, redirectURL],
    queryFn: () => getRampProviders(countryCode, redirectURL),
  };
  const { data: providers } = useQuery({
    ...providersOptions,
    enabled: business || !!countryCode,
    staleTime: 60_000,
  });
  const bridge = providers?.bridge;
  const unavailable = typedProvider === "bridge" && (blocked(quoteError) || bridge?.status === "CONTACT_SUPPORT");
  const requirement = bridge && "futureRequirement" in bridge ? bridge.futureRequirement : undefined;
  const date = useMemo(
    () => requirement && parseISO(requirement.date).toLocaleDateString(language, { day: "numeric", month: "long" }),
    [requirement, language],
  );

  const deposits = unavailable ? [] : (data?.depositInfo ?? []);
  useEffect(() => {
    const root = traceRef.current;
    if (!root?.isRecording()) return;
    if (data && !unavailable) {
      root.setAttribute("ramp.methods", data.depositInfo.length).setStatus({ code: 1 }).end();
    } else if (isError || unavailable) {
      const api = quoteError instanceof APIError ? quoteError : undefined;
      root.setAttribute("ramp.answer", api ? api.text : unavailable ? "unavailable" : "error");
      if (api) setHttpStatus(root, api.code);
      else root.setStatus({ code: 2, message: unavailable ? "permission_denied" : "internal_error" });
      root.end();
    }
  }, [data, isError, quoteError, unavailable]);
  const quote = data?.quote;
  const deposit = deposits.at(0);
  const cards = deposits.filter(
    (card, index) =>
      deposits.findIndex((other) => JSON.stringify(depositRows(other)) === JSON.stringify(depositRows(card))) === index,
  );
  const pixDeposit = deposits.find((d) => d.network === "PIX" || d.network === "PIX-BR");
  const qrCode = useMemo(() => {
    if (!pixDeposit) return;
    if (pixDeposit.network === "PIX-BR") return pixDeposit.brCode;
    if (!("merchantCity" in pixDeposit) || !pixDeposit.merchantCity || !pixDeposit.postalCode) return;
    try {
      getPixKeyType(pixDeposit.pixKey);
      return toStaticPix(
        staticPixSchema.parse({
          merchantAccountInfo: { gui: "br.gov.bcb.pix", key: pixDeposit.pixKey },
          merchantCategoryCode: "0000",
          transactionCurrency: "986",
          countryCode: "BR",
          merchantName: pixDeposit.beneficiaryName,
          merchantCity: pixDeposit.merchantCity,
          additionalData: { txId: "***" },
          postalCode: pixDeposit.postalCode,
          unreservedTemplate: {},
        }),
      );
    } catch (error) {
      reportError(error);
    }
  }, [pixDeposit]);

  const { mutate: openRequirement, isPending: openingRequirement } = useMutation({
    mutationFn: () =>
      getBridgeLink(providersOptions, (item) =>
        "futureRequirement" in item ? item.futureRequirement?.url : undefined,
      ),
    onSuccess: setRequirementURI,
    onError: () => {
      toast.error(t("Something went wrong. Please try again."), { duration: 1000 });
    },
  });

  useEffect(() => {
    if (!requirementURI) return;
    return () => {
      queryClient.invalidateQueries({ queryKey: ["ramp", "providers"] }).catch(reportError);
    };
  }, [requirementURI]);

  const rate = Number(quote?.buy);
  const minimum =
    data && "min" in data && data.min && quote
      ? (parseAmount(data.min, 18) * parseAmount(quote.buy, 18) + WAD * WAD - 1n) / (WAD * WAD)
      : undefined;

  if (!typedCurrency || !typedProvider) return <Redirect href="/add-funds" />;

  if (requirementURI) {
    return (
      <SafeView fullScreen>
        <View padded alignSelf="flex-start">
          <IconButton icon={ArrowLeft} aria-label={t("Back")} onClose={() => setRequirementURI(undefined)} />
        </View>
        <RampWebView
          uri={requirementURI}
          redirectURL={redirectURL}
          onRedirect={() => setRequirementURI(undefined)}
          onError={() => {
            setRequirementURI(undefined);
            toast.error(t("Something went wrong. Please try again."), { duration: 1000 });
          }}
        />
      </SafeView>
    );
  }

  const mantecaOnramp = providers?.manteca.on;
  const limits = mantecaOnramp && "limits" in mantecaOnramp ? mantecaOnramp.limits : undefined;
  const limitCurrency = limits?.monthly.symbol;
  const maxAmount = limits?.monthly.available ? Number(limits.monthly.available) : undefined;
  const shown = Math.round((typedCurrency === "USD" ? 1 / rate : rate) * 100) / 100;
  const amount = shown.toLocaleString(language, {
    minimumFractionDigits: Number.isInteger(shown) ? 0 : 2,
    maximumFractionDigits: 2,
  });
  const names = deposits.map((d) => d.displayName).join(` ${t("or")} `);
  const times = deposits.filter((d) => d.estimatedProcessingTime);
  const banks = times.some((d) => !Number.isFinite(Number(d.estimatedProcessingTime)));

  function formatAmount(value: number) {
    return value.toLocaleString(language, { style: "decimal", minimumFractionDigits: 0, maximumFractionDigits: 0 });
  }

  function message(account: NonNullable<typeof deposit>) {
    return [
      ...(typedProvider === "manteca"
        ? []
        : [t("Here are my {{currency}} account details 👇", { currency: typedCurrency }), ""]),
      t("{{currency}} via {{methods}}", {
        currency: typedCurrency,
        methods: cards.length > 1 ? account.displayName : names,
      }),
      depositRows(account)
        .map(({ label, value }) => `${t(label)}: ${value}`)
        .join("\n"),
      "",
      t("Powered by Exa (https://www.exactly.app)"),
    ].join("\n");
  }

  function copyToClipboard(text: string) {
    setStringAsync(text)
      .then(() => {
        toast.success(t("Copied!"), { duration: 1000 });
      })
      .catch(reportError);
  }

  return (
    <SafeView fullScreen paddingBottom="s0">
      <View padded flexDirection="row" gap="s3_5" justifyContent="space-between" alignItems="center">
        <IconButton
          icon={ArrowLeft}
          aria-label={t("Back")}
          onBack={() => {
            if (router.canGoBack()) {
              router.back();
            } else {
              router.replace("/(main)/add-funds");
            }
          }}
        />
        <Text emphasized subHeadline>
          <Text emphasized subHeadline secondary>{`${t("Deposit")} / `}</Text>
          {typedCurrency}
        </Text>
        <View width="s5" />
      </View>
      <ScrollView
        flex={1}
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ flexGrow: 1, paddingBottom: insets.bottom }}
      >
        <YStack flex={1} paddingHorizontal="s4" paddingVertical="s5" gap="s5">
          {typedProvider === "bridge" && requirement && (
            <InfoAlert
              title={t("We need more information to keep your account active after {{date}}.", { date })}
              actionText={t("Get started")}
              loading={openingRequirement}
              onPress={() => {
                openRequirement();
              }}
            />
          )}
          {typedProvider === "bridge" &&
            bridge &&
            "replacedCurrencies" in bridge &&
            (bridge.replacedCurrencies?.on as readonly string[] | undefined)?.includes(typedCurrency) && (
              <InfoAlert
                title={t(
                  "These bank details are being replaced. Use the new {{currency}} details for future deposits.",
                  {
                    currency: typedCurrency,
                  },
                )}
              />
            )}
          <AnimatedView layout={LinearTransition} gap="s5">
            <YStack gap="s3_5" paddingHorizontal="s3">
              <Text emphasized title3>
                {`${currencies[typedCurrency].emoji} ${t("{{currency}} account details", { currency: typedCurrency })}`}
              </Text>
              <Text secondary subHeadline>
                {typedProvider === "manteca"
                  ? t(
                      "Receive {{currency}} from a bank account or wallet in your name and get USDC in your Exa account.",
                      { currency: typedCurrency },
                    )
                  : t("Receive {{currency}} from any bank account or wallet and get USDC in your Exa account.", {
                      currency: typedCurrency,
                    })}
              </Text>
            </YStack>
            {deposit && (
              <YStack gap="s3_5">
                {cards.map((card) => (
                  <YStack
                    key={JSON.stringify(depositRows(card))}
                    gap="s5"
                    backgroundColor="backgroundSoft"
                    padding="s4_5"
                    borderRadius="r3"
                  >
                    {typedProvider !== "manteca" && (
                      <Text emphasized callout>
                        {t("{{methods}} details", { methods: cards.length > 1 ? card.displayName : names })}
                      </Text>
                    )}
                    {qrCode && card === pixDeposit && <QR data={qrCode} size={160} />}
                    {depositRows(card).map(({ label, value }) => (
                      <XStack key={label} gap="s3_5" alignItems="center">
                        <YStack flex={1} minWidth="s0" gap="s2">
                          <Text secondary footnote>
                            {t(label)}
                          </Text>
                          <Text headline>{value || <Skeleton width={100} height={16} />}</Text>
                        </YStack>
                        <IconButton
                          icon={Copy}
                          color={value ? "interactiveBaseBrandDefault" : "uiNeutralPlaceholder"}
                          disabled={!value}
                          aria-label={t("Copy")}
                          flexShrink={0}
                          onPress={() => {
                            if (value) copyToClipboard(value);
                          }}
                        />
                      </XStack>
                    ))}
                    <XStack alignItems="center">
                      <ShareButton
                        link
                        onPress={() => openShare({ message: message(card), title: t("Share account details") })}
                      />
                      {(typedProvider !== "manteca" || !shareSupported) && (
                        <>
                          {shareSupported && <Separator vertical alignSelf="stretch" borderColor="borderNeutralSoft" />}
                          <Pressable
                            role="button"
                            hitSlop={12}
                            style={{ flex: 1 }}
                            onPress={() => {
                              copyToClipboard(message(card));
                            }}
                          >
                            <Text emphasized footnote brand centered>
                              {t("Copy all")}
                            </Text>
                          </Pressable>
                        </>
                      )}
                    </XStack>
                  </YStack>
                ))}
                {Number.isFinite(rate) && rate > 0 ? (
                  <XStack
                    flexWrap="wrap"
                    alignItems="center"
                    justifyContent="space-between"
                    rowGap="s3_5"
                    columnGap="s3_5"
                    backgroundColor="backgroundSoft"
                    paddingHorizontal="s4_5"
                    paddingVertical="s4"
                    borderRadius="r3"
                  >
                    <Text emphasized subHeadline>
                      {typedCurrency === "USD" ? `USD 1 = USDC ${amount}` : `${typedCurrency} ${amount} = USDC 1`}
                    </Text>
                    {!blocked(quoteError) && (
                      <XStack gap="s2" alignItems="center">
                        <Clock size={12} color="uiNeutralSecondary" />
                        <Countdown until={Math.max(dataUpdatedAt, errorUpdatedAt, mounted) + refresh} />
                      </XStack>
                    )}
                  </XStack>
                ) : (
                  <XStack
                    gap="s3_5"
                    alignItems="center"
                    backgroundColor="backgroundSoft"
                    paddingHorizontal="s4_5"
                    paddingVertical="s4"
                    borderRadius="r3"
                  >
                    <XStack flex={1} flexWrap="wrap" alignItems="center" rowGap="s3_5" columnGap="s3_5">
                      <Text
                        flexGrow={1}
                        flexShrink={1}
                        flexBasis={0}
                        minWidth="s12"
                        emphasized
                        subHeadline
                        aria-live="polite"
                      >
                        {t("Exchange rate unavailable")}
                      </Text>
                      <XStack gap="s2" alignItems="center">
                        <Clock size={12} color="uiNeutralSecondary" />
                        <Countdown until={Math.max(dataUpdatedAt, errorUpdatedAt, mounted) + refresh} />
                      </XStack>
                    </XStack>
                    {isFetching ? (
                      <Spinner width="s5" height="s5" color="interactiveBaseBrandDefault" />
                    ) : (
                      <IconButton
                        icon={RefreshCw}
                        color="interactiveBaseBrandDefault"
                        aria-label={t("Refresh exchange rate")}
                        flexShrink={0}
                        onPress={() => {
                          refetch().catch(reportError);
                        }}
                      />
                    )}
                  </XStack>
                )}
              </YStack>
            )}
            {isPending && !deposit && !unavailable && (
              <YStack gap="s4" backgroundColor="backgroundSoft" padding="s4_5" borderRadius="r3">
                <Skeleton width="100%" height={40} />
                <Skeleton width="100%" height={40} />
              </YStack>
            )}
            {unavailable && (
              <InfoAlert
                exiting={null}
                title={t("Bank deposits aren’t available for your account.")}
                actionText={t("Contact support")}
                onPress={() => {
                  newMessage(t("Bank deposits aren’t available for my account.")).catch(reportError);
                }}
              />
            )}
            {!unavailable && isError && !data && (
              <InfoAlert
                exiting={null}
                title={
                  opening(quoteError)
                    ? t("We’re opening your account in your name. Your deposit details will show here soon.")
                    : quoteError instanceof APIError && quoteError.text === "route on hold"
                      ? t("Bank deposits are unavailable for your account. Contact support.")
                      : quoteError instanceof APIError && quoteError.text === "route in review"
                        ? t("Your deposit details are under review. Try again later.")
                        : t("Error loading account details. Please try again later.")
                }
              />
            )}
          </AnimatedView>
        </YStack>
        <YStack gap="s4_5" paddingHorizontal="s4" paddingBottom="s4">
          <Separator height={1} borderColor="borderNeutralSoft" />
          <YStack gap="s3_5">
            {typedProvider === "manteca" && deposit && (
              <XStack gap="s4" alignItems="center">
                <Banknote size={16} color="uiNeutralPrimary" />
                <XStack flex={1} flexWrap="wrap" alignItems="center">
                  <Text caption2 color="uiNeutralPlaceholder">{`${t("Amounts")} `}</Text>
                  {typedCurrency === limitCurrency && !!minimum && (
                    <Text secondary caption2>
                      {`${t("Min")} ${limitCurrency} ${formatAmount(Number(minimum))} - `}
                    </Text>
                  )}
                  {maxAmount !== undefined && limitCurrency ? (
                    <Text secondary caption2>
                      {`${t("Max")} ${limitCurrency} ${formatAmount(maxAmount)}`}
                    </Text>
                  ) : (
                    <Skeleton width={80} height={16} />
                  )}
                </XStack>
              </XStack>
            )}
            {times.length > 0 && (
              <XStack gap="s4" alignItems="center">
                <Clock size={16} color="uiNeutralPrimary" />
                <Text caption2 color="uiNeutralPlaceholder" flex={1}>
                  {`${t("Delivery time")} `}
                  <Text secondary caption2>
                    {[
                      ...times.map((d) => {
                        const min = Math.round(Number(d.estimatedProcessingTime) / 60);
                        const time = Number.isFinite(min)
                          ? t("{{min}}-{{max}} minutes", { min, max: min + 5 })
                          : t(d.estimatedProcessingTime);
                        return times.length > 1 || banks ? `${d.displayName} ${time}` : time;
                      }),
                      ...(banks ? [t("Banks don’t process transfers on weekends or holidays.")] : []),
                    ].join(". ")}
                  </Text>
                </Text>
              </XStack>
            )}
            {typedProvider === "bridge" && <BridgeDisclaimer brief />}
            {typedProvider === "manteca" && <MantecaDisclaimer brief />}
          </YStack>
        </YStack>
      </ScrollView>
    </SafeView>
  );
}

function depositRows(
  deposit: NonNullable<Awaited<ReturnType<typeof getRampQuote>>["depositInfo"][number]>,
): { label: string; value: string }[] {
  switch (deposit.network) {
    case "ARG_FIAT_TRANSFER":
      return [
        ...("depositAlias" in deposit && deposit.depositAlias ? [{ label: "Alias", value: deposit.depositAlias }] : []),
        { label: deposit.displayName, value: deposit.cbu },
        ...("beneficiaryName" in deposit ? [{ label: "Beneficiary name", value: deposit.beneficiaryName }] : []),
      ];
    case "PIX":
      return [
        { label: "PIX key", value: deposit.pixKey },
        { label: "Beneficiary name", value: deposit.beneficiaryName },
      ].filter(({ value }) => value);
    case "PIX-BR":
      return [
        { label: "BR Code", value: deposit.brCode },
        { label: "Beneficiary name", value: deposit.beneficiaryName },
      ];
    case "ACH":
    case "WIRE":
      return [
        { label: "Beneficiary name", value: deposit.beneficiaryName },
        { label: "Account number", value: deposit.accountNumber },
        { label: "Routing number", value: deposit.routingNumber },
        { label: "Beneficiary address", value: deposit.beneficiaryAddress },
        { label: "Bank name", value: deposit.bankName },
        { label: "Bank address", value: deposit.bankAddress },
      ].filter(({ value }) => value);
    case "SEPA": // cspell:ignore sepa
      return [
        { label: "Beneficiary name", value: deposit.beneficiaryName },
        { label: "IBAN", value: deposit.iban },
      ];
    case "SPEI": // cspell:ignore spei
      return [
        { label: "Beneficiary name", value: deposit.beneficiaryName },
        { label: "CLABE", value: deposit.clabe },
      ].filter(({ value }) => value);
    case "FASTER_PAYMENTS":
      return [
        { label: "Account holder", value: deposit.accountHolderName },
        { label: "Account number", value: deposit.accountNumber },
        { label: "Sort code", value: deposit.sortCode },
        { label: "Bank name", value: deposit.bankName },
        { label: "Bank address", value: deposit.bankAddress },
      ];
    default:
      return [];
  }
}

function blocked(error: unknown) {
  return error instanceof APIError && error.text === "not available";
}

function opening(error: unknown) {
  if (!(error instanceof APIError)) return false;
  const code: string | undefined = error.text;
  return code === "account pending";
}

const refresh = 30_000;
