import React, { useEffect, useEffectEvent, useImperativeHandle, useRef, useState, type Ref } from "react";
import { AccessibilityInfo, Animated, Easing, Platform, StyleSheet, type ColorValue } from "react-native";
import { useReducedMotion } from "react-native-reanimated";

import { GlassView, isGlassEffectAPIAvailable, isLiquidGlassAvailable } from "expo-glass-effect";

import { useTheme, useThemeName } from "tamagui";

import reportError from "../../utils/reportError";

const travel = Easing.bezier(0.45, 0, 0.1, 1);
const arrive = Easing.bezier(0.25, 0.8, 0.25, 1);
const linear = (progress: number) => progress;
const overhang = 6;
const inset = 7;
const native = { useNativeDriver: Platform.OS !== "web" };
const available = isLiquidGlassAvailable() && isGlassEffectAPIAvailable();

export default function Lens({
  height,
  step,
  lens: { center, glassRef, half, lift },
}: {
  height: number;
  lens: ReturnType<typeof useLens>;
  step: number;
}) {
  const theme = useTheme();
  const themeName = useThemeName();
  const [opaque, setOpaque] = useState(false);
  useEffect(() => {
    if (!available) return;
    AccessibilityInfo.isReduceTransparencyEnabled().then(setOpaque).catch(reportError);
    const subscription = AccessibilityInfo.addEventListener("reduceTransparencyChanged", setOpaque);
    return () => subscription.remove();
  }, []);
  const glassy = available && !opaque;
  const size = { width: step + overhang * 2, height: height + inset * 2 };
  const scaleX = Animated.add(1, Animated.multiply(lift, 0.3));
  const reach = Animated.divide(Animated.multiply(half, step), scaleX);
  return (
    <Animated.View
      pointerEvents="none"
      style={[
        size,
        {
          position: "absolute",
          left: 0,
          top: -inset,
          transform: [
            { translateX: Animated.subtract(Animated.multiply(center, step), overhang) },
            { scaleX },
            { scaleY: Animated.add(1, Animated.multiply(lift, 0.58)) },
          ],
        },
      ]}
    >
      {glassy ? (
        <Animated.View
          style={[
            StyleSheet.absoluteFill,
            { transform: [{ scaleX: Animated.add(1, Animated.divide(reach, size.width / 2)) }] },
          ]}
        >
          <Animated.View
            style={[
              StyleSheet.absoluteFill,
              {
                backgroundColor: theme.interactiveDisabled.val,
                borderRadius: size.height / 2,
                opacity: Animated.subtract(1, Animated.multiply(lift, 0.5)),
              },
            ]}
          />
          <Glass
            ref={glassRef}
            borderRadius={size.height / 2}
            colorScheme={themeName === "dark" ? "dark" : "light"}
            tintColor={themeName === "dark" ? undefined : theme.interactiveDisabled.val}
          />
        </Animated.View>
      ) : (
        <>
          <Animated.View style={[StyleSheet.absoluteFill, { opacity: lift }]}>
            <Capsule color={theme.borderNeutralDisabled.val} reach={reach} margin={-1} {...size} />
          </Animated.View>
          <Capsule color={theme.interactiveDisabled.val} reach={reach} {...size} />
        </>
      )}
    </Animated.View>
  );
}

export function useLens<T extends object>(focused: number, tabs: readonly T[]) {
  const reduced = useReducedMotion();
  const glassRef = useRef<(visible: boolean) => void>(null);
  const targetRef = useRef(focused);
  const focusedRef = useRef(focused);
  const openedRef = useRef(false);
  const busyRef = useRef(false);
  const endRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [{ left, right, grow, shrink, ...lens }] = useState(() => {
    const edges = { left: new Animated.Value(focused, native), right: new Animated.Value(focused, native) };
    const size = { grow: new Animated.Value(0, native), shrink: new Animated.Value(0, native) };
    const center = Animated.divide(Animated.add(edges.left, edges.right), 2);
    const lift = Animated.multiply(size.grow, Animated.subtract(1, size.shrink));
    return {
      ...edges,
      ...size,
      center,
      half: Animated.divide(Animated.subtract(edges.right, edges.left), 2),
      lift,
      items: tabs.map((tab, index) => ({
        ...tab,
        light: new Animated.Value(index === focused ? 1 : 0, native),
        scale: Animated.add(
          1,
          Animated.multiply(
            lift,
            center.interpolate({
              inputRange: [index - 0.6, index, index + 0.6],
              outputRange: [0, 0.2, 0],
              extrapolate: "clamp",
            }),
          ),
        ),
      })),
    };
  });

  function move(index: number) {
    const previous = targetRef.current;
    if (index === previous) return;
    targetRef.current = index;
    if (reduced || previous === -1 || index === -1) {
      left.setValue(index);
      right.setValue(index);
      for (const [position, item] of lens.items.entries()) item.light.setValue(position === index ? 1 : 0);
      return;
    }
    const [front, back] = index > previous ? [right, left] : [left, right];
    animate(front, index, 480).start();
    animate(back, index, 580, 25).start();
    for (const [position, item] of lens.items.entries()) {
      if (position === index) animate(item.light, 1, 230, 200, linear).start();
      else if (position === previous) animate(item.light, 0, 200, 140, linear).start();
    }
  }

  function settle(delay: number) {
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      busyRef.current = false;
      move(focusedRef.current);
    }, delay);
  }

  const follow = useEffectEvent(() => {
    focusedRef.current = focused;
    if (busyRef.current && focused !== targetRef.current) return;
    busyRef.current = false;
    move(focused);
  });
  useEffect(() => {
    follow();
  }, [focused]);
  useEffect(() => () => clearTimeout(timerRef.current), []);

  return {
    ...lens,
    glassRef,
    hold(index: number) {
      endRef.current = Math.max(endRef.current, Date.now() + (index === targetRef.current ? 260 : 540));
      openedRef.current = false;
      busyRef.current = true;
      clearTimeout(timerRef.current);
      if (!reduced) {
        glassRef.current?.(true);
        animate(shrink, 0, 200, 0, arrive).start();
        animate(grow, 1, 200, 0, arrive).start();
      }
      move(index);
    },
    open(index: number) {
      openedRef.current = true;
      move(index);
      settle(index === focused ? 0 : 3000);
    },
    release() {
      if (!openedRef.current) settle(50);
      if (reduced) return;
      animate(shrink, 1, 260, Math.max(0, endRef.current - Date.now())).start(({ finished }) => {
        if (!finished) return;
        grow.setValue(0);
        shrink.setValue(0);
        glassRef.current?.(false);
      });
    },
  };
}

function Capsule({
  color,
  height,
  margin = 0,
  reach,
  width,
}: {
  color: ColorValue;
  height: number;
  margin?: number;
  reach: Animated.AnimatedDivision;
  width: number;
}) {
  const body = Math.max(1, width - height);
  const end = { backgroundColor: color, borderRadius: height, margin };
  return (
    <>
      <Animated.View
        style={[StyleSheet.absoluteFill, end, { transform: [{ translateX: Animated.multiply(reach, -1) }] }]}
      />
      <Animated.View style={[StyleSheet.absoluteFill, end, { transform: [{ translateX: reach }] }]} />
      <Animated.View
        style={{
          position: "absolute",
          top: margin,
          bottom: margin,
          left: (width - body) / 2,
          width: body,
          backgroundColor: color,
          transform: [{ scaleX: Animated.add(1, Animated.divide(reach, body / 2)) }],
        }}
      />
    </>
  );
}

function Glass({
  borderRadius,
  colorScheme,
  ref,
  tintColor,
}: {
  borderRadius: number;
  colorScheme: "dark" | "light";
  ref: Ref<(visible: boolean) => void>;
  tintColor?: string;
}) {
  const [visible, setVisible] = useState(false);
  useImperativeHandle(ref, () => setVisible);
  return (
    <GlassView
      glassEffectStyle={{ style: visible ? "clear" : "none", animate: true, animationDuration: 0.2 }}
      colorScheme={colorScheme}
      tintColor={tintColor}
      style={[StyleSheet.absoluteFill, { borderRadius }]}
    />
  );
}

function animate(value: Animated.Value, toValue: number, duration: number, delay = 0, easing = travel) {
  const total = delay + duration;
  return Animated.timing(value, {
    toValue,
    duration: total,
    easing: (progress) => easing(Math.max(0, progress * total - delay) / duration), // HACK native delays wait on js timers
    ...native,
  });
}
