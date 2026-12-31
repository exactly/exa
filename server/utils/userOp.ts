import { captureException } from "@sentry/node";
import { bigint, object, parse, type InferOutput } from "valibot";
import {
  BaseError,
  concatHex,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  encodeFunctionData,
  isAddress,
  maxUint192,
  numberToHex,
  parseUnits,
  RpcRequestError,
  TimeoutError,
  type Chain,
  type EIP1193RequestFn,
  type Hex,
  type Address as ViemAddress,
} from "viem";
import { entryPoint06Abi, entryPoint06Address } from "viem/account-abstraction";

import alchemyGasPolicyId from "@exactly/common/alchemyGasPolicyId";
import { dataSuffix } from "@exactly/common/attribution";
import {
  alchemyChains,
  auditorAbi,
  chains,
  marketAbi,
  upgradeableModularAccountAbi,
} from "@exactly/common/generated/chain";
import { LONGEST_ORIGIN, placeholderSignature, SPONSOR_SIGNATURE } from "@exactly/common/userOp";
import { Address, Hex as HexSchema } from "@exactly/common/validation";

import { alchemyClient } from "./publicClient";

export default function prepareUserOp(
  credentialId: string,
  account: ViemAddress,
  chainId: number,
  settlement: Promise<ViemAddress>,
) {
  const known = networks.get(chainId);
  if (!known) throw new Error(`unknown network ${chainId}`);
  const network = known;
  const { client, market } = network;
  const request = network.bundler.request as unknown as EIP1193RequestFn<Schema>;
  const context = { policyId: alchemyGasPolicyId };
  async function estimate(receiver: ViemAddress) {
    const operation = {
      sender: account,
      nonce: numberToHex(maxUint192 << 64n),
      initCode: "0x" as Hex,
      callData: encode(withdraw(1n, receiver)),
      signature: placeholderSignature(
        LONGEST_ORIGIN,
        `,"crossOrigin":false,"other_keys_can_be_added_here":"do not compare clientDataJSON against a template. See https://goo.gl/yabPex"`,
      ),
    };
    const paymasterAndData =
      network.stub ??
      parse(
        Sponsorship,
        await request({
          method: "pm_getPaymasterStubData",
          params: [{ ...operation, ...ZERO_GAS }, entryPoint06Address, numberToHex(chainId), context],
        }),
      ).paymasterAndData;
    network.stub = paymasterAndData;
    const gas = parse(
      Gas,
      await request({
        method: "eth_estimateUserOperationGas",
        params: [{ ...operation, paymasterAndData }, entryPoint06Address],
      }).catch((error: unknown) => {
        if (
          !(
            error instanceof BaseError &&
            error.walk(
              (cause) =>
                cause instanceof RpcRequestError && (cause.code === -32_521 || /\bAA2\d\b/.test(cause.details)),
            )
          )
        ) {
          network.stub = undefined;
        }
        throw error;
      }),
    );
    return {
      paymasterAndData,
      callGasLimit: numberToHex((BigInt(gas.callGasLimit) * 6n + 4n) / 5n),
      verificationGasLimit: isAddress(credentialId)
        ? gas.verificationGasLimit
        : numberToHex(BigInt(gas.verificationGasLimit) + 10_000n),
      preVerificationGas: numberToHex((BigInt(gas.preVerificationGas) * 11n + 9n) / 10n),
    };
  }
  const costs = Promise.allSettled([
    Promise.all([
      client.getBlock({ blockTag: "latest" }).then(({ baseFeePerGas }) => parse(bigint(), baseFeePerGas)),
      request({ method: "rundler_maxPriorityFeePerGas" }).then((result) => parse(HexSchema, result)), // cspell:ignore rundler
    ]),
    settlement.then(estimate),
  ]);
  function deposits() {
    return client.readContract({ address: market, abi: marketAbi, functionName: "maxWithdraw", args: [account] });
  }
  const prepared = Promise.allSettled([deposits()]);
  let latest: ReturnType<typeof deposits> | undefined;

  async function balance(again = false) {
    const [withdrawable] = await prepared;
    if (withdrawable.status === "fulfilled" && !again) return withdrawable.value;
    if (withdrawable.status === "rejected" && stalled(withdrawable.reason)) throw withdrawable.reason;
    latest ??= deposits();
    return latest;
  }

  function nonce(key: Hex) {
    return client.readContract({
      address: entryPoint06Address,
      abi: entryPoint06Abi,
      functionName: "getNonce",
      args: [account, BigInt(key)],
    });
  }

  async function build({ amount, nonceKey, receiver }: { amount: string; nonceKey: Hex; receiver: ViemAddress }) {
    const assets = payAssets(amount);
    const calls = withdraw(assets, receiver);
    const payable = client
      .simulateContract({
        account: entryPoint06Address,
        address: account,
        abi: [...upgradeableModularAccountAbi, ...auditorAbi],
        functionName: "executeBatch",
        args: [calls],
        dataSuffix,
      })
      .catch(async (error: unknown) => {
        if (error instanceof BaseError) {
          const revert = error.walk((cause) => cause instanceof ContractFunctionRevertedError);
          if (revert instanceof ContractFunctionRevertedError) {
            throw new Error(
              revert.data?.errorName === "InsufficientAccountLiquidity" ||
                (await deposits().catch(() => assets)) < assets
                ? "pay userOp insufficient"
                : "pay userOp reverted",
              { cause: error },
            );
          }
          if (error.walk((cause) => cause instanceof ContractFunctionZeroDataError)) {
            throw new Error("pay userOp undeployed", { cause: error });
          }
        }
        throw error;
      });
    const [operation] = await Promise.all([
      costs
        .then(async ([fees, estimated]) => {
          if (fees.status === "rejected") throw fees.reason;
          const [baseFee, priority] = fees.value;
          if (estimated.status === "rejected") {
            if (stalled(estimated.reason)) throw estimated.reason;
            await payable;
            captureException(estimated.reason, { level: "warning" });
          }
          const draft = {
            ...(estimated.status === "fulfilled" ? estimated.value : await estimate(receiver)),
            sender: account,
            nonce: numberToHex(BigInt(nonceKey) << 64n),
            initCode: "0x" as Hex,
            callData: encode(calls),
            maxFeePerGas: numberToHex(((baseFee * 3n) / 2n + BigInt(priority)) * 2n),
            maxPriorityFeePerGas: priority,
          };
          const { paymasterAndData } = parse(
            Sponsorship,
            await request({
              method: "pm_getPaymasterData",
              params: [{ ...draft, signature: SPONSOR_SIGNATURE }, entryPoint06Address, numberToHex(chainId), context],
            }),
          );
          return parse(UserOp, { ...draft, paymasterAndData, signature: "0x" });
        })
        .catch(async (error: unknown) => {
          await payable;
          throw error;
        }),
      payable,
    ]);
    return operation;
  }

  return { balance, build, nonce };

  function withdraw(assets: bigint, receiver: ViemAddress) {
    return [
      {
        target: market,
        value: 0n,
        data: encodeFunctionData({ abi: marketAbi, functionName: "withdraw", args: [assets, receiver, account] }),
      },
    ];
  }

  function encode(calls: ReturnType<typeof withdraw>) {
    const callData = encodeFunctionData({
      abi: upgradeableModularAccountAbi,
      functionName: "executeBatch",
      args: [calls],
    });
    return dataSuffix ? concatHex([callData, dataSuffix]) : callData;
  }
}

export function payAssets(amount: string) {
  return (parseUnits(amount, 8) + 99n) / 100n;
}

export const networks = new Map(
  [...chains].map(([id, { marketUSDC: market }]) => [
    id,
    {
      client: alchemyClient(alchemyChains.get(id) as Chain, { timeout: 5000, retryCount: 0 }),
      bundler: alchemyClient(alchemyChains.get(id) as Chain, { timeout: 5000, retryCount: 0 }),
      market,
      stub: undefined as Hex | undefined,
    },
  ]),
);

function stalled(error: unknown) {
  return error instanceof BaseError && !!error.walk((cause) => cause instanceof TimeoutError);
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
