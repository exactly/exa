import React, { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";

import { toast } from "@tamagui/toast";
import { useThemeName, XStack, YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import { BASE_PRODUCT_ID, CLASSIC_PRODUCT_ID, PLATINUM_PRODUCT_ID, SIGNATURE_PRODUCT_ID } from "@exactly/common/panda";

import { useWallet } from "./AddToWallet";
import DismissableAlert from "./DismissableAlert";
import ExaLogoDark from "../../assets/images/exa-logo-dark.svg";
import ExaLogoLight from "../../assets/images/exa-logo-light.svg";
import ExaLogoSignature from "../../assets/images/exa-logo-signature.svg";
import VisaLogoCorporate from "../../assets/images/visa-logo-corporate.svg";
import VisaLogoDark from "../../assets/images/visa-logo-dark.svg";
import VisaLogoLight from "../../assets/images/visa-logo-light.svg";
import VisaLogoSignature from "../../assets/images/visa-logo-signature.svg";
import { Copy } from "../../generated/icons/Copy";
import { copy } from "../../utils/clipboard";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import { isUnavailable } from "../../utils/server";
import useConceal from "../../utils/useConceal";
import useIsBusiness from "../../utils/useIsBusiness";
import Animation from "../shared/Animation";
import IconButton from "../shared/IconButton";
import ModalSheet, { Inset, ScrollView } from "../shared/ModalSheet";
import SafeView from "../shared/SafeView";
import Skeleton from "../shared/Skeleton";
import Text from "../shared/Text";
import View from "../shared/View";

import type { CardDetails as CardDetailsData, CardSecrets } from "../../utils/server";

export default function CardDetails({
  open,
  onClose,
  onUnavailable,
}: {
  onClose: () => void;
  onUnavailable: () => void;
  open: boolean;
}) {
  const theme = useThemeName();
  const { t } = useTranslation();
  const { data: alertShown } = useQuery({ queryKey: ["settings", "alertShown"] });
  const { data: details } = useQuery<CardDetailsData>({ queryKey: ["card", "details"] });
  const business = useIsBusiness();
  const { data: wallet, isLoading: isWalletLoading } = useWallet(details?.lastFour, open && !business);
  const { data, isPending, isFetching, error } = useQuery<CardSecrets>({
    queryKey: ["card", "secrets", details?.cardId],
    enabled: open,
    staleTime: (query) => (query.state.data ? Infinity : 0),
  });
  const unavailable = open && isUnavailable(error);
  useEffect(() => {
    if (unavailable && !isFetching) onUnavailable();
  }, [unavailable, isFetching, onUnavailable]);
  useConceal(open, onClose);
  const card = isPending ? { ...placeholder, ...details } : data;
  const corporate = card?.productId === CLASSIC_PRODUCT_ID;
  const banner = corporate || card?.productId === SIGNATURE_PRODUCT_ID || card?.productId === BASE_PRODUCT_ID;
  return (
    <ModalSheet open={open} onClose={onClose} backgroundColor="backgroundMild" scrollsUnderInset>
      <SafeView paddingTop="s0" fullScreen>
        <ScrollView>
          <View fullScreen flex={1} alignItems="center" width="100%">
            <View gap="s5" flex={1} padded paddingBottom="s0" width="100%">
              {card ? (
                <View width="100%">
                  <Skeleton show={isPending} width="100%" disableExitAnimation>
                    <YStack
                      aria-hidden={isPending}
                      borderRadius="r3"
                      borderWidth={1}
                      borderColor="borderNeutralSoft"
                      backgroundColor={
                        card.productId === BASE_PRODUCT_ID
                          ? "baseBlue"
                          : corporate
                            ? "cardBusinessBackground"
                            : card.productId === SIGNATURE_PRODUCT_ID
                              ? "cardBackground"
                              : "uiNeutralPrimary"
                      }
                      paddingHorizontal="s5"
                      paddingTop="s9"
                      paddingBottom="s9"
                      justifyContent="space-between"
                      width="100%"
                      gap="s4"
                    >
                      {banner ? (
                        <>
                          <View position="absolute" top="s4" left="s5">
                            <ExaLogoSignature height={20} width={63} color="#fbfdfc" />
                          </View>
                          <View position="absolute" top="s4" right="s5">
                            {corporate ? (
                              <VisaLogoCorporate height={38} width={72} />
                            ) : (
                              <VisaLogoSignature height={40} width={72} />
                            )}
                          </View>
                        </>
                      ) : (
                        <>
                          <View position="absolute" top="s4" left="s5">
                            {theme === "dark" ? (
                              <ExaLogoDark height={20} width={63} />
                            ) : (
                              <ExaLogoLight height={20} width={63} />
                            )}
                          </View>
                          <View position="absolute" bottom="s4" right="s5">
                            {theme === "dark" ? (
                              <VisaLogoDark height={40} width={72} />
                            ) : (
                              <VisaLogoLight height={40} width={72} />
                            )}
                          </View>
                        </>
                      )}
                      <XStack gap="s4" alignItems="center" flexWrap="wrap">
                        <Text
                          headline
                          letterSpacing={2}
                          mono
                          color={card.productId === PLATINUM_PRODUCT_ID ? "uiNeutralInversePrimary" : "white"}
                        >
                          {card.pan?.match(/.{1,4}/g)?.join(" ") ?? ""}
                        </Text>
                        <IconButton
                          icon={Copy}
                          disabled={isPending}
                          size={16}
                          color={card.productId === PLATINUM_PRODUCT_ID ? "uiNeutralInversePrimary" : "white"}
                          onPress={() => {
                            copy(card.pan ?? "")
                              .then(() => {
                                toast.success(t("Card number copied!"), { duration: 1000 });
                              })
                              .catch(reportError);
                          }}
                        />
                      </XStack>
                      <XStack gap="s5" alignItems="center" flexWrap="wrap">
                        <XStack alignItems="center" gap="s3">
                          <Text
                            caption
                            color={
                              card.productId === PLATINUM_PRODUCT_ID ? "uiNeutralInverseSecondary" : "grayscaleLight3"
                            }
                          >
                            {t("Expires")}
                          </Text>
                          <Text
                            headline
                            letterSpacing={2}
                            mono
                            color={card.productId === PLATINUM_PRODUCT_ID ? "uiNeutralInversePrimary" : "white"}
                          >
                            {`${card.expirationMonth}/${card.expirationYear.length === 4 ? card.expirationYear.slice(-2) : card.expirationYear}`}
                          </Text>
                        </XStack>
                        <XStack alignItems="center" gap="s3">
                          <Text
                            caption
                            color={
                              card.productId === PLATINUM_PRODUCT_ID ? "uiNeutralInverseSecondary" : "grayscaleLight3"
                            }
                          >
                            {t("CVV")}
                          </Text>
                          <Text
                            headline
                            letterSpacing={2}
                            mono
                            color={card.productId === PLATINUM_PRODUCT_ID ? "uiNeutralInversePrimary" : "white"}
                          >
                            {card.cvc}
                          </Text>
                        </XStack>
                      </XStack>
                      <YStack>
                        <Text
                          emphasized
                          headline
                          letterSpacing={2}
                          color={card.productId === PLATINUM_PRODUCT_ID ? "uiNeutralInversePrimary" : "white"}
                        >
                          {card.displayName}
                        </Text>
                      </YStack>
                    </YStack>
                  </Skeleton>
                  {isPending && <Animation name="reveal" position="absolute" inset={0} />}
                </View>
              ) : null}
              {card && alertShown && !wallet && !isWalletLoading ? (
                <DismissableAlert
                  text={t("Manually add your card to Apple Pay & Google Pay to make contactless payments.")}
                  onDismiss={() => {
                    queryClient.setQueryData(["settings", "alertShown"], false);
                  }}
                />
              ) : null}
              <XStack alignSelf="center">
                <Pressable onPress={onClose} hitSlop={20}>
                  <Text emphasized footnote color="interactiveTextBrandDefault">
                    {t("Close")}
                  </Text>
                </Pressable>
              </XStack>
            </View>
          </View>
          <Inset />
        </ScrollView>
      </SafeView>
    </ModalSheet>
  );
}

const placeholder = {
  productId: "",
  displayName: "-",
  expirationMonth: "00",
  expirationYear: "00",
  pan: "0000000000000000",
  cvc: "000",
};
