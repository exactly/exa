import React, { use, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { clamp, Easing, interpolateColor, useAnimatedStyle, type SharedValue } from "react-native-reanimated";
import { Circle, Svg } from "react-native-svg";

import { getTokens, useTheme, XStack } from "tamagui";

import AnimatedView from "./AnimatedView";
import Button from "./StyledButton";
import View from "./View";
import OutcomeContext from "../context/OutcomeContext";

export default function Working({ children }: { children: ReactNode }) {
  const outcome = use(OutcomeContext);
  const heldRef = useRef(children);
  if (!outcome?.working) heldRef.current = children;
  return (
    <View ref={outcome?.from}>
      {heldRef.current}
      {outcome?.working && (
        <Fill elapsed={outcome.elapsed} label={outcome.label} time={outcome.time} tone={outcome.tone} />
      )}
    </View>
  );
}

function Fill({
  elapsed,
  label,
  time,
  tone,
}: {
  elapsed: SharedValue<number>;
  label: string;
  time: SharedValue<number>;
  tone?: "error" | "success";
}) {
  const { t } = useTranslation();
  const theme = useTheme();
  const brand = theme.interactiveBaseBrandPressed.val;
  const end = tone === "error" ? theme.interactiveBaseErrorDefault.val : brand;
  const cover = useAnimatedStyle(/* istanbul ignore next */ () => ({ opacity: clamp(elapsed.value / 120, 0, 1) }));
  const bar = useAnimatedStyle(
    /* istanbul ignore next */ () => {
      const seconds = elapsed.value / 1000;
      const progress = 1 - 0.75 * (1 + seconds) ** -0.537 - 0.25 * Math.exp(-10 * seconds);
      const finish = clamp(time.value / 100, 0, 1);
      return {
        transform: [{ scaleX: progress + (1 - progress) * finish }],
        backgroundColor: interpolateColor(ease(finish), [0, 1], [brand, end]),
      };
    },
  );
  const content = useAnimatedStyle(/* istanbul ignore next */ () => ({ opacity: 1 - clamp(time.value / 100, 0, 1) }));
  const usual = useAnimatedStyle(/* istanbul ignore next */ () => ({ opacity: 1 - slow(elapsed.value, 0, 100) }));
  const late = useAnimatedStyle(/* istanbul ignore next */ () => ({ opacity: slow(elapsed.value, 100, 0) }));
  const spin = useAnimatedStyle(
    /* istanbul ignore next */ () => ({ transform: [{ rotate: `${(elapsed.value * 0.36) % 360}deg` }] }),
  );
  const size = getTokens().iconSize.md.val;
  const color = theme.interactiveOnBaseBrandDefault.val;
  return (
    <AnimatedView
      position="absolute"
      inset={0}
      overflow="hidden"
      borderRadius="r3"
      backgroundColor="interactiveBaseBrandDefault"
      style={cover}
    >
      <AnimatedView position="absolute" inset={0} transformOrigin="left" style={bar} />
      <AnimatedView flex={1} style={content}>
        <XStack flex={1} alignItems="center" gap="s3" paddingHorizontal="s4">
          <View flex={1} justifyContent="center">
            <AnimatedView style={usual}>
              <Button.Text flex={0} color="interactiveOnBaseBrandDefault">
                {label}
              </Button.Text>
            </AnimatedView>
            <AnimatedView position="absolute" left={0} right={0} style={late}>
              <Button.Text flex={0} color="interactiveOnBaseBrandDefault">
                {t("Taking longer than usual", { context: "button" })}
              </Button.Text>
            </AnimatedView>
          </View>
          <AnimatedView style={spin}>
            <Svg width={size} height={size} viewBox="0 0 20 20" fill="none">
              <Circle cx={10} cy={10} r={8} stroke={color} strokeWidth={1.6} opacity={0.25} />
              <Circle
                cx={10}
                cy={10}
                r={8}
                stroke={color}
                strokeWidth={1.6}
                strokeLinecap="round"
                strokeDasharray={[8 * Math.PI, 8 * Math.PI]}
              />
            </Svg>
          </AnimatedView>
        </XStack>
      </AnimatedView>
    </AnimatedView>
  );
}

const ease = Easing.bezierFn(0.7, 0, 0.3, 0);

/* istanbul ignore next */
function slow(elapsed: number, enter: number, exit: number) {
  "worklet";
  if (elapsed < 8000) return 0;
  const phase = elapsed % 8000;
  return phase < 2000 ? clamp((phase - enter) / 200, 0, 1) : 1 - clamp((phase - 2000 - exit) / 200, 0, 1);
}
