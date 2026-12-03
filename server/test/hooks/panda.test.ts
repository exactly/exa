import sendPushNotificationMock from "../mocks/onesignal";
import "../mocks/panda";
import * as sardine from "../mocks/sardine";
import * as segment from "../mocks/segment";
import "../mocks/sentry";
import { enableTracing, failedTraces } from "../mocks/traceClient";
import "../mocks/wallet";

import { serve } from "@hono/node-server";
import {
  parseEnvelope,
  type Integration,
  type SerializedStreamedSpan,
  type SerializedStreamedSpanContainer,
} from "@sentry/core";
import {
  captureException,
  captureMessage,
  createTransport,
  getClient,
  getIsolationScope,
  httpServerSpansIntegration,
  NodeClient,
  nodeContextIntegration,
  requestDataIntegration,
  setContext,
  setCurrentClient,
  setTag,
  setUser,
  spanToJSON,
  startNewTrace,
  startSpan,
} from "@sentry/node";
import { serialize } from "@wagmi/core";
import { Queue, type Job } from "bullmq";
import { DrizzleQueryError, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { testClient } from "hono/testing";
import { once } from "node:events";
import { Mutex, TimeoutError } from "redis-semaphore";
import { v5 } from "uuid";
import {
  array,
  literal,
  looseObject,
  number,
  object,
  optional,
  parse,
  safeParse,
  string,
  union,
  ValiError,
  type StringIssue,
} from "valibot";
import {
  BaseError,
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  createPublicClient,
  createWalletClient,
  custom,
  decodeEventLog,
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeFunctionData,
  erc20Abi,
  getAbiItem,
  hexToBigInt,
  http,
  InternalRpcError,
  keccak256,
  multicall3Abi,
  padHex,
  parseEventLogs,
  toBytes,
  toFunctionSelector,
  toHex,
  zeroAddress,
  zeroHash,
  type Chain,
  type Hex,
  type TransactionReceipt,
  type WalletClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { moonbeamDev } from "viem/chains";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import deriveAddress from "@exactly/common/deriveAddress";
import chain, {
  alchemyChains,
  auditorAbi,
  auditorAddress,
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
  issuerCheckerPreviewerCode,
  marketAbi,
  marketUSDCAddress,
  marketWETHAddress,
  proposalManagerAbi,
  refunderAddress,
  upgradeableModularAccountAbi,
  usdcAddress,
  wethAddress,
} from "@exactly/common/generated/chain";
import MIN_BORROW_INTERVAL from "@exactly/common/MIN_BORROW_INTERVAL";
import ProposalType from "@exactly/common/ProposalType";
import { business } from "@exactly/common/tenants";
import { Address, type Hash } from "@exactly/common/validation";
import { MATURITY_INTERVAL } from "@exactly/lib";

import database, { cards, credentials, transactions } from "../../database";
import createPandaHook from "../../hooks/panda";
import t, { f } from "../../i18n";
import remember, { limit, key as liquidity } from "../../utils/liquidity";
import createOnesignal from "../../utils/onesignal";
import createPanda, * as Panda from "../../utils/panda";
import publicClient, { clients as readers } from "../../utils/publicClient";
import redis from "../../utils/redis";
import createSardine, { ramp, session } from "../../utils/sardine";
import createSegment from "../../utils/segment";
import ServiceError from "../../utils/ServiceError";
import traceClient, { type CallFrame } from "../../utils/traceClient";
import wallet from "../../utils/wallet";
import createHookQueue from "../../workers/hook/queue";
import createRefund from "../../workers/refund/queue";
import anvilClient from "../anvilClient";
import listen, { flush } from "../events";

import type { Job as Hook } from "../../workers/hook/job";
import type { Job as Refund } from "../../workers/refund/job";
import type { Event } from "@sentry/node";
import type { drizzle as Drizzle } from "drizzle-orm/node-postgres";
import type { AddressInfo } from "node:net";

const refundQueue = createRefund(redis);
const refund = { ...refundQueue, enqueue: vi.fn(refundQueue.enqueue) };
const webhookQueue = createHookQueue(redis);
const hookQueue = { ...webhookQueue, enqueue: vi.fn(webhookQueue.enqueue) };
const pandaConfig = { key: "panda", url: "https://panda.test" };
const panda = createPanda(pandaConfig);
const sardineConfig = { key: "sardine", url: "https://api.sardine.ai" };
const issuer = privateKeyToAccount(padHex("0x420"));
const owner = createWalletClient({ chain, transport: http(), account: privateKeyToAccount(generatePrivateKey()) });
const dependencies = {
  database,
  issuer,
  onesignal: createOnesignal('{"2f79a35c-8b11-4725-84d8-fc096f3f216e":"onesignal"}'),
  panda,
  redis,
  refund,
  sardine: createSardine(sardineConfig.key, sardineConfig.url),
  segment: createSegment("segment"),
  settler: owner.account,
  webhook: hookQueue,
  webhookKey: "stale,panda",
};
const pandaHook = createPandaHook(dependencies);
const app = pandaHook.app;

vi.mock("drizzle-orm/node-postgres", async (importOriginal) => {
  const original = await importOriginal<{ drizzle: typeof Drizzle }>();
  let instance: ReturnType<typeof original.drizzle> | undefined;
  return {
    ...original,
    drizzle: ((...args: Parameters<typeof original.drizzle>) =>
      (instance ??= original.drizzle(...args))) as typeof original.drizzle,
  };
});

let keeper: ReturnType<typeof wallet>;

const appClient = testClient(app);
const account = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.account.address), y: zeroHash });

beforeAll(async () => {
  keeper = wallet(privateKeyToAccount(padHex("0x69")));
  await Promise.all([
    pandaHook.ready,
    database.transaction(async (tx) => {
      await tx
        .insert(credentials)
        .values([{ id: "cred", publicKey: new Uint8Array(), account, factory: exaAccountFactoryAddress }]);
      await tx.insert(cards).values([{ id: "card", credentialId: "cred", tenant: "OP", lastFour: "1234" }]);
    }),
    anvilClient.setBalance({ address: owner.account.address, value: 10n ** 24n }),
  ]);
});

describe("validation", () => {
  it("fails with bad key", async () => {
    const response = await appClient.index.$post({ ...authorization, header: { signature: "bad" } });

    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe("unauthorized");
  });

  it("fails without signature", async () => {
    const response = await app.request("/", { method: "POST", body: JSON.stringify(authorization.json) });

    expect(response.status).toBe(400);
    await expect(response.text()).resolves.toBe("bad request");
  });

  it.each(["", ",", "panda,"])("never signs with an empty webhook key from %j", (webhookKey) => {
    expect(() => createPandaHook({ ...dependencies, webhookKey })).toThrow("panda webhooks");
  });
});

describe("card operations", () => {
  beforeAll(async () => {
    await keeper.exaSend(
      { name: "create account", op: "exa.account" },
      {
        address: exaAccountFactoryAddress,
        abi: exaAccountFactoryAbi,
        functionName: "createAccount",
        args: [0n, [{ x: hexToBigInt(owner.account.address), y: 0n }]],
      },
    );
  });

  describe("authorization", () => {
    describe("with collateral", () => {
      beforeAll(async () => {
        await keeper.exaSend(
          { name: "mint usdc", op: "tx.mint" },
          { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [account, 420_000_000n] },
        );
        await keeper.exaSend(
          { name: "poke", op: "exa.poke" },
          { address: account, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
        );
      });

      afterEach(() => redis.del(`mutex:card:{${account}}`));

      it("fails with InsufficientAccountLiquidity", async () => {
        const currentFunds = await publicClient.readContract({
          address: marketUSDCAddress,
          abi: marketAbi,
          functionName: "maxWithdraw",
          args: [account],
        });

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              spend: { ...authorization.json.body.spend, cardId: "card", amount: Number(currentFunds) / 1e4 + 100 },
            },
          },
        });

        expect(response.status).toBe(557);
        await expect(response.json()).resolves.toStrictEqual({
          code: "InsufficientAccountLiquidity",
          rejectionCode: "INSUFFICIENT_FUNDS",
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("fails when no issuer checker trusts the issuer", async () => {
        const hook = createPandaHook({ ...dependencies, issuer: privateKeyToAccount(generatePrivateKey()) });
        await hook.ready;

        const response = await testClient(hook.app).index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              spend: { ...authorization.json.body.spend, cardId: "card", amount: 70 },
            },
          },
        });

        expect(captureException).toHaveBeenCalledWith(
          expect.objectContaining({ name: "ContractFunctionExecutionError", functionName: "collectDebit" }),
          expect.objectContaining({ fingerprint: ["{{ default }}", toFunctionSelector("InvalidSignature()")] }),
        );
        expect(response.status).toBe(550);
        await expect(response.json()).resolves.toStrictEqual({ code: "tx reverted", rejectionCode: "UNKNOWN" });
      });

      it("does not resign when the network discovered no issuer checkers", async () => {
        const { readContract } = publicClient;
        const discover = vi.spyOn(publicClient, "readContract").mockImplementation(async (parameters) => {
          const result = await readContract(parameters);
          return parameters.functionName === "discover" ? { ...(result as object), issuerCheckers: [] } : result;
        });
        const hook = createPandaHook(dependencies);
        await hook.ready.finally(() => discover.mockRestore());
        const signIssuerOp = vi.mocked(Panda.signIssuerOp);
        const original = signIssuerOp.getMockImplementation()!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
        const impostor = privateKeyToAccount(padHex("0x421"));
        signIssuerOp.mockClear();
        signIssuerOp.mockImplementation((operation, _, verifyingContract, chainId) =>
          original(operation, impostor, verifyingContract, chainId),
        );

        try {
          const response = await testClient(hook.app).index.$post({
            ...authorization,
            json: {
              ...authorization.json,
              action: "created",
              body: {
                ...authorization.json.body,
                id: "no-checkers",
                spend: { ...authorization.json.body.spend, cardId: "card", amount: 71 },
              },
            },
          });

          expect(response.status).toBe(569);
        } finally {
          signIssuerOp.mockImplementation(original);
        }
        expect(
          signIssuerOp.mock.calls.filter((parameters) => parameters[3] === chain.id).map((parameters) => parameters[2]),
        ).toStrictEqual([undefined]);
        expect(captureException).not.toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ level: "warning" }),
        );
      });

      it("authorizes and collects with previous issuer inside its window", async () => {
        await rotate();
        const hook = createPandaHook(dependencies);
        await hook.ready;
        await database
          .insert(cards)
          .values([{ id: "previous", credentialId: "cred", tenant: "OP", lastFour: "4242", mode: 0 }]);

        const authorized = await testClient(hook.app).index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              spend: { ...authorization.json.body.spend, cardId: "card", amount: 70 },
            },
          },
        });
        const collected = await testClient(hook.app).index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: "previous",
              spend: { ...authorization.json.body.spend, cardId: "previous", amount: 63 },
            },
          },
        });
        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, "previous") });

        expect(authorized.status).toBe(200);
        expect(collected.status).toBe(200);
        expect(
          usdcToCollector(
            await publicClient.waitForTransactionReceipt({ hash: transaction?.hashes[0] as Hex, confirmations: 0 }),
          ),
        ).toBe(630_000n);
        await expect(
          publicClient.readContract({
            address: issuerCheckerAddress,
            abi: issuerCheckerAbi,
            functionName: "prevIssuer",
          }),
        ).resolves.toBe(issuer.address);
      });

      it("fails with previous issuer after its window", async () => {
        const timestamp = await rotate();
        const window = await publicClient.readContract({
          address: issuerCheckerAddress,
          abi: issuerCheckerAbi,
          functionName: "prevIssuerWindow",
        });
        const hook = createPandaHook(dependencies);
        await hook.ready;
        const authorizedAt = new Date().toISOString();
        vi.useFakeTimers({ now: Number(timestamp + window + 1n) * 1000, toFake: ["Date"] });
        onTestFinished(() => {
          vi.useRealTimers();
        });

        const response = await testClient(hook.app).index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              spend: { ...authorization.json.body.spend, authorizedAt, cardId: "card", amount: 71 },
            },
          },
        });

        expect(captureException).toHaveBeenCalledWith(
          expect.objectContaining({ name: "ContractFunctionExecutionError", functionName: "collectDebit" }),
          expect.objectContaining({ fingerprint: ["{{ default }}", toFunctionSelector("InvalidSignature()")] }),
        );
        expect(response.status).toBe(550);
        await expect(response.json()).resolves.toStrictEqual({ code: "tx reverted", rejectionCode: "UNKNOWN" });
      });

      it("trusts the previous issuer inside its window when the issuer changes after boot", async () => {
        const client = redis.duplicate();
        onTestFinished(async () => {
          await client.quit();
        });
        const duplicate = vi.spyOn(client, "duplicate");
        const hook = createPandaHook({ ...dependencies, redis: client });
        await hook.ready;
        const subscriber = duplicate.mock.results.at(-1)?.value as typeof redis;
        await rotate();
        const block = await publicClient.getBlockNumber({ cacheTime: 0 });
        const read = vi.spyOn(publicClient, "readContract");
        subscriber.emit(
          "message",
          "issuer",
          JSON.stringify({ address: issuerCheckerAddress, block: Number(block), chainId: chain.id }),
        );
        await vi.waitFor(() => {
          const settled = read.mock.settledResults.filter(
            (_, index) => read.mock.calls[index]?.[0].blockNumber === block,
          );
          expect(settled.filter(({ type }) => type === "fulfilled").length).toBeGreaterThanOrEqual(4);
        });
        const traceCall = vi.spyOn(traceClient, "traceCall");

        await testClient(hook.app).index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              spend: {
                ...authorization.json.body.spend,
                authorizedAt: new Date().toISOString(),
                cardId: "card",
                amount: 72,
              },
            },
          },
        });

        expect(
          traceCall.mock.calls.flatMap(([{ stateOverride }]) =>
            (stateOverride ?? []).flatMap((override) => ("code" in override ? [override.address] : [])),
          ),
        ).toContain(issuerCheckerAddress);
      });

      it("keeps the boot state of a checker when an older issuer change arrives late", async () => {
        const before = Number(await publicClient.getBlockNumber({ cacheTime: 0 }));
        const timestamp = await rotate();
        const hook = createPandaHook(dependencies);
        await hook.ready;
        const window = await publicClient.readContract({
          address: issuerCheckerAddress,
          abi: issuerCheckerAbi,
          functionName: "prevIssuerWindow",
        });
        const read = vi.spyOn(publicClient, "readContract");
        await redis.publish(
          "issuer",
          JSON.stringify({ address: issuerCheckerAddress, block: before, chainId: chain.id }),
        );
        await vi.waitFor(() => {
          const settled = read.mock.settledResults.filter(
            (_, index) => read.mock.calls[index]?.[0].blockNumber === BigInt(before),
          );
          expect(settled.length).toBeGreaterThanOrEqual(4);
          expect(settled.every(({ type }) => type === "fulfilled")).toBe(true);
        });
        const traceCall = vi.spyOn(traceClient, "traceCall");
        const authorizedAt = new Date().toISOString();
        vi.useFakeTimers({ now: Number(timestamp + window + 1n) * 1000, toFake: ["Date"] });
        onTestFinished(() => {
          vi.useRealTimers();
        });

        const response = await testClient(hook.app).index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              spend: { ...authorization.json.body.spend, authorizedAt, cardId: "card", amount: 72 },
            },
          },
        });

        expect(
          traceCall.mock.calls.flatMap(([{ stateOverride }]) =>
            (stateOverride ?? []).flatMap((override) => ("code" in override ? [override.address] : [])),
          ),
        ).not.toContain(issuerCheckerAddress);
        expect(response.status).toBe(550);
      });

      it("reads the latest block when the block of an issuer change can't be read", async () => {
        const client = redis.duplicate();
        onTestFinished(async () => {
          await client.quit();
        });
        const duplicate = vi.spyOn(client, "duplicate");
        const hook = createPandaHook({ ...dependencies, redis: client });
        await hook.ready;
        const subscriber = duplicate.mock.results.at(-1)?.value as typeof redis;
        const timestamp = await rotate();
        const block = await publicClient.getBlockNumber({ cacheTime: 0 });
        const window = await publicClient.readContract({
          address: issuerCheckerAddress,
          abi: issuerCheckerAbi,
          functionName: "prevIssuerWindow",
        });
        const { readContract } = publicClient;
        const read = vi
          .spyOn(publicClient, "readContract")
          .mockImplementation((parameters) =>
            parameters.blockNumber === block ? Promise.reject(new Error("pruned")) : readContract(parameters),
          );
        await anvilClient.mine({ blocks: 1 });

        subscriber.emit(
          "message",
          "issuer",
          JSON.stringify({ address: issuerCheckerAddress, block: Number(block), chainId: chain.id }),
        );

        await vi.waitFor(
          () => {
            const settled = read.mock.settledResults.filter((_, index) => {
              const at = read.mock.calls[index]?.[0].blockNumber;
              return at !== undefined && at > block;
            });
            expect(settled.filter(({ type }) => type === "fulfilled").length).toBeGreaterThanOrEqual(4);
          },
          { timeout: 15_000, interval: 100 },
        );
        read.mockRestore();
        const traceCall = vi.spyOn(traceClient, "traceCall");
        const authorizedAt = new Date().toISOString();
        vi.useFakeTimers({ now: Number(timestamp + window + 1n) * 1000, toFake: ["Date"] });
        onTestFinished(() => {
          vi.useRealTimers();
        });
        const response = await testClient(hook.app).index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              spend: { ...authorization.json.body.spend, authorizedAt, cardId: "card", amount: 72 },
            },
          },
        });

        expect(
          traceCall.mock.calls.flatMap(([{ stateOverride }]) =>
            (stateOverride ?? []).flatMap((override) => ("code" in override ? [override.address] : [])),
          ),
        ).not.toContain(issuerCheckerAddress);
        expect(response.status).toBe(550);
      });

      it("reports an issuer change whose block the node never reaches", async () => {
        const client = redis.duplicate();
        onTestFinished(async () => {
          await client.quit();
        });
        const duplicate = vi.spyOn(client, "duplicate");
        const hook = createPandaHook({ ...dependencies, redis: client });
        await hook.ready;
        const subscriber = duplicate.mock.results.at(-1)?.value as typeof redis;
        const block = await publicClient.getBlockNumber({ cacheTime: 0 });
        const read = vi.spyOn(publicClient, "readContract");

        subscriber.emit(
          "message",
          "issuer",
          JSON.stringify({ address: issuerCheckerAddress, block: Number(block) + 1000, chainId: chain.id }),
        );

        await vi.waitFor(
          () =>
            expect(captureException).toHaveBeenCalledWith(
              expect.objectContaining({ message: "issuer change ahead of node" }),
              { level: "error" },
            ),
          { timeout: 30_000, interval: 100 },
        );
        expect(
          read.mock.settledResults.filter(
            ({ type }, index) => type === "fulfilled" && (read.mock.calls[index]?.[0].blockNumber ?? 0n) >= block,
          ),
        ).toHaveLength(0);
      });

      it("stops reading the latest block of an issuer change after 30 seconds", async () => {
        const client = redis.duplicate();
        onTestFinished(async () => {
          await client.quit();
        });
        const duplicate = vi.spyOn(client, "duplicate");
        const hook = createPandaHook({ ...dependencies, redis: client });
        await hook.ready;
        const subscriber = duplicate.mock.results.at(-1)?.value as typeof redis;
        const block = await publicClient.getBlockNumber({ cacheTime: 0 });
        vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
        onTestFinished(() => {
          vi.useRealTimers();
        });
        const head = vi.spyOn(publicClient, "getBlockNumber").mockImplementation(() => {
          vi.setSystemTime(Date.now() + 31_000);
          return Promise.resolve(block);
        });

        subscriber.emit(
          "message",
          "issuer",
          JSON.stringify({ address: issuerCheckerAddress, block: Number(block) + 1000, chainId: chain.id }),
        );

        await vi.waitFor(
          () =>
            expect(captureException).toHaveBeenCalledWith(
              expect.objectContaining({ message: "issuer change ahead of node" }),
              { level: "error" },
            ),
          { timeout: 15_000, interval: 100 },
        );
        expect(head).toHaveBeenCalledExactlyOnceWith({ cacheTime: 0 });
      });

      it("reports a failed read of the checkers when the issuer subscription reconnects", async () => {
        const client = redis.duplicate();
        onTestFinished(async () => {
          await client.quit();
        });
        const duplicate = vi.spyOn(client, "duplicate");
        const hook = createPandaHook({ ...dependencies, redis: client });
        await hook.ready;
        const subscriber = duplicate.mock.results.at(-1)?.value as typeof redis;
        const failure = new Error("node down");
        vi.spyOn(publicClient, "getBlockNumber").mockRejectedValue(failure);

        subscriber.disconnect(true);

        await vi.waitFor(() => expect(captureException).toHaveBeenCalledWith(failure, { level: "error" }), {
          timeout: 15_000,
          interval: 100,
        });
      });

      it("reads every checker again when the issuer subscription reconnects", async () => {
        const client = redis.duplicate();
        onTestFinished(async () => {
          await client.quit();
        });
        const duplicate = vi.spyOn(client, "duplicate");
        const hook = createPandaHook({ ...dependencies, redis: client });
        await hook.ready;
        const subscriber = duplicate.mock.results.at(-1)?.value as typeof redis;
        const timestamp = await rotate();
        const block = await publicClient.getBlockNumber({ cacheTime: 0 });
        const window = await publicClient.readContract({
          address: issuerCheckerAddress,
          abi: issuerCheckerAbi,
          functionName: "prevIssuerWindow",
        });
        const failure = new Error("block not found");
        const { readContract } = publicClient;
        let rejected = false;
        const read = vi.spyOn(publicClient, "readContract").mockImplementation(((
          parameters: Parameters<typeof readContract>[0],
        ) => {
          if (rejected || parameters.address !== issuerCheckerAddress || (parameters.blockNumber ?? 0n) < block) {
            return readContract(parameters);
          }
          rejected = true;
          return Promise.reject(failure);
        }) as typeof readContract);

        subscriber.disconnect(true);

        await vi.waitFor(
          () => {
            const settled = read.mock.settledResults.filter((_, index) => {
              const parameters = read.mock.calls[index]?.[0];
              return parameters?.address === issuerCheckerAddress && (parameters.blockNumber ?? 0n) >= block;
            });
            expect(settled.filter(({ type }) => type === "rejected")).toHaveLength(1);
            expect(settled.filter(({ type }) => type === "fulfilled").length).toBeGreaterThanOrEqual(7);
          },
          { timeout: 15_000, interval: 100 },
        );
        expect(captureException).not.toHaveBeenCalledWith(failure, expect.anything());
        const traceCall = vi.spyOn(traceClient, "traceCall");
        const authorizedAt = new Date().toISOString();
        vi.useFakeTimers({ now: Number(timestamp + window + 1n) * 1000, toFake: ["Date"] });
        onTestFinished(() => {
          vi.useRealTimers();
        });
        const response = await testClient(hook.app).index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              spend: { ...authorization.json.body.spend, authorizedAt, cardId: "card", amount: 72 },
            },
          },
        });

        expect(
          traceCall.mock.calls.flatMap(([{ stateOverride }]) =>
            (stateOverride ?? []).flatMap((override) => ("code" in override ? [override.address] : [])),
          ),
        ).not.toContain(issuerCheckerAddress);
        expect(response.status).toBe(550);
      });

      it("closes the issuer subscriber when its redis client ends", async () => {
        const client = redis.duplicate();
        const duplicate = vi.spyOn(client, "duplicate");
        const hook = createPandaHook({ ...dependencies, redis: client });
        await hook.ready;
        const subscriber = duplicate.mock.results.at(-1)?.value as typeof redis;

        await client.quit();

        await vi.waitUntil(() => subscriber.status === "end");
        expect(subscriber.status).toBe("end");
        expect(captureException).not.toHaveBeenCalled();
      });

      it("stops trusting the previous issuer after its window when the issuer changes after boot", async () => {
        const hook = createPandaHook(dependencies);
        await hook.ready;
        const before = Number(await publicClient.getBlockNumber({ cacheTime: 0 }));
        const timestamp = await rotate();
        const block = Number(await publicClient.getBlockNumber({ cacheTime: 0 }));
        const window = await publicClient.readContract({
          address: issuerCheckerAddress,
          abi: issuerCheckerAbi,
          functionName: "prevIssuerWindow",
        });
        const read = vi.spyOn(publicClient, "readContract");
        const reread = async (address: Hex, at: number) => {
          await redis.publish("issuer", JSON.stringify({ address, block: at, chainId: chain.id }));
          await vi.waitFor(() => {
            const settled = read.mock.settledResults.filter(
              (_, index) => read.mock.calls[index]?.[0].blockNumber === BigInt(at),
            );
            expect(settled.length).toBeGreaterThanOrEqual(4);
            expect(settled.every(({ type }) => type === "fulfilled")).toBe(true);
          });
        };
        await redis.publish("issuer", "{}");
        await redis.publish("issuer", JSON.stringify({ address: issuerCheckerAddress, block, chainId: 1 }));
        await redis.publish("issuer", JSON.stringify({ address: zeroAddress, block, chainId: chain.id }));
        await reread(issuerCheckerAddress, block);
        await reread(issuerCheckerAddress, before);
        const traceCall = vi.spyOn(traceClient, "traceCall");
        const authorizedAt = new Date().toISOString();
        vi.useFakeTimers({ now: Number(timestamp + window + 1n) * 1000, toFake: ["Date"] });
        onTestFinished(() => {
          vi.useRealTimers();
        });

        const response = await testClient(hook.app).index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              spend: { ...authorization.json.body.spend, authorizedAt, cardId: "card", amount: 72 },
            },
          },
        });

        expect(captureException).toHaveBeenCalledWith(expect.any(ValiError), { level: "error" });
        expect(
          traceCall.mock.calls.flatMap(([{ stateOverride }]) =>
            (stateOverride ?? []).flatMap((override) => ("code" in override ? [override.address] : [])),
          ),
        ).not.toContain(issuerCheckerAddress);
        expect(response.status).toBe(550);
      });

      it("fails with replay", async () => {
        vi.spyOn(traceClient, "traceCall").mockResolvedValue({
          ...callFrame,
          output: encodeErrorResult({ abi: issuerCheckerAbi, errorName: "Replay" }),
        });

        await database
          .insert(cards)
          .values([{ id: "replay", credentialId: "cred", tenant: "OP", lastFour: "2222", mode: 4 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: { ...authorization.json.body, spend: { ...authorization.json.body.spend, cardId: "replay" } },
          },
        });

        expect(response.status).toBe(558);
        await expect(response.json()).resolves.toStrictEqual({
          code: "Replay",
          rejectionCode: "UNKNOWN",
        });
        expect(captureException).toHaveBeenCalledWith(
          expect.objectContaining({ message: "Replay" }),
          expect.objectContaining({ level: "error", tags: { unhandled: true } }),
        );
      });

      const call = { functionName: "collectDebit", args: [9_000_000n, expect.any(BigInt), expect.any(String)] };
      const unhandled = { level: "error", tags: { unhandled: true } };
      const expired = encodeErrorResult({ abi: issuerCheckerAbi, errorName: "Expired" });
      const reverted = 'The contract function "collectDebit" reverted.';

      it.each([
        {
          code: "InsufficientAccountLiquidity",
          status: 557,
          rejectionCode: "INSUFFICIENT_FUNDS",
          output: encodeErrorResult({ abi: auditorAbi, errorName: "InsufficientAccountLiquidity" }),
          reports: () => [],
          stored: true,
          tracked: [reverted, "panda-error"],
        },
        {
          code: "InsufficientAccountLiquidity",
          status: 557,
          rejectionCode: "INSUFFICIENT_FUNDS",
          output: encodeErrorResult({ abi: proposalManagerAbi, errorName: "InsufficientLiquidity" }),
          reports: () => [],
          stored: true,
          tracked: [reverted, "panda-error"],
        },
        {
          code: "Replay",
          status: 558,
          rejectionCode: "UNKNOWN",
          output: encodeErrorResult({ abi: issuerCheckerAbi, errorName: "Replay" }),
          reports: () => [[new Error("Replay"), unhandled]],
          stored: false,
          tracked: [reverted, "panda-error"],
        },
        {
          code: "tx reverted",
          status: 550,
          rejectionCode: "UNKNOWN",
          output: expired,
          reports: () => [
            [
              expect.objectContaining({ name: "ContractFunctionExecutionError" }),
              {
                contexts: { tx: { call, trace: { ...callFrame, output: expired } } },
                fingerprint: ["{{ default }}", "Expired"],
              },
            ],
            [new Error("tx reverted"), unhandled],
          ],
          stored: false,
          tracked: [reverted],
        },
        {
          code: "bad collection",
          status: 551,
          rejectionCode: "UNKNOWN",
          reports: () => [
            [
              new Error("bad collection"),
              {
                level: "warning",
                fingerprint: ["{{ default }}", "bad collection"],
                contexts: { tx: { call, trace: { ...callFrame, output: undefined } } },
              },
            ],
            [new Error("bad collection"), unhandled],
          ],
          stored: true,
          tracked: ["panda-error"],
        },
        {
          code: "unexpected error",
          status: 569,
          rejectionCode: "UNKNOWN",
          failure: new Error("trace down"),
          reports: () => [
            [new Error("trace down"), { level: "warning", tags: { chainId: chain.id } }],
            [new Error("network failure")],
            [new Error("unexpected error"), unhandled],
          ],
          stored: true,
          tracked: ["panda-error"],
        },
      ])(
        "declines $code with $status",
        async ({ code, status, rejectionCode, output, failure, reports, stored, tracked }) => {
          const id = crypto.randomUUID();
          const trace = vi.spyOn(traceClient, "traceCall");
          if (failure) trace.mockRejectedValueOnce(failure);
          else trace.mockResolvedValueOnce({ ...callFrame, output });

          const response = await appClient.index.$post({
            ...authorization,
            json: {
              ...authorization.json,
              body: { ...authorization.json.body, id, spend: { ...authorization.json.body.spend, cardId: "card" } },
            },
          });

          expect(response.status).toBe(status);
          await expect(response.json()).resolves.toStrictEqual({ code, rejectionCode });
          expect(vi.mocked(captureException).mock.calls).toStrictEqual(reports());
          expect(segment.track.mock.calls).toStrictEqual(
            tracked.map((declinedReason) => [
              {
                userId: account,
                event: "AuthorizationRejected",
                properties: {
                  cardId: "card",
                  cardMode: 0,
                  source: null,
                  usdAmount: authorization.json.body.spend.amount / 100,
                  declinedReason,
                  merchant: {
                    name: authorization.json.body.spend.merchantName,
                    category: authorization.json.body.spend.merchantCategory,
                    city: authorization.json.body.spend.merchantCity,
                    country: authorization.json.body.spend.merchantCountry,
                  },
                },
              },
            ]),
          );
          await expect(held(account)).resolves.toBe(false);
          const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, id) });
          expect(transaction ? [transaction.payload] : []).toMatchObject(
            stored
              ? [{ type: "panda", bodies: [{ status: "declined", body: { spend: { declinedReason: code } } }] }]
              : [],
          );
        },
      );

      it("fails with card not found", async () => {
        const spans: ReturnType<typeof spanToJSON>[] = [];
        const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
        onTestFinished(() => off?.());
        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: { ...authorization.json.body, spend: { ...authorization.json.body.spend, cardId: "rc-missing" } },
          },
        });

        expect(response.status).toBe(404);
        await expect(response.json()).resolves.toStrictEqual({
          code: "card not found",
          rejectionCode: "UNKNOWN",
        });
        const span = spans.find(({ name }) => name === "panda.tx.requested");
        expect(span).toMatchObject({
          status: "error",
          attributes: expect.objectContaining({ "sentry.status.message": "not_found" }) as unknown,
        });
        expect(span?.attributes).not.toHaveProperty("http.response.status_code");
      });

      it("fails with frozen card", async () => {
        const cardId = "rc-frozen";
        const transactionId = crypto.randomUUID();
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "0001", status: "FROZEN" }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              id: transactionId,
              spend: { ...authorization.json.body.spend, cardId },
            },
          },
        });

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toStrictEqual({
          code: "frozen card",
          rejectionCode: "NOT_PERMITTED",
        });
        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, transactionId) });
        expect(transaction).toMatchObject({
          payload: {
            type: "panda",
            bodies: [{ action: "requested", status: "declined", body: { spend: { declinedReason: "frozenCard" } } }],
          },
        });
        expect(transaction).not.toHaveProperty("payload.bodies[0].reason");
        expect(segment.track).toHaveBeenCalledExactlyOnceWith({
          userId: account,
          event: "AuthorizationRejected",
          properties: {
            cardId,
            cardMode: 0,
            source: null,
            usdAmount: 9,
            declinedReason: "frozen-card",
            merchant: { name: "99999", category: "food", city: "buenos aires", country: "AR" },
          },
        });
      });

      it("fails with inactive card", async () => {
        const cardId = "rc-deleted";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "0002", status: "DELETED" }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: { ...authorization.json.body, spend: { ...authorization.json.body.spend, cardId } },
          },
        });

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toStrictEqual({
          code: "card not active",
          rejectionCode: "NOT_PERMITTED",
        });
      });

      it("fails with bad panda", async () => {
        const response = await appClient.index.$post({
          ...authorization,
          json: {} as unknown as typeof authorization.json,
        });

        expect(response.status).not.toBe(200);
        expect(captureException).toHaveBeenCalledWith(new Error("bad panda"), expect.anything());
      });

      it("authorizes credit", async () => {
        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: { ...authorization.json.body, spend: { ...authorization.json.body.spend, cardId: "card" } },
          },
        });

        expect(response.status).toBe(200);
      });

      it("authorizes physical cards", async () => {
        const span = spyRiskSpan();
        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              spend: { ...authorization.json.body.spend, cardId: "card", cardType: "physical" },
            },
          },
        });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(sardine.risk).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ customerId: "cred", card: { id: "card", isVirtual: false } }),
        );
        await expect(span).resolves.toStrictEqual([
          "tx.risk.authorization",
          { "exa.level": "low", "exa.score": undefined, "exa.status": "Success", "exa.aml": "low" },
        ]);
        expect(segment.track).toHaveBeenCalledExactlyOnceWith({
          userId: account,
          event: "TransactionAuthorized",
          properties: {
            type: "panda",
            cardId: "card",
            cardMode: 0,
            source: null,
            usdAmount: 9,
            merchant: { name: "99999", category: "food", city: "buenos aires", country: "AR" },
          },
        });
        expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("authorizes debit", async () => {
        await database
          .insert(cards)
          .values([{ id: "debit", credentialId: "cred", tenant: "OP", lastFour: "5678", mode: 0 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: { ...authorization.json.body, spend: { ...authorization.json.body.spend, cardId: "debit" } },
          },
        });

        expect(response.status).toBe(200);
        expect(segment.track).toHaveBeenCalledExactlyOnceWith({
          userId: account,
          event: "TransactionAuthorized",
          properties: {
            type: "panda",
            cardId: "debit",
            cardMode: 0,
            source: null,
            usdAmount: 9,
            merchant: { name: "99999", category: "food", city: "buenos aires", country: "AR" },
          },
        });
      });

      it("declines when the authorized mode is not stored", async () => {
        const cardId = "mode-write";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "5678", mode: 0 }]);
        const error = new Error("redis down");
        vi.spyOn(redis, "set").mockRejectedValueOnce(error);
        const track = vi.spyOn(segment, "track");

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
          },
        });

        expect(response.status).toBe(569);
        await expect(response.json()).resolves.toStrictEqual({ code: "unexpected error", rejectionCode: "UNKNOWN" });
        expect(captureException).toHaveBeenCalledWith(error);
        expect(track).not.toHaveBeenCalledWith(expect.objectContaining({ event: "TransactionAuthorized" }));
        await expect(redis.get(`mode:${cardId}`)).resolves.toBeNull();
      });

      it("declines when the authorized mode is not stored in time", async () => {
        const cardId = "mode-slow";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "5678", mode: 0 }]);
        vi.spyOn(redis, "set").mockReturnValueOnce(new Promise<never>(() => undefined));
        const track = vi.spyOn(segment, "track");

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
          },
        });

        expect(response.status).toBe(569);
        await expect(response.json()).resolves.toStrictEqual({ code: "unexpected error", rejectionCode: "UNKNOWN" });
        expect(captureException).toHaveBeenCalledWith(new Error("mode write timeout"));
        expect(track).not.toHaveBeenCalledWith(expect.objectContaining({ event: "TransactionAuthorized" }));
        await expect(redis.get(`mode:${cardId}`)).resolves.toBeNull();
      });

      it("authorizes debit when risk assessment times out", async () => {
        const error = new Error("timeout");
        error.name = "TimeoutError";
        vi.spyOn(sardine, "risk").mockRejectedValueOnce(error);
        const span = spyRiskSpan();
        await database
          .insert(cards)
          .values([{ id: "risk-timeout", credentialId: "cred", tenant: "OP", lastFour: "5678", mode: 0 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: { ...authorization.json.body, spend: { ...authorization.json.body.spend, cardId: "risk-timeout" } },
          },
        });
        expect(captureException).toHaveBeenCalledWith(
          expect.objectContaining({ message: "timeout", name: "TimeoutError" }),
          expect.anything(),
        );
        await expect(span).resolves.toStrictEqual([
          "tx.risk.authorization",
          { "exa.level": "unknown", "exa.score": 0, "exa.status": "timeout", "exa.aml": undefined },
        ]);
        expect(response.status).toBe(200);
      });

      it("authorizes debit when risk assessment fails", async () => {
        const error = new Error("risk failed");
        vi.spyOn(sardine, "risk").mockRejectedValueOnce(error);
        const span = spyRiskSpan();
        await database
          .insert(cards)
          .values([{ id: "risk-failed", credentialId: "cred", tenant: "OP", lastFour: "5678", mode: 0 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: { ...authorization.json.body, spend: { ...authorization.json.body.spend, cardId: "risk-failed" } },
          },
        });

        expect(captureException).toHaveBeenCalledWith(error, { level: "error" });
        await expect(span).resolves.toStrictEqual([
          "tx.risk.authorization",
          { "exa.level": "unknown", "exa.score": 0, "exa.status": "error", "exa.aml": undefined },
        ]);
        expect(response.status).toBe(200);
      });

      it("authorizes debit without waiting for risk assessment", async () => {
        const { promise, resolve } = Promise.withResolvers<Awaited<ReturnType<typeof sardine.risk>>>();
        vi.spyOn(sardine, "risk").mockReturnValueOnce(promise);
        const span = spyRiskSpan();
        await database
          .insert(cards)
          .values([{ id: "risk-pending", credentialId: "cred", tenant: "OP", lastFour: "5678", mode: 0 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              spend: {
                ...authorization.json.body.spend,
                cardId: "risk-pending",
                authorizationMethod: "Normal presentment",
              },
            },
          },
        });
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(sardine.risk).toHaveBeenCalledWith(
          expect.objectContaining({
            card: { id: "risk-pending", isVirtual: true },
            customString: { authorizationMethod: "Normal presentment" },
          }),
        );
        resolve({ sessionKey: "risk-pending", level: "low", status: "Success", amlLevel: "low" });
        await expect(span).resolves.toStrictEqual([
          "tx.risk.authorization",
          { "exa.level": "low", "exa.score": undefined, "exa.status": "Success", "exa.aml": "low" },
        ]);
      });

      it("scores authorization with terminal, entry info and authentication", async () => {
        const span = spyRiskSpan();
        await database
          .insert(cards)
          .values([{ id: "risk-entry", credentialId: "cred", tenant: "OP", lastFour: "5678", mode: 0 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              spend: {
                ...authorization.json.body.spend,
                cardId: "risk-entry",
                authorizationMethod: "59",
                tokenizedSource: "ApplePay",
                threeDSecure: true,
                iso8583: { de41: "T1" },
              },
            },
          },
        });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        await expect(span).resolves.toStrictEqual([
          "tx.risk.authorization",
          { "exa.level": "low", "exa.score": undefined, "exa.status": "Success", "exa.aml": "low" },
        ]);
        expect(sardine.risk.mock.calls.filter(([{ card }]) => card?.id === "risk-entry")).toStrictEqual([
          [
            {
              sessionKey: authorization.json.body.id,
              customerId: "cred",
              transaction: {
                id: authorization.json.body.id,
                currencyCode: "USD",
                amount: 9,
                originalCurrencyCode: "USD",
                originalAmount: 9,
                type: "purchase",
                merchant: {
                  mcc: authorization.json.body.spend.merchantCategoryCode,
                  name: authorization.json.body.spend.merchantName,
                  id: authorization.json.body.spend.merchantId,
                  mccDescription: authorization.json.body.spend.merchantCategory,
                },
                address: {
                  countryCode: authorization.json.body.spend.merchantCountry,
                  city: authorization.json.body.spend.merchantCity,
                },
                status: "pending",
                terminal: { type: "electronic_commerce", operator: "customer_operated", id: "T1" },
                entryInfo: { card: "card_not_present", cardHolder: "ecommerce", pan: "apple_pay" },
                authentication: { method: "3ds" },
              },
              card: { id: "risk-entry", isVirtual: true },
              customString: { authorizationMethod: "59" },
            },
          ],
        ]);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("caps merchant category and omits missing city", async () => {
        const span = spyRiskSpan();
        await database
          .insert(cards)
          .values([{ id: "risk-merchant", credentialId: "cred", tenant: "OP", lastFour: "5679", mode: 0 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              spend: {
                ...authorization.json.body.spend,
                cardId: "risk-merchant",
                merchantCategory: "m".repeat(120),
                merchantCity: null,
              },
            },
          },
        });

        expect(response.status).toBe(200);
        await expect(span).resolves.toStrictEqual([
          "tx.risk.authorization",
          { "exa.level": "low", "exa.score": undefined, "exa.status": "Success", "exa.aml": "low" },
        ]);
        expect(
          sardine.risk.mock.calls
            .filter(([{ card }]) => card?.id === "risk-merchant")
            .map(([{ transaction }]) => [transaction.merchant, transaction.address]),
        ).toStrictEqual([
          [
            {
              mcc: authorization.json.body.spend.merchantCategoryCode,
              name: authorization.json.body.spend.merchantName,
              id: authorization.json.body.spend.merchantId,
              mccDescription: "m".repeat(100),
            },
            { countryCode: authorization.json.body.spend.merchantCountry },
          ],
        ]);
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each<[Record<string, unknown>, Record<string, unknown>]>([
        [
          { authorizationMethod: "E-commerce request through public network" },
          {
            terminal: { type: "electronic_commerce", operator: "customer_operated" },
            entryInfo: { pan: "unspecified", card: "card_not_present", cardHolder: "ecommerce" },
          },
        ],
        [
          { authorizationMethod: "59" },
          {
            terminal: { type: "electronic_commerce", operator: "customer_operated" },
            entryInfo: { pan: "unspecified", card: "card_not_present", cardHolder: "ecommerce" },
          },
        ],
        [
          { authorizationMethod: "Mail/telephone order" },
          {
            terminal: { type: "moto", operator: "unspecified" }, // cspell:ignore moto
            entryInfo: { pan: "unspecified", card: "card_not_present", cardHolder: "customer_not_present" },
          },
        ],
        [
          { authorizationMethod: "08" },
          {
            terminal: { type: "moto", operator: "unspecified" }, // cspell:ignore moto
            entryInfo: { pan: "unspecified", card: "card_not_present", cardHolder: "customer_not_present" },
          },
        ],
        [
          { authorizationMethod: "Customer not present" },
          { entryInfo: { pan: "unspecified", card: "card_not_present", cardHolder: "customer_not_present" } },
        ],
        [
          { authorizationMethod: "01" },
          { entryInfo: { pan: "unspecified", card: "card_not_present", cardHolder: "customer_not_present" } },
        ],
        [
          { authorizationMethod: "Customer present, card not present" },
          { entryInfo: { pan: "unspecified", card: "card_not_present", cardHolder: "customer_present" } },
        ],
        [
          { authorizationMethod: "05" },
          { entryInfo: { pan: "unspecified", card: "card_not_present", cardHolder: "customer_present" } },
        ],
        [
          { authorizationMethod: "Unattended terminal - card can be retained" },
          { terminal: { type: "self_service", operator: "customer_operated" } },
        ],
        [{ authorizationMethod: "02" }, { terminal: { type: "self_service", operator: "customer_operated" } }],
        [
          { authorizationMethod: "Unattended terminal - card cannot be retained" },
          { terminal: { type: "self_service", operator: "customer_operated" } },
        ],
        [{ authorizationMethod: "27" }, { terminal: { type: "self_service", operator: "customer_operated" } }],
        [
          { authorizationMethod: "Electronic Cash Register interface" },
          { terminal: { type: "ecr", operator: "unspecified" } },
        ],
        [{ authorizationMethod: "04" }, { terminal: { type: "ecr", operator: "unspecified" } }],
        [
          { authorizationMethod: "Public utility terminal" },
          { terminal: { type: "public_utility", operator: "unspecified" } },
        ],
        [{ authorizationMethod: "14" }, { terminal: { type: "public_utility", operator: "unspecified" } }],
        [
          { authorizationMethod: "Customer's terminal" },
          { terminal: { type: "home_terminal", operator: "customer_operated" } },
        ],
        [{ authorizationMethod: "15" }, { terminal: { type: "home_terminal", operator: "customer_operated" } }],
        [
          { authorizationMethod: "Administrative terminal" },
          { terminal: { type: "administrative_terminal", operator: "administrative" } },
        ],
        [{ authorizationMethod: "16" }, { terminal: { type: "administrative_terminal", operator: "administrative" } }],
        [
          { authorizationMethod: "Pre-authorized request" },
          {
            entryInfo: { pan: "unspecified", card: "pre_authorized_purchase", cardHolder: "pre_authorized_purchase" },
          },
        ],
        [
          { authorizationMethod: "06" },
          {
            entryInfo: { pan: "unspecified", card: "pre_authorized_purchase", cardHolder: "pre_authorized_purchase" },
          },
        ],
        [
          {
            authorizationMethod:
              "Request for account number verification without authorization, account number verification and address verification without authorization, or account number and CVV2 verification without authorization",
          },
          { terminal: { type: "authorization", operator: "unspecified" } },
        ],
        [{ authorizationMethod: "51" }, { terminal: { type: "authorization", operator: "unspecified" } }],
        [
          { authorizationMethod: "Card present, magnetic stripe cannot be read (key-entered), U.S. only" },
          { entryInfo: { pan: "key_entered", card: "card_present", cardHolder: "customer_present" } },
        ],
        [
          { authorizationMethod: "71" },
          { entryInfo: { pan: "key_entered", card: "card_present", cardHolder: "customer_present" } },
        ],
        [{ authorizationMethod: "Normal presentment" }, {}],
        [{ authorizationMethod: "00" }, {}],
        [{ authorizationMethod: "Merchant suspicious" }, {}],
        [{ authorizationMethod: "03" }, {}],
        [{ authorizationMethod: undefined }, {}],
        [
          { authorizationMethod: "Normal presentment", tokenizedSource: "ApplePay" },
          { entryInfo: { pan: "apple_pay", card: "card_present", cardHolder: "customer_present" } },
        ],
        [
          { authorizationMethod: "00", tokenizedSource: "ApplePay" },
          { entryInfo: { pan: "apple_pay", card: "card_present", cardHolder: "customer_present" } },
        ],
        [
          { authorizationMethod: "Normal presentment", tokenizedSource: "GooglePay" },
          { entryInfo: { pan: "google_pay", card: "card_present", cardHolder: "customer_present" } },
        ],
        [
          { authorizationMethod: "Normal presentment", tokenizedSource: "SamsungPay" },
          { entryInfo: { pan: "samsung_pay", card: "card_present", cardHolder: "customer_present" } },
        ],
        [
          { authorizationMethod: "Normal presentment", tokenizedSource: "FidesmoPay" }, // cspell:ignore fidesmo
          { entryInfo: { pan: "token", card: "card_present", cardHolder: "customer_present" } },
        ],
        [
          { authorizationMethod: "02", tokenizedSource: "ApplePay" },
          {
            terminal: { type: "self_service", operator: "customer_operated" },
            entryInfo: { pan: "apple_pay", card: "card_present", cardHolder: "customer_present" },
          },
        ],
        [
          { authorizationMethod: "Unattended terminal - card can be retained", tokenizedSource: "GooglePay" },
          {
            terminal: { type: "self_service", operator: "customer_operated" },
            entryInfo: { pan: "google_pay", card: "card_present", cardHolder: "customer_present" },
          },
        ],
        [
          { authorizationMethod: "27", tokenizedSource: "ApplePay" },
          {
            terminal: { type: "self_service", operator: "customer_operated" },
            entryInfo: { pan: "apple_pay", card: "card_present", cardHolder: "customer_present" },
          },
        ],
        [
          { authorizationMethod: "04", tokenizedSource: "GooglePay" },
          {
            terminal: { type: "ecr", operator: "unspecified" },
            entryInfo: { pan: "google_pay", card: "card_present", cardHolder: "customer_present" },
          },
        ],
        [
          { authorizationMethod: "Public utility terminal", tokenizedSource: "ApplePay" },
          {
            terminal: { type: "public_utility", operator: "unspecified" },
            entryInfo: { pan: "apple_pay", card: "card_present", cardHolder: "customer_present" },
          },
        ],
        [
          { authorizationMethod: "03", tokenizedSource: "ApplePay" },
          { entryInfo: { pan: "apple_pay", card: "unspecified", cardHolder: "unspecified" } },
        ],
        [
          { authorizationMethod: "08", tokenizedSource: "GooglePay" },
          {
            terminal: { type: "moto", operator: "unspecified" }, // cspell:ignore moto
            entryInfo: { pan: "google_pay", card: "card_not_present", cardHolder: "customer_not_present" },
          },
        ],
        [
          { authorizationMethod: "05", tokenizedSource: "GooglePay" },
          { entryInfo: { pan: "google_pay", card: "card_not_present", cardHolder: "customer_present" } },
        ],
        [
          { authorizationMethod: "Normal presentment", iso8583: { de41: "T1" } },
          { terminal: { type: "unspecified", operator: "unspecified", id: "T1" } },
        ],
        [
          { authorizationMethod: "Mail/telephone order", iso8583: { de41: "T2" } },
          {
            terminal: { type: "moto", operator: "unspecified", id: "T2" }, // cspell:ignore moto
            entryInfo: { pan: "unspecified", card: "card_not_present", cardHolder: "customer_not_present" },
          },
        ],
        [{ authorizationMethod: "Normal presentment", threeDSecure: true }, { authentication: { method: "3ds" } }],
        [{ authorizationMethod: "Normal presentment", threeDSecure: false, tokenizedSource: null, iso8583: null }, {}],
        [{ authorizationMethod: "Normal presentment", threeDSecure: "yes", tokenizedSource: 1, iso8583: "T3" }, {}],
        [{ authorizationMethod: "Normal presentment", iso8583: { de41: 4 } }, {}],
        [
          { authorizationMethod: "Normal presentment", iso8583: { de41: "T4      " } },
          { terminal: { type: "unspecified", operator: "unspecified", id: "T4" } },
        ],
        [{ authorizationMethod: "Normal presentment", iso8583: { de41: "        " } }, {}],
      ])("scores authorization card entry of %j", async (spend, entry) => {
        const cardId = `risk-entry-${JSON.stringify(spend)}`;
        const span = spyRiskSpan();
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "5678", mode: 0 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              spend: { ...authorization.json.body.spend, ...spend, cardId },
            },
          },
        });

        expect(response.status).toBe(200);
        await expect(span).resolves.toStrictEqual([
          "tx.risk.authorization",
          { "exa.level": "low", "exa.score": undefined, "exa.status": "Success", "exa.aml": "low" },
        ]);
        const entries = sardine.risk.mock.calls
          .filter(([{ card }]) => card?.id === cardId)
          .map(([{ transaction }]) => ({
            terminal: transaction.terminal,
            entryInfo: transaction.entryInfo,
            authentication: transaction.authentication,
          }));
        expect(entries).toStrictEqual([
          { terminal: undefined, entryInfo: undefined, authentication: undefined, ...entry },
        ]);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("authorizes installments", async () => {
        await database
          .insert(cards)
          .values([{ id: "inst", credentialId: "cred", tenant: "OP", lastFour: "5678", mode: 6 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: { ...authorization.json.body, spend: { ...authorization.json.body.spend, cardId: "inst" } },
          },
        });

        expect(response.status).toBe(200);
      });

      it("authorizes zero", async () => {
        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              spend: { ...authorization.json.body.spend, cardId: "card", amount: 0 },
            },
          },
        });

        expect(response.status).toBe(200);
      });

      it("authorizes negative amount", async () => {
        const events = await listen(account);
        const feedback = vi.spyOn(sardine, "feedback");
        const authorizationResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              spend: { ...authorization.json.body.spend, cardId: "card", amount: -100 },
            },
          },
        });

        const confirmationResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: "authorization-negative-amount",
              spend: { ...authorization.json.body.spend, cardId: "card", amount: -100, status: "pending" },
            },
          },
        });

        expect(authorizationResponse.status).toBe(200);
        expect(confirmationResponse.status).toBe(200);
        expect(feedback).toHaveBeenCalledWith(
          expect.objectContaining({
            kind: "issuing",
            customer: { id: "cred" },
            transaction: { id: "authorization-negative-amount" },
            feedback: { type: "authorization", status: "approved" },
          }),
        );
        await flush();
        expect(events).not.toHaveBeenCalled();
      });

      it("fails when tracing", async () => {
        const trace = vi.spyOn(traceClient, "traceCall").mockResolvedValue({
          ...callFrame,
          output: encodeErrorResult({
            abi: [{ type: "error", name: "Panic", inputs: [{ type: "uint256", name: "reason" }] }],
            errorName: "Panic",
            args: [0x11n],
          }),
        });

        await database
          .insert(cards)
          .values([{ id: "failed_trace", credentialId: "cred", tenant: "OP", lastFour: "2222", mode: 4 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: { ...authorization.json.body, spend: { ...authorization.json.body.spend, cardId: "failed_trace" } },
          },
        });

        expect(trace).toHaveBeenCalledOnce();
        expect(captureException).toHaveBeenCalledWith(
          expect.objectContaining({ name: "ContractFunctionExecutionError", functionName: "collectCredit" }),
          expect.objectContaining({
            fingerprint: ["{{ default }}", "Panic"],
          }),
        );
        expect(captureException).toHaveBeenCalledWith(
          expect.objectContaining({ message: "tx reverted" }),
          expect.objectContaining({ level: "error", tags: { unhandled: true } }),
        );
        expect(response.status).toBe(550);
        await expect(response.json()).resolves.toStrictEqual({
          code: "tx reverted",
          rejectionCode: "UNKNOWN",
        });
      });

      it("fails with bad collection", async () => {
        vi.spyOn(traceClient, "traceCall").mockResolvedValueOnce({ ...callFrame });
        const cardId = "rc-bad-collection";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "0004", mode: 0 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: { ...authorization.json.body, spend: { ...authorization.json.body.spend, cardId } },
          },
        });

        expect(response.status).toBe(551);
        await expect(response.json()).resolves.toStrictEqual({
          code: "bad collection",
          rejectionCode: "UNKNOWN",
        });
      });

      it("fails with mutex timeout", async () => {
        const cardId = "rc-mutex";
        await database.insert(cards).values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "0003" }]);
        const release = await Panda.acquireMutex(redis, account, `${cardId}-held`);
        try {
          const response = await appClient.index.$post({
            ...authorization,
            json: {
              ...authorization.json,
              body: { ...authorization.json.body, spend: { ...authorization.json.body.spend, cardId } },
            },
          });

          expect(response.status).toBe(554);
          await expect(response.json()).resolves.toStrictEqual({
            code: "mutex timeout",
            rejectionCode: "UNKNOWN",
          });
        } finally {
          await release();
        }
      });

      it("fails with unexpected outer-catch error", async () => {
        onTestFinished(() => {
          vi.mocked(setTag).mockReset();
        });
        vi.mocked(setTag).mockImplementation((key) => {
          if (key === "exa.mode") throw new Error("unexpected");
        });
        const cardId = "rc-ouch";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "0005", mode: 0 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: { ...authorization.json.body, spend: { ...authorization.json.body.spend, cardId } },
          },
        });

        expect(response.status).toBe(569);
        await expect(response.json()).resolves.toStrictEqual({
          code: "ouch",
          rejectionCode: "UNKNOWN",
        });
      });

      it("alarms high risk authorization", async () => {
        vi.spyOn(sardine, "risk").mockResolvedValueOnce({
          status: "Success",
          level: "high",
          sessionKey: "123",
          amlLevel: "high",
          score: 98,
          reasonCodes: ["AR01"],
        });
        const span = spyRiskSpan();
        await database
          .insert(cards)
          .values([{ id: "high-risk", credentialId: "cred", tenant: "OP", lastFour: "5678", mode: 0 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: { ...authorization.json.body, spend: { ...authorization.json.body.spend, cardId: "high-risk" } },
          },
        });

        await expect(span).resolves.toStrictEqual([
          "tx.risk.authorization",
          { "exa.level": "high", "exa.score": 98, "exa.status": "Success", "exa.aml": "high" },
        ]);
        expect(captureException).toHaveBeenCalledWith(new Error("high risk authorization"), { level: "error" });

        expect(response.status).toBe(200);
      });

      it("links card risk to the login session", async () => {
        const risk = vi.spyOn(sardine, "risk").mockResolvedValueOnce({
          status: "Success",
          level: "high",
          sessionKey: "login-session",
          amlLevel: "low",
          score: 99,
        });
        const span = spyRiskSpan();
        await database
          .insert(cards)
          .values([{ id: "linked-risk", credentialId: "cred", tenant: "OP", lastFour: "5678", mode: 0 }]);
        await redis.set(session("cred"), "login-session");
        onTestFinished(async () => {
          await redis.del(session("cred"));
        });

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: { ...authorization.json.body, spend: { ...authorization.json.body.spend, cardId: "linked-risk" } },
          },
        });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        await expect(span).resolves.toStrictEqual([
          "tx.risk.authorization",
          { "exa.level": "high", "exa.score": 99, "exa.status": "Success", "exa.aml": "low" },
        ]);
        expect(risk.mock.calls[0]?.[0].sessionKey).toBe("login-session");
        expect(captureException).toHaveBeenCalledWith(new Error("high risk authorization"), { level: "error" });
        await expect(
          database.query.cards.findFirst({ columns: { status: true }, where: eq(cards.id, "linked-risk") }),
        ).resolves.toStrictEqual({ status: "ACTIVE" });
      });

      it("falls back to the transaction when the login session lookup fails", async () => {
        const risk = vi.spyOn(sardine, "risk");
        const error = new Error("redis down");
        const get = redis.get.bind(redis);
        vi.spyOn(redis, "get").mockImplementation((key) =>
          String(key).startsWith("sardine:session:") ? Promise.reject(error) : get(key),
        );
        const span = spyRiskSpan();
        await database
          .insert(cards)
          .values([{ id: "session-lookup", credentialId: "cred", tenant: "OP", lastFour: "5678", mode: 0 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: { ...authorization.json.body, spend: { ...authorization.json.body.spend, cardId: "session-lookup" } },
          },
        });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        await expect(span).resolves.toStrictEqual([
          "tx.risk.authorization",
          { "exa.level": "low", "exa.score": undefined, "exa.status": "Success", "exa.aml": "low" },
        ]);
        expect(risk.mock.calls[0]?.[0].sessionKey).toBe(authorization.json.body.id);
        expect(captureException).toHaveBeenCalledWith(error, { level: "error" });
      });

      it("alarms high risk verification", async () => {
        vi.spyOn(sardine, "risk").mockResolvedValueOnce({
          status: "Success",
          level: "high",
          sessionKey: "123",
          amlLevel: "high",
          score: 98,
          reasonCodes: ["AR01"],
        });
        const span = spyRiskSpan();
        await database
          .insert(cards)
          .values([{ id: "high-risk-verifications", credentialId: "cred", tenant: "OP", lastFour: "5678", mode: 0 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              spend: { ...authorization.json.body.spend, cardId: "high-risk-verifications", amount: 0 },
            },
          },
        });

        await expect(span).resolves.toStrictEqual([
          "tx.risk.verification",
          { "exa.level": "high", "exa.score": 98, "exa.status": "Success", "exa.aml": "high" },
        ]);
        expect(captureException).toHaveBeenCalledWith(new Error("high risk verification"), expect.anything());

        expect(response.status).toBe(200);
      });

      it("alarms high risk refund", async () => {
        vi.spyOn(sardine, "risk").mockResolvedValueOnce({
          status: "Success",
          level: "high",
          sessionKey: "123",
          amlLevel: "high",
          score: 98,
          reasonCodes: ["AR01"],
        });
        const span = spyRiskSpan();
        await database
          .insert(cards)
          .values([{ id: "high-risk-refund", credentialId: "cred", tenant: "OP", lastFour: "5678", mode: 0 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              spend: { ...authorization.json.body.spend, cardId: "high-risk-refund", amount: -100 },
            },
          },
        });

        await expect(span).resolves.toStrictEqual([
          "tx.risk.refund",
          { "exa.level": "high", "exa.score": 98, "exa.status": "Success", "exa.aml": "high" },
        ]);
        expect(captureException).toHaveBeenCalledWith(new Error("high risk refund"), expect.anything());

        expect(response.status).toBe(200);
      });

      it("scores purchases in usd with local amount as original", async () => {
        const span = spyRiskSpan();
        await database
          .insert(cards)
          .values([{ id: "local-purchase", credentialId: "cred", tenant: "OP", lastFour: "5678", mode: 0 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              spend: {
                ...authorization.json.body.spend,
                cardId: "local-purchase",
                amount: 1053,
                authorizedAmount: 1053,
                localAmount: 1_500_000,
                localCurrency: "ars",
              },
            },
          },
        });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        await expect(span).resolves.toStrictEqual([
          "tx.risk.authorization",
          { "exa.level": "low", "exa.score": undefined, "exa.status": "Success", "exa.aml": "low" },
        ]);
        expect(sardine.risk.mock.calls.filter(([{ card }]) => card?.id === "local-purchase")).toStrictEqual([
          [
            {
              sessionKey: authorization.json.body.id,
              customerId: "cred",
              transaction: {
                id: authorization.json.body.id,
                currencyCode: "USD",
                amount: 10.53,
                originalCurrencyCode: "ARS",
                originalAmount: 15_000,
                type: "purchase",
                merchant: {
                  mcc: authorization.json.body.spend.merchantCategoryCode,
                  name: authorization.json.body.spend.merchantName,
                  id: authorization.json.body.spend.merchantId,
                  mccDescription: authorization.json.body.spend.merchantCategory,
                },
                address: {
                  countryCode: authorization.json.body.spend.merchantCountry,
                  city: authorization.json.body.spend.merchantCity,
                },
                status: "pending",
              },
              card: { id: "local-purchase", isVirtual: true },
            },
          ],
        ]);
        expect(captureException).not.toHaveBeenCalled();
        expect(sendPushNotificationMock).not.toHaveBeenCalled();
      });

      it("scores refunds settled in usd with usd as original", async () => {
        const span = spyRiskSpan();
        await database
          .insert(cards)
          .values([{ id: "usd-refund", credentialId: "cred", tenant: "OP", lastFour: "5678", mode: 0 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              spend: {
                ...authorization.json.body.spend,
                cardId: "usd-refund",
                amount: -1053,
                authorizedAmount: -1053,
                localAmount: -1053,
                localCurrency: "ars",
              },
            },
          },
        });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        await expect(span).resolves.toStrictEqual([
          "tx.risk.refund",
          { "exa.level": "low", "exa.score": undefined, "exa.status": "Success", "exa.aml": "low" },
        ]);
        expect(sardine.risk.mock.calls.filter(([{ card }]) => card?.id === "usd-refund")).toStrictEqual([
          [
            {
              sessionKey: authorization.json.body.id,
              customerId: "cred",
              transaction: {
                id: authorization.json.body.id,
                currencyCode: "USD",
                amount: 10.53,
                originalCurrencyCode: "USD",
                originalAmount: 10.53,
                type: "return",
                merchant: {
                  mcc: authorization.json.body.spend.merchantCategoryCode,
                  name: authorization.json.body.spend.merchantName,
                  id: authorization.json.body.spend.merchantId,
                  mccDescription: authorization.json.body.spend.merchantCategory,
                },
                address: {
                  countryCode: authorization.json.body.spend.merchantCountry,
                  city: authorization.json.body.spend.merchantCity,
                },
                status: "pending",
              },
              card: { id: "usd-refund", isVirtual: true },
            },
          ],
        ]);
        expect(captureException).not.toHaveBeenCalled();
        expect(sendPushNotificationMock).not.toHaveBeenCalled();
      });

      it("scores refunds settled in local currency with local amount as original", async () => {
        const span = spyRiskSpan();
        await database
          .insert(cards)
          .values([{ id: "local-refund", credentialId: "cred", tenant: "OP", lastFour: "5678", mode: 0 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              spend: {
                ...authorization.json.body.spend,
                cardId: "local-refund",
                amount: -1053,
                authorizedAmount: -1053,
                localAmount: -1_500_000,
                localCurrency: "ars",
              },
            },
          },
        });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        await expect(span).resolves.toStrictEqual([
          "tx.risk.refund",
          { "exa.level": "low", "exa.score": undefined, "exa.status": "Success", "exa.aml": "low" },
        ]);
        expect(sardine.risk.mock.calls.filter(([{ card }]) => card?.id === "local-refund")).toStrictEqual([
          [
            {
              sessionKey: authorization.json.body.id,
              customerId: "cred",
              transaction: {
                id: authorization.json.body.id,
                currencyCode: "USD",
                amount: 10.53,
                originalCurrencyCode: "ARS",
                originalAmount: 15_000,
                type: "return",
                merchant: {
                  mcc: authorization.json.body.spend.merchantCategoryCode,
                  name: authorization.json.body.spend.merchantName,
                  id: authorization.json.body.spend.merchantId,
                  mccDescription: authorization.json.body.spend.merchantCategory,
                },
                address: {
                  countryCode: authorization.json.body.spend.merchantCountry,
                  city: authorization.json.body.spend.merchantCity,
                },
                status: "pending",
              },
              card: { id: "local-refund", isVirtual: true },
            },
          ],
        ]);
        expect(captureException).not.toHaveBeenCalled();
        expect(sendPushNotificationMock).not.toHaveBeenCalled();
      });

      describe("with drain proposal", () => {
        beforeAll(async () => {
          await execute(
            encodeFunctionData({
              abi: exaPluginAbi,
              functionName: "propose",
              args: [
                marketUSDCAddress,
                420_000_000n - 1n,
                ProposalType.Withdraw,
                encodeAbiParameters([{ type: "address" }], [owner.account.address]),
              ],
            }),
          );
        });

        it("declines collection with insufficient funds", async () => {
          const spans: ReturnType<typeof spanToJSON>[] = [];
          const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
          onTestFinished(() => off?.());
          await database
            .insert(cards)
            .values([{ id: "drain", credentialId: "cred", tenant: "OP", lastFour: "5678", mode: 0 }]);
          const transactionId = crypto.randomUUID();

          const response = await appClient.index.$post({
            ...authorization,
            json: {
              ...authorization.json,
              body: {
                ...authorization.json.body,
                id: transactionId,
                spend: { ...authorization.json.body.spend, cardId: "drain" },
              },
            },
          });

          expect(spans.filter(({ attributes }) => attributes["sentry.op"] === "exa.collateral")).toStrictEqual([
            expect.objectContaining({
              name: "query collateral",
              status: "ok",
              attributes: expect.objectContaining({ "sentry.op": "exa.collateral" }) as unknown,
            }),
          ]);
          expect(segment.track.mock.calls).toStrictEqual([
            [
              {
                userId: account,
                event: "AuthorizationRejected",
                properties: expect.objectContaining({
                  cardMode: 0,
                  declinedReason: 'The contract function "collectDebit" reverted.',
                }) as unknown,
              },
            ],
            [
              {
                userId: account,
                event: "AuthorizationRejected",
                properties: expect.objectContaining({ cardMode: 0, declinedReason: "panda-error" }) as unknown,
              },
            ],
          ]);
          await vi.waitFor(() =>
            expect(
              sardine.risk.mock.calls.filter(([{ transaction }]) => transaction.id === transactionId),
            ).toStrictEqual([
              [expect.objectContaining({ customerId: "cred", card: { id: "drain", isVirtual: true } })],
            ]),
          );
          expect(sendPushNotificationMock).not.toHaveBeenCalled();
          expect(response.status).toBe(557);
          await expect(response.json()).resolves.toStrictEqual({
            code: "InsufficientAccountLiquidity",
            rejectionCode: "INSUFFICIENT_FUNDS",
          });
          expect(captureException).not.toHaveBeenCalled();
          await expect(
            database.query.transactions.findFirst({ where: eq(transactions.id, transactionId) }),
          ).resolves.toMatchObject({
            cardId: "drain",
            payload: {
              bodies: [
                {
                  action: "requested",
                  status: "declined",
                  body: { spend: { declinedReason: "InsufficientAccountLiquidity" } },
                },
              ],
            },
          });
        });

        it("reports collection as reverted when the collateral is unavailable", async () => {
          const spans: ReturnType<typeof spanToJSON>[] = [];
          const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
          onTestFinished(() => off?.());
          const { readContract } = publicClient;
          const read = vi
            .spyOn(publicClient, "readContract")
            .mockImplementation((parameters) =>
              parameters.functionName === "accountMarkets"
                ? Promise.reject(new Error("unavailable"))
                : readContract(parameters),
            );

          const transactionId = crypto.randomUUID();
          const response = await appClient.index.$post({
            ...authorization,
            json: {
              ...authorization.json,
              body: {
                ...authorization.json.body,
                id: transactionId,
                spend: { ...authorization.json.body.spend, cardId: "drain" },
              },
            },
          });

          expect(read).toHaveBeenCalledWith(
            expect.objectContaining({ address: auditorAddress, functionName: "accountMarkets", args: [account] }),
          );
          expect(captureException).toHaveBeenCalledWith(
            expect.objectContaining({ message: "unavailable" }),
            expect.objectContaining({ level: "error" }),
          );
          expect(captureException).toHaveBeenCalledWith(
            expect.objectContaining({ name: "ContractFunctionExecutionError", functionName: "collectDebit" }),
            expect.objectContaining({ fingerprint: ["{{ default }}", "InsufficientLiquidity"] }),
          );
          expect(spans.filter(({ attributes }) => attributes["sentry.op"] === "exa.collateral")).toStrictEqual([
            expect.objectContaining({
              name: "query collateral",
              status: "error",
              attributes: expect.objectContaining({
                "sentry.op": "exa.collateral",
                "sentry.status.message": "internal_error",
              }) as unknown,
            }),
          ]);
          expect(segment.track).toHaveBeenCalledExactlyOnceWith({
            userId: account,
            event: "AuthorizationRejected",
            properties: expect.objectContaining({
              cardMode: 0,
              declinedReason: 'The contract function "collectDebit" reverted.',
            }) as unknown,
          });
          await vi.waitFor(() =>
            expect(
              sardine.risk.mock.calls.filter(([{ transaction }]) => transaction.id === transactionId),
            ).toStrictEqual([
              [expect.objectContaining({ customerId: "cred", card: { id: "drain", isVirtual: true } })],
            ]),
          );
          expect(sendPushNotificationMock).not.toHaveBeenCalled();
          expect(response.status).toBe(550);
          await expect(response.json()).resolves.toStrictEqual({ code: "tx reverted", rejectionCode: "UNKNOWN" });
        });
      });
    });

    describe("with deposit outside collateral", () => {
      const holder = privateKeyToAccount(generatePrivateKey());
      const outsider = deriveAddress(exaAccountFactoryAddress, { x: padHex(holder.address), y: zeroHash });

      beforeAll(async () => {
        await database.transaction(async (tx) => {
          await tx
            .insert(credentials)
            .values([
              { id: "outsider", publicKey: new Uint8Array(), account: outsider, factory: exaAccountFactoryAddress },
            ]);
          await tx
            .insert(cards)
            .values([{ id: "outsider", credentialId: "outsider", tenant: "OP", lastFour: "4321", mode: 0 }]);
        });
        await keeper.exaSend(
          { name: "create account", op: "exa.account" },
          {
            address: exaAccountFactoryAddress,
            abi: exaAccountFactoryAbi,
            functionName: "createAccount",
            args: [0n, [{ x: hexToBigInt(holder.address), y: 0n }]],
          },
        );
        await keeper.exaSend(
          { name: "mint usdc", op: "tx.mint" },
          {
            address: usdcAddress,
            abi: mockERC20Abi,
            functionName: "mint",
            args: [keeper.account.address, 10_000_000n],
          },
        );
        await keeper.exaSend(
          { name: "approve usdc", op: "tx.approve" },
          { address: usdcAddress, abi: erc20Abi, functionName: "approve", args: [marketUSDCAddress, 10_000_000n] },
        );
        await keeper.exaSend(
          { name: "deposit usdc", op: "tx.deposit" },
          { address: marketUSDCAddress, abi: marketAbi, functionName: "deposit", args: [10_000_000n, outsider] },
        );
      });

      it("declines debit above deposit with insufficient funds", async () => {
        const spans: ReturnType<typeof spanToJSON>[] = [];
        const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
        onTestFinished(() => off?.());
        const transactionId = crypto.randomUUID();

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              id: transactionId,
              spend: { ...authorization.json.body.spend, cardId: "outsider", amount: 1500 },
            },
          },
        });

        expect(spans.filter(({ attributes }) => attributes["sentry.op"] === "exa.deposit")).toStrictEqual([
          expect.objectContaining({
            name: "query deposit",
            status: "ok",
            attributes: expect.objectContaining({ "sentry.op": "exa.deposit" }) as unknown,
          }),
        ]);
        expect(response.status).toBe(557);
        await expect(response.json()).resolves.toStrictEqual({
          code: "InsufficientAccountLiquidity",
          rejectionCode: "INSUFFICIENT_FUNDS",
        });
        expect(captureException).not.toHaveBeenCalled();
        await expect(
          database.query.transactions.findFirst({ where: eq(transactions.id, transactionId) }),
        ).resolves.toMatchObject({
          cardId: "outsider",
          payload: {
            type: "panda",
            bodies: [
              {
                action: "requested",
                status: "declined",
                body: { spend: { declinedReason: "InsufficientAccountLiquidity" } },
              },
            ],
          },
        });
      });

      it("reports debit underflow within deposit as reverted", async () => {
        const spans: ReturnType<typeof spanToJSON>[] = [];
        const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
        onTestFinished(() => off?.());
        const trace = vi.spyOn(traceClient, "traceCall").mockResolvedValueOnce({
          ...callFrame,
          output: encodeErrorResult({
            abi: [{ type: "error", name: "Panic", inputs: [{ type: "uint256", name: "reason" }] }],
            errorName: "Panic",
            args: [0x11n],
          }),
        });

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              spend: { ...authorization.json.body.spend, cardId: "outsider", amount: 500 },
            },
          },
        });

        expect(trace).toHaveBeenCalledOnce();
        expect(captureException).toHaveBeenCalledWith(
          expect.objectContaining({ name: "ContractFunctionExecutionError", functionName: "collectDebit" }),
          expect.objectContaining({ fingerprint: ["{{ default }}", "Panic"] }),
        );
        expect(spans.filter(({ attributes }) => attributes["sentry.op"] === "exa.deposit")).toStrictEqual([
          expect.objectContaining({
            name: "query deposit",
            status: "ok",
            attributes: expect.objectContaining({ "sentry.op": "exa.deposit" }) as unknown,
          }),
        ]);
        expect(response.status).toBe(550);
        await expect(response.json()).resolves.toStrictEqual({ code: "tx reverted", rejectionCode: "UNKNOWN" });
      });

      it("reports debit underflow as reverted when the deposit is unavailable", async () => {
        const spans: ReturnType<typeof spanToJSON>[] = [];
        const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
        onTestFinished(() => off?.());
        const trace = vi.spyOn(traceClient, "traceCall").mockResolvedValueOnce({
          ...callFrame,
          output: encodeErrorResult({
            abi: [{ type: "error", name: "Panic", inputs: [{ type: "uint256", name: "reason" }] }],
            errorName: "Panic",
            args: [0x11n],
          }),
        });
        const { readContract } = publicClient;
        const read = vi
          .spyOn(publicClient, "readContract")
          .mockImplementation((parameters) =>
            parameters.functionName === "maxWithdraw"
              ? Promise.reject(new Error("unavailable"))
              : readContract(parameters),
          );

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              spend: { ...authorization.json.body.spend, cardId: "outsider", amount: 1500 },
            },
          },
        });

        expect(trace).toHaveBeenCalledOnce();
        expect(read.mock.calls.filter(([{ functionName }]) => functionName === "maxWithdraw")).toStrictEqual([
          [expect.objectContaining({ address: marketUSDCAddress, functionName: "maxWithdraw", args: [outsider] })],
        ]);
        expect(captureException).toHaveBeenCalledWith(
          expect.objectContaining({ message: "unavailable" }),
          expect.objectContaining({ level: "error" }),
        );
        expect(captureException).toHaveBeenCalledWith(
          expect.objectContaining({ name: "ContractFunctionExecutionError", functionName: "collectDebit" }),
          expect.objectContaining({ fingerprint: ["{{ default }}", "Panic"] }),
        );
        expect(spans.filter(({ attributes }) => attributes["sentry.op"] === "exa.deposit")).toStrictEqual([
          expect.objectContaining({
            name: "query deposit",
            status: "error",
            attributes: expect.objectContaining({
              "sentry.op": "exa.deposit",
              "sentry.status.message": "internal_error",
            }) as unknown,
          }),
        ]);
        expect(response.status).toBe(550);
        await expect(response.json()).resolves.toStrictEqual({ code: "tx reverted", rejectionCode: "UNKNOWN" });
      });

      it("reports other debit panics as reverted", async () => {
        const spans: ReturnType<typeof spanToJSON>[] = [];
        const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
        onTestFinished(() => off?.());
        const trace = vi.spyOn(traceClient, "traceCall").mockResolvedValueOnce({
          ...callFrame,
          output: encodeErrorResult({
            abi: [{ type: "error", name: "Panic", inputs: [{ type: "uint256", name: "reason" }] }],
            errorName: "Panic",
            args: [0x12n],
          }),
        });

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              spend: { ...authorization.json.body.spend, cardId: "outsider", amount: 500 },
            },
          },
        });

        expect(trace).toHaveBeenCalledOnce();
        expect(captureException).toHaveBeenCalledWith(
          expect.objectContaining({ name: "ContractFunctionExecutionError", functionName: "collectDebit" }),
          expect.objectContaining({ fingerprint: ["{{ default }}", "Panic"] }),
        );
        expect(captureException).toHaveBeenCalledWith(
          expect.objectContaining({ message: "tx reverted" }),
          expect.objectContaining({ level: "error", tags: { unhandled: true } }),
        );
        expect(spans.filter(({ attributes }) => attributes["sentry.op"] === "exa.deposit")).toStrictEqual([]);
        expect(response.status).toBe(550);
        await expect(response.json()).resolves.toStrictEqual({ code: "tx reverted", rejectionCode: "UNKNOWN" });
      });

      it("reports credit underflow as reverted", async () => {
        const spans: ReturnType<typeof spanToJSON>[] = [];
        const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
        onTestFinished(() => off?.());
        await database.update(cards).set({ mode: 1 }).where(eq(cards.id, "outsider"));
        onTestFinished(async () => {
          await database.update(cards).set({ mode: 0 }).where(eq(cards.id, "outsider"));
        });
        const trace = vi.spyOn(traceClient, "traceCall").mockResolvedValueOnce({
          ...callFrame,
          output: encodeErrorResult({
            abi: [{ type: "error", name: "Panic", inputs: [{ type: "uint256", name: "reason" }] }],
            errorName: "Panic",
            args: [0x11n],
          }),
        });

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              spend: { ...authorization.json.body.spend, cardId: "outsider", amount: 500 },
            },
          },
        });

        expect(trace).toHaveBeenCalledOnce();
        expect(captureException).toHaveBeenCalledWith(
          expect.objectContaining({ name: "ContractFunctionExecutionError", functionName: "collectCredit" }),
          expect.objectContaining({ fingerprint: ["{{ default }}", "Panic"] }),
        );
        expect(spans.filter(({ attributes }) => attributes["sentry.op"] === "exa.deposit")).toStrictEqual([]);
        expect(response.status).toBe(550);
        await expect(response.json()).resolves.toStrictEqual({ code: "tx reverted", rejectionCode: "UNKNOWN" });
      });

      describe("with withdraw proposal", () => {
        beforeAll(async () => {
          await anvilClient.setBalance({ address: holder.address, value: 10n ** 24n });
          await anvilClient.waitForTransactionReceipt({
            hash: await createWalletClient({ chain, transport: http(), account: holder }).writeContract({
              address: outsider,
              functionName: "execute",
              args: [
                outsider,
                0n,
                encodeFunctionData({
                  abi: exaPluginAbi,
                  functionName: "propose",
                  args: [
                    marketUSDCAddress,
                    1_000_000n,
                    ProposalType.Withdraw,
                    encodeAbiParameters([{ type: "address" }], [holder.address]),
                  ],
                }),
              ],
              abi: [...exaPluginAbi, ...upgradeableModularAccountAbi],
            }),
          });
        });

        it("reports debit within deposit as reverted", async () => {
          const spans: ReturnType<typeof spanToJSON>[] = [];
          const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
          onTestFinished(() => off?.());

          const transactionId = crypto.randomUUID();
          const response = await appClient.index.$post({
            ...authorization,
            json: {
              ...authorization.json,
              body: {
                ...authorization.json.body,
                id: transactionId,
                spend: { ...authorization.json.body.spend, cardId: "outsider", amount: 500 },
              },
            },
          });

          expect(captureException).toHaveBeenCalledWith(
            expect.objectContaining({ name: "ContractFunctionExecutionError", functionName: "collectDebit" }),
            expect.objectContaining({ fingerprint: ["{{ default }}", "InsufficientLiquidity"] }),
          );
          expect(spans.filter(({ attributes }) => attributes["sentry.op"] === "exa.collateral")).toStrictEqual([
            expect.objectContaining({
              name: "query collateral",
              status: "ok",
              attributes: expect.objectContaining({ "sentry.op": "exa.collateral" }) as unknown,
            }),
          ]);
          expect(segment.track).toHaveBeenCalledExactlyOnceWith({
            userId: outsider,
            event: "AuthorizationRejected",
            properties: expect.objectContaining({
              cardMode: 0,
              declinedReason: 'The contract function "collectDebit" reverted.',
            }) as unknown,
          });
          await vi.waitFor(() =>
            expect(
              sardine.risk.mock.calls.filter(([{ transaction }]) => transaction.id === transactionId),
            ).toStrictEqual([
              [expect.objectContaining({ customerId: "outsider", card: { id: "outsider", isVirtual: true } })],
            ]),
          );
          expect(sendPushNotificationMock).not.toHaveBeenCalled();
          expect(response.status).toBe(550);
          await expect(response.json()).resolves.toStrictEqual({ code: "tx reverted", rejectionCode: "UNKNOWN" });
        });
      });
    });

    describe("with usdc deposit covered by other collateral", () => {
      const holder = privateKeyToAccount(generatePrivateKey());
      const covered = deriveAddress(exaAccountFactoryAddress, { x: padHex(holder.address), y: zeroHash });

      beforeAll(async () => {
        await database.transaction(async (tx) => {
          await tx
            .insert(credentials)
            .values([
              { id: "covered", publicKey: new Uint8Array(), account: covered, factory: exaAccountFactoryAddress },
            ]);
          await tx
            .insert(cards)
            .values([{ id: "covered", credentialId: "covered", tenant: "OP", lastFour: "4322", mode: 0 }]);
        });
        await keeper.exaSend(
          { name: "create account", op: "exa.account" },
          {
            address: exaAccountFactoryAddress,
            abi: exaAccountFactoryAbi,
            functionName: "createAccount",
            args: [0n, [{ x: hexToBigInt(holder.address), y: 0n }]],
          },
        );
        await keeper.exaSend(
          { name: "mint usdc", op: "tx.mint" },
          { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [covered, 10_000_000n] },
        );
        await keeper.exaSend(
          { name: "poke", op: "exa.poke" },
          { address: covered, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
        );
        await keeper.exaSend(
          { name: "mint weth", op: "tx.mint" },
          { address: wethAddress, abi: mockERC20Abi, functionName: "mint", args: [covered, 10n ** 18n] },
        );
        await keeper.exaSend(
          { name: "poke", op: "exa.poke" },
          { address: covered, abi: exaPluginAbi, functionName: "poke", args: [marketWETHAddress] },
        );
      });

      it("declines debit above deposit with insufficient funds", async () => {
        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              spend: { ...authorization.json.body.spend, cardId: "covered", amount: 1500 },
            },
          },
        });

        expect(response.status).toBe(557);
        await expect(response.json()).resolves.toStrictEqual({
          code: "InsufficientAccountLiquidity",
          rejectionCode: "INSUFFICIENT_FUNDS",
        });
        expect(captureException).not.toHaveBeenCalled();
      });
    });

    describe("with withdraw proposal on deposit outside collateral", () => {
      const holder = privateKeyToAccount(generatePrivateKey());
      const mixed = deriveAddress(exaAccountFactoryAddress, { x: padHex(holder.address), y: zeroHash });

      beforeAll(async () => {
        await database.transaction(async (tx) => {
          await tx
            .insert(credentials)
            .values([{ id: "mixed", publicKey: new Uint8Array(), account: mixed, factory: exaAccountFactoryAddress }]);
          await tx
            .insert(cards)
            .values([{ id: "mixed", credentialId: "mixed", tenant: "OP", lastFour: "4323", mode: 0 }]);
        });
        await keeper.exaSend(
          { name: "create account", op: "exa.account" },
          {
            address: exaAccountFactoryAddress,
            abi: exaAccountFactoryAbi,
            functionName: "createAccount",
            args: [0n, [{ x: hexToBigInt(holder.address), y: 0n }]],
          },
        );
        await keeper.exaSend(
          { name: "mint usdc", op: "tx.mint" },
          { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [mixed, 10_000_000n] },
        );
        await keeper.exaSend(
          { name: "poke", op: "exa.poke" },
          { address: mixed, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
        );
        await keeper.exaSend(
          { name: "mint weth", op: "tx.mint" },
          { address: wethAddress, abi: mockERC20Abi, functionName: "mint", args: [keeper.account.address, 10n ** 18n] },
        );
        await keeper.exaSend(
          { name: "approve weth", op: "tx.approve" },
          { address: wethAddress, abi: erc20Abi, functionName: "approve", args: [marketWETHAddress, 10n ** 18n] },
        );
        await keeper.exaSend(
          { name: "deposit weth", op: "tx.deposit" },
          { address: marketWETHAddress, abi: marketAbi, functionName: "deposit", args: [10n ** 18n, mixed] },
        );
        await anvilClient.setBalance({ address: holder.address, value: 10n ** 24n });
        await anvilClient.waitForTransactionReceipt({
          hash: await createWalletClient({ chain, transport: http(), account: holder }).writeContract({
            address: mixed,
            functionName: "execute",
            args: [
              mixed,
              0n,
              encodeFunctionData({
                abi: exaPluginAbi,
                functionName: "propose",
                args: [
                  marketWETHAddress,
                  10n ** 17n,
                  ProposalType.Withdraw,
                  encodeAbiParameters([{ type: "address" }], [holder.address]),
                ],
              }),
            ],
            abi: [...exaPluginAbi, ...upgradeableModularAccountAbi],
          }),
        });
      });

      it("reports debit within collateral as reverted", async () => {
        const spans: ReturnType<typeof spanToJSON>[] = [];
        const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
        onTestFinished(() => off?.());

        const transactionId = crypto.randomUUID();
        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              id: transactionId,
              spend: { ...authorization.json.body.spend, cardId: "mixed", amount: 100 },
            },
          },
        });

        expect(captureException).toHaveBeenCalledWith(
          expect.objectContaining({ name: "ContractFunctionExecutionError", functionName: "collectDebit" }),
          expect.objectContaining({ fingerprint: ["{{ default }}", "InsufficientLiquidity"] }),
        );
        expect(spans.filter(({ attributes }) => attributes["sentry.op"] === "exa.collateral")).toStrictEqual([
          expect.objectContaining({
            name: "query collateral",
            status: "ok",
            attributes: expect.objectContaining({ "sentry.op": "exa.collateral" }) as unknown,
          }),
        ]);
        expect(segment.track).toHaveBeenCalledExactlyOnceWith({
          userId: mixed,
          event: "AuthorizationRejected",
          properties: expect.objectContaining({
            cardMode: 0,
            declinedReason: 'The contract function "collectDebit" reverted.',
          }) as unknown,
        });
        await vi.waitFor(() =>
          expect(sardine.risk.mock.calls.filter(([{ transaction }]) => transaction.id === transactionId)).toStrictEqual(
            [[expect.objectContaining({ customerId: "mixed", card: { id: "mixed", isVirtual: true } })]],
          ),
        );
        expect(sendPushNotificationMock).not.toHaveBeenCalled();
        expect(response.status).toBe(550);
        await expect(response.json()).resolves.toStrictEqual({ code: "tx reverted", rejectionCode: "UNKNOWN" });
      });
    });

    describe("with borrow proposal on market outside collateral", () => {
      const holder = privateKeyToAccount(generatePrivateKey());
      const borrower = deriveAddress(exaAccountFactoryAddress, { x: padHex(holder.address), y: zeroHash });

      beforeAll(async () => {
        await database.transaction(async (tx) => {
          await tx
            .insert(credentials)
            .values([
              { id: "borrower", publicKey: new Uint8Array(), account: borrower, factory: exaAccountFactoryAddress },
            ]);
          await tx
            .insert(cards)
            .values([{ id: "borrower", credentialId: "borrower", tenant: "OP", lastFour: "4324", mode: 0 }]);
        });
        await keeper.exaSend(
          { name: "create account", op: "exa.account" },
          {
            address: exaAccountFactoryAddress,
            abi: exaAccountFactoryAbi,
            functionName: "createAccount",
            args: [0n, [{ x: hexToBigInt(holder.address), y: 0n }]],
          },
        );
        await keeper.exaSend(
          { name: "mint usdc", op: "tx.mint" },
          { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [borrower, 10_000_000n] },
        );
        await keeper.exaSend(
          { name: "poke", op: "exa.poke" },
          { address: borrower, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
        );
        await anvilClient.setBalance({ address: holder.address, value: 10n ** 24n });
        await anvilClient.waitForTransactionReceipt({
          hash: await createWalletClient({ chain, transport: http(), account: holder }).writeContract({
            address: borrower,
            functionName: "execute",
            args: [
              borrower,
              0n,
              encodeFunctionData({
                abi: exaPluginAbi,
                functionName: "propose",
                args: [
                  marketWETHAddress,
                  10n ** 17n,
                  ProposalType.BorrowAtMaturity,
                  encodeAbiParameters(
                    [
                      {
                        type: "tuple",
                        components: [
                          { name: "maturity", type: "uint256" },
                          { name: "maxAssets", type: "uint256" },
                          { name: "receiver", type: "address" },
                        ],
                      },
                    ],
                    [{ maturity: BigInt(MATURITY_INTERVAL) * 4096n, maxAssets: 10n ** 18n, receiver: holder.address }],
                  ),
                ],
              }),
            ],
            abi: [...exaPluginAbi, ...upgradeableModularAccountAbi],
          }),
        });
      });

      it("declines debit with insufficient funds", async () => {
        const spans: ReturnType<typeof spanToJSON>[] = [];
        const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
        onTestFinished(() => off?.());

        const transactionId = crypto.randomUUID();
        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              id: transactionId,
              spend: { ...authorization.json.body.spend, cardId: "borrower", amount: 100 },
            },
          },
        });

        expect(captureException).not.toHaveBeenCalled();
        expect(spans.filter(({ attributes }) => attributes["sentry.op"] === "exa.collateral")).toStrictEqual([
          expect.objectContaining({
            name: "query collateral",
            status: "ok",
            attributes: expect.objectContaining({ "sentry.op": "exa.collateral" }) as unknown,
          }),
        ]);
        expect(segment.track.mock.calls).toStrictEqual([
          [
            {
              userId: borrower,
              event: "AuthorizationRejected",
              properties: expect.objectContaining({
                cardMode: 0,
                declinedReason: 'The contract function "collectDebit" reverted.',
              }) as unknown,
            },
          ],
          [
            {
              userId: borrower,
              event: "AuthorizationRejected",
              properties: expect.objectContaining({ cardMode: 0, declinedReason: "panda-error" }) as unknown,
            },
          ],
        ]);
        await vi.waitFor(() =>
          expect(sardine.risk.mock.calls.filter(([{ transaction }]) => transaction.id === transactionId)).toStrictEqual(
            [[expect.objectContaining({ customerId: "borrower", card: { id: "borrower", isVirtual: true } })]],
          ),
        );
        expect(sendPushNotificationMock).not.toHaveBeenCalled();
        expect(response.status).toBe(557);
        await expect(response.json()).resolves.toStrictEqual({
          code: "InsufficientAccountLiquidity",
          rejectionCode: "INSUFFICIENT_FUNDS",
        });
      });
    });
  });

  describe("clearing", () => {
    describe("with collateral", () => {
      beforeAll(async () => {
        await keeper.exaSend(
          { name: "mint usdc", op: "tx.mint" },
          { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [account, 420_000_000n] },
        );
        await keeper.exaSend(
          { name: "poke", op: "exa.poke" },
          { address: account, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
        );
      });

      it("clears debit", async () => {
        const events = await listen(account);
        const cardId = "debits";
        const id = crypto.randomUUID();
        await database
          .insert(cards)
          .values([{ id: "debits", credentialId: "cred", tenant: "OP", lastFour: "3456", mode: 0 }]);
        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            id,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: { ...authorization.json.body.spend, cardId },
            },
          },
        });
        const card = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
        const purchaseReceipt = await publicClient.waitForTransactionReceipt({
          hash: card?.hashes[0] as Hex,
          confirmations: 0,
        });

        expect(usdcToCollector(purchaseReceipt)).toBe(BigInt(authorization.json.body.spend.amount * 1e4));
        expect(response.status).toBe(200);
        await vi.waitUntil(() => hookQueue.enqueue.mock.calls.length > 0);
        expect(hookQueue.enqueue).toHaveBeenCalledExactlyOnceWith(
          {
            account,
            receipt: {
              blockNumber: Number(purchaseReceipt.blockNumber),
              chainId: chain.id,
              transactionHash: purchaseReceipt.transactionHash,
            },
            tenant: "OP",
          },
          id,
        );
        await vi.waitFor(() =>
          expect(events).toHaveBeenCalledExactlyOnceWith("card", String(purchaseReceipt.blockNumber)),
        );
      });

      it("traces every webhook of a purchase in one trace", async () => {
        const cardId = "traced";
        const id = crypto.randomUUID();
        const traceId = keccak256(toBytes(id)).slice(2, 34);
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "7777", mode: 0 }]);
        const spans: ReturnType<typeof spanToJSON>[] = [];
        const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
        onTestFinished(() => off?.());
        onTestFinished(() => redis.del(`mutex:card:{${account}}`).then(() => undefined));
        const spend = {
          ...authorization.json.body.spend,
          cardId,
          amount: 7777,
          authorizedAmount: 7777,
          localAmount: 7777,
          authorizedAt: new Date().toISOString(),
        };

        const responses = [
          await appClient.index.$post({
            ...authorization,
            json: { ...authorization.json, body: { ...authorization.json.body, id, spend } },
          }),
          await appClient.index.$post({
            ...authorization,
            json: { ...authorization.json, action: "created", body: { ...authorization.json.body, id, spend } },
          }),
          await appClient.index.$post({
            ...authorization,
            json: {
              ...authorization.json,
              action: "completed",
              body: {
                ...authorization.json.body,
                id,
                spend: { ...spend, status: "completed", postedAt: new Date().toISOString() },
              },
            },
          }),
        ];

        expect(responses.map(({ status }) => status)).toStrictEqual([200, 200, 200]);
        await expect(Promise.all(responses.map((response) => response.json()))).resolves.toStrictEqual([
          { code: "ok" },
          { code: "ok" },
          { code: "ok" },
        ]);
        expect(
          spans
            .filter(({ attributes }) => String(attributes["sentry.op"]).startsWith("panda.tx."))
            .map(({ attributes, name, status, trace_id: trace }) => ({
              description: name,
              event: attributes["panda.event"],
              op: attributes["sentry.op"],
              status: attributes["sentry.status.message"] ?? status,
              trace,
              transaction: attributes["panda.transaction"],
            })),
        ).toStrictEqual(
          [
            ["requested", "panda.tx.requested"],
            ["created", "panda.tx.collect"],
            ["completed", "panda.tx.capture.settlement"],
          ].map(([action, op]) => ({
            description: `panda.tx.${action}`,
            event: authorization.json.id,
            op,
            status: "ok",
            trace: traceId,
            transaction: id,
          })),
        );
        expect(spans.find(({ attributes }) => attributes["sentry.op"] === "exa.collect")).toHaveProperty(
          "trace_id",
          traceId,
        );
        expect(captureException).not.toHaveBeenCalled();
      });

      it("skips the purchase trace without a sentry client", async () => {
        const cardId = "traced-unbound";
        const id = crypto.randomUUID();
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "7778", mode: 0 }]);
        const spans: ReturnType<typeof spanToJSON>[] = [];
        const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
        onTestFinished(() => off?.());
        onTestFinished(() => redis.del(`mutex:card:{${account}}`).then(() => undefined));
        vi.mocked(getClient).mockReturnValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined -- typed mock

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              id,
              spend: {
                ...authorization.json.body.spend,
                cardId,
                amount: 7778,
                authorizedAmount: 7778,
                localAmount: 7778,
                authorizedAt: new Date().toISOString(),
              },
            },
          },
        });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(spans.filter(({ trace_id }) => trace_id === keccak256(toBytes(id)).slice(2, 34))).toStrictEqual([]);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("clears with bad card entry shapes", async () => {
        const cardId = "bad-entry";
        const entry: Record<string, unknown> = { threeDSecure: "yes", tokenizedSource: 1, iso8583: { de41: 4 } };
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "4949", mode: 0 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...authorization.json.body.spend,
                ...entry,
                cardId,
                amount: 4949,
              },
            },
          },
        });

        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
        const receipt = await publicClient.waitForTransactionReceipt({
          hash: transaction?.hashes[0] as Hex,
          confirmations: 0,
        });

        expect(response.status).toBe(200);
        expect(usdcToCollector(receipt)).toBe(BigInt(4949 * 1e4));
        expect(captureException).not.toHaveBeenCalled();
      });

      it("clears credit", async () => {
        const amount = 10;

        const cardId = "credits";
        await database
          .insert(cards)
          .values([{ id: "credits", credentialId: "cred", tenant: "OP", lastFour: "7890", mode: 1 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: { ...authorization.json.body.spend, cardId, amount },
            },
          },
        });

        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
        const purchaseReceipt = await publicClient.waitForTransactionReceipt({
          hash: transaction?.hashes[0] as Hex,
          confirmations: 0,
        });

        expect(usdcToCollector(purchaseReceipt)).toBe(BigInt(amount * 1e4));
        expect(response.status).toBe(200);
        expect(captureMessage).toHaveBeenCalledWith("authorized mode not found", { level: "warning" });
      });

      it("clears with the authorized mode", async () => {
        const amount = 1337;
        const cardId = "switched";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "4747", mode: 0 }]);
        const spend = { ...authorization.json.body.spend, cardId, amount, authorizedAmount: amount };
        const requested = await appClient.index.$post({
          ...authorization,
          json: { ...authorization.json, body: { ...authorization.json.body, id: cardId, spend } },
        });
        await database.update(cards).set({ mode: 1 }).where(eq(cards.id, cardId));

        const response = await appClient.index.$post({
          ...authorization,
          json: { ...authorization.json, action: "created", body: { ...authorization.json.body, id: cardId, spend } },
        });

        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
        const { input } = await publicClient.getTransaction({ hash: transaction?.hashes[0] as Hex });

        expect(requested.status).toBe(200);
        await expect(redis.ttl(`mode:${cardId}`)).resolves.toBeGreaterThan(2_592_000);
        expect(response.status).toBe(200);
        expect(decodeFunctionData({ abi: exaPluginAbi, data: input }).functionName).toBe("collectDebit");
        expect(captureMessage).not.toHaveBeenCalledWith("authorized mode not found", expect.anything());
      });

      it("clears with the authorized mode after a failed mode read", async () => {
        const amount = 1338;
        const cardId = "mode-read";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "4848", mode: 0 }]);
        const spend = { ...authorization.json.body.spend, cardId, amount, authorizedAmount: amount };
        const requested = await appClient.index.$post({
          ...authorization,
          json: { ...authorization.json, body: { ...authorization.json.body, id: cardId, spend } },
        });
        await database.update(cards).set({ mode: 1 }).where(eq(cards.id, cardId));
        const error = new Error("redis down");
        vi.spyOn(redis, "get").mockRejectedValueOnce(error);
        const created = {
          ...authorization,
          json: { ...authorization.json, action: "created", body: { ...authorization.json.body, id: cardId, spend } },
        } as const;

        const failed = await appClient.index.$post(created);
        const response = await appClient.index.$post(created);

        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
        const { input } = await publicClient.getTransaction({ hash: transaction?.hashes[0] as Hex });

        expect(requested.status).toBe(200);
        expect(failed.status).toBe(500);
        expect(response.status).toBe(200);
        expect(transaction?.hashes).toHaveLength(1);
        expect(decodeFunctionData({ abi: exaPluginAbi, data: input }).functionName).toBe("collectDebit");
      });

      it("clears with transaction update", async () => {
        const amount = 100;
        const update = 50;
        const createdAt = new Date().toISOString();

        const cardId = "tUpdate";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "8888", mode: 1 }]);
        const createResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: { ...authorization.json.body.spend, cardId, amount, localAmount: amount, authorizedAt: createdAt },
            },
          },
        });

        const updatedAt = new Date(new Date(createdAt).getTime() + 1000 * 30).toISOString();
        const updateResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "updated",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...authorization.json.body.spend,
                amount: amount + update,
                authorizationUpdateAmount: update,
                authorizedAt: updatedAt,
                cardId,
                localAmount: amount + update,
              },
            },
          },
        });

        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
        await Promise.all(
          (transaction?.hashes ?? []).map((txHash) =>
            publicClient.waitForTransactionReceipt({ hash: txHash as Hex, confirmations: 0 }),
          ),
        );

        expect(createResponse.status).toBe(200);
        expect(updateResponse.status).toBe(200);

        expect(transaction?.payload).toMatchObject({
          bodies: [
            {
              action: "created",
              createdAt,
              body: {
                spend: {
                  merchantCity: "buenos aires",
                  merchantCountry: "AR",
                  merchantName: "99999",
                },
              },
            },
            { action: "updated", createdAt: updatedAt, body: { spend: { amount: amount + update } } },
          ],
        });
      });

      it("clears repeated transaction updates", async () => {
        const amount = 77;
        const update = 22;
        const authorizedAt = new Date().toISOString();

        const cardId = "tRepeatedUpdate";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "8888", mode: 0 }]);
        const createResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: { ...authorization.json.body.spend, cardId, amount, localAmount: amount, authorizedAt },
            },
          },
        });

        const statuses: number[] = [];
        for (const [index, id] of ["update-first", "update-second"].entries()) {
          const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
          await publicClient.waitForTransactionReceipt({ hash: transaction?.hashes[index] as Hex, confirmations: 0 });
          const response = await appClient.index.$post({
            ...authorization,
            json: {
              ...authorization.json,
              id,
              action: "updated",
              body: {
                ...authorization.json.body,
                id: cardId,
                spend: {
                  ...authorization.json.body.spend,
                  amount: amount + update * (index + 1),
                  authorizationUpdateAmount: update,
                  authorizedAt,
                  cardId,
                  localAmount: amount + update * (index + 1),
                },
              },
            },
          });
          statuses.push(response.status);
        }

        expect(createResponse.status).toBe(200);
        expect(statuses).toEqual([200, 200]);
        expect(captureException).not.toHaveBeenCalled();

        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });

        expect(transaction).toMatchObject({
          hashes: [expect.any(String), expect.any(String), expect.any(String)],
        });
      });

      it("clears installments", async () => {
        const amount = 120;

        const cardId = "splits";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "6754", mode: 6 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: { ...authorization.json.body.spend, cardId, amount },
            },
          },
        });

        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
        const purchaseReceipt = await publicClient.waitForTransactionReceipt({
          hash: transaction?.hashes[0] as Hex,
          confirmations: 0,
        });

        expect(usdcToCollector(purchaseReceipt)).toBe(BigInt(amount * 1e4));
        expect(response.status).toBe(200);
      });

      it("collects installments", async () => {
        const amount = 1200;
        const cardId = "installments";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "6755", mode: 6 }]);
        const authorizedAt = new Date().toISOString();
        const authorized = Math.floor(new Date(authorizedAt).getTime() / 1000);
        const next = authorized - (authorized % MATURITY_INTERVAL) + MATURITY_INTERVAL;
        const first = next - authorized < MIN_BORROW_INTERVAL ? next + MATURITY_INTERVAL : next;
        const maturities = Array.from({ length: 6 }, (_, index) => BigInt(first + index * MATURITY_INTERVAL));
        const principals = () =>
          Promise.all(
            maturities.map((maturity) =>
              publicClient
                .readContract({
                  address: marketUSDCAddress,
                  abi: marketAbi,
                  functionName: "fixedBorrowPositions",
                  args: [maturity, account],
                })
                .then(([principal]) => principal),
            ),
          );
        const before = await principals();

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: { ...authorization.json.body.spend, cardId, amount, authorizedAt },
            },
          },
        });

        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
        const purchaseReceipt = await publicClient.waitForTransactionReceipt({
          hash: transaction?.hashes[0] as Hex,
          confirmations: 0,
        });
        const borrowed = parseEventLogs({ abi: marketAbi, eventName: "BorrowAtMaturity", logs: purchaseReceipt.logs });
        const after = await principals();

        expect(usdcToCollector(purchaseReceipt)).toBe(BigInt(amount * 1e4));
        expect(
          borrowed.map(({ address, args }) => ({
            address: parse(Address, address),
            borrower: args.borrower,
            maturity: args.maturity,
          })),
        ).toStrictEqual(
          maturities.map((maturity) => ({ address: parse(Address, marketUSDCAddress), borrower: account, maturity })),
        );
        expect(borrowed.every(({ args }) => args.assets > 0n)).toBe(true);
        expect(borrowed.reduce((total, { args }) => total + args.assets, 0n)).toBe(BigInt(amount * 1e4));
        expect(after.map((principal, index) => principal - (before[index] ?? 0n))).toStrictEqual(
          borrowed.map(({ args }) => args.assets),
        );
        expect(response.status).toBe(200);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("sends locale-aware card purchase notification", async () => {
        const sendPushNotification = sendPushNotificationMock;
        // @ts-expect-error mock implementation
        vi.spyOn(keeper, "exaSend").mockImplementation(async (...args) => {
          await args[2]?.onHash?.(zeroHash as Hash);
        });
        const localAmount = 123_456;
        const cardId = "locale-notify";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "9999", mode: 0 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: { ...authorization.json.body.spend, cardId, localAmount, localCurrency: "ars" },
            },
          },
        });

        expect(response.status).toBe(200);
        expect(sendPushNotification).toHaveBeenCalledWith({
          userId: account,
          headings: t("Card purchase •••• {{lastFour}}", { lastFour: "9999" }),
          contents: t("{{amount}} at {{merchantName}}. Paid in {{count}} installments", {
            count: 0,
            amount: f(localAmount / 100, "ARS"),
            merchantName: authorization.json.body.spend.merchantName,
          }),
          idempotencyKey: v5(`https://exact.ly/card-purchase/${authorization.json.id}`, v5.URL),
          topic: `card-purchase/${cardId}`,
        });
      });

      it.each([
        [
          "BR",
          990,
          t("You paid about {{extra}} extra", { extra: f(9.9 - 9.9 / 1.133, "USD") }),
          "You paid about $1.16 extra",
          t(
            "{{amount}} at {{merchantName}}. Paid in {{count}} installments. This purchase was charged in dollars instead of local currency. Next time, choose local currency to pay about {{price}}",
            { count: 0, amount: f(9.9, "USD"), merchantName: "99999", price: f(9.9 / 1.133, "USD") },
          ),
          "$9.90 at 99999. Paid with USDC. This purchase was charged in dollars instead of local currency. Next time, choose local currency to pay about $8.74",
        ],
        [
          "IT",
          1000,
          t("You paid {{low}} to {{high}} extra", { low: f(10 - 10 / 1.029, "USD"), high: f(10 - 10 / 1.179, "USD") }),
          "You paid $0.28 to $1.52 extra",
          t(
            "{{amount}} at {{merchantName}}. Paid in {{count}} installments. This purchase was charged in dollars instead of local currency. Next time, choose local currency to pay less",
            { count: 0, amount: f(10, "USD"), merchantName: "99999", price: undefined },
          ),
          "$10.00 at 99999. Paid with USDC. This purchase was charged in dollars instead of local currency. Next time, choose local currency to pay less",
        ],
      ])("warns when %s merchant charges in dollars", async (country, amount, headings, heading, contents, content) => {
        const cardId = `converted-notify-${country}`;
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "9999", mode: 0 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...authorization.json.body.spend,
                cardId,
                amount,
                authorizedAmount: amount,
                localAmount: amount,
                authorizationMethod: "Normal presentment",
                merchantCountry: country,
              },
            },
          },
        });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
        expect(transaction?.payload).toMatchObject({
          bodies: [{ body: { spend: { authorizationMethod: "Normal presentment", merchantCountry: country } } }],
        });
        const receipt = await publicClient.waitForTransactionReceipt({
          hash: transaction?.hashes[0] as Hex,
          confirmations: 0,
        });
        expect(usdcToCollector(receipt)).toBe(BigInt(amount * 1e4));
        expect(captureException).not.toHaveBeenCalled();
        expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
          userId: account,
          headings,
          contents,
          idempotencyKey: v5(`https://exact.ly/card-purchase/${authorization.json.id}`, v5.URL),
          topic: `card-purchase/${cardId}`,
        });
        expect(sendPushNotificationMock.mock.calls[0]?.[0].headings.en).toBe(heading);
        expect(sendPushNotificationMock.mock.calls[0]?.[0].contents.en).toBe(content);
      });

      it("captures card purchase notification errors", async () => {
        const error = new Error("push failed");
        sendPushNotificationMock.mockRejectedValueOnce(error);
        // @ts-expect-error mock implementation
        vi.spyOn(keeper, "exaSend").mockImplementation(async (...args) => {
          await args[2]?.onHash?.(zeroHash as Hash);
        });
        const cardId = "locale-notify-error";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "9999", mode: 0 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: { ...authorization.json.body.spend, cardId },
            },
          },
        });

        await vi.waitUntil(
          () => vi.mocked(captureException).mock.calls.some(([captured]) => captured === error),
          15_000,
        );

        expect(captureException).toHaveBeenCalledWith(error, { level: "error" });
        expect(response.status).toBe(200);
      });

      it("captures card purchase feedback errors", async () => {
        const error = new Error("feedback failed");
        vi.spyOn(sardine, "feedback").mockRejectedValueOnce(error);
        // @ts-expect-error mock implementation
        vi.spyOn(keeper, "exaSend").mockImplementation(async (...args) => {
          await args[2]?.onHash?.(zeroHash as Hash);
        });
        const cardId = "locale-feedback-error";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "9999", mode: 0 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: { ...authorization.json.body.spend, cardId },
            },
          },
        });

        await vi.waitUntil(
          () => vi.mocked(captureException).mock.calls.some(([captured]) => captured === error),
          15_000,
        );

        expect(captureException).toHaveBeenCalledWith(error, { level: "error" });
        expect(response.status).toBe(200);
      });

      it("appends overlapping attempts once", async () => {
        const cardId = "overlapping-attempts";
        const authorizedAt = new Date().toISOString();
        const attempt = (id: string, amount: number) => ({
          ...authorization.json,
          id,
          action: "created" as const,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, amount, authorizedAt },
          },
        });
        const existing = { ...attempt("existing", 70), createdAt: authorizedAt };
        const attempts = [attempt("first", 80), attempt("second", 90)];
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "9999", mode: 0 }]);
        await database
          .insert(transactions)
          .values([
            { id: cardId, cardId, hashes: [amountHash(700_000n)], payload: { bodies: [existing], type: "panda" } },
          ]);
        const track = vi.spyOn(segment, "track");
        const feedback = vi.spyOn(sardine, "feedback");
        const pending: (() => unknown)[] = [];
        let appended: Promise<unknown> | undefined;
        const sent = Promise.withResolvers<boolean>();
        // @ts-expect-error mock implementation
        vi.spyOn(keeper, "exaSend").mockImplementation(async (...args) => {
          const hash = amountHash(args[1].args?.[0] as bigint);
          pending.push(() => args[2]?.onHash?.(hash));
          sent.resolve(true);
          if (pending.length === attempts.length)
            appended = Promise.all([...pending, ...pending].map((append) => append()));
          await appended;
        });

        const responses = await Promise.all(
          attempts.map(async (json, index) => {
            if (index > 0) await sent.promise;
            return appClient.index.$post({ ...authorization, json });
          }),
        );
        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
        const bodies = new Map<string, unknown>(
          [
            existing,
            ...attempts.map((json) => ({
              ...json,
              createdAt: authorizedAt,
              chainId: chain.id,
              sentAt: expect.any(String) as string,
              signed: Math.floor(new Date(authorizedAt).getTime() / 1000),
              whole: String(json.body.spend.amount * 10_000),
            })),
          ].map((body) => [amountHash(BigInt(body.body.spend.amount) * 10_000n), body]),
        );

        expect(responses.map(({ status }) => status)).toStrictEqual([200, 200]);
        await expect(Promise.all(responses.map((response) => response.json()))).resolves.toStrictEqual([
          { code: "ok" },
          { code: "ok" },
        ]);
        expect(captureException).not.toHaveBeenCalled();
        expect(track).not.toHaveBeenCalled();
        expect(sendPushNotificationMock).toHaveBeenCalledTimes(2);
        expect(feedback).toHaveBeenCalledTimes(2);
        for (const call of [1, 2]) {
          expect(sendPushNotificationMock).toHaveBeenNthCalledWith(call, {
            userId: account,
            headings: t("Card purchase •••• {{lastFour}}", { lastFour: "9999" }),
            contents: t("{{amount}} at {{merchantName}}. Paid in {{count}} installments", {
              count: 0,
              amount: f(authorization.json.body.spend.localAmount / 100, authorization.json.body.spend.localCurrency),
              merchantName: authorization.json.body.spend.merchantName,
            }),
            idempotencyKey: expect.any(String) as string,
            topic: `card-purchase/${cardId}`,
          });
          expect(feedback).toHaveBeenNthCalledWith(call, {
            kind: "issuing",
            customer: { id: "cred" },
            transaction: { id: cardId },
            feedback: { type: "authorization", status: "approved" },
          });
        }
        expect(
          sendPushNotificationMock.mock.calls.map(([{ idempotencyKey }]) => idempotencyKey).toSorted(),
        ).toStrictEqual(attempts.map(({ id }) => v5(`https://exact.ly/card-purchase/${id}`, v5.URL)).toSorted());
        expect(transaction?.hashes[0]).toBe(amountHash(700_000n));
        expect(transaction?.hashes.toSorted()).toStrictEqual([...bodies.keys()].toSorted());
        expect(transaction).toStrictEqual({
          id: cardId,
          cardId,
          credentialId: null,
          hashes: transaction?.hashes,
          payload: { type: "panda", bodies: transaction?.hashes.map((hash) => bodies.get(hash)) },
        });
      });

      it("fails when the transaction belongs to another card", async () => {
        const cardId = "mismatched-card";
        const hash = padHex("0xb1", { size: 32 });
        await database.insert(cards).values([
          { id: cardId, credentialId: "cred", tenant: "OP", lastFour: "9998", mode: 0 },
          { id: "other-card", credentialId: "cred", tenant: "OP", lastFour: "9997", mode: 0 },
        ]);
        await database
          .insert(transactions)
          .values([
            { id: "mismatched", cardId: "other-card", hashes: [zeroHash], payload: { bodies: [], type: "panda" } },
          ]);
        let failure: unknown;
        // @ts-expect-error mock implementation
        vi.spyOn(keeper, "exaSend").mockImplementation(async (...args) => {
          failure = await Promise.resolve(args[2]?.onHash?.(hash)).catch((error: unknown) => error);
        });

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: { ...authorization.json.body, id: "mismatched", spend: { ...authorization.json.body.spend, cardId } },
          },
        });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(captureException).not.toHaveBeenCalled();
        expect(failure).toStrictEqual(new Error("transaction card mismatch"));
        await expect(
          database.query.transactions.findFirst({ where: eq(transactions.id, "mismatched") }),
        ).resolves.toStrictEqual({
          id: "mismatched",
          cardId: "other-card",
          credentialId: null,
          hashes: [zeroHash],
          payload: { bodies: [], type: "panda" },
        });
      });

      it("fails with transaction timeout", async () => {
        const error = new Error("timeout");
        const track = vi.spyOn(segment, "track").mockReturnValue();
        const exaSend = vi.spyOn(keeper, "exaSend").mockImplementation(async (...args) => {
          const options = args[2];
          await options?.onHash?.(zeroHash as Hash);
          throw error;
        });

        const cardId = "timeout";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "7777", mode: 6 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: { ...authorization.json.body.spend, cardId, amount: 60 },
            },
          },
        });

        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });

        expect(exaSend).toHaveBeenCalledOnce();
        expect(exaSend.mock.calls[0]?.[0]).toMatchObject({
          name: "collect credit",
          op: "exa.collect",
          attributes: { account },
        });
        expect(exaSend.mock.calls[0]?.[1]).toMatchObject({
          address: account,
          functionName: "collectCredit",
          args: [expect.any(BigInt), 600_000n, expect.any(BigInt), expect.any(BigInt), expect.any(String)],
        });
        expect(track).toHaveBeenCalledWith({
          userId: account,
          event: "TransactionRejected",
          properties: {
            cardId,
            cardMode: 6,
            declinedReason: "collection:created:collectCredit:timeout",
            id: cardId,
            reasonName: "Error",
            source: null,
            updated: false,
            usdAmount: 0.6,
            merchant: {
              name: authorization.json.body.spend.merchantName,
              category: authorization.json.body.spend.merchantCategory,
              city: authorization.json.body.spend.merchantCity,
              country: authorization.json.body.spend.merchantCountry,
            },
          },
        });
        expect(track).toHaveBeenCalledWith({
          userId: account,
          event: "PandaCollectionFailed",
          properties: {
            action: "created",
            amount: 60,
            authorizedAmount: authorization.json.body.spend.authorizedAmount,
            cardId,
            cardMode: 6,
            functionName: "collectCredit",
            id: cardId,
            knownTransaction: true,
            merchant: {
              name: authorization.json.body.spend.merchantName,
              category: authorization.json.body.spend.merchantCategory,
              city: authorization.json.body.spend.merchantCity,
              country: authorization.json.body.spend.merchantCountry,
            },
            reason: "timeout",
            reasonName: "Error",
            settlement: false,
            usdAmount: 0.6,
            source: null,
            webhookId: authorization.json.id,
          },
        });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, expect.objectContaining({ level: "fatal" }));
        expect(transaction).toBeDefined();
        expect(transaction?.hashes).toContain(zeroHash);
        expect(spendFromPayload(transaction?.payload)).toMatchObject({ amount: 60, cardId });
        expect(response.status).toBe(569);
        await expect(response.text()).resolves.toBe("timeout");
      });

      it("fails with keeper timeout in debit flow", async () => {
        const waitForTransactionReceipt = publicClient.waitForTransactionReceipt;
        const waitForReceipt = vi
          .spyOn(publicClient, "waitForTransactionReceipt")
          .mockImplementation((parameters) => waitForTransactionReceipt({ ...parameters, timeout: 110 }));
        const sendRawTransaction = vi.spyOn(publicClient, "sendRawTransaction").mockResolvedValue("0x");
        const exaSend = vi.spyOn(keeper, "exaSend");

        const cardId = "timeout-debit";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "7171", mode: 0 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: { ...authorization.json.body.spend, cardId, amount: 61 },
            },
          },
        });

        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });

        expect(exaSend).toHaveBeenCalledOnce();
        expect(exaSend.mock.calls[0]?.[1]).toMatchObject({
          address: account,
          functionName: "collectDebit",
          args: [610_000n, expect.any(BigInt), expect.any(String)],
        });
        expect(waitForReceipt).toHaveBeenCalledOnce();
        expect(sendRawTransaction).toHaveBeenCalled();
        expect(captureException).toHaveBeenCalledTimes(2);
        expect(captureException).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({ name: "WaitForTransactionReceiptTimeoutError" }),
          expect.objectContaining({ level: "error", fingerprint: ["{{ default }}", "unknown"] }),
        );
        expect(captureException).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({ name: "WaitForTransactionReceiptTimeoutError" }),
          expect.objectContaining({ level: "fatal" }),
        );
        expect(transaction).toBeDefined();
        expect(transaction?.hashes).toHaveLength(1);
        expect(spendFromPayload(transaction?.payload)).toMatchObject({ amount: 61, cardId });
        expect(response.status).toBe(569);
        await expect(response.text()).resolves.toContain("Timed out while waiting for transaction");
      });

      it("fails with transaction revert", async () => {
        vi.spyOn(publicClient, "waitForTransactionReceipt").mockResolvedValue({
          ...receipt,
          status: "reverted",
          logs: [],
        });

        const cardId = "revert";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "8888", mode: 5 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: { ...authorization.json.body.spend, cardId, amount: 70 },
            },
          },
        });

        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });

        expect(captureException).toHaveBeenNthCalledWith(
          1,
          expect.any(BaseError),
          expect.objectContaining({ level: "error", fingerprint: ["{{ default }}", "unknown"] }),
        );
        expect(captureException).toHaveBeenNthCalledWith(
          2,
          expect.any(BaseError),
          expect.objectContaining({ level: "fatal" }),
        );
        expect(transaction).toBeDefined();
        expect(response.status).toBe(569);
        expect(hookQueue.enqueue).not.toHaveBeenCalled();
      });

      it("returns ok on replay", async () => {
        const cardId = "replay-collect";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "9999", mode: 0 }]);

        const authorizedAt = new Date().toISOString();
        const json = {
          ...authorization.json,
          action: "created" as const,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, amount: 50, authorizedAt },
          },
        };

        const first = await appClient.index.$post({ ...authorization, json });
        const tx = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
        await publicClient.waitForTransactionReceipt({ hash: tx?.hashes[0] as Hex, confirmations: 0 });
        expect(first.status).toBe(200);

        const second = await appClient.index.$post({ ...authorization, json });

        expect(second.status).toBe(200);
        expect(captureException).toHaveBeenCalledExactlyOnceWith(
          expect.any(BaseError),
          expect.objectContaining({ level: "error", fingerprint: ["{{ default }}", "Replay"] }),
        );
      });

      it("stores the transaction when the first write fails", async () => {
        const cardId = "store-retry";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "9999", mode: 0 }]);
        failTransactionWrites(1);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: { ...authorization.json.body.spend, cardId, amount: 51 },
            },
          },
        });
        const tx = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
        const receipt = await publicClient.waitForTransactionReceipt({ hash: tx?.hashes[0] as Hex, confirmations: 0 });

        expect(response.status).toBe(200);
        expect(tx?.hashes).toHaveLength(1);
        expect(usdcToCollector(receipt)).toBe(510_000n);
      });

      it("stores the transaction on replay when every write failed", async () => {
        const cardId = "store-replay";
        const { json, authorizedAt } = await failCreated(cardId, 50);
        const publish = vi.spyOn(redis, "publish");

        const response = await appClient.index.$post({ ...authorization, json });
        const tx = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
        const receipt = await publicClient.waitForTransactionReceipt({ hash: tx?.hashes[0] as Hex, confirmations: 0 });

        expect(response.status).toBe(200);
        expect(tx?.hashes).toHaveLength(1);
        expect(usdcToCollector(receipt)).toBe(500_000n);
        expect(spendFromPayload(tx?.payload)).toBeDefined();
        await expect(ledger(500_000n, authorizedAt)).resolves.toHaveLength(1);
        expect(publish).toHaveBeenCalledWith("card", JSON.stringify({ account }));
      });

      it("returns ok when every write fails without authorization time", async () => {
        const cardId = "store-no-authorized-at";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "9999", mode: 0 }]);
        failTransactionWrites(4);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: { ...authorization.json.body.spend, cardId, amount: 53 },
            },
          },
        });

        expect(response.status).toBe(200);
        await expect(
          database.query.transactions.findFirst({ where: eq(transactions.id, cardId) }),
        ).resolves.toBeUndefined();
        expect(captureException).toHaveBeenCalledWith(expect.any(DrizzleQueryError), { level: "error" });
      });

      it("returns ok without retrying when a write fails for good", async () => {
        const cardId = "store-permanent";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "9999", mode: 0 }]);
        const writes = failTransactionWrites(4, "22P05");

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: { ...authorization.json.body.spend, cardId, amount: 54, authorizedAt: new Date().toISOString() },
            },
          },
        });

        expect(response.status).toBe(200);
        expect(writes.mock.calls.filter(([table]) => table === transactions)).toHaveLength(1);
        await expect(
          database.query.transactions.findFirst({ where: eq(transactions.id, cardId) }),
        ).resolves.toBeUndefined();
        expect(captureException).toHaveBeenCalledWith(expect.any(DrizzleQueryError), { level: "error" });
      });

      it.each([
        { label: "an error", error: new Error("lookup failed"), cardId: "replay-lookup-failure", amount: 55 },
        { label: "a non-error", error: "lookup failed", cardId: "replay-lookup-failure-raw", amount: 63 },
      ])("returns 569 when the replay lookup fails with $label", async ({ error, cardId, amount }) => {
        const { json } = await failCreated(cardId, amount);
        vi.spyOn(publicClient, "getContractEvents").mockRejectedValueOnce(error);

        const response = await appClient.index.$post({ ...authorization, json });

        expect(response.status).toBe(569);
        await expect(response.text()).resolves.toBe("lookup failed");
        expect(captureException).toHaveBeenCalledWith(error, { level: "error" });
      });

      it("returns 569 when the replay finds no collection", async () => {
        const cardId = "replay-no-collection";
        const { json } = await failCreated(cardId, 56);
        vi.spyOn(publicClient, "getContractEvents").mockResolvedValueOnce([]);

        const response = await appClient.index.$post({ ...authorization, json });

        expect(response.status).toBe(569);
        expect(captureException).toHaveBeenCalledWith(new Error("collection not found"), { level: "error" });
        await expect(
          database.query.transactions.findFirst({ where: eq(transactions.id, cardId) }),
        ).resolves.toBeUndefined();
      });

      it("returns ok when the replay finds no collection for a known transaction", async () => {
        const cardId = "replay-no-collection-known";
        const { json } = await failCreated(cardId, 57);
        await database.insert(transactions).values([
          {
            id: cardId,
            cardId,
            hashes: [zeroHash],
            payload: { bodies: [{ action: "updated", id: "other" }], type: "panda" },
          },
        ]);
        vi.spyOn(publicClient, "getContractEvents").mockResolvedValueOnce([]);

        const response = await appClient.index.$post({ ...authorization, json });

        expect(response.status).toBe(200);
        expect(captureException).toHaveBeenCalledWith(new Error("collection not found"), { level: "error" });
        await expect(
          database.query.transactions.findFirst({ where: eq(transactions.id, cardId) }),
        ).resolves.toMatchObject({ hashes: [zeroHash] });
      });

      it("skips the repair when another transaction holds the collection", async () => {
        const cardId = "replay-other-transaction";
        const { json, authorizedAt } = await failCreated(cardId, 58);
        const logs = await ledger(580_000n, authorizedAt);
        const hash = logs[0]?.transactionHash ?? zeroHash;

        expect(hash).not.toBe(zeroHash);

        await database.insert(transactions).values([
          {
            id: "replay-owner",
            cardId,
            hashes: [hash],
            payload: { bodies: [], type: "panda" },
          },
        ]);

        const response = await appClient.index.$post({ ...authorization, json });

        expect(response.status).toBe(200);
        expect(captureException).toHaveBeenCalledWith(new Error("collection already stored"), { level: "error" });
        await expect(
          database.query.transactions.findFirst({ where: eq(transactions.id, cardId) }),
        ).resolves.toBeUndefined();
      });

      it("skips the repair when the transaction belongs to another card", async () => {
        const cardId = "replay-other-card";
        const { json } = await failCreated(cardId, 59);
        await database
          .insert(cards)
          .values([{ id: "replay-other-card-owner", credentialId: "cred", tenant: "OP", lastFour: "9999", mode: 0 }]);
        await database.insert(transactions).values([
          {
            id: cardId,
            cardId: "replay-other-card-owner",
            hashes: [zeroHash],
            payload: { bodies: [], type: "panda" },
          },
        ]);

        const response = await appClient.index.$post({ ...authorization, json });

        expect(response.status).toBe(200);
        await expect(
          database.query.transactions.findFirst({ where: eq(transactions.id, cardId) }),
        ).resolves.toMatchObject({ cardId: "replay-other-card-owner", hashes: [zeroHash] });
      });

      it("returns 569 when the repair write fails", async () => {
        const cardId = "replay-write-failure";
        const { json } = await failCreated(cardId, 61);
        failTransactionWrites(1);

        const response = await appClient.index.$post({ ...authorization, json });

        expect(response.status).toBe(569);
        expect(captureException).toHaveBeenCalledWith(expect.any(DrizzleQueryError), { level: "error" });
        await expect(
          database.query.transactions.findFirst({ where: eq(transactions.id, cardId) }),
        ).resolves.toBeUndefined();
      });

      it("returns ok when the repair write fails for good", async () => {
        const cardId = "replay-write-permanent";
        const { json } = await failCreated(cardId, 62);
        failTransactionWrites(1, "22P05");

        const response = await appClient.index.$post({ ...authorization, json });

        expect(response.status).toBe(200);
        expect(captureException).toHaveBeenCalledWith(expect.any(DrizzleQueryError), { level: "error" });
      });

      it("returns ok on replay of a collection stored without network", async () => {
        const cardId = "replay-legacy";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "9998", mode: 0 }]);

        const json = {
          ...authorization.json,
          action: "created" as const,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, amount: 40, authorizedAt: new Date().toISOString() },
          },
        };

        const first = await appClient.index.$post({ ...authorization, json });
        expect(first.status).toBe(200);
        const tx = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
        await publicClient.waitForTransactionReceipt({ hash: tx?.hashes[0] as Hex, confirmations: 0 });
        await database
          .update(transactions)
          .set({ payload: { type: "panda", bodies: [{ ...json, createdAt: new Date().toISOString() }] } })
          .where(eq(transactions.id, cardId));
        vi.mocked(Panda.signIssuerOp).mockClear();

        const second = await appClient.index.$post({ ...authorization, json });

        expect(second.status).toBe(200);
        expect(vi.mocked(Panda.signIssuerOp).mock.calls.map((parameters) => parameters[3])).toStrictEqual([chain.id]);
        expect(captureException).toHaveBeenCalledExactlyOnceWith(
          expect.any(BaseError),
          expect.objectContaining({ level: "error", fingerprint: ["{{ default }}", "Replay"] }),
        );
      });

      it("fails with unexpected error", async () => {
        vi.spyOn(publicClient, "estimateContractGas").mockRejectedValue(new Error("Unexpected Error"));

        const cardId = "unexpected";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "8888", mode: 4 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: { ...authorization.json.body.spend, cardId, amount: 90 },
            },
          },
        });

        expect(captureException).toHaveBeenCalledWith(
          new Error("Unexpected Error"),
          expect.objectContaining({ level: "error", fingerprint: ["{{ default }}", "unknown"] }),
        );
        expect(response.status).toBe(569);
      });

      describe("with drain proposal", () => {
        beforeAll(async () => {
          await execute(
            encodeFunctionData({
              abi: exaPluginAbi,
              functionName: "propose",
              args: [
                marketUSDCAddress,
                420_000_000n - 1n,
                ProposalType.Withdraw,
                encodeAbiParameters([{ type: "address" }], [owner.account.address]),
              ],
            }),
          );
        });

        it("clears debit", async () => {
          const amount = 180;
          await database
            .insert(cards)
            .values([{ id: "drain-coll", credentialId: "cred", tenant: "OP", lastFour: "5678", mode: 0 }]);

          const response = await appClient.index.$post({
            ...authorization,
            json: {
              ...authorization.json,
              action: "created",
              body: {
                ...authorization.json.body,
                id: "drain-coll",
                spend: { ...authorization.json.body.spend, cardId: "drain-coll", amount },
              },
            },
          });

          expect(response.status).toBe(200);
        });
      });
    });
  });

  describe("refund and reversal", () => {
    it("enqueues reversals", async () => {
      const webhook = crypto.randomUUID();
      const amount = 2073;
      const id = "reversal-enqueued";
      await database
        .insert(transactions)
        .values([{ id, cardId: "card", hashes: [zeroHash], payload: { bodies: [], type: "panda" } }]);
      const updatedAt = new Date().toISOString();

      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: webhook,
          action: "updated",
          body: {
            ...authorization.json.body,
            id,
            spend: {
              ...authorization.json.body.spend,
              cardId: "card",
              authorizationUpdateAmount: -amount,
              authorizedAt: updatedAt,
              status: "reversed",
            },
          },
        },
      });

      const timestamp =
        Math.floor(new Date(updatedAt).getTime() / 1000) -
        Number(BigInt(`0x${webhook.replaceAll(/[^0-9a-f]/g, "")}`) % 3600n);
      expect(refund.enqueue).toHaveBeenCalledExactlyOnceWith(
        {
          account,
          amount: amount * 10_000,
          signature: await Panda.signIssuerOp({ account, amount: BigInt(amount) * -10_000n, timestamp }, issuer),
          tenant: "OP",
          timestamp,
        },
        webhook,
      );
      expect(response.status).toBe(200);
    });

    it("enqueues refunds", async () => {
      const webhook = crypto.randomUUID();
      const amount = 2000;
      const id = "refund-enqueued";
      const createdAt = new Date().toISOString();

      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: webhook,
          action: "completed",
          body: {
            ...authorization.json.body,
            id,
            spend: {
              ...authorization.json.body.spend,
              cardId: "card",
              amount: -amount,
              localAmount: -amount,
              authorizedAmount: -amount,
              authorizedAt: createdAt,
              postedAt: new Date(new Date(createdAt).getTime() + 1000 * 30).toISOString(),
              status: "completed",
            },
          },
        },
      });

      const timestamp =
        Math.floor(new Date(createdAt).getTime() / 1000) -
        Number(BigInt(`0x${webhook.replaceAll(/[^0-9a-f]/g, "")}`) % 3600n);
      expect(refund.enqueue).toHaveBeenCalledExactlyOnceWith(
        {
          account,
          amount: amount * 10_000,
          signature: await Panda.signIssuerOp({ account, amount: BigInt(amount) * -10_000n, timestamp }, issuer),
          tenant: "OP",
          timestamp,
        },
        webhook,
      );
      expect(response.status).toBe(200);
    });

    it("verifies panda signatures", async () => {
      const webhook = crypto.randomUUID();
      const amount = 2000;
      const createdAt = new Date().toISOString();

      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: webhook,
          action: "completed",
          body: {
            ...authorization.json.body,
            id: "refund-signed",
            spend: {
              ...authorization.json.body.spend,
              cardId: "card",
              amount: -amount,
              localAmount: -amount,
              authorizedAmount: -amount,
              authorizedAt: createdAt,
              postedAt: new Date(new Date(createdAt).getTime() + 1000 * 30).toISOString(),
              signature: await Panda.signIssuerOp(
                { account, amount: BigInt(amount) * -10_000n, timestamp: 1_700_000_100 },
                issuer,
              ),
              status: "completed",
              timestamp: 1_700_000_100,
            },
          },
        },
      });

      expect(refund.enqueue).toHaveBeenCalledExactlyOnceWith(expect.anything(), webhook);
      expect(captureException).not.toHaveBeenCalled();
      expect(response.status).toBe(200);
    });

    it("captures invalid panda signatures and enqueues anyway", async () => {
      const webhook = crypto.randomUUID();
      const amount = 2000;
      const createdAt = new Date().toISOString();

      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: webhook,
          action: "completed",
          body: {
            ...authorization.json.body,
            id: "refund-invalid",
            spend: {
              ...authorization.json.body.spend,
              cardId: "card",
              amount: -amount,
              localAmount: -amount,
              authorizedAmount: -amount,
              authorizedAt: createdAt,
              postedAt: new Date(new Date(createdAt).getTime() + 1000 * 30).toISOString(),
              signature: await Panda.signIssuerOp(
                { account, amount: BigInt(amount) * -10_000n, timestamp: 1_700_000_099 },
                issuer,
              ),
              status: "completed",
              timestamp: 1_700_000_100,
            },
          },
        },
      });

      expect(refund.enqueue).toHaveBeenCalledExactlyOnceWith(expect.anything(), webhook);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: "invalid panda signature" }),
        { level: "error" },
      );
      expect(response.status).toBe(200);
    });

    it("captures panda signatures without timestamp and enqueues anyway", async () => {
      const webhook = crypto.randomUUID();
      const amount = 2000;
      const createdAt = new Date().toISOString();

      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: webhook,
          action: "completed",
          body: {
            ...authorization.json.body,
            id: "refund-untimed", // cspell:ignore untimed
            spend: {
              ...authorization.json.body.spend,
              cardId: "card",
              amount: -amount,
              localAmount: -amount,
              authorizedAmount: -amount,
              authorizedAt: createdAt,
              postedAt: new Date(new Date(createdAt).getTime() + 1000 * 30).toISOString(),
              signature: "0x5678",
              status: "completed",
            },
          },
        },
      });

      expect(refund.enqueue).toHaveBeenCalledExactlyOnceWith(expect.anything(), webhook);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: "timestamp not found" }),
        { level: "error" },
      );
      expect(response.status).toBe(200);
    });

    it("captures panda signature verification errors and enqueues anyway", async () => {
      const webhook = crypto.randomUUID();
      const amount = 2000;
      const createdAt = new Date().toISOString();

      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: webhook,
          action: "completed",
          body: {
            ...authorization.json.body,
            id: "refund-malformed",
            spend: {
              ...authorization.json.body.spend,
              cardId: "card",
              amount: -amount,
              localAmount: -amount,
              authorizedAmount: -amount,
              authorizedAt: createdAt,
              postedAt: new Date(new Date(createdAt).getTime() + 1000 * 30).toISOString(),
              signature: "0x5678",
              status: "completed",
              timestamp: 1_700_000_100,
            },
          },
        },
      });

      expect(refund.enqueue).toHaveBeenCalledExactlyOnceWith(expect.anything(), webhook);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(Error), { level: "error" });
      expect(response.status).toBe(200);
    });

    it("fails refunds of programs without an issuer checker", async () => {
      const amount = 2000;
      const createdAt = new Date().toISOString();
      await database
        .insert(cards)
        .values([{ id: "base-no-checker", credentialId: "cred", tenant: "BASE", lastFour: "7778", mode: 0 }]);
      onTestFinished(async () => {
        await database.delete(cards).where(eq(cards.id, "base-no-checker"));
      });
      const { get } = chains; // eslint-disable-line @typescript-eslint/unbound-method
      vi.spyOn(chains, "get").mockImplementation((chainId) =>
        chainId === moonbeamDev.id ? undefined : get.call(chains, chainId),
      );

      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "completed",
          body: {
            ...authorization.json.body,
            id: "refund-no-checker",
            spend: {
              ...authorization.json.body.spend,
              cardId: "base-no-checker",
              amount: -amount,
              localAmount: -amount,
              authorizedAmount: -amount,
              authorizedAt: createdAt,
              postedAt: new Date(new Date(createdAt).getTime() + 1000 * 30).toISOString(),
              status: "completed",
            },
          },
        },
      });

      expect(response.status).toBe(569);
      await expect(response.json()).resolves.toStrictEqual({ code: `no issuer checker on ${moonbeamDev.id}` });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: `no issuer checker on ${moonbeamDev.id}` }),
        { level: "error", tags: { queue: "refund", job: "refund" }, extra: { id: authorization.json.id } },
      );
      expect(refund.enqueue).not.toHaveBeenCalled();
    });

    describe("with the shared refund queue", () => {
      const queued = createRefund(redis);
      const hook = createPandaHook({ ...dependencies, refund: queued });
      const client = testClient(hook.app);

      beforeAll(() => hook.ready);
      afterAll(() => queued.close());

      it("skips panda signatures of base program cards", async () => {
        const amount = 2000;
        const id = "abcdef-ba5e01";
        const createdAt = new Date().toISOString();
        await database
          .insert(cards)
          .values([{ id: "base-refund", credentialId: "cred", tenant: "BASE", lastFour: "7777", mode: 0 }]);
        const verify = vi.spyOn(panda, "verifyPandaSignature");
        const add = vi.spyOn(Queue.prototype, "add");
        onTestFinished(() => add.mockRestore());

        const response = await client.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            id,
            action: "completed",
            body: {
              ...authorization.json.body,
              id: "refund-base",
              spend: {
                ...authorization.json.body.spend,
                cardId: "base-refund",
                amount: -amount,
                localAmount: -amount,
                authorizedAmount: -amount,
                authorizedAt: createdAt,
                postedAt: new Date(new Date(createdAt).getTime() + 1000 * 30).toISOString(),
                signature: "0x5678",
                status: "completed",
                timestamp: 1_700_000_100,
              },
            },
          },
        });

        const timestamp =
          Math.floor(new Date(createdAt).getTime() / 1000) -
          Number(BigInt(`0x${id.replaceAll(/[^0-9a-f]/g, "")}`) % 3600n);
        const jobs = await Promise.all(add.mock.results.map(({ value }) => value as Promise<Job<Refund>>));
        const published = jobs.filter((job) => job.id === id);
        onTestFinished(async () => {
          await Promise.all(published.map((job) => job.remove().catch(() => undefined)));
        });

        expect(verify).not.toHaveBeenCalled();
        expect(published.map(({ data }) => data)).toStrictEqual([
          {
            account,
            amount: amount * 10_000,
            signature: await Panda.signIssuerOp(
              { account, amount: BigInt(amount) * -10_000n, timestamp },
              issuer,
              parse(Address, chains.get(moonbeamDev.id)?.issuerChecker),
              moonbeamDev.id,
            ),
            tenant: "BASE",
            timestamp,
            sentryBaggage: expect.any(String) as string,
            sentryTrace: expect.any(String) as string,
          },
        ]);
        expect(captureException).not.toHaveBeenCalled();
        expect(response.status).toBe(200);
      });
    });

    it("enqueues partial captures", async () => {
      const webhook = crypto.randomUUID();
      const id = "partial-enqueued";
      const createdAt = new Date().toISOString();

      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: webhook,
          action: "completed",
          body: {
            ...authorization.json.body,
            id,
            spend: {
              ...authorization.json.body.spend,
              cardId: "card",
              amount: 15,
              localAmount: 15,
              authorizedAmount: 20,
              authorizedAt: createdAt,
              postedAt: new Date(new Date(createdAt).getTime() + 1000 * 30).toISOString(),
              status: "completed",
            },
          },
        },
      });

      expect(refund.enqueue).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ account, amount: 50_000 }),
        webhook,
      );
      expect(response.status).toBe(200);
    });

    it("fails with spending transaction not found", async () => {
      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "updated",
          body: {
            ...authorization.json.body,
            id: "reversal-without-pending",
            spend: {
              ...authorization.json.body.spend,
              cardId: "card",
              authorizationUpdateAmount: -5,
              authorizedAt: new Date().toISOString(),
              status: "reversed",
            },
          },
        },
      });

      await expect(response.json()).resolves.toStrictEqual({ code: "transaction not found" });
      expect(response.status).toBe(553);
      expect(refund.enqueue).not.toHaveBeenCalled();
    });

    it.each([
      [-100, -100],
      [100, 300],
    ])("fails with unknown card on a settlement of %i", async (amount, authorizedAmount) => {
      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "completed",
          body: {
            ...authorization.json.body,
            id: "refund-unknown-card",
            spend: {
              ...authorization.json.body.spend,
              cardId: "ghost-card",
              amount,
              localAmount: amount,
              authorizedAmount,
              authorizedAt: new Date().toISOString(),
              postedAt: new Date().toISOString(),
              status: "completed",
            },
          },
        },
      });

      expect(response.status).toBe(500);
      expect(refund.enqueue).not.toHaveBeenCalled();
    });

    it("retries refunds that cannot be queued", async () => {
      const error = new Error("queue error");
      refund.enqueue.mockRejectedValueOnce(error);
      const exaSend = vi.spyOn(keeper, "exaSend");
      const track = vi.spyOn(segment, "track");

      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "completed",
          body: {
            ...authorization.json.body,
            id: "refund-enqueue-failure",
            spend: {
              ...authorization.json.body.spend,
              cardId: "card",
              amount: -100,
              localAmount: -100,
              authorizedAmount: -100,
              authorizedAt: new Date().toISOString(),
              postedAt: new Date().toISOString(),
              status: "completed",
            },
          },
        },
      });

      expect(response.status).toBe(569);
      await expect(response.json()).resolves.toStrictEqual({ code: "queue error" });
      expect(exaSend).not.toHaveBeenCalled();
      expect(track).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        level: "error",
        tags: { queue: "refund", job: "refund" },
        extra: { id: "abcdef-123456" },
      });
    });

    it("retries refunds that cannot be queued with non-error failures", async () => {
      refund.enqueue.mockRejectedValueOnce("queue unavailable");

      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "completed",
          body: {
            ...authorization.json.body,
            id: "refund-enqueue-non-error",
            spend: {
              ...authorization.json.body.spend,
              cardId: "card",
              amount: -100,
              localAmount: -100,
              authorizedAmount: -100,
              authorizedAt: new Date().toISOString(),
              postedAt: new Date().toISOString(),
              status: "completed",
            },
          },
        },
      });

      expect(response.status).toBe(569);
      await expect(response.json()).resolves.toStrictEqual({ code: "queue unavailable" });
      expect(captureException).toHaveBeenCalledExactlyOnceWith("queue unavailable", {
        level: "error",
        tags: { queue: "refund", job: "refund" },
        extra: { id: "abcdef-123456" },
      });
    });
  });

  describe("capture", () => {
    describe("with collateral", () => {
      beforeAll(async () => {
        await keeper.exaSend(
          { name: "mint usdc", op: "tx.mint" },
          { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [account, 100_000_000n] },
        );
        await keeper.exaSend(
          { name: "poke", op: "exa.poke" },
          { address: account, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
        );
      });

      afterEach(() => vi.restoreAllMocks());

      it("settles debit", async () => {
        const hold = 7;
        const capture = 7;

        const cardId = "settles-debit";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "8888", mode: 0 }]);
        const createResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: { ...authorization.json.body.spend, amount: hold, cardId, localAmount: hold },
            },
          },
        });
        const published = await listen(account);
        const completeResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...authorization.json.body.spend,
                amount: capture,
                authorizedAmount: hold,
                authorizedAt: new Date().toISOString(),
                postedAt: new Date().toISOString(),
                cardId,
                status: "completed",
              },
            },
          },
        });

        expect(createResponse.status).toBe(200);
        expect(completeResponse.status).toBe(200);

        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });

        expect(transaction).toMatchObject({
          hashes: [expect.any(String), zeroHash],
        });
        expect(spendFromPayload(transaction?.payload)).toBeDefined();
        expect(spendFromPayload(transaction?.payload, "completed")).toMatchObject({
          amount: capture,
          authorizedAmount: hold,
        });
        await vi.waitFor(() => expect(published).toHaveBeenCalledExactlyOnceWith("card"));
      });

      it("reports settlement collection failures", async () => {
        const hold = 7;
        const capture = 12;

        const cardId = "settlement-failure";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "8888", mode: 0 }]);
        const createdAt = new Date().toISOString();
        await database.insert(transactions).values([
          {
            id: cardId,
            cardId,
            hashes: [zeroHash],
            payload: {
              bodies: [{ action: "created", createdAt }],
              type: "panda",
            },
          },
        ]);

        const track = vi.spyOn(segment, "track").mockReturnValue();
        const updateUser = vi.spyOn(panda, "updateUser").mockResolvedValue(userResponseTemplate);
        vi.spyOn(keeper, "exaSend").mockRejectedValueOnce(new Error("settlement failed"));
        const spans: ReturnType<typeof spanToJSON>[] = [];
        const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
        onTestFinished(() => off?.());
        const completeResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...authorization.json.body.spend,
                amount: capture,
                authorizedAmount: hold,
                authorizedAt: createdAt,
                postedAt: new Date().toISOString(),
                cardId,
                status: "completed",
                userId: account,
              },
            },
          },
        });

        expect(completeResponse.status).toBe(569);
        expect(spans.find(({ name }) => name === "panda.tx.completed")).toMatchObject({
          status: "error",
          attributes: expect.objectContaining({ "sentry.status.message": "internal_error" }) as unknown,
        });
        expect(updateUser).not.toHaveBeenCalled();
        expect(pandaLogger).not.toHaveBeenCalledWith("suspicious-user:%j", expect.anything());
        expect(track).toHaveBeenCalledWith({
          userId: account,
          event: "TransactionRejected",
          properties: {
            cardId,
            cardMode: 0,
            declinedReason: "collection:completed:collectDebit:settlement failed",
            id: cardId,
            reasonName: "Error",
            source: null,
            updated: true,
            usdAmount: capture / 100,
            merchant: {
              name: authorization.json.body.spend.merchantName,
              category: authorization.json.body.spend.merchantCategory,
              city: authorization.json.body.spend.merchantCity,
              country: authorization.json.body.spend.merchantCountry,
            },
          },
        });
        expect(track).toHaveBeenCalledWith({
          userId: account,
          event: "PandaCollectionFailed",
          properties: {
            action: "completed",
            amount: capture,
            authorizedAmount: hold,
            cardId,
            cardMode: 0,
            functionName: "collectDebit",
            id: cardId,
            knownTransaction: true,
            merchant: {
              name: authorization.json.body.spend.merchantName,
              category: authorization.json.body.spend.merchantCategory,
              city: authorization.json.body.spend.merchantCity,
              country: authorization.json.body.spend.merchantCountry,
            },
            reason: "settlement failed",
            reasonName: "Error",
            settlement: true,
            usdAmount: capture / 100,
            source: null,
            webhookId: authorization.json.id,
          },
        });
        expect(captureException).toHaveBeenCalledWith(
          expect.objectContaining({ message: "settlement failed" }),
          expect.objectContaining({
            level: "fatal",
            fingerprint: ["{{ default }}", "panda.collection", "completed", "collectDebit", "unknown"],
            tags: expect.objectContaining({
              unhandled: true,
              "panda.failure": "collection",
              "panda.function": "collectDebit",
              "panda.reason": "settlement failed",
              "panda.reasonName": "Error",
              "panda.settlement": "true",
            }) as unknown,
            contexts: expect.objectContaining({
              pandaCollection: expect.objectContaining({
                action: "completed",
                cardId,
                knownTransaction: true,
                reason: "settlement failed",
                reasonName: "Error",
                transactionId: cardId,
              }) as unknown,
            }) as unknown,
          }),
        );
      });

      it("suspects over-capture collection failures", async () => {
        enableTracing();
        const hold = 100;
        const capture = 120;

        const cardId = "over-capture-fraud";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "8888", mode: 0 }]);
        const updateUser = vi.spyOn(panda, "updateUser").mockResolvedValue(userResponseTemplate);

        const createResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...authorization.json.body.spend,
                amount: hold,
                authorizedAmount: hold,
                cardId,
                localAmount: hold,
              },
            },
          },
        });
        expect(failedTraces).toStrictEqual([]);
        expect(captureException).not.toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ level: "fatal" }),
        );

        vi.spyOn(keeper, "exaSend").mockRejectedValueOnce(
          new BaseError("execution reverted", {
            cause: new ContractFunctionExecutionError(
              new ContractFunctionRevertedError({
                abi: auditorAbi,
                functionName: "checkBorrow",
                data: encodeErrorResult({ abi: auditorAbi, errorName: "InsufficientAccountLiquidity" }),
              }),
              { abi: auditorAbi, functionName: "checkBorrow", args: [] },
            ),
          }),
        );
        const completeResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...authorization.json.body.spend,
                amount: capture,
                authorizedAmount: hold,
                authorizedAt: new Date().toISOString(),
                postedAt: new Date().toISOString(),
                cardId,
                status: "completed",
                userId: account,
              },
            },
          },
        });

        expect(createResponse.status).toBe(200);
        expect(completeResponse.status).toBe(556);
        expect(updateUser).toHaveBeenCalledWith({ id: account, isActive: false });
        expect(pandaLogger).toHaveBeenCalledWith("suspicious-user:%j", {
          eventId: authorization.json.id,
          transactionId: cardId,
          userId: account,
          account,
          amount: capture,
        });
      });

      it("captures collection errors when transaction lookup fails", async () => {
        const cardId = "lookup-failure";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "8888", mode: 6 }]);

        const collectionError = new Error("collection failed");
        const lookupError = new Error("transaction lookup failed");
        const track = vi.spyOn(segment, "track").mockReturnValue();
        vi.spyOn(keeper, "exaSend").mockRejectedValueOnce(collectionError);
        const stored = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
        vi.spyOn(database.query.transactions, "findFirst")
          .mockResolvedValueOnce(stored)
          .mockRejectedValueOnce(lookupError);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "updated",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...authorization.json.body.spend,
                amount: 60,
                authorizationUpdateAmount: 60,
                authorizedAt: new Date().toISOString(),
                cardId,
                status: "pending",
              },
            },
          },
        });

        expect(response.status).toBe(569);
        expect(track).toHaveBeenCalledWith({
          userId: account,
          event: "PandaCollectionFailed",
          properties: expect.objectContaining({
            action: "updated",
            functionName: "collectCredit",
            id: cardId,
            knownTransaction: false,
            reason: "collection failed",
            reasonName: "Error",
            settlement: false,
          }) as unknown,
        });
        expect(captureException).toHaveBeenCalledWith(
          lookupError,
          expect.objectContaining({
            level: "error",
            tags: expect.objectContaining({
              unhandled: true,
              "panda.failure": "collection",
              "panda.query": "transaction",
            }) as unknown,
          }),
        );
        expect(captureException).toHaveBeenCalledWith(
          collectionError,
          expect.objectContaining({
            level: "fatal",
            tags: expect.objectContaining({
              unhandled: true,
              "panda.failure": "collection",
              "panda.reason": "collection failed",
            }) as unknown,
          }),
        );
      });

      it("does not suspend users when settlement lookup fails", async () => {
        const hold = 7;
        const capture = 12;
        const cardId = "settlement-lookup-failure";

        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "8888", mode: 0 }]);
        const createdAt = new Date().toISOString();
        await database.insert(transactions).values([
          {
            id: cardId,
            cardId,
            hashes: [zeroHash],
            payload: {
              bodies: [{ action: "created", createdAt }],
              type: "panda",
            },
          },
        ]);

        const collectionError = new Error("settlement failed");
        const lookupError = new Error("transaction lookup failed");
        const track = vi.spyOn(segment, "track").mockReturnValue();
        const updateUser = vi.spyOn(panda, "updateUser").mockResolvedValue(userResponseTemplate);
        const findFirst = database.query.transactions.findFirst.bind(database.query.transactions);
        vi.spyOn(keeper, "exaSend").mockRejectedValueOnce(collectionError);
        vi.spyOn(database.query.transactions, "findFirst")
          .mockImplementationOnce((...args) => findFirst(...args))
          .mockRejectedValueOnce(lookupError)
          .mockImplementation((...args) => findFirst(...args));

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...authorization.json.body.spend,
                amount: capture,
                authorizedAmount: hold,
                authorizedAt: createdAt,
                postedAt: new Date().toISOString(),
                cardId,
                status: "completed",
              },
            },
          },
        });

        expect(response.status).toBe(569);
        expect(updateUser).not.toHaveBeenCalled();
        expect(track).toHaveBeenCalledWith({
          userId: account,
          event: "PandaCollectionFailed",
          properties: expect.objectContaining({
            action: "completed",
            id: cardId,
            knownTransaction: false,
            reason: "settlement failed",
            reasonName: "Error",
            settlement: true,
          }) as unknown,
        });
        expect(captureException).toHaveBeenCalledWith(
          lookupError,
          expect.objectContaining({
            level: "error",
            tags: expect.objectContaining({
              unhandled: true,
              "panda.failure": "collection",
              "panda.query": "transaction",
            }) as unknown,
          }),
        );
      });

      it("over-captures frozen debit", async () => {
        const hold = 12;
        const capture = 18;

        const cardId = "over-capture-frozen-debit";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "8888", mode: 0 }]);
        const createResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: { ...authorization.json.body.spend, amount: hold, cardId, localAmount: hold },
            },
          },
        });

        await database.update(cards).set({ status: "FROZEN" }).where(eq(cards.id, cardId));

        const completeResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...authorization.json.body.spend,
                amount: capture,
                authorizedAmount: hold,
                authorizedAt: new Date().toISOString(),
                postedAt: new Date().toISOString(),
                cardId,
                status: "completed",
              },
            },
          },
        });

        expect(createResponse.status).toBe(200);
        expect(completeResponse.status).toBe(200);

        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });

        expect(transaction).toMatchObject({
          hashes: [expect.any(String), expect.any(String)],
        });
        expect(spendFromPayload(transaction?.payload)).toBeDefined();
        expect(spendFromPayload(transaction?.payload, "completed")).toMatchObject({ amount: capture });
      });

      it("over-captures debit", async () => {
        const hold = 25;
        const capture = 30;

        const cardId = "over-capture-debit";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "8888", mode: 0 }]);
        const createResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: { ...authorization.json.body.spend, amount: hold, cardId, localAmount: hold },
            },
          },
        });

        const completeResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...authorization.json.body.spend,
                amount: capture,
                authorizedAmount: hold,
                authorizedAt: new Date().toISOString(),
                postedAt: new Date().toISOString(),
                cardId,
                status: "completed",
              },
            },
          },
        });

        expect(createResponse.status).toBe(200);
        expect(completeResponse.status).toBe(200);

        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });

        expect(transaction).toMatchObject({
          hashes: [expect.any(String), expect.any(String)],
        });
        expect(spendFromPayload(transaction?.payload)).toBeDefined();
        expect(spendFromPayload(transaction?.payload, "completed")).toMatchObject({ amount: capture });
      });

      it("over-captures debit by the authorized amount", async () => {
        const hold = 27;
        const capture = 54;
        const authorizedAt = new Date().toISOString();

        const cardId = "over-capture-double";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "8888", mode: 0 }]);
        const createResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: { ...authorization.json.body.spend, amount: hold, authorizedAt, cardId, localAmount: hold },
            },
          },
        });
        const created = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
        await publicClient.waitForTransactionReceipt({ hash: created?.hashes[0] as Hex, confirmations: 0 });

        const completeResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...authorization.json.body.spend,
                amount: capture,
                authorizedAmount: hold,
                authorizedAt,
                postedAt: new Date().toISOString(),
                cardId,
                status: "completed",
              },
            },
          },
        });

        expect(createResponse.status).toBe(200);
        expect(completeResponse.status).toBe(200);
        expect(captureException).not.toHaveBeenCalled();

        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });

        expect(transaction).toMatchObject({
          hashes: [expect.any(String), expect.any(String)],
        });
        expect(spendFromPayload(transaction?.payload, "completed")).toMatchObject({ amount: capture });
      });

      it("returns ok on over-capture replay", async () => {
        const hold = 29;
        const capture = 58;
        const authorizedAt = new Date().toISOString();

        const cardId = "over-capture-replay";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "8888", mode: 0 }]);
        const createResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: { ...authorization.json.body.spend, amount: hold, authorizedAt, cardId, localAmount: hold },
            },
          },
        });
        const created = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
        await publicClient.waitForTransactionReceipt({ hash: created?.hashes[0] as Hex, confirmations: 0 });

        const json = {
          ...authorization.json,
          action: "completed" as const,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              amount: capture,
              authorizedAmount: hold,
              authorizedAt,
              postedAt: new Date().toISOString(),
              cardId,
              status: "completed" as const,
            },
          },
        };
        const first = await appClient.index.$post({ ...authorization, json });
        const completed = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
        await publicClient.waitForTransactionReceipt({ hash: completed?.hashes[1] as Hex, confirmations: 0 });

        const second = await appClient.index.$post({ ...authorization, json });

        expect(createResponse.status).toBe(200);
        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        expect(captureException).toHaveBeenCalledExactlyOnceWith(
          expect.any(BaseError),
          expect.objectContaining({ level: "error", fingerprint: ["{{ default }}", "Replay"] }),
        );

        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });

        expect(transaction).toMatchObject({
          hashes: [expect.any(String), expect.any(String)],
        });
      });

      it("returns ok on force-capture replay", async () => {
        const amount = 31;
        const authorizedAt = new Date().toISOString();

        const cardId = "force-capture-replay";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "8888", mode: 0 }]);
        const createResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: { ...authorization.json.body.spend, amount, authorizedAt, cardId, localAmount: amount },
            },
          },
        });
        const created = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
        await publicClient.waitForTransactionReceipt({ hash: created?.hashes[0] as Hex, confirmations: 0 });
        await database.delete(transactions).where(eq(transactions.id, cardId));

        const completeResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...authorization.json.body.spend,
                amount,
                authorizedAmount: amount,
                authorizedAt,
                postedAt: new Date().toISOString(),
                cardId,
                status: "completed",
              },
            },
          },
        });

        expect(createResponse.status).toBe(200);
        expect(completeResponse.status).toBe(200);
        expect(captureException).toHaveBeenCalledExactlyOnceWith(
          expect.any(BaseError),
          expect.objectContaining({ level: "error", fingerprint: ["{{ default }}", "Replay"] }),
        );
        expect(await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) })).toMatchObject({
          hashes: created?.hashes,
        });
      });

      it("partial-captures debit", async () => {
        const webhook = crypto.randomUUID();
        const hold = 80;
        const capture = 40;
        const cardId = "partial-capture-debit";
        vi.spyOn(panda, "getUser").mockResolvedValue(userResponseTemplate);
        await keeper.exaSend(
          { name: "mint usdc", op: "tx.mint" },
          {
            address: usdcAddress,
            abi: mockERC20Abi,
            functionName: "mint",
            args: [refunderAddress, 100_000_000n],
          },
        );
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "8888", mode: 0 }]);
        const createResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: { ...authorization.json.body.spend, amount: hold, cardId, localAmount: hold },
            },
          },
        });

        const completeResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            id: webhook,
            action: "completed",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...authorization.json.body.spend,
                amount: capture,
                authorizedAmount: hold,
                authorizedAt: new Date().toISOString(),
                postedAt: new Date().toISOString(),
                cardId,
                status: "completed",
              },
            },
          },
        });

        expect(createResponse.status).toBe(200);
        expect(completeResponse.status).toBe(200);
        expect(refund.enqueue).toHaveBeenCalledWith(
          expect.objectContaining({ account, amount: (hold - capture) * 10_000 }),
          webhook,
        );

        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });

        expect(transaction).toMatchObject({ hashes: [expect.any(String)] });
        expect(spendFromPayload(transaction?.payload)).toBeDefined();
      });

      it("force-captures debit", async () => {
        const capture = 42;

        const cardId = "force-capture-debit";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "8888", mode: 0 }]);
        const { authorizedAmount, ...spend } = authorization.json.body.spend;
        const completeResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...spend,
                amount: capture,
                authorizedAt: new Date().toISOString(),
                postedAt: new Date().toISOString(),
                cardId,
                status: "completed",
              },
            },
          },
        });

        expect(completeResponse.status).toBe(200);

        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });

        expect(transaction).toMatchObject({
          hashes: [expect.any(String)],
        });
        expect(spendFromPayload(transaction?.payload, "completed")).toMatchObject({ amount: capture });
      });

      it("over-captures the difference when the created write failed", async () => {
        const hold = 25;
        const capture = 30;
        const authorizedAt = failedAt();

        const cardId = "over-capture-missing";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "8888", mode: 0 }]);
        const writes = failTransactionWrites(4);
        const createResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: { ...authorization.json.body.spend, amount: hold, cardId, localAmount: hold, authorizedAt },
            },
          },
        });
        writes.mockRestore();

        const completeResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...authorization.json.body.spend,
                amount: capture,
                authorizedAmount: hold,
                authorizedAt,
                postedAt: new Date().toISOString(),
                cardId,
                status: "completed",
              },
            },
          },
        });

        expect(createResponse.status).toBe(569);
        expect(completeResponse.status).toBe(200);

        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
        const receipt = await publicClient.waitForTransactionReceipt({
          hash: transaction?.hashes[0] as Hex,
          confirmations: 0,
        });

        expect(transaction?.hashes).toHaveLength(1);
        expect(usdcToCollector(receipt)).toBe(BigInt((capture - hold) * 1e4));
      });

      it("settles the difference after an incremental hold when the created write failed", async () => {
        const cardId = "incremental-missing";
        const { authorizedAt } = await failCreated(cardId, 25);

        const updateResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            id: "a1b2c3-0001",
            action: "updated",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...authorization.json.body.spend,
                amount: 30,
                authorizedAmount: 30,
                authorizationUpdateAmount: 5,
                authorizedAt,
                cardId,
                localAmount: 30,
                status: "pending",
              },
            },
          },
        });
        const completeResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...authorization.json.body.spend,
                amount: 35,
                authorizedAmount: 30,
                authorizedAt,
                postedAt: new Date().toISOString(),
                cardId,
                status: "completed",
              },
            },
          },
        });

        expect(updateResponse.status).toBe(200);
        expect(completeResponse.status).toBe(200);

        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
        const receipt = await publicClient.waitForTransactionReceipt({
          hash: transaction?.hashes.at(-1) as Hex,
          confirmations: 0,
        });

        expect(transaction?.hashes).toHaveLength(2);
        expect(usdcToCollector(receipt)).toBe(50_000n);
      });

      it("stores the hold collection when the settlement equals the incremental hold and no row exists", async () => {
        const cardId = "incremental-missing-row";
        const { authorizedAt } = await failCreated(cardId, 26);
        const writes = failTransactionWrites(4);
        const updateResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            id: "a1b2c3-0002",
            action: "updated",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...authorization.json.body.spend,
                amount: 31,
                authorizedAmount: 31,
                authorizationUpdateAmount: 5,
                authorizedAt,
                cardId,
                localAmount: 31,
                status: "pending",
              },
            },
          },
        });
        writes.mockRestore();
        const [hold] = await ledger(260_000n, authorizedAt);

        const completeResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...authorization.json.body.spend,
                amount: 31,
                authorizedAmount: 31,
                authorizedAt,
                postedAt: new Date().toISOString(),
                cardId,
                status: "completed",
              },
            },
          },
        });
        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });

        expect(updateResponse.status).toBe(569);
        expect(completeResponse.status).toBe(200);
        expect(transaction?.hashes).toHaveLength(2);
        expect(transaction?.hashes[0]).toBe(hold?.transactionHash);
        await expect(
          publicClient
            .getTransactionReceipt({ hash: transaction?.hashes[1] as Hex })
            .then(({ logs }) =>
              parseEventLogs({ abi: issuerCheckerAbi, eventName: "Collected", logs }).map(({ args }) => args.amount),
            ),
        ).resolves.toStrictEqual([50_000n]);
        expect(spendFromPayload(transaction?.payload, "completed")).toMatchObject({ amount: 31 });
        await expect(ledger(310_000n, authorizedAt)).resolves.toHaveLength(0);
      });

      it("keeps the purchase amount when a legacy hold without a plan repairs the row", async () => {
        const cardId = "incremental-legacy-row";
        const { authorizedAt } = await failCreated(cardId, 27);
        const writes = failTransactionWrites(4);
        const update = () =>
          appClient.index.$post({
            ...authorization,
            json: {
              ...authorization.json,
              id: "a1b2c3-0002",
              action: "updated",
              body: {
                ...authorization.json.body,
                id: cardId,
                spend: {
                  ...authorization.json.body.spend,
                  amount: 32,
                  authorizedAmount: 32,
                  authorizationUpdateAmount: 5,
                  authorizedAt,
                  cardId,
                  localAmount: 32,
                  status: "pending",
                },
              },
            },
          });
        const updateResponse = await update();
        writes.mockRestore();
        const [hold] = await ledger(270_000n, authorizedAt);

        await redis.del(`split:${cardId}`);

        const completeResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...authorization.json.body.spend,
                amount: 32,
                authorizedAmount: 32,
                authorizedAt,
                postedAt: new Date().toISOString(),
                cardId,
                status: "completed",
              },
            },
          },
        });
        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });

        expect(updateResponse.status).toBe(569);
        expect(completeResponse.status).toBe(200);
        expect(transaction?.hashes).toStrictEqual([hold?.transactionHash]);
        expect(transaction?.payload).toMatchObject({ bodies: [{ action: "completed", chainId: chain.id }] });
        expect(transaction?.payload).not.toHaveProperty(["bodies", 0, "collected"]);
        expect(spendFromPayload(transaction?.payload, "completed")).toMatchObject({ amount: 32 });
        await expect(ledger(320_000n, authorizedAt)).resolves.toHaveLength(0);
        await expect(update().then(({ status }) => status)).resolves.toBe(200);
        const settled = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
        expect(settled?.payload).toMatchObject({
          bodies: [{ action: "completed" }, { action: "updated", whole: "50000" }],
        });
        await expect(
          publicClient
            .getTransactionReceipt({ hash: settled?.hashes[1] as Hex })
            .then(({ logs }) =>
              parseEventLogs({ abi: issuerCheckerAbi, eventName: "Collected", logs }).map(({ args }) => args.amount),
            ),
        ).resolves.toStrictEqual([50_000n]);
      });

      it.each([
        { title: "", cardId: "incremental-legacy-update", parts: (update: object) => [update] },
        {
          title: " and its update in parts",
          cardId: "incremental-legacy-parts",
          parts: (update: object) => [
            { ...update, chainId: chain.id, collected: "30000", signed: 1 },
            { ...update, chainId: moonbeamDev.id, collected: "20000", signed: 1 },
          ],
        },
      ])(
        "keeps the purchase amount when a legacy hold settles on a row without its authorization$title",
        async ({ cardId, parts }) => {
          const { authorizedAt } = await failCreated(cardId, 27);
          const update = {
            ...authorization.json,
            id: "a1b2c3-0003",
            action: "updated",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...authorization.json.body.spend,
                amount: 32,
                authorizedAmount: 32,
                authorizationUpdateAmount: 5,
                authorizedAt,
                cardId,
                localAmount: 32,
                status: "pending",
              },
            },
          } as const;
          const writes = failTransactionWrites(4);
          const updateResponse = await appClient.index.$post({ ...authorization, json: update });
          writes.mockRestore();
          await redis.del(`split:${cardId}`);
          const bodies = parts(update);
          await database
            .insert(transactions)
            .values([{ id: cardId, cardId, hashes: bodies.map(() => zeroHash), payload: { type: "panda", bodies } }]);

          const completeResponse = await appClient.index.$post({
            ...authorization,
            json: {
              ...authorization.json,
              action: "completed",
              body: {
                ...authorization.json.body,
                id: cardId,
                spend: {
                  ...authorization.json.body.spend,
                  amount: 32,
                  authorizedAmount: 32,
                  authorizedAt,
                  postedAt: new Date().toISOString(),
                  cardId,
                  status: "completed",
                },
              },
            },
          });
          const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });

          expect(updateResponse.status).toBe(569);
          expect(completeResponse.status).toBe(200);
          expect(transaction?.payload).toMatchObject({
            bodies: [...bodies.map(() => ({ action: "updated" })), { action: "completed" }],
          });
          expect(transaction?.payload).toHaveProperty(["bodies", bodies.length, "collected"], "270000");
          expect(spendFromPayload(transaction?.payload, "completed")).toMatchObject({ amount: 32 });
        },
      );

      it("fails a zero update of an unknown transaction", async () => {
        const cardId = "zero-update-unknown";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "9999", mode: 0 }]);

        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "updated",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...authorization.json.body.spend,
                authorizationUpdateAmount: 0,
                authorizedAt: new Date().toISOString(),
                cardId,
                status: "pending",
              },
            },
          },
        });

        expect(response.status).toBe(500);
        await expect(
          database.query.transactions.findFirst({ where: eq(transactions.id, cardId) }),
        ).resolves.toBeUndefined();
      });

      it("keeps the created body when the settlement repairs the row first", async () => {
        const cardId = "settlement-repair";
        const { json, authorizedAt } = await failCreated(cardId, 27);
        const [created] = await ledger(270_000n, authorizedAt);

        const completeResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...authorization.json.body.spend,
                amount: 27,
                authorizedAmount: 27,
                authorizedAt,
                postedAt: new Date().toISOString(),
                cardId,
                status: "completed",
              },
            },
          },
        });
        const createResponse = await appClient.index.$post({ ...authorization, json });
        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });

        expect(completeResponse.status).toBe(200);
        expect(createResponse.status).toBe(200);
        expect(transaction?.hashes).toStrictEqual([zeroHash, created?.transactionHash]);
        expect(
          parse(object({ bodies: array(object({ action: string() })) }), transaction?.payload).bodies.map(
            ({ action }) => action,
          ),
        ).toStrictEqual(["completed", "created"]);
        await expect(ledger(270_000n, authorizedAt)).resolves.toHaveLength(1);
      });

      it("force-captures credit after the authorized maturity", async () => {
        const capture = 42;

        const cardId = "force-capture-credit-matured";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "8888", mode: 1 }]);
        const { authorizedAmount, ...spend } = authorization.json.body.spend;
        const completeResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...spend,
                amount: capture,
                authorizedAt: new Date(Date.now() - 41 * 86_400_000).toISOString(),
                postedAt: new Date().toISOString(),
                cardId,
                status: "completed",
              },
            },
          },
        });

        expect(completeResponse.status).toBe(200);
        expect(captureException).not.toHaveBeenCalled();
        expect(refund.enqueue).not.toHaveBeenCalled();
        expect(sendPushNotificationMock).toHaveBeenCalledWith({
          userId: account,
          headings: t("Card purchase •••• {{lastFour}}", { lastFour: "8888" }),
          contents: t("{{amount}} at {{merchantName}}. Paid in {{count}} installments", {
            count: 1,
            amount: f(spend.localAmount / 100, spend.localCurrency),
            merchantName: spend.merchantName,
          }),
          idempotencyKey: v5(`https://exact.ly/card-purchase/${authorization.json.id}`, v5.URL),
          topic: `card-purchase/${cardId}`,
        });

        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
        const receipt = await publicClient.waitForTransactionReceipt({
          hash: transaction?.hashes[0] as Hex,
          confirmations: 0,
        });

        expect(usdcToCollector(receipt)).toBe(BigInt(capture * 1e4));
        expect(borrowMaturities(receipt)).toStrictEqual([openMaturity()]);
      });

      it("force-captures installments after the authorized maturity", async () => {
        const capture = 1200;

        const cardId = "force-capture-installments-matured";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "8888", mode: 3 }]);
        const { authorizedAmount, ...spend } = authorization.json.body.spend;
        const completeResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...spend,
                amount: capture,
                authorizedAt: new Date(Date.now() - 41 * 86_400_000).toISOString(),
                postedAt: new Date().toISOString(),
                cardId,
                status: "completed",
              },
            },
          },
        });

        expect(completeResponse.status).toBe(200);
        expect(captureException).not.toHaveBeenCalled();
        expect(refund.enqueue).not.toHaveBeenCalled();
        expect(sendPushNotificationMock).toHaveBeenCalledWith({
          userId: account,
          headings: t("Card purchase •••• {{lastFour}}", { lastFour: "8888" }),
          contents: t("{{amount}} at {{merchantName}}. Paid in {{count}} installments", {
            count: 3,
            amount: f(spend.localAmount / 100, spend.localCurrency),
            merchantName: spend.merchantName,
          }),
          idempotencyKey: v5(`https://exact.ly/card-purchase/${authorization.json.id}`, v5.URL),
          topic: `card-purchase/${cardId}`,
        });

        const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
        const receipt = await publicClient.waitForTransactionReceipt({
          hash: transaction?.hashes[0] as Hex,
          confirmations: 0,
        });

        expect(usdcToCollector(receipt)).toBe(BigInt(capture * 1e4));
        expect(borrowMaturities(receipt)).toStrictEqual(
          [0, 1, 2].map((index) => openMaturity() + BigInt(index * MATURITY_INTERVAL)),
        );
      });

      it("captures settlement feedback errors on over capture", async () => {
        const error = new Error("feedback failed");
        const hold = 21;
        const capture = 30;

        const cardId = "over-capture-feedback-error";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "8888", mode: 0 }]);
        await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: { ...authorization.json.body.spend, amount: hold, cardId, localAmount: hold },
            },
          },
        });
        vi.spyOn(sardine, "feedback").mockRejectedValueOnce(error);
        const response = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...authorization.json.body.spend,
                amount: capture,
                authorizedAmount: hold,
                authorizedAt: new Date().toISOString(),
                postedAt: new Date().toISOString(),
                cardId,
                status: "completed",
              },
            },
          },
        });

        await vi.waitUntil(
          () => vi.mocked(captureException).mock.calls.some(([captured]) => captured === error),
          15_000,
        );

        expect(captureException).toHaveBeenCalledWith(error, { level: "error" });
        expect(response.status).toBe(200);
      });

      it("force-captures fraud", async () => {
        const updateUser = vi.spyOn(panda, "updateUser").mockResolvedValue(userResponseTemplate);
        const currentFunds = await publicClient.readContract({
          address: marketUSDCAddress,
          abi: marketAbi,
          functionName: "maxWithdraw",
          args: [account],
        });

        const capture = Number(currentFunds) / 1e4 + 10_000;

        const cardId = "force-capture-fraud";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "8888", mode: 0 }]);
        const { authorizedAmount, ...spend } = authorization.json.body.spend;
        const completeResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...spend,
                amount: capture,
                authorizedAt: new Date().toISOString(),
                postedAt: new Date().toISOString(),
                cardId,
                status: "completed",
                userId: account,
              },
            },
          },
        });

        expect(completeResponse.status).toBe(556);
        expect(updateUser).toHaveBeenCalledWith({ id: account, isActive: false });
        expect(pandaLogger).toHaveBeenCalledWith("suspicious-user:%j", {
          eventId: authorization.json.id,
          transactionId: cardId,
          userId: account,
          account,
          amount: capture,
        });
      });

      it("force-captures fraud without created body", async () => {
        const updateUser = vi.spyOn(panda, "updateUser").mockResolvedValue(userResponseTemplate);
        const capture = 80;

        const cardId = "force-capture-uncreated";
        await database
          .insert(cards)
          .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "8888", mode: 0 }]);
        await database.insert(transactions).values([
          {
            id: cardId,
            cardId,
            hashes: [zeroHash],
            payload: { bodies: [{ action: "updated", createdAt: new Date().toISOString() }], type: "panda" },
          },
        ]);

        vi.spyOn(keeper, "exaSend").mockRejectedValueOnce(
          new BaseError("execution reverted", {
            cause: new ContractFunctionExecutionError(
              new ContractFunctionRevertedError({
                abi: auditorAbi,
                functionName: "checkBorrow",
                data: encodeErrorResult({ abi: auditorAbi, errorName: "InsufficientAccountLiquidity" }),
              }),
              { abi: auditorAbi, functionName: "checkBorrow", args: [] },
            ),
          }),
        );
        const { authorizedAmount, ...spend } = authorization.json.body.spend;
        const completeResponse = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...spend,
                amount: capture,
                authorizedAt: new Date().toISOString(),
                postedAt: new Date().toISOString(),
                cardId,
                status: "completed",
                userId: account,
              },
            },
          },
        });

        expect(completeResponse.status).toBe(556);
        expect(updateUser).toHaveBeenCalledWith({ id: account, isActive: false });
        expect(pandaLogger).toHaveBeenCalledWith("suspicious-user:%j", {
          eventId: authorization.json.id,
          transactionId: cardId,
          userId: account,
          account,
          amount: capture,
        });
      });
    });
  });
});

describe("plugin 1.0.0", () => {
  const owner100 = createWalletClient({ chain, transport: http(), account: privateKeyToAccount(generatePrivateKey()) });
  const factory = parse(
    Address,
    factories.versions.find((address) => address !== exaAccountFactoryAddress),
  );
  const account100 = deriveAddress(factory, { x: padHex(owner100.account.address), y: zeroHash });
  const slot = keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "bytes32" }],
      [
        exaPreviewerAddress,
        keccak256(
          encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [keccak256(toHex("KEEPER_ROLE")), 0n]),
        ),
      ],
    ),
  );
  const authorizedAt = new Date().toISOString();
  let release: Address;

  beforeAll(async () => {
    await database.transaction(async (tx) => {
      await tx
        .insert(credentials)
        .values([{ id: account100, publicKey: new Uint8Array(), account: account100, factory }]);
      await tx.insert(cards).values([
        { id: `${account100}-debit`, credentialId: account100, tenant: "OP", lastFour: "1000", mode: 0 },
        { id: `${account100}-credit`, credentialId: account100, tenant: "OP", lastFour: "1001", mode: 1 },
        { id: `${account100}-upgraded`, credentialId: account100, tenant: "OP", lastFour: "1002", mode: 0 },
      ]);
    });
    await Promise.all([
      keeper.exaSend(
        { name: "create account", op: "exa.account" },
        {
          address: factory,
          abi: exaAccountFactoryAbi,
          functionName: "createAccount",
          args: [0n, [{ x: hexToBigInt(owner100.account.address), y: 0n }]],
        },
      ),
      keeper.exaSend(
        { name: "mint usdc", op: "tx.mint" },
        { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [account100, 420_000_000n] },
      ),
      anvilClient.setBalance({ address: owner100.account.address, value: 10n ** 24n }),
    ]);
    await keeper.exaSend(
      { name: "poke", op: "exa.poke" },
      { address: account100, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
    );
    release = await publicClient
      .readContract({ address: account100, abi: upgradeableModularAccountAbi, functionName: "getInstalledPlugins" })
      .then(([plugin]) => parse(Address, plugin));
  });

  afterEach(() => redis.del(`mutex:card:{${account100}}`));

  it("collects debit", async () => {
    const traceCall = vi.spyOn(traceClient, "traceCall");
    const feedback = vi.spyOn(sardine, "feedback");
    sendPushNotificationMock.mockClear();

    await expect(collectSpend(`${account100}-debit`, 900, authorizedAt)).resolves.toStrictEqual([200, 9_000_000n]);

    expect(captureException).not.toHaveBeenCalled();
    expect(sendPushNotificationMock).toHaveBeenCalledOnce();
    expect(feedback).toHaveBeenCalledOnce();
    expect(traceCall.mock.calls.map(([{ from, to }]) => [from, to])).toStrictEqual([
      [keeper.account.address, account100],
      [keeper.account.address, account100],
      [account100, exaPreviewerAddress],
    ]);
    const checkers = await Promise.all(
      [exaPluginAddress, release].map((address) =>
        publicClient.readContract({ address, abi: exaPluginAbi, functionName: "ISSUER_CHECKER" }),
      ),
    );
    expect(checkers[0]).not.toBe(checkers[1]);
    expect(
      vi
        .mocked(Panda.signIssuerOp)
        .mock.calls.filter((parameters) => parameters[3] === chain.id)
        .map((parameters) => parameters[2]),
    ).toStrictEqual(checkers);
  });

  it("collects credit", async () => {
    const feedback = vi.spyOn(sardine, "feedback");
    sendPushNotificationMock.mockClear();

    await expect(collectSpend(`${account100}-credit`, 10)).resolves.toStrictEqual([200, 100_000n]);

    expect(captureException).not.toHaveBeenCalled();
    expect(sendPushNotificationMock).toHaveBeenCalledOnce();
    expect(feedback).toHaveBeenCalledOnce();
  });

  it("fails collection when the traced checker can't read its collections", async () => {
    const checker = await publicClient.readContract({
      address: release,
      abi: exaPluginAbi,
      functionName: "ISSUER_CHECKER",
    });
    const { readContract } = publicClient;
    vi.spyOn(publicClient, "readContract").mockImplementation((parameters) =>
      parameters.functionName === "collections" &&
      parameters.args?.[0] === account100 &&
      parameters.address?.toLowerCase() === checker.toLowerCase()
        ? Promise.reject(
            new ContractFunctionExecutionError(
              new ContractFunctionRevertedError({ abi: [], functionName: "collections" }),
              { abi: [], functionName: "collections" },
            ),
          )
        : readContract(parameters),
    );
    vi.mocked(Panda.signIssuerOp).mockClear();

    await declineUnauthorized(`${account100}-unreadable-checker`, 917);

    expect(
      vi
        .mocked(Panda.signIssuerOp)
        .mock.calls.filter((parameters) => parameters[2]?.toLowerCase() === checker.toLowerCase()),
    ).toStrictEqual([]);
  });

  it("skips expired redeliveries collected on the traced checker", async () => {
    const checker = await publicClient.readContract({
      address: release,
      abi: exaPluginAbi,
      functionName: "ISSUER_CHECKER",
    });
    const expiredAt = new Date(Date.now() - 57 * 86_400_000).toISOString();
    const operation = keccak256(
      encodeAbiParameters(
        [{ type: "uint256" }, { type: "uint256" }],
        [9_150_000n, BigInt(Math.floor(new Date(expiredAt).getTime() / 1000))],
      ),
    );
    await anvilClient.setStorageAt({
      address: checker,
      index: keccak256(
        encodeAbiParameters(
          [{ type: "bytes32" }, { type: "bytes32" }],
          [operation, keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [account100, 6n]))],
        ),
      ),
      value: padHex("0x1", { size: 32 }),
    });
    const exaSend = vi.spyOn(keeper, "exaSend");
    const id = `${account100}-expired`;

    const { status } = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "created",
        body: {
          ...authorization.json.body,
          id,
          spend: {
            ...authorization.json.body.spend,
            amount: 915,
            cardId: `${account100}-debit`,
            authorizedAt: expiredAt,
          },
        },
      },
    });

    expect(status).toBe(569);
    expect(exaSend).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledWith(new Error("collection not found"), { level: "error" });
    await expect(database.query.transactions.findFirst({ where: eq(transactions.id, id) })).resolves.toBeUndefined();
  });

  it("fails collection when the traced checker read fails inside the node", async () => {
    const checker = await publicClient.readContract({
      address: release,
      abi: exaPluginAbi,
      functionName: "ISSUER_CHECKER",
    });
    const node = createPublicClient({
      chain,
      transport: custom(
        { request: () => Promise.reject(Object.assign(new Error("internal error"), { code: -32_603 })) },
        { retryCount: 0 },
      ),
    });
    const { readContract } = publicClient;
    vi.spyOn(publicClient, "readContract").mockImplementation((parameters) =>
      parameters.functionName === "collections" &&
      parameters.args?.[0] === account100 &&
      parameters.address?.toLowerCase() === checker.toLowerCase()
        ? node.readContract(parameters)
        : readContract(parameters),
    );
    const exaSend = vi.spyOn(keeper, "exaSend");
    vi.mocked(Panda.signIssuerOp).mockClear();
    sendPushNotificationMock.mockClear();
    const id = `${account100}-internal-checker`;

    const { status } = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "created",
        body: {
          ...authorization.json.body,
          id,
          spend: { ...authorization.json.body.spend, amount: 918, cardId: `${account100}-debit` },
        },
      },
    });

    expect(status).toBe(569);
    expect(exaSend).not.toHaveBeenCalled();
    expect(sendPushNotificationMock).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ name: "ContractFunctionExecutionError" }), {
      level: "warning",
      tags: { chainId: chain.id },
    });
    expect(
      vi
        .mocked(Panda.signIssuerOp)
        .mock.calls.filter((parameters) => parameters[2]?.toLowerCase() === checker.toLowerCase()),
    ).toStrictEqual([]);
    await expect(database.query.transactions.findFirst({ where: eq(transactions.id, id) })).resolves.toBeUndefined();
  });

  it("fails collection when the trace has no issuer check", async () => {
    const checkIssuer = toFunctionSelector("checkIssuer(address,uint256,uint256,bytes)");
    const strip = (frame: CallFrame): CallFrame => ({
      ...frame,
      calls: frame.calls?.filter(({ input }) => !input.startsWith(checkIssuer)).map((call) => strip(call)),
    });
    const { traceCall: trace } = traceClient;
    const traceCall = vi
      .spyOn(traceClient, "traceCall")
      .mockImplementationOnce(async (parameters) => strip(await trace(parameters)));
    const feedback = vi.spyOn(sardine, "feedback");
    const track = vi.spyOn(segment, "track").mockReturnValue();
    sendPushNotificationMock.mockClear();

    const { status } = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "created",
        body: {
          ...authorization.json.body,
          id: `${account100}-unchecked`,
          spend: { ...authorization.json.body.spend, amount: 902, cardId: `${account100}-debit` },
        },
      },
    });

    expect(status).toBe(569);
    expect(traceCall.mock.calls.map(([{ from, to }]) => [from, to])).toStrictEqual([
      [keeper.account.address, account100],
    ]);
    const merchant = {
      name: authorization.json.body.spend.merchantName,
      category: authorization.json.body.spend.merchantCategory,
      city: authorization.json.body.spend.merchantCity,
      country: authorization.json.body.spend.merchantCountry,
    };
    expect(track).toHaveBeenCalledWith({
      userId: account100,
      event: "TransactionRejected",
      properties: {
        cardId: `${account100}-debit`,
        cardMode: 0,
        declinedReason: "collection:created:collectDebit:Unauthorized",
        id: `${account100}-unchecked`,
        reasonName: "Unauthorized",
        source: null,
        updated: false,
        usdAmount: 9.02,
        merchant,
      },
    });
    expect(track).toHaveBeenCalledWith({
      userId: account100,
      event: "PandaCollectionFailed",
      properties: {
        action: "created",
        amount: 902,
        authorizedAmount: authorization.json.body.spend.authorizedAmount,
        cardId: `${account100}-debit`,
        cardMode: 0,
        functionName: "collectDebit",
        id: `${account100}-unchecked`,
        knownTransaction: false,
        merchant,
        reason: "Unauthorized",
        reasonName: "Unauthorized",
        settlement: false,
        source: null,
        usdAmount: 9.02,
        webhookId: authorization.json.id,
      },
    });
    expect(captureException).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ level: "warning" }));
    expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ name: "ContractFunctionExecutionError" }), {
      level: "fatal",
      fingerprint: ["{{ default }}", "panda.collection", "created", "collectDebit", "Unauthorized"],
      tags: {
        unhandled: true,
        "panda.failure": "collection",
        "panda.function": "collectDebit",
        "panda.reason": "Unauthorized",
        "panda.reasonName": "Unauthorized",
        "panda.settlement": "false",
      },
      contexts: {
        tx: { call: { functionName: "collectDebit", args: [9_020_000n, expect.any(BigInt), expect.any(String)] } },
        pandaCollection: {
          action: "created",
          cardId: `${account100}-debit`,
          transactionId: `${account100}-unchecked`,
          amount: 902,
          authorizedAmount: authorization.json.body.spend.authorizedAmount,
          authorizationMethod: null,
          knownTransaction: false,
          reason: "Unauthorized",
          reasonName: "Unauthorized",
          webhookId: authorization.json.id,
        },
      },
    });
    expect(sendPushNotificationMock).not.toHaveBeenCalled();
    expect(feedback).not.toHaveBeenCalled();
    await expect(
      database.query.transactions.findFirst({ where: eq(transactions.id, `${account100}-unchecked`) }),
    ).resolves.toBeUndefined();
  });

  it("fails collection when the traced checker does not trust the issuer", async () => {
    const checkIssuer = toFunctionSelector("checkIssuer(address,uint256,uint256,bytes)");
    const stranger = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
    const strip = (frame: CallFrame): CallFrame => ({
      ...frame,
      to: frame.input.startsWith(checkIssuer) ? stranger : frame.to,
      calls: frame.calls?.map((call) => strip(call)),
    });
    const { traceCall: trace } = traceClient;
    const traceCall = vi
      .spyOn(traceClient, "traceCall")
      .mockImplementationOnce(async (parameters) => strip(await trace(parameters)));
    const read = vi.spyOn(publicClient, "readContract");
    const feedback = vi.spyOn(sardine, "feedback");
    const track = vi.spyOn(segment, "track").mockReturnValue();
    sendPushNotificationMock.mockClear();

    const { status } = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "created",
        body: {
          ...authorization.json.body,
          id: `${account100}-untrusted`,
          spend: { ...authorization.json.body.spend, amount: 903, cardId: `${account100}-debit` },
        },
      },
    });

    expect(status).toBe(569);
    expect(traceCall.mock.calls.map(([{ from, to }]) => [from, to])).toStrictEqual([
      [keeper.account.address, account100],
    ]);
    expect(read.mock.calls.filter(([{ address }]) => address?.toLowerCase() === stranger)).toStrictEqual([]);
    const merchant = {
      name: authorization.json.body.spend.merchantName,
      category: authorization.json.body.spend.merchantCategory,
      city: authorization.json.body.spend.merchantCity,
      country: authorization.json.body.spend.merchantCountry,
    };
    expect(track).toHaveBeenCalledWith({
      userId: account100,
      event: "TransactionRejected",
      properties: {
        cardId: `${account100}-debit`,
        cardMode: 0,
        declinedReason: "collection:created:collectDebit:Unauthorized",
        id: `${account100}-untrusted`,
        reasonName: "Unauthorized",
        source: null,
        updated: false,
        usdAmount: 9.03,
        merchant,
      },
    });
    expect(track).toHaveBeenCalledWith({
      userId: account100,
      event: "PandaCollectionFailed",
      properties: {
        action: "created",
        amount: 903,
        authorizedAmount: authorization.json.body.spend.authorizedAmount,
        cardId: `${account100}-debit`,
        cardMode: 0,
        functionName: "collectDebit",
        id: `${account100}-untrusted`,
        knownTransaction: false,
        merchant,
        reason: "Unauthorized",
        reasonName: "Unauthorized",
        settlement: false,
        source: null,
        usdAmount: 9.03,
        webhookId: authorization.json.id,
      },
    });
    expect(captureException).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ level: "warning" }));
    expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ name: "ContractFunctionExecutionError" }), {
      level: "fatal",
      fingerprint: ["{{ default }}", "panda.collection", "created", "collectDebit", "Unauthorized"],
      tags: {
        unhandled: true,
        "panda.failure": "collection",
        "panda.function": "collectDebit",
        "panda.reason": "Unauthorized",
        "panda.reasonName": "Unauthorized",
        "panda.settlement": "false",
      },
      contexts: {
        tx: { call: { functionName: "collectDebit", args: [9_030_000n, expect.any(BigInt), expect.any(String)] } },
        pandaCollection: {
          action: "created",
          cardId: `${account100}-debit`,
          transactionId: `${account100}-untrusted`,
          amount: 903,
          authorizedAmount: authorization.json.body.spend.authorizedAmount,
          authorizationMethod: null,
          knownTransaction: false,
          reason: "Unauthorized",
          reasonName: "Unauthorized",
          webhookId: authorization.json.id,
        },
      },
    });
    expect(sendPushNotificationMock).not.toHaveBeenCalled();
    expect(feedback).not.toHaveBeenCalled();
    await expect(
      database.query.transactions.findFirst({ where: eq(transactions.id, `${account100}-untrusted`) }),
    ).resolves.toBeUndefined();
  });

  it("collects debit when the traced checker trusts the issuer within its rotation window", async () => {
    const traceCall = vi.spyOn(traceClient, "traceCall");
    const signer = vi.spyOn(Panda, "signIssuerOp");
    const feedback = vi.spyOn(sardine, "feedback");
    sendPushNotificationMock.mockClear();

    const checker = await withIssuers(
      {
        issuer: padHex(privateKeyToAccount(generatePrivateKey()).address, { size: 32 }),
        prevIssuer: padHex(issuer.address, { size: 32 }),
        prevIssuerTimestamp: await anvilClient.getBlock().then(({ timestamp }) => toHex(timestamp, { size: 32 })),
        prevIssuerWindow: toHex(86_400n, { size: 32 }),
      },
      async () => {
        const { status } = await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: {
              ...authorization.json.body,
              id: `${account100}-previous-issuer`,
              spend: { ...authorization.json.body.spend, amount: 904, cardId: `${account100}-debit`, authorizedAt },
            },
          },
        });
        expect(status).toBe(200);
      },
    );

    await expect(
      database.query.transactions
        .findFirst({ where: eq(transactions.id, `${account100}-previous-issuer`) })
        .then((transaction) =>
          publicClient.waitForTransactionReceipt({ hash: transaction?.hashes[0] as Hex, confirmations: 0 }),
        )
        .then(usdcToCollector),
    ).resolves.toBe(9_040_000n);
    expect(captureException).not.toHaveBeenCalled();
    expect(sendPushNotificationMock).toHaveBeenCalledOnce();
    expect(feedback).toHaveBeenCalledOnce();
    expect(traceCall.mock.calls.filter(([{ to }]) => to === account100)).toHaveLength(2);
    expect(
      signer.mock.calls.filter((parameters) => parameters[2]?.toLowerCase() === checker.toLowerCase()),
    ).toHaveLength(1);
  });

  it.each([
    {
      trust: "another issuer",
      id: "other-issuer",
      amount: 905,
      issuers: () => [privateKeyToAccount(generatePrivateKey()).address, 0n, 0n] as const,
    },
    {
      trust: "the issuer after its rotation window",
      id: "expired-issuer",
      amount: 906,
      issuers: () => [issuer.address, 0n, 0n] as const,
    },
    {
      trust: "the issuer past its window on chain but not on the server clock",
      id: "chain-expired-issuer",
      amount: 907,
      issuers: async () => {
        const { timestamp } = await anvilClient.getBlock();
        vi.useFakeTimers({ now: Number(timestamp - 3600n) * 1000, toFake: ["Date"] });
        onTestFinished(() => {
          vi.useRealTimers();
        });
        return [issuer.address, timestamp - 86_400n - 60n, 86_400n] as const;
      },
    },
  ])("fails collection when the traced checker trusts $trust", async ({ id, amount, issuers }) => {
    const read = vi.spyOn(publicClient, "readContract");
    const signer = vi.spyOn(Panda, "signIssuerOp");
    const [previous, timestamp, window] = await issuers();

    const checker = await withIssuers(
      {
        issuer: padHex(privateKeyToAccount(generatePrivateKey()).address, { size: 32 }),
        prevIssuer: padHex(previous, { size: 32 }),
        prevIssuerTimestamp: toHex(timestamp, { size: 32 }),
        prevIssuerWindow: toHex(window, { size: 32 }),
      },
      () => declineUnauthorized(`${account100}-${id}`, amount),
    );

    expect(
      read.mock.calls
        .filter(([{ address, functionName }]) => address === checker && functionName !== "collections")
        .map(([{ functionName }]) => functionName),
    ).toStrictEqual(["issuer", "prevIssuer", "prevIssuerTimestamp", "prevIssuerWindow"]);
    expect(
      signer.mock.calls.filter((parameters) => parameters[2]?.toLowerCase() === checker.toLowerCase()),
    ).toStrictEqual([]);
  });

  it("keeps the unauthorized decline when the issuer lookup fails", async () => {
    const checker = await publicClient.readContract({
      address: release,
      abi: exaPluginAbi,
      functionName: "ISSUER_CHECKER",
    });
    const { readContract } = publicClient;
    vi.spyOn(publicClient, "readContract").mockImplementation((parameters) =>
      parameters.functionName === "issuer" && parameters.address?.toLowerCase() === checker.toLowerCase()
        ? Promise.reject(new Error("lookup failed"))
        : readContract(parameters),
    );
    const signer = vi.spyOn(Panda, "signIssuerOp");

    await declineUnauthorized(`${account100}-issuer-lookup`, 908, [
      [expect.objectContaining({ message: "lookup failed" }), { level: "error", tags: { chainId: chain.id } }],
    ]);

    expect(
      signer.mock.calls.filter((parameters) => parameters[2]?.toLowerCase() === checker.toLowerCase()),
    ).toStrictEqual([]);
  });

  async function declineUnauthorized(id: string, amount: number, captures: unknown[][] = [], client = appClient) {
    const feedback = vi.spyOn(sardine, "feedback");
    const track = vi.spyOn(segment, "track").mockReturnValue();
    sendPushNotificationMock.mockClear();

    const { status } = await client.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "created",
        body: {
          ...authorization.json.body,
          id,
          spend: { ...authorization.json.body.spend, amount, cardId: `${account100}-debit` },
        },
      },
    });

    expect(status).toBe(569);
    const merchant = {
      name: authorization.json.body.spend.merchantName,
      category: authorization.json.body.spend.merchantCategory,
      city: authorization.json.body.spend.merchantCity,
      country: authorization.json.body.spend.merchantCountry,
    };
    expect(track).toHaveBeenCalledWith({
      userId: account100,
      event: "PandaCollectionFailed",
      properties: {
        action: "created",
        amount,
        authorizedAmount: authorization.json.body.spend.authorizedAmount,
        cardId: `${account100}-debit`,
        cardMode: 0,
        functionName: "collectDebit",
        id,
        knownTransaction: false,
        merchant,
        reason: "Unauthorized",
        reasonName: "Unauthorized",
        settlement: false,
        source: null,
        usdAmount: amount / 100,
        webhookId: authorization.json.id,
      },
    });
    expect(
      vi.mocked(captureException).mock.calls.filter(([, hint]) => (hint as { level?: string }).level !== "fatal"),
    ).toStrictEqual(captures);
    expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ name: "ContractFunctionExecutionError" }), {
      level: "fatal",
      fingerprint: ["{{ default }}", "panda.collection", "created", "collectDebit", "Unauthorized"],
      tags: {
        unhandled: true,
        "panda.failure": "collection",
        "panda.function": "collectDebit",
        "panda.reason": "Unauthorized",
        "panda.reasonName": "Unauthorized",
        "panda.settlement": "false",
      },
      contexts: {
        tx: {
          call: {
            functionName: "collectDebit",
            args: [BigInt(amount) * 10_000n, expect.any(BigInt), expect.any(String)],
          },
        },
        pandaCollection: {
          action: "created",
          cardId: `${account100}-debit`,
          transactionId: id,
          amount,
          authorizedAmount: authorization.json.body.spend.authorizedAmount,
          authorizationMethod: null,
          knownTransaction: false,
          reason: "Unauthorized",
          reasonName: "Unauthorized",
          webhookId: authorization.json.id,
        },
      },
    });
    expect(sendPushNotificationMock).not.toHaveBeenCalled();
    expect(feedback).not.toHaveBeenCalled();
    await expect(database.query.transactions.findFirst({ where: eq(transactions.id, id) })).resolves.toBeUndefined();
  }

  async function withIssuers(
    values: { issuer: Hex; prevIssuer: Hex; prevIssuerTimestamp: Hex; prevIssuerWindow: Hex },
    run: () => Promise<unknown>,
  ) {
    const checker = await publicClient.readContract({
      address: release,
      abi: exaPluginAbi,
      functionName: "ISSUER_CHECKER",
    });
    const slots = (
      [
        [1n, values.issuer],
        [3n, values.prevIssuer],
        [4n, values.prevIssuerTimestamp],
        [5n, values.prevIssuerWindow],
      ] as const
    ).map(([index, value]) => ({ index: padHex(toHex(index), { size: 32 }), value }));
    const stored = await Promise.all(
      slots.map(({ index }) =>
        anvilClient.getStorageAt({ address: checker, slot: index }).then((value) => value ?? zeroHash),
      ),
    );
    await Promise.all(slots.map(({ index, value }) => anvilClient.setStorageAt({ address: checker, index, value })));
    try {
      await run();
      return checker;
    } finally {
      await Promise.all(
        slots.map(({ index }, position) =>
          anvilClient.setStorageAt({ address: checker, index, value: stored[position] ?? zeroHash }),
        ),
      );
    }
  }

  it("verifies the panda signature once when another checker collects", async () => {
    const verify = vi.spyOn(panda, "verifyPandaSignature").mockResolvedValue(false);
    const feedback = vi.spyOn(sardine, "feedback");
    sendPushNotificationMock.mockClear();

    const { status } = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "created",
        body: {
          ...authorization.json.body,
          id: `${account100}-signed`,
          spend: {
            ...authorization.json.body.spend,
            amount: 912,
            cardId: `${account100}-debit`,
            signature: "0x",
            timestamp: 1_700_000_100,
          },
        },
      },
    });

    expect(status).toBe(200);
    await expect(
      database.query.transactions
        .findFirst({ where: eq(transactions.id, `${account100}-signed`) })
        .then((transaction) =>
          publicClient.waitForTransactionReceipt({ hash: transaction?.hashes[0] as Hex, confirmations: 0 }),
        )
        .then(usdcToCollector),
    ).resolves.toBe(9_120_000n);
    expect(verify).toHaveBeenCalledOnce();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "invalid panda signature" }),
      expect.objectContaining({ level: "error" }),
    );
    expect(sendPushNotificationMock).toHaveBeenCalledOnce();
    expect(feedback).toHaveBeenCalledOnce();
  });

  it("collects base program cards without verifying the panda signature", async () => {
    await database
      .insert(cards)
      .values([{ id: `${account100}-base`, credentialId: account100, tenant: "BASE", lastFour: "1003", mode: 0 }]);
    onTestFinished(async () => {
      await database.delete(transactions).where(eq(transactions.cardId, `${account100}-base`));
      await database.delete(cards).where(eq(cards.id, `${account100}-base`));
    });
    const verify = vi.spyOn(panda, "verifyPandaSignature");

    const { status } = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "created",
        body: {
          ...authorization.json.body,
          id: `${account100}-base-signed`,
          spend: {
            ...authorization.json.body.spend,
            amount: 913,
            cardId: `${account100}-base`,
            signature: "0x",
            timestamp: 1_700_000_100,
          },
        },
      },
    });

    expect(status).toBe(200);
    expect(verify).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    await expect(
      database.query.transactions.findFirst({
        columns: { cardId: true },
        where: eq(transactions.id, `${account100}-base-signed`),
      }),
    ).resolves.toStrictEqual({ cardId: `${account100}-base` });
  });

  it.each([
    ["debit", 901, 0],
    ["credit", 11, 1],
  ] as const)("authorizes %s with one trace", async (mode, amount, cardMode) => {
    const plugins = await Promise.all(
      factories.versions.map((address) =>
        publicClient.readContract({ address, abi: exaAccountFactoryAbi, functionName: "EXA_PLUGIN" }),
      ),
    );
    const checkers = await Promise.all(
      plugins.map((address) =>
        publicClient.readContract({ address, abi: exaPluginAbi, functionName: "ISSUER_CHECKER" }),
      ),
    );
    const traceCall = vi.spyOn(traceClient, "traceCall");
    const sign = vi.spyOn(issuer, "signTypedData");
    const span = spyRiskSpan();

    await expect(authorize(`${account100}-${mode}`, amount)).resolves.toBe(200);

    expect(plugins).toContain(release);
    expect(captureException).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();
    expect(
      traceCall.mock.calls.map(([{ data }]) =>
        decodeFunctionData({ abi: exaPluginAbi, data: data ?? "0x" }).args.at(-1),
      ),
    ).toStrictEqual(["0x"]);
    expect(traceCall.mock.calls.map(([{ stateOverride }]) => stateOverride)).toStrictEqual([
      [
        ...plugins.map((address) => ({ address, stateDiff: [{ slot, value: padHex("0x1") }] })),
        ...checkers.map((address) => ({ address, code: issuerCheckerPreviewerCode })),
      ],
    ]);
    await expect(span).resolves.toStrictEqual([
      "tx.risk.authorization",
      { "exa.level": "low", "exa.score": undefined, "exa.status": "Success", "exa.aml": "low" },
    ]);
    expect(
      vi
        .mocked(sardine.risk)
        .mock.calls.map(([{ customerId, transaction }]) => [customerId, transaction.id, transaction.amount]),
    ).toContainEqual([account100, `${account100}-${mode}-authorization`, amount / 100]);
    expect(segment.track).toHaveBeenCalledExactlyOnceWith({
      userId: account100,
      event: "TransactionAuthorized",
      properties: {
        type: "panda",
        cardId: `${account100}-${mode}`,
        cardMode,
        source: null,
        usdAmount: amount / 100,
        merchant: {
          name: authorization.json.body.spend.merchantName,
          category: authorization.json.body.spend.merchantCategory,
          city: authorization.json.body.spend.merchantCity,
          country: authorization.json.body.spend.merchantCountry,
        },
      },
    });
  });

  async function swap(from: Hex, to: Hex) {
    await anvilClient.waitForTransactionReceipt({
      hash: await owner100.writeContract({
        address: account100,
        abi: upgradeableModularAccountAbi,
        functionName: "executeBatch",
        args: [
          [
            {
              target: account100,
              value: 0n,
              data: encodeFunctionData({
                abi: upgradeableModularAccountAbi,
                functionName: "uninstallPlugin",
                args: [
                  from,
                  encodeAbiParameters(
                    [
                      {
                        type: "tuple",
                        components: [
                          { name: "serializedManifest", type: "bytes" },
                          { name: "forceUninstall", type: "bool" },
                          { name: "callbackGasLimit", type: "uint256" },
                        ],
                      },
                    ],
                    [{ serializedManifest: "0x", forceUninstall: false, callbackGasLimit: 0n }],
                  ),
                  "0x",
                ],
              }),
            },
            {
              target: account100,
              value: 0n,
              data: encodeFunctionData({
                abi: upgradeableModularAccountAbi,
                functionName: "installPlugin",
                args: [
                  to,
                  keccak256(
                    encodeAbiParameters(getAbiItem({ abi: exaPluginAbi, name: "pluginManifest" }).outputs, [
                      await publicClient.readContract({
                        address: to,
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
  }

  describe("after upgrade", () => {
    beforeAll(() => swap(release, exaPluginAddress));

    it("skips spends collected before the upgrade", async () => {
      const [stored] = await database
        .delete(transactions)
        .where(eq(transactions.id, `${account100}-debit`))
        .returning({ hashes: transactions.hashes });
      const exaSend = vi.spyOn(keeper, "exaSend");
      const feedback = vi.spyOn(sardine, "feedback");
      sendPushNotificationMock.mockClear();
      const spans: ReturnType<typeof spanToJSON>[] = [];
      const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
      onTestFinished(() => off?.());

      const { status } = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: `${account100}-debit`,
            spend: { ...authorization.json.body.spend, amount: 900, cardId: `${account100}-debit`, authorizedAt },
          },
        },
      });

      expect(status).toBe(200);
      expect(exaSend).not.toHaveBeenCalled();
      expect(spans.find(({ name }) => name === "panda.tx.created")?.attributes).toHaveProperty(["panda.replay"], true);
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(feedback).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      await expect(
        database.query.transactions
          .findFirst({ where: eq(transactions.id, `${account100}-debit`) })
          .then((transaction) => transaction?.hashes),
      ).resolves.toStrictEqual(stored?.hashes);
    });

    it("settles spends held before the upgrade", async () => {
      await database.delete(transactions).where(eq(transactions.id, `${account100}-debit`));
      const feedback = vi.spyOn(sardine, "feedback");
      sendPushNotificationMock.mockClear();

      const { status } = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "completed",
          body: {
            ...authorization.json.body,
            id: `${account100}-debit`,
            spend: {
              ...authorization.json.body.spend,
              amount: 1200,
              authorizedAmount: 900,
              authorizedAt,
              postedAt: new Date().toISOString(),
              cardId: `${account100}-debit`,
              status: "completed",
            },
          },
        },
      });

      expect(status).toBe(200);
      expect(captureException).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(feedback).toHaveBeenCalledExactlyOnceWith({
        kind: "issuing",
        customer: { id: account100 },
        transaction: { id: `${account100}-debit`, amount: 12 },
        feedback: { type: "settlement", status: "settled" },
      });
      expect(
        usdcToCollector(
          await database.query.transactions
            .findFirst({ where: eq(transactions.id, `${account100}-debit`) })
            .then((transaction) =>
              publicClient.waitForTransactionReceipt({ hash: transaction?.hashes.at(-1) as Hex, confirmations: 0 }),
            ),
        ),
      ).toBe(3_000_000n);
    });
    it("collects debit", async () => {
      const traceCall = vi.spyOn(traceClient, "traceCall");
      const feedback = vi.spyOn(sardine, "feedback");
      sendPushNotificationMock.mockClear();

      await expect(collectSpend(`${account100}-upgraded`, 904)).resolves.toStrictEqual([200, 9_040_000n]);

      expect(captureException).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).toHaveBeenCalledOnce();
      expect(feedback).toHaveBeenCalledOnce();
      expect(traceCall.mock.calls.map(([{ from, to }]) => [from, to])).toStrictEqual([
        [keeper.account.address, account100],
        [account100, exaPreviewerAddress],
      ]);
    });

    it("fails collection when the current checker distrusts the issuer", async () => {
      const hook = createPandaHook({ ...dependencies, issuer: privateKeyToAccount(generatePrivateKey()) });
      await hook.ready;
      const read = vi.spyOn(publicClient, "readContract");
      const traceCall = vi.spyOn(traceClient, "traceCall");
      const signer = vi.spyOn(Panda, "signIssuerOp");

      await declineUnauthorized(`${account100}-current-checker`, 907, [], testClient(hook.app));

      expect(traceCall.mock.calls.map(([{ from, to }]) => [from, to])).toStrictEqual([
        [keeper.account.address, account100],
      ]);
      expect(
        read.mock.calls
          .filter(([{ address }]) => address === issuerCheckerAddress)
          .map(([{ functionName }]) => functionName),
      ).toStrictEqual([]);
      expect(
        signer.mock.calls.filter((parameters) => parameters[3] === chain.id).map((parameters) => parameters[2]),
      ).toStrictEqual([issuerCheckerAddress]);
    });

    it("authorizes with one trace", async () => {
      const traceCall = vi.spyOn(traceClient, "traceCall");

      await expect(authorize(`${account100}-upgraded`, 901)).resolves.toBe(200);

      expect(captureException).not.toHaveBeenCalled();
      expect(traceCall).toHaveBeenCalledOnce();
    });

    it.each([
      ["reverts its collection read", new ContractFunctionRevertedError({ abi: [], functionName: "collections" }), 908],
      ["returns no collection data", new ContractFunctionZeroDataError({ functionName: "collections" }), 909],
    ])("collects when a previous checker %s", async (_, cause, amount) => {
      const { readContract } = publicClient;
      const read = vi
        .spyOn(publicClient, "readContract")
        .mockImplementation((parameters) =>
          parameters.functionName === "collections" &&
          parameters.args?.[0] === account100 &&
          parameters.address !== issuerCheckerAddress
            ? Promise.reject(new ContractFunctionExecutionError(cause, { abi: [], functionName: "collections" }))
            : readContract(parameters),
        );
      onTestFinished(() => read.mockRestore());
      const exaSend = vi.spyOn(keeper, "exaSend");
      const feedback = vi.spyOn(sardine, "feedback");
      sendPushNotificationMock.mockClear();

      const { status } = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: `${account100}-${amount}`,
            spend: { ...authorization.json.body.spend, amount, cardId: `${account100}-upgraded` },
          },
        },
      });

      expect(status).toBe(200);
      await expect(
        database.query.transactions
          .findFirst({ where: eq(transactions.id, `${account100}-${amount}`) })
          .then((transaction) =>
            publicClient.waitForTransactionReceipt({ hash: transaction?.hashes[0] as Hex, confirmations: 0 }),
          )
          .then(usdcToCollector),
      ).resolves.toBe(BigInt(amount) * 10_000n);
      expect(exaSend).toHaveBeenCalledOnce();
      expect(sendPushNotificationMock).toHaveBeenCalledOnce();
      expect(feedback).toHaveBeenCalledOnce();
      expect(
        read.mock.calls.filter(
          ([{ address, functionName }]) => functionName === "collections" && address !== issuerCheckerAddress,
        ),
      ).not.toHaveLength(0);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("fails collection when a previous checker answers a malformed revert", async () => {
      const { readContract } = publicClient;
      const read = vi.spyOn(publicClient, "readContract").mockImplementation((parameters) =>
        parameters.functionName === "collections" &&
        parameters.args?.[0] === account100 &&
        parameters.address !== issuerCheckerAddress
          ? createPublicClient({
              chain,
              transport: custom(
                {
                  request: () =>
                    Promise.reject(Object.assign(new Error("internal error"), { code: -32_603, data: "0x08c379a0" })),
                },
                { retryCount: 0 },
              ),
            }).readContract(parameters)
          : readContract(parameters),
      );
      onTestFinished(() => read.mockRestore());
      const exaSend = vi.spyOn(keeper, "exaSend");
      const feedback = vi.spyOn(sardine, "feedback");
      sendPushNotificationMock.mockClear();
      const track = vi.spyOn(segment, "track").mockReturnValue();
      const id = `${account100}-malformed`;

      const { status } = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id,
            spend: { ...authorization.json.body.spend, amount: 911, cardId: `${account100}-upgraded` },
          },
        },
      });

      expect(status).toBe(569);
      expect(exaSend).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ContractFunctionExecutionError), {
        level: "fatal",
        fingerprint: ["{{ default }}", "panda.collection", "created", "collectDebit", "unknown"],
        tags: {
          unhandled: true,
          "panda.failure": "collection",
          "panda.function": "collectDebit",
          "panda.reason": "unknown",
          "panda.reasonName": "unknown",
          "panda.settlement": "false",
        },
        contexts: {
          tx: { call: undefined },
          pandaCollection: {
            action: "created",
            cardId: `${account100}-upgraded`,
            transactionId: id,
            amount: 911,
            authorizedAmount: authorization.json.body.spend.authorizedAmount,
            authorizationMethod: null,
            knownTransaction: false,
            reason: "unknown",
            reasonName: "unknown",
            webhookId: authorization.json.id,
          },
        },
      });
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(feedback).not.toHaveBeenCalled();
      const merchant = {
        name: authorization.json.body.spend.merchantName,
        category: authorization.json.body.spend.merchantCategory,
        city: authorization.json.body.spend.merchantCity,
        country: authorization.json.body.spend.merchantCountry,
      };
      expect(track).toHaveBeenCalledWith({
        userId: account100,
        event: "TransactionRejected",
        properties: {
          cardId: `${account100}-upgraded`,
          cardMode: 0,
          declinedReason: "collection:created:collectDebit:unknown",
          id,
          reasonName: "unknown",
          source: null,
          updated: false,
          usdAmount: 9.11,
          merchant,
        },
      });
      expect(track).toHaveBeenCalledWith({
        userId: account100,
        event: "PandaCollectionFailed",
        properties: {
          action: "created",
          amount: 911,
          authorizedAmount: authorization.json.body.spend.authorizedAmount,
          cardId: `${account100}-upgraded`,
          cardMode: 0,
          functionName: "collectDebit",
          id,
          knownTransaction: false,
          merchant,
          reason: "unknown",
          reasonName: "unknown",
          settlement: false,
          source: null,
          usdAmount: 9.11,
          webhookId: authorization.json.id,
        },
      });
      await expect(database.query.transactions.findFirst({ where: eq(transactions.id, id) })).resolves.toBeUndefined();
    });

    it("fails collection when a previous collection read fails inside the node", async () => {
      const { readContract } = publicClient;
      const read = vi.spyOn(publicClient, "readContract").mockImplementation((parameters) =>
        parameters.functionName === "collections" && parameters.args?.[0] === account100
          ? createPublicClient({
              chain,
              transport: custom(
                { request: () => Promise.reject(Object.assign(new Error("internal error"), { code: -32_603 })) },
                { retryCount: 0 },
              ),
            }).readContract(parameters)
          : readContract(parameters),
      );
      onTestFinished(() => read.mockRestore());
      const exaSend = vi.spyOn(keeper, "exaSend");
      const feedback = vi.spyOn(sardine, "feedback");
      sendPushNotificationMock.mockClear();
      const track = vi.spyOn(segment, "track").mockReturnValue();
      const id = `${account100}-internal`;

      const { status } = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id,
            spend: { ...authorization.json.body.spend, amount: 910, cardId: `${account100}-upgraded` },
          },
        },
      });

      expect(status).toBe(569);
      expect(exaSend).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ContractFunctionExecutionError), {
        level: "fatal",
        fingerprint: ["{{ default }}", "panda.collection", "created", "collectDebit", "internal error"],
        tags: {
          unhandled: true,
          "panda.failure": "collection",
          "panda.function": "collectDebit",
          "panda.reason": "internal error",
          "panda.reasonName": "internal error",
          "panda.settlement": "false",
        },
        contexts: {
          tx: { call: undefined },
          pandaCollection: {
            action: "created",
            cardId: `${account100}-upgraded`,
            transactionId: id,
            amount: 910,
            authorizedAmount: authorization.json.body.spend.authorizedAmount,
            authorizationMethod: null,
            knownTransaction: false,
            reason: "internal error",
            reasonName: "internal error",
            webhookId: authorization.json.id,
          },
        },
      });
      expect(
        vi
          .mocked(captureException)
          .mock.calls.map(
            ([error]) => error instanceof BaseError && error.walk((cause) => cause instanceof InternalRpcError),
          ),
      ).toStrictEqual([expect.any(InternalRpcError)]);
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(feedback).not.toHaveBeenCalled();
      const merchant = {
        name: authorization.json.body.spend.merchantName,
        category: authorization.json.body.spend.merchantCategory,
        city: authorization.json.body.spend.merchantCity,
        country: authorization.json.body.spend.merchantCountry,
      };
      expect(track).toHaveBeenCalledWith({
        userId: account100,
        event: "TransactionRejected",
        properties: {
          cardId: `${account100}-upgraded`,
          cardMode: 0,
          declinedReason: "collection:created:collectDebit:internal error",
          id,
          reasonName: "internal error",
          source: null,
          updated: false,
          usdAmount: 9.1,
          merchant,
        },
      });
      expect(track).toHaveBeenCalledWith({
        userId: account100,
        event: "PandaCollectionFailed",
        properties: {
          action: "created",
          amount: 910,
          authorizedAmount: authorization.json.body.spend.authorizedAmount,
          cardId: `${account100}-upgraded`,
          cardMode: 0,
          functionName: "collectDebit",
          id,
          knownTransaction: false,
          merchant,
          reason: "internal error",
          reasonName: "internal error",
          settlement: false,
          source: null,
          usdAmount: 9.1,
          webhookId: authorization.json.id,
        },
      });
      await expect(database.query.transactions.findFirst({ where: eq(transactions.id, id) })).resolves.toBeUndefined();
    });

    it("fails collection when a previous collection read fails", async () => {
      const error = new Error("read failed");
      const { readContract } = publicClient;
      const read = vi
        .spyOn(publicClient, "readContract")
        .mockImplementation((parameters) =>
          parameters.functionName === "collections" && parameters.args?.[0] === account100
            ? Promise.reject(error)
            : readContract(parameters),
        );
      onTestFinished(() => read.mockRestore());
      const exaSend = vi.spyOn(keeper, "exaSend");
      const feedback = vi.spyOn(sardine, "feedback");
      sendPushNotificationMock.mockClear();
      const track = vi.spyOn(segment, "track").mockReturnValue();
      const id = `${account100}-unread`;

      const { status } = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id,
            spend: { ...authorization.json.body.spend, amount: 905, cardId: `${account100}-upgraded` },
          },
        },
      });

      expect(status).toBe(569);
      expect(exaSend).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        level: "fatal",
        fingerprint: ["{{ default }}", "panda.collection", "created", "collectDebit", "unknown"],
        tags: {
          unhandled: true,
          "panda.failure": "collection",
          "panda.function": "collectDebit",
          "panda.reason": "read failed",
          "panda.reasonName": "Error",
          "panda.settlement": "false",
        },
        contexts: {
          tx: { call: undefined },
          pandaCollection: {
            action: "created",
            cardId: `${account100}-upgraded`,
            transactionId: id,
            amount: 905,
            authorizedAmount: authorization.json.body.spend.authorizedAmount,
            authorizationMethod: null,
            knownTransaction: false,
            reason: "read failed",
            reasonName: "Error",
            webhookId: authorization.json.id,
          },
        },
      });
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(feedback).not.toHaveBeenCalled();
      const merchant = {
        name: authorization.json.body.spend.merchantName,
        category: authorization.json.body.spend.merchantCategory,
        city: authorization.json.body.spend.merchantCity,
        country: authorization.json.body.spend.merchantCountry,
      };
      expect(track).toHaveBeenCalledWith({
        userId: account100,
        event: "TransactionRejected",
        properties: {
          cardId: `${account100}-upgraded`,
          cardMode: 0,
          declinedReason: "collection:created:collectDebit:read failed",
          id,
          reasonName: "Error",
          source: null,
          updated: false,
          usdAmount: 9.05,
          merchant,
        },
      });
      expect(track).toHaveBeenCalledWith({
        userId: account100,
        event: "PandaCollectionFailed",
        properties: {
          action: "created",
          amount: 905,
          authorizedAmount: authorization.json.body.spend.authorizedAmount,
          cardId: `${account100}-upgraded`,
          cardMode: 0,
          functionName: "collectDebit",
          id,
          knownTransaction: false,
          merchant,
          reason: "read failed",
          reasonName: "Error",
          settlement: false,
          source: null,
          usdAmount: 9.05,
          webhookId: authorization.json.id,
        },
      });
    });

    it("declines replayed authorization", async () => {
      const id = `${account100}-replay`;
      const spend = {
        ...authorization.json.body.spend,
        amount: 902,
        cardId: `${account100}-upgraded`,
        authorizedAt: new Date().toISOString(),
      };
      const created = await appClient.index.$post({
        ...authorization,
        json: { ...authorization.json, action: "created", body: { ...authorization.json.body, id, spend } },
      });
      const receipt = await publicClient.waitForTransactionReceipt({
        hash: await database.query.transactions
          .findFirst({ where: eq(transactions.id, id) })
          .then((transaction) => transaction?.hashes[0] as Hex),
        confirmations: 0,
      });

      const replayed = await appClient.index.$post({
        ...authorization,
        json: { ...authorization.json, body: { ...authorization.json.body, id: `${id}-authorization`, spend } },
      });

      expect([created.status, receipt.status, replayed.status]).toStrictEqual([200, "success", 558]);
      await expect(replayed.json()).resolves.toStrictEqual({ code: "Replay", rejectionCode: "UNKNOWN" });
      await expect(
        database.query.transactions.findFirst({ where: eq(transactions.id, `${id}-authorization`) }),
      ).resolves.toBeUndefined();
      expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ message: "Replay" }), {
        level: "error",
        tags: { unhandled: true },
      });
      expect(segment.track).toHaveBeenCalledWith({
        userId: account100,
        event: "AuthorizationRejected",
        properties: {
          cardId: spend.cardId,
          cardMode: 0,
          source: null,
          usdAmount: 9.02,
          declinedReason: "panda-error",
          merchant: {
            name: spend.merchantName,
            category: spend.merchantCategory,
            city: spend.merchantCity,
            country: spend.merchantCountry,
          },
        },
      });
      expect(segment.track).not.toHaveBeenCalledWith(expect.objectContaining({ event: "TransactionAuthorized" }));
    });

    it("skips spends collected before a rollback", async () => {
      const id = `${account100}-rollback`;
      const json = {
        ...authorization.json,
        action: "created",
        body: {
          ...authorization.json.body,
          id,
          spend: {
            ...authorization.json.body.spend,
            amount: 905,
            cardId: `${account100}-upgraded`,
            authorizedAt: new Date().toISOString(),
          },
        },
      } as const;
      await expect(appClient.index.$post({ ...authorization, json }).then(({ status }) => status)).resolves.toBe(200);
      await publicClient.waitForTransactionReceipt({
        hash: await database.query.transactions
          .findFirst({ where: eq(transactions.id, id) })
          .then((transaction) => transaction?.hashes[0] as Hex),
        confirmations: 0,
      });
      async function allow(allowed: boolean) {
        await anvilClient.waitForTransactionReceipt({
          hash: await anvilClient.writeContract({
            address: exaPluginAddress,
            abi: exaPluginAbi,
            functionName: "allowPlugin",
            args: [release, allowed],
            account: null,
          }),
        });
      }
      onTestFinished(() => allow(false));
      await allow(true);
      await swap(exaPluginAddress, release);
      function shares() {
        return publicClient.readContract({
          address: marketUSDCAddress,
          abi: marketAbi,
          functionName: "balanceOf",
          args: [account100],
        });
      }
      const before = await shares();
      const [stored] = await database
        .delete(transactions)
        .where(eq(transactions.id, id))
        .returning({ hashes: transactions.hashes });
      const feedback = vi.spyOn(sardine, "feedback");
      feedback.mockClear();
      sendPushNotificationMock.mockClear();
      const spans: ReturnType<typeof spanToJSON>[] = [];
      const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
      onTestFinished(() => off?.());

      const { status } = await appClient.index.$post({ ...authorization, json });

      expect(status).toBe(200);
      await expect(shares()).resolves.toBe(before);
      expect(spans.find(({ name }) => name === "panda.tx.created")?.attributes).toHaveProperty(["panda.replay"], true);
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(feedback).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      await expect(
        database.query.transactions
          .findFirst({ where: eq(transactions.id, id) })
          .then((transaction) => transaction?.hashes),
      ).resolves.toStrictEqual(stored?.hashes);

      const { readContract } = publicClient;
      vi.spyOn(publicClient, "readContract").mockImplementationOnce(async (parameters) => {
        const discovery = (await readContract(parameters)) as { issuerCheckers: readonly Hex[] };
        return {
          ...discovery,
          issuerCheckers: discovery.issuerCheckers.filter((address) => address !== issuerCheckerAddress),
        };
      });
      const hook = createPandaHook(dependencies);
      await hook.ready;
      await database.delete(transactions).where(eq(transactions.id, id));

      await expect(
        testClient(hook.app)
          .index.$post({ ...authorization, json })
          .then((response) => response.status),
      ).resolves.toBe(200);
      await expect(shares()).resolves.toBe(before);
      expect(captureException).not.toHaveBeenCalled();
      await expect(
        database.query.transactions
          .findFirst({ where: eq(transactions.id, id) })
          .then((transaction) => transaction?.hashes),
      ).resolves.toStrictEqual(stored?.hashes);
    });
  });
});

describe("multi-chain", () => {
  const ownerMulti = createWalletClient({
    chain,
    transport: http(),
    account: privateKeyToAccount(generatePrivateKey()),
  });
  const accountMulti = deriveAddress(exaAccountFactoryAddress, { x: padHex(ownerMulti.account.address), y: zeroHash });
  const remote = alchemyChains.get(moonbeamDev.id) as Chain;
  const remoteClient = createPublicClient({ chain: remote, transport: http() });

  beforeAll(async () => {
    const remoteKeeper = wallet(privateKeyToAccount(padHex("0x69")), remote);
    await database.transaction(async (tx) => {
      await tx
        .insert(credentials)
        .values([
          { id: accountMulti, publicKey: new Uint8Array(), account: accountMulti, factory: exaAccountFactoryAddress },
        ]);
      await tx.insert(cards).values([
        { id: `${accountMulti}-debit`, credentialId: accountMulti, tenant: "OP", lastFour: "2000", mode: 0 },
        { id: `${accountMulti}-credit`, credentialId: accountMulti, tenant: "OP", lastFour: "2001", mode: 1 },
        { id: `${accountMulti}-retry`, credentialId: accountMulti, tenant: "OP", lastFour: "2002", mode: 0 },
        { id: `${accountMulti}-uncovered`, credentialId: accountMulti, tenant: "OP", lastFour: "2003", mode: 0 },
        { id: `${accountMulti}-failure`, credentialId: accountMulti, tenant: "OP", lastFour: "2004", mode: 0 },
        { id: `${accountMulti}-unauthorized`, credentialId: accountMulti, tenant: "OP", lastFour: "2005", mode: 0 },
        { id: `${accountMulti}-moved`, credentialId: accountMulti, tenant: "OP", lastFour: "2006", mode: 0 },
        { id: `${accountMulti}-stranded`, credentialId: accountMulti, tenant: "OP", lastFour: "2008", mode: 1 },
        { id: `${accountMulti}-collected`, credentialId: accountMulti, tenant: "OP", lastFour: "2009", mode: 0 },
        { id: `${accountMulti}-redelivered`, credentialId: accountMulti, tenant: "OP", lastFour: "2010", mode: 0 },
        { id: `${accountMulti}-liquidity`, credentialId: accountMulti, tenant: "OP", lastFour: "2011", mode: 1 },
        {
          id: `${accountMulti}-recorded-liquidity`,
          credentialId: accountMulti,
          tenant: "OP",
          lastFour: "2012",
          mode: 1,
        },
        { id: `${accountMulti}-unrecorded`, credentialId: accountMulti, tenant: "OP", lastFour: "2013", mode: 0 },
      ]);
    });
    const create = {
      address: exaAccountFactoryAddress,
      abi: exaAccountFactoryAbi,
      functionName: "createAccount",
      args: [0n, [{ x: hexToBigInt(ownerMulti.account.address), y: 0n }]],
    } as const;
    await Promise.all([
      keeper.exaSend({ name: "create account", op: "exa.account" }, create),
      remoteKeeper.exaSend(
        { name: "allow", op: "exa.firewall" },
        {
          address: await remoteKeeper
            .readContract({
              address: parse(Address, chains.get(remote.id)?.exaPreviewer),
              abi: exaPreviewerAbi,
              functionName: "discover",
              args: [[]],
            })
            .then(({ firewall }) => firewall),
          abi: firewallAbi,
          functionName: "allow",
          args: [accountMulti, true],
        },
      ),
    ]);
    await Promise.all([
      remoteKeeper.exaSend({ name: "create account", op: "exa.account" }, create),
      remoteKeeper.exaSend(
        { name: "mint usdc", op: "tx.mint" },
        { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [accountMulti, 420_000_000n] },
      ),
    ]);
    await remoteKeeper.exaSend(
      { name: "poke", op: "exa.poke" },
      { address: accountMulti, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
    );
  });

  afterEach(() => redis.del(`mutex:card:{${accountMulti}}`));

  it("collects debit from the network that covers it", async () => {
    const cardId = `${accountMulti}-debit`;
    const authorizedAt = new Date().toISOString();
    await expect(remotePurchase(cardId, 900, authorizedAt)).resolves.toStrictEqual([200, 200, 9_000_000n]);

    const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });

    expect(transaction?.payload).toStrictEqual({
      type: "panda",
      bodies: [
        {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, amount: 900, cardId, authorizedAt },
          },
          createdAt: authorizedAt,
          chainId: remote.id,
          sentAt: expect.any(String) as string,
          signed: Math.floor(new Date(authorizedAt).getTime() / 1000),
          whole: "9000000",
        },
      ],
    });
    await expect(
      remoteClient.getTransaction({ hash: transaction?.hashes[0] as Hex }).then(({ gas }) => gas),
    ).resolves.toBe(5_000_000n);
    expect(segment.track).toHaveBeenCalledWith(
      expect.objectContaining({ event: "TransactionAuthorized", userId: accountMulti }),
    );
    expect(captureException).not.toHaveBeenCalled();
  });

  it("collects credit from the network that covers it", async () => {
    const authorizedAt = new Date().toISOString();

    await expect(remotePurchase(`${accountMulti}-credit`, 10, authorizedAt)).resolves.toStrictEqual([
      200,
      200,
      100_000n,
    ]);

    const authorized = Math.floor(new Date(authorizedAt).getTime() / 1000);
    const next = authorized - (authorized % MATURITY_INTERVAL) + MATURITY_INTERVAL;
    const maturity = BigInt(next - authorized < MIN_BORROW_INTERVAL ? next + MATURITY_INTERVAL : next);
    const { logs } = await database.query.transactions
      .findFirst({ where: eq(transactions.id, `${accountMulti}-credit`) })
      .then((transaction) => remoteClient.getTransactionReceipt({ hash: transaction?.hashes[0] as Hex }));
    expect(
      parseEventLogs({ abi: marketAbi, eventName: "BorrowAtMaturity", logs }).map(({ address, args }) => ({
        address: parse(Address, address),
        borrower: args.borrower,
        assets: args.assets,
        maturity: args.maturity,
      })),
    ).toStrictEqual([
      { address: parse(Address, marketUSDCAddress), borrower: accountMulti, assets: 100_000n, maturity },
    ]);
    await expect(
      remoteClient
        .readContract({
          address: marketUSDCAddress,
          abi: marketAbi,
          functionName: "fixedBorrowPositions",
          args: [maturity, accountMulti],
        })
        .then(([principal]) => principal),
    ).resolves.toBe(100_000n);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("keeps retried collection on the same network", async () => {
    const cardId = `${accountMulti}-retry`;
    const authorizedAt = new Date().toISOString();

    const body = {
      ...authorization.json.body,
      id: cardId,
      spend: { ...authorization.json.body.spend, amount: 300, cardId, authorizedAt },
    };

    await expect(remotePurchase(cardId, 300, authorizedAt)).resolves.toStrictEqual([200, 200, 3_000_000n]);
    vi.mocked(Panda.signIssuerOp).mockClear();

    const response = await appClient.index.$post({
      ...authorization,
      json: { ...authorization.json, action: "created", body },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(vi.mocked(Panda.signIssuerOp).mock.calls.map((parameters) => parameters[3])).toStrictEqual([remote.id]);
    const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
    expect(transaction?.hashes).toHaveLength(1);
    expect(transaction?.payload).toStrictEqual({
      type: "panda",
      bodies: [
        {
          ...authorization.json,
          action: "created",
          body,
          createdAt: authorizedAt,
          chainId: remote.id,
          sentAt: expect.any(String) as string,
          signed: Math.floor(new Date(authorizedAt).getTime() / 1000),
          whole: "3000000",
        },
      ],
    });
    expect(vi.mocked(captureException).mock.calls.map(([, hint]) => hint)).toStrictEqual([
      { level: "error", fingerprint: ["{{ default }}", "Replay"] },
    ]);
  });

  it("collects on another network when the stored one no longer covers", async () => {
    enableTracing();
    const cardId = `${accountMulti}-moved`;
    const authorizedAt = new Date().toISOString();
    const body = {
      ...authorization.json.body,
      id: cardId,
      spend: { ...authorization.json.body.spend, amount: 200, cardId, authorizedAt },
    };
    await database.insert(transactions).values([
      {
        id: cardId,
        cardId,
        hashes: [zeroHash],
        payload: { type: "panda", bodies: [{ ...authorization.json, action: "created", body, chainId: chain.id }] },
      },
    ]);

    const response = await appClient.index.$post({
      ...authorization,
      json: { ...authorization.json, action: "created", body },
    });

    expect(failedTraces).toStrictEqual([]);
    expect(captureException).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ level: "fatal" }));
    expect(response.status).toBe(200);
    const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
    expect(transaction?.payload).toStrictEqual({
      type: "panda",
      bodies: [
        { ...authorization.json, action: "created", body, chainId: chain.id },
        {
          ...authorization.json,
          action: "created",
          body,
          createdAt: authorizedAt,
          chainId: remote.id,
          sentAt: expect.any(String) as string,
          signed: Math.floor(new Date(authorizedAt).getTime() / 1000),
          whole: "2000000",
        },
      ],
    });
    expect(
      usdcToAddress(
        await remoteClient.waitForTransactionReceipt({ hash: transaction?.hashes[1] as Hex, confirmations: 0 }),
        Panda.collectors(remote.id)[0],
      ),
    ).toBe(2_000_000n);
    await vi.waitUntil(() => hookQueue.enqueue.mock.calls.length > 0);
    expect(hookQueue.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        receipt: {
          blockNumber: expect.any(Number) as number,
          chainId: remote.id,
          transactionHash: transaction?.hashes[1],
        },
      }),
      authorization.json.id,
    );
  });

  it("skips spends collected by an older issuer checker on the stored network", async () => {
    const cardId = `${accountMulti}-collected`;
    const authorizedAt = new Date();
    const body = {
      ...authorization.json.body,
      id: cardId,
      spend: { ...authorization.json.body.spend, amount: 500, cardId, authorizedAt: authorizedAt.toISOString() },
    };
    const operation = keccak256(
      encodeAbiParameters(
        [{ type: "uint256" }, { type: "uint256" }],
        [5_000_000n, BigInt(Math.floor(authorizedAt.getTime() / 1000))],
      ),
    );
    const checker = await publicClient
      .readContract({
        address: parse(Address, chains.get(chain.id)?.exaPreviewer),
        abi: exaPreviewerAbi,
        functionName: "discover",
        args: [factories.versions],
      })
      .then(({ issuerCheckers }) =>
        parse(
          Address,
          issuerCheckers.find((address) => address.toLowerCase() !== issuerCheckerAddress.toLowerCase()),
        ),
      );
    await Promise.all([
      anvilClient.setStorageAt({
        address: checker,
        index: keccak256(
          encodeAbiParameters(
            [{ type: "bytes32" }, { type: "bytes32" }],
            [operation, keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [accountMulti, 6n]))],
          ),
        ),
        value: padHex("0x1", { size: 32 }),
      }),
      database.insert(transactions).values([
        {
          id: cardId,
          cardId,
          hashes: [zeroHash],
          payload: { type: "panda", bodies: [{ ...authorization.json, action: "created", body, chainId: chain.id }] },
        },
      ]),
    ]);
    await expect(
      publicClient.readContract({
        address: checker,
        abi: issuerCheckerAbi,
        functionName: "collections",
        args: [accountMulti, operation],
      }),
    ).resolves.toBe(true);

    const response = await appClient.index.$post({
      ...authorization,
      json: { ...authorization.json, action: "created", body },
    });

    expect(response.status).toBe(200);
    await expect(
      database.query.transactions
        .findFirst({ where: eq(transactions.id, cardId) })
        .then((transaction) => transaction?.hashes),
    ).resolves.toStrictEqual([zeroHash]);
  });

  it("skips redelivered spends collected on the stored network", async () => {
    const cardId = `${accountMulti}-redelivered`;
    const authorizedAt = new Date();
    const body = {
      ...authorization.json.body,
      id: cardId,
      spend: { ...authorization.json.body.spend, amount: 600, cardId, authorizedAt: authorizedAt.toISOString() },
    };
    const operation = keccak256(
      encodeAbiParameters(
        [{ type: "uint256" }, { type: "uint256" }],
        [6_000_000n, BigInt(Math.floor(authorizedAt.getTime() / 1000))],
      ),
    );
    await Promise.all([
      anvilClient.setStorageAt({
        address: issuerCheckerAddress,
        index: keccak256(
          encodeAbiParameters(
            [{ type: "bytes32" }, { type: "bytes32" }],
            [operation, keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [accountMulti, 6n]))],
          ),
        ),
        value: padHex("0x1", { size: 32 }),
      }),
      database.insert(transactions).values([
        {
          id: cardId,
          cardId,
          hashes: [zeroHash],
          payload: { type: "panda", bodies: [{ ...authorization.json, action: "created", body, chainId: chain.id }] },
        },
      ]),
    ]);
    const { traceCall: trace } = traceClient;
    const { promise: answered, resolve } = Promise.withResolvers<unknown>();
    vi.spyOn(traceClient, "traceCall").mockImplementationOnce(async (parameters) => {
      await answered;
      return trace(parameters);
    });

    const response = await appClient.index.$post({
      ...authorization,
      json: { ...authorization.json, id: `${authorization.json.id}-redelivered`, action: "created", body },
    });
    resolve(null);

    expect(response.status).toBe(200);
    await expect(
      database.query.transactions
        .findFirst({ where: eq(transactions.id, cardId) })
        .then((transaction) => transaction?.hashes),
    ).resolves.toStrictEqual([zeroHash]);
  });

  it("skips redelivered spends collected on a network missing from the stored row", async () => {
    const cardId = `${accountMulti}-unrecorded`;
    const authorizedAt = new Date();
    const body = {
      ...authorization.json.body,
      id: cardId,
      spend: { ...authorization.json.body.spend, amount: 700, cardId, authorizedAt: authorizedAt.toISOString() },
    };
    const json = { ...authorization.json, id: `${authorization.json.id}-unrecorded`, action: "created", body } as const;
    await expect(appClient.index.$post({ ...authorization, json }).then(({ status }) => status)).resolves.toBe(200);
    const [stored] = await database
      .delete(transactions)
      .where(eq(transactions.id, cardId))
      .returning({ hashes: transactions.hashes, payload: transactions.payload });
    expect(stored?.payload).toMatchObject({ bodies: [{ chainId: remote.id }] });
    await remoteClient.waitForTransactionReceipt({ hash: stored?.hashes[0] as Hex, confirmations: 0 });
    vi.mocked(Panda.signIssuerOp).mockClear();
    const exaSend = vi.spyOn(keeper, "exaSend");

    const response = await appClient.index.$post({ ...authorization, json });

    expect(response.status).toBe(200);
    expect(exaSend).not.toHaveBeenCalled();
    expect(vi.mocked(Panda.signIssuerOp).mock.calls.map((parameters) => parameters[3])).toContain(remote.id);
    await expect(
      database.query.transactions
        .findFirst({ where: eq(transactions.id, cardId) })
        .then((transaction) => transaction && { hashes: transaction.hashes, payload: transaction.payload }),
    ).resolves.toStrictEqual({
      hashes: stored?.hashes,
      payload: {
        type: "panda",
        bodies: parse(object({ bodies: array(looseObject({})) }), stored?.payload).bodies.map((entry) => ({
          ...entry,
          sentAt: expect.any(String) as string,
        })),
      },
    });
  });

  it("fails collection when no network can collect", async () => {
    const empty = deriveAddress(exaAccountFactoryAddress, { x: padHex("0x404"), y: zeroHash });
    const cardId = `${empty}-empty`;
    await database
      .insert(credentials)
      .values([{ id: empty, publicKey: new Uint8Array(), account: empty, factory: exaAccountFactoryAddress }]);
    await database.insert(cards).values([{ id: cardId, credentialId: empty, tenant: "OP", lastFour: "2007", mode: 0 }]);
    const body = { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } };
    await database.insert(transactions).values([
      {
        id: cardId,
        cardId,
        hashes: [zeroHash],
        payload: { type: "panda", bodies: [{ ...authorization.json, action: "created", body, chainId: remote.id }] },
      },
    ]);

    const response = await appClient.index.$post({
      ...authorization,
      json: { ...authorization.json, action: "created", body },
    });

    expect(response.status).toBe(569);
    await expect(response.text()).resolves.toBe("bad collection");
    await redis.del(`mutex:card:{${empty}}`);
    await expect(
      database.query.transactions
        .findFirst({ where: eq(transactions.id, cardId) })
        .then((transaction) => transaction && { hashes: transaction.hashes, payload: transaction.payload }),
    ).resolves.toStrictEqual({
      hashes: [zeroHash],
      payload: { type: "panda", bodies: [{ ...authorization.json, action: "created", body, chainId: remote.id }] },
    });
    expect(captureException).toHaveBeenCalledWith(
      new Error("bad collection"),
      expect.objectContaining({
        level: "fatal",
        fingerprint: ["{{ default }}", "panda.collection", "created", "collectDebit", "unknown"],
      }),
    );
  });

  it("fails when no network covers the amount", async () => {
    const cardId = `${accountMulti}-uncovered`;
    const body = {
      ...authorization.json.body,
      id: cardId,
      spend: { ...authorization.json.body.spend, amount: 1_000_000, cardId },
    };
    const response = await appClient.index.$post({ ...authorization, json: { ...authorization.json, body } });

    expect(response.status).toBe(557);
    expect(segment.track).toHaveBeenCalledWith(
      expect.objectContaining({ event: "AuthorizationRejected", userId: accountMulti }),
    );
    await expect(
      database.query.transactions
        .findFirst({ where: eq(transactions.id, cardId) })
        .then((transaction) => transaction && { hashes: transaction.hashes, payload: transaction.payload }),
    ).resolves.toStrictEqual({
      hashes: [zeroHash],
      payload: {
        type: "panda",
        bodies: [
          {
            ...authorization.json,
            body: { ...body, spend: { ...body.spend, declinedReason: "InsufficientAccountLiquidity" } },
            createdAt: expect.any(String) as string,
            status: "declined",
          },
        ],
      },
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("reports failures on other networks", async () => {
    const failure = new Error("remote failure");
    const signIssuerOp = vi.mocked(Panda.signIssuerOp);
    const original = signIssuerOp.getMockImplementation()!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
    signIssuerOp.mockImplementation((operation, signer, verifyingContract, chainId) =>
      chainId === remote.id ? Promise.reject(failure) : original(operation, signer, verifyingContract, chainId),
    );
    const body = {
      ...authorization.json.body,
      id: `${accountMulti}-failure`,
      spend: { ...authorization.json.body.spend, amount: 100, cardId: `${accountMulti}-failure` },
    };

    try {
      await expect(
        appClient.index.$post({ ...authorization, json: { ...authorization.json, body } }).then(({ status }) => status),
      ).resolves.toBe(200);
      await expect(
        appClient.index
          .$post({ ...authorization, json: { ...authorization.json, action: "created", body } })
          .then(({ status }) => status),
      ).resolves.toBe(569);
    } finally {
      signIssuerOp.mockImplementation(original);
    }

    const warning = { level: "warning", tags: { chainId: remote.id } };
    expect(vi.mocked(captureException).mock.calls.filter(([error]) => error === failure)).toStrictEqual([
      [failure, warning],
    ]);
  });

  it("keeps the cardholder active when another network fails a stored settlement", async () => {
    const cardId = `${accountMulti}-stranded`;
    const failure = new Error("remote failure");
    const signIssuerOp = vi.mocked(Panda.signIssuerOp);
    const original = signIssuerOp.getMockImplementation()!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
    signIssuerOp.mockImplementation((operation, signer, verifyingContract, chainId) =>
      chainId === remote.id ? Promise.reject(failure) : original(operation, signer, verifyingContract, chainId),
    );
    const updateUser = vi.spyOn(panda, "updateUser").mockResolvedValue(userResponseTemplate);
    const authorizedAt = new Date().toISOString();
    const spend = { ...authorization.json.body.spend, amount: 100, authorizedAt, cardId, userId: accountMulti };
    const body = { ...authorization.json.body, id: cardId, spend };
    await database.insert(transactions).values([
      {
        id: cardId,
        cardId,
        hashes: [zeroHash],
        payload: { type: "panda", bodies: [{ ...authorization.json, action: "created", body, chainId: chain.id }] },
      },
    ]);

    try {
      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "completed",
          body: {
            ...body,
            spend: {
              ...spend,
              amount: 120,
              authorizedAmount: 100,
              postedAt: new Date().toISOString(),
              status: "completed",
            },
          },
        },
      });

      expect(response.status).toBe(569);
      await expect(response.text()).resolves.toBe("network failure");
    } finally {
      signIssuerOp.mockImplementation(original);
    }

    expect(updateUser).not.toHaveBeenCalled();
  });

  it("keeps the unauthorized decline over insufficient liquidity on another network", async () => {
    const cardId = `${accountMulti}-liquidity`;
    const signIssuerOp = vi.mocked(Panda.signIssuerOp);
    const original = signIssuerOp.getMockImplementation()!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
    const impostor = privateKeyToAccount(padHex("0x422"));
    signIssuerOp.mockImplementation((operation, signer, verifyingContract, chainId) =>
      original(operation, chainId === remote.id ? impostor : signer, verifyingContract, chainId),
    );
    const updateUser = vi.spyOn(panda, "updateUser").mockResolvedValue(userResponseTemplate);

    try {
      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "completed",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              amount: 1000,
              cardId,
              authorizedAt: new Date().toISOString(),
              postedAt: new Date().toISOString(),
              status: "completed",
              userId: accountMulti,
            },
          },
        },
      });

      expect(response.status).toBe(569);
    } finally {
      signIssuerOp.mockImplementation(original);
    }

    expect(updateUser).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        level: "fatal",
        fingerprint: ["{{ default }}", "panda.collection", "completed", "collectCredit", "Unauthorized"],
      }),
    );
    await expect(
      database.query.transactions.findFirst({ where: eq(transactions.id, cardId) }),
    ).resolves.toBeUndefined();
  });

  it("keeps the unauthorized decline over insufficient liquidity on the recorded network", async () => {
    const cardId = `${accountMulti}-recorded-liquidity`;
    const signIssuerOp = vi.mocked(Panda.signIssuerOp);
    const original = signIssuerOp.getMockImplementation()!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
    const impostor = privateKeyToAccount(padHex("0x423"));
    signIssuerOp.mockImplementation((operation, signer, verifyingContract, chainId) =>
      original(operation, chainId === remote.id ? impostor : signer, verifyingContract, chainId),
    );
    const updateUser = vi.spyOn(panda, "updateUser").mockResolvedValue(userResponseTemplate);
    const spend = {
      ...authorization.json.body.spend,
      amount: 1000,
      authorizedAt: new Date().toISOString(),
      cardId,
      userId: accountMulti,
    };
    const body = { ...authorization.json.body, id: cardId, spend };
    await database.insert(transactions).values([
      {
        id: cardId,
        cardId,
        hashes: [zeroHash],
        payload: { type: "panda", bodies: [{ ...authorization.json, action: "created", body, chainId: chain.id }] },
      },
    ]);

    try {
      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "completed",
          body: { ...body, spend: { ...spend, postedAt: new Date().toISOString(), status: "completed" } },
        },
      });

      expect(response.status).toBe(569);
    } finally {
      signIssuerOp.mockImplementation(original);
    }

    expect(updateUser).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        level: "fatal",
        fingerprint: ["{{ default }}", "panda.collection", "completed", "collectCredit", "Unauthorized"],
      }),
    );
    await expect(database.query.transactions.findFirst({ where: eq(transactions.id, cardId) })).resolves.toMatchObject({
      hashes: [zeroHash],
      payload: { bodies: [{ action: "created" }] },
    });
  });

  it("does not resign for the checker already signed for on other networks", async () => {
    const signIssuerOp = vi.mocked(Panda.signIssuerOp);
    const original = signIssuerOp.getMockImplementation()!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
    const impostor = privateKeyToAccount(padHex("0x421"));
    signIssuerOp.mockImplementation((operation, signer, verifyingContract, chainId) =>
      original(operation, chainId === remote.id ? impostor : signer, verifyingContract, chainId),
    );

    try {
      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: `${accountMulti}-unauthorized`,
            spend: { ...authorization.json.body.spend, amount: 100, cardId: `${accountMulti}-unauthorized` },
          },
        },
      });

      expect(response.status).toBe(569);
      await expect(response.text()).resolves.toMatch(
        /^The contract function "collectDebit" reverted\.\n\nError: Unauthorized\(\)\n/,
      );
    } finally {
      signIssuerOp.mockImplementation(original);
    }

    const checker = await remoteClient
      .readContract({ address: accountMulti, abi: upgradeableModularAccountAbi, functionName: "getInstalledPlugins" })
      .then(([plugin]) =>
        remoteClient.readContract({
          address: parse(Address, plugin),
          abi: exaPluginAbi,
          functionName: "ISSUER_CHECKER",
        }),
      );
    expect(
      signIssuerOp.mock.calls.filter((parameters) => parameters[3] === remote.id).map((parameters) => parameters[2]),
    ).toStrictEqual([checker]);
    await expect(
      database.query.transactions.findFirst({ where: eq(transactions.id, `${accountMulti}-unauthorized`) }),
    ).resolves.toBeUndefined();
    expect(captureException).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        level: "fatal",
        fingerprint: ["{{ default }}", "panda.collection", "created", "collectDebit", "Unauthorized"],
      }),
    );
  });

  it("collects on the network that keeps a queued withdrawal", async () => {
    const cardId = `${accountMulti}-reserved`;
    await database
      .insert(cards)
      .values([{ id: cardId, credentialId: accountMulti, tenant: "OP", lastFour: "2014", mode: 0 }]);
    await keeper.exaSend(
      { name: "mint usdc", op: "tx.mint" },
      { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [accountMulti, 100_000_000n] },
    );
    await keeper.exaSend(
      { name: "poke", op: "exa.poke" },
      { address: accountMulti, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
    );
    await anvilClient.setBalance({ address: ownerMulti.account.address, value: 10n ** 24n });
    await anvilClient.waitForTransactionReceipt({
      hash: await ownerMulti.writeContract({
        address: accountMulti,
        abi: [...exaPluginAbi, ...upgradeableModularAccountAbi],
        functionName: "execute",
        args: [
          accountMulti,
          0n,
          encodeFunctionData({
            abi: exaPluginAbi,
            functionName: "propose",
            args: [
              marketUSDCAddress,
              60_000_000n,
              ProposalType.Withdraw,
              encodeAbiParameters([{ type: "address" }], [ownerMulti.account.address]),
            ],
          }),
        ],
      }),
    });

    const reserved = () =>
      Promise.all([
        publicClient.readContract({
          address: marketUSDCAddress,
          abi: marketAbi,
          functionName: "balanceOf",
          args: [accountMulti],
        }),
        publicClient
          .readContract({
            address: exaPreviewerAddress,
            abi: exaPreviewerAbi,
            functionName: "pendingProposals",
            args: [accountMulti],
          })
          .then((proposals) => proposals.map(({ proposal: { amount } }) => amount)),
      ]);
    const before = await reserved();
    const traceCall = vi.spyOn(traceClient, "traceCall");

    await expect(remotePurchase(cardId, 5000)).resolves.toStrictEqual([200, 200, 50_000_000n]);
    expect(
      traceCall.mock.calls.filter(([{ from, to }]) => from === accountMulti && to === exaPreviewerAddress),
    ).toHaveLength(2);
    await expect(reserved()).resolves.toStrictEqual(before);
    expect(before[1]).toStrictEqual([60_000_000n]);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("reports a failed proposal check and collects on another covering network", async () => {
    const cardId = `${accountMulti}-proposal-check`;
    await database
      .insert(cards)
      .values([{ id: cardId, credentialId: accountMulti, tenant: "OP", lastFour: "2015", mode: 0 }]);
    await keeper.exaSend(
      { name: "mint usdc", op: "tx.mint" },
      { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [accountMulti, 100_000_000n] },
    );
    await keeper.exaSend(
      { name: "poke", op: "exa.poke" },
      { address: accountMulti, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
    );
    const body = {
      ...authorization.json.body,
      id: cardId,
      spend: { ...authorization.json.body.spend, amount: 1000, cardId, authorizedAt: new Date().toISOString() },
    };
    await expect(
      appClient.index.$post({ ...authorization, json: { ...authorization.json, body } }).then(({ status }) => status),
    ).resolves.toBe(200);
    const failure = new Error("trace failure");
    const traceCall = traceClient.traceCall.bind(traceClient);
    vi.spyOn(traceClient, "traceCall").mockImplementation((parameters) =>
      parameters.from === accountMulti && parameters.to === exaPreviewerAddress
        ? Promise.reject(failure)
        : traceCall(parameters),
    );

    const { status } = await appClient.index.$post({
      ...authorization,
      json: { ...authorization.json, action: "created", body },
    });

    expect(status).toBe(200);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(failure, {
      level: "warning",
      tags: { chainId: chain.id },
    });
    await expect(
      database.query.transactions
        .findFirst({ where: eq(transactions.id, cardId) })
        .then((transaction) =>
          remoteClient.waitForTransactionReceipt({ hash: transaction?.hashes[0] as Hex, confirmations: 0 }),
        )
        .then((receipt) => usdcToAddress(receipt, Panda.collectors(remote.id)[0])),
    ).resolves.toBe(10_000_000n);
  });

  async function remotePurchase(cardId: string, amount: number, authorizedAt = new Date().toISOString()) {
    const body = {
      ...authorization.json.body,
      id: cardId,
      spend: { ...authorization.json.body.spend, amount, cardId, authorizedAt },
    };
    enableTracing();
    const requested = await appClient.index
      .$post({ ...authorization, json: { ...authorization.json, body } })
      .then(({ status }) => status);
    const created = await appClient.index
      .$post({ ...authorization, json: { ...authorization.json, action: "created", body } })
      .then(({ status }) => status);
    expect(failedTraces).toStrictEqual([]);
    expect(captureException).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ level: "fatal" }));
    return [
      requested,
      created,
      usdcToAddress(
        await database.query.transactions
          .findFirst({ where: eq(transactions.id, cardId) })
          .then((transaction) =>
            remoteClient.waitForTransactionReceipt({ hash: transaction?.hashes[0] as Hex, confirmations: 0 }),
          ),
        Panda.collectors(remote.id)[0],
      ),
    ];
  }
});

describe("partial", () => {
  const remote = alchemyChains.get(moonbeamDev.id) as Chain;
  const remoteClient = createPublicClient({ chain: remote, transport: http() });
  const remoteKeeper = wallet(privateKeyToAccount(padHex("0x69")), remote);
  const clients = new Map([
    [chain.id, createPublicClient({ chain, transport: http() })],
    [remote.id, remoteClient],
  ]);

  it("authorizes and collects debit split across networks", async () => {
    enableTracing();
    const user = await prepare("split");
    await recall(user);
    const events = await listen(user.account);

    await expect(purchase(user, 15_000).then(({ status }) => status)).resolves.toBe(200);
    const { status } = await purchase(user, 15_000, "created");

    expect(failedTraces).toStrictEqual([]);
    expect(captureException).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ level: "fatal" }));
    expect(status).toBe(200);

    const collections = await collected(user.cardId);
    expect(collections.map(({ chainId }) => chainId).toSorted()).toStrictEqual([chain.id, remote.id].toSorted());
    expect(collections.reduce((total, { amount }) => total + amount, 0n)).toBe(150_000_000n);
    expect(collections.every(({ amount, recorded }) => amount > 0n && recorded === amount)).toBe(true);
    const record = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
    const { bodies } = parse(Bodies, record?.payload);
    const { blockNumber } = await publicClient.waitForTransactionReceipt({
      hash: record?.hashes[bodies.findIndex(({ chainId }) => chainId === chain.id)] as Hex,
      confirmations: 0,
    });
    await vi.waitFor(() => expect(events).toHaveBeenCalledWith("card", String(blockNumber)));
    expect(segment.track).toHaveBeenCalledWith(
      expect.objectContaining({ event: "TransactionAuthorized", userId: user.account }),
    );
    expect(hookQueue.enqueue.mock.calls.filter(([{ receipt }]) => receipt)).toStrictEqual([
      [
        {
          account: user.account,
          receipt: {
            blockNumber: expect.any(Number) as number,
            chainId: expect.any(Number) as number,
            transactionHash: expect.any(String) as string,
          },
          tenant: "OP",
        },
        authorization.json.id,
      ],
    ]);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("splits around a queued withdrawal", async () => {
    const user = await prepare("queued");
    const signer = createWalletClient({ chain, transport: http(), account: user.signer });
    await anvilClient.setBalance({ address: user.signer.address, value: 10n ** 24n });
    await anvilClient.waitForTransactionReceipt({
      hash: await signer.writeContract({
        address: user.account,
        abi: [...exaPluginAbi, ...upgradeableModularAccountAbi],
        functionName: "execute",
        args: [
          user.account,
          0n,
          encodeFunctionData({
            abi: exaPluginAbi,
            functionName: "propose",
            args: [
              marketUSDCAddress,
              40_000_000n,
              ProposalType.Withdraw,
              encodeAbiParameters([{ type: "address" }], [user.signer.address]),
            ],
          }),
        ],
      }),
    });
    await recall(user);

    await expect(purchase(user, 15_000).then(({ status }) => status)).resolves.toBe(200);
    const { status } = await purchase(user, 15_000, "created");

    expect(status).toBe(200);
    const collections = await collected(user.cardId);
    expect(collections.reduce((total, { amount }) => total + amount, 0n)).toBe(150_000_000n);
    expect(
      collections.filter(({ chainId }) => chainId === chain.id).reduce((total, { amount }) => total + amount, 0n),
    ).toBeLessThanOrEqual(60_000_000n);
  });

  it("splits around a queued withdrawal and redemption", async () => {
    const user = await prepare("redeeming");
    const signer = createWalletClient({ chain, transport: http(), account: user.signer });
    await anvilClient.setBalance({ address: user.signer.address, value: 10n ** 24n });
    for (const [amount, type] of [
      [40_000_000n, ProposalType.Withdraw],
      [20_000_000n, ProposalType.Redeem],
    ] as const) {
      await anvilClient.waitForTransactionReceipt({
        hash: await signer.writeContract({
          address: user.account,
          abi: [...exaPluginAbi, ...upgradeableModularAccountAbi],
          functionName: "execute",
          args: [
            user.account,
            0n,
            encodeFunctionData({
              abi: exaPluginAbi,
              functionName: "propose",
              args: [
                marketUSDCAddress,
                amount,
                type,
                encodeAbiParameters([{ type: "address" }], [user.signer.address]),
              ],
            }),
          ],
        }),
      });
    }
    await recall(user);

    await expect(purchase(user, 13_500).then(({ status }) => status)).resolves.toBe(200);
    const { status } = await purchase(user, 13_500, "created");

    expect(status).toBe(200);
    const collections = await collected(user.cardId);
    expect(collections.reduce((total, { amount }) => total + amount, 0n)).toBe(135_000_000n);
    expect(
      collections.filter(({ chainId }) => chainId === chain.id).reduce((total, { amount }) => total + amount, 0n),
    ).toBeLessThanOrEqual(40_000_000n);
  });

  it("splits collection around a queued withdrawal that the whole amount would take", async () => {
    const user = await prepare("reserved");
    await reserve(user);

    await expect(purchase(user, 12_000).then(({ status }) => status)).resolves.toBe(200);
    await expect(purchase(user, 12_000, "created").then(({ status }) => status)).resolves.toBe(200);

    const collections = await collected(user.cardId);
    expect(collections.map(({ chainId }) => chainId).toSorted()).toStrictEqual([chain.id, remote.id].toSorted());
    expect(collections.reduce((total, { amount }) => total + amount, 0n)).toBe(120_000_000n);
    expect(
      collections.filter(({ chainId }) => chainId === chain.id).reduce((total, { amount }) => total + amount, 0n),
    ).toBeLessThanOrEqual(50_000_000n);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("collects the whole amount when a split part cannot be inspected", async () => {
    const user = await prepare("blind");
    await reserve(user);
    await expect(purchase(user, 12_000).then(({ status }) => status)).resolves.toBe(200);
    const failure = new Error("trace failure");
    const traceCall = traceClient.traceCall.bind(traceClient);
    vi.spyOn(traceClient, "traceCall").mockImplementation((parameters) =>
      parameters.to === user.account &&
      parameters.data &&
      ![...decodeFunctionData({ abi: exaPluginAbi, data: parameters.data }).args].includes(120_000_000n)
        ? Promise.reject(failure)
        : traceCall(parameters),
    );

    await expect(purchase(user, 12_000, "created").then(({ status }) => status)).resolves.toBe(200);

    const collections = await collected(user.cardId);
    expect(collections.map(({ amount, chainId }) => [chainId, amount])).toStrictEqual([[chain.id, 120_000_000n]]);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(failure, {
      level: "warning",
      tags: { chainId: chain.id },
    });
  });

  it("fails a forced split capture without deactivating when a part cannot be inspected", async () => {
    const user = await prepare("forced");
    await recall(user);
    const updateUser = vi.spyOn(panda, "updateUser").mockResolvedValue(userResponseTemplate);
    const failure = new Error("trace failure");
    const traceCall = traceClient.traceCall.bind(traceClient);
    vi.spyOn(traceClient, "traceCall").mockImplementation((parameters) =>
      parameters.to === user.account &&
      parameters.data &&
      ![...decodeFunctionData({ abi: exaPluginAbi, data: parameters.data }).args].includes(150_000_000n)
        ? Promise.reject(failure)
        : traceCall(parameters),
    );

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "completed",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...authorization.json.body.spend,
            amount: 15_000,
            authorizedAt: user.authorizedAt,
            cardId: user.cardId,
            postedAt: new Date().toISOString(),
            status: "completed",
            userId: user.user,
          },
        },
      },
    });

    expect(response.status).toBe(569);
    expect(updateUser).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledWith(failure, { level: "warning", tags: { chainId: chain.id } });
    await expect(
      database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) }),
    ).resolves.toBeUndefined();
  });

  it("reports a failed proposal check and collects the whole amount", async () => {
    const user = await prepare("unchecked");
    await reserve(user);
    await expect(purchase(user, 12_000).then(({ status }) => status)).resolves.toBe(200);
    const failure = new Error("trace failure");
    const traceCall = traceClient.traceCall.bind(traceClient);
    vi.spyOn(traceClient, "traceCall").mockImplementation((parameters) =>
      parameters.from === user.account ? Promise.reject(failure) : traceCall(parameters),
    );

    await expect(purchase(user, 12_000, "created").then(({ status }) => status)).resolves.toBe(200);

    const collections = await collected(user.cardId);
    expect(collections.map(({ amount, chainId }) => [chainId, amount])).toStrictEqual([[chain.id, 120_000_000n]]);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(failure, {
      level: "warning",
      tags: { chainId: chain.id },
    });
  });

  it("authorizes and collects credit split across networks", async () => {
    const user = await prepare("credit-split", 1);
    await recall(user);

    await expect(purchase(user, 15_000).then(({ status }) => status)).resolves.toBe(200);
    await expect(purchase(user, 15_000, "created").then(({ status }) => status)).resolves.toBe(200);

    const collections = await collected(user.cardId);
    expect(collections.map(({ chainId }) => chainId).toSorted()).toStrictEqual([chain.id, remote.id].toSorted());
    expect(collections.reduce((total, { amount }) => total + amount, 0n)).toBe(150_000_000n);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("authorizes credit split at the combined limit", async () => {
    const user = await prepare("credit-limit", 1);
    const snapshots = await recall(user);
    const authorized = Math.floor(new Date(user.authorizedAt).getTime() / 1000);
    const next = authorized - (authorized % MATURITY_INTERVAL) + MATURITY_INTERVAL;
    const maturity = BigInt(next - authorized < MIN_BORROW_INTERVAL ? next + MATURITY_INTERVAL : next);
    const markets = await Promise.all(
      [publicClient, remoteClient].map((client) =>
        client
          .readContract({
            address: parse(Address, chains.get(client.chain.id)?.exaPreviewer),
            abi: exaPreviewerAbi,
            functionName: "discover",
            args: [factories.versions],
          })
          .then(({ exaUSDC }) => exaUSDC),
      ),
    );
    const total = markets.reduce(
      (sum, market, index) => sum + (limit(snapshots[index], market, maturity, authorized) ?? 0n),
      0n,
    );
    const cents = Number(total / 10n ** 4n);

    const over = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        body: {
          ...authorization.json.body,
          id: `${user.cardId}-over`,
          spend: {
            ...authorization.json.body.spend,
            amount: cents + 1,
            authorizedAt: user.authorizedAt,
            cardId: user.cardId,
            userId: user.user,
          },
        },
      },
    });
    await expect(purchase(user, cents).then(({ status }) => status)).resolves.toBe(200);
    await expect(purchase(user, cents, "created").then(({ status }) => status)).resolves.toBe(200);

    expect(over.status).toBe(557);
    const collections = await collected(user.cardId);
    expect(collections.map(({ chainId }) => chainId).toSorted()).toStrictEqual([chain.id, remote.id].toSorted());
    expect(collections.reduce((sum, { amount }) => sum + amount, 0n)).toBe(BigInt(cents) * 10n ** 4n);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("authorizes a split without transaction id", async () => {
    const user = await prepare("anonymous");
    await recall(user);

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        body: {
          ...authorization.json.body,
          id: undefined,
          spend: {
            ...authorization.json.body.spend,
            amount: 15_000,
            authorizedAt: user.authorizedAt,
            cardId: user.cardId,
            userId: user.user,
          },
        },
      },
    });

    expect(response.status).toBe(200);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("signs split parts apart from full purchases of the same second", async () => {
    const user = await prepare("apart");
    await recall(user);
    await purchase(user, 15_000);
    vi.mocked(Panda.signIssuerOp).mockClear();

    await expect(purchase(user, 15_000, "created").then(({ status }) => status)).resolves.toBe(200);

    const authorized = Math.floor(new Date(user.authorizedAt).getTime() / 1000);
    const stamps = vi
      .mocked(Panda.signIssuerOp)
      .mock.calls.filter(([{ amount }]) => amount !== 150_000_000n)
      .map(([{ timestamp }]) => timestamp);
    expect(stamps).toHaveLength(2);
    expect(stamps.every((timestamp) => timestamp < authorized && timestamp > authorized - 3600)).toBe(true);
  });

  it("signs split parts apart from full purchases when the transaction id hashes to no shift", async () => {
    const user = await prepare("unshifted"); // cspell:ignore unshifted
    const unshifted = { ...user, cardId: "00000000-0000-4000-8000-000000000053" };
    await database
      .insert(cards)
      .values([{ id: unshifted.cardId, credentialId: user.account, tenant: "OP", lastFour: "3001", mode: 0 }]);
    await recall(user);
    await purchase(unshifted, 15_000);
    vi.mocked(Panda.signIssuerOp).mockClear();

    await expect(purchase(unshifted, 15_000, "created").then(({ status }) => status)).resolves.toBe(200);

    const authorized = Math.floor(new Date(user.authorizedAt).getTime() / 1000);
    const stamps = vi
      .mocked(Panda.signIssuerOp)
      .mock.calls.filter(([{ amount }]) => amount !== 150_000_000n)
      .map(([{ timestamp }]) => timestamp);
    expect(stamps).toHaveLength(2);
    expect(stamps.every((timestamp) => timestamp < authorized && timestamp > authorized - 3600)).toBe(true);
  });

  it("keeps retried split collection", async () => {
    const user = await prepare("retry");
    await recall(user);
    await purchase(user, 15_000);
    await purchase(user, 15_000, "created");
    const before = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });

    await expect(purchase(user, 15_000, "created").then(({ status }) => status)).resolves.toBe(200);

    await expect(
      database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) }),
    ).resolves.toStrictEqual(before);
    expect(vi.mocked(captureException).mock.calls.map(([, hint]) => hint)).toStrictEqual([
      { level: "error", fingerprint: ["{{ default }}", "Replay"] },
    ]);
  });

  it("keeps a split authorization redelivered under another event", async () => {
    const user = await prepare("redelivered");
    await recall(user);
    await purchase(user, 15_000);
    await purchase(user, 15_000, "created");
    const before = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
    const mint = {
      address: usdcAddress,
      abi: mockERC20Abi,
      functionName: "mint",
      args: [user.account, 100_000_000n],
    } as const;
    const poke = { address: user.account, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] } as const;
    await Promise.all([
      keeper.exaSend({ name: "mint usdc", op: "tx.mint" }, mint),
      remoteKeeper.exaSend({ name: "mint usdc", op: "tx.mint" }, mint),
    ]);
    await Promise.all([
      keeper.exaSend({ name: "poke", op: "exa.poke" }, poke),
      remoteKeeper.exaSend({ name: "poke", op: "exa.poke" }, poke),
    ]);
    await recall(user);

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "created",
        id: "fedcba-654321",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...authorization.json.body.spend,
            amount: 15_000,
            authorizedAt: user.authorizedAt,
            cardId: user.cardId,
            userId: user.user,
          },
        },
      },
    });

    expect(response.status).toBe(200);
    await expect(
      database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) }),
    ).resolves.toStrictEqual(before);
  });

  it("completes split collection when a landed part lost its record", async () => {
    const user = await prepare("lost");
    await recall(user);
    await purchase(user, 15_000);
    await purchase(user, 15_000, "created");
    const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
    const { bodies } = parse(Bodies, transaction?.payload);
    await database
      .update(transactions)
      .set({ hashes: transaction?.hashes.slice(0, 1), payload: { type: "panda", bodies: bodies.slice(0, 1) } })
      .where(eq(transactions.id, user.cardId));

    await expect(purchase(user, 15_000, "created").then(({ status }) => status)).resolves.toBe(200);

    const restored = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
    expect(restored?.hashes).toHaveLength(2);
    expect(rows(restored)).toStrictEqual(rows(transaction));
    expect(vi.mocked(captureException).mock.calls.map(([, hint]) => hint)).toStrictEqual([
      { level: "error", fingerprint: ["{{ default }}", "Replay"] },
    ]);
  });

  it("reuses the split plan when every record is lost", async () => {
    const user = await prepare("forgotten");
    await recall(user);
    await purchase(user, 15_000);
    await expect(purchase(user, 15_000, "created").then(({ status }) => status)).resolves.toBe(200);
    const original = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
    await database.delete(transactions).where(eq(transactions.id, user.cardId));

    await expect(purchase(user, 15_000, "created").then(({ status }) => status)).resolves.toBe(200);

    const restored = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
    expect(restored?.hashes).toHaveLength(2);
    expect(rows(restored)).toStrictEqual(rows(original));
    expect(vi.mocked(captureException).mock.calls.map(([, hint]) => hint)).toStrictEqual([
      { level: "error", fingerprint: ["{{ default }}", "Replay"] },
    ]);
  });

  it("reuses the split plan when a settlement finds no record", async () => {
    const user = await prepare("settled");
    await recall(user);
    await purchase(user, 15_000);
    await purchase(user, 15_000, "created");
    const original = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
    await database.delete(transactions).where(eq(transactions.id, user.cardId));

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "completed",
        id: "fedcba-654321",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...authorization.json.body.spend,
            amount: 15_000,
            authorizedAmount: 15_000,
            authorizedAt: user.authorizedAt,
            postedAt: new Date().toISOString(),
            cardId: user.cardId,
            status: "completed",
            userId: user.user,
          },
        },
      },
    });

    expect(response.status).toBe(200);
    const restored = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
    expect(restored?.hashes).toHaveLength(2);
    expect(rows(restored)).toStrictEqual(
      rows(original).map((part) => ({ ...part, action: "completed", id: "fedcba-654321" })),
    );
  });

  it("replays a recovered single network plan when the settlement amount differs", async () => {
    const user = await prepare("resettled");
    await recall(user);
    await purchase(user, 5000);
    await purchase(user, 5000, "created");
    await database.delete(transactions).where(eq(transactions.id, user.cardId));

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "completed",
        id: "fedcba-654321",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...authorization.json.body.spend,
            amount: 6000,
            authorizedAmount: 5000,
            authorizedAt: user.authorizedAt,
            postedAt: new Date().toISOString(),
            cardId: user.cardId,
            status: "completed",
            userId: user.user,
          },
        },
      },
    });

    expect(response.status).toBe(200);
    const collections = await collected(user.cardId);
    expect(collections.reduce((total, { amount }) => total + amount, 0n)).toBe(10_000_000n);
  });

  it("records the amount of a recovered single network plan", async () => {
    const user = await prepare("recorded");
    await purchase(user, 5000);
    await redis.hset(`split:${user.cardId}`, {
      "completed:fedcba-654321": JSON.stringify([
        {
          chainId: chain.id,
          collected: "60000000",
          timestamp: Math.floor(new Date(user.authorizedAt).getTime() / 1000) - 60,
        },
      ]),
      version: "1",
    });

    await expect(purchase(user, 5000, "created").then(({ status }) => status)).resolves.toBe(200);

    await expect(collected(user.cardId)).resolves.toStrictEqual([
      { amount: 60_000_000n, chainId: chain.id, recorded: 60_000_000n },
    ]);
  });

  it("keeps a recovered part apart from another operation of the same amount", async () => {
    const user = await prepare("rekeyed");
    const part =
      Math.floor(new Date(user.authorizedAt).getTime() / 1000) -
      1 -
      Number(BigInt(keccak256(toBytes(user.cardId))) % 3599n);
    const settled = part - 60;
    const body = {
      ...authorization.json,
      action: "created",
      body: {
        ...authorization.json.body,
        id: user.cardId,
        spend: {
          ...authorization.json.body.spend,
          amount: 6000,
          authorizedAt: user.authorizedAt,
          cardId: user.cardId,
          userId: user.user,
        },
      },
      collected: "30000000",
    };
    await database.insert(transactions).values([
      {
        id: user.cardId,
        cardId: user.cardId,
        hashes: [zeroHash, zeroHash],
        payload: {
          type: "panda",
          bodies: [
            { ...body, chainId: chain.id },
            { ...body, chainId: remote.id },
          ],
        },
      },
    ]);
    await redis.hset(`split:${user.cardId}`, {
      "completed:fedcba-654321": JSON.stringify([{ chainId: remote.id, collected: "30000000", timestamp: settled }]),
      version: "1",
    });
    const checker = await remoteClient
      .readContract({ address: user.account, abi: upgradeableModularAccountAbi, functionName: "getInstalledPlugins" })
      .then(([plugin]) =>
        remoteClient.readContract({
          address: parse(Address, plugin),
          abi: exaPluginAbi,
          functionName: "ISSUER_CHECKER",
        }),
      );
    await Promise.all([
      keeper.exaSend(
        { name: "collect", op: "exa.collect" },
        {
          address: user.account,
          abi: exaPluginAbi,
          functionName: "collectDebit",
          args: [
            30_000_000n,
            BigInt(part),
            await Panda.signIssuerOp({ account: user.account, amount: 30_000_000n, timestamp: part }, issuer),
          ],
        },
      ),
      remoteKeeper.exaSend(
        { name: "collect", op: "exa.collect" },
        {
          address: user.account,
          abi: exaPluginAbi,
          functionName: "collectDebit",
          args: [
            30_000_000n,
            BigInt(settled),
            await Panda.signIssuerOp(
              { account: user.account, amount: 30_000_000n, timestamp: settled },
              issuer,
              checker,
              remote.id,
            ),
          ],
        },
      ),
    ]);

    await expect(purchase(user, 6000, "created").then(({ status }) => status)).resolves.toBe(200);

    const collections = await collected(user.cardId);
    expect(collections.slice(2)).toStrictEqual([{ amount: 30_000_000n, chainId: remote.id, recorded: 30_000_000n }]);
  });

  it("skips a settlement planned before the authorization claimed", async () => {
    const user = await prepare("overlapped");
    await recall(user);
    const { traceCall: trace } = traceClient;
    const { promise: home, resolve } = Promise.withResolvers<unknown>();
    onTestFinished(() => resolve(null));
    vi.spyOn(traceClient, "traceCall").mockImplementation(async (parameters) => {
      await home;
      return trace(parameters);
    });
    await purchase(user, 5000);
    await purchase(user, 5000, "created");
    await expect(collected(user.cardId).then((parts) => parts.map(({ chainId }) => chainId))).resolves.toStrictEqual([
      remote.id,
    ]);
    await database.delete(transactions).where(eq(transactions.id, user.cardId));
    vi.spyOn(redis, "hgetall").mockResolvedValueOnce({});

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "completed",
        id: "fedcba-654321",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...authorization.json.body.spend,
            amount: 5000,
            authorizedAmount: 5000,
            authorizedAt: user.authorizedAt,
            postedAt: new Date().toISOString(),
            cardId: user.cardId,
            status: "completed",
            userId: user.user,
          },
        },
      },
    });

    expect(response.status).toBe(569);
    await expect(response.text()).resolves.toBe("plan changed");
    expect(segment.track).not.toHaveBeenCalledWith(expect.objectContaining({ event: "PandaCollectionFailed" }));
    expect(captureException).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ level: "fatal" }));
    await expect(
      database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) }),
    ).resolves.toBeUndefined();
  });

  it("skips an authorization already collected by a force capture", async () => {
    const user = await prepare("forced");
    await recall(user);
    await purchase(user, 15_000);
    await expect(
      appClient.index
        .$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            id: "fedcba-654321",
            body: {
              ...authorization.json.body,
              id: user.cardId,
              spend: {
                ...authorization.json.body.spend,
                amount: 15_000,
                authorizedAmount: 15_000,
                authorizedAt: user.authorizedAt,
                postedAt: new Date().toISOString(),
                cardId: user.cardId,
                status: "completed",
                userId: user.user,
              },
            },
          },
        })
        .then(({ status }) => status),
    ).resolves.toBe(200);

    await expect(purchase(user, 15_000, "created").then(({ status }) => status)).resolves.toBe(200);

    const collections = await collected(user.cardId);
    expect(collections.reduce((total, { amount }) => total + amount, 0n)).toBe(150_000_000n);
  });

  it("keeps a split force capture redelivered under another event", async () => {
    const user = await prepare("recaptured");
    await recall(user);
    const { authorizedAmount, ...spend } = authorization.json.body.spend;
    const settlement = (id: string) =>
      appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "completed",
          id,
          body: {
            ...authorization.json.body,
            id: user.cardId,
            spend: {
              ...spend,
              amount: 15_000,
              authorizedAt: user.authorizedAt,
              postedAt: new Date().toISOString(),
              cardId: user.cardId,
              status: "completed",
              userId: user.user,
            },
          },
        },
      });
    await expect(settlement(authorization.json.id).then(({ status }) => status)).resolves.toBe(200);
    const before = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
    const mint = {
      address: usdcAddress,
      abi: mockERC20Abi,
      functionName: "mint",
      args: [user.account, 100_000_000n],
    } as const;
    const poke = { address: user.account, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] } as const;
    await Promise.all([
      keeper.exaSend({ name: "mint usdc", op: "tx.mint" }, mint),
      remoteKeeper.exaSend({ name: "mint usdc", op: "tx.mint" }, mint),
    ]);
    await Promise.all([
      keeper.exaSend({ name: "poke", op: "exa.poke" }, poke),
      remoteKeeper.exaSend({ name: "poke", op: "exa.poke" }, poke),
    ]);
    await recall(user);

    const response = await settlement("fedcba-654321");

    expect(response.status).toBe(200);
    await expect(
      database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) }),
    ).resolves.toStrictEqual(before);
    const collections = await collected(user.cardId);
    expect(collections.map(({ chainId }) => chainId).toSorted()).toStrictEqual([chain.id, remote.id].toSorted());
    expect(collections.reduce((total, { amount }) => total + amount, 0n)).toBe(150_000_000n);
  });

  it("skips collection when another plan was saved meanwhile", async () => {
    const user = await prepare("raced");
    await recall(user);
    await purchase(user, 15_000);
    await redis.hset(
      `split:${user.cardId}`,
      `created:${authorization.json.id}`,
      JSON.stringify([{ chainId: chain.id, collected: "150000000" }]),
    );
    vi.spyOn(redis, "hgetall").mockResolvedValueOnce({});

    await expect(purchase(user, 15_000, "created").then(({ status }) => status)).resolves.toBe(569);

    await expect(
      database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) }),
    ).resolves.toBeUndefined();
  });

  it("skips a single network collection when another plan was saved meanwhile", async () => {
    const user = await prepare("overtaken");
    await recall(user);
    await purchase(user, 5000);
    await redis.hset(
      `split:${user.cardId}`,
      `created:${authorization.json.id}`,
      JSON.stringify([
        { chainId: chain.id, collected: "25000000" },
        { chainId: remote.id, collected: "25000000" },
      ]),
    );
    vi.spyOn(redis, "hgetall").mockResolvedValueOnce({});

    await expect(purchase(user, 5000, "created").then(({ status }) => status)).resolves.toBe(569);

    await expect(
      database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) }),
    ).resolves.toBeUndefined();
  });

  it("keeps a claimed part that no longer covers", async () => {
    const user = await prepare("pinned");
    await recall(user);
    await purchase(user, 15_000);
    await redis.hset(`split:${user.cardId}`, {
      [`created:${authorization.json.id}`]: JSON.stringify([{ chainId: chain.id, collected: "150000000" }]),
      version: "1",
    });

    const response = await purchase(user, 15_000, "created");

    expect(response.status).toBe(569);
    await expect(response.text()).resolves.toContain("InsufficientAccountLiquidity");
    await expect(
      database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) }),
    ).resolves.toBeUndefined();
  });

  it("suspects split settlement collection failures", async () => {
    const user = await prepare("drained");
    await recall(user);
    await redis.hset(`split:${user.cardId}`, {
      [`created:${authorization.json.id}`]: JSON.stringify([
        { chainId: chain.id, collected: "30000000" },
        { chainId: remote.id, collected: "220000000" },
      ]),
      version: "1",
    });
    const updateUser = vi.spyOn(panda, "updateUser").mockResolvedValue(userResponseTemplate);

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "completed",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...authorization.json.body.spend,
            amount: 25_000,
            authorizedAmount: 25_000,
            authorizedAt: user.authorizedAt,
            cardId: user.cardId,
            postedAt: new Date().toISOString(),
            status: "completed",
            userId: user.user,
          },
        },
      },
    });

    expect(response.status).toBe(556);
    await expect(response.text()).resolves.toContain("InsufficientAccountLiquidity");
    expect(updateUser).toHaveBeenCalledWith({ id: user.user, isActive: false });
  });

  it("skips collection when the plan is out of reach", async () => {
    const user = await prepare("unplanned");
    await recall(user);
    await purchase(user, 15_000);
    vi.spyOn(redis, "hgetall").mockRejectedValueOnce(new Error("redis failure"));

    await expect(purchase(user, 15_000, "created").then(({ status }) => status)).resolves.toBe(500);

    await expect(
      database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) }),
    ).resolves.toBeUndefined();
  });

  it("skips collection when the plan read stalls", async () => {
    const user = await prepare("stalled");
    await recall(user);
    await purchase(user, 15_000);
    vi.spyOn(redis, "hgetall").mockReturnValueOnce(new Promise(() => undefined));

    await expect(purchase(user, 15_000, "created").then(({ status }) => status)).resolves.toBe(500);

    await expect(
      database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) }),
    ).resolves.toBeUndefined();
  });

  it("skips collection when the plan write stalls", async () => {
    const user = await prepare("unsaved");
    await recall(user);
    await purchase(user, 15_000);
    vi.spyOn(redis, "eval").mockReturnValueOnce(new Promise(() => undefined));

    await expect(purchase(user, 15_000, "created").then(({ status }) => status)).resolves.toBe(569);

    await expect(
      database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) }),
    ).resolves.toBeUndefined();
  });

  it("retries a recorded part that never landed on its network", async () => {
    const user = await prepare("unlanded");
    const body = {
      ...authorization.json.body,
      id: user.cardId,
      spend: {
        ...authorization.json.body.spend,
        amount: 15_000,
        authorizedAt: user.authorizedAt,
        cardId: user.cardId,
        userId: user.user,
      },
    };
    await database.insert(transactions).values([
      {
        id: user.cardId,
        cardId: user.cardId,
        hashes: [zeroHash],
        payload: {
          type: "panda",
          bodies: [{ ...authorization.json, action: "created", body, chainId: chain.id, collected: "75000000" }],
        },
      },
    ]);

    await expect(purchase(user, 15_000, "created").then(({ status }) => status)).resolves.toBe(200);

    const collections = await collected(user.cardId);
    expect(collections.slice(1).toSorted((a, b) => a.chainId - b.chainId)).toStrictEqual(
      [
        { amount: 75_000_000n, chainId: chain.id, recorded: 75_000_000n },
        { amount: 75_000_000n, chainId: remote.id, recorded: 75_000_000n },
      ].toSorted((a, b) => a.chainId - b.chainId),
    );
    expect(captureException).not.toHaveBeenCalled();
  });

  it("collects a split part whose operation another purchase took", async () => {
    const user = await prepare("taken");
    await recall(user);
    const signIssuerOp = vi.mocked(Panda.signIssuerOp);
    const original = signIssuerOp.getMockImplementation()!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
    let taken: undefined | { amount: bigint; timestamp: number };
    signIssuerOp.mockImplementation(async (operation, signer, verifyingContract, chainId) => {
      if (!taken && chainId === chain.id && operation.amount !== 150_000_000n) {
        taken = operation;
        await anvilClient.setStorageAt({
          address: issuerCheckerAddress,
          index: keccak256(
            encodeAbiParameters(
              [{ type: "bytes32" }, { type: "bytes32" }],
              [
                keccak256(
                  encodeAbiParameters(
                    [{ type: "uint256" }, { type: "uint256" }],
                    [operation.amount, BigInt(operation.timestamp)],
                  ),
                ),
                keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [user.account, 6n])),
              ],
            ),
          ),
          value: padHex("0x1", { size: 32 }),
        });
      }
      return original(operation, signer, verifyingContract, chainId);
    });

    try {
      await expect(purchase(user, 15_000, "created").then(({ status }) => status)).resolves.toBe(200);
    } finally {
      signIssuerOp.mockImplementation(original);
    }

    const collections = await collected(user.cardId);
    expect(collections.map(({ chainId }) => chainId).toSorted()).toStrictEqual([chain.id, remote.id].toSorted());
    expect(collections.reduce((total, { amount }) => total + amount, 0n)).toBe(150_000_000n);
    expect(signIssuerOp).toHaveBeenCalledWith(
      { account: user.account, amount: taken?.amount, timestamp: (taken?.timestamp ?? 0) - 1 },
      issuer,
      issuerCheckerAddress,
      chain.id,
    );
    expect(captureException).not.toHaveBeenCalled();
  });

  it("authorizes a split part whose operation another purchase took", async () => {
    const user = await prepare("occupied");
    await recall(user);
    const original = traceClient.traceCall.bind(traceClient);
    const traceCall = vi.spyOn(traceClient, "traceCall");
    const traced: { amount: bigint; timestamp: bigint }[] = [];
    traceCall.mockImplementation(async (parameters) => {
      const decoded = parameters.data && decodeFunctionData({ abi: exaPluginAbi, data: parameters.data });
      if (decoded?.functionName === "collectDebit" && decoded.args[0] !== 150_000_000n) {
        const [amount, timestamp] = decoded.args;
        if (traced.length === 0) {
          await anvilClient.setStorageAt({
            address: issuerCheckerAddress,
            index: keccak256(
              encodeAbiParameters(
                [{ type: "bytes32" }, { type: "bytes32" }],
                [
                  keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [amount, timestamp])),
                  keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [user.account, 6n])),
                ],
              ),
            ),
            value: padHex("0x1", { size: 32 }),
          });
        }
        traced.push({ amount, timestamp });
      }
      return original(parameters);
    });

    try {
      await expect(purchase(user, 15_000).then(({ status }) => status)).resolves.toBe(200);
    } finally {
      traceCall.mockRestore();
    }

    const [taken] = traced;
    expect(traced).toStrictEqual([taken, { amount: taken?.amount, timestamp: (taken?.timestamp ?? 0n) - 1n }]);
    expect(segment.track).toHaveBeenCalledWith(
      expect.objectContaining({ event: "TransactionAuthorized", userId: user.account }),
    );
    expect(captureException).not.toHaveBeenCalled();
  });

  it("collects a split part whose operation another issuer checker took", async () => {
    const user = await prepare("elsewhere");
    await recall(user);
    const checker = await publicClient
      .readContract({
        address: parse(Address, chains.get(chain.id)?.exaPreviewer),
        abi: exaPreviewerAbi,
        functionName: "discover",
        args: [factories.versions],
      })
      .then(({ issuerCheckers }) =>
        parse(
          Address,
          issuerCheckers.find((address) => address.toLowerCase() !== issuerCheckerAddress.toLowerCase()),
        ),
      );
    const signIssuerOp = vi.mocked(Panda.signIssuerOp);
    const original = signIssuerOp.getMockImplementation()!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
    let taken: undefined | { amount: bigint; timestamp: number };
    signIssuerOp.mockImplementation(async (operation, signer, verifyingContract, chainId) => {
      if (!taken && chainId === chain.id && operation.amount !== 150_000_000n) {
        taken = operation;
        await anvilClient.setStorageAt({
          address: checker,
          index: keccak256(
            encodeAbiParameters(
              [{ type: "bytes32" }, { type: "bytes32" }],
              [
                keccak256(
                  encodeAbiParameters(
                    [{ type: "uint256" }, { type: "uint256" }],
                    [operation.amount, BigInt(operation.timestamp)],
                  ),
                ),
                keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [user.account, 6n])),
              ],
            ),
          ),
          value: padHex("0x1", { size: 32 }),
        });
      }
      return original(operation, signer, verifyingContract, chainId);
    });

    try {
      await expect(purchase(user, 15_000, "created").then(({ status }) => status)).resolves.toBe(200);
    } finally {
      signIssuerOp.mockImplementation(original);
    }

    const collections = await collected(user.cardId);
    expect(collections.map(({ chainId }) => chainId).toSorted()).toStrictEqual([chain.id, remote.id].toSorted());
    expect(collections.reduce((total, { amount }) => total + amount, 0n)).toBe(150_000_000n);
    expect(signIssuerOp).toHaveBeenCalledWith(
      { account: user.account, amount: taken?.amount, timestamp: (taken?.timestamp ?? 0) - 1 },
      issuer,
      issuerCheckerAddress,
      chain.id,
    );
    expect(captureException).not.toHaveBeenCalled();
  });

  it("counts a landed part recorded twice once", async () => {
    const user = await prepare("twice");
    const authorized = Math.floor(new Date(user.authorizedAt).getTime() / 1000);
    const part = authorized - 1 - Number(BigInt(keccak256(toBytes(user.cardId))) % 3599n);
    await expect(
      purchase({ ...user, authorizedAt: new Date(part * 1000).toISOString() }, 7500, "created").then(
        ({ status }) => status,
      ),
    ).resolves.toBe(200);
    const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
    const [first] = parse(Bodies, transaction?.payload).bodies;
    const body = {
      ...authorization.json,
      action: "created",
      body: {
        ...authorization.json.body,
        id: user.cardId,
        spend: {
          ...authorization.json.body.spend,
          amount: 15_000,
          authorizedAt: user.authorizedAt,
          cardId: user.cardId,
          userId: user.user,
        },
      },
      chainId: first?.chainId,
      collected: "75000000",
    };
    await database
      .update(transactions)
      .set({
        hashes: [transaction?.hashes[0] ?? zeroHash, transaction?.hashes[0] ?? zeroHash],
        payload: { type: "panda", bodies: [body, body] },
      })
      .where(eq(transactions.id, user.cardId));

    await expect(purchase(user, 15_000, "created").then(({ status }) => status)).resolves.toBe(200);

    const collections = await collected(user.cardId);
    expect(collections.slice(2)).toStrictEqual([
      { amount: 75_000_000n, chainId: first?.chainId === chain.id ? remote.id : chain.id, recorded: 75_000_000n },
    ]);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("skips collection when a split part fails", async () => {
    const user = await prepare("overrated");
    await recall(user);
    const { traceCall } = traceClient;
    let drained = false;
    vi.spyOn(traceClient, "traceCall").mockImplementation(async (parameters) => {
      if (
        !drained &&
        parameters.to === user.account &&
        parameters.data &&
        decodeFunctionData({ abi: exaPluginAbi, data: parameters.data }).args[0] !== 190_000_000n
      ) {
        drained = true;
        const timestamp = Math.floor(Date.now() / 1000);
        await keeper.exaSend(
          { name: "drain", op: "exa.collect" },
          {
            address: user.account,
            abi: exaPluginAbi,
            functionName: "collectDebit",
            args: [
              60_000_000n,
              BigInt(timestamp),
              await Panda.signIssuerOp({ account: user.account, amount: 60_000_000n, timestamp }, issuer),
            ],
          },
        );
      }
      return traceCall(parameters);
    });

    const response = await purchase(user, 19_000, "created");

    expect(response.status).toBe(569);
    await expect(response.text()).resolves.toContain("InsufficientAccountLiquidity");
    await expect(
      database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) }),
    ).resolves.toBeUndefined();
    expect(captureException).toHaveBeenCalledWith(
      expect.any(ContractFunctionExecutionError),
      expect.objectContaining({ level: "fatal" }),
    );
  });

  it("fails collection when a split part replays and another fails", async () => {
    const user = await prepare("replayed");
    await recall(user);
    const failure = new Error("receipt timeout");
    const failures = [
      new ContractFunctionExecutionError(
        new ContractFunctionRevertedError({
          abi: issuerCheckerAbi,
          functionName: "collectDebit",
          data: encodeErrorResult({ abi: issuerCheckerAbi, errorName: "Replay" }),
        }),
        { abi: exaPluginAbi, functionName: "collectDebit", args: [] },
      ),
      failure,
    ];
    const reject = () => Promise.reject(failures.shift() ?? new Error("unexpected collection"));
    const hook = createPandaHook(dependencies);
    await hook.ready;
    const { calls, results } = vi.mocked(wallet).mock;
    vi.spyOn(keeper, "exaSend").mockImplementationOnce(reject);
    vi.spyOn(
      results.findLast((_, index) => calls[index]?.[1]?.id === remote.id)?.value as typeof keeper,
      "exaSend",
    ).mockImplementationOnce(reject);

    const response = await testClient(hook.app).index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "created",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...authorization.json.body.spend,
            amount: 15_000,
            authorizedAt: user.authorizedAt,
            cardId: user.cardId,
            userId: user.user,
          },
        },
      },
    });

    expect(failures).toStrictEqual([]);
    expect(response.status).toBe(569);
    expect(captureException).toHaveBeenCalledWith(failure, expect.objectContaining({ level: "fatal" }));
  });

  it("delivers when another handler collected the other split part", async () => {
    const user = await prepare("raced");
    await recall(user);
    const replayed = new ContractFunctionExecutionError(
      new ContractFunctionRevertedError({
        abi: issuerCheckerAbi,
        functionName: "collectDebit",
        data: encodeErrorResult({ abi: issuerCheckerAbi, errorName: "Replay" }),
      }),
      { abi: exaPluginAbi, functionName: "collectDebit", args: [] },
    );
    const hook = createPandaHook(dependencies);
    await hook.ready;
    const { calls, results } = vi.mocked(wallet).mock;
    const sender = results.findLast((_, index) => calls[index]?.[1]?.id === remote.id)?.value as typeof keeper;
    const other = sender.exaSend.bind(sender);
    const send = vi.spyOn(sender, "exaSend").mockImplementationOnce(async (...parameters) => {
      await other(...parameters);
      throw replayed;
    });

    const response = await testClient(hook.app).index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "created",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...authorization.json.body.spend,
            amount: 15_000,
            authorizedAt: user.authorizedAt,
            cardId: user.cardId,
            userId: user.user,
          },
        },
      },
    });

    expect(send).toHaveBeenCalledOnce();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(hookQueue.enqueue.mock.calls.filter(([{ receipt }]) => receipt)).toStrictEqual([
      [
        {
          account: user.account,
          receipt: {
            blockNumber: expect.any(Number) as number,
            chainId: chain.id,
            transactionHash: expect.any(String) as string,
          },
          tenant: "OP",
        },
        authorization.json.id,
      ],
    ]);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("delivers a landed split part when another part fails", async () => {
    const user = await prepare("stranded");
    await recall(user);
    const failure = new Error("receipt timeout");
    const hook = createPandaHook(dependencies);
    await hook.ready;
    const { calls, results } = vi.mocked(wallet).mock;
    vi.spyOn(
      results.findLast((_, index) => calls[index]?.[1]?.id === remote.id)?.value as typeof keeper,
      "exaSend",
    ).mockRejectedValueOnce(failure);
    const events = await listen(user.account);
    const refreshes = () => events.mock.calls.filter(([kind]) => kind === "card");

    const spend = {
      ...authorization.json.body.spend,
      amount: 15_000,
      authorizedAt: user.authorizedAt,
      cardId: user.cardId,
      userId: user.user,
    };

    const response = await testClient(hook.app).index.$post({
      ...authorization,
      json: { ...authorization.json, action: "created", body: { ...authorization.json.body, id: user.cardId, spend } },
    });

    expect(response.status).toBe(569);
    expect(captureException).toHaveBeenCalledWith(failure, expect.objectContaining({ level: "fatal" }));
    const plan = parse(
      array(object({ chainId: number(), collected: string() })),
      JSON.parse((await redis.hget(`split:${user.cardId}`, `created:${authorization.json.id}`)) ?? "[]"),
    );
    expect(plan.reduce((total, { collected: part }) => total + BigInt(part), 0n)).toBe(150_000_000n);
    const home = BigInt(plan.find(({ chainId }) => chainId === chain.id)?.collected ?? 0);
    await expect(collected(user.cardId)).resolves.toStrictEqual([{ amount: home, chainId: chain.id, recorded: home }]);
    await vi.waitFor(() => expect(refreshes()).toStrictEqual([["card", expect.any(String)]]));

    const again = await testClient(hook.app).index.$post({
      ...authorization,
      json: { ...authorization.json, action: "created", body: { ...authorization.json.body, id: user.cardId, spend } },
    });

    expect(again.status).toBe(200);
    const collections = await collected(user.cardId);
    expect(collections.reduce((total, { amount }) => total + amount, 0n)).toBe(150_000_000n);
    await vi.waitFor(() => expect(refreshes()).toStrictEqual([["card", expect.any(String)], ["card"]]));
    expect(hookQueue.enqueue.mock.calls.filter(([{ receipt }]) => receipt)).toStrictEqual([
      [
        {
          account: user.account,
          receipt: {
            blockNumber: expect.any(Number) as number,
            chainId: chain.id,
            transactionHash: expect.any(String) as string,
          },
          tenant: "OP",
        },
        authorization.json.id,
      ],
    ]);
  });

  it("stores a split part that landed without its write", async () => {
    const user = await prepare("unwritten");
    await recall(user);
    const failure = new Error("receipt timeout");
    const hook = createPandaHook(dependencies);
    await hook.ready;
    const { calls, results } = vi.mocked(wallet).mock;
    const sender = results.findLast((_, index) => calls[index]?.[1]?.id === remote.id)?.value as typeof keeper;
    const send = sender.exaSend.bind(sender);
    vi.spyOn(sender, "exaSend").mockImplementationOnce((span, call, options) =>
      send(span, call, { ...options, onHash: undefined }),
    );
    vi.spyOn(keeper, "exaSend").mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);

    const spend = {
      ...authorization.json.body.spend,
      amount: 15_000,
      authorizedAt: user.authorizedAt,
      cardId: user.cardId,
      userId: user.user,
    };

    const response = await testClient(hook.app).index.$post({
      ...authorization,
      json: { ...authorization.json, action: "created", body: { ...authorization.json.body, id: user.cardId, spend } },
    });

    expect(response.status).toBe(569);
    await expect(database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) })).resolves.toBe(
      undefined,
    );

    const failing = await testClient(hook.app).index.$post({
      ...authorization,
      json: { ...authorization.json, action: "created", body: { ...authorization.json.body, id: user.cardId, spend } },
    });

    expect(failing.status).toBe(569);
    const stored = await collected(user.cardId);
    expect(stored.map(({ chainId }) => chainId)).toStrictEqual([remote.id]);
    expect(stored.every(({ amount, recorded }) => amount > 0n && recorded === amount)).toBe(true);

    const again = await testClient(hook.app).index.$post({
      ...authorization,
      json: { ...authorization.json, action: "created", body: { ...authorization.json.body, id: user.cardId, spend } },
    });

    expect(again.status).toBe(200);
    const collections = await collected(user.cardId);
    expect(collections.map(({ chainId }) => chainId)).toStrictEqual([remote.id, chain.id]);
    expect(collections.reduce((total, { amount }) => total + amount, 0n)).toBe(150_000_000n);
    expect(collections.every(({ amount, recorded }) => amount > 0n && recorded === amount)).toBe(true);
  });

  it("stores a split part that landed through another issuer checker", async () => {
    const user = await prepare("rechecked");
    await recall(user);
    const failure = new Error("receipt timeout");
    const hook = createPandaHook(dependencies);
    await hook.ready;
    const { calls, results } = vi.mocked(wallet).mock;
    vi.spyOn(
      results.findLast((_, index) => calls[index]?.[1]?.id === remote.id)?.value as typeof keeper,
      "exaSend",
    ).mockRejectedValueOnce(failure);
    const send = keeper.exaSend.bind(keeper);
    vi.spyOn(keeper, "exaSend").mockImplementationOnce((span, call, options) =>
      send(span, call, { ...options, onHash: undefined }),
    );

    const spend = {
      ...authorization.json.body.spend,
      amount: 15_000,
      authorizedAt: user.authorizedAt,
      cardId: user.cardId,
      userId: user.user,
    };

    const response = await testClient(hook.app).index.$post({
      ...authorization,
      json: { ...authorization.json, action: "created", body: { ...authorization.json.body, id: user.cardId, spend } },
    });

    expect(response.status).toBe(569);
    await expect(database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) })).resolves.toBe(
      undefined,
    );

    const checkIssuer = toFunctionSelector("checkIssuer(address,uint256,uint256,bytes)");
    const relabel = (frame: CallFrame): CallFrame => ({
      ...frame,
      ...(frame.input.startsWith(checkIssuer) && { to: zeroAddress }),
      calls: frame.calls?.map((call) => relabel(call)),
    });
    const { traceCall: trace } = traceClient;
    vi.spyOn(traceClient, "traceCall").mockImplementation(async (parameters) => {
      const { output, ...frame } = await trace(parameters);
      return parameters.from === keeper.account.address && output?.startsWith(toFunctionSelector("Replay()"))
        ? relabel(frame)
        : { ...frame, output };
    });

    const again = await testClient(hook.app).index.$post({
      ...authorization,
      json: { ...authorization.json, action: "created", body: { ...authorization.json.body, id: user.cardId, spend } },
    });

    expect(again.status).toBe(200);
    const collections = await collected(user.cardId);
    expect(collections.map(({ chainId }) => chainId).toSorted()).toStrictEqual([chain.id, remote.id].toSorted());
    expect(collections.reduce((total, { amount }) => total + amount, 0n)).toBe(150_000_000n);
    expect(collections.every(({ amount, recorded }) => amount > 0n && recorded === amount)).toBe(true);
  });

  it("delivers a split webhook again when it was not queued", async () => {
    const user = await prepare("unqueued");
    await recall(user);
    const failure = new Error("receipt timeout");
    const client = redis.duplicate();
    const webhook = createHookQueue(client);
    onTestFinished(async () => {
      await webhook.close();
      await client.quit();
    });
    await webhook.ready();
    const enqueue = vi.spyOn(webhook, "enqueue");
    const script = Object.keys(client).find((key) => key.startsWith("addStandardJob:"));
    if (!script) throw new Error("missing add script");
    const hook = createPandaHook({ ...dependencies, webhook });
    await hook.ready;
    const { calls, results } = vi.mocked(wallet).mock;
    vi.spyOn(
      results.findLast((_, index) => calls[index]?.[1]?.id === remote.id)?.value as typeof keeper,
      "exaSend",
    ).mockRejectedValueOnce(failure);
    const unqueued = new Error("queue failure");
    vi.spyOn(client as unknown as Record<string, () => Promise<unknown>>, script).mockRejectedValueOnce(unqueued);

    const spend = {
      ...authorization.json.body.spend,
      amount: 15_000,
      authorizedAt: user.authorizedAt,
      cardId: user.cardId,
      userId: user.user,
    };

    const response = await testClient(hook.app).index.$post({
      ...authorization,
      json: { ...authorization.json, action: "created", body: { ...authorization.json.body, id: user.cardId, spend } },
    });

    expect(response.status).toBe(569);
    expect(captureException).toHaveBeenCalledWith(failure, expect.objectContaining({ level: "fatal" }));
    await expect(collected(user.cardId)).resolves.toStrictEqual([
      { amount: 75_000_000n, chainId: chain.id, recorded: 75_000_000n },
    ]);
    expect(captureException).toHaveBeenCalledWith(unqueued, expect.objectContaining({ level: "error" }));

    const again = await testClient(hook.app).index.$post({
      ...authorization,
      json: { ...authorization.json, action: "created", body: { ...authorization.json.body, id: user.cardId, spend } },
    });

    expect(again.status).toBe(200);
    const collections = await collected(user.cardId);
    expect(collections.reduce((total, { amount }) => total + amount, 0n)).toBe(150_000_000n);
    expect(enqueue.mock.calls.filter(([{ receipt }]) => receipt)).toStrictEqual([
      [
        {
          account: user.account,
          receipt: {
            blockNumber: expect.any(Number) as number,
            chainId: chain.id,
            transactionHash: expect.any(String) as string,
          },
          tenant: "OP",
        },
        authorization.json.id,
      ],
      [
        {
          account: user.account,
          receipt: {
            blockNumber: expect.any(Number) as number,
            chainId: remote.id,
            transactionHash: expect.any(String) as string,
          },
          tenant: "OP",
        },
        authorization.json.id,
      ],
    ]);
  });

  it("fails a split part that panics within its network deposit", async () => {
    const user = await prepare("panicked");
    await recall(user);
    const traceCall = traceClient.traceCall.bind(traceClient);
    vi.spyOn(traceClient, "traceCall").mockImplementation(async (parameters) => {
      const trace = await traceCall(parameters);
      return parameters.data &&
        [...decodeFunctionData({ abi: exaPluginAbi, data: parameters.data }).args].includes(150_000_000n)
        ? trace
        : {
            ...trace,
            output: encodeErrorResult({
              abi: [{ type: "error", name: "Panic", inputs: [{ type: "uint256", name: "reason" }] }],
              errorName: "Panic",
              args: [0x11n],
            }),
          };
    });

    const response = await purchase(user, 15_000);

    expect(response.status).toBe(550);
  });

  it("reads the deposit of a remote split part that panics", async () => {
    const user = await prepare("remote-panic");
    await recall(user);
    const reads = remotePart(
      encodeErrorResult({
        abi: [{ type: "error", name: "Panic", inputs: [{ type: "uint256", name: "reason" }] }],
        errorName: "Panic",
        args: [0x11n],
      }),
    );

    const response = await purchase(user, 15_000);

    expect(response.status).toBe(550);
    expect(reads).toContain(toFunctionSelector("maxWithdraw(address)"));
  });

  it("reads the collateral of a remote split part without liquidity", async () => {
    const user = await prepare("remote-liquidity");
    await recall(user);
    const reads = remotePart(toFunctionSelector("InsufficientLiquidity()"));

    const response = await purchase(user, 15_000);

    expect(response.status).toBe(557);
    expect(reads).toStrictEqual(
      expect.arrayContaining([
        toFunctionSelector("accountMarkets(address)"),
        toFunctionSelector("allMarkets()"),
        toFunctionSelector("pendingProposals(address)"),
      ]),
    );
  });

  function remotePart(output: Hex) {
    const url = remote.rpcUrls.alchemy?.http[0];
    if (!url) throw new Error("missing remote rpc");
    const aggregate3 = getAbiItem({ abi: multicall3Abi, name: "aggregate3" });
    const reads: Hex[] = [];
    const { fetch } = globalThis;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const response = await fetch(input, init);
      if (!(input instanceof Request ? input.url : String(input)).startsWith(url) || typeof init?.body !== "string") {
        return response;
      }
      const body = JSON.parse(init.body) as Rpc | Rpc[];
      for (const { method, params } of [body].flat()) {
        const data = params[0]?.data;
        if (method !== "eth_call" || !data?.startsWith(toFunctionSelector(aggregate3))) continue;
        const [calls] = decodeFunctionData({ abi: [aggregate3], data }).args;
        reads.push(...calls.map(({ callData }) => callData.slice(0, 10) as Hex));
      }
      if (Array.isArray(body) || body.method !== "debug_traceCall") return response;
      const data = body.params[0]?.data;
      if (!data || [...decodeFunctionData({ abi: exaPluginAbi, data }).args].includes(150_000_000n)) return response;
      const { result, ...rest } = (await response.json()) as { result: CallFrame };
      return Response.json({ ...rest, result: { ...result, output } });
    });
    return reads;
  }

  type Rpc = { method: string; params: [{ data?: Hex }?] };

  it("collects the missing part of a partial authorization on settlement", async () => {
    const user = await prepare("unsettled");
    await recall(user);
    const hook = createPandaHook(dependencies);
    await hook.ready;
    const { calls, results } = vi.mocked(wallet).mock;
    vi.spyOn(
      results.findLast((_, index) => calls[index]?.[1]?.id === remote.id)?.value as typeof keeper,
      "exaSend",
    ).mockRejectedValueOnce(new Error("receipt timeout"));
    const spend = {
      ...authorization.json.body.spend,
      amount: 15_000,
      authorizedAt: user.authorizedAt,
      cardId: user.cardId,
      userId: user.user,
    };
    await testClient(hook.app).index.$post({
      ...authorization,
      json: { ...authorization.json, action: "created", body: { ...authorization.json.body, id: user.cardId, spend } },
    });

    const response = await testClient(hook.app).index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "completed",
        id: "fedcba-654321",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...spend,
            authorizedAmount: 15_000,
            postedAt: new Date().toISOString(),
            status: "completed",
          },
        },
      },
    });

    expect(response.status).toBe(200);
    const collections = await collected(user.cardId);
    expect(collections.map(({ chainId }) => chainId).toSorted()).toStrictEqual([chain.id, remote.id].toSorted());
    expect(collections.reduce((total, { amount }) => total + amount, 0n)).toBe(150_000_000n);
  });

  it("collects only the settled amount when a lower force capture recovers a split", async () => {
    const user = await prepare("shorter");
    await recall(user);
    const hook = createPandaHook(dependencies);
    await hook.ready;
    const { calls, results } = vi.mocked(wallet).mock;
    vi.spyOn(
      results.findLast((_, index) => calls[index]?.[1]?.id === remote.id)?.value as typeof keeper,
      "exaSend",
    ).mockRejectedValueOnce(new Error("receipt timeout"));
    const spend = {
      ...authorization.json.body.spend,
      amount: 15_000,
      authorizedAt: user.authorizedAt,
      cardId: user.cardId,
      userId: user.user,
    };
    await testClient(hook.app).index.$post({
      ...authorization,
      json: { ...authorization.json, action: "created", body: { ...authorization.json.body, id: user.cardId, spend } },
    });
    const landed = await collected(user.cardId);

    const response = await testClient(hook.app).index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "completed",
        id: "fedcba-654321",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...spend,
            amount: 10_000,
            authorizedAmount: undefined,
            postedAt: new Date().toISOString(),
            status: "completed",
          },
        },
      },
    });
    const retried = await testClient(hook.app).index.$post({
      ...authorization,
      json: { ...authorization.json, action: "created", body: { ...authorization.json.body, id: user.cardId, spend } },
    });

    expect(response.status).toBe(200);
    expect(retried.status).toBe(200);
    expect(landed).toHaveLength(1);
    expect(landed[0]?.amount).toBeLessThan(100_000_000n);
    const collections = await collected(user.cardId);
    expect(collections.reduce((total, { amount }) => total + amount, 0n)).toBe(100_000_000n);
    expect(collections.every(({ amount, recorded }) => amount > 0n && recorded === amount)).toBe(true);
  });

  it("tops up a settlement on the networks of recovered parts", async () => {
    const user = await prepare("topped");
    await recall(user);
    await purchase(user, 15_000);
    await expect(purchase(user, 15_000, "created").then(({ status }) => status)).resolves.toBe(200);
    await database.delete(transactions).where(eq(transactions.id, user.cardId));

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "completed",
        id: "fedcba-654321",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...authorization.json.body.spend,
            amount: 16_000,
            authorizedAmount: 15_000,
            authorizedAt: user.authorizedAt,
            postedAt: new Date().toISOString(),
            cardId: user.cardId,
            status: "completed",
            userId: user.user,
          },
        },
      },
    });

    expect(response.status).toBe(200);
    await expect(collected(user.cardId)).resolves.toStrictEqual([
      { amount: 10_000_000n, chainId: expect.any(Number) as number, recorded: 10_000_000n },
    ]);
  });

  it("settles a collected split after an authorization update", async () => {
    const user = await prepare("unauthorized");
    await recall(user);
    await purchase(user, 15_000);
    await expect(purchase(user, 15_000, "created").then(({ status }) => status)).resolves.toBe(200);
    await expect(
      appClient.index
        .$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "updated",
            id: "update-654321",
            body: {
              ...authorization.json.body,
              id: user.cardId,
              spend: {
                ...authorization.json.body.spend,
                amount: 16_000,
                authorizationUpdateAmount: 1000,
                authorizedAt: user.authorizedAt,
                cardId: user.cardId,
                userId: user.user,
              },
            },
          },
        })
        .then(({ status }) => status),
    ).resolves.toBe(200);
    const parts = await collected(user.cardId);
    const mint = {
      address: usdcAddress,
      abi: mockERC20Abi,
      functionName: "mint",
      args: [user.account, 150_000_000n],
    } as const;
    await Promise.all([
      keeper.exaSend({ name: "mint usdc", op: "tx.mint" }, mint),
      remoteKeeper.exaSend({ name: "mint usdc", op: "tx.mint" }, mint),
    ]);

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "completed",
        id: "fedcba-654321",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...authorization.json.body.spend,
            amount: 16_000,
            authorizedAmount: 16_000,
            authorizedAt: user.authorizedAt,
            postedAt: new Date().toISOString(),
            cardId: user.cardId,
            status: "completed",
            userId: user.user,
          },
        },
      },
    });

    expect(response.status).toBe(200);
    expect(parts.reduce((total, { amount }) => total + amount, 0n)).toBe(160_000_000n);
    await expect(
      database.query.transactions
        .findFirst({ where: eq(transactions.id, user.cardId) })
        .then((transaction) => transaction?.hashes.slice(parts.length)),
    ).resolves.toStrictEqual([zeroHash]);
  });

  it("settles a collected split past a declined authorization update", async () => {
    const user = await prepare("increase");
    await recall(user);
    await purchase(user, 15_000);
    await expect(purchase(user, 15_000, "created").then(({ status }) => status)).resolves.toBe(200);
    const increase = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "updated",
        id: "update-654321",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...authorization.json.body.spend,
            amount: 19_000,
            authorizationUpdateAmount: 4000,
            authorizedAt: user.authorizedAt,
            cardId: user.cardId,
            status: "declined",
            userId: user.user,
          },
        },
      },
    });

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "completed",
        id: "fedcba-654321",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...authorization.json.body.spend,
            amount: 15_000,
            authorizedAmount: 15_000,
            authorizedAt: user.authorizedAt,
            postedAt: new Date().toISOString(),
            cardId: user.cardId,
            status: "completed",
            userId: user.user,
          },
        },
      },
    });
    const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });

    expect(increase.status).toBe(200);
    expect(response.status).toBe(200);
    expect(transaction?.payload).toMatchObject({
      bodies: [
        { action: "created" },
        { action: "created" },
        { action: "updated", status: "declined" },
        { action: "completed", collected: "0" },
      ],
    });
    expect(transaction?.hashes.slice(2)).toStrictEqual([zeroHash, zeroHash]);
  });

  it("force-captures past a declined authorization", async () => {
    const user = await prepare("refused");
    await recall(user);
    const declined = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "created",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...authorization.json.body.spend,
            amount: 5000,
            authorizedAt: user.authorizedAt,
            cardId: user.cardId,
            declinedReason: "insufficient funds",
            status: "declined",
            userId: user.user,
          },
        },
      },
    });

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "completed",
        id: "fedcba-654321",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...authorization.json.body.spend,
            amount: 5000,
            authorizedAmount: null,
            authorizedAt: user.authorizedAt,
            postedAt: new Date().toISOString(),
            cardId: user.cardId,
            status: "completed",
            userId: user.user,
          },
        },
      },
    });

    expect(declined.status).toBe(200);
    expect(response.status).toBe(200);
    const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
    const [, settled] = parse(object({ bodies: array(looseObject({})) }), transaction?.payload).bodies;
    const { chainId } = parse(looseObject({ chainId: number() }), settled);
    const receipt = await clients
      .get(chainId)
      ?.waitForTransactionReceipt({ hash: transaction?.hashes[1] as Hex, confirmations: 0 });
    expect(receipt && usdcToAddress(receipt, Panda.collectors(chainId)[0])).toBe(50_000_000n);
    expect(transaction?.hashes[0]).toBe(zeroHash);
    expect(transaction?.payload).toMatchObject({
      bodies: [
        { action: "created", status: "declined" },
        { action: "completed", whole: "50000000" },
      ],
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("collects a settlement without authorized amount after a collected authorization", async () => {
    const user = await prepare("lowered");
    await recall(user);
    await purchase(user, 5000);
    await expect(purchase(user, 5000, "created").then(({ status }) => status)).resolves.toBe(200);
    const landed = await collected(user.cardId);

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "completed",
        id: "fedcba-654321",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...authorization.json.body.spend,
            amount: 3000,
            authorizedAmount: null,
            authorizedAt: user.authorizedAt,
            postedAt: new Date().toISOString(),
            cardId: user.cardId,
            status: "completed",
            userId: user.user,
          },
        },
      },
    });

    expect(response.status).toBe(200);
    expect(refund.enqueue).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    expect(landed.reduce((total, { amount }) => total + amount, 0n)).toBe(50_000_000n);
    const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
    expect(transaction?.hashes).toHaveLength(landed.length + 1);
    expect(transaction?.payload).toMatchObject({
      bodies: [...landed.map(() => ({ action: "created" })), { action: "completed", whole: "30000000" }],
    });
    const settled = parse(
      looseObject({ chainId: number() }),
      parse(object({ bodies: array(looseObject({})) }), transaction?.payload).bodies.at(-1),
    );
    const receipt = await clients
      .get(settled.chainId)
      ?.waitForTransactionReceipt({ hash: transaction?.hashes.at(-1) as Hex, confirmations: 0 });
    expect(receipt && usdcToAddress(receipt, Panda.collectors(settled.chainId)[0])).toBe(30_000_000n);
  });

  it("settles nothing when a settlement without authorized amount repeats a collected split", async () => {
    const user = await prepare("repeated");
    await recall(user);
    await purchase(user, 15_000);
    await expect(purchase(user, 15_000, "created").then(({ status }) => status)).resolves.toBe(200);
    const landed = await collected(user.cardId);
    const before = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
    expect(landed.filter(({ amount }) => amount > 0n)).toHaveLength(2);

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "completed",
        id: "fedcba-654321",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...authorization.json.body.spend,
            amount: 15_000,
            authorizedAmount: null,
            authorizedAt: user.authorizedAt,
            postedAt: new Date().toISOString(),
            cardId: user.cardId,
            status: "completed",
            userId: user.user,
          },
        },
      },
    });

    expect(response.status).toBe(200);
    expect(refund.enqueue).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
    expect(transaction?.hashes).toStrictEqual([...(before?.hashes ?? []), zeroHash]);
    expect(transaction?.payload).toMatchObject({
      bodies: [...landed.map(() => ({ action: "created" })), { action: "completed", collected: "0" }],
    });
  });

  it.each([
    { title: "on its network", name: "relapsed", other: false },
    { title: "on another network", name: "relapsed-elsewhere", other: true },
  ])(
    "collects the reverted part $title when a settlement without authorized amount repeats a split",
    async ({ name, other }) => {
      const user = await prepare(name);
      const updateUser = vi.spyOn(panda, "updateUser").mockResolvedValue(userResponseTemplate);
      await recall(user);
      await purchase(user, 15_600);
      await expect(purchase(user, 15_600, "created").then(({ status }) => status)).resolves.toBe(200);
      const landed = await collected(user.cardId);
      expect(landed.filter(({ amount }) => amount > 0n)).toHaveLength(2);
      const before = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
      const { bodies } = parse(object({ bodies: array(looseObject({ signed: number() })) }), before?.payload);
      const reverted = keccak256(toBytes(`${user.cardId}-reverted`));
      await database
        .update(transactions)
        .set({
          hashes: [...(before?.hashes.slice(0, -1) ?? []), reverted],
          payload: {
            type: "panda",
            bodies: bodies.map((body, index) =>
              index === bodies.length - 1 ? { ...body, signed: body.signed - 1 } : body,
            ),
          },
        })
        .where(eq(transactions.id, user.cardId));
      const field = `created:${authorization.json.id}`;
      const parts = parse(
        array(looseObject({ timestamp: number() })),
        JSON.parse((await redis.hget(`split:${user.cardId}`, field)) ?? "[]"),
      );
      await redis.hset(
        `split:${user.cardId}`,
        field,
        JSON.stringify(
          parts.map((part, index) => (index === parts.length - 1 ? { ...part, timestamp: part.timestamp - 1 } : part)),
        ),
      );
      const reverts = landed.at(-1);
      const target = (reverts?.chainId === remote.id) === other ? chain.id : remote.id;
      const faucet = target === remote.id ? remoteKeeper : keeper;
      await faucet.exaSend(
        { name: "mint usdc", op: "tx.mint" },
        { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [user.account, 100_000_000n] },
      );
      await faucet.exaSend(
        { name: "poke", op: "exa.poke" },
        { address: user.account, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
      );
      await recall(user);
      const settle = (id: string) =>
        appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            id,
            body: {
              ...authorization.json.body,
              id: user.cardId,
              spend: {
                ...authorization.json.body.spend,
                amount: 15_600,
                authorizedAmount: null,
                authorizedAt: user.authorizedAt,
                postedAt: new Date().toISOString(),
                cardId: user.cardId,
                status: "completed",
                userId: user.user,
              },
            },
          },
        });

      const response = await settle("fedcba-654321");

      expect(response.status).toBe(200);
      expect(captureException).not.toHaveBeenCalled();
      const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
      expect(transaction?.hashes.slice(0, -1)).toStrictEqual([...(before?.hashes.slice(0, -1) ?? []), reverted]);
      expect(transaction?.payload).toMatchObject({
        bodies: [
          ...landed.map(() => ({ action: "created" })),
          { action: "completed", chainId: target, collected: String(reverts?.recorded) },
        ],
      });
      await expect(
        clients
          .get(target)
          ?.waitForTransactionReceipt({ hash: transaction?.hashes.at(-1) as Hex, confirmations: 0 })
          .then((receipt) => usdcToAddress(receipt, Panda.collectors(target)[0])),
      ).resolves.toBe(reverts?.amount);
      expect(updateUser).not.toHaveBeenCalled();

      const own = reverts?.chainId === remote.id ? remoteKeeper : keeper;
      await own.exaSend(
        { name: "mint usdc", op: "tx.mint" },
        { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [user.account, 100_000_000n] },
      );
      await own.exaSend(
        { name: "poke", op: "exa.poke" },
        { address: user.account, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
      );
      await recall(user);
      const balances = () =>
        Promise.all(
          [chain.id, remote.id].map(async (id) =>
            clients.get(id)?.readContract({
              address: usdcAddress,
              abi: erc20Abi,
              functionName: "balanceOf",
              args: [Panda.collectors(id)[0]],
            }),
          ),
        );
      const charged = await balances();
      const repeated = await settle("fedcba-654322");

      expect(repeated.status).toBe(200);
      expect(captureException).not.toHaveBeenCalled();
      await expect(purchase(user, 15_600, "created").then(({ status }) => status)).resolves.toBe(200);
      await expect(balances()).resolves.toStrictEqual(charged);
    },
  );

  it.each([
    {
      title: "a part again on its network",
      name: "relapsed-signed",
      reverts: [[remote.id, 1]],
      settlements: 0,
      whole: undefined,
    },
    {
      title: "the whole spend again",
      name: "relapsed-whole",
      reverts: [
        [chain.id, 1],
        [remote.id, 1],
      ],
      settlements: 1,
      whole: "156000000",
    },
  ])(
    "collects $title with the signed time it stored when a settlement without authorized amount repeats a split",
    async ({ name, reverts, settlements, whole }) => {
      const user = await prepare(name);
      await recall(user);
      const hook = createPandaHook(dependencies);
      await hook.ready;
      const { calls, results } = vi.mocked(wallet).mock;
      const send = (id: number) =>
        vi.spyOn(
          results.findLast((_, index) => (calls[index]?.[1]?.id ?? chain.id) === id)?.value as typeof keeper,
          "exaSend",
        );
      const revert = (id: number, times: number) => {
        const spy = send(id);
        for (let index = 0; index < times; index++) {
          spy.mockImplementationOnce(async (_, __, options) => {
            await options?.onHash?.(keccak256(toBytes(`${user.cardId}-${id}-${index}`)));
            throw new Error("reverted");
          });
        }
      };
      for (const [id = 0, times = 0] of reverts) revert(id, times);
      const initial = await collectorsBalance();
      const spend = {
        ...authorization.json.body.spend,
        amount: 15_600,
        authorizedAt: user.authorizedAt,
        cardId: user.cardId,
        userId: user.user,
      };
      const create = () =>
        testClient(hook.app).index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: { ...authorization.json.body, id: user.cardId, spend },
          },
        });
      const settle = () =>
        testClient(hook.app).index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            id: "fedcba-654321",
            body: {
              ...authorization.json.body,
              id: user.cardId,
              spend: { ...spend, authorizedAmount: null, postedAt: new Date().toISOString(), status: "completed" },
            },
          },
        });

      await expect(create().then(({ status }) => status)).resolves.toBe(569);
      for (let index = 0; index < settlements; index++) {
        await keeper.exaSend(
          { name: "mint usdc", op: "tx.mint" },
          { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [user.account, 200_000_000n] },
        );
        await keeper.exaSend(
          { name: "poke", op: "exa.poke" },
          { address: user.account, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
        );
        await recall(user);
        revert(chain.id, 1);
        await expect(settle().then(({ status }) => status)).resolves.toBe(569);
      }
      await expect(settle().then(({ status }) => status)).resolves.toBe(200);
      await expect(collectorsBalance()).resolves.toBe(initial + 156_000_000n);
      const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
      expect(transaction?.payload).not.toHaveProperty(["bodies", 2 + settlements, "replaced"]);
      expect((transaction?.payload as { bodies: { whole?: string }[] }).bodies[2]?.whole).toBe(whole);
      await redis.del(`split:${user.cardId}`);
      await expect(create().then(({ status }) => status)).resolves.toBe(200);
      await expect(collectorsBalance()).resolves.toBe(initial + 156_000_000n);
    },
  );

  it("retries a repeated split settlement when a collections read fails", async () => {
    const user = await prepare("unread");
    await recall(user);
    await purchase(user, 15_800);
    await expect(purchase(user, 15_800, "created").then(({ status }) => status)).resolves.toBe(200);
    const before = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
    const node = createPublicClient({
      chain,
      transport: custom(
        { request: () => Promise.reject(Object.assign(new Error("internal error"), { code: -32_603 })) },
        { retryCount: 0 },
      ),
    });
    const { readContract } = publicClient;
    vi.spyOn(publicClient, "readContract").mockImplementation((parameters) =>
      parameters.functionName === "collections" && parameters.args?.[0] === user.account
        ? node.readContract(parameters)
        : readContract(parameters),
    );

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "completed",
        id: "fedcba-654321",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...authorization.json.body.spend,
            amount: 15_800,
            authorizedAmount: null,
            authorizedAt: user.authorizedAt,
            postedAt: new Date().toISOString(),
            cardId: user.cardId,
            status: "completed",
            userId: user.user,
          },
        },
      },
    });

    expect(response.status).toBe(569);
    expect(captureException).toHaveBeenCalledWith(expect.any(Error), { level: "error" });
    await expect(
      database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) }),
    ).resolves.toStrictEqual(before);
  });

  it.each([
    {
      title: "with zero authorized amount",
      name: "zeroed",
      amount: 15_200,
      authorizedAmount: 0,
      at: (time: string) => time,
    },
    {
      title: "in the same second",
      name: "reformatted",
      amount: 15_400,
      authorizedAmount: null,
      at: (time: string) => time.replace(/\.\d+Z$/, "Z"),
    },
  ])(
    "settles nothing when a settlement $title repeats a collected split",
    async ({ name, amount, authorizedAmount, at }) => {
      const user = await prepare(name);
      await recall(user);
      await purchase(user, amount);
      await expect(purchase(user, amount, "created").then(({ status }) => status)).resolves.toBe(200);
      const landed = await collected(user.cardId);
      const before = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
      expect(landed.filter(({ amount: part }) => part > 0n)).toHaveLength(2);

      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "completed",
          id: "fedcba-654321",
          body: {
            ...authorization.json.body,
            id: user.cardId,
            spend: {
              ...authorization.json.body.spend,
              amount,
              authorizedAmount,
              authorizedAt: at(user.authorizedAt),
              postedAt: new Date().toISOString(),
              cardId: user.cardId,
              status: "completed",
              userId: user.user,
            },
          },
        },
      });

      expect(response.status).toBe(200);
      expect(refund.enqueue).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
      expect(transaction?.hashes).toStrictEqual([...(before?.hashes ?? []), zeroHash]);
      expect(transaction?.payload).toMatchObject({
        bodies: [...landed.map(() => ({ action: "created" })), { action: "completed", collected: "0" }],
      });
    },
  );

  it("settles a collected split again when a settlement without authorized amount has another authorization time", async () => {
    const user = await prepare("resettled");
    await recall(user);
    await purchase(user, 15_600);
    await expect(purchase(user, 15_600, "created").then(({ status }) => status)).resolves.toBe(200);
    const landed = await collected(user.cardId);
    expect(landed.filter(({ amount }) => amount > 0n)).toHaveLength(2);
    const mint = {
      address: usdcAddress,
      abi: mockERC20Abi,
      functionName: "mint",
      args: [user.account, 200_000_000n],
    } as const;
    const poke = { address: user.account, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] } as const;
    await Promise.all(
      [keeper, remoteKeeper].map(async (sender) => {
        await sender.exaSend({ name: "mint usdc", op: "tx.mint" }, mint);
        await sender.exaSend({ name: "poke", op: "exa.poke" }, poke);
      }),
    );
    await recall(user);

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "completed",
        id: "fedcba-654321",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...authorization.json.body.spend,
            amount: 15_600,
            authorizedAmount: null,
            authorizedAt: new Date(new Date(user.authorizedAt).getTime() + 1000).toISOString(),
            postedAt: new Date().toISOString(),
            cardId: user.cardId,
            status: "completed",
            userId: user.user,
          },
        },
      },
    });

    expect(response.status).toBe(200);
    const settled = await collected(user.cardId);
    expect(settled.slice(landed.length).reduce((total, { amount }) => total + amount, 0n)).toBe(156_000_000n);
  });

  it("settles again when a settlement without authorized amount has another authorization time", async () => {
    const user = await prepare("shifted");
    await recall(user);
    await purchase(user, 5000);
    await expect(purchase(user, 5000, "created").then(({ status }) => status)).resolves.toBe(200);
    const landed = await collected(user.cardId);
    const before = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "completed",
        id: "fedcba-654321",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...authorization.json.body.spend,
            amount: 5000,
            authorizedAmount: null,
            authorizedAt: new Date(new Date(user.authorizedAt).getTime() + 1000).toISOString(),
            postedAt: new Date().toISOString(),
            cardId: user.cardId,
            status: "completed",
            userId: user.user,
          },
        },
      },
    });

    expect(response.status).toBe(200);
    const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
    expect(transaction?.hashes).toStrictEqual([...(before?.hashes ?? []), expect.not.stringMatching(zeroHash)]);
    expect(transaction?.payload).toMatchObject({
      bodies: [...landed.map(() => ({ action: "created" })), { action: "completed" }],
    });
  });

  it("collects nothing again when a settlement without authorized amount repeats a collected authorization", async () => {
    const user = await prepare("replayed");
    await recall(user);
    await purchase(user, 5000);
    await expect(purchase(user, 5000, "created").then(({ status }) => status)).resolves.toBe(200);
    const landed = await collected(user.cardId);

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "completed",
        id: "fedcba-654321",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...authorization.json.body.spend,
            amount: 5000,
            authorizedAmount: null,
            authorizedAt: user.authorizedAt,
            postedAt: new Date().toISOString(),
            cardId: user.cardId,
            status: "completed",
            userId: user.user,
          },
        },
      },
    });

    expect(response.status).toBe(200);
    expect(
      vi
        .mocked(captureException)
        .mock.calls.filter(([, hint]) => (hint as { fingerprint?: string[] }).fingerprint?.[1] !== "Replay"),
    ).toStrictEqual([]);
    expect(landed.map(({ amount }) => amount)).toStrictEqual([50_000_000n]);
    const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
    expect(transaction?.payload).toMatchObject({
      bodies: [
        { action: "created", whole: "50000000" },
        { action: "completed", collected: "0" },
      ],
    });
    expect(transaction?.hashes.at(-1)).toBe(zeroHash);
  });

  it("replaces a reverted whole authorization when a settlement without authorized amount collects it in parts", async () => {
    const user = await prepare("rewound");
    await recall(user);
    const signed = Math.floor(new Date(user.authorizedAt).getTime() / 1000);
    const spend = {
      ...authorization.json.body.spend,
      amount: 15_600,
      authorizedAt: user.authorizedAt,
      cardId: user.cardId,
      userId: user.user,
    };
    await database.insert(transactions).values({
      id: user.cardId,
      cardId: user.cardId,
      hashes: [keccak256(toBytes(user.cardId))],
      payload: {
        type: "panda",
        bodies: [
          {
            ...authorization.json,
            action: "created",
            body: { ...authorization.json.body, id: user.cardId, spend },
            createdAt: user.authorizedAt,
            chainId: chain.id,
            signed,
            whole: "156000000",
          },
        ],
      },
    });
    const initial = await collectorsBalance();

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "completed",
        id: "fedcba-654321",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: { ...spend, authorizedAmount: null, postedAt: new Date().toISOString(), status: "completed" },
        },
      },
    });

    expect(response.status).toBe(200);
    await expect(collectorsBalance()).resolves.toBe(initial + 156_000_000n);
    const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
    const { bodies } = parse(
      object({ bodies: array(looseObject({ collected: optional(string()) })) }),
      transaction?.payload,
    );
    expect(bodies.slice(1).filter(({ collected: part }) => part !== undefined && part !== "0")).toHaveLength(2);
    expect(transaction?.payload).toMatchObject({
      bodies: [
        { action: "created" },
        ...bodies.slice(1).map(() => ({ replaced: [`${chain.id}:156000000:${signed}`] })),
      ],
    });
  });

  it("collects the rest of a reverted whole authorization when a replacing part was never sent", async () => {
    const user = await prepare("unsent");
    await recall(user);
    const hook = createPandaHook(dependencies);
    await hook.ready;
    const { calls, results } = vi.mocked(wallet).mock;
    const send = (id: number) =>
      vi.spyOn(
        results.findLast((_, index) => (calls[index]?.[1]?.id ?? chain.id) === id)?.value as typeof keeper,
        "exaSend",
      );
    const signed = Math.floor(new Date(user.authorizedAt).getTime() / 1000);
    const spend = {
      ...authorization.json.body.spend,
      amount: 15_600,
      authorizedAt: user.authorizedAt,
      cardId: user.cardId,
      userId: user.user,
    };
    await database.insert(transactions).values({
      id: user.cardId,
      cardId: user.cardId,
      hashes: [keccak256(toBytes(user.cardId))],
      payload: {
        type: "panda",
        bodies: [
          {
            ...authorization.json,
            action: "created",
            body: { ...authorization.json.body, id: user.cardId, spend },
            createdAt: user.authorizedAt,
            chainId: chain.id,
            signed,
            whole: "156000000",
          },
        ],
      },
    });
    const initial = await collectorsBalance();
    const settle = () =>
      testClient(hook.app).index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "completed",
          id: "fedcba-654321",
          body: {
            ...authorization.json.body,
            id: user.cardId,
            spend: { ...spend, authorizedAmount: null, postedAt: new Date().toISOString(), status: "completed" },
          },
        },
      });
    send(remote.id).mockRejectedValueOnce(new Error("unsent"));

    await expect(settle().then(({ status }) => status)).resolves.toBe(569);
    await expect(settle().then(({ status }) => status)).resolves.toBe(200);
    await expect(collectorsBalance()).resolves.toBe(initial + 156_000_000n);
    await expect(settle().then(({ status }) => status)).resolves.toBe(200);
    await expect(collectorsBalance()).resolves.toBe(initial + 156_000_000n);
  });

  it("collects a redelivered split authorization once when a settlement planned its missing part and never sent", async () => {
    const user = await prepare("alternatives");
    await recall(user);
    const hook = createPandaHook(dependencies);
    await hook.ready;
    const { calls, results } = vi.mocked(wallet).mock;
    const send = (id: number) =>
      vi.spyOn(
        results.findLast((_, index) => (calls[index]?.[1]?.id ?? chain.id) === id)?.value as typeof keeper,
        "exaSend",
      );
    const revert = (id: number) =>
      send(id).mockImplementationOnce(async (_, __, options) => {
        await options?.onHash?.(keccak256(toBytes(`${user.cardId}-${id}`)));
        throw new Error("reverted");
      });
    const spend = {
      ...authorization.json.body.spend,
      amount: 15_600,
      authorizedAt: user.authorizedAt,
      cardId: user.cardId,
      userId: user.user,
    };
    const create = () =>
      testClient(hook.app).index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: { ...authorization.json.body, id: user.cardId, spend },
        },
      });
    const initial = await collectorsBalance();
    revert(chain.id);
    revert(remote.id);

    await expect(create().then(({ status }) => status)).resolves.toBe(569);
    send(chain.id).mockRejectedValueOnce(new Error("unsent"));
    await expect(create().then(({ status }) => status)).resolves.toBe(569);
    const parts = parse(
      array(object({ chainId: number(), collected: string(), timestamp: number() })),
      JSON.parse(
        Object.entries(await redis.hgetall(`split:${user.cardId}`)).find(([field]) =>
          field.startsWith("created:"),
        )?.[1] ?? "[]",
      ),
    );
    await redis.hset(
      `split:${user.cardId}`,
      "completed:fedcba-654321",
      JSON.stringify(
        parts.map((part) =>
          part.chainId === remote.id ? part : { ...part, chainId: remote.id, timestamp: part.timestamp - 60 },
        ),
      ),
    );

    await remoteKeeper.exaSend(
      { name: "mint usdc", op: "tx.mint" },
      { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [user.account, 300_000_000n] },
    );
    await remoteKeeper.exaSend(
      { name: "poke", op: "exa.poke" },
      { address: user.account, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
    );
    await expect(create().then(({ status }) => status)).resolves.toBe(200);
    await expect(collectorsBalance()).resolves.toBe(initial + 156_000_000n);
  });

  it("collects a redelivered split authorization once when a settlement completed it and the plan is lost", async () => {
    const user = await prepare("completed-lost");
    await recall(user);
    const hook = createPandaHook(dependencies);
    await hook.ready;
    const { calls, results } = vi.mocked(wallet).mock;
    vi.spyOn(
      results.findLast((_, index) => (calls[index]?.[1]?.id ?? chain.id) === chain.id)?.value as typeof keeper,
      "exaSend",
    ).mockRejectedValueOnce(new Error("unsent"));
    const spend = {
      ...authorization.json.body.spend,
      amount: 15_600,
      authorizedAt: user.authorizedAt,
      cardId: user.cardId,
      userId: user.user,
    };
    const create = () =>
      testClient(hook.app).index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: { ...authorization.json.body, id: user.cardId, spend },
        },
      });
    const initial = await collectorsBalance();

    await expect(create().then(({ status }) => status)).resolves.toBe(569);
    await expect(
      testClient(hook.app)
        .index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            id: "fedcba-654321",
            body: {
              ...authorization.json.body,
              id: user.cardId,
              spend: { ...spend, authorizedAmount: null, postedAt: new Date().toISOString(), status: "completed" },
            },
          },
        })
        .then(({ status }) => status),
    ).resolves.toBe(200);
    await expect(collectorsBalance()).resolves.toBe(initial + 156_000_000n);
    await redis.del(`split:${user.cardId}`);
    await expect(create().then(({ status }) => status)).resolves.toBe(200);
    await expect(collectorsBalance()).resolves.toBe(initial + 156_000_000n);
  });

  it("collects a redelivered authorization once when two settlements planned it on different networks", async () => {
    const user = await prepare("two-plans");
    await recall(user);
    const hook = createPandaHook(dependencies);
    await hook.ready;
    const { calls, results } = vi.mocked(wallet).mock;
    const send = (id: number) =>
      vi.spyOn(
        results.findLast((_, index) => (calls[index]?.[1]?.id ?? chain.id) === id)?.value as typeof keeper,
        "exaSend",
      );
    const spend = {
      ...authorization.json.body.spend,
      amount: 5000,
      authorizedAt: user.authorizedAt,
      cardId: user.cardId,
      userId: user.user,
    };
    const create = (id = user.cardId, amount = spend.amount) =>
      testClient(hook.app).index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: { ...authorization.json.body, id, spend: { ...spend, amount } },
        },
      });
    const settle = (id: string) =>
      testClient(hook.app).index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "completed",
          id,
          body: {
            ...authorization.json.body,
            id: user.cardId,
            spend: { ...spend, authorizedAmount: null, postedAt: new Date().toISOString(), status: "completed" },
          },
        },
      });
    const initial = await collectorsBalance();
    const unsent = async (id: string) => {
      const spies = [send(chain.id), send(remote.id)];
      for (const spy of spies) spy.mockRejectedValueOnce(new Error("unsent"));
      await expect(settle(id).then(({ status }) => status)).resolves.toBe(569);
      for (const spy of spies) spy.mockRestore();
      const [part] = parse(
        array(object({ chainId: number() })),
        JSON.parse((await redis.hget(`split:${user.cardId}`, `completed:${id}`)) ?? "[]"),
      );
      return part?.chainId;
    };

    const reverted = [send(chain.id), send(remote.id)];
    for (const spy of reverted) {
      spy.mockImplementationOnce(async (_, __, options) => {
        await options?.onHash?.(keccak256(toBytes(`${user.cardId}-reverted`)));
        throw new Error("reverted");
      });
    }
    await expect(create().then(({ status }) => status)).resolves.toBe(569);
    for (const spy of reverted) spy.mockRestore();
    const first = await unsent("settled-first");
    const timestamp = Math.floor(new Date(user.authorizedAt).getTime() / 1000) - 120;
    const checker = await remoteClient
      .readContract({ address: user.account, abi: upgradeableModularAccountAbi, functionName: "getInstalledPlugins" })
      .then(([plugin]) =>
        remoteClient.readContract({
          address: parse(Address, plugin),
          abi: exaPluginAbi,
          functionName: "ISSUER_CHECKER",
        }),
      );
    await (first === remote.id ? remoteKeeper : keeper).exaSend(
      { name: "collect", op: "exa.collect" },
      {
        address: user.account,
        abi: exaPluginAbi,
        functionName: "collectDebit",
        args: [
          90_000_000n,
          BigInt(timestamp),
          first === remote.id
            ? await Panda.signIssuerOp(
                { account: user.account, amount: 90_000_000n, timestamp },
                issuer,
                checker,
                remote.id,
              )
            : await Panda.signIssuerOp({ account: user.account, amount: 90_000_000n, timestamp }, issuer),
        ],
      },
    );
    await recall(user);
    await expect(unsent("settled-second")).resolves.not.toBe(first);
    await (first === remote.id ? remoteKeeper : keeper).exaSend(
      { name: "mint usdc", op: "tx.mint" },
      { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [user.account, 100_000_000n] },
    );
    await (first === remote.id ? remoteKeeper : keeper).exaSend(
      { name: "poke", op: "exa.poke" },
      { address: user.account, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
    );
    await recall(user);

    await expect(create().then(({ status }) => status)).resolves.toBe(200);
    await expect(collectorsBalance()).resolves.toBe(initial + 140_000_000n);
  });

  it("plans a never-sent part again when its network no longer covers it", async () => {
    const user = await prepare("moved");
    await recall(user);
    const hook = createPandaHook(dependencies);
    await hook.ready;
    const { calls, results } = vi.mocked(wallet).mock;
    vi.spyOn(
      results.findLast((_, index) => (calls[index]?.[1]?.id ?? chain.id) === chain.id)?.value as typeof keeper,
      "exaSend",
    ).mockRejectedValueOnce(new Error("unsent"));
    const spend = {
      ...authorization.json.body.spend,
      amount: 15_600,
      authorizedAt: user.authorizedAt,
      cardId: user.cardId,
      userId: user.user,
    };
    const updateUser = vi.spyOn(panda, "updateUser").mockResolvedValue(userResponseTemplate);
    const initial = await collectorsBalance();

    await expect(
      testClient(hook.app)
        .index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: { ...authorization.json.body, id: user.cardId, spend },
          },
        })
        .then(({ status }) => status),
    ).resolves.toBe(569);
    await expect(
      testClient(hook.app)
        .index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: { ...authorization.json.body, id: `${user.cardId}-other`, spend: { ...spend, amount: 9000 } },
          },
        })
        .then(({ status }) => status),
    ).resolves.toBe(200);
    await remoteKeeper.exaSend(
      { name: "mint usdc", op: "tx.mint" },
      { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [user.account, 200_000_000n] },
    );
    await remoteKeeper.exaSend(
      { name: "poke", op: "exa.poke" },
      { address: user.account, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
    );
    await recall(user);

    await expect(
      testClient(hook.app)
        .index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            id: "fedcba-654321",
            body: {
              ...authorization.json.body,
              id: user.cardId,
              spend: { ...spend, authorizedAmount: null, postedAt: new Date().toISOString(), status: "completed" },
            },
          },
        })
        .then(({ status }) => status),
    ).resolves.toBe(200);
    await expect(collectorsBalance()).resolves.toBe(initial + 246_000_000n);
    expect(updateUser).not.toHaveBeenCalled();
  });

  it("collects a late authorization once after a split settlement without record and the plan is lost", async () => {
    const user = await prepare("settled-first");
    await recall(user);
    const spend = {
      ...authorization.json.body.spend,
      amount: 15_600,
      authorizedAt: user.authorizedAt,
      cardId: user.cardId,
      userId: user.user,
    };
    const initial = await collectorsBalance();

    await expect(
      appClient.index
        .$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            id: "fedcba-654321",
            body: {
              ...authorization.json.body,
              id: user.cardId,
              spend: { ...spend, authorizedAmount: null, postedAt: new Date().toISOString(), status: "completed" },
            },
          },
        })
        .then(({ status }) => status),
    ).resolves.toBe(200);
    await expect(collectorsBalance()).resolves.toBe(initial + 156_000_000n);
    await redis.del(`split:${user.cardId}`);
    await keeper.exaSend(
      { name: "mint usdc", op: "tx.mint" },
      { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [user.account, 200_000_000n] },
    );
    await keeper.exaSend(
      { name: "poke", op: "exa.poke" },
      { address: user.account, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
    );
    await recall(user);

    await expect(purchase(user, 15_600, "created").then(({ status }) => status)).resolves.toBe(200);
    await expect(collectorsBalance()).resolves.toBe(initial + 156_000_000n);
  });

  it("plans a reverted part again when its network no longer covers it", async () => {
    const user = await prepare("reverted-moved");
    await recall(user);
    const hook = createPandaHook(dependencies);
    await hook.ready;
    const { calls, results } = vi.mocked(wallet).mock;
    vi.spyOn(
      results.findLast((_, index) => (calls[index]?.[1]?.id ?? chain.id) === remote.id)?.value as typeof keeper,
      "exaSend",
    ).mockImplementationOnce(async (_, __, options) => {
      await options?.onHash?.(keccak256(toBytes(`${user.cardId}-reverted`)));
      throw new Error("reverted");
    });
    const updateUser = vi.spyOn(panda, "updateUser").mockResolvedValue(userResponseTemplate);
    const settle = () =>
      testClient(hook.app).index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "completed",
          id: "fedcba-654321",
          body: {
            ...authorization.json.body,
            id: user.cardId,
            spend: {
              ...authorization.json.body.spend,
              amount: 15_600,
              authorizedAmount: null,
              authorizedAt: user.authorizedAt,
              cardId: user.cardId,
              postedAt: new Date().toISOString(),
              status: "completed",
              userId: user.user,
            },
          },
        },
      });
    const initial = await collectorsBalance();

    await expect(settle().then(({ status }) => status)).resolves.toBe(569);
    const timestamp = Math.floor(new Date(user.authorizedAt).getTime() / 1000) - 120;
    const checker = await remoteClient
      .readContract({ address: user.account, abi: upgradeableModularAccountAbi, functionName: "getInstalledPlugins" })
      .then(([plugin]) =>
        remoteClient.readContract({
          address: parse(Address, plugin),
          abi: exaPluginAbi,
          functionName: "ISSUER_CHECKER",
        }),
      );
    await remoteKeeper.exaSend(
      { name: "collect", op: "exa.collect" },
      {
        address: user.account,
        abi: exaPluginAbi,
        functionName: "collectDebit",
        args: [
          90_000_000n,
          BigInt(timestamp),
          await Panda.signIssuerOp(
            { account: user.account, amount: 90_000_000n, timestamp },
            issuer,
            checker,
            remote.id,
          ),
        ],
      },
    );
    await keeper.exaSend(
      { name: "mint usdc", op: "tx.mint" },
      { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [user.account, 200_000_000n] },
    );
    await keeper.exaSend(
      { name: "poke", op: "exa.poke" },
      { address: user.account, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
    );
    await recall(user);

    const pending = await settle();
    expect(pending.status).toBe(569);
    await expect(pending.text()).resolves.toBe("collection pending");
    vi.useFakeTimers({ now: Date.now() + 300_000, toFake: ["Date"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    await expect(settle().then(({ status }) => status)).resolves.toBe(200);
    await expect(collectorsBalance()).resolves.toBe(initial + 246_000_000n);
    expect(updateUser).not.toHaveBeenCalled();
  });

  it("keeps a reverted part on its network while its transaction is pending", async () => {
    const user = await prepare("reverted-pending");
    await recall(user);
    const hook = createPandaHook(dependencies);
    await hook.ready;
    const { calls, results } = vi.mocked(wallet).mock;
    vi.spyOn(
      results.findLast((_, index) => (calls[index]?.[1]?.id ?? chain.id) === remote.id)?.value as typeof keeper,
      "exaSend",
    ).mockImplementationOnce(async (_, __, options) => {
      await options?.onHash?.(keccak256(toBytes(`${user.cardId}-reverted`)));
      throw new Error("reverted");
    });
    const updateUser = vi.spyOn(panda, "updateUser").mockResolvedValue(userResponseTemplate);
    const settle = () =>
      testClient(hook.app).index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "completed",
          id: "fedcba-654321",
          body: {
            ...authorization.json.body,
            id: user.cardId,
            spend: {
              ...authorization.json.body.spend,
              amount: 15_600,
              authorizedAmount: null,
              authorizedAt: user.authorizedAt,
              cardId: user.cardId,
              postedAt: new Date().toISOString(),
              status: "completed",
              userId: user.user,
            },
          },
        },
      });

    await expect(settle().then(({ status }) => status)).resolves.toBe(569);
    const timestamp = Math.floor(new Date(user.authorizedAt).getTime() / 1000) - 120;
    const checker = await remoteClient
      .readContract({ address: user.account, abi: upgradeableModularAccountAbi, functionName: "getInstalledPlugins" })
      .then(([plugin]) =>
        remoteClient.readContract({
          address: parse(Address, plugin),
          abi: exaPluginAbi,
          functionName: "ISSUER_CHECKER",
        }),
      );
    const pending = await remoteKeeper.exaSend(
      { name: "collect", op: "exa.collect" },
      {
        address: user.account,
        abi: exaPluginAbi,
        functionName: "collectDebit",
        args: [
          90_000_000n,
          BigInt(timestamp),
          await Panda.signIssuerOp(
            { account: user.account, amount: 90_000_000n, timestamp },
            issuer,
            checker,
            remote.id,
          ),
        ],
      },
    );
    await keeper.exaSend(
      { name: "mint usdc", op: "tx.mint" },
      { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [user.account, 200_000_000n] },
    );
    await keeper.exaSend(
      { name: "poke", op: "exa.poke" },
      { address: user.account, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
    );
    await recall(user);
    const url = remote.rpcUrls.alchemy?.http[0];
    if (!url || !pending) throw new Error("missing pending transaction");
    const { fetch } = globalThis;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
      (input instanceof Request ? input.url : String(input)).startsWith(url) &&
      typeof init?.body === "string" &&
      init.body.includes("eth_getTransactionByHash")
        ? fetch(input, {
            ...init,
            body: init.body.replaceAll(keccak256(toBytes(`${user.cardId}-reverted`)), pending.transactionHash),
          })
        : fetch(input, init),
    );
    const settled = await collectorsBalance();

    await expect(settle().then(({ status }) => status)).resolves.toBe(569);
    await expect(collectorsBalance()).resolves.toBe(settled);
    expect(updateUser).not.toHaveBeenCalled();
  });

  it("collects a late authorization once after a split settlement in two deliveries and the plan is lost", async () => {
    const user = await prepare("settled-twice");
    await recall(user);
    const hook = createPandaHook(dependencies);
    await hook.ready;
    const { calls, results } = vi.mocked(wallet).mock;
    vi.spyOn(
      results.findLast((_, index) => (calls[index]?.[1]?.id ?? chain.id) === chain.id)?.value as typeof keeper,
      "exaSend",
    ).mockRejectedValueOnce(new Error("unsent"));
    const spend = {
      ...authorization.json.body.spend,
      amount: 15_600,
      authorizedAt: user.authorizedAt,
      cardId: user.cardId,
      userId: user.user,
    };
    const settle = () =>
      testClient(hook.app).index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "completed",
          id: "fedcba-654321",
          body: {
            ...authorization.json.body,
            id: user.cardId,
            spend: { ...spend, authorizedAmount: null, postedAt: new Date().toISOString(), status: "completed" },
          },
        },
      });
    const initial = await collectorsBalance();

    await expect(settle().then(({ status }) => status)).resolves.toBe(569);
    await expect(settle().then(({ status }) => status)).resolves.toBe(200);
    await expect(collectorsBalance()).resolves.toBe(initial + 156_000_000n);
    await redis.del(`split:${user.cardId}`);
    await keeper.exaSend(
      { name: "mint usdc", op: "tx.mint" },
      { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [user.account, 200_000_000n] },
    );
    await keeper.exaSend(
      { name: "poke", op: "exa.poke" },
      { address: user.account, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
    );
    await recall(user);

    await expect(
      testClient(hook.app)
        .index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: { ...authorization.json.body, id: user.cardId, spend },
          },
        })
        .then(({ status }) => status),
    ).resolves.toBe(200);
    await expect(collectorsBalance()).resolves.toBe(initial + 156_000_000n);
  });

  describe.each<[string, number, Sequence[], boolean?, number?]>([
    ["failed authorization, then settlement", 15_600, [["created", "reverted"], ["completed"]]],
    [
      "failed increment moved away, then settlement",
      15_600,
      [["updated", "reverted"], ["drain"], ["fund"], ["completed"], ["refill"], ["completed"], ["updated"]],
      true,
    ],
    [
      "increment and settlement, then late authorization after a lost plan",
      15_600,
      [["updated"], ["completed"], ["lose"], ["created"], ["completed"]],
      true,
    ],
    ["failed whole settlement moved away", 5000, [["completed", "reverted"], ["drain"], ["completed"]]],
    [
      "unsent settlement, then late authorization after a lost plan",
      15_600,
      [["completed", "unsent"], ["completed"], ["lose"], ["created"]],
    ],
    [
      "failed authorization moved away, then settlement and lost plan",
      15_600,
      [["created", "reverted"], ["drain"], ["completed"], ["lose"], ["created"]],
    ],
    [
      "unsent increment before the authorization",
      15_600,
      [["updated", "unsent"], ["created"], ["completed"], ["completed"]],
    ],
    ["events out of order", 15_600, [["completed"], ["created"], ["updated"], ["completed"]]],
    [
      "failed settlement after a lost plan, then every event again",
      15_600,
      [
        ["created"],
        ["updated"],
        ["lose"],
        ["completed", "reverted"],
        ["drain"],
        ["completed"],
        ["created"],
        ["updated"],
      ],
      false,
      1000,
    ],
    [
      "failed increment and failed settlement",
      15_600,
      [["created"], ["updated", "reverted"], ["completed", "reverted"], ["drain"], ["completed"], ["updated"]],
      false,
      1000,
    ],
  ])("sequence: %s", (_title, base, sequence, forced = false, tip = 0) => {
    it("never collects more than the purchase and ends paid", async () => {
      const user = await prepare(`sequence-${base}-${sequence.length}`);
      await recall(user);
      const hook = createPandaHook(dependencies);
      await hook.ready;
      vi.spyOn(panda, "updateUser").mockResolvedValue(userResponseTemplate);
      const { calls, results } = vi.mocked(wallet).mock;
      const sender = (id: number) =>
        results.findLast((_, index) => (calls[index]?.[1]?.id ?? chain.id) === id)?.value as typeof keeper;
      const increment = sequence.some(([step]) => step === "updated") ? 2000 : 0;
      const total = BigInt(base + increment + tip) * 10_000n;
      const spend = {
        ...authorization.json.body.spend,
        amount: base,
        authorizedAt: user.authorizedAt,
        cardId: user.cardId,
        userId: user.user,
      };
      const deliver = (action: "completed" | "created" | "updated") =>
        testClient(hook.app).index.$post({
          ...authorization,
          json:
            action === "completed"
              ? {
                  ...authorization.json,
                  action,
                  id: "sequence-completed",
                  body: {
                    ...authorization.json.body,
                    id: user.cardId,
                    spend: {
                      ...spend,
                      amount: base + increment + tip,
                      authorizedAmount:
                        forced || !sequence.some(([step]) => step === "created" || step === "updated")
                          ? null
                          : base + increment,
                      postedAt: new Date().toISOString(),
                      status: "completed",
                    },
                  },
                }
              : action === "updated"
                ? {
                    ...authorization.json,
                    action,
                    id: "sequence-updated",
                    body: {
                      ...authorization.json.body,
                      id: user.cardId,
                      spend: {
                        ...spend,
                        amount: base + increment,
                        authorizationUpdateAmount: increment,
                        localAmount: base + increment,
                      },
                    },
                  }
                : {
                    ...authorization.json,
                    action,
                    id: "sequence-created",
                    body: { ...authorization.json.body, id: user.cardId, spend },
                  },
        });
      vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const charged = () =>
        Promise.all(
          [publicClient, remoteClient].map((client) =>
            client.getContractEvents({
              abi: issuerCheckerAbi,
              eventName: "Collected",
              args: { account: user.account },
              fromBlock: 0n,
              strict: true,
            }),
          ),
        ).then((logs) => logs.flat().reduce((sum, { args }) => sum + args.amount, 0n));
      const initial = await charged();
      let failed: number | undefined;
      let drained = 0;
      let taken = 0n;
      const unsent: string[] = [];
      for (const [step, failure] of sequence) {
        if (step === "lose") {
          await redis.del(`split:${user.cardId}`);
        } else if (step === "drain" || step === "fund" || step === "refill") {
          const network = step === "fund" ? (failed === remote.id ? chain.id : remote.id) : (failed ?? chain.id);
          const client = network === remote.id ? remoteKeeper : keeper;
          if (step === "drain") {
            const checker =
              network === remote.id
                ? await remoteClient
                    .readContract({
                      address: user.account,
                      abi: upgradeableModularAccountAbi,
                      functionName: "getInstalledPlugins",
                    })
                    .then(([plugin]) =>
                      remoteClient.readContract({
                        address: parse(Address, plugin),
                        abi: exaPluginAbi,
                        functionName: "ISSUER_CHECKER",
                      }),
                    )
                : undefined;
            for (const amount of [95_000_000n, 50_000_000n, 20_000_000n, 5_000_000n]) {
              drained += 1;
              const timestamp = Math.floor(new Date(user.authorizedAt).getTime() / 1000) - 120 - drained;
              const signature = checker
                ? await Panda.signIssuerOp({ account: user.account, amount, timestamp }, issuer, checker, remote.id)
                : await Panda.signIssuerOp({ account: user.account, amount, timestamp }, issuer);
              const landed = await client
                .exaSend(
                  { name: "collect", op: "exa.collect" },
                  {
                    address: user.account,
                    abi: exaPluginAbi,
                    functionName: "collectDebit",
                    args: [amount, BigInt(timestamp), signature],
                  },
                  { level: false },
                )
                .then(
                  () => true,
                  () => false,
                );
              if (landed) taken += amount;
            }
          } else {
            await client.exaSend(
              { name: "mint usdc", op: "tx.mint" },
              { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [user.account, 200_000_000n] },
            );
            await client.exaSend(
              { name: "poke", op: "exa.poke" },
              { address: user.account, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
            );
          }
          await recall(user);
        } else {
          const spies = failure ? [vi.spyOn(sender(chain.id), "exaSend"), vi.spyOn(sender(remote.id), "exaSend")] : [];
          for (const [index, spy] of spies.entries()) {
            if (failure === "unsent") spy.mockRejectedValueOnce(new Error("unsent"));
            else {
              spy.mockImplementationOnce(async (_, __, options) => {
                await options?.onHash?.(keccak256(toBytes(`${user.cardId}-${step}-${index}`)));
                throw new Error("reverted");
              });
            }
          }
          await deliver(step);
          if (failure && spies.every(({ mock }) => mock.calls.length === 0)) unsent.push(step);
          for (const spy of spies) spy.mockRestore();
          vi.setSystemTime(Date.now() + 600_000);
          if (failure) {
            const stored = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
            const { bodies } = parse(
              object({ bodies: array(looseObject({ chainId: optional(number()) })) }),
              stored?.payload ?? { bodies: [] },
            );
            failed = bodies.at(-1)?.chainId ?? failed;
          }
        }
        await expect(charged()).resolves.toBeLessThanOrEqual(initial + taken + total);
      }

      expect(unsent).toStrictEqual([]);
      for (const funded of [keeper, remoteKeeper]) {
        await funded.exaSend(
          { name: "mint usdc", op: "tx.mint" },
          { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [user.account, 200_000_000n] },
        );
        await funded.exaSend(
          { name: "poke", op: "exa.poke" },
          { address: user.account, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
        );
      }
      await recall(user);
      for (const action of ["created", "updated", "completed"] as const) {
        if (!sequence.some(([step]) => step === action)) continue;
        const { status } = await deliver(action);
        expect(status).toBe(200);
        await expect(charged()).resolves.toBeLessThanOrEqual(initial + taken + total);
      }
      const settled = sequence.some(([step]) => step === "completed");
      await expect(charged()).resolves.toBe(
        initial + taken + (settled || increment > 0 ? total : BigInt(base) * 10_000n),
      );
    });
  });

  it("collects an increment skipped after a settlement when a bigger settlement follows", async () => {
    const user = await prepare("skipped-increment");
    await recall(user);
    const hook = createPandaHook(dependencies);
    await hook.ready;
    const spend = {
      ...authorization.json.body.spend,
      amount: 5000,
      authorizedAt: user.authorizedAt,
      cardId: user.cardId,
      userId: user.user,
    };
    const settle = (id: string, amount: number, authorizedAmount: null | number) =>
      testClient(hook.app)
        .index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            id,
            body: {
              ...authorization.json.body,
              id: user.cardId,
              spend: { ...spend, amount, authorizedAmount, postedAt: new Date().toISOString(), status: "completed" },
            },
          },
        })
        .then(({ status }) => status);
    const charged = () =>
      Promise.all(
        [publicClient, remoteClient].map((client) =>
          client.getContractEvents({
            abi: issuerCheckerAbi,
            eventName: "Collected",
            args: { account: user.account },
            fromBlock: 0n,
            strict: true,
          }),
        ),
      ).then((logs) => logs.flat().reduce((sum, { args }) => sum + args.amount, 0n));

    await expect(settle("skipped-first", 5000, null)).resolves.toBe(200);
    await expect(
      testClient(hook.app)
        .index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: { ...authorization.json.body, id: user.cardId, spend },
          },
        })
        .then(({ status }) => status),
    ).resolves.toBe(200);
    await expect(
      testClient(hook.app)
        .index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "updated",
            id: "skipped-updated",
            body: {
              ...authorization.json.body,
              id: user.cardId,
              spend: { ...spend, amount: 6000, authorizationUpdateAmount: 1000, localAmount: 6000 },
            },
          },
        })
        .then(({ status }) => status),
    ).resolves.toBe(200);
    await expect(charged()).resolves.toBe(50_000_000n);
    await expect(settle("skipped-second", 6000, 6000)).resolves.toBe(200);
    await expect(charged()).resolves.toBe(60_000_000n);
    await expect(settle("skipped-second", 6000, 6000)).resolves.toBe(200);
    await expect(charged()).resolves.toBe(60_000_000n);
    await expect(settle("skipped-third", 6000, null)).resolves.toBe(200);
    await expect(charged()).resolves.toBe(60_000_000n);
    await expect(settle("skipped-fourth", 7000, 6000)).resolves.toBe(200);
    await expect(charged()).resolves.toBe(70_000_000n);
    await expect(settle("skipped-fifth", 7000, 6000)).resolves.toBe(200);
    await expect(charged()).resolves.toBe(70_000_000n);
  });

  it.each([
    [5000, 50_000_000n],
    [5500, 55_000_000n],
  ])("refunds only what was collected above a partial settlement of %i", async (amount, expected) => {
    const user = await prepare(`partial-after-paid-${amount}`);
    await recall(user);
    const hook = createPandaHook(dependencies);
    await hook.ready;
    const spend = {
      ...authorization.json.body.spend,
      amount: 5000,
      authorizedAt: user.authorizedAt,
      cardId: user.cardId,
      userId: user.user,
    };
    const settle = (id: string, total: number, authorizedAmount: null | number) =>
      testClient(hook.app)
        .index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            id,
            body: {
              ...authorization.json.body,
              id: user.cardId,
              spend: {
                ...spend,
                amount: total,
                authorizedAmount,
                postedAt: new Date().toISOString(),
                status: "completed",
              },
            },
          },
        })
        .then(({ status }) => status);
    const charged = () =>
      Promise.all(
        [publicClient, remoteClient].map((client) =>
          client.getContractEvents({
            abi: issuerCheckerAbi,
            eventName: "Collected",
            args: { account: user.account },
            fromBlock: 0n,
            strict: true,
          }),
        ),
      ).then((logs) => logs.flat().reduce((sum, { args }) => sum + args.amount, 0n));

    await expect(settle(`partial-first-${amount}`, 5000, null)).resolves.toBe(200);
    await expect(
      testClient(hook.app)
        .index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: { ...authorization.json.body, id: user.cardId, spend },
          },
        })
        .then(({ status }) => status),
    ).resolves.toBe(200);
    await expect(
      testClient(hook.app)
        .index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "updated",
            id: `partial-updated-${amount}`,
            body: {
              ...authorization.json.body,
              id: user.cardId,
              spend: { ...spend, amount: 6000, authorizationUpdateAmount: 1000, localAmount: 6000 },
            },
          },
        })
        .then(({ status }) => status),
    ).resolves.toBe(200);
    await expect(settle(`partial-second-${amount}`, amount, 6000)).resolves.toBe(200);

    expect(refund.enqueue).not.toHaveBeenCalledWith(expect.anything(), `partial-second-${amount}`);
    await expect(charged()).resolves.toBe(expected);
  });

  it("counts a collected increment when a settlement follows another settlement", async () => {
    const user = await prepare("increment-before-settlements");
    await recall(user);
    const hook = createPandaHook(dependencies);
    await hook.ready;
    const { calls, results } = vi.mocked(wallet).mock;
    const sender = (id: number) =>
      results.findLast((_, index) => (calls[index]?.[1]?.id ?? chain.id) === id)?.value as typeof keeper;
    const spend = {
      ...authorization.json.body.spend,
      amount: 5000,
      authorizedAt: user.authorizedAt,
      cardId: user.cardId,
      userId: user.user,
    };
    const settle = (id: string, total: number, authorizedAmount: null | number) =>
      testClient(hook.app)
        .index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            id,
            body: {
              ...authorization.json.body,
              id: user.cardId,
              spend: {
                ...spend,
                amount: total,
                authorizedAmount,
                postedAt: new Date().toISOString(),
                status: "completed",
              },
            },
          },
        })
        .then(({ status }) => status);
    const charged = () =>
      Promise.all(
        [publicClient, remoteClient].map((client) =>
          client.getContractEvents({
            abi: issuerCheckerAbi,
            eventName: "Collected",
            args: { account: user.account },
            fromBlock: 0n,
            strict: true,
          }),
        ),
      ).then((logs) => logs.flat().reduce((sum, { args }) => sum + args.amount, 0n));
    const spies = [chain.id, remote.id].map((id) =>
      vi.spyOn(sender(id), "exaSend").mockImplementationOnce(async (_, __, options) => {
        await options?.onHash?.(keccak256(toBytes(`${user.cardId}-created-${id}`)));
        throw new Error("reverted");
      }),
    );

    await expect(
      testClient(hook.app)
        .index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: { ...authorization.json.body, id: user.cardId, spend },
          },
        })
        .then(({ status }) => status),
    ).resolves.toBe(569);
    for (const spy of spies) spy.mockRestore();
    await expect(
      testClient(hook.app)
        .index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "updated",
            id: "increment-before-updated",
            body: {
              ...authorization.json.body,
              id: user.cardId,
              spend: { ...spend, amount: 6000, authorizationUpdateAmount: 1000, localAmount: 6000 },
            },
          },
        })
        .then(({ status }) => status),
    ).resolves.toBe(200);
    await expect(charged()).resolves.toBe(10_000_000n);
    await expect(settle("increment-before-first", 5000, null)).resolves.toBe(200);
    await expect(charged()).resolves.toBe(60_000_000n);
    await expect(settle("increment-before-second", 6000, 6000)).resolves.toBe(200);
    await expect(charged()).resolves.toBe(60_000_000n);
  });

  it.each(
    (["none", "created", "updated", "reverted", "skipped"] as const).flatMap((start) =>
      [-1500, 1000].flatMap((offset) => [[-2000, 1000], [1000]].map((steps) => ({ start, offset, steps }))),
    ),
  )(
    "pays each settlement after $start with an offset of $offset and steps $steps",
    async ({ start, offset, steps }) => {
      const user = await prepare(`order-${start}${offset}${steps.join("")}`);
      await recall(user);
      const hook = createPandaHook(dependencies);
      await hook.ready;
      vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const { calls, results } = vi.mocked(wallet).mock;
      const sender = (id: number) =>
        results.findLast((_, index) => (calls[index]?.[1]?.id ?? chain.id) === id)?.value as typeof keeper;
      const spend = {
        ...authorization.json.body.spend,
        amount: 5000,
        authorizedAt: user.authorizedAt,
        cardId: user.cardId,
        userId: user.user,
      };
      const charged = () =>
        Promise.all(
          [publicClient, remoteClient].map((client) =>
            client.getContractEvents({
              abi: issuerCheckerAbi,
              eventName: "Collected",
              args: { account: user.account },
              fromBlock: 0n,
              strict: true,
            }),
          ),
        ).then((logs) => logs.flat().reduce((sum, { args }) => sum + args.amount, 0n));
      const client = testClient(hook.app);
      const post = (json: Parameters<typeof client.index.$post>[0]["json"]) =>
        client.index.$post({ ...authorization, json }).then(({ status }) => status);
      const create = () =>
        post({
          ...authorization.json,
          action: "created",
          body: { ...authorization.json.body, id: user.cardId, spend },
        });
      const increase = () =>
        post({
          ...authorization.json,
          action: "updated",
          id: `${user.cardId}-updated`,
          body: {
            ...authorization.json.body,
            id: user.cardId,
            spend: { ...spend, amount: 6000, authorizationUpdateAmount: 1000, localAmount: 6000 },
          },
        });
      let refunded = 0n;
      let settlements = 0;
      const settle = async (amount: number, authorizedAmount: null | number) => {
        const json = {
          ...authorization.json,
          action: "completed" as const,
          id: `${user.cardId}-settled-${settlements++}`,
          body: {
            ...authorization.json.body,
            id: user.cardId,
            spend: {
              ...spend,
              amount,
              authorizedAmount,
              postedAt: new Date().toISOString(),
              status: "completed" as const,
            },
          },
        };
        await expect(post(json)).resolves.toBe(200);
        for (const [{ amount: value }] of refund.enqueue.mock.calls.filter(([, id]) => id === json.id)) {
          refunded += BigInt(value);
          await database
            .update(transactions)
            .set({
              hashes: sql`${transactions.hashes} || ARRAY[${keccak256(toBytes(json.id))}]::text[]`,
              payload: sql`jsonb_set(${transactions.payload}, '{bodies}', (${transactions.payload}::jsonb->'bodies') || ${JSON.stringify([{ ...json, refunded: String(value), createdAt: new Date().toISOString() }])}::jsonb)`,
            })
            .where(eq(transactions.id, user.cardId));
        }
        await expect(charged().then((total) => total - refunded)).resolves.toBe(BigInt(amount) * 10_000n);
      };

      if (start === "skipped") await settle(5000, null);
      const spies =
        start === "reverted"
          ? [chain.id, remote.id].map((id) =>
              vi.spyOn(sender(id), "exaSend").mockImplementationOnce(async (_, __, options) => {
                await options?.onHash?.(
                  await keeper.sendTransaction({ to: usdcAddress, data: "0xdeadbeef", gas: 100_000n }),
                );
                throw new Error("reverted");
              }),
            )
          : [];
      const statuses = [
        ...(start === "none" ? [] : [await create()]),
        ...(start === "updated" || start === "skipped" ? [await increase()] : []),
      ];
      for (const spy of spies) spy.mockRestore();
      vi.setSystemTime(Date.now() + 600_000);

      expect(statuses).toStrictEqual(
        { none: [], created: [200], updated: [200, 200], reverted: [569], skipped: [200, 200] }[start],
      );
      const authorized = { none: null, created: 5000, updated: 6000, reverted: null, skipped: 6000 }[start];
      let amount = (authorized ?? 5000) + offset;
      await settle(amount, authorized);
      for (const step of steps) {
        await settle(amount + step, amount);
        amount += step;
      }
    },
  );

  it("waits for a part in flight before a later settlement collects", async () => {
    const user = await prepare("inflight-settlement");
    await recall(user);
    const hook = createPandaHook(dependencies);
    await hook.ready;
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { calls, results } = vi.mocked(wallet).mock;
    const spend = {
      ...authorization.json.body.spend,
      amount: 5000,
      authorizedAt: user.authorizedAt,
      cardId: user.cardId,
      userId: user.user,
    };
    const client = testClient(hook.app);
    const settle = (id: string, amount: number, authorizedAmount: null | number) =>
      client.index
        .$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "completed",
            id,
            body: {
              ...authorization.json.body,
              id: user.cardId,
              spend: { ...spend, amount, authorizedAmount, postedAt: new Date().toISOString(), status: "completed" },
            },
          },
        })
        .then(({ status }) => status);
    const charged = () =>
      Promise.all(
        [publicClient, remoteClient].map((reader) =>
          reader.getContractEvents({
            abi: issuerCheckerAbi,
            eventName: "Collected",
            args: { account: user.account },
            fromBlock: 0n,
            strict: true,
          }),
        ),
      ).then((logs) => logs.flat().reduce((sum, { args }) => sum + args.amount, 0n));
    const spies = [chain.id, remote.id].map((id) =>
      vi
        .spyOn(
          results.findLast((_, index) => (calls[index]?.[1]?.id ?? chain.id) === id)?.value as typeof keeper,
          "exaSend",
        )
        .mockImplementationOnce(async (_, __, options) => {
          await options?.onHash?.(keccak256(toBytes(`${user.cardId}-created-${id}`)));
          throw new Error("unsent");
        }),
    );

    await expect(
      client.index
        .$post({
          ...authorization,
          json: {
            ...authorization.json,
            action: "created",
            body: { ...authorization.json.body, id: user.cardId, spend },
          },
        })
        .then(({ status }) => status),
    ).resolves.toBe(569);
    for (const spy of spies) spy.mockRestore();
    await expect(settle("inflight-first", 6000, null)).resolves.toBe(200);
    await expect(settle("inflight-second", 7000, 6000)).resolves.toBe(569);

    expect(captureException).toHaveBeenCalledWith(new Error("collection pending"), { level: "error" });
    await expect(charged()).resolves.toBe(60_000_000n);

    vi.setSystemTime(Date.now() + 600_000);
    const unreachable = new Error("node unreachable");
    const stored = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
    const { bodies } = parse(
      object({ bodies: array(looseObject({ action: optional(string()), chainId: optional(number()) })) }),
      stored?.payload,
    );
    const network = bodies.find(({ action }) => action === "created")?.chainId;
    const reader = readers.get(network ?? 0);
    if (!reader) throw new Error("missing reader");
    const hash = keccak256(toBytes(`${user.cardId}-created-${network}`));
    const { getTransaction, getTransactionReceipt } = reader;
    const receipt = vi
      .spyOn(reader, "getTransactionReceipt")
      .mockImplementation((parameters) =>
        parameters.hash === hash && receipt.mock.calls.filter(([{ hash: sent }]) => sent === hash).length === 1
          ? Promise.reject(unreachable)
          : getTransactionReceipt(parameters),
      );

    await expect(settle("inflight-second", 7000, 6000)).resolves.toBe(569);

    expect(captureException).toHaveBeenCalledWith(unreachable, { level: "error" });
    receipt.mockRestore();
    const lookups: (() => Promise<Awaited<ReturnType<typeof getTransaction>>>)[] = [
      () => Promise.reject(unreachable),
      () => Promise.resolve({} as Awaited<ReturnType<typeof getTransaction>>),
    ];
    const lookup = vi
      .spyOn(reader, "getTransaction")
      .mockImplementation((parameters) =>
        "hash" in parameters && parameters.hash === hash
          ? (lookups.shift()?.() ?? getTransaction(parameters))
          : getTransaction(parameters),
      );

    await expect(settle("inflight-second", 7000, 6000)).resolves.toBe(569);
    await expect(settle("inflight-second", 7000, 6000)).resolves.toBe(569);

    expect(lookups).toStrictEqual([]);
    expect(vi.mocked(captureException).mock.calls.filter(([error]) => error === unreachable)).toHaveLength(2);
    expect(
      vi
        .mocked(captureException)
        .mock.calls.filter(([error]) => error instanceof Error && error.message === "collection pending"),
    ).toHaveLength(2);
    await expect(charged()).resolves.toBe(60_000_000n);
    lookup.mockRestore();

    await expect(settle("inflight-second", 7000, 6000)).resolves.toBe(200);
    await expect(charged()).resolves.toBe(70_000_000n);
  });

  it("keeps a reverted refund in what was paid", async () => {
    const user = await prepare("reverted-refund");
    await recall(user);
    const hook = createPandaHook(dependencies);
    await hook.ready;
    const spend = {
      ...authorization.json.body.spend,
      amount: 5000,
      authorizedAt: user.authorizedAt,
      cardId: user.cardId,
      userId: user.user,
    };
    const client = testClient(hook.app);
    const settlement = (id: string, amount: number, authorizedAmount: null | number) => ({
      ...authorization.json,
      action: "completed" as const,
      id,
      body: {
        ...authorization.json.body,
        id: user.cardId,
        spend: {
          ...spend,
          amount,
          authorizedAmount,
          postedAt: new Date().toISOString(),
          status: "completed" as const,
        },
      },
    });
    const charged = () =>
      Promise.all(
        [publicClient, remoteClient].map((reader) =>
          reader.getContractEvents({
            abi: issuerCheckerAbi,
            eventName: "Collected",
            args: { account: user.account },
            fromBlock: 0n,
            strict: true,
          }),
        ),
      ).then((logs) => logs.flat().reduce((sum, { args }) => sum + args.amount, 0n));
    const partial = settlement("refund-reverted-partial", 3000, 5000);

    await expect(
      client.index.$post({ ...authorization, json: settlement("refund-reverted-first", 5000, null) }),
    ).resolves.toHaveProperty("status", 200);
    await expect(client.index.$post({ ...authorization, json: partial })).resolves.toHaveProperty("status", 200);
    expect(refund.enqueue.mock.calls.filter(([, id]) => id === partial.id)).toStrictEqual([
      [expect.objectContaining({ account: user.account, amount: 20_000_000 }), partial.id],
    ]);
    const hash = await keeper.sendTransaction({ to: usdcAddress, data: "0xdeadbeef", gas: 100_000n });
    await expect(publicClient.waitForTransactionReceipt({ hash })).resolves.toHaveProperty("status", "reverted");
    await database
      .update(transactions)
      .set({
        hashes: sql`${transactions.hashes} || ARRAY[${hash}]::text[]`,
        payload: sql`jsonb_set(${transactions.payload}, '{bodies}', (${transactions.payload}::jsonb->'bodies') || ${JSON.stringify([{ ...partial, refunded: "20000000", createdAt: new Date().toISOString() }])}::jsonb)`,
      })
      .where(eq(transactions.id, user.cardId));
    await expect(
      client.index.$post({ ...authorization, json: settlement("refund-reverted-last", 4000, 3000) }),
    ).resolves.toHaveProperty("status", 200);

    await expect(charged()).resolves.toBe(50_000_000n);
  });

  it("lists a slot a later settlement collected again when another settlement replaces it", async () => {
    const user = await prepare("returned");
    await recall(user);
    const signed = Math.floor(new Date(user.authorizedAt).getTime() / 1000);
    const spend = {
      ...authorization.json.body.spend,
      amount: 15_600,
      authorizedAt: user.authorizedAt,
      cardId: user.cardId,
      userId: user.user,
    };
    const body = { ...authorization.json.body, id: user.cardId, spend };
    const created = { ...authorization.json, action: "created", body, createdAt: user.authorizedAt, signed } as const;
    const completed = {
      ...created,
      action: "completed",
      body: { ...body, spend: { ...spend, authorizedAmount: null, status: "completed" } },
    } as const;
    const home = `${chain.id}:77999999:${signed}`;
    const other = `${remote.id}:78000001:${signed}`;
    await database.insert(transactions).values({
      id: user.cardId,
      cardId: user.cardId,
      hashes: [1, 2, 3, 4].map((index) => keccak256(toBytes(`${user.cardId}-${index}`))),
      payload: {
        type: "panda",
        bodies: [
          { ...created, chainId: chain.id, collected: "77999999" },
          { ...created, chainId: remote.id, collected: "78000001" },
          { ...completed, id: "settled-home", chainId: chain.id, collected: "78000001", replaced: [other] },
          {
            ...completed,
            id: "settled-other",
            chainId: remote.id,
            collected: "78000001",
            replaced: [`${chain.id}:78000001:${signed}`],
          },
        ],
      },
    });
    const initial = await collectorsBalance();

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "completed",
        id: "fedcba-654321",
        body: {
          ...body,
          spend: { ...spend, authorizedAmount: null, postedAt: new Date().toISOString(), status: "completed" },
        },
      },
    });

    expect(response.status).toBe(200);
    await expect(collectorsBalance()).resolves.toBe(initial + 156_000_000n);
    const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
    expect(
      parse(object({ bodies: array(looseObject({ replaced: optional(array(string())) })) }), transaction?.payload)
        .bodies.slice(4)
        .map(({ replaced: slots }) => slots?.toSorted()),
    ).toStrictEqual(expect.arrayContaining([[home, other].toSorted()]));
  });

  it("collects a settlement without authorized amount that repeats a reverted authorization", async () => {
    const user = await prepare("reverted");
    await recall(user);
    await purchase(user, 5000);
    const spend = {
      ...authorization.json.body.spend,
      amount: 5000,
      authorizedAt: user.authorizedAt,
      cardId: user.cardId,
      userId: user.user,
    };
    await database.insert(transactions).values({
      id: user.cardId,
      cardId: user.cardId,
      hashes: [keccak256(toBytes(user.cardId))],
      payload: {
        type: "panda",
        bodies: [
          {
            ...authorization.json,
            action: "created",
            body: { ...authorization.json.body, id: user.cardId, spend },
            createdAt: user.authorizedAt,
            chainId: chain.id,
            signed: Math.floor(new Date(user.authorizedAt).getTime() / 1000),
            whole: "50000000",
          },
        ],
      },
    });

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "completed",
        id: "fedcba-654321",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...spend,
            authorizedAmount: null,
            postedAt: new Date().toISOString(),
            status: "completed",
          },
        },
      },
    });

    expect(response.status).toBe(200);
    expect(captureException).not.toHaveBeenCalled();
    const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
    expect(transaction?.payload).toMatchObject({
      bodies: [{ action: "created" }, { action: "completed", whole: "50000000" }],
    });
    const settled = parse(
      looseObject({ chainId: number() }),
      parse(object({ bodies: array(looseObject({})) }), transaction?.payload).bodies.at(-1),
    );
    const receipt = await clients
      .get(settled.chainId)
      ?.waitForTransactionReceipt({ hash: transaction?.hashes.at(-1) as Hex, confirmations: 0 });
    expect(receipt && usdcToAddress(receipt, Panda.collectors(settled.chainId)[0])).toBe(50_000_000n);
  });

  it("tops up a settlement apart from recovered parts that have not landed", async () => {
    const user = await prepare("pending");
    await recall(user);
    const part =
      Math.floor(new Date(user.authorizedAt).getTime() / 1000) -
      1 -
      Number(BigInt(keccak256(toBytes(user.cardId))) % 3599n);
    await redis.hset(`split:${user.cardId}`, {
      [`created:${authorization.json.id}`]: JSON.stringify([
        { chainId: chain.id, collected: "40000000", timestamp: part },
        { chainId: remote.id, collected: "40000000", timestamp: part },
      ]),
      version: "1",
    });

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "completed",
        id: "fedcba-654321",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...authorization.json.body.spend,
            amount: 12_000,
            authorizedAmount: 8000,
            authorizedAt: user.authorizedAt,
            postedAt: new Date().toISOString(),
            cardId: user.cardId,
            status: "completed",
            userId: user.user,
          },
        },
      },
    });

    expect(response.status).toBe(200);
    const collections = await collected(user.cardId);
    expect(collections.reduce((total, { amount }) => total + amount, 0n)).toBe(120_000_000n);
  });

  it("keeps a settlement plan whose top-up landed while its parts were recorded", async () => {
    const user = await prepare("refilled");
    await recall(user);
    await purchase(user, 15_000);
    await expect(purchase(user, 15_000, "created").then(({ status }) => status)).resolves.toBe(200);
    const part =
      Math.floor(new Date(user.authorizedAt).getTime() / 1000) -
      1 -
      Number(BigInt(keccak256(toBytes(user.cardId))) % 3599n);
    const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
    await redis.hset(`split:${user.cardId}`, {
      "completed:fedcba-654321": JSON.stringify([
        ...parse(Bodies, transaction?.payload).bodies.map(({ chainId, collected: value }) => ({
          chainId,
          collected: value,
          timestamp: part,
        })),
        { chainId: chain.id, collected: "10000000", timestamp: part },
      ]),
    });
    await anvilClient.setStorageAt({
      address: issuerCheckerAddress,
      index: keccak256(
        encodeAbiParameters(
          [{ type: "bytes32" }, { type: "bytes32" }],
          [
            keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [10_000_000n, BigInt(part)])),
            keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [user.account, 6n])),
          ],
        ),
      ),
      value: padHex("0x1", { size: 32 }),
    });

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "completed",
        id: "fedcba-654321",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...authorization.json.body.spend,
            amount: 16_000,
            authorizedAmount: 15_000,
            authorizedAt: user.authorizedAt,
            postedAt: new Date().toISOString(),
            cardId: user.cardId,
            status: "completed",
            userId: user.user,
          },
        },
      },
    });

    expect(response.status).toBe(200);
    const collections = await collected(user.cardId);
    expect(collections.reduce((total, { amount }) => total + amount, 0n)).toBe(150_000_000n);
  });

  it("tops up a settlement plan whose top-up never landed while its parts were recorded", async () => {
    const user = await prepare("unfilled");
    await recall(user);
    await purchase(user, 15_000);
    await expect(purchase(user, 15_000, "created").then(({ status }) => status)).resolves.toBe(200);
    const part =
      Math.floor(new Date(user.authorizedAt).getTime() / 1000) -
      1 -
      Number(BigInt(keccak256(toBytes(user.cardId))) % 3599n);
    const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) });
    await redis.hset(`split:${user.cardId}`, {
      "completed:fedcba-654321": JSON.stringify([
        ...parse(Bodies, transaction?.payload).bodies.map(({ chainId, collected: value }) => ({
          chainId,
          collected: value,
          timestamp: part,
        })),
        { chainId: chain.id, collected: "10000000", timestamp: part },
      ]),
    });

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "completed",
        id: "fedcba-654321",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...authorization.json.body.spend,
            amount: 16_000,
            authorizedAmount: 15_000,
            authorizedAt: user.authorizedAt,
            postedAt: new Date().toISOString(),
            cardId: user.cardId,
            status: "completed",
            userId: user.user,
          },
        },
      },
    });

    expect(response.status).toBe(200);
    const collections = await collected(user.cardId);
    expect(collections.reduce((total, { amount }) => total + amount, 0n)).toBe(160_000_000n);
  });

  it("tops up a settlement on the network of its recovered part when another network is short", async () => {
    const user = await prepare("leaning");
    await keeper.exaSend(
      { name: "mint usdc", op: "tx.mint" },
      { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [user.account, 100_000_000n] },
    );
    await keeper.exaSend(
      { name: "poke", op: "exa.poke" },
      { address: user.account, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
    );
    const timestamp = Math.floor(Date.now() / 1000);
    const checker = await remoteClient
      .readContract({ address: user.account, abi: upgradeableModularAccountAbi, functionName: "getInstalledPlugins" })
      .then(([plugin]) =>
        remoteClient.readContract({
          address: parse(Address, plugin),
          abi: exaPluginAbi,
          functionName: "ISSUER_CHECKER",
        }),
      );
    await remoteKeeper.exaSend(
      { name: "drain", op: "exa.collect" },
      {
        address: user.account,
        abi: exaPluginAbi,
        functionName: "collectDebit",
        args: [
          95_000_000n,
          BigInt(timestamp),
          await Panda.signIssuerOp(
            { account: user.account, amount: 95_000_000n, timestamp },
            issuer,
            checker,
            remote.id,
          ),
        ],
      },
    );
    await recall(user);
    await purchase(user, 7500);
    await expect(purchase(user, 7500, "created").then(({ status }) => status)).resolves.toBe(200);
    await expect(collected(user.cardId)).resolves.toStrictEqual([
      { amount: 75_000_000n, chainId: chain.id, recorded: undefined },
    ]);
    await database.delete(transactions).where(eq(transactions.id, user.cardId));

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "completed",
        id: "fedcba-654321",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...authorization.json.body.spend,
            amount: 15_000,
            authorizedAmount: 7500,
            authorizedAt: user.authorizedAt,
            postedAt: new Date().toISOString(),
            cardId: user.cardId,
            status: "completed",
            userId: user.user,
          },
        },
      },
    });

    expect(response.status).toBe(200);
    const collections = await collected(user.cardId);
    expect(collections.map(({ chainId }) => chainId)).toStrictEqual([chain.id]);
    expect(collections.reduce((total, { amount }) => total + amount, 0n)).toBe(75_000_000n);
  });

  it("tops up a settlement on the network whose recovered part another issuer checker took", async () => {
    const user = await prepare("upgraded");
    const [checker, other] = await Promise.all([
      publicClient
        .readContract({ address: user.account, abi: upgradeableModularAccountAbi, functionName: "getInstalledPlugins" })
        .then(([plugin]) =>
          publicClient.readContract({
            address: parse(Address, plugin),
            abi: exaPluginAbi,
            functionName: "ISSUER_CHECKER",
          }),
        ),
      publicClient
        .readContract({
          address: parse(Address, chains.get(chain.id)?.exaPreviewer),
          abi: exaPreviewerAbi,
          functionName: "discover",
          args: [factories.versions],
        })
        .then(({ issuerCheckers }) =>
          parse(
            Address,
            issuerCheckers.find((address) => address.toLowerCase() !== issuerCheckerAddress.toLowerCase()),
          ),
        ),
    ]);
    const timestamp = Math.floor(Date.now() / 1000);
    await keeper.exaSend(
      { name: "drain", op: "exa.collect" },
      {
        address: user.account,
        abi: exaPluginAbi,
        functionName: "collectDebit",
        args: [
          40_000_000n,
          BigInt(timestamp),
          await Panda.signIssuerOp(
            { account: user.account, amount: 40_000_000n, timestamp },
            issuer,
            checker,
            chain.id,
          ),
        ],
      },
    );
    await recall(user);
    const part =
      Math.floor(new Date(user.authorizedAt).getTime() / 1000) -
      1 -
      Number(BigInt(keccak256(toBytes(user.cardId))) % 3599n);
    await anvilClient.setStorageAt({
      address: other,
      index: keccak256(
        encodeAbiParameters(
          [{ type: "bytes32" }, { type: "bytes32" }],
          [
            keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [75_000_000n, BigInt(part)])),
            keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [user.account, 6n])),
          ],
        ),
      ),
      value: padHex("0x1", { size: 32 }),
    });
    await redis.hset(`split:${user.cardId}`, {
      [`created:${authorization.json.id}`]: JSON.stringify([
        { chainId: chain.id, collected: "75000000", timestamp: part },
        { chainId: remote.id, collected: "75000000", timestamp: part },
      ]),
      version: "1",
    });

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "completed",
        id: "fedcba-654321",
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...authorization.json.body.spend,
            amount: 20_000,
            authorizedAmount: 15_000,
            authorizedAt: user.authorizedAt,
            postedAt: new Date().toISOString(),
            cardId: user.cardId,
            status: "completed",
            userId: user.user,
          },
        },
      },
    });

    expect(response.status).toBe(200);
    const collections = await collected(user.cardId);
    expect(
      collections.map(({ amount, chainId }) => ({ amount, chainId })).toSorted((a, b) => a.chainId - b.chainId),
    ).toStrictEqual(
      [
        { amount: 50_000_000n, chainId: chain.id },
        { amount: 75_000_000n, chainId: remote.id },
      ].toSorted((a, b) => a.chainId - b.chainId),
    );
  });

  it("declines a top-up beyond what recovered networks keep after their parts", async () => {
    const user = await prepare("stretched");
    await recall(user);
    await redis.hset(`split:${user.cardId}`, {
      [`created:${authorization.json.id}`]: JSON.stringify([
        { chainId: chain.id, collected: "75000000" },
        { chainId: remote.id, collected: "75000000" },
      ]),
      version: "1",
    });
    vi.spyOn(panda, "updateUser").mockResolvedValue(userResponseTemplate);
    const settlement = () =>
      appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "completed",
          id: "fedcba-654321",
          body: {
            ...authorization.json.body,
            id: user.cardId,
            spend: {
              ...authorization.json.body.spend,
              amount: 22_500,
              authorizedAmount: 15_000,
              authorizedAt: user.authorizedAt,
              postedAt: new Date().toISOString(),
              cardId: user.cardId,
              status: "completed",
              userId: user.user,
            },
          },
        },
      });

    const declined = await settlement();

    expect(declined.status).toBe(556);
    await expect(declined.text()).resolves.toContain("InsufficientAccountLiquidity");
    await expect(redis.hget(`split:${user.cardId}`, "completed:fedcba-654321")).resolves.toBeNull();
    await expect(
      database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) }),
    ).resolves.toBeUndefined();

    await remoteKeeper.exaSend(
      { name: "mint usdc", op: "tx.mint" },
      { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [user.account, 100_000_000n] },
    );
    await remoteKeeper.exaSend(
      { name: "poke", op: "exa.poke" },
      { address: user.account, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
    );
    await recall(user);

    const response = await settlement();

    expect(response.status).toBe(200);
    const collections = await collected(user.cardId);
    expect(collections.reduce((total, { amount }) => total + amount, 0n)).toBe(225_000_000n);
  });

  it.each([1, 2])(
    "tops up the reversal refunded before a settlement recovers a partial split (%i attempts)",
    async (attempts) => {
      const user = await prepare(`reversed-${attempts}`);
      await recall(user);
      const part =
        Math.floor(new Date(user.authorizedAt).getTime() / 1000) -
        1 -
        Number(BigInt(keccak256(toBytes(user.cardId))) % 3599n);
      const body = {
        ...authorization.json,
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...authorization.json.body.spend,
            amount: 15_000,
            authorizedAt: user.authorizedAt,
            cardId: user.cardId,
            userId: user.user,
          },
        },
      };
      await database.insert(transactions).values([
        {
          id: user.cardId,
          cardId: user.cardId,
          hashes: Array.from({ length: attempts + 1 }, () => zeroHash),
          payload: {
            type: "panda",
            bodies: [
              { ...body, action: "created", chainId: chain.id, collected: "75000000", signed: part },
              ...Array.from({ length: attempts }, () => ({
                ...body,
                action: "updated",
                id: "reversal-654321",
                chainId: chain.id,
                body: {
                  ...body.body,
                  spend: { ...body.body.spend, authorizationUpdateAmount: -2000, status: "reversed" },
                },
              })),
            ],
          },
        },
      ]);
      await redis.hset(`split:${user.cardId}`, {
        [`created:${authorization.json.id}`]: JSON.stringify([
          { chainId: chain.id, collected: "75000000", timestamp: part },
          { chainId: remote.id, collected: "75000000", timestamp: part },
        ]),
        version: "1",
      });
      await keeper.exaSend(
        { name: "collect", op: "exa.collect" },
        {
          address: user.account,
          abi: exaPluginAbi,
          functionName: "collectDebit",
          args: [
            75_000_000n,
            BigInt(part),
            await Panda.signIssuerOp({ account: user.account, amount: 75_000_000n, timestamp: part }, issuer),
          ],
        },
      );
      await recall(user);

      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "completed",
          id: "fedcba-654321",
          body: {
            ...body.body,
            spend: {
              ...body.body.spend,
              amount: 16_000,
              authorizedAmount: 13_000,
              postedAt: new Date().toISOString(),
              status: "completed",
            },
          },
        },
      });

      expect(response.status).toBe(200);
      const collections = await collected(user.cardId);
      expect(collections.reduce((total, { amount }) => total + amount, 0n)).toBe(105_000_000n);
    },
  );

  it.each(["collected", "whole"])(
    "counts a landed %s update when settlement recovers a partial split",
    async (field) => {
      const user = await prepare(`updated-${field}`);
      await recall(user);
      const part =
        Math.floor(new Date(user.authorizedAt).getTime() / 1000) -
        1 -
        Number(BigInt(keccak256(toBytes(user.cardId))) % 3599n);
      const update = part - 120;
      const body = {
        ...authorization.json,
        body: {
          ...authorization.json.body,
          id: user.cardId,
          spend: {
            ...authorization.json.body.spend,
            amount: 8000,
            authorizedAt: user.authorizedAt,
            cardId: user.cardId,
            userId: user.user,
          },
        },
      };
      await database.insert(transactions).values([
        {
          id: user.cardId,
          cardId: user.cardId,
          hashes: [zeroHash, zeroHash],
          payload: {
            type: "panda",
            bodies: [
              { ...body, action: "created", chainId: chain.id, collected: "40000000", signed: part },
              {
                ...body,
                action: "updated",
                id: "update-654321",
                chainId: remote.id,
                [field]: "20000000",
                signed: update,
              },
            ],
          },
        },
      ]);
      await redis.hset(`split:${user.cardId}`, {
        [`created:${authorization.json.id}`]: JSON.stringify([
          { chainId: chain.id, collected: "40000000", timestamp: part },
          { chainId: remote.id, collected: "40000000", timestamp: part },
        ]),
        version: "1",
      });
      const checker = await remoteClient
        .readContract({ address: user.account, abi: upgradeableModularAccountAbi, functionName: "getInstalledPlugins" })
        .then(([plugin]) =>
          remoteClient.readContract({
            address: parse(Address, plugin),
            abi: exaPluginAbi,
            functionName: "ISSUER_CHECKER",
          }),
        );
      await Promise.all([
        keeper.exaSend(
          { name: "collect", op: "exa.collect" },
          {
            address: user.account,
            abi: exaPluginAbi,
            functionName: "collectDebit",
            args: [
              40_000_000n,
              BigInt(part),
              await Panda.signIssuerOp({ account: user.account, amount: 40_000_000n, timestamp: part }, issuer),
            ],
          },
        ),
        remoteKeeper.exaSend(
          { name: "collect", op: "exa.collect" },
          {
            address: user.account,
            abi: exaPluginAbi,
            functionName: "collectDebit",
            args: [
              20_000_000n,
              BigInt(update),
              await Panda.signIssuerOp(
                { account: user.account, amount: 20_000_000n, timestamp: update },
                issuer,
                checker,
                remote.id,
              ),
            ],
          },
        ),
      ]);

      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "completed",
          id: "fedcba-654321",
          body: {
            ...body.body,
            spend: {
              ...body.body.spend,
              amount: 10_000,
              authorizedAmount: 10_000,
              postedAt: new Date().toISOString(),
              status: "completed",
            },
          },
        },
      });

      expect(response.status).toBe(200);
      const collections = await collected(user.cardId);
      expect(collections.slice(2)).toStrictEqual([{ amount: 40_000_000n, chainId: remote.id, recorded: 40_000_000n }]);
    },
  );

  it("renews a split that does not cover", async () => {
    const user = await prepare("stale");
    const [, positions] = await recall(user);
    await redis.hset(
      liquidity(user.user),
      String(remote.id),
      serialize(
        positions.map((position) =>
          position.market === parse(Address, marketUSDCAddress)
            ? { ...position, floatingDepositAssets: 180_000_000n }
            : position,
        ),
      ),
    );

    const response = await purchase(user, 19_000);

    expect(response.status).toBe(200);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("declines when a renewed split does not cover", async () => {
    const user = await prepare("spent");
    const [, positions] = await recall(user);
    await redis.hset(
      liquidity(user.user),
      String(remote.id),
      serialize(
        positions.map((position) =>
          position.market === parse(Address, marketUSDCAddress)
            ? { ...position, floatingDepositAssets: 180_000_000n }
            : position,
        ),
      ),
    );

    const response = await purchase(user, 25_000);

    expect(response.status).toBe(557);
    await expect(response.json()).resolves.toStrictEqual({
      code: "InsufficientAccountLiquidity",
      rejectionCode: "INSUFFICIENT_FUNDS",
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("renews snapshots too low to split", async () => {
    const user = await prepare("understated");
    const snapshots = await recall(user);
    await redis.hset(
      liquidity(user.user),
      Object.fromEntries(
        [chain.id, remote.id].map((id, index) => [
          id,
          serialize(
            snapshots[index]?.map((position) =>
              position.market === parse(Address, marketUSDCAddress)
                ? { ...position, floatingDepositAssets: 40_000_000n }
                : position,
            ),
          ),
        ]),
      ),
    );

    const response = await purchase(user, 15_000);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("splits without waiting for the snapshot write", async () => {
    const user = await prepare("unwritten");
    const snapshots = await recall(user);
    await redis.hset(
      liquidity(user.user),
      Object.fromEntries(
        [chain.id, remote.id].map((id, index) => [
          id,
          serialize(
            snapshots[index]?.map((position) =>
              position.market === parse(Address, marketUSDCAddress)
                ? { ...position, floatingDepositAssets: 40_000_000n }
                : position,
            ),
          ),
        ]),
      ),
    );
    const error = new Error("redis down");
    const hset = redis.hset.bind(redis);
    vi.spyOn(redis, "hset").mockImplementation(((key: string, ...rest: Parameters<typeof redis.hset>) =>
      key === liquidity(user.user)
        ? new Promise((_, reject) => globalThis.setTimeout(() => reject(error), 1500))
        : hset(key, ...rest)) as typeof redis.hset);

    const response = await purchase(user, 15_000);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(captureException).not.toHaveBeenCalledWith(new Error("snapshot timeout"), expect.anything());
    await vi.waitFor(
      () => expect(captureException).toHaveBeenCalledWith(error, { level: "warning", tags: { chainId: chain.id } }),
      { timeout: 3000 },
    );
  });

  it("keeps a snapshot read slower than its deadline", async () => {
    const user = await prepare("tardy");
    const snapshots = await recall(user);
    await redis.hset(
      liquidity(user.user),
      Object.fromEntries(
        [chain.id, remote.id].map((id, index) => [
          id,
          serialize(
            snapshots[index]?.map((position) =>
              position.market === parse(Address, marketUSDCAddress)
                ? { ...position, floatingDepositAssets: 40_000_000n }
                : position,
            ),
          ),
        ]),
      ),
    );
    const readContract = publicClient.readContract.bind(publicClient);
    vi.spyOn(publicClient, "readContract").mockImplementation(((parameters: {
      args?: readonly unknown[];
      functionName: string;
    }) =>
      parameters.functionName === "exactly" && parameters.args?.[0] === user.account
        ? new Promise((resolve) => globalThis.setTimeout(resolve, 1500)).then(() => readContract(parameters as never))
        : readContract(parameters as never)) as typeof readContract);
    const hset = vi.spyOn(redis, "hset");

    const response = await purchase(user, 15_000);

    expect(response.status).toBe(557);
    expect(captureException).toHaveBeenCalledWith(new Error("snapshot timeout"), {
      level: "warning",
      tags: { chainId: chain.id },
    });
    await vi.waitFor(
      () =>
        expect(hset).toHaveBeenCalledWith(
          liquidity(user.user),
          expect.objectContaining({ [`${chain.id}:at`]: expect.any(String) as string }),
        ),
      { timeout: 3000 },
    );
  });

  it("skips networks that cannot take a cent", async () => {
    const user = await prepare("crumbs");
    const snapshots = await recall(user);
    await redis.hset(
      liquidity(user.user),
      Object.fromEntries(
        [chain.id, remote.id].map((id, index) => [
          id,
          serialize(
            snapshots[index]?.map((position) =>
              position.market === parse(Address, marketUSDCAddress)
                ? { ...position, floatingDepositAssets: id === chain.id ? 98_999_999n : 5n }
                : position,
            ),
          ),
        ]),
      ),
    );
    const traceCall = vi.spyOn(traceClient, "traceCall");

    const response = await purchase(user, 9900);

    expect(response.status).toBe(200);
    expect(
      traceCall.mock.calls.map(([{ data }]) => data && decodeFunctionData({ abi: exaPluginAbi, data }).args[0]),
    ).toStrictEqual([99_000_000n]);
  });

  it("races every network when snapshots are old", async () => {
    const user = await prepare("aged");
    const snapshots = await recall(user);
    const timestamp = Math.floor(Date.now() / 1000);
    const checker = await remoteClient
      .readContract({ address: user.account, abi: upgradeableModularAccountAbi, functionName: "getInstalledPlugins" })
      .then(([plugin]) =>
        remoteClient.readContract({
          address: parse(Address, plugin),
          abi: exaPluginAbi,
          functionName: "ISSUER_CHECKER",
        }),
      );
    await remoteKeeper.exaSend(
      { name: "drain", op: "exa.collect" },
      {
        address: user.account,
        abi: exaPluginAbi,
        functionName: "collectDebit",
        args: [
          95_000_000n,
          BigInt(timestamp),
          await Panda.signIssuerOp(
            { account: user.account, amount: 95_000_000n, timestamp },
            issuer,
            checker,
            remote.id,
          ),
        ],
      },
    );
    await redis.hset(
      liquidity(user.user),
      Object.fromEntries(
        [chain.id, remote.id].flatMap((id, index) => [
          [
            id,
            serialize(
              snapshots[index]?.map((position) =>
                position.market === parse(Address, marketUSDCAddress)
                  ? { ...position, floatingDepositAssets: id === chain.id ? 40_000_000n : 60_000_000n }
                  : position,
              ),
            ),
          ],
          [`${id}:at`, String(timestamp - 3601)],
        ]),
      ),
    );

    const response = await purchase(user, 9000);

    expect(response.status).toBe(200);
  });

  it("races every network when a fresh split fails", async () => {
    const user = await prepare("moved");
    const snapshots = await recall(user);
    const timestamp = Math.floor(Date.now() / 1000);
    const checker = await remoteClient
      .readContract({ address: user.account, abi: upgradeableModularAccountAbi, functionName: "getInstalledPlugins" })
      .then(([plugin]) =>
        remoteClient.readContract({
          address: parse(Address, plugin),
          abi: exaPluginAbi,
          functionName: "ISSUER_CHECKER",
        }),
      );
    await remoteKeeper.exaSend(
      { name: "drain", op: "exa.collect" },
      {
        address: user.account,
        abi: exaPluginAbi,
        functionName: "collectDebit",
        args: [
          95_000_000n,
          BigInt(timestamp),
          await Panda.signIssuerOp(
            { account: user.account, amount: 95_000_000n, timestamp },
            issuer,
            checker,
            remote.id,
          ),
        ],
      },
    );
    await redis.hset(
      liquidity(user.user),
      Object.fromEntries(
        [chain.id, remote.id].map((id, index) => [
          id,
          serialize(
            snapshots[index]?.map((position) =>
              position.market === parse(Address, marketUSDCAddress)
                ? { ...position, floatingDepositAssets: id === chain.id ? 40_000_000n : 60_000_000n }
                : position,
            ),
          ),
        ]),
      ),
    );
    const traceCall = vi.spyOn(traceClient, "traceCall");

    const response = await purchase(user, 9000);

    expect(response.status).toBe(200);
    expect(
      traceCall.mock.calls.map(([{ data }]) => data && decodeFunctionData({ abi: exaPluginAbi, data }).args[0]),
    ).toContain(90_000_000n);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("splits when a network that covers alone fails its trace", async () => {
    const user = await prepare("overstated");
    const timestamp = Math.floor(Date.now() / 1000);
    const checker = await remoteClient
      .readContract({ address: user.account, abi: upgradeableModularAccountAbi, functionName: "getInstalledPlugins" })
      .then(([plugin]) =>
        remoteClient.readContract({
          address: parse(Address, plugin),
          abi: exaPluginAbi,
          functionName: "ISSUER_CHECKER",
        }),
      );
    await remoteKeeper.exaSend(
      { name: "drain", op: "exa.collect" },
      {
        address: user.account,
        abi: exaPluginAbi,
        functionName: "collectDebit",
        args: [
          40_000_000n,
          BigInt(timestamp),
          await Panda.signIssuerOp(
            { account: user.account, amount: 40_000_000n, timestamp },
            issuer,
            checker,
            remote.id,
          ),
        ],
      },
    );
    await recall(user);
    const original = traceClient.traceCall.bind(traceClient);
    const traceCall = vi.spyOn(traceClient, "traceCall").mockImplementation(async (parameters) => {
      const frame = await original(parameters);
      const decoded = parameters.data && decodeFunctionData({ abi: exaPluginAbi, data: parameters.data });
      return decoded?.functionName === "collectDebit" && decoded.args[0] === 90_000_000n
        ? { ...frame, output: encodeErrorResult({ abi: auditorAbi, errorName: "InsufficientAccountLiquidity" }) }
        : frame;
    });

    const response = await purchase(user, 9000);
    const parts = traceCall.mock.calls.length;
    const settled = await purchase(user, 9000, "created");

    expect(response.status).toBe(200);
    expect(
      traceCall.mock.calls
        .slice(0, parts)
        .map(([{ data }]) => data && decodeFunctionData({ abi: exaPluginAbi, data }).args[0])
        .filter((value) => value !== 90_000_000n),
    ).toHaveLength(1);
    expect(settled.status).toBe(200);
    const collections = await collected(user.cardId);
    expect(collections.length).toBeGreaterThan(1);
    expect(collections.reduce((total, { amount }) => total + amount, 0n)).toBe(90_000_000n);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("races every network when a fresh split stalls", async () => {
    const user = await prepare("stalling");
    const snapshots = await recall(user);
    await redis.hset(
      liquidity(user.user),
      Object.fromEntries(
        [chain.id, remote.id].map((id, index) => [
          id,
          serialize(
            snapshots[index]?.map((position) =>
              position.market === parse(Address, marketUSDCAddress)
                ? { ...position, floatingDepositAssets: id === chain.id ? 40_000_000n : 60_000_000n }
                : position,
            ),
          ),
        ]),
      ),
    );
    const traceCall = traceClient.traceCall.bind(traceClient);
    const stalled = vi
      .spyOn(traceClient, "traceCall")
      .mockImplementation((parameters) =>
        parameters.data && decodeFunctionData({ abi: exaPluginAbi, data: parameters.data }).args[0] === 90_000_000n
          ? traceCall(parameters)
          : new Promise(() => undefined),
      );

    const response = await purchase(user, 9000);

    expect(response.status).toBe(200);
    expect(
      stalled.mock.calls.map(([{ data }]) => data && decodeFunctionData({ abi: exaPluginAbi, data }).args[0]),
    ).toContain(36_000_000n);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("renews a cached split once one of its parts falls short", async () => {
    const user = await prepare("overstated");
    const snapshots = await recall(user);
    await redis.hset(
      liquidity(user.user),
      Object.fromEntries(
        [chain.id, remote.id].map((id, index) => [
          id,
          serialize(
            snapshots[index]?.map((position) =>
              position.market === parse(Address, marketUSDCAddress)
                ? { ...position, floatingDepositAssets: id === chain.id ? 30_000_000n : 120_000_000n }
                : position,
            ),
          ),
        ]),
      ),
    );
    const traceCall = traceClient.traceCall.bind(traceClient);
    const stalled = vi
      .spyOn(traceClient, "traceCall")
      .mockImplementation((parameters) =>
        parameters.data && decodeFunctionData({ abi: exaPluginAbi, data: parameters.data }).args[0] === 30_000_000n
          ? new Promise(() => undefined)
          : traceCall(parameters),
      );

    const response = await purchase(user, 15_000);

    expect(response.status).toBe(200);
    expect(
      stalled.mock.calls.map(([{ data }]) => data && decodeFunctionData({ abi: exaPluginAbi, data }).args[0]),
    ).toContain(30_000_000n);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("renews old snapshots to split", async () => {
    const user = await prepare("idle");
    await recall(user);
    const timestamp = Math.floor(Date.now() / 1000);
    await redis.hset(liquidity(user.user), {
      [`${chain.id}:at`]: timestamp - 3601,
      [`${remote.id}:at`]: timestamp - 3601,
    });

    await expect(purchase(user, 15_000).then(({ status }) => status)).resolves.toBe(200);
    await expect(purchase(user, 15_000, "created").then(({ status }) => status)).resolves.toBe(200);

    const collections = await collected(user.cardId);
    expect(collections.map(({ chainId }) => chainId).toSorted()).toStrictEqual([chain.id, remote.id].toSorted());
    expect(collections.reduce((total, { amount }) => total + amount, 0n)).toBe(150_000_000n);
    const renewed = await redis.hgetall(liquidity(user.user));
    expect(Number(renewed[`${chain.id}:at`])).toBeGreaterThanOrEqual(timestamp);
    expect(Number(renewed[`${remote.id}:at`])).toBeGreaterThanOrEqual(timestamp);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("splits when an old snapshot cannot be stored", async () => {
    const user = await prepare("stuck");
    await recall(user);
    const timestamp = Math.floor(Date.now() / 1000);
    await redis.hset(liquidity(user.user), {
      [`${chain.id}:at`]: timestamp - 3601,
      [`${remote.id}:at`]: timestamp - 3601,
    });
    const failure = new Error("redis failure");
    vi.spyOn(redis, "hset").mockRejectedValueOnce(failure);

    const response = await purchase(user, 15_000);

    expect(response.status).toBe(200);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(failure, {
      level: "warning",
      tags: { chainId: expect.any(Number) as number },
    });
  });

  it("declines when a split network fails", async () => {
    const user = await prepare("broken");
    await recall(user);
    const failure = new Error("trace failure");
    const traceCall = traceClient.traceCall.bind(traceClient);
    vi.spyOn(traceClient, "traceCall").mockImplementation((parameters) =>
      parameters.from === user.account ? Promise.reject(failure) : traceCall(parameters),
    );

    const response = await purchase(user, 15_000);

    expect(response.status).toBe(569);
    expect(captureException).toHaveBeenCalledWith(failure, { level: "warning", tags: { chainId: chain.id } });
    expect(captureException).toHaveBeenCalledWith(new Error("network failure"));
  });

  it("declines insufficient funds when a split part fails", async () => {
    const user = await prepare("untraced");
    await recall(user);
    const failure = new Error("trace failure");
    const traceCall = traceClient.traceCall.bind(traceClient);
    vi.spyOn(traceClient, "traceCall").mockImplementation((parameters) =>
      parameters.from !== user.account ||
      (parameters.data &&
        [...decodeFunctionData({ abi: exaPluginAbi, data: parameters.data }).args].includes(150_000_000n))
        ? traceCall(parameters)
        : Promise.reject(failure),
    );

    const response = await purchase(user, 15_000);

    expect(response.status).toBe(557);
    await expect(response.json()).resolves.toStrictEqual({
      code: "InsufficientAccountLiquidity",
      rejectionCode: "INSUFFICIENT_FUNDS",
    });
    expect(captureException).toHaveBeenCalledWith(failure, { level: "warning", tags: { chainId: chain.id } });
    expect(captureException).not.toHaveBeenCalledWith(new Error("network failure"));
  });

  it("renews an unreadable snapshot", async () => {
    const user = await prepare("unreadable");
    await recall(user);
    await redis.hset(liquidity(user.user), String(chain.id), "bad");

    const response = await purchase(user, 15_000);

    expect(response.status).toBe(200);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(SyntaxError), { level: "warning" });
  });

  it("renews snapshots out of reach", async () => {
    const user = await prepare("unreachable");
    await recall(user);
    const failure = new Error("redis failure");
    vi.spyOn(redis, "hgetall").mockRejectedValueOnce(failure);

    const response = await purchase(user, 15_000);

    expect(response.status).toBe(200);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(failure, { level: "warning" });
  });

  it("renews snapshots too slow", async () => {
    const user = await prepare("slow");
    await recall(user);
    vi.spyOn(redis, "hgetall").mockReturnValueOnce(new Promise(() => undefined));
    const spans: ReturnType<typeof spanToJSON>[] = [];
    const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
    onTestFinished(() => off?.());

    const response = await purchase(user, 15_000);

    expect(response.status).toBe(200);
    expect(spans.map(({ attributes }) => attributes["panda.snapshot"])).toContain("late");
    expect(captureException).not.toHaveBeenCalled();
  });

  it("traces every network before snapshots arrive", async () => {
    const user = await prepare("eager");
    await recall(user);
    const snapshot = await redis.hgetall(liquidity(user.user));
    const { promise, resolve } = Promise.withResolvers<Record<string, string>>();
    vi.spyOn(redis, "hgetall").mockReturnValueOnce(promise as never);
    const traceCall = traceClient.traceCall.bind(traceClient);
    vi.spyOn(traceClient, "traceCall").mockImplementation((...parameters) => {
      resolve(snapshot);
      return traceCall(...parameters);
    });

    const response = await purchase(user, 15_000);

    expect(response.status).toBe(200);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("authorizes covered spends before snapshots arrive", async () => {
    const user = await prepare("prompt");
    await recall(user);
    const snapshot = await redis.hgetall(liquidity(user.user));
    const { promise, resolve } = Promise.withResolvers<Record<string, string>>();
    vi.spyOn(redis, "hgetall").mockReturnValueOnce(promise as never);
    const set = redis.set.bind(redis);
    vi.spyOn(redis, "set").mockImplementation(((...parameters: Parameters<typeof set>) => {
      resolve(snapshot);
      return set(...parameters);
    }) as never);

    const response = await purchase(user, 5000);

    expect(response.status).toBe(200);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("races every network when snapshots exceed the amount", async () => {
    const user = await prepare("short");
    const snapshots = await recall(user);
    await redis.hset(
      liquidity(user.user),
      String(chain.id),
      serialize(
        snapshots[0].map((position) =>
          position.market === parse(Address, marketUSDCAddress)
            ? { ...position, floatingDepositAssets: 300_000_000n }
            : position,
        ),
      ),
    );
    const traceCall = vi.spyOn(traceClient, "traceCall");

    const response = await purchase(user, 25_000);

    expect(response.status).toBe(557);
    expect(
      traceCall.mock.calls.map(([{ data }]) => data && decodeFunctionData({ abi: exaPluginAbi, data }).args[0]),
    ).toContain(250_000_000n);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("collects when a snapshot cannot be stored", async () => {
    const user = await prepare("forgetful");
    const failure = new Error("redis failure");
    vi.spyOn(redis, "hset").mockRejectedValueOnce(failure);

    const response = await purchase(user, 15_000, "created");

    expect(response.status).toBe(200);
    expect(captureException).toHaveBeenCalledWith(failure, {
      level: "warning",
      tags: { chainId: expect.any(Number) as number },
    });
    const collections = await collected(user.cardId);
    expect(collections.reduce((total, { amount }) => total + amount, 0n)).toBe(150_000_000n);
  });

  it("collects when a snapshot write stalls", async () => {
    const user = await prepare("unflushed"); // cspell:ignore unflushed
    vi.spyOn(redis, "hset").mockReturnValueOnce(new Promise(() => undefined) as never);

    const response = await purchase(user, 15_000, "created");

    expect(response.status).toBe(200);
    expect(captureException).not.toHaveBeenCalledWith(new Error("snapshot timeout"), expect.anything());
  });

  it("fails collection when a snapshot read stalls", async () => {
    const user = await prepare("stalled");
    const readContract = publicClient.readContract.bind(publicClient);
    vi.spyOn(publicClient, "readContract").mockImplementation(((parameters: {
      args?: readonly unknown[];
      functionName: string;
    }) =>
      parameters.functionName === "exactly" && parameters.args?.[0] === user.account
        ? new Promise(() => undefined)
        : readContract(parameters as never)) as typeof readContract);

    const response = await purchase(user, 15_000, "created");

    expect(response.status).toBe(569);
    expect(captureException).toHaveBeenCalledWith(new Error("snapshot timeout"), {
      level: "warning",
      tags: { chainId: expect.any(Number) as number },
    });
    await expect(
      database.query.transactions.findFirst({ where: eq(transactions.id, user.cardId) }),
    ).resolves.toBeUndefined();
  });

  it("reports snapshot failures after collection", async () => {
    const user = await prepare("receipt");
    const failure = new Error("redis failure");
    const hset = vi.spyOn(redis, "hset").mockRejectedValue(failure);
    onTestFinished(() => hset.mockRestore());

    await expect(purchase(user, 5000, "created").then(({ status }) => status)).resolves.toBe(200);

    const [collection] = await collected(user.cardId);
    await vi.waitFor(() =>
      expect(captureException).toHaveBeenCalledWith(failure, {
        level: "warning",
        tags: { chainId: collection?.chainId },
      }),
    );
  });

  async function prepare(name: string, mode = 0) {
    const signer = privateKeyToAccount(generatePrivateKey());
    const address = deriveAddress(exaAccountFactoryAddress, { x: padHex(signer.address), y: zeroHash });
    const user = {
      account: address,
      authorizedAt: new Date().toISOString(),
      cardId: `${name}-${address}`,
      signer,
      user: `${name}-${address}`,
    };
    const create = {
      address: exaAccountFactoryAddress,
      abi: exaAccountFactoryAbi,
      functionName: "createAccount",
      args: [0n, [{ x: hexToBigInt(signer.address), y: 0n }]],
    } as const;
    const mint = {
      address: usdcAddress,
      abi: mockERC20Abi,
      functionName: "mint",
      args: [address, 100_000_000n],
    } as const;
    const poke = { address, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] } as const;
    await Promise.all([
      keeper.exaSend({ name: "create account", op: "exa.account" }, create),
      remoteKeeper.exaSend(
        { name: "allow", op: "exa.firewall" },
        {
          address: await remoteKeeper
            .readContract({
              address: parse(Address, chains.get(remote.id)?.exaPreviewer),
              abi: exaPreviewerAbi,
              functionName: "discover",
              args: [[]],
            })
            .then(({ firewall }) => firewall),
          abi: firewallAbi,
          functionName: "allow",
          args: [address, true],
        },
      ),
    ]);
    await Promise.all([
      keeper.exaSend({ name: "mint usdc", op: "tx.mint" }, mint),
      remoteKeeper.exaSend({ name: "create account", op: "exa.account" }, create),
    ]);
    await Promise.all([
      keeper.exaSend({ name: "poke", op: "exa.poke" }, poke),
      remoteKeeper.exaSend({ name: "mint usdc", op: "tx.mint" }, mint),
    ]);
    await remoteKeeper.exaSend({ name: "poke", op: "exa.poke" }, poke);
    await database.insert(credentials).values([
      {
        id: address,
        publicKey: new Uint8Array(),
        account: address,
        factory: exaAccountFactoryAddress,
        pandaId: user.user,
      },
    ]);
    await database
      .insert(cards)
      .values([{ id: user.cardId, credentialId: address, tenant: "OP", lastFour: "3000", mode }]);
    onTestFinished(() => redis.del(`mutex:card:{${address}}`).then(() => undefined));
    return user;
  }

  async function reserve(user: Awaited<ReturnType<typeof prepare>>) {
    const signer = createWalletClient({ chain, transport: http(), account: user.signer });
    await anvilClient.setBalance({ address: user.signer.address, value: 10n ** 24n });
    await keeper.exaSend(
      { name: "mint usdc", op: "tx.mint" },
      { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [user.account, 50_000_000n] },
    );
    await keeper.exaSend(
      { name: "poke", op: "exa.poke" },
      { address: user.account, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] },
    );
    await anvilClient.waitForTransactionReceipt({
      hash: await signer.writeContract({
        address: user.account,
        abi: [...exaPluginAbi, ...upgradeableModularAccountAbi],
        functionName: "execute",
        args: [
          user.account,
          0n,
          encodeFunctionData({
            abi: exaPluginAbi,
            functionName: "propose",
            args: [
              marketUSDCAddress,
              100_000_000n,
              ProposalType.Withdraw,
              encodeAbiParameters([{ type: "address" }], [user.signer.address]),
            ],
          }),
        ],
      }),
    });
    await recall(user);
  }

  function recall({ account: address, user }: { account: Address; user: string }) {
    return Promise.all([remember(redis, user, address, chain.id), remember(redis, user, address, remote.id)]);
  }

  async function collectorsBalance() {
    const values = await Promise.all(
      [chain.id, remote.id].map(async (id) =>
        clients.get(id)?.readContract({
          address: usdcAddress,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [Panda.collectors(id)[0]],
        }),
      ),
    );
    return values.reduce<bigint>((total, value = 0n) => total + value, 0n);
  }

  async function collected(cardId: string) {
    const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, cardId) });
    const { bodies } = parse(Bodies, transaction?.payload);
    return Promise.all(
      bodies.map(async ({ chainId, collected: recorded }, index) => {
        const hash = transaction?.hashes[index] as Hex;
        const client = clients.get(chainId);
        return {
          amount:
            hash === zeroHash || !client
              ? 0n
              : usdcToAddress(
                  await client.waitForTransactionReceipt({ hash, confirmations: 0 }),
                  Panda.collectors(chainId)[0],
                ),
          chainId,
          recorded: recorded === undefined ? undefined : BigInt(recorded),
        };
      }),
    );
  }
});

type Sequence =
  | ["completed" | "created" | "updated", ("reverted" | "unsent")?]
  | ["drain" | "fund" | "lose" | "refill"];

const Bodies = object({
  bodies: array(looseObject({ chainId: number(), collected: optional(string()) })),
});

describe("card notification", () => {
  beforeAll(async () => {
    await database.update(credentials).set({ pandaId: "cred" }).where(eq(credentials.id, "cred"));
  });

  it("returns ok with known user", async () => {
    const events = await listen(account);
    const response = await appClient.index.$post({
      header: { signature: "panda-signature" },
      json: {
        resource: "card",
        action: "notification",
        id: "webhook-id",
        body: {
          id: "notification-id",
          card: { id: "card", userId: "cred" },
          tokenWallet: "Apple",
          reasonCode: "PROVISIONING_DECLINED",
          decisionReason: { code: "WALLET_PROVIDER_RISK_THRESHOLD_EXCEEDED", description: "declined" },
        },
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(setUser).toHaveBeenCalledWith({ id: account });
    await flush();
    expect(events).not.toHaveBeenCalled();
  });

  it("returns ok with null userId", async () => {
    const response = await appClient.index.$post({
      header: { signature: "panda-signature" },
      json: {
        resource: "card",
        action: "notification",
        id: "webhook-id",
        body: {
          id: "notification-id",
          card: { id: "card", userId: null },
          tokenWallet: "Apple",
          reasonCode: "PROVISIONING_DECLINED",
          decisionReason: { code: "WALLET_PROVIDER_RISK_THRESHOLD_EXCEEDED", description: "declined" },
        },
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(setUser).not.toHaveBeenCalled();
  });

  it("returns ok with unknown userId", async () => {
    const response = await appClient.index.$post({
      header: { signature: "panda-signature" },
      json: {
        resource: "card",
        action: "notification",
        id: "webhook-id",
        body: {
          id: "notification-id",
          card: { id: "card", userId: "unknown" },
          tokenWallet: "Apple",
          reasonCode: "PROVISIONING_DECLINED",
          decisionReason: { code: "WALLET_PROVIDER_RISK_THRESHOLD_EXCEEDED", description: "declined" },
        },
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(setUser).not.toHaveBeenCalled();
  });

  it("returns ok without decisionReason", async () => {
    const response = await appClient.index.$post({
      header: { signature: "panda-signature" },
      json: {
        resource: "card",
        action: "notification",
        id: "webhook-id",
        body: {
          id: "notification-id",
          card: { id: "card", userId: "cred" },
          tokenWallet: "Apple",
          reasonCode: "PROVISIONING_DECLINED",
        },
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
  });
});

describe("card updated", () => {
  it("deletes canceled card", async () => {
    const events = await listen(account);
    const id = crypto.randomUUID();
    await database.insert(cards).values([{ id, credentialId: "cred", tenant: "OP", lastFour: "7392" }]);

    const response = await appClient.index.$post({
      ...cardUpdated,
      json: {
        ...cardUpdated.json,
        id,
        body: { ...cardUpdated.json.body, id, status: "canceled", tokenWallets: ["Apple"], userId: "cred" },
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    await expect(
      database.query.cards.findFirst({ columns: { status: true }, where: eq(cards.id, id) }),
    ).resolves.toStrictEqual({ status: "DELETED" });
    expect(segment.track).toHaveBeenCalledExactlyOnceWith({
      userId: account,
      event: "CardDeleted",
      properties: { cardId: id, source: null },
    });
    expect(hookQueue.enqueue).toHaveBeenCalledExactlyOnceWith({ account, tenant: "OP" }, id);
    expect(captureException).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("card"));
  });

  it("skips tracking already deleted card", async () => {
    const id = crypto.randomUUID();
    await database
      .insert(cards)
      .values([{ id, credentialId: "cred", tenant: "OP", lastFour: "7392", status: "DELETED" }]);

    const response = await appClient.index.$post({
      ...cardUpdated,
      json: {
        ...cardUpdated.json,
        id,
        body: { ...cardUpdated.json.body, id, status: "canceled", tokenWallets: ["Apple"], userId: "cred" },
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    await expect(
      database.query.cards.findFirst({ columns: { status: true }, where: eq(cards.id, id) }),
    ).resolves.toStrictEqual({ status: "DELETED" });
    expect(segment.track).not.toHaveBeenCalled();
    expect(hookQueue.enqueue).toHaveBeenCalledExactlyOnceWith({ account, tenant: "OP" }, id);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("ignores unknown canceled card", async () => {
    const id = crypto.randomUUID();

    const response = await appClient.index.$post({
      ...cardUpdated,
      json: {
        ...cardUpdated.json,
        id,
        body: { ...cardUpdated.json.body, id, status: "canceled", tokenWallets: ["Apple"], userId: "cred" },
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    await expect(database.query.cards.findFirst({ where: eq(cards.id, id) })).resolves.toBeUndefined();
    expect(segment.track).not.toHaveBeenCalled();
    expect(hookQueue.enqueue).toHaveBeenCalledExactlyOnceWith({ account, tenant: "OP" }, id);
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each(["active", "locked", "notActivated"] as const)("keeps card status when %s", async (status) => {
    const id = crypto.randomUUID();
    await database.insert(cards).values([{ id, credentialId: "cred", tenant: "OP", lastFour: "7392" }]);

    const response = await appClient.index.$post({
      ...cardUpdated,
      json: {
        ...cardUpdated.json,
        id,
        body: { ...cardUpdated.json.body, id, status, tokenWallets: ["Apple"], userId: "cred" },
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    await expect(
      database.query.cards.findFirst({ columns: { status: true }, where: eq(cards.id, id) }),
    ).resolves.toStrictEqual({ status: "ACTIVE" });
    expect(segment.track).not.toHaveBeenCalled();
    expect(hookQueue.enqueue).toHaveBeenCalledExactlyOnceWith({ account, tenant: "OP" }, id);
    expect(captureException).not.toHaveBeenCalled();
  });
});

describe("dispute", () => {
  it("returns ok", async () => {
    const response = await appClient.index.$post({
      header: { signature: "panda-signature" },
      json: {
        resource: "dispute",
        action: "created",
        body: { id: "dispute-id", status: "pending", transactionId: "tx-id" },
        id: "webhook-id",
      },
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
  });
});

describe("payment routes", () => {
  beforeAll(async () => {
    await database.update(credentials).set({ pandaId: "cred" }).where(eq(credentials.id, "cred"));
  });

  it("returns ok on microDeposit", async () => {
    const response = await appClient.index.$post({
      header: { signature: "panda-signature" },
      json: { resource: "microDeposit", action: "created", body: { id: "route-id" }, id: "webhook-id" },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(sendPushNotificationMock).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each(["created", "updated"])("publishes a ramp event when a route is %s", async (action) => {
    const events = await listen(account);
    const response = await appClient.index.$post({
      header: { signature: "panda-signature" },
      json: {
        resource: "paymentRoute",
        action,
        body: { ...activeRoute("route-id", "hook-pa-7"), userId: "cred" },
        id: "webhook-id",
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("ramp"));
    expect(sendPushNotificationMock).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("refreshes the company ramps when its route changes", async () => {
    const events = await listen(account);
    const program = vi.spyOn(panda, "program").mockReturnValue(panda);
    const getCompany = vi.spyOn(panda, "getCompany").mockResolvedValue({
      address: { line1: "1 Main St", city: "Springfield", region: "IL", postalCode: "62701", countryCode: "US" },
      externalId: "cred",
      name: "Company",
    });
    const response = await appClient.index.$post({
      header: { signature: "panda-signature" },
      json: {
        resource: "paymentRoute",
        action: "updated",
        body: { id: "route-id", userId: null, companyId: "company", status: "deactivated" },
        id: "webhook-id",
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(program).toHaveBeenCalledExactlyOnceWith("BASE");
    expect(getCompany).toHaveBeenCalledExactlyOnceWith("company");
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("ramp"));
    expect(captureException).not.toHaveBeenCalled();
  });

  it("refreshes the ramps of a company without a panda customer", async () => {
    const companyAccount = deriveAddress(exaAccountFactoryAddress, { x: padHex("0x5e7"), y: zeroHash });
    await database.insert(credentials).values({
      id: "route-company",
      publicKey: new Uint8Array(),
      account: companyAccount,
      factory: exaAccountFactoryAddress,
    });
    vi.spyOn(panda, "program").mockReturnValue(panda);
    vi.spyOn(panda, "getCompany").mockResolvedValue({
      address: { line1: "1 Main St", city: "Springfield", region: "IL", postalCode: "62701", countryCode: "US" },
      externalId: "route-company",
      name: "Company",
    });
    const events = await listen(companyAccount);
    const getPaymentAccounts = vi.spyOn(panda, "getPaymentAccounts");
    const response = await appClient.index.$post({
      header: { signature: "panda-signature" },
      json: {
        resource: "paymentRoute",
        action: "updated",
        body: { ...activeRoute("route-id", "hook-pa-7"), userId: null, companyId: "company" },
        id: "webhook-id",
      },
    });

    expect(response.status).toBe(200);
    expect(getPaymentAccounts).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("ramp"));
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["an unknown user", { userId: "unknown" }],
    ["no user or company", {}],
  ])("ignores a route change for %s", async (_, body) => {
    const getCompany = vi.spyOn(panda, "getCompany");
    const response = await appClient.index.$post({
      header: { signature: "panda-signature" },
      json: { resource: "paymentRoute", action: "updated", body: { id: "route-id", ...body }, id: "webhook-id" },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(getCompany).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });
});

describe("transfer", () => {
  const companyAddress = {
    line1: "1 Main St",
    city: "Springfield",
    region: "IL",
    postalCode: "62701",
    countryCode: "US",
  };
  const transferAccount = deriveAddress(exaAccountFactoryAddress, { x: padHex("0x7a7"), y: zeroHash });
  const onramp = {
    header: { signature: "panda-signature" },
    json: {
      resource: "transactionTransfer",
      action: "created",
      id: "transfer-webhook",
      body: {
        id: "transfer-onramp",
        transfer: {
          userId: "transfer-user",
          source: { amount: "100.00", currency: "usd" },
          destination: { amount: "99.50", currency: "usdc" },
          status: "processing",
        },
      },
    },
  } as const;
  const offramp = {
    ...onramp,
    json: {
      ...onramp.json,
      body: {
        id: "transfer-offramp",
        transfer: {
          userId: "transfer-user",
          source: { amount: "50.00", currency: "usdc" },
          destination: { amount: "49.75", currency: "usd" },
          status: "processing",
        },
      },
    },
  } as const;

  const payoutBody = {
    id: "payout",
    transfer: {
      ...offramp.json.body.transfer,
      destination: {
        ...offramp.json.body.transfer.destination,
        address: { type: "paymentAccount", id: "transfer-account" },
      },
    },
  } as const;

  beforeAll(async () => {
    await database.insert(credentials).values({
      id: "transfer-cred",
      publicKey: new Uint8Array(),
      account: transferAccount,
      factory: exaAccountFactoryAddress,
      pandaId: "transfer-user",
      source: "transfer-source",
    });
  });

  beforeEach(() => {
    sardine.customer.mockClear();
    segment.track.mockClear();
  });

  it("notifies received onramp funds", async () => {
    const response = await appClient.index.$post(onramp);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
      userId: transferAccount,
      headings: t("Funds received"),
      contents: t("We received your {{amount}} {{asset}} transfer.", { amount: f("100.00"), asset: "USD" }),
      idempotencyKey: v5("https://exact.ly/panda-transfer/transfer-onramp/created", v5.URL),
      topic: "panda-transfer/transfer-onramp",
    });
    expect(setUser).toHaveBeenCalledWith({ id: transferAccount });
    expect(sardine.customer).not.toHaveBeenCalled();
    expect(segment.track).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("notifies offramp in progress", async () => {
    const response = await appClient.index.$post(offramp);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
      userId: transferAccount,
      headings: t("Withdrawal in progress"),
      contents: t("Your funds are on the way to your bank"),
      idempotencyKey: v5("https://exact.ly/panda-transfer/transfer-offramp/created", v5.URL),
      topic: "panda-transfer/transfer-offramp",
    });
    expect(setContext).toHaveBeenCalledWith("panda", {
      id: "transfer-webhook",
      resource: "transactionTransfer",
      action: "created",
      body: { id: "transfer-offramp", status: "processing" },
    });
    expect(sardine.customer).not.toHaveBeenCalled();
    expect(segment.track).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("tracks settled onramp", async () => {
    const response = await appClient.index.$post({
      ...onramp,
      json: {
        ...onramp.json,
        action: "completed",
        body: { ...onramp.json.body, transfer: { ...onramp.json.body.transfer, status: "settled" } },
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
      userId: transferAccount,
      headings: t("Deposited funds"),
      contents: t("{{amount}} {{asset}} deposited", { amount: f("99.50"), asset: "USDC" }),
      idempotencyKey: v5("https://exact.ly/panda-transfer/transfer-onramp/completed", v5.URL),
      topic: "panda-transfer/transfer-onramp",
    });
    expect(sardine.customer).toHaveBeenCalledExactlyOnceWith(
      ramp("panda", "onramp", {
        account: transferAccount,
        credentialId: "transfer-cred",
        id: "transfer-onramp",
        usdc: 99.5,
        fiat: { amount: 100, currency: "usd" },
      }),
    );
    expect(segment.track).toHaveBeenCalledExactlyOnceWith({
      userId: transferAccount,
      messageId: "transfer-onramp",
      event: "Onramp",
      properties: { currency: "usd", amount: 100, provider: "panda", source: "transfer-source", usdcAmount: 99.5 },
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("tracks settled offramp", async () => {
    const response = await appClient.index.$post({
      ...offramp,
      json: {
        ...offramp.json,
        action: "completed",
        body: { ...offramp.json.body, transfer: { ...offramp.json.body.transfer, status: "settled" } },
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
      userId: transferAccount,
      headings: t("Withdraw completed"),
      contents: t("{{amount}} {{asset}} withdrawn", { amount: f("49.75"), asset: "USD" }),
      idempotencyKey: v5("https://exact.ly/panda-transfer/transfer-offramp/completed", v5.URL),
      topic: "panda-transfer/transfer-offramp",
    });
    expect(sardine.customer).toHaveBeenCalledExactlyOnceWith(
      ramp("panda", "offramp", {
        account: transferAccount,
        credentialId: "transfer-cred",
        id: "transfer-offramp",
        usdc: 50,
        fiat: { amount: 49.75, currency: "usd" },
      }),
    );
    expect(segment.track).toHaveBeenCalledExactlyOnceWith({
      userId: transferAccount,
      messageId: "transfer-offramp",
      event: "Offramp",
      properties: { currency: "usd", amount: 49.75, provider: "panda", source: "transfer-source", usdcAmount: 50 },
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("captures push and sardine failures", async () => {
    const pushError = new Error("push");
    const sardineError = new Error("sardine");
    sendPushNotificationMock.mockRejectedValueOnce(pushError);
    sardine.customer.mockRejectedValueOnce(sardineError);
    const response = await appClient.index.$post({
      ...onramp,
      json: {
        ...onramp.json,
        action: "completed",
        body: { ...onramp.json.body, transfer: { ...onramp.json.body.transfer, status: "settled" } },
      },
    });

    expect(response.status).toBe(200);
    await vi.waitFor(() => {
      expect(captureException).toHaveBeenCalledWith(pushError, { level: "error" });
      expect(captureException).toHaveBeenCalledWith(sardineError, { level: "error" });
    });
  });

  it.each([
    ["updated", "processing", "99.50"],
    ["completed", "refunded", "99.50"],
    ["completed", "settled", undefined],
  ] as const)("skips %s %s transfer with amount %s", async (action, status, amount) => {
    const response = await appClient.index.$post({
      ...onramp,
      json: {
        ...onramp.json,
        action,
        body: {
          ...onramp.json.body,
          transfer: { ...onramp.json.body.transfer, status, destination: { amount, currency: "usdc" } },
        },
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(sendPushNotificationMock).not.toHaveBeenCalled();
    expect(sardine.customer).not.toHaveBeenCalled();
    expect(segment.track).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("ignores transfers without a customer", async () => {
    const { userId: _, ...transfer } = onramp.json.body.transfer;
    const response = await appClient.index.$post({
      ...onramp,
      json: { ...onramp.json, body: { ...onramp.json.body, transfer } },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(sendPushNotificationMock).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("notifies company transfers", async () => {
    const program = vi.spyOn(panda, "program").mockReturnValue(panda);
    const getCompany = vi
      .spyOn(panda, "getCompany")
      .mockResolvedValue({ address: companyAddress, externalId: "transfer-cred", name: "Company" });
    const { transfer } = onramp.json.body;
    const response = await appClient.index.$post({
      ...onramp,
      json: {
        ...onramp.json,
        body: {
          ...onramp.json.body,
          transfer: {
            ...transfer,
            userId: null,
            companyId: "company",
            destination: { ...transfer.destination, amount: null },
          },
        },
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(program).toHaveBeenCalledExactlyOnceWith("BASE");
    expect(getCompany).toHaveBeenCalledExactlyOnceWith("company");
    expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
      userId: transferAccount,
      headings: t("Funds received"),
      contents: t("We received your {{amount}} {{asset}} transfer.", { amount: f("100.00"), asset: "USD" }),
      idempotencyKey: v5("https://exact.ly/panda-transfer/transfer-onramp/created", v5.URL),
      topic: "panda-transfer/transfer-onramp",
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("skips the company application for a company payout", async () => {
    await database.insert(credentials).values({
      id: "transfer-business",
      publicKey: new Uint8Array(),
      account: deriveAddress(exaAccountFactoryAddress, { x: padHex("0xb5"), y: zeroHash }),
      factory: exaAccountFactoryAddress,
      salt: business,
    });
    vi.spyOn(panda, "program").mockReturnValue(panda);
    vi.spyOn(panda, "getCompany").mockResolvedValue({
      address: companyAddress,
      externalId: "transfer-business",
      name: "Company",
    });
    const getCompanyApplication = vi.spyOn(panda, "getCompanyApplication");
    const response = await appClient.index.$post({
      ...offramp,
      json: {
        ...offramp.json,
        action: "completed",
        body: {
          ...payoutBody,
          id: "business-payout",
          transfer: {
            ...payoutBody.transfer,
            userId: null,
            companyId: "company",
            status: "settled",
            destination: {
              ...payoutBody.transfer.destination,
              address: { type: "paymentAccount", id: "business-account" },
            },
          },
        },
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(getCompanyApplication).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("ignores company transfers without an external id", async () => {
    vi.spyOn(panda, "program").mockReturnValue(panda);
    vi.spyOn(panda, "getCompany").mockResolvedValue({ address: companyAddress, externalId: null, name: "Company" });
    const { userId: _, ...transfer } = onramp.json.body.transfer;
    const response = await appClient.index.$post({
      ...onramp,
      json: { ...onramp.json, body: { ...onramp.json.body, transfer: { ...transfer, companyId: "company" } } },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(sendPushNotificationMock).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("ignores transfers without a user or company", async () => {
    const getCompany = vi.spyOn(panda, "getCompany");
    const { userId: _, ...transfer } = onramp.json.body.transfer;
    const response = await appClient.index.$post({
      ...onramp,
      json: { ...onramp.json, body: { ...onramp.json.body, transfer } },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(getCompany).not.toHaveBeenCalled();
    expect(sendPushNotificationMock).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("fails with unknown user", async () => {
    const response = await appClient.index.$post({
      ...onramp,
      json: {
        ...onramp.json,
        body: { ...onramp.json.body, transfer: { ...onramp.json.body.transfer, userId: "unknown" } },
      },
    });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toStrictEqual({ code: "user not found" });
    expect(sendPushNotificationMock).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("traces every webhook of a ramp in one trace", async () => {
    const spans: ReturnType<typeof spanToJSON>[] = [];
    const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
    onTestFinished(() => off?.());
    const settled = (body: typeof offramp.json.body | typeof onramp.json.body) => ({
      ...onramp.json,
      action: "completed",
      body: { ...body, transfer: { ...body.transfer, status: "settled" } },
    });

    const responses = await Promise.all(
      [onramp.json, settled(onramp.json.body), offramp.json, settled(offramp.json.body)].map((json) =>
        appClient.index.$post({ ...onramp, json: json as never }),
      ),
    );

    expect(responses.map(({ status }) => status)).toStrictEqual([200, 200, 200, 200]);
    expect(
      spans
        .filter(({ attributes }) => String(attributes["sentry.op"]).startsWith("panda.transfer."))
        .map(({ attributes, name, status, trace_id: trace }) => ({
          description: name,
          op: attributes["sentry.op"],
          status: attributes["sentry.status.message"] ?? status,
          trace,
          data: attributes["ramp.id"],
        }))
        .toSorted((a, b) => String(a.data).localeCompare(String(b.data)) || String(a.op).localeCompare(String(b.op))),
    ).toStrictEqual(
      [
        ["transfer-offramp", "processing"],
        ["transfer-offramp", "settled"],
        ["transfer-onramp", "processing"],
        ["transfer-onramp", "settled"],
      ].map(([id = "", status]) => ({
        description: `panda.transfer.${status}`,
        op: `panda.transfer.${status}`,
        status: "ok",
        trace: keccak256(toBytes(id)).slice(2, 34),
        data: id,
      })),
    );
    expect(captureException).not.toHaveBeenCalled();
  });
});

describe("concurrency", () => {
  let owner2: WalletClient<ReturnType<typeof http>, typeof chain, ReturnType<typeof privateKeyToAccount>>;
  let account2: Address;

  beforeEach(async () => {
    owner2 = createWalletClient({ chain, transport: http(), account: privateKeyToAccount(generatePrivateKey()) });
    account2 = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner2.account.address), y: zeroHash });
    await database.transaction(async (tx) => {
      await tx
        .insert(credentials)
        .values([{ id: account2, publicKey: new Uint8Array(), account: account2, factory: exaAccountFactoryAddress }]);
      await tx
        .insert(cards)
        .values([{ id: `${account2}-card`, credentialId: account2, tenant: "OP", lastFour: "1234", mode: 0 }]);
    });
  });

  describe("authorizations", () => {
    beforeEach(collateralize);

    it("handles concurrent authorizations", async () => {
      const cardId = `${account2}-card`;
      const spends = await Promise.all([
        appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: { ...authorization.json.body.spend, amount: 5000, cardId },
            },
          },
        }),
        appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              id: `${cardId}-2`,
              spend: { ...authorization.json.body.spend, amount: 4000, cardId },
            },
          },
        }),
      ]);
      const collect = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, amount: 5000, cardId },
          },
        },
      });

      expect(spends.map(({ status }) => status).toSorted()).toStrictEqual([200, 554]);
      expect(collect.status).toBe(200);
    });

    it("releases mutex when authorization is declined", async () => {
      const events = await listen(account2);
      const cardId = `${account2}-card`;
      const spendAuthorization = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, amount: 800, cardId },
          },
        },
      });

      const collectSpendAuthorization = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, amount: 800, cardId, status: "declined" },
          },
        },
      });
      await expect(held(account2)).resolves.toBe(false);
      expect(spendAuthorization.status).toBe(200);
      expect(collectSpendAuthorization.status).toBe(200);
      await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("card"));
    });

    it("releases mutex when authorization is declined without the authorized mode", async () => {
      const cardId = `${account2}-card`;
      const spend = { ...authorization.json.body.spend, amount: 800, cardId };
      const requested = await appClient.index.$post({
        ...authorization,
        json: { ...authorization.json, body: { ...authorization.json.body, id: cardId, spend } },
      });
      vi.spyOn(redis, "get").mockRejectedValueOnce(new Error("redis down"));

      const declined = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: { ...authorization.json.body, id: cardId, spend: { ...spend, status: "declined" } },
        },
      });

      expect(requested.status).toBe(200);
      expect(declined.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("keeps mutex when another transaction is declined", async () => {
      const cardId = `${account2}-card`;
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });
      const declined = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-other-declined`,
          action: "created",
          body: {
            ...authorization.json.body,
            id: `${cardId}-other`,
            spend: { ...authorization.json.body.spend, cardId, status: "declined" },
          },
        },
      });

      expect(spend.status).toBe(200);
      expect(declined.status).toBe(200);
      await expect(held(account2)).resolves.toBe(true);

      const collect = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });

      expect(collect.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("releases mutex after a zero amount authorization", async () => {
      const cardId = `${account2}-card`;
      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, amount: 0, cardId },
          },
        },
      });

      expect(response.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("keeps mutex when another transaction is collected", async () => {
      const cardId = `${account2}-card`;
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });
      const other = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-other-created`,
          action: "created",
          body: {
            ...authorization.json.body,
            id: `${cardId}-other`,
            spend: { ...authorization.json.body.spend, amount: 100, authorizedAmount: 100, cardId },
          },
        },
      });

      const transaction = await database.query.transactions.findFirst({
        where: eq(transactions.id, `${cardId}-other`),
      });

      expect(spend.status).toBe(200);
      expect(other.status).toBe(200);
      expect(transaction?.hashes).toHaveLength(1);
      await expect(held(account2)).resolves.toBe(true);

      const collect = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });

      expect(collect.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("releases mutex after an authorization without transaction id", async () => {
      const cardId = `${account2}-card`;
      const { id, ...body } = authorization.json.body;
      const response = await appClient.index.$post({
        ...authorization,
        json: { ...authorization.json, body: { ...body, spend: { ...body.spend, cardId } } },
      });

      expect(response.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("releases mutex after a forced capture", async () => {
      const cardId = `${account2}-card`;
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });

      expect(spend.status).toBe(200);
      await expect(held(account2)).resolves.toBe(true);

      const { authorizedAmount, ...completed } = authorization.json.body.spend;
      const capture = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "completed",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...completed,
              authorizedAt: new Date().toISOString(),
              postedAt: new Date().toISOString(),
              cardId,
              status: "completed",
            },
          },
        },
      });

      expect(capture.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("keeps mutex when its collection fails", async () => {
      const cardId = `${account2}-card`;
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });
      const created = {
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      } as const;
      vi.spyOn(Panda, "signIssuerOp").mockRejectedValueOnce(new Error("sign failed"));
      const failed = await appClient.index.$post(created);

      expect(spend.status).toBe(200);
      expect(failed.status).not.toBe(200);
      await expect(held(account2)).resolves.toBe(true);

      const collect = await appClient.index.$post({ ...created, json: { ...created.json, id: `${cardId}-retried` } });

      expect(collect.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("collects a hold taken by another process", async () => {
      const cardId = `${account2}-card`;
      const peer = redis.duplicate();
      onTestFinished(() => peer.disconnect());
      await Panda.acquireMutex(peer, account2, cardId);
      const collect = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });

      expect(collect.status).toBe(200);
      await expect(collect.json()).resolves.toStrictEqual({ code: "ok" });
      await expect(
        database.query.transactions.findFirst({ columns: { hashes: true }, where: eq(transactions.id, cardId) }),
      ).resolves.toStrictEqual({ hashes: [expect.stringMatching(/^0x[\da-f]{64}$/)] });
      await expect(held(account2)).resolves.toBe(false);

      const next = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-next-requested`,
          body: {
            ...authorization.json.body,
            id: `${cardId}-next`,
            spend: { ...authorization.json.body.spend, amount: 800, cardId },
          },
        },
      });

      expect(next.status).toBe(200);
      await expect(next.json()).resolves.toStrictEqual({ code: "ok" });
      await expect(held(account2)).resolves.toBe(true);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("authorizes after another process settles the hold", async () => {
      const cardId = `${account2}-card`;
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });
      const peer = redis.duplicate();
      onTestFinished(() => peer.disconnect());
      const claim = await Panda.claimMutex(
        peer,
        account2,
        cardId,
        `${cardId}-created`,
        () => true,
        () => Promise.resolve(false),
      );

      expect(spend.status).toBe(200);
      await expect(spend.json()).resolves.toStrictEqual({ code: "ok" });
      await expect(claim?.settle(true)).resolves.toBe(false);

      const next = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-next-requested`,
          body: {
            ...authorization.json.body,
            id: `${cardId}-next`,
            spend: { ...authorization.json.body.spend, cardId },
          },
        },
      });

      expect(next.status).toBe(200);
      await expect(next.json()).resolves.toStrictEqual({ code: "ok" });
      await expect(held(account2)).resolves.toBe(true);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("expires a hold that is never settled", async () => {
      const cardId = `${account2}-card`;
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });

      expect(spend.status).toBe(200);
      await expect(redis.pttl(`mutex:card:{${account2}}`)).resolves.toBeGreaterThan(0); // cspell:ignore pttl
      expect(captureException).not.toHaveBeenCalled();
    });

    it("renews the hold expiry when it is claimed", async () => {
      const cardId = `${account2}-card`;
      await Panda.acquireMutex(redis, account2, cardId);
      const sent = `card:{${account2}}:${await redis.get(`mutex:card:{${account2}}`)}:sent`;
      await redis.multi().sadd(sent, `${cardId}-updated`).pexpire(sent, 1000).exec();
      await redis.pexpire(`mutex:card:{${account2}}`, 1000); // cspell:ignore pexpire
      const claim = await Panda.claimMutex(
        redis,
        account2,
        cardId,
        `${cardId}-created`,
        () => true,
        () => Promise.resolve(false),
      );

      expect(claim).toBeDefined();
      await expect(redis.pttl(`mutex:card:{${account2}}`)).resolves.toBeGreaterThan(1000);
      await expect(redis.pttl(sent)).resolves.toBeGreaterThan(1000);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("releases its hold when redis answers the acquire late", async () => {
      const cardId = `${account2}-card`;
      const set = redis.set.bind(redis);
      vi.spyOn(redis, "set").mockImplementationOnce(async (...args: Parameters<typeof set>) => {
        await set(...args);
        throw new Error("Command timed out");
      });

      await expect(Panda.acquireMutex(redis, account2, cardId)).rejects.toThrow("Command timed out");
      await vi.waitUntil(async () => !(await held(account2)));
      expect(captureException).not.toHaveBeenCalled();
    });

    it("releases its hold when the decline check fails after the acquire", async () => {
      const cardId = `${account2}-card`;
      const exists = redis.exists.bind(redis);
      vi.spyOn(redis, "exists")
        .mockImplementationOnce((...args: Parameters<typeof exists>) => exists(...args))
        .mockRejectedValueOnce(new Error("Command timed out"));

      await expect(Panda.acquireMutex(redis, account2, cardId)).rejects.toThrow("Command timed out");
      await expect(held(account2)).resolves.toBe(false);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("keeps a hold its collection claims while its authorization is declined", async () => {
      const cardId = `${account2}-card`;
      const exists = redis.exists.bind(redis);
      let claim: Awaited<ReturnType<typeof Panda.claimMutex>>;
      vi.spyOn(redis, "exists")
        .mockImplementationOnce(async (keys) => exists(keys))
        .mockImplementationOnce(async (keys) => {
          claim = await Panda.claimMutex(
            redis,
            account2,
            cardId,
            `${cardId}-created`,
            () => true,
            () => Promise.resolve(false),
          );
          await redis.set(`card:{${cardId}}:declined`, 1);
          return exists(keys);
        });

      await expect(Panda.acquireMutex(redis, account2, cardId)).rejects.toThrow(Panda.E_DECLINED);
      expect(claim).toBeDefined();
      await expect(held(account2)).resolves.toBe(true);
      await expect(claim?.settle(false)).resolves.toBe(false);
      await expect(held(account2)).resolves.toBe(false);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("keeps a hold its collection claims while its decline check fails", async () => {
      const cardId = `${account2}-card`;
      const error = new Error("Command timed out");
      const exists = redis.exists.bind(redis);
      let claim: Awaited<ReturnType<typeof Panda.claimMutex>>;
      vi.spyOn(redis, "exists")
        .mockImplementationOnce(async (keys) => exists(keys))
        .mockImplementationOnce(async () => {
          claim = await Panda.claimMutex(
            redis,
            account2,
            cardId,
            `${cardId}-created`,
            () => true,
            () => Promise.resolve(false),
          );
          throw error;
        });

      await expect(Panda.acquireMutex(redis, account2, cardId)).rejects.toThrow(error);
      expect(claim).toBeDefined();
      await expect(held(account2)).resolves.toBe(true);
      await expect(claim?.settle(false)).resolves.toBe(false);
      await expect(held(account2)).resolves.toBe(false);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("keeps a hold its collection claims while its acquire times out", async () => {
      const cardId = `${account2}-card`;
      const set = redis.set.bind(redis);
      let claim: Awaited<ReturnType<typeof Panda.claimMutex>>;
      vi.spyOn(redis, "set").mockImplementationOnce(async (...args: Parameters<typeof set>) => {
        await set(...args);
        claim = await Panda.claimMutex(
          redis,
          account2,
          cardId,
          `${cardId}-created`,
          () => true,
          () => Promise.resolve(false),
        );
        return null;
      });

      await expect(Panda.acquireMutex(redis, account2, cardId, undefined, 300)).rejects.toThrow(TimeoutError);
      const identifier = await redis.get(`mutex:card:{${account2}}`);
      await vi.waitUntil(async () => (await redis.exists(`card:{${account2}}:${identifier}:declined`)) === 1);
      expect(claim).toBeDefined();
      await expect(held(account2)).resolves.toBe(true);
      await expect(claim?.settle(false)).resolves.toBe(false);
      await expect(held(account2)).resolves.toBe(false);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("acquires a free lock when the clock ticks before its first attempt", async () => {
      const cardId = `${account2}-card`;
      let now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now++);

      const release = await Panda.acquireMutex(redis, account2, cardId, undefined, 1);
      vi.mocked(Date.now).mockRestore();
      await expect(held(account2)).resolves.toBe(true);
      await expect(release()).resolves.toBe(false);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("waits the chain delay for a held lock", async () => {
      const release = await Panda.acquireMutex(redis, account2, `${account2}-card`);
      const next = Panda.acquireMutex(redis, account2, `${account2}-next`);
      await new Promise((resolve) => setTimeout(resolve, 300));

      await release();
      const releaseNext = await next;
      await expect(held(account2)).resolves.toBe(true);
      await expect(releaseNext()).resolves.toBe(false);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("releases its own hold when the acquire times out behind it", async () => {
      const cardId = `${account2}-card`;
      const set = redis.set.bind(redis);
      vi.spyOn(redis, "set").mockImplementationOnce(async (...args: Parameters<typeof set>) => {
        await set(...args);
        return null;
      });

      await expect(Panda.acquireMutex(redis, account2, cardId, undefined, 300)).rejects.toThrow(TimeoutError);
      await vi.waitUntil(async () => !(await held(account2)));
      expect(captureException).not.toHaveBeenCalled();
    });

    it("releases its own hold when its decline mark fails after the acquire times out", async () => {
      const cardId = `${account2}-card`;
      const error = new Error("Command timed out");
      const set = redis.set.bind(redis);
      vi.spyOn(redis, "set").mockImplementation(async (...args: Parameters<typeof set>) => {
        if (String(args[0]).endsWith(":declined")) throw error;
        await set(...args);
        return null;
      });

      await expect(Panda.acquireMutex(redis, account2, cardId, undefined, 300)).rejects.toThrow(TimeoutError);
      await vi.waitUntil(async () => !(await held(account2)));
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
    });

    it("answers declined when its decline mark fails after the acquire", async () => {
      const cardId = `${account2}-card`;
      const error = new Error("Command timed out");
      const exists = redis.exists.bind(redis);
      vi.spyOn(redis, "exists")
        .mockImplementationOnce(async (keys) => exists(keys))
        .mockImplementationOnce(async (keys) => {
          await redis.set(`card:{${cardId}}:declined`, 1);
          return exists(keys);
        });
      const set = redis.set.bind(redis);
      vi.spyOn(redis, "set").mockImplementation(((...parameters: Parameters<typeof set>) =>
        String(parameters[0]).startsWith(`card:{${account2}}:`) ? Promise.reject(error) : set(...parameters)) as never);

      await expect(Panda.acquireMutex(redis, account2, cardId)).rejects.toThrow(Panda.E_DECLINED);
      await vi.waitUntil(async () => !(await held(account2)));
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
    });

    it("drops its claim when the hold refresh fails", async () => {
      const cardId = `${account2}-card`;
      await Panda.acquireMutex(redis, account2, cardId);
      vi.spyOn(Mutex.prototype, "tryAcquire").mockRejectedValueOnce(new Error("Command timed out"));

      await expect(
        Panda.claimMutex(
          redis,
          account2,
          cardId,
          `${cardId}-created`,
          () => true,
          () => Promise.resolve(false),
        ),
      ).rejects.toThrow("Command timed out");
      await expect(Panda.declineMutex(redis, account2, cardId)).resolves.toBe(false);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("reads the lock state in the same round trip as its release", async () => {
      const cardId = `${account2}-card`;
      await Panda.acquireMutex(redis, account2, cardId);
      const evaluate = vi.spyOn(redis, "eval");
      const exists = vi.spyOn(redis, "exists");

      await expect(Panda.declineMutex(redis, account2, cardId)).resolves.toBe(false);
      expect(evaluate).toHaveBeenCalledOnce();
      expect(exists).not.toHaveBeenCalled();
      await expect(held(account2)).resolves.toBe(false);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("reports a failed lock read when it has no hold to release", async () => {
      const cardId = `${account2}-card`;
      const error = new Error("Command timed out");
      vi.spyOn(redis, "exists").mockRejectedValueOnce(error);

      await expect(Panda.declineMutex(redis, account2, cardId)).resolves.toBeUndefined();
      await expect(held(account2)).resolves.toBe(false);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "warning" });
    });

    it("drops its claim when the claim registration fails", async () => {
      const cardId = `${account2}-card`;
      await Panda.acquireMutex(redis, account2, cardId);
      const multi = redis.multi.bind(redis);
      vi.spyOn(redis, "multi").mockImplementationOnce(() => {
        const transaction = multi();
        const exec = transaction.exec.bind(transaction);
        vi.spyOn(transaction, "exec").mockImplementationOnce(async () => {
          await exec();
          throw new Error("Command timed out");
        });
        return transaction;
      });

      await expect(
        Panda.claimMutex(
          redis,
          account2,
          cardId,
          `${cardId}-created`,
          () => true,
          () => Promise.resolve(false),
        ),
      ).rejects.toThrow("Command timed out");
      await expect(Panda.declineMutex(redis, account2, cardId)).resolves.toBe(false);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("drops its claim when the hold moves before its refresh", async () => {
      const cardId = `${account2}-card`;
      await Panda.acquireMutex(redis, account2, cardId);
      const identifier = await redis.get(`mutex:card:{${account2}}`);

      await expect(
        Panda.claimMutex(
          redis,
          account2,
          cardId,
          `${cardId}-created`,
          async () => {
            await redis.del(`mutex:card:{${account2}}`);
            await Panda.acquireMutex(redis, account2, `${account2}-other`);
            return true;
          },
          () => Promise.resolve(false),
        ),
      ).resolves.toBeUndefined();
      await expect(
        Promise.all([redis.scard(`card:{${account2}}:${identifier}:claims`), held(account2)]), // cspell:ignore scard
      ).resolves.toStrictEqual([0, true]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("releases a declined hold when its claim refresh fails", async () => {
      const cardId = `${account2}-card`;
      await Panda.acquireMutex(redis, account2, cardId);
      vi.spyOn(Mutex.prototype, "tryAcquire").mockImplementationOnce(async () => {
        await expect(Panda.declineMutex(redis, account2, cardId)).resolves.toBe(true);
        throw new Error("Command timed out");
      });

      await expect(
        Panda.claimMutex(
          redis,
          account2,
          cardId,
          `${cardId}-created`,
          () => true,
          () => Promise.resolve(false),
        ),
      ).rejects.toThrow("Command timed out");
      await expect(held(account2)).resolves.toBe(false);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("keeps the classification past the hold its claim renews", async () => {
      const cardId = `${account2}-card`;
      await Panda.acquireMutex(redis, account2, cardId);
      await Panda.claimMutex(
        redis,
        account2,
        cardId,
        `${cardId}-created`,
        () => true,
        () => Promise.resolve(false),
      );
      const identifier = await redis.get(`mutex:card:{${account2}}`);

      const [hold, classification] = await Promise.all([
        redis.pttl(`mutex:card:{${account2}}`),
        redis.pttl(`card:{${account2}}:${identifier}:incremental`),
      ]);
      expect(classification).toBeGreaterThan(hold);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("classifies an unclassified hold on its claim without reading it back", async () => {
      const cardId = `${account2}-card`;
      await Panda.acquireMutex(redis, account2, cardId, () => Promise.resolve(null));
      const classification = `card:{${account2}}:${await redis.get(`mutex:card:{${account2}}`)}:incremental`;
      const get = vi.spyOn(redis, "get");
      const when = vi.fn<(incremental: boolean) => boolean>(() => true);

      await expect(
        Panda.claimMutex(redis, account2, cardId, `${cardId}-created`, when, () => Promise.resolve(true)),
      ).resolves.toBeDefined();
      expect(when).toHaveBeenCalledExactlyOnceWith(true);
      expect(get.mock.calls.filter(([key]) => key === classification)).toHaveLength(1);
      await expect(redis.get(classification)).resolves.toBe("1");
      expect(captureException).not.toHaveBeenCalled();
    });

    it("keeps the first classification when its claim classifies the hold concurrently", async () => {
      const cardId = `${account2}-card`;
      const { promise, resolve } = Promise.withResolvers<boolean>();
      await Panda.acquireMutex(redis, account2, cardId, () => promise);
      const classification = `card:{${account2}}:${await redis.get(`mutex:card:{${account2}}`)}:incremental`;
      const when = vi.fn<(incremental: boolean) => boolean>(() => true);

      await expect(
        Panda.claimMutex(redis, account2, cardId, `${cardId}-created`, when, async () => {
          resolve(true);
          await vi.waitUntil(async () => (await redis.exists(classification)) === 1);
          return false;
        }),
      ).resolves.toBeDefined();
      expect(when).toHaveBeenCalledExactlyOnceWith(true);
      await expect(redis.get(classification)).resolves.toBe("1");
      expect(captureException).not.toHaveBeenCalled();
    });

    it("releases a declined hold when its claim was sent twice", async () => {
      const cardId = `${account2}-card`;
      await Panda.acquireMutex(redis, account2, cardId);
      const claim = await Panda.claimMutex(
        redis,
        account2,
        cardId,
        `${cardId}-created`,
        () => true,
        () => Promise.resolve(false),
      );
      const claims = `card:{${account2}}:${await redis.get(`mutex:card:{${account2}}`)}:claims`;
      await redis.sadd(claims, ...(await redis.smembers(claims))); // cspell:ignore smembers

      await expect(claim?.settle(false)).resolves.toBe(true);
      await expect(Panda.declineMutex(redis, account2, cardId)).resolves.toBe(false);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("keeps a declined hold when a claim lands while a failed collection settles", async () => {
      const cardId = `${account2}-card`;
      await Panda.acquireMutex(redis, account2, cardId);
      const claim = await Panda.claimMutex(
        redis,
        account2,
        cardId,
        `${cardId}-created`,
        () => true,
        () => Promise.resolve(false),
      );
      await expect(Panda.declineMutex(redis, account2, cardId)).resolves.toBe(true);
      const claims = `card:{${account2}}:${await redis.get(`mutex:card:{${account2}}`)}:claims`;
      const exists = redis.exists.bind(redis);
      vi.spyOn(redis, "exists").mockImplementationOnce(async (keys) => {
        await redis.sadd(claims, "retry");
        return exists(keys);
      });

      await expect(claim?.settle(false)).resolves.toBe(true);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("keeps its claimed hold when an incremental decline skips it", async () => {
      const cardId = `${account2}-card`;
      await Panda.acquireMutex(redis, account2, cardId);
      const claim = await Panda.claimMutex(
        redis,
        account2,
        cardId,
        `${cardId}-created`,
        () => true,
        () => Promise.resolve(false),
      );

      await expect(
        Panda.declineMutex(redis, account2, cardId, {
          lookup: () => Promise.resolve(false),
          when: (incremental) => incremental,
        }),
      ).resolves.toBe(true);
      await expect(claim?.settle(false)).resolves.toBe(true);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("keeps its claimed hold until a decline settles it", async () => {
      const cardId = `${account2}-card`;
      await Panda.acquireMutex(redis, account2, cardId);
      const claim = await Panda.claimMutex(
        redis,
        account2,
        cardId,
        `${cardId}-created`,
        () => true,
        () => Promise.resolve(false),
      );

      await expect(Panda.declineMutex(redis, account2, cardId)).resolves.toBe(true);
      await expect(claim?.settle(false)).resolves.toBe(false);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("records the collection when its sent mark stalls", async () => {
      const cardId = `${account2}-card`;
      const claimMutex = Panda.claimMutex;
      vi.spyOn(Panda, "claimMutex").mockImplementationOnce(async (...args) => {
        const claim = await claimMutex(...args);
        return claim && { ...claim, sent: () => new Promise<never>(() => undefined) };
      });
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });
      const collect = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });

      expect(spend.status).toBe(200);
      await expect(spend.json()).resolves.toStrictEqual({ code: "ok" });
      expect(collect.status).toBe(200);
      await expect(collect.json()).resolves.toStrictEqual({ code: "ok" });
      await expect(
        database.query.transactions.findFirst({ columns: { hashes: true }, where: eq(transactions.id, cardId) }),
      ).resolves.toStrictEqual({ hashes: [expect.stringMatching(/^0x[\da-f]{64}$/)] });
      await expect(held(account2)).resolves.toBe(false);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("reports a failed sent mark and records the collection", async () => {
      const cardId = `${account2}-card`;
      const error = new Error("Command timed out");
      const claimMutex = Panda.claimMutex;
      vi.spyOn(Panda, "claimMutex").mockImplementationOnce(async (...args) => {
        const claim = await claimMutex(...args);
        return claim && { ...claim, sent: () => Promise.reject(error) };
      });
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });
      const collect = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });

      expect(spend.status).toBe(200);
      await expect(spend.json()).resolves.toStrictEqual({ code: "ok" });
      expect(collect.status).toBe(200);
      await expect(collect.json()).resolves.toStrictEqual({ code: "ok" });
      await expect(
        database.query.transactions.findFirst({ columns: { hashes: true }, where: eq(transactions.id, cardId) }),
      ).resolves.toStrictEqual({ hashes: [expect.stringMatching(/^0x[\da-f]{64}$/)] });
      await expect(held(account2)).resolves.toBe(false);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
    });

    it("reports a failed hold settlement and answers the collection", async () => {
      const cardId = `${account2}-card`;
      const error = new Error("Command timed out");
      const claimMutex = Panda.claimMutex;
      vi.spyOn(Panda, "claimMutex").mockImplementationOnce(async (...args) => {
        const claim = await claimMutex(...args);
        return claim && { ...claim, settle: () => Promise.reject(error) };
      });
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });
      const collect = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });

      expect(spend.status).toBe(200);
      await expect(spend.json()).resolves.toStrictEqual({ code: "ok" });
      expect(collect.status).toBe(200);
      await expect(collect.json()).resolves.toStrictEqual({ code: "ok" });
      await expect(
        database.query.transactions.findFirst({ columns: { hashes: true }, where: eq(transactions.id, cardId) }),
      ).resolves.toStrictEqual({ hashes: [expect.stringMatching(/^0x[\da-f]{64}$/)] });
      await expect(held(account2)).resolves.toBe(true);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
    });

    it("rejects the authorization when its hold acquire fails", async () => {
      const cardId = `${account2}-card`;
      vi.spyOn(Panda, "acquireMutex").mockRejectedValueOnce(new Error("Connection is closed."));

      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });

      expect(spend.status).toBe(500);
      expect(segment.track).toHaveBeenCalledWith({
        userId: account2,
        event: "AuthorizationRejected",
        properties: {
          cardId,
          cardMode: 0,
          source: null,
          usdAmount: authorization.json.body.spend.amount / 100,
          declinedReason: "unknown-error",
          merchant: {
            name: authorization.json.body.spend.merchantName,
            category: authorization.json.body.spend.merchantCategory,
            city: authorization.json.body.spend.merchantCity,
            country: authorization.json.body.spend.merchantCountry,
          },
        },
      });
      await expect(held(account2)).resolves.toBe(false);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("reports a failed release after its acquire times out", async () => {
      const cardId = `${account2}-card`;
      const error = new Error("Command timed out");
      const set = redis.set.bind(redis);
      vi.spyOn(redis, "set").mockImplementationOnce(async (...args: Parameters<typeof set>) => {
        await set(...args);
        return null;
      });
      vi.spyOn(redis, "eval").mockRejectedValueOnce(error);

      await expect(Panda.acquireMutex(redis, account2, cardId, undefined, 300)).rejects.toThrow(TimeoutError);
      await vi.waitUntil(() => vi.mocked(captureException).mock.calls.length > 0);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
      await expect(held(account2)).resolves.toBe(true);
    });

    it("reports a failed release after its decline check fails", async () => {
      const cardId = `${account2}-card`;
      const error = new Error("Command timed out");
      const releaseError = new Error("Connection is closed.");
      const exists = redis.exists.bind(redis);
      vi.spyOn(redis, "exists")
        .mockImplementationOnce(async (keys) => exists(keys))
        .mockRejectedValueOnce(error);
      vi.spyOn(redis, "eval").mockRejectedValueOnce(releaseError);

      await expect(Panda.acquireMutex(redis, account2, cardId)).rejects.toThrow(error);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(releaseError, { level: "error" });
      await expect(held(account2)).resolves.toBe(true);
    });

    it("reports a failed classification lookup and keeps the hold unclassified", async () => {
      const cardId = `${account2}-card`;
      const error = new Error("lookup failed");

      await Panda.acquireMutex(redis, account2, cardId, () => Promise.reject(error));
      await vi.waitUntil(() => vi.mocked(captureException).mock.calls.length > 0);

      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
      await expect(held(account2)).resolves.toBe(true);
      await expect(
        redis.exists(`card:{${account2}}:${await redis.get(`mutex:card:{${account2}}`)}:incremental`),
      ).resolves.toBe(0);
    });

    it("reports a failed hold classification and classifies the hold on its claim", async () => {
      const cardId = `${account2}-card`;
      const error = new Error("classification failed");
      const { promise, resolve } = Promise.withResolvers<boolean>();
      await Panda.acquireMutex(redis, account2, cardId, () => promise);
      const identifier = await redis.get(`mutex:card:{${account2}}`);
      vi.spyOn(redis, "set").mockRejectedValueOnce(error);

      resolve(true);
      await vi.waitUntil(() => vi.mocked(captureException).mock.calls.length > 0);

      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
      await expect(held(account2)).resolves.toBe(true);
      await expect(redis.exists(`card:{${account2}}:${identifier}:incremental`)).resolves.toBe(0);
      const when = vi.fn<(incremental: boolean) => boolean>(() => true);
      await expect(
        Panda.claimMutex(redis, account2, cardId, `${cardId}-created`, when, () => Promise.resolve(true)),
      ).resolves.toBeDefined();
      expect(when).toHaveBeenCalledExactlyOnceWith(true);
      await expect(redis.get(`card:{${account2}}:${identifier}:incremental`)).resolves.toBe("1");
    });

    it("skips a hold that a decline releases while its claim classifies it", async () => {
      const cardId = `${account2}-card`;
      await Panda.acquireMutex(redis, account2, cardId, () => Promise.resolve(null));
      const multi = vi.spyOn(redis, "multi");

      await expect(
        Panda.claimMutex(
          redis,
          account2,
          cardId,
          `${cardId}-created`,
          () => true,
          async () => {
            await expect(Panda.declineMutex(redis, account2, cardId)).resolves.toBe(false);
            return false;
          },
        ),
      ).resolves.toBeUndefined();
      await expect(held(account2)).resolves.toBe(false);
      expect(multi).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("closes the lock connection when its redis client ends", async () => {
      const client = redis.duplicate();
      const duplicate = vi.spyOn(client, "duplicate");
      const hook = createPandaHook({ ...dependencies, redis: client });
      await hook.ready;
      const locks = duplicate.mock.results[0]?.value as typeof redis;

      await client.quit();

      await vi.waitUntil(() => locks.status === "end");
      expect(duplicate.mock.calls).toStrictEqual([[{ commandTimeout: 1000 }], []]);
      expect(locks.status).toBe("end");
      expect(captureException).not.toHaveBeenCalled();
    });

    it("releases mutex when its transaction is delivered again and keeps the next hold", async () => {
      const cardId = `${account2}-card`;
      const authorizedAt = new Date().toISOString();
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const { promise: signing, resolve: sign } = Promise.withResolvers<boolean>();
      const signIssuerOp = Panda.signIssuerOp;
      const signer = vi.spyOn(Panda, "signIssuerOp").mockImplementationOnce(async (...parameters) => {
        await signing;
        return signIssuerOp(...parameters);
      });
      const created = {
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      } as const;
      const collect = appClient.index.$post(created);
      await vi.waitUntil(() => signer.mock.calls.length > 0, 26_666);
      const redelivered = await appClient.index.$post({
        ...created,
        json: { ...created.json, id: `${cardId}-redelivered` },
      });

      expect(spend.status).toBe(200);
      expect(redelivered.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);

      const next = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-next`,
          body: {
            ...authorization.json.body,
            id: `${cardId}-next`,
            spend: { ...authorization.json.body.spend, cardId, amount: 77, authorizedAt: new Date().toISOString() },
          },
        },
      });

      expect(next.status).toBe(200);
      await expect(held(account2)).resolves.toBe(true);

      sign(true);

      await expect(collect).resolves.toHaveProperty("status", 569);
      await expect(
        database.query.transactions.findFirst({ where: eq(transactions.id, cardId) }),
      ).resolves.toHaveProperty("hashes", [expect.any(String)]);
      await expect(held(account2)).resolves.toBe(true);
    });

    it("drops a queued authorization declined while waiting", async () => {
      const cardId = `${account2}-card`;
      const track = vi.spyOn(segment, "track");
      const acquireMutex = Panda.acquireMutex;
      const acquire = vi
        .spyOn(Panda, "acquireMutex")
        .mockImplementation((client, address, id, lookup) => acquireMutex(client, address, id, lookup, 26_666));
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });
      const calls = acquire.mock.calls.length;
      const queued = appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-queued-requested`,
          body: {
            ...authorization.json.body,
            id: `${cardId}-queued`,
            spend: { ...authorization.json.body.spend, amount: 800, cardId },
          },
        },
      });
      await vi.waitUntil(() => acquire.mock.calls.length > calls, 26_666);
      const declined = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-queued-declined`,
          action: "created",
          body: {
            ...authorization.json.body,
            id: `${cardId}-queued`,
            spend: { ...authorization.json.body.spend, cardId, status: "declined" },
          },
        },
      });
      const collect = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });

      expect(spend.status).toBe(200);
      expect(declined.status).toBe(200);
      expect(collect.status).toBe(200);
      const dropped = await queued;

      expect(dropped.status).toBe(554);
      await expect(dropped.json()).resolves.toStrictEqual({ code: "declined", rejectionCode: "UNKNOWN" });
      expect(captureException).not.toHaveBeenCalledWith(expect.any(TimeoutError), expect.anything());
      expect(track).toHaveBeenCalledWith({
        userId: account2,
        event: "AuthorizationRejected",
        properties: expect.objectContaining({ declinedReason: "declined" }) as unknown,
      });
      await expect(held(account2)).resolves.toBe(false);
    });

    it("drops a queued authorization of its own declined transaction", async () => {
      const cardId = `${account2}-card`;
      const track = vi.spyOn(segment, "track");
      const acquireMutex = Panda.acquireMutex;
      const acquire = vi
        .spyOn(Panda, "acquireMutex")
        .mockImplementation((client, address, id, lookup) => acquireMutex(client, address, id, lookup, 26_666));
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });
      const calls = acquire.mock.calls.length;
      const queued = appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-redelivered`,
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });
      await vi.waitUntil(() => acquire.mock.calls.length > calls, 26_666);
      const declined = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-declined`,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, status: "declined" },
          },
        },
      });
      const dropped = await queued;

      expect(spend.status).toBe(200);
      expect(declined.status).toBe(200);
      expect(dropped.status).toBe(554);
      await expect(dropped.json()).resolves.toStrictEqual({ code: "declined", rejectionCode: "UNKNOWN" });
      expect(captureException).not.toHaveBeenCalledWith(expect.any(TimeoutError), expect.anything());
      expect(track).toHaveBeenCalledWith({
        userId: account2,
        event: "AuthorizationRejected",
        properties: expect.objectContaining({ declinedReason: "declined" }) as unknown,
      });
      await expect(held(account2)).resolves.toBe(false);
    });

    it("drops an authorization that arrives after its decline", async () => {
      const cardId = `${account2}-card`;
      const track = vi.spyOn(segment, "track");
      const declined = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-declined`,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, status: "declined" },
          },
        },
      });
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });

      expect(declined.status).toBe(200);
      expect(spend.status).toBe(554);
      await expect(spend.json()).resolves.toStrictEqual({ code: "declined", rejectionCode: "UNKNOWN" });
      expect(captureException).not.toHaveBeenCalledWith(expect.any(TimeoutError), expect.anything());
      expect(track).toHaveBeenCalledWith({
        userId: account2,
        event: "AuthorizationRejected",
        properties: expect.objectContaining({ declinedReason: "declined" }) as unknown,
      });
      await expect(held(account2)).resolves.toBe(false);
    });

    it("drops an authorization declined before it reaches the lock", async () => {
      const cardId = `${account2}-card`;
      const track = vi.spyOn(segment, "track");
      const { promise: lookup, resolve: look } = Promise.withResolvers<boolean>();
      const findFirst = database.query.cards.findFirst.bind(database.query.cards);
      const finder = vi
        .spyOn(database.query.cards, "findFirst")
        .mockImplementationOnce(((...parameters) => lookup.then(() => findFirst(...parameters))) as typeof findFirst);
      const spend = appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });
      await vi.waitUntil(() => finder.mock.calls.length > 0, 26_666);
      const declined = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-declined`,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, status: "declined" },
          },
        },
      });
      look(true);
      const dropped = await spend;

      expect(declined.status).toBe(200);
      expect(dropped.status).toBe(554);
      await expect(dropped.json()).resolves.toStrictEqual({ code: "declined", rejectionCode: "UNKNOWN" });
      expect(captureException).not.toHaveBeenCalledWith(expect.any(TimeoutError), expect.anything());
      expect(track).toHaveBeenCalledWith({
        userId: account2,
        event: "AuthorizationRejected",
        properties: expect.objectContaining({ declinedReason: "declined" }) as unknown,
      });
      await expect(held(account2)).resolves.toBe(false);
    });

    it("releases mutex when its failed collection was declined", async () => {
      const cardId = `${account2}-card`;
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });
      const { promise: signing, resolve: sign } = Promise.withResolvers<boolean>();
      const signer = vi.spyOn(Panda, "signIssuerOp").mockImplementationOnce(async () => {
        await signing;
        throw new Error("sign failed");
      });
      const collect = appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });
      await vi.waitUntil(() => signer.mock.calls.length > 0, 26_666);
      const declined = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-declined`,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, status: "declined" },
          },
        },
      });

      expect(spend.status).toBe(200);
      expect(declined.status).toBe(200);
      await expect(held(account2)).resolves.toBe(true);

      sign(true);
      const failed = await collect;

      expect(failed.status).not.toBe(200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("releases mutex when its authorization is reversed", async () => {
      const cardId = `${account2}-card`;
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });
      const reversed = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-reversed`,
          action: "updated",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              amount: 0,
              authorizationUpdateAmount: -authorization.json.body.spend.amount,
              authorizedAt: new Date().toISOString(),
              status: "reversed",
            },
          },
        },
      });

      expect(spend.status).toBe(200);
      expect(reversed.status).toBe(553);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("keeps mutex when its failed collection is partially reversed", async () => {
      const cardId = `${account2}-card`;
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });
      const created = {
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      } as const;
      vi.spyOn(Panda, "signIssuerOp").mockRejectedValueOnce(new Error("sign failed"));
      const failed = await appClient.index.$post(created);
      const reversed = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-reversed`,
          action: "updated",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              amount: authorization.json.body.spend.amount - 300,
              authorizationUpdateAmount: -300,
              authorizedAt: new Date().toISOString(),
              status: "reversed",
            },
          },
        },
      });

      expect(spend.status).toBe(200);
      expect(failed.status).not.toBe(200);
      expect(reversed.status).toBe(553);
      await expect(held(account2)).resolves.toBe(true);

      const collect = await appClient.index.$post({ ...created, json: { ...created.json, id: `${cardId}-retried` } });

      expect(collect.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("keeps mutex when an update of its authorization is declined", async () => {
      const cardId = `${account2}-card`;
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });
      const declined = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-update-declined`,
          action: "updated",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              authorizationUpdateAmount: 300,
              authorizedAt: new Date().toISOString(),
              status: "declined",
            },
          },
        },
      });

      expect(spend.status).toBe(200);
      expect(declined.status).toBe(200);
      await expect(held(account2)).resolves.toBe(true);

      const collect = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });

      expect(collect.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("keeps mutex when its authorization is partially captured", async () => {
      const cardId = `${account2}-card`;
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });
      const captured = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-completed`,
          action: "completed",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              amount: 50,
              authorizedAmount: authorization.json.body.spend.amount,
              authorizedAt: new Date().toISOString(),
              postedAt: new Date().toISOString(),
              status: "completed",
            },
          },
        },
      });

      expect(spend.status).toBe(200);
      expect(captured.status).toBe(200);
      await expect(held(account2)).resolves.toBe(true);
    });

    it("keeps mutex when an update of its failed collection is collected", async () => {
      const cardId = `${account2}-card`;
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });
      const created = {
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      } as const;
      vi.spyOn(Panda, "signIssuerOp").mockRejectedValueOnce(new Error("sign failed"));
      const failed = await appClient.index.$post(created);
      const updated = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-updated`,
          action: "updated",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              amount: authorization.json.body.spend.amount + 300,
              authorizationUpdateAmount: 300,
              authorizedAt: new Date().toISOString(),
              status: "pending",
            },
          },
        },
      });

      expect(spend.status).toBe(200);
      expect(failed.status).not.toBe(200);
      expect(updated.status).toBe(200);
      await expect(held(account2)).resolves.toBe(true);

      const collect = await appClient.index.$post({ ...created, json: { ...created.json, id: `${cardId}-retried` } });

      expect(collect.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("releases mutex when its incremental authorization is collected", async () => {
      const cardId = `${account2}-card`;
      const authorizedAt = new Date().toISOString();
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const created = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const increment = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-increment`,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, amount: 300, authorizedAt },
          },
        },
      });

      expect(spend.status).toBe(200);
      expect(created.status).toBe(200);
      expect(increment.status).toBe(200);
      await expect(held(account2)).resolves.toBe(true);

      const updated = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-updated`,
          action: "updated",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              amount: authorization.json.body.spend.amount + 300,
              authorizationUpdateAmount: 300,
              authorizedAt: new Date().toISOString(),
              status: "pending",
            },
          },
        },
      });

      expect(updated.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("releases mutex when its incremental authorization is declined", async () => {
      const cardId = `${account2}-card`;
      const authorizedAt = new Date().toISOString();
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const created = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const increment = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-increment`,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, amount: 300, authorizedAt },
          },
        },
      });

      expect(spend.status).toBe(200);
      expect(created.status).toBe(200);
      expect(increment.status).toBe(200);
      await expect(held(account2)).resolves.toBe(true);

      const updated = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-updated`,
          action: "updated",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              amount: authorization.json.body.spend.amount + 300,
              authorizationUpdateAmount: 300,
              authorizedAt: new Date().toISOString(),
              status: "declined",
            },
          },
        },
      });

      expect(updated.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("keeps mutex when an update lands after its collection reverts", async () => {
      const cardId = `${account2}-card`;
      const authorizedAt = new Date().toISOString();
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const created = {
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      } as const;
      vi.spyOn(keeper, "exaSend").mockImplementationOnce(async (...parameters) => {
        await parameters[2]?.onHash?.(amountHash(1n));
        throw new Error("reverted");
      });
      const reverted = await appClient.index.$post(created);
      const updated = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-updated`,
          action: "updated",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              amount: authorization.json.body.spend.amount + 300,
              authorizationUpdateAmount: 300,
              authorizedAt: new Date().toISOString(),
              status: "pending",
            },
          },
        },
      });

      expect(spend.status).toBe(200);
      expect(reverted.status).not.toBe(200);
      expect(updated.status).toBe(200);
      await expect(held(account2)).resolves.toBe(true);

      const collect = await appClient.index.$post({ ...created, json: { ...created.json, id: `${cardId}-retried` } });

      expect(collect.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("keeps mutex when an update lands after its collection reverts and its first lookup failed", async () => {
      const cardId = `${account2}-card`;
      const authorizedAt = new Date().toISOString();
      const error = new Error("lookup failed");
      vi.spyOn(database.query.transactions, "findFirst").mockRejectedValueOnce(error);
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const created = {
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      } as const;
      await vi.waitUntil(() => vi.mocked(captureException).mock.calls.some(([reason]) => reason === error), 26_666);
      vi.spyOn(keeper, "exaSend").mockImplementationOnce(async (...parameters) => {
        await parameters[2]?.onHash?.(amountHash(1n));
        throw new Error("reverted");
      });
      const reverted = await appClient.index.$post(created);
      const updated = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-updated`,
          action: "updated",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              amount: authorization.json.body.spend.amount + 300,
              authorizationUpdateAmount: 300,
              authorizedAt: new Date().toISOString(),
              status: "pending",
            },
          },
        },
      });

      expect(spend.status).toBe(200);
      expect(reverted.status).not.toBe(200);
      expect(updated.status).toBe(200);
      await expect(held(account2)).resolves.toBe(true);

      const collect = await appClient.index.$post({ ...created, json: { ...created.json, id: `${cardId}-retried` } });

      expect(collect.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("keeps mutex when its settlement lands after its collection reverts", async () => {
      const cardId = `${account2}-card`;
      const authorizedAt = new Date().toISOString();
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const created = {
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      } as const;
      vi.spyOn(keeper, "exaSend").mockImplementationOnce(async (...parameters) => {
        await parameters[2]?.onHash?.(amountHash(1n));
        throw new Error("reverted");
      });
      const reverted = await appClient.index.$post(created);
      const settled = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-completed`,
          action: "completed",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              authorizedAt,
              postedAt: new Date().toISOString(),
              status: "completed",
            },
          },
        },
      });

      expect(spend.status).toBe(200);
      expect(reverted.status).not.toBe(200);
      expect(settled.status).toBe(200);
      await expect(held(account2)).resolves.toBe(true);

      const collect = await appClient.index.$post({ ...created, json: { ...created.json, id: `${cardId}-retried` } });

      expect(collect.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("skips its claim when its hold ends during the capture lookup", async () => {
      const cardId = `${account2}-card`;
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });
      const { promise: lookup, resolve: look } = Promise.withResolvers<boolean>();
      const findFirst = database.query.transactions.findFirst.bind(database.query.transactions);
      const finder = vi
        .spyOn(database.query.transactions, "findFirst")
        .mockImplementationOnce(((...parameters) => lookup.then(() => findFirst(...parameters))) as typeof findFirst);
      const { authorizedAmount, ...completed } = authorization.json.body.spend;
      const capture = appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-completed`,
          action: "completed",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...completed,
              authorizedAt: new Date().toISOString(),
              postedAt: new Date().toISOString(),
              cardId,
              status: "completed",
            },
          },
        },
      });
      await vi.waitUntil(() => finder.mock.calls.length > 0, 26_666);
      const reversed = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-reversed`,
          action: "updated",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              amount: 0,
              authorizationUpdateAmount: -authorization.json.body.spend.amount,
              authorizedAt: new Date().toISOString(),
              status: "reversed",
            },
          },
        },
      });

      expect(spend.status).toBe(200);
      expect(reversed.status).toBe(553);
      await expect(held(account2)).resolves.toBe(false);

      look(true);
      await capture;

      await expect(held(account2)).resolves.toBe(false);
    });

    it("skips its claim when its hold is replaced during the capture lookup", async () => {
      const cardId = `${account2}-card`;
      const authorizedAt = new Date().toISOString();
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const { promise: lookup, resolve: look } = Promise.withResolvers<boolean>();
      const finder = vi
        .spyOn(database.query.transactions, "findFirst")
        .mockImplementationOnce((() => lookup.then(() => undefined)) as typeof database.query.transactions.findFirst);
      const { authorizedAmount, ...completed } = authorization.json.body.spend;
      const capture = appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-completed`,
          action: "completed",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...completed,
              authorizedAt: new Date(Date.parse(authorizedAt) + 2000).toISOString(),
              postedAt: new Date().toISOString(),
              cardId,
              status: "completed",
            },
          },
        },
      });
      await vi.waitUntil(() => finder.mock.calls.length > 0, 26_666);
      const created = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const increment = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-increment`,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, amount: 300, authorizedAt },
          },
        },
      });

      expect(spend.status).toBe(200);
      expect(created.status).toBe(200);
      expect(increment.status).toBe(200);
      await expect(held(account2)).resolves.toBe(true);

      look(true);
      await capture;

      await expect(held(account2)).resolves.toBe(true);
    });

    it("skips its decline when its hold ends during the increment lookup", async () => {
      const cardId = `${account2}-card`;
      const authorizedAt = new Date().toISOString();
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const created = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const { promise: lookup, resolve: look } = Promise.withResolvers<boolean>();
      const findFirst = database.query.transactions.findFirst.bind(database.query.transactions);
      vi.spyOn(database.query.transactions, "findFirst").mockImplementationOnce(((...parameters) =>
        lookup.then(() => findFirst(...parameters))) as typeof findFirst);
      const increment = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-increment`,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, amount: 300, authorizedAt },
          },
        },
      });
      const decline = vi.spyOn(Panda, "declineMutex");
      const declined = appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-update-declined`,
          action: "updated",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              amount: authorization.json.body.spend.amount + 300,
              authorizationUpdateAmount: 300,
              authorizedAt: new Date().toISOString(),
              status: "declined",
            },
          },
        },
      });
      await vi.waitUntil(() => decline.mock.calls.length > 0, 26_666);
      const reversed = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-reversed`,
          action: "updated",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              amount: 0,
              authorizationUpdateAmount: -authorization.json.body.spend.amount,
              authorizedAt: new Date().toISOString(),
              status: "reversed",
            },
          },
        },
      });

      expect(spend.status).toBe(200);
      expect(created.status).toBe(200);
      expect(increment.status).toBe(200);
      expect(reversed.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);

      const next = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-next`,
          body: {
            ...authorization.json.body,
            id: `${cardId}-next`,
            spend: { ...authorization.json.body.spend, cardId, amount: 77, authorizedAt: new Date().toISOString() },
          },
        },
      });

      expect(next.status).toBe(200);
      await expect(held(account2)).resolves.toBe(true);

      look(true);

      await expect(declined).resolves.toHaveProperty("status", 200);
      await expect(held(account2)).resolves.toBe(true);
    });

    it("releases mutex when its authorization is delivered again after its lookups fail", async () => {
      const cardId = `${account2}-card`;
      const authorizedAt = new Date().toISOString();
      const error = new Error("lookup failed");
      const retry = new Error("lookup failed again");
      vi.spyOn(database.query.transactions, "findFirst").mockRejectedValueOnce(error).mockRejectedValueOnce(retry);
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });

      expect(spend.status).toBe(200);
      await vi.waitUntil(() => vi.mocked(captureException).mock.calls.some(([reason]) => reason === error), 26_666);

      const created = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });

      expect(created.status).toBe(500);
      expect(captureException).toHaveBeenCalledWith(retry, { level: "error" });
      await expect(held(account2)).resolves.toBe(true);

      const redelivered = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });

      expect(redelivered.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("releases mutex when its increment is delivered again after its lookups fail", async () => {
      const cardId = `${account2}-card`;
      const authorizedAt = new Date().toISOString();
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const created = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const error = new Error("lookup failed");
      const retry = new Error("lookup failed again");
      vi.spyOn(database.query.transactions, "findFirst").mockRejectedValueOnce(error).mockRejectedValueOnce(retry);
      const increment = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-increment`,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, amount: 300, authorizedAt },
          },
        },
      });

      expect(spend.status).toBe(200);
      expect(created.status).toBe(200);
      expect(increment.status).toBe(200);
      await vi.waitUntil(() => vi.mocked(captureException).mock.calls.some(([reason]) => reason === error), 26_666);

      const send = () =>
        appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            id: `${cardId}-updated`,
            action: "updated",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...authorization.json.body.spend,
                cardId,
                amount: authorization.json.body.spend.amount + 300,
                authorizationUpdateAmount: 300,
                authorizedAt,
                status: "pending",
              },
            },
          },
        });
      const updated = await send();

      expect(updated.status).toBe(500);
      expect(captureException).toHaveBeenCalledWith(retry, { level: "error" });
      await expect(held(account2)).resolves.toBe(true);

      const redelivered = await send();

      expect(redelivered.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("releases mutex when its increment decline is delivered again after its lookups fail", async () => {
      const cardId = `${account2}-card`;
      const authorizedAt = new Date().toISOString();
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const created = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const error = new Error("lookup failed");
      const retry = new Error("lookup failed again");
      vi.spyOn(database.query.transactions, "findFirst").mockRejectedValueOnce(error).mockRejectedValueOnce(retry);
      const increment = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-increment`,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, amount: 300, authorizedAt },
          },
        },
      });

      expect(spend.status).toBe(200);
      expect(created.status).toBe(200);
      expect(increment.status).toBe(200);
      await vi.waitUntil(() => vi.mocked(captureException).mock.calls.some(([reason]) => reason === error), 26_666);

      const send = () =>
        appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            id: `${cardId}-updated`,
            action: "updated",
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: {
                ...authorization.json.body.spend,
                cardId,
                amount: authorization.json.body.spend.amount + 300,
                authorizationUpdateAmount: 300,
                authorizedAt,
                status: "declined",
              },
            },
          },
        });
      const updated = await send();

      expect(updated.status).toBe(500);
      expect(captureException).toHaveBeenCalledWith(retry, { level: "error" });
      await expect(held(account2)).resolves.toBe(true);

      const redelivered = await send();

      expect(redelivered.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("releases mutex when its increment lookup fails once", async () => {
      const cardId = `${account2}-card`;
      const authorizedAt = new Date().toISOString();
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const created = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const error = new Error("lookup failed");
      vi.spyOn(database.query.transactions, "findFirst").mockRejectedValueOnce(error);
      const increment = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-increment`,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, amount: 300, authorizedAt },
          },
        },
      });

      expect(spend.status).toBe(200);
      expect(created.status).toBe(200);
      expect(increment.status).toBe(200);
      await vi.waitUntil(() => vi.mocked(captureException).mock.calls.some(([reason]) => reason === error), 26_666);
      await expect(held(account2)).resolves.toBe(true);

      const updated = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-updated`,
          action: "updated",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              amount: authorization.json.body.spend.amount + 300,
              authorizationUpdateAmount: 300,
              authorizedAt,
              status: "pending",
            },
          },
        },
      });

      expect(updated.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("keeps mutex when an earlier update replays after its own update was sent", async () => {
      const cardId = `${account2}-card`;
      const authorizedAt = new Date().toISOString();
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const created = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const first = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-first-increment`,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, amount: 300, authorizedAt },
          },
        },
      });
      const update = {
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-first-updated`,
          action: "updated",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              amount: authorization.json.body.spend.amount + 300,
              authorizationUpdateAmount: 300,
              authorizedAt,
              status: "pending",
            },
          },
        },
      } as const;
      const collect = await appClient.index.$post(update);
      const second = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-second-increment`,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, amount: 400, authorizedAt },
          },
        },
      });
      vi.spyOn(keeper, "exaSend").mockImplementationOnce(async (...parameters) => {
        await parameters[2]?.onHash?.(amountHash(2n));
        throw new Error("receipt timeout");
      });
      const failed = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-second-updated`,
          action: "updated",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              amount: authorization.json.body.spend.amount + 400,
              authorizationUpdateAmount: 400,
              authorizedAt,
              status: "pending",
            },
          },
        },
      });
      const replayed = await appClient.index.$post(update);

      expect(spend.status).toBe(200);
      expect(created.status).toBe(200);
      expect(first.status).toBe(200);
      expect(collect.status).toBe(200);
      expect(second.status).toBe(200);
      expect(failed.status).not.toBe(200);
      expect(replayed.status).toBe(200);
      await expect(held(account2)).resolves.toBe(true);
    });

    it("releases mutex when a redelivery of its landed collection replays", async () => {
      const cardId = `${account2}-card`;
      const authorizedAt = new Date().toISOString();
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const created = {
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      } as const;
      const exaSend = keeper.exaSend.bind(keeper);
      vi.spyOn(keeper, "exaSend").mockImplementationOnce(async (...parameters) => {
        await exaSend(...parameters);
        throw new Error("receipt timeout");
      });
      const failed = await appClient.index.$post(created);

      expect(spend.status).toBe(200);
      expect(failed.status).not.toBe(200);
      await expect(held(account2)).resolves.toBe(true);

      const redelivered = await appClient.index.$post({
        ...created,
        json: { ...created.json, id: `${cardId}-redelivered` },
      });

      expect(redelivered.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("drops an authorization that arrives after its update is declined", async () => {
      const cardId = `${account2}-card`;
      const authorizedAt = new Date().toISOString();
      const declined = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-update-declined`,
          action: "updated",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              amount: authorization.json.body.spend.amount + 300,
              authorizationUpdateAmount: 300,
              authorizedAt,
              status: "declined",
            },
          },
        },
      });
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });

      expect(declined.status).toBe(200);
      expect(spend.status).toBe(554);
      await expect(spend.json()).resolves.toStrictEqual({ code: "declined", rejectionCode: "UNKNOWN" });
      await expect(held(account2)).resolves.toBe(false);
    });

    it("keeps mutex when its incremental authorization is settled before its update", async () => {
      const cardId = `${account2}-card`;
      const authorizedAt = new Date().toISOString();
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const created = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const increment = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-increment`,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, amount: 300, authorizedAt },
          },
        },
      });
      const settled = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-completed`,
          action: "completed",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              amount: authorization.json.body.spend.amount + 300,
              authorizedAmount: authorization.json.body.spend.amount + 300,
              authorizedAt,
              postedAt: new Date().toISOString(),
              status: "completed",
            },
          },
        },
      });

      expect(spend.status).toBe(200);
      expect(created.status).toBe(200);
      expect(increment.status).toBe(200);
      expect(settled.status).toBe(200);
      await expect(held(account2)).resolves.toBe(true);

      const updated = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-updated`,
          action: "updated",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              amount: authorization.json.body.spend.amount + 300,
              authorizationUpdateAmount: 300,
              authorizedAt,
              status: "pending",
            },
          },
        },
      });

      expect(updated.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("releases mutex when its increment arrives after a settlement collected the purchase", async () => {
      const cardId = `${account2}-card`;
      const authorizedAt = new Date().toISOString();
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const created = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const increment = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-increment`,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, amount: 300, authorizedAt },
          },
        },
      });
      const { authorizedAmount, ...completed } = authorization.json.body.spend;
      const settled = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-completed`,
          action: "completed",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...completed,
              cardId,
              amount: authorization.json.body.spend.amount + 300,
              authorizedAt,
              postedAt: new Date().toISOString(),
              status: "completed",
            },
          },
        },
      });

      expect(spend.status).toBe(200);
      expect(created.status).toBe(200);
      expect(increment.status).toBe(200);
      expect(settled.status).toBe(200);
      await expect(held(account2)).resolves.toBe(true);

      const updated = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-updated`,
          action: "updated",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              amount: authorization.json.body.spend.amount + 300,
              authorizationUpdateAmount: 300,
              authorizedAt,
              status: "pending",
            },
          },
        },
      });

      expect(updated.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("keeps mutex when an earlier update of its transaction is delivered again", async () => {
      const cardId = `${account2}-card`;
      const authorizedAt = new Date().toISOString();
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const created = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const first = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-first-increment`,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, amount: 300, authorizedAt },
          },
        },
      });
      const update = {
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-first-updated`,
          action: "updated",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              amount: authorization.json.body.spend.amount + 300,
              authorizationUpdateAmount: 300,
              authorizedAt,
              status: "pending",
            },
          },
        },
      } as const;
      const collect = await appClient.index.$post(update);

      expect(spend.status).toBe(200);
      expect(created.status).toBe(200);
      expect(first.status).toBe(200);
      expect(collect.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);

      const second = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-second-increment`,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, amount: 400, authorizedAt },
          },
        },
      });
      const replayed = await appClient.index.$post(update);

      expect(second.status).toBe(200);
      expect(replayed.status).toBe(200);
      await expect(held(account2)).resolves.toBe(true);

      const updated = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-second-updated`,
          action: "updated",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              amount: authorization.json.body.spend.amount + 400,
              authorizationUpdateAmount: 400,
              authorizedAt,
              status: "pending",
            },
          },
        },
      });

      expect(updated.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("releases mutex when a retry of its sent increment replays", async () => {
      const cardId = `${account2}-card`;
      const authorizedAt = new Date().toISOString();
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const created = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const increment = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-increment`,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, amount: 300, authorizedAt },
          },
        },
      });
      const exaSend = keeper.exaSend.bind(keeper);
      vi.spyOn(keeper, "exaSend").mockImplementationOnce(async (...parameters) => {
        await exaSend(...parameters);
        throw new Error("receipt timeout");
      });
      const update = {
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-updated`,
          action: "updated",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              amount: authorization.json.body.spend.amount + 300,
              authorizationUpdateAmount: 300,
              authorizedAt,
              status: "pending",
            },
          },
        },
      } as const;
      const failed = await appClient.index.$post(update);

      expect(spend.status).toBe(200);
      expect(created.status).toBe(200);
      expect(increment.status).toBe(200);
      expect(failed.status).not.toBe(200);
      await expect(held(account2)).resolves.toBe(true);

      const retried = await appClient.index.$post(update);

      expect(retried.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("keeps mutex when its incremental authorization is updated by zero", async () => {
      const cardId = `${account2}-card`;
      const authorizedAt = new Date().toISOString();
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const created = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const increment = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-increment`,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, amount: 300, authorizedAt },
          },
        },
      });
      const updated = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-updated`,
          action: "updated",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              amount: authorization.json.body.spend.amount + 0,
              authorizationUpdateAmount: 0,
              authorizedAt,
              status: "pending",
            },
          },
        },
      });

      expect(spend.status).toBe(200);
      expect(created.status).toBe(200);
      expect(increment.status).toBe(200);
      expect(updated.status).toBe(200);
      await expect(held(account2)).resolves.toBe(true);
    });

    it("drops a queued incremental authorization declined while waiting", async () => {
      const cardId = `${account2}-card`;
      const authorizedAt = new Date().toISOString();
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const created = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const acquireMutex = Panda.acquireMutex;
      const acquire = vi
        .spyOn(Panda, "acquireMutex")
        .mockImplementation((client, address, id, lookup) => acquireMutex(client, address, id, lookup, 26_666));
      const other = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-other`,
          body: {
            ...authorization.json.body,
            id: `${cardId}-other`,
            spend: { ...authorization.json.body.spend, cardId, amount: 77, authorizedAt },
          },
        },
      });
      const calls = acquire.mock.calls.length;
      const queued = appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-increment`,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, amount: 300, authorizedAt },
          },
        },
      });
      await vi.waitUntil(() => acquire.mock.calls.length > calls, 26_666);
      const declined = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-update-declined`,
          action: "updated",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              amount: authorization.json.body.spend.amount + 300,
              authorizationUpdateAmount: 300,
              authorizedAt,
              status: "declined",
            },
          },
        },
      });
      const collect = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-other-created`,
          action: "created",
          body: {
            ...authorization.json.body,
            id: `${cardId}-other`,
            spend: { ...authorization.json.body.spend, cardId, amount: 77, authorizedAt },
          },
        },
      });

      expect(spend.status).toBe(200);
      expect(created.status).toBe(200);
      expect(other.status).toBe(200);
      expect(declined.status).toBe(200);
      expect(collect.status).toBe(200);
      const dropped = await queued;

      expect(dropped.status).toBe(554);
      await expect(dropped.json()).resolves.toStrictEqual({ code: "declined", rejectionCode: "UNKNOWN" });
      await expect(held(account2)).resolves.toBe(false);
    });

    it("releases mutex when its redelivery collects and the first delivery fails", async () => {
      const cardId = `${account2}-card`;
      const authorizedAt = new Date().toISOString();
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const { promise: signing, resolve: sign } = Promise.withResolvers<boolean>();
      const signer = vi.spyOn(Panda, "signIssuerOp").mockImplementationOnce(async () => {
        await signing;
        throw new Error("sign failed");
      });
      const created = {
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      } as const;
      const first = appClient.index.$post(created);
      await vi.waitUntil(() => signer.mock.calls.length > 0, 26_666);
      const redelivered = await appClient.index.$post({
        ...created,
        json: { ...created.json, id: `${cardId}-redelivered` },
      });

      expect(spend.status).toBe(200);
      expect(redelivered.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);

      sign(true);
      const failed = await first;

      expect(failed.status).not.toBe(200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("keeps mutex while its first delivery collects after a reversal and a failed redelivery", async () => {
      const cardId = `${account2}-card`;
      const authorizedAt = new Date().toISOString();
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const { promise: signing, resolve: sign } = Promise.withResolvers<boolean>();
      const { signIssuerOp } = await vi.importActual<typeof Panda>("../../utils/panda");
      const signs: (typeof signIssuerOp)[] = [
        async (...parameters) => {
          await signing;
          return signIssuerOp(...parameters);
        },
        () => Promise.reject(new Error("sign failed")),
      ];
      onTestFinished(() => {
        vi.mocked(Panda.signIssuerOp).mockImplementation(signIssuerOp);
      });
      vi.mocked(Panda.signIssuerOp).mockImplementation((...parameters) =>
        ((parameters[3] ?? chain.id) === chain.id ? (signs.shift() ?? signIssuerOp) : signIssuerOp)(...parameters),
      );
      const created = {
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      } as const;
      const first = appClient.index.$post(created);
      await vi.waitUntil(() => signs.length < 2, 26_666);
      const reversed = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-reversed`,
          action: "updated",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              amount: 0,
              authorizationUpdateAmount: -authorization.json.body.spend.amount,
              authorizedAt,
              status: "reversed",
            },
          },
        },
      });
      const redelivered = await appClient.index.$post({
        ...created,
        json: { ...created.json, id: `${cardId}-redelivered` },
      });

      expect(spend.status).toBe(200);
      expect(redelivered.status).not.toBe(200);
      expect(reversed.status).toBe(553);
      await expect(held(account2)).resolves.toBe(true);

      sign(true);

      await expect(first).resolves.toHaveProperty("status", 200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("keeps mutex while its redelivery collects after its first delivery fails", async () => {
      const cardId = `${account2}-card`;
      const authorizedAt = new Date().toISOString();
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      });
      const { promise: failing, resolve: fail } = Promise.withResolvers<boolean>();
      const { promise: signing, resolve: sign } = Promise.withResolvers<boolean>();
      const { signIssuerOp } = await vi.importActual<typeof Panda>("../../utils/panda");
      const signs: (typeof signIssuerOp)[] = [
        async () => {
          await failing;
          throw new Error("sign failed");
        },
        async (...parameters) => {
          await signing;
          return signIssuerOp(...parameters);
        },
      ];
      onTestFinished(() => {
        vi.mocked(Panda.signIssuerOp).mockImplementation(signIssuerOp);
      });
      vi.mocked(Panda.signIssuerOp).mockImplementation((...parameters) =>
        ((parameters[3] ?? chain.id) === chain.id ? (signs.shift() ?? signIssuerOp) : signIssuerOp)(...parameters),
      );
      const created = {
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, authorizedAt },
          },
        },
      } as const;
      const first = appClient.index.$post(created);
      await vi.waitUntil(() => signs.length < 2, 26_666);
      const redelivered = appClient.index.$post({
        ...created,
        json: { ...created.json, id: `${cardId}-redelivered` },
      });
      await vi.waitUntil(() => signs.length === 0, 26_666);
      fail(true);
      const failed = await first;
      const reversed = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-reversed`,
          action: "updated",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              amount: 0,
              authorizationUpdateAmount: -authorization.json.body.spend.amount,
              authorizedAt,
              status: "reversed",
            },
          },
        },
      });

      expect(spend.status).toBe(200);
      expect(failed.status).not.toBe(200);
      expect(reversed.status).toBe(553);
      await expect(held(account2)).resolves.toBe(true);

      sign(true);

      await expect(redelivered).resolves.toHaveProperty("status", 200);
      await expect(held(account2)).resolves.toBe(false);
    });

    it("evaluates an authorization once its decline is forgotten", async () => {
      const cardId = `${account2}-card`;
      const declined = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: `${cardId}-declined`,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, cardId, status: "declined" },
          },
        },
      });
      await expect(redis.pttl(`card:{${cardId}}:declined`)).resolves.toBeGreaterThan(0);
      await redis.del(`card:{${cardId}}:declined`);
      const spend = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
        },
      });

      expect(declined.status).toBe(200);
      expect(spend.status).toBe(200);
      await expect(held(account2)).resolves.toBe(true);
    });

    it("releases mutex after a zero amount authorization without transaction id", async () => {
      const cardId = `${account2}-card`;
      const { id, ...body } = authorization.json.body;
      const response = await appClient.index.$post({
        ...authorization,
        json: { ...authorization.json, body: { ...body, spend: { ...body.spend, amount: 0, cardId } } },
      });

      expect(id).toBeDefined();
      expect(response.status).toBe(200);
      await expect(held(account2)).resolves.toBe(false);
    });
  });

  it("inserts declined transaction with zero-hash placeholder", async () => {
    const cardId = `${account2}-card`;
    const txId = "declined-tx-insert";

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "created",
        body: {
          ...authorization.json.body,
          id: txId,
          spend: {
            ...authorization.json.body.spend,
            amount: 500,
            cardId,
            status: "declined",
            declinedReason: "insufficient_funds",
          },
        },
      },
    });

    const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, txId) });

    expect(response.status).toBe(200);
    expect(transaction).toMatchObject({
      id: txId,
      cardId,
      hashes: [zeroHash],
      payload: {
        type: "panda",
        bodies: [
          {
            action: "created",
            status: "declined",
            body: { spend: { status: "declined", declinedReason: "insufficient_funds" } },
          },
        ],
      },
    });
  });

  it.each(["created", "updated"] as const)("tracks provider declined %s transaction", async (action) => {
    const cardId = `${account2}-card`;
    const txId = `declined-tx-track-${action}`;
    const track = vi.spyOn(segment, "track").mockReturnValue();

    const body = {
      ...authorization.json.body,
      id: txId,
      spend: {
        ...authorization.json.body.spend,
        amount: 900,
        cardId,
        status: "declined" as const,
        declinedReason: "insufficient_funds",
      },
    };

    const response = await appClient.index.$post({
      ...authorization,
      json:
        action === "created"
          ? { ...authorization.json, action, body }
          : {
              ...authorization.json,
              action,
              body: {
                ...body,
                spend: { ...body.spend, authorizationUpdateAmount: 100, authorizedAt: new Date().toISOString() },
              },
            },
    });

    expect(response.status).toBe(200);
    expect(track).toHaveBeenCalledExactlyOnceWith({
      userId: account2,
      event: "TransactionRejected",
      properties: {
        id: txId,
        cardId,
        cardMode: 0,
        source: null,
        usdAmount: 9,
        merchant: { name: "99999", category: "food", city: "buenos aires", country: "AR" },
        updated: action === "updated",
        declinedReason: "insufficient_funds",
      },
    });
  });

  describe("transaction history", () => {
    beforeEach(collateralize);

    it("appends body to existing transaction when declined", async () => {
      const cardId = `${account2}-card`;
      const txId = "declined-tx-update";

      await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: txId,
            spend: { ...authorization.json.body.spend, amount: 600, cardId },
          },
        },
      });

      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "updated",
          body: {
            ...authorization.json.body,
            id: txId,
            spend: {
              ...authorization.json.body.spend,
              amount: 600,
              authorizationUpdateAmount: 0,
              authorizedAt: new Date().toISOString(),
              cardId,
              status: "declined",
              declinedReason: "merchant_blocked",
            },
          },
        },
      });

      const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, txId) });

      expect(response.status).toBe(200);
      expect(captureException).not.toHaveBeenCalled();
      expect(transaction?.hashes).toHaveLength(2);
      expect(transaction?.hashes[1]).toBe(zeroHash);
      expect(transaction?.payload).toMatchObject({
        type: "panda",
        bodies: [
          { action: "created" },
          {
            action: "updated",
            status: "declined",
            body: { spend: { status: "declined", declinedReason: "merchant_blocked" } },
          },
        ],
      });
    });

    it("preserves correct body structure with interleaved pending and declined events", async () => {
      const txId = "interleaved-events-test";
      const cardId = `${account2}-card`;

      const post = (action: "created" | "updated", status: "declined" | "pending", declinedReason?: string) =>
        appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            action,
            body: {
              ...authorization.json.body,
              id: txId,
              spend: {
                ...authorization.json.body.spend,
                amount: 1000,
                cardId,
                status,
                ...(action === "updated" && { authorizationUpdateAmount: 0, authorizedAt: new Date().toISOString() }),
                ...(declinedReason && { declinedReason }),
              },
            },
          } as unknown as typeof authorization.json,
        });

      await post("created", "pending");
      await post("updated", "pending");
      await post("updated", "declined", "insufficient_funds");
      await post("updated", "declined", "merchant_blocked");

      const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, txId) });
      const bodies = (transaction?.payload as { bodies: { action: string; reason?: string; status?: string }[] })
        .bodies;

      expect(captureException).not.toHaveBeenCalled();
      expect(transaction?.hashes).toHaveLength(4);
      expect(bodies).toHaveLength(4);
      expect(bodies[0]).toMatchObject({ action: "created" });
      expect(bodies[1]).toMatchObject({ action: "updated" });
      expect(bodies[2]).toMatchObject({
        action: "updated",
        status: "declined",
        body: { spend: { declinedReason: "insufficient_funds" } },
      });
      expect(bodies[3]).toMatchObject({
        action: "updated",
        status: "declined",
        body: { spend: { declinedReason: "merchant_blocked" } },
      });
      expect(bodies[2]).not.toHaveProperty("reason");
      expect(bodies[3]).not.toHaveProperty("reason");
      expect(bodies[0]).not.toHaveProperty("status");
      expect(bodies[0]).not.toHaveProperty("reason");
      expect(bodies[1]).not.toHaveProperty("status");
      expect(bodies[1]).not.toHaveProperty("reason");
    });
  });

  it("declines created transaction with correct reason", async () => {
    const cardId = `${account2}-card`;
    const txId = "decline-created-test";

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "created",
        body: {
          ...authorization.json.body,
          id: txId,
          spend: {
            ...authorization.json.body.spend,
            amount: 499,
            cardId,
            status: "declined",
            declinedReason: "merchant_blocked",
          },
        },
      },
    });

    const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, txId) });

    expect(response.status).toBe(200);
    expect(transaction?.payload).toMatchObject({
      type: "panda",
      bodies: [{ action: "created", status: "declined", body: { spend: { declinedReason: "merchant_blocked" } } }],
    });
  });

  describe("with collateral", () => {
    beforeEach(collateralize);

    it("merges declined created event with prior pending created event", async () => {
      const cardId = `${account2}-card`;
      const txId = "decline-created-merge-test";

      await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: txId,
            spend: { ...authorization.json.body.spend, amount: 499, cardId, status: "pending" },
          },
        },
      });

      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: "decline-created-merge-declined-event",
          action: "created",
          body: {
            ...authorization.json.body,
            id: txId,
            spend: {
              ...authorization.json.body.spend,
              amount: 499,
              cardId,
              status: "declined",
              declinedReason: "insufficient_funds",
            },
          },
        },
      });

      const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, txId) });

      expect(response.status).toBe(200);
      expect(transaction?.payload).toMatchObject({
        type: "panda",
        bodies: [
          { action: "created" },
          { action: "created", status: "declined", body: { spend: { declinedReason: "insufficient_funds" } } },
        ],
      });
    });

    it("times out when mutex is locked", async () => {
      const cardId = `${account2}-card`;
      const promises = Promise.all([
        appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              id: cardId,
              spend: { ...authorization.json.body.spend, amount: 1000, cardId },
            },
          },
        }),
        appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              id: `${cardId}-2`,
              spend: { ...authorization.json.body.spend, amount: 1200, cardId },
            },
          },
        }),
        appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            body: {
              ...authorization.json.body,
              id: `${cardId}-3`,
              spend: { ...authorization.json.body.spend, amount: 1300, cardId },
            },
          },
        }),
      ]);

      const responses = await promises;
      const statuses = responses.map(({ status }) => status as number);

      expect(statuses.filter((status) => status === 200)).toHaveLength(1);
      expect(statuses.filter((status) => status === 554)).toHaveLength(2);
      await expect(
        Promise.all(responses.filter(({ status }) => (status as number) === 554).map((response) => response.json())),
      ).resolves.toStrictEqual([
        { code: "mutex timeout", rejectionCode: "UNKNOWN" },
        { code: "mutex timeout", rejectionCode: "UNKNOWN" },
      ]);
      expect(vi.mocked(captureException).mock.calls.filter(([error]) => error instanceof TimeoutError)).toStrictEqual([
        [expect.any(TimeoutError), { level: "fatal", tags: { unhandled: true } }],
        [expect.any(TimeoutError), { level: "fatal", tags: { unhandled: true } }],
      ]);
      await expect(held(account2)).resolves.toBe(true);
    });
  });

  describe("push notifications", () => {
    it("sends notification when the declined transaction is created", async () => {
      const sendPushNotificationSpy = sendPushNotificationMock;
      const txId = "insufficient-liquidity-notification-test";

      const maxWithdraw = await publicClient.readContract({
        address: marketUSDCAddress,
        abi: marketAbi,
        functionName: "maxWithdraw",
        args: [account],
      });

      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: txId,
            spend: { ...authorization.json.body.spend, cardId: "card", amount: Number(maxWithdraw) / 1e4 + 100 },
          },
        },
      });

      expect(response.status).toBe(557);
      expect(sendPushNotificationSpy).not.toHaveBeenCalled();

      await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: "created-insufficient-liquidity-notification-test",
          action: "created",
          body: {
            ...authorization.json.body,
            id: txId,
            spend: {
              ...authorization.json.body.spend,
              cardId: "card",
              status: "declined",
              declinedReason: "webhook declined",
            },
          },
        },
      });

      await vi.waitFor(() => expect(sendPushNotificationSpy).toHaveBeenCalled());
      expect(sendPushNotificationSpy).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Card •••• {{lastFour}} purchase rejected", { lastFour: "1234" }),
        contents: t("Transaction at {{merchantName}} for {{amount}} rejected: {{reason}}", {
          amount: f(authorization.json.body.spend.localAmount / 100, authorization.json.body.spend.localCurrency),
          merchantName: authorization.json.body.spend.merchantName,
          reason: t("insufficient funds"),
        }),
        idempotencyKey: v5("https://exact.ly/card-declined/created-insufficient-liquidity-notification-test", v5.URL),
      });
      expect(
        sardine.feedback.mock.calls.find(([{ transaction }]) => transaction.id === txId)?.[0].feedback,
      ).toStrictEqual({ type: "authorization", status: "issuer_declined", reason: "InsufficientAccountLiquidity" });
    });

    it("captures declined notification errors", async () => {
      const error = new Error("push failed");
      sendPushNotificationMock.mockRejectedValueOnce(error);
      const txId = `declined-notification-error-${crypto.randomUUID()}`;

      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: txId,
            spend: {
              ...authorization.json.body.spend,
              cardId: `${account2}-card`,
              status: "declined",
              declinedReason: "merchant_blocked",
            },
          },
        },
      });

      await vi.waitFor(() => expect(captureException).toHaveBeenCalledWith(error, { level: "error" }));
      expect(response.status).toBe(200);
      expect(
        sardine.feedback.mock.calls.find(([{ transaction }]) => transaction.id === txId)?.[0].feedback,
      ).toStrictEqual({ type: "authorization", status: "network_declined", reason: "merchant_blocked" });
    });

    it("uses the requested reason for tagged webhook declines", async () => {
      const sendPushNotificationSpy = sendPushNotificationMock;
      const cardId = `${account2}-card`;
      const txId = `tagged-webhook-declined-${crypto.randomUUID()}`;
      await database.insert(transactions).values({
        id: txId,
        cardId,
        hashes: [zeroHash],
        payload: {
          type: "panda",
          bodies: [{ action: "requested", status: "declined", body: { spend: { declinedReason: "frozen card" } } }],
        },
      });

      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: txId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              status: "declined",
              declinedReason: "webhook declined [v3-correlation]",
            },
          },
        },
      });

      await vi.waitFor(() => expect(sendPushNotificationSpy).toHaveBeenCalled());
      expect(response.status).toBe(200);
      expect(sendPushNotificationSpy.mock.calls[0]?.[0]).toMatchObject({
        contents: t("Transaction at {{merchantName}} for {{amount}} rejected: {{reason}}", {
          amount: f(authorization.json.body.spend.localAmount / 100, authorization.json.body.spend.localCurrency),
          merchantName: authorization.json.body.spend.merchantName,
          reason: t("frozen card"),
        }),
      });
    });

    it("uses a generic reason for malformed saved payloads", async () => {
      const sendPushNotificationSpy = sendPushNotificationMock;
      const cardId = `${account2}-card`;
      const txId = `malformed-saved-payload-${crypto.randomUUID()}`;
      await database.insert(transactions).values({
        id: txId,
        cardId,
        hashes: [zeroHash],
        payload: { type: "panda", bodies: [{ action: "requested" }] },
      });

      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: txId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              status: "declined",
              declinedReason: "webhook declined",
            },
          },
        },
      });

      await vi.waitFor(() => expect(sendPushNotificationSpy).toHaveBeenCalled());
      expect(response.status).toBe(200);
      expect(sendPushNotificationSpy.mock.calls[0]?.[0]).toMatchObject({
        contents: t("Transaction at {{merchantName}} for {{amount}} rejected: {{reason}}", {
          amount: f(authorization.json.body.spend.localAmount / 100, authorization.json.body.spend.localCurrency),
          merchantName: authorization.json.body.spend.merchantName,
          reason: t("transaction declined"),
        }),
      });
    });

    it("uses a generic reason when the saved payload has no requested body", async () => {
      const sendPushNotificationSpy = sendPushNotificationMock;
      const cardId = `${account2}-card`;
      const txId = `missing-requested-body-${crypto.randomUUID()}`;
      await database.insert(transactions).values({
        id: txId,
        cardId,
        hashes: [zeroHash],
        payload: {
          type: "panda",
          bodies: [{ action: "created", body: { spend: { declinedReason: "merchant_blocked" } } }],
        },
      });

      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: txId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              status: "declined",
              declinedReason: "webhook declined",
            },
          },
        },
      });

      await vi.waitFor(() => expect(sendPushNotificationSpy).toHaveBeenCalled());
      expect(response.status).toBe(200);
      expect(sendPushNotificationSpy.mock.calls[0]?.[0]).toMatchObject({
        contents: t("Transaction at {{merchantName}} for {{amount}} rejected: {{reason}}", {
          amount: f(authorization.json.body.spend.localAmount / 100, authorization.json.body.spend.localCurrency),
          merchantName: authorization.json.body.spend.merchantName,
          reason: t("transaction declined"),
        }),
      });
    });

    it("uses the legacy requested reason when the nested reason is absent", async () => {
      const sendPushNotificationSpy = sendPushNotificationMock;
      const cardId = `${account2}-card`;
      const txId = `legacy-requested-reason-${crypto.randomUUID()}`;
      await database.insert(transactions).values({
        id: txId,
        cardId,
        hashes: [zeroHash],
        payload: {
          type: "panda",
          bodies: [
            {
              action: "requested",
              status: "declined",
              reason: "frozen card",
              body: { spend: { declinedReason: null } },
            },
          ],
        },
      });

      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: txId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              status: "declined",
              declinedReason: "webhook declined",
            },
          },
        },
      });

      await vi.waitFor(() => expect(sendPushNotificationSpy).toHaveBeenCalled());
      expect(response.status).toBe(200);
      expect(sendPushNotificationSpy.mock.calls[0]?.[0]).toMatchObject({
        contents: t("Transaction at {{merchantName}} for {{amount}} rejected: {{reason}}", {
          amount: f(authorization.json.body.spend.localAmount / 100, authorization.json.body.spend.localCurrency),
          merchantName: authorization.json.body.spend.merchantName,
          reason: t("frozen card"),
        }),
      });
    });

    it("hides unknown local reasons for generic provider declines", async () => {
      const sendPushNotificationSpy = sendPushNotificationMock;
      const cardId = `${account2}-card`;
      const txId = `unknown-local-reason-${crypto.randomUUID()}`;
      await database.insert(transactions).values({
        id: txId,
        cardId,
        hashes: [zeroHash],
        payload: {
          type: "panda",
          bodies: [{ action: "requested", status: "declined", body: { spend: { declinedReason: "bad collection" } } }],
        },
      });

      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: txId,
            spend: {
              ...authorization.json.body.spend,
              cardId,
              status: "declined",
              declinedReason: "webhook declined",
            },
          },
        },
      });

      await vi.waitFor(() => expect(sendPushNotificationSpy).toHaveBeenCalled());
      expect(response.status).toBe(200);
      expect(sendPushNotificationSpy.mock.calls[0]?.[0]).toMatchObject({
        contents: t("Transaction at {{merchantName}} for {{amount}} rejected: {{reason}}", {
          amount: f(authorization.json.body.spend.localAmount / 100, authorization.json.body.spend.localCurrency),
          merchantName: authorization.json.body.spend.merchantName,
          reason: t("transaction declined"),
        }),
      });
      expect(captureMessage).not.toHaveBeenCalled();
    });
    it("recovers a local decline reason and ignores duplicate created events", async () => {
      const sendPushNotificationSpy = sendPushNotificationMock;
      const cardId = `${account2}-card`;
      const txId = "local-decline-reason-notification-test";
      const createdEvent = {
        ...authorization.json,
        id: "created-local-decline-reason-notification-test",
        action: "created" as const,
        body: {
          ...authorization.json.body,
          id: txId,
          spend: {
            ...authorization.json.body.spend,
            cardId,
            status: "declined" as const,
            declinedReason: "webhook declined",
          },
        },
      };

      await database.update(cards).set({ status: "FROZEN" }).where(eq(cards.id, cardId));
      expect(
        await appClient.index.$post({
          ...authorization,
          json: {
            ...authorization.json,
            id: "requested-local-decline-reason-notification-test",
            body: { ...authorization.json.body, id: txId, spend: { ...authorization.json.body.spend, cardId } },
          },
        }),
      ).toMatchObject({ status: 403 });
      expect(sendPushNotificationSpy).not.toHaveBeenCalled();

      expect(await appClient.index.$post({ ...authorization, json: createdEvent })).toMatchObject({ status: 200 });
      await vi.waitFor(() => expect(sendPushNotificationSpy).toHaveBeenCalledTimes(1));
      expect(sendPushNotificationSpy.mock.calls[0]?.[0]).toMatchObject({
        contents: t("Transaction at {{merchantName}} for {{amount}} rejected: {{reason}}", {
          amount: f(authorization.json.body.spend.localAmount / 100, authorization.json.body.spend.localCurrency),
          merchantName: authorization.json.body.spend.merchantName,
          reason: t("frozen card"),
        }),
      });

      await appClient.index.$post({ ...authorization, json: createdEvent });
      expect(sendPushNotificationSpy).toHaveBeenCalledTimes(1);
      expect(await database.query.transactions.findFirst({ where: eq(transactions.id, txId) })).toMatchObject({
        payload: {
          bodies: [
            { action: "requested", body: { spend: { declinedReason: "frozenCard" } } },
            { action: "created", body: { spend: { declinedReason: "webhook declined" } } },
          ],
        },
      });
    });

    it("does not notify for declined updated events", async () => {
      const sendPushNotificationSpy = sendPushNotificationMock;
      const txId = `updated-declined-${crypto.randomUUID()}`;
      const updatedEvent = {
        ...authorization.json,
        id: `${txId}-event`,
        action: "updated" as const,
        body: {
          ...authorization.json.body,
          id: txId,
          spend: {
            ...authorization.json.body.spend,
            cardId: `${account2}-card`,
            authorizationUpdateAmount: 100,
            authorizedAt: new Date().toISOString(),
            status: "declined" as const,
            declinedReason: "unknown provider decline",
          },
        },
      };

      await appClient.index.$post({ ...authorization, json: updatedEvent });
      await appClient.index.$post({ ...authorization, json: updatedEvent });

      expect(sendPushNotificationSpy).not.toHaveBeenCalled();
      expect(vi.mocked(captureMessage)).not.toHaveBeenCalled();
      expect(await database.query.transactions.findFirst({ where: eq(transactions.id, txId) })).toMatchObject({
        payload: {
          type: "panda",
          bodies: [
            { action: "updated", status: "declined", body: { spend: { declinedReason: "unknown provider decline" } } },
            { action: "updated", status: "declined", body: { spend: { declinedReason: "unknown provider decline" } } },
          ],
        },
      });
    });

    it.each([
      ["block atm (mcc 6011) transaction exceeding 250.00 usd", "atm limit reached. maximum 250 usd per transaction."],
      [
        "advertising services (mcc 7311) transaction velocity limit reached, more than 40 transactions were attempted within a 24-hour period",
        "advertising limit reached",
      ],
      [
        "atm (mcc 6011) transaction velocity limit reached, more than 3 transactions were attempted within a 24-hour period",
        "atm limit reached",
      ],
      [
        "automatic fuel dispenser velocity limit reached, more than 2 transactions were attempted within a 3-day period",
        "fuel limit reached",
      ],
      ["merchant_blocked", "this merchant is not accepted"],
      ["blocked mcc", "this merchant is not accepted"],
      ["blocked merchant", "this merchant is not accepted"],
      ["card not activated", "card not active"],
      ["card canceled", "card canceled"],
      ["card spending limit exceeded", "card limit exceeded"],
      ["frozencard", "frozen card"], // cspell:ignore frozencard
      ["account credit limit exceeded", "transaction declined"],
      ["cvv mismatch", "transaction declined"],
      ["cvv2 match fail", "transaction declined"],
      ["expiry mismatch", "transaction declined"],
      ["insufficientaccountliquidity", "insufficient funds"], // cspell:ignore insufficientaccountliquidity
      ["insufficient_funds", "insufficient funds"],
      ["invalid pin", "transaction declined"],
      ["invalid pin attempt limit exceeded", "too many invalid pin attempts"],
      ["triggers for transactions from mcc 6050 and 6051", "this merchant is not accepted"],
      ["block transaction from restricted countries [v3-correlation]", "merchants from this country are not accepted"],
      ["webhook timeout", "transaction timed out. try again.", "panda webhook timeout"],
      ["webhook timeout [v3-correlation]", "transaction timed out. try again.", "panda webhook timeout"],
      ["Webhook [v3-correlation]  Timeout", "transaction timed out. try again.", "panda webhook timeout"],
      ["", "transaction declined", false],
      ["webhook declined", "transaction declined", false],
      ["unknown provider decline", "unknown provider decline", true],
      ["unexpected error", "transaction declined", false],
    ])("stores raw %s and notifies with %s", async (...[reason, notification, unknown]) => {
      const sendPushNotificationSpy = sendPushNotificationMock;
      const txId = crypto.randomUUID();

      expect(
        await appClient.index
          .$post({
            ...authorization,
            json: {
              ...authorization.json,
              action: "created",
              body: {
                ...authorization.json.body,
                id: txId,
                spend: {
                  ...authorization.json.body.spend,
                  amount: 700,
                  cardId: `${account2}-card`,
                  status: "declined",
                  declinedReason: reason,
                },
              },
            },
          })
          .then(({ status }) => status),
      ).toBe(200);
      const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, txId) });
      expect(transaction).toMatchObject({
        payload: {
          type: "panda",
          bodies: [{ action: "created", status: "declined", body: { spend: { declinedReason: reason } } }],
        },
      });
      expect(transaction).not.toHaveProperty("payload.bodies[0].reason");
      await vi.waitFor(() => expect(sendPushNotificationSpy).toHaveBeenCalled());
      expect(sendPushNotificationSpy.mock.calls[0]?.[0]).toMatchObject({
        userId: account2,
        headings: t("Card •••• {{lastFour}} purchase rejected", { lastFour: "1234" }),
        contents: t("Transaction at {{merchantName}} for {{amount}} rejected: {{reason}}", {
          amount: f(authorization.json.body.spend.localAmount / 100, authorization.json.body.spend.localCurrency),
          merchantName: authorization.json.body.spend.merchantName,
          reason: t(notification),
        }),
      });
      expect(vi.mocked(captureMessage).mock.calls).toStrictEqual(
        typeof unknown === "string"
          ? [[unknown, { level: "warning" }]]
          : unknown
            ? [["unknown panda decline reason", { level: "warning", tags: { reason } }]]
            : [],
      );
    });

    it("does not send duplicate notifications for concurrent declined transactions", async () => {
      const sendPushNotificationSpy = sendPushNotificationMock;

      const cardId = `${account2}-card`;
      const txId = `concurrent-declined-${crypto.randomUUID()}`;

      const payload = {
        ...authorization,
        json: {
          ...authorization.json,
          action: "created" as const,
          body: {
            ...authorization.json.body,
            id: txId,
            spend: {
              ...authorization.json.body.spend,
              amount: 500,
              cardId,
              status: "declined" as const,
              declinedReason: "unknown provider decline",
            },
          },
        },
      };

      await Promise.all([appClient.index.$post(payload), appClient.index.$post(payload)]);

      expect(sendPushNotificationSpy).toHaveBeenCalledTimes(1);
      expect(vi.mocked(captureMessage)).toHaveBeenCalledExactlyOnceWith("unknown panda decline reason", {
        level: "warning",
        tags: { reason: "unknown provider decline" },
      });
    });

    it("does not send notification for unknown error", async () => {
      const sendPushNotificationSpy = sendPushNotificationMock;
      const txId = crypto.randomUUID();

      vi.spyOn(traceClient, "traceCall").mockRejectedValueOnce(new Error("unexpected trace error"));

      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: txId,
            spend: { ...authorization.json.body.spend, cardId: "card", amount: 100 },
          },
        },
      });

      expect(response.status).toBe(569);
      await expect(response.json()).resolves.toStrictEqual({
        code: "unexpected error",
        rejectionCode: "UNKNOWN",
      });
      expect(sendPushNotificationSpy).not.toHaveBeenCalled();
      expect(captureMessage).not.toHaveBeenCalled();
      expect(await database.query.transactions.findFirst({ where: eq(transactions.id, txId) })).toMatchObject({
        payload: {
          type: "panda",
          bodies: [
            { action: "requested", status: "declined", body: { spend: { declinedReason: "unexpected error" } } },
          ],
        },
      });
    });

    it("stores unexpected error when a non-panda error escapes authorization", async () => {
      const txId = crypto.randomUUID();
      onTestFinished(() => {
        vi.mocked(setTag).mockReset();
      });
      vi.mocked(setTag).mockImplementation((key) => {
        if (key === "exa.mode") throw new Error("unexpected");
      });

      const response = await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          body: {
            ...authorization.json.body,
            id: txId,
            spend: { ...authorization.json.body.spend, cardId: "card", amount: 100 },
          },
        },
      });

      expect(response.status).toBe(569);
      expect(await database.query.transactions.findFirst({ where: eq(transactions.id, txId) })).toMatchObject({
        payload: {
          type: "panda",
          bodies: [
            { action: "requested", status: "declined", body: { spend: { declinedReason: "unexpected error" } } },
          ],
        },
      });
    });

    it("does not add a reason when a created decline has no raw reason", async () => {
      const txId = "created-decline-without-reason";
      await appClient.index.$post({
        ...authorization,
        json: {
          ...authorization.json,
          id: "created-decline-without-reason-event",
          action: "created",
          body: {
            ...authorization.json.body,
            id: txId,
            spend: { ...authorization.json.body.spend, cardId: `${account2}-card`, status: "declined" },
          },
        },
      });

      const transaction = await database.query.transactions.findFirst({ where: eq(transactions.id, txId) });
      expect(transaction?.payload).toMatchObject({
        bodies: [{ action: "created", body: { spend: { status: "declined" } } }],
      });
      expect(transaction).not.toHaveProperty("payload.bodies[0].body.spend.declinedReason");
    });
  });

  async function collateralize() {
    await Promise.all([
      keeper.exaSend(
        { name: "mint", op: "tx.mint" },
        {
          address: usdcAddress,
          abi: mockERC20Abi,
          functionName: "mint",
          args: [account2, 70_000_000n],
        },
      ),
      keeper.exaSend(
        { name: "create account", op: "exa.account" },
        {
          address: exaAccountFactoryAddress,
          abi: exaAccountFactoryAbi,
          functionName: "createAccount",
          args: [0n, [{ x: hexToBigInt(owner2.account.address), y: 0n }]],
        },
      ),
    ]);
    await keeper.exaSend(
      { name: "poke", op: "exa.poke" },
      {
        address: account2,
        abi: exaPluginAbi,
        functionName: "poke",
        args: [marketUSDCAddress],
      },
    );
  }
});

describe("webhooks", () => {
  beforeAll(async () => {
    await database.update(credentials).set({ pandaId: "cred" }).where(eq(credentials.id, "cred"));
  });

  it("enqueues declined transaction webhooks", async () => {
    const id = crypto.randomUUID();
    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        id,
        action: "created",
        body: {
          ...authorization.json.body,
          id: crypto.randomUUID(),
          spend: {
            ...authorization.json.body.spend,
            cardId: "card",
            status: "declined",
            declinedReason: "blocked mcc",
          },
        },
      },
    });

    expect(response.status).toBe(200);
    expect(hookQueue.enqueue).toHaveBeenCalledExactlyOnceWith({ account, tenant: "OP" }, id);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("enqueues negative amount transaction webhooks", async () => {
    const id = crypto.randomUUID();
    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        id,
        action: "created",
        body: {
          ...authorization.json.body,
          id: crypto.randomUUID(),
          spend: { ...authorization.json.body.spend, cardId: "card", amount: -900, localAmount: -900 },
        },
      },
    });

    expect(response.status).toBe(200);
    expect(hookQueue.enqueue).toHaveBeenCalledExactlyOnceWith({ account, tenant: "OP" }, id);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("enqueues card updated webhooks", async () => {
    const id = crypto.randomUUID();
    const response = await appClient.index.$post({
      ...cardUpdated,
      json: { ...cardUpdated.json, id, body: { ...cardUpdated.json.body, tokenWallets: ["Apple"], userId: "cred" } },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
    expect(hookQueue.enqueue).toHaveBeenCalledExactlyOnceWith({ account, tenant: "OP" }, id);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("rejects card updated webhooks of unknown users", async () => {
    const response = await appClient.index.$post({
      ...cardUpdated,
      json: { ...cardUpdated.json, body: { ...cardUpdated.json.body, tokenWallets: ["Apple"] } },
    });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toStrictEqual({ code: "user not found" });
    expect(setUser).not.toHaveBeenCalled();
    expect(hookQueue.enqueue).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("enqueues physical card updated webhooks", async () => {
    const response = await appClient.index.$post({
      ...cardUpdated,
      json: {
        ...cardUpdated.json,
        body: { ...cardUpdated.json.body, type: "physical", tokenWallets: ["Apple"], userId: "cred" },
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
    expect(hookQueue.enqueue).toHaveBeenCalledExactlyOnceWith({ account, tenant: "OP" }, cardUpdated.json.id);
    expect(segment.track).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("skips card notification webhooks", async () => {
    const response = await appClient.index.$post(cardNotification);

    expect(response.status).toBe(200);
    expect(hookQueue.enqueue).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("enqueues user updated webhooks", async () => {
    const events = await listen(account);
    const id = crypto.randomUUID();
    const spans: ReturnType<typeof spanToJSON>[] = [];
    const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
    onTestFinished(() => off?.());
    const response = await startSpan({ name: "hook" }, () =>
      appClient.index.$post({
        ...userUpdated,
        json: { ...userUpdated.json, id, body: { ...userUpdated.json.body, id: "cred" } },
      }),
    );
    const data = spans.find(
      ({ attributes }) => attributes["sentry.origin"] === "auto.http.hono.internal_request",
    )?.attributes;

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
    expect(hookQueue.enqueue).toHaveBeenCalledExactlyOnceWith({ account, tenant: "OP" }, id);
    expect(data?.["panda.application"]).toBe("pending");
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("kyc"));
    expect(captureException).not.toHaveBeenCalled();
  });

  describe("with the shared hook queue", () => {
    const queued = createHookQueue(redis);
    const hook = createPandaHook({ ...dependencies, webhook: queued });
    const client = testClient(hook.app);

    beforeAll(() => hook.ready);
    afterAll(() => queued.close());

    it("enqueues user updated webhooks of base program users", async () => {
      const id = "user-updated-base-program";
      const baseOwner = privateKeyToAccount(generatePrivateKey()).address;
      await database.insert(credentials).values({
        id: "base-hook-user",
        publicKey: new Uint8Array(),
        account: baseOwner,
        factory: baseOwner,
        otherPandaId: "base-hook-user-base",
      });
      const add = vi.spyOn(Queue.prototype, "add");
      onTestFinished(() => add.mockRestore());

      const response = await client.index.$post({
        ...userUpdated,
        json: { ...userUpdated.json, id, body: { ...userUpdated.json.body, id: "base-hook-user-base" } },
      });
      const jobs = await Promise.all(add.mock.results.map(({ value }) => value as Promise<Job<Hook>>));
      const published = jobs.filter((job) => job.id === id);
      onTestFinished(async () => {
        await Promise.all(published.map((job) => job.remove().catch(() => undefined)));
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: baseOwner });
      expect(published.map(({ data }) => data)).toStrictEqual([
        {
          account: baseOwner,
          tenant: "BASE",
          sentryBaggage: expect.any(String) as string,
          sentryTrace: expect.any(String) as string,
        },
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });
  });

  it("rejects user updated webhooks of unknown users", async () => {
    const response = await appClient.index.$post(userUpdated);

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toStrictEqual({ code: "user not found" });
    expect(setUser).not.toHaveBeenCalled();
    expect(hookQueue.enqueue).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("skips dispute webhooks", async () => {
    const response = await appClient.index.$post(dispute);

    expect(response.status).toBe(200);
    expect(hookQueue.enqueue).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("publishes kyc events and tracks the application of updated companies", async () => {
    const events = await listen(account);
    const program = vi.spyOn(panda, "program").mockReturnValue(panda);
    const getCompanyUsers = vi
      .spyOn(panda, "getCompanyUsers")
      .mockResolvedValueOnce([
        { id: "holder", walletAddress: account.toLowerCase() },
        { id: "member" },
        { id: "outsider", walletAddress: privateKeyToAccount(generatePrivateKey()).address },
      ]);
    const response = await appClient.index.$post({
      ...company,
      json: { ...company.json, body: { ...company.json.body, applicationReason: "missing documents" } },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(program).toHaveBeenCalledExactlyOnceWith("BASE");
    expect(getCompanyUsers).toHaveBeenCalledExactlyOnceWith(company.json.body.id);
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("kyc"));
    expect(segment.track).toHaveBeenCalledExactlyOnceWith({
      userId: account,
      event: "CompanyApplicationUpdated",
      messageId: v5(`https://exact.ly/panda-company/${company.json.body.id}/approved/${account}`, v5.URL),
      properties: { source: null, status: "approved", tenant: "personal" },
    });
    expect(hookQueue.enqueue).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("tracks the application for each personal and business credential of the company", async () => {
    const { address } = privateKeyToAccount(generatePrivateKey());
    const member = deriveAddress(exaAccountFactoryAddress, { x: padHex(address), y: zeroHash, salt: business });
    await database.insert(credentials).values([
      {
        id: address,
        publicKey: new Uint8Array(toBytes(address)),
        account: member,
        factory: exaAccountFactoryAddress,
        salt: business,
      },
    ]);
    vi.spyOn(panda, "program").mockReturnValue(panda);
    vi.spyOn(panda, "getCompanyUsers").mockResolvedValueOnce([
      { id: "holder", walletAddress: account },
      { id: "member", walletAddress: member },
    ]);
    const response = await appClient.index.$post(company);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(segment.track).toHaveBeenCalledTimes(2);
    expect(segment.track).toHaveBeenCalledWith({
      userId: account,
      event: "CompanyApplicationUpdated",
      messageId: v5(`https://exact.ly/panda-company/${company.json.body.id}/approved/${account}`, v5.URL),
      properties: { source: null, status: "approved", tenant: "personal" },
    });
    expect(segment.track).toHaveBeenCalledWith({
      userId: member,
      event: "CompanyApplicationUpdated",
      messageId: v5(`https://exact.ly/panda-company/${company.json.body.id}/approved/${member}`, v5.URL),
      properties: { source: null, status: "approved", tenant: "business" },
    });
    expect(hookQueue.enqueue).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    { id: company.json.body.id, name: company.json.body.name },
    { ...company.json.body, applicationStatus: 1 },
  ])("publishes kyc events without tracking company application status $applicationStatus", async (body) => {
    const events = await listen(account);
    vi.spyOn(panda, "program").mockReturnValue(panda);
    vi.spyOn(panda, "getCompanyUsers").mockResolvedValueOnce([{ id: "holder", walletAddress: account }]);
    const response = await appClient.index.$post({ ...company, json: { ...company.json, body } as never });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("kyc"));
    expect(segment.track).not.toHaveBeenCalled();
    expect(hookQueue.enqueue).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    new Error("panda down"),
    new ServiceError("Panda", 503),
    new ServiceError("Panda", 429),
    new ServiceError("Panda", 408),
  ])("retries company webhooks when their users cannot be listed ($message)", async (error) => {
    const events = await listen(account);
    vi.spyOn(panda, "program").mockReturnValue(panda);
    vi.spyOn(panda, "getCompanyUsers").mockRejectedValueOnce(error);
    const response = await appClient.index.$post(company);

    expect(response.status).toBe(569);
    await expect(response.json()).resolves.toStrictEqual({ code: "unexpected error" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
    await flush();
    expect(events).not.toHaveBeenCalled();
    expect(segment.track).not.toHaveBeenCalled();
    expect(hookQueue.enqueue).not.toHaveBeenCalled();
  });

  it("retries company webhooks when their credentials cannot be read", async () => {
    const events = await listen(account);
    const error = new Error("database down");
    vi.spyOn(panda, "program").mockReturnValue(panda);
    vi.spyOn(panda, "getCompanyUsers").mockResolvedValueOnce([{ id: "holder", walletAddress: account }]);
    vi.spyOn(database.query.credentials, "findMany").mockRejectedValueOnce(error);
    const response = await appClient.index.$post(company);

    expect(response.status).toBe(569);
    await expect(response.json()).resolves.toStrictEqual({ code: "unexpected error" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("kyc"));
    expect(segment.track).not.toHaveBeenCalled();
    expect(hookQueue.enqueue).not.toHaveBeenCalled();
  });

  it("acknowledges company webhooks without tracking when no user has a wallet", async () => {
    const events = await listen(account);
    vi.spyOn(panda, "program").mockReturnValue(panda);
    vi.spyOn(panda, "getCompanyUsers").mockResolvedValueOnce([{ id: "holder" }]);
    const findMany = vi.spyOn(database.query.credentials, "findMany");
    const response = await appClient.index.$post(company);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    await flush();
    expect(events).not.toHaveBeenCalled();
    expect(findMany).not.toHaveBeenCalled();
    expect(segment.track).not.toHaveBeenCalled();
    expect(hookQueue.enqueue).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    { error: new Error("panda down"), body: { id: company.json.body.id, name: company.json.body.name } },
    { error: new ServiceError("Panda", 404, '{"error":"NotFoundError"}'), body: company.json.body },
    { error: new ValiError(safeParse(string(), null).issues as [StringIssue]), body: company.json.body },
  ])("acknowledges company webhooks a retry cannot fix ($error.name)", async ({ error, body }) => {
    const events = await listen(account);
    vi.spyOn(panda, "program").mockReturnValue(panda);
    vi.spyOn(panda, "getCompanyUsers").mockRejectedValueOnce(error);
    const response = await appClient.index.$post({ ...company, json: { ...company.json, body } as never });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
    await flush();
    expect(events).not.toHaveBeenCalled();
    expect(segment.track).not.toHaveBeenCalled();
    expect(hookQueue.enqueue).not.toHaveBeenCalled();
  });

  it("retries card updated webhooks that cannot be queued", async () => {
    const error = new Error("queue down");
    hookQueue.enqueue.mockRejectedValueOnce(error);

    const response = await appClient.index.$post({
      ...cardUpdated,
      json: { ...cardUpdated.json, body: { ...cardUpdated.json.body, tokenWallets: ["Apple"], userId: "cred" } },
    });

    expect(response.status).toBe(569);
    await expect(response.json()).resolves.toStrictEqual({ code: "queue down" });
    expect(hookQueue.enqueue).toHaveBeenCalledExactlyOnceWith({ account, tenant: "OP" }, cardUpdated.json.id);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
      level: "error",
      tags: { queue: "hook", job: "hook" },
      extra: { id: cardUpdated.json.id },
    });
  });

  it("retries card updated webhooks that cannot be queued with non-error failures", async () => {
    hookQueue.enqueue.mockRejectedValueOnce("queue unavailable");

    const response = await appClient.index.$post({
      ...cardUpdated,
      json: { ...cardUpdated.json, body: { ...cardUpdated.json.body, tokenWallets: ["Apple"], userId: "cred" } },
    });

    expect(response.status).toBe(569);
    await expect(response.json()).resolves.toStrictEqual({ code: "queue unavailable" });
    expect(hookQueue.enqueue).toHaveBeenCalledExactlyOnceWith({ account, tenant: "OP" }, cardUpdated.json.id);
    expect(captureException).toHaveBeenCalledExactlyOnceWith("queue unavailable", {
      level: "error",
      tags: { queue: "hook", job: "hook" },
      extra: { id: cardUpdated.json.id },
    });
  });

  it("retries declined transaction webhooks that cannot be queued", async () => {
    const error = new Error("queue down");
    hookQueue.enqueue.mockRejectedValueOnce(error);

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "created",
        body: {
          ...authorization.json.body,
          id: crypto.randomUUID(),
          spend: {
            ...authorization.json.body.spend,
            cardId: "card",
            status: "declined",
            declinedReason: "blocked mcc",
          },
        },
      },
    });

    expect(response.status).toBe(569);
    await expect(response.json()).resolves.toStrictEqual({ code: "queue down" });
    expect(hookQueue.enqueue).toHaveBeenCalledExactlyOnceWith({ account, tenant: "OP" }, authorization.json.id);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
      level: "error",
      tags: { queue: "hook", job: "hook" },
      extra: { id: authorization.json.id },
    });
  });

  it("retries declined transaction webhooks that cannot be queued with non-error failures", async () => {
    hookQueue.enqueue.mockRejectedValueOnce("queue unavailable");

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "created",
        body: {
          ...authorization.json.body,
          id: crypto.randomUUID(),
          spend: {
            ...authorization.json.body.spend,
            cardId: "card",
            status: "declined",
            declinedReason: "blocked mcc",
          },
        },
      },
    });

    expect(response.status).toBe(569);
    await expect(response.json()).resolves.toStrictEqual({ code: "queue unavailable" });
    expect(hookQueue.enqueue).toHaveBeenCalledExactlyOnceWith({ account, tenant: "OP" }, authorization.json.id);
    expect(captureException).toHaveBeenCalledExactlyOnceWith("queue unavailable", {
      level: "error",
      tags: { queue: "hook", job: "hook" },
      extra: { id: authorization.json.id },
    });
  });

  it("retries negative amount transaction webhooks that cannot be queued", async () => {
    const error = new Error("queue down");
    hookQueue.enqueue.mockRejectedValueOnce(error);

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "created",
        body: {
          ...authorization.json.body,
          id: crypto.randomUUID(),
          spend: { ...authorization.json.body.spend, cardId: "card", amount: -900, localAmount: -900 },
        },
      },
    });

    expect(response.status).toBe(569);
    await expect(response.json()).resolves.toStrictEqual({ code: "queue down" });
    expect(hookQueue.enqueue).toHaveBeenCalledExactlyOnceWith({ account, tenant: "OP" }, authorization.json.id);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
      level: "error",
      tags: { queue: "hook", job: "hook" },
      extra: { id: authorization.json.id },
    });
  });

  it("retries negative amount transaction webhooks that cannot be queued with non-error failures", async () => {
    hookQueue.enqueue.mockRejectedValueOnce("queue unavailable");

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "created",
        body: {
          ...authorization.json.body,
          id: crypto.randomUUID(),
          spend: { ...authorization.json.body.spend, cardId: "card", amount: -900, localAmount: -900 },
        },
      },
    });

    expect(response.status).toBe(569);
    await expect(response.json()).resolves.toStrictEqual({ code: "queue unavailable" });
    expect(hookQueue.enqueue).toHaveBeenCalledExactlyOnceWith({ account, tenant: "OP" }, authorization.json.id);
    expect(captureException).toHaveBeenCalledExactlyOnceWith("queue unavailable", {
      level: "error",
      tags: { queue: "hook", job: "hook" },
      extra: { id: authorization.json.id },
    });
  });

  it("retries zero collection webhooks that cannot be queued", async () => {
    const error = new Error("queue down");
    hookQueue.enqueue.mockRejectedValueOnce(error);
    const id = "zero-collection-enqueue-failure";
    await database
      .insert(transactions)
      .values([{ id, cardId: "card", hashes: [zeroHash], payload: { bodies: [], type: "panda" } }]);

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "updated",
        body: {
          ...authorization.json.body,
          id,
          spend: {
            ...authorization.json.body.spend,
            authorizationUpdateAmount: 0,
            authorizedAt: new Date().toISOString(),
            cardId: "card",
          },
        },
      },
    });

    expect(response.status).toBe(569);
    await expect(response.json()).resolves.toStrictEqual({ code: "queue down" });
    expect(hookQueue.enqueue).toHaveBeenCalledExactlyOnceWith({ account, tenant: "OP" }, authorization.json.id);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
      level: "error",
      tags: { queue: "hook", job: "hook" },
      extra: { id: authorization.json.id },
    });
  });

  it("retries zero collection webhooks that cannot be queued with non-error failures", async () => {
    hookQueue.enqueue.mockRejectedValueOnce("queue unavailable");
    const id = "zero-collection-enqueue-non-error";
    await database
      .insert(transactions)
      .values([{ id, cardId: "card", hashes: [zeroHash], payload: { bodies: [], type: "panda" } }]);

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "updated",
        body: {
          ...authorization.json.body,
          id,
          spend: {
            ...authorization.json.body.spend,
            authorizationUpdateAmount: 0,
            authorizedAt: new Date().toISOString(),
            cardId: "card",
          },
        },
      },
    });

    expect(response.status).toBe(569);
    await expect(response.json()).resolves.toStrictEqual({ code: "queue unavailable" });
    expect(hookQueue.enqueue).toHaveBeenCalledExactlyOnceWith({ account, tenant: "OP" }, authorization.json.id);
    expect(captureException).toHaveBeenCalledExactlyOnceWith("queue unavailable", {
      level: "error",
      tags: { queue: "hook", job: "hook" },
      extra: { id: authorization.json.id },
    });
  });

  it("captures receipt enqueue failures", async () => {
    const error = new Error("queue down");
    hookQueue.enqueue.mockRejectedValueOnce(error);
    // @ts-expect-error mock implementation
    vi.spyOn(keeper, "exaSend").mockImplementation(async (...args) => {
      await args[2]?.onReceipt?.({
        ...receipt,
        blockNumber: 69n,
        logs: [],
        transactionHash: zeroHash,
      } as TransactionReceipt);
    });
    const cardId = "receipt-enqueue-failure";
    await database
      .insert(cards)
      .values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "4321", mode: 0 }]);

    const response = await appClient.index.$post({
      ...authorization,
      json: {
        ...authorization.json,
        action: "created",
        body: { ...authorization.json.body, id: cardId, spend: { ...authorization.json.body.spend, cardId } },
      },
    });

    expect(response.status).toBe(200);
    expect(hookQueue.enqueue).toHaveBeenCalledExactlyOnceWith(
      { account, receipt: { blockNumber: 69, chainId: chain.id, transactionHash: zeroHash }, tenant: "OP" },
      authorization.json.id,
    );
    await vi.waitFor(() =>
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        level: "error",
        tags: { queue: "hook", job: "hook" },
        extra: { id: authorization.json.id },
      }),
    );
  });
});

describe("sentry events", () => {
  beforeAll(async () => {
    await database.update(credentials).set({ pandaId: "cred" }).where(eq(credentials.id, "cred"));
  });

  it("redacts personal fields of a failed user webhook and keeps the rest", async () => {
    const json = { ...userUpdated.json, body: { ...userUpdated.json.body, id: "cred" } };
    hookQueue.enqueue.mockRejectedValueOnce(new Error("queue down"));

    const { status, events, spans } = await exported(json, ({ type }) => type === undefined);

    expect(status).toBe(569);
    const event = events.find(({ type }) => type === undefined);
    const body = {
      ...json,
      body: {
        ...json.body,
        firstName: "[redacted]",
        lastName: "[redacted]",
        email: "[redacted]",
        applicationExternalVerificationLink: "[redacted]",
        applicationCompletionLink: "[redacted]",
      },
    };
    expect(JSON.parse(String(event?.request?.data))).toStrictEqual(body);
    expect(event?.contexts?.panda).toStrictEqual(body);
    expect(JSON.parse(String(served(spans)?.attributes["http.request.body.data"]?.value))).toStrictEqual(body);
    for (const value of personal) expect(JSON.stringify({ events, spans })).not.toContain(value);
  });

  it("redacts personal fields of a rejected transaction in the body and the validation context", async () => {
    const { amount, ...spend } = authorization.json.body.spend;
    const payload = { ...authorization.json, body: { ...authorization.json.body, spend } };

    const { status, events, spans } = await exported(payload, ({ type }) => type === undefined);

    expect(amount).toBe(900);
    expect(status).toBe(400);
    const event = events.find(({ type }) => type === undefined);
    const redacted = {
      ...payload,
      body: {
        ...payload.body,
        spend: { ...spend, userEmail: "[redacted]", userFirstName: "[redacted]", userLastName: "[redacted]" },
      },
    };
    expect(JSON.parse(String(event?.request?.data))).toStrictEqual(redacted);
    for (const value of personal) expect(JSON.stringify({ events, spans })).not.toContain(value);
  });

  it("redacts the value of a personal field of the wrong shape in the validation issues", async () => {
    const payload = { ...userUpdated.json, body: { ...userUpdated.json.body, firstName: 1_234_567 } };

    const { status, events, spans } = await exported(payload, ({ type }) => type === undefined);

    expect(status).toBe(400);
    const event = events.find(({ type }) => type === undefined);
    expect(event?.contexts?.validation).toMatchObject({
      issues: [{ input: "[redacted]", received: "[redacted]", message: "[redacted]" }],
      flatten: { nested: { "body.firstName": "[redacted]" } },
    });
    expect(JSON.stringify({ events, spans })).not.toContain("1234567");
  });

  it("redacts a stringified body in error contexts and keeps network addresses", async () => {
    const json = { ...userUpdated.json, body: { ...userUpdated.json.body, id: "cred" } };
    hookQueue.enqueue.mockRejectedValueOnce(
      new DrizzleQueryError(
        "insert into transactions",
        [JSON.stringify(json)],
        Object.assign(new Error("connect ECONNREFUSED"), {
          syscall: "connect",
          address: "10.0.0.5",
          port: 5432,
          at: new Date(0),
          detail: `${JSON.stringify({ email: "mail@mail.com", pad: "x".repeat(20) }).slice(0, 40)}...`,
          encoded: JSON.stringify(JSON.stringify({ email: "mail@mail.com" })),
          large: '{ "id": 12345678901234567890 }',
          native: "[native code]",
          path: ["queue", 0],
          value: 1,
        }),
      ),
    );

    const { status, events, spans } = await exported(json, ({ type }) => type === undefined);

    expect(status).toBe(569);
    const event = events.find(({ type }) => type === undefined);
    expect(JSON.stringify(event?.contexts)).toContain("insert into transactions");
    expect(event?.contexts).toMatchObject({
      "cause 1: Error": {
        address: "10.0.0.5",
        at: new Date(0).toISOString(),
        detail: "[redacted]",
        encoded: JSON.stringify(JSON.stringify({ email: "[redacted]" })),
        large: '{ "id": 12345678901234567890 }',
        native: "[native code]",
        path: ["queue", 0],
        value: 1,
      },
    });
    for (const value of personal) expect(JSON.stringify({ events, spans })).not.toContain(value);
  });

  it("redacts union issues under a personal field", async () => {
    const { amount, ...spend } = authorization.json.body.spend;
    const payload = { ...authorization.json, body: { ...authorization.json.body, spend } };
    const { issues } = safeParse(object({ email: union([number(), literal("x")]) }), { email: "mail@mail.com" });

    const { status, events, spans } = await exported(payload, ({ type }) => type === undefined, {
      name: "UnionIssues",
      processEvent: (event) =>
        event.type === undefined ? { ...event, contexts: { ...event.contexts, union: { issues } } } : event,
    });

    expect(amount).toBe(900);
    expect(status).toBe(400);
    const event = events.find(({ type }) => type === undefined);
    expect(event?.contexts?.union).toMatchObject({ issues: [{ input: "[redacted]", issues: "[redacted]" }] });
    for (const value of personal) expect(JSON.stringify({ events, spans })).not.toContain(value);
  });

  it("redacts an event without contexts", async () => {
    const { amount, ...spend } = authorization.json.body.spend;
    const payload = { ...authorization.json, body: { ...authorization.json.body, spend } };

    const { status, events, spans } = await exported(payload, ({ type }) => type === undefined, {
      name: "DropContexts",
      processEvent: ({ contexts, ...event }) => (event.type === undefined ? event : { ...event, contexts }),
    });

    expect(amount).toBe(900);
    expect(status).toBe(400);
    const event = events.find(({ type }) => type === undefined);
    expect(JSON.parse(String(event?.request?.data))).toMatchObject({
      body: { spend: { userEmail: "[redacted]", userFirstName: "[redacted]", userLastName: "[redacted]" } },
    });
    for (const value of personal) expect(JSON.stringify({ events, spans })).not.toContain(value);
  });

  it("redacts postal addresses and phones of a rejected company and keeps onchain addresses", async () => {
    const payload = {
      ...company.json,
      id: 1,
      body: {
        ...company.json.body,
        address: { line1: "Fake Street 123", postalCode: "1000" },
        representatives: [{ address: "Fake Street 123, 1000" }],
        registeredOffice: { line1: "Fake Street 123", line2: "Floor 2", postalCode: "1000", country: "AR" },
        shipping: { line1: "Fake Street 123", city: "Buenos Aires" },
        billing: { line1: "Fake Street 123", city: "Buenos Aires" },
        contact: { phoneCountryCode: "54", phoneNumber: "11 4321-8765" },
        wallet: { address: account },
      },
    };

    const { status, events, spans } = await exported(payload, ({ type }) => type === undefined);

    expect(status).toBe(400);
    const event = events.find(({ type }) => type === undefined);
    const body = {
      ...payload,
      body: {
        ...payload.body,
        address: "[redacted]",
        representatives: [{ address: "[redacted]" }],
        registeredOffice: { line1: "[redacted]", line2: "[redacted]", postalCode: "[redacted]", country: "AR" },
        shipping: "[redacted]",
        billing: "[redacted]",
        contact: { phoneCountryCode: "[redacted]", phoneNumber: "[redacted]" },
        wallet: { address: account },
      },
    };
    expect(JSON.parse(String(event?.request?.data))).toStrictEqual(body);
    expect(JSON.parse(String(served(spans)?.attributes["http.request.body.data"]?.value))).toStrictEqual(body);
    for (const value of ["Fake Street", "Floor 2", "Buenos Aires", "11 4321-8765"]) {
      expect(JSON.stringify({ events, spans })).not.toContain(value);
    }
  });

  it("redacts postal addresses and phones and keeps onchain addresses", async () => {
    vi.spyOn(panda, "program").mockReturnValue(panda);
    vi.spyOn(panda, "getCompanyUsers").mockResolvedValueOnce([]);
    const payload = {
      ...company.json,
      body: {
        ...company.json.body,
        address: { line1: "Fake Street 123", postalCode: "1000" },
        representatives: [{ address: "Fake Street 123, 1000" }],
        registeredOffice: { line1: "Fake Street 123", line2: "Floor 2", postalCode: "1000", country: "AR" },
        shipping: { line1: "Fake Street 123", city: "Buenos Aires" },
        billing: { line1: "Fake Street 123", city: "Buenos Aires" },
        contact: { phoneCountryCode: "54", phoneNumber: "11 4321-8765" },
        wallet: { address: account },
      },
    };

    const { status, events, spans } = await exported(payload);

    expect(status).toBe(200);
    expect(JSON.parse(String(served(spans)?.attributes["http.request.body.data"]?.value))).toStrictEqual({
      ...payload,
      body: {
        ...payload.body,
        address: "[redacted]",
        representatives: [{ address: "[redacted]" }],
        registeredOffice: { line1: "[redacted]", line2: "[redacted]", postalCode: "[redacted]", country: "AR" },
        shipping: "[redacted]",
        billing: "[redacted]",
        contact: { phoneCountryCode: "[redacted]", phoneNumber: "[redacted]" },
        wallet: { address: account },
      },
    });
    for (const value of ["Fake Street", "Floor 2", "Buenos Aires", "11 4321-8765"]) {
      expect(JSON.stringify({ events, spans })).not.toContain(value);
    }
  });

  it("redacts personal fields of a transaction webhook on every span", async () => {
    const { spans } = await exported(authorization.json);

    const bodies = spans.flatMap(({ attributes }) => {
      const body = attributes["http.request.body.data"]?.value;
      return typeof body === "string" ? [JSON.parse(body) as unknown] : [];
    });
    expect(bodies.length).toBeGreaterThan(1);
    for (const body of bodies) {
      expect(body).toMatchObject({
        body: { spend: { userEmail: "[redacted]", userFirstName: "[redacted]", userLastName: "[redacted]" } },
      });
    }
    for (const value of personal) expect(JSON.stringify(spans)).not.toContain(value);
  });

  it.each([
    [
      "payment route",
      {
        resource: "paymentRoute",
        action: "updated",
        body: {
          ...activeRoute("route-id", "hook-pa-7"),
          userId: "cred",
          source: { currency: "usd", rail: "ach" },
          destination: { currency: "usdc", rail: "optimism", address: { type: "onchain", address: account } },
          depositAddresses: [
            {
              type: "fiat",
              rail: "ach",
              beneficiaryName: "Jane Roe",
              beneficiaryAddress: "742 Evergreen Terrace",
              accountNumber: "707387634773",
              routingNumber: "043087080",
            },
            { type: "fiat", rail: "mx_spei", beneficiaryName: "Jane Roe", clabeNumber: "002010077777777771" },
            { type: "fiat", rail: "br_pix", beneficiaryName: "Jane Roe", pixKey: "jane@pix.example" },
          ],
        },
        id: "webhook-id",
      },
      {
        depositAddresses: [
          {
            type: "fiat",
            rail: "ach",
            beneficiaryName: "[redacted]",
            beneficiaryAddress: "[redacted]",
            accountNumber: "[redacted]",
            routingNumber: "[redacted]",
          },
          { type: "fiat", rail: "mx_spei", beneficiaryName: "[redacted]", clabeNumber: "[redacted]" },
          { type: "fiat", rail: "br_pix", beneficiaryName: "[redacted]", pixKey: "[redacted]" },
        ],
      },
    ],
    [
      "micro deposit",
      {
        resource: "microDeposit",
        action: "created",
        body: { id: "route-id", originatorName: "Jane Roe", amount: "0.32" },
        id: "webhook-id",
      },
      { originatorName: "[redacted]", amount: "0.32" },
    ],
    [
      "transfer",
      {
        resource: "transactionTransfer",
        action: "created",
        body: {
          id: "transfer-id",
          transfer: {
            userId: "cred",
            status: "processing",
            source: {
              amount: "100.00",
              currency: "usd",
              rail: "ach",
              originator: "Jane Roe",
              originatorAccount: { accountNumber: "707387634773" },
              memo: "ACH Credit Jane Roe",
            },
            destination: { amount: "100.00", currency: "usdc", address: { type: "onchain", address: account } },
          },
        },
        id: "webhook-id",
      },
      {
        transfer: {
          source: { originator: "[redacted]", originatorAccount: "[redacted]", memo: "[redacted]", amount: "100.00" },
        },
      },
    ],
  ])("redacts bank details of a %s webhook", async (_, payload, redacted) => {
    vi.spyOn(panda, "program").mockReturnValue(panda);
    vi.spyOn(panda, "getTransfers").mockResolvedValue([]);
    vi.spyOn(panda, "getPaymentRoutes").mockResolvedValue([]);
    vi.spyOn(panda, "getPaymentAccounts").mockResolvedValue([]);

    const { events, spans } = await exported(payload);

    expect(JSON.parse(String(served(spans)?.attributes["http.request.body.data"]?.value))).toMatchObject({
      body: redacted,
    });
    for (const value of ["Jane Roe", "Evergreen", "707387634773", "002010077777777771", "jane@pix.example"]) {
      expect(JSON.stringify({ events, spans })).not.toContain(value);
    }
  });
});

const personal = ["David", "Mayer", "mail@mail.com", "CiQAmdPUf"];

async function exported(json: object | string, match?: (event: Event) => boolean, ...extra: Integration[]) {
  const events: Event[] = [];
  const spans: SerializedStreamedSpan[] = [];
  const isolation = getIsolationScope();
  for (const key of Object.keys(isolation.getScopeData().contexts)) isolation.setContext(key, null);
  const previous = getClient();
  if (!previous) throw new Error("no client");
  const client = new NodeClient({
    ...previous.getOptions(),
    integrations: [
      ...previous.getOptions().integrations.filter(({ name }) => ["ErrorCauses", "ExtraErrorData"].includes(name)),
      requestDataIntegration(),
      nodeContextIntegration(),
      httpServerSpansIntegration({ ignoreStatusCodes: [] }),
      ...extra,
    ],
    dsn: "https://key@sentry.test/1",
    transport: (options) =>
      createTransport(options, ({ body }) => {
        for (const [{ type }, item] of parseEnvelope(body)[1]) {
          if (type === "event") events.push(item as Event);
          if (type === "span") spans.push(...(item as SerializedStreamedSpanContainer).items);
        }
        return Promise.resolve({});
      }),
  });
  client.init();
  setCurrentClient(client);
  const server = serve({ fetch: new Hono().route("/hooks/panda", app).fetch, port: 0 });
  onTestFinished(async () => {
    setCurrentClient(previous);
    server.close();
    await client.close();
  });
  await once(server, "listening");
  const response = await startNewTrace(() =>
    fetch(`http://localhost:${(server.address() as AddressInfo).port}/hooks/panda`, {
      method: "POST",
      headers: { "content-type": "application/json", signature: "panda-signature" },
      body: typeof json === "string" ? json : JSON.stringify(json),
    }),
  );
  await vi.waitFor(() => {
    if (!served(spans) || (match && !events.some((event) => match(event)))) {
      throw new Error("not exported");
    }
  });
  return { status: response.status, events, spans };
}

function served(spans: SerializedStreamedSpan[]) {
  return spans.find(({ name }) => name === "POST /hooks/panda");
}

function purchase(
  { authorizedAt, cardId, user }: { authorizedAt: string; cardId: string; user: string },
  amount: number,
  action: "created" | "requested" = "requested",
) {
  return appClient.index.$post({
    ...authorization,
    json: {
      ...authorization.json,
      action,
      body: {
        ...authorization.json.body,
        id: cardId,
        spend: { ...authorization.json.body.spend, amount, authorizedAt, cardId, userId: user },
      },
    },
  });
}

const authorization = {
  header: { signature: "panda-signature" },
  json: {
    resource: "transaction",
    action: "requested",
    id: "abcdef-123456",
    body: {
      id: "31eaa81e-ffd9-4a2e-97eb-dccbc5f029d7",
      type: "spend",
      spend: {
        amount: 900,
        authorizedAmount: 900,
        cardId: "543c1771-beae-4f26-b662-44ea48b40dc6",
        cardType: "virtual",
        currency: "usd",
        localAmount: 900,
        localCurrency: "usd",
        merchantCategory: "food",
        merchantCategoryCode: "FOOD",
        merchantCity: "buenos aires",
        merchantCountry: "AR",
        merchantName: "99999",
        merchantId: "550e8400-e29b-41d4-a716-446655440000",
        status: "pending",
        userEmail: "mail@mail.com",
        userFirstName: "David",
        userId: "2cf0c886-f7c0-40f3-a8cd-3c4ab3997b66",
        userLastName: "Mayer",
      },
    },
  },
} as const;

const cardUpdated = {
  header: { signature: "panda-signature" },
  json: {
    id: "31740000-bd68-40c8-a400-5a0131f58800",
    resource: "card",
    action: "updated",
    body: {
      id: "f3d8a9c2-4e7b-4a1c-9f2e-8d5c6b3a7e9f",
      userId: "a1b2c3d4-5e6f-7a8b-9c0d-1e2f3a4b5c6d",
      type: "virtual",
      status: "active",
      limit: { amount: 1_000_000, frequency: "per7DayPeriod" },
      last4: "7392",
      expirationMonth: "11",
      expirationYear: "2029",
      tokenWallets: ["Apple"],
    },
  },
} as const;

const cardNotification = {
  header: { signature: "panda-signature" },
  json: {
    id: "5d3f8c21-7a4e-4b9d-8e2f-6c1a9b0d4e70",
    resource: "card",
    action: "notification",
    body: {
      id: "9b8a7c6d-5e4f-3a2b-1c0d-9e8f7a6b5c4d",
      card: { id: "f3d8a9c2-4e7b-4a1c-9f2e-8d5c6b3a7e9f", userId: "a1b2c3d4-5e6f-7a8b-9c0d-1e2f3a4b5c6d" },
      tokenWallet: "Apple",
      reasonCode: "PROVISIONING_DECLINED",
    },
  },
} as const;

const dispute = {
  header: { signature: "panda-signature" },
  json: {
    id: "7c2e4f8a-1b3d-4c5e-9f0a-2d4b6e8c0a1f",
    resource: "dispute",
    action: "created",
    body: { id: "dispute-1" },
  },
} as const;

const company = {
  header: { signature: "panda-signature" },
  json: {
    id: "c3b3cb1f-876f-47c0-88e8-77eac334afcd",
    resource: "company",
    action: "updated",
    body: {
      applicationReason: "",
      applicationStatus: "approved",
      id: "919ebe17-4e6f-49da-b3b4-0b57efe95cbf",
      name: "Exa Labs SAS",
    },
  },
} as const;

const userUpdated = {
  header: { signature: "panda-signature" },
  json: {
    id: "bdc87700-bf6d-4d7d-ac29-3effb06e3000",
    resource: "user",
    action: "updated",
    body: {
      id: "0e3c467c-01e3-4fe8-8778-1c88e02fd000",
      firstName: "David",
      lastName: "Mayer",
      email: "mail@mail.com",
      isActive: true,
      isTermsOfServiceAccepted: true,
      applicationStatus: "pending",
      applicationExternalVerificationLink: {
        url: "https://cardmemberportal.com/kyc",
        params: {
          userId: "0e3c467",
          signature: "CiQAmdPUf",
        },
      },
      applicationCompletionLink: {
        url: "https://cardmemberportal.com/kyc",
        params: {
          userId: "0e3c467",
          signature: "CiQAmdPUf",
        },
      },
      applicationReason: "COMPROMISED_PERSONS, PEP",
    },
  },
} as const;

const receipt = {
  status: "success",
  blockHash: zeroHash,
  blockNumber: 0n,
  contractAddress: undefined,
  cumulativeGasUsed: 0n,
  effectiveGasPrice: 0n,
  from: zeroAddress,
  gasUsed: 0n,
  logs: [],
  logsBloom: "0x",
  to: null,
  transactionHash: "0x",
  transactionIndex: 0,
  type: "0x0",
} as const;

const callFrame = {
  type: "CALL",
  from: "",
  to: "",
  gas: "0x",
  gasUsed: "0x",
  input: "0x",
} as const;

function usdcToAddress(purchaseReceipt: TransactionReceipt, address: Address) {
  return purchaseReceipt.logs
    .filter((l) => l.address.toLowerCase() === usdcAddress.toLowerCase())
    .map((l) => decodeEventLog({ abi: erc20Abi, eventName: "Transfer", topics: l.topics, data: l.data }))
    .filter((l) => l.args.to === address)
    .reduce((total, l) => total + l.args.value, 0n);
}

function failTransactionWrites(times: number, code = "08006") {
  const insert = database.insert.bind(database);
  let failures = 0;
  return vi.spyOn(database, "insert").mockImplementation(((table: Parameters<typeof insert>[0]) => {
    if (table === transactions && failures++ < times) {
      throw new DrizzleQueryError("insert", [], Object.assign(new Error("write failed"), { code }));
    }
    return insert(table);
  }) as typeof database.insert);
}

async function failCreated(cardId: string, amount: number) {
  const authorizedAt = failedAt();
  await database.insert(cards).values([{ id: cardId, credentialId: "cred", tenant: "OP", lastFour: "9999", mode: 0 }]);
  const json = {
    ...authorization.json,
    action: "created" as const,
    body: {
      ...authorization.json.body,
      id: cardId,
      spend: { ...authorization.json.body.spend, cardId, amount, localAmount: amount, authorizedAt },
    },
  };
  const writes = failTransactionWrites(4);
  const response = await appClient.index.$post({ ...authorization, json });
  writes.mockRestore();
  expect(response.status).toBe(569);
  await expect(database.query.transactions.findFirst({ where: eq(transactions.id, cardId) })).resolves.toBeUndefined();
  return { json, authorizedAt };
}

let past = Math.floor(Date.now() / 1000);
function failedAt() {
  return new Date((past -= 3600) * 1000).toISOString();
}

async function ledger(amount: bigint, authorizedAt: string) {
  const logs = await publicClient.getContractEvents({
    abi: issuerCheckerAbi,
    eventName: "Collected",
    address: issuerCheckerAddress,
    args: { account },
    fromBlock: 0n,
    strict: true,
  });
  return logs.filter(
    ({ args }) =>
      args.amount === amount && args.timestamp === BigInt(Math.floor(new Date(authorizedAt).getTime() / 1000)),
  );
}

function rows(record?: { hashes: string[]; payload: unknown }) {
  return parse(
    object({
      bodies: array(
        looseObject({ action: string(), chainId: number(), collected: string(), id: string(), signed: number() }),
      ),
    }),
    record?.payload,
  )
    .bodies.map(({ action, chainId, collected, id, signed }, index) => ({
      action,
      chainId,
      collected,
      hash: record?.hashes[index],
      id,
      signed,
    }))
    .toSorted((a, b) => String(a.hash).localeCompare(String(b.hash)));
}

function borrowMaturities(borrowReceipt: TransactionReceipt) {
  return parseEventLogs({ abi: marketAbi, eventName: "BorrowAtMaturity", logs: borrowReceipt.logs })
    .map(({ args }) => args.maturity)
    .toSorted((a, b) => Number(a - b));
}

function openMaturity() {
  const now = Math.floor(Date.now() / 1000);
  const next = now - (now % MATURITY_INTERVAL) + MATURITY_INTERVAL;
  return BigInt(next - now < MIN_BORROW_INTERVAL ? next + MATURITY_INTERVAL : next);
}

function usdcToCollector(purchaseReceipt: TransactionReceipt) {
  return usdcToAddress(purchaseReceipt, parse(Address, "0xDb90CDB64CfF03f254e4015C4F705C3F3C834400"));
}

async function collectSpend(cardId: string, amount: number, authorizedAt?: string) {
  return [
    await appClient.index
      .$post({
        ...authorization,
        json: {
          ...authorization.json,
          action: "created",
          body: {
            ...authorization.json.body,
            id: cardId,
            spend: { ...authorization.json.body.spend, amount, cardId, authorizedAt },
          },
        },
      })
      .then(({ status }) => status),
    usdcToCollector(
      await database.query.transactions
        .findFirst({ where: eq(transactions.id, cardId) })
        .then((transaction) =>
          publicClient.waitForTransactionReceipt({ hash: transaction?.hashes[0] as Hex, confirmations: 0 }),
        ),
    ),
  ];
}

async function authorize(cardId: string, amount: number) {
  const { status } = await appClient.index.$post({
    ...authorization,
    json: {
      ...authorization.json,
      body: {
        ...authorization.json.body,
        id: `${cardId}-authorization`,
        spend: { ...authorization.json.body.spend, amount, cardId },
      },
    },
  });
  return status;
}

async function rotate() {
  const [admin] = await anvilClient.getAddresses();
  if (!admin) throw new Error("no admin");
  const setIssuer = async (address: Hex) => {
    const { blockNumber } = await anvilClient.waitForTransactionReceipt({
      hash: await anvilClient.writeContract({
        account: admin,
        chain: anvilClient.chain,
        address: issuerCheckerAddress,
        abi: issuerCheckerAbi,
        functionName: "setIssuer",
        args: [address],
        gas: 100_000n,
      }),
    });
    return anvilClient.getBlock({ blockNumber }).then(({ timestamp }) => timestamp);
  };
  const timestamp = await setIssuer(privateKeyToAccount(generatePrivateKey()).address);
  onTestFinished(async () => {
    await setIssuer(issuer.address);
  });
  return timestamp;
}

async function execute(calldata: Hex) {
  return anvilClient.waitForTransactionReceipt({
    hash: await owner.writeContract({
      address: account,
      functionName: "execute",
      args: [account, 0n, calldata],
      abi: [...exaPluginAbi, ...issuerCheckerAbi, ...upgradeableModularAccountAbi, ...auditorAbi, ...marketAbi],
    }),
  });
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

function spendFromPayload(
  payload: unknown,
  action: "completed" | "created" | "updated" = "created",
): undefined | { amount?: number; authorizedAmount?: number; cardId?: string } {
  if (!payload || typeof payload !== "object" || !("bodies" in payload)) return undefined;
  const bodies = (payload as { bodies?: unknown }).bodies;
  if (!Array.isArray(bodies)) return undefined;
  for (const entry of bodies) {
    if (!entry || typeof entry !== "object" || !("action" in entry) || !("body" in entry)) continue;
    if ((entry as { action?: unknown }).action !== action) continue;
    const body = (entry as { body?: unknown }).body;
    if (!body || typeof body !== "object" || !("spend" in body)) continue;
    const spend = (body as { spend?: unknown }).spend;
    if (!spend || typeof spend !== "object") continue;
    const data = spend as { amount?: unknown; authorizedAmount?: unknown; cardId?: unknown };
    const value: { amount?: number; authorizedAmount?: number; cardId?: string } = {};
    if (typeof data.amount === "number") value.amount = data.amount;
    if (typeof data.authorizedAmount === "number") value.authorizedAmount = data.authorizedAmount;
    if (typeof data.cardId === "string") value.cardId = data.cardId;
    if ("amount" in value || "authorizedAmount" in value || "cardId" in value) return value;
  }
  return undefined;
}

const userResponseTemplate = {
  id: "some-id",
  isActive: true,
  firstName: "John",
  lastName: "Doe",
  email: "john.doe@example.com",
  phoneCountryCode: "+1",
  phoneNumber: "1234567890",
  applicationStatus: "approved",
  applicationReason: "",
} as const;

function spyRiskSpan() {
  const assessed = Promise.withResolvers<[string | undefined, Record<string, unknown>]>();
  const off = getClient()?.on("spanEnd", (span) => {
    const { attributes } = spanToJSON(span);
    const op = attributes["sentry.op"];
    if (typeof op !== "string" || !op.startsWith("tx.risk.")) return;
    assessed.resolve([
      op,
      {
        "exa.level": attributes["exa.level"],
        "exa.score": attributes["exa.score"],
        "exa.status": attributes["exa.status"],
        "exa.aml": attributes["exa.aml"],
      },
    ]);
  });
  onTestFinished(() => off?.());
  return assessed.promise;
}

vi.mock("@sentry/core", { spy: true });
vi.mock("@sentry/node", { spy: true });
const pandaLogger = vi.hoisted(() => vi.fn());

vi.mock("debug", () => {
  const createDebug = vi.fn((namespace: string) => {
    if (namespace === "exa:panda") return pandaLogger;
    return vi.fn();
  });
  return { default: createDebug };
});

afterEach(async () => {
  vi.restoreAllMocks();
  await redis.del(liquidity(authorization.json.body.spend.userId));
});

afterAll(() => Promise.all([refund.close(), hookQueue.close()]));

function amountHash(amount: bigint) {
  return padHex(toHex(amount), { size: 32 });
}

function activeRoute(id: string, paymentAccountId: string) {
  return {
    id,
    status: "active" as const,
    source: { currency: "usdc", rail: "optimism" },
    destination: { currency: "usd", rail: "ach", address: { type: "paymentAccount" as const, id: paymentAccountId } },
    depositAddresses: [{ type: "onchain" as const, rail: "optimism", address: padHex("0x1", { size: 20 }) }],
  };
}

function held(address: Address) {
  return redis.exists(`mutex:card:{${address}}`).then(Boolean);
}
