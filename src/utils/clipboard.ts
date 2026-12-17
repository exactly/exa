import { setStringAsync } from "expo-clipboard";

let copied = false;

export async function copy(text: string) {
  await setStringAsync(text);
  copied = true;
}

export async function clear() {
  if (!copied) return;
  copied = false;
  await setStringAsync("");
}
