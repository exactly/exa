import React, { memo, useEffect, useRef, useState, type ComponentRef, type ReactNode } from "react";
import { Dimensions, StyleSheet, View } from "react-native";
import Animated, {
  clamp,
  Easing,
  interpolate,
  interpolateColor,
  useAnimatedProps,
  useAnimatedStyle,
  useDerivedValue,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { Path, Svg } from "react-native-svg";

import { getTokens, useTheme } from "tamagui";
import type { TamaguiElement } from "tamagui";

import useInsets from "../../utils/useInsets";

export default function useTakeover<T>(result: T, tone?: Tone, thickness = 6) {
  const reduced = useReducedMotion();
  const animate = !!tone && !reduced;
  const [seen, setSeen] = useState(result);
  const [shown, setShown] = useState(result);
  const [active, setActive] = useState<Tone>();
  const fromRef = useRef<TamaguiElement>(null);
  const toRef = useRef<TamaguiElement>(null);
  const heldRef = useRef<ReactNode>(null);
  const clockRef = useRef<number>(null);
  if (seen !== result) {
    setSeen(result);
    if (animate) setActive(tone);
    else if (!active) setShown(result);
  }
  useEffect(() => {
    if (!active) return;
    const swap = setTimeout(() => setShown(seen), COVER);
    const end = setTimeout(() => {
      clockRef.current = null;
      setActive(undefined);
    }, END);
    return () => {
      clearTimeout(swap);
      clearTimeout(end);
    };
  }, [active, seen]);
  return {
    shown: active ? shown : seen,
    from: fromRef,
    to: toRef,
    hold: (node: ReactNode) => {
      if (heldRef.current && (seen !== result || (active && shown !== seen))) return heldRef.current;
      heldRef.current = node;
      return node;
    },
    overlay: active ? <Overlay clock={clockRef} tone={active} thickness={thickness} from={fromRef} to={toRef} /> : null,
  };
}

const Overlay = memo(function Overlay({
  clock,
  from,
  thickness,
  to,
  tone,
}: {
  clock: React.RefObject<null | number>;
  from: React.RefObject<null | TamaguiElement>;
  thickness: number;
  to: React.RefObject<null | TamaguiElement>;
  tone: Tone;
}) {
  const theme = useTheme();
  const insets = useInsets();
  const containerRef = useRef<ComponentRef<typeof View>>(null);
  const [{ resumed, window }] = useState(() => ({
    resumed: clock.current === null ? 0 : Math.min(END, Date.now() - clock.current),
    window: Dimensions.get("window"),
  }));
  const [covering, setCovering] = useState(resumed < COVER);
  useEffect(() => {
    if (!covering) return;
    const timer = setTimeout(() => setCovering(false), COVER - resumed);
    return () => clearTimeout(timer);
  }, [covering, resumed]);
  const time = useSharedValue(resumed);
  const full = useSharedValue([0, 0, window.width, window.height] as Rect);
  const start = useSharedValue((resumed ? [0, 0, window.width, window.height] : [0, 0, 0, 0]) as Rect);
  const corner = useSharedValue(getTokens().radius.r4.val);
  const target = useSharedValue<null | Rect>(null);
  useEffect(() => {
    const { radius, size, space } = getTokens();
    const measure = (
      reference: React.RefObject<null | TamaguiElement>,
      callback: (rect: Rect | undefined, width: number, height: number) => void,
    ) => {
      containerRef.current?.measureInWindow((ox, oy, width, height) => {
        if (reference.current && "measureInWindow" in reference.current)
          reference.current.measureInWindow((x, y, w, h) => callback([x - ox, y - oy, w, h], width, height));
        else callback(undefined, width, height);
      });
    };
    clock.current ??= Date.now();
    const elapsed = Math.min(END, Date.now() - clock.current);
    measure(from.current ? from : to, (rect, w, h) => {
      full.value = [0, 0, w, h];
      const square = rect && rect[2] === rect[3];
      start.value = rect
        ? square
          ? inset(rect)
          : rect
        : [space.s4.val, h - insets.bottom - space.s4.val - size.s9.val, w - space.s4.val * 2, size.s9.val];
      corner.value = rect && square ? (rect[2] * 15) / 120 : radius.r4.val;
      time.value = elapsed;
      time.value = withTiming(END, { duration: END - elapsed, easing: Easing.linear });
    });
    const timer = setTimeout(
      () => measure(to, (rect) => (target.value = rect ?? null)),
      Math.max(0, SHRINK - 100 - elapsed),
    );
    return () => clearTimeout(timer);
  }, [clock, corner, from, full, insets.bottom, start, target, time, to]);
  const colors = [
    theme.interactiveBaseBrandPressed.val,
    (tone === "success" ? theme.interactiveBaseSuccessDefault : theme.interactiveBaseErrorDefault).val,
    (tone === "success" ? theme.interactiveBaseSuccessSoftDefault : theme.interactiveBaseErrorSoftDefault).val,
  ];
  const ink = [
    getTokens().color.baseGray0.val,
    (tone === "success" ? theme.uiSuccessSecondary : theme.uiErrorSecondary).val,
  ];
  const shrink = useDerivedValue(
    /* istanbul ignore next */ () => (target.value ? ease(clamp((time.value - SHRINK) / (END - SHRINK), 0, 1)) : 0),
  );
  const stroke = useDerivedValue(/* istanbul ignore next */ () => interpolateColor(shrink.value, [0, 1], ink));
  const box = useAnimatedStyle(
    /* istanbul ignore next */ () => {
      const grow = ease(clamp(time.value / COVER, 0, 1));
      const end = target.value ? inset(target.value) : full.value;
      const rect = start.value.map((value, index) =>
        interpolate(
          shrink.value,
          [0, 1],
          [interpolate(grow, [0, 1], [value, full.value[index] ?? 0]), end[index] ?? 0],
        ),
      );
      const radius = (target.value?.[2] ?? 96) * (15 / 120);
      return {
        left: rect[0],
        top: rect[1],
        width: rect[2],
        height: rect[3],
        borderRadius: interpolate(shrink.value, [0, 1], [interpolate(grow, [0, 1], [corner.value, 0]), radius]),
        backgroundColor: interpolateColor(grow + shrink.value, [0, 1, 2], colors),
        opacity: target.value ? 1 : 1 - clamp((time.value - SHRINK) / (END - SHRINK), 0, 1),
      };
    },
  );
  const glyph = useAnimatedStyle(
    /* istanbul ignore next */ () => {
      const pop = overshoot(clamp((time.value - DRAW) / 400, 0, 1));
      const size = target.value?.[2] ?? 96;
      return {
        width: size,
        height: size,
        transform: [{ scale: interpolate(shrink.value, [0, 1], [interpolate(pop, [0, 1], [2.6, 3.2]), 1]) }],
      };
    },
  );
  const first = useAnimatedProps(
    /* istanbul ignore next */ () => ({
      stroke: stroke.value,
      strokeDashoffset:
        (tone === "success" ? CHECK : CROSS) *
        (1 - draw(clamp((time.value - DRAW) / (tone === "success" ? 400 : 260), 0, 1))),
    }),
  );
  const second = useAnimatedProps(
    /* istanbul ignore next */ () => ({
      stroke: stroke.value,
      strokeDashoffset: CROSS * (1 - draw(clamp((time.value - DRAW - 140) / 260, 0, 1))),
    }),
  );
  return (
    <View
      ref={containerRef}
      pointerEvents={covering ? "auto" : "none"}
      style={[StyleSheet.absoluteFill, { zIndex: 1 }]}
    >
      <Animated.View style={[{ position: "absolute", alignItems: "center", justifyContent: "center" }, box]}>
        <Animated.View style={glyph}>
          <Svg viewBox="0 0 120 120" width="100%" height="100%" fill="none">
            {tone === "success" ? (
              <AnimatedPath
                d="M43 61L55 73L78 49"
                strokeDasharray={CHECK}
                strokeWidth={thickness}
                strokeLinecap="round"
                strokeLinejoin="round"
                animatedProps={first}
              />
            ) : (
              <>
                <AnimatedPath
                  d="M47 47L73 73"
                  strokeDasharray={CROSS}
                  strokeWidth={thickness}
                  strokeLinecap="round"
                  animatedProps={first}
                />
                <AnimatedPath
                  d="M73 47L47 73"
                  strokeDasharray={CROSS}
                  strokeWidth={thickness}
                  strokeLinecap="round"
                  animatedProps={second}
                />
              </>
            )}
          </Svg>
        </Animated.View>
      </Animated.View>
    </View>
  );
});

/* istanbul ignore next */
function inset([x, y, w, h]: Rect): Rect {
  "worklet";
  const margin = (w * 10) / 120;
  return [x + margin, y + margin, w - 2 * margin, h - 2 * margin];
}

const AnimatedPath = Animated.createAnimatedComponent(Path);
const ease = Easing.inOut(Easing.cubic);
const overshoot = Easing.out(Easing.back(1.56));
const draw = Easing.out(Easing.cubic);

const CHECK = Math.hypot(12, 12) + Math.hypot(23, 24);
const CROSS = Math.hypot(26, 26);
const COVER = 600;
const DRAW = 560;
const SHRINK = 1170;
const END = 1820;

type Rect = [x: number, y: number, width: number, height: number];
type Tone = "error" | "success";
