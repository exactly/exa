import React from "react";
import { Pressable, StyleSheet } from "react-native";
import Animated, {
  SensorType,
  useAnimatedReaction,
  useAnimatedSensor,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
} from "react-native-reanimated";

import { LinearGradient } from "expo-linear-gradient";

import { YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import { BASE_PRODUCT_ID, CLASSIC_PRODUCT_ID, PLATINUM_PRODUCT_ID } from "@exactly/common/panda";

import CardContents from "./CardContents";
import View from "../../shared/View";

import type { CardDetails } from "../../../utils/server";

export default function ExaCard({
  disabled = false,
  revealing,
  frozen,
  onPress,
}: {
  disabled?: boolean;
  frozen: boolean;
  onPress?: () => void;
  revealing: boolean;
}) {
  const { data: card } = useQuery<CardDetails>({ queryKey: ["card", "details"] });
  const corporate = card?.productId === CLASSIC_PRODUCT_ID;
  const reduced = useReducedMotion();
  const { sensor } = useAnimatedSensor(SensorType.ROTATION, { interval: 33 });
  const origin = useSharedValue<null | { pitch: number; roll: number }>(null);
  const tilt = useSharedValue({ x: 0, y: 0 });
  useAnimatedReaction(
    /* istanbul ignore next */ () => sensor.value,
    /* istanbul ignore next */ ({ pitch, roll }) => {
      if (reduced) return;
      const center = origin.value ?? { pitch, roll };
      origin.value = {
        pitch: center.pitch + (pitch - center.pitch) * 0.02,
        roll: center.roll + (roll - center.roll) * 0.02,
      };
      const range = Math.PI / 12;
      const x = Math.max(-1, Math.min(1, (roll - center.roll) / range));
      const y = Math.max(-1, Math.min(1, (pitch - center.pitch) / range));
      tilt.value = { x: tilt.value.x + (x - tilt.value.x) * 0.15, y: tilt.value.y + (y - tilt.value.y) * 0.15 };
    },
  );
  const card3d = useAnimatedStyle(
    /* istanbul ignore next */ () => ({
      transform: [{ perspective: 520 }, { rotateY: `${tilt.value.x * 2}deg` }, { rotateX: `${-tilt.value.y * 2}deg` }],
    }),
  );
  const sheen = useAnimatedStyle(
    /* istanbul ignore next */ () => ({
      opacity: 0.35 + 0.65 * Math.min(1, Math.hypot(tilt.value.x, tilt.value.y)),
      transform: [{ translateX: `${-tilt.value.x * 30}%` }, { translateY: `${-tilt.value.y * 15}%` }],
    }),
  );
  return (
    <YStack width="100%" borderRadius="r4" borderWidth={0}>
      <Pressable onPress={onPress}>
        <Animated.View style={card3d}>
          <View
            zIndex={3}
            backgroundColor={
              card?.productId === PLATINUM_PRODUCT_ID
                ? "black"
                : card?.productId === BASE_PRODUCT_ID
                  ? "baseBlue"
                  : corporate
                    ? "cardBusinessBackground"
                    : "cardBackground"
            }
            borderColor={
              card?.productId === PLATINUM_PRODUCT_ID
                ? "black"
                : card?.productId === BASE_PRODUCT_ID
                  ? "baseBlue"
                  : corporate
                    ? "cardBusinessBackground"
                    : "cardBackground"
            }
            borderRadius="r4"
            borderWidth={1}
            overflow="hidden"
          >
            <CardContents
              isCredit={(card && card.mode > 0) ?? false}
              disabled={disabled}
              frozen={frozen}
              revealing={revealing}
              productId={card?.productId}
            />
            {!reduced && (
              <Animated.View pointerEvents="none" style={[sheenFrame, sheen]}>
                <LinearGradient
                  colors={["#ffffff00", "#ffffff1f", "#ffffff00", "#ffffff14", "#ffffff00"]}
                  locations={[0.4, 0.46, 0.5, 0.54, 0.6]}
                  start={{ x: 0, y: 0 }}
                  end={{ x: 1, y: 1 }}
                  style={StyleSheet.absoluteFill}
                />
              </Animated.View>
            )}
          </View>
        </Animated.View>
      </Pressable>
    </YStack>
  );
}

const sheenFrame = { position: "absolute", top: "-150%", left: "-150%", width: "400%", height: "400%" } as const;
