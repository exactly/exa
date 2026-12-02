import { exaAccountFactoryAbi, webauthnOwnerPluginAbi } from "./generated/chain";

import type { Address, Hash, PublicClient } from "viem";

type Client = Pick<PublicClient, "readContract">;

export async function indexOf(client: Client, factory: Address, account: Address, { x, y }: { x: Hash; y: Hash }) {
  return client.readContract({
    address: await plugin(client, factory),
    abi: webauthnOwnerPluginAbi,
    functionName: "ownerIndexOf",
    args: [account, { x: BigInt(x), y: BigInt(y) }],
  });
}

export async function keysOf(client: Client, factory: Address, account: Address) {
  return client.readContract({
    address: await plugin(client, factory),
    abi: webauthnOwnerPluginAbi,
    functionName: "ownersPublicKeysOf",
    args: [account],
  });
}

function plugin(client: Client, factory: Address) {
  return client.readContract({ address: factory, abi: exaAccountFactoryAbi, functionName: "WEBAUTHN_OWNER_PLUGIN" });
}
