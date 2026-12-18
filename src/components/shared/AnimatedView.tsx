import React, { type ComponentProps, type ComponentPropsWithoutRef } from "react";
import { Platform } from "react-native";
import Animated, {
  defineAnimation,
  LinearTransition,
  withSequence,
  withTiming,
  type AnimationObject,
  type LayoutAnimationsValues,
} from "react-native-reanimated";

import { View } from "tamagui";

const ViewWithForwardedRef = ({
  forwardedRef,
  nativeID,
  entering,
  exiting,
  layout,
  ...properties
}: ComponentPropsWithoutRef<typeof View> & {
  entering?: unknown;
  exiting?: unknown;
  forwardedRef?: React.Ref<React.ComponentRef<typeof View>>;
  layout?: unknown;
}) => {
  return <View ref={forwardedRef} {...(Platform.OS === "web" ? {} : { nativeID })} {...properties} />;
};
ViewWithForwardedRef.displayName = "ViewWithForwardedRef";
const AnimatedView = Animated.createAnimatedComponent(ViewWithForwardedRef);

// HACK software-mansion/react-native-reanimated#10171: android drops a transition's last keyframe, so hold the target
// for frames, not time: a stalled frame must not end the hold in the same frame it starts
/* istanbul ignore next */
function hold(value: number) {
  "worklet";
  return defineAnimation<AnimationObject<number>>(value, () => {
    "worklet";
    let frames = 2;
    return { current: value, reduceMotion: false, onStart: () => undefined, onFrame: () => --frames < 0 };
  }) as unknown as number;
}

/* istanbul ignore next */
function to(target: number) {
  "worklet";
  return withSequence(withTiming(target), hold(target));
}

// linear transition with the hold
/* istanbul ignore next */
function settle(values: LayoutAnimationsValues) {
  "worklet";
  return {
    initialValues: {
      originX: values.currentOriginX,
      originY: values.currentOriginY,
      width: values.currentWidth,
      height: values.currentHeight,
    },
    animations: {
      originX: to(values.targetOriginX),
      originY: to(values.targetOriginY),
      width: to(values.targetWidth),
      height: to(values.targetHeight),
    },
  };
}

export default function PlatformAnimatedView({ layout, ...properties }: ComponentProps<typeof AnimatedView>) {
  return (
    <AnimatedView
      {...properties}
      layout={
        Platform.OS === "web" ? undefined : Platform.OS === "android" && layout === LinearTransition ? settle : layout
      }
    />
  );
}
