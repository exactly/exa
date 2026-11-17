import React from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";

import { getTokens, Separator, XStack, YStack } from "tamagui";

import { queryOptions, useQuery } from "@tanstack/react-query";
import { getName, registerLocale } from "i18n-iso-countries/index";
import en from "i18n-iso-countries/langs/en.json";
import es from "i18n-iso-countries/langs/es.json";
import pt from "i18n-iso-countries/langs/pt.json";

import ARS from "../../assets/images/flag-ars.svg";
import BRL from "../../assets/images/flag-brl.svg";
import reportError from "../../utils/reportError";
import { getPayAvailability, getPayQuotes } from "../../utils/server";
import ModalSheet from "../shared/ModalSheet";
import Skeleton from "../shared/Skeleton";
import Text from "../shared/Text";

registerLocale(en);
registerLocale(es);
registerLocale(pt);

export default function RateSheet({ onClose, open }: { onClose: () => void; open: boolean }) {
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const {
    data: quotes,
    isPending,
    isError,
    isFetching,
    isStale,
    refetch,
  } = useQuery({
    ...quotesOptions,
    staleTime: 60_000,
    enabled: open,
    refetchInterval: 30_000,
  });
  const { data: availability, isPending: loading } = useQuery({ ...availabilityOptions, enabled: open });
  const currencies = availability?.currencies ?? [];
  return (
    <ModalSheet open={open} onClose={onClose} disableDrag>
      <YStack gap="s7" borderTopLeftRadius="r5" borderTopRightRadius="r5" backgroundColor="backgroundSoft">
        <YStack gap="s4" paddingTop="s5" paddingHorizontal="s5">
          <Text emphasized headline>
            {t("QR payments exchange rate")}
          </Text>
          <Text subHeadline secondary>
            {t("Rates are an estimate. You'll see the current rate before you confirm the payment.")}
          </Text>
        </YStack>
        <YStack paddingHorizontal="s5">
          {loading && <RateRow currency="" name="" loading separated={false} />}
          {currencies.map((currency, index) => (
            <RateRow
              key={currency}
              currency={currency}
              name={getName(currency.slice(0, 2), language.split("-")[0] ?? "en") ?? currency}
              rate={quotes?.[currency]}
              loading={isPending}
              separated={index > 0}
            />
          ))}
          {quotes && !isStale && currencies.some((currency) => Number(quotes[currency]) > 0) && (
            <Text caption secondary paddingTop="s4">
              {t("Rates were updated in the last minute.")}
            </Text>
          )}
          {(isError || (!isPending && currencies.some((currency) => !(Number(quotes[currency]) > 0)))) && (
            <XStack justifyContent="space-between" alignItems="center" gap="s3" paddingTop="s4">
              <Text caption secondary flex={1}>
                {t("We can’t get a quote right now. Try again in a moment.")}
              </Text>
              <Pressable
                disabled={isFetching}
                onPress={() => {
                  refetch().catch(reportError);
                }}
              >
                <Text emphasized footnote color="interactiveBaseBrandDefault">
                  {t("Try again")}
                </Text>
              </Pressable>
            </XStack>
          )}
        </YStack>
        <Pressable onPress={onClose}>
          <Text emphasized footnote color="interactiveBaseBrandDefault" alignSelf="center">
            {t("Close")}
          </Text>
        </Pressable>
      </YStack>
    </ModalSheet>
  );
}

function RateRow({
  currency,
  loading,
  name,
  rate,
  separated,
}: {
  currency: string;
  loading: boolean;
  name: string;
  rate?: string;
  separated: boolean;
}) {
  const {
    i18n: { language },
  } = useTranslation();
  return (
    <YStack>
      {separated && <Separator borderColor="borderNeutralSoft" marginVertical="s4_5" />}
      <XStack justifyContent="space-between" alignItems="center" gap="s3">
        <XStack alignItems="center" gap="s3">
          <Text title2>{flag(currency)}</Text>
          <Text subHeadline primary>
            {name}
          </Text>
        </XStack>
        {loading ? (
          <Skeleton width={getTokens().space.s12.val} height={getTokens().space.s4.val} />
        ) : (
          <Text callout primary>
            {rate && Number(rate) > 0 ? format(rate, currency, language) : "—"}
          </Text>
        )}
      </XStack>
    </YStack>
  );
}

export function Flag({ currency, size }: { currency: string; size: number }) {
  const Image = currency === "ARS" ? ARS : currency === "BRL" ? BRL : undefined;
  return Image ? <Image width={size} height={size} /> : null;
}

export function flag(currency: string) {
  return String.fromCodePoint(...[...currency.slice(0, 2)].map((letter) => 0x1f1a5 + letter.charCodeAt(0)));
}

export const availabilityOptions = queryOptions({
  queryKey: ["ramp", "pay", "available"],
  queryFn: getPayAvailability,
  staleTime: 60_000,
});

export const quotesOptions = queryOptions({
  queryKey: ["ramp", "pay", "quotes"],
  queryFn: getPayQuotes,
  staleTime: 30_000,
});

export function format(rate: string, currency: string, language: string) {
  return `1 USDC = ${Number(rate).toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}
