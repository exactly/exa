import AsyncStorage from "@react-native-async-storage/async-storage";

import * as chains from "viem/chains";
import { createConfig, createStorage, custom, http } from "wagmi";

import alchemyAPIKey from "@exactly/common/alchemyAPIKey";
import { dataSuffix } from "@exactly/common/attribution";
import chain, { alchemyChains } from "@exactly/common/generated/chain";
import multicall3 from "@exactly/common/multicall3";

import alchemyConnector from "../alchemyConnector";
import publicClient from "../publicClient";

const others = Object.values(chains).filter(
  (c) =>
    c.id !== chain.id &&
    (alchemyChains.has(c.id) ||
      !c.rpcUrls.default.http.some((url) => /^https?:\/\/(?:localhost|127\.0\.0\.1)[:/]/.test(url))),
);

export default createConfig({
  chains: [chain, ...others],
  connectors: [alchemyConnector],
  transports: {
    ...Object.fromEntries(others.map((c) => [c.id, http()])),
    ...Object.fromEntries(
      [...alchemyChains.values()].map(({ id, rpcUrls }) => [
        id,
        multicall3(http(`${rpcUrls.alchemy.http[0]}/${alchemyAPIKey}`)),
      ]),
    ),
    [chain.id]: custom(publicClient),
  },
  storage: createStorage({ key: `wagmi.exa.${chain.id}`, storage: AsyncStorage }),
  multiInjectedProviderDiscovery: false,
  dataSuffix,
});
