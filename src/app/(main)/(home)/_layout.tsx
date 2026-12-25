import React, { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import { useTranslation } from "react-i18next";
import { I18nManager, Platform, useWindowDimensions } from "react-native";
import { Gesture, GestureDetector, type TouchData } from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  Easing,
  interpolate,
  scrollTo,
  useAnimatedReaction,
  useAnimatedRef,
  useAnimatedStyle,
  useDerivedValue,
  useReducedMotion,
  useScrollOffset,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withSpring,
  withTiming,
  type AnimatedRef,
  type SharedValue,
} from "react-native-reanimated";
import { scheduleOnRN, scheduleOnUI } from "react-native-worklets";

import { selectionAsync } from "expo-haptics";
import { LinearGradient } from "expo-linear-gradient";
import { useFocusEffect, useRouter } from "expo-router";
import { TabSlot, TabTrigger, useTabsWithTriggers } from "expo-router/build/ui";
import Head from "expo-router/head";

import { getTokens, useTheme, XStack, YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import TabBarContext from "../../../components/context/TabBarContext";
import { availabilityOptions, flag } from "../../../components/qr/RateSheet";
import AnimatedView from "../../../components/shared/AnimatedView";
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
import useInsets from "../../../utils/useInsets";
import useIsBusiness from "../../../utils/useIsBusiness";
import usePendingOperations from "../../../utils/usePendingOperations";
import { emitTabPress, openAtTop } from "../../../utils/useTabPress";
import useTimeZone from "../../../utils/useTimeZone";

const tabs = [
  { name: "index", title: "Home", href: "/", Icon: Home },
  { name: "card", title: "Card", href: "/card", Icon: CreditCard },
  { name: "pay-mode", title: "Payments", href: "/pay-mode", Icon: CalendarCheck },
  { name: "activity", title: "Activity", href: "/activity", Icon: History },
] as const;

const pitch = 4000;
const web = Platform.OS === "web";

const TabItem = memo(function TabItem({
  Icon,
  index,
  selected,
  notifies,
}: {
  Icon: typeof Home;
  index: number;
  notifies: boolean;
  selected: SharedValue<number>;
}) {
  const focusedStyle = useAnimatedStyle(
    /* istanbul ignore next */ () => ({ opacity: selected.value === index ? 1 : 0 }),
  );
  return (
    <YStack alignItems="center" paddingVertical="s3">
      <YStack>
        {notifies && <Pending />}
        <Icon
          size={getTokens().iconSize.lg.val}
          strokeWidth={getTokens().iconStroke.lg.val}
          color="uiNeutralPlaceholder"
        />
        <AnimatedView position="absolute" top="s0" left="s0" style={focusedStyle}>
          <Icon
            size={getTokens().iconSize.lg.val}
            strokeWidth={getTokens().iconStroke.lg.val}
            color="uiNeutralPrimary"
          />
        </AnimatedView>
      </YStack>
    </YStack>
  );
});

export default function HomeLayout() {
  const { NavigationContent, navigation, state } = useTabsWithTriggers({
    triggers: tabs.map(({ name, href }) => ({ type: "internal", name, href })),
  });
  const { width } = useWindowDimensions();
  const [height, setHeight] = useState(0);
  const focused = tabs.findIndex(({ name }) => name === state.routes[state.index]?.name);
  const [initial] = useState(focused);
  const pager = useAnimatedRef<Animated.ScrollView>();
  return (
    <>
      {Platform.OS === "web" && (
        <Head>
          <title>Exa App</title>
          <meta name="description" content="Exactly what finance should be today" />
        </Head>
      )}
      <NavigationContent>
        <View flex={1}>
          <TabBarContext value={height}>
            {web ? (
              <TabSlot style={{ flex: 1 }} />
            ) : (
              <Animated.ScrollView
                ref={pager}
                horizontal
                scrollEnabled={false}
                snapToInterval={pitch}
                scrollsToTop={false}
                showsHorizontalScrollIndicator={false}
                style={{ direction: "ltr" }}
                contentOffset={{ x: initial * pitch, y: 0 }}
                contentContainerStyle={{ width: tabs.length * pitch }}
              >
                <TabSlot
                  detachInactiveScreens={false}
                  renderFn={(descriptor, { isFocused, loaded }) => (
                    <View
                      aria-hidden={!isFocused}
                      collapsable={false}
                      position="absolute"
                      top="s0"
                      bottom="s0"
                      left={tabs.findIndex(({ name }) => name === descriptor.route.name) * pitch}
                      width={width}
                      direction={I18nManager.isRTL ? "rtl" : "ltr"}
                    >
                      {loaded && descriptor.render()}
                    </View>
                  )}
                />
              </Animated.ScrollView>
            )}
          </TabBarContext>
          <TabBar focused={focused} navigation={navigation} onHeight={setHeight} pager={pager} />
        </View>
      </NavigationContent>
    </>
  );
}

const TabBar = memo(function TabBar({
  focused,
  navigation,
  onHeight,
  pager,
}: {
  focused: number;
  navigation: ReturnType<typeof useTabsWithTriggers>["navigation"];
  onHeight: (height: number) => void;
  pager: AnimatedRef<Animated.ScrollView>;
}) {
  const { t } = useTranslation();
  const router = useRouter();
  const business = useIsBusiness();
  const timeZone = useTimeZone();
  const { data: pay } = useQuery({ ...availabilityOptions(timeZone), enabled: !business });
  const { data: introSeen } = useQuery<boolean>({ queryKey: ["settings", "pay-intro-seen"] });
  const { data: payOpened } = useQuery<boolean>({ queryKey: ["settings", "pay-opened"] });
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
  const [layout, setLayout] = useState({ width: 0, height: 0, initial: focused });
  const { width, height, initial } = layout;
  const current = useSharedValue(focused);
  const mounted = useSharedValue<Record<number, boolean>>({ [focused]: true });
  const touched = useSharedValue(-1);
  const pressed = useSharedValue(-1);
  const lifts = useSharedValue(0);
  const selected = useDerivedValue(
    /* istanbul ignore next */ () => (pressed.value === -1 ? current.value : pressed.value),
  );
  const liftRef = useRef({ count: 0, index: focused });
  const focusedRef = useRef(focused);
  useLayoutEffect(() => {
    const { count, index } = liftRef.current;
    if (!web && index !== focused && lifts.value === count) {
      pager.current?.scrollTo({ x: focused * pitch, animated: false });
    }
    liftRef.current.index = focused;
    focusedRef.current = focused;
    requestAnimationFrame(() => {
      scheduleOnUI(
        /* istanbul ignore next */ () => {
          mounted.value = { ...mounted.value, [focused]: true };
          if (lifts.value === count) current.value = focused;
          if (!web) scrollTo(pager, current.value * pitch, 0, false);
        },
      );
    });
  }, [current, focused, lifts, mounted, pager]);
  const scrolled = useScrollOffset(web ? null : pager);
  useAnimatedReaction(
    /* istanbul ignore next */ () => Math.abs(scrolled.value - Math.round(scrolled.value / pitch) * pitch) > 1,
    /* istanbul ignore next */ (strayed) => {
      if (strayed) scrollTo(pager, current.value * pitch, 0, false);
    },
  );
  const barRef = useRef<ComponentRef<typeof XStack>>(null);
  function measure() {
    const next = barRef.current?.getBoundingClientRect();
    if (!next?.width || Math.abs(next.width - width) < 1) return;
    setLayout({ width: next.width, height: next.height, initial: width === 0 ? focused : selected.value }); // eslint-disable-line @eslint-react/set-state-in-effect -- width before paint
  }
  useLayoutEffect(measure);
  const highlight = useAnimatedRef<Animated.ScrollView>();
  const step = width / tabs.length;
  const press = useCallback(
    (index: number) => {
      const tab = tabs[index];
      if (!tab) return;
      selectionAsync().catch(reportError);
      const state = navigation.getState();
      const open = state.routes[state.index]?.name === tab.name;
      (open && index === focusedRef.current ? reload() : Promise.resolve(false))
        .then((reloaded) => {
          if (!reloaded) emitTabPress(tab.name, open || web);
        })
        .catch(reportError);
      if (!open && !web) navigation.jumpTo(tab.name);
    },
    [navigation],
  );
  const touch = useMemo(() => {
    const names = tabs.map(({ name }) => name);
    function lift(count: number, index: number) {
      liftRef.current = { count, index };
      press(index);
    }
    return Gesture.Manual()
      .enabled(!web)
      .hitSlop({ top: 4, bottom: 4 })
      .onTouchesDown(
        /* istanbul ignore next */ ({ changedTouches: [finger], numberOfTouches }, manager) => {
          if (!finger || numberOfTouches > 1) return;
          const index = Math.floor(finger.x / step);
          if (!mounted.value[index]) {
            manager.fail();
            return;
          }
          touched.value = index;
          pressed.value = index;
          manager.activate();
        },
      )
      .onTouchesMove(
        /* istanbul ignore next */ ({ changedTouches }) => {
          const finger = firstFinger(changedTouches);
          if (!finger || touched.value === -1) return;
          const x = finger.x - touched.value * step;
          const inside = x >= -20 && x <= step + 20 && finger.y >= -24 && finger.y <= height + 34;
          pressed.value = inside ? touched.value : -1;
        },
      )
      .onTouchesUp(
        /* istanbul ignore next */ ({ changedTouches }, manager) => {
          if (!firstFinger(changedTouches)) return;
          const name = names[pressed.value];
          if (name) {
            if (pressed.value !== current.value) openAtTop(name);
            current.value = pressed.value;
            scrollTo(pager, pressed.value * pitch, 0, false);
            lifts.value += 1;
            scheduleOnRN(lift, lifts.value, pressed.value);
          }
          touched.value = -1;
          pressed.value = -1;
          manager.end();
        },
      )
      .onTouchesCancelled(
        /* istanbul ignore next */ (_, manager) => {
          touched.value = -1;
          pressed.value = -1;
          manager.fail();
        },
      );
  }, [current, height, lifts, mounted, pager, press, pressed, step, touched]);
  const span = step * (tabs.length - 1);
  const offset = span - initial * step;
  useLayoutEffect(() => {
    if (web) highlight.current?.scrollTo({ x: offset, animated: false });
  }, [highlight, offset]);
  const position = useDerivedValue(
    /* istanbul ignore next */ () => withSpring(selected.value, { mass: 1.2, stiffness: 675, damping: 56.9 }),
  );
  useAnimatedReaction(
    /* istanbul ignore next */ () => ({ position: position.value, span }),
    /* istanbul ignore next */ (next, previous) => {
      if (previous?.span) scrollTo(highlight, span - next.position * step, 0, false);
    },
  );
  const introducing =
    !business && pay?.available === true && (introSeen === false || intro) && prompting === false && focused === 0;
  useFocusEffect(
    useCallback(() => {
      if (!introducing) return;
      const linear = (duration: number) => ({ duration, easing: Easing.linear });
      setIntro(true);
      queryClient.setQueryData(["settings", "pay-intro-seen"], true);
      enter.value = withDelay(900, withTiming(1, linear(500)));
      badge.value = withDelay(
        1050,
        withSequence(withTiming(1, linear(500)), withDelay(1250, withTiming(2, linear(450)))),
      );
      swap.value = withDelay(2800, withTiming(1, linear(450)));
      reveal.value = withDelay(2800, withTiming(1, linear(570)));
      leave.value = withDelay(7800, withTiming(1, linear(500)));
      if (!reduced) {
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
    }, [introducing, reduced, enter, badge, swap, reveal, leave, shimmer, nudge]),
  );
  const ringing = !business && pay?.available === true && payOpened === false && !reduced;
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
  const attending = !business && pay?.available === true && payOpened === true && focused === 0 && !intro && !reduced;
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
  const flagsStyle = useAnimatedStyle(
    /* istanbul ignore next */ () => {
      const progress = interpolate(reveal.value * 570, [60, 510], [0, 1], "clamp");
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
  const names = (pay?.currencies ?? []).map((currency) =>
    currency === "ARS" ? t("Argentina") : currency === "BRL" ? t("Brazil") : currency,
  );
  function openPay() {
    selectionAsync().catch(reportError);
    setIntro(false);
    queryClient.setQueryData(["settings", "pay-intro-seen"], true);
    queryClient.setQueryData(["settings", "pay-opened"], true);
    router.push(pay?.available ? "/qr" : "/qr/setup");
  }
  return (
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
          overflow="hidden"
        >
          <AnimatedView flex={1} style={tabsStyle}>
            <GestureDetector gesture={touch}>
              <XStack
                ref={barRef}
                flex={1}
                direction="ltr"
                role="tablist"
                onLayout={() => {
                  measure();
                  if (web) highlight.current?.scrollTo({ x: span - focused * step, animated: false });
                }}
              >
                {width === 0 ? (
                  <View
                    position="absolute"
                    top={-7}
                    bottom={-7}
                    left={`${(focused * 100) / tabs.length}%`}
                    right={`${((tabs.length - 1 - focused) * 100) / tabs.length}%`}
                    marginHorizontal={-6}
                    borderRadius="r_0"
                    backgroundColor="interactiveDisabled"
                  />
                ) : (
                  <Animated.ScrollView
                    ref={highlight}
                    horizontal
                    scrollEnabled={false}
                    showsHorizontalScrollIndicator={false}
                    pointerEvents="none"
                    aria-hidden
                    scrollsToTop={false}
                    scrollEventThrottle={60_000}
                    contentOffset={{ x: offset, y: 0 }}
                    style={{ position: "absolute", top: -7, bottom: -7, left: -6, right: -6 }}
                    contentContainerStyle={{ width: pitch * 2, paddingLeft: span }}
                  >
                    <View width={step + 12} borderRadius="r_0" backgroundColor="interactiveDisabled" />
                  </Animated.ScrollView>
                )}
                {tabs.map(({ name, title, href, Icon }, index) => (
                  <TabTrigger
                    key={name}
                    name={name}
                    href={href}
                    role="tab"
                    aria-label={t(title)}
                    aria-selected={index === focused}
                    hitSlop={{ top: 4, bottom: 4 }}
                    style={{ flex: 1 }}
                    delayLongPress={1e9}
                    onPress={(event) => {
                      if (!web) event.preventDefault();
                      if (!web && index !== focused) scheduleOnUI(openAtTop, name);
                      press(index);
                    }}
                  >
                    <TabItem Icon={Icon} index={index} selected={selected} notifies={name === "activity"} />
                  </TabTrigger>
                ))}
              </XStack>
            </GestureDetector>
          </AnimatedView>
          {intro && (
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
              backgroundColor="backgroundMild"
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
                  <Text footnote emphasized color="uiNeutralPrimary">
                    {t("Pay with QR in")}
                  </Text>
                </AnimatedView>
                <AnimatedView style={flagsStyle}>
                  <Text footnote>{pay?.currencies.map((currency) => flag(currency)).join("")}</Text>
                </AnimatedView>
                <AnimatedView style={arrowStyle}>
                  <ArrowRight size={20} color="interactiveBaseBrandDefault" />
                </AnimatedView>
              </XStack>
            </AnimatedView>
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
  );
});

function Pending() {
  const { pending } = usePendingOperations();
  return pending > 0 ? <StatusIndicator type="notification" /> : null;
}

/* istanbul ignore next */
function firstFinger(touches: TouchData[]) {
  "worklet";
  return touches.find(({ id }) => id === 0);
}
