import { useReducedMotion } from "react-native-reanimated";

export default function useCascade() {
  const reduced = useReducedMotion();
  return (index: number) =>
    reduced
      ? {}
      : ({
          transition: {
            duration: 280,
            easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
            delay: 60 + index * 40,
          },
          opacity: "1 enter:0",
          transform: "translateY(0px) enter:translateY(16px)",
        } as const);
}
