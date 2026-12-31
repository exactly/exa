import AsyncStorage from "@react-native-async-storage/async-storage";
import { AppState, Platform } from "react-native";

import type { toast } from "@tamagui/toast";

import { sdk } from "@farcaster/miniapp-sdk";
import { createAsyncStoragePersister } from "@tanstack/query-async-storage-persister";
import {
  persistQueryClientRestore,
  persistQueryClientSave,
  persistQueryClientSubscribe,
} from "@tanstack/query-persist-client-core";
import {
  dehydrate,
  MutationCache,
  onlineManager,
  QueryCache,
  QueryClient,
  skipToken,
  type Query,
} from "@tanstack/react-query";
import i18n from "i18next";
import { zeroAddress } from "viem";
import { deserialize, serialize } from "wagmi";
import { hashFn, structuralSharing } from "wagmi/query";

import chain from "@exactly/common/generated/chain";

import { ping } from "./connectivity";
import errorToast from "./errorToast";
import reportError, { classifyError, requestSpans } from "./reportError";
import { isAvailable as isOwnerAvailable } from "./wagmi/owner";
import release from "../generated/release";

import type { Activity } from "./server";
import type { EventData, EventKind, ErrorCode as ServerErrorCode } from "@exactly/server/api"; // eslint-disable-line @nx/enforce-module-boundaries
import type { Span } from "@sentry/react-native";
import type { PersistedClient } from "@tanstack/query-persist-client-core";

const INVALIDATE_ON_UPGRADE = new Set([
  "kyc",
  "card",
  "bridge",
  "deployed",
  "feeds",
  "swap",
  "proposal",
  "lifi",
  "network",
  "estimateCalls",
  "ramp",
]);
export const isServer = typeof window === "undefined";

export function triage(error: unknown) {
  if (!(error instanceof APIError)) return;
  switch (error.text) {
    case "bad kyc":
    case "transfer not found":
      return "warn";
    case "missing amount":
    case "no kyc":
    case "not started":
      return "drop";
  }
}

function versionAwareDeserialize(cache: string): PersistedClient {
  const persistedClient: PersistedClient = deserialize(cache);
  if (persistedClient.buster === release) return persistedClient;
  persistedClient.clientState.queries = persistedClient.clientState.queries.filter(
    (query) =>
      !INVALIDATE_ON_UPGRADE.has(query.queryKey[0] as string) ||
      (query.queryKey[0] === "ramp" && query.queryKey[1] === "onboarding-intent"),
  );
  persistedClient.buster = release;
  return persistedClient;
}

const key = `tanstack.${chain.id}`;
function serializeClient(client: PersistedClient) {
  for (const { queryKey, state } of client.clientState.queries) {
    const trim = queryClient.getQueryDefaults(queryKey).meta?.persist;
    if (trim && state.data) state.data = trim(state.data as never);
  }
  return serialize(client);
}
const base =
  Platform.OS === "android" ? { getItem: getCache, setItem: setCache, removeItem: removeCache } : AsyncStorage;
let frozen = false;
const storage = {
  getItem: (name: string) => base.getItem(name),
  removeItem: (name: string) => base.removeItem(name),
  setItem: (name: string, value: string) => (frozen ? Promise.resolve() : base.setItem(name, value)),
};
const persisterOptions = { key, serialize: serializeClient, deserialize: versionAwareDeserialize, storage };
export const persister = createAsyncStoragePersister(persisterOptions);
const immediatePersister = createAsyncStoragePersister({ ...persisterOptions, throttleTime: 0 });
const failing = new WeakSet<Query<unknown, unknown>>();
const queryClient = new (class extends QueryClient {
  override fetchQuery: QueryClient["fetchQuery"] = (options) =>
    super.fetchQuery({ retry: this.getQueryDefaults(options.queryKey).retry ?? false, ...options });
})({
  queryCache: new QueryCache({
    onSuccess: (_, query) => {
      failing.delete(query);
    },
    onError: (error, query) => {
      if (query.meta?.reportOnce) {
        if (failing.has(query)) return;
        failing.add(query);
      }
      if (query.meta?.dropError?.(error)) return;
      if (query.meta?.warnError?.(error)) return reportError(error, { level: "warning" });
      if (query.queryKey[0] !== "auth" && queryClient.getQueryState(["auth"])?.error === error) return;
      if (error instanceof Error && error.message === "don't refetch") return;
      if (error instanceof APIError) {
        if (error.code === 401 && error.text === "unauthorized") return;
        const value = triage(error);
        if (value === "warn") return reportError(error, { level: "warning" });
        if (value === "drop") return;
      }
      reportError(error);
    },
  }),
  mutationCache: new MutationCache({
    onError: (error, _variables, _context, mutation) => {
      const notice = mutation.meta?.toast?.(error);
      if (notice) errorToast(error, ...notice);
    },
  }),
  defaultOptions: {
    mutations: { networkMode: "always" },
    queries: {
      networkMode: "always",
      refetchOnReconnect: true,
      retry: (failureCount, error) => {
        if (classifyError(error).network !== undefined && !(error instanceof NetworkError)) ping().catch(reportError);
        return (
          failureCount < 3 && onlineManager.isOnline() && !(error instanceof Error && error.message === "UserCancelled")
        );
      },
      queryKeyHashFn: hashFn,
      structuralSharing,
    },
  },
});

export const hydrated =
  typeof window === "undefined"
    ? Promise.resolve()
    : persistQueryClientRestore({ queryClient, persister, maxAge: 30 * 24 * 60 * 60_000, buster: release }).catch(
        (error: unknown) => {
          reportError(error);
          throw error;
        },
      );

const dehydrateOptions = {
  shouldDehydrateQuery: ({ queryKey, state }: Query) =>
    state.status === "success" &&
    ![
      "activity",
      "banner",
      "externalAssets",
      "capabilities",
      "deeplink",
      "deposits",
      "ens",
      "funding",
      "lock",
      "prices",
      "send",
      "sheets",
      "subdivisions",
      "update",
      "zxing",
    ].includes(queryKey[0] as string) &&
    !(queryKey[0] === "apps" && !["paired", "proposals", "sent", "sessions"].includes(queryKey[1] as string)) &&
    !(queryKey[0] === "card" && queryKey[1] !== "details") &&
    !(queryKey[0] === "offramp" && queryKey[1] !== "unsure") &&
    !(queryKey[0] === "kyc" && queryKey[1] !== "status" && queryKey[1] !== "panda") &&
    !(queryKey[0] === "onesignal" && queryKey[1] === "prompt") &&
    !(queryKey[0] === "wallet" && (queryKey[1] === "handoff" || queryKey[2])) &&
    !(queryKey[0] === "lifi" && queryKey[1] !== "balances") &&
    !(
      queryKey[0] === "ramp" &&
      (queryKey[1] === "kyc-tokens" ||
        queryKey[1] === "liveness" ||
        queryKey[1] === "repair" ||
        queryKey[1] === "to" ||
        queryKey[1] === "trace" ||
        (queryKey[1] === "pay" && queryKey[2] !== "available"))
    ) &&
    !(queryKey[0] === "readContract" && (queryKey[1] as { functionName?: string }).functionName === "prices") &&
    !((queryKey[0] === "exa" || queryKey[0] === "create3") && state.data === false),
};

let restored = false;
if (typeof window !== "undefined") {
  const subscribe = () => {
    restored = true;
    AppState.addEventListener("change", (state) => {
      if (state !== "active" && !frozen) persist().catch(reportError);
    });
    queryClient.getQueryCache().subscribe((event) => {
      const changed =
        event.type === "removed" ||
        (event.type === "updated" &&
          (event.action.type === "setState" || (event.action.type === "success" && event.action.manual)));
      const query = event.query as Query;
      if (!changed || (query.state.status === "success" && !dehydrateOptions.shouldDehydrateQuery(query))) return;
      persistQueryClientSave({ queryClient, persister: immediatePersister, dehydrateOptions, buster: release }).catch(
        reportError,
      );
    });
    return persistQueryClientSubscribe({ queryClient, persister, dehydrateOptions, buster: release });
  };
  hydrated.then(subscribe, subscribe);
}

export function persist() {
  if (!restored) return Promise.resolve();
  return base.setItem(
    key,
    serializeClient({ timestamp: Date.now(), buster: release, clientState: dehydrate(queryClient, dehydrateOptions) }),
  );
}

export function migrateAccount(account: string | undefined) {
  if (!account || account === zeroAddress) return;
  for (const legacyKey of [
    ["contacts", "saved"],
    ["contacts", "recent"],
    ["settings", "pay-intro-seen"],
    ["settings", "pay-opened"],
  ]) {
    const legacy = queryClient.getQueryData(legacyKey);
    if (!legacy) continue;
    queryClient.setQueryData([...legacyKey, account], (value: unknown) => value ?? legacy);
    queryClient.removeQueries({ queryKey: legacyKey, exact: true });
  }
}

export function freeze() {
  const saved = persist();
  frozen = restored;
  return saved;
}

export function thaw() {
  if (!frozen) return Promise.resolve();
  frozen = false;
  return persist();
}

queryClient.setMutationDefaults(["sendCalls"], {
  meta: {
    toast: (error) =>
      classifyError(error).passkeyWarning ? [i18n.t("Something went wrong. Please try again.")] : undefined,
  },
});
queryClient.setQueryDefaults(["banner"], { gcTime: Infinity, queryFn: skipToken });
queryClient.setQueryDefaults(["bridges"], { gcTime: Infinity, staleTime: Infinity, queryFn: skipToken });
queryClient.setQueryDefaults(["credential"], {
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: () => {
    throw new Error("don't refetch");
  },
});
queryClient.setQueryDefaults(["deeplink"], { staleTime: Infinity, gcTime: isServer ? Infinity : 30 * 60_000 });
queryClient.setQueryDefaults(["draft"], { gcTime: isServer ? Infinity : 30 * 60_000 });
queryClient.setQueryDefaults(["lock"], { gcTime: Infinity, queryFn: skipToken });
queryClient.setQueryDefaults(["offramp"], { gcTime: isServer ? Infinity : 30 * 60_000, queryFn: skipToken });
queryClient.setQueryDefaults(["offramp", "unsure"], { gcTime: Infinity, queryFn: skipToken });
queryClient.setQueryDefaults(["getBytecode"], { staleTime: (query) => (query.state.data ? Infinity : 0) });
queryClient.setQueryDefaults(["funding"], { staleTime: Infinity, gcTime: Infinity, queryFn: skipToken });
queryClient.setQueryDefaults(["intercom"], { gcTime: Infinity, queryFn: skipToken });
queryClient.setQueryDefaults(["sheets"], { gcTime: Infinity, queryFn: skipToken });
queryClient.setQueryDefaults(["update"], { gcTime: Infinity, queryFn: skipToken });
queryClient.setQueryDefaults(["readContract"], {
  queryFn: () => {
    throw new Error("don't refetch");
  },
});
queryClient.setQueryDefaults(["readContract", { functionName: "getExecutionFunctionConfig" }], {
  meta: { reportOnce: true },
});
queryClient.setQueryDefaults(["plugin", "proposalManager"], { meta: { reportOnce: true } });
queryClient.setQueryDefaults(["ramp", "onboarding-intent"], { gcTime: Infinity, queryFn: skipToken });
queryClient.setQueryDefaults(["settings", "sensitive"], {
  initialData: false,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: () => queryClient.getQueryData(["settings", "sensitive"]),
});
queryClient.setQueryDefaults(["settings", "alertShown"], {
  initialData: true,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: () => queryClient.getQueryData(["settings", "alertShown"]),
});
queryClient.setQueryDefaults(["settings", "lock"], { gcTime: Infinity, queryFn: skipToken });
queryClient.setQueryDefaults(["settings", "installments"], {
  initialData: 1,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: () => queryClient.getQueryData(["settings", "installments"]),
});
queryClient.setQueryDefaults<boolean>(["settings", "advanced-mode"], {
  initialData: false,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: ({ queryKey }) => queryClient.getQueryData(queryKey) ?? false,
});
queryClient.setQueryDefaults<boolean>(["settings", "advanced-spotlight"], {
  initialData: false,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: ({ queryKey }) => queryClient.getQueryData(queryKey) ?? false,
});
queryClient.setQueryDefaults<boolean>(["settings", "card-support-contacted"], {
  initialData: false,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: ({ queryKey }) => queryClient.getQueryData(queryKey) ?? false,
});
queryClient.setQueryDefaults<boolean>(["settings", "local-currency"], {
  initialData: false,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: ({ queryKey }) => queryClient.getQueryData(queryKey) ?? false,
});
queryClient.setQueryDefaults<boolean>(["settings", "local-currency-tip"], {
  initialData: false,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: () => queryClient.getQueryData(["settings", "local-currency-tip"]) ?? false,
});
queryClient.setQueryDefaults<boolean>(["settings", "promo-seen"], {
  initialData: false,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: ({ queryKey }) => queryClient.getQueryData(queryKey) ?? false,
});
queryClient.setQueryDefaults<boolean>(["settings", "swap-sheet"], {
  initialData: false,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: ({ queryKey }) => queryClient.getQueryData(queryKey) ?? false,
});
queryClient.setQueryDefaults(["simulate-purchase", "installments"], {
  initialData: 1,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: () => queryClient.getQueryData(["simulate-purchase", "installments"]),
});
queryClient.setQueryDefaults(["contacts", "saved"], {
  initialData: undefined,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: () => {
    throw new Error("don't refetch");
  },
});
queryClient.setQueryDefaults(["contacts", "recent"], {
  initialData: undefined,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: () => {
    throw new Error("don't refetch");
  },
});
queryClient.setQueryDefaults(["contacts", "offramp"], {
  initialData: undefined,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: () => {
    throw new Error("don't refetch");
  },
});
queryClient.setQueryDefaults(["sends"], {
  initialData: undefined,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: () => {
    throw new Error("don't refetch");
  },
  meta: {
    persist: (sends: Record<string, number>) =>
      Object.fromEntries(Object.entries(sends).filter(([, date]) => date > Date.now() - 3_600_000)),
  },
});
queryClient.setQueryDefaults(["card-details-open"], {
  initialData: false,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: () => queryClient.getQueryData(["card-details-open"]),
});
queryClient.setQueryDefaults(["user", "country"], {
  initialData: null,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: () => queryClient.getQueryData(["user", "country"]),
});
queryClient.setQueryDefaults(["user", "name"], {
  initialData: null,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: () => queryClient.getQueryData(["user", "name"]),
});
queryClient.setQueryDefaults(["settings", "rollover-intro-shown"], {
  initialData: false,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: () => queryClient.getQueryData(["settings", "rollover-intro-shown"]),
});
queryClient.setQueryDefaults<boolean>(["settings", "stocks-intro-shown"], {
  initialData: false,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: ({ queryKey }) => queryClient.getQueryData(queryKey) ?? false,
});
queryClient.setQueryDefaults<boolean>(["settings", "stocks-tab-seen"], {
  initialData: false,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: ({ queryKey }) => queryClient.getQueryData(queryKey) ?? false,
});
queryClient.setQueryDefaults<boolean>(["settings", "pay-intro-seen"], {
  initialData: false,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: ({ queryKey }) => queryClient.getQueryData(queryKey) ?? false,
});
queryClient.setQueryDefaults<boolean>(["settings", "pay-opened"], {
  initialData: false,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: ({ queryKey }) => queryClient.getQueryData(queryKey) ?? false,
});
queryClient.setQueryDefaults(["settings", "arrived"], { gcTime: Infinity });
queryClient.setQueryDefaults(["settings", "bridge-needed-shown"], {
  initialData: false,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: () => queryClient.getQueryData(["settings", "bridge-needed-shown"]),
});
queryClient.setQueryDefaults(["settings", "bridge-swap-needed-shown"], {
  initialData: false,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: () => queryClient.getQueryData(["settings", "bridge-swap-needed-shown"]),
});
queryClient.setQueryDefaults(["settings", "swap-needed-shown"], {
  initialData: false,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: () => queryClient.getQueryData(["settings", "swap-needed-shown"]),
});
queryClient.setQueryDefaults(["ramp", "quote"], {
  retry: (count, error) =>
    !(error instanceof APIError && error.code === 400) &&
    !(error instanceof Error && error.message === "UserCancelled") &&
    count < 3 &&
    onlineManager.isOnline(),
});
queryClient.setQueryDefaults(["manual-repayment-acknowledged"], {
  initialData: false,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: () => queryClient.getQueryData(["manual-repayment-acknowledged"]),
});
queryClient.setQueryDefaults<AuthMethod>(["method"], {
  initialData: undefined,
  retry: false,
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: () => {
    throw new Error("don't refetch");
  },
});
queryClient.setQueryDefaults(["is-owner-available"], {
  retry: false,
  gcTime: Infinity,
  queryFn: isOwnerAvailable,
});
queryClient.setQueryDefaults(["is-miniapp"], {
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: async () => {
    return await sdk.isInMiniApp();
  },
});
queryClient.setQueryDefaults<EmbeddingContext>(["embedding-context"], {
  staleTime: Infinity,
  gcTime: Infinity,
  queryFn: async () => {
    if (await sdk.isInMiniApp()) {
      const { client } = await sdk.context;
      switch (client.clientFid) {
        case 9152:
          switch (client.platformType) {
            case "web":
              return "farcaster-web" as const;
            default:
              return "farcaster" as const;
          }
        case 309_857:
          return "base" as const;
        default:
          return "unknown" as const;
      }
    }
    if (navigator.userAgent?.includes("MetaMask")) return "metamask" as const; // eslint-disable-line @typescript-eslint/no-unnecessary-condition
    if (navigator.userAgent?.includes("Phantom")) return "phantom" as const; // eslint-disable-line @typescript-eslint/no-unnecessary-condition
    return null;
  },
});
export type AuthMethod = "siwe" | "webauthn";
export type EmbeddingContext = "base" | "farcaster" | "farcaster-web" | "metamask" | "phantom" | "unknown" | null;
export type ActivityItem = Activity[number];

export default queryClient;

export type ErrorCode = "unexpected error" | ServerErrorCode;

export class APIError extends Error {
  code: number;
  endpoint: string;
  text: string extends ErrorCode ? never : ErrorCode | undefined;
  constructor(
    method: string,
    response: { status: number; statusText: string; url: string },
    text?: string extends ErrorCode ? never : ErrorCode,
  ) {
    super(`${response.status} ${text ?? response.statusText}`);
    this.code = response.status;
    this.endpoint = endpoint(method, response.url);
    this.text = text;
    this.name = "APIError";
    const span = requestSpans.get(response);
    if (span) requestSpans.set(this, span);
  }
}

export class NetworkError extends Error {
  endpoint: string;
  constructor(method: string, url: string, cause: unknown, span?: Span) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.endpoint = endpoint(method, url);
    this.name = "NetworkError";
    if (span) requestSpans.set(this, span);
  }
}

declare module "@tanstack/react-query" {
  // eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- module augmentation requires interface merging
  interface Register {
    mutationMeta: {
      toast?: (error: Error) => [title: string, options?: Parameters<typeof toast.error>[1]] | undefined;
    };
    queryMeta: {
      dropError?: (error: unknown) => boolean | undefined;
      events?: readonly EventKind[];
      persist?: (data: never) => unknown;
      receive?: { [K in keyof EventData]?: (data: EventData[K], current: never) => unknown };
      reportOnce?: boolean;
      rerun?: boolean;
      warnError?: (error: unknown) => boolean | undefined;
    };
  }
}

function endpoint(method: string, url: string) {
  return `${method} ${url.replaceAll(/^[a-z]+:\/\/[^/]+|[?#].*$/gi, "").replaceAll(/\/[^/]*\d[^/]*/g, "/:id")}`;
}

async function getCache(name: string) {
  const value = await AsyncStorage.getItem(name);
  const keys = Array.from(
    { length: Number(/^chunks:(\d+)$/.exec(value ?? "")?.[1] ?? 0) },
    (_, index) => `${name}.${index}`,
  );
  try {
    const stale = await AsyncStorage.getAllKeys().then((stored) =>
      stored.filter((row) => row.startsWith(`${name}.`) && !keys.includes(row)),
    );
    if (stale.length > 0) await AsyncStorage.multiRemove(stale);
  } catch (error: unknown) {
    reportError(error);
  }
  if (keys.length === 0) return value;
  const chunks = await AsyncStorage.multiGet(keys).then((rows) =>
    keys.map((chunk) => rows.find(([row]) => row === chunk)?.[1]),
  );
  return chunks.every((chunk) => typeof chunk === "string") ? chunks.join("") : null;
}
function setCache(name: string, value: string) {
  if (value.length <= limit || new TextEncoder().encode(value).length < 1_900_000) {
    return AsyncStorage.setItem(name, value);
  }
  const chunks: [string, string][] = [];
  for (let start = 0; start < value.length; ) {
    const end = start + limit - ((value.codePointAt(start + limit - 1) ?? 0) > 0xff_ff ? 1 : 0);
    chunks.push([`${name}.${chunks.length}`, value.slice(start, end)]);
    start = end;
  }
  return AsyncStorage.multiSet([...chunks, [name, `chunks:${chunks.length}`]]);
}
function removeCache(name: string) {
  return AsyncStorage.getAllKeys().then((stored) =>
    AsyncStorage.multiRemove(stored.filter((row) => row === name || row.startsWith(`${name}.`))),
  );
}

const limit = 500_000;
