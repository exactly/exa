import { AppState, Platform } from "react-native";
import type * as OneSignalNative from "react-native-onesignal";
import type OneSignalWeb from "react-onesignal";

import { QueryObserver } from "@tanstack/react-query";
import { is, object, string } from "valibot";

import appId from "@exactly/common/onesignalAppId";

import queryClient, { hydrated, persist } from "./queryClient";
import reportError from "./reportError";
import { cover } from "./update";

const { enablePrompt, login, logout, moveOn } = (
  Platform.OS === "web"
    ? () => {
        const OneSignal = require("react-onesignal") as typeof OneSignalWeb; // eslint-disable-line unicorn/prefer-module
        queryClient.setQueryDefaults(["onesignal", "prompt"], {
          initialData: false,
          gcTime: Infinity,
          staleTime: Infinity,
          queryFn: () => false,
        });
        const init =
          appId && typeof window !== "undefined" && window.isSecureContext
            ? OneSignal.init({
                appId,
                allowLocalhostAsSecureOrigin: __DEV__ || process.env.EXPO_PUBLIC_ENV === "e2e",
                notifyButton: {
                  enable: true,
                  prenotify: true,
                  showCredit: false,
                  text: {
                    "tip.state.unsubscribed": "Subscribe to notifications",
                    "tip.state.subscribed": "You're subscribed to notifications",
                    "tip.state.blocked": "You've blocked notifications",
                    "message.prenotify": "Click to subscribe to notifications",
                    "message.action.subscribed": "Thanks for subscribing!",
                    "message.action.subscribing": "Subscribing...",
                    "message.action.resubscribed": "You're subscribed to notifications",
                    "message.action.unsubscribed": "You won't receive notifications again",
                    "dialog.main.title": "Manage Site Notifications",
                    "dialog.main.button.subscribe": "SUBSCRIBE",
                    "dialog.main.button.unsubscribe": "UNSUBSCRIBE",
                    "dialog.blocked.title": "Unblock Notifications",
                    "dialog.blocked.message": "Follow these instructions to allow notifications:",
                  },
                  displayPredicate: () =>
                    new Promise((resolve) => {
                      displayPrompt = () => {
                        displayPrompt = undefined;
                        resolve(!OneSignal.Notifications.permission && OneSignal.Notifications.isPushSupported());
                      };
                    }),
                },
              })
                .then(() => true)
                .catch((error: unknown) => {
                  reportError(error);
                  return false;
                })
            : undefined;
        let displayPrompt: (() => void) | undefined;
        return {
          enablePrompt: () => {
            init?.then((ready) => (ready ? displayPrompt?.() : undefined)).catch(reportError);
          },
          login: (userId: string) => {
            init?.then((ready) => (ready ? OneSignal.login(userId) : undefined)).catch(reportError);
          },
          logout: () => {
            init?.then((ready) => (ready ? OneSignal.logout() : undefined)).catch(reportError);
          },
          moveOn: () => undefined,
        };
      }
    : () => {
        const { OneSignal } = require("react-native-onesignal") as typeof OneSignalNative; // eslint-disable-line unicorn/prefer-module
        queryClient.setQueryDefaults(["onesignal", "dismiss"], {
          initialData: 0,
          gcTime: Infinity,
          staleTime: Infinity,
          queryFn: () => queryClient.getQueryData(["onesignal", "dismiss"]),
        });
        queryClient.setQueryDefaults(["onesignal", "prompt"], {
          initialData: true,
          gcTime: Infinity,
          staleTime: Infinity,
          queryFn: () => queryClient.getQueryData(["onesignal", "prompt"]) ?? false,
        });
        if (appId) {
          OneSignal.initialize(appId);
          OneSignal.Notifications.addEventListener(
            "foregroundWillDisplay",
            (event: OneSignalNative.NotificationWillDisplayEvent) => {
              const notification = event.getNotification();
              if (muted(notification.additionalData)) event.preventDefault();
              else notification.display();
            },
          );
        }
        const ready =
          appId && process.env.EXPO_PUBLIC_ENV === "e2e"
            ? new Promise<void>((resolve) => {
                let done = false;
                const finish = () => {
                  if (done) return;
                  done = true;
                  OneSignal.User.pushSubscription.removeEventListener("change", listener);
                  resolve();
                };
                const listener: Parameters<typeof OneSignal.User.pushSubscription.addEventListener>[1] = (event) => {
                  if (!event.current.id) return;
                  finish();
                };
                OneSignal.User.pushSubscription.addEventListener("change", listener);
                OneSignal.User.pushSubscription.getIdAsync().then((id) => {
                  if (!id) return;
                  finish();
                }, reportError);
              })
            : Promise.resolve();
        let uncover: (() => void) | undefined;
        function release() {
          uncover?.();
          uncover = undefined;
        }
        let linked = Promise.resolve();
        let pending: (() => void) | undefined;
        let armed: (() => void) | undefined;
        function link() {
          armed?.();
          armed = undefined;
        }
        let shown = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        function prompt(value: boolean, delay?: number) {
          clearTimeout(timer);
          timer = undefined;
          if (delay === undefined) queryClient.setQueryData(["onesignal", "prompt"], value);
          else timer = setTimeout(prompt, delay, value);
        }
        OneSignal.InAppMessages.addEventListener("willDisplay", () => {
          shown = true;
          prompt(true);
          if (Platform.OS !== "android") return;
          release();
          uncover = cover();
        });
        OneSignal.InAppMessages.addEventListener("didDismiss", () => {
          shown = false;
          if (queryClient.getQueryData<number>(["lock"])) OneSignal.InAppMessages.setPaused(true);
          queryClient.setQueryData(["onesignal", "dismiss"], Date.now());
          persist().catch(reportError);
          OneSignal.InAppMessages.removeTrigger("onboard");
          release();
          link();
          if (AppState.currentState === "active") prompt(false, 1000);
        });
        new QueryObserver<number>(queryClient, { queryKey: ["lock"] }).subscribe(({ data }) => {
          if (appId && !(data && shown)) OneSignal.InAppMessages.setPaused(!!data);
        });
        AppState.addEventListener("change", (status) => {
          if (status === "background" && !shown) link();
          if (shown || !queryClient.getQueryData(["onesignal", "prompt"])) return;
          if (status === "active") prompt(false);
          else clearTimeout(timer);
        });
        return {
          enablePrompt: () => {
            armed = pending;
            pending = undefined;
            Promise.all([hydrated, ready]).then(
              () => {
                const lastDismiss = queryClient.getQueryData<number>(["onesignal", "dismiss"]) ?? 0;
                if (!appId || lastDismiss + DISMISS_EXPIRY >= Date.now()) {
                  prompt(false);
                  link();
                  return;
                }
                OneSignal.InAppMessages.addTrigger("onboard", "1");
                if (!shown) prompt(false, 3000);
              },
              () => {
                prompt(false);
                link();
              },
            );
          },
          login: (userId: string) => {
            if (!appId) return;
            const externalId = process.env.EXPO_PUBLIC_ENV === "e2e" ? Math.random().toString(36).slice(2) : userId;
            Promise.all([ready, linked])
              .then(() => OneSignal.login(externalId))
              .catch(reportError);
          },
          logout: () => {
            if (!appId) return;
            OneSignal.logout();
            linked = new Promise((resolve) => {
              pending = resolve;
            });
          },
          moveOn: () => {
            if (!shown) link();
          },
        };
      }
)();

export { enablePrompt, login, logout, moveOn };

export function mute(userOpHash: string) {
  const key = userOpHash.toLowerCase();
  mutes.add(key);
  return () => {
    mutes.delete(key);
  };
}

export const DISMISS_EXPIRY = 30 * 24 * 60 * 60 * 1000;

const mutes = new Set<string>();

function muted(data: unknown) {
  return is(object({ userOpHash: string() }), data) && mutes.has(data.userOpHash.toLowerCase());
}
