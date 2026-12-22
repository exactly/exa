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
  core.relayer.publish(topic, message, { ttl: 86_400, prompt: false, tag: 1112 }).catch(reportError);
  await session.delete(topic, reason);
  core.expirer.del(topic);
  await Promise.all([core.crypto.deleteKeyPair(publicKey), core.crypto.deleteSymKey(topic)]);
  events.emit("session_delete", { id, topic });
  core.relayer.unsubscribe(topic).catch(reportError);
}

export function resume({ core: { relayer } }: Client) {
  if (Platform.OS === "web") return;
  let away = false;
  let ready: Promise<unknown> | undefined;
  const publish = relayer.publish.bind(relayer);
  const publishCustom = relayer.publishCustom.bind(relayer);
  relayer.publish = async (...parameters) => {
    await ready;
    await publish(...parameters);
  };
  relayer.publishCustom = async (...parameters) => {
    await ready;
    await publishCustom(...parameters);
  };
  AppState.addEventListener("change", (state) => {
    if (state === "background") away = true;
    if (state !== "active" || !away) return;
    away = false;
    const [topic] = relayer.subscriber.topics;
    ready = (
      topic
        ? withTimeout(() => relayer.request({ method: "irn_subscribe", params: { topic } }), { timeout: 2000 }).catch(
            () => relayer.restartTransport(),
          )
        : relayer.restartTransport()
    ).catch(reportError);
  });
}

type Client = Awaited<ReturnType<typeof EthereumProvider.init>>["signer"]["client"];
