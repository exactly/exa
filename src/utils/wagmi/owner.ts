import AsyncStorage from "@react-native-async-storage/async-storage";

import { sdk } from "@farcaster/miniapp-sdk";
import { farcasterMiniApp as miniAppConnector } from "@farcaster/miniapp-wagmi-connector";
import { getConnection, watchConnection } from "@wagmi/core";
import { http } from "viem";
import * as chains from "viem/chains";
import { createConfig, createStorage, custom, injected } from "wagmi";

import alchemyAPIKey from "@exactly/common/alchemyAPIKey";
import { dataSuffix } from "@exactly/common/attribution";
import chain, { alchemyChains } from "@exactly/common/generated/chain";
import multicall3 from "@exactly/common/multicall3";

import walletConnect from "./walletConnect";
import publicClient from "../publicClient";

const config = createConfig({
  chains: [chain, ...Object.values(chains)],
  connectors: [
    (parameters) => {
      const connector = miniAppConnector()(parameters);
      return {
        ...connector,
        async isAuthorized(): Promise<boolean> {
          return (
            !config.connectors.some(({ id, uid }) => id !== connector.id && uid === config.state.current) &&
            connector.isAuthorized()
          );
        },
      };
    },
    injected(),
    walletConnect,
  ],
  transports: {
    ...Object.fromEntries(Object.values(chains).map((c) => [c.id, http()])),
    ...Object.fromEntries(
      [...alchemyChains.values()].map(({ id, rpcUrls }) => [
        id,
        multicall3(http(`${rpcUrls.alchemy.http[0]}/${alchemyAPIKey}`)),
      ]),
    ),
    [chain.id]: custom(publicClient),
  },
  storage: createStorage({ key: `wagmi.owner.${chain.id}`, storage: AsyncStorage }),
  dataSuffix,
});
export default config;

export async function getConnector() {
  const miniApp = await sdk.isInMiniApp();
  const legacy = config.connectors.find((c) => c.id === "injected");
  const connector = miniApp
    ? config.connectors.find((c) => c.id === "farcaster")
    : (await legacy?.getProvider().catch(() => undefined))
      ? legacy
      : (config.connectors.find((c) => c.type === "injected" && c.id !== "injected") ?? legacy);
  if (!connector) throw new Error("no connector available");
  return connector;
}

export async function isAvailable() {
  const connector = await getConnector();
  if (connector.id === "injected") await connector.isAuthorized();
  const provider = await connector.getProvider({ chainId: chain.id });
  return provider !== undefined;
}

export function walletChainId() {
  const { chainId } = getConnection(config);
  return chainId !== undefined && chainId > 0 && Number.isSafeInteger(chainId) ? chainId : undefined;
}

export function reconnected() {
  if (config.state.status !== "reconnecting") return;
  return (reconnection ??= new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      unwatch();
      reconnection = undefined;
      reject(new Error("wallet reconnection timeout"));
    }, 10_000);
    const unwatch = watchConnection(config, {
      onChange({ status }) {
        if (status === "reconnecting") return;
        clearTimeout(timeout);
        unwatch();
        reconnection = undefined;
        resolve();
      },
    });
  }));
}

let reconnection: Promise<void> | undefined;
