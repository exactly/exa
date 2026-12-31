import React, {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
} from "react";
import { useTranslation } from "react-i18next";
import { AccessibilityInfo, I18nManager, View as NativeView, Platform, useWindowDimensions } from "react-native";
import {
  GestureDetector,
  GestureStateManager,
  PointerType,
  useHoverGesture,
  useManualGesture,
} from "react-native-gesture-handler";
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

import { BlurTargetView } from "expo-blur";
import { selectionAsync } from "expo-haptics";
import { LinearGradient } from "expo-linear-gradient";
import { useFocusEffect, unstable_useIsNavigating as useIsNavigating, useRouter } from "expo-router";
import { TabSlot, TabTrigger, useTabsWithTriggers } from "expo-router/build/ui/index";
import Head from "expo-router/head";

import { getTokens, useTheme, XStack, YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import TabBarContext from "../../../components/context/TabBarContext";
import { availabilityOptions, countryName } from "../../../components/qr/RateSheet";
import AnimatedView from "../../../components/shared/AnimatedView";
import Animation from "../../../components/shared/Animation";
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
import { requestRating } from "../../../utils/useRating";
import { emitTabPress, openAtTop } from "../../../utils/useTabPress";
import useTimeZone from "../../../utils/useTimeZone";

const tabs = [
  { name: "index", title: "Home", href: "/", Icon: Home, artboard: "Home" },
  { name: "card", title: "Card", href: "/card", Icon: CreditCard, artboard: "CreditCard" },
  { name: "pay-mode", title: "Payments", href: "/pay-mode", Icon: CalendarCheck, artboard: "CalendarCheck" },
  { name: "activity", title: "Activity", href: "/activity", Icon: History, artboard: "History" },
] as const;

const pitch = 4000;
const web = Platform.OS === "web";

function TabItem({
  artboard,
  Icon,
  index,
  isFocused,
  notifies,
  selected,
}: {
  artboard: string;
  Icon: typeof Home;
  index: number;
  isFocused: boolean;
  notifies: boolean;
  selected: SharedValue<number>;
}) {
  const reduced = useReducedMotion();
  const [active, setActive] = useState(isFocused);
  useAnimatedReaction(
    /* istanbul ignore next */ () => selected.get() === index,
    /* istanbul ignore next */ (current, previous) => {
      if (current !== previous) scheduleOnRN(setActive, current);
    },
  );
  const light = useDerivedValue(
    /* istanbul ignore next */ () =>
      withTiming(selected.get() === index ? 1 : 0, { duration: reduced ? 0 : 150, easing: Easing.linear }),
  );
  const idleStyle = useAnimatedStyle(/* istanbul ignore next */ () => ({ opacity: 1 - light.get() }));
  const activeStyle = useAnimatedStyle(/* istanbul ignore next */ () => ({ opacity: light.get() }));
  const { lg: size } = getTokens().iconSize;
  const { lg: strokeWidth } = getTokens().iconStroke;
  return (
    <YStack alignItems="center" paddingVertical="s3">
      <YStack>
        {notifies && <Pending />}
        <AnimatedView style={idleStyle}>
          <Icon size={size.val} strokeWidth={strokeWidth.val} color="uiNeutralPlaceholder" />
        </AnimatedView>
        <AnimatedView position="absolute" style={activeStyle}>
          <Animation
            name="tabs"
            artboard={artboard}
            trigger={active || isFocused ? "draw" : undefined}
            width={size.val}
            height={size.val}
            fallback={<Icon size={size.val} strokeWidth={strokeWidth.val} color="uiNeutralPrimary" />}
          />
        </AnimatedView>
      </YStack>
    </YStack>
  );
}

export default function HomeLayout() {
  "use no memo"; // HACK expo-router only gives tab screens their new params when this layout renders its content again
  const { NavigationContent, navigation, state } = useTabsWithTriggers({
    triggers: tabs.map(({ name, href }) => ({ type: "internal", name, href })),
  });
  const { width } = useWindowDimensions();
  const [height, setHeight] = useState(0);
  const blurRef = useRef<ComponentRef<typeof NativeView>>(null);
  const focused = tabs.findIndex(({ name }) => name === state.routes[state.index]?.name);
  const [initial] = useState(focused);
  const pager = useAnimatedRef<Animated.ScrollView>();
  const [reading, setReading] = useState(false);
  const [pointing, setPointing] = useState(false);
  const exploring = reading || pointing;
  useEffect(() => {
    if (Platform.OS !== "android") return;
    AccessibilityInfo.isScreenReaderEnabled().then(setReading).catch(reportError);
    const subscription = AccessibilityInfo.addEventListener("screenReaderChanged", setReading);
    return () => subscription.remove();
  }, []);
  const hover = useHoverGesture({
    enabled: Platform.OS === "android" && !exploring,
    onBegin: /* istanbul ignore next */ ({ handlerTag, pointerType }) => {
      "worklet";
      if (pointerType === PointerType.MOUSE) scheduleOnRN(setPointing, true);
      GestureStateManager.fail(handlerTag);
    },
  });
  return (
    <>
      {web && (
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
          <BlurTargetView
            ref={blurRef}
            style={{ flex: 1 }}
            onFocus={() => {
              if (Platform.OS === "android") setPointing(true);
            }}
          >
            <TabBarContext value={height}>
              {web ? (
                <TabSlot style={{ flex: 1 }} />
              ) : (
                <GestureDetector gesture={hover}>
                  <Animated.ScrollView
                    ref={pager}
                    horizontal
                    scrollEnabled={exploring} // HACK android drops hover and wheel events while scrolling is off
                    scrollsToTop={false}
                    showsHorizontalScrollIndicator={false}
                    style={{ direction: "ltr" }}
                    contentOffset={{ x: initial * pitch, y: 0 }}
                    contentContainerStyle={{ width: exploring ? width : tabs.length * pitch }}
                  >
                    <NativeView
                      focusable // HACK arrow keys on android go to the first hidden view, and this one never takes focus
                      style={{ display: "none" }}
                    />
                    <TabSlot
                      detachInactiveScreens={false}
                      renderFn={(descriptor, { isFocused, loaded }) => (
                        <View
                          aria-hidden={!isFocused}
                          collapsable={false}
                          position="absolute"
                          top="s0"
                          bottom="s0"
                          left={exploring ? 0 : tabs.findIndex(({ name }) => name === descriptor.route.name) * pitch}
                          display={exploring && !isFocused ? "none" : "flex"}
                          width={width}
                          direction={I18nManager.isRTL ? "rtl" : "ltr"}
                        >
                          {loaded && descriptor.render()}
                        </View>
                      )}
                    />
                  </Animated.ScrollView>
                </GestureDetector>
              )}
            </TabBarContext>
          </BlurTargetView>
          {height > 0 && <ProgressiveBlur height={height + 24} color="backgroundMild" target={blurRef} />}
          <TabBar
            focused={focused}
            navigation={navigation}
            onHeight={setHeight}
            pager={pager}
            stride={exploring ? 0 : pitch}
          />
        </View>
      </NavigationContent>
    </>
  );
}

/* istanbul ignore next */
function firstFinger<T extends { id: number }>(touches: T[]) {
  "worklet"; // HACK react compiler moves inline callbacks out of worklets, and calling them on the ui thread crashes
  return touches.find(({ id }) => id === 0);
}

const TabBar = memo(function TabBar({
  focused,
  navigation,
  onHeight,
  pager,
  stride,
}: {
  focused: number;
  navigation: ReturnType<typeof useTabsWithTriggers>["navigation"];
  onHeight: (height: number) => void;
  pager: AnimatedRef<Animated.ScrollView>;
  stride: number;
}) {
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
  const [layout, setLayout] = useState({ width: 0, height: 0, initial: focused });
  const { width, height, initial } = layout;
  const current = useSharedValue(focused);
  const mounted = useSharedValue<Record<number, boolean>>({ [focused]: true });
  const touched = useSharedValue(-1);
  const pressed = useSharedValue(-1);
  const lifts = useSharedValue(0);
  const selected = useDerivedValue(
    /* istanbul ignore next */ () => (pressed.get() === -1 ? current.get() : pressed.get()),
  );
  const openRef = useRef(focused);
  const liftRef = useRef({ count: 0, index: focused });
  const focusedRef = useRef(focused);
  const barRef = useRef<ComponentRef<typeof XStack>>(null);
  function measure() {
    const next = barRef.current?.getBoundingClientRect();
    if (!next?.width || Math.abs(next.width - width) < 1) return;
    setLayout({ width: next.width, height: next.height, initial: width === 0 ? focused : selected.get() }); // eslint-disable-line @eslint-react/set-state-in-effect -- width before paint
  }
  useLayoutEffect(measure);
  const press = useCallback(
    (index: number, count?: number) => {
      const tab = tabs[index];
      if (!tab) return;
      if (count !== undefined) liftRef.current = { count, index };
      selectionAsync().catch(reportError);
      const open = openRef.current === index;
      (open && index === focusedRef.current ? reload() : Promise.resolve(false))
        .then((reloaded) => {
          if (!reloaded) emitTabPress(tab.name, open || web);
        })
        .catch(reportError);
      if (open || web) return;
      openRef.current = index;
      navigation.jumpTo(tab.name);
    },
    [navigation],
  );
  const navigating = useIsNavigating();
  useLayoutEffect(() => {
    if (navigating) return;
    const { count, index } = liftRef.current;
    if (!web && index !== focused && lifts.get() === count) {
      pager.current?.scrollTo({ x: focused * stride, animated: false });
    }
    liftRef.current.index = focused;
    openRef.current = focused;
    focusedRef.current = focused;
    requestAnimationFrame(() => {
      scheduleOnUI(
        /* istanbul ignore next */ () => {
          "worklet";
          mounted.set({ ...mounted.get(), [focused]: true });
          if (lifts.get() === count) current.set(focused);
          if (!web) scrollTo(pager, current.get() * stride, 0, false);
        },
      );
    });
  }, [current, focused, lifts, mounted, navigating, pager, stride]);
  const step = width / tabs.length;
  const gesture = useMemo(() => {
    const names = tabs.map(({ name }) => name);
    return {
      enabled: !web,
      hitSlop: { top: 4, bottom: 4 },
      onTouchesDown: /* istanbul ignore next */ ({ changedTouches: [finger], handlerTag, numberOfTouches }) => {
        "worklet";
        if (!finger || numberOfTouches > 1) return;
        const index = Math.floor(finger.x / step);
        if (!mounted.get()[index]) {
          GestureStateManager.fail(handlerTag);
          return;
        }
        touched.set(index);
        pressed.set(index);
        GestureStateManager.activate(handlerTag);
      },
      onTouchesMove: /* istanbul ignore next */ ({ changedTouches }) => {
        "worklet";
        const finger = firstFinger(changedTouches);
        if (!finger || touched.get() === -1) return;
        const x = finger.x - touched.get() * step;
        const inside = x >= -20 && x <= step + 20 && finger.y >= -24 && finger.y <= height + 34;
        pressed.set(inside ? touched.get() : -1);
      },
      onTouchesUp: /* istanbul ignore next */ ({ changedTouches, handlerTag }) => {
        "worklet";
        if (!firstFinger(changedTouches)) return;
        const index = pressed.get();
        const name = names[index];
        if (name) {
          if (index !== current.get()) openAtTop(name);
          current.set(index);
          scrollTo(pager, index * stride, 0, false);
          lifts.set(lifts.get() + 1);
          scheduleOnRN(press, index, lifts.get());
        }
        touched.set(-1);
        pressed.set(-1);
        GestureStateManager.deactivate(handlerTag);
      },
      onTouchesCancel: /* istanbul ignore next */ ({ handlerTag }) => {
        "worklet";
        touched.set(-1);
        pressed.set(-1);
        GestureStateManager.fail(handlerTag);
      },
    } satisfies Parameters<typeof useManualGesture>[0];
  }, [current, height, lifts, mounted, pager, press, pressed, step, stride, touched]);
  const touch = useManualGesture(gesture);
  const highlight = useAnimatedRef<Animated.ScrollView>();
  const span = step * (tabs.length - 1);
  const offset = span - initial * step;
  useLayoutEffect(() => {
    if (web) highlight.current?.scrollTo({ x: offset, animated: false });
  }, [highlight, offset]);
  const position = useDerivedValue(
    /* istanbul ignore next */ () => withSpring(selected.get(), { mass: 1.2, stiffness: 675, damping: 56.9 }),
  );
  useAnimatedReaction(
    /* istanbul ignore next */ () => ({ position: position.get(), span }),
    /* istanbul ignore next */ (next, previous) => {
      if (previous?.span) scrollTo(highlight, span - next.position * step, 0, false);
    },
  );
  const introducing =
    !business && !!address && pay?.available === true && (!introSeen || intro) && prompting === false && focused === 0;
  useFocusEffect(
    useCallback(() => {
      if (!introducing) return;
      const linear = (duration: number) => ({ duration, easing: Easing.linear });
      setIntro(true);
      queryClient.setQueryData(["settings", "pay-intro-seen", address], true);
      if (reduced) {
        enter.set(1);
        badge.set(2);
        swap.set(1);
        reveal.set(1);
      } else {
        enter.set(withDelay(900, withTiming(1, linear(500))));
        badge.set(
          withDelay(1050, withSequence(withTiming(1, linear(500)), withDelay(1250, withTiming(2, linear(450))))),
        );
        swap.set(withDelay(2800, withTiming(1, linear(450))));
        reveal.set(withDelay(2800, withTiming(1, linear(570))));
        leave.set(withDelay(7800, withTiming(1, linear(500))));
        shimmer.set(withDelay(3500, withRepeat(withTiming(1, linear(3400)), -1)));
        nudge.set(withDelay(3800, withRepeat(withTiming(1, linear(1600)), -1)));
      }
      const end = setTimeout(() => setIntro(false), 8300);
      return () => {
        clearTimeout(end);
        for (const value of [enter, badge, swap, reveal, leave, shimmer, nudge]) {
          cancelAnimation(value);
          value.set(0);
        }
        setIntro(false);
      };
    }, [introducing, address, reduced, enter, badge, swap, reveal, leave, shimmer, nudge]),
  );
  const ringing = !business && !!address && pay?.available === true && !payOpened && !reduced;
  useFocusEffect(
    useCallback(() => {
      if (!ringing) return;
      ring.set(withDelay(1500, withRepeat(withTiming(1, { duration: 2200, easing: Easing.linear }), -1)));
      return () => {
        cancelAnimation(ring);
        ring.set(0);
      };
    }, [ringing, ring]),
  );
  useFocusEffect(
    useCallback(() => {
      const left = new AbortController();
      const timer = setTimeout(() => {
        requestRating(left.signal).catch(reportError);
      }, 2000);
      return () => {
        clearTimeout(timer);
        left.abort();
      };
    }, []),
  );
  const attending = !business && pay?.available === true && payOpened && focused === 0 && !intro && !reduced;
  useFocusEffect(
    useCallback(() => {
      if (!attending) return;
      attention.set(withDelay(1500, withRepeat(withTiming(1, { duration: 10_000, easing: Easing.linear }), -1)));
      return () => {
        cancelAnimation(attention);
        attention.set(0);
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
                      accessibilityState={{ disabled: true }} // HACK keeps keyboard focus out on android
                      scrollsToTop={false}
                      scrollEventThrottle={60_000}
                      contentOffset={{ x: offset, y: 0 }}
                      style={{ position: "absolute", top: -7, bottom: -7, left: -6, right: -6 }}
                      contentContainerStyle={{ width: pitch * 2, paddingLeft: span }}
                    >
                      <View width={step + 12} borderRadius="r_0" backgroundColor="interactiveDisabled" />
                    </Animated.ScrollView>
                  )}
                  {tabs.map(({ name, title, href, Icon, artboard }, index) => (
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
                      <TabItem
                        artboard={artboard}
                        Icon={Icon}
                        isFocused={index === focused}
                        notifies={name === "activity"}
                        index={index}
                        selected={selected}
                      />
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
