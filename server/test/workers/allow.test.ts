import "../mocks/sardine";
import "../mocks/sentry";
import "../mocks/wallet";

import { KeyManagementServiceClient } from "@google-cloud/kms";
import { captureException, continueTrace, spanToTraceHeader, startSpan, withScope } from "@sentry/node";
import { Queue, QueueEvents, type Job, type JobsOptions } from "bullmq";
import { eq, inArray, like } from "drizzle-orm";
import { parse } from "valibot";
import {
  concatHex,
  ContractFunctionRevertedError,
  createTestClient,
  decodeFunctionData,
  encodeErrorResult,
  encodeFunctionData,
  getAbiItem,
  hexToBytes,
  http,
  HttpRequestError,
  InternalRpcError,
  isAddressEqual,
  keccak256,
  multicall3Abi,
  padHex,
  publicActions,
  toFunctionSelector,
  toHex,
  walletActions,
  zeroAddress,
  zeroHash,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAddress } from "viem/accounts";
import { moonbeamDev } from "viem/chains";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import deriveAddress from "@exactly/common/deriveAddress";
import chain, {
  activityChains,
  auditorAbi,
  chains,
  exaAccountFactoryAddress,
  exaPreviewerAbi,
  firewallAbi,
  simple7702AccountAddress,
} from "@exactly/common/generated/chain";
import { business } from "@exactly/common/tenants";
import { Address } from "@exactly/common/validation";

import database, { credentials, organizations } from "../../database";
import createPersona, {
  BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE,
  BUSINESS_TEMPLATE,
  PANDA_TEMPLATE,
} from "../../utils/persona";
import { bullmq } from "../../utils/redis";
import createSardine from "../../utils/sardine";
import wallet, { signer } from "../../utils/wallet";
import createAllow from "../../workers/allow/queue";
import allowWorker from "../../workers/allow/worker";
import { name as poke } from "../../workers/poke/job";
import { finished, tip } from "../redis";

import type { Job as Allow, Batch } from "../../workers/allow/job";
import type * as Poke from "../../workers/poke/queue";
import type createPoke from "../../workers/poke/queue";
import type * as sentry from "@sentry/node";

const anvil = activityChains.get(chain.id);
const anvil2 = activityChains.get(moonbeamDev.id);
if (!anvil?.smartAccount || !anvil2?.smartAccount) throw new Error("missing local networks");
const anvil2Client = createTestClient({ chain: anvil2, mode: "anvil", transport: http() })
  .extend(publicActions)
  .extend(walletActions);
const { firewall } = await anvil2Client.readContract({
  address: parse(Address, chains.get(moonbeamDev.id)?.exaPreviewer),
  functionName: "discover",
  args: [[]],
  abi: exaPreviewerAbi,
});
const kms = new KeyManagementServiceClient();
const allower = await signer("allower", kms);
const factory = parse(Address, exaAccountFactoryAddress);
const account = parse(Address, padHex("0xb0b", { size: 20 }));
const salt = parse(Address, padHex("0x0", { size: 20 }));
const request = { account, chainId: chain.id, factory, publicKey: "0x1234" as const, salt, source: null };
const allow = createAllow(bullmq);
const persona = createPersona("persona", "https://persona.test");
const sardine = createSardine("sardine", "https://sardine.test");
const createWallet = vi.mocked(wallet).getMockImplementation();
if (!createWallet) throw new Error("missing wallet");
const mocks = vi.hoisted(() => ({
  backfillPoke: vi.fn<ReturnType<typeof createPoke>["backfill"]>(),
  closePoke: vi.fn<ReturnType<typeof createPoke>["close"]>(),
  enqueuePoke: vi.fn<ReturnType<typeof createPoke>["enqueue"]>(),
  promotePoke: vi.fn<ReturnType<typeof createPoke>["promote"]>(),
  publishPoke: vi.fn<ReturnType<typeof createPoke>["enqueue"]>(),
  readyPoke: vi.fn<ReturnType<typeof createPoke>["ready"]>(),
}));

vi.mock("../../workers/poke/queue", async (importOriginal) => {
  const { default: create } = await importOriginal<typeof Poke>();
  return {
    default: (connection: Parameters<typeof create>[0]) => {
      const real = create(connection);
      mocks.backfillPoke.mockImplementation(real.backfill.bind(real));
      mocks.closePoke.mockImplementation(real.close);
      mocks.enqueuePoke.mockImplementation(real.enqueue.bind(real));
      mocks.promotePoke.mockImplementation(real.promote);
      mocks.publishPoke.mockImplementation(real.enqueue.bind(real));
      mocks.readyPoke.mockImplementation(real.ready);
      return {
        backfill: mocks.backfillPoke,
        close: mocks.closePoke,
        enqueue: mocks.enqueuePoke,
        promote: mocks.promotePoke,
        ready: mocks.readyPoke,
      };
    },
  };
});

const queue = new Queue<Allow | Batch, void, "allow">("allow", { connection: bullmq });
const events = new QueueEvents("allow", { connection: bullmq, lastEventId: await tip(bullmq, queue) });
let worker: Awaited<ReturnType<typeof allowWorker>>;

async function jobFinished(current: Address, options?: JobsOptions, data?: Partial<Allow>) {
  const result = finished(events, current);
  const trace = data?.sentryTrace ?? startSpan({ name: "test" }, (span) => spanToTraceHeader(span));
  traces.add(trace.split("-")[0] ?? "");
  await enroll(current);
  const job = await queue.add(
    "allow",
    { ...request, account: current, sentryTrace: trace, ...data },
    { attempts: 1, jobId: current, removeOnComplete: true, removeOnFail: true, ...options },
  );
  await result.catch(async (error: unknown) => {
    await vi.waitUntil(() =>
      captures().some(([, context]) => (context as undefined | { extra?: { id?: string } })?.extra?.id === current),
    );
    throw error;
  });
  return job;
}

async function batchFinished(accounts: Address[], chainId: number = moonbeamDev.id, options?: JobsOptions) {
  const id = [chainId, keccak256(concatHex(accounts))].join("-");
  await enroll(...accounts);
  const result = finished(events, id);
  if (options) {
    const { addBulk } = Queue.prototype; // eslint-disable-line @typescript-eslint/unbound-method
    vi.spyOn(Queue.prototype, "addBulk").mockImplementation(function (this: Queue, jobs) {
      return addBulk.call(
        this,
        jobs.map((job) => (job.opts?.jobId === id ? { ...job, opts: { ...job.opts, ...options } } : job)),
      );
    });
  }
  await startSpan({ name: "test" }, (span) => {
    traces.add(span.spanContext().traceId);
    return allow.backfill(
      chainId,
      accounts.map((current) => ({ ...request, account: current })),
    );
  });
  await result.catch(async (error: unknown) => {
    await vi.waitUntil(() =>
      captures().some(([, context]) => (context as undefined | { extra?: { id?: string } })?.extra?.id === id),
    );
    throw error;
  });
}

async function enroll(...accounts: Address[]) {
  await database
    .insert(credentials)
    .values(
      accounts.map((current) => ({
        id: `allow-worker-${current}`,
        account: current,
        factory,
        publicKey: new Uint8Array(),
        pandaId: `panda-${current}`,
      })),
    )
    .onConflictDoNothing();
}

function random() {
  const current = parse(Address, privateKeyToAddress(generatePrivateKey()));
  own.add(current);
  return current;
}

function score(level: "high" | "low" | "very_high", status: "Success" | "Timeout" = "Success") {
  return { level, sessionKey: "session", status };
}

const own = new Set<string>([account]);
const traces = new Set<string>();
let recorded: { parameters: Parameters<typeof captureException>; trace?: string }[] = [];
let wallets: { parameters: Parameters<typeof wallet>; trace?: string }[] = [];

function scoped<T>(entries: { trace?: string }[], pick: (entry: never) => T) {
  return entries.filter(({ trace }) => !trace || traces.has(trace)).map((entry) => pick(entry as never));
}

function captures() {
  return scoped(recorded, ({ parameters }: (typeof recorded)[number]) => parameters);
}

function walletCalls() {
  return scoped(wallets, ({ parameters }: (typeof wallets)[number]) => parameters);
}

function pokes() {
  return mocks.enqueuePoke.mock.calls.filter(([data]) => own.has(data.account));
}

function backfills() {
  return mocks.backfillPoke.mock.calls.flatMap(([jobs]) => jobs.filter((job) => own.has(job.account)));
}

function users(setUser: ReturnType<typeof vi.fn>) {
  return setUser.mock.calls.filter(([user]) => own.has((user as { id: Address }).id));
}

async function activeTrace() {
  const { getActiveSpan, spanToJSON } = await vi.importActual<typeof sentry>("@sentry/node");
  return () => {
    const span = getActiveSpan();
    return span && spanToJSON(span).trace_id;
  };
}

function allowlist(current: Address) {
  return anvil2Client.readContract({ address: firewall, functionName: "allowlist", args: [current], abi: firewallAbi });
}

async function allowed(fromBlock: bigint) {
  const logs = await anvil2Client.getContractEvents({
    address: firewall,
    abi: firewallAbi,
    eventName: "Allowed",
    args: { allower: allower.address },
    fromBlock,
  });
  return logs.map(({ args }) => args.account).filter((current) => current && own.has(current));
}

async function sent(fromBlock: bigint) {
  const latest = await anvil2Client.getBlockNumber({ cacheTime: 0 });
  const blocks = await Promise.all(
    Array.from({ length: Number(latest - fromBlock + 1n) }, (_, index) =>
      anvil2Client.getBlock({ blockNumber: fromBlock + BigInt(index), includeTransactions: true }),
    ),
  );
  return blocks.flatMap(({ transactions }) => transactions.filter(({ from }) => isAddressEqual(from, allower.address)));
}

function reset() {
  traces.clear();
  recorded = [];
  wallets = [];
}

async function allowOnChain(current: Address) {
  await anvil2Client.waitForTransactionReceipt({
    hash: await anvil2Client.writeContract({
      account: allower,
      address: firewall,
      functionName: "allow",
      args: [current, true],
      abi: firewallAbi,
    }),
  });
}

async function setRole(functionName: "grantRole" | "revokeRole") {
  await anvil2Client.waitForTransactionReceipt({
    hash: await anvil2Client.writeContract({
      account: null,
      address: firewall,
      functionName,
      args: [keccak256(toHex("ALLOWER_ROLE")), allower.address],
      abi: firewallAbi,
    }),
  });
}

async function spyWallet(...spies: ((client: ReturnType<typeof wallet>) => unknown)[]) {
  const create = vi.mocked(wallet).getMockImplementation();
  if (!create) throw new Error("missing wallet");
  const trace = await activeTrace();
  vi.mocked(wallet).mockImplementation((...parameters) => {
    const client = create(...parameters);
    const current = trace();
    if (!current || traces.has(current)) spies.shift()?.(client);
    return client;
  });
}

function spyBackfill() {
  const settled: Promise<void>[] = [];
  const { addBulk } = Queue.prototype; // eslint-disable-line @typescript-eslint/unbound-method
  const spy = vi.spyOn(Queue.prototype, "addBulk").mockImplementation(function (this: Queue, jobs) {
    const batches = jobs.filter(({ name }) => name === "allow");
    for (const { data } of batches as { data: Batch }[]) traces.add(data.sentryTrace?.split("-")[0] ?? "");
    settled.push(...batches.map(({ opts }) => finished(events, String(opts?.jobId))));
    return addBulk.call(this, jobs);
  });
  return Object.assign(spy, { settled: () => Promise.all(settled) });
}

async function spySkips() {
  const { startSpan: original } = await vi.importActual<typeof sentry>("@sentry/node");
  const skips: unknown[] = [];
  vi.mocked(startSpan).mockImplementation(((options, callback) =>
    original(options, (span) => {
      const setAttribute = span.setAttribute.bind(span);
      span.setAttribute = (key, value) => {
        if (key === "exa.skipped") skips.push(value);
        return setAttribute(key, value);
      };
      return callback(span);
    })) as typeof startSpan);
  return skips;
}

function spyCalls() {
  const calls: { data?: Hex; to?: string }[] = [];
  const { fetch } = globalThis;
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    for (const { method, params } of (Array.isArray(body) ? body : [body]) as {
      method?: string;
      params?: [{ data?: Hex; to?: string }];
    }[]) {
      if (method === "eth_call") calls.push({ data: params?.[0].data, to: params?.[0].to?.toLowerCase() });
    }
    return fetch(input, init);
  });
  return calls;
}

function backfilled(addBulk: MockInstance<Queue["addBulk"]>) {
  return addBulk.mock.calls.flatMap(([jobs]) =>
    jobs.filter(({ name }) => name === "allow").map((job) => job as { data: Batch; opts: JobsOptions }),
  );
}

async function spyScopeSetUser() {
  const { withScope: realWithScope } = await vi.importActual<typeof sentry>("@sentry/node");
  const setUser = vi.fn();
  vi.mocked(withScope).mockImplementation((_scopeOrCallback, _callback?) =>
    realWithScope((scope) => {
      const originalSetUser = scope.setUser.bind(scope);
      scope.setUser = (...args: Parameters<typeof scope.setUser>) => {
        setUser(...args);
        return originalSetUser(...args);
      };
      return ((_callback ?? _scopeOrCallback) as NonNullable<typeof _callback>)(scope);
    }),
  );
  return setUser;
}

afterAll(async () => {
  await Promise.all([events.close(), queue.close(), allow.close(), kms.close()]);
});

beforeEach(async () => {
  vi.restoreAllMocks();
  mocks.backfillPoke.mockClear();
  mocks.closePoke.mockClear();
  mocks.enqueuePoke.mockClear();
  mocks.promotePoke.mockClear();
  reset();
  const trace = await activeTrace();
  const { captureException: capture } = await vi.importActual<typeof sentry>("@sentry/node");
  vi.mocked(captureException).mockImplementation((...parameters) => {
    recorded.push({ parameters, trace: trace() });
    return capture(...parameters);
  });
  vi.mocked(wallet).mockImplementation((...parameters) => {
    wallets.push({ parameters, trace: trace() });
    return createWallet(...parameters);
  });
  vi.mocked(sardine.customer).mockReset().mockResolvedValue(score("low"));
  vi.spyOn(persona, "getDecision").mockResolvedValue("approved");
});

describe("allow queue", () => {
  it("publishes firewall allow jobs", async () => {
    await expect(allow.enqueue(request)).resolves.toBeUndefined();

    const job = await queue.getJob(`${chain.id}-${account}`);
    if (!job) throw new Error("job not found");
    expect(job.id).toBe(`${chain.id}-${account}`);
    expect(job.name).toBe("allow");
    expect(job.data).toStrictEqual({
      ...request,
      sentryBaggage: expect.any(String) as string,
      sentryTrace: expect.any(String) as string,
    });
    expect(job.opts).toStrictEqual({
      attempts: 10,
      backoff: { type: "exponential", delay: 1000 },
      jobId: `${chain.id}-${account}`,
      removeOnComplete: true,
      removeOnFail: true,
    });
    await expect(job.getState()).resolves.toBe("waiting");
    expect(startSpan).toHaveBeenCalledWith(
      { name: "allow", op: "queue.publish", attributes: { "messaging.destination.name": "allow" } },
      expect.any(Function),
    );
    expect(captures()).toStrictEqual([]);
    await job.remove();
  });

  it("publishes prioritized backfill batches in bulk", async () => {
    const accounts = Array.from({ length: 11 }, (_, index) => ({
      account: parse(Address, padHex(toHex(index + 1), { size: 20 })),
      factory,
      publicKey: "0x1234" as const,
      salt,
      source: index === 0 ? "client" : null,
    }));

    await expect(allow.backfill(moonbeamDev.id, accounts)).resolves.toBeUndefined();

    for (const chunk of [accounts.slice(0, 10), accounts.slice(10)]) {
      const id = `${moonbeamDev.id}-${keccak256(concatHex(chunk.map(({ account: current }) => current)))}`;
      const job = await queue.getJob(id);
      if (!job) throw new Error("job not found");
      expect(job.name).toBe("allow");
      expect(job.data).toStrictEqual({
        accounts: chunk,
        chainId: moonbeamDev.id,
        sentryBaggage: expect.any(String) as string,
        sentryTrace: expect.any(String) as string,
      });
      expect(job.opts).toStrictEqual({
        attempts: 10,
        backoff: { type: "exponential", delay: 1000 },
        jobId: id,
        priority: 1,
        removeOnComplete: true,
        removeOnFail: true,
      });
      await expect(job.getState()).resolves.toBe("prioritized");
      await job.remove();
    }
    expect(startSpan).toHaveBeenCalledWith(
      {
        name: "allow",
        op: "queue.publish",
        attributes: { "messaging.destination.name": "allow", "messaging.batch.message_count": 2 },
      },
      expect.any(Function),
    );
    expect(captures()).toStrictEqual([]);
  });

  it("propagates queue failures", async () => {
    const error = new Error("queue error");
    vi.spyOn(Queue.prototype, "add").mockRejectedValueOnce(error);

    await expect(allow.enqueue(request)).rejects.toThrow(error);

    expect(captures()).toStrictEqual([]);
  });
});

describe("allow backfill", () => {
  const owners = new Map<Address, Hex>();
  const approved = owned();
  const sourced = owned();
  const done = owned();
  const partner = owned();
  const pending = owned();
  const orphan = owned(parse(Address, padHex("0xfac", { size: 20 })));
  const accounts = [approved, sourced, done, partner, pending, orphan];

  function owned(from = factory) {
    const owner = toHex(hexToBytes(privateKeyToAddress(generatePrivateKey())));
    const derived = deriveAddress(from, { x: padHex(owner), y: zeroHash });
    owners.set(derived, owner);
    own.add(derived);
    return derived;
  }

  beforeAll(async () => {
    await allowOnChain(done);
    await database
      .insert(organizations)
      .values({ id: "allow-partner", name: "partner", slug: "allow-partner", createdAt: new Date(), role: "kyc" });
    await database.insert(credentials).values([
      ...accounts.map((current) => ({
        id: `allow-${current}`,
        account: current,
        factory: current === orphan ? padHex("0xfac", { size: 20 }) : factory,
        publicKey: new Uint8Array(hexToBytes(owners.get(current) ?? "0x")),
        pandaId: current === pending ? null : `panda-${current}`,
        source: current === partner ? "allow-partner" : current === sourced ? "allow-client" : null,
      })),
    ]);
  });

  afterAll(async () => {
    await database.delete(credentials).where(
      inArray(
        credentials.id,
        accounts.map((current) => `allow-${current}`),
      ),
    );
    await database.delete(organizations).where(eq(organizations.id, "allow-partner"));
  });

  afterEach(async () => {
    await worker.close();
  });

  it("allows persona-approved accounts on chains with a firewall", async () => {
    const addBulk = spyBackfill();

    worker = allowWorker({ allower, bullmq, database, persona, sardine });
    await worker.ready;
    await addBulk.settled();

    await expect(Promise.all(accounts.map((current) => allowlist(current)))).resolves.toStrictEqual([
      allower.address,
      allower.address,
      allower.address,
      zeroAddress,
      zeroAddress,
      zeroAddress,
    ]);
    await expect(anvil2Client.getDelegation({ address: allower.address })).resolves.toBe(simple7702AccountAddress);
    const jobs = backfilled(addBulk);
    expect(jobs.map(({ data }) => data.chainId)).toStrictEqual(jobs.map(() => moonbeamDev.id));
    expect(jobs.map(({ opts }) => opts.priority)).toStrictEqual(jobs.map(() => 1));
    const batched = jobs.flatMap(({ data }) => data.accounts);
    expect(batched).toStrictEqual(
      expect.arrayContaining([
        { account: approved, factory, publicKey: owners.get(approved), salt, source: null },
        { account: sourced, factory, publicKey: owners.get(sourced), salt, source: "allow-client" },
      ]),
    );
    expect(batched.filter(({ account: current }) => [done, partner, pending].includes(current))).toStrictEqual([]);
    expect(batched.find(({ account: current }) => current === orphan)).toBeUndefined();
    expect(backfills()).toStrictEqual(
      expect.arrayContaining(
        (
          [
            [approved, null],
            [sourced, "allow-client"],
          ] as const
        ).map(([current, source]) => ({
          account: current,
          chainId: moonbeamDev.id,
          factory,
          origin: "allow",
          publicKey: owners.get(current),
          salt,
          source,
        })),
      ),
    );
    expect(pokes()).toStrictEqual([]);
    expect(captures()).toStrictEqual([]);
  });

  it("publishes nothing for accounts already allowed", async () => {
    const addBulk = vi.spyOn(Queue.prototype, "addBulk");

    worker = allowWorker({ allower, bullmq, database, persona, sardine });
    await worker.ready;

    expect(
      backfilled(addBulk)
        .flatMap(({ data }) => data.accounts)
        .filter(({ account: current }) => accounts.includes(current)),
    ).toStrictEqual([]);
    expect(captures()).toStrictEqual([]);
  });

  it("skips chains where the allower has no funds", async () => {
    const addBulk = vi.spyOn(Queue.prototype, "addBulk");
    await anvil2Client.setBalance({ address: allower.address, value: 0n });

    try {
      worker = allowWorker({ allower, bullmq, database, persona, sardine });
      await worker.ready;
    } finally {
      await anvil2Client.setBalance({ address: allower.address, value: 10n ** 24n });
    }

    expect(backfilled(addBulk)).toStrictEqual([]);
    expect(captures()).toStrictEqual([
      [
        new Error("allower not ready"),
        {
          level: "warning",
          tags: { queue: "allow", chainId: moonbeamDev.id },
          extra: { role: true, balance: 0n },
        },
      ],
    ]);
  });

  it("skips chains where the allower has no role", async () => {
    const addBulk = vi.spyOn(Queue.prototype, "addBulk");
    await setRole("revokeRole");

    try {
      worker = allowWorker({ allower, bullmq, database, persona, sardine });
      await worker.ready;
    } finally {
      await setRole("grantRole");
    }

    expect(backfilled(addBulk)).toStrictEqual([]);
    expect(captures()).toStrictEqual([
      [
        new Error("allower not ready"),
        {
          level: "warning",
          tags: { queue: "allow", chainId: moonbeamDev.id },
          extra: { role: false, balance: await anvil2Client.getBalance({ address: allower.address }) },
        },
      ],
    ]);
  });

  it("captures chain failures without stopping other chains", async () => {
    const unavailable = new HttpRequestError({ url: "https://rpc.test" });
    let reads: MockInstance | undefined;
    await spyWallet(
      (client) => vi.spyOn(client, "readContract").mockRejectedValue(unavailable),
      (client) => (reads = vi.spyOn(client, "readContract")),
    );

    worker = allowWorker({ allower, bullmq, database, persona, sardine });
    await worker.ready;

    expect(walletCalls()).toContainEqual([allower, anvil]);
    expect(walletCalls()).toContainEqual([allower, anvil2]);
    expect(reads).toHaveBeenCalledWith(expect.objectContaining({ functionName: "hasRole" }));
    expect(captures()).toStrictEqual([
      [
        unavailable,
        {
          level: "error",
          tags: { queue: "allow", chainId: chain.id },
        },
      ],
    ]);
  });

  it("skips credentials whose account is not an address", async () => {
    const addBulk = vi.spyOn(Queue.prototype, "addBulk");
    const select = vi.spyOn(database, "select").mockReturnValueOnce({
      from: () => ({
        where: () =>
          Promise.resolve([
            {
              account: "allow-invalid",
              factory,
              publicKey: new Uint8Array(hexToBytes(privateKeyToAddress(generatePrivateKey()))),
              salt,
              source: null,
            },
          ]),
      }),
    } as unknown as ReturnType<typeof database.select>);

    worker = allowWorker({ allower, bullmq, database, persona, sardine });
    await worker.ready;

    expect(select).toHaveBeenCalled();
    expect(backfilled(addBulk)).toStrictEqual([]);
    expect(captures()).toStrictEqual([]);
  });

  it("captures database failures without failing", async () => {
    const error = new Error("database unavailable");
    vi.spyOn(database, "select").mockReturnValueOnce({
      from: () => ({ where: () => Promise.reject(error) }),
    } as unknown as ReturnType<typeof database.select>);

    worker = allowWorker({ allower, bullmq, database, persona, sardine });
    await worker.ready;

    expect(walletCalls()).toStrictEqual([]);
    expect(captures()).toStrictEqual([[error, { level: "error", tags: { queue: "allow" } }]]);
  });
});

describe("allow backfill at scale", () => {
  const inserted: Address[] = [];

  afterAll(async () => {
    await database.delete(credentials).where(
      inArray(
        credentials.id,
        inserted.map((current) => `allow-scale-${current}`),
      ),
    );
  });

  afterEach(async () => {
    await worker.close();
    const backlog = new Queue(poke, { connection: bullmq });
    await Promise.all(
      backfills()
        .filter((job) => inserted.includes(job.account))
        .map((job) => backlog.remove([job.chainId, job.account, ...(job.assets ?? [])].join("-"))),
    );
    await backlog.close();
  });

  it("checks candidates through multicall3", async () => {
    const accounts = await scale();
    const multicall3 = activityChains.get(moonbeamDev.id)?.contracts?.multicall3?.address.toLowerCase();
    const addBulk = spyBackfill();
    const calls = spyCalls();

    worker = allowWorker({ allower, bullmq, database, persona, sardine });
    await worker.ready;
    await addBulk.settled();

    const aggregate3 = toFunctionSelector(getAbiItem({ abi: multicall3Abi, name: "aggregate3" }));
    expect(multicall3).toBeDefined();
    expect(
      Math.max(
        ...calls.flatMap(({ data, to }) => {
          if (to !== multicall3 || !data?.startsWith(aggregate3)) return [];
          const call = decodeFunctionData({ abi: multicall3Abi, data });
          return call.functionName === "aggregate3" ? [call.args[0].length] : [];
        }),
      ),
    ).toBe(1000);
    expect(
      calls.filter(({ data, to }) => !to && !/^0x73[\da-f]{40}803b8060006001843c6001016000f3$/i.test(data ?? "")),
    ).toStrictEqual([]);
    expect(
      backfilled(addBulk).flatMap(({ data }) => data.accounts.map(({ account: current }) => current)),
    ).toStrictEqual(expect.arrayContaining(accounts));
    await expect(Promise.all(accounts.map((current) => allowlist(current)))).resolves.toStrictEqual(
      accounts.map(() => allower.address),
    );
    expect(captures()).toStrictEqual([]);
  });

  async function scale() {
    const owners = Array.from({ length: 1001 }, () => toHex(hexToBytes(privateKeyToAddress(generatePrivateKey()))));
    const accounts = owners.map((owner) => deriveAddress(factory, { x: padHex(owner), y: zeroHash }));
    for (const current of accounts) own.add(current);
    await database.insert(credentials).values(
      accounts.map((current, index) => ({
        id: `allow-scale-${current}`,
        account: current,
        factory,
        publicKey: new Uint8Array(hexToBytes(owners[index] ?? zeroHash)),
        pandaId: `panda-${current}`,
      })),
    );
    inserted.push(...accounts);
    await expect(Promise.all(accounts.map((current) => allowlist(current)))).resolves.toStrictEqual(
      accounts.map(() => zeroAddress),
    );
    return accounts;
  }
});

describe("allow worker", () => {
  beforeEach(async () => {
    const addBulk = spyBackfill();
    worker = allowWorker({ allower, bullmq, database, persona, sardine });
    await worker.ready;
    await addBulk.settled();
    addBulk.mockRestore();
    vi.clearAllMocks();
    reset();
  });

  afterEach(async () => {
    await worker.close();
    await database.delete(credentials).where(like(credentials.id, "allow-worker-%"));
  });

  it("skips very high risk accounts", async () => {
    const [single, batched] = [random(), random()];
    vi.mocked(sardine.customer).mockResolvedValue(score("very_high"));
    const skips = await spySkips();

    await jobFinished(single, undefined, { chainId: moonbeamDev.id });
    await batchFinished([batched]);

    expect(skips).toStrictEqual([1, 1]);
    await expect(Promise.all([allowlist(single), allowlist(batched)])).resolves.toStrictEqual([
      zeroAddress,
      zeroAddress,
    ]);
    expect(pokes()).toStrictEqual([]);
    expect(backfills()).toStrictEqual([]);
    expect(captures()).toStrictEqual([]);
  });

  it("skips declined accounts", async () => {
    const [single, declined, current] = [random(), random(), random()];
    vi.mocked(persona.getDecision).mockImplementation((id) =>
      Promise.resolve(id === `allow-worker-${current}` ? "approved" : "declined"),
    );
    const skips = await spySkips();

    await jobFinished(single, undefined, { chainId: moonbeamDev.id });
    await batchFinished([declined, current]);

    expect(skips).toStrictEqual([1, 1]);
    await expect(Promise.all([single, declined, current].map((checked) => allowlist(checked)))).resolves.toStrictEqual([
      zeroAddress,
      zeroAddress,
      allower.address,
    ]);
    expect(pokes()).toStrictEqual([]);
    expect(backfills().map((job) => job.account)).toStrictEqual([current]);
    expect(captures()).toStrictEqual([]);
  });

  it("allows accounts without a decision", async () => {
    const current = random();
    vi.mocked(persona.getDecision).mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined -- typed mock

    await jobFinished(current, undefined, { chainId: moonbeamDev.id });

    await expect(allowlist(current)).resolves.toBe(allower.address);
    expect(captures()).toStrictEqual([]);
  });

  it.each([
    ["personal", zeroAddress, [PANDA_TEMPLATE]],
    ["business", business, [BUSINESS_TEMPLATE, BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE]],
  ])("checks the inquiries that let a %s account in", async (_, tenant, templates) => {
    const current = random();
    await enroll(current);
    await database.update(credentials).set({ salt: tenant }).where(eq(credentials.account, current));

    await jobFinished(current, undefined, { chainId: moonbeamDev.id });

    expect(vi.mocked(persona.getDecision).mock.calls).toStrictEqual(
      templates.map((template) => [`allow-worker-${current}`, template]),
    );
  });

  it.each([BUSINESS_TEMPLATE, BUSINESS_PANDA_REPRESENTATIVE_TEMPLATE])(
    "skips a business declined on only one inquiry (%s)",
    async (template) => {
      const current = random();
      await enroll(current);
      await database.update(credentials).set({ salt: business }).where(eq(credentials.account, current));
      vi.mocked(persona.getDecision).mockImplementation((_, checked) =>
        Promise.resolve(checked === template ? "declined" : "approved"),
      );

      await jobFinished(current, undefined, { chainId: moonbeamDev.id });

      await expect(allowlist(current)).resolves.toBe(zeroAddress);
      expect(captures()).toStrictEqual([]);
    },
  );

  it("retries when the decision check fails", async () => {
    const current = random();
    vi.mocked(persona.getDecision).mockRejectedValueOnce(new Error("unavailable"));

    await jobFinished(current, { attempts: 2, backoff: { type: "fixed", delay: 1 } }, { chainId: moonbeamDev.id });

    await expect(allowlist(current)).resolves.toBe(allower.address);
    expect(persona.getDecision).toHaveBeenCalledTimes(2);
    expect(captures()).toStrictEqual([]);
  });

  it("skips accounts without a credential", async () => {
    const current = random();
    const result = finished(events, `${moonbeamDev.id}-${current}`);

    await startSpan({ name: "test" }, (span) => {
      traces.add(span.spanContext().traceId);
      return allow.enqueue({ ...request, account: current, chainId: moonbeamDev.id });
    });
    await result;

    await expect(allowlist(current)).resolves.toBe(zeroAddress);
    expect(sardine.customer).not.toHaveBeenCalled();
    expect(pokes()).toStrictEqual([]);
    expect(captures()).toStrictEqual([]);
  });

  it("skips only the very high risk accounts of a batch", async () => {
    const [current, risky] = [random(), random()];
    vi.mocked(sardine.customer).mockImplementation(({ customer }) =>
      Promise.resolve(score(customer?.id === `allow-worker-${risky}` ? "very_high" : "high")),
    );

    await batchFinished([risky, current]);

    await expect(Promise.all([allowlist(current), allowlist(risky)])).resolves.toStrictEqual([
      allower.address,
      zeroAddress,
    ]);
    expect(backfills().map((job) => job.account)).toStrictEqual([current]);
    expect(captures()).toStrictEqual([]);
  });

  it("allows accounts without a panda user", async () => {
    const current = random();
    await enroll(current);
    await database.update(credentials).set({ pandaId: null }).where(eq(credentials.account, current));

    await jobFinished(current, undefined, { chainId: moonbeamDev.id });

    await expect(allowlist(current)).resolves.toBe(allower.address);
    expect(captures()).toStrictEqual([]);
  });

  it.each([
    ["fails", () => Promise.reject(new Error("unavailable"))],
    ["times out", () => Promise.resolve(score("low", "Timeout"))],
  ])("retries when the risk check %s", async (_, check) => {
    const current = random();
    vi.mocked(sardine.customer).mockImplementationOnce(check);

    await jobFinished(current, { attempts: 2, backoff: { type: "fixed", delay: 1 } }, { chainId: moonbeamDev.id });

    await expect(allowlist(current)).resolves.toBe(allower.address);
    expect(sardine.customer).toHaveBeenCalledTimes(2);
    expect(captures()).toStrictEqual([]);
  });

  it("retries only the accounts of a batch whose risk check fails", async () => {
    const [current, failed] = [random(), random()];
    let failures = 0;
    vi.mocked(sardine.customer).mockImplementation(({ customer }) =>
      customer?.id === `allow-worker-${failed}` && failures++ === 0
        ? Promise.reject(new Error("unavailable"))
        : Promise.resolve(score("low")),
    );
    const skips = await spySkips();

    await batchFinished([failed, current], moonbeamDev.id, { attempts: 2, backoff: { type: "fixed", delay: 1 } });

    await expect(Promise.all([allowlist(current), allowlist(failed)])).resolves.toStrictEqual([
      allower.address,
      allower.address,
    ]);
    expect(
      vi
        .mocked(sardine.customer)
        .mock.calls.map(([{ customer }]) => customer?.id)
        .toSorted(),
    ).toStrictEqual([failed, current, failed].map((checked) => `allow-worker-${checked}`).toSorted());
    expect(skips).toStrictEqual([0, 0]);
    expect(backfills().map((job) => job.account)).toStrictEqual([current, failed, current]);
    expect(captures()).toStrictEqual([]);
  });

  it("skips chains without a firewall", async () => {
    await jobFinished(account);

    expect(walletCalls()).toStrictEqual([[allower, anvil]]);
    expect(pokes()).toStrictEqual([]);
    expect(captures()).toStrictEqual([]);
  });

  it("allows and pokes other chains", async () => {
    const current = random();

    await jobFinished(current, undefined, { chainId: moonbeamDev.id });

    await expect(allowlist(current)).resolves.toBe(allower.address);
    expect(sardine.customer).toHaveBeenCalledExactlyOnceWith({
      flow: { name: "firewall.allow", type: "other" },
      checkpoints: ["customer"],
      customer: { id: `allow-worker-${current}` },
    });
    expect(walletCalls()).toStrictEqual([[allower, anvil2]]);
    expect(pokes()).toStrictEqual([
      [
        {
          assets: undefined,
          ...request,
          account: current,
          chainId: moonbeamDev.id,
          origin: "allow",
        },
      ],
    ]);
    expect(mocks.promotePoke.mock.calls.filter(([data]) => own.has(data.account))).toStrictEqual([
      [expect.objectContaining({ account: current, chainId: moonbeamDev.id })],
    ]);
    expect(startSpan).toHaveBeenCalledWith(
      {
        forceTransaction: true,
        name: "firewall.allow",
        op: "exa.firewall",
        attributes: { account: current, chainId: moonbeamDev.id },
      },
      expect.any(Function),
    );
    expect(startSpan).toHaveBeenCalledWith(
      expect.objectContaining({ forceTransaction: true, name: "allow worker" }),
      expect.any(Function),
    );
    expect(startSpan).toHaveBeenCalledWith(
      expect.objectContaining({ name: "allow", op: "queue.process" }),
      expect.any(Function),
    );
    expect(captures()).toStrictEqual([]);
  });

  it("promotes the queued backfill poke of a single allow", async () => {
    const current = random();
    const backlog = new Queue(poke, { connection: bullmq });
    await batchFinished([current]);

    await jobFinished(current, undefined, { chainId: moonbeamDev.id });

    const job = await backlog.getJob(`${moonbeamDev.id}-${current}`);
    await backlog.close();
    expect(backfills()).toStrictEqual([{ ...request, account: current, chainId: moonbeamDev.id, origin: "allow" }]);
    expect(job?.priority ?? 0).toBe(0);
    expect(captures()).toStrictEqual([]);
  });

  it("pokes accounts already allowed", async () => {
    const current = random();
    await allowOnChain(current);

    await jobFinished(current, undefined, { chainId: moonbeamDev.id });

    expect(sardine.customer).not.toHaveBeenCalled();
    expect(pokes()).toStrictEqual([
      [
        {
          assets: undefined,
          ...request,
          account: current,
          chainId: moonbeamDev.id,
          origin: "allow",
        },
      ],
    ]);
    expect(captures()).toStrictEqual([]);
  });

  it("pokes accounts allowed while estimating gas", async () => {
    const current = random();
    const data = encodeFunctionData({ abi: firewallAbi, functionName: "allow", args: [current, true] });
    const { fetch } = globalThis;
    let raced = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      if (
        !raced &&
        (Array.isArray(body) ? body : [body]).some((item) => {
          const { method, params } = item as { method?: string; params?: [{ data?: Hex }] };
          return method === "eth_estimateGas" && params?.[0].data?.startsWith(data);
        })
      ) {
        raced = true;
        await allowOnChain(current);
      }
      return fetch(input, init);
    });

    await jobFinished(current, undefined, { chainId: moonbeamDev.id });

    expect(raced).toBe(true);
    expect(pokes()).toStrictEqual([
      [{ assets: undefined, ...request, account: current, chainId: moonbeamDev.id, origin: "allow" }],
    ]);
    expect(captures()).toStrictEqual([]);
  });

  it("allows batches through the delegated allower", async () => {
    const [current, done, other] = [random(), random(), random()];
    await allowOnChain(done);
    await anvil2Client.setCode({ address: allower.address, bytecode: "0x" });
    const fromBlock = (await anvil2Client.getBlockNumber({ cacheTime: 0 })) + 1n;

    await batchFinished([current, done, other]);

    await expect(anvil2Client.getDelegation({ address: allower.address })).resolves.toBe(simple7702AccountAddress);
    await expect(allowed(fromBlock)).resolves.toStrictEqual([current, other]);
    expect(walletCalls()).toStrictEqual([[allower, anvil2]]);
    expect(backfills()).toStrictEqual(
      [current, done, other].map((poked) => ({ ...request, account: poked, chainId: moonbeamDev.id, origin: "allow" })),
    );
    expect(captures()).toStrictEqual([]);
  });

  it("keeps an existing allower delegation", async () => {
    const current = random();
    await anvil2Client.setCode({
      address: allower.address,
      bytecode: concatHex(["0xef0100", simple7702AccountAddress]),
    });
    const fromBlock = (await anvil2Client.getBlockNumber({ cacheTime: 0 })) + 1n;

    await batchFinished([current]);

    await expect(sent(fromBlock).then((txs) => txs.map(({ type }) => type))).resolves.not.toContain("eip7702");
    await expect(allowed(fromBlock)).resolves.toStrictEqual([current]);
    expect(backfills()).toStrictEqual([{ ...request, account: current, chainId: moonbeamDev.id, origin: "allow" }]);
    expect(captures()).toStrictEqual([]);
  });

  it("retries batches when the allower delegation is skipped", async () => {
    const current = random();
    await anvil2Client.setCode({ address: allower.address, bytecode: "0x" });
    const { signAuthorization } = allower;
    vi.spyOn(allower, "signAuthorization").mockImplementationOnce((authorization) =>
      signAuthorization({ ...authorization, nonce: authorization.nonce + 1 }),
    );

    await expect(batchFinished([current], moonbeamDev.id, { attempts: 1 })).rejects.toThrow("allower not delegated");

    await expect(anvil2Client.getDelegation({ address: allower.address })).resolves.toBeUndefined();
    await expect(allowlist(current)).resolves.toBe(zeroAddress);
    expect(backfills()).toStrictEqual([]);
    expect(captures()).toStrictEqual([
      [
        new Error("allower not delegated"),
        {
          extra: { account: undefined, attempts: 1, id: [moonbeamDev.id, keccak256(current)].join("-") },
          level: "error",
          tags: { queue: "allow", job: "allow", chainId: moonbeamDev.id },
        },
      ],
    ]);
  });

  it("skips batches already allowed", async () => {
    const current = random();
    await allowOnChain(current);
    const fromBlock = (await anvil2Client.getBlockNumber({ cacheTime: 0 })) + 1n;

    await batchFinished([current]);

    await expect(
      sent(fromBlock).then((txs) =>
        txs.filter(({ input, type }) => type === "eip7702" || input.includes(current.slice(2).toLowerCase())),
      ),
    ).resolves.toStrictEqual([]);
    expect(sardine.customer).not.toHaveBeenCalled();
    expect(backfills()).toStrictEqual([{ ...request, account: current, chainId: moonbeamDev.id, origin: "allow" }]);
    expect(captures()).toStrictEqual([]);
  });

  it("skips batches on chains without a firewall", async () => {
    await batchFinished([random()], chain.id);

    expect(walletCalls()).toStrictEqual([[allower, anvil]]);
    expect(backfills()).toStrictEqual([]);
    expect(captures()).toStrictEqual([]);
  });

  it("captures batch failures without a user", async () => {
    const current = random();
    const setUser = await spyScopeSetUser();
    await setRole("revokeRole");

    try {
      await expect(
        batchFinished([current], moonbeamDev.id, { attempts: 2, backoff: { type: "fixed", delay: 1 } }),
      ).rejects.toThrow("is missing role");
    } finally {
      await setRole("grantRole");
    }

    await expect(allowlist(current)).resolves.toBe(zeroAddress);
    expect(backfills()).toStrictEqual([]);
    expect(users(setUser)).toStrictEqual([]);
    expect(captures()).toHaveLength(3);
    expect(captures()).toContainEqual([
      expect.objectContaining({ shortMessage: expect.any(String) as string }),
      {
        extra: { account: undefined, attempts: 2, id: [moonbeamDev.id, keccak256(current)].join("-") },
        level: "error",
        tags: { queue: "allow", job: "allow", chainId: moonbeamDev.id },
      },
    ]);
  });

  it("fails on unsupported chains", async () => {
    const setUser = await spyScopeSetUser();

    await expect(jobFinished(account, undefined, { chainId: 0 })).rejects.toThrow("unsupported chain 0");

    expect(walletCalls()).toStrictEqual([]);
    expect(pokes()).toStrictEqual([]);
    expect(users(setUser)).toStrictEqual([[{ id: account }]]);
    expect(captures()).toStrictEqual([
      [
        new Error("unsupported chain 0"),
        {
          extra: { account, attempts: 1, id: account },
          level: "error",
          tags: { queue: "allow", job: "allow", chainId: 0 },
        },
      ],
    ]);
  });

  it("queues the poke only after allow settles", async () => {
    const current = random();
    const poked = Promise.withResolvers<string>();
    mocks.enqueuePoke.mockImplementation(async (data) => {
      if (data.account === current) poked.resolve(await allowlist(current));
      await mocks.publishPoke(data);
    });

    await jobFinished(current, undefined, { chainId: moonbeamDev.id });

    await expect(poked.promise).resolves.toBe(allower.address);
  });

  it("closes the poke queue after active jobs settle", async () => {
    const current = random();
    const deferred = Promise.withResolvers<null>();
    mocks.enqueuePoke.mockImplementation(async (data) => {
      if (data.account === current) await deferred.promise;
      await mocks.publishPoke(data);
    });

    const processing = jobFinished(current, undefined, { chainId: moonbeamDev.id });
    await vi.waitUntil(() => pokes().length === 1, { timeout: 20_000 });
    const closeWorker = vi.spyOn(worker.queue, "close");
    const closing = worker.close();
    expect(worker.close()).toBe(closing);
    await vi.waitUntil(() => closeWorker.mock.calls.length === 1);

    expect(mocks.closePoke).not.toHaveBeenCalled();

    deferred.resolve(null);
    await processing;
    await closing;
    expect(mocks.closePoke).toHaveBeenCalledExactlyOnceWith();
  });

  it("retries poke publication without allowing twice", async () => {
    const current = random();
    const fromBlock = (await anvil2Client.getBlockNumber({ cacheTime: 0 })) + 1n;
    mocks.enqueuePoke.mockImplementation((data) =>
      data.account === current && pokes().length === 1
        ? Promise.reject(new Error("poke unavailable"))
        : mocks.publishPoke(data),
    );

    await jobFinished(current, { attempts: 2, backoff: { type: "fixed", delay: 1 } }, { chainId: moonbeamDev.id });

    await expect(allowed(fromBlock)).resolves.toStrictEqual([current]);
    expect(pokes()).toHaveLength(2);
    expect(captures()).toStrictEqual([]);
  });

  it("captures terminal failures", async () => {
    const current = random();
    const setUser = await spyScopeSetUser();
    await setRole("revokeRole");

    try {
      await expect(
        jobFinished(
          current,
          { attempts: 2, backoff: { type: "fixed", delay: 1 }, removeOnFail: false },
          { chainId: moonbeamDev.id },
        ),
      ).rejects.toThrow("is missing role");
    } finally {
      await setRole("grantRole");
    }

    await expect(queue.getJobState(current)).resolves.toBe("failed");
    const job = await queue.getJob(current);
    if (!job) throw new Error("job not found");
    expect(job.id).toBe(current);
    expect(job.failedReason).toContain("is missing role");
    expect(job.attemptsMade).toBe(2);
    expect(job.stacktrace).toHaveLength(2);
    expect(pokes()).toStrictEqual([]);
    expect(users(setUser)).toContainEqual([{ id: current }]);
    expect(captures()).toHaveLength(3);
    expect(captures()).toContainEqual([
      expect.objectContaining({ shortMessage: expect.any(String) as string }),
      {
        extra: { account: current, attempts: 2, id: current },
        level: "error",
        tags: { queue: "allow", job: "allow", chainId: moonbeamDev.id },
      },
    ]);
    await job.remove();
  });

  it.each([
    ["unknown", new Error("rpc unavailable")],
    ["viem", new HttpRequestError({ url: "https://rpc.test" })],
    [
      "internal",
      new ContractFunctionRevertedError({
        abi: auditorAbi,
        functionName: "firewall",
        message: "internal error",
        cause: new InternalRpcError(new Error("internal error")),
      }),
    ],
    [
      "data",
      new ContractFunctionRevertedError({
        abi: auditorAbi,
        functionName: "firewall",
        data: encodeErrorResult({ abi: auditorAbi, errorName: "InvalidOperation" }),
      }),
    ],
  ])("fails when the firewall lookup throws %s errors", async (_, error) => {
    const setUser = await spyScopeSetUser();
    await spyWallet((client) => vi.spyOn(client, "readContract").mockRejectedValue(error));

    await expect(jobFinished(account, undefined, { chainId: moonbeamDev.id })).rejects.toThrow(error.message);

    expect(pokes()).toStrictEqual([]);
    expect(users(setUser)).toStrictEqual([[{ id: account }]]);
    expect(captures()).toStrictEqual([
      [
        expect.objectContaining({ message: error.message }),
        {
          extra: { account, attempts: 1, id: account },
          level: "error",
          tags: { queue: "allow", job: "allow", chainId: moonbeamDev.id },
        },
      ],
    ]);
  });

  it("continues sentry traces", async () => {
    await jobFinished(account, undefined, { sentryBaggage: "baggage", sentryTrace: "trace" });

    expect(continueTrace).toHaveBeenCalledWith({ sentryTrace: "trace", baggage: "baggage" }, expect.any(Function));
  });

  it("captures worker errors", () => {
    const error = new Error("worker error");
    const before = recorded.length;

    worker.queue.emit("error", error);

    expect(recorded.slice(before).map(({ parameters }) => parameters)).toStrictEqual([
      [error, { level: "error", tags: { queue: "allow" } }],
    ]);
  });

  it("captures failed events without a job", async () => {
    const error = new Error("failed event error");
    const setUser = await spyScopeSetUser();
    const [before, set] = [recorded.length, setUser.mock.calls.length];

    worker.queue.emit("failed", undefined, error, "active");

    expect(setUser.mock.calls.slice(set)).toStrictEqual([]);
    expect(recorded.slice(before).map(({ parameters }) => parameters)).toStrictEqual([
      [
        error,
        {
          extra: { account: undefined, attempts: undefined, id: undefined },
          level: "error",
          tags: { queue: "allow", job: undefined, chainId: undefined },
        },
      ],
    ]);
  });

  it("skips intermediate failed events with default attempts", () => {
    const error = new Error("failed event error");
    const before = recorded.length;

    worker.queue.emit(
      "failed",
      { attemptsMade: 9, data: { account }, name: "allow", opts: {} } as Job,
      error,
      "active",
    );

    expect(recorded.slice(before)).toStrictEqual([]);
  });
});
