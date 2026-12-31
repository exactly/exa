import React, { useEffect, useEffectEvent, useRef, type ComponentRef, type ReactNode, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Keyboard, View as NativeView, Platform, StyleSheet } from "react-native";
import Animated, {
  clamp,
  Easing,
  FadeIn,
  FadeOut,
  interpolate,
  interpolateColor,
  useAnimatedProps,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withDelay,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import { Path, Svg } from "react-native-svg";

import { getTokens, useTheme, type TamaguiElement } from "tamagui";

import AnimatedView from "./AnimatedView";
import IconButton from "./IconButton";
import View from "./View";
import { X } from "../../generated/icons/X";
import useInsets from "../../utils/useInsets";
import OutcomeContext from "../context/OutcomeContext";

import type useOutcome from "./useOutcome";

export default function Stage({
  children,
  onClose,
  outcome,
}: {
  children: ReactNode;
  onClose?: () => void;
  outcome: ReturnType<typeof useOutcome>;
}) {
  const { covered, covers, form, from, label, onCover, onEnd, shown, time, to, tone, working } = outcome;
  const { t } = useTranslation();
  const insets = useInsets();
  const heldRef = useRef({ children, shown });
  if ((!tone || covered) && !(working && heldRef.current.shown === shown)) heldRef.current = { children, shown };
  useEffect(() => {
    if (working) Keyboard.dismiss();
  }, [working]);
  return (
    <OutcomeContext value={outcome}>
      <View flex={1}>
        {form ? (
          <AnimatedView
            flex={1}
            zIndex={1}
            exiting={tone ? undefined : FadeOut.duration(250)}
            {...(working && (Platform.OS === "web" ? { inert: true } : { "aria-hidden": true, pointerEvents: "none" }))}
          >
            {heldRef.current.children}
          </AnimatedView>
        ) : (
          <React.Fragment key={covers}>{heldRef.current.children}</React.Fragment>
        )}
        {working && (
          <View
            accessible
            role="status"
            aria-live="polite"
            aria-label={label}
            position="absolute"
            left="s0"
            right="s0"
            bottom="s0"
            height="s9"
            pointerEvents="none"
          />
        )}
        {working && onClose && (
          <AnimatedView
            position="absolute"
            top={insets.top + getTokens().space.s4.val}
            left="s4"
            zIndex={1}
            entering={FadeIn.duration(230).delay(270)}
          >
            <IconButton icon={X} aria-label={t("Close")} onPress={onClose} />
          </AnimatedView>
        )}
        {tone && (
          <Overlay covered={covered} from={from} time={time} to={to} tone={tone} onCover={onCover} onEnd={onEnd} />
        )}
      </View>
    </OutcomeContext>
  );
}

function Overlay({
  covered,
  from,
  onCover,
  onEnd,
  time,
  to,
  tone,
}: {
  covered: boolean;
  from: RefObject<null | TamaguiElement>;
  onCover: () => void;
  onEnd: () => void;
  time: SharedValue<number>;
  to: RefObject<null | TamaguiElement>;
  tone: "error" | "success";
}) {
  const theme = useTheme();
  const containerRef = useRef<ComponentRef<typeof NativeView>>(null);
  const startedRef = useRef(0);
  const full = useSharedValue<Rect>([0, 0, 0, 0]);
  const start = useSharedValue<Rect>([0, 0, 0, 0]);
  const target = useSharedValue<Rect>([0, 0, 0, 0]);
  const pressed = useSharedValue(false);
  const settling = useSharedValue(0);
  function measure(reference: RefObject<null | TamaguiElement>, callback: (whole: Rect, rect?: Rect) => void) {
    containerRef.current?.measureInWindow((left, top, width, height) => {
      if (reference.current && "measureInWindow" in reference.current)
        reference.current.measureInWindow((x, y, w, h) => {
          callback([0, 0, width, height], [x - left, y - top, w, h]);
        });
      else callback([0, 0, width, height]);
    });
  }
  const begin = useEffectEvent(() => {
    startedRef.current = Date.now();
    time.value = 0;
    pressed.value = !!from.current;
    measure(from.current ? from : to, (whole, rect = whole) => {
      const margin = from.current ? 0 : rect[2] / 12;
      full.value = whole;
      start.value = [rect[0] + margin, rect[1] + margin, rect[2] - 2 * margin, rect[3] - 2 * margin];
      time.value = withTiming(SWAP, { duration: SWAP, easing: Easing.linear });
    });
    return setTimeout(onCover, SWAP);
  });
  const settle = useEffectEvent(() => {
    const delay = Math.max(0, SHRINK - (Date.now() - startedRef.current));
    measure(to, (whole, rect = whole) => {
      target.value = rect;
      settling.value = withDelay(delay, withTiming(SETTLE, { duration: SETTLE, easing: Easing.linear }));
    });
    return setTimeout(onEnd, delay + SETTLE + 50);
  });
  useEffect(() => {
    const timer = begin();
    return () => clearTimeout(timer);
  }, []);
  useEffect(() => {
    if (!covered) return;
    const timer = settle();
    return () => clearTimeout(timer);
  }, [covered]);
  const success = tone === "success";
  const brand = theme.interactiveBaseBrandPressed.val;
  const main = (success ? theme.interactiveBaseSuccessDefault : theme.interactiveBaseErrorDefault).val;
  const soft = (success ? theme.interactiveBaseSuccessSoftDefault : theme.interactiveBaseErrorSoftDefault).val;
  const ink = getTokens().color.baseGray0.val;
  const shrink = useDerivedValue(/* istanbul ignore next */ () => ease(clamp(settling.value / SETTLE, 0, 1)));
  const light = useDerivedValue(/* istanbul ignore next */ () => ease(clamp((settling.value - 220) / 220, 0, 1)));
  const drawn = useDerivedValue(/* istanbul ignore next */ () => draw(clamp((time.value - 200) / 260, 0, 1)));
  const over = useDerivedValue(/* istanbul ignore next */ () => 1 - draw(clamp((time.value - 460) / 140, 0, 1)));
  const scale = useDerivedValue(
    /* istanbul ignore next */ () =>
      interpolate(shrink.value, [0, 1], [interpolate(drawn.value, [0, 1], [1.5, 1.9]), 1]),
  );
  const box = useAnimatedStyle(
    /* istanbul ignore next */ () => {
      const grow = ease(clamp(time.value / COVER, 0, 1));
      const [left, top, width, height] = [0, 1, 2, 3].map((index) =>
        interpolate(
          shrink.value,
          [0, 1],
          [interpolate(grow, [0, 1], [start.value[index] ?? 0, full.value[index] ?? 0]), target.value[index] ?? 0],
        ),
      );
      return {
        left,
        top,
        width,
        height,
        borderRadius: grow === 1 && shrink.value === 0 ? 0 : interpolate(grow, [0, 1], [pressed.value ? 8 : 12, 12]),
        backgroundColor:
          light.value > 0
            ? interpolateColor(light.value, [0, 1], [main, soft])
            : interpolateColor(
                ease(clamp(success ? (time.value - FILL) / (COVER - FILL) : time.value / FILL, 0, 1)),
                [0, 1],
                [brand, main],
              ),
        opacity: pressed.value ? Number(time.value >= FILL) : clamp(time.value / FILL, 0, 1),
      };
    },
  );
  const mark = useDerivedValue(
    /* istanbul ignore next */ () => {
      const size = scale.value;
      const past = over.value * size;
      const arm = 12 * size + 3.5 * past;
      if (time.value <= 200) return "M0 0";
      return success
        ? line(
            [-16 * size - 1.7 * past, -1.7 * past],
            [-6 * size, 10 * size],
            [16 * size + 3.5 * past, -12 * size - 3.5 * past],
            drawn.value,
          )
        : `${line([-arm, -arm], [0, 0], [arm, arm], drawn.value / 0.6)}${
            drawn.value > 0.4 ? line([-arm, arm], [0, 0], [arm, -arm], (drawn.value - 0.4) / 0.6) : ""
          }`;
    },
  );
  const white = useAnimatedProps(/* istanbul ignore next */ () => ({ d: mark.value, strokeWidth: 2 * scale.value }));
  const tinted = useAnimatedProps(
    /* istanbul ignore next */ () => ({ d: mark.value, opacity: light.value, strokeWidth: 2 * scale.value }),
  );
  const sparks = useAnimatedProps(
    /* istanbul ignore next */ () => {
      const flight = clamp((time.value - 470) / 510, 0, 1);
      const reach = 1 - (1 - flight) ** 3;
      return {
        d: particles
          .map(([x, y, radius]) => {
            const left = (success ? 16 : 12) * 1.9 + x * reach - radius;
            const top = -12 * 1.9 + y * reach;
            return `M${left} ${top}a${radius} ${radius} 0 1 0 ${2 * radius} 0a${radius} ${radius} 0 1 0 ${-2 * radius} 0`;
          })
          .join(""),
        opacity: flight > 0 ? 1 - clamp((flight - 0.5) / 0.5, 0, 1) : 0,
      };
    },
  );
  return (
    <NativeView
      ref={containerRef}
      aria-hidden
      pointerEvents={covered ? "none" : "auto"}
      style={[StyleSheet.absoluteFill, { zIndex: 1 }]}
    >
      <Animated.View style={[{ position: "absolute", alignItems: "center", justifyContent: "center" }, box]}>
        <Svg viewBox="-120 -120 240 240" width={240} height={240} fill="none" style={{ flexShrink: 0 }}>
          <AnimatedPath stroke={ink} strokeLinecap="round" strokeLinejoin="round" animatedProps={white} />
          <AnimatedPath
            stroke={(success ? theme.uiSuccessSecondary : theme.uiErrorSecondary).val}
            strokeLinecap="round"
            strokeLinejoin="round"
            animatedProps={tinted}
          />
          <AnimatedPath fill={ink} animatedProps={sparks} />
        </Svg>
      </Animated.View>
    </NativeView>
  );
}

const AnimatedPath = Animated.createAnimatedComponent(Path);
const ease = Easing.bezierFn(0.7, 0, 0.3, 0);
const draw = Easing.bezierFn(0.4, 0, 0.3, 1);

const FILL = 100;
const COVER = 360;
const SWAP = 980;
const SHRINK = 1260;
const SETTLE = 460;

const particles = [
  [6, -37, 2.24],
  [24, -30, 1.6],
  [71, -45, 2.24],
  [78, -19, 1.92],
  [30, 2, 1.28],
] as const;

/* istanbul ignore next */
function line(from: Point, corner: Point, to: Point, progress: number) {
  "worklet";
  const before = Math.hypot(corner[0] - from[0], corner[1] - from[1]);
  const stops = [0, before / (before + Math.hypot(to[0] - corner[0], to[1] - corner[1])), 1];
  return `M${from[0]} ${from[1]}${[Math.min(progress, stops[1] ?? 0), progress]
    .map(
      (at) =>
        `L${interpolate(at, stops, [from[0], corner[0], to[0]], "clamp")} ${interpolate(at, stops, [from[1], corner[1], to[1]], "clamp")}`,
    )
    .join("")}`;
}

type Point = [x: number, y: number];
type Rect = [x: number, y: number, width: number, height: number];
