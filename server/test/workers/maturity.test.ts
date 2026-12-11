import sendPushNotificationMock from "../mocks/onesignal";
import "../mocks/sentry";
import "../mocks/wallet";

import { addBreadcrumb, captureException, getClient, spanToJSON, startSpan } from "@sentry/node";
import { Job, Queue, QueueEvents } from "bullmq";
import { eq, inArray, like, or } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { literal, looseObject, number, parse, parseJson, pipe, safeParse, string } from "valibot";
import {
  createTestClient,
  decodeFunctionData,
  encodeFunctionData,
  encodeFunctionResult,
  getAbiItem,
  hexToBigInt,
  hexToBytes,
  http,
  multicall3Abi,
  padHex,
  parseAbi,
  publicActions,
  walletActions,
  zeroHash,
} from "viem";
import { generatePrivateKey, privateKeyToAccount, privateKeyToAddress } from "viem/accounts";
import { anvil, moonbeamDev } from "viem/chains";
import { afterAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import deriveAddress from "@exactly/common/deriveAddress";
import chain, {
  auditorAbi,
  chains,
  exaAccountFactoryAbi,
  exaAccountFactoryAddress,
  exaPluginAbi,
  firewallAbi,
  marketAbi,
  marketUSDCAddress,
} from "@exactly/common/generated/chain";
import { Address } from "@exactly/common/validation";
import { MATURITY_INTERVAL } from "@exactly/lib";

import database, { credentials } from "../../database";
import createOnesignal from "../../utils/onesignal";
import { bullmq, close as closeRedis } from "../../utils/redis";
import wallet from "../../utils/wallet";
import maturityWorker, { reminders } from "../../workers/maturity/worker";
import { finished, tip } from "../redis";

import type * as publicClientModule from "../../utils/publicClient";
import type { Event } from "@sentry/core";
import type * as sentry from "@sentry/node";

const mocks = vi.hoisted(() => ({
  readContract: vi.fn(),
  other: vi.fn(),
}));

vi.mock("../../utils/publicClient", async (importOriginal) => {
  const { default: publicClient } = await importOriginal<typeof publicClientModule>();
  const { anvil: own } = await import("viem/chains");
  const { chains: networks } = await import("@exactly/common/generated/chain");
  return {
    default: { ...publicClient, readContract: mocks.readContract },
    clients: new Map(
      [...networks.keys()].map((id) => [id, { readContract: id === own.id ? mocks.readContract : mocks.other }]),
    ),
  };
});

type Window = "1h" | "24h";
type CheckDebts = { window: Window };
type ScanChunk = { accounts: Address[]; chunkIndex: number; maturity: number; window: Window };
type SendReminder = { maturity: number; userId: Address; window: Window };
type Position = readonly [bigint, bigint];
type AggregateCall = { allowFailure: boolean; callData: `0x${string}`; target: Address };

const home = network(anvil.id);
const other = network(moonbeamDev.id);

const queue = new Queue<CheckDebts | ScanChunk>("maturity", { connection: bullmq });
const notificationQueue = new Queue<{
  accounts: Address[];
  maturity: number;
  sentryBaggage?: string;
  sentryTrace?: string;
  window: Window;
}>("maturity-notifications", { connection: bullmq });
const coordinatorEvents = new QueueEvents("maturity", { connection: bullmq, lastEventId: await tip(bullmq, queue) });
const worker = maturityWorker({
  bullmq,
  database,
  onesignal: createOnesignal('{"2f79a35c-8b11-4725-84d8-fc096f3f216e":"onesignal"}'),
});
await worker.ready;
const USDC = 1_000_000n;

function insertAccounts(accounts: Address[]) {
  return database.insert(credentials).values(accounts.map((account, index) => credential(account, index)));
}

function credential(account: Address, index: number) {
  return {
    id: `maturity-test-${index}`,
    publicKey: new Uint8Array(),
    factory: account,
    account,
    transports: null,
    kycId: null,
    pandaId: null,
    bridgeId: null,
    source: null,
  };
}

function mockFixedBorrowPositions(account: Address, position: Position) {
  mockFixedBorrowPositionsMany([[account, position]]);
}

function mockFixedBorrowPositionsMany(entries: [Address, Position][]) {
  mocks.readContract.mockImplementation(aggregate(new Map(entries)));
}

function aggregate(positions: Map<Address, Position>) {
  const abi = [getAbiItem({ abi: marketAbi, name: "fixedBorrowPositions" })];
  return ({ args }: { args: readonly [readonly AggregateCall[]] }) =>
    Promise.resolve(
      args[0].map(({ callData }) => {
        const callArguments = decodeFunctionData({ abi, data: callData }).args;
        const position = positions.get(parse(Address, callArguments[1]));
        return {
          success: true,
          returnData: encodeFunctionResult({
            abi,
            functionName: "fixedBorrowPositions",
            result: position ?? [0n, 0n],
          }),
        };
      }),
    );
}

async function readChain() {
  const { default: publicClient, clients } =
    await vi.importActual<typeof publicClientModule>("../../utils/publicClient");
  const otherClient = clients.get(other.id);
  if (!otherClient) throw new Error("other client missing");
  mocks.readContract.mockImplementation((parameters: Parameters<typeof publicClient.readContract>[0]) =>
    publicClient.readContract(parameters),
  );
  mocks.other.mockImplementation((parameters: Parameters<typeof publicClient.readContract>[0]) =>
    otherClient.readContract(parameters),
  );
  return publicClient;
}

function network(id: number) {
  const found = chains.get(id);
  if (!found?.smartAccount) throw new Error("network missing");
  return found;
}

async function register() {
  const owner = parse(Address, privateKeyToAddress(generatePrivateKey()));
  const registered = registration(owner);
  await database.insert(credentials).values(registered.credential);
  onTestFinished(() => database.delete(credentials).where(eq(credentials.id, owner)).then());
  return registered;
}

async function borrow(
  target: typeof home,
  { account, credential: { id: owner } }: Awaited<ReturnType<typeof register>>,
  maturity: number,
  assets: bigint,
) {
  const market = { address: target.marketUSDC, abi: marketAbi } as const;
  const client = createTestClient({ chain: target, mode: "anvil", transport: http() })
    .extend(publicActions)
    .extend(walletActions);
  const keeper = wallet(privateKeyToAccount(generatePrivateKey()), target);
  const usdc = await client.readContract({ ...market, functionName: "asset" });
  if (target === other) {
    await keeper.exaSend(
      { name: "allow", op: "exa.firewall" },
      {
        address: await client.readContract({
          address: await client.readContract({ ...market, functionName: "auditor" }),
          functionName: "firewall",
          abi: auditorAbi,
        }),
        functionName: "allow",
        args: [account, true],
        abi: firewallAbi,
      },
    );
  }
  await keeper.exaSend(
    { name: "create account", op: "exa.account" },
    {
      address: exaAccountFactoryAddress,
      functionName: "createAccount",
      args: [0n, [{ x: hexToBigInt(owner), y: 0n }]],
      abi: exaAccountFactoryAbi,
    },
  );
  await keeper.exaSend(
    { name: "mint", op: "tx.mint" },
    {
      address: usdc,
      functionName: "mint",
      args: [account, 100n * USDC],
      abi: parseAbi(["function mint(address to, uint256 value)"]),
    },
  );
  await keeper.exaSend(
    { name: "poke", op: "exa.poke" },
    { address: account, functionName: "poke", args: [market.address], abi: exaPluginAbi },
  );
  await client.setBalance({ address: account, value: 10n ** 18n });
  await client.impersonateAccount({ address: account });
  const { status } = await client.waitForTransactionReceipt({
    hash: await client.writeContract({
      ...market,
      account,
      functionName: "borrowAtMaturity",
      args: [BigInt(maturity), assets, 2n * assets, account, account],
      gas: 5_000_000n,
    }),
  });
  if (status !== "success") throw new Error("borrow reverted");
  await client.stopImpersonatingAccount({ address: account });
  const [principal, fee] = await client.readContract({
    ...market,
    functionName: "fixedBorrowPositions",
    args: [BigInt(maturity), account],
  });
  return principal + fee;
}

function maturityFor(window: Window) {
  return Math.floor(Date.now() / 1000) + (window === "24h" ? 24 * 3600 - 1800 : 57 * 60);
}

function testAccounts(length: number) {
  return Array.from({ length }, (_, index) =>
    parse(
      Address,
      `0x${BigInt(index + 4096)
        .toString(16)
        .padStart(40, "0")}`,
    ),
  );
}

const registrations = testAccounts(768 * 3 + 1).map((owner) => registration(owner));

function registration(owner: Address) {
  const account = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner), y: zeroHash });
  return {
    account,
    credential: {
      ...credential(account, 0),
      id: owner,
      publicKey: new Uint8Array(hexToBytes(owner)),
      factory: exaAccountFactoryAddress,
    },
  };
}

function nextMaturity() {
  const now = Math.floor(Date.now() / 1000);
  return now - (now % MATURITY_INTERVAL) + MATURITY_INTERVAL;
}

function reminderJobId({ maturity, userId, window }: SendReminder) {
  return `maturity-reminder-${userId}-${maturity}-${window}`;
}

function reminderChunkJobId(maturity: number, window: Window, chunkIndex: number) {
  return `maturity-reminders-${maturity}-${window}-${chunkIndex}`;
}

function scanJobId(maturity: number, window: Window, index: number) {
  return `maturity-scan-${maturity}-${window}-${index}`;
}

async function waitForCompletedJob<T extends object>(target: Queue<T>, id: string) {
  for (let index = 0; index < 500; index += 1) {
    const current = await target.getJob(id);
    if (!current) return;
    const state = await current.getState();
    if (state === "completed") return;
    if (state === "failed") throw new Error(current.failedReason);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  throw new Error("job timed out");
}

async function waitForFailedJob<T extends object>(target: Queue<T>, id: string) {
  for (let index = 0; index < 500; index += 1) {
    const current = await target.getJob(id);
    const state = await current?.getState();
    if (state === "failed") return current;
    if (state === "completed") throw new Error("job completed");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  throw new Error("job timed out");
}

async function coordinate(name: string, data: CheckDebts) {
  const jobId = randomUUID();
  const done = finished(coordinatorEvents, jobId);
  await queue.add(name, data, { attempts: 3, backoff: { type: "exponential", delay: 1000 }, jobId });
  await done;
}

async function scan(data: ScanChunk) {
  const jobId = scanJobId(data.maturity, data.window, data.chunkIndex);
  const done = finished(coordinatorEvents, jobId);
  await queue.add("scan-chunk", data, { attempts: 3, backoff: { type: "exponential", delay: 1000 }, jobId });
  return done;
}

async function checkDone(name: string, data: CheckDebts, wait = true) {
  await coordinate(name, data);
  if (wait && name === "check-debts") await waitForScanJobs(nextMaturity(), data.window);
}

async function checkDoneAt(name: string, maturity: number, window: Window) {
  const start = performance.now();
  vi.spyOn(Date, "now").mockImplementation(
    () => (maturity - (window === "24h" ? 23 * 3600 + 30 * 60 : 57 * 60)) * 1000 + performance.now() - start,
  );
  try {
    await checkDone(name, { window }, false);
    if (name === "check-debts") {
      await waitForScanJobs(maturity, window);
      if (!(await notificationQueue.isPaused()))
        await vi.waitUntil(
          () =>
            notificationJobs().then((jobs) =>
              jobs.every((job) => job.data.maturity !== maturity || job.data.window !== window),
            ),
          10_000,
        );
    }
  } finally {
    vi.mocked(Date.now).mockRestore();
  }
}

async function addReminder(data: SendReminder, attempts = 1) {
  const job = await notificationQueue.add(
    "send-maturity-reminders",
    { accounts: [data.userId], maturity: data.maturity, window: data.window },
    {
      jobId: reminderJobId(data),
      attempts,
      backoff: { type: "fixed", delay: 1 },
    },
  );
  if (!job.id) throw new Error("job id missing");
  return job.id;
}

async function reminderDone(data: SendReminder, attempts = 1) {
  return waitForCompletedJob(notificationQueue, await addReminder(data, attempts));
}

async function expectFailedReminder(data: SendReminder, attempts = 1) {
  return waitForFailedJob(notificationQueue, await addReminder(data, attempts));
}

function notificationJobs() {
  return notificationQueue.getJobs(["waiting", "active", "delayed"]);
}

function scanJobs() {
  return queue.getJobs(["waiting", "active", "delayed", "completed", "failed"]);
}

async function scanChunks(maturity: number, window: Window) {
  const jobs = await scanJobs();
  return jobs
    .filter(isScanJob)
    .filter((job) => job.data.maturity === maturity && job.data.window === window)
    .toSorted((first, second) => first.data.chunkIndex - second.data.chunkIndex)
    .map((job) => ({ id: job.id, accounts: job.data.accounts }));
}

function isScanJob(job: Job<CheckDebts | ScanChunk>): job is Job<ScanChunk> {
  return job.name === "scan-chunk";
}

async function waitForScanJobs(maturity: number, window: Window) {
  await vi.waitUntil(
    () =>
      scanJobs().then((jobs) =>
        Promise.all(
          jobs
            .filter(isScanJob)
            .filter((job) => job.data.maturity === maturity && job.data.window === window)
            .map((job) => job.getState()),
        ).then(
          (states) =>
            states.length > 0 &&
            states.every(
              (state) => !["waiting", "active", "delayed", "prioritized", "waiting-children"].includes(state),
            ),
        ),
      ),
    10_000,
  );
}

describe("worker", () => {
  const sendPushNotification = sendPushNotificationMock;

  function expectSentReminder(userId: Address, maturity: number, window: Window, ttl?: number) {
    const [notification] = sendPushNotification.mock.lastCall ?? [];
    expect(notification).toMatchObject({
      userId,
      headings: {
        en: "Payment due soon",
        es: "Vencimiento próximo", // cspell:ignore Vencimiento próximo
        pt: "Vencimento próximo", // cspell:ignore Vencimento próximo
      },
      contents: {
        en:
          window === "24h"
            ? "Your debt is due in 24 hours. Repay now to avoid penalties."
            : "Your debt is due in 1 hour. Repay now to avoid penalties.",
        es:
          window === "24h"
            ? "Tu deuda vence en 24 horas. Repágala ahora para evitar penalidades."
            : "Tu deuda vence en 1 hora. Repágala ahora para evitar penalidades.", // cspell:ignore deuda vence Repágala ahora evitar penalidades
        pt:
          window === "24h"
            ? "Sua dívida vence em 24 horas. Pague agora para evitar penalidades."
            : "Sua dívida vence em 1 hora. Pague agora para evitar penalidades.", // cspell:ignore dívida vence Pague evitar penalidades
      },
    });
    expect(notification?.idempotencyKey).toMatch(/^[\da-f]{8}-[\da-f]{4}-5[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u);
    expect(notification?.topic).toBe(`maturity/${maturity}`);
    if (ttl !== undefined) expect(notification?.ttl).toBe(ttl);
  }

  afterAll(async () => {
    const results = [
      ...(await Promise.allSettled([
        coordinatorEvents.close(),
        queue.close(),
        notificationQueue.close(),
        worker.close(),
      ])),
      ...(await Promise.allSettled([closeRedis()])),
    ];
    const errors = results.flatMap((result) => (result.status === "rejected" ? Array.of<unknown>(result.reason) : []));
    if (errors.length > 0) throw new AggregateError(errors, "failed to close maturity test resources");
  });

  beforeEach(async () => {
    await Promise.all([queue.pause(), notificationQueue.pause()]);
    await vi.waitUntil(
      async () => (await queue.getActiveCount()) + (await notificationQueue.getActiveCount()) === 0,
      10_000,
    );
    await Promise.all(["check-debts-24h", "check-debts-1h"].map((id) => queue.removeJobScheduler(id)));
    await Promise.all([queue.obliterate(), notificationQueue.obliterate()]);
    await database.delete(credentials).where(
      or(
        like(credentials.id, "maturity-test-%"),
        inArray(
          credentials.id,
          registrations.map(({ credential: { id } }) => id),
        ),
      ),
    );
    await Promise.all([queue.resume(), notificationQueue.resume()]);
    vi.clearAllMocks();
    mocks.other.mockImplementation(aggregate(new Map()));
    sendPushNotification.mockReset();
    sendPushNotification.mockResolvedValue({});
  });

  it("schedules checks on start after one failure", async () => {
    const setGlobalConcurrency = vi
      .spyOn(Queue.prototype, "setGlobalConcurrency")
      .mockRejectedValueOnce(new Error("redis error"));
    const started = maturityWorker({
      bullmq,
      database,
      onesignal: createOnesignal('{"2f79a35c-8b11-4725-84d8-fc096f3f216e":"onesignal"}'),
    });
    try {
      await started.ready;
    } finally {
      setGlobalConcurrency.mockRestore();
      await started.close();
    }

    const schedulers = await queue.getJobSchedulers();
    expect(schedulers.map(({ key }) => key).toSorted()).toStrictEqual(["check-debts-1h", "check-debts-24h"]);
  });

  it("fails start after two failures", async () => {
    const setGlobalConcurrency = vi
      .spyOn(Queue.prototype, "setGlobalConcurrency")
      .mockRejectedValueOnce(new Error("redis error"))
      .mockRejectedValueOnce(new Error("redis down"));
    const started = maturityWorker({
      bullmq,
      database,
      onesignal: createOnesignal('{"2f79a35c-8b11-4725-84d8-fc096f3f216e":"onesignal"}'),
    });
    try {
      await expect(started.ready).rejects.toThrow("redis down");
    } finally {
      setGlobalConcurrency.mockRestore();
      await started.close();
    }

    expect(await queue.getJobSchedulers()).toHaveLength(0);
  });

  it("limits reminder jobs to three across workers", async () => {
    await notificationQueue.removeGlobalConcurrency();
    const started = maturityWorker({
      bullmq,
      database,
      onesignal: createOnesignal('{"2f79a35c-8b11-4725-84d8-fc096f3f216e":"onesignal"}'),
    });
    try {
      await started.ready;
    } finally {
      await started.close();
    }

    await expect(notificationQueue.getGlobalConcurrency()).resolves.toBe(3);
  });

  it("schedules maturity checks", async () => {
    const maturity = nextMaturity();
    const every = MATURITY_INTERVAL * 1000;
    const upsertJobScheduler = vi.spyOn(Queue.prototype, "upsertJobScheduler");
    vi.spyOn(Date, "now").mockReturnValue((maturity - 25 * 3600) * 1000);
    try {
      await reminders(queue);
      expect(upsertJobScheduler).toHaveBeenCalledWith(
        "check-debts-24h",
        {
          every,
          offset: -24 * 3600 * 1000,
          startDate: (maturity - 24 * 3600) * 1000,
        },
        { name: "check-debts", data: { window: "24h" } },
      );
      expect(upsertJobScheduler).toHaveBeenCalledWith(
        "check-debts-1h",
        {
          every,
          offset: -3600 * 1000,
          startDate: (maturity - 3600) * 1000,
        },
        { name: "check-debts", data: { window: "1h" } },
      );
      const scheduler24h = await queue.getJobScheduler("check-debts-24h");
      expect(scheduler24h).toMatchObject({
        key: "check-debts-24h",
        name: "check-debts",
        every: MATURITY_INTERVAL * 1000,
        next: (maturity - 24 * 3600) * 1000,
        offset: -24 * 3600 * 1000,
      });
      expect(scheduler24h?.template?.data).toStrictEqual({ window: "24h" });
      const scheduler1h = await queue.getJobScheduler("check-debts-1h");
      expect(scheduler1h).toMatchObject({
        key: "check-debts-1h",
        name: "check-debts",
        every: MATURITY_INTERVAL * 1000,
        next: (maturity - 3600) * 1000,
        offset: -3600 * 1000,
      });
      expect(scheduler1h?.template?.data).toStrictEqual({ window: "1h" });
      await reminders(queue);
      expect(await queue.getJobSchedulers()).toHaveLength(2);
    } finally {
      upsertJobScheduler.mockRestore();
      vi.mocked(Date.now).mockRestore();
    }
  });

  it("enqueues reminder job with debt in single market", async () => {
    const account = parse(Address, "0x1234567890123456789012345678901234567890");
    const window = "24h";
    const maturity = nextMaturity();

    await notificationQueue.pause();
    await insertAccounts([account]);
    mockFixedBorrowPositions(account, [100n * USDC, 0n]);

    await checkDoneAt("check-debts", maturity, window);

    expect(mocks.readContract).toHaveBeenCalledWith(
      expect.objectContaining({
        address: chain.contracts.multicall3.address,
        abi: multicall3Abi,
        functionName: "aggregate3",
        args: [
          expect.arrayContaining([
            {
              target: marketUSDCAddress,
              allowFailure: true,
              callData: encodeFunctionData({
                abi: marketAbi,
                functionName: "fixedBorrowPositions",
                args: [BigInt(maturity), account],
              }),
            },
          ]),
        ],
      }),
    );
    expect(sendPushNotification).not.toHaveBeenCalled();
    const jobs = await notificationJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.id).toBe(reminderChunkJobId(maturity, window, 0));
    expect(jobs[0]?.name).toBe("send-maturity-reminders");
    expect(jobs[0]?.data).toMatchObject({
      accounts: [account],
      maturity,
      window,
    });
    expect(jobs[0]?.data.sentryTrace).toMatch(/^[0-9a-f]{32}-[0-9a-f]{16}-[01]$/);
    expect(jobs[0]?.data.sentryBaggage).toMatch(/(?:^|,)sentry-trace_id=[0-9a-f]{32}(?:,|$)/);
    expect(jobs[0]?.data.sentryBaggage).toMatch(/(?:^|,)sentry-transaction=[^,]+(?:,|$)/);
    expect(jobs[0]?.data.sentryBaggage).toMatch(/(?:^|,)sentry-sampled=(?:true|false)(?:,|$)/);
  });

  it("retains completed reminder jobs so the planner does not enqueue duplicates", async () => {
    const account = parse(Address, "0x1234567890123456789012345678901234567890");
    const window = "24h";
    const maturity = nextMaturity();

    await insertAccounts([account]);
    mockFixedBorrowPositions(account, [100n * USDC, 0n]);

    await checkDoneAt("check-debts", maturity, window);
    await vi.waitUntil(() => sendPushNotification.mock.calls.length === 1, 5000);
    const completed = await notificationQueue.getJob(reminderChunkJobId(maturity, window, 0));
    expect(await completed?.getState()).toBe("completed");
    expect(completed?.opts.removeOnComplete).toStrictEqual({ age: 31 * 86_400, count: 100_000 });
    await notificationQueue.pause();
    sendPushNotification.mockClear();
    await checkDoneAt("check-debts", maturity, window);

    expect(await notificationJobs()).toHaveLength(0);
    expect(sendPushNotification).not.toHaveBeenCalled();
  });

  it("ignores position with principal = 0 and fee = 0", async () => {
    const account = parse(Address, "0x1234567890123456789012345678901234567890");
    const maturity = nextMaturity();

    await notificationQueue.pause();
    await insertAccounts([account]);
    mockFixedBorrowPositions(account, [0n, 0n]);

    await checkDoneAt("check-debts", maturity, "24h");

    expect(await notificationJobs()).toHaveLength(0);
    expect(sendPushNotification).not.toHaveBeenCalled();
  });

  it("starts a trace for each scheduled check", async () => {
    const maturity = nextMaturity();
    const { startSpan: realStartSpan } = await vi.importActual<typeof sentry>("@sentry/node");
    const traces: string[] = [];
    const processing: ReturnType<typeof spanToJSON>[] = [];
    vi.mocked(startSpan).mockImplementation(((options, callback) =>
      realStartSpan(options, (span) => {
        if (options.name === "check-debts worker") traces.push(spanToJSON(span).trace_id);
        if (options.name === "maturity.worker") processing.push(spanToJSON(span));
        return callback(span);
      })) as typeof startSpan);
    try {
      await checkDoneAt("check-debts", maturity, "24h");
      await checkDoneAt("check-debts", maturity, "1h");
    } finally {
      vi.mocked(startSpan).mockRestore();
    }

    expect(traces).toHaveLength(2);
    expect(new Set(traces).size).toBe(2);
    expect(new Set(processing.map(({ trace_id }) => trace_id))).toStrictEqual(new Set(traces));
    for (const span of processing) {
      expect(span).toMatchObject({
        name: "maturity.worker",
        attributes: { "sentry.op": "queue.process", "messaging.destination.name": "maturity" },
      });
    }
  });

  it("handles position with principal = 0 and fee > 0", async () => {
    const account = parse(Address, "0x1234567890123456789012345678901234567890");
    const window = "24h";
    const maturity = nextMaturity();

    await notificationQueue.pause();
    await insertAccounts([account]);
    mockFixedBorrowPositions(account, [0n, 2n * USDC]);

    await checkDoneAt("check-debts", maturity, window);

    const jobs = await notificationJobs();
    expect(jobs.flatMap((job) => job.data.accounts)).toStrictEqual([account]);
    expect(sendPushNotification).not.toHaveBeenCalled();
  });

  it("ignores debt below minimum usd amount", async () => {
    const account = parse(Address, "0x1234567890123456789012345678901234567890");
    const maturity = nextMaturity();

    await notificationQueue.pause();
    await insertAccounts([account]);
    mockFixedBorrowPositions(account, [2n * USDC - 1n, 0n]);

    await checkDoneAt("check-debts", maturity, "24h");

    expect(await notificationJobs()).toHaveLength(0);
    expect(sendPushNotification).not.toHaveBeenCalled();
  });

  it("derives maturity for scheduled jobs", async () => {
    const account = parse(Address, "0x1234567890123456789012345678901234567890");
    const maturity = nextMaturity();
    vi.spyOn(Date, "now").mockReturnValue((maturity - 57 * 60) * 1000);
    try {
      await notificationQueue.pause();
      await insertAccounts([account]);
      mockFixedBorrowPositions(account, [100n * USDC, 0n]);

      await checkDone("check-debts", { window: "1h" });

      const jobs = await notificationJobs();
      expect(jobs).toHaveLength(1);
      expect(jobs[0]?.data).toMatchObject({ accounts: [account], maturity, window: "1h" });
      expect(jobs[0]?.data.sentryTrace).toMatch(/^[0-9a-f]{32}-[0-9a-f]{16}-[01]$/);
      expect(jobs[0]?.data.sentryBaggage).toMatch(/(?:^|,)sentry-trace_id=[0-9a-f]{32}(?:,|$)/);
      expect(jobs[0]?.data.sentryBaggage).toMatch(/(?:^|,)sentry-transaction=[^,]+(?:,|$)/);
      expect(jobs[0]?.data.sentryBaggage).toMatch(/(?:^|,)sentry-sampled=(?:true|false)(?:,|$)/);
      expect(sendPushNotification).not.toHaveBeenCalled();
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
  });

  it.each<{ seconds: number; window: Window }>([
    { window: "24h", seconds: 24 * 3600 },
    { window: "1h", seconds: 3600 },
  ])("processes planner job at the exact $window scheduler boundary", async ({ seconds, window }) => {
    const account = parse(Address, "0x1234567890123456789012345678901234567890");
    const maturity = nextMaturity();
    vi.spyOn(Date, "now").mockReturnValue((maturity - seconds) * 1000);
    try {
      await notificationQueue.pause();
      await insertAccounts([account]);
      mockFixedBorrowPositions(account, [100n * USDC, 0n]);

      await checkDone("check-debts", { window });

      const jobs = await notificationJobs();
      expect(jobs.flatMap((job) => job.data.accounts)).toStrictEqual([account]);
      expect(sendPushNotification).not.toHaveBeenCalled();
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
  });

  it("enqueues reminder job with debt only on another network", async () => {
    const borrower = await register();
    const { account } = borrower;
    const window = "24h";
    const maturity = nextMaturity();
    await expect(borrow(other, borrower, maturity, 5n * USDC)).resolves.toBeGreaterThanOrEqual(5n * USDC);

    await notificationQueue.pause();
    await readChain();

    await scan({ accounts: [account], chunkIndex: 0, maturity, window });

    expect(mocks.other).toHaveBeenCalledWith(
      expect.objectContaining({
        address: other.contracts?.multicall3?.address,
        abi: multicall3Abi,
        functionName: "aggregate3",
        args: [
          expect.arrayContaining([
            {
              target: other.marketUSDC,
              allowFailure: true,
              callData: encodeFunctionData({
                abi: marketAbi,
                functionName: "fixedBorrowPositions",
                args: [BigInt(maturity), account],
              }),
            },
          ]),
        ],
      }),
    );
    expect(sendPushNotification).not.toHaveBeenCalled();
    const jobs = await notificationJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.id).toBe(reminderChunkJobId(maturity, window, 0));
    expect(jobs[0]?.data).toStrictEqual({
      accounts: [account],
      maturity,
      sentryBaggage: expect.any(String) as string,
      sentryTrace: expect.any(String) as string,
      window,
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("adds debt across networks before checking the threshold", async () => {
    const [due, small] = await Promise.all([register(), register()]);
    const window = "24h";
    const maturity = nextMaturity();
    const debts = await Promise.all(
      (
        [
          [due, (3n * USDC) / 2n],
          [small, USDC / 2n],
        ] as const
      ).map(([borrower, assets]) =>
        Promise.all([home, other].map((target) => borrow(target, borrower, maturity, assets))),
      ),
    );
    expect(debts.map((networks) => networks.map((debt) => debt > 0n && debt < 2n * USDC))).toStrictEqual([
      [true, true],
      [true, true],
    ]);
    expect(debts.map((networks) => networks.reduce((total, debt) => total + debt, 0n) >= 2n * USDC)).toStrictEqual([
      true,
      false,
    ]);

    await notificationQueue.pause();
    await readChain();

    await scan({ accounts: [due.account, small.account], chunkIndex: 0, maturity, window });

    const jobs = await notificationJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.data).toStrictEqual({
      accounts: [due.account],
      maturity,
      sentryBaggage: expect.any(String) as string,
      sentryTrace: expect.any(String) as string,
      window,
    });
    expect(captureException).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
  });

  it("keeps reminders from healthy networks when another network fails on the last attempt", async () => {
    const borrower = await register();
    const { account } = borrower;
    const window = "24h";
    const maturity = nextMaturity();
    await expect(borrow(home, borrower, maturity, 5n * USDC)).resolves.toBeGreaterThanOrEqual(5n * USDC);

    await notificationQueue.pause();
    await readChain();
    mocks.other.mockRejectedValue(new Error("other down"));

    await scan({ accounts: [account], chunkIndex: 0, maturity, window });

    const failure = [
      new AggregateError([new Error("other down")], "fixed borrow position call failed"),
      { level: "error", extra: { accounts: 1, chainIds: [other.id], kind: "rpc", maturity, window } },
    ];
    const retry = [
      new Error("rpc failed"),
      { level: "error", extra: { job: { accounts: [account], chunkIndex: 0, maturity, window } } },
    ];
    expect(vi.mocked(captureException).mock.calls).toStrictEqual([failure, retry, failure, retry, failure]);
    const jobs = await notificationJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.id).toBe(reminderChunkJobId(maturity, window, 0));
    expect(jobs[0]?.data).toStrictEqual({
      accounts: [account],
      maturity,
      sentryBaggage: expect.any(String) as string,
      sentryTrace: expect.any(String) as string,
      window,
    });
    expect(sendPushNotification).not.toHaveBeenCalled();
  });

  it("fails when every network fails on the last attempt", async () => {
    const account = parse(Address, "0x1234567890123456789012345678901234567890");
    const window = "24h";
    const maturity = maturityFor(window);

    await notificationQueue.pause();
    mocks.readContract.mockRejectedValue(new Error("home down"));
    mocks.other.mockRejectedValue(new Error("other down"));

    await expect(scan({ accounts: [account], chunkIndex: 0, maturity, window })).rejects.toThrow("rpc failed");
    await vi.waitUntil(() => vi.mocked(captureException).mock.calls.length === 6, 5000);

    const failure = [
      new AggregateError(
        [...chains.keys()].map((id) => new Error(id === home.id ? "home down" : "other down")),
        "fixed borrow position call failed",
      ),
      {
        level: "error",
        extra: { accounts: 1, chainIds: [...chains.keys()].toSorted((a, b) => a - b), kind: "rpc", maturity, window },
      },
    ];
    const retry = [
      new Error("rpc failed"),
      { level: "error", extra: { job: { accounts: [account], chunkIndex: 0, maturity, window } } },
    ];
    expect(vi.mocked(captureException).mock.calls).toStrictEqual([failure, retry, failure, retry, failure, retry]);
    await expect(notificationJobs()).resolves.toHaveLength(0);
    expect(sendPushNotification).not.toHaveBeenCalled();
  });

  it("publishes home debt after retrying a failing network", async () => {
    const borrowers = await Promise.all([register(), register()]);
    const [{ account }, { account: failing }] = borrowers;
    const window = "24h";
    const maturity = nextMaturity();
    const debts = await Promise.all(borrowers.map((borrower) => borrow(home, borrower, maturity, 5n * USDC)));
    expect(debts.every((debt) => debt >= 5n * USDC)).toBe(true);

    await notificationQueue.pause();
    const publicClient = await readChain();
    mocks.readContract.mockImplementation((call: { args: readonly [readonly AggregateCall[]] }) =>
      (publicClient.readContract as (parameters: typeof call) => Promise<object[]>)(call).then((results) =>
        results.toSpliced(1, 1, { success: false, returnData: "0x" }),
      ),
    );
    mocks.other.mockRejectedValue(new Error("other down"));

    await scan({ accounts: [account, failing], chunkIndex: 0, maturity, window });

    const { calls } = vi.mocked(captureException).mock;
    expect(calls).toHaveLength(5);
    expect(calls.filter(([error]) => error instanceof AggregateError)).toStrictEqual(
      Array.from({ length: 3 }, () => [
        new AggregateError([new Error("other down")], "fixed borrow position call failed"),
        {
          level: "error",
          extra: {
            accounts: 2,
            chainIds: [home.id, other.id].toSorted((a, b) => a - b),
            kind: "rpc",
            maturity,
            window,
          },
        },
      ]),
    );
    expect(captureException).toHaveBeenCalledWith(new Error("rpc failed"), {
      level: "error",
      extra: { job: { accounts: [account, failing], chunkIndex: 0, maturity, window } },
    });
    const jobs = await notificationJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.data).toStrictEqual({
      accounts: [account],
      maturity,
      sentryBaggage: expect.any(String) as string,
      sentryTrace: expect.any(String) as string,
      window,
    });
    expect(sendPushNotification).not.toHaveBeenCalled();
  });

  it("retries rpc failures without duplicating reminder jobs", async () => {
    const first = parse(Address, "0x1234567890123456789012345678901234567890");
    const second = parse(Address, "0x1234567890123456789012345678901234567891");
    const window = "24h";
    const maturity = maturityFor(window);

    await notificationQueue.pause();
    let failed = false;
    mocks.readContract.mockImplementation(({ args }: { args: readonly [readonly AggregateCall[]] }) =>
      Promise.resolve(
        args[0].map(({ callData }) => {
          const callArguments = decodeFunctionData({ abi: marketAbi, data: callData }).args;
          if (parse(Address, callArguments[1]) === first && !failed) {
            failed = true;
            return { success: false, returnData: "0x" as const };
          }
          return {
            success: true,
            returnData: encodeFunctionResult({
              abi: marketAbi,
              functionName: "fixedBorrowPositions",
              result: [100n * USDC, 0n],
            }),
          };
        }),
      ),
    );

    const job = await queue.add(
      "scan-chunk",
      { accounts: [first, second], chunkIndex: 0, maturity, window },
      { attempts: 2, backoff: { type: "fixed", delay: 0 } },
    );
    if (!job.id) throw new Error("job id missing");
    await waitForCompletedJob(queue, job.id);

    const jobs = await notificationJobs();
    expect(jobs.flatMap((reminder) => reminder.data.accounts).toSorted()).toStrictEqual([first, second].toSorted());
    expect(sendPushNotification).not.toHaveBeenCalled();
    expect(vi.mocked(captureException)).toHaveBeenCalledWith(expect.any(Error), {
      level: "error",
      extra: { accounts: 2, chainIds: [home.id], kind: "rpc", maturity, window },
    });
  });

  it("reports each failed job with its own breadcrumbs", async () => {
    const accounts = testAccounts(2);
    const window: Window = "24h";
    const maturity = maturityFor(window);
    const names = new Map(accounts.map((account, index) => [account, `job ${index}`]));
    const name = ({ args }: { args: readonly [readonly AggregateCall[]] }) =>
      args[0]
        .map(({ callData }) =>
          names.get(parse(Address, decodeFunctionData({ abi: marketAbi, data: callData }).args[1])),
        )
        .join(",");
    const reported: Event[] = [];
    const unsubscribe = getClient()?.on("beforeSendEvent", (event) => {
      if (event.type === undefined) reported.push(event);
    });
    mocks.readContract.mockImplementation((call: Parameters<typeof name>[0]) => {
      addBreadcrumb({ category: "maturity-test", message: name(call) });
      return Promise.reject(new Error(`${name(call)} rpc down`));
    });
    mocks.other.mockImplementation((call: Parameters<typeof name>[0]) =>
      Promise.reject(new Error(`${name(call)} other down`)),
    );

    try {
      const jobs = accounts.map((account, index) => ({
        name: "scan-chunk",
        data: { accounts: [account], chunkIndex: index, maturity, window },
        opts: { jobId: scanJobId(maturity, window, index), attempts: 3, backoff: { type: "exponential", delay: 1000 } },
      }));
      const outcomes = jobs.map(({ opts: { jobId } }) => finished(coordinatorEvents, jobId));
      await queue.addBulk(jobs);
      await Promise.all(outcomes.map((outcome) => expect(outcome).rejects.toThrow("rpc failed")));
      const events = await vi.waitUntil(() => {
        const failures = [...names.values()].map((job) =>
          reported.filter(({ exception }) => exception?.values?.some(({ value }) => value === `${job} rpc down`)),
        );
        return failures.every((attempts) => attempts.length === 3) && failures;
      }, 10_000);

      expect(
        events.map((attempts) =>
          attempts.map((event) =>
            event.breadcrumbs?.filter(({ category }) => category === "maturity-test").map(({ message }) => message),
          ),
        ),
      ).toStrictEqual([...names.values()].map((job) => [[job], [job], [job]]));
    } finally {
      unsubscribe?.();
    }
  });

  it("reports a job whose completion fails without a stored scope", async () => {
    const [account] = testAccounts(1);
    if (!account) throw new Error("account missing");
    const window: Window = "24h";
    const maturity = maturityFor(window);
    const data = { accounts: [account], chunkIndex: 0, maturity, window };
    const jobId = scanJobId(maturity, window, 0);
    const lost = new Error("Missing lock for job lost. moveToFinished");
    const moveToCompleted = vi.spyOn(Job.prototype, "moveToCompleted").mockRejectedValueOnce(lost);
    await readChain();

    try {
      const outcome = finished(coordinatorEvents, jobId);
      await queue.add("scan-chunk", data, { jobId, attempts: 3, backoff: { type: "exponential", delay: 1000 } });
      await outcome;

      expect(moveToCompleted).toHaveBeenCalledTimes(2);
      expect(captureException).toHaveBeenCalledWith(lost, { level: "error", extra: { job: data } });
    } finally {
      moveToCompleted.mockRestore();
    }
  });

  it("reports a job that rejects with a non-error without a stored scope", async () => {
    const account = parse(Address, "0x1234567890123456789012345678901234567890");
    const window: Window = "24h";
    const maturity = maturityFor(window);
    const data = { accounts: [account], maturity, window };
    const jobId = reminderChunkJobId(maturity, window, 0);
    const events = new QueueEvents("maturity-notifications", {
      connection: bullmq,
      lastEventId: await tip(bullmq, notificationQueue),
    });
    const updateData = vi.spyOn(Job.prototype, "updateData").mockRejectedValueOnce("valkey down");
    sendPushNotification.mockRejectedValueOnce(new Error("onesignal error"));

    try {
      await events.waitUntilReady();
      const outcome = finished(events, jobId);
      await notificationQueue.add("send-maturity-reminders", data, {
        jobId,
        attempts: 3,
        backoff: { type: "exponential", delay: 1000 },
      });
      await outcome;

      expect(updateData).toHaveBeenCalledOnce();
      expect(captureException).toHaveBeenCalledWith("valkey down", { level: "error", extra: { job: data } });
    } finally {
      updateData.mockRestore();
      await events.close();
    }
  });

  it("does not duplicate queued reminders on planner retry", async () => {
    const [first, second] = testAccounts(2);
    if (!first || !second) throw new Error("accounts missing");
    const window = "24h";
    const maturity = nextMaturity();

    await notificationQueue.pause();
    await insertAccounts([first, second]);
    mockFixedBorrowPositionsMany([
      [first, [100n * USDC, 0n]],
      [second, [100n * USDC, 0n]],
    ]);

    await checkDoneAt("check-debts", maturity, window);
    await checkDoneAt("check-debts", maturity, window);

    const jobs = await notificationJobs();
    expect(jobs.flatMap((job) => job.data.accounts).toSorted()).toStrictEqual([first, second].toSorted());
    expect(sendPushNotification).not.toHaveBeenCalled();
  });

  it("processes two scan chunks of 768 accounts", async () => {
    const window = "24h";
    const maturity = nextMaturity();
    const accounts = testAccounts(769);

    await notificationQueue.pause();
    await insertAccounts(accounts);
    mockFixedBorrowPositionsMany(accounts.map((account) => [account, [100n * USDC, 0n]]));

    await checkDoneAt("check-debts", maturity, window);

    const jobs = await notificationJobs();
    expect(jobs.flatMap((job) => job.data.accounts).toSorted()).toStrictEqual(accounts.toSorted());
    const all = await scanJobs();
    const scans = all.filter(isScanJob).filter((job) => job.data.maturity === maturity && job.data.window === window);
    const ordered = scans.toSorted((first, second) => first.data.chunkIndex - second.data.chunkIndex);
    expect(ordered.length).toBeGreaterThanOrEqual(2);
    expect(ordered.slice(0, -1).map((job) => job.data.accounts.length)).toStrictEqual(
      ordered.slice(0, -1).map(() => 768),
    );
    expect(ordered.at(-1)?.data.accounts.length).toBeLessThanOrEqual(768);
    expect(ordered.at(-1)?.data.accounts.length).toBeGreaterThan(0);
    expect(ordered.map((job) => job.data.chunkIndex)).toStrictEqual(ordered.map((_, index) => index));
    const scanned = ordered.flatMap((job) => job.data.accounts);
    expect(new Set(scanned).size).toBe(scanned.length);
    expect(sendPushNotification).not.toHaveBeenCalled();
  });

  it("coordinates scan chunks with deterministic payloads", async () => {
    const window = "24h";
    const maturity = nextMaturity();
    const accounts = testAccounts(51);

    await notificationQueue.pause();
    await insertAccounts(accounts);
    const expected = await database.query.credentials
      .findMany({
        columns: { account: true },
        where: inArray(credentials.account, accounts),
        orderBy: credentials.account,
      })
      .then((rows) => rows.map(({ account }) => parse(Address, account)));
    mockFixedBorrowPositionsMany(accounts.map((account) => [account, [100n * USDC, 0n]]));

    await checkDoneAt("check-debts", maturity, window);
    await waitForScanJobs(maturity, window);
    const extra = parse(Address, "0x9999999999999999999999999999999999999999");
    await database.insert(credentials).values(credential(extra, 999));

    const scans = await scanJobs();
    const jobs = scans
      .filter(isScanJob)
      .filter((job) => job.data.maturity === maturity && job.data.window === window)
      .toSorted((first, second) => first.data.chunkIndex - second.data.chunkIndex);
    const scheduled = jobs.flatMap((job) => job.data.accounts);
    const chunks = Array.from({ length: Math.ceil(scheduled.length / 768) }, (_, index) =>
      scheduled.slice(index * 768, (index + 1) * 768),
    );
    const selected = new Set(scheduled);
    expect(jobs.map((job) => job.id)).toStrictEqual(chunks.map((_, index) => scanJobId(maturity, window, index)));
    expect(jobs.map((job) => job.data.chunkIndex)).toStrictEqual(chunks.map((_, index) => index));
    expect(jobs.map((job) => job.data.accounts)).toStrictEqual(chunks);
    expect(scheduled.filter((account) => accounts.includes(account))).toStrictEqual(expected);
    expect(selected.size).toBe(scheduled.length);
    expect(accounts.every((account) => scheduled.includes(account))).toBe(true);
    expect(scheduled).not.toContain(extra);
    expect(sendPushNotification).not.toHaveBeenCalled();
  });

  it("completes the coordinator while chunk rpc work is pending", async () => {
    const account = testAccounts(1)[0];
    if (!account) throw new Error("account missing");
    const window = "24h";
    const maturity = nextMaturity();
    const publicClient = await readChain();
    const pending = Promise.withResolvers<boolean>();
    vi.spyOn(Date, "now").mockReturnValue((maturity - 23 * 3600 - 30 * 60) * 1000);
    try {
      await insertAccounts([account]);
      await notificationQueue.pause();
      const reads: Address[][] = [];
      mocks.readContract.mockImplementation(
        (
          parameters: Parameters<typeof publicClient.readContract>[0] & { args: readonly [readonly AggregateCall[]] },
        ) => {
          const accounts = parameters.args[0].map(({ callData }) =>
            parse(Address, decodeFunctionData({ abi: marketAbi, data: callData }).args[1]),
          );
          reads.push(accounts);
          return pending.promise.then(() => publicClient.readContract(parameters));
        },
      );
      await coordinate("check-debts", { window });
      await vi.waitUntil(() => reads.some((accounts) => accounts.includes(account)), 5000);
      expect(reads.filter((accounts) => accounts.includes(account))).toHaveLength(1);
      vi.mocked(Date.now).mockRestore();
      pending.resolve(true);
      await waitForScanJobs(maturity, window);
      expect(vi.mocked(captureException)).not.toHaveBeenCalled();
    } finally {
      pending.resolve(true);
      if (vi.isMockFunction(Date.now)) vi.mocked(Date.now).mockRestore();
    }
  });

  it("limits concurrent scan chunks to three", async () => {
    const accounts = testAccounts(4);
    const window = "24h";
    const maturity = maturityFor(window);
    let active = 0;
    let maximum = 0;

    await notificationQueue.pause();
    mocks.readContract.mockImplementation(
      ({ args }: { args: readonly [readonly AggregateCall[]] }) =>
        new Promise((resolve) => {
          active += 1;
          maximum = Math.max(maximum, active);
          setTimeout(() => {
            active -= 1;
            resolve(
              args[0].map(() => ({
                success: true,
                returnData: encodeFunctionResult({
                  abi: marketAbi,
                  functionName: "fixedBorrowPositions",
                  result: [0n, 0n],
                }),
              })),
            );
          }, 25);
        }),
    );
    const jobs = await queue.addBulk(
      accounts.map((account, index) => ({
        name: "scan-chunk",
        data: { accounts: [account], chunkIndex: index, maturity, window },
        opts: { jobId: scanJobId(maturity, window, index), attempts: 1 },
      })),
    );
    await Promise.all(
      jobs.map((job) => {
        if (!job.id) throw new Error("job id missing");
        return waitForCompletedJob(queue, job.id);
      }),
    );

    expect(maximum).toBeLessThanOrEqual(3);
  });

  it("does not duplicate scan chunks when the coordinator retries", async () => {
    const window = "24h";
    const maturity = nextMaturity();
    const registered = registrations.slice(0, 51 + 768);
    const accounts = registered.map(({ account }) => account);

    await notificationQueue.pause();
    await database.insert(credentials).values(registered.slice(0, 51).map(({ credential: row }) => row));
    await readChain();

    await checkDoneAt("check-debts", maturity, window);
    const planned = await scanChunks(maturity, window);
    await database.insert(credentials).values(registered.slice(51).map(({ credential: row }) => row));
    await checkDoneAt("check-debts", maturity, window);
    const chunks = await scanChunks(maturity, window);
    const scanned = chunks.flatMap((chunk) => chunk.accounts);

    expect(planned.map(({ id }) => id)).toStrictEqual(planned.map((_, index) => scanJobId(maturity, window, index)));
    expect(
      accounts.slice(0, 51).map((account) => planned.filter((chunk) => chunk.accounts.includes(account)).length),
    ).toStrictEqual(accounts.slice(0, 51).map(() => 1));
    expect(chunks.slice(0, planned.length)).toStrictEqual(planned);
    expect(chunks.map(({ id }) => id)).toStrictEqual(chunks.map((_, index) => scanJobId(maturity, window, index)));
    expect(chunks.filter((chunk) => chunk.accounts.length > 768)).toStrictEqual([]);
    expect(new Set(scanned).size).toBe(scanned.length);
    expect(accounts.filter((account) => !scanned.includes(account))).toStrictEqual([]);
    expect(vi.mocked(captureException)).not.toHaveBeenCalled();
  });

  it("fills a chunk missing in the middle of a publish", async () => {
    const window = "24h";
    const maturity = nextMaturity();
    const registered = registrations.slice(0, 768 * 2 + 1);
    const extra = registrations.slice(768 * 2 + 1, 768 * 3 + 1);
    const accounts = [...registered, ...extra].map(({ account }) => account);
    const ids = [0, 1, 2].map((index) => scanJobId(maturity, window, index));
    const error = new Error("redis error");
    const send = bullmq.sendCommand.bind(bullmq);
    const added: string[] = [];
    let inserted: Promise<void> | undefined;
    const chunkData = pipe(
      string(),
      parseJson(),
      looseObject({ chunkIndex: number(), maturity: literal(maturity), window: literal(window) }),
    );
    const redis = vi.spyOn(bullmq, "sendCommand").mockImplementation((command, stream) => {
      const [index] = command.args.flatMap((argument) => {
        const chunk = safeParse(chunkData, String(argument));
        return chunk.success ? [chunk.output.chunkIndex] : [];
      });
      const id = index === undefined ? undefined : ids[index];
      if (id) added.push(id);
      if (id !== ids[1] || added.length !== 2) return send(command, stream);
      inserted = database
        .insert(credentials)
        .values(extra.map(({ credential: row }) => row))
        .execute()
        .then(() => {
          command.reject(error);
        });
      stream?.write("");
      return command.promise;
    });
    try {
      await notificationQueue.pause();
      await database.insert(credentials).values(registered.map(({ credential: row }) => row));
      await readChain();
      await checkDoneAt("check-debts", maturity, window);
      await inserted;
    } finally {
      redis.mockRestore();
    }
    const chunks = await scanChunks(maturity, window);
    const scanned = chunks.flatMap((chunk) => chunk.accounts);

    expect(added).toStrictEqual(ids);
    expect(chunks.map(({ id }) => id).slice(0, 2)).toStrictEqual([ids[0], ids[2]]);
    expect(chunks.filter((chunk) => chunk.accounts.length > 768)).toStrictEqual([]);
    expect(new Set(scanned).size).toBe(scanned.length);
    expect(accounts.filter((account) => !scanned.includes(account))).toStrictEqual([]);
    expect(vi.mocked(captureException)).toHaveBeenCalledExactlyOnceWith(error, {
      level: "error",
      extra: { job: { window } },
    });
  });

  it("reads chunks past the first probe batch", async () => {
    const window = "24h";
    const maturity = nextMaturity();
    const registered = registrations.slice(0, 4);

    await notificationQueue.pause();
    await readChain();
    await registered.reduce(
      (run, { credential: row }) =>
        run.then(async () => {
          await database.insert(credentials).values(row);
          await checkDoneAt("check-debts", maturity, window);
        }),
      Promise.resolve(),
    );
    const chunks = await scanChunks(maturity, window);

    expect(
      registered.map(({ account }) => chunks.filter((chunk) => chunk.accounts.includes(account)).length),
    ).toStrictEqual([1, 1, 1, 1]);
    expect(chunks.map(({ id }) => id)).toStrictEqual(chunks.map((_, index) => scanJobId(maturity, window, index)));
    expect(vi.mocked(captureException)).not.toHaveBeenCalled();
  });

  it("publishes the missing scan chunks of an interrupted publish", async () => {
    const window = "24h";
    const maturity = nextMaturity();
    const registered = registrations.slice(0, 769);
    const accounts = registered.map(({ account }) => account);

    await notificationQueue.pause();
    await database.insert(credentials).values(registered.map(({ credential: row }) => row));
    await readChain();
    await checkDoneAt("check-debts", maturity, window);
    const planned = await scanChunks(maturity, window);
    const missing = planned.slice(1).map(({ id }) => String(id));
    await Promise.all(missing.map((id) => queue.remove(id)));
    await checkDoneAt("check-debts", maturity, window);
    const chunks = await scanChunks(maturity, window);
    const scanned = chunks.flatMap((chunk) => chunk.accounts);

    expect(missing.length).toBeGreaterThan(0);
    expect(chunks[0]).toStrictEqual(planned[0]);
    expect(chunks.map(({ id }) => id)).toStrictEqual(chunks.map((_, index) => scanJobId(maturity, window, index)));
    expect(new Set(scanned).size).toBe(scanned.length);
    expect(accounts.filter((account) => !scanned.includes(account))).toStrictEqual([]);
    expect(vi.mocked(captureException)).not.toHaveBeenCalled();
  });

  it("processes delayed scan chunks", async () => {
    const window = "1h";
    const maturity = nextMaturity();
    const accounts = testAccounts(1);
    vi.spyOn(Date, "now").mockReturnValue((maturity - 54 * 60) * 1000);
    try {
      await notificationQueue.pause();
      mockFixedBorrowPositionsMany(accounts.map((account) => [account, [0n, 0n]]));
      const job = await queue.add("scan-chunk", { accounts, chunkIndex: 0, maturity, window }, { attempts: 1 });
      if (!job.id) throw new Error("job id missing");
      await waitForCompletedJob(queue, job.id);

      expect(mocks.readContract).toHaveBeenCalledOnce();
      expect(await notificationJobs()).toHaveLength(0);
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
  });

  it("sends reminder and keeps the completed job as the delivery marker", async () => {
    const account = parse(Address, "0x1234567890123456789012345678901234567890");
    const window = "24h";
    const maturity = maturityFor(window);
    const data: SendReminder = { userId: account, maturity, window };

    await reminderDone(data);

    expectSentReminder(account, maturity, window);
    const completed = await notificationQueue.getJob(reminderJobId(data));
    expect(await completed?.getState()).toBe("completed");
  });

  it("sends a delivery chunk without an on-chain recheck", async () => {
    const account = parse(Address, "0x1234567890123456789012345678901234567890");
    const window = "24h";
    const maturity = maturityFor(window);

    await reminderDone({ userId: account, maturity, window });

    expect(mocks.readContract).not.toHaveBeenCalled();
    expect(sendPushNotification).toHaveBeenCalledOnce();
    expect(sendPushNotification.mock.calls[0]?.[0]?.userId).toBe(account);
  });

  it("uses the 1h wording path", async () => {
    const account = parse(Address, "0x1234567890123456789012345678901234567890");
    const window = "1h";
    const maturity = maturityFor(window);

    await reminderDone({ userId: account, maturity, window });

    expect(sendPushNotification).toHaveBeenCalledOnce();
    expectSentReminder(account, maturity, window);
  });

  it.each<{ seconds: number; window: Window }>([
    { window: "24h", seconds: 24 * 3600 },
    { window: "1h", seconds: 3600 },
  ])("sends delivery job at the exact $window scheduler boundary", async ({ seconds, window }) => {
    const account = parse(Address, "0x1234567890123456789012345678901234567890");
    const maturity = nextMaturity();
    vi.spyOn(Date, "now").mockReturnValue((maturity - seconds) * 1000);
    try {
      await reminderDone({ userId: account, maturity, window });

      expect(sendPushNotification).toHaveBeenCalledOnce();
      expectSentReminder(account, maturity, window, seconds);
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
  });

  it("uses deterministic OneSignal UUID idempotency key", async () => {
    const account = parse(Address, "0x270708d968Dc215FdCdDF5cb54b26cb734c7005B");
    const maturity = 1_782_950_400;
    vi.spyOn(Date, "now").mockReturnValue((maturity - 24 * 3600) * 1000);
    try {
      await reminderDone({ userId: account, maturity, window: "24h" });

      expect(sendPushNotification.mock.lastCall?.[0]?.idempotencyKey).toBe("1c4b0158-79db-510e-af5e-878426fa12b1");
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
  });

  it("does not send duplicate delivery when the reminder job already completed", async () => {
    const account = parse(Address, "0x1234567890123456789012345678901234567890");
    const window = "24h";
    const maturity = maturityFor(window);
    const data: SendReminder = { userId: account, maturity, window };

    await reminderDone(data);
    sendPushNotification.mockClear();
    const duplicate = await notificationQueue.add(
      "send-maturity-reminders",
      { accounts: [account], maturity, window },
      { jobId: reminderJobId(data) },
    );

    expect(await duplicate.getState()).toBe("completed");
    expect(sendPushNotification).not.toHaveBeenCalled();
  });

  it("sends delayed delivery job", async () => {
    const account = parse(Address, "0x1234567890123456789012345678901234567890");
    const now = Math.floor(Date.now() / 1000);
    const maturity = now - 6 * 3600;
    vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    try {
      await reminderDone({ userId: account, maturity, window: "24h" });

      expect(mocks.readContract).not.toHaveBeenCalled();
      expect(sendPushNotification).toHaveBeenCalledOnce();
      expectSentReminder(account, maturity, "24h", 0);
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
  });

  it("fails when notification delivery fails", async () => {
    const account = parse(Address, "0x1234567890123456789012345678901234567890");
    const window = "24h";
    const maturity = maturityFor(window);

    sendPushNotification.mockRejectedValueOnce(new Error("onesignal error"));

    await expectFailedReminder({ userId: account, maturity, window });

    expect(sendPushNotification).toHaveBeenCalledOnce();
    expect(vi.mocked(captureException)).toHaveBeenCalledWith(expect.any(Error), {
      level: "error",
      extra: { account, kind: "notification", maturity, window },
    });
  });

  it("retries with same idempotency key after notification delivery fails", async () => {
    const account = parse(Address, "0x1234567890123456789012345678901234567890");
    const window = "24h";
    const maturity = maturityFor(window);

    sendPushNotification.mockRejectedValueOnce(new Error("onesignal error")).mockResolvedValueOnce({});

    await reminderDone({ userId: account, maturity, window }, 2);

    const idempotencyKeys = sendPushNotification.mock.calls.map(([notification]) => notification.idempotencyKey);
    expect(sendPushNotification).toHaveBeenCalledTimes(2);
    expect(idempotencyKeys[0]).toMatch(/^[\da-f]{8}-[\da-f]{4}-5[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u);
    expect(idempotencyKeys[1]).toBe(idempotencyKeys[0]);
  });

  it("retries only failed deliveries without changing idempotency keys", async () => {
    const first = parse(Address, "0x1234567890123456789012345678901234567890");
    const second = parse(Address, "0x1234567890123456789012345678901234567891");
    const window = "24h";
    const maturity = maturityFor(window);
    sendPushNotification
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error("onesignal error"))
      .mockResolvedValue({});

    const job = await notificationQueue.add(
      "send-maturity-reminders",
      { accounts: [first, second], maturity, window },
      { jobId: `maturity-reminders-${maturity}-${window}-0`, attempts: 2, backoff: { type: "fixed", delay: 0 } },
    );
    if (!job.id) throw new Error("job id missing");
    await waitForCompletedJob(notificationQueue, job.id);

    const firstKeys = sendPushNotification.mock.calls
      .filter(([notification]) => notification.userId === first)
      .map(([notification]) => notification.idempotencyKey);
    const secondKeys = sendPushNotification.mock.calls
      .filter(([notification]) => notification.userId === second)
      .map(([notification]) => notification.idempotencyKey);
    expect(sendPushNotification).toHaveBeenCalledTimes(3);
    expect(firstKeys).toHaveLength(1);
    expect(secondKeys).toHaveLength(2);
    expect(secondKeys[0]).toBe(secondKeys[1]);
  });

  it("retains failed delivery jobs for forensics and blocks duplicate job id admission", async () => {
    const account = parse(Address, "0x1234567890123456789012345678901234567890");
    const window = "24h";
    const maturity = maturityFor(window);
    const data: SendReminder = { userId: account, maturity, window };

    await notificationQueue.pause();
    await notificationQueue.add(
      "send-maturity-reminders",
      { accounts: [account], maturity, window },
      {
        jobId: reminderJobId(data),
        attempts: 1,
        removeOnFail: { age: 7 * 86_400, count: 10_000 },
      },
    );
    sendPushNotification.mockRejectedValueOnce(new Error("onesignal error"));
    await notificationQueue.resume();
    await vi.waitUntil(
      () => notificationQueue.getJobs(["failed"]).then((jobs) => jobs.some((job) => job.id === reminderJobId(data))),
      5000,
    );
    await notificationQueue.pause();

    const duplicate = await notificationQueue.add(
      "send-maturity-reminders",
      { accounts: [account], maturity, window },
      {
        jobId: reminderJobId(data),
      },
    );

    expect(duplicate.id).toBe(reminderJobId(data));
    const failed = await notificationQueue.getJob(reminderJobId(data));
    expect(await failed?.getState()).toBe("failed");
    expect(failed?.opts.removeOnFail).toStrictEqual({ age: 7 * 86_400, count: 10_000 });
    await expect(notificationQueue.getJobs(["waiting"])).resolves.toHaveLength(0);
  });

  it("schedules the next 24h window when the current one already passed", async () => {
    const maturity = nextMaturity();
    vi.spyOn(Date, "now").mockReturnValue((maturity - 2 * 3600) * 1000);
    try {
      await reminders(queue);
      const scheduler24h = await queue.getJobScheduler("check-debts-24h");
      expect(scheduler24h).toMatchObject({
        every: MATURITY_INTERVAL * 1000,
      });
      expect(scheduler24h?.template?.data).toStrictEqual({ window: "24h" });
      const scheduler1h = await queue.getJobScheduler("check-debts-1h");
      expect(scheduler1h).toMatchObject({
        every: MATURITY_INTERVAL * 1000,
      });
      expect(scheduler1h?.template?.data).toStrictEqual({ window: "1h" });
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
  });

  it.each<{ remaining: number; window: Window }>([
    { window: "24h", remaining: 23 * 3600 + 30 * 60 },
    { window: "1h", remaining: 57 * 60 },
  ])("warns inside the $window window without a scheduler", async ({ remaining, window }) => {
    const maturity = nextMaturity();
    const now = maturity - remaining;
    vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    try {
      const jobs = await reminders(queue);

      expect(jobs).toHaveLength(2);
      expect(jobs.map((job) => job.data.window).toSorted()).toStrictEqual(["1h", "24h"]);
      expect(vi.mocked(addBreadcrumb)).toHaveBeenCalledWith({
        category: "maturity-queue",
        message: "scheduler started inside reminder window",
        level: "warning",
        data: { maturity, window, now, remaining },
      });
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
  });

  it.each<{ remaining: number; scheduledBefore: number; window: Window }>([
    { window: "24h", scheduledBefore: 25 * 3600, remaining: 23 * 3600 + 30 * 60 },
    { window: "1h", scheduledBefore: 2 * 3600, remaining: 57 * 60 },
  ])(
    "does not warn inside the $window window when the scheduler already exists",
    async ({ scheduledBefore, remaining, window }) => {
      const maturity = nextMaturity();
      await queue.pause();
      vi.spyOn(Date, "now").mockReturnValue((maturity - scheduledBefore) * 1000);
      try {
        await reminders(queue);
        vi.mocked(addBreadcrumb).mockClear();
        vi.mocked(Date.now).mockReturnValue((maturity - remaining) * 1000);

        await reminders(queue);

        expect(vi.mocked(addBreadcrumb)).not.toHaveBeenCalled();
      } finally {
        vi.mocked(Date.now).mockRestore();
        await queue.resume();
      }
    },
  );

  it("keeps scheduling when startup is inside the final hour", async () => {
    const maturity = nextMaturity();
    vi.spyOn(Date, "now").mockReturnValue((maturity - 30 * 60) * 1000);
    try {
      await reminders(queue);
      const scheduler24h = await queue.getJobScheduler("check-debts-24h");
      expect(scheduler24h).toMatchObject({
        every: MATURITY_INTERVAL * 1000,
      });
      expect(scheduler24h?.template?.data).toStrictEqual({ window: "24h" });
      const scheduler1h = await queue.getJobScheduler("check-debts-1h");
      expect(scheduler1h).toMatchObject({
        every: MATURITY_INTERVAL * 1000,
      });
      expect(scheduler1h?.template?.data).toStrictEqual({ window: "1h" });
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
  });

  it("processes delayed 24h planner jobs", async () => {
    const account = parse(Address, "0x1234567890123456789012345678901234567890");
    const maturity = nextMaturity();
    const later = maturity + MATURITY_INTERVAL;
    vi.spyOn(Date, "now").mockReturnValue((maturity - 6 * 3600) * 1000);
    try {
      await notificationQueue.pause();
      await notificationQueue.add(
        "send-maturity-reminders",
        { accounts: [account], maturity: later, window: "1h" },
        { jobId: reminderChunkJobId(later, "1h", 0) },
      );
      await insertAccounts([account]);
      mockFixedBorrowPositions(account, [100n * USDC, 0n]);

      await checkDone("check-debts", { window: "24h" });

      expect(
        await notificationJobs().then((jobs) =>
          jobs
            .filter((job) => job.data.maturity === maturity && job.data.window === "24h")
            .flatMap((job) => job.data.accounts),
        ),
      ).toStrictEqual([account]);
      expect(sendPushNotification).not.toHaveBeenCalled();
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
  });
});
