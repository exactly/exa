import { mainnet, type Chain } from "viem/chains";

import { chains } from "@exactly/common/generated/chain";

import { alchemyClient } from "./publicClient";

export default alchemyClient(chains[mainnet.id] as Chain);
