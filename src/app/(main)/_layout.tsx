import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Platform, useWindowDimensions } from "react-native";
import { FadeIn, FadeOut } from "react-native-reanimated";

import {
  createNativeStackProps,
  createStandardRouterNavigator,
  NativeStackView,
  Stack,
  StackRouter,
  type NativeStackDescriptorMap,
  type NativeStackNavigationEventMap,
  type NativeStackNavigationOptions,
  type NavigatorContentProps,
} from "expo-router";

import { useQuery } from "@tanstack/react-query";

import Intro from "../../components/business/Intro";
import StripContext, { type StripButton } from "../../components/context/StripContext";
import AnimatedView from "../../components/shared/AnimatedView";
import IconButton from "../../components/shared/IconButton";
import View from "../../components/shared/View";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import { enablePrompt } from "../../utils/onesignal";
import useBackgroundColor from "../../utils/useBackgroundColor";
import useBeginKYC from "../../utils/useBeginKYC";
import useEvents from "../../utils/useEvents";
import { InsetsContext, useWindowInsets } from "../../utils/useInsets";
import useIntents from "../../utils/useIntents";
import useIsBusiness from "../../utils/useIsBusiness";
import { PoseContext, useWindowPose } from "../../utils/usePose";

import type { KYCStatus } from "../../utils/server";

export default function AppLayout() {
  const business = useIsBusiness();
  const pose = useWindowPose();
  const [duo] = useState(!!pose);
  useBackgroundColor();
  useEvents();
  useIntents();
  const { mutate: beginKYC, isPending: beginning } = useBeginKYC();
  useEffect(() => {
    enablePrompt();
  }, []);
  const { data, isPending } = useQuery<KYCStatus>({ queryKey: ["kyc", "status"], enabled: business });
  if (business && isPending) {
    return (
      <View fullScreen justifyContent="center" alignItems="center" backgroundColor="backgroundSoft">
        {Platform.OS === "web" && React.createElement("div", { className: "spinner" })}
      </View>
    );
  }
  if (business && data && "code" in data && data.code === "not started")
    return <Intro beginKYC={beginKYC} beginning={beginning} />;
  return duo ? <Halves screenOptions={options} /> : <Stack screenOptions={options} />;
}

const options = { headerShown: false } satisfies NativeStackNavigationOptions;

const Halves = createStandardRouterNavigator(HalvesContent, StackRouter, { createProps: createNativeStackProps });

function HalvesContent({
  descriptors,
  emitter,
  isPreloaded,
  isRemovalPrevented,
  pop,
  state,
}: NavigatorContentProps<
  NativeStackNavigationOptions,
  {
    [Event in keyof NativeStackNavigationEventMap]: NativeStackNavigationEventMap[Event] & { canPreventDefault: false };
  },
  object,
  ReturnType<typeof createNativeStackProps>
>) {
  const pose = useWindowPose();
  const { width } = useWindowDimensions();
  const insets = useWindowInsets();
  const [first, ...rest] = state.routes;
  const home = first?.name === "(home)" ? first : undefined;
  const spread = !home || rest.some(({ name }) => name === "(home)" || name === "qr");
  const [full, setFull] = useState(spread);
  if (rest.length > 0 && spread !== full) setFull(spread);
  const half = pose === "wide" && !full;
  const side = half ? insets.right > 0 : pose === "closed" && !full;
  const scoped = useMemo(
    () =>
      half || side
        ? { ...insets, left: half ? 0 : Math.min(insets.left, 68), right: Math.min(insets.right, 68) }
        : undefined,
    [half, insets, side],
  );
  const [buttons, setButtons] = useState<StripButton[]>([]);
  const strip = useCallback((button: StripButton) => {
    setButtons((current) => [...current, button]);
    return () => setButtons((current) => current.filter((item) => item !== button));
  }, []);
  const back = buttons.findLast(({ slot }) => slot === "back");
  const help = buttons.findLast(({ slot }) => slot === "help");
  const screens = descriptors as NativeStackDescriptorMap;
  const root = home && screens[home.key];
  return (
    <>
      {root && (
        <View fullScreen aria-hidden={rest.length > 0 && !half}>
          {root.render()}
        </View>
      )}
      <View
        position="absolute"
        top={0}
        bottom={0}
        right={0}
        width={half ? width / 2 : width}
        overflow="hidden"
        pointerEvents={home && rest.length === 0 ? "none" : "auto"}
      >
        {(back ?? help) && (
          <AnimatedView
            entering={FadeIn}
            exiting={FadeOut}
            position="absolute"
            top={half ? 112 : 162}
            {...(insets.right > 0 ? { right: half ? 16 : 22 } : { left: half ? 16 : 22 })}
            zIndex={1}
            width={52}
            alignItems="center"
            gap="s4_5"
            paddingVertical="s3_5"
            borderRadius="r_0"
            borderWidth={1}
            borderColor="borderNeutralSoft"
            backgroundColor="backgroundSoft"
          >
            {back && (
              <IconButton icon={ArrowLeft} aria-label={back.label} disabled={back.disabled} onPress={back.press} />
            )}
            {help && (
              <IconButton icon={CircleHelp} aria-label={help.label} disabled={help.disabled} onPress={help.press} />
            )}
          </AnimatedView>
        )}
        <PoseContext value={half ? "closed" : undefined}>
          <InsetsContext value={scoped}>
            <StripContext value={side ? strip : undefined}>
              <NativeStackView
                state={state}
                descriptors={
                  home && root
                    ? {
                        ...screens,
                        [home.key]: {
                          ...root,
                          options: { ...root.options, contentStyle: { backgroundColor: "transparent" } },
                          render: () => null,
                        },
                      }
                    : screens
                }
                emit={(event) => emitter.emit(event)}
                isPreloaded={isPreloaded}
                isRemovalPrevented={isRemovalPrevented}
                pop={pop}
                unstable_nativeProps={{ nativeContainerStyle: { backgroundColor: "transparent" } }}
              />
            </StripContext>
          </InsetsContext>
        </PoseContext>
      </View>
    </>
  );
}
