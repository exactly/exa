import chain, { exaPluginAddress, proposalManagerAddress } from "@exactly/common/generated/chain";

import queryClient from "./queryClient";
import useExaPlugin from "./useExaPlugin";
import useInstalledProposalManager, { installedProposalManagerOptions } from "./useInstalledProposalManager";

export default function useProposalManager() {
  return useProposalManagerQuery().proposalManager;
}

export function useProposalManagerQuery() {
  const {
    plugin,
    failed: pluginFailed,
    isFetching: isPluginFetching,
    isLoading: isPluginLoading,
    refetch: refetchPlugin,
  } = useExaPlugin(chain.id, Infinity);
  const isLatestPlugin = plugin === exaPluginAddress;
  const { proposalManager, error, failed, isFetching, isLoading } = useInstalledProposalManager(
    plugin,
    !isLatestPlugin,
  );
  return {
    proposalManager: isLatestPlugin ? proposalManagerAddress : proposalManager,
    error: isLatestPlugin ? null : error,
    failed: plugin === undefined ? pluginFailed : !isLatestPlugin && failed,
    isFetching: isPluginFetching || isFetching,
    isLoading: isPluginLoading || isLoading,
    refetch: async () => {
      const found = plugin ?? (await refetchPlugin());
      if (found === undefined) return;
      if (found === exaPluginAddress) return proposalManagerAddress;
      return queryClient.fetchQuery(installedProposalManagerOptions(found)).catch(() => undefined);
    },
  };
}
