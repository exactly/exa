import { AppState, Platform } from "react-native";

import { withTimeout } from "viem";

import domain from "@exactly/common/domain";

import reportError from "./reportError";

import type { EthereumProvider } from "@walletconnect/ethereum-provider";

export const projectId = "d94854d116f9c1da5f21baf7421b7732";

const origin = Platform.OS === "web" && typeof window !== "undefined" ? window.location.origin : `https://${domain}`;

export const metadata = {
  name: "Exa",
  description: "Spend your digital assets worldwide",
  url: origin,
  icons: [`${origin}/assets/src/assets/icon.ee8db558f86485a670692d730dc29e85.png`],
  ...(Platform.OS !== "web" && { redirect: { native: "exactly://wallet" } }),
};

export async function leave({ core, events, session }: Client, topic: string) {
  const { publicKey } = session.get(topic).self;
  const reason = { code: 6000, message: "User disconnected." };
  const id = Date.now() * 1000;
  const message = await core.crypto.encode(topic, { id, jsonrpc: "2.0", method: "wc_sessionDelete", params: reason });
  core.relayer
    .publish(topic, message, { ttl: 86_400, prompt: false, tag: 1112 })
    .catch(reportError)
    .then(() => core.relayer.unsubscribe(topic))
    .catch(reportError);
  await session.delete(topic, reason);
  core.expirer.del(topic);
  await Promise.all([core.crypto.deleteKeyPair(publicKey), core.crypto.deleteSymKey(topic)]);
  events.emit("session_delete", { id, topic });
}

export function resume({ core: { customStoragePrefix, relayer } }: Client) {
  const tabs = Platform.OS === "web" ? new BroadcastChannel(`relay.${customStoragePrefix}`) : undefined;
  let away = Platform.OS === "web" && AppState.currentState !== "active";
  let taken = false;
  let restarting = false;
  let ready: Promise<unknown> | undefined;
  const sending = new Set<Promise<void>>();
  const restart = async () => {
    if (!relayer.connecting) await relayer.restartTransport();
  };
  const rest = () => {
    if (!taken || AppState.currentState === "active" || relayer.connecting) return;
    ready = relayer.transportClose().catch(reportError);
  };
  const publish = relayer.publish.bind(relayer);
  const publishCustom = relayer.publishCustom.bind(relayer);
  const send = async (sent: Promise<void>) => {
    sending.add(sent);
    await sent.finally(() => sending.delete(sent));
  };
  relayer.publish = async (...parameters) => {
    await ready;
    await send(publish(...parameters));
  };
  relayer.publishCustom = async (...parameters) => {
    await ready;
    await send(publishCustom(...parameters));
  };
  if (tabs) {
    const clear = () => {
      relayer.subscriber.stop().catch(reportError);
    };
    const take = () => {
      taken = false;
      relayer.transportExplicitlyClosed = false;
      tabs.postMessage("taken");
    };
    tabs.addEventListener("message", ({ data }: MessageEvent<"left" | "taken" | Messages>) => {
      if (data === "taken") {
        taken = true;
        rest();
      } else if (data !== "left") relayer.handleBatchMessageEvents(data).catch(reportError);
      else if (relayer.connected && !restarting) {
        restarting = true;
        ready = Promise.resolve(ready)
          .then(() => withTimeout(() => Promise.allSettled(sending), { timeout: 5000 }).catch(() => undefined))
          .then(() => {
            restarting = false;
            return relayer.connected ? restart() : undefined;
          })
          .catch(reportError);
      }
    });
    window.addEventListener("pagehide", () => {
      if (relayer.connected) tabs.postMessage("left");
    });
    relayer.on("relayer_connect", clear);
    relayer.on("relayer_connect", take);
    relayer.on("relayer_disconnect", () => {
      if (!relayer.connected) clear();
    });
    relayer.on("relayer_message", (event: Messages[number]) => {
      tabs.postMessage([event] satisfies Messages);
    });
    if (relayer.connected) take();
  }
  AppState.addEventListener("change", (state) => {
    if (state === "background") {
      away = true;
      if (taken && relayer.connected) tabs?.postMessage("left");
      rest();
    }
    if (state !== "active" || !away) return;
    away = false;
    const [topic] = relayer.subscriber.topics;
    if (relayer.connecting || (Platform.OS === "web" && !taken && (topic || !relayer.subscriber.hasAnyTopics))) return;
    ready = (
      topic && !taken
        ? withTimeout(() => relayer.request({ method: "irn_subscribe", params: { topic } }), { timeout: 2000 }).catch(
            restart,
          )
        : Promise.resolve(ready).then(restart)
    ).catch(reportError);
  });
}

type Client = Awaited<ReturnType<typeof EthereumProvider.init>>["signer"]["client"];
type Messages = Parameters<Client["core"]["relayer"]["handleBatchMessageEvents"]>[0];
