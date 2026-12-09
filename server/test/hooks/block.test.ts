import { createWebhook, getWebhooks, headerValidator } from "../mocks/alchemy";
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
  logger,
  setExtra,
  startSpan,
  withScope,
} from "@sentry/node";
import { deserialize } from "@wagmi/core";
import { Job, Queue, QueueEvents } from "bullmq";
import { eq } from "drizzle-orm";
import { testClient } from "hono/testing";
import { Redis } from "ioredis";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { inspect } from "node:util";
import { v5 } from "uuid";
import { parse, ValiError } from "valibot";
import {
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  createWalletClient,
  decodeAbiParameters,
  decodeEventLog,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionData,
  encodePacked,
  erc20Abi,
  ExecutionRevertedError,
  formatUnits,
  getAbiItem,
  getAddress,
  getContractError,
  hexToBigInt,
  hexToBytes,
  http,
  HttpRequestError,
  InternalRpcError,
  keccak256,
  maxUint256,
  nonceManager,
  numberToHex,
  padHex,
  parseAbi,
  parseEventLogs,
  RawContractError,
  RpcRequestError,
  toEventSelector,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Chain,
  type Hash,
  type Hex,
  type Log,
  type TransactionReceipt,
} from "viem";
import { entryPoint06Abi, entryPoint06Address, getUserOperationHash } from "viem/account-abstraction";
import { generatePrivateKey, privateKeyToAccount, privateKeyToAddress } from "viem/accounts";
import { anvil, optimism } from "viem/chains";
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
  alchemyChains,
  auditorAbi,
  chains,
  exaAccountFactoryAbi,
  exaAccountFactoryAddress,
  exaPluginAbi,
  exaPluginAddress,
  exaPreviewerAbi,
  exaPreviewerAddress,
  factories,
  issuerCheckerAbi,
  legacyProposalManagerAddress,
  marketAbi,
  marketUSDCAddress,
  marketWETHAddress,
  proposalManagerAbi,
  upgradeableModularAccountAbi,
  usdcAddress,
} from "@exactly/common/generated/chain";
import ProposalType, { decodeWithdraw } from "@exactly/common/ProposalType";
import shortenHex from "@exactly/common/shortenHex";
import * as validation from "@exactly/common/validation";
import deploy from "@exactly/plugin/deploy.json";

import activity from "../../api/activity";
import ramp from "../../api/ramp";
import database, { credentials, transactions } from "../../database";
import createBlockHook from "../../hooks/block";
import createMantecaHook from "../../hooks/manteca";
import t, { f } from "../../i18n";
import authenticate from "../../middleware/auth";
import createAlchemy, { blockName } from "../../utils/alchemy";
import ensClient from "../../utils/ensClient";
import { refresh } from "../../utils/liquidity";
import createOnesignal from "../../utils/onesignal";
import createPanda from "../../utils/panda";
import createPersona from "../../utils/persona";
import publicClient, { alchemyClient } from "../../utils/publicClient";
import createBridge from "../../utils/ramps/bridge";
import createManteca, { encodeNonceKey } from "../../utils/ramps/manteca";
import redis, { bullmq } from "../../utils/redis";
import revertFingerprint from "../../utils/revertFingerprint";
import createSardine from "../../utils/sardine";
import createSegment from "../../utils/segment";
import ServiceError from "../../utils/ServiceError";
import wallet from "../../utils/wallet";
import { attempts, type Job as Check } from "../../workers/pay/job";
import createPay from "../../workers/pay/queue";
import createPayWorker from "../../workers/pay/worker";
import anvilClient from "../anvilClient";
import listen from "../events";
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
const pay = createPay(redis);
const checks = new Queue<Check, void, "pay">("pay", { connection: bullmq });
const results = new QueueEvents("pay", { connection: bullmq, lastEventId: await tip(bullmq, checks) });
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
};
const blockWebhook: Awaited<ReturnType<typeof getWebhooks>>[number] = {
  id: "block",
  is_active: true,
  name: blockName,
  network: "ANVIL",
  signing_key: "block-signing-key",
  webhook_type: "GRAPHQL",
  webhook_url: "https://exa.test/hooks/block",
};
vi.mocked(getWebhooks).mockResolvedValue([blockWebhook]);
const { fetch: nativeFetch } = globalThis;
vi.stubGlobal("fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
  (input instanceof Request ? input.url : String(input)).startsWith("https://dashboard.alchemy.com/api/delete-webhook")
    ? Promise.resolve(new Response("{}"))
    : nativeFetch(input, init),
);
const blockHook = createBlockHook(defaults);
const appClient = testClient(blockHook.app);

beforeAll(async () => {
  await blockHook.ready;
  keeper = wallet(privateKeyToAccount(padHex("0x69")));
});

beforeEach(async () => {
  await redis.del(`rotations:${chain.id}`);
});

afterAll(() => Promise.all([checks.close(), results.close(), pay.close(), blockHook.close()]));

describe("initialization", () => {
  const existing = { ...blockWebhook, id: "existing", signing_key: "existing-signing-key" };

  it("starts with a discovered key when reconciliation fails", async () => {
    const error = new Error("creation failed");
    vi.mocked(getWebhooks).mockResolvedValueOnce([existing]);
    const create = vi.mocked(createWebhook).getMockImplementation() as typeof createWebhook;
    vi.mocked(createWebhook).mockImplementation((options) =>
      options.network === chain.alchemyNetwork ? Promise.reject(error) : create(options),
    );
    onTestFinished(() => {
      vi.mocked(createWebhook).mockImplementation(create);
    });
    const currentHook = testHook(defaults);

    await expect(currentHook.ready).resolves.toBeDefined();
    expect(headerValidator).toHaveBeenLastCalledWith(new Set([existing.signing_key]));
    expect(captureException).toHaveBeenCalledWith(error, { level: "warning" });
  });

  it("starts when another network webhook fails", async () => {
    const error = new Error("creation failed");
    const create = vi.mocked(createWebhook).getMockImplementation() as typeof createWebhook;
    vi.mocked(createWebhook).mockImplementation((options) =>
      options.network === chain.alchemyNetwork ? create(options) : Promise.reject(error),
    );
    onTestFinished(() => {
      vi.mocked(createWebhook).mockImplementation(create);
    });
    const currentHook = testHook(defaults);

    await expect(currentHook.ready).resolves.toBeDefined();
    expect(captureException).toHaveBeenCalledWith(error, { level: "error" });
  });

  it("keeps both keys when the old webhook deletion fails", async () => {
    vi.mocked(getWebhooks).mockResolvedValueOnce([existing]);
    const { fetch } = globalThis;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
      (input instanceof Request ? input.url : String(input)).startsWith(
        "https://dashboard.alchemy.com/api/delete-webhook",
      )
        ? Promise.resolve(new Response("unavailable", { status: 503 }))
        : fetch(input, init),
    );
    const currentHook = testHook(defaults);

    await expect(currentHook.ready).resolves.toBeDefined();
    expect(created()).toHaveLength(1);
    expect(headerValidator).toHaveBeenLastCalledWith(new Set([existing.signing_key, "mock-signing-key"]));
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Alchemy503", message: "unavailable", status: 503 }),
      { level: "warning" },
    );
  });

  it("keeps a webhook whose url carries its query hash and retires the others", async () => {
    await testHook(defaults).ready;
    const options = created().at(-1);
    if (!options || !("graphql_query" in options)) throw new Error("missing webhook");
    vi.mocked(createWebhook).mockClear();
    vi.mocked(getWebhooks).mockResolvedValueOnce([
      { ...existing, id: "stale", signing_key: "stale-key" },
      { ...existing, id: "current", signing_key: "current-key", webhook_url: options.webhook_url },
      { ...existing, id: "other", signing_key: "other-key", name: "block:10" },
      { ...existing, id: "unnamed", signing_key: "unnamed-key", name: null },
      { ...existing, id: "activity", signing_key: "activity-key", webhook_type: "ADDRESS_ACTIVITY" as const },
      { ...existing, id: "inactive", signing_key: "inactive-key", is_active: false },
      { ...existing, id: "network", signing_key: "network-key", network: "OPT_MAINNET" },
    ]);
    const { fetch } = globalThis;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
      (input instanceof Request ? input.url : String(input)).startsWith(
        "https://dashboard.alchemy.com/api/delete-webhook",
      )
        ? Promise.resolve(new Response())
        : fetch(input, init),
    );
    const currentHook = testHook(defaults);

    await expect(currentHook.ready).resolves.toBeDefined();
    expect(options.webhook_url).toBe(
      `${blockWebhook.webhook_url}?query=${createHash("sha256").update(options.graphql_query.query).digest("hex")}`,
    );
    const { plugins, managers } = await factoryEmitters();
    expect(options.graphql_query.query).toContain(
      `addresses: ${JSON.stringify(
        [...new Set([exaPluginAddress, marketUSDCAddress, ...plugins, ...managers])].toSorted(),
      )}`,
    );
    expect(options.graphql_query.query).toContain(`"${withdrawTopic}" # Withdraw`);
    expect(options.graphql_query.query).toMatch(/transaction \{\s+hash\s+\}/);
    expect(created()).toHaveLength(0);
    expect(
      vi
        .mocked(globalThis.fetch)
        .mock.calls.filter(([input]) =>
          (input instanceof Request ? input.url : String(input)).startsWith(
            "https://dashboard.alchemy.com/api/delete-webhook",
          ),
        ),
    ).toStrictEqual([
      [
        "https://dashboard.alchemy.com/api/delete-webhook?webhook_id=stale",
        expect.objectContaining({ method: "DELETE" }),
      ],
    ]);
    expect(headerValidator).toHaveBeenLastCalledWith(new Set(["current-key"]));
  });

  it("watches a plugin whose proposal manager read reverts", async () => {
    const { plugins } = await factoryEmitters();
    const { readContract } = publicClient;
    vi.spyOn(publicClient, "readContract").mockImplementation((parameters) =>
      parameters.functionName === "proposalManager"
        ? Promise.reject(new ExecutionRevertedError())
        : readContract(parameters),
    );
    await testHook(defaults).ready;
    const options = created().at(-1);
    if (!options || !("graphql_query" in options)) throw new Error("missing webhook");

    expect(options.graphql_query.query).toContain(
      `addresses: ${JSON.stringify([...new Set([exaPluginAddress, marketUSDCAddress, ...plugins])].toSorted())}`,
    );
  });

  it("watches a proposal manager set after startup", async () => {
    const { plugin, manager } = await legacyManager();
    const currentHook = createBlockHook(defaults);
    await currentHook.ready;
    vi.mocked(createWebhook).mockClear();

    expect(
      await testClient(currentHook.app).index.$post(rotationPayload(await setProposalManager(plugin, manager))),
    ).toHaveProperty("status", 200);
    const options = vi.mocked(createWebhook).mock.lastCall?.[0];
    if (!options || !("graphql_query" in options)) throw new Error("missing webhook");
    expect(options.graphql_query.query).toContain(`"${manager}"`);
  });

  it("refreshes a proposal manager set only once the rpc reaches its block", async () => {
    const { plugin, manager } = await legacyManager();
    const currentHook = createBlockHook(defaults);
    const currentClient = testClient(currentHook.app);
    await currentHook.ready;
    vi.mocked(createWebhook).mockClear();
    const payload = rotationPayload(await setProposalManager(plugin, manager));
    const { number } = payload.json.event.data.block;
    payload.json.event.data.block.number = number + 1000;

    expect(await currentClient.index.$post(payload)).toHaveProperty("status", 500);
    expect(createWebhook).not.toHaveBeenCalled();

    payload.json.event.data.block.number = number;

    expect(await currentClient.index.$post(payload)).toHaveProperty("status", 200);
    const options = vi.mocked(createWebhook).mock.lastCall?.[0];
    if (!options || !("graphql_query" in options)) throw new Error("missing webhook");
    expect(options.graphql_query.query).toContain(`"${manager}"`);
  });

  it("watches the legacy factories and plugins on optimism", async () => {
    const bytecode = await anvilClient.getCode({ address: exaAccountFactoryAddress });
    if (!bytecode) throw new Error("missing factory");
    await anvilClient.setCode({
      address: legacyFactory,
      bytecode: bytecode.replaceAll(
        exaPluginAddress.slice(2).toLowerCase(),
        legacyFactoryPlugin.slice(2).toLowerCase(),
      ) as Hex,
    });
    onTestFinished(() => anvilClient.setCode({ address: legacyFactory, bytecode: "0x" }));
    await testHook({ ...defaults, chainId: optimism.id }).ready;
    const options = created().at(-1);
    if (!options || !("graphql_query" in options)) throw new Error("missing webhook");

    const { plugins, managers } = await factoryEmitters();
    expect(options.graphql_query.query).toContain(
      `addresses: ${JSON.stringify(
        [
          ...new Set([
            exaPluginAddress,
            marketUSDCAddress,
            legacyFactoryPlugin,
            ...legacyPlugins,
            ...plugins,
            ...managers,
          ]),
        ].toSorted(),
      )}`,
    );
  });

  it("watches proposals on every network through its own webhook", async () => {
    const network = [...chains.values()].find(({ id }) => id !== chain.id);
    if (!network) throw new Error("missing network");
    await testHook(defaults).ready;
    const home = created().at(-1);
    if (!home) throw new Error("missing webhook");
    vi.mocked(createWebhook).mockClear();
    const listWebhooks = vi.mocked(getWebhooks).getMockImplementation() as typeof getWebhooks;
    vi.mocked(getWebhooks).mockResolvedValue([
      { ...existing, id: "home", webhook_url: home.webhook_url },
      {
        ...existing,
        id: "network-stale",
        network: network.alchemyNetwork,
        webhook_url: `https://hooks.test/hooks/block/${network.id}?query=0`,
      },
    ]);
    onTestFinished(() => {
      vi.mocked(getWebhooks).mockImplementation(listWebhooks);
    });
    const { fetch } = globalThis;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
      (input instanceof Request ? input.url : String(input)).startsWith(
        "https://dashboard.alchemy.com/api/delete-webhook",
      )
        ? Promise.resolve(new Response())
        : fetch(input, init),
    );
    await testHook(defaults).ready;
    const options = created(network.alchemyNetwork).at(-1);
    if (!options || !("graphql_query" in options)) throw new Error("missing webhook");

    const { plugins, managers } = await factoryEmitters(network.id);
    expect(created()).toHaveLength(0);
    expect(options).toMatchObject({
      name: blockName,
      webhook_url: `https://hooks.test/hooks/block/${network.id}?query=${createHash("sha256").update(options.graphql_query.query).digest("hex")}`,
    });
    expect(options.graphql_query.query).toContain(
      `addresses: ${JSON.stringify([...new Set([exaPluginAddress, ...plugins, ...managers])].toSorted())}`,
    );
    expect(
      vi
        .mocked(globalThis.fetch)
        .mock.calls.filter(([input]) =>
          (input instanceof Request ? input.url : String(input)).startsWith(
            "https://dashboard.alchemy.com/api/delete-webhook",
          ),
        ),
    ).toStrictEqual([
      [
        "https://dashboard.alchemy.com/api/delete-webhook?webhook_id=network-stale",
        expect.objectContaining({ method: "DELETE" }),
      ],
    ]);
  });

  it("derives a network webhook url from the home webhook", async () => {
    const network = [...chains.values()].find(({ id }) => id !== chain.id);
    if (!network) throw new Error("missing network");
    await testHook(defaults).ready;
    const options = created(network.alchemyNetwork).at(-1);
    if (!options || !("graphql_query" in options)) throw new Error("missing webhook");

    expect(options).toMatchObject({
      name: blockName,
      webhook_url: `${blockWebhook.webhook_url}/${network.id}?query=${createHash("sha256").update(options.graphql_query.query).digest("hex")}`,
    });
  });

  it("fails without a named block webhook", async () => {
    vi.mocked(createWebhook).mockClear();
    const listWebhooks = vi.mocked(getWebhooks).getMockImplementation() as typeof getWebhooks;
    vi.mocked(getWebhooks).mockResolvedValue([{ ...existing, name: null }]);
    onTestFinished(() => {
      vi.mocked(getWebhooks).mockImplementation(listWebhooks);
    });
    const currentHook = testHook(defaults);

    await expect(currentHook.ready).rejects.toThrow("missing block webhook");
    expect(createWebhook).not.toHaveBeenCalled();
  });

  it("fails without a signing key when initialization fails", async () => {
    const error = new Error("discovery failed");
    vi.mocked(getWebhooks).mockRejectedValueOnce(error);
    const currentHook = testHook(defaults);

    await expect(currentHook.ready).rejects.toBe(error);
  });
});

describe("validation", () => {
  it("accepts valid request", async () => {
    const response = await appClient.index.$post(blockPayload);

    expect(response.status).toBe(200);
  });

  it("skips credentials lookup without proposals", async () => {
    const findMany = vi.spyOn(database.query.credentials, "findMany");

    const response = await appClient.index.$post({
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
              const { proposalType, amount, data, market } = { ...args, ...replacement };
              return {
                topics: [
                  selector,
                  ...indexed.map((topic, index) => (index === 2 ? padHex(market, { size: 32 }) : topic)),
                ],
                data: encodeAbiParameters(
                  [{ type: "uint8" }, { type: "uint256" }, { type: "bytes" }, { type: "uint256" }],
                  [proposalType, amount, data, args.unlock],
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

    it("retries proposals when the pending proposals read fails", async () => {
      sendPushNotificationMock.mockResolvedValue({});
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
      const { readContract } = publicClient;
      let failures = 0;
      vi.spyOn(publicClient, "readContract").mockImplementation((parameters) => {
        if (
          parameters.functionName !== "pendingProposals" ||
          parameters.args?.[0] !== bobAccount ||
          failures >= proposals.length
        ) {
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

      const executions = waitForSuccessfulProposalExecutions(proposals.map(({ args }) => args.nonce));
      const response = await post(logs());
      await vi.waitUntil(() => failures === proposals.length, 26_666);
      await anvilClient.mine({ blocks: 1, interval: 1 });
      const receipts = await executions;

      expect(response.status).toBe(200);
      expect(receipts.map(({ status }) => status)).toStrictEqual(proposals.map(() => "success"));
      expect(
        vi.mocked(keeper.exaSend).mock.calls.filter(([, call]) => call.functionName === "setProposalNonce"),
      ).toStrictEqual([]);
      await vi.waitUntil(notified, 26_666);
    });

    it("retries proposals a second later when the pending proposals read fails on a lagging node", async () => {
      sendPushNotificationMock.mockResolvedValue({});
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
      const { getBlock, readContract } = publicClient;
      let [failures, reads] = [0, 0];
      vi.spyOn(publicClient, "getBlock").mockImplementation(async (parameters) => {
        const block = await getBlock(parameters);
        return failures ? { ...block, timestamp: block.timestamp - 20n } : block;
      });
      vi.spyOn(publicClient, "readContract").mockImplementation((parameters) => {
        if (parameters.functionName !== "pendingProposals" || parameters.args?.[0] !== bobAccount) {
          return readContract(parameters);
        }
        reads += 1;
        if (failures >= proposals.length) return readContract(parameters);
        failures += 1;
        return Promise.reject(
          new ContractFunctionExecutionError(
            new HttpRequestError({ url: "http://localhost:8545", details: "rpc unavailable" }),
            { abi: exaPreviewerAbi, args: [bobAccount], functionName: "pendingProposals" },
          ),
        );
      });

      const executions = waitForSuccessfulProposalExecutions(proposals.map(({ args }) => args.nonce));
      const response = await post(logs());
      await vi.waitUntil(() => failures === proposals.length, 26_666);
      await setTimeout(1500);
      expect(reads).toBe(proposals.length);
      vi.setSystemTime(Date.now() + 1000);
      const receipts = await executions;

      expect(response.status).toBe(200);
      expect(receipts.map(({ status }) => status)).toStrictEqual(proposals.map(() => "success"));
      await vi.waitUntil(notified, 26_666);
    });

    it("execute withdraws", async () => {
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
      expect(refresh).toHaveBeenCalledWith(database, redis, bobAccount, chain.id);
      expect(setUser).toHaveBeenCalledWith({ id: bobAccount });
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

    it("ignores proposals emitted by another contract", async () => {
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
      sendPushNotificationMock.mockResolvedValue({});
      const zadd = spyZadd();

      const response = await post(logs(marketUSDCAddress));

      expect(response.status).toBe(200);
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

    it.each([
      ["an unknown error", new Error("rpc unavailable")],
      ["an rpc error", new HttpRequestError({ url: "https://rpc.test" })],
    ])("fails until the emitters can be read after %s", async (_, error) => {
      vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
      sendPushNotificationMock.mockResolvedValue({});
      const { readContract } = publicClient;
      const lookup = vi
        .spyOn(publicClient, "readContract")
        .mockImplementation((parameters) =>
          parameters.functionName === "EXA_PLUGIN" ? Promise.reject(error) : readContract(parameters),
        );
      const zadd = spyZadd();
      const currentHook = testHook(defaults);
      const currentClient = testClient(currentHook.app);
      await currentHook.ready.catch(() => undefined);

      const response = await currentClient.index.$post(blockPayloadWith(logs()));

      expect(response.status).toBe(500);
      expect(
        zadd.mock.calls.filter(
          ([key, , member]) => key === "proposals" && proposals.some(({ args }) => member.includes(args.account)),
        ),
      ).toStrictEqual([]);
      lookup.mockRestore();

      const removals = waitForProposalRemovals(proposals.map(({ args }) => args));
      await currentClient.index.$post(blockPayloadWith(logs()));
      await removals;
      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length === 2, 26_666);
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
      const simulate = vi.spyOn(publicClient, "simulateContract");
      const exaSend = spyNotifiedExecutions();
      const queue = spyProposalQueue();

      const response = await post(logs());
      await waitForQueueDrain(queue, proposals);
      await waitForNotifiedExecutions(exaSend, proposals);

      expect(response.status).toBe(200);
      const caughtUp = heads.mock.invocationCallOrder[1] ?? Infinity;
      const executions = simulate.mock.invocationCallOrder.filter(
        (_, index) => simulate.mock.calls[index]?.[0].functionName === "executeProposal",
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
      const simulate = vi.spyOn(publicClient, "simulateContract");
      const exaSend = spyNotifiedExecutions();
      const queue = spyProposalQueue();

      const response = await post(logs());
      await waitForQueueDrain(queue, proposals);
      await waitForNotifiedExecutions(exaSend, proposals);

      expect(response.status).toBe(200);
      expect(heads.mock.settledResults[0]?.type).toBe("rejected");
      const recovered = heads.mock.invocationCallOrder[1] ?? Infinity;
      const executions = simulate.mock.invocationCallOrder.filter(
        (_, index) => simulate.mock.calls[index]?.[0].functionName === "executeProposal",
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
      const { simulateContract } = publicClient;
      let lagging = true;
      vi.spyOn(publicClient, "simulateContract").mockImplementation((parameters) => {
        if (!lagging || parameters.functionName !== "executeProposal" || parameters.args?.[0] !== first) {
          return simulateContract(parameters);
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
      const { simulateContract } = publicClient;
      const heads = vi.spyOn(publicClient, "getBlock");
      let lagging = true;
      vi.spyOn(publicClient, "simulateContract").mockImplementation((parameters) => {
        if (!lagging || parameters.functionName !== "executeProposal" || parameters.args?.[0] !== first) {
          return simulateContract(parameters);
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
      const events = listen(bobAccount);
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
      await vi.waitFor(() => expect(events.mock.calls.filter(([kind]) => kind === "proposals")).toHaveLength(2));
      await vi.waitFor(() => expect(events).toHaveBeenCalledWith("activity"), { timeout: 10_000 });
      expect(getSettlements).toHaveBeenCalledOnce();
      expect(getPaymentLock).not.toHaveBeenCalled();
      expect(setExtra).not.toHaveBeenCalledWith("exa.ignore", true);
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
      expect(setExtra).not.toHaveBeenCalledWith("exa.ignore", true);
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
      vi.spyOn(publicClient, "simulateContract").mockImplementationOnce(() => {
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
      vi.spyOn(publicClient, "simulateContract").mockImplementationOnce(() => {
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
      const { getBlock: readBlock, readContract, simulateContract } = publicClient;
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
      vi.spyOn(publicClient, "simulateContract").mockImplementation((params) => {
        if (params.functionName !== "executeProposal") return simulateContract(params);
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
      const simulateContract = vi.spyOn(publicClient, "simulateContract");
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

      expect(simulateContract).not.toHaveBeenCalledWith(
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
      const simulateContract = vi.spyOn(publicClient, "simulateContract");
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

      expect(simulateContract).not.toHaveBeenCalledWith(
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
      const simulateContract = vi.spyOn(publicClient, "simulateContract");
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

      expect(simulateContract).not.toHaveBeenCalledWith(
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
      const simulateContract = vi.spyOn(publicClient, "simulateContract");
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

      expect(simulateContract).not.toHaveBeenCalledWith(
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
      vi.spyOn(publicClient, "simulateContract")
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
      expect(refresh).toHaveBeenCalledExactlyOnceWith(database, redis, proposal.args.account, chain.id);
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

      vi.spyOn(publicClient, "simulateContract").mockImplementationOnce(() => {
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

      vi.spyOn(publicClient, "simulateContract").mockImplementationOnce(() => {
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

      vi.spyOn(publicClient, "simulateContract").mockImplementationOnce(() => {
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

      vi.spyOn(publicClient, "simulateContract").mockImplementationOnce(() => {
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
      const { simulateContract } = publicClient;
      let injected = false;
      vi.spyOn(publicClient, "simulateContract").mockImplementation((params) => {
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
        return simulateContract(params);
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
  const { readContract, simulateContract } = publicClient;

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

  async function createFactoryAccount() {
    const signer = privateKeyToAccount(generatePrivateKey());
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

  it.each([
    ["the webhook block", true],
    ["the latest block when the webhook has no block number", false],
  ])("reads the proposal manager at %s", async (_, numbered) => {
    const account = await createFactoryAccount();
    const payload = await payloadAtHead(1n, account);
    const { number, ...block } = payload.json.event.data.block;
    const logs = [await proposedLog(account)];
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
              data: { ...payload.json.event.data, block: { ...block, ...(numbered && { number }), logs } },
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
        .map(([{ blockNumber }]) => blockNumber),
    ).toStrictEqual([numbered ? BigInt(number) : undefined]);
  });

  it("backfills proposals of a new proposal manager from the webhook block, again on a retried delivery", async () => {
    const { factory, plugin, manager } = await legacyManager();
    const currentHook = createBlockHook(defaults);
    const currentClient = testClient(currentHook.app);
    await currentHook.ready;
    const options = created().at(-1);
    if (!options) throw new Error("missing webhook");
    const delivering = {
      id: "delivering",
      is_active: true,
      name: blockName,
      network: "ANVIL",
      signing_key: "delivering-key",
      webhook_type: "GRAPHQL" as const,
      webhook_url: options.webhook_url,
    };
    vi.mocked(getWebhooks).mockResolvedValueOnce([delivering]).mockResolvedValueOnce([delivering]);
    const { fetch } = globalThis;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
      (input instanceof Request ? input.url : String(input)).startsWith(
        "https://dashboard.alchemy.com/api/delete-webhook",
      )
        ? Promise.resolve(new Response())
        : fetch(input, init),
    );
    const deleted = () =>
      vi
        .mocked(globalThis.fetch)
        .mock.calls.map(([input]) => (input instanceof Request ? input.url : String(input)))
        .filter((input) => input.startsWith("https://dashboard.alchemy.com/api/delete-webhook"));
    const payload = rotationPayload(await setProposalManager(plugin, manager));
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
    const { blockNumber: logged } = await anvilClient.waitForTransactionReceipt({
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
    const { getLogs: realLogs } = publicClient;
    let failures = 1;
    vi.spyOn(publicClient, "getLogs").mockImplementation((parameters) =>
      parameters && "event" in parameters && parameters.event?.name === "Proposed" && failures-- > 0
        ? Promise.reject(new Error("rpc down"))
        : realLogs(parameters),
    );
    vi.spyOn(publicClient, "readContract");
    const zadd = spyZadd();

    expect(await currentClient.index.$post(payload)).toHaveProperty("status", 500);
    expect(deleted()).toStrictEqual([]);
    expect(headerValidator).toHaveBeenLastCalledWith(new Set(["mock-signing-key", "delivering-key"]));

    expect(await currentClient.index.$post(payload)).toHaveProperty("status", 200);
    await vi.waitFor(
      () => {
        expect(deleted()).toStrictEqual(["https://dashboard.alchemy.com/api/delete-webhook?webhook_id=delivering"]);
        expect(headerValidator).toHaveBeenLastCalledWith(new Set(["mock-signing-key"]));
      },
      { timeout: 10_000 },
    );

    const query = {
      address: [manager],
      event: getAbiItem({ abi: proposalManagerAbi, name: "Proposed" }),
      fromBlock: BigInt(payload.json.event.data.block.number),
      strict: true,
    };
    expect(
      vi
        .mocked(publicClient.getLogs)
        .mock.calls.filter(
          ([parameters]) => parameters && "event" in parameters && parameters.event?.name === "Proposed",
        ),
    ).toStrictEqual([[query], [query]]);
    expect(
      vi
        .mocked(publicClient.readContract)
        .mock.calls.filter(([{ functionName, args }]) => functionName === "proposalManager" && args?.[0] === account)
        .map(([{ blockNumber }]) => blockNumber),
    ).toStrictEqual([logged]);
    expect(
      zadd.mock.calls
        .filter(([key, , member]) => key === "proposals" && member.includes(account))
        .map((call) => deserialize<{ nonce: bigint; timestamp: number }>(call[2])),
    ).toStrictEqual([
      expect.objectContaining({
        nonce: 0n,
        timestamp: Number(await publicClient.getBlock({ blockNumber: logged }).then(({ timestamp }) => timestamp)),
      }),
    ]);
  });

  it("keeps the restored webhook when a rotation finishes after the rotation back", async () => {
    const { plugin, manager } = await legacyManager();
    const previous = await publicClient.readContract({
      address: plugin,
      abi: exaPluginAbi,
      functionName: "proposalManager",
    });
    const currentHook = createBlockHook(defaults);
    const currentClient = testClient(currentHook.app);
    await currentHook.ready;
    const options = created().at(-1);
    if (!options) throw new Error("missing webhook");
    const restored = {
      id: "restored",
      is_active: true,
      name: blockName,
      network: "ANVIL",
      signing_key: "restored-key",
      webhook_type: "GRAPHQL" as const,
      webhook_url: options.webhook_url,
    };
    const { fetch } = globalThis;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
      (input instanceof Request ? input.url : String(input)).startsWith(
        "https://dashboard.alchemy.com/api/delete-webhook",
      )
        ? Promise.resolve(new Response())
        : fetch(input, init),
    );
    const reached: PromiseWithResolvers<void> = Promise.withResolvers();
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
    const { getLogs: realLogs } = publicClient;
    let held = false;
    vi.spyOn(publicClient, "getLogs").mockImplementation(async (parameters) => {
      if (parameters && "event" in parameters && parameters.event?.name === "Proposed" && !held) {
        held = true;
        reached.resolve();
        await release.promise;
      }
      return realLogs(parameters);
    });
    vi.mocked(getWebhooks).mockResolvedValueOnce([restored]);
    const first = currentClient.index.$post(rotationPayload(await setProposalManager(plugin, manager)));
    await reached.promise;
    const rotated = created().at(-1);
    if (!rotated) throw new Error("missing webhook");
    vi.mocked(getWebhooks).mockResolvedValueOnce([
      restored,
      { ...restored, id: "rotated", signing_key: "mock-signing-key", webhook_url: rotated.webhook_url },
    ]);

    expect(await currentClient.index.$post(rotationPayload(await setProposalManager(plugin, previous)))).toHaveProperty(
      "status",
      200,
    );
    release.resolve();

    expect(await first).toHaveProperty("status", 200);
    await vi.waitFor(
      () => {
        expect(
          vi
            .mocked(globalThis.fetch)
            .mock.calls.map(([input]) => (input instanceof Request ? input.url : String(input)))
            .filter((input) => input.startsWith("https://dashboard.alchemy.com/api/delete-webhook")),
        ).toStrictEqual(["https://dashboard.alchemy.com/api/delete-webhook?webhook_id=rotated"]);
        expect(headerValidator).toHaveBeenLastCalledWith(new Set(["restored-key"]));
      },
      { timeout: 10_000 },
    );
  });

  it("retires the previous webhook once when a rotation block is delivered twice", async () => {
    const { plugin, manager } = await legacyManager();
    const currentHook = createBlockHook(defaults);
    const currentClient = testClient(currentHook.app);
    await currentHook.ready;
    const options = created().at(-1);
    if (!options) throw new Error("missing webhook");
    const previous = {
      id: "previous",
      is_active: true,
      name: blockName,
      network: "ANVIL",
      signing_key: "previous-key",
      webhook_type: "GRAPHQL" as const,
      webhook_url: options.webhook_url,
    };
    const { fetch } = globalThis;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
      (input instanceof Request ? input.url : String(input)).startsWith(
        "https://dashboard.alchemy.com/api/delete-webhook",
      )
        ? Promise.resolve(new Response())
        : fetch(input, init),
    );
    const reached: PromiseWithResolvers<void> = Promise.withResolvers();
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
    const { getLogs: realLogs } = publicClient;
    let held = false;
    vi.spyOn(publicClient, "getLogs").mockImplementation(async (parameters) => {
      if (parameters && "event" in parameters && parameters.event?.name === "Proposed" && !held) {
        held = true;
        reached.resolve();
        await release.promise;
      }
      return realLogs(parameters);
    });
    vi.mocked(getWebhooks).mockResolvedValueOnce([previous]);
    const payload = rotationPayload(await setProposalManager(plugin, manager));
    const first = currentClient.index.$post(payload);
    await reached.promise;
    const rotated = created().at(-1);
    if (!rotated) throw new Error("missing webhook");
    vi.mocked(getWebhooks).mockResolvedValueOnce([
      previous,
      { ...previous, id: "rotated", signing_key: "mock-signing-key", webhook_url: rotated.webhook_url },
    ]);

    expect(await currentClient.index.$post(payload)).toHaveProperty("status", 200);
    release.resolve();

    expect(await first).toHaveProperty("status", 200);
    await vi.waitFor(() => expect(headerValidator).toHaveBeenLastCalledWith(new Set(["mock-signing-key"])), {
      timeout: 10_000,
    });
    await vi.waitFor(() =>
      expect(
        vi
          .mocked(globalThis.fetch)
          .mock.calls.map(([input]) => (input instanceof Request ? input.url : String(input)))
          .filter((input) => input.startsWith("https://dashboard.alchemy.com/api/delete-webhook")),
      ).toStrictEqual(["https://dashboard.alchemy.com/api/delete-webhook?webhook_id=previous"]),
    );
    expect(captureException).not.toHaveBeenCalledWith(expect.any(ServiceError));
  });

  it("keeps the previous webhook at startup until a pending rotation delivery succeeds", async () => {
    const { plugin, manager } = await legacyManager();
    const previousHook = createBlockHook(defaults);
    await previousHook.ready;
    const options = created().at(-1);
    if (!options) throw new Error("missing webhook");
    const previous = {
      id: "previous",
      is_active: true,
      name: blockName,
      network: "ANVIL",
      signing_key: "previous-key",
      webhook_type: "GRAPHQL" as const,
      webhook_url: options.webhook_url,
    };
    const { fetch } = globalThis;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
      (input instanceof Request ? input.url : String(input)).startsWith(
        "https://dashboard.alchemy.com/api/delete-webhook",
      )
        ? Promise.resolve(new Response())
        : fetch(input, init),
    );
    const deleted = () =>
      vi
        .mocked(globalThis.fetch)
        .mock.calls.map(([input]) => (input instanceof Request ? input.url : String(input)))
        .filter((input) => input.startsWith("https://dashboard.alchemy.com/api/delete-webhook"));
    const { getLogs: realLogs } = publicClient;
    let failures = 1;
    vi.spyOn(publicClient, "getLogs").mockImplementation((parameters) =>
      parameters && "event" in parameters && parameters.event?.name === "Proposed" && failures-- > 0
        ? Promise.reject(new Error("rpc down"))
        : realLogs(parameters),
    );
    vi.mocked(getWebhooks).mockResolvedValueOnce([previous]);
    const payload = rotationPayload(await setProposalManager(plugin, manager));

    expect(await testClient(previousHook.app).index.$post(payload)).toHaveProperty("status", 500);

    const rotated = created().at(-1);
    if (!rotated) throw new Error("missing webhook");
    const hooks = [
      previous,
      { ...previous, id: "rotated", signing_key: "rotated-key", webhook_url: rotated.webhook_url },
    ];
    vi.mocked(getWebhooks).mockResolvedValueOnce(hooks);
    const currentHook = createBlockHook(defaults);
    await currentHook.ready;

    expect(deleted()).toStrictEqual([]);
    expect(headerValidator).toHaveBeenLastCalledWith(new Set(["previous-key", "rotated-key"]));

    vi.mocked(getWebhooks).mockResolvedValueOnce(hooks);
    expect(await testClient(currentHook.app).index.$post(payload)).toHaveProperty("status", 200);
    await vi.waitFor(
      () => {
        expect(deleted()).toStrictEqual(["https://dashboard.alchemy.com/api/delete-webhook?webhook_id=previous"]);
        expect(headerValidator).toHaveBeenLastCalledWith(new Set(["rotated-key"]));
      },
      { timeout: 10_000 },
    );
  });

  it("acknowledges a rotation delivery when retiring the previous webhook fails", async () => {
    const { plugin, manager } = await legacyManager();
    const hook = createBlockHook(defaults);
    await hook.ready;
    const options = created().at(-1);
    if (!options) throw new Error("missing webhook");
    const previous = {
      id: "previous",
      is_active: true,
      name: blockName,
      network: "ANVIL",
      signing_key: "previous-key",
      webhook_type: "GRAPHQL" as const,
      webhook_url: options.webhook_url,
    };
    const { fetch } = globalThis;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
      (input instanceof Request ? input.url : String(input)).startsWith(
        "https://dashboard.alchemy.com/api/delete-webhook",
      )
        ? Promise.resolve(new Response("down", { status: 503 }))
        : fetch(input, init),
    );
    vi.mocked(getWebhooks).mockResolvedValueOnce([previous]);

    expect(
      await testClient(hook.app).index.$post(rotationPayload(await setProposalManager(plugin, manager))),
    ).toHaveProperty("status", 200);
    await vi.waitFor(() => expect(captureException).toHaveBeenCalledWith(expect.any(ServiceError)), {
      timeout: 10_000,
    });
    expect(headerValidator).toHaveBeenLastCalledWith(new Set(["mock-signing-key", "previous-key"]));
  });

  it("retires the deleted webhooks when another deletion fails and retries only the failed one", async () => {
    const { plugin, manager } = await legacyManager();
    const hook = createBlockHook(defaults);
    const client = testClient(hook.app);
    await hook.ready;
    const options = created().at(-1);
    if (!options) throw new Error("missing webhook");
    const first = {
      id: "first",
      is_active: true,
      name: blockName,
      network: "ANVIL",
      signing_key: "first-key",
      webhook_type: "GRAPHQL" as const,
      webhook_url: options.webhook_url,
    };
    const stale = [first, { ...first, id: "second", signing_key: "second-key" }];
    let down = true;
    const { fetch } = globalThis;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const target = input instanceof Request ? input.url : String(input);
      if (!target.startsWith("https://dashboard.alchemy.com/api/delete-webhook")) return fetch(input, init);
      return Promise.resolve(
        down && target.endsWith("=second") ? new Response("second down", { status: 503 }) : new Response(),
      );
    });
    const deleted = () =>
      vi
        .mocked(globalThis.fetch)
        .mock.calls.map(([input]) => (input instanceof Request ? input.url : String(input)))
        .filter((input) => input.startsWith("https://dashboard.alchemy.com/api/delete-webhook"));
    const payload = rotationPayload(await setProposalManager(plugin, manager));
    vi.mocked(getWebhooks).mockResolvedValueOnce(stale);

    expect(await client.index.$post(payload)).toHaveProperty("status", 200);
    await vi.waitFor(
      () =>
        expect(captureException).toHaveBeenCalledWith(
          expect.objectContaining({ name: "Alchemy503", message: "second down", status: 503 }),
        ),
      { timeout: 10_000 },
    );
    expect(headerValidator).toHaveBeenLastCalledWith(new Set(["mock-signing-key", "second-key"]));

    down = false;
    vi.mocked(getWebhooks).mockResolvedValueOnce(stale);

    expect(await client.index.$post(payload)).toHaveProperty("status", 200);
    await vi.waitFor(() => expect(headerValidator).toHaveBeenLastCalledWith(new Set(["mock-signing-key"])), {
      timeout: 10_000,
    });
    expect(deleted()).toStrictEqual([
      "https://dashboard.alchemy.com/api/delete-webhook?webhook_id=first",
      "https://dashboard.alchemy.com/api/delete-webhook?webhook_id=second",
      "https://dashboard.alchemy.com/api/delete-webhook?webhook_id=second",
    ]);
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
    vi.spyOn(publicClient, "simulateContract").mockImplementation(async (params) => {
      if (params.functionName !== "withdraw") return simulateContract(params);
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
    vi.spyOn(publicClient, "simulateContract").mockImplementation(async (params) => {
      if (params.functionName !== "withdraw") return simulateContract(params);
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
    vi.spyOn(publicClient, "simulateContract").mockImplementation(async (params) => {
      if (params.functionName !== "withdraw") return simulateContract(params);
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
    const events = listen(withdrawAccount);
    const amount = 1_375_000n;
    const match = matchWithdraw(amount, withdrawAccount, withdrawMarket, withdrawReceiver);
    const removals = waitForRemovals([match]);
    const sendPushNotification = sendPushNotificationMock.mockResolvedValue({});
    vi.spyOn(ensClient, "getEnsName").mockResolvedValue("alice.eth");
    if (vi.isMockFunction(keeper.exaSend)) throw new Error("unexpected keeper exaSend mock");
    const exaSend = keeper.exaSend.bind(keeper);
    const blockNumber = await anvilClient.getBlockNumber();
    vi.spyOn(keeper, "exaSend").mockImplementation((span, call, options) =>
      call.functionName === "withdraw"
        ? Promise.resolve({ status: "success", blockNumber } as TransactionReceipt)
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
    expect(refresh).toHaveBeenCalledWith(database, redis, withdrawAccount, chain.id);
    expect(setUser).toHaveBeenCalledWith({ id: withdrawAccount });
    await vi.waitFor(() => expect(events).toHaveBeenCalledTimes(2), { timeout: 10_000 });
    expect(events).toHaveBeenCalledWith("proposals");
    expect(events).toHaveBeenCalledWith("activity");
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
    vi.spyOn(publicClient, "simulateContract").mockImplementation(async (params) => {
      if (params.functionName !== "withdraw") return simulateContract(params);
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
    vi.spyOn(publicClient, "simulateContract").mockImplementation(async (params) => {
      if (params.functionName !== "withdraw") return simulateContract(params);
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
    vi.spyOn(publicClient, "simulateContract").mockImplementation(async (params) => {
      if (params.functionName !== "withdraw") return simulateContract(params);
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
    vi.spyOn(publicClient, "simulateContract").mockImplementation(async (params) => {
      if (params.functionName !== "withdraw") return simulateContract(params);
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
    vi.spyOn(publicClient, "simulateContract").mockImplementation(async (params) => {
      if (params.functionName !== "withdraw") return simulateContract(params);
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
    vi.spyOn(publicClient, "simulateContract").mockImplementation(async (params) => {
      if (params.functionName !== "withdraw") return simulateContract(params);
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
    vi.spyOn(publicClient, "simulateContract").mockImplementation(async (params) => {
      if (params.functionName !== "withdraw") return simulateContract(params);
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

describe("pay", () => {
  const payer = deriveAddress(exaAccountFactoryAddress, {
    x: padHex(privateKeyToAddress(padHex("0xa11ce"))),
    y: zeroHash,
  });
  const code = "8d0f05d6-fb17-4adc-8003-de9a0ec9c77a";
  const nonce = BigInt(encodeNonceKey(code)) << 64n;
  const userOpHash = padHex("0x4337", { size: 32 });
  const hash = padHex("0x7e", { size: 32 });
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
    externalId: userOpHash,
    status: "STARTING" as const,
    type: "QR3_PAYMENT",
  };
  const stranger = getAddress(padHex("0x57a", { size: 20 }));
  const payment = withdrawLog({ receiver: settlement, owner: payer, hash });
  const timestamp = 1_796_126_400;
  let sampled = 0;

  beforeAll(async () => {
    await database.insert(credentials).values({
      id: "block-pay",
      publicKey: new Uint8Array(hexToBytes(payer)),
      account: payer,
      factory: exaAccountFactoryAddress,
    });
  });

  let enqueue: MockInstance<typeof pay.enqueue>;

  beforeEach(() => {
    vi.setSystemTime(timestamp * 1000);
    enqueue = vi.spyOn(pay, "enqueue");
    vi.spyOn(manteca, "checkCredit").mockReturnValue();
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
    expect(getSettlements).toHaveBeenCalledOnce();
    expect(getPaymentLock).toHaveBeenCalledExactlyOnceWith(code);
    expect(getAccount).toHaveBeenCalledExactlyOnceWith("block-pay-onchain", "basic");
    expect(getSettlement).not.toHaveBeenCalled();
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(
      {
        account,
        expireAt: lock.expireAt,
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
    expect(setExtra).not.toHaveBeenCalledWith("exa.ignore", true);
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
    const executed = ended.find((span) => core.spanToJSON(span).description === "pay execute");
    expect(executed && core.spanToJSON(executed)).toMatchObject({
      trace_id: traceId,
      parent_span_id: traceId.slice(16),
      op: "pay.execute",
      data: expect.objectContaining({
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
    const { receipt, operation, withdraw } = await payOnchain("block-pay-trace-expired", traced);
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(null);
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

    expect(response.status).toBe(200);
    expect(executePayment).not.toHaveBeenCalled();
    const ended = spans();
    expectNotExecuted(ended, "expired", { "pay.code": traced, "pay.userOpHash": operation.args.userOpHash });
    expect(ended.find(({ op }) => op === "pay.execute")?.trace_id).toBe(traced.replaceAll("-", ""));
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
      const before = await list("block-pay-bundle");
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
          sardine: createSardine("sardine", "https://sardine.test"),
          segment: createSegment("segment"),
        }).app,
      );
      vi.spyOn(publicClient, "request").mockResolvedValue(null);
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
      ],
      ["an expired lock", "expired", null, { cause: "expired" }],
      [
        "an amount short of the lock",
        "short",
        { ...lock, paymentAgainstAmount: "3" },
        { cause: "amount", assets: "2449218", lock: "3" },
      ],
    ] as const)("keeps only the withdraws of a payment with %s", async (_, id, paymentLock, rejection) => {
      const { receipt, operation, withdraw, withdraws } = await payOnchain(`block-pay-${id}`, code);
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(paymentLock);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
      const executePayment = vi.spyOn(manteca, "executePayment");
      const before = await list(`block-pay-${id}`);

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
        hashes: [receipt.transactionHash],
        payload: { type: "pay", bodies: [born(receipt, withdraws)] },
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

      const before = await list("block-pay-retried");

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
      const before = await list("block-pay-lost");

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

    it.each(["another", "the same"] as const)(
      "refreshes the receipt of a payment included again in %s transaction",
      async (transaction) => {
        const { receipt, operation, withdraw, withdraws } = await payOnchain(`block-pay-included-${transaction}`, code);
        vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
        vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(lock);
        vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
        vi.spyOn(manteca, "executePayment").mockResolvedValue(synthetic);
        const before = await list(`block-pay-included-${transaction}`);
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
      vi.spyOn(manteca, "getMinimum").mockResolvedValue("1");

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
      expect(select).not.toHaveBeenCalledWith({ rejected: expect.anything() }); // eslint-disable-line @typescript-eslint/no-unsafe-assignment
      expect(executePayment).toHaveBeenCalledExactlyOnceWith(code, operation.args.userOpHash);
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["with automatic refund", "ARS", "WALLET_ARG", new ServiceError("Manteca", 500, "internal")],
      [
        "without automatic refund",
        "BRL",
        "CRYPTO_GLOBAL",
        new ServiceError(
          "Manteca",
          400,
          JSON.stringify({ internalStatus: "INSUFFICIENT_CREDIT", message: "no credit" }),
        ),
      ],
    ] as const)("holds a redelivered payment %s when its rejection read fails", async (_, asset, entity, first) => {
      const { receipt, operation, withdraw } = await payOnchain(`block-pay-held-${asset}`, code);
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ [entity]: [settlement] });
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue({ ...lock, paymentAsset: asset });
      vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
      const executePayment = vi
        .spyOn(manteca, "executePayment")
        .mockRejectedValueOnce(first)
        .mockResolvedValue(synthetic);
      await deliver(receipt, withdraw);
      vi.mocked(captureException).mockClear();
      vi.mocked(core.captureException).mockClear();
      const error = new Error("database down");
      const select = database.select.bind(database);
      vi.spyOn(database, "select").mockImplementation(((fields?: object) =>
        fields && "rejected" in fields
          ? { from: () => ({ where: () => Promise.reject(error) }) }
          : select(fields as never)) as never);

      const redelivered = await deliver(receipt, withdraw);

      expect(redelivered.status).toBe(500);
      expect(executePayment).toHaveBeenCalledExactlyOnceWith(code, operation.args.userOpHash);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        tags: { userOpHash: operation.args.userOpHash },
        level: "error",
        contexts: { payment: { account: operation.args.sender, userOpHash: operation.args.userOpHash, code } },
      });
      expect(core.captureException).not.toHaveBeenCalled();
    });

    it("keeps a rejected payment without automatic refund unexecuted when its redelivery insert fails", async () => {
      const { receipt, operation, withdraw } = await payOnchain("block-pay-rejected-insert", code);
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ CRYPTO_GLOBAL: [settlement] });
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue({ ...lock, paymentAsset: "BRL" });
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
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        tags: { userOpHash: operation.args.userOpHash },
        level: "error",
        contexts: { payment: { account: operation.args.sender, userOpHash: operation.args.userOpHash, code } },
      });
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
        vi.spyOn(manteca, "getSettlements").mockResolvedValue({ CRYPTO_GLOBAL: [settlement] });
        vi.spyOn(manteca, "getPaymentLock").mockResolvedValue({ ...lock, paymentAsset: "BRL" });
        vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
        const executePayment = vi.spyOn(manteca, "executePayment").mockResolvedValue(synthetic);

        const response = await deliver(receipt, withdraw);

        expect(response.status).toBe(500);
        expect(executePayment).toHaveBeenCalledExactlyOnceWith(code, operation.args.userOpHash);
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
          tags: { userOpHash: operation.args.userOpHash },
          level: "error",
          contexts: { payment: { account: operation.args.sender, userOpHash: operation.args.userOpHash, code } },
        });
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

    it.each(["insert", "update"] as const)(
      "pays a payment below the refund minimum when its transaction %s fails",
      async (method) => {
        const { receipt, operation, withdraw } = await payOnchain(`block-pay-minimum-${method}`, code);
        const error = new Error("database down");
        const rejected = () => Promise.reject(error);
        vi.spyOn(database, method).mockReturnValueOnce({
          values: () => ({ onConflictDoUpdate: () => ({ returning: rejected }) }),
          set: () => ({ where: rejected }),
        } as never);
        const getMinimum = vi.spyOn(manteca, "getMinimum").mockResolvedValue("100");
        vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
        vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(lock);
        vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
        const executePayment = vi.spyOn(manteca, "executePayment").mockResolvedValue(synthetic);

        const response = await deliver(receipt, withdraw);

        expect(response.status).toBe(500);
        expect(getMinimum).toHaveBeenCalledOnce();
        expect(executePayment).toHaveBeenCalledExactlyOnceWith(code, operation.args.userOpHash);
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
          tags: { userOpHash: operation.args.userOpHash },
          level: "error",
          contexts: { payment: { account: operation.args.sender, userOpHash: operation.args.userOpHash, code } },
        });
        expect(core.captureException).not.toHaveBeenCalled();
      },
    );

    it.each([
      { method: "insert", minimum: "resolves undefined" },
      { method: "update", minimum: "resolves undefined" },
      { method: "insert", minimum: "rejects" },
      { method: "update", minimum: "rejects" },
    ] as const)(
      "holds a payment when its transaction $method fails and the refund minimum $minimum",
      async ({ method, minimum }) => {
        const { receipt, operation, withdraw } = await payOnchain(
          `block-pay-unknown-minimum-${method}-${minimum === "rejects" ? "rejects" : "undefined"}`,
          code,
        );
        const error = new Error("database down");
        const rejected = () => Promise.reject(error);
        vi.spyOn(database, method).mockReturnValueOnce({
          values: () => ({ onConflictDoUpdate: () => ({ returning: rejected }) }),
          set: () => ({ where: rejected }),
        } as never);
        const getMinimum = vi.spyOn(manteca, "getMinimum");
        if (minimum === "rejects") getMinimum.mockRejectedValue(new Error("manteca down"));
        else getMinimum.mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined -- no minimum
        vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
        vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(lock);
        vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
        const executePayment = vi.spyOn(manteca, "executePayment").mockResolvedValue(synthetic);

        const response = await deliver(receipt, withdraw);

        expect(response.status).toBe(500);
        expect(getMinimum).toHaveBeenCalledOnce();
        expect(executePayment).not.toHaveBeenCalled();
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
          tags: { userOpHash: operation.args.userOpHash },
          level: "error",
          contexts: { payment: { account: operation.args.sender, userOpHash: operation.args.userOpHash, code } },
        });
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
          operationLog({ sender: payer, nonce }),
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
    ["I1234562", "i1234562", "AR", "BRL", "Exactly-brazil"],
    ["30.123.456", "30123456", "UY", "BRL", "Exactly-brazil"],
    ["1234.5678-A", "12345678a", "AR", "BRL", "Exactly-brazil"],
    ["V1234567", "v1234567", "VE", "VES", "Exactly-venezuela"],
  ])(
    "pays a payer whose document %s manteca returns as %s from %s in %s",
    async (document, legalId, country, currency, principal) => {
      const id = `block-pay-document-${legalId}`;
      const { receipt, operation, withdraw } = await payOnchain(id, code);
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ CRYPTO_GLOBAL: [settlement] });
      mockLock(
        Response.json({
          code,
          type: "PIX",
          companyId: "68a6270d62a6d9f582f40c00",
          userId: "6adff3dadff8e3ababa6f482",
          userNumberId: "100114169",
          userExternalId: principal,
          sender: { legalId, legalIdNationality: country, name: "ALEXANDER J", surname: "SAMPLE" },
          paymentRecipientName: "TEST USER",
          paymentRecipientLegalId: "123******09",
          paymentAssetAmount: "1.00",
          paymentAsset: currency,
          paymentPrice: "5.81800000",
          paymentEffectivePrice: "5.81800004",
          paymentAgainstAmount: lock.paymentAgainstAmount,
          paymentAgainst: "USDC",
          expireAt: "2026-11-19T10:08:16.000-03:00",
          creationTime: "2026-11-19T10:03:16.778-03:00",
        }),
      );
      const getAccount = vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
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
                    id_issuing_country: { value: country },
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
      expect(getAccount).toHaveBeenCalledExactlyOnceWith(id, "basic");
      expect(getSettlement).not.toHaveBeenCalled();
      expect(executePayment).toHaveBeenCalledExactlyOnceWith(code, operation.args.userOpHash);
      expect(spans().find(({ op }) => op === "pay.execute")).toMatchObject({
        description: "pay execute",
        op: "pay.execute",
        data: expect.objectContaining({
          "pay.code": code,
          "pay.userOpHash": operation.args.userOpHash,
          "pay.hash": receipt.transactionHash,
          "pay.paid": "2449218",
          "pay.refund": "manual",
          "pay.outcome": "executed",
          "pay.synthetic": "synthetic",
        }) as unknown,
      });
      expect(core.captureException).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["with an argentine passport", "block-pay-passport", []],
    ["after a national id outranks the passport of the lock", "block-pay-outranked", [["id", "UY", "123456789"]]],
  ] as const)("executes a payment outside argentina %s", async (_, id, added) => {
    const { receipt, operation, withdraw } = await payOnchain(id, code);
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ CRYPTO_GLOBAL: [settlement] });
    vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce({
      ...lock,
      paymentAsset: "BRL",
      sender: { ...lock.sender, legalId: "FZA123456" },
    });
    const getAccount = vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
      ...basicAccount,
      attributes: {
        ...basicAccount.attributes,
        fields: {
          ...basicAccount.attributes.fields,
          documents: {
            value: [...added, ["pp", "AR", "FZA123456"] as const].map(([idClass, country, number]) => ({
              value: {
                id_class: { value: idClass },
                id_number: { value: number },
                id_issuing_country: { value: country },
                id_document_id: { value: `doc_${idClass}` },
              },
            })),
          },
        },
      },
    });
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
    expect(getAccount).toHaveBeenCalledExactlyOnceWith(id, "basic");
    expect(executePayment).toHaveBeenCalledExactlyOnceWith(code, operation.args.userOpHash);
    expect(core.captureException).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("executes once when the hook redelivers the payment", async () => {
    vi.spyOn(publicClient, "getTransactionReceipt").mockResolvedValue(
      transactionReceipt(hash, [
        receiptLog({ receiver: settlement, owner: payer }),
        operationLog({ sender: payer, nonce }),
      ]),
    );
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
      { assets: 2_449_217n },
      basicAccount,
      lock,
      { amount: "2449217", cause: "amount", assets: "2449217", lock: "2.44921774" },
    ],
    [
      "a payer with a different document number",
      {},
      basicAccount,
      { ...lock, sender: { ...lock.sender, legalId: "99999999" } },
      { cause: "payer", persona: "act_pay" },
    ],
    [
      "a payer without documents",
      {},
      {
        ...basicAccount,
        attributes: {
          ...basicAccount.attributes,
          fields: { ...basicAccount.attributes.fields, documents: { value: [] } },
        },
      },
      lock,
      { cause: "payer", persona: "act_pay" },
    ],
    ["a payer without national id", {}, passportAccount, lock, { cause: "payer", persona: "act_pay" }],
    [
      "an argentine payment locked with a passport",
      {},
      passportAccount,
      { ...lock, sender: { ...lock.sender, legalId: "AAA123456" } },
      { cause: "payer", persona: "act_pay" },
    ],
    ["a payer without persona account", {}, undefined, lock, { cause: "payer" }],
    ["a lock without sender", {}, basicAccount, { ...lock, sender: undefined }, { cause: "payer", persona: "act_pay" }],
  ] as const)("reports %s without executing", async (_, override, account, paymentLock, details) => {
    segment.track.mockClear();
    vi.spyOn(publicClient, "getTransactionReceipt").mockResolvedValueOnce(
      transactionReceipt(hash, [
        receiptLog({ receiver: settlement, owner: payer, ...override }),
        operationLog({ sender: payer, nonce }),
      ]),
    );
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(paymentLock);
    const getAccount = vi.spyOn(persona, "getAccount").mockResolvedValueOnce(account);
    const executePayment = vi.spyOn(manteca, "executePayment");
    const spans = recordSpans();

    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({});
    expect(getAccount).toHaveBeenCalledExactlyOnceWith("block-pay", "basic");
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
        usdAmount: Number(summary.usd),
        reason: details.cause,
      },
    });
  });

  it("reports a redelivered refusal with the lock that the first delivery missed", async () => {
    segment.track.mockClear();
    vi.spyOn(publicClient, "getTransactionReceipt").mockResolvedValue(
      transactionReceipt(hash, [
        receiptLog({ receiver: settlement, owner: payer }),
        operationLog({ sender: payer, nonce }),
      ]),
    );
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    vi.spyOn(manteca, "getPaymentLock")
      .mockRejectedValueOnce(new Error("lock unavailable"))
      .mockResolvedValueOnce({ ...lock, sender: { ...lock.sender, legalId: "99999999" } });
    vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);

    await appClient.index.$post(withLogs([payment]));
    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(200);
    await expect(checks.getJob(userOpHash)).resolves.toMatchObject({ data: { payment: summary, rejected: "payer" } });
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
        usdAmount: Number(summary.usd),
        reason: "payer",
      },
    });
  });

  it("keeps the first refusal cause when the hook redelivers", async () => {
    vi.spyOn(publicClient, "getTransactionReceipt").mockResolvedValue(
      transactionReceipt(hash, [
        receiptLog({ receiver: settlement, owner: payer }),
        operationLog({ sender: payer, nonce }),
      ]),
    );
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    vi.spyOn(manteca, "getPaymentLock")
      .mockResolvedValueOnce({ ...lock, sender: { ...lock.sender, legalId: "99999999" } })
      .mockResolvedValueOnce(null);
    vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
    vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
    segment.track.mockClear();

    await appClient.index.$post(withLogs([payment]));
    const updateData = vi.spyOn(Job.prototype, "updateData");
    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(200);
    expect(updateData).not.toHaveBeenCalled();
    await expect(checks.getJob(userOpHash)).resolves.toHaveProperty("data.rejected", "payer");
    expect(segment.track.mock.calls.map(([{ properties }]) => properties)).toStrictEqual([
      expect.objectContaining({ reason: "payer" }),
      expect.objectContaining({ reason: "payer" }),
    ]);
  });

  it("reports a lock without a currency code without executing", async () => {
    const { account, receipt, operation, withdraw } = await payOnchain("block-pay-without-code", code);
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce({ ...lock, paymentAsset: "USDC" });
    const getAccount = vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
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

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({});
    expect(getAccount).toHaveBeenCalledExactlyOnceWith("block-pay-without-code", "basic");
    expect(executePayment).not.toHaveBeenCalled();
    expectNotExecuted(spans(), "payer", { "pay.code": code, "pay.userOpHash": operation.args.userOpHash });
    expect(core.captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay not executed"), {
      level: "info",
      fingerprint: ["pay-not-executed", "automatic"],
      tags: { refund: "automatic", userOpHash: operation.args.userOpHash, cause: "payer" },
      contexts: {
        payment: {
          account,
          userOpHash: operation.args.userOpHash,
          amount: "2449218",
          code,
          cause: "payer",
          persona: "act_pay",
          refund: "automatic",
        },
      },
    });
  });

  it.each([
    [
      "a payment below the lock amount",
      { assets: 2_449_217n },
      lock,
      { amount: "2449217", cause: "amount", assets: "2449217", lock: "2.44921774" },
    ],
    [
      "another payer",
      {},
      { ...lock, sender: { ...lock.sender, legalId: "99999999" } },
      { cause: "payer", persona: "act_pay" },
    ],
    [
      "the same document number from a different issuing country",
      {},
      { ...lock, sender: { ...lock.sender, legalId: "30.123.456", legalIdNationality: "UY" } },
      { cause: "payer", persona: "act_pay" },
    ],
  ] as const)("reports %s to another entity without a refund", async (_, override, paymentLock, details) => {
    vi.spyOn(publicClient, "getTransactionReceipt").mockResolvedValueOnce(
      transactionReceipt(hash, [
        receiptLog({ receiver: settlement, owner: payer, ...override }),
        operationLog({ sender: payer, nonce }),
      ]),
    );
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
        expireAt: lock.expireAt,
        payment: { ...summary, currency: "BRL" },
        code,
        timestamp,
        withdraws: [{ receiver: settlement, assets: expect.any(String) as string }],
      },
      userOpHash,
      900_000,
    );
    expect(executePayment).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    expect(core.captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay not executed"), {
      level: "error",
      fingerprint: ["pay-not-executed", "manual"],
      tags: { refund: "manual", userOpHash, cause: details.cause },
      contexts: { payment: { account: payer, userOpHash, amount: "2449218", code, ...details } },
    });
  });

  it("reports a payment without the lock in the nonce key", async () => {
    const unlocked = padHex("0x4338", { size: 32 });
    vi.spyOn(publicClient, "getTransactionReceipt").mockResolvedValueOnce(
      transactionReceipt(hash, [
        receiptLog({ receiver: settlement, owner: payer }),
        operationLog({ sender: payer, nonce: 0n, userOpHash: unlocked }),
      ]),
    );
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    const getPaymentLock = vi.spyOn(manteca, "getPaymentLock");
    const spans = recordSpans();

    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(200);
    expect(getPaymentLock).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expectNotExecuted(spans(), "unlocked", { "pay.code": undefined, "pay.userOpHash": unlocked });
    expect(core.captureException).toHaveBeenCalledExactlyOnceWith(
      new Error("usdc sent to settlement without pay lock"),
      {
        level: "error",
        tags: { userOpHash: unlocked },
        contexts: { payment: { account: payer, userOpHash: unlocked, amount: "2449218" } },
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
        operationLog({ sender: payer, nonce, success: false }),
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
  });

  it("ignores a payment whose lock expired after the execute", async () => {
    vi.spyOn(publicClient, "getTransactionReceipt").mockResolvedValueOnce(
      transactionReceipt(hash, [
        receiptLog({ receiver: settlement, owner: payer }),
        operationLog({ sender: payer, nonce }),
      ]),
    );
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

  it("fails a payment when the receipt lookup fails for redelivery", async () => {
    vi.spyOn(publicClient, "getTransactionReceipt").mockRejectedValueOnce(new Error("rpc down"));
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    const getPaymentLock = vi.spyOn(manteca, "getPaymentLock");

    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(500);
    expect(getPaymentLock).not.toHaveBeenCalled();
    expect(core.captureException).not.toHaveBeenCalled();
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
    expect(setExtra).toHaveBeenCalledWith("exa.ignore", true);
    expect(getSettlements).toHaveBeenCalledOnce();
    expect(getTransactionReceipt).not.toHaveBeenCalled();
    expect(getPaymentLock).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["without a user operation", []],
    ["of a user operation without a lock", [operationLog({ sender: payer, nonce: 0n })]],
  ])("ignores withdraws %s when settlements fail", async (_, operations) => {
    vi.spyOn(manteca, "getSettlements").mockRejectedValueOnce(new Error("manteca down"));
    const getTransactionReceipt = vi
      .spyOn(publicClient, "getTransactionReceipt")
      .mockResolvedValueOnce(
        transactionReceipt(hash, [receiptLog({ receiver: settlement, owner: payer }), ...operations]),
      );
    const getPaymentLock = vi.spyOn(manteca, "getPaymentLock");

    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(200);
    expect(setExtra).not.toHaveBeenCalledWith("exa.ignore", true);
    expect(getTransactionReceipt).toHaveBeenCalledExactlyOnceWith({ hash });
    expect(getPaymentLock).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    expect(core.captureException).not.toHaveBeenCalled();
  });

  it("fails a delivery of payments once when settlements fail", async () => {
    const error = new Error("manteca down");
    const next = deriveAddress(exaAccountFactoryAddress, {
      x: padHex(privateKeyToAddress(generatePrivateKey())),
      y: zeroHash,
    });
    const nextHash = padHex("0x4338", { size: 32 });
    await database.insert(credentials).values({
      id: "block-pay-settle",
      publicKey: new Uint8Array(hexToBytes(next)),
      account: next,
      factory: exaAccountFactoryAddress,
    });
    vi.spyOn(manteca, "getSettlements").mockRejectedValueOnce(error);
    vi.spyOn(publicClient, "getTransactionReceipt").mockResolvedValueOnce(
      transactionReceipt(hash, [
        receiptLog({ receiver: settlement, owner: payer }),
        operationLog({ sender: payer, nonce }),
        receiptLog({ receiver: settlement, owner: next }),
        operationLog({ sender: next, nonce, userOpHash: nextHash }),
      ]),
    );
    const getPaymentLock = vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);

    const response = await appClient.index.$post(
      withLogs([payment, withdrawLog({ receiver: settlement, owner: next, hash })]),
    );

    expect(response.status).toBe(500);
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ account: payer, code }), userOpHash, 900_000);
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ account: next, code }), nextHash, 900_000);
    expect(getPaymentLock.mock.calls).toStrictEqual([[code], [code]]);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
    expect(core.captureException).not.toHaveBeenCalled();
  });

  it("keeps the delivering webhook when a rotation delivery fails a payment", async () => {
    const error = new Error("lock lookup failed");
    const { plugin, manager } = await legacyManager();
    const hook = createBlockHook(defaults);
    await hook.ready;
    const options = created().at(-1);
    if (!options) throw new Error("missing webhook");
    const { fetch } = globalThis;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
      (input instanceof Request ? input.url : String(input)).startsWith(
        "https://dashboard.alchemy.com/api/delete-webhook",
      )
        ? Promise.resolve(new Response())
        : fetch(input, init),
    );
    vi.mocked(getWebhooks).mockResolvedValueOnce([
      {
        id: "delivering",
        is_active: true,
        name: blockName,
        network: "ANVIL",
        signing_key: "delivering-key",
        webhook_type: "GRAPHQL",
        webhook_url: options.webhook_url,
      },
    ]);
    vi.spyOn(publicClient, "getTransactionReceipt").mockResolvedValueOnce(
      transactionReceipt(hash, [
        receiptLog({ receiver: settlement, owner: payer }),
        operationLog({ sender: payer, nonce }),
      ]),
    );
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ ARS: [settlement] });
    vi.spyOn(manteca, "getPaymentLock").mockRejectedValueOnce(error);
    const rotation = rotationPayload(await setProposalManager(plugin, manager));
    const payload = withLogs([payment, ...rotation.json.event.data.block.logs]);
    payload.json.event.data.block.number = rotation.json.event.data.block.number;

    expect(await testClient(hook.app).index.$post(payload)).toHaveProperty("status", 500);
    expect(
      vi
        .mocked(globalThis.fetch)
        .mock.calls.map(([input]) => (input instanceof Request ? input.url : String(input)))
        .filter((input) => input.startsWith("https://dashboard.alchemy.com/api/delete-webhook")),
    ).toStrictEqual([]);
    expect(headerValidator).toHaveBeenLastCalledWith(new Set(["mock-signing-key", "delivering-key"]));
    expect(captureException).toHaveBeenCalledWith(error, {
      tags: { userOpHash },
      level: "error",
      contexts: { payment: { account: payer, userOpHash, code } },
    });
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
    vi.spyOn(publicClient, "getTransactionReceipt").mockResolvedValueOnce(
      transactionReceipt(hash, [
        receiptLog({ receiver: settlement, owner: payer }),
        operationLog({ sender: payer, nonce }),
      ]),
    );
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
    vi.spyOn(publicClient, "getTransactionReceipt").mockResolvedValueOnce(
      transactionReceipt(hash, [
        receiptLog({ receiver: settlement, owner: payer }),
        operationLog({ sender: payer, nonce }),
      ]),
    );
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
    const next = deriveAddress(exaAccountFactoryAddress, {
      x: padHex(privateKeyToAddress(generatePrivateKey())),
      y: zeroHash,
    });
    await database.insert(credentials).values({
      id: "block-pay-next",
      publicKey: new Uint8Array(hexToBytes(next)),
      account: next,
      factory: exaAccountFactoryAddress,
    });
    vi.spyOn(publicClient, "getTransactionReceipt").mockResolvedValueOnce(
      transactionReceipt(hash, [
        receiptLog({ receiver: settlement, owner: payer }),
        operationLog({ sender: payer, nonce }),
        receiptLog({ receiver: settlement, owner: next }),
        operationLog({ sender: next, nonce }),
      ]),
    );
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    const getPaymentLock = vi.spyOn(manteca, "getPaymentLock").mockRejectedValueOnce(error).mockResolvedValueOnce(lock);
    const getAccount = vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
    const executePayment = vi.spyOn(manteca, "executePayment").mockResolvedValueOnce(synthetic);

    const response = await appClient.index.$post(
      withLogs([payment, withdrawLog({ receiver: settlement, owner: next, hash })]),
    );

    expect(response.status).toBe(500);
    expect(getPaymentLock).toHaveBeenCalledTimes(2);
    expect(getAccount).toHaveBeenCalledExactlyOnceWith("block-pay-next", "basic");
    expect(executePayment).toHaveBeenCalledExactlyOnceWith(code, userOpHash);
    expect(core.captureException).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
      tags: { userOpHash },
      level: "error",
      contexts: { payment: { account: payer, userOpHash, code } },
    });
  });

  it("reports a payment the lock rejects", async () => {
    vi.spyOn(publicClient, "getTransactionReceipt").mockResolvedValueOnce(
      transactionReceipt(hash, [
        receiptLog({ receiver: settlement, owner: payer }),
        operationLog({ sender: payer, nonce }),
      ]),
    );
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
  });

  it("reports a payment with an unknown lock code", async () => {
    vi.spyOn(publicClient, "getTransactionReceipt").mockResolvedValueOnce(
      transactionReceipt(hash, [
        receiptLog({ receiver: settlement, owner: payer }),
        operationLog({ sender: payer, nonce }),
      ]),
    );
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

  it("fails a payment for redelivery when manteca fails", async () => {
    vi.spyOn(publicClient, "getTransactionReceipt").mockResolvedValueOnce(
      transactionReceipt(hash, [
        receiptLog({ receiver: settlement, owner: payer }),
        operationLog({ sender: payer, nonce }),
      ]),
    );
    vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
    mockLock(new Response("internal", { status: 500 }));
    const getSynthetic = vi.spyOn(manteca, "getSynthetic");

    const response = await appClient.index.$post(withLogs([payment]));

    expect(response.status).toBe(500);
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
    ["a timeout", new ServiceError("Manteca", 408, "request timeout")],
    ["too many requests", new ServiceError("Manteca", 429, "too many requests")],
  ])("fails a payment for redelivery when manteca answers %s", async (_, error) => {
    vi.spyOn(publicClient, "getTransactionReceipt").mockResolvedValueOnce(
      transactionReceipt(hash, [
        receiptLog({ receiver: settlement, owner: payer }),
        operationLog({ sender: payer, nonce }),
      ]),
    );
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
    const recordedNonce = BigInt(encodeNonceKey(recorded)) << 64n;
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
    let count = 0;
    let operationLogs: ReturnType<typeof receiptLog>[] = [];
    let worker: ReturnType<typeof createPayWorker>;

    beforeAll(async () => {
      worker = createPayWorker({ bullmq, manteca });
      await worker.ready;
    });

    afterAll(() => worker.close());

    beforeEach(() => {
      count += 1;
      opHash = padHex(numberToHex(0x44_00 + count), { size: 32 });
      mockReceipt([receiptLog({ receiver: settlement, owner: payer })]);
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
      vi.spyOn(manteca, "getMinimum").mockResolvedValue("0.1");
      vi.spyOn(manteca, "getTopUp").mockResolvedValue({
        id: "6b11ac455a21fdb97b156746",
        numberId: "100073431",
        amount: "2.449218",
        status: "PENDING",
      });
      vi.spyOn(manteca, "getRefund").mockResolvedValue(withdraw);
      vi.spyOn(manteca, "topUp").mockResolvedValue();
      mockOperation({ success: true });
    });

    it("traces a payment from its lock through the hook and the check to its webhook in one trace", async () => {
      const traceId = recorded.replaceAll("-", "");
      const { account, receipt, operation, withdraw: log } = await payOnchain("block-pay-trace-flow", recorded);
      opHash = operation.args.userOpHash;
      mockOperation({
        success: true,
        sender: account,
        logs: [{ address: log.address, topics: log.topics as [Hex, ...Hex[]], data: log.data }],
      });
      vi.mocked(publicClient.getTransactionReceipt).mockRestore();
      vi.spyOn(manteca, "getPaymentDestination").mockResolvedValueOnce({ paymentAsset: "ARS" });
      vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, code: recorded });
      vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue({ ...lock, code: recorded });
      vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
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
          auth: authenticate(""),
          bridge: createBridge("bridge", "https://bridge.test"),
          database,
          manteca,
          panda: createPanda({ key: "panda", url: "https://panda.test" }),
          persona,
          pay,
          redis,
        }),
      ).pay.$post({ json: { pay: "qr3" } }, { headers: { "test-credential-id": "block-pay-trace-flow" } });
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
          sardine: createSardine("sardine", "https://sardine.test"),
          segment: createSegment("segment"),
        }).app,
      ).index.$post({
        header: {
          "md-webhook-signature": createHmac("sha256", "manteca").update(JSON.stringify(update)).digest("hex"),
        },
        json: update as never,
      });
      await vi.waitFor(() => expect(ended.map((span) => core.spanToJSON(span).description)).toContain("pay webhook"));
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
      const root = spans.find(({ description }) => description === "pay");
      const execution = spans.find(({ description }) => description === "pay execute");
      const publish = spans.find(({ op }) => op === "queue.publish");
      const check = spans.find(({ description }) => description === "pay worker");
      expect(root).toMatchObject({ span_id: traceId.slice(16), parent_span_id: undefined, op: "pay" });
      expect(execution).toMatchObject({ parent_span_id: traceId.slice(16) });
      expect(publish).toMatchObject({ parent_span_id: execution?.span_id });
      expect(check).toMatchObject({ parent_span_id: publish?.span_id });
      expect(spans.find(({ op }) => op === "queue.process")).toMatchObject({
        parent_span_id: check?.span_id,
        data: expect.objectContaining({ "pay.code": recorded, "pay.outcome": "completed" }) as unknown,
      });
      expect(spans.find(({ description }) => description === "pay webhook")).toMatchObject({
        parent_span_id: traceId.slice(16),
        data: expect.objectContaining({ "pay.event": "SYNTHETIC_STATUS_UPDATE", "pay.status": "COMPLETED" }) as unknown,
      });
      const attributes = { "pay.code": recorded, "pay.userOpHash": opHash };
      expect(vi.mocked(logger.info).mock.calls).toStrictEqual([
        ["pay executed", attributes],
        ["pay completed", { ...attributes, "pay.synthetic": synthetic.id }],
      ]);
      expect(vi.mocked(core.logger.info).mock.calls).toStrictEqual([
        ["pay lock", expect.objectContaining({ "pay.code": recorded }) as unknown],
        ["pay webhook", { ...attributes, "pay.event": "SYNTHETIC_STATUS_UPDATE", "pay.status": "COMPLETED" }],
      ]);
      expect(core.logger.warn).not.toHaveBeenCalled();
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
      expect(getSynthetic.mock.calls).toStrictEqual([[opHash], [opHash], [opHash]]);
      expect(publicClient.request).toHaveBeenCalledWith(
        { method: "eth_getUserOperationReceipt", params: [opHash] },
        { dedupe: true },
      );
      expect(manteca.checkCredit).toHaveBeenCalledExactlyOnceWith();
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS");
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

      await appClient.index.$post(withLogs([payment]));
      await run();
      off?.();

      const attributes = { "pay.code": recorded, "pay.userOpHash": opHash };
      expect(ended.map((span) => core.spanToJSON(span)).find(({ op }) => op === "queue.process")?.data).toMatchObject({
        ...attributes,
        "pay.refund": withdraw.id,
        "pay.refunded": true,
        "pay.toppedUp": true,
      });
      expect(vi.mocked(logger.info).mock.calls).toStrictEqual([
        ["pay refund sent", { ...attributes, "pay.refund": withdraw.id, "pay.amount": withdraw.amount }],
        ["pay top up sent", { ...attributes, "pay.amount": "2.449218" }],
      ]);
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
      expect(ended.map((span) => core.spanToJSON(span)).find(({ op }) => op === "queue.process")?.data).toMatchObject({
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

      await appClient.index.$post(withLogs([payment]));
      expect(manteca.checkCredit).not.toHaveBeenCalled();
      resample();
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
      await appClient.index.$post(withLogs([payment]));
      resample();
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
      await appClient.index.$post(withLogs([payment]));
      resample();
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
      opHash = padHex(numberToHex(0x45_00 + count), { size: 32 });
      mockReceipt([receiptLog({ receiver: settlement, owner: payer })]);
      await appClient.index.$post(withLogs([payment]));
      await run(first);
      await run();

      expect(refundPayment.mock.calls).toStrictEqual([
        [first, payer, 2_449_218n, "ARS"],
        [opHash, payer, 2_449_218n, "ARS"],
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
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS");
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
        expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS");
        await expect(checks.getJob(opHash)).resolves.toHaveProperty("data.refundReason", "rejected");
        expect(segment.track).toHaveBeenCalledWith(
          expect.objectContaining({
            event: "PayRejected",
            properties: expect.objectContaining({ id: opHash, reason: "rejected" }) as unknown,
          }),
        );
      },
    );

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

      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS");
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

      await expect(run()).rejects.toThrow("pay refund cancelled");
      await vi.waitFor(() => expect(captureException).toHaveBeenCalledOnce());
      await expect(checks.getJobState(opHash)).resolves.toBe("failed");
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS");
      expect(captureEvent).not.toHaveBeenCalled();
      expect(manteca.topUp).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ name: "UnrecoverableError", message: "pay refund cancelled" }),
        {
          level: "error",
          contexts: { refund: { account: payer, userOpHash: opHash, attempts: 1 } },
          tags: { queue: "pay", userOpHash: opHash },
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

      expect(refundPayment).not.toHaveBeenCalled();
      expect(manteca.topUp).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay refund out of window"), {
        level: "error",
        contexts: { refund: { account: payer, userOpHash: opHash, amount: "2449218", queued: now, timestamp: paid } },
      });
    });

    it("refunds a check whose id is not lowercase", async () => {
      opHash = padHex(numberToHex(0xab_00 + count), { size: 32 });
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

      expect(getSynthetic.mock.calls).toStrictEqual([[opHash], [opHash]]);
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS");
    });

    it("doesn't refund an executed payment", async () => {
      const getPaymentLock = vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue({ ...synthetic, status: "COMPLETED" });
      const refundPayment = vi.spyOn(manteca, "refundPayment");

      await appClient.index.$post(withLogs([payment]));
      await run();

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

      await appClient.index.$post(withLogs([payment]));
      await run();

      expect(executePayment).toHaveBeenCalledExactlyOnceWith(recorded, opHash);
      await expect(checks.getJob(opHash)).resolves.toHaveProperty("data.synthetic", synthetic.id);
      await expect(checks.getJob(opHash)).resolves.toHaveProperty("data.refundReason", "synthetic cancelled");
      expect(getSynthetic.mock.calls).toStrictEqual([[opHash], [opHash]]);
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS");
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

      await run();

      await expect(checks.getJobState(opHash)).resolves.toBe("completed");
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

      await appClient.index.$post(withLogs([payment]));
      await retry();
      vi.setSystemTime((timestamp + 300) * 1000);
      await run();

      expect(getPaymentLock.mock.calls).toStrictEqual([[recorded], [recorded]]);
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
      expect(getSynthetic).toHaveBeenCalledExactlyOnceWith(opHash);
      expect(refundPayment).not.toHaveBeenCalled();

      vi.setSystemTime(Date.parse(expireAt) + 5 * 60_000);
      await run();

      expect(getPaymentLock).toHaveBeenCalledExactlyOnceWith(recorded);
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS");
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
        tags: { queue: "pay", userOpHash: opHash },
      });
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
      expect(getTopUp).toHaveBeenCalledExactlyOnceWith(opHash);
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

      await run();

      await expect(checks.getJobState(opHash)).resolves.toBe("completed");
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

    it("owes no top-up when the refund that never went out is skipped", async () => {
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
      vi.spyOn(manteca, "getMinimum").mockResolvedValue("100");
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
        [new Error("pay refund below minimum"), { level: "warning", contexts: { refund: { ...refund, min: "100" } } }],
      ]);
    });

    it("tops up after a sent refund and only tops up on the checks that follow", async () => {
      const brazil = parse(validation.Address, padHex("0xb7a", { size: 20 }));
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement], CRYPTO_GLOBAL: [brazil] });
      mockReceipt([
        receiptLog({ receiver: settlement, owner: payer, assets: 2_449_218n }),
        receiptLog({ receiver: brazil, owner: payer, assets: 1_000_000n }),
      ]);
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const failure = new Error("missing collect address");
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
        refunded: true,
        refundReason: "expired",
        rejected: "expired",
        reported: ["pay top up failed: missing collect address"],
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
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS");
      expect(getSynthetic).toHaveBeenCalledTimes(reads);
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
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS");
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
            tags: { queue: "pay", userOpHash: opHash },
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
      const missing = new Error("missing collect address");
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
        "pay top up failed: missing collect address",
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
        [opHash, payer, 2_449_218n, "ARS"],
        [opHash, payer, 2_449_218n, "ARS"],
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
            tags: { queue: "pay", userOpHash: opHash },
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
      await run();

      expect(refundPayment).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay refund operation reverted"), {
        level: "warning",
        contexts: { refund: { account: payer, userOpHash: opHash } },
      });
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
      await run();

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

      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS");
    });

    it.each([
      ["below", "2.449219", false],
      ["at", "2.449218", true],
    ])("refunds a payment %s the minimum order only", async (_, min, refunds) => {
      vi.spyOn(manteca, "getMinimum").mockResolvedValue(min);
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);

      await appClient.index.$post(withLogs([payment]));
      await run();

      await expect(checks.getJobState(opHash)).resolves.toBe("completed");
      expect(refundPayment).toHaveBeenCalledTimes(refunds ? 1 : 0);
      expect(manteca.topUp).toHaveBeenCalledTimes(refunds ? 1 : 0);
      expect(vi.mocked(captureException).mock.calls).toStrictEqual(
        refunds
          ? []
          : [
              [
                new Error("pay refund below minimum"),
                {
                  level: "warning",
                  contexts: { refund: { account: payer, userOpHash: opHash, amount: "2449218", min } },
                },
              ],
            ],
      );
    });

    it("checks again while the minimum order is unavailable", async () => {
      const getMinimum = vi.spyOn(manteca, "getMinimum").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined -- no minimum
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment");

      await appClient.index.$post(withLogs([payment]));
      const job = await retry();

      expect(job?.failedReason).toBeUndefined();
      expect(job?.delay).toBe(600_000);
      expect(getMinimum).toHaveBeenCalledOnce();
      expect(refundPayment).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("doesn't refund an operation that sent nothing to the settlement", async () => {
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment");

      await appClient.index.$post(withLogs([payment]));
      mockOperation({ success: true, logs: [] });
      await run();

      expect(refundPayment).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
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
            tags: { queue: "pay", userOpHash: opHash },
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
            tags: { queue: "pay", userOpHash: opHash },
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
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS");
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
            tags: { queue: "pay", userOpHash: opHash },
          },
        ],
      ]);
    });

    it("refunds only the payment to the argentina settlement and ignores other withdraws", async () => {
      const brazil = parse(validation.Address, padHex("0xb7a", { size: 20 }));
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement], CRYPTO_GLOBAL: [brazil] });
      mockReceipt([
        receiptLog({ receiver: settlement, owner: payer, assets: 2_449_218n }),
        receiptLog({ receiver: brazil, owner: payer, assets: 1_000_000n }),
        receiptLog({ receiver: stranger, owner: payer, assets: 5n }),
      ]);
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);

      await appClient.index.$post(withLogs([payment]));
      await run();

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
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS");
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay refund unsupported entity"), {
        level: "error",
        contexts: { refund: { account: payer, userOpHash: opHash, amount: "1000000" } },
      });
    });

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

    it("refunds a payment to a settlement that rotated after the hook while manteca still lists it", async () => {
      const rotated = parse(validation.Address, padHex("0xa75", { size: 20 }));
      const { account, receipt, operation, withdraws } = await payOnchain("block-pay-refund-rotated", recorded);
      const logs = withdraws.map(({ address, topics, data }) => ({ address, topics, data }));
      opHash = operation.args.userOpHash;
      mockOperation({ success: true, sender: account, logs });
      vi.mocked(publicClient.getTransactionReceipt).mockRestore();
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(withdraw);

      await appClient.index.$post(
        withLogs(
          logs.map(({ address, topics, data }) => ({
            topics,
            data,
            account: { address },
            transaction: { hash: receipt.transactionHash },
          })),
        ),
      );
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [rotated, settlement] });
      await run();

      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, account, 2_449_218n, "ARS");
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
    });

    it("refunds the sum of the payments to every listed argentina settlement", async () => {
      const rotated = parse(validation.Address, padHex("0xa76", { size: 20 }));
      const setRole = async (functionName: "grantRole" | "revokeRole") => {
        await anvilClient.waitForTransactionReceipt({
          hash: await anvilClient.writeContract({
            address: await publicClient.readContract({
              address: exaPluginAddress,
              abi: exaPluginAbi,
              functionName: "proposalManager",
            }),
            functionName,
            args: [keccak256(toHex("COLLECTOR_ROLE")), rotated],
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
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [rotated, settlement] });
      const { account, receipt, operation, withdraws } = await payOnchain("block-pay-refund-listed", recorded, [
        settlement,
        rotated,
      ]);
      const logs = withdraws.map(({ address, topics, data }) => ({ address, topics, data }));
      opHash = operation.args.userOpHash;
      mockOperation({ success: true, sender: account, logs });
      vi.mocked(publicClient.getTransactionReceipt).mockRestore();
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refund = { ...withdraw, amount: "4.898436" };
      const refundPayment = vi.spyOn(manteca, "refundPayment").mockResolvedValue(refund);

      await appClient.index.$post(
        withLogs(
          logs.map(({ address, topics, data }) => ({
            topics,
            data,
            account: { address },
            transaction: { hash: receipt.transactionHash },
          })),
        ),
      );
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
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, account, 4_898_436n, "ARS");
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

      await appClient.index.$post(withLogs([payment]));
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [rotated] });
      await run();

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

    it("reports a payment to another settlement that rotated before the check", async () => {
      const brazil = parse(validation.Address, padHex("0xb7a", { size: 20 }));
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement], CRYPTO_GLOBAL: [brazil] });
      mockReceipt([receiptLog({ receiver: brazil, owner: payer })]);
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

    it("reports an unknown settlement once while the refund fails", async () => {
      const blocked = new ServiceError("Manteca", 409, "operation blocked");
      const brazil = parse(validation.Address, padHex("0xb7a", { size: 20 }));
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement], CRYPTO_GLOBAL: [brazil] });
      mockReceipt([
        receiptLog({ receiver: settlement, owner: payer }),
        receiptLog({ receiver: brazil, owner: payer, assets: 5n }),
        receiptLog({ receiver: stranger, owner: payer, assets: 7n }),
      ]);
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

    it("refunds only the argentina settlement of a payment to two entities", async () => {
      const brazil = parse(validation.Address, padHex("0xb7a", { size: 20 }));
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement], CRYPTO_GLOBAL: [brazil] });
      mockReceipt([
        receiptLog({ receiver: settlement, owner: payer, assets: 2_449_218n }),
        receiptLog({ receiver: brazil, owner: payer, assets: 1_000_000n }),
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
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS");
      expect(topUp).toHaveBeenCalledExactlyOnceWith(opHash, 2_449_218n, "ARS");
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay refund unsupported entity"), {
        level: "error",
        contexts: { refund: { account: payer, userOpHash: opHash, amount: "1000000" } },
      });
    });

    it("ignores withdraws outside the settlements of a check without the argentina settlement", async () => {
      const brazil = parse(validation.Address, padHex("0xb7a", { size: 20 }));
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ CRYPTO_GLOBAL: [brazil] });
      mockReceipt([
        receiptLog({ receiver: brazil, owner: payer }),
        receiptLog({ receiver: stranger, owner: payer, assets: 5n }),
      ]);
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const refundPayment = vi.spyOn(manteca, "refundPayment");

      await appClient.index.$post(withLogs([withdrawLog({ receiver: brazil, owner: payer, hash })]));
      await run();

      expect(enqueue).toHaveBeenCalledExactlyOnceWith(
        {
          account: payer,
          code: recorded,
          expireAt: null,
          timestamp,
          withdraws: [{ receiver: brazil, assets: "2449218" }],
        },
        opHash,
        900_000,
      );
      expect(refundPayment).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay refund unsupported entity"), {
        level: "error",
        contexts: { refund: { account: payer, userOpHash: opHash, amount: "2449218" } },
      });
    });

    it("reports a payment to another entity without a refund", async () => {
      const brazil = parse(validation.Address, padHex("0xb7a", { size: 20 }));
      vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement], CRYPTO_GLOBAL: [brazil] });
      mockReceipt([receiptLog({ receiver: brazil, owner: payer })]);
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
        { account: payer, code: recorded, ...(expireAt && { expireAt, payment: summary }), timestamp },
        opHash,
        900_000,
      ]);
      expect(stored).toStrictEqual(expireAt && summary);
      expect(executePayment).toHaveBeenCalledExactlyOnceWith(recorded, opHash);
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS");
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
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, payer, 2_449_218n, "ARS");
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        tags: { userOpHash: opHash },
        level: "error",
        contexts: { payment: { account: payer, userOpHash: opHash, code: recorded } },
      });
      expect(core.captureException).not.toHaveBeenCalled();
    });

    it("executes a payment whose check fails to enqueue", async () => {
      const failure = new Error("redis down");
      enqueue.mockRejectedValueOnce(failure);
      vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(lock);
      vi.spyOn(persona, "getAccount").mockResolvedValue(basicAccount);
      const executePayment = vi.spyOn(manteca, "executePayment").mockResolvedValue(synthetic);

      const response = await appClient.index.$post(withLogs([payment]));

      expect(response.status).toBe(500);
      expect(executePayment).toHaveBeenCalledExactlyOnceWith(recorded, opHash);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(failure, {
        tags: { userOpHash: opHash },
        level: "error",
        contexts: { payment: { account: payer, userOpHash: opHash, code: recorded } },
      });
      expect(core.captureException).not.toHaveBeenCalled();
      await expect(checks.getJob(opHash)).resolves.toBeUndefined();
    });

    it.each([
      ["timestamp", { timestamp: Number.NaN }, undefined],
      ["lock expiry", { expireAt: "soon" }, undefined],
      ["refunded flag", { refunded: "1.5" as unknown as boolean }, "1.5"],
    ])("fails a check with an invalid %s", async (_, data, refunded) => {
      const done = finished(results, opHash);
      await pay.enqueue({ account: payer, code: recorded, timestamp, withdraws: [], ...data }, opHash, 0);

      await expect(done).rejects.toThrow("invalid job data");
      await vi.waitFor(() => expect(captureException).toHaveBeenCalledOnce());
      expect(captureException).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ name: "UnrecoverableError", message: "invalid job data" }),
        {
          level: "error",
          contexts: { refund: { account: payer, userOpHash: opHash, attempts: 1, refunded } },
          tags: { queue: "pay", userOpHash: opHash },
        },
      );
    });

    it("reports a check only once its attempts run out", async () => {
      const setScopeUser = await spyScopeSetUser();
      const error = new Error("pay lock valid");
      const job = { attemptsMade: attempts - 1, data: { account: payer }, id: opHash, name: "pay", opts: { attempts } };

      worker.queue.emit("failed", job as Job<Check>, error, "active");
      worker.queue.emit("failed", { ...job, attemptsMade: attempts } as Job<Check>, error, "active");

      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        level: "error",
        contexts: { refund: { account: payer, userOpHash: opHash, attempts } },
        tags: { queue: "pay", userOpHash: opHash },
      });
      expect(setScopeUser).toHaveBeenCalledExactlyOnceWith({ id: payer });
    });

    it("reports a failure outside a check", async () => {
      const setScopeUser = await spyScopeSetUser();
      const error = new Error("connection lost");

      worker.queue.emit("failed", undefined, error, "active");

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
        tags: { queue: "pay", userOpHash: undefined },
      });
      expect(setScopeUser).not.toHaveBeenCalled();
    });

    it("refunds a payment made onchain", async () => {
      const { account, receipt, operation, withdraw: log } = await payOnchain("block-pay-refund", recorded);
      opHash = operation.args.userOpHash;
      mockOperation({
        success: true,
        sender: account,
        logs: [{ address: log.address, topics: log.topics as [Hex, ...Hex[]], data: log.data }],
      });
      vi.mocked(publicClient.getTransactionReceipt).mockRestore();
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
          amount: "2449218",
          payment: summary,
          code: recorded,
          timestamp,
          withdraws: [{ receiver: settlement, assets: "2449218" }],
        },
        opHash,
        900_000,
      );
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith(opHash, account, 2_449_218n, "ARS");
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
          auth: authenticate(""),
          bridge: createBridge("bridge", "https://bridge.test"),
          database,
          manteca,
          panda: createPanda({ key: "panda", url: "https://panda.test" }),
          persona,
          pay,
          redis,
        }),
      ).pay[":userOpHash"].$get({ param: { userOpHash: opHash } }, { headers: { "test-credential-id": "block-pay" } });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(answer);
      await expect(checks.getJobState(opHash)).resolves.toBe("completed");
      expect(getRefund).toHaveBeenCalledExactlyOnceWith(opHash);
      expect(refundPayment).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(core.captureException).not.toHaveBeenCalled();
    });

    it("tops up the amount of the refund manteca holds", async () => {
      vi.spyOn(manteca, "getRefund").mockResolvedValue({ ...withdraw, amount: "1.5" });
      const topUp = vi.spyOn(manteca, "topUp").mockResolvedValue();
      const getSynthetic = vi.spyOn(manteca, "getSynthetic");
      const refundPayment = vi.spyOn(manteca, "refundPayment");

      const done = finished(results, opHash);
      await pay.enqueue({ account: payer, code: recorded, expireAt: null, refunded: true, timestamp }, opHash, 0);
      await done;

      expect(topUp).toHaveBeenCalledExactlyOnceWith(opHash, 1_500_000n, "ARS");
      await expect(checks.getJob(opHash)).resolves.toHaveProperty("data.toppedUp", true);
      expect(getSynthetic).not.toHaveBeenCalled();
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
          tags: { queue: "pay", userOpHash: opHash },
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
            tags: { queue: "pay", userOpHash: opHash },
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

    it("doesn't read the refund again once it was topped up", async () => {
      const getRefund = vi.spyOn(manteca, "getRefund");
      const topUp = vi.spyOn(manteca, "topUp");

      const done = finished(results, opHash);
      await pay.enqueue(
        { account: payer, code: recorded, expireAt: null, refunded: true, timestamp, toppedUp: true },
        opHash,
        0,
      );
      await done;

      expect(getRefund).not.toHaveBeenCalled();
      expect(topUp).not.toHaveBeenCalled();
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
      await job.promote();
      if (now !== undefined) vi.setSystemTime(now);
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

    function mockReceipt(logs: ReturnType<typeof receiptLog>[]) {
      operationLogs = logs;
      vi.spyOn(publicClient, "getTransactionReceipt").mockResolvedValue(
        transactionReceipt(hash, [...logs, operationLog({ sender: payer, nonce: recordedNonce, userOpHash: opHash })]),
      );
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
        return Promise.resolve(
          operation && {
            userOpHash: opHash,
            entryPoint: entryPoint06Address,
            sender: payer,
            nonce: numberToHex(recordedNonce),
            paymaster: zeroAddress,
            actualGasCost: "0x0",
            actualGasUsed: "0x0",
            reason: "",
            logs: operationLogs,
            ...operation,
          },
        );
      });
    }
  });
});

async function payOnchain(
  id: string,
  code: string,
  receivers: readonly Address[] = [settlement],
  bundled: { code: string; receivers: readonly Address[] }[] = [],
) {
  const payments = [{ code, receivers }, ...bundled];
  const total = payments.flatMap((payment) => payment.receivers);
  const owner = privateKeyToAccount(generatePrivateKey());
  const account = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.address), y: zeroHash });
  await database.insert(credentials).values({
    id,
    publicKey: new Uint8Array(hexToBytes(owner.address)),
    account,
    factory: exaAccountFactoryAddress,
  });
  await keeper.exaSend(
    { name: "create account", op: "exa.account" },
    {
      address: exaAccountFactoryAddress,
      abi: exaAccountFactoryAbi,
      functionName: "createAccount",
      args: [0n, [{ x: hexToBigInt(owner.address), y: 0n }]],
    },
  );
  await keeper.exaSend(
    { name: "mint usdc", op: "exa.usdc" },
    {
      address: usdcAddress,
      abi: parseAbi(["function mint(address to, uint256 amount)"]),
      functionName: "mint",
      args: [account, 3_000_000n * BigInt(total.length)],
    },
  );
  await keeper.exaSend(
    { name: "poke", op: "exa.poke" },
    { address: account, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
  );
  await anvilClient.setBalance({ address: account, value: 10n ** 18n });
  const userOperations = await Promise.all(
    payments.map(async (payment) => {
      const userOperation = {
        sender: account,
        nonce: await publicClient.readContract({
          address: entryPoint06Address,
          abi: entryPoint06Abi,
          functionName: "getNonce",
          args: [account, BigInt(encodeNonceKey(payment.code))],
        }),
        initCode: "0x",
        callData: encodeFunctionData({
          abi: upgradeableModularAccountAbi,
          functionName: "executeBatch",
          args: [
            payment.receivers.map((receiver) => ({
              target: marketUSDCAddress,
              value: 0n,
              data: encodeFunctionData({
                abi: marketAbi,
                functionName: "withdraw",
                args: [2_449_218n, receiver, account],
              }),
            })),
          ],
        }),
        callGasLimit: 1_000_000n * BigInt(payment.receivers.length),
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
            await owner.signMessage({
              message: {
                raw: getUserOperationHash({
                  chainId: chain.id,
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
  const receipt = await keeper.exaSend(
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
  const [operation] = operations;
  const withdraws = parseEventLogs({ abi: marketAbi, eventName: "Withdraw", logs: receipt.logs });
  const [withdraw] = withdraws;
  if (!operation || !withdraw) throw new Error("missing logs");
  expect(operations.map(({ args }) => args)).toMatchObject(
    userOperations.map(({ nonce }) => ({ sender: account, nonce, success: true })),
  );
  expect(withdraws.map(({ args }) => args)).toStrictEqual(
    total.map((receiver, index) => ({
      caller: account,
      receiver,
      owner: account,
      assets: 2_449_218n,
      shares: withdraws[index]?.args.shares,
    })),
  );
  return { account, receipt, operation, operations, withdraw, withdraws };
}

const read = (id: Hex) => database.query.transactions.findFirst({ where: eq(transactions.id, id) });
async function list(credentialId: string) {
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
  const response = await testClient(activity({ auth: authenticate(""), database })).index.$get(
    { query: { include: ["pay", "sent"] } },
    { headers: { "test-credential-id": credentialId } },
  );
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
  return appClient.index.$post(
    withLogs([
      {
        topics: log.topics as [Hex, ...Hex[]],
        data: log.data,
        account: { address: log.address },
        transaction: { hash: receipt.transactionHash },
      },
    ]),
  );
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
  header: {},
  json: {
    type: "GRAPHQL" as const,
    event: { data: { block: { number: 666, timestamp: Math.floor(Date.now() / 1000), logs: [] } } },
  },
};

const withdrawProposal = {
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

async function waitForSuccessfulProposalExecutions(expectedNonces: bigint[]) {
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
  await vi.waitUntil(() => expectedNonces.every((nonce) => successfulReceipts.has(nonce)), 26_666).catch(() => null);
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

const legacyFactory = getAddress("0x8D493AF799162Ac3f273e8918B2842447f702163");
const legacyFactoryPlugin = getAddress("0xBeE265c71EDdaEfa035b6966D8f744261E5dd182");
const legacyPlugins = [
  getAddress("0x2Bbaf52f13513CE325066D387c1dA1F260c26887"),
  getAddress("0x87aF7e4892e47a7De34dF689bA5f3bCccED3e5DE"),
] as const;

async function legacyManager() {
  if (!legacyProposalManagerAddress) throw new Error("missing legacy proposal manager");
  const manager = legacyProposalManagerAddress;
  const plugins = await Promise.all(
    factories.legacy.map((address) =>
      publicClient
        .readContract({ address, abi: exaAccountFactoryAbi, functionName: "EXA_PLUGIN" })
        .catch(() => zeroAddress),
    ),
  );
  const proposers = await Promise.all(
    plugins.map((plugin) =>
      publicClient.readContract({
        address: manager,
        abi: proposalManagerAbi,
        functionName: "hasRole",
        args: [keccak256(toHex("PROPOSER_ROLE")), plugin],
      }),
    ),
  );
  const index = proposers.indexOf(true);
  const [factory, plugin] = [factories.legacy[index], plugins[index]];
  if (!factory || !plugin) throw new Error("missing legacy plugin");
  return { factory, plugin, manager };
}

async function setProposalManager(plugin: Address, manager: Address) {
  const rotate = async (to: Address) =>
    anvilClient.waitForTransactionReceipt({
      hash: await anvilClient.writeContract({
        address: plugin,
        abi: exaPluginAbi,
        functionName: "setProposalManager",
        args: [to],
        account: null,
      }),
    });
  const previous = await publicClient.readContract({
    address: plugin,
    abi: exaPluginAbi,
    functionName: "proposalManager",
  });
  onTestFinished(async () => {
    await rotate(previous);
  });
  return rotate(manager);
}

function rotationPayload({ blockNumber, logs }: TransactionReceipt) {
  const payload = blockPayloadWith(
    logs.map(({ address, topics, data }) => ({ topics: topics as [Hex, ...Hex[]], data, account: { address } })),
  );
  payload.json.event.data.block.number = Number(blockNumber);
  return payload;
}

async function factoryEmitters(chainId = chain.id) {
  const client = chainId === chain.id ? publicClient : alchemyClient(alchemyChains.get(chainId) as Chain);
  const plugins = await Promise.all(
    [...factories.versions, ...factories.legacy].map((address) =>
      client.readContract({ address, abi: exaAccountFactoryAbi, functionName: "EXA_PLUGIN" }).catch(() => zeroAddress),
    ),
  ).then((found) => found.filter((plugin) => plugin !== zeroAddress));
  const managers = await Promise.all(
    plugins.map((address) =>
      client.readContract({ address, abi: exaPluginAbi, functionName: "proposalManager" }).catch(() => zeroAddress),
    ),
  ).then((found) => found.filter((manager) => manager !== zeroAddress));
  return { plugins, managers };
}

function created(network = chain.alchemyNetwork) {
  return vi
    .mocked(createWebhook)
    .mock.calls.map(([options]) => options)
    .filter((options) => options.network === network);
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

function blockPayloadWith(logs: { account: { address: Address }; data: Hex; topics: [Hex, ...Hex[]] }[]) {
  return {
    ...withdrawProposal,
    json: {
      ...withdrawProposal.json,
      event: {
        ...withdrawProposal.json.event,
        data: { ...withdrawProposal.json.event.data, block: { ...withdrawProposal.json.event.data.block, logs } },
      },
    },
  };
}

function recordSpans() {
  const ended: core.Span[] = [];
  const off = core.getClient()?.on("spanEnd", (span) => ended.push(span));
  return () => {
    off?.();
    return ended.map((span) => core.spanToJSON(span));
  };
}

function expectNotExecuted(
  spans: core.SpanJSON[],
  outcome: string,
  attributes: { "pay.code": string | undefined; "pay.userOpHash": Hex },
) {
  expect(spans.find(({ op }) => op === "pay.execute")).toMatchObject({
    status: "failed_precondition",
    data: expect.objectContaining({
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

function testHook(options: Parameters<typeof createBlockHook>[0]) {
  const hook = createBlockHook(options);
  onTestFinished(() => hook.close());
  return hook;
}
