import AsyncStorage from "@react-native-async-storage/async-storage";
import { Platform } from "react-native";

import { createURL, getInitialURL, getLinkingURL } from "expo-linking";
import { extractExpoPathFromURL } from "expo-router/build/fork/extractPathFromURL";
import { navigationRef } from "expo-router/build/global-state/navigationRef";
import { StackActions } from "expo-router/build/react-navigation/routers/StackRouter";

import { object, parse, string } from "valibot";

import domain from "@exactly/common/domain";
import links from "@exactly/common/links";

import { follow } from "../utils/apps";
import queryClient from "../utils/queryClient";
import reportError from "../utils/reportError";

const KEY = "update.route";
const Marker = object({ path: string(), route: string() });

export function redirectSystemPath({ path, initial }: { initial: boolean; path: string }) {
  if (!initial && (follow(path, "link") || path.startsWith("exactly://wallet"))) return "";
  let target: string | undefined;
  try {
    const extracted = extractExpoPathFromURL([], path);
    const url = new URL(extracted.startsWith("/") ? extracted : `/${extracted}`, "file:");
    const segments = decodeURIComponent(url.pathname)
      .split("/")
      .filter((segment) => segment !== "" && segment !== "." && !/^\(.*\)$/.test(segment));
    if (
      !url.host &&
      !url.searchParams.has("ref") &&
      !segments.includes("..") &&
      (segments[0] === undefined ||
        linkable.has(segments[0]) ||
        (path.startsWith("exactly:") && shortcuts.has(segments.join("/"))))
    ) {
      const query = String(new URLSearchParams([...url.searchParams].filter(([key]) => parameters.has(key))));
      target = `/${segments.map((segment) => encodeURIComponent(segment)).join("/")}${query ? `?${query}` : ""}`;
    }
  } catch {} // eslint-disable-line no-empty -- untrusted url
  if (!initial) {
    if (!target) browse(path);
    if (queryClient.getQueryData(["credential"])) {
      if (target === "/qr/setup" && navigationRef.isReady()) {
        const main = navigationRef.getRootState().routes[0]?.state?.routes.find(({ name }) => name === "(main)")?.state;
        if (main?.routes.some(({ name }) => name === "qr")) {
          navigationRef.dispatch({ ...StackActions.popTo("qr", undefined, { merge: true }), target: main.key });
          return "";
        }
      }
      return target ? home(target) : "";
    }
    if (target && target !== "/") queryClient.setQueryData<string>(["deeplink"], home(target));
    else queryClient.removeQueries({ queryKey: ["deeplink"] });
    return target ?? "";
  }
  return AsyncStorage.getItem(KEY)
    .then(async (saved) => {
      if (saved !== null) {
        await AsyncStorage.removeItem(KEY);
        const marker = parse(Marker, JSON.parse(saved));
        if (marker.path === path) return marker.route;
      }
      if (follow(path, "cold")) return "/";
      if (target && target !== "/")
        queryClient.setQueryData<string>(["deeplink"], (previous) => previous ?? home(target));
      if (!target) browse(path);
      return target ?? "/";
    })
    .catch((error: unknown) => {
      reportError(error);
      return target ?? "/";
    });
}

export async function remember(route: string) {
  const path = (Platform.OS === "ios" ? getLinkingURL() : await getInitialURL()) ?? createURL("/");
  await AsyncStorage.setItem(KEY, JSON.stringify({ path, route }));
}

export function forget() {
  return AsyncStorage.removeItem(KEY);
}

function home(target: string) {
  return target === "/" || target.startsWith("/?") ? `/(main)/(home)${target.slice(1)}` : target;
}

function browse(path: string) {
  let url: URL;
  try {
    url = new URL(path);
  } catch {
    return;
  }
  if (url.protocol !== "https:" || url.hostname !== domain || returns.has(url.pathname.replace(/\/$/, ""))) return;
  import("../utils/openBrowser")
    .then(({ default: openBrowser }) => openBrowser(`https://${domain}${url.pathname}${url.search}${url.hash}`))
    .catch(reportError);
}

const returns = new Set(["/add-funds", "/business", "/send-funds"]);

const linkable = new Set<string>(links);
const shortcuts = new Set(["add-funds", "qr/setup", "send-funds"]);
const parameters = new Set(["maturity", "support", "tab"]);
