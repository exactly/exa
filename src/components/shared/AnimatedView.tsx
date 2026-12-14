import React, { type ComponentProps, type ComponentPropsWithoutRef } from "react";
import { Platform } from "react-native";
import Animated, { useReducedMotion } from "react-native-reanimated";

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
export default function PlatformAnimatedView({ entering, layout, ...properties }: ComponentProps<typeof AnimatedView>) {
  const reduced = useReducedMotion();
  return (
    <AnimatedView
      {...properties}
      entering={Platform.OS === "android" && reduced ? undefined : entering} // HACK reanimated can leave the view transparent
      layout={Platform.OS === "web" ? undefined : layout}
    />
  );
}
