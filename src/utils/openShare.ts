import { Platform, Share, type ShareContent, type ShareOptions } from "react-native";

import { File, Paths } from "expo-file-system";
import { shareAsync } from "expo-sharing";

import { cover } from "./update";

export default async function openShare(content: ShareContent, options?: ShareOptions) {
  const uncover = cover({ native: true });
  try {
    if (Platform.OS === "android" && content.url) {
      const file = new File(Paths.cache, `${content.title}.png`);
      await file.write(content.url.slice(content.url.indexOf(",") + 1), { encoding: "base64" });
      return await shareAsync(file.uri, { mimeType: "image/png" });
    }
    const result = await Share.share(content, options);
    if (Platform.OS !== "android") uncover();
    return result;
  } catch (error: unknown) {
    uncover();
    throw error;
  }
}
