import React, { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { InputAccessoryView, Keyboard, Platform } from "react-native";

import { Redirect, useLocalSearchParams, useRouter } from "expo-router";

import { ScrollView, XStack, YStack, type TamaguiElement } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import { marketUSDCAddress } from "@exactly/common/generated/chain";

import Retry from "./Retry";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { Banknote } from "../../generated/icons/Banknote";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import { Clock } from "../../generated/icons/Clock";
import { TriangleAlert } from "../../generated/icons/TriangleAlert";
import { presentArticle } from "../../utils/intercom";
import {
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
} from "../../utils/offramp";
import parseAmount from "../../utils/parseAmount";
import reportError from "../../utils/reportError";
import useAsset from "../../utils/useAsset";
import useDraft from "../../utils/useDraft";
import MantecaDisclaimer from "../add-funds/MantecaDisclaimer";
import AmountInput from "../shared/AmountInput";
import AssetLogo from "../shared/AssetLogo";
import Countdown from "../shared/Countdown";
import IconButton from "../shared/IconButton";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

export default function CashOutAmount() {
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const router = useRouter();
  const { currency: currencyParameter, amount: amountParameter } = useLocalSearchParams();
  const currency = offrampCurrency(currencyParameter);
  const restored = useDraft(
    "send-funds/cash-out-amount",
    (): AmountDraft => ({ currency: currency ?? "", destination, amount, attempt }),
  );
  const destination = useCashOutDestination(restored?.destination);
  const { name, refused, failed: holderFailed, retry: retryHolder } = useOfframpHolder(destination, currency);
  const { available } = useAsset(marketUSDCAddress);
  const { rate, minimum, error: quoteError, refreshAt, retry: retryQuote } = useOfframpQuote(currency);
  const minimumFiat = fiatFor(minimum, rate);

  const same = restored?.destination === destination && restored.currency === currency;
  const [amount, setAmount] = useState(() =>
    same ? restored.amount : typeof amountParameter === "string" ? amountParameter : "",
  );
  const fiat = parseAmount(amount);
  const { data: attempt } = useQuery<OfframpAttempt>({
    queryKey: ["offramp", "attempt", currency, destination, String(fiat)],
    initialData: () => (same && parseAmount(restored.amount) === fiat ? restored.attempt : undefined),
  });
  const accessoryId = useId();
  const inputRef = useRef<null | TamaguiElement>(null);
  const [room, setRoom] = useState(0);
  const [digits, setDigits] = useState(0);
  const [unit, setUnit] = useState(0);
  const order = useRetainedOrder(attempt?.order);
  const reach = useReach();
  const shownRate = order ? parseAmount(order.price, 18) : rate;
  const usdc = order ? BigInt(order.amount) : usdcFor(fiat, rate);
  const insufficient = usdc > available;
  const hasError = insufficient || (!order && usdc > 0n && minimum !== undefined && usdc < minimum);

  if (!currency || !isDestination(destination, currency) || refused) {
    return <Redirect href="/send-funds" />;
  }

  const entered = fiat > 0n;
  const amountColor = hasError ? "uiErrorSecondary" : entered ? "uiNeutralPrimary" : "uiNeutralPlaceholder";
  const amountSize =
    room && digits ? Math.min(56, Math.max(20, Math.floor((probe * room * 0.9) / (digits + unit)))) : 56;
  const until = order ? order.expireAt - reach : quoteError ? undefined : refreshAt;

  return (
    <SafeView fullScreen backgroundColor="backgroundMild">
      <View gap="s4_5" fullScreen padded>
        <XStack gap="s3_5" justifyContent="space-between" alignItems="center">
          <IconButton
            icon={ArrowLeft}
            aria-label={t("Back")}
            onBack={() => {
              if (router.canGoBack()) router.back();
              else router.replace({ pathname: "/send-funds/destination", params: { currency } });
            }}
          />
          <Text subHeadline color="uiNeutralSecondary" flexShrink={1} numberOfLines={1} textAlign="center">
            {t("Send")} /{" "}
            <Text emphasized subHeadline primary>
              {name ? t("{{currency}} to {{name}}", { currency, name }) : currency}
            </Text>
          </Text>
          <IconButton
            icon={CircleHelp}
            aria-label={t("Help")}
            onPress={() => {
              presentArticle("8950801").catch(reportError);
            }}
          />
        </XStack>

        <ScrollView
          flex={1}
          contentContainerStyle={{ flexGrow: 1 }}
          onLayout={({ nativeEvent }) => {
            setRoom(nativeEvent.layout.width);
          }}
        >
          <YStack flex={1} gap="s6" justifyContent="center" alignItems="center">
            <Text
              aria-hidden
              position="absolute"
              opacity={0}
              fontSize={probe}
              numberOfLines={1}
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
              {`${currency} `}
            </Text>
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
              <Text fontSize={amountSize} lineHeight="64px" color={amountColor}>
                {currency}
              </Text>
              <AmountInput
                ref={inputRef}
                aria-label={t("Amount")}
                placeholder="0"
                value={amount}
                decimals={2}
                onChangeText={setAmount}
                enterKeyHint="done"
                inputAccessoryViewID={accessoryId}
                fontSize={amountSize}
                width={Platform.OS === "web" || !amount ? (digits * amountSize) / probe : undefined}
                height="s9"
                paddingVertical="s0"
                paddingHorizontal={Platform.OS === "web" || !amount ? "s0" : "s2"}
                borderWidth={0}
                backgroundColor="transparent"
                textAlign="center"
                maxWidth="100%"
                color={amountColor}
                placeholderTextColor="uiNeutralPlaceholder"
              />
              {Platform.OS === "ios" && (
                <InputAccessoryView nativeID={accessoryId}>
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
            <XStack gap="s3" alignItems="center">
              <AssetLogo symbol="USDC" width={20} height={20} />
              <Text title3 color={hasError ? "uiErrorSecondary" : "uiNeutralSecondary"}>
                {`${format(usdc, language)} USDC`}
              </Text>
            </XStack>
          </YStack>
        </ScrollView>

        <XStack
          gap="s3_5"
          alignItems="center"
          padding="s4_5"
          borderRadius="r3"
          borderWidth={1}
          borderColor="borderNeutralSoft"
        >
          <Text emphasized subHeadline primary flex={1}>
            {shownRate ? `${currency} ${formatFiat(shownRate, language, 18)} = USDC 1` : t("Exchange rate unavailable")}
          </Text>
          {until !== undefined && (
            <XStack gap="s2" alignItems="center">
              <Clock size={12} color="uiNeutralSecondary" />
              <Countdown until={until} />
            </XStack>
          )}
        </XStack>

        {holderFailed ? (
          <Retry message={t("Couldn't load the account holder.")} onRetry={retryHolder} />
        ) : quoteError && !order ? (
          <Retry message={t("Couldn't load the exchange rate.")} onRetry={retryQuote} />
        ) : hasError ? (
          <XStack gap="s3" alignItems="center">
            <TriangleAlert size={16} color="uiErrorSecondary" />
            <Text secondary caption flex={1}>
              {insufficient
                ? t("You don't have enough USDC for this amount.")
                : t("Minimum amount is {{minimum}}.", {
                    minimum: `${currency} ${minimumFiat === undefined ? "—" : formatFiat(minimumFiat, language)}`,
                  })}
            </Text>
          </XStack>
        ) : null}

        <YStack gap="s3_5">
          <XStack gap="s4" alignItems="center">
            <Banknote size={16} color="uiNeutralPrimary" />
            <Text caption2 color="uiNeutralPlaceholder" flex={1}>
              {`${t("Amounts")} `}
              <Text secondary caption2>
                {`${t("Min")} ${currency} ${minimumFiat === undefined ? "—" : formatFiat(minimumFiat, language)}`}
              </Text>
            </Text>
          </XStack>
          <MantecaDisclaimer brief />
        </YStack>

        <Button
          primary
          disabled={!name || !shownRate || !entered || hasError || (!order && !!quoteError)}
          onPress={() => {
            router.push({ pathname: "/send-funds/cash-out-review", params: { currency, amount } });
          }}
        >
          <Button.Text>{entered ? t("Continue") : t("Enter amount")}</Button.Text>
          <Button.Icon>
            <ArrowRight />
          </Button.Icon>
        </Button>
      </View>
    </SafeView>
  );
}

const probe = 12;

type AmountDraft = { amount: string; attempt?: OfframpAttempt; currency: string; destination: string };
