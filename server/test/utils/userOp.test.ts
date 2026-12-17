import {
  concatHex,
  encodeFunctionData,
  erc20Abi,
  hexToBigInt,
  numberToHex,
  padHex,
  parseAbi,
  RpcRequestError,
  zeroHash,
  type Address,
  type Hex,
} from "viem";
import { entryPoint06Address } from "viem/account-abstraction";
import { generatePrivateKey, privateKeyToAddress } from "viem/accounts";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { dataSuffix } from "@exactly/common/attribution";
import deriveAddress from "@exactly/common/deriveAddress";
import chain, {
  auditorAbi,
  auditorAddress,
  exaAccountFactoryAbi,
  exaAccountFactoryAddress,
  marketAbi,
  marketUSDCAddress,
  usdcAddress,
} from "@exactly/common/generated/chain";
import { LONGEST_ORIGIN, placeholderSignature, SPONSOR_SIGNATURE } from "@exactly/common/userOp";

import buildUserOp, { buildNetwork } from "../../utils/userOp";
import anvilClient from "../anvilClient";

const owner = privateKeyToAddress(generatePrivateKey());
const account = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner), y: zeroHash });
const receiver = padHex("0x5e7", { size: 20 });
const nonceKey = "0x65786100000000008d0f05d6fb174adc8003de9a0ec9c77a";
const lock = { amount: "2.44921774", nonceKey, receiver } as const;
const payable = Promise.resolve();
const turn = () => Promise.resolve(true);
const { client: buildClient } = buildNetwork(chain.id);
const longest = placeholderSignature(
  LONGEST_ORIGIN,
  `,"crossOrigin":false,"other_keys_can_be_added_here":"do not compare clientDataJSON against a template. See https://goo.gl/yabPex"`,
);

describe("build user op", () => {
  let request: ReturnType<typeof mockRequest>;

  beforeAll(async () => {
    await fund(owner, account);
  });

  beforeEach(() => {
    request = mockRequest({
      pm_getPaymasterStubData: { paymasterAndData: "0xaa" },
      rundler_maxPriorityFeePerGas: "0xa", // cspell:ignore rundler
      eth_estimateUserOperationGas: {
        callGasLimit: numberToHex(645_944),
        verificationGasLimit: "0x20",
        preVerificationGas: "0x30",
      },
      pm_getPaymasterData: { paymasterAndData: "0xbb" },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("builds a sponsored user operation with an empty signature and a call gas margin", async () => {
    const getBlock = vi.spyOn(buildClient, "getBlock");
    const operation = await buildUserOp("passkey", account, lock, chain.id, payable, turn);
    if (!operation) throw new Error("no operation");
    const block = (await getBlock.mock.results[0]?.value) as Awaited<ReturnType<typeof buildClient.getBlock>>;
    const baseFee = block.baseFeePerGas;
    if (baseFee === null) throw new Error("no base fee");

    expect(operation).toStrictEqual({
      sender: account,
      nonce: "0x65786100000000008d0f05d6fb174adc8003de9a0ec9c77a0000000000000000",
      initCode: "0x",
      callData: concatHex([
        encodeFunctionData({
          abi: parseAbi(["function executeBatch((address target, uint256 value, bytes data)[] calls)"]),
          functionName: "executeBatch",
          args: [
            [
              {
                target: marketUSDCAddress,
                value: 0n,
                data: encodeFunctionData({
                  abi: parseAbi(["function withdraw(uint256 assets, address receiver, address owner)"]),
                  functionName: "withdraw",
                  args: [2_449_218n, receiver, account],
                }),
              },
            ],
          ],
        }),
        dataSuffix ?? "0x",
      ]),
      callGasLimit: numberToHex(775_133),
      verificationGasLimit: "0x2730",
      preVerificationGas: "0x30",
      maxFeePerGas: numberToHex(((baseFee * 3n) / 2n + 10n) * 2n),
      maxPriorityFeePerGas: "0xa",
      paymasterAndData: "0xbb",
      signature: "0x",
    });
    const calls = sponsorCalls();
    expect(calls.map(({ method }) => method)).toStrictEqual([
      "pm_getPaymasterStubData",
      "rundler_maxPriorityFeePerGas", // cspell:ignore rundler
      "eth_estimateUserOperationGas",
      "pm_getPaymasterData",
    ]);
    expect(calls[0]?.params).toMatchObject([
      { signature: longest, callGasLimit: "0x0", maxFeePerGas: "0x0" },
      entryPoint06Address,
      "0x7a69",
      { policyId: "anvil" },
    ]);
    expect(calls[2]?.params).toMatchObject([
      { signature: longest, paymasterAndData: "0xaa", maxFeePerGas: operation.maxFeePerGas },
      entryPoint06Address,
    ]);
    expect(calls[3]?.params).toMatchObject([
      {
        signature: SPONSOR_SIGNATURE,
        paymasterAndData: "0xaa",
        callGasLimit: numberToHex(775_133),
        verificationGasLimit: "0x2730",
      },
      entryPoint06Address,
      "0x7a69",
      { policyId: "anvil" },
    ]);
  });

  it("keeps the estimated verification gas for an ethereum owner", async () => {
    await expect(
      buildUserOp(privateKeyToAddress(padHex("0xbee")), account, lock, chain.id, payable, turn),
    ).resolves.toMatchObject({
      verificationGasLimit: "0x20",
    });
  });

  it("rejects an account that isn't deployed", async () => {
    const undeployed = deriveAddress(exaAccountFactoryAddress, {
      x: padHex(privateKeyToAddress(generatePrivateKey())),
      y: zeroHash,
    });

    await expect(buildUserOp("passkey", undeployed, lock, chain.id, payable, turn)).rejects.toThrow(
      new Error("pay userOp undeployed"),
    );
    expect(sponsorCalls().map(({ method }) => method)).toStrictEqual([
      "pm_getPaymasterStubData",
      "rundler_maxPriorityFeePerGas", // cspell:ignore rundler
    ]);
  });

  it("stops before estimating when the account isn't funded", async () => {
    const failure = new Error("pay userOp insufficient");

    await expect(buildUserOp("passkey", account, lock, chain.id, Promise.reject(failure), turn)).rejects.toBe(failure);
    expect(sponsorCalls().map(({ method }) => method)).not.toContain("eth_estimateUserOperationGas");
  });

  it("skips the sponsorship when it isn't its turn", async () => {
    await expect(
      buildUserOp("passkey", account, lock, chain.id, payable, () => Promise.resolve(false)),
    ).resolves.toBeUndefined();
    expect(sponsorCalls().map(({ method }) => method)).toStrictEqual([
      "pm_getPaymasterStubData",
      "rundler_maxPriorityFeePerGas", // cspell:ignore rundler
      "eth_estimateUserOperationGas",
    ]);
  });

  it("rejects an unknown network", async () => {
    await expect(buildUserOp("passkey", account, lock, Number.MAX_SAFE_INTEGER, payable, turn)).rejects.toThrow(
      new Error(`unknown network ${Number.MAX_SAFE_INTEGER}`),
    );
  });

  it("builds for an account whose debt still allows the withdraw", async () => {
    const borrower = await indebted(1_000_000n);

    await expect(
      buildUserOp("passkey", borrower, { ...lock, amount: "3" }, chain.id, payable, turn),
    ).resolves.toMatchObject({
      sender: borrower,
      signature: "0x",
    });
  });

  it("rejects a lock that the account's debt keeps from withdrawing", async () => {
    const borrower = await indebted(6_000_000n);

    await expect(buildUserOp("passkey", borrower, { ...lock, amount: "3" }, chain.id, payable, turn)).rejects.toThrow(
      new Error("pay userOp insufficient"),
    );
    expect(sponsorCalls().map(({ method }) => method)).not.toContain("eth_estimateUserOperationGas");
  });

  it("fails a stalled provider call fast instead of retrying it", () => {
    expect(buildClient.transport).toMatchObject({ timeout: 5000, retryCount: 0 });
  });

  it("rethrows a failed block read", async () => {
    const failure = new Error("block unavailable");
    vi.spyOn(buildClient, "getBlock").mockRejectedValueOnce(failure);

    await expect(buildUserOp("passkey", account, lock, chain.id, payable, turn)).rejects.toBe(failure);
    expect(sponsorCalls().map(({ method }) => method)).not.toContain("eth_estimateUserOperationGas");
  });

  it("rethrows a shortfall check that fails for another reason", async () => {
    const failure = new Error("auditor unavailable");
    const readContract = buildClient.readContract.bind(buildClient);
    vi.spyOn(buildClient, "readContract").mockImplementation(((parameters: Parameters<typeof readContract>[0]) =>
      parameters.functionName === "checkShortfall"
        ? Promise.reject(failure)
        : readContract(parameters)) as typeof buildClient.readContract);

    await expect(buildUserOp("passkey", account, lock, chain.id, payable, turn)).rejects.toBe(failure);
    expect(sponsorCalls().map(({ method }) => method)).not.toContain("eth_estimateUserOperationGas");
  });

  it("rejects an operation whose estimate reverts", async () => {
    const reverted = new RpcRequestError({
      body: {},
      error: { code: -32_521, message: "execution reverted" },
      url: "http://localhost",
    });
    request = mockRequest({
      pm_getPaymasterStubData: { paymasterAndData: "0xaa" },
      rundler_maxPriorityFeePerGas: "0xa", // cspell:ignore rundler
      eth_estimateUserOperationGas: reverted,
      pm_getPaymasterData: { paymasterAndData: "0xbb" },
    });

    await expect(buildUserOp("passkey", account, lock, chain.id, payable, turn)).rejects.toThrow(
      new Error("pay userOp reverted", { cause: reverted }),
    );
    expect(sponsorCalls().map(({ method }) => method)).not.toContain("pm_getPaymasterData");
  });

  it("rethrows an estimate failure that isn't a revert", async () => {
    const failure = new RpcRequestError({
      body: {},
      error: { code: -32_602, message: "bad" },
      url: "http://localhost",
    });
    request = mockRequest({
      pm_getPaymasterStubData: { paymasterAndData: "0xaa" },
      rundler_maxPriorityFeePerGas: "0xa", // cspell:ignore rundler
      eth_estimateUserOperationGas: failure,
    });

    await expect(buildUserOp("passkey", account, lock, chain.id, payable, turn)).rejects.toBe(failure);
  });

  it("rethrows a sponsorship the policy refuses", async () => {
    const refused = new RpcRequestError({
      body: {},
      error: { code: -32_600, message: "policy rejected" },
      url: "http://localhost",
    });
    request = mockRequest({
      pm_getPaymasterStubData: { paymasterAndData: "0xaa" },
      rundler_maxPriorityFeePerGas: "0xa", // cspell:ignore rundler
      eth_estimateUserOperationGas: { callGasLimit: "0x10", verificationGasLimit: "0x20", preVerificationGas: "0x30" },
      pm_getPaymasterData: refused,
    });

    await expect(buildUserOp("passkey", account, lock, chain.id, payable, turn)).rejects.toBe(refused);
  });

  function sponsorCalls() {
    return request.mock.calls
      .map(([{ method, params }]) => ({ method, params }))
      .filter(({ method }) => SPONSOR_METHODS.has(method));
  }
});

const SPONSOR_METHODS = new Set([
  "pm_getPaymasterStubData",
  "rundler_maxPriorityFeePerGas", // cspell:ignore rundler
  "eth_estimateUserOperationGas",
  "pm_getPaymasterData",
]);

function mockRequest(results: Record<string, unknown>) {
  const original = buildClient.request.bind(buildClient);
  const request = vi.fn((arguments_: { method: string; params?: unknown }) =>
    SPONSOR_METHODS.has(arguments_.method)
      ? results[arguments_.method] instanceof Error
        ? Promise.reject(results[arguments_.method] as Error)
        : Promise.resolve(results[arguments_.method])
      : original(arguments_ as never),
  );
  vi.spyOn(buildClient, "request").mockImplementation(request as never);
  return request;
}

async function indebted(amount: bigint) {
  const signer = privateKeyToAddress(generatePrivateKey());
  const borrower = deriveAddress(exaAccountFactoryAddress, { x: padHex(signer), y: zeroHash });
  await fund(signer, borrower);
  await impersonated(borrower, () =>
    anvilClient.writeContract({
      account: borrower,
      chain: anvilClient.chain,
      address: auditorAddress,
      abi: auditorAbi,
      functionName: "enterMarket",
      args: [marketUSDCAddress],
    }),
  );
  await impersonated(borrower, () =>
    anvilClient.writeContract({
      account: borrower,
      chain: anvilClient.chain,
      address: marketUSDCAddress,
      abi: marketAbi,
      functionName: "borrow",
      args: [amount, borrower, borrower],
    }),
  );
  return borrower;
}

async function fund(signer: Address, address: Address) {
  const deployer = privateKeyToAddress(generatePrivateKey());
  await impersonated(deployer, () =>
    anvilClient.writeContract({
      account: deployer,
      chain: anvilClient.chain,
      address: exaAccountFactoryAddress,
      abi: exaAccountFactoryAbi,
      functionName: "createAccount",
      args: [0n, [{ x: hexToBigInt(signer), y: 0n }]],
    }),
  );
  await impersonated(deployer, () =>
    anvilClient.writeContract({
      account: deployer,
      chain: anvilClient.chain,
      address: usdcAddress,
      abi: parseAbi(["function mint(address to, uint256 amount)"]),
      functionName: "mint",
      args: [deployer, 10_000_000n],
    }),
  );
  await impersonated(deployer, () =>
    anvilClient.writeContract({
      account: deployer,
      chain: anvilClient.chain,
      address: usdcAddress,
      abi: erc20Abi,
      functionName: "approve",
      args: [marketUSDCAddress, 10_000_000n],
    }),
  );
  await impersonated(deployer, () =>
    anvilClient.writeContract({
      account: deployer,
      chain: anvilClient.chain,
      address: marketUSDCAddress,
      abi: marketAbi,
      functionName: "deposit",
      args: [10_000_000n, address],
    }),
  );
}

async function impersonated(from: Address, write: () => Promise<Hex>) {
  await anvilClient.impersonateAccount({ address: from });
  await anvilClient.setBalance({ address: from, value: 10n ** 18n });
  const { status } = await anvilClient.waitForTransactionReceipt({ hash: await write() });
  if (status !== "success") throw new Error(`${from} write reverted`);
  await anvilClient.stopImpersonatingAccount({ address: from });
}
