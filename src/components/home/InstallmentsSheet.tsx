import React, { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";
import Carousel, { type ICarouselInstance } from "react-native-reanimated-carousel";

import { impactAsync, ImpactFeedbackStyle } from "expo-haptics";
import { useRouter } from "expo-router";

import { XStack, YStack } from "tamagui";

import { Info } from "../../generated/icons/Info";
import { X } from "../../generated/icons/X";
import { presentArticle } from "../../utils/intercom";
import { getPromoMonths, isPromoActive, isPromoted } from "../../utils/promo";
import reportError from "../../utils/reportError";
import useCardInstallments from "../../utils/useCardInstallments";
import useInstallmentRates from "../../utils/useInstallmentRates";
import IconButton from "../shared/IconButton";
import ModalSheet, { ScrollArea } from "../shared/ModalSheet";
import SafeView from "../shared/SafeView";
import Skeleton from "../shared/Skeleton";
import Text from "../shared/Text";

export default function InstallmentsSheet({
  mode,
  onClose,
  onModeChange,
  open,
}: {
  mode: number;
  onClose: () => void;
  onModeChange: (mode: number) => void;
  open: boolean;
}) {
  const router = useRouter();
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const { promoEnd, refund } = getPromoMonths(language);
  const [selected, setSelected] = useState(mode > 0 ? mode : 1);
  useEffect(() => {
    if (open) setSelected(mode > 0 ? mode : 1); // eslint-disable-line @eslint-react/set-state-in-effect
  }, [mode, open]);
  const carouselRef = useRef<ICarouselInstance>(null);
  const latest = useInstallmentRates(open ? 100_000_000n : undefined);
  const [kept, setKept] = useState(latest);
  if (latest && latest !== kept) setKept(latest);
  const rates = open ? latest : kept;
  const { max } = useCardInstallments();
  const [width, setWidth] = useState(0);
  const handleLayout = useCallback((event: { nativeEvent: { layout: { width: number } } }) => {
    setWidth(event.nativeEvent.layout.width);
  }, []);
  const perPage = Math.max(1, Math.floor((width - 2 * PADDING + GAP) / (CARD_SIZE + GAP)));
  const pageWidth = perPage * (CARD_SIZE + GAP);
  const pages: number[][] = [];
  const installments = Array.from({ length: max }, (_, index) => index + 1);
  for (let index = 0; index < installments.length; index += perPage) {
    pages.push(installments.slice(index, index + perPage));
  }
  return (
    <ModalSheet open={open} onClose={onClose}>
      <SafeView paddingTop="s0" backgroundColor="backgroundSoft">
        <YStack gap="s5" paddingTop="s5">
          <YStack gap="s5">
            <YStack gap="s4" paddingHorizontal="s5">
              <XStack justifyContent="space-between" alignItems="center" gap="s3">
                <Text emphasized headline flex={1}>
                  {t("Set installments")}
                </Text>
                <IconButton icon={X} aria-label={t("Close")} onPress={onClose} />
              </XStack>
              <Text subHeadline secondary>
                {t(
                  "Choose how many installments to use for future card purchases. You can always change this before each purchase.",
                )}
              </Text>
              {isPromoActive() && (
                <YStack
                  backgroundColor="interactiveBaseSuccessDefault"
                  borderRadius="r3"
                  padding="s4"
                  gap="s1"
                  alignItems="center"
                >
                  <XStack alignItems="center" gap="s2">
                    <Text emphasized subHeadline color="interactiveOnBaseSuccessDefault">
                      {t("*0% interest promo through {{month}}", { month: promoEnd })}
                    </Text>
                    <IconButton
                      icon={Info}
                      size={16}
                      color="interactiveOnBaseSuccessDefault"
                      aria-label={t("More info")}
                      onPress={() => {
                        presentArticle("14424639").catch(reportError);
                      }}
                    />
                  </XStack>
                  <Text caption2 color="interactiveOnBaseSuccessDefault">
                    {t("Applies only for 1, 2, or 3 installments. Interest is reimbursed in early {{month}}.", {
                      month: refund,
                    })}
                  </Text>
                </YStack>
              )}
            </YStack>
            <ScrollArea overflow="hidden" onLayout={handleLayout}>
              {width === 0 ? undefined : (
                <Carousel
                  ref={carouselRef}
                  width={pageWidth}
                  height={CARD_SIZE}
                  style={{ width: width - PADDING - GAP, marginLeft: PADDING, overflow: "visible" }}
                  data={pages}
                  defaultIndex={Math.min(Math.floor((Math.max(mode, 1) - 1) / perPage), pages.length - 1)}
                  loop={false}
                  overscrollEnabled={false}
                  onConfigurePanGesture={(gesture) => gesture.activeOffsetX([-10, 10]).failOffsetY([-5, 5])}
                  renderItem={({ item: page }) => (
                    <XStack gap={GAP}>
                      {page.map((installment) => {
                        const isSelected = selected === installment;
                        const entry = rates?.installments[installment - 1];
                        const rateLabel =
                          entry?.payments === undefined
                            ? null
                            : t("{{rate}} APR", {
                                rate: (Number(entry.rate) / 1e18).toLocaleString(language, {
                                  style: "percent",
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                }),
                              });
                        const promoted = isPromoted(installment) && rateLabel !== null;
                        const accentColor = promoted ? "interactiveBaseSuccessDefault" : "cardCreditInteractive";
                        return (
                          <YStack
                            key={installment}
                            width={CARD_SIZE}
                            height={CARD_SIZE}
                            borderRadius="r3"
                            alignItems="center"
                            justifyContent="center"
                            gap="s3_5"
                            backgroundColor={isSelected ? accentColor : "transparent"}
                            borderWidth={1}
                            borderColor={isSelected || promoted ? accentColor : "cardCreditBorder"}
                            transition={{ preset: "quick", properties: "transform" }}
                            scale="press:0.96"
                            cursor="pointer"
                            onPress={() => {
                              setSelected(installment);
                              if (installment !== mode) onModeChange(installment);
                              impactAsync(ImpactFeedbackStyle.Medium).catch(reportError);
                              const target = Math.floor((installment - 1) / perPage);
                              if (target !== carouselRef.current?.getCurrentIndex()) {
                                requestAnimationFrame(() =>
                                  carouselRef.current?.scrollTo({ index: target, animated: true }),
                                );
                              }
                            }}
                          >
                            <Text title2 emphasized color={isSelected ? "cardCreditText" : accentColor}>
                              {installment}
                            </Text>
                            {promoted ? (
                              <YStack alignItems="center" gap="s1">
                                <Text
                                  caption2
                                  emphasized
                                  color={isSelected ? "cardCreditText" : accentColor}
                                  numberOfLines={1}
                                >
                                  {t("0% APR*")}
                                </Text>
                                <Text
                                  caption2
                                  color={isSelected ? "cardCreditText" : "uiNeutralSecondary"}
                                  numberOfLines={1}
                                  textDecorationLine="line-through"
                                  opacity={0.6}
                                >
                                  {rateLabel}
                                </Text>
                              </YStack>
                            ) : rates ? (
                              <Text
                                caption2
                                color={isSelected ? "cardCreditText" : "uiNeutralSecondary"}
                                numberOfLines={1}
                              >
                                {rateLabel ?? t("N/A")}
                              </Text>
                            ) : (
                              <Skeleton height={12} width={48} />
                            )}
                          </YStack>
                        );
                      })}
                    </XStack>
                  )}
                />
              )}
            </ScrollArea>
          </YStack>
          <Pressable
            hitSlop={15}
            onPress={() => {
              onClose();
              router.push("/calculator");
            }}
          >
            <Text footnote emphasized brand textAlign="center" paddingHorizontal="s4">
              {t("Installments calculator")}
            </Text>
          </Pressable>
        </YStack>
      </SafeView>
    </ModalSheet>
  );
}

const CARD_SIZE = 104;
const GAP = 8;
const PADDING = 16;
