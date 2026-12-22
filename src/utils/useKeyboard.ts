import { useEffect, useState } from "react";
import { Keyboard, Platform } from "react-native";

export default function useKeyboard() {
  const [height, setHeight] = useState(() => (Platform.OS === "web" ? 0 : (Keyboard.metrics()?.height ?? 0)));
  useEffect(() => {
    const show = Keyboard.addListener("keyboardDidShow", ({ endCoordinates }) => setHeight(endCoordinates.height));
    const hide = Keyboard.addListener("keyboardDidHide", () => setHeight(0));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  return height;
}
