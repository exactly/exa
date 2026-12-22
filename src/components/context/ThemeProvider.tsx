import React, { useLayoutEffect, useState, type ReactNode } from "react";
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

export const isGgmTheme =
  Platform.OS === "web" && typeof window !== "undefined" && window.location.origin === "https://ggm.exactly.app";

export default function ThemeProvider({ children }: { children: ReactNode }) {
  const theme = useColorScheme();
  const [brand, setBrand] = useState(Platform.OS !== "web" && isBaseTheme ? "light_base" : undefined);
  useLayoutEffect(() => {
    setBrand(isGgmTheme ? "light_ggm" : isBaseTheme ? "light_base" : undefined); // eslint-disable-line @eslint-react/set-state-in-effect
  }, []);
  const dark = !brand && theme === "dark";
  return (
    <TamaguiProvider
      key={isGgmTheme ? brand : undefined}
      config={tamagui}
      defaultTheme={dark ? "dark" : (brand ?? "light")}
    >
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
