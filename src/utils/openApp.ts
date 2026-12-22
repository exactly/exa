import { Linking, Platform } from "react-native";

import { cover } from "./update";

export default async function openApp(url: string) {
  const uncover = cover({ native: true });
  try {
    await Linking.openURL(url);
  } catch (error: unknown) {
    uncover();
    throw error;
  }
  if (Platform.OS !== "android") uncover();
}
