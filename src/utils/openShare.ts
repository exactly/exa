import { Platform, Share, type ShareContent, type ShareOptions } from "react-native";

import { cover } from "./update";

export default async function openShare(content: ShareContent, options?: ShareOptions) {
  const uncover = cover({ native: true });
  try {
    const result = await Share.share(content, options);
    if (Platform.OS !== "android") uncover();
    return result;
  } catch (error: unknown) {
    uncover();
    throw error;
  }
}
