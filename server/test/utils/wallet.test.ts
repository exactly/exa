import "../mocks/sentry";
import { enableTracing } from "../mocks/traceClient";
import { nonceSource, walletClient } from "../mocks/wallet";

import { KeyManagementServiceClient } from "@google-cloud/kms";
import { captureException, getCurrentScope } from "@sentry/node";
import { setImmediate } from "node:timers/promises";
import {
  concatHex,
  encodeErrorResult,
  encodeFunctionData,
  getContractError,
  HttpRequestError,
  InvalidInputRpcError,
  padHex,
  RawContractError,
  ResourceNotFoundRpcError,
  RpcRequestError,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { waitForTransactionReceipt as waitForReceipt } from "viem/actions";
import { recoverAuthorizationAddress } from "viem/utils";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { dataSuffix } from "@exactly/common/attribution";
import chain, { auditorAbi, auditorAddress, marketUSDCAddress } from "@exactly/common/generated/chain";

import nonceManager from "../../utils/nonceManager";
import publicClient from "../../utils/publicClient";
import wallet from "../../utils/wallet";
import anvilClient from "../anvilClient";

import type * as tracing from "../../utils/traceClient";
import type * as Wallet from "../../utils/wallet";
import type * as timers from "node:timers/promises";
import type { Hex } from "viem";

const mocks = vi.hoisted(() => ({
  close: vi.fn<() => Promise<void>>(),
  gcpHsmToAccount: vi.fn(),
  getProjectId: vi.fn<() => Promise<string>>(),
  instances: [] as object[],
}));

const kms = new KeyManagementServiceClient();
let keeper: Awaited<ReturnType<typeof wallet>>;
let source: typeof Wallet;

afterAll(async () => {
  await kms.close();
});

beforeAll(async () => {
  source = await vi.importActual<typeof Wallet>("../../utils/wallet");
  keeper = wallet(privateKeyToAccount(padHex("0x69")));
});

beforeEach(() => {
  mocks.close.mockReset().mockResolvedValue();
  mocks.gcpHsmToAccount.mockReset();
  mocks.getProjectId.mockReset().mockResolvedValue("exa-test");
});

describe("wallet", () => {
  it("uses accounts", () => {
    const owner = privateKeyToAccount(padHex("0x1234"));

    expect(source.default(owner).account).toBe(owner);
    expect(source.default(owner, chain).account).toBe(owner);
  });
});

describe("legacy", () => {
  it.each([
    ["issuer", "0x420"],
    ["keeper", "0x69"],
  ] as const)("loads the %s private key", (name, key) => {
    const account = source.legacy(name); // eslint-disable-line @typescript-eslint/no-deprecated -- legacy coverage

    expect(account.address).toBe(privateKeyToAccount(padHex(key)).address);
    expect(account.nonceManager).toBe(nonceManager);
  });

  it.each([
    ["missing", undefined],
    ["invalid", "invalid"],
  ] as const)("rejects %s private keys", (_, privateKey) => {
    vi.stubEnv("KEEPER_PRIVATE_KEY", privateKey);

    expect(() => source.legacy("keeper")).toThrow("invalid keeper private key"); // eslint-disable-line @typescript-eslint/no-deprecated -- legacy coverage
  });
});

describe("signer", () => {
  it("adds authorization signing", async () => {
    const account = privateKeyToAccount(padHex("0x1234"));
    mocks.gcpHsmToAccount.mockResolvedValue({ ...account, signAuthorization: undefined, source: "gcpHsm" });
    vi.stubEnv("GCP_KMS_LOCATION", "us-west1");

    const loaded = await source.signer("allower", kms);
    const authorization = await loaded.signAuthorization({
      chainId: chain.id,
      contractAddress: account.address,
      nonce: 0,
    });

    await expect(recoverAuthorizationAddress({ authorization })).resolves.toBe(account.address);
    expect(loaded.nonceManager).toBe(nonceManager);
    expect(loaded.source).toBe("gcpHsm");
  });

  it.each([
    ["configured", "42", "42"],
    ["empty", "", "1"],
    ["default", undefined, "1"],
  ] as const)("uses the %s kms version", async (_, version, expected) => {
    const error = Object.assign(new Error("kms key version not found"), { code: 5 });
    mocks.gcpHsmToAccount.mockRejectedValueOnce(error);
    vi.stubEnv("GCP_KMS_KEY_VERSION_ALLOWER", version);
    vi.stubEnv("GCP_KMS_LOCATION", "us-west1");

    await expect(source.signer("allower", kms)).rejects.toBe(error);

    expect(mocks.gcpHsmToAccount).toHaveBeenCalledExactlyOnceWith({
      hsmKeyVersion: `projects/exa-test/locations/us-west1/keyRings/localhost-signers/cryptoKeys/localhost-allower/cryptoKeyVersions/${expected}`,
      kmsClient: kms,
    });
    expect(mocks.instances).toStrictEqual([kms]);
    expect(mocks.close).not.toHaveBeenCalled();
  });
});

describe("fault tolerance", () => {
  it("recovers if transaction is missing", async () => {
    const waitForTransactionReceipt = publicClient.waitForTransactionReceipt;
    vi.spyOn(publicClient, "waitForTransactionReceipt").mockImplementation((parameters) =>
      waitForTransactionReceipt({ ...parameters, checkReplacement: false, pollingInterval: 10, retryDelay: 10 }),
    );
    const sendRawTransaction = vi.spyOn(publicClient, "sendRawTransaction");
    sendRawTransaction.mockRejectedValueOnce(new Error("send"));
    const onHash = vi.fn<() => void>();
    const receipt = await keeper.exaSend(
      { name: "test transfer", op: "test.transfer" },
      { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
      { onHash },
    );

    expect(captureException).toHaveBeenCalledWith(new Error("send"), expect.objectContaining({ level: "error" }));
    expect(onHash).toHaveBeenCalledOnce();
    expect(receipt?.status).toBe("success");
    expect(sendRawTransaction.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("skips capture when rebroadcast is already known", async () => {
    const known = new InvalidInputRpcError(
      new RpcRequestError({ body: {}, url: "", error: { code: -32_000, message: "already known" } }),
    );
    const waitForTransactionReceipt = publicClient.waitForTransactionReceipt;
    vi.spyOn(publicClient, "waitForTransactionReceipt").mockImplementation((parameters) =>
      waitForTransactionReceipt({ ...parameters, checkReplacement: false, pollingInterval: 10, retryDelay: 10 }),
    );
    vi.spyOn(publicClient, "sendRawTransaction").mockRejectedValueOnce(known);
    const receipt = await keeper.exaSend(
      { name: "test transfer", op: "test.transfer" },
      { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
    );

    expect(receipt?.status).toBe("success");
    expect(captureException).not.toHaveBeenCalled();
  });

  it("skips capture when rebroadcast finds the transaction mined", async () => {
    const sendRawTransaction = vi.spyOn(publicClient, "sendRawTransaction");
    const waitForTransactionReceipt = publicClient.waitForTransactionReceipt;
    vi.spyOn(publicClient, "waitForTransactionReceipt").mockImplementation(async (parameters) => {
      await vi.waitUntil(() => sendRawTransaction.mock.settledResults[1]?.type === "rejected", {
        timeout: 15_000,
        interval: 100,
      });
      return waitForTransactionReceipt(parameters);
    });
    const receipt = await keeper.exaSend(
      { name: "test transfer", op: "test.transfer" },
      { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
    );

    expect(receipt?.status).toBe("success");
    expect(sendRawTransaction.mock.settledResults[0]?.type).toBe("fulfilled");
    expect(sendRawTransaction.mock.settledResults[1]).toMatchObject({
      type: "rejected",
      value: { details: "nonce too low" },
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("captures rebroadcast errors while the transaction is not mined", async () => {
    const getTransactionReceipt = vi
      .spyOn(publicClient, "getTransactionReceipt")
      .mockRejectedValueOnce(new Error("missing receipt"));
    const waitForTransactionReceipt = publicClient.waitForTransactionReceipt;
    vi.spyOn(publicClient, "waitForTransactionReceipt").mockImplementation(async (parameters) => {
      await vi.waitUntil(() => getTransactionReceipt.mock.settledResults[0]?.type === "rejected", {
        timeout: 15_000,
        interval: 100,
      });
      return waitForTransactionReceipt(parameters);
    });
    const receipt = await keeper.exaSend(
      { name: "test transfer", op: "test.transfer" },
      { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
    );

    expect(receipt?.status).toBe("success");
    expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ details: "nonce too low" }), {
      level: "error",
    });
  });

  it("captures invalid input errors on first send", async () => {
    const invalid = new InvalidInputRpcError(
      new RpcRequestError({ body: {}, url: "", error: { code: -32_000, message: "nonce too low" } }),
    );
    const waitForTransactionReceipt = publicClient.waitForTransactionReceipt;
    vi.spyOn(publicClient, "waitForTransactionReceipt").mockImplementation((parameters) =>
      waitForTransactionReceipt({ ...parameters, checkReplacement: false, pollingInterval: 10, retryDelay: 10 }),
    );
    const sendRawTransaction = vi.spyOn(publicClient, "sendRawTransaction").mockRejectedValueOnce(invalid);
    const receipt = await keeper.exaSend(
      { name: "test transfer", op: "test.transfer" },
      { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
    );

    expect(receipt?.status).toBe("success");
    expect(captureException).toHaveBeenCalledWith(invalid, { level: "error" });
    expect(sendRawTransaction.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it.each([
    ["cancelled", 0n],
    ["replaced", 1n],
  ] as const)("throws when %s by another transaction", async (reason, value) => {
    const { nonce, onHash, replaced } = await replace(() => ({ to: walletClient.account.address, value }));
    const onReceipt = vi.fn<() => void>();
    const hashes: Hex[] = [];
    const contexts: unknown[] = [];
    vi.mocked(captureException).mockImplementation(() => {
      contexts.push(getCurrentScope().getScopeData().contexts.tx);
      return "";
    });
    onTestFinished(() => {
      vi.mocked(captureException).mockRestore();
    });

    await expect(
      keeper.exaSend(
        { name: "test transfer", op: "test.transfer" },
        { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
        {
          onHash: (hash) => {
            hashes.push(hash);
            return onHash();
          },
          onReceipt,
        },
      ),
    ).rejects.toThrow(`transaction ${reason}`);
    expect(captureException).toHaveBeenLastCalledWith(new Error(`transaction ${reason}`), {
      level: "error",
      fingerprint: ["{{ default }}", "unknown"],
    });
    expect(contexts.at(-1)).toMatchObject({
      request: { to: auditorAddress },
      prepared: { nonce: nonce + 1 },
      hash: hashes[0],
      receipt: await publicClient.getTransactionReceipt({ hash: await replaced.promise }),
    });
    expect(onReceipt).not.toHaveBeenCalled();
  });

  it("returns receipt when repriced", async () => {
    const { default: traceClient } = await vi.importActual<typeof tracing>("../../utils/traceClient");
    const traceTransaction = vi.spyOn(traceClient, "traceTransaction");
    enableTracing();
    const { onHash, replaced } = await replace(({ input, to }) => ({ to, data: input }));
    const onReceipt = vi.fn<() => void>();

    const receipt = await keeper.exaSend(
      { name: "test transfer", op: "test.transfer" },
      { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
      { onHash, onReceipt },
    );

    expect(receipt).toStrictEqual(await publicClient.getTransactionReceipt({ hash: await replaced.promise }));
    expect(receipt?.status).toBe("success");
    expect(onReceipt).toHaveBeenCalledExactlyOnceWith(receipt);
    expect(traceTransaction).toHaveBeenCalledExactlyOnceWith(receipt?.transactionHash);
    await expect(traceTransaction.mock.results[0]?.value).resolves.toMatchObject({ type: "CALL" });
    expect(captureException).not.toHaveBeenCalledWith(new Error("transaction repriced"), expect.anything());
  });

  it("applies data suffix", async () => {
    const call = {
      address: auditorAddress,
      abi: auditorAbi,
      functionName: "enterMarket",
      args: [marketUSDCAddress],
    } as const;
    const receipt = await keeper.exaSend({ name: "test transfer", op: "test.transfer" }, call);

    if (!dataSuffix) throw new Error("missing data suffix");
    if (!receipt) throw new Error("missing receipt");
    await expect(publicClient.getTransaction({ hash: receipt.transactionHash })).resolves.toMatchObject({
      input: concatHex([encodeFunctionData(call), dataSuffix]),
    });
  });

  it("adds headroom to estimated gas with auto fees", async () => {
    const call = {
      address: auditorAddress,
      abi: auditorAbi,
      functionName: "enterMarket",
      args: [marketUSDCAddress],
    } as const;
    if (!dataSuffix) throw new Error("missing data suffix");
    const gas = await publicClient.estimateGas({
      account: keeper.account.address,
      to: auditorAddress,
      data: concatHex([encodeFunctionData(call), dataSuffix]),
    });
    const receipt = await keeper.exaSend({ name: "test transfer", op: "test.transfer" }, call, { fees: "auto" });

    if (!receipt) throw new Error("missing receipt");
    expect(receipt.status).toBe("success");
    await expect(publicClient.getTransaction({ hash: receipt.transactionHash })).resolves.toMatchObject({
      gas: (gas * 6n) / 5n,
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("traces transactions only when enabled", async () => {
    const { default: traceClient } = await vi.importActual<typeof tracing>("../../utils/traceClient");
    const traceTransaction = vi.spyOn(traceClient, "traceTransaction");

    await enterMarket();
    expect(traceTransaction).not.toHaveBeenCalled();

    enableTracing();
    const receipt = await enterMarket();
    expect(traceTransaction).toHaveBeenCalledExactlyOnceWith(receipt?.transactionHash);
  });

  it("fails at once when the node refuses the send for insufficient funds", async () => {
    const unfunded = new InvalidInputRpcError(
      new RpcRequestError({
        body: {},
        url: "",
        error: { code: -32_000, message: "Insufficient funds for gas * price + value" },
      }),
    );
    const receiptWait = vi.spyOn(publicClient, "waitForTransactionReceipt");
    const hardReset = vi.spyOn(nonceManager, "hardReset");
    const sendRawTransaction = vi.spyOn(publicClient, "sendRawTransaction").mockRejectedValueOnce(unfunded);

    await expect(
      keeper.exaSend(
        { name: "test transfer", op: "test.transfer" },
        { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
      ),
    ).rejects.toBe(unfunded);
    await expect(receiptWait.mock.results[0]?.value).rejects.toBe(unfunded);

    expect(sendRawTransaction).toHaveBeenCalledOnce();
    expect(hardReset).toHaveBeenCalledExactlyOnceWith({ address: keeper.account.address, chainId: keeper.chain.id });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(unfunded, {
      level: "error",
      fingerprint: ["{{ default }}", "unknown"],
    });
  });

  it("rebroadcasts sends the node refuses for funds held by pending transactions", async () => {
    const queued = new InvalidInputRpcError(
      new RpcRequestError({
        body: {},
        url: "",
        error: {
          code: -32_000,
          message: "insufficient funds for gas * price + value: balance 2, queued cost 2, tx cost 1, overshot 1",
        },
      }),
    );
    const waitForTransactionReceipt = publicClient.waitForTransactionReceipt;
    vi.spyOn(publicClient, "waitForTransactionReceipt").mockImplementation((parameters) =>
      waitForTransactionReceipt({ ...parameters, checkReplacement: false, pollingInterval: 10, retryDelay: 10 }),
    );
    const getTransactionCount = publicClient.getTransactionCount;
    vi.spyOn(publicClient, "getTransactionCount").mockImplementationOnce(
      async (parameters) => (await getTransactionCount(parameters)) - 1,
    );
    const hardReset = vi.spyOn(nonceManager, "hardReset");
    const sendRawTransaction = vi.spyOn(publicClient, "sendRawTransaction").mockRejectedValueOnce(queued);
    const receipt = await keeper.exaSend(
      { name: "test transfer", op: "test.transfer" },
      { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
    );

    expect(receipt?.status).toBe("success");
    expect(sendRawTransaction.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(hardReset).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(queued, { level: "error" });
  });

  it("rebroadcasts sends the node refuses for funds after the first send", async () => {
    const lost = new HttpRequestError({ body: {}, url: "" });
    const unfunded = new InvalidInputRpcError(
      new RpcRequestError({
        body: {},
        url: "",
        error: { code: -32_000, message: "Insufficient funds for gas * price + value" },
      }),
    );
    const waitForTransactionReceipt = publicClient.waitForTransactionReceipt;
    vi.spyOn(publicClient, "waitForTransactionReceipt").mockImplementation((parameters) =>
      waitForTransactionReceipt({ ...parameters, checkReplacement: false, pollingInterval: 10, retryDelay: 10 }),
    );
    const hardReset = vi.spyOn(nonceManager, "hardReset");
    const sendRawTransaction = vi
      .spyOn(publicClient, "sendRawTransaction")
      .mockRejectedValueOnce(lost)
      .mockRejectedValueOnce(unfunded);
    const receipt = await keeper.exaSend(
      { name: "test transfer", op: "test.transfer" },
      { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
    );

    expect(receipt?.status).toBe("success");
    expect(sendRawTransaction.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(hardReset).not.toHaveBeenCalled();
    expect(vi.mocked(captureException).mock.calls).toStrictEqual([
      [lost, { level: "error" }],
      [unfunded, { level: "error" }],
    ]);
  });

  it("rebroadcasts sends the node refuses for funds when the nonce read fails", async () => {
    const unfunded = new InvalidInputRpcError(
      new RpcRequestError({
        body: {},
        url: "",
        error: { code: -32_000, message: "Insufficient funds for gas * price + value" },
      }),
    );
    const failure = new Error("nonce read");
    const waitForTransactionReceipt = publicClient.waitForTransactionReceipt;
    vi.spyOn(publicClient, "waitForTransactionReceipt").mockImplementation((parameters) =>
      waitForTransactionReceipt({ ...parameters, checkReplacement: false, pollingInterval: 10, retryDelay: 10 }),
    );
    vi.spyOn(publicClient, "getTransactionCount").mockRejectedValueOnce(failure);
    const hardReset = vi.spyOn(nonceManager, "hardReset");
    const sendRawTransaction = vi.spyOn(publicClient, "sendRawTransaction").mockRejectedValueOnce(unfunded);
    const receipt = await keeper.exaSend(
      { name: "test transfer", op: "test.transfer" },
      { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
    );

    expect(receipt?.status).toBe("success");
    expect(sendRawTransaction.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(hardReset).not.toHaveBeenCalled();
    expect(vi.mocked(captureException).mock.calls).toStrictEqual([
      [failure, { level: "error" }],
      [unfunded, { level: "error" }],
    ]);
  });

  it("times out if can't send transaction", async () => {
    const waitForTransactionReceipt = publicClient.waitForTransactionReceipt;
    vi.spyOn(publicClient, "waitForTransactionReceipt").mockImplementation((parameters) =>
      waitForTransactionReceipt({ ...parameters, timeout: 320 }),
    );
    const sendRawTransaction = vi.spyOn(publicClient, "sendRawTransaction");
    sendRawTransaction.mockResolvedValue("0x");
    const onHash = vi.fn<() => void>();

    await expect(
      keeper.exaSend(
        { name: "test transfer", op: "test.transfer" },
        { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
        { onHash },
      ),
    ).rejects.toThrow("Timed out while waiting for transaction");
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ name: "WaitForTransactionReceiptTimeoutError" }),
      expect.objectContaining({ level: "error", fingerprint: ["{{ default }}", "unknown"] }),
    );
    expect(onHash).toHaveBeenCalledOnce();
    expect(sendRawTransaction.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("resets nonce when skipped", async () => {
    const waitForTransactionReceipt = publicClient.waitForTransactionReceipt;
    const hardReset = vi.spyOn(nonceManager, "hardReset");
    const currentNonce = await nonceSource.get({
      address: walletClient.account.address,
      chainId: walletClient.chain.id,
      client: walletClient,
    });
    const getNonce = vi.spyOn(nonceSource, "get");
    getNonce
      .mockResolvedValueOnce(currentNonce)
      .mockResolvedValueOnce(currentNonce + 2)
      .mockResolvedValueOnce(currentNonce + 1);

    const onHash = vi.fn<() => void>();
    await keeper.exaSend(
      { name: "test transfer", op: "test.transfer" },
      { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
      { onHash },
    );

    const blocked = Promise.withResolvers<boolean>();
    const mockWaitForTransactionReceipt = vi
      .spyOn(publicClient, "waitForTransactionReceipt")
      .mockImplementation(async (parameters) => {
        await blocked.promise;
        return waitForTransactionReceipt({ ...parameters, timeout: 320 });
      });

    const blockedHashes: Hex[] = [];
    function onBlockedHash(hash: Hex) {
      if (blockedHashes.push(hash) === 2) blocked.resolve(true);
    }
    const first = keeper.exaSend(
      { name: "test transfer", op: "test.transfer" },
      { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
      { onHash: onBlockedHash },
    );
    await Promise.race([vi.waitUntil(() => blockedHashes.length === 1), first]);
    const second = keeper.exaSend(
      { name: "test transfer", op: "test.transfer" },
      { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
      { onHash: onBlockedHash },
    );
    const sendBlocked = await Promise.allSettled(
      [first, second].map((send) => send.finally(() => blocked.resolve(true))),
    );

    expect(sendBlocked).toMatchObject(
      sendBlocked.map(() => ({ status: "rejected", reason: { name: "WaitForTransactionReceiptTimeoutError" } })),
    );

    mockWaitForTransactionReceipt.mockRestore();
    await keeper.exaSend(
      { name: "test transfer", op: "test.transfer" },
      { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
      { onHash },
    );

    expect(hardReset).toHaveBeenCalledWith({
      address: keeper.account.address,
      chainId: keeper.chain.id,
    });
    await expect(
      Promise.all(blockedHashes.map((hash) => publicClient.waitForTransactionReceipt({ hash }))),
    ).resolves.toMatchObject(blockedHashes.map(() => ({ status: "success" })));
  });

  it("resets nonce with 100 transactions blocked", async () => {
    const waitForTransactionReceipt = publicClient.waitForTransactionReceipt;
    const hardReset = vi.spyOn(nonceManager, "hardReset");
    const currentNonce = await nonceSource.get({
      address: walletClient.account.address,
      chainId: walletClient.chain.id,
      client: walletClient,
    });

    const getNonce = vi.spyOn(nonceSource, "get");
    [currentNonce, currentNonce + 2, currentNonce + 1].map((nonce) => getNonce.mockResolvedValueOnce(nonce));
    const hashes: Hex[] = [];

    await keeper.exaSend(
      { name: "test transfer", op: "test.transfer" },
      { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
      { onHash: (hash) => hashes.push(hash) },
    );

    const blocked = Promise.withResolvers<boolean>();
    const mockWaitForTransactionReceipt = vi
      .spyOn(publicClient, "waitForTransactionReceipt")
      .mockImplementation(async (parameters) => {
        await blocked.promise;
        return waitForTransactionReceipt({ ...parameters, timeout: 320 });
      });
    const blockedHashes: Hex[] = [];
    function onBlockedHash(hash: Hex) {
      hashes.push(hash);
      if (blockedHashes.push(hash) === 100) blocked.resolve(true);
    }

    const first = keeper.exaSend(
      { name: "test transfer 0", op: "test.transfer[0]" },
      { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
      { onHash: onBlockedHash },
    );
    await setImmediate();
    const second = keeper.exaSend(
      { name: "test transfer 1", op: "test.transfer[1]" },
      { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
      { onHash: onBlockedHash },
    );
    await setImmediate();
    const sendBlocked = await Promise.allSettled(
      [
        first,
        second,
        ...Array.from({ length: 98 }, (_, index) =>
          keeper.exaSend(
            { name: `test transfer ${index + 2}`, op: `test.transfer[${index + 2}]` },
            { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
            { onHash: onBlockedHash },
          ),
        ),
      ].map((send) => send.finally(() => blocked.resolve(true))),
    );

    expect(sendBlocked).toMatchObject(
      sendBlocked.map(() => ({
        status: "rejected",
        reason: { name: "WaitForTransactionReceiptTimeoutError" },
      })),
    );

    mockWaitForTransactionReceipt.mockRestore();

    await keeper.exaSend(
      { name: "test transfer", op: "test.transfer" },
      { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
      { onHash: (hash) => hashes.push(hash) },
    );

    await vi.waitUntil(
      async () =>
        (await nonceSource.get({
          address: walletClient.account.address,
          chainId: walletClient.chain.id,
          client: walletClient,
        })) ===
        currentNonce + 102,
    );

    await Promise.allSettled(
      Array.from({ length: 20 }, (_, index) =>
        keeper.exaSend(
          { name: `test transfer ${index}`, op: `test.transfer[${index}]` },
          { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
          { onHash: (hash) => hashes.push(hash) },
        ),
      ),
    );

    expect(hardReset).toHaveBeenCalledWith({ address: keeper.account.address, chainId: keeper.chain.id });
    await expect(Promise.all(hashes.map((hash) => waitForTransactionReceipt({ hash })))).resolves.toMatchObject(
      hashes.map(() => ({ status: "success" })),
    );
  });
});

describe("user identity", () => {
  it("captures sentry user and tx context when account attribute is valid address", async () => {
    const account = auditorAddress;
    await expect(failSend({ account })).rejects.toThrow("operational failure");
    expect(captured).toStrictEqual([
      {
        user: { id: account },
        tx: {
          call: { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
        },
      },
    ]);
  });

  it("captures without sentry user when account attribute is missing", async () => {
    await expect(failSend()).rejects.toThrow("operational failure");
    expect(captured).toStrictEqual([
      {
        user: {},
        tx: {
          call: { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
        },
      },
    ]);
  });

  it("captures without sentry user when account attribute is invalid", async () => {
    await expect(failSend({ account: "0xInvalid" })).rejects.toThrow("operational failure");
    expect(captured).toStrictEqual([
      {
        user: {},
        tx: {
          call: { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
        },
      },
    ]);
  });

  const captured: { tx: unknown; user: unknown }[] = [];

  beforeEach(() => {
    captured.length = 0;
    vi.mocked(captureException).mockImplementationOnce(() => {
      const { contexts, user } = getCurrentScope().getScopeData();
      captured.push({ user, tx: contexts.tx });
      return "";
    });
  });
});

describe("level option", () => {
  it("defaults to error", async () => {
    vi.spyOn(publicClient, "simulateContract").mockImplementationOnce(() => {
      throw new Error("operational failure");
    });
    await expect(
      keeper.exaSend(
        { name: "test transfer", op: "test.transfer" },
        { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
      ),
    ).rejects.toThrow("operational failure");
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: "operational failure" }),
      expect.objectContaining({ level: "error" }),
    );
  });

  it("captures with static warning level", async () => {
    vi.spyOn(publicClient, "simulateContract").mockImplementationOnce(() => {
      throw new Error("test warning");
    });
    await expect(
      keeper.exaSend(
        { name: "test transfer", op: "test.transfer" },
        { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
        { level: "warning" },
      ),
    ).rejects.toThrow("test warning");
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: "test warning" }),
      expect.objectContaining({ level: "warning" }),
    );
  });

  it("suppresses capture with false", async () => {
    vi.spyOn(publicClient, "simulateContract").mockImplementationOnce(() => {
      throw new Error("suppressed");
    });
    await expect(
      keeper.exaSend(
        { name: "test transfer", op: "test.transfer" },
        { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
        { level: false },
      ),
    ).rejects.toThrow("suppressed");
    expect(captureException).not.toHaveBeenCalled();
  });

  it("calls level function with reason and error", async () => {
    const contractError = getContractError(
      new RawContractError({ data: encodeErrorResult({ abi: auditorAbi, errorName: "InsufficientShortfall" }) }),
      { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
    );
    vi.spyOn(publicClient, "simulateContract").mockImplementationOnce(() => {
      throw contractError; // eslint-disable-line @typescript-eslint/only-throw-error -- returns error
    });
    const levelFunction = vi
      .fn<(reason: string, error: unknown) => "error" | "warning" | false>()
      .mockReturnValue("warning");
    await expect(
      keeper.exaSend(
        { name: "test transfer", op: "test.transfer" },
        { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
        { level: levelFunction },
      ),
    ).rejects.toThrow();
    expect(levelFunction).toHaveBeenCalledWith(expect.stringContaining("InsufficientShortfall"), contractError);
    expect(captureException).toHaveBeenCalledWith(contractError, expect.objectContaining({ level: "warning" }));
  });

  it("suppresses capture when level function returns false", async () => {
    vi.spyOn(publicClient, "simulateContract").mockImplementationOnce(() => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- returns error
      throw getContractError(
        new RawContractError({ data: encodeErrorResult({ abi: auditorAbi, errorName: "InsufficientShortfall" }) }),
        { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
      );
    });
    await expect(
      keeper.exaSend(
        { name: "test transfer", op: "test.transfer" },
        { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
        { level: () => false },
      ),
    ).rejects.toThrow();
    expect(captureException).not.toHaveBeenCalled();
  });
});

describe("trace transaction retry", () => {
  it("retries on ResourceNotFoundRpcError", async () => {
    const { default: traceClient } = await import("../../utils/traceClient");
    const traceTransaction = vi.spyOn(traceClient, "traceTransaction");
    traceTransaction
      .mockRejectedValueOnce(new ResourceNotFoundRpcError(new HttpRequestError({ body: {}, url: "" })))
      .mockResolvedValueOnce({
        from: "0x",
        gas: "0x0",
        gasUsed: "0x0",
        input: "0x",
        output: "0x",
        to: "0x",
        type: "CALL",
      });
    const receipt = await keeper.exaSend(
      { name: "test transfer", op: "test.transfer" },
      { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
    );

    expect(receipt?.status).toBe("success");
    expect(traceTransaction).toHaveBeenCalledTimes(2);
  });

  it("retries on InvalidInputRpcError", async () => {
    const { default: traceClient } = await import("../../utils/traceClient");
    const traceTransaction = vi.spyOn(traceClient, "traceTransaction");
    traceTransaction
      .mockRejectedValueOnce(new InvalidInputRpcError(new HttpRequestError({ body: {}, url: "" })))
      .mockResolvedValueOnce({
        from: "0x",
        gas: "0x0",
        gasUsed: "0x0",
        input: "0x",
        output: "0x",
        to: "0x",
        type: "CALL",
      });
    const receipt = await keeper.exaSend(
      { name: "test transfer", op: "test.transfer" },
      { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
    );

    expect(receipt?.status).toBe("success");
    expect(traceTransaction).toHaveBeenCalledTimes(2);
  });

  it("captures exception when trace fails with non-retryable error", async () => {
    const { default: traceClient } = await import("../../utils/traceClient");
    const traceTransaction = vi.spyOn(traceClient, "traceTransaction");
    traceTransaction.mockRejectedValue(new Error("debug_traceTransaction unavailable"));
    const receipt = await keeper.exaSend(
      { name: "test transfer", op: "test.transfer" },
      { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
    );

    expect(receipt?.status).toBe("success");
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: "debug_traceTransaction unavailable" }),
      expect.objectContaining({ level: "error" }),
    );
  });
});

vi.mock("@sentry/node", { spy: true });
vi.mock("@google-cloud/kms", () => ({
  KeyManagementServiceClient: class {
    constructor() {
      mocks.instances.push(this);
    }

    close = mocks.close;
    getProjectId = mocks.getProjectId;
  },
}));
vi.mock("@valora/viem-account-hsm-gcp", () => ({ gcpHsmToAccount: mocks.gcpHsmToAccount }));
vi.mock("@exactly/common/attribution", () => ({ dataSuffix: "0xdeadbeef" }));
vi.mock("node:timers/promises", async (importOriginal) => {
  const original = await importOriginal<typeof timers>();
  return { ...original, setTimeout: (...arguments_: unknown[]) => original.setTimeout(150, ...arguments_.slice(1)) };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function enterMarket() {
  return keeper.exaSend(
    { name: "test transfer", op: "test.transfer" },
    { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
  );
}

async function replace(
  build: (transaction: Awaited<ReturnType<typeof publicClient.getTransaction>>) => {
    data?: Hex;
    to: Hex | null;
    value?: bigint;
  },
) {
  const { address } = walletClient.account;
  const nonce = await nonceSource.get({ address, chainId: walletClient.chain.id, client: walletClient });
  vi.spyOn(nonceSource, "get").mockResolvedValueOnce(nonce + 1);
  const fetched = Promise.withResolvers<Awaited<ReturnType<typeof publicClient.getTransaction>>>();
  const sendRawTransaction = publicClient.sendRawTransaction;
  const sent = Promise.withResolvers<null>();
  vi.spyOn(publicClient, "sendRawTransaction").mockImplementation(async (parameters) => {
    const hash = await sendRawTransaction(parameters);
    sent.resolve(null);
    return hash;
  });
  const client = {
    ...publicClient,
    getTransaction: async (query: Parameters<typeof publicClient.getTransaction>[0]) => {
      const transaction = await publicClient.getTransaction(query);
      fetched.resolve(transaction);
      return transaction;
    },
  };
  vi.spyOn(publicClient, "waitForTransactionReceipt").mockImplementation((parameters) =>
    waitForReceipt(client, { ...parameters, pollingInterval: 10, retryDelay: 10 }),
  );
  const replaced = Promise.withResolvers<Hex>();
  async function onHash() {
    await sent.promise;
    await anvilClient.mine({ blocks: 1 });
    const { to, ...rest } = build(await fetched.promise);
    const hash = await walletClient.sendTransaction({
      ...rest,
      to: to ?? undefined,
      nonce: nonce + 1,
      gas: 5_000_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 2_000_000n,
    });
    await publicClient.waitForTransactionReceipt({ hash: await walletClient.sendTransaction({ to: address, nonce }) });
    await publicClient.waitForTransactionReceipt({ hash });
    replaced.resolve(hash);
  }
  return { nonce, onHash, replaced };
}

function failSend(attributes?: Record<string, string>) {
  vi.spyOn(publicClient, "simulateContract").mockImplementationOnce(() => {
    throw new Error("operational failure");
  });
  return keeper.exaSend(
    { name: "test transfer", op: "test.transfer", attributes },
    { address: auditorAddress, abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] },
  );
}
