import { Platform } from "react-native";

import { deleteItemAsync, setItemAsync, WHEN_UNLOCKED_THIS_DEVICE_ONLY } from "expo-secure-store";

import reportError from "./reportError";

export default function saveWallet(key: "cards" | "session", value?: object) {
  if (Platform.OS !== "ios") return;
  (value
    ? setItemAsync(`wallet.${key}`, JSON.stringify(value), { keychainAccessible: WHEN_UNLOCKED_THIS_DEVICE_ONLY })
    : deleteItemAsync(`wallet.${key}`)
  ).catch(reportError);
}
