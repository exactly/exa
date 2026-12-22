import { ChainType } from "@lifi/sdk";
import { MethodNotFoundRpcError, UserRejectedRequestError } from "viem";
import { http, ProviderNotFoundError } from "wagmi";
import { walletConnect } from "wagmi/connectors/walletConnect";

import alchemyAPIKey from "@exactly/common/alchemyAPIKey";
import chain, { alchemyChains } from "@exactly/common/generated/chain";

import { lifiChainsOptions } from "../lifi";
import queryClient from "../queryClient";
import { leave, metadata, projectId, resume } from "../relay";
import reportError from "../reportError";

export default function connector(parameters: Parameters<ReturnType<typeof walletConnect>>[0]) {
  const { setup: _, ...inner } = walletConnect({
    projectId,
    isNewChainsStale: false,
    metadata,
    logger: "silent",
    showQrModal: false,
    telemetryEnabled: false,
  })({
    ...parameters,
    transports: { ...parameters.transports, [chain.id]: http(`${chain.rpcUrls.alchemy.http[0]}/${alchemyAPIKey}`) },
  });
  let listening = false;
  let prompted = 0;
  return {
    ...inner,
    async getProvider(options?: { chainId?: number }) {
      if (!listening && !wanted && (await parameters.storage?.getItem("recentConnectorId")) !== inner.id) {
        throw new ProviderNotFoundError();
      }
      await import("@walletconnect/ethereum-provider");
      const provider = await inner.getProvider.call(this, options);
      if (listening) return provider;
      listening = true;
      const { client } = provider.signer;
      const connect = provider.connect.bind(provider);
      provider.connect = async (session) => {
        const sources =
          (await Promise.race([
            queryClient.ensureQueryData(lifiChainsOptions).catch(() => undefined),
            new Promise<undefined>((resolve) => {
              setTimeout(resolve, 2000);
            }),
          ])) ?? [];
        await connect({
          ...session,
          optionalChains: [
            ...new Set([
              chain.id,
              ...[...alchemyChains.values()].flatMap(({ id, testnet }) => (testnet && !chain.testnet ? [] : [id])),
              ...sources.flatMap(({ chainType, id, mainnet }) => (mainnet && chainType === ChainType.EVM ? [id] : [])),
            ]),
          ] as [number, ...number[]],
        });
        if (wanted) return;
        await provider.disconnect();
        throw new UserRejectedRequestError(new Error("wallet connection cancelled"));
      };
      provider.disconnect = async () => {
        const topic = provider.session?.topic;
        if (!topic) return;
        await Promise.all([
          new Promise<void>((resolve) => {
            provider.once("disconnect", () => resolve());
          }),
          leave(client, topic),
        ]);
      };
      const request = provider.request.bind(provider);
      const prompts = (method: string, params?: unknown) =>
        signatures.has(method) ||
        (switches.has(method) &&
          !provider.session?.namespaces.eip155?.accounts.some(
            (account) => Number(account.split(":")[1]) === Number((params as [{ chainId: string }])[0].chainId),
          ));
      provider.request = async <T>(args: Parameters<typeof request>[0], expiry?: number) => {
        if (args.method === "wallet_sendCalls" || args.method === "wallet_getCapabilities") {
          throw new MethodNotFoundRpcError(new Error(args.method));
        }
        if (!prompts(args.method, args.params)) return request<T>(args, expiry);
        let cancel: (() => void) | undefined;
        try {
          return await new Promise<T>((resolve, reject) => {
            cancel = () => reject(new UserRejectedRequestError(new Error("wallet request cancelled")));
            provider.once("session_delete", cancel);
            prompted = Date.now();
            parameters.emitter.emit("message", {
              type: "prompt",
              data: { cancel, transaction: args.method === "eth_sendTransaction" },
            });
            request<T>(args, expiry).then(resolve, reject);
          });
        } finally {
          if (cancel) provider.removeListener("session_delete", cancel);
          parameters.emitter.emit("message", { type: "answered" });
        }
      };
      client.on("session_request_sent", ({ id, topic, request: { method, params } }) => {
        if (id < prompted * 1000 || !prompts(method, params)) return;
        parameters.emitter.emit("message", { type: "sent", data: { id, topic } });
      });
      if (provider.session) client.extend({ topic: provider.session.topic }).catch(reportError);
      resume(client);
      return provider;
    },
  };
}

export function want(value: boolean) {
  wanted = value;
}

export type WalletMessage =
  | { data: string; type: "display_uri" }
  | { data: { cancel: () => void; transaction: boolean }; type: "prompt" }
  | { data: { id: number; topic: string }; type: "sent" }
  | { data?: undefined; type: "answered" };

const signatures = new Set(["eth_sendTransaction", "eth_signTransaction", "eth_signTypedData_v4", "personal_sign"]);
const switches = new Set(["wallet_addEthereumChain", "wallet_switchEthereumChain"]);

let wanted = false;
