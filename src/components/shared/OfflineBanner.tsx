import React, { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AccessibilityInfo, Platform } from "react-native";
import {
  Easing,
  FadeIn,
  FadeOut,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";

import { XStack } from "tamagui";

import { onlineManager, useQuery } from "@tanstack/react-query";

import AnimatedView from "./AnimatedView";
import Text from "./Text";
import View from "./View";
import { CloudOff } from "../../generated/icons/CloudOff";
import { RefreshCw } from "../../generated/icons/RefreshCw";
import { WifiOff } from "../../generated/icons/WifiOff";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import { request } from "../../utils/update";
import useInsets from "../../utils/useInsets";

export default function OfflineBanner({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const { top } = useInsets();
  const online = useSyncExternalStore(
    subscribe,
    () => onlineManager.isOnline(),
    () => true,
  );
  const { data: internet = false } = useQuery<boolean>({ queryKey: ["banner", "internet"] });
  const { data: pending = false } = useQuery<boolean>({ queryKey: ["update", "pending"] });
  const { data: held = false } = useQuery<boolean>({ queryKey: ["update", "held"] });
  const [reloading, setReloading] = useState(false);
  const update = online && pending && !held;
  const shown = !online || update;
  const banner = update
    ? ({
        text: reloading ? t("Reloading...") : t("New version ready. Tap to reload"),
        Icon: RefreshCw,
        background: "interactiveBaseInformationSoftDefault",
        border: "borderInformationSoft",
        icon: "uiInfoSecondary",
        color: "uiInfoPrimary",
      } as const)
    : ({
        text: internet ? t("Can't reach Exa") : t("No internet connection"),
        Icon: internet ? CloudOff : WifiOff,
        background: "interactiveBaseWarningSoftDefault",
        border: "borderWarningSoft",
        icon: "uiWarningSecondary",
        color: "uiWarningPrimary",
      } as const);
  const { data: height = 0 } = useQuery<number>({ queryKey: ["banner"] });
  useEffect(() => {
    if (shown) AccessibilityInfo.announceForAccessibility(banner.text);
    else queryClient.setQueryData(["banner"], 0);
  }, [shown, banner.text]);
  const rotation = useSharedValue(0);
  useEffect(() => {
    rotation.value =
      reloading && update ? withRepeat(withTiming(360, { duration: 1000, easing: Easing.linear }), -1) : 0;
  }, [reloading, rotation, update]);
  const spin = useAnimatedStyle(
    /* istanbul ignore next */ () => ({ transform: [{ rotate: `${String(rotation.value)}deg` }] }),
  );
  const offset = useSharedValue(0);
  const target = shown ? height : 0;
  useEffect(() => {
    offset.value = withTiming(target);
  }, [offset, target]);
  const spacer = useAnimatedStyle(/* istanbul ignore next */ () => ({ height: offset.value }));
  return (
    <View flex={1}>
      <AnimatedView style={spacer} />
      <View flex={1}>{children}</View>
      {shown && (
        <AnimatedView
          entering={FadeIn}
          exiting={FadeOut}
          position="absolute"
          top={0}
          left={0}
          right={0}
          paddingTop={top}
          backgroundColor={banner.background}
          borderBottomWidth={1}
          borderColor={banner.border}
          onLayout={({ nativeEvent }) => {
            if (nativeEvent.layout.height - top !== height) {
              queryClient.setQueryData(["banner"], nativeEvent.layout.height - top);
            }
          }}
        >
          <XStack
            justifyContent="center"
            alignItems="center"
            gap="s2"
            paddingVertical="s3"
            role={update ? "button" : "alert"}
            {...(Platform.OS !== "web" && { accessible: update })}
            onPress={
              update
                ? () => {
                    setReloading(true);
                    request()
                      .then((reloaded) => {
                        if (!reloaded) setReloading(false);
                      })
                      .catch((error: unknown) => {
                        setReloading(false);
                        reportError(error);
                      });
                  }
                : undefined
            }
          >
            <AnimatedView style={spin}>
              <banner.Icon size={16} color={banner.icon} />
            </AnimatedView>
            <Text footnote emphasized color={banner.color}>
              {banner.text}
            </Text>
          </XStack>
        </AnimatedView>
      )}
    </View>
  );
}

export function subscribe(listener: (online: boolean) => void) {
  return onlineManager.subscribe(listener);
}
