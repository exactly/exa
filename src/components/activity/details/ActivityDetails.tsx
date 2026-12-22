import React, { useCallback } from "react";
import { useTranslation } from "react-i18next";

import { Redirect, useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";

import { YStack } from "tamagui";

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
  return <Details id={id} back={<Back />} />;
}

export function Details({ back, id }: { back?: React.ReactNode; id: string }) {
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
    ...(back && { staleTime: 0 }),
    placeholderData: () => queryClient.getQueryData<Activity>(["activity", "card"]),
  });
  const item = activity?.find((entry) => entry.id === id);
  if (!item && (isPending || isFetching || isPlaceholderData)) {
    return (
      <SafeView fullScreen padded>
        {back}
        <YStack flex={1} justifyContent="center" alignItems="center">
          <ExaSpinner backgroundColor="transparent" />
        </YStack>
      </SafeView>
    );
  }
  if (!item && isError) {
    return (
      <SafeView fullScreen padded>
        {back}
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
  if (!item) return <Redirect href={back ? "/(main)/(home)" : { pathname: "/activity", params: { id: undefined } }} />;
  return (
    <GradientScrollView variant="neutral" stickyHeader={!!back}>
      {back}
      {item.type === "card" && <CardActivity item={item} />}
      {item.type === "pay" && <PayActivity item={item} />}
      {item.type === "received" && <ReceivedActivity item={item} activity={activity} />}
      {item.type === "repay" && <RepayActivity item={item} />}
      {item.type === "sent" && <SentActivity item={item} />}
      {item.type === "panda" &&
        (item.status === "declined" ? <DeclinedActivity item={item} /> : <CardActivity item={item} />)}
      <Button
        outlined
        width="100%"
        alignSelf="flex-end"
        marginTop="s4"
        marginBottom="s5"
        onPress={() => {
          present().catch(reportError);
        }}
      >
        <Button.Text>{t("Contact support")}</Button.Text>
        <Button.Icon>
          <Headset />
        </Button.Icon>
      </Button>
    </GradientScrollView>
  );
}

function Back() {
  const router = useRouter();
  const { t } = useTranslation();
  return (
    <IconButton
      alignSelf="flex-start"
      icon={ArrowLeft}
      aria-label={t("Back")}
      onBack={() => {
        if (router.canGoBack()) {
          router.back();
        } else {
          router.dismissTo("/(main)/(home)");
        }
      }}
    />
  );
}
