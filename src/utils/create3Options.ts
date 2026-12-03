import { queryOptions } from "@tanstack/react-query";
import { getBytecode } from "@wagmi/core/actions";
import { hexToNumber, keccak256, size, slice, type Address, type Hex } from "viem";

import chain from "@exactly/common/generated/chain";

import exaConfig from "./wagmi/exa";

export default function create3Options(chainId: number) {
  return queryOptions({
    queryKey: ["create3", chainId],
    queryFn: async () => {
      if (!exaConfig.chains.some(({ id }) => id === chainId)) return false;
      const code = await getBytecode(exaConfig, { address: factory, chainId });
      if (!code || size(code) < 2) return false;
      const end = size(code) - 2 - hexToNumber(slice(code, -2));
      return end > 0 && hashes.includes(keccak256(slice(code, 0, end)));
    },
    staleTime: (query) => (query.state.data ? Infinity : 0),
    gcTime: Infinity,
    retry: 2,
    meta: { warnError: () => true },
  });
}

const [factory, hashes]: [Address, Hex[]] = chain.testnet
  ? [
      "0xba5Ed099633D3B313e4D5F7bdc1305d3c28ba5Ed",
      ["0xf620de3b2a2258813d911655fc2c842e436770875c584e7d3deafd7c8de1b1c2"],
    ]
  : [
      "0x93FEC2C00BfE902F733B57c5a6CeeD7CD1384AE1",
      [
        "0xbfe9a955c841340d9e3e860811f708654f99c0d3522c0d14ee6e27543bf402e8",
        "0x5b329dc605cf85bc7506be37515d0fc8288a543a1d5bf54e40f92aa6f1470563",
      ],
    ];
