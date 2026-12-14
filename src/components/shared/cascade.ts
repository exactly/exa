import { Platform } from "react-native";

export default function cascade(index: number) {
  if (
    Platform.OS === "web" &&
    typeof matchMedia === "function" &&
    matchMedia("(prefers-reduced-motion: reduce)").matches
  )
    return {};
  return {
    transition: {
      duration: 280,
      easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
      delay: 60 + index * 40,
    },
    opacity: "1 enter:0",
    transform: "translateY(0px) enter:translateY(16px)",
  } as const;
}
