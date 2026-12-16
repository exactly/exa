import React, { useRef } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";

import {
  getTokens,
  Separator,
  useWindowDimensions,
  XStack,
  YStack,
  type ScrollView as TamaguiScrollView,
} from "tamagui";

import { queryOptions, useQuery } from "@tanstack/react-query";
import { getName, registerLocale } from "i18n-iso-countries/index";
import en from "i18n-iso-countries/langs/en.json";
import es from "i18n-iso-countries/langs/es.json";
import pt from "i18n-iso-countries/langs/pt.json";

import Flag from "./Flag";
import reportError from "../../utils/reportError";
import { getPayAvailability, getPayQuotes } from "../../utils/server";
import useTimeZone from "../../utils/useTimeZone";
import ModalSheet, { Header, Inset, ScrollView } from "../shared/ModalSheet";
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
  const timeZone = useTimeZone();
  const scrollRef = useRef<TamaguiScrollView>(null);
  const { data: availability, isPending: loading } = useQuery({ ...availabilityOptions(timeZone), enabled: open });
  const currencies = availability?.currencies ?? [];
  const {
    data: quotes,
    isPending,
    isError,
    isFetching,
    isStale,
    refetch,
  } = useQuery({
    ...quotesOptions(currencies),
    staleTime: 60_000,
    enabled: open && currencies.length > 0,
    refetchInterval: 30_000,
  });
  return (
    <ModalSheet open={open} onClose={onClose} scrollsUnderInset>
      <YStack flexShrink={1} backgroundColor="backgroundSoft" maxHeight={useWindowDimensions().height * 0.8}>
        <Header paddingTop="s5" paddingHorizontal="s5" paddingBottom="s4">
          <Text emphasized headline>
            {t("QR payments exchange rate")}
          </Text>
        </Header>
        <ScrollView
          ref={scrollRef}
          persistentScrollbar
          onContentSizeChange={() => scrollRef.current?.flashScrollIndicators()}
        >
          <YStack paddingHorizontal="s5">
            <Text subHeadline secondary paddingBottom="s7">
              {t("Rates are an estimate. You'll see the current rate before you confirm the payment.")}
            </Text>
            {loading && <RateRow currency="" name="" loading separated={false} />}
            {currencies.map((currency, index) => (
              <RateRow
                key={currency}
                currency={currency}
                name={countryName(currency, language)}
                rate={quotes?.rates[currency]}
                loading={isPending}
                separated={index > 0}
              />
            ))}
            {quotes && !isStale && currencies.some((currency) => Number(quotes.rates[currency]) > 0) && (
              <Text caption secondary paddingTop="s4">
                {t("Rates were updated in the last minute.")}
              </Text>
            )}
            {(isError || (!isPending && currencies.some((currency) => !(Number(quotes.rates[currency]) > 0)))) && (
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
        </ScrollView>
        <Pressable onPress={onClose}>
          <Text emphasized footnote color="interactiveBaseBrandDefault" alignSelf="center" paddingTop="s7">
            {t("Close")}
          </Text>
        </Pressable>
        <Inset />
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
          {currency ? (
            <Flag currency={currency} size={getTokens().space.s5.val} />
          ) : (
            <Skeleton width={getTokens().space.s5.val} height={getTokens().space.s5.val} radius="round" />
          )}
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

export function countryName(currency: string, language: string) {
  const code = currency.slice(0, 2);
  return getName(code, language.split("-")[0] ?? "en") ?? getName(code, "en") ?? currency;
}

export function availabilityOptions(timeZone: null | string) {
  return queryOptions({
    queryKey: ["ramp", "pay", "available", timeZone],
    queryFn: getPayAvailability,
    staleTime: 60_000,
    meta: { events: ["kyc", "ramp"] },
  });
}

export function quotesOptions(currencies: Awaited<ReturnType<typeof getPayAvailability>>["currencies"] = []) {
  return queryOptions({
    queryKey: ["ramp", "pay", "quotes", currencies],
    queryFn: () => getPayQuotes(currencies),
    staleTime: 30_000,
    enabled: currencies.length > 0,
  });
}

export function format(rate: string, currency: string, language: string) {
  return `1 USDC = ${Number(rate).toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}
