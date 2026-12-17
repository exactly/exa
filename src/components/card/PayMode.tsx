import React, { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";

import { impactAsync, ImpactFeedbackStyle } from "expo-haptics";
import { useLocalSearchParams, useRouter } from "expo-router";

import { ScrollView, XStack, YStack } from "tamagui";

import { useMutation, useQuery } from "@tanstack/react-query";

import { marketUSDCAddress } from "@exactly/common/generated/chain";

import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { Calculator } from "../../generated/icons/Calculator";
import { ChevronRight } from "../../generated/icons/ChevronRight";
import { isPromoActive } from "../../utils/promo";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import { setCardMode, type CardDetails, type Cards } from "../../utils/server";
import useCardInstallments from "../../utils/useCardInstallments";
import useInstallmentRates from "../../utils/useInstallmentRates";
import useMarkets from "../../utils/useMarkets";
import { PayModeToggle } from "../home/CardStatus";
import InstallmentPlan, { PromoNote } from "../home/InstallmentPlan";
import ManualRepaymentSheet from "../pay/ManualRepaymentSheet";
import IconButton from "../shared/IconButton";
import SafeView from "../shared/SafeView";
import Text from "../shared/Text";
import View from "../shared/View";

export default function PayMode() {
  const router = useRouter();
  const { t } = useTranslation();
  const { id: parameter } = useLocalSearchParams();
  const id = typeof parameter === "string" ? parameter : undefined;
  const { data: details } = useQuery<CardDetails>({ queryKey: ["card", "details"] });
  const { data: cards } = useQuery<Cards>({ queryKey: ["cards"], enabled: false });
  const card = details?.cardId === id ? details : cards?.find(({ cardId }) => cardId === id);
  const mode = card?.mode ?? 0;
  const editable = !!card && card.status !== "FROZEN";
  const { max } = useCardInstallments();
  const { markets } = useMarkets();
  const rates = useInstallmentRates(100_000_000n);
  const featured = [...new Set([1, 2, 3].map((third) => Math.max(1, Math.round((third * max) / 3))))];
  const [expanded, setExpanded] = useState(false);
  const plans =
    expanded || (mode > 0 && !featured.includes(mode))
      ? Array.from({ length: max }, (_, index) => index + 1)
      : featured;
  const [width, setWidth] = useState(0);
  const [repaymentOpen, setRepaymentOpen] = useState(false);
  const pendingModeRef = useRef(0);
  const { data: acknowledged } = useQuery<boolean>({ queryKey: ["manual-repayment-acknowledged"] });

  const { mutate } = useMutation({
    mutationKey: ["card", "pay-mode", id],
    mutationFn: (selected: number) => setCardMode(selected, id),
    meta: { toast: () => [t("Failed to update pay mode")] },
    onMutate: async (selected: number) => {
      await queryClient.cancelQueries({ queryKey: ["card", "details"] });
      const previous = queryClient.getQueryData<CardDetails>(["card", "details"]);
      const list = queryClient.getQueryData<Cards>(["cards"]);
      queryClient.setQueryData<Cards>(["cards"], (old) =>
        old?.map((entry) => (entry.cardId === id ? { ...entry, mode: selected } : entry)),
      );
      if (previous && previous.cardId === id) {
        queryClient.setQueryData<CardDetails>(["card", "details"], { ...previous, mode: selected });
      }
      return { details: previous, cards: list };
    },
    onError: (error, _, context) => {
      if (context) {
        queryClient.setQueryData(["card", "details"], context.details);
        queryClient.setQueryData(["cards"], context.cards);
      }
      reportError(error);
    },
    onSettled: async (data) => {
      await queryClient.invalidateQueries({ queryKey: ["card", "details"] });
      if (
        data &&
        "mode" in data &&
        data.mode > 0 &&
        queryClient.getQueryData<CardDetails>(["card", "details"])?.cardId === id
      ) {
        queryClient.setQueryData(["settings", "installments"], data.mode);
      }
    },
  });

  function changeMode(selected: number) {
    const next = Math.min(selected, max);
    if (next === mode) return;
    mutate(next);
  }
  function handleModeChange(selected: number) {
    if (selected === 0 || acknowledged || mode > 0) {
      changeMode(selected);
      return;
    }
    pendingModeRef.current = selected;
    setRepaymentOpen(true);
  }
  function close() {
    if (router.canGoBack()) router.back();
    else router.dismissTo("/(main)/(home)/card");
  }

  const gap = 8;
  const size = width > 0 ? (width - 2 * gap) / 3 : 0;
  return (
    <SafeView fullScreen backgroundColor="backgroundSoft">
      <ScrollView flex={1} contentContainerStyle={{ flexGrow: 1 }} showsVerticalScrollIndicator={false}>
        <YStack flex={1} padding="s4" gap="s5">
          <XStack>
            <IconButton icon={ArrowLeft} aria-label={t("Back")} onBack={close} />
          </XStack>
          <YStack gap="s3">
            <Text emphasized title3>
              {card?.lastFour && (cards?.length ?? 0) > 1
                ? t("Card •••• {{lastFour}} pay mode", { lastFour: card.lastFour })
                : t("Pay mode")}
            </Text>
            <Text subHeadline secondary>
              {t("Choose to Pay Now or Later in installments. You can change this before each purchase.")}
            </Text>
          </YStack>
          {editable && (
            <PayModeToggle mode={mode} onInstallmentsPress={() => undefined} onModeChange={handleModeChange} />
          )}
          {editable && mode > 0 && (
            <YStack gap="s4">
              {isPromoActive() && <PromoNote />}
              <XStack
                flexWrap="wrap"
                gap={gap}
                onLayout={({ nativeEvent }) => {
                  setWidth(nativeEvent.layout.width);
                }}
              >
                {size > 0 &&
                  plans.map((installment) => (
                    <InstallmentPlan
                      key={installment}
                      installment={installment}
                      rates={rates}
                      selected={mode === installment}
                      width={size}
                      height={PLAN_HEIGHT}
                      onPress={() => {
                        impactAsync(ImpactFeedbackStyle.Medium).catch(reportError);
                        changeMode(installment);
                      }}
                    />
                  ))}
              </XStack>
              {plans.length < max && (
                <Pressable
                  hitSlop={15}
                  onPress={() => {
                    setExpanded(true);
                  }}
                >
                  <Text footnote emphasized brand textAlign="center">
                    {t("View all available plans")}
                  </Text>
                </Pressable>
              )}
            </YStack>
          )}
          <View flex={1} />
          <XStack
            role="button"
            alignItems="center"
            gap="s3"
            padding="s4"
            borderRadius="r3"
            backgroundColor="backgroundMild"
            cursor="pointer"
            onPress={() => {
              router.push("/calculator");
            }}
          >
            <YStack flex={1} gap="s2">
              <Text emphasized headline>
                {t("Plan your payments")}
              </Text>
              <Text footnote secondary>
                {t("Use our installments calculator to check how much you’ll pay.")}
              </Text>
            </YStack>
            <Calculator size={32} color="interactiveBaseBrandDefault" />
            <ChevronRight size={24} color="interactiveBaseBrandDefault" />
          </XStack>
        </YStack>
      </ScrollView>
      <ManualRepaymentSheet
        open={repaymentOpen}
        onClose={() => {
          setRepaymentOpen(false);
        }}
        onActionPress={() => {
          queryClient.setQueryData(["manual-repayment-acknowledged"], true);
          changeMode(pendingModeRef.current);
          setRepaymentOpen(false);
        }}
        penaltyRate={markets?.find(({ market }) => market === marketUSDCAddress)?.penaltyRate}
      />
    </SafeView>
  );
}

const PLAN_HEIGHT = 104;
