import { useQuery } from "@tanstack/react-query";
import { getAbiItem, toFunctionSelector, zeroAddress, type Address } from "viem";

import accountInit from "@exactly/common/accountInit";
import {
  exaPluginAbi,
  useReadUpgradeableModularAccountGetExecutionFunctionConfig,
} from "@exactly/common/generated/hooks";

import useAccount from "./useAccount";

import type { Credential } from "@exactly/common/validation";

export default function useExaPlugin(chainId: number, staleTime?: number) {
  const { address } = useAccount();
  const { data: credential } = useQuery<Credential>({ queryKey: ["credential"] });
  const account = {
    address,
    chainId,
    factory: credential?.factory,
    factoryData: credential && accountInit(credential),
  };
  const {
    data: config,
    errorUpdateCount: configErrors,
    isFetching: isConfigFetching,
    isLoading: isConfigLoading,
    refetch: refetchConfig,
  } = useReadUpgradeableModularAccountGetExecutionFunctionConfig({
    ...account,
    args: [collectDebit],
    query: {
      enabled: !!address && !!credential,
      staleTime,
      refetchInterval: ({ state }) => (state.error ? 20_000 : false),
    },
  });
  const {
    data: legacy,
    errorUpdateCount: legacyErrors,
    isFetching: isLegacyFetching,
    isLoading: isLegacyLoading,
    refetch: refetchLegacy,
  } = useReadUpgradeableModularAccountGetExecutionFunctionConfig({
    ...account,
    args: [enterMarket],
    query: {
      enabled: config?.plugin === zeroAddress,
      staleTime,
      refetchInterval: ({ state }) => (state.error ? 20_000 : false),
    },
  });
  const plugin = exaPlugin(config, legacy);
  return {
    plugin,
    failed:
      plugin === undefined && (config === undefined ? configErrors > 0 : legacy !== undefined || legacyErrors > 0),
    isFetching: isConfigFetching || isLegacyFetching,
    isLoading: isConfigLoading || isLegacyLoading,
    refetch: async () => {
      const { data } = await refetchConfig();
      if (data?.plugin !== zeroAddress) return data?.plugin;
      const { data: fallback } = await refetchLegacy();
      return exaPlugin(data, fallback);
    },
  };
}

export const collectDebit = toFunctionSelector(getAbiItem({ abi: exaPluginAbi, name: "collectDebit" }));
export const enterMarket = toFunctionSelector("enterMarket(address)");

export function exaPlugin(config?: { plugin: Address }, legacy?: { plugin: Address }) {
  const plugin = config?.plugin === zeroAddress ? legacy?.plugin : config?.plugin;
  return plugin === zeroAddress ? undefined : plugin;
}
