import { bigint, object, parse, type InferOutput } from "valibot";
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
import chain, {
  auditorAbi,
  auditorAddress,
  marketAbi,
  marketUSDCAddress,
  upgradeableModularAccountAbi,
} from "@exactly/common/generated/chain";
import { LONGEST_ORIGIN, placeholderSignature, SPONSOR_SIGNATURE } from "@exactly/common/userOp";
import { Address, Hex as HexSchema } from "@exactly/common/validation";

import { alchemyClient } from "./publicClient";

export const buildClient = alchemyClient(chain, { timeout: 5000, retryCount: 0 });

export default async function buildUserOp(
  credentialId: string,
  account: ViemAddress,
  { amount, nonceKey, receiver }: { amount: string; nonceKey: Hex; receiver: ViemAddress },
) {
  const request = buildClient.request as unknown as EIP1193RequestFn<Schema>;
  const key = BigInt(nonceKey);
  const assets = (parseUnits(amount, 8) + 99n) / 100n;
  const callData = encodeFunctionData({
    abi: upgradeableModularAccountAbi,
    functionName: "executeBatch",
    args: [
      [
        {
          target: marketUSDCAddress,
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
    signature: placeholderSignature(
      LONGEST_ORIGIN,
      `,"crossOrigin":false,"other_keys_can_be_added_here":"do not compare clientDataJSON against a template. See https://goo.gl/yabPex"`,
    ),
  };
  const context = { policyId: alchemyGasPolicyId };
  const chainId = numberToHex(chain.id);
  const [code, sequence, withdrawable, liquid, stub, baseFee, priority] = await Promise.all([
    buildClient.getCode({ address: account }),
    buildClient.readContract({
      address: entryPoint06Address,
      abi: entryPoint06Abi,
      functionName: "getNonce",
      args: [account, key],
    }),
    buildClient.readContract({
      address: marketUSDCAddress,
      abi: marketAbi,
      functionName: "maxWithdraw",
      args: [account],
    }),
    buildClient
      .readContract({
        address: auditorAddress,
        abi: auditorAbi,
        functionName: "checkShortfall",
        args: [marketUSDCAddress, account, assets],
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
    buildClient.getBlock({ blockTag: "latest" }).then(({ baseFeePerGas }) => parse(bigint(), baseFeePerGas)),
    request({ method: "rundler_maxPriorityFeePerGas" }).then((result) => parse(HexSchema, result)), // cspell:ignore rundler
  ]);
  if (!code || code === "0x") throw new Error("pay userOp undeployed");
  if (sequence !== key << 64n) throw new Error("pay userOp nonce used");
  if (withdrawable < assets || !liquid) throw new Error("pay userOp insufficient");
  const priced = {
    ...operation,
    paymasterAndData: stub.paymasterAndData,
    maxFeePerGas: numberToHex(((baseFee * 3n) / 2n + BigInt(priority)) * 2n),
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
    Method: "rundler_maxPriorityFeePerGas"; // cspell:ignore rundler
    Parameters?: undefined;
    ReturnType: Hex;
  },
  {
    Method: "eth_estimateUserOperationGas";
    Parameters: [Operation, ViemAddress];
    ReturnType: InferOutput<typeof Gas>;
  },
];
