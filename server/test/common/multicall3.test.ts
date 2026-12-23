import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  custom,
  encodeErrorResult,
  http,
  numberToHex,
  padHex,
  parseAbi,
  RpcRequestError,
  zeroHash,
  type EIP1193Parameters,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { beforeEach, describe, expect, it } from "vitest";

import alchemyAPIKey from "@exactly/common/alchemyAPIKey";
import chain from "@exactly/common/generated/chain";
import multicall3 from "@exactly/common/multicall3";

import anvilClient from "../anvilClient";

describe("multicall3 transport", () => {
  beforeEach(() => {
    sent.length = 0;
  });

  it("reads code without a target", async () => {
    const account = padHex("0xacc1", { size: 20 });
    const owner = padHex("0x7702", { size: 20 });
    await anvilClient.setCode({ address: account, bytecode: "0x3360005260206000f3" });
    await anvilClient.setCode({ address: owner, bytecode: `0xef0100${"44".repeat(20)}` });

    await expect(client.getCode({ address: account })).resolves.toBe("0x3360005260206000f3");
    await expect(client.getCode({ address: owner })).resolves.toBe(`0xef0100${"44".repeat(20)}`);
    await expect(client.getCode({ address: padHex("0xe0a", { size: 20 }) })).resolves.toBeUndefined();
    await expect(client.getCode({ address: padHex("0xacc", { size: 19 }) })).rejects.toThrow("bad address");
    await expect(client.getCode({ address: padHex("0xacc", { size: 21 }) })).rejects.toThrow("bad address");
    expect(sent).toStrictEqual(Array.from({ length: 3 }, () => ({ method: "eth_call" })));
  });

  it("fails when the code reader does not run", async () => {
    const silent = createPublicClient({
      chain,
      transport: multicall3(custom({ request: () => Promise.resolve("0x") })),
    });

    await expect(silent.getCode({ address: padHex("0xacc1", { size: 20 }) })).rejects.toThrow(
      "code reader not executed",
    );
  });

  it("calls without a sender through multicall3", async () => {
    const account = padHex("0xacc5", { size: 20 });
    await anvilClient.setCode({ address: account, bytecode: "0x602a60005260206000f3" });

    await expect(client.call({ to: account })).resolves.toStrictEqual({ data: padHex("0x2a", { size: 32 }) });
    expect(sent).toStrictEqual([{ method: "eth_call", to: multicall3Address }]);
  });

  it("keeps the sender of a call", async () => {
    const account = padHex("0xacc2", { size: 20 });
    await anvilClient.setCode({ address: account, bytecode: "0x3360005260206000f3" });

    await expect(client.call({ account: sender, to: account })).resolves.toStrictEqual({
      data: padHex(sender, { size: 32 }),
    });
    expect(sent).toStrictEqual([{ method: "eth_simulateV1" }]);
  });

  it("keeps state overrides", async () => {
    const account = padHex("0xacc7", { size: 20 });

    await expect(
      client.call({ to: account, stateOverride: [{ address: account, code: "0x602a60005260206000f3" }] }),
    ).resolves.toStrictEqual({ data: padHex("0x2a", { size: 32 }) });
    await expect(
      client.call({
        account: sender,
        to: account,
        stateOverride: [{ address: account, code: "0x3360005260206000f3" }],
      }),
    ).resolves.toStrictEqual({ data: padHex(sender, { size: 32 }) });
    expect(sent).toStrictEqual([{ method: "eth_call", to: multicall3Address }, { method: "eth_simulateV1" }]);
  });

  it("keeps block overrides", async () => {
    const account = padHex("0xacc8", { size: 20 });
    const time = padHex(numberToHex(4_000_000_000n), { size: 32 });
    await anvilClient.setCode({ address: account, bytecode: "0x4260005260206000f3" });

    await expect(client.call({ to: account, blockOverrides: { time: 4_000_000_000n } })).resolves.toStrictEqual({
      data: time,
    });
    await expect(
      client.call({
        to: account,
        blockOverrides: { time: 4_000_000_000n },
        stateOverride: [{ address: account, code: "0x4260005260206000f3" }],
      }),
    ).resolves.toStrictEqual({ data: time });
    await expect(
      client.call({ account: sender, to: account, blockOverrides: { time: 4_000_000_000n } }),
    ).resolves.toStrictEqual({
      data: time,
    });
    expect(sent).toStrictEqual([
      { method: "eth_call", to: multicall3Address },
      { method: "eth_call", to: multicall3Address },
      { method: "eth_simulateV1" },
    ]);
  });

  it("keeps reverts", async () => {
    const abi = parseAbi(["function f() view returns (uint256)", "error Nope(uint256)"]);
    const account = padHex("0xacc3", { size: 20 });
    await anvilClient.setCode({
      address: account,
      bytecode: reverter(encodeErrorResult({ abi, errorName: "Nope", args: [7n] })),
    });

    const nope = { data: { errorName: "Nope", args: [7n] } };

    await expect(revert(plain.readContract({ address: account, abi, functionName: "f" }))).resolves.toMatchObject(nope);
    await expect(revert(client.readContract({ address: account, abi, functionName: "f" }))).resolves.toMatchObject(
      nope,
    );
    await expect(
      revert(client.readContract({ account: sender, address: account, abi, functionName: "f" })),
    ).resolves.toMatchObject(nope);
  });

  it.each([
    [
      "a custom error",
      encodeErrorResult({ abi: parseAbi(["error Nope(uint256)"]), errorName: "Nope", args: [7n] }),
      "execution reverted",
    ],
    ["a reason", encodeErrorResult({ abi: builtin, errorName: "Error", args: ["Nope"] }), "execution reverted: Nope"],
    [
      "an empty reason",
      encodeErrorResult({ abi: builtin, errorName: "Error", args: [""] }),
      "execution reverted: <empty>",
    ],
    [
      "a panic",
      encodeErrorResult({ abi: builtin, errorName: "Panic", args: [0x11n] }),
      "execution reverted: panic: arithmetic underflow or overflow (0x11)",
    ],
    [
      "an unknown panic",
      encodeErrorResult({ abi: builtin, errorName: "Panic", args: [0x99n] }),
      "execution reverted: panic: unknown code (0x99)",
    ],
    ["a truncated reason", "0x08c379a0", "execution reverted"],
    ["no data", "0x", "execution reverted"],
  ] as const)("raises %s as alchemy does", async (_, data, message) => {
    const account = padHex(`0xacc8${data.length.toString(16)}`, { size: 20 });
    await anvilClient.setCode({ address: account, bytecode: reverter(data) });

    const expected = await rpcError(plain.call({ to: account }));
    await expect(rpcError(wrapped.call({ to: account }))).resolves.toStrictEqual({
      ...expected,
      details: message,
      error: { code: 3, message, ...(data !== "0x" && { data }) },
    });
    await expect(rpcError(wrapped.call({ account: sender, to: account }))).resolves.toStrictEqual(
      await rpcError(plain.call({ account: sender, to: account })),
    );
  });

  it("keeps the url of an account kit transport in errors", async () => {
    const account = padHex("0xacca", { size: 20 });
    await anvilClient.setCode({ address: account, bytecode: reverter("0x") });
    const alchemyRpcUrl = "https://alchemy.test/v2";
    const kit = createPublicClient({
      chain: foundry,
      transport: multicall3((parameters) => {
        const { config, request } = http()(parameters);
        return { config, request, value: { alchemyRpcUrl } };
      }),
    });

    await expect(rpcError(kit.call({ to: account }))).resolves.toMatchObject({ url: alchemyRpcUrl });
    await expect(rpcError(kit.call({ account: sender, to: account }))).resolves.toMatchObject({ url: alchemyRpcUrl });
  });

  it("blocks what alchemy blocks when the key is in the url", async () => {
    const account = padHex("0xacc9", { size: 20 });
    await anvilClient.setCode({ address: account, bytecode: "0x602a60005260206000f3" });
    const url = `${chain.rpcUrls.alchemy.http[0]}/${alchemyAPIKey}`;
    const raw = createPublicClient({ chain, transport: http(url) });
    const keyed = createPublicClient({ chain, transport: multicall3(http(url)) });
    const blocked = `Address ${account.toLowerCase()} is not whitelisted`;

    await expect(raw.call({ to: account })).rejects.toThrow(blocked);
    await expect(raw.getCode({ address: account })).rejects.toThrow(blocked);
    await expect(raw.getStorageAt({ address: account, slot: zeroHash })).rejects.toThrow(blocked);
    await expect(raw.getLogs({ address: account })).rejects.toThrow(blocked);
    await expect(keyed.getStorageAt({ address: account, slot: zeroHash })).rejects.toThrow(blocked);
    await expect(keyed.call({ to: account })).resolves.toStrictEqual({ data: padHex("0x2a", { size: 32 }) });
    await expect(keyed.getCode({ address: account })).resolves.toBe("0x602a60005260206000f3");
    await expect(keyed.getLogs({ address: account })).resolves.toStrictEqual([]);
    const batched = createPublicClient({ chain, transport: http(url, { batch: true }) });
    const listed = batched.getCode({ address: multicall3Address });
    await expect(batched.getCode({ address: account })).rejects.toThrow(blocked);
    await expect(listed).resolves.toBeDefined();
  });

  it("sends calls to multicall3, deployless calls and gas estimates as they are", async () => {
    const account = padHex("0xacc6", { size: 20 });
    await anvilClient.setCode({ address: account, bytecode: "0x3360005260206000f3" });

    await client.readContract({
      address: multicall3Address,
      abi: parseAbi(["function getBlockNumber() view returns (uint256)"]),
      functionName: "getBlockNumber",
    });
    await client.call({ data: "0x602a60005260206000f3" });
    await client.estimateGas({ account: sender, to: account });
    await client.getCode({ address: multicall3Address });
    await client.getLogs({ address: [account, multicall3Address] });
    await client.getLogs();
    expect(sent).toStrictEqual([
      { method: "eth_call", to: multicall3Address },
      { method: "eth_call" },
      { method: "eth_estimateGas", to: account },
      { method: "eth_getCode" },
      { method: "eth_getLogs" },
      { method: "eth_getLogs" },
    ]);
  });

  it("reads logs with multicall3 in the filter", async () => {
    const account = padHex("0xacc4", { size: 20 });
    const emitter = privateKeyToAccount(generatePrivateKey());
    await anvilClient.setCode({ address: account, bytecode: "0x3360006000a100" });
    await anvilClient.setBalance({ address: emitter.address, value: 10n ** 18n });
    const { blockNumber } = await anvilClient.waitForTransactionReceipt({
      hash: await anvilClient.sendTransaction({ account: emitter, to: account, gas: 100_000n }),
    });

    const logs = await client.getLogs({ address: account, fromBlock: blockNumber, toBlock: blockNumber });
    expect(logs).toHaveLength(1);
    expect(logs).toStrictEqual(await plain.getLogs({ address: account, fromBlock: blockNumber, toBlock: blockNumber }));
  });
});

const multicall3Address = "0xcA11bde05977b3631167028862bE2a173976CA11";
const sender = padHex("0x5e4d", { size: 20 });
const anvil = http()({ chain: foundry });
const sent: { method: string; to?: string }[] = [];
const plain = createPublicClient({ chain: foundry, transport: http() });
const client = createPublicClient({
  chain: foundry,
  transport: multicall3(
    custom({
      request(body: EIP1193Parameters) {
        const [first] = (body.params ?? []) as [string | undefined | { to?: string }];
        sent.push({ method: body.method, ...(typeof first === "object" && first.to && { to: first.to }) });
        return anvil.request(body as never);
      },
    }),
  ),
});

const builtin = parseAbi(["error Error(string)", "error Panic(uint256)"]);
const wrapped = createPublicClient({ chain: foundry, transport: multicall3(http()) });

function rpcError(promise: Promise<unknown>) {
  return promise.then(
    () => undefined,
    (error: unknown) => {
      const cause = error instanceof BaseError && error.walk((inner) => inner instanceof RpcRequestError);
      if (!(cause instanceof RpcRequestError)) throw error;
      const { code, details, metaMessages, url } = cause;
      return { code, details, metaMessages, url, error: cause.cause };
    },
  );
}

function revert(promise: Promise<unknown>) {
  return promise.then(
    () => undefined,
    (error: unknown) =>
      error instanceof BaseError && error.walk((cause) => cause instanceof ContractFunctionRevertedError),
  );
}

function reverter(data: Hex) {
  return `0x61${((data.length - 2) / 2).toString(16).padStart(4, "0")}80600c6000396000fd${data.slice(2)}` as Hex;
}
