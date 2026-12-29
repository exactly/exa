import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";

import { XStack, YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import reportError from "../../utils/reportError";
import { isUnavailable } from "../../utils/server";
import useConceal from "../../utils/useConceal";
import ModalSheet, { Inset, ScrollView } from "../shared/ModalSheet";
import SafeView from "../shared/SafeView";
import Skeleton from "../shared/Skeleton";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

import type { CardWithPIN } from "../../utils/server";

export default function CardPIN({
  open,
  onClose,
  onUnavailable,
}: {
  onClose: () => void;
  onUnavailable: () => void;
  open: boolean;
}) {
  const { t } = useTranslation();
  const {
    data: card,
    isPending,
    isFetching,
    error,
    refetch,
  } = useQuery<CardWithPIN>({ queryKey: ["card", "pin"], enabled: open });
  const unavailable = isUnavailable(error);
  useEffect(() => {
    if (open && unavailable && !isFetching) onUnavailable();
  }, [open, unavailable, isFetching, onUnavailable]);
  useConceal(open, onClose);
  return (
    <ModalSheet open={open} onClose={onClose} backgroundColor="backgroundMild" scrollsUnderInset>
      <SafeView paddingTop="s0" fullScreen>
        <ScrollView>
          <View fullScreen flex={1}>
            <View flex={1} paddingHorizontal="s5" paddingTop="s7">
              <YStack gap="s4_5">
                <YStack gap="s4">
                  <Text emphasized headline primary>
                    {t("View Exa Card PIN number")}
                  </Text>
                  <Text color="uiNeutralSecondary" subHeadline>
                    {t("Your card’s PIN may be required to confirm transactions and ensure security.")}
                  </Text>
                </YStack>
                <YStack gap="s4">
                  <Skeleton show={isPending || unavailable} disableExitAnimation>
                    <View aria-hidden={isPending || unavailable}>
                      <Countdown
                        pin={card?.details.pin}
                        error={error}
                        onRetry={() => {
                          refetch().catch(reportError);
                        }}
                      />
                    </View>
                  </Skeleton>
                  <XStack alignSelf="center">
                    <Pressable onPress={onClose} hitSlop={16}>
                      <Text emphasized footnote color="interactiveTextBrandDefault">
                        {t("Close")}
                      </Text>
                    </Pressable>
                  </XStack>
                </YStack>
              </YStack>
            </View>
          </View>
          <Inset />
        </ScrollView>
      </SafeView>
    </ModalSheet>
  );
}

function Countdown({ pin, error, onRetry }: { error: unknown; onRetry: () => void; pin?: string }) {
  const { t } = useTranslation();
  const [displayPIN, setDisplayPIN] = useState(true);
  const [countdown, setCountdown] = useState(5);
  const timerRef = useRef<ReturnType<typeof setInterval>>(undefined);

  function startTimer() {
    clearInterval(timerRef.current);
    timerRef.current = setInterval(() => {
      setCountdown((previous) => {
        if (previous <= 1) {
          clearInterval(timerRef.current);
          setDisplayPIN(false);
          return 0;
        }
        return previous - 1;
      });
    }, 1000);
  }

  useEffect(() => {
    if (pin) startTimer();
    return () => {
      clearInterval(timerRef.current);
    };
  }, [pin]);

  function handleToggle() {
    if (displayPIN) {
      clearInterval(timerRef.current);
      setDisplayPIN(false);
      setCountdown(0);
    } else {
      setDisplayPIN(true);
      setCountdown(5);
      startTimer();
    }
  }

  const label = error ? t("Retry") : pin && displayPIN ? t("Hide PIN") : t("Show PIN");
  return (
    <YStack gap="s4">
      {!error && pin ? (
        <XStack flexWrap="wrap" justifyContent="center" gap="s5">
          {Array.from({ length: pin.length }).map((_, index) => (
            // eslint-disable-next-line @eslint-react/no-array-index-key
            <Text fontSize={48} mono maxFontSizeMultiplier={1} key={index}>
              {displayPIN ? pin[index] : "*"}
            </Text>
          ))}
        </XStack>
      ) : (
        <Text fontSize={48} mono maxFontSizeMultiplier={1}>
          {t("N/A")}
        </Text>
      )}
      <Button
        primary
        disabled={!error && !pin}
        aria-label={label}
        onPress={() => {
          if (error) {
            onRetry();
            return;
          }
          handleToggle();
        }}
      >
        <Button.Text>{label}</Button.Text>
        {!error && !!pin && displayPIN && countdown > 0 && <Button.Text flex={0}>{countdown}</Button.Text>}
      </Button>
    </YStack>
  );
}
