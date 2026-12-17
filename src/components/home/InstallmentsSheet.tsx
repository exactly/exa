import React, { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";
import { Carousel, type CarouselRef } from "react-native-reanimated-carousel";

import { impactAsync, ImpactFeedbackStyle } from "expo-haptics";
import { useRouter } from "expo-router";

import { View, XStack, YStack } from "tamagui";

import InstallmentPlan, { PromoNote } from "./InstallmentPlan";
import { X } from "../../generated/icons/X";
import { isPromoActive } from "../../utils/promo";
import reportError from "../../utils/reportError";
import useCardInstallments from "../../utils/useCardInstallments";
import useInstallmentRates from "../../utils/useInstallmentRates";
import IconButton from "../shared/IconButton";
import ModalSheet from "../shared/ModalSheet";
import SafeView from "../shared/SafeView";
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
  const { t } = useTranslation();
  const [selected, setSelected] = useState(mode > 0 ? mode : 1);
  useEffect(() => {
    if (open) setSelected(mode > 0 ? mode : 1); // eslint-disable-line @eslint-react/set-state-in-effect
  }, [mode, open]);
  const carouselRef = useRef<CarouselRef>(null);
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
    <ModalSheet open={open} onClose={onClose} disableDrag>
      <SafeView paddingTop="s0" borderTopLeftRadius="r4" borderTopRightRadius="r4" backgroundColor="backgroundSoft">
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
              {isPromoActive() && <PromoNote />}
            </YStack>
            <View overflow="hidden" onLayout={handleLayout}>
              {width === 0 ? undefined : (
                <Carousel
                  ref={carouselRef}
                  itemSize={pageWidth}
                  style={{ width: width - PADDING - GAP, height: CARD_SIZE, marginLeft: PADDING, overflow: "visible" }}
                  data={pages}
                  defaultIndex={Math.min(Math.floor((Math.max(mode, 1) - 1) / perPage), pages.length - 1)}
                  loop={false}
                  overscrollEnabled={false}
                  renderItem={({ item: page }) => (
                    <XStack gap={GAP}>
                      {page.map((installment) => (
                        <InstallmentPlan
                          key={installment}
                          installment={installment}
                          rates={rates}
                          selected={selected === installment}
                          width={CARD_SIZE}
                          height={CARD_SIZE}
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
                        />
                      ))}
                    </XStack>
                  )}
                />
              )}
            </View>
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
