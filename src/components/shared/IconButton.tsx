import type { ComponentPropsWithoutRef, ComponentType } from "react";
import React, { useCallback, useRef } from "react";
import { BackHandler, Platform } from "react-native";

import { useFocusEffect, useRouter } from "expo-router";

import { styled, View } from "tamagui";

import type { ArrowRight } from "../../generated/icons/ArrowRight";

export default function IconButton({
  icon: Icon,
  color = "uiNeutralPrimary",
  size = 24,
  onBack,
  onClose,
  ...properties
}: ComponentPropsWithoutRef<typeof Frame> & {
  color?: string;
  disabled?: boolean;
  icon: ComponentType<ComponentPropsWithoutRef<typeof ArrowRight>>;
  onBack?: () => void;
  onClose?: () => void;
  size?: ComponentPropsWithoutRef<typeof ArrowRight>["size"];
}) {
  return (
    <Frame
      role="button"
      aria-disabled={properties.disabled}
      hitSlop={Platform.OS === "web" ? undefined : 12}
      {...(Platform.OS === "web" ? { type: "button" as const } : {})}
      {...properties}
      {...((onBack ?? onClose) && { onPress: onBack ?? onClose })}
      className={
        Platform.OS === "web" ? [properties.className, "icon-slop"].filter(Boolean).join(" ") : properties.className
      }
    >
      <Icon size={size} color={color} />
      {Platform.OS === "android" && onBack && <HardwareBack onBack={onBack} />}
      {Platform.OS === "android" && onClose && <HardwareBack onBack={onClose} local />}
    </Frame>
  );
}

let handlers = 0;

export function handlesBack() {
  return handlers > 0;
}

function HardwareBack({ onBack, local = false }: { local?: boolean; onBack: () => void }) {
  const router = useRouter();
  const backRef = useRef(onBack);
  backRef.current = onBack;
  useFocusEffect(
    useCallback(() => {
      const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
        if (!local && router.canGoBack()) return false;
        backRef.current();
        return true;
      });
      handlers += 1;
      return () => {
        handlers -= 1;
        subscription.remove();
      };
    }, [local, router]),
  );
  return null;
}

const Frame = styled(View, {
  render: "button",
  alignItems: "center",
  justifyContent: "center",
  minWidth: "s5",
  minHeight: "s5",
  padding: "s0",
  backgroundColor: "transparent",
  borderWidth: 0,
  borderColor: "transparent",
  cursor: "pointer",
  userSelect: "none",
  borderRadius: "r2",
  outlineStyle: "focus-visible:solid",
  outlineWidth: "focus-visible:2px",
  outlineColor: "focus-visible:borderBrandStrong",
  outlineOffset: "focus-visible:2px",
  opacity: "press:0.7",
  variants: { disabled: { true: { opacity: 0.5, cursor: "default" } } } as const,
});
