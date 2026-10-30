import { env } from "node:process";
import { createConfig, factory } from "ponder";
import { getAbiItem, parseAbi } from "viem";
import { anvil, optimism } from "viem/chains";

import chain, {
  auditorAbi,
  auditorAddress,
  exaAccountFactoryAbi,
  exaPluginAbi,
  factories,
  factoryChains,
  marketAbi,
  proposalManagerAbi,
  upgradeableModularAccountAbi,
} from "@exactly/common/generated/chain";

const addresses = [...factories.versions, ...factories.legacy];
const startBlock = factoryChains.get(chain.id)?.startBlock;

export default createConfig({
  database: { kind: "postgres", connectionString: env.POSTGRES_URL, poolConfig: { max: 8 } },
  chains: {
    [chain.name]: {
      id: chain.id,
      rpc: env.RPC_URL,
      ...(chain.id === anvil.id && { cacheRpcRequests: false, reorgWindow: 0 }),
    },
  },
  contracts: {
    ExaAccount: {
      chain: chain.name,
      abi: upgradeableModularAccountAbi,
      address: factory({
        address: addresses,
        event: getAbiItem({ abi: exaAccountFactoryAbi, name: "ExaAccountInitialized" }),
        parameter: "account",
      }),
      startBlock,
    },
    ExaAccountFactory: { chain: chain.name, abi: exaAccountFactoryAbi, address: addresses, startBlock },
    ExaPlugin: { chain: chain.name, abi: exaPluginAbi, startBlock },
    Market: {
      chain: chain.name,
      abi: marketAbi,
      address: factory({
        address: auditorAddress,
        event: getAbiItem({ abi: auditorAbi, name: "MarketListed" }),
        parameter: "market",
        startBlock: { [optimism.id]: 78_310_663 }[chain.id],
      }),
      startBlock,
    },
    ProposalManager: { chain: chain.name, abi: proposalManagerAbi, startBlock },
    LegacyPlugin: {
      chain: chain.name,
      abi: parseAbi([
        "event Proposed(address indexed account, address indexed market, address indexed receiver, uint256 amount, uint256 unlock)",
      ]),
      startBlock,
    },
  },
});
