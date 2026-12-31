import sendPushNotificationMock from "../mocks/onesignal";
import "../mocks/sentry";
import { walletClient } from "../mocks/wallet";

import { SPAN_STATUS_OK } from "@sentry/core";
import { captureException, continueTrace, spanToTraceHeader, startNewTrace, startSpan, withScope } from "@sentry/node";
import { deserialize } from "@wagmi/core";
import { Queue, QueueEvents, Job as QueueJob } from "bullmq";
import { v5 } from "uuid";
import { parse } from "valibot";
import {
  BaseError,
  bytesToBigInt,
  ContractFunctionRevertedError,
  createTestClient,
  encodeErrorResult,
  erc20Abi,
  hexToBytes,
  http,
  nonceManager,
  padHex,
  parseEther,
  publicActions,
  walletActions,
  zeroAddress,
  zeroHash,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { moonbeamDev } from "viem/chains";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import { dataSuffix } from "@exactly/common/attribution";
import deriveAddress from "@exactly/common/deriveAddress";
import chain, {
  activityChains,
  auditorAbi,
  chains,
  exaAccountFactoryAbi,
  exaAccountFactoryAddress,
  exaPluginAbi,
  exaPreviewerAbi,
  firewallAbi,
  marketAbi,
  marketWETHAddress,
  previewerAbi,
  previewerAddress,
  usdcAddress,
  wethAddress,
} from "@exactly/common/generated/chain";
import { Address } from "@exactly/common/validation";

import t from "../../i18n";
import decodePublicKey from "../../utils/decodePublicKey";
import { key } from "../../utils/liquidity";
import createOnesignal from "../../utils/onesignal";
import publicClient, { clients } from "../../utils/publicClient";
import { bullmq } from "../../utils/redis";
import createSegment from "../../utils/segment";
import wallet from "../../utils/wallet";
import createPoke from "../../workers/poke/queue";
import pokeWorker from "../../workers/poke/worker";
import anvilClient from "../anvilClient";
import listen, { flush } from "../events";
import { finished, tip } from "../redis";

import type { Job as Poke } from "../../workers/poke/job";
import type * as C from "@exactly/common/generated/chain";
import type * as sentry from "@sentry/node";
import type { JobsOptions } from "bullmq";
import type { EventEmitter } from "node:events";

const eth = parse(Address, "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee");
const token = parse(Address, wethAddress);
const token2 = parse(Address, usdcAddress);
const unknownAsset = parse(Address, "0x3333333333333333333333333333333333333333");
const weth = parse(Address, wethAddress);
const salt = parse(Address, padHex("0x0", { size: 20 }));
const poker = privateKeyToAccount(padHex("0xb0b"));
const poke = createPoke(bullmq);
const anvil2 = activityChains.get(moonbeamDev.id);
if (!anvil2?.smartAccount) throw new Error("missing anvil2");
const anvil2Client = createTestClient({ chain: anvil2, mode: "anvil", transport: http() })
  .extend(publicActions)
  .extend(walletActions);
const anvil2Auditor = await anvil2Client.readContract({
  address: parse(Address, chains.get(moonbeamDev.id)?.exaPreviewer),
  functionName: "AUDITOR",
  abi: exaPreviewerAbi,
});
const minter = privateKeyToAccount(generatePrivateKey(), { nonceManager });
await Promise.all(
  [anvilClient, anvil2Client].map((client) => client.setBalance({ address: minter.address, value: 10n ** 20n })),
);
const allower = wallet(poker, anvil2);
const createWallet = vi.mocked(wallet).getMockImplementation();
if (!createWallet) throw new Error("missing wallet");
const mocks = vi.hoisted(() => ({
  closeSegment: vi.fn(),
  isBase: vi.fn<(base: boolean) => boolean>(),
  lifiURL: vi.fn<(url: string | undefined) => string | undefined>(),
  segmentOn: vi.fn<(event: string, listener: (error: Error) => void) => void>(),
  track: vi.fn(),
}));

vi.mock("@exactly/common/generated/chain", async (importOriginal) => {
  const original = await importOriginal<typeof C>();
  return {
    ...original,
    get isBase() {
      return mocks.isBase(original.isBase);
    },
    get lifiURL() {
      return mocks.lifiURL(original.lifiURL);
    },
  };
});
vi.mock("@segment/analytics-node", () => ({
  Analytics: class {
    closeAndFlush = mocks.closeSegment;
    on = mocks.segmentOn;
    track = mocks.track;
  },
}));

const onesignal = createOnesignal('{"2f79a35c-8b11-4725-84d8-fc096f3f216e":"onesignal"}');
let segment: ReturnType<typeof createSegment>;
let account: Address;
let request: Parameters<ReturnType<typeof createPoke>["enqueue"]>[0];

const queue = new Queue<Poke, void, "poke">("poke", { connection: bullmq });
const events = new QueueEvents("poke", { connection: bullmq, lastEventId: await tip(bullmq, queue) });
let worker: Awaited<ReturnType<typeof pokeWorker>>;
let segmentError: ((error: Error) => void) | undefined;
let segmentEvent: string | undefined;

async function jobFinished(
  current: Parameters<ReturnType<typeof createPoke>["enqueue"]>[0],
  options?: JobsOptions,
  trace: Pick<Poke, "sentryBaggage" | "sentryTrace"> = headers(),
) {
  const id = [current.chainId, current.account, ...(current.assets ?? [])].join("-");
  if (trace.sentryTrace) traces.add(trace.sentryTrace.split("-")[0] ?? "");
  const result = finished(events, id);
  const job = await queue.add(
    "poke",
    { ...current, ...trace },
    { attempts: 1, jobId: id, removeOnComplete: true, removeOnFail: true, ...options },
  );
  await result.catch(async (error: unknown) => {
    await vi.waitUntil(() => captures().length > 0);
    throw error;
  });
  return job;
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

const realFetch = globalThis.fetch;

function mockLifi(response = Response.json({ priceUSD: "100" })) {
  return vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    return /^(?:https:\/\/li\.quest|http:\/\/localhost:3000\/hooks\/mockfi)\/v1\//.test(url)
      ? Promise.resolve(response.clone())
      : realFetch(input, init);
  });
}

function captured(...jobs: { data: Poke }[]) {
  return recorded
    .filter(({ trace }) => trace && jobs.some(({ data }) => data.sentryTrace?.startsWith(`${trace}-`)))
    .map(({ parameters }) => parameters);
}

async function spySpanSetAttribute(id: string) {
  const { startSpan: realStartSpan } = await vi.importActual<typeof sentry>("@sentry/node");
  const setAttribute = vi.fn();
  vi.mocked(startSpan).mockImplementation(((options, callback) =>
    realStartSpan(options, (span) => {
      if (options.attributes?.["messaging.message.id"] !== id) return callback(span);
      const originalSetAttribute = span.setAttribute.bind(span);
      span.setAttribute = (...args: Parameters<typeof span.setAttribute>) => {
        setAttribute(...args);
        return originalSetAttribute(...args);
      };
      return callback(span);
    })) as typeof startSpan);
  return setAttribute;
}

async function spyRechecks() {
  const { startSpan: realStartSpan } = await vi.importActual<typeof sentry>("@sentry/node");
  const rechecks: unknown[] = [];
  vi.mocked(startSpan).mockImplementation(((options, callback) => {
    const result = realStartSpan(options, callback);
    if (options.name === "poke recheck" && options.attributes?.account === account) rechecks.push(result);
    return result;
  }) as typeof startSpan);
  return rechecks;
}

const traces = new Set<string>();
let recorded: { parameters: Parameters<typeof captureException>; trace?: string }[] = [];
let wallets: { parameters: Parameters<typeof wallet>; trace?: string }[] = [];

function scoped<T>(entries: { parameters: T; trace?: string }[]) {
  return entries.filter(({ trace }) => !trace || traces.has(trace)).map(({ parameters }) => parameters);
}

function captures() {
  return scoped(recorded);
}

function walletCalls() {
  return scoped(wallets);
}

async function traceJobs(ids: string[]) {
  for (const job of await Promise.all(ids.map((id) => queue.getJob(id)))) {
    traces.add(job?.data.sentryTrace?.split("-")[0] ?? "");
  }
}

function pushes() {
  return sendPushNotificationMock.mock.calls.filter(([{ userId }]) => userId === account);
}

function tracks() {
  return mocks.track.mock.calls.filter(([event]) => (event as { userId: string }).userId === account);
}

function users(setUser: ReturnType<typeof vi.fn>) {
  return setUser.mock.calls.filter(([user]) => (user as undefined | { id?: string })?.id === account);
}

function reads(readContract: MockInstance<typeof publicClient.readContract>) {
  return readContract.mock.calls.filter(([{ args }]) => args?.includes(account));
}

function walletsWithoutSmartAccount() {
  return vi.mocked(wallet).mock.calls.filter(([, network]) => !(network as typeof anvil2 | undefined)?.smartAccount);
}

beforeEach(async () => {
  vi.restoreAllMocks();
  traces.clear();
  recorded = [];
  wallets = [];
  const {
    captureException: capture,
    getActiveSpan,
    getCurrentScope,
    spanToJSON,
  } = await vi.importActual<typeof sentry>("@sentry/node");
  const trace = () => {
    const span = getActiveSpan();
    return span && spanToJSON(span).trace_id;
  };
  vi.mocked(captureException).mockImplementation((...parameters) => {
    const { traceId, parentSpanId } = getCurrentScope().getPropagationContext();
    recorded.push({ parameters, trace: trace() ?? (parentSpanId ? traceId : undefined) });
    return capture(...parameters);
  });
  vi.mocked(wallet).mockImplementation((...parameters) => {
    wallets.push({ parameters, trace: trace() });
    return createWallet(...parameters);
  });
  mocks.closeSegment.mockReset().mockImplementation(() => Promise.resolve());
  mocks.segmentOn.mockReset();
  mocks.track.mockReset();
  mocks.isBase.mockReset().mockImplementation((base) => base);
  mocks.lifiURL.mockReset().mockImplementation((url) => url);
  mockLifi();
  sendPushNotificationMock.mockResolvedValue({});
  ({ account, request } = createRequest());
  const waitForReceipt = publicClient.waitForTransactionReceipt;
  vi.spyOn(publicClient, "waitForTransactionReceipt").mockImplementation((parameters) =>
    waitForReceipt({ ...parameters, checkReplacement: false, pollingInterval: 10 }),
  );
});
afterAll(async () => {
  await Promise.all([events.close(), queue.close(), poke.close()]);
});

describe("poke queue", () => {
  it("publishes account poke jobs", async () => {
    await expect(poke.enqueue(request)).resolves.toBeUndefined();

    const id = `${request.chainId}-${account}`;
    const job = await queue.getJob(id);
    if (!job) throw new Error("job not found");
    expect(job.id).toBe(id);
    expect(job.name).toBe("poke");
    expect(job.data).toStrictEqual({
      ...request,
      sentryBaggage: expect.any(String) as string,
      sentryTrace: expect.any(String) as string,
    });
    expect(job.opts).toStrictEqual({
      attempts: 10,
      backoff: { type: "exponential", delay: 1000 },
      jobId: id,
      removeOnComplete: true,
      removeOnFail: true,
    });
    await expect(job.getState()).resolves.toBe("waiting");
    expect(startSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "poke",
        op: "queue.publish",
        attributes: { "messaging.destination.name": "poke" },
      }),
      expect.any(Function),
    );
    expect(captureException).not.toHaveBeenCalled();
    await job.remove();
  });

  it("includes assets in job ids", async () => {
    await poke.enqueue({ ...request, assets: [token] });

    const id = `${request.chainId}-${account}-${token}`;
    const job = await queue.getJob(id);
    if (!job) throw new Error("job not found");
    expect(job.id).toBe(id);
    expect(job.data).toStrictEqual({
      ...request,
      assets: [token],
      sentryBaggage: expect.any(String) as string,
      sentryTrace: expect.any(String) as string,
    });
    await job.remove();
  });

  it("keeps chains separate in job ids", async () => {
    await Promise.all([poke.enqueue(request), poke.enqueue({ ...request, chainId: 1 })]);

    const [current, mainnet] = await Promise.all([
      queue.getJob(`${request.chainId}-${account}`),
      queue.getJob(`1-${account}`),
    ]);
    if (!current || !mainnet) throw new Error("job not found");
    expect([current.id, mainnet.id]).toStrictEqual([`${request.chainId}-${account}`, `1-${account}`]);
    await Promise.all([current.remove(), mainnet.remove()]);
  });

  it("publishes backfill poke jobs with low priority", async () => {
    const other = createRequest();

    await expect(poke.backfill([request, { ...other.request, assets: [token] }])).resolves.toBeUndefined();

    const ids = [`${request.chainId}-${account}`, `${request.chainId}-${other.account}-${token}`];
    const jobs = await Promise.all(
      ids.map(async (id) => {
        const job = await queue.getJob(id);
        if (!job) throw new Error("job not found");
        return job;
      }),
    );
    expect(jobs.map((job) => job.id)).toStrictEqual(ids);
    expect(jobs.map((job) => job.data)).toStrictEqual(
      [request, { ...other.request, assets: [token] }].map((data) => ({
        ...data,
        sentryBaggage: expect.any(String) as string,
        sentryTrace: expect.any(String) as string,
      })),
    );
    expect(jobs.map((job) => job.opts.priority)).toStrictEqual([1, 1]);
    await expect(Promise.all(jobs.map((job) => job.getState()))).resolves.toStrictEqual(["prioritized", "prioritized"]);
    expect(captureException).not.toHaveBeenCalled();
    await Promise.all(jobs.map((job) => job.remove()));
  });

  it("moves a waiting backfill poke ahead of backfills on promotion", async () => {
    const [live, sibling] = [createRequest(), createRequest()];
    const ids = [live, { account, request }, sibling].map((current) => `${current.request.chainId}-${current.account}`);
    await poke.enqueue(live.request);
    await poke.backfill([request, sibling.request]);
    await poke.enqueue(request);

    await expect(poke.promote(request)).resolves.toBeUndefined();

    const jobs = await Promise.all(
      ids.map(async (id) => {
        const job = await queue.getJob(id);
        if (!job) throw new Error("job not found");
        return job;
      }),
    );
    expect(jobs.map(({ priority }) => priority)).toStrictEqual([0, 0, 1]);
    await expect(Promise.all(jobs.map((job) => job.getState()))).resolves.toStrictEqual([
      "waiting",
      "waiting",
      "prioritized",
    ]);
    const waiting = await queue.getWaiting();
    expect(waiting.map(({ id }) => id).filter((id) => id !== undefined && ids.includes(id))).toStrictEqual(
      ids.slice(0, 2),
    );
    expect(captureException).not.toHaveBeenCalled();
    await Promise.all(jobs.map((job) => job.remove()));
  });

  it("leaves live pokes in place on promotion", async () => {
    const live = createRequest();
    const ids = [account, live.account].map((address) => `${request.chainId}-${address}`);
    await poke.enqueue(request);
    await poke.enqueue(live.request);

    await expect(poke.promote(request)).resolves.toBeUndefined();

    const waiting = await queue.getWaiting();
    expect(waiting.map(({ id }) => id).filter((id) => id !== undefined && ids.includes(id))).toStrictEqual(ids);
    await Promise.all(ids.map((id) => queue.remove(id)));
  });

  it("promotes only the backfill poke for the same assets", async () => {
    const ids = [`${request.chainId}-${account}-${token}`, `${request.chainId}-${account}`];
    await poke.backfill([{ ...request, assets: [token] }, request]);

    await expect(poke.promote({ ...request, assets: [token] })).resolves.toBeUndefined();

    const jobs = await Promise.all(
      ids.map(async (id) => {
        const job = await queue.getJob(id);
        if (!job) throw new Error("job not found");
        return job;
      }),
    );
    expect(jobs.map(({ priority }) => priority)).toStrictEqual([0, 1]);
    await expect(Promise.all(jobs.map((job) => job.getState()))).resolves.toStrictEqual(["waiting", "prioritized"]);
    await Promise.all(jobs.map((job) => job.remove()));
  });

  it("skips promotion when the backfill poke finishes first", async () => {
    await poke.backfill([request]);
    const { changePriority } = QueueJob.prototype; // eslint-disable-line @typescript-eslint/unbound-method
    vi.spyOn(QueueJob.prototype, "changePriority").mockImplementationOnce(async function (this: QueueJob, options) {
      await this.remove();
      return changePriority.call(this, options);
    });

    await expect(poke.promote(request)).resolves.toBeUndefined();

    await expect(queue.getJob(`${request.chainId}-${account}`)).resolves.toBeUndefined();
  });

  it("propagates promotion failures", async () => {
    const error = new Error("promotion error");
    await poke.backfill([request]);
    vi.spyOn(QueueJob.prototype, "changePriority").mockRejectedValueOnce(error);

    await expect(poke.promote(request)).rejects.toThrow(error);

    await queue.remove(`${request.chainId}-${account}`);
  });

  it("propagates queue failures", async () => {
    const error = new Error("queue error");
    vi.spyOn(Queue.prototype, "add").mockRejectedValueOnce(error);

    await expect(poke.enqueue(request)).rejects.toThrow(error);

    expect(captureException).not.toHaveBeenCalled();
  });

  it("promotes a delayed poke for the same assets", async () => {
    const id = `${request.chainId}-${account}-${token}`;
    await queue.add("poke", { ...request, assets: [token] }, { jobId: id, delay: 60_000 });

    await expect(poke.enqueue({ ...request, assets: [token] })).resolves.toBeUndefined();

    await expect(queue.getJobState(id)).resolves.toBe("waiting");
    expect(captureException).not.toHaveBeenCalled();
    await queue.remove(id);
  });

  it("skips promotion when the delayed poke runs first", async () => {
    const id = `${request.chainId}-${account}`;
    await queue.add("poke", request, { jobId: id, delay: 60_000 });
    const { promote } = QueueJob.prototype; // eslint-disable-line @typescript-eslint/unbound-method
    vi.spyOn(QueueJob.prototype, "promote").mockImplementationOnce(async function (this: QueueJob) {
      await promote.call(this);
      return promote.call(this);
    });

    await expect(poke.enqueue(request)).resolves.toBeUndefined();

    await expect(queue.getJobState(id)).resolves.toBe("waiting");
    await queue.remove(id);
  });

  it("propagates delayed promotion failures", async () => {
    const error = new Error("promotion error");
    const id = `${request.chainId}-${account}`;
    await queue.add("poke", request, { jobId: id, delay: 60_000 });
    vi.spyOn(QueueJob.prototype, "promote").mockRejectedValueOnce(error);

    await expect(poke.enqueue(request)).rejects.toThrow(error);

    await queue.remove(id);
  });

  it("pokes live accounts before backfills", async () => {
    const deposit = parseEther("5");
    const live = createRequest();
    const first = `${request.chainId}-${live.account}`;
    const second = `${request.chainId}-${account}`;
    const ids = [first, second];
    await Promise.all([live.account, account].map((address) => anvilClient.setBalance({ address, value: deposit })));
    const active: string[] = [];
    const listener = ({ jobId }: { jobId: string }) => {
      if (ids.includes(jobId)) active.push(jobId);
    };
    events.on("active", listener);
    const backfillPoked = finished(events, second);
    const poked = finished(events, first).then(async () => {
      if (!(await queue.remove(second))) await backfillPoked;
    });
    await poke.backfill([request]);
    await poke.enqueue(live.request);
    await traceJobs(ids);

    const consumer = pokeWorker({ bullmq, onesignal, poker, segment: createSegment("segment") });
    await poked.finally(() => {
      events.off("active", listener);
      return consumer.close();
    });

    expect(active[0]).toBe(first);
    expect(active).toStrictEqual(ids.slice(0, active.length));
    expect(captures()).toStrictEqual([]);
  });
});

describe("poke worker", () => {
  beforeAll(async () => {
    mocks.segmentOn.mockImplementationOnce((event, listener) => {
      segmentError = listener;
      segmentEvent = event;
    });
    segment = createSegment("segment");
    worker = pokeWorker({ bullmq, onesignal, poker, segment });
    await worker.ready;
  });

  afterAll(() => worker.close());

  it("captures segment errors", () => {
    const error = new Error("segment error");
    if (!segmentError) throw new Error("missing segment error handler");

    const before = vi.mocked(captureException).mock.calls.length;
    segmentError(error);

    expect(segmentEvent).toBe("error");
    expect(vi.mocked(captureException).mock.calls.slice(before)).toStrictEqual([[error, { level: "error" }]]);
  });

  it("rejects unsupported chains before creating a wallet", async () => {
    const readContract = vi.spyOn(publicClient, "readContract");
    const setUser = await spyScopeSetUser();

    await expect(jobFinished({ ...request, chainId: 0 })).rejects.toThrow("unsupported chain 0");

    expect(walletsWithoutSmartAccount()).toStrictEqual([]);
    expect(reads(readContract)).toStrictEqual([]);
    expect(pushes()).toStrictEqual([]);
    expect(users(setUser)).toStrictEqual([[{ id: account }]]);
    expect(captures()).toStrictEqual([
      [
        expect.objectContaining({ message: "unsupported chain 0" }),
        {
          extra: { account, attempts: 1, id: `0-${account}` },
          fingerprint: ["{{ default }}", "unknown"],
          level: "error",
          tags: { queue: "poke", job: "poke" },
        },
      ],
    ]);
  });

  it("rejects known chains without smart accounts before creating a wallet", async () => {
    const anvil = activityChains.get(chain.id);
    if (!anvil) throw new Error("missing anvil");
    const known = { ...anvil, id: Math.max(...activityChains.keys()) + 1, smartAccount: undefined };
    const get = activityChains.get.bind(activityChains);
    vi.spyOn(activityChains, "get").mockImplementation((id) => (id === known.id ? known : get(id)));
    const readContract = vi.spyOn(publicClient, "readContract");
    const setUser = await spyScopeSetUser();

    await expect(jobFinished({ ...request, chainId: known.id })).rejects.toThrow(`unsupported chain ${known.id}`);

    expect(walletsWithoutSmartAccount()).toStrictEqual([]);
    expect(reads(readContract)).toStrictEqual([]);
    expect(pushes()).toStrictEqual([]);
    expect(users(setUser)).toStrictEqual([[{ id: account }]]);
    expect(captures()).toStrictEqual([
      [
        expect.objectContaining({ message: `unsupported chain ${known.id}` }),
        {
          extra: { account, attempts: 1, id: `${known.id}-${account}` },
          fingerprint: ["{{ default }}", "unknown"],
          level: "error",
          tags: { queue: "poke", job: "poke" },
        },
      ],
    ]);
  });

  it("deploys and pokes funded accounts after allow", async () => {
    const published = await listen(account);
    const deposit = parseEther("5");
    const setAttribute = await spySpanSetAttribute(`${request.chainId}-${account}`);
    await anvilClient.setBalance({ address: account, value: deposit });
    const add = vi.spyOn(Queue.prototype, "add");

    const job = await jobFinished(request);

    expect(await publicClient.getCode({ address: account })).toBeDefined();
    expect(await getWETHMarket(account)).toMatchObject({ deposited: deposit, isCollateral: true });
    expect(credits(add)).toStrictEqual([
      ["credit", expect.objectContaining({ account }), { jobId: `poke-${job.id}-1` }],
    ]);
    expect(walletCalls()).toStrictEqual([[poker, activityChains.get(chain.id)]]);
    expect(mocks.track).toHaveBeenCalledWith({ event: "AccountFunded", userId: account, properties: { source: null } });
    expect(pushes()).toStrictEqual([
      [
        {
          userId: account,
          headings: t("Account assets updated"),
          contents: t("Your funds are ready to use"),
          idempotencyKey: v5(`https://exact.ly/poke/${job.id}/${job.timestamp}`, v5.URL),
          topic: "assets",
        },
      ],
    ]);
    await vi.waitFor(() => expect(published).toHaveBeenCalledExactlyOnceWith("activity"));
    expect(setAttribute.mock.calls.filter(([attribute]) => attribute === "exa.new")).toStrictEqual([["exa.new", true]]);
    expect(startSpan).toHaveBeenCalledWith(
      expect.objectContaining({ forceTransaction: true, name: "poke worker" }),
      expect.any(Function),
    );
    expect(startSpan).toHaveBeenCalledWith(
      expect.objectContaining({ name: "poke", op: "queue.process" }),
      expect.any(Function),
    );
    expect(captures()).toStrictEqual([]);
  });

  it("pokes multiple accounts", async () => {
    const deposit = parseEther("5");
    const requests = Array.from({ length: 3 }, createRequest);
    await Promise.all(
      requests.map(({ account: current }) => anvilClient.setBalance({ address: current, value: deposit })),
    );

    await Promise.all(requests.map(({ request: current }) => jobFinished(current)));

    for (const { account: current } of requests) {
      expect(await getWETHMarket(current)).toMatchObject({ deposited: deposit, isCollateral: true });
    }
    expect(captures()).toStrictEqual([]);
  });

  it("captures account funding tracking errors", async () => {
    const error = new Error("tracking error");
    mocks.track.mockImplementation(({ userId }: { userId: string }) => {
      if (userId === account) throw error;
    });

    await jobFinished({ ...request, assets: [unknownAsset], origin: "activity" });

    expect(await publicClient.getCode({ address: account })).toBeDefined();
    expect(tracks()).toStrictEqual([
      [
        {
          event: "AccountFunded",
          userId: account,
          properties: { source: null },
        },
      ],
    ]);
    expect(pushes()).toStrictEqual([]);
    expect(captures()).toStrictEqual([[error, { level: "error" }]]);
  });

  it("pokes weth with eth", async () => {
    const ethDeposit = parseEther("5");
    const wethDeposit = parseEther("2");
    await Promise.all([
      anvilClient.setBalance({ address: account, value: ethDeposit }),
      mint(weth, account, wethDeposit),
    ]);

    await jobFinished({ ...request, assets: [eth, weth] });

    expect(await getWETHMarket(account)).toMatchObject({
      deposited: ethDeposit + wethDeposit,
      isCollateral: true,
    });
    await expect(
      publicClient.readContract({ address: weth, functionName: "balanceOf", args: [account], abi: erc20Abi }),
    ).resolves.toBe(0n);
  });

  it("removes weth from activity retries when eth is funded", async () => {
    const ethDeposit = parseEther("5");
    const wethDeposit = parseEther("2");
    const updateData = vi.spyOn(QueueJob.prototype, "updateData");
    await Promise.all([
      anvilClient.setBalance({ address: account, value: ethDeposit }),
      mint(weth, account, wethDeposit),
    ]);

    await jobFinished({ ...request, assets: [eth, weth], origin: "activity" });

    expect(updateData.mock.calls.filter(([data]) => (data as Poke).account === account)).toStrictEqual([
      [
        {
          ...request,
          assets: [eth, weth],
          credit: true,
          origin: "activity",
          sentryTrace: expect.any(String) as string,
        },
      ],
      [
        {
          ...request,
          assets: [],
          credit: true,
          origin: "activity",
          poked: [eth],
          sentryTrace: expect.any(String) as string,
        },
      ],
      [
        {
          ...request,
          assets: [],
          credit: undefined,
          origin: "activity",
          poked: [eth],
          sentryTrace: expect.any(String) as string,
        },
      ],
    ]);
    expect(await getWETHMarket(account)).toMatchObject({
      deposited: ethDeposit + wethDeposit,
      isCollateral: true,
    });
    await expect(
      publicClient.readContract({ address: weth, functionName: "balanceOf", args: [account], abi: erc20Abi }),
    ).resolves.toBe(0n);
    expect(captures()).toStrictEqual([]);
  });

  it("treats ignored no balance receipts as idempotent success", async () => {
    const published = await listen(account);
    const readContract = publicClient.readContract;
    vi.spyOn(publicClient, "readContract").mockImplementation((parameters) =>
      parameters.functionName === "balanceOf" && parameters.args?.includes(account)
        ? Promise.resolve(2n)
        : readContract(parameters as never),
    );

    await jobFinished({ ...request, assets: [token] });

    expect(await getWETHMarket(account)).toMatchObject({ deposited: 0n, isCollateral: false });
    expect(tracks()).toStrictEqual([
      [
        {
          event: "AccountFunded",
          userId: account,
          properties: { source: null },
        },
      ],
    ]);
    expect(pushes()).toStrictEqual([]);
    expect(captures()).toStrictEqual([]);
    await flush();
    expect(published).not.toHaveBeenCalled();
  });

  it("captures notification errors without retrying", async () => {
    const error = new Error("notification error");
    const deposit = parseEther("2");
    await mint(token, account, deposit);
    sendPushNotificationMock.mockImplementation(({ userId }) =>
      userId === account ? Promise.reject(error) : Promise.resolve({}),
    );

    await jobFinished({ ...request, assets: [token] });

    expect(await getWETHMarket(account)).toMatchObject({ deposited: deposit, isCollateral: true });
    expect(pushes()).toHaveLength(1);
    expect(captures()).toStrictEqual([[error, { level: "error" }]]);
  });

  it("queues credit after pokes", async () => {
    const deposit = parseEther("5");
    await anvilClient.setBalance({ address: account, value: deposit });
    const add = vi.spyOn(Queue.prototype, "add");
    const job = await jobFinished({ ...request, assets: [eth], origin: "activity" });

    expect(credits(add)).toStrictEqual([
      [
        "credit",
        { account, sentryBaggage: expect.any(String) as string, sentryTrace: expect.any(String) as string },
        { jobId: `poke-${job.id}-1` },
      ],
    ]);
    expect(await getWETHMarket(account)).toMatchObject({ deposited: deposit, isCollateral: true });
  });

  it("skips credit when the account already had collateral", async () => {
    await anvilClient.setBalance({ address: account, value: parseEther("5") });
    await jobFinished({ ...request, assets: [eth], origin: "activity" });
    await anvilClient.setBalance({ address: account, value: parseEther("1") });
    const add = vi.spyOn(Queue.prototype, "add");

    await jobFinished({ ...request, assets: [eth], origin: "activity" });

    expect(credits(add)).toStrictEqual([]);
    expect(await getWETHMarket(account)).toMatchObject({ deposited: parseEther("6"), isCollateral: true });
    expect(pushes()).toStrictEqual([]);
    expect(captures()).toStrictEqual([]);
  });

  it("queues credit when the account had only dust collateral", async () => {
    await anvilClient.setBalance({ address: account, value: 1_000_000_000n });
    await jobFinished({ ...request, assets: [eth], origin: "activity" });
    await anvilClient.setBalance({ address: account, value: parseEther("5") });
    const add = vi.spyOn(Queue.prototype, "add");

    const job = await jobFinished({ ...request, assets: [eth], origin: "activity" });

    expect(credits(add)).toStrictEqual([
      ["credit", expect.objectContaining({ account }), { jobId: `poke-${job.id}-1` }],
    ]);
    expect(await getWETHMarket(account)).toMatchObject({
      deposited: parseEther("5") + 1_000_000_000n,
      isCollateral: true,
    });
    expect(pushes()).toStrictEqual([]);
    expect(captures()).toStrictEqual([]);
  });

  it("queues credit when the collateral read fails", async () => {
    const error = new Error("rpc unavailable");
    const readContract = publicClient.readContract;
    vi.spyOn(publicClient, "readContract").mockImplementation((parameters) =>
      parameters.functionName === "accountLiquidity" && parameters.args?.[0] === account
        ? Promise.reject(error)
        : readContract(parameters as never),
    );
    await anvilClient.setBalance({ address: account, value: parseEther("5") });
    const add = vi.spyOn(Queue.prototype, "add");

    const job = await jobFinished({ ...request, assets: [eth], origin: "activity" });

    expect(credits(add)).toStrictEqual([
      ["credit", expect.objectContaining({ account }), { jobId: `poke-${job.id}-1` }],
    ]);
    expect(await getWETHMarket(account)).toMatchObject({ deposited: parseEther("5"), isCollateral: true });
    expect(pushes()).toStrictEqual([]);
    expect(captures()).toStrictEqual([[error, { level: "warning", tags: { queue: "poke", job: "poke" } }]]);
  });

  it("skips credit when another network fails and the rest already reach the floor", async () => {
    await anvilClient.setBalance({ address: account, value: parseEther("5") });
    await jobFinished({ ...request, assets: [eth], origin: "activity" });
    const error = new Error("rpc unavailable");
    const other = clients.get(moonbeamDev.id);
    if (!other) throw new Error("missing other client");
    const readContract = other.readContract;
    vi.spyOn(other, "readContract").mockImplementation((parameters) =>
      parameters.functionName === "accountLiquidity" && parameters.args?.[0] === account
        ? Promise.reject(error)
        : readContract(parameters as never),
    );
    await anvilClient.setBalance({ address: account, value: parseEther("1") });
    const add = vi.spyOn(Queue.prototype, "add");

    await jobFinished({ ...request, assets: [eth], origin: "activity" });

    expect(credits(add)).toStrictEqual([]);
    expect(await getWETHMarket(account)).toMatchObject({ deposited: parseEther("6"), isCollateral: true });
    expect(captures()).toStrictEqual([[error, { level: "warning", tags: { queue: "poke", job: "poke" } }]]);
  });

  it("keeps the credit mark when the attempt that deposits fails", async () => {
    const error = new Error("update failed");
    await anvilClient.setBalance({ address: account, value: parseEther("5") });
    const updateData = QueueJob.prototype.updateData; // eslint-disable-line @typescript-eslint/unbound-method
    let failed = false;
    vi.spyOn(QueueJob.prototype, "updateData").mockImplementation(function (this: QueueJob<Poke>, data) {
      if (failed || this.data.account !== account || !(data as Poke).poked) return updateData.call(this, data);
      failed = true;
      return Promise.reject(error);
    });
    const add = vi.spyOn(Queue.prototype, "add");

    await expect(
      jobFinished(
        { ...request, assets: [eth], origin: "activity" },
        { attempts: 2, backoff: { type: "fixed", delay: 1 } },
      ),
    ).rejects.toThrow("NoBalance()");

    const id = `${request.chainId}-${account}-${eth}`;
    expect(credits(add)).toStrictEqual([["credit", expect.objectContaining({ account }), { jobId: `poke-${id}-2` }]]);
    expect(await getWETHMarket(account)).toMatchObject({ deposited: parseEther("5"), isCollateral: true });
  });

  it("refreshes liquidity of a base program user without a home program user", async () => {
    const deposit = parseEther("5");
    const user = `poke-base-${account}`;
    await anvilClient.setBalance({ address: account, value: deposit });

    await jobFinished({ ...request, assets: [eth], origin: "activity", otherPandaId: user });

    const positions = deserialize<{ floatingDepositAssets: bigint; market: string }[]>(
      (await bullmq.hget(key(user), String(chain.id))) ?? "[]",
    );
    expect(
      Number(positions.find(({ market }) => market === marketWETHAddress)?.floatingDepositAssets) / 1e18,
    ).toBeCloseTo(Number(deposit) / 1e18, 9);
    await expect(bullmq.exists(key(`poke-${account}`))).resolves.toBe(0);
    expect(captures()).toStrictEqual([]);
  });

  it("refreshes liquidity after pokes", async () => {
    const deposit = parseEther("5");
    await anvilClient.setBalance({ address: account, value: deposit });

    const refreshed = finished(events, `${request.chainId}-${account}-${eth}`);
    await poke.enqueue({
      ...request,
      assets: [eth],
      origin: "activity",
      otherPandaId: `poke-base-${account}`,
      pandaId: `poke-${account}`,
    });
    await refreshed;

    for (const user of [`poke-${account}`, `poke-base-${account}`]) {
      const positions = deserialize<{ floatingDepositAssets: bigint; market: string }[]>(
        (await bullmq.hget(key(user), String(chain.id))) ?? "[]",
      );
      expect(
        Number(positions.find(({ market }) => market === marketWETHAddress)?.floatingDepositAssets) / 1e18,
      ).toBeCloseTo(Number(deposit) / 1e18, 9);
    }
    expect(captureException).not.toHaveBeenCalled();
  });

  it("refreshes liquidity when another poker deposits first", async () => {
    const pandaId = `poke-${account}`;
    await mint(token, account, parseEther("1"));
    await jobFinished({ ...request, assets: [token], pandaId });
    await bullmq.del(key(pandaId));
    await mint(token, account, parseEther("2"));
    const readContract = publicClient.readContract;
    async function live() {
      return floatingWETH(
        await readContract({ address: previewerAddress, abi: previewerAbi, functionName: "exactly", args: [account] }),
      );
    }
    let before: bigint | undefined;
    vi.spyOn(publicClient, "readContract").mockImplementation(async (parameters) => {
      const result = await readContract(parameters as never);
      if (before === undefined && parameters.functionName === "balanceOf" && parameters.args?.includes(account)) {
        await publicClient.waitForTransactionReceipt({
          hash: await walletClient.writeContract({
            address: account,
            abi: exaPluginAbi,
            functionName: "poke",
            args: [marketWETHAddress],
          }),
        });
        before = await live();
      }
      return result;
    });
    const add = vi.spyOn(Queue.prototype, "add");

    await jobFinished({ ...request, assets: [token], pandaId });

    expect(before).toBeGreaterThan(0n);
    expect(credits(add)).toStrictEqual([]);
    const stored = floatingWETH(
      deserialize<{ floatingDepositAssets: bigint; market: string }[]>(
        (await bullmq.hget(key(pandaId), String(chain.id))) ?? "[]",
      ),
    );
    expect(stored).toBeGreaterThanOrEqual(before ?? 0n);
    expect(stored).toBeLessThanOrEqual(await live());
    expect(captures()).toStrictEqual([]);
  });

  it("captures liquidity refresh failures", async () => {
    const error = new Error("redis down");
    await anvilClient.setBalance({ address: account, value: parseEther("5") });
    vi.spyOn(bullmq, "hset").mockRejectedValueOnce(error);

    await jobFinished({ ...request, assets: [eth], origin: "activity", pandaId: `poke-${account}` });

    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "warning", tags: { chainId: chain.id } });
  });

  it.each([
    { origin: "activity" as const, assets: [eth] },
    { origin: "allow" as const, assets: undefined },
  ])("queues credit again when it cannot be queued after an $origin poke", async ({ origin, assets }) => {
    const deposit = parseEther("5");
    const { add } = Queue.prototype; // eslint-disable-line @typescript-eslint/unbound-method
    let unavailable = true;
    await anvilClient.setBalance({ address: account, value: deposit });
    const spy = vi.spyOn(Queue.prototype, "add").mockImplementation(function (
      this: Queue,
      jobName: string,
      data: unknown,
      options?: JobsOptions,
    ) {
      if (unavailable && jobName === "credit" && (data as { account?: string }).account === account) {
        unavailable = false;
        return Promise.reject(new Error("credit unavailable"));
      }
      return add.call(this, jobName, data, options);
    });

    const job = await jobFinished(
      { ...request, assets, origin },
      { attempts: 2, backoff: { type: "fixed", delay: 1 } },
    );

    expect(await getWETHMarket(account)).toMatchObject({ deposited: deposit, isCollateral: true });
    expect(credits(spy)).toStrictEqual([
      ["credit", expect.objectContaining({ account }), { jobId: `poke-${job.id}-1` }],
      ["credit", expect.objectContaining({ account }), { jobId: `poke-${job.id}-2` }],
    ]);
    expect(captures()).toStrictEqual([]);
  });

  it("queues credit once when activity retries poke nothing", async () => {
    await mint(token, account, parseEther("2"));
    const add = vi.spyOn(Queue.prototype, "add");

    await expect(
      jobFinished(
        { ...request, assets: [token, token2], origin: "activity" },
        { attempts: 2, backoff: { type: "fixed", delay: 1 } },
      ),
    ).rejects.toThrow("NoBalance()");

    const id = `${request.chainId}-${account}-${token}-${token2}`;
    expect(credits(add)).toStrictEqual([["credit", expect.objectContaining({ account }), { jobId: `poke-${id}-1` }]]);
    expect(await getMarket(account, token)).toMatchObject({ isCollateral: true });
  });

  it("queues credit once after an allow poke of several assets", async () => {
    await Promise.all([
      anvilClient.setBalance({ address: account, value: parseEther("5") }),
      mint(token2, account, 2_000_000n),
    ]);
    const updateData = vi.spyOn(QueueJob.prototype, "updateData");
    const add = vi.spyOn(Queue.prototype, "add");

    const job = await jobFinished(request);

    expect(await getWETHMarket(account)).toMatchObject({ isCollateral: true });
    expect(await getMarket(account, token2)).toMatchObject({ isCollateral: true });
    expect(
      updateData.mock.calls
        .filter(([data]) => (data as Poke).account === account)
        .map(([data]) => (data as Poke).credit),
    ).toStrictEqual([true, undefined]);
    expect(credits(add)).toStrictEqual([
      ["credit", expect.objectContaining({ account }), { jobId: `poke-${job.id}-1` }],
    ]);
  });

  it("queues credit when an activity poke is not allowed after a deposit", async () => {
    await Promise.all([
      anvilClient.setBalance({ address: account, value: parseEther("5") }),
      mint(token2, account, 2_000_000n),
    ]);
    vi.mocked(wallet).mockImplementation((...parameters) => {
      const created = createWallet(...parameters);
      const { exaSend } = created;
      return Object.assign(created, {
        exaSend: (async (...send: Parameters<typeof exaSend>) => {
          if (send[1].functionName !== "poke" || send[1].address !== account) return exaSend(...send);
          const ignore = send[2]?.ignore;
          if (typeof ignore === "function") await ignore(`NotAllowed(${account})`);
          return null;
        }) as typeof exaSend,
      });
    });
    const add = vi.spyOn(Queue.prototype, "add");

    const job = await jobFinished({ ...request, origin: "activity" });

    expect(await getWETHMarket(account)).toMatchObject({ isCollateral: true });
    expect(await getMarket(account, token2)).toMatchObject({ isCollateral: false });
    expect(credits(add)).toStrictEqual([
      ["credit", expect.objectContaining({ account }), { jobId: `poke-${job.id}-1` }],
    ]);
  });

  it("queues credit after the deposits of a retry that follows a failed poke", async () => {
    await Promise.all([
      anvilClient.setBalance({ address: account, value: parseEther("5") }),
      mint(token2, account, 2_000_000n),
    ]);
    failPokes(1);
    const add = vi.spyOn(Queue.prototype, "add");
    const readContract = vi.spyOn(publicClient, "readContract");

    const job = await jobFinished(request, { attempts: 2, backoff: { type: "fixed", delay: 1 } });

    expect(
      readContract.mock.calls.filter(
        ([{ functionName, args }]) => functionName === "accountLiquidity" && args?.[0] === account,
      ),
    ).toHaveLength(1);

    expect(await getWETHMarket(account)).toMatchObject({ isCollateral: true });
    expect(await getMarket(account, token2)).toMatchObject({ isCollateral: true });
    expect(credits(add)).toStrictEqual([
      ["credit", expect.objectContaining({ account }), { jobId: `poke-${job.id}-2` }],
    ]);
  });

  it("queues credit when a job fails for good after a poke", async () => {
    await Promise.all([
      anvilClient.setBalance({ address: account, value: parseEther("5") }),
      mint(token2, account, 2_000_000n),
    ]);
    failPokes(Infinity);
    const add = vi.spyOn(Queue.prototype, "add");

    await expect(jobFinished(request)).rejects.toThrow("poke failed");

    expect(await getWETHMarket(account)).toMatchObject({ isCollateral: true });
    await vi.waitFor(() =>
      expect(credits(add)).toStrictEqual([
        ["credit", expect.objectContaining({ account }), { jobId: `poke-${request.chainId}-${account}-1` }],
      ]),
    );
  });

  it("captures a failed credit enqueue when a job fails for good after a poke", async () => {
    const error = new Error("credit unavailable");
    await Promise.all([
      anvilClient.setBalance({ address: account, value: parseEther("5") }),
      mint(token2, account, 2_000_000n),
    ]);
    failPokes(Infinity);
    const { add } = Queue.prototype; // eslint-disable-line @typescript-eslint/unbound-method
    const spy = vi.spyOn(Queue.prototype, "add").mockImplementation(function (
      this: Queue,
      jobName: string,
      data: unknown,
      options?: JobsOptions,
    ) {
      if (jobName === "credit" && (data as { account?: string }).account === account) return Promise.reject(error);
      return add.call(this, jobName, data, options);
    });

    await expect(jobFinished(request)).rejects.toThrow("poke failed");

    expect(await getWETHMarket(account)).toMatchObject({ isCollateral: true });
    await vi.waitFor(() => expect(captures()).toHaveLength(2));
    expect(captures()).toStrictEqual([
      [
        new Error("poke failed"),
        {
          extra: { account, attempts: 1, id: `${request.chainId}-${account}` },
          fingerprint: ["{{ default }}", "unknown"],
          level: "error",
          tags: { queue: "poke", job: "poke" },
        },
      ],
      [error, { level: "error", tags: { queue: "poke" } }],
    ]);
    expect(credits(spy)).toStrictEqual([
      ["credit", expect.objectContaining({ account }), { jobId: `poke-${request.chainId}-${account}-1` }],
    ]);
  });

  it("skips the deploy of allowed accounts without balance", async () => {
    const published = await listen(account);

    await jobFinished({ ...request, assets: [token] });

    expect(await publicClient.getCode({ address: account })).toBeUndefined();
    expect(tracks()).toStrictEqual([]);
    expect(pushes()).toStrictEqual([]);
    await flush();
    expect(published).not.toHaveBeenCalled();
  });

  it("retries activity until its balance is visible", async () => {
    const deposit = parseEther("5");
    const getBalance = publicClient.getBalance;
    let hidden = true;
    vi.spyOn(publicClient, "getBalance").mockImplementation(async (parameters) => {
      if (!hidden || parameters.address !== account) return getBalance(parameters);
      hidden = false;
      await anvilClient.setBalance({ address: account, value: deposit });
      return 0n;
    });

    await jobFinished(
      { ...request, assets: [eth], origin: "activity" },
      { attempts: 2, backoff: { type: "fixed", delay: 1 } },
    );

    expect(await getWETHMarket(account)).toMatchObject({ deposited: deposit, isCollateral: true });
    expect(captures()).toStrictEqual([]);
  });

  it("retries only activity assets that remain pending", async () => {
    const wethDeposit = parseEther("2");
    const usdcDeposit = 2_000_000n;
    const readContract = publicClient.readContract;
    let hidden = true;
    await mint(token, account, wethDeposit);
    vi.spyOn(publicClient, "readContract").mockImplementation(async (parameters) => {
      if (
        hidden &&
        parameters.functionName === "balanceOf" &&
        parameters.address === token2 &&
        parameters.args?.includes(account)
      ) {
        hidden = false;
        await mint(token2, account, usdcDeposit);
        return 0n as never;
      }
      return readContract(parameters as never);
    });

    await jobFinished(
      { ...request, assets: [token, token2], origin: "activity" },
      { attempts: 2, backoff: { type: "fixed", delay: 1 } },
    );

    expect(hidden).toBe(false);
    expect(await getMarket(account, token)).toMatchObject({ deposited: wethDeposit, isCollateral: true });
    expect(await getMarket(account, token2)).toMatchObject({ deposited: usdcDeposit, isCollateral: true });
  });

  it("publishes activity for a poke when the job fails after it", async () => {
    const published = await listen(account);
    const error = new Error("update failed");
    await mint(token, account, parseEther("2"));
    const updateData = QueueJob.prototype.updateData; // eslint-disable-line @typescript-eslint/unbound-method
    let failed = false;
    vi.spyOn(QueueJob.prototype, "updateData").mockImplementation(function (this: QueueJob<Poke>, data) {
      if (failed || this.data.account !== account || !(data as Poke).poked) return updateData.call(this, data);
      failed = true;
      return Promise.reject(error);
    });

    await expect(jobFinished({ ...request, assets: [token], origin: "activity" })).rejects.toThrow("update failed");

    expect(await getMarket(account, token)).toMatchObject({ isCollateral: true });
    await vi.waitFor(() => expect(published).toHaveBeenCalledExactlyOnceWith("activity"));
  });

  it("queues credit only after the partial activity poke that adds collateral", async () => {
    const readContract = publicClient.readContract;
    let hidden = true;
    await mint(token, account, parseEther("2"));
    vi.spyOn(publicClient, "readContract").mockImplementation(async (parameters) => {
      if (
        hidden &&
        parameters.functionName === "balanceOf" &&
        parameters.address === token2 &&
        parameters.args?.includes(account)
      ) {
        hidden = false;
        await mint(token2, account, 2_000_000n);
        return 0n as never;
      }
      return readContract(parameters as never);
    });
    const add = vi.spyOn(Queue.prototype, "add");

    const job = await jobFinished(
      { ...request, assets: [token, token2], origin: "activity" },
      { attempts: 2, backoff: { type: "fixed", delay: 1 } },
    );

    expect(credits(add)).toStrictEqual([
      ["credit", expect.objectContaining({ account }), { jobId: `poke-${job.id}-1` }],
    ]);
    expect(await getMarket(account, token)).toMatchObject({ isCollateral: true });
    expect(await getMarket(account, token2)).toMatchObject({ isCollateral: true });
  });

  it("captures exhausted activity as a no balance warning", async () => {
    const setUser = await spyScopeSetUser();
    const id = `${request.chainId}-${account}-${token}`;

    await expect(
      jobFinished({ ...request, assets: [token], origin: "activity" }, { removeOnFail: false }),
    ).rejects.toThrow("NoBalance()");

    await expect(queue.getJobState(id)).resolves.toBe("failed");
    const job = await queue.getJob(id);
    if (!job) throw new Error("job not found");
    expect(job.id).toBe(id);
    expect(job.failedReason).toBe("NoBalance()");
    expect(job.attemptsMade).toBe(1);
    expect(job.stacktrace).toHaveLength(1);
    expect(users(setUser)).toStrictEqual([[{ id: account }]]);
    expect(captures()).toStrictEqual([
      [
        expect.objectContaining({ message: "NoBalance()" }),
        {
          extra: { account, attempts: 1, id },
          fingerprint: ["{{ default }}", "NoBalance"],
          level: "warning",
          tags: { queue: "poke", job: "poke" },
        },
      ],
    ]);
    await job.remove();
  });

  it("pokes a retrying activity as soon as new funds arrive", async () => {
    const deposit = parseEther("2");
    const current = { ...request, assets: [token], origin: "activity" as const };
    const id = `${current.chainId}-${account}-${token}`;
    const emitter: EventEmitter = events;
    const retrying = new Promise<void>((resolve) => {
      emitter.on("delayed", function listener({ jobId, delay }: { delay: number | string; jobId: string }) {
        if (jobId !== id || Number(delay) - Date.now() < 3000) return;
        emitter.off("delayed", listener);
        resolve();
      });
    });
    const poked = finished(events, id);
    await poke.enqueue(current);
    await traceJobs([id]);
    await retrying;
    await mint(token, account, deposit);
    const promote = vi.spyOn(QueueJob.prototype, "promote");

    await poke.enqueue(current);

    await expect(queue.getJobState(id)).resolves.not.toBe("delayed");
    expect((promote.mock.contexts as QueueJob[]).map(({ id: jobId }) => jobId)).toStrictEqual([id]);
    await poked;
    expect(await getWETHMarket(account)).toMatchObject({ deposited: deposit, isCollateral: true });
    expect(tracks()).toStrictEqual([[{ event: "AccountFunded", userId: account, properties: { source: null } }]]);
    expect(pushes()).toStrictEqual([]);
    expect(captures()).toStrictEqual([]);
  });

  it("pokes funds that land while a poke completes", async () => {
    const deposit = parseEther("2");
    const usdcDeposit = 2_000_000n;
    const holders = [`poke-${account}`, `poke-base-${account}`];
    const current = {
      ...request,
      assets: [token, token2],
      origin: "activity" as const,
      otherPandaId: `poke-base-${account}`,
      pandaId: `poke-${account}`,
    };
    const id = `${current.chainId}-${account}-${token}-${token2}`;
    const followUp = `${current.chainId}-${account}-${token}`;
    const { updateData } = QueueJob.prototype; // eslint-disable-line @typescript-eslint/unbound-method
    let landed = false;
    vi.spyOn(QueueJob.prototype, "updateData").mockImplementation(async function (this: QueueJob, data) {
      const { account: address, sentryTrace } = data as Poke;
      if (address === account) {
        traces.add(sentryTrace?.split("-")[0] ?? "");
        if (!landed && (data as Poke).poked) {
          landed = true;
          await mint(token, account, deposit);
          await poke.enqueue(current);
        }
      }
      return updateData.call(this, data);
    });
    const rechecks = await spyRechecks();
    const poked = new Promise<void>((resolve, reject) => {
      function completed({ id: jobId }: QueueJob<Poke>) {
        if (jobId === id) bullmq.del(holders.map((user) => key(user))).catch(reject);
        if (jobId !== followUp) return;
        worker.queue.off("completed", completed).off("failed", failed);
        resolve();
      }
      function failed(job: QueueJob<Poke> | undefined, error: Error) {
        if (job?.id !== id && job?.id !== followUp) return;
        worker.queue.off("completed", completed).off("failed", failed);
        reject(error);
      }
      worker.queue.on("completed", completed).on("failed", failed);
    });
    await Promise.all([mint(token, account, deposit), mint(token2, account, usdcDeposit)]);

    await poke.enqueue(current);

    await poked;
    await Promise.all(rechecks);
    expect(rechecks).toHaveLength(2);
    expect(startSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "poke recheck",
        op: "exa.recheck",
        attributes: { account },
        forceTransaction: true,
      }),
      expect.any(Function),
    );
    await expect(Promise.all([queue.getJob(id), queue.getJob(followUp)])).resolves.toStrictEqual([
      undefined,
      undefined,
    ]);
    expect(await getWETHMarket(account)).toMatchObject({ deposited: 2n * deposit, isCollateral: true });
    expect(await getMarket(account, token2)).toMatchObject({ deposited: usdcDeposit, isCollateral: true });
    for (const user of holders) {
      const positions = deserialize<{ floatingDepositAssets: bigint; market: string }[]>(
        (await bullmq.hget(key(user), String(chain.id))) ?? "[]",
      );
      expect(
        Number(positions.find(({ market }) => market === marketWETHAddress)?.floatingDepositAssets) / 1e18,
      ).toBeCloseTo((2 * Number(deposit)) / 1e18, 9);
    }
    expect(tracks()).toStrictEqual([[{ event: "AccountFunded", userId: account, properties: { source: null } }]]);
    expect(pushes()).toStrictEqual([]);
    expect(captures()).toStrictEqual([]);
  });

  it("pokes funds that land while a poke fails for good", async () => {
    const deposit = parseEther("2");
    const id = `${request.chainId}-${account}-${token}-${token2}`;
    const { updateData } = QueueJob.prototype; // eslint-disable-line @typescript-eslint/unbound-method
    let landed = false;
    vi.spyOn(QueueJob.prototype, "updateData").mockImplementation(async function (this: QueueJob, data) {
      const { account: address, sentryTrace } = data as Poke;
      if (address === account) {
        traces.add(sentryTrace?.split("-")[0] ?? "");
        if (!landed && (data as Poke).poked) {
          landed = true;
          await mint(token, account, deposit);
        }
      }
      return updateData.call(this, data);
    });
    const poked = finished(events, `${request.chainId}-${account}-${token}`);
    await mint(token, account, deposit);

    await expect(jobFinished({ ...request, assets: [token, token2], origin: "activity" })).rejects.toThrow(
      "NoBalance()",
    );

    await poked;
    expect(await getWETHMarket(account)).toMatchObject({ deposited: 2n * deposit, isCollateral: true });
    expect(tracks()).toStrictEqual([[{ event: "AccountFunded", userId: account, properties: { source: null } }]]);
    expect(pushes()).toStrictEqual([]);
    expect(captures()).toStrictEqual([
      [
        expect.objectContaining({ message: "NoBalance()" }),
        {
          extra: { account, attempts: 1, id },
          fingerprint: ["{{ default }}", "NoBalance"],
          level: "warning",
          tags: { queue: "poke", job: "poke" },
        },
      ],
    ]);
  });

  it("pokes funds that land during the last attempt of a poke", async () => {
    const deposit = parseEther("2");
    const id = `${request.chainId}-${account}-${token}`;
    const readContract = publicClient.readContract;
    let hidden = true;
    vi.spyOn(publicClient, "readContract").mockImplementation(async (parameters) => {
      if (
        hidden &&
        parameters.functionName === "balanceOf" &&
        parameters.address === token &&
        parameters.args?.includes(account)
      ) {
        hidden = false;
        const balance = await readContract(parameters as never);
        await mint(token, account, deposit);
        return balance;
      }
      return readContract(parameters as never);
    });
    const { updateData } = QueueJob.prototype; // eslint-disable-line @typescript-eslint/unbound-method
    vi.spyOn(QueueJob.prototype, "updateData").mockImplementation(function (this: QueueJob, data) {
      const { account: address, sentryTrace } = data as Poke;
      if (address === account) traces.add(sentryTrace?.split("-")[0] ?? "");
      return updateData.call(this, data);
    });
    const poked = new Promise<void>((resolve, reject) => {
      const emitter: EventEmitter = events;
      function failed() {
        emitter.off(`failed:${id}`, failed);
        emitter
          .once(`completed:${id}`, () => {
            emitter.off(`failed:${id}`, rejected);
            resolve();
          })
          .once(`failed:${id}`, rejected);
      }
      function rejected({ failedReason }: { failedReason: string }) {
        reject(new Error(failedReason));
      }
      emitter.on(`failed:${id}`, failed);
    });

    await expect(jobFinished({ ...request, assets: [token], origin: "activity" })).rejects.toThrow("NoBalance()");

    await poked;
    expect(hidden).toBe(false);
    expect(await getWETHMarket(account)).toMatchObject({ deposited: deposit, isCollateral: true });
    expect(tracks()).toStrictEqual([[{ event: "AccountFunded", userId: account, properties: { source: null } }]]);
    expect(pushes()).toStrictEqual([]);
    expect(captures()).toStrictEqual([
      [
        expect.objectContaining({ message: "NoBalance()" }),
        {
          extra: { account, attempts: 1, id },
          fingerprint: ["{{ default }}", "NoBalance"],
          level: "warning",
          tags: { queue: "poke", job: "poke" },
        },
      ],
    ]);
  });

  it("captures recheck failures", async () => {
    const error = new Error("recheck error");
    const deposit = parseEther("2");
    await mint(token, account, deposit);
    const { updateData } = QueueJob.prototype; // eslint-disable-line @typescript-eslint/unbound-method
    let poked = false;
    vi.spyOn(QueueJob.prototype, "updateData").mockImplementation(function (this: QueueJob, data) {
      if ((data as Poke).account === account) poked = true;
      return updateData.call(this, data);
    });
    const readContract = publicClient.readContract;
    vi.spyOn(publicClient, "readContract").mockImplementation((parameters) =>
      poked && parameters.functionName === "balanceOf" && parameters.args?.includes(account)
        ? Promise.reject(error)
        : readContract(parameters as never),
    );
    const capture = vi.mocked(captureException).getMockImplementation();
    const failure = new Promise<Parameters<typeof captureException>>((resolve) => {
      vi.mocked(captureException).mockImplementation((...parameters) => {
        if (parameters[0] === error) resolve(parameters);
        return capture?.(...parameters) ?? "";
      });
    });

    const job = await jobFinished({ ...request, assets: [token], origin: "activity" });

    await expect(failure).resolves.toStrictEqual([
      error,
      { extra: { account }, level: "error", tags: { queue: "poke" }, user: { id: account } },
    ]);
    expect(
      recorded.filter(({ parameters: [exception] }) => exception === error).map(({ trace }) => trace),
    ).toStrictEqual([job.data.sentryTrace?.split("-")[0]]);
    expect(await getWETHMarket(account)).toMatchObject({ deposited: deposit, isCollateral: true });
    expect(tracks()).toStrictEqual([[{ event: "AccountFunded", userId: account, properties: { source: null } }]]);
    expect(pushes()).toStrictEqual([]);
  });

  it.each([false, true])("deploys and pokes the other network and queues credit when base is %s", async (isBase) => {
    mocks.isBase.mockReturnValue(isBase);
    const deposit = parseEther("5");
    await anvil2Client.setBalance({ address: account, value: deposit });
    await allow(account);
    const readContract = vi.spyOn(publicClient, "readContract");
    const add = vi.spyOn(Queue.prototype, "add");

    const job = await jobFinished({ ...request, chainId: moonbeamDev.id });

    expect(reads(readContract).map(([{ functionName }]) => functionName)).toStrictEqual(["accountLiquidity"]);
    await expect(getAnvil2Market(account, marketWETHAddress)).resolves.toStrictEqual({
      floatingDepositAssets: deposit,
      isCollateral: true,
    });
    expect(walletCalls()).toStrictEqual([[poker, anvil2]]);
    expect(credits(add)).toStrictEqual([
      [
        "credit",
        { account, sentryBaggage: expect.any(String) as string, sentryTrace: expect.any(String) as string },
        { jobId: `poke-${job.id}-1` },
      ],
    ]);
    expect(pushes()).toHaveLength(1);
    expect(captures()).toStrictEqual([]);
  });

  it("deploys without poking on networks without the protocol", async () => {
    await anvilClient.setBalance({ address: account, value: parseEther("5") });
    vi.spyOn(chains, "get").mockReturnValue(undefined); // eslint-disable-line unicorn/no-useless-undefined -- no previewer
    const readContract = vi.spyOn(publicClient, "readContract");
    const add = vi.spyOn(Queue.prototype, "add");

    await jobFinished({ ...request, origin: "activity" });

    expect(await publicClient.getCode({ address: account })).toBeDefined();
    expect(reads(readContract)).toStrictEqual([]);
    expect(await getWETHMarket(account)).toMatchObject({ floatingDepositAssets: 0n });
    expect(credits(add)).toStrictEqual([]);
    expect(pushes()).toStrictEqual([]);
    expect(captures()).toStrictEqual([]);
  });

  it("skips accounts the firewall has not allowed", async () => {
    const published = await listen(account);
    await anvil2Client.setBalance({ address: account, value: parseEther("5") });
    const add = vi.spyOn(Queue.prototype, "add");

    const job = await jobFinished({ ...request, chainId: moonbeamDev.id, origin: "activity" });

    expect(await anvil2Client.getCode({ address: account })).toBeDefined();
    await expect(getAnvil2Market(account, marketWETHAddress)).resolves.toStrictEqual({
      floatingDepositAssets: 0n,
      isCollateral: false,
    });
    expect(credits(add)).toStrictEqual([
      [
        "credit",
        { account, sentryBaggage: expect.any(String) as string, sentryTrace: expect.any(String) as string },
        { jobId: `poke-${job.id}-1` },
      ],
    ]);
    expect(pushes()).toStrictEqual([]);
    expect(captures()).toStrictEqual([]);
    await flush();
    expect(published).not.toHaveBeenCalled();
  });

  it("retries allow pokes the firewall has not allowed", async () => {
    await anvil2Client.setBalance({ address: account, value: parseEther("5") });
    const notAllowed = `NotAllowed(${account})`;

    await expect(
      jobFinished({ ...request, chainId: moonbeamDev.id }, { attempts: 2, backoff: { type: "fixed", delay: 1 } }),
    ).rejects.toThrow(notAllowed);

    await expect(getAnvil2Market(account, marketWETHAddress)).resolves.toStrictEqual({
      floatingDepositAssets: 0n,
      isCollateral: false,
    });
    expect(pushes()).toStrictEqual([]);
    expect(captures()).toStrictEqual([
      [
        new Error(notAllowed),
        {
          extra: { account, attempts: 2, id: `${moonbeamDev.id}-${account}` },
          fingerprint: ["{{ default }}", "unknown"],
          level: "error",
          tags: { queue: "poke", job: "poke" },
        },
      ],
    ]);
  });

  it("pokes the remaining assets when a market is frozen", async () => {
    const deposit = parseEther("2");
    const frozen = await anvil2Client
      .readContract({ address: anvil2Auditor, functionName: "allMarkets", abi: auditorAbi })
      .then(async (markets) => {
        for (const market of markets) {
          if (await anvil2Client.readContract({ address: market, functionName: "isFrozen", abi: marketAbi })) {
            return market;
          }
        }
        throw new Error("missing frozen market");
      });
    const asset = parse(
      Address,
      await anvil2Client.readContract({ address: frozen, functionName: "asset", abi: marketAbi }),
    );
    await allow(account);
    await mint(asset, account, 2_000_000n, anvil2Client);
    await mint(token, account, deposit, anvil2Client);
    const add = vi.spyOn(Queue.prototype, "add");

    const job = await jobFinished({ ...request, assets: [asset, token], chainId: moonbeamDev.id, origin: "activity" });

    await expect(getAnvil2Market(account, frozen)).resolves.toStrictEqual({
      floatingDepositAssets: 0n,
      isCollateral: false,
    });
    await expect(getAnvil2Market(account, marketWETHAddress)).resolves.toStrictEqual({
      floatingDepositAssets: deposit,
      isCollateral: true,
    });
    expect(credits(add)).toStrictEqual([
      [
        "credit",
        { account, sentryBaggage: expect.any(String) as string, sentryTrace: expect.any(String) as string },
        { jobId: `poke-${job.id}-1` },
      ],
    ]);
    expect(captures()).toStrictEqual([]);
  });

  it("delays deploys on other chains until gas is affordable", async () => {
    const network = activityChains.get(chain.id);
    if (!network) throw new Error("missing anvil");
    vi.spyOn(chains, "get").mockReturnValue(undefined); // eslint-disable-line unicorn/no-useless-undefined -- no previewer
    const id = `${network.id}-${account}`;
    const keeper = walletClient.account.address;
    const funds = await publicClient.getBalance({ address: keeper });
    const chainId = chain.id;
    const { startSpan: realStartSpan } = await vi.importActual<typeof sentry>("@sentry/node");
    const spans: { attributes: Record<string, unknown>; name: string; op?: string; status: unknown[] }[] = [];
    let parent: (typeof spans)[number] | undefined;
    vi.mocked(startSpan).mockImplementation(((options, callback) =>
      realStartSpan(options, (span) => {
        const record = {
          attributes: {} as Record<string, unknown>,
          name: options.name,
          op: options.op,
          status: [] as unknown[],
        };
        if (options.name === "poke worker") parent = record;
        if (parent && options.attributes?.["messaging.message.id"] === id) spans.push(parent, record);
        const setAttribute = span.setAttribute.bind(span);
        span.setAttribute = (attribute, value) => {
          record.attributes[attribute] = value;
          return setAttribute(attribute, value);
        };
        const setStatus = span.setStatus.bind(span);
        span.setStatus = (status) => {
          record.status.push(status);
          return setStatus(status);
        };
        return callback(span);
      })) as typeof startSpan);
    Object.assign(chain, { id: 1 });

    function delayed() {
      return new Promise<void>((resolve) => {
        const emitter: EventEmitter = events;
        emitter.on("delayed", function listener({ jobId }: { jobId: string }) {
          if (jobId !== id) return;
          emitter.off("delayed", listener);
          resolve();
        });
      });
    }

    let delayedAt: number | undefined;
    try {
      await anvilClient.setBalance({ address: keeper, value: 1n });
      const first = delayed();
      await poke.enqueue({ ...request, chainId: network.id, origin: "activity" });
      const job = await queue.getJob(id);
      if (!job) throw new Error("job not found");
      traces.add(job.data.sentryTrace?.split("-")[0] ?? "");
      await first;

      await expect(queue.getJobState(id)).resolves.toBe("delayed");
      expect(await publicClient.getCode({ address: account })).toBeUndefined();
      const pending = await queue.getJob(id);
      delayedAt = pending?.data.delayedAt;
      expect(delayedAt).toBeTypeOf("number");
      expect(pending?.data.unaffordable).toBe(true);

      const second = delayed();
      await job.promote();
      await second;

      await expect(queue.getJobState(id)).resolves.toBe("delayed");
      const current = await queue.getJob(id);
      expect(current?.data.delayedAt).toBe(delayedAt);
      expect(current?.attemptsMade).toBe(0);
      expect(tracks()).toStrictEqual([]);

      await anvilClient.setBalance({ address: keeper, value: funds });
      const result = finished(events, id);
      await job.promote();
      await result;
      expect(captured(job)).toStrictEqual([
        [
          new Error("unaffordable deploy"),
          {
            extra: { account, balance: "1", cost: expect.stringMatching(/^\d+$/), id }, // eslint-disable-line @typescript-eslint/no-unsafe-assignment
            fingerprint: ["{{ default }}", String(network.id)],
            level: "warning",
            tags: { queue: "poke", job: "poke" },
          },
        ],
      ]);
    } finally {
      vi.mocked(startSpan).mockRestore();
      Object.assign(chain, { id: chainId });
      await anvilClient.setBalance({ address: keeper, value: funds });
    }

    expect(await publicClient.getCode({ address: account })).toBeDefined();
    const delayedSpans = [
      { attributes: {}, name: "poke worker", op: undefined, status: [{ code: SPAN_STATUS_OK }] },
      {
        attributes: { "exa.delayed": true, "exa.new": true },
        name: "poke",
        op: "queue.process",
        status: [{ code: SPAN_STATUS_OK }],
      },
    ];
    expect(spans).toStrictEqual([
      ...delayedSpans,
      ...delayedSpans,
      { attributes: {}, name: "poke worker", op: undefined, status: [{ code: SPAN_STATUS_OK }] },
      { attributes: { "exa.new": true }, name: "poke", op: "queue.process", status: [{ code: SPAN_STATUS_OK }] },
    ]);
    expect(tracks()).toStrictEqual([[{ event: "AccountFunded", userId: account, properties: { source: null } }]]);
  });

  it("delays deploys the keeper cannot cover with gas headroom", async () => {
    const network = activityChains.get(chain.id);
    if (!network?.smartAccount) throw new Error("missing anvil");
    vi.spyOn(chains, "get").mockReturnValue(undefined); // eslint-disable-line unicorn/no-useless-undefined -- no previewer
    const id = `${network.id}-${account}`;
    const chainId = chain.id;
    const keeper = walletClient.account.address;
    const { fees } = network;
    const gas = await wallet(poker, network).estimateContractGas({
      account: poker.address,
      address: request.factory,
      abi: exaAccountFactoryAbi,
      functionName: "createAccount",
      args: [BigInt(request.salt), [decodePublicKey(new Uint8Array(hexToBytes(request.publicKey)), bytesToBigInt)]],
      dataSuffix,
    });
    Object.assign(chain, { id: 1 });
    let active: string | undefined;
    let quote: undefined | { balance: bigint; maxFeePerGas: bigint };
    function activate({ id: current }: { id?: string }) {
      active = current;
    }
    async function estimateFeesPerGas() {
      if (active !== id) return null;
      const balance = await publicClient.getBalance({ address: keeper });
      const maxFeePerGas = balance / gas;
      quote = { balance, maxFeePerGas };
      return { maxFeePerGas, maxPriorityFeePerGas: maxFeePerGas };
    }
    worker.queue.on("active", activate);

    try {
      Object.assign(network, { fees: { estimateFeesPerGas } });
      const delayed = new Promise<void>((resolve) => {
        const emitter: EventEmitter = events;
        emitter.on("delayed", function listener({ jobId }: { jobId: string }) {
          if (jobId !== id) return;
          emitter.off("delayed", listener);
          resolve();
        });
      });
      await poke.enqueue({ ...request, chainId: network.id, origin: "activity" });
      const job = await queue.getJob(id);
      if (!job) throw new Error("job not found");
      traces.add(job.data.sentryTrace?.split("-")[0] ?? "");
      await delayed;

      await expect(queue.getJobState(id)).resolves.toBe("delayed");
      expect(await publicClient.getCode({ address: account })).toBeUndefined();
      const pending = await queue.getJob(id);
      expect(pending?.data.unaffordable).toBe(true);
      if (!quote) throw new Error("missing fee quote");
      const warning = [
        [
          new Error("unaffordable deploy"),
          {
            extra: {
              account,
              balance: String(quote.balance),
              cost: String(((gas * 6n) / 5n) * quote.maxFeePerGas),
              id,
            },
            fingerprint: ["{{ default }}", String(network.id)],
            level: "warning",
            tags: { queue: "poke", job: "poke" },
          },
        ],
      ];
      expect(captured(job)).toStrictEqual(warning);

      Object.assign(network, { fees });
      const result = finished(events, id);
      await job.promote();
      await result;
      expect(captured(job)).toStrictEqual(warning);
    } finally {
      worker.queue.off("active", activate);
      Object.assign(network, { fees });
      Object.assign(chain, { id: chainId });
    }

    expect(await publicClient.getCode({ address: account })).toBeDefined();
  });

  it("delays deploys on other chains while gas costs more than the ceiling", async () => {
    const network = activityChains.get(chain.id);
    if (!network) throw new Error("missing anvil");
    vi.spyOn(chains, "get").mockReturnValue(undefined); // eslint-disable-line unicorn/no-useless-undefined -- no previewer
    const id = `${network.id}-${account}`;
    const chainId = chain.id;
    const setAttribute = await spySpanSetAttribute(id);
    const fetch = mockLifi(Response.json({ priceUSD: "1000000" }));
    Object.assign(chain, { testnet: false });
    Object.assign(chain, { id: 1 });

    try {
      const delayed = new Promise<void>((resolve) => {
        const emitter: EventEmitter = events;
        emitter.on("delayed", function listener({ jobId }: { jobId: string }) {
          if (jobId !== id) return;
          emitter.off("delayed", listener);
          resolve();
        });
      });
      await poke.enqueue({ ...request, chainId: network.id, origin: "activity" });
      const job = await queue.getJob(id);
      if (!job) throw new Error("job not found");
      traces.add(job.data.sentryTrace?.split("-")[0] ?? "");
      await delayed;

      await expect(queue.getJobState(id)).resolves.toBe("delayed");
      expect(await publicClient.getCode({ address: account })).toBeUndefined();
      expect(fetch).toHaveBeenCalledWith(
        `http://localhost:3000/hooks/mockfi/v1/token?chain=${network.id}&token=${zeroAddress}`,
        expect.objectContaining({ signal: expect.any(AbortSignal) }), // eslint-disable-line @typescript-eslint/no-unsafe-assignment
      );
      expect(setAttribute).toHaveBeenCalledWith("exa.delayed", true);
      const pending = await queue.getJob(id);
      expect(pending?.data.delayedAt).toBeTypeOf("number");
      expect(pending?.data.unaffordable).toBeUndefined();
      expect(pending?.data.stuck).toBeUndefined();
      expect(captures()).toStrictEqual([]);
      expect(tracks()).toStrictEqual([]);

      mockLifi();
      const result = finished(events, id);
      await job.promote();
      await result;
    } finally {
      Object.assign(chain, { testnet: true });
      Object.assign(chain, { id: chainId });
    }

    expect(await publicClient.getCode({ address: account })).toBeDefined();
    expect(captures()).toStrictEqual([]);
  });

  it("deploys on testnet stacks without pricing", async () => {
    const network = activityChains.get(chain.id);
    if (!network) throw new Error("missing anvil");
    vi.spyOn(chains, "get").mockReturnValue(undefined); // eslint-disable-line unicorn/no-useless-undefined -- no previewer
    const chainId = chain.id;
    const fetch = mockLifi(new Response(null, { status: 500 }));
    Object.assign(chain, { id: 1 });

    try {
      await jobFinished({ ...request, chainId: network.id, origin: "activity" });
    } finally {
      Object.assign(chain, { id: chainId });
    }

    expect(await publicClient.getCode({ address: account })).toBeDefined();
    expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining("/v1/token"), expect.anything());
    expect(captures()).toStrictEqual([]);
  });

  it("deploys on other chains when no native price is known", async () => {
    const network = activityChains.get(chain.id);
    if (!network) throw new Error("missing anvil");
    vi.spyOn(chains, "get").mockReturnValue(undefined); // eslint-disable-line unicorn/no-useless-undefined -- no previewer
    const id = `${network.id}-${account}`;
    const chainId = chain.id;
    const keeper = walletClient.account.address;
    const funds = await publicClient.getBalance({ address: keeper });
    await worker.close();
    worker = pokeWorker({ bullmq, onesignal, poker, segment });
    await worker.ready;
    mockLifi(new Response(null, { status: 400 }));
    Object.assign(chain, { testnet: false });
    Object.assign(chain, { id: 1 });

    function delayed() {
      return new Promise<void>((resolve) => {
        const emitter: EventEmitter = events;
        emitter.on("delayed", function listener({ jobId }: { jobId: string }) {
          if (jobId !== id) return;
          emitter.off("delayed", listener);
          resolve();
        });
      });
    }

    const delayedAt = Date.now() - 12 * 60 * 60_000;
    try {
      await anvilClient.setBalance({ address: keeper, value: 1n });
      const first = delayed();
      await poke.enqueue({ ...request, chainId: network.id, origin: "activity" });
      const job = await queue.getJob(id);
      if (!job) throw new Error("job not found");
      traces.add(job.data.sentryTrace?.split("-")[0] ?? "");
      await first;
      await expect(jobFinished({ ...createRequest().request, chainId: 0 })).rejects.toThrow("unsupported chain 0");

      const pending = await queue.getJob(id);
      if (!pending) throw new Error("job not found");
      await pending.updateData({ ...pending.data, delayedAt });
      const second = delayed();
      await job.promote();
      await second;

      await anvilClient.setBalance({ address: keeper, value: funds });
      const result = finished(events, id);
      await job.promote();
      await result;
      const lifi = [new Error("lifi token 400"), { level: "error", tags: { queue: "poke", job: "poke" } }];
      expect(captured(job)).toStrictEqual([
        lifi,
        [
          new Error("unaffordable deploy"),
          {
            extra: { account, balance: "1", cost: expect.stringMatching(/^\d+$/), id }, // eslint-disable-line @typescript-eslint/no-unsafe-assignment
            fingerprint: ["{{ default }}", String(network.id)],
            level: "warning",
            tags: { queue: "poke", job: "poke" },
          },
        ],
        lifi,
        [
          new Error("stuck deploy"),
          {
            extra: { account, delayedAt, gasPrice: expect.stringMatching(/^\d+$/), id, price: undefined }, // eslint-disable-line @typescript-eslint/no-unsafe-assignment
            fingerprint: ["{{ default }}", String(network.id)],
            level: "warning",
            tags: { queue: "poke", job: "poke" },
          },
        ],
        lifi,
      ]);
    } finally {
      Object.assign(chain, { testnet: true });
      Object.assign(chain, { id: chainId });
      await anvilClient.setBalance({ address: keeper, value: funds });
    }

    expect(await publicClient.getCode({ address: account })).toBeDefined();
  });

  it("deploys on other chains with the last native price while li.fi fails", async () => {
    const network = activityChains.get(chain.id);
    if (!network) throw new Error("missing anvil");
    vi.spyOn(chains, "get").mockReturnValue(undefined); // eslint-disable-line unicorn/no-useless-undefined -- no previewer
    const chainId = chain.id;
    const next = createRequest();
    Object.assign(chain, { testnet: false });
    Object.assign(chain, { id: 1 });

    try {
      const job = await jobFinished({ ...request, chainId: network.id, origin: "activity" }, undefined, headers());
      mockLifi(new Response(null, { status: 500 }));
      expect(
        captured(
          job,
          await jobFinished({ ...next.request, chainId: network.id, origin: "activity" }, undefined, headers()),
        ),
      ).toStrictEqual([[new Error("lifi token 500"), { level: "error", tags: { queue: "poke", job: "poke" } }]]);
    } finally {
      Object.assign(chain, { testnet: true });
      Object.assign(chain, { id: chainId });
    }

    expect(await publicClient.getCode({ address: account })).toBeDefined();
    expect(await publicClient.getCode({ address: next.account })).toBeDefined();
  });

  it("warns once when deploys stay delayed for twelve hours", async () => {
    const network = activityChains.get(chain.id);
    if (!network) throw new Error("missing anvil");
    vi.spyOn(chains, "get").mockReturnValue(undefined); // eslint-disable-line unicorn/no-useless-undefined -- no previewer
    const id = `${network.id}-${account}`;
    const chainId = chain.id;
    mockLifi(Response.json({ priceUSD: "1000000" }));
    Object.assign(chain, { testnet: false });
    Object.assign(chain, { id: 1 });

    function delayed() {
      return new Promise<void>((resolve) => {
        const emitter: EventEmitter = events;
        emitter.on("delayed", function listener({ jobId }: { jobId: string }) {
          if (jobId !== id) return;
          emitter.off("delayed", listener);
          resolve();
        });
      });
    }

    const delayedAt = Date.now() - 12 * 60 * 60_000;
    try {
      const first = delayed();
      await poke.enqueue({ ...request, chainId: network.id, origin: "activity" });
      const job = await queue.getJob(id);
      if (!job) throw new Error("job not found");
      traces.add(job.data.sentryTrace?.split("-")[0] ?? "");
      await first;
      expect(captures()).toStrictEqual([]);

      const pending = await queue.getJob(id);
      if (!pending) throw new Error("job not found");
      await pending.updateData({ ...pending.data, delayedAt });
      const second = delayed();
      await job.promote();
      await second;

      const stuck = await queue.getJob(id);
      expect(stuck?.data).toMatchObject({ delayedAt, stuck: true });
      expect(captures()).toStrictEqual([
        [
          new Error("stuck deploy"),
          {
            extra: { account, delayedAt, gasPrice: expect.stringMatching(/^\d+$/), id, price: String(10n ** 24n) }, // eslint-disable-line @typescript-eslint/no-unsafe-assignment
            fingerprint: ["{{ default }}", String(network.id)],
            level: "warning",
            tags: { queue: "poke", job: "poke" },
          },
        ],
      ]);

      const third = delayed();
      await job.promote();
      await third;
      expect(captures()).toHaveLength(1);

      mockLifi();
      const result = finished(events, id);
      await job.promote();
      await result;
    } finally {
      Object.assign(chain, { testnet: true });
      Object.assign(chain, { id: chainId });
    }

    expect(await publicClient.getCode({ address: account })).toBeDefined();
    expect(captures()).toHaveLength(1);
  });

  it("deploys activity accounts funded with unsupported assets without queuing credit", async () => {
    const add = vi.spyOn(Queue.prototype, "add");

    await jobFinished({ ...request, assets: [unknownAsset], origin: "activity" });

    expect(await publicClient.getCode({ address: account })).toBeDefined();
    expect(mocks.track).toHaveBeenCalledWith({ event: "AccountFunded", userId: account, properties: { source: null } });
    expect(credits(add)).toStrictEqual([]);
  });

  it("retries rpc failures", async () => {
    const readContract = publicClient.readContract;
    let failed = false;
    vi.spyOn(publicClient, "readContract").mockImplementation((parameters) => {
      if (failed || !parameters.args?.includes(account)) return readContract(parameters as never);
      failed = true;
      return Promise.reject(new Error("rpc unavailable"));
    });

    await anvilClient.setBalance({ address: account, value: parseEther("5") });

    await jobFinished(request, { attempts: 2, backoff: { type: "fixed", delay: 1 } });

    expect(await publicClient.getCode({ address: account })).toBeDefined();
    expect(captures()).toStrictEqual([]);
  });

  it("captures terminal failures", async () => {
    const error = new Error("poke failed");
    const setUser = await spyScopeSetUser();
    const id = `${request.chainId}-${account}-${token}`;
    const readContract = publicClient.readContract;
    vi.spyOn(publicClient, "readContract").mockImplementation((parameters) =>
      parameters.args?.includes(account) ? Promise.reject(error) : readContract(parameters as never),
    );

    await expect(
      jobFinished(
        { ...request, assets: [token] },
        { attempts: 2, backoff: { type: "fixed", delay: 1 }, removeOnFail: false },
      ),
    ).rejects.toThrow("poke failed");

    await expect(queue.getJobState(id)).resolves.toBe("failed");
    const job = await queue.getJob(id);
    if (!job) throw new Error("job not found");
    expect(job.id).toBe(id);
    expect(job.failedReason).toBe("poke failed");
    expect(job.attemptsMade).toBe(2);
    expect(job.stacktrace).toHaveLength(2);
    expect(users(setUser)).toStrictEqual([[{ id: account }]]);
    expect(captures()).toStrictEqual([
      [
        error,
        {
          extra: { account, attempts: 2, id },
          fingerprint: ["{{ default }}", "unknown"],
          level: "error",
          tags: { queue: "poke", job: "poke" },
        },
      ],
    ]);
    await job.remove();
  });

  it("fingerprints terminal reverts by error name", async () => {
    const abi = [{ type: "error", name: "Unauthorized", inputs: [] }] as const;
    const error = new BaseError("test", {
      cause: new ContractFunctionRevertedError({
        abi,
        data: encodeErrorResult({ abi, errorName: "Unauthorized" }),
        functionName: "poke",
      }),
    });
    const readContract = publicClient.readContract;
    let failed = false;
    vi.spyOn(publicClient, "readContract").mockImplementation((parameters) => {
      if (failed || !parameters.args?.includes(account)) return readContract(parameters as never);
      failed = true;
      return Promise.reject(error);
    });

    const setUser = await spyScopeSetUser();

    await expect(jobFinished({ ...request, assets: [token] })).rejects.toThrow("test");

    expect(users(setUser)).toStrictEqual([[{ id: account }]]);
    expect(captures()).toStrictEqual([
      [
        error,
        {
          extra: { account, attempts: 1, id: `${request.chainId}-${account}-${token}` },
          fingerprint: ["{{ default }}", "Unauthorized"],
          level: "error",
          tags: { queue: "poke", job: "poke" },
        },
      ],
    ]);
  });

  it("continues sentry traces", async () => {
    await jobFinished({ ...request, assets: [unknownAsset] }, undefined, {
      sentryBaggage: "baggage",
      sentryTrace: "trace",
    });

    expect(continueTrace).toHaveBeenCalledWith({ sentryTrace: "trace", baggage: "baggage" }, expect.any(Function));
  });

  it("captures worker errors", () => {
    const error = new Error("worker error");

    const before = vi.mocked(captureException).mock.calls.length;
    worker.queue.emit("error", error);

    expect(vi.mocked(captureException).mock.calls.slice(before)).toStrictEqual([
      [error, { level: "error", tags: { queue: "poke" } }],
    ]);
  });

  it("captures failed events without a job", async () => {
    const error = new Error("failed event error");
    const setUser = await spyScopeSetUser();

    const set = setUser.mock.calls.length;
    const before = vi.mocked(captureException).mock.calls.length;
    worker.queue.emit("failed", undefined, error, "active");

    expect(setUser.mock.calls.slice(set)).toStrictEqual([]);
    expect(vi.mocked(captureException).mock.calls.slice(before)).toStrictEqual([
      [
        error,
        {
          extra: { account: undefined, attempts: undefined, id: undefined },
          fingerprint: ["{{ default }}", "unknown"],
          level: "error",
          tags: { queue: "poke", job: undefined },
        },
      ],
    ]);
  });

  it("skips intermediate failed events", () => {
    const error = new Error("failed event error");
    const before = vi.mocked(captureException).mock.calls.length;

    worker.queue.emit(
      "failed",
      { attemptsMade: 9, data: request, name: "poke", opts: {} } as unknown as Awaited<ReturnType<typeof queue.add>>,
      error,
      "active",
    );

    expect(vi.mocked(captureException).mock.calls.slice(before)).toStrictEqual([]);
  });

  it("finishes rechecks before closing", async () => {
    const deposit = parseEther("2");
    const id = `${request.chainId}-${account}-${token}`;
    const { promise: held, resolve: release } = Promise.withResolvers<boolean>();
    const { updateData } = QueueJob.prototype; // eslint-disable-line @typescript-eslint/unbound-method
    let poked = false;
    vi.spyOn(QueueJob.prototype, "updateData").mockImplementation(function (this: QueueJob, data) {
      const { account: address, sentryTrace } = data as Poke;
      if (address === account) {
        traces.add(sentryTrace?.split("-")[0] ?? "");
        poked = true;
      }
      return updateData.call(this, data);
    });
    const readContract = publicClient.readContract;
    vi.spyOn(publicClient, "readContract").mockImplementation(async (parameters) => {
      if (poked && parameters.functionName === "balanceOf" && parameters.args?.includes(account)) await held;
      return readContract(parameters as never);
    });
    const order: string[] = [];
    const { add, close } = Queue.prototype; // eslint-disable-line @typescript-eslint/unbound-method
    vi.spyOn(Queue.prototype, "add").mockImplementation(function (
      this: Queue,
      jobName: string,
      data: unknown,
      options?: JobsOptions,
    ) {
      if (this !== queue && this.name === "poke" && (data as Poke).account === account) order.push("add");
      return add.call(this, jobName, data, options);
    });
    vi.spyOn(Queue.prototype, "close").mockImplementation(function (this: Queue) {
      if (this !== queue && this.name === "poke") order.push("close");
      return close.call(this);
    });
    await mint(token, account, deposit);
    await jobFinished({ ...request, assets: [token], origin: "activity" });
    await mint(token, account, deposit);

    const closing = worker.close();
    await worker.queue.close();
    release(true);
    await closing;

    expect(order).toStrictEqual(["add", "close"]);
    const followed = finished(events, id);
    worker = pokeWorker({ bullmq, onesignal, poker, segment });
    await worker.ready;
    await followed;
    expect(await getWETHMarket(account)).toMatchObject({ deposited: 2n * deposit, isCollateral: true });
    expect(tracks()).toStrictEqual([[{ event: "AccountFunded", userId: account, properties: { source: null } }]]);
    expect(pushes()).toStrictEqual([]);
    expect(captures()).toStrictEqual([]);
  });

  it("finishes the final credit enqueue before closing", async () => {
    await Promise.all([
      anvilClient.setBalance({ address: account, value: parseEther("5") }),
      mint(token2, account, 2_000_000n),
    ]);
    failPokes(Infinity);
    const { promise: held, resolve: release } = Promise.withResolvers<boolean>();
    const order: string[] = [];
    const { add, close } = Queue.prototype; // eslint-disable-line @typescript-eslint/unbound-method
    const spy = vi.spyOn(Queue.prototype, "add").mockImplementation(async function (
      this: Queue,
      jobName: string,
      data: unknown,
      options?: JobsOptions,
    ) {
      if (jobName !== "credit" || (data as { account?: string }).account !== account) {
        return add.call(this, jobName, data, options);
      }
      await held;
      const job = await add.call(this, jobName, data, options);
      order.push("add");
      return job;
    });
    vi.spyOn(Queue.prototype, "close").mockImplementation(function (this: Queue) {
      if (this.name === "credit") order.push("close");
      return close.call(this);
    });

    await expect(jobFinished(request)).rejects.toThrow("poke failed");
    await vi.waitFor(() => expect(credits(spy)).toHaveLength(1));
    const closing = worker.close();
    await worker.queue.close();
    release(true);
    await closing;

    expect(order).toStrictEqual(["add", "close"]);
    worker = pokeWorker({ bullmq, onesignal, poker, segment });
    await worker.ready;
  });
});

function createRequest() {
  const owner = privateKeyToAccount(generatePrivateKey());
  const address = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.address), y: zeroHash });
  return {
    account: address,
    request: {
      account: address,
      chainId: chain.id,
      factory: parse(Address, exaAccountFactoryAddress),
      origin: "allow",
      publicKey: owner.address,
      salt,
      source: null,
    } satisfies Parameters<ReturnType<typeof createPoke>["enqueue"]>[0],
  };
}

function headers() {
  return startNewTrace(() => startSpan({ name: "test" }, (span) => ({ sentryTrace: spanToTraceHeader(span) })));
}

async function getMarket(address: Address, asset: Address) {
  const market = await publicClient
    .readContract({ address: previewerAddress, functionName: "exactly", abi: previewerAbi, args: [address] })
    .then((markets) => markets.find((current) => current.asset === asset));
  if (!market) return market;
  const deposits = await publicClient.getContractEvents({
    abi: marketAbi,
    eventName: "Deposit",
    address: market.market,
    args: { owner: address },
    fromBlock: 0n,
    strict: true,
  });
  const { assets, shares } = deposits.reduce(
    (total, { args }) => ({ assets: total.assets + args.assets, shares: total.shares + args.shares }),
    { assets: 0n, shares: 0n },
  );
  return { ...market, deposited: shares && (assets * market.floatingDepositShares) / shares };
}

const getWETHMarket = (address: Address) => getMarket(address, token);

function floatingWETH(positions: readonly { floatingDepositAssets: bigint; market: string }[]) {
  const position = positions.find(({ market }) => market === marketWETHAddress);
  if (!position) throw new Error("missing weth position");
  return position.floatingDepositAssets;
}

async function getAnvil2Market(address: Address, market: `0x${string}`) {
  const [shares, listing, entered] = await Promise.all([
    anvil2Client.readContract({ address: market, functionName: "balanceOf", args: [address], abi: marketAbi }),
    anvil2Client.readContract({ address: anvil2Auditor, functionName: "markets", args: [market], abi: auditorAbi }),
    anvil2Client.readContract({
      address: anvil2Auditor,
      functionName: "accountMarkets",
      args: [address],
      abi: auditorAbi,
    }),
  ]);
  return {
    floatingDepositAssets: await anvil2Client.readContract({
      address: market,
      functionName: "convertToAssets",
      args: [shares],
      abi: marketAbi,
    }),
    isCollateral: (entered & (1n << BigInt(listing[2]))) !== 0n,
  };
}

async function allow(address: Address) {
  await allower.waitForTransactionReceipt({
    hash: await allower.writeContract({
      address: await anvil2Client.readContract({ address: anvil2Auditor, functionName: "firewall", abi: auditorAbi }),
      functionName: "allow",
      args: [address, true],
      abi: firewallAbi,
    }),
  });
}

async function mint(
  asset: Address,
  address: Address,
  amount: bigint,
  client: typeof anvil2Client | typeof anvilClient = anvilClient,
) {
  await client.waitForTransactionReceipt({
    hash: await client.writeContract({
      account: minter,
      address: asset,
      functionName: "mint",
      args: [address, amount],
      abi: [
        {
          type: "function",
          name: "mint",
          inputs: [{ type: "address" }, { type: "uint256" }],
          outputs: [],
          stateMutability: "nonpayable",
        },
      ],
    }),
  });
}

function failPokes(times: number) {
  const create = createWallet;
  if (!create) throw new Error("missing wallet");
  let remaining = times;
  vi.mocked(wallet).mockImplementation((...parameters) => {
    const created = create(...parameters);
    const { exaSend } = created;
    return Object.assign(created, {
      exaSend: ((...send: Parameters<typeof exaSend>) => {
        if (send[1].functionName !== "poke" || send[1].address !== account || remaining <= 0) return exaSend(...send);
        remaining -= 1;
        return Promise.reject(new Error("poke failed"));
      }) as typeof exaSend,
    });
  });
}

function credits(add: MockInstance<Queue["add"]>) {
  return add.mock.calls.filter(
    ([name, data]) => name === "credit" && (data as { account?: string }).account === account,
  );
}
