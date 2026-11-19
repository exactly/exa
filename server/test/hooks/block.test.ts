import { createWebhook, deleteWebhook, getWebhooks, validated } from "../mocks/alchemy";
import "../mocks/auth";
import sendPushNotificationMock from "../mocks/onesignal";
import * as segment from "../mocks/segment";
import "../mocks/sentry";
import "../mocks/traceClient";
import "../mocks/wallet";

import * as core from "@sentry/core";
import {
  captureEvent,
  captureException,
  continueTrace,
  getActiveSpan,
  getCurrentScope,
  logger,
  startSpan,
  withScope,
} from "@sentry/node";
import { deserialize, serialize } from "@wagmi/core";
import { Job, Queue, QueueEvents, UnrecoverableError } from "bullmq";
import { eq, inArray, sql } from "drizzle-orm";
import { testClient } from "hono/testing";
import { Redis } from "ioredis";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { inspect } from "node:util";
import { v5 } from "uuid";
import { object, optional, parse, string, ValiError, type InferOutput } from "valibot";
import {
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  createTestClient,
  createWalletClient,
  decodeAbiParameters,
  decodeEventLog,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionData,
  encodePacked,
  erc20Abi,
  formatUnits,
  getAbiItem,
  getAddress,
  getContractError,
  hexToBigInt,
  hexToBytes,
  http,
  HttpRequestError,
  InternalRpcError,
  isAddressEqual,
  keccak256,
  maxUint256,
  nonceManager,
  numberToHex,
  padHex,
  parseAbi,
  parseEventLogs,
  publicActions,
  RawContractError,
  RpcRequestError,
  toEventSelector,
  toHex,
  TransactionReceiptNotFoundError,
  walletActions,
  zeroAddress,
  zeroHash,
  type Address,
  type Hash,
  type Hex,
  type Log,
  type TransactionReceipt,
} from "viem";
import { entryPoint06Abi, entryPoint06Address, getUserOperationHash } from "viem/account-abstraction";
import { generatePrivateKey, privateKeyToAccount, privateKeyToAddress } from "viem/accounts";
import { anvil } from "viem/chains";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
  type MockInstance,
} from "vitest";

import deriveAddress from "@exactly/common/deriveAddress";
import chain, {
  auditorAbi,
  chains,
  exaAccountFactoryAbi,
  exaAccountFactoryAddress,
  exaPluginAbi,
  exaPluginAddress,
  exaPreviewerAbi,
  exaPreviewerAddress,
  factories,
  firewallAbi,
  issuerCheckerAbi,
  issuerCheckerAddress,
  legacyProposalManagerAddress,
  marketAbi,
  marketUSDCAddress,
  marketWETHAddress,
  mockPluginAddress,
  proposalManagerAbi,
  upgradeableModularAccountAbi,
  usdcAddress,
} from "@exactly/common/generated/chain";
import ProposalType, { decodeWithdraw } from "@exactly/common/ProposalType";
import shortenHex from "@exactly/common/shortenHex";
import * as validation from "@exactly/common/validation";
import { MATURITY_INTERVAL } from "@exactly/lib";
import deploy from "@exactly/plugin/deploy.json";

import activity from "../../api/activity";
import ramp from "../../api/ramp";
import database, { credentials, transactions } from "../../database";
import createBlockHook from "../../hooks/block";
import createMantecaHook from "../../hooks/manteca";
import t, { f } from "../../i18n";
import authenticate from "../../middleware/auth";
import createAlchemy, { blockName } from "../../utils/alchemy";
import appOrigin from "../../utils/appOrigin";
import ensClient from "../../utils/ensClient";
import { refresh } from "../../utils/liquidity";
import createOnesignal from "../../utils/onesignal";
import createPersona from "../../utils/persona";
import publicClient, { clients } from "../../utils/publicClient";
import createBridge from "../../utils/ramps/bridge";
import createManteca, {
  decodeOfframpNonceKey,
  encodeNonceKey,
  encodeOfframpNonceKey,
  outflows,
  type OfframpSynthetic,
} from "../../utils/ramps/manteca";
import redis, { bullmq } from "../../utils/redis";
import revertFingerprint from "../../utils/revertFingerprint";
import createSardine from "../../utils/sardine";
import createSegment from "../../utils/segment";
import ServiceError from "../../utils/ServiceError";
import wallet from "../../utils/wallet";
import { attempts, type Job as Check } from "../../workers/ramp/job";
import createRamp from "../../workers/ramp/queue";
import createRampWorker from "../../workers/ramp/worker";
import anvilClient from "../anvilClient";
import listen, { flush } from "../events";
import { finished, tip } from "../redis";

import type * as sentry from "@sentry/node";
import type { EventEmitter } from "node:events";

let keeper: ReturnType<typeof wallet>;

const bob = createWalletClient({
  chain,
  transport: http(),
  account: privateKeyToAccount(padHex("0xb0b"), { nonceManager }),
});
const bobAccount = deriveAddress(exaAccountFactoryAddress, { x: padHex(bob.account.address), y: zeroHash });
const manteca = createManteca("manteca", "https://manteca.test");
const persona = createPersona("persona", "https://persona.test");
const settlement = parse(validation.Address, padHex("0x5e7", { size: 20 }));
const pay = createRamp(redis);
const checks = new Queue<Check, void, "ramp">("ramp", { connection: bullmq });
const results = new QueueEvents("ramp", { connection: bullmq, lastEventId: await tip(bullmq, checks) });
const defaults = {
  alchemy: createAlchemy("webhooks"),
  database,
  executor: bob.account,
  manteca,
  onesignal: createOnesignal('{"2f79a35c-8b11-4725-84d8-fc096f3f216e":"onesignal"}'),
  persona,
  checks: pay,
  redis,
  segment: createSegment("segment"),
  views: database,
};
const blockHook = createBlockHook(defaults);
const appClient = testClient(blockHook.app);
const firstNetwork = chains.get(chain.id)!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
const secondNetwork = [...chains.values()].find(({ id }) => id !== chain.id)!; // eslint-disable-line @typescript-eslint/no-non-null-assertion

async function keysOf(hook: ReturnType<typeof createBlockHook>, chainId: number) {
  vi.mocked(validated).mockClear();
  await testClient(hook.app).index.$post({ ...blockPayload, query: { chain: String(chainId) } });
  return vi.mocked(validated).mock.lastCall?.[0];
}

beforeAll(async () => {
  await blockHook.ready;
  const { calls, results: wallets } = vi.mocked(wallet).mock;
  const created = wallets[calls.findIndex(([, network]) => network?.id === chain.id)];
  if (created?.type !== "return") throw new Error("missing keeper");
  keeper = created.value;
});

afterAll(() => Promise.all([checks.close(), results.close(), pay.close()]));

describe("initialization", () => {
  const existing: Awaited<ReturnType<typeof getWebhooks>>[number] = {
    id: "existing",
    is_active: true,
    name: blockName,
    network: "ANVIL",
    signing_key: "existing-signing-key",
    webhook_type: "GRAPHQL",
    webhook_url: `${appOrigin}/hooks/block`,
  };

  it("rolls back a partial subscription behind the previous webhook", async () => {
    const error = new Error("creation failed");
    vi.mocked(getWebhooks).mockResolvedValueOnce([
      {
        ...existing,
        webhook_url: `${appOrigin}/hooks/block?chain=${chain.id}&query=${createHash("sha256").update("previous").digest("hex")}`,
      },
    ]);
    vi.mocked(createWebhook).mockRejectedValueOnce(error);
    vi.mocked(deleteWebhook).mockClear();
    const currentHook = createBlockHook(defaults);

    await expect(currentHook.ready).resolves.toBeDefined();
    await expect(keysOf(currentHook, chain.id)).resolves.toStrictEqual(new Set([existing.signing_key]));
    await expect(keysOf(currentHook, secondNetwork.id)).resolves.toStrictEqual(new Set(["mock-signing-key"]));
    expect(captureException).toHaveBeenCalledWith(error, { level: "error" });
    expect(deleteWebhook.mock.calls).toStrictEqual([["mock-webhook-id"]]);
  });

  it.each([
    ["no network", `${appOrigin}/hooks/block?query=previous`],
    ["another network", `${appOrigin}/hooks/block?chain=${secondNetwork.id}&query=previous`],
  ])("fails when only a webhook tagged with %s is left", async (_, webhook_url) => {
    const error = new Error("creation failed");
    vi.mocked(getWebhooks).mockResolvedValueOnce([{ ...existing, webhook_url }]);
    vi.mocked(createWebhook).mockRejectedValueOnce(error);
    const currentHook = createBlockHook(defaults);

    await expect(currentHook.ready).rejects.toBe(error);
  });

  it("keeps the old webhooks of every network when one network can't be created", async () => {
    const error = new Error("creation failed");
    vi.mocked(getWebhooks).mockResolvedValueOnce([{ ...existing, webhook_url: `${appOrigin}/hooks/block?query=old` }]);
    for (const id of ["proposals", "withdrawals"]) {
      vi.mocked(createWebhook).mockImplementationOnce(({ network, webhook_type, webhook_url }) =>
        Promise.resolve({ ...existing, id, network, webhook_type, webhook_url }),
      );
    }
    vi.mocked(createWebhook).mockRejectedValueOnce(error);
    vi.mocked(deleteWebhook).mockClear();
    const currentHook = createBlockHook(defaults);

    await expect(currentHook.ready).rejects.toBe(error);
    expect(deleteWebhook.mock.calls).toStrictEqual([["proposals"], ["withdrawals"], ["mock-webhook-id"]]);
  });

  it("warns when a rollback deletion fails", async () => {
    const error = new Error("creation failed");
    const unavailable = new ServiceError("Alchemy", 503, "unavailable");
    vi.mocked(getWebhooks).mockResolvedValueOnce([
      { ...existing, webhook_url: `${appOrigin}/hooks/block?chain=${chain.id}&query=previous` },
    ]);
    vi.mocked(createWebhook).mockRejectedValueOnce(error);
    vi.mocked(deleteWebhook).mockRejectedValueOnce(unavailable);
    const currentHook = createBlockHook(defaults);

    await expect(currentHook.ready).resolves.toBeDefined();
    expect(captureException).toHaveBeenCalledWith(unavailable, { level: "warning" });
    expect(captureException).toHaveBeenCalledWith(error, { level: "error" });
  });

  it("keeps every key when an old webhook deletion fails", async () => {
    const unavailable = new ServiceError("Alchemy", 503, "unavailable");
    vi.mocked(getWebhooks).mockResolvedValueOnce([existing]);
    vi.mocked(createWebhook).mockClear();
    for (const key of ["proposals-key", "withdrawals-key"]) {
      vi.mocked(createWebhook).mockImplementationOnce(({ network, webhook_type, webhook_url }) =>
        Promise.resolve({ ...existing, id: key, network, signing_key: key, webhook_type, webhook_url }),
      );
    }
    vi.mocked(deleteWebhook).mockRejectedValueOnce(unavailable);
    const currentHook = createBlockHook(defaults);

    await expect(currentHook.ready).resolves.toBeDefined();
    expect(createWebhook).toHaveBeenCalledTimes(4);
    await expect(keysOf(currentHook, chain.id)).resolves.toStrictEqual(
      new Set([existing.signing_key, "proposals-key", "withdrawals-key"]),
    );
    expect(captureException).toHaveBeenCalledWith(unavailable, { level: "warning" });
  });

  it("fails without a named block webhook", async () => {
    vi.mocked(getWebhooks).mockResolvedValueOnce([
      { ...existing, name: undefined },
      { ...existing, name: "activity:31337" },
    ]);
    vi.mocked(createWebhook).mockClear();
    const currentHook = createBlockHook(defaults);

    await expect(currentHook.ready).rejects.toThrow("missing block webhook");
    expect(createWebhook).not.toHaveBeenCalled();
  });

  it("creates subscriptions on every network at the url of the named webhook", async () => {
    vi.mocked(getWebhooks).mockResolvedValueOnce([
      { ...existing, network: secondNetwork.alchemyNetwork, webhook_url: "https://moved.test/block" },
    ]);
    vi.mocked(createWebhook).mockClear();
    vi.mocked(deleteWebhook).mockClear();
    const currentHook = createBlockHook(defaults);

    await expect(currentHook.ready).resolves.toBeDefined();
    expect(
      createWebhook.mock.calls.map(([{ name, network, webhook_url }]) => [name, network, webhook_url.split("?")[0]]),
    ).toStrictEqual([
      [blockName, chain.alchemyNetwork, "https://moved.test/block"],
      [blockName, chain.alchemyNetwork, "https://moved.test/block"],
      [blockName, secondNetwork.alchemyNetwork, "https://moved.test/block"],
      [blockName, secondNetwork.alchemyNetwork, "https://moved.test/block"],
    ]);
    expect(deleteWebhook.mock.calls).toStrictEqual([[existing.id]]);
  });

  it.each([0, 1])("fails and keeps subscription %i when its counterpart cannot be created", async (index) => {
    vi.mocked(createWebhook).mockClear();
    await createBlockHook(defaults).ready;
    const kept = vi.mocked(createWebhook).mock.calls[index]?.[0].webhook_url;
    if (!kept) throw new Error("missing webhook");
    const error = new Error("creation failed");
    vi.mocked(getWebhooks).mockResolvedValueOnce([
      { ...existing, id: "kept", signing_key: "kept-key", webhook_url: kept },
    ]);
    vi.mocked(createWebhook).mockClear().mockRejectedValueOnce(error);
    vi.mocked(deleteWebhook).mockClear();
    const currentHook = createBlockHook(defaults);

    await expect(currentHook.ready).rejects.toBe(error);
    expect(createWebhook.mock.calls.filter(([{ network }]) => network === chain.alchemyNetwork)).toHaveLength(1);
    expect(createWebhook).not.toHaveBeenCalledWith(expect.objectContaining({ webhook_url: kept }));
    expect(deleteWebhook.mock.calls).toStrictEqual([["mock-webhook-id"], ["mock-webhook-id"]]);
    await expect(keysOf(currentHook, chain.id)).resolves.toStrictEqual(new Set(["kept-key"]));
  });

  it("subscribes proposals from any address and withdrawals from the usdc market of every network", async () => {
    vi.mocked(createWebhook).mockClear();
    await createBlockHook(defaults).ready;

    const subscriptions = vi.mocked(createWebhook).mock.calls.map(([options]) => {
      if (!("graphql_query" in options)) throw new Error("missing query");
      const network = [...chains.values()].find(({ alchemyNetwork }) => alchemyNetwork === options.network);
      if (!network) throw new Error("unknown network");
      expect(options).toStrictEqual({
        name: blockName,
        network: network.alchemyNetwork,
        webhook_type: "GRAPHQL",
        webhook_url: `${appOrigin}/hooks/block?chain=${network.id}&query=${createHash("sha256").update(options.graphql_query.query).digest("hex")}`,
        graphql_query: { skip_empty_messages: true, query: options.graphql_query.query },
      });
      expect(options.graphql_query.query).toMatch(/transaction \{\s+hash\s+\}/);
      return [network, options.graphql_query.query] as const;
    });
    expect(subscriptions.map(([{ id }]) => id)).toStrictEqual([chain.id, chain.id, secondNetwork.id, secondNetwork.id]);
    for (const { id, marketUSDC } of chains.values()) {
      const [proposals, withdrawals] = subscriptions.filter(([network]) => network.id === id).map(([, query]) => query);
      expect(proposals).toContain("addresses: []");
      expect(proposals).toContain('"0x4cf7794d9c19185f7d95767c53e511e2e67ae50f68ece9c9079c6ae83403a3e7" # Proposed\n');
      expect(proposals).toContain(
        '"0x0c652a21d96e4efed065c3ef5961e4be681be99b95dd55126669ae9be95767e0" # Proposed (legacy)',
      );
      expect(proposals).toContain(
        `"${toEventSelector(getAbiItem({ abi: issuerCheckerAbi, name: "IssuerSet" }))}" # IssuerSet`,
      );
      expect(proposals).toContain(
        `"${toEventSelector(getAbiItem({ abi: issuerCheckerAbi, name: "PrevIssuerWindowSet" }))}" # PrevIssuerWindowSet`,
      );
      expect(proposals).not.toContain(withdrawTopic);
      expect(withdrawals).toContain(`addresses: ${JSON.stringify([marketUSDC])}`);
      expect(withdrawals).toContain(`"${withdrawTopic}" # Withdraw`);
      expect(withdrawals).toContain(
        `"${toEventSelector(getAbiItem({ abi: marketAbi, name: "BorrowAtMaturity" }))}" # BorrowAtMaturity`,
      );
      expect(withdrawals).not.toContain("# Proposed");
    }
  });

  it("keeps named webhooks whose urls carry their query hashes and retires the others", async () => {
    vi.mocked(createWebhook).mockClear();
    await createBlockHook(defaults).ready;
    const [proposals, withdrawals, secondProposals, secondWithdrawals] = vi
      .mocked(createWebhook)
      .mock.calls.map(([{ webhook_url }]) => webhook_url);
    if (!proposals || !withdrawals || !secondProposals || !secondWithdrawals) throw new Error("missing webhooks");
    vi.mocked(createWebhook).mockClear();
    vi.mocked(deleteWebhook).mockClear();
    const other = { ...existing, network: secondNetwork.alchemyNetwork };
    vi.mocked(getWebhooks).mockResolvedValueOnce([
      { ...existing, id: "stale", signing_key: "stale-key", webhook_url: `${appOrigin}/hooks/block` },
      { ...existing, id: "proposals", signing_key: "proposals-key", webhook_url: proposals },
      {
        ...existing,
        id: "duplicate",
        signing_key: "duplicate-key",
        webhook_url: proposals.replace(appOrigin, "https://moved.test"),
      },
      { ...existing, id: "withdrawals", signing_key: "withdrawals-key", webhook_url: withdrawals },
      { ...existing, id: "unnamed", signing_key: "unnamed-key", name: undefined },
      { ...existing, id: "other", signing_key: "other-key", name: "block:10" },
      { ...existing, id: "activity", signing_key: "activity-key", webhook_type: "ADDRESS_ACTIVITY" as const },
      { ...existing, id: "inactive", signing_key: "inactive-key", is_active: false },
      { ...existing, id: "network", signing_key: "network-key", network: "OPT_MAINNET" },
      { ...other, id: "crossed", signing_key: "crossed-key", webhook_url: withdrawals },
      { ...other, id: "second-proposals", signing_key: "second-proposals-key", webhook_url: secondProposals },
      { ...other, id: "second-withdrawals", signing_key: "second-withdrawals-key", webhook_url: secondWithdrawals },
    ]);
    const currentHook = createBlockHook(defaults);

    await expect(currentHook.ready).resolves.toBeDefined();
    expect(createWebhook).not.toHaveBeenCalled();
    expect(deleteWebhook.mock.calls).toStrictEqual([["stale"], ["duplicate"], ["crossed"]]);
    await expect(keysOf(currentHook, chain.id)).resolves.toStrictEqual(
      new Set(["stale-key", "proposals-key", "duplicate-key", "withdrawals-key"]),
    );
    await expect(keysOf(currentHook, secondNetwork.id)).resolves.toStrictEqual(
      new Set(["crossed-key", "second-proposals-key", "second-withdrawals-key"]),
    );
  });

  it("fails when listing webhooks fails", async () => {
    const error = new Error("listing failed");
    vi.mocked(getWebhooks).mockRejectedValueOnce(error);
    const currentHook = createBlockHook(defaults);

    await expect(currentHook.ready).rejects.toBe(error);
  });
});

describe("validation", () => {
  it("accepts valid request", async () => {
    const response = await appClient.index.$post(blockPayload);

    expect(response.status).toBe(200);
  });

  it("answers unknown network for a chain outside the generated networks", async () => {
    const response = await appClient.index.$post({ ...blockPayload, query: { chain: "10" } });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ code: "unknown network" });
  });

  it("answers unknown network without a chain", async () => {
    const response = await blockHook.app.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(blockPayload.json),
    });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ code: "unknown network" });
  });

  it("reports each queued message of a chain outside the generated networks", async () => {
    const message = { account: bobAccount, amount: 1n, market: marketUSDCAddress, unlock: 0n };
    const withdraws = [10, 11].map((chainId) => serialize({ ...message, chainId, receiver: bobAccount }));
    const proposals = [12, 13].map((chainId) =>
      serialize({ ...message, chainId, data: "0x", nonce: 0n, proposalType: ProposalType.Withdraw }),
    );
    onTestFinished(async () => {
      await Promise.all([redis.zrem("withdraw", ...withdraws), redis.zrem("proposals", ...proposals)]);
    });
    await Promise.all([
      redis.zadd("withdraw", ...withdraws.flatMap((member) => [0, member])),
      redis.zadd("proposals", ...proposals.flatMap((member) => [0, member])),
    ]);
    vi.mocked(captureException).mockClear();

    await createBlockHook(defaults).ready;

    expect(
      vi.mocked(captureException).mock.calls.filter(([error]) => inspect(error).includes("unknown network")),
    ).toStrictEqual([10, 11, 12, 13].map((chainId) => [new Error(`unknown network ${chainId}`)]));
  });

  it("skips credentials lookup without proposals", async () => {
    const findMany = vi.spyOn(database.query.credentials, "findMany");

    const response = await appClient.index.$post({
      query: { chain: String(chain.id) },
      header: {},
      json: {
        type: "GRAPHQL",
        event: {
          data: {
            block: {
              number: 1,
              timestamp: 1,
              logs: [{ topics: [zeroHash], data: "0x", account: { address: exaPluginAddress } }],
            },
          },
        },
      },
    });

    expect(response.status).toBe(200);
    expect(findMany).not.toHaveBeenCalled();
  });

  it("drops malformed proposal logs", async () => {
    const manager = await publicClient.readContract({
      address: exaPreviewerAddress,
      abi: exaPreviewerAbi,
      functionName: "proposalManager",
      args: [bobAccount],
    });
    const response = await appClient.index.$post({
      query: { chain: String(chain.id) },
      header: {},
      json: {
        type: "GRAPHQL",
        event: {
          data: {
            block: {
              number: 1,
              timestamp: 1,
              logs: (
                [
                  [manager, ["0x4cf7794d9c19185f7d95767c53e511e2e67ae50f68ece9c9079c6ae83403a3e7"]],
                  [exaPluginAddress, ["0x0c652a21d96e4efed065c3ef5961e4be681be99b95dd55126669ae9be95767e0"]],
                  [manager, [toEventSelector(getAbiItem({ abi: proposalManagerAbi, name: "ProposalNonceSet" }))]],
                  [
                    manager,
                    [
                      toEventSelector(getAbiItem({ abi: proposalManagerAbi, name: "ProposalNonceSet" })),
                      padHex(bobAccount, { size: 32 }),
                      padHex("0x1", { size: 32 }),
                      padHex("0x2", { size: 32 }),
                    ],
                  ],
                ] satisfies [Address, [Hex, ...Hex[]]][]
              ).map(([address, topics]) => ({
                topics,
                data: "0x" as const,
                account: { address },
              })),
            },
          },
        },
      },
    });

    expect(response.status).toBe(200);
  });

  it("publishes proposal events only when the account's proposal manager sets a nonce", async () => {
    const published = await listen(bobAccount);
    const [number, manager] = await Promise.all([
      publicClient.getBlockNumber().then(Number),
      publicClient.readContract({
        address: exaPreviewerAddress,
        abi: exaPreviewerAbi,
        functionName: "proposalManager",
        args: [bobAccount],
      }),
    ]);
    const nonceSet = (height: number, emitter: Address) =>
      appClient.index
        .$post({
          header: {},
          query: { chain: String(chain.id) },
          json: {
            type: "GRAPHQL",
            event: {
              data: {
                block: {
                  number: height,
                  timestamp: 1,
                  logs: [
                    {
                      topics: encodeEventTopics({
                        abi: proposalManagerAbi,
                        eventName: "ProposalNonceSet",
                        args: { account: bobAccount, nonce: 1n, executed: false },
                      }) as [Hash, ...Hash[]],
                      data: "0x",
                      account: { address: emitter },
                    },
                  ],
                },
              },
            },
          },
        })
        .then(({ status }) => status);

    await expect(nonceSet(number - 1, exaPluginAddress)).resolves.toBe(200);
    await expect(nonceSet(number, manager)).resolves.toBe(200);

    await vi.waitFor(() => expect(published).toHaveBeenCalledExactlyOnceWith("proposal", String(number)));
  });

  it("tells the card service when an issuer checker changes", async () => {
    const publish = vi.spyOn(redis, "publish").mockResolvedValue(0);
    const findMany = vi.spyOn(database.query.credentials, "findMany");

    const response = await appClient.index.$post({
      query: { chain: String(chain.id) },
      header: {},
      json: {
        type: "GRAPHQL",
        event: {
          data: {
            block: {
              number: 7,
              timestamp: 1,
              logs: [
                {
                  topics: encodeEventTopics({
                    abi: issuerCheckerAbi,
                    eventName: "IssuerSet",
                    args: { issuer: bobAccount, account: bobAccount },
                  }) as [Hash, ...Hash[]],
                  data: "0x",
                  account: { address: issuerCheckerAddress },
                },
                {
                  topics: encodeEventTopics({
                    abi: issuerCheckerAbi,
                    eventName: "IssuerSet",
                    args: { issuer: bobAccount, account: bobAccount },
                  }) as [Hash, ...Hash[]],
                  data: "0x",
                  account: { address: marketUSDCAddress },
                },
                {
                  topics: encodeEventTopics({
                    abi: issuerCheckerAbi,
                    eventName: "PrevIssuerWindowSet",
                    args: { account: bobAccount },
                  }) as [Hash, ...Hash[]],
                  data: encodeAbiParameters([{ type: "uint256" }], [60n]),
                  account: { address: issuerCheckerAddress },
                },
              ],
            },
          },
        },
      },
    });

    expect(response.status).toBe(200);
    expect(findMany).not.toHaveBeenCalled();
    expect(publish.mock.calls).toStrictEqual([
      ["issuer", JSON.stringify({ address: issuerCheckerAddress, block: 7, chainId: chain.id })],
    ]);
  });

  it("skips a plugin that can't name its issuer checker", async () => {
    const publish = vi.spyOn(redis, "publish").mockResolvedValue(0);
    const { readContract } = publicClient;
    const read = vi
      .spyOn(publicClient, "readContract")
      .mockImplementation((parameters) =>
        parameters.functionName === "ISSUER_CHECKER"
          ? Promise.reject(revertError("ISSUER_CHECKER"))
          : readContract(parameters),
      );
    const payload = (failure?: Error) => {
      if (failure) {
        read.mockImplementation((parameters) =>
          parameters.functionName === "ISSUER_CHECKER" ? Promise.reject(failure) : readContract(parameters),
        );
      }
      return appClient.index.$post({
        query: { chain: String(chain.id) },
        header: {},
        json: {
          type: "GRAPHQL",
          event: {
            data: {
              block: {
                timestamp: 1,
                logs: [issuerCheckerAddress, marketUSDCAddress].map((address) => ({
                  topics: encodeEventTopics({
                    abi: issuerCheckerAbi,
                    eventName: "IssuerSet",
                    args: { issuer: bobAccount, account: bobAccount },
                  }) as [Hash, ...Hash[]],
                  data: "0x" as const,
                  account: { address },
                })),
              },
            },
          },
        },
      });
    };

    const response = await payload();

    expect(response.status).toBe(200);
    expect(read.mock.calls.some(([{ functionName }]) => functionName === "ISSUER_CHECKER")).toBe(true);
    expect(publish.mock.calls).toStrictEqual([
      ["issuer", JSON.stringify({ address: issuerCheckerAddress, chainId: chain.id })],
    ]);
    await expect(
      payload(
        new ContractFunctionExecutionError(
          new HttpRequestError({ url: "http://localhost:8545", details: "rpc unavailable" }),
          { abi: exaPluginAbi, args: [], functionName: "ISSUER_CHECKER" },
        ),
      ).then(({ status }) => status),
    ).resolves.toBe(500);
  });
});

describe("every network", () => {
  const { client: target, network, relayer } = on(secondNetwork);
  let payer: Awaited<ReturnType<typeof createPayer>>;

  beforeAll(async () => {
    payer = await createPayer("every-network", secondNetwork);
  });

  it("schedules proposals with the network that emitted them", async () => {
    const zadd = spyZadd();
    const args = {
      account: payer.account,
      nonce: 666n,
      market: network.marketUSDC,
      proposalType: ProposalType.Withdraw,
      amount: 1n,
      data: encodeAbiParameters([{ type: "address" }], [padHex("0x69", { size: 20 })]),
      unlock: BigInt(Math.floor(Date.now() / 1000) + 3600),
    };

    const response = await appClient.index.$post({
      ...blockPayloadWith(
        [
          {
            topics: encodeEventTopics({ abi: proposalManagerAbi, eventName: "Proposed", args }) as [Hex, ...Hex[]],
            data: encodeAbiParameters(
              [{ type: "uint8" }, { type: "uint256" }, { type: "bytes" }, { type: "uint256" }],
              [args.proposalType, args.amount, args.data, args.unlock],
            ),
            account: { address: network.proposalManager },
          },
        ],
        Number(await target.getBlockNumber({ cacheTime: 0 })),
      ),
      query: { chain: String(network.id) },
    });

    expect(response.status).toBe(200);
    const member = zadd.mock.calls.find(([key]) => key === "proposals")?.[2];
    if (!member) throw new Error("missing proposal");
    onTestFinished(() => redis.zrem("proposals", member).then(() => undefined));
    expect(deserialize(member)).toMatchObject({
      account: payer.account,
      chainId: network.id,
      manager: network.proposalManager,
      market: network.marketUSDC,
      nonce: 666n,
    });
  });

  it("tells the card service when an issuer checker of the second network changes", async () => {
    const publish = vi.spyOn(redis, "publish").mockResolvedValue(0);
    const checker = await target.readContract({
      address: network.exaPlugin,
      abi: exaPluginAbi,
      functionName: "ISSUER_CHECKER",
    });
    const block = Number(await target.getBlockNumber({ cacheTime: 0 }));

    const response = await appClient.index.$post({
      ...blockPayloadWith(
        [
          {
            topics: encodeEventTopics({
              abi: issuerCheckerAbi,
              eventName: "IssuerSet",
              args: { issuer: bobAccount, account: bobAccount },
            }) as [Hash, ...Hash[]],
            data: "0x",
            account: { address: checker },
          },
        ],
        block,
      ),
      query: { chain: String(network.id) },
    });

    expect(response.status).toBe(200);
    expect(publish.mock.calls).toStrictEqual([
      ["issuer", JSON.stringify({ address: checker, block, chainId: network.id })],
    ]);
  });

  it("trusts the configured issuer checker of the second network", async () => {
    const publish = vi.spyOn(redis, "publish").mockResolvedValue(0);
    const remote = clients.get(network.id);
    if (!remote) throw new Error("missing client");
    const { readContract } = remote;
    vi.spyOn(remote, "readContract").mockImplementation((parameters) =>
      parameters.functionName === "ISSUER_CHECKER"
        ? Promise.reject(revertError("ISSUER_CHECKER"))
        : readContract(parameters),
    );
    const hook = createBlockHook(defaults);
    await hook.ready;
    const block = Number(await target.getBlockNumber({ cacheTime: 0 }));

    const response = await testClient(hook.app).index.$post({
      ...blockPayloadWith(
        [
          {
            topics: encodeEventTopics({
              abi: issuerCheckerAbi,
              eventName: "IssuerSet",
              args: { issuer: bobAccount, account: bobAccount },
            }) as [Hash, ...Hash[]],
            data: "0x",
            account: { address: network.issuerChecker },
          },
        ],
        block,
      ),
      query: { chain: String(network.id) },
    });

    expect(response.status).toBe(200);
    expect(publish.mock.calls).toStrictEqual([
      ["issuer", JSON.stringify({ address: network.issuerChecker, block, chainId: network.id })],
    ]);
  });

  it("publishes proposal events of the second network without its block", async () => {
    const published = await listen(payer.account);

    const response = await appClient.index.$post({
      ...blockPayloadWith(
        [
          {
            topics: encodeEventTopics({
              abi: proposalManagerAbi,
              eventName: "ProposalNonceSet",
              args: { account: payer.account, nonce: 1n, executed: false },
            }) as [Hash, ...Hash[]],
            data: "0x",
            account: { address: network.proposalManager },
          },
        ],
        Number(await target.getBlockNumber({ cacheTime: 0 })),
      ),
      query: { chain: String(network.id) },
    });

    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(published).toHaveBeenCalledExactlyOnceWith("proposal"));
  });

  it("executes weth withdraws on the network of their webhook", async () => {
    const { account, owner } = payer;
    const market = network.marketWETH;
    const amount = 10n ** 15n;
    const receiver = privateKeyToAddress(generatePrivateKey());
    await target.waitForTransactionReceipt({
      hash: await target.sendTransaction({ account: owner, to: account, value: amount }),
    });
    await expect(
      relayer.exaSend(
        { name: "poke account", op: "exa.poke", attributes: { account } },
        { address: account, abi: exaPluginAbi, functionName: "pokeETH" },
      ),
    ).resolves.toMatchObject({ status: "success" });
    const receipt = await target.waitForTransactionReceipt({
      hash: await target.writeContract({
        account: owner,
        address: account,
        abi: [...exaPluginAbi, ...upgradeableModularAccountAbi],
        functionName: "execute",
        args: [
          account,
          0n,
          encodeFunctionData({
            abi: exaPluginAbi,
            functionName: "propose",
            args: [market, amount, ProposalType.Withdraw, encodeAbiParameters([{ type: "address" }], [receiver])],
          }),
        ],
        gas: 6_666_666n,
      }),
    });
    const [proposal] = parseEventLogs({ abi: proposalManagerAbi, eventName: "Proposed", logs: receipt.logs });
    if (!proposal) throw new Error("missing proposal");
    const { timestamp } = await target.getBlock({ blockNumber: receipt.blockNumber });
    await target.mine({ blocks: 1, interval: Number(proposal.args.unlock - timestamp) });
    vi.setSystemTime(new Date(Number(proposal.args.unlock + 10n) * 1000));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
    sendPushNotificationMock.mockResolvedValue({});

    const response = await appClient.index.$post({
      ...blockPayloadWith(
        [{ topics: proposal.topics, data: proposal.data, account: { address: proposal.address } }],
        Number(receipt.blockNumber),
      ),
      query: { chain: String(network.id) },
    });

    expect(response.status).toBe(200);
    await vi.waitUntil(async () => (await target.getBalance({ address: receiver })) === amount, {
      timeout: 26_666,
      interval: 200,
    });
    await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length > 0, 26_666);
    expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
      userId: account,
      headings: t("Withdraw completed"),
      contents: t("{{amount}} {{symbol}} sent to {{recipient}}", {
        amount: f("0.001"),
        symbol: "WETH",
        recipient: shortenHex(receiver),
      }),
      idempotencyKey: v5(
        `https://exact.ly/proposal/${network.id}/${network.proposalManager}/${account}/${proposal.args.nonce}`,
        v5.URL,
      ),
    });
  });

  it("reports payments without a pay lock", async () => {
    const { receipt, operation, withdraw } = await payFrom(payer);
    const getSettlements = vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });

    const response = await appClient.index.$post({
      ...withLogs([webhookLog(receipt, withdraw)]),
      query: { chain: String(network.id) },
    });

    expect(response.status).toBe(200);
    expect(getSettlements).toHaveBeenCalledExactlyOnceWith(network.id);
    expect(core.captureException).toHaveBeenCalledExactlyOnceWith(
      new Error("usdc sent to settlement without pay lock"),
      {
        level: "error",
        tags: { userOpHash: operation.args.userOpHash },
        contexts: {
          payment: { account: payer.account, userOpHash: operation.args.userOpHash, amount: "2449218" },
        },
      },
    );
  });
});

describe("proposal", () => {
  let proposals: Log<bigint, number, false, (typeof proposalManagerAbi)[29], true>[];

  function logs(emitter?: Address) {
    return proposals.map(({ topics, data, address }) => ({ topics, data, account: { address: emitter ?? address } }));
  }

  function notified() {
    return proposals.every(({ address, args }) =>
      sendPushNotificationMock.mock.calls.some(
        ([{ userId, idempotencyKey }]) =>
          userId === args.account &&
          idempotencyKey ===
            v5(`https://exact.ly/proposal/${chain.id}/${getAddress(address)}/${args.account}/${args.nonce}`, v5.URL),
      ),
    );
  }

  function scheduled(account: Address = bobAccount) {
    return new Set(
      vi.mocked(Redis.prototype).zadd.mock.calls.flatMap(([key, , message]) => {
        if (key !== "proposals" || typeof message !== "string") return [];
        const proposalPayload = deserialize(message);
        if (typeof proposalPayload !== "object" || proposalPayload === null) return [];
        if (!("account" in proposalPayload) || proposalPayload.account !== account) return [];
        if (!("nonce" in proposalPayload)) return [];
        const { nonce } = proposalPayload;
        return proposals.some(({ args }) => args.nonce === nonce) ? [nonce] : [];
      }),
    );
  }

  describe("with valid proposals", () => {
    beforeEach(async () => {
      const hashes = await Promise.all(
        [3_000_000n, 4_000_000n].map((amount) =>
          execute(
            encodeFunctionData({
              abi: exaPluginAbi,
              functionName: "propose",
              args: [
                marketUSDCAddress,
                amount,
                ProposalType.Withdraw,
                encodeAbiParameters([{ type: "address" }], [padHex("0x69", { size: 20 })]),
              ],
            }),
          ),
        ),
      );
      proposals = await getLogs(hashes);
      await anvilClient.mine({ blocks: 1, interval: deploy.proposalManager.delay[anvil.id] });
      const unlock = proposals[0]?.args.unlock ?? 0n;
      vi.setSystemTime(new Date(Number(unlock + 10n) * 1000));
    });

    afterEach(() => vi.useRealTimers());

    it.each([
      ["type", { proposalType: ProposalType.Redeem }],
      ["amount", { amount: 1n }],
      ["data", { data: encodeAbiParameters([{ type: "address" }], [padHex("0x70", { size: 20 })]) }],
      ["market", { market: marketWETHAddress }],
    ] as const)("drops queued proposals replaced with another %s", async (_, replacement) => {
      sendPushNotificationMock.mockResolvedValue({});
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
      if (vi.isMockFunction(keeper.exaSend)) throw new Error("unexpected keeper exaSend mock");
      const exaSend = keeper.exaSend.bind(keeper);
      const send = vi
        .spyOn(keeper, "exaSend")
        .mockImplementation((span, call, options) => exaSend(span, call, options));
      spyZadd();

      await expect(
        Promise.all([
          waitForProposalRemovals(proposals.map(({ args }) => args)),
          post(
            proposals.map(({ topics: [selector, ...indexed], address, args }) => {
              const proposal = { ...args, ...replacement };
              return {
                topics: [
                  selector,
                  ...indexed.map((topic, index) => (index === 2 ? padHex(proposal.market, { size: 32 }) : topic)),
                ],
                data: encodeAbiParameters(
                  [{ type: "uint8" }, { type: "uint256" }, { type: "bytes" }, { type: "uint256" }],
                  [proposal.proposalType, proposal.amount, proposal.data, proposal.unlock],
                ),
                account: { address },
              };
            }),
          ),
        ]),
      ).resolves.toStrictEqual([proposals.map(() => 1), expect.objectContaining({ status: 200 })]);

      expect(send.mock.calls.filter(([, call]) => call.address === bobAccount)).toStrictEqual([]);

      send.mockRestore();
      await Promise.all([waitForSuccessfulProposalExecutions(proposals.map(({ args }) => args.nonce)), post(logs())]);
      await vi.waitUntil(notified, 26_666);
    });

    it("retries proposals later each time the pending proposals read fails, reporting it once", async () => {
      sendPushNotificationMock.mockResolvedValue({});
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
      const { readContract } = publicClient;
      const failures: { error: unknown; retry: unknown }[] = [];
      const nonces = proposals.map(({ args }) => args.nonce);
      vi.spyOn(publicClient, "readContract").mockImplementation((parameters) => {
        const span = core.getActiveSpan();
        const data = span && core.spanToJSON(span).attributes;
        if (
          parameters.functionName !== "pendingProposals" ||
          (data?.["messaging.message.retry.count"] !== 0 && data?.["messaging.message.retry.count"] !== 1) ||
          typeof data.account !== "string" ||
          !isAddressEqual(data.account as Address, bobAccount) ||
          !nonces.includes(BigInt(data.nonce as number))
        ) {
          return readContract(parameters);
        }
        const failure = new ContractFunctionExecutionError(
          new HttpRequestError({ url: "http://localhost:8545", details: "rpc unavailable" }),
          { abi: exaPreviewerAbi, args: [bobAccount], functionName: "pendingProposals" },
        );
        failures.push({ error: failure, retry: data["messaging.message.retry.count"] });
        return Promise.reject(failure);
      });
      const zadd = spyZadd();
      const zrem = vi.spyOn(Redis.prototype, "zrem");
      const { off, spans } = watchSpans();
      const queued = (messages: unknown[]) =>
        messages
          .map((message) =>
            deserialize<{ account: Address; nonce: bigint; retryCount: number; unlock: bigint }>(String(message)),
          )
          .filter(({ account, nonce }) => isAddressEqual(account, bobAccount) && nonces.includes(nonce))
          .map(({ nonce, retryCount }) => `${nonce}:${retryCount}`)
          .toSorted();
      const removed = () =>
        queued(zrem.mock.calls.filter(([key]) => key === "proposals").map(([, message]) => message));
      const retries = nonces.flatMap((nonce) => [`${nonce}:0`, `${nonce}:1`, `${nonce}:2`]).toSorted();

      const requeued = (retry: number) =>
        vi.waitUntil(() => {
          const messages = queued(zadd.mock.calls.filter(([key]) => key === "proposals").map((call) => call[2]));
          return nonces.every((nonce) => messages.includes(`${nonce}:${retry}`));
        }, 26_666);
      const executions = waitForSuccessfulProposalExecutions(nonces, 66_666).then((receipts) =>
        receipts.map(({ status }) => status),
      );
      await expect(post(logs()).then(({ status }) => status)).resolves.toBe(200);
      await requeued(1);
      await anvilClient.mine({ blocks: 1, interval: 5 });
      await requeued(2);
      await anvilClient.mine({ blocks: 1, interval: 10 });
      await expect(executions).resolves.toStrictEqual(proposals.map(() => "success"));
      await vi.waitUntil(() => removed().length === retries.length, 56_666);

      expect(queued(zadd.mock.calls.filter(([key]) => key === "proposals").map((call) => call[2]))).toStrictEqual(
        retries,
      );
      expect(removed()).toStrictEqual(retries);
      expect(queued(await redis.zrange("proposals", 0, -1))).toStrictEqual([]);
      expect(failures.map(({ retry }) => retry).toSorted()).toStrictEqual(nonces.flatMap(() => [0, 1]).toSorted());
      expect(
        vi.mocked(captureException).mock.calls.filter(([error]) => failures.some((failure) => failure.error === error)),
      ).toStrictEqual(failures.filter(({ retry }) => retry === 0).map(({ error }) => [error, { level: "error" }]));
      const unlocks = new Map(
        zadd.mock.calls
          .filter(([key]) => key === "proposals")
          .map((call) => deserialize<{ account: Address; nonce: bigint; retryCount: number; unlock: bigint }>(call[2]))
          .filter(({ account, nonce }) => isAddressEqual(account, bobAccount) && nonces.includes(nonce))
          .map(({ nonce, retryCount, unlock }) => [`${nonce}:${retryCount}`, unlock]),
      );
      for (const nonce of nonces) {
        expect((unlocks.get(`${nonce}:2`) ?? 0n) - (unlocks.get(`${nonce}:1`) ?? 0n)).toBeGreaterThanOrEqual(5n);
      }
      await vi.waitFor(() => {
        const ended = spans();
        expect(
          ended
            .filter(
              ({ attributes }) =>
                attributes["sentry.op"] === "queue.process" &&
                isAddressEqual(attributes.account as Address, bobAccount) &&
                nonces.includes(BigInt(attributes.nonce as number)),
            )
            .map(({ attributes, parent_span_id }) => {
              const parent = ended.find(({ span_id }) => span_id === parent_span_id);
              const message = parent?.attributes["sentry.status.message"];
              return `${String(attributes["messaging.message.retry.count"])}:${typeof message === "string" ? message : String(parent?.status)}`;
            })
            .toSorted(),
        ).toStrictEqual(nonces.flatMap(() => ["0:preflight_failed", "1:preflight_failed", "2:ok"]).toSorted());
      });
      off?.();
      expect(
        vi.mocked(keeper.exaSend).mock.calls.filter(([, call]) => call.functionName === "setProposalNonce"),
      ).toStrictEqual([]);
      await vi.waitUntil(notified, 26_666);
    }, 96_666);

    it("retries proposals later when the pending proposals read fails on a lagging node", async () => {
      sendPushNotificationMock.mockResolvedValue({});
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
      const { getBlock, readContract } = publicClient;
      let [failures, lagging] = [0, true];
      vi.spyOn(publicClient, "getBlock").mockImplementation(async (parameters) => {
        const block = await getBlock(parameters);
        return failures ? { ...block, timestamp: BigInt(Math.floor(Date.now() / 1000)) - 20n } : block;
      });
      vi.spyOn(publicClient, "readContract").mockImplementation((parameters) => {
        if (!lagging || parameters.functionName !== "pendingProposals" || parameters.args?.[0] !== bobAccount) {
          return readContract(parameters);
        }
        failures += 1;
        return Promise.reject(
          new ContractFunctionExecutionError(
            new HttpRequestError({ url: "http://localhost:8545", details: "rpc unavailable" }),
            { abi: exaPreviewerAbi, args: [bobAccount], functionName: "pendingProposals" },
          ),
        );
      });
      const zadd = spyZadd();
      const retried = (count: number) =>
        zadd.mock.calls.filter(([key, , member]) => {
          if (key !== "proposals") return false;
          const { account, nonce, retryCount } = deserialize<{ account: string; nonce: bigint; retryCount: number }>(
            member,
          );
          return account === bobAccount && retryCount === count && proposals.some(({ args }) => args.nonce === nonce);
        }).length;

      const executions = waitForSuccessfulProposalExecutions(proposals.map(({ args }) => args.nonce));
      const response = await post(logs());
      await vi.waitUntil(() => retried(1) === proposals.length, 26_666);
      await setTimeout(1500);
      expect(retried(2)).toBe(0);
      lagging = false;
      vi.setSystemTime(Date.now() + 5000);
      const receipts = await executions;

      expect(response.status).toBe(200);
      expect(receipts.map(({ status }) => status)).toStrictEqual(proposals.map(() => "success"));
      await vi.waitUntil(notified, 26_666);
    });

    it("execute withdraws", async () => {
      const published = await listen(bobAccount);
      const setUser = await spyScopeSetUser();
      const withdraw = proposals[0]!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
      const anotherWithdraw = proposals[1]!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
      const sendPushNotification = sendPushNotificationMock.mockResolvedValue({});
      const receiver = getAddress(decodeWithdraw(withdraw.args.data));
      vi.spyOn(ensClient, "getEnsName").mockResolvedValueOnce("alice.eth").mockResolvedValueOnce(null);

      const expected = [
        {
          receiver,
          amount: withdraw.args.amount,
        },
        {
          receiver: getAddress(decodeWithdraw(anotherWithdraw.args.data)),
          amount: anotherWithdraw.args.amount,
        },
      ];
      const proposalExecutions = waitForSuccessfulProposalExecutions([withdraw.args.nonce, anotherWithdraw.args.nonce]);
      const proposalRemovals = waitForProposalRemovals([
        { account: withdraw.args.account, nonce: withdraw.args.nonce },
        { account: anotherWithdraw.args.account, nonce: anotherWithdraw.args.nonce },
      ]);

      const [, receipts, removals] = await Promise.all([
        appClient.index.$post({
          ...withdrawProposal,
          json: {
            ...withdrawProposal.json,
            event: {
              ...withdrawProposal.json.event,
              data: {
                ...withdrawProposal.json.event.data,
                block: {
                  ...withdrawProposal.json.event.data.block,
                  logs: [
                    { topics: withdraw.topics, data: withdraw.data, account: { address: withdraw.address } },
                    {
                      topics: anotherWithdraw.topics,
                      data: anotherWithdraw.data,
                      account: { address: anotherWithdraw.address },
                    },
                  ],
                },
              },
            },
          },
        }),
        proposalExecutions,
        proposalRemovals,
      ]);

      await vi.waitUntil(() => sendPushNotification.mock.calls.length === 2, 26_666);

      expect(sendPushNotification).toHaveBeenCalledWith({
        userId: bobAccount,
        headings: t("Withdraw completed"),
        contents: t("{{amount}} {{symbol}} sent to {{recipient}}", {
          amount: f("3"),
          symbol: "USDC",
          recipient: "alice.eth",
        }),
        idempotencyKey: v5(
          `https://exact.ly/proposal/${chain.id}/${getAddress(withdraw.address)}/${withdraw.args.account}/${withdraw.args.nonce}`,
          v5.URL,
        ),
      });
      expect(sendPushNotification).toHaveBeenCalledWith({
        userId: bobAccount,
        headings: t("Withdraw completed"),
        contents: t("{{amount}} {{symbol}} sent to {{recipient}}", {
          amount: f("4"),
          symbol: "USDC",
          recipient: shortenHex(receiver),
        }),
        idempotencyKey: v5(
          `https://exact.ly/proposal/${chain.id}/${getAddress(anotherWithdraw.address)}/${anotherWithdraw.args.account}/${anotherWithdraw.args.nonce}`,
          v5.URL,
        ),
      });
      expect(hasExpectedTransfers(receipts, expected)).toBe(true);
      expect(removals).toStrictEqual([1, 1]);
      expect(refresh).toHaveBeenCalledWith(database, redis, bobAccount, [chain.id]);
      expect(setUser).toHaveBeenCalledWith({ id: bobAccount });
      await vi.waitFor(() => expect(published).toHaveBeenCalledTimes(4));
      const block: unknown = expect.stringMatching(/^\d+$/);
      expect(published.mock.calls).toStrictEqual(Array.from({ length: 4 }, () => ["proposal", block]));
    });

    it("ignores proposals emitted by another plugin", async () => {
      sendPushNotificationMock.mockResolvedValue({});
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
      spyZadd();

      expect(await post(logs(exaPluginAddress))).toHaveProperty("status", 200);
      expect(scheduled()).toStrictEqual(new Set());

      await expect(
        Promise.all([
          waitForSuccessfulProposalExecutions(proposals.map(({ args }) => args.nonce)),
          waitForProposalRemovals(proposals.map(({ args }) => args)),
          post(logs()),
        ]),
      ).resolves.toStrictEqual([expect.anything(), proposals.map(() => 1), expect.objectContaining({ status: 200 })]);
      await vi.waitUntil(notified, 26_666);

      expect(scheduled()).toStrictEqual(new Set(proposals.map(({ args }) => args.nonce)));
    });

    it("ignores proposals of accounts whose proposal manager lookup reverts", async () => {
      sendPushNotificationMock.mockResolvedValue({});
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
      const owner = privateKeyToAccount(generatePrivateKey());
      const account = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.address), y: zeroHash });
      await keeper.exaSend(
        { name: "create account", op: "exa.account" },
        {
          address: exaAccountFactoryAddress,
          abi: exaAccountFactoryAbi,
          functionName: "createAccount",
          args: [0n, [{ x: hexToBigInt(owner.address), y: 0n }]],
        },
      );
      await database.insert(credentials).values({
        id: "proposal-manager-reverts",
        publicKey: new Uint8Array(hexToBytes(owner.address)),
        account,
        factory: exaAccountFactoryAddress,
      });
      const { readContract } = publicClient;
      vi.spyOn(publicClient, "readContract").mockImplementation((parameters) =>
        parameters.functionName === "proposalManager" && parameters.args?.[0] === account
          ? Promise.reject(revertError("proposalManager"))
          : readContract(parameters),
      );
      spyZadd();
      const [proposal] = proposals;
      if (!proposal) throw new Error("missing proposal");

      await expect(
        Promise.all([
          waitForSuccessfulProposalExecutions(proposals.map(({ args }) => args.nonce)),
          waitForProposalRemovals(proposals.map(({ args }) => args)),
          post([
            {
              topics: [
                proposal.topics[0],
                encodeAbiParameters([{ type: "address" }], [account]),
                ...proposal.topics.slice(2),
              ],
              data: proposal.data,
              account: { address: proposal.address },
            },
            ...logs(),
          ]),
        ]),
      ).resolves.toStrictEqual([expect.anything(), proposals.map(() => 1), expect.objectContaining({ status: 200 })]);
      await vi.waitUntil(notified, 26_666);

      expect(scheduled()).toStrictEqual(new Set(proposals.map(({ args }) => args.nonce)));
      expect(scheduled(account)).toStrictEqual(new Set());
    });

    it.each([
      ["plain", new Error("rpc unavailable")],
      [
        "wrapped",
        getContractError(new HttpRequestError({ url: "http://localhost:8545", details: "rpc unavailable" }), {
          abi: [],
          args: [],
          functionName: "proposalManager",
        }),
      ],
      [
        "internal",
        getContractError(
          new InternalRpcError(
            new RpcRequestError({
              body: {},
              error: { code: InternalRpcError.code, message: "internal error" },
              url: "http://localhost:8545",
            }),
          ),
          { abi: [], args: [], functionName: "proposalManager" },
        ),
      ],
    ])("fails when the proposal manager of an account can't be read (%s error)", async (_, error) => {
      sendPushNotificationMock.mockResolvedValue({});
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
      const { readContract } = publicClient;
      vi.spyOn(publicClient, "readContract").mockImplementation((parameters) =>
        parameters.functionName === "proposalManager" && parameters.args?.[0] === bobAccount
          ? Promise.reject(error)
          : readContract(parameters),
      );
      spyZadd();

      expect(await post(logs())).toHaveProperty("status", 500);
      expect(scheduled()).toStrictEqual(new Set());
      expect(vi.mocked(captureException).mock.calls.filter(([captured]) => captured === error)).toStrictEqual([]);

      vi.mocked(publicClient.readContract).mockRestore();
      await expect(
        Promise.all([
          waitForSuccessfulProposalExecutions(proposals.map(({ args }) => args.nonce)),
          waitForProposalRemovals(proposals.map(({ args }) => args)),
          post(logs()),
        ]),
      ).resolves.toStrictEqual([expect.anything(), proposals.map(() => 1), expect.objectContaining({ status: 200 })]);
      await vi.waitUntil(notified, 26_666);
    });

    it("notifies under the executing manager without reading it again", async () => {
      sendPushNotificationMock.mockResolvedValue({});
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
      const { readContract } = publicClient;
      const error = new Error("rpc unavailable");
      vi.spyOn(publicClient, "readContract").mockImplementation((parameters) =>
        parameters.functionName === "proposalManager" &&
        parameters.args?.[0] === bobAccount &&
        parameters.blockNumber === undefined
          ? Promise.reject(error)
          : readContract(parameters),
      );

      await expect(
        Promise.all([
          waitForSuccessfulProposalExecutions(proposals.map(({ args }) => args.nonce)),
          waitForProposalRemovals(proposals.map(({ args }) => args)),
          post(logs()),
        ]),
      ).resolves.toStrictEqual([expect.anything(), proposals.map(() => 1), expect.objectContaining({ status: 200 })]);
      await vi.waitUntil(notified, 26_666);
      expect(vi.mocked(captureException).mock.calls.filter(([captured]) => captured === error)).toStrictEqual([]);
    });

    it("executes withdrawals despite a notification failure", async () => {
      const setUser = await spyScopeSetUser();
      const error = new Error("push failed");
      const sendPushNotification = sendPushNotificationMock.mockResolvedValue({}).mockRejectedValueOnce(error);
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue("alice.eth");
      const executions = waitForSuccessfulProposalExecutions(proposals.map(({ args }) => args.nonce));
      const removals = waitForProposalRemovals(proposals.map(({ args }) => args));

      const [response, receipts, removed] = await Promise.all([
        appClient.index.$post({
          ...withdrawProposal,
          json: {
            ...withdrawProposal.json,
            event: {
              ...withdrawProposal.json.event,
              data: {
                ...withdrawProposal.json.event.data,
                block: {
                  ...withdrawProposal.json.event.data.block,
                  logs: proposals.map(({ topics, data, address }) => ({ topics, data, account: { address } })),
                },
              },
            },
          },
        }),
        executions,
        removals,
      ]);

      expect(response.status).toBe(200);
      expect(await response.json()).toStrictEqual({});
      await vi.waitFor(() => {
        expect(sendPushNotification).toHaveBeenCalledTimes(2);
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error);
      }, 26_666);

      for (const [index, { address, args }] of proposals.entries()) {
        expect(sendPushNotification).toHaveBeenCalledWith({
          userId: bobAccount,
          headings: t("Withdraw completed"),
          contents: t("{{amount}} {{symbol}} sent to {{recipient}}", {
            amount: f(String(index + 3)),
            symbol: "USDC",
            recipient: "alice.eth",
          }),
          idempotencyKey: v5(
            `https://exact.ly/proposal/${chain.id}/${getAddress(address)}/${args.account}/${args.nonce}`,
            v5.URL,
          ),
        });
      }
      expect(
        hasExpectedTransfers(
          receipts,
          proposals.map(({ args }) => ({ receiver: getAddress(decodeWithdraw(args.data)), amount: args.amount })),
        ),
      ).toBe(true);
      expect(removed).toStrictEqual([1, 1]);
      expect(setUser).toHaveBeenCalledWith({ id: bobAccount });
    });

    it("publishes proposal events without a block when the block number is unavailable", async () => {
      const published = await listen(bobAccount);
      const failure = new Error("block number failed");
      const { getBlockNumber } = publicClient;
      vi.spyOn(publicClient, "getBlockNumber").mockImplementation((parameters) =>
        parameters?.cacheTime === 0 && processing(bobAccount) ? Promise.reject(failure) : getBlockNumber(parameters),
      );
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
      sendPushNotificationMock.mockResolvedValue({});
      const executions = waitForSuccessfulProposalExecutions(proposals.map(({ args }) => args.nonce));
      const removals = waitForProposalRemovals(proposals.map(({ args }) => args));

      const [response] = await Promise.all([
        appClient.index.$post({
          ...withdrawProposal,
          json: {
            ...withdrawProposal.json,
            event: {
              ...withdrawProposal.json.event,
              data: {
                ...withdrawProposal.json.event.data,
                block: {
                  ...withdrawProposal.json.event.data.block,
                  logs: proposals.map(({ topics, data, address }) => ({ topics, data, account: { address } })),
                },
              },
            },
          },
        }),
        executions,
        removals,
      ]);

      expect(response.status).toBe(200);
      await vi.waitFor(() => expect(published).toHaveBeenCalledTimes(4));
      const block: unknown = expect.stringMatching(/^\d+$/);
      expect(published.mock.calls).toStrictEqual([
        ["proposal", block],
        ["proposal", block],
        ["proposal"],
        ["proposal"],
      ]);
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([
        [failure, { level: "error" }],
        [failure, { level: "error" }],
      ]);
      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length === 2, 26_666);
    });

    it("reports a failed pending proposals read after a requeue for another reason", async () => {
      sendPushNotificationMock.mockResolvedValue({});
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
      const proposal = proposals[0]!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
      const { estimateContractGas, readContract } = publicClient;
      const failure = new ContractFunctionExecutionError(
        new HttpRequestError({ url: "http://localhost:8545", details: "rpc unavailable" }),
        { abi: exaPreviewerAbi, args: [bobAccount], functionName: "pendingProposals" },
      );
      const retry = () => {
        const span = core.getActiveSpan();
        const data = span && core.spanToJSON(span).attributes;
        return data &&
          typeof data.account === "string" &&
          isAddressEqual(data.account as Address, bobAccount) &&
          data.nonce === Number(proposal.args.nonce)
          ? data["messaging.message.retry.count"]
          : undefined;
      };
      let timelocked = false;
      let failed = false;
      vi.spyOn(publicClient, "estimateContractGas").mockImplementation((parameters) => {
        if (
          parameters.functionName !== "executeProposal" ||
          parameters.args?.[0] !== proposal.args.nonce ||
          timelocked
        ) {
          return estimateContractGas(parameters);
        }
        timelocked = true;
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- returns error
        throw getContractError(
          new RawContractError({ data: encodeErrorResult({ abi: proposalManagerAbi, errorName: "Timelocked" }) }),
          { ...parameters, abi: proposalManagerAbi, args: [proposal.args.nonce] },
        );
      });
      vi.spyOn(publicClient, "readContract").mockImplementation((parameters) => {
        if (parameters.functionName !== "pendingProposals" || retry() !== 1 || failed) return readContract(parameters);
        failed = true;
        return Promise.reject(failure);
      });
      const zadd = spyZadd();

      const nonces = proposals.map(({ args }) => args.nonce);
      await expect(
        Promise.all([
          waitForSuccessfulProposalExecutions(nonces).then((receipts) => receipts.map(({ status }) => status)),
          post(logs()).then(({ status }) => status),
        ]),
      ).resolves.toStrictEqual([proposals.map(() => "success"), 200]);

      expect(vi.mocked(captureException).mock.calls.filter(([error]) => error === failure)).toStrictEqual([
        [failure, { level: "error" }],
      ]);
      const requeued = zadd.mock.calls
        .filter(([key]) => key === "proposals")
        .map((call) => deserialize<{ account: Address; nonce: bigint; retryCount: number; unlock: bigint }>(call[2]))
        .find(
          ({ account, nonce, retryCount }) =>
            isAddressEqual(account, bobAccount) && nonce === proposal.args.nonce && retryCount === 2,
        );
      expect((requeued?.unlock ?? 0n) - BigInt(Math.floor(Date.now() / 1000))).toBeLessThanOrEqual(5n);
      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length === 2, 26_666);
    });

    it("drops proposals delivered again after they ran", async () => {
      sendPushNotificationMock.mockResolvedValue({});
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
      const nonces = proposals.map(({ args }) => args.nonce);
      await Promise.all([waitForSuccessfulProposalExecutions(nonces), post(logs())]);
      await Promise.all(proposals.map(({ args }) => drained(args.account, args.nonce)));
      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length === 2, 26_666);
      const sends = vi.spyOn(keeper, "exaSend").mockClear();
      const removals = waitForProposalRemovals(proposals.map(({ args }) => args));

      await expect(post(logs()).then(({ status }) => status)).resolves.toBe(200);

      await expect(removals).resolves.toStrictEqual([1, 1]);
      expect(sends).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("ignores proposals emitted by another contract", async () => {
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
      sendPushNotificationMock.mockResolvedValue({});
      const zadd = spyZadd();
      const setAttribute = spySetAttribute();
      const { readContract } = publicClient;
      const previewed: unknown[] = [];
      const read = vi.spyOn(publicClient, "readContract").mockImplementation((parameters) => {
        if (parameters.address === exaPreviewerAddress && !processing(bobAccount)) previewed.push(parameters);
        return readContract(parameters);
      });
      const getLogsSpy = vi.spyOn(publicClient, "getLogs");
      const findMany = vi.spyOn(database.query.credentials, "findMany");

      const response = await post(logs(marketUSDCAddress));

      expect(response.status).toBe(200);
      expect(setAttribute).toHaveBeenCalledWith("exa.untrusted", [marketUSDCAddress]);
      expect(previewed).toStrictEqual([]);
      expect(getLogsSpy).not.toHaveBeenCalled();
      expect(findMany).not.toHaveBeenCalled();
      read.mockRestore();
      getLogsSpy.mockRestore();
      findMany.mockRestore();
      vi.mocked(getActiveSpan).mockReset();
      expect(
        zadd.mock.calls.filter(
          ([key, , member]) => key === "proposals" && proposals.some(({ args }) => member.includes(args.account)),
        ),
      ).toStrictEqual([]);

      const removals = waitForProposalRemovals(proposals.map(({ args }) => args));
      await post(logs());
      await removals;
      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length === 2, 26_666);
    });

    it("looks for new proposal managers once per block", async () => {
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
      sendPushNotificationMock.mockResolvedValue({});
      const readContract = vi.spyOn(publicClient, "readContract");
      const discoveries = () => readContract.mock.calls.filter(([{ functionName }]) => functionName === "EXA_PLUGIN");
      await anvilClient.mine({ blocks: 1 });
      const payload = blockPayloadWith(logs(marketUSDCAddress));
      payload.json.event.data.block.number = Number(await publicClient.getBlockNumber({ cacheTime: 0 }));

      const responses = await Promise.all([appClient.index.$post(payload), appClient.index.$post(payload)]);
      const first = discoveries().length;
      expect(await appClient.index.$post(payload)).toHaveProperty("status", 200);

      expect(responses.map(({ status }) => status)).toStrictEqual([200, 200]);
      expect(first).toBeGreaterThan(0);
      expect(new Set(discoveries().map(([{ address }]) => address)).size).toBe(first);
      expect(discoveries()).toHaveLength(first);

      const removals = waitForProposalRemovals(proposals.map(({ args }) => args));
      await post(logs());
      await removals;
      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length === 2, 26_666);
    });

    it("fails without dropping when the proposal managers can't be read", async () => {
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
      sendPushNotificationMock.mockResolvedValue({});
      const { readContract } = publicClient;
      const failure = new ContractFunctionExecutionError(
        new HttpRequestError({ url: "http://localhost:8545", details: "rpc unavailable" }),
        { abi: exaPluginAbi, args: [], functionName: "proposalManager" },
      );
      const read = vi
        .spyOn(publicClient, "readContract")
        .mockImplementation((parameters) =>
          parameters.functionName === "proposalManager" && parameters.address !== exaPreviewerAddress
            ? Promise.reject(failure)
            : readContract(parameters),
        );
      await anvilClient.mine({ blocks: 1 });
      const payload = blockPayloadWith(logs(marketUSDCAddress));
      payload.json.event.data.block.number = Number(await publicClient.getBlockNumber({ cacheTime: 0 }));

      expect(await appClient.index.$post(payload)).toHaveProperty("status", 500);

      read.mockRestore();
      const retried = vi.spyOn(publicClient, "readContract");
      expect(await appClient.index.$post(payload)).toHaveProperty("status", 200);
      expect(retried.mock.calls.filter(([{ functionName }]) => functionName === "EXA_PLUGIN").length).toBeGreaterThan(
        0,
      );
      const removals = waitForProposalRemovals(proposals.map(({ args }) => args));
      await post(logs());
      await removals;
      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length === 2, 26_666);
    });

    it("looks for new proposal managers on every payload without a block number", async () => {
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
      sendPushNotificationMock.mockResolvedValue({});
      const readContract = vi.spyOn(publicClient, "readContract");
      const discoveries = () => readContract.mock.calls.filter(([{ functionName }]) => functionName === "EXA_PLUGIN");
      const payload = blockPayloadWith(logs(marketUSDCAddress));
      Reflect.deleteProperty(payload.json.event.data.block, "number");

      expect(await appClient.index.$post(payload)).toHaveProperty("status", 200);
      const first = discoveries().length;
      expect(await appClient.index.$post(payload)).toHaveProperty("status", 200);

      expect(first).toBeGreaterThan(0);
      expect(discoveries()).toHaveLength(2 * first);

      const removals = waitForProposalRemovals(proposals.map(({ args }) => args));
      await post(logs());
      await removals;
      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length === 2, 26_666);
    });

    it("waits for the rpc to reach the block before looking for new proposal managers", async () => {
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
      sendPushNotificationMock.mockResolvedValue({});
      const readContract = vi.spyOn(publicClient, "readContract");
      const discoveries = () => readContract.mock.calls.filter(([{ functionName }]) => functionName === "EXA_PLUGIN");
      const payload = blockPayloadWith(logs(marketUSDCAddress));
      payload.json.event.data.block.number = Number(await publicClient.getBlockNumber({ cacheTime: 0 })) + 3;

      expect(await appClient.index.$post(payload)).toHaveProperty("status", 500);
      expect(discoveries()).toStrictEqual([]);

      await anvilClient.mine({ blocks: 3 });
      expect(await appClient.index.$post(payload)).toHaveProperty("status", 200);
      expect(discoveries().length).toBeGreaterThan(0);

      const removals = waitForProposalRemovals(proposals.map(({ args }) => args));
      await post(logs());
      await removals;
      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length === 2, 26_666);
    });

    it("executes proposals next to logs that do not decode", async () => {
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
      sendPushNotificationMock.mockResolvedValue({});
      const [proposal] = proposals;
      if (!proposal) throw new Error("missing proposal");
      const [selector, ...indexed] = proposal.topics;
      const account = { address: proposal.address };

      const removals = waitForProposalRemovals(proposals.map(({ args }) => args));
      const response = await post([
        { topics: [selector], data: proposal.data, account },
        { topics: [selector, ...indexed], data: "0x", account },
        {
          topics: [encodeEventTopics({ abi: proposalManagerAbi, eventName: "ProposalNonceSet" })[0]],
          data: "0x",
          account,
        },
        { topics: ["0x0c652a21d96e4efed065c3ef5961e4be681be99b95dd55126669ae9be95767e0"], data: "0x", account },
        ...logs(),
      ]);

      expect(response.status).toBe(200);
      await removals;
      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length >= proposals.length, 26_666);
    });

    it.each([
      ["a failed read", () => Promise.reject(new Error("rpc unavailable"))],
      ["an empty read", () => publicClient.getCode({ address: zeroAddress })],
    ])("fails until the previewer code can be read after %s", async (_, read) => {
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
      sendPushNotificationMock.mockResolvedValue({});
      const { getCode } = publicClient;
      let failed = false;
      vi.spyOn(publicClient, "getCode").mockImplementation((parameters) => {
        if (failed || parameters.address !== exaPreviewerAddress) return getCode(parameters);
        failed = true;
        return read();
      });
      const zadd = spyZadd();
      const currentHook = createBlockHook(defaults);
      const currentClient = testClient(currentHook.app);
      await currentHook.ready.catch(() => undefined);

      await expect(currentClient.index.$post(blockPayloadWith(logs())).then(({ status }) => status)).resolves.toBe(500);
      expect(failed).toBe(true);
      expect(
        zadd.mock.calls.filter(
          ([key, , member]) => key === "proposals" && proposals.some(({ args }) => member.includes(args.account)),
        ),
      ).toStrictEqual([]);

      const removals = waitForProposalRemovals(proposals.map(({ args }) => args));
      await expect(currentClient.index.$post(blockPayloadWith(logs())).then(({ status }) => status)).resolves.toBe(200);
      await removals;
      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length === 2, 26_666);
    });

    it("waits for a lagging node to reach the unlock", async () => {
      const unlock = proposals[0]?.args.unlock ?? 0n;
      vi.setSystemTime(new Date(Number(unlock) * 1000));
      const { getBlock } = publicClient;
      const heads = vi
        .spyOn(publicClient, "getBlock")
        .mockImplementationOnce(async (parameters) => ({ ...(await getBlock(parameters)), timestamp: unlock - 1n }));
      const estimate = vi.spyOn(publicClient, "estimateContractGas");
      const exaSend = spyNotifiedExecutions();
      const queue = spyProposalQueue();

      const response = await post(logs());
      await waitForQueueDrain(queue, proposals);
      await waitForNotifiedExecutions(exaSend, proposals);

      expect(response.status).toBe(200);
      const caughtUp = heads.mock.invocationCallOrder[1] ?? Infinity;
      const executions = estimate.mock.invocationCallOrder.filter(
        (_, index) => estimate.mock.calls[index]?.[0].functionName === "executeProposal",
      );
      expect(executions.length).toBeGreaterThan(0);
      expect(executions.every((order) => order > caughtUp)).toBe(true);
      await expect(withdrawnAssets(proposals)).resolves.toStrictEqual(proposals.map(({ args }) => args.amount));
      const captures = vi
        .mocked(captureException)
        .mock.calls.filter((call) =>
          proposals.some(({ args }) => matchProposal(args.account, args.nonce).capture(call)),
        );
      expect(captures).not.toContainEqual([expect.anything(), expect.objectContaining({ level: "error" })]);
      expect(captures).not.toContainEqual([
        expect.anything(),
        expect.objectContaining({ fingerprint: ["{{ default }}", "Timelocked"] }),
      ]);
    });

    it("falls back to the clock when the node stalls", async () => {
      const unlock = proposals[0]?.args.unlock ?? 0n;
      vi.setSystemTime(new Date(Number((proposals.at(-1)?.args.unlock ?? 0n) + 10n) * 1000));
      const { getBlock } = publicClient;
      vi.spyOn(publicClient, "getBlock").mockImplementation(async (parameters) => ({
        ...(await getBlock(parameters)),
        timestamp: unlock - 1n,
      }));
      const exaSend = spyNotifiedExecutions();
      const queue = spyProposalQueue();

      const response = await post(logs());
      await waitForQueueDrain(queue, proposals);
      await waitForNotifiedExecutions(exaSend, proposals);

      expect(response.status).toBe(200);
      await expect(withdrawnAssets(proposals)).resolves.toStrictEqual(proposals.map(({ args }) => args.amount));
    });

    it("waits on the clock when the head lookup fails", async () => {
      vi.setSystemTime(new Date(Number((proposals[0]?.args.unlock ?? 0n) + 9n) * 1000));
      const heads = vi.spyOn(publicClient, "getBlock").mockRejectedValueOnce(new Error("node down"));
      const estimate = vi.spyOn(publicClient, "estimateContractGas");
      const exaSend = spyNotifiedExecutions();
      const queue = spyProposalQueue();

      const response = await post(logs());
      await waitForQueueDrain(queue, proposals);
      await waitForNotifiedExecutions(exaSend, proposals);

      expect(response.status).toBe(200);
      expect(heads.mock.settledResults[0]?.type).toBe("rejected");
      const recovered = heads.mock.invocationCallOrder[1] ?? Infinity;
      const executions = estimate.mock.invocationCallOrder.filter(
        (_, index) => estimate.mock.calls[index]?.[0].functionName === "executeProposal",
      );
      expect(executions.length).toBeGreaterThan(0);
      expect(executions.every((order) => order > recovered)).toBe(true);
      await expect(withdrawnAssets(proposals)).resolves.toStrictEqual(proposals.map(({ args }) => args.amount));
    });

    it("executes past the clock deadline when the head lookup fails", async () => {
      vi.setSystemTime(new Date(Number((proposals.at(-1)?.args.unlock ?? 0n) + 10n) * 1000));
      vi.spyOn(publicClient, "getBlock").mockRejectedValue(new Error("node down"));
      const exaSend = spyNotifiedExecutions();
      const queue = spyProposalQueue();

      const response = await post(logs());
      await waitForQueueDrain(queue, proposals);
      await waitForNotifiedExecutions(exaSend, proposals);

      expect(response.status).toBe(200);
      await expect(withdrawnAssets(proposals)).resolves.toStrictEqual(proposals.map(({ args }) => args.amount));
    });

    it("retries a timelocked execution from a lagging node", async () => {
      const first = proposals[0]?.args.nonce;
      vi.setSystemTime(new Date(Number(proposals[0]?.args.unlock ?? 0n) * 1000));
      const { estimateContractGas } = publicClient;
      let lagging = true;
      vi.spyOn(publicClient, "estimateContractGas").mockImplementation((parameters) => {
        if (!lagging || parameters.functionName !== "executeProposal" || parameters.args?.[0] !== first) {
          return estimateContractGas(parameters);
        }
        lagging = false;
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- returns error
        throw getContractError(
          new RawContractError({ data: encodeErrorResult({ abi: proposalManagerAbi, errorName: "Timelocked" }) }),
          { ...parameters, abi: proposalManagerAbi, args: [first] },
        );
      });
      const exaSend = spyNotifiedExecutions();
      const queue = spyProposalQueue();

      const response = await post(logs());
      await waitForQueueDrain(queue, proposals);
      await waitForNotifiedExecutions(exaSend, proposals);

      expect(response.status).toBe(200);
      expect(lagging).toBe(false);
      await expect(withdrawnAssets(proposals)).resolves.toStrictEqual(proposals.map(({ args }) => args.amount));
      const captures = vi
        .mocked(captureException)
        .mock.calls.filter((call) =>
          proposals.some(({ args }) => matchProposal(args.account, args.nonce).capture(call)),
        );
      expect(captures).not.toContainEqual([expect.anything(), expect.objectContaining({ level: "error" })]);
      expect(captures).not.toContainEqual([
        expect.anything(),
        expect.objectContaining({ fingerprint: ["{{ default }}", "Timelocked"] }),
      ]);
    });
    it("retries a timelocked execution when the head lookup fails", async () => {
      const first = proposals[0]?.args.nonce;
      vi.setSystemTime(new Date(Number(proposals[0]?.args.unlock ?? 0n) * 1000));
      const { estimateContractGas } = publicClient;
      const heads = vi.spyOn(publicClient, "getBlock");
      let lagging = true;
      vi.spyOn(publicClient, "estimateContractGas").mockImplementation((parameters) => {
        if (!lagging || parameters.functionName !== "executeProposal" || parameters.args?.[0] !== first) {
          return estimateContractGas(parameters);
        }
        lagging = false;
        heads.mockRejectedValueOnce(new Error("node down"));
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- returns error
        throw getContractError(
          new RawContractError({ data: encodeErrorResult({ abi: proposalManagerAbi, errorName: "Timelocked" }) }),
          { ...parameters, abi: proposalManagerAbi, args: [first] },
        );
      });
      const exaSend = spyNotifiedExecutions();
      const queue = spyProposalQueue();

      const response = await post(logs());
      await waitForQueueDrain(queue, proposals);
      await waitForNotifiedExecutions(exaSend, proposals);

      expect(response.status).toBe(200);
      expect(lagging).toBe(false);
      expect(heads.mock.settledResults.some(({ type }) => type === "rejected")).toBe(true);
      await expect(withdrawnAssets(proposals)).resolves.toStrictEqual(proposals.map(({ args }) => args.amount));
    });
  });

  describe("with a withdraw in the block", () => {
    beforeEach(async () => {
      proposals = await getLogs([await proposeWithdraw(3_000_000n, padHex("0x69", { size: 20 }))]);
      await anvilClient.mine({ blocks: 1, interval: deploy.proposalManager.delay[anvil.id] });
      vi.setSystemTime(new Date(Number((proposals[0]?.args.unlock ?? 0n) + 10n) * 1000));
    });

    afterEach(() => vi.useRealTimers());

    it("executes the proposal", async () => {
      const sendPushNotification = sendPushNotificationMock.mockResolvedValue({});
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
      const getSettlements = vi.spyOn(manteca, "getSettlements").mockResolvedValueOnce({ WALLET_ARG: [settlement] });
      const getPaymentLock = vi.spyOn(manteca, "getPaymentLock");
      const executions = waitForSuccessfulProposalExecutions(proposals.map(({ args }) => args.nonce));
      const removals = waitForProposalRemovals(proposals.map(({ args }) => args));

      const [response, receipts, removed] = await Promise.all([
        appClient.index.$post(
          withLogs([
            ...proposals.map(({ topics, data, address }) => ({ topics, data, account: { address } })),
            withdrawLog({ receiver: getAddress(padHex("0x69", { size: 20 })), owner: bobAccount }),
          ]),
        ),
        executions,
        removals,
      ]);

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({});
      expect(
        hasExpectedTransfers(receipts, [{ receiver: getAddress(padHex("0x69", { size: 20 })), amount: 3_000_000n }]),
      ).toBe(true);
      expect(removed).toStrictEqual([1]);
      expect(getSettlements).toHaveBeenCalledOnce();
      expect(getPaymentLock).not.toHaveBeenCalled();
      const [proposal] = proposals;
      if (!proposal) throw new Error("missing proposal");
      await vi.waitFor(
        () =>
          expect(sendPushNotification).toHaveBeenCalledExactlyOnceWith({
            userId: bobAccount,
            headings: t("Withdraw completed"),
            contents: t("{{amount}} {{symbol}} sent to {{recipient}}", {
              amount: f("3"),
              symbol: "USDC",
              recipient: shortenHex(padHex("0x69", { size: 20 })),
            }),
            idempotencyKey: v5(
              `https://exact.ly/proposal/${chain.id}/${getAddress(proposal.address)}/${proposal.args.account}/${proposal.args.nonce}`,
              v5.URL,
            ),
          }),
        26_666,
      );
    });

    it("executes the proposal when settlements fail", async () => {
      const sendPushNotification = sendPushNotificationMock.mockResolvedValue({});
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
      const getSettlements = vi.spyOn(manteca, "getSettlements").mockRejectedValueOnce(new Error("manteca down"));
      const executions = waitForSuccessfulProposalExecutions(proposals.map(({ args }) => args.nonce));
      const removals = waitForProposalRemovals(proposals.map(({ args }) => args));

      const [response, receipts, removed] = await Promise.all([
        appClient.index.$post(
          withLogs([
            ...proposals.map(({ topics, data, address }) => ({ topics, data, account: { address } })),
            withdrawLog({ receiver: settlement, owner: bobAccount }),
          ]),
        ),
        executions,
        removals,
      ]);

      expect(response.status).toBe(200);
      expect(
        hasExpectedTransfers(receipts, [{ receiver: getAddress(padHex("0x69", { size: 20 })), amount: 3_000_000n }]),
      ).toBe(true);
      expect(removed).toStrictEqual([1]);
      expect(getSettlements).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(sendPushNotification).toHaveBeenCalledOnce(), 26_666);
    });
  });

  describe("with weth withdraw proposal", () => {
    beforeEach(async () => {
      const hash = await proposeWithdraw(69n, padHex("0x69", { size: 20 }), marketWETHAddress);
      proposals = await getLogs([hash]);
      await anvilClient.mine({ blocks: 1, interval: deploy.proposalManager.delay[anvil.id] });
      const unlock = proposals[0]?.args.unlock ?? 0n;
      vi.setSystemTime(new Date(Number(unlock + 10n) * 1000));
    });

    afterEach(() => vi.useRealTimers());

    it("increments nonce", async () => {
      const withdraw = proposals[0]!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
      const sendPushNotification = sendPushNotificationMock.mockResolvedValue({});
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
      const nonceSkip = waitForProposalNonce(withdraw.args.account, withdraw.args.nonce);
      const proposalRemovals = waitForProposalRemovals([
        { account: withdraw.args.account, nonce: withdraw.args.nonce },
      ]);
      const [, removals] = await Promise.all([
        appClient.index.$post({
          ...withdrawProposal,
          json: {
            ...withdrawProposal.json,
            event: {
              ...withdrawProposal.json.event,
              data: {
                ...withdrawProposal.json.event.data,
                block: {
                  ...withdrawProposal.json.event.data.block,
                  logs: [{ topics: withdraw.topics, data: withdraw.data, account: { address: withdraw.address } }],
                },
              },
            },
          },
        }),
        proposalRemovals,
        nonceSkip,
      ]);

      expect(removals).toStrictEqual([1]);
      await expect(
        publicClient.readContract({
          address: withdraw.address,
          abi: proposalManagerAbi,
          functionName: "nonces",
          args: [bobAccount],
        }),
      ).resolves.toBe(withdraw.args.nonce + 1n);
      await vi.waitFor(
        () =>
          expect(sendPushNotification).toHaveBeenCalledExactlyOnceWith({
            userId: bobAccount,
            headings: t("Withdraw completed"),
            contents: t("{{amount}} {{symbol}} sent to {{recipient}}", {
              amount: f(formatUnits(withdraw.args.amount, 18)),
              symbol: "WETH",
              recipient: shortenHex(padHex("0x69", { size: 20 })),
            }),
            idempotencyKey: v5(
              `https://exact.ly/proposal/${chain.id}/${getAddress(withdraw.address)}/${withdraw.args.account}/${withdraw.args.nonce}`,
              v5.URL,
            ),
          }),
        26_666,
      );
    });
  });

  describe("with weth redeem proposal", () => {
    beforeEach(async () => {
      const hash = await proposeWithdraw(69n, padHex("0x69", { size: 20 }), marketWETHAddress, ProposalType.Redeem);
      proposals = await getLogs([hash]);
      await anvilClient.mine({ blocks: 1, interval: deploy.proposalManager.delay[anvil.id] });
      vi.setSystemTime(new Date(Number((proposals[0]?.args.unlock ?? 0n) + 10n) * 1000));
    });

    afterEach(() => vi.useRealTimers());

    it("increments nonce and notifies redeemed assets", async () => {
      const redeem = proposals[0]!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
      const sendPushNotification = sendPushNotificationMock.mockResolvedValue({});
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
      const executions = waitForSuccessfulProposalExecutions([redeem.args.nonce]);
      const removals = waitForProposalRemovals([{ account: redeem.args.account, nonce: redeem.args.nonce }]);

      const [, [receipt], removed] = await Promise.all([
        post([{ topics: redeem.topics, data: redeem.data, account: { address: redeem.address } }]),
        executions,
        removals,
      ]);
      const [withdraw] = parseEventLogs({ abi: marketAbi, eventName: "Withdraw", logs: receipt?.logs ?? [] });
      await vi.waitUntil(() => sendPushNotification.mock.calls.length === 1, 26_666);

      expect(withdraw?.args.shares).toBe(redeem.args.amount);
      expect(sendPushNotification).toHaveBeenCalledExactlyOnceWith({
        userId: bobAccount,
        headings: t("Withdraw completed"),
        contents: t("{{amount}} {{symbol}} sent to {{recipient}}", {
          amount: f(formatUnits(withdraw?.args.assets ?? 0n, 18)),
          symbol: "WETH",
          recipient: shortenHex(padHex("0x69", { size: 20 })),
        }),
        idempotencyKey: v5(
          `https://exact.ly/proposal/${chain.id}/${getAddress(redeem.address)}/${redeem.args.account}/${redeem.args.nonce}`,
          v5.URL,
        ),
      });
      expect(removed).toStrictEqual([1]);
      await expect(
        publicClient.readContract({
          address: redeem.address,
          abi: proposalManagerAbi,
          functionName: "nonces",
          args: [bobAccount],
        }),
      ).resolves.toBe(redeem.args.nonce + 1n);
      expect(captureException).not.toHaveBeenCalled();
    });
  });

  describe("with redeem proposal", () => {
    beforeEach(async () => {
      const hash = await proposeWithdraw(
        69_000_000n,
        padHex("0x69", { size: 20 }),
        marketUSDCAddress,
        ProposalType.Redeem,
      );
      proposals = await getLogs([hash]);
      await anvilClient.mine({ blocks: 1, interval: deploy.proposalManager.delay[anvil.id] });
      vi.setSystemTime(new Date(Number((proposals[0]?.args.unlock ?? 0n) + 10n) * 1000));
    });

    afterEach(() => vi.useRealTimers());

    it("notifies redeemed assets", async () => {
      const redeem = proposals[0]!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
      const sendPushNotification = sendPushNotificationMock.mockResolvedValue({});
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
      const executions = waitForSuccessfulProposalExecutions([redeem.args.nonce]);
      const removals = waitForProposalRemovals([{ account: redeem.args.account, nonce: redeem.args.nonce }]);

      const [, [receipt], removed] = await Promise.all([
        post([{ topics: redeem.topics, data: redeem.data, account: { address: redeem.address } }]),
        executions,
        removals,
      ]);
      const [withdraw] = parseEventLogs({ abi: marketAbi, eventName: "Withdraw", logs: receipt?.logs ?? [] });
      await vi.waitUntil(() => sendPushNotification.mock.calls.length === 1, 26_666);

      expect(withdraw?.args.shares).toBe(redeem.args.amount);
      expect(withdraw?.args.assets).toBeGreaterThan(redeem.args.amount);
      expect(sendPushNotification).toHaveBeenCalledExactlyOnceWith({
        userId: bobAccount,
        headings: t("Withdraw completed"),
        contents: t("{{amount}} {{symbol}} sent to {{recipient}}", {
          amount: f(formatUnits(withdraw?.args.assets ?? 0n, 6)),
          symbol: "USDC",
          recipient: shortenHex(padHex("0x69", { size: 20 })),
        }),
        idempotencyKey: v5(
          `https://exact.ly/proposal/${chain.id}/${getAddress(redeem.address)}/${redeem.args.account}/${redeem.args.nonce}`,
          v5.URL,
        ),
      });
      expect(removed).toStrictEqual([1]);
    });

    it.each<[string, (receipt: TransactionReceipt) => null | TransactionReceipt, null | string]>([
      ["withdraw logs", (receipt) => ({ ...receipt, logs: [] }), "alice.eth"],
      [
        "withdraw logs from this market and owner",
        (receipt) => ({
          ...receipt,
          logs: receipt.logs.flatMap((log) => {
            const [signature, caller, receiver] = log.topics;
            return signature === toEventSelector(getAbiItem({ abi: marketAbi, name: "Withdraw" })) && caller && receiver
              ? [
                  { ...log, address: marketWETHAddress },
                  {
                    ...log,
                    topics: [signature, caller, receiver, encodeAbiParameters([{ type: "address" }], [zeroAddress])],
                  },
                ]
              : [log];
          }),
        }),
        null,
      ],
      ["receipt", () => null, null],
    ])("reports and notifies without amount when execution has no %s", async (_, synthetic, ensName) => {
      const redeem = proposals[0]!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
      const sendPushNotification = sendPushNotificationMock.mockResolvedValue({});
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(ensName);
      if (vi.isMockFunction(keeper.exaSend)) throw new Error("unexpected keeper exaSend mock");
      const exaSend = keeper.exaSend.bind(keeper);
      let hash: Hash | undefined;
      vi.spyOn(keeper, "exaSend").mockImplementation(async (span, call, options) => {
        const receipt = await exaSend(span, call, options);
        if (call.functionName !== "executeProposal" || !receipt) return receipt;
        const executed = synthetic(receipt);
        hash = executed?.transactionHash;
        return executed;
      });
      const removals = waitForProposalRemovals([{ account: redeem.args.account, nonce: redeem.args.nonce }]);

      const [, removed] = await Promise.all([
        post([{ topics: redeem.topics, data: redeem.data, account: { address: redeem.address } }]),
        removals,
      ]);
      await vi.waitUntil(() => sendPushNotification.mock.calls.length === 1, 26_666);

      expect(sendPushNotification).toHaveBeenCalledExactlyOnceWith({
        userId: bobAccount,
        headings: t("Withdraw completed"),
        contents: t("{{symbol}} sent to {{recipient}}", {
          symbol: "USDC",
          recipient: ensName ?? shortenHex(padHex("0x69", { size: 20 })),
        }),
        idempotencyKey: v5(
          `https://exact.ly/proposal/${chain.id}/${getAddress(redeem.address)}/${redeem.args.account}/${redeem.args.nonce}`,
          v5.URL,
        ),
      });
      expect(captureException).toHaveBeenCalledWith(new Error("missing withdraw event"), {
        level: "error",
        contexts: {
          proposal: {
            account: redeem.args.account,
            chainId: chain.id,
            market: marketUSDCAddress,
            nonce: Number(redeem.args.nonce),
            hash,
          },
        },
      });
      expect(removed).toStrictEqual([1]);
    });
  });

  describe("with an offramp proposal", () => {
    const deposit = getAddress(padHex("0xdeb051", { size: 20 }));
    const quoted: string[] = [];
    let proposal: (typeof proposals)[number];

    beforeEach(async () => {
      await quote("offramp-111", 0);
      proposals = await getLogs([await proposeWithdraw(3_000_000n, deposit)]);
      proposal = proposals[0]!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
      await anvilClient.mine({ blocks: 1, interval: deploy.proposalManager.delay[anvil.id] });
      vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
      vi.setSystemTime(new Date(Number(proposal.args.unlock + 10n) * 1000));
      sendPushNotificationMock.mockResolvedValue({});
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
    });

    afterEach(async () => {
      vi.useRealTimers();
      await database.delete(transactions).where(inArray(transactions.id, quoted.splice(0)));
    });

    it("executes with a live synthetic", async () => {
      const published = await listen(bobAccount);
      const getOfframp = vi.spyOn(manteca, "getOfframp").mockResolvedValue(live());
      const executions = waitForSuccessfulProposalExecutions([proposal.args.nonce]);
      const removals = waitForProposalRemovals([{ account: proposal.args.account, nonce: proposal.args.nonce }]);

      const [, receipts, removed] = await Promise.all([postOfframp(proposal), executions, removals]);
      await drained(bobAccount, proposal.args.nonce);
      await flush();

      expect(hasExpectedTransfers(receipts, [{ receiver: deposit, amount: proposal.args.amount }])).toBe(true);
      expect(removed).toStrictEqual([1]);
      expect(getOfframp).toHaveBeenCalledExactlyOnceWith("offramp-111");
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(published.mock.calls.filter(([event]) => event === "activity")).toStrictEqual([["activity"]]);
      expect(captureException).not.toHaveBeenCalled();
      await expect(claimOf("offramp-111")).resolves.toBe(`${getAddress(proposal.address)}:${proposal.args.nonce}`);
      await expect(
        database.query.transactions.findFirst({
          columns: { hashes: true, payload: true },
          where: eq(transactions.id, "offramp-111"),
        }),
      ).resolves.toStrictEqual({
        hashes: [receipts[0]?.transactionHash],
        payload: {
          type: "offramp",
          provider: "manteca",
          status: "ACTIVE",
          currency: "ARS",
          address: deposit,
          at: 0,
          expireAt: 0,
          claim: `${getAddress(proposal.address)}:${proposal.args.nonce}`,
        },
      });
    });

    it("records the quote of the cash-out", async () => {
      const synthetic = live();
      vi.spyOn(manteca, "getOfframp").mockResolvedValue({
        ...synthetic,
        details: { price: "1394.48" },
        stages: { ...synthetic.stages, "2": { ...order, price: undefined } },
      });
      const executions = waitForSuccessfulProposalExecutions([proposal.args.nonce]);

      const [, receipts] = await Promise.all([postOfframp(proposal), executions]);
      await drained(bobAccount, proposal.args.nonce);

      expect(captureException).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();

      await expect(
        database.query.transactions.findFirst({
          columns: { hashes: true, payload: true },
          where: eq(transactions.id, "offramp-111"),
        }),
      ).resolves.toStrictEqual({
        hashes: [receipts[0]?.transactionHash],
        payload: {
          type: "offramp",
          provider: "manteca",
          status: "ACTIVE",
          currency: "ARS",
          quote: 1394.48,
          address: deposit,
          at: 0,
          expireAt: 0,
          claim: `${getAddress(proposal.address)}:${proposal.args.nonce}`,
        },
      });
    });

    it("keeps an outcome that arrives before the receipt", async () => {
      vi.spyOn(manteca, "getOfframp").mockResolvedValue(live());
      await database
        .update(transactions)
        .set({ payload: sql`${transactions.payload} || '{"status":"COMPLETED"}'::jsonb` })
        .where(eq(transactions.id, "offramp-111"));
      const executions = waitForSuccessfulProposalExecutions([proposal.args.nonce]);

      const [, receipts] = await Promise.all([postOfframp(proposal), executions]);
      await drained(bobAccount, proposal.args.nonce);

      await expect(
        database.query.transactions.findFirst({
          columns: { hashes: true, payload: true },
          where: eq(transactions.id, "offramp-111"),
        }),
      ).resolves.toStrictEqual({
        hashes: [receipts[0]?.transactionHash],
        payload: {
          type: "offramp",
          provider: "manteca",
          status: "COMPLETED",
          currency: "ARS",
          address: deposit,
          at: 0,
          expireAt: 0,
          claim: `${getAddress(proposal.address)}:${proposal.args.nonce}`,
        },
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("reports the cash-out it can't record with its hash", async () => {
      const published = await listen(bobAccount);
      vi.spyOn(manteca, "getOfframp").mockResolvedValue(live());
      const error = new Error("database down");
      const update = database.update.bind(database);
      vi.spyOn(database, "update")
        .mockImplementationOnce(update)
        .mockReturnValueOnce({ set: () => ({ where: () => Promise.reject(error) }) } as never);
      const executions = waitForSuccessfulProposalExecutions([proposal.args.nonce]);

      const [, receipts] = await Promise.all([postOfframp(proposal), executions]);
      await drained(bobAccount, proposal.args.nonce);
      await flush();

      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        level: "error",
        contexts: { offramp: { id: "offramp-111", hash: receipts[0]?.transactionHash } },
      });
      expect(published).not.toHaveBeenCalledWith("activity");
    });

    it("records the hash of a cash-out whose receipt wait fails", async () => {
      vi.spyOn(manteca, "getOfframp").mockResolvedValue(live());
      const sendRawTransaction = vi.spyOn(publicClient, "sendRawTransaction");
      const lost = new Error("receipt lost");
      vi.spyOn(publicClient, "waitForTransactionReceipt").mockRejectedValueOnce(lost);

      await postOfframp(proposal);
      const row = await vi.waitUntil(
        () =>
          database.query.transactions
            .findFirst({ columns: { hashes: true, payload: true }, where: eq(transactions.id, "offramp-111") })
            .then((found) => (found?.hashes.length ? found : undefined)),
        26_666,
      );
      const hash = await (sendRawTransaction.mock.results[0]?.value as Promise<Hex> | undefined);

      await expect(anvilClient.waitForTransactionReceipt({ hash: hash ?? zeroHash })).resolves.toMatchObject({
        status: "success",
      });
      expect(row).toStrictEqual({
        hashes: [hash],
        payload: {
          type: "offramp",
          provider: "manteca",
          status: "ACTIVE",
          currency: "ARS",
          address: deposit,
          at: 0,
          expireAt: 0,
          claim: `${getAddress(proposal.address)}:${proposal.args.nonce}`,
        },
      });
      await vi.waitUntil(() => vi.mocked(captureException).mock.calls.length > 1, 26_666);
      await flush();
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([
        [lost, { level: "error", fingerprint: ["{{ default }}", "unknown"] }],
        [
          lost,
          {
            level: "error",
            contexts: {
              proposal: {
                account: bobAccount,
                nonce: Number(proposal.args.nonce),
                proposalType: "Withdraw",
                retryCount: 0,
              },
            },
            fingerprint: ["{{ default }}", "unknown"],
          },
        ],
      ]);
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
    });

    it("records the mined hash of a repriced cash-out", async () => {
      const published = await listen(bobAccount);
      vi.spyOn(manteca, "getOfframp").mockResolvedValue(live());
      const sendRawTransaction = vi.spyOn(publicClient, "sendRawTransaction");
      const wait = publicClient.waitForTransactionReceipt.bind(publicClient);
      const replacement = padHex("0x7e9", { size: 32 });
      vi.spyOn(publicClient, "waitForTransactionReceipt").mockImplementationOnce(async (parameters) => {
        const receipt = await wait(parameters);
        parameters.onReplaced?.({
          reason: "repriced",
          replacedTransaction: {} as never,
          transaction: {} as never,
          transactionReceipt: receipt,
        });
        return { ...receipt, transactionHash: replacement };
      });

      await postOfframp(proposal);
      const row = await vi.waitUntil(
        () =>
          database.query.transactions
            .findFirst({ columns: { hashes: true }, where: eq(transactions.id, "offramp-111") })
            .then((found) => (found && found.hashes.length > 1 ? found : undefined)),
        26_666,
      );
      const hash = await (sendRawTransaction.mock.results[0]?.value as Promise<Hex> | undefined);

      expect(row).toStrictEqual({ hashes: [hash, replacement] });
      await vi.waitUntil(() => published.mock.calls.filter(([event]) => event === "activity").length > 1, 26_666);
      expect(published.mock.calls.filter(([event]) => event === "activity")).toStrictEqual([
        ["activity"],
        ["activity"],
      ]);
      expect(captureException).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
    });

    it("executes with the expiry of the deposit stage", async () => {
      const synthetic = live();
      vi.spyOn(manteca, "getOfframp").mockResolvedValue({
        ...synthetic,
        expireAt: undefined,
        stages: {
          ...synthetic.stages,
          "1": { stageType: "DEPOSIT", expireAt: new Date(Date.now() + 60_000).toISOString() },
        },
      });
      const executions = waitForSuccessfulProposalExecutions([proposal.args.nonce]);
      const removals = waitForProposalRemovals([{ account: proposal.args.account, nonce: proposal.args.nonce }]);

      const [, receipts, removed] = await Promise.all([postOfframp(proposal), executions, removals]);
      await drained(bobAccount, proposal.args.nonce);

      expect(hasExpectedTransfers(receipts, [{ receiver: deposit, amount: proposal.args.amount }])).toBe(true);
      expect(removed).toStrictEqual([1]);
    });

    it("executes with the user id in lowercase", async () => {
      vi.spyOn(manteca, "getOfframp").mockResolvedValue({
        ...live(),
        userExternalId: bobAccount.slice(2).toLowerCase(),
      });
      const executions = waitForSuccessfulProposalExecutions([proposal.args.nonce]);

      const [, receipts] = await Promise.all([postOfframp(proposal), executions]);
      await drained(bobAccount, proposal.args.nonce);

      expect(hasExpectedTransfers(receipts, [{ receiver: deposit, amount: proposal.args.amount }])).toBe(true);
    });

    it("skips despite a notification failure", async () => {
      const error = new Error("push failed");
      sendPushNotificationMock.mockRejectedValueOnce(error);
      vi.spyOn(manteca, "getOfframp").mockResolvedValue(null);

      await expect(expectSkip("expired", { captured: false })).resolves.toBe("expired");
      await vi.waitFor(() => expect(captureException).toHaveBeenCalledExactlyOnceWith(error));
    });

    it.each<[string, (synthetic: InferOutput<typeof OfframpSynthetic>) => InferOutput<typeof OfframpSynthetic>]>([
      [
        "another amount",
        (synthetic) => ({ ...synthetic, stages: { ...synthetic.stages, "2": { ...order, assetAmount: "2" } } }),
      ],
      [
        "an amount past six decimals",
        (synthetic) => ({ ...synthetic, stages: { ...synthetic.stages, "2": { ...order, assetAmount: "3.0000004" } } }),
      ],
      ["no order amount", (synthetic) => ({ ...synthetic, stages: { "2": { ...order, assetAmount: undefined } } })],
      ["a buy order", (synthetic) => ({ ...synthetic, stages: { "2": { ...order, side: "BUY" } } })],
      [
        "a deposit second stage",
        (synthetic) => ({ ...synthetic, stages: { "2": { ...order, stageType: "DEPOSIT" } } }),
      ],
      ["no stages", (synthetic) => ({ ...synthetic, stages: {} })],
      [
        "less than 30 seconds left",
        (synthetic) => ({ ...synthetic, expireAt: new Date(Date.now() + 30_000).toISOString() }),
      ],
      ["no expiry", (synthetic) => ({ ...synthetic, expireAt: undefined })],
      ["no expiry nor deposit stage", (synthetic) => ({ ...synthetic, expireAt: undefined, stages: { "2": order } })],
      ["another external id", (synthetic) => ({ ...synthetic, externalId: "offramp-456" })],
      ["no external id", (synthetic) => ({ ...synthetic, externalId: undefined })],
      ["another user", (synthetic) => ({ ...synthetic, userExternalId: "user" })],
      ["a cancelled status", (synthetic) => ({ ...synthetic, status: "CANCELLED" })],
      ["another pair", (synthetic) => ({ ...synthetic, stages: { "2": { ...order, against: "USD" } } })],
      ["another asset", (synthetic) => ({ ...synthetic, stages: { "2": { ...order, asset: "USDT" } } })],
    ])("skips when the live synthetic has %s", async (_, change) => {
      vi.spyOn(manteca, "getOfframp").mockResolvedValue(change(live()));

      await expect(expectSkip("expired")).resolves.toBe("expired");
    });

    it.each([
      ["releases its own claim", () => `${getAddress(proposal.address)}:${proposal.args.nonce}`, undefined],
      ["keeps the claim of another withdraw", () => "other", "other"],
    ])("%s when the synthetic expired after it", async (_, holder, kept) => {
      await claim("offramp-111", holder());
      vi.spyOn(manteca, "getOfframp").mockResolvedValue({
        ...live(),
        expireAt: new Date(Date.now() + 30_000).toISOString(),
      });

      await expect(expectSkip("expired")).resolves.toBe("expired");

      await expect(claimOf("offramp-111")).resolves.toBe(kept);
    });

    it("releases its own claim when the skip of an expired synthetic reverts once", async () => {
      await claim("offramp-111", `${getAddress(proposal.address)}:${proposal.args.nonce}`);
      vi.spyOn(manteca, "getOfframp").mockResolvedValue({
        ...live(),
        expireAt: new Date(Date.now() + 30_000).toISOString(),
      });
      const exaSend = keeper.exaSend.bind(keeper);
      let reverts = 1;
      vi.spyOn(keeper, "exaSend").mockImplementation((span, call, options) => {
        if (call.functionName !== "setProposalNonce" || !isAddressEqual(call.address, bobAccount) || reverts === 0) {
          return exaSend(span, call, options);
        }
        reverts -= 1;
        return Promise.reject(
          new ContractFunctionExecutionError(
            new ContractFunctionRevertedError({
              abi: [],
              functionName: "setProposalNonce",
              message: "execution reverted: skip",
            }),
            {
              abi: [],
              contractAddress: bobAccount,
              functionName: "setProposalNonce",
              args: [proposal.args.nonce + 1n],
            },
          ),
        );
      });
      const removals = waitForProposalRemovals([{ account: proposal.args.account, nonce: proposal.args.nonce }]);

      const [, removed] = await Promise.all([postOfframp(proposal), removals]);

      expect(removed).toStrictEqual([1]);
      await expect(claimOf("offramp-111")).resolves.toBeUndefined();
    });

    it("reports a failed release of its claim when the synthetic expired after it", async () => {
      await claim("offramp-111", `${getAddress(proposal.address)}:${proposal.args.nonce}`);
      vi.spyOn(manteca, "getOfframp").mockResolvedValue({
        ...live(),
        expireAt: new Date(Date.now() + 30_000).toISOString(),
      });
      const error = new Error("database down");
      vi.spyOn(database, "update").mockImplementationOnce(() => failing(error));

      await expect(expectSkip("expired", { captured: false })).resolves.toBe("expired");

      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        fingerprint: ["offramp-release"],
        contexts: { offramp: { account: bobAccount, synthetic: "offramp-111" } },
      });
      await expect(claimOf("offramp-111")).resolves.toBe(`${getAddress(proposal.address)}:${proposal.args.nonce}`);
    });

    it("checks the synthetic the proposal was quoted on", async () => {
      const getOfframp = vi
        .spyOn(manteca, "getOfframp")
        .mockImplementation((id) =>
          Promise.resolve(id === "offramp-111" ? { ...live(), status: "CANCELLED" } : { ...live(), externalId: id }),
        );

      await expect(expectSkip("expired")).resolves.toBe("expired");
      expect(getOfframp).toHaveBeenCalledExactlyOnceWith("offramp-111");
    });

    it("checks the newest quote answered before the proposal", async () => {
      await quote("offramp-456", 1);
      const getOfframp = vi
        .spyOn(manteca, "getOfframp")
        .mockImplementation((id) =>
          Promise.resolve({ ...live(), externalId: id, stages: { "2": { ...order, assetAmount: "5.00000000" } } }),
        );

      await expect(expectSkip("expired")).resolves.toBe("expired");
      expect(getOfframp).toHaveBeenCalledExactlyOnceWith("offramp-456");
    });

    it("checks the quote that expires last when an older one was stored later", async () => {
      await quote("offramp-456", 2, "bob", -1);
      const getOfframp = vi
        .spyOn(manteca, "getOfframp")
        .mockImplementation((id) => Promise.resolve({ ...live(), externalId: id }));
      const executions = waitForSuccessfulProposalExecutions([proposal.args.nonce]);

      const [, receipts] = await Promise.all([postOfframp(proposal), executions]);
      await drained(bobAccount, proposal.args.nonce);

      expect(hasExpectedTransfers(receipts, [{ receiver: deposit, amount: proposal.args.amount }])).toBe(true);
      expect(getOfframp).toHaveBeenCalledExactlyOnceWith("offramp-111");
    });

    it("checks the last synthetic among quotes that expire together", async () => {
      await quote("offramp-789", 1, "bob", 0);
      await quote("offramp-456", 2, "bob", 0);
      const getOfframp = vi
        .spyOn(manteca, "getOfframp")
        .mockImplementation((id) => Promise.resolve({ ...live(), externalId: id }));
      const executions = waitForSuccessfulProposalExecutions([proposal.args.nonce]);

      const [, receipts] = await Promise.all([postOfframp(proposal), executions]);
      await drained(bobAccount, proposal.args.nonce);

      expect(hasExpectedTransfers(receipts, [{ receiver: deposit, amount: proposal.args.amount }])).toBe(true);
      expect(getOfframp).toHaveBeenCalledExactlyOnceWith("offramp-789");
    });

    it.each([0, 1])("skips a withdraw proposed %i s before its quote", async (offset) => {
      const queued = Number(proposal.args.unlock) - deploy.proposalManager.delay[anvil.id];
      await database.delete(transactions).where(eq(transactions.id, "offramp-111"));
      await quote("offramp-456", queued + offset);
      const getOfframp = vi
        .spyOn(manteca, "getOfframp")
        .mockImplementation((id) => Promise.resolve({ ...live(), externalId: id }));

      await expect(expectSkip("unbound")).resolves.toBe("unbound");
      expect(getOfframp).not.toHaveBeenCalled();
    });

    it("executes a withdraw proposed after its quote", async () => {
      const queued = Number(proposal.args.unlock) - deploy.proposalManager.delay[anvil.id];
      await database.delete(transactions).where(eq(transactions.id, "offramp-111"));
      await quote("offramp-111", queued - 1);
      const getOfframp = vi.spyOn(manteca, "getOfframp").mockResolvedValue(live());
      const executions = waitForSuccessfulProposalExecutions([proposal.args.nonce]);

      const [, receipts] = await Promise.all([postOfframp(proposal), executions]);
      await drained(bobAccount, proposal.args.nonce);

      expect(hasExpectedTransfers(receipts, [{ receiver: deposit, amount: proposal.args.amount }])).toBe(true);
      expect(getOfframp).toHaveBeenCalledExactlyOnceWith("offramp-111");
    });

    it("retries when the quote read fails", async () => {
      const error = new Error("database down");
      vi.spyOn(database, "select").mockImplementationOnce(() => failing(error));
      vi.spyOn(manteca, "getOfframp").mockImplementation(() => Promise.resolve(live()));
      const executions = waitForSuccessfulProposalExecutions([proposal.args.nonce]);

      const [, receipts] = await Promise.all([postOfframp(proposal), executions]);
      await drained(bobAccount, proposal.args.nonce);

      expect(hasExpectedTransfers(receipts, [{ receiver: deposit, amount: proposal.args.amount }])).toBe(true);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        level: "warning",
        fingerprint: ["offramp-check", "{{ default }}"],
      });
    }, 36_666);

    it("retries a failed quote read 30 minutes after the proposal and executes", async () => {
      vi.setSystemTime(new Date((Number(proposal.args.unlock) + 30 * 60) * 1000));
      const error = new Error("database down");
      vi.spyOn(database, "select").mockImplementationOnce(() => failing(error));
      vi.spyOn(manteca, "getOfframp").mockImplementation(() => Promise.resolve(live()));
      const executions = waitForSuccessfulProposalExecutions([proposal.args.nonce]);

      const [, receipts] = await Promise.all([postOfframp(proposal), executions]);
      await drained(bobAccount, proposal.args.nonce);

      expect(hasExpectedTransfers(receipts, [{ receiver: deposit, amount: proposal.args.amount }])).toBe(true);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        level: "warning",
        fingerprint: ["offramp-check", "{{ default }}"],
      });
    }, 36_666);

    it("skips when the claim fails 30 minutes after the proposal", async () => {
      vi.setSystemTime(new Date((Number(proposal.args.unlock) + 30 * 60) * 1000));
      const error = new Error("database down");
      vi.spyOn(database, "update").mockImplementationOnce(() => failing(error));
      const getOfframp = vi.spyOn(manteca, "getOfframp").mockResolvedValue(live());

      await expect(expectSkip("unavailable", { captured: false })).resolves.toBe("unavailable");

      expect(getOfframp).toHaveBeenCalledExactlyOnceWith("offramp-111");
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        level: "warning",
        fingerprint: ["offramp-check", "{{ default }}"],
      });
    });

    it("does not notify nor release its claim when the nonce was already consumed", async () => {
      await claim("offramp-111", `${getAddress(proposal.address)}:${proposal.args.nonce}`);
      vi.spyOn(manteca, "getOfframp").mockResolvedValue(null);
      const exaSend = keeper.exaSend.bind(keeper);
      vi.spyOn(keeper, "exaSend").mockImplementation((span, call, options) =>
        call.functionName === "setProposalNonce"
          ? exaSend(span, call, options).then(() => exaSend(span, call, options))
          : exaSend(span, call, options),
      );
      const removals = waitForProposalRemovals([{ account: proposal.args.account, nonce: proposal.args.nonce }]);

      const [, removed] = await Promise.all([postOfframp(proposal), removals]);

      expect(removed).toStrictEqual([1]);
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      await expect(claimOf("offramp-111")).resolves.toBe(`${getAddress(proposal.address)}:${proposal.args.nonce}`);
    });

    it("executes against the quote answered before the proposal when a newer one follows", async () => {
      await quote("offramp-456", Number(proposal.args.unlock));
      const getOfframp = vi
        .spyOn(manteca, "getOfframp")
        .mockImplementation((id) => Promise.resolve({ ...live(), externalId: id }));
      const executions = waitForSuccessfulProposalExecutions([proposal.args.nonce]);

      const [, receipts] = await Promise.all([postOfframp(proposal), executions]);
      await drained(bobAccount, proposal.args.nonce);

      expect(hasExpectedTransfers(receipts, [{ receiver: deposit, amount: proposal.args.amount }])).toBe(true);
      expect(getOfframp).toHaveBeenCalledExactlyOnceWith("offramp-111");
      await expect(claimOf("offramp-456")).resolves.toBeUndefined();
    });

    it("skips a second withdraw bound to the same synthetic", async () => {
      vi.spyOn(manteca, "getOfframp").mockImplementation(() => Promise.resolve(live()));
      const [later] = await getLogs([await proposeWithdraw(3_000_000n, deposit)]);
      if (!later) throw new Error("missing proposal");
      await anvilClient.mine({ blocks: 1, interval: deploy.proposalManager.delay[anvil.id] });
      vi.setSystemTime(new Date(Number(later.args.unlock + 10n) * 1000));
      const spans = recordSpans();
      const executions = waitForSuccessfulProposalExecutions([proposal.args.nonce]);

      const [, receipts] = await Promise.all([postOfframp(proposal, later), executions]);
      await drained(bobAccount, proposal.args.nonce);
      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length === 1, 26_666);

      expect(hasExpectedTransfers(receipts, [{ receiver: deposit, amount: proposal.args.amount }])).toBe(true);
      expect(sendPushNotificationMock.mock.calls.map(([{ headings }]) => headings)).toStrictEqual([
        t("Withdraw canceled"),
      ]);
      expect(
        spans()
          .filter(({ attributes }) => attributes["sentry.op"] === "offramp.check")
          .map(({ attributes }) => attributes["offramp.outcome"]),
      ).toStrictEqual(["ok", "claimed"]);
      await expect(
        publicClient.readContract({
          address: proposal.address,
          abi: proposalManagerAbi,
          functionName: "nonces",
          args: [bobAccount],
        }),
      ).resolves.toBe(later.args.nonce + 1n);
      await expect(claimOf("offramp-111")).resolves.toBe(`${getAddress(proposal.address)}:${proposal.args.nonce}`);
    }, 36_666);

    it("releases the claim when the execution reverts", async () => {
      vi.spyOn(manteca, "getOfframp").mockResolvedValue(live());
      const exaSend = keeper.exaSend.bind(keeper);
      vi.spyOn(keeper, "exaSend").mockImplementation((span, call, options) =>
        call.functionName === "executeProposal" && isAddressEqual(call.address, bobAccount)
          ? Promise.reject(
              new ContractFunctionExecutionError(
                new ContractFunctionRevertedError({
                  abi: [],
                  functionName: "executeProposal",
                  message: "execution reverted: offramp release",
                }),
                { abi: [], contractAddress: bobAccount, functionName: "executeProposal", args: [proposal.args.nonce] },
              ),
            )
          : exaSend(span, call, options),
      );
      const removals = waitForProposalRemovals([{ account: proposal.args.account, nonce: proposal.args.nonce }]);

      const [, removed] = await Promise.all([postOfframp(proposal), removals]);

      expect(removed).toStrictEqual([1]);
      await expect(
        publicClient.readContract({
          address: proposal.address,
          abi: proposalManagerAbi,
          functionName: "nonces",
          args: [bobAccount],
        }),
      ).resolves.toBe(proposal.args.nonce + 1n);
      await expect(claimOf("offramp-111")).resolves.toBeUndefined();
    });

    it("keeps the claim when the reverted execution's nonce was already consumed", async () => {
      vi.spyOn(manteca, "getOfframp").mockResolvedValue(live());
      const exaSend = keeper.exaSend.bind(keeper);
      vi.spyOn(keeper, "exaSend").mockImplementation((span, call, options) => {
        if (!isAddressEqual(call.address, bobAccount)) return exaSend(span, call, options);
        if (call.functionName === "executeProposal") {
          return Promise.reject(
            new ContractFunctionExecutionError(
              new ContractFunctionRevertedError({
                abi: [],
                functionName: "executeProposal",
                message: "execution reverted: offramp consumed",
              }),
              { abi: [], contractAddress: bobAccount, functionName: "executeProposal", args: [proposal.args.nonce] },
            ),
          );
        }
        return call.functionName === "setProposalNonce"
          ? exaSend(span, call, options).then(() => exaSend(span, call, options))
          : exaSend(span, call, options);
      });
      const removals = waitForProposalRemovals([{ account: proposal.args.account, nonce: proposal.args.nonce }]);

      const [, removed] = await Promise.all([postOfframp(proposal), removals]);

      expect(removed).toStrictEqual([1]);
      await expect(claimOf("offramp-111")).resolves.toBe(`${getAddress(proposal.address)}:${proposal.args.nonce}`);
    });

    it("executes a withdraw that already holds the synthetic", async () => {
      await claim("offramp-111", `${getAddress(proposal.address)}:${proposal.args.nonce}`);
      vi.spyOn(manteca, "getOfframp").mockResolvedValue(live());
      const executions = waitForSuccessfulProposalExecutions([proposal.args.nonce]);

      const [, receipts] = await Promise.all([postOfframp(proposal), executions]);
      await drained(bobAccount, proposal.args.nonce);

      expect(hasExpectedTransfers(receipts, [{ receiver: deposit, amount: proposal.args.amount }])).toBe(true);
    });

    it("skips withdraws to the deposit address of an expired quote in order", async () => {
      const getOfframp = vi.spyOn(manteca, "getOfframp").mockResolvedValue(null);
      const [later] = await getLogs([await proposeWithdraw(3_000_000n, deposit)]);
      if (!later) throw new Error("missing proposal");
      await anvilClient.mine({ blocks: 1, interval: deploy.proposalManager.delay[anvil.id] });
      vi.setSystemTime(new Date(Number(later.args.unlock + 10n) * 1000));
      const skipped = waitForProposalNonce(bobAccount, later.args.nonce);
      const sends = vi.mocked(keeper.exaSend);

      await Promise.all([postOfframp(later), skipped]);
      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length === 2, 26_666);

      expect(sends.mock.calls.map(([, call]) => [call.functionName, call.args?.[0]])).toStrictEqual([
        ["setProposalNonce", proposal.args.nonce + 1n],
        ["setProposalNonce", later.args.nonce + 1n],
      ]);
      expect(getOfframp.mock.calls).toStrictEqual([["offramp-111"], ["offramp-111"]]);
      expect(sendPushNotificationMock).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ userId: bobAccount, headings: t("Withdraw canceled") }),
      );
    }, 36_666);

    it("holds a proposal of an older manager until its own queue reaches it", async () => {
      const getOfframp = vi.spyOn(manteca, "getOfframp");
      const { account, manager, owner } = await releaseAccount();
      const receiver = padHex("0x69", { size: 20 });
      await keeper.exaSend(
        { name: "mint usdc", op: "exa.usdc" },
        {
          address: usdcAddress,
          abi: parseAbi(["function mint(address to, uint256 amount)"]),
          functionName: "mint",
          args: [account, proposal.args.amount * 2n],
        },
      );
      await keeper.exaSend(
        { name: "poke", op: "exa.poke" },
        { address: account, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
      );
      await anvilClient.setBalance({ address: owner.address, value: 10n ** 18n });
      const signer = createWalletClient({ chain, transport: http(), account: owner });
      const propose = (amount: bigint, to: Address) =>
        signer.writeContract({
          address: account,
          functionName: "execute",
          args: [
            account,
            0n,
            encodeFunctionData({
              abi: exaPluginAbi,
              functionName: "propose",
              args: [
                marketUSDCAddress,
                amount,
                ProposalType.Withdraw,
                encodeAbiParameters([{ type: "address" }], [to]),
              ],
            }),
          ],
          abi: upgradeableModularAccountAbi,
        });
      const [earlier, later] = await getLogs([
        await propose(1n, receiver),
        await propose(proposal.args.amount, deposit),
      ]);
      if (!earlier || !later) throw new Error("missing proposals");
      expect([earlier, later].map(({ address }) => getAddress(address))).toStrictEqual([manager, manager]);
      await anvilClient.mine({ blocks: 1, interval: deploy.proposalManager.delay[anvil.id] });
      vi.setSystemTime(new Date(Number(later.args.unlock + 10n) * 1000));
      getOfframp.mockResolvedValue({
        ...live(),
        userExternalId: account.slice(2),
        expireAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      });
      const reads = vi.spyOn(publicClient, "readContract");
      const zadd = spyZadd();
      const executions = waitForSuccessfulProposalExecutions([earlier.args.nonce, later.args.nonce]);
      const removals = waitForProposalRemovals([{ account, nonce: later.args.nonce }]);
      const spans = recordSpans();

      await postOfframp(later);
      await vi.waitUntil(() => scheduledFor(zadd, account).some(({ held }) => held === true), 26_666);
      await Promise.all([
        executions.then((receipts) =>
          expect(
            hasExpectedTransfers(receipts, [
              { receiver, amount: 1n },
              { receiver: deposit, amount: proposal.args.amount },
            ]),
          ).toBe(true),
        ),
        removals.then((removed) => expect(removed).toStrictEqual([1])),
      ]);
      await drained(account, later.args.nonce);

      expect(
        spans()
          .filter(({ attributes }) => attributes["sentry.op"] === "offramp.check")
          .map(({ attributes }) => attributes["offramp.outcome"]),
      ).toStrictEqual(["hold", "none", "ok"]);
      expect(
        reads.mock.calls
          .filter(
            ([{ args, functionName }]) =>
              (functionName === "nonces" ||
                functionName === "pendingProposals" ||
                functionName === "proposalManager") &&
              args?.[0] === account,
          )
          .map(([{ address, functionName }]) => [address, functionName])
          .slice(0, 4),
      ).toStrictEqual([
        [exaPreviewerAddress, "proposalManager"],
        [exaPreviewerAddress, "pendingProposals"],
        [exaPreviewerAddress, "proposalManager"],
        [manager, "nonces"],
      ]);
      expect(getOfframp).toHaveBeenCalledExactlyOnceWith("offramp-111");
    }, 66_666);

    it("ignores a proposal of a manager the account doesn't use", async () => {
      const getOfframp = vi.spyOn(manteca, "getOfframp").mockResolvedValue(live());
      const { managers } = await factoryEmitters();
      const manager = managers.find((address) => address !== undefined && !isAddressEqual(address, proposal.address));
      if (!manager) throw new Error("missing manager");
      const proposed = getAbiItem({ abi: proposalManagerAbi, name: "Proposed" });
      const zadd = spyZadd();
      const sends = vi.spyOn(keeper, "exaSend");

      expect(
        await postOfframp({
          address: manager,
          args: { ...proposal.args, nonce: 0n },
          data: proposal.data,
          topics: encodeEventTopics({
            abi: [proposed],
            args: { account: bobAccount, nonce: 0n, market: proposal.args.market },
          }) as typeof proposal.topics,
        }),
      ).toHaveProperty("status", 200);
      expect(scheduledFor(zadd, bobAccount)).toStrictEqual([]);
      expect(getOfframp).not.toHaveBeenCalled();
      expect(sends).not.toHaveBeenCalled();
    });

    it.each([
      ["an error", new Error("rpc down")],
      ["an rpc error", new HttpRequestError({ url: "https://rpc.test" })],
    ])(
      "retries when the account's manager read fails with %s",
      async (_, error) => {
        const getOfframp = vi.spyOn(manteca, "getOfframp");
        const { account, manager } = await releaseAccount();
        getOfframp.mockImplementation(() => Promise.resolve({ ...live(), userExternalId: account.slice(2) }));
        const { readContract } = publicClient;
        let failed = false;
        vi.spyOn(publicClient, "readContract").mockImplementation((parameters) => {
          if (failed || parameters.functionName !== "proposalManager" || !processing(account)) {
            return readContract(parameters);
          }
          failed = true;
          return Promise.reject(error);
        });
        const spans = recordSpans();
        const retried = waitForProposalRemovals([{ account, nonce: 0n }]);
        const zrem = vi.spyOn(Redis.prototype, "zrem");

        const [, retry] = await Promise.all([postOfframp(proposedBy(manager, account, 0n)), retried]);
        await vi.waitUntil(
          () => zrem.mock.calls.filter((args) => matchProposal(account, 0n).zrem(args)).length === 2,
          26_666,
        );

        expect(retry).toStrictEqual([1]);
        expect(
          spans()
            .filter(({ attributes }) => attributes["sentry.op"] === "offramp.check")
            .map(({ attributes }) => attributes["offramp.outcome"]),
        ).toStrictEqual(["retry", "ok"]);
        expect(captureException).toHaveBeenNthCalledWith(1, error, {
          level: "warning",
          fingerprint: ["offramp-check", "{{ default }}"],
        });
        expect(getOfframp).toHaveBeenCalledExactlyOnceWith("offramp-111");
        await consume();
      },
      36_666,
    );

    it("drops a proposal of a manager the account no longer uses", async () => {
      const getOfframp = vi.spyOn(manteca, "getOfframp").mockResolvedValue(live());
      const { factory, plugin, rotate, spare } = await legacyPlugin();
      const { account, manager } = await releaseAccount(
        publicClient
          .readContract({ address: plugin, abi: exaPluginAbi, functionName: "proposalManager" })
          .then((current) => ({ factory, manager: current })),
      );
      const number = Number(await publicClient.getBlockNumber({ cacheTime: 0 }));
      onTestFinished(async () => {
        await rotate(manager);
      });
      await rotate(spare);
      const spans = recordSpans();
      const removals = waitForProposalRemovals([{ account, nonce: 0n }]);
      const { address, args, data, topics } = proposedBy(manager, account, 0n);

      const [, removed] = await Promise.all([
        appClient.index.$post({
          ...withdrawProposal,
          json: {
            ...withdrawProposal.json,
            event: {
              ...withdrawProposal.json.event,
              data: {
                ...withdrawProposal.json.event.data,
                block: {
                  ...withdrawProposal.json.event.data.block,
                  number,
                  timestamp: Number(args.unlock) - deploy.proposalManager.delay[anvil.id],
                  logs: [{ topics, data, account: { address } }],
                },
              },
            },
          },
        }),
        removals,
      ]);

      expect(removed).toStrictEqual([1]);
      expect(
        spans()
          .filter(({ attributes }) => attributes["sentry.op"] === "offramp.check")
          .map(({ attributes }) => attributes["offramp.outcome"]),
      ).toStrictEqual(["unmanaged"]);
      expect(getOfframp).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      await expect(
        publicClient.readContract({
          address: manager,
          abi: proposalManagerAbi,
          functionName: "nonces",
          args: [account],
        }),
      ).resolves.toBe(0n);
      await consume();
    });

    it("skips without a live synthetic", async () => {
      vi.spyOn(manteca, "getOfframp").mockResolvedValue(null);

      await expect(expectSkip("expired")).resolves.toBe("expired");
    });

    it("skips a synthetic that does not parse without retrying", async () => {
      const error = new Error("unexpected manteca response", { cause: [{ type: "string", path: "externalId" }] });
      const getOfframp = vi.spyOn(manteca, "getOfframp").mockRejectedValue(error);

      await expect(expectSkip("expired", { captured: false })).resolves.toBe("expired");

      expect(getOfframp).toHaveBeenCalledOnce();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        level: "warning",
        fingerprint: ["offramp-check", "{{ default }}"],
      });
    });

    it("skips once the reads keep failing for 30 minutes", async () => {
      vi.setSystemTime(new Date((Number(proposal.args.unlock) + 30 * 60) * 1000));
      await claim("offramp-111", `${getAddress(proposal.address)}:${proposal.args.nonce}`);
      const getOfframp = vi.spyOn(manteca, "getOfframp").mockRejectedValue(new Error("manteca down"));

      await expect(expectSkip("unavailable", { captured: false })).resolves.toBe("unavailable");

      expect(getOfframp).toHaveBeenCalledOnce();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("manteca down"), {
        level: "warning",
        fingerprint: ["offramp-check", "{{ default }}"],
      });
      await expect(claimOf("offramp-111")).resolves.toBeUndefined();
    });

    it("retries a failed read and executes", async () => {
      const error = new Error("manteca down");
      const getOfframp = vi
        .spyOn(manteca, "getOfframp")
        .mockRejectedValueOnce(error)
        .mockImplementation(() => Promise.resolve(live()));
      const zadd = spyZadd();
      const executions = waitForSuccessfulProposalExecutions([proposal.args.nonce]);

      const [, receipts] = await Promise.all([postOfframp(proposal), executions]);
      await drained(bobAccount, proposal.args.nonce);

      expect(hasExpectedTransfers(receipts, [{ receiver: deposit, amount: proposal.args.amount }])).toBe(true);
      expect(getOfframp).toHaveBeenCalledTimes(2);
      expect(scheduledFor(zadd, bobAccount)).toHaveLength(1);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        level: "warning",
        fingerprint: ["offramp-check", "{{ default }}"],
      });
    }, 36_666);

    it("holds a later proposal and schedules the earlier ones", async () => {
      const getOfframp = vi
        .spyOn(manteca, "getOfframp")
        .mockImplementation((id) => Promise.resolve({ ...live(), externalId: id }));
      const [later] = await getLogs([await proposeWithdraw(3_000_000n, deposit)]);
      if (!later) throw new Error("missing proposal");
      await quote("offramp-456", Number(proposal.args.unlock) - deploy.proposalManager.delay[anvil.id]);
      await anvilClient.mine({ blocks: 1, interval: deploy.proposalManager.delay[anvil.id] });
      vi.setSystemTime(new Date(Number(later.args.unlock + 10n) * 1000));
      const zadd = spyZadd();
      const executions = waitForSuccessfulProposalExecutions([proposal.args.nonce, later.args.nonce]);

      const [, receipts] = await Promise.all([postOfframp(later), executions]);
      await drained(bobAccount, proposal.args.nonce);
      await drained(bobAccount, later.args.nonce);

      expect(
        hasExpectedTransfers(receipts, [
          { receiver: deposit, amount: proposal.args.amount },
          { receiver: deposit, amount: later.args.amount },
        ]),
      ).toBe(true);
      expect(getOfframp).toHaveBeenCalledTimes(2);
      expect(sendPushNotificationMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ headings: t("Withdraw canceled") }),
      );
      expect(
        scheduledFor(zadd, bobAccount).map(({ held, nonce, retryCount }) => [nonce, retryCount, held]),
      ).toStrictEqual([
        [later.args.nonce, 0, false],
        [proposal.args.nonce, 1, true],
        [later.args.nonce, 1, true],
      ]);
    }, 36_666);

    it("checks an earlier proposal that a later one schedules against its own quote", async () => {
      const getOfframp = vi
        .spyOn(manteca, "getOfframp")
        .mockImplementation((id) => Promise.resolve({ ...live(), externalId: id }));
      const [later] = await getLogs([await proposeWithdraw(3_000_000n, deposit)]);
      if (!later) throw new Error("missing proposal");
      await quote("offramp-456", Number(proposal.args.unlock) - deploy.proposalManager.delay[anvil.id]);
      await anvilClient.mine({ blocks: 1, interval: deploy.proposalManager.delay[anvil.id] });
      vi.setSystemTime(new Date(Number(later.args.unlock + 10n) * 1000));
      const executions = waitForSuccessfulProposalExecutions([proposal.args.nonce, later.args.nonce]);

      const [, receipts] = await Promise.all([postOfframp(later), executions]);
      await drained(bobAccount, proposal.args.nonce);
      await drained(bobAccount, later.args.nonce);

      expect(
        hasExpectedTransfers(receipts, [
          { receiver: deposit, amount: proposal.args.amount },
          { receiver: deposit, amount: later.args.amount },
        ]),
      ).toBe(true);
      expect(getOfframp.mock.calls).toStrictEqual([["offramp-111"], ["offramp-456"]]);
      await expect(claimOf("offramp-111")).resolves.toBe(`${getAddress(proposal.address)}:${proposal.args.nonce}`);
      await expect(claimOf("offramp-456")).resolves.toBe(`${getAddress(later.address)}:${later.args.nonce}`);
    }, 36_666);

    it("recovers the earlier proposals once per hold", async () => {
      vi.spyOn(manteca, "getOfframp").mockImplementation((id) => Promise.resolve({ ...live(), externalId: id }));
      const [later] = await getLogs([await proposeWithdraw(3_000_000n, deposit)]);
      if (!later) throw new Error("missing proposal");
      await quote("offramp-456", Number(proposal.args.unlock) - deploy.proposalManager.delay[anvil.id]);
      await anvilClient.mine({ blocks: 1, interval: deploy.proposalManager.delay[anvil.id] });
      vi.setSystemTime(new Date(Number(later.args.unlock + 10n) * 1000));
      const error = new Error("database down");
      const select = database.select.bind(database);
      let reads = 0;
      vi.spyOn(database, "select").mockImplementation(((...parameters: Parameters<typeof select>) => {
        reads += 1;
        return reads === 2 ? failing(error) : select(...parameters);
      }) as typeof select);
      const contractReads = vi.spyOn(publicClient, "readContract");
      const zadd = spyZadd();
      const executions = waitForSuccessfulProposalExecutions([proposal.args.nonce]);

      const [, receipts] = await Promise.all([postOfframp(later), executions]);
      await vi.waitUntil(
        async () =>
          (await publicClient.readContract({
            address: proposal.address,
            abi: proposalManagerAbi,
            functionName: "nonces",
            args: [bobAccount],
          })) > later.args.nonce,
        { timeout: 40_000, interval: 500 },
      );
      await drained(bobAccount, proposal.args.nonce);
      await drained(bobAccount, later.args.nonce);

      expect(hasExpectedTransfers(receipts, [{ receiver: deposit, amount: proposal.args.amount }])).toBe(true);
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        level: "warning",
        fingerprint: ["offramp-check", "{{ default }}"],
      });
      const messages = scheduledFor(zadd, bobAccount);
      const bobReads = contractReads.mock.calls
        .filter(([{ args }]) => args?.[0] === bobAccount)
        .map(([{ functionName }]) => functionName);
      const liquidityReads = bobReads.filter((functionName) => functionName === "exactly").length;
      expect(bobReads.filter((functionName) => functionName === "pendingProposals")).toHaveLength(
        messages.length + liquidityReads,
      );
      const holds = messages.filter(({ nonce }) => nonce === later.args.nonce);
      expect(holds.length).toBeGreaterThan(2);
      expect(holds.map(({ held, retryCount }) => [held, retryCount])).toStrictEqual(
        holds.map((_, index) => [index > 0, index]),
      );
      expect(
        messages.filter(({ nonce }) => nonce === proposal.args.nonce).map(({ held, retryCount }) => [held, retryCount]),
      ).toStrictEqual([
        [true, 1],
        [true, 2],
      ]);
    }, 96_666);

    it("recovers an earlier proposal whose execution failed 30 minutes after the held one", async () => {
      vi.spyOn(manteca, "getOfframp").mockImplementation((id) => Promise.resolve({ ...live(), externalId: id }));
      const [later] = await getLogs([await proposeWithdraw(3_000_000n, deposit)]);
      if (!later) throw new Error("missing proposal");
      await quote("offramp-456", Number(proposal.args.unlock) - deploy.proposalManager.delay[anvil.id]);
      await anvilClient.mine({ blocks: 1, interval: deploy.proposalManager.delay[anvil.id] });
      vi.setSystemTime(new Date(Number(later.args.unlock + 10n) * 1000));
      const error = new Error("rpc down");
      const exaSend = keeper.exaSend.bind(keeper);
      let failures = 1;
      const sends = vi.spyOn(keeper, "exaSend").mockImplementation((span, call, options) => {
        if (
          failures === 0 ||
          call.functionName !== "executeProposal" ||
          !isAddressEqual(call.address, bobAccount) ||
          call.args?.[0] !== proposal.args.nonce
        ) {
          return exaSend(span, call, options);
        }
        failures -= 1;
        vi.setSystemTime(new Date((Number(later.args.unlock) + 30 * 60) * 1000));
        return Promise.reject(error);
      });
      const reads = vi.spyOn(publicClient, "readContract");

      await postOfframp(later);
      await vi.waitUntil(
        async () =>
          (await publicClient.readContract({
            address: proposal.address,
            abi: proposalManagerAbi,
            functionName: "nonces",
            args: [bobAccount],
          })) > later.args.nonce,
        { timeout: 60_000, interval: 500 },
      );

      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(
        sends.mock.calls
          .filter(([, call]) => call.functionName === "executeProposal" && isAddressEqual(call.address, bobAccount))
          .map(([, call]) => call.args?.[0]),
      ).toStrictEqual([proposal.args.nonce, proposal.args.nonce, later.args.nonce]);
      expect(
        reads.mock.calls.filter(
          ([{ args, functionName }]) => functionName === "pendingProposals" && args?.[0] === bobAccount,
        ).length,
      ).toBeGreaterThan(1);
      expect(captureException).toHaveBeenCalledWith(error, expect.objectContaining({ level: "error" }));
    }, 96_666);

    it("leaves a consumed proposal to the queue", async () => {
      const getOfframp = vi.spyOn(manteca, "getOfframp").mockResolvedValue(live());
      await keeper.exaSend(
        { name: "exa.nonce", op: "exa.nonce" },
        {
          address: bobAccount,
          functionName: "setProposalNonce",
          args: [proposal.args.nonce + 1n],
          abi: [...exaPluginAbi, ...upgradeableModularAccountAbi, ...proposalManagerAbi],
        },
      );
      const removals = waitForProposalRemovals([{ account: proposal.args.account, nonce: proposal.args.nonce }]);

      const [, removed] = await Promise.all([postOfframp(proposal), removals]);

      expect(removed).toStrictEqual([1]);
      expect(getOfframp).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
    });

    it("checks only withdraws with a receiver", async () => {
      const nonce = proposal.args.nonce + 1000n;
      const proposed = getAbiItem({ abi: proposalManagerAbi, name: "Proposed" });
      const withdraw = {
        ...proposal,
        topics: encodeEventTopics({
          abi: [proposed],
          args: { account: bobAccount, nonce, market: marketUSDCAddress },
        }) as [Hex, ...Hex[]],
        data: encodeAbiParameters(
          proposed.inputs.filter(({ indexed }) => !indexed),
          [ProposalType.Withdraw, 1n, "0x", proposal.args.unlock],
        ),
      };
      const { estimateContractGas } = publicClient;
      vi.spyOn(publicClient, "estimateContractGas").mockImplementation((parameters) => {
        if (
          parameters.functionName !== "executeProposal" ||
          parameters.args?.[0] !== nonce ||
          !isAddressEqual(parameters.address, bobAccount)
        ) {
          return estimateContractGas(parameters);
        }
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- returns error
        throw getContractError(
          new RawContractError({ data: encodeErrorResult({ abi: proposalManagerAbi, errorName: "NoProposal" }) }),
          { abi: proposalManagerAbi, address: bobAccount, functionName: "executeProposal", args: [nonce] },
        );
      });
      vi.spyOn(manteca, "getOfframp").mockResolvedValue(live());
      const spans = recordSpans();
      const removals = waitForProposalRemovals([
        { account: proposal.args.account, nonce: proposal.args.nonce },
        { account: bobAccount, nonce },
      ]);

      const { 1: removed } = await Promise.all([postOfframp(proposal, withdraw), removals]);
      await drained(bobAccount, proposal.args.nonce);

      expect(removed).toStrictEqual([1, 1]);
      expect(
        spans()
          .filter(({ attributes }) => attributes["sentry.op"] === "offramp.check")
          .map(({ attributes }) => attributes["offramp.outcome"]),
      ).toStrictEqual(["ok", "none"]);
    });

    it.each([
      ["a redeem", marketUSDCAddress, ProposalType.Redeem],
      ["a weth withdraw", marketWETHAddress, ProposalType.Withdraw],
    ] as const)("skips %s to the deposit address without reading manteca", async (_, market, type) => {
      const getOfframp = vi.spyOn(manteca, "getOfframp").mockResolvedValue(live());
      const nonce = proposal.args.nonce + 1n;
      const nonceSkip = waitForProposalNonce(bobAccount, nonce);
      const removals = waitForProposalRemovals([
        { account: proposal.args.account, nonce: proposal.args.nonce },
        { account: bobAccount, nonce },
      ]);
      await postOfframp(proposal);
      await drained(bobAccount, proposal.args.nonce);
      const [skipped] = await getLogs([await proposeWithdraw(69n, deposit, market, type)]);
      if (!skipped) throw new Error("missing proposal");
      await anvilClient.mine({ blocks: 1, interval: deploy.proposalManager.delay[anvil.id] });
      vi.setSystemTime(new Date(Number(skipped.args.unlock + 10n) * 1000));

      const { 2: removed } = await Promise.all([postOfframp(skipped), nonceSkip, removals]);
      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length === 1, 26_666);

      expect(skipped.args.nonce).toBe(nonce);
      expect(removed).toStrictEqual([1, 1]);
      expect(getOfframp).toHaveBeenCalledOnce();
      expect(sendPushNotificationMock).toHaveBeenLastCalledWith({
        userId: bobAccount,
        headings: t("Withdraw canceled"),
        contents: t("Your funds stayed in your account."),
        idempotencyKey: v5(
          `https://exact.ly/proposal/${chain.id}/${getAddress(proposal.address)}/${skipped.args.account}/${skipped.args.nonce}/skip`,
          v5.URL,
        ),
      });
    });

    it("executes other proposals without reading the deposit address", async () => {
      const nonce = proposal.args.nonce + 1000n;
      const proposed = getAbiItem({ abi: proposalManagerAbi, name: "Proposed" });
      const repay = {
        ...proposal,
        topics: encodeEventTopics({
          abi: [proposed],
          args: { account: bobAccount, nonce, market: marketUSDCAddress },
        }) as [Hex, ...Hex[]],
        data: encodeAbiParameters(
          proposed.inputs.filter(({ indexed }) => !indexed),
          [
            ProposalType.RepayAtMaturity,
            1n,
            encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [1n, 1n]),
            proposal.args.unlock,
          ],
        ),
      };
      const { estimateContractGas } = publicClient;
      vi.spyOn(publicClient, "estimateContractGas").mockImplementation((parameters) => {
        if (
          parameters.functionName !== "executeProposal" ||
          parameters.args?.[0] !== nonce ||
          !isAddressEqual(parameters.address, bobAccount)
        ) {
          return estimateContractGas(parameters);
        }
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- returns error
        throw getContractError(
          new RawContractError({ data: encodeErrorResult({ abi: proposalManagerAbi, errorName: "NoProposal" }) }),
          { abi: proposalManagerAbi, address: bobAccount, functionName: "executeProposal", args: [nonce] },
        );
      });
      const select = vi.spyOn(database, "select");
      const getOfframp = vi.spyOn(manteca, "getOfframp").mockResolvedValue(live());
      const removals = waitForProposalRemovals([
        { account: proposal.args.account, nonce: proposal.args.nonce },
        { account: bobAccount, nonce },
      ]);

      const { 1: removed } = await Promise.all([postOfframp(proposal, repay), removals]);
      await drained(bobAccount, proposal.args.nonce);

      expect(removed).toStrictEqual([1, 1]);
      expect(select).toHaveBeenCalledOnce();
      expect(getOfframp).toHaveBeenCalledOnce();
    });

    it("executes against the quote next to a bridge offramp", async () => {
      quoted.push("tr_bridge");
      await database.insert(transactions).values({
        id: "tr_bridge",
        credentialId: "bob",
        hashes: [],
        payload: { type: "offramp", provider: "bridge", status: "COMPLETED", currency: "USD", amount: 3 },
      });
      const getOfframp = vi.spyOn(manteca, "getOfframp").mockResolvedValue(live());
      const zadd = spyZadd();
      const executions = waitForSuccessfulProposalExecutions([proposal.args.nonce]);
      const removals = waitForProposalRemovals([{ account: proposal.args.account, nonce: proposal.args.nonce }]);

      const [, receipts, removed] = await Promise.all([postOfframp(proposal), executions, removals]);
      await drained(bobAccount, proposal.args.nonce);

      expect(hasExpectedTransfers(receipts, [{ receiver: deposit, amount: proposal.args.amount }])).toBe(true);
      expect(removed).toStrictEqual([1]);
      expect(getOfframp).toHaveBeenCalledExactlyOnceWith("offramp-111");
      expect(zadd.mock.calls.filter(([key]) => key === "proposals")).toHaveLength(1);
      expect(captureException).not.toHaveBeenCalled();
      await expect(claimOf("offramp-111")).resolves.toBe(`${getAddress(proposal.address)}:${proposal.args.nonce}`);
      await expect(
        database.query.transactions.findFirst({
          columns: { hashes: true, payload: true },
          where: eq(transactions.id, "tr_bridge"),
        }),
      ).resolves.toStrictEqual({
        hashes: [],
        payload: { type: "offramp", provider: "bridge", status: "COMPLETED", currency: "USD", amount: 3 },
      });
    });

    it("executes a withdraw to another receiver without reading manteca", async () => {
      await database
        .update(transactions)
        .set({ payload: { type: "offramp", address: getAddress(padHex("0xfee", { size: 20 })), at: 0, expireAt: 0 } })
        .where(eq(transactions.id, "offramp-111"));
      const getOfframp = vi.spyOn(manteca, "getOfframp");
      const executions = waitForSuccessfulProposalExecutions([proposal.args.nonce]);
      const removals = waitForProposalRemovals([{ account: proposal.args.account, nonce: proposal.args.nonce }]);

      const [, receipts, removed] = await Promise.all([postOfframp(proposal), executions, removals]);
      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length === 1, 26_666);

      expect(hasExpectedTransfers(receipts, [{ receiver: deposit, amount: proposal.args.amount }])).toBe(true);
      expect(removed).toStrictEqual([1]);
      expect(getOfframp).not.toHaveBeenCalled();
    });

    function consume() {
      return keeper.exaSend(
        { name: "exa.nonce", op: "exa.nonce" },
        {
          address: bobAccount,
          functionName: "setProposalNonce",
          args: [proposal.args.nonce + 1n],
          abi: [...exaPluginAbi, ...upgradeableModularAccountAbi, ...proposalManagerAbi],
        },
      );
    }

    async function releaseAccount(
      release: Promise<{ factory: Address; manager: Address }> = factoryEmitters().then(({ managers }) => {
        const index = managers.findIndex(
          (address) => address !== undefined && !isAddressEqual(address, proposal.address),
        );
        const factory = [...factories.versions, ...factories.legacy][index];
        const manager = managers[index];
        if (!factory || !manager) throw new Error("missing release factory");
        return { factory, manager };
      }),
    ) {
      const { factory, manager } = await release;
      const owner = privateKeyToAccount(generatePrivateKey());
      const account = deriveAddress(factory, { x: padHex(owner.address), y: zeroHash });
      await keeper.exaSend(
        { name: "create account", op: "exa.account" },
        {
          address: factory,
          abi: exaAccountFactoryAbi,
          functionName: "createAccount",
          args: [0n, [{ x: hexToBigInt(owner.address), y: 0n }]],
        },
      );
      await database.insert(credentials).values({
        id: account,
        publicKey: new Uint8Array(hexToBytes(owner.address)),
        account,
        factory,
      });
      await database.delete(transactions).where(eq(transactions.id, "offramp-111"));
      await quote("offramp-111", 0, account);
      return { account, factory, manager, owner };
    }

    function proposedBy(manager: Address, account: Address, nonce: bigint) {
      return {
        address: manager,
        args: { ...proposal.args, account, nonce },
        data: proposal.data,
        topics: encodeEventTopics({
          abi: [getAbiItem({ abi: proposalManagerAbi, name: "Proposed" })],
          args: { account, nonce, market: proposal.args.market },
        }) as typeof proposal.topics,
      };
    }

    function quote(id: string, at: number, credentialId = "bob", expireAt = at) {
      quoted.push(id);
      return database
        .insert(transactions)
        .values({ id, credentialId, hashes: [], payload: { type: "offramp", address: deposit, at, expireAt } });
    }

    const order = { stageType: "ORDER", side: "SELL", asset: "USDC", against: "ARS", assetAmount: "3.00000000" };

    function live(): InferOutput<typeof OfframpSynthetic> {
      return {
        externalId: "offramp-111",
        userExternalId: bobAccount.slice(2),
        status: "ACTIVE",
        details: {},
        expireAt: new Date(Date.now() + 5 * 60_000).toISOString(),
        stages: { "1": { stageType: "DEPOSIT" }, "2": order },
      };
    }

    async function postOfframp(
      ...withdraws: [
        Pick<typeof proposal, "address" | "args" | "data" | "topics">,
        ...{ address: Address; data: Hex; topics: [Hex, ...Hex[]] }[],
      ]
    ) {
      return appClient.index.$post({
        ...withdrawProposal,
        json: {
          ...withdrawProposal.json,
          event: {
            ...withdrawProposal.json.event,
            data: {
              ...withdrawProposal.json.event.data,
              block: {
                ...withdrawProposal.json.event.data.block,
                number: Number(await publicClient.getBlockNumber({ cacheTime: 0 })),
                timestamp: Number(withdraws[0].args.unlock) - deploy.proposalManager.delay[anvil.id],
                logs: withdraws.map(({ topics, data, address }) => ({ topics, data, account: { address } })),
              },
            },
          },
        },
      });
    }

    async function expectSkip(outcome: "claimed" | "expired" | "unavailable" | "unbound", { captured = true } = {}) {
      const spans = recordSpans();
      const nonceSkip = waitForProposalNonce(proposal.args.account, proposal.args.nonce);
      const removals = waitForProposalRemovals([{ account: proposal.args.account, nonce: proposal.args.nonce }]);

      const { 2: removed } = await Promise.all([postOfframp(proposal), nonceSkip, removals]);
      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length === 1, 26_666);

      expect(removed).toStrictEqual([1]);
      expect(vi.mocked(keeper.exaSend).mock.calls.map(([, call]) => call.functionName)).not.toContain(
        "executeProposal",
      );
      await expect(
        publicClient.readContract({
          address: proposal.address,
          abi: proposalManagerAbi,
          functionName: "nonces",
          args: [bobAccount],
        }),
      ).resolves.toBe(proposal.args.nonce + 1n);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: bobAccount,
        headings: t("Withdraw canceled"),
        contents: t("Your funds stayed in your account."),
        idempotencyKey: v5(
          `https://exact.ly/proposal/${chain.id}/${getAddress(proposal.address)}/${proposal.args.account}/${proposal.args.nonce}/skip`,
          v5.URL,
        ),
      });
      if (captured) expect(captureException).not.toHaveBeenCalled();
      return spans().find(({ attributes }) => attributes["sentry.op"] === "offramp.check")?.attributes[
        "offramp.outcome"
      ];
    }
  });

  describe("with reverting proposals", () => {
    beforeEach(async () => {
      const hash = await proposeWithdraw(maxUint256, padHex("0x69", { size: 20 }));
      proposals = await getLogs([hash]);
      await anvilClient.mine({ blocks: 1, interval: deploy.proposalManager.delay[anvil.id] });
      const unlock = proposals[0]?.args.unlock ?? 0n;
      vi.setSystemTime(new Date(Number(unlock + 10n) * 1000));
    });

    afterEach(() => vi.useRealTimers());

    it("increments nonce", async () => {
      const revert = proposals[0]!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
      const nonceSkip = waitForProposalNonce(revert.args.account, revert.args.nonce);
      const proposalRemovals = waitForProposalRemovals([{ account: revert.args.account, nonce: revert.args.nonce }]);

      const [removals] = await Promise.all([
        proposalRemovals,
        appClient.index.$post({
          ...withdrawProposal,
          json: {
            ...withdrawProposal.json,
            event: {
              ...withdrawProposal.json.event,
              data: {
                ...withdrawProposal.json.event.data,
                block: {
                  ...withdrawProposal.json.event.data.block,
                  logs: [{ topics: revert.topics, data: revert.data, account: { address: revert.address } }],
                },
              },
            },
          },
        }),
        nonceSkip,
      ]);

      expect(removals).toStrictEqual([1]);
      await expect(
        publicClient.readContract({
          address: revert.address,
          abi: proposalManagerAbi,
          functionName: "nonces",
          args: [bobAccount],
        }),
      ).resolves.toBe(revert.args.nonce + 1n);
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ name: "ContractFunctionExecutionError", functionName: "executeProposal" }),
        expect.objectContaining({ level: "warning", fingerprint: ["{{ default }}", "execution reverted"] }),
      );
    });

    it("handles NonceTooLow as success in outer catch", async () => {
      const setUser = await spyScopeSetUser();
      const proposal = proposals[0]!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
      const match = matchProposal(proposal.args.account, proposal.args.nonce);
      const errorAbi = [{ type: "error", name: "NonceTooLow", inputs: [] }] as const;
      const removals = waitForRemovals([match]);
      vi.spyOn(publicClient, "estimateContractGas").mockImplementationOnce(() => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- returns error
        throw getContractError(
          new RawContractError({ data: encodeErrorResult({ abi: errorAbi, errorName: "NonceTooLow" }) }),
          { abi: errorAbi, address: bobAccount, functionName: "executeProposal", args: [proposal.args.nonce] },
        );
      });

      await appClient.index.$post({
        ...withdrawProposal,
        json: {
          ...withdrawProposal.json,
          event: {
            ...withdrawProposal.json.event,
            data: {
              ...withdrawProposal.json.event.data,
              block: {
                ...withdrawProposal.json.event.data.block,
                logs: [{ topics: proposal.topics, data: proposal.data, account: { address: proposal.address } }],
              },
            },
          },
        },
      });

      expect(await removals).toStrictEqual([1]);

      expect(vi.mocked(captureException).mock.calls.filter((call) => match.capture(call))).toEqual([]);
      expect(setUser).toHaveBeenCalledWith({ id: bobAccount });
    });

    it("handles NoProposal as success in outer catch", async () => {
      const proposal = proposals[0]!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
      const match = matchProposal(proposal.args.account, proposal.args.nonce);
      const removals = waitForRemovals([match]);
      vi.spyOn(publicClient, "estimateContractGas").mockImplementationOnce(() => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- returns error
        throw getContractError(
          new RawContractError({ data: encodeErrorResult({ abi: proposalManagerAbi, errorName: "NoProposal" }) }),
          {
            abi: proposalManagerAbi,
            address: bobAccount,
            functionName: "executeProposal",
            args: [proposal.args.nonce],
          },
        );
      });

      await appClient.index.$post({
        ...withdrawProposal,
        json: {
          ...withdrawProposal.json,
          event: {
            ...withdrawProposal.json.event,
            data: {
              ...withdrawProposal.json.event.data,
              block: {
                ...withdrawProposal.json.event.data.block,
                logs: [{ topics: proposal.topics, data: proposal.data, account: { address: proposal.address } }],
              },
            },
          },
        },
      });

      expect(await removals).toStrictEqual([1]);

      expect(vi.mocked(captureException).mock.calls.filter((call) => match.capture(call))).toEqual([]);
    });

    it.each([
      { pending: true, lagging: true, name: "the pending unlock when the node lags" },
      { pending: true, lagging: false, name: "the next block" },
      { pending: false, lagging: false, name: "the next block without a pending proposal" },
    ])("requeues Timelocked proposals at $name without nonce skipping", async ({ pending, lagging }) => {
      const setUser = await spyScopeSetUser();
      const proposal = proposals[0]!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
      const match = matchProposal(proposal.args.account, proposal.args.nonce);
      const { estimateContractGas, getBlock: readBlock, readContract } = publicClient;
      const getBlock = vi.spyOn(publicClient, "getBlock");
      if (lagging) {
        getBlock.mockImplementationOnce(readBlock).mockImplementationOnce(async (parameters) => ({
          ...(await readBlock(parameters)),
          timestamp: proposal.args.unlock - 1n,
        }));
      }
      if (!pending) {
        vi.spyOn(publicClient, "readContract").mockImplementation((parameters) =>
          parameters.functionName === "pendingProposals" && parameters.args?.[0] === proposal.args.account
            ? Promise.resolve([])
            : readContract(parameters),
        );
      }
      const add: (key: string, score: number, member: string) => Promise<number> = redis.zadd.bind(redis);
      const zadd = vi.spyOn<{ zadd: typeof add }, "zadd">(Redis.prototype, "zadd");
      const removals = waitForRemovals([match]);
      if (vi.isMockFunction(keeper.exaSend)) throw new Error("unexpected keeper exaSend mock");
      const exaSend = keeper.exaSend.bind(keeper);
      const exaSendSpy = vi
        .spyOn(keeper, "exaSend")
        .mockImplementation((span, call, options) => exaSend(span, call, options));
      vi.spyOn(publicClient, "estimateContractGas").mockImplementation((params) => {
        if (params.functionName !== "executeProposal") return estimateContractGas(params);
        zadd.mockImplementationOnce(async (...args) => {
          await add(...args);
          return add(...args);
        });
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- returns error
        throw getContractError(
          new RawContractError({ data: encodeErrorResult({ abi: proposalManagerAbi, errorName: "Timelocked" }) }),
          { ...params, abi: proposalManagerAbi, args: [proposal.args.nonce] },
        );
      });

      await appClient.index.$post({
        ...withdrawProposal,
        json: {
          ...withdrawProposal.json,
          event: {
            ...withdrawProposal.json.event,
            data: {
              ...withdrawProposal.json.event.data,
              block: {
                ...withdrawProposal.json.event.data.block,
                logs: [{ topics: proposal.topics, data: proposal.data, account: { address: proposal.address } }],
              },
            },
          },
        },
      });

      expect(await removals).toStrictEqual([1]);
      const queued = zadd.mock.calls.find(([key, , message]) => {
        if (key !== "proposals" || typeof message !== "string") return false;
        const proposalPayload = deserialize(message);
        if (typeof proposalPayload !== "object" || proposalPayload === null) return false;
        return (
          "account" in proposalPayload &&
          proposalPayload.account === proposal.args.account &&
          "nonce" in proposalPayload &&
          proposalPayload.nonce === proposal.args.nonce &&
          "retryCount" in proposalPayload &&
          proposalPayload.retryCount === 1
        );
      });
      if (!queued || typeof queued[2] !== "string") throw new Error("missing requeued proposal");
      const payload = deserialize(queued[2]);
      if (
        typeof payload !== "object" ||
        payload === null ||
        !("unlock" in payload) ||
        typeof payload.unlock !== "bigint"
      ) {
        throw new Error("missing requeued proposal");
      }
      expect(await redis.zrem("proposals", queued[2])).toBe(1);
      const head = getBlock.mock.settledResults[1];
      expect(payload.unlock).toBe(
        lagging ? proposal.args.unlock : head?.type === "fulfilled" ? head.value.timestamp + 1n : undefined,
      );
      expect(vi.mocked(captureException).mock.calls.filter((call) => match.capture(call))).toStrictEqual([]);
      expect(exaSendSpy.mock.calls.some(([, call]) => call.functionName === "setProposalNonce")).toBe(false);
      expect(getBlock).toHaveBeenCalledTimes(2);
      expect(setUser).toHaveBeenCalledWith({ id: bobAccount });
    });

    it("fingerprints outer catch by reason", async () => {
      const setUser = await spyScopeSetUser();
      const proposal = proposals[0]!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
      const match = matchProposal(proposal.args.account, proposal.args.nonce);
      const estimateContractGas = vi.spyOn(publicClient, "estimateContractGas");
      vi.mocked(continueTrace).mockImplementationOnce(() => {
        throw new ContractFunctionExecutionError(
          new ContractFunctionRevertedError({
            abi: [],
            functionName: "executeProposal",
            message: "execution reverted: proposal outer reason fallback",
          }),
          { abi: [], contractAddress: bobAccount, functionName: "executeProposal", args: [proposal.args.nonce] },
        );
      });

      await appClient.index.$post({
        ...withdrawProposal,
        json: {
          ...withdrawProposal.json,
          event: {
            ...withdrawProposal.json.event,
            data: {
              ...withdrawProposal.json.event.data,
              block: {
                ...withdrawProposal.json.event.data.block,
                logs: [{ topics: proposal.topics, data: proposal.data, account: { address: proposal.address } }],
              },
            },
          },
        },
      });

      await vi.waitUntil(
        () =>
          vi
            .mocked(captureException)
            .mock.calls.some(
              ([error, hint]) =>
                match.capture([error, hint]) &&
                typeof hint === "object" &&
                "fingerprint" in hint &&
                Array.isArray(hint.fingerprint) &&
                hint.fingerprint.includes("execution reverted: proposal outer reason fallback"),
            ),
        26_666,
      );

      const proposalCaptureCalls = vi.mocked(captureException).mock.calls.filter((call) => match.capture(call));
      const captureExceptionFingerprints = proposalCaptureCalls.flatMap(([, hint]) =>
        typeof hint === "object" && "fingerprint" in hint && Array.isArray(hint.fingerprint) ? [hint.fingerprint] : [],
      );

      expect(estimateContractGas).not.toHaveBeenCalledWith(
        expect.objectContaining({ functionName: "executeProposal", args: [proposal.args.nonce] }),
      );
      expect(captureExceptionFingerprints).toEqual([
        ["{{ default }}", "execution reverted: proposal outer reason fallback"],
      ]);
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ name: "ContractFunctionExecutionError", functionName: "executeProposal" }),
        expect.objectContaining({
          level: "error",
          fingerprint: ["{{ default }}", "execution reverted: proposal outer reason fallback"],
        }),
      );
      expect(setUser).toHaveBeenCalledWith({ id: bobAccount });
    });

    it("fingerprints outer catch by signature", async () => {
      const proposal = proposals[0]!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
      const match = matchProposal(proposal.args.account, proposal.args.nonce);
      const estimateContractGas = vi.spyOn(publicClient, "estimateContractGas");
      vi.mocked(continueTrace).mockImplementationOnce(() => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- returns error
        throw getContractError(new RawContractError({ data: "0x12345678" }), {
          abi: [],
          address: bobAccount,
          functionName: "executeProposal",
          args: [proposal.args.nonce],
        });
      });

      await appClient.index.$post({
        ...withdrawProposal,
        json: {
          ...withdrawProposal.json,
          event: {
            ...withdrawProposal.json.event,
            data: {
              ...withdrawProposal.json.event.data,
              block: {
                ...withdrawProposal.json.event.data.block,
                logs: [{ topics: proposal.topics, data: proposal.data, account: { address: proposal.address } }],
              },
            },
          },
        },
      });

      await vi.waitUntil(
        () =>
          vi
            .mocked(captureException)
            .mock.calls.some(
              ([error, hint]) =>
                match.capture([error, hint]) &&
                typeof hint === "object" &&
                "fingerprint" in hint &&
                Array.isArray(hint.fingerprint) &&
                hint.fingerprint.includes("0x12345678"),
            ),
        26_666,
      );

      const proposalCaptureCalls = vi.mocked(captureException).mock.calls.filter((call) => match.capture(call));
      const captureExceptionFingerprints = proposalCaptureCalls.flatMap(([, hint]) =>
        typeof hint === "object" && "fingerprint" in hint && Array.isArray(hint.fingerprint) ? [hint.fingerprint] : [],
      );

      expect(estimateContractGas).not.toHaveBeenCalledWith(
        expect.objectContaining({ functionName: "executeProposal", args: [proposal.args.nonce] }),
      );
      expect(captureExceptionFingerprints).toEqual([["{{ default }}", "0x12345678"]]);
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ name: "ContractFunctionExecutionError", functionName: "executeProposal" }),
        expect.objectContaining({ level: "error", fingerprint: ["{{ default }}", "0x12345678"] }),
      );
    });

    it("fingerprints outer catch as unknown contract revert", async () => {
      const proposal = proposals[0]!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
      const match = matchProposal(proposal.args.account, proposal.args.nonce);
      const estimateContractGas = vi.spyOn(publicClient, "estimateContractGas");
      vi.mocked(continueTrace).mockImplementationOnce(() => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- returns error
        throw getContractError(new RawContractError({ data: "0x" }), {
          abi: [],
          address: bobAccount,
          functionName: "executeProposal",
          args: [proposal.args.nonce],
        });
      });

      await appClient.index.$post({
        ...withdrawProposal,
        json: {
          ...withdrawProposal.json,
          event: {
            ...withdrawProposal.json.event,
            data: {
              ...withdrawProposal.json.event.data,
              block: {
                ...withdrawProposal.json.event.data.block,
                logs: [{ topics: proposal.topics, data: proposal.data, account: { address: proposal.address } }],
              },
            },
          },
        },
      });

      await vi.waitUntil(
        () =>
          vi
            .mocked(captureException)
            .mock.calls.some(
              ([error, hint]) =>
                match.capture([error, hint]) &&
                typeof hint === "object" &&
                "fingerprint" in hint &&
                Array.isArray(hint.fingerprint) &&
                hint.fingerprint.includes("unknown"),
            ),
        26_666,
      );

      const proposalCaptureCalls = vi.mocked(captureException).mock.calls.filter((call) => match.capture(call));
      const captureExceptionFingerprints = proposalCaptureCalls.flatMap(([, hint]) =>
        typeof hint === "object" && "fingerprint" in hint && Array.isArray(hint.fingerprint) ? [hint.fingerprint] : [],
      );

      expect(estimateContractGas).not.toHaveBeenCalledWith(
        expect.objectContaining({ functionName: "executeProposal", args: [proposal.args.nonce] }),
      );
      expect(captureExceptionFingerprints).toEqual([["{{ default }}", "unknown"]]);
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ name: "ContractFunctionExecutionError", functionName: "executeProposal" }),
        expect.objectContaining({ level: "error", fingerprint: ["{{ default }}", "unknown"] }),
      );
    });

    it("fingerprints outer catch as unknown", async () => {
      const proposal = proposals[0]!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
      const estimateContractGas = vi.spyOn(publicClient, "estimateContractGas");
      const error = new Error("nonce reset failed");
      vi.mocked(continueTrace).mockImplementationOnce(() => {
        throw error;
      });

      await appClient.index.$post({
        ...withdrawProposal,
        json: {
          ...withdrawProposal.json,
          event: {
            ...withdrawProposal.json.event,
            data: {
              ...withdrawProposal.json.event.data,
              block: {
                ...withdrawProposal.json.event.data.block,
                logs: [{ topics: proposal.topics, data: proposal.data, account: { address: proposal.address } }],
              },
            },
          },
        },
      });

      await vi.waitUntil(
        () =>
          vi
            .mocked(captureException)
            .mock.calls.some(
              ([captured, hint]) =>
                captured === error &&
                typeof hint === "object" &&
                "fingerprint" in hint &&
                Array.isArray(hint.fingerprint) &&
                hint.fingerprint.includes("unknown"),
            ),
        26_666,
      );

      const proposalCaptureCalls = vi.mocked(captureException).mock.calls.filter(([captured]) => captured === error);
      const captureExceptionFingerprints = proposalCaptureCalls.flatMap(([, hint]) =>
        typeof hint === "object" && "fingerprint" in hint && Array.isArray(hint.fingerprint) ? [hint.fingerprint] : [],
      );

      expect(estimateContractGas).not.toHaveBeenCalledWith(
        expect.objectContaining({ functionName: "executeProposal", args: [proposal.args.nonce] }),
      );
      expect(captureExceptionFingerprints).toEqual([["{{ default }}", "unknown"]]);
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: "nonce reset failed" }),
        expect.objectContaining({ level: "error", fingerprint: ["{{ default }}", "unknown"] }),
      );
    });

    it("handles recovery NonceTooLow as success", async () => {
      const proposal = proposals[0]!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
      const match = matchProposal(proposal.args.account, proposal.args.nonce);
      const errorAbi = [{ type: "error", name: "NonceTooLow", inputs: [] }] as const;
      const removals = waitForRemovals([match]);
      vi.spyOn(publicClient, "estimateContractGas")
        .mockImplementationOnce(() => {
          // eslint-disable-next-line @typescript-eslint/only-throw-error -- returns error
          throw getContractError(new RawContractError({ data: "0x" }), {
            abi: [],
            address: bobAccount,
            functionName: "executeProposal",
            args: [proposal.args.nonce],
          });
        })
        .mockImplementationOnce(() => {
          // eslint-disable-next-line @typescript-eslint/only-throw-error -- returns error
          throw getContractError(
            new RawContractError({ data: encodeErrorResult({ abi: errorAbi, errorName: "NonceTooLow" }) }),
            {
              abi: errorAbi,
              address: bobAccount,
              functionName: "setProposalNonce",
              args: [proposal.args.nonce + 1n],
            },
          );
        });

      await appClient.index.$post({
        ...withdrawProposal,
        json: {
          ...withdrawProposal.json,
          event: {
            ...withdrawProposal.json.event,
            data: {
              ...withdrawProposal.json.event.data,
              block: {
                ...withdrawProposal.json.event.data.block,
                logs: [{ topics: proposal.topics, data: proposal.data, account: { address: proposal.address } }],
              },
            },
          },
        },
      });

      expect(await removals).toStrictEqual([1]);

      const recoveryCapture = vi
        .mocked(captureException)
        .mock.calls.find(
          ([error, hint]) =>
            match.capture([error, hint]) &&
            error instanceof Error &&
            "functionName" in error &&
            error.functionName === "setProposalNonce" &&
            typeof hint === "object" &&
            "contexts" in hint,
        );

      expect(recoveryCapture).toBeUndefined();
      expect(refresh).toHaveBeenCalledExactlyOnceWith(database, redis, proposal.args.account, [chain.id]);
    });
  });

  describe("with wrapped error", () => {
    beforeEach(async () => {
      const hash = await proposeWithdraw(3_000_000n, padHex("0x69", { size: 20 }));
      proposals = await getLogs([hash]);
      await anvilClient.mine({ blocks: 1, interval: deploy.proposalManager.delay[anvil.id] });
      const unlock = proposals[0]?.args.unlock ?? 0n;
      vi.setSystemTime(new Date(Number(unlock + 10n) * 1000));
    });

    afterEach(() => vi.useRealTimers());

    it("fingerprints with inner selector", async () => {
      const proposal = proposals[0]!; // eslint-disable-line @typescript-eslint/no-non-null-assertion

      vi.spyOn(publicClient, "estimateContractGas").mockImplementationOnce(() => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- returns error
        throw getContractError(
          new RawContractError({
            data: encodeErrorResult({
              abi: wrappedErrorAbi,
              errorName: "WrappedError",
              args: [zeroAddress, "0x931997cf", "0x", "0x"],
            }),
          }),
          { abi: wrappedErrorAbi, address: bobAccount, functionName: "executeProposal", args: [proposal.args.nonce] },
        );
      });

      const waitForTransactionReceipt = vi.spyOn(publicClient, "waitForTransactionReceipt");

      await appClient.index.$post({
        ...withdrawProposal,
        json: {
          ...withdrawProposal.json,
          event: {
            ...withdrawProposal.json.event,
            data: {
              ...withdrawProposal.json.event.data,
              block: {
                ...withdrawProposal.json.event.data.block,
                logs: [{ topics: proposal.topics, data: proposal.data, account: { address: proposal.address } }],
              },
            },
          },
        },
      });

      await vi.waitUntil(
        () => waitForTransactionReceipt.mock.settledResults.some(({ type }) => type !== "incomplete"),
        26_666,
      );

      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ name: "ContractFunctionExecutionError" }),
        expect.objectContaining({ level: "warning", fingerprint: ["{{ default }}", "WrappedError", "0x931997cf"] }),
      );
    });

    it("fingerprints zero data errors", async () => {
      const proposal = proposals[0]!; // eslint-disable-line @typescript-eslint/no-non-null-assertion

      vi.spyOn(publicClient, "estimateContractGas").mockImplementationOnce(() => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- returns error
        throw getContractError(new RawContractError({ data: "0x" }), {
          abi: [],
          address: bobAccount,
          functionName: "executeProposal",
          args: [proposal.args.nonce],
        });
      });

      const waitForTransactionReceipt = vi.spyOn(publicClient, "waitForTransactionReceipt");

      await appClient.index.$post({
        ...withdrawProposal,
        json: {
          ...withdrawProposal.json,
          event: {
            ...withdrawProposal.json.event,
            data: {
              ...withdrawProposal.json.event.data,
              block: {
                ...withdrawProposal.json.event.data.block,
                logs: [{ topics: proposal.topics, data: proposal.data, account: { address: proposal.address } }],
              },
            },
          },
        },
      });

      await vi.waitUntil(
        () => waitForTransactionReceipt.mock.settledResults.some(({ type }) => type !== "incomplete"),
        26_666,
      );

      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ name: "ContractFunctionExecutionError" }),
        expect.objectContaining({ level: "warning", fingerprint: ["{{ default }}", "unknown"] }),
      );
    });

    it("fingerprints non-contract errors", async () => {
      const proposal = proposals[0]!; // eslint-disable-line @typescript-eslint/no-non-null-assertion

      vi.spyOn(publicClient, "estimateContractGas").mockImplementationOnce(() => {
        throw new Error("test");
      });

      await appClient.index.$post({
        ...withdrawProposal,
        json: {
          ...withdrawProposal.json,
          event: {
            ...withdrawProposal.json.event,
            data: {
              ...withdrawProposal.json.event.data,
              block: {
                ...withdrawProposal.json.event.data.block,
                logs: [{ topics: proposal.topics, data: proposal.data, account: { address: proposal.address } }],
              },
            },
          },
        },
      });

      await vi.waitUntil(
        () =>
          vi
            .mocked(captureException)
            .mock.calls.some(
              ([error, context]) =>
                error instanceof Error &&
                error.message === "test" &&
                typeof context === "object" &&
                "fingerprint" in context,
            ),
        26_666,
      );

      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: "test" }),
        expect.objectContaining({ level: "error", fingerprint: ["{{ default }}", "unknown"] }),
      );
    });

    it("fingerprints unknown signatures", async () => {
      const proposal = proposals[0]!; // eslint-disable-line @typescript-eslint/no-non-null-assertion

      vi.spyOn(publicClient, "estimateContractGas").mockImplementationOnce(() => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- returns error
        throw getContractError(new RawContractError({ data: "0x12345678" }), {
          abi: [],
          address: bobAccount,
          functionName: "executeProposal",
          args: [proposal.args.nonce],
        });
      });

      const waitForTransactionReceipt = vi.spyOn(publicClient, "waitForTransactionReceipt");

      await appClient.index.$post({
        ...withdrawProposal,
        json: {
          ...withdrawProposal.json,
          event: {
            ...withdrawProposal.json.event,
            data: {
              ...withdrawProposal.json.event.data,
              block: {
                ...withdrawProposal.json.event.data.block,
                logs: [{ topics: proposal.topics, data: proposal.data, account: { address: proposal.address } }],
              },
            },
          },
        },
      });

      await vi.waitUntil(
        () => waitForTransactionReceipt.mock.settledResults.some(({ type }) => type !== "incomplete"),
        26_666,
      );

      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ name: "ContractFunctionExecutionError" }),
        expect.objectContaining({ level: "warning", fingerprint: ["{{ default }}", "0x12345678"] }),
      );
    });
  });

  describe.todo("with none proposal", () => {
    beforeEach(async () => {
      const hash = await execute(
        encodeFunctionData({
          abi: exaPluginAbi,
          functionName: "propose",
          args: [marketUSDCAddress, 1n, ProposalType.None, "0x"],
        }),
      );
      proposals = await getLogs([hash]);
      await anvilClient.mine({ blocks: 1, interval: deploy.proposalManager.delay[anvil.id] });
      const unlock = proposals[0]?.args.unlock ?? 0n;
      vi.setSystemTime(new Date(Number(unlock + 10n) * 1000));
    });

    it("increments nonce", async () => {
      const none = proposals[0]!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
      const waitForTransactionReceipt = vi.spyOn(publicClient, "waitForTransactionReceipt");
      await Promise.all([
        appClient.index.$post({
          ...withdrawProposal,
          json: {
            ...withdrawProposal.json,
            event: {
              ...withdrawProposal.json.event,
              data: {
                ...withdrawProposal.json.event.data,
                block: {
                  ...withdrawProposal.json.event.data.block,
                  logs: [{ topics: none.topics, data: none.data, account: { address: none.address } }],
                },
              },
            },
          },
        }),
        vi.waitUntil(
          () => waitForTransactionReceipt.mock.settledResults.some(({ type }) => type !== "incomplete"),
          6666,
        ),
      ]);

      await expect(
        publicClient.readContract({
          address: none.address,
          abi: proposalManagerAbi,
          functionName: "nonces",
          args: [bobAccount],
        }),
      ).resolves.toBe(none.args.nonce + 1n);
    });
  });

  describe("with idle proposals", () => {
    beforeEach(async () => {
      const hash = await bob.writeContract({
        address: bobAccount,
        functionName: "executeBatch",
        args: [
          [4000n, 5000n, 6000n, 7000n, 8000n, 9000n].map((value) => ({
            target: bobAccount,
            value: 0n,
            data: encodeFunctionData({
              abi: exaPluginAbi,
              functionName: "propose",
              args: [
                marketUSDCAddress,
                value,
                ProposalType.Withdraw,
                encodeAbiParameters([{ type: "address" }], [padHex("0x69", { size: 20 })]),
              ],
            }),
          })),
        ],
        abi: upgradeableModularAccountAbi,
        gas: 6_666_666n,
      });
      proposals = await getLogs([hash]);
      await anvilClient.mine({ blocks: 1, interval: deploy.proposalManager.delay[anvil.id] });
      const maxUnlock = proposals.reduce((max, proposal) => {
        if (proposal.args.unlock > max) return proposal.args.unlock;
        return max;
      }, 0n);
      const block = await anvilClient.getBlock();
      if (block.timestamp <= maxUnlock) {
        await anvilClient.mine({ blocks: 1, interval: Number(maxUnlock - block.timestamp + 1n) });
      }
      vi.setSystemTime(new Date(Number(maxUnlock + 10n) * 1000));
    });

    afterEach(() => vi.useRealTimers());

    it("executes idle proposals and captures NotNext warning", async () => {
      const setUser = await spyScopeSetUser();
      const idle = proposals[1]!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
      const withdraw = proposals[3]!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
      const another = proposals[4]!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
      const pending = proposals[5]!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
      const match = matchProposal(another.args.account, another.args.nonce);
      const expected = [
        {
          receiver: getAddress(decodeWithdraw(withdraw.args.data)),
          amount: withdraw.args.amount,
        },
        {
          receiver: getAddress(decodeWithdraw(idle.args.data)),
          amount: idle.args.amount,
        },
      ];
      const notNextAbi = [{ type: "error", name: "NotNext", inputs: [] }] as const;
      const { estimateContractGas } = publicClient;
      let injected = false;
      vi.spyOn(publicClient, "estimateContractGas").mockImplementation((params) => {
        if (
          !injected &&
          params.functionName === "executeProposal" &&
          params.args?.length === 1 &&
          params.args[0] === another.args.nonce
        ) {
          injected = true;
          // eslint-disable-next-line @typescript-eslint/only-throw-error -- returns error
          throw getContractError(
            new RawContractError({ data: encodeErrorResult({ abi: notNextAbi, errorName: "NotNext" }) }),
            { abi: notNextAbi, address: bobAccount, functionName: "executeProposal", args: [another.args.nonce] },
          );
        }
        return estimateContractGas(params);
      });

      const proposalExecutions = waitForSuccessfulProposalExecutions([
        withdraw.args.nonce,
        idle.args.nonce,
        another.args.nonce,
      ]);
      const notNextCapture = vi.waitUntil(
        () =>
          vi
            .mocked(captureException)
            .mock.calls.filter((call) => match.capture(call))
            .some(
              ([, hint]) =>
                typeof hint === "object" &&
                "fingerprint" in hint &&
                Array.isArray(hint.fingerprint) &&
                hint.fingerprint[1] === "NotNext",
            ),
        26_666,
      );

      const [response, receipts] = await Promise.all([
        appClient.index.$post({
          ...withdrawProposal,
          json: {
            ...withdrawProposal.json,
            event: {
              ...withdrawProposal.json.event,
              data: {
                ...withdrawProposal.json.event.data,
                block: {
                  ...withdrawProposal.json.event.data.block,
                  logs: [
                    { topics: withdraw.topics, data: withdraw.data, account: { address: withdraw.address } },
                    { topics: another.topics, data: another.data, account: { address: another.address } },
                  ],
                },
              },
            },
          },
        }),
        proposalExecutions,
        notNextCapture,
      ]);

      expect(response.status).toBe(200);
      expect(hasExpectedTransfers(receipts, expected)).toBe(true);
      expect(setUser).toHaveBeenCalledWith({ id: bobAccount });
      const proposalCaptureCalls = vi.mocked(captureException).mock.calls.filter((call) => match.capture(call));
      expect(proposalCaptureCalls).toContainEqual([
        expect.objectContaining({ name: "ContractFunctionExecutionError", functionName: "executeProposal" }),
        expect.objectContaining({ level: "warning", fingerprint: ["{{ default }}", "NotNext"] }),
      ]);
      await expect(
        publicClient.readContract({
          address: exaPreviewerAddress,
          abi: exaPreviewerAbi,
          functionName: "pendingProposals",
          args: [bobAccount],
        }),
      ).resolves.toStrictEqual([
        {
          nonce: pending.args.nonce,
          unlock: pending.args.unlock,
          proposal: {
            amount: pending.args.amount,
            market: pending.args.market,
            timestamp: pending.args.unlock - BigInt(deploy.proposalManager.delay[anvil.id]),
            proposalType: pending.args.proposalType,
            data: pending.args.data,
          },
        },
      ]);
    });
  });
});

describe("legacy withdraw", () => {
  const withdrawUnlock = 1000n;
  const owner = privateKeyToAccount(generatePrivateKey());
  const withdrawAccount = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.address), y: zeroHash });
  const withdrawMarket = getAddress(padHex("0xbeef", { size: 20 }));
  const withdrawReceiver = getAddress(padHex("0xcafe", { size: 20 }));
  const { estimateContractGas, readContract } = publicClient;

  beforeAll(async () => {
    await keeper.exaSend(
      { name: "create account", op: "exa.account" },
      {
        address: exaAccountFactoryAddress,
        abi: exaAccountFactoryAbi,
        functionName: "createAccount",
        args: [0n, [{ x: hexToBigInt(owner.address), y: 0n }]],
      },
    );
    await database.insert(credentials).values({
      id: "legacy-withdraw",
      publicKey: new Uint8Array(hexToBytes(owner.address)),
      account: withdrawAccount,
      factory: exaAccountFactoryAddress,
    });
  });

  function legacyPayload(amount: bigint, account: Address = withdrawAccount, emitter: Address = exaPluginAddress) {
    return {
      query: { chain: String(chain.id) },
      header: {},
      json: {
        type: "GRAPHQL" as const,
        event: {
          data: {
            block: {
              number: 1,
              timestamp: Number(withdrawUnlock),
              logs: [
                {
                  topics: [
                    "0x0c652a21d96e4efed065c3ef5961e4be681be99b95dd55126669ae9be95767e0",
                    encodeAbiParameters([{ type: "address" }], [account]),
                    encodeAbiParameters([{ type: "address" }], [withdrawMarket]),
                    encodeAbiParameters([{ type: "address" }], [withdrawReceiver]),
                  ] as [Hex, ...Hex[]],
                  data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [amount, withdrawUnlock]),
                  account: { address: emitter },
                },
              ],
            },
          },
        },
      },
    };
  }

  it("ignores withdrawals emitted by an untrusted contract", async () => {
    const zadd = spyZadd();

    const response = await appClient.index.$post(legacyPayload(1_500_000n, withdrawAccount, zeroAddress));

    expect(response.status).toBe(200);
    expect(
      zadd.mock.calls.filter(([key, , member]) => key === "withdraw" && member.includes(withdrawAccount)),
    ).toStrictEqual([]);
  });

  it("ignores withdrawals emitted by an installed plugin that no factory ships", async () => {
    if (!mockPluginAddress) throw new Error("missing mock plugin");
    const stranger = createWalletClient({
      chain,
      transport: http(),
      account: privateKeyToAccount(generatePrivateKey()),
    });
    const holder = deriveAddress(exaAccountFactoryAddress, { x: padHex(stranger.account.address), y: zeroHash });
    await Promise.all([
      anvilClient.setBalance({ address: stranger.account.address, value: 10n ** 24n }),
      database.insert(credentials).values({
        id: "legacy-withdraw-stranger",
        publicKey: new Uint8Array(hexToBytes(stranger.account.address)),
        account: holder,
        factory: exaAccountFactoryAddress,
      }),
    ]);
    await anvilClient.waitForTransactionReceipt({
      hash: await stranger.writeContract({
        address: exaAccountFactoryAddress,
        abi: exaAccountFactoryAbi,
        functionName: "createAccount",
        args: [0n, [{ x: hexToBigInt(stranger.account.address), y: 0n }]],
      }),
    });
    await anvilClient.waitForTransactionReceipt({
      hash: await stranger.writeContract({
        address: holder,
        abi: upgradeableModularAccountAbi,
        functionName: "executeBatch",
        args: [
          [
            {
              target: holder,
              value: 0n,
              data: encodeFunctionData({
                abi: upgradeableModularAccountAbi,
                functionName: "installPlugin",
                args: [
                  mockPluginAddress,
                  keccak256(
                    encodeAbiParameters(getAbiItem({ abi: exaPluginAbi, name: "pluginManifest" }).outputs, [
                      await publicClient.readContract({
                        address: mockPluginAddress,
                        abi: exaPluginAbi,
                        functionName: "pluginManifest",
                      }),
                    ]),
                  ),
                  "0x",
                  [],
                ],
              }),
            },
          ],
        ],
      }),
    });
    const zadd = spyZadd();
    const setAttribute = vi.fn();
    vi.mocked(getActiveSpan).mockReturnValue({ setAttribute } as unknown as ReturnType<typeof getActiveSpan>);
    onTestFinished(() => {
      vi.mocked(getActiveSpan).mockReset();
    });

    expect(
      await publicClient.readContract({
        address: holder,
        abi: upgradeableModularAccountAbi,
        functionName: "getInstalledPlugins",
      }),
    ).toContain(mockPluginAddress);
    expect(await appClient.index.$post(legacyPayload(1_550_000n, holder, mockPluginAddress))).toHaveProperty(
      "status",
      200,
    );
    expect(zadd.mock.calls.filter(([key, , member]) => key === "withdraw" && member.includes(holder))).toStrictEqual(
      [],
    );
    expect(setAttribute).toHaveBeenCalledWith("exa.untrusted", [mockPluginAddress]);
  });

  it("ignores withdrawals from an undeployed account", async () => {
    spyZadd();

    const signer = privateKeyToAccount(generatePrivateKey());
    const undeployed = deriveAddress(exaAccountFactoryAddress, { x: padHex(signer.address), y: zeroHash });
    await database.insert(credentials).values({
      id: "legacy-withdraw-undeployed",
      publicKey: new Uint8Array(hexToBytes(signer.address)),
      account: undeployed,
      factory: exaAccountFactoryAddress,
    });

    expect(await appClient.index.$post(legacyPayload(1_600_000n, undeployed))).toHaveProperty("status", 200);
    expect(
      vi
        .mocked(Redis.prototype)
        .zadd.mock.calls.filter(([key, , member]) => key === "withdraw" && member.includes(undeployed)),
    ).toStrictEqual([]);
  });

  it("ignores withdrawals from an account whose plugins read reverts", async () => {
    vi.spyOn(publicClient, "readContract").mockImplementation((parameters) =>
      parameters.functionName === "getInstalledPlugins" && parameters.address === withdrawAccount
        ? Promise.reject(revertError("getInstalledPlugins"))
        : readContract(parameters),
    );
    spyZadd();

    expect(await appClient.index.$post(legacyPayload(1_650_000n))).toHaveProperty("status", 200);
    expect(
      vi
        .mocked(Redis.prototype)
        .zadd.mock.calls.filter(([key, , member]) => key === "withdraw" && member.includes(withdrawAccount)),
    ).toStrictEqual([]);
  });

  it("fails when the account's plugins can't be read", async () => {
    const error = new Error("rpc unavailable");
    vi.spyOn(publicClient, "readContract").mockImplementation((parameters) =>
      parameters.functionName === "getInstalledPlugins" && parameters.address === withdrawAccount
        ? Promise.reject(error)
        : readContract(parameters),
    );
    spyZadd();

    expect(await appClient.index.$post(legacyPayload(1_750_000n))).toHaveProperty("status", 500);
    expect(
      vi
        .mocked(Redis.prototype)
        .zadd.mock.calls.filter(([key, , member]) => key === "withdraw" && member.includes(withdrawAccount)),
    ).toStrictEqual([]);
    expect(vi.mocked(captureException).mock.calls.filter(([captured]) => captured === error)).toStrictEqual([]);
  });

  it("ignores proposals from unknown accounts", async () => {
    const unknownAccount = getAddress(padHex("0xbad", { size: 20 }));
    const proposed = getAbiItem({ abi: proposalManagerAbi, name: "Proposed" });
    const setAttribute = vi.fn();
    vi.mocked(getActiveSpan).mockReturnValue({ setAttribute } as unknown as ReturnType<typeof getActiveSpan>);
    onTestFinished(() => {
      vi.mocked(getActiveSpan).mockReset();
    });
    const payload = legacyPayload(1n, unknownAccount);
    payload.json.event.data.block.logs.push({
      topics: encodeEventTopics({
        abi: [proposed],
        args: { account: unknownAccount, nonce: 0n, market: withdrawMarket },
      }) as [Hex, ...Hex[]],
      data: encodeAbiParameters(
        proposed.inputs.filter(({ indexed }) => !indexed),
        [ProposalType.Withdraw, 1n, encodeAbiParameters([{ type: "address" }], [unknownAccount]), 1n],
      ),
      account: { address: exaPluginAddress },
    });

    const response = await appClient.index.$post(payload);

    expect(response.status).toBe(200);
    const queued = [...(await redis.zrange("proposals", 0, -1)), ...(await redis.zrange("withdraw", 0, -1))];
    expect(queued.map((message) => deserialize<{ account: string }>(message).account)).not.toContain(unknownAccount);
    expect(setAttribute).toHaveBeenCalledWith("exa.unknown", [unknownAccount]);
    expect(vi.mocked(captureException).mock.calls.filter((call) => inspect(call).includes(unknownAccount))).toEqual([]);
    expect(sendPushNotificationMock).not.toHaveBeenCalledWith(expect.objectContaining({ userId: unknownAccount }));
  });

  async function createFactoryAccount(signer = privateKeyToAccount(generatePrivateKey())) {
    const account = deriveAddress(exaAccountFactoryAddress, { x: padHex(signer.address), y: zeroHash });
    await keeper.exaSend(
      { name: "create account", op: "exa.account" },
      {
        address: exaAccountFactoryAddress,
        abi: exaAccountFactoryAbi,
        functionName: "createAccount",
        args: [0n, [{ x: hexToBigInt(signer.address), y: 0n }]],
      },
    );
    return account;
  }

  async function payloadAtHead(amount: bigint, account: Address) {
    const payload = legacyPayload(amount, account);
    payload.json.event.data.block.number = Number(await publicClient.getBlockNumber({ cacheTime: 0 }));
    return payload;
  }

  async function proposedAtHead(account: Address) {
    const payload = await payloadAtHead(1n, withdrawAccount);
    payload.json.event.data.block.logs = [await proposedLog(account)];
    return payload;
  }

  async function proposedLog(account: Address) {
    const proposed = getAbiItem({ abi: proposalManagerAbi, name: "Proposed" });
    return {
      topics: encodeEventTopics({
        abi: [proposed],
        args: { account, nonce: 0n, market: withdrawMarket },
      }) as [Hex, ...Hex[]],
      data: encodeAbiParameters(
        proposed.inputs.filter(({ indexed }) => !indexed),
        [ProposalType.Withdraw, 1n, encodeAbiParameters([{ type: "address" }], [account]), 1n],
      ),
      account: {
        address: await publicClient.readContract({
          address: exaPluginAddress,
          abi: exaPluginAbi,
          functionName: "proposalManager",
        }),
      },
    };
  }

  it("schedules proposals from factory accounts without credentials", async () => {
    const account = await createFactoryAccount();
    const payload = await payloadAtHead(1n, account);
    payload.json.event.data.block.logs = [await proposedLog(account)];
    const zadd = spyZadd();
    const setAttribute = spySetAttribute();

    const response = await appClient.index.$post(payload);

    expect(response.status).toBe(200);
    expect(zadd.mock.calls.filter((call) => call[0] === "proposals" && call[2].includes(account))).toHaveLength(1);
    expect(setAttribute).not.toHaveBeenCalledWith("exa.unknown", expect.anything());
    expect(capturedFor(account)).toEqual([]);
  });

  it("schedules proposals of a factory account named by a foreign nonce log before it was deployed", async () => {
    const signer = privateKeyToAccount(generatePrivateKey());
    const account = deriveAddress(exaAccountFactoryAddress, { x: padHex(signer.address), y: zeroHash });
    const nonce = await payloadAtHead(1n, withdrawAccount);
    nonce.json.event.data.block.logs = [
      {
        topics: encodeEventTopics({
          abi: proposalManagerAbi,
          eventName: "ProposalNonceSet",
          args: { account, nonce: 1n, executed: true },
        }) as [Hex, ...Hex[]],
        data: "0x",
        account: { address: padHex("0xbad", { size: 20 }) },
      },
    ];
    expect(await appClient.index.$post(nonce)).toHaveProperty("status", 200);
    await createFactoryAccount(signer);
    const zadd = spyZadd();

    expect(await appClient.index.$post(await proposedAtHead(account))).toHaveProperty("status", 200);
    expect(zadd.mock.calls.filter((call) => call[0] === "proposals" && call[2].includes(account))).toHaveLength(1);
  });

  it.each([
    ["the webhook block", true],
    ["the latest block when the webhook has no block number", false],
  ])("reads the proposal manager at %s", async (_, numbered) => {
    const account = await createFactoryAccount();
    const payload = await proposedAtHead(account);
    const { number, ...block } = payload.json.event.data.block;
    vi.spyOn(publicClient, "readContract");
    const zadd = spyZadd();

    await expect(
      appClient.index
        .$post({
          ...payload,
          json: {
            ...payload.json,
            event: {
              ...payload.json.event,
              data: { ...payload.json.event.data, block: { ...block, ...(numbered && { number }) } },
            },
          },
        })
        .then(({ status }) => status),
    ).resolves.toBe(200);
    expect(zadd.mock.calls.filter((call) => call[0] === "proposals" && call[2].includes(account))).toHaveLength(1);
    expect(
      vi
        .mocked(publicClient.readContract)
        .mock.calls.filter(([{ functionName, args }]) => functionName === "proposalManager" && args?.[0] === account)
        .map(([{ blockNumber, stateOverride }]) => [blockNumber, stateOverride]),
    ).toStrictEqual([
      numbered
        ? [
            BigInt(number),
            [{ address: exaPreviewerAddress, code: await publicClient.getCode({ address: exaPreviewerAddress }) }],
          ]
        : [undefined, undefined],
    ]);
  });

  it("schedules proposals of a spare proposal manager", async () => {
    const { factory, plugin, rotate, spare: manager } = await legacyPlugin();
    const previous = await publicClient.readContract({
      address: plugin,
      abi: exaPluginAbi,
      functionName: "proposalManager",
    });
    onTestFinished(async () => {
      await rotate(previous);
    });
    await rotate(manager);
    const signer = privateKeyToAccount(generatePrivateKey());
    const account = deriveAddress(factory, { x: padHex(signer.address), y: zeroHash });
    await keeper.exaSend(
      { name: "create account", op: "exa.account" },
      {
        address: factory,
        abi: exaAccountFactoryAbi,
        functionName: "createAccount",
        args: [0n, [{ x: hexToBigInt(signer.address), y: 0n }]],
      },
    );
    await anvilClient.setBalance({ address: signer.address, value: 10n ** 18n });
    const receipt = await anvilClient.waitForTransactionReceipt({
      hash: await createWalletClient({ chain, transport: http(), account: signer }).writeContract({
        address: account,
        functionName: "execute",
        args: [
          account,
          0n,
          encodeFunctionData({
            abi: exaPluginAbi,
            functionName: "propose",
            args: [marketUSDCAddress, 1n, ProposalType.Withdraw, encodeAbiParameters([{ type: "address" }], [account])],
          }),
        ],
        abi: upgradeableModularAccountAbi,
      }),
    });
    const zadd = spyZadd();

    expect(receipt.logs.map(({ address }) => getAddress(address))).toContain(manager);
    const payload = blockPayloadWith(
      receipt.logs.map(({ address, topics, data }) => ({
        topics: topics as [Hex, ...Hex[]],
        data,
        account: { address },
      })),
    );
    payload.json.event.data.block.number = Number(receipt.blockNumber);
    expect(await appClient.index.$post(payload)).toHaveProperty("status", 200);
    expect(
      zadd.mock.calls
        .filter(([key, , member]) => key === "proposals" && member.includes(account))
        .map((call) => deserialize<{ nonce: bigint }>(call[2])),
    ).toStrictEqual([expect.objectContaining({ nonce: 0n })]);
  });

  it("reports proposals of unknown type as validation errors", async () => {
    const account = await createFactoryAccount();
    const payload = await payloadAtHead(1n, account);
    const proposed = getAbiItem({ abi: proposalManagerAbi, name: "Proposed" });
    payload.json.event.data.block.logs = [
      {
        ...(await proposedLog(account)),
        data: encodeAbiParameters(
          proposed.inputs.filter(({ indexed }) => !indexed),
          [99, 1n, encodeAbiParameters([{ type: "address" }], [account]), 1n],
        ),
      },
    ];
    const zadd = spyZadd();

    const response = await appClient.index.$post(payload);

    expect(response.status).toBe(200);
    expect(zadd.mock.calls.filter((call) => call[0] === "proposals" && call[2].includes(account))).toStrictEqual([]);
    const reports = vi.mocked(captureException).mock.calls.filter(([error]) => error instanceof ValiError);
    expect(reports).toHaveLength(1);
    expect(reports[0]?.[1]).toStrictEqual({ level: "error" });
    expect(inspect(reports[0]?.[0], { depth: Infinity })).toContain("proposalType");
  });

  it("looks up each factory account once", async () => {
    const account = await createFactoryAccount();
    const lookups = vi.spyOn(publicClient, "getLogs");
    const zadd = spyZadd();
    const setAttribute = spySetAttribute();

    const first = await appClient.index.$post(await payloadAtHead(1_100_000n, account));
    const second = await appClient.index.$post(await payloadAtHead(1_200_000n, account));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(lookups.mock.calls.filter(([parameters]) => inspect(parameters?.args).includes(account))).toHaveLength(1);
    expect(
      zadd.mock.calls
        .filter(([key, , member]) => key === "withdraw" && member.includes(account))
        .map((call) => deserialize<{ amount: bigint }>(call[2]).amount),
    ).toStrictEqual([1_100_000n, 1_200_000n]);
    expect(setAttribute).not.toHaveBeenCalledWith("exa.unknown", expect.anything());
  });

  it("keeps settled batches when another batch fails", async () => {
    const account = await createFactoryAccount();
    const accounts = [account, ...Array.from({ length: 100 }, () => privateKeyToAccount(generatePrivateKey()).address)];
    const payload = await payloadAtHead(1n, withdrawAccount);
    payload.json.event.data.block.logs = await Promise.all(accounts.map((address) => proposedLog(address)));
    const original = publicClient.getLogs.bind(publicClient);
    const lookups = vi
      .spyOn(publicClient, "getLogs")
      .mockImplementation((parameters) =>
        inspect(parameters?.args).includes(account) ? original(parameters) : Promise.reject(new Error("rpc failure")),
      );

    const zadd = spyZadd();
    const setAttribute = spySetAttribute();

    const failed = await appClient.index.$post(payload);
    const queuedOnFailure = zadd.mock.calls.filter((call) => call[0] === "proposals" && call[2].includes(account));
    lookups.mockClear();
    lookups.mockImplementation(original);
    const retried = await appClient.index.$post(payload);

    expect(failed.status).toBe(500);
    expect(queuedOnFailure).toEqual([]);
    expect(retried.status).toBe(200);
    expect(lookups.mock.calls.map(([parameters]) => parameters?.args)).toEqual([{ account: accounts.slice(100) }]);
    expect(zadd.mock.calls.filter((call) => call[0] === "proposals" && call[2].includes(account))).toHaveLength(1);
    expect(
      zadd.mock.calls.filter((call) => accounts.slice(1).some((foreign) => call[2].includes(foreign))),
    ).toStrictEqual([]);
    expect(setAttribute.mock.calls.filter(([key]) => key === "exa.unknown")).toEqual([
      ["exa.unknown", accounts.slice(1)],
    ]);
  });

  it("looks up each foreign account once", async () => {
    const account = privateKeyToAccount(generatePrivateKey()).address;
    const lookups = vi.spyOn(publicClient, "getLogs");
    const zadd = spyZadd();
    const setAttribute = spySetAttribute();

    const first = await appClient.index.$post(await proposedAtHead(account));
    const second = await appClient.index.$post(await proposedAtHead(account));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(lookups.mock.calls.filter(([parameters]) => inspect(parameters?.args).includes(account))).toHaveLength(1);
    expect(zadd.mock.calls.filter((call) => call[2].includes(account))).toStrictEqual([]);
    expect(setAttribute.mock.calls.filter(([key]) => key === "exa.unknown")).toEqual([
      ["exa.unknown", [account]],
      ["exa.unknown", [account]],
    ]);
    expect(capturedFor(account)).toEqual([]);
  });

  it("looks up a foreign account again after a while", async () => {
    const account = privateKeyToAccount(generatePrivateKey()).address;
    const lookups = vi.spyOn(publicClient, "getLogs");
    const zadd = spyZadd();
    const setAttribute = spySetAttribute();

    const first = await appClient.index.$post(await proposedAtHead(account));
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5 * 60_000);
    const second = await appClient.index.$post(await proposedAtHead(account));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(lookups.mock.calls.filter(([parameters]) => inspect(parameters?.args).includes(account))).toHaveLength(2);
    expect(zadd.mock.calls.filter((call) => call[2].includes(account))).toStrictEqual([]);
    expect(setAttribute.mock.calls.filter(([key]) => key === "exa.unknown")).toEqual([
      ["exa.unknown", [account]],
      ["exa.unknown", [account]],
    ]);
    expect(capturedFor(account)).toEqual([]);
  });

  it("looks up every account in batches", async () => {
    const account = await createFactoryAccount();
    const accounts = [...Array.from({ length: 100 }, () => privateKeyToAccount(generatePrivateKey()).address), account];
    const payload = await payloadAtHead(1n, withdrawAccount);
    payload.json.event.data.block.logs = await Promise.all(accounts.map((address) => proposedLog(address)));
    const lookups = vi.spyOn(publicClient, "getLogs");
    const zadd = spyZadd();
    const setAttribute = spySetAttribute();

    const response = await appClient.index.$post(payload);

    expect(response.status).toBe(200);
    expect(lookups.mock.calls.map(([parameters]) => parameters?.args)).toEqual([
      { account: accounts.slice(0, 100) },
      { account: [account] },
    ]);
    expect(zadd.mock.calls.filter((call) => call[0] === "proposals" && call[2].includes(account))).toHaveLength(1);
    expect(
      zadd.mock.calls.filter((call) => accounts.slice(0, 100).some((foreign) => call[2].includes(foreign))),
    ).toStrictEqual([]);
    expect(setAttribute.mock.calls.filter(([key]) => key === "exa.unknown")).toEqual([
      ["exa.unknown", accounts.slice(0, 100)],
    ]);
  });

  it("schedules withdrawals from factory accounts without a block number", async () => {
    const account = await createFactoryAccount();
    const payload = legacyPayload(1_312_500n, account);
    const { number: _, ...block } = payload.json.event.data.block;
    const zadd = spyZadd();
    const setAttribute = spySetAttribute();

    const response = await appClient.index.$post({
      ...payload,
      json: { ...payload.json, event: { ...payload.json.event, data: { ...payload.json.event.data, block } } },
    });

    expect(response.status).toBe(200);
    expect(zadd.mock.calls.filter((call) => call[0] === "withdraw" && call[2].includes(account))).toHaveLength(1);
    expect(setAttribute).not.toHaveBeenCalledWith("exa.unknown", expect.anything());
    expect(capturedFor(account)).toEqual([]);
  });

  it("fails without queueing when the rpc is behind the block", async () => {
    const account = await createFactoryAccount();
    const payload = await payloadAtHead(1_375_000n, account);
    payload.json.event.data.block.number += 1000;
    const zadd = spyZadd();

    const response = await appClient.index.$post(payload);

    expect(response.status).toBe(500);
    expect(zadd.mock.calls.filter((call) => call[2].includes(account))).toEqual([]);
  });

  it("fails without queueing when the rpc is behind the block of a credentialed account", async () => {
    const payload = await payloadAtHead(1_406_250n, withdrawAccount);
    payload.json.event.data.block.number += 1000;
    spyZadd();

    expect(await appClient.index.$post(payload)).toHaveProperty("status", 500);
    expect(vi.mocked(Redis.prototype).zadd.mock.calls.filter((call) => call[2].includes(withdrawAccount))).toEqual([]);
  });

  it("schedules withdrawals from factory accounts without credentials", async () => {
    const account = await createFactoryAccount();
    const zadd = spyZadd();
    const setAttribute = spySetAttribute();

    const response = await appClient.index.$post(await payloadAtHead(1_250_000n, account));

    expect(response.status).toBe(200);
    expect(zadd.mock.calls.filter((call) => call[0] === "withdraw" && call[2].includes(account))).toHaveLength(1);
    expect(setAttribute).not.toHaveBeenCalledWith("exa.unknown", expect.anything());
    expect(capturedFor(account)).toEqual([]);
  });

  it("fails without queueing when credentials lookup fails", async () => {
    const amount = 1_125_000n;
    vi.spyOn(database.query.credentials, "findMany").mockReturnValueOnce(
      Promise.reject(new Error("credentials lookup failed")) as never,
    );

    const response = await appClient.index.$post(legacyPayload(amount));

    expect(response.status).toBe(500);
    const queued = [...(await redis.zrange("proposals", 0, -1)), ...(await redis.zrange("withdraw", 0, -1))];
    expect(
      queued
        .map((message) => deserialize<{ account: string; amount: bigint }>(message))
        .filter((message) => message.account === withdrawAccount && message.amount === amount),
    ).toEqual([]);
  });

  it("removes withdraw from queue on InsufficientAccountLiquidity", async () => {
    const setUser = await spyScopeSetUser();
    const amount = 1_000_000n;
    const match = matchWithdraw(amount, withdrawAccount, withdrawMarket, withdrawReceiver);
    const removals = waitForRemovals([match]);
    const insufficientAccountLiquidityError = getContractError(
      new RawContractError({
        data: encodeErrorResult({ abi: auditorAbi, errorName: "InsufficientAccountLiquidity" }),
      }),
      { abi: auditorAbi, address: withdrawAccount, functionName: "withdraw", args: [] },
    );
    vi.spyOn(publicClient, "estimateContractGas").mockImplementation(async (params) => {
      if (params.functionName !== "withdraw") return estimateContractGas(params);
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- returns error
      throw insufficientAccountLiquidityError;
    });

    await appClient.index.$post(legacyPayload(amount));

    expect(await removals).toStrictEqual([1]);

    expect(vi.mocked(captureException).mock.calls.filter((call) => match.capture(call))).toEqual([]);
    expect(revertFingerprint(insufficientAccountLiquidityError)).toEqual([
      "{{ default }}",
      "InsufficientAccountLiquidity",
    ]);
    expect(setUser).toHaveBeenCalledWith({ id: withdrawAccount });
  });

  it("removes withdraw from queue on NoProposal", async () => {
    const amount = 1_250_000n;
    const match = matchWithdraw(amount, withdrawAccount, withdrawMarket, withdrawReceiver);
    const removals = waitForRemovals([match]);
    const noProposalError = getContractError(
      new RawContractError({
        data: encodeErrorResult({
          abi: upgradeableModularAccountAbi,
          errorName: "PreExecHookReverted",
          args: [withdrawAccount, 0, encodeErrorResult({ abi: proposalManagerAbi, errorName: "NoProposal" })],
        }),
      }),
      { abi: upgradeableModularAccountAbi, address: withdrawAccount, functionName: "withdraw", args: [] },
    );
    vi.spyOn(publicClient, "estimateContractGas").mockImplementation(async (params) => {
      if (params.functionName !== "withdraw") return estimateContractGas(params);
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- returns error
      throw noProposalError;
    });

    await appClient.index.$post(legacyPayload(amount));

    expect(await removals).toStrictEqual([1]);

    expect(vi.mocked(captureException).mock.calls.filter((call) => match.capture(call))).toEqual([]);
    expect(revertFingerprint(noProposalError)).toEqual(["{{ default }}", "PreExecHookReverted"]);
    expect(
      noProposalError instanceof ContractFunctionExecutionError &&
        noProposalError.cause instanceof ContractFunctionRevertedError &&
        noProposalError.cause.data?.errorName === "PreExecHookReverted" &&
        noProposalError.cause.data.args?.[2] ===
          encodeErrorResult({ abi: proposalManagerAbi, errorName: "NoProposal" }),
    ).toBe(true);
  });

  it("removes withdraw from queue on RuntimeValidationFunctionMissing", async () => {
    const amount = 1_313_000n;
    const match = matchWithdraw(amount, withdrawAccount, withdrawMarket, withdrawReceiver);
    const removals = waitForRemovals([match]);
    const runtimeValidationFunctionMissingError = getContractError(
      new RawContractError({
        data: encodeErrorResult({
          abi: upgradeableModularAccountAbi,
          errorName: "RuntimeValidationFunctionMissing",
          args: ["0x3ccfd60b"],
        }),
      }),
      { abi: upgradeableModularAccountAbi, address: withdrawAccount, functionName: "withdraw", args: [] },
    );
    vi.spyOn(publicClient, "estimateContractGas").mockImplementation(async (params) => {
      if (params.functionName !== "withdraw") return estimateContractGas(params);
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- returns error
      throw runtimeValidationFunctionMissingError;
    });

    await appClient.index.$post(legacyPayload(amount));

    expect(await removals).toStrictEqual([1]);

    expect(vi.mocked(captureException).mock.calls.filter((call) => match.capture(call))).toEqual([]);
    expect(revertFingerprint(runtimeValidationFunctionMissingError)).toEqual([
      "{{ default }}",
      "RuntimeValidationFunctionMissing",
    ]);
  });

  it("sends withdraw notification when keeper returns receipt", async () => {
    const setUser = await spyScopeSetUser();
    const amount = 1_375_000n;
    const match = matchWithdraw(amount, withdrawAccount, withdrawMarket, withdrawReceiver);
    const removals = waitForRemovals([match]);
    const sendPushNotification = sendPushNotificationMock.mockResolvedValue({});
    vi.spyOn(ensClient, "getEnsName").mockResolvedValue("alice.eth");
    if (vi.isMockFunction(keeper.exaSend)) throw new Error("unexpected keeper exaSend mock");
    const exaSend = keeper.exaSend.bind(keeper);
    vi.spyOn(keeper, "exaSend").mockImplementation((span, call, options) =>
      call.functionName === "withdraw"
        ? Promise.resolve({ status: "success" } as TransactionReceipt)
        : exaSend(span, call, options),
    );
    vi.spyOn(publicClient, "readContract").mockImplementation((parameters) => {
      if (parameters.functionName === "getInstalledPlugins") return readContract(parameters);
      if (parameters.functionName === "decimals") return Promise.resolve(6);
      if (parameters.functionName === "symbol") return Promise.resolve("exaUSDC");
      return Promise.reject(new Error("unexpected readContract call"));
    });

    await appClient.index.$post(legacyPayload(amount));

    expect(await removals).toStrictEqual([1]);
    expect(sendPushNotification).toHaveBeenCalledWith({
      userId: withdrawAccount,
      headings: t("Withdraw completed"),
      contents: t("{{amount}} {{symbol}} sent to {{recipient}}", {
        amount: f("1.375"),
        symbol: "USDC",
        recipient: "alice.eth",
      }),
      idempotencyKey: v5(
        `https://exact.ly/withdraw/${chain.id}/${withdrawAccount}/${withdrawMarket}/${withdrawReceiver}/${amount}/${withdrawUnlock}`,
        v5.URL,
      ),
    });
    expect(vi.mocked(captureException).mock.calls.filter((call) => match.capture(call))).toEqual([]);
    expect(refresh).toHaveBeenCalledWith(database, redis, withdrawAccount, [chain.id]);
    expect(setUser).toHaveBeenCalledWith({ id: withdrawAccount });
  });

  it("sends withdraw notification with shortened receiver when ens is missing", async () => {
    const amount = 1_375_000n;
    const match = matchWithdraw(amount, withdrawAccount, withdrawMarket, withdrawReceiver);
    const removals = waitForRemovals([match]);
    const sendPushNotification = sendPushNotificationMock.mockResolvedValue({});
    vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
    if (vi.isMockFunction(keeper.exaSend)) throw new Error("unexpected keeper exaSend mock");
    const exaSend = keeper.exaSend.bind(keeper);
    vi.spyOn(keeper, "exaSend").mockImplementation((span, call, options) =>
      call.functionName === "withdraw"
        ? Promise.resolve({ status: "success" } as TransactionReceipt)
        : exaSend(span, call, options),
    );
    vi.spyOn(publicClient, "readContract").mockImplementation((parameters) => {
      if (parameters.functionName === "getInstalledPlugins") return readContract(parameters);
      if (parameters.functionName === "decimals") return Promise.resolve(6);
      if (parameters.functionName === "symbol") return Promise.resolve("exaUSDC");
      return Promise.reject(new Error("unexpected readContract call"));
    });

    await appClient.index.$post(legacyPayload(amount));

    expect(await removals).toStrictEqual([1]);
    expect(sendPushNotification).toHaveBeenCalledWith({
      userId: withdrawAccount,
      headings: t("Withdraw completed"),
      contents: t("{{amount}} {{symbol}} sent to {{recipient}}", {
        amount: f("1.375"),
        symbol: "USDC",
        recipient: shortenHex(withdrawReceiver),
      }),
      idempotencyKey: v5(
        `https://exact.ly/withdraw/${chain.id}/${withdrawAccount}/${withdrawMarket}/${withdrawReceiver}/${amount}/${withdrawUnlock}`,
        v5.URL,
      ),
    });
    expect(vi.mocked(captureException).mock.calls.filter((call) => match.capture(call))).toEqual([]);
  });

  it("sends withdraw notification with shortened receiver when ens lookup fails", async () => {
    const amount = 1_375_000n;
    const match = matchWithdraw(amount, withdrawAccount, withdrawMarket, withdrawReceiver);
    const removals = waitForRemovals([match]);
    const sendPushNotification = sendPushNotificationMock.mockResolvedValue({});
    vi.spyOn(ensClient, "getEnsName").mockRejectedValue(new Error("ens failed"));
    if (vi.isMockFunction(keeper.exaSend)) throw new Error("unexpected keeper exaSend mock");
    const exaSend = keeper.exaSend.bind(keeper);
    vi.spyOn(keeper, "exaSend").mockImplementation((span, call, options) =>
      call.functionName === "withdraw"
        ? Promise.resolve({ status: "success" } as TransactionReceipt)
        : exaSend(span, call, options),
    );
    vi.spyOn(publicClient, "readContract").mockImplementation((parameters) => {
      if (parameters.functionName === "getInstalledPlugins") return readContract(parameters);
      if (parameters.functionName === "decimals") return Promise.resolve(6);
      if (parameters.functionName === "symbol") return Promise.resolve("exaUSDC");
      return Promise.reject(new Error("unexpected readContract call"));
    });

    await appClient.index.$post(legacyPayload(amount));

    expect(await removals).toStrictEqual([1]);
    expect(sendPushNotification).toHaveBeenCalledWith({
      userId: withdrawAccount,
      headings: t("Withdraw completed"),
      contents: t("{{amount}} {{symbol}} sent to {{recipient}}", {
        amount: f("1.375"),
        symbol: "USDC",
        recipient: shortenHex(withdrawReceiver),
      }),
      idempotencyKey: v5(
        `https://exact.ly/withdraw/${chain.id}/${withdrawAccount}/${withdrawMarket}/${withdrawReceiver}/${amount}/${withdrawUnlock}`,
        v5.URL,
      ),
    });
    expect(vi.mocked(captureException).mock.calls.filter((call) => match.capture(call))).toEqual([]);
  });

  it("captures withdraw notification errors", async () => {
    const error = new Error("push failed");
    const amount = 1_375_000n;
    const match = matchWithdraw(amount, withdrawAccount, withdrawMarket, withdrawReceiver);
    const removals = waitForRemovals([match]);
    sendPushNotificationMock.mockImplementation(({ userId }) =>
      userId === withdrawAccount ? Promise.reject(error) : Promise.resolve({}),
    );
    vi.spyOn(ensClient, "getEnsName").mockResolvedValue("alice.eth");
    if (vi.isMockFunction(keeper.exaSend)) throw new Error("unexpected keeper exaSend mock");
    const exaSend = keeper.exaSend.bind(keeper);
    vi.spyOn(keeper, "exaSend").mockImplementation((span, call, options) =>
      call.functionName === "withdraw"
        ? Promise.resolve({ status: "success" } as TransactionReceipt)
        : exaSend(span, call, options),
    );
    vi.spyOn(publicClient, "readContract").mockImplementation((parameters) => {
      if (parameters.functionName === "getInstalledPlugins") return readContract(parameters);
      if (parameters.functionName === "decimals") return Promise.resolve(6);
      if (parameters.functionName === "symbol") return Promise.resolve("exaUSDC");
      return Promise.reject(new Error("unexpected readContract call"));
    });

    await appClient.index.$post(legacyPayload(amount));

    expect(await removals).toStrictEqual([1]);
    await vi.waitUntil(() => vi.mocked(captureException).mock.calls.some(([captured]) => captured === error), 26_666);

    expect(captureException).toHaveBeenCalledWith(error);
  });

  it("removes withdraw from queue when keeper returns reverted receipt", async () => {
    const amount = 1_385_000n;
    const match = matchWithdraw(amount, withdrawAccount, withdrawMarket, withdrawReceiver);
    const removals = waitForRemovals([match]);
    if (vi.isMockFunction(keeper.exaSend)) throw new Error("unexpected keeper exaSend mock");
    const exaSend = keeper.exaSend.bind(keeper);
    vi.spyOn(keeper, "exaSend").mockImplementation((span, call, options) =>
      call.functionName === "withdraw"
        ? Promise.resolve({ status: "reverted" } as TransactionReceipt)
        : exaSend(span, call, options),
    );

    await appClient.index.$post(legacyPayload(amount));

    expect(await removals).toStrictEqual([1]);

    expect(vi.mocked(captureException).mock.calls.filter((call) => match.capture(call))).toEqual([]);
  });

  it("captures withdraw errors without contract revert details", async () => {
    const amount = 1_625_000n;
    const match = matchWithdraw(amount, withdrawAccount, withdrawMarket, withdrawReceiver);
    const zrem = vi.spyOn(Redis.prototype, "zrem");
    vi.spyOn(publicClient, "estimateContractGas").mockImplementation(async (params) => {
      if (params.functionName !== "withdraw") return estimateContractGas(params);
      throw new Error("plain withdraw error");
    });

    await appClient.index.$post(legacyPayload(amount));

    await vi.waitUntil(
      () =>
        vi
          .mocked(captureException)
          .mock.calls.some(
            ([error, hint]) =>
              error instanceof Error &&
              error.message === "plain withdraw error" &&
              typeof hint === "object" &&
              "contexts" in hint,
          ),
      26_666,
    );

    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: "plain withdraw error" }),
      expect.objectContaining({
        level: "error",
        contexts: {
          withdraw: {
            account: withdrawAccount,
            market: withdrawMarket,
            receiver: withdrawReceiver,
            amount: String(amount),
            retryCount: 0,
          },
        },
        fingerprint: ["{{ default }}", "unknown"],
      }),
    );
    expect(zrem.mock.calls.some((call) => match.zrem(call))).toBe(false);
  });

  it("captures withdraw non-error throwables", async () => {
    const amount = 1_626_000n;
    const match = matchWithdraw(amount, withdrawAccount, withdrawMarket, withdrawReceiver);
    const zrem = vi.spyOn(Redis.prototype, "zrem");
    if (vi.isMockFunction(keeper.exaSend)) throw new Error("unexpected keeper exaSend mock");
    const exaSend = keeper.exaSend.bind(keeper);
    vi.spyOn(keeper, "exaSend").mockImplementation((span, call, options) => {
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- validates non-error throwables
      if (call.functionName === "withdraw") return Promise.reject("plain withdraw value");
      return exaSend(span, call, options);
    });

    await appClient.index.$post(legacyPayload(amount));

    await vi.waitUntil(
      () =>
        vi
          .mocked(captureException)
          .mock.calls.some(
            ([error, hint]) => error === "plain withdraw value" && typeof hint === "object" && "contexts" in hint,
          ),
      26_666,
    );

    expect(captureException).toHaveBeenCalledWith(
      "plain withdraw value",
      expect.objectContaining({
        level: "error",
        contexts: {
          withdraw: {
            account: withdrawAccount,
            market: withdrawMarket,
            receiver: withdrawReceiver,
            amount: String(amount),
            retryCount: 0,
          },
        },
        fingerprint: ["{{ default }}", "unknown"],
      }),
    );
    expect(zrem.mock.calls.some((call) => match.zrem(call))).toBe(false);
  });

  it("captures keeper errors even when message matches terminal reason", async () => {
    const amount = 1_627_000n;
    const match = matchWithdraw(amount, withdrawAccount, withdrawMarket, withdrawReceiver);
    const zrem = vi.spyOn(Redis.prototype, "zrem");
    if (vi.isMockFunction(keeper.exaSend)) throw new Error("unexpected keeper exaSend mock");
    const exaSend = keeper.exaSend.bind(keeper);
    const withdrawSend: () => ReturnType<typeof keeper.exaSend> = () =>
      Promise.reject(new Error("InsufficientAccountLiquidity()"));
    vi.spyOn(keeper, "exaSend").mockImplementation((span, call, options) =>
      call.functionName === "withdraw" ? withdrawSend() : exaSend(span, call, options),
    );

    await appClient.index.$post(legacyPayload(amount));

    await vi.waitUntil(
      () =>
        vi
          .mocked(captureException)
          .mock.calls.some(
            ([error, hint]) =>
              error instanceof Error &&
              error.message === "InsufficientAccountLiquidity()" &&
              typeof hint === "object" &&
              "contexts" in hint,
          ),
      26_666,
    );

    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: "InsufficientAccountLiquidity()" }),
      expect.objectContaining({
        level: "error",
        contexts: {
          withdraw: {
            account: withdrawAccount,
            market: withdrawMarket,
            receiver: withdrawReceiver,
            amount: String(amount),
            retryCount: 0,
          },
        },
        fingerprint: ["{{ default }}", "unknown"],
      }),
    );
    expect(zrem.mock.calls.some((call) => match.zrem(call))).toBe(false);
  });

  it("captures PreExecHookReverted without NoProposal as failed precondition", async () => {
    const amount = 1_955_000n;
    const match = matchWithdraw(amount, withdrawAccount, withdrawMarket, withdrawReceiver);
    const zrem = vi.spyOn(Redis.prototype, "zrem");
    vi.spyOn(publicClient, "estimateContractGas").mockImplementation(async (params) => {
      if (params.functionName !== "withdraw") return estimateContractGas(params);
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- returns error
      throw getContractError(
        new RawContractError({
          data: encodeErrorResult({
            abi: upgradeableModularAccountAbi,
            errorName: "PreExecHookReverted",
            args: [withdrawAccount, 0, "0x1234"],
          }),
        }),
        { abi: upgradeableModularAccountAbi, address: withdrawAccount, functionName: "withdraw", args: [] },
      );
    });

    await appClient.index.$post(legacyPayload(amount));

    await vi.waitUntil(
      () =>
        vi
          .mocked(captureException)
          .mock.calls.some(
            ([error, hint]) =>
              error instanceof Error &&
              "functionName" in error &&
              error.functionName === "withdraw" &&
              typeof hint === "object" &&
              "contexts" in hint &&
              "fingerprint" in hint &&
              Array.isArray(hint.fingerprint) &&
              hint.fingerprint.includes("PreExecHookReverted"),
          ),
      26_666,
    );

    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ name: "ContractFunctionExecutionError", functionName: "withdraw" }),
      expect.objectContaining({
        level: "error",
        contexts: {
          withdraw: {
            account: withdrawAccount,
            market: withdrawMarket,
            receiver: withdrawReceiver,
            amount: String(amount),
            retryCount: 0,
          },
        },
        fingerprint: ["{{ default }}", "PreExecHookReverted"],
      }),
    );
    expect(zrem.mock.calls.some((call) => match.zrem(call))).toBe(false);
  });

  it("removes withdraw from queue on terminal revert thrown by keeper", async () => {
    const amount = 1_965_000n;
    const match = matchWithdraw(amount, withdrawAccount, withdrawMarket, withdrawReceiver);
    const removals = waitForRemovals([match]);
    const terminalError = getContractError(
      new RawContractError({
        data: encodeErrorResult({ abi: auditorAbi, errorName: "InsufficientAccountLiquidity" }),
      }),
      { abi: auditorAbi, address: withdrawAccount, functionName: "withdraw", args: [] },
    );
    if (vi.isMockFunction(keeper.exaSend)) throw new Error("unexpected keeper exaSend mock");
    const exaSend = keeper.exaSend.bind(keeper);
    const withdrawSend: () => ReturnType<typeof keeper.exaSend> = () => Promise.reject(terminalError as Error);
    vi.spyOn(keeper, "exaSend").mockImplementation((span, call, options) =>
      call.functionName === "withdraw" ? withdrawSend() : exaSend(span, call, options),
    );

    await appClient.index.$post(legacyPayload(amount));

    expect(await removals).toStrictEqual([1]);

    expect(vi.mocked(captureException).mock.calls.filter((call) => match.capture(call))).toEqual([]);
  });

  it("removes withdraw from queue on NoProposal thrown by keeper", async () => {
    const amount = 1_975_000n;
    const match = matchWithdraw(amount, withdrawAccount, withdrawMarket, withdrawReceiver);
    const removals = waitForRemovals([match]);
    const noProposalError = getContractError(
      new RawContractError({
        data: encodeErrorResult({
          abi: upgradeableModularAccountAbi,
          errorName: "PreExecHookReverted",
          args: [withdrawAccount, 0, encodeErrorResult({ abi: proposalManagerAbi, errorName: "NoProposal" })],
        }),
      }),
      { abi: upgradeableModularAccountAbi, address: withdrawAccount, functionName: "withdraw", args: [] },
    );
    if (vi.isMockFunction(keeper.exaSend)) throw new Error("unexpected keeper exaSend mock");
    const exaSend = keeper.exaSend.bind(keeper);
    const withdrawSend: () => ReturnType<typeof keeper.exaSend> = () => Promise.reject(noProposalError as Error);
    vi.spyOn(keeper, "exaSend").mockImplementation((span, call, options) =>
      call.functionName === "withdraw" ? withdrawSend() : exaSend(span, call, options),
    );

    await appClient.index.$post(legacyPayload(amount));

    expect(await removals).toStrictEqual([1]);

    expect(vi.mocked(captureException).mock.calls.filter((call) => match.capture(call))).toEqual([]);
  });

  it("fingerprints withdraw wrapped errors with inner selector", async () => {
    vi.spyOn(publicClient, "estimateContractGas").mockImplementation(async (params) => {
      if (params.functionName !== "withdraw") return estimateContractGas(params);
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- returns error
      throw getContractError(
        new RawContractError({
          data: encodeErrorResult({
            abi: wrappedErrorAbi,
            errorName: "WrappedError",
            args: [zeroAddress, "0x931997cf", "0x", "0x"],
          }),
        }),
        { abi: wrappedErrorAbi, address: withdrawAccount, functionName: "withdraw", args: [] },
      );
    });

    await appClient.index.$post(legacyPayload(1_500_000n));

    await vi.waitUntil(
      () =>
        vi
          .mocked(captureException)
          .mock.calls.some(
            ([error, hint]) =>
              error instanceof Error &&
              "functionName" in error &&
              error.functionName === "withdraw" &&
              typeof hint === "object" &&
              "fingerprint" in hint &&
              Array.isArray(hint.fingerprint) &&
              hint.fingerprint.includes("WrappedError"),
          ),
      26_666,
    );

    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ name: "ContractFunctionExecutionError", functionName: "withdraw" }),
      expect.objectContaining({
        level: "error",
        contexts: {
          withdraw: {
            account: withdrawAccount,
            market: withdrawMarket,
            receiver: withdrawReceiver,
            amount: String(1_500_000n),
            retryCount: 0,
          },
        },
        fingerprint: ["{{ default }}", "WrappedError", "0x931997cf"],
      }),
    );
  });

  it("fingerprints withdraw revert by reason", async () => {
    vi.spyOn(publicClient, "estimateContractGas").mockImplementation(async (params) => {
      if (params.functionName !== "withdraw") return estimateContractGas(params);
      throw new ContractFunctionExecutionError(
        new ContractFunctionRevertedError({
          abi: [],
          functionName: "withdraw",
          message: "execution reverted: withdraw reason fallback",
        }),
        { abi: [], contractAddress: withdrawAccount, functionName: "withdraw" },
      );
    });

    await appClient.index.$post(legacyPayload(1_600_000n));

    await vi.waitUntil(
      () =>
        vi
          .mocked(captureException)
          .mock.calls.some(
            ([error, hint]) =>
              error instanceof Error &&
              "functionName" in error &&
              error.functionName === "withdraw" &&
              typeof hint === "object" &&
              "fingerprint" in hint &&
              Array.isArray(hint.fingerprint) &&
              hint.fingerprint.includes("execution reverted: withdraw reason fallback"),
          ),
      26_666,
    );

    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ name: "ContractFunctionExecutionError", functionName: "withdraw" }),
      expect.objectContaining({
        level: "error",
        contexts: {
          withdraw: {
            account: withdrawAccount,
            market: withdrawMarket,
            receiver: withdrawReceiver,
            amount: String(1_600_000n),
            retryCount: 0,
          },
        },
        fingerprint: ["{{ default }}", "execution reverted: withdraw reason fallback"],
      }),
    );
  });

  it("fingerprints withdraw revert by signature", async () => {
    vi.spyOn(publicClient, "estimateContractGas").mockImplementation(async (params) => {
      if (params.functionName !== "withdraw") return estimateContractGas(params);
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- returns error
      throw getContractError(new RawContractError({ data: "0x12345678" }), {
        abi: [],
        address: withdrawAccount,
        functionName: "withdraw",
        args: [],
      });
    });

    await appClient.index.$post(legacyPayload(1_700_000n));

    await vi.waitUntil(
      () =>
        vi
          .mocked(captureException)
          .mock.calls.some(
            ([error, hint]) =>
              error instanceof Error &&
              "functionName" in error &&
              error.functionName === "withdraw" &&
              typeof hint === "object" &&
              "fingerprint" in hint &&
              Array.isArray(hint.fingerprint) &&
              hint.fingerprint.includes("0x12345678"),
          ),
      26_666,
    );

    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ name: "ContractFunctionExecutionError", functionName: "withdraw" }),
      expect.objectContaining({
        level: "error",
        contexts: {
          withdraw: {
            account: withdrawAccount,
            market: withdrawMarket,
            receiver: withdrawReceiver,
            amount: String(1_700_000n),
            retryCount: 0,
          },
        },
        fingerprint: ["{{ default }}", "0x12345678"],
      }),
    );
  });

  it("fingerprints withdraw revert by unknown contract data", async () => {
    vi.spyOn(publicClient, "estimateContractGas").mockImplementation(async (params) => {
      if (params.functionName !== "withdraw") return estimateContractGas(params);
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- returns error
      throw getContractError(new RawContractError({ data: "0x" }), {
        abi: [],
        address: withdrawAccount,
        functionName: "withdraw",
        args: [],
      });
    });

    await appClient.index.$post(legacyPayload(1_750_000n));

    await vi.waitUntil(
      () =>
        vi
          .mocked(captureException)
          .mock.calls.some(
            ([error, hint]) =>
              error instanceof Error &&
              "functionName" in error &&
              error.functionName === "withdraw" &&
              typeof hint === "object" &&
              "fingerprint" in hint &&
              Array.isArray(hint.fingerprint) &&
              hint.fingerprint.includes("unknown"),
          ),
      26_666,
    );

    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ name: "ContractFunctionExecutionError", functionName: "withdraw" }),
      expect.objectContaining({
        level: "error",
        contexts: {
          withdraw: {
            account: withdrawAccount,
            market: withdrawMarket,
            receiver: withdrawReceiver,
            amount: String(1_750_000n),
            retryCount: 0,
          },
        },
        fingerprint: ["{{ default }}", "unknown"],
      }),
    );
  });

  it("fingerprints withdraw revert as unknown", async () => {
    vi.spyOn(publicClient, "estimateContractGas").mockImplementation(async (params) => {
      if (params.functionName !== "withdraw") return estimateContractGas(params);
      throw new Error("withdraw failed");
    });

    await appClient.index.$post(legacyPayload(2_000_000n));

    await vi.waitUntil(
      () =>
        vi
          .mocked(captureException)
          .mock.calls.some(
            ([error, hint]) =>
              error instanceof Error &&
              error.message === "withdraw failed" &&
              typeof hint === "object" &&
              "contexts" in hint,
          ),
      26_666,
    );

    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: "withdraw failed" }),
      expect.objectContaining({
        level: "error",
        contexts: {
          withdraw: {
            account: withdrawAccount,
            market: withdrawMarket,
            receiver: withdrawReceiver,
            amount: String(2_000_000n),
            retryCount: 0,
          },
        },
        fingerprint: ["{{ default }}", "unknown"],
      }),
    );
  });

  it("fingerprints withdraw outer catch with contract revert", async () => {
    const errorAbi = [{ type: "error", name: "Unauthorized", inputs: [] }] as const;
    vi.mocked(continueTrace).mockImplementationOnce(() => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- returns error
      throw getContractError(
        new RawContractError({
          data: encodeErrorResult({ abi: errorAbi, errorName: "Unauthorized" }),
        }),
        { abi: errorAbi, address: withdrawAccount, functionName: "withdraw", args: [] },
      );
    });

    await appClient.index.$post(legacyPayload(3_000_000n));

    await vi.waitUntil(
      () =>
        vi
          .mocked(captureException)
          .mock.calls.some(
            ([, hint]) =>
              typeof hint === "object" &&
              "fingerprint" in hint &&
              Array.isArray(hint.fingerprint) &&
              hint.fingerprint.includes("Unauthorized"),
          ),
      26_666,
    );

    const captureExceptionFingerprints = vi
      .mocked(captureException)
      .mock.calls.flatMap(([, hint]) =>
        typeof hint === "object" && "fingerprint" in hint && Array.isArray(hint.fingerprint) ? [hint.fingerprint] : [],
      );

    expect(captureExceptionFingerprints).toEqual([["{{ default }}", "Unauthorized"]]);
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ name: "ContractFunctionExecutionError", functionName: "withdraw" }),
      expect.objectContaining({ level: "error", fingerprint: ["{{ default }}", "Unauthorized"] }),
    );
  });

  it("fingerprints withdraw outer catch by reason", async () => {
    const setUser = await spyScopeSetUser();
    vi.mocked(continueTrace).mockImplementationOnce(() => {
      throw new ContractFunctionExecutionError(
        new ContractFunctionRevertedError({
          abi: [],
          functionName: "withdraw",
          message: "execution reverted: outer withdraw reason fallback",
        }),
        { abi: [], contractAddress: withdrawAccount, functionName: "withdraw" },
      );
    });

    await appClient.index.$post(legacyPayload(3_500_000n));

    await vi.waitUntil(
      () =>
        vi
          .mocked(captureException)
          .mock.calls.some(
            ([, hint]) =>
              typeof hint === "object" &&
              "fingerprint" in hint &&
              Array.isArray(hint.fingerprint) &&
              hint.fingerprint.includes("execution reverted: outer withdraw reason fallback"),
          ),
      26_666,
    );

    const captureExceptionFingerprints = vi
      .mocked(captureException)
      .mock.calls.flatMap(([, hint]) =>
        typeof hint === "object" && "fingerprint" in hint && Array.isArray(hint.fingerprint) ? [hint.fingerprint] : [],
      );

    expect(captureExceptionFingerprints).toEqual([
      ["{{ default }}", "execution reverted: outer withdraw reason fallback"],
    ]);
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ name: "ContractFunctionExecutionError", functionName: "withdraw" }),
      expect.objectContaining({
        level: "error",
        fingerprint: ["{{ default }}", "execution reverted: outer withdraw reason fallback"],
      }),
    );
    expect(setUser).toHaveBeenCalledWith({ id: withdrawAccount });
  });

  it("fingerprints withdraw outer catch by signature", async () => {
    vi.mocked(continueTrace).mockImplementationOnce(() => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- returns error
      throw getContractError(new RawContractError({ data: "0x12345678" }), {
        abi: [],
        address: withdrawAccount,
        functionName: "withdraw",
        args: [],
      });
    });

    await appClient.index.$post(legacyPayload(3_600_000n));

    await vi.waitUntil(
      () =>
        vi
          .mocked(captureException)
          .mock.calls.some(
            ([, hint]) =>
              typeof hint === "object" &&
              "fingerprint" in hint &&
              Array.isArray(hint.fingerprint) &&
              hint.fingerprint.includes("0x12345678"),
          ),
      26_666,
    );

    const captureExceptionFingerprints = vi
      .mocked(captureException)
      .mock.calls.flatMap(([, hint]) =>
        typeof hint === "object" && "fingerprint" in hint && Array.isArray(hint.fingerprint) ? [hint.fingerprint] : [],
      );

    expect(captureExceptionFingerprints).toEqual([["{{ default }}", "0x12345678"]]);
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ name: "ContractFunctionExecutionError", functionName: "withdraw" }),
      expect.objectContaining({ level: "error", fingerprint: ["{{ default }}", "0x12345678"] }),
    );
  });

  it("fingerprints withdraw outer catch as unknown contract revert", async () => {
    vi.mocked(continueTrace).mockImplementationOnce(() => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- returns error
      throw getContractError(new RawContractError({ data: "0x" }), {
        abi: [],
        address: withdrawAccount,
        functionName: "withdraw",
        args: [],
      });
    });

    await appClient.index.$post(legacyPayload(3_700_000n));

    await vi.waitUntil(
      () =>
        vi
          .mocked(captureException)
          .mock.calls.some(
            ([, hint]) =>
              typeof hint === "object" &&
              "fingerprint" in hint &&
              Array.isArray(hint.fingerprint) &&
              hint.fingerprint.includes("unknown"),
          ),
      26_666,
    );

    const captureExceptionFingerprints = vi
      .mocked(captureException)
      .mock.calls.filter(
        ([error]) => error instanceof ContractFunctionExecutionError && error.functionName === "withdraw",
      )
      .flatMap(([, hint]) =>
        typeof hint === "object" && "fingerprint" in hint && Array.isArray(hint.fingerprint) ? [hint.fingerprint] : [],
      );

    expect(captureExceptionFingerprints).toEqual([["{{ default }}", "unknown"]]);
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ name: "ContractFunctionExecutionError", functionName: "withdraw" }),
      expect.objectContaining({ level: "error", fingerprint: ["{{ default }}", "unknown"] }),
    );
  });

  it("fingerprints withdraw outer catch as unknown", async () => {
    vi.mocked(continueTrace).mockImplementationOnce(() => {
      throw new Error("withdraw outer catch failed");
    });

    await appClient.index.$post(legacyPayload(4_000_000n));

    await vi.waitUntil(
      () =>
        vi
          .mocked(captureException)
          .mock.calls.some(
            ([error, hint]) =>
              error instanceof Error &&
              error.message === "withdraw outer catch failed" &&
              typeof hint === "object" &&
              "fingerprint" in hint &&
              Array.isArray(hint.fingerprint) &&
              hint.fingerprint.includes("unknown"),
          ),
      26_666,
    );

    const captureExceptionFingerprints = vi
      .mocked(captureException)
      .mock.calls.flatMap(([, hint]) =>
        typeof hint === "object" && "fingerprint" in hint && Array.isArray(hint.fingerprint) ? [hint.fingerprint] : [],
      );

    expect(captureExceptionFingerprints).toEqual([["{{ default }}", "unknown"]]);
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: "withdraw outer catch failed" }),
      expect.objectContaining({ level: "error", fingerprint: ["{{ default }}", "unknown"] }),
    );
  });
});

describe("offramp from the company balance", () => {
  const cryptoArgument = parse(validation.Address, padHex("0x5e8", { size: 20 }));
  const cbu = "2850590940090418135201";
  const quote = {
    type: "offramp",
    currency: "ARS",
    usdc: "2.449218",
    to: cbu,
    holder: { name: "PEREZ JUAN CARLOS", legalId: "20*******89" },
    price: "697.24",
    priceCode: "f29e7903-9431-4bf6-81b4-9287d5a3f6c3",
    priceExpireAt: "2026-12-22T15:47:04.448-03:00",
  };
  const created = { status: "STARTING" as const, details: {}, stages: {} };
  const refunded = {
    id: "6af4aa45204ef0670ed07817",
    numberId: "100069658",
    userExternalId: "Exactly-argentina",
    amount: "2.449218",
    created: true,
    status: "PENDING" as const,
  };

  beforeEach(() => {
    vi.spyOn(manteca, "checkCredit").mockReturnValue();
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement], CRYPTO_ARG: [cryptoArgument] });
    vi.spyOn(manteca, "refundPayment").mockResolvedValue(refunded);
    vi.spyOn(manteca, "topUp").mockResolvedValue();
    vi.spyOn(manteca, "getRefund").mockResolvedValue(null);
    vi.spyOn(manteca, "getOfframp").mockResolvedValue(null);
    vi.spyOn(manteca, "getDestination").mockResolvedValue({
      exchange: "ARGENTINA",
      asset: "ARS",
      destination: cbu,
      recipientName: quote.holder.name,
      recipientLegalId: quote.holder.legalId,
      accountType: "CBU",
    });
  });

  let worker: ReturnType<typeof createRampWorker>;

  beforeAll(async () => {
    worker = createRampWorker({ bullmq, database, manteca, onesignal: defaults.onesignal });
    await worker.ready;
  });

  afterAll(() => worker.close());

  afterEach(async () => {
    const delayed = await checks.getDelayed();
    await Promise.all(
      delayed
        .filter(({ data }) => data.kind === "offramp" && data.credential?.startsWith("block-offramp"))
        .map((job) => job.remove()),
    );
  });

  async function settle(receipt: TransactionReceipt, log: Log, network = firstNetwork) {
    const ids = parseEventLogs({ abi: entryPoint06Abi, eventName: "UserOperationEvent", logs: receipt.logs })
      .filter(({ args }) => args.success && decodeOfframpNonceKey(args.nonce))
      .map(({ args }) => args.userOpHash);
    const outcomes = new Map<string, number>();
    const settled = Promise.withResolvers<number>();
    const done = (job: Job<Check> | undefined, status: number) => {
      if (!job?.id || !ids.includes(job.id as Hash)) return;
      outcomes.set(job.id, status);
      if (outcomes.size === ids.length) settled.resolve([...outcomes.values()].includes(500) ? 500 : 200);
    };
    const completed = (job: Job<Check>) => done(job, 200);
    const failed = (job: Job<Check> | undefined) => done(job, 500);
    worker.queue.on("completed", completed);
    worker.queue.on("failed", failed);
    try {
      for (const id of ids) {
        const queued = await checks.getJob(id);
        if (queued && (await queued.isDelayed())) await queued.promote();
      }
      const response = await appClient.index.$post({
        ...withLogs([webhookLog(receipt, log)]),
        query: { chain: String(network.id) },
      });
      if (response.status !== 200 || ids.length === 0) return response;
      return { status: await settled.promise };
    } finally {
      worker.queue.off("completed", completed);
      worker.queue.off("failed", failed);
    }
  }

  async function payOfframp(credentialId: string, payload: null | object = quote, network = firstNetwork) {
    const externalId = `offramp-${randomUUID()}`;
    const payer = await createPayer(credentialId, network);
    if (payload) {
      await database.insert(transactions).values({ id: externalId, credentialId, hashes: [], payload });
    }
    const paid = await payFrom(payer, undefined, [cryptoArgument], [], encodeOfframpNonceKey(externalId));
    return { ...paid, externalId };
  }

  it("starts the payout at the locked price once the withdraw is onchain", async () => {
    const { account, receipt, withdraw, externalId, operation } = await payOfframp("block-offramp");
    const createOfframp = vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(created);
    const executePayment = vi.spyOn(manteca, "executePayment");
    const enqueue = vi.spyOn(pay, "enqueue");

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(200);
    expect(createOfframp).toHaveBeenCalledExactlyOnceWith({
      externalId,
      userAnyId: account.replace("0x", ""),
      asset: "USDC",
      against: "ARS",
      assetAmount: "2.449218",
      skipDeposit: true,
      disallowBalance: true,
      destination: { address: cbu, network: "BANK_TRANSFER" },
      priceCode: quote.priceCode,
    });
    expect(executePayment).not.toHaveBeenCalled();
    expect(manteca.checkCredit).toHaveBeenCalledExactlyOnceWith();
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(
      {
        kind: "offramp",
        account,
        chainId: chain.id,
        code: externalId,
        credential: "block-offramp",
        hash: receipt.transactionHash,
        timestamp: expect.any(Number) as unknown,
      },
      operation.args.userOpHash,
      0,
    );
    await expect(checks.getJob(operation.args.userOpHash)).resolves.toMatchObject({
      opts: { backoff: { type: "capped" } },
    });
    expect(captureException).not.toHaveBeenCalled();
    await expect(read(externalId)).resolves.toStrictEqual({
      id: externalId,
      cardId: null,
      credentialId: "block-offramp",
      hashes: [receipt.transactionHash],
      payload: {
        ...quote,
        status: "ACTIVE",
        chainId: chain.id,
        provider: "manteca",
        operation: operation.args.userOpHash,
        assets: "2449218",
        quote: 697.24,
      },
    });
  });

  it("sells at the lock a refresh stored before the claim", async () => {
    const { receipt, withdraw, externalId } = await payOfframp("block-offramp-refresh");
    const fresh = { price: "700.10", priceCode: "0d7a6f0e-1c5e-4d36-9b2e-2f6d1b1a9c11" };
    const findFirst = database.query.transactions.findFirst.bind(database.query.transactions);
    vi.spyOn(database.query.transactions, "findFirst").mockImplementationOnce(((
      ...parameters: Parameters<typeof findFirst>
    ) =>
      findFirst(...parameters).then(async (row) => {
        await database
          .update(transactions)
          .set({ payload: sql`${transactions.payload} || ${JSON.stringify(fresh)}::jsonb` })
          .where(eq(transactions.id, externalId));
        return row;
      })) as typeof findFirst);
    const createOfframp = vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(created);

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(200);
    expect(createOfframp).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ externalId, priceCode: fresh.priceCode }),
    );
    await expect(read(externalId)).resolves.toMatchObject({ payload: { ...fresh, quote: 700.1 } });
  });

  it("keeps the market sale of a delivery that claimed first", async () => {
    const { receipt, withdraw, externalId, operation } = await payOfframp("block-offramp-race");
    const findFirst = database.query.transactions.findFirst.bind(database.query.transactions);
    vi.spyOn(database.query.transactions, "findFirst").mockImplementationOnce(((
      ...parameters: Parameters<typeof findFirst>
    ) =>
      findFirst(...parameters).then(async (row) => {
        await database
          .update(transactions)
          .set({
            hashes: [receipt.transactionHash],
            payload: sql`${transactions.payload} || ${JSON.stringify({ operation: operation.args.userOpHash })}::jsonb`,
          })
          .where(eq(transactions.id, externalId));
        return row;
      })) as typeof findFirst);
    vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(created);

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(200);
    await expect(read(externalId)).resolves.toStrictEqual({
      id: externalId,
      cardId: null,
      credentialId: "block-offramp-race",
      hashes: [receipt.transactionHash],
      payload: {
        ...quote,
        status: "ACTIVE",
        chainId: chain.id,
        provider: "manteca",
        operation: operation.args.userOpHash,
        assets: "2449218",
      },
    });
  });

  it("keeps the payout of a delivery that claimed first when the lookup changed", async () => {
    const { receipt, withdraw, externalId, operation } = await payOfframp("block-offramp-race-holder");
    const findFirst = database.query.transactions.findFirst.bind(database.query.transactions);
    vi.spyOn(database.query.transactions, "findFirst").mockImplementationOnce(((
      ...parameters: Parameters<typeof findFirst>
    ) =>
      findFirst(...parameters).then(async (row) => {
        await database
          .update(transactions)
          .set({
            hashes: [receipt.transactionHash],
            payload: sql`${transactions.payload} || ${JSON.stringify({ operation: operation.args.userOpHash, quote: 697.24 })}::jsonb`,
          })
          .where(eq(transactions.id, externalId));
        return row;
      })) as typeof findFirst);
    vi.mocked(manteca.getDestination).mockResolvedValueOnce({
      exchange: "ARGENTINA",
      asset: "ARS",
      destination: cbu,
      recipientName: "GOMEZ MARIA",
      recipientLegalId: "27*******41",
      accountType: "CBU",
    });
    const getOfframp = vi.spyOn(manteca, "getOfframp").mockResolvedValueOnce({ ...created, status: "ACTIVE" });
    const createOfframp = vi.spyOn(manteca, "createOfframp");

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(200);
    expect(getOfframp).toHaveBeenCalledExactlyOnceWith(externalId);
    expect(createOfframp).not.toHaveBeenCalled();
    expect(sendPushNotificationMock).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    await expect(read(externalId)).resolves.toStrictEqual({
      id: externalId,
      cardId: null,
      credentialId: "block-offramp-race-holder",
      hashes: [receipt.transactionHash],
      payload: {
        ...quote,
        status: "ACTIVE",
        chainId: chain.id,
        provider: "manteca",
        operation: operation.args.userOpHash,
        assets: "2449218",
        quote: 697.24,
      },
    });
  });

  it("leaves an offramp withdraw that reverted in the bundle", async () => {
    const [paid, reverted] = [`offramp-${randomUUID()}`, `offramp-${randomUUID()}`];
    const payer = await createPayer("block-offramp-bundle");
    await database.insert(transactions).values([
      { id: paid, credentialId: "block-offramp-bundle", hashes: [], payload: quote },
      { id: reverted, credentialId: "block-offramp-bundle", hashes: [], payload: quote },
    ]);
    const { receipt, withdraw } = await payFrom(
      payer,
      undefined,
      [cryptoArgument],
      [
        {
          key: encodeOfframpNonceKey(reverted),
          receivers: [parse(validation.Address, padHex("0xa59", { size: 20 }))],
          reverts: true,
        },
      ],
      encodeOfframpNonceKey(paid),
    );
    const createOfframp = vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(created);

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(200);
    expect(createOfframp).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ externalId: paid }));
    expect(captureException).not.toHaveBeenCalled();
    await expect(read(reverted)).resolves.toStrictEqual({
      id: reverted,
      cardId: null,
      credentialId: "block-offramp-bundle",
      hashes: [],
      payload: quote,
    });
  });

  it("pays out a third party in argentina from the settlement for transfers", async () => {
    const sender = { legalId: "20123456789", name: "Juan", surname: "Pérez" }; // cspell:ignore Pérez
    const externalId = `offramp-${randomUUID()}`;
    const payer = await createPayer("block-offramp-ars-transfer");
    await database.insert(transactions).values({
      id: externalId,
      credentialId: "block-offramp-ars-transfer",
      hashes: [],
      payload: { ...quote, sender },
    });
    const { receipt, withdraw } = await payFrom(payer, undefined, [settlement], [], encodeOfframpNonceKey(externalId));
    const createOfframp = vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(created);

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(200);
    expect(createOfframp).toHaveBeenCalledExactlyOnceWith({
      externalId,
      userAnyId: payer.account.replace("0x", ""),
      asset: "USDC",
      against: "ARS",
      assetAmount: "2.449218",
      skipDeposit: true,
      disallowBalance: true,
      destination: { address: cbu, network: "BANK_TRANSFER" },
      sender: { legalIdNationality: "ARGENTINA", ...sender },
      recipient: { legalIdNationality: "ARGENTINA" },
      priceCode: quote.priceCode,
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("pays out in brazil with the origin declaration", async () => {
    vi.mocked(manteca.getSettlements)
      .mockReset()
      .mockResolvedValue({ CRYPTO_GLOBAL: [settlement] });
    const externalId = `offramp-${randomUUID()}`;
    const payer = await createPayer("block-offramp-brl");
    await database.insert(transactions).values({
      id: externalId,
      credentialId: "block-offramp-brl",
      hashes: [],
      payload: { ...quote, currency: "BRL", to: "juan@example.com", tin: "12345678909" },
    });
    const { receipt, withdraw } = await payFrom(payer, undefined, [settlement], [], encodeOfframpNonceKey(externalId));
    const createOfframp = vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(created);

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(200);
    expect(createOfframp).toHaveBeenCalledExactlyOnceWith({
      externalId,
      userAnyId: payer.account.replace("0x", ""),
      asset: "USDC",
      against: "BRL",
      assetAmount: "2.449218",
      skipDeposit: true,
      disallowBalance: true,
      originDeclaration: {
        ownerCategory: "NON_VASP", // cspell:ignore VASP
        type: "SELF_CUSTODY",
        holder: { personType: "REAL", isNational: true, legalId: "12345678909" },
      },
      destination: { address: "juan@example.com", network: "PIX" },
      priceCode: quote.priceCode,
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("sells at the market price when the price lock expired", async () => {
    const { receipt, withdraw, externalId } = await payOfframp("block-offramp-expired");
    const createOfframp = vi
      .spyOn(manteca, "createOfframp")
      .mockRejectedValueOnce(new Error("expired lock"))
      .mockResolvedValueOnce(created);

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(200);
    expect(createOfframp).toHaveBeenCalledTimes(2);
    expect(createOfframp.mock.calls[0]?.[0]).toMatchObject({ externalId, priceCode: quote.priceCode });
    expect(createOfframp.mock.calls[1]?.[0]).not.toHaveProperty("priceCode");
    expect(captureException).not.toHaveBeenCalled();
    await expect(read(externalId)).resolves.toMatchObject({ payload: { status: "ACTIVE" } });
    await expect(read(externalId).then((row) => row?.payload)).resolves.not.toHaveProperty("quote");
  });

  it("drops the locked price before a market sale whose answer is lost", async () => {
    const { receipt, withdraw, externalId } = await payOfframp("block-offramp-lost");
    const error = new ServiceError("Manteca", 502, "bad gateway");
    vi.spyOn(manteca, "createOfframp").mockRejectedValueOnce(new Error("expired lock")).mockRejectedValueOnce(error);

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(500);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
      level: "error",
      contexts: { offramp: { id: externalId, hash: receipt.transactionHash } },
    });
    await expect(read(externalId).then((row) => row?.payload)).resolves.not.toHaveProperty("quote");
  });

  it("refunds the usdc of a payout manteca refuses from the company", async () => {
    const reason = "blocked uif";
    const error = new Error(reason);
    const { account, receipt, withdraw, externalId } = await payOfframp("block-offramp-refusal");
    vi.spyOn(manteca, "createOfframp").mockRejectedValueOnce(error);

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(200);
    expect(manteca.refundPayment).toHaveBeenCalledExactlyOnceWith(externalId, account, 2_449_218n, "ARS", chain.id);
    expect(manteca.topUp).toHaveBeenCalledExactlyOnceWith(externalId, 2_449_218n, "ARS");
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
      level: "error",
      fingerprint: ["offramp-not-executed", reason],
      tags: { reason },
      contexts: {
        offramp: { id: externalId, account, transaction: receipt.transactionHash, assets: "2449218" },
      },
    });
    await expect(read(externalId)).resolves.toMatchObject({
      payload: {
        ...quote,
        status: "CANCELLED",
        provider: "manteca",
        assets: "2449218",
        quote: 697.24,
        rejected: reason,
        refund: refunded.id,
      },
    });
    expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
      userId: account,
      headings: t("Withdraw canceled"),
      contents: t("{{amount}} USDC is on its way back to your account.", { amount: f("2.449218") }),
      idempotencyKey: v5(`https://exact.ly/offramp/${externalId}/rejected`, v5.URL),
    });
  });

  it("keeps a refused payout an overlapping delivery refunded out of support", async () => {
    const error = new Error("invalid order size");
    const { account, receipt, withdraw, externalId } = await payOfframp("block-offramp-refunded-overlap");
    vi.spyOn(manteca, "createOfframp").mockRejectedValueOnce(error);
    vi.mocked(manteca.refundPayment).mockImplementationOnce(async () => {
      await database
        .update(transactions)
        .set({ payload: sql`${transactions.payload} || '{"refund":"6af4aa45204ef0670ed07817"}'::jsonb` })
        .where(eq(transactions.id, externalId));
      throw new Error("no funds");
    });

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(200);
    await expect(read(externalId)).resolves.toMatchObject({
      payload: { status: "CANCELLED", rejected: "invalid order size", refund: "6af4aa45204ef0670ed07817" },
    });
    await expect(read(externalId)).resolves.not.toHaveProperty("payload.support");
    expect(vi.mocked(captureException).mock.calls).toStrictEqual([
      [
        error,
        {
          level: "error",
          fingerprint: ["offramp-not-executed", "invalid order size"],
          tags: { reason: "invalid order size" },
          contexts: {
            offramp: { id: externalId, account, transaction: receipt.transactionHash, assets: "2449218" },
          },
        },
      ],
    ]);
    expect(manteca.topUp).not.toHaveBeenCalled();
    expect(sendPushNotificationMock).not.toHaveBeenCalled();
  });

  it.each(["no funds", "not supported currency"])(
    "asks for a manual refund of a refused payout when the company answers %s",
    async (cause) => {
      const reason = "invalid order size";
      const error = new Error(reason);
      const { account, receipt, withdraw, externalId } = await payOfframp(
        `block-offramp-${cause.replaceAll(" ", "-")}`,
      );
      vi.spyOn(manteca, "createOfframp").mockRejectedValueOnce(error);
      vi.mocked(manteca.refundPayment).mockRejectedValueOnce(new Error(cause));

      const response = await settle(receipt, withdraw);

      expect(response.status).toBe(200);
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([
        [
          error,
          {
            level: "error",
            fingerprint: ["offramp-not-executed", reason],
            tags: { reason },
            contexts: {
              offramp: { id: externalId, account, transaction: receipt.transactionHash, assets: "2449218" },
            },
          },
        ],
        [
          new Error(cause),
          {
            level: "error",
            fingerprint: ["offramp-refund-failed", cause],
            contexts: { offramp: { id: externalId, account, assets: "2449218", refund: `refund-${externalId}` } },
          },
        ],
      ]);
      await expect(read(externalId)).resolves.toMatchObject({
        payload: { status: "CANCELLED", rejected: reason, support: cause },
      });
      expect(vi.mocked(manteca.topUp).mock.calls).toStrictEqual(
        cause === "no funds" ? [[externalId, 2_449_218n, "ARS"]] : [],
      );
      expect(
        vi
          .mocked(manteca.topUp)
          .mock.invocationCallOrder.every(
            (order) => order > (sendPushNotificationMock.mock.invocationCallOrder[0] ?? Infinity),
          ),
      ).toBe(true);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Withdraw canceled"),
        contents: t("Contact support to recover your funds."),
        idempotencyKey: v5(`https://exact.ly/offramp/${externalId}/rejected`, v5.URL),
      });
    },
  );

  it("resumes the company refund of a refused payout on the retry without asking for the payout again", async () => {
    const { account, receipt, withdraw, externalId } = await payOfframp("block-offramp-refund-down");
    const failure = new Error("manteca down");
    const createOfframp = vi.spyOn(manteca, "createOfframp").mockRejectedValueOnce(new Error("blocked uif"));
    vi.mocked(manteca.refundPayment).mockRejectedValueOnce(failure);

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(500);
    expect(captureException).toHaveBeenLastCalledWith(failure, {
      level: "error",
      contexts: { offramp: { id: externalId, hash: receipt.transactionHash } },
    });
    await expect(read(externalId)).resolves.toMatchObject({
      payload: { status: "CANCELLED", rejected: "blocked uif" },
    });
    await expect(read(externalId).then((row) => row?.payload)).resolves.not.toHaveProperty("refund");
    expect(sendPushNotificationMock).not.toHaveBeenCalled();

    const again = await settle(receipt, withdraw);

    expect(again.status).toBe(200);
    expect(createOfframp).toHaveBeenCalledOnce();
    expect(manteca.refundPayment).toHaveBeenCalledTimes(2);
    await expect(read(externalId)).resolves.toMatchObject({
      payload: { status: "CANCELLED", rejected: "blocked uif", refund: refunded.id },
    });
    expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
      userId: account,
      headings: t("Withdraw canceled"),
      contents: t("{{amount}} USDC is on its way back to your account.", { amount: f("2.449218") }),
      idempotencyKey: v5(`https://exact.ly/offramp/${externalId}/rejected`, v5.URL),
    });
  });

  it("refuses a payout whose holder changed since the quote", async () => {
    const { receipt, withdraw, externalId } = await payOfframp("block-offramp-holder");
    vi.mocked(manteca.getDestination).mockResolvedValueOnce({
      exchange: "ARGENTINA",
      asset: "ARS",
      destination: cbu,
      recipientName: "GOMEZ MARIA",
      recipientLegalId: "27*******41",
      accountType: "CBU",
    });
    const getOfframp = vi.spyOn(manteca, "getOfframp").mockResolvedValueOnce(null);
    const createOfframp = vi.spyOn(manteca, "createOfframp");

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(200);
    expect(manteca.getDestination).toHaveBeenCalledExactlyOnceWith(cbu, "ARGENTINA");
    expect(getOfframp.mock.calls).toStrictEqual([[externalId], [externalId]]);
    expect(createOfframp).not.toHaveBeenCalled();
    await expect(read(externalId)).resolves.toMatchObject({
      payload: { status: "CANCELLED", rejected: "invalid destination" },
    });
  });

  it.each([
    ["STARTING", "ACTIVE"],
    ["COMPLETED", "COMPLETED"],
    ["CANCELLED", "CANCELLED"],
  ] as const)(
    "keeps the payout an overlapping delivery started instead of refunding the refusal, %s",
    async (state, status) => {
      const { account, receipt, withdraw, externalId } = await payOfframp(`block-offramp-overlap-${state}`);
      const error = new Error("blocked uif");
      vi.spyOn(manteca, "createOfframp").mockRejectedValueOnce(error);
      vi.mocked(manteca.getOfframp).mockResolvedValueOnce({ ...created, status: state });

      const response = await settle(receipt, withdraw);

      expect(response.status).toBe(200);
      expect(manteca.refundPayment).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([
        [
          error,
          {
            level: "error",
            fingerprint: ["offramp-not-executed", "blocked uif"],
            tags: { reason: "blocked uif" },
            contexts: {
              offramp: { id: externalId, account, transaction: receipt.transactionHash, assets: "2449218" },
            },
          },
        ],
        [
          new Error("offramp refused while manteca pays it"),
          {
            level: "warning",
            contexts: { offramp: { id: externalId, account, transaction: receipt.transactionHash } },
          },
        ],
      ]);
      await expect(read(externalId)).resolves.toMatchObject({ payload: { status } });
      await expect(read(externalId).then((row) => row?.payload)).resolves.not.toHaveProperty("rejected");
    },
  );

  it("keeps a payout manteca completed while the refusal read it in progress", async () => {
    const { receipt, withdraw, externalId } = await payOfframp("block-offramp-overlap-settled");
    vi.spyOn(manteca, "createOfframp").mockRejectedValueOnce(new Error("blocked uif"));
    vi.mocked(manteca.getOfframp).mockImplementationOnce(async () => {
      await database
        .update(transactions)
        .set({ payload: sql`${transactions.payload} || '{"status":"COMPLETED"}'::jsonb` })
        .where(eq(transactions.id, externalId));
      return created;
    });

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(200);
    expect(manteca.refundPayment).not.toHaveBeenCalled();
    await expect(read(externalId)).resolves.toMatchObject({ payload: { status: "COMPLETED" } });
    await expect(read(externalId).then((row) => row?.payload)).resolves.not.toHaveProperty("rejected");
  });

  it.each([
    ["at the price lock", "block-offramp-refused-locked", quote],
    ["at the market price", "block-offramp-refused-market", { ...quote, usdc: "2" }],
  ])(
    "creates no payout %s for an offramp an overlapping delivery refused and refunded",
    async (_, credentialId, payload) => {
      const { receipt, withdraw, externalId } = await payOfframp(credentialId, payload);
      const destination = await manteca.getDestination(cbu, "ARGENTINA");
      vi.mocked(manteca.getDestination).mockImplementationOnce(async () => {
        await database
          .update(transactions)
          .set({
            payload: sql`${transactions.payload} || '{"rejected":"blocked uif","status":"CANCELLED","refund":"withdraw"}'::jsonb`,
          })
          .where(eq(transactions.id, externalId));
        return destination;
      });
      const createOfframp = vi.spyOn(manteca, "createOfframp");

      const response = await settle(receipt, withdraw);

      expect(response.status).toBe(200);
      expect(createOfframp).not.toHaveBeenCalled();
      expect(manteca.refundPayment).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      await expect(read(externalId)).resolves.toMatchObject({
        payload: { rejected: "blocked uif", status: "CANCELLED", refund: "withdraw" },
      });
    },
  );

  it("retries the offramp while the refund an overlapping delivery started is still pending", async () => {
    const { receipt, withdraw, externalId } = await payOfframp("block-offramp-refund-pending");
    const destination = await manteca.getDestination(cbu, "ARGENTINA");
    vi.mocked(manteca.getDestination).mockImplementationOnce(async () => {
      await database
        .update(transactions)
        .set({ payload: sql`${transactions.payload} || '{"rejected":"blocked uif","status":"CANCELLED"}'::jsonb` })
        .where(eq(transactions.id, externalId));
      return destination;
    });
    const createOfframp = vi.spyOn(manteca, "createOfframp");

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(500);
    expect(createOfframp).not.toHaveBeenCalled();
    expect(manteca.refundPayment).not.toHaveBeenCalled();
    expect(sendPushNotificationMock).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledWith(new Error("offramp refund pending"), {
      level: "error",
      contexts: { offramp: { id: externalId, hash: receipt.transactionHash } },
    });
  });

  it("retries the offramp when both deliveries get the refusal and the other one's refund is still pending", async () => {
    const { receipt, withdraw, externalId } = await payOfframp("block-offramp-both-refused");
    const error = new Error("blocked uif");
    vi.spyOn(manteca, "createOfframp").mockImplementationOnce(async () => {
      await database
        .update(transactions)
        .set({ payload: sql`${transactions.payload} || '{"rejected":"blocked uif","status":"CANCELLED"}'::jsonb` })
        .where(eq(transactions.id, externalId));
      throw error;
    });

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(500);
    expect(manteca.refundPayment).not.toHaveBeenCalled();
    expect(sendPushNotificationMock).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledWith(new Error("offramp refund pending"), {
      level: "error",
      contexts: { offramp: { id: externalId, hash: receipt.transactionHash } },
    });
  });

  it("sells a withdraw above the quote at the market price", async () => {
    const { receipt, withdraw, externalId } = await payOfframp("block-offramp-above", { ...quote, usdc: "2" });
    const createOfframp = vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(created);

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(200);
    expect(createOfframp).toHaveBeenCalledOnce();
    expect(createOfframp.mock.calls[0]?.[0]).not.toHaveProperty("priceCode");
    await expect(read(externalId).then((row) => row?.payload)).resolves.not.toHaveProperty("quote");
  });

  it("sells a withdraw of an earlier quote of the attempt at the locked price", async () => {
    const { receipt, withdraw } = await payOfframp("block-offramp-earlier", {
      ...quote,
      usdc: "2",
      assetAmount: "1400",
      limit: "2.449218",
    });
    const createOfframp = vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(created);

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(200);
    expect(createOfframp).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ assetAmount: "2.449218", priceCode: quote.priceCode }),
    );
    expect(captureException).not.toHaveBeenCalled();
  });

  it("sells a withdraw above every quote of the attempt at the market price", async () => {
    const { receipt, withdraw, externalId } = await payOfframp("block-offramp-above-limit", {
      ...quote,
      usdc: "2",
      assetAmount: "1400",
      limit: "2.4",
    });
    const createOfframp = vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(created);

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(200);
    expect(createOfframp).toHaveBeenCalledOnce();
    expect(createOfframp.mock.calls[0]?.[0]).not.toHaveProperty("priceCode");
    await expect(read(externalId).then((row) => row?.payload)).resolves.not.toHaveProperty("quote");
  });

  it("pays a holder manteca writes differently since the quote", async () => {
    const { receipt, withdraw } = await payOfframp("block-offramp-holder-format");
    vi.mocked(manteca.getDestination).mockResolvedValueOnce({
      exchange: "ARGENTINA",
      asset: "ARS",
      destination: cbu,
      recipientName: "Pérez Juan  Carlos",
      recipientLegalId: "20****89",
      accountType: "CBU",
    });
    const createOfframp = vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(created);

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(200);
    expect(createOfframp).toHaveBeenCalledOnce();
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a blocked operation",
      "block-offramp-blocked",
      new ServiceError("Manteca", 409, JSON.stringify({ internalStatus: "OPERATION_BLOCKED" })),
    ],
    ["a company balance without funds", "block-offramp-unfunded", new Error("offramp unfunded")],
  ])("retries the offramp on %s", async (_, credentialId, error) => {
    const { receipt, withdraw, externalId } = await payOfframp(credentialId);
    vi.spyOn(manteca, "createOfframp").mockRejectedValueOnce(error);

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(500);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
      level: "error",
      contexts: { offramp: { id: externalId, hash: receipt.transactionHash } },
    });
    await expect(read(externalId)).resolves.toMatchObject({ payload: { status: "ACTIVE" } });
    expect(sendPushNotificationMock).not.toHaveBeenCalled();
  });

  it("converts the deposits held for a refused payout", async () => {
    const { account, receipt, withdraw, externalId } = await payOfframp("block-offramp-held");
    vi.spyOn(manteca, "createOfframp").mockImplementationOnce(async () => {
      await database
        .update(transactions)
        .set({
          payload: sql`${transactions.payload} || ${JSON.stringify({ waiting: [{ id: "deposit", amount: "1000", asset: "ARS" }] })}::jsonb`,
        })
        .where(eq(transactions.id, externalId));
      throw new Error("blocked uif");
    });
    const convertFiat = vi.spyOn(manteca, "convertFiat").mockResolvedValueOnce(false);

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(200);
    expect(convertFiat).toHaveBeenCalledExactlyOnceWith(account.replace("0x", ""), expect.anything());
    await expect(read(externalId)).resolves.toMatchObject({ payload: { status: "CANCELLED" } });
  });

  it("reports a failed conversion of the deposits held for a refused payout", async () => {
    const { account, receipt, withdraw, externalId } = await payOfframp("block-offramp-held-failed");
    const failure = new Error("manteca");
    vi.spyOn(manteca, "createOfframp").mockImplementationOnce(async () => {
      await database
        .update(transactions)
        .set({
          payload: sql`${transactions.payload} || ${JSON.stringify({ waiting: [{ id: "deposit", amount: "1000", asset: "ARS" }] })}::jsonb`,
        })
        .where(eq(transactions.id, externalId));
      throw new Error("blocked uif");
    });
    vi.spyOn(manteca, "convertFiat").mockRejectedValueOnce(failure);

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(200);
    expect(captureException).toHaveBeenLastCalledWith(failure, {
      level: "error",
      contexts: { offramp: { id: externalId, account } },
    });
    expect(sendPushNotificationMock).toHaveBeenCalledOnce();
  });

  it("keeps a final status a refusal finds", async () => {
    const { receipt, withdraw, externalId } = await payOfframp("block-offramp-final");
    vi.spyOn(manteca, "createOfframp").mockImplementationOnce(async () => {
      await database
        .update(transactions)
        .set({ payload: sql`${transactions.payload} || '{"status":"COMPLETED"}'::jsonb` })
        .where(eq(transactions.id, externalId));
      throw new Error("blocked uif");
    });

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(200);
    await expect(read(externalId)).resolves.toMatchObject({ payload: { status: "COMPLETED" } });
    expect(sendPushNotificationMock).not.toHaveBeenCalled();
  });

  it("reports a refusal push that fails", async () => {
    const { receipt, withdraw } = await payOfframp("block-offramp-push");
    const failure = new Error("onesignal");
    vi.spyOn(manteca, "createOfframp").mockRejectedValueOnce(new Error("blocked uif"));
    sendPushNotificationMock.mockRejectedValueOnce(failure);

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(captureException).toHaveBeenLastCalledWith(failure, { level: "error" }));
  });

  it("keeps a refused offramp refused on a redelivery", async () => {
    const { receipt, operation, withdraw, externalId } = await payOfframp("block-offramp-refused");
    const refused = {
      ...quote,
      status: "CANCELLED",
      provider: "manteca",
      operation: operation.args.userOpHash,
      assets: "2449218",
      quote: 697.24,
      rejected: "blocked uif",
      refund: refunded.id,
    };
    await database
      .update(transactions)
      .set({ hashes: [receipt.transactionHash], payload: refused })
      .where(eq(transactions.id, externalId));
    const createOfframp = vi.spyOn(manteca, "createOfframp");

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(200);
    expect(createOfframp).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    expect(sendPushNotificationMock).not.toHaveBeenCalled();
    await expect(read(externalId)).resolves.toMatchObject({ hashes: [receipt.transactionHash], payload: refused });
  });

  it("executes a redelivered withdraw again", async () => {
    const { receipt, operation, withdraw, externalId } = await payOfframp("block-offramp-again");
    await database
      .update(transactions)
      .set({
        hashes: [receipt.transactionHash],
        payload: { ...quote, status: "ACTIVE", provider: "manteca", operation: operation.args.userOpHash },
      })
      .where(eq(transactions.id, externalId));
    const getOfframp = vi.spyOn(manteca, "getOfframp").mockResolvedValueOnce(null);
    const createOfframp = vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(created);

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(200);
    expect(getOfframp).toHaveBeenCalledExactlyOnceWith(externalId);
    expect(createOfframp).toHaveBeenCalledOnce();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("keeps a payout manteca accepted before the redelivery rechecks the destination", async () => {
    const { receipt, operation, withdraw, externalId } = await payOfframp("block-offramp-accepted");
    const active = { ...quote, status: "ACTIVE", provider: "manteca", operation: operation.args.userOpHash };
    await database
      .update(transactions)
      .set({ hashes: [receipt.transactionHash], payload: active })
      .where(eq(transactions.id, externalId));
    vi.spyOn(manteca, "getOfframp").mockResolvedValueOnce({ ...created, externalId });
    const createOfframp = vi.spyOn(manteca, "createOfframp");

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(200);
    expect(manteca.getDestination).not.toHaveBeenCalled();
    expect(createOfframp).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    expect(sendPushNotificationMock).not.toHaveBeenCalled();
    await expect(read(externalId)).resolves.toMatchObject({ payload: active });
    await expect(read(externalId).then((stored) => stored?.payload)).resolves.not.toHaveProperty("quote");
  });

  it("reports a second withdraw of the same offramp", async () => {
    const externalId = `offramp-${randomUUID()}`;
    const payer = await createPayer("block-offramp-twice");
    await database
      .insert(transactions)
      .values({ id: externalId, credentialId: "block-offramp-twice", hashes: [], payload: quote });
    const key = encodeOfframpNonceKey(externalId);
    const { account, receipt, operations, withdraw } = await payFrom(
      payer,
      undefined,
      [cryptoArgument],
      [{ key, receivers: [cryptoArgument] }],
      key,
    );
    const createOfframp = vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(created);

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(200);
    expect(createOfframp).toHaveBeenCalledOnce();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("offramp withdrawn twice"), {
      level: "error",
      contexts: { offramp: { id: externalId, account, transaction: receipt.transactionHash, assets: "2449218" } },
    });
    await expect(read(externalId)).resolves.toMatchObject({
      hashes: [receipt.transactionHash],
      payload: { operation: operations[0]?.args.userOpHash, assets: "2449218" },
    });
  });

  it("retries the offramp when manteca fails", async () => {
    const { receipt, withdraw, externalId } = await payOfframp("block-offramp-retry");
    const error = new ServiceError("Manteca", 502, "bad gateway");
    const createOfframp = vi.spyOn(manteca, "createOfframp").mockRejectedValue(error);

    const response = await settle(receipt, withdraw);
    const retried = await settle(receipt, withdraw);

    expect(response.status).toBe(500);
    expect(retried.status).toBe(500);
    expect(createOfframp).toHaveBeenCalledTimes(2);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
      level: "error",
      contexts: { offramp: { id: externalId, hash: receipt.transactionHash } },
    });
  });

  it("retries the offramp when the settlements can't be read", async () => {
    const { receipt, withdraw, externalId } = await payOfframp("block-offramp-settlements");
    const failure = new Error("company");
    vi.mocked(manteca.getSettlements).mockReset().mockRejectedValue(failure);
    const createOfframp = vi.spyOn(manteca, "createOfframp");

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(500);
    expect(createOfframp).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledWith(failure, {
      level: "error",
      contexts: { offramp: { id: externalId, hash: receipt.transactionHash } },
    });
  });

  it("retries the offramp while its operation isn't found and reports it as an error after ten retries", async () => {
    const { receipt, withdraw, externalId, operation } = await payOfframp("block-offramp-missing");
    const createOfframp = vi.spyOn(manteca, "createOfframp");
    const { request } = publicClient;
    vi.spyOn(publicClient, "request").mockImplementation((parameters, options) =>
      (parameters as { method: string }).method === "eth_getUserOperationReceipt"
        ? Promise.resolve(null)
        : request(parameters, options),
    );

    const response = await settle(receipt, withdraw);
    const retried = await settle(receipt, withdraw);

    expect(response.status).toBe(500);
    expect(retried.status).toBe(500);
    expect(createOfframp).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("offramp operation not found"), {
      level: "warning",
      fingerprint: ["offramp-operation-not-found"],
      contexts: { offramp: { id: externalId, hash: receipt.transactionHash } },
    });

    await bullmq.hset(`bull:ramp:${operation.args.userOpHash}`, "attemptsMade", 10);
    const late = await settle(receipt, withdraw);
    await bullmq.hset(`bull:ramp:${operation.args.userOpHash}`, "attemptsMade", 11);
    const later = await settle(receipt, withdraw);

    expect(late.status).toBe(500);
    expect(later.status).toBe(500);
    expect(captureException).toHaveBeenCalledTimes(2);
    expect(captureException).toHaveBeenLastCalledWith(new Error("offramp operation not found"), {
      level: "error",
      fingerprint: ["offramp-operation-missing"],
      contexts: { offramp: { id: externalId, hash: receipt.transactionHash } },
    });
  });

  it.each([
    ["another sender", { sender: padHex("0xbad", { size: 20 }) }],
    ["another offramp nonce", { nonce: toHex(BigInt(encodeOfframpNonceKey(`offramp-${randomUUID()}`)) << 64n) }],
  ])("reports an offramp whose operation has %s", async (mismatch, operation) => {
    const { account, receipt, withdraw, externalId } = await payOfframp(
      `block-offramp-${mismatch.replaceAll(" ", "-")}`,
    );
    const createOfframp = vi.spyOn(manteca, "createOfframp");
    const { request } = publicClient;
    vi.spyOn(publicClient, "request").mockImplementation((parameters, options) =>
      (parameters as { method: string }).method === "eth_getUserOperationReceipt"
        ? request(parameters, options).then((found) => ({ ...(found as object), ...operation }))
        : request(parameters, options),
    );

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(200);
    expect(createOfframp).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("offramp operation mismatch"), {
      level: "error",
      fingerprint: ["offramp-operation-mismatch"],
      contexts: { offramp: { id: externalId, account, transaction: receipt.transactionHash, success: true } },
    });
  });

  it("tells support and the user about an offramp out of attempts", async () => {
    const account = padHex("0xa11", { size: 20 });
    const externalId = `offramp-${randomUUID()}`;
    const hash = padHex("0x1", { size: 32 });
    const error = new Error("manteca down");
    const job = {
      attemptsMade: attempts,
      data: { kind: "offramp", account, code: externalId, credential: "block-offramp-final", hash, timestamp: 0 },
      finishedOn: Date.now(),
      id: padHex("0x2", { size: 32 }),
      name: "ramp",
      opts: { attempts },
    };
    sendPushNotificationMock.mockResolvedValue({});

    worker.queue.emit("failed", job as Job<Check>, error, "active");

    await vi.waitFor(() =>
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Withdrawal in progress"),
        contents: t("We're checking your withdrawal. Contact support if it doesn't arrive."),
        idempotencyKey: v5(`https://exact.ly/offramp/${externalId}/failed`, v5.URL),
      }),
    );
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
      level: "error",
      fingerprint: ["offramp-failed"],
      contexts: { offramp: { id: externalId, account, hash, attempts } },
    });
  });

  it("stops an offramp from a network without a deployment and tells support and the user", async () => {
    const { account, receipt, operation, externalId } = await payOfframp("block-offramp-unknown-network");
    const createOfframp = vi.spyOn(manteca, "createOfframp");
    sendPushNotificationMock.mockResolvedValue({});
    const ended = Promise.withResolvers<Job<Check>>();
    const failed = (job: Job<Check> | undefined) => {
      if (job?.id === operation.args.userOpHash) ended.resolve(job);
    };
    worker.queue.on("failed", failed);
    onTestFinished(() => {
      worker.queue.off("failed", failed);
    });

    await pay.enqueue(
      {
        kind: "offramp",
        account: parse(validation.Address, account),
        chainId: 1,
        code: externalId,
        credential: "block-offramp-unknown-network",
        hash: receipt.transactionHash,
        timestamp: 0,
      },
      operation.args.userOpHash,
      0,
    );
    const job = await ended.promise;

    await expect(job.getState()).resolves.toBe("failed");
    expect(job.attemptsMade).toBe(1);
    expect(createOfframp).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Withdrawal in progress"),
        contents: t("We're checking your withdrawal. Contact support if it doesn't arrive."),
        idempotencyKey: v5(`https://exact.ly/offramp/${externalId}/failed`, v5.URL),
      }),
    );
    expect(captureException).toHaveBeenCalledWith(new UnrecoverableError("unsupported offramp network"), {
      level: "error",
      fingerprint: ["offramp-failed"],
      contexts: { offramp: { id: externalId, account, hash: receipt.transactionHash, attempts: 1 } },
    });
  });

  it("reports a withdraw to the settlement of an offramp without a quote", async () => {
    const { account, receipt, withdraw, externalId } = await payOfframp("block-offramp-unquoted", null);
    const createOfframp = vi.spyOn(manteca, "createOfframp");

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(200);
    expect(createOfframp).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      new Error("usdc sent to settlement without offramp quote"),
      {
        level: "error",
        contexts: { offramp: { id: externalId, account, transaction: receipt.transactionHash } },
      },
    );
  });

  it("refunds on its own network an offramp withdraw from another network that manteca refuses", async () => {
    const reason = "blocked uif";
    const error = new Error(reason);
    const { account, receipt, operation, externalId } = await payOfframp("block-offramp-network");
    const network = [...chains.keys()].find((id) => id !== chain.id);
    const remote = network === undefined ? undefined : clients.get(network);
    const deployment = network === undefined ? undefined : chains.get(network);
    if (network === undefined || !remote || !deployment) throw new Error("missing second network");
    const market = padHex("0xba5e", { size: 20 });
    const get = chains.get.bind(chains);
    vi.spyOn(chains, "get").mockImplementation((id) =>
      id === network ? { ...deployment, marketUSDC: market } : get(id),
    );
    const request = vi.spyOn(remote, "request").mockImplementation((parameters, options) =>
      publicClient.request(parameters, options).then((found) =>
        (parameters as { method: string }).method === "eth_getUserOperationReceipt"
          ? {
              ...(found as { logs: Log[] }),
              logs: (found as { logs: Log[] }).logs.map((log) =>
                isAddressEqual(log.address, marketUSDCAddress) ? { ...log, address: market } : log,
              ),
            }
          : found,
      ),
    );
    vi.spyOn(manteca, "createOfframp").mockRejectedValueOnce(error);
    const settled = Promise.withResolvers<Job<Check>>();
    const completed = (job: Job<Check>) => {
      if (job.id === operation.args.userOpHash) settled.resolve(job);
    };
    worker.queue.on("completed", completed);
    onTestFinished(() => {
      worker.queue.off("completed", completed);
    });

    await pay.enqueue(
      {
        kind: "offramp",
        account: parse(validation.Address, account),
        chainId: network,
        code: externalId,
        credential: "block-offramp-network",
        hash: receipt.transactionHash,
        timestamp: 0,
      },
      operation.args.userOpHash,
      0,
    );
    await settled.promise;

    expect(request).toHaveBeenCalledWith(
      { method: "eth_getUserOperationReceipt", params: [operation.args.userOpHash] },
      expect.anything(),
    );
    expect(manteca.getSettlements).toHaveBeenCalledWith(network);
    expect(manteca.refundPayment).toHaveBeenCalledExactlyOnceWith(externalId, account, 2_449_218n, "ARS", network);
    await expect(read(externalId)).resolves.toMatchObject({
      payload: { chainId: network, status: "CANCELLED", rejected: reason, refund: refunded.id },
    });
  });

  it("refunds an offramp withdraw received on another network where it was sent", async () => {
    const reason = "blocked uif";
    const { account, receipt, operation, withdraw, externalId } = await payOfframp(
      "block-offramp-second-network",
      quote,
      secondNetwork,
    );
    const createOfframp = vi.spyOn(manteca, "createOfframp").mockRejectedValueOnce(new Error(reason));

    const response = await settle(receipt, withdraw, secondNetwork);

    expect(response.status).toBe(200);
    expect(createOfframp).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ externalId, assetAmount: "2.449218" }),
    );
    expect(manteca.refundPayment).toHaveBeenCalledExactlyOnceWith(
      externalId,
      account,
      2_449_218n,
      "ARS",
      secondNetwork.id,
    );
    await expect(read(externalId)).resolves.toMatchObject({
      hashes: [receipt.transactionHash],
      payload: {
        assets: "2449218",
        chainId: secondNetwork.id,
        operation: operation.args.userOpHash,
        refund: refunded.id,
        rejected: reason,
        status: "CANCELLED",
      },
    });
  });

  it("backs off offramp retries from a second up to ten minutes", async () => {
    const { account, receipt, operation, externalId } = await payOfframp("block-offramp-backoff");
    vi.spyOn(manteca, "createOfframp").mockRejectedValue(new ServiceError("Manteca", 502, "bad gateway"));
    const retried = Promise.withResolvers<Job<Check>>();
    const failed = (job: Job<Check> | undefined) => {
      if (job?.id === operation.args.userOpHash) retried.resolve(job);
    };
    worker.queue.on("failed", failed);
    onTestFinished(async () => {
      worker.queue.off("failed", failed);
      await checks.getJob(operation.args.userOpHash).then((job) => job?.remove());
    });

    await pay.enqueue(
      {
        kind: "offramp",
        account: parse(validation.Address, account),
        chainId: chain.id,
        code: externalId,
        credential: "block-offramp-backoff",
        hash: receipt.transactionHash,
        timestamp: 0,
      },
      operation.args.userOpHash,
      0,
    );
    const job = await retried.promise;

    await expect(job.getState()).resolves.toBe("delayed");
    expect(job.delay).toBe(1000);
    expect(
      [1, 2, 10, 11, 1008].map((attemptsMade) => worker.queue.opts.settings?.backoffStrategy?.(attemptsMade, "capped")),
    ).toStrictEqual([1000, 2000, 512_000, 600_000, 600_000]);
  });

  it("reports a withdraw to the settlement of another currency", async () => {
    const { account, receipt, withdraw, externalId } = await payOfframp("block-offramp-currency", {
      ...quote,
      currency: "COP",
      to: "@perez2025",
    });
    const createOfframp = vi.spyOn(manteca, "createOfframp");

    const response = await settle(receipt, withdraw);

    expect(response.status).toBe(200);
    expect(createOfframp).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      new Error("usdc sent to settlement without offramp quote"),
      {
        level: "error",
        contexts: { offramp: { id: externalId, account, transaction: receipt.transactionHash } },
      },
    );
  });
});

describe("pay", () => {
  const code = "8d0f05d6-fb17-4adc-8003-de9a0ec9c77a";
  const nonce = BigInt(encodeNonceKey(code)) << 64n;
  let payer: validation.Address;
  let signer: Parameters<typeof payFrom>[0];
  let userOpHash: Hash;
  let hash: Hash;
  let payment: Parameters<typeof withLogs>[0][number];
  const lock = {
    code,
    type: "QR3",
    companyId: "68a6270d62a6d9f582f40c00",
    userId: "6adff39f0ee31861fc20cdaf",
    userNumberId: "100114168",
    userExternalId: "Exactly-argentina",
    sender: { exchange: "ARGENTINA", legalId: "30123456", name: "Jane", surname: "Doe" },
    paymentRecipientName: "Ricardo Fort",
    paymentRecipientLegalId: "20505736195",
    paymentAssetAmount: "1706.37",
    paymentAsset: "ARS",
    paymentPrice: "696.70000000",
    paymentAgainstAmount: "2.44921774",
    expireAt: "2026-11-11T11:33:26.000-03:00",
    creationTime: "2026-11-11T11:28:26.096-03:00",
  };
  const summary = {
    amount: lock.paymentAssetAmount,
    currency: lock.paymentAsset,
    merchant: lock.paymentRecipientName,
    usd: lock.paymentAgainstAmount,
  };
  const synthetic = {
    id: "synthetic",
    numberId: "70009",
    externalId: zeroHash as Hash,
    status: "STARTING" as const,
    type: "QR3_PAYMENT",
  };
  const stranger = getAddress(padHex("0x57a", { size: 20 }));
  const timestamp = 1_796_126_400;
  let sampled = 0;

  beforeAll(async () => {
    const { account, network, owner, receipt, operation, withdraw } = await payOnchain("block-pay", code);
    payer = parse(validation.Address, account);
    signer = { account, network, owner };
    userOpHash = operation.args.userOpHash;
    hash = receipt.transactionHash;
    payment = webhookLog(receipt, withdraw);
    synthetic.externalId = userOpHash;
  });

  let enqueue: MockInstance<typeof pay.enqueue>;

  beforeEach(() => {
    vi.setSystemTime(timestamp * 1000);
    enqueue = vi.spyOn(pay, "enqueue");
    vi.spyOn(manteca, "checkCredit").mockReturnValue();
    vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
    vi.spyOn(manteca, "getRefund").mockResolvedValue(null);
  });

  afterEach(() => vi.useRealTimers());

  afterEach(() => Promise.all(enqueue.mock.calls.map(([, id]) => checks.remove(id))));

  it("executes a payment made onchain", async () => {
    const { account, receipt, operation, withdraw } = await payOnchain("block-pay-onchain", code);
    const getSettlements = vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    const getPaymentLock = vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(lock);
    const getAccount = vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
    const getSettlement = vi.spyOn(manteca, "getSettlement");
    const executePayment = vi.spyOn(manteca, "executePayment").mockResolvedValueOnce(synthetic);
    const publish = vi.spyOn(redis, "publish");

    const response = await appClient.index.$post(
      withLogs([
        {
          topics: withdraw.topics as [Hex, ...Hex[]],
          data: withdraw.data,
          account: { address: withdraw.address },
          transaction: { hash: receipt.transactionHash },
        },
      ]),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({});
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      "pay",
      payEvent(account, { userOpHash: operation.args.userOpHash, id: synthetic.id, status: synthetic.status }),
    );
    expect(getSettlements).toHaveBeenCalledOnce();
    expect(getPaymentLock).toHaveBeenCalledExactlyOnceWith(code);
    expect(getAccount).toHaveBeenCalledExactlyOnceWith("block-pay-onchain", "pay");
    expect(getSettlement).not.toHaveBeenCalled();
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(
      {
        account,
        expireAt: lock.expireAt,
        lockedAt: lock.creationTime,
        amount: "2449218",
        payment: summary,
        code,
        timestamp,
        withdraws: [{ receiver: settlement, assets: "2449218" }],
      },
      operation.args.userOpHash,
      900_000,
    );
    expect(executePayment).toHaveBeenCalledExactlyOnceWith(code, operation.args.userOpHash);
    expect(manteca.checkCredit).not.toHaveBeenCalled();
    expect(core.captureException).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["one maturity", [2_449_218n], 0n],
    ["installments", [816_406n, 816_406n, 816_406n], 0n],
    ["installments and a withdraw", [1_000_000n, 1_000_000n], 449_218n],
  ] as const)("executes a payment borrowed in %s onchain", async (_, amounts, withdrawn) => {
    const id = `block-pay-borrow-${amounts.length}-${withdrawn}`;
    const { account, receipt, operation } = await borrowOnchain(id, code, amounts, withdrawn);
    const funding = outflows(receipt.logs, marketUSDCAddress);
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    const getPaymentLock = vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(lock);
    vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
    const executePayment = vi.spyOn(manteca, "executePayment").mockResolvedValueOnce(synthetic);
    const publish = vi.spyOn(redis, "publish");

    const response = await appClient.index.$post(
      withLogs(
        funding.map(({ topics, data, address }) => ({
          topics: topics as [Hex, ...Hex[]],
          data,
          account: { address },
          transaction: { hash: receipt.transactionHash },
        })),
      ),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({});
    expect(funding.map(({ eventName }) => eventName)).toStrictEqual([
      ...(withdrawn > 0n ? ["Withdraw"] : []),
      ...amounts.map(() => "BorrowAtMaturity"),
    ]);
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      "pay",
      payEvent(account, { userOpHash: operation.args.userOpHash, id: synthetic.id, status: synthetic.status }),
    );
    expect(getPaymentLock).toHaveBeenCalledExactlyOnceWith(code);
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(
      {
        account,
        expireAt: lock.expireAt,
        lockedAt: lock.creationTime,
        amount: "2449218",
        payment: summary,
        code,
        timestamp,
        withdraws: funding.map(({ args: { assets } }) => ({ receiver: settlement, assets: String(assets) })),
      },
      operation.args.userOpHash,
      900_000,
    );
    expect(executePayment).toHaveBeenCalledExactlyOnceWith(code, operation.args.userOpHash);
    await expect(read(operation.args.userOpHash)).resolves.toMatchObject({
      credentialId: id,
      hashes: [receipt.transactionHash, zeroHash, zeroHash],
      payload: {
        type: "pay",
        bodies: [
          {
            withdraws: funding.map(({ logIndex, args: { assets } }) => ({
              id: `${chain.id}:${receipt.blockNumber}:${receipt.transactionIndex}:${logIndex}`,
              assets: String(assets),
            })),
          },
          { paymentAgainstAmount: lock.paymentAgainstAmount },
          { synthetic: synthetic.id },
        ],
      },
    });
    expect(core.captureException).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("ignores a borrow to a receiver other than a settlement", async () => {
    const getSettlements = vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    const getPaymentLock = vi.spyOn(manteca, "getPaymentLock");

    const response = await appClient.index.$post(
      withLogs([
        borrowLog({ receiver: stranger, borrower: payer, hash }),
        borrowLog({ receiver: stranger, borrower: payer, hash }),
      ]),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({});
    expect(getSettlements).toHaveBeenCalledOnce();
    expect(getPaymentLock).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("reads the status of a payment whose execution comes back cancelled", async () => {
    const { account, receipt, operation, withdraw } = await payOnchain("block-pay-cancelled", code);
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(lock);
    vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
    vi.spyOn(manteca, "executePayment").mockResolvedValueOnce({ ...synthetic, status: "CANCELLED" });
    const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValue({ ...synthetic, status: "CANCELLED" });
    const publish = vi.spyOn(redis, "publish");

    const response = await appClient.index.$post(
      withLogs([
        {
          topics: withdraw.topics as [Hex, ...Hex[]],
          data: withdraw.data,
          account: { address: withdraw.address },
          transaction: { hash: receipt.transactionHash },
        },
      ]),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({});
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      "pay",
      payEvent(account, { userOpHash: operation.args.userOpHash, status: "REFUNDING" }),
    );
    expect(getSynthetic).not.toHaveBeenCalled();
    expect(core.captureException).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("executes a payment in a new currency against its entity settlement with automatic refund", async () => {
    const { account, receipt, operation, withdraw } = await payOnchain("block-pay-clp", code);
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ CRYPTO_GLOBAL: [settlement] });
    vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce({ ...lock, paymentAsset: "CLP" });
    vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
    const executePayment = vi.spyOn(manteca, "executePayment").mockResolvedValueOnce(synthetic);

    const response = await appClient.index.$post(
      withLogs([
        {
          topics: withdraw.topics as [Hex, ...Hex[]],
          data: withdraw.data,
          account: { address: withdraw.address },
          transaction: { hash: receipt.transactionHash },
        },
      ]),
    );

    expect(response.status).toBe(200);
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(
      {
        account,
        amount: "2449218",
        expireAt: lock.expireAt,
        lockedAt: lock.creationTime,
        payment: { ...summary, currency: "CLP" },
        code,
        timestamp,
        withdraws: [{ receiver: settlement, assets: "2449218" }],
      },
      operation.args.userOpHash,
      900_000,
    );
    expect(executePayment).toHaveBeenCalledExactlyOnceWith(code, operation.args.userOpHash);
    expect(core.captureException).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("executes a payment in the trace of its lock code", async () => {
    const traced = randomUUID();
    const traceId = traced.replaceAll("-", "");
    const { receipt, operation, withdraw } = await payOnchain("block-pay-trace", traced);
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce({ ...lock, code: traced });
    vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
    vi.spyOn(manteca, "executePayment").mockResolvedValueOnce(synthetic);
    const ended: core.Span[] = [];
    const off = core.getClient()?.on("spanEnd", (span) => ended.push(span));

    const [request, status] = await startSpan({ name: "block request" }, async (span) => {
      const response = await appClient.index.$post(
        withLogs([
          {
            topics: withdraw.topics as [Hex, ...Hex[]],
            data: withdraw.data,
            account: { address: withdraw.address },
            transaction: { hash: receipt.transactionHash },
          },
        ]),
      );
      return [span, response.status] as const;
    });
    off?.();

    expect(status).toBe(200);
    const executed = ended.find((span) => core.spanToJSON(span).name === "pay execute");
    expect(executed && core.spanToJSON(executed)).toMatchObject({
      trace_id: traceId,
      parent_span_id: traceId.slice(16),
      attributes: expect.objectContaining({
        "sentry.op": "pay.execute",
        "pay.code": traced,
        "pay.userOpHash": operation.args.userOpHash,
        "pay.hash": receipt.transactionHash,
        "pay.block": expect.any(Number) as number,
        "pay.latency": expect.any(Number) as number,
        "pay.currency": "ARS",
        "pay.paid": "2449218",
        "pay.refund": "automatic",
        "pay.outcome": "executed",
        "pay.synthetic": "synthetic",
      }) as unknown,
      links: [
        {
          trace_id: request.spanContext().traceId,
          span_id: request.spanContext().spanId,
          sampled: true,
          attributes: { "sentry.link.type": "request" },
        },
      ],
    });
    expect(core.spanToJSON(request).links).toStrictEqual([
      {
        trace_id: traceId,
        span_id: executed?.spanContext().spanId,
        sampled: true,
        attributes: { "sentry.link.type": "pay" },
      },
    ]);
    const job = await checks.getJob(operation.args.userOpHash);
    expect(job?.data.sentryTrace?.split("-")).toStrictEqual([traceId, expect.any(String), "1"]);
    expect(job?.data.sentryBaggage).toContain("sentry-sampled=true");
    expect(logger.info).toHaveBeenCalledWith("pay executed", {
      "pay.code": traced,
      "pay.userOpHash": operation.args.userOpHash,
    });
    expect(core.logger.warn).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("marks a payment whose lock expired as not executed on its span", async () => {
    const traced = randomUUID();
    const { account, receipt, operation, withdraw } = await payOnchain("block-pay-trace-expired", traced);
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(null);
    vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce(null);
    const executePayment = vi.spyOn(manteca, "executePayment");
    const publish = vi.spyOn(redis, "publish");
    const spans = recordSpans();

    const response = await appClient.index.$post(
      withLogs([
        {
          topics: withdraw.topics as [Hex, ...Hex[]],
          data: withdraw.data,
          account: { address: withdraw.address },
          transaction: { hash: receipt.transactionHash },
        },
      ]),
    );

    expect(response.status).toBe(200);
    expect(executePayment).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      "pay",
      payEvent(account, { userOpHash: operation.args.userOpHash, status: "REFUNDING" }),
    );
    const ended = spans();
    expectNotExecuted(ended, "expired", { "pay.code": traced, "pay.userOpHash": operation.args.userOpHash });
    expect(ended.find(({ attributes: { "sentry.op": op } }) => op === "pay.execute")?.trace_id).toBe(
      traced.replaceAll("-", ""),
    );
  });

  describe("transaction", () => {
    const projection = {
      paymentRecipientName: lock.paymentRecipientName,
      paymentRecipientLegalId: lock.paymentRecipientLegalId,
      paymentAssetAmount: lock.paymentAssetAmount,
      paymentAsset: lock.paymentAsset,
      paymentAgainstAmount: lock.paymentAgainstAmount,
      paymentPrice: lock.paymentPrice,
    };
    const merchant = { merchant: { name: "Ricardo Fort" }, amount: 1706.37, currency: "ARS", rate: 696.7 };

    it("keeps each payment of a bundle apart", async () => {
      const second = "0b7b3a52-3c55-4f0e-9d55-1f1a0e6f4a11";
      const { receipt, operations, withdraw, withdraws } = await payOnchain(
        "block-pay-bundle",
        code,
        [settlement, settlement, parse(validation.Address, padHex("0x5e8", { size: 20 }))],
        [{ code: second, receivers: [settlement] }],
      );
      const [first, other] = operations;
      if (!first || !other) throw new Error("missing operation");
      const before = await list("block-pay-bundle", ["sent"]);
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
      vi.spyOn(manteca, "getPaymentLock").mockImplementation((current) =>
        Promise.resolve({
          ...lock,
          code: current,
          paymentRecipientName: current === code ? "Ricardo Fort" : "Other Merchant",
          paymentAgainstAmount: "2.44921774",
        }),
      );
      vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
      vi.spyOn(manteca, "executePayment").mockImplementation((current) =>
        Promise.resolve({ ...synthetic, id: current }),
      );

      const delivered = await deliver(receipt, withdraw);
      const redelivered = await deliver(receipt, withdraw);

      expect(delivered.status).toBe(200);
      expect(redelivered.status).toBe(200);
      await expect(read(first.args.userOpHash)).resolves.toStrictEqual({
        id: first.args.userOpHash,
        cardId: null,
        credentialId: "block-pay-bundle",
        hashes: [receipt.transactionHash, zeroHash, zeroHash],
        payload: {
          type: "pay",
          bodies: [
            born(receipt, withdraws.slice(0, 2)),
            { ...projection, createdAt: new Date(timestamp * 1000).toISOString() },
            { synthetic: code, createdAt: new Date(timestamp * 1000).toISOString() },
          ],
        },
      });
      await expect(read(other.args.userOpHash)).resolves.toStrictEqual({
        id: other.args.userOpHash,
        cardId: null,
        credentialId: "block-pay-bundle",
        hashes: [receipt.transactionHash, zeroHash, zeroHash],
        payload: {
          type: "pay",
          bodies: [
            born(receipt, withdraws.slice(3)),
            {
              ...projection,
              paymentRecipientName: "Other Merchant",
              createdAt: new Date(timestamp * 1000).toISOString(),
            },
            { synthetic: second, createdAt: new Date(timestamp * 1000).toISOString() },
          ],
        },
      });
      expect(captureException).not.toHaveBeenCalled();
      expect(core.captureException).not.toHaveBeenCalled();

      const mantecaClient = testClient(
        createMantecaHook({
          database,
          manteca,
          mantecaWebhookKey: "manteca",
          onesignal: defaults.onesignal,
          pay,
          redis,
          sardine: createSardine("sardine", "https://sardine.test"),
          segment: createSegment("segment"),
        }).app,
      );
      const request = vi.spyOn(publicClient, "request").mockResolvedValue(null);
      for (const payload of [
        {
          event: "SYNTHETIC_STATUS_UPDATE",
          data: { id: code, externalId: first.args.userOpHash, status: "CANCELLED", type: "QR3_PAYMENT" },
        },
        {
          event: "WITHDRAW_STATUS_UPDATE",
          data: {
            id: "withdraw",
            externalId: `refund-${first.args.userOpHash}`,
            asset: "USDC",
            amount: "4.89",
            status: "CANCELLED",
          },
        },
      ]) {
        const response = await mantecaClient.index.$post({
          header: {
            "md-webhook-signature": createHmac("sha256", "manteca").update(JSON.stringify(payload)).digest("hex"),
          },
          json: payload as never,
        });
        expect(response.status).toBe(200);
      }
      await database.insert(transactions).values([
        {
          id: "block-pay-bundle-other-network",
          credentialId: "block-pay-bundle",
          hashes: [receipt.transactionHash],
          payload: { type: "pay", bodies: [{ withdraws: [{ id: "8453:1:0:0", assets: "1" }] }] },
        },
        { id: "block-pay-bundle-other", credentialId: "block-pay-bundle", hashes: [zeroHash], payload: {} },
        {
          id: "block-pay-bundle-reorged",
          credentialId: "block-pay-bundle",
          hashes: [zeroHash],
          payload: {
            type: "pay",
            bodies: [
              {
                createdAt: new Date(timestamp * 1000).toISOString(),
                withdraws: [
                  {
                    id: `${chain.id}:${receipt.blockNumber}:${receipt.transactionIndex}:${withdraws[2]?.logIndex}`,
                    assets: "1",
                  },
                ],
              },
            ],
          },
        },
        {
          id: "block-pay-bundle-bad",
          credentialId: "block-pay-bundle",
          hashes: [zeroHash],
          payload: { type: "pay", bodies: [{ paymentAssetAmount: "1.706,37" }] },
        },
      ]);
      request.mockRestore();
      const after = await list("block-pay-bundle");

      function item(index: number) {
        const log = withdraws[index];
        const found = before.find(({ id }) => id.endsWith(`:${receipt.transactionIndex}:${log?.logIndex}`));
        if (!found) throw new Error("missing send");
        return found;
      }
      expect(before).toHaveLength(4);
      expect(after.toSorted((a, b) => a.id.localeCompare(b.id))).toStrictEqual(
        [
          item(2),
          payItem(other.args.userOpHash, [item(3)], { ...merchant, merchant: { name: "Other Merchant" } }),
          payItem(first.args.userOpHash, [item(0), item(1)], { ...merchant, status: "CANCELLED", refund: "CANCELLED" }),
          payItem(
            "block-pay-bundle-reorged" as Hex,
            [],
            {},
            {
              timestamp: new Date(timestamp * 1000).toISOString(),
              transactionHash: zeroHash,
            },
          ),
        ].toSorted((a, b) => a.id.localeCompare(b.id)),
      );
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bad pay transaction"), {
        level: "error",
        contexts: {
          pay: {
            id: "block-pay-bundle-bad",
            nested: { "bodies.0.paymentAssetAmount": ['Invalid decimal: Received "1.706,37"'] },
          },
        },
      });
      expect(core.captureException).not.toHaveBeenCalled();
    });

    it.each([
      [
        "another payer",
        "rejected",
        { ...lock, sender: { ...lock.sender, legalId: "99999999" } },
        { cause: "payer", persona: "act_pay" },
        undefined,
      ],
      ["an expired lock", "expired", null, { cause: "expired" }, "expired"],
      [
        "an amount short of the lock",
        "short",
        { ...lock, paymentAgainstAmount: "3" },
        { cause: "amount", assets: "2449218", lock: "3" },
        undefined,
      ],
    ] as const)("records no acceptance for a payment with %s", async (_, id, paymentLock, rejection, rejected) => {
      const { receipt, operation, withdraw, withdraws } = await payOnchain(`block-pay-${id}`, code);
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(paymentLock);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
      const executePayment = vi.spyOn(manteca, "executePayment");
      const before = await list(`block-pay-${id}`, ["sent"]);

      const response = await deliver(receipt, withdraw);

      expect(response.status).toBe(200);
      expect(executePayment).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(core.captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay not executed"), {
        level: "info",
        fingerprint: ["pay-not-executed", "automatic"],
        tags: { cause: rejection.cause, refund: "automatic", userOpHash: operation.args.userOpHash },
        contexts: {
          payment: {
            ...rejection,
            account: operation.args.sender,
            amount: "2449218",
            code,
            refund: "automatic",
            userOpHash: operation.args.userOpHash,
          },
        },
      });
      await expect(read(operation.args.userOpHash)).resolves.toStrictEqual({
        id: operation.args.userOpHash,
        cardId: null,
        credentialId: `block-pay-${id}`,
        hashes: rejected ? [receipt.transactionHash, zeroHash] : [receipt.transactionHash],
        payload: {
          type: "pay",
          bodies: [
            born(receipt, withdraws),
            ...(rejected ? [{ rejected, createdAt: new Date(timestamp * 1000).toISOString() }] : []),
          ],
        },
      });
      await expect(list(`block-pay-${id}`)).resolves.toStrictEqual([payItem(operation.args.userOpHash, before)]);
    });

    it("adds the synthetic to the lock of an accepted payer once the execute answers", async () => {
      const { receipt, operation, withdraw, withdraws } = await payOnchain("block-pay-retried", code);
      const error = new ServiceError("Manteca", 503, "unavailable");
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue({ ...lock, paymentRecipientName: undefined });
      vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
      vi.spyOn(manteca, "executePayment").mockRejectedValueOnce(error).mockResolvedValue(synthetic);

      const before = await list("block-pay-retried", ["sent"]);

      const failed = await deliver(receipt, withdraw);
      const redelivered = await deliver(receipt, withdraw);

      expect(failed.status).toBe(500);
      expect(redelivered.status).toBe(200);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        tags: { userOpHash: operation.args.userOpHash },
        level: "error",
        contexts: { payment: { account: operation.args.sender, userOpHash: operation.args.userOpHash, code } },
      });
      expect(core.captureException).not.toHaveBeenCalled();
      const { paymentRecipientName: _, ...unnamed } = projection;
      const createdAt = new Date(timestamp * 1000).toISOString();
      await expect(read(operation.args.userOpHash)).resolves.toStrictEqual({
        id: operation.args.userOpHash,
        cardId: null,
        credentialId: "block-pay-retried",
        hashes: [receipt.transactionHash, zeroHash, zeroHash],
        payload: {
          type: "pay",
          bodies: [born(receipt, withdraws), { ...unnamed, createdAt }, { synthetic: synthetic.id, createdAt }],
        },
      });
      await expect(list("block-pay-retried")).resolves.toStrictEqual([
        payItem(operation.args.userOpHash, before, { amount: 1706.37, currency: "ARS", rate: 696.7 }),
      ]);
    });

    it("keeps the lock of an executed payment when the redelivery finds it expired", async () => {
      const { receipt, operation, withdraw, withdraws } = await payOnchain("block-pay-lost", code);
      const error = new ServiceError("Manteca", 503, "unavailable");
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(lock).mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(synthetic);
      vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
      const executePayment = vi.spyOn(manteca, "executePayment").mockRejectedValue(error);
      const before = await list("block-pay-lost", ["sent"]);

      const failed = await deliver(receipt, withdraw);
      const redelivered = await deliver(receipt, withdraw);

      expect(failed.status).toBe(500);
      expect(redelivered.status).toBe(200);
      expect(executePayment).toHaveBeenCalledExactlyOnceWith(code, operation.args.userOpHash);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        tags: { userOpHash: operation.args.userOpHash },
        level: "error",
        contexts: { payment: { account: operation.args.sender, userOpHash: operation.args.userOpHash, code } },
      });
      expect(core.captureException).not.toHaveBeenCalled();
      const createdAt = new Date(timestamp * 1000).toISOString();
      await expect(read(operation.args.userOpHash)).resolves.toStrictEqual({
        id: operation.args.userOpHash,
        cardId: null,
        credentialId: "block-pay-lost",
        hashes: [receipt.transactionHash, zeroHash, zeroHash],
        payload: {
          type: "pay",
          bodies: [born(receipt, withdraws), { ...projection, createdAt }, { synthetic: synthetic.id, createdAt }],
        },
      });
      await expect(list("block-pay-lost")).resolves.toStrictEqual([
        payItem(operation.args.userOpHash, before, merchant),
      ]);
    });

    it("ends an accepted payment when the redelivery finds its lock expired without a synthetic", async () => {
      const { receipt, operation, withdraw, withdraws } = await payOnchain("block-pay-unexecuted", code);
      const error = new ServiceError("Manteca", 503, "unavailable");
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(lock).mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
      const executePayment = vi.spyOn(manteca, "executePayment").mockRejectedValue(error);

      const failed = await deliver(receipt, withdraw);
      const redelivered = await deliver(receipt, withdraw);

      expect(failed.status).toBe(500);
      expect(redelivered.status).toBe(200);
      expect(executePayment).toHaveBeenCalledExactlyOnceWith(code, operation.args.userOpHash);
      expect(core.captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay not executed"), {
        level: "info",
        fingerprint: ["pay-not-executed", "automatic"],
        tags: { cause: "expired", refund: "automatic", userOpHash: operation.args.userOpHash },
        contexts: {
          payment: {
            cause: "expired",
            account: operation.args.sender,
            amount: "2449218",
            code,
            refund: "automatic",
            userOpHash: operation.args.userOpHash,
          },
        },
      });
      const createdAt = new Date(timestamp * 1000).toISOString();
      await expect(read(operation.args.userOpHash)).resolves.toStrictEqual({
        id: operation.args.userOpHash,
        cardId: null,
        credentialId: "block-pay-unexecuted",
        hashes: [receipt.transactionHash, zeroHash, zeroHash],
        payload: {
          type: "pay",
          bodies: [born(receipt, withdraws), { ...projection, createdAt }, { rejected: "expired", createdAt }],
        },
      });
    });

    it.each(["another", "the same"] as const)(
      "refreshes the receipt of a payment included again in %s transaction",
      async (transaction) => {
        const { receipt, operation, withdraw, withdraws } = await payOnchain(`block-pay-included-${transaction}`, code);
        vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
        vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(lock);
        vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
        vi.spyOn(manteca, "executePayment").mockResolvedValue(synthetic);
        const before = await list(`block-pay-included-${transaction}`, ["sent"]);
        const createdAt = new Date(timestamp * 1000).toISOString();
        const stale = { ...born({ ...receipt, blockNumber: receipt.blockNumber - 1n }, withdraws), createdAt };
        const refund = { refund: "PENDING", withdraw: "withdraw", amount: "1.0", createdAt };
        const stored = { type: "pay", bodies: [stale, refund] };
        const stamped = transaction === "another" ? padHex("0x1c", { size: 32 }) : receipt.transactionHash;
        await database.insert(transactions).values({
          id: operation.args.userOpHash,
          credentialId: `block-pay-included-${transaction}`,
          hashes: [stamped, zeroHash],
          payload: stored,
        });
        await expect(list(`block-pay-included-${transaction}`)).resolves.toStrictEqual([
          ...before,
          payItem(
            operation.args.userOpHash,
            [],
            { refund: "PENDING" },
            { timestamp: createdAt, transactionHash: stamped },
          ),
        ]);

        const response = await deliver(receipt, withdraw);

        expect(response.status).toBe(200);
        expect(captureException).not.toHaveBeenCalled();
        expect(core.captureException).not.toHaveBeenCalled();
        await expect(read(operation.args.userOpHash)).resolves.toStrictEqual({
          id: operation.args.userOpHash,
          cardId: null,
          credentialId: `block-pay-included-${transaction}`,
          hashes: [receipt.transactionHash, zeroHash, zeroHash, zeroHash],
          payload: {
            type: "pay",
            bodies: [
              { ...born(receipt, withdraws), createdAt },
              refund,
              { ...projection, createdAt },
              { synthetic: synthetic.id, createdAt },
            ],
          },
        });
        await expect(list(`block-pay-included-${transaction}`)).resolves.toStrictEqual([
          payItem(operation.args.userOpHash, before, { ...merchant, refund: "PENDING" }),
        ]);
      },
    );

    it("reports a payer with the same number from another country without executing", async () => {
      const { receipt, operation, withdraw, withdraws } = await payOnchain("block-pay-country", code);
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue({
        ...lock,
        sender: { ...lock.sender, exchange: "BRAZIL" },
      });
      vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
      const executePayment = vi.spyOn(manteca, "executePayment");

      const response = await deliver(receipt, withdraw);

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({});
      expect(executePayment).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(core.captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay not executed"), {
        level: "info",
        fingerprint: ["pay-not-executed", "automatic"],
        tags: { refund: "automatic", userOpHash: operation.args.userOpHash, cause: "payer" },
        contexts: {
          payment: {
            account: operation.args.sender,
            userOpHash: operation.args.userOpHash,
            amount: "2449218",
            code,
            cause: "payer",
            persona: "act_pay",
            refund: "automatic",
          },
        },
      });
      await expect(read(operation.args.userOpHash)).resolves.toStrictEqual({
        id: operation.args.userOpHash,
        cardId: null,
        credentialId: "block-pay-country",
        hashes: [receipt.transactionHash],
        payload: { type: "pay", bodies: [born(receipt, withdraws)] },
      });
    });

    it("keeps only the withdraws of a payment in a currency without settlement", async () => {
      const { receipt, operation, withdraw, withdraws } = await payOnchain("block-pay-currency", code);
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue({ ...lock, paymentAsset: "BRL" });
      vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
      const executePayment = vi.spyOn(manteca, "executePayment");

      const response = await deliver(receipt, withdraw);

      expect(response.status).toBe(500);
      expect(executePayment).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("not supported currency"), {
        tags: { userOpHash: operation.args.userOpHash },
        level: "error",
        contexts: { payment: { account: operation.args.sender, userOpHash: operation.args.userOpHash, code } },
      });
      expect(core.captureException).not.toHaveBeenCalled();
      await expect(read(operation.args.userOpHash)).resolves.toStrictEqual({
        id: operation.args.userOpHash,
        cardId: null,
        credentialId: "block-pay-currency",
        hashes: [receipt.transactionHash],
        payload: { type: "pay", bodies: [born(receipt, withdraws)] },
      });
    });

    it.each(["insert", "update"] as const)("pays once the transaction %s lands", async (method) => {
      const { receipt, operation, withdraw, withdraws } = await payOnchain(`block-pay-${method}`, code);
      const error = new Error("database down");
      const rejected = () => Promise.reject(error);
      vi.spyOn(database, method).mockReturnValueOnce({
        values: () => ({ onConflictDoUpdate: () => ({ returning: rejected }) }),
        set: () => ({ where: rejected }),
      } as never);
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(lock);
      vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
      const executePayment = vi.spyOn(manteca, "executePayment").mockResolvedValue(synthetic);

      const failed = await deliver(receipt, withdraw);

      expect(failed.status).toBe(500);
      expect(executePayment).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        tags: { userOpHash: operation.args.userOpHash },
        level: "error",
        contexts: {
          payment: { account: operation.args.sender, userOpHash: operation.args.userOpHash, code },
        },
      });
      expect(core.captureException).not.toHaveBeenCalled();

      const redelivered = await deliver(receipt, withdraw);

      expect(redelivered.status).toBe(200);
      expect(executePayment).toHaveBeenCalledExactlyOnceWith(code, operation.args.userOpHash);
      const createdAt = new Date(timestamp * 1000).toISOString();
      await expect(read(operation.args.userOpHash)).resolves.toStrictEqual({
        id: operation.args.userOpHash,
        cardId: null,
        credentialId: `block-pay-${method}`,
        hashes: [receipt.transactionHash, zeroHash, zeroHash],
        payload: {
          type: "pay",
          bodies: [born(receipt, withdraws), { ...projection, createdAt }, { synthetic: synthetic.id, createdAt }],
        },
      });
      expect(captureException).toHaveBeenCalledOnce();
    });

    it("pays a fresh payment without reading its rejection", async () => {
      const { receipt, operation, withdraw } = await payOnchain("block-pay-fresh-rejected-read", code);
      const select = vi.spyOn(database, "select");
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ CRYPTO_GLOBAL: [settlement] });
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue({ ...lock, paymentAsset: "BRL" });
      vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
      const executePayment = vi.spyOn(manteca, "executePayment").mockResolvedValue(synthetic);

      const response = await deliver(receipt, withdraw);

      expect(response.status).toBe(200);
      expect(select).not.toHaveBeenCalled();
      expect(executePayment).toHaveBeenCalledExactlyOnceWith(code, operation.args.userOpHash);
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["with automatic refund", [], new ServiceError("Manteca", 500, "internal")],
      [
        "without automatic refund",
        [new Error("queue down")],
        new ServiceError(
          "Manteca",
          400,
          JSON.stringify({ internalStatus: "INSUFFICIENT_CREDIT", message: "no credit" }),
        ),
      ],
    ] as const)("holds a redelivered payment %s when its rejection read fails", async (_, unqueued, first) => {
      const { receipt, operation, withdraw } = await payOnchain(`block-pay-held-${unqueued.length}`, code);
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(lock);
      vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
      const executePayment = vi
        .spyOn(manteca, "executePayment")
        .mockRejectedValueOnce(first)
        .mockResolvedValue(synthetic);
      for (const down of unqueued) enqueue.mockRejectedValue(down);
      await deliver(receipt, withdraw);
      vi.mocked(captureException).mockClear();
      vi.mocked(core.captureException).mockClear();
      const error = new Error("database down");
      vi.spyOn(database, "select").mockReturnValueOnce({
        from: () => ({ where: () => Promise.reject(error) }),
      } as never);

      const redelivered = await deliver(receipt, withdraw);

      expect(redelivered.status).toBe(500);
      expect(executePayment).toHaveBeenCalledExactlyOnceWith(code, operation.args.userOpHash);
      const context = {
        tags: { userOpHash: operation.args.userOpHash },
        level: "error",
        contexts: { payment: { account: operation.args.sender, userOpHash: operation.args.userOpHash, code } },
      };
      expect(vi.mocked(captureException).mock.calls).toStrictEqual(
        [...unqueued, error].map((failure) => [failure, context]),
      );
      expect(core.captureException).not.toHaveBeenCalled();
    });

    it("keeps a rejected payment without automatic refund unexecuted when its redelivery insert fails", async () => {
      const { receipt, operation, withdraw } = await payOnchain("block-pay-rejected-insert", code);
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(lock);
      vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
      const executePayment = vi
        .spyOn(manteca, "executePayment")
        .mockRejectedValueOnce(
          new ServiceError(
            "Manteca",
            400,
            JSON.stringify({ internalStatus: "INSUFFICIENT_CREDIT", message: "no credit" }),
          ),
        )
        .mockResolvedValue(synthetic);
      const unqueued = new Error("queue down");
      enqueue.mockRejectedValue(unqueued);
      await deliver(receipt, withdraw);
      vi.mocked(captureException).mockClear();
      vi.mocked(core.captureException).mockClear();
      const error = new Error("database down");
      vi.spyOn(database, "insert").mockReturnValueOnce({
        values: () => ({ onConflictDoUpdate: () => ({ returning: () => Promise.reject(error) }) }),
      } as never);

      const redelivered = await deliver(receipt, withdraw);

      expect(redelivered.status).toBe(500);
      expect(executePayment).toHaveBeenCalledExactlyOnceWith(code, operation.args.userOpHash);
      const context = {
        tags: { userOpHash: operation.args.userOpHash },
        level: "error",
        contexts: { payment: { account: operation.args.sender, userOpHash: operation.args.userOpHash, code } },
      };
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([
        [unqueued, context],
        [error, context],
      ]);
      expect(core.captureException).not.toHaveBeenCalled();
    });

    it.each(["insert", "update"] as const)(
      "pays a payment without automatic refund when its transaction %s fails",
      async (method) => {
        const { receipt, operation, withdraw, withdraws } = await payOnchain(`block-pay-manual-${method}`, code);
        const error = new Error("database down");
        const rejected = () => Promise.reject(error);
        vi.spyOn(database, method).mockReturnValueOnce({
          values: () => ({ onConflictDoUpdate: () => ({ returning: rejected }) }),
          set: () => ({ where: rejected }),
        } as never);
        vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
        vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(lock);
        vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
        const executePayment = vi.spyOn(manteca, "executePayment").mockResolvedValue(synthetic);
        const unqueued = new Error("queue down");
        enqueue.mockRejectedValueOnce(unqueued);

        const response = await deliver(receipt, withdraw);

        expect(response.status).toBe(500);
        expect(executePayment).toHaveBeenCalledExactlyOnceWith(code, operation.args.userOpHash);
        const context = {
          tags: { userOpHash: operation.args.userOpHash },
          level: "error",
          contexts: { payment: { account: operation.args.sender, userOpHash: operation.args.userOpHash, code } },
        };
        expect(vi.mocked(captureException).mock.calls).toStrictEqual([
          [unqueued, context],
          [error, context],
        ]);
        expect(core.captureException).not.toHaveBeenCalled();
        const createdAt = new Date(timestamp * 1000).toISOString();
        await expect(read(operation.args.userOpHash)).resolves.toStrictEqual(
          method === "insert"
            ? undefined
            : {
                id: operation.args.userOpHash,
                cardId: null,
                credentialId: `block-pay-manual-${method}`,
                hashes: [receipt.transactionHash, zeroHash],
                payload: { type: "pay", bodies: [born(receipt, withdraws), { synthetic: synthetic.id, createdAt }] },
              },
        );
      },
    );
  });

  it("executes a payment to a settlement that manteca lists after another one", async () => {
    const { receipt, operation, withdraw } = await payOnchain("block-pay-second-settlement", code);
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({
      WALLET_ARG: [parse(validation.Address, padHex("0xa75", { size: 20 })), settlement],
    });
    vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(lock);
    vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
    const executePayment = vi.spyOn(manteca, "executePayment").mockResolvedValueOnce(synthetic);

    const response = await appClient.index.$post(
      withLogs([
        {
          topics: withdraw.topics as [Hex, ...Hex[]],
          data: withdraw.data,
          account: { address: withdraw.address },
          transaction: { hash: receipt.transactionHash },
        },
      ]),
    );

    expect(response.status).toBe(200);
    expect(executePayment).toHaveBeenCalledExactlyOnceWith(code, operation.args.userOpHash);
    expect(core.captureException).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("pays only the user operations of the payment", async () => {
    const getTransactionReceipt = vi
      .spyOn(publicClient, "getTransactionReceipt")
      .mockResolvedValueOnce(
        transactionReceipt(hash, [
          receiptLog({ receiver: settlement, owner: payer }),
          operationLog({ sender: payer, nonce, userOpHash }),
          operationLog({ sender: stranger, nonce }),
          operationLog({ sender: payer, nonce, address: padHex("0xe4", { size: 20 }) }),
          operationLog({ sender: payer, nonce: 0n }),
        ]),
      );
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    const getPaymentLock = vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(lock);
    vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
    const executePayment = vi.spyOn(manteca, "executePayment").mockResolvedValueOnce(synthetic);

    const response = await appClient.index.$post(withLogs([payment, payment]));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({});
    expect(getTransactionReceipt).toHaveBeenCalledExactlyOnceWith({ hash });
    expect(getPaymentLock).toHaveBeenCalledExactlyOnceWith(code);
    expect(executePayment).toHaveBeenCalledExactlyOnceWith(code, userOpHash);
    expect(core.captureException).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["I1234562", "i1234562"],
    ["30.123.456", "30123456"],
    ["1234.5678-A", "12345678a"],
  ])("pays a payer whose document %s manteca returns as %s", async (document, legalId) => {
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ CRYPTO_GLOBAL: [settlement] });
    mockLock(
      Response.json({
        code,
        type: "PIX",
        companyId: "68a6270d62a6d9f582f40c00",
        userId: "6adff3dadff8e3ababa6f482",
        userNumberId: "100114169",
        userExternalId: "Exactly-brazil",
        sender: { exchange: "ARGENTINA", legalId, name: "ALEXANDER J", surname: "SAMPLE" },
        paymentRecipientName: "TEST USER",
        paymentRecipientLegalId: "123******09",
        paymentAssetAmount: "1.00",
        paymentAsset: "BRL",
        paymentPrice: "5.81800000",
        paymentEffectivePrice: "5.81800004",
        paymentAgainstAmount: "0.17188037",
        paymentAgainst: "USDC",
        expireAt: "2026-11-19T10:08:16.000-03:00",
        creationTime: "2026-11-19T10:03:16.778-03:00",
      }),
    );
    vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
      ...basicAccount,
      attributes: {
        ...basicAccount.attributes,
        fields: {
          ...basicAccount.attributes.fields,
          documents: {
            value: [
              {
                value: {
                  id_class: { value: "id" },
                  id_number: { value: document },
                  id_issuing_country: { value: "AR" },
                  id_document_id: { value: "doc_id" },
                },
              },
            ],
          },
        },
      },
    });
    const getSettlement = vi.spyOn(manteca, "getSettlement");
    const executePayment = vi.spyOn(manteca, "executePayment").mockResolvedValueOnce(synthetic);

    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(200);
    expect(getSettlement).not.toHaveBeenCalled();
    expect(executePayment).toHaveBeenCalledExactlyOnceWith(code, userOpHash);
    expect(core.captureException).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["their passport", "block-pay-passport", passportAccount, "AAA123456", "ARGENTINA"],
    [
      "the number of their argentine license",
      "block-pay-argentine-license",
      {
        ...passportAccount,
        attributes: {
          ...passportAccount.attributes,
          fields: {
            ...passportAccount.attributes.fields,
            documents: {
              value: [
                ...passportAccount.attributes.fields.documents.value,
                {
                  value: {
                    id_class: { value: "dl" },
                    id_number: { value: "12345678" },
                    id_issuing_country: { value: "AR" },
                    id_document_id: { value: "doc_dl" },
                  },
                },
              ],
            },
          },
        },
      },
      "12.345.678",
      "ARGENTINA",
    ],
    ["the cpf of their brazilian license", "block-pay-license", licenseAccount, "529.982.247-25", "BRAZIL"],
  ])("pays a payer whose lock sender is %s", async (_, credentialId, account, legalId, exchange) => {
    const { receipt, operation, withdraw } = await payOnchain(credentialId, code);
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ CRYPTO_GLOBAL: [settlement] });
    mockLock(
      Response.json({
        code,
        type: "PIX",
        companyId: "68a6270d62a6d9f582f40c00",
        userId: "6adff3dadff8e3ababa6f482",
        userNumberId: "100114169",
        userExternalId: "Exactly-brazil",
        sender: { exchange, legalId, name: "ALEXANDER J", surname: "SAMPLE" },
        paymentRecipientName: "TEST USER",
        paymentRecipientLegalId: "123******09",
        paymentAssetAmount: "1.00",
        paymentAsset: "BRL",
        paymentPrice: "5.81800000",
        paymentEffectivePrice: "5.81800004",
        paymentAgainstAmount: "0.17188037",
        paymentAgainst: "USDC",
        expireAt: "2026-11-19T10:08:16.000-03:00",
        creationTime: "2026-11-19T10:03:16.778-03:00",
      }),
    );
    vi.spyOn(persona, "getAccount").mockResolvedValueOnce(account);
    const getDocument = vi.spyOn(persona, "getDocument").mockResolvedValue(licenseDocument);
    const getSettlement = vi.spyOn(manteca, "getSettlement");
    const executePayment = vi.spyOn(manteca, "executePayment").mockResolvedValueOnce(synthetic);

    const response = await appClient.index.$post(
      withLogs([
        {
          topics: withdraw.topics as [Hex, ...Hex[]],
          data: withdraw.data,
          account: { address: withdraw.address },
          transaction: { hash: receipt.transactionHash },
        },
      ]),
    );

    expect(response.status).toBe(200);
    expect(getSettlement).not.toHaveBeenCalled();
    expect(executePayment).toHaveBeenCalledExactlyOnceWith(code, operation.args.userOpHash);
    expect(getDocument.mock.calls).toStrictEqual(account === licenseAccount ? [["doc_dl"]] : []);
    expect(core.captureException).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("executes once when the hook redelivers the payment", async () => {
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(lock);
    vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
    const { fetch: realFetch } = globalThis;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      if (input === "https://manteca.test/crypto/v2/synthetics/qr-payment") {
        return Promise.resolve(
          fetch.mock.calls.some(([url], index, calls) => url === input && index < calls.length - 1)
            ? Response.json({ internalStatus: "SYNTHETIC_EXISTS", message: "Synthetic exists" }, { status: 409 })
            : Response.json(synthetic),
        );
      }
      if (input === `https://manteca.test/crypto/v2/synthetics/${userOpHash}`) {
        return Promise.resolve(Response.json(synthetic));
      }
      return realFetch(input, init);
    });

    const first = await appClient.index.$post(withLogs([payment]));
    const second = await appClient.index.$post(withLogs([payment]));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const executions = fetch.mock.calls.filter(
      ([url]) => url === "https://manteca.test/crypto/v2/synthetics/qr-payment",
    );
    expect(executions.map(([, init]) => init?.body)).toStrictEqual([
      JSON.stringify({ qrCode: code, externalId: userOpHash, disallowBalance: true, skipDeposit: true }),
      JSON.stringify({ qrCode: code, externalId: userOpHash, disallowBalance: true, skipDeposit: true }),
    ]);
    expect(fetch).toHaveBeenCalledWith(
      `https://manteca.test/crypto/v2/synthetics/${userOpHash}`,
      expect.objectContaining({ method: "GET" }),
    );
    expect(core.captureException).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a payment below the lock amount",
      basicAccount,
      { ...lock, paymentAgainstAmount: "2.44921874" },
      { cause: "amount", assets: "2449218", lock: "2.44921874" },
    ],
    [
      "another payer",
      basicAccount,
      { ...lock, sender: { ...lock.sender, legalId: "99999999" } },
      { cause: "payer", persona: "act_pay" },
    ],
    ["a payer without national id", passportAccount, lock, { cause: "payer", persona: "act_pay" }],
    [
      "a payer whose matching document is a foreign driver license",
      {
        ...basicAccount,
        attributes: {
          ...basicAccount.attributes,
          fields: {
            ...basicAccount.attributes.fields,
            documents: {
              value: [
                {
                  value: {
                    id_class: { value: "dl" },
                    id_number: { value: "30123456" },
                    id_issuing_country: { value: "UY" },
                    id_document_id: { value: "doc_dl" },
                  },
                },
              ],
            },
          },
        },
      },
      lock,
      { cause: "payer", persona: "act_pay" },
    ],
    [
      "a payer whose lock sender is the number of their brazilian license",
      licenseAccount,
      { ...lock, sender: { ...lock.sender, legalId: "11122233396" } },
      { cause: "payer", persona: "act_pay" },
    ],
    [
      "a payer whose lock sender is the tax id they added to their argentine license",
      {
        ...passportAccount,
        attributes: {
          ...passportAccount.attributes,
          fields: {
            ...passportAccount.attributes.fields,
            documents: {
              value: [
                {
                  value: {
                    id_class: { value: "dl" },
                    id_number: { value: "12345678" },
                    id_issuing_country: { value: "AR" },
                    id_document_id: { value: "doc_dl" },
                  },
                },
              ],
            },
            tin: { value: "20123456786" },
          },
        },
      },
      { ...lock, sender: { ...lock.sender, legalId: "20-12345678-6" } },
      { cause: "payer", persona: "act_pay" },
    ],
    ["a payer without persona account", undefined, lock, { cause: "payer" }],
    ["a lock without sender", basicAccount, { ...lock, sender: undefined }, { cause: "payer", persona: "act_pay" }],
  ] as const)("reports %s without executing", async (_, account, paymentLock, details) => {
    segment.track.mockClear();
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(paymentLock);
    const getAccount = vi.spyOn(persona, "getAccount").mockResolvedValueOnce(account);
    const getDocument = vi.spyOn(persona, "getDocument").mockResolvedValue(licenseDocument);
    const executePayment = vi.spyOn(manteca, "executePayment");
    const spans = recordSpans();

    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({});
    expect(getAccount).toHaveBeenCalledExactlyOnceWith("block-pay", "pay");
    expect(getDocument.mock.calls).toStrictEqual(account === licenseAccount ? [["doc_dl"]] : []);
    expect(executePayment).not.toHaveBeenCalled();
    expectNotExecuted(spans(), details.cause, { "pay.code": code, "pay.userOpHash": userOpHash });
    expect(core.captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay not executed"), {
      level: "info",
      fingerprint: ["pay-not-executed", "automatic"],
      tags: { refund: "automatic", userOpHash, cause: details.cause },
      contexts: { payment: { account: payer, userOpHash, amount: "2449218", code, ...details, refund: "automatic" } },
    });
    await expect(checks.getJob(userOpHash)).resolves.toHaveProperty("data.rejected", details.cause);
    expect(segment.track).toHaveBeenCalledExactlyOnceWith({
      userId: payer,
      event: "PayRejected",
      messageId: v5(`https://exact.ly/pay-rejected/${userOpHash}`, v5.URL),
      timestamp: new Date(timestamp * 1000),
      properties: {
        id: userOpHash,
        source: null,
        merchant: { name: summary.merchant, country: "AR" },
        amount: Number(summary.amount),
        currency: "ARS",
        usdAmount: Number(paymentLock.paymentAgainstAmount),
        reason: details.cause,
      },
    });
  });

  it("reports a redelivered refusal with the lock that the first delivery missed", async () => {
    segment.track.mockClear();
    const { account, receipt, operation, withdraw } = await payOnchain("block-pay-redelivered-refusal", code);
    const { userOpHash: opHash } = operation.args;
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    vi.spyOn(manteca, "getPaymentLock")
      .mockRejectedValueOnce(new Error("lock unavailable"))
      .mockResolvedValueOnce({ ...lock, sender: { ...lock.sender, legalId: "99999999" } });
    vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);

    await deliver(receipt, withdraw);
    const response = await deliver(receipt, withdraw);

    expect(response.status).toBe(200);
    await expect(checks.getJob(opHash)).resolves.toMatchObject({ data: { payment: summary, rejected: "payer" } });
    expect(segment.track).toHaveBeenCalledExactlyOnceWith({
      userId: account,
      event: "PayRejected",
      messageId: v5(`https://exact.ly/pay-rejected/${opHash}`, v5.URL),
      timestamp: new Date(timestamp * 1000),
      properties: {
        id: opHash,
        source: null,
        merchant: { name: summary.merchant, country: "AR" },
        amount: Number(summary.amount),
        currency: "ARS",
        usdAmount: Number(summary.usd),
        reason: "payer",
      },
    });
  });

  it("keeps the first refusal cause when the hook redelivers", async () => {
    const { receipt, operation, withdraw } = await payOnchain("block-pay-first-refusal", code);
    const { userOpHash: opHash } = operation.args;
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    vi.spyOn(manteca, "getPaymentLock")
      .mockResolvedValueOnce({ ...lock, sender: { ...lock.sender, legalId: "99999999" } })
      .mockResolvedValueOnce(null);
    vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
    vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
    segment.track.mockClear();

    await deliver(receipt, withdraw);
    const updateData = vi.spyOn(Job.prototype, "updateData");
    const response = await deliver(receipt, withdraw);

    expect(response.status).toBe(200);
    expect(updateData).not.toHaveBeenCalled();
    await expect(checks.getJob(opHash)).resolves.toHaveProperty("data.rejected", "payer");
    expect(segment.track.mock.calls.map(([{ properties }]) => properties)).toStrictEqual([
      expect.objectContaining({ reason: "payer" }),
      expect.objectContaining({ reason: "payer" }),
    ]);
  });
  it.each([
    [
      "a payment below the lock amount",
      { ...lock, paymentAgainstAmount: "2.44921874" },
      { cause: "amount", assets: "2449218", lock: "2.44921874" },
    ],
    [
      "another payer",
      { ...lock, sender: { ...lock.sender, legalId: "99999999" } },
      { cause: "payer", persona: "act_pay" },
    ],
  ] as const)("reports %s to another entity with its automatic refund", async (_, paymentLock, details) => {
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ CRYPTO_GLOBAL: [settlement] });
    vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce({ ...paymentLock, paymentAsset: "BRL" });
    vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
    const executePayment = vi.spyOn(manteca, "executePayment");

    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({});
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(
      {
        account: payer,
        amount: "2449218",
        expireAt: lock.expireAt,
        lockedAt: lock.creationTime,
        payment: { ...summary, usd: paymentLock.paymentAgainstAmount, currency: "BRL" },
        code,
        timestamp,
        withdraws: [{ receiver: settlement, assets: "2449218" }],
      },
      userOpHash,
      900_000,
    );
    expect(executePayment).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    expect(core.captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay not executed"), {
      level: "info",
      fingerprint: ["pay-not-executed", "automatic"],
      tags: { refund: "automatic", userOpHash, cause: details.cause },
      contexts: { payment: { account: payer, userOpHash, amount: "2449218", code, ...details, refund: "automatic" } },
    });
  });

  it("reports a payment without the lock in the nonce key", async () => {
    const {
      account,
      receipt,
      operation: {
        args: { userOpHash: unlocked },
      },
      withdraw,
    } = await payOnchain("block-pay-unlocked");
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    const getPaymentLock = vi.spyOn(manteca, "getPaymentLock");
    const select = vi.spyOn(database, "select");
    const spans = recordSpans();

    const response = await deliver(receipt, withdraw);

    expect(response.status).toBe(200);
    expect(getPaymentLock).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expectNotExecuted(spans(), "unlocked", { "pay.code": undefined, "pay.userOpHash": unlocked });
    expect(core.captureException).toHaveBeenCalledExactlyOnceWith(
      new Error("usdc sent to settlement without pay lock"),
      {
        level: "error",
        tags: { userOpHash: unlocked },
        contexts: { payment: { account, userOpHash: unlocked, amount: "2449218" } },
      },
    );
    expect(core.captureException).not.toHaveBeenCalledWith(new Error("pay not executed"), expect.anything());
    await expect(read(unlocked)).resolves.toBeUndefined();
  });

  it.each([
    ["receiver", { receiver: stranger }],
    ["owner", { owner: stranger }],
    ["market", { address: marketWETHAddress }],
  ] as const)("ignores a payment to the wrong %s without reporting", async (_, override) => {
    vi.spyOn(publicClient, "getTransactionReceipt").mockResolvedValueOnce(
      transactionReceipt(hash, [
        receiptLog({ receiver: settlement, owner: payer, ...override }),
        operationLog({ sender: payer, nonce }),
      ]),
    );
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(lock);
    vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
    const executePayment = vi.spyOn(manteca, "executePayment");

    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(200);
    expect(executePayment).not.toHaveBeenCalled();
    expect(core.captureException).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["an expired lock", null],
    ["an unknown lock", undefined],
    ["another payer", { ...lock, sender: { ...lock.sender, legalId: "99999999" } }],
  ] as const)("ignores %s of a payment to the wrong receiver without reporting", async (_, paymentLock) => {
    vi.spyOn(publicClient, "getTransactionReceipt").mockResolvedValueOnce(
      transactionReceipt(hash, [
        receiptLog({ receiver: stranger, owner: payer }),
        operationLog({ sender: payer, nonce }),
      ]),
    );
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(paymentLock);
    vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce(null);
    vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
    const executePayment = vi.spyOn(manteca, "executePayment");

    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(200);
    expect(executePayment).not.toHaveBeenCalled();
    expect(core.captureException).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("ignores a failed user operation before reading the lock", async () => {
    vi.spyOn(publicClient, "getTransactionReceipt").mockResolvedValueOnce(
      transactionReceipt(hash, [
        receiptLog({ receiver: settlement, owner: payer }),
        operationLog({ sender: payer, nonce, success: false, userOpHash }),
      ]),
    );
    const getSettlements = vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    const getPaymentLock = vi.spyOn(manteca, "getPaymentLock");
    const spans = recordSpans();

    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(200);
    expect(getSettlements).toHaveBeenCalledOnce();
    expect(getPaymentLock).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expectNotExecuted(spans(), "reverted", { "pay.code": undefined, "pay.userOpHash": userOpHash });
    expect(core.captureException).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: payer,
        headings: t("The payment failed"),
        contents: t("Your funds stayed in your account."),
        data: { userOpHash },
        idempotencyKey: v5(`https://exact.ly/pay/${userOpHash}/reverted`, v5.URL),
      }),
    );
  });

  it("reports the failed push of a failed user operation", async () => {
    vi.spyOn(publicClient, "getTransactionReceipt").mockResolvedValueOnce(
      transactionReceipt(hash, [
        receiptLog({ receiver: settlement, owner: payer }),
        operationLog({ sender: payer, nonce, success: false }),
      ]),
    );
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    const error = new Error("onesignal down");
    sendPushNotificationMock.mockRejectedValueOnce(error);
    const events = await listen(payer);

    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(200);
    await vi.waitFor(() =>
      expect(events).toHaveBeenCalledExactlyOnceWith("pay", {
        userOpHash: padHex("0x4337", { size: 32 }),
        status: "FAILED",
      }),
    );
    await vi.waitFor(() => expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" }));
  });

  it("ignores a payment whose lock expired after the execute", async () => {
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(null);
    const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce({ ...synthetic, status: "COMPLETED" });
    const executePayment = vi.spyOn(manteca, "executePayment");

    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(200);
    expect(getSynthetic).toHaveBeenCalledExactlyOnceWith(userOpHash);
    expect(executePayment).not.toHaveBeenCalled();
    expect(core.captureException).not.toHaveBeenCalled();
  });

  it("pushes nothing for a cancelled pay the merchant refunded", async () => {
    await pay.enqueue(
      { account: payer, code, expireAt: null, payment: summary, timestamp, withdraws: [] },
      userOpHash,
      900_000,
    );
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(null);
    vi.spyOn(manteca, "getSynthetic").mockResolvedValue({
      ...synthetic,
      status: "CANCELLED",
      details: { refundedByRecipient: true },
      stages: { "1": { stageType: "WITHDRAW", errors: ["P4: Payment blocked by receiver"] } },
    });
    const events = await listen(payer);

    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(200);
    await vi.waitFor(() =>
      expect(events).toHaveBeenCalledExactlyOnceWith("pay", { userOpHash, status: "REFUNDING", reason: "P4" }),
    );
    expect(sendPushNotificationMock).not.toHaveBeenCalled();
    expect(core.captureException).not.toHaveBeenCalled();
  });

  it("pushes the cancelled refund of a pay the merchant refunded", async () => {
    await pay.enqueue(
      { account: payer, code, expireAt: null, payment: summary, timestamp, withdraws: [] },
      userOpHash,
      900_000,
    );
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(null);
    vi.spyOn(manteca, "getSynthetic").mockResolvedValue({
      ...synthetic,
      status: "CANCELLED",
      details: { refundedByRecipient: true },
      stages: { "1": { stageType: "WITHDRAW", errors: ["P4: Payment blocked by receiver"] } },
    });
    vi.spyOn(manteca, "getRefund").mockResolvedValue({ status: "CANCELLED" } as never);
    const events = await listen(payer);

    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(200);
    await vi.waitFor(() =>
      expect(events).toHaveBeenCalledExactlyOnceWith("pay", { userOpHash, status: "EXPIRED", reason: "P4" }),
    );
    expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
      userId: payer,
      headings: t("The payment failed"),
      contents: t("Contact support to recover your funds."),
      data: { userOpHash },
      idempotencyKey: v5(`https://exact.ly/pay/${userOpHash}/stuck`, v5.URL),
    });
  });

  it("pushes the saved payment of a completed pay whose lock expired", async () => {
    await pay.enqueue(
      { account: payer, code, expireAt: null, payment: summary, timestamp, withdraws: [] },
      userOpHash,
      900_000,
    );
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(null);
    vi.spyOn(manteca, "getSynthetic").mockResolvedValue({ ...synthetic, status: "COMPLETED" });
    sendPushNotificationMock.mockResolvedValue({});

    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(200);
    expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
      userId: payer,
      headings: t("Payment completed"),
      contents: t("You paid {{amount}} to {{merchant}}", {
        amount: f(summary.amount, summary.currency),
        merchant: summary.merchant,
      }),
      data: { userOpHash },
      idempotencyKey: v5(`https://exact.ly/pay/${userOpHash}/completed`, v5.URL),
    });
    expect(core.captureException).not.toHaveBeenCalled();
  });

  it("fails a payment when the receipt lookup fails for redelivery", async () => {
    vi.spyOn(publicClient, "getTransactionReceipt").mockRejectedValueOnce(new Error("rpc down"));
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    const getPaymentLock = vi.spyOn(manteca, "getPaymentLock");

    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(500);
    expect(getPaymentLock).not.toHaveBeenCalled();
    expect(core.captureException).not.toHaveBeenCalled();
  });

  it("pays once the rpc indexes the receipt", async () => {
    const getTransactionReceipt = vi
      .spyOn(publicClient, "getTransactionReceipt")
      .mockRejectedValueOnce(new TransactionReceiptNotFoundError({ hash }));
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(null);
    const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce({ ...synthetic, status: "COMPLETED" });

    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(200);
    expect(getTransactionReceipt).toHaveBeenCalledTimes(2);
    expect(getSynthetic).toHaveBeenCalledExactlyOnceWith(userOpHash);
    expect(core.captureException).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("ignores withdraws that are not payments", async () => {
    const getTransactionReceipt = vi.spyOn(publicClient, "getTransactionReceipt");
    const getSettlements = vi.spyOn(manteca, "getSettlements").mockResolvedValueOnce({ WALLET_ARG: [settlement] });
    const getPaymentLock = vi.spyOn(manteca, "getPaymentLock");

    const response = await appClient.index.$post(
      withLogs([
        withdrawLog({ receiver: getAddress(padHex("0xca7d", { size: 20 })), owner: payer, hash }),
        { ...withdrawLog({ receiver: settlement, owner: payer, hash }), account: { address: marketWETHAddress } },
      ]),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({});
    expect(getSettlements).toHaveBeenCalledOnce();
    expect(getTransactionReceipt).not.toHaveBeenCalled();
    expect(getPaymentLock).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["without a user operation", () => []],
    ["of a user operation without a lock", () => [operationLog({ sender: payer, nonce: 0n })]],
  ])("ignores withdraws %s when settlements fail", async (_, operations) => {
    vi.spyOn(manteca, "getSettlements").mockRejectedValueOnce(new Error("manteca down"));
    const getTransactionReceipt = vi
      .spyOn(publicClient, "getTransactionReceipt")
      .mockResolvedValueOnce(
        transactionReceipt(hash, [receiptLog({ receiver: settlement, owner: payer }), ...operations()]),
      );
    const getPaymentLock = vi.spyOn(manteca, "getPaymentLock");

    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(200);
    expect(getTransactionReceipt).toHaveBeenCalledExactlyOnceWith({ hash });
    expect(getPaymentLock).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    expect(core.captureException).not.toHaveBeenCalled();
  });

  it("fails a delivery of payments once when settlements fail", async () => {
    const error = new Error("manteca down");
    const {
      account: next,
      receipt,
      operation: {
        args: { userOpHash: nextHash },
      },
      withdraw,
    } = await payOnchain("block-pay-settle", code);
    vi.spyOn(manteca, "getSettlements").mockRejectedValueOnce(error);
    const getPaymentLock = vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
    const publish = vi.spyOn(redis, "publish");

    const response = await appClient.index.$post(withLogs([payment, webhookLog(receipt, withdraw)]));

    expect(response.status).toBe(500);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledWith("pay", payEvent(payer, { userOpHash, status: "REFUNDING" }));
    expect(publish).toHaveBeenCalledWith("pay", payEvent(next, { userOpHash: nextHash, status: "REFUNDING" }));
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ account: payer, code }), userOpHash, 900_000);
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ account: next, code }), nextHash, 900_000);
    expect(getPaymentLock.mock.calls).toStrictEqual([[code], [code]]);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
    expect(core.captureException).not.toHaveBeenCalled();
  });

  it("reports payments without a user operation of a known account", async () => {
    const other = padHex("0x7f", { size: 32 });
    const direct = padHex("0x7e1", { size: 32 });
    const getTransactionReceipt = vi
      .spyOn(publicClient, "getTransactionReceipt")
      .mockResolvedValueOnce(transactionReceipt(other, [operationLog({ sender: stranger, nonce })]))
      .mockResolvedValueOnce(transactionReceipt(direct, [receiptLog({ receiver: settlement, owner: payer })]));
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    const getPaymentLock = vi.spyOn(manteca, "getPaymentLock");

    const response = await appClient.index.$post(
      withLogs([
        { ...payment, transaction: undefined },
        withdrawLog({ receiver: settlement, owner: stranger, hash: other }),
        withdrawLog({ receiver: settlement, owner: payer, hash: direct, assets: 1_000_000n }),
      ]),
    );

    expect(response.status).toBe(200);
    expect(getTransactionReceipt).toHaveBeenCalledTimes(2);
    expect(getTransactionReceipt).toHaveBeenCalledWith({ hash: other });
    expect(getTransactionReceipt).toHaveBeenCalledWith({ hash: direct });
    expect(getPaymentLock).not.toHaveBeenCalled();
    expect(core.captureException).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledTimes(3);
    expect(captureException).toHaveBeenCalledWith(new Error("usdc sent to settlement without pay lock"), {
      level: "error",
      contexts: { payment: { account: payer, transaction: undefined, amount: "2449218" } },
    });
    expect(captureException).toHaveBeenCalledWith(new Error("usdc sent to settlement without pay lock"), {
      level: "error",
      contexts: { payment: { account: stranger, transaction: other, amount: "2449218" } },
    });
    expect(captureException).toHaveBeenCalledWith(new Error("usdc sent to settlement without pay lock"), {
      level: "error",
      contexts: { payment: { account: payer, transaction: direct, amount: "1000000" } },
    });
  });

  it("fails a payment for redelivery", async () => {
    const error = new Error("lock lookup failed");
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    vi.spyOn(manteca, "getPaymentLock").mockRejectedValueOnce(error);
    const executePayment = vi.spyOn(manteca, "executePayment");

    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(500);
    expect(executePayment).not.toHaveBeenCalled();
    expect(core.captureException).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
      tags: { userOpHash },
      level: "error",
      contexts: { payment: { account: payer, userOpHash, code } },
    });
  });

  it("fails a payment whose lock asset has no settlement for redelivery", async () => {
    const getSettlements = vi.spyOn(manteca, "getSettlements").mockResolvedValue({ CRYPTO_GLOBAL: [settlement] });
    vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(lock);
    vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
    const getSettlement = vi.spyOn(manteca, "getSettlement");
    const executePayment = vi.spyOn(manteca, "executePayment");

    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(500);
    expect(getSettlements).toHaveBeenCalledOnce();
    expect(getSettlement).not.toHaveBeenCalled();
    expect(executePayment).not.toHaveBeenCalled();
    expect(core.captureException).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("not supported currency"), {
      tags: { userOpHash },
      level: "error",
      contexts: { payment: { account: payer, userOpHash, code } },
    });
  });

  it("pays the next user operation of the bundle after a failure", async () => {
    const error = new Error("lock lookup failed");
    const nextCode = randomUUID();
    const { account, receipt, operations, withdraws } = await payOnchain(
      "block-pay-next",
      code,
      [settlement],
      [{ code: nextCode, receivers: [settlement] }],
    );
    const [failed, next] = operations;
    if (!failed || !next) throw new Error("missing operation");
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    const getPaymentLock = vi
      .spyOn(manteca, "getPaymentLock")
      .mockImplementation((lockCode) =>
        lockCode === code ? Promise.reject(error) : Promise.resolve({ ...lock, code: lockCode }),
      );
    const getAccount = vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
    const executePayment = vi.spyOn(manteca, "executePayment").mockResolvedValueOnce(synthetic);

    const response = await appClient.index.$post(withLogs(withdraws.map((withdraw) => webhookLog(receipt, withdraw))));

    expect(response.status).toBe(500);
    expect(getPaymentLock).toHaveBeenCalledTimes(2);
    expect(getAccount).toHaveBeenCalledTimes(2);
    expect(getAccount).toHaveBeenCalledWith("block-pay-next", "pay");
    expect(executePayment).toHaveBeenCalledExactlyOnceWith(nextCode, next.args.userOpHash);
    expect(core.captureException).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
      tags: { userOpHash: failed.args.userOpHash },
      level: "error",
      contexts: { payment: { account, userOpHash: failed.args.userOpHash, code } },
    });
  });

  it("pays the user operation of the next payer of the bundle after a failure", async () => {
    const error = new Error("lock lookup failed");
    const nextCode = randomUUID();
    const next = await createPayer("block-pay-next-payer");
    const { account, receipt, operations, withdraws } = await payOnchain(
      "block-pay-first-payer",
      code,
      [settlement],
      [{ code: nextCode, receivers: [settlement], from: next }],
    );
    const [failed, paid] = operations;
    if (!failed || !paid) throw new Error("missing operation");
    expect(paid.args.sender).toBe(next.account);
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    const getPaymentLock = vi
      .spyOn(manteca, "getPaymentLock")
      .mockImplementation((lockCode) =>
        lockCode === code ? Promise.reject(error) : Promise.resolve({ ...lock, code: lockCode }),
      );
    const getAccount = vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
    const executePayment = vi.spyOn(manteca, "executePayment").mockResolvedValueOnce(synthetic);

    const response = await appClient.index.$post(withLogs(withdraws.map((withdraw) => webhookLog(receipt, withdraw))));

    expect(response.status).toBe(500);
    expect(getPaymentLock.mock.calls).toStrictEqual([[code], [nextCode]]);
    expect(getAccount).toHaveBeenCalledTimes(2);
    expect(getAccount).toHaveBeenCalledWith("block-pay-first-payer", "pay");
    expect(getAccount).toHaveBeenCalledWith("block-pay-next-payer", "pay");
    expect(executePayment).toHaveBeenCalledExactlyOnceWith(nextCode, paid.args.userOpHash);
    expect(core.captureException).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
      tags: { userOpHash: failed.args.userOpHash },
      level: "error",
      contexts: { payment: { account, userOpHash: failed.args.userOpHash, code } },
    });
  });

  it("reports a payment the lock rejects", async () => {
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(null);
    vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce(null);
    const executePayment = vi.spyOn(manteca, "executePayment");
    const spans = recordSpans();

    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(200);
    expect(executePayment).not.toHaveBeenCalled();
    expectNotExecuted(spans(), "expired", { "pay.code": code, "pay.userOpHash": userOpHash });
    expect(core.captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay not executed"), {
      level: "info",
      fingerprint: ["pay-not-executed", "automatic"],
      tags: { refund: "automatic", userOpHash, cause: "expired" },
      contexts: {
        payment: { account: payer, userOpHash, amount: "2449218", code, cause: "expired", refund: "automatic" },
      },
    });
    await database.delete(transactions).where(eq(transactions.id, userOpHash));
  });

  it("reports a payment with an unknown lock code", async () => {
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    mockLock(Response.json({ internalStatus: "PAYMENT_LOCK_NF" }, { status: 404 }));
    const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce(null);
    const executePayment = vi.spyOn(manteca, "executePayment");
    const spans = recordSpans();

    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(200);
    expect(getSynthetic).toHaveBeenCalledExactlyOnceWith(userOpHash);
    expect(executePayment).not.toHaveBeenCalled();
    expectNotExecuted(spans(), "lock", { "pay.code": code, "pay.userOpHash": userOpHash });
    expect(captureException).not.toHaveBeenCalled();
    expect(core.captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay not executed"), {
      level: "info",
      fingerprint: ["pay-not-executed", "automatic"],
      tags: { refund: "automatic", userOpHash, cause: "lock" },
      contexts: {
        payment: { account: payer, userOpHash, amount: "2449218", code, cause: "lock", refund: "automatic" },
      },
    });
  });

  it("reads the persona account while it reads the lock", async () => {
    const { receipt, operation, withdraw } = await payOnchain("block-pay-persona", code);
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    const read = Promise.withResolvers<typeof lock>();
    vi.spyOn(manteca, "getPaymentLock").mockReturnValueOnce(read.promise);
    const getAccount = vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
    const executePayment = vi.spyOn(manteca, "executePayment").mockResolvedValueOnce(synthetic);

    const request = appClient.index.$post(
      withLogs([
        {
          topics: withdraw.topics as [Hex, ...Hex[]],
          data: withdraw.data,
          account: { address: withdraw.address },
          transaction: { hash: receipt.transactionHash },
        },
      ]),
    );
    await vi.waitFor(() => expect(getAccount).toHaveBeenCalledExactlyOnceWith("block-pay-persona", "pay"));
    expect(executePayment).not.toHaveBeenCalled();
    read.resolve(lock);
    const response = await request;

    expect(response.status).toBe(200);
    expect(executePayment).toHaveBeenCalledExactlyOnceWith(code, operation.args.userOpHash);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("ignores a persona failure of a payment without lock", async () => {
    const { receipt, operation, withdraw } = await payOnchain("block-pay-persona-failure", code);
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
    const getAccount = vi.spyOn(persona, "getAccount").mockRejectedValueOnce(new Error("persona down"));
    vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce(null);
    const executePayment = vi.spyOn(manteca, "executePayment");
    const spans = recordSpans();

    const response = await appClient.index.$post(
      withLogs([
        {
          topics: withdraw.topics as [Hex, ...Hex[]],
          data: withdraw.data,
          account: { address: withdraw.address },
          transaction: { hash: receipt.transactionHash },
        },
      ]),
    );

    const { userOpHash: opHash, sender } = operation.args;
    expect(response.status).toBe(200);
    expect(getAccount).toHaveBeenCalledExactlyOnceWith("block-pay-persona-failure", "pay");
    expect(executePayment).not.toHaveBeenCalled();
    expectNotExecuted(spans(), "lock", { "pay.code": code, "pay.userOpHash": opHash });
    expect(captureException).not.toHaveBeenCalled();
    expect(core.captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay not executed"), {
      level: "info",
      fingerprint: ["pay-not-executed", "automatic"],
      tags: { refund: "automatic", userOpHash: opHash, cause: "lock" },
      contexts: {
        payment: { account: sender, userOpHash: opHash, amount: "2449218", code, cause: "lock", refund: "automatic" },
      },
    });
  });

  it("fails a locked payment for redelivery when persona fails", async () => {
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(lock);
    const error = new Error("persona down");
    const getAccount = vi.spyOn(persona, "getAccount").mockRejectedValueOnce(error);
    const executePayment = vi.spyOn(manteca, "executePayment");

    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(500);
    expect(getAccount).toHaveBeenCalledExactlyOnceWith("block-pay", "pay");
    expect(executePayment).not.toHaveBeenCalled();
    expect(core.captureException).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
      tags: { userOpHash },
      level: "error",
      contexts: { payment: { account: payer, userOpHash, code } },
    });
  });

  it("fails a payment for redelivery when manteca fails", async () => {
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    mockLock(new Response("internal", { status: 500 }));
    const getSynthetic = vi.spyOn(manteca, "getSynthetic");
    const publish = vi.spyOn(redis, "publish");

    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(500);
    expect(publish).not.toHaveBeenCalled();
    expect(getSynthetic).not.toHaveBeenCalled();
    expect(core.captureException).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), {
      tags: { userOpHash },
      level: "error",
      contexts: { payment: { account: payer, userOpHash, code } },
    });
  });

  it.each([
    ["an existing synthetic", new ServiceError("Manteca", 409, JSON.stringify({ internalStatus: "SYNTHETIC_EXISTS" }))],
    ["a duplicate request", new ServiceError("Manteca", 409, JSON.stringify({ internalStatus: "DUPLICATE_REQUEST" }))],
    ["an unauthorized key", new ServiceError("Manteca", 401, "unauthorized")],
    ["a forbidden request", new ServiceError("Manteca", 403)],
    ["no credit", new ServiceError("Manteca", 403, JSON.stringify({ internalStatus: "NO_CREDIT" }))],
    [
      "an unauthorized source ip",
      new ServiceError("Manteca", 403, JSON.stringify({ internalStatus: "UNAUTHORIZED_SOURCE_IP" })),
    ],
    ["debt blocked without a manteca code", new ServiceError("Manteca", 403, "DEBT_BLOCKED")],
    ["a timeout", new ServiceError("Manteca", 408, "request timeout")],
    ["too many requests", new ServiceError("Manteca", 429, "too many requests")],
  ])("fails a payment for redelivery when manteca answers %s", async (_, error) => {
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(lock);
    vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
    vi.spyOn(manteca, "executePayment").mockRejectedValue(error);

    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(500);
    expect(manteca.checkCredit).not.toHaveBeenCalled();
    expect(core.captureException).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
      tags: { userOpHash },
      level: "error",
      contexts: { payment: { account: payer, userOpHash, code } },
    });
  });

  function resample() {
    sampled += 3600;
    vi.setSystemTime((timestamp + sampled) * 1000);
  }

  function mockLock(response: Response) {
    const { fetch } = globalThis;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
      input === `https://manteca.test/crypto/v2/payment-locks/${code}` ? Promise.resolve(response) : fetch(input, init),
    );
  }

  describe("refund", () => {
    const recorded = "3c1e9a52-7d4b-4f0e-9a6c-2b8d5e1f7a90";
    const withdraw = {
      id: "6af4aa45204ef0670ed07817",
      numberId: "100069658",
      userExternalId: "Exactly-argentina",
      amount: "2.449218",
      created: true,
      status: "PENDING" as const,
    };
    const { request } = publicClient;
    let opHash: Hash;
    let worker: ReturnType<typeof createRampWorker>;

    beforeAll(async () => {
      worker = createRampWorker({
        bullmq,
        database,
        manteca,
        onesignal: createOnesignal('{"2f79a35c-8b11-4725-84d8-fc096f3f216e":"onesignal"}'),
      });
      await worker.ready;
    });

    afterAll(() => worker.close());

    beforeEach(async ({ task }) => {
      if (!task.meta.paid) await repay();
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
      vi.spyOn(manteca, "getMinimum").mockResolvedValue("0.1");
      vi.spyOn(manteca, "getTopUp").mockResolvedValue({
        id: "6b11ac455a21fdb97b156746",
        numberId: "100073431",
        amount: "2.449218",
        status: "EXECUTED",
      });
      vi.spyOn(manteca, "getRefund").mockResolvedValue(withdraw);
      vi.spyOn(manteca, "topUp").mockResolvedValue();
      vi.spyOn(publicClient, "request");
    });

    it(
      "traces a payment from its lock through the hook and the check to its webhook in one trace",
      { meta: { paid: true } },
      async () => {
        const [now, origin] = [Date.now(), performance.now()];
        vi.spyOn(Date, "now").mockImplementation(() => now + performance.now() - origin);
        const traceId = recorded.replaceAll("-", "");
        const { account, receipt, operation, withdraw: log } = await payOnchain("block-pay-trace-flow", recorded);
        opHash = operation.args.userOpHash;
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, code: recorded });
        vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);
        vi.spyOn(manteca, "getPaymentLock").mockResolvedValue({ ...lock, code: recorded });
        vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR"]);
        vi.spyOn(manteca, "executePayment").mockResolvedValueOnce({ ...synthetic, externalId: opHash });
        vi.spyOn(manteca, "getSynthetic").mockResolvedValue({ ...synthetic, externalId: opHash, status: "COMPLETED" });
        const update = {
          event: "SYNTHETIC_STATUS_UPDATE",
          data: { id: "synthetic", externalId: opHash, status: "COMPLETED", type: "QR3_PAYMENT" },
        };
        const ended: core.Span[] = [];
        const off = core.getClient()?.on("spanEnd", (span) => ended.push(span));

        const locked = await testClient(
          ramp({
            auth: authenticate(undefined as never),
            bridge: createBridge("bridge", "https://bridge.test"),
            database,
            manteca,
            persona,
            pay,
            redis,
            sardine: createSardine("sardine", "https://sardine.test"),
            segment: createSegment("segment"),
          }),
        ).pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "block-pay-trace-flow", "time-zone": "America/Argentina/Buenos_Aires" } },
        );
        const executed = await appClient.index.$post(
          withLogs([
            {
              topics: log.topics as [Hex, ...Hex[]],
              data: log.data,
              account: { address: log.address },
              transaction: { hash: receipt.transactionHash },
            },
          ]),
        );
        await run();
        const webhook = await testClient(
          createMantecaHook({
            database,
            manteca,
            mantecaWebhookKey: "manteca",
            onesignal: defaults.onesignal,
            pay,
            redis,
            sardine: createSardine("sardine", "https://sardine.test"),
            segment: createSegment("segment"),
          }).app,
        ).index.$post({
          header: {
            "md-webhook-signature": createHmac("sha256", "manteca").update(JSON.stringify(update)).digest("hex"),
          },
          json: update as never,
        });
        await vi.waitFor(() =>
          expect(ended.map((span) => core.spanToJSON(span).attributes["sentry.op"])).toEqual(
            expect.arrayContaining(["pay.hook", "pay"]),
          ),
        );
        await vi.waitFor(() =>
          expect(segment.track).toHaveBeenCalledWith(
            expect.objectContaining({
              userId: account,
              event: "PayCompleted",
              messageId: v5(`https://exact.ly/pay-completed/${opHash}`, v5.URL),
            }),
          ),
        );
        off?.();

        expect([locked.status, executed.status, webhook.status]).toStrictEqual([200, 200, 200]);
        const spans = ended.map((span) => core.spanToJSON(span)).filter(({ trace_id }) => trace_id === traceId);
        const root = spans.find(({ attributes: { "sentry.op": op } }) => op === "pay");
        expect(spans.find(({ name }) => name === "pay lock")).toMatchObject({
          parent_span_id: traceId.slice(16),
          attributes: expect.objectContaining({ "sentry.op": "pay.lock" }) as unknown,
        });
        expect(root?.start_timestamp).toBe(Date.parse(lock.creationTime) / 1000);
        expect(root?.end_timestamp).toBeGreaterThanOrEqual(
          spans.find(({ attributes: { "sentry.op": op } }) => op === "queue.process")?.end_timestamp ?? Infinity,
        );
        const execution = spans.find(({ name }) => name === "pay execute");
        const publish = spans.find(({ attributes: { "sentry.op": op } }) => op === "queue.publish");
        const check = spans.find(({ name }) => name === "ramp worker");
        expect(root).toMatchObject({
          span_id: traceId.slice(16),
          parent_span_id: undefined,
          status: "ok",
        });
        expect(payAttributes(root)).toStrictEqual({
          "pay.code": recorded,
          "pay.userOpHash": opHash,
          "pay.refunded": false,
          "pay.toppedUp": false,
          "pay.synthetic": synthetic.id,
          "pay.outcome": "completed",
        });
        expect(execution).toMatchObject({ parent_span_id: traceId.slice(16) });
        expect(publish).toMatchObject({ parent_span_id: execution?.span_id });
        expect(check).toMatchObject({ parent_span_id: publish?.span_id });
        expect(spans.find(({ attributes: { "sentry.op": op } }) => op === "queue.process")).toMatchObject({
          parent_span_id: check?.span_id,
          attributes: expect.objectContaining({ "pay.code": recorded, "pay.outcome": "completed" }) as unknown,
        });
        expect(spans.find(({ name }) => name === "synthetic completed")).toMatchObject({
          parent_span_id: traceId.slice(16),
          attributes: expect.objectContaining({ "sentry.op": "pay.hook" }) as unknown,
        });
        const attributes = { "pay.code": recorded, "pay.userOpHash": opHash };
        expect(vi.mocked(logger.info).mock.calls).toStrictEqual([
          ["pay executed", attributes],
          ["pay completed", { ...attributes, "pay.synthetic": synthetic.id }],
        ]);
        expect(vi.mocked(core.logger.info).mock.calls).toStrictEqual([
          ["pay lock", expect.objectContaining({ "pay.code": recorded }) as unknown],
          ["pay hook", { ...attributes, "pay.hook": "synthetic completed" }],
        ]);
        expect(core.logger.warn).not.toHaveBeenCalled();
      },
    );

    it("refunds a payment whose refund reason fails to save", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);
      const failure = new Error("redis down");
      let pending = true;
      const sendCommand = Object.getOwnPropertyDescriptor(Redis.prototype, "sendCommand")
        ?.value as Redis["sendCommand"];
      vi.spyOn(Redis.prototype, "sendCommand").mockImplementation(function (this: Redis, command, stream) {
        const args = command.args.map(String);
        if (
          !pending ||
          !args.some((argument) => argument.endsWith(`:${opHash}`)) ||
          !args.some((argument) => argument.includes('"refundReason"') && !argument.includes('"refunded"'))
        ) {
          return sendCommand.call(this, command, stream);
        }
        pending = false;
        command.reject(failure);
        return command.promise;
      });

      await appClient.index.$post(withLogs([payment]));
      await run();

      expect(pending).toBe(false);
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS", chain.id);
      await expect(checks.getJob(opHash)).resolves.toHaveProperty("data.refunded", true);
      expect(captureException).toHaveBeenCalledWith(new Error("pay refund reason not saved", { cause: failure }), {
        level: "warning",
        fingerprint: ["pay-refund-reason-not-saved"],
        contexts: { refund: { account: payer, userOpHash: opHash, reason: "expired" } },
      });
    });

    it.each([
      ["expired", null, "expired"],
      ["unknown", undefined, "lock"],
    ] as const)("refunds a payment whose lock is %s at the hook", async (_, paymentLock, cause) => {
      segment.track.mockClear();
      const getPaymentLock = vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(paymentLock);
      const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const reasons: (string | undefined)[] = [];
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockImplementation(async () => {
        const job = await checks.getJob(opHash);
        reasons.push(job?.data.refundReason);
        return withdraw;
      });

      const response = await appClient.index.$post(withLogs([payment]));
      const job = await checks.getJob(opHash);
      await run();

      expect(response.status).toBe(200);
      expect(enqueue).toHaveBeenCalledExactlyOnceWith(
        {
          account: payer,
          amount: "2449218",
          code: recorded,
          expireAt: null,
          timestamp,
          withdraws: [{ receiver: settlement, assets: "2449218" }],
        },
        opHash,
        900_000,
      );
      expect(job?.data).toStrictEqual({
        account: payer,
        amount: "2449218",
        code: recorded,
        expireAt: null,
        rejected: cause,
        timestamp,
        withdraws: [{ receiver: settlement, assets: "2449218" }],
        sentryBaggage: expect.any(String) as string,
        sentryTrace: expect.any(String) as string,
      });
      expect(segment.track).toHaveBeenCalledExactlyOnceWith({
        userId: payer,
        event: "PayRejected",
        messageId: v5(`https://exact.ly/pay-rejected/${opHash}`, v5.URL),
        timestamp: new Date(timestamp * 1000),
        properties: {
          id: opHash,
          source: null,
          merchant: { name: undefined, country: undefined },
          amount: undefined,
          currency: undefined,
          usdAmount: undefined,
          reason: cause,
        },
      });
      expect(job?.opts).toStrictEqual({
        attempts,
        backoff: { type: "fixed", delay: 600_000 },
        delay: 900_000,
        jobId: opHash,
        removeOnComplete: { age: 8 * 24 * 60 * 60 },
        removeOnFail: { age: 8 * 24 * 60 * 60 },
        stackTraceLimit: 1,
      });
      expect(getPaymentLock).toHaveBeenCalledExactlyOnceWith(recorded);
      await vi.waitFor(() => expect(getSynthetic.mock.calls).toStrictEqual(Array.from({ length: 3 }, () => [opHash])));
      expect(publicClient.request).toHaveBeenCalledWith(
        { method: "eth_getUserOperationReceipt", params: [opHash] },
        { dedupe: true },
      );
      expect(manteca.checkCredit).toHaveBeenCalledExactlyOnceWith();
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS", chain.id);
      expect(reasons).toStrictEqual([cause]);
      await expect(checks.getJob(opHash)).resolves.toHaveProperty("data.refundReason", cause);
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: "PayRefund",
          level: "warning",
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          contexts: expect.objectContaining({
            refund: {
              account: payer,
              userOpHash: opHash,
              amount: "2449218",
              created: true,
              reason: cause,
              withdraw: withdraw.id,
              withdrawn: withdraw.amount,
            },
          }),
        }),
      );
      const { setTag, setUser } = await import("@sentry/node");
      expect(setUser).toHaveBeenCalledWith({ id: payer });
      expect(setTag).toHaveBeenCalledWith("userOpHash", opHash);
      expect(captureException).not.toHaveBeenCalled();
      expect(core.captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay not executed"), {
        level: "info",
        fingerprint: ["pay-not-executed", "automatic"],
        tags: { refund: "automatic", userOpHash: opHash, cause },
        contexts: {
          payment: {
            account: payer,
            userOpHash: opHash,
            amount: "2449218",
            code: recorded,
            cause,
            refund: "automatic",
          },
        },
      });
    });

    it("records the refund and the top-up of a check on its span and logs", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);
      const ended: core.Span[] = [];
      const off = core.getClient()?.on("spanEnd", (span) => ended.push(span));
      const watch = watchSpans();

      await appClient.index.$post(withLogs([payment]));
      await run();
      off?.();

      const attributes = { "pay.code": recorded, "pay.userOpHash": opHash };
      expect(
        ended.map((span) => core.spanToJSON(span)).find(({ attributes: { "sentry.op": op } }) => op === "queue.process")
          ?.attributes,
      ).toMatchObject({
        ...attributes,
        "pay.refund": withdraw.id,
        "pay.refunded": true,
        "pay.toppedUp": true,
      });
      expect(vi.mocked(logger.info).mock.calls).toStrictEqual([
        ["pay refund sent", { ...attributes, "pay.refund": withdraw.id, "pay.amount": withdraw.amount }],
        ["pay top up sent", { ...attributes, "pay.amount": "2.449218" }],
      ]);
      await expectRoot(watch, {
        ...attributes,
        "pay.refunded": true,
        "pay.toppedUp": true,
        "pay.outcome": "refunded",
      });
    });

    it("records why a check whose top-up failed runs again without logging it as sent", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);
      vi.spyOn(manteca, "topUp").mockRejectedValue(new Error("top up down"));
      const ended: core.Span[] = [];
      const off = core.getClient()?.on("spanEnd", (span) => ended.push(span));

      await appClient.index.$post(withLogs([payment]));
      const job = await retry();
      off?.();

      expect(job?.data.toppedUp).toBe(false);
      expect(
        ended.map((span) => core.spanToJSON(span)).find(({ attributes: { "sentry.op": op } }) => op === "queue.process")
          ?.attributes,
      ).toMatchObject({
        "pay.code": recorded,
        "pay.refunded": true,
        "pay.toppedUp": false,
        "pay.wait": "pay top up not sent",
      });
      expect(vi.mocked(logger.info).mock.calls.map(([message]) => message)).toStrictEqual(["pay refund sent"]);
    });

    it("reads the credit on a payment check at most once a minute", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue({ ...synthetic, status: "ACTIVE" });

      resample();
      await appClient.index.$post(withLogs([payment], timestamp + sampled));
      expect(manteca.checkCredit).not.toHaveBeenCalled();
      vi.mocked(manteca.checkCredit).mockRestore();
      const reads = mockCredit(() => Promise.resolve(Response.json({ USDT: "1000000" })));
      await retry();
      await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(3));
      await retry();

      expect(reads).toHaveBeenCalledTimes(3);
      await retry(opHash, Date.now() + 60_000);
      await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(6));
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      [
        "fail",
        () => Promise.resolve(new Response("internal", { status: 500 })),
        ["WALLET_ARG", "CRYPTO_GLOBAL", "CRYPTO_ARG"],
      ],
      ["hang", () => new Promise<Response>(() => undefined), []],
    ])("checks a payment when the credit reads %s", async (_, read, unavailable) => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValue({ ...synthetic, status: "ACTIVE" });
      resample();
      await appClient.index.$post(withLogs([payment], timestamp + sampled));
      vi.mocked(manteca.checkCredit).mockRestore();
      const reads = mockCredit(read);
      getSynthetic.mockClear();

      await retry();

      expect(getSynthetic).toHaveBeenCalledExactlyOnceWith(opHash);
      await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(3));
      await vi.waitFor(() =>
        expect(
          vi
            .mocked(core.captureException)
            .mock.calls.filter(([error]) => error instanceof Error && error.message === "pay credit unavailable")
            .map(([, hint]) => hint),
        ).toStrictEqual(
          unavailable.map((group) => ({
            level: "error",
            fingerprint: ["pay-credit-unavailable", group],
            tags: { group },
          })),
        ),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["low", () => Response.json({ USDT: "0" })],
      ["unavailable", () => new Response("internal", { status: 500 })],
    ])("keeps the check scope out of the pay credit %s events", async (name, answer) => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue({ ...synthetic, status: "ACTIVE" });
      resample();
      await appClient.index.$post(withLogs([payment], timestamp + sampled));
      vi.mocked(manteca.checkCredit).mockRestore();
      const answered = Promise.withResolvers<null>();
      const reads = mockCredit(() => answered.promise.then(answer));
      const scopes: unknown[] = [];
      onTestFinished(() => {
        vi.mocked(core.captureException).mockReset();
      });
      vi.mocked(core.captureException).mockImplementation(() => {
        const { user, tags, contexts } = core.getIsolationScope().getScopeData();
        scopes.push({ user, tags, contexts });
        return "";
      });

      await retry();
      answered.resolve(null);

      await vi.waitFor(() => expect(scopes).toHaveLength(3));
      expect(reads).toHaveBeenCalledTimes(3);
      expect(captureException).not.toHaveBeenCalled();
      expect(scopes).toStrictEqual(Array.from({ length: 3 }, () => ({ user: {}, tags: {}, contexts: {} })));
      expect(vi.mocked(core.captureException).mock.calls.map(([error]) => (error as Error).message)).toStrictEqual(
        Array.from({ length: 3 }, () => `pay credit ${name}`),
      );
    });

    it("refunds every payment of a lock", async () => {
      vi.spyOn(manteca, "getPaymentLock")
        .mockResolvedValueOnce(lock)
        .mockResolvedValueOnce(lock)
        .mockResolvedValue(null);
      vi.spyOn(persona, "getAccount").mockResolvedValue(passportAccount);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);
      const first = opHash;

      await appClient.index.$post(withLogs([payment]));
      await repay();
      await appClient.index.$post(withLogs([payment]));
      await run(first);
      await run();

      expect(refundPayment.mock.calls).toStrictEqual([
        [first, payer, 2_449_218n, "ARS", chain.id],
        [opHash, payer, 2_449_218n, "ARS", chain.id],
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("refunds a payment manteca failed to execute on a live lock", async () => {
      const error = new ServiceError("Manteca", 500, "internal");
      const getPaymentLock = vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(lock).mockResolvedValue(null);
      vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
      vi.spyOn(manteca, "executePayment").mockRejectedValue(error);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);

      const failed = await appClient.index.$post(withLogs([payment]));
      const redelivered = await appClient.index.$post(withLogs([payment]));
      await run();

      expect(failed.status).toBe(500);
      expect(redelivered.status).toBe(200);
      expect(getPaymentLock).toHaveBeenCalledTimes(2);
      expect(enqueue.mock.calls.map(([data]) => data.expireAt)).toStrictEqual([lock.expireAt, null]);
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS", chain.id);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        tags: { userOpHash: opHash },
        level: "error",
        contexts: { payment: { account: payer, userOpHash: opHash, code: recorded } },
      });
    });

    it.each([
      [
        "with a manteca code",
        new ServiceError(
          "Manteca",
          400,
          JSON.stringify({ internalStatus: "INSUFFICIENT_CREDIT", message: "no credit" }),
        ),
        "INSUFFICIENT_CREDIT",
      ],
      ["without a manteca code", new ServiceError("Manteca", 404), undefined],
    ] as const)(
      "answers a payment manteca rejects %s and refunds it once the lock expires",
      async (_, error, rejection) => {
        const expireAt = new Date((timestamp + 300) * 1000).toISOString();
        const getPaymentLock = vi.spyOn(manteca, "getPaymentLock").mockResolvedValue({ ...lock, expireAt });
        vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
        const executePayment = vi.spyOn(manteca, "executePayment").mockRejectedValue(error);
        vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
        const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);
        const spans = recordSpans();

        const response = await appClient.index.$post(withLogs([payment]));

        expect(response.status).toBe(200);
        await expect(checks.getJobState(opHash)).resolves.toBe("delayed");
        expect(executePayment).toHaveBeenCalledExactlyOnceWith(recorded, opHash);
        expectNotExecuted(spans(), "rejected", { "pay.code": recorded, "pay.userOpHash": opHash });
        expect(captureException).not.toHaveBeenCalled();
        expect(core.captureException).toHaveBeenCalledExactlyOnceWith(error, {
          level: "error",
          tags: { refund: "automatic", userOpHash: opHash, cause: "rejected", ...(rejection && { rejection }) },
          contexts: {
            payment: { account: payer, userOpHash: opHash, amount: "2449218", code: recorded, status: error.status },
          },
        });
        await expect(read(opHash)).resolves.toMatchObject({
          payload: {
            bodies: expect.arrayContaining([
              { rejected: rejection ?? String(error.status), createdAt: expect.any(String) as unknown },
            ]) as unknown,
          },
        });

        vi.setSystemTime(Date.parse(expireAt) + 5 * 60_000);
        await run();

        expect(getPaymentLock).toHaveBeenCalledExactlyOnceWith(recorded);
        expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS", chain.id);
        await expect(checks.getJob(opHash)).resolves.toHaveProperty("data.refundReason", "rejected");
        expect(segment.track).toHaveBeenCalledWith(
          expect.objectContaining({
            event: "PayRejected",
            properties: expect.objectContaining({ id: opHash, reason: "rejected" }) as unknown,
          }),
        );
      },
    );

    it("answers a payment manteca refuses for company debt and refunds it once the lock expires", async () => {
      const expireAt = new Date((timestamp + 300) * 1000).toISOString();
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue({ ...lock, expireAt });
      vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);
      const { fetch: realFetch } = globalThis;
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation((input, init) =>
          input === "https://manteca.test/crypto/v2/synthetics/qr-payment"
            ? Promise.resolve(
                Response.json(
                  { internalStatus: "DEBT_BLOCKED", message: "Company has exceeded their debt limit." },
                  { status: 403 },
                ),
              )
            : realFetch(input, init),
        );

      const first = await appClient.index.$post(withLogs([payment]));
      const redelivered = await appClient.index.$post(withLogs([payment]));

      expect([first.status, redelivered.status]).toStrictEqual([200, 200]);
      expect(
        fetch.mock.calls.filter(([url]) => url === "https://manteca.test/crypto/v2/synthetics/qr-payment"),
      ).toHaveLength(1);
      expect(captureException).not.toHaveBeenCalled();
      expect(core.captureException).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ name: "MantecaDebtBlocked", status: 403 }),
        expect.objectContaining({
          tags: { refund: "automatic", userOpHash: opHash, cause: "rejected", rejection: "DEBT_BLOCKED" },
        }),
      );
      await expect(read(opHash)).resolves.toMatchObject({
        payload: {
          bodies: expect.arrayContaining([
            { rejected: "DEBT_BLOCKED", createdAt: expect.any(String) as unknown },
          ]) as unknown,
        },
      });

      vi.setSystemTime(Date.parse(expireAt) + 5 * 60_000);
      await run();

      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS", chain.id);
    });

    it("keeps a payment manteca rejected unexecuted on redelivery and refunds it", async () => {
      const expireAt = new Date((timestamp + 300) * 1000).toISOString();
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue({ ...lock, expireAt });
      vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
      const executePayment = vi
        .spyOn(manteca, "executePayment")
        .mockRejectedValueOnce(
          new ServiceError(
            "Manteca",
            400,
            JSON.stringify({ internalStatus: "INSUFFICIENT_CREDIT", message: "no credit" }),
          ),
        )
        .mockResolvedValue({ ...synthetic, externalId: opHash });
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);

      const first = await appClient.index.$post(withLogs([payment]));
      const redelivered = await appClient.index.$post(withLogs([payment]));

      expect([first.status, redelivered.status]).toStrictEqual([200, 200]);
      expect(executePayment).toHaveBeenCalledExactlyOnceWith(recorded, opHash);
      expect(core.captureException).toHaveBeenCalledOnce();
      expect(captureException).not.toHaveBeenCalled();
      const row = await read(opHash);
      expect(row?.payload).toMatchObject({
        bodies: expect.arrayContaining([
          { rejected: "INSUFFICIENT_CREDIT", createdAt: expect.any(String) as unknown },
        ]) as unknown,
      });
      expect(JSON.stringify(row?.payload)).not.toContain('"synthetic"');

      vi.setSystemTime(Date.parse(expireAt) + 5 * 60_000);
      await run();

      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS", chain.id);
    });

    it("tracks a rejection on redelivery when the first delivery failed to store it", async () => {
      segment.track.mockClear();
      const expireAt = new Date((timestamp + 300) * 1000).toISOString();
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue({ ...lock, expireAt });
      vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
      const executePayment = vi
        .spyOn(manteca, "executePayment")
        .mockRejectedValueOnce(
          new ServiceError(
            "Manteca",
            400,
            JSON.stringify({ internalStatus: "INSUFFICIENT_CREDIT", message: "no credit" }),
          ),
        )
        .mockResolvedValue({ ...synthetic, externalId: opHash });
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      let pending = true;
      const sendCommand = Object.getOwnPropertyDescriptor(Redis.prototype, "sendCommand")
        ?.value as Redis["sendCommand"];
      vi.spyOn(Redis.prototype, "sendCommand").mockImplementation(function (this: Redis, command, stream) {
        if (!pending || command.name !== "hgetall" || !String(command.args[0]).endsWith(`:${opHash}`)) {
          return sendCommand.call(this, command, stream);
        }
        pending = false;
        command.reject(new Error("redis down"));
        return command.promise;
      });

      const first = await appClient.index.$post(withLogs([payment]));
      const redelivered = await appClient.index.$post(withLogs([payment]));

      expect([first.status, redelivered.status]).toStrictEqual([500, 200]);
      expect(executePayment).toHaveBeenCalledExactlyOnceWith(recorded, opHash);
      await expect(checks.getJob(opHash)).resolves.toHaveProperty("data.rejected", "rejected");
      expect(segment.track.mock.calls.filter(([{ event }]) => event === "PayRejected")).toStrictEqual([
        [
          expect.objectContaining({
            userId: payer,
            messageId: v5(`https://exact.ly/pay-rejected/${opHash}`, v5.URL),
            properties: expect.objectContaining({ id: opHash, reason: "rejected" }) as unknown,
          }),
        ],
      ]);
    });

    it("fails the check when the existing refund is cancelled", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi
        .spyOn(manteca, "refundPayment")
        .mockResolvedValue({ ...withdraw, created: false, status: "CANCELLED" });

      await appClient.index.$post(withLogs([payment]));
      const spans = recordSpans();

      await expect(run()).rejects.toThrow("pay refund cancelled");
      await vi.waitFor(() => expect(captureException).toHaveBeenCalledOnce());
      const root = spans().find(({ attributes: { "sentry.op": op } }) => op === "pay");
      expect(root).toMatchObject({
        trace_id: recorded.replaceAll("-", ""),
        span_id: recorded.replaceAll("-", "").slice(16),
        status: "error",
        attributes: expect.objectContaining({ "sentry.status.message": "internal_error" }) as unknown,
      });
      expect(payAttributes(root)).toStrictEqual({
        "pay.code": recorded,
        "pay.userOpHash": opHash,
        "pay.refunded": false,
        "pay.toppedUp": false,
        "pay.outcome": "pay refund cancelled",
      });
      await expect(checks.getJobState(opHash)).resolves.toBe("failed");
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS", chain.id);
      expect(captureEvent).not.toHaveBeenCalled();
      expect(manteca.topUp).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ name: "UnrecoverableError", message: "pay refund cancelled" }),
        {
          level: "error",
          contexts: { refund: { account: payer, userOpHash: opHash, attempts: 1 } },
          tags: { queue: "ramp", userOpHash: opHash },
        },
      );
    });

    it.each([
      [
        "more than a day after the payment",
        Date.parse("2026-12-01T00:00:00Z") / 1000,
        Date.parse("2026-12-02T00:00:01Z"),
      ],
      ["for a payment before the refunds started", Date.parse("2026-12-01T00:00:00Z") / 1000 - 1, timestamp * 1000],
    ] as const)("doesn't refund a check queued %s", async (_, paid, now) => {
      vi.setSystemTime(now);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment");

      const watch = watchSpans();
      const done = finished(results, opHash);
      await pay.enqueue(
        {
          account: payer,
          amount: "2449218",
          code: recorded,
          expireAt: null,
          timestamp: paid,
          withdraws: [{ receiver: settlement, assets: "2449218" }],
        },
        opHash,
        0,
      );
      await done;

      await expectRoot(watch, {
        "pay.code": recorded,
        "pay.userOpHash": opHash,
        "pay.refunded": false,
        "pay.toppedUp": false,
        "pay.outcome": "manual",
      });
      expect(refundPayment).not.toHaveBeenCalled();
      expect(manteca.topUp).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay refund out of window"), {
        level: "error",
        contexts: { refund: { account: payer, userOpHash: opHash, amount: "2449218", queued: now, timestamp: paid } },
      });
    });

    it("refunds a check whose id is not lowercase", async () => {
      const id = `0x${opHash.slice(2).toUpperCase()}`;
      const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);

      const done = finished(results, id);
      await pay.enqueue(
        {
          account: payer,
          amount: "2449218",
          code: recorded,
          expireAt: null,
          timestamp,
          withdraws: [{ receiver: settlement, assets: "2449218" }],
        },
        id,
        0,
      );
      await done;

      await vi.waitFor(() => expect(getSynthetic.mock.calls).toStrictEqual([[opHash], [opHash]]));
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS", chain.id);
    });

    it("doesn't refund an executed payment", async () => {
      const getPaymentLock = vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue({ ...synthetic, status: "COMPLETED" });
      const refundPayment = vi.spyOn(manteca, "refundPayment");
      const publish = vi.spyOn(bullmq, "publish");

      await appClient.index.$post(withLogs([payment]));
      await run();

      await vi.waitFor(() =>
        expect(publish).toHaveBeenCalledExactlyOnceWith(
          "pay",
          payEvent(payer, { userOpHash: opHash, id: synthetic.id, status: "COMPLETED" }),
        ),
      );
      expect(getPaymentLock).toHaveBeenCalledExactlyOnceWith(recorded);
      expect(publicClient.request).not.toHaveBeenCalledWith(
        expect.objectContaining({ method: "eth_getUserOperationReceipt" }),
        expect.anything(),
      );
      expect(refundPayment).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(core.captureException).not.toHaveBeenCalled();
    });

    it("refunds the full amount of a payment whose synthetic was cancelled", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(lock).mockResolvedValue(null);
      vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
      const executePayment = vi.spyOn(manteca, "executePayment").mockResolvedValue(synthetic);
      const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValue({ ...synthetic, status: "CANCELLED" });
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);
      const getRefund = vi.spyOn(manteca, "getRefund");
      const events = await listen(payer);

      await appClient.index.$post(withLogs([payment]));
      await run();

      expect(executePayment).toHaveBeenCalledExactlyOnceWith(recorded, opHash);
      await expect(checks.getJob(opHash)).resolves.toHaveProperty("data.synthetic", synthetic.id);
      await expect(checks.getJob(opHash)).resolves.toHaveProperty("data.refundReason", "synthetic cancelled");
      await vi.waitFor(() => expect(getSynthetic.mock.calls).toStrictEqual([[opHash], [opHash]]));
      await vi.waitFor(() => expect(events).toHaveBeenCalledWith("pay", { userOpHash: opHash, status: "REFUNDING" }));
      expect(getRefund).not.toHaveBeenCalled();
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS", chain.id);
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: "PayRefund",
          level: "warning",
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          contexts: expect.objectContaining({
            refund: {
              account: payer,
              userOpHash: opHash,
              amount: "2449218",
              created: true,
              reason: "synthetic cancelled",
              withdraw: withdraw.id,
              withdrawn: withdraw.amount,
            },
          }),
        }),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it("reports both synthetics and stops when the synthetic differs from the executed one", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(lock).mockResolvedValue(null);
      vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
      vi.spyOn(manteca, "executePayment").mockResolvedValue(synthetic);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue({ ...synthetic, id: "other", status: "CANCELLED" });
      const refundPayment = vi.spyOn(manteca, "refundPayment");

      await appClient.index.$post(withLogs([payment]));
      const watch = watchSpans();

      await run();

      await expect(checks.getJobState(opHash)).resolves.toBe("completed");
      await expectRoot(watch, {
        "pay.code": recorded,
        "pay.userOpHash": opHash,
        "pay.refunded": false,
        "pay.toppedUp": false,
        "pay.synthetic": synthetic.id,
        "pay.outcome": "mismatch",
      });
      expect(refundPayment).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay refund synthetic mismatch"), {
        level: "error",
        contexts: {
          refund: {
            account: payer,
            userOpHash: opHash,
            stored: synthetic.id,
            current: "other",
            status: "CANCELLED",
          },
        },
      });
    });

    it("doesn't refund a payment that executes after the lock read", async () => {
      const error = new ServiceError("Manteca", 503, "unavailable");
      const getPaymentLock = vi.spyOn(manteca, "getPaymentLock").mockRejectedValueOnce(error).mockResolvedValue(null);
      const getSynthetic = vi
        .spyOn(manteca, "getSynthetic")
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ ...synthetic, status: "COMPLETED" });
      const refundPayment = vi.spyOn(manteca, "refundPayment");
      const publish = vi.spyOn(bullmq, "publish");

      await appClient.index.$post(withLogs([payment]));
      await retry();
      vi.setSystemTime((timestamp + 300) * 1000);
      const watch = watchSpans();
      await run();

      await expectRoot(watch, {
        "pay.code": recorded,
        "pay.userOpHash": opHash,
        "pay.refunded": false,
        "pay.toppedUp": false,
        "pay.synthetic": synthetic.id,
        "pay.outcome": "completed",
      });
      expect(getPaymentLock.mock.calls).toStrictEqual([[recorded], [recorded]]);
      await vi.waitFor(() =>
        expect(publish).toHaveBeenCalledWith(
          "pay",
          payEvent(payer, { userOpHash: opHash, id: synthetic.id, status: "COMPLETED" }),
        ),
      );
      expect(getSynthetic.mock.calls).toStrictEqual([[opHash], [opHash]]);
      expect(Math.max(...getPaymentLock.mock.invocationCallOrder)).toBeLessThan(
        Math.max(...getSynthetic.mock.invocationCallOrder),
      );
      expect(refundPayment).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        tags: { userOpHash: opHash },
        level: "error",
        contexts: { payment: { account: payer, userOpHash: opHash, code: recorded } },
      });
    });

    it("checks again while the synthetic runs", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(synthetic);
      const refundPayment = vi.spyOn(manteca, "refundPayment");

      await appClient.index.$post(withLogs([payment]));
      const job = await retry();

      expect(job?.failedReason).toBeUndefined();
      expect(job?.attemptsMade).toBe(0);
      expect(job?.delay).toBe(600_000);
      expect(refundPayment).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("checks again until five minutes after the lock expires", async () => {
      const expireAt = new Date((timestamp + 300) * 1000).toISOString();
      const getPaymentLock = vi.spyOn(manteca, "getPaymentLock").mockResolvedValue({ ...lock, expireAt });
      vi.spyOn(persona, "getAccount").mockResolvedValue(passportAccount);
      const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);

      await appClient.index.$post(withLogs([payment]));
      const job = await retry(opHash, Date.parse(expireAt) + 5 * 60_000 - 1);

      expect(job?.failedReason).toBeUndefined();
      expect(job?.attemptsMade).toBe(0);
      expect(job?.delay).toBe(600_000);
      expect(getSynthetic.mock.calls).toStrictEqual([[opHash], [opHash]]);
      expect(refundPayment).not.toHaveBeenCalled();

      vi.setSystemTime(Date.parse(expireAt) + 5 * 60_000);
      await run();

      expect(getPaymentLock).toHaveBeenCalledExactlyOnceWith(recorded);
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS", chain.id);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("checks again while the lock read at the check is valid", async () => {
      const error = new ServiceError("Manteca", 503, "unavailable");
      const getPaymentLock = vi.spyOn(manteca, "getPaymentLock").mockRejectedValueOnce(error).mockResolvedValue(lock);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment");

      await appClient.index.$post(withLogs([payment]));
      const job = await retry();

      expect(job?.failedReason).toBeUndefined();
      expect(job?.delay).toBe(600_000);
      expect(job?.data.expireAt).toBe(lock.expireAt);
      expect(getPaymentLock.mock.calls).toStrictEqual([[recorded], [recorded]]);
      expect(refundPayment).not.toHaveBeenCalled();
    });

    it("checks again while the executed synthetic is not found", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(lock);
      vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
      vi.spyOn(manteca, "executePayment").mockResolvedValue(synthetic);
      const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment");

      await appClient.index.$post(withLogs([payment]));
      const job = await retry();

      expect(job?.data.synthetic).toBe(synthetic.id);
      expect(job?.failedReason).toBeUndefined();
      expect(job?.delay).toBe(600_000);
      expect(getSynthetic).toHaveBeenCalledExactlyOnceWith(opHash);
      expect(refundPayment).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["a synthetic error", "getSynthetic", new ServiceError("Manteca", 429, "too many requests")],
      ["a settlements error", "getSettlements", new ServiceError("Manteca", 503, "unavailable")],
      ["an operation lookup error", "request", new Error("bundler down")],
    ] as const)("checks again after %s without refunding", async (_, method, error) => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);

      await appClient.index.$post(withLogs([payment]));
      if (method === "request") mockOperation(error);
      else vi.spyOn(manteca, method).mockRejectedValue(error);
      const job = await retry();

      expect(job?.failedReason).toBe(error.message);
      expect(job?.attemptsMade).toBe(1);
      expect(refundPayment).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("reports the amount of an existing refund as not created", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      vi.spyOn(manteca, "refundPayment").mockResolvedValue({ ...withdraw, amount: "1.5", created: false });

      await appClient.index.$post(withLogs([payment]));
      await run();

      expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: "PayRefund",
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          contexts: expect.objectContaining({
            refund: {
              account: payer,
              userOpHash: opHash,
              amount: "2449218",
              created: false,
              reason: "expired",
              withdraw: withdraw.id,
              withdrawn: "1.5",
            },
          }),
        }),
      );
      expect(captureException).not.toHaveBeenCalled();
      expect(manteca.topUp).toHaveBeenCalledExactlyOnceWith(opHash, 1_500_000n, "ARS");
    });

    it("reports the first check of each refund error and checks again", async () => {
      const blocked = new ServiceError("Manteca", 409, "operation blocked");
      const invalid = new ServiceError("Manteca", 400, "invalid amount");
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi
        .spyOn(manteca, "refundPayment")
        .mockRejectedValueOnce(blocked)
        .mockRejectedValueOnce(invalid)
        .mockRejectedValueOnce(blocked);
      const contexts = { refund: { account: payer, userOpHash: opHash, amount: "2449218" } };

      await appClient.index.$post(withLogs([payment]));
      const first = await retry();

      expect(first?.failedReason).toBe(blocked.message);
      expect(first?.finishedOn).toBeUndefined();
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([[blocked, { level: "error", contexts }]]);

      await retry();
      const third = await retry();

      expect(third?.failedReason).toBe(blocked.message);
      expect(third?.attemptsMade).toBe(3);
      expect(third?.data.reported).toStrictEqual([String(blocked), String(invalid)]);
      expect(refundPayment).toHaveBeenCalledTimes(3);
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([
        [blocked, { level: "error", contexts }],
        [invalid, { level: "error", contexts }],
      ]);
      expect(captureEvent).not.toHaveBeenCalled();
      expect(manteca.topUp).not.toHaveBeenCalled();
    });

    it("reports a refund error with the message of an earlier check error", async () => {
      const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
      const failure = new Error(timeout.message);
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      vi.spyOn(manteca, "refundPayment").mockRejectedValue(failure);

      await appClient.index.$post(withLogs([payment]));
      getSynthetic.mockRejectedValueOnce(timeout);
      const first = await retry();
      const second = await retry();

      expect(first?.failedReason).toBe(timeout.message);
      expect(second?.failedReason).toBe(failure.message);
      expect(second?.data.reported).toStrictEqual([String(failure)]);
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([
        [
          failure,
          {
            level: "error",
            contexts: { refund: { account: payer, userOpHash: opHash, amount: "2449218" } },
          },
        ],
      ]);
    });

    it("leaves the report of a refund error on the last attempt to the failure", async () => {
      const blocked = new ServiceError("Manteca", 409, "operation blocked");
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockRejectedValue(blocked);

      await appClient.index.$post(withLogs([payment]));
      await bullmq.hset(checks.toKey(opHash), "atm", attempts - 1); // cspell:ignore hset

      await expect(run()).rejects.toThrow(blocked.message);
      await vi.waitFor(() => expect(captureException).toHaveBeenCalledOnce());
      await expect(checks.getJobState(opHash)).resolves.toBe("failed");
      expect(refundPayment).toHaveBeenCalledOnce();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(blocked, {
        level: "error",
        contexts: { refund: { account: payer, userOpHash: opHash, attempts } },
        tags: { queue: "ramp", userOpHash: opHash },
      });
    });

    it("pushes the given up refund of a pay the merchant refunded", async () => {
      const blocked = new ServiceError("Manteca", 409, "operation blocked");
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue({
        ...synthetic,
        status: "CANCELLED",
        details: { refundedByRecipient: true },
        stages: { "1": { stageType: "WITHDRAW", errors: ["P4: Payment blocked by receiver"] } },
      });
      vi.spyOn(manteca, "refundPayment").mockRejectedValue(blocked);
      const publish = vi.spyOn(bullmq, "publish");

      await appClient.index.$post(withLogs([payment]));
      await bullmq.hset(checks.toKey(opHash), "atm", attempts - 1);

      await expect(run()).rejects.toThrow(blocked.message);
      await vi.waitFor(() =>
        expect(publish).toHaveBeenCalledWith(
          "pay",
          payEvent(payer, { userOpHash: opHash, status: "REFUNDING", reason: "P4" }),
        ),
      );
      await vi.waitFor(() =>
        expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
          userId: payer,
          headings: t("Refund in progress"),
          contents: t("Your funds are on the way back to your account."),
          data: { userOpHash: opHash },
          idempotencyKey: v5(`https://exact.ly/pay/${opHash}/refunding`, v5.URL),
        }),
      );
    });

    it("tops up the principal account once across checks without funds", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const topUp = vi.spyOn(manteca, "topUp").mockResolvedValue();
      const noFunds = new Error("no funds");
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockRejectedValue(noFunds);

      await appClient.index.$post(withLogs([payment]));
      const first = await retry();

      expect(first?.data.toppedUp).toBe(true);
      expect(topUp).toHaveBeenCalledExactlyOnceWith(opHash, 2_449_218n, "ARS");
      expect(refundPayment.mock.invocationCallOrder[0]).toBeLessThan(topUp.mock.invocationCallOrder[0] ?? 0);

      await retry();

      expect(topUp).toHaveBeenCalledOnce();
      expect(refundPayment).toHaveBeenCalledTimes(2);
      const underfunded = (made: number) => [
        new Error("pay refund principal underfunded", { cause: noFunds }),
        {
          level: "error",
          fingerprint: ["pay-refund-no-funds"],
          tags: { withdraw: "none", automatic: "pending" },
          contexts: { refund: { account: payer, userOpHash: opHash, amount: "2449218", attempts: made } },
        },
      ];
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([underfunded(1), underfunded(2)]);
    });

    it("reports a cancelled top-up once and keeps checking until the refund goes out", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const getTopUp = vi.spyOn(manteca, "getTopUp").mockResolvedValue({
        id: "6b11ac455a21fdb97b156746",
        numberId: "100073431",
        amount: "2.449218",
        status: "CANCELLED",
      });
      const topUp = vi.spyOn(manteca, "topUp").mockResolvedValue();
      const noFunds = new Error("no funds");
      const refundPayment = vi
        .spyOn(manteca, "refundPayment")
        .mockRejectedValueOnce(noFunds)
        .mockRejectedValueOnce(noFunds)
        .mockRejectedValueOnce(noFunds)
        .mockResolvedValue(withdraw);
      const underfunded = (made: number) => [
        new Error("pay refund principal underfunded", { cause: noFunds }),
        {
          level: "error",
          fingerprint: ["pay-refund-no-funds"],
          tags: { withdraw: "none", automatic: "pending" },
          contexts: { refund: { account: payer, userOpHash: opHash, amount: "2449218", attempts: made } },
        },
      ];
      const cancelled = [
        expect.objectContaining({
          message: "pay top up cancelled",
          level: "error",
          tags: { userOpHash: opHash },
          contexts: expect.objectContaining({
            refund: { account: payer, userOpHash: opHash, withdraw: "6b11ac455a21fdb97b156746", amount: "2.449218" },
          }) as unknown,
        }),
      ];

      await appClient.index.$post(withLogs([payment]));
      await retry();

      expect(getTopUp).not.toHaveBeenCalled();

      await retry();
      const third = await retry();

      expect(third?.failedReason).toBe("no funds");
      expect(third?.finishedOn).toBeUndefined();
      expect(third?.data.reported).toStrictEqual(["pay top up cancelled"]);
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([cancelled]);

      await run();

      await expect(checks.getJobState(opHash)).resolves.toBe("completed");
      expect(vi.mocked(getTopUp).mock.calls).toStrictEqual([[opHash], [opHash]]);
      expect(topUp).toHaveBeenCalledExactlyOnceWith(opHash, 2_449_218n, "ARS");
      expect(refundPayment).toHaveBeenCalledTimes(4);
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        cancelled,
        [expect.objectContaining({ message: "PayRefund" })],
      ]);
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([underfunded(1), underfunded(2), underfunded(3)]);
    });

    it.each([
      ["is pending", { id: "6b11ac455a21fdb97b156746", numberId: "100073431", amount: "2.449218", status: "PENDING" }],
      [
        "is executed",
        { id: "6b11ac455a21fdb97b156746", numberId: "100073431", amount: "2.449218", status: "EXECUTED" },
      ],
    ] as const)("keeps checking without funds while its top-up %s", async (_, sent) => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const getTopUp = vi.spyOn(manteca, "getTopUp").mockResolvedValue(sent);
      const topUp = vi.spyOn(manteca, "topUp").mockResolvedValue();
      const noFunds = new Error("no funds");
      vi.spyOn(manteca, "refundPayment").mockRejectedValue(noFunds);

      const underfunded = (made: number) => [
        new Error("pay refund principal underfunded", { cause: noFunds }),
        {
          level: "error",
          fingerprint: ["pay-refund-no-funds"],
          tags: { withdraw: "none", automatic: "pending" },
          contexts: { refund: { account: payer, userOpHash: opHash, amount: "2449218", attempts: made } },
        },
      ];

      await appClient.index.$post(withLogs([payment]));
      await retry();
      await retry();
      const third = await retry();

      expect(third?.failedReason).toBe("no funds");
      expect(third?.finishedOn).toBeUndefined();
      expect(vi.mocked(getTopUp).mock.calls).toStrictEqual([[opHash], [opHash]]);
      expect(topUp).toHaveBeenCalledExactlyOnceWith(opHash, 2_449_218n, "ARS");
      expect(captureEvent).not.toHaveBeenCalled();
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([underfunded(1), underfunded(2), underfunded(3)]);
    });

    it("reports a top-up cancelled after it was pending", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const sent = { id: "6b11ac455a21fdb97b156746", numberId: "100073431", amount: "2.449218" };
      const getTopUp = vi
        .spyOn(manteca, "getTopUp")
        .mockResolvedValueOnce({ ...sent, status: "PENDING" })
        .mockResolvedValue({ ...sent, status: "CANCELLED" });
      const topUp = vi.spyOn(manteca, "topUp").mockResolvedValue();
      const noFunds = new Error("no funds");
      vi.spyOn(manteca, "refundPayment").mockRejectedValue(noFunds);
      const underfunded = (made: number) => [
        new Error("pay refund principal underfunded", { cause: noFunds }),
        {
          level: "error",
          fingerprint: ["pay-refund-no-funds"],
          tags: { withdraw: "none", automatic: "pending" },
          contexts: { refund: { account: payer, userOpHash: opHash, amount: "2449218", attempts: made } },
        },
      ];

      await appClient.index.$post(withLogs([payment]));
      await retry();
      await retry();

      expect(captureEvent).not.toHaveBeenCalled();

      const third = await retry();

      expect(third?.failedReason).toBe("no funds");
      expect(third?.finishedOn).toBeUndefined();
      expect(third?.data.reported).toStrictEqual(["pay top up cancelled"]);
      expect(vi.mocked(getTopUp).mock.calls).toStrictEqual([[opHash], [opHash]]);
      expect(topUp).toHaveBeenCalledExactlyOnceWith(opHash, 2_449_218n, "ARS");
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([underfunded(1), underfunded(2), underfunded(3)]);
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: "pay top up cancelled",
          level: "error",
          tags: { userOpHash: opHash },
          contexts: expect.objectContaining({
            refund: { account: payer, userOpHash: opHash, withdraw: sent.id, amount: "2.449218" },
          }) as unknown,
        }),
      );
    });

    it("reports a missing top-up once without sending it again until the refund goes out", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const getTopUp = vi.spyOn(manteca, "getTopUp").mockResolvedValue(null);
      const topUp = vi.spyOn(manteca, "topUp").mockResolvedValue();
      const noFunds = new Error("no funds");
      vi.spyOn(manteca, "refundPayment")
        .mockRejectedValueOnce(noFunds)
        .mockRejectedValueOnce(noFunds)
        .mockRejectedValueOnce(noFunds)
        .mockResolvedValue(withdraw);
      const underfunded = (made: number) => [
        new Error("pay refund principal underfunded", { cause: noFunds }),
        {
          level: "error",
          fingerprint: ["pay-refund-no-funds"],
          tags: { withdraw: "none", automatic: "pending" },
          contexts: { refund: { account: payer, userOpHash: opHash, amount: "2449218", attempts: made } },
        },
      ];
      const missing = [
        expect.objectContaining({
          message: "pay top up not found",
          level: "error",
          tags: { userOpHash: opHash },
          contexts: expect.objectContaining({
            refund: { account: payer, userOpHash: opHash, amount: "2449218" },
          }) as unknown,
        }),
      ];

      await appClient.index.$post(withLogs([payment]));
      await retry();
      await retry();
      const third = await retry();

      expect(third?.failedReason).toBe("no funds");
      expect(third?.finishedOn).toBeUndefined();
      expect(third?.data.reported).toStrictEqual(["pay top up not found"]);
      expect(getTopUp).toHaveBeenCalledTimes(2);
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([missing]);

      getTopUp.mockResolvedValue({
        id: "6b11ac455a21fdb97b156746",
        numberId: "100073431",
        amount: "2.449218",
        status: "EXECUTED",
      });
      await run();

      await expect(checks.getJobState(opHash)).resolves.toBe("completed");
      expect(getTopUp).toHaveBeenCalledTimes(3);
      expect(topUp).toHaveBeenCalledExactlyOnceWith(opHash, 2_449_218n, "ARS");
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        missing,
        [expect.objectContaining({ message: "PayRefund" })],
      ]);
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([underfunded(1), underfunded(2), underfunded(3)]);
    });

    it("reports each cause of an unreadable top-up status once and keeps checking without funds", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const failures = [
        new ServiceError(
          "Manteca",
          400,
          JSON.stringify({ internalStatus: "BAD_REQUEST", message: "bad request" }),
          "BadRequest",
          "bad request",
        ),
        new ServiceError(
          "Manteca",
          400,
          JSON.stringify({ internalStatus: "BAD_REQUEST", message: "still bad request" }),
          "BadRequest",
          "still bad request",
        ),
        new DOMException("timed out", "TimeoutError"),
        "closed",
      ] as const;
      const getTopUp = vi
        .spyOn(manteca, "getTopUp")
        .mockRejectedValueOnce(failures[0])
        .mockRejectedValueOnce(failures[1])
        .mockRejectedValueOnce(failures[2])
        .mockRejectedValueOnce(failures[3]);
      const topUp = vi.spyOn(manteca, "topUp").mockResolvedValue();
      const noFunds = new Error("no funds");
      vi.spyOn(manteca, "refundPayment").mockRejectedValue(noFunds);
      const refund = { account: payer, userOpHash: opHash, amount: "2449218" };
      const underfunded = (made: number) => [
        new Error("pay refund principal underfunded", { cause: noFunds }),
        {
          level: "error",
          fingerprint: ["pay-refund-no-funds"],
          tags: { withdraw: "none", automatic: "pending" },
          contexts: { refund: { ...refund, attempts: made } },
        },
      ];
      const [internal, timeout, closed] = [failures[0], failures[2], failures[3]].map((cause) => [
        new Error("pay top up status unavailable", { cause }),
        { level: "error", fingerprint: ["pay-top-up-status-unavailable"], contexts: { refund } },
      ]);

      await appClient.index.$post(withLogs([payment]));
      await retry();
      await retry();
      await retry();
      await retry();
      const last = await retry();

      expect(last?.failedReason).toBe("no funds");
      expect(last?.finishedOn).toBeUndefined();
      expect(last?.data.reported).toStrictEqual([
        "pay top up status unavailable: MantecaBadRequest",
        "pay top up status unavailable: TimeoutError",
        "pay top up status unavailable: unknown",
      ]);
      expect(getTopUp).toHaveBeenCalledTimes(4);
      expect(topUp).toHaveBeenCalledExactlyOnceWith(opHash, 2_449_218n, "ARS");
      expect(captureEvent).not.toHaveBeenCalled();
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([
        underfunded(1),
        internal,
        underfunded(2),
        underfunded(3),
        timeout,
        underfunded(4),
        closed,
        underfunded(5),
      ]);
    });

    it("reports a failed top-up without funds and tops up again on the next check", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const failure = new ServiceError(
        "Manteca",
        403,
        JSON.stringify({ internalStatus: "NO_CREDIT", message: "no credit" }),
        "NoCredit",
        "no credit",
      );
      const topUp = vi.spyOn(manteca, "topUp").mockRejectedValueOnce(failure).mockResolvedValue();
      const noFunds = new Error("no funds");
      const refundPayment = vi
        .spyOn(manteca, "refundPayment")
        .mockRejectedValueOnce(noFunds)
        .mockResolvedValue(withdraw);

      await appClient.index.$post(withLogs([payment]));
      const first = await retry();

      expect(first?.data.toppedUp).toBe(false);
      expect(refundPayment).toHaveBeenCalledOnce();
      const reports = [
        [
          new Error("pay top up failed", { cause: failure }),
          {
            level: "error",
            fingerprint: ["pay-top-up-failed"],
            contexts: { refund: { account: payer, userOpHash: opHash, amount: "2449218" } },
          },
        ],
        [
          new Error("pay refund principal underfunded", { cause: noFunds }),
          {
            level: "error",
            fingerprint: ["pay-refund-no-funds"],
            tags: { withdraw: "none", automatic: "pending" },
            contexts: { refund: { account: payer, userOpHash: opHash, amount: "2449218", attempts: 1 } },
          },
        ],
      ];
      expect(vi.mocked(captureException).mock.calls).toStrictEqual(reports);

      await run();
      const job = await checks.getJob(opHash);

      expect(job?.data.toppedUp).toBe(true);
      expect(topUp.mock.calls).toStrictEqual([
        [opHash, 2_449_218n, "ARS"],
        [opHash, 2_449_218n, "ARS"],
      ]);
      expect(refundPayment).toHaveBeenCalledTimes(2);
      expect(vi.mocked(captureException).mock.calls).toStrictEqual(reports);
      expect(captureEvent).toHaveBeenCalledOnce();
    });

    it("owes no top-up when the payment executes after its refund failed", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const failure = new ServiceError(
        "Manteca",
        403,
        JSON.stringify({ internalStatus: "NO_CREDIT", message: "no credit" }),
        "NoCredit",
        "no credit",
      );
      const topUp = vi.spyOn(manteca, "topUp").mockRejectedValue(failure);
      const noFunds = new Error("no funds");
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockRejectedValue(noFunds);
      const refund = { account: payer, userOpHash: opHash, amount: "2449218" };

      await appClient.index.$post(withLogs([payment]));
      await retry();
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue({ ...synthetic, status: "COMPLETED" });
      await run();

      await expect(checks.getJobState(opHash)).resolves.toBe("completed");
      expect(topUp).toHaveBeenCalledOnce();
      expect(refundPayment).toHaveBeenCalledOnce();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([
        [
          new Error("pay top up failed", { cause: failure }),
          { level: "error", fingerprint: ["pay-top-up-failed"], contexts: { refund } },
        ],
        [
          new Error("pay refund principal underfunded", { cause: noFunds }),
          {
            level: "error",
            fingerprint: ["pay-refund-no-funds"],
            tags: { withdraw: "none", automatic: "pending" },
            contexts: { refund: { ...refund, attempts: 1 } },
          },
        ],
      ]);
    });

    it("tops up after a sent refund and only tops up on the checks that follow", { meta: { paid: true } }, async () => {
      const brazil = parse(validation.Address, padHex("0xb7a", { size: 20 }));
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement], CRYPTO_GLOBAL: [brazil] });
      await repay([
        { receiver: settlement, assets: 2_449_218n },
        { receiver: brazil, assets: 1_000_000n },
      ]);
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const failure = new Error("missing deposit address");
      const topUp = vi
        .spyOn(manteca, "topUp")
        .mockRejectedValueOnce(failure)
        .mockRejectedValueOnce(failure)
        .mockResolvedValue();
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);
      const missed = [
        new Error("pay top up failed", { cause: failure }),
        {
          level: "error",
          fingerprint: ["pay-top-up-failed"],
          contexts: { refund: { account: payer, userOpHash: opHash, amount: "2449218" } },
        },
      ];
      const unsupported = [
        new Error("pay refund unsupported entity"),
        { level: "error", contexts: { refund: { account: payer, userOpHash: opHash, amount: "1000000" } } },
      ];

      await appClient.index.$post(withLogs([payment]));
      const first = await retry();

      expect(first?.finishedOn).toBeUndefined();
      expect(first?.attemptsMade).toBe(0);
      expect(first?.data).toStrictEqual({
        account: payer,
        amount: "2449218",
        code: recorded,
        currency: "ARS",
        expireAt: null,
        manual: true,
        refunded: true,
        refundReason: "expired",
        rejected: "expired",
        reported: ["pay top up failed: missing deposit address"],
        sentryBaggage: expect.any(String) as unknown,
        sentryTrace: expect.any(String) as unknown,
        timestamp,
        toppedUp: false,
        withdraws: [
          { receiver: settlement, assets: "2449218" },
          { receiver: brazil, assets: "1000000" },
        ],
      });
      await expect(checks.getJobState(opHash)).resolves.toBe("delayed");
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([missed, unsupported]);
      expect(refundPayment.mock.invocationCallOrder[0]).toBeLessThan(topUp.mock.invocationCallOrder[0] ?? 0);
      const reads = getSynthetic.mock.calls.length;

      const second = await retry();

      expect(second?.data).toStrictEqual(first?.data);
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([missed, unsupported]);

      await run();

      await expect(checks.getJobState(opHash)).resolves.toBe("completed");
      await expect(checks.getJob(opHash)).resolves.toHaveProperty("data.toppedUp", true);
      expect(topUp.mock.calls).toStrictEqual([
        [opHash, 2_449_218n, "ARS"],
        [opHash, 2_449_218n, "ARS"],
        [opHash, 2_449_218n, "ARS"],
      ]);
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS", chain.id);
      await vi.waitFor(() => expect(getSynthetic).toHaveBeenCalledTimes(reads + 1));
      expect(captureEvent).toHaveBeenCalledOnce();
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([missed, unsupported]);
    });

    it("retries a throttled top-up without reporting it", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const failure = new ServiceError(
        "Manteca",
        403,
        JSON.stringify({ internalStatus: "NO_CREDIT", message: "no credit" }),
        "NoCredit",
        "no credit",
      );
      const topUp = vi
        .spyOn(manteca, "topUp")
        .mockRejectedValueOnce(new Error("duplicate request"))
        .mockRejectedValueOnce(failure)
        .mockResolvedValue();
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);

      await appClient.index.$post(withLogs([payment]));
      const first = await retry();

      expect(first?.data.toppedUp).toBe(false);
      expect(first?.data.refunded).toBe(true);
      expect(first?.data.reported).toBeUndefined();
      expect(first?.attemptsMade).toBe(0);
      expect(first?.delay).toBeGreaterThanOrEqual(10_000);
      expect(first?.delay).toBeLessThan(30_000);
      expect(captureException).not.toHaveBeenCalled();
      await expect(checks.getJobState(opHash)).resolves.toBe("delayed");

      const second = await retry();

      expect(second?.data.reported).toStrictEqual(["pay top up failed: MantecaNoCredit"]);

      await run();

      await expect(checks.getJobState(opHash)).resolves.toBe("completed");
      await expect(checks.getJob(opHash)).resolves.toHaveProperty("data.toppedUp", true);
      expect(topUp).toHaveBeenCalledTimes(3);
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS", chain.id);
      expect(captureEvent).toHaveBeenCalledOnce();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay top up failed", { cause: failure }), {
        level: "error",
        fingerprint: ["pay-top-up-failed"],
        contexts: { refund: { account: payer, userOpHash: opHash, amount: "2449218" } },
      });
    });

    it("checks again soon when the top-up of a refund manteca holds is throttled", async () => {
      const topUp = vi
        .spyOn(manteca, "topUp")
        .mockRejectedValueOnce(new Error("duplicate request"))
        .mockResolvedValue();
      const refundPayment = vi.spyOn(manteca, "refundPayment");

      await pay.enqueue({ account: payer, code: recorded, expireAt: null, refunded: true, timestamp }, opHash, 0);
      await vi.waitFor(() => expect(topUp).toHaveBeenCalledOnce());
      await vi.waitFor(async () => expect(await checks.getJobState(opHash)).toBe("delayed"));
      const first = await checks.getJob(opHash);

      expect(first?.attemptsMade).toBe(0);
      expect(first?.delay).toBeGreaterThanOrEqual(10_000);
      expect(first?.delay).toBeLessThan(30_000);
      expect(first?.data.toppedUp).toBe(false);
      expect(first?.data.reported).toBeUndefined();
      expect(captureException).not.toHaveBeenCalled();

      await run();

      await expect(checks.getJobState(opHash)).resolves.toBe("completed");
      await expect(checks.getJob(opHash)).resolves.toHaveProperty("data.toppedUp", true);
      expect(topUp).toHaveBeenCalledTimes(2);
      expect(refundPayment).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("checks again soon when the top-up after a check without funds is throttled", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const topUp = vi
        .spyOn(manteca, "topUp")
        .mockRejectedValueOnce(new Error("duplicate request"))
        .mockResolvedValue();
      const noFunds = new Error("no funds");
      const refundPayment = vi
        .spyOn(manteca, "refundPayment")
        .mockRejectedValueOnce(noFunds)
        .mockResolvedValue(withdraw);

      await appClient.index.$post(withLogs([payment]));
      const first = await retry();

      expect(first?.attemptsMade).toBe(0);
      expect(first?.failedReason).toBeUndefined();
      expect(first?.delay).toBeGreaterThanOrEqual(10_000);
      expect(first?.delay).toBeLessThan(30_000);
      expect(first?.data.toppedUp).toBe(false);
      expect(first?.data.refunded).toBeUndefined();
      expect(first?.data.reported).toBeUndefined();
      expect(topUp).toHaveBeenCalledOnce();
      expect(refundPayment).toHaveBeenCalledOnce();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(
        new Error("pay refund principal underfunded", { cause: noFunds }),
        {
          level: "error",
          fingerprint: ["pay-refund-no-funds"],
          tags: { withdraw: "none", automatic: "pending" },
          contexts: { refund: { account: payer, userOpHash: opHash, amount: "2449218", attempts: 1 } },
        },
      );

      await run();

      await expect(checks.getJobState(opHash)).resolves.toBe("completed");
      await expect(checks.getJob(opHash)).resolves.toHaveProperty("data.toppedUp", true);
      expect(topUp.mock.calls).toStrictEqual([
        [opHash, 2_449_218n, "ARS"],
        [opHash, 2_449_218n, "ARS"],
      ]);
      expect(refundPayment).toHaveBeenCalledTimes(2);
      expect(captureEvent).toHaveBeenCalledOnce();
      expect(captureException).toHaveBeenCalledOnce();
    });

    it("reports the last check without funds as pending when its top-up is throttled", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const topUp = vi
        .spyOn(manteca, "topUp")
        .mockRejectedValueOnce(new Error("duplicate request"))
        .mockResolvedValue();
      const noFunds = new Error("no funds");
      const refundPayment = vi
        .spyOn(manteca, "refundPayment")
        .mockRejectedValueOnce(noFunds)
        .mockResolvedValue(withdraw);

      await appClient.index.$post(withLogs([payment]));
      await bullmq.hset(checks.toKey(opHash), "atm", attempts - 1);
      const last = await retry();

      expect(last?.attemptsMade).toBe(attempts - 1);
      expect(last?.failedReason).toBeUndefined();
      expect(last?.delay).toBeGreaterThanOrEqual(10_000);
      expect(last?.delay).toBeLessThan(30_000);
      expect(last?.data.toppedUp).toBe(false);
      expect(last?.data.refunded).toBeUndefined();
      expect(last?.data.reported).toBeUndefined();
      expect(topUp).toHaveBeenCalledOnce();
      expect(refundPayment).toHaveBeenCalledOnce();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(
        new Error("pay refund principal underfunded", { cause: noFunds }),
        {
          level: "error",
          fingerprint: ["pay-refund-no-funds"],
          tags: { withdraw: "none", automatic: "pending" },
          contexts: { refund: { account: payer, userOpHash: opHash, amount: "2449218", attempts } },
        },
      );

      await run();

      await expect(checks.getJobState(opHash)).resolves.toBe("completed");
      await expect(checks.getJob(opHash)).resolves.toHaveProperty("data.toppedUp", true);
      expect(topUp.mock.calls).toStrictEqual([
        [opHash, 2_449_218n, "ARS"],
        [opHash, 2_449_218n, "ARS"],
      ]);
      expect(refundPayment).toHaveBeenCalledTimes(2);
      expect(captureEvent).toHaveBeenCalledOnce();
      expect(captureException).toHaveBeenCalledOnce();
    });

    it("stops a check a week after the payment when the top-up after no funds is throttled", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const topUp = vi.spyOn(manteca, "topUp").mockRejectedValue(new Error("duplicate request"));
      const noFunds = new Error("no funds");
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockRejectedValue(noFunds);

      const start = Date.parse("2026-12-01T00:00:00Z") / 1000;
      vi.setSystemTime(start * 1000);
      await appClient.index.$post(withLogs([payment], start));
      vi.setSystemTime((start + 7 * 24 * 60 * 60) * 1000 + 1);

      await expect(run()).rejects.toThrow("pay top up not sent");
      await expect(checks.getJobState(opHash)).resolves.toBe("failed");
      expect(topUp).toHaveBeenCalledOnce();
      expect(refundPayment).toHaveBeenCalledOnce();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([
        [
          new Error("pay refund principal underfunded", { cause: noFunds }),
          {
            level: "error",
            fingerprint: ["pay-refund-no-funds"],
            tags: { withdraw: "none", automatic: "none" },
            contexts: { refund: { account: payer, userOpHash: opHash, amount: "2449218", attempts: 1 } },
          },
        ],
        [
          expect.objectContaining({ name: "UnrecoverableError", message: "pay top up not sent" }),
          {
            level: "error",
            contexts: {
              refund: { account: payer, userOpHash: opHash, attempts: 1, refunded: undefined, toppedUp: false },
            },
            tags: { queue: "ramp", userOpHash: opHash },
          },
        ],
      ]);
    });

    it("reports each cause of a failed top-up once", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const forbidden = new ServiceError(
        "Manteca",
        403,
        JSON.stringify({ internalStatus: "NO_CREDIT", message: "no credit" }),
        "NoCredit",
        "no credit",
      );
      const missing = new Error("missing deposit address");
      const unsupported = new Error("not supported chain id");
      const topUp = vi
        .spyOn(manteca, "topUp")
        .mockRejectedValueOnce(forbidden)
        .mockRejectedValueOnce(
          new ServiceError(
            "Manteca",
            403,
            JSON.stringify({ internalStatus: "NO_CREDIT", message: "still no credit" }),
            "NoCredit",
            "still no credit",
          ),
        )
        .mockRejectedValueOnce(missing)
        .mockRejectedValueOnce(missing)
        .mockRejectedValueOnce(unsupported)
        .mockResolvedValue();
      vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);
      const reports = [forbidden, missing, unsupported].map((cause) => [
        new Error("pay top up failed", { cause }),
        {
          level: "error",
          fingerprint: ["pay-top-up-failed"],
          contexts: { refund: { account: payer, userOpHash: opHash, amount: "2449218" } },
        },
      ]);

      await appClient.index.$post(withLogs([payment]));
      await retry();
      await retry();
      await retry();
      await retry();
      const fifth = await retry();

      expect(fifth?.data.reported).toStrictEqual([
        "pay top up failed: MantecaNoCredit",
        "pay top up failed: missing deposit address",
        "pay top up failed: not supported chain id",
      ]);
      expect(vi.mocked(captureException).mock.calls).toStrictEqual(reports);

      await run();

      await expect(checks.getJobState(opHash)).resolves.toBe("completed");
      expect(topUp).toHaveBeenCalledTimes(6);
      expect(vi.mocked(captureException).mock.calls).toStrictEqual(reports);
    });

    it("reports every check that finds no funds and checks again", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const noFunds = new Error("no funds", {
        cause: new ServiceError("Manteca", 400, "{}", "NoFunds", "Insufficient funds."),
      });
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockRejectedValue(noFunds);
      const report = (made: number, automatic = "pending") => [
        new Error("pay refund principal underfunded", { cause: noFunds }),
        {
          level: "error",
          fingerprint: ["pay-refund-no-funds"],
          tags: { withdraw: "none", automatic },
          contexts: { refund: { account: payer, userOpHash: opHash, amount: "2449218", attempts: made } },
        },
      ];

      await appClient.index.$post(withLogs([payment]));
      const first = await retry();

      expect(first?.failedReason).toBe("no funds");
      expect(first?.attemptsMade).toBe(1);
      expect(first?.finishedOn).toBeUndefined();
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([report(1)]);

      const second = await retry();

      expect(second?.failedReason).toBe("no funds");
      expect(second?.attemptsMade).toBe(2);
      expect(refundPayment.mock.calls).toStrictEqual([
        [opHash, payer, 2_449_218n, "ARS", chain.id],
        [opHash, payer, 2_449_218n, "ARS", chain.id],
      ]);
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([report(1), report(2)]);
      expect(captureEvent).not.toHaveBeenCalled();
    });

    it("reports the last check that finds no funds as no automatic refund", async () => {
      const noFunds = new Error("no funds", {
        cause: new ServiceError("Manteca", 400, "{}", "NoFunds", "Insufficient funds."),
      });
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      vi.spyOn(manteca, "refundPayment").mockRejectedValue(noFunds);

      await appClient.index.$post(withLogs([payment]));
      await bullmq.hset(checks.toKey(opHash), "atm", attempts - 1); // cspell:ignore hset

      await expect(run()).rejects.toThrow("no funds");
      await vi.waitFor(() => expect(captureException).toHaveBeenCalledTimes(2));
      await expect(checks.getJobState(opHash)).resolves.toBe("failed");
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([
        [
          new Error("pay refund principal underfunded", { cause: noFunds }),
          {
            level: "error",
            fingerprint: ["pay-refund-no-funds"],
            tags: { withdraw: "none", automatic: "none" },
            contexts: { refund: { account: payer, userOpHash: opHash, amount: "2449218", attempts } },
          },
        ],
        [
          noFunds,
          {
            level: "error",
            contexts: { refund: { account: payer, userOpHash: opHash, attempts, refunded: undefined, toppedUp: true } },
            tags: { queue: "ramp", userOpHash: opHash },
          },
        ],
      ]);
      expect(captureEvent).not.toHaveBeenCalled();
    });

    it("drops the check of an operation that reverted", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment");

      await appClient.index.$post(withLogs([payment]));
      mockOperation({ success: false });
      const watch = watchSpans();
      await run();

      await expectRoot(watch, {
        "pay.code": recorded,
        "pay.userOpHash": opHash,
        "pay.refunded": false,
        "pay.toppedUp": false,
        "pay.outcome": "reverted",
      });
      expect(refundPayment).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay refund operation reverted"), {
        level: "warning",
        contexts: { refund: { account: payer, userOpHash: opHash } },
      });
      await vi.waitFor(() =>
        expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
          userId: payer,
          headings: t("The payment failed"),
          contents: t("Your funds stayed in your account."),
          data: { userOpHash: opHash },
          idempotencyKey: v5(`https://exact.ly/pay/${opHash}/reverted`, v5.URL),
        }),
      );
    });

    it.each([
      ["another sender", { sender: settlement }],
      ["another code", { nonce: numberToHex(BigInt(encodeNonceKey("00000000-0000-4000-8000-000000000000")) << 64n) }],
    ] as const)("drops the check of an operation from %s", async (_, operation) => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment");

      await appClient.index.$post(withLogs([payment]));
      mockOperation({ success: true, ...operation });
      const watch = watchSpans();
      await run();

      await expectRoot(watch, {
        "pay.code": recorded,
        "pay.userOpHash": opHash,
        "pay.refunded": false,
        "pay.toppedUp": false,
        "pay.outcome": "mismatch",
      });
      expect(refundPayment).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay refund operation mismatch"), {
        level: "error",
        contexts: { refund: { account: payer, code: recorded, userOpHash: opHash } },
      });
    });

    it("refunds what the operation sent to the settlement", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);

      await appClient.index.$post(withLogs([payment]));
      const job = await checks.getJob(opHash);
      await job?.updateData({
        ...job.data,
        amount: "9000000",
        withdraws: [{ receiver: settlement, assets: "9000000" }],
      });
      await run();

      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS", chain.id);
    });

    it("refunds a payment sent on another network", { meta: { paid: true } }, async () => {
      const payer2 = await createPayer("block-pay-second-network", secondNetwork);
      const { receipt, operation, withdraw: log } = await payFrom(payer2, recorded);
      opHash = operation.args.userOpHash;
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      vi.spyOn(manteca, "getSettlements").mockImplementation((network) =>
        Promise.resolve({ WALLET_ARG: [network === secondNetwork.id ? settlement : payer] }),
      );
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);
      const watch = watchSpans();

      await appClient.index.$post({
        ...withLogs([webhookLog(receipt, log)]),
        query: { chain: String(secondNetwork.id) },
      });
      await run();

      await expectRoot(watch, {
        "pay.code": recorded,
        "pay.userOpHash": opHash,
        "pay.refunded": true,
        "pay.toppedUp": true,
        "pay.outcome": "refunded",
      });
      await expect(checks.getJobState(opHash)).resolves.toBe("completed");
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(
        opHash,
        payer2.account,
        2_449_218n,
        "ARS",
        secondNetwork.id,
      );
      expect(manteca.topUp).toHaveBeenCalledExactlyOnceWith(opHash, 2_449_218n, "ARS");
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: "PayRefund",
          level: "warning",
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          contexts: expect.objectContaining({
            refund: {
              account: payer2.account,
              userOpHash: opHash,
              amount: "2449218",
              created: true,
              reason: "expired",
              withdraw: withdraw.id,
              withdrawn: withdraw.amount,
            },
          }),
        }),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it("refunds a payment below the minimum order", { meta: { paid: true } }, async () => {
      await repay([{ receiver: settlement, assets: 1n }]);
      const getMinimum = vi.spyOn(manteca, "getMinimum");
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);
      const watch = watchSpans();

      await appClient.index.$post(withLogs([payment]));
      await run();

      await expectRoot(watch, {
        "pay.code": recorded,
        "pay.userOpHash": opHash,
        "pay.refunded": true,
        "pay.toppedUp": true,
        "pay.outcome": "refunded",
      });
      await expect(checks.getJobState(opHash)).resolves.toBe("completed");
      expect(getMinimum).not.toHaveBeenCalled();
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 1n, "ARS", chain.id);
      expect(manteca.topUp).toHaveBeenCalledOnce();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("ends a recorded settlement send the operation lacks as manual", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment");
      const watch = watchSpans();

      await appClient.index.$post(withLogs([payment]));
      mockOperation({ success: true, logs: [] });
      await run();

      await expectRoot(watch, {
        "pay.code": recorded,
        "pay.userOpHash": opHash,
        "pay.refunded": false,
        "pay.toppedUp": false,
        "pay.outcome": "manual",
      });
      expect(refundPayment).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("ends a check whose operation sent nothing to the settlement as unpaid", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment");
      const watch = watchSpans();
      await pay.enqueue({ account: payer, code: recorded, expireAt: null, timestamp, withdraws: [] }, opHash, 900_000);
      mockOperation({ success: true, logs: [] });
      await run();

      await expectRoot(watch, {
        "pay.code": recorded,
        "pay.userOpHash": opHash,
        "pay.refunded": false,
        "pay.toppedUp": false,
        "pay.outcome": "unpaid",
      });
      expect(refundPayment).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("ends as completed when the synthetic settles after the lock window", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      const getSynthetic = vi
        .spyOn(manteca, "getSynthetic")
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ ...synthetic, status: "COMPLETED" });
      const refundPayment = vi.spyOn(manteca, "refundPayment");
      const watch = watchSpans();
      await pay.enqueue({ account: payer, code: recorded, expireAt: null, timestamp, withdraws: [] }, opHash, 900_000);
      await run();

      await expectRoot(watch, {
        "pay.code": recorded,
        "pay.userOpHash": opHash,
        "pay.refunded": false,
        "pay.toppedUp": false,
        "pay.synthetic": synthetic.id,
        "pay.outcome": "completed",
      });
      await vi.waitFor(() => expect(getSynthetic.mock.calls).toStrictEqual([[opHash], [opHash]]));
      expect(refundPayment).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      await vi.waitFor(() =>
        expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
          userId: payer,
          headings: t("Payment completed"),
          contents: t("Your payment went through"),
          data: { userOpHash: opHash },
          idempotencyKey: v5(`https://exact.ly/pay/${opHash}/completed`, v5.URL),
        }),
      );
    });

    it("publishes a completed pay when its push fails", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue({ ...synthetic, status: "COMPLETED" });
      const error = new Error("onesignal down");
      sendPushNotificationMock.mockRejectedValueOnce(error);
      const publish = vi.spyOn(bullmq, "publish");
      await pay.enqueue({ account: payer, code: recorded, expireAt: null, timestamp, withdraws: [] }, opHash, 900_000);
      await run();

      await vi.waitFor(() =>
        expect(publish).toHaveBeenCalledExactlyOnceWith(
          "pay",
          payEvent(payer, { userOpHash: opHash, id: synthetic.id, status: "COMPLETED" }),
        ),
      );
      await vi.waitFor(() => expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" }));
    });

    it("publishes a cancelled pay the merchant refunded without a push", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue({
        ...synthetic,
        status: "CANCELLED",
        stages: {
          "1": { stageType: "WITHDRAW", errors: ["P4: Payment blocked by receiver"] },
          "2": { stageType: "REFUND", internalRefund: false },
        },
      });
      const publish = vi.spyOn(bullmq, "publish");
      await pay.enqueue({ account: payer, code: recorded, expireAt: null, timestamp, withdraws: [] }, opHash, 900_000);
      mockOperation({ success: true, logs: [] });
      await run();

      await vi.waitFor(() =>
        expect(publish).toHaveBeenCalledExactlyOnceWith(
          "pay",
          payEvent(payer, { userOpHash: opHash, status: "REFUNDING", reason: "P4" }),
        ),
      );
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("pushes the cancelled refund of a pay the merchant refunded", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue({
        ...synthetic,
        status: "CANCELLED",
        stages: {
          "1": { stageType: "WITHDRAW", errors: ["P4: Payment blocked by receiver"] },
          "2": { stageType: "REFUND", internalRefund: false },
        },
      });
      vi.spyOn(manteca, "getRefund").mockResolvedValue({ status: "CANCELLED" } as never);
      const publish = vi.spyOn(bullmq, "publish");
      await pay.enqueue({ account: payer, code: recorded, expireAt: null, timestamp, withdraws: [] }, opHash, 900_000);
      mockOperation({ success: true, logs: [] });
      await run();

      await vi.waitFor(() =>
        expect(publish).toHaveBeenCalledExactlyOnceWith(
          "pay",
          payEvent(payer, { userOpHash: opHash, status: "EXPIRED", reason: "P4" }),
        ),
      );
      await vi.waitFor(() =>
        expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
          userId: payer,
          headings: t("The payment failed"),
          contents: t("Contact support to recover your funds."),
          data: { userOpHash: opHash },
          idempotencyKey: v5(`https://exact.ly/pay/${opHash}/stuck`, v5.URL),
        }),
      );
    });

    it("publishes a completed pay the merchant refunded without a push", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue({
        ...synthetic,
        status: "COMPLETED",
        details: { refundedByRecipient: true },
      });
      const publish = vi.spyOn(bullmq, "publish");
      await pay.enqueue({ account: payer, code: recorded, expireAt: null, timestamp, withdraws: [] }, opHash, 900_000);
      await run();

      await vi.waitFor(() =>
        expect(publish).toHaveBeenCalledExactlyOnceWith(
          "pay",
          payEvent(payer, { userOpHash: opHash, id: synthetic.id, status: "COMPLETED" }),
        ),
      );
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("checks again while the operation receipt is not found", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment");

      await appClient.index.$post(withLogs([payment]));
      mockOperation(null);
      const check = await retry();

      expect(check?.failedReason).toBeUndefined();
      expect(check?.attemptsMade).toBe(0);
      expect(check?.data.missing).toBe(true);
      expect(refundPayment).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay refund operation not found"), {
        level: "warning",
        fingerprint: ["pay-refund-operation-not-found"],
        contexts: { refund: { account: payer, userOpHash: opHash } },
      });

      await retry();
      expect(captureException).toHaveBeenCalledOnce();
    });

    it.each([
      ["the lock is valid", new Date((timestamp + 24 * 60 * 60) * 1000).toISOString(), null, null, "pay lock valid"],
      ["the synthetic runs", null, synthetic, { success: true }, "pay synthetic pending"],
      ["the operation receipt is not found", null, null, null, "pay refund operation not found"],
    ] as const)(
      "reports and stops the check a week after the payment while %s",
      async (_, expireAt, current, op, reason) => {
        vi.spyOn(manteca, "getSynthetic").mockResolvedValue(current);
        const refundPayment = vi.spyOn(manteca, "refundPayment");
        mockOperation(op);

        const checked = delayed();
        await pay.enqueue(
          {
            account: payer,
            amount: "2449218",
            code: recorded,
            expireAt,
            timestamp: timestamp - 7 * 24 * 60 * 60,
            withdraws: [{ receiver: settlement, assets: "2449218" }],
          },
          opHash,
          0,
        );
        await checked;
        vi.setSystemTime(timestamp * 1000 + 1);

        await expect(run()).rejects.toThrow(reason);
        await expect(checks.getJobState(opHash)).resolves.toBe("failed");
        expect(refundPayment).not.toHaveBeenCalled();
        expect(captureException).toHaveBeenLastCalledWith(
          expect.objectContaining({ name: "UnrecoverableError", message: reason }),
          {
            level: "error",
            contexts: { refund: { account: payer, userOpHash: opHash, attempts: 1 } },
            tags: { queue: "ramp", userOpHash: opHash },
          },
        );
      },
    );

    it("reports and stops a refunded check a week after the payment while the top up keeps failing", async () => {
      vi.spyOn(manteca, "getRefund").mockResolvedValue(withdraw);
      const failure = new Error("manteca down");
      const topUp = vi.spyOn(manteca, "topUp").mockRejectedValue(failure);
      const refundPayment = vi.spyOn(manteca, "refundPayment");
      vi.setSystemTime(timestamp * 1000 + 1);

      await Promise.all([
        expect(finished(results, opHash)).rejects.toThrow("pay top up not sent"),
        pay.enqueue(
          { account: payer, code: recorded, expireAt: null, refunded: true, timestamp: timestamp - 7 * 24 * 60 * 60 },
          opHash,
          0,
        ),
      ]);

      await vi.waitFor(() => expect(captureException).toHaveBeenCalledTimes(2));
      await expect(checks.getJobState(opHash)).resolves.toBe("failed");
      expect(topUp).toHaveBeenCalledExactlyOnceWith(opHash, 2_449_218n, "ARS");
      expect(refundPayment).not.toHaveBeenCalled();
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([
        [
          new Error("pay top up failed", { cause: failure }),
          {
            level: "error",
            fingerprint: ["pay-top-up-failed"],
            contexts: { refund: { account: payer, userOpHash: opHash, amount: "2449218" } },
          },
        ],
        [
          expect.objectContaining({ name: "UnrecoverableError", message: "pay top up not sent" }),
          {
            level: "error",
            contexts: { refund: { account: payer, userOpHash: opHash, attempts: 1, refunded: true, toppedUp: false } },
            tags: { queue: "ramp", userOpHash: opHash },
          },
        ],
      ]);
    });

    it("reports and stops a check a week after the payment when the refund goes out and the top up fails", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const failure = new Error("manteca down");
      const topUp = vi.spyOn(manteca, "topUp").mockRejectedValue(failure);
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);

      const start = Date.parse("2026-12-01T00:00:00Z") / 1000;
      vi.setSystemTime(start * 1000);
      await appClient.index.$post(withLogs([payment], start));
      vi.setSystemTime((start + 7 * 24 * 60 * 60) * 1000 + 1);

      await expect(run()).rejects.toThrow("pay top up not sent");
      await expect(checks.getJobState(opHash)).resolves.toBe("failed");
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS", chain.id);
      expect(topUp).toHaveBeenCalledExactlyOnceWith(opHash, 2_449_218n, "ARS");
      expect(captureEvent).toHaveBeenCalledOnce();
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([
        [
          new Error("pay top up failed", { cause: failure }),
          {
            level: "error",
            fingerprint: ["pay-top-up-failed"],
            contexts: { refund: { account: payer, userOpHash: opHash, amount: "2449218" } },
          },
        ],
        [
          expect.objectContaining({ name: "UnrecoverableError", message: "pay top up not sent" }),
          {
            level: "error",
            contexts: { refund: { account: payer, userOpHash: opHash, attempts: 1, refunded: true, toppedUp: false } },
            tags: { queue: "ramp", userOpHash: opHash },
          },
        ],
      ]);
    });

    it(
      "refunds only the payment to the argentina settlement and ignores other withdraws",
      { meta: { paid: true } },
      async () => {
        const brazil = parse(validation.Address, padHex("0xb7a", { size: 20 }));
        vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement], CRYPTO_GLOBAL: [brazil] });
        await repay([
          { receiver: settlement, assets: 2_449_218n },
          { receiver: brazil, assets: 1_000_000n },
          { receiver: stranger, assets: 5n },
        ]);
        vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
        vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
        const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);
        const watch = watchSpans();

        await appClient.index.$post(withLogs([payment]));
        await run();

        await expectRoot(watch, {
          "pay.code": recorded,
          "pay.userOpHash": opHash,
          "pay.refunded": true,
          "pay.toppedUp": true,
          "pay.outcome": "manual",
        });

        expect(enqueue).toHaveBeenCalledExactlyOnceWith(
          {
            account: payer,
            amount: "2449218",
            code: recorded,
            expireAt: null,
            timestamp,
            withdraws: [
              { receiver: settlement, assets: "2449218" },
              { receiver: brazil, assets: "1000000" },
            ],
          },
          opHash,
          900_000,
        );
        expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS", chain.id);
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay refund unsupported entity"), {
          level: "error",
          contexts: { refund: { account: payer, userOpHash: opHash, amount: "1000000" } },
        });
      },
    );

    it("doesn't check a payment again when its delivery repeats after the check", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);

      await appClient.index.$post(withLogs([payment]));
      await run();
      await appClient.index.$post(withLogs([payment]));

      await expect(checks.getJobState(opHash)).resolves.toBe("completed");
      await expect(checks.getJob(opHash)).resolves.toHaveProperty("finishedOn", expect.any(Number));
      expect(refundPayment).toHaveBeenCalledOnce();
      expect(captureEvent).toHaveBeenCalledOnce();
    });

    it(
      "refunds a payment to a settlement that rotated after the hook while manteca still lists it",
      { meta: { paid: true } },
      async () => {
        const rotated = parse(validation.Address, padHex("0xa75", { size: 20 }));
        const { account, receipt, operation, withdraws } = await payOnchain("block-pay-refund-rotated", recorded);
        opHash = operation.args.userOpHash;
        vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
        vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
        const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);

        await appClient.index.$post(withLogs(withdraws.map((log) => webhookLog(receipt, log))));
        vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [rotated, settlement] });
        await run();

        expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, account, 2_449_218n, "ARS", chain.id);
        expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            message: "PayRefund",
            level: "warning",
            // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
            contexts: expect.objectContaining({
              refund: {
                account,
                userOpHash: opHash,
                amount: "2449218",
                created: true,
                reason: "expired",
                withdraw: withdraw.id,
                withdrawn: withdraw.amount,
              },
            }),
          }),
        );
        expect(manteca.topUp).toHaveBeenCalledExactlyOnceWith(opHash, 2_449_218n, "ARS");
        expect(captureException).not.toHaveBeenCalled();
      },
    );

    it("refunds the sum of the payments to every listed argentina settlement", { meta: { paid: true } }, async () => {
      const rotated = parse(validation.Address, padHex("0xa76", { size: 20 }));
      await collect(rotated);
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [rotated, settlement] });
      const { account, receipt, operation, withdraws } = await payOnchain("block-pay-refund-listed", recorded, [
        settlement,
        rotated,
      ]);
      opHash = operation.args.userOpHash;
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refund = { ...withdraw, amount: "4.898436" };
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(refund);

      await appClient.index.$post(withLogs(withdraws.map((log) => webhookLog(receipt, log))));
      await run();

      expect(enqueue).toHaveBeenCalledExactlyOnceWith(
        {
          account,
          amount: "4898436",
          code: recorded,
          expireAt: null,
          timestamp,
          withdraws: [
            { receiver: settlement, assets: "2449218" },
            { receiver: rotated, assets: "2449218" },
          ],
        },
        opHash,
        900_000,
      );
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, account, 4_898_436n, "ARS", chain.id);
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: "PayRefund",
          level: "warning",
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          contexts: expect.objectContaining({
            refund: {
              account,
              userOpHash: opHash,
              amount: "4898436",
              created: true,
              reason: "expired",
              withdraw: refund.id,
              withdrawn: refund.amount,
            },
          }),
        }),
      );
      expect(manteca.topUp).toHaveBeenCalledExactlyOnceWith(opHash, 4_898_436n, "ARS");
      expect(captureException).not.toHaveBeenCalled();
    });

    it("reports a payment to a settlement that rotated after the hook", async () => {
      const rotated = parse(validation.Address, padHex("0xa75", { size: 20 }));
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment");
      const watch = watchSpans();

      await appClient.index.$post(withLogs([payment]));
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [rotated] });
      await run();

      await expectRoot(watch, {
        "pay.code": recorded,
        "pay.userOpHash": opHash,
        "pay.refunded": false,
        "pay.toppedUp": false,
        "pay.outcome": "manual",
      });
      expect(refundPayment).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay refund unknown settlement"), {
        level: "error",
        contexts: {
          refund: { account: payer, userOpHash: opHash, amount: "0", withdraws: [`${settlement}:2449218`] },
        },
      });
    });

    it("ignores the settlement carried by a job", async () => {
      const other = parse(validation.Address, padHex("0xa75", { size: 20 }));
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [other] });
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment");

      const done = finished(results, opHash);
      await pay.enqueue({ account: payer, code: recorded, expireAt: null, settlement, timestamp } as never, opHash, 0);
      await done;

      expect(refundPayment).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay refund unknown settlement"), {
        level: "error",
        contexts: {
          refund: { account: payer, userOpHash: opHash, amount: "0", withdraws: [`${settlement}:2449218`] },
        },
      });
    });

    it("reports a payment to another settlement that rotated before the check", { meta: { paid: true } }, async () => {
      const brazil = parse(validation.Address, padHex("0xb7a", { size: 20 }));
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement], CRYPTO_GLOBAL: [brazil] });
      await repay([brazil]);
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment");

      await appClient.index.$post(withLogs([payment]));
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
      await run();

      expect(refundPayment).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay refund unknown settlement"), {
        level: "error",
        contexts: {
          refund: { account: payer, userOpHash: opHash, amount: "0", withdraws: [`${brazil}:2449218`] },
        },
      });
    });

    it("reports an unknown settlement once while the refund fails", { meta: { paid: true } }, async () => {
      const blocked = new ServiceError("Manteca", 409, "operation blocked");
      const brazil = parse(validation.Address, padHex("0xb7a", { size: 20 }));
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement], CRYPTO_GLOBAL: [brazil] });
      await repay([settlement, { receiver: brazil, assets: 5n }, { receiver: stranger, assets: 7n }]);
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockRejectedValue(blocked);

      await appClient.index.$post(withLogs([payment]));
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
      await retry();
      const second = await retry();

      expect(second?.data.reported).toStrictEqual(["pay refund unknown settlement", String(blocked)]);
      expect(refundPayment).toHaveBeenCalledTimes(2);
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([
        [
          new Error("pay refund unknown settlement"),
          {
            level: "error",
            contexts: {
              refund: { account: payer, userOpHash: opHash, amount: "2449218", withdraws: [`${brazil}:5`] },
            },
          },
        ],
        [
          blocked,
          {
            level: "error",
            contexts: { refund: { account: payer, userOpHash: opHash, amount: "2449218" } },
          },
        ],
      ]);
    });

    it("reports a payment to a settlement that rotated before a check without the settled amount", async () => {
      const rotated = parse(validation.Address, padHex("0xa75", { size: 20 }));
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [rotated] });
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment");

      const done = finished(results, opHash);
      await pay.enqueue({ account: payer, code: recorded, expireAt: null, timestamp }, opHash, 0);
      await done;

      expect(refundPayment).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay refund unknown settlement"), {
        level: "error",
        contexts: {
          refund: { account: payer, userOpHash: opHash, amount: "0", withdraws: [`${settlement}:2449218`] },
        },
      });
    });

    it(
      "refunds only the argentina settlement of a payment to two settlements without a lock",
      { meta: { paid: true } },
      async () => {
        const brazil = parse(validation.Address, padHex("0xb7a", { size: 20 }));
        vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement], CRYPTO_GLOBAL: [brazil] });
        await repay([
          { receiver: settlement, assets: 2_449_218n },
          { receiver: brazil, assets: 1_000_000n },
        ]);
        vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
        vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
        const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);
        const topUp = vi.spyOn(manteca, "topUp").mockResolvedValue();

        await appClient.index.$post(withLogs([payment]));
        await run();

        expect(enqueue).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ amount: "2449218" }),
          opHash,
          expect.any(Number),
        );
        expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS", chain.id);
        expect(topUp).toHaveBeenCalledExactlyOnceWith(opHash, 2_449_218n, "ARS");
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay refund unsupported entity"), {
          level: "error",
          contexts: { refund: { account: payer, userOpHash: opHash, amount: "1000000" } },
        });
      },
    );

    it(
      "keeps a partly refunded payment for manual reconciliation after its top-up runs again",
      { meta: { paid: true } },
      async () => {
        const brazil = parse(validation.Address, padHex("0xb7a", { size: 20 }));
        vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement], CRYPTO_GLOBAL: [brazil] });
        await repay([
          { receiver: settlement, assets: 2_449_218n },
          { receiver: brazil, assets: 1_000_000n },
        ]);
        vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
        vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
        vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);
        vi.spyOn(manteca, "getRefund").mockResolvedValue(withdraw);
        const topUp = vi.spyOn(manteca, "topUp").mockRejectedValueOnce(new Error("top up down")).mockResolvedValue();

        const watch = watchSpans();
        await appClient.index.$post(withLogs([payment]));
        const job = await retry();
        await run();

        expect(job?.data).toMatchObject({ refunded: true, manual: true, toppedUp: false });
        expect(topUp).toHaveBeenCalledTimes(2);
        expect(captureException).toHaveBeenCalledTimes(2);
        expect(captureException).toHaveBeenNthCalledWith(1, new Error("pay top up failed"), {
          level: "error",
          fingerprint: ["pay-top-up-failed"],
          contexts: { refund: { account: payer, userOpHash: opHash, amount: "2449218" } },
        });
        expect(captureException).toHaveBeenNthCalledWith(2, new Error("pay refund unsupported entity"), {
          level: "error",
          contexts: { refund: { account: payer, userOpHash: opHash, amount: "1000000" } },
        });
        expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ message: "PayRefund", level: "warning" }),
        );
        await expectRoot(watch, {
          "pay.code": recorded,
          "pay.userOpHash": opHash,
          "pay.refunded": true,
          "pay.toppedUp": true,
          "pay.outcome": "manual",
        });
      },
    );

    it("refunds a payment to a settlement other than the argentina one", { meta: { paid: true } }, async () => {
      const brazil = parse(validation.Address, padHex("0xb7a", { size: 20 }));
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement], CRYPTO_GLOBAL: [brazil] });
      await repay([brazil]);
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue({
        ...lock,
        code: recorded,
        paymentAsset: "BRL",
        sender: { ...lock.sender, legalId: "99999999" },
      });
      vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);
      const topUp = vi.spyOn(manteca, "topUp").mockResolvedValue();

      await appClient.index.$post(withLogs([payment]));
      await run();

      expect(enqueue).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ amount: "2449218" }),
        opHash,
        expect.any(Number),
      );
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "BRL", chain.id);
      expect(topUp).toHaveBeenCalledExactlyOnceWith(opHash, 2_449_218n, "BRL");
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["BOB", "BOB", 2_449_218n],
      ["BRL", "BRL", 2_449_218n],
      ["CLP", "CLP", 2_449_218n],
      ["COP", "COP", 2_449_218n],
      ["GTQ", "GTQ", 2_449_218n],
      ["MXN", "MXN", 2_449_218n],
      ["PAB", "PAB", 2_449_218n],
      ["PEN", "PEN", 2_449_218n],
      ["PYG", "PYG", 2_449_218n],
      ["VES", "VES", 2_449_218n],
      ["USDC", undefined, 0n],
    ] as const)(
      "refunds a %s payment to a shared settlement only in the currency of its lock",
      { meta: { paid: true } },
      async (asset, refunded, amount) => {
        const shared = parse(validation.Address, padHex("0xc6b", { size: 20 }));
        vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement], CRYPTO_GLOBAL: [shared] });
        await repay([shared]);
        vi.spyOn(manteca, "getPaymentLock").mockResolvedValue({
          ...lock,
          code: recorded,
          paymentAsset: asset,
          sender: { ...lock.sender, legalId: "99999999" },
        });
        vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
        vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
        const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);
        const topUp = vi.spyOn(manteca, "topUp").mockResolvedValue();

        await appClient.index.$post(withLogs([payment]));
        await run();

        expect(enqueue).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ amount: String(amount) }),
          opHash,
          expect.any(Number),
        );
        expect(refundPayment.mock.calls).toStrictEqual(refunded ? [[opHash, payer, amount, refunded, chain.id]] : []);
        expect(topUp.mock.calls).toStrictEqual(refunded ? [[opHash, amount, refunded]] : []);
        const reports = refunded ? [] : [new Error("pay refund unsupported entity")];
        expect(captureException).toHaveBeenCalledTimes(reports.length);
        for (const report of reports) {
          expect(captureException).toHaveBeenCalledWith(report, {
            level: "error",
            contexts: { refund: { account: payer, userOpHash: opHash, amount: "2449218" } },
          });
        }
        const refund = refunded ? "automatic" : "manual";
        expect(core.captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay not executed"), {
          level: refunded ? "info" : "error",
          fingerprint: ["pay-not-executed", refund],
          tags: { refund, userOpHash: opHash, cause: "payer" },
          contexts: {
            payment: {
              account: payer,
              userOpHash: opHash,
              amount: "2449218",
              code: recorded,
              cause: "payer",
              persona: "act_pay",
              ...(refunded && { refund }),
            },
          },
        });
      },
    );

    it("refunds a payment whose lock is not in a pay currency like one without a lock", async () => {
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue({
        ...lock,
        code: recorded,
        paymentAsset: "USDC",
        sender: { ...lock.sender, legalId: "99999999" },
      });
      vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);
      const topUp = vi.spyOn(manteca, "topUp").mockResolvedValue();

      await appClient.index.$post(withLogs([payment]));
      await run();

      expect(enqueue).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ amount: "2449218" }),
        opHash,
        expect.any(Number),
      );
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS", chain.id);
      expect(topUp).toHaveBeenCalledExactlyOnceWith(opHash, 2_449_218n, "ARS");
      expect(core.captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay not executed"), {
        level: "info",
        fingerprint: ["pay-not-executed", "automatic"],
        tags: { refund: "automatic", userOpHash: opHash, cause: "payer" },
        contexts: {
          payment: {
            account: payer,
            userOpHash: opHash,
            amount: "2449218",
            code: recorded,
            cause: "payer",
            persona: "act_pay",
            refund: "automatic",
          },
        },
      });
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: "PayRefund",
          level: "warning",
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          contexts: expect.objectContaining({
            refund: {
              account: payer,
              userOpHash: opHash,
              amount: "2449218",
              created: true,
              reason: "payer",
              withdraw: withdraw.id,
              withdrawn: withdraw.amount,
            },
          }),
        }),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["VES", "2449218"],
      ["BRL", "2449218"],
      [undefined, "0"],
    ] as const)(
      "keeps the refund amount of a %s payment to a shared settlement unknown until its lock loads",
      { meta: { paid: true } },
      async (asset, amount) => {
        const error = new ServiceError("Manteca", 503, "unavailable");
        const shared = parse(validation.Address, padHex("0xc6b", { size: 20 }));
        vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement], CRYPTO_GLOBAL: [shared] });
        await repay([shared]);
        vi.spyOn(manteca, "getPaymentLock")
          .mockRejectedValueOnce(error)
          .mockResolvedValue(
            asset && { ...lock, expireAt: new Date(timestamp * 1000).toISOString(), paymentAsset: asset },
          );
        vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
        const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);
        vi.spyOn(manteca, "topUp").mockResolvedValue();

        const response = await appClient.index.$post(withLogs([payment]));
        const job = await retry();

        expect(response.status).toBe(500);
        expect(enqueue).toHaveBeenCalledExactlyOnceWith(
          { account: payer, code: recorded, timestamp, withdraws: [{ receiver: shared, assets: "2449218" }] },
          opHash,
          900_000,
        );
        expect(job?.data.amount).toBe(amount);
        expect(job?.data.payment?.currency).toBe(asset);
        expect(refundPayment).not.toHaveBeenCalled();
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
          tags: { userOpHash: opHash },
          level: "error",
          contexts: { payment: { account: payer, userOpHash: opHash, code: recorded } },
        });
        expect(core.captureException).not.toHaveBeenCalled();
      },
    );

    it.each(["BOB", "BRL", "CLP", "COP", "GTQ", "MXN", "PAB", "PEN", "PYG", "VES"])(
      "keeps the automatic refund of a %s payment when the redelivery finds its lock expired",
      { meta: { paid: true } },
      async (asset) => {
        const error = new ServiceError("Manteca", 503, "unavailable");
        const shared = parse(validation.Address, padHex("0xc6b", { size: 20 }));
        vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement], CRYPTO_GLOBAL: [shared] });
        await repay([shared]);
        vi.spyOn(manteca, "getPaymentLock")
          .mockResolvedValueOnce({ ...lock, code: recorded, paymentAsset: asset })
          .mockResolvedValue(null);
        vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
        vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
        const executePayment = vi.spyOn(manteca, "executePayment").mockRejectedValue(error);

        const first = await appClient.index.$post(withLogs([payment]));
        const redelivered = await appClient.index.$post(withLogs([payment]));

        expect([first.status, redelivered.status]).toStrictEqual([500, 200]);
        expect(executePayment).toHaveBeenCalledExactlyOnceWith(recorded, opHash);
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
          tags: { userOpHash: opHash },
          level: "error",
          contexts: { payment: { account: payer, userOpHash: opHash, code: recorded } },
        });
        expect(core.captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay not executed"), {
          level: "info",
          fingerprint: ["pay-not-executed", "automatic"],
          tags: { cause: "expired", refund: "automatic", userOpHash: opHash },
          contexts: {
            payment: {
              account: payer,
              amount: "2449218",
              cause: "expired",
              code: recorded,
              refund: "automatic",
              userOpHash: opHash,
            },
          },
        });
      },
    );

    it("keeps the currency of a VES lock when settlements fail after it loads", { meta: { paid: true } }, async () => {
      const error = new ServiceError("Manteca", 503, "unavailable");
      const shared = parse(validation.Address, padHex("0xc6b", { size: 20 }));
      vi.spyOn(manteca, "getSettlements")
        .mockResolvedValueOnce({ WALLET_ARG: [settlement], CRYPTO_GLOBAL: [shared] })
        .mockRejectedValueOnce(error)
        .mockResolvedValue({ WALLET_ARG: [settlement], CRYPTO_GLOBAL: [shared] });
      await repay([shared]);
      vi.spyOn(manteca, "getPaymentLock")
        .mockRejectedValueOnce(error)
        .mockResolvedValueOnce({ ...lock, expireAt: new Date(timestamp * 1000).toISOString(), paymentAsset: "VES" })
        .mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);
      vi.spyOn(manteca, "topUp").mockResolvedValue();

      await appClient.index.$post(withLogs([payment]));
      const failed = await retry();
      const job = await retry();

      expect(failed?.data.payment?.currency).toBe("VES");
      expect(failed?.data.amount).toBeUndefined();
      expect(job?.data.payment?.currency).toBe("VES");
      expect(job?.data.amount).toBe("2449218");
      expect(refundPayment).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        tags: { userOpHash: opHash },
        level: "error",
        contexts: { payment: { account: payer, userOpHash: opHash, code: recorded } },
      });
      expect(core.captureException).not.toHaveBeenCalled();
    });

    it(
      "refunds a VES payment from the lock a redelivery saved after the lock expires",
      { meta: { paid: true } },
      async () => {
        const error = new ServiceError("Manteca", 503, "unavailable");
        const shared = parse(validation.Address, padHex("0xc6b", { size: 20 }));
        vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement], CRYPTO_GLOBAL: [shared] });
        await repay([shared]);
        vi.spyOn(manteca, "getPaymentLock")
          .mockRejectedValueOnce(error)
          .mockResolvedValueOnce({
            ...lock,
            code: recorded,
            paymentAsset: "VES",
            sender: { ...lock.sender, legalId: "99999999" },
          })
          .mockResolvedValue(null);
        vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
        vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
        const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);
        vi.spyOn(manteca, "topUp").mockResolvedValue();

        const first = await appClient.index.$post(withLogs([payment]));
        const redelivered = await appClient.index.$post(withLogs([payment]));
        const job = await retry();

        expect([first.status, redelivered.status]).toStrictEqual([500, 200]);
        expect(job?.data.payment?.currency).toBe("VES");
        expect(job?.data.amount).toBe("2449218");
        expect(refundPayment).not.toHaveBeenCalled();
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
          tags: { userOpHash: opHash },
          level: "error",
          contexts: { payment: { account: payer, userOpHash: opHash, code: recorded } },
        });
        expect(core.captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay not executed"), {
          level: "info",
          fingerprint: ["pay-not-executed", "automatic"],
          tags: { cause: "payer", refund: "automatic", userOpHash: opHash },
          contexts: {
            payment: {
              account: payer,
              amount: "2449218",
              cause: "payer",
              code: recorded,
              persona: "act_pay",
              refund: "automatic",
              userOpHash: opHash,
            },
          },
        });
      },
    );

    it("reports a payment to another entity without a refund", { meta: { paid: true } }, async () => {
      const brazil = parse(validation.Address, padHex("0xb7a", { size: 20 }));
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement], CRYPTO_GLOBAL: [brazil] });
      await repay([brazil]);
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment");

      await appClient.index.$post(withLogs([payment]));
      await run();

      expect(refundPayment).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay refund unsupported entity"), {
        level: "error",
        contexts: { refund: { account: payer, userOpHash: opHash, amount: "2449218" } },
      });
      expect(core.captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay not executed"), {
        level: "error",
        fingerprint: ["pay-not-executed", "manual"],
        tags: { refund: "manual", userOpHash: opHash, cause: "expired" },
        contexts: {
          payment: { account: payer, userOpHash: opHash, amount: "2449218", code: recorded, cause: "expired" },
        },
      });
    });

    it.each([
      ["reads the lock", lock.expireAt],
      ["fails to read the lock", undefined],
    ] as const)("refunds a payment whose first delivery %s while the settlements fail to load", async (_, expireAt) => {
      const error = new ServiceError("Manteca", 503, "unavailable");
      vi.spyOn(manteca, "getSettlements")
        .mockRejectedValueOnce(error)
        .mockResolvedValue({ WALLET_ARG: [settlement] });
      const getPaymentLock = vi.spyOn(manteca, "getPaymentLock");
      if (expireAt) getPaymentLock.mockResolvedValueOnce(lock);
      else getPaymentLock.mockRejectedValueOnce(error);
      getPaymentLock.mockResolvedValueOnce(lock).mockResolvedValue(null);
      vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
      let stored: unknown;
      const executePayment = vi.spyOn(manteca, "executePayment").mockImplementation(async () => {
        const job = await checks.getJob(opHash);
        stored = job?.data.payment;
        return synthetic;
      });
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue({ ...synthetic, status: "CANCELLED" });
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);

      const failed = await appClient.index.$post(withLogs([payment]));
      const redelivered = await appClient.index.$post(withLogs([payment]));
      if (!expireAt) {
        await retry();
        vi.setSystemTime((timestamp + 300) * 1000);
      }
      await run();

      expect(failed.status).toBe(500);
      expect(redelivered.status).toBe(200);
      expect(enqueue.mock.calls[0]).toStrictEqual([
        {
          account: payer,
          code: recorded,
          ...(expireAt && { expireAt, lockedAt: lock.creationTime, payment: summary }),
          timestamp,
        },
        opHash,
        900_000,
      ]);
      expect(stored).toStrictEqual(expireAt && summary);
      expect(executePayment).toHaveBeenCalledExactlyOnceWith(recorded, opHash);
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS", chain.id);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
      expect(core.captureException).not.toHaveBeenCalled();
    });

    it("tracks the merchant of a redelivered payment whose first delivery fails to read the lock", async () => {
      const error = new ServiceError("Manteca", 503, "unavailable");
      vi.spyOn(manteca, "getPaymentLock").mockRejectedValueOnce(error).mockResolvedValue(lock);
      vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
      const executePayment = vi.spyOn(manteca, "executePayment").mockResolvedValue(synthetic);
      segment.track.mockClear();
      const update = {
        event: "SYNTHETIC_STATUS_UPDATE",
        data: { id: "synthetic", externalId: opHash, status: "COMPLETED", type: "QR3_PAYMENT" },
      };

      const failed = await appClient.index.$post(withLogs([payment]));
      const redelivered = await appClient.index.$post(withLogs([payment]));
      const webhook = await testClient(
        createMantecaHook({
          database,
          manteca,
          mantecaWebhookKey: "manteca",
          onesignal: defaults.onesignal,
          pay,
          redis,
          sardine: createSardine("sardine", "https://sardine.test"),
          segment: createSegment("segment"),
        }).app,
      ).index.$post({
        header: {
          "md-webhook-signature": createHmac("sha256", "manteca").update(JSON.stringify(update)).digest("hex"),
        },
        json: update as never,
      });

      expect([failed.status, redelivered.status, webhook.status]).toStrictEqual([500, 200, 200]);
      expect(executePayment).toHaveBeenCalledExactlyOnceWith(recorded, opHash);
      await vi.waitFor(() =>
        expect(segment.track).toHaveBeenCalledExactlyOnceWith({
          userId: payer,
          event: "PayCompleted",
          messageId: v5(`https://exact.ly/pay-completed/${opHash}`, v5.URL),
          properties: {
            id: opHash,
            source: null,
            merchant: { name: summary.merchant, country: "AR" },
            amount: Number(summary.amount),
            currency: "ARS",
            usdAmount: Number(summary.usd),
          },
        }),
      );
      await expect(checks.getJob(opHash)).resolves.toHaveProperty("data.payment", summary);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        tags: { userOpHash: opHash },
        level: "error",
        contexts: { payment: { account: payer, userOpHash: opHash, code: recorded } },
      });
      expect(core.captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["stays unknown", undefined, false],
      ["loads at the check", "ARS", true],
      ["loads in another asset", "USDC", false],
    ])("refunds a payment whose lock fails to load at the hook and %s", async (_, asset, summarized) => {
      const error = new ServiceError("Manteca", 503, "unavailable");
      const getPaymentLock = vi
        .spyOn(manteca, "getPaymentLock")
        .mockRejectedValueOnce(error)
        .mockResolvedValue(
          asset ? { ...lock, expireAt: new Date(timestamp * 1000).toISOString(), paymentAsset: asset } : null,
        );
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const executePayment = vi.spyOn(manteca, "executePayment");
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);

      const response = await appClient.index.$post(withLogs([payment]));
      const job = await retry();
      vi.setSystemTime((timestamp + 300) * 1000 - 1);
      await retry();
      vi.setSystemTime((timestamp + 300) * 1000);
      await run();

      expect(response.status).toBe(500);
      expect(enqueue).toHaveBeenCalledExactlyOnceWith(
        {
          account: payer,
          amount: "2449218",
          code: recorded,
          timestamp,
          withdraws: [{ receiver: settlement, assets: "2449218" }],
        },
        opHash,
        900_000,
      );
      expect(job?.data.expireAt).toBe(new Date(timestamp * 1000).toISOString());
      expect(job?.data.payment).toStrictEqual(summarized ? summary : undefined);
      expect(executePayment).not.toHaveBeenCalled();
      expect(getPaymentLock.mock.calls).toStrictEqual([[recorded], [recorded]]);
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS", chain.id);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        tags: { userOpHash: opHash },
        level: "error",
        contexts: { payment: { account: payer, userOpHash: opHash, code: recorded } },
      });
      expect(core.captureException).not.toHaveBeenCalled();
    });

    it("sends one payment root after a check that failed to enqueue is redelivered", async () => {
      const failure = new Error("redis down");
      enqueue.mockRejectedValueOnce(failure);
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(lock);
      vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
      const executePayment = vi.spyOn(manteca, "executePayment").mockResolvedValue(synthetic);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue({ ...synthetic, status: "COMPLETED" });
      const spans = recordSpans();

      const response = await appClient.index.$post(withLogs([payment]));
      const queued = await checks.getJob(opHash);
      const retryable = spans();
      const watch = watchSpans();
      const redelivered = await appClient.index.$post(withLogs([payment]));
      await run();
      await vi.waitFor(() =>
        expect(watch.spans().filter(({ attributes: { "sentry.op": op } }) => op === "pay")).toHaveLength(1),
      );
      watch.off?.();

      expect([response.status, redelivered.status]).toStrictEqual([500, 200]);
      expect(queued).toBeUndefined();
      expect(retryable.filter(({ attributes: { "sentry.op": op } }) => op === "pay")).toStrictEqual([]);
      expect(watch.spans().filter(({ attributes: { "sentry.op": op } }) => op === "pay")).toMatchObject([
        {
          trace_id: recorded.replaceAll("-", ""),
          span_id: recorded.replaceAll("-", "").slice(16),
          start_timestamp: Date.parse(lock.creationTime) / 1000,
          status: "ok",
        },
      ]);
      expect(payAttributes(watch.spans().find(({ attributes: { "sentry.op": op } }) => op === "pay"))).toStrictEqual({
        "pay.code": recorded,
        "pay.userOpHash": opHash,
        "pay.refunded": false,
        "pay.toppedUp": false,
        "pay.synthetic": synthetic.id,
        "pay.outcome": "completed",
      });
      expect(executePayment.mock.calls).toStrictEqual([
        [recorded, opHash],
        [recorded, opHash],
      ]);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(failure, {
        tags: { userOpHash: opHash },
        level: "error",
        contexts: { payment: { account: payer, userOpHash: opHash, code: recorded } },
      });
      expect(core.captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["timestamp", { timestamp: Number.NaN }, undefined],
      ["lock expiry", { expireAt: "soon" }, undefined],
      ["refunded flag", { refunded: "1.5" as unknown as boolean }, "1.5"],
    ])("fails a check with an invalid %s", async (_, data, refunded) => {
      const roots: core.Span[] = [];
      const off = core.getClient()?.on("spanEnd", (span) => {
        if (core.spanToJSON(span).attributes["sentry.op"] === "pay") roots.push(span);
      });
      const done = finished(results, opHash);
      await pay.enqueue({ account: payer, code: recorded, timestamp, withdraws: [], ...data }, opHash, 0);

      await expect(done).rejects.toThrow("invalid job data");
      await vi.waitFor(() => expect(captureException).toHaveBeenCalledOnce());
      off?.();
      expect(roots.map((span) => core.getCapturedScopesOnSpan(span).scope?.getScopeData().user)).toStrictEqual([
        { id: payer },
      ]);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ name: "UnrecoverableError", message: "invalid job data" }),
        {
          level: "error",
          contexts: { refund: { account: payer, userOpHash: opHash, attempts: 1, refunded } },
          tags: { queue: "ramp", userOpHash: opHash },
        },
      );
    });

    it("reports a check only once its attempts run out", async () => {
      const setScopeUser = await spyScopeSetUser();
      const error = new Error("pay lock valid");
      const job = {
        attemptsMade: attempts - 1,
        data: { account: payer, code: recorded, timestamp },
        id: opHash,
        name: "pay",
        opts: { attempts },
      };
      const publish = vi.spyOn(bullmq, "publish");

      worker.queue.emit("failed", job as Job<Check>, error, "active");
      worker.queue.emit(
        "failed",
        { ...job, attemptsMade: attempts, finishedOn: Date.now() } as Job<Check>,
        error,
        "active",
      );

      await vi.waitFor(() =>
        expect(publish).toHaveBeenCalledExactlyOnceWith(
          "pay",
          payEvent(payer, { userOpHash: opHash, status: "REFUNDING" }),
        ),
      );
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        level: "error",
        contexts: { refund: { account: payer, userOpHash: opHash, attempts } },
        tags: { queue: "ramp", userOpHash: opHash },
      });
      expect(setScopeUser).toHaveBeenCalledExactlyOnceWith({ id: payer });
    });

    it("reports a failure outside a check", async () => {
      const setScopeUser = await spyScopeSetUser();
      const error = new Error("connection lost");
      const publish = vi.spyOn(bullmq, "publish");

      worker.queue.emit("failed", undefined, error, "active");

      expect(publish).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        level: "error",
        contexts: {
          refund: {
            account: undefined,
            userOpHash: undefined,
            attempts: undefined,
            refunded: undefined,
            toppedUp: undefined,
          },
        },
        tags: { queue: "ramp", userOpHash: undefined },
      });
      expect(setScopeUser).not.toHaveBeenCalled();
    });

    it("refunds the usdc of a payment borrowed in installments onchain", { meta: { paid: true } }, async () => {
      const { account, receipt, operation, borrows } = await borrowOnchain("block-pay-refund-installments", recorded, [
        1_224_609n,
        1_224_609n,
      ]);
      opHash = operation.args.userOpHash;
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(lock).mockResolvedValue(null);
      vi.spyOn(persona, "getAccount").mockResolvedValue(passportAccount);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);

      const response = await appClient.index.$post(
        withLogs(
          borrows.map(({ address, topics, data }) => ({
            topics: topics as [Hex, ...Hex[]],
            data,
            account: { address },
            transaction: { hash: receipt.transactionHash },
          })),
        ),
      );
      await run();

      expect(response.status).toBe(200);
      expect(enqueue).toHaveBeenCalledExactlyOnceWith(
        {
          account,
          expireAt: lock.expireAt,
          lockedAt: lock.creationTime,
          amount: "2449218",
          payment: summary,
          code: recorded,
          timestamp,
          withdraws: [
            { receiver: settlement, assets: "1224609" },
            { receiver: settlement, assets: "1224609" },
          ],
        },
        opHash,
        900_000,
      );
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, account, 2_449_218n, "ARS", chain.id);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("refunds a payment made onchain", { meta: { paid: true } }, async () => {
      const { account, receipt, operation, withdraw: log } = await payOnchain("block-pay-refund", recorded);
      opHash = operation.args.userOpHash;
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(lock).mockResolvedValue(null);
      vi.spyOn(persona, "getAccount").mockResolvedValue(passportAccount);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);

      const response = await appClient.index.$post(
        withLogs([
          {
            topics: log.topics as [Hex, ...Hex[]],
            data: log.data,
            account: { address: log.address },
            transaction: { hash: receipt.transactionHash },
          },
        ]),
      );
      await run();

      expect(response.status).toBe(200);
      expect(enqueue).toHaveBeenCalledExactlyOnceWith(
        {
          account,
          expireAt: lock.expireAt,
          lockedAt: lock.creationTime,
          amount: "2449218",
          payment: summary,
          code: recorded,
          timestamp,
          withdraws: [{ receiver: settlement, assets: "2449218" }],
        },
        opHash,
        900_000,
      );
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, account, 2_449_218n, "ARS", chain.id);
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["expired", null, { status: "EXPIRED" }],
      ["the cancelled synthetic", { ...synthetic, status: "CANCELLED" }, { id: "synthetic", status: "CANCELLED" }],
    ] as const)("answers %s on the status route once the check is done", async (_, current, answer) => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(current);
      const refundPayment = vi.spyOn(manteca, "refundPayment");
      const getRefund = vi.spyOn(manteca, "getRefund").mockResolvedValue(null);
      await pay.enqueue({ account: payer, code: recorded, expireAt: null, timestamp, withdraws: [] }, opHash, 900_000);
      mockOperation({ success: true, logs: [] });
      await run();

      const response = await testClient(
        ramp({
          auth: authenticate(undefined as never),
          bridge: createBridge("bridge", "https://bridge.test"),
          database,
          manteca,
          persona,
          pay,
          redis,
          sardine: createSardine("sardine", "https://sardine.test"),
          segment: createSegment("segment"),
        }),
      ).pay[":userOpHash"].$get({ param: { userOpHash: opHash } }, { headers: { "test-credential-id": "block-pay" } });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(answer);
      await expect(checks.getJobState(opHash)).resolves.toBe("completed");
      expect(getRefund.mock.calls).toStrictEqual([[opHash], [opHash]]);
      expect(refundPayment).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(core.captureException).not.toHaveBeenCalled();
    });

    it("reads a pending top-up again 8 hours after it was sent and ends refunded once it executed", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);
      const sent = { id: "6b11ac455a21fdb97b156746", numberId: "100073431", amount: "2.449218" };
      const getTopUp = vi
        .spyOn(manteca, "getTopUp")
        .mockResolvedValueOnce({ ...sent, status: "PENDING" })
        .mockResolvedValue({ ...sent, status: "EXECUTED" });

      await appClient.index.$post(withLogs([payment]));
      const first = await retry();
      const toppedUpAt = first?.data.toppedUpAt ?? Number.NaN;

      expect(toppedUpAt).toBe(Date.now());
      expect(first?.delay).toBe(8 * 60 * 60_000);
      expect(getTopUp).toHaveBeenCalledExactlyOnceWith(opHash);

      vi.setSystemTime(toppedUpAt + 8 * 60 * 60_000);
      const watch = watchSpans();
      await run();

      await expect(checks.getJobState(opHash)).resolves.toBe("completed");
      await expectRoot(watch, {
        "pay.code": recorded,
        "pay.userOpHash": opHash,
        "pay.refunded": true,
        "pay.toppedUp": true,
        "pay.outcome": "refunded",
      });
      expect(vi.mocked(getTopUp).mock.calls).toStrictEqual([[opHash], [opHash]]);
      expect(refundPayment).toHaveBeenCalledOnce();
      expect(manteca.topUp).toHaveBeenCalledOnce();
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["pending", { id: "6b11ac455a21fdb97b156746", numberId: "100073431", amount: "2.449218", status: "PENDING" }],
      ["missing", null],
    ] as const)("reports a top-up still %s after 8 hours as stuck and ends manual", async (_, sent) => {
      const getTopUp = vi.spyOn(manteca, "getTopUp").mockResolvedValue(sent);

      const checked = delayed();
      await pay.enqueue(
        {
          account: payer,
          code: recorded,
          expireAt: null,
          refunded: true,
          timestamp,
          toppedUp: true,
          toppedUpAt: Date.now(),
        },
        opHash,
        0,
      );
      await checked;
      const job = await checks.getJob(opHash);
      const toppedUpAt = job?.data.toppedUpAt ?? Number.NaN;

      expect(toppedUpAt).toBe(Date.now());
      expect(captureException).not.toHaveBeenCalled();

      vi.setSystemTime(toppedUpAt + 8 * 60 * 60_000);
      const watch = watchSpans();
      await run();

      await expectRoot(watch, {
        "pay.code": recorded,
        "pay.userOpHash": opHash,
        "pay.refunded": true,
        "pay.toppedUp": true,
        "pay.outcome": "manual",
      });
      expect(getTopUp).toHaveBeenCalledTimes(2);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay top up stuck"), {
        level: "error",
        fingerprint: ["pay-top-up-stuck"],
        tags: { userOpHash: opHash },
        contexts: {
          refund: {
            account: payer,
            userOpHash: opHash,
            status: sent?.status ?? "not found",
            toppedUpAt: new Date(toppedUpAt).toISOString(),
            withdraw: sent?.id,
          },
        },
      });
      expect(manteca.topUp).not.toHaveBeenCalled();
    });

    it("checks a top-up sent before its send time was stored 8 hours after the check was queued", async () => {
      vi.spyOn(manteca, "getTopUp").mockResolvedValue({
        id: "6b11ac455a21fdb97b156746",
        numberId: "100073431",
        amount: "2.449218",
        status: "PENDING",
      });

      const checked = delayed();
      await pay.enqueue(
        { account: payer, code: recorded, expireAt: null, refunded: true, timestamp, toppedUp: true },
        opHash,
        0,
      );
      await checked;
      const job = await checks.getJob(opHash);

      expect(job?.data.toppedUpAt).toBeUndefined();
      expect(job?.delay).toBe((job?.timestamp ?? Number.NaN) + 8 * 60 * 60_000 - Date.now());
      expect(manteca.getTopUp).toHaveBeenCalledExactlyOnceWith(opHash);
      expect(manteca.topUp).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("ends a refunded check whose top-up was cancelled as manual without reporting it again", async () => {
      const getTopUp = vi.spyOn(manteca, "getTopUp").mockResolvedValue({
        id: "6b11ac455a21fdb97b156746",
        numberId: "100073431",
        amount: "2.449218",
        status: "CANCELLED",
      });

      const watch = watchSpans();
      const done = finished(results, opHash);
      await pay.enqueue(
        {
          account: payer,
          code: recorded,
          expireAt: null,
          refunded: true,
          timestamp,
          toppedUp: true,
          toppedUpAt: Date.now(),
        },
        opHash,
        0,
      );
      await done;

      await expectRoot(watch, {
        "pay.code": recorded,
        "pay.userOpHash": opHash,
        "pay.refunded": true,
        "pay.toppedUp": true,
        "pay.outcome": "manual",
      });
      expect(getTopUp).toHaveBeenCalledExactlyOnceWith(opHash);
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(manteca.topUp).not.toHaveBeenCalled();
    });

    it("reports a top-up whose status stays unavailable as stuck after 8 hours, past the 7 days of the check", async () => {
      const unavailable = new Error("manteca down");
      const getTopUp = vi.spyOn(manteca, "getTopUp").mockRejectedValue(unavailable);

      const checked = delayed();
      await pay.enqueue(
        {
          account: payer,
          code: recorded,
          expireAt: null,
          refunded: true,
          timestamp: timestamp - 8 * 24 * 60 * 60,
          toppedUp: true,
          toppedUpAt: Date.now(),
        },
        opHash,
        0,
      );
      await checked;
      const job = await checks.getJob(opHash);
      const toppedUpAt = job?.data.toppedUpAt ?? Number.NaN;

      expect(job?.delay).toBe(8 * 60 * 60_000);
      expect(job?.data.reported).toBeUndefined();
      expect(captureException).not.toHaveBeenCalled();

      vi.setSystemTime(toppedUpAt + 8 * 60 * 60_000);
      const watch = watchSpans();
      await run();

      await expectRoot(watch, {
        "pay.code": recorded,
        "pay.userOpHash": opHash,
        "pay.refunded": true,
        "pay.toppedUp": true,
        "pay.outcome": "manual",
      });
      expect(getTopUp).toHaveBeenCalledTimes(2);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay top up stuck", { cause: unavailable }), {
        level: "error",
        fingerprint: ["pay-top-up-stuck"],
        tags: { userOpHash: opHash },
        contexts: {
          refund: {
            account: payer,
            userOpHash: opHash,
            status: "unavailable",
            toppedUpAt: new Date(toppedUpAt).toISOString(),
            withdraw: undefined,
          },
        },
      });
    });

    it("ends a topped up refund left for manual reconciliation as manual", async () => {
      const watch = watchSpans();
      const done = finished(results, opHash);
      await pay.enqueue(
        {
          account: payer,
          code: recorded,
          expireAt: null,
          manual: true,
          refunded: true,
          timestamp,
          toppedUp: true,
          toppedUpAt: Date.now(),
        },
        opHash,
        0,
      );
      await done;

      await expectRoot(watch, {
        "pay.code": recorded,
        "pay.userOpHash": opHash,
        "pay.refunded": true,
        "pay.toppedUp": true,
        "pay.outcome": "manual",
      });
      expect(manteca.topUp).not.toHaveBeenCalled();
    });

    it("sends the payment root of a completed check with its user", async () => {
      vi.spyOn(manteca, "getRefund").mockResolvedValue(withdraw);
      vi.spyOn(manteca, "topUp").mockResolvedValue();
      const roots: core.Span[] = [];
      const off = core.getClient()?.on("spanEnd", (span) => {
        if (core.spanToJSON(span).attributes["sentry.op"] === "pay") roots.push(span);
      });

      const done = finished(results, opHash);
      await pay.enqueue({ account: payer, code: recorded, expireAt: null, refunded: true, timestamp }, opHash, 0);
      await done;

      await vi.waitFor(() => expect(roots).toHaveLength(1));
      off?.();
      expect(roots.map((span) => core.getCapturedScopesOnSpan(span).scope?.getScopeData().user)).toStrictEqual([
        { id: payer },
      ]);
    });

    it("starts the payment root at the payment when the stored lock time is invalid", async () => {
      vi.spyOn(manteca, "getRefund").mockResolvedValue(withdraw);
      vi.spyOn(manteca, "topUp").mockResolvedValue();

      const watch = watchSpans();
      const done = finished(results, opHash);
      await pay.enqueue(
        { account: payer, code: recorded, expireAt: null, lockedAt: "invalid", refunded: true, timestamp },
        opHash,
        0,
      );
      await done;

      await expectRoot(watch, {
        "pay.code": recorded,
        "pay.userOpHash": opHash,
        "pay.refunded": true,
        "pay.toppedUp": true,
        "pay.outcome": "refunded",
      });
      expect(watch.spans().find(({ attributes: { "sentry.op": op } }) => op === "pay")?.start_timestamp).toBe(
        timestamp,
      );
    });

    it("tops up the amount of the refund manteca holds", async () => {
      vi.spyOn(manteca, "getRefund").mockResolvedValue({ ...withdraw, amount: "1.5" });
      const topUp = vi.spyOn(manteca, "topUp").mockResolvedValue();
      const getSynthetic = vi.spyOn(manteca, "getSynthetic");
      const refundPayment = vi.spyOn(manteca, "refundPayment");

      const watch = watchSpans();
      const done = finished(results, opHash);
      await pay.enqueue({ account: payer, code: recorded, expireAt: null, refunded: true, timestamp }, opHash, 0);
      await done;

      await expectRoot(watch, {
        "pay.code": recorded,
        "pay.userOpHash": opHash,
        "pay.refunded": true,
        "pay.toppedUp": true,
        "pay.outcome": "refunded",
      });
      expect(watch.spans().find(({ attributes: { "sentry.op": op } }) => op === "pay")).toMatchObject({
        trace_id: recorded.replaceAll("-", ""),
        start_timestamp: timestamp,
      });
      expect(topUp).toHaveBeenCalledExactlyOnceWith(opHash, 1_500_000n, "ARS");
      await expect(checks.getJob(opHash)).resolves.toHaveProperty("data.toppedUp", true);
      await vi.waitFor(() => expect(getSynthetic).toHaveBeenCalledExactlyOnceWith(opHash));
      expect(refundPayment).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("tops up through the currency of the refund", async () => {
      vi.spyOn(manteca, "getRefund").mockResolvedValue(withdraw);
      const topUp = vi.spyOn(manteca, "topUp").mockResolvedValue();

      const done = finished(results, opHash);
      await pay.enqueue(
        { account: payer, code: recorded, currency: "BRL", expireAt: null, refunded: true, timestamp },
        opHash,
        0,
      );
      await done;

      expect(topUp).toHaveBeenCalledExactlyOnceWith(opHash, 2_449_218n, "BRL");
      expect(captureException).not.toHaveBeenCalled();
    });

    it("doesn't top up a refund manteca cancelled", async () => {
      vi.spyOn(manteca, "getRefund").mockResolvedValue({ ...withdraw, status: "CANCELLED" });
      const topUp = vi.spyOn(manteca, "topUp");

      await Promise.all([
        expect(finished(results, opHash)).rejects.toThrow("pay refund cancelled"),
        pay.enqueue({ account: payer, code: recorded, expireAt: null, refunded: true, timestamp }, opHash, 0),
      ]);

      await vi.waitFor(() => expect(captureException).toHaveBeenCalledOnce());
      await expect(checks.getJobState(opHash)).resolves.toBe("failed");
      expect(topUp).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ name: "UnrecoverableError", message: "pay refund cancelled" }),
        {
          level: "error",
          contexts: {
            refund: { account: payer, userOpHash: opHash, attempts: 1, refunded: true, toppedUp: undefined },
          },
          tags: { queue: "ramp", userOpHash: opHash },
        },
      );
    });

    it("checks a refunded check again while manteca doesn't hold the refund", async () => {
      vi.spyOn(manteca, "getRefund").mockResolvedValue(null);
      const topUp = vi.spyOn(manteca, "topUp");
      const refundPayment = vi.spyOn(manteca, "refundPayment");

      await pay.enqueue({ account: payer, code: recorded, expireAt: null, refunded: true, timestamp }, opHash, 900_000);
      await retry();
      const job = await retry();

      expect(job?.attemptsMade).toBe(0);
      expect(job?.failedReason).toBeUndefined();
      expect(job?.data.reported).toStrictEqual(["pay refund not found"]);
      expect(topUp).not.toHaveBeenCalled();
      expect(refundPayment).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay refund not found"), {
        level: "warning",
        fingerprint: ["pay-refund-not-found"],
        contexts: { refund: { account: payer, userOpHash: opHash } },
      });
    });

    it("reports and stops a refunded check a week after the payment while manteca doesn't hold the refund", async () => {
      vi.spyOn(manteca, "getRefund").mockResolvedValue(null);
      const topUp = vi.spyOn(manteca, "topUp");
      const refundPayment = vi.spyOn(manteca, "refundPayment");
      vi.setSystemTime(timestamp * 1000 + 1);

      await Promise.all([
        expect(finished(results, opHash)).rejects.toThrow("pay refund not found"),
        pay.enqueue(
          { account: payer, code: recorded, expireAt: null, refunded: true, timestamp: timestamp - 7 * 24 * 60 * 60 },
          opHash,
          0,
        ),
      ]);

      await vi.waitFor(() => expect(captureException).toHaveBeenCalledTimes(2));
      await expect(checks.getJobState(opHash)).resolves.toBe("failed");
      expect(topUp).not.toHaveBeenCalled();
      expect(refundPayment).not.toHaveBeenCalled();
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([
        [
          new Error("pay refund not found"),
          {
            level: "warning",
            fingerprint: ["pay-refund-not-found"],
            contexts: { refund: { account: payer, userOpHash: opHash } },
          },
        ],
        [
          expect.objectContaining({ name: "UnrecoverableError", message: "pay refund not found" }),
          {
            level: "error",
            contexts: {
              refund: { account: payer, userOpHash: opHash, attempts: 1, refunded: true, toppedUp: undefined },
            },
            tags: { queue: "ramp", userOpHash: opHash },
          },
        ],
      ]);
    });

    it("reports each cause of an unreadable refund once and keeps retrying the refunded check", async () => {
      const failure = new Error("manteca down");
      const timeout = new DOMException("timed out", "TimeoutError");
      const getRefund = vi
        .spyOn(manteca, "getRefund")
        .mockRejectedValueOnce(failure)
        .mockRejectedValueOnce(failure)
        .mockRejectedValueOnce(timeout)
        .mockRejectedValueOnce(timeout);
      const topUp = vi.spyOn(manteca, "topUp");
      const refundPayment = vi.spyOn(manteca, "refundPayment");
      const refund = { account: payer, userOpHash: opHash };

      await pay.enqueue({ account: payer, code: recorded, expireAt: null, refunded: true, timestamp }, opHash, 900_000);
      const first = await retry();
      const second = await retry();
      const third = await retry();
      const job = await retry();

      expect(first?.attemptsMade).toBe(1);
      expect(second?.attemptsMade).toBe(2);
      expect(third?.attemptsMade).toBe(3);
      expect(third?.failedReason).toBe(timeout.message);
      expect(job?.attemptsMade).toBe(4);
      expect(job?.failedReason).toBe(timeout.message);
      expect(job?.data.reported).toStrictEqual([
        "pay refund status unavailable: manteca down",
        "pay refund status unavailable: TimeoutError",
      ]);
      expect(getRefund).toHaveBeenCalledTimes(4);
      expect(topUp).not.toHaveBeenCalled();
      expect(refundPayment).not.toHaveBeenCalled();
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([
        [
          new Error("pay refund status unavailable", { cause: failure }),
          { level: "error", fingerprint: ["pay-refund-status-unavailable"], contexts: { refund } },
        ],
        [
          new Error("pay refund status unavailable", { cause: timeout }),
          { level: "error", fingerprint: ["pay-refund-status-unavailable"], contexts: { refund } },
        ],
      ]);
    });

    it("reads the refund only for its event once it was topped up", async () => {
      const getRefund = vi.spyOn(manteca, "getRefund").mockResolvedValue(withdraw);
      const topUp = vi.spyOn(manteca, "topUp");
      const publish = vi.spyOn(bullmq, "publish");

      const done = finished(results, opHash);
      await pay.enqueue(
        {
          account: payer,
          code: recorded,
          expireAt: null,
          refunded: true,
          timestamp,
          toppedUp: true,
          toppedUpAt: Date.now(),
        },
        opHash,
        0,
      );
      await done;

      await vi.waitFor(() =>
        expect(publish).toHaveBeenCalledExactlyOnceWith(
          "pay",
          payEvent(payer, { userOpHash: opHash, status: "REFUNDING" }),
        ),
      );
      expect(getRefund).toHaveBeenCalledExactlyOnceWith(opHash);
      expect(topUp).not.toHaveBeenCalled();
    });

    it("reads the refund once for its top up and its event", async () => {
      const getRefund = vi.spyOn(manteca, "getRefund").mockResolvedValue(withdraw);
      const topUp = vi.spyOn(manteca, "topUp").mockResolvedValue();
      const publish = vi.spyOn(bullmq, "publish");

      const done = finished(results, opHash);
      await pay.enqueue({ account: payer, code: recorded, expireAt: null, refunded: true, timestamp }, opHash, 0);
      await done;

      await vi.waitFor(() =>
        expect(publish).toHaveBeenCalledExactlyOnceWith(
          "pay",
          payEvent(payer, { userOpHash: opHash, status: "REFUNDING" }),
        ),
      );
      expect(getRefund).toHaveBeenCalledExactlyOnceWith(opHash);
      expect(topUp).toHaveBeenCalledOnce();
    });

    async function run(id = opHash) {
      await Promise.all([
        finished(results, id),
        checks.getJob(id).then(async (job) => {
          if (!job) throw new Error("missing job");
          await job.promote().catch(async (error: unknown) => {
            if (await job.isDelayed()) throw error;
          });
        }),
      ]);
    }

    async function retry(id = opHash, now?: number) {
      const job = await checks.getJob(id);
      if (!job) throw new Error("missing job");
      const checked = delayed(id);
      if (now !== undefined) vi.setSystemTime(now);
      await job.promote();
      await checked;
      await expect(checks.getJobState(id)).resolves.toBe("delayed");
      return checks.getJob(id);
    }

    function delayed(id = opHash) {
      return new Promise<void>((resolve) => {
        const emitter: EventEmitter = results;
        emitter.on("active", function activated({ jobId }: { jobId: string }) {
          if (jobId !== id) return;
          emitter.off("active", activated).on("delayed", function listener({ jobId: delayedId }: { jobId: string }) {
            if (delayedId !== id) return;
            emitter.off("delayed", listener);
            resolve();
          });
        });
      });
    }

    async function repay(receivers?: readonly Receiver[]) {
      for (const receiver of receivers ?? []) {
        const address = typeof receiver === "string" ? receiver : receiver.receiver;
        if (address !== settlement) await collect(address);
      }
      const { receipt, operation, withdraw: log } = await payFrom(signer, recorded, receivers);
      opHash = operation.args.userOpHash;
      payment = webhookLog(receipt, log);
    }

    function mockOperation(
      operation:
        | Error
        | null
        | { logs?: ReturnType<typeof receiptLog>[]; nonce?: Hex; sender?: Address; success: boolean },
    ) {
      return vi.spyOn(publicClient, "request").mockImplementation((parameters, options) => {
        if ((parameters as { method: string }).method !== "eth_getUserOperationReceipt") {
          return request(parameters, options);
        }
        if (operation instanceof Error) return Promise.reject(operation);
        if (!operation) return Promise.resolve(null);
        return request(parameters, options).then((receipt) => ({ ...(receipt as object), ...operation }));
      });
    }
  });
});

async function collect(collector: Address) {
  const setRole = async (functionName: "grantRole" | "revokeRole") => {
    await anvilClient.waitForTransactionReceipt({
      hash: await anvilClient.writeContract({
        address: await publicClient.readContract({
          address: exaPluginAddress,
          abi: exaPluginAbi,
          functionName: "proposalManager",
        }),
        functionName,
        args: [keccak256(toHex("COLLECTOR_ROLE")), collector],
        abi: parseAbi([
          "function grantRole(bytes32 role, address account)",
          "function revokeRole(bytes32 role, address account)",
        ]),
        account: null,
      }),
    });
  };
  await setRole("grantRole");
  onTestFinished(() => setRole("revokeRole"));
}

async function payOnchain(
  id: string,
  code?: string,
  receivers: readonly Receiver[] = [settlement],
  bundled: readonly Bundled[] = [],
) {
  return payFrom(await createPayer(id), code, receivers, bundled);
}

async function createPayer(id: string, network = firstNetwork) {
  const { client, relayer } = on(network);
  const owner = privateKeyToAccount(generatePrivateKey());
  const account = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.address), y: zeroHash });
  await database.insert(credentials).values({
    id,
    publicKey: new Uint8Array(hexToBytes(owner.address)),
    account,
    factory: exaAccountFactoryAddress,
    pandaId: id,
  });
  await client.setBalance({ address: owner.address, value: 10n ** 20n });
  await relayer.exaSend(
    { name: "create account", op: "exa.account" },
    {
      address: exaAccountFactoryAddress,
      abi: exaAccountFactoryAbi,
      functionName: "createAccount",
      args: [0n, [{ x: hexToBigInt(owner.address), y: 0n }]],
    },
  );
  if (network.id !== chain.id) {
    await relayer.exaSend(
      { name: "allow account", op: "exa.allow" },
      {
        address: await client.readContract({ address: network.auditor, abi: auditorAbi, functionName: "firewall" }),
        abi: firewallAbi,
        functionName: "allow",
        args: [account, true],
      },
    );
  }
  return { owner, account, network };
}

async function payFrom(
  signer: Signer,
  code?: string,
  receivers: readonly Receiver[] = [settlement],
  bundled: readonly Bundled[] = [],
  key?: Hex,
) {
  const { client, network, relayer } = on(signer.network);
  const payments = [{ code, receivers, from: signer, key }, ...bundled].map((payment) => ({
    key: payment.key,
    code: payment.code,
    from: payment.from ?? signer,
    reverts: "reverts" in payment && payment.reverts === true,
    receivers: payment.receivers.map((receiver) =>
      typeof receiver === "string" ? { receiver, assets: 2_449_218n } : receiver,
    ),
  }));
  const total = payments.flatMap(({ from, receivers: sent, reverts }) =>
    sent.map((receiver) => ({ ...receiver, from, reverts })),
  );
  for (const sender of new Set(payments.map(({ from }) => from.account))) {
    await relayer.exaSend(
      { name: "mint usdc", op: "exa.usdc" },
      {
        address: usdcAddress,
        abi: parseAbi(["function mint(address to, uint256 amount)"]),
        functionName: "mint",
        args: [sender, 3_000_000n * BigInt(total.filter(({ from }) => from.account === sender).length)],
      },
    );
    await relayer.exaSend(
      { name: "poke", op: "exa.poke" },
      { address: sender, abi: exaPluginAbi, functionName: "poke", args: [network.marketUSDC] },
    );
    await client.setBalance({ address: sender, value: 10n ** 18n });
  }
  const { receipt, operations } = await submit(
    network,
    payments.map((payment) => ({
      code: payment.code,
      key: payment.key,
      from: payment.from,
      reverts: payment.reverts,
      calls: payment.receivers.map(({ receiver, assets }) => ({
        target: network.marketUSDC,
        value: 0n,
        data: encodeFunctionData({
          abi: marketAbi,
          functionName: "withdraw",
          args: [assets, receiver, payment.from.account],
        }),
      })),
    })),
  );
  const [operation] = operations;
  const withdraws = parseEventLogs({ abi: marketAbi, eventName: "Withdraw", logs: receipt.logs });
  const [withdraw] = withdraws;
  if (!operation || !withdraw) throw new Error("missing logs");
  expect(withdraws.map(({ args }) => args)).toStrictEqual(
    total
      .filter(({ reverts }) => !reverts)
      .map(({ receiver, assets, from }, index) => ({
        caller: from.account,
        receiver,
        owner: from.account,
        assets,
        shares: withdraws[index]?.args.shares,
      })),
  );
  return { ...signer, receipt, operation, operations, withdraw, withdraws };
}

async function borrowOnchain(id: string, code: string, amounts: readonly bigint[], withdrawn = 0n) {
  const signer = await createPayer(id);
  const [router, { timestamp }] = await Promise.all([
    publicClient.readContract({ address: exaPluginAddress, abi: exaPluginAbi, functionName: "INSTALLMENTS_ROUTER" }),
    publicClient.getBlock(),
  ]);
  const maturity = (timestamp / BigInt(MATURITY_INTERVAL) + 1n) * BigInt(MATURITY_INTERVAL);
  await keeper.exaSend(
    { name: "mint usdc", op: "exa.usdc" },
    {
      address: usdcAddress,
      abi: parseAbi(["function mint(address to, uint256 amount)"]),
      functionName: "mint",
      args: [signer.account, 10_000_000n],
    },
  );
  await keeper.exaSend(
    { name: "poke", op: "exa.poke" },
    { address: signer.account, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
  );
  await anvilClient.setBalance({ address: signer.account, value: 10n ** 18n });
  const { receipt, operations } = await submit(signer.network, [
    {
      code,
      from: signer,
      calls: [
        ...(withdrawn > 0n
          ? [
              {
                target: marketUSDCAddress,
                value: 0n,
                data: encodeFunctionData({
                  abi: marketAbi,
                  functionName: "withdraw",
                  args: [withdrawn, settlement, signer.account],
                }),
              },
            ]
          : []),
        ...(amounts.length === 1
          ? [
              {
                target: marketUSDCAddress,
                value: 0n,
                data: encodeFunctionData({
                  abi: marketAbi,
                  functionName: "borrowAtMaturity",
                  args: [maturity, amounts[0] ?? 0n, maxUint256, settlement, signer.account],
                }),
              },
            ]
          : [
              {
                target: marketUSDCAddress,
                value: 0n,
                data: encodeFunctionData({ abi: marketAbi, functionName: "approve", args: [router, maxUint256] }),
              },
              {
                target: router,
                value: 0n,
                data: encodeFunctionData({
                  abi: installmentsRouterAbi,
                  functionName: "borrow",
                  args: [marketUSDCAddress, maturity, amounts, maxUint256, settlement],
                }),
              },
            ]),
      ],
    },
  ]);
  const [operation] = operations;
  const borrows = parseEventLogs({ abi: marketAbi, eventName: "BorrowAtMaturity", logs: receipt.logs });
  if (!operation || borrows.length === 0) throw new Error("missing logs");
  expect(borrows.map(({ args: { receiver, borrower, assets } }) => ({ receiver, borrower, assets }))).toStrictEqual(
    amounts.map((assets) => ({ receiver: settlement, borrower: signer.account, assets })),
  );
  return { account: signer.account, receipt, operation, borrows };
}

async function submit(
  network: Network,
  payments: readonly { calls: readonly Call[]; code?: string; from: Signer; key?: Hex; reverts?: boolean }[],
) {
  const { client, relayer } = on(network);
  const userOperations = await Promise.all(
    payments.map(async (payment, index) => {
      const userOperation = {
        sender: payment.from.account,
        nonce:
          (await client.readContract({
            address: entryPoint06Address,
            abi: entryPoint06Abi,
            functionName: "getNonce",
            args: [
              payment.from.account,
              payment.key ? BigInt(payment.key) : payment.code ? BigInt(encodeNonceKey(payment.code)) : 0n,
            ],
          })) +
          BigInt(
            payments
              .slice(0, index)
              .filter(
                (earlier) =>
                  earlier.code === payment.code &&
                  earlier.key === payment.key &&
                  earlier.from.account === payment.from.account,
              ).length,
          ),
        initCode: "0x",
        callData: encodeFunctionData({
          abi: upgradeableModularAccountAbi,
          functionName: "executeBatch",
          args: [payment.calls],
        }),
        callGasLimit: 1_000_000n * BigInt(payment.calls.length),
        verificationGasLimit: 1_000_000n,
        preVerificationGas: 100_000n,
        maxFeePerGas: 1_000_000_000n,
        maxPriorityFeePerGas: 1_000_000n,
        paymasterAndData: "0x",
        signature: "0x",
      } as const;
      return {
        ...userOperation,
        signature: encodePacked(
          ["uint8", "bytes"],
          [
            0,
            await payment.from.owner.signMessage({
              message: {
                raw: getUserOperationHash({
                  chainId: network.id,
                  entryPointAddress: entryPoint06Address,
                  entryPointVersion: "0.6",
                  userOperation,
                }),
              },
            }),
          ],
        ),
      };
    }),
  );
  const receipt = await relayer.exaSend(
    { name: "handle ops", op: "exa.ops" },
    {
      address: entryPoint06Address,
      abi: entryPoint06Abi,
      functionName: "handleOps",
      args: [userOperations, bob.account.address],
    },
  );
  if (!receipt) throw new Error("missing receipt");
  const operations = parseEventLogs({ abi: entryPoint06Abi, eventName: "UserOperationEvent", logs: receipt.logs });
  expect(operations.map(({ args }) => args)).toMatchObject(
    userOperations.map(({ sender, nonce }, index) => ({ sender, nonce, success: !payments[index]?.reverts })),
  );
  return { receipt, operations };
}

const installmentsRouterAbi = parseAbi([
  "function borrow(address market, uint256 firstMaturity, uint256[] amounts, uint256 maxRepay, address receiver)",
]);

function on(network: Network) {
  return {
    client: createTestClient({ chain: network, mode: "anvil", transport: http() })
      .extend(publicActions)
      .extend(walletActions),
    network,
    relayer: wallet(privateKeyToAccount(padHex("0x69")), network),
  };
}

type Call = { data: Hex; target: Address; value: bigint };
type Network = NonNullable<ReturnType<typeof chains.get>>;
type Receiver = Address | { assets: bigint; receiver: Address };
type Signer = { account: Address; network: Network; owner: ReturnType<typeof privateKeyToAccount> };
type Bundled = { code?: string; from?: Signer; key?: Hex; receivers: readonly Receiver[]; reverts?: boolean };

const read = (id: string) => database.query.transactions.findFirst({ where: eq(transactions.id, id) });
async function list(credentialId: string, include: ("pay" | "sent")[] = ["pay", "sent"]) {
  const block = await anvilClient.getBlockNumber({ cacheTime: 0 });
  await vi.waitFor(
    async () => {
      const status = (await fetch("http://localhost:42069/status").then((response) => response.json())) as Record<
        string,
        { block: { number: number } }
      >;
      expect(status[chain.name]?.block.number).toBeGreaterThanOrEqual(Number(block));
    },
    { timeout: 30_000 },
  );
  const response = await testClient(
    activity({ auth: authenticate(undefined as never), database, views: database }),
  ).index.$get({ query: { include } }, { headers: { "test-credential-id": credentialId } });
  expect(response.status).toBe(200);
  return (await response.json()) as Listed[];
}
type Listed = {
  amount: number;
  id: string;
  receiver?: string;
  timestamp: string;
  transactionHash?: string;
  type: string;
  usdAmount: number;
};
function payItem(id: Hex, sends: Listed[], details: object = {}, at?: { timestamp: string; transactionHash?: string }) {
  return {
    ...details,
    type: "pay",
    id,
    timestamp: at?.timestamp ?? sends[0]?.timestamp,
    ...((at ? at.transactionHash : sends[0]?.transactionHash) && {
      transactionHash: at ? at.transactionHash : sends[0]?.transactionHash,
    }),
    usdAmount: sends.reduce((sum, { usdAmount }) => sum + usdAmount, 0),
    operations: sends.map(({ type: _, receiver: __, ...send }) => ({ ...send, mode: 0 })),
  };
}
function deliver(receipt: TransactionReceipt, log: Log) {
  return appClient.index.$post(withLogs([webhookLog(receipt, log)]));
}
function webhookLog(receipt: TransactionReceipt, log: Log) {
  return {
    topics: log.topics as [Hex, ...Hex[]],
    data: log.data,
    account: { address: log.address },
    transaction: { hash: receipt.transactionHash },
  };
}
function born(receipt: TransactionReceipt, logs: { logIndex: number }[]) {
  return {
    withdraws: logs.map(({ logIndex }) => ({
      id: `${chain.id}:${receipt.blockNumber}:${receipt.transactionIndex}:${logIndex}`,
      assets: "2449218",
    })),
    createdAt: new Date().toISOString(),
  };
}

const blockPayload = {
  query: { chain: String(chain.id) },
  header: {},
  json: {
    type: "GRAPHQL" as const,
    event: { data: { block: { number: 666, timestamp: Math.floor(Date.now() / 1000), logs: [] } } },
  },
};

const withdrawProposal = {
  query: { chain: String(chain.id) },
  header: {},
  json: {
    webhookId: "webhookId",
    id: "eventId",
    createdAt: "2025-02-28T20:04:49.443359731Z",
    type: "GRAPHQL" as const,
    event: {
      data: {
        block: {
          number: 1,
          timestamp: 1_796_126_400,
          logs: [{ topics: [], data: "0x", account: { address: zeroAddress } }],
        },
      },
      sequenceNumber: "10000000000578619000",
      network: "ANVIL",
    },
  },
};

beforeEach(async () => {
  withdrawProposal.json.event.data.block.number = Number(await publicClient.getBlockNumber({ cacheTime: 0 }));
});

function revertError(functionName: string) {
  return new ContractFunctionExecutionError(new ContractFunctionRevertedError({ abi: [], functionName }), {
    abi: [],
    functionName,
  });
}

function hasExpectedTransfers(
  receipts: readonly TransactionReceipt[],
  expected: { amount: bigint; receiver: Address }[],
) {
  const transferred = receipts
    .flatMap((receipt) =>
      receipt.logs
        .filter((l) => l.address.toLowerCase() === usdcAddress.toLowerCase())
        .map((l) => decodeEventLog({ abi: erc20Abi, eventName: "Transfer", topics: l.topics, data: l.data }))
        .map((l) => ({ receiver: getAddress(l.args.to), amount: l.args.value })),
    )
    .filter(({ amount }) => amount > 0n);
  const transferCountByKey = new Map<string, number>();
  for (const transfer of transferred) {
    const key = `${transfer.receiver}:${transfer.amount}`;
    transferCountByKey.set(key, (transferCountByKey.get(key) ?? 0) + 1);
  }
  for (const transfer of expected) {
    const key = `${transfer.receiver}:${transfer.amount}`;
    const count = transferCountByKey.get(key) ?? 0;
    if (count === 0) return false;
    transferCountByKey.set(key, count - 1);
  }
  return true;
}

async function waitForSuccessfulProposalExecutions(expectedNonces: bigint[], timeout = 26_666) {
  if (vi.isMockFunction(keeper.exaSend)) throw new Error("unexpected keeper exaSend mock");
  const exaSend = keeper.exaSend.bind(keeper);
  const expected = new Set(expectedNonces);
  const successfulReceipts = new Map<bigint, TransactionReceipt>();
  const failures = new Map<bigint, unknown>();
  vi.spyOn(keeper, "exaSend").mockImplementation(async (span, call, options) => {
    const nonce =
      call.functionName === "executeProposal" &&
      call.args?.length === 1 &&
      typeof call.args[0] === "bigint" &&
      expected.has(call.args[0])
        ? call.args[0]
        : undefined;
    const receipt = await exaSend(span, call, options).catch((error: unknown) => {
      if (nonce !== undefined) failures.set(nonce, error);
      throw error;
    });
    if (nonce !== undefined && receipt?.status === "success") successfulReceipts.set(nonce, receipt);
    return receipt;
  });
  await vi.waitUntil(() => expectedNonces.every((nonce) => successfulReceipts.has(nonce)), timeout).catch(() => null);
  return expectedNonces.map((nonce) => {
    const receipt = successfulReceipts.get(nonce);
    if (!receipt)
      throw new Error(`missing successful receipt for nonce ${String(nonce)}`, { cause: failures.get(nonce) });
    return receipt;
  });
}

function waitForProposalNonce(account: Address, nonce: bigint) {
  const settled = Promise.withResolvers<boolean>();
  if (vi.isMockFunction(keeper.exaSend)) throw new Error("unexpected keeper exaSend mock");
  const exaSend = keeper.exaSend.bind(keeper);
  vi.spyOn(keeper, "exaSend").mockImplementation(async (span, call, options) => {
    const matched =
      call.functionName === "setProposalNonce" &&
      call.address.toLowerCase() === account.toLowerCase() &&
      call.args?.[0] === nonce + 1n;
    try {
      const receipt = await exaSend(span, call, options);
      if (matched) settled.resolve(true);
      return receipt;
    } catch (error) {
      if (matched) settled.reject(error);
      throw error;
    }
  });
  return settled.promise;
}

function waitForProposalRemovals(expected: { account: Address; nonce: bigint }[]) {
  return waitForRemovals(expected.map(({ account, nonce }) => matchProposal(account, nonce)));
}

async function withdrawnAssets(logs: { blockNumber: bigint }[]) {
  const withdrawals = await publicClient.getContractEvents({
    address: marketUSDCAddress,
    abi: marketAbi,
    eventName: "Withdraw",
    args: { owner: bobAccount },
    fromBlock: logs[0]?.blockNumber,
  });
  return withdrawals.map(({ args }) => args.assets);
}

function spyNotifiedExecutions() {
  vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
  sendPushNotificationMock.mockResolvedValue({});
  return vi.spyOn(keeper, "exaSend");
}

async function waitForNotifiedExecutions(
  exaSend: ReturnType<typeof spyNotifiedExecutions>,
  logs: { address: Address; args: { account: Address; amount: bigint; data: Hex; nonce: bigint } }[],
) {
  const expected = logs.map(({ address, args: { account, amount, data, nonce } }) => ({
    account,
    contents: t("{{amount}} {{symbol}} sent to {{recipient}}", {
      amount: f(formatUnits(amount, 6)),
      symbol: "USDC",
      recipient: shortenHex(decodeAbiParameters([{ type: "address" }], data)[0]),
    }),
    key: v5(`https://exact.ly/proposal/${chain.id}/${getAddress(address)}/${account}/${nonce}`, v5.URL),
  }));
  const executed = () => {
    const { calls, settledResults } = exaSend.mock;
    return settledResults.filter(
      (result, index) =>
        calls[index]?.[1].functionName === "executeProposal" &&
        result.type === "fulfilled" &&
        result.value?.status === "success",
    ).length;
  };
  await vi.waitUntil(
    () =>
      exaSend.mock.settledResults.every(({ type }) => type !== "incomplete") &&
      expected.every(({ key }) => notifications(key).length > 0) &&
      sendPushNotificationMock.mock.calls.length === executed(),
    26_666,
  );
  for (const { account, contents, key } of expected) {
    expect(notifications(key)).toStrictEqual([
      [
        {
          userId: account,
          headings: t("Withdraw completed"),
          contents,
          idempotencyKey: key,
        },
      ],
    ]);
  }
}

function notifications(key: string) {
  return sendPushNotificationMock.mock.calls.filter(([{ idempotencyKey }]) => idempotencyKey === key);
}

function spyProposalQueue() {
  return {
    zadd: spyZadd(),
    zrem: vi.spyOn<{ zrem: (key: string, member: string) => Promise<number> }, "zrem">(Redis.prototype, "zrem"),
  };
}

function waitForQueueDrain(
  { zadd, zrem }: ReturnType<typeof spyProposalQueue>,
  logs: { address: Address; args: { account: Address; nonce: bigint } }[],
) {
  const last = logs.at(-1);
  if (!last) throw new Error("missing proposals");
  return vi.waitUntil(
    () =>
      publicClient
        .readContract({
          address: last.address,
          abi: proposalManagerAbi,
          functionName: "nonces",
          args: [last.args.account],
        })
        .then((nonce) => {
          if (nonce <= last.args.nonce) return false;
          const removed = new Set(
            zrem.mock.calls.flatMap(([key, member], index) => {
              const result = zrem.mock.settledResults[index];
              return key === "proposals" && result?.type === "fulfilled" && result.value === 1 ? [member] : [];
            }),
          );
          return zadd.mock.calls.every(([key, , member], index) => {
            if (key !== "proposals" || removed.has(member)) return true;
            const result = zadd.mock.settledResults[index];
            if (result?.type === "fulfilled" && result.value === 0) return true;
            const payload = deserialize(member);
            return !(
              typeof payload === "object" &&
              payload !== null &&
              "account" in payload &&
              payload.account === last.args.account &&
              "nonce" in payload &&
              logs.some(({ args }) => args.nonce === payload.nonce)
            );
          });
        }),
    { timeout: 26_666, interval: 200 },
  );
}

function waitForRemovals(matches: { zrem(args: unknown[]): boolean }[]) {
  const remove = redis.zrem.bind(redis);
  const removals = matches.map((match) => ({
    ...Promise.withResolvers<number>(),
    match,
  }));
  vi.spyOn(Redis.prototype, "zrem").mockImplementation(async (...args) => {
    const removal = removals.find(({ match }) => match.zrem(args));
    try {
      const count = await remove(...args);
      removal?.resolve(count);
      return count;
    } catch (error) {
      removal?.reject(error);
      throw error;
    }
  });
  return Promise.all(removals.map(({ promise }) => promise));
}

function execute(calldata: Hex) {
  return bob.writeContract({
    address: bobAccount,
    functionName: "execute",
    args: [bobAccount, 0n, calldata],
    abi: [...exaPluginAbi, ...issuerCheckerAbi, ...upgradeableModularAccountAbi, ...auditorAbi, ...marketAbi],
    gas: 6_666_666n,
  });
}

function proposeWithdraw(
  amount: bigint,
  receiver: Address,
  market: Address = marketUSDCAddress,
  proposalType: ProposalType.Redeem | ProposalType.Withdraw = ProposalType.Withdraw,
) {
  return execute(
    encodeFunctionData({
      abi: exaPluginAbi,
      functionName: "propose",
      args: [market, amount, proposalType, encodeAbiParameters([{ type: "address" }], [receiver])],
    }),
  );
}

async function getLogs(hashes: Hex[]) {
  const receipts = await Promise.all(hashes.map((hash) => anvilClient.waitForTransactionReceipt({ hash })));
  return parseEventLogs<typeof proposalManagerAbi, true, "Proposed">({
    logs: receipts.flatMap((r) => r.logs),
    abi: proposalManagerAbi,
    eventName: "Proposed",
    strict: true,
  });
}

function withLogs(
  logs: { account: { address: Address }; data: Hex; topics: [Hex, ...Hex[]]; transaction?: { hash: Hex } }[],
  timestamp = withdrawProposal.json.event.data.block.timestamp,
) {
  return {
    ...withdrawProposal,
    json: {
      ...withdrawProposal.json,
      event: {
        ...withdrawProposal.json.event,
        data: {
          ...withdrawProposal.json.event.data,
          block: { ...withdrawProposal.json.event.data.block, logs, timestamp },
        },
      },
    },
  };
}

function withdrawLog({
  receiver,
  owner,
  hash,
  assets = 2_449_218n,
}: {
  assets?: bigint;
  hash?: Hex;
  owner: Address;
  receiver: Address;
}) {
  return {
    topics: encodeEventTopics({ abi: marketAbi, eventName: "Withdraw", args: { caller: owner, receiver, owner } }) as [
      Hex,
      ...Hex[],
    ],
    data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [assets, assets]),
    account: { address: marketUSDCAddress },
    ...(hash && { transaction: { hash } }),
  };
}

function borrowLog({
  receiver,
  borrower,
  hash,
  assets = 2_449_218n,
}: {
  assets?: bigint;
  borrower: Address;
  hash?: Hex;
  receiver: Address;
}) {
  return {
    topics: encodeEventTopics({
      abi: marketAbi,
      eventName: "BorrowAtMaturity",
      args: { maturity: BigInt(MATURITY_INTERVAL) * 30n, receiver, borrower },
    }) as [Hex, ...Hex[]],
    data: encodeAbiParameters(
      [{ type: "address" }, { type: "uint256" }, { type: "uint256" }],
      [borrower, assets, assets / 100n],
    ),
    account: { address: marketUSDCAddress },
    ...(hash && { transaction: { hash } }),
  };
}

function receiptLog({
  receiver,
  owner,
  assets,
  address = marketUSDCAddress,
}: {
  address?: Address;
  assets?: bigint;
  owner: Address;
  receiver: Address;
}) {
  const { topics, data } = withdrawLog({ receiver, owner, assets });
  return { address, topics, data };
}

function operationLog({
  sender,
  nonce,
  address = entryPoint06Address,
  success = true,
  userOpHash = padHex("0x4337", { size: 32 }),
}: {
  address?: Address;
  nonce: bigint;
  sender: Address;
  success?: boolean;
  userOpHash?: Hash;
}) {
  return {
    address,
    topics: encodeEventTopics({
      abi: entryPoint06Abi,
      eventName: "UserOperationEvent",
      args: { userOpHash, sender, paymaster: zeroAddress },
    }) as [Hex, ...Hex[]],
    data: encodeAbiParameters(
      [{ type: "uint256" }, { type: "bool" }, { type: "uint256" }, { type: "uint256" }],
      [nonce, success, 0n, 0n],
    ),
  };
}

function transactionReceipt(hash: Hex, logs: ReturnType<typeof operationLog>[]): TransactionReceipt {
  return {
    blockHash: zeroHash,
    blockNumber: 1n,
    contractAddress: null,
    cumulativeGasUsed: 0n,
    effectiveGasPrice: 0n,
    from: zeroAddress,
    gasUsed: 0n,
    logs: logs.map((log, logIndex) => ({
      ...log,
      blockHash: zeroHash,
      blockNumber: 1n,
      logIndex,
      transactionHash: hash,
      transactionIndex: 0,
      removed: false,
    })),
    logsBloom: "0x",
    status: "success",
    to: entryPoint06Address,
    transactionHash: hash,
    transactionIndex: 0,
    type: "eip1559",
  };
}

const withdrawTopic = toEventSelector(getAbiItem({ abi: marketAbi, name: "Withdraw" }));

const basicAccount = {
  id: "act_pay",
  type: "account" as const,
  attributes: {
    "country-code": "AR",
    "email-address": "jane@example.com",
    "name-first": "Jane",
    "name-middle": null,
    "name-last": "Doe",
    "address-street-1": "123 Main St",
    "address-street-2": null,
    "address-city": "Buenos Aires",
    "address-subdivision": "CABA", // cspell:ignore CABA
    "address-postal-code": "1000",
    "social-security-number": null,
    "phone-number": "+5491123456789",
    birthdate: "1990-01-01",
    fields: {
      name: { value: { first: { value: "Jane" }, middle: { value: null }, last: { value: "Doe" } } },
      address: {
        value: {
          street_1: { value: "123 Main St" },
          street_2: { value: null },
          city: { value: "Buenos Aires" },
          subdivision: { value: "CABA" },
          postal_code: { value: "1000" },
          country_code: { value: "AR" },
        },
      },
      birthdate: { value: "1990-01-01" },
      phone_number: { value: "+5491123456789" },
      email_address: { value: "jane@example.com" },
      selfie_photo: { value: { filename: "selfie.jpg", url: "https://example.com/selfie.jpg" } },
      rain_e_sign_consent: { value: true },
      exa_card_tc: { value: true },
      privacy__policy: { value: true },
      account_opening_disclosure: { value: null },
      economic_activity: { value: "Developer" },
      annual_salary: { value: "50000" },
      expected_monthly_volume: { value: "1000" },
      accurate_info_confirmation: { value: true },
      non_unauthorized_solicitation: { value: true },
      non_illegal_activities_2: { value: "No" as const },
      documents: {
        value: [
          {
            value: {
              id_class: { value: "id" },
              id_number: { value: "30123456" },
              id_issuing_country: { value: "AR" },
              id_document_id: { value: "doc_id" },
            },
          },
        ],
      },
    },
  },
};

const passportAccount = {
  ...basicAccount,
  attributes: {
    ...basicAccount.attributes,
    fields: {
      ...basicAccount.attributes.fields,
      documents: {
        value: [
          {
            value: {
              id_class: { value: "pp" },
              id_number: { value: "AAA123456" },
              id_issuing_country: { value: "AR" },
              id_document_id: { value: "doc_pp" },
            },
          },
        ],
      },
    },
  },
};

const licenseAccount = {
  ...basicAccount,
  attributes: {
    ...basicAccount.attributes,
    fields: {
      ...basicAccount.attributes.fields,
      documents: {
        value: [
          {
            value: {
              id_class: { value: "dl" },
              id_number: { value: "11122233396" },
              id_issuing_country: { value: "BR" },
              id_document_id: { value: "doc_dl" },
            },
          },
        ],
      },
    },
  },
};

const licenseDocument = {
  id: "doc_dl",
  attributes: {
    "back-photo": null,
    "front-photo": null,
    "selfie-photo": null,
    "id-class": "dl",
    "document-number": "529.982.247-25",
  },
};

afterEach(() => vi.restoreAllMocks());

vi.mock("@sentry/core", { spy: true });
vi.mock("@sentry/node", { spy: true });
vi.mock("../../utils/liquidity", { spy: true });

const wrappedErrorAbi = [
  {
    type: "error",
    name: "WrappedError",
    inputs: [
      { name: "target", type: "address" },
      { name: "selector", type: "bytes4" },
      { name: "reason", type: "bytes" },
      { name: "details", type: "bytes" },
    ],
  },
] as const;

function processing(account: Address) {
  const id = getCurrentScope().getUser()?.id;
  return typeof id === "string" && isAddressEqual(id as Address, account);
}

function drained(account: Address, nonce: bigint) {
  const match = matchProposal(account, nonce);
  return vi.waitUntil(
    () =>
      redis
        .zrange("proposals", 0, -1)
        .then((messages) => messages.every((message) => !match.zrem(["proposals", message]))),
    26_666,
  );
}

function matchProposal(account: Address, nonce: bigint) {
  return {
    capture([error, hint]: unknown[]) {
      if (typeof hint === "object" && hint !== null && "contexts" in hint) {
        const contexts = (hint as { contexts?: unknown }).contexts;
        if (typeof contexts === "object" && contexts !== null && "proposal" in contexts) {
          const proposal = (contexts as { proposal?: unknown }).proposal;
          return (
            typeof proposal === "object" &&
            proposal !== null &&
            "account" in proposal &&
            proposal.account === account &&
            "nonce" in proposal &&
            proposal.nonce === Number(nonce)
          );
        }
      }
      return (
        typeof error === "object" &&
        error !== null &&
        "functionName" in error &&
        error.functionName === "executeProposal" &&
        "contractAddress" in error &&
        (error.contractAddress as string).toLowerCase() === account.toLowerCase() &&
        "args" in error &&
        Array.isArray(error.args) &&
        error.args[0] === nonce
      );
    },
    zrem([key, message]: unknown[]) {
      if (key !== "proposals" || typeof message !== "string") return false;
      const payload = deserialize(message);
      if (typeof payload !== "object" || payload === null) return false;
      return "account" in payload && payload.account === account && "nonce" in payload && payload.nonce === nonce;
    },
  };
}

function matchWithdraw(amount: bigint, account: Address, market: Address, receiver: Address) {
  return {
    capture([, hint]: unknown[]) {
      if (typeof hint !== "object" || hint === null || !("contexts" in hint)) return false;
      const contexts = (hint as { contexts?: unknown }).contexts;
      if (typeof contexts !== "object" || contexts === null || !("withdraw" in contexts)) return false;
      const withdraw = (contexts as { withdraw?: unknown }).withdraw;
      return (
        typeof withdraw === "object" &&
        withdraw !== null &&
        "account" in withdraw &&
        withdraw.account === account &&
        "market" in withdraw &&
        withdraw.market === market &&
        "receiver" in withdraw &&
        withdraw.receiver === receiver &&
        "amount" in withdraw &&
        withdraw.amount === String(amount)
      );
    },
    zrem([key, message]: unknown[]) {
      if (key !== "withdraw" || typeof message !== "string") return false;
      const payload = deserialize(message);
      if (typeof payload !== "object" || payload === null) return false;
      return (
        "account" in payload &&
        payload.account === account &&
        "market" in payload &&
        payload.market === market &&
        "receiver" in payload &&
        payload.receiver === receiver &&
        "amount" in payload &&
        payload.amount === amount
      );
    },
  };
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

async function factoryEmitters() {
  const plugins = await Promise.all(
    [...factories.versions, ...factories.legacy].map((address) =>
      publicClient.readContract({ address, abi: exaAccountFactoryAbi, functionName: "EXA_PLUGIN" }),
    ),
  );
  const managers = await Promise.all(
    plugins.map((address) =>
      publicClient
        .readContract({ address, abi: exaPluginAbi, functionName: "proposalManager" })
        .catch((error: unknown) => {
          if (error instanceof ContractFunctionExecutionError) return;
          throw error;
        }),
    ),
  );
  return { plugins, managers };
}

async function legacyPlugin() {
  if (!legacyProposalManagerAddress) throw new Error("missing legacy proposal manager");
  const spare = legacyProposalManagerAddress;
  const plugins = await Promise.all(
    factories.legacy.map((address) =>
      publicClient
        .readContract({ address, abi: exaAccountFactoryAbi, functionName: "EXA_PLUGIN" })
        .catch(() => zeroAddress),
    ),
  );
  const index = await Promise.all(
    plugins.map((plugin) =>
      publicClient.readContract({
        address: spare,
        abi: proposalManagerAbi,
        functionName: "hasRole",
        args: [keccak256(toHex("PROPOSER_ROLE")), plugin],
      }),
    ),
  ).then((roles) => roles.indexOf(true));
  const [factory, plugin] = [factories.legacy[index], plugins[index]];
  if (!factory || !plugin) throw new Error("missing legacy plugin");
  return {
    factory,
    plugin,
    spare,
    rotate: async (to: Address) =>
      anvilClient.waitForTransactionReceipt({
        hash: await anvilClient.writeContract({
          address: plugin,
          abi: exaPluginAbi,
          functionName: "setProposalManager",
          args: [to],
          account: null,
        }),
      }),
  };
}

function scheduledFor(zadd: ReturnType<typeof spyZadd>, account: Address) {
  return zadd.mock.calls
    .filter(([key]) => key === "proposals")
    .map(({ 2: message }) =>
      deserialize<{ account: Address; held?: boolean; nonce: bigint; retryCount: number }>(message),
    )
    .filter((message) => isAddressEqual(message.account, account));
}

function spyZadd() {
  return vi.spyOn<{ zadd: (key: string, score: number, member: string) => Promise<number> }, "zadd">(
    Redis.prototype,
    "zadd",
  );
}

function post(logs: Parameters<typeof blockPayloadWith>[0]) {
  return appClient.index.$post(blockPayloadWith(logs));
}

function blockPayloadWith(
  logs: { account: { address: Address }; data: Hex; topics: [Hex, ...Hex[]] }[],
  number = withdrawProposal.json.event.data.block.number,
) {
  return {
    ...withdrawProposal,
    json: {
      ...withdrawProposal.json,
      event: {
        ...withdrawProposal.json.event,
        data: {
          ...withdrawProposal.json.event.data,
          block: { ...withdrawProposal.json.event.data.block, logs, number },
        },
      },
    },
  };
}

function watchSpans() {
  const ended: core.Span[] = [];
  const off = core.getClient()?.on("spanEnd", (span) => ended.push(span));
  return { off, spans: () => ended.map((span) => core.spanToJSON(span)) };
}

function payAttributes(span: core.StreamedSpanJSON | undefined) {
  return Object.fromEntries(Object.entries(span?.attributes ?? {}).filter(([key]) => key.startsWith("pay.")));
}

async function expectRoot(watch: ReturnType<typeof watchSpans>, attributes: Record<string, unknown>) {
  await vi.waitFor(() =>
    expect(watch.spans().filter(({ attributes: { "sentry.op": op } }) => op === "pay")).toHaveLength(1),
  );
  watch.off?.();
  const outcome = attributes["pay.outcome"];
  expect(
    watch
      .spans()
      .filter(({ attributes: { "sentry.op": op } }) => op === "pay")
      .map((span) => ({
        status: span.status,
        message: span.attributes["sentry.status.message"],
        data: payAttributes(span),
      })),
  ).toStrictEqual([
    {
      status: outcome === "completed" ? "ok" : "error",
      message:
        outcome === "completed"
          ? undefined
          : outcome === "refunded" || outcome === "reverted" || outcome === "unpaid"
            ? "failed_precondition"
            : "internal_error",
      data: attributes,
    },
  ]);
}

function recordSpans() {
  const { off, spans } = watchSpans();
  return () => {
    off?.();
    return spans();
  };
}

function expectNotExecuted(
  spans: ReturnType<typeof core.spanToJSON>[],
  outcome: string,
  attributes: { "pay.code": string | undefined; "pay.userOpHash": Hex },
) {
  expect(spans.find((span) => span.attributes["sentry.op"] === "pay.execute")).toMatchObject({
    status: "error",
    attributes: expect.objectContaining({
      "sentry.status.message": "failed_precondition",
      "pay.userOpHash": attributes["pay.userOpHash"],
      "pay.outcome": outcome,
    }) as unknown,
  });
  expect(core.logger.warn).toHaveBeenCalledExactlyOnceWith("pay not executed", {
    ...attributes,
    "pay.outcome": outcome,
  });
}

function spySetAttribute() {
  const setAttribute = vi.fn();
  vi.mocked(getActiveSpan).mockReturnValue({ setAttribute } as unknown as ReturnType<typeof getActiveSpan>);
  onTestFinished(() => {
    vi.mocked(getActiveSpan).mockReset();
  });
  return setAttribute;
}

function capturedFor(account: Address) {
  return vi.mocked(captureException).mock.calls.filter((call) => inspect(call, { depth: Infinity }).includes(account));
}

function mockCredit(respond: () => Promise<Response>) {
  const { fetch } = globalThis;
  const reads = vi.fn<() => Promise<Response>>(respond);
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
    typeof input === "string" && input.includes("/accounting/net-balance") ? reads() : fetch(input, init),
  );
  return reads;
}

function payEvent(account: string, data?: object) {
  return JSON.stringify({ account, data });
}

function claim(id: string, holder: string) {
  return database
    .update(transactions)
    .set({ payload: sql`jsonb_set(${transactions.payload}, '{claim}', to_jsonb(${holder}::text))` })
    .where(eq(transactions.id, id));
}

async function claimOf(id: string) {
  const row = await database.query.transactions.findFirst({ where: eq(transactions.id, id) });
  return parse(object({ claim: optional(string()) }), row?.payload).claim;
}

function failing(error: Error): never {
  const rejected = () => Promise.reject(error);
  const query = Object.assign(rejected(), { returning: rejected });
  query.catch(() => undefined);
  const filter = { where: () => query };
  return { set: () => filter, from: () => ({ innerJoin: () => filter }) } as never;
}

declare module "vitest" {
  // eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- module augmentation requires interface merging
  interface TaskMeta {
    paid?: boolean;
  }
}
