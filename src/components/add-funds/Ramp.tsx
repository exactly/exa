import React, { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { PixelRatio, Pressable } from "react-native";
import { LinearTransition } from "react-native-reanimated";

import { setStringAsync } from "expo-clipboard";
import { Redirect, useLocalSearchParams, useRouter } from "expo-router";

import { toast } from "@tamagui/toast";
import { getTokens, ScrollView, XStack, YStack } from "tamagui";

import { getPixKeyType, staticPixSchema, toStaticPix } from "@pix.js/qrcode";
import { useMutation, useQuery } from "@tanstack/react-query";
import { parseISO } from "date-fns";

import BridgeDisclaimer from "./BridgeDisclaimer";
import MantecaDisclaimer from "./MantecaDisclaimer";
import QR from "./QR";
import RampWebView from "./RampWebView";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { Banknote } from "../../generated/icons/Banknote";
import { Clock } from "../../generated/icons/Clock";
import { Copy } from "../../generated/icons/Copy";
import { Percent } from "../../generated/icons/Percent";
import { QrCode } from "../../generated/icons/QrCode";
import { Repeat } from "../../generated/icons/Repeat";
import { TriangleAlert } from "../../generated/icons/TriangleAlert";
import { isValidCurrency, fees as rampFees } from "../../utils/currencies";
import openShare from "../../utils/openShare";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import { APIError, getBridgeLink, getRampProviders, getRampQuote, origin } from "../../utils/server";
import useIsBusiness from "../../utils/useIsBusiness";
import AnimatedView from "../shared/AnimatedView";
import IconButton from "../shared/IconButton";
import InfoAlert from "../shared/InfoAlert";
import ModalSheet, { Inset } from "../shared/ModalSheet";
import SafeView from "../shared/SafeView";
import ShareButton from "../shared/ShareButton";
import Skeleton from "../shared/Skeleton";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

type DetailRowProperties = {
  isLoading: boolean;
  label: string;
  onCopy: () => void;
  value: string | undefined;
};

export default function Ramp() {
  const business = useIsBusiness();
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const router = useRouter();
  const fontScale = PixelRatio.getFontScale();
  const [qrSheetOpen, setQRSheetOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [requirementURI, setRequirementURI] = useState<string>();
  const { currency, provider } = useLocalSearchParams();

  const typedCurrency = isValidCurrency(currency) ? currency : undefined;
  const typedProvider = provider === "bridge" || provider === "manteca" || provider === "panda" ? provider : undefined;

  const { data: countryCode } = useQuery<string>({ queryKey: ["user", "country"] });

  const {
    data,
    isPending,
    isError,
    error: quoteError,
  } = useQuery({
    queryKey: ["ramp", "quote", typedProvider, typedCurrency],
    queryFn: ({ client, queryKey }) =>
      getRampQuote({ provider: typedProvider, currency: typedCurrency, direction: "onramp" } as Parameters<
        typeof getRampQuote
      >[0]).catch((error: unknown) => {
        if (refused(error)) client.getQueryCache().find({ queryKey, exact: true })?.setState({ data: undefined });
        throw error;
      }),
    enabled: !!typedCurrency && !!typedProvider,
    retry: (failureCount, error) => !refused(error) && failureCount < 3,
    refetchInterval: ({ state }) =>
      state.error instanceof APIError && state.error.text === "route on hold" ? false : 30_000,
    staleTime: 10_000,
    meta: { events: ["ramp"] },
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
  const requirement = bridge && "futureRequirement" in bridge ? bridge.futureRequirement : undefined;
  const date = useMemo(
    () => requirement && parseISO(requirement.date).toLocaleDateString(language, { day: "numeric", month: "long" }),
    [requirement, language],
  );

  const deposits = data?.depositInfo ?? [];
  const quote = data?.quote;
  const deposit = deposits.at(0);
  const cards = deposits.filter(
    (card, index) =>
      deposits.findIndex((other) => JSON.stringify(depositRows(other)) === JSON.stringify(depositRows(card))) === index,
  );
  const bridgeFees =
    typedProvider === "bridge"
      ? deposits
          .filter((d) => d.displayName in rampFees.bridge)
          .map((d) => `${d.displayName}: ${rampFees.bridge[d.displayName as keyof typeof rampFees.bridge].fee}`)
          .join(". ")
      : undefined;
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

  const mantecaOnramp = providers?.manteca.onramp;
  const limits = mantecaOnramp && "limits" in mantecaOnramp ? mantecaOnramp.limits : undefined;
  const limitCurrency = limits?.monthly.symbol;
  const minAmount = quote?.buyRate ? Number(quote.buyRate) : undefined;
  const maxAmount = limits?.monthly.available ? Number(limits.monthly.available) : undefined;
  const fee = minAmount && Number.isFinite(minAmount) && minAmount > 0 ? 1 - 1 / minAmount : undefined;
  const feeWarning =
    typedProvider === "manteca" && typedCurrency === "USD" && deposit
      ? fee === undefined
        ? t("{{currency}} deposits have a fee", { currency: typedCurrency })
        : fee >= 0.01
          ? t("{{currency}} deposit fee: {{fee}}", {
              currency: typedCurrency,
              fee: fee.toLocaleString(language, { style: "percent", maximumFractionDigits: 2 }),
            })
          : undefined
      : undefined;
  const methods = t("{{currency}} via {{methods}}", {
    currency: typedCurrency,
    methods: deposits.map((d) => d.displayName).join(` ${t("or")} `),
  });
  const message =
    deposit &&
    [
      ...(typedProvider === "manteca"
        ? []
        : [t("Here are my {{currency}} account details 👇", { currency: typedCurrency }), ""]),
      methods,
      cards
        .map((card) =>
          [
            ...(cards.length > 1 ? [card.displayName] : []),
            ...depositRows(card).map(({ label, value }) => `${t(label)}: ${value}`),
          ].join("\n"),
        )
        .join("\n\n"),
      "",
      t("Powered by Exa (https://www.exactly.app)"),
    ].join("\n");

  function formatAmount(amount: number) {
    return amount.toLocaleString(language, { style: "decimal", minimumFractionDigits: 0, maximumFractionDigits: 0 });
  }

  function copyToClipboard(text: string) {
    setStringAsync(text)
      .then(() => {
        toast.success(t("Copied!"), { duration: 1000 });
      })
      .catch(reportError);
  }

  return (
    <SafeView fullScreen>
      <View gap="s4_5" fullScreen padded>
        <View gap="s4_5">
          <View flexDirection="row" gap="s3_5" justifyContent="space-between" alignItems="center">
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
            <Text secondary emphasized>
              {deposits.length > 0 ? methods : t("Details")}
            </Text>
            <View width="s5" />
          </View>
        </View>
        <ScrollView flex={1}>
          <View flex={1} gap="s4_5">
            <YStack flex={1} padding="s4" gap="s5">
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
                (bridge.replacedCurrencies?.onramp as readonly string[] | undefined)?.includes(typedCurrency) && (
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
                <YStack gap="s4" alignSelf="center">
                  <Text emphasized title3>
                    {typedCurrency} {t("Account details")}
                  </Text>
                  {typedProvider === "manteca" && (
                    <Text color="uiNeutralPlaceholder" subHeadline>
                      {t("Transfer {{currency}} from bank accounts under your name to receive USDC in your Exa App.", {
                        currency: typedCurrency,
                      })}
                    </Text>
                  )}
                  {typedProvider !== "manteca" && (
                    <Text color="uiNeutralPlaceholder" subHeadline>
                      {t("Copy and share your account details to receive transfers into your Exa account in USDC.")}
                    </Text>
                  )}
                </YStack>
                {cards.map((card) => (
                  <DepositCard
                    key={card.displayName}
                    copyToClipboard={copyToClipboard}
                    deposit={card}
                    isLoading={isPending}
                  />
                ))}
                {feeWarning && (
                  <XStack
                    gap="s4"
                    alignItems="center"
                    backgroundColor="interactiveBaseWarningSoftDefault"
                    borderRadius="r3"
                    paddingHorizontal="s4"
                    paddingVertical="s3"
                  >
                    <TriangleAlert size={16} color="uiWarningSecondary" />
                    <Text caption2 color="uiWarningSecondary" flex={1} aria-live="polite">
                      {feeWarning}
                    </Text>
                  </XStack>
                )}
                {isPending && !deposit && (
                  <YStack gap="s4" backgroundColor="backgroundSoft" padding="s4_5" borderRadius="r3">
                    <Skeleton width="100%" height={40} />
                    <Skeleton width="100%" height={40} />
                  </YStack>
                )}
                {isError && !data && (
                  <InfoAlert
                    exiting={null}
                    title={
                      quoteError instanceof APIError && quoteError.text === "route on hold"
                        ? t("Bank deposits are unavailable for your account. Contact support.")
                        : quoteError instanceof APIError && quoteError.text === "route in review"
                          ? t("Your deposit details are under review. Try again later.")
                          : t("Error loading account details. Please try again later.")
                    }
                  />
                )}
                {qrCode && (
                  <Button primary width="100%" onPress={() => setQRSheetOpen(true)}>
                    <Button.Text>{t("Show QR Code")}</Button.Text>
                    <Button.Icon>
                      <QrCode />
                    </Button.Icon>
                  </Button>
                )}
                {typedProvider === "manteca" && (
                  <InfoAlert title={t("All deposits must be from bank accounts under your name.")} />
                )}
              </AnimatedView>
            </YStack>
          </View>
        </ScrollView>
        <YStack gap="s4" padding="s2">
          <XStack alignItems="center" gap="s3">
            <ShareButton
              disabled={isPending || !deposit}
              onPress={async () => {
                if (!message) return;
                await openShare({ message, title: t("Share account details") });
              }}
            />
            <Button
              primary
              flex={1}
              disabled={isPending || !deposit}
              onPress={() => {
                if (message) copyToClipboard(message);
              }}
            >
              <Button.Text>{t("Copy")}</Button.Text>
              <Button.Icon>
                <Copy size={18 * fontScale} />
              </Button.Icon>
            </Button>
          </XStack>
          <Pressable role="button" onPress={() => setDetailsOpen(true)}>
            <Text emphasized footnote color="uiBrandSecondary" textAlign="center">
              {t("Fees and transfer times")}
            </Text>
          </Pressable>
        </YStack>
      </View>
      {qrCode && (
        <ModalSheet open={qrSheetOpen} onClose={() => setQRSheetOpen(false)} backgroundColor="backgroundMild">
          <SafeView borderTopLeftRadius="r4" borderTopRightRadius="r4">
            <YStack gap="s4" alignItems="center" paddingHorizontal="s5" paddingTop="s5">
              <Text emphasized headline color="uiNeutralPrimary">
                {t("Deposit with PIX")}
              </Text>
              <QR data={qrCode} size={224} />
              <Pressable onPress={() => setQRSheetOpen(false)}>
                <Text emphasized footnote color="uiBrandSecondary">
                  {t("Close")}
                </Text>
              </Pressable>
            </YStack>
          </SafeView>
        </ModalSheet>
      )}
      <ModalSheet
        open={detailsOpen}
        onClose={() => setDetailsOpen(false)}
        backgroundColor="backgroundMild"
        scrollsUnderInset
      >
        <SafeView borderTopLeftRadius="r4" borderTopRightRadius="r4">
          <ScrollView maxHeight="web:100vh">
            <YStack gap="s5" paddingHorizontal="s5" paddingTop="s5">
              <Text emphasized headline color="uiNeutralPrimary">
                {t("Fees and transfer times")}
              </Text>
              <YStack gap="s4">
                {typedProvider === "manteca" && (
                  <XStack gap="s3" alignItems="center">
                    <Banknote size={16} color="uiNeutralPrimary" />
                    <Text emphasized secondary caption2 color="uiNeutralPlaceholder">
                      {t("Amount")}
                    </Text>
                    <XStack alignItems="center">
                      {typedCurrency === limitCurrency &&
                        (minAmount === undefined ? (
                          <Skeleton width={80} height={16} />
                        ) : (
                          <Text emphasized secondary caption2 color="uiNeutralSecondary">
                            {`${t("Min")} ${limitCurrency} ${formatAmount(minAmount)} - `}
                          </Text>
                        ))}
                      {maxAmount !== undefined && limitCurrency ? (
                        <Text emphasized secondary caption2 color="uiNeutralSecondary">
                          {`${t("Max")} ${limitCurrency} ${formatAmount(maxAmount)}`}
                        </Text>
                      ) : (
                        <Skeleton width={80} height={16} />
                      )}
                    </XStack>
                  </XStack>
                )}
                {typedProvider === "bridge" && (
                  <XStack gap="s3" alignItems="center">
                    <View flexShrink={0} alignItems="center">
                      <Banknote size={16} color="uiNeutralPrimary" />
                    </View>
                    <XStack gap="s1" alignItems="center" flex={1} flexWrap="wrap">
                      <Text secondary caption2 color="uiNeutralPlaceholder">
                        {t(
                          "We cover incoming transfers to your Bridge accounts in Exa App up to $3,000 or 60 transactions per month. Fees apply after that.",
                        )}
                        {bridgeFees && (
                          <>
                            {" "}
                            <Text secondary caption2 color="uiNeutralPlaceholder">
                              {bridgeFees}
                            </Text>
                          </>
                        )}
                      </Text>
                    </XStack>
                  </XStack>
                )}
                {deposits.some((d) => d.estimatedProcessingTime) && (
                  <XStack gap="s3" alignItems="flex-start">
                    <Clock size={16} color="uiNeutralPrimary" />
                    <YStack gap="s1" flex={1}>
                      <Text emphasized secondary caption2 color="uiNeutralPlaceholder">
                        {t("Delivery time: {{details}}", {
                          details: deposits
                            .filter((d) => d.estimatedProcessingTime)
                            .map((d) => {
                              const seconds = Number(d.estimatedProcessingTime);
                              const time = Number.isFinite(seconds)
                                ? t("Between {{min}} and {{max}} minutes", {
                                    min: Math.round(seconds / 60),
                                    max: Math.round(seconds / 60) + 5,
                                  })
                                : t(d.estimatedProcessingTime);
                              return `${d.displayName}: ${time}`;
                            })
                            .join(". "),
                        })}
                      </Text>
                      {deposits.some(
                        (d) => d.estimatedProcessingTime && !Number.isFinite(Number(d.estimatedProcessingTime)),
                      ) && (
                        <Text secondary caption2 color="uiNeutralPlaceholder">
                          {t("Banks don’t process transfers on weekends or holidays.")}
                        </Text>
                      )}
                    </YStack>
                  </XStack>
                )}
                {quote?.buyRate && (
                  <XStack gap="s3" alignItems="center">
                    <Repeat size={16} color="uiNeutralPrimary" />
                    <Text emphasized secondary caption2 color="uiNeutralPlaceholder">
                      {t("Exchange rate")}
                    </Text>
                    <Text emphasized secondary caption2 color="uiNeutralPlaceholder">
                      {`${typedCurrency} ${Number(quote.buyRate).toLocaleString(language, { style: "decimal", minimumFractionDigits: 2, maximumFractionDigits: 2 })} = 1 USDC`}
                    </Text>
                  </XStack>
                )}
                {deposit?.fee && Number.parseFloat(deposit.fee) !== 0 && (
                  <XStack gap="s3" alignItems="center">
                    <Percent size={16} color="uiNeutralPrimary" />
                    <Text emphasized secondary caption2 color="uiNeutralPlaceholder">
                      {t("Fee")}
                    </Text>
                    <Text emphasized secondary caption2 color="uiNeutralSecondary">
                      {deposit.fee}
                    </Text>
                  </XStack>
                )}
                {typedProvider === "bridge" && <BridgeDisclaimer primary />}
                {typedProvider === "manteca" && <MantecaDisclaimer primary />}
              </YStack>
              <Pressable role="button" onPress={() => setDetailsOpen(false)}>
                <Text emphasized footnote color="uiBrandSecondary" textAlign="center">
                  {t("Close")}
                </Text>
              </Pressable>
            </YStack>
            <Inset />
          </ScrollView>
        </SafeView>
      </ModalSheet>
    </SafeView>
  );
}

type DepositCardProperties = {
  copyToClipboard: (text: string) => void;
  deposit: NonNullable<Awaited<ReturnType<typeof getRampQuote>>["depositInfo"][number]>;
  isLoading: boolean;
};

function DepositCard({ deposit, isLoading, copyToClipboard }: DepositCardProperties) {
  const { t } = useTranslation();
  const rows = depositRows(deposit);
  return (
    <YStack gap="s4" backgroundColor="backgroundSoft" padding="s4_5" borderRadius="r3">
      <Text emphasized secondary caption color="uiNeutralPlaceholder">
        {deposit.displayName}
      </Text>
      {rows.map(({ label, value }) => (
        <DetailRow
          key={label}
          label={t(label)}
          value={value}
          isLoading={isLoading}
          onCopy={() => {
            if (value) copyToClipboard(value);
          }}
        />
      ))}
    </YStack>
  );
}

function DetailRow({ label, value, isLoading, onCopy }: DetailRowProperties) {
  const { t } = useTranslation();
  return (
    <XStack gap="s3" alignItems="center" justifyContent="space-between">
      <YStack flex={1} minWidth="s0">
        <Text secondary caption>
          {label}
        </Text>
        <Text emphasized footnote>
          {isLoading || !value ? <Skeleton width={100} height={16} /> : value}
        </Text>
      </YStack>
      <IconButton
        icon={Copy}
        size={getTokens().iconSize.md.val}
        color={isLoading || !value ? "uiNeutralPlaceholder" : "interactiveBaseBrandDefault"}
        disabled={isLoading || !value}
        aria-label={t("Copy")}
        flexShrink={0}
        onPress={onCopy}
      />
    </XStack>
  );
}

function depositRows(deposit: DepositCardProperties["deposit"]): { label: string; value: string }[] {
  switch (deposit.network) {
    case "ARG_FIAT_TRANSFER":
      return [
        ...("beneficiaryName" in deposit ? [{ label: "Beneficiary name", value: deposit.beneficiaryName }] : []),
        { label: deposit.displayName, value: deposit.cbu },
        ...("depositAlias" in deposit && deposit.depositAlias
          ? [{ label: "Deposit alias", value: deposit.depositAlias }]
          : []),
      ];
    case "PIX":
      return [
        { label: "Beneficiary name", value: deposit.beneficiaryName },
        { label: "PIX Key", value: deposit.pixKey },
      ].filter(({ value }) => value);
    case "PIX-BR":
      return [
        { label: "Beneficiary name", value: deposit.beneficiaryName },
        { label: "BR Code", value: deposit.brCode },
      ];
    case "ACH":
    case "WIRE":
      return [
        { label: "Beneficiary name", value: deposit.beneficiaryName },
        { label: "Beneficiary address", value: deposit.beneficiaryAddress },
        { label: "Account number", value: deposit.accountNumber },
        { label: "Routing number", value: deposit.routingNumber },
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

function refused(error: unknown) {
  return error instanceof APIError && (error.text === "route on hold" || error.text === "route in review");
}
