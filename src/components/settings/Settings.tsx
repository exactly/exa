import React from "react";
import { useTranslation } from "react-i18next";
import { Alert, Platform, Pressable } from "react-native";

import { setStringAsync } from "expo-clipboard";
import { authenticateAsync, getEnrolledLevelAsync, SecurityLevel } from "expo-local-authentication";
import { useRouter } from "expo-router";

import { ScrollView, Separator, XStack, YStack } from "tamagui";

import { useMutation, useQuery } from "@tanstack/react-query";
import { disconnect } from "@wagmi/core";
import { useConnection } from "wagmi";

import shortenHex from "@exactly/common/shortenHex";

import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { Check } from "../../generated/icons/Check";
import { Headset } from "../../generated/icons/Headset";
import { Lock } from "../../generated/icons/Lock";
import { LogOut } from "../../generated/icons/LogOut";
import { PlugZap } from "../../generated/icons/PlugZap";
import { SendHorizontal } from "../../generated/icons/SendHorizontal";
import { Wallet } from "../../generated/icons/Wallet";
import release from "../../generated/release";
import e2e, { useSubmitCoverage } from "../../utils/e2e";
import { present } from "../../utils/intercom";
import logout from "../../utils/logout";
import queryClient, { type AuthMethod } from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import { reload, settle, visit } from "../../utils/update";
import useBack from "../../utils/useBack";
import ownerConfig from "../../utils/wagmi/owner";
import IconButton from "../shared/IconButton";
import SafeView from "../shared/SafeView";
import Switch from "../shared/Switch";
import Text from "../shared/Text";
import View from "../shared/View";

import type { Session } from "../../utils/apps";

export default function Settings() {
  const router = useRouter();
  const back = useBack();
  const { t } = useTranslation();
  const { address: wallet } = useConnection({ config: ownerConfig });
  const { data: sessions } = useQuery<Session[]>({ queryKey: ["apps", "sessions"] });
  const { data: method } = useQuery<AuthMethod>({ queryKey: ["method"] });
  const { mutate: submitCoverage, isSuccess: coverageSuccess, isError: coverageError } = useSubmitCoverage();
  const { data: setting = !e2e } = useQuery<boolean>({ queryKey: ["settings", "lock"] });
  const { data: secure = true } = useQuery({
    queryKey: ["lock", "secure"],
    queryFn: async () => (await getEnrolledLevelAsync()) !== SecurityLevel.NONE,
  });
  const { mutate: toggle, isPending } = useMutation({
    mutationFn: async () => {
      if (setting) {
        const { success } = await authenticateAsync({
          promptMessage: t("Turn off app lock"),
          cancelLabel: t("Cancel"),
          requireConfirmation: false,
        }).finally(visit({ lock: true }));
        if (!success) return;
      }
      queryClient.setQueryData(["settings", "lock"], !setting);
    },
  });
  return (
    <SafeView fullScreen tab>
      <View fullScreen padded gap="s5">
        <View flexDirection="row" gap="s3" justifyContent="space-around" alignItems="center">
          <View position="absolute" left="s0">
            <IconButton
              icon={ArrowLeft}
              aria-label={t("Back")}
              onBack={() => {
                back(() => {
                  router.dismissTo("/(main)/(home)");
                });
              }}
            />
          </View>
          <Text emphasized subHeadline color="uiNeutralPrimary">
            {t("Settings")}
          </Text>
        </View>
        <ScrollView flex={1}>
          <View gap="s4_5">
            <View borderRadius="r3" borderWidth={1} borderColor="borderNeutralSoft">
              {Platform.OS !== "web" && (
                <XStack
                  gap="s3"
                  alignItems="center"
                  padding="s4"
                  role="switch"
                  aria-label={t("App lock")}
                  aria-checked={secure && setting}
                  aria-disabled={!secure}
                  opacity={secure ? "1 press:0.7" : 0.5}
                  onPress={() => {
                    if (secure && !isPending) toggle();
                  }}
                >
                  <Lock color="backgroundBrand" />
                  <YStack flex={1} gap="s1">
                    <Text subHeadline color="uiNeutralPrimary">
                      {t("App lock")}
                    </Text>
                    <Text footnote color="uiNeutralSecondary">
                      {secure
                        ? t("Use your phone’s screen lock to open Exa")
                        : t("Set up a screen lock on your phone first")}
                    </Text>
                  </YStack>
                  <Switch checked={secure && setting}>
                    <Switch.Thumb />
                  </Switch>
                </XStack>
              )}
              <Separator borderColor="borderNeutralSoft" />
              <Pressable
                onPress={() => {
                  present().catch(reportError);
                }}
              >
                <XStack justifyContent="space-between" alignItems="center" padding="s4">
                  <XStack gap="s3" justifyContent="flex-start" alignItems="center">
                    <Headset color="backgroundBrand" />
                    <Text subHeadline color="uiNeutralPrimary">
                      {t("Support")}
                    </Text>
                  </XStack>
                </XStack>
              </Pressable>
              <Separator borderColor="borderNeutralSoft" />
              <Pressable
                onPress={() => {
                  router.navigate("/settings/apps");
                }}
              >
                <XStack justifyContent="space-between" alignItems="center" padding="s4">
                  <XStack gap="s3" justifyContent="flex-start" alignItems="center">
                    <PlugZap color="backgroundBrand" />
                    <Text subHeadline color="uiNeutralPrimary">
                      {t("Connected apps")}
                    </Text>
                  </XStack>
                  {!!sessions?.length && (
                    <Text footnote color="uiNeutralSecondary">
                      {sessions.length}
                    </Text>
                  )}
                </XStack>
              </Pressable>
              <Separator borderColor="borderNeutralSoft" />
              {wallet && (
                <>
                  <XStack justifyContent="space-between" alignItems="center" padding="s4" gap="s3">
                    <Wallet color="backgroundBrand" />
                    <YStack flex={1}>
                      <Text subHeadline color="uiNeutralPrimary">
                        {t("Connected wallet")}
                      </Text>
                      <Text caption color="uiNeutralSecondary">
                        {shortenHex(wallet, 4, 6)}
                      </Text>
                    </YStack>
                    {method !== "siwe" && (
                      <Text
                        role="button"
                        cursor="pointer"
                        opacity="press:0.7"
                        emphasized
                        footnote
                        color="interactiveTextBrandDefault"
                        hitSlop={20}
                        onPress={() => {
                          disconnect(ownerConfig).catch(reportError);
                        }}
                      >
                        {t("Disconnect")}
                      </Text>
                    )}
                  </XStack>
                  <Separator borderColor="borderNeutralSoft" />
                </>
              )}
              <Pressable
                onPress={() => {
                  const idle = queryClient.isMutating() === 0;
                  logout()
                    .then(async () => {
                      if (!idle) return;
                      await settle();
                      if (!queryClient.getQueryData(["credential"])) await reload("/(auth)");
                    })
                    .catch(reportError);
                }}
              >
                <XStack justifyContent="space-between" alignItems="center" padding="s4">
                  <XStack gap="s3" justifyContent="flex-start" alignItems="center">
                    <LogOut color="interactiveBaseErrorDefault" />
                    <Text subHeadline color="uiNeutralPrimary">
                      {t("Logout")}
                    </Text>
                  </XStack>
                </XStack>
              </Pressable>
            </View>
            {process.env.EXPO_PUBLIC_ENV === "e2e" ? (
              <View borderRadius="r3" borderWidth={1} borderColor="borderNeutralSoft">
                <Separator borderColor="borderNeutralSoft" />
                <Pressable onPress={() => submitCoverage()}>
                  <XStack justifyContent="space-between" alignItems="center" padding="s4">
                    <XStack justifyContent="space-between" flex={1}>
                      <XStack justifyContent="flex-start" alignItems="center" gap="s3">
                        <SendHorizontal color="backgroundBrand" />
                        <Text subHeadline color="uiNeutralPrimary">
                          Submit coverage
                        </Text>
                      </XStack>
                      {(coverageSuccess || coverageError) && (
                        <Pressable aria-label={t("Finished")}>
                          <Check color={coverageSuccess ? "backgroundBrand" : "interactiveBaseErrorDefault"} />
                        </Pressable>
                      )}
                    </XStack>
                  </XStack>
                </Pressable>
              </View>
            ) : null}
            <Pressable
              hitSlop={20}
              onPress={() => {
                setStringAsync(release)
                  .then(() => {
                    Alert.alert(t("Copied"), t("App version has been copied to the clipboard."));
                  })
                  .catch(reportError);
              }}
            >
              <Text footnote color="uiNeutralSecondary" textAlign="center">
                {release}
              </Text>
            </Pressable>
          </View>
        </ScrollView>
      </View>
    </SafeView>
  );
}
