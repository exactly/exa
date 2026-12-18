// cspell:ignore rundler
import { object, parse, type InferOutput } from "valibot";
import {
  BaseError,
  concatHex,
  ContractFunctionRevertedError,
  encodeFunctionData,
  isAddress,
  numberToHex,
  parseUnits,
  RpcRequestError,
  type EIP1193RequestFn,
  type Hex,
  type Address as ViemAddress,
} from "viem";
import { entryPoint06Abi, entryPoint06Address } from "viem/account-abstraction";

import alchemyGasPolicyId from "@exactly/common/alchemyGasPolicyId";
import { dataSuffix } from "@exactly/common/attribution";
import { auditorAbi, marketAbi, upgradeableModularAccountAbi } from "@exactly/common/generated/chain";
import { LONGEST_SIGNATURE, SPONSOR_SIGNATURE } from "@exactly/common/userOp";
import { Address, Hex as HexSchema } from "@exactly/common/validation";

import { networkClient } from "./publicClient";
import { payAuditor, payMarket } from "./ramps/manteca";

export default async function buildUserOp(
  credentialId: string,
  account: ViemAddress,
  { amount, nonceKey, receiver }: { amount: string; nonceKey: Hex; receiver: ViemAddress },
  network: number,
  withdrawable?: Promise<bigint>,
) {
  const client = networkClient(network);
  const request = client.request as unknown as EIP1193RequestFn<Schema>;
  const key = BigInt(nonceKey);
  const assets = (parseUnits(amount, 8) + 99n) / 100n;
  const callData = encodeFunctionData({
    abi: upgradeableModularAccountAbi,
    functionName: "executeBatch",
    args: [
      [
        {
          target: payMarket(network),
          value: 0n,
          data: encodeFunctionData({
            abi: marketAbi,
            functionName: "withdraw",
            args: [assets, receiver, account],
          }),
        },
      ],
    ],
  });
  const operation = {
    sender: account,
    nonce: numberToHex(key << 64n),
    initCode: "0x" as Hex,
    callData: dataSuffix ? concatHex([callData, dataSuffix]) : callData,
    signature: LONGEST_SIGNATURE,
  };
  const context = { policyId: alchemyGasPolicyId };
  const chainId = numberToHex(network);
  const [code, sequence, balance, liquid, stub, block, priority] = await Promise.all([
    client.getCode({ address: account }),
    client.readContract({
      address: entryPoint06Address,
      abi: entryPoint06Abi,
      functionName: "getNonce",
      args: [account, key],
    }),
    withdrawable ??
      client.readContract({
        address: payMarket(network),
        abi: marketAbi,
        functionName: "maxWithdraw",
        args: [account],
      }),
    client
      .readContract({
        address: payAuditor(network),
        abi: auditorAbi,
        functionName: "checkShortfall",
        args: [payMarket(network), account, assets],
      })
      .then(
        () => true,
        (error: unknown) => {
          if (
            error instanceof BaseError &&
            error.walk(
              (cause) =>
                cause instanceof ContractFunctionRevertedError &&
                cause.data?.errorName === "InsufficientAccountLiquidity",
            )
          ) {
            return false;
          }
          throw error;
        },
      ),
    request({
      method: "pm_getPaymasterStubData",
      params: [{ ...operation, ...ZERO_GAS }, entryPoint06Address, chainId, context],
    }).then((result) => parse(Sponsorship, result)),
    client.getBlock({ blockTag: "latest" }),
    request({ method: "rundler_maxPriorityFeePerGas" }).then((result) => parse(HexSchema, result)),
  ]);
  if (!code || code === "0x") throw new Error("pay userOp undeployed");
  if (sequence !== key << 64n) throw new Error("pay userOp nonce used");
  if (balance < assets || !liquid) throw new Error("pay userOp insufficient");
  if (block.baseFeePerGas === null) throw new Error("pay userOp no base fee");
  const priced = {
    ...operation,
    paymasterAndData: stub.paymasterAndData,
    maxFeePerGas: numberToHex(((block.baseFeePerGas * 3n) / 2n + BigInt(priority)) * 2n),
    maxPriorityFeePerGas: priority,
  };
  const gas = parse(
    Gas,
    await request({ method: "eth_estimateUserOperationGas", params: [priced, entryPoint06Address] }).catch(
      (error: unknown) => {
        if (
          error instanceof BaseError &&
          error.walk((cause) => cause instanceof RpcRequestError && cause.code === -32_521)
        ) {
          throw new Error("pay userOp reverted", { cause: error });
        }
        throw error;
      },
    ),
  );
  const estimated = {
    ...priced,
    callGasLimit: numberToHex((BigInt(gas.callGasLimit) * 6n + 4n) / 5n),
    verificationGasLimit: isAddress(credentialId)
      ? gas.verificationGasLimit
      : numberToHex(BigInt(gas.verificationGasLimit) + 10_000n),
    preVerificationGas: gas.preVerificationGas,
  };
  const { paymasterAndData } = parse(
    Sponsorship,
    await request({
      method: "pm_getPaymasterData",
      params: [{ ...estimated, signature: SPONSOR_SIGNATURE }, entryPoint06Address, chainId, context],
    }),
  );
  return parse(UserOp, { ...estimated, paymasterAndData, signature: "0x" });
}

export const UserOp = object({
  sender: Address,
  nonce: HexSchema,
  initCode: HexSchema,
  callData: HexSchema,
  callGasLimit: HexSchema,
  verificationGasLimit: HexSchema,
  preVerificationGas: HexSchema,
  maxFeePerGas: HexSchema,
  maxPriorityFeePerGas: HexSchema,
  paymasterAndData: HexSchema,
  signature: HexSchema,
});

const ZERO_GAS = {
  callGasLimit: "0x0",
  verificationGasLimit: "0x0",
  preVerificationGas: "0x0",
  maxFeePerGas: "0x0",
  maxPriorityFeePerGas: "0x0",
} as const;

const Sponsorship = object({ paymasterAndData: HexSchema });
const Gas = object({ callGasLimit: HexSchema, verificationGasLimit: HexSchema, preVerificationGas: HexSchema });

type Operation = Record<string, Hex>;
type Schema = [
  {
    Method: "pm_getPaymasterData" | "pm_getPaymasterStubData";
    Parameters: [Operation, ViemAddress, Hex, { policyId: string }];
    ReturnType: InferOutput<typeof Sponsorship>;
  },
  {
    Method: "rundler_maxPriorityFeePerGas";
    Parameters?: undefined;
    ReturnType: Hex;
  },
  {
    Method: "eth_estimateUserOperationGas";
    Parameters: [Operation, ViemAddress];
    ReturnType: InferOutput<typeof Gas>;
  },
];
