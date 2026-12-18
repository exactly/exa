import React, { useEffect, useRef, useState } from "react";
import { AppState } from "react-native";

import { getEnrolledLevelAsync, SecurityLevel } from "expo-local-authentication";

import { useQuery } from "@tanstack/react-query";

import ScreenLockDialog from "./ScreenLockDialog";
import queryClient from "../../utils/queryClient";
import reportError, { classifyError } from "../../utils/reportError";
import { auth } from "../../utils/server";
import { cover } from "../../utils/update";
import { openLockSettings } from "../../utils/useAuth";

export default function ScreenLockPrompt() {
  const [open, setOpen] = useState(false);
  const { data: sheets = 0 } = useQuery<number>({ queryKey: ["sheets"] });
  const dismissedRef = useRef(false);
  const settingsRef = useRef<() => void>(undefined);
  useEffect(() => {
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== "updated") return;
      if (event.query !== queryClient.getQueryCache().find({ queryKey: ["auth"], exact: true })) return;
      if (event.action.type === "success") {
        dismissedRef.current = false;
        setOpen(false);
      }
      if (event.action.type !== "error" || dismissedRef.current) return;
      if (queryClient.isMutating({ mutationKey: ["auth"] }) > 0) return;
      if (!classifyError(event.action.error).passkeyConstraint) return;
      const { query } = event;
      getEnrolledLevelAsync().then((level) => {
        if (level !== SecurityLevel.NONE || dismissedRef.current) return;
        if (query !== queryClient.getQueryCache().find({ queryKey: ["auth"], exact: true })) return;
        if (query.state.status !== "error" || queryClient.isMutating({ mutationKey: ["auth"] }) > 0) return;
        settingsRef.current?.();
        setOpen(true);
      }, reportError);
    });
    return () => {
      unsubscribe();
      settingsRef.current?.();
    };
  }, []);
  return (
    <ScreenLockDialog
      open={open && sheets === 0}
      onClose={() => {
        dismissedRef.current = true;
        setOpen(false);
      }}
      onLock={() => {
        settingsRef.current?.();
        const uncover = cover({ native: true });
        let left = false;
        const subscription = AppState.addEventListener("change", (state) => {
          if (state === "background") left = true;
          else if (state === "active" && left) {
            stop();
            dismissedRef.current = false;
            auth()
              .then(() =>
                queryClient.refetchQueries({
                  type: "active",
                  predicate: ({ state: { status } }) => status === "error",
                }),
              )
              .catch((error: unknown) => {
                if (queryClient.getQueryState(["auth"])?.error !== error) reportError(error);
              });
          }
        });
        function stop() {
          subscription.remove();
          uncover();
          if (settingsRef.current === stop) settingsRef.current = undefined;
        }
        settingsRef.current = stop;
        openLockSettings().catch((error: unknown) => {
          stop();
          reportError(error);
        });
      }}
    />
  );
}
