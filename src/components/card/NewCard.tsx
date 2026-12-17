import React, { useState } from "react";
import { useTranslation } from "react-i18next";

import { useRouter } from "expo-router";

import { ScrollView, XStack, YStack } from "tamagui";

import { useMutation, useQuery } from "@tanstack/react-query";

import CardLimit from "./CardLimit";
import CardTerms from "./CardTerms";
import ExaCard from "./exa-card/ExaCard";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { X } from "../../generated/icons/X";
import errorToast from "../../utils/errorToast";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import { APIError, createCard, type CardDetails, type Cards } from "../../utils/server";
import IconButton from "../shared/IconButton";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";

export default function NewCard() {
  const router = useRouter();
  const { t } = useTranslation();
  const [limitShown, setLimitShown] = useState(false);
  const { data: card } = useQuery<CardDetails>({ queryKey: ["card", "details"], enabled: false });
  const {
    mutate: create,
    data: created,
    isPending,
  } = useMutation({
    mutationKey: ["card", "create"],
    mutationFn: createCard,
    onSuccess: ({ cardId, lastFour, productId, status }) => {
      queryClient.setQueryData<Cards>(["cards"], (old) =>
        old && card ? [...old, { ...card, cardId, lastFour, mode: 0, productId, status }] : old,
      );
      queryClient.invalidateQueries({ queryKey: ["card", "details"] }).catch(reportError);
    },
    onError: (error) => {
      if (error instanceof APIError && error.text === "card limit reached") {
        setLimitShown(true);
        return;
      }
      reportError(error);
      errorToast(error, t("Error activating card"), { duration: 1000 });
    },
  });
  function close() {
    if (created) router.dismissTo({ pathname: "/(main)/(home)/card", params: { focus: created.cardId } });
    else if (router.canGoBack()) router.back();
    else router.dismissTo("/(main)/(home)/card");
  }
  return (
    <SafeView fullScreen backgroundColor="backgroundSoft">
      <ScrollView flex={1} contentContainerStyle={{ flexGrow: 1 }} showsVerticalScrollIndicator={false}>
        <YStack flex={1} padding="s4" gap="s6">
          <XStack>
            {created ? (
              <IconButton icon={X} aria-label={t("Close")} onClose={close} />
            ) : (
              <IconButton icon={ArrowLeft} aria-label={t("Back")} onBack={close} />
            )}
          </XStack>
          <YStack gap="s6" alignItems="center">
            <ExaCard
              productId={created?.productId ?? card?.productId}
              lastFour={created?.lastFour}
              frozen={false}
              revealing={isPending}
            />
            <Text emphasized textAlign="center" color="interactiveTextBrandDefault" title>
              {created ? t("Exa Card created successfully") : t("Create new virtual Exa Card")}
            </Text>
            {!created && (
              <Text subHeadline secondary textAlign="center">
                {t("Use it to separate trips, subscriptions or online shopping.")}
              </Text>
            )}
          </YStack>
          {!created && (
            <YStack flex={1} justifyContent="flex-end">
              <CardTerms>
                <Button
                  primary
                  width="100%"
                  loading={isPending}
                  disabled={isPending}
                  onPress={() => {
                    if (queryClient.isMutating({ mutationKey: ["card", "create"] })) return;
                    create();
                  }}
                >
                  <Button.Text>{t("Create new card")}</Button.Text>
                  <Button.Icon>
                    <ArrowRight />
                  </Button.Icon>
                </Button>
              </CardTerms>
            </YStack>
          )}
        </YStack>
      </ScrollView>
      <CardLimit
        open={limitShown}
        onClose={() => {
          setLimitShown(false);
        }}
      />
    </SafeView>
  );
}
