import { startInactiveSpan, type Span } from "@sentry/react-native";
import { useQuery, type UseQueryOptions } from "@tanstack/react-query";
import {
  simulateBlocks,
  type SimulateBlocksErrorType,
  type SimulateBlocksParameters,
  type SimulateBlocksReturnType,
} from "viem/actions";
import { useChainId, useConfig, type Config } from "wagmi";
import { hashFn, structuralSharing } from "wagmi/query";

export default function useSimulateBlocks<const calls extends readonly unknown[]>({
  config: configParameter,
  chainId: chainIdParameter,
  query,
  trace,
  ...parameters
}: SimulateBlocksParameters<calls> & {
  chainId?: number;
  config?: Config;
  query?: QueryOptions<calls>;
  trace?: () => Span | undefined;
}) {
  const config = useConfig({ config: configParameter });
  const chainId = useChainId({ config });
  const resolvedChainId = chainIdParameter ?? chainId;
  // eslint-disable-next-line @tanstack/query/exhaustive-deps -- config has circular event emitters
  return useQuery({
    ...query,
    queryKey: ["simulateBlocks", { chainId: resolvedChainId, ...parameters }],
    queryKeyHashFn: hashFn,
    structuralSharing,
    enabled: query?.enabled ?? true,
    queryFn: () => {
      const within = trace?.();
      const span = within && startInactiveSpan({ name: "wallet.simulate", op: "wallet.simulate", parentSpan: within });
      return simulateBlocks(config.getClient({ chainId: resolvedChainId }), parameters).then(
        (result) => {
          span?.setStatus({ code: 1 }).end();
          return result;
        },
        (error: unknown) => {
          span?.setStatus({ code: 2, message: "internal_error" }).end();
          throw error;
        },
      );
    },
  });
}

type QueryOptions<calls extends readonly unknown[]> = Omit<
  UseQueryOptions<SimulateBlocksReturnType<calls>, SimulateBlocksErrorType, SimulateBlocksReturnType<calls>>,
  "queryFn" | "queryKey" | "queryKeyHashFn"
>;
