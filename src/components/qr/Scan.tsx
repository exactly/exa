import React, { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { donateIntentAsync } from "expo-app-intents";
import { useFocusEffect, useRouter } from "expo-router";

import { getTokens, XStack, YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import Flag from "./Flag";
import RateSheet, { availabilityOptions, countryName } from "./RateSheet";
import { ChevronRight } from "../../generated/icons/ChevronRight";
import fundingExit, { returnAfterFunding } from "../../utils/fundingExit";
import reportError from "../../utils/reportError";
import scannedReceiver from "../../utils/scannedReceiver";
import useBack from "../../utils/useBack";
import usePose from "../../utils/usePose";
import useTimeZone from "../../utils/useTimeZone";
import Scanner from "../send-funds/Scanner";
import Text from "../shared/Text";
import View from "../shared/View";

export default function Scan() {
  const router = useRouter();
  const back = useBack();
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const duo = usePose() !== undefined;
  const [invalid, setInvalid] = useState(false);
  const [rates, setRates] = useState(false);
  const timeZone = useTimeZone();
  const { data: pay } = useQuery(availabilityOptions(timeZone));
  const currencies = pay?.currencies ?? [];

  useEffect(() => {
    donateIntentAsync("payWithQR").catch(reportError);
  }, []);

  useEffect(() => {
    if (duo) return () => returnAfterFunding();
  }, [duo]);

  useFocusEffect(
    useCallback(() => {
      const payment = fundingExit();
      if (duo && payment) router.navigate(payment);
    }, [duo, router]),
  );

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
          back(() => {
            router.replace("/(main)/(home)");
          });
        }}
        onScan={(data) => {
          const scanned = scannedReceiver(data);
          if (scanned) {
            router.replace({ pathname: "/send-funds/receiver", params: scanned });
            return true;
          }
          if (data.trim()) {
            router.navigate({ pathname: "/qr/pay", params: { qr: data } });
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
              {currencies.slice(0, 5).map((currency, index) => (
                <View key={currency} marginLeft={index === 0 ? 0 : -getTokens().space.s6.val / 4} zIndex={6 - index}>
                  <Flag currency={currency} size={getTokens().space.s6.val} />
                </View>
              ))}
              {currencies.length > 5 && (
                <View
                  width="s6"
                  height="s6"
                  marginLeft={-getTokens().space.s6.val / 4}
                  borderRadius="r_0"
                  backgroundColor="grayscaleLight2"
                  alignItems="center"
                  justifyContent="center"
                >
                  <Text caption emphasized color="grayscaleLight12">
                    {`+${currencies.length - 5}`}
                  </Text>
                </View>
              )}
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
