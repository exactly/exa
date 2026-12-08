import {
  decodeErrorResult,
  encodeFunctionData,
  encodePacked,
  erc20Abi,
  isAddressEqual,
  isHex,
  maxUint256,
  padHex,
  parseAbi,
  parseEventLogs,
  zeroHash,
  type Address,
  type Hash,
  type Hex,
} from "viem";
import { entryPoint06Abi, entryPoint06Address, getUserOperationHash } from "viem/account-abstraction";
import { generatePrivateKey, privateKeyToAccount, type LocalAccount } from "viem/accounts";

import deriveAddress from "@exactly/common/deriveAddress";
import chain, {
  auditorAbi,
  exaAccountFactoryAbi,
  exaAccountFactoryAddress,
  exaPluginAbi,
  marketAbi,
  marketUSDCAddress,
  proposalManagerAbi,
  upgradeableModularAccountAbi,
  usdcAddress,
} from "@exactly/common/generated/chain";

import anvilClient from "./anvilClient";
import publicClient from "../utils/publicClient";
import { encodeNonceKey } from "../utils/ramps/manteca";

export async function fund(
  owner: LocalAccount,
  assets: bigint,
  asset: Address = usdcAddress,
  market: Address = marketUSDCAddress,
  receiver?: Address,
) {
  const account = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.address), y: zeroHash });
  await Promise.all([
    anvilClient.setBalance({ address: owner.address, value: 10n ** 18n }),
    anvilClient.setBalance({ address: account, value: 10n ** 18n }),
  ]);
  await mined({
    hash: await anvilClient.writeContract({
      address: exaAccountFactoryAddress,
      abi: exaAccountFactoryAbi,
      functionName: "createAccount",
      args: [0n, [{ x: BigInt(owner.address), y: 0n }]],
      account: null,
    }),
  });
  await mined({
    hash: await anvilClient.writeContract({
      address: asset,
      abi: parseAbi(["function mint(address to, uint256 amount)"]),
      functionName: "mint",
      args: [owner.address, assets],
      account: null,
    }),
  });
  await mined({
    hash: await anvilClient.writeContract({
      address: asset,
      abi: erc20Abi,
      functionName: "approve",
      args: [market, maxUint256],
      account: owner,
    }),
  });
  await mined({
    hash: await anvilClient.writeContract({
      address: market,
      abi: marketAbi,
      functionName: "deposit",
      args: [assets, receiver ?? account],
      account: owner,
      gas,
    }),
  });
  return account;
}

export async function operate(
  ...operations: {
    calls: readonly Call[];
    code?: string;
    entryPoint?: Address;
    owner: LocalAccount;
    reverts?: boolean;
  }[]
) {
  const entryPoint = operations[0]?.entryPoint ?? entryPoint06Address;
  if (operations.some((operation) => !isAddressEqual(operation.entryPoint ?? entryPoint06Address, entryPoint))) {
    throw new Error("operations target different entry points");
  }
  const sequences = new Map<string, bigint>();
  const signed = [];
  for (const { owner, code, calls } of operations) {
    const sender = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.address), y: zeroHash });
    const key = code ? BigInt(encodeNonceKey(code)) : 0n;
    const nonce =
      sequences.get(`${sender}:${key}`) ??
      (await publicClient.readContract({
        address: entryPoint,
        abi: entryPoint06Abi,
        functionName: "getNonce",
        args: [sender, key],
      }));
    sequences.set(`${sender}:${key}`, nonce + 1n);
    const userOperation = {
      sender,
      nonce,
      initCode: "0x",
      callData: encodeFunctionData({ abi: upgradeableModularAccountAbi, functionName: "executeBatch", args: [calls] }),
      callGasLimit: 1_000_000n,
      verificationGasLimit: 1_000_000n,
      preVerificationGas: 100_000n,
      maxFeePerGas: 1_000_000_000n,
      maxPriorityFeePerGas: 1_000_000n,
      paymasterAndData: "0x",
      signature: "0x",
    } as const;
    signed.push({
      ...userOperation,
      signature: encodePacked(
        ["uint8", "bytes"],
        [
          0,
          await owner.signMessage({
            message: {
              raw: getUserOperationHash({
                chainId: chain.id,
                entryPointAddress: entryPoint,
                entryPointVersion: "0.6",
                userOperation,
              }),
            },
          }),
        ],
      ),
    });
  }
  const receipt = await anvilClient.waitForTransactionReceipt({
    hash: await anvilClient.writeContract({
      address: entryPoint,
      abi: entryPoint06Abi,
      functionName: "handleOps",
      args: [signed, padHex("0xb0b", { size: 20 })],
      gas,
      account: null,
    }),
  });
  if (receipt.status !== "success") throw new Error(`handle ops reverted: ${await explain(receipt.transactionHash)}`);
  const logs = receipt.logs.filter(({ address }) => isAddressEqual(address, entryPoint));
  const events = parseEventLogs({ abi: entryPoint06Abi, eventName: "UserOperationEvent", logs });
  const reasons = parseEventLogs({ abi: entryPoint06Abi, eventName: "UserOperationRevertReason", logs });
  for (const [index, { args }] of events.entries()) {
    if (operations[index]?.reverts) {
      if (args.success) throw new Error("user operation was expected to revert");
      continue;
    }
    if (args.success) continue;
    const revertReason = reasons.find((log) => log.args.userOpHash === args.userOpHash)?.args.revertReason;
    throw new Error(
      `user operation reverted: ${revertReason && revertReason !== "0x" ? reason(revertReason) : await explain(receipt.transactionHash)}`,
    );
  }
  return {
    receipt,
    operations: events,
    withdraws: parseEventLogs({ abi: marketAbi, eventName: "Withdraw", logs: receipt.logs }),
  };
}

export async function explain(hash: Hash) {
  const failure = deepest(
    await anvilClient.request<{
      Method: "debug_traceTransaction";
      Parameters: [Hash, { tracer: "callTracer" }];
      ReturnType: Frame;
    }>({ method: "debug_traceTransaction", params: [hash, { tracer: "callTracer" }] }),
  );
  return failure?.output && failure.output !== "0x" ? reason(failure.output) : (failure?.error ?? "unknown");
}

export async function noop({ code, owner = privateKeyToAccount(generatePrivateKey()) }: Noop = {}) {
  await fund(owner, 1_000_000n);
  const {
    operations: [operation],
  } = await operate({ owner, code, calls: [] });
  if (!operation) throw new Error("missing operation");
  return operation.args.userOpHash;
}

export async function mined({ hash }: { hash: Hash }) {
  const receipt = await anvilClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`transaction reverted: ${await explain(hash)}`);
  return receipt;
}

export const gas = 6_666_666n;

type Noop = { code?: string; owner?: LocalAccount };

type Call = { data: Hex; target: Address; value: bigint };

type Frame = { calls?: Frame[]; error?: string; output?: Hex };

function reason(data: Hex): string {
  try {
    const { errorName, args } = decodeErrorResult({
      abi: [...upgradeableModularAccountAbi, ...exaPluginAbi, ...proposalManagerAbi, ...marketAbi, ...auditorAbi],
      data,
    });
    return `${errorName}(${(Array.isArray(args) ? args : []).map((value: unknown) => (typeof value === "string" && isHex(value) ? reason(value) : String(value))).join(", ")})`;
  } catch {
    return data;
  }
}

function deepest(frame: Frame): Frame | undefined {
  for (const call of (frame.calls ?? []).toReversed()) {
    const failure = deepest(call);
    if (failure) return failure;
  }
  return frame.error ? frame : undefined;
}
