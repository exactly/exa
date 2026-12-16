import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { useRouter } from "expo-router";

import { getTokens, useWindowDimensions, XStack, YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import Flag from "./Flag";
import RateSheet, { availabilityOptions, countryName } from "./RateSheet";
import { ChevronRight } from "../../generated/icons/ChevronRight";
import scannedReceiver from "../../utils/scannedReceiver";
import useTimeZone from "../../utils/useTimeZone";
import Scanner from "../send-funds/Scanner";
import Text from "../shared/Text";
import View from "../shared/View";

export default function Scan() {
  const router = useRouter();
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const [invalid, setInvalid] = useState(false);
  const [rates, setRates] = useState(false);
  const timeZone = useTimeZone();
  const { width } = useWindowDimensions();
  const { data: pay } = useQuery(availabilityOptions(timeZone));
  const currencies = pay?.currencies ?? [];

  useEffect(() => {
    if (!invalid) return;
    const timer = setTimeout(() => setInvalid(false), 2000);
    return () => clearTimeout(timer);
  }, [invalid]);

  return (
    <View fullScreen position="relative" backgroundColor="backgroundSoft">
      <Scanner
        error={invalid ? t("This QR code isn't supported yet. Try another one.") : undefined}
        paused={rates}
        onClose={() => {
          if (router.canGoBack()) router.back();
          else router.replace("/(main)/(home)");
        }}
        onScan={(data) => {
          const scanned = scannedReceiver(data);
          if (scanned) {
            router.replace({ pathname: "/send-funds/receiver", params: scanned });
            return true;
          }
          if (data.trim()) {
            router.push({ pathname: "/qr/pay", params: { qr: data } });
            return true;
          }
          setInvalid(true);
          return false;
        }}
      >
        <YStack
          role="button"
          tabIndex={0}
          aria-label={t("Pay with QR at stores in {{countries}}", {
            countries: currencies.map((currency) => countryName(currency, language)).join(", "),
          })}
          alignItems="center"
          gap="s3_5"
          cursor="pointer"
          opacity="1 press:0.7"
          onPress={() => {
            setRates(true);
          }}
        >
          <Text footnote emphasized color="grayscaleLight1">
            {t("Scan a QR to pay at stores in")}
          </Text>
          <XStack
            alignItems="center"
            gap="s3"
            paddingVertical="s3"
            paddingLeft="s3"
            paddingRight="s4"
            borderRadius="r_0"
            backgroundColor="grayscaleLight11"
          >
            <XStack alignItems="center">
              {currencies.map((currency, index) => (
                <View
                  key={currency}
                  marginLeft={
                    index === 0
                      ? 0
                      : -Math.max(
                          getTokens().space.s6.val / 4,
                          getTokens().space.s6.val -
                            (width -
                              2 * getTokens().space.s5.val -
                              2 * getTokens().space.s3.val -
                              getTokens().space.s4.val -
                              getTokens().iconSize.md.val -
                              getTokens().space.s6.val) /
                              (currencies.length - 1),
                        )
                  }
                  zIndex={currencies.length - index}
                >
                  <Flag currency={currency} size={getTokens().space.s6.val} />
                </View>
              ))}
            </XStack>
            <ChevronRight size={getTokens().iconSize.md.val} color={getTokens().color.grayscaleLight1.val} />
          </XStack>
        </YStack>
      </Scanner>
      <RateSheet
        open={rates}
        onClose={() => {
          setRates(false);
        }}
      />
    </View>
  );
}
