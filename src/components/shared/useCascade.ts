import { use } from "react";
import { useReducedMotion } from "react-native-reanimated";

import OutcomeContext from "../context/OutcomeContext";

export default function useCascade(covered = use(OutcomeContext)?.covered) {
  const reduced = useReducedMotion();
  return (index: number) =>
    reduced || (covered && index === 0)
      ? {}
      : ({
          transition: covered
            ? { duration: 300, easing: "cubic-bezier(0.7, 0, 0.3, 0)", delay: 500 + index * 60 }
            : { duration: 280, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)", delay: 60 + index * 40 },
          opacity: "1 enter:0",
          transform: covered ? "translateY(0px) enter:translateY(12px)" : "translateY(0px) enter:translateY(16px)",
        } as const);
}
