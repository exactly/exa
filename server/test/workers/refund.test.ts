import sendPushNotification from "../mocks/onesignal";
import "../mocks/sardine";
import "../mocks/segment";
import "../mocks/sentry";

import { captureException, continueTrace, setUser, spanToTraceHeader, startSpan, withScope } from "@sentry/node";
import { Queue, QueueEvents } from "bullmq";
import { eq } from "drizzle-orm";
import { env } from "node:process";
import { v5 } from "uuid";
import { nonEmpty, parse, pipe, string } from "valibot";
import {
  concat,
  ContractFunctionExecutionError,
  createTestClient,
  encodeAbiParameters,
  encodeFunctionData,
  http,
  keccak256,
  padHex,
  parseAbi,
  parseAbiParameters,
  publicActions,
  toFunctionSelector,
  toHex,
  zeroHash,
  type Chain,
  type Hex,
  type LocalAccount,
  type TransactionReceipt,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { moonbeamDev, optimismSepolia } from "viem/chains";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import chain, {
  chains,
  exaAccountFactoryAddress,
  refunderAbi,
  refunderAddress,
  simple7702AccountAddress,
  usdcAddress,
} from "@exactly/common/generated/chain";
import { Address, type Hash } from "@exactly/common/validation";

import database, { cards, credentials, transactions } from "../../database";
import t, { f } from "../../i18n";
import createOnesignal from "../../utils/onesignal";
import createPanda, { signIssuerOp } from "../../utils/panda";
import redis, { bullmq } from "../../utils/redis";
import createSardine from "../../utils/sardine";
import createSegment from "../../utils/segment";
import ServiceError from "../../utils/ServiceError";
import createRefund from "../../workers/refund/queue";
import refundWorker from "../../workers/refund/worker";
import { connect } from "../../workers/worker";
import anvilClient from "../anvilClient";
import { finished, tip } from "../redis";

import type * as L from "../../utils/liquidity";
import type * as P from "../../utils/panda";
import type * as W from "../../utils/wallet";
import type * as H from "../../workers/hook/queue";
import type createHook from "../../workers/hook/queue";
import type { Job as Refund } from "../../workers/refund/job";
import type * as C from "@exactly/common/generated/chain";
import type * as sentry from "@sentry/node";
import type { JobsOptions } from "bullmq";

const account = parse(Address, padHex("0xb0b", { size: 20 }));
const salt = Array.from({ length: 32 }, (_, index) => index);
const issuer = privateKeyToAccount(padHex("0x420"));
const refunder = privateKeyToAccount(padHex("0xfee"));
const pandaAddress = parse(Address, "0x54d02DcB38B76A67dC9368D8457D1F384B865c70");
const collateral = parse(Address, padHex("0xc011a7", { size: 20 }));
const usdc = parse(Address, "0x29684075a3C86ea11D9964BcAf0F956e801396bD");
const panda = createPanda({ key: "panda", url: "https://panda.test" }, { key: "base", url: "https://base.panda.test" });
const store = "0x600160005500";
const adminNonce: Hex = `0x60003560e01c63${toFunctionSelector("adminNonce()").slice(2)}14601357600080fd5b600760005260206000f3`;
const anvil2 = createTestClient({ chain: moonbeamDev, mode: "anvil", transport: http() }).extend(publicActions);
const sardineConfig = { key: "sardine", url: "https://sardine.test" };
const redisUrl = parse(pipe(string(), nonEmpty()), env.REDIS_URL);
const onesignal = createOnesignal('{"2f79a35c-8b11-4725-84d8-fc096f3f216e":"onesignal"}');
const sardine = createSardine(sardineConfig.key, sardineConfig.url);
const segment = createSegment("segment");
const refund = createRefund(redis);
const queue = new Queue<Refund, void, "refund">("refund", { connection: bullmq });
const events = new QueueEvents("refund", { connection: bullmq, lastEventId: await tip(bullmq, queue) });
const webhooks = new Map<string, unknown>();
const own = new Set<string>();
const traces = new Set<string>();
let recorded: { parameters: Parameters<typeof captureException>; trace?: string }[] = [];
const hook = vi.hoisted(() => ({ enqueue: vi.fn<ReturnType<typeof createHook>["enqueue"]>().mockResolvedValue() }));
const refresh = vi.hoisted(() => vi.fn<typeof L.refresh>());
const slot = keccak256(
  encodeAbiParameters(
    [{ type: "address" }, { type: "bytes32" }],
    [
      refunder.address,
      keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [keccak256(toHex("KEEPER_ROLE")), 0n])),
    ],
  ),
);

let worker: ReturnType<typeof refundWorker>;
let connection: ReturnType<typeof connect>;
let deployedRefunder: Hex;

afterAll(async () => {
  await Promise.all([queue.close(), events.close(), refund.close(), segment.close()]);
  await database.$client.end();
});

describe("refund queue", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("publishes refund jobs", async () => {
    await refund.enqueue({ account, amount: 1000, signature: "0x1234", timestamp: 1_700_000_000 }, "wh-queue");

    const job = await queue.getJob("wh-queue");
    if (!job) throw new Error("job not found");

    expect(job.id).toBe("wh-queue");
    expect(job.name).toBe("refund");
    expect(job.data).toStrictEqual({
      account,
      amount: 1000,
      signature: "0x1234",
      timestamp: 1_700_000_000,
      sentryBaggage: expect.any(String) as string,
      sentryTrace: expect.any(String) as string,
    });
    expect(job.opts).toStrictEqual({
      attempts: 3,
      backoff: { type: "exponential", delay: 1000 },
      jobId: "wh-queue",
      removeOnComplete: true,
      removeOnFail: true,
    });
    await expect(job.getState()).resolves.toBe("waiting");
    expect(startSpan).toHaveBeenCalledWith(
      expect.objectContaining({ name: "refund", op: "queue.publish" }),
      expect.any(Function),
    );
    expect(captureException).not.toHaveBeenCalled();
    await job.remove();
  });

  it("uses more attempts on mainnet", async () => {
    vi.resetModules();
    vi.doMock("@exactly/common/generated/chain", async (importOriginal) => {
      const original = await importOriginal<typeof C>();
      return { ...original, default: { ...original.default, testnet: false } };
    });

    try {
      const { attempts } = await import("../../workers/refund/job");

      expect(attempts).toBe(20);
    } finally {
      vi.doUnmock("@exactly/common/generated/chain");
      vi.resetModules();
    }
  });

  it("propagates queue failures", async () => {
    const error = new Error("queue error");
    vi.spyOn(Queue.prototype, "add").mockRejectedValueOnce(error);

    const result = refund.enqueue(
      { account, amount: 1000, signature: "0x1234", timestamp: 1_700_000_000 },
      "wh-queue-failure",
    );

    await expect(result).rejects.toThrow(error);
    await expect(queue.getJob("wh-queue-failure")).resolves.toBeUndefined();
    expect(captureException).not.toHaveBeenCalled();
  });
});

describe("refund worker", () => {
  beforeAll(async () => {
    const code = await anvilClient.getCode({ address: refunderAddress });
    if (!code) throw new Error("refunder not deployed");
    deployedRefunder = code;
    await Promise.all([
      anvilClient.setBalance({ address: refunder.address, value: 10n ** 24n }),
      anvilClient.setCode({ address: refunder.address, bytecode: "0x" }),
      anvilClient.setCode({ address: pandaAddress, bytecode: store }),
      anvilClient.setCode({ address: collateral, bytecode: adminNonce }),
      anvilClient.setCode({ address: refunderAddress, bytecode: deployedRefunder }),
      anvilClient.setStorageAt({ address: refunderAddress, index: slot, value: padHex("0x1", { size: 32 }) }),
      database.transaction(async (tx) => {
        await tx
          .insert(credentials)
          .values([{ id: "refund-cred", publicKey: new Uint8Array(), account, factory: exaAccountFactoryAddress }]);
        await tx
          .insert(cards)
          .values([{ id: "refund-card", credentialId: "refund-cred", tenant: "OP", lastFour: "1234" }]);
      }),
    ]);
    connection = connect(redisUrl);
    worker = refundWorker({
      bullmq: connection,
      database,
      onesignal,
      panda,
      refunder,
      sardine,
      segment,
    });
    await worker.ready;
    await anvilClient.setCode({ address: refunderAddress, bytecode: store });
  });

  afterAll(async () => {
    await worker.close();
    await worker.close();
    await connection.quit();
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    mocks.exaSend.mockReset().mockResolvedValue(null);
    await Promise.all([
      anvilClient.setStorageAt({ address: pandaAddress, index: 0, value: padHex("0x0", { size: 32 }) }),
      anvilClient.setStorageAt({ address: refunderAddress, index: 0, value: padHex("0x0", { size: 32 }) }),
    ]);
    webhooks.clear();
    mocks.getWebhook.mockReset().mockImplementation(lookup);
    mocks.getUser.mockReset().mockResolvedValue(user);
    mocks.getContracts.mockReset().mockResolvedValue([
      { chainId: optimismSepolia.id, contractVersion: 2, controllerAddress: account, proxyAddress: collateral },
      { chainId: chain.id, contractVersion: 1, controllerAddress: account, proxyAddress: collateral },
      { chainId: chain.id, contractVersion: 2, controllerAddress: pandaAddress, proxyAddress: collateral },
    ]);
    mocks.getWithdrawal.mockReset().mockImplementation((amount) =>
      Promise.resolve({
        parameters: [collateral, usdc, String(amount * 10_000), refunderAddress, 1_700_000_000, salt, "0x1234"],
      }),
    );
    vi.clearAllMocks();
    own.clear();
    traces.clear();
    recorded = [];
    const {
      captureException: capture,
      getActiveSpan,
      spanToJSON,
    } = await vi.importActual<typeof sentry>("@sentry/node");
    vi.mocked(captureException).mockImplementation((...parameters) => {
      const span = getActiveSpan();
      recorded.push({ parameters, trace: span && spanToJSON(span).trace_id });
      return capture(...parameters);
    });
  });

  it("delegates the refunder on startup when needed", async () => {
    await expect(anvilClient.getDelegation({ address: refunder.address })).resolves.toBe(simple7702AccountAddress);
  });

  it("keeps an existing delegation", async () => {
    const nonce = await anvilClient.getTransactionCount({ address: refunder.address });
    await anvilClient.setCode({ address: refunderAddress, bytecode: deployedRefunder });
    const dedicated = connect(redisUrl);
    const created = refundWorker({
      bullmq: dedicated,
      database,
      onesignal,
      panda,
      refunder,
      sardine,
      segment,
    });

    try {
      await created.ready;

      await expect(anvilClient.getDelegation({ address: refunder.address })).resolves.toBe(simple7702AccountAddress);
      await expect(anvilClient.getTransactionCount({ address: refunder.address })).resolves.toBe(nonce);
    } finally {
      await anvilClient.setCode({ address: refunderAddress, bytecode: store });
      await created.close();
      await dedicated.quit();
    }
  });

  it("rejects startup without the keeper role", async () => {
    await Promise.all([
      anvilClient.setCode({ address: refunderAddress, bytecode: deployedRefunder }),
      anvilClient.setStorageAt({ address: refunderAddress, index: slot, value: padHex("0x0", { size: 32 }) }),
    ]);
    const dedicated = connect(redisUrl);
    const created = refundWorker({
      bullmq: dedicated,
      database,
      onesignal,
      panda,
      refunder,
      sardine,
      segment,
    });

    try {
      await Promise.all([
        created.queue.waitUntilReady(),
        expect(created.ready).rejects.toThrow("refunder is not keeper"),
      ]);
    } finally {
      await Promise.all([
        anvilClient.setCode({ address: refunderAddress, bytecode: store }),
        anvilClient.setStorageAt({ address: refunderAddress, index: slot, value: padHex("0x1", { size: 32 }) }),
      ]);
      await created.close();
      await dedicated.quit();
    }
  });

  it("withdraws and refunds atomically", async () => {
    const requestBody = webhook("wh-authorized", { amount: 500, authorizedAmount: 1500, status: "pending" });
    const track = vi.spyOn(segment, "track").mockReturnValue();
    const feedback = vi.spyOn(sardine, "feedback");
    const observer = redis.duplicate();
    onTestFinished(() => observer.quit().then(() => undefined));
    const published = vi.fn<(message: unknown) => void>();
    observer.on("message", (_, message) => {
      const event = JSON.parse(message) as { account: string };
      if (event.account === account) published(event);
    });
    await observer.subscribe("card");

    await jobFinished("wh-authorized");
    const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, "wh-authorized") });

    expect(mocks.getWebhook.mock.calls.filter(([id]) => own.has(id))).toStrictEqual([["wh-authorized"]]);
    expect(mocks.getUser).toHaveBeenCalledExactlyOnceWith("user");
    expect(mocks.getWithdrawal).toHaveBeenCalledExactlyOnceWith(
      1000,
      refunderAddress,
      refunder.address,
      chain.id,
      usdc,
    );
    expect(mocks.getContracts).toHaveBeenCalledExactlyOnceWith();
    expect(mocks.exaSend).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: "panda.refund", op: "panda.refund", attributes: { account } }),
      expect.objectContaining({
        address: refunder.address,
        args: [
          [
            { data: await withdrawal(10_000_000n), target: pandaAddress, value: 0n },
            {
              data: encodeFunctionData({
                abi: refunderAbi,
                args: [account, 10_000_000n, 1_700_000_000n, "0x1234"],
                functionName: "refund",
              }),
              target: refunderAddress,
              value: 0n,
            },
          ],
        ],
        functionName: "executeBatch",
      }),
      {
        ignore: expect.any(Function) as (reason: string) => boolean,
        level: false,
        onHash: expect.any(Function) as (hash: Hash) => Promise<unknown>,
        onReceipt: expect.any(Function) as (receipt: TransactionReceipt) => Promise<unknown>,
      },
    );
    await expect(anvilClient.getStorageAt({ address: pandaAddress, slot: padHex("0x0", { size: 32 }) })).resolves.toBe(
      padHex("0x1", { size: 32 }),
    );
    await expect(
      anvilClient.getStorageAt({ address: refunderAddress, slot: padHex("0x0", { size: 32 }) }),
    ).resolves.toBe(padHex("0x1", { size: 32 }));
    expect(transaction).toStrictEqual({
      id: "wh-authorized",
      cardId: "refund-card",
      credentialId: null,
      hashes: [expect.stringMatching(/^0x[0-9a-f]{64}$/) as string],
      payload: {
        type: "panda",
        bodies: [{ ...requestBody, refunded: "10000000", createdAt: "2026-01-01T00:00:01.000Z", chainId: chain.id }],
      },
    });
    expect(hook.enqueue).toHaveBeenCalledExactlyOnceWith(
      {
        account,
        receipt: {
          blockNumber: expect.any(Number) as number,
          chainId: chain.id,
          transactionHash: transaction?.hashes[0],
        },
        tenant: "OP",
      },
      "wh-authorized",
    );
    const block = String(hook.enqueue.mock.calls[0]?.[0].receipt?.blockNumber);
    await vi.waitFor(() => expect(published).toHaveBeenCalledExactlyOnceWith({ account, block, chainId: chain.id }));
    expect(sendPushNotification).toHaveBeenCalledExactlyOnceWith({
      userId: account,
      headings: t("Refund processed"),
      contents: t("{{refundAmount}} USDC from {{merchantName}} have been refunded to your account", {
        refundAmount: f(10),
        merchantName: "merchant",
      }),
      idempotencyKey: v5("https://exact.ly/refund/wh-authorized", v5.URL),
    });
    expect(track).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        userId: account,
        event: "TransactionRefund",
        properties: {
          cardId: "refund-card",
          id: "wh-authorized",
          type: "partial",
          source: null,
          usdAmount: 10,
          merchant: { name: "merchant", category: undefined, city: undefined, country: "AR" },
        } as unknown,
      }),
    );
    expect(feedback).toHaveBeenCalledExactlyOnceWith({
      kind: "issuing",
      customer: { id: "refund-cred" },
      transaction: { id: "wh-authorized", amount: 5 },
      feedback: { type: "settlement", status: "settled" },
    });
    expect(startSpan).toHaveBeenCalledWith(
      expect.objectContaining({ forceTransaction: true, name: "refund worker" }),
      expect.any(Function),
    );
    expect(startSpan).toHaveBeenCalledWith(
      expect.objectContaining({ name: "refund", op: "queue.process" }),
      expect.any(Function),
    );
    expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
    expect(refresh).toHaveBeenCalledExactlyOnceWith(database, connection, account, [chain.id], { holder: "user" });
    expect(captures()).toStrictEqual([]);
  });

  it("appends overlapping attempts once", async () => {
    const timestamps = [1_700_000_001, 1_700_000_002];
    const existing = { ...webhook("wh-overlap", { amount: 300, status: "pending" }, "created"), createdAt: "x" };
    const attempts = timestamps.map((timestamp, index) => {
      const requestBody = webhook(`wh-overlap-${index}`, { amount: 500, authorizedAmount: 1500 });
      requestBody.body.id = "wh-overlap";
      return {
        timestamp,
        body: { ...requestBody, refunded: "10000000", createdAt: "2026-01-01T00:00:01.000Z", chainId: chain.id },
      };
    });
    await database
      .insert(transactions)
      .values([
        { id: "wh-overlap", cardId: "refund-card", hashes: [zeroHash], payload: { bodies: [existing], type: "panda" } },
      ]);
    const track = vi.spyOn(segment, "track").mockReturnValue();
    const feedback = vi.spyOn(sardine, "feedback");
    const pending: (() => unknown)[] = [];
    mocks.exaSend.mockImplementation(async (_, call, options) => {
      const data = JSON.stringify(call, (_key, value: unknown) => (typeof value === "bigint" ? String(value) : value));
      const hash = timestampHash(timestamps.find((timestamp) => data.includes(timestampHash(timestamp).slice(2))) ?? 0);
      pending.push(() => options?.onHash?.(hash));
      if (pending.length === attempts.length) await Promise.all([...pending, ...pending].map((append) => append()));
      return null;
    });

    await Promise.all(
      attempts.map(({ timestamp }, index) => jobFinished(`wh-overlap-${index}`, undefined, { timestamp })),
    );
    const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, "wh-overlap") });
    const [, sent, ...rest] = transaction?.hashes ?? [];
    const bodies = new Map<string | undefined, unknown>([
      [zeroHash, existing],
      [sent, attempts[0]?.body],
      ...attempts.map(({ timestamp, body }) => [timestampHash(timestamp), body] as const),
      [rest.at(-1), attempts[1]?.body],
    ]);

    expect(captures()).toStrictEqual([]);
    expect(sendPushNotification).toHaveBeenCalledTimes(2);
    for (const call of [1, 2]) {
      expect(sendPushNotification).toHaveBeenNthCalledWith(call, {
        userId: account,
        headings: t("Refund processed"),
        contents: t("{{refundAmount}} USDC from {{merchantName}} have been refunded to your account", {
          refundAmount: f(10),
          merchantName: "merchant",
        }),
        idempotencyKey: expect.any(String) as string,
      });
      expect(track).toHaveBeenNthCalledWith(
        call,
        expect.objectContaining({
          userId: account,
          event: "TransactionRefund",
          properties: {
            cardId: "refund-card",
            id: "wh-overlap",
            type: "partial",
            source: null,
            usdAmount: 10,
            merchant: { name: "merchant", category: undefined, city: undefined, country: "AR" },
          } as unknown,
        }),
      );
      expect(feedback).toHaveBeenNthCalledWith(call, {
        kind: "issuing",
        customer: { id: "refund-cred" },
        transaction: { id: "wh-overlap", amount: 5 },
        feedback: { type: "settlement", status: "settled" },
      });
    }
    expect(sendPushNotification.mock.calls.map(([{ idempotencyKey }]) => idempotencyKey).toSorted()).toStrictEqual(
      ["wh-overlap-0", "wh-overlap-1"].map((id) => v5(`https://exact.ly/refund/${id}`, v5.URL)).toSorted(),
    );
    expect(track).toHaveBeenCalledTimes(2);
    expect(feedback).toHaveBeenCalledTimes(2);
    expect(transaction?.hashes).toHaveLength(5);
    expect(transaction?.hashes.slice(2, 4).toSorted()).toStrictEqual(
      timestamps.map((timestamp) => timestampHash(timestamp)),
    );
    expect(transaction).toStrictEqual({
      id: "wh-overlap",
      cardId: "refund-card",
      credentialId: null,
      hashes: transaction?.hashes,
      payload: { type: "panda", bodies: transaction?.hashes.map((hash) => bodies.get(hash)) },
    });
  });

  it("fails when the transaction belongs to another card", async () => {
    await database
      .insert(cards)
      .values([{ id: "other-refund-card", credentialId: "refund-cred", tenant: "OP", lastFour: "4321" }]);
    await database
      .insert(transactions)
      .values([
        { id: "wh-mismatch", cardId: "other-refund-card", hashes: [zeroHash], payload: { bodies: [], type: "panda" } },
      ]);
    webhook("wh-mismatch", { amount: 500, authorizedAmount: 1500 });
    let failure: unknown;
    mocks.exaSend.mockImplementationOnce(async (_, __, options) => {
      failure = await Promise.resolve(options?.onHash?.(padHex("0xb1", { size: 32 }))).catch((error: unknown) => error);
      return null;
    });

    await jobFinished("wh-mismatch");

    expect(captures()).toStrictEqual([
      [
        new Error("transaction card mismatch"),
        {
          level: "error",
        },
      ],
    ]);
    expect(failure).toStrictEqual(new Error("transaction card mismatch"));
    await expect(
      database.query.transactions.findFirst({ where: eq(transactions.id, "wh-mismatch") }),
    ).resolves.toStrictEqual({
      id: "wh-mismatch",
      cardId: "other-refund-card",
      credentialId: null,
      hashes: [zeroHash],
      payload: { bodies: [], type: "panda" },
    });
  });

  it("refunds reversed authorization updates", async () => {
    await database
      .insert(transactions)
      .values([
        { id: "wh-reversed", cardId: "refund-card", hashes: [zeroHash], payload: { bodies: [], type: "panda" } },
      ]);
    const requestBody = webhook("wh-reversed", { authorizationUpdateAmount: -2000, status: "reversed" }, "updated");
    const track = vi.spyOn(segment, "track").mockReturnValue();
    const feedback = vi.spyOn(sardine, "feedback");

    await jobFinished("wh-reversed", undefined, { amount: 20_000_000 });

    expect(mocks.getWithdrawal).toHaveBeenCalledExactlyOnceWith(
      2000,
      refunderAddress,
      refunder.address,
      chain.id,
      usdc,
    );
    expect(mocks.exaSend).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({
        args: [
          [
            expect.objectContaining({ data: await withdrawal(20_000_000n) }),
            expect.objectContaining({
              data: encodeFunctionData({
                abi: refunderAbi,
                args: [account, 20_000_000n, 1_700_000_000n, "0x1234"],
                functionName: "refund",
              }),
            }),
          ],
        ],
      }),
      expect.anything(),
    );
    await expect(
      database.query.transactions.findFirst({ where: eq(transactions.id, "wh-reversed") }),
    ).resolves.toStrictEqual({
      id: "wh-reversed",
      cardId: "refund-card",
      credentialId: null,
      hashes: [zeroHash, expect.stringMatching(/^0x[0-9a-f]{64}$/) as string],
      payload: {
        type: "panda",
        bodies: [{ ...requestBody, refunded: "20000000", createdAt: "2026-01-01T00:00:00.000Z", chainId: chain.id }],
      },
    });
    expect(hook.enqueue).toHaveBeenCalledExactlyOnceWith(
      {
        account,
        receipt: {
          blockNumber: expect.any(Number) as number,
          chainId: chain.id,
          transactionHash: expect.stringMatching(/^0x[0-9a-f]{64}$/) as string,
        },
        tenant: "OP",
      },
      "wh-reversed",
    );
    expect(sendPushNotification).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ headings: t("Refund processed") }),
    );
    expect(track).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        event: "TransactionRefund",
        properties: expect.objectContaining({ id: "wh-reversed", type: "reversal", usdAmount: 20 }) as unknown,
      }),
    );
    expect(feedback).not.toHaveBeenCalled();
  });

  it("refunds negative completed spends", async () => {
    const requestBody = webhook("wh-negative", { amount: -3000, status: "completed" });
    const track = vi.spyOn(segment, "track").mockReturnValue();
    const feedback = vi.spyOn(sardine, "feedback");

    await jobFinished("wh-negative", undefined, { amount: 30_000_000 });

    expect(mocks.getWithdrawal).toHaveBeenCalledExactlyOnceWith(
      3000,
      refunderAddress,
      refunder.address,
      chain.id,
      usdc,
    );
    expect(mocks.exaSend).toHaveBeenCalledOnce();
    await expect(
      database.query.transactions.findFirst({ where: eq(transactions.id, "wh-negative") }),
    ).resolves.toStrictEqual(
      expect.objectContaining({
        payload: {
          type: "panda",
          bodies: [{ ...requestBody, refunded: "30000000", createdAt: "2026-01-01T00:00:01.000Z", chainId: chain.id }],
        },
      }),
    );
    expect(hook.enqueue).toHaveBeenCalledExactlyOnceWith(
      {
        account,
        receipt: {
          blockNumber: expect.any(Number) as number,
          chainId: chain.id,
          transactionHash: expect.stringMatching(/^0x[0-9a-f]{64}$/) as string,
        },
        tenant: "OP",
      },
      "wh-negative",
    );
    expect(track).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        event: "TransactionRefund",
        properties: expect.objectContaining({ id: "wh-negative", type: "refund", usdAmount: 30 }) as unknown,
      }),
    );
    expect(feedback).toHaveBeenCalledExactlyOnceWith({
      kind: "issuing",
      customer: { id: "refund-cred" },
      transaction: { id: "wh-negative" },
      feedback: { type: "settlement", status: "refund" },
    });
  });

  it("ignores spend signatures", async () => {
    const signature = await signIssuerOp({ account, amount: -10_000_000n, timestamp: 1_700_000_100 }, issuer);
    webhook("wh-signed", {
      amount: 500,
      authorizedAmount: 1500,
      signature,
      status: "pending",
      timestamp: 1_700_000_100,
    });
    const track = vi.spyOn(segment, "track").mockReturnValue();

    await jobFinished("wh-signed");

    expect(mocks.exaSend).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({
        args: [
          [
            expect.anything(),
            expect.objectContaining({
              data: encodeFunctionData({
                abi: refunderAbi,
                args: [account, 10_000_000n, 1_700_000_000n, "0x1234"],
                functionName: "refund",
              }),
            }),
          ],
        ],
      }),
      expect.anything(),
    );
    expect(sendPushNotification).toHaveBeenCalledOnce();
    expect(track).toHaveBeenCalledOnce();
    expect(captures()).toStrictEqual([]);
  });

  it("captures notification errors", async () => {
    webhook("wh-push-error", { amount: -2000, status: "completed" });
    const error = new Error("push failed");
    sendPushNotification.mockRejectedValueOnce(error);
    const track = vi.spyOn(segment, "track").mockReturnValue();
    const feedback = vi.spyOn(sardine, "feedback");

    await jobFinished("wh-push-error", undefined, { amount: 20_000_000 });

    await vi.waitUntil(() => captures().some(([captured]) => captured === error));
    expect(captures()).toStrictEqual([[error]]);
    expect(track).toHaveBeenCalledOnce();
    expect(feedback).toHaveBeenCalledOnce();
  });

  it("captures refund feedback errors", async () => {
    webhook("wh-feedback-error", { amount: -2000, status: "completed" });
    const error = new Error("feedback failed");
    vi.spyOn(sardine, "feedback").mockRejectedValueOnce(error);
    const track = vi.spyOn(segment, "track").mockReturnValue();

    await jobFinished("wh-feedback-error", undefined, { amount: 20_000_000 });

    await vi.waitUntil(() => captures().some(([captured]) => captured === error));
    expect(captures()).toStrictEqual([[error, { level: "error" }]]);
    expect(track).toHaveBeenCalledOnce();
  });

  it("captures partial feedback errors", async () => {
    webhook("wh-partial-feedback-error", { amount: 500, authorizedAmount: 1500, status: "pending" });
    const error = new Error("feedback failed");
    vi.spyOn(sardine, "feedback").mockRejectedValueOnce(error);
    const track = vi.spyOn(segment, "track").mockReturnValue();

    await jobFinished("wh-partial-feedback-error");

    await vi.waitUntil(() => captures().some(([captured]) => captured === error));
    expect(captures()).toStrictEqual([[error, { level: "error" }]]);
    expect(track).toHaveBeenCalledOnce();
  });

  it("captures hook enqueue failures", async () => {
    webhook("wh-hook-error", { amount: 500, authorizedAmount: 1500, status: "pending" });
    const error = new Error("queue down");
    hook.enqueue.mockRejectedValueOnce(error);
    const track = vi.spyOn(segment, "track").mockReturnValue();

    await jobFinished("wh-hook-error");

    await vi.waitUntil(() => captures().some(([captured]) => captured === error));
    expect(hook.enqueue).toHaveBeenCalledExactlyOnceWith(
      { account, receipt: expect.anything() as unknown, tenant: "OP" },
      "wh-hook-error",
    );
    expect(captures()).toStrictEqual([
      [
        error,
        {
          level: "error",
          tags: { queue: "hook", job: "hook" },
          extra: { id: "wh-hook-error" },
        },
      ],
    ]);
    expect(sendPushNotification).toHaveBeenCalledOnce();
    expect(track).toHaveBeenCalledOnce();
  });

  it("refunds base program cards on the base program network", async () => {
    const base = panda.program("BASE");
    const requestBody = webhook("wh-base", { amount: 500, authorizedAmount: 1500, status: "pending" });
    const getWebhook = vi.spyOn(base, "getWebhook").mockImplementation((id) => mocks.getWebhook(id) as never);
    const getUser = vi.spyOn(base, "getUser").mockResolvedValue(user as never);
    const getContracts = vi.spyOn(base, "getContracts").mockResolvedValue([
      { chainId: chain.id, contractVersion: 2, controllerAddress: account, proxyAddress: collateral },
      { chainId: moonbeamDev.id, contractVersion: 2, controllerAddress: pandaAddress, proxyAddress: collateral },
    ]);
    const getWithdrawal = vi.spyOn(base, "getWithdrawal").mockImplementation((amount) =>
      Promise.resolve({
        parameters: [collateral, usdc, String(amount * 10_000), refunderAddress, 1_700_000_000, salt, "0x1234"],
      } as never),
    );
    await Promise.all([
      anvil2.setBalance({ address: refunder.address, value: 10n ** 24n }),
      anvil2.setCode({ address: pandaAddress, bytecode: store }),
      anvil2.setCode({ address: collateral, bytecode: adminNonce }),
      anvil2.setStorageAt({ address: refunderAddress, index: slot, value: padHex("0x1", { size: 32 }) }),
    ]);
    mocks.exaSend.mockImplementationOnce(async () => {
      await anvil2.setCode({ address: refunderAddress, bytecode: store });
      return null;
    });
    vi.spyOn(segment, "track").mockReturnValue();

    await jobFinished("wh-base", undefined, { tenant: "BASE" });

    expect(mocks.wallet).toHaveBeenCalledExactlyOnceWith(moonbeamDev.id);
    expect(getWebhook).toHaveBeenCalledExactlyOnceWith("wh-base");
    expect(getUser).toHaveBeenCalledExactlyOnceWith("user");
    expect(getWithdrawal).toHaveBeenCalledExactlyOnceWith(
      1000,
      refunderAddress,
      refunder.address,
      moonbeamDev.id,
      usdc,
    );
    expect(getContracts).toHaveBeenCalledExactlyOnceWith();
    expect(mocks.getUser).not.toHaveBeenCalled();
    expect(mocks.getWithdrawal).not.toHaveBeenCalled();
    expect(mocks.getContracts).not.toHaveBeenCalled();
    expect(mocks.exaSend).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: "panda.refund", op: "panda.refund", attributes: { account } }),
      expect.objectContaining({
        address: refunder.address,
        args: [
          [
            { data: await withdrawal(10_000_000n, moonbeamDev.id), target: pandaAddress, value: 0n },
            {
              data: encodeFunctionData({
                abi: refunderAbi,
                args: [account, 10_000_000n, 1_700_000_000n, "0x1234"],
                functionName: "refund",
              }),
              target: refunderAddress,
              value: 0n,
            },
          ],
        ],
        functionName: "executeBatch",
      }),
      {
        fees: "auto",
        ignore: expect.any(Function) as (reason: string) => boolean,
        level: false,
        onHash: expect.any(Function) as (hash: Hash) => Promise<unknown>,
        onReceipt: expect.any(Function) as (receipt: TransactionReceipt) => Promise<unknown>,
      },
    );
    const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, "wh-base") });
    expect(transaction).toStrictEqual({
      id: "wh-base",
      cardId: "refund-card",
      credentialId: null,
      hashes: [expect.stringMatching(/^0x[0-9a-f]{64}$/) as string],
      payload: {
        type: "panda",
        bodies: [
          { ...requestBody, refunded: "10000000", createdAt: "2026-01-01T00:00:01.000Z", chainId: moonbeamDev.id },
        ],
      },
    });
    expect(hook.enqueue).toHaveBeenCalledExactlyOnceWith(
      {
        account,
        receipt: {
          blockNumber: expect.any(Number) as number,
          chainId: moonbeamDev.id,
          transactionHash: transaction?.hashes[0],
        },
        tenant: "BASE",
      },
      "wh-base",
    );
    expect(refresh).toHaveBeenCalledExactlyOnceWith(database, connection, account, [moonbeamDev.id], {
      holder: "user",
    });
    await expect(
      Promise.all(
        [anvil2, anvilClient].flatMap((client) =>
          [pandaAddress, refunderAddress].map((address) => client.getStorageAt({ address, slot: zeroHash })),
        ),
      ),
    ).resolves.toStrictEqual([padHex("0x1", { size: 32 }), padHex("0x1", { size: 32 }), zeroHash, zeroHash]);
    expect(captures()).toStrictEqual([]);
  });

  it("fails without card", async () => {
    webhook("wh-no-card", { amount: -2000, cardId: "ghost-card", status: "completed" });

    const result = jobFinished("wh-no-card", undefined, { amount: 20_000_000 });

    await expect(result).rejects.toThrow("card not found");
    await vi.waitUntil(() =>
      captures().some(([captured]) => captured instanceof Error && captured.message === "card not found"),
    );
    expect(mocks.getUser).not.toHaveBeenCalled();
    expect(mocks.exaSend).not.toHaveBeenCalled();
    expect(hook.enqueue).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
    expect(setUser).not.toHaveBeenCalled();
    expect(captures()).toContainEqual([
      expect.objectContaining({ message: "card not found" }),
      {
        level: "fatal",
        fingerprint: ["{{ default }}", "refund.exhausted", "unknown"],
        tags: { queue: "refund", job: "refund", "panda.reason": "card not found", "panda.reasonName": "Error" },
        extra: { attempts: 1, id: "wh-no-card", chainId: chain.id, recipient: refunderAddress },
      },
    ]);
  });

  it("reports the base refunder when a base refund fails", async () => {
    webhook("wh-base-no-card", { amount: -2000, cardId: "ghost-card", status: "completed" });
    vi.spyOn(panda.program("BASE"), "getWebhook").mockImplementation((id) => mocks.getWebhook(id) as never);

    const result = jobFinished("wh-base-no-card", undefined, { amount: 20_000_000, tenant: "BASE" });

    await expect(result).rejects.toThrow("card not found");
    await vi.waitUntil(() =>
      captures().some(([, hint]) => (hint as undefined | { level?: string })?.level === "fatal"),
    );
    expect(captures()).toContainEqual([
      expect.anything(),
      expect.objectContaining({
        level: "fatal",
        extra: {
          attempts: 1,
          chainId: moonbeamDev.id,
          id: "wh-base-no-card",
          recipient: chains.get(moonbeamDev.id)?.refunder,
        },
      }),
    ]);
  });

  it.each([
    ["above the authorized difference", 1000, 10_000_000],
    ["in fractions of a cent", 2500, 10_005_000],
    ["of nothing", 2500, 0],
  ])("fails without retries on amount mismatches %s", async (_, authorizedAmount, amount) => {
    webhook(`wh-mismatch-${amount}`, { amount: 500, authorizedAmount, status: "pending" });
    const track = vi.spyOn(segment, "track").mockReturnValue();
    const scopeSetUser = await spyScopeSetUser();

    const result = jobFinished(
      `wh-mismatch-${amount}`,
      { attempts: 2, backoff: { type: "fixed", delay: 1 } },
      { amount },
    );

    await expect(result).rejects.toThrow("amount mismatch");
    await vi.waitUntil(() => track.mock.calls.length > 0);
    expect(mocks.exaSend).not.toHaveBeenCalled();
    expect(hook.enqueue).not.toHaveBeenCalled();
    expect(setUser).not.toHaveBeenCalled();
    expect(track).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        event: "TransactionRejected",
        properties: expect.objectContaining({
          declinedReason: "refund:amount mismatch",
          reasonName: "UnrecoverableError",
        }) as unknown,
      }),
    );
    expect(captures()).toStrictEqual([
      [
        expect.objectContaining({ message: "amount mismatch" }),
        {
          level: "fatal",
          fingerprint: ["{{ default }}", "refund.exhausted", "unknown"],
          tags: {
            queue: "refund",
            job: "refund",
            "panda.reason": "amount mismatch",
            "panda.reasonName": "UnrecoverableError",
          },
          extra: { attempts: 1, id: `wh-mismatch-${amount}`, chainId: chain.id, recipient: refunderAddress },
        },
      ],
    ]);
    expect(scopeSetUser).toHaveBeenCalledExactlyOnceWith({ id: account });
  });

  it("refunds a partial settlement below the authorized difference", async () => {
    const requestBody = webhook("wh-limited", { amount: 500, authorizedAmount: 2500, status: "completed" });
    const track = vi.spyOn(segment, "track").mockReturnValue();

    await jobFinished("wh-limited");

    expect(mocks.getWithdrawal).toHaveBeenCalledExactlyOnceWith(
      1000,
      refunderAddress,
      refunder.address,
      chain.id,
      usdc,
    );
    expect(mocks.exaSend).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({
        args: [
          [
            { data: await withdrawal(10_000_000n), target: pandaAddress, value: 0n },
            {
              data: encodeFunctionData({
                abi: refunderAbi,
                args: [account, 10_000_000n, 1_700_000_000n, "0x1234"],
                functionName: "refund",
              }),
              target: refunderAddress,
              value: 0n,
            },
          ],
        ],
      }),
      expect.anything(),
    );
    await expect(
      database.query.transactions.findFirst({ where: eq(transactions.id, "wh-limited") }),
    ).resolves.toStrictEqual(
      expect.objectContaining({
        payload: {
          type: "panda",
          bodies: [{ ...requestBody, refunded: "10000000", createdAt: "2026-01-01T00:00:01.000Z", chainId: chain.id }],
        },
      }),
    );
    expect(sendPushNotification).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        contents: t("{{refundAmount}} USDC from {{merchantName}} have been refunded to your account", {
          refundAmount: f(10),
          merchantName: "merchant",
        }),
      }),
    );
    expect(track).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        event: "TransactionRefund",
        properties: expect.objectContaining({ type: "partial", usdAmount: 10 }) as unknown,
      }),
    );
    expect(captures()).toStrictEqual([]);
  });

  it("fails without retries on missing controllers", async () => {
    mocks.getContracts.mockResolvedValueOnce([
      { chainId: chain.id, contractVersion: 1, controllerAddress: pandaAddress, proxyAddress: collateral },
    ]);
    webhook("wh-no-controller", { amount: 500, authorizedAmount: 1500, status: "pending" });
    const track = vi.spyOn(segment, "track").mockReturnValue();

    const result = jobFinished("wh-no-controller", { attempts: 2, backoff: { type: "fixed", delay: 1 } });

    await expect(result).rejects.toThrow("controller not found");
    await vi.waitUntil(() => track.mock.calls.length > 0);
    expect(mocks.getContracts).toHaveBeenCalledOnce();
    expect(mocks.exaSend).not.toHaveBeenCalled();
    expect(hook.enqueue).not.toHaveBeenCalled();
    expect(track).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        event: "TransactionRejected",
        properties: expect.objectContaining({
          declinedReason: "refund:controller not found",
          reasonName: "UnrecoverableError",
        }) as unknown,
      }),
    );
    expect(captures()).toStrictEqual([
      [
        expect.objectContaining({ message: "controller not found" }),
        {
          level: "fatal",
          fingerprint: ["{{ default }}", "refund.exhausted", "unknown"],
          tags: {
            queue: "refund",
            job: "refund",
            "panda.reason": "controller not found",
            "panda.reasonName": "UnrecoverableError",
          },
          extra: { attempts: 1, id: "wh-no-controller", chainId: chain.id, recipient: refunderAddress },
        },
      ],
    ]);
  });

  it.each([
    ["token", false, [collateral, usdc, "10000000", refunderAddress, 1_700_000_000, salt, "0x1234"]],
    ["amount", true, [collateral, usdc, "1000", refunderAddress, 1_700_000_000, salt, "0x1234"]],
    ["recipient", true, [collateral, usdc, "10000000", account, 1_700_000_000, salt, "0x1234"]],
  ])("fails without retries on withdrawal %s mismatches", async (field, testnet, parameters) => {
    chain.testnet = testnet;
    mocks.getWithdrawal.mockResolvedValueOnce({ parameters });
    webhook(`wh-withdrawal-${field}`, { amount: 500, authorizedAmount: 1500, status: "pending" });
    const track = vi.spyOn(segment, "track").mockReturnValue();

    const result = jobFinished(`wh-withdrawal-${field}`, { attempts: 2, backoff: { type: "fixed", delay: 1 } }).finally(
      () => (chain.testnet = true),
    );

    await expect(result).rejects.toThrow("withdrawal mismatch");
    await vi.waitUntil(() => track.mock.calls.length > 0);
    expect(mocks.getWithdrawal).toHaveBeenCalledExactlyOnceWith(
      1000,
      refunderAddress,
      refunder.address,
      chain.id,
      testnet ? usdc : parse(Address, usdcAddress),
    );
    expect(mocks.exaSend).not.toHaveBeenCalled();
    expect(hook.enqueue).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
    expect(track).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        event: "TransactionRejected",
        properties: expect.objectContaining({
          declinedReason: "refund:withdrawal mismatch",
          reasonName: "UnrecoverableError",
        }) as unknown,
      }),
    );
    expect(captures()).toStrictEqual([
      [
        expect.objectContaining({ message: "withdrawal mismatch" }),
        {
          level: "fatal",
          fingerprint: ["{{ default }}", "refund.exhausted", "unknown"],
          tags: {
            queue: "refund",
            job: "refund",
            "panda.reason": "withdrawal mismatch",
            "panda.reasonName": "UnrecoverableError",
          },
          extra: { attempts: 1, id: `wh-withdrawal-${field}`, chainId: chain.id, recipient: refunderAddress },
        },
      ],
    ]);
  });

  it("fails on inactive users", async () => {
    mocks.getUser.mockResolvedValueOnce({ ...user, isActive: false });
    webhook("wh-inactive", { amount: 500, authorizedAmount: 1500, status: "pending" }, "updated");
    const track = vi.spyOn(segment, "track").mockReturnValue();

    const result = jobFinished("wh-inactive");

    await expect(result).rejects.toThrow("user is not active");
    await vi.waitUntil(() => track.mock.calls.length > 0);
    expect(mocks.exaSend).not.toHaveBeenCalled();
    expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
    expect(track).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        userId: account,
        event: "TransactionRejected",
        properties: {
          cardId: "refund-card",
          cardMode: 0,
          declinedReason: "refund:user is not active",
          id: "wh-inactive",
          reasonName: "Error",
          source: null,
          updated: true,
          usdAmount: 5,
          merchant: { name: "merchant", category: undefined, city: undefined, country: "AR" },
        } as unknown,
      }),
    );
    expect(captures()).toContainEqual([
      expect.objectContaining({ message: "user is not active" }),
      {
        level: "fatal",
        fingerprint: ["{{ default }}", "refund.exhausted", "unknown"],
        tags: { queue: "refund", job: "refund", "panda.reason": "user is not active", "panda.reasonName": "Error" },
        extra: { attempts: 1, id: "wh-inactive", chainId: chain.id, recipient: refunderAddress },
      },
    ]);
  });

  it("skips side effects on replays", async () => {
    webhook("wh-replay", { amount: 500, authorizedAmount: 1500, status: "pending" });
    const track = vi.spyOn(segment, "track").mockReturnValue();
    const feedback = vi.spyOn(sardine, "feedback");
    await anvilClient.setCode({
      address: refunderAddress,
      bytecode: `0x63${toFunctionSelector("Replay()").slice(2)}60e01b60005260046000fd`,
    });

    try {
      await jobFinished("wh-replay");
    } finally {
      await anvilClient.setCode({ address: refunderAddress, bytecode: store });
    }

    expect(mocks.exaSend).toHaveBeenCalledOnce();
    await expect(
      database.query.transactions.findFirst({ where: eq(transactions.id, "wh-replay") }),
    ).resolves.toBeUndefined();
    expect(hook.enqueue).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
    expect(track).not.toHaveBeenCalled();
    expect(feedback).not.toHaveBeenCalled();
    expect(captures()).toStrictEqual([]);
  });

  it("fails without retries on expired signatures", async () => {
    webhook("wh-expired", { amount: 500, authorizedAmount: 1500, status: "pending" });
    const track = vi.spyOn(segment, "track").mockReturnValue();
    await anvilClient.setCode({
      address: refunderAddress,
      bytecode: `0x63${toFunctionSelector("Expired()").slice(2)}60e01b60005260046000fd`,
    });

    const result = jobFinished("wh-expired", { attempts: 2, backoff: { type: "fixed", delay: 1 } }).finally(() =>
      anvilClient.setCode({ address: refunderAddress, bytecode: store }),
    );

    await expect(result).rejects.toThrow("Expired");
    await vi.waitUntil(() => track.mock.calls.length > 0);
    expect(mocks.exaSend).toHaveBeenCalledOnce();
    expect(hook.enqueue).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
    expect(track).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        userId: account,
        event: "TransactionRejected",
        properties: {
          cardId: "refund-card",
          cardMode: 0,
          declinedReason: "refund:Expired",
          id: "wh-expired",
          reasonName: "Expired",
          source: null,
          updated: false,
          usdAmount: 5,
          merchant: { name: "merchant", category: undefined, city: undefined, country: "AR" },
        } as unknown,
      }),
    );
    expect(captures()).toStrictEqual([
      [
        expect.any(ContractFunctionExecutionError),
        {
          level: "fatal",
          fingerprint: ["{{ default }}", "refund.exhausted", "Expired"],
          tags: { queue: "refund", job: "refund", "panda.reason": "Expired", "panda.reasonName": "Expired" },
          extra: { attempts: 1, id: "wh-expired", chainId: chain.id, recipient: refunderAddress },
        },
      ],
    ]);
  });

  it("retries decoded reverts", async () => {
    webhook("wh-frozen", { amount: 500, authorizedAmount: 1500, status: "pending" });
    const track = vi.spyOn(segment, "track").mockReturnValue();
    await anvilClient.setCode({
      address: refunderAddress,
      bytecode: `0x63${toFunctionSelector("MarketFrozen()").slice(2)}60e01b60005260046000fd`,
    });

    const result = jobFinished("wh-frozen", { attempts: 2, backoff: { type: "fixed", delay: 1 } }).finally(() =>
      anvilClient.setCode({ address: refunderAddress, bytecode: store }),
    );

    await expect(result).rejects.toThrow("MarketFrozen");
    await vi.waitUntil(() => track.mock.calls.length > 0);
    expect(mocks.exaSend).toHaveBeenCalledTimes(2);
    expect(hook.enqueue).not.toHaveBeenCalled();
    expect(track).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        event: "TransactionRejected",
        properties: expect.objectContaining({
          declinedReason: "refund:MarketFrozen",
          reasonName: "MarketFrozen",
        }) as unknown,
      }),
    );
    expect(captures()).toStrictEqual([
      [
        expect.any(ContractFunctionExecutionError),
        {
          level: "fatal",
          fingerprint: ["{{ default }}", "refund.exhausted", "MarketFrozen"],
          tags: { queue: "refund", job: "refund", "panda.reason": "MarketFrozen", "panda.reasonName": "MarketFrozen" },
          extra: { attempts: 2, id: "wh-frozen", chainId: chain.id, recipient: refunderAddress },
        },
      ],
    ]);
  });

  it("reports panda withdrawal reverts", async () => {
    webhook("wh-custody", { amount: 500, authorizedAmount: 1500, status: "pending" });
    const selector = toFunctionSelector("Nope()");
    await anvilClient.setCode({ address: pandaAddress, bytecode: `0x63${selector.slice(2)}60e01b60005260046000fd` });

    const result = jobFinished("wh-custody").finally(() =>
      anvilClient.setCode({ address: pandaAddress, bytecode: store }),
    );

    await expect(result).rejects.toThrow(selector);
    expect(mocks.exaSend).toHaveBeenCalledOnce();
    expect(hook.enqueue).not.toHaveBeenCalled();
    expect(captures()).toStrictEqual([
      [
        expect.objectContaining({ functionName: "withdrawAsset" }),
        {
          level: "fatal",
          fingerprint: ["{{ default }}", "refund.exhausted", selector],
          tags: { queue: "refund", job: "refund", "panda.reason": selector, "panda.reasonName": selector },
          extra: { attempts: 1, id: "wh-custody", chainId: chain.id, recipient: refunderAddress },
        },
      ],
    ]);
  });

  it("retries invalid withdrawal signatures", async () => {
    webhook("wh-invalid", { amount: 500, authorizedAmount: 1500, status: "pending" });
    const track = vi.spyOn(segment, "track").mockReturnValue();
    await anvilClient.setCode({
      address: pandaAddress,
      bytecode: `0x63${toFunctionSelector("InvalidSignature()").slice(2)}60e01b60005260046000fd`,
    });

    const result = jobFinished("wh-invalid", { attempts: 2, backoff: { type: "fixed", delay: 1 } }).finally(() =>
      anvilClient.setCode({ address: pandaAddress, bytecode: store }),
    );

    await expect(result).rejects.toThrow("InvalidSignature");
    await vi.waitUntil(() => track.mock.calls.length > 0);
    expect(mocks.exaSend).toHaveBeenCalledTimes(2);
    expect(mocks.getWithdrawal).toHaveBeenCalledTimes(2);
    expect(hook.enqueue).not.toHaveBeenCalled();
    expect(captures()).toStrictEqual([
      [
        expect.objectContaining({ functionName: "withdrawAsset" }),
        {
          level: "fatal",
          fingerprint: ["{{ default }}", "refund.exhausted", "InvalidSignature"],
          tags: {
            queue: "refund",
            job: "refund",
            "panda.reason": "InvalidSignature",
            "panda.reasonName": "InvalidSignature",
          },
          extra: { attempts: 2, id: "wh-invalid", chainId: chain.id, recipient: refunderAddress },
        },
      ],
    ]);
  });

  it("fails without retries on admin thresholds", async () => {
    webhook("wh-threshold", { amount: 500, authorizedAmount: 1500, status: "pending" });
    const track = vi.spyOn(segment, "track").mockReturnValue();
    await anvilClient.setCode({
      address: pandaAddress,
      bytecode: `0x63${toFunctionSelector("UnderAdminThreshold()").slice(2)}60e01b60005260046000fd`,
    });

    const result = jobFinished("wh-threshold", { attempts: 2, backoff: { type: "fixed", delay: 1 } }).finally(() =>
      anvilClient.setCode({ address: pandaAddress, bytecode: store }),
    );

    await expect(result).rejects.toThrow("UnderAdminThreshold");
    await vi.waitUntil(() => track.mock.calls.length > 0);
    expect(mocks.exaSend).toHaveBeenCalledOnce();
    expect(hook.enqueue).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
    expect(track).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        event: "TransactionRejected",
        properties: expect.objectContaining({
          declinedReason: "refund:UnderAdminThreshold",
          reasonName: "UnderAdminThreshold",
        }) as unknown,
      }),
    );
    expect(captures()).toStrictEqual([
      [
        expect.objectContaining({ functionName: "withdrawAsset" }),
        {
          level: "fatal",
          fingerprint: ["{{ default }}", "refund.exhausted", "UnderAdminThreshold"],
          tags: {
            queue: "refund",
            job: "refund",
            "panda.reason": "UnderAdminThreshold",
            "panda.reasonName": "UnderAdminThreshold",
          },
          extra: { attempts: 1, id: "wh-threshold", chainId: chain.id, recipient: refunderAddress },
        },
      ],
    ]);
  });

  it("skips reverted receipts", async () => {
    webhook("wh-reverted", { amount: 500, authorizedAmount: 1500, status: "pending" });
    const track = vi.spyOn(segment, "track").mockReturnValue();
    const error = new Error("tx reverted");
    mocks.exaSend.mockImplementationOnce(async (_, __, options) => {
      await options?.onReceipt?.({
        blockNumber: 69n,
        status: "reverted",
        transactionHash: zeroHash,
      } as unknown as TransactionReceipt);
      throw error;
    });

    const result = jobFinished("wh-reverted");

    await expect(result).rejects.toThrow("tx reverted");
    await vi.waitUntil(() => track.mock.calls.length > 0);
    expect(mocks.exaSend).toHaveBeenCalledOnce();
    expect(hook.enqueue).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
    expect(track).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        userId: account,
        event: "TransactionRejected",
        properties: {
          cardId: "refund-card",
          cardMode: 0,
          declinedReason: "refund:tx reverted",
          id: "wh-reverted",
          reasonName: "Error",
          source: null,
          updated: false,
          usdAmount: 5,
          merchant: { name: "merchant", category: undefined, city: undefined, country: "AR" },
        } as unknown,
      }),
    );
    expect(captures()).toStrictEqual([
      [
        error,
        {
          level: "fatal",
          fingerprint: ["{{ default }}", "refund.exhausted", "unknown"],
          tags: { queue: "refund", job: "refund", "panda.reason": "tx reverted", "panda.reasonName": "Error" },
          extra: { attempts: 1, id: "wh-reverted", chainId: chain.id, recipient: refunderAddress },
        },
      ],
    ]);
  });

  it("fails when refund amount is not found", async () => {
    webhook("wh-missing", { status: "pending" });

    const result = jobFinished("wh-missing");

    await expect(result).rejects.toThrow("refund amount not found");
    expect(mocks.exaSend).not.toHaveBeenCalled();
    expect(captures()).toContainEqual([
      expect.objectContaining({ message: "refund amount not found" }),
      {
        level: "fatal",
        fingerprint: ["{{ default }}", "refund.exhausted", "unknown"],
        tags: {
          queue: "refund",
          job: "refund",
          "panda.reason": "refund amount not found",
          "panda.reasonName": "Error",
        },
        extra: { attempts: 1, id: "wh-missing", chainId: chain.id, recipient: refunderAddress },
      },
    ]);
  });

  it("fails when refund amount is not positive", async () => {
    webhook("wh-zero", { amount: 500, authorizedAmount: 500, status: "pending" });

    const result = jobFinished("wh-zero");

    await expect(result).rejects.toThrow("refund amount not found");
    expect(mocks.exaSend).not.toHaveBeenCalled();
  });

  it("fails on non-transaction webhooks", async () => {
    webhooks.set("wh-dispute", {
      id: "wh-dispute",
      requestBody: { resource: "dispute", action: "created", body: { id: "dispute" }, id: "wh-dispute" },
      requestSentAt: "2026-01-01T00:00:00.000Z",
    });

    const result = jobFinished("wh-dispute");

    await expect(result).rejects.toThrow("unexpected resource");
    expect(mocks.exaSend).not.toHaveBeenCalled();
  });

  it("fails on non-refund actions", async () => {
    webhook("wh-created", { status: "pending" }, "created");

    const result = jobFinished("wh-created");

    await expect(result).rejects.toThrow("unexpected action");
    expect(mocks.exaSend).not.toHaveBeenCalled();
  });

  it("retries panda refund failures", async () => {
    webhook("wh-retry", { amount: 500, authorizedAmount: 1500, status: "pending" });
    vi.spyOn(segment, "track").mockReturnValue();
    mocks.exaSend.mockRejectedValueOnce(new Error("panda down")).mockResolvedValueOnce(null);

    await jobFinished("wh-retry", { attempts: 2, backoff: { type: "fixed", delay: 1 } });

    expect(mocks.exaSend).toHaveBeenCalledTimes(2);
    expect(captures()).toStrictEqual([]);
  });

  it("captures terminal failures", async () => {
    webhook("wh-terminal", { amount: 500, authorizedAmount: 1500, status: "pending" });
    const error = new Error("refund failed");
    mocks.exaSend.mockRejectedValueOnce(error);

    const result = jobFinished("wh-terminal", { removeOnFail: false });

    await expect(result).rejects.toThrow("refund failed");
    await expect(queue.getJobState("wh-terminal")).resolves.toBe("failed");
    const job = await queue.getJob("wh-terminal");
    if (!job) throw new Error("job not found");
    expect(job.id).toBe("wh-terminal");
    expect(job.failedReason).toBe("refund failed");
    expect(job.attemptsMade).toBe(1);
    expect(job.stacktrace).toHaveLength(1);
    expect(hook.enqueue).not.toHaveBeenCalled();
    expect(captures()).toContainEqual([
      error,
      {
        level: "fatal",
        fingerprint: ["{{ default }}", "refund.exhausted", "unknown"],
        tags: { queue: "refund", job: "refund", "panda.reason": "refund failed", "panda.reasonName": "Error" },
        extra: { attempts: 1, id: "wh-terminal", chainId: chain.id, recipient: refunderAddress },
      },
    ]);
    await job.remove();
  });

  it("captures panda webhook rejections", async () => {
    mocks.getWebhook.mockImplementation((id) =>
      id === "wh-panda-down" ? Promise.reject(new ServiceError("Panda", 502, "panda error")) : lookup(id),
    );

    const result = jobFinished("wh-panda-down");

    await expect(result).rejects.toThrow("panda error");
    expect(mocks.exaSend).not.toHaveBeenCalled();
    expect(captures()).toContainEqual([
      expect.objectContaining({ name: "Panda502", message: "panda error", status: 502, cause: "panda error" }),
      {
        level: "fatal",
        fingerprint: ["{{ default }}", "refund.exhausted", "unknown"],
        tags: { queue: "refund", job: "refund", "panda.reason": "panda error", "panda.reasonName": "Panda502" },
        extra: { attempts: 1, id: "wh-panda-down", chainId: chain.id, recipient: refunderAddress },
      },
    ]);
  });

  it("captures non-error failures", async () => {
    mocks.getWebhook.mockImplementation(
      (id) => (id === "wh-non-error" ? Promise.reject("panda unavailable") : lookup(id)), // eslint-disable-line @typescript-eslint/prefer-promise-reject-errors
    );

    const result = jobFinished("wh-non-error");

    await expect(result).rejects.toBeDefined();
    expect(mocks.exaSend).not.toHaveBeenCalled();
    expect(captures()).toContainEqual([
      expect.anything(),
      {
        level: "fatal",
        fingerprint: ["{{ default }}", "refund.exhausted", "unknown"],
        tags: { queue: "refund", job: "refund", "panda.reason": "panda unavailable", "panda.reasonName": "Error" },
        extra: { attempts: 1, id: "wh-non-error", chainId: chain.id, recipient: refunderAddress },
      },
    ]);
  });

  it("continues sentry traces", async () => {
    webhook("wh-trace", { amount: 500, authorizedAmount: 1500, status: "pending" });
    vi.spyOn(segment, "track").mockReturnValue();

    await jobFinished("wh-trace", undefined, { sentryBaggage: "baggage", sentryTrace: "trace" });

    expect(continueTrace).toHaveBeenCalledWith({ sentryTrace: "trace", baggage: "baggage" }, expect.any(Function));
  });

  it("continues sentry traces with baggage only", async () => {
    webhook("wh-baggage", { amount: 500, authorizedAmount: 1500, status: "pending" });
    vi.spyOn(segment, "track").mockReturnValue();

    await jobFinished("wh-baggage", undefined, { sentryBaggage: "baggage" });

    expect(continueTrace).toHaveBeenCalledWith({ sentryTrace: undefined, baggage: "baggage" }, expect.any(Function));
  });

  it("captures worker errors", () => {
    const error = new Error("worker error");
    const before = recorded.length;

    worker.queue.emit("error", error);

    expect(recorded.slice(before).map(({ parameters }) => parameters)).toStrictEqual([
      [error, { level: "error", tags: { queue: "refund" } }],
    ]);
  });

  it("captures failed events without a job", async () => {
    const error = new Error("failed event error");
    const scopeSetUser = await spyScopeSetUser();
    const before = recorded.length;

    worker.queue.emit("failed", undefined, error, "active");

    expect(recorded.slice(before).map(({ parameters }) => parameters)).toStrictEqual([
      [
        error,
        {
          level: "fatal",
          fingerprint: ["{{ default }}", "refund.exhausted", "unknown"],
          tags: { queue: "refund", job: undefined, "panda.reason": "failed event error", "panda.reasonName": "Error" },
          extra: { attempts: undefined, id: undefined, chainId: chain.id, recipient: refunderAddress },
        },
      ],
    ]);
    expect(scopeSetUser).not.toHaveBeenCalled();
  });

  it("captures only terminal failed events", async () => {
    webhook("wh-intermediate", { amount: 500, authorizedAmount: 1500, status: "pending" });
    const error = new Error("intermediate failure");
    mocks.exaSend.mockRejectedValue(error);

    const result = jobFinished("wh-intermediate", { attempts: 2, backoff: { type: "fixed", delay: 1 } });

    await expect(result).rejects.toThrow("intermediate failure");
    expect(mocks.exaSend).toHaveBeenCalledTimes(2);
    expect(captures()).toStrictEqual([
      [
        error,
        {
          level: "fatal",
          fingerprint: ["{{ default }}", "refund.exhausted", "unknown"],
          tags: { queue: "refund", job: "refund", "panda.reason": "intermediate failure", "panda.reasonName": "Error" },
          extra: { attempts: 2, id: "wh-intermediate", chainId: chain.id, recipient: refunderAddress },
        },
      ],
    ]);
  });
});

const user = {
  id: "user",
  firstName: "First",
  lastName: "Last",
  email: "user@exa.test",
  isActive: true,
  phoneCountryCode: "54",
  phoneNumber: "1111111111",
  applicationStatus: "approved",
  applicationReason: "",
};

const mocks = vi.hoisted(() => ({
  wallet: vi.fn<(chainId?: number) => void>(),
  exaSend: vi.fn<ReturnType<typeof W.extender>["exaSend"]>(),
  getContracts: vi.fn<() => Promise<unknown>>(),
  getUser: vi.fn<(id: string) => Promise<unknown>>(),
  getWebhook: vi.fn<(id: string) => Promise<unknown>>(),
  getWithdrawal:
    vi.fn<(amount: number, recipient: string, admin: string, chainId: number, token: string) => Promise<unknown>>(),
}));

vi.mock("../../utils/panda", async (importOriginal) => {
  const original = await importOriginal<typeof P>();
  const { moonbeamDev: base } = await import("viem/chains");
  return {
    ...original,
    default: ((...options) => ({
      ...original.default(...options),
      getContracts: mocks.getContracts,
      getUser: mocks.getUser,
      getWebhook: mocks.getWebhook,
      getWithdrawal: mocks.getWithdrawal,
    })) as typeof original.default,
    programChain: (tenant: P.Tenant) => (tenant === "BASE" ? base.id : original.programChain(tenant)),
  };
});

vi.mock("../../workers/hook/queue", async (importOriginal) => {
  const { default: create } = await importOriginal<typeof H>();
  return {
    default: (client: Parameters<typeof create>[0]) => {
      const real = create(client);
      return {
        close: () => real.close(),
        ready: () => real.ready(),
        enqueue: async (...parameters: Parameters<typeof real.enqueue>) => {
          await hook.enqueue(...parameters);
          return real.enqueue(...parameters);
        },
      };
    },
  };
});

vi.mock("../../utils/wallet", async (importOriginal) => {
  const original = await importOriginal<typeof W>();
  const { foundry, moonbeamDev: base, optimism } = await import("viem/chains");
  return {
    ...original,
    default(signer: LocalAccount, target?: Chain) {
      mocks.wallet(target?.id);
      const wallet = original.default(
        signer,
        target?.id === base.id
          ? target
          : {
              ...foundry,
              blockTime: optimism.blockTime,
              rpcUrls: { ...foundry.rpcUrls, alchemy: foundry.rpcUrls.default },
            },
      );
      const exaSend = wallet.exaSend;
      wallet.exaSend = async (...args) => {
        await mocks.exaSend(...args);
        return exaSend(...args);
      };
      return wallet;
    },
  };
});

vi.mock("../../utils/liquidity", async (importOriginal) => ({
  ...(await importOriginal<typeof L>()),
  refresh,
}));

vi.mock("@exactly/common/generated/chain", async (importOriginal) => {
  const original = await importOriginal<typeof C>();
  const { baseSepolia } = await import("viem/chains");
  return {
    ...original,
    default: Object.assign({ id: 0 }, baseSepolia, {
      rpcUrls: { ...baseSepolia.rpcUrls, alchemy: baseSepolia.rpcUrls.default },
    }),
    chains: new Map([...original.chains, [baseSepolia.id, original.chains.get(original.default.id)]]),
  };
});

function webhook(id: string, spend: Record<string, unknown>, action = "completed") {
  const requestBody = {
    id,
    resource: "transaction",
    action,
    body: {
      id,
      type: "spend",
      spend: {
        amount: 0,
        currency: "usd",
        cardId: "refund-card",
        cardType: "virtual",
        localAmount: 0,
        localCurrency: "usd",
        merchantCountry: "AR",
        merchantCategoryCode: "5411",
        merchantName: "merchant",
        userId: "user",
        authorizedAt: "2026-01-01T00:00:00.000Z",
        postedAt: "2026-01-01T00:00:01.000Z",
        ...spend,
      },
    },
  };
  webhooks.set(id, { id, requestBody, requestSentAt: "2026-01-01T00:00:00.000Z" });
  return requestBody;
}

async function withdrawal(amount: bigint, chainId: number = chain.id) {
  return encodeFunctionData({
    abi: parseAbi([
      "function withdrawAsset(address collateralProxy, address asset, uint256 amount, address recipient, uint256 expiresAt, bytes32 salt, bytes signature, bytes32[] adminSalts, bytes[] adminSignatures, bool directTransfer)",
    ]),
    args: [
      collateral,
      usdc,
      amount,
      refunderAddress,
      1_700_000_000n,
      toHex(Buffer.from(salt)),
      "0x1234",
      [zeroHash],
      [
        await refunder.sign({
          hash: keccak256(
            concat([
              "0x1901",
              keccak256(
                encodeAbiParameters(parseAbiParameters("bytes32, bytes32, bytes32, uint256, address, bytes32"), [
                  keccak256(
                    toHex(
                      "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract,bytes32 salt)",
                    ),
                  ),
                  keccak256(toHex("Collateral")),
                  keccak256(toHex("2")),
                  BigInt(chainId),
                  collateral,
                  zeroHash,
                ]),
              ),
              keccak256(
                encodeAbiParameters(parseAbiParameters("bytes32, address, address, uint256, address, uint256"), [
                  keccak256(
                    toHex("Withdraw(address user,address asset,uint256 amount,address recipient,uint256 nonce)"),
                  ),
                  refunder.address,
                  usdc,
                  amount,
                  refunderAddress,
                  7n,
                ]),
              ),
            ]),
          ),
        }),
      ],
      true,
    ],
    functionName: "withdrawAsset",
  });
}

async function jobFinished(id: string, options?: JobsOptions, data?: Partial<Refund>) {
  own.add(id);
  const trace =
    data?.sentryTrace ??
    (data?.sentryBaggage ? undefined : startSpan({ name: "test" }, (span) => spanToTraceHeader(span)));
  traces.add(trace?.split("-")[0] ?? "");
  const result = finished(events, id);
  await queue.add(
    "refund",
    { account, amount: 10_000_000, signature: "0x1234", timestamp: 1_700_000_000, sentryTrace: trace, ...data },
    { attempts: 1, jobId: id, removeOnComplete: true, removeOnFail: true, ...options },
  );
  await result.catch(async (error: unknown) => {
    await vi.waitUntil(() =>
      captures().some(([, context]) => (context as undefined | { extra?: { id?: string } })?.extra?.id === id),
    );
    throw error;
  });
}

function captures() {
  return recorded.filter(({ trace }) => trace && traces.has(trace)).map(({ parameters }) => parameters);
}

function lookup(id: string) {
  return Promise.resolve(webhooks.get(id));
}

async function spyScopeSetUser() {
  const { getActiveSpan, spanToJSON, withScope: realWithScope } = await vi.importActual<typeof sentry>("@sentry/node");
  const scopeSetUser = vi.fn();
  vi.mocked(withScope).mockImplementation((_scopeOrCallback, _callback?) =>
    realWithScope((scope) => {
      const originalSetUser = scope.setUser.bind(scope);
      scope.setUser = (...args: Parameters<typeof scope.setUser>) => {
        const span = getActiveSpan();
        const trace = span && spanToJSON(span).trace_id;
        if (!trace || traces.has(trace)) scopeSetUser(...args);
        return originalSetUser(...args);
      };
      return ((_callback ?? _scopeOrCallback) as NonNullable<typeof _callback>)(scope);
    }),
  );
  return scopeSetUser;
}

function timestampHash(timestamp: number) {
  return padHex(toHex(timestamp), { size: 32 });
}
