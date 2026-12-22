import React, { useCallback } from "react";
import { useTranslation } from "react-i18next";

import { Redirect, useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";

import { XStack, YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import CardActivity from "./CardActivity";
import DeclinedActivity from "./DeclinedActivity";
import PayActivity from "./PayActivity";
import ReceivedActivity from "./ReceivedActivity";
import RepayActivity from "./RepayActivity";
import SentActivity from "./SentActivity";
import { ArrowLeft } from "../../../generated/icons/ArrowLeft";
import { Headset } from "../../../generated/icons/Headset";
import { present } from "../../../utils/intercom";
import queryClient from "../../../utils/queryClient";
import reportError from "../../../utils/reportError";
import useBack from "../../../utils/useBack";
import { useOpen } from "../../../utils/usePose";
import GradientScrollView from "../../shared/GradientScrollView";
import IconButton from "../../shared/IconButton";
import SafeView from "../../shared/SafeView";
import ExaSpinner from "../../shared/Spinner";
import Button from "../../shared/StyledButton";
import Text from "../../shared/Text";

import type { Activity } from "../../../utils/server";

export default function ActivityDetails() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const open = useOpen();
  const router = useRouter();
  useFocusEffect(
    useCallback(() => {
      if (open) router.dismissTo({ pathname: "/activity", params: { id } });
    }, [id, open, router]),
  );
  return <Details id={id} />;
}

export function Details({ id, pane = false }: { id: string; pane?: boolean }) {
  const { t } = useTranslation();
  const {
    data: activity,
    isPending,
    isFetching,
    isPlaceholderData,
    isError,
    refetch,
  } = useQuery<Activity>({
    queryKey: ["activity"],
    ...(!pane && { staleTime: 0 }),
    placeholderData: () => queryClient.getQueryData<Activity>(["activity", "card"]),
  });
  const item = activity?.find((entry) => entry.id === id);
  if (!item && (isPending || isFetching || isPlaceholderData)) {
    return (
      <SafeView fullScreen padded>
        <Header pane={pane} />
        <YStack flex={1} justifyContent="center" alignItems="center">
          <ExaSpinner backgroundColor="transparent" />
        </YStack>
      </SafeView>
    );
  }
  if (!item && isError) {
    return (
      <SafeView fullScreen padded>
        <Header pane={pane} />
        <YStack flex={1} justifyContent="center" alignItems="center" gap="s4">
          <Text textAlign="center" subHeadline color="uiNeutralSecondary">
            {t("Couldn't load this activity. Please try again.")}
          </Text>
          <Button
            outlined
            onPress={() => {
              refetch().catch(reportError);
            }}
          >
            <Button.Text>{t("Retry")}</Button.Text>
          </Button>
        </YStack>
      </SafeView>
    );
  }
  if (!item) return <Redirect href={pane ? { pathname: "/activity", params: { id: undefined } } : "/(main)/(home)"} />;
  return (
    <GradientScrollView variant="neutral" stickyHeader={!pane}>
      <Header pane={pane} />
      {item.type === "card" && <CardActivity item={item} />}
      {item.type === "pay" && <PayActivity item={item} />}
      {item.type === "received" && <ReceivedActivity item={item} activity={activity} />}
      {item.type === "repay" && <RepayActivity item={item} />}
      {item.type === "sent" && <SentActivity item={item} />}
      {item.type === "panda" &&
        (item.status === "declined" ? <DeclinedActivity item={item} /> : <CardActivity item={item} />)}
    </GradientScrollView>
  );
}

function Header({ pane }: { pane: boolean }) {
  const router = useRouter();
  const back = useBack();
  const { t } = useTranslation();
  return (
    <XStack alignItems="center">
      {!pane && (
        <IconButton
          icon={ArrowLeft}
          aria-label={t("Back")}
          onBack={() => {
            back(() => {
              router.dismissTo("/(main)/(home)");
            });
          }}
        />
      )}
      <IconButton
        marginLeft="auto"
        icon={Headset}
        aria-label={t("Contact support")}
        onPress={() => {
          present().catch(reportError);
        }}
      />
    </XStack>
  );
}
