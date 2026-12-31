import React, { useEffect, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { AppState, BackHandler, Image, Keyboard } from "react-native";

import { authenticateAsync } from "expo-local-authentication";

import { YStack } from "tamagui";

import { onlineManager, useMutation } from "@tanstack/react-query";

import { RequestCloseContext, SheetWindow } from "./ModalSheet";
import SafeView from "./SafeView";
import Button from "./StyledButton";
import View from "./View";
import { LockOpen } from "../../generated/icons/LockOpen";
import { LogOut } from "../../generated/icons/LogOut";
import e2e from "../../utils/e2e";
import logout from "../../utils/logout";
import queryClient, { hydrated, type AuthMethod } from "../../utils/queryClient";
import reportError, { classifyError } from "../../utils/reportError";
import { auth } from "../../utils/server";
import { draft, privacy, screen, visit, visits } from "../../utils/update";

export default function Lock({ lock, splash }: { lock: number; splash: boolean }) {
  const { t } = useTranslation();
  const { backgroundColor, image, size } = screen();
  const [failed, setFailed] = useState(false);
  const active = useSyncExternalStore(
    (onChange) => {
      const subscription = AppState.addEventListener("change", onChange);
      return () => subscription.remove();
    },
    () => AppState.currentState === "active",
    () => false,
  );
  const [resumed, setResumed] = useState(active);
  if (active && !resumed) setResumed(true);
  const { mutate: unlock, isPending } = useMutation({
    mutationKey: ["unlock"],
    mutationFn: async () => {
      if (
        !failed &&
        (queryClient.getQueryData<number>(["auth"]) ?? 0) <= Date.now() &&
        onlineManager.isOnline() &&
        queryClient.getQueryData<AuthMethod>(["method"]) !== "siwe"
      ) {
        const renewal = auth().then(() => true);
        try {
          do {
            if (!(await Promise.race([renewal, new Promise((resolve) => setTimeout(resolve, 5000, false))]))) continue;
            if (queryClient.getQueryData<number>(["lock", "verified"]) === lock) return;
            break;
          } while (
            queryClient.getQueryData<number>(["lock", "prompt"]) === Infinity ||
            (queryClient.getQueryData<number>(["lock", "verified"]) === lock &&
              Date.now() - (queryClient.getQueryData<number>(["lock", "prompt"]) ?? 0) < 15_000)
          );
        } catch (error: unknown) {
          const { passkeyCancelled, passkeyNotAllowed } = classifyError(error);
          if (
            (passkeyCancelled || passkeyNotAllowed) &&
            (queryClient.getQueryState(["auth"])?.errorUpdatedAt ?? 0) >= lock
          ) {
            throw error;
          }
        }
      }
      if (queryClient.getQueryData<number>(["lock"]) !== lock) return;
      const result = await authenticateAsync({
        promptMessage: t("Unlock Exa"),
        cancelLabel: t("Cancel"),
        requireConfirmation: false,
      }).finally(visit({ lock: true }));
      if (!result.success && result.error !== "not_enrolled" && result.error !== "passcode_not_set")
        throw new Error(result.error);
    },
    onSuccess: () => queryClient.setQueryData<number>(["lock"], (current) => (current === lock ? 0 : current)),
    onError: () => setFailed(true),
  });
  useEffect(() => {
    Keyboard.dismiss();
    if (!resumed) return;
    privacy?.reveal().catch(reportError);
    unlock();
  }, [resumed, unlock]);
  return (
    <>
      {!splash && <YStack position="absolute" inset={0} backgroundColor={backgroundColor} />}
      {resumed && (
        <RequestCloseContext value={exit}>
          <SheetWindow>
            <YStack
              flex={1}
              alignItems="center"
              justifyContent="center"
              backgroundColor={splash ? "transparent" : backgroundColor}
            >
              {!splash && <Image source={image} resizeMode="contain" style={{ width: size, height: size }} />}
              {failed && (
                <SafeView
                  position="absolute"
                  bottom={0}
                  left={0}
                  right={0}
                  paddingTop="s0"
                  backgroundColor="transparent"
                >
                  <View padded gap="s3">
                    <Button primary loading={isPending} onPress={() => unlock()}>
                      <Button.Text>{t("Unlock")}</Button.Text>
                      <Button.Icon>
                        <LockOpen />
                      </Button.Icon>
                    </Button>
                    <Button
                      transparent
                      onPress={() => {
                        logout().catch(reportError);
                      }}
                    >
                      <Button.Text>{t("Logout")}</Button.Text>
                      <Button.Icon>
                        <LogOut />
                      </Button.Icon>
                    </Button>
                  </View>
                </SafeView>
              )}
            </YStack>
          </SheetWindow>
        </RequestCloseContext>
      )}
    </>
  );
}

const exit = () => BackHandler.exitApp();

if (privacy) {
  queryClient.setQueryData<number>(["lock"], Date.now());
  hydrated.then(
    () => {
      const opened = queryClient.getQueryData<number>(["draft", "lock"]) ?? 0;
      if (AppState.currentState !== "background" && Math.abs(Date.now() - opened) < 5000)
        queryClient.setQueryData<number>(["lock"], 0);
      queryClient.removeQueries({ queryKey: ["draft", "lock"], exact: true });
    },
    () => undefined,
  );
  draft("lock", () =>
    AppState.currentState !== "active" || queryClient.getQueryData<number>(["lock"]) ? undefined : Date.now(),
  );
  let excused = false;
  privacy.addListener("leave", () => {
    const setting = queryClient.getQueryData<boolean>(["settings", "lock"]) ?? !e2e;
    if (!setting || !queryClient.getQueryData(["credential"])) return;
    if (visits.size > 0) excused = true;
    else queryClient.setQueryData<number>(["lock"], Date.now());
  });
  privacy.addListener("enter", ({ away }) => {
    if (!excused) return;
    if (away > 5 * 60_000) queryClient.setQueryData<number>(["lock"], Date.now());
    else privacy?.reveal().catch(reportError);
    excused = false;
  });
  AppState.addEventListener("change", (state) => {
    if (state === "active") queryClient.invalidateQueries({ queryKey: ["lock", "secure"] }).catch(reportError);
  });
}
