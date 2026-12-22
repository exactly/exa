import "../mocks/sentry";

import { captureException, captureMessage, continueTrace, startSpan, withScope } from "@sentry/node";
import { Queue, QueueEvents } from "bullmq";
import { env } from "node:process";
import { parse } from "valibot";
import { hexToBytes, padHex, toHex, zeroHash } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import deriveAddress from "@exactly/common/deriveAddress";
import chain, { exaAccountFactoryAddress } from "@exactly/common/generated/chain";
import { Address } from "@exactly/common/validation";

import database, { credentials } from "../../database";
import { activityName } from "../../utils/alchemy";
import redis, { bullmq } from "../../utils/redis";
import { name } from "../../workers/subscribe/job";
import createSubscribe from "../../workers/subscribe/queue";
import subscribeWorker from "../../workers/subscribe/worker";
import { finished, tip } from "../redis";

import type * as schema from "../../database/schema";
import type createAlchemy from "../../utils/alchemy";
import type { activityChain, Webhook } from "../../utils/alchemy";
import type { Job as Subscribe } from "../../workers/subscribe/job";
import type * as sentry from "@sentry/node";
import type { JobsOptions } from "bullmq";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as timers from "node:timers/promises";

const mocks = vi.hoisted(() => ({ networks: new Map<string, NonNullable<ReturnType<typeof activityChain>>>() }));

vi.mock(import("@exactly/common/generated/chain"), async (importOriginal) => {
  const original = await importOriginal();
  const unwatched = { ...original.default, activity: undefined, alchemyNetwork: "ARB_MAINNET" };
  return {
    ...original,
    get chains() {
      return Object.fromEntries([...mocks.networks.values(), unwatched].map((current, index) => [index, current]));
    },
  };
});
vi.mock(import("../../utils/alchemy"), async (importOriginal) => ({
  ...(await importOriginal()),
  activityChain: (network: string) => mocks.networks.get(network),
}));
vi.mock("node:timers/promises", async (importOriginal) => {
  const original = await importOriginal<typeof timers>();
  return { ...original, setTimeout: (...arguments_: unknown[]) => original.setTimeout(0, ...arguments_.slice(1)) };
});

const account = parse(Address, padHex("0xb0b", { size: 20 }));
const own = new Set<string>();
const queue = new Queue<Subscribe, void, typeof name>(name, { connection: bullmq });
const subscribe = createSubscribe(redis);
const events = new QueueEvents(name, { connection: bullmq, lastEventId: await tip(bullmq, queue) });
let worker: ReturnType<typeof subscribeWorker> | undefined;
let release: () => void = () => undefined;

beforeAll(() => {
  if (!env.REDIS_URL) throw new Error("missing redis url");
});

beforeEach(() => {
  vi.restoreAllMocks();
  mocks.networks = networks("ANVIL");
});

afterEach(async () => {
  release();
  await worker?.queue.waitUntilReady();
  await worker?.close();
  worker = undefined;
});

afterAll(async () => {
  await Promise.all([queue.close(), events.close(), subscribe.close()]);
});

describe("subscribe queue", () => {
  it("publishes account subscriptions", async () => {
    await expect(subscribe.enqueue(account)).resolves.toBeUndefined();

    const job = await queue.getJob(account);
    if (!job) throw new Error("job not found");
    expect(job.id).toBe(account);
    expect(job.name).toBe("subscribe");
    expect(job.data).toStrictEqual({
      account,
      sentryBaggage: expect.any(String) as string,
      sentryTrace: expect.any(String) as string,
    });
    expect(job.opts).toStrictEqual({
      attempts: 10,
      backoff: { type: "exponential", delay: 1000 },
      jobId: account,
      removeOnComplete: true,
      removeOnFail: true,
    });
    await expect(job.getState()).resolves.toBe("waiting");
    expect(vi.mocked(startSpan)).toHaveBeenCalledWith(
      expect.objectContaining({ name: "subscribe", op: "queue.publish" }),
      expect.any(Function),
    );
    expect(vi.mocked(captureException)).not.toHaveBeenCalled();
    await job.remove();
  });

  it("preserves queue failures", async () => {
    const error = new Error("queue error");
    vi.spyOn(Queue.prototype, "add").mockRejectedValueOnce(error);

    await expect(subscribe.enqueue(account)).rejects.toBe(error);

    expect(vi.mocked(captureException)).not.toHaveBeenCalled();
  });
});

describe("subscribe worker", () => {
  it("adopts active webhooks and adds every account in batches", async () => {
    const alchemy = api();
    const accounts = Array.from({ length: 503 }, (_, index) => address(index + 1));
    alchemy.getWebhooks.mockResolvedValue([webhook("hook")]);
    alchemy.getWebhookAddresses
      .mockResolvedValueOnce({ data: [address(1)], pagination: { cursors: { after: "next" }, total_count: 1 } })
      .mockResolvedValueOnce({
        data: [address(1)],
        pagination: { cursors: { after: "next" }, total_count: accounts.length },
      });

    worker = subscribeWorker({ alchemy, bullmq, database: source(accounts) });
    await worker.ready;

    expect(alchemy.createWebhook).not.toHaveBeenCalled();
    expect(alchemy.getWebhookAddresses.mock.calls).toStrictEqual([["hook"], ["hook"]]);
    expect(calls(alchemy, ...accounts)).toStrictEqual([
      ["hook", accounts.slice(0, 500)],
      ["hook", accounts.slice(500)],
    ]);
  });

  it("creates missing webhooks before backfilling", async () => {
    const alchemy = api();
    const current = address(1);
    alchemy.getWebhooks.mockResolvedValue([
      { ...webhook("stale", "ETH_MAINNET"), webhook_url: "https://stale.test/hooks/activity" },
    ]);
    alchemy.createWebhook.mockResolvedValue(webhook("new"));

    worker = subscribeWorker({ alchemy, bullmq, database: source([current]) });
    await worker.ready;

    expect(alchemy.createWebhook).toHaveBeenCalledExactlyOnceWith({
      addresses: [],
      name: activityName,
      network: "ANVIL",
      webhook_type: "ADDRESS_ACTIVITY",
      webhook_url: "https://stale.test/hooks/activity",
    });
    expect(alchemy.getWebhookAddresses.mock.calls).toStrictEqual([["new"], ["new"]]);
    expect(calls(alchemy, current)).toStrictEqual([["new", [current]]]);
    expect(alchemy.setWebhookActive).not.toHaveBeenCalled();
  });

  it("fails without a named webhook to copy the url from", async () => {
    const alchemy = api();
    alchemy.getWebhooks.mockResolvedValue([{ ...webhook("other"), name: "activity:10" }]);

    worker = subscribeWorker({ alchemy, bullmq, database: source([]) });

    await expect(worker.ready).rejects.toThrow("activity webhook discovery failed");
    await expect(worker.ready).rejects.toMatchObject({ errors: [new Error("missing activity webhook")] });
    expect(alchemy.createWebhook).not.toHaveBeenCalled();
  });

  it("backfills before activating inactive webhooks", async () => {
    const alchemy = api();
    const current = address(1);
    alchemy.getWebhooks.mockResolvedValue([webhook("stale", "ETH_MAINNET")]);
    alchemy.createWebhook.mockResolvedValue(webhook("new", "ANVIL", false));
    alchemy.getWebhookAddresses
      .mockResolvedValueOnce({ data: [], pagination: { cursors: {}, total_count: 0 } })
      .mockResolvedValueOnce({ data: [current], pagination: { cursors: {}, total_count: 1 } });
    gate(alchemy, current);
    activateAfterAdding(alchemy, current);

    worker = subscribeWorker({ alchemy, bullmq, database: source([current]) });
    await worker.ready;

    expect(calls(alchemy, current)).toStrictEqual([["new", [current]]]);
    expect(alchemy.setWebhookActive).toHaveBeenCalledExactlyOnceWith("new", true);
  });

  it("does not guess among duplicate webhooks", async () => {
    const alchemy = api();
    alchemy.getWebhooks.mockResolvedValue([webhook("first"), webhook("second")]);

    worker = subscribeWorker({ alchemy, bullmq, database: source([]) });

    await expect(worker.ready).rejects.toThrow("activity webhook discovery failed");
    await expect(worker.ready).rejects.toMatchObject({ errors: [new Error("duplicate ANVIL activity webhooks")] });
    expect(alchemy.createWebhook).not.toHaveBeenCalled();
  });

  it("fails when a network keeps an unnamed webhook at the same url", async () => {
    mocks.networks = networks("ANVIL", "OPT_SEPOLIA");
    const alchemy = api();
    alchemy.getWebhooks.mockResolvedValue([webhook("own"), { ...webhook("unnamed", "OPT_SEPOLIA"), name: "" }]);

    worker = subscribeWorker({ alchemy, bullmq, database: source([]) });

    await expect(worker.ready).rejects.toThrow("activity webhook discovery failed");
    await expect(worker.ready).rejects.toMatchObject({ errors: [new Error("unnamed OPT_SEPOLIA activity webhook")] });
    expect(alchemy.createWebhook).not.toHaveBeenCalled();
  });

  it("reactivates existing inactive webhooks after backfill", async () => {
    mocks.networks = networks("ANVIL", "OPT_SEPOLIA");
    const alchemy = api();
    const current = address(1);
    alchemy.getWebhooks.mockResolvedValue([webhook("inactive", "ANVIL", false)]);
    alchemy.createWebhook.mockResolvedValue(webhook("created", "OPT_SEPOLIA", false));
    for (const total of [0, 1, 0, 1]) {
      alchemy.getWebhookAddresses.mockResolvedValueOnce({
        data: total ? [current] : [],
        pagination: { cursors: {}, total_count: total },
      });
    }
    gate(alchemy, current);
    activateAfterAdding(alchemy, current);

    worker = subscribeWorker({ alchemy, bullmq, database: source([current]) });
    await worker.ready;

    expect(alchemy.createWebhook).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ network: "OPT_SEPOLIA" }));
    expect(alchemy.setWebhookActive.mock.calls).toStrictEqual([
      ["inactive", true],
      ["created", true],
    ]);
  });

  it("attempts every network when reconciliation fails", async () => {
    mocks.networks = networks("ANVIL", "OPT_SEPOLIA");
    const alchemy = api();
    const current = address(1);
    alchemy.getWebhooks.mockResolvedValue([webhook("anvil"), webhook("optimism", "OPT_SEPOLIA")]);
    alchemy.getWebhookAddresses.mockRejectedValueOnce(new Error("list failed"));
    failFor(alchemy, current, new Error("add failed"));

    worker = subscribeWorker({ alchemy, bullmq, database: source([current]) });

    await expect(worker.ready).rejects.toThrow("activity webhook reconciliation failed");
    await expect(worker.ready).rejects.toMatchObject({ errors: [new Error("list failed"), new Error("add failed")] });
    expect(alchemy.getWebhookAddresses.mock.calls).toStrictEqual([["anvil"], ["optimism"]]);
    expect(calls(alchemy, current)).toStrictEqual([["optimism", [current]]]);
  });

  it("processes jobs after discovery while reconciliation is running", async () => {
    const alchemy = api();
    const accounts = Promise.withResolvers<{ account: Address }[]>();
    alchemy.getWebhooks.mockResolvedValue([webhook("hook")]);
    worker = subscribeWorker({ alchemy, bullmq, database: source(accounts.promise) });
    const current = address(1);

    await jobFinished(current);

    expect(calls(alchemy, current)).toStrictEqual([["hook", [current]]]);
    accounts.resolve([]);
    await worker.ready;
  });

  it("attempts every webhook for incremental subscriptions", async () => {
    mocks.networks = networks("ANVIL", "OPT_SEPOLIA");
    const alchemy = api();
    alchemy.getWebhooks.mockResolvedValue([webhook("anvil"), webhook("optimism", "OPT_SEPOLIA")]);
    worker = subscribeWorker({ alchemy, bullmq, database: source([]) });
    await worker.ready;
    const current = address(1);
    failFor(alchemy, current, new Error("first failed"));

    await expect(jobFinished(current)).rejects.toThrow("account subscription failed");

    expect(calls(alchemy, current)).toStrictEqual([
      ["anvil", [current]],
      ["optimism", [current]],
    ]);
  });

  it("warns and fails before reaching provider capacity", async () => {
    const alchemy = api();
    const current = address(1);
    alchemy.getWebhooks.mockResolvedValue([webhook("full")]);
    alchemy.getWebhookAddresses.mockResolvedValue({
      data: [],
      pagination: { cursors: {}, total_count: 100_000 },
    });

    worker = subscribeWorker({ alchemy, bullmq, database: source([current]) });

    await expect(worker.ready).rejects.toThrow("activity webhook reconciliation failed");
    expect(calls(alchemy, current)).toStrictEqual([]);
    expect(captureMessage).toHaveBeenCalledExactlyOnceWith("alchemy activity webhook nearing capacity", {
      level: "warning",
      tags: { network: "ANVIL", webhook: "full" },
      extra: { addresses: 100_000 },
    });
  });

  it("skips webhooks that already hold every account", async () => {
    const alchemy = api();
    const current = address(1);
    alchemy.getWebhooks.mockResolvedValue([webhook("hook")]);
    alchemy.getWebhookAddresses.mockResolvedValue({
      data: [current],
      pagination: { cursors: {}, total_count: 1 },
    });

    worker = subscribeWorker({ alchemy, bullmq, database: source([current]) });
    await worker.ready;

    expect(alchemy.getWebhookAddresses).toHaveBeenCalledExactlyOnceWith("hook");
    expect(calls(alchemy, current)).toStrictEqual([]);
    expect(captureMessage).not.toHaveBeenCalled();
  });

  it("subscribes an account to every active webhook", async () => {
    mocks.networks = networks("ANVIL", "OPT_SEPOLIA");
    const alchemy = api();
    alchemy.getWebhooks.mockResolvedValue([webhook("anvil"), webhook("optimism", "OPT_SEPOLIA")]);
    worker = subscribeWorker({ alchemy, bullmq, database: source([]) });
    await worker.ready;

    await jobFinished(account);

    expect(calls(alchemy, account)).toStrictEqual([
      ["anvil", [account]],
      ["optimism", [account]],
    ]);
    expect(vi.mocked(startSpan)).toHaveBeenCalledWith(
      expect.objectContaining({ forceTransaction: true, name: "subscribe worker" }),
      expect.any(Function),
    );
    expect(vi.mocked(startSpan)).toHaveBeenCalledWith(
      expect.objectContaining({ name: "subscribe", op: "queue.process" }),
      expect.any(Function),
    );
    expect(captures()).toStrictEqual([]);
  });

  it("subscribes an account to the other backend's active webhooks", async () => {
    const alchemy = api();
    const owner = privateKeyToAddress(padHex("0x5ab"));
    const current = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner), y: zeroHash });
    await database.insert(credentials).values({
      id: "subscribe-peers",
      publicKey: new Uint8Array(hexToBytes(owner)),
      account: current,
      factory: exaAccountFactoryAddress,
    });
    alchemy.getWebhooks.mockResolvedValue([
      webhook("own"),
      { ...webhook("peer"), name: "activity:8453" },
      { ...webhook("graphql"), name: "activity:8453", webhook_type: "GRAPHQL" },
      { ...webhook("block"), name: "block:8453" },
      { ...webhook("unnamed"), name: "" },
      { ...webhook("nameless"), name: undefined },
      { ...webhook("inactive", "ANVIL", false), name: "activity:10" },
      { ...webhook("network", "OPT_SEPOLIA"), name: "activity:84532" },
    ]);
    worker = subscribeWorker({ alchemy, bullmq, database });
    await worker.ready;

    expect(alchemy.getWebhookAddresses.mock.calls).toStrictEqual([["own"], ["own"]]);
    expect(alchemy.addWebhookAddresses).toHaveBeenCalledWith("own", expect.arrayContaining([current]));
    expect(
      alchemy.addWebhookAddresses.mock.calls.filter(([id, addresses]) => id !== "own" && addresses.includes(current)),
    ).toStrictEqual([]);

    alchemy.addWebhookAddresses.mockClear();
    own.add(current);
    const result = finished(events, current);
    await subscribe.enqueue(current);
    await result;

    expect(calls(alchemy, current)).toStrictEqual([
      ["own", [current]],
      ["peer", [current]],
    ]);
    expect(alchemy.createWebhook).not.toHaveBeenCalled();
    expect(alchemy.setWebhookActive).not.toHaveBeenCalled();
    expect(captures()).toStrictEqual([]);
  });

  it("activates an empty inactive webhook after its first subscription", async () => {
    const alchemy = api();
    alchemy.getWebhooks.mockResolvedValue([webhook("stale", "ETH_MAINNET")]);
    alchemy.createWebhook.mockResolvedValue(webhook("new", "ANVIL", false));
    worker = subscribeWorker({ alchemy, bullmq, database: source([]) });
    await worker.ready;

    await jobFinished(account);

    expect(calls(alchemy, account)).toStrictEqual([["new", [account]]]);
    expect(alchemy.setWebhookActive).toHaveBeenCalledExactlyOnceWith("new", true);
    expect(alchemy.setWebhookActive.mock.invocationCallOrder[0]).toBeGreaterThan(
      Math.min(...alchemy.addWebhookAddresses.mock.invocationCallOrder),
    );
  });

  it("retries alchemy failures", async () => {
    const alchemy = api();
    worker = subscribeWorker({ alchemy, bullmq, database: source([]) });
    await worker.ready;
    failFor(alchemy, account, new Error("bad"));

    await jobFinished(account, { attempts: 2, backoff: { type: "fixed", delay: 1 } });

    expect(calls(alchemy, account)).toStrictEqual([
      ["hook", [account]],
      ["hook", [account]],
    ]);
    expect(captures()).toStrictEqual([]);
  });

  it("normalizes non-error failures", async () => {
    const alchemy = api();
    worker = subscribeWorker({ alchemy, bullmq, database: source([]) });
    await worker.ready;
    failFor(alchemy, account, "bad");
    const setUser = await spyScopeSetUser();

    await expect(jobFinished(account)).rejects.toThrow("account subscription failed");

    expect(users(setUser)).toStrictEqual([[{ id: account }]]);
    expect(captures()).toStrictEqual([
      [
        expect.objectContaining({ message: "account subscription failed", errors: ["bad"] }),
        {
          level: "error",
          tags: { queue: "subscribe", job: "subscribe" },
          extra: { account, attempts: 1, id: account },
        },
      ],
    ]);
  });

  it("continues sentry traces", async () => {
    const alchemy = api();
    worker = subscribeWorker({ alchemy, bullmq, database: source([]) });
    await worker.ready;

    await jobFinished(account, undefined, { sentryBaggage: "baggage", sentryTrace: "trace" });

    expect(vi.mocked(continueTrace)).toHaveBeenCalledWith(
      { sentryTrace: "trace", baggage: "baggage" },
      expect.any(Function),
    );
  });

  it("captures worker errors", async () => {
    const error = new Error("worker error");
    worker = subscribeWorker({ alchemy: api(), bullmq, database: source([]) });
    await worker.ready;

    const before = vi.mocked(captureException).mock.calls.length;

    worker.queue.emit("error", error);

    expect(vi.mocked(captureException).mock.calls.slice(before)).toStrictEqual([
      [error, { level: "error", tags: { queue: "subscribe" } }],
    ]);
  });

  it("captures failed events without a job", async () => {
    const error = new Error("failed event error");
    worker = subscribeWorker({ alchemy: api(), bullmq, database: source([]) });
    await worker.ready;
    const setUser = await spyScopeSetUser();
    const [before, scoped] = [vi.mocked(captureException).mock.calls.length, setUser.mock.calls.length];

    worker.queue.emit("failed", undefined, error, "active");

    expect(setUser.mock.calls.slice(scoped)).toStrictEqual([]);
    expect(vi.mocked(captureException).mock.calls.slice(before)).toStrictEqual([
      [
        error,
        {
          level: "error",
          tags: { queue: "subscribe", job: undefined },
          extra: { account: undefined, attempts: undefined, id: undefined },
        },
      ],
    ]);
  });

  it("captures persisted terminal failures", async () => {
    const error = new Error("alchemy failed");
    const alchemy = api();
    worker = subscribeWorker({ alchemy, bullmq, database: source([]) });
    await worker.ready;
    failFor(alchemy, account, error);
    const setUser = await spyScopeSetUser();

    await expect(jobFinished(account, { removeOnFail: false })).rejects.toThrow("account subscription failed");

    await expect(queue.getJobState(account)).resolves.toBe("failed");
    const job = await queue.getJob(account);
    if (!job) throw new Error("job not found");
    expect(job.id).toBe(account);
    expect(job.failedReason).toBe("account subscription failed");
    expect(job.attemptsMade).toBe(1);
    expect(job.stacktrace).toHaveLength(1);
    expect(users(setUser)).toStrictEqual([[{ id: account }]]);
    expect(captures()).toStrictEqual([
      [
        expect.objectContaining({ message: "account subscription failed", errors: [error] }),
        {
          level: "error",
          tags: { queue: "subscribe", job: "subscribe" },
          extra: { account, attempts: 1, id: account },
        },
      ],
    ]);
    await job.remove();
  });

  it("captures only terminal failed events", async () => {
    const error = new Error("alchemy failed");
    const alchemy = api();
    worker = subscribeWorker({ alchemy, bullmq, database: source([]) });
    await worker.ready;
    failFor(alchemy, account, error, error);
    const setUser = await spyScopeSetUser();

    await expect(jobFinished(account, { attempts: 2, backoff: { type: "fixed", delay: 1 } })).rejects.toThrow(
      "account subscription failed",
    );

    expect(calls(alchemy, account)).toStrictEqual([
      ["hook", [account]],
      ["hook", [account]],
    ]);
    expect(users(setUser)).toStrictEqual([[{ id: account }]]);
    expect(captures()).toStrictEqual([
      [
        expect.objectContaining({ message: "account subscription failed", errors: [error] }),
        {
          level: "error",
          tags: { queue: "subscribe", job: "subscribe" },
          extra: { account, attempts: 2, id: account },
        },
      ],
    ]);
  });
});

async function jobFinished(
  current: Address,
  options?: JobsOptions,
  trace?: Pick<Subscribe, "sentryBaggage" | "sentryTrace">,
) {
  own.add(current);
  const result = finished(events, current);
  await queue.add(
    name,
    { account: current, ...trace },
    { attempts: 1, jobId: current, removeOnComplete: true, removeOnFail: true, ...options },
  );
  await result.catch(async (error: unknown) => {
    await vi.waitUntil(() => captures().length > 0);
    throw error;
  });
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

function calls(alchemy: ReturnType<typeof api>, ...owned: Address[]) {
  return alchemy.addWebhookAddresses.mock.calls.filter(([, addresses]) =>
    addresses.every((current) => owned.includes(current)),
  );
}

function failFor(alchemy: ReturnType<typeof api>, current: Address, ...errors: unknown[]) {
  alchemy.addWebhookAddresses.mockImplementation((_, addresses) => {
    const error = addresses.includes(current) ? errors.shift() : undefined;
    return error === undefined ? Promise.resolve() : Promise.reject(error); // eslint-disable-line @typescript-eslint/prefer-promise-reject-errors -- mirrors any rejection
  });
}

function captures() {
  return vi
    .mocked(captureException)
    .mock.calls.filter(([, context]) =>
      own.has(String((context as undefined | { extra?: { id?: string } })?.extra?.id)),
    );
}

function users(setUser: ReturnType<typeof vi.fn>) {
  return setUser.mock.calls.filter(([user]) => own.has((user as { id: string }).id));
}

function activateAfterAdding(alchemy: ReturnType<typeof api>, ...owned: Address[]) {
  alchemy.setWebhookActive.mockImplementation((id) => {
    expect(calls(alchemy, ...owned)).toContainEqual([id, owned]);
    return Promise.resolve();
  });
}

function gate(alchemy: ReturnType<typeof api>, ...owned: Address[]) {
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  alchemy.addWebhookAddresses.mockImplementation(async (_, addresses) => {
    if (!addresses.every((current) => owned.includes(current))) await held;
  });
}

function api() {
  return {
    addWebhookAddresses: vi.fn<ReturnType<typeof createAlchemy>["addWebhookAddresses"]>().mockResolvedValue(),
    createWebhook: vi.fn<ReturnType<typeof createAlchemy>["createWebhook"]>(),
    deleteWebhook: vi.fn<ReturnType<typeof createAlchemy>["deleteWebhook"]>(),
    getWebhookAddresses: vi.fn<ReturnType<typeof createAlchemy>["getWebhookAddresses"]>().mockResolvedValue({
      data: [],
      pagination: { cursors: {}, total_count: 0 },
    }),
    getWebhooks: vi.fn<ReturnType<typeof createAlchemy>["getWebhooks"]>().mockResolvedValue([webhook("hook")]),
    headers: { "Content-Type": "application/json", "X-Alchemy-Token": "test" },
    setWebhookActive: vi.fn<ReturnType<typeof createAlchemy>["setWebhookActive"]>().mockResolvedValue(),
  } satisfies ReturnType<typeof createAlchemy>;
}

function webhook(id: string, network = "ANVIL", active = true): Webhook {
  return {
    id,
    is_active: active,
    name: activityName,
    network,
    signing_key: `${id}-key`,
    webhook_type: "ADDRESS_ACTIVITY",
    webhook_url: "https://exa.test/hooks/activity",
  };
}

function address(index: number) {
  return parse(Address, padHex(toHex(index), { size: 20 }));
}

function networks(...capabilities: string[]) {
  return new Map(
    capabilities.map((capability) => [capability, { ...chain, activity: true as const, alchemyNetwork: capability }]),
  );
}

function source(accounts: Address[] | Promise<{ account: Address }[]>) {
  return {
    query: {
      credentials: {
        findMany: () =>
          accounts instanceof Promise ? accounts : Promise.resolve(accounts.map((current) => ({ account: current }))),
      },
    },
  } as unknown as NodePgDatabase<typeof schema>;
}
