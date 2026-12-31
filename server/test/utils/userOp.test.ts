import { captureException } from "@sentry/node";
import { setImmediate } from "node:timers/promises";
import {
  BaseError,
  concatHex,
  createWalletClient,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  hexToBigInt,
  http,
  keccak256,
  maxUint192,
  numberToHex,
  padHex,
  parseAbi,
  publicActions,
  RpcRequestError,
  TimeoutError,
  toBytes,
  toHex,
  zeroHash,
  type Address,
  type Hex,
} from "viem";
import { entryPoint06Address } from "viem/account-abstraction";
import { generatePrivateKey, privateKeyToAccount, privateKeyToAddress } from "viem/accounts";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import { dataSuffix } from "@exactly/common/attribution";
import deriveAddress from "@exactly/common/deriveAddress";
import chain, {
  auditorAbi,
  auditorAddress,
  chains,
  exaAccountFactoryAbi,
  exaAccountFactoryAddress,
  marketAbi,
  marketUSDCAddress,
  proposalManagerAddress,
  usdcAddress,
} from "@exactly/common/generated/chain";
import { LONGEST_ORIGIN, placeholderSignature, SPONSOR_SIGNATURE } from "@exactly/common/userOp";

import prepareUserOp, { networks } from "../../utils/userOp";
import anvilClient from "../anvilClient";

const owner = privateKeyToAddress(generatePrivateKey());
const account = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner), y: zeroHash });
const receiver = padHex("0x5e7", { size: 20 });
const nonceKey = "0x65786100000000008d0f05d6fb174adc8003de9a0ec9c77a";
const lock = { amount: "2.44921774", nonceKey, receiver } as const;
const network = networks.get(chain.id);
if (!network) throw new Error("missing network");
const { bundler, client } = network;
const firewallAbi = parseAbi([
  "function firewall() view returns (address)",
  "function allow(address account, bool allowed)",
]);
const longest = placeholderSignature(
  LONGEST_ORIGIN,
  `,"crossOrigin":false,"other_keys_can_be_added_here":"do not compare clientDataJSON against a template. See https://goo.gl/yabPex"`,
);
const answers = {
  pm_getPaymasterStubData: { paymasterAndData: "0xaa" },
  rundler_maxPriorityFeePerGas: "0xa", // cspell:ignore rundler
  eth_estimateUserOperationGas: {
    callGasLimit: numberToHex(645_944),
    verificationGasLimit: "0x20",
    preVerificationGas: numberToHex(333_333),
  },
  pm_getPaymasterData: { paymasterAndData: "0xbb" },
};

vi.mock("@sentry/node", { spy: true });

describe("prepare user op", () => {
  beforeAll(async () => {
    await fund(owner, account);
  });

  beforeEach(() => {
    network.stub = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("estimates before the lock and only asks to sponsor after it", async () => {
    const methods = mockRequest(answers);
    const getBlock = vi.spyOn(client, "getBlock");

    const { build } = prepare();
    await vi.waitFor(() => expect(methods()).toHaveLength(3));
    await Promise.all(getBlock.mock.results.map(({ value }) => value as unknown));

    expect(methods()).toStrictEqual([
      {
        method: "rundler_maxPriorityFeePerGas", // cspell:ignore rundler
      },
      {
        method: "pm_getPaymasterStubData",
        params: [
          expect.objectContaining({
            sender: account,
            nonce: numberToHex(maxUint192 << 64n),
            callData: withdraw(1n),
            signature: longest,
            callGasLimit: "0x0",
            maxFeePerGas: "0x0",
          }),
          entryPoint06Address,
          "0x7a69",
          { policyId: "anvil" },
        ],
      },
      {
        method: "eth_estimateUserOperationGas",
        params: [
          {
            sender: account,
            nonce: numberToHex(maxUint192 << 64n),
            initCode: "0x",
            callData: withdraw(1n),
            signature: longest,
            paymasterAndData: "0xaa",
          },
          entryPoint06Address,
        ],
      },
    ]);

    const operation = await build(lock);

    const block = (await getBlock.mock.results[0]?.value) as Awaited<ReturnType<typeof client.getBlock>>;
    if (block.baseFeePerGas === null) throw new Error("no base fee");
    expect(operation).toStrictEqual({
      sender: account,
      nonce: "0x65786100000000008d0f05d6fb174adc8003de9a0ec9c77a0000000000000000",
      initCode: "0x",
      callData: withdraw(2_449_218n),
      callGasLimit: numberToHex(775_133),
      verificationGasLimit: "0x2730",
      preVerificationGas: numberToHex(366_667),
      maxFeePerGas: numberToHex(((block.baseFeePerGas * 3n) / 2n + 10n) * 2n),
      maxPriorityFeePerGas: "0xa",
      paymasterAndData: "0xbb",
      signature: "0x",
    });
    expect(methods().slice(3)).toStrictEqual([
      {
        method: "pm_getPaymasterData",
        params: [
          { ...operation, paymasterAndData: "0xaa", signature: SPONSOR_SIGNATURE },
          entryPoint06Address,
          "0x7a69",
          { policyId: "anvil" },
        ],
      },
    ]);
  });

  it("builds on the network it is asked for", async () => {
    const [other, second] = [...networks].find(([id]) => id !== chain.id) ?? [];
    if (!other || !second) throw new Error("missing network");
    second.stub = undefined;
    const signer = createWalletClient({
      chain: chains.get(other),
      transport: http(),
      account: privateKeyToAccount(keccak256(toBytes("utils/userOp.test.ts"))),
    }).extend(publicActions);
    const firewall = await signer.readContract({ address: auditorAddress, abi: firewallAbi, functionName: "firewall" });
    const asset = await signer.readContract({ address: second.market, abi: marketAbi, functionName: "asset" });
    for (const [to, data] of [
      [
        exaAccountFactoryAddress,
        encodeFunctionData({
          abi: exaAccountFactoryAbi,
          functionName: "createAccount",
          args: [0n, [{ x: hexToBigInt(owner), y: 0n }]],
        }),
      ],
      ...[signer.account.address, account].map(
        (allowed) =>
          [firewall, encodeFunctionData({ abi: firewallAbi, functionName: "allow", args: [allowed, true] })] as const,
      ),
      [
        asset,
        encodeFunctionData({
          abi: parseAbi(["function mint(address to, uint256 amount)"]),
          functionName: "mint",
          args: [signer.account.address, 10_000_000n],
        }),
      ],
      [asset, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [second.market, 10_000_000n] })],
      [second.market, encodeFunctionData({ abi: marketAbi, functionName: "deposit", args: [10_000_000n, account] })],
    ] as const) {
      const { status } = await signer.waitForTransactionReceipt({ hash: await signer.sendTransaction({ to, data }) });
      if (status !== "success") throw new Error(`${to} write reverted`);
    }
    const methods = mockRequest(answers, second.bundler);
    const first = vi.spyOn(bundler, "request");
    const simulated = vi.spyOn(second.client, "simulateContract");

    await expect(
      prepareUserOp("passkey", account, other, Promise.resolve(receiver)).build(lock),
    ).resolves.toMatchObject({ sender: account, callData: withdraw(2_449_218n), paymasterAndData: "0xbb" });

    expect(
      methods()
        .filter(({ method }) => method.startsWith("pm_"))
        .map(({ method, params }) => [method, (params as unknown[])[2]]),
    ).toStrictEqual([
      ["pm_getPaymasterStubData", numberToHex(other)],
      ["pm_getPaymasterData", numberToHex(other)],
    ]);
    expect(simulated).toHaveBeenCalledOnce();
    expect(first).not.toHaveBeenCalled();
  });

  it("builds in a single trip after the lock, with the bundler calls in their own requests", async () => {
    const { balance, build } = prepare();
    await balance();
    await build(lock);
    const fetched = vi.spyOn(globalThis, "fetch");
    const getBlock = vi.spyOn(client, "getBlock");
    const request = vi.spyOn(bundler, "request");
    const estimated = prepare();
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith(expect.objectContaining({ method: "eth_estimateUserOperationGas" })),
    );
    await Promise.all([...getBlock.mock.results, ...request.mock.results].map(({ value }) => value as unknown));
    await setImmediate();
    const early = batches(fetched);
    fetched.mockClear();

    const [operation, sequence] = await Promise.all([estimated.build(lock), estimated.nonce(nonceKey)]);

    expect(early).toStrictEqual([
      ["eth_call", "eth_getBlockByNumber"],
      ["eth_estimateUserOperationGas", "rundler_maxPriorityFeePerGas"], // cspell:ignore rundler
    ]);
    expect(batches(fetched)).toStrictEqual([["eth_call", "eth_simulateV1"], ["pm_getPaymasterData"]]);
    expect(sequence).toBe(hexToBigInt(operation.nonce));
    expect(BigInt(operation.callGasLimit)).toBeGreaterThan(0n);
  });

  it("keeps the estimated verification gas for an ethereum owner", async () => {
    mockRequest(answers);

    await expect(prepare(account, privateKeyToAddress(padHex("0xbee"))).build(lock)).resolves.toMatchObject({
      verificationGasLimit: "0x20",
    });
  });

  it.each([
    ["a good estimate", 2, answers.eth_estimateUserOperationGas],
    ["an account that can't withdraw", 4, rpcError(-32_521, "execution reverted")],
    [
      "an account that isn't deployed",
      4,
      rpcError(-32_500, "validation reverted: [reason]: AA20 account not deployed"),
    ],
  ])("asks for the stub paymaster data once after %s", async (_, estimates, estimated) => {
    const methods = mockRequest({ ...answers, eth_estimateUserOperationGas: estimated });

    await Promise.allSettled([prepare().build(lock)]);
    await Promise.allSettled([prepare().build(lock)]);

    expect(methods().filter(({ method }) => method === "eth_estimateUserOperationGas")).toHaveLength(estimates);
    expect(methods().filter(({ method }) => method === "pm_getPaymasterStubData")).toHaveLength(1);
  });

  it.each([
    rpcError(-32_500, "validation reverted: [reason]: AA33 reverted (or OOG)"),
    rpcError(-32_501, "rejected"),
    new Error("bundler down"),
  ])("asks for the stub paymaster data again after an estimate fails with %s", async (failure) => {
    const methods = mockRequest({ ...answers, eth_estimateUserOperationGas: failure });

    await expect(prepare().build(lock)).rejects.toBe(failure);
    expect(methods().map(({ method }) => method)).not.toContain("pm_getPaymasterData");
    vi.restoreAllMocks();
    const again = mockRequest(answers);

    await expect(prepare().build(lock)).resolves.toMatchObject({ paymasterAndData: "0xbb" });
    expect(again().map(({ method }) => method)).toContain("pm_getPaymasterStubData");
  });

  it.each([rpcError(-32_500, "sender denied"), rpcError(-32_521, "reverted"), new Error("paymaster down")])(
    "asks for the stub paymaster data again after it fails with %s",
    async (failure) => {
      mockRequest({ ...answers, pm_getPaymasterStubData: failure });
      await expect(prepare().build(lock)).rejects.toBe(failure);
      vi.restoreAllMocks();
      mockRequest(answers);

      await expect(prepare().build(lock)).resolves.toMatchObject({ paymasterAndData: "0xbb" });
    },
  );

  it.each([
    [
      "an estimate that fails",
      {
        ...answers,
        eth_estimateUserOperationGas: rpcError(-32_500, "validation reverted: [reason]: AA20 account not deployed"),
      },
    ],
    ["an estimate that passes", answers],
  ])("rejects an account that isn't deployed with %s", async (_, results) => {
    mockRequest(results);
    const undeployed = deriveAddress(exaAccountFactoryAddress, {
      x: padHex(privateKeyToAddress(generatePrivateKey())),
      y: zeroHash,
    });

    await deposit(undeployed);

    await expect(prepare(undeployed).build(lock)).rejects.toThrow(new Error("pay userOp undeployed"));
  });

  it("rejects an unknown network", () => {
    expect(() => prepareUserOp("passkey", account, Number.MAX_SAFE_INTEGER, Promise.resolve(receiver))).toThrow(
      new Error(`unknown network ${Number.MAX_SAFE_INTEGER}`),
    );
  });

  it("rethrows a read of the deposits that fails twice", async () => {
    mockRequest(answers);
    const failure = new Error("rpc down");
    const readContract = vi.spyOn(client, "readContract").mockRejectedValue(failure);

    await expect(prepare().balance()).rejects.toBe(failure);
    expect(readContract).toHaveBeenCalledTimes(2);
  });

  it("builds for an account whose debt still allows the withdraw", async () => {
    mockRequest(answers);
    const borrower = await indebted(1_000_000n);

    await expect(prepare(borrower).build({ ...lock, amount: "3" })).resolves.toMatchObject({
      sender: borrower,
      signature: "0x",
    });
  });

  it("rejects a lock that the account's debt keeps from withdrawing", async () => {
    mockRequest(answers);
    const borrower = await indebted(6_000_000n);

    await expect(prepare(borrower).build({ ...lock, amount: "3" })).rejects.toThrow(
      new Error("pay userOp insufficient"),
    );
  });

  it("rejects a receiver the account can't withdraw to", async () => {
    mockRequest(answers);

    await expect(prepare().build({ ...lock, receiver: padHex("0xbad", { size: 20 }) })).rejects.toThrow(
      new Error("pay userOp reverted"),
    );
  });

  it("reads the deposits only once more after their first read fails", async () => {
    mockRequest(answers);
    const readContract = vi.spyOn(client, "readContract").mockRejectedValueOnce(new Error("rpc down"));
    const { balance } = prepare();

    await expect(balance()).resolves.toBe(9_999_999n);
    await expect(balance(true)).resolves.toBe(9_999_999n);
    expect(readContract).toHaveBeenCalledTimes(2);
  });

  it("reads a deposit made after the first read only when asked again", async () => {
    mockRequest(answers);
    const signer = privateKeyToAddress(generatePrivateKey());
    const depositor = deriveAddress(exaAccountFactoryAddress, { x: padHex(signer), y: zeroHash });
    await fund(signer, depositor);
    const { balance } = prepare(depositor);
    const before = await balance();

    await deposit(depositor);

    await expect(balance()).resolves.toBe(before);
    await expect(balance(true)).resolves.toBeGreaterThan(15_000_000n);
  });

  it("reports a reverted withdraw when its deposits can't be read again", async () => {
    mockRequest(answers);
    const readContract = client.readContract.bind(client);
    let reads = 0;
    vi.spyOn(client, "readContract").mockImplementation(((parameters: Parameters<typeof readContract>[0]) =>
      parameters.functionName === "maxWithdraw" && reads++ > 0
        ? Promise.reject(new Error("rpc down"))
        : readContract(parameters)) as typeof client.readContract);

    await expect(prepare().build({ ...lock, receiver: padHex("0xbad", { size: 20 }) })).rejects.toThrow(
      new Error("pay userOp reverted"),
    );
    expect(reads).toBe(2);
  });

  it("rejects a lock that a withdraw during it leaves uncovered", async () => {
    mockRequest(answers);
    const signer = privateKeyToAddress(generatePrivateKey());
    const withdrawer = deriveAddress(exaAccountFactoryAddress, { x: padHex(signer), y: zeroHash });
    await fund(signer, withdrawer);
    const read = vi.spyOn(client, "readContract");
    const { build } = prepare(withdrawer);
    await expect(read.mock.results[0]?.value).resolves.toBeGreaterThan(5_000_000n);

    await impersonated(withdrawer, () =>
      anvilClient.writeContract({
        account: withdrawer,
        chain: anvilClient.chain,
        address: marketUSDCAddress,
        abi: marketAbi,
        functionName: "withdraw",
        args: [8_000_000n, withdrawer, withdrawer],
        gas: 6_666_666n,
      }),
    );

    await expect(build({ ...lock, amount: "5" })).rejects.toThrow(new Error("pay userOp insufficient"));
  });

  it("covers the gas of a withdraw of every deposit to a settlement without usdc", async () => {
    const settlement = privateKeyToAddress(generatePrivateKey());
    await anvilClient.waitForTransactionReceipt({
      hash: await anvilClient.writeContract({
        account: null,
        address: proposalManagerAddress,
        abi: parseAbi(["function grantRole(bytes32 role, address account)"]),
        functionName: "grantRole",
        args: [keccak256(toHex("COLLECTOR_ROLE")), settlement],
      }),
    });
    const assets = await client.readContract({
      address: marketUSDCAddress,
      abi: marketAbi,
      functionName: "maxWithdraw",
      args: [account],
    });
    const { sender, nonce, initCode, callData, paymasterAndData, ...limits } = await prepareUserOp(
      "passkey",
      account,
      chain.id,
      Promise.resolve(settlement),
    ).build({ ...lock, amount: formatUnits(assets, 6), receiver: settlement });

    const request = bundler.request as unknown as (parameters: {
      method: string;
      params: unknown[];
    }) => Promise<{ callGasLimit: Hex; preVerificationGas: Hex; verificationGasLimit: Hex }>;
    const needed = await request({
      method: "eth_estimateUserOperationGas",
      params: [{ sender, nonce, initCode, callData, paymasterAndData, signature: longest }, entryPoint06Address],
    });

    expect(callData).toBe(withdraw(assets, settlement));
    expect(BigInt(limits.callGasLimit)).toBeGreaterThanOrEqual(BigInt(needed.callGasLimit));
    expect(BigInt(limits.verificationGasLimit)).toBeGreaterThanOrEqual(BigInt(needed.verificationGasLimit));
    expect(BigInt(limits.preVerificationGas)).toBeGreaterThanOrEqual(BigInt(needed.preVerificationGas));
  });

  it("builds for its receiver when the account can't withdraw to the first settlement", async () => {
    const request = vi.spyOn(bundler, "request");

    const operation = await prepareUserOp(
      "passkey",
      account,
      chain.id,
      Promise.resolve(padHex("0xbad", { size: 20 })),
    ).build(lock);

    expect(operation).toMatchObject({ callData: withdraw(2_449_218n) });
    expect(BigInt(operation.callGasLimit)).toBeGreaterThan(0n);
    const calls = request.mock.calls as unknown as [{ method: string; params?: unknown }][];
    const estimates = calls.flatMap(([{ method, params }], index) =>
      method === "eth_estimateUserOperationGas"
        ? [{ params, result: request.mock.results[index]?.value as unknown }]
        : [],
    );
    expect(estimates).toHaveLength(2);
    await expect(estimates[0]?.result).rejects.toThrow();
    const failure = await (estimates[0]?.result as Promise<unknown>).catch((error: unknown) => error);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(failure, { level: "warning" });
    expect(estimates[1]?.params).toMatchObject([{ callData: withdraw(1n) }, entryPoint06Address]);
  });

  it("builds for an account whose first deposit lands during the lock", async () => {
    const signer = privateKeyToAddress(generatePrivateKey());
    const empty = deriveAddress(exaAccountFactoryAddress, { x: padHex(signer), y: zeroHash });
    await deploy(signer);
    const request = vi.spyOn(bundler, "request");
    const { build } = prepare(empty);
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith(expect.objectContaining({ method: "eth_estimateUserOperationGas" })),
    );
    await Promise.allSettled(request.mock.results.map(({ value }) => value as unknown));

    await deposit(empty);

    await expect(build(lock)).resolves.toMatchObject({ sender: empty, signature: "0x" });
  });

  it("estimates only once more when the estimate keeps failing", async () => {
    const failure = rpcError(-32_521, "execution reverted");
    const methods = mockRequest({ ...answers, eth_estimateUserOperationGas: failure });

    await expect(prepare().build(lock)).rejects.toBe(failure);
    expect(methods().filter(({ method }) => method === "eth_estimateUserOperationGas")).toHaveLength(2);
  });

  it("doesn't estimate again after the bundler stalls", async () => {
    const failure = new TimeoutError({ body: {}, url: "http://localhost" });
    const methods = mockRequest({ ...answers, eth_estimateUserOperationGas: failure });

    await expect(prepare().build(lock)).rejects.toBe(failure);
    expect(methods().filter(({ method }) => method === "eth_estimateUserOperationGas")).toHaveLength(1);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("doesn't read the deposits again after their read stalls", async () => {
    mockRequest(answers);
    const failure = new BaseError("read failed", {
      cause: new TimeoutError({ body: {}, url: "http://localhost" }),
    });
    const readContract = vi.spyOn(client, "readContract").mockRejectedValueOnce(failure);
    const { balance } = prepare();

    await expect(balance()).rejects.toBe(failure);
    await expect(balance(true)).rejects.toBe(failure);
    expect(readContract).toHaveBeenCalledOnce();
  });

  it("doesn't estimate again for a payment that can't go through", async () => {
    const methods = mockRequest({
      ...answers,
      eth_estimateUserOperationGas: rpcError(-32_521, "execution reverted"),
    });
    const { build } = prepareUserOp("passkey", account, chain.id, Promise.resolve(padHex("0xdead", { size: 20 })));

    await expect(build({ ...lock, receiver: padHex("0xbad", { size: 20 }) })).rejects.toThrow(
      new Error("pay userOp reverted"),
    );
    expect(methods().filter(({ method }) => method === "eth_estimateUserOperationGas")).toHaveLength(1);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("fails a stalled provider call fast instead of retrying it", () => {
    for (const { transport } of [client, bundler]) expect(transport).toMatchObject({ timeout: 5000, retryCount: 0 });
  });

  it("rethrows a failed block read", async () => {
    const methods = mockRequest(answers);
    const failure = new Error("block unavailable");
    vi.spyOn(client, "getBlock").mockRejectedValueOnce(failure);

    await expect(prepare().build(lock)).rejects.toBe(failure);
    expect(methods().map(({ method }) => method)).not.toContain("pm_getPaymasterData");
  });

  it("builds for its receiver when the first settlement can't be read", async () => {
    const methods = mockRequest(answers);
    const failure = new Error("company down");
    const { build } = prepareUserOp("passkey", account, chain.id, Promise.reject(failure));

    await expect(build(lock)).resolves.toMatchObject({ paymasterAndData: "0xbb" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(failure, { level: "warning" });
    expect(methods().filter(({ method }) => method === "eth_estimateUserOperationGas")).toStrictEqual([
      expect.objectContaining({ params: [expect.objectContaining({ callData: withdraw(1n) }), entryPoint06Address] }),
    ]);
  });

  it.each([new Error("socket closed"), new BaseError("rpc unavailable")])(
    "rethrows a simulation that fails with %s",
    async (failure) => {
      mockRequest(answers);
      vi.spyOn(client, "simulateContract").mockRejectedValueOnce(failure);

      await expect(prepare().build(lock)).rejects.toBe(failure);
    },
  );

  it("rethrows a sponsorship the policy refuses", async () => {
    const refused = rpcError(-32_600, "policy rejected");
    mockRequest({ ...answers, pm_getPaymasterData: refused });

    await expect(prepare().build(lock)).rejects.toBe(refused);
  });
});

function prepare(sender = account, credentialId = "passkey") {
  return prepareUserOp(credentialId, sender, chain.id, Promise.resolve(receiver));
}

function withdraw(assets: bigint, to: Address = receiver) {
  return concatHex([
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
              args: [assets, to, account],
            }),
          },
        ],
      ],
    }),
    dataSuffix ?? "0x",
  ]);
}

function rpcError(code: number, message: string) {
  return new RpcRequestError({ body: {}, error: { code, message }, url: "http://localhost" });
}

function batches(fetched: MockInstance<typeof fetch>) {
  return fetched.mock.calls
    .map(([, init]) =>
      (JSON.parse(init?.body as string) as { method: string }[]).map(({ method }) => method).toSorted(),
    )
    .toSorted();
}

function mockRequest(results: Record<string, unknown>, target = bundler) {
  const request = vi.fn(({ method }: { method: string; params?: unknown }) =>
    results[method] instanceof Error ? Promise.reject(results[method]) : Promise.resolve(results[method]),
  );
  vi.spyOn(target, "request").mockImplementation(request as never);
  return () => request.mock.calls.map(([call]) => call);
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
      gas: 6_666_666n,
    }),
  );
  return borrower;
}

async function fund(signer: Address, address: Address) {
  await deploy(signer);
  await deposit(address);
}

async function deploy(signer: Address) {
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
}

async function deposit(address: Address) {
  const deployer = privateKeyToAddress(generatePrivateKey());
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
      gas: 6_666_666n,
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
