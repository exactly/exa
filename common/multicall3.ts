import { literal, number, object, optional, parse, string, tuple, variant } from "valibot";
import {
  concat,
  decodeAbiParameters,
  decodeFunctionResult,
  encodeFunctionData,
  multicall3Abi,
  RpcRequestError,
  slice,
  type Transport,
  type Hex as ViemHex,
} from "viem";

import { Address, Hex } from "./validation";

export default function multicall3<T extends Transport>(transport: T): T {
  return Object.assign(
    ((parameters) => {
      const inner = transport(parameters);
      const url = [inner.value?.url, inner.value?.alchemyRpcUrl].find((value) => typeof value === "string") ?? "";
      const multicall3Address = parameters.chain?.contracts?.multicall3?.address ?? defaultMulticall3;
      const listed = (address: string) => address.toLowerCase() === multicall3Address.toLowerCase();
      const request = (body: { method: string; params: unknown }, options?: unknown) =>
        inner.request(body as never, options as never);
      return {
        ...inner,
        request(body: { method: string; params?: unknown }, options?: unknown) {
          const { method, params } = body;
          switch (method) {
            case "eth_call": {
              const [call, block = "latest", ...overrides] = params as [Call, unknown?, ...unknown[]];
              const [stateOverride, blockOverrides] = overrides;
              if (!call.to || listed(call.to)) break;
              const { from, to, data = "0x", ...rest } = call;
              if (from === undefined && Object.values(rest).every((value) => value === undefined)) {
                return request(
                  {
                    method,
                    params: [
                      {
                        to: multicall3Address,
                        data: encodeFunctionData({
                          abi: multicall3Abi,
                          functionName: "aggregate3",
                          args: [[{ target: to, allowFailure: true, callData: data }]],
                        }),
                      },
                      block,
                      ...overrides,
                    ],
                  },
                  options,
                ).then((result) => {
                  const [{ success, returnData }] = decodeFunctionResult({
                    abi: multicall3Abi,
                    functionName: "aggregate3",
                    data: parse(Hex, result),
                  }) as readonly [{ returnData: ViemHex; success: boolean }];
                  if (success) return returnData;
                  throw new RpcRequestError({ body, error: reverted(returnData), url });
                });
              }
              return request(
                {
                  method: "eth_simulateV1",
                  params: [
                    {
                      blockStateCalls: [
                        {
                          calls: [call],
                          ...(stateOverride !== undefined && { stateOverrides: stateOverride }),
                          ...(blockOverrides !== undefined && { blockOverrides }),
                        },
                      ],
                    },
                    block,
                  ],
                },
                options,
              ).then((result) => {
                const [
                  {
                    calls: [simulated],
                  },
                ] = parse(Simulation, result);
                if (simulated.status === "0x1") return simulated.returnData;
                throw new RpcRequestError({ body, error: simulated.error, url });
              });
            }
            case "eth_getCode": {
              const [address, block = "latest"] = params as [string, unknown?];
              if (listed(address)) break;
              return request(
                { method: "eth_call", params: [{ data: concat(["0x73", parse(Address, address), reader]) }, block] },
                options,
              ).then((result) => {
                const code = parse(Hex, result);
                if (code === "0x") throw new Error("code reader not executed");
                return code === "0x00" ? "0x" : slice(code, 1);
              });
            }
            case "eth_getLogs": {
              const [filter] = params as [{ address?: Address | Address[] | null }];
              const addresses = typeof filter.address === "string" ? [filter.address] : (filter.address ?? []);
              if (addresses.length === 0 || addresses.some((address) => listed(address))) break;
              return request({ method, params: [{ ...filter, address: [...addresses, multicall3Address] }] }, options);
            }
          }
          return request(body as { method: string; params: unknown }, options);
        },
      };
    }) as T,
    transport,
  );
}

function reverted(data: ViemHex) {
  return { code: 3, message: reason(data), ...(data !== "0x" && { data }) };
}

function reason(data: ViemHex) {
  try {
    switch (slice(data, 0, 4)) {
      case "0x08c379a0": {
        const [message] = decodeAbiParameters([{ type: "string" }], slice(data, 4));
        return `execution reverted: ${message || "<empty>"}`;
      }
      case "0x4e487b71": {
        const [code] = decodeAbiParameters([{ type: "uint256" }], slice(data, 4));
        const kind = panics[Number(code)];
        return kind
          ? `execution reverted: panic: ${kind} (0x${code.toString(16).padStart(2, "0")})`
          : `execution reverted: panic: unknown code (0x${code.toString(16)})`;
      }
      default:
        return "execution reverted";
    }
  } catch {
    return "execution reverted";
  }
}

const panics: Partial<Record<number, string>> = {
  0x00: "generic/unspecified error",
  0x01: "assertion failed",
  0x11: "arithmetic underflow or overflow",
  0x12: "division or modulo by zero",
  0x21: "failed to convert value into enum type",
  0x22: "storage byte array incorrectly encoded",
  0x31: "called `.pop()` on an empty array",
  0x32: "array out-of-bounds access",
  0x41: "memory allocation error",
  0x51: "called an invalid internal function",
};

type Call = { data?: ViemHex; from?: Address; to?: Address | null };
const Simulation = tuple([
  object({
    calls: tuple([
      variant("status", [
        object({ status: literal("0x1"), returnData: Hex }),
        object({ status: literal("0x0"), error: object({ code: number(), message: string(), data: optional(Hex) }) }),
      ]),
    ]),
  }),
]);

const defaultMulticall3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
const reader = "0x803b8060006001843c6001016000f3";
