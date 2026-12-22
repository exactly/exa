import type { ComponentPropsWithoutRef, ComponentType, ContextType } from "react";
import React, { use, useCallback, useLayoutEffect, useRef } from "react";
import { BackHandler, Platform } from "react-native";

import { useFocusEffect, useIsFocused, useRouter } from "expo-router";

import { styled, View } from "tamagui";

import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import SheetContext from "../context/SheetContext";
import StripContext, { type StripButton } from "../context/StripContext";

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
  const strip = use(StripContext);
  const sheet = use(SheetContext);
  const slot = Icon === ArrowLeft ? "back" : Icon === CircleHelp && size === 24 ? "help" : undefined;
  if (strip && slot && !sheet) {
    return (
      <Strip
        disabled={properties.disabled}
        label={properties["aria-label"]}
        slot={slot}
        strip={strip}
        onPress={onBack ?? onClose ?? properties.onPress}
      />
    );
  }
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

function Strip({
  disabled,
  label,
  onPress,
  slot,
  strip,
}: {
  disabled?: boolean;
  label?: string;
  onPress?: ComponentPropsWithoutRef<typeof Frame>["onPress"];
  slot: StripButton["slot"];
  strip: NonNullable<ContextType<typeof StripContext>>;
}) {
  const focused = useIsFocused();
  const pressRef = useRef(onPress);
  pressRef.current = onPress;
  useLayoutEffect(() => {
    if (focused) return strip({ disabled, label, press: (event) => pressRef.current?.(event), slot });
  }, [disabled, focused, label, slot, strip]);
  return null;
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
