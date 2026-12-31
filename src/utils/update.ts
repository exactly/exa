import { Appearance, AppState, Image, Platform } from "react-native";
import { makeMutable } from "react-native-reanimated";
import { scheduleOnUI } from "react-native-worklets";

import { requireNativeModule, type NativeModule } from "expo";
import Constants from "expo-constants";
import type { Props as SplashProperties } from "expo-splash-screen/plugin";
import {
  addUpdatesStateChangeListener,
  checkForUpdateAsync,
  fetchUpdateAsync,
  isEmbeddedLaunch,
  latestContext,
  reloadAsync,
  updateId,
} from "expo-updates";
import type { UpdatesNativeStateMachineContext } from "expo-updates";

import { timestampInSeconds } from "@sentry/core";
import { startInactiveSpan } from "@sentry/react-native";

import queryClient, { freeze, thaw } from "./queryClient";
import reportError from "./reportError";
import { forget, remember } from "../app/+native-intent";
import splashDark from "../assets/splash-dark.png";
import splash from "../assets/splash.png";

const born = timestampInSeconds();
let pending = newer(latestContext);
if (pending && !latestContext.rollback) queryClient.setQueryData(["update", "pending"], true);
let available = pending || known(latestContext);
let answeredAt: number | undefined;
let outcome: "answer" | "error" | undefined;
if (available || latestContext.checkError || latestContext.lastCheckForUpdateTime)
  answer(!available && latestContext.checkError);
let booting = latestContext.isStartupProcedureRunning;
let started = false;
let launching: Promise<boolean> | undefined;
let wake: () => void = () => undefined;
const attempt = new Promise<void>((resolve) => {
  wake = resolve;
});
let checking: Promise<void> | undefined;
let reloading: Promise<boolean> | undefined;
let current: string | undefined;
let resuming: string | undefined;
let idle = false;
let quieted: (() => void) | undefined;
const covers = new Set<symbol>();
export const visits = new Set<symbol>();
const prompts = new Set<symbol>();
export const privacy =
  Platform.OS === "web"
    ? undefined
    : requireNativeModule<
        InstanceType<typeof NativeModule<{ enter: (event: { away: number }) => void; leave: () => void }>> & {
          excuse: (excused: boolean) => void;
          protect: (enabled: boolean) => Promise<void>;
          reveal: () => Promise<void>;
        }
      >("Privacy");
const drafts = new Map<string, () => unknown>();
const uncovered = new Set<() => void>();
const halted = makeMutable(false);

export function check() {
  if (__DEV__ || pending || latestContext.isStartupProcedureRunning) return checking ?? Promise.resolve();
  checking ??= checkForUpdateAsync()
    .then(async ({ isAvailable, isRollBackToEmbedded }) => {
      const found = isAvailable || (isRollBackToEmbedded && !isEmbeddedLaunch);
      if (found) available = true;
      answer();
      if (!found) return;
      const { isNew, isRollBackToEmbedded: rollback } = await fetchUpdateAsync().catch((error: unknown) => {
        available = false;
        throw error;
      });
      if (isNew || (rollback && !isEmbeddedLaunch)) flag(!isNew);
    })
    .catch((error: unknown) => {
      reportError(error, { level: "info" });
    })
    .finally(() => {
      checking = undefined;
      answer(true);
      wake();
    });
  return checking;
}

export function settle() {
  if (!checking && !latestContext.isStartupProcedureRunning) return Promise.resolve();
  return Promise.race([checking ?? attempt, downloaded, new Promise<void>((resolve) => setTimeout(resolve, 3000))]);
}

export function cover({ native = false, timeout = 3000 } = {}) {
  const id = Symbol("cover");
  covers.add(id);
  let away = false;
  const subscription =
    native && Platform.OS === "android"
      ? AppState.addEventListener("change", (status) => {
          if (status !== "active") away = true;
          else if (away) uncover();
        })
      : undefined;
  if (subscription) {
    visits.add(id);
    setTimeout(() => {
      if (!away) visits.delete(id);
    }, timeout);
  }
  function uncover() {
    subscription?.remove();
    covers.delete(id);
    visits.delete(id);
    for (const listener of uncovered) listener();
  }
  return uncover;
}

export function visit({ lock = false } = {}) {
  const id = Symbol("visit");
  if (Platform.OS === "android" && lock && Platform.Version < 30) visits.add(id);
  prompts.add(id);
  queryClient.setQueryData(["lock", "prompt"], Infinity);
  privacy?.excuse(true);
  let grace: ReturnType<typeof setTimeout> | undefined;
  const subscription = AppState.addEventListener("change", (status) => {
    clearTimeout(grace);
    if (status === "active") grace = setTimeout(end, 3000);
  });
  function end() {
    if (!prompts.delete(id)) return;
    clearTimeout(grace);
    subscription.remove();
    visits.delete(id);
    if (prompts.size > 0) return;
    queryClient.setQueryData(["lock", "prompt"], Date.now());
    privacy?.excuse(false);
  }
  return end;
}

export function draft(key: string, snapshot: () => unknown) {
  drafts.set(key, snapshot);
  return () => {
    if (drafts.get(key) === snapshot) drafts.delete(key);
  };
}

function busy() {
  return covers.size > 0 || queryClient.isMutating() > 0 || queryClient.isFetching({ queryKey: ["auth"] }) > 0;
}

export function track(route: string) {
  current = route;
}

export function resume() {
  const route = resuming;
  resuming = undefined;
  return route;
}

export function unmounted() {
  if (!queryClient.getQueryData<boolean>(["update", "held"])) return;
  idle = true;
  quieted?.();
  quieted = undefined;
}

export function reload(route?: string, { boot = false, background = false } = {}) {
  if (!pending || busy()) return Promise.resolve(false);
  reloading ??= restart(route ?? current, boot || route !== undefined, boot, background).then((reloaded) => {
    if (!reloaded) reloading = undefined;
    return reloaded;
  });
  return reloading;
}

export async function request() {
  while (pending) {
    await new Promise<void>((resolve) => {
      const queries = queryClient.getQueryCache().subscribe(settled);
      const mutations = queryClient.getMutationCache().subscribe(settled);
      uncovered.add(settled);
      settled();
      function settled() {
        if (busy()) return;
        queries();
        mutations();
        uncovered.delete(settled);
        resolve();
      }
    });
    if (await reload()) return true;
    if (!busy()) return false;
  }
  return false;
}

const downloaded = new Promise<void>((resolve) => {
  if (pending) resolve();
  addUpdatesStateChangeListener(({ context }) => {
    if (known(context)) available = true;
    const quiet = !context.isStartupProcedureRunning && !context.isChecking && !context.isDownloading;
    if (available || newer(context) || context.checkError || (quiet && !checking))
      answer(!available && !newer(context) && context.checkError);
    if (context.downloadError && !context.isDownloading && !newer(context)) {
      available = false;
      wake();
    }
    if (quiet && !checking && !newer(context)) wake();
    if (booting && !context.isStartupProcedureRunning) {
      booting = false;
      if (!newer(context) && (context.checkError || context.downloadError)) check().catch(reportError);
    }
    if (!newer(context)) return;
    flag(!!context.rollback);
    resolve();
  });
});

if (!latestContext.lastCheckForUpdateTime || latestContext.checkError || latestContext.downloadError)
  check().catch(reportError);
Promise.race([downloaded, new Promise((resolve) => setTimeout(resolve, 3000))])
  .then(() => (started ? false : reload(undefined, { boot: true })))
  .catch(reportError);

if (Platform.OS === "ios" && pending) {
  queryClient.setQueryData(["update", "held"], true);
  launch()
    .then((reloaded) => {
      if (!reloaded) hold(false);
    })
    .catch(reportError);
}

export function launch() {
  started = true;
  const ready = Math.round((timestampInSeconds() - born) * 1000);
  launching ??= (
    pending || available
      ? Promise.race([downloaded, checking ?? attempt, new Promise((resolve) => setTimeout(resolve, 30_000))])
      : Promise.resolve()
  ).then(() => {
    if (Platform.OS !== "web")
      startInactiveSpan({
        name: "update launch",
        op: "app.update",
        forceTransaction: true,
        startTime: born,
        attributes: {
          "update.embedded": isEmbeddedLaunch,
          "update.restarts": latestContext.restartCount,
          "update.ready": ready,
          "update.answered": answeredAt && Math.round((answeredAt - born) * 1000),
          "update.outcome": outcome ?? "none",
          "update.available": available,
          "update.pending": pending,
        },
      }).end();
    return reload(undefined, { boot: true });
  });
  return launching;
}

async function restart(route: string | undefined, fixed: boolean, boot: boolean, background: boolean) {
  const at = current;
  const away = () => !background || AppState.currentState === "background";
  const written: string[] = [];
  let hidden = false;
  try {
    if (route) await remember(route);
    for (const [key, snapshot] of drafts) {
      const value = snapshot();
      if (value === undefined) continue;
      queryClient.setQueryData(["draft", key], value);
      written.push(key);
    }
    await freeze().catch((error: unknown) => {
      if (written.some((key) => key !== "lock")) throw error;
      reportError(error);
    });
    if ((fixed || !route || current === at) && !busy() && away()) {
      if (Platform.OS === "ios") {
        hold(true);
        hidden = true;
        if (!idle) {
          await new Promise<void>((resolve) => {
            quieted = resolve;
          });
        }
        await new Promise((resolve) => setTimeout(resolve, boot && !background ? 0 : 600)); // HACK react/react-native#56573
      }
      if (!busy() && (hidden || away())) {
        if (Platform.OS === "android") {
          scheduleOnUI(
            /* istanbul ignore next */ () => {
              "worklet";
              const frame = globalThis.requestAnimationFrame;
              const parked: FrameRequestCallback[] = [];
              globalThis.requestAnimationFrame = (callback) => parked.push(callback); // HACK software-mansion/react-native-reanimated#10858
              halted.value = true;
              halted.addListener(0, () => {
                halted.removeListener(0);
                globalThis.requestAnimationFrame = frame;
                for (const callback of parked) frame(callback);
              });
            },
          );
        }
        const { backgroundColor, image, size } = screen();
        const asset = Image.resolveAssetSource(image);
        await reloadAsync({
          reloadScreenOptions: {
            backgroundColor,
            ...(Platform.OS === "ios" && {
              image: asset ? { url: asset.uri, width: size, height: size } : image,
              imageResizeMode: "contain",
            }),
          },
        });
        return true;
      }
    }
  } catch (error: unknown) {
    halted.value = false;
    reportError(error);
  }
  if (hidden && route) resuming = route;
  else for (const key of written) queryClient.removeQueries({ queryKey: ["draft", key], exact: true });
  await thaw().catch(reportError);
  if (route) await forget().catch(reportError);
  if (boot || hidden) hold(false);
  return false;
}

export function screen() {
  const dark = Appearance.getColorScheme() === "dark";
  const splashes = Constants.expoConfig?.plugins?.find(
    (plugin): plugin is [string, SplashProperties] => Array.isArray(plugin) && plugin[0] === "expo-splash-screen",
  )?.[1];
  return {
    backgroundColor: dark ? splashes?.dark?.backgroundColor : splashes?.backgroundColor,
    image: dark ? splashDark : splash,
    size: splashes?.imageWidth ?? 200,
  };
}

function flag(rollback: boolean) {
  pending = true;
  if (rollback || queryClient.getQueryData<boolean>(["update", "pending"])) return;
  queryClient.setQueryData(["update", "pending"], true);
}

function hold(value: boolean) {
  if (!!queryClient.getQueryData<boolean>(["update", "held"]) === value) return;
  idle = false;
  queryClient.setQueryData(["update", "held"], value);
}

function answer(failed?: unknown) {
  answeredAt ??= timestampInSeconds();
  outcome ??= failed ? "error" : "answer";
}

function known({ isUpdateAvailable, downloadError, latestManifest, rollback }: UpdatesNativeStateMachineContext) {
  return (
    isUpdateAvailable &&
    !downloadError &&
    (rollback ? !isEmbeddedLaunch : !!latestManifest && latestManifest.id !== updateId)
  );
}

function newer({ isUpdatePending, downloadedManifest, rollback }: UpdatesNativeStateMachineContext) {
  return isUpdatePending && (rollback ? !isEmbeddedLaunch : !!downloadedManifest && downloadedManifest.id !== updateId);
}
