import "../expect";

import "../mocks/auth";
import "../mocks/sentry";
import { walletClient } from "../mocks/wallet";

import { captureException, setUser } from "@sentry/node";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { testClient } from "hono/testing";
import assert from "node:assert";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Pool } from "pg";
import { parse, safeParse, type InferOutput } from "valibot";
import {
  concatHex,
  createPublicClient,
  createTestClient,
  createWalletClient,
  custom,
  decodeAbiParameters,
  deploylessCallViaBytecodeBytecode,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  encodePacked,
  erc20Abi,
  getAbiItem,
  getAddress,
  hexToBigInt,
  http,
  isAddressEqual,
  keccak256,
  maxUint256,
  multicall3Abi,
  padHex,
  parseAbi,
  parseAbiParameters,
  parseEther,
  parseEventLogs,
  publicActions,
  toHex,
  TransactionReceiptNotFoundError,
  walletActions,
  zeroAddress,
  zeroHash,
  type Chain,
  type Hash,
  type Hex,
  type PublicClient,
} from "viem";
import { entryPoint06Abi, entryPoint06Address, getUserOperationHash } from "viem/account-abstraction";
import { generatePrivateKey, privateKeyToAccount, privateKeyToAddress } from "viem/accounts";
import { anvil, moonbeamDev } from "viem/chains";
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";

import deriveAddress from "@exactly/common/deriveAddress";
import fixedRate from "@exactly/common/fixedRate";
import chain, {
  activityChains,
  alchemyChains,
  auditorAbi,
  auditorAddress,
  balancerVaultAddress,
  debtManagerAddress,
  exaAccountFactoryAbi,
  exaAccountFactoryAddress,
  exaPluginAbi,
  exaPluginAddress,
  exaPreviewerAbi,
  exaPreviewerAddress,
  factories,
  firewallAbi,
  marketAbi,
  marketUSDCAddress,
  marketWETHAddress,
  mockPluginAddress,
  mockSwapperAbi,
  chains as networks,
  proposalManagerAbi,
  swapperAddress,
  upgradeableModularAccountAbi,
  usdcAddress,
  wethAddress,
} from "@exactly/common/generated/chain";
import ProposalType from "@exactly/common/ProposalType";
import { Address } from "@exactly/common/validation";
import { MATURITY_INTERVAL, WAD } from "@exactly/lib";
import { proposalManager } from "@exactly/plugin/deploy.json";

import route, {
  BridgeActivity,
  CreditActivity,
  DebitActivity,
  DepositActivity,
  InstallmentsActivity,
  PandaActivity,
  SwapActivity,
} from "../../api/activity";
import database, { cards, credentials, transactions } from "../../database";
import * as indexer from "../../database/indexer";
import * as schema from "../../database/schema";
import authenticate from "../../middleware/auth";
import { collectors, signIssuerOp } from "../../utils/panda";
import publicClient, { clients } from "../../utils/publicClient";
import { encodeNonceKey } from "../../utils/ramps/manteca";
import Statement from "../../utils/Statement";
import wallet from "../../utils/wallet";
import { chains } from "../anvil";
import anvilClient from "../anvilClient";

import type * as Panda from "../../utils/panda";
import type * as C from "@exactly/common/generated/chain";

function httpSerialize<T>(object: T): T {
  const cloned = structuredClone(object);
  return removeUndefined(cloned) as T;
}

function removeUndefined(object: unknown): unknown {
  if (object === null || typeof object !== "object") return object;
  if (Array.isArray(object)) return object.map((value) => removeUndefined(value));

  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(object)) {
    if (value !== undefined) {
      result[key] = removeUndefined(value);
    }
  }
  return result;
}

const appClient = testClient(route({ auth: authenticate(undefined as never), database, views: database }));
const account = deriveAddress(exaAccountFactoryAddress, {
  x: padHex(privateKeyToAddress(padHex("0xb0b"))),
  y: zeroHash,
});
const markets = await anvilClient.readContract({
  address: auditorAddress,
  abi: auditorAbi,
  functionName: "allMarkets",
});

describe("validation", () => {
  it("fails with no auth", async () => {
    const response = await appClient.index.$get();

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
  });

  it("fails with bad credential", async () => {
    const response = await appClient.index.$get(undefined, { headers: { "test-credential-id": "bad" } });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toStrictEqual({ code: "no credential" });
  });

  it("fails with validation error", async () => {
    const response = await appClient.index.$get(
      { query: { include: "bad-include" as never } },
      { headers: { "test-credential-id": "activity" } },
    );

    expect(response.status).toBe(400);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bad request"), {
      fingerprint: ["{{ default }}", "bad request"],
      contexts: { validation: expect.objectContaining({ success: false }) as unknown },
    });
  });

  it.each([
    ["invalid cursor", { limit: "1", before: "yesterday" }, expect.stringMatching(/^Invalid format: /) as unknown],
    ["invalid cursor month", { limit: "1", after: "2026-99-01T00:00:00.000Z,1" }, "invalid cursor"],
    ["invalid cursor day", { limit: "1", before: "2026-02-30T00:00:00.000Z,1" }, "invalid cursor"],
    ["out of range cursor", { limit: "1", before: "2026-01-01T00:00:00.000Z,99999999999:1:1:1" }, "invalid cursor"],
    [
      "oversized block cursor",
      { limit: "1", before: `2026-01-01T00:00:00.000Z,1:${"9".repeat(79)}:1:1` },
      "invalid cursor",
    ],
    ["zero limit", { limit: "0" }, String.raw`Invalid format: Expected /^(?:[1-9]\d{0,2}|1000)$/ but received "0"`],
    [
      "oversized limit",
      { limit: "1001" },
      String.raw`Invalid format: Expected /^(?:[1-9]\d{0,2}|1000)$/ but received "1001"`,
    ],
    ["padded limit", { limit: "01" }, String.raw`Invalid format: Expected /^(?:[1-9]\d{0,2}|1000)$/ but received "01"`],
    [
      "both cursors",
      { limit: "1", before: "2026-01-01T00:00:00.000Z,1", after: "2026-01-01T00:00:00.000Z,1" },
      "bad cursor",
    ],
  ])("fails with %s", async (_, query, message) => {
    const response = await appClient.index.$get({ query }, { headers: { "test-credential-id": "activity" } });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toStrictEqual({
      code: "bad request",
    });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bad request"), {
      fingerprint: ["{{ default }}", "bad request"],
      contexts: {
        validation: expect.objectContaining({
          issues: [expect.objectContaining({ message })],
          success: false,
        }) as unknown,
      },
    });
  });

  it("succeeds with valid credential", async () => {
    const response = await appClient.index.$get(
      { query: { include: "card" } },
      { headers: { "test-credential-id": "bob" } },
    );

    expect(response.status).toBe(200);
  });

  it("reads the indexer only through views", async () => {
    const queries = { database: [] as string[], views: [] as string[] };
    const client = (name: keyof typeof queries) =>
      drizzle({
        client: new Pool(database.$client.options),
        logger: { logQuery: (query) => queries[name].push(query) },
        schema,
      });
    const server = client("database");
    const views = client("views");
    onTestFinished(async () => {
      await Promise.all([server.$client.end(), views.$client.end()]);
    });

    const response = await testClient(
      route({ auth: authenticate(undefined as never), database: server, views }),
    ).index.$get(undefined, { headers: { "test-credential-id": "bob" } });

    expect(response.status).toBe(200);
    expect(queries.database).toContainEqual(expect.stringContaining('from "credentials"'));
    expect(queries.database.filter((query) => query.includes('"indexer".'))).toStrictEqual([]);
    expect(queries.views).toContainEqual(expect.stringContaining('from "indexer"."markets"'));
    expect(queries.views.filter((query) => !query.includes('"indexer".'))).toStrictEqual([]);
  });
});

describe("onchain", () => {
  it("leaves unpriced deposits without usd amount", () => {
    const deposit = parse(DepositActivity, {
      assets: 10n ** 6n,
      market: { decimals: 6, symbol: "USDC", usdPrice: null },
      block: 1n,
      timestamp: 0n,
      hash: zeroHash,
      transactionIndex: 0,
      logIndex: 0,
    });

    expect(deposit.amount).toBe(1);
    expect(deposit.usdAmount).toBeUndefined();
  });

  it("leaves unpriced rows out of legacy json only", async () => {
    const owner = createWalletClient({ chain, transport: http(), account: privateKeyToAccount(generatePrivateKey()) });
    const unpriced = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.account.address), y: zeroHash });
    const feed = privateKeyToAddress(generatePrivateKey());
    const feedAbi = parseAbi([
      "function push(uint16 phase, uint256 timestamp, int256 answer)",
      "function setHidden(uint256 hidden)",
    ]);
    const receiver = padHex("0x9a1d", { size: 20 });
    const headers = { "test-credential-id": owner.account.address };
    const statement = vi.mocked(Statement);
    const usdcFeed = await anvilClient
      .readContract({ address: auditorAddress, abi: auditorAbi, functionName: "markets", args: [marketUSDCAddress] })
      .then(({ 4: priceFeed }) => priceFeed);
    const { timestamp } = await anvilClient.getBlock({ blockTag: "latest" });
    const maturity = timestamp - (timestamp % 2_419_200n) + 2n * 2_419_200n;
    const call = (data: Hex) => ({ target: unpriced, value: 0n, data });
    function propose(amount: bigint, type: ProposalType, data: Hex) {
      return call(
        encodeFunctionData({
          abi: exaPluginAbi,
          functionName: "propose",
          args: [marketUSDCAddress, amount, type, data],
        }),
      );
    }
    const bytecode = await anvilClient.getCode({ address: usdcFeed });
    assert.ok(bytecode);
    await Promise.all([
      anvilClient.setBalance({ address: owner.account.address, value: 10n ** 24n }),
      anvilClient.setCode({ address: feed, bytecode }),
      database.insert(credentials).values({
        id: owner.account.address,
        publicKey: new Uint8Array(),
        account: unpriced,
        factory: exaAccountFactoryAddress,
      }),
    ]);
    await anvilClient.waitForTransactionReceipt({
      hash: await anvilClient.writeContract({
        address: feed,
        abi: feedAbi,
        functionName: "push",
        args: [1, timestamp, 10n ** 18n],
        account: null,
      }),
    });
    await anvilClient.waitForTransactionReceipt({
      hash: await anvilClient.writeContract({
        address: auditorAddress,
        abi: auditorAbi,
        functionName: "grantRole",
        args: [zeroHash, owner.account.address],
        account: null,
      }),
    });
    await anvilClient.waitForTransactionReceipt({
      hash: await owner.writeContract({
        address: exaAccountFactoryAddress,
        abi: exaAccountFactoryAbi,
        functionName: "createAccount",
        args: [0n, [{ x: hexToBigInt(owner.account.address), y: 0n }]],
      }),
    });
    await anvilClient.waitForTransactionReceipt({
      hash: await owner.writeContract({
        address: unpriced,
        abi: upgradeableModularAccountAbi,
        functionName: "executeBatch",
        args: [
          [
            propose(
              2_000_000n,
              ProposalType.BorrowAtMaturity,
              encodeAbiParameters(
                [{ type: "uint256" }, { type: "uint256" }, { type: "address" }],
                [maturity, 3_000_000n, padHex("0x9a1db", { size: 20 })],
              ),
            ),
            propose(
              2_000_000n,
              ProposalType.RepayAtMaturity,
              encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [maturity, 1_000_000n]),
            ),
            propose(3_000_000n, ProposalType.Withdraw, encodeAbiParameters([{ type: "address" }], [receiver])),
          ],
        ],
      }),
    });
    await anvilClient.mine({ blocks: 1, interval: proposalManager.delay[anvil.id] });
    const batch = (calls: { data: Hex; target: Hex; value: bigint }[]) =>
      encodeFunctionData({ abi: upgradeableModularAccountAbi, functionName: "executeBatch", args: [calls] });
    const sequence = [
      {
        to: auditorAddress,
        data: encodeFunctionData({ abi: auditorAbi, functionName: "setPriceFeed", args: [marketUSDCAddress, feed] }),
      },
      {
        to: unpriced,
        data: batch([
          {
            target: usdcAddress,
            value: 0n,
            data: encodeFunctionData({
              abi: [
                {
                  type: "function",
                  name: "mint",
                  inputs: [{ type: "address" }, { type: "uint256" }],
                  outputs: [],
                  stateMutability: "nonpayable",
                },
              ],
              functionName: "mint",
              args: [unpriced, 10_000_000n],
            }),
          },
          {
            target: usdcAddress,
            value: 0n,
            data: encodeFunctionData({
              abi: erc20Abi,
              functionName: "approve",
              args: [marketUSDCAddress, 10_000_000n],
            }),
          },
          {
            target: marketUSDCAddress,
            value: 0n,
            data: encodeFunctionData({ abi: marketAbi, functionName: "deposit", args: [10_000_000n, unpriced] }),
          },
        ]),
      },
      {
        to: unpriced,
        data: batch(
          [0n, 1n, 2n].map((n) =>
            call(encodeFunctionData({ abi: exaPluginAbi, functionName: "executeProposal", args: [n] })),
          ),
        ),
      },
      {
        to: auditorAddress,
        data: encodeFunctionData({
          abi: auditorAbi,
          functionName: "setPriceFeed",
          args: [marketUSDCAddress, usdcFeed],
        }),
      },
      { to: feed, data: encodeFunctionData({ abi: feedAbi, functionName: "setHidden", args: [1n] }) },
      {
        to: auditorAddress,
        data: encodeFunctionData({
          abi: auditorAbi,
          functionName: "renounceRole",
          args: [zeroHash, owner.account.address],
        }),
      },
    ];
    const hashes: Hash[] = [];
    await anvilClient.setAutomine(false); // cspell:ignore automine
    try {
      for (const [index, transaction] of [...sequence.entries()].toReversed()) {
        hashes.unshift(await owner.sendTransaction({ ...transaction, nonce: 2 + index, gas: 1_500_000n }));
      }
      await anvilClient.mine({ blocks: 1 });
    } finally {
      await anvilClient.setAutomine(true);
    }
    const receipts = await Promise.all(hashes.map((hash) => anvilClient.waitForTransactionReceipt({ hash })));
    const block = receipts[0]?.blockNumber;
    assert.ok(block);

    expect(receipts.map(({ status, blockNumber }) => ({ status, blockNumber }))).toStrictEqual(
      hashes.map(() => ({ status: "success", blockNumber: block })),
    );

    const logs = receipts.flatMap((receipt) => receipt.logs);
    const [deposit] = parseEventLogs({ abi: marketAbi, eventName: "Deposit", logs, args: { owner: unpriced } });
    const [repay] = parseEventLogs({ abi: marketAbi, eventName: "RepayAtMaturity", logs });
    const [withdraw] = parseEventLogs({ abi: marketAbi, eventName: "Withdraw", logs, args: { receiver } });
    const [borrow] = parseEventLogs({ abi: marketAbi, eventName: "BorrowAtMaturity", logs });
    assert.ok(deposit && repay && withdraw && borrow);
    const id = ({ transactionIndex, logIndex }: { logIndex: number; transactionIndex: number }) =>
      `${chain.id}:${block}:${transactionIndex}:${logIndex}`;
    const { timestamp: minted } = await anvilClient.getBlock({ blockNumber: block });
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

    const payment = `${owner.account.address}-payment`;
    onTestFinished(async () => {
      await database.delete(transactions).where(eq(transactions.id, payment));
    });
    await database.insert(transactions).values({
      id: payment,
      credentialId: owner.account.address,
      hashes: [withdraw.transactionHash],
      payload: {
        type: "pay",
        bodies: [
          { withdraws: [{ id: id(withdraw), assets: "3000000" }] },
          {
            paymentRecipientName: "Ricardo Fort",
            paymentAssetAmount: "2090.1",
            paymentAsset: "ARS",
            paymentPrice: "696.7",
            createdAt: new Date(Number(minted) * 1000).toISOString(),
          },
        ],
      },
    });

    const legacy = await appClient.index.$get({}, { headers });
    const page = await appClient.index.$get({ query: { limit: "1" } }, { headers });
    const paid = await appClient.index.$get({ query: { include: ["pay", "loan"] } }, { headers });
    const released = await appClient.index.$get(
      { query: { include: ["card", "pay", "received", "repay", "sent"] } },
      { headers },
    );
    const included = await appClient.index.$get(
      { query: { include: ["received", "repay", "sent", "loan"] } },
      { headers },
    );
    const json = await appClient.index.$get(
      { query: { maturity: String(maturity), include: ["card", "repay"] } },
      { headers },
    );
    const pdf = await appClient.index.$get(
      { query: { maturity: String(maturity) } },
      { headers: { ...headers, accept: "application/pdf" } },
    );

    expect(legacy.status).toBe(200);
    await expect(legacy.json()).resolves.toStrictEqual([]);
    expect(page.status).toBe(200);
    await expect(page.json()).resolves.toStrictEqual([]);
    expect(released.status).toBe(200);
    await expect(released.json()).resolves.toStrictEqual([]);
    expect(paid.status).toBe(200);
    const payments = (await paid.json()) as Record<string, unknown>[];
    expect(payments).toMatchObject([
      { id: id(borrow), type: "loan" },
      { type: "pay", id: payment, amount: 2090.1, operations: [{ id: id(withdraw), currency: "USDC", amount: 3 }] },
    ]);
    expect(payments.map((row) => "usdAmount" in row)).toStrictEqual([false, false]);
    expect(included.status).toBe(200);
    const rows = (await included.json()) as Record<string, unknown>[];
    expect(rows).toMatchObject([
      { id: id(withdraw), type: "sent", currency: "USDC", amount: 3 },
      { id: id(repay), type: "repay", currency: "USDC", amount: Number(repay.args.assets) / 1e6 },
      { id: id(borrow), type: "loan", currency: "USDC", amount: Number(borrow.args.assets) / 1e6 },
      { id: id(deposit), type: "received", currency: "USDC", amount: 10 },
    ]);
    expect(rows.map((row) => "usdAmount" in row)).toStrictEqual([false, false, false, false]);
    expect(json.status).toBe(200);
    const due = (await json.json()) as Record<string, unknown>[];
    expect(due).toMatchObject([
      { id: id(repay), type: "repay", currency: "USDC", amount: Number(repay.args.assets) / 1e6, positionAmount: 1 },
    ]);
    expect(due.map((row) => "usdAmount" in row)).toStrictEqual([false]);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect(statement).toHaveBeenCalledWith(
      expect.objectContaining({
        maturity: Number(maturity),
        payments: [
          {
            id: id(repay),
            timestamp: new Date(Number(minted) * 1000).toISOString(),
            amount: Number(repay.args.assets) / 1e6,
            positionAmount: 1,
          },
        ],
      }),
    );
  });
  it("returns repays on every network", async () => {
    const remote = chains[1];
    assert.ok(remote);
    const client = createTestClient({ chain: remote, mode: "anvil", transport: http() })
      .extend(publicActions)
      .extend(walletActions);
    const owner = createWalletClient({
      chain: remote,
      transport: http(),
      account: privateKeyToAccount(generatePrivateKey()),
    });
    const borrower = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.account.address), y: zeroHash });
    const headers = { "test-credential-id": owner.account.address };
    const statement = vi.mocked(Statement);
    const { timestamp } = await client.getBlock({ blockTag: "latest" });
    const maturity = timestamp - (timestamp % 2_419_200n) + 2n * 2_419_200n;
    const call = (data: Hex) => ({ target: borrower, value: 0n, data });
    function propose(amount: bigint, type: ProposalType, data: Hex) {
      return call(
        encodeFunctionData({
          abi: exaPluginAbi,
          functionName: "propose",
          args: [marketUSDCAddress, amount, type, data],
        }),
      );
    }
    await Promise.all([
      client.setBalance({ address: owner.account.address, value: 10n ** 24n }),
      database.insert(credentials).values({
        id: owner.account.address,
        publicKey: new Uint8Array(),
        account: borrower,
        factory: exaAccountFactoryAddress,
      }),
    ]);
    const firewall = await client.readContract({
      address: auditorAddress,
      abi: parseAbi(["function firewall() view returns (address)"]),
      functionName: "firewall",
    });
    for (const allowed of [borrower, debtManagerAddress, owner.account.address]) {
      const { status } = await client.waitForTransactionReceipt({
        hash: await client.writeContract({
          address: firewall,
          abi: parseAbi(["function allow(address account, bool allowed)"]),
          functionName: "allow",
          args: [allowed, true],
          account: null,
        }),
      });
      expect(status).toBe("success");
    }
    const created = await client.waitForTransactionReceipt({
      hash: await owner.writeContract({
        address: exaAccountFactoryAddress,
        abi: exaAccountFactoryAbi,
        functionName: "createAccount",
        args: [0n, [{ x: hexToBigInt(owner.account.address), y: 0n }]],
      }),
    });
    expect(created.status).toBe("success");
    const {
      blockNumber: proposed,
      logs: queued,
      status: batched,
    } = await client.waitForTransactionReceipt({
      hash: await owner.writeContract({
        address: borrower,
        abi: upgradeableModularAccountAbi,
        functionName: "executeBatch",
        args: [
          [
            {
              target: usdcAddress,
              value: 0n,
              data: encodeFunctionData({
                abi: [
                  {
                    type: "function",
                    name: "mint",
                    inputs: [{ type: "address" }, { type: "uint256" }],
                    outputs: [],
                    stateMutability: "nonpayable",
                  },
                ],
                functionName: "mint",
                args: [borrower, 10_000_000n],
              }),
            },
            {
              target: usdcAddress,
              value: 0n,
              data: encodeFunctionData({
                abi: erc20Abi,
                functionName: "approve",
                args: [marketUSDCAddress, 10_000_000n],
              }),
            },
            {
              target: marketUSDCAddress,
              value: 0n,
              data: encodeFunctionData({ abi: marketAbi, functionName: "deposit", args: [10_000_000n, borrower] }),
            },
            propose(
              2_000_000n,
              ProposalType.BorrowAtMaturity,
              encodeAbiParameters(
                [{ type: "uint256" }, { type: "uint256" }, { type: "address" }],
                [maturity, 3_000_000n, padHex("0x9a1db", { size: 20 })],
              ),
            ),
            propose(
              2_000_000n,
              ProposalType.RepayAtMaturity,
              encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [maturity, 1_000_000n]),
            ),
            propose(
              3_000_000n,
              ProposalType.RollDebt,
              encodeAbiParameters(
                [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
                [maturity, maturity + 2_419_200n, 3_000_000n, WAD],
              ),
            ),
          ],
        ],
      }),
    });
    expect(batched).toBe("success");
    await client.mine({ blocks: 1, interval: proposalManager.delay.default });
    const [{ address: manager } = {}] = parseEventLogs({
      abi: proposalManagerAbi,
      eventName: "Proposed",
      logs: queued,
    });
    assert.ok(manager);
    const next = () =>
      client.readContract({ address: manager, abi: proposalManagerAbi, functionName: "nonces", args: [borrower] });
    const network = activityChains.get(remote.id);
    assert.ok(network?.smartAccount);
    const keeper = wallet(privateKeyToAccount(padHex("0x69")), network);
    for (let nonce = await next(); nonce < 3n; nonce = await next()) {
      await keeper.exaSend(
        { name: "execute proposal", op: "exa.execute", attributes: { account: borrower } },
        {
          address: borrower,
          abi: [...exaPluginAbi, ...proposalManagerAbi],
          functionName: "executeProposal",
          args: [nonce],
        },
        { ignore: ["NoProposal", "NotNext"] },
      );
    }
    const [[repay, roll], [loaned, rolled]] = await Promise.all([
      client.getContractEvents({
        address: marketUSDCAddress,
        abi: marketAbi,
        eventName: "RepayAtMaturity",
        args: { borrower },
        fromBlock: proposed,
        strict: true,
      }),
      client.getContractEvents({
        address: marketUSDCAddress,
        abi: marketAbi,
        eventName: "BorrowAtMaturity",
        args: { borrower },
        fromBlock: proposed,
        strict: true,
      }),
    ]);
    const [deposit] = parseEventLogs({ abi: marketAbi, eventName: "Deposit", logs: queued });
    assert.ok(repay);
    assert.ok(roll);
    assert.ok(loaned);
    assert.ok(rolled);
    assert.ok(deposit);
    const priceFeed = await client
      .readContract({ address: auditorAddress, abi: auditorAbi, functionName: "markets", args: [marketUSDCAddress] })
      .then(({ 4: feed }) => feed);
    const [repaid, rolledOver, borrowed, deposited] = await Promise.all(
      [repay, roll, loaned, deposit].map(({ blockNumber }) =>
        Promise.all([
          client.getBlock({ blockNumber }),
          client.readContract({
            address: auditorAddress,
            abi: auditorAbi,
            functionName: "assetPrice",
            args: [priceFeed],
            blockNumber,
          }),
        ]).then(([{ timestamp: time }, usdPrice]) => ({ time, usdPrice })),
      ),
    );
    assert.ok(repaid);
    assert.ok(rolledOver);
    assert.ok(borrowed);
    assert.ok(deposited);
    await vi.waitFor(
      async () => {
        const status = (await fetch("http://localhost:42069/status").then((response) => response.json())) as Record<
          string,
          { block: { number: number } }
        >;
        expect(status[remote.name]?.block.number).toBeGreaterThanOrEqual(
          Math.max(Number(roll.blockNumber), Number(repay.blockNumber)),
        );
      },
      { timeout: 30_000 },
    );
    const [payment, rollPayment] = [
      { log: repay, at: repaid },
      { log: roll, at: rolledOver },
    ].map(({ log: { blockNumber, transactionIndex, logIndex, args }, at: { time } }) => ({
      id: `${remote.id}:${blockNumber}:${transactionIndex}:${logIndex}`,
      timestamp: new Date(Number(time) * 1000).toISOString(),
      amount: Number(args.assets) / 1e6,
      positionAmount: Number(args.positionAssets) / 1e6,
    }));
    assert.ok(payment);
    assert.ok(rollPayment);
    const [repayRow, rollRow] = [
      { ...payment, log: repay, usdPrice: repaid.usdPrice },
      { ...rollPayment, log: roll, usdPrice: rolledOver.usdPrice },
    ].map(({ log, usdPrice, ...row }) => ({
      ...row,
      chainId: remote.id,
      currency: "USDC",
      usdAmount: Number((log.args.assets * usdPrice) / WAD) / 1e6,
      transactionHash: log.transactionHash,
    }));

    const [response, split, pdf, legacy, other] = await Promise.all([
      appClient.index.$get({ query: { include: ["repay", "liquidation"] } }, { headers }),
      appClient.index.$get({ query: { include: ["repay", "rollover"] } }, { headers }),
      appClient.index.$get(
        { query: { maturity: String(maturity) } },
        { headers: { ...headers, accept: "application/pdf" } },
      ),
      appClient.index.$get({ query: { include: ["card", "pay", "received", "repay", "sent"] } }, { headers }),
      appClient.index.$get({ query: { include: ["received", "loan"] } }, { headers }),
    ]);

    expect(legacy.status).toBe(200);
    await expect(legacy.json()).resolves.toStrictEqual([]);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual([
      { ...rollRow, type: "repay" },
      { ...repayRow, type: "repay" },
    ]);
    expect(split.status).toBe(200);
    await expect(split.json()).resolves.toStrictEqual([
      {
        ...rollRow,
        maturity: Number(maturity),
        borrow: {
          amount: Number(rolled.args.assets + rolled.args.fee) / 1e6,
          fee: Number(rolled.args.fee) / 1e6,
          maturity: Number(maturity + 2_419_200n),
          rate: Number(fixedRate(maturity + 2_419_200n, rolled.args.assets, rolled.args.fee, rolledOver.time)) / 1e18,
        },
        type: "rollover",
      },
      { ...repayRow, type: "repay" },
    ]);
    expect(pdf.status).toBe(200);
    expect(statement).toHaveBeenCalledWith(
      expect.objectContaining({ maturity: Number(maturity), payments: [rollPayment, payment] }),
    );
    expect(other.status).toBe(200);
    await expect(other.json()).resolves.toStrictEqual([
      {
        id: `${remote.id}:${loaned.blockNumber}:${loaned.transactionIndex}:${loaned.logIndex}`,
        chainId: remote.id,
        type: "loan",
        currency: "USDC",
        amount: Number(loaned.args.assets) / 1e6,
        usdAmount: Number((loaned.args.assets * borrowed.usdPrice) / WAD) / 1e6,
        fee: Number(loaned.args.fee) / 1e6,
        maturity: Number(maturity),
        rate: Number(fixedRate(maturity, loaned.args.assets, loaned.args.fee, borrowed.time)) / 1e18,
        receiver: getAddress(padHex("0x9a1db", { size: 20 })),
        transactionHash: loaned.transactionHash,
        timestamp: new Date(Number(borrowed.time) * 1000).toISOString(),
      },
      {
        id: `${remote.id}:${deposit.blockNumber}:${deposit.transactionIndex}:${deposit.logIndex}`,
        chainId: remote.id,
        type: "received",
        currency: "USDC",
        amount: Number(deposit.args.assets) / 1e6,
        usdAmount: Number((deposit.args.assets * deposited.usdPrice) / WAD) / 1e6,
        transactionHash: deposit.transactionHash,
        timestamp: new Date(Number(deposited.time) * 1000).toISOString(),
      },
    ]);

    const rolledMaturity = maturity + 2_419_200n;
    const mintAbi = parseAbi(["function mint(address to, uint256 amount)"]);
    const { status: borrowProposed } = await client.waitForTransactionReceipt({
      hash: await owner.writeContract({
        address: borrower,
        abi: upgradeableModularAccountAbi,
        functionName: "executeBatch",
        args: [
          [
            propose(
              100_000n,
              ProposalType.BorrowAtMaturity,
              encodeAbiParameters(
                [{ type: "uint256" }, { type: "uint256" }, { type: "address" }],
                [rolledMaturity, 200_000n, padHex("0x9a1db", { size: 20 })],
              ),
            ),
          ],
        ],
      }),
    });
    expect(borrowProposed).toBe("success");
    await client.mine({ blocks: 1, interval: proposalManager.delay.default });
    const minted = await client.waitForTransactionReceipt({
      hash: await owner.writeContract({
        address: usdcAddress,
        abi: mintAbi,
        functionName: "mint",
        args: [owner.account.address, 1_000_000n],
      }),
    });
    expect(minted.status).toBe("success");
    const approved = await client.waitForTransactionReceipt({
      hash: await owner.writeContract({
        address: usdcAddress,
        abi: erc20Abi,
        functionName: "approve",
        args: [marketUSDCAddress, 1_000_000n],
      }),
    });
    expect(approved.status).toBe("success");
    const external = await client.waitForTransactionReceipt({
      hash: await owner.writeContract({
        address: marketUSDCAddress,
        abi: marketAbi,
        functionName: "repayAtMaturity",
        args: [rolledMaturity, 100_000n, 1_000_000n, borrower],
      }),
    });
    expect(external.status).toBe("success");
    const repaidThenBorrowed = await client.waitForTransactionReceipt({
      hash: await owner.writeContract({
        address: borrower,
        abi: upgradeableModularAccountAbi,
        functionName: "executeBatch",
        args: [
          [
            {
              target: usdcAddress,
              value: 0n,
              data: encodeFunctionData({ abi: mintAbi, functionName: "mint", args: [borrower, 1_000_000n] }),
            },
            {
              target: usdcAddress,
              value: 0n,
              data: encodeFunctionData({
                abi: erc20Abi,
                functionName: "approve",
                args: [marketUSDCAddress, 1_000_000n],
              }),
            },
            {
              target: marketUSDCAddress,
              value: 0n,
              data: encodeFunctionData({
                abi: marketAbi,
                functionName: "repayAtMaturity",
                args: [rolledMaturity, 100_000n, 1_000_000n, borrower],
              }),
            },
            {
              target: marketUSDCAddress,
              value: 0n,
              data: encodeFunctionData({
                abi: marketAbi,
                functionName: "borrowAtMaturity",
                args: [rolledMaturity, 100_000n, 200_000n, padHex("0x9a1db", { size: 20 }), borrower],
              }),
            },
          ],
        ],
      }),
    });
    expect(repaidThenBorrowed.status).toBe("success");
    await vi.waitFor(
      async () => {
        const status = (await fetch("http://localhost:42069/status").then((reply) => reply.json())) as Record<
          string,
          { block: { number: number } }
        >;
        expect(status[remote.name]?.block.number).toBeGreaterThanOrEqual(Number(repaidThenBorrowed.blockNumber));
      },
      { timeout: 30_000 },
    );
    const later = await appClient.index.$get({ query: { include: ["repay", "rollover"] } }, { headers });
    expect(later.status).toBe(200);
    await expect(later.json()).resolves.toStrictEqual([
      expect.objectContaining({ transactionHash: roll.transactionHash, type: "rollover" }),
      expect.objectContaining({ transactionHash: repay.transactionHash, type: "repay" }),
    ]);
    expect(captureException).not.toHaveBeenCalled();
  });
  it("returns loans to non-collectors on every network", async () => {
    const remote = chains[1];
    assert.ok(remote);
    const client = createTestClient({ chain: remote, mode: "anvil", transport: http() })
      .extend(publicActions)
      .extend(walletActions);
    const owner = createWalletClient({
      chain: remote,
      transport: http(),
      account: privateKeyToAccount(generatePrivateKey()),
    });
    const borrower = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.account.address), y: zeroHash });
    const headers = { "test-credential-id": owner.account.address };
    const [collector, former, unrelated] = [
      await client.readContract({ address: exaPluginAddress, abi: exaPluginAbi, functionName: "collector" }),
      privateKeyToAddress(generatePrivateKey()),
      privateKeyToAddress(generatePrivateKey()),
    ];
    const { timestamp } = await client.getBlock({ blockTag: "latest" });
    const maturity = timestamp - (timestamp % 2_419_200n) + 2n * 2_419_200n;
    function borrow(receiver: Hex) {
      return {
        target: marketUSDCAddress,
        value: 0n,
        data: encodeFunctionData({
          abi: marketAbi,
          functionName: "borrowAtMaturity",
          args: [maturity, 100_000n, 200_000n, receiver, borrower],
        }),
      };
    }
    function propose(receiver: Hex) {
      return {
        target: borrower,
        value: 0n,
        data: encodeFunctionData({
          abi: exaPluginAbi,
          functionName: "propose",
          args: [
            marketUSDCAddress,
            100_000n,
            ProposalType.BorrowAtMaturity,
            encodeAbiParameters(
              [{ type: "uint256" }, { type: "uint256" }, { type: "address" }],
              [maturity, 200_000n, receiver],
            ),
          ],
        }),
      };
    }
    await Promise.all([
      client.setBalance({ address: owner.account.address, value: 10n ** 24n }),
      database.insert(credentials).values({
        id: owner.account.address,
        publicKey: new Uint8Array(),
        account: borrower,
        factory: exaAccountFactoryAddress,
      }),
    ]);
    const firewall = await client.readContract({
      address: auditorAddress,
      abi: parseAbi(["function firewall() view returns (address)"]),
      functionName: "firewall",
    });
    const { status: allowed } = await client.waitForTransactionReceipt({
      hash: await client.writeContract({
        address: firewall,
        abi: parseAbi(["function allow(address account, bool allowed)"]),
        functionName: "allow",
        args: [borrower, true],
        account: null,
      }),
    });
    expect(allowed).toBe("success");
    const created = await client.waitForTransactionReceipt({
      hash: await owner.writeContract({
        address: exaAccountFactoryAddress,
        abi: exaAccountFactoryAbi,
        functionName: "createAccount",
        args: [0n, [{ x: hexToBigInt(owner.account.address), y: 0n }]],
      }),
    });
    expect(created.status).toBe("success");
    const emitter = privateKeyToAddress(generatePrivateKey());
    await client.setCode({
      address: emitter,
      bytecode: concatHex([
        "0x73",
        borrower,
        "0x73",
        unrelated,
        "0x7f",
        encodeEventTopics({ abi: exaPluginAbi, eventName: "CollectorSet" })[0],
        "0x60006000a300",
      ]),
    });
    const { status: trusted } = await client.waitForTransactionReceipt({
      hash: await client.writeContract({
        address: exaPluginAddress,
        abi: exaPluginAbi,
        functionName: "allowPlugin",
        args: [emitter, true],
        account: null,
      }),
    });
    expect(trusted).toBe("success");
    const emitted = await client.waitForTransactionReceipt({ hash: await owner.sendTransaction({ to: emitter }) });
    expect(emitted.logs.map(({ address }) => getAddress(address))).toStrictEqual([emitter]);
    const admin = await multicall(client);
    const { status: granted } = await client.waitForTransactionReceipt({
      hash: await client.writeContract({
        address: exaPluginAddress,
        abi: exaPluginAbi,
        functionName: "grantRole",
        args: [zeroHash, admin],
        account: null,
      }),
    });
    expect(granted).toBe("success");
    const rotation = await client.waitForTransactionReceipt({
      hash: await owner.writeContract({
        address: admin,
        abi: multicall3Abi,
        functionName: "aggregate3",
        args: [
          [
            ...[former, collector].map((address) => ({
              target: exaPluginAddress,
              allowFailure: false,
              callData: encodeFunctionData({ abi: exaPluginAbi, functionName: "setCollector", args: [address] }),
            })),
            {
              target: exaPluginAddress,
              allowFailure: false,
              callData: encodeFunctionData({
                abi: exaPluginAbi,
                functionName: "renounceRole",
                args: [zeroHash, admin],
              }),
            },
          ],
        ],
      }),
    });
    expect(
      parseEventLogs({ abi: exaPluginAbi, eventName: "CollectorSet", logs: rotation.logs }).map(({ args }) => args),
    ).toStrictEqual([
      { collector: former, account: getAddress(admin) },
      { collector, account: getAddress(admin) },
    ]);
    const { status: proposed } = await client.waitForTransactionReceipt({
      hash: await owner.writeContract({
        address: borrower,
        abi: upgradeableModularAccountAbi,
        functionName: "executeBatch",
        args: [
          [
            {
              target: usdcAddress,
              value: 0n,
              data: encodeFunctionData({
                abi: parseAbi(["function mint(address to, uint256 amount)"]),
                functionName: "mint",
                args: [borrower, 10_000_000n],
              }),
            },
            {
              target: usdcAddress,
              value: 0n,
              data: encodeFunctionData({
                abi: erc20Abi,
                functionName: "approve",
                args: [marketUSDCAddress, 10_000_000n],
              }),
            },
            {
              target: marketUSDCAddress,
              value: 0n,
              data: encodeFunctionData({ abi: marketAbi, functionName: "deposit", args: [10_000_000n, borrower] }),
            },
            propose(former),
            propose(unrelated),
          ],
        ],
      }),
    });
    expect(proposed).toBe("success");
    await client.mine({ blocks: 1, interval: proposalManager.delay.default });
    const borrowed = await client.waitForTransactionReceipt({
      hash: await owner.writeContract({
        address: borrower,
        abi: upgradeableModularAccountAbi,
        functionName: "executeBatch",
        args: [[borrow(former), borrow(unrelated), borrow(collector)]],
      }),
    });
    expect(borrowed.status).toBe("success");
    expect(
      parseEventLogs({ abi: marketAbi, eventName: "BorrowAtMaturity", logs: borrowed.logs }).map(
        ({ args }) => args.receiver,
      ),
    ).toStrictEqual([former, unrelated, collector]);
    await vi.waitFor(
      async () => {
        const status = (await fetch("http://localhost:42069/status").then((response) => response.json())) as Record<
          string,
          { block: { number: number } }
        >;
        expect(status[remote.name]?.block.number).toBeGreaterThanOrEqual(Number(borrowed.blockNumber));
      },
      { timeout: 30_000 },
    );

    const response = await appClient.index.$get({ query: { include: "loan" } }, { headers });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual([
      expect.objectContaining({ chainId: remote.id, receiver: unrelated, type: "loan" }),
      expect.objectContaining({ chainId: remote.id, receiver: former, type: "loan" }),
    ]);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns withdraws on every network", async () => {
    const remote = chains[1];
    assert.ok(remote);
    const client = createTestClient({ chain: remote, mode: "anvil", transport: http() })
      .extend(publicActions)
      .extend(walletActions);
    const owner = createWalletClient({
      chain: remote,
      transport: http(),
      account: privateKeyToAccount(generatePrivateKey()),
    });
    const sender = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.account.address), y: zeroHash });
    const receiver = padHex("0x69", { size: 20 });
    const [collector] = collectors(remote.id);
    const headers = { "test-credential-id": owner.account.address };
    const call = (data: Hex) => ({ target: sender, value: 0n, data });
    await Promise.all([
      client.setBalance({ address: owner.account.address, value: 10n ** 24n }),
      database.insert(credentials).values({
        id: owner.account.address,
        publicKey: new Uint8Array(),
        account: sender,
        factory: exaAccountFactoryAddress,
      }),
    ]);
    const firewall = await client.readContract({
      address: auditorAddress,
      abi: parseAbi(["function firewall() view returns (address)"]),
      functionName: "firewall",
    });
    const allowed = await client.waitForTransactionReceipt({
      hash: await client.writeContract({
        address: firewall,
        abi: parseAbi(["function allow(address account, bool allowed)"]),
        functionName: "allow",
        args: [sender, true],
        account: null,
      }),
    });
    expect(allowed.status).toBe("success");
    const created = await client.waitForTransactionReceipt({
      hash: await owner.writeContract({
        address: exaAccountFactoryAddress,
        abi: exaAccountFactoryAbi,
        functionName: "createAccount",
        args: [0n, [{ x: hexToBigInt(owner.account.address), y: 0n }]],
      }),
    });
    expect(created.status).toBe("success");
    const emitter = privateKeyToAddress(generatePrivateKey());
    await client.setCode({
      address: emitter,
      bytecode: concatHex([
        "0x73",
        sender,
        "0x73",
        receiver,
        "0x7f",
        encodeEventTopics({ abi: exaPluginAbi, eventName: "CollectorSet" })[0],
        "0x60006000a300",
      ]),
    });
    const { status: trusted } = await client.waitForTransactionReceipt({
      hash: await client.writeContract({
        address: exaPluginAddress,
        abi: exaPluginAbi,
        functionName: "allowPlugin",
        args: [emitter, true],
        account: null,
      }),
    });
    expect(trusted).toBe("success");
    const emitted = await client.waitForTransactionReceipt({ hash: await owner.sendTransaction({ to: emitter }) });
    expect(emitted.logs.map(({ address }) => getAddress(address))).toStrictEqual([emitter]);
    const {
      blockNumber: proposed,
      logs,
      status: batched,
    } = await client.waitForTransactionReceipt({
      hash: await owner.writeContract({
        address: sender,
        abi: upgradeableModularAccountAbi,
        functionName: "executeBatch",
        args: [
          [
            {
              target: usdcAddress,
              value: 0n,
              data: encodeFunctionData({
                abi: [
                  {
                    type: "function",
                    name: "mint",
                    inputs: [{ type: "address" }, { type: "uint256" }],
                    outputs: [],
                    stateMutability: "nonpayable",
                  },
                ],
                functionName: "mint",
                args: [sender, 10_000_000n],
              }),
            },
            {
              target: usdcAddress,
              value: 0n,
              data: encodeFunctionData({
                abi: erc20Abi,
                functionName: "approve",
                args: [marketUSDCAddress, 10_000_000n],
              }),
            },
            {
              target: marketUSDCAddress,
              value: 0n,
              data: encodeFunctionData({ abi: marketAbi, functionName: "deposit", args: [10_000_000n, sender] }),
            },
            call(
              encodeFunctionData({
                abi: exaPluginAbi,
                functionName: "propose",
                args: [
                  marketUSDCAddress,
                  3_000_000n,
                  ProposalType.Withdraw,
                  encodeAbiParameters([{ type: "address" }], [receiver]),
                ],
              }),
            ),
            call(
              encodeFunctionData({
                abi: exaPluginAbi,
                functionName: "propose",
                args: [
                  marketUSDCAddress,
                  2_000_000n,
                  ProposalType.Withdraw,
                  encodeAbiParameters([{ type: "address" }], [collector]),
                ],
              }),
            ),
          ],
        ],
      }),
    });
    expect(batched).toBe("success");
    const queued = parseEventLogs({ abi: proposalManagerAbi, eventName: "Proposed", logs });
    expect(queued).toHaveLength(2);
    await client.mine({ blocks: 1, interval: proposalManager.delay.default });
    const network = activityChains.get(remote.id);
    assert.ok(network?.smartAccount);
    const keeper = wallet(privateKeyToAccount(padHex("0x69")), network);
    for (const {
      args: { nonce },
    } of queued) {
      await keeper.exaSend(
        { name: "execute proposal", op: "exa.execute", attributes: { account: sender } },
        {
          address: sender,
          abi: [...exaPluginAbi, ...proposalManagerAbi],
          functionName: "executeProposal",
          args: [nonce],
        },
        { ignore: ["NoProposal", "NotNext"] },
      );
    }
    const withdraws = await client.getContractEvents({
      address: marketUSDCAddress,
      abi: marketAbi,
      eventName: "Withdraw",
      args: { owner: sender },
      fromBlock: proposed,
      strict: true,
    });
    expect(withdraws.map(({ args }) => ({ receiver: args.receiver, assets: args.assets }))).toStrictEqual([
      { receiver, assets: 3_000_000n },
      { receiver: collector, assets: 2_000_000n },
    ]);
    const [withdraw, collection, ...rest] = withdraws;
    expect(rest).toStrictEqual([]);
    assert.ok(withdraw);
    assert.ok(collection);
    const [{ timestamp }, usdPrice] = await Promise.all([
      client.getBlock({ blockNumber: withdraw.blockNumber }),
      client.readContract({
        address: auditorAddress,
        abi: auditorAbi,
        functionName: "assetPrice",
        args: [
          await client
            .readContract({
              address: auditorAddress,
              abi: auditorAbi,
              functionName: "markets",
              args: [marketUSDCAddress],
            })
            .then(({ 4: feed }) => feed),
        ],
        blockNumber: withdraw.blockNumber,
      }),
    ]);
    await vi.waitFor(
      async () => {
        const status = (await fetch("http://localhost:42069/status").then((response) => response.json())) as Record<
          string,
          { block: { number: number } }
        >;
        expect(status[remote.name]?.block.number).toBeGreaterThanOrEqual(Number(collection.blockNumber));
      },
      { timeout: 30_000 },
    );

    await database.insert(transactions).values({
      id: `offramp-${remote.id}`,
      credentialId: owner.account.address,
      hashes: [withdraw.transactionHash],
      payload: {
        type: "offramp",
        provider: "manteca",
        currency: "ARS",
        status: "COMPLETED",
        amount: 1394.48,
        chainId: remote.id,
      },
    });
    onTestFinished(() =>
      database.delete(transactions).where(eq(transactions.credentialId, owner.account.address)).then(),
    );

    const [response, legacy] = await Promise.all([
      appClient.index.$get({ query: { include: ["sent", "liquidation"] } }, { headers }),
      appClient.index.$get({ query: { include: ["card", "pay", "received", "repay", "sent"] } }, { headers }),
    ]);

    expect(legacy.status).toBe(200);
    await expect(legacy.json()).resolves.not.toContainEqual(expect.objectContaining({ chainId: remote.id }));
    const sent = [
      {
        id: `${remote.id}:${withdraw.blockNumber}:${withdraw.transactionIndex}:${withdraw.logIndex}`,
        chainId: remote.id,
        currency: "USDC",
        amount: 3,
        usdAmount: Number((withdraw.args.assets * usdPrice) / WAD) / 1e6,
        timestamp: new Date(Number(timestamp) * 1000).toISOString(),
        transactionHash: withdraw.transactionHash,
        receiver,
        type: "sent",
        offramp: { provider: "manteca", status: "COMPLETED", currency: "ARS", amount: 1394.48 },
      },
    ];
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual(sent);
    const { collectors: configured } = await vi.importActual<typeof Panda>("../../utils/panda");
    vi.mocked(collectors).mockImplementation((id) =>
      id === remote.id ? [parse(Address, padHex("0xc0", { size: 20 }))] : configured(id),
    );
    onTestFinished(() => {
      vi.mocked(collectors).mockImplementation(configured);
    });
    const rotated = await appClient.index.$get({ query: { include: ["sent", "liquidation"] } }, { headers });

    await expect(rotated.json()).resolves.toStrictEqual(sent);

    const [admin] = await client.getAddresses();
    assert.ok(admin);
    const rotation = await client.waitForTransactionReceipt({
      hash: await client.writeContract({
        account: admin,
        address: exaPluginAddress,
        abi: exaPluginAbi,
        functionName: "setCollector",
        args: [collector],
      }),
    });
    await vi.waitFor(
      async () => {
        const status = (await fetch("http://localhost:42069/status").then((result) => result.json())) as Record<
          string,
          { block: { number: number } }
        >;
        expect(status[remote.name]?.block.number).toBeGreaterThanOrEqual(Number(rotation.blockNumber));
      },
      { timeout: 30_000 },
    );
    const restored = await appClient.index.$get({ query: { include: ["sent", "liquidation"] } }, { headers });

    await expect(restored.json()).resolves.toStrictEqual(sent);
    expect(captureException).not.toHaveBeenCalled();
  });
  it.for(["plugin", "legacy plugin"] as const)(
    "matches weth withdraws of the %s to proposals on their own network",
    { timeout: 120_000 },
    async (kind) => {
      const remote = chains[1];
      assert.ok(remote);
      const [local, ...others] = await Promise.all(
        [anvil.id, remote.id].map(async (id) =>
          // eslint-disable-next-line security/detect-non-literal-fs-filename -- controlled path from broadcast directory
          readFile(`node_modules/@exactly/plugin/broadcast/Legacy.s.sol/${id}/run-latest.json`, "utf8").then(
            (content) =>
              (JSON.parse(content) as { returns: { v0Factory: { value: Address }; v0Plugin: { value: Address } } })
                .returns,
          ),
        ),
      );
      assert.ok(local);
      const { v0Factory, v0Plugin } = local;
      expect(others).toStrictEqual([local]);
      const factory = kind === "plugin" ? exaAccountFactoryAddress : v0Factory.value;
      const plugin = kind === "plugin" ? exaPluginAddress : v0Plugin.value;
      const legacyAbi = parseAbi([
        "function propose(address market, uint256 amount, address receiver)",
        "function withdraw()",
      ]);
      const owner = privateKeyToAccount(generatePrivateKey());
      const withdrawer = deriveAddress(factory, { x: padHex(owner.address), y: zeroHash });
      await database
        .insert(credentials)
        .values({ id: owner.address, publicKey: new Uint8Array(), account: withdrawer, factory });
      const proposals = [];
      for (const [index, network] of [chain, remote].entries()) {
        const client = createTestClient({ chain: network, mode: "anvil", transport: http() })
          .extend(publicActions)
          .extend(walletActions);
        const signer = createWalletClient({ chain: network, transport: http(), account: owner });
        const keeper = createWalletClient({ chain: network, transport: http(), account: walletClient.account });
        const receiver = padHex(index === 0 ? "0x420" : "0x421", { size: 20 });
        await client.setBalance({ address: owner.address, value: 10n ** 24n });
        if (network.id !== chain.id) {
          const firewall = await client.readContract({
            address: auditorAddress,
            abi: parseAbi(["function firewall() view returns (address)"]),
            functionName: "firewall",
          });
          const allowed = await client.waitForTransactionReceipt({
            hash: await client.writeContract({
              address: firewall,
              abi: parseAbi(["function allow(address account, bool allowed)"]),
              functionName: "allow",
              args: [withdrawer, true],
              account: null,
            }),
          });
          assert.equal(allowed.status, "success");
          if (kind === "legacy plugin") {
            const granted = await client.waitForTransactionReceipt({
              hash: await client.writeContract({
                address: plugin,
                abi: parseAbi(["function grantRole(bytes32 role, address account)"]),
                functionName: "grantRole",
                args: [keccak256(toHex("KEEPER_ROLE")), walletClient.account.address],
                account: null,
              }),
            });
            assert.equal(granted.status, "success");
          }
        }
        expect(
          await client.waitForTransactionReceipt({
            hash: await signer.writeContract({
              address: factory,
              abi: exaAccountFactoryAbi,
              functionName: "createAccount",
              args: [0n, [{ x: hexToBigInt(owner.address), y: 0n }]],
            }),
          }),
        ).toMatchObject({ status: "success" });
        await client.setBalance({ address: withdrawer, value: parseEther("0.05") });
        const gap = await mineBeyond(client, proposals.at(-1)?.block ?? 0n);
        const proposed = await client.waitForTransactionReceipt({
          hash: await signer.writeContract({
            address: withdrawer,
            abi: upgradeableModularAccountAbi,
            functionName: "executeBatch",
            gas: 6_666_666n,
            args: [
              [
                {
                  target: wethAddress,
                  value: parseEther("0.05"),
                  data: encodeFunctionData({ abi: parseAbi(["function deposit()"]), functionName: "deposit" }),
                },
                {
                  target: wethAddress,
                  value: 0n,
                  data: encodeFunctionData({
                    abi: erc20Abi,
                    functionName: "approve",
                    args: [marketWETHAddress, parseEther("0.05")],
                  }),
                },
                {
                  target: marketWETHAddress,
                  value: 0n,
                  data: encodeFunctionData({
                    abi: marketAbi,
                    functionName: "deposit",
                    args: [parseEther("0.05"), withdrawer],
                  }),
                },
                {
                  target: withdrawer,
                  value: 0n,
                  data:
                    kind === "plugin"
                      ? encodeFunctionData({
                          abi: exaPluginAbi,
                          functionName: "propose",
                          args: [
                            marketWETHAddress,
                            parseEther("0.01"),
                            ProposalType.Withdraw,
                            encodeAbiParameters([{ type: "address" }], [receiver]),
                          ],
                        })
                      : encodeFunctionData({
                          abi: legacyAbi,
                          functionName: "propose",
                          args: [marketWETHAddress, parseEther("0.01"), receiver],
                        }),
                },
              ],
            ],
          }),
        });
        expect(proposed.status).toBe("success");
        proposals.push({ network, client, keeper, receiver, block: proposed.blockNumber, gap });
      }
      const results = [];
      for (const { network, client, keeper, receiver, gap } of proposals) {
        await client.mine({
          blocks: 1,
          interval:
            kind === "legacy plugin"
              ? 1
              : network.id === chain.id
                ? proposalManager.delay[anvil.id]
                : proposalManager.delay.default,
        });
        let mined = gap;
        for (const { block } of proposals) mined += await mineBeyond(client, block);
        const receipt = await client.waitForTransactionReceipt({
          hash:
            kind === "plugin"
              ? await keeper.writeContract({
                  address: withdrawer,
                  abi: exaPluginAbi,
                  functionName: "executeProposal",
                  gas: 6_666_666n,
                  args: [0n],
                })
              : await keeper.writeContract({
                  address: withdrawer,
                  abi: legacyAbi,
                  functionName: "withdraw",
                  gas: 6_666_666n,
                }),
        });
        const [withdraw, ...rest] = parseEventLogs({ abi: marketAbi, eventName: "Withdraw", logs: receipt.logs });
        expect(rest).toStrictEqual([]);
        assert.ok(withdraw);
        expect(withdraw.args.receiver).toBe(plugin);
        const [{ timestamp }, usdPrice] = await Promise.all([
          client.getBlock({ blockNumber: receipt.blockNumber }),
          assetPrice(wethAddress, receipt.blockNumber, client),
        ]);
        await vi.waitFor(
          async () => {
            const status = (await fetch("http://localhost:42069/status").then((response) => response.json())) as Record<
              string,
              { block: { number: number } }
            >;
            expect(status[network.name]?.block.number).toBeGreaterThanOrEqual(Number(receipt.blockNumber));
          },
          { timeout: 30_000 + 50 * mined },
        );
        results.push({
          id: `${network.id}:${withdraw.blockNumber}:${withdraw.transactionIndex}:${withdraw.logIndex}`,
          ...(network.id === chain.id ? {} : { chainId: network.id }),
          type: "sent",
          currency: "WETH",
          amount: 0.01,
          usdAmount: Number((parseEther("0.01") * usdPrice) / WAD) / 1e18,
          receiver,
          transactionHash: withdraw.transactionHash,
          timestamp: new Date(Number(timestamp) * 1000).toISOString(),
        });
      }

      const response = await appClient.index.$get(
        { query: { include: ["sent", "liquidation"] } },
        { headers: { "test-credential-id": owner.address } },
      );

      expect(response.status).toBe(200);
      const sent = (await response.json()) as typeof results;
      expect(sent.toSorted((a, b) => a.id.localeCompare(b.id))).toStrictEqual(
        results.toSorted((a, b) => a.id.localeCompare(b.id)),
      );
      expect(captureException).not.toHaveBeenCalled();
    },
  );

  it("returns swaps on every network", async () => {
    const remote = chains[1];
    assert.ok(remote);
    const client = createTestClient({ chain: remote, mode: "anvil", transport: http() })
      .extend(publicActions)
      .extend(walletActions);
    const owner = createWalletClient({
      chain: remote,
      transport: http(),
      account: privateKeyToAccount(generatePrivateKey()),
    });
    const receiver = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.account.address), y: zeroHash });
    const headers = { "test-credential-id": owner.account.address };
    await Promise.all([
      client.setBalance({ address: owner.account.address, value: 10n ** 24n }),
      database.insert(credentials).values({
        id: owner.account.address,
        publicKey: new Uint8Array(),
        account: receiver,
        factory: exaAccountFactoryAddress,
      }),
    ]);
    await client.waitForTransactionReceipt({
      hash: await owner.writeContract({
        address: exaAccountFactoryAddress,
        abi: exaAccountFactoryAbi,
        functionName: "createAccount",
        args: [0n, [{ x: hexToBigInt(owner.account.address), y: 0n }]],
      }),
    });
    await client.waitForTransactionReceipt({
      hash: await owner.writeContract({
        address: usdcAddress,
        abi: parseAbi(["function mint(address to, uint256 amount)"]),
        functionName: "mint",
        args: [receiver, 1_000_000n],
      }),
    });
    const { blockNumber, logs } = await client.waitForTransactionReceipt({
      hash: await owner.writeContract({
        address: receiver,
        abi: upgradeableModularAccountAbi,
        functionName: "execute",
        args: [
          receiver,
          0n,
          encodeFunctionData({
            abi: exaPluginAbi,
            functionName: "swap",
            args: [
              usdcAddress,
              wethAddress,
              1_000_000n,
              0n,
              encodeFunctionData({
                abi: mockSwapperAbi,
                functionName: "swapExactAmountIn",
                args: [usdcAddress, 1_000_000n, wethAddress, 0n, receiver],
              }),
            ],
          }),
        ],
      }),
    });
    const [swap, ...rest] = parseEventLogs({ abi: mockSwapperAbi, eventName: "LiFiGenericSwapCompleted", logs });
    expect(rest).toStrictEqual([]);
    assert.ok(swap);
    const [{ timestamp }, toUsdPrice] = await Promise.all([
      client.getBlock({ blockNumber }),
      assetPrice(wethAddress, blockNumber, client),
    ]);
    await vi.waitFor(
      async () => {
        const status = (await fetch("http://localhost:42069/status").then((response) => response.json())) as Record<
          string,
          { block: { number: number } }
        >;
        expect(status[remote.name]?.block.number).toBeGreaterThanOrEqual(Number(blockNumber));
      },
      { timeout: 30_000 },
    );

    const response = await appClient.index.$get({ query: { include: "swap" } }, { headers });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual([
      {
        id: `${remote.id}:${blockNumber}:${swap.transactionIndex}:${swap.logIndex}`,
        chainId: remote.id,
        type: "swap",
        currency: "WETH",
        amount: Number(swap.args.toAmount) / 1e18,
        usdAmount: Number((swap.args.toAmount * toUsdPrice) / WAD) / 1e18,
        from: { currency: "USDC", amount: 1 },
        timestamp: new Date(Number(timestamp) * 1000).toISOString(),
        transactionHash: swap.transactionHash,
      },
    ]);
    expect(captureException).not.toHaveBeenCalled();
  });
});

describe.concurrent("authenticated", () => {
  describe("card", { concurrent: false }, () => {
    type CardActivity = InferOutput<
      typeof CreditActivity | typeof DebitActivity | typeof InstallmentsActivity | typeof PandaActivity
    > & { cardId: string; lastFour: string };
    let activity: CardActivity[];
    let installment: { hash: Hash; maturity: string };
    let maturity: string;

    beforeAll(async () => {
      await database.insert(cards).values([
        { id: "first-activity-card", credentialId: "bob", tenant: "OP", lastFour: "1234" },
        { id: "second-activity-card", credentialId: "bob", tenant: "OP", lastFour: "6789" },
      ]);
      const borrows = await anvilClient
        .getContractEvents({
          abi: marketAbi,
          eventName: "BorrowAtMaturity",
          address: [...markets],
          args: { borrower: account },
          toBlock: "latest",
          fromBlock: 0n,
          strict: true,
        })
        .then((logs) => logs.filter(({ args }) => args.caller !== debtManagerAddress));
      assert.ok(borrows[0], "expected at least one BorrowAtMaturity event");
      maturity = String(borrows[0].args.maturity);
      const logs = [
        ...borrows,
        ...(await anvilClient.getContractEvents({
          abi: marketAbi,
          eventName: "Withdraw",
          address: [...markets],
          args: { owner: account },
          toBlock: "latest",
          fromBlock: 0n,
          strict: true,
        })),
      ];
      const timestamps = await Promise.all(
        [...new Set(logs.map(({ blockNumber }) => blockNumber))].map((blockNumber) =>
          anvilClient.getBlock({ blockNumber }),
        ),
      ).then((blocks) => new Map(blocks.map(({ number, timestamp }) => [number, timestamp])));
      const txs = [
        ...[
          ...logs.reduce((m, { args, transactionHash: h, ...v }) => {
            const d = m.get(h) ?? { ...v, events: [] as (typeof logs)[number]["args"][] };
            return m.set(h, (d.events.push(args), d));
          }, new Map<Hash, { blockNumber: bigint; eventName: string; events: (typeof logs)[number]["args"][] }>()),
        ].map(([hash, { blockNumber, eventName, events }], index) => {
          const blockTimestamp = timestamps.get(blockNumber)!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
          const total = events.reduce((sum, { assets }) => sum + assets, 0n);
          const createdAt = new Date(Number(blockTimestamp) * 1000).toISOString();
          const { payload, hashes } =
            index === 0
              ? {
                  hashes: [hash] as [Hash],
                  payload: {
                    operation_id: String(index),
                    type: "cryptomate",
                    data: {
                      created_at: createdAt,
                      bill_amount: Number(total) / 1e6,
                      transaction_amount: (1200 * Number(total)) / 1e6,
                      transaction_currency_code: "ARS",
                      merchant_data: { name: "Merchant", country: "ARG", city: "Buenos Aires", state: "BA" },
                    },
                  },
                }
              : {
                  hashes: index === 1 ? ([hash] as [Hash]) : ([hash, zeroHash] as [Hash, Hash]),
                  payload: {
                    type: "panda",
                    bodies: (index === 1 ? ["completed"] : ["created", "completed"]).map((action) => ({
                      action,
                      resource: "transaction",
                      createdAt,
                      body: {
                        id: String(index),
                        spend: {
                          ...spendTemplate,
                          amount: Number(total) / 1e4,
                          localAmount: (1200 * Number(total)) / 1e4,
                          ...(action === "completed" && {
                            enrichedMerchantIcon: "https://storage.googleapis.com/icon/icon.png",
                          }),
                        },
                      },
                    })),
                  },
                };
          return {
            id: String(index),
            cardId: index === 0 ? "first-activity-card" : "second-activity-card",
            lastFour: index === 0 ? "1234" : "6789",
            hashes,
            payload,
            hash,
            blockNumber,
            eventName,
            events,
            blockTimestamp,
          };
        }),
        {
          id: "transaction-declined",
          cardId: "first-activity-card",
          lastFour: "1234",
          hashes: [zeroHash],
          hash: zeroHash,
          blockNumber: 0n,
          eventName: "request declined",
          events: [],
          blockTimestamp: 0n,
          payload: {
            type: "panda",
            bodies: [
              {
                id: "aa8b527b-c508-4550-954d-f85a25335113",
                body: {
                  id: "ac89fe24-8c17-48d5-b0df-efdd80695ed4",
                  type: "spend",
                  spend: { ...spendTemplate, amount: 1500, localAmount: 1500, localCurrency: "usd" },
                },
                action: "created",
                resource: "transaction",
                createdAt: new Date(0).toISOString(),
                status: "declined" as const,
                reason: "insufficient funds" as const,
              },
              {
                id: "bb8b527b-c508-4550-954d-f85a25335114",
                body: {
                  id: "ac89fe24-8c17-48d5-b0df-efdd80695ed4",
                  type: "spend",
                  spend: { ...spendTemplate, amount: 1500, localAmount: 1500, localCurrency: "usd" },
                },
                action: "requested",
                resource: "transaction",
                createdAt: new Date(0).toISOString(),
                status: "declined" as const,
                reason: "insufficient funds" as const,
              },
            ],
          },
        },
      ];

      await database
        .insert(transactions)
        .values(txs.map(({ id, cardId, hashes, payload }) => ({ id, cardId, hashes, payload })));

      activity = txs
        .map(({ cardId, lastFour, hashes, payload, hash, blockNumber, eventName, events, blockTimestamp }) => {
          const panda = safeParse(PandaActivity, {
            ...(payload as object),
            hashes,
            borrows:
              eventName === "Withdraw"
                ? hashes.map(() => null)
                : hashes.map((currentHash) =>
                    currentHash === hash && events.length > 0 ? { timestamp: blockTimestamp, events } : null,
                  ),
          });
          if (panda.success) return { ...panda.output, cardId, lastFour };
          const eventCount = eventName === "Withdraw" ? 0 : events.length;
          const cryptomate = safeParse({ 0: DebitActivity, 1: CreditActivity }[eventCount] ?? InstallmentsActivity, {
            ...(payload as object),
            hash,
            events: eventCount > 0 ? events : undefined,
            blockTimestamp: eventCount > 0 ? blockTimestamp : undefined,
          });
          if (cryptomate.success) return { ...cryptomate.output, cardId, lastFour };
          throw new Error("bad test setup");
        })
        .toSorted(
          (a, b) => b.timestamp.localeCompare(a.timestamp) || b.id.localeCompare(a.id, undefined, { numeric: true }),
        );
      const operation = activity
        .flatMap((item) => ("operations" in item ? item.operations : []))
        .find((item) => "borrow" in item && "installments" in item.borrow);
      assert.ok(operation && "borrow" in operation && "installments" in operation.borrow, "expected installments");
      const second = operation.borrow.installments[1];
      assert.ok(second, "expected second installment");
      installment = { hash: operation.transactionHash, maturity: String(second.maturity) };
    }, 66_666);

    it("returns the card transaction", async () => {
      const receipt = vi.spyOn(publicClient, "getTransactionReceipt");
      const response = await appClient.index.$get(
        { query: { include: "card" } },
        { headers: { "test-credential-id": "bob" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject(httpSerialize(activity));
      expect(receipt).not.toHaveBeenCalled();
    });

    it("returns declined transaction in http response", async () => {
      const txId = "ac89fe24-8c17-48d5-b0df-efdd80695ed4";
      expect.hasAssertions();
      const response = await appClient.index.$get(
        { query: { include: "card" } },
        { headers: { "test-credential-id": "bob" } },
      );

      expect(response.status).toBe(200);
      const json = (await response.json()) as { id: string }[];
      const declined = json.find(({ id }) => id === txId);
      assert.ok(declined, "expected declined transaction in response");
      expect(declined).toStrictEqual(httpSerialize(activity.find(({ id }) => id === txId)));
    });

    it("keeps the landed retry of a debit", async () => {
      const [landed] = await database
        .select({ hash: indexer.withdraws.hash })
        .from(indexer.withdraws)
        .where(
          and(
            eq(indexer.withdraws.chainId, chain.id),
            eq(indexer.withdraws.account, account.toLowerCase() as Hex),
            eq(indexer.withdraws.market, marketUSDCAddress.toLowerCase() as Hex),
          ),
        )
        .limit(1);
      assert.ok(landed, "expected a usdc withdraw");
      const bodies = [retried(0), retried(1)];
      await database.insert(transactions).values([
        {
          id: "retried",
          cardId: "first-activity-card",
          hashes: [padHex("0x1", { size: 32 }), landed.hash],
          payload: { type: "panda", bodies },
        },
      ]);
      try {
        const response = await appClient.index.$get(
          { query: { include: "card" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(response.status).toBe(200);
        const json = (await response.json()) as { id: string }[];
        expect(json.find(({ id }) => id === "retried")).toStrictEqual(
          httpSerialize({
            ...parse(PandaActivity, { type: "panda", hashes: [landed.hash], borrows: [null], bodies: [bodies[1]] }),
            cardId: "first-activity-card",
            lastFour: "1234",
          }),
        );
      } finally {
        await database.delete(transactions).where(eq(transactions.id, "retried"));
      }
    });

    it("keeps the landed retry of a legacy attempt", async () => {
      const [landed] = await anvilClient.getContractEvents({
        abi: marketAbi,
        eventName: "Withdraw",
        address: marketUSDCAddress,
        args: { caller: account, owner: account },
        toBlock: "latest",
        fromBlock: 0n,
        strict: true,
      });
      assert.ok(landed, "expected a usdc withdraw");
      const bodies = [{ ...retried(0), chainId: undefined }, retried(1)];
      await database.insert(transactions).values([
        {
          id: "retried",
          cardId: "first-activity-card",
          hashes: [padHex("0x1", { size: 32 }), landed.transactionHash],
          payload: { type: "panda", bodies },
        },
      ]);
      try {
        const response = await appClient.index.$get(
          { query: { include: "card" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(response.status).toBe(200);
        const json = (await response.json()) as { id: string }[];
        expect(json.find(({ id }) => id === "retried")).toStrictEqual(
          httpSerialize({
            ...parse(PandaActivity, {
              type: "panda",
              hashes: [landed.transactionHash],
              borrows: [null],
              bodies: [bodies[1]],
            }),
            cardId: "first-activity-card",
            lastFour: "1234",
          }),
        );
      } finally {
        await database.delete(transactions).where(eq(transactions.id, "retried"));
      }
    });

    it("reads retries on their own network", async () => {
      const remote = createTestClient({
        chain: alchemyChains.get(moonbeamDev.id) as Chain,
        mode: "anvil",
        transport: http(),
      })
        .extend(publicActions)
        .extend(walletActions);
      const sender = privateKeyToAccount(generatePrivateKey());
      await remote.setBalance({ address: sender.address, value: 10n ** 18n });
      const landed = await remote.waitForTransactionReceipt({
        hash: await remote.sendTransaction({ account: sender, to: account, value: 1n }),
      });
      expect(landed.status).toBe("success");
      const hashes = [padHex("0x1", { size: 32 }), landed.transactionHash];
      const bodies = [retried(0), retried(1)].map((body) => ({ ...body, chainId: moonbeamDev.id }));
      await database
        .insert(transactions)
        .values([{ id: "remote", cardId: "first-activity-card", hashes, payload: { type: "panda", bodies } }]);
      try {
        const response = await appClient.index.$get(
          { query: { include: "card" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(response.status).toBe(200);
        const json = (await response.json()) as { id: string }[];
        expect(json.find(({ id }) => id === "retried")).toStrictEqual(
          httpSerialize({
            ...parse(PandaActivity, { type: "panda", hashes: [hashes[1]], borrows: [null], bodies: [bodies[1]] }),
            cardId: "first-activity-card",
            lastFour: "1234",
          }),
        );
      } finally {
        await database.delete(transactions).where(eq(transactions.id, "remote"));
      }
    });

    it("keeps the landed retry on another network", async () => {
      const remote = createTestClient({
        chain: alchemyChains.get(moonbeamDev.id) as Chain,
        mode: "anvil",
        transport: http(),
      })
        .extend(publicActions)
        .extend(walletActions);
      const sender = privateKeyToAccount(generatePrivateKey());
      await remote.setBalance({ address: sender.address, value: 10n ** 18n });
      const landed = await remote.waitForTransactionReceipt({
        hash: await remote.sendTransaction({ account: sender, to: account, value: 1n }),
      });
      expect(landed.status).toBe("success");
      const hashes = [padHex("0x1", { size: 32 }), landed.transactionHash];
      const bodies = [retried(0), { ...retried(1), chainId: moonbeamDev.id }];
      await database
        .insert(transactions)
        .values([{ id: "landed-retry", cardId: "first-activity-card", hashes, payload: { type: "panda", bodies } }]);
      try {
        const response = await appClient.index.$get(
          { query: { include: "card" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(response.status).toBe(200);
        const json = (await response.json()) as { id: string }[];
        expect(json.find(({ id }) => id === "retried")).toStrictEqual(
          httpSerialize({
            ...parse(PandaActivity, { type: "panda", hashes: [hashes[1]], borrows: [null], bodies: [bodies[1]] }),
            cardId: "first-activity-card",
            lastFour: "1234",
          }),
        );
      } finally {
        await database.delete(transactions).where(eq(transactions.id, "landed-retry"));
      }
    });

    it("reads base program card retries on the base program network", async () => {
      const remote = createTestClient({
        chain: alchemyChains.get(moonbeamDev.id) as Chain,
        mode: "anvil",
        transport: http(),
      })
        .extend(publicActions)
        .extend(walletActions);
      const sender = privateKeyToAccount(generatePrivateKey());
      await remote.setBalance({ address: sender.address, value: 10n ** 18n });
      const landed = await remote.waitForTransactionReceipt({
        hash: await remote.sendTransaction({ account: sender, to: account, value: 1n }),
      });
      expect(landed.status).toBe("success");
      await expect(anvilClient.getTransactionReceipt({ hash: landed.transactionHash })).rejects.toThrow(
        TransactionReceiptNotFoundError,
      );
      const hashes = [padHex("0x1", { size: 32 }), landed.transactionHash];
      const bodies = [retried(0), retried(1)].map((body) => ({ ...body, chainId: undefined }));
      await database
        .insert(cards)
        .values([{ id: "base-retry-card", credentialId: "bob", tenant: "BASE", lastFour: "4321" }]);
      await database
        .insert(transactions)
        .values([{ id: "base-retry", cardId: "base-retry-card", hashes, payload: { type: "panda", bodies } }]);
      try {
        const response = await appClient.index.$get(
          { query: { include: "card" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(response.status).toBe(200);
        await expect(
          response
            .json()
            .then((items) => (items as { cardId?: string }[]).filter(({ cardId }) => cardId === "base-retry-card")),
        ).resolves.toStrictEqual([
          httpSerialize({
            ...parse(PandaActivity, {
              type: "panda",
              home: moonbeamDev.id,
              hashes: [hashes[1]],
              borrows: [null],
              bodies: [bodies[1]],
            }),
            cardId: "base-retry-card",
            lastFour: "4321",
          }),
        ]);
      } finally {
        await database.delete(transactions).where(eq(transactions.id, "base-retry"));
        await database.delete(cards).where(eq(cards.id, "base-retry-card"));
      }
    });

    it("reads card borrows only on networks of card spends", async () => {
      const remote = clients.get(moonbeamDev.id);
      assert.ok(remote, "expected remote client");
      const head = vi.spyOn(remote, "request");
      const response = await appClient.index.$get(
        { query: { include: "card" } },
        { headers: { "test-credential-id": "bob" } },
      );

      expect(response.status).toBe(200);
      expect(head).not.toHaveBeenCalledWith({ method: "eth_blockNumber" });
    });

    it("reads home borrows once for card purchases and payments", async () => {
      const head = vi.spyOn(publicClient, "request");
      const response = await appClient.index.$get(
        { query: { include: ["card", "pay"] } },
        { headers: { "test-credential-id": "bob" } },
      );

      expect(response.status).toBe(200);
      expect(
        (head.mock.calls as unknown as [{ method: string }][]).filter(([{ method }]) => method === "eth_blockNumber"),
      ).toHaveLength(1);
    });

    it("skips remote network reads when every card spend is on the home network", async () => {
      const select = vi.spyOn(database, "select");
      const response = await appClient.index.$get(
        { query: { include: "card" } },
        { headers: { "test-credential-id": "bob" } },
      );

      expect(response.status).toBe(200);
      expect(
        (select.mock.calls as [Record<string, unknown> | undefined][]).filter(([fields = {}]) =>
          ["chainId,latest", "chainId,address"].includes(Object.keys(fields).join(",")),
        ),
      ).toHaveLength(0);
    });

    it.each([
      { title: "", filtered: false },
      { title: " when filtering by maturity", filtered: true },
    ])("returns card borrows on the network of a card spend$title", async ({ filtered }) => {
      const { credentialId, cardId, receipt, statement, borrows } = await remoteBorrow();
      const id = `remote-borrow-${String(filtered)}`;
      const bodies = [{ ...retried(0), chainId: moonbeamDev.id, body: { ...retried(0).body, id } }];
      await database
        .insert(transactions)
        .values([{ id, cardId, hashes: [receipt.transactionHash], payload: { type: "panda", bodies } }]);
      const select = database.select.bind(database);
      const checkpoints = vi.spyOn(database, "select").mockImplementation(((fields?: Parameters<typeof select>[0]) => {
        if (!fields || Object.keys(fields).join(",") !== "chainId,latest") return fields ? select(fields) : select();
        const rows = select(fields)
          .from(indexer.checkpoints)
          .then((found) =>
            (found as { chainId: number; latest: string }[]).map((checkpoint) =>
              checkpoint.chainId === moonbeamDev.id
                ? {
                    ...checkpoint,
                    latest: `${checkpoint.latest.slice(0, 26)}${String(receipt.blockNumber - 1n).padStart(16, "0")}${checkpoint.latest.slice(42)}`,
                  }
                : checkpoint,
            ),
          );
        return { from: () => Object.assign(rows, { where: () => rows }) };
      }) as unknown as typeof select);
      try {
        const response = await appClient.index.$get(
          { query: { include: "card", ...(filtered && { maturity: String(statement) }) } },
          { headers: { "test-credential-id": credentialId } },
        );

        expect(response.status).toBe(200);
        const json = (await response.json()) as { id: string }[];
        expect(json.find((entry) => entry.id === id)).toStrictEqual(
          httpSerialize({
            ...parse(PandaActivity, { type: "panda", hashes: [receipt.transactionHash], borrows, bodies }),
            cardId,
            lastFour: "7272",
          }),
        );
        expect(captureException).not.toHaveBeenCalled();
      } finally {
        checkpoints.mockRestore();
        await database.delete(transactions).where(eq(transactions.id, id));
      }
    });

    it("reads base program card borrows when filtering by maturity", async () => {
      const remote = clients.get(moonbeamDev.id);
      assert.ok(remote, "expected remote client");
      const head = vi.spyOn(remote, "request");
      const hashes = [padHex("0x1", { size: 32 })];
      const bodies = [{ ...retried(0), chainId: undefined }];
      await database
        .insert(cards)
        .values([{ id: "base-maturity-card", credentialId: "bob", tenant: "BASE", lastFour: "4321" }]);
      await database
        .insert(transactions)
        .values([{ id: "base-maturity", cardId: "base-maturity-card", hashes, payload: { type: "panda", bodies } }]);
      try {
        const response = await appClient.index.$get(
          { query: { include: "card", maturity } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(response.status).toBe(200);
        expect(head).toHaveBeenCalledWith({ method: "eth_blockNumber" });
      } finally {
        await database.delete(transactions).where(eq(transactions.id, "base-maturity"));
        await database.delete(cards).where(eq(cards.id, "base-maturity-card"));
      }
    });

    it("skips receipts of retries on unknown networks", async () => {
      const receipt = vi.spyOn(publicClient, "getTransactionReceipt");
      const hashes = [padHex("0x1", { size: 32 }), padHex("0x2", { size: 32 })];
      const bodies = [retried(0), retried(1)].map((body) => ({ ...body, chainId: 1 }));
      await database
        .insert(transactions)
        .values([{ id: "unknown", cardId: "first-activity-card", hashes, payload: { type: "panda", bodies } }]);
      try {
        const response = await appClient.index.$get(
          { query: { include: "card" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(response.status).toBe(200);
        const json = (await response.json()) as { id: string }[];
        expect(json.find(({ id }) => id === "retried")).toStrictEqual(
          httpSerialize({
            ...parse(PandaActivity, { type: "panda", hashes: [hashes[0]], borrows: [null], bodies: [bodies[0]] }),
            cardId: "first-activity-card",
            lastFour: "1234",
          }),
        );
        expect(receipt).not.toHaveBeenCalled();
      } finally {
        await database.delete(transactions).where(eq(transactions.id, "unknown"));
      }
    });

    it("keeps the first attempt when the retry reverted", async () => {
      const sender = privateKeyToAccount(generatePrivateKey());
      await anvilClient.setBalance({ address: sender.address, value: 10n ** 18n });
      const reverted = await anvilClient.waitForTransactionReceipt({
        hash: await anvilClient.sendTransaction({
          account: sender,
          to: usdcAddress,
          data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [account, 1n] }),
          gas: 100_000n,
        }),
      });
      expect(reverted.status).toBe("reverted");
      const hashes = [padHex("0x1", { size: 32 }), reverted.transactionHash];
      const bodies = [retried(0), retried(1)];
      await database
        .insert(transactions)
        .values([{ id: "reverted", cardId: "first-activity-card", hashes, payload: { type: "panda", bodies } }]);
      try {
        const response = await appClient.index.$get(
          { query: { include: "card" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(response.status).toBe(200);
        const json = (await response.json()) as { id: string }[];
        expect(json.find(({ id }) => id === "retried")).toStrictEqual(
          httpSerialize({
            ...parse(PandaActivity, { type: "panda", hashes: [hashes[0]], borrows: [null], bodies: [bodies[0]] }),
            cardId: "first-activity-card",
            lastFour: "1234",
          }),
        );
      } finally {
        await database.delete(transactions).where(eq(transactions.id, "reverted"));
      }
    });

    it("counts two settled attempts of one event once", async () => {
      const sender = privateKeyToAccount(generatePrivateKey());
      await anvilClient.setBalance({ address: sender.address, value: 10n ** 18n });
      const hashes = await Promise.all(
        [0, 1].map(async (nonce) =>
          anvilClient
            .waitForTransactionReceipt({
              hash: await anvilClient.sendTransaction({ account: sender, to: account, value: 1n, nonce }),
            })
            .then(({ status, transactionHash }) => {
              expect(status).toBe("success");
              return transactionHash;
            }),
        ),
      );
      const bodies = [retried(0), retried(1)];
      await database
        .insert(transactions)
        .values([{ id: "settled-twice", cardId: "first-activity-card", hashes, payload: { type: "panda", bodies } }]);
      try {
        const response = await appClient.index.$get(
          { query: { include: "card" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(response.status).toBe(200);
        const json = (await response.json()) as { id: string; operations: unknown[]; usdAmount: number }[];
        const item = json.find(({ id }) => id === "retried");
        expect(item).toStrictEqual(
          httpSerialize({
            ...parse(PandaActivity, { type: "panda", hashes, borrows: [null, null], mined: [true, true], bodies }),
            cardId: "first-activity-card",
            lastFour: "1234",
          }),
        );
        expect(item?.operations).toHaveLength(2);
        expect(item?.usdAmount).toBeCloseTo(232.53);
      } finally {
        await database.delete(transactions).where(eq(transactions.id, "settled-twice"));
      }
    });

    it("reads a repeated retry hash once", async () => {
      const receipt = vi.spyOn(publicClient, "getTransactionReceipt");
      const hashes = [padHex("0x51", { size: 32 }), padHex("0x51", { size: 32 })];
      await database.insert(transactions).values([
        {
          id: "repeated",
          cardId: "first-activity-card",
          hashes,
          payload: { type: "panda", bodies: [retried(0), retried(1)] },
        },
      ]);
      try {
        const response = await appClient.index.$get(
          { query: { include: "card" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(response.status).toBe(200);
        expect(receipt.mock.calls.filter(([{ hash }]) => hashes.includes(hash))).toStrictEqual([[{ hash: hashes[0] }]]);
        const json = (await response.json()) as { id: string; operations: unknown[]; usdAmount: number }[];
        const item = json.find(({ id }) => id === "retried");
        expect(item?.operations).toHaveLength(1);
        expect(item?.usdAmount).toBeCloseTo(232.53);
      } finally {
        await database.delete(transactions).where(eq(transactions.id, "repeated"));
      }
    });

    it("bounds receipt reads of a large retry set", async () => {
      const hashes = Array.from({ length: 30 }, (_, index) => padHex(toHex(0x10_00 + index), { size: 32 }));
      const read = publicClient.getTransactionReceipt.bind(publicClient);
      let reading = 0;
      let peak = 0;
      const receipt = vi.spyOn(publicClient, "getTransactionReceipt").mockImplementation(async (parameters) => {
        if (!hashes.includes(parameters.hash)) return read(parameters);
        peak = Math.max(peak, ++reading);
        await new Promise((resolve) => setTimeout(resolve, 5));
        reading--;
        return read(parameters);
      });
      await database.insert(transactions).values([
        {
          id: "many",
          cardId: "first-activity-card",
          hashes,
          payload: { type: "panda", bodies: hashes.map((_, index) => retried(index)) },
        },
      ]);
      try {
        const response = await appClient.index.$get(
          { query: { include: "card" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(response.status).toBe(200);
        expect(receipt.mock.calls.filter(([{ hash }]) => hashes.includes(hash))).toHaveLength(hashes.length);
        expect(peak).toBe(8);
        const json = (await response.json()) as { id: string; operations: unknown[]; usdAmount: number }[];
        const item = json.find(({ id }) => id === "retried");
        expect(item?.operations).toHaveLength(1);
        expect(item?.usdAmount).toBeCloseTo(232.53);
      } finally {
        await database.delete(transactions).where(eq(transactions.id, "many"));
      }
    });

    it("stops receipt reads after a failure", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const hashes = Array.from({ length: 30 }, (_, index) => padHex(toHex(0x20_00 + index), { size: 32 }));
      const read = publicClient.getTransactionReceipt.bind(publicClient);
      const receipt = vi.spyOn(publicClient, "getTransactionReceipt").mockImplementation(async (parameters) => {
        if (!hashes.includes(parameters.hash)) return read(parameters);
        await new Promise((resolve) => setTimeout(resolve, 5));
        throw new Error("receipt");
      });
      await database.insert(transactions).values([
        {
          id: "failing",
          cardId: "first-activity-card",
          hashes,
          payload: { type: "panda", bodies: hashes.map((_, index) => retried(index)) },
        },
      ]);
      try {
        const response = await appClient.index.$get(
          { query: { include: "card" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(response.status).toBe(500);
        expect(error).toHaveBeenCalledExactlyOnceWith(new Error("receipt"));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(receipt.mock.calls.filter(([{ hash }]) => hashes.includes(hash))).toHaveLength(8);
      } finally {
        await database.delete(transactions).where(eq(transactions.id, "failing"));
      }
    });

    it("skips receipts on statements", async () => {
      const receipt = vi.spyOn(publicClient, "getTransactionReceipt");
      await database.insert(transactions).values([
        {
          id: "statement-retry",
          cardId: "second-activity-card",
          hashes: [padHex("0x61", { size: 32 }), installment.hash],
          payload: { type: "panda", bodies: [retried(0), retried(1)] },
        },
      ]);
      try {
        const response = await appClient.index.$get(
          { query: { include: "card", maturity: installment.maturity } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(response.status).toBe(200);
        expect(receipt).not.toHaveBeenCalled();
        const json = (await response.json()) as CardActivity[];
        const item = json.find(({ id }) => id === "retried");
        assert.ok(item && "operations" in item, "expected retried purchase");
        expect(item.operations.map(({ transactionHash }) => transactionHash)).toStrictEqual([installment.hash]);
        expect(item.operations[0]).toMatchObject({
          borrow: { installments: [{ current: 2, maturity: Number(installment.maturity) }] },
        });
      } finally {
        await database.delete(transactions).where(eq(transactions.id, "statement-retry"));
      }
    });

    it("skips receipts for retried declines", async () => {
      const receipt = vi.spyOn(publicClient, "getTransactionReceipt");
      const bodies = [retried(0), retried(1)].map((body) => ({ ...body, status: "declined" }));
      await database.insert(transactions).values([
        {
          id: "declined",
          cardId: "first-activity-card",
          hashes: [zeroHash, zeroHash],
          payload: { type: "panda", bodies },
        },
      ]);
      try {
        const response = await appClient.index.$get(
          { query: { include: "card" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(response.status).toBe(200);
        expect(receipt).not.toHaveBeenCalled();
      } finally {
        await database.delete(transactions).where(eq(transactions.id, "declined"));
      }
    });

    it("fails when a retry receipt cannot be read", async () => {
      const owner = { credentialId: "unreadable-credential", cardId: "unreadable-card" };
      const hashes = [padHex("0x1", { size: 32 }), padHex("0x2", { size: 32 })];
      const read = publicClient.getTransactionReceipt.bind(publicClient);
      const receipt = vi
        .spyOn(publicClient, "getTransactionReceipt")
        .mockImplementation((parameters) =>
          hashes.includes(parameters.hash) ? Promise.reject(new Error("receipt")) : read(parameters),
        );
      await database.insert(credentials).values({
        id: owner.credentialId,
        publicKey: new Uint8Array(),
        account: padHex("0xdead", { size: 20 }),
        factory: exaAccountFactoryAddress,
      });
      await database
        .insert(cards)
        .values([{ id: owner.cardId, credentialId: owner.credentialId, tenant: "OP", lastFour: "0000" }]);
      await database.insert(transactions).values([
        {
          id: "unreadable",
          cardId: owner.cardId,
          hashes,
          payload: { type: "panda", bodies: [retried(0), retried(1)] },
        },
      ]);
      try {
        const response = await appClient.index.$get(
          { query: { include: "card" } },
          { headers: { "test-credential-id": owner.credentialId } },
        );

        expect(response.status).toBe(500);
        expect(receipt.mock.calls).toStrictEqual(hashes.map((hash) => [{ hash }]));
      } finally {
        await database.delete(transactions).where(eq(transactions.id, "unreadable"));
        await database.delete(cards).where(eq(cards.id, owner.cardId));
        await database.delete(credentials).where(eq(credentials.id, owner.credentialId));
      }
    });

    it("accepts panda activity with zero exchange rate", () => {
      const panda = safeParse(PandaActivity, {
        type: "panda",
        hashes: [zeroHash],
        borrows: [null],
        bodies: [
          {
            action: "created",
            resource: "transaction",
            createdAt: new Date(0).toISOString(),
            body: { id: "zero-rate", type: "spend", spend: { ...spendTemplate, amount: 100, localAmount: 0 } },
          },
        ],
      });

      expect(panda.success).toBe(true);
      if (!panda.success) return;
      expect(panda.output.amount).toBe(0);
      expect(panda.output.usdAmount).toBe(1);
      expect(panda.output.status).toBe("pending");
    });

    it("flags in-store purchases the merchant charged in dollars", () => {
      const panda = parse(PandaActivity, {
        type: "panda",
        hashes: [zeroHash],
        borrows: [null],
        bodies: [
          {
            action: "created",
            resource: "transaction",
            createdAt: new Date(0).toISOString(),
            body: {
              id: "converted",
              type: "spend",
              spend: { ...spendTemplate, localCurrency: "usd", merchantCountry: "BR" },
            },
          },
        ],
      });

      expect(panda.markup).toStrictEqual({ low: 0.133, high: 0.133 });
      expect(panda.currency).toBe("USD");
    });

    it("returns refunds settled in usd with usd currency", () => {
      const panda = safeParse(PandaActivity, {
        type: "panda",
        hashes: [zeroHash],
        borrows: [null],
        bodies: [
          {
            action: "completed",
            resource: "transaction",
            createdAt: new Date(0).toISOString(),
            body: {
              id: "refund",
              type: "spend",
              spend: {
                ...spendTemplate,
                amount: -1053,
                authorizedAmount: -1053,
                localAmount: -1053,
                status: "completed",
              },
            },
          },
        ],
      });

      expect(panda.success).toBe(true);
      if (!panda.success) return;
      expect(panda.output).toStrictEqual({
        id: "refund",
        currency: "USD",
        amount: -10.53,
        merchant: {
          name: "once",
          city: "Buenos Aires",
          country: "ARG",
          state: "",
          icon: "https://storage.googleapis.com/icon/icon.png",
          mcc: "once",
        },
        markup: undefined,
        operations: [],
        timestamp: new Date(0).toISOString(),
        type: "panda",
        usdAmount: -10.53,
        status: "settled",
      });
    });

    it("returns refunds settled in local currency with local currency", () => {
      const panda = safeParse(PandaActivity, {
        type: "panda",
        hashes: [zeroHash],
        borrows: [null],
        bodies: [
          {
            action: "completed",
            resource: "transaction",
            createdAt: new Date(0).toISOString(),
            body: {
              id: "refund",
              type: "spend",
              spend: {
                ...spendTemplate,
                amount: -1053,
                authorizedAmount: -1053,
                localAmount: -1_500_000,
                status: "completed",
              },
            },
          },
        ],
      });

      expect(panda.success).toBe(true);
      if (!panda.success) return;
      expect(panda.output).toStrictEqual({
        id: "refund",
        currency: "ARS",
        amount: expect.closeTo(-15_000), // eslint-disable-line @typescript-eslint/no-unsafe-assignment
        merchant: {
          name: "once",
          city: "Buenos Aires",
          country: "ARG",
          state: "",
          icon: "https://storage.googleapis.com/icon/icon.png",
          mcc: "once",
        },
        markup: undefined,
        operations: [],
        timestamp: new Date(0).toISOString(),
        type: "panda",
        usdAmount: -10.53,
        status: "settled",
      });
    });

    it("returns refunds on a purchase row with the refund currency", () => {
      const purchase = { ...spendTemplate, amount: 1053, localAmount: 1_500_000 };
      const panda = safeParse(PandaActivity, {
        type: "panda",
        hashes: [zeroHash, zeroHash, zeroHash],
        borrows: [null, null, null],
        bodies: [
          {
            action: "created",
            resource: "transaction",
            createdAt: new Date(0).toISOString(),
            body: { id: "refund", type: "spend", spend: { ...purchase, status: "pending" } },
          },
          {
            action: "completed",
            resource: "transaction",
            createdAt: new Date(1).toISOString(),
            body: { id: "refund", type: "spend", spend: { ...purchase, authorizedAmount: 1053, status: "completed" } },
          },
          {
            action: "completed",
            resource: "transaction",
            createdAt: new Date(2).toISOString(),
            body: {
              id: "refund",
              type: "spend",
              spend: { ...spendTemplate, amount: -500, authorizedAmount: null, localAmount: -500, status: "completed" },
            },
          },
        ],
      });

      expect(panda.success).toBe(true);
      if (!panda.success) return;
      expect(panda.output).toStrictEqual({
        id: "refund",
        currency: "USD",
        amount: expect.closeTo(5.53), // eslint-disable-line @typescript-eslint/no-unsafe-assignment
        merchant: {
          name: "once",
          city: "Buenos Aires",
          country: "ARG",
          state: "",
          icon: "https://storage.googleapis.com/icon/icon.png",
          mcc: "once",
        },
        markup: undefined,
        operations: [],
        timestamp: new Date(0).toISOString(),
        type: "panda",
        usdAmount: expect.closeTo(5.53), // eslint-disable-line @typescript-eslint/no-unsafe-assignment
        status: "settled",
      });
    });

    it("returns pending purchases with the currency of the last update", () => {
      const panda = safeParse(PandaActivity, {
        type: "panda",
        hashes: [zeroHash, zeroHash],
        borrows: [null, null],
        bodies: [
          {
            action: "created",
            resource: "transaction",
            createdAt: new Date(0).toISOString(),
            body: { id: "update", type: "spend", spend: { ...spendTemplate, amount: 1000, localAmount: 1_200_000 } },
          },
          {
            action: "updated",
            resource: "transaction",
            createdAt: new Date(1).toISOString(),
            body: {
              id: "update",
              type: "spend",
              spend: {
                ...spendTemplate,
                amount: 1500,
                authorizationUpdateAmount: 500,
                localAmount: 7500,
                localCurrency: "BRL",
              },
            },
          },
        ],
      });

      expect(panda.success).toBe(true);
      if (!panda.success) return;
      expect(panda.output).toStrictEqual({
        id: "update",
        currency: "BRL",
        amount: 75,
        merchant: {
          name: "once",
          city: "Buenos Aires",
          country: "ARG",
          state: "",
          icon: "https://storage.googleapis.com/icon/icon.png",
          mcc: "once",
        },
        markup: undefined,
        operations: [],
        timestamp: new Date(0).toISOString(),
        type: "panda",
        usdAmount: 15,
        status: "pending",
      });
    });

    it("drops the markup when an update charges in local currency", () => {
      const panda = parse(PandaActivity, {
        type: "panda",
        hashes: [zeroHash, zeroHash],
        borrows: [null, null],
        bodies: [
          {
            action: "created",
            resource: "transaction",
            createdAt: new Date(0).toISOString(),
            body: { id: "dcc", type: "spend", spend: { ...spendTemplate, localAmount: 100, localCurrency: "usd" } },
          },
          {
            action: "updated",
            resource: "transaction",
            createdAt: new Date(1).toISOString(),
            body: { id: "dcc", type: "spend", spend: { ...spendTemplate, localCurrency: "BRL" } },
          },
        ],
      });

      expect(panda).toMatchObject({ currency: "BRL", markup: undefined });
    });

    describe("retried collects", () => {
      const hashes = [padHex("0x1", { size: 32 }), padHex("0x2", { size: 32 }), padHex("0x3", { size: 32 })];
      const borrow = { timestamp: 1n, events: [{ maturity: 2_419_200n, assets: 232_530_000n, fee: 1_160_000n }] };

      it("counts a pending retry once", () => {
        const panda = parse(PandaActivity, {
          type: "panda",
          hashes,
          borrows: [null, null, null],
          bodies: [retried(0), retried(1), retried(2)],
        });

        expect(panda).toStrictEqual(
          parse(PandaActivity, { type: "panda", hashes: [hashes[0]], borrows: [null], bodies: [retried(0)] }),
        );
        expect(panda.usdAmount).toBeCloseTo(232.53);
        expect(panda.status).toBe("pending");
      });

      it("keeps the mined retry", () => {
        const panda = parse(PandaActivity, {
          type: "panda",
          hashes: hashes.slice(0, 2),
          borrows: [null, borrow],
          bodies: [retried(0), retried(1)],
        });

        expect(panda).toStrictEqual(
          parse(PandaActivity, { type: "panda", hashes: [hashes[1]], borrows: [borrow], bodies: [retried(1)] }),
        );
        expect(panda.operations[0]).toMatchObject({ transactionHash: hashes[1], borrow: { maturity: 2_419_200 } });
        expect(panda.usdAmount).toBeCloseTo(232.53);
      });

      it("keeps the first attempt when it was mined", () => {
        const panda = parse(PandaActivity, {
          type: "panda",
          hashes: hashes.slice(0, 2),
          borrows: [borrow, null],
          bodies: [retried(0), retried(1)],
        });

        expect(panda).toStrictEqual(
          parse(PandaActivity, { type: "panda", hashes: [hashes[0]], borrows: [borrow], bodies: [retried(0)] }),
        );
        expect(panda.operations[0]).toMatchObject({ transactionHash: hashes[0], borrow: { maturity: 2_419_200 } });
      });

      it("keeps the mined debit retry", () => {
        const panda = parse(PandaActivity, {
          type: "panda",
          hashes: hashes.slice(0, 2),
          borrows: [null, null],
          mined: [false, true],
          bodies: [retried(0), retried(1)],
        });

        expect(panda).toStrictEqual(
          parse(PandaActivity, { type: "panda", hashes: [hashes[1]], borrows: [null], bodies: [retried(1)] }),
        );
        expect(panda.operations[0]).toMatchObject({ transactionHash: hashes[1], mode: 0 });
      });

      it("keeps every settled retry", () => {
        const panda = parse(PandaActivity, {
          type: "panda",
          hashes,
          borrows: [null, null, null],
          mined: [true, false, true],
          bodies: [retried(0), retried(1), retried(2)],
        });

        expect(panda).toStrictEqual(
          parse(PandaActivity, {
            type: "panda",
            hashes: [hashes[0], hashes[2]],
            borrows: [null, null],
            mined: [true, true],
            bodies: [retried(0), retried(2)],
          }),
        );
        expect(panda.operations.map(({ transactionHash }) => transactionHash)).toStrictEqual([hashes[0], hashes[2]]);
        expect(panda.usdAmount).toBeCloseTo(232.53);
        expect(panda.amount).toBeCloseTo(232.53);
      });

      it("counts each event once with adjustments and refunds", () => {
        const event = (id: string, action: string, spend: Record<string, number>) => ({
          ...retried(0),
          id,
          action,
          body: { ...retried(0).body, spend: { ...retried(0).body.spend, ...spend } },
        });
        const panda = parse(PandaActivity, {
          type: "panda",
          hashes: [...hashes, padHex("0x4", { size: 32 })],
          borrows: [null, null, null, null],
          mined: [true, true, true, true],
          bodies: [
            retried(0),
            retried(1),
            event("updated-event", "updated", { amount: 24_253, localAmount: 24_253, authorizationUpdateAmount: 1000 }),
            event("completed-event", "completed", { amount: 20_000, localAmount: 20_000, authorizedAmount: 24_253 }),
          ],
        });

        expect(panda.operations.map(({ transactionHash }) => transactionHash)).toStrictEqual([
          ...hashes,
          padHex("0x4", { size: 32 }),
        ]);
        expect(panda.usdAmount).toBeCloseTo(200);
        expect(panda.status).toBe("settled");
      });

      it("counts a repeated settled hash once", () => {
        const panda = parse(PandaActivity, {
          type: "panda",
          hashes: [hashes[0], hashes[0]],
          borrows: [borrow, borrow],
          bodies: [retried(0), retried(1)],
        });

        expect(panda).toStrictEqual(
          parse(PandaActivity, { type: "panda", hashes: [hashes[0]], borrows: [borrow], bodies: [retried(0)] }),
        );
        expect(panda.usdAmount).toBeCloseTo(232.53);
      });

      it("keeps attempts without event ids", () => {
        const bodies = [retried(0), retried(1)].map(({ id: _, ...body }) => body);
        const panda = parse(PandaActivity, {
          type: "panda",
          hashes: hashes.slice(0, 2),
          borrows: [null, null],
          bodies,
        });

        expect(panda.operations.map(({ transactionHash }) => transactionHash)).toStrictEqual(hashes.slice(0, 2));
        expect(panda.usdAmount).toBeCloseTo(465.06);
      });
    });

    it("settles a completed spend below the authorized amount", () => {
      const spend = { ...spendTemplate, amount: 15_000, authorizedAmount: 15_000, localAmount: 18_000_000 };
      const panda = safeParse(PandaActivity, {
        type: "panda",
        hashes: [padHex("0x1", { size: 32 }), padHex("0x2", { size: 32 })],
        borrows: [null, null],
        bodies: [
          {
            action: "created",
            resource: "transaction",
            createdAt: new Date(0).toISOString(),
            body: { id: "partial", type: "spend", spend },
          },
          {
            action: "completed",
            resource: "transaction",
            createdAt: new Date(1).toISOString(),
            body: {
              id: "partial",
              type: "spend",
              spend: { ...spend, amount: 4321, localAmount: 21_605, localCurrency: "BRL", status: "completed" },
            },
          },
        ],
      });

      expect(panda.success).toBe(true);
      if (!panda.success) return;
      expect(panda.output).toStrictEqual({
        id: "partial",
        type: "panda",
        status: "settled",
        currency: "BRL",
        amount: expect.closeTo(216.05), // eslint-disable-line @typescript-eslint/no-unsafe-assignment
        usdAmount: expect.closeTo(43.21), // eslint-disable-line @typescript-eslint/no-unsafe-assignment
        timestamp: new Date(0).toISOString(),
        merchant: {
          name: "once",
          city: "Buenos Aires",
          country: "ARG",
          state: "",
          icon: "https://storage.googleapis.com/icon/icon.png",
          mcc: "once",
        },
        markup: undefined,
        operations: [
          {
            type: "card",
            provider: "panda",
            markup: undefined,
            action: "created",
            id: "partial",
            transactionHash: padHex("0x1", { size: 32 }),
            timestamp: new Date(0).toISOString(),
            currency: "ARS",
            exchangeRate: 1200,
            amount: 180_000,
            usdAmount: 150,
            merchant: {
              name: "once",
              city: "Buenos Aires",
              country: "ARG",
              state: "",
              icon: "https://storage.googleapis.com/icon/icon.png",
              mcc: "once",
            },
            mode: 0,
            reason: undefined,
            status: undefined,
          },
          {
            type: "card",
            provider: "panda",
            markup: undefined,
            action: "completed",
            id: "partial",
            transactionHash: padHex("0x2", { size: 32 }),
            timestamp: new Date(1).toISOString(),
            currency: "BRL",
            exchangeRate: 5,
            amount: expect.closeTo(-533.95), // eslint-disable-line @typescript-eslint/no-unsafe-assignment
            usdAmount: -106.79,
            merchant: {
              name: "once",
              city: "Buenos Aires",
              country: "ARG",
              state: "",
              icon: "https://storage.googleapis.com/icon/icon.png",
              mcc: "once",
            },
            mode: 0,
          },
        ],
      });
    });

    it("normalizes card timestamps with offsets", async () => {
      const offsets = ["+05", " -03:30"];
      try {
        await database.insert(transactions).values(
          offsets.map((offset, index) => ({
            id: `offset-${index}`,
            cardId: "first-activity-card",
            hashes: [zeroHash],
            payload: {
              type: "panda",
              bodies: [
                {
                  action: "created",
                  resource: "transaction",
                  createdAt: `2025-12-20T01:00:00${offset}`,
                  body: { id: `offset-${index}`, spend: spendTemplate },
                },
              ],
            },
          })),
        );
        const response = await appClient.index.$get(
          { query: { include: "card" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(response.status).toBe(200);
        const purchase = {
          currency: "ARS",
          amount: 100,
          merchant: { name: "once", city: "Buenos Aires", country: "ARG", state: "", mcc: "once" },
          operations: [],
          type: "panda",
          usdAmount: 100,
          status: "pending",
          cardId: "first-activity-card",
          lastFour: "1234",
        };
        expect(
          ((await response.json()) as { id: string }[]).filter(({ id }) =>
            offsets.some((_, index) => id === `offset-${index}`),
          ),
        ).toStrictEqual([
          { id: "offset-1", ...purchase, timestamp: "2025-12-20T04:30:00.000Z" },
          { id: "offset-0", ...purchase, timestamp: "2025-12-19T20:00:00.000Z" },
        ]);
        expect(captureException).not.toHaveBeenCalled();
      } finally {
        await database.delete(transactions).where(inArray(transactions.id, ["offset-0", "offset-1"]));
      }
    });

    it("falls back to the program network when a body has no chain", () => {
      const remote = chains[1]?.id;
      assert.ok(remote, "expected remote chain");
      const created = {
        action: "created",
        resource: "transaction",
        createdAt: new Date(0).toISOString(),
        body: { id: "fallback", type: "spend", spend: spendTemplate },
      };

      expect(
        [remote, undefined].map((home) =>
          parse(PandaActivity, {
            type: "panda",
            home,
            hashes: [padHex("0xfa11", { size: 32 }), padHex("0xfa12", { size: 32 })],
            borrows: [null, null],
            bodies: [created, { ...created, chainId: chain.id }],
          }).operations.map(({ chainId }) => chainId),
        ),
      ).toStrictEqual([
        [remote, chain.id],
        [undefined, chain.id],
      ]);
    });

    it("counts each part of a split spend once", () => {
      const remote = chains[1]?.id;
      assert.ok(remote, "expected remote chain");
      const spend = { ...spendTemplate, amount: 9000, authorizedAmount: 9000, localAmount: 9000, localCurrency: "usd" };
      const created = {
        id: "split-event",
        action: "created",
        resource: "transaction",
        createdAt: new Date(0).toISOString(),
        body: { id: "split", type: "spend", spend },
      };
      const hashes = [padHex("0x5917", { size: 32 }), padHex("0x5927", { size: 32 }), padHex("0x5937", { size: 32 })];
      const panda = safeParse(PandaActivity, {
        type: "panda",
        hashes,
        borrows: [
          null,
          { timestamp: 0n, events: [{ maturity: 2_419_200n, assets: 30_000_000n, fee: 300_000n }] },
          null,
        ],
        bodies: [
          { ...created, chainId: chain.id, collected: "60000000", signed: 1000 },
          { ...created, chainId: remote, collected: "30000000", signed: 1000 },
          { ...created, chainId: remote, collected: "30000000", signed: 1000 },
        ],
      });

      expect(panda.success).toBe(true);
      if (!panda.success) return;
      expect(panda.output).toMatchObject({ amount: 90, usdAmount: 90, status: "pending" });
      expect(panda.output.operations).toStrictEqual([
        expect.objectContaining({ chainId: chain.id, transactionHash: hashes[0], mode: 0, amount: 60, usdAmount: 60 }),
        expect.objectContaining({ chainId: remote, transactionHash: hashes[1], mode: 1, amount: 30, usdAmount: 30 }),
      ]);
    });

    it("counts a part once when settlement replays the authorization plan", () => {
      const remote = chains[1]?.id;
      assert.ok(remote, "expected remote chain");
      const spend = {
        ...spendTemplate,
        amount: 15_000,
        authorizedAmount: 15_000,
        localAmount: 15_000,
        localCurrency: "usd",
      };
      const created = {
        id: "replayed-created",
        action: "created",
        resource: "transaction",
        createdAt: new Date(0).toISOString(),
        body: { id: "replayed", type: "spend", spend },
      };
      const completed = {
        ...created,
        id: "replayed-completed",
        action: "completed",
        createdAt: new Date(1).toISOString(),
        body: { ...created.body, spend: { ...spend, status: "completed" } },
      };
      const hashes = [
        padHex("0x5b17", { size: 32 }),
        padHex("0x5b27", { size: 32 }),
        padHex("0x5b37", { size: 32 }),
        padHex("0x5b47", { size: 32 }),
      ];
      const panda = safeParse(PandaActivity, {
        type: "panda",
        hashes,
        borrows: [null, null, null, null],
        mined: [true, true, false, false],
        bodies: [
          { ...created, chainId: chain.id, collected: "75000000", signed: 1000 },
          { ...created, chainId: remote, collected: "75000000", signed: 1000 },
          { ...completed, chainId: chain.id, collected: "75000000", signed: 1000 },
          { ...completed, chainId: remote, collected: "75000000", signed: 1000 },
        ],
      });

      expect(panda.success).toBe(true);
      if (!panda.success) return;
      expect(panda.output).toMatchObject({ amount: 150, usdAmount: 150, status: "settled" });
      expect(panda.output.operations.map(({ transactionHash }) => transactionHash)).toStrictEqual(hashes.slice(0, 2));
    });

    it("counts nothing for a settlement without authorized amount that collected nothing", () => {
      const remote = chains[1]?.id;
      assert.ok(remote, "expected remote chain");
      const spend = {
        ...spendTemplate,
        amount: 15_000,
        authorizedAmount: 15_000,
        localAmount: 15_000,
        localCurrency: "usd",
      };
      const created = {
        id: "held-created",
        action: "created",
        resource: "transaction",
        createdAt: new Date(0).toISOString(),
        body: { id: "held", type: "spend", spend },
      };
      const hashes = [padHex("0x5d17", { size: 32 }), padHex("0x5d27", { size: 32 }), zeroHash];
      const panda = safeParse(PandaActivity, {
        type: "panda",
        hashes,
        borrows: [null, null, null],
        mined: [true, true, false],
        bodies: [
          { ...created, chainId: chain.id, collected: "75000000", signed: 1000 },
          { ...created, chainId: remote, collected: "75000000", signed: 1000 },
          {
            ...created,
            id: "held-completed",
            action: "completed",
            createdAt: new Date(1).toISOString(),
            body: { ...created.body, spend: { ...spend, authorizedAmount: null, status: "completed" } },
            collected: "0",
          },
        ],
      });

      expect(panda.success).toBe(true);
      if (!panda.success) return;
      expect(panda.output).toMatchObject({ amount: 150, usdAmount: 150, status: "settled" });
      expect(panda.output.operations.map(({ transactionHash }) => transactionHash)).toStrictEqual(hashes.slice(0, 2));
    });

    it("counts a reverted part once when a settlement collects it again on another network", () => {
      const remote = chains[1]?.id;
      assert.ok(remote, "expected remote chain");
      const spend = {
        ...spendTemplate,
        amount: 15_000,
        authorizedAmount: 15_000,
        localAmount: 15_000,
        localCurrency: "usd",
      };
      const created = {
        id: "replaced-created",
        action: "created",
        resource: "transaction",
        createdAt: new Date(0).toISOString(),
        body: { id: "replaced", type: "spend", spend },
      };
      const panda = safeParse(PandaActivity, {
        type: "panda",
        hashes: [padHex("0x5e17", { size: 32 }), padHex("0x5e27", { size: 32 }), padHex("0x5e37", { size: 32 })],
        borrows: [null, null, null],
        mined: [true, false, true],
        bodies: [
          { ...created, chainId: chain.id, collected: "75000000", signed: 1000 },
          { ...created, chainId: remote, collected: "75000000", signed: 1000 },
          {
            ...created,
            id: "replaced-completed",
            action: "completed",
            createdAt: new Date(1).toISOString(),
            body: { ...created.body, spend: { ...spend, authorizedAmount: null, status: "completed" } },
            chainId: chain.id,
            collected: "75000000",
            signed: 900,
            replaced: [`${remote}:75000000:1000`],
          },
        ],
      });

      expect(panda.success).toBe(true);
      if (!panda.success) return;
      expect(panda.output).toMatchObject({ amount: 150, usdAmount: 150, status: "settled" });
      expect(panda.output.operations.map(({ transactionHash }) => transactionHash)).toStrictEqual([
        padHex("0x5e17", { size: 32 }),
        padHex("0x5e37", { size: 32 }),
      ]);
    });

    it("counts a reverted whole collection once when a settlement collects it again in parts", () => {
      const remote = chains[1]?.id;
      assert.ok(remote, "expected remote chain");
      const spend = {
        ...spendTemplate,
        amount: 15_000,
        authorizedAmount: 15_000,
        localAmount: 15_000,
        localCurrency: "usd",
      };
      const created = {
        id: "rewound-created",
        action: "created",
        resource: "transaction",
        createdAt: new Date(0).toISOString(),
        body: { id: "rewound", type: "spend", spend },
      };
      const completed = {
        ...created,
        action: "completed",
        createdAt: new Date(1).toISOString(),
        body: { ...created.body, spend: { ...spend, authorizedAmount: null, status: "completed" } },
      };
      const panda = safeParse(PandaActivity, {
        type: "panda",
        hashes: [1, 2, 3, 4, 5].map((index) => padHex(toHex(index), { size: 32 })),
        borrows: [null, null, null, null, null],
        mined: [false, false, false, true, true],
        bodies: [
          { ...created, chainId: chain.id, collected: "75000000", signed: 1000 },
          { ...created, chainId: remote, collected: "75000000", signed: 1000 },
          {
            ...completed,
            id: "rewound-completed",
            chainId: chain.id,
            whole: "150000000",
            signed: 1000,
            replaced: [`${chain.id}:75000000:1000`, `${remote}:75000000:1000`],
          },
          ...[chain.id, remote].map((chainId) => ({
            ...completed,
            id: "rewound-again",
            createdAt: new Date(2).toISOString(),
            chainId,
            collected: "75000000",
            signed: 1000,
            replaced: [`${chain.id}:150000000:1000`],
          })),
        ],
      });

      expect(panda.success).toBe(true);
      if (!panda.success) return;
      expect(panda.output).toMatchObject({ amount: 150, usdAmount: 150, status: "settled" });
      expect(panda.output.operations.map(({ transactionHash }) => transactionHash)).toStrictEqual(
        [4, 5].map((index) => padHex(toHex(index), { size: 32 })),
      );
    });

    it("counts a part once when a later settlement collects it again on a slot an earlier one replaced", () => {
      const remote = chains[1]?.id;
      assert.ok(remote, "expected remote chain");
      const spend = {
        ...spendTemplate,
        amount: 15_600,
        authorizedAmount: 15_600,
        localAmount: 15_600,
        localCurrency: "usd",
      };
      const created = {
        id: "returned-created",
        action: "created",
        resource: "transaction",
        createdAt: new Date(0).toISOString(),
        body: { id: "returned", type: "spend", spend },
      };
      const completed = {
        ...created,
        action: "completed",
        body: { ...created.body, spend: { ...spend, authorizedAmount: null, status: "completed" } },
      };
      const panda = safeParse(PandaActivity, {
        type: "panda",
        hashes: [1, 2, 3, 4].map((index) => padHex(toHex(index), { size: 32 })),
        borrows: [null, null, null, null],
        mined: [true, false, false, true],
        bodies: [
          { ...created, chainId: chain.id, collected: "78000001", signed: 1000 },
          { ...created, chainId: remote, collected: "77999999", signed: 1000 },
          {
            ...completed,
            id: "returned-home",
            createdAt: new Date(1).toISOString(),
            chainId: chain.id,
            collected: "77999999",
            signed: 1000,
            replaced: [`${remote}:77999999:1000`],
          },
          {
            ...completed,
            id: "returned-remote",
            createdAt: new Date(2).toISOString(),
            chainId: remote,
            collected: "77999999",
            signed: 1000,
            replaced: [`${chain.id}:77999999:1000`],
          },
        ],
      });

      expect(panda.success).toBe(true);
      if (!panda.success) return;
      expect(panda.output).toMatchObject({ amount: 156, usdAmount: 156, status: "settled" });
    });

    it("counts a whole collection once when settlement recovers it as a part", () => {
      const remote = chains[1]?.id;
      assert.ok(remote, "expected remote chain");
      const spend = {
        ...spendTemplate,
        amount: 15_000,
        authorizedAmount: 15_000,
        localAmount: 15_000,
        localCurrency: "usd",
      };
      const created = {
        id: "recovered-whole-created",
        action: "created",
        resource: "transaction",
        createdAt: new Date(0).toISOString(),
        body: { id: "recovered-whole", type: "spend", spend },
      };
      const completed = {
        ...created,
        id: "recovered-whole-completed",
        action: "completed",
        createdAt: new Date(1).toISOString(),
        body: { ...created.body, spend: { ...spend, amount: 22_500, localAmount: 22_500, status: "completed" } },
      };
      const hashes = [padHex("0x5c17", { size: 32 }), padHex("0x5c17", { size: 32 }), padHex("0x5c37", { size: 32 })];
      const panda = safeParse(PandaActivity, {
        type: "panda",
        hashes,
        borrows: [null, null, null],
        mined: [true, true, true],
        bodies: [
          { ...created, chainId: chain.id, whole: "150000000", signed: 1000 },
          { ...completed, chainId: chain.id, collected: "150000000", signed: 1000 },
          { ...completed, chainId: remote, collected: "75000000", signed: 900 },
        ],
      });

      expect(panda.success).toBe(true);
      if (!panda.success) return;
      expect(panda.output).toMatchObject({ amount: 225, usdAmount: 225 });
      expect(panda.output.operations.map(({ transactionHash }) => transactionHash)).toStrictEqual([
        hashes[0],
        hashes[2],
      ]);
    });

    it("reports the whole amount of a settlement the authorization recovered", () => {
      const spend = {
        ...spendTemplate,
        amount: 15_000,
        authorizedAmount: 15_000,
        localAmount: 15_000,
        localCurrency: "usd",
      };
      const created = {
        id: "forced-created",
        action: "created",
        resource: "transaction",
        createdAt: new Date(1).toISOString(),
        body: { id: "forced", type: "spend", spend },
      };
      const completed = {
        ...created,
        id: "forced-completed",
        action: "completed",
        createdAt: new Date(0).toISOString(),
        body: { ...created.body, spend: { ...spend, amount: 22_500, localAmount: 22_500, status: "completed" } },
      };
      const hashes = [padHex("0x5d17", { size: 32 }), padHex("0x5d27", { size: 32 })];
      const panda = safeParse(PandaActivity, {
        type: "panda",
        hashes,
        borrows: [null, null],
        mined: [true, false],
        bodies: [
          { ...completed, chainId: chain.id, whole: "225000000", signed: 1000 },
          { ...created, chainId: chain.id, collected: "225000000", signed: 1000 },
        ],
      });

      expect(panda.success).toBe(true);
      if (!panda.success) return;
      expect(panda.output).toMatchObject({ amount: 225, usdAmount: 225 });
      expect(panda.output.operations.map(({ transactionHash }) => transactionHash)).toStrictEqual([hashes[0]]);
    });

    it("counts a whole collection once when both webhooks broadcast it", () => {
      const spend = {
        ...spendTemplate,
        amount: 15_000,
        authorizedAmount: 15_000,
        localAmount: 15_000,
        localCurrency: "usd",
      };
      const created = {
        id: "doubled-created",
        action: "created",
        resource: "transaction",
        createdAt: new Date(0).toISOString(),
        body: { id: "doubled", type: "spend", spend },
      };
      const completed = {
        ...created,
        id: "doubled-completed",
        action: "completed",
        createdAt: new Date(1).toISOString(),
        body: { ...created.body, spend: { ...spend, status: "completed" } },
      };
      const hashes = [padHex("0x5e17", { size: 32 }), padHex("0x5e27", { size: 32 })];
      const panda = safeParse(PandaActivity, {
        type: "panda",
        hashes,
        borrows: [null, null],
        mined: [true, false],
        bodies: [
          { ...created, chainId: chain.id, whole: "150000000", signed: 1000 },
          { ...completed, chainId: chain.id, whole: "150000000", signed: 1000 },
        ],
      });

      expect(panda.success).toBe(true);
      if (!panda.success) return;
      expect(panda.output).toMatchObject({ amount: 150, usdAmount: 150 });
      expect(panda.output.operations.map(({ transactionHash }) => transactionHash)).toStrictEqual([hashes[0]]);
    });

    it("keeps whole retries of one event across networks together", () => {
      const remote = chains[1]?.id;
      assert.ok(remote, "expected remote chain");
      const spend = {
        ...spendTemplate,
        amount: 15_000,
        authorizedAmount: 15_000,
        localAmount: 15_000,
        localCurrency: "usd",
      };
      const created = {
        id: "moved-created",
        action: "created",
        resource: "transaction",
        createdAt: new Date(0).toISOString(),
        body: { id: "moved", type: "spend", spend },
      };
      const hashes = [padHex("0x5f17", { size: 32 }), padHex("0x5f27", { size: 32 })];
      const panda = safeParse(PandaActivity, {
        type: "panda",
        hashes,
        borrows: [null, null],
        mined: [false, true],
        bodies: [
          { ...created, chainId: chain.id, whole: "150000000", signed: 1000 },
          { ...created, chainId: remote, whole: "150000000", signed: 1000 },
        ],
      });

      expect(panda.success).toBe(true);
      if (!panda.success) return;
      expect(panda.output).toMatchObject({ amount: 150, usdAmount: 150 });
      expect(panda.output.operations.map(({ transactionHash }) => transactionHash)).toStrictEqual([hashes[1]]);
    });

    it.each([
      { state: "pending", mined: [] },
      { state: "mined", mined: [true, true, true] },
    ])("counts distinct parts collected on the same network when $state", ({ mined }) => {
      const remote = chains[1]?.id;
      assert.ok(remote, "expected remote chain");
      const spend = {
        ...spendTemplate,
        amount: 11_000,
        authorizedAmount: 11_000,
        localAmount: 11_000,
        localCurrency: "usd",
      };
      const created = {
        id: "recovered-event",
        action: "created",
        resource: "transaction",
        createdAt: new Date(0).toISOString(),
        body: { id: "recovered", type: "spend", spend },
      };
      const hashes = [padHex("0x5a17", { size: 32 }), padHex("0x5a27", { size: 32 }), padHex("0x5a37", { size: 32 })];
      const panda = safeParse(PandaActivity, {
        type: "panda",
        hashes,
        borrows: [null, null, null],
        mined,
        bodies: [
          { ...created, chainId: chain.id, collected: "60000000", signed: 1000 },
          { ...created, chainId: remote, collected: "25000000", signed: 1000 },
          { ...created, chainId: remote, collected: "25000000", signed: 900 },
        ],
      });

      expect(panda.success).toBe(true);
      if (!panda.success) return;
      expect(panda.output).toMatchObject({ amount: 110, usdAmount: 110 });
      expect(panda.output.operations.map(({ transactionHash }) => transactionHash)).toStrictEqual(hashes);
    });

    it("fails when a charged network is not indexed", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const has = clients.has.bind(clients);
      vi.spyOn(clients, "has").mockImplementation((id) => id === 999 || has(id));
      await database.insert(transactions).values([
        {
          id: "lagging",
          cardId: "first-activity-card",
          hashes: [padHex("0x5b17", { size: 32 })],
          payload: { type: "panda", bodies: [{ action: "created", chainId: 999, collected: "1000000", signed: 1000 }] },
        },
      ]);
      try {
        const response = await appClient.index.$get(
          { query: { include: "card" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(response.status).toBe(500);
        expect(error).toHaveBeenCalledExactlyOnceWith(new Error("indexer not ready"));
      } finally {
        await database.delete(transactions).where(eq(transactions.id, "lagging"));
      }
    });

    it("reports bad transaction", async () => {
      await database
        .insert(transactions)
        .values([{ id: "bad-transaction", cardId: "first-activity-card", hashes: ["0x1"], payload: {} }]);
      try {
        const response = await appClient.index.$get(
          { query: { include: "card" } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(captureException).toHaveBeenCalledExactlyOnceWith(
          new Error("bad transaction"),
          expect.objectContaining({
            // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
            contexts: expect.objectContaining({
              cryptomate: expect.objectContaining({ success: false }), // eslint-disable-line @typescript-eslint/no-unsafe-assignment
              panda: expect.objectContaining({ success: false }), // eslint-disable-line @typescript-eslint/no-unsafe-assignment
            }),
          }),
        );
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject(httpSerialize(activity));
      } finally {
        await database.delete(transactions).where(eq(transactions.id, "bad-transaction"));
      }
    });

    it("filters by maturity", async () => {
      expect.hasAssertions();
      const response = await appClient.index.$get(
        { query: { maturity } },
        { headers: { "test-credential-id": "bob" } },
      );

      expect(response.status).toBe(200);

      const json = (await response.json()) as { borrow?: { maturity: number } }[];
      expect(json.every((item) => !item.borrow || item.borrow.maturity === Number(maturity))).toBe(true);
    });

    it("returns installment position when filtering by maturity", async () => {
      const response = await appClient.index.$get(
        { query: { include: "card", maturity: installment.maturity } },
        { headers: { "test-credential-id": "bob" } },
      );

      expect(response.status).toBe(200);
      const json = (await response.json()) as CardActivity[];
      expect(json.map(({ cardId, lastFour }) => ({ cardId, lastFour }))).toStrictEqual([
        { cardId: "second-activity-card", lastFour: "6789" },
        { cardId: "second-activity-card", lastFour: "6789" },
      ]);
      const installments = json.flatMap((item) =>
        "operations" in item
          ? item.operations.flatMap((operation) =>
              "borrow" in operation && "installments" in operation.borrow ? operation.borrow.installments : [],
            )
          : [],
      );
      expect(installments).toStrictEqual([
        {
          amount: expect.any(Number) as unknown,
          current: 2,
          fee: expect.any(Number) as unknown,
          maturity: Number(installment.maturity),
          rate: expect.any(Number) as unknown,
        },
      ]);
    });

    it("returns cryptomate installment position when filtering by maturity", async () => {
      try {
        await database.insert(transactions).values([
          {
            id: "cryptomate-installments",
            cardId: "first-activity-card",
            hashes: [installment.hash],
            payload: {
              operation_id: "cryptomate-installments",
              type: "cryptomate",
              data: {
                created_at: new Date(0).toISOString(),
                bill_amount: 0.46,
                transaction_amount: 552,
                transaction_currency_code: "ARS",
                merchant_data: { name: "Merchant", country: "ARG", city: "Buenos Aires", state: "BA" },
              },
            },
          },
        ]);
        const response = await appClient.index.$get(
          { query: { include: "card", maturity: installment.maturity } },
          { headers: { "test-credential-id": "bob" } },
        );

        expect(response.status).toBe(200);
        const json = (await response.json()) as CardActivity[];
        const item = json.find(({ id }) => id === "cryptomate-installments");
        assert.ok(item, "expected cryptomate installments transaction");
        expect(item.cardId).toBe("first-activity-card");
        expect(item.lastFour).toBe("1234");
        assert.ok("borrow" in item && "installments" in item.borrow, "expected installments borrow");
        expect(item.borrow.installments).toStrictEqual([
          {
            amount: expect.any(Number) as unknown,
            current: 2,
            fee: expect.any(Number) as unknown,
            maturity: Number(installment.maturity),
            rate: expect.any(Number) as unknown,
          },
        ]);
      } finally {
        await database.delete(transactions).where(eq(transactions.id, "cryptomate-installments"));
      }
    });

    it("returns empty card activity for unmatched maturity", async () => {
      expect.hasAssertions();
      const response = await appClient.index.$get(
        { query: { include: "card", maturity: "0" } },
        { headers: { "test-credential-id": "bob" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual([]);
    });

    it("returns statement pdf", async () => {
      expect.hasAssertions();
      const response = await appClient.index.$get(
        { query: { maturity } },
        {
          headers: {
            "test-credential-id": "bob",
            accept: "application/pdf",
            "time-zone": "America/Argentina/Buenos_Aires",
          },
        },
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/pdf");
      expect(Statement).toHaveBeenCalledWith(expect.objectContaining({ timeZone: "America/Argentina/Buenos_Aires" }));
      const body = await response.arrayBuffer();
      expect(body.byteLength).toBeGreaterThan(0);
      const directory = path.join("node_modules/@exactly/.runtime");
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, `statement-${Date.now()}.pdf`), new Uint8Array(body)); // eslint-disable-line security/detect-non-literal-fs-filename -- test artifact path includes timestamp
    });

    it("returns statement pdf in utc for unknown time zone", async () => {
      const response = await appClient.index.$get(
        { query: { maturity } },
        { headers: { "test-credential-id": "bob", accept: "application/pdf", "time-zone": "Mars/Olympus" } },
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/pdf");
      expect(Statement).toHaveBeenCalledWith(expect.objectContaining({ timeZone: undefined }));
      expect(Statement).not.toHaveBeenCalledWith(expect.objectContaining({ timeZone: "Mars/Olympus" }));
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns statement pdf with mixed borrow operations", async () => {
      const hash = activity
        .flatMap((item) => ("operations" in item ? item.operations : []))
        .find((operation) => "borrow" in operation && "installments" in operation.borrow)?.transactionHash;
      assert.ok(hash, "expected installments transaction hash");
      try {
        await database.insert(transactions).values([
          {
            id: "panda-mixed-operations",
            cardId: "first-activity-card",
            hashes: [hash, padHex("0xdeb17", { size: 32 })],
            payload: {
              type: "panda",
              bodies: ["created", "completed"].map((action) => ({
                action,
                resource: "transaction",
                createdAt: new Date(0).toISOString(),
                body: {
                  id: "panda-mixed-operations",
                  spend: { ...spendTemplate, merchantCity: null, amount: 100, localAmount: 100, localCurrency: "usd" },
                },
              })),
            },
          },
        ]);
        const response = await appClient.index.$get(
          { query: { maturity } },
          { headers: { "test-credential-id": "bob", accept: "application/pdf" } },
        );

        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("application/pdf");
        const body = await response.arrayBuffer();
        expect(body.byteLength).toBeGreaterThan(0);
      } finally {
        await database.delete(transactions).where(eq(transactions.id, "panda-mixed-operations"));
      }
    });

    it("exports card activity as csv", async () => {
      try {
        await database.insert(transactions).values([
          {
            id: "csv-export",
            cardId: "first-activity-card",
            hashes: [zeroHash],
            payload: {
              type: "panda",
              bodies: [
                {
                  action: "created",
                  resource: "transaction",
                  createdAt: "2025-12-20T01:00:00.000Z",
                  body: {
                    id: "csv-export",
                    spend: {
                      ...spendTemplate,
                      merchantName: '=evil, "co";=x',
                      merchantCity: null,
                      merchantCountry: null,
                      amount: 1053,
                      localAmount: 1_500_803,
                      localCurrency: "ars",
                    },
                  },
                },
              ],
            },
          },
        ]);
        const [json, csv, utc, repay] = await Promise.all([
          appClient.index.$get({ query: { include: "card" } }, { headers: { "test-credential-id": "bob" } }),
          appClient.index.$get(
            { query: { include: "card" } },
            {
              headers: {
                "test-credential-id": "bob",
                accept: "text/csv",
                "time-zone": "America/Argentina/Buenos_Aires",
              },
            },
          ),
          appClient.index.$get(
            { query: { include: "card" } },
            { headers: { "test-credential-id": "bob", accept: "text/csv" } },
          ),
          appClient.index.$get(
            { query: { include: "repay" } },
            { headers: { "test-credential-id": "bob", accept: "text/csv" } },
          ),
        ]);

        expect(csv.status).toBe(200);
        expect(csv.headers.get("content-type")).toBe("text/csv; charset=utf-8");
        expect(csv.headers.get("content-disposition")).toBe('attachment; filename="activity.csv"');
        const [bytes, items] = await Promise.all([
          csv.arrayBuffer().then((body) => new Uint8Array(body)),
          json.json() as Promise<unknown[]>,
        ]);
        expect(bytes.slice(0, 3)).toStrictEqual(new Uint8Array([0xef, 0xbb, 0xbf]));
        const lines = new TextDecoder().decode(bytes).split("\r\n");
        expect(lines).toHaveLength(
          items.filter((item) => !(typeof item === "object" && item && "status" in item && item.status === "declined"))
            .length + 1,
        );
        expect(lines[0]).toBe(
          "date (America/Argentina/Buenos_Aires),card,merchant,city,country,amount,currency,usd amount,status",
        );
        expect(lines.some((line) => line.endsWith(",declined"))).toBe(false);
        expect(lines).toContain(`2025-12-19 22:00:00,1234,"'=evil, ""co"";'=x",,,15008.03,ARS,10.53,pending`);
        expect(lines.some((line) => /,1234,Merchant,Buenos Aires,ARG,[\d.]+,ARS,[\d.]+,settled$/.test(line))).toBe(
          true,
        );
        const utcLines = await utc.text().then((body) => body.split("\r\n"));
        expect(utcLines[0]).toBe("date (UTC),card,merchant,city,country,amount,currency,usd amount,status");
        expect(utcLines).toContain(`2025-12-20 01:00:00,1234,"'=evil, ""co"";'=x",,,15008.03,ARS,10.53,pending`);
        await expect(repay.text()).resolves.toBe(
          "date (UTC),card,merchant,city,country,amount,currency,usd amount,status",
        );
        expect(captureException).not.toHaveBeenCalled();
      } finally {
        await database.delete(transactions).where(eq(transactions.id, "csv-export"));
      }
    });

    it("returns statement pdf for combined accept header", async () => {
      expect.hasAssertions();
      const response = await appClient.index.$get(
        { query: { maturity } },
        { headers: { "test-credential-id": "bob", accept: "application/pdf, */*" } },
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/pdf");
      const body = await response.arrayBuffer();
      expect(body.byteLength).toBeGreaterThan(0);
    });

    it("returns json when pdf quality is zero", async () => {
      expect.hasAssertions();
      const response = await appClient.index.$get(
        { query: { maturity } },
        { headers: { "test-credential-id": "bob", accept: "application/json, application/pdf;q=0" } },
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(Array.isArray(await response.json())).toBe(true);
    });

    it("pages through every activity", async () => {
      const include = [
        "card",
        "received",
        "repay",
        "sent",
        "loan",
        "rollover",
        "swap",
        "liquidation",
        "bridge",
      ] as const;
      const headers = { "test-credential-id": "bob" };
      const before = await appClient.index.$get({ query: { include: [...include] } }, { headers });
      const tie = ((await before.json()) as { timestamp: string; type: string }[]).find(({ type }) => type === "loan");
      assert.ok(tie, "expected fixture loan");
      const ids = ["99999z", "letter-first", "milliseconds"];
      try {
        await database.insert(transactions).values(
          ids.map((id, index) => ({
            id,
            cardId: "first-activity-card",
            hashes: [padHex(toHex(index + 1), { size: 32 })],
            payload: {
              operation_id: id,
              type: "cryptomate",
              data: {
                created_at: id === "milliseconds" ? tie.timestamp.replace(".000Z", ".500Z") : tie.timestamp,
                bill_amount: 1,
                transaction_amount: 1200,
                transaction_currency_code: "ARS",
                merchant_data: { name: "Merchant", country: "ARG", city: "Buenos Aires", state: "BA" },
              },
            },
          })),
        );
        const full = await appClient.index.$get({ query: { include: [...include] } }, { headers });
        expect(full.status).toBe(200);
        const all = (await full.json()) as { id: string; timestamp: string; type: string }[];
        expect(all.map(({ id }) => id).filter((id) => ids.includes(id))).toStrictEqual([
          "milliseconds",
          "letter-first",
          "99999z",
        ]);
        const fixture = all.slice(all.findIndex(({ id }) => id === "milliseconds"));
        expect(new Set(fixture.map(({ type }) => type)).size).toBeGreaterThan(5);
        const known = new Set(all.map(({ id }) => id));

        const start = all.at(-fixture.length - 1);
        const oldest = all.at(-1);
        assert.ok(oldest, "expected activity");
        await Promise.all(
          [1, 2, 3, 7].flatMap((limit) => [
            (async () => {
              const pages: (typeof all)[] = [];
              let cursor = start && `${start.timestamp},${start.id}`;
              do {
                const response = await appClient.index.$get(
                  { query: { include: [...include], limit: String(limit), ...(cursor && { before: cursor }) } },
                  { headers },
                );
                expect(response.status).toBe(200);
                const page = (await response.json()) as typeof all;
                expect(page.length).toBeLessThanOrEqual(limit);
                pages.push(page);
                const last = page.at(-1);
                cursor = page.length === limit && last ? `${last.timestamp},${last.id}` : undefined;
              } while (cursor);
              const paged = pages.flat();
              expect(new Set(paged.map(({ id }) => id)).size).toBe(paged.length);
              expect(paged.filter(({ id }) => known.has(id))).toStrictEqual(fixture);
            })(),
            (async () => {
              const newer: (typeof all)[] = [];
              for (let after: string | undefined = `${oldest.timestamp},${oldest.id}`; after; ) {
                const response = await appClient.index.$get(
                  { query: { include: [...include], limit: String(limit), after } },
                  { headers },
                );
                expect(response.status).toBe(200);
                const page = (await response.json()) as typeof all;
                expect(page.length).toBeLessThanOrEqual(limit);
                newer.unshift(page);
                const first = page[0];
                after =
                  page.length === limit && first && !page.some(({ id }) => id === "milliseconds")
                    ? `${first.timestamp},${first.id}`
                    : undefined;
              }
              const backward = [...newer.flat(), oldest];
              expect(new Set(backward.map(({ id }) => id)).size).toBe(backward.length);
              expect(
                backward.slice(backward.findIndex(({ id }) => id === "milliseconds")).filter(({ id }) => known.has(id)),
              ).toStrictEqual(fixture);
            })(),
          ]),
        );
        expect(captureException).not.toHaveBeenCalled();
      } finally {
        await database.delete(transactions).where(inArray(transactions.id, ids));
      }
    });

    it("scopes maturity transaction lookup to user cards", async () => {
      expect.hasAssertions();
      const before = await appClient.index.$get(
        { query: { include: "card", maturity } },
        { headers: { "test-credential-id": "bob" } },
      );
      const borrows = await anvilClient.getContractEvents({
        abi: marketAbi,
        eventName: "BorrowAtMaturity",
        address: marketUSDCAddress,
        args: { borrower: account },
        toBlock: "latest",
        fromBlock: 0n,
        strict: true,
      });
      const borrowHashes = new Set(
        borrows
          .filter(({ args: { maturity: eventMaturity } }) => eventMaturity === BigInt(maturity))
          .map(({ transactionHash }) => transactionHash),
      );
      const transactionsByHash = await database.query.transactions.findMany({
        columns: { hashes: true, payload: true },
      });
      const source = transactionsByHash.find(({ hashes }) => hashes.some((hash) => borrowHashes.has(hash as Hash)));
      assert.ok(source, "expected source transaction");

      const leak = {
        cardId: `leak-card-${Date.now()}`,
        credentialId: `leak-credential-${Date.now()}`,
        transactionId: `leak-transaction-${Date.now()}`,
      };
      try {
        await database.insert(credentials).values({
          id: leak.credentialId,
          publicKey: new Uint8Array(),
          account: padHex("0xac71", { size: 20 }),
          factory: exaAccountFactoryAddress,
        });
        await database
          .insert(cards)
          .values([{ id: leak.cardId, credentialId: leak.credentialId, tenant: "OP", lastFour: "0000" }]);
        await database
          .insert(transactions)
          .values([{ id: leak.transactionId, cardId: leak.cardId, hashes: source.hashes, payload: source.payload }]);
        const baseline = (await before.json()) as unknown[];
        const after = await appClient.index.$get(
          { query: { include: "card", maturity } },
          { headers: { "test-credential-id": "bob" } },
        );
        expect((await after.json()) as unknown[]).toHaveLength(baseline.length);
      } finally {
        await database.delete(transactions).where(eq(transactions.id, leak.transactionId));
        await database.delete(cards).where(eq(cards.id, leak.cardId));
        await database.delete(credentials).where(eq(credentials.id, leak.credentialId));
      }
    });

    it("keeps refunded purchase rows unchanged when filtering by maturity", async () => {
      const borrows = await anvilClient.getContractEvents({
        abi: marketAbi,
        eventName: "BorrowAtMaturity",
        address: marketUSDCAddress,
        args: { borrower: account },
        toBlock: "latest",
        fromBlock: 0n,
        strict: true,
      });
      const borrowHashes = new Set(
        borrows
          .filter(({ args: { maturity: eventMaturity } }) => eventMaturity === BigInt(maturity))
          .map(({ transactionHash }) => transactionHash),
      );
      const source = await database.query.transactions
        .findMany({ columns: { hashes: true, payload: true } })
        .then((rows) =>
          rows.find(
            ({ hashes, payload }) =>
              hashes.some((hash) => borrowHashes.has(hash as Hash)) &&
              (payload as { bodies?: unknown[] }).bodies?.length === 2,
          ),
        );
      assert.ok(source, "expected source transaction");
      const id = `refund-transaction-${Date.now()}`;
      const payload = source.payload as { bodies: { body: { id: string; spend: object } }[] };
      try {
        await database.insert(transactions).values([
          {
            id,
            cardId: "second-activity-card",
            hashes: [...source.hashes, zeroHash],
            payload: {
              ...payload,
              bodies: [
                ...payload.bodies.map((body) => ({ ...body, body: { ...body.body, id } })),
                {
                  action: "completed",
                  resource: "transaction",
                  createdAt: new Date().toISOString(),
                  body: {
                    id,
                    type: "spend",
                    spend: { ...spendTemplate, amount: -500, authorizedAmount: null, localAmount: -500 },
                  },
                },
              ],
            },
          },
        ]);
        const response = await appClient.index.$get(
          { query: { include: "card", maturity } },
          { headers: { "test-credential-id": "bob" } },
        );
        const json = (await response.json()) as { currency: string; id: string; operations: { id: string }[] }[];
        const purchase = json.find((row) => row.id === payload.bodies[0]?.body.id);
        assert.ok(purchase, "expected purchase row");

        expect(response.status).toBe(200);
        expect(captureException).not.toHaveBeenCalled();
        expect(purchase.currency).toBe("ARS");
        expect(json.find((row) => row.id === id)).toStrictEqual({
          ...purchase,
          id,
          operations: purchase.operations.map((operation) => ({ ...operation, id })),
        });
      } finally {
        await database.delete(transactions).where(eq(transactions.id, id));
      }
    });

    it("fails when the indexer has no checkpoint", async () => {
      const scope = new AsyncLocalStorage<true>();
      const select = database.select.bind(database);
      const checkpoint = vi.spyOn(database, "select").mockImplementation(((fields?: Parameters<typeof select>[0]) => {
        if (!fields) return select();
        if (
          !scope.getStore() ||
          (fields.latest as undefined | { name: string })?.name !== indexer.checkpoints.latest.name
        ) {
          return select(fields);
        }
        return { from: () => Object.assign(Promise.resolve([]), { where: () => Promise.resolve([]) }) };
      }) as unknown as typeof select);

      const response = await scope
        .run(true, () =>
          appClient.index.$get({ query: { include: "card" } }, { headers: { "test-credential-id": "bob" } }),
        )
        .finally(() => checkpoint.mockRestore());

      expect(response.status).toBe(500);
    });

    it("returns the borrows of the checkpoint block once whatever the node head", async () => {
      const { timestamp } = await anvilClient.getBlock();
      const statement = timestamp - (timestamp % 2_419_200n) + 2_419_200n;
      const receipt = await wallet(privateKeyToAccount(padHex("0x69"))).exaSend(
        { name: "collect credit", op: "exa.collect" },
        {
          address: account,
          abi: exaPluginAbi,
          functionName: "collectCredit",
          args: [
            statement,
            1_000_003n,
            timestamp,
            await signIssuerOp(
              { account, amount: 1_000_003n, timestamp: Number(timestamp) },
              privateKeyToAccount(padHex("0x420")),
            ),
          ],
        },
      );
      assert.ok(receipt);
      await indexed(receipt.blockNumber);
      const events = parseEventLogs({ abi: marketAbi, eventName: "BorrowAtMaturity", logs: receipt.logs }).map(
        ({ args }) => args,
      );
      const { timestamp: collected } = await anvilClient.getBlock({ blockNumber: receipt.blockNumber });
      const [checkpoint] = await database
        .select({ latest: indexer.checkpoints.latest })
        .from(indexer.checkpoints)
        .where(eq(indexer.checkpoints.chainId, chain.id));
      assert.ok(checkpoint, "expected a checkpoint");
      const latest = `${checkpoint.latest.slice(0, 26)}${String(receipt.blockNumber).padStart(16, "0")}${checkpoint.latest.slice(42)}`;
      const scope = new AsyncLocalStorage<bigint>();
      const select = database.select.bind(database);
      vi.spyOn(database, "select").mockImplementation(((fields?: Parameters<typeof select>[0]) => {
        if (!fields) return select();
        if (
          scope.getStore() === undefined ||
          (fields.latest as undefined | { name: string })?.name !== indexer.checkpoints.latest.name
        ) {
          return select(fields);
        }
        const rows = Promise.resolve([{ chainId: chain.id, latest }]);
        return { from: () => Object.assign(rows, { where: () => rows }) };
      }) as unknown as typeof select);
      const request = publicClient.request as (parameters: { method: string }, options?: unknown) => Promise<unknown>;
      vi.spyOn(publicClient, "request").mockImplementation(((parameters: { method: string }, options?: unknown) => {
        const head = scope.getStore();
        return head === undefined || parameters.method !== "eth_blockNumber"
          ? request(parameters, options)
          : Promise.resolve(toHex(head));
      }) as typeof publicClient.request);
      const bodies = [{ ...retried(0), body: { ...retried(0).body, id: "boundary" } }];
      await database.insert(transactions).values([
        {
          id: "boundary",
          cardId: "second-activity-card",
          hashes: [receipt.transactionHash],
          payload: { type: "panda", bodies },
        },
      ]);
      try {
        await anvilClient.mine({ blocks: 1 });
        const past = await anvilClient.getBlockNumber({ cacheTime: 0 });
        for (const head of [receipt.blockNumber - 1n, receipt.blockNumber, past]) {
          const response = await scope.run(head, () =>
            appClient.index.$get(
              { query: { include: "card", maturity: String(statement) } },
              { headers: { "test-credential-id": "bob" } },
            ),
          );

          expect(response.status).toBe(200);
          const json = (await response.json()) as { id: string }[];
          expect(json.find(({ id }) => id === "boundary")).toStrictEqual(
            httpSerialize({
              ...parse(PandaActivity, {
                type: "panda",
                hashes: [receipt.transactionHash],
                borrows: [{ timestamp: collected, events }],
                bodies,
              }),
              cardId: "second-activity-card",
              lastFour: "6789",
            }),
          );
        }
        expect(captureException).not.toHaveBeenCalled();
      } finally {
        await database.delete(transactions).where(eq(transactions.id, "boundary"));
      }
    });

    it("returns a statement purchase collected past the indexer checkpoint", async () => {
      await database.transaction(async (tx) => {
        await tx.execute(sql`lock table test._ponder_checkpoint in exclusive mode`);
        const { timestamp } = await anvilClient.getBlock();
        const statement = timestamp - (timestamp % 2_419_200n) + 2_419_200n;
        const receipt = await wallet(privateKeyToAccount(padHex("0x69"))).exaSend(
          { name: "collect credit", op: "exa.collect" },
          {
            address: account,
            abi: exaPluginAbi,
            functionName: "collectCredit",
            args: [
              statement,
              1_000_000n,
              timestamp,
              await signIssuerOp(
                { account, amount: 1_000_000n, timestamp: Number(timestamp) },
                privateKeyToAccount(padHex("0x420")),
              ),
            ],
          },
        );
        assert.ok(receipt);
        const events = parseEventLogs({ abi: marketAbi, eventName: "BorrowAtMaturity", logs: receipt.logs }).map(
          ({ args }) => args,
        );
        const { timestamp: collected } = await anvilClient.getBlock({ blockNumber: receipt.blockNumber });
        const bodies = [{ ...retried(0), body: { ...retried(0).body, id: "lagged" } }];
        await database.insert(transactions).values([
          {
            id: "lagged",
            cardId: "second-activity-card",
            hashes: [receipt.transactionHash],
            payload: { type: "panda", bodies },
          },
        ]);
        try {
          const response = await appClient.index.$get(
            { query: { include: "card", maturity: String(statement) } },
            { headers: { "test-credential-id": "bob" } },
          );

          expect(response.status).toBe(200);
          const json = (await response.json()) as { id: string }[];
          expect(json.find(({ id }) => id === "lagged")).toStrictEqual(
            httpSerialize({
              ...parse(PandaActivity, {
                type: "panda",
                hashes: [receipt.transactionHash],
                borrows: [{ timestamp: collected, events }],
                bodies,
              }),
              cardId: "second-activity-card",
              lastFour: "6789",
            }),
          );
        } finally {
          await database.delete(transactions).where(eq(transactions.id, "lagged"));
        }
      });
    });

    it("ignores op card transactions on the base stack", async () => {
      mocks.isBase.mockReturnValue(true);
      const { all, matured, allAfter, maturedAfter, cardId } = await tenantActivity("OP");

      expect(allAfter).toHaveLength(all.length);
      expect(maturedAfter).toHaveLength(matured.length);
      expect(allAfter).not.toContainEqual(expect.objectContaining({ cardId }));
      expect(maturedAfter).not.toContainEqual(expect.objectContaining({ cardId }));
    });

    it("shows base program card transactions", async () => {
      mocks.isBase.mockReturnValue(false);
      const { all, matured, allAfter, maturedAfter, cardId } = await tenantActivity("BASE");

      expect(allAfter).toHaveLength(all.length + 1);
      expect(maturedAfter).toHaveLength(matured.length + 1);
      expect(allAfter).toContainEqual(expect.objectContaining({ cardId, lastFour: "4321" }));
      expect(maturedAfter).toContainEqual(expect.objectContaining({ cardId, lastFour: "4321" }));
    });

    async function tenantActivity(tenant: "BASE" | "OP") {
      const headers = { headers: { "test-credential-id": "bob" } };
      const cardActivity = () =>
        Promise.all([
          appClient.index
            .$get({ query: { include: "card" } }, headers)
            .then(async (response) => (await response.json()) as unknown[]),
          appClient.index
            .$get({ query: { include: "card", maturity } }, headers)
            .then(async (response) => (await response.json()) as unknown[]),
        ]);
      const [all, matured] = await cardActivity();
      const borrows = await anvilClient.getContractEvents({
        abi: marketAbi,
        eventName: "BorrowAtMaturity",
        address: marketUSDCAddress,
        args: { borrower: account },
        toBlock: "latest",
        fromBlock: 0n,
        strict: true,
      });
      const borrowHashes = new Set(
        borrows
          .filter(({ args: { maturity: eventMaturity } }) => eventMaturity === BigInt(maturity))
          .map(({ transactionHash }) => transactionHash),
      );
      const source = await database.query.transactions
        .findMany({ columns: { hashes: true, payload: true } })
        .then((rows) => rows.find(({ hashes }) => hashes.some((hash) => borrowHashes.has(hash as Hash))));
      assert.ok(source, "expected source transaction");

      const other = { cardId: `tenant-card-${Date.now()}`, transactionId: `tenant-transaction-${Date.now()}` };
      await database.insert(cards).values([{ id: other.cardId, credentialId: "bob", tenant, lastFour: "4321" }]);
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, other.transactionId));
        await database.delete(cards).where(eq(cards.id, other.cardId));
      });
      await database
        .insert(transactions)
        .values([{ id: other.transactionId, cardId: other.cardId, hashes: source.hashes, payload: source.payload }]);
      const [allAfter, maturedAfter] = await cardActivity();
      return { all, matured, allAfter, maturedAfter, cardId: other.cardId };
    }
  });

  describe("onchain", () => {
    it("returns deposits", async () => {
      const response = await appClient.index.$get(
        { query: { include: "received" } },
        { headers: { "test-credential-id": "bob" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject([
        { type: "received", currency: "WETH", amount: 1, usdAmount: 2500 },
        { type: "received", currency: "USDC", amount: 69_420, usdAmount: 69_420 },
        { type: "received", currency: "EXA", amount: 666, usdAmount: 3330 },
      ]);
    });

    it("sorts same-block deposits by log index", async () => {
      const owner = createWalletClient({
        chain,
        transport: http(),
        account: privateKeyToAccount(generatePrivateKey()),
      });
      const depositor = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.account.address), y: zeroHash });
      await Promise.all([
        anvilClient.setBalance({ address: owner.account.address, value: 10n ** 24n }),
        database.insert(credentials).values({
          id: owner.account.address,
          publicKey: new Uint8Array(),
          account: depositor,
          factory: exaAccountFactoryAddress,
        }),
      ]);
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: exaAccountFactoryAddress,
          abi: exaAccountFactoryAbi,
          functionName: "createAccount",
          args: [0n, [{ x: hexToBigInt(owner.account.address), y: 0n }]],
        }),
      });
      const fees = await anvilClient.estimateFeesPerGas();
      const {
        blockNumber: block,
        logs,
        status: outcome,
      } = await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: depositor,
          abi: upgradeableModularAccountAbi,
          functionName: "executeBatch",
          gas: 1_000_000n,
          maxFeePerGas: 2n * fees.maxFeePerGas,
          maxPriorityFeePerGas: 2n * fees.maxPriorityFeePerGas,
          args: [
            [
              {
                target: usdcAddress,
                value: 0n,
                data: encodeFunctionData({
                  abi: [
                    {
                      type: "function",
                      name: "mint",
                      inputs: [{ type: "address" }, { type: "uint256" }],
                      outputs: [],
                      stateMutability: "nonpayable",
                    },
                  ],
                  functionName: "mint",
                  args: [depositor, 5_000_000n],
                }),
              },
              {
                target: usdcAddress,
                value: 0n,
                data: encodeFunctionData({
                  abi: erc20Abi,
                  functionName: "approve",
                  args: [marketUSDCAddress, 5_000_000n],
                }),
              },
              ...Array.from({ length: 5 }, () => ({
                target: marketUSDCAddress,
                value: 0n,
                data: encodeFunctionData({
                  abi: marketAbi,
                  functionName: "deposit",
                  args: [1_000_000n, depositor],
                }),
              })),
            ],
          ],
        }),
      });
      const deposits = parseEventLogs({ abi: marketAbi, eventName: "Deposit", logs });

      expect(outcome).toBe("success");
      expect(new Set(deposits.map(({ logIndex }) => String(logIndex).length))).toStrictEqual(new Set([1, 2]));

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

      const response = await appClient.index.$get(
        { query: { include: "received" } },
        { headers: { "test-credential-id": owner.account.address } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject(
        deposits.toReversed().map(({ blockNumber, transactionIndex, logIndex }) => ({
          id: `${chain.id}:${blockNumber}:${transactionIndex}:${logIndex}`,
          type: "received",
          currency: "USDC",
          amount: 1,
        })),
      );
    });

    it("keeps received events deduplicated when maturity is provided", async () => {
      expect.hasAssertions();
      const repays = await anvilClient.getContractEvents({
        abi: marketAbi,
        eventName: "RepayAtMaturity",
        address: [...markets],
        args: { borrower: account },
        toBlock: "latest",
        fromBlock: 0n,
        strict: true,
      });
      assert.ok(repays[0], "expected at least one RepayAtMaturity event");
      const response = await appClient.index.$get(
        { query: { include: "received", maturity: String(repays[0].args.maturity) } },
        { headers: { "test-credential-id": "bob" } },
      );
      expect(response.status).toBe(200);

      const repayHashes = new Set(repays.map(({ transactionHash }) => transactionHash));
      const received = (await response.json()) as { transactionHash: Hash; type: "received" }[];
      expect(received.every(({ transactionHash }) => !repayHashes.has(transactionHash))).toBe(true);
    });

    it("pages repays of one maturity", async () => {
      const repays = await anvilClient.getContractEvents({
        abi: marketAbi,
        eventName: "RepayAtMaturity",
        address: [...markets],
        args: { borrower: account },
        toBlock: "latest",
        fromBlock: 0n,
        strict: true,
      });
      const maturities = new Set(repays.map(({ args }) => args.maturity));
      const headers = { "test-credential-id": "bob" };

      expect(maturities.size).toBeGreaterThan(1);
      for (const maturity of maturities) {
        const response = await appClient.index.$get(
          { query: { include: "repay", maturity: String(maturity) } },
          { headers },
        );
        expect(response.status).toBe(200);
        const all = (await response.json()) as { id: string; timestamp: string; transactionHash: Hash }[];
        expect(all.map(({ transactionHash }) => transactionHash)).toStrictEqual(
          repays
            .filter(({ args }) => args.maturity === maturity)
            .toReversed()
            .map(({ transactionHash }) => transactionHash),
        );
        const pages: (typeof all)[] = [];
        let before: string | undefined;
        do {
          const page = await appClient.index.$get(
            { query: { include: "repay", maturity: String(maturity), limit: "1", ...(before && { before }) } },
            { headers },
          );
          expect(page.status).toBe(200);
          const items = (await page.json()) as typeof all;
          pages.push(items);
          const last = items.at(-1);
          before = items.length === 1 && last ? `${last.timestamp},${last.id}` : undefined;
        } while (before);
        expect(pages.flat()).toStrictEqual(all);
      }
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns repays", async () => {
      const response = await appClient.index.$get(
        { query: { include: "repay" } },
        { headers: { "test-credential-id": "bob" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject([
        { type: "repay", currency: "USDC", amount: expect.withinRange(6, 9), usdAmount: expect.withinRange(6, 9) },
        { type: "repay", currency: "USDC", amount: expect.withinRange(6, 9), usdAmount: expect.withinRange(6, 9) },
        { amount: expect.closeTo(81, 0.5), currency: "USDC", type: "repay", usdAmount: expect.closeTo(81, 0.5) }, // eslint-disable-line @typescript-eslint/no-unsafe-assignment
        {
          type: "repay",
          currency: "USDC",
          amount: expect.withinRange(418, 421),
          usdAmount: expect.withinRange(418, 421),
        },
      ]);
    });

    it("returns withdraws", async () => {
      const response = await appClient.index.$get(
        { query: { include: "sent" } },
        { headers: { "test-credential-id": "bob" } },
      );

      expect(response.status).toBe(200);

      await expect(response.json()).resolves.toMatchObject(
        expect.arrayContaining([
          expect.objectContaining({
            amount: 0.01,
            currency: "WETH",
            type: "sent",
            usdAmount: 25,
            receiver: padHex("0x69", { size: 20 }),
          }),
          expect.objectContaining({
            amount: 69,
            currency: "USDC",
            type: "sent",
            usdAmount: 69,
            receiver: padHex("0x69", { size: 20 }),
          }),
        ]),
      );
    });

    it("returns weth redeems with redeemed assets", async () => {
      const owner = createWalletClient({
        chain,
        transport: http(),
        account: privateKeyToAccount(generatePrivateKey()),
      });
      const redeemer = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.account.address), y: zeroHash });
      const borrower = createWalletClient({
        chain,
        transport: http(),
        account: privateKeyToAccount(generatePrivateKey()),
      });
      const keeper = wallet(privateKeyToAccount(padHex("0x69")));
      const receiver = padHex("0x69", { size: 20 });
      await Promise.all([
        anvilClient.setBalance({ address: owner.account.address, value: 10n ** 24n }),
        anvilClient.setBalance({ address: borrower.account.address, value: 10n ** 24n }),
        database.insert(credentials).values({
          id: owner.account.address,
          publicKey: new Uint8Array(),
          account: redeemer,
          factory: exaAccountFactoryAddress,
        }),
      ]);
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: exaAccountFactoryAddress,
          abi: exaAccountFactoryAbi,
          functionName: "createAccount",
          args: [0n, [{ x: hexToBigInt(owner.account.address), y: 0n }]],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await borrower.writeContract({
          address: usdcAddress,
          abi: [
            {
              type: "function",
              name: "mint",
              inputs: [{ type: "address" }, { type: "uint256" }],
              outputs: [],
              stateMutability: "nonpayable",
            },
          ],
          functionName: "mint",
          args: [borrower.account.address, 3_000_000_000n],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await borrower.writeContract({
          address: usdcAddress,
          abi: erc20Abi,
          functionName: "approve",
          args: [marketUSDCAddress, 3_000_000_000n],
        }),
      });
      const deposit = await anvilClient.waitForTransactionReceipt({
        hash: await borrower.writeContract({
          address: marketUSDCAddress,
          abi: marketAbi,
          functionName: "deposit",
          args: [3_000_000_000n, borrower.account.address],
          gas: 1_000_000n,
        }),
      });
      expect(deposit.status).toBe("success");
      const entry = await anvilClient.waitForTransactionReceipt({
        hash: await borrower.writeContract({
          address: auditorAddress,
          abi: auditorAbi,
          functionName: "enterMarket",
          args: [marketUSDCAddress],
          gas: 1_000_000n,
        }),
      });
      expect(entry.status).toBe("success");
      const borrow = await anvilClient.waitForTransactionReceipt({
        hash: await borrower.writeContract({
          address: marketWETHAddress,
          abi: marketAbi,
          functionName: "borrow",
          args: [5n * 10n ** 17n, borrower.account.address, borrower.account.address],
          gas: 1_000_000n,
        }),
      });
      expect(borrow.status).toBe("success");
      await anvilClient.setBalance({ address: redeemer, value: 5n * 10n ** 16n });
      await keeper.exaSend(
        { name: "poke", op: "exa.poke" },
        { address: redeemer, abi: exaPluginAbi, functionName: "pokeETH" },
      );
      const shares = await anvilClient.readContract({
        address: marketWETHAddress,
        abi: marketAbi,
        functionName: "balanceOf",
        args: [redeemer],
      });
      const proposal = await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: redeemer,
          abi: upgradeableModularAccountAbi,
          functionName: "executeBatch",
          gas: 1_000_000n,
          args: [
            [
              {
                target: redeemer,
                value: 0n,
                data: encodeFunctionData({
                  abi: exaPluginAbi,
                  functionName: "propose",
                  args: [
                    marketWETHAddress,
                    shares,
                    ProposalType.Redeem,
                    encodeAbiParameters([{ type: "address" }], [receiver]),
                  ],
                }),
              },
            ],
          ],
        }),
      });
      expect(proposal.status).toBe("success");
      await anvilClient.mine({ blocks: 1, interval: proposalManager.delay[anvil.id] });
      const receipt = await keeper.exaSend(
        { name: "execute proposal", op: "exa.execute" },
        { address: redeemer, abi: exaPluginAbi, functionName: "executeProposal", args: [0n] },
      );
      const [withdraw] = parseEventLogs({ abi: marketAbi, eventName: "Withdraw", logs: receipt?.logs ?? [] });
      assert.ok(withdraw);
      const { timestamp } = await anvilClient.getBlock({ blockNumber: withdraw.blockNumber });

      expect(withdraw.args.shares).toBe(shares);
      expect(withdraw.args.assets).toBeGreaterThan(shares);
      await vi.waitFor(
        async () => {
          const status = (await fetch("http://localhost:42069/status").then((response) => response.json())) as Record<
            string,
            { block: { number: number } }
          >;
          expect(status[chain.name]?.block.number).toBeGreaterThanOrEqual(Number(withdraw.blockNumber));
        },
        { timeout: 30_000 },
      );

      const response = await appClient.index.$get(
        { query: { include: "sent" } },
        { headers: { "test-credential-id": owner.account.address } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual([
        {
          id: `${chain.id}:${withdraw.blockNumber}:${withdraw.transactionIndex}:${withdraw.logIndex}`,
          type: "sent",
          currency: "WETH",
          amount: Number(withdraw.args.assets) / 1e18,
          usdAmount: Number(withdraw.args.assets * 2500n) / 1e18,
          receiver,
          transactionHash: withdraw.transactionHash,
          timestamp: new Date(Number(timestamp) * 1000).toISOString(),
        },
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it.for(["executeProposal", "executeProposals"] as const)(
      "returns weth withdraws executed by the account through %s",
      async (method) => {
        const owner = createWalletClient({
          chain,
          transport: http(),
          account: privateKeyToAccount(generatePrivateKey()),
        });
        const withdrawer = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.account.address), y: zeroHash });
        const receivers = [padHex("0x420", { size: 20 }), padHex("0x421", { size: 20 })] as const;
        await Promise.all([
          anvilClient.setBalance({ address: owner.account.address, value: 10n ** 24n }),
          database.insert(credentials).values({
            id: owner.account.address,
            publicKey: new Uint8Array(),
            account: withdrawer,
            factory: exaAccountFactoryAddress,
          }),
        ]);
        await anvilClient.waitForTransactionReceipt({
          hash: await owner.writeContract({
            address: exaAccountFactoryAddress,
            abi: exaAccountFactoryAbi,
            functionName: "createAccount",
            args: [0n, [{ x: hexToBigInt(owner.account.address), y: 0n }]],
          }),
        });
        await anvilClient.waitForTransactionReceipt({
          hash: await owner.sendTransaction({ to: wethAddress, value: parseEther("0.106") }),
        });
        await anvilClient.waitForTransactionReceipt({
          hash: await owner.writeContract({
            address: wethAddress,
            abi: erc20Abi,
            functionName: "transfer",
            args: [
              await anvilClient.readContract({
                address: exaPluginAddress,
                abi: exaPluginAbi,
                functionName: "flashLoaner",
              }),
              parseEther("0.006"),
            ],
          }),
        });
        await anvilClient.waitForTransactionReceipt({
          hash: await owner.writeContract({
            address: wethAddress,
            abi: erc20Abi,
            functionName: "approve",
            args: [marketWETHAddress, parseEther("0.1")],
          }),
        });
        await anvilClient.waitForTransactionReceipt({
          hash: await owner.writeContract({
            address: marketWETHAddress,
            abi: marketAbi,
            functionName: "deposit",
            gas: 6_666_666n,
            args: [parseEther("0.1"), withdrawer],
          }),
        });
        await anvilClient.waitForTransactionReceipt({
          hash: await owner.writeContract({
            address: withdrawer,
            abi: upgradeableModularAccountAbi,
            functionName: "execute",
            gas: 6_666_666n,
            args: [
              auditorAddress,
              0n,
              encodeFunctionData({ abi: auditorAbi, functionName: "enterMarket", args: [marketWETHAddress] }),
            ],
          }),
        });
        const { timestamp: now } = await anvilClient.getBlock();
        const maturity = now - (now % 2_419_200n) + 2_419_200n;
        await anvilClient.waitForTransactionReceipt({
          hash: await owner.writeContract({
            address: withdrawer,
            abi: upgradeableModularAccountAbi,
            functionName: "executeBatch",
            gas: 6_666_666n,
            args: [
              (
                [
                  [
                    marketWETHAddress,
                    parseEther("0.01"),
                    ProposalType.Withdraw,
                    encodeAbiParameters([{ type: "address" }], [receivers[0]]),
                  ],
                  [
                    marketWETHAddress,
                    parseEther("0.005"),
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
                      [{ maturity, maxAssets: parseEther("0.006"), receiver: withdrawer }],
                    ),
                  ],
                  [
                    marketWETHAddress,
                    parseEther("0.006"),
                    ProposalType.RepayAtMaturity,
                    encodeAbiParameters(
                      [
                        {
                          type: "tuple",
                          components: [
                            { name: "maturity", type: "uint256" },
                            { name: "positionAssets", type: "uint256" },
                          ],
                        },
                      ],
                      [{ maturity, positionAssets: parseEther("0.006") }],
                    ),
                  ],
                  [
                    marketWETHAddress,
                    parseEther("0.02"),
                    ProposalType.Withdraw,
                    encodeAbiParameters([{ type: "address" }], [receivers[1]]),
                  ],
                ] as const
              ).map((args) => ({
                target: withdrawer,
                value: 0n,
                data: encodeFunctionData({ abi: exaPluginAbi, functionName: "propose", args }),
              })),
            ],
          }),
        });
        await anvilClient.mine({ blocks: 1, interval: proposalManager.delay[anvil.id] });
        const receipt = await anvilClient.waitForTransactionReceipt({
          hash: await (method === "executeProposal"
            ? owner.writeContract({
                address: withdrawer,
                abi: upgradeableModularAccountAbi,
                functionName: "executeBatch",
                gas: 6_666_666n,
                args: [
                  [0n, 1n, 2n, 3n].map((nonce) => ({
                    target: withdrawer,
                    value: 0n,
                    data: encodeFunctionData({ abi: exaPluginAbi, functionName: "executeProposal", args: [nonce] }),
                  })),
                ],
              })
            : owner.writeContract({
                address: withdrawer,
                abi: upgradeableModularAccountAbi,
                functionName: "execute",
                gas: 6_666_666n,
                args: [
                  withdrawer,
                  0n,
                  encodeFunctionData({ abi: exaPluginAbi, functionName: "executeProposals", args: [0n, 4n] }),
                ],
              })),
        });
        const withdraws = parseEventLogs({ abi: marketAbi, eventName: "Withdraw", logs: receipt.logs });
        const { timestamp } = await anvilClient.getBlock({ blockNumber: receipt.blockNumber });
        await indexed(receipt.blockNumber);

        const response = await appClient.index.$get(
          { query: { include: "sent" } },
          { headers: { "test-credential-id": owner.account.address } },
        );

        expect(response.status).toBe(200);
        expect(withdraws.map(({ args: { receiver, assets } }) => ({ receiver, assets }))).toStrictEqual([
          { receiver: exaPluginAddress, assets: parseEther("0.01") },
          { receiver: exaPluginAddress, assets: expect.any(BigInt) as bigint },
          { receiver: exaPluginAddress, assets: parseEther("0.02") },
        ]);
        await expect(response.json()).resolves.toStrictEqual(
          withdraws
            .filter((_, index) => index !== 1)
            .map(({ logIndex }, index) => ({
              id: `${chain.id}:${receipt.blockNumber}:${receipt.transactionIndex}:${logIndex}`,
              type: "sent",
              currency: "WETH",
              amount: 0.01 * (index + 1),
              usdAmount: 25 * (index + 1),
              receiver: receivers[index],
              transactionHash: receipt.transactionHash,
              timestamp: new Date(Number(timestamp) * 1000).toISOString(),
            }))
            .toReversed(),
        );
        expect(captureException).not.toHaveBeenCalled();
      },
    );

    it("returns weth withdraws executed by the keeper without execution event", async () => {
      const { returns } = JSON.parse(
        await readFile("node_modules/@exactly/plugin/broadcast/Legacy.s.sol/31337/run-latest.json", "utf8"),
      ) as { returns: { factory: { value: string }; plugin: { value: string } } };
      const plugin = parse(Address, returns.plugin.value);
      const factory = parse(Address, returns.factory.value);
      const owner = createWalletClient({
        chain,
        transport: http(),
        account: privateKeyToAccount(generatePrivateKey()),
      });
      const withdrawer = deriveAddress(factory, { x: padHex(owner.account.address), y: zeroHash });
      const receiver = padHex("0x420", { size: 20 });
      await Promise.all([
        anvilClient.setBalance({ address: owner.account.address, value: 10n ** 24n }),
        database.insert(credentials).values({
          id: owner.account.address,
          publicKey: new Uint8Array(),
          account: withdrawer,
          factory,
        }),
      ]);
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: factory,
          abi: exaAccountFactoryAbi,
          functionName: "createAccount",
          args: [0n, [{ x: hexToBigInt(owner.account.address), y: 0n }]],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.sendTransaction({ to: wethAddress, value: parseEther("0.05") }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: wethAddress,
          abi: erc20Abi,
          functionName: "approve",
          args: [marketWETHAddress, parseEther("0.05")],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: marketWETHAddress,
          abi: marketAbi,
          functionName: "deposit",
          gas: 6_666_666n,
          args: [parseEther("0.05"), withdrawer],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: withdrawer,
          abi: upgradeableModularAccountAbi,
          functionName: "execute",
          gas: 6_666_666n,
          args: [
            withdrawer,
            0n,
            encodeFunctionData({
              abi: exaPluginAbi,
              functionName: "propose",
              args: [
                marketWETHAddress,
                parseEther("0.01"),
                ProposalType.Withdraw,
                encodeAbiParameters([{ type: "address" }], [receiver]),
              ],
            }),
          ],
        }),
      });
      await anvilClient.mine({ blocks: 1, interval: proposalManager.delay[anvil.id] });
      const receipt = await anvilClient.waitForTransactionReceipt({
        hash: await walletClient.sendTransaction({
          to: withdrawer,
          gas: 6_666_666n,
          data: concatHex([
            encodeFunctionData({ abi: exaPluginAbi, functionName: "executeProposal", args: [0n] }),
            padHex("0x8021", { size: 32 }),
          ]),
        }),
      });
      const withdraws = parseEventLogs({ abi: marketAbi, eventName: "Withdraw", logs: receipt.logs });
      const [{ timestamp }, nonce] = await Promise.all([
        anvilClient.getBlock({ blockNumber: receipt.blockNumber }),
        publicClient
          .readContract({ address: plugin, abi: exaPluginAbi, functionName: "proposalManager" })
          .then((address) =>
            publicClient.readContract({ address, abi: proposalManagerAbi, functionName: "nonces", args: [withdrawer] }),
          ),
      ]);

      await indexed(receipt.blockNumber);

      const response = await appClient.index.$get(
        { query: { include: "sent" } },
        { headers: { "test-credential-id": owner.account.address } },
      );

      expect(
        parseEventLogs({ abi: proposalManagerAbi, eventName: "ProposalNonceSet", logs: receipt.logs }),
      ).toStrictEqual([]);
      expect(nonce).toBe(0n);
      expect(withdraws.map(({ args }) => args)).toStrictEqual([
        {
          caller: withdrawer,
          receiver: plugin,
          owner: withdrawer,
          assets: parseEther("0.01"),
          shares: expect.any(BigInt) as bigint,
        },
      ]);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(
        withdraws.map(({ blockNumber, transactionIndex, logIndex, transactionHash }) => ({
          id: `${chain.id}:${blockNumber}:${transactionIndex}:${logIndex}`,
          type: "sent",
          currency: "WETH",
          amount: 0.01,
          usdAmount: 25,
          receiver,
          transactionHash,
          timestamp: new Date(Number(timestamp) * 1000).toISOString(),
        })),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns weth withdraws executed by plugin 1.0.0 accounts in their own batches", async () => {
      const { returns } = JSON.parse(
        await readFile("node_modules/@exactly/plugin/broadcast/Legacy.s.sol/31337/run-latest.json", "utf8"),
      ) as { returns: { factory: { value: string }; plugin: { value: string } } };
      const plugin = parse(Address, returns.plugin.value);
      const factory = parse(Address, returns.factory.value);
      const owner = createWalletClient({
        chain,
        transport: http(),
        account: privateKeyToAccount(generatePrivateKey()),
      });
      const withdrawer = deriveAddress(factory, { x: padHex(owner.account.address), y: zeroHash });
      const proposals = [
        { receiver: padHex("0x420", { size: 20 }), amount: parseEther("0.01") },
        { receiver: padHex("0x421", { size: 20 }), amount: parseEther("0.02") },
        { receiver: padHex("0x422", { size: 20 }), amount: parseEther("0.01") },
        { receiver: padHex("0x423", { size: 20 }), amount: parseEther("0.01") },
        { receiver: padHex("0x424", { size: 20 }), amount: parseEther("0.01") },
        { receiver: padHex("0x425", { size: 20 }), amount: parseEther("0.01") },
      ] as const;
      const call = (data: Hex) => ({ target: withdrawer, value: 0n, data });
      const execute = (nonce: bigint) =>
        encodeFunctionData({ abi: exaPluginAbi, functionName: "executeProposal", args: [nonce] });
      const skip = (nonce: bigint) =>
        encodeFunctionData({ abi: exaPluginAbi, functionName: "setProposalNonce", args: [nonce] });
      await Promise.all([
        anvilClient.setBalance({ address: owner.account.address, value: 10n ** 24n }),
        anvilClient.setBalance({ address: withdrawer, value: 10n ** 18n }),
        database.insert(credentials).values({
          id: owner.account.address,
          publicKey: new Uint8Array(),
          account: withdrawer,
          factory,
        }),
      ]);
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: factory,
          abi: exaAccountFactoryAbi,
          functionName: "createAccount",
          args: [0n, [{ x: hexToBigInt(owner.account.address), y: 0n }]],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.sendTransaction({ to: wethAddress, value: parseEther("0.1") }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: wethAddress,
          abi: erc20Abi,
          functionName: "approve",
          args: [marketWETHAddress, parseEther("0.1")],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: marketWETHAddress,
          abi: marketAbi,
          functionName: "deposit",
          gas: 6_666_666n,
          args: [parseEther("0.1"), withdrawer],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: withdrawer,
          abi: upgradeableModularAccountAbi,
          functionName: "executeBatch",
          gas: 6_666_666n,
          args: [
            proposals.map(({ receiver, amount }) =>
              call(
                encodeFunctionData({
                  abi: exaPluginAbi,
                  functionName: "propose",
                  args: [
                    marketWETHAddress,
                    amount,
                    ProposalType.Withdraw,
                    encodeAbiParameters([{ type: "address" }], [receiver]),
                  ],
                }),
              ),
            ),
          ],
        }),
      });
      await anvilClient.mine({ blocks: 1, interval: proposalManager.delay[anvil.id] });
      const batch = await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: withdrawer,
          abi: upgradeableModularAccountAbi,
          functionName: "executeBatch",
          gas: 6_666_666n,
          dataSuffix: padHex("0x8021", { size: 32 }),
          args: [[call(execute(0n))]],
        }),
      });
      const nonce = await publicClient.readContract({
        address: entryPoint06Address,
        abi: entryPoint06Abi,
        functionName: "getNonce",
        args: [withdrawer, 0n],
      });
      const handle = async (operations: (readonly { data: Hex; target: Hex; value: bigint }[])[], start: bigint) =>
        anvilClient.waitForTransactionReceipt({
          hash: await owner.writeContract({
            address: entryPoint06Address,
            abi: entryPoint06Abi,
            functionName: "handleOps",
            gas: 6_666_666n,
            args: [
              await Promise.all(
                operations.map(async (calls, index) => {
                  const userOperation = {
                    sender: withdrawer,
                    nonce: start + BigInt(index),
                    initCode: "0x",
                    callData: encodeFunctionData({
                      abi: upgradeableModularAccountAbi,
                      functionName: "executeBatch",
                      args: [calls],
                    }),
                    callGasLimit: 3_000_000n,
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
              ),
              owner.account.address,
            ],
          }),
        });
      const upgrade = await handle([[call(skip(1n)), call(execute(1n))]], nonce);
      const pair = await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: withdrawer,
          abi: upgradeableModularAccountAbi,
          functionName: "executeBatch",
          gas: 6_666_666n,
          args: [[call(skip(2n)), call(execute(2n)), call(skip(3n)), call(execute(3n))]],
        }),
      });
      const failed = await handle(
        [
          [
            call(skip(4n)),
            call(execute(4n)),
            {
              target: wethAddress,
              value: 0n,
              data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [zeroAddress, 10n ** 24n] }),
            },
          ],
          [call(skip(5n)), call(execute(5n))],
        ],
        nonce + 1n,
      );
      const receipts = [batch, upgrade, pair, failed];
      await indexed(failed.blockNumber);
      const withdraws = receipts.flatMap(({ logs }) =>
        parseEventLogs({ abi: marketAbi, eventName: "Withdraw", args: { receiver: plugin }, logs }),
      );
      const executed = [proposals[0], proposals[1], proposals[2], proposals[3], proposals[5]];
      const timestamps = await Promise.all(
        withdraws.map(({ blockNumber }) =>
          anvilClient.getBlock({ blockNumber }).then(({ timestamp }) => new Date(Number(timestamp) * 1000)),
        ),
      );

      const response = await appClient.index.$get(
        { query: { include: "sent" } },
        { headers: { "test-credential-id": owner.account.address } },
      );

      expect(
        parseEventLogs({ abi: entryPoint06Abi, eventName: "UserOperationEvent", logs: failed.logs }).map(
          ({ args: { nonce: operation, success } }) => ({ operation, success }),
        ),
      ).toStrictEqual([
        { operation: nonce + 1n, success: false },
        { operation: nonce + 2n, success: true },
      ]);
      expect(
        receipts.flatMap(({ logs }) =>
          parseEventLogs({ abi: proposalManagerAbi, eventName: "ProposalNonceSet", logs }).map(({ args }) => args),
        ),
      ).toStrictEqual([
        { account: withdrawer, nonce: 1n, executed: false },
        { account: withdrawer, nonce: 2n, executed: false },
        { account: withdrawer, nonce: 3n, executed: false },
        { account: withdrawer, nonce: 5n, executed: false },
      ]);
      expect(withdraws.map(({ args: { receiver, assets } }) => ({ receiver, assets }))).toStrictEqual(
        executed.map(({ amount }) => ({ receiver: plugin, assets: amount })),
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(
        withdraws
          .map(({ blockNumber, transactionIndex, logIndex, transactionHash }, index) => ({
            id: `${chain.id}:${blockNumber}:${transactionIndex}:${logIndex}`,
            type: "sent",
            currency: "WETH",
            amount: Number(executed[index]?.amount) / 1e18,
            usdAmount: (Number(executed[index]?.amount) / 1e16) * 25,
            receiver: executed[index]?.receiver,
            transactionHash,
            timestamp: timestamps[index]?.toISOString(),
          }))
          .toReversed(),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns weth withdraws executed by the keeper on plugin 0.0.1", async () => {
      const { returns } = JSON.parse(
        await readFile("node_modules/@exactly/plugin/broadcast/Legacy.s.sol/31337/run-latest.json", "utf8"),
      ) as { returns: { v0Factory: { value: string }; v0Plugin: { value: string } } };
      const plugin = parse(Address, returns.v0Plugin.value);
      const factory = parse(Address, returns.v0Factory.value);
      const legacyAbi = parseAbi([
        "function propose(address market, uint256 amount, address receiver)",
        "function withdraw()",
        "event Proposed(address indexed account, address indexed market, address indexed receiver, uint256 amount, uint256 unlock)",
      ]);
      const owner = createWalletClient({
        chain,
        transport: http(),
        account: privateKeyToAccount(generatePrivateKey()),
      });
      const withdrawer = deriveAddress(factory, { x: padHex(owner.account.address), y: zeroHash });
      await Promise.all([
        anvilClient.setBalance({ address: owner.account.address, value: 10n ** 24n }),
        database.insert(credentials).values({
          id: owner.account.address,
          publicKey: new Uint8Array(),
          account: withdrawer,
          factory,
        }),
      ]);
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: factory,
          abi: exaAccountFactoryAbi,
          functionName: "createAccount",
          args: [0n, [{ x: hexToBigInt(owner.account.address), y: 0n }]],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.sendTransaction({ to: wethAddress, value: parseEther("0.05") }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: wethAddress,
          abi: erc20Abi,
          functionName: "approve",
          args: [marketWETHAddress, parseEther("0.05")],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: marketWETHAddress,
          abi: marketAbi,
          functionName: "deposit",
          gas: 6_666_666n,
          args: [parseEther("0.05"), withdrawer],
        }),
      });
      async function propose(receiver: Hex) {
        return anvilClient.waitForTransactionReceipt({
          hash: await owner.writeContract({
            address: withdrawer,
            abi: upgradeableModularAccountAbi,
            functionName: "execute",
            gas: 6_666_666n,
            args: [
              withdrawer,
              0n,
              encodeFunctionData({
                abi: legacyAbi,
                functionName: "propose",
                args: [marketWETHAddress, parseEther("0.01"), receiver],
              }),
            ],
          }),
        });
      }
      await propose(padHex("0x419", { size: 20 }));
      await propose(padHex("0x420", { size: 20 }));
      async function withdraw() {
        await anvilClient.mine({ blocks: 1, interval: 1 });
        return anvilClient.waitForTransactionReceipt({
          hash: await walletClient.sendTransaction({
            to: withdrawer,
            gas: 6_666_666n,
            data: concatHex([
              encodeFunctionData({ abi: legacyAbi, functionName: "withdraw" }),
              padHex("0x8021", { size: 32 }),
            ]),
          }),
        });
      }
      const first = await withdraw();
      await propose(padHex("0x421", { size: 20 }));
      const second = await withdraw();
      await propose(padHex("0x422", { size: 20 }));
      await anvilClient.mine({ blocks: 1, interval: 1 });
      await anvilClient.waitForTransactionReceipt({
        hash: await anvilClient.writeContract({
          address: plugin,
          abi: exaPluginAbi,
          functionName: "grantRole",
          args: [keccak256(toHex("KEEPER_ROLE")), owner.account.address],
          account: null,
        }),
      });
      const third = await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: owner.account.address,
          abi: multicall3Abi,
          functionName: "aggregate3",
          gas: 6_666_666n,
          authorizationList: [
            await owner.signAuthorization({ contractAddress: await keeperContract(plugin), executor: "self" }),
          ],
          args: [
            [
              {
                target: withdrawer,
                allowFailure: false,
                callData: encodeFunctionData({ abi: legacyAbi, functionName: "withdraw" }),
              },
              {
                target: withdrawer,
                allowFailure: false,
                callData: encodeFunctionData({
                  abi: upgradeableModularAccountAbi,
                  functionName: "execute",
                  args: [
                    withdrawer,
                    0n,
                    encodeFunctionData({
                      abi: legacyAbi,
                      functionName: "propose",
                      args: [marketWETHAddress, parseEther("0.01"), padHex("0x423", { size: 20 })],
                    }),
                  ],
                }),
              },
            ],
          ],
        }),
      });
      const [withdrawn] = parseEventLogs({ abi: marketAbi, eventName: "Withdraw", logs: third.logs });
      const [proposed] = parseEventLogs({ abi: legacyAbi, eventName: "Proposed", logs: third.logs });
      assert.ok(withdrawn && proposed, "expected the withdraw and the proposal");
      expect(proposed.logIndex).toBeGreaterThan(withdrawn.logIndex);
      const receipts = [first, second, third];
      const withdraws = receipts.flatMap(({ logs }) => parseEventLogs({ abi: marketAbi, eventName: "Withdraw", logs }));
      const timestamps = await Promise.all(
        receipts.map(({ blockNumber }) =>
          anvilClient.getBlock({ blockNumber }).then(({ timestamp }) => new Date(Number(timestamp) * 1000)),
        ),
      );

      await indexed(third.blockNumber);

      const response = await appClient.index.$get(
        { query: { include: "sent" } },
        { headers: { "test-credential-id": owner.account.address } },
      );

      expect(withdraws.map(({ args }) => args.receiver)).toStrictEqual([plugin, plugin, plugin]);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(
        withdraws
          .map(({ blockNumber, transactionIndex, logIndex, transactionHash }, index) => ({
            id: `${chain.id}:${blockNumber}:${transactionIndex}:${logIndex}`,
            type: "sent",
            currency: "WETH",
            amount: 0.01,
            usdAmount: 25,
            receiver: padHex((["0x420", "0x421", "0x422"] as const)[index] ?? "0x", { size: 20 }),
            transactionHash,
            timestamp: timestamps[index]?.toISOString(),
          }))
          .toReversed(),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it.for(["keeper", "keeper contract"] as const)(
      "returns legacy weth withdraws to the proposed receiver when executed by the %s",
      async (executor) => {
        const { returns } = JSON.parse(
          await readFile("node_modules/@exactly/plugin/broadcast/Legacy.s.sol/31337/run-latest.json", "utf8"),
        ) as { returns: { v0Factory: { value: string }; v0Plugin: { value: string } } };
        const plugin = parse(Address, returns.v0Plugin.value);
        const factory = parse(Address, returns.v0Factory.value);
        const legacyAbi = parseAbi([
          "function propose(address market, uint256 amount, address receiver)",
          "function withdraw()",
        ]);
        const owner = createWalletClient({
          chain,
          transport: http(),
          account: privateKeyToAccount(generatePrivateKey()),
        });
        const withdrawer = deriveAddress(factory, { x: padHex(owner.account.address), y: zeroHash });
        await Promise.all([
          anvilClient.setBalance({ address: owner.account.address, value: 10n ** 24n }),
          database.insert(credentials).values({
            id: owner.account.address,
            publicKey: new Uint8Array(),
            account: withdrawer,
            factory,
          }),
        ]);
        await anvilClient.waitForTransactionReceipt({
          hash: await owner.writeContract({
            address: factory,
            abi: exaAccountFactoryAbi,
            functionName: "createAccount",
            args: [0n, [{ x: hexToBigInt(owner.account.address), y: 0n }]],
          }),
        });
        await anvilClient.waitForTransactionReceipt({
          hash: await owner.sendTransaction({ to: wethAddress, value: parseEther("0.05") }),
        });
        await anvilClient.waitForTransactionReceipt({
          hash: await owner.writeContract({
            address: wethAddress,
            abi: erc20Abi,
            functionName: "approve",
            args: [marketWETHAddress, parseEther("0.05")],
          }),
        });
        await anvilClient.waitForTransactionReceipt({
          hash: await owner.writeContract({
            address: marketWETHAddress,
            abi: marketAbi,
            functionName: "deposit",
            gas: 6_666_666n,
            args: [parseEther("0.05"), withdrawer],
          }),
        });
        await anvilClient.waitForTransactionReceipt({
          hash: await owner.writeContract({
            address: withdrawer,
            abi: upgradeableModularAccountAbi,
            functionName: "execute",
            gas: 6_666_666n,
            args: [
              withdrawer,
              0n,
              encodeFunctionData({
                abi: legacyAbi,
                functionName: "propose",
                args: [marketWETHAddress, parseEther("0.01"), padHex("0x420", { size: 20 })],
              }),
            ],
          }),
        });
        await anvilClient.mine({ blocks: 1, interval: 1 });
        const data = encodeFunctionData({ abi: legacyAbi, functionName: "withdraw" });
        const receipt = await anvilClient.waitForTransactionReceipt({
          hash:
            executor === "keeper"
              ? await walletClient.sendTransaction({ to: withdrawer, gas: 6_666_666n, data })
              : await walletClient.writeContract({
                  address: await keeperContract(plugin),
                  abi: multicall3Abi,
                  functionName: "aggregate3",
                  gas: 6_666_666n,
                  args: [[{ target: withdrawer, allowFailure: false, callData: data }]],
                }),
        });
        const withdraws = parseEventLogs({ abi: marketAbi, eventName: "Withdraw", logs: receipt.logs });
        const { timestamp } = await anvilClient.getBlock({ blockNumber: receipt.blockNumber });

        await indexed(receipt.blockNumber);

        const response = await appClient.index.$get(
          { query: { include: "sent" } },
          { headers: { "test-credential-id": owner.account.address } },
        );

        expect(withdraws.map(({ args }) => args.receiver)).toStrictEqual([plugin]);
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual(
          withdraws.map(({ blockNumber, transactionIndex, logIndex, transactionHash }) => ({
            id: `${chain.id}:${blockNumber}:${transactionIndex}:${logIndex}`,
            type: "sent",
            currency: "WETH",
            amount: 0.01,
            usdAmount: 25,
            receiver: padHex("0x420", { size: 20 }),
            transactionHash,
            timestamp: new Date(Number(timestamp) * 1000).toISOString(),
          })),
        );
        expect(captureException).not.toHaveBeenCalled();
      },
    );

    it("skips legacy weth proposals made after the withdraw in the same block", async () => {
      const { returns } = JSON.parse(
        await readFile("node_modules/@exactly/plugin/broadcast/Legacy.s.sol/31337/run-latest.json", "utf8"),
      ) as { returns: { v0Factory: { value: string }; v0Plugin: { value: string } } };
      const plugin = parse(Address, returns.v0Plugin.value);
      const factory = parse(Address, returns.v0Factory.value);
      const legacyAbi = parseAbi([
        "function propose(address market, uint256 amount, address receiver)",
        "function withdraw()",
      ]);
      const keeper = await keeperContract(plugin);
      const withdrawer = deriveAddress(factory, { x: padHex(keeper), y: zeroHash });
      const depositor = createWalletClient({
        chain,
        transport: http(),
        account: privateKeyToAccount(generatePrivateKey()),
      });
      const credential = privateKeyToAddress(generatePrivateKey());
      await Promise.all([
        anvilClient.setBalance({ address: depositor.account.address, value: 10n ** 24n }),
        database.insert(credentials).values({
          id: credential,
          publicKey: new Uint8Array(),
          account: withdrawer,
          factory,
        }),
      ]);
      await anvilClient.waitForTransactionReceipt({
        hash: await depositor.writeContract({
          address: factory,
          abi: exaAccountFactoryAbi,
          functionName: "createAccount",
          args: [0n, [{ x: hexToBigInt(keeper), y: 0n }]],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await depositor.sendTransaction({ to: wethAddress, value: parseEther("0.05") }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await depositor.writeContract({
          address: wethAddress,
          abi: erc20Abi,
          functionName: "approve",
          args: [marketWETHAddress, parseEther("0.05")],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await depositor.writeContract({
          address: marketWETHAddress,
          abi: marketAbi,
          functionName: "deposit",
          gas: 6_666_666n,
          args: [parseEther("0.05"), withdrawer],
        }),
      });
      function propose(receiver: Hex) {
        return {
          target: withdrawer,
          allowFailure: false,
          callData: encodeFunctionData({
            abi: upgradeableModularAccountAbi,
            functionName: "execute",
            args: [
              withdrawer,
              0n,
              encodeFunctionData({
                abi: legacyAbi,
                functionName: "propose",
                args: [marketWETHAddress, parseEther("0.01"), receiver],
              }),
            ],
          }),
        };
      }
      const proposed = await anvilClient.waitForTransactionReceipt({
        hash: await walletClient.writeContract({
          address: keeper,
          abi: multicall3Abi,
          functionName: "aggregate3",
          gas: 6_666_666n,
          args: [[propose(padHex("0x420", { size: 20 }))]],
        }),
      });
      await anvilClient.mine({ blocks: 1, interval: 1 });
      const receipt = await anvilClient.waitForTransactionReceipt({
        hash: await walletClient.writeContract({
          address: keeper,
          abi: multicall3Abi,
          functionName: "aggregate3",
          gas: 6_666_666n,
          args: [
            [
              {
                target: withdrawer,
                allowFailure: false,
                callData: encodeFunctionData({ abi: legacyAbi, functionName: "withdraw" }),
              },
              propose(padHex("0x421", { size: 20 })),
            ],
          ],
        }),
      });
      const withdraws = parseEventLogs({ abi: marketAbi, eventName: "Withdraw", logs: receipt.logs });
      const { timestamp } = await anvilClient.getBlock({ blockNumber: receipt.blockNumber });

      await indexed(receipt.blockNumber);

      const response = await appClient.index.$get(
        { query: { include: "sent" } },
        { headers: { "test-credential-id": credential } },
      );

      expect(proposed.status).toBe("success");
      expect(receipt.status).toBe("success");
      expect(withdraws.map(({ args }) => args.receiver)).toStrictEqual([plugin]);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(
        withdraws.map(({ blockNumber, transactionIndex, logIndex, transactionHash }) => ({
          id: `${chain.id}:${blockNumber}:${transactionIndex}:${logIndex}`,
          type: "sent",
          currency: "WETH",
          amount: 0.01,
          usdAmount: 25,
          receiver: padHex("0x420", { size: 20 }),
          transactionHash,
          timestamp: new Date(Number(timestamp) * 1000).toISOString(),
        })),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns withdraws to plugins that are not exa plugins", async () => {
      assert.ok(mockPluginAddress, "expected the mock plugin");
      const owner = createWalletClient({
        chain,
        transport: http(),
        account: privateKeyToAccount(generatePrivateKey()),
      });
      const holder = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.account.address), y: zeroHash });
      const keeper = wallet(privateKeyToAccount(padHex("0x69")));
      await Promise.all([
        anvilClient.setBalance({ address: owner.account.address, value: 10n ** 24n }),
        database.insert(credentials).values({
          id: owner.account.address,
          publicKey: new Uint8Array(),
          account: holder,
          factory: exaAccountFactoryAddress,
        }),
      ]);
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: exaAccountFactoryAddress,
          abi: exaAccountFactoryAbi,
          functionName: "createAccount",
          args: [0n, [{ x: hexToBigInt(owner.account.address), y: 0n }]],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: usdcAddress,
          abi: parseAbi(["function mint(address, uint256)"]),
          functionName: "mint",
          args: [owner.account.address, 2_000_000n],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: usdcAddress,
          abi: erc20Abi,
          functionName: "approve",
          args: [marketUSDCAddress, 2_000_000n],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: marketUSDCAddress,
          abi: marketAbi,
          functionName: "deposit",
          gas: 1_000_000n,
          args: [2_000_000n, holder],
        }),
      });
      const manifest = await anvilClient.readContract({
        address: mockPluginAddress,
        abi: exaPluginAbi,
        functionName: "pluginManifest",
      });
      const proposed = await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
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
                        manifest,
                      ]),
                    ),
                    "0x",
                    [],
                  ],
                }),
              },
              {
                target: holder,
                value: 0n,
                data: encodeFunctionData({
                  abi: exaPluginAbi,
                  functionName: "propose",
                  args: [
                    marketUSDCAddress,
                    1_000_000n,
                    ProposalType.Withdraw,
                    encodeAbiParameters([{ type: "address" }], [mockPluginAddress]),
                  ],
                }),
              },
            ],
          ],
        }),
      });
      expect(proposed.status).toBe("success");
      await anvilClient.mine({ blocks: 1, interval: proposalManager.delay[anvil.id] });
      const executed = await keeper.exaSend(
        { name: "execute proposal", op: "exa.execute" },
        { address: holder, abi: exaPluginAbi, functionName: "executeProposal", args: [0n] },
      );
      assert.ok(executed);
      await indexed(executed.blockNumber);

      const response = await appClient.index.$get(
        { query: { include: "sent" } },
        { headers: { "test-credential-id": owner.account.address } },
      );

      const [withdraw] = parseEventLogs({ abi: marketAbi, eventName: "Withdraw", logs: executed.logs });
      assert.ok(withdraw, "expected the withdraw");
      const { timestamp } = await anvilClient.getBlock({ blockNumber: executed.blockNumber });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual([
        {
          id: `${chain.id}:${withdraw.blockNumber}:${withdraw.transactionIndex}:${withdraw.logIndex}`,
          type: "sent",
          currency: "USDC",
          amount: 1,
          usdAmount: 1,
          receiver: mockPluginAddress,
          transactionHash: executed.transactionHash,
          timestamp: new Date(Number(timestamp) * 1000).toISOString(),
        },
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("omits weth collected by the plugin", async () => {
      const owner = createWalletClient({
        chain,
        transport: http(),
        account: privateKeyToAccount(generatePrivateKey()),
      });
      const collected = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.account.address), y: zeroHash });
      await Promise.all([
        anvilClient.setBalance({ address: owner.account.address, value: 10n ** 24n }),
        database.insert(credentials).values({
          id: owner.account.address,
          publicKey: new Uint8Array(),
          account: collected,
          factory: exaAccountFactoryAddress,
        }),
      ]);
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: exaAccountFactoryAddress,
          abi: exaAccountFactoryAbi,
          functionName: "createAccount",
          args: [0n, [{ x: hexToBigInt(owner.account.address), y: 0n }]],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.sendTransaction({ to: wethAddress, value: parseEther("0.05") }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: wethAddress,
          abi: erc20Abi,
          functionName: "approve",
          args: [marketWETHAddress, parseEther("0.05")],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: marketWETHAddress,
          abi: marketAbi,
          functionName: "deposit",
          gas: 6_666_666n,
          args: [parseEther("0.05"), collected],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: collected,
          abi: upgradeableModularAccountAbi,
          functionName: "execute",
          gas: 6_666_666n,
          args: [
            collected,
            0n,
            encodeFunctionData({
              abi: exaPluginAbi,
              functionName: "propose",
              args: [
                marketWETHAddress,
                parseEther("0.01"),
                ProposalType.Withdraw,
                encodeAbiParameters([{ type: "address" }], [padHex("0x420", { size: 20 })]),
              ],
            }),
          ],
        }),
      });
      const amount = 10_000_000n;
      const maxAmountIn = await anvilClient.readContract({
        address: swapperAddress,
        abi: mockSwapperAbi,
        functionName: "getAmountIn",
        args: [wethAddress, amount, usdcAddress],
      });
      const { timestamp } = await anvilClient.getBlock();
      const receipt = await wallet(privateKeyToAccount(padHex("0x69"))).exaSend(
        { name: "collect collateral", op: "exa.collect" },
        {
          address: collected,
          abi: exaPluginAbi,
          functionName: "collectCollateral",
          args: [
            amount,
            marketWETHAddress,
            maxAmountIn,
            timestamp,
            encodeFunctionData({
              abi: mockSwapperAbi,
              functionName: "swapExactAmountOut",
              args: [wethAddress, maxAmountIn, usdcAddress, amount, exaPluginAddress],
            }),
            await signIssuerOp(
              { account: collected, amount, timestamp: Number(timestamp) },
              privateKeyToAccount(padHex("0x420")),
            ),
          ],
        },
      );
      assert.ok(receipt);
      await indexed(receipt.blockNumber);

      const response = await appClient.index.$get(
        { query: { include: "sent" } },
        { headers: { "test-credential-id": owner.account.address } },
      );

      expect(
        parseEventLogs({ abi: marketAbi, eventName: "Withdraw", logs: receipt.logs }).map(({ args }) => args),
      ).toStrictEqual([
        {
          caller: collected,
          receiver: exaPluginAddress,
          owner: collected,
          assets: maxAmountIn,
          shares: expect.any(BigInt) as bigint,
        },
      ]);
      expect(
        parseEventLogs({ abi: proposalManagerAbi, eventName: "ProposalNonceSet", logs: receipt.logs }),
      ).toStrictEqual([]);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual([]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns loans", async () => {
      const [borrow] = await anvilClient.getContractEvents({
        abi: marketAbi,
        eventName: "BorrowAtMaturity",
        address: marketUSDCAddress,
        args: { borrower: account, receiver: privateKeyToAddress(padHex("0xb0b")) },
        toBlock: "latest",
        fromBlock: 0n,
        strict: true,
      });
      assert.ok(borrow, "expected a loan");
      const { timestamp } = await anvilClient.getBlock({ blockNumber: borrow.blockNumber });

      const response = await appClient.index.$get(
        { query: { include: "loan" } },
        { headers: { "test-credential-id": "bob" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual([
        {
          id: `${chain.id}:${borrow.blockNumber}:${borrow.transactionIndex}:${borrow.logIndex}`,
          type: "loan",
          currency: "USDC",
          amount: 50,
          usdAmount: 50,
          fee: Number(borrow.args.fee) / 1e6,
          maturity: Number(borrow.args.maturity),
          rate: Number(fixedRate(borrow.args.maturity, borrow.args.assets, borrow.args.fee, timestamp)) / 1e18,
          receiver: privateKeyToAddress(padHex("0xb0b")),
          transactionHash: borrow.transactionHash,
          timestamp: new Date(Number(timestamp) * 1000).toISOString(),
        },
      ]);
    });

    it("returns rollovers", async () => {
      const borrows = await anvilClient
        .getContractEvents({
          abi: marketAbi,
          eventName: "BorrowAtMaturity",
          address: marketUSDCAddress,
          args: { borrower: account },
          toBlock: "latest",
          fromBlock: 0n,
          strict: true,
        })
        .then((logs) => logs.filter(({ args }) => args.caller === debtManagerAddress));
      const repays = await anvilClient
        .getContractEvents({
          abi: marketAbi,
          eventName: "RepayAtMaturity",
          address: marketUSDCAddress,
          args: { borrower: account },
          toBlock: "latest",
          fromBlock: 0n,
          strict: true,
        })
        .then((logs) => logs.filter(({ args }) => args.caller === debtManagerAddress));
      expect(repays).toHaveLength(2);
      expect(borrows).toHaveLength(2);
      expect(new Set([...repays, ...borrows].map(({ transactionHash }) => transactionHash)).size).toBe(1);
      const { timestamp } = await anvilClient.getBlock({ blockHash: repays[0]?.blockHash });

      const response = await appClient.index.$get(
        { query: { include: "rollover" } },
        { headers: { "test-credential-id": "bob" } },
      );

      expect(response.status).toBe(200);
      const ids = repays.map((repay) => `${chain.id}:${repay.blockNumber}:${repay.transactionIndex}:${repay.logIndex}`);
      const json = (await response.json()) as { id: string; type: string }[];
      expect(
        json.filter(({ id }) => ids.includes(id)).toSorted((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id)),
      ).toStrictEqual(
        repays.map((repay, index) => {
          const borrow = borrows[index];
          assert.ok(borrow, "expected a rollover borrow");
          assert.ok(repay.logIndex < borrow.logIndex, "expected borrow after repay");
          return {
            id: ids[index],
            type: "rollover",
            currency: "USDC",
            amount: Number(repay.args.assets) / 1e6,
            usdAmount: Number(repay.args.assets) / 1e6,
            positionAmount: Number(repay.args.positionAssets) / 1e6,
            maturity: Number(repay.args.maturity),
            borrow: {
              amount: Number(borrow.args.assets + borrow.args.fee) / 1e6,
              fee: Number(borrow.args.fee) / 1e6,
              maturity: Number(borrow.args.maturity),
              rate: Number(fixedRate(borrow.args.maturity, borrow.args.assets, borrow.args.fee, timestamp)) / 1e18,
            },
            transactionHash: repay.transactionHash,
            timestamp: new Date(Number(timestamp) * 1000).toISOString(),
          };
        }),
      );
    });

    it("returns rollovers of the requested maturity only", async () => {
      const [repays, borrows] = await Promise.all(
        (["RepayAtMaturity", "BorrowAtMaturity"] as const).map((eventName) =>
          anvilClient
            .getContractEvents({
              abi: marketAbi,
              eventName,
              address: marketUSDCAddress,
              args: { borrower: account },
              toBlock: "latest",
              fromBlock: 0n,
              strict: true,
            })
            .then((logs) => logs.filter(({ args }) => args.caller === debtManagerAddress)),
        ),
      );
      const [source, ...others] = new Set(repays?.map(({ args }) => args.maturity));
      const target = borrows?.find(({ args }) => args.maturity !== source)?.args.maturity;
      assert.ok(repays && source !== undefined && target !== undefined, "expected rollovers between maturities");
      const list = async (maturity: bigint) => {
        const response = await appClient.index.$get(
          { query: { include: "rollover", maturity: String(maturity) } },
          { headers: { "test-credential-id": "bob" } },
        );
        expect(response.status).toBe(200);
        return ((await response.json()) as { id: string; type: string }[]).filter(({ type }) => type === "rollover");
      };

      expect(others).toStrictEqual([]);
      await expect(list(source)).resolves.toStrictEqual(
        repays.toReversed().map(
          (repay) =>
            expect.objectContaining({
              id: `${chain.id}:${repay.blockNumber}:${repay.transactionIndex}:${repay.logIndex}`,
            }) as unknown,
        ),
      );
      await expect(list(target)).resolves.toStrictEqual([]);
    });

    it("moves rollover repays out of repays", async () => {
      const response = await appClient.index.$get(
        { query: { include: ["rollover", "repay"] } },
        { headers: { "test-credential-id": "bob" } },
      );

      expect(response.status).toBe(200);
      const json = (await response.json()) as { type: string }[];
      expect(json.filter(({ type }) => type === "repay")).toHaveLength(2);
      expect(json.filter(({ type }) => type === "rollover")).toHaveLength(2);
    });

    it("keeps rollover repays as repays by default", async () => {
      const response = await appClient.index.$get(
        { query: { include: "repay" } },
        { headers: { "test-credential-id": "bob" } },
      );

      expect(response.status).toBe(200);
      const json = (await response.json()) as { type: string }[];
      expect(json.filter(({ type }) => type === "repay")).toHaveLength(4);
    });

    it("keeps rollover repays on statements", { concurrent: false }, async () => {
      const repay = await anvilClient
        .getContractEvents({
          abi: marketAbi,
          eventName: "RepayAtMaturity",
          address: marketUSDCAddress,
          args: { borrower: account },
          toBlock: "latest",
          fromBlock: 0n,
          strict: true,
        })
        .then((logs) => logs.find(({ args }) => args.caller === debtManagerAddress));
      assert.ok(repay, "expected a rollover repay");
      const id = `${chain.id}:${repay.blockNumber}:${repay.transactionIndex}:${repay.logIndex}`;

      const response = await appClient.index.$get(
        { query: { maturity: String(repay.args.maturity) } },
        { headers: { "test-credential-id": "bob" } },
      );
      const calls = vi.mocked(Statement).mock.calls.length;
      const pdf = await appClient.index.$get(
        { query: { maturity: String(repay.args.maturity), include: ["repay", "rollover"] } },
        { headers: { "test-credential-id": "bob", accept: "application/pdf" } },
      );

      expect(response.status).toBe(200);
      const json = (await response.json()) as { id: string; type: string }[];
      expect(json).toContainEqual(expect.objectContaining({ id, type: "repay" }));
      expect(pdf.status).toBe(200);
      expect(
        vi
          .mocked(Statement)
          .mock.calls.slice(calls)
          .flatMap(([statement]) => statement.payments),
      ).toContainEqual(expect.objectContaining({ id }));
    });

    it("leaves loans out by default", async () => {
      const response = await appClient.index.$get({}, { headers: { "test-credential-id": "bob" } });

      expect(response.status).toBe(200);
      const json = (await response.json()) as { type: string }[];
      expect(json.some(({ type }) => type === "loan")).toBe(false);
    });

    it("returns liquidations", async () => {
      const liquidated = deriveAddress(exaAccountFactoryAddress, {
        x: padHex(privateKeyToAddress(padHex("0x11a"))),
        y: zeroHash,
      });
      await database.insert(credentials).values({
        id: "liquidated",
        publicKey: new Uint8Array(),
        account: liquidated,
        factory: exaAccountFactoryAddress,
      });
      const logs = await anvilClient.getContractEvents({
        abi: marketAbi,
        eventName: "Liquidate",
        args: { borrower: liquidated },
        fromBlock: 0n,
        strict: true,
      });
      expect(logs.length).toBeGreaterThanOrEqual(1);
      const expected = await Promise.all(
        logs.map(async ({ address, args, blockNumber, logIndex, transactionHash, transactionIndex }) => {
          const [{ timestamp }, repaid, seized] = await Promise.all([
            anvilClient.getBlock({ blockNumber }),
            marketMetadata(address, blockNumber),
            marketMetadata(args.seizeMarket, blockNumber),
          ]);
          return {
            id: `${chain.id}:${blockNumber}:${transactionIndex}:${logIndex}`,
            type: "liquidation",
            currency: repaid.symbol,
            amount: Number(args.assets) / 10 ** repaid.decimals,
            usdAmount: Number((args.assets * repaid.usdPrice) / WAD) / 10 ** repaid.decimals,
            seize: {
              currency: seized.symbol,
              amount: Number(args.seizedAssets) / 10 ** seized.decimals,
              usdAmount: Number((args.seizedAssets * seized.usdPrice) / WAD) / 10 ** seized.decimals,
            },
            transactionHash,
            timestamp: new Date(Number(timestamp) * 1000).toISOString(),
          };
        }),
      );

      const response = await appClient.index.$get(
        { query: { include: "liquidation" } },
        { headers: { "test-credential-id": "liquidated" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(expected.toReversed());
    });

    it("returns bridges to and from other networks", async () => {
      const anvil2Client = createPublicClient({ chain: chains[1], transport: http() });
      const sources = await Promise.all(
        [anvilClient, anvil2Client].map(async (client) => ({
          client,
          chainId: await client.getChainId(),
          logs: await client.getContractEvents({
            address: swapperAddress,
            abi: mockSwapperAbi,
            eventName: "LiFiTransferStarted",
            fromBlock: 0n,
            strict: true,
          }),
        })),
      );
      const started = await Promise.all(
        sources.flatMap(({ client, chainId, logs }) =>
          logs.map(async (log) => ({
            client,
            chainId,
            log,
            transaction: await client.getTransaction({ hash: log.transactionHash }),
          })),
        ),
      );
      const bridged = started.filter(
        ({
          chainId,
          log: {
            args: { bridgeData },
          },
          transaction: { to },
        }) =>
          chainId === chain.id
            ? to !== null && isAddressEqual(to, account)
            : bridgeData.receiver === account && bridgeData.destinationChainId === BigInt(chain.id),
      );
      expect(bridged.map(({ chainId }) => chainId)).toStrictEqual([chain.id, chains[1]?.id]);
      const collator = new Intl.Collator(undefined, { numeric: true });
      const expected = await Promise.all(
        bridged.map(
          async ({
            client,
            chainId,
            log: {
              args: { bridgeData },
              blockNumber,
              logIndex,
              transactionHash,
              transactionIndex,
            },
            transaction: { to },
          }) => {
            const [{ timestamp }, token, usdPrice] = await Promise.all([
              client.getBlock({ blockNumber }),
              metadata(bridgeData.sendingAssetId, client),
              assetPrice(bridgeData.sendingAssetId, blockNumber, client),
            ]);
            return {
              id: `${chainId}:${blockNumber}:${transactionIndex}:${logIndex}`,
              type: "bridge",
              currency: token.symbol,
              amount: Number(bridgeData.minAmount) / 10 ** token.decimals,
              usdAmount: Number((bridgeData.minAmount * usdPrice) / WAD) / 10 ** token.decimals,
              bridge: bridgeData.bridge,
              ...(to !== null && isAddressEqual(to, account) && { sender: getAddress(account) }),
              receiver: bridgeData.receiver,
              sourceChainId: chainId,
              destinationChainId: Number(bridgeData.destinationChainId),
              transactionHash,
              timestamp: new Date(Number(timestamp) * 1000).toISOString(),
            };
          },
        ),
      );

      const response = await appClient.index.$get(
        { query: { include: "bridge" } },
        { headers: { "test-credential-id": "bob" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(
        expected.toSorted((a, b) => b.timestamp.localeCompare(a.timestamp) || collator.compare(b.id, a.id)),
      );
    });

    it("leaves unpriced sends to other networks without usd amount", () => {
      const bridge = parse(BridgeActivity, {
        block: 1n,
        timestamp: 0n,
        hash: zeroHash,
        transactionIndex: 0,
        logIndex: 0,
        chainId: 1,
        assets: 10n ** 18n,
        token: { symbol: "TOKEN", decimals: 18 },
        usdPrice: null,
        bridge: "mock",
        receiver: account,
        destinationChainId: 1n,
      });

      expect(bridge.amount).toBe(1);
      expect(bridge.usdAmount).toBeUndefined();
    });

    it("encodes receivers of sends to non-evm networks", () => {
      expect(
        nonEVMSend(1_151_111_081_099_710n, "0x2a245594f2480f462fca1ac76a44a3575a4d662d357f3334389333176cb1e95b"),
      ).toBe("3qWFwPpshaKPS5rrhmdX49FGByi3wVQFjbNYfSnJJkdG");
      expect(nonEVMSend(1_151_111_081_099_710n, padHex("0x01", { size: 32 }))).toBe(`${"1".repeat(31)}2`);
      expect(nonEVMSend(1_151_111_081_099_710n, zeroHash)).toBe("1".repeat(32));
      expect(nonEVMSend(20_000_000_000_001n, toHex("bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq"))).toBe(
        "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq", // cspell:ignore qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq
      );
      expect(nonEVMSend(9_270_000_000_000_000n, keccak256(toHex("sui")))).toBe(keccak256(toHex("sui")));
    });

    it("returns swaps", async () => {
      const logs = await anvilClient
        .getContractEvents({
          address: swapperAddress,
          abi: mockSwapperAbi,
          eventName: "LiFiGenericSwapCompleted",
          fromBlock: 0n,
          strict: true,
        })
        .then((all) => all.filter(({ args }) => args.receiver === account));
      expect(logs.length).toBeGreaterThanOrEqual(2);
      const expected = await Promise.all(
        logs.map(async ({ args, blockNumber, logIndex, transactionHash, transactionIndex }) => {
          const [{ timestamp }, from, to, toUsdPrice] = await Promise.all([
            anvilClient.getBlock({ blockNumber }),
            metadata(args.fromAssetId),
            metadata(args.toAssetId),
            assetPrice(args.toAssetId, blockNumber),
          ]);
          return {
            id: `${chain.id}:${blockNumber}:${transactionIndex}:${logIndex}`,
            type: "swap",
            currency: to.symbol,
            amount: Number(args.toAmount) / 10 ** to.decimals,
            usdAmount: Number((args.toAmount * toUsdPrice) / WAD) / 10 ** to.decimals,
            from: { currency: from.symbol, amount: Number(args.fromAmount) / 10 ** from.decimals },
            transactionHash,
            timestamp: new Date(Number(timestamp) * 1000).toISOString(),
          };
        }),
      );

      const response = await appClient.index.$get(
        { query: { include: "swap" } },
        { headers: { "test-credential-id": "bob" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(expected.toReversed());
    });

    it("prices swaps by the input asset when the output has no market", () => {
      const swap = parse(SwapActivity, {
        block: 1n,
        timestamp: 0n,
        hash: zeroHash,
        transactionIndex: 0,
        logIndex: 0,
        from: { symbol: "USDC", decimals: 6 },
        to: { symbol: "TOKEN", decimals: 18 },
        fromAmount: 2_000_000n,
        toAmount: 10n ** 18n,
        fromUsdPrice: WAD,
        toUsdPrice: null,
      });

      expect(swap.amount).toBe(1);
      expect(swap.usdAmount).toBe(2);
      expect(swap.from).toStrictEqual({ currency: "USDC", amount: 2 });
    });

    it("leaves unpriced swaps without usd amount", () => {
      const swap = parse(SwapActivity, {
        block: 1n,
        timestamp: 0n,
        hash: zeroHash,
        transactionIndex: 0,
        logIndex: 0,
        from: { symbol: "TOKEN", decimals: 18 },
        to: { symbol: "OTHER", decimals: 18 },
        fromAmount: 10n ** 18n,
        toAmount: 10n ** 18n,
        fromUsdPrice: null,
        toUsdPrice: null,
      });

      expect(swap.usdAmount).toBeUndefined();
    });
  });

  describe("offramp", { concurrent: false }, () => {
    const owner = createWalletClient({ chain, transport: http(), account: privateKeyToAccount(generatePrivateKey()) });
    const cashier = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.account.address), y: zeroHash });
    const address = padHex("0x0ff", { size: 20 });
    const other = padHex("0x0fe", { size: 20 });
    const sends: { amount: number; id: string; receiver: Hex; timestamp: string; transactionHash: Hex }[] = [];
    function record(index: number, id: string, payload: object) {
      return database.insert(transactions).values({
        id,
        credentialId: owner.account.address,
        hashes: [sends[index]?.transactionHash ?? zeroHash],
        payload: { type: "offramp", provider: "manteca", currency: "ARS", ...payload },
      });
    }
    function plain(index: number) {
      const send = sends[index];
      return { ...send, type: "sent", currency: "USDC", usdAmount: send?.amount };
    }
    async function list() {
      const response = await appClient.index.$get(
        { query: { include: "sent" } },
        { headers: { "test-credential-id": owner.account.address } },
      );
      expect(response.status).toBe(200);
      return response.json();
    }

    beforeAll(async () => {
      const keeper = wallet(privateKeyToAccount(padHex("0x69")));
      const lender = createWalletClient({
        chain,
        transport: http(),
        account: privateKeyToAccount(generatePrivateKey()),
      });
      await Promise.all([
        anvilClient.setBalance({ address: owner.account.address, value: 10n ** 24n }),
        anvilClient.setBalance({ address: lender.account.address, value: 10n ** 24n }),
        database.insert(credentials).values({
          id: owner.account.address,
          publicKey: new Uint8Array(),
          account: cashier,
          factory: exaAccountFactoryAddress,
        }),
      ]);
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: exaAccountFactoryAddress,
          abi: exaAccountFactoryAbi,
          functionName: "createAccount",
          args: [0n, [{ x: hexToBigInt(owner.account.address), y: 0n }]],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await lender.writeContract({
          address: usdcAddress,
          abi: parseAbi(["function mint(address, uint256)"]),
          functionName: "mint",
          args: [lender.account.address, 10_000_000n],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await lender.writeContract({
          address: usdcAddress,
          abi: erc20Abi,
          functionName: "approve",
          args: [marketUSDCAddress, 10_000_000n],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await lender.writeContract({
          address: marketUSDCAddress,
          abi: marketAbi,
          functionName: "deposit",
          args: [10_000_000n, cashier],
          gas: 1_000_000n,
        }),
      });
      for (const [nonce, [amount, receiver]] of [
        [1_000_000n, address],
        [2_000_000n, address],
        [3_000_000n, other],
      ].entries()) {
        const proposal = await anvilClient.waitForTransactionReceipt({
          hash: await owner.writeContract({
            address: cashier,
            abi: upgradeableModularAccountAbi,
            functionName: "executeBatch",
            gas: 1_000_000n,
            args: [
              [
                {
                  target: cashier,
                  value: 0n,
                  data: encodeFunctionData({
                    abi: exaPluginAbi,
                    functionName: "propose",
                    args: [
                      marketUSDCAddress,
                      amount as bigint,
                      ProposalType.Withdraw,
                      encodeAbiParameters([{ type: "address" }], [receiver as Hex]),
                    ],
                  }),
                },
              ],
            ],
          }),
        });
        assert.equal(proposal.status, "success");
        await anvilClient.mine({ blocks: 1, interval: proposalManager.delay[anvil.id] });
        const receipt = await keeper.exaSend(
          { name: "execute proposal", op: "exa.execute" },
          { address: cashier, abi: exaPluginAbi, functionName: "executeProposal", args: [BigInt(nonce)] },
        );
        const [withdraw] = parseEventLogs({ abi: marketAbi, eventName: "Withdraw", logs: receipt?.logs ?? [] });
        assert.ok(withdraw);
        const { timestamp } = await anvilClient.getBlock({ blockNumber: withdraw.blockNumber });
        sends.push({
          id: `${chain.id}:${withdraw.blockNumber}:${withdraw.transactionIndex}:${withdraw.logIndex}`,
          amount: Number(amount) / 1e6,
          receiver: receiver as Hex,
          timestamp: new Date(Number(timestamp) * 1000).toISOString(),
          transactionHash: withdraw.transactionHash,
        });
      }
      await indexed(await anvilClient.getBlockNumber({ cacheTime: 0 }));
    });

    afterEach(() => database.delete(transactions).where(eq(transactions.credentialId, owner.account.address)));

    it("returns the cash-out recorded for each withdraw", async () => {
      await Promise.all([
        record(0, "offramp-completed", {
          status: "COMPLETED",
          amount: 1394.48,
          quote: 1394.48,
          destination: "2850590940090418135201",
          raw: { withdraw: { id: "withdraw123", numberId: "100022740", nationalId: "0000253100000000123456" } },
        }),
        record(1, "offramp-cancelled", { status: "CANCELLED", quote: 1394.48 }),
      ]);

      await expect(list()).resolves.toStrictEqual([
        plain(2),
        { ...plain(1), offramp: { provider: "manteca", status: "CANCELLED", currency: "ARS", quote: 1394.48 } },
        {
          ...plain(0),
          offramp: {
            provider: "manteca",
            status: "COMPLETED",
            currency: "ARS",
            amount: 1394.48,
            quote: 1394.48,
            destination: "2850590940090418135201",
            transfer: "0000253100000000123456",
          },
        },
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns a bridge cash-out", async () => {
      await record(0, "offramp-bridge", { provider: "bridge", status: "COMPLETED", currency: "USD", amount: 0.99 });

      await expect(list()).resolves.toStrictEqual([
        plain(2),
        plain(1),
        { ...plain(0), offramp: { provider: "bridge", status: "COMPLETED", currency: "USD", amount: 0.99 } },
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns a cash-out that is still running", async () => {
      await record(0, "offramp-active", { status: "ACTIVE" });

      await expect(list()).resolves.toStrictEqual([
        plain(2),
        plain(1),
        { ...plain(0), offramp: { provider: "manteca", status: "ACTIVE", currency: "ARS" } },
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns the key and recipient of a running offramp", async () => {
      await record(0, "offramp-active", {
        status: "ACTIVE",
        to: "juan.perez.mp",
        raw: {
          destination: {
            exchange: "ARGENTINA",
            asset: "ARS",
            destination: "juan.perez.mp",
            recipientName: "PEREZ JUAN CARLOS",
            recipientLegalId: "20*******89",
          },
        },
      });

      await expect(list()).resolves.toStrictEqual([
        plain(2),
        plain(1),
        {
          ...plain(0),
          offramp: {
            provider: "manteca",
            status: "ACTIVE",
            currency: "ARS",
            to: "juan.perez.mp",
            recipient: { name: "PEREZ JUAN CARLOS", legalId: "20*******89" },
          },
        },
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["no legal id", { recipientName: "PEREZ JUAN CARLOS" }],
      ["no name", { recipientLegalId: "20*******89" }],
    ])("leaves the recipient out of an offramp with %s", async (_, recipient) => {
      await record(0, "offramp-active", {
        status: "ACTIVE",
        to: "juan.perez.mp",
        raw: { destination: { exchange: "ARGENTINA", asset: "ARS", destination: "juan.perez.mp", ...recipient } },
      });

      await expect(list()).resolves.toStrictEqual([
        plain(2),
        plain(1),
        { ...plain(0), offramp: { provider: "manteca", status: "ACTIVE", currency: "ARS", to: "juan.perez.mp" } },
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["running", { status: "ACTIVE" }, { status: "ACTIVE" }],
      ["rejected", { status: "CANCELLED", rejected: "unowned" }, { status: "CANCELLED" }],
    ])("returns the receipt of a %s offramp as the quote and the block hook store it", async (_, stored, shown) => {
      await database.insert(transactions).values({
        id: "offramp-stored",
        credentialId: owner.account.address,
        hashes: [sends[0]?.transactionHash ?? zeroHash],
        payload: {
          type: "offramp",
          currency: "ARS",
          usdc: "1.00",
          to: "juan.perez.mp",
          price: "1394.48",
          priceCode: "price-code",
          priceExpireAt: "2026-12-22T20:00:00.000Z",
          attempt: "0b6f3d2e-6c1d-4f4e-9a57-3f1e0f6f8c11",
          raw: {
            destination: {
              exchange: "ARGENTINA",
              asset: "ARS",
              destination: "juan.perez.mp",
              recipientName: "PEREZ JUAN CARLOS",
              recipientLegalId: "20*******89",
            },
          },
          provider: "manteca",
          operation: zeroHash,
          assets: "1000000",
          quote: 1394.48,
          ...stored,
        },
      });

      await expect(list()).resolves.toStrictEqual([
        plain(2),
        plain(1),
        {
          ...plain(0),
          offramp: {
            provider: "manteca",
            currency: "ARS",
            quote: 1394.48,
            to: "juan.perez.mp",
            id: "0b6f3d2e-6c1d-4f4e-9a57-3f1e0f6f8c11",
            recipient: { name: "PEREZ JUAN CARLOS", legalId: "20*******89" },
            ...shown,
          },
        },
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns the currency of a brl cash-out", async () => {
      await record(0, "offramp-active", { status: "COMPLETED", currency: "BRL", amount: 10.52, quote: 5.26 });

      await expect(list()).resolves.toStrictEqual([
        plain(2),
        plain(1),
        {
          ...plain(0),
          offramp: { provider: "manteca", status: "COMPLETED", currency: "BRL", amount: 10.52, quote: 5.26 },
        },
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("keeps the cash-out of another user off the withdraw", async () => {
      const stranger = padHex("0x5717", { size: 20 });
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.credentialId, stranger));
        await database.delete(credentials).where(eq(credentials.id, stranger));
      });
      await database.insert(credentials).values({
        id: stranger,
        publicKey: new Uint8Array(),
        account: stranger,
        factory: exaAccountFactoryAddress,
      });
      await database.insert(transactions).values({
        id: "offramp-stranger",
        credentialId: stranger,
        hashes: [sends[0]?.transactionHash ?? zeroHash],
        payload: { type: "offramp", provider: "manteca", status: "COMPLETED", currency: "ARS", amount: 1 },
      });

      await expect(list()).resolves.toStrictEqual([plain(2), plain(1), plain(0)]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("keeps the cash-outs out of the pay items", async () => {
      await record(0, "offramp-completed", { status: "COMPLETED" });

      const response = await appClient.index.$get(
        { query: { include: ["pay", "sent"] } },
        { headers: { "test-credential-id": owner.account.address } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual([
        plain(2),
        plain(1),
        { ...plain(0), offramp: { provider: "manteca", status: "COMPLETED", currency: "ARS" } },
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("reports a withdrawn cash-out it can't read and keeps the plain withdraw", async () => {
      await record(0, "offramp-unreadable", { status: "LOST" });

      await expect(list()).resolves.toStrictEqual([plain(2), plain(1), plain(0)]);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bad offramp transaction"), {
        level: "error",
        contexts: { offramp: { id: "offramp-unreadable", nested: { status: [expect.any(String)] } } },
      });
    });

    it("skips a cash-out quoted but not yet withdrawn", async () => {
      await database.insert(transactions).values({
        id: "offramp-quoted",
        credentialId: owner.account.address,
        hashes: [],
        payload: { type: "offramp", address, at: 1 },
      });

      await expect(list()).resolves.toStrictEqual([plain(2), plain(1), plain(0)]);
      expect(captureException).not.toHaveBeenCalled();
    });
  });

  describe("stablecoin prices", () => {
    it("values off-peg stablecoin sends at one dollar and repays at the market price", async () => {
      const usdt = await publicClient
        .readContract({ address: exaPreviewerAddress, abi: exaPreviewerAbi, functionName: "markets" })
        .then((listed) => listed.find(({ symbol }) => symbol === "USDT0"));
      assert.ok(usdt, "off-peg market not deployed");
      assert.ok(balancerVaultAddress, "balancer vault not deployed");
      expect(usdt.usdPrice).toBe(parseEther("0.98"));
      const owner = createWalletClient({
        chain: anvil,
        transport: http(),
        account: privateKeyToAccount(generatePrivateKey()),
      });
      const holder = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.account.address), y: zeroHash });
      const keeper = wallet(privateKeyToAccount(padHex("0x69")));
      const receiver = padHex("0x98", { size: 20 });
      await Promise.all([
        anvilClient.setBalance({ address: owner.account.address, value: 10n ** 24n }),
        database.insert(credentials).values({
          id: owner.account.address,
          publicKey: new Uint8Array(),
          account: holder,
          factory: exaAccountFactoryAddress,
        }),
      ]);
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: exaAccountFactoryAddress,
          abi: exaAccountFactoryAbi,
          functionName: "createAccount",
          args: [0n, [{ x: hexToBigInt(owner.account.address), y: 0n }]],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: usdt.asset,
          abi: parseAbi(["function mint(address, uint256)"]),
          functionName: "mint",
          args: [holder, 1000n * 10n ** 6n],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: usdt.asset,
          abi: parseAbi(["function mint(address, uint256)"]),
          functionName: "mint",
          args: [balancerVaultAddress, 1000n * 10n ** 6n],
        }),
      });
      await keeper.exaSend(
        { name: "poke", op: "exa.poke" },
        { address: holder, abi: exaPluginAbi, functionName: "poke", args: [usdt.market] },
      );
      const { timestamp } = await anvilClient.getBlock();
      const maturity = timestamp - (timestamp % BigInt(MATURITY_INTERVAL)) + 2n * BigInt(MATURITY_INTERVAL);
      const propose = async (amount: bigint, type: ProposalType, data: Hex) => {
        const receipt = await anvilClient.waitForTransactionReceipt({
          hash: await owner.writeContract({
            address: holder,
            abi: upgradeableModularAccountAbi,
            functionName: "execute",
            gas: 1_000_000n,
            args: [
              holder,
              0n,
              encodeFunctionData({
                abi: exaPluginAbi,
                functionName: "propose",
                args: [usdt.market, amount, type, data],
              }),
            ],
          }),
        });
        expect(receipt.status).toBe("success");
      };
      const execute = async (nonce: bigint) => {
        await anvilClient.mine({ blocks: 1, interval: proposalManager.delay[anvil.id] });
        const receipt = await keeper.exaSend(
          { name: "execute proposal", op: "exa.execute" },
          { address: holder, abi: exaPluginAbi, functionName: "executeProposal", args: [nonce] },
        );
        assert.ok(receipt?.status === "success", "proposal not executed");
        await indexed(receipt.blockNumber);
      };
      await propose(100n * 10n ** 6n, ProposalType.Withdraw, encodeAbiParameters([{ type: "address" }], [receiver]));
      await execute(0n);
      await propose(
        50n * 10n ** 6n,
        ProposalType.BorrowAtMaturity,
        encodeAbiParameters(
          [{ type: "uint256" }, { type: "uint256" }, { type: "address" }],
          [maturity, 60n * 10n ** 6n, holder],
        ),
      );
      await execute(1n);
      await propose(
        60n * 10n ** 6n,
        ProposalType.RepayAtMaturity,
        encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [maturity, 50n * 10n ** 6n]),
      );
      await execute(2n);

      const items = await Promise.all(
        (["received", "sent", "repay"] as const).map(async (include) => {
          const response = await appClient.index.$get(
            { query: { include } },
            { headers: { "test-credential-id": owner.account.address } },
          );
          expect(response.status).toBe(200);
          return (await response.json()) as { amount: number; currency: string; type: string; usdAmount: number }[];
        }),
      ).then((lists) => lists.flat().filter(({ currency }) => currency === "USDT0"));

      const [received, sent, repay, ...rest] = items;
      expect(rest).toHaveLength(0);
      expect(received).toMatchObject({ type: "received", amount: 1000, usdAmount: 1000 });
      expect(sent).toMatchObject({ type: "sent", amount: 100, usdAmount: 100 });
      expect(repay?.type).toBe("repay");
      expect(repay?.amount).toBeGreaterThan(49);
      expect(repay?.amount).toBeLessThanOrEqual(50);
      expect(repay?.usdAmount).toBeCloseTo((repay?.amount ?? 0) * 0.98);
      expect(captureException).not.toHaveBeenCalled();
    });
  });

  describe("swapped", { concurrent: false }, () => {
    it("returns weth withdraws executed after weth swaps in the same batch", async () => {
      const { returns } = JSON.parse(
        await readFile("node_modules/@exactly/plugin/broadcast/Legacy.s.sol/31337/run-latest.json", "utf8"),
      ) as { returns: { factory: { value: string }; plugin: { value: string } } };
      const plugin = parse(Address, returns.plugin.value);
      const factory = parse(Address, returns.factory.value);
      const owner = createWalletClient({
        chain,
        transport: http(),
        account: privateKeyToAccount(generatePrivateKey()),
      });
      const withdrawer = deriveAddress(factory, { x: padHex(owner.account.address), y: zeroHash });
      const receiver = padHex("0x426", { size: 20 });
      const swap = parseEther("0.005");
      const call = (data: Hex) => ({ target: withdrawer, value: 0n, data });
      await Promise.all([
        anvilClient.setBalance({ address: owner.account.address, value: 10n ** 24n }),
        database.insert(credentials).values({
          id: owner.account.address,
          publicKey: new Uint8Array(),
          account: withdrawer,
          factory,
        }),
      ]);
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: factory,
          abi: exaAccountFactoryAbi,
          functionName: "createAccount",
          args: [0n, [{ x: hexToBigInt(owner.account.address), y: 0n }]],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.sendTransaction({ to: wethAddress, value: parseEther("0.05") }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: wethAddress,
          abi: erc20Abi,
          functionName: "approve",
          args: [marketWETHAddress, parseEther("0.05")],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: marketWETHAddress,
          abi: marketAbi,
          functionName: "deposit",
          gas: 6_666_666n,
          args: [parseEther("0.05"), withdrawer],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: withdrawer,
          abi: upgradeableModularAccountAbi,
          functionName: "executeBatch",
          gas: 6_666_666n,
          args: [
            [
              call(
                encodeFunctionData({
                  abi: exaPluginAbi,
                  functionName: "propose",
                  args: [
                    marketWETHAddress,
                    swap,
                    ProposalType.Swap,
                    encodeAbiParameters(
                      [
                        {
                          type: "tuple",
                          components: [
                            { name: "assetOut", type: "address" },
                            { name: "minAmountOut", type: "uint256" },
                            { name: "route", type: "bytes" },
                          ],
                        },
                      ],
                      [
                        {
                          assetOut: usdcAddress,
                          minAmountOut: 0n,
                          route: encodeFunctionData({
                            abi: mockSwapperAbi,
                            functionName: "swapExactAmountIn",
                            args: [wethAddress, swap, usdcAddress, 0n, withdrawer],
                          }),
                        },
                      ],
                    ),
                  ],
                }),
              ),
              call(
                encodeFunctionData({
                  abi: exaPluginAbi,
                  functionName: "propose",
                  args: [
                    marketWETHAddress,
                    parseEther("0.01"),
                    ProposalType.Withdraw,
                    encodeAbiParameters([{ type: "address" }], [receiver]),
                  ],
                }),
              ),
            ],
          ],
        }),
      });
      await anvilClient.mine({ blocks: 1, interval: proposalManager.delay[anvil.id] });
      const receipt = await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: withdrawer,
          abi: upgradeableModularAccountAbi,
          functionName: "executeBatch",
          gas: 6_666_666n,
          args: [
            [0n, 1n].map((nonce) =>
              call(encodeFunctionData({ abi: exaPluginAbi, functionName: "executeProposal", args: [nonce] })),
            ),
          ],
        }),
      });
      await indexed(receipt.blockNumber);
      const withdraws = parseEventLogs({ abi: marketAbi, eventName: "Withdraw", logs: receipt.logs });
      const { timestamp } = await anvilClient.getBlock({ blockNumber: receipt.blockNumber });

      const response = await appClient.index.$get(
        { query: { include: "sent" } },
        { headers: { "test-credential-id": owner.account.address } },
      );

      expect(
        parseEventLogs({ abi: proposalManagerAbi, eventName: "ProposalNonceSet", logs: receipt.logs }).map(
          ({ args, logIndex }) => ({ ...args, before: withdraws.every((withdraw) => logIndex < withdraw.logIndex) }),
        ),
      ).toStrictEqual([{ account: withdrawer, nonce: 1n, executed: true, before: true }]);
      expect(withdraws.map(({ args: { receiver: to, assets } }) => ({ to, assets }))).toStrictEqual([
        { to: withdrawer, assets: swap },
        { to: plugin, assets: parseEther("0.01") },
      ]);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(
        withdraws.slice(1).map(({ blockNumber, transactionIndex, logIndex, transactionHash }) => ({
          id: `${chain.id}:${blockNumber}:${transactionIndex}:${logIndex}`,
          type: "sent",
          currency: "WETH",
          amount: 0.01,
          usdAmount: 25,
          receiver,
          transactionHash,
          timestamp: new Date(Number(timestamp) * 1000).toISOString(),
        })),
      );
      expect(captureException).not.toHaveBeenCalled();
    });
  });

  describe("pay", { concurrent: false }, () => {
    type Item = { id: string; timestamp: string; transactionHash: string; type: string; usdAmount: number };
    async function list(credentialId: string, include: ("pay" | "sent")[] = ["pay", "sent"]) {
      const response = await appClient.index.$get(
        { query: { include } },
        { headers: { "test-credential-id": credentialId } },
      );
      expect(response.status).toBe(200);
      return untagged(await response.json());
    }
    function untagged(items: unknown) {
      return (items as (Item & { offramp?: unknown })[]).map(({ offramp: _, ...item }) => item);
    }
    async function payer(id: string, bodies: (sends: Item[]) => object[]) {
      await indexed(await anvilClient.getBlockNumber({ cacheTime: 0 }));
      const sends = await list("bob", ["sent"]);
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, `${id}-payment`));
      });
      await database.insert(transactions).values({
        id: `${id}-payment`,
        credentialId: "bob",
        hashes: sends.map(({ transactionHash }) => transactionHash),
        payload: { type: "pay", bodies: bodies(sends) },
      });
      return sends;
    }
    function funding({ type: _, receiver: __, ...send }: Item & { receiver?: string }) {
      return { ...send, mode: 0 };
    }
    function scoped(items: Item[], sends: Item[]) {
      return items.filter(({ id, type }) => type === "pay" || sends.some((send) => send.id === id));
    }
    const createdAt = "2026-11-01T12:00:00.000Z";
    const accepted = {
      paymentRecipientName: "Ricardo Fort",
      paymentAssetAmount: "1706.37",
      paymentAsset: "ARS",
      paymentPrice: "696.7",
      createdAt,
    };

    it("returns one pay row per payment and keeps its funding out of sent", async () => {
      const [usdc, ...rest] = await payer("bob-pay-once", (sends) => [
        { withdraws: sends.slice(0, 1).map(({ id }) => ({ id, assets: "1" })), createdAt },
        accepted,
        { status: "COMPLETED", createdAt },
      ]);
      if (!usdc) throw new Error("missing send");

      const items = await list("bob");

      expect(items.filter(({ type }) => type === "pay")).toStrictEqual([
        {
          type: "pay",
          id: "bob-pay-once-payment",
          timestamp: usdc.timestamp,
          transactionHash: usdc.transactionHash,
          merchant: { name: "Ricardo Fort" },
          amount: 1706.37,
          currency: "ARS",
          rate: 696.7,
          status: "COMPLETED",
          usdAmount: usdc.usdAmount,
          operations: [funding(usdc)],
        },
      ]);
      expect(scoped(items, rest).filter(({ type }) => type === "sent")).toStrictEqual(rest);
      expect(scoped(await list("bob", ["sent"]), [usdc, ...rest])).toStrictEqual([usdc, ...rest]);
      await expect(list("bob", ["pay"])).resolves.toStrictEqual(items.filter(({ type }) => type === "pay"));
    });

    it("keeps the funding of a payment as sent without pay in include", async () => {
      const sends = await payer("bob-pay-legacy", (all) => [
        { withdraws: all.slice(0, 1).map(({ id }) => ({ id, assets: "1" })), createdAt },
        accepted,
      ]);

      const response = await appClient.index.$get({}, { headers: { "test-credential-id": "bob" } });

      expect(response.status).toBe(200);
      const items = untagged(await response.json());
      expect(scoped(items, sends)).toStrictEqual(sends);
      expect(scoped(await list("bob", ["sent"]), sends)).toStrictEqual(sends);
    });

    it("returns a payment split across withdraws as one pay row", async () => {
      const sends = await payer("bob-pay-split", (all) => [
        { withdraws: all.map(({ id }) => ({ id, assets: "1" })), createdAt },
        accepted,
      ]);

      const items = await list("bob");

      expect(sends.length).toBeGreaterThan(1);
      expect(scoped(items, sends)).toStrictEqual([
        expect.objectContaining({
          type: "pay",
          id: "bob-pay-split-payment",
          usdAmount: sends.reduce((sum, { usdAmount }) => sum + usdAmount, 0),
          operations: sends.map((send) => funding(send)),
        }),
      ]);
    });

    it("returns a payment split across withdraws once on any page size", async () => {
      const sends = await payer("bob-pay-paged", (all) => [
        { withdraws: all.map(({ id }) => ({ id, assets: "1" })), createdAt },
        accepted,
      ]);
      const all = await list("bob");
      const items = scoped(all, sends);

      expect(sends.length).toBeGreaterThan(1);
      expect(items).toStrictEqual([
        expect.objectContaining({
          type: "pay",
          id: "bob-pay-paged-payment",
          operations: sends.map((send) => funding(send)),
        }),
      ]);
      for (const limit of [1, 2]) {
        const pages: Item[][] = [];
        let before: string | undefined;
        do {
          const response = await appClient.index.$get(
            { query: { include: ["pay", "sent"], limit: String(limit), ...(before && { before }) } },
            { headers: { "test-credential-id": "bob" } },
          );
          expect(response.status).toBe(200);
          const page = (await response.json()) as Item[];
          expect(page.length).toBeLessThanOrEqual(limit);
          pages.push(page);
          const last = page.at(-1);
          before = page.length === limit && last ? `${last.timestamp},${last.id}` : undefined;
        } while (before);
        const paged = pages.flat();
        expect(scoped(paged, sends)).toStrictEqual(items);
        expect(paged.filter(({ id }) => all.some((item) => item.id === id))).toStrictEqual(all);
      }
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns a pay row whose withdraw is missing", async () => {
      const sends = await payer("bob-pay-missing", () => [
        { withdraws: [{ id: `${chain.id}:1:0:0`, assets: "1" }], createdAt },
        accepted,
      ]);

      const items = await list("bob");

      expect(scoped(items, sends)).toStrictEqual(
        expect.arrayContaining([
          {
            type: "pay",
            id: "bob-pay-missing-payment",
            timestamp: createdAt,
            transactionHash: sends[0]?.transactionHash,
            merchant: { name: "Ricardo Fort" },
            amount: 1706.37,
            currency: "ARS",
            rate: 696.7,
            usdAmount: 0,
            operations: [],
          },
          ...sends,
        ]),
      );
      expect(scoped(items, sends)).toHaveLength(sends.length + 1);
    });

    it("leaves out an empty merchant name", async () => {
      await payer("bob-pay-unnamed", () => [
        { withdraws: [{ id: `${chain.id}:1:0:0`, assets: "1" }], createdAt },
        { ...accepted, paymentRecipientName: "" },
      ]);

      const items = await list("bob", ["pay"]);

      expect(items.find(({ id }) => id === "bob-pay-unnamed-payment")).not.toHaveProperty("merchant");
    });

    describe("without a stored payment", () => {
      const owner = createWalletClient({
        chain,
        transport: http(),
        account: privateKeyToAccount(generatePrivateKey()),
      });
      const spender = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.account.address), y: zeroHash });
      const settlement = padHex("0x5e7", { size: 20 });
      const collector = padHex("0x5e8", { size: 20 });
      const withdraw = (receiver: Hex, target: Hex = marketUSDCAddress, assets = 1_000_000n) => ({
        target,
        value: 0n,
        data: encodeFunctionData({ abi: marketAbi, functionName: "withdraw", args: [assets, receiver, spender] }),
      });
      async function handle(...operations: { calls: ReturnType<typeof withdraw>[]; nonce: bigint }[]) {
        const { logs, status, transactionHash } = await anvilClient.waitForTransactionReceipt({
          hash: await owner.writeContract({
            address: entryPoint06Address,
            abi: entryPoint06Abi,
            functionName: "handleOps",
            gas: 6_666_666n,
            args: [
              await Promise.all(
                operations.map(async ({ calls, nonce }) => {
                  const userOperation = {
                    sender: spender,
                    nonce,
                    initCode: "0x",
                    callData: encodeFunctionData({
                      abi: upgradeableModularAccountAbi,
                      functionName: "executeBatch",
                      args: [calls],
                    }),
                    callGasLimit: 3_000_000n,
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
              ),
              owner.account.address,
            ],
          }),
        });
        expect(status).toBe("success");
        return {
          transactionHash,
          operations: parseEventLogs({ abi: entryPoint06Abi, eventName: "UserOperationEvent", logs }).map(
            ({ args: { success, userOpHash } }) => ({ success, userOpHash }),
          ),
        };
      }
      const receipts: Awaited<ReturnType<typeof handle>>[] = [];

      beforeAll(async () => {
        await Promise.all([
          anvilClient.setBalance({ address: owner.account.address, value: 10n ** 24n }),
          anvilClient.setBalance({ address: spender, value: 10n ** 18n }),
          database.insert(credentials).values({
            id: owner.account.address,
            publicKey: new Uint8Array(),
            account: spender,
            factory: exaAccountFactoryAddress,
          }),
        ]);
        await anvilClient.waitForTransactionReceipt({
          hash: await owner.writeContract({
            address: exaAccountFactoryAddress,
            abi: exaAccountFactoryAbi,
            functionName: "createAccount",
            args: [0n, [{ x: hexToBigInt(owner.account.address), y: 0n }]],
          }),
        });
        await anvilClient.waitForTransactionReceipt({
          hash: await owner.writeContract({
            address: spender,
            abi: upgradeableModularAccountAbi,
            functionName: "executeBatch",
            gas: 1_000_000n,
            args: [
              [
                {
                  target: usdcAddress,
                  value: 0n,
                  data: encodeFunctionData({
                    abi: parseAbi(["function mint(address, uint256)"]),
                    functionName: "mint",
                    args: [spender, 5_000_000n],
                  }),
                },
                {
                  target: usdcAddress,
                  value: 0n,
                  data: encodeFunctionData({
                    abi: erc20Abi,
                    functionName: "approve",
                    args: [marketUSDCAddress, 5_000_000n],
                  }),
                },
                {
                  target: marketUSDCAddress,
                  value: 0n,
                  data: encodeFunctionData({ abi: marketAbi, functionName: "deposit", args: [5_000_000n, spender] }),
                },
                {
                  target: wethAddress,
                  value: parseEther("0.01"),
                  data: encodeFunctionData({ abi: parseAbi(["function deposit() payable"]), functionName: "deposit" }),
                },
                {
                  target: wethAddress,
                  value: 0n,
                  data: encodeFunctionData({
                    abi: erc20Abi,
                    functionName: "approve",
                    args: [marketWETHAddress, parseEther("0.01")],
                  }),
                },
                {
                  target: marketWETHAddress,
                  value: 0n,
                  data: encodeFunctionData({
                    abi: marketAbi,
                    functionName: "deposit",
                    args: [parseEther("0.01"), spender],
                  }),
                },
              ],
            ],
          }),
        });
        receipts.push(
          await handle({
            nonce: payNonce("8d0f05d6-fb17-4adc-8003-de9a0ec9c77a"),
            calls: [withdraw(settlement), withdraw(collector, marketWETHAddress, parseEther("0.001"))],
          }),
          await handle({
            nonce: await publicClient.readContract({
              address: entryPoint06Address,
              abi: entryPoint06Abi,
              functionName: "getNonce",
              args: [spender, 0n],
            }),
            calls: [withdraw(collector)],
          }),
          await handle({
            nonce: payNonce("3c1e9a52-7d4b-4f0e-9a6c-2b8d5e1f7a90"),
            calls: [withdraw(padHex("0x420", { size: 20 }))],
          }),
          await handle({ nonce: payNonce("dd1f1124-a4c6-4601-a509-849e3ab0b8e5"), calls: [] }),
          await handle(
            { nonce: payNonce("6a1f4c2e-9b3d-4e5f-8a7b-1c2d3e4f5a6b"), calls: [withdraw(settlement)] },
            { nonce: payNonce("0b9e8d7c-6f5a-4b3c-9d2e-1f0a9b8c7d6e"), calls: [withdraw(settlement)] },
          ),
        );
        await indexed(await anvilClient.getBlockNumber({ cacheTime: 0 }));
      });

      it("returns a completed pay row only for a lone funded pay operation", async () => {
        const [paid, plain, reverted, empty, batched] = receipts;
        if (!paid || !plain || !reverted || !empty || !batched) throw new Error("missing receipts");

        const items = await list(owner.account.address);

        expect(reverted.operations.map(({ success }) => success)).toStrictEqual([false]);
        expect(empty.operations.map(({ success }) => success)).toStrictEqual([true]);
        expect(batched.operations).toHaveLength(2);
        expect(items.filter(({ type }) => type !== "received")).toStrictEqual([
          expect.objectContaining({ type: "sent", receiver: settlement, transactionHash: batched.transactionHash }),
          expect.objectContaining({ type: "sent", receiver: settlement, transactionHash: batched.transactionHash }),
          expect.objectContaining({ type: "sent", receiver: collector, transactionHash: plain.transactionHash }),
          expect.objectContaining({
            type: "sent",
            currency: "WETH",
            receiver: collector,
            transactionHash: paid.transactionHash,
          }),
          {
            type: "pay",
            id: paid.operations[0]?.userOpHash,
            status: "COMPLETED",
            timestamp: expect.any(String), // eslint-disable-line @typescript-eslint/no-unsafe-assignment
            transactionHash: paid.transactionHash,
            usdAmount: 1,
            operations: [
              expect.objectContaining({ currency: "USDC", amount: 1, mode: 0, transactionHash: paid.transactionHash }),
            ],
          },
        ]);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("keeps the payment as sent when user operations are unavailable", async () => {
        const error = new Error("logs unavailable");
        const { getContractEvents } = publicClient;
        const events = vi
          .spyOn(publicClient, "getContractEvents")
          .mockImplementation((parameters) =>
            parameters.address === entryPoint06Address &&
            parameters.args !== undefined &&
            "sender" in parameters.args &&
            parameters.args.sender === spender
              ? Promise.reject(error)
              : getContractEvents(parameters),
          );

        const items = await list(owner.account.address);
        events.mockRestore();

        expect(items.filter(({ type }) => type !== "received").map(({ type }) => type)).toStrictEqual(
          Array.from({ length: 5 }, () => "sent"),
        );
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
      });

      it("keeps the payment as sent without pay in include", async () => {
        const items = await list(owner.account.address, ["sent"]);

        expect(items).toHaveLength(5);
        expect(items).toContainEqual(
          expect.objectContaining({
            type: "sent",
            receiver: settlement,
            transactionHash: receipts[0]?.transactionHash,
          }),
        );
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns the stored payment instead", async () => {
        const id = receipts[0]?.operations[0]?.userOpHash;
        const sends = await list(owner.account.address, ["sent"]);
        const send = sends.find(
          (item) =>
            item.transactionHash === receipts[0]?.transactionHash &&
            (item as Item & { receiver: string }).receiver === settlement,
        );
        if (!id || !send) throw new Error("missing payment");
        onTestFinished(async () => {
          await database.delete(transactions).where(eq(transactions.id, id));
        });
        await database.insert(transactions).values({
          id,
          credentialId: owner.account.address,
          hashes: [send.transactionHash],
          payload: { type: "pay", bodies: [{ withdraws: [{ id: send.id, assets: "1000000" }], createdAt }, accepted] },
        });

        const items = await list(owner.account.address, ["pay"]);

        expect(items).toStrictEqual([expect.objectContaining({ id, merchant: { name: "Ricardo Fort" } })]);
        expect(captureException).not.toHaveBeenCalled();
      });
    });
    describe("borrowed in installments", () => {
      const owner = createWalletClient({
        chain,
        transport: http(),
        account: privateKeyToAccount(generatePrivateKey()),
      });
      const borrower = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.account.address), y: zeroHash });
      const settlement = padHex("0x5e7", { size: 20 });
      const installmentsRouterAbi = parseAbi([
        "function borrow(address market, uint256 firstMaturity, uint256[] amounts, uint256 maxRepay, address receiver)",
      ]);
      let first: bigint;
      let lent: Awaited<ReturnType<typeof operate>>;
      let borrowed: Awaited<ReturnType<typeof operate>>;
      async function operate(code: string, calls: { data: Hex; target: Hex; value: bigint }[]) {
        const userOperation = {
          sender: borrower,
          nonce: payNonce(code),
          initCode: "0x",
          callData: encodeFunctionData({
            abi: upgradeableModularAccountAbi,
            functionName: "executeBatch",
            args: [calls],
          }),
          callGasLimit: 3_000_000n,
          verificationGasLimit: 1_000_000n,
          preVerificationGas: 100_000n,
          maxFeePerGas: 1_000_000_000n,
          maxPriorityFeePerGas: 1_000_000n,
          paymasterAndData: "0x",
          signature: "0x",
        } as const;
        const receipt = await anvilClient.waitForTransactionReceipt({
          hash: await owner.writeContract({
            address: entryPoint06Address,
            abi: entryPoint06Abi,
            functionName: "handleOps",
            gas: 6_666_666n,
            args: [
              [
                {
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
                },
              ],
              owner.account.address,
            ],
          }),
        });
        const [operation] = parseEventLogs({
          abi: entryPoint06Abi,
          eventName: "UserOperationEvent",
          logs: receipt.logs,
        });
        const borrows = parseEventLogs({ abi: marketAbi, eventName: "BorrowAtMaturity", logs: receipt.logs });
        expect(operation?.args.success).toBe(true);
        const { timestamp } = await publicClient.getBlock({ blockNumber: receipt.blockNumber });
        return { receipt, borrows, userOpHash: operation?.args.userOpHash, timestamp };
      }
      function installment({ args: { maturity, assets, fee } }: (typeof lent.borrows)[number]) {
        return {
          amount: Number(assets + fee) / 1e6,
          maturity: Number(maturity),
          fee: Number(fee) / 1e6,
          rate: expect.any(Number) as number,
        };
      }

      beforeAll(async () => {
        await Promise.all([
          anvilClient.setBalance({ address: owner.account.address, value: 10n ** 24n }),
          anvilClient.setBalance({ address: borrower, value: 10n ** 18n }),
          database.insert(credentials).values({
            id: owner.account.address,
            publicKey: new Uint8Array(),
            account: borrower,
            factory: exaAccountFactoryAddress,
          }),
        ]);
        await anvilClient.waitForTransactionReceipt({
          hash: await owner.writeContract({
            address: exaAccountFactoryAddress,
            abi: exaAccountFactoryAbi,
            functionName: "createAccount",
            args: [0n, [{ x: hexToBigInt(owner.account.address), y: 0n }]],
          }),
        });
        await anvilClient.waitForTransactionReceipt({
          hash: await owner.writeContract({
            address: borrower,
            abi: upgradeableModularAccountAbi,
            functionName: "executeBatch",
            gas: 1_000_000n,
            args: [
              [
                {
                  target: usdcAddress,
                  value: 0n,
                  data: encodeFunctionData({
                    abi: parseAbi(["function mint(address, uint256)"]),
                    functionName: "mint",
                    args: [borrower, 10_000_000n],
                  }),
                },
                {
                  target: usdcAddress,
                  value: 0n,
                  data: encodeFunctionData({
                    abi: erc20Abi,
                    functionName: "approve",
                    args: [marketUSDCAddress, 10_000_000n],
                  }),
                },
                {
                  target: marketUSDCAddress,
                  value: 0n,
                  data: encodeFunctionData({ abi: marketAbi, functionName: "deposit", args: [10_000_000n, borrower] }),
                },
              ],
            ],
          }),
        });
        const [router, { timestamp }] = await Promise.all([
          publicClient.readContract({
            address: exaPluginAddress,
            abi: exaPluginAbi,
            functionName: "INSTALLMENTS_ROUTER",
          }),
          publicClient.getBlock(),
        ]);
        first = (timestamp / BigInt(MATURITY_INTERVAL) + 1n) * BigInt(MATURITY_INTERVAL);
        lent = await operate("4c7e2a19-5d3b-4f8e-a1c6-9b0d2e7f3a58", [
          {
            target: marketUSDCAddress,
            value: 0n,
            data: encodeFunctionData({
              abi: marketAbi,
              functionName: "borrowAtMaturity",
              args: [first, 1_000_000n, maxUint256, settlement, borrower],
            }),
          },
        ]);
        borrowed = await operate("9e1b6d40-2a7c-4e93-8f5d-3c0a1b2d4e6f", [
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
              args: [marketUSDCAddress, first, [500_000n, 500_000n], maxUint256, settlement],
            }),
          },
        ]);
        await indexed(borrowed.receipt.blockNumber);
      });

      it("returns a pay borrowed in installments with its installments", async () => {
        const items = await list(owner.account.address, ["pay"]);

        const [one, two] = borrowed.borrows;
        if (!one || !two) throw new Error("missing borrows");
        expect(items).toContainEqual({
          type: "pay",
          id: borrowed.userOpHash,
          status: "COMPLETED",
          timestamp: new Date(Number(borrowed.timestamp) * 1000).toISOString(),
          transactionHash: borrowed.receipt.transactionHash,
          usdAmount: 1,
          operations: [
            {
              id: `${chain.id}:${one.blockNumber}:${one.transactionIndex}:${one.logIndex}`,
              currency: "USDC",
              amount: 1,
              usdAmount: 1,
              transactionHash: borrowed.receipt.transactionHash,
              timestamp: new Date(Number(borrowed.timestamp) * 1000).toISOString(),
              mode: 2,
              borrow: {
                fee: Number(one.args.fee + two.args.fee) / 1e6,
                rate: expect.any(Number) as number,
                installments: [
                  { ...installment(one), current: 1 },
                  { ...installment(two), current: 2 },
                ],
              },
            },
          ],
        });
        expect(two.args.maturity).toBe(first + BigInt(MATURITY_INTERVAL));
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns a stored pay borrowed in one maturity", async () => {
        const [loan] = lent.borrows;
        if (!loan || !lent.userOpHash) throw new Error("missing borrow");
        const id = lent.userOpHash;
        onTestFinished(async () => {
          await database.delete(transactions).where(eq(transactions.id, id));
        });
        await database.insert(transactions).values({
          id,
          credentialId: owner.account.address,
          hashes: [lent.receipt.transactionHash],
          payload: {
            type: "pay",
            bodies: [
              {
                withdraws: [
                  {
                    id: `${chain.id}:${loan.blockNumber}:${loan.transactionIndex}:${loan.logIndex}`,
                    assets: "1000000",
                  },
                ],
                createdAt,
              },
              accepted,
            ],
          },
        });

        const items = await list(owner.account.address, ["pay"]);

        expect(items).toContainEqual(
          expect.objectContaining({
            id,
            merchant: { name: "Ricardo Fort" },
            usdAmount: 1,
            operations: [expect.objectContaining({ mode: 1, amount: 1, borrow: installment(loan) }) as unknown],
          }),
        );
        expect(captureException).not.toHaveBeenCalled();
      });

      it("lists a borrowed pay once with loans", async () => {
        const [loan] = lent.borrows;
        if (!loan || !lent.userOpHash) throw new Error("missing borrow");
        const id = lent.userOpHash;
        async function rows() {
          const response = await appClient.index.$get(
            { query: { include: ["pay", "loan"] } },
            { headers: { "test-credential-id": owner.account.address } },
          );
          expect(response.status).toBe(200);
          return ((await response.json()) as Item[]).filter(
            ({ transactionHash }) => transactionHash === lent.receipt.transactionHash,
          );
        }

        await expect(rows()).resolves.toStrictEqual([expect.objectContaining({ type: "pay", id })]);

        onTestFinished(async () => {
          await database.delete(transactions).where(eq(transactions.id, id));
        });
        await database.insert(transactions).values({
          id,
          credentialId: owner.account.address,
          hashes: [lent.receipt.transactionHash],
          payload: {
            type: "pay",
            bodies: [
              {
                withdraws: [
                  {
                    id: `${chain.id}:${loan.blockNumber}:${loan.transactionIndex}:${loan.logIndex}`,
                    assets: "1000000",
                  },
                ],
                createdAt,
              },
              accepted,
            ],
          },
        });

        await expect(rows()).resolves.toStrictEqual([
          expect.objectContaining({ type: "pay", id, merchant: { name: "Ricardo Fort" } }),
        ]);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("limits pays to the maturity of their installments", async () => {
        const later = first + BigInt(MATURITY_INTERVAL);
        async function listed(due: bigint) {
          const response = await appClient.index.$get(
            { query: { include: ["pay"], maturity: String(due) } },
            { headers: { "test-credential-id": owner.account.address } },
          );
          expect(response.status).toBe(200);
          return (await response.json()) as Item[];
        }
        const [one, two] = borrowed.borrows;
        const [loan] = lent.borrows;
        const id = lent.userOpHash;
        if (!one || !two || !loan || !id) throw new Error("missing borrows");
        const head = `${chain.id}:${one.blockNumber}:${one.transactionIndex}:${one.logIndex}`;
        function trimmed(log: (typeof borrowed.borrows)[number], current: number) {
          const usdAmount = Number(log.args.assets) / 1e6;
          return {
            type: "pay",
            id: borrowed.userOpHash,
            status: "COMPLETED",
            timestamp: new Date(Number(borrowed.timestamp) * 1000).toISOString(),
            transactionHash: borrowed.receipt.transactionHash,
            usdAmount,
            operations: [
              {
                id: head,
                currency: "USDC",
                amount: usdAmount,
                usdAmount,
                transactionHash: borrowed.receipt.transactionHash,
                timestamp: new Date(Number(borrowed.timestamp) * 1000).toISOString(),
                mode: 2,
                borrow: {
                  fee: Number(log.args.fee) / 1e6,
                  rate: expect.any(Number) as number,
                  installments: [{ ...installment(log), current }],
                },
              },
            ],
          };
        }

        await expect(listed(later)).resolves.toStrictEqual([trimmed(two, 2)]);
        onTestFinished(async () => {
          await database.delete(transactions).where(eq(transactions.id, id));
        });
        await database.insert(transactions).values({
          id,
          credentialId: owner.account.address,
          hashes: [lent.receipt.transactionHash],
          payload: {
            type: "pay",
            bodies: [
              {
                withdraws: [
                  {
                    id: `${chain.id}:${loan.blockNumber}:${loan.transactionIndex}:${loan.logIndex}`,
                    assets: "1000000",
                  },
                ],
                createdAt,
              },
            ],
          },
        });
        await expect(listed(later)).resolves.toStrictEqual([trimmed(two, 2)]);
        await expect(listed(first)).resolves.toStrictEqual(
          expect.arrayContaining([
            trimmed(one, 1),
            expect.objectContaining({
              id,
              usdAmount: 1,
              operations: [expect.objectContaining({ mode: 1, amount: 1, borrow: installment(loan) })],
            }),
          ]),
        );
        expect(captureException).not.toHaveBeenCalled();
      });

      it("scales the local amount of a pay to the installments of the maturity", async () => {
        const later = first + BigInt(MATURITY_INTERVAL);
        const [one, two] = borrowed.borrows;
        const id = borrowed.userOpHash;
        if (!one || !two || !id) throw new Error("missing borrows");
        onTestFinished(async () => {
          await database.delete(transactions).where(eq(transactions.id, id));
        });
        await database.insert(transactions).values({
          id,
          credentialId: owner.account.address,
          hashes: [borrowed.receipt.transactionHash],
          payload: {
            type: "pay",
            bodies: [
              {
                withdraws: [one, two].map((log) => ({
                  id: `${chain.id}:${log.blockNumber}:${log.transactionIndex}:${log.logIndex}`,
                  assets: String(log.args.assets),
                })),
                paymentAsset: "ARS",
                paymentAssetAmount: "3000",
                createdAt,
              },
            ],
          },
        });
        const response = await appClient.index.$get(
          { query: { include: ["pay"], maturity: String(later) } },
          { headers: { "test-credential-id": owner.account.address } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual([
          expect.objectContaining({
            id,
            currency: "ARS",
            amount: (3000 * Number(two.args.assets)) / Number(one.args.assets + two.args.assets),
            usdAmount: Number(two.args.assets) / 1e6,
          }),
        ]);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("lists pays in installments in the statement", async () => {
        const id = lent.userOpHash;
        const [loan] = lent.borrows;
        if (!id || !loan) throw new Error("missing borrow");
        onTestFinished(async () => {
          await database.delete(transactions).where(eq(transactions.id, id));
        });
        await database.insert(transactions).values({
          id,
          credentialId: owner.account.address,
          hashes: [lent.receipt.transactionHash],
          payload: {
            type: "pay",
            bodies: [
              {
                withdraws: [
                  {
                    id: `${chain.id}:${loan.blockNumber}:${loan.transactionIndex}:${loan.logIndex}`,
                    assets: "1000000",
                  },
                ],
                createdAt,
              },
              accepted,
            ],
          },
        });
        vi.mocked(Statement).mockClear();

        const response = await appClient.index.$get(
          { query: { maturity: String(first) } },
          { headers: { "test-credential-id": owner.account.address, accept: "application/pdf" } },
        );

        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("application/pdf");
        const [one] = borrowed.borrows;
        if (!one) throw new Error("missing borrow");
        expect(vi.mocked(Statement).mock.calls[0]?.[0].pays).toStrictEqual([
          {
            id: borrowed.userOpHash,
            timestamp: new Date(Number(borrowed.timestamp) * 1000).toISOString(),
            description: "Account purchase",
            installments: [{ amount: Number(one.args.assets + one.args.fee) / 1e6, current: 1, total: 2 }],
          },
          {
            id,
            timestamp: new Date(Number(lent.timestamp) * 1000).toISOString(),
            description: "Ricardo Fort",
            installments: [{ amount: Number(loan.args.assets + loan.args.fee) / 1e6, current: 1, total: 1 }],
          },
        ]);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns a stored pay borrowed past the indexer checkpoint", async () => {
        await database.transaction(async (tx) => {
          await tx.execute(sql`lock table test._ponder_checkpoint in exclusive mode`);
          const lagged = await operate("2f8c5a17-6e3d-4b9a-8c41-7d0e5b2a9f36", [
            {
              target: marketUSDCAddress,
              value: 0n,
              data: encodeFunctionData({
                abi: marketAbi,
                functionName: "borrowAtMaturity",
                args: [first, 1_000_000n, maxUint256, settlement, borrower],
              }),
            },
          ]);
          const [loan] = lagged.borrows;
          if (!loan || !lagged.userOpHash) throw new Error("missing borrow");
          const id = lagged.userOpHash;
          async function query(params: { include: "pay"[]; maturity?: string }) {
            const response = await appClient.index.$get(
              { query: params },
              { headers: { "test-credential-id": owner.account.address } },
            );
            expect(response.status).toBe(200);
            return (await response.json()) as Item[];
          }
          const operation = expect.objectContaining({
            id: `${chain.id}:${loan.blockNumber}:${loan.transactionIndex}:${loan.logIndex}`,
            mode: 1,
            amount: 1,
            borrow: installment(loan),
          }) as unknown;
          await expect(query({ include: ["pay"], maturity: String(first) })).resolves.toContainEqual(
            expect.objectContaining({ id, operations: [operation] }),
          );
          await database.insert(transactions).values({
            id,
            credentialId: owner.account.address,
            hashes: [lagged.receipt.transactionHash],
            payload: {
              type: "pay",
              bodies: [
                {
                  withdraws: [
                    {
                      id: `${chain.id}:${loan.blockNumber}:${loan.transactionIndex}:${loan.logIndex}`,
                      assets: "1000000",
                    },
                  ],
                  createdAt,
                },
                accepted,
              ],
            },
          });
          try {
            const [items, due] = await Promise.all([
              query({ include: ["pay"] }),
              query({ include: ["pay"], maturity: String(first) }),
            ]);

            expect(items.map((item) => item.id)).not.toContain(id);
            const paid = due.find((item) => item.id === id);
            expect(paid).toStrictEqual(
              expect.objectContaining({
                merchant: { name: "Ricardo Fort" },
                timestamp: new Date(Number(lagged.timestamp) * 1000).toISOString(),
                operations: [operation],
              }),
            );
            expect(paid).not.toHaveProperty("usdAmount");
            expect(captureException).not.toHaveBeenCalled();
          } finally {
            await database.delete(transactions).where(eq(transactions.id, id));
          }
        });
      });
    });
  });

  describe("executed", { concurrent: false }, () => {
    it("returns weth withdraws executed directly and in account batches", async () => {
      const { returns } = JSON.parse(
        await readFile("node_modules/@exactly/plugin/broadcast/Legacy.s.sol/31337/run-latest.json", "utf8"),
      ) as { returns: { factory: { value: string } } };
      const factory = parse(Address, returns.factory.value);
      const owner = createWalletClient({
        chain,
        transport: http(),
        account: privateKeyToAccount(generatePrivateKey()),
      });
      const withdrawer = deriveAddress(factory, { x: padHex(owner.account.address), y: zeroHash });
      const receiver = padHex("0x420", { size: 20 });
      const call = (data: Hex) => ({ target: withdrawer, value: 0n, data });
      await Promise.all([
        anvilClient.setBalance({ address: owner.account.address, value: 10n ** 24n }),
        database.insert(credentials).values({
          id: owner.account.address,
          publicKey: new Uint8Array(),
          account: withdrawer,
          factory,
        }),
      ]);
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: factory,
          abi: exaAccountFactoryAbi,
          functionName: "createAccount",
          args: [0n, [{ x: hexToBigInt(owner.account.address), y: 0n }]],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.sendTransaction({ to: wethAddress, value: parseEther("0.05") }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: wethAddress,
          abi: erc20Abi,
          functionName: "approve",
          args: [marketWETHAddress, parseEther("0.05")],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: marketWETHAddress,
          abi: marketAbi,
          functionName: "deposit",
          gas: 6_666_666n,
          args: [parseEther("0.05"), withdrawer],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: withdrawer,
          abi: upgradeableModularAccountAbi,
          functionName: "executeBatch",
          gas: 6_666_666n,
          args: [
            [0, 1, 2].map(() =>
              call(
                encodeFunctionData({
                  abi: exaPluginAbi,
                  functionName: "propose",
                  args: [
                    marketWETHAddress,
                    parseEther("0.01"),
                    ProposalType.Withdraw,
                    encodeAbiParameters([{ type: "address" }], [receiver]),
                  ],
                }),
              ),
            ),
          ],
        }),
      });
      await anvilClient.mine({ blocks: 1, interval: proposalManager.delay[anvil.id] });
      const receipt = await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: withdrawer,
          abi: upgradeableModularAccountAbi,
          functionName: "executeBatch",
          gas: 6_666_666n,
          args: [[call(encodeFunctionData({ abi: exaPluginAbi, functionName: "executeProposal", args: [0n] }))]],
        }),
      });
      const batched = await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: withdrawer,
          abi: upgradeableModularAccountAbi,
          functionName: "executeBatch",
          gas: 6_666_666n,
          args: [
            [
              call(encodeFunctionData({ abi: exaPluginAbi, functionName: "setProposalNonce", args: [1n] })),
              call(encodeFunctionData({ abi: exaPluginAbi, functionName: "executeProposal", args: [1n] })),
            ],
          ],
        }),
      });
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: withdrawer,
          abi: upgradeableModularAccountAbi,
          functionName: "execute",
          gas: 6_666_666n,
          args: [
            withdrawer,
            0n,
            encodeFunctionData({ abi: exaPluginAbi, functionName: "setProposalNonce", args: [2n] }),
          ],
        }),
      });
      const direct = await anvilClient.waitForTransactionReceipt({
        hash: await walletClient.sendTransaction({
          to: withdrawer,
          gas: 6_666_666n,
          data: concatHex([
            encodeFunctionData({ abi: exaPluginAbi, functionName: "executeProposal", args: [2n] }),
            padHex("0x8021", { size: 32 }),
          ]),
        }),
      });
      const withdraws = [receipt, batched, direct].flatMap(({ logs }) =>
        parseEventLogs({ abi: marketAbi, eventName: "Withdraw", logs }),
      );
      const timestamps = await Promise.all(
        withdraws.map(({ blockNumber }) =>
          anvilClient.getBlock({ blockNumber }).then(({ timestamp }) => new Date(Number(timestamp) * 1000)),
        ),
      );
      await indexed(direct.blockNumber);

      const response = await appClient.index.$get(
        { query: { include: "sent" } },
        { headers: { "test-credential-id": owner.account.address } },
      );

      expect(withdraws).toHaveLength(3);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(
        withdraws
          .map(({ blockNumber, transactionIndex, logIndex, transactionHash }, index) => ({
            id: `${chain.id}:${blockNumber}:${transactionIndex}:${logIndex}`,
            type: "sent",
            currency: "WETH",
            amount: 0.01,
            usdAmount: 25,
            receiver,
            transactionHash,
            timestamp: timestamps[index]?.toISOString(),
          }))
          .toReversed(),
      );
      expect(captureException).not.toHaveBeenCalled();
    });
  });

  it("returns everything", async () => {
    const response = await appClient.index.$get({}, { headers: { "test-credential-id": "bob" } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject(
      expect.arrayContaining([
        expect.objectContaining({ type: "received" }),
        expect.objectContaining({ type: "sent" }),
        expect.objectContaining({ type: "repay" }),
        expect.objectContaining({ type: "card" }),
        expect.objectContaining({ type: "panda" }),
      ]),
    );
  });

  describe("declined transactions", () => {
    it("parses declined transaction with created action", () => {
      const result = safeParse(PandaActivity, {
        type: "panda",
        hashes: [zeroHash],
        borrows: [null],
        bodies: [
          {
            action: "created",
            createdAt: "2024-01-15T10:30:00.000Z",
            status: "declined",
            reason: "insufficient funds",
            body: {
              id: "declined-tx-1",
              spend: { ...spendTemplate, amount: 1000, localAmount: 1000, localCurrency: "usd" },
            },
          },
        ],
      });

      expect(result.success).toBe(true);
      assert.ok(result.success);
      expect(result.output).toStrictEqual({
        id: "declined-tx-1",
        type: "panda",
        status: "declined",
        reason: "insufficient funds",
        currency: "USD",
        amount: 10,
        usdAmount: 10,
        merchant: {
          name: "once",
          city: "Buenos Aires",
          country: "ARG",
          icon: undefined,
          mcc: "once",
          state: "",
        },
        markup: { low: 0.029, high: 0.179 },
        operations: [],
        timestamp: "2024-01-15T10:30:00.000Z",
      });
    });

    it.each([
      ["blocked mcc", "transaction declined", "this merchant is not accepted"],
      [
        "advertising services (mcc 7311) transaction velocity limit reached, more than 40 transactions were attempted within a 24-hour period",
        "transaction declined",
        "advertising limit reached",
      ],
      [
        "atm (mcc 6011) transaction velocity limit reached, more than 3 transactions were attempted within a 24-hour period",
        "transaction declined",
        "atm limit reached",
      ],
      [
        "automatic fuel dispenser velocity limit reached, more than 2 transactions were attempted within a 3-day period",
        "transaction declined",
        "fuel limit reached",
      ],
      [
        "block atm (mcc 6011) transaction exceeding 250.00 usd",
        "transaction declined",
        "atm limit reached. maximum 250 usd per transaction.",
      ],
      ["card spending limit exceeded", "transaction declined", "card limit exceeded"],
      ["invalid pin attempt limit exceeded", "too many invalid pin attempts", "too many invalid pin attempts"],
      ["webhook declined", "webhook declined", "transaction declined"],
    ])("maps raw %s over stored reason %s", (declinedReason, storedReason, reason) => {
      const result = safeParse(PandaActivity, {
        type: "panda",
        hashes: [zeroHash],
        borrows: [null],
        bodies: [
          {
            action: "created",
            createdAt: "2024-01-15T10:30:00.000Z",
            status: "declined",
            reason: storedReason,
            body: {
              id: "declined-tx-raw-reason",
              spend: { ...spendTemplate, declinedReason },
            },
          },
        ],
      });

      expect(result.success).toBe(true);
      assert.ok(result.success);
      expect(result.output.reason).toBe(reason);
    });

    it("uses the raw reason for an unknown decline", () => {
      const result = safeParse(PandaActivity, {
        type: "panda",
        hashes: [zeroHash],
        borrows: [null],
        bodies: [
          {
            action: "created",
            createdAt: "2024-01-15T10:30:00.000Z",
            status: "declined",
            body: {
              id: "declined-tx-unknown-reason",
              spend: { ...spendTemplate, declinedReason: "unknown provider decline" },
            },
          },
        ],
      });

      expect(result.success).toBe(true);
      assert.ok(result.success);
      expect(result.output.reason).toBe("unknown provider decline");
    });

    it("hides a legacy webhook decline without a requested operation", () => {
      const result = safeParse(PandaActivity, {
        type: "panda",
        hashes: [zeroHash],
        borrows: [null],
        bodies: [
          {
            action: "created",
            createdAt: "2024-01-15T10:30:00.000Z",
            status: "declined",
            reason: "webhook declined",
            body: {
              id: "declined-tx-legacy-webhook",
              spend: { ...spendTemplate },
            },
          },
        ],
      });

      expect(result.success).toBe(true);
      assert.ok(result.success);
      expect(result.output.reason).toBe("transaction declined");
    });

    it.each(["webhook declined", "Webhook Declined [v3-correlation]"])(
      "uses the requested raw reason for a %s created operation",
      (declinedReason) => {
        const result = safeParse(PandaActivity, {
          type: "panda",
          hashes: [zeroHash, zeroHash],
          borrows: [null, null],
          bodies: [
            {
              action: "requested",
              createdAt: "2024-01-15T10:59:00.000Z",
              status: "declined",
              body: {
                id: "declined-tx-local-reason",
                spend: { ...spendTemplate, declinedReason: "frozenCard" },
              },
            },
            {
              action: "created",
              createdAt: "2024-01-15T11:00:00.000Z",
              status: "declined",
              body: {
                id: "declined-tx-local-reason",
                spend: { ...spendTemplate, declinedReason },
              },
            },
          ],
        });

        expect(result.success).toBe(true);
        assert.ok(result.success);
        expect(result.output.reason).toBe("frozen card");
      },
    );

    it("ignores a non-declined requested operation when finding a decline reason", () => {
      const result = safeParse(PandaActivity, {
        type: "panda",
        hashes: [zeroHash],
        borrows: [null],
        bodies: [
          {
            action: "created",
            createdAt: "2024-01-15T11:00:00.000Z",
            status: "declined",
            body: {
              id: "declined-tx-pending-request",
              spend: { ...spendTemplate, status: "declined", declinedReason: "webhook declined" },
            },
          },
          {
            action: "requested",
            status: "pending",
            createdAt: "2024-01-15T10:59:00.000Z",
            body: {
              id: "declined-tx-pending-request",
              spend: { ...spendTemplate, status: "pending" },
            },
          },
        ],
      });

      expect(result.success).toBe(true);
      assert.ok(result.success);
      expect(result.output.reason).toBe("transaction declined");
    });

    it("hides an unknown local requested reason", () => {
      const result = safeParse(PandaActivity, {
        type: "panda",
        hashes: [zeroHash, zeroHash],
        borrows: [null, null],
        bodies: [
          {
            action: "requested",
            createdAt: "2024-01-15T10:59:00.000Z",
            status: "declined",
            body: {
              id: "declined-tx-local-unknown",
              spend: { ...spendTemplate, declinedReason: "bad collection" },
            },
          },
          {
            action: "created",
            createdAt: "2024-01-15T11:00:00.000Z",
            status: "declined",
            body: {
              id: "declined-tx-local-unknown",
              spend: { ...spendTemplate, status: "declined", declinedReason: "webhook declined" },
            },
          },
        ],
      });

      expect(result.success).toBe(true);
      assert.ok(result.success);
      expect(result.output.reason).toBe("transaction declined");
    });

    it("parses declined transaction with requested action alongside created", () => {
      const result = safeParse(PandaActivity, {
        type: "panda",
        hashes: [zeroHash, zeroHash],
        borrows: [null, null],
        bodies: [
          {
            action: "created",
            createdAt: "2024-01-15T11:00:00.000Z",
            status: "declined",
            reason: "merchant blocked",
            body: {
              id: "declined-tx-2",
              spend: { ...spendTemplate, amount: 500, localAmount: 500, localCurrency: "usd" },
            },
          },
          {
            action: "requested",
            createdAt: "2024-01-15T10:59:00.000Z",
            status: "declined",
            reason: "merchant blocked",
            body: {
              id: "declined-tx-2",
              spend: { ...spendTemplate, amount: 500, localAmount: 500, localCurrency: "usd" },
            },
          },
        ],
      });

      expect(result.success).toBe(true);
      assert.ok(result.success);
      expect(result.output).toStrictEqual({
        id: "declined-tx-2",
        type: "panda",
        status: "declined",
        reason: "merchant blocked",
        currency: "USD",
        amount: 5,
        usdAmount: 5,
        merchant: {
          name: "once",
          city: "Buenos Aires",
          country: "ARG",
          icon: undefined,
          mcc: "once",
          state: "",
        },
        markup: { low: 0.029, high: 0.179 },
        operations: [],
        timestamp: "2024-01-15T11:00:00.000Z",
      });
    });
  });
});

describe("plugin 1.0.0", () => {
  const owner = createWalletClient({ chain, transport: http(), account: privateKeyToAccount(generatePrivateKey()) });
  const factory = parse(Address, factories.legacy.at(-1));
  const account100 = deriveAddress(factory, { x: padHex(owner.account.address), y: zeroHash });
  let release: Address;

  beforeAll(async () => {
    const keeper = wallet(privateKeyToAccount(padHex("0x69")));
    const withdraw = async (amount: bigint, receiver: Hex, type = ProposalType.Withdraw, nonce = 0n) => {
      await anvilClient.waitForTransactionReceipt({
        hash: await owner.writeContract({
          address: account100,
          abi: upgradeableModularAccountAbi,
          functionName: "executeBatch",
          args: [
            [
              {
                target: account100,
                value: 0n,
                data: encodeFunctionData({
                  abi: exaPluginAbi,
                  functionName: "propose",
                  args: [marketWETHAddress, amount, type, encodeAbiParameters([{ type: "address" }], [receiver])],
                }),
              },
            ],
          ],
        }),
      });
      await anvilClient.mine({ blocks: 1, interval: proposalManager.delay[anvil.id] });
      await keeper.exaSend(
        { name: "execute proposal", op: "exa.execute" },
        { address: account100, abi: exaPluginAbi, functionName: "executeProposal", args: [nonce] },
      );
    };
    await Promise.all([
      database
        .insert(credentials)
        .values([{ id: account100, publicKey: new Uint8Array(), account: account100, factory }]),
      keeper.exaSend(
        { name: "create account", op: "exa.account" },
        {
          address: factory,
          abi: exaAccountFactoryAbi,
          functionName: "createAccount",
          args: [0n, [{ x: hexToBigInt(owner.account.address), y: 0n }]],
        },
      ),
      anvilClient.setBalance({ address: owner.account.address, value: 10n ** 24n }),
      anvilClient.setBalance({ address: account100, value: 10n ** 18n }),
    ]);
    await keeper.exaSend(
      { name: "poke", op: "exa.poke" },
      { address: account100, abi: exaPluginAbi, functionName: "pokeETH" },
    );
    release = await publicClient
      .readContract({ address: account100, abi: upgradeableModularAccountAbi, functionName: "getInstalledPlugins" })
      .then(([plugin]) => parse(Address, plugin));
    await withdraw(10n ** 16n, padHex("0x69", { size: 20 }));
    await keeper.exaSend(
      { name: "skip nonce", op: "exa.nonce" },
      { address: account100, abi: exaPluginAbi, functionName: "setProposalNonce", args: [1n] },
    );
    const currentProposalManager = await publicClient.readContract({
      address: exaPluginAddress,
      abi: exaPluginAbi,
      functionName: "proposalManager",
    });
    await anvilClient.waitForTransactionReceipt({
      hash: await anvilClient.writeContract({
        address: currentProposalManager,
        abi: proposalManagerAbi,
        functionName: "grantRole",
        args: [keccak256(toHex("PROPOSER_ROLE")), release],
        account: null,
      }),
    });
    await anvilClient.waitForTransactionReceipt({
      hash: await anvilClient.writeContract({
        address: release,
        abi: exaPluginAbi,
        functionName: "setProposalManager",
        args: [currentProposalManager],
        account: null,
      }),
    });
    await anvilClient.waitForTransactionReceipt({
      hash: await owner.writeContract({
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
                  release,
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
                  exaPluginAddress,
                  keccak256(
                    encodeAbiParameters(getAbiItem({ abi: exaPluginAbi, name: "pluginManifest" }).outputs, [
                      await publicClient.readContract({
                        address: exaPluginAddress,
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
    await withdraw(2n * 10n ** 16n, padHex("0x420", { size: 20 }));
    await withdraw(3n * 10n ** 16n, padHex("0x4200", { size: 20 }), ProposalType.Redeem, 1n);
    const head = Number(await anvilClient.getBlockNumber({ cacheTime: 0 }));
    await vi.waitFor(
      async () => {
        const status = (await fetch("http://localhost:42069/status").then((response) => response.json())) as Record<
          string,
          { block: { number: number } }
        >;
        assert.ok((status[chain.name]?.block.number ?? -1) >= head, "indexer behind");
      },
      { timeout: 30_000 },
    );
  });

  it("returns withdraws proposed on the proposal manager each plugin had when executing", async () => {
    const readContract = vi.spyOn(publicClient, "readContract");

    const response = await appClient.index.$get(
      { query: { include: "sent" } },
      { headers: { "test-credential-id": account100 } },
    );

    expect(response.status).toBe(200);
    const withdraws = await anvilClient
      .getContractEvents({
        abi: marketAbi,
        eventName: "Withdraw",
        address: marketWETHAddress,
        args: { owner: account100 },
        toBlock: "latest",
        fromBlock: 0n,
        strict: true,
      })
      .then((logs) => logs.toReversed());
    const [redeem] = withdraws;
    assert.ok(redeem, "expected a redeem withdraw event");
    expect(redeem.args.shares).toBe(3n * 10n ** 16n);
    await expect(response.json()).resolves.toStrictEqual(
      await Promise.all(
        [
          {
            amount: Number(redeem.args.assets) / 1e18,
            usdAmount: Number(redeem.args.assets * 2500n) / 1e18,
            receiver: padHex("0x4200", { size: 20 }),
          },
          { amount: 0.02, usdAmount: 50, receiver: padHex("0x420", { size: 20 }) },
          { amount: 0.01, usdAmount: 25, receiver: padHex("0x69", { size: 20 }) },
        ].map(async (sent, index) => {
          const log = withdraws[index];
          assert.ok(log, "expected a withdraw event");
          return {
            id: `${chain.id}:${log.blockNumber}:${log.transactionIndex}:${log.logIndex}`,
            type: "sent",
            currency: "WETH",
            ...sent,
            transactionHash: log.transactionHash,
            timestamp: await anvilClient
              .getBlock({ blockNumber: log.blockNumber })
              .then(({ timestamp }) => new Date(Number(timestamp) * 1000).toISOString()),
          };
        }),
      ),
    );
    expect(readContract).not.toHaveBeenCalled();
    expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account100 });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("keeps both plugins as exa plugins after the upgrade", async () => {
    const [uninstalled] = await anvilClient.getContractEvents({
      address: account100,
      abi: upgradeableModularAccountAbi,
      eventName: "PluginUninstalled",
      args: { plugin: release },
      fromBlock: 0n,
      strict: true,
    });
    assert.ok(uninstalled, "expected a PluginUninstalled event");

    await expect(
      database
        .select({ address: indexer.plugins.address, uninstalled: indexer.plugins.uninstalled })
        .from(indexer.plugins)
        .innerJoin(
          indexer.exaPlugins,
          and(
            eq(indexer.exaPlugins.chainId, indexer.plugins.chainId),
            eq(indexer.exaPlugins.address, indexer.plugins.address),
          ),
        )
        .where(and(eq(indexer.plugins.chainId, chain.id), eq(indexer.plugins.account, account100.toLowerCase() as Hex)))
        .orderBy(desc(indexer.plugins.block), desc(indexer.plugins.logIndex)),
    ).resolves.toStrictEqual([
      { address: exaPluginAddress.toLowerCase(), uninstalled: null },
      { address: release.toLowerCase(), uninstalled: uninstalled.blockNumber },
    ]);
  });
});

const mocks = vi.hoisted(() => ({ isBase: vi.fn<(base: boolean) => boolean>((base) => base) }));

vi.mock("@sentry/node", { spy: true });
vi.mock("../../utils/Statement", { spy: true });
vi.mock("../../utils/panda", { spy: true });
vi.mock("@exactly/common/generated/chain", async (importOriginal) => {
  const original = await importOriginal<typeof C>();
  return {
    ...original,
    get isBase() {
      return mocks.isBase(original.isBase);
    },
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  mocks.isBase.mockReset();
});

const spendTemplate = {
  amount: 1e4,
  authorizedAmount: 11,
  authorizationMethod: "Normal presentment",
  cardId: "ea4dd7e7-0774-431f-9871-5e4da9322505",
  cardType: "virtual",
  currency: "usd",
  enrichedMerchantIcon: "https://storage.googleapis.com/icon/icon.png",
  localAmount: 1e4,
  localCurrency: "ARS",
  merchantCategory: "once - once",
  merchantCategoryCode: "once",
  merchantCity: "Buenos Aires",
  merchantCountry: "ARG",
  merchantName: "once",
  status: "pending",
  userEmail: "nic@exact.ly",
  userFirstName: "ALEXANDER J",
  userId: "f5eb6ea9-e9ba-4e2f-b16a-94a99f32385c",
  userLastName: "SAMPLEapproved",
};

async function metadata(address: Hex, client: PublicClient = anvilClient) {
  const [symbol, decimals] = await Promise.all([
    client.readContract({ address, abi: erc20Abi, functionName: "symbol" }),
    client.readContract({ address, abi: erc20Abi, functionName: "decimals" }),
  ]);
  return { symbol, decimals };
}

async function assetPrice(asset: Hex, blockNumber: bigint, client: PublicClient = anvilClient) {
  const all = await client.readContract({ address: auditorAddress, abi: auditorAbi, functionName: "allMarkets" });
  const assets = await Promise.all(
    all.map((address) => client.readContract({ address, abi: marketAbi, functionName: "asset" })),
  );
  const market = all[assets.indexOf(asset)];
  assert.ok(market, "expected a market");
  const priceFeed = await client
    .readContract({ address: auditorAddress, abi: auditorAbi, functionName: "markets", args: [market] })
    .then((data) => data[4]);
  return client.readContract({
    address: auditorAddress,
    abi: auditorAbi,
    functionName: "assetPrice",
    args: [priceFeed],
    blockNumber,
  });
}

async function marketMetadata(market: Hex, blockNumber: bigint) {
  const [symbol, decimals, priceFeed] = await Promise.all([
    anvilClient.readContract({ address: market, abi: marketAbi, functionName: "symbol" }),
    anvilClient.readContract({ address: market, abi: marketAbi, functionName: "decimals" }),
    anvilClient
      .readContract({ address: auditorAddress, abi: auditorAbi, functionName: "markets", args: [market] })
      .then((data) => data[4]),
  ]);
  return {
    symbol: symbol.slice(3),
    decimals,
    usdPrice: await anvilClient.readContract({
      address: auditorAddress,
      abi: auditorAbi,
      functionName: "assetPrice",
      args: [priceFeed],
      blockNumber,
    }),
  };
}

function retried(createdAt: number) {
  return {
    id: "retried-event",
    chainId: chain.id,
    action: "created",
    resource: "transaction",
    createdAt: new Date(createdAt).toISOString(),
    body: {
      id: "retried",
      type: "spend",
      spend: { ...spendTemplate, amount: 23_253, localAmount: 23_253, localCurrency: "usd" },
    },
  };
}

function payNonce(code: string) {
  return BigInt(encodeNonceKey(code)) << 64n;
}

async function mineBeyond(
  client: {
    getBlockNumber: (parameters: { cacheTime: number }) => Promise<bigint>;
    mine: (parameters: { blocks: number }) => Promise<void>;
  },
  block: bigint,
) {
  const current = await client.getBlockNumber({ cacheTime: 0 });
  if (current > block) return 0;
  const blocks = Number(block - current) + 1;
  await client.mine({ blocks });
  return blocks;
}

async function indexed(block: bigint) {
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
}

function nonEVMSend(destinationChainId: bigint, nonEVMReceiver: Hex) {
  return parse(BridgeActivity, {
    block: 1n,
    timestamp: 0n,
    hash: zeroHash,
    transactionIndex: 0,
    logIndex: 0,
    chainId: 10,
    assets: 10n ** 6n,
    token: { symbol: "USDC", decimals: 6 },
    usdPrice: null,
    bridge: "across",
    receiver: "0x11f111f111f111F111f111F111F111f111f111F1",
    nonEVMReceiver,
    destinationChainId,
  }).nonEVMReceiver;
}

async function keeperContract(plugin: Hex) {
  const address = await multicall(anvilClient);
  await anvilClient.waitForTransactionReceipt({
    hash: await anvilClient.writeContract({
      address: plugin,
      abi: exaPluginAbi,
      functionName: "grantRole",
      args: [keccak256(toHex("KEEPER_ROLE")), address],
      account: null,
    }),
  });
  return address;
}

async function multicall(client: {
  call: (parameters: { data: Hex }) => Promise<{ data?: Hex }>;
  setCode: (parameters: { address: Hex; bytecode: Hex }) => Promise<void>;
}) {
  let data: Hex | undefined;
  await createPublicClient({
    transport: custom({
      request({ method, params }: { method: string; params: [{ data: Hex }] }) {
        if (method === "eth_call") data = params[0].data;
        throw new Error("captured");
      },
    }),
  }).multicall({
    contracts: [{ address: zeroAddress, abi: multicall3Abi, functionName: "getCurrentBlockTimestamp" }],
    deployless: true,
  });
  if (!data) throw new Error("missing deployless call");
  const [code] = decodeAbiParameters(
    parseAbiParameters("bytes, bytes"),
    `0x${data.slice(deploylessCallViaBytecodeBytecode.length)}`,
  );
  const { data: bytecode } = await client.call({ data: code });
  if (!bytecode) throw new Error("missing multicall3 code");
  const address = padHex("0xca11", { size: 20 });
  await client.setCode({ address, bytecode });
  return address;
}

let remoteBorrowed: ReturnType<typeof borrowRemote> | undefined;
function remoteBorrow() {
  remoteBorrowed ??= borrowRemote();
  return remoteBorrowed;
}

async function borrowRemote() {
  const remote = alchemyChains.get(moonbeamDev.id) as Chain;
  const reader = clients.get(moonbeamDev.id);
  const exaPreviewer = networks.get(moonbeamDev.id)?.exaPreviewer;
  assert.ok(reader && exaPreviewer, "expected remote network");
  const keeper = createWalletClient({ chain: remote, transport: http(), account: walletClient.account });
  const mined = async (hash: Promise<Hash>) => {
    const receipt = await reader.waitForTransactionReceipt({ hash: await hash });
    expect(receipt.status).toBe("success");
    return receipt;
  };
  const owner = privateKeyToAddress(generatePrivateKey());
  const borrower = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner), y: zeroHash });
  await database.insert(credentials).values({
    id: "remote-borrower",
    publicKey: new Uint8Array(),
    account: borrower,
    factory: exaAccountFactoryAddress,
  });
  await database
    .insert(cards)
    .values({ id: "remote-borrower-card", credentialId: "remote-borrower", tenant: "OP", lastFour: "7272", mode: 1 });
  const { firewall, issuerCheckers } = await reader.readContract({
    address: exaPreviewer,
    abi: exaPreviewerAbi,
    functionName: "discover",
    args: [factories.versions],
  });
  await mined(
    keeper.writeContract({ address: firewall, abi: firewallAbi, functionName: "allow", args: [borrower, true] }),
  );
  await mined(
    keeper.writeContract({
      address: exaAccountFactoryAddress,
      abi: exaAccountFactoryAbi,
      functionName: "createAccount",
      args: [0n, [{ x: hexToBigInt(owner), y: 0n }]],
    }),
  );
  await mined(
    keeper.writeContract({
      address: usdcAddress,
      abi: parseAbi(["function mint(address, uint256)"]),
      functionName: "mint",
      args: [borrower, 100_000_000n],
    }),
  );
  await mined(
    keeper.writeContract({ address: borrower, abi: exaPluginAbi, functionName: "poke", args: [marketUSDCAddress] }),
  );
  const { timestamp } = await reader.getBlock({ blockTag: "latest" });
  const statement = timestamp - (timestamp % BigInt(MATURITY_INTERVAL)) + BigInt(MATURITY_INTERVAL);
  const receipt = await mined(
    keeper.writeContract({
      address: borrower,
      abi: exaPluginAbi,
      functionName: "collectCredit",
      args: [
        statement,
        1_000_003n,
        timestamp,
        await signIssuerOp(
          { account: borrower, amount: 1_000_003n, timestamp: Number(timestamp) },
          privateKeyToAccount(padHex("0x420")),
          issuerCheckers.at(-1),
          moonbeamDev.id,
        ),
      ],
    }),
  );
  const { timestamp: collected } = await reader.getBlock({ blockNumber: receipt.blockNumber });
  const events = parseEventLogs({ abi: marketAbi, eventName: "BorrowAtMaturity", logs: receipt.logs }).map(
    ({ args: { maturity, assets, fee } }) => ({ maturity, assets, fee }),
  );
  expect(events).toHaveLength(1);
  return {
    credentialId: "remote-borrower",
    cardId: "remote-borrower-card",
    receipt,
    statement,
    borrows: [{ timestamp: collected, events }],
  };
}
