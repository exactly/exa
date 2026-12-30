import { keepPreviousData } from "@tanstack/react-query";
import {
  encodeAbiParameters,
  encodeFunctionData,
  getAbiItem,
  hexToBigInt,
  keccak256,
  parseAbi,
  parseAbiParameters,
  size,
  slice,
  type Address,
  type Hex,
} from "viem";
import { useBytecode } from "wagmi";

import chain, { exaPluginAddress } from "@exactly/common/generated/chain";
import {
  exaPluginAbi,
  upgradeableModularAccountAbi,
  useReadExaPluginPluginManifest,
} from "@exactly/common/generated/hooks";

import executeBatch from "./executeBatch";
import useAccount from "./useAccount";
import useExaPlugin from "./useExaPlugin";
import useSimulateBlocks from "./wagmi/useSimulateBlocks";

export default function useUpgrade(chainId: number, calls: readonly Call[] | undefined) {
  const { address } = useAccount();
  const { data: bytecode, isLoading: isBytecodeLoading } = useBytecode({
    address,
    chainId,
    query: { enabled: chainId === chain.id && !!address && !!calls },
  });
  const { plugin, failed } = useExaPlugin(chain.id, Infinity);
  const { upgrade, isLoading } = useUpgradeCalls(address, chainId, bytecode && calls ? plugin : undefined);
  const enabled = upgrade.length > 0;
  const { data, isPending, isPlaceholderData } = useSimulateBlocks({
    chainId,
    blocks: [
      {
        calls:
          enabled && address && plugin && calls
            ? [
                withdrawal(address, plugin),
                { account: address, to: address, data: executeBatch([...upgrade, ...calls]) },
              ]
            : [],
      },
    ],
    query: { enabled, gcTime: 0, placeholderData: keepPreviousData, meta: { events: ["proposal"] } },
  });
  if (!calls) return { calls, upgrade: [], isPending: false };
  if (
    isLoading ||
    isBytecodeLoading ||
    (chainId === chain.id && !!bytecode && !plugin && !failed) ||
    (enabled && isPending)
  ) {
    return { calls: undefined, upgrade: [], isPending: true };
  }
  if (!enabled) return { calls, upgrade, isPending: false };
  const [waiting, batch] = data?.[0]?.calls ?? [];
  const upgradable = batch?.status === "success" && !isWaiting(waiting) ? upgrade : [];
  return {
    calls: isPlaceholderData ? undefined : [...upgradable, ...calls],
    upgrade: upgradable,
    isPending: isPlaceholderData,
  };
}

export function useUpgradeCalls(account: Address | undefined, chainId: number, plugin: Address | undefined) {
  const outdated = chainId === chain.id && plugin !== undefined && plugin !== exaPluginAddress;
  const { data: manifest, isLoading } = useReadExaPluginPluginManifest({
    address: exaPluginAddress,
    chainId,
    query: { enabled: outdated, staleTime: Infinity },
  });
  const upgrade: Call[] =
    account && outdated && manifest
      ? [
          {
            to: account,
            data: encodeFunctionData({
              abi: upgradeableModularAccountAbi,
              functionName: "uninstallPlugin",
              args: [
                plugin,
                encodeAbiParameters(
                  parseAbiParameters("(bytes serializedManifest, bool forceUninstall, uint256 callbackGasLimit)"),
                  [{ serializedManifest: "0x", forceUninstall: true, callbackGasLimit: 0n }],
                ),
                "0x",
              ],
            }),
          },
          {
            to: account,
            data: encodeFunctionData({
              abi: upgradeableModularAccountAbi,
              functionName: "installPlugin",
              args: [
                exaPluginAddress,
                keccak256(
                  encodeAbiParameters(getAbiItem({ abi: exaPluginAbi, name: "pluginManifest" }).outputs, [manifest]),
                ),
                "0x",
                [],
              ],
            }),
          },
        ]
      : [];
  return { upgrade, outdated, isLoading };
}

export function withdrawal(account: Address, plugin: Address) {
  return {
    to: plugin,
    data: encodeFunctionData({
      abi: parseAbi(["function proposals(address account) view returns (uint256 amount)"]),
      args: [account],
    }),
  };
}

export function isWaiting(call: undefined | { data: Hex; status: "failure" | "success" }) {
  return call?.status === "success" && size(call.data) >= 32 && hexToBigInt(slice(call.data, 0, 32)) > 0n;
}

type Call = { data?: Hex; to: Address; value?: bigint };
