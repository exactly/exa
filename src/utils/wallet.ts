import { AppState, Linking, Platform } from "react-native";

import { onlineManager, QueryObserver, queryOptions, skipToken } from "@tanstack/react-query";
import { connect, disconnect, getConnection, type Connector } from "@wagmi/core";
import { array, boolean, nullish, object, parse, string } from "valibot";

import { ping } from "./connectivity";
import { lifiChainsOptions } from "./lifi";
import openApp from "./openApp";
import queryClient, { hydrated } from "./queryClient";
import { projectId } from "./relay";
import reportError, { classifyError } from "./reportError";
import ownerConfig, { isAvailable } from "./wagmi/owner";
import { want, type WalletMessage } from "./wagmi/walletConnect";

export function connectWallet() {
  return (attempt ??= new Promise<boolean>((resolve) => {
    done = resolve;
    queryClient.prefetchQuery(lifiChainsOptions).catch(reportError);
    update({ failed: undefined, missing: false, open: true, wallet: undefined });
    pair();
  }));
}

export function restored(connections: readonly unknown[]) {
  isolate();
  if (connections.length === 0) return hydrated.then(lose);
}

export function forget() {
  update({ lost: false });
}

export function quit() {
  update({ href: undefined });
  if (attempt) settle(false);
}

export function settle(connected: boolean) {
  attempt = undefined;
  want(connected && getConnection(ownerConfig).connector?.id === connector.id);
  if (connected) {
    accepted = getConnection(ownerConfig).connector?.uid;
    isolate();
  }
  update({ failed: undefined, lost: false, missing: false, open: false, wallet: undefined });
  done?.(connected);
}

export function pair() {
  want(true);
  update({ failed: undefined });
  if (pairing) return;
  pairing = true;
  connect(ownerConfig, { connector })
    .finally(() => {
      pairing = false;
    })
    .then(async () => {
      update({ uri: undefined });
      if (!attempt) {
        await disconnect(ownerConfig, { connector }).catch(reportError);
        return;
      }
      const { session } = (await connector.getProvider()) as { session?: Session };
      const wallet = read().wallet;
      queryClient.setQueryData<Wallet>(["wallet", "app"], {
        ...wallet,
        id: wallet?.id ?? "",
        name: session?.peer.metadata.name ?? wallet?.name ?? "",
        link: wallet && (wallet.link ?? scheme(session?.peer.metadata.redirect?.native)),
      });
      settle(true);
    })
    .catch((error: unknown) => {
      const { uri, wallet } = read();
      update({ uri: undefined });
      if (!attempt) return;
      const expired = error instanceof Error && error.message.includes("Proposal expired");
      if (expired && !wallet) {
        pair();
        return;
      }
      if (classifyError(error).walletRejected) {
        update({ failed: "unapproved" });
        return;
      }
      const internet = onlineManager.isOnline() || queryClient.getQueryData<boolean>(["banner", "internet"]);
      update({ failed: uri && (!expired || internet) ? "unapproved" : "unreachable" });
      reportError(error);
      return ping();
    });
}

export async function extend(extension: Connector) {
  if (getConnection(ownerConfig).connector?.uid !== extension.uid) {
    accepted = undefined;
    await connect(ownerConfig, { connector: extension });
  }
  if (attempt) settle(true);
  else if (accepted !== extension.uid) await disconnect(ownerConfig, { connector: extension });
}

export function choose(wallet?: Wallet) {
  const { failed, uri } = update({ missing: false, wallet });
  if (failed) pair();
  else if (wallet && uri) launch();
}

export function launch() {
  const { href, uri, wallet } = read();
  const target = href ?? (uri && (wallet?.link ? `${wallet.link}wc?uri=${encodeURIComponent(uri)}` : uri));
  if (!target) return;
  if (Platform.OS === "web") {
    if (target.startsWith("https:")) window.open(target, "_blank", "noopener");
    else window.open(target, "_self");
    return;
  }
  openApp(target)
    .then(() => update({ missing: false }))
    .catch(() => update({ missing: true }));
}

export function cancel() {
  const { cancel: reject, leaving, transaction } = read();
  if (transaction && !leaving) update({ leaving: true });
  else reject?.();
}

export function stay() {
  update({ leaving: false });
}

export function walletsOptions(search: string) {
  return queryOptions({
    queryKey: ["wallet", "directory", search],
    staleTime: 60_000,
    queryFn: async ({ signal }) => {
      const response = await fetch(
        `https://api.web3modal.org/getWallets?${String(new URLSearchParams({ ...access, page: "1", entries: "40", ...(search && { search }) }))}`,
        { signal },
      );
      if (!response.ok) throw new Error(`wallets ${response.status}`);
      const wallets = await Promise.all(
        parse(Directory, await response.json()).data.map(async (item) => {
          const link = item.supports_wc ? scheme(item.mobile_link) : undefined;
          return {
            id: item.id,
            name: item.name.trim(),
            link,
            icon: item.image_id
              ? `https://api.web3modal.org/getWalletImage/${item.image_id}?${String(new URLSearchParams(access))}`
              : undefined,
            store: (ios ? item.app_store : item.play_store) ?? undefined,
            installed:
              !!link &&
              Platform.OS !== "web" &&
              !link.startsWith("https:") &&
              (await Linking.canOpenURL(link).catch(() => false)),
          };
        }),
      );
      const rank = ({ installed, name }: (typeof wallets)[number]) =>
        Number(installed) * 2 + Number(name.toLowerCase().startsWith(search.toLowerCase()));
      return wallets.filter(({ link }) => link).sort((a, b) => rank(b) - rank(a));
    },
  });
}

export type Wallet = { icon?: string; id: string; link?: string; name: string; store?: string };

export type Handoff = {
  cancel?: () => void;
  failed?: "unapproved" | "unreachable";
  href?: string;
  leaving?: boolean;
  lost?: boolean;
  missing?: boolean;
  open?: boolean;
  transaction?: boolean;
  uri?: string;
  wallet?: Wallet;
};

async function lose() {
  if (queryClient.getQueryData(["method"]) !== "siwe" || !queryClient.getQueryData(["credential"])) return;
  if ((await ownerConfig.storage?.getItem("recentConnectorId")) !== connector.id && (await isAvailable())) return;
  if (!getConnection(ownerConfig).isConnected) update({ lost: true });
}

function isolate() {
  const { connections, current } = ownerConfig.state;
  ownerConfig.setState((state) => ({
    ...state,
    connections: new Map([...state.connections].filter(([uid]) => uid === state.current)),
  }));
  if (current !== connector.uid && connections.has(connector.uid)) {
    disconnect(ownerConfig, { connector }).catch(reportError);
  }
}

function handOff() {
  const { href, uri } = read();
  const ready = () => AppState.currentState === "active" && !queryClient.getQueryData<number>(["lock"]);
  if (Platform.OS === "web" || ready()) {
    launch();
    return;
  }
  const proceed = () => {
    if (!ready()) return;
    subscription.remove();
    unlocked();
    const current = read();
    if (current.href === href && current.uri === uri && (href ?? current.wallet)) launch();
  };
  const subscription = AppState.addEventListener("change", proceed);
  const unlocked = new QueryObserver<number>(queryClient, { queryKey: ["lock"] }).subscribe(proceed);
}

function read() {
  return queryClient.getQueryData<Handoff>(["wallet", "handoff"]) ?? {};
}

function update(changes: Handoff) {
  const handoff = { ...read(), ...changes };
  queryClient.setQueryData<Handoff>(["wallet", "handoff"], handoff);
  return handoff;
}

export function scheme(link?: null | string) {
  if (!link) return;
  const base = link.includes("://") ? link : `${link.replace(/[:/]+$/, "")}://`;
  if (!/^(?!(?:about|blob|content|data|file|intent|javascript|vbscript):)[a-z][\w+.-]*:\/\//i.test(base)) return;
  return base.endsWith("/") ? base : `${base}/`;
}

const ios = Platform.OS === "ios" || (Platform.OS === "web" && /iPhone|iPad|iPod/.test(globalThis.navigator.userAgent));
const Directory = object({
  data: array(
    object({
      id: string(),
      name: string(),
      app_store: nullish(string()),
      image_id: nullish(string()),
      mobile_link: nullish(string()),
      play_store: nullish(string()),
      supports_wc: nullish(boolean()),
    }),
  ),
});

const access = { projectId, st: "appkit", sv: "js-1" }; // cspell:ignore appkit noopener

type Session = { peer: { metadata: { name: string; redirect?: { native?: string } } } };

let accepted: string | undefined;
let attempt: Promise<boolean> | undefined;
let pairing = false;
let done: ((connected: boolean) => void) | undefined;

queryClient.setQueryDefaults(["wallet"], { gcTime: Infinity, staleTime: Infinity, queryFn: skipToken });

onlineManager.subscribe((online) => {
  const { failed } = read();
  if (online && attempt && failed && failed !== "unapproved") pair();
});

const connector = ownerConfig.connectors.find(({ id }) => id === "walletConnect")!; // eslint-disable-line @typescript-eslint/no-non-null-assertion -- always there
connector.emitter.on("disconnect", () => {
  lose().catch(reportError);
});
connector.emitter.on("message", (event) => {
  const message = event as WalletMessage;
  switch (message.type) {
    case "answered":
      update({ cancel: undefined, href: undefined, leaving: undefined, transaction: undefined });
      break;
    case "display_uri":
      if (update({ uri: message.data }).wallet) handOff();
      break;
    case "prompt":
      update({ ...message.data, missing: false });
      break;
    case "sent": {
      const link = queryClient.getQueryData<Wallet>(["wallet", "app"])?.link;
      if (!link || !read().cancel) break;
      update({ href: `${link}wc?requestId=${message.data.id}&sessionTopic=${message.data.topic}` });
      handOff();
      break;
    }
  }
});
