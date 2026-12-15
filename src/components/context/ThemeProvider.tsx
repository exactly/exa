import React, { useSyncExternalStore, type ReactNode } from "react";
import { Platform, useColorScheme } from "react-native";

import { DarkTheme, DefaultTheme, ThemeProvider as NavigationThemeProvider } from "expo-router";
import { StatusBar } from "expo-status-bar";

import { TamaguiProvider, useTheme } from "tamagui";

import { isBase } from "@exactly/common/generated/chain";
import tenants from "@exactly/common/tenants";

import tamagui from "../../../tamagui.config";
import NotificationToast from "../shared/Toast";

export const isBaseTheme =
  isBase &&
  (Platform.OS !== "web" || (typeof window !== "undefined" && !Object.hasOwn(tenants, window.location.origin)));

function subscribe() {
  return unsubscribe;
}

function unsubscribe() {
  return undefined;
}

function baseTheme() {
  return isBaseTheme;
}

function hydratedTheme() {
  return Platform.OS !== "web" && isBaseTheme;
}

export default function ThemeProvider({ children }: { children: ReactNode }) {
  const theme = useColorScheme();
  const base = useSyncExternalStore(subscribe, baseTheme, hydratedTheme);
  const dark = !base && theme === "dark";
  return (
    <TamaguiProvider config={tamagui} defaultTheme={dark ? "dark" : base ? "light_base" : "light"}>
      <NavigationTheme dark={dark}>{children}</NavigationTheme>
      <NotificationToast />
      <StatusBar style={dark ? "light" : "dark"} />
    </TamaguiProvider>
  );
}

function NavigationTheme({ dark, children }: { children: ReactNode; dark: boolean }) {
  const { backgroundSoft } = useTheme();
  const base = dark ? DarkTheme : DefaultTheme;
  return (
    <NavigationThemeProvider value={{ ...base, colors: { ...base.colors, background: backgroundSoft.val } }}>
      {children}
    </NavigationThemeProvider>
  );
}
