import React, { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { donateIntentAsync } from "expo-app-intents";
import { useFocusEffect, useRouter } from "expo-router";

import { getTokens, XStack, YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import RateSheet, { availabilityOptions, flag } from "./RateSheet";
import { ChevronRight } from "../../generated/icons/ChevronRight";
import fundingExit, { returnAfterFunding } from "../../utils/fundingExit";
import reportError from "../../utils/reportError";
import scannedReceiver from "../../utils/scannedReceiver";
import usePose from "../../utils/usePose";
import useTimeZone from "../../utils/useTimeZone";
import Scanner, { ScanError } from "../send-funds/Scanner";
import Text from "../shared/Text";
import View from "../shared/View";

export default function Scan() {
  const router = useRouter();
  const { t } = useTranslation();
  const duo = usePose() !== undefined;
  const [invalid, setInvalid] = useState(false);
  const [rates, setRates] = useState(false);
  const timeZone = useTimeZone();
  const { data: pay } = useQuery(availabilityOptions(timeZone));
  const flags = pay?.currencies.map((currency) => flag(currency)).join("") ?? "";

  useEffect(() => {
    donateIntentAsync("payWithQR").catch(reportError);
  }, []);

  useEffect(() => {
    if (duo) return () => returnAfterFunding();
  }, [duo]);

  useFocusEffect(
    useCallback(() => {
      const payment = fundingExit();
      if (duo && payment) router.push(payment);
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
        <YStack alignItems="center" gap="s4">
          {invalid && <ScanError>{t("This QR code isn't supported yet. Try another one.")}</ScanError>}
          <XStack
            role="button"
            tabIndex={0}
            aria-label={t("Pay with QR at stores in {{flags}}", { flags })}
            alignItems="center"
            gap="s2"
            paddingVertical="s4"
            paddingHorizontal="s5"
            borderRadius="r_0"
            backgroundColor="grayscaleLight11"
            cursor="pointer"
            opacity="1 press:0.7"
            onPress={() => {
              setRates(true);
            }}
          >
            <Text footnote emphasized color="grayscaleLight1">
              {t("Pay with QR at stores in {{flags}}", { flags })}
            </Text>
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
