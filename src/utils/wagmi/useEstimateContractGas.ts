import { useQuery, type UseQueryOptions } from "@tanstack/react-query";
import { estimateContractGas, type EstimateContractGasErrorType } from "viem/actions";
import { useChainId, useConfig, useConnection, type Config } from "wagmi";
import { hashFn, structuralSharing } from "wagmi/query";

import type { Abi, Address, ContractFunctionArgs, ContractFunctionName } from "viem";

export default function useEstimateContractGas<
  const abi extends Abi | readonly unknown[],
  functionName extends ContractFunctionName<abi, "nonpayable" | "payable">,
  const args extends ContractFunctionArgs<abi, "nonpayable" | "payable", functionName>,
>({
  config: configParameter,
  chainId: chainIdParameter,
  account: accountParameter,
  query,
  ...parameters
}: {
  abi: abi;
  account?: Address;
  address?: Address;
  args?: args;
  chainId?: number;
  config?: Config;
  functionName: functionName;
  query?: Omit<
    UseQueryOptions<Estimate<abi, functionName, args>, EstimateContractGasErrorType>,
    "queryFn" | "queryKey" | "queryKeyHashFn"
  >;
}) {
  const config = useConfig({ config: configParameter });
  const { address } = useConnection();
  const chainId = useChainId({ config });
  const resolvedChainId = chainIdParameter ?? chainId;
  const account = accountParameter ?? address;
  const { abi: _, ...key } = parameters;
  // eslint-disable-next-line @tanstack/query/exhaustive-deps -- config has circular event emitters
  return useQuery({
    ...query,
    queryKey: ["estimateContractGas", { chainId: resolvedChainId, account, ...key }],
    queryKeyHashFn: hashFn,
    structuralSharing,
    enabled: (query?.enabled ?? true) && !!parameters.address && !!account,
    queryFn: async () => {
      const client = config.getClient({ chainId: resolvedChainId });
      const { address: to, abi, functionName, args } = parameters;
      if (!to || !account) throw new Error("missing address or account");
      const dataSuffix = typeof client.dataSuffix === "string" ? client.dataSuffix : client.dataSuffix?.value;
      const gas = await estimateContractGas(client, {
        abi,
        address: to,
        functionName,
        args,
        account,
        dataSuffix,
      } as never);
      return {
        gas,
        request: {
          abi: abi.filter(
            (item) => typeof item === "object" && item !== null && "name" in item && item.name === functionName,
          ),
          address: to,
          functionName,
          args,
          account,
          chainId: resolvedChainId,
          dataSuffix,
        },
      } as unknown as Estimate<abi, functionName, args>;
    },
  });
}

type Estimate<abi, functionName, args> = {
  gas: bigint;
  request: {
    abi: abi;
    account: Address;
    address: Address;
    args: args;
    chainId: number;
    dataSuffix?: `0x${string}`;
    functionName: functionName;
  };
};
