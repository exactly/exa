import { isHex } from "viem/utils";

import {
  exaAccountFactoryAbi,
  exaAccountFactoryAddress,
  webauthnOwnerPluginAbi,
} from "@exactly/common/generated/chain";

import { readContract } from "../anvil";

declare const account: string | undefined;
declare const owners: string | undefined;

if (!account || !isHex(account)) throw new Error("bad account");

const plugin = readContract({
  address: exaAccountFactoryAddress,
  functionName: "WEBAUTHN_OWNER_PLUGIN",
  abi: exaAccountFactoryAbi,
});

for (
  const deadline = Date.now() + 60_000;
  readContract({ address: plugin, functionName: "ownersPublicKeysOf", args: [account], abi: webauthnOwnerPluginAbi })
    .length < Number(owners);
) {
  if (Date.now() >= deadline) throw new Error("timeout waiting for owners");
}
