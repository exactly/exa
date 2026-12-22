import sendPushNotificationMock from "../mocks/onesignal";
import "../mocks/sentry";
import "../mocks/wallet";

import { captureException, continueTrace, spanToTraceHeader, startSpan, withScope } from "@sentry/node";
import { Queue, QueueEvents } from "bullmq";
import { eq, inArray } from "drizzle-orm";
import { v5 } from "uuid";
import { hexToBigInt, padHex, parseEther, zeroHash, type Chain, type Hex } from "viem";
import { privateKeyToAccount, privateKeyToAddress } from "viem/accounts";
import { anvil, moonbeamDev } from "viem/chains";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import deriveAddress from "@exactly/common/deriveAddress";
import {
  alchemyChains,
  chains,
  exaAccountFactoryAbi,
  exaAccountFactoryAddress,
  exaPluginAbi,
  exaPreviewerAbi,
  firewallAbi,
  marketUSDCAddress,
  marketWETHAddress,
  usdcAddress,
  wethAddress,
} from "@exactly/common/generated/chain";

import database, { cards, credentials } from "../../database";
import t from "../../i18n";
import { key } from "../../utils/liquidity";
import createOnesignal from "../../utils/onesignal";
import publicClient, { clients } from "../../utils/publicClient";
import { bullmq } from "../../utils/redis";
import wallet from "../../utils/wallet";
import createCredit from "../../workers/credit/queue";
import creditWorker from "../../workers/credit/worker";
import { finished, tip } from "../redis";

import type { Job as Credit } from "../../workers/credit/job";
import type * as C from "@exactly/common/generated/chain";
import type { Address } from "@exactly/common/validation";
import type * as sentry from "@sentry/node";
import type { JobsOptions } from "bullmq";

const account = derive("0xc12ed1");
const debit = derive("0xc12ed2");
const empty = derive("0xc12ed3");
const unknown = derive("0xc12ed4");
const dust = derive("0xc12ed5");
const holder = derive("0xc12ed6");
const split = derive("0xc12ed7");
const remote = derive("0xc12ed8");
const local = derive("0xc12ed9");
const pending = derive("0xc12eda");
const racing = derive("0xc12edb");
const keeper = wallet(privateKeyToAccount(padHex("0x69")));
const remoteKeeper = wallet(privateKeyToAccount(padHex("0x69")), alchemyChains.get(moonbeamDev.id) as Chain);
const credit = createCredit(bullmq);
const onesignal = createOnesignal('{"2f79a35c-8b11-4725-84d8-fc096f3f216e":"onesignal"}');
const queue = new Queue<Credit, void, "credit">("credit", { connection: bullmq });
const events = new QueueEvents("credit", { connection: bullmq, lastEventId: await tip(bullmq, queue) });
const readContract = publicClient.readContract;
let worker: ReturnType<typeof creditWorker>;
const traces = new Set<string>();
let recorded: { parameters: Parameters<typeof captureException>; trace?: string }[] = [];
const served = [
  { isBase: false, tenant: "OP" },
  { isBase: false, tenant: "BASE" },
  { isBase: true, tenant: "BASE" },
] as const;
const mocks = vi.hoisted(() => ({ isBase: vi.fn<(base: boolean) => boolean>() }));

vi.mock("@exactly/common/generated/chain", async (importOriginal) => {
  const original = await importOriginal<typeof C>();
  return {
    ...original,
    get isBase() {
      return mocks.isBase(original.isBase);
    },
  };
});

beforeAll(async () => {
  await database.insert(credentials).values([
    { id: "credit-worker", account, factory: exaAccountFactoryAddress, publicKey: new Uint8Array() },
    { id: "credit-debit", account: debit, factory: exaAccountFactoryAddress, publicKey: new Uint8Array() },
    { id: "credit-empty", account: empty, factory: exaAccountFactoryAddress, publicKey: new Uint8Array() },
    { id: "credit-dust", account: dust, factory: exaAccountFactoryAddress, publicKey: new Uint8Array() },
    { id: "credit-holder", account: holder, factory: exaAccountFactoryAddress, publicKey: new Uint8Array() },
    { id: "credit-split", account: split, factory: exaAccountFactoryAddress, publicKey: new Uint8Array() },
    { id: "credit-remote", account: remote, factory: exaAccountFactoryAddress, publicKey: new Uint8Array() },
    { id: "credit-local", account: local, factory: exaAccountFactoryAddress, publicKey: new Uint8Array() },
    { id: "credit-pending", account: pending, factory: exaAccountFactoryAddress, publicKey: new Uint8Array() },
    { id: "credit-racing", account: racing, factory: exaAccountFactoryAddress, publicKey: new Uint8Array() },
  ]);
  await database.insert(cards).values([
    { id: "credit-card", credentialId: "credit-worker", tenant: "OP", lastFour: "1234" },
    { id: "credit-debit-card", credentialId: "credit-debit", tenant: "OP", lastFour: "1234" },
    { id: "credit-empty-card", credentialId: "credit-empty", tenant: "OP", lastFour: "1234" },
    { id: "credit-dust-card", credentialId: "credit-dust", tenant: "OP", lastFour: "1234" },
    { id: "credit-active", credentialId: "credit-holder", tenant: "OP", lastFour: "1111" },
    { id: "credit-deleted", credentialId: "credit-holder", tenant: "OP", lastFour: "2222", status: "DELETED" },
    { id: "credit-frozen", credentialId: "credit-holder", tenant: "OP", lastFour: "3333", status: "FROZEN" },
    { id: "credit-installments", credentialId: "credit-holder", tenant: "OP", lastFour: "4444", mode: 3 },
    { id: "credit-split-op", credentialId: "credit-split", tenant: "OP", lastFour: "5555" },
    { id: "credit-split-base", credentialId: "credit-split", tenant: "BASE", lastFour: "6666" },
    { id: "credit-remote-card", credentialId: "credit-remote", tenant: "OP", lastFour: "7777" },
    { id: "credit-local-card", credentialId: "credit-local", tenant: "BASE", lastFour: "8888" },
    { id: "credit-pending-card", credentialId: "credit-pending", tenant: "OP", lastFour: "9999" },
    { id: "credit-racing-card", credentialId: "credit-racing", tenant: "OP", lastFour: "1010" },
  ]);
  await Promise.all([
    collateralize("0xc12ed1", [wethAddress, marketWETHAddress, parseEther("1")]),
    collateralize("0xc12ed7", [wethAddress, marketWETHAddress, parseEther("1")]),
    collateralize(
      "0xc12ed2",
      [wethAddress, marketWETHAddress, parseEther("1")],
      [usdcAddress, marketUSDCAddress, 1_000_000n],
    ),
    collateralize("0xc12ed4", [wethAddress, marketWETHAddress, parseEther("1")]),
    collateralize("0xc12ed5", [wethAddress, marketWETHAddress, parseEther("0.000001")]),
    collateralize("0xc12ed6", [wethAddress, marketWETHAddress, parseEther("1")]),
    collateralize("0xc12ed9", [wethAddress, marketWETHAddress, parseEther("1")]),
    collateralize("0xc12edb", [wethAddress, marketWETHAddress, parseEther("1")]),
  ]);
  await Promise.all([
    fund(remoteKeeper, "0xc12ed1", [wethAddress, marketWETHAddress, parseEther("1")]),
    fund(remoteKeeper, "0xc12ed7", [usdcAddress, marketUSDCAddress, 1_000_000n]),
    fund(remoteKeeper, "0xc12ed8", [wethAddress, marketWETHAddress, parseEther("1")]),
    fund(remoteKeeper, "0xc12eda", [wethAddress, marketWETHAddress, parseEther("1")]),
  ]);
  await keeper.exaSend(
    { name: "mint", op: "tx.mint" },
    { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [pending, 1_000_000n] },
  );
  await keeper.exaSend(
    { name: "mint", op: "tx.mint" },
    { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [racing, 1_000_000n] },
  );
});

beforeEach(async () => {
  vi.restoreAllMocks();
  traces.clear();
  recorded = [];
  const { captureException: capture, getActiveSpan, spanToJSON } = await vi.importActual<typeof sentry>("@sentry/node");
  vi.mocked(captureException).mockImplementation((...parameters) => {
    const span = getActiveSpan();
    recorded.push({ parameters, trace: span && spanToJSON(span).trace_id });
    return capture(...parameters);
  });
  mocks.isBase.mockReset().mockImplementation((base) => base);
  sendPushNotificationMock.mockResolvedValue({});
  await database
    .update(cards)
    .set({ mode: 0, status: "ACTIVE", tenant: "OP" })
    .where(eq(cards.credentialId, "credit-worker"));
});

afterAll(async () => {
  await database
    .delete(cards)
    .where(
      inArray(cards.credentialId, [
        "credit-worker",
        "credit-debit",
        "credit-empty",
        "credit-dust",
        "credit-holder",
        "credit-split",
        "credit-remote",
        "credit-local",
        "credit-pending",
        "credit-racing",
      ]),
    );
  await database
    .delete(credentials)
    .where(
      inArray(credentials.id, [
        "credit-worker",
        "credit-debit",
        "credit-empty",
        "credit-dust",
        "credit-holder",
        "credit-split",
        "credit-remote",
        "credit-local",
        "credit-pending",
        "credit-racing",
      ]),
    );
  await Promise.all([queue.close(), events.close(), credit.close()]);
});

describe("credit queue", () => {
  it("publishes automatic credit jobs", async () => {
    await expect(credit.enqueue(account)).resolves.toBeUndefined();

    const job = await queue.getJob(account);
    if (!job) throw new Error("job not found");
    expect(job.id).toBe(account);
    expect(job.name).toBe("credit");
    expect(job.data).toStrictEqual({
      account,
      sentryBaggage: expect.any(String) as string,
      sentryTrace: expect.any(String) as string,
    });
    expect(job.opts).toStrictEqual({
      attempts: 16,
      backoff: { type: "exponential", delay: 1000 },
      jobId: account,
      removeOnComplete: true,
      removeOnFail: true,
    });
    await expect(job.getState()).resolves.toBe("waiting");
    expect(startSpan).toHaveBeenCalledWith(
      expect.objectContaining({ name: "credit", op: "queue.publish" }),
      expect.any(Function),
    );
    expect(captureException).not.toHaveBeenCalled();
    await job.remove();
  });

  it("propagates queue failures", async () => {
    const error = new Error("queue error");
    vi.spyOn(Queue.prototype, "add").mockRejectedValueOnce(error);

    await expect(credit.enqueue(account)).rejects.toThrow(error);

    expect(captureException).not.toHaveBeenCalled();
  });
});

describe("credit worker", () => {
  beforeAll(async () => {
    worker = creditWorker({ bullmq, database, onesignal });
    await worker.ready;
  });

  afterAll(async () => {
    await worker.close();
  });

  it("automatically activates credit mode", async () => {
    const setAttribute = await spySpanSetAttribute(account);

    const job = await jobFinished(account);

    await expect(
      database.query.cards.findFirst({ columns: { mode: true }, where: eq(cards.id, "credit-card") }),
    ).resolves.toStrictEqual({ mode: 1 });
    expect(pushes(account)).toStrictEqual([
      [
        {
          userId: account,
          headings: t("Credit mode activated"),
          contents: t("Your card is now in credit mode"),
          idempotencyKey: v5(`https://exact.ly/credit/${account}/${job.timestamp}`, v5.URL),
        },
      ],
    ]);
    expect(setAttribute.mock.calls.filter(([attribute]) => String(attribute).startsWith("exa."))).toStrictEqual([
      ["exa.autoCredit", true],
      ["exa.cards", ["credit-card"]],
      ["exa.mode", 1],
    ]);
    expect(startSpan).toHaveBeenCalledWith(
      expect.objectContaining({ forceTransaction: true, name: "credit worker" }),
      expect.any(Function),
    );
    expect(startSpan).toHaveBeenCalledWith(
      expect.objectContaining({ name: "credit", op: "queue.process" }),
      expect.any(Function),
    );
    expect(captures()).toStrictEqual([]);
  });

  it("activates credit mode on every active or frozen debit card", async () => {
    const setAttribute = await spySpanSetAttribute(holder);

    const job = await jobFinished(holder);

    await expect(
      database.query.cards.findMany({
        columns: { id: true, mode: true },
        where: eq(cards.credentialId, "credit-holder"),
        orderBy: cards.id,
      }),
    ).resolves.toStrictEqual([
      { id: "credit-active", mode: 1 },
      { id: "credit-deleted", mode: 0 },
      { id: "credit-frozen", mode: 1 },
      { id: "credit-installments", mode: 3 },
    ]);
    expect(pushes(holder)).toStrictEqual([
      [
        {
          userId: holder,
          headings: t("Credit mode activated"),
          contents: t("Your card is now in credit mode", { count: 2 }),
          idempotencyKey: v5(`https://exact.ly/credit/${holder}/${job.timestamp}`, v5.URL),
        },
      ],
    ]);
    expect(setAttribute.mock.calls.filter(([attribute]) => String(attribute).startsWith("exa."))).toStrictEqual([
      ["exa.autoCredit", true],
      ["exa.cards", expect.arrayContaining(["credit-active", "credit-frozen"])],
      ["exa.mode", 1],
    ]);
    expect(setAttribute.mock.calls.find(([attribute]) => attribute === "exa.cards")?.[1]).toHaveLength(2);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("stores liquidity of card users on every network", async () => {
    await database.update(credentials).set({ pandaId: "credit-panda" }).where(eq(credentials.id, "credit-empty"));
    const read = vi.spyOn(publicClient, "readContract");
    const lookup = vi.spyOn(database.query.credentials, "findFirst");

    await jobFinished(empty);

    await vi.waitFor(() =>
      expect(bullmq.hkeys(key("credit-panda")).then((fields) => fields.toSorted())).resolves.toStrictEqual(
        [...chains.keys()].flatMap((id) => [String(id), `${id}:at`]).toSorted(),
      ),
    );
    expect(
      (read.mock.calls as unknown as [{ args?: readonly unknown[]; functionName: string }][]).filter(
        ([{ args, functionName }]) => functionName === "exactly" && args?.[0] === empty,
      ),
    ).toHaveLength(1);
    await expect(
      Promise.all(
        lookup.mock.results.map(({ value }) => value as Promise<undefined | { pandaId: null | string }>),
      ).then((found) => found.filter((credential) => credential?.pandaId === "credit-panda")),
    ).resolves.toHaveLength(1);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("keeps debit mode without deposits", async () => {
    await jobFinished(empty);

    await expect(
      database.query.cards.findFirst({ columns: { mode: true }, where: eq(cards.id, "credit-empty-card") }),
    ).resolves.toStrictEqual({ mode: 0 });
    expect(pushes(empty)).toStrictEqual([]);
  });

  it("keeps debit mode with usdc deposits", async () => {
    await jobFinished(debit);

    await expect(
      database.query.cards.findFirst({ columns: { mode: true }, where: eq(cards.id, "credit-debit-card") }),
    ).resolves.toStrictEqual({ mode: 0 });
    expect(pushes(debit)).toStrictEqual([]);
  });

  it("keeps debit mode with dust deposits", async () => {
    const setAttribute = await spySpanSetAttribute(dust);

    await jobFinished(dust);

    await expect(
      database.query.cards.findFirst({ columns: { mode: true }, where: eq(cards.id, "credit-dust-card") }),
    ).resolves.toStrictEqual({ mode: 0 });
    expect(pushes(dust)).toStrictEqual([]);
    expect(setAttribute.mock.calls.filter(([attribute]) => String(attribute).startsWith("exa."))).toStrictEqual([
      ["exa.autoCredit", false],
    ]);
  });

  it("keeps a mode the user picks before the switch", async () => {
    const findFirst = database.query.credentials.findFirst.bind(database.query.credentials);
    vi.spyOn(database.query.credentials, "findFirst").mockImplementation(
      (config) =>
        findFirst(config).then(async (credential) => {
          await database.update(cards).set({ mode: 3 }).where(eq(cards.id, "credit-card"));
          return credential;
        }) as never,
    );

    await jobFinished(account);

    await expect(
      database.query.cards.findFirst({ columns: { mode: true }, where: eq(cards.id, "credit-card") }),
    ).resolves.toStrictEqual({ mode: 3 });
    expect(pushes(account)).toStrictEqual([]);
    expect(captures()).toStrictEqual([]);
  });

  it("does not change an existing credit mode", async () => {
    await database.update(cards).set({ mode: 1 }).where(eq(cards.id, "credit-card"));

    await jobFinished(account);

    await expect(
      database.query.cards.findFirst({ columns: { mode: true }, where: eq(cards.id, "credit-card") }),
    ).resolves.toStrictEqual({ mode: 1 });
    expect(pushes(account)).toStrictEqual([]);
  });

  it("does not change deleted cards", async () => {
    await database.update(cards).set({ status: "DELETED" }).where(eq(cards.id, "credit-card"));

    await jobFinished(account);

    await expect(
      database.query.cards.findFirst({ columns: { mode: true }, where: eq(cards.id, "credit-card") }),
    ).resolves.toStrictEqual({ mode: 0 });
    expect(pushes(account)).toStrictEqual([]);
  });

  it.each(served)("activates credit mode on $tenant cards when base is $isBase", async ({ isBase, tenant }) => {
    mocks.isBase.mockReturnValue(isBase);
    await database.update(cards).set({ tenant }).where(eq(cards.id, "credit-card"));

    const job = await jobFinished(account);

    await expect(
      database.query.cards.findFirst({ columns: { mode: true }, where: eq(cards.id, "credit-card") }),
    ).resolves.toStrictEqual({ mode: 1 });
    expect(pushes(account)).toStrictEqual([
      [
        {
          userId: account,
          headings: t("Credit mode activated"),
          contents: t("Your card is now in credit mode"),
          idempotencyKey: v5(`https://exact.ly/credit/${account}/${job.timestamp}`, v5.URL),
        },
      ],
    ]);
  });

  it("keeps every card in debit when any network has usdc", async () => {
    mocks.isBase.mockReturnValue(false);

    await jobFinished(split);

    await expect(
      database.query.cards.findMany({
        columns: { id: true, mode: true },
        where: eq(cards.credentialId, "credit-split"),
        orderBy: cards.id,
      }),
    ).resolves.toStrictEqual([
      { id: "credit-split-base", mode: 0 },
      { id: "credit-split-op", mode: 0 },
    ]);
    expect(pushes(split)).toStrictEqual([]);
  });

  it.each([
    { card: "credit-remote-card", owner: remote, tenant: "OP" },
    { card: "credit-local-card", owner: local, tenant: "BASE" },
  ])("activates credit mode on $tenant cards with collateral only on another network", async ({ card, owner }) => {
    mocks.isBase.mockReturnValue(false);

    const job = await jobFinished(owner);

    await expect(
      database.query.cards.findFirst({ columns: { mode: true }, where: eq(cards.id, card) }),
    ).resolves.toStrictEqual({ mode: 1 });
    expect(pushes(owner)).toStrictEqual([
      [
        {
          userId: owner,
          headings: t("Credit mode activated"),
          contents: t("Your card is now in credit mode"),
          idempotencyKey: v5(`https://exact.ly/credit/${owner}/${job.timestamp}`, v5.URL),
        },
      ],
    ]);
  });

  it("keeps debit mode while usdc waits to be deposited on another network", async () => {
    await jobFinished(pending);

    await expect(
      database.query.cards.findFirst({ columns: { mode: true }, where: eq(cards.id, "credit-pending-card") }),
    ).resolves.toStrictEqual({ mode: 0 });
    expect(pushes(pending)).toStrictEqual([]);
  });

  it("keeps debit mode when usdc is deposited between reads", async () => {
    const client = clients.get(anvil.id);
    if (!client) throw new Error("missing home client");
    const original = client.readContract;
    vi.spyOn(client, "readContract").mockImplementation(async (parameters) => {
      const result = await original(parameters as never);
      if (parameters.functionName === "exactly" && parameters.args?.[0] === racing) {
        await keeper.exaSend(
          { name: "poke", op: "exa.poke" },
          { address: racing, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
        );
      }
      return result;
    });

    await jobFinished(racing);

    await expect(
      database.query.cards.findFirst({ columns: { mode: true }, where: eq(cards.id, "credit-racing-card") }),
    ).resolves.toStrictEqual({ mode: 0 });
    expect(pushes(racing)).toStrictEqual([]);
  });

  it("keeps debit mode when a network fails and another has usdc", async () => {
    const spy = failRemote(debit, new Error("rpc unavailable"));

    await jobFinished(debit);

    expect(reads(spy, debit)).toHaveLength(1);
    await expect(
      database.query.cards.findFirst({ columns: { mode: true }, where: eq(cards.id, "credit-debit-card") }),
    ).resolves.toStrictEqual({ mode: 0 });
    expect(pushes(debit)).toStrictEqual([]);
    expect(captures()).toStrictEqual([]);
  });

  it("retries without changing cards when a network fails and no network has usdc", async () => {
    const spy = failRemote(account, new Error("rpc unavailable"), 1);
    const result = finished(events, account);

    await startSpan({ name: "test" }, async (span) => {
      traces.add(spanToTraceHeader(span).split("-")[0] ?? "");
      await credit.enqueue(account);
    });
    await vi.waitUntil(async () => (await queue.getJobState(account)) === "delayed", { timeout: 5000 });

    const job = await queue.getJob(account);
    if (!job) throw new Error("job not found");
    expect(job.attemptsMade).toBe(1);
    expect(job.failedReason).toBe("rpc unavailable");
    expect(job.opts.attempts).toBe(16);
    expect(reads(spy)).toHaveLength(1);
    await expect(
      database.query.cards.findFirst({ columns: { mode: true }, where: eq(cards.id, "credit-card") }),
    ).resolves.toStrictEqual({ mode: 0 });
    expect(pushes(account)).toStrictEqual([]);

    await result;

    expect(reads(spy)).toHaveLength(2);
    await expect(
      database.query.cards.findFirst({ columns: { mode: true }, where: eq(cards.id, "credit-card") }),
    ).resolves.toStrictEqual({ mode: 1 });
    expect(captures()).toStrictEqual([]);
  });

  it("does not change op cards on the base stack", async () => {
    mocks.isBase.mockReturnValue(true);
    await database.update(cards).set({ tenant: "OP" }).where(eq(cards.id, "credit-card"));

    await jobFinished(account);

    await expect(
      database.query.cards.findFirst({ columns: { mode: true }, where: eq(cards.id, "credit-card") }),
    ).resolves.toStrictEqual({ mode: 0 });
    expect(pushes(account)).toStrictEqual([]);
  });

  it("does not change cards for unknown accounts", async () => {
    await jobFinished(unknown);

    await expect(
      database.query.cards.findFirst({ columns: { mode: true }, where: eq(cards.id, "credit-card") }),
    ).resolves.toStrictEqual({ mode: 0 });
    expect(pushes(unknown)).toStrictEqual([]);
  });

  it("captures notification errors without retrying", async () => {
    const error = new Error("push failed");
    const spy = vi.spyOn(publicClient, "readContract");
    sendPushNotificationMock.mockImplementation(({ userId }) =>
      userId === account ? Promise.reject(error) : Promise.resolve({}),
    );

    await jobFinished(account);

    expect(captures()).toStrictEqual([[error, { level: "error" }]]);
    expect(reads(spy)).toHaveLength(1);
    await expect(
      database.query.cards.findFirst({ columns: { mode: true }, where: eq(cards.id, "credit-card") }),
    ).resolves.toStrictEqual({ mode: 1 });
  });

  it("retries automatic credit failures", async () => {
    const spy = fail(new Error("rpc unavailable"), 1);

    await jobFinished(account, { attempts: 2, backoff: { type: "fixed", delay: 1 } });

    expect(reads(spy)).toHaveLength(2);
    expect(captures()).toStrictEqual([]);
  });

  it("captures persisted terminal failures", async () => {
    const error = new Error("credit failed");
    fail(error, 1);
    const setUser = await spyScopeSetUser();

    await expect(jobFinished(account, { removeOnFail: false })).rejects.toThrow("credit failed");

    await expect(queue.getJobState(account)).resolves.toBe("failed");
    const job = await queue.getJob(account);
    if (!job) throw new Error("job not found");
    expect(job.id).toBe(account);
    expect(job.failedReason).toBe("credit failed");
    expect(job.attemptsMade).toBe(1);
    expect(job.stacktrace).toHaveLength(1);
    expect(users(setUser)).toStrictEqual([[{ id: account }]]);
    expect(captures()).toStrictEqual([
      [
        error,
        { extra: { account, attempts: 1, id: account }, level: "error", tags: { queue: "credit", job: "credit" } },
      ],
    ]);
    await job.remove();
  });

  it("captures only terminal failed events", async () => {
    const error = new Error("credit failed");
    const spy = fail(error);
    const setUser = await spyScopeSetUser();

    await expect(jobFinished(account, { attempts: 2, backoff: { type: "fixed", delay: 1 } })).rejects.toThrow(
      "credit failed",
    );

    expect(reads(spy)).toHaveLength(2);
    expect(users(setUser)).toStrictEqual([[{ id: account }]]);
    expect(captures()).toStrictEqual([
      [
        error,
        { extra: { account, attempts: 2, id: account }, level: "error", tags: { queue: "credit", job: "credit" } },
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
      [error, { level: "error", tags: { queue: "credit" } }],
    ]);
  });

  it("captures failed events without a job", async () => {
    const error = new Error("failed event error");
    const setUser = await spyScopeSetUser();
    const [before, calls] = [recorded.length, setUser.mock.calls.length];

    worker.queue.emit("failed", undefined, error, "active");

    expect(setUser.mock.calls.slice(calls)).toStrictEqual([]);
    expect(recorded.slice(before).map(({ parameters }) => parameters)).toStrictEqual([
      [
        error,
        {
          extra: { account: undefined, attempts: undefined, id: undefined },
          level: "error",
          tags: { queue: "credit", job: undefined },
        },
      ],
    ]);
  });
});

async function jobFinished(
  current: Address,
  options?: JobsOptions,
  trace?: Pick<Credit, "sentryBaggage" | "sentryTrace">,
) {
  const sentryTrace =
    trace?.sentryTrace ??
    (trace?.sentryBaggage ? undefined : startSpan({ name: "test" }, (span) => spanToTraceHeader(span)));
  traces.add(sentryTrace?.split("-")[0] ?? "");
  const result = finished(events, current);
  const job = await queue.add(
    "credit",
    { account: current, sentryTrace, ...trace },
    { attempts: 1, jobId: current, removeOnComplete: true, removeOnFail: true, ...options },
  );
  await result.catch(async (error: unknown) => {
    await vi.waitUntil(() => captures().length > 0);
    throw error;
  });
  return job;
}

async function collateralize(owner: Hex, ...deposits: (readonly [Hex, Hex, bigint])[]) {
  await fund(keeper, owner, ...deposits);
}

async function fund(network: typeof keeper, owner: Hex, ...deposits: (readonly [Hex, Hex, bigint])[]) {
  const address = derive(owner);
  if (network === remoteKeeper) {
    const previewer = chains.get(moonbeamDev.id)?.exaPreviewer;
    if (!previewer) throw new Error("missing remote previewer");
    const { firewall } = await network.readContract({
      address: previewer,
      abi: exaPreviewerAbi,
      functionName: "discover",
      args: [[]],
    });
    await network.exaSend(
      { name: "allow", op: "exa.firewall" },
      { address: firewall, abi: firewallAbi, functionName: "allow", args: [address, true] },
    );
  }
  await network.exaSend(
    { name: "create account", op: "exa.account" },
    {
      address: exaAccountFactoryAddress,
      abi: exaAccountFactoryAbi,
      functionName: "createAccount",
      args: [0n, [{ x: hexToBigInt(privateKeyToAddress(padHex(owner))), y: 0n }]],
    },
  );
  for (const [asset, market, amount] of deposits) {
    await network.exaSend(
      { name: "mint", op: "tx.mint" },
      { address: asset, abi: mockERC20Abi, functionName: "mint", args: [address, amount] },
    );
    await network.exaSend(
      { name: "poke", op: "exa.poke" },
      { address, abi: exaPluginAbi, functionName: "poke", args: [market] },
    );
  }
}

function derive(owner: Hex) {
  return deriveAddress(exaAccountFactoryAddress, { x: padHex(privateKeyToAddress(padHex(owner))), y: zeroHash });
}

function fail(error: Error, times = Infinity) {
  let remaining = times;
  return vi
    .spyOn(publicClient, "readContract")
    .mockImplementation((parameters) =>
      parameters.args?.[0] === account && remaining-- > 0 ? Promise.reject(error) : readContract(parameters as never),
    );
}

function failRemote(owner: Address, error: Error, times = Infinity) {
  const client = clients.get(moonbeamDev.id);
  if (!client) throw new Error("missing remote client");
  const original = client.readContract;
  let remaining = times;
  return vi
    .spyOn(client, "readContract")
    .mockImplementation((parameters) =>
      parameters.functionName === "exactly" && parameters.args?.[0] === owner && remaining-- > 0
        ? Promise.reject(error)
        : original(parameters as never),
    );
}

function captures() {
  return recorded.filter(({ trace }) => trace && traces.has(trace)).map(({ parameters }) => parameters);
}

function users(setUser: ReturnType<typeof vi.fn>) {
  return setUser.mock.calls.filter(([user]) => [account, debit, empty, unknown].includes((user as { id: Address }).id));
}

function pushes(user: Address) {
  return sendPushNotificationMock.mock.calls.filter(([{ userId }]) => userId === user);
}

function reads(spy: MockInstance<typeof publicClient.readContract>, owner = account) {
  return spy.mock.calls.filter(([{ args, functionName }]) => functionName === "exactly" && args?.[0] === owner);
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

const mockERC20Abi = [
  {
    type: "function",
    name: "mint",
    inputs: [{ type: "address" }, { type: "uint256" }],
    outputs: [],
    stateMutability: "nonpayable",
  },
] as const;
