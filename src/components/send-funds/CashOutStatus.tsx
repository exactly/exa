import React, { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AccessibilityInfo, BackHandler, View as NativeView, Platform, StyleSheet } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  interpolateColor,
  useAnimatedProps,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import { Path, Svg } from "react-native-svg";

import { notificationAsync, NotificationFeedbackType } from "expo-haptics";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";

import { getTokens, ScrollView, useTheme, XStack, YStack } from "tamagui";

import { Loader } from "../../generated/icons/Loader";
import { Share } from "../../generated/icons/Share";
import reportError from "../../utils/reportError";
import SafeView from "../shared/SafeView";
import { supported as shareSupported } from "../shared/ShareButton";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

const FILL = 2600;
const FINISH = 200;
const FADE = 250;
const GROW = 450;
const DRAW_DELAY = 50;
const DRAW = 500;
const HOLD = 600;
const REDUCED_HOLD = 1000;
const easeFill = Easing.bezier(0.45, 0.05, 0.4, 1);
const easeFade = Easing.bezier(0.25, 0.1, 0.25, 1);
const easeGrow = Easing.bezier(0.65, 0, 0.35, 1);
const easeDraw = Easing.bezier(0.65, 0, 0.35, 1);

type Rect = { height: number; width: number; x: number; y: number };

export default function CashOutStatus({
  state,
  hero,
  summary,
  notice,
  announcement,
  onCheckStatus,
  onClose,
  onShare,
  receipt,
}: {
  announcement: string;
  hero: ReactNode;
  notice?: ReactNode;
  onCheckStatus: () => void;
  onClose: () => void;
  onShare: () => void;
  receipt?: ReactNode;
  state: "sending" | "sent" | "stalled";
  summary?: ReactNode;
}) {
  const { t } = useTranslation();
  const theme = useTheme();
  const [celebrated, setCelebrated] = useState<"overlay" | "sending" | "sent">(state === "sent" ? "sent" : "sending");
  const [overlay, setOverlay] = useState<{ frame: Rect; origin: Rect }>();
  const rootRef = useRef<React.ComponentRef<typeof NativeView>>(null);
  const phase = state === "sending" ? (celebrated === "sent" ? "sending" : celebrated) : celebrated;
  const locked = phase !== "sent" && state !== "stalled";

  useEffect(() => {
    if (Platform.OS !== "android" || !locked) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => true);
    return () => subscription.remove();
  }, [locked]);

  useEffect(() => {
    if (phase === "sending" && state === "sending") AccessibilityInfo.announceForAccessibility(t("Sending"));
    if (phase === "sent") AccessibilityInfo.announceForAccessibility(announcement);
  }, [phase, state, announcement, t]);

  const sent = phase === "sent";
  return (
    <NativeView ref={rootRef} style={[styles.root, { backgroundColor: theme.backgroundMild.val }]}>
      <Stack.Screen options={{ gestureEnabled: !locked }} />
      {receipt}
      <SafeView fullScreen backgroundColor="backgroundMild">
        <View gap="s5" fullScreen padded>
          <XStack minHeight="s5" justifyContent="center" alignItems="center">
            <Text emphasized subHeadline primary>
              {sent ? t("Sent") : state === "stalled" ? t("Send") : t("Sending")}
            </Text>
          </XStack>
          <ScrollView flex={1}>
            {hero}
            {notice}
          </ScrollView>
          {!sent && !!summary && <FadeOut>{summary}</FadeOut>}
          {sent ? (
            <YStack gap="s4" alignItems="center">
              {Platform.OS !== "android" && shareSupported ? (
                <>
                  <Button primary width="100%" onPress={onShare}>
                    <Button.Text>{t("Share receipt")}</Button.Text>
                    <Button.Icon>
                      <Share />
                    </Button.Icon>
                  </Button>
                  <Text cursor="pointer" emphasized footnote color="uiBrandSecondary" onPress={onClose}>
                    {t("Close")}
                  </Text>
                </>
              ) : (
                <Button primary width="100%" onPress={onClose}>
                  <Button.Text>{t("Close")}</Button.Text>
                </Button>
              )}
            </YStack>
          ) : state === "stalled" ? (
            <YStack gap="s4" alignItems="center">
              <Button primary width="100%" onPress={onCheckStatus}>
                <Button.Text>{t("Check status")}</Button.Text>
              </Button>
              <Text cursor="pointer" emphasized footnote color="uiBrandSecondary" onPress={onClose}>
                {t("Close")}
              </Text>
            </YStack>
          ) : (
            <ProgressButton
              label={t("Sending...")}
              done={state === "sent"}
              onFilled={(button) => {
                const root = rootRef.current;
                if (!root || !button) {
                  setCelebrated("sent");
                  return;
                }
                root.measureInWindow((x, y, width, height) => {
                  setOverlay({
                    frame: { x: 0, y: 0, width, height },
                    origin: { x: button.x - x, y: button.y - y, width: button.width, height: button.height },
                  });
                  setCelebrated("overlay");
                });
              }}
            />
          )}
        </View>
      </SafeView>
      {overlay && (
        <SuccessOverlay
          frame={overlay.frame}
          origin={overlay.origin}
          visible={phase === "overlay"}
          onHeld={() => {
            setCelebrated("sent");
          }}
          onHidden={() => {
            setOverlay(undefined);
          }}
        />
      )}
    </NativeView>
  );
}

function FadeOut({ children }: { children: ReactNode }) {
  const opacity = useSharedValue(1);
  useEffect(() => {
    opacity.value = withTiming(0, { duration: FADE, easing: easeFade });
  }, [opacity]);
  const style = useAnimatedStyle(() => ({ opacity: opacity.value }));
  return (
    <Animated.View style={style} pointerEvents="none" aria-hidden>
      {children}
    </Animated.View>
  );
}

function ProgressButton({
  label,
  done,
  onFilled,
}: {
  done: boolean;
  label: string;
  onFilled: (button?: Rect) => void;
}) {
  const theme = useTheme();
  const reduced = useReducedMotion();
  const progress = useSharedValue(0);
  const rotation = useSharedValue(0);
  const startedAtRef = useRef(0);
  const filledRef = useRef(onFilled);
  filledRef.current = onFilled;
  const buttonRef = useRef<React.ComponentRef<typeof NativeView>>(null);

  useEffect(() => {
    startedAtRef.current = Date.now();
    if (!reduced) progress.value = withTiming(0.9, { duration: FILL, easing: easeFill });
    rotation.value = withRepeat(withTiming(360, { duration: 1000, easing: Easing.linear }), -1, false);
    return () => {
      cancelAnimation(progress);
      cancelAnimation(rotation);
    };
  }, [progress, rotation, reduced]);

  useEffect(() => {
    if (!done) return;
    function filled() {
      const button = buttonRef.current;
      if (!button) {
        filledRef.current();
        return;
      }
      button.measureInWindow((x, y, width, height) => {
        filledRef.current({ x, y, width, height });
      });
    }
    if (reduced) {
      progress.value = 1;
      filled();
      return;
    }
    let finish: ReturnType<typeof setTimeout> | undefined;
    const wait = setTimeout(
      () => {
        progress.value = withTiming(1, { duration: FINISH, easing: easeFade });
        finish = setTimeout(filled, FINISH);
      },
      Math.max(0, FILL - (Date.now() - startedAtRef.current)),
    );
    return () => {
      clearTimeout(wait);
      clearTimeout(finish);
    };
  }, [done, progress, reduced]);

  const fill = useAnimatedStyle(() => ({ width: `${progress.value * 100}%` }));
  const spin = useAnimatedStyle(() => ({ transform: [{ rotate: `${rotation.value}deg` }] }));
  const iconSize = getTokens().iconSize.md.val;
  return (
    <NativeView ref={buttonRef} collapsable={false}>
      <Button primary width="100%" cursor="progress" aria-busy overflow="hidden" position="relative">
        <Animated.View
          pointerEvents="none"
          style={[styles.fill, { backgroundColor: theme.uiBrandPrimary.val }, fill]}
        />
        <Button.Text position="relative" zIndex={1}>
          {label}
        </Button.Text>
        <Animated.View style={[styles.above, spin]}>
          <Loader size={iconSize} strokeWidth={2} color="interactiveOnBaseBrandDefault" />
        </Animated.View>
      </Button>
    </NativeView>
  );
}

const AnimatedPath = Animated.createAnimatedComponent(Path);
const CHECK = "M4 12l5 5L20 6";
const CHECK_LENGTH = 5 * Math.SQRT2 + 11 * Math.SQRT2;

function SuccessOverlay({
  frame,
  origin,
  visible,
  onHeld,
  onHidden,
}: {
  frame: Rect;
  onHeld: () => void;
  onHidden: () => void;
  origin: Rect;
  visible: boolean;
}) {
  const theme = useTheme();
  const reduced = useReducedMotion();
  const rise = useSharedValue(reduced ? 1 : 0);
  const spread = useSharedValue(reduced ? 1 : 0);
  const opacity = useSharedValue(1);
  const draw = useSharedValue(reduced ? 1 : 0);
  const heldRef = useRef(onHeld);
  heldRef.current = onHeld;
  const hiddenRef = useRef(onHidden);
  hiddenRef.current = onHidden;

  useEffect(() => {
    if (!reduced) {
      rise.value = withTiming(1, { duration: GROW, easing: easeGrow });
      spread.value = withTiming(1, { duration: GROW, easing: easeGrow });
      draw.value = withDelay(GROW + DRAW_DELAY, withTiming(1, { duration: DRAW, easing: easeDraw }));
    }
    const checked = reduced ? 0 : GROW + DRAW_DELAY;
    const haptic = setTimeout(() => {
      if (Platform.OS !== "web") notificationAsync(NotificationFeedbackType.Success).catch(reportError);
    }, checked);
    const held = setTimeout(() => heldRef.current(), reduced ? REDUCED_HOLD : checked + DRAW + HOLD);
    return () => {
      clearTimeout(haptic);
      clearTimeout(held);
    };
  }, [rise, spread, draw, reduced]);

  useEffect(() => {
    if (visible) return;
    opacity.value = withTiming(0, { duration: FADE, easing: easeFade });
    const hidden = setTimeout(() => hiddenRef.current(), FADE);
    return () => clearTimeout(hidden);
  }, [visible, opacity]);

  const from = theme.uiBrandPrimary.val;
  const to = theme.interactiveBaseBrandDefault.val;
  const radius = getTokens().radius.r3.val;
  const right = frame.width - origin.x - origin.width;
  const bottom = frame.height - origin.y - origin.height;
  const grow = useAnimatedStyle(() => ({
    top: origin.y * (1 - rise.value),
    bottom: bottom * (1 - rise.value),
    left: origin.x * (1 - spread.value),
    right: right * (1 - spread.value),
    borderRadius: radius * (1 - spread.value),
    backgroundColor: interpolateColor((rise.value + spread.value) / 2, [0, 1], [from, to]),
    opacity: opacity.value,
  }));
  const stroke = useAnimatedProps(() => ({ strokeDashoffset: CHECK_LENGTH * (1 - draw.value) }));
  const size = getTokens().size.s8.val;
  return (
    <Animated.View pointerEvents={visible ? "auto" : "none"} style={[styles.overlay, grow]}>
      {visible && <StatusBar style="light" />}
      <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <AnimatedPath
          d={CHECK}
          stroke={theme.interactiveOnBaseBrandDefault.val}
          strokeWidth={1}
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeDasharray={CHECK_LENGTH}
          animatedProps={stroke}
        />
      </Svg>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  fill: { position: "absolute", left: 0, top: 0, bottom: 0 },
  above: { position: "relative", zIndex: 1 },
  overlay: { position: "absolute", alignItems: "center", justifyContent: "center", overflow: "hidden" },
});
