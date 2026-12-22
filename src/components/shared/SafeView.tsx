import React, { use, useSyncExternalStore, type ReactNode } from "react";
import { Keyboard, KeyboardAvoidingView, Platform } from "react-native";

import { useQuery } from "@tanstack/react-query";

import View from "./View";
import useInsets from "../../utils/useInsets";
import usePose from "../../utils/usePose";
import SheetContext from "../context/SheetContext";

import type { ViewProperties } from "./View";

export default function SafeView({
  children,
  paddingTop,
  paddingBottom,
  keyboard,
  ...rest
}: ViewProperties & { keyboard?: boolean }) {
  const insets = useInsets();
  const pose = usePose();
  const sheet = use(SheetContext);
  const pad = (inset: number, value: ViewProperties["paddingTop"]) =>
    typeof value === "string" && value.split(" ")[0]?.includes(":") ? `${inset}px ${value}` : (value ?? inset);

  return (
    <View
      flexShrink={sheet ? 1 : undefined}
      paddingTop={pad(insets.top, paddingTop)}
      paddingBottom={pad(rest.tab || sheet ? 0 : insets.bottom, paddingBottom)}
      paddingLeft={insets.left}
      paddingRight={insets.right}
      backgroundColor="backgroundMild"
      {...rest}
      {...(sheet && pose && { height: "auto", flexGrow: 1 })}
    >
      {keyboard ? <KeyboardAvoiding>{children}</KeyboardAvoiding> : children}
    </View>
  );
}

function KeyboardAvoiding({ children }: { children: ReactNode }) {
  const { data: banner = 0 } = useQuery<number>({ queryKey: ["banner"] });
  const enabled = useSyncExternalStore(subscribe, () => Platform.OS !== "android" || Keyboard.isVisible());
  return (
    <KeyboardAvoidingView behavior="padding" enabled={enabled} keyboardVerticalOffset={banner} style={{ flex: 1 }}>
      {children}
    </KeyboardAvoidingView>
  );
}

function subscribe(listener: () => void) {
  if (Platform.OS !== "android") return () => undefined;
  const show = Keyboard.addListener("keyboardDidShow", listener);
  const hide = Keyboard.addListener("keyboardDidHide", listener); // HACK https://github.com/facebook/react-native/pull/55855
  return () => {
    show.remove();
    hide.remove();
  };
}
