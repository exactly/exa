import React, { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";

import { Redirect, useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";

import { ScrollView, Separator, XStack, YStack } from "tamagui";

import { useForm, useStore } from "@tanstack/react-form";
import { useQuery } from "@tanstack/react-query";
import { nonEmpty, pipe, string } from "valibot";
import { formatUnits } from "viem";

import { marketUSDCAddress } from "@exactly/common/generated/chain";
import { WAD } from "@exactly/lib";

import MissingTransferSheet from "./MissingTransferSheet";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { ArrowLeftRight } from "../../generated/icons/ArrowLeftRight";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { Calendar } from "../../generated/icons/Calendar";
import { CircleDollarSign } from "../../generated/icons/CircleDollarSign";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import { Info } from "../../generated/icons/Info";
import { Percent } from "../../generated/icons/Percent";
import { TriangleAlert } from "../../generated/icons/TriangleAlert";
import { bridgeFee, bridgeFiatCurrencies, bridgeRails, getSymbol, pandaRails } from "../../utils/currencies";
import { presentArticle } from "../../utils/intercom";
import parseAmount from "../../utils/parseAmount";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import routeErrors from "../../utils/routeErrors";
import { APIError, getRampQuote } from "../../utils/server";
import useAsset from "../../utils/useAsset";
import useDraft from "../../utils/useDraft";
import useIsBusiness from "../../utils/useIsBusiness";
import AmountInput from "../shared/AmountInput";
import AssetLogo from "../shared/AssetLogo";
import Chip from "../shared/Chip";
import IconButton from "../shared/IconButton";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

const MINIMUM_USDC = 10;
const DELIVERY_TIME = "2 business days";

const PERCENT_CHIPS = [5, 25, 50, 75] as const;

function isFiatCurrency(value: string): value is (typeof bridgeFiatCurrencies)[number] {
  return (bridgeFiatCurrencies as readonly string[]).includes(value);
}

export default function SendAmount() {
  const business = useIsBusiness();
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const router = useRouter();
  const { currency, provider, contactId, amount: scannedAmount } = useLocalSearchParams();
  const currencyString = typeof currency === "string" ? currency : "";
  const contactString = typeof contactId === "string" ? contactId : "";
  const fiatCurrency = isFiatCurrency(currencyString) ? currencyString : undefined;
  const providerString = typeof provider === "string" ? provider : "";

  const { available } = useAsset(marketUSDCAddress);

  const {
    data: quote,
    error: quoteError,
    refetch: refetchQuote,
  } = useQuery({
    queryKey: [
      "ramp",
      "quote",
      "offramp",
      { currency: fiatCurrency, externalAccountId: contactString, provider: providerString },
    ],
    queryFn: () => {
      if (!fiatCurrency || !contactString) throw new Error("invalid params");
      if (providerString !== "panda") {
        return getRampQuote({
          provider: "bridge",
          direction: "off",
          currency: fiatCurrency,
          externalAccountId: contactString,
        });
      }
      if (fiatCurrency !== "USD" && fiatCurrency !== "MXN") throw new Error("invalid params");
      return getRampQuote({
        provider: "panda",
        direction: "off",
        currency: fiatCurrency,
        externalAccountId: contactString,
      });
    },
    enabled: !!fiatCurrency && !!contactString,
    meta: { events: ["ramp"] },
  });

  const missingTransfer = quoteError instanceof APIError && quoteError.text === "transfer not found";
  const replacedContact =
    providerString === "panda" && quoteError instanceof APIError && quoteError.text === "external account not found";
  useFocusEffect(
    useCallback(() => {
      if (!replacedContact) return;
      queryClient.invalidateQueries({ queryKey: ["ramp", "external-accounts"] }).catch(reportError);
      router.dismissTo({
        pathname: "/send-funds/recipients",
        params: { currency: currencyString, provider: providerString },
      });
    }, [currencyString, providerString, replacedContact, router]),
  );
  const routeError = quoteError instanceof APIError && quoteError.text ? routeErrors[quoteError.text] : undefined;
  const depositInfo = quote?.depositInfo[0];
  const rail = depositInfo && "rail" in depositInfo ? depositInfo.rail : undefined;
  const buy = quote?.quote?.buy;
  const rate = buy ? parseAmount(buy, 18) : undefined;
  const availableInTargetCurrency = rate ? (available * rate) / WAD : 0n;
  const symbol = getSymbol(currencyString);

  const restored = useDraft(`send-funds/send-amount/${contactString}`, (): string => amountValue);
  const form = useForm({
    defaultValues: { amount: restored ?? (typeof scannedAmount === "string" ? scannedAmount : "") },
    onSubmit: ({ value }) => {
      router.push({
        pathname: "/send-funds/review",
        params: { currency, provider, contactId, amount: value.amount },
      });
    },
  });

  const [focused, setFocused] = useState(false);
  const amountValue = useStore(form.store, ({ values }) => values.amount);
  const amountInTargetCurrency = parseAmount(amountValue);
  const usdcRequired = rate ? (amountInTargetCurrency * WAD + rate - 1n) / rate : 0n;
  const insufficient = usdcRequired > available;
  const belowMinimum = usdcRequired > 0n && usdcRequired < parseAmount(String(MINIMUM_USDC), 6);
  const hasError = insufficient || belowMinimum;
  const canContinue = !!rate && amountInTargetCurrency > 0n && !hasError && !quoteError;

  if (!fiatCurrency || !contactString || (providerString !== "bridge" && providerString !== "panda")) {
    return <Redirect href="/send-funds" />;
  }

  return (
    <SafeView fullScreen backgroundColor="backgroundMild" keyboard>
      <View gap="s5" fullScreen padded>
        <XStack gap="s3_5" justifyContent="space-between" alignItems="center">
          <IconButton
            icon={ArrowLeft}
            aria-label={t("Back")}
            onBack={() => {
              if (router.canGoBack()) router.back();
              else router.replace("/send-funds");
            }}
          />
          <IconButton
            icon={CircleHelp}
            aria-label={t("Help")}
            onPress={() => {
              presentArticle(business ? "18925774" : "8950801").catch(reportError);
            }}
          />
        </XStack>

        <ScrollView flex={1}>
          <YStack flex={1} gap="s5">
            <YStack gap="s2">
              <Text title3 emphasized primary>
                {t("How much do you want to send?")}
              </Text>
              <XStack gap="s2" alignItems="center">
                <Text footnote color="uiNeutralPlaceholder">
                  {t("Available: {{amount}} USDC", {
                    amount: Number(formatUnits(available, 6)).toLocaleString(language, {
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2,
                    }),
                  })}
                </Text>
                <Info size={14} color="uiNeutralPlaceholder" />
              </XStack>
            </YStack>

            <YStack
              backgroundColor="backgroundSoft"
              borderRadius="r3"
              paddingTop="s6"
              paddingBottom="s5"
              paddingHorizontal="s4"
              gap="s4"
              alignItems="center"
            >
              <form.Field name="amount" validators={{ onChange: pipe(string(), nonEmpty("empty amount")) }}>
                {({ state: { value }, handleChange }) => (
                  <YStack gap="s2" minWidth="60%" maxWidth="80%" alignSelf="center">
                    <XStack alignItems="baseline" gap="s2" justifyContent="center">
                      <Text title color={hasError ? "interactiveBaseErrorDefault" : "uiNeutralPlaceholder"}>
                        {symbol}
                      </Text>
                      <AmountInput
                        placeholder="0.00"
                        value={value}
                        decimals={2}
                        onChangeText={handleChange}
                        onFocus={() => {
                          setFocused(true);
                        }}
                        onBlur={() => {
                          setFocused(false);
                        }}
                        fontSize={34}
                        fontWeight="400"
                        letterSpacing={-0.2}
                        borderWidth={0}
                        backgroundColor="transparent"
                        textAlign="center"
                        color={hasError ? "interactiveBaseErrorDefault" : "uiNeutralPrimary"}
                        minWidth="s12"
                        paddingVertical="s1"
                      />
                    </XStack>
                    <Separator
                      height={1}
                      borderColor={hasError ? "borderErrorStrong" : focused ? "borderBrandStrong" : "borderNeutralSoft"}
                    />
                  </YStack>
                )}
              </form.Field>

              <XStack gap="s2" alignItems="center">
                <AssetLogo symbol="USDC" width={14} height={14} />
                <Text footnote color={hasError ? "uiErrorSecondary" : "uiNeutralPlaceholder"}>
                  ≈ {Number(formatUnits(usdcRequired, 6)).toFixed(2)} USDC
                </Text>
              </XStack>

              <XStack gap="s4" justifyContent="center" flexWrap="wrap" alignItems="center">
                {PERCENT_CHIPS.map((percent) => {
                  const chipAmount = (availableInTargetCurrency * BigInt(percent)) / 100n;
                  const chipValue = Number(formatUnits(chipAmount, 6)).toFixed(2);
                  const selected = amountValue === chipValue;
                  const danger = selected && percent === 75;
                  return (
                    <PercentChip
                      key={percent}
                      percent={percent}
                      selected={selected}
                      danger={danger}
                      onPress={() => {
                        form.setFieldValue("amount", chipValue);
                      }}
                    />
                  );
                })}
              </XStack>
            </YStack>

            {quoteError && !missingTransfer && !replacedContact ? (
              <XStack gap="s3" alignItems="center">
                <TriangleAlert size={16} color="uiErrorSecondary" />
                <Text secondary caption flex={1}>
                  {routeError ? t(routeError) : t("Couldn't load the exchange rate. Please try again.")}
                </Text>
                <Chip
                  icon={null}
                  label={t("Retry")}
                  selected={false}
                  onPress={() => {
                    refetchQuote().catch(reportError);
                  }}
                />
              </XStack>
            ) : hasError ? (
              <XStack gap="s3" alignItems="center">
                <TriangleAlert size={16} color="uiErrorSecondary" />
                <Text secondary caption flex={1}>
                  {insufficient
                    ? t("You don't have enough USDC for this amount.")
                    : t("Minimum amount is {{minimum}} USDC.", { minimum: MINIMUM_USDC })}
                </Text>
              </XStack>
            ) : null}
          </YStack>
        </ScrollView>

        <YStack paddingTop="s4" borderTopWidth={1} borderTopColor="borderNeutralSoft" gap="s3">
          <SummaryRow
            icon={<CircleDollarSign size={16} color="uiNeutralPlaceholder" />}
            label={t("Minimum amount")}
            value={`${MINIMUM_USDC} USDC`}
          />
          <SummaryRow
            icon={<Calendar size={16} color="uiNeutralPlaceholder" />}
            label={t("Delivery time")}
            value={t(
              rail
                ? (providerString === "panda" ? pandaRails : bridgeRails)[rail].time
                : currencyString === "BRL"
                  ? "Instant"
                  : DELIVERY_TIME,
            )}
          />
          <SummaryRow
            icon={<ArrowLeftRight size={16} color="uiNeutralPlaceholder" />}
            label={t("Exchange rate")}
            value={rate ? `1 ${currencyString} = ${Number(formatUnits((WAD * WAD) / rate, 18)).toFixed(2)} USDC` : "—"}
          />
          <SummaryRow
            icon={<Percent size={16} color="uiNeutralPlaceholder" />}
            label={t(providerString === "panda" ? "Transfer fee" : "Bridge transfer fee")}
            value={
              <>
                {providerString !== "panda" && (
                  <>
                    <Text emphasized strikeThrough color="uiNeutralSecondary">
                      {rail ? bridgeRails[rail].fee : bridgeFee(currencyString)}
                    </Text>{" "}
                  </>
                )}
                <Text emphasized color="uiSuccessSecondary">
                  {t("Free")}
                </Text>
              </>
            }
          />
        </YStack>

        <Button
          primary
          disabled={!canContinue}
          onPress={() => {
            form.handleSubmit().catch(reportError);
          }}
        >
          <Button.Text>{t("Continue")}</Button.Text>
          <Button.Icon>
            <ArrowRight />
          </Button.Icon>
        </Button>
      </View>

      <MissingTransferSheet
        open={missingTransfer}
        contactId={contactString}
        currency={currencyString}
        provider={providerString}
      />
    </SafeView>
  );
}

function PercentChip({
  percent,
  selected,
  danger,
  onPress,
}: {
  danger: boolean;
  onPress: () => void;
  percent: number;
  selected: boolean;
}) {
  return (
    <View
      borderWidth={1}
      borderColor={selected ? (danger ? "borderErrorStrong" : "borderBrandStrong") : "borderNeutralSoft"}
      backgroundColor={
        selected ? (danger ? "interactiveBaseErrorSoftDefault" : "interactiveBaseBrandSoftDefault") : "backgroundMild"
      }
      borderRadius="r_0"
      paddingHorizontal="s4"
      paddingVertical="s2"
      cursor="pointer"
      onPress={onPress}
    >
      <Text
        footnote
        color={selected ? (danger ? "interactiveOnBaseErrorSoft" : "interactiveOnBaseBrandSoft") : "uiNeutralSecondary"}
      >
        {percent}%
      </Text>
    </View>
  );
}

function SummaryRow({ icon, label, value }: { icon: React.ReactNode; label: string; value: React.ReactNode }) {
  return (
    <XStack alignItems="center" gap="s2">
      {icon}
      <Text footnote color="uiNeutralPlaceholder">
        {label} <Text emphasized>{value}</Text>
      </Text>
    </XStack>
  );
}
