import "../utils/onesignal";
import "../utils/subdivisions";

import React, { useLayoutEffect as useClientLayoutEffect, useEffect, useRef, useState } from "react";
import { initReactI18next } from "react-i18next";
import { AppState, BackHandler, Image, Platform } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { isRunningInExpoGo } from "expo";
import { useAssets } from "expo-asset";
import Constants from "expo-constants";
import { useFonts, type FontSource } from "expo-font";
import { getEnrolledLevelAsync, SecurityLevel } from "expo-local-authentication";
import { getLocales } from "expo-localization";
import {
  SplashScreen,
  Stack,
  useGlobalSearchParams,
  useNavigationContainerRef,
  useRouter,
  useSegments,
  useUnstableGlobalHref,
} from "expo-router";
import type { Href } from "expo-router";
import { channel, isEnabled } from "expo-updates";

import { YStack } from "tamagui";

import { sdk } from "@farcaster/miniapp-sdk";
import { chromeStackLineParser } from "@sentry/browser";
import {
  ErrorBoundary,
  extraErrorDataIntegration,
  feedbackIntegration,
  init,
  reactNavigationIntegration,
  setContext,
  wrap,
  type Breadcrumb,
} from "@sentry/react-native";
import { IsRestoringProvider, QueryClientProvider, useQuery, type Query } from "@tanstack/react-query";
import { getConnection, reconnect } from "@wagmi/core";
import { proxy } from "comlink";
import { use as configI18n } from "i18next";
import { WagmiProvider } from "wagmi";

import domain from "@exactly/common/domain";
import chain from "@exactly/common/generated/chain";

import SplineSans from "../assets/fonts/SplineSans.ttf";
import SplineSansMonoMedium from "../assets/fonts/SplineSansMono-Medium.otf";
import AppIcon from "../assets/icon.png";
import LaunchContext from "../components/context/LaunchContext";
import ThemeProvider, { isBaseTheme } from "../components/context/ThemeProvider";
import Error from "../components/shared/Error";
import { handlesBack } from "../components/shared/IconButton";
import Lock from "../components/shared/Lock";
import OfflineBanner from "../components/shared/OfflineBanner";
import Splash from "../components/shared/Splash";
import WalletSheet from "../components/shared/WalletSheet";
import WalletSwitchSheet from "../components/shared/WalletSwitchSheet";
import release from "../generated/release";
import en from "../i18n/en.json";
import esAR from "../i18n/es-AR.json";
import es from "../i18n/es.json";
import pt from "../i18n/pt.json";
import e2e from "../utils/e2e";
import { newMessage, present, type Session } from "../utils/intercom";
import queryClient, { hydrated, isServer } from "../utils/queryClient";
import reportError, { classifyError } from "../utils/reportError";
import { page } from "../utils/segment";
import { isUnavailable, origin } from "../utils/server";
import { check, launch, privacy, reload, resume, screen, track, unmounted } from "../utils/update";
import exaConfig from "../utils/wagmi/exa";
import ownerConfig, { getConnector as getOwnerConnector } from "../utils/wagmi/owner";
import { restored } from "../utils/wallet";

import type { Credential } from "@exactly/common/validation";
import type * as Devtools from "@tanstack/react-query-devtools";

SplashScreen.preventAutoHideAsync().catch(reportError);

configI18n(initReactI18next)
  .use({ type: "languageDetector", detect: () => getLocales()[0].languageTag })
  .init({
    load: "currentOnly",
    fallbackLng: (code) => {
      const [language, region] = code.split("-");
      if (language === "es" && region && ["AR", "CR", "GT", "HN", "NI", "PY", "SV", "UY"].includes(region))
        return ["es-AR", "es", "en"];
      if (language === "es") return ["es", "en"];
      if (language === "pt") return ["pt", "en"];
      return ["en"];
    },
    keySeparator: false,
    nsSeparator: false,
    interpolation: { escapeValue: false },
    react: { transDefaultProps: { tOptions: { interpolation: { escapeValue: true } }, shouldUnescape: true } },
    saveMissing: __DEV__ || e2e,
    missingKeyHandler: (languages, namespace, key) => {
      if (languages[0] !== "en") console.error("missing translation", languages.join(","), key); // eslint-disable-line no-console -- keys are the english copy
    },
    resources: {
      en: { translation: en },
      es: { translation: es },
      pt: { translation: pt },
      "es-AR": { translation: esAR },
    },
  })
  .catch(reportError);

export { ErrorBoundary } from "expo-router";
const routingInstrumentation = reactNavigationIntegration(); // TODO enable time to initial display after sentry upgrade
const userFeedback = feedbackIntegration({
  showName: false,
  showEmail: false,
  showBranding: false,
  formTitle: "Send report error",
  messageLabel: "Describe the issue",
  messagePlaceholder: "",
  submitButtonLabel: "Send report",
  cancelButtonLabel: "Cancel",
  styles: {
    container: { gap: 12, padding: 16 },
    label: { fontWeight: "bold" },
    textArea: { minHeight: 150, borderWidth: 1, borderColor: "#CCCCCC", borderRadius: 5 },
    input: { borderWidth: 1, borderRadius: 5, padding: 5, color: "#000000" },
    submitButton: {
      height: 50,
      borderRadius: 5,
      width: "100%",
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: isBaseTheme ? "#0000FF" : "#12A594",
    },
    cancelButton: {
      height: 50,
      borderRadius: 5,
      width: "100%",
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: "transparent",
    },
  },
});
const development = __DEV__ || (Platform.OS !== "web" && !e2e && !channel && isEnabled);
const local = development || (e2e && !process.env.EXPO_PUBLIC_CI);
init({
  release,
  dsn:
    process.env.EXPO_PUBLIC_SENTRY_DSN ??
    (local
      ? `http://spotlight@${Constants.expoConfig?.hostUri?.split(":")[0] ?? "localhost"}:8969/0`
      : "https://ac8875331e4cecd67dd0a7519a36dfeb@o1351734.ingest.us.sentry.io/4506186349674496"),
  environment: e2e
    ? "e2e"
    : channel || // eslint-disable-line @typescript-eslint/prefer-nullish-coalescing -- ignore empty string
      (Platform.OS === "web"
        ? ({ "web.exactly.app": "production" }[domain] ??
          /^(?<subdomain>.+)\.exactly\.app$/.exec(domain)?.groups?.subdomain ??
          "development")
        : development
          ? "development"
          : "production"),
  tracesSampleRate: 1,
  attachStacktrace: true,
  attachViewHierarchy: true,
  enableAutoSessionTracking: true,
  enableWatchdogTerminationTracking: false,
  tracePropagationTargets: [domain, origin],
  enableNativeFramesTracking: !isRunningInExpoGo(),
  enableTombstone: true,
  enableUserInteractionTracing: true,
  stackParser: Platform.OS === "web" ? undefined : [chromeStackLineParser],
  integrations: [
    routingInstrumentation,
    userFeedback,
    extraErrorDataIntegration(),
    {
      name: "HermesInternals",
      preprocessEvent: (event) => {
        for (const { stacktrace } of event.exception?.values ?? []) {
          for (const frame of stacktrace?.frames ?? []) {
            if (frame.filename?.endsWith("InternalBytecode.js")) {
              frame.filename = "[native code]";
              frame.in_app = false;
            }
          }
        }
      },
    },
    {
      name: "BrowserExtension",
      setup(client) {
        if (Platform.OS !== "web") return;
        let wrapper: string | undefined;
        const probe = new EventTarget();
        probe.addEventListener("probe", () => {
          const frame = client
            .getOptions()
            .stackParser(new globalThis.Error().stack ?? "")
            .at(-2);
          wrapper = frame && `${frame.filename}:${frame.lineno}:${frame.colno}`;
        });
        probe.dispatchEvent(new Event("probe"));
        const extensionErrors = new WeakSet<Error>();
        client.on("preprocessEvent", (event, { originalException } = {}) => {
          if (!(originalException instanceof globalThis.Error)) return;
          const urls = (event.exception?.values ?? [])
            .flatMap(({ stacktrace }) => stacktrace?.frames ?? [])
            .filter(({ filename, lineno, colno }) => `${filename}:${lineno}:${colno}` !== wrapper)
            .flatMap(({ filename }) => (filename && /^[a-z][\w+.-]*:/i.test(filename) ? [filename] : []));
          if (urls.length > 0 && urls.every((url) => /^(?:[a-z]+-)+extension:|^webkit-masked-url:/.test(url))) {
            extensionErrors.add(originalException);
          }
        });
        client.on("beforeSendEvent", (event, { originalException } = {}) => {
          if (
            originalException instanceof globalThis.Error &&
            extensionErrors.has(originalException) &&
            event.exception?.values?.some(({ mechanism }) => mechanism?.handled === false)
          ) {
            event.level = "info";
            event.tags = { ...event.tags, source: "extension" };
          }
        });
      },
    },
  ],
  beforeSend: (event, hint) => {
    if (event.request?.url) event.request.url = filterKey(event.request.url);
    let androidPasskey = false;
    let knownInfo = false;
    let knownWarning = false;
    let revert = false;
    for (const source of [
      hint.originalException,
      ...(event.exception?.values?.map(({ value }) => value) ?? []),
      event.message,
    ]) {
      const classification = classifyError(source);
      if (classification.knownInfo) knownInfo = true;
      if (classification.knownWarning) knownWarning = true;
      if (classification.revert) revert = true;
      if (classification.androidPasskey) androidPasskey = true;
      event.fingerprint ??= classification.fingerprint;
    }
    Object.assign(
      event,
      JSON.parse(JSON.stringify({ contexts: event.contexts, exception: event.exception }), (_, value: unknown) =>
        typeof value === "string"
          ? value.replaceAll(/^(.{1000}).+$/gm, "$1…")
          : Array.isArray(value)
            ? value.slice(0, 100)
            : value,
      ),
    );
    if (knownWarning) event.level = "warning";
    else if (knownInfo) event.level = "info";
    if (revert && event.fingerprint) {
      const views = event.contexts?.app?.view_names;
      const route = Array.isArray(views) && typeof views[0] === "string" ? views[0].replace(/\?.*$/, "") : "unknown";
      const reason = event.fingerprint[0];
      event.fingerprint = [route, ...event.fingerprint];
      const exception = event.exception?.values?.[0];
      if (exception) exception.type = reason ?? "unknown";
    }
    event.breadcrumbs = filterBreadcrumbs(event.breadcrumbs);
    if (androidPasskey && Platform.OS === "android") {
      return getEnrolledLevelAsync().then(
        (lock) => ({ ...event, tags: { ...event.tags, "passkey.lock": SecurityLevel[lock] ?? String(lock) } }),
        () => event,
      );
    }
    return event;
  },
  beforeSendTransaction: (event) => {
    if (event.request?.url) event.request.url = filterKey(event.request.url);
    event.breadcrumbs = filterBreadcrumbs(event.breadcrumbs);
    return event;
  },
  beforeSendSpan: (span) => ({
    ...span,
    description: span.description && filterKey(span.description),
    data: filterData(span.data),
  }),
  beforeBreadcrumb: (breadcrumb) =>
    breadcrumb.data ? { ...breadcrumb, data: filterData(breadcrumb.data) } : breadcrumb,
  spotlight: (__DEV__ || e2e) && (!local || !!process.env.EXPO_PUBLIC_SENTRY_DSN),
});
const useServerFonts = isServer ? useFonts : () => undefined; // eslint-disable-line @eslint-react/no-unnecessary-use-prefix -- ssr conditional
const useServerAssets = isServer ? useAssets : () => undefined; // eslint-disable-line @eslint-react/no-unnecessary-use-prefix -- ssr conditional
const useLayoutEffect = isServer ? () => undefined : useClientLayoutEffect; // eslint-disable-line @eslint-react/no-unnecessary-use-prefix -- ssr conditional
const ReactQueryDevtools =
  __DEV__ && !!JSON.parse(process.env.EXPO_PUBLIC_DEVTOOLS ?? String(Platform.OS === "web"))
    ? (require("@tanstack/react-query-devtools") as typeof Devtools).ReactQueryDevtools // eslint-disable-line unicorn/prefer-module
    : undefined;

export default wrap(RootLayout, { touchEventBoundaryProps: { extractTextFromChildren: false } });

function RootLayout() {
  const navigationContainer = useNavigationContainerRef();
  const [restoring, setRestoring] = useState(true);
  const { data: held } = useQuery<boolean>({ queryKey: ["update", "held"] }, queryClient);

  useServerFonts({
    "SplineSansMono-Medium": SplineSansMonoMedium as FontSource,
    "Spline Sans": { uri: SplineSans, weight: "300 700" },
  });
  useServerAssets([AppIcon]);
  useEffect(() => {
    routingInstrumentation.registerNavigationContainer(navigationContainer);
  }, [navigationContainer]);

  useEffect(() => {
    if (held && !restoring) unmounted();
  }, [held, restoring]);

  useEffect(() => {
    const done = () => setRestoring(false);
    hydrated.then(done, done);
  }, []);

  useEffect(() => {
    reconnect(exaConfig).catch(reportError);
    reconnect(ownerConfig).then(restored).catch(reportError);
    getOwnerConnector()
      .then(async (connector) => {
        const provider = await connector.getProvider({ chainId: chain.id });
        setContext("wallet", { connector: connector.id, keys: provider ? Object.keys(provider) : undefined });
      })
      .catch(reportError);
    if (__DEV__) return;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") check().catch(reportError);
      else if (state === "background") reload(undefined, { boot: true, background: true }).catch(reportError);
    });
    return () => {
      subscription.remove();
    };
  }, []);

  useLayoutEffect(() => {
    if (Platform.OS !== "web") return;
    const loader = document.querySelector("#app-loader");
    const root = document.querySelector("#root");
    if (!(loader instanceof HTMLElement) || !(root instanceof HTMLElement)) return;
    root.style.visibility = "visible";
    loader.remove();
  }, []);

  return (
    <WagmiProvider config={exaConfig}>
      <QueryClientProvider client={queryClient}>
        <IsRestoringProvider value={restoring}>
          <GestureHandlerRootView style={{ flex: 1 }}>
            <SafeAreaProvider>
              <ThemeProvider>
                <ErrorBoundary
                  onError={() => {
                    SplashScreen.hideAsync().catch(reportError);
                    check().catch(reportError);
                  }}
                  fallback={(data) => (
                    <Error
                      resetError={() => {
                        reload()
                          .then((reloaded) => {
                            if (!reloaded) data.resetError();
                          })
                          .catch(reportError);
                      }}
                    />
                  )}
                >
                  {held ? (
                    <YStack
                      flex={1}
                      alignItems="center"
                      justifyContent="center"
                      backgroundColor={screen().backgroundColor}
                    >
                      <Image
                        source={screen().image}
                        resizeMode="contain"
                        style={{ width: screen().size, height: screen().size }}
                      />
                    </YStack>
                  ) : (
                    <Navigator />
                  )}
                </ErrorBoundary>
              </ThemeProvider>
            </SafeAreaProvider>
          </GestureHandlerRootView>
          {ReactQueryDevtools && <ReactQueryDevtools initialIsOpen={false} client={queryClient} />}
        </IsRestoringProvider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}

function unused(query: Query) {
  return (
    query.getObserversCount() === 0 &&
    (query.queryKey[0] !== "contacts" || query.queryKey.length < 3) &&
    (query.queryKey[0] !== "settings" ||
      !["pay-intro-seen", "pay-opened"].includes(query.queryKey[1] as string) ||
      query.queryKey.length < 3) &&
    (query.queryKey[0] !== "offramp" || query.queryKey[1] !== "unsure") &&
    (query.queryKey[0] !== "auth" || query.state.fetchStatus === "idle") &&
    (query.queryKey[0] !== "wallet" || query.queryKey[1] !== "app")
  );
}

function Navigator() {
  const { data: credential, isLoading, isFetched } = useQuery<Credential>({ queryKey: ["credential"] });
  const { data: isMiniApp } = useQuery({ queryKey: ["is-miniapp"] });
  const { data: intercom } = useQuery<Session>({ queryKey: ["intercom"] });
  const { data: lock } = useQuery<number>({ queryKey: ["lock"] });
  const { data: setting = !e2e } = useQuery<boolean>({ queryKey: ["settings", "lock"] });
  const ready = !isLoading && isFetched;
  const authenticated = ready && !!credential;
  const lockable = authenticated && setting;
  const locked = lockable && !!lock;
  const href = useUnstableGlobalHref();
  const parameters = useGlobalSearchParams();
  const support = Array.isArray(parameters.support) ? parameters.support[0] : parameters.support;
  const authenticatedRef = useRef(authenticated);
  const signedRef = useRef(false);
  const pendingRef = useRef<string>(undefined);
  const consumedRef = useRef<string>(undefined);
  const router = useRouter();
  useEffect(() => {
    if (!authenticated) {
      if (authenticatedRef.current) queryClient.removeQueries({ predicate: unused });
      authenticatedRef.current = false;
      if (!signedRef.current && href.split(/[/#]/)[1])
        queryClient.setQueryData<string>(["deeplink"], (previous) => previous ?? href);
      return;
    }
    const path = queryClient.getQueryData<string>(["deeplink"]);
    if (path) {
      queryClient.removeQueries({ queryKey: ["deeplink"] });
      if (path !== href) router.replace(path as Href);
    }
    authenticatedRef.current = true;
    signedRef.current = true;
  }, [authenticated, href, router]);
  useEffect(() => {
    if (authenticated || !signedRef.current) return;
    const cache = queryClient.getQueryCache();
    return cache.subscribe(({ type, query }) => {
      if (type === "observerRemoved" && !queryClient.getQueryData(["credential"]) && unused(query)) cache.remove(query); // eslint-disable-line @typescript-eslint/no-unsafe-argument -- cache events carry untyped queries
    });
  }, [authenticated]);
  useEffect(() => {
    if (!ready) return;
    if (!lockable) queryClient.setQueryData<number>(["lock"], 0);
    privacy?.protect(lockable).catch(reportError);
    return () => {
      privacy?.protect(false).catch(reportError);
    };
  }, [ready, lockable]);
  useEffect(() => {
    if (support === undefined) consumedRef.current = undefined;
    else if (support !== consumedRef.current) pendingRef.current = support;
    if (locked) return;
    if (!authenticated || !intercom || intercom.expires < Date.now() || pendingRef.current === undefined) return;
    const message = pendingRef.current;
    pendingRef.current = undefined;
    consumedRef.current = message;
    (message ? newMessage(message) : present())
      .finally(() => router.setParams({ support: undefined }))
      .catch(reportError);
  }, [authenticated, intercom, locked, router, support]);
  useEffect(() => {
    const route = resume();
    if (route && route !== href) router.replace(route as Href);
  }, [href, router]);
  const segments = useSegments();
  const segmentsRef = useRef(segments);
  segmentsRef.current = segments;
  useEffect(() => {
    if (Platform.OS !== "android") return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      const [group, child] = segmentsRef.current;
      if (handlesBack() || router.canGoBack() || group !== "(main)" || child === "(home)") return false;
      router.dismissTo("/(main)/(home)");
      return true;
    });
    return () => subscription.remove();
  }, [router]);
  useEffect(() => {
    if (!href) return;
    const visited = href.replace(/^\/wc\?.*/, "/wc");
    track(visited);
    page(visited);
  }, [href]);
  const [launched, setLaunched] = useState(false);
  const [entered, setEntered] = useState(false);
  if (launched && !locked && !entered) setEntered(true);
  useEffect(() => {
    if (!ready) return;
    launch()
      .then((reloaded) => {
        if (reloaded) return;
        if (isMiniApp) {
          sdk.actions
            .ready(
              // @ts-expect-error ready takes no arguments
              proxy({
                getAddress: () => getConnection(exaConfig).address,
                hasCard: () =>
                  queryClient
                    .fetchQuery({ queryKey: ["card", "details"], staleTime: 3000, retry: false })
                    .then((card) => !!card)
                    .catch((error: unknown) => (isUnavailable(error) ? false : undefined)),
              }),
            )
            .catch(reportError);
        }
        SplashScreen.hideAsync().catch(reportError);
        setLaunched(true);
      })
      .catch((error: unknown) => {
        reportError(error);
        setLaunched(true);
      });
  }, [ready, isMiniApp]);
  return (
    <LaunchContext value={entered || Platform.OS === "web"}>
      <YStack
        flex={1}
        collapsable={false}
        aria-hidden={locked}
        opacity={entered || Platform.OS === "web" ? 1 : 0}
        onTouchStart={() => {
          if (queryClient.getQueryState(["auth"])?.error) queryClient.setQueryData(["lock", "touched"], Date.now());
        }}
      >
        <OfflineBanner>
          <Stack screenOptions={{ headerShown: false }}>
            <Stack.Protected guard={!authenticated}>
              <Stack.Screen name="(auth)" />
            </Stack.Protected>
            <Stack.Protected guard={authenticated}>
              <Stack.Screen name="(main)" />
            </Stack.Protected>
          </Stack>
        </OfflineBanner>
      </YStack>
      <WalletSwitchSheet />
      <WalletSheet />
      {Platform.OS !== "web" && <Splash isReady={entered} />}
      {launched && locked && <Lock key={lock} lock={lock} splash={!entered} />}
    </LaunchContext>
  );
}

function filterBreadcrumbs(breadcrumbs: Breadcrumb[] | undefined) {
  return breadcrumbs?.map((breadcrumb) =>
    breadcrumb.data
      ? {
          ...breadcrumb,
          data: filterData(breadcrumb.data),
        }
      : breadcrumb,
  );
}

function filterData<T>(data: Record<string, T>) {
  const to = Object.values(data).some((value) => typeof value === "string" && rampTo(value));
  return Object.fromEntries(
    Object.entries(data).map(([key, value]) => [key, typeof value === "string" ? filterKey(value, to) : value]),
  );
}

function filterKey(value: string, to = rampTo(value)) {
  const filtered = value.replaceAll(/((?:^|[?&])(?:symKey|uri)=)[^&#]*/gi, "$1[Filtered]");
  return to ? filtered.replaceAll(/((?:^|[?&])(?:k|%6b)(?:e|%65)(?:y|%79)=)[^&#]*/gi, "$1[Filtered]") : filtered;
}

function rampTo(value: string) {
  return /\/ramp\/to(?:[?#]|$)/.test(value);
}
