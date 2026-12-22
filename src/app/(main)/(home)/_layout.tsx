import React, { memo, useCallback, useRef, useState, type ComponentRef } from "react";
import { useTranslation } from "react-i18next";
import { Animated, Platform, type View as NativeView } from "react-native";
import {
  cancelAnimation,
  Easing,
  interpolate,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withTiming,
} from "react-native-reanimated";

import { BlurTargetView } from "expo-blur";
import { selectionAsync } from "expo-haptics";
import { LinearGradient } from "expo-linear-gradient";
import { useFocusEffect, useRouter } from "expo-router";
import { TabSlot, TabTrigger, useTabsWithTriggers } from "expo-router/build/ui/index";
import Head from "expo-router/head";

import { getTokens, useTheme, XStack, YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import TabBarContext from "../../../components/context/TabBarContext";
import { availabilityOptions, countryName } from "../../../components/qr/RateSheet";
import AnimatedView from "../../../components/shared/AnimatedView";
import Animation from "../../../components/shared/Animation";
import Lens, { useLens } from "../../../components/shared/Lens";
import ProgressiveBlur from "../../../components/shared/ProgressiveBlur";
import StatusIndicator from "../../../components/shared/StatusIndicator";
import Text from "../../../components/shared/Text";
import View from "../../../components/shared/View";
import { ArrowRight } from "../../../generated/icons/ArrowRight";
import { CalendarCheck } from "../../../generated/icons/CalendarCheck";
import { CreditCard } from "../../../generated/icons/CreditCard";
import { History } from "../../../generated/icons/History";
import { Home } from "../../../generated/icons/Home";
import { QrCode } from "../../../generated/icons/QrCode";
import queryClient from "../../../utils/queryClient";
import reportError from "../../../utils/reportError";
import { reload } from "../../../utils/update";
import useAccount from "../../../utils/useAccount";
import useInsets from "../../../utils/useInsets";
import useIsBusiness from "../../../utils/useIsBusiness";
import usePendingOperations from "../../../utils/usePendingOperations";
import { emitTabPress } from "../../../utils/useTabPress";
import useTimeZone from "../../../utils/useTimeZone";

const tabs = [
  { name: "index", title: "Home", href: "/", Icon: Home, artboard: "Home" },
  { name: "card", title: "Card", href: "/card", Icon: CreditCard, artboard: "CreditCard" },
  { name: "pay-mode", title: "Payments", href: "/pay-mode", Icon: CalendarCheck, artboard: "CalendarCheck" },
  { name: "activity", title: "Activity", href: "/activity", Icon: History, artboard: "History" },
] as const;

function TabItem({
  artboard,
  Icon,
  isFocused,
  light,
  notifies,
  scale,
}: {
  artboard: string;
  Icon: typeof Home;
  isFocused: boolean;
  light: Animated.Value;
  notifies: boolean;
  scale: Animated.AnimatedAddition;
}) {
  const { lg: size } = getTokens().iconSize;
  const { lg: strokeWidth } = getTokens().iconStroke;
  const icon = <Icon size={size.val} strokeWidth={strokeWidth.val} color="uiNeutralPrimary" />;
  return (
    <YStack alignItems="center" paddingVertical="s3">
      <Animated.View style={{ transform: [{ scale }] }}>
        {notifies && <Pending />}
        <Animated.View style={{ opacity: Animated.subtract(1, light) }}>
          <Icon size={size.val} strokeWidth={strokeWidth.val} color="uiNeutralPlaceholder" />
        </Animated.View>
        <Animated.View style={{ position: "absolute", opacity: light }}>
          {isFocused ? (
            <Animation name="tabs" artboard={artboard} width={size.val} height={size.val} fallback={icon} />
          ) : (
            icon
          )}
        </Animated.View>
      </Animated.View>
    </YStack>
  );
}

export default function HomeLayout() {
  "use no memo"; // HACK expo-router only gives tab screens their new params when this layout renders its content again
  const { NavigationContent, state } = useTabsWithTriggers({
    triggers: tabs.map(({ name, href }) => ({ type: "internal", name, href })),
  });
  const [height, setHeight] = useState(0);
  const blurRef = useRef<ComponentRef<typeof NativeView>>(null);
  return (
    <>
      {Platform.OS === "web" && (
        <Head>
          <title>Exa App</title>
          <meta
            name="description"
            content="Get your Visa Signature Exa Credit Card and access to fixed interest loans"
          />
        </Head>
      )}
      <NavigationContent>
        <View flex={1}>
          <BlurTargetView ref={blurRef} style={{ flex: 1 }}>
            <TabBarContext value={height}>
              <TabSlot style={{ flex: 1 }} />
            </TabBarContext>
          </BlurTargetView>
          {height > 0 && <ProgressiveBlur height={height + 24} color="backgroundMild" target={blurRef} />}
          <TabBar
            focused={tabs.findIndex(({ name }) => name === state.routes[state.index]?.name)}
            onHeight={setHeight}
          />
        </View>
      </NavigationContent>
    </>
  );
}

const TabBar = memo(function TabBar({ focused, onHeight }: { focused: number; onHeight: (height: number) => void }) {
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const router = useRouter();
  const business = useIsBusiness();
  const timeZone = useTimeZone();
  const { data: pay } = useQuery({ ...availabilityOptions(timeZone), enabled: !business });
  const { address } = useAccount();
  const { data: introSeen } = useQuery<boolean>({
    queryKey: ["settings", "pay-intro-seen", address],
    initialData: () => queryClient.getQueryData<boolean>(["settings", "pay-intro-seen"]) ?? false,
    enabled: !!address,
  });
  const { data: payOpened } = useQuery<boolean>({
    queryKey: ["settings", "pay-opened", address],
    initialData: () => queryClient.getQueryData<boolean>(["settings", "pay-opened"]) ?? false,
    enabled: !!address,
  });
  const { data: prompting } = useQuery<boolean>({ queryKey: ["onesignal", "prompt"] });
  const [intro, setIntro] = useState(false);
  const reduced = useReducedMotion();
  const theme = useTheme();
  const enter = useSharedValue(0);
  const badge = useSharedValue(0);
  const swap = useSharedValue(0);
  const reveal = useSharedValue(0);
  const leave = useSharedValue(0);
  const shimmer = useSharedValue(0);
  const nudge = useSharedValue(0);
  const ring = useSharedValue(0);
  const attention = useSharedValue(0);
  const [button, setButton] = useState(0);
  const insets = useInsets();
  const [bar, setBar] = useState({ width: 0, height: 0 });
  const lens = useLens(focused, tabs);
  const introducing =
    !business && !!address && pay?.available === true && (!introSeen || intro) && prompting === false && focused === 0;
  useFocusEffect(
    useCallback(() => {
      if (!introducing) return;
      const linear = (duration: number) => ({ duration, easing: Easing.linear });
      setIntro(true);
      queryClient.setQueryData(["settings", "pay-intro-seen", address], true);
      if (reduced) {
        enter.value = 1;
        badge.value = 2;
        swap.value = 1;
        reveal.value = 1;
      } else {
        enter.value = withDelay(900, withTiming(1, linear(500)));
        badge.value = withDelay(
          1050,
          withSequence(withTiming(1, linear(500)), withDelay(1250, withTiming(2, linear(450)))),
        );
        swap.value = withDelay(2800, withTiming(1, linear(450)));
        reveal.value = withDelay(2800, withTiming(1, linear(570)));
        leave.value = withDelay(7800, withTiming(1, linear(500)));
        shimmer.value = withDelay(3500, withRepeat(withTiming(1, linear(3400)), -1));
        nudge.value = withDelay(3800, withRepeat(withTiming(1, linear(1600)), -1));
      }
      const end = setTimeout(() => setIntro(false), 8300);
      return () => {
        clearTimeout(end);
        for (const value of [enter, badge, swap, reveal, leave, shimmer, nudge]) {
          cancelAnimation(value);
          value.value = 0;
        }
        setIntro(false);
      };
    }, [introducing, address, reduced, enter, badge, swap, reveal, leave, shimmer, nudge]),
  );
  const ringing = !business && !!address && pay?.available === true && !payOpened && !reduced;
  useFocusEffect(
    useCallback(() => {
      if (!ringing) return;
      ring.value = withDelay(1500, withRepeat(withTiming(1, { duration: 2200, easing: Easing.linear }), -1));
      return () => {
        cancelAnimation(ring);
        ring.value = 0;
      };
    }, [ringing, ring]),
  );
  const attending = !business && pay?.available === true && payOpened && focused === 0 && !intro && !reduced;
  useFocusEffect(
    useCallback(() => {
      if (!attending) return;
      attention.value = withDelay(1500, withRepeat(withTiming(1, { duration: 10_000, easing: Easing.linear }), -1));
      return () => {
        cancelAnimation(attention);
        attention.value = 0;
      };
    }, [attending, attention]),
  );
  const haloStyle = useAnimatedStyle(
    /* istanbul ignore next */ () => {
      const progress = interpolate(attention.value * 10_000, [0, 1200], [0, 1], "clamp");
      const grow = Easing.out(Easing.ease)(progress);
      return {
        opacity: attention.value === 0 ? 0 : 0.45 * (1 - grow),
        transform: [{ scale: button > 0 ? 1 + (28 * grow) / button : 1 }],
      };
    },
  );
  const scanStyle = useAnimatedStyle(
    /* istanbul ignore next */ () => {
      const progress = interpolate(attention.value * 10_000, [0, 1200], [0, 1], "clamp");
      return {
        opacity: attention.value === 0 ? 0 : interpolate(progress, [0, 0.15, 0.85, 1], [0, 1, 1, 0]),
        transform: [{ translateY: 40 * Easing.inOut(Easing.ease)(progress) }],
      };
    },
  );
  const iconStyle = useAnimatedStyle(
    /* istanbul ignore next */ () => {
      const elapsed = attention.value * 10_000;
      const move = Easing.bezierFn(0.7, 0, 0.3, 1);
      return {
        transform: [
          {
            scale:
              1 +
              0.1 *
                (elapsed <= 480
                  ? move(elapsed / 480)
                  : elapsed <= 1200
                    ? 1 - move(Math.max(0, elapsed - 720) / 480)
                    : 0),
          },
        ],
      };
    },
  );
  const tabsStyle = useAnimatedStyle(
    /* istanbul ignore next */ () => {
      const move = Easing.bezierFn(0.7, 0, 0.3, 1);
      return {
        opacity: 1 - Easing.ease(enter.value) + Easing.ease(leave.value),
        transform: [{ translateY: reduced ? 0 : 10 * (move(enter.value) - move(leave.value)) }],
      };
    },
  );
  const pillStyle = useAnimatedStyle(
    /* istanbul ignore next */ () => {
      const move = Easing.bezierFn(0.7, 0, 0.3, 1);
      return {
        opacity: (reduced ? Easing.ease(enter.value) : 1) * (1 - Easing.ease(leave.value)),
        transform: [
          { translateY: reduced ? 0 : `${100 * (1 - move(enter.value))}%` },
          { translateY: reduced ? 0 : 10 * move(leave.value) },
        ],
      };
    },
  );
  const dimStyle = useAnimatedStyle(
    /* istanbul ignore next */ () => ({ opacity: 0.6 * (Easing.ease(enter.value) - Easing.ease(leave.value)) }),
  );
  const brandStyle = useAnimatedStyle(/* istanbul ignore next */ () => ({ opacity: 1 - Easing.ease(swap.value) }));
  const badgeStyle = useAnimatedStyle(
    /* istanbul ignore next */ () => {
      const move = Easing.bezierFn(0.7, 0, 0.3, 1);
      const out = Math.max(0, badge.value - 1);
      return {
        opacity: Easing.ease(Math.min(1, badge.value)) - Easing.ease(out),
        transform: [{ translateY: reduced ? 0 : 14 * (1 - move(Math.min(1, badge.value))) - 14 * move(out) }],
      };
    },
  );
  const textStyle = useAnimatedStyle(
    /* istanbul ignore next */ () => {
      const progress = interpolate(reveal.value * 570, [0, 450], [0, 1], "clamp");
      return {
        opacity: Easing.ease(progress),
        transform: [{ translateY: reduced ? 0 : 10 * (1 - Easing.bezierFn(0.7, 0, 0.3, 1)(progress)) }],
      };
    },
  );
  const arrowStyle = useAnimatedStyle(
    /* istanbul ignore next */ () => {
      const progress = interpolate(reveal.value * 570, [120, 570], [0, 1], "clamp");
      return {
        opacity: Easing.ease(progress),
        transform: [
          { translateY: reduced ? 0 : 10 * (1 - Easing.bezierFn(0.7, 0, 0.3, 1)(progress)) },
          { translateX: 4 * Easing.bezierFn(0.42, 0, 0.58, 1)(Math.max(0, 1 - Math.abs(nudge.value - 0.3) / 0.3)) },
        ],
      };
    },
  );
  const shimmerStyle = useAnimatedStyle(
    /* istanbul ignore next */ () => ({
      transform: [
        {
          translateX: `${-100 + 350 * Easing.bezierFn(0.42, 0, 0.58, 1)(Math.min(1, shimmer.value / 0.55))}%`,
        },
      ],
    }),
  );
  const ringStyle = useAnimatedStyle(
    /* istanbul ignore next */ () => {
      const progress = Easing.bezierFn(0, 0, 0.58, 1)(Math.min(1, ring.value / 0.8));
      return {
        opacity: ring.value === 0 ? 0 : 0.7 * (1 - progress),
        transform: [{ scale: 1 + 0.45 * progress }],
      };
    },
  );
  const names = (pay?.currencies ?? []).map((currency) => countryName(currency, language));
  function openPay() {
    selectionAsync().catch(reportError);
    setIntro(false);
    queryClient.setQueryData(["settings", "pay-intro-seen", address], true);
    queryClient.setQueryData(["settings", "pay-opened", address], true);
    router.navigate(pay?.available ? "/qr" : "/qr/setup");
  }
  return (
    <>
      {intro && !reduced && (
        <AnimatedView
          position="absolute"
          top="s0"
          left="s0"
          right="s0"
          bottom="s0"
          backgroundColor="grayscaleLight12"
          pointerEvents="none"
          style={dimStyle}
        />
      )}
      <YStack
        position="absolute"
        bottom="s0"
        left="s0"
        right="s0"
        pointerEvents="box-none"
        paddingLeft={insets.left}
        paddingRight={insets.right}
        paddingBottom={Math.max(insets.bottom, getTokens().space.s6.val)}
        onLayout={({ nativeEvent }) => {
          if (nativeEvent.layout.height > 0) onHeight(nativeEvent.layout.height);
        }}
      >
        <XStack marginHorizontal="s4" gap="s3_5" alignItems="center">
          <XStack
            flex={1}
            padding="s3"
            borderRadius="r_0"
            borderWidth={1}
            borderColor="borderNeutralMild"
            backgroundColor="backgroundSoft"
          >
            <AnimatedView flex={1} style={tabsStyle}>
              <XStack flex={1} role="tablist" onLayout={({ nativeEvent }) => setBar(nativeEvent.layout)}>
                {focused !== -1 && bar.width > 0 && (
                  <Lens lens={lens} step={bar.width / tabs.length} height={bar.height} />
                )}
                {lens.items.map(({ name, title, href, Icon, artboard, light, scale }, index) => (
                  <TabTrigger
                    key={name}
                    name={name}
                    href={href}
                    role="tab"
                    aria-label={t(title)}
                    aria-selected={index === focused}
                    hitSlop={{ top: 4, bottom: 4 }}
                    style={{ flex: 1 }}
                    onPressIn={() => lens.hold(index)}
                    onPressOut={() => lens.release()}
                    onPress={() => {
                      lens.open(index);
                      selectionAsync().catch(reportError);
                      (index === focused ? reload() : Promise.resolve(false))
                        .then((reloaded) => {
                          if (!reloaded) emitTabPress(name);
                        })
                        .catch(reportError);
                    }}
                  >
                    <TabItem
                      artboard={artboard}
                      Icon={Icon}
                      isFocused={index === focused}
                      light={light}
                      notifies={name === "activity"}
                      scale={scale}
                    />
                  </TabTrigger>
                ))}
              </XStack>
            </AnimatedView>
            {intro && (
              <View
                position="absolute"
                top="s0"
                left="s0"
                right="s0"
                bottom="s0"
                overflow="hidden"
                borderRadius="r_0"
                pointerEvents="box-none"
              >
                <AnimatedView
                  role="button"
                  tabIndex={0}
                  aria-label={t("Pay with QR in {{countries}}", {
                    countries:
                      names.length > 1
                        ? t("{{first}} and {{second}}", {
                            first: names.slice(0, -1).join(", "),
                            second: names.at(-1),
                          })
                        : names.join(""),
                  })}
                  position="absolute"
                  top="s0"
                  left="s0"
                  right="s0"
                  bottom="s0"
                  overflow="hidden"
                  borderRadius="r_0"
                  backgroundColor="backgroundSoft"
                  cursor="pointer"
                  onPress={openPay}
                  style={pillStyle}
                >
                  <AnimatedView
                    position="absolute"
                    top="s0"
                    left="s0"
                    right="s0"
                    bottom="s0"
                    backgroundColor="interactiveBaseBrandDefault"
                    style={brandStyle}
                  />
                  <AnimatedView position="absolute" top="s0" bottom="s0" left="s0" width="40%" style={shimmerStyle}>
                    <LinearGradient
                      start={{ x: 0, y: 0.5 }}
                      end={{ x: 1, y: 0.5 }}
                      colors={[
                        `${theme.uiNeutralSecondary.val}00`,
                        `${theme.uiNeutralSecondary.val}1A`,
                        `${theme.uiNeutralSecondary.val}00`,
                      ]}
                      style={{ flex: 1 }}
                    />
                  </AnimatedView>
                  <AnimatedView
                    position="absolute"
                    top="s0"
                    left="s0"
                    right="s0"
                    bottom="s0"
                    alignItems="center"
                    justifyContent="center"
                    style={badgeStyle}
                  >
                    <Text callout fontWeight="600" color="interactiveOnBaseBrandDefault">
                      {t("NEW")}
                    </Text>
                  </AnimatedView>
                  <XStack flex={1} gap="s3" alignItems="center" justifyContent="center">
                    <AnimatedView style={textStyle}>
                      <Text headline emphasized color="uiNeutralPrimary">
                        {t("Pay with QR")}
                      </Text>
                    </AnimatedView>
                    <AnimatedView style={arrowStyle}>
                      <ArrowRight size={getTokens().iconSize.lg.val} color="interactiveBaseBrandDefault" />
                    </AnimatedView>
                  </XStack>
                </AnimatedView>
              </View>
            )}
          </XStack>
          {!business && (pay?.available === true || pay?.step !== undefined) && (
            <View onLayout={({ nativeEvent }) => setButton(nativeEvent.layout.width)}>
              <AnimatedView
                position="absolute"
                top="s0"
                left="s0"
                right="s0"
                bottom="s0"
                borderRadius="r_0"
                backgroundColor="interactiveBaseBrandDefault"
                pointerEvents="none"
                style={haloStyle}
              />
              <YStack
                role="button"
                tabIndex={0}
                aria-label={t("Pay with QR")}
                padding="s3_5"
                alignItems="center"
                justifyContent="center"
                borderRadius="r_0"
                borderWidth={2}
                borderColor="interactiveOnBaseBrandDefault"
                backgroundColor="interactiveBaseBrandDefault hover:interactiveBaseBrandHover press:interactiveBaseBrandPressed"
                cursor="pointer"
                onPress={openPay}
              >
                <AnimatedView
                  position="absolute"
                  top={-2}
                  left={-2}
                  right={-2}
                  bottom={-2}
                  borderRadius="r_0"
                  borderWidth={2}
                  borderColor="interactiveBaseBrandDefault"
                  pointerEvents="none"
                  style={ringStyle}
                />
                <AnimatedView style={iconStyle}>
                  <QrCode size={40} strokeWidth={getTokens().iconStroke.lg.val} color="interactiveOnBaseBrandDefault" />
                </AnimatedView>
                <AnimatedView
                  position="absolute"
                  top={getTokens().space.s3_5.val - 1}
                  left={getTokens().space.s3_5.val - 1}
                  right={getTokens().space.s3_5.val - 1}
                  height={2}
                  borderRadius="r_0"
                  backgroundColor="interactiveOnBaseBrandDefault"
                  pointerEvents="none"
                  style={[{ boxShadow: "0 0 8px 2px rgba(255, 255, 255, 0.75)" }, scanStyle]}
                />
              </YStack>
            </View>
          )}
        </XStack>
      </YStack>
    </>
  );
});

function Pending() {
  const { pending } = usePendingOperations();
  return pending > 0 ? <StatusIndicator type="notification" /> : null;
}
