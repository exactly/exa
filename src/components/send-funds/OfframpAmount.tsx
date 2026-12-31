import React, { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { InputAccessoryView, Keyboard, Platform } from "react-native";

import { Redirect, useLocalSearchParams, useRouter } from "expo-router";

import { getTokens, ScrollView, XStack, YStack, type TamaguiElement } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import { chains } from "@exactly/common/generated/chain";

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
  isKey,
  offrampCurrency,
  reach,
  usdcFor,
  useOfframpOffered,
  useOfframpQuote,
  useOfframpRecipient,
  useOfframpTo,
  useRetainedOrder,
  type OfframpAttempt,
} from "../../utils/offramp";
import parseAmount from "../../utils/parseAmount";
import reportError from "../../utils/reportError";
import useAccount from "../../utils/useAccount";
import useAsset from "../../utils/useAsset";
import useBack from "../../utils/useBack";
import useDraft from "../../utils/useDraft";
import exa from "../../utils/wagmi/exa";
import MantecaDisclaimer from "../add-funds/MantecaDisclaimer";
import AmountField from "../shared/AmountField";
import AssetLogo from "../shared/AssetLogo";
import Countdown from "../shared/Countdown";
import IconButton from "../shared/IconButton";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

export default function OfframpAmount() {
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const router = useRouter();
  const back = useBack();
  const inputRef = useRef<TamaguiElement>(null);
  const accessoryId = useId();
  const { currency: currencyParameter, amount: amountParameter } = useLocalSearchParams();
  const currency = offrampCurrency(currencyParameter);
  const restored = useDraft(
    "send-funds/offramp-amount",
    (): AmountDraft => ({ currency: currency ?? "", to, amount, attempt }),
  );
  const to = useOfframpTo(restored?.to);
  const { name, refused, failed: recipientFailed, retry: retryRecipient } = useOfframpRecipient(to, currency);
  const { address } = useAccount({ config: exa });
  const { offered } = useOfframpOffered(currency);
  const { rate, minimum, chainId, error: quoteError, refreshAt, retry: retryQuote } = useOfframpQuote(currency);
  const contracts = chainId === undefined ? undefined : chains.get(chainId);
  const { available, markets } = useAsset(contracts?.marketUSDC, chainId);
  const minimumFiat = fiatFor(minimum, rate);

  const same = restored?.to === to && restored.currency === currency;
  const [amount, setAmount] = useState(() =>
    same ? restored.amount : typeof amountParameter === "string" ? amountParameter : "",
  );
  const fiat = parseAmount(amount);
  const { data: attempt } = useQuery<OfframpAttempt>({
    queryKey: ["offramp", "attempt", address, currency, to, String(fiat)],
    initialData: () => (same && parseAmount(restored.amount) === fiat ? restored.attempt : undefined),
  });
  const order = useRetainedOrder(attempt?.order);
  const shownRate = order ? parseAmount(order.price, 18) : rate;
  const usdc = order ? BigInt(order.amount) : usdcFor(fiat, rate);
  const insufficient = !!contracts && !!markets && usdc > available;
  const hasError = insufficient || (!order && usdc > 0n && minimum !== undefined && usdc < minimum);

  if (!currency || !isKey(to, currency) || refused || offered === false) {
    return <Redirect href="/send-funds" />;
  }

  const entered = fiat > 0n;
  const until = order ? order.expireAt - reach : quoteError ? undefined : refreshAt;

  return (
    <SafeView fullScreen keyboard backgroundColor="backgroundMild">
      <View gap="s4_5" fullScreen padded>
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

        <ScrollView flex={1} contentContainerStyle={{ flexGrow: 1, gap: "s4_5" }} keyboardShouldPersistTaps="handled">
          <YStack flex={1} gap="s6" justifyContent="center" alignItems="center">
            <AmountField
              ref={inputRef}
              aria-label={t("Amount")}
              symbol={currency}
              gap="s3"
              value={amount}
              decimals={2}
              onChangeText={setAmount}
              enterKeyHint="done"
              inputAccessoryViewID={accessoryId}
              color={hasError ? "uiErrorSecondary" : entered ? "uiNeutralPrimary" : "uiNeutralPlaceholder"}
            />
            {Platform.OS === "ios" && (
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
            <XStack gap="s3" alignItems="center">
              <AssetLogo symbol="USDC" width={getTokens().iconSize.md.val} height={getTokens().iconSize.md.val} />
              <Text title3 color={hasError ? "uiErrorSecondary" : "uiNeutralSecondary"}>
                {`${format(usdc, language)} USDC`}
              </Text>
            </XStack>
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
                  {t("From")}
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
                <Text caption color={insufficient ? "uiErrorSecondary" : "uiNeutralPrimary"}>
                  {contracts && markets ? `${format(available, language)} USDC` : "— USDC"}
                </Text>
              </XStack>
            </YStack>
          </YStack>
          <XStack
            gap="s3_5"
            alignItems="center"
            padding="s4_5"
            borderRadius="r3"
            borderWidth={1}
            borderColor="borderNeutralSoft"
          >
            <Text emphasized subHeadline primary flex={1}>
              {shownRate
                ? `${currency} ${formatFiat(shownRate, language, 18)} ≈ USDC 1`
                : t("Exchange rate unavailable")}
            </Text>
            {until !== undefined && (
              <XStack gap="s2" alignItems="center">
                <Clock size={getTokens().iconSize.xs.val} color="uiNeutralSecondary" />
                <Countdown until={until} />
              </XStack>
            )}
          </XStack>
          <YStack gap="s3_5">
            <XStack gap="s4" alignItems="center">
              <Banknote size={getTokens().size.s4.val} color="uiNeutralPrimary" />
              <Text caption2 color="uiNeutralPlaceholder" flex={1}>
                {`${t("Amounts")} `}
                <Text secondary caption2>
                  {`${t("Min")} ${currency} ${minimumFiat === undefined ? "—" : formatFiat(minimumFiat, language)}`}
                </Text>
              </Text>
            </XStack>
            <MantecaDisclaimer brief />
          </YStack>
        </ScrollView>

        {recipientFailed ? (
          <Retry message={t("Couldn't load the account holder.")} onRetry={retryRecipient} />
        ) : quoteError && !order ? (
          <Retry message={t("Couldn't load the exchange rate.")} onRetry={retryQuote} />
        ) : hasError ? (
          <XStack gap="s3" alignItems="center">
            <TriangleAlert size={getTokens().size.s4.val} color="uiErrorSecondary" />
            <Text secondary caption flex={1}>
              {insufficient
                ? t("You don't have enough USDC for this amount.")
                : t("Minimum amount is {{minimum}}.", {
                    minimum: `${currency} ${minimumFiat === undefined ? "—" : formatFiat(minimumFiat, language)}`,
                  })}
            </Text>
          </XStack>
        ) : null}

        <Button
          primary
          disabled={!name || !shownRate || !entered || hasError || (!order && !!quoteError)}
          onPress={() => {
            router.navigate({ pathname: "/send-funds/offramp-review", params: { currency, amount } });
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

type AmountDraft = { amount: string; attempt?: OfframpAttempt; currency: string; to: string };
