import { useQuery } from "@tanstack/react-query";
import { useConnection } from "wagmi";

import ownerConfig from "./wagmi/owner";

import type { AuthMethod } from "./queryClient";
import type { Credential } from "@exactly/common/validation";

export default function useWalletMismatch() {
  const { address } = useConnection({ config: ownerConfig });
  const { data: method } = useQuery<AuthMethod>({ queryKey: ["method"] });
  const { data: credential } = useQuery<Credential>({ queryKey: ["credential"] });
  return {
    address,
    credential,
    mismatch:
      method === "siwe" && !!address && !!credential && address.toLowerCase() !== credential.credentialId.toLowerCase(),
  };
}
