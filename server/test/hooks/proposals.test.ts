import { createWebhook, headerValidator } from "../mocks/alchemy";
import "../mocks/onesignal";
import "../mocks/segment";
import "../mocks/sentry";
import "../mocks/wallet";

import * as core from "@sentry/core";
import { captureException } from "@sentry/node";
import { deserialize, serialize } from "@wagmi/core";
import { and, eq, sql } from "drizzle-orm";
import { parse } from "valibot";
import {
  concatHex,
  createTestClient,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  erc20Abi,
  hexToBigInt,
  hexToBytes,
  http,
  padHex,
  parseAbi,
  parseEventLogs,
  publicActions,
  walletActions,
  zeroHash,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { moonbeamDev } from "viem/chains";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";

import deriveAddress from "@exactly/common/deriveAddress";
import chain, {
  activityChains,
  auditorAbi,
  chains,
  exaAccountFactoryAbi,
  exaAccountFactoryAddress,
  exaPluginAbi,
  exaPluginAddress,
  exaPreviewerAbi,
  firewallAbi,
  proposalManagerAbi,
  upgradeableModularAccountAbi,
} from "@exactly/common/generated/chain";
import ProposalType from "@exactly/common/ProposalType";
import { Address } from "@exactly/common/validation";

import database, { credentials, transactions } from "../../database";
import { proposals as indexedProposals, markets } from "../../database/indexer";
import createBlockHook from "../../hooks/block";
import createAlchemy from "../../utils/alchemy";
import ensClient from "../../utils/ensClient";
import createOnesignal from "../../utils/onesignal";
import createPersona from "../../utils/persona";
import publicClient from "../../utils/publicClient";
import createManteca from "../../utils/ramps/manteca";
import redis from "../../utils/redis";
import createSegment from "../../utils/segment";
import wallet from "../../utils/wallet";
import createPay from "../../workers/pay/queue";
import logger from "../logger";

const anvil2 = activityChains.get(moonbeamDev.id);
if (!anvil2?.smartAccount) throw new Error("missing anvil2");
const owner = privateKeyToAccount(generatePrivateKey());
const target = createTestClient({ account: owner, chain: anvil2, mode: "anvil", transport: http() })
  .extend(publicActions)
  .extend(walletActions);
const keeper = wallet(owner, anvil2);
const account = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.address), y: zeroHash });
const [usdc] = await database
  .select({ address: markets.address, asset: markets.asset })
  .from(markets)
  .where(and(eq(markets.chainId, anvil2.id), eq(markets.symbol, "USDC")));
if (!usdc) throw new Error("missing anvil2 usdc market");
const market = parse(Address, usdc.address);
const asset = parse(Address, usdc.asset);
const add = redis.zadd.bind(redis);
const range = redis.zrange.bind(redis);
const scoped = (async (key: string, score: number, member: string) =>
  key === "proposals" && !owned(member) ? 0 : add(key, score, member)) as typeof redis.zadd;
const adds = vi.spyOn(redis, "zadd").mockImplementation(scoped);
vi.spyOn(redis, "zrange").mockImplementation((async (...arguments_: Parameters<typeof redis.zrange>) => {
  const members = await range(...arguments_);
  return arguments_[0] === "proposals" ? members.filter((member) => owned(member)) : members;
}) as typeof redis.zrange);
const manteca = createManteca("manteca", "https://manteca.test");
const persona = createPersona("persona", "https://persona.test");
const pay = createPay(redis);
const segment = createSegment("segment");
const hook = createBlockHook({
  alchemy: createAlchemy("webhooks"),
  database,
  executor: owner,
  manteca,
  onesignal: createOnesignal('{"2f79a35c-8b11-4725-84d8-fc096f3f216e":"onesignal"}'),
  persona,
  checks: pay,
  redis,
  segment,
  source: "indexer",
  views: database,
});

beforeAll(async () => {
  await target.setBalance({ address: owner.address, value: 10n ** 20n });
  await target.waitForTransactionReceipt({
    hash: await target.writeContract({
      address: exaAccountFactoryAddress,
      abi: exaAccountFactoryAbi,
      functionName: "createAccount",
      args: [0n, [{ x: hexToBigInt(owner.address), y: 0n }]],
    }),
  });
  await hook.ready;
});

afterEach(() => vi.useRealTimers());

afterAll(() => hook.close());

function owned(message: string) {
  return deserialize<{ account: string }>(message).account === account;
}

function indexed(hash: Hex) {
  return database
    .select({ id: indexedProposals.id })
    .from(indexedProposals)
    .where(and(eq(indexedProposals.chainId, moonbeamDev.id), eq(indexedProposals.hash, hash)));
}

function scheduled(zadd: { mock: { calls: unknown[][] } } = adds, holder: string = account) {
  return zadd.mock.calls
    .flatMap(([key, , member]) =>
      key === "proposals" && typeof member === "string"
        ? [deserialize<{ account: string; chainId?: number; nonce: bigint }>(member)]
        : [],
    )
    .filter((proposal) => proposal.account === holder);
}

function webhook(
  number: bigint,
  emitter: string,
  topics: readonly (Hex | Hex[] | null)[],
  data: Hex = encodeAbiParameters(
    [{ type: "uint8" }, { type: "uint256" }, { type: "bytes" }, { type: "uint256" }],
    [ProposalType.None, 1n, "0x", 1n],
  ),
) {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "GRAPHQL",
      event: {
        data: {
          block: { number: Number(number), timestamp: 0, logs: [{ topics, data, account: { address: emitter } }] },
        },
      },
    }),
  };
}

function watch() {
  const watcher = createBlockHook({
    alchemy: createAlchemy("webhooks"),
    database,
    executor: owner,
    manteca,
    onesignal: createOnesignal('{"2f79a35c-8b11-4725-84d8-fc096f3f216e":"onesignal"}'),
    persona,
    checks: pay,
    redis,
    segment,
    source: "alchemy",
    views: database,
  });
  onTestFinished(() => watcher.close());
  return watcher;
}

function queued() {
  return redis
    .zrange("proposals", 0, -1)
    .then((messages) =>
      messages
        .map((message) =>
          deserialize<{ account: string; chainId?: number; nonce: bigint; retryCount?: number }>(message),
        )
        .filter((proposal) => proposal.account === account),
    );
}

describe("indexer source", () => {
  it("executes proposals on their network", async () => {
    vi.spyOn(ensClient, "getEnsName").mockResolvedValue(null);
    const amount = 1_000_000n;
    const receiver = privateKeyToAccount(generatePrivateKey()).address;
    const auditor = await target.readContract({
      address: parse(Address, chains.get(anvil2.id)?.exaPreviewer),
      abi: exaPreviewerAbi,
      functionName: "AUDITOR",
    });
    await expect(
      keeper.waitForTransactionReceipt({
        hash: await keeper.writeContract({
          address: await target.readContract({ address: auditor, abi: auditorAbi, functionName: "firewall" }),
          abi: firewallAbi,
          functionName: "allow",
          args: [account, true],
        }),
      }),
    ).resolves.toMatchObject({ status: "success" });
    await target.waitForTransactionReceipt({
      hash: await target.writeContract({
        address: asset,
        abi: parseAbi(["function mint(address to, uint256 value)"]),
        functionName: "mint",
        args: [account, amount],
      }),
    });
    await expect(
      keeper.exaSend(
        { name: "poke account", op: "exa.poke", attributes: { account } },
        { address: account, abi: exaPluginAbi, functionName: "poke", args: [market] },
        { fees: "auto" },
      ),
    ).resolves.toMatchObject({ status: "success" });
    const { timestamp } = await target.getBlock();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Number(timestamp - 666n) * 1000);

    const advanced = Promise.withResolvers<boolean>();
    const get = redis.get.bind(redis);
    const cursor = vi.spyOn(redis, "get").mockImplementation((async (key: string) => {
      if (key === `cursor:proposals:${anvil2.id}`) await advanced.promise;
      return get(key);
    }) as typeof redis.get);
    onTestFinished(() => {
      advanced.resolve(true);
      cursor.mockRestore();
    });
    const receipt = await target.waitForTransactionReceipt({
      hash: await target.writeContract({
        address: account,
        abi: [...exaPluginAbi, ...upgradeableModularAccountAbi],
        functionName: "execute",
        args: [
          account,
          0n,
          encodeFunctionData({
            abi: exaPluginAbi,
            functionName: "propose",
            args: [market, amount / 2n, ProposalType.Withdraw, encodeAbiParameters([{ type: "address" }], [receiver])],
          }),
        ],
        gas: 6_666_666n,
      }),
    });
    expect(receipt).toMatchObject({ status: "success" });
    const [proposed] = parseEventLogs({ abi: proposalManagerAbi, eventName: "Proposed", logs: receipt.logs });
    if (!proposed) throw new Error("missing proposal");
    const { timestamp: proposedAt } = await target.getBlock({ blockNumber: receipt.blockNumber });
    await target.mine({ blocks: 1, interval: Number(proposed.args.unlock - proposedAt) });
    advanced.resolve(true);
    cursor.mockRestore();

    await vi.waitUntil(
      async () =>
        (await target.readContract({ address: asset, abi: erc20Abi, functionName: "balanceOf", args: [receiver] })) ===
        amount / 2n,
      { timeout: 30_000, interval: 200 },
    );
    await expect(
      target.readContract({
        address: proposed.address,
        abi: proposalManagerAbi,
        functionName: "nonces",
        args: [account],
      }),
    ).resolves.toBeGreaterThan(proposed.args.nonce);
    await vi.waitUntil(() => queued().then((proposals) => proposals.length === 0), { timeout: 30_000, interval: 200 });
    expect(captured(account)).toStrictEqual([]);
  });

  it("cancels offramp withdraws on other networks", async () => {
    const amount = 1_000_000n;
    const receiver = privateKeyToAccount(generatePrivateKey()).address;
    const auditor = await target.readContract({
      address: parse(Address, chains.get(anvil2.id)?.exaPreviewer),
      abi: exaPreviewerAbi,
      functionName: "AUDITOR",
    });
    const firewall = await target.readContract({ address: auditor, abi: auditorAbi, functionName: "firewall" });
    if (
      !(await target.readContract({ address: firewall, abi: firewallAbi, functionName: "isAllowed", args: [account] }))
    ) {
      await keeper.waitForTransactionReceipt({
        hash: await keeper.writeContract({
          address: firewall,
          abi: firewallAbi,
          functionName: "allow",
          args: [account, true],
        }),
      });
    }
    await target.waitForTransactionReceipt({
      hash: await target.writeContract({
        address: asset,
        abi: parseAbi(["function mint(address to, uint256 value)"]),
        functionName: "mint",
        args: [account, amount],
      }),
    });
    await expect(
      keeper.exaSend(
        { name: "poke account", op: "exa.poke", attributes: { account } },
        { address: account, abi: exaPluginAbi, functionName: "poke", args: [market] },
        { fees: "auto" },
      ),
    ).resolves.toMatchObject({ status: "success" });
    await database
      .insert(credentials)
      .values({
        id: "webhook-proposals",
        publicKey: new Uint8Array(hexToBytes(owner.address)),
        account,
        factory: exaAccountFactoryAddress,
      })
      .onConflictDoNothing();
    await database.insert(transactions).values({
      id: "offramp-peer",
      credentialId: "webhook-proposals",
      hashes: [],
      payload: { type: "offramp", address: receiver, at: 0, expireAt: 0 },
    });
    onTestFinished(async () => {
      await database.delete(transactions).where(eq(transactions.id, "offramp-peer"));
    });
    const getOfframp = vi.spyOn(manteca, "getOfframp");
    const outcomes: unknown[] = [];
    const off = core.getClient()?.on("spanEnd", (span) => {
      const { attributes } = core.spanToJSON(span);
      if (attributes["sentry.op"] === "offramp.check") outcomes.push(attributes["offramp.outcome"]);
    });
    onTestFinished(() => off?.());
    const { timestamp } = await target.getBlock();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Number(timestamp - 666n) * 1000);

    const receipt = await target.waitForTransactionReceipt({
      hash: await target.writeContract({
        address: account,
        abi: [...exaPluginAbi, ...upgradeableModularAccountAbi],
        functionName: "execute",
        args: [
          account,
          0n,
          encodeFunctionData({
            abi: exaPluginAbi,
            functionName: "propose",
            args: [market, amount / 2n, ProposalType.Withdraw, encodeAbiParameters([{ type: "address" }], [receiver])],
          }),
        ],
        gas: 6_666_666n,
      }),
    });
    const [proposed] = parseEventLogs({ abi: proposalManagerAbi, eventName: "Proposed", logs: receipt.logs });
    if (!proposed) throw new Error("missing proposal");
    const { timestamp: proposedAt } = await target.getBlock({ blockNumber: receipt.blockNumber });
    await target.mine({ blocks: 1, interval: Number(proposed.args.unlock - proposedAt) });

    await vi.waitUntil(
      async () =>
        (await target.readContract({
          address: proposed.address,
          abi: proposalManagerAbi,
          functionName: "nonces",
          args: [account],
        })) > proposed.args.nonce,
      { timeout: 30_000, interval: 200 },
    );
    await vi.waitUntil(() => queued().then((proposals) => proposals.length === 0), { timeout: 30_000, interval: 200 });
    await expect(
      target.readContract({ address: asset, abi: erc20Abi, functionName: "balanceOf", args: [receiver] }),
    ).resolves.toBe(0n);
    expect(outcomes).toStrictEqual(["network"]);
    expect(getOfframp).not.toHaveBeenCalled();
  });

  it("withdraws weth as ether on their network", async () => {
    const [weth] = await database
      .select({ address: markets.address })
      .from(markets)
      .where(and(eq(markets.chainId, anvil2.id), eq(markets.symbol, "WETH")));
    const wethMarket = parse(Address, weth?.address);
    const amount = 10n ** 15n;
    const receiver = privateKeyToAccount(generatePrivateKey()).address;
    await target.waitForTransactionReceipt({ hash: await target.sendTransaction({ to: account, value: amount }) });
    await expect(
      keeper.exaSend(
        { name: "poke account", op: "exa.poke", attributes: { account } },
        { address: account, abi: exaPluginAbi, functionName: "pokeETH" },
        { fees: "auto" },
      ),
    ).resolves.toMatchObject({ status: "success" });
    const receipt = await target.waitForTransactionReceipt({
      hash: await target.writeContract({
        address: account,
        abi: [...exaPluginAbi, ...upgradeableModularAccountAbi],
        functionName: "execute",
        args: [
          account,
          0n,
          encodeFunctionData({
            abi: exaPluginAbi,
            functionName: "propose",
            args: [wethMarket, amount, ProposalType.Withdraw, encodeAbiParameters([{ type: "address" }], [receiver])],
          }),
        ],
        gas: 6_666_666n,
      }),
    });
    const [proposed] = parseEventLogs({ abi: proposalManagerAbi, eventName: "Proposed", logs: receipt.logs });
    if (!proposed) throw new Error("missing proposal");
    const { timestamp } = await target.getBlock({ blockNumber: receipt.blockNumber });
    await target.mine({ blocks: 1, interval: Number(proposed.args.unlock - timestamp) });

    await vi.waitUntil(async () => (await target.getBalance({ address: receiver })) === amount, {
      timeout: 30_000,
      interval: 200,
    });
    await vi.waitFor(
      async () => {
        await expect(
          target.readContract({
            address: proposed.address,
            abi: proposalManagerAbi,
            functionName: "nonces",
            args: [account],
          }),
        ).resolves.toBe(proposed.args.nonce + 1n);
      },
      { timeout: 30_000, interval: 200 },
    );
  });

  it("keeps the network of rescheduled proposals", async () => {
    const receiver = privateKeyToAccount(generatePrivateKey()).address;
    const data = encodeAbiParameters([{ type: "address" }], [receiver]);
    const rescheduled = Promise.withResolvers<boolean>();
    const get = redis.get.bind(redis);
    const cursor = vi.spyOn(redis, "get").mockImplementation((async (key: string) => {
      if (key === `cursor:proposals:${anvil2.id}`) await rescheduled.promise;
      return get(key);
    }) as typeof redis.get);
    const hash = await target.writeContract({
      address: account,
      abi: [...exaPluginAbi, ...upgradeableModularAccountAbi],
      functionName: "execute",
      args: [
        account,
        0n,
        encodeFunctionData({
          abi: exaPluginAbi,
          functionName: "propose",
          args: [market, 1n, ProposalType.Withdraw, data],
        }),
      ],
      gas: 6_666_666n,
    });
    const receipt = await target.waitForTransactionReceipt({ hash });
    const [proposed] = parseEventLogs({ abi: proposalManagerAbi, eventName: "Proposed", logs: receipt.logs });
    if (!proposed) throw new Error("missing proposal");
    const { nonce } = proposed.args;
    const message = serialize({
      account,
      amount: 1n,
      chainId: anvil2.id,
      data,
      market,
      nonce: nonce + 1n,
      proposalType: ProposalType.Withdraw,
      timestamp: 0,
      unlock: 0n,
    });
    const zadd = vi.spyOn(redis, "zadd");
    await redis.zadd("proposals", 0, message);
    const other = createBlockHook({
      alchemy: createAlchemy("webhooks"),
      database,
      executor: owner,
      manteca,
      onesignal: createOnesignal('{"2f79a35c-8b11-4725-84d8-fc096f3f216e":"onesignal"}'),
      persona,
      checks: pay,
      redis,
      segment,
      source: "indexer",
      views: database,
    });

    try {
      await vi.waitFor(
        () => {
          expect(
            zadd.mock.calls
              .map((call) => call.slice(0, 3))
              .filter(
                (call): call is [string, number, string] =>
                  call[0] === "proposals" && typeof call[2] === "string" && call[2] !== message,
              )
              .map((call) =>
                deserialize<{ account: string; chainId: number; nonce: bigint; retryCount?: number }>(call[2]),
              ),
          ).toContainEqual(expect.objectContaining({ account, chainId: anvil2.id, nonce, retryCount: 1 }));
        },
        { timeout: 30_000, interval: 200 },
      );
      rescheduled.resolve(true);
      await other.ready;
      const { timestamp } = await target.getBlock({ blockNumber: receipt.blockNumber });
      await target.mine({ blocks: 1, interval: Number(proposed.args.unlock - timestamp) });
      await vi.waitUntil(
        async () =>
          (await target.readContract({
            address: proposed.address,
            abi: proposalManagerAbi,
            functionName: "nonces",
            args: [account],
          })) > nonce,
        { timeout: 30_000, interval: 200 },
      );
    } finally {
      rescheduled.resolve(true);
      cursor.mockRestore();
      await other.close();
    }
    for (const member of await redis.zrange("proposals", 0, -1)) {
      if (deserialize<{ account: string }>(member).account === account) await redis.zrem("proposals", member);
    }
  });

  it("keeps the network of proposals re-queued behind a held offramp", async () => {
    const receiver = privateKeyToAccount(generatePrivateKey()).address;
    const data = encodeAbiParameters([{ type: "address" }], [receiver]);
    await database
      .insert(credentials)
      .values({
        id: "webhook-proposals",
        publicKey: new Uint8Array(hexToBytes(owner.address)),
        account,
        factory: exaAccountFactoryAddress,
      })
      .onConflictDoNothing();
    await database.insert(transactions).values({
      id: "offramp-held",
      credentialId: "webhook-proposals",
      hashes: [],
      payload: { type: "offramp", address: receiver, at: 0, expireAt: 0 },
    });
    onTestFinished(async () => {
      await database.delete(transactions).where(eq(transactions.id, "offramp-held"));
    });
    const requeued = Promise.withResolvers<boolean>();
    const get = redis.get.bind(redis);
    const cursor = vi.spyOn(redis, "get").mockImplementation((async (key: string) => {
      if (key === `cursor:proposals:${anvil2.id}`) await requeued.promise;
      return get(key);
    }) as typeof redis.get);
    const receipt = await target.waitForTransactionReceipt({
      hash: await target.writeContract({
        address: account,
        abi: [...exaPluginAbi, ...upgradeableModularAccountAbi],
        functionName: "execute",
        args: [
          account,
          0n,
          encodeFunctionData({
            abi: exaPluginAbi,
            functionName: "propose",
            args: [market, 1n, ProposalType.Withdraw, data],
          }),
        ],
        gas: 6_666_666n,
      }),
    });
    const [proposed] = parseEventLogs({ abi: proposalManagerAbi, eventName: "Proposed", logs: receipt.logs });
    if (!proposed) throw new Error("missing proposal");
    const { nonce } = proposed.args;
    const message = serialize({
      account,
      amount: 1n,
      chainId: anvil2.id,
      data,
      market,
      nonce: nonce + 1n,
      proposalType: ProposalType.Withdraw,
      timestamp: 0,
      unlock: 0n,
    });
    const zadd = vi.spyOn(redis, "zadd");
    await redis.zadd("proposals", 0, message);
    const other = createBlockHook({
      alchemy: createAlchemy("webhooks"),
      database,
      executor: owner,
      manteca,
      onesignal: createOnesignal('{"2f79a35c-8b11-4725-84d8-fc096f3f216e":"onesignal"}'),
      persona,
      checks: pay,
      redis,
      segment,
      source: "indexer",
      views: database,
    });

    try {
      await vi.waitFor(
        () => {
          expect(
            zadd.mock.calls
              .map((call) => call.slice(0, 3))
              .filter(
                (call): call is [string, number, string] =>
                  call[0] === "proposals" && typeof call[2] === "string" && call[2] !== message,
              )
              .map((call) => deserialize<{ account: string; chainId: number; held: boolean; nonce: bigint }>(call[2])),
          ).toContainEqual(expect.objectContaining({ account, chainId: anvil2.id, held: true, nonce }));
        },
        { timeout: 30_000, interval: 200 },
      );
      await database.delete(transactions).where(eq(transactions.id, "offramp-held"));
      requeued.resolve(true);
      await other.ready;
      const { timestamp } = await target.getBlock({ blockNumber: receipt.blockNumber });
      await target.mine({ blocks: 1, interval: Number(proposed.args.unlock - timestamp) });
      await vi.waitUntil(
        async () =>
          (await target.readContract({
            address: proposed.address,
            abi: proposalManagerAbi,
            functionName: "nonces",
            args: [account],
          })) > nonce,
        { timeout: 30_000, interval: 200 },
      );
    } finally {
      requeued.resolve(true);
      cursor.mockRestore();
      await other.close();
    }
    for (const member of await redis.zrange("proposals", 0, -1)) {
      if (deserialize<{ account: string }>(member).account === account) await redis.zrem("proposals", member);
    }
  });

  it("recovers pending proposals on the first sync", async () => {
    const receiver = privateKeyToAccount(generatePrivateKey()).address;
    await target.waitForTransactionReceipt({
      hash: await target.writeContract({
        address: asset,
        abi: parseAbi(["function mint(address to, uint256 value)"]),
        functionName: "mint",
        args: [account, 1000n],
      }),
    });
    await expect(
      keeper.exaSend(
        { name: "poke account", op: "exa.poke", attributes: { account } },
        { address: account, abi: exaPluginAbi, functionName: "poke", args: [market] },
        { fees: "auto" },
      ),
    ).resolves.toMatchObject({ status: "success" });
    const key = `cursor:proposals:${anvil2.id}`;
    const parked = Promise.withResolvers<boolean>();
    const released = Promise.withResolvers<boolean>();
    let recovering = false;
    const get = redis.get.bind(redis);
    const cursor = vi.spyOn(redis, "get").mockImplementation((async (requested: string) => {
      if (requested !== key) return get(requested);
      if (recovering) return null;
      parked.resolve(true);
      await released.promise;
      return get(requested);
    }) as typeof redis.get);
    onTestFinished(() => {
      released.resolve(true);
      cursor.mockRestore();
    });
    const receipt = await target.waitForTransactionReceipt({
      hash: await target.writeContract({
        address: account,
        abi: [...exaPluginAbi, ...upgradeableModularAccountAbi],
        functionName: "execute",
        args: [
          account,
          0n,
          encodeFunctionData({
            abi: exaPluginAbi,
            functionName: "propose",
            args: [market, 1n, ProposalType.Withdraw, encodeAbiParameters([{ type: "address" }], [receiver])],
          }),
        ],
        gas: 6_666_666n,
      }),
    });
    const [proposed] = parseEventLogs({ abi: proposalManagerAbi, eventName: "Proposed", logs: receipt.logs });
    if (!proposed) throw new Error("missing proposal");
    await parked.promise;
    await vi.waitUntil(() => indexed(receipt.transactionHash).then((rows) => rows.length > 0), {
      timeout: 30_000,
      interval: 200,
    });
    adds.mockClear();

    recovering = true;
    const other = createBlockHook({
      alchemy: createAlchemy("webhooks"),
      database,
      executor: owner,
      manteca,
      onesignal: createOnesignal('{"2f79a35c-8b11-4725-84d8-fc096f3f216e":"onesignal"}'),
      persona,
      checks: pay,
      redis,
      segment,
      source: "indexer",
      views: database,
    });
    onTestFinished(() => other.close());
    await other.ready;

    expect(scheduled()).toContainEqual(expect.objectContaining({ chainId: anvil2.id, nonce: proposed.args.nonce }));
    recovering = false;
    released.resolve(true);
    cursor.mockRestore();
    const { timestamp } = await target.getBlock({ blockNumber: receipt.blockNumber });
    await target.mine({ blocks: 1, interval: Number(proposed.args.unlock - timestamp) });
    await vi.waitUntil(
      async () =>
        (await target.readContract({ address: asset, abi: erc20Abi, functionName: "balanceOf", args: [receiver] })) ===
        1n,
      { timeout: 30_000, interval: 200 },
    );
    await expect(
      target.readContract({
        address: proposed.address,
        abi: proposalManagerAbi,
        functionName: "nonces",
        args: [account],
      }),
    ).resolves.toBeGreaterThan(proposed.args.nonce);
    expect(await redis.get(key)).not.toBeNull();
  });

  it("retries a failed recovery on the next sync", async () => {
    const receiver = privateKeyToAccount(generatePrivateKey()).address;
    await target.waitForTransactionReceipt({
      hash: await target.writeContract({
        address: asset,
        abi: parseAbi(["function mint(address to, uint256 value)"]),
        functionName: "mint",
        args: [account, 1000n],
      }),
    });
    await expect(
      keeper.exaSend(
        { name: "poke account", op: "exa.poke", attributes: { account } },
        { address: account, abi: exaPluginAbi, functionName: "poke", args: [market] },
        { fees: "auto" },
      ),
    ).resolves.toMatchObject({ status: "success" });
    const error = new Error("queue down");
    let rejected = false;
    const zadd = vi.spyOn(redis, "zadd").mockImplementation((async (key: string, score: number, member: string) => {
      if (
        !rejected &&
        key === "proposals" &&
        owned(member) &&
        deserialize<{ chainId?: number }>(member).chainId === moonbeamDev.id
      ) {
        rejected = true;
        throw error;
      }
      return scoped(key, score, member);
    }) as typeof redis.zadd);
    const get = redis.get.bind(redis);
    const cursor = vi
      .spyOn(redis, "get")
      .mockImplementation((async (key: string) =>
        key === `cursor:proposals:${anvil2.id}` ? null : get(key)) as typeof redis.get);
    try {
      const receipt = await target.waitForTransactionReceipt({
        hash: await target.writeContract({
          address: account,
          abi: [...exaPluginAbi, ...upgradeableModularAccountAbi],
          functionName: "execute",
          args: [
            account,
            0n,
            encodeFunctionData({
              abi: exaPluginAbi,
              functionName: "propose",
              args: [market, 1n, ProposalType.Withdraw, encodeAbiParameters([{ type: "address" }], [receiver])],
            }),
          ],
          gas: 6_666_666n,
        }),
      });
      const [proposed] = parseEventLogs({ abi: proposalManagerAbi, eventName: "Proposed", logs: receipt.logs });
      if (!proposed) throw new Error("missing proposal");
      const { timestamp } = await target.getBlock({ blockNumber: receipt.blockNumber });
      await target.mine({ blocks: 1, interval: Number(proposed.args.unlock - timestamp) });
      await vi.waitFor(
        () => {
          expect(captureException).toHaveBeenCalledWith(error, { level: "error", tags: { chainId: anvil2.id } });
        },
        { timeout: 30_000, interval: 200 },
      );

      await vi.waitUntil(
        async () =>
          (await target.readContract({
            address: asset,
            abi: erc20Abi,
            functionName: "balanceOf",
            args: [receiver],
          })) === 1n,
        { timeout: 30_000, interval: 200 },
      );
      await expect(
        target.readContract({
          address: proposed.address,
          abi: proposalManagerAbi,
          functionName: "nonces",
          args: [account],
        }),
      ).resolves.toBeGreaterThan(proposed.args.nonce);
    } finally {
      cursor.mockRestore();
      zadd.mockImplementation(scoped);
    }
    expect(await redis.get(`cursor:proposals:${anvil2.id}`)).not.toBeNull();
  });

  it("schedules recovered proposals only after every account is read", async () => {
    const receiver = privateKeyToAccount(generatePrivateKey()).address;
    const proposals: { holder: Address; nonce: bigint }[] = [];
    const firewall = await target.readContract({
      address: await target.readContract({
        address: parse(Address, chains.get(anvil2.id)?.exaPreviewer),
        abi: exaPreviewerAbi,
        functionName: "AUDITOR",
      }),
      abi: auditorAbi,
      functionName: "firewall",
    });
    for (const signer of [privateKeyToAccount(generatePrivateKey()), privateKeyToAccount(generatePrivateKey())]) {
      const holder = deriveAddress(exaAccountFactoryAddress, { x: padHex(signer.address), y: zeroHash });
      await target.setBalance({ address: signer.address, value: 10n ** 18n });
      await target.waitForTransactionReceipt({
        hash: await target.writeContract({
          address: exaAccountFactoryAddress,
          abi: exaAccountFactoryAbi,
          functionName: "createAccount",
          args: [0n, [{ x: hexToBigInt(signer.address), y: 0n }]],
        }),
      });
      await expect(
        keeper.waitForTransactionReceipt({
          hash: await keeper.writeContract({
            address: firewall,
            abi: firewallAbi,
            functionName: "allow",
            args: [holder, true],
          }),
        }),
      ).resolves.toMatchObject({ status: "success" });
      await target.waitForTransactionReceipt({
        hash: await target.writeContract({
          address: asset,
          abi: parseAbi(["function mint(address to, uint256 value)"]),
          functionName: "mint",
          args: [holder, 1000n],
        }),
      });
      await expect(
        keeper.exaSend(
          { name: "poke account", op: "exa.poke", attributes: { account: holder } },
          { address: holder, abi: exaPluginAbi, functionName: "poke", args: [market] },
          { fees: "auto" },
        ),
      ).resolves.toMatchObject({ status: "success" });
      const receipt = await target.waitForTransactionReceipt({
        hash: await target.writeContract({
          account: signer,
          address: holder,
          abi: [...exaPluginAbi, ...upgradeableModularAccountAbi],
          functionName: "execute",
          args: [
            holder,
            0n,
            encodeFunctionData({
              abi: exaPluginAbi,
              functionName: "propose",
              args: [market, 1n, ProposalType.Withdraw, encodeAbiParameters([{ type: "address" }], [receiver])],
            }),
          ],
          gas: 6_666_666n,
        }),
      });
      const [proposed] = parseEventLogs({ abi: proposalManagerAbi, eventName: "Proposed", logs: receipt.logs });
      if (!proposed) throw new Error("missing proposal");
      await vi.waitUntil(() => indexed(receipt.transactionHash).then((rows) => rows.length > 0), {
        timeout: 30_000,
        interval: 200,
      });
      proposals.push({ holder, nonce: proposed.args.nonce });
    }
    const [first, second] = proposals;
    if (!first || !second) throw new Error("missing proposals");
    await vi.waitUntil(
      () =>
        adds.mock.calls.some(
          (call) => typeof call[2] === "string" && deserialize<{ account: string }>(call[2]).account === second.holder,
        ),
      { timeout: 30_000, interval: 200 },
    );
    const request = globalThis.fetch.bind(globalThis);
    let failures = 0;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      if (failures < 4 && typeof init?.body === "string" && init.body.includes(second.holder.slice(2).toLowerCase())) {
        failures += 1;
        return Promise.reject(new Error("rpc down"));
      }
      return request(input, init);
    });
    const get = redis.get.bind(redis);
    const cursor = vi
      .spyOn(redis, "get")
      .mockImplementation((async (key: string) =>
        key === `cursor:proposals:${anvil2.id}` ? null : get(key)) as typeof redis.get);
    onTestFinished(() => {
      fetch.mockRestore();
      cursor.mockRestore();
    });
    adds.mockClear();

    await database.execute(sql`NOTIFY "indexer_live_query"`);
    const calls = () =>
      adds.mock.calls.map((call, index) => ({
        holder: typeof call[2] === "string" ? deserialize<{ account: string }>(call[2]).account : undefined,
        order: adds.mock.invocationCallOrder[index] ?? 0,
      }));
    await vi.waitUntil(() => calls().some(({ holder }) => holder === second.holder), {
      timeout: 30_000,
      interval: 200,
    });

    expect(failures).toBeGreaterThan(0);
    const order = calls();
    const secondOrder = order.find(({ holder }) => holder === second.holder)?.order ?? 0;
    expect(order.filter(({ holder, order: at }) => holder === first.holder && at < secondOrder)).toHaveLength(1);
  });

  it("ignores proposals from foreign emitters", async () => {
    const zadd = vi.spyOn(redis, "zadd");
    const emitter = privateKeyToAccount(generatePrivateKey()).address;
    const topics = encodeEventTopics({
      abi: proposalManagerAbi,
      eventName: "Proposed",
      args: { account, nonce: 666n, market },
    }) as Hex[];
    await target.setCode({ address: emitter, bytecode: logger(topics.length) });
    const hash = await target.sendTransaction({
      to: emitter,
      data: concatHex([
        ...topics.map((topic) => padHex(topic)),
        encodeAbiParameters(
          [{ type: "uint8" }, { type: "uint256" }, { type: "bytes" }, { type: "uint256" }],
          [ProposalType.None, 1n, "0x", 1n],
        ),
      ]),
    });
    await target.waitForTransactionReceipt({ hash });
    let id: string | undefined;
    await vi.waitUntil(
      async () => {
        const rows = await indexed(hash);
        id = rows[0]?.id;
        return id !== undefined;
      },
      { timeout: 30_000, interval: 200 },
    );
    await vi.waitUntil(
      async () => {
        const position = await redis.get(`cursor:proposals:${anvil2.id}`);
        return position !== null && id !== undefined && position >= id;
      },
      { timeout: 30_000, interval: 200 },
    );

    expect(scheduled(zadd)).not.toContainEqual(expect.objectContaining({ chainId: anvil2.id, nonce: 666n }));
    expect(await queued()).not.toContainEqual(expect.objectContaining({ nonce: 666n }));
  });

  it.each(["indexer", "alchemy"] as const)("keeps the alchemy signing key on the %s source", async (source) => {
    const other = createBlockHook({
      alchemy: createAlchemy("webhooks"),
      blockKey: "block",
      database,
      executor: owner,
      manteca,
      onesignal: createOnesignal('{"2f79a35c-8b11-4725-84d8-fc096f3f216e":"onesignal"}'),
      persona,
      checks: pay,
      redis,
      segment,
      source,
      views: database,
    });
    await other.ready;

    expect(vi.mocked(headerValidator).mock.lastCall?.[0].has("block")).toBe(true);
    await expect(other.close()).resolves.toBeUndefined();
  });

  it("handles webhook proposals alongside the indexer", async () => {
    await database
      .insert(credentials)
      .values({
        id: "webhook-proposals",
        publicKey: new Uint8Array(hexToBytes(owner.address)),
        account,
        factory: exaAccountFactoryAddress,
      })
      .onConflictDoNothing();
    const readContract = vi.spyOn(publicClient, "readContract");
    const nonce = 777n;

    const response = await hook.app.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "GRAPHQL",
        event: {
          data: {
            block: {
              number: 1,
              timestamp: 0,
              logs: [
                {
                  topics: encodeEventTopics({
                    abi: proposalManagerAbi,
                    eventName: "Proposed",
                    args: { account, nonce, market },
                  }),
                  data: encodeAbiParameters(
                    [{ type: "uint8" }, { type: "uint256" }, { type: "bytes" }, { type: "uint256" }],
                    [ProposalType.None, 1n, "0x", 1n],
                  ),
                  account: { address: exaPluginAddress },
                },
              ],
            },
          },
        },
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({});
    expect(readContract).toHaveBeenCalledWith(expect.objectContaining({ functionName: "proposalManager" }));
    readContract.mockRestore();
  });

  it("schedules webhook proposals on their network", async () => {
    await database
      .insert(credentials)
      .values({
        id: "webhook-proposals",
        publicKey: new Uint8Array(hexToBytes(owner.address)),
        account,
        factory: exaAccountFactoryAddress,
      })
      .onConflictDoNothing();
    const proposalManager = await target.readContract({
      address: parse(Address, chains.get(anvil2.id)?.exaPreviewer),
      abi: exaPreviewerAbi,
      functionName: "proposalManager",
      args: [account],
    });
    const watcher = watch();
    await watcher.ready;
    const zadd = vi.spyOn(redis, "zadd");
    zadd.mockClear();
    const publish = vi.spyOn(redis, "publish");
    onTestFinished(() => publish.mockRestore());
    const nonce = 778n;

    const response = await watcher.app.request(
      `/${anvil2.id}`,
      webhook(
        await target.getBlockNumber({ cacheTime: 0 }),
        proposalManager,
        encodeEventTopics({ abi: proposalManagerAbi, eventName: "Proposed", args: { account, nonce, market } }),
      ),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({});
    expect(scheduled(zadd)).toStrictEqual([expect.objectContaining({ account, chainId: anvil2.id, nonce })]);
    expect(publish.mock.calls.filter(([kind]) => kind === "proposal")).toStrictEqual([
      ["proposal", JSON.stringify({ account })],
    ]);
  });

  it("ignores legacy withdrawals on other networks", async () => {
    await database
      .insert(credentials)
      .values({
        id: "webhook-proposals",
        publicKey: new Uint8Array(hexToBytes(owner.address)),
        account,
        factory: exaAccountFactoryAddress,
      })
      .onConflictDoNothing();
    const proposalManager = await target.readContract({
      address: parse(Address, chains.get(anvil2.id)?.exaPreviewer),
      abi: exaPreviewerAbi,
      functionName: "proposalManager",
      args: [account],
    });
    const watcher = watch();
    await watcher.ready;
    const zadd = vi.spyOn(redis, "zadd");
    zadd.mockClear();
    const lookup = vi.spyOn(database.query.credentials, "findMany");

    const response = await watcher.app.request(
      `/${anvil2.id}`,
      webhook(
        1n,
        proposalManager,
        [
          "0x0c652a21d96e4efed065c3ef5961e4be681be99b95dd55126669ae9be95767e0",
          padHex(account),
          padHex(market),
          padHex(owner.address),
        ],
        encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [1n, 1n]),
      ),
    );

    expect(response.status).toBe(200);
    expect(lookup).not.toHaveBeenCalled();
    expect(zadd.mock.calls.filter(([key]) => key === "withdraw")).toStrictEqual([]);
  });

  it("keeps the account lookups of each network apart", async () => {
    const other = privateKeyToAccount(generatePrivateKey());
    const remote = deriveAddress(exaAccountFactoryAddress, { x: padHex(other.address), y: zeroHash });
    const { blockNumber } = await target.waitForTransactionReceipt({
      hash: await target.writeContract({
        address: exaAccountFactoryAddress,
        abi: exaAccountFactoryAbi,
        functionName: "createAccount",
        args: [0n, [{ x: hexToBigInt(other.address), y: 0n }]],
      }),
    });
    const proposalManager = await target.readContract({
      address: parse(Address, chains.get(anvil2.id)?.exaPreviewer),
      abi: exaPreviewerAbi,
      functionName: "proposalManager",
      args: [remote],
    });
    const watcher = watch();
    await watcher.ready;
    const zadd = vi.spyOn(redis, "zadd");
    zadd.mockClear();
    const proposal = (nonce: bigint) =>
      encodeEventTopics({ abi: proposalManagerAbi, eventName: "Proposed", args: { account: remote, nonce, market } });

    const responses = [
      await watcher.app.request(
        "/",
        webhook(await publicClient.getBlockNumber({ cacheTime: 0 }), exaPluginAddress, proposal(1n)),
      ),
      await watcher.app.request(`/${anvil2.id}`, webhook(blockNumber, proposalManager, proposal(2n))),
      await watcher.app.request(
        "/",
        webhook(await publicClient.getBlockNumber({ cacheTime: 0 }), exaPluginAddress, proposal(3n)),
      ),
    ];

    expect(responses.map(({ status }) => status)).toStrictEqual([200, 200, 200]);
    expect(scheduled(zadd, remote)).toStrictEqual([expect.objectContaining({ chainId: anvil2.id, nonce: 2n })]);
  });

  it("leaves other networks to the indexer", async () => {
    vi.mocked(createWebhook).mockClear();
    const other = createBlockHook({
      alchemy: createAlchemy("webhooks"),
      database,
      executor: owner,
      manteca,
      onesignal: createOnesignal('{"2f79a35c-8b11-4725-84d8-fc096f3f216e":"onesignal"}'),
      persona,
      checks: pay,
      redis,
      segment,
      source: "indexer",
      views: database,
    });
    onTestFinished(() => other.close());
    await other.ready;

    const response = await other.app.request(`/${anvil2.id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "GRAPHQL", event: { data: { block: { number: 1, timestamp: 0, logs: [] } } } }),
    });

    expect(response.status).toBe(404);
    expect(vi.mocked(createWebhook).mock.calls.map(([options]) => options.network)).toStrictEqual([
      chain.alchemyNetwork,
      chain.alchemyNetwork,
    ]);
  });

  it("captures sync failures", async () => {
    const error = new Error("sync failed");
    vi.spyOn(redis, "get").mockRejectedValueOnce(error);

    await database.execute(sql`NOTIFY "indexer_live_query"`);

    await vi.waitFor(() => {
      expect(captureException).toHaveBeenCalledWith(error, { level: "error" });
    });
  });

  it("captures proposals for unsupported chains", async () => {
    const message = serialize({
      account,
      amount: 1n,
      chainId: 10,
      data: "0x",
      market,
      nonce: 0n,
      proposalType: ProposalType.None,
      timestamp: 0,
      unlock: 0n,
    });
    await redis.zadd("proposals", 0, message);
    const other = createBlockHook({
      alchemy: createAlchemy("webhooks"),
      database,
      executor: owner,
      manteca,
      onesignal: createOnesignal('{"2f79a35c-8b11-4725-84d8-fc096f3f216e":"onesignal"}'),
      persona,
      checks: pay,
      redis,
      segment,
      source: "indexer",
      views: database,
    });
    await other.ready;

    await vi.waitFor(() => {
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: "unsupported proposal chain 10" }),
        expect.objectContaining({ level: "error" }),
      );
    });
    await redis.zrem("proposals", message);
    await other.close();
  });
});

function captured(address: string) {
  return vi
    .mocked(captureException)
    .mock.calls.filter((call) => serialize(call).toLowerCase().includes(address.toLowerCase()));
}
