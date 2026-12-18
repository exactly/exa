import React from "react";
import { KeyboardAvoidingView, Platform } from "react-native";

import { useQuery } from "@tanstack/react-query";

export default function KeyboardView({ children }: { children: React.ReactNode }) {
  const { data: banner = 0 } = useQuery<number>({ queryKey: ["banner"] });
  return (
    <KeyboardAvoidingView
      behavior="padding"
      keyboardVerticalOffset={Platform.OS === "ios" ? banner : 0}
      style={{ flex: 1 }}
    >
      {children}
    </KeyboardAvoidingView>
  );
}
