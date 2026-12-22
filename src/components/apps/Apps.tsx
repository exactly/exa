import React from "react";
import { useTranslation } from "react-i18next";

import { getStringAsync } from "expo-clipboard";
import { useRouter } from "expo-router";

import { toast } from "@tamagui/toast";
import { ScrollView, XStack, YStack } from "tamagui";

import { useMutation, useQuery } from "@tanstack/react-query";

import Badge from "./Badge";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { ClipboardPaste } from "../../generated/icons/ClipboardPaste";
import { PlugZap } from "../../generated/icons/PlugZap";
import { QrCode } from "../../generated/icons/QrCode";
import { end, follow, type Session } from "../../utils/apps";
import errorToast from "../../utils/errorToast";
import reportError from "../../utils/reportError";
import useBack from "../../utils/useBack";
import IconButton from "../shared/IconButton";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

export default function Apps() {
  const router = useRouter();
  const back = useBack();
  const { t } = useTranslation();
  const { data: sessions = [] } = useQuery<Session[]>({ queryKey: ["apps", "sessions"] });
  return (
    <SafeView fullScreen>
      <View fullScreen padded gap="s5">
        <View flexDirection="row" gap="s3" justifyContent="space-around" alignItems="center">
          <View position="absolute" left="s0">
            <IconButton
              icon={ArrowLeft}
              aria-label={t("Back")}
              onBack={() => {
                back(() => {
                  router.dismissTo("/settings");
                });
              }}
            />
          </View>
          <Text emphasized subHeadline color="uiNeutralPrimary">
            {t("Connected apps")}
          </Text>
        </View>
        <ScrollView flex={1} contentContainerStyle={{ flexGrow: 1 }}>
          {sessions.length > 0 ? (
            <YStack>
              {sessions.map((session) => (
                <Row key={session.topic} session={session} />
              ))}
            </YStack>
          ) : (
            <YStack flex={1} gap="s5" alignItems="center" justifyContent="center" padding="s5">
              <View
                width="s9"
                height="s9"
                borderRadius="r6"
                backgroundColor="interactiveBaseBrandSoftDefault"
                alignItems="center"
                justifyContent="center"
              >
                <PlugZap size={36} color="iconBrandDefault" />
              </View>
              <YStack gap="s3">
                <Text primary title3 centered>
                  {t("Use Exa in other apps")}
                </Text>
                <Text secondary subHeadline centered>
                  {t("In the app, choose WalletConnect. Then scan the code or paste the link here.")}
                </Text>
              </YStack>
            </YStack>
          )}
        </ScrollView>
        <YStack gap="s3">
          <Button
            primary
            onPress={() => {
              router.navigate("/settings/apps/scan");
            }}
          >
            <Button.Text>{t("Scan code")}</Button.Text>
            <Button.Icon>
              <QrCode />
            </Button.Icon>
          </Button>
          <Button
            secondary
            onPress={() => {
              getStringAsync()
                .catch(() => "")
                .then((text) => {
                  if (!follow(text)) toast.warning(t("Copy the link in the app first."), { duration: 4000 });
                })
                .catch(reportError);
            }}
          >
            <Button.Text>{t("Paste link")}</Button.Text>
            <Button.Icon>
              <ClipboardPaste />
            </Button.Icon>
          </Button>
        </YStack>
      </View>
    </SafeView>
  );
}

function Row({ session: { app, topic } }: { session: Session }) {
  const { t } = useTranslation();
  const { isPending, mutate } = useMutation({
    mutationFn: end,
    onSuccess: () => {
      toast.success(t("{{app}} was disconnected", { app: app.name }), { duration: 2000 });
    },
    onError: (error) => {
      reportError(error);
      errorToast(error, t("Something went wrong. Please try again."));
    },
  });
  return (
    <XStack gap="s3" alignItems="center" height="s9">
      <Badge app={app} />
      <YStack flex={1}>
        <Text emphasized headline primary numberOfLines={1}>
          {app.name}
        </Text>
        <Text secondary footnote numberOfLines={1}>
          {app.host}
        </Text>
      </YStack>
      <Text
        role="button"
        aria-label={t("Disconnect {{app}}", { app: app.name })}
        aria-disabled={isPending}
        cursor="pointer"
        opacity={isPending ? 0.5 : "press:0.7"}
        emphasized
        footnote
        color="interactiveTextBrandDefault"
        hitSlop={20}
        tabIndex={0}
        onPress={() => {
          if (!isPending) mutate(topic);
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          if (!isPending) mutate(topic);
        }}
      >
        {t("Disconnect")}
      </Text>
    </XStack>
  );
}
