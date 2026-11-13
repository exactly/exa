import { and, asc, desc, eq } from "drizzle-orm";
import assert from "node:assert";
import {
  concatHex,
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  getAbiItem,
  getAddress,
  hexToBigInt,
  http,
  keccak256,
  numberToHex,
  padHex,
  parseEventLogs,
  toEventSelector,
  zeroHash,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount, privateKeyToAddress } from "viem/accounts";
import { anvil } from "viem/chains";
import { describe, expect, it, vi } from "vitest";

import deriveAddress from "@exactly/common/deriveAddress";
import {
  auditorAbi,
  auditorAddress,
  exaAccountFactoryAbi,
  exaAccountFactoryAddress,
  exaPluginAbi,
  exaPluginAddress,
  factories,
  marketAbi,
  marketUSDCAddress,
  mockPluginAddress,
  proposalManagerAbi,
  upgradeableModularAccountAbi,
  usdcAddress,
  webauthnOwnerPluginAbi,
} from "@exactly/common/generated/chain";

import { chains } from "./anvil";
import anvilClient from "./anvilClient";
import database from "../database";
import { accounts, collectors, delays, deposits, exaPlugins, markets, owners, plugins } from "../database/indexer";

const account = deriveAddress(exaAccountFactoryAddress, {
  x: padHex(privateKeyToAddress(padHex("0xb0b"))),
  y: zeroHash,
});

describe("indexer", () => {
  it("indexes accounts and their exa plugins", async () => {
    const [initialized] = await anvilClient.getContractEvents({
      address: exaAccountFactoryAddress,
      abi: exaAccountFactoryAbi,
      eventName: "ExaAccountInitialized",
      args: { account },
      fromBlock: 0n,
      strict: true,
    });
    assert.ok(initialized, "expected an ExaAccountInitialized event");
    const [{ timestamp }, owner, installed] = await Promise.all([
      anvilClient.getBlock({ blockNumber: initialized.blockNumber }),
      anvilClient.readContract({
        address: exaAccountFactoryAddress,
        abi: exaAccountFactoryAbi,
        functionName: "WEBAUTHN_OWNER_PLUGIN",
      }),
      anvilClient
        .getContractEvents({
          address: account,
          abi: upgradeableModularAccountAbi,
          eventName: "PluginInstalled",
          fromBlock: initialized.blockNumber,
          toBlock: initialized.blockNumber,
          strict: true,
        })
        .then((logs) => logs.find(({ args }) => args.plugin === exaPluginAddress)),
    ]);
    assert.ok(installed, "expected the exa plugin to be installed");

    await expect(
      database
        .select()
        .from(accounts)
        .where(and(eq(accounts.chainId, anvil.id), eq(accounts.address, account.toLowerCase() as Hex))),
    ).resolves.toStrictEqual([
      {
        chainId: anvil.id,
        address: account.toLowerCase(),
        factory: exaAccountFactoryAddress.toLowerCase(),
        owner: owner.toLowerCase(),
        plugin: exaPluginAddress.toLowerCase(),
        block: initialized.blockNumber,
        timestamp,
      },
    ]);
    await expect(
      database
        .select()
        .from(plugins)
        .where(and(eq(plugins.chainId, anvil.id), eq(plugins.account, account.toLowerCase() as Hex))),
    ).resolves.toStrictEqual([
      {
        chainId: anvil.id,
        account: account.toLowerCase(),
        address: exaPluginAddress.toLowerCase(),
        block: initialized.blockNumber,
        timestamp,
        logIndex: installed.logIndex,
        uninstalled: null,
      },
    ]);
    await expect(
      database
        .select()
        .from(exaPlugins)
        .where(and(eq(exaPlugins.chainId, anvil.id), eq(exaPlugins.address, exaPluginAddress.toLowerCase() as Hex))),
    ).resolves.toStrictEqual([{ chainId: anvil.id, address: exaPluginAddress.toLowerCase() }]);
  });

  it("indexes accounts of legacy factories without initialization events", async () => {
    const [legacy] = factories.legacy;
    assert.ok(legacy, "expected a legacy factory");
    const owner = privateKeyToAddress(generatePrivateKey());
    const legacyAccount = deriveAddress(legacy, { x: padHex(owner), y: zeroHash });
    const created = await anvilClient.waitForTransactionReceipt({
      hash: await anvilClient.writeContract({
        address: legacy,
        abi: exaAccountFactoryAbi,
        functionName: "createAccount",
        args: [0n, [{ x: hexToBigInt(owner), y: 0n }]],
        account: null,
      }),
    });
    expect(parseEventLogs({ abi: exaAccountFactoryAbi, logs: created.logs })).toStrictEqual([]);
    const [depositor] = await anvilClient.getAddresses();
    assert.ok(depositor, "expected an anvil account");
    await anvilClient.waitForTransactionReceipt({
      hash: await anvilClient.writeContract({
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
        args: [depositor, 1_000_000n],
        account: depositor,
      }),
    });
    await anvilClient.waitForTransactionReceipt({
      hash: await anvilClient.writeContract({
        address: usdcAddress,
        abi: erc20Abi,
        functionName: "approve",
        args: [marketUSDCAddress, 1_000_000n],
        account: depositor,
      }),
    });
    const deposit = await anvilClient.waitForTransactionReceipt({
      hash: await anvilClient.writeContract({
        address: marketUSDCAddress,
        abi: marketAbi,
        functionName: "deposit",
        args: [1_000_000n, legacyAccount],
        account: depositor,
        gas: 500_000n,
      }),
    });
    expect(deposit.status).toBe("success");
    const [{ timestamp }, ownerPlugin] = await Promise.all([
      anvilClient.getBlock({ blockNumber: created.blockNumber }),
      anvilClient.readContract({ address: legacy, abi: exaAccountFactoryAbi, functionName: "WEBAUTHN_OWNER_PLUGIN" }),
    ]);
    await indexed(deposit.blockNumber);

    await expect(
      database
        .select()
        .from(accounts)
        .where(and(eq(accounts.chainId, anvil.id), eq(accounts.address, legacyAccount.toLowerCase() as Hex))),
    ).resolves.toStrictEqual([
      {
        chainId: anvil.id,
        address: legacyAccount.toLowerCase(),
        factory: legacy.toLowerCase(),
        owner: ownerPlugin.toLowerCase(),
        plugin: exaPluginAddress.toLowerCase(),
        block: created.blockNumber,
        timestamp,
      },
    ]);
    await expect(
      database
        .select({ market: deposits.market, assets: deposits.assets })
        .from(deposits)
        .where(and(eq(deposits.chainId, anvil.id), eq(deposits.account, legacyAccount.toLowerCase() as Hex))),
    ).resolves.toStrictEqual([{ market: marketUSDCAddress.toLowerCase(), assets: 1_000_000n }]);
  });

  it("indexes owner additions and removals", async () => {
    const owner = createWalletClient({
      chain: anvil,
      transport: http(),
      account: privateKeyToAccount(generatePrivateKey()),
    });
    const wallet = createWalletClient({
      chain: anvil,
      transport: http(),
      account: privateKeyToAccount(generatePrivateKey()),
    });
    const passkey = { x: hexToBigInt(keccak256("0x01")), y: hexToBigInt(keccak256("0x02")) };
    const created = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.account.address), y: zeroHash });
    await Promise.all(
      [owner, wallet].map((client) => anvilClient.setBalance({ address: client.account.address, value: 10n ** 24n })),
    );
    const creation = await anvilClient.waitForTransactionReceipt({
      hash: await owner.writeContract({
        address: exaAccountFactoryAddress,
        abi: exaAccountFactoryAbi,
        functionName: "createAccount",
        args: [0n, [{ x: hexToBigInt(owner.account.address), y: 0n }]],
      }),
    });
    await indexed(creation.blockNumber);
    await expect(current(created)).resolves.toStrictEqual(await onchain(created));
    await expect(current(created)).resolves.toStrictEqual([
      { x: padHex(owner.account.address.toLowerCase() as Hex), y: zeroHash },
    ]);

    const replaced = await anvilClient.waitForTransactionReceipt({
      hash: await owner.writeContract({
        address: created,
        abi: webauthnOwnerPluginAbi,
        functionName: "updateOwnersPublicKeys",
        args: [
          [passkey, { x: hexToBigInt(wallet.account.address), y: 0n }],
          [{ x: hexToBigInt(owner.account.address), y: 0n }],
        ],
      }),
    });
    expect(replaced.status).toBe("success");
    await indexed(replaced.blockNumber);
    await expect(current(created)).resolves.toStrictEqual(await onchain(created));

    const removed = await anvilClient.waitForTransactionReceipt({
      hash: await wallet.writeContract({
        address: created,
        abi: webauthnOwnerPluginAbi,
        functionName: "updateOwners",
        args: [[], [wallet.account.address]],
      }),
    });
    expect(removed.status).toBe("success");
    await indexed(removed.blockNumber);
    await expect(current(created)).resolves.toStrictEqual(await onchain(created));
    await expect(current(created)).resolves.toStrictEqual([
      { x: numberToHex(passkey.x, { size: 32 }), y: numberToHex(passkey.y, { size: 32 }) },
    ]);
  });

  it("trusts plugins allowed by an exa plugin", async () => {
    const allowed = padHex("0xa110", { size: 20 });
    await anvilClient.waitForTransactionReceipt({
      hash: await anvilClient.writeContract({
        address: exaPluginAddress,
        abi: exaPluginAbi,
        functionName: "allowPlugin",
        args: [allowed, true],
        account: null,
      }),
    });

    await vi.waitFor(
      () =>
        expect(
          database
            .select()
            .from(exaPlugins)
            .where(and(eq(exaPlugins.chainId, anvil.id), eq(exaPlugins.address, allowed))),
        ).resolves.toStrictEqual([{ chainId: anvil.id, address: allowed }]),
      { timeout: 10_000 },
    );
  });

  it("keeps plugins installed after the creation block out of exa plugins", async () => {
    assert.ok(mockPluginAddress, "expected the mock plugin");
    const owner = createWalletClient({
      chain: anvil,
      transport: http(),
      account: privateKeyToAccount(generatePrivateKey()),
    });
    const created = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.account.address), y: zeroHash });
    await anvilClient.setBalance({ address: owner.account.address, value: 10n ** 24n });
    await anvilClient.waitForTransactionReceipt({
      hash: await owner.writeContract({
        address: exaAccountFactoryAddress,
        abi: exaAccountFactoryAbi,
        functionName: "createAccount",
        args: [0n, [{ x: hexToBigInt(owner.account.address), y: 0n }]],
      }),
    });
    const installed = await anvilClient.waitForTransactionReceipt({
      hash: await owner.writeContract({
        address: created,
        abi: upgradeableModularAccountAbi,
        functionName: "executeBatch",
        args: [[{ target: created, value: 0n, data: await installMock(mockPluginAddress) }]],
      }),
    });
    expect(installed.status).toBe("success");
    await indexed(installed.blockNumber);

    await expect(
      database
        .select({ address: plugins.address })
        .from(plugins)
        .where(and(eq(plugins.chainId, anvil.id), eq(plugins.account, created.toLowerCase() as Hex))),
    ).resolves.toStrictEqual(
      expect.arrayContaining([
        { address: exaPluginAddress.toLowerCase() },
        { address: mockPluginAddress.toLowerCase() },
      ]),
    );
    await expect(
      database
        .select()
        .from(exaPlugins)
        .where(and(eq(exaPlugins.chainId, anvil.id), eq(exaPlugins.address, mockPluginAddress.toLowerCase() as Hex))),
    ).resolves.toStrictEqual([]);
  });

  it("ignores plugins allowed by contracts that are not exa plugins", async () => {
    const allowed = padHex("0xa111", { size: 20 });
    const emitter = padHex("0xe111", { size: 20 });
    await anvilClient.setCode({ address: emitter, bytecode: "0x60603603806060600037604035602035600035836000a300" });
    const receipt = await anvilClient.waitForTransactionReceipt({
      hash: await anvilClient.sendTransaction({
        to: emitter,
        data: concatHex([
          toEventSelector(getAbiItem({ abi: exaPluginAbi, name: "PluginAllowed" })),
          padHex(allowed),
          padHex(emitter),
          encodeAbiParameters([{ type: "bool" }], [true]),
        ]),
        account: null,
      }),
    });
    expect(parseEventLogs({ abi: exaPluginAbi, eventName: "PluginAllowed", logs: receipt.logs })).toStrictEqual([
      {
        ...receipt.logs[0],
        address: emitter,
        eventName: "PluginAllowed",
        args: { plugin: getAddress(allowed), sender: getAddress(emitter), allowed: true },
      },
    ]);
    await indexed(receipt.blockNumber);

    await expect(
      database
        .select()
        .from(exaPlugins)
        .where(and(eq(exaPlugins.chainId, anvil.id), eq(exaPlugins.address, allowed))),
    ).resolves.toStrictEqual([]);
  });

  it.each(chains)("indexes the collector and the proposal manager delay on $name", async (chain) => {
    const client = createPublicClient({ chain, transport: http() });
    const [collector, proposalManager] = await Promise.all([
      client.readContract({ address: exaPluginAddress, abi: exaPluginAbi, functionName: "collector" }),
      client.readContract({ address: exaPluginAddress, abi: exaPluginAbi, functionName: "proposalManager" }),
    ]);
    const delay = await client.readContract({
      address: proposalManager,
      abi: proposalManagerAbi,
      functionName: "delay",
    });

    await expect(
      database
        .select({ address: collectors.address })
        .from(collectors)
        .where(and(eq(collectors.chainId, chain.id), eq(collectors.plugin, exaPluginAddress.toLowerCase() as Hex)))
        .orderBy(desc(collectors.block), desc(collectors.logIndex))
        .limit(1),
    ).resolves.toStrictEqual([{ address: collector.toLowerCase() }]);
    await expect(
      database
        .select({ delay: delays.delay })
        .from(delays)
        .where(and(eq(delays.chainId, chain.id), eq(delays.proposalManager, proposalManager.toLowerCase() as Hex))),
    ).resolves.toStrictEqual([{ delay }]);
  });
  it("indexes markets with their price feeds", async () => {
    const listed = await anvilClient.readContract({
      address: auditorAddress,
      abi: auditorAbi,
      functionName: "allMarkets",
    });
    const expected = await Promise.all(
      listed.map(async (market) => {
        const [asset, symbol, decimals, data] = await Promise.all([
          anvilClient.readContract({ address: market, abi: marketAbi, functionName: "asset" }),
          anvilClient.readContract({ address: market, abi: marketAbi, functionName: "symbol" }),
          anvilClient.readContract({ address: market, abi: marketAbi, functionName: "decimals" }),
          anvilClient.readContract({
            address: auditorAddress,
            abi: auditorAbi,
            functionName: "markets",
            args: [market],
          }),
        ]);
        return {
          chainId: anvil.id,
          address: market.toLowerCase(),
          asset: asset.toLowerCase(),
          symbol: symbol.slice(3),
          decimals,
          priceFeed: data[4].toLowerCase(),
        };
      }),
    );

    await expect(
      database.select().from(markets).where(eq(markets.chainId, anvil.id)).orderBy(asc(markets.address)),
    ).resolves.toStrictEqual(expected.toSorted((a, b) => a.address.localeCompare(b.address)));
  });
});

async function indexed(block: bigint) {
  await vi.waitFor(
    async () => {
      const status = (await fetch("http://localhost:42069/status").then((response) => response.json())) as Record<
        string,
        { block: { number: number } }
      >;
      expect(status[anvil.name]?.block.number).toBeGreaterThanOrEqual(Number(block));
    },
    { timeout: 30_000 },
  );
}

function current(address: Hex) {
  return database
    .select({ x: owners.x, y: owners.y })
    .from(owners)
    .where(and(eq(owners.chainId, anvil.id), eq(owners.account, address.toLowerCase() as Hex)))
    .orderBy(owners.x, owners.y);
}

async function onchain(address: Hex) {
  const plugin = await anvilClient.readContract({
    address: exaAccountFactoryAddress,
    abi: exaAccountFactoryAbi,
    functionName: "WEBAUTHN_OWNER_PLUGIN",
  });
  const keys = await anvilClient.readContract({
    address: plugin,
    abi: webauthnOwnerPluginAbi,
    functionName: "ownersPublicKeysOf",
    args: [address],
  });
  return keys
    .map(({ x, y }) => ({ x: numberToHex(x, { size: 32 }), y: numberToHex(y, { size: 32 }) }))
    .toSorted((a, b) => (a.x === b.x ? a.y.localeCompare(b.y) : a.x.localeCompare(b.x)));
}

async function installMock(plugin: Hex) {
  const manifest = await anvilClient.readContract({
    address: plugin,
    abi: exaPluginAbi,
    functionName: "pluginManifest",
  });
  return encodeFunctionData({
    abi: upgradeableModularAccountAbi,
    functionName: "installPlugin",
    args: [
      plugin,
      keccak256(encodeAbiParameters(getAbiItem({ abi: exaPluginAbi, name: "pluginManifest" }).outputs, [manifest])),
      "0x",
      [],
    ],
  });
}
