import { useEffect, useEffectEvent } from "react";
import { AppState } from "react-native";

import { useIsFetching } from "@tanstack/react-query";

import queryClient from "./queryClient";
import useWalletMismatch from "./useWalletMismatch";

export default function useConceal(open: boolean, onClose: () => void) {
  const { mismatch } = useWalletMismatch();
  const signing = useIsFetching({ predicate: ({ queryKey }) => queryKey[0] === "auth" }) > 0;
  const conceal = useEffectEvent(() => {
    onClose();
    queryClient.removeQueries({ queryKey: ["card", "secrets"] });
    queryClient.removeQueries({ queryKey: ["card", "pin"] });
  });
  useEffect(() => {
    if (!open) return;
    if (mismatch) {
      conceal();
      return;
    }
    if (signing) return;
    if (
      AppState.currentState === "background" &&
      queryClient
        .getQueriesData({ queryKey: ["card"] })
        .some(([[, kind], data]) => (kind === "secrets" || kind === "pin") && data !== undefined)
    ) {
      conceal();
      return;
    }
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") conceal();
    });
    return () => {
      subscription.remove();
    };
  }, [open, mismatch, signing]);
}
