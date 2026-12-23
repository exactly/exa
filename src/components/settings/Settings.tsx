import React from "react";
import { useTranslation } from "react-i18next";
import { Alert, Pressable } from "react-native";

import { setStringAsync } from "expo-clipboard";
import { useRouter } from "expo-router";

import { ScrollView, Separator, XStack } from "tamagui";

import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { Check } from "../../generated/icons/Check";
import { Headset } from "../../generated/icons/Headset";
import { LogOut } from "../../generated/icons/LogOut";
import { SendHorizontal } from "../../generated/icons/SendHorizontal";
import release from "../../generated/release";
import { useSubmitCoverage } from "../../utils/e2e";
import { present } from "../../utils/intercom";
import logout from "../../utils/logout";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import { left } from "../../utils/server";
import { reload, settle } from "../../utils/update";
import IconButton from "../shared/IconButton";
import SafeView from "../shared/SafeView";
import Text from "../shared/Text";
import View from "../shared/View";

export default function Settings() {
  const router = useRouter();
  const { t } = useTranslation();
  const { mutate: submitCoverage, isSuccess: coverageSuccess, isError: coverageError } = useSubmitCoverage();
  return (
    <SafeView fullScreen tab>
      <View fullScreen padded gap="s5">
        <View flexDirection="row" gap="s3" justifyContent="space-around" alignItems="center">
          <View position="absolute" left="s0">
            <IconButton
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
          </View>
          <Text emphasized subHeadline color="uiNeutralPrimary">
            {t("Settings")}
          </Text>
        </View>
        <ScrollView flex={1}>
          <View gap="s4_5">
            <View borderRadius="r3" borderWidth={1} borderColor="borderNeutralSoft">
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
                  const idle = queryClient.isMutating() === 0;
                  logout()
                    .then(async () => {
                      if (!idle) return;
                      await Promise.all([settle(), left()]);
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
