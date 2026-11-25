import "../mocks/alchemy";
import sendPushNotificationMock from "../mocks/onesignal";
import sardineCustomer from "../mocks/sardine";
import "../mocks/sentry";

import { captureException, setUser } from "@sentry/node";
import { Queue, type Job } from "bullmq";
import { eq } from "drizzle-orm";
import { testClient } from "hono/testing";
import { Redis } from "ioredis";
import { createHmac } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { v5 } from "uuid";
import { parse } from "valibot";
import {
  createTestClient,
  createWalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  getAddress,
  hexToBigInt,
  hexToBytes,
  http,
  keccak256,
  numberToHex,
  padHex,
  parseAbi,
  parseEther,
  parseEventLogs,
  toBytes,
  zeroAddress,
  zeroHash,
  type Address,
  type Hash,
  type Hex,
  type PrivateKeyAccount,
  type PublicClient,
  type TransactionReceipt,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { anvil, moonbeamDev } from "viem/chains";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import deriveAddress from "@exactly/common/deriveAddress";
import exaChain, {
  allowlists,
  auditorAbi,
  auditorAddress,
  chains,
  exaAccountFactoryAbi,
  exaAccountFactoryAddress,
  exaPluginAbi,
  exaPreviewerAbi,
  exaPreviewerAddress,
  firewallAbi,
  lifiURL,
  marketAbi,
  marketUSDCAddress,
  marketWETHAddress,
  upgradeableModularAccountAbi,
  usdcAddress,
  wethAddress,
} from "@exactly/common/generated/chain";
import ProposalType from "@exactly/common/ProposalType";
import { Address as AddressSchema } from "@exactly/common/validation";
import { MATURITY_INTERVAL } from "@exactly/lib";
import deploy from "@exactly/plugin/deploy.json";

import database, { credentials, transactions } from "../../database";
import activity from "../../hooks/activity";
import t, { f } from "../../i18n";
import createAlchemy, { activityChain, activityName, type Webhook } from "../../utils/alchemy";
import createOnesignal from "../../utils/onesignal";
import publicClient, { clients } from "../../utils/publicClient";
import createManteca from "../../utils/ramps/manteca";
import redis, { bullmq } from "../../utils/redis";
import createSardine from "../../utils/sardine";
import { name as pokeName } from "../../workers/poke/job";
import createPoke from "../../workers/poke/queue";
import anvilClient from "../anvilClient";
import listen from "../events";

import type { Job as Poke } from "../../workers/poke/job";
import type * as C from "@exactly/common/generated/chain";

const ETH = parse(AddressSchema, "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee");
const alchemy = createAlchemy("webhooks");
const manteca = createManteca("manteca", "https://manteca.test");
const onesignal = createOnesignal('{"2f79a35c-8b11-4725-84d8-fc096f3f216e":"onesignal"}');
const queue = createPoke(redis);
const poke = { ...queue, enqueue: vi.fn(queue.enqueue.bind(queue)) };

const activityHook = createHook();
const client = testClient(activityHook.app);
const appClient = {
  index: {
    $post(input: Parameters<typeof client.index.$post>[0]) {
      const body = JSON.stringify(input.json);
      return client.index.$post({
        ...input,
        header: {
          ...input.header,
          "x-alchemy-signature": createHmac("sha256", "activity").update(body).digest("hex"),
        },
      });
    },
  },
};

beforeAll(() => activityHook.ready);

afterAll(() => poke.close());

describe("address activity", () => {
  let owner: PrivateKeyAccount;
  let account: Address;

  beforeEach(async () => {
    poke.enqueue.mockReset();
    owner = privateKeyToAccount(generatePrivateKey());
    account = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.address), y: zeroHash });

    await database.insert(credentials).values([
      {
        id: account,
        publicKey: new Uint8Array(hexToBytes(owner.address)),
        account,
        factory: exaAccountFactoryAddress,
        salt: zeroAddress,
      },
    ]);
  });

  afterEach(async () => {
    const keys = await redis.keys("lifi:*");
    if (keys.length > 0) await redis.del(...keys);
  });

  it("fails when a supported network disappears before handling", async () => {
    const errorConsole = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.mocked(activityChain).mockReturnValueOnce(activityChain("ANVIL")).mockReturnValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined -- unreachable branch

    const response = await appClient.index.$post({
      ...activityPayload,
      json: {
        ...activityPayload.json,
        event: { ...activityPayload.json.event, activity: [...activityPayload.json.event.activity] },
      },
    });

    expect(response.status).toBe(500);
    expect(errorConsole).toHaveBeenCalledWith(expect.objectContaining({ message: "unsupported activity network" }));
    expect(poke.enqueue).not.toHaveBeenCalled();
  });

  it("reports activity on networks without a factory", async () => {
    const current = api();
    current.getWebhooks.mockResolvedValue([
      webhook("activity"),
      webhook("second", "ANVIL2"),
      webhook("zora", "ZORA_MAINNET"),
    ]); // cspell:ignore zora
    const hook = createHook(current);
    await hook.ready;

    const response = await deliver(hook.app, payload("zora", "ZORA_MAINNET"), "zora-key");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "no factory" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("activity without factory"), {
      level: "fatal",
      fingerprint: ["{{ default }}", "ZORA_MAINNET"],
    });
    expect(poke.enqueue).not.toHaveBeenCalled();
  });

  it("ignores transfers to unknown accounts", async () => {
    const sendPushNotification = sendPushNotificationMock;

    const response = await appClient.index.$post({
      ...activityPayload,
      json: {
        ...activityPayload.json,
        event: { ...activityPayload.json.event, activity: [...activityPayload.json.event.activity] },
      },
    });

    expect(response.status).toBe(200);
    expect(poke.enqueue).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
  });

  it("omits the formatted amount when value is 0", async () => {
    const sendPushNotification = sendPushNotificationMock;
    const chain = activityChain("ETH_MAINNET");
    if (!chain) throw new Error("missing mainnet");

    const response = await appClient.index.$post({
      ...activityPayload,
      json: {
        ...activityPayload.json,
        webhookId: "ETH_MAINNET",
        event: {
          ...activityPayload.json.event,
          network: "ETH_MAINNET",
          activity: [
            {
              ...activityPayload.json.event.activity[1],
              toAddress: account,
              value: 0,
              rawContract: { address: wethAddress as Address, rawValue: "0x1" },
            },
          ],
        },
      },
    });

    expect(poke.enqueue).toHaveBeenCalledExactlyOnceWith({
      account,
      assets: [wethAddress],
      chainId: chain.id,
      factory: exaAccountFactoryAddress,
      salt: zeroAddress,
      origin: "activity",
      publicKey: owner.address.toLowerCase(),
      source: null,
    });
    await vi.waitUntil(() => sendPushNotification.mock.calls.length > 0, 5000);
    expect(sendPushNotification).toHaveBeenCalledWith({
      userId: account,
      headings: t("Funds received"),
      contents: t("{{amount}} received", { amount: "WETH" }),
      idempotencyKey: v5(
        `https://exact.ly/activity/${chain.id}/${activityPayload.json.event.activity[1].hash}/token/${account}`,
        v5.URL,
      ),
    });
    expect(response.status).toBe(200);
  });

  it("queues eth when raw value is missing", async () => {
    const response = await appClient.index.$post({
      ...activityPayload,
      json: {
        ...activityPayload.json,
        event: {
          ...activityPayload.json.event,
          activity: [{ ...activityPayload.json.event.activity[0], toAddress: account, rawContract: {} }],
        },
      },
    });

    expect(poke.enqueue).toHaveBeenCalledExactlyOnceWith({
      account,
      assets: ["0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE"],
      chainId: 31_337,
      factory: exaAccountFactoryAddress,
      salt: zeroAddress,
      origin: "activity",
      publicKey: owner.address.toLowerCase(),
      source: null,
    });
    expect(response.status).toBe(200);
  });

  it("queues eth when raw value is empty", async () => {
    const response = await appClient.index.$post({
      ...activityPayload,
      json: {
        ...activityPayload.json,
        event: {
          ...activityPayload.json.event,
          activity: [
            { ...activityPayload.json.event.activity[0], toAddress: account, rawContract: { rawValue: "0x" } },
          ],
        },
      },
    });

    expect(poke.enqueue).toHaveBeenCalledExactlyOnceWith({
      account,
      assets: ["0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE"],
      chainId: 31_337,
      factory: exaAccountFactoryAddress,
      salt: zeroAddress,
      origin: "activity",
      publicKey: owner.address.toLowerCase(),
      source: null,
    });
    expect(response.status).toBe(200);
  });

  it("queues eth when value is missing", async () => {
    const { value: _, ...transfer } = activityPayload.json.event.activity[0];
    const response = await appClient.index.$post({
      ...activityPayload,
      json: {
        ...activityPayload.json,
        event: { ...activityPayload.json.event, activity: [{ ...transfer, toAddress: account }] },
      },
    });

    expect(poke.enqueue).toHaveBeenCalledExactlyOnceWith({
      account,
      assets: ["0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE"],
      chainId: 31_337,
      factory: exaAccountFactoryAddress,
      salt: zeroAddress,
      origin: "activity",
      publicKey: owner.address.toLowerCase(),
      source: null,
    });
    expect(response.status).toBe(200);
  });

  it("queues native coins other than eth", async () => {
    const bsc = activityChain("BNB_MAINNET");
    if (!bsc) throw new Error("missing BNB_MAINNET");
    const sendPushNotification = sendPushNotificationMock;
    mockLifiTokens({ [bsc.id]: [{ address: zeroAddress, priceUSD: "600" }] });

    const response = await appClient.index.$post({
      ...activityPayload,
      json: {
        ...activityPayload.json,
        webhookId: "BNB_MAINNET",
        event: {
          network: "BNB_MAINNET",
          activity: [
            {
              ...activityPayload.json.event.activity[0],
              toAddress: account,
              asset: "BNB",
              category: "internal",
              typeTraceAddress: "call_0",
              value: 2,
            },
          ],
        },
      },
    });

    await vi.waitUntil(() => sendPushNotification.mock.calls.length > 0 && sardineCustomer.mock.calls.length > 0, 5000);

    const { fromAddress, hash } = activityPayload.json.event.activity[0];
    const from = getAddress(fromAddress);
    const deposit = v5(`https://exact.ly/sardine/deposit/${bsc.id}/${hash}/call_0/${account}`, v5.URL);
    expect(sardineCustomer).toHaveBeenCalledExactlyOnceWith({
      flow: { id: deposit, name: "deposit", type: "transaction" },
      sessionKey: deposit,
      checkpoints: ["aml_crypto"],
      customer: { id: account },
      transaction: {
        id: `${bsc.id}/${hash}/call_0/${account}`,
        createdAtMillis: undefined,
        actionType: "deposit",
        amount: 2 * 600,
        currencyCode: "USD",
        itemCategory: "BNB",
        paymentMethod: {
          type: "crypto",
          crypto: { assetSymbol: "BNB", network: "binance_smart_chain", address: account, transactionHash: hash },
        },
      },
      counterparty: {
        id: from,
        paymentMethod: { type: "crypto", crypto: { network: "binance_smart_chain", address: from } },
      },
    });
    expect(poke.enqueue).toHaveBeenCalledExactlyOnceWith({
      account,
      assets: ["0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE"],
      chainId: bsc.id,
      factory: exaAccountFactoryAddress,
      salt: zeroAddress,
      origin: "activity",
      publicKey: owner.address.toLowerCase(),
      source: null,
    });
    expect(sendPushNotification).toHaveBeenCalledExactlyOnceWith({
      userId: account,
      headings: t("Funds received"),
      contents: t("{{amount}} received", { amount: { en: "2 BNB", es: "2 BNB", pt: "2 BNB" } }),
      idempotencyKey: v5(
        `https://exact.ly/activity/${bsc.id}/${activityPayload.json.event.activity[0].hash}/call_0/${account}`,
        v5.URL,
      ),
    });
    expect(captureException).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
  });

  it("queues tokens when value is missing", async () => {
    const { value: _, ...transfer } = activityPayload.json.event.activity[1];
    const response = await appClient.index.$post({
      ...activityPayload,
      json: {
        ...activityPayload.json,
        event: {
          ...activityPayload.json.event,
          activity: [
            {
              ...transfer,
              toAddress: account,
              rawContract: { ...transfer.rawContract, address: wethAddress },
            },
          ],
        },
      },
    });

    expect(poke.enqueue).toHaveBeenCalledExactlyOnceWith({
      account,
      assets: [wethAddress],
      chainId: 31_337,
      factory: exaAccountFactoryAddress,
      salt: zeroAddress,
      origin: "activity",
      publicKey: owner.address.toLowerCase(),
      source: null,
    });
    expect(response.status).toBe(200);
  });

  it("queues the card user of the account", async () => {
    await database
      .update(credentials)
      .set({ pandaId: `activity-${account}` })
      .where(eq(credentials.id, account));
    const response = await appClient.index.$post({
      ...activityPayload,
      json: {
        ...activityPayload.json,
        event: {
          ...activityPayload.json.event,
          activity: [
            {
              ...activityPayload.json.event.activity[1],
              toAddress: account,
              rawContract: { ...activityPayload.json.event.activity[1].rawContract, address: wethAddress },
            },
          ],
        },
      },
    });

    expect(poke.enqueue).toHaveBeenCalledExactlyOnceWith({
      account,
      assets: [wethAddress],
      chainId: 31_337,
      factory: exaAccountFactoryAddress,
      salt: zeroAddress,
      origin: "activity",
      pandaId: `activity-${account}`,
      publicKey: owner.address.toLowerCase(),
      source: null,
    });
    expect(response.status).toBe(200);
  });

  describe("with the shared poke queue", () => {
    const queued = createPoke(bullmq);
    const backlog = new Queue(pokeName, { connection: bullmq });
    const hook = createHook(alchemy, queued);

    beforeAll(() => hook.ready);

    afterAll(() => Promise.all([backlog.close(), queued.close()]));

    it("publishes the base program user of the account", async () => {
      const id = `${anvil.id}-${account}-${ETH}`;
      await database
        .update(credentials)
        .set({ pandaId: null, otherPandaId: `activity-base-${account}` })
        .where(eq(credentials.id, account));
      await anvilClient.setBalance({ address: account, value: parseEther("0.5") });
      const add = vi.spyOn(Queue.prototype, "add");
      onTestFinished(() => add.mockRestore());

      const response = await deliver(
        hook.app,
        JSON.stringify({
          ...activityPayload.json,
          event: {
            ...activityPayload.json.event,
            activity: [{ ...activityPayload.json.event.activity[0], toAddress: account }],
          },
        }),
        "activity",
      );

      expect(response.status).toBe(200);
      const jobs = await Promise.all(add.mock.results.map(({ value }) => value as Promise<Job<Poke>>));
      expect(jobs.filter((job) => job.id === id).map(({ data }) => data)).toEqual([
        {
          account,
          assets: [ETH],
          chainId: anvil.id,
          factory: exaAccountFactoryAddress,
          origin: "activity",
          otherPandaId: `activity-base-${account}`,
          publicKey: owner.address.toLowerCase(),
          salt: zeroAddress,
          source: null,
          sentryBaggage: expect.any(String) as string,
          sentryTrace: expect.any(String) as string,
        },
      ]);
      await backlog.remove(id).catch(() => undefined);
    });

    it("notifies yield and skips market shares on another protocol network", async () => {
      const network = chains.get(moonbeamDev.id);
      if (!network) throw new Error("missing network");
      const id = `${moonbeamDev.id}-${account}-${ETH}`;
      const eth = activityPayload.json.event.activity[0];
      const add = vi.spyOn(Queue.prototype, "add");
      onTestFinished(() => add.mockRestore());

      const response = await deliver(
        hook.app,
        JSON.stringify({
          ...activityPayload.json,
          createdAt: "2026-12-06T08:30:00.000Z",
          webhookId: "ANVIL2",
          event: {
            network: "ANVIL2",
            activity: [
              { ...eth, toAddress: account },
              {
                ...activityPayload.json.event.activity[1],
                toAddress: account,
                rawContract: { address: network.marketWETH, rawValue: "0x1" },
              },
            ],
          },
        }),
        "activity",
      );

      expect(response.status).toBe(200);
      const jobs = await Promise.all(add.mock.results.map(({ value }) => value as Promise<Job<Poke>>));
      expect(jobs.filter((job) => job.id === id).map(({ data }) => data)).toEqual([
        {
          account,
          assets: [ETH],
          chainId: moonbeamDev.id,
          factory: exaAccountFactoryAddress,
          origin: "activity",
          publicKey: owner.address.toLowerCase(),
          salt: zeroAddress,
          source: null,
          sentryBaggage: expect.any(String) as string,
          sentryTrace: expect.any(String) as string,
        },
      ]);
      expect(jobs.filter(({ data }) => data.account === account).map((job) => job.id)).toStrictEqual([id]);
      await backlog.remove(id).catch(() => undefined);
      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length > 0);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Funds received"),
        contents: t("{{amount}} received and instantly started earning yield", {
          amount: Object.fromEntries(
            Object.entries(f(eth.value)).map(([language, amount]) => [language, `${amount} ETH`]),
          ),
        }),
        idempotencyKey: v5(`https://exact.ly/activity/${moonbeamDev.id}/${eth.hash}/external/${account}`, v5.URL),
      });
      const remote = clients.get(moonbeamDev.id);
      if (!remote) throw new Error("missing client");
      const markets = await remote.readContract({
        address: network.exaPreviewer,
        functionName: "markets",
        abi: exaPreviewerAbi,
      });
      const usdPrice = markets.find(
        ({ market: address }) => getAddress(address) === getAddress(network.marketWETH),
      )?.usdPrice;
      if (usdPrice === undefined) throw new Error("missing weth market");
      const activityId = `${moonbeamDev.id}/${eth.hash}/external/${account}`;
      const deposit = v5(`https://exact.ly/sardine/deposit/${activityId}`, v5.URL);
      const from = getAddress(eth.fromAddress);
      await vi.waitUntil(() => sardineCustomer.mock.calls.length > 0, 5000);
      expect(sardineCustomer).toHaveBeenCalledExactlyOnceWith({
        flow: { id: deposit, name: "deposit", type: "transaction" },
        sessionKey: deposit,
        checkpoints: ["aml_crypto"],
        customer: { id: account },
        transaction: {
          id: activityId,
          createdAtMillis: Date.parse("2026-12-06T08:30:00.000Z"),
          actionType: "deposit",
          amount: eth.value * Number(formatUnits(usdPrice, 18)),
          currencyCode: "USD",
          itemCategory: eth.asset,
          paymentMethod: {
            type: "crypto",
            crypto: { assetSymbol: eth.asset, network: undefined, address: account, transactionHash: eth.hash },
          },
        },
        counterparty: { id: from, paymentMethod: { type: "crypto", crypto: { network: undefined, address: from } } },
      });
      expect(poke.enqueue).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });
  });

  it("reports unpriced deposits to sardine without amount", async () => {
    const transfer = activityPayload.json.event.activity[2];
    mockLifiTokens({ [anvil.id]: [{ address: transfer.rawContract.address }] });
    const response = await appClient.index.$post({
      ...activityPayload,
      json: {
        ...activityPayload.json,
        createdAt: "2026-12-02T23:59:58.000Z",
        event: { ...activityPayload.json.event, activity: [{ ...transfer, toAddress: account }] },
      },
    });

    await vi.waitUntil(() => sardineCustomer.mock.calls.length > 0, 5000);

    expect(response.status).toBe(200);
    const asset = getAddress(transfer.rawContract.address);
    const from = getAddress(transfer.fromAddress);
    const deposit = v5(
      `https://exact.ly/sardine/deposit/31337/${transfer.hash}/${transfer.log.logIndex}/${account}`,
      v5.URL,
    );
    expect(sardineCustomer).toHaveBeenCalledExactlyOnceWith({
      flow: { id: deposit, name: "deposit", type: "transaction" },
      sessionKey: deposit,
      checkpoints: ["aml_crypto"],
      customer: { id: account },
      transaction: {
        id: `31337/${transfer.hash}/${transfer.log.logIndex}/${account}`,
        createdAtMillis: Date.parse("2026-12-02T23:59:58.000Z"), //cspell:ignore createdAtMillis
        actionType: "deposit",
        amount: undefined,
        currencyCode: undefined,
        itemCategory: "USDT",
        paymentMethod: {
          type: "crypto",
          crypto: { assetSymbol: "USDT", network: undefined, address: account, transactionHash: transfer.hash },
        },
      },
      counterparty: { id: from, paymentMethod: { type: "crypto", crypto: { network: undefined, address: from } } },
    });
    expect(poke.enqueue).toHaveBeenCalledExactlyOnceWith({
      account,
      assets: [asset],
      chainId: 31_337,
      factory: exaAccountFactoryAddress,
      salt: zeroAddress,
      origin: "activity",
      publicKey: owner.address.toLowerCase(),
      source: null,
    });
    await expect(response.json()).resolves.toStrictEqual({});
    expect(captureException).not.toHaveBeenCalled();
  });

  it("reports each transfer of a transaction to sardine in usd", async () => {
    const transfer = { ...activityPayload.json.event.activity[2], rawContract: { address: wethAddress } };
    const markets = await publicClient.readContract({
      address: exaPreviewerAddress,
      functionName: "markets",
      abi: exaPreviewerAbi,
    });
    const usdPrice = markets.find(({ asset }) => getAddress(asset) === getAddress(wethAddress))?.usdPrice;
    if (usdPrice === undefined) throw new Error("missing weth market");
    const price = Number(formatUnits(usdPrice, 18));
    const response = await appClient.index.$post({
      ...activityPayload,
      json: {
        ...activityPayload.json,
        event: {
          ...activityPayload.json.event,
          activity: [
            { ...transfer, toAddress: account, log: { logIndex: "0x6e" } },
            { ...transfer, toAddress: account, value: 7, log: { logIndex: "0x70" } },
          ],
        },
      },
    });

    await vi.waitUntil(() => sardineCustomer.mock.calls.length > 1, 5000);

    expect(response.status).toBe(200);
    expect(sardineCustomer).toHaveBeenCalledTimes(2);
    expect(
      sardineCustomer.mock.calls.map(([{ transaction }]) => [
        transaction?.id,
        transaction?.amount,
        transaction?.currencyCode,
      ]),
    ).toStrictEqual([
      [`31337/${transfer.hash}/0x6e/${account}`, 5 * price, "USD"],
      [`31337/${transfer.hash}/0x70/${account}`, 7 * price, "USD"],
    ]);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("accepts transfers with a null log", async () => {
    mockLifiTokens({ [anvil.id]: [{ address: activityPayload.json.event.activity[2].rawContract.address }] });
    const response = await appClient.index.$post({
      ...activityPayload,
      json: {
        ...activityPayload.json,
        event: {
          ...activityPayload.json.event,
          activity: [
            { ...activityPayload.json.event.activity[0], toAddress: account, log: null },
            { ...activityPayload.json.event.activity[2], toAddress: account, log: null },
          ],
        },
      },
    });

    await vi.waitUntil(() => sardineCustomer.mock.calls.length > 1, 5000);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({});
    expect(sardineCustomer.mock.calls.map(([{ transaction }]) => transaction?.id)).toStrictEqual([
      `31337/${activityPayload.json.event.activity[0].hash}/external/${account}`,
      `31337/${activityPayload.json.event.activity[2].hash}/token/${account}`,
    ]);
    expect(poke.enqueue).toHaveBeenCalledOnce();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("pokes transfers with a null event time", async () => {
    const response = await appClient.index.$post({
      ...activityPayload,
      json: {
        ...activityPayload.json,
        createdAt: null,
        event: {
          ...activityPayload.json.event,
          activity: [{ ...activityPayload.json.event.activity[0], toAddress: account }],
        },
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({});
    expect(poke.enqueue).toHaveBeenCalledOnce();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("reports each native internal transfer of a transaction to sardine", async () => {
    const transfer = { ...activityPayload.json.event.activity[0], category: "internal" as const };
    const response = await appClient.index.$post({
      ...activityPayload,
      json: {
        ...activityPayload.json,
        event: {
          ...activityPayload.json.event,
          activity: [
            { ...transfer, toAddress: account, typeTraceAddress: "call_0" },
            { ...transfer, toAddress: account, typeTraceAddress: "call_1" },
          ],
        },
      },
    });

    await vi.waitUntil(() => sardineCustomer.mock.calls.length > 1, 5000);

    expect(response.status).toBe(200);
    expect(sardineCustomer.mock.calls.map(([{ transaction }]) => transaction?.id)).toStrictEqual([
      `31337/${transfer.hash}/call_0/${account}`,
      `31337/${transfer.hash}/call_1/${account}`,
    ]);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("reports market deposits without amount when prices fail", async () => {
    const error = new Error("price feed down");
    const readContract = publicClient.readContract.bind(publicClient);
    vi.spyOn(publicClient, "readContract").mockImplementation(((parameters: Parameters<typeof readContract>[0]) =>
      parameters.functionName === "markets" ? Promise.reject(error) : readContract(parameters)) as typeof readContract);
    const transfer = { ...activityPayload.json.event.activity[2], rawContract: { address: wethAddress } };

    const response = await appClient.index.$post({
      ...activityPayload,
      json: {
        ...activityPayload.json,
        event: { ...activityPayload.json.event, activity: [{ ...transfer, toAddress: account }] },
      },
    });

    await vi.waitUntil(() => sardineCustomer.mock.calls.length > 0, 5000);

    expect(sardineCustomer.mock.calls[0]?.[0].transaction).toMatchObject({
      amount: undefined,
      currencyCode: undefined,
    });
    expect(captureException).toHaveBeenCalledWith(error, { level: "error" });
    expect(poke.enqueue).toHaveBeenCalledOnce();
    expect(response.status).toBe(200);
  });

  it("skips transfers to unknown accounts", async () => {
    const transfer = activityPayload.json.event.activity[2];
    mockLifiTokens({ [anvil.id]: [{ address: transfer.rawContract.address }] });
    const response = await appClient.index.$post({
      ...activityPayload,
      json: {
        ...activityPayload.json,
        event: {
          ...activityPayload.json.event,
          activity: [
            { ...transfer, toAddress: padHex("0xdead", { size: 20 }) },
            { ...transfer, toAddress: account },
          ],
        },
      },
    });

    expect(response.status).toBe(200);
    await vi.waitFor(() =>
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Funds received"),
        contents: t("{{amount}} received", {
          amount: Object.fromEntries(
            Object.entries(f(transfer.value)).map(([language, amount]) => [language, `${amount} ${transfer.asset}`]),
          ),
        }),
        idempotencyKey: v5(
          `https://exact.ly/activity/${anvil.id}/${transfer.hash}/${transfer.log.logIndex}/${account}`,
          v5.URL,
        ),
      }),
    );
    expect(poke.enqueue).toHaveBeenCalledExactlyOnceWith({
      account,
      assets: [getAddress(transfer.rawContract.address)],
      chainId: anvil.id,
      factory: exaAccountFactoryAddress,
      salt: zeroAddress,
      origin: "activity",
      publicKey: owner.address.toLowerCase(),
      source: null,
    });
    await vi.waitUntil(() => sardineCustomer.mock.calls.length > 0, 5000);
    const from = getAddress(transfer.fromAddress);
    const deposit = v5(
      `https://exact.ly/sardine/deposit/${anvil.id}/${transfer.hash}/${transfer.log.logIndex}/${account}`,
      v5.URL,
    );
    expect(sardineCustomer).toHaveBeenCalledExactlyOnceWith({
      flow: { id: deposit, name: "deposit", type: "transaction" },
      sessionKey: deposit,
      checkpoints: ["aml_crypto"],
      customer: { id: account },
      transaction: {
        id: `${anvil.id}/${transfer.hash}/${transfer.log.logIndex}/${account}`,
        createdAtMillis: undefined,
        actionType: "deposit",
        amount: undefined,
        currencyCode: undefined,
        itemCategory: transfer.asset,
        paymentMethod: {
          type: "crypto",
          crypto: { assetSymbol: transfer.asset, network: undefined, address: account, transactionHash: transfer.hash },
        },
      },
      counterparty: { id: from, paymentMethod: { type: "crypto", crypto: { network: undefined, address: from } } },
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("pokes deposits when market assets fail", async () => {
    const error = new Error("rpc down");
    const readContract = publicClient.readContract.bind(publicClient);
    vi.spyOn(publicClient, "readContract").mockImplementation(((parameters: Parameters<typeof readContract>[0]) =>
      parameters.functionName === "assets" ? Promise.reject(error) : readContract(parameters)) as typeof readContract);
    const transfer = { ...activityPayload.json.event.activity[2], rawContract: { address: wethAddress } };

    const response = await appClient.index.$post({
      ...activityPayload,
      json: {
        ...activityPayload.json,
        event: { ...activityPayload.json.event, activity: [{ ...transfer, toAddress: account }] },
      },
    });

    await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length > 0 && sardineCustomer.mock.calls.length > 0);

    expect(response.status).toBe(200);
    const activityId = `${anvil.id}/${transfer.hash}/${transfer.log.logIndex}/${account}`;
    expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
      userId: account,
      headings: t("Funds received"),
      contents: t("{{amount}} received and instantly started earning yield", {
        amount: Object.fromEntries(
          Object.entries(f(transfer.value)).map(([language, amount]) => [language, `${amount} ${transfer.asset}`]),
        ),
      }),
      idempotencyKey: v5(`https://exact.ly/activity/${activityId}`, v5.URL),
    });
    const usdPrice = await readContract({
      address: exaPreviewerAddress,
      functionName: "markets",
      abi: exaPreviewerAbi,
    }).then(
      (markets) =>
        markets.find(({ market: address }) => getAddress(address) === getAddress(marketWETHAddress))?.usdPrice,
    );
    if (usdPrice === undefined) throw new Error("missing weth market");
    const deposit = v5(`https://exact.ly/sardine/deposit/${activityId}`, v5.URL);
    const from = getAddress(transfer.fromAddress);
    expect(sardineCustomer).toHaveBeenCalledExactlyOnceWith({
      flow: { id: deposit, name: "deposit", type: "transaction" },
      sessionKey: deposit,
      checkpoints: ["aml_crypto"],
      customer: { id: account },
      transaction: {
        id: activityId,
        createdAtMillis: undefined,
        actionType: "deposit",
        amount: transfer.value * Number(formatUnits(usdPrice, 18)),
        currencyCode: "USD",
        itemCategory: transfer.asset,
        paymentMethod: {
          type: "crypto",
          crypto: { assetSymbol: transfer.asset, network: undefined, address: account, transactionHash: transfer.hash },
        },
      },
      counterparty: { id: from, paymentMethod: { type: "crypto", crypto: { network: undefined, address: from } } },
    });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
    expect(poke.enqueue).toHaveBeenCalledExactlyOnceWith({
      account,
      assets: [wethAddress],
      chainId: anvil.id,
      factory: exaAccountFactoryAddress,
      salt: zeroAddress,
      origin: "activity",
      publicKey: owner.address.toLowerCase(),
      source: null,
    });
  });

  it("retries when every market read fails", async () => {
    const error = new Error("rpc down");
    const readContract = publicClient.readContract.bind(publicClient);
    vi.spyOn(publicClient, "readContract").mockImplementation(((parameters: Parameters<typeof readContract>[0]) =>
      parameters.functionName === "assets" || parameters.functionName === "markets"
        ? Promise.reject(error)
        : readContract(parameters)) as typeof readContract);
    const response = await appClient.index.$post({
      ...activityPayload,
      json: {
        ...activityPayload.json,
        event: {
          ...activityPayload.json.event,
          activity: [{ ...activityPayload.json.event.activity[2], fromAddress: marketUSDCAddress, toAddress: account }],
        },
      },
    });

    expect(response.status).toBe(500);
    expect(captureException).toHaveBeenCalledWith(error, { level: "error" });
    expect(sendPushNotificationMock).not.toHaveBeenCalled();
    expect(sardineCustomer).not.toHaveBeenCalled();
    expect(poke.enqueue).not.toHaveBeenCalled();
  });

  it("ignores deliveries without known accounts", async () => {
    const readContract = publicClient.readContract.bind(publicClient);
    vi.spyOn(publicClient, "readContract").mockImplementation(((parameters: Parameters<typeof readContract>[0]) =>
      parameters.functionName === "assets" || parameters.functionName === "markets"
        ? Promise.reject(new Error("rpc down"))
        : readContract(parameters)) as typeof readContract);
    const response = await appClient.index.$post({
      ...activityPayload,
      json: {
        ...activityPayload.json,
        event: {
          ...activityPayload.json.event,
          activity: [{ ...activityPayload.json.event.activity[2], toAddress: padHex("0xdead", { size: 20 }) }],
        },
      },
    });

    expect(response.status).toBe(200);
    expect(captureException).not.toHaveBeenCalled();
    expect(sendPushNotificationMock).not.toHaveBeenCalled();
    expect(poke.enqueue).not.toHaveBeenCalled();
  });

  describe("with funds sent by a market", () => {
    const lender = createWalletClient({
      chain: exaChain,
      transport: http(),
      account: privateKeyToAccount(generatePrivateKey()),
    });
    const backlog = new Queue(pokeName, { connection: redis });

    afterEach(() =>
      Promise.all(
        poke.enqueue.mock.calls.map(([{ account: target, assets, chainId }]) =>
          backlog.remove([chainId, target, ...(assets ?? [])].join("-")),
        ),
      ),
    );

    afterAll(() => backlog.close());

    beforeAll(async () => {
      await anvilClient.setBalance({ address: lender.account.address, value: 10n ** 24n });
      await mined(
        lender.writeContract({
          address: usdcAddress,
          abi: parseAbi(["function mint(address, uint256)"]),
          functionName: "mint",
          args: [lender.account.address, 100_000_000n],
        }),
      );
      await mined(
        lender.writeContract({
          address: usdcAddress,
          abi: erc20Abi,
          functionName: "approve",
          args: [marketUSDCAddress, 100_000_000n],
        }),
      );
      await mined(
        lender.writeContract({
          address: marketUSDCAddress,
          abi: marketAbi,
          functionName: "deposit",
          args: [100_000_000n, lender.account.address],
          gas: 1_000_000n,
        }),
      );
      await mined(
        lender.writeContract({
          address: auditorAddress,
          abi: auditorAbi,
          functionName: "enterMarket",
          args: [marketUSDCAddress],
          gas: 1_000_000n,
        }),
      );
    });

    it("notifies withdraws of another owner without sardine", async () => {
      const receipt = await mined(
        lender.writeContract({
          address: marketUSDCAddress,
          abi: marketAbi,
          functionName: "withdraw",
          args: [1_000_000n, account, lender.account.address],
          gas: 1_000_000n,
        }),
      );

      const response = await appClient.index.$post({ ...activityPayload, json: market(receipt, account) });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({});
      await vi.waitFor(() => expect(sendPushNotificationMock).toHaveBeenCalledOnce());
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith(notification(receipt, account));
      expect(sardineCustomer).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(poke.enqueue).toHaveBeenCalledExactlyOnceWith({
        account,
        assets: [usdcAddress],
        chainId: 31_337,
        factory: exaAccountFactoryAddress,
        salt: zeroAddress,
        origin: "activity",
        publicKey: owner.address.toLowerCase(),
        source: null,
      });
    });

    it("notifies loans to the account without sardine", async () => {
      const receipt = await borrow();

      const response = await appClient.index.$post({ ...activityPayload, json: market(receipt, account) });

      expect(response.status).toBe(200);
      await vi.waitFor(() => expect(sendPushNotificationMock).toHaveBeenCalledOnce());
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith(notification(receipt, account));
      expect(sardineCustomer).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("skips push for own withdraws in a batch with a loan", async () => {
      const receipt = await batch();
      const read = vi.spyOn(publicClient, "getTransactionReceipt");

      const response = await appClient.index.$post({ ...activityPayload, json: market(receipt, account) });

      expect(response.status).toBe(200);
      expect(payouts(receipt, account)).toHaveLength(2);
      expect(parseEventLogs({ abi: marketAbi, eventName: "BorrowAtMaturity", logs: receipt.logs })).toHaveLength(1);
      expect(
        parseEventLogs({ abi: marketAbi, eventName: "Withdraw", args: { owner: account }, logs: receipt.logs }),
      ).toHaveLength(1);
      await vi.waitFor(() => expect(sendPushNotificationMock).toHaveBeenCalledOnce());
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith(notification(receipt, account));
      expect(sardineCustomer).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(read).toHaveBeenCalledExactlyOnceWith({ hash: receipt.transactionHash });
    });

    it("notifies loans after own withdraws from another market", async () => {
      const receipt = await batch(marketWETHAddress);

      const response = await appClient.index.$post({ ...activityPayload, json: market(receipt, account) });

      expect(response.status).toBe(200);
      expect(payouts(receipt, account)).toHaveLength(1);
      expect(
        parseEventLogs({ abi: marketAbi, eventName: "Withdraw", args: { owner: account }, logs: receipt.logs }).map(
          ({ address }) => getAddress(address),
        ),
      ).toStrictEqual([marketWETHAddress]);
      await vi.waitFor(() => expect(sendPushNotificationMock).toHaveBeenCalledOnce());
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith(notification(receipt, account));
      expect(sardineCustomer).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("notifies market transfers without log", async () => {
      const receipt = await batch();
      const json = market(receipt, account);

      const response = await appClient.index.$post({
        ...activityPayload,
        json: {
          ...json,
          event: { ...json.event, activity: json.event.activity.map((transfer) => ({ ...transfer, log: null })) },
        },
      });

      expect(response.status).toBe(200);
      await vi.waitFor(() => expect(sendPushNotificationMock).toHaveBeenCalledTimes(2));
      expect(sardineCustomer).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("notifies market transfers when the receipt fails", async () => {
      const error = new Error("receipt failed");
      vi.spyOn(publicClient, "getTransactionReceipt").mockRejectedValueOnce(error);
      const receipt = await borrow();

      const response = await appClient.index.$post({ ...activityPayload, json: market(receipt, account) });

      expect(response.status).toBe(200);
      await vi.waitFor(() => expect(sendPushNotificationMock).toHaveBeenCalledOnce());
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith(notification(receipt, account));
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
      expect(sardineCustomer).not.toHaveBeenCalled();
    });

    it("notifies transfers from a market address on another network without reading the receipt", async () => {
      const network = activityChain("OPT_MAINNET");
      if (!network) throw new Error("missing OPT_MAINNET");
      const read = vi.spyOn(publicClient, "getTransactionReceipt");
      const transfer = activityPayload.json.event.activity[2];
      mockLifiTokens({ [network.id]: [{ address: transfer.rawContract.address }] });

      const response = await appClient.index.$post({
        ...activityPayload,
        json: {
          ...activityPayload.json,
          webhookId: "OPT_MAINNET",
          event: {
            network: "OPT_MAINNET",
            activity: [{ ...transfer, fromAddress: marketUSDCAddress, toAddress: account }],
          },
        },
      });

      expect(response.status).toBe(200);
      await vi.waitFor(() => expect(sendPushNotificationMock).toHaveBeenCalledOnce());
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Funds received"),
        contents: t("{{amount}} received", { amount: { en: "5 USDT", es: "5 USDT", pt: "5 USDT" } }),
        idempotencyKey: key(account),
      });
      expect(read).not.toHaveBeenCalled();
    });

    it("skips push for own withdraws on another network", async () => {
      const remote = clients.get(moonbeamDev.id);
      if (!remote) throw new Error("missing client");
      const holder = createWalletClient({
        chain: moonbeamDev,
        transport: http(),
        account: privateKeyToAccount(generatePrivateKey()),
      });
      await createTestClient({ chain: moonbeamDev, mode: "anvil", transport: http() }).setBalance({
        address: holder.account.address,
        value: 10n ** 24n,
      });
      await database.insert(credentials).values({
        id: holder.account.address,
        publicKey: new Uint8Array(hexToBytes(holder.account.address)),
        account: holder.account.address,
        factory: exaAccountFactoryAddress,
        salt: zeroAddress,
      });
      const allower = createWalletClient({
        chain: moonbeamDev,
        transport: http(),
        account: privateKeyToAccount(keccak256(toBytes("hooks/activity.test.ts"))),
      });
      await mined(
        allower.writeContract({
          address: await remote.readContract({
            address: auditorAddress,
            abi: parseAbi(["function firewall() view returns (address)"]),
            functionName: "firewall",
          }),
          abi: firewallAbi,
          functionName: "allow",
          args: [holder.account.address, true],
        }),
        remote,
      );
      await mined(
        holder.writeContract({
          address: usdcAddress,
          abi: parseAbi(["function mint(address, uint256)"]),
          functionName: "mint",
          args: [holder.account.address, 10_000_000n],
        }),
        remote,
      );
      await mined(
        holder.writeContract({
          address: usdcAddress,
          abi: erc20Abi,
          functionName: "approve",
          args: [marketUSDCAddress, 10_000_000n],
        }),
        remote,
      );
      await mined(
        holder.writeContract({
          address: marketUSDCAddress,
          abi: marketAbi,
          functionName: "deposit",
          args: [10_000_000n, holder.account.address],
          gas: 1_000_000n,
        }),
        remote,
      );
      const receipt = await mined(
        holder.writeContract({
          address: marketUSDCAddress,
          abi: marketAbi,
          functionName: "withdraw",
          args: [1_000_000n, holder.account.address, holder.account.address],
          gas: 1_000_000n,
        }),
        remote,
      );
      const read = vi.spyOn(remote, "getTransactionReceipt");
      const local = vi.spyOn(publicClient, "getTransactionReceipt");
      const json = market(receipt, holder.account.address);

      const response = await appClient.index.$post({
        ...activityPayload,
        json: { ...json, webhookId: "ANVIL2", event: { ...json.event, network: "ANVIL2" } },
      });

      expect(response.status).toBe(200);
      await vi.waitFor(() => expect(read).toHaveBeenCalledExactlyOnceWith({ hash: receipt.transactionHash }));
      await read.mock.results[0]?.value;
      await setImmediate();
      expect(local).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(sardineCustomer).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    async function borrow() {
      return mined(
        lender.writeContract({
          address: marketUSDCAddress,
          abi: marketAbi,
          functionName: "borrowAtMaturity",
          args: [await maturity(), 1_000_000n, 2_000_000n, account, lender.account.address],
          gas: 1_000_000n,
        }),
      );
    }

    async function batch(source: Address = marketUSDCAddress) {
      const signer = createWalletClient({ chain: exaChain, transport: http(), account: owner });
      await anvilClient.setBalance({ address: owner.address, value: 10n ** 24n });
      await mined(
        signer.writeContract({
          address: exaAccountFactoryAddress,
          abi: exaAccountFactoryAbi,
          functionName: "createAccount",
          args: [0n, [{ x: hexToBigInt(owner.address), y: 0n }]],
        }),
      );
      await mined(
        lender.writeContract({
          address: marketUSDCAddress,
          abi: marketAbi,
          functionName: "withdraw",
          args: [10_000_000n, lender.account.address, lender.account.address],
          gas: 1_000_000n,
        }),
      );
      await mined(
        lender.writeContract({
          address: usdcAddress,
          abi: erc20Abi,
          functionName: "approve",
          args: [marketUSDCAddress, 10_000_000n],
        }),
      );
      await mined(
        lender.writeContract({
          address: marketUSDCAddress,
          abi: marketAbi,
          functionName: "deposit",
          args: [10_000_000n, account],
          gas: 1_000_000n,
        }),
      );
      await mined(lender.sendTransaction({ to: wethAddress, value: 10n ** 16n }));
      await mined(
        lender.writeContract({
          address: wethAddress,
          abi: erc20Abi,
          functionName: "approve",
          args: [marketWETHAddress, 10n ** 16n],
        }),
      );
      await mined(
        lender.writeContract({
          address: marketWETHAddress,
          abi: marketAbi,
          functionName: "deposit",
          args: [10n ** 16n, account],
          gas: 1_000_000n,
        }),
      );
      await mined(
        signer.writeContract({
          address: account,
          abi: upgradeableModularAccountAbi,
          functionName: "execute",
          args: [
            auditorAddress,
            0n,
            encodeFunctionData({ abi: auditorAbi, functionName: "enterMarket", args: [marketUSDCAddress] }),
          ],
          gas: 6_666_666n,
        }),
      );
      await mined(
        signer.writeContract({
          address: account,
          abi: upgradeableModularAccountAbi,
          functionName: "executeBatch",
          args: [
            (
              [
                [source, 1_000_000n, ProposalType.Withdraw, encodeAbiParameters([{ type: "address" }], [account])],
                [
                  marketUSDCAddress,
                  1_000_000n,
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
                    [{ maturity: await maturity(), maxAssets: 2_000_000n, receiver: account }],
                  ),
                ],
              ] as const
            ).map((args) => ({
              target: account,
              value: 0n,
              data: encodeFunctionData({ abi: exaPluginAbi, functionName: "propose", args }),
            })),
          ],
          gas: 6_666_666n,
        }),
      );
      await anvilClient.mine({ blocks: 1, interval: deploy.proposalManager.delay[anvil.id] });
      return mined(
        signer.writeContract({
          address: account,
          abi: upgradeableModularAccountAbi,
          functionName: "executeBatch",
          args: [
            [0n, 1n].map((nonce) => ({
              target: account,
              value: 0n,
              data: encodeFunctionData({ abi: exaPluginAbi, functionName: "executeProposal", args: [nonce] }),
            })),
          ],
          gas: 6_666_666n,
        }),
      );
    }
  });

  it("captures sardine deposit errors", async () => {
    mockLifiTokens({ [anvil.id]: [{ address: activityPayload.json.event.activity[2].rawContract.address }] });
    sardineCustomer.mockRejectedValueOnce(new Error("sardine down"));
    const response = await appClient.index.$post({
      ...activityPayload,
      json: {
        ...activityPayload.json,
        event: {
          ...activityPayload.json.event,
          activity: [{ ...activityPayload.json.event.activity[2], toAddress: account }],
        },
      },
    });

    expect(response.status).toBe(200);
    await vi.waitFor(() =>
      expect(captureException).toHaveBeenCalledWith(new Error("sardine down"), { level: "error" }),
    );
    await expect(response.json()).resolves.toStrictEqual({});
    expect(poke.enqueue).toHaveBeenCalledExactlyOnceWith({
      account,
      assets: [getAddress(activityPayload.json.event.activity[2].rawContract.address)],
      chainId: 31_337,
      factory: exaAccountFactoryAddress,
      salt: zeroAddress,
      origin: "activity",
      publicKey: owner.address.toLowerCase(),
      source: null,
    });
  });

  it("ignores zero raw values when value is missing", async () => {
    const { value: _, ...transfer } = activityPayload.json.event.activity[1];
    const response = await appClient.index.$post({
      ...activityPayload,
      json: {
        ...activityPayload.json,
        event: {
          ...activityPayload.json.event,
          activity: [{ ...transfer, toAddress: account, rawContract: { address: wethAddress, rawValue: "0x0" } }],
        },
      },
    });

    expect(poke.enqueue).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
  });

  it("queues one job per account with unique assets", async () => {
    const events = await listen(account);
    const secondOwner = privateKeyToAccount(generatePrivateKey());
    const secondAccount = deriveAddress(exaAccountFactoryAddress, { x: padHex(secondOwner.address), y: zeroHash });
    await database.insert(credentials).values({
      id: secondAccount,
      publicKey: new Uint8Array(hexToBytes(secondOwner.address)),
      account: secondAccount,
      factory: exaAccountFactoryAddress,
      salt: zeroAddress,
    });

    const response = await appClient.index.$post({
      ...activityPayload,
      json: {
        ...activityPayload.json,
        event: {
          ...activityPayload.json.event,
          activity: [
            { ...activityPayload.json.event.activity[0], toAddress: account },
            {
              ...activityPayload.json.event.activity[1],
              toAddress: account,
              rawContract: { ...activityPayload.json.event.activity[1].rawContract, address: wethAddress },
            },
            {
              ...activityPayload.json.event.activity[1],
              toAddress: account,
              rawContract: { ...activityPayload.json.event.activity[1].rawContract, address: wethAddress },
            },
            { ...activityPayload.json.event.activity[0], toAddress: secondAccount },
          ],
        },
      },
    });

    expect(poke.enqueue).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("activity"));
    expect(poke.enqueue).toHaveBeenNthCalledWith(1, {
      account,
      assets: ["0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE", wethAddress],
      chainId: 31_337,
      factory: exaAccountFactoryAddress,
      salt: zeroAddress,
      origin: "activity",
      publicKey: owner.address.toLowerCase(),
      source: null,
    });
    expect(poke.enqueue).toHaveBeenNthCalledWith(2, {
      account: secondAccount,
      assets: ["0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE"],
      chainId: 31_337,
      factory: exaAccountFactoryAddress,
      salt: zeroAddress,
      origin: "activity",
      publicKey: secondOwner.address.toLowerCase(),
      source: null,
    });
    expect(setUser).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
  });

  it("fails the webhook when poke cannot be queued", async () => {
    const error = new Error("redis unavailable");
    const errorConsole = vi.spyOn(console, "error").mockImplementation(() => undefined);
    poke.enqueue.mockRejectedValueOnce(error);

    const response = await appClient.index.$post({
      ...activityPayload,
      json: {
        ...activityPayload.json,
        event: {
          ...activityPayload.json.event,
          activity: [{ ...activityPayload.json.event.activity[0], toAddress: account }],
        },
      },
    });

    expect(response.status).toBe(500);
    expect(errorConsole).toHaveBeenCalledWith(error);
    expect(poke.enqueue).toHaveBeenCalledOnce();
  });

  it("sends translated notification without symbol when asset is missing", async () => {
    const sendPushNotification = sendPushNotificationMock;

    const { asset: _, ...tokenWithoutAsset } = activityPayload.json.event.activity[1];
    const response = await appClient.index.$post({
      ...activityPayload,
      json: {
        ...activityPayload.json,
        event: {
          ...activityPayload.json.event,
          activity: [
            {
              ...tokenWithoutAsset,
              toAddress: account,
              rawContract: { ...activityPayload.json.event.activity[1].rawContract, address: wethAddress },
            },
          ],
        },
      },
    });

    await vi.waitUntil(() => sendPushNotification.mock.calls.length > 0);

    expect(sendPushNotification).toHaveBeenCalledWith({
      userId: account,
      headings: t("Funds received"),
      contents: t("{{amount}} received and instantly started earning yield", { amount: f("99.973") }),
      idempotencyKey: v5(
        `https://exact.ly/activity/31337/${activityPayload.json.event.activity[1].hash}/token/${account}`,
        v5.URL,
      ),
    });
    expect(response.status).toBe(200);
  });

  it("captures funds received notification errors", async () => {
    const error = new Error("push failed");
    sendPushNotificationMock.mockRejectedValueOnce(error);

    const response = await appClient.index.$post({
      ...activityPayload,
      json: {
        ...activityPayload.json,
        event: {
          ...activityPayload.json.event,
          activity: [
            {
              ...activityPayload.json.event.activity[1],
              toAddress: account,
              rawContract: { ...activityPayload.json.event.activity[1].rawContract, address: wethAddress },
            },
          ],
        },
      },
    });

    await vi.waitUntil(() => vi.mocked(captureException).mock.calls.some(([captured]) => captured === error));

    expect(captureException).toHaveBeenCalledWith(error, { level: "error" });
    expect(response.status).toBe(200);
  });

  it("doesn't send a notification for market shares", async () => {
    const sendPushNotification = sendPushNotificationMock;

    const response = await appClient.index.$post({
      ...activityPayload,
      json: {
        ...activityPayload.json,
        event: {
          ...activityPayload.json.event,
          activity: [
            {
              ...activityPayload.json.event.activity[1],
              toAddress: account,
              rawContract: { address: marketWETHAddress, rawValue: "0x1" },
            },
          ],
        },
      },
    });

    expect(sendPushNotification).not.toHaveBeenCalled();
    expect(setUser).toHaveBeenCalledWith({ id: account });
    expect(response.status).toBe(200);
  });

  describe("with a pay refund", () => {
    let hash: Hash;
    let userOpHash: Hash;
    const amount = Object.fromEntries(Object.entries(f(5)).map(([language, value]) => [language, `${value} USDC`]));

    beforeEach(async () => {
      hash = keccak256(account);
      userOpHash = keccak256(hash);
      await database
        .insert(transactions)
        .values({ id: keccak256(userOpHash), credentialId: account, hashes: [], payload: { type: "pay", bodies: [] } });
    });

    it("notifies the refund with the merchant of the payment", async () => {
      vi.mocked(manteca.findRefund).mockResolvedValueOnce(userOpHash);
      await database.insert(transactions).values({
        id: userOpHash,
        credentialId: account,
        hashes: [],
        payload: { type: "pay", bodies: [{ paymentRecipientName: "Café Tortoni " }, { refund: "EXECUTED" }] },
      });

      const response = await appClient.index.$post(refund(account, hash));

      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length > 0);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Refund received"),
        contents: t("{{amount}} refunded from your payment to {{merchant}}", { amount, merchant: "Café Tortoni" }),
        idempotencyKey: v5(`https://exact.ly/activity/31337/${hash}/0x3/${account}`, v5.URL),
      });
      expect(manteca.findRefund).toHaveBeenCalledExactlyOnceWith(hash, account);
      expect(captureException).not.toHaveBeenCalled();
      expect(response.status).toBe(200);
    });

    it("notifies the refund without a merchant when the payment has none", async () => {
      vi.mocked(manteca.findRefund).mockResolvedValueOnce(userOpHash);
      await database.insert(transactions).values({
        id: userOpHash,
        credentialId: account,
        hashes: [],
        payload: { type: "pay", bodies: [{ paymentRecipientName: " " }, { status: "CANCELLED" }] },
      });

      const response = await appClient.index.$post(refund(account, hash));

      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length > 0);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Refund received"),
        contents: t("{{amount}} refunded from a payment", { amount }),
        idempotencyKey: v5(`https://exact.ly/activity/31337/${hash}/0x3/${account}`, v5.URL),
      });
      expect(captureException).not.toHaveBeenCalled();
      expect(response.status).toBe(200);
    });

    it("notifies the refund without a merchant when the payment belongs to another credential", async () => {
      vi.mocked(manteca.findRefund).mockResolvedValueOnce(userOpHash);
      const other = deriveAddress(exaAccountFactoryAddress, { x: padHex(account), y: zeroHash });
      await database.insert(credentials).values({
        id: other,
        publicKey: new Uint8Array(hexToBytes(account)),
        account: other,
        factory: exaAccountFactoryAddress,
        salt: zeroAddress,
      });
      await database.insert(transactions).values({
        id: userOpHash,
        credentialId: other,
        hashes: [],
        payload: { type: "pay", bodies: [{ paymentRecipientName: "Café Tortoni" }] },
      });

      const response = await appClient.index.$post(refund(account, hash));

      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length > 0);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Refund received"),
        contents: t("{{amount}} refunded from a payment", { amount }),
        idempotencyKey: v5(`https://exact.ly/activity/31337/${hash}/0x3/${account}`, v5.URL),
      });
      expect(captureException).not.toHaveBeenCalled();
      expect(response.status).toBe(200);
    });

    it("doesn't look up accounts that never paid", async () => {
      await database.delete(transactions).where(eq(transactions.credentialId, account));

      const response = await appClient.index.$post(refund(account, hash));

      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length > 0);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith(received(account, hash, amount));
      expect(manteca.findRefund).not.toHaveBeenCalled();
      expect(response.status).toBe(200);
    });

    it("notifies the refund without a merchant when the payment is not recorded", async () => {
      vi.mocked(manteca.findRefund).mockResolvedValueOnce(userOpHash);

      const response = await appClient.index.$post(refund(account, hash));

      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length > 0);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Refund received"),
        contents: t("{{amount}} refunded from a payment", { amount }),
        idempotencyKey: v5(`https://exact.ly/activity/31337/${hash}/0x3/${account}`, v5.URL),
      });
      expect(captureException).not.toHaveBeenCalled();
      expect(response.status).toBe(200);
    });

    it("notifies funds received for each of several credits in one transaction", async () => {
      vi.mocked(manteca.findRefund).mockResolvedValue(userOpHash);

      const response = await appClient.index.$post(refund(account, hash, ["0x3", "0x4"]));

      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length > 1);
      expect(sendPushNotificationMock.mock.calls).toStrictEqual(
        ["0x3", "0x4"].map((index) => [
          {
            ...received(account, hash, amount),
            idempotencyKey: v5(`https://exact.ly/activity/31337/${hash}/${index}/${account}`, v5.URL),
          },
        ]),
      );
      expect(manteca.findRefund).not.toHaveBeenCalled();
      expect(response.status).toBe(200);
    });

    it("doesn't look up transfers on another chain", async () => {
      vi.mocked(manteca.findRefund).mockResolvedValue(userOpHash);
      const network = activityChain("OPT_MAINNET");
      if (!network) throw new Error("missing OPT_MAINNET");
      mockLifiTokens({ [network.id]: [{ address: usdcAddress }] });
      const { json } = refund(account, hash);

      const response = await appClient.index.$post({
        ...activityPayload,
        json: { ...json, webhookId: "OPT_MAINNET", event: { ...json.event, network: "OPT_MAINNET" } },
      });

      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length > 0);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Funds received"),
        contents: t("{{amount}} received", { amount }),
        idempotencyKey: v5(`https://exact.ly/activity/${network.id}/${hash}/0x3/${account}`, v5.URL),
      });
      expect(manteca.findRefund).not.toHaveBeenCalled();
      expect(response.status).toBe(200);
    });

    it("doesn't look up transfers from a market", async () => {
      vi.mocked(manteca.findRefund).mockResolvedValue(userOpHash);
      vi.spyOn(publicClient, "getTransactionReceipt").mockRejectedValueOnce(new Error("receipt failed"));
      const history = vi.spyOn(database.query.transactions, "findFirst");
      const { json } = refund(account, hash);

      const response = await appClient.index.$post({
        ...activityPayload,
        json: {
          ...json,
          event: {
            ...json.event,
            activity: json.event.activity.map((transfer) => ({ ...transfer, fromAddress: marketUSDCAddress })),
          },
        },
      });

      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length > 0);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith(received(account, hash, amount));
      expect(history).not.toHaveBeenCalled();
      expect(response.status).toBe(200);
    });

    it("doesn't look up transfers without a value", async () => {
      vi.mocked(manteca.findRefund).mockResolvedValue(userOpHash);
      const { json } = refund(account, hash);

      const response = await appClient.index.$post({
        ...activityPayload,
        json: {
          ...json,
          event: {
            ...json.event,
            activity: json.event.activity.map((transfer) => ({ ...transfer, value: undefined })),
          },
        },
      });

      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length > 0);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith(received(account, hash, "USDC"));
      expect(manteca.findRefund).not.toHaveBeenCalled();
      expect(response.status).toBe(200);
    });

    it("doesn't look up other assets in the transaction of a refund", async () => {
      vi.mocked(manteca.findRefund).mockResolvedValue(userOpHash);
      const { json } = refund(account, hash);

      const response = await appClient.index.$post({
        ...activityPayload,
        json: {
          ...json,
          event: {
            ...json.event,
            activity: [
              ...json.event.activity,
              {
                ...activityPayload.json.event.activity[0],
                toAddress: account,
                hash,
                value: 5,
                rawContract: { rawValue: "0x4563918244f40000" },
              },
            ],
          },
        },
      });

      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length > 1);
      expect(sendPushNotificationMock.mock.calls.map(([{ headings }]) => headings)).toStrictEqual(
        expect.arrayContaining([t("Refund received"), t("Funds received")]),
      );
      expect(manteca.findRefund).toHaveBeenCalledExactlyOnceWith(hash, account);
      expect(response.status).toBe(200);
    });

    it("notifies funds received when the lookup takes too long", async () => {
      vi.mocked(manteca.findRefund).mockReturnValueOnce(new Promise(() => undefined));

      const response = await appClient.index.$post(refund(account, hash));

      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length > 0, { timeout: 5000 });
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith(received(account, hash, amount));
      expect(manteca.findRefund).toHaveBeenCalledExactlyOnceWith(hash, account);
      expect(captureException).not.toHaveBeenCalled();
      expect(response.status).toBe(200);
    });

    it("notifies funds received when the transfer is not a refund", async () => {
      const response = await appClient.index.$post(refund(account, hash));

      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length > 0);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith(received(account, hash, amount));
      expect(manteca.findRefund).toHaveBeenCalledExactlyOnceWith(hash, account);
      expect(captureException).not.toHaveBeenCalled();
      expect(response.status).toBe(200);
    });

    it("notifies funds received when the lookup fails", async () => {
      const error = new Error("manteca down");
      vi.mocked(manteca.findRefund).mockRejectedValueOnce(error);

      const response = await appClient.index.$post(refund(account, hash));

      await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length > 0);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith(received(account, hash, amount));
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        level: "warning",
        fingerprint: ["pay-refund-lookup"],
        contexts: { refund: { hash, account } },
      });
      expect(response.status).toBe(200);
    });
  });

  describe("lifi token filter", () => {
    const optMainnet = activityChain("OPT_MAINNET");
    if (!optMainnet) throw new Error("missing OPT_MAINNET");
    const tokenAddress = "0x1111111111111111111111111111111111111111" as const;
    const optKey = `lifi:tokens:${optMainnet.id}`;

    function lifiPayload(toAddress: Address) {
      return {
        ...activityPayload,
        json: {
          ...activityPayload.json,
          webhookId: "OPT_MAINNET",
          event: {
            network: "OPT_MAINNET",
            activity: [
              {
                ...activityPayload.json.event.activity[2],
                toAddress,
                rawContract: {
                  rawValue: "0x00000000000000000000000000000000000000000000000000000000004c4b40" as const,
                  address: tokenAddress,
                },
              },
            ],
          },
        },
      };
    }

    function anvilPayload(address: Address) {
      return {
        ...activityPayload,
        json: {
          ...activityPayload.json,
          event: {
            network: "ANVIL",
            activity: [
              {
                ...activityPayload.json.event.activity[2],
                toAddress: account,
                rawContract: {
                  rawValue: "0x00000000000000000000000000000000000000000000000000000000004c4b40" as const,
                  address,
                  decimals: 6,
                },
              },
            ],
          },
        },
      };
    }

    it("fetches from lifi on cache miss and sends notification for known token", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const sendPushNotification = sendPushNotificationMock;

      const usdt = allowlists[anvil.id]?.[0];
      if (!usdt) throw new Error("missing anvil usdt");

      const response = await appClient.index.$post(anvilPayload(getAddress(usdt)));

      await vi.waitUntil(() => sendPushNotification.mock.calls.length > 0, 5000);

      expect(fetchSpy).toHaveBeenCalledWith(
        `${lifiURL}/tokens?chains=${anvil.id}`,
        expect.objectContaining({ signal: expect.any(AbortSignal) }), // eslint-disable-line @typescript-eslint/no-unsafe-assignment
      );
      await expect(redis.sismember(`lifi:tokens:${anvil.id}`, getAddress(usdt))).resolves.toBe(1);
      expect(sendPushNotification).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Funds received"),
        contents: t("{{amount}} received", { amount: { en: "5 USDT", es: "5 USDT", pt: "5 USDT" } }),
        idempotencyKey: key(account, anvil.id),
      });
      expect(response.status).toBe(200);
    });

    it("fetches from lifi on cache miss and suppresses notification for unknown token", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const sendPushNotification = sendPushNotificationMock;

      const response = await appClient.index.$post(anvilPayload(tokenAddress));

      await vi.waitUntil(async () => (await redis.scard(`lifi:tokens:${anvil.id}`)) > 0, 5000); // cspell:ignore scard

      expect(fetchSpy).toHaveBeenCalledWith(
        `${lifiURL}/tokens?chains=${anvil.id}`,
        expect.objectContaining({ signal: expect.any(AbortSignal) }), // eslint-disable-line @typescript-eslint/no-unsafe-assignment
      );
      expect(sendPushNotification).not.toHaveBeenCalled();
      expect(response.status).toBe(200);
    });

    it("reports lifi tokens to sardine in usd", async () => {
      mockLifiTokens({ [optMainnet.id]: [{ address: tokenAddress, priceUSD: "1.0005" }] });

      const response = await appClient.index.$post(lifiPayload(account));

      await vi.waitUntil(() => sardineCustomer.mock.calls.length > 0, 5000);

      expect(sardineCustomer.mock.calls[0]?.[0].transaction).toMatchObject({ amount: 5 * 1.0005, currencyCode: "USD" });
      expect(response.status).toBe(200);
    });

    it.each([
      { name: "fetched", cached: false },
      { name: "cached", cached: true },
    ])("reports lifi tokens without amount on a $name zero price", async ({ cached }) => {
      const pricesKey = `lifi:prices:${optMainnet.id}`;
      if (cached) {
        await redis
          .multi()
          .sadd(optKey, tokenAddress) // cspell:ignore sadd
          .expire(optKey, 120)
          .hset(pricesKey, tokenAddress, "0") // cspell:ignore hset
          .expire(pricesKey, 120)
          .exec();
      } else {
        mockLifiTokens({ [optMainnet.id]: [{ address: tokenAddress, priceUSD: "0" }] });
      }

      const response = await appClient.index.$post(lifiPayload(account));

      await vi.waitUntil(() => sardineCustomer.mock.calls.length > 0, 5000);

      expect(sardineCustomer.mock.calls[0]?.[0].transaction).toMatchObject({
        amount: undefined,
        currencyCode: undefined,
      });
      expect(response.status).toBe(200);
    });

    it("uses cached lifi prices", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const pricesKey = `lifi:prices:${optMainnet.id}`;
      await redis
        .multi()
        .sadd(optKey, tokenAddress) // cspell:ignore sadd
        .expire(optKey, 120)
        .hset(pricesKey, tokenAddress, "0.5") // cspell:ignore hset
        .expire(pricesKey, 120)
        .exec();

      const response = await appClient.index.$post(lifiPayload(account));

      await vi.waitUntil(() => sardineCustomer.mock.calls.length > 0, 5000);

      expect(fetchSpy).not.toHaveBeenCalledWith(expect.stringContaining(`${lifiURL}/tokens`), expect.anything());
      expect(sardineCustomer.mock.calls[0]?.[0].transaction).toMatchObject({ amount: 2.5, currencyCode: "USD" });
      expect(response.status).toBe(200);
    });

    it("uses redis cache and skips fetch for known token on cache hit", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      await redis.multi().sadd(optKey, tokenAddress).expire(optKey, 120).exec(); // cspell:ignore sadd

      const sendPushNotification = sendPushNotificationMock;
      const response = await appClient.index.$post(lifiPayload(account));

      await vi.waitUntil(() => sendPushNotification.mock.calls.length > 0, 5000);

      expect(fetchSpy).not.toHaveBeenCalledWith(expect.stringContaining(`${lifiURL}/tokens`), expect.anything());
      expect(sendPushNotification).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Funds received"),
        contents: t("{{amount}} received", { amount: { en: "5 USDT", es: "5 USDT", pt: "5 USDT" } }),
        idempotencyKey: key(account),
      });
      expect(response.status).toBe(200);
    });

    it("suppresses notification for unknown token when cache is initialized", async () => {
      const sendPushNotification = sendPushNotificationMock;

      await redis.multi().sadd(optKey, "0x2222222222222222222222222222222222222222").expire(optKey, 120).exec(); // cspell:ignore sadd

      const response = await appClient.index.$post(lifiPayload(account));

      expect(sendPushNotification).not.toHaveBeenCalled();
      expect(sardineCustomer).not.toHaveBeenCalled();
      expect(response.status).toBe(200);
    });

    it("suppresses notification for token missing from fetched lifi list", async () => {
      mockLifiTokens({ [optMainnet.id]: [{ address: "0x2222222222222222222222222222222222222222", priceUSD: "1" }] });

      const response = await appClient.index.$post(lifiPayload(account));

      await vi.waitFor(async () => {
        await expect(
          redis.hget(`lifi:prices:${optMainnet.id}`, "0x2222222222222222222222222222222222222222"), // cspell:ignore hget
        ).resolves.toBe("1");
      });
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(sardineCustomer).not.toHaveBeenCalled();
      expect(response.status).toBe(200);
    });

    it("fails open and captures exception when lifi fetch throws", async () => {
      const fetchError = new Error("network failure");
      mockLifiTokens(fetchError);
      const sendPushNotification = sendPushNotificationMock;

      const response = await appClient.index.$post(lifiPayload(account));

      await vi.waitUntil(() => sendPushNotification.mock.calls.length > 0, 5000);

      expect(captureException).toHaveBeenCalledWith(fetchError, { level: "error" });
      expect(sendPushNotification).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Funds received"),
        contents: t("{{amount}} received", { amount: { en: "5 USDT", es: "5 USDT", pt: "5 USDT" } }),
        idempotencyKey: key(account),
      });
      expect(response.status).toBe(200);
    });

    it("fails open and captures exception when lifi returns non ok", async () => {
      mockLifiTokens(Response.json({}, { status: 503 }));
      const sendPushNotification = sendPushNotificationMock;

      const response = await appClient.index.$post(lifiPayload(account));

      await vi.waitUntil(() => sendPushNotification.mock.calls.length > 0, 5000);

      expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ message: "lifi tokens 503" }), {
        level: "error",
      });
      expect(sendPushNotification).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Funds received"),
        contents: t("{{amount}} received", { amount: { en: "5 USDT", es: "5 USDT", pt: "5 USDT" } }),
        idempotencyKey: key(account),
      });
      expect(response.status).toBe(200);
    });

    it("fails open and captures exception when redis errors", async () => {
      const redisError = new Error("redis connection refused");
      vi.spyOn(Redis.prototype, "pipeline").mockImplementationOnce(() => {
        throw redisError;
      });
      const sendPushNotification = sendPushNotificationMock;

      const response = await appClient.index.$post(lifiPayload(account));

      await vi.waitUntil(() => sendPushNotification.mock.calls.length > 0, 5000);

      expect(captureException).toHaveBeenCalledWith(redisError, { level: "error" });
      expect(sendPushNotification).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Funds received"),
        contents: t("{{amount}} received", { amount: { en: "5 USDT", es: "5 USDT", pt: "5 USDT" } }),
        idempotencyKey: key(account),
      });
      expect(response.status).toBe(200);
    });

    it("fails open when lifi returns empty token list", async () => {
      const sendPushNotification = sendPushNotificationMock;

      const response = await appClient.index.$post(lifiPayload(account));

      await vi.waitUntil(() => sendPushNotification.mock.calls.length > 0, 5000);

      expect(sendPushNotification).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Funds received"),
        contents: t("{{amount}} received", { amount: { en: "5 USDT", es: "5 USDT", pt: "5 USDT" } }),
        idempotencyKey: key(account),
      });
      expect(response.status).toBe(200);
    });

    it("notifies native coins and prices them on lifi", async () => {
      const mainnet = activityChain("ETH_MAINNET");
      if (!mainnet) throw new Error("missing ETH_MAINNET");
      mockLifiTokens({ [mainnet.id]: [{ address: zeroAddress, priceUSD: "3000" }] });
      const sendPushNotification = sendPushNotificationMock;

      const response = await appClient.index.$post({
        ...activityPayload,
        json: {
          ...activityPayload.json,
          webhookId: "ETH_MAINNET",
          event: {
            network: "ETH_MAINNET",
            activity: [{ ...activityPayload.json.event.activity[0], toAddress: account, value: 2 }],
          },
        },
      });

      await vi.waitUntil(() => sendPushNotification.mock.calls.length > 0, 5000);
      await vi.waitUntil(() => sardineCustomer.mock.calls.length > 0, 5000);

      expect(sardineCustomer.mock.calls[0]?.[0].transaction).toMatchObject({ amount: 6000, currencyCode: "USD" });
      expect(sendPushNotification).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Funds received"),
        contents: t("{{amount}} received", { amount: { en: "2 ETH", es: "2 ETH", pt: "2 ETH" } }),
        idempotencyKey: v5(
          `https://exact.ly/activity/${mainnet.id}/${activityPayload.json.event.activity[0].hash}/external/${account}`,
          v5.URL,
        ),
      });
      expect(poke.enqueue).toHaveBeenCalledExactlyOnceWith({
        account,
        assets: ["0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE"],
        chainId: mainnet.id,
        factory: exaAccountFactoryAddress,
        salt: zeroAddress,
        origin: "activity",
        publicKey: owner.address.toLowerCase(),
        source: null,
      });
      expect(captureException).not.toHaveBeenCalled();
      expect(response.status).toBe(200);
    });

    it("fetches separately per chain and does not share cache between chains", async () => {
      const arbMainnet = activityChain("ARB_MAINNET");
      if (!arbMainnet) throw new Error("missing ARB_MAINNET");
      const arbKey = `lifi:tokens:${arbMainnet.id}`;
      await redis.multi().sadd(arbKey, tokenAddress).expire(arbKey, 120).exec(); // cspell:ignore sadd

      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const sendPushNotification = sendPushNotificationMock;

      const response = await appClient.index.$post(lifiPayload(account));

      await vi.waitUntil(() => sendPushNotification.mock.calls.length > 0, 5000);

      expect(fetchSpy).toHaveBeenCalledWith(
        `${lifiURL}/tokens?chains=${optMainnet.id}`,
        expect.objectContaining({ signal: expect.any(AbortSignal) }), // eslint-disable-line @typescript-eslint/no-unsafe-assignment
      );
      expect(sendPushNotification).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Funds received"),
        contents: t("{{amount}} received", { amount: { en: "5 USDT", es: "5 USDT", pt: "5 USDT" } }),
        idempotencyKey: key(account),
      });
      expect(response.status).toBe(200);
    });
  });
});

describe("webhook authentication", () => {
  it("accepts signatures bound to an owned webhook and network", async () => {
    const current = api();
    current.getWebhooks.mockResolvedValue([webhook("activity")]);
    const hook = createHook(current);
    await hook.ready;

    const response = await deliver(hook.app, payload("activity", "ANVIL"), "activity-key");

    expect(response.status).toBe(200);
  });

  it("ignores inactive, unrelated, and unselected webhooks", async () => {
    const current = api();
    current.getWebhooks.mockResolvedValue([
      webhook("inactive", "ANVIL", false),
      { ...webhook("graphql"), webhook_type: "GRAPHQL" },
      { ...webhook("other-name"), name: "activity:10" },
      { ...webhook("unnamed"), name: "" },
      webhook("other-network", "OTHER"),
      webhook("activity"),
    ]);
    const hook = createHook(current);
    await hook.ready;

    const rejected = await Promise.all(
      ["inactive", "other-name", "unnamed"].map((id) => deliver(hook.app, payload(id, "ANVIL"), `${id}-key`)),
    );
    const accepted = await deliver(hook.app, payload("activity", "ANVIL"), "activity-key");

    expect(rejected.map(({ status }) => status)).toStrictEqual([401, 401, 401]);
    expect(accepted.status).toBe(200);
    expect(current.getWebhooks).toHaveBeenCalledTimes(2);
  });

  it("reports networks without a named webhook at startup", async () => {
    const current = api();
    current.getWebhooks.mockResolvedValue([webhook("activity"), { ...webhook("unnamed", "ANVIL2"), name: "" }]);
    const hook = createHook(current);
    await hook.ready;

    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("missing activity webhook"), {
      level: "warning",
      contexts: { activity: { name: activityName, missing: ["ANVIL2"] } },
    });
  });

  it("reports nothing when every network has a named webhook", async () => {
    const current = api();
    current.getWebhooks.mockResolvedValue([webhook("activity"), webhook("second", "ANVIL2")]);
    const hook = createHook(current);
    await hook.ready;

    expect(captureException).not.toHaveBeenCalled();
  });

  it("reports nothing when a named webhook is only inactive", async () => {
    const current = api();
    current.getWebhooks.mockResolvedValue([webhook("activity"), webhook("idle", "ANVIL2", false)]);
    const hook = createHook(current);
    await hook.ready;

    expect(captureException).not.toHaveBeenCalled();
  });

  it("refreshes once and accepts a newly discovered webhook", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1000);
    const current = api();
    current.getWebhooks.mockResolvedValueOnce([webhook("old")]).mockResolvedValueOnce([webhook("old"), webhook("new")]);
    const hook = createHook(current);
    await hook.ready;
    vi.setSystemTime(2000);

    const response = await deliver(hook.app, payload("new", "ANVIL"), "new-key");

    expect(response.status).toBe(200);
    expect(current.getWebhooks).toHaveBeenCalledTimes(2);
  });

  it("coalesces concurrent refreshes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1000);
    const current = api();
    const refresh = Promise.withResolvers<Webhook[]>();
    current.getWebhooks.mockResolvedValueOnce([webhook("old")]).mockReturnValueOnce(refresh.promise);
    const hook = createHook(current);
    await hook.ready;
    vi.setSystemTime(2000);

    const first = deliver(hook.app, payload("new", "ANVIL"), "new-key");
    const second = deliver(hook.app, payload("new", "ANVIL"), "new-key");
    await vi.waitFor(() => expect(current.getWebhooks).toHaveBeenCalledTimes(2));
    refresh.resolve([webhook("new")]);

    await expect(
      Promise.all([first, second]).then((responses) => responses.map(({ status }) => status)),
    ).resolves.toStrictEqual([200, 200]);
    expect(current.getWebhooks).toHaveBeenCalledTimes(2);
  });

  it("uses the short refresh cache after an invalid delivery", async () => {
    const current = api();
    current.getWebhooks.mockResolvedValue([webhook("activity")]);
    const hook = createHook(current);
    await hook.ready;

    const first = await deliver(hook.app, payload("unknown", "ANVIL"), "unknown-key");
    const second = await deliver(hook.app, payload("unknown", "ANVIL"), "unknown-key");

    expect(first.status).toBe(401);
    expect(second.status).toBe(401);
    expect(current.getWebhooks).toHaveBeenCalledTimes(2);
  });

  it("rejects a webhook delivered under a different network", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1000);
    const current = api();
    current.getWebhooks.mockResolvedValue([webhook("activity")]);
    const hook = createHook(current);
    await hook.ready;
    vi.setSystemTime(2000);

    const known = await deliver(hook.app, payload("activity", "OPT_SEPOLIA"), "activity-key");
    const unknown = await deliver(hook.app, payload("unknown", "OTHER"), "unknown-key");

    expect(known.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(current.getWebhooks).toHaveBeenCalledOnce();
  });

  it("rejects an invalid signature without refreshing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1000);
    const current = api();
    current.getWebhooks.mockResolvedValue([webhook("activity")]);
    const hook = createHook(current);
    await hook.ready;
    vi.setSystemTime(2000);

    const response = await deliver(hook.app, payload("activity", "ANVIL"), "wrong-key");

    expect(response.status).toBe(401);
    expect(current.getWebhooks).toHaveBeenCalledOnce();
  });

  it("rejects malformed and unidentified payloads", async () => {
    const current = api();
    const hook = createHook(current);
    await hook.ready;

    const malformed = await deliver(hook.app, "{", "key");
    const unidentified = await deliver(hook.app, JSON.stringify({ event: { network: "ANVIL" } }), "key");

    expect(malformed.status).toBe(401);
    expect(unidentified.status).toBe(401);
    expect(current.getWebhooks).toHaveBeenCalledOnce();
  });

  it("fails readiness when discovery fails", async () => {
    const current = api();
    const error = new Error("alchemy failed");
    current.getWebhooks.mockRejectedValueOnce(error);

    await expect(createHook(current).ready).rejects.toBe(error);
  });
});

async function mined(hash: Promise<Hash>, reader: Pick<PublicClient, "waitForTransactionReceipt"> = anvilClient) {
  const receipt = await reader.waitForTransactionReceipt({ hash: await hash });
  expect(receipt.status).toBe("success");
  return receipt;
}

async function maturity() {
  const { timestamp } = await anvilClient.getBlock();
  return (timestamp / BigInt(MATURITY_INTERVAL) + 1n) * BigInt(MATURITY_INTERVAL);
}

function payouts({ logs }: TransactionReceipt, account: Address) {
  return parseEventLogs({ abi: erc20Abi, eventName: "Transfer", args: { from: marketUSDCAddress, to: account }, logs });
}

function market(receipt: TransactionReceipt, account: Address, fromAddress: Address = marketUSDCAddress) {
  return {
    ...activityPayload.json,
    event: {
      ...activityPayload.json.event,
      activity: payouts(receipt, account).map(
        ({ logIndex, transactionHash }) =>
          ({
            fromAddress,
            toAddress: account,
            hash: transactionHash,
            log: { logIndex: numberToHex(logIndex) },
            value: 1,
            asset: "USDC",
            category: "token",
            rawContract: { rawValue: "0x0f4240", address: usdcAddress, decimals: 6 },
          }) as const,
      ),
    },
  };
}

function notification(receipt: TransactionReceipt, account: Address) {
  const payout = payouts(receipt, account).at(-1);
  if (!payout) throw new Error("missing payout");
  return {
    userId: account,
    headings: t("Funds received"),
    contents: t("{{amount}} received and instantly started earning yield", {
      amount: Object.fromEntries(Object.entries(f(1)).map(([language, amount]) => [language, `${amount} USDC`])),
    }),
    idempotencyKey: v5(
      `https://exact.ly/activity/31337/${receipt.transactionHash}/${numberToHex(payout.logIndex)}/${account}`,
      v5.URL,
    ),
  };
}

function refund(account: Address, hash: Hash, indexes: Hex[] = ["0x3"]) {
  return {
    ...activityPayload,
    json: {
      ...activityPayload.json,
      event: {
        ...activityPayload.json.event,
        activity: indexes.map(
          (logIndex) =>
            ({
              fromAddress: "0x6d37817d118f72f362cf01e64d9454bdd8e8e92f",
              toAddress: account,
              hash,
              log: { logIndex },
              value: 5,
              asset: "USDC",
              category: "token",
              rawContract: { rawValue: "0x4c4b40", address: usdcAddress, decimals: 6 },
            }) as const,
        ),
      },
    },
  };
}

function received(account: Address, hash: Hash, amount: Record<string, string> | string) {
  return {
    userId: account,
    headings: t("Funds received"),
    contents: t("{{amount}} received and instantly started earning yield", { amount }),
    idempotencyKey: v5(`https://exact.ly/activity/31337/${hash}/0x3/${account}`, v5.URL),
  };
}

function mockLifiTokens(response: Error | Record<string, { address: string; priceUSD?: string }[]> | Response) {
  const originalFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    if ((input instanceof Request ? input.url : String(input)).includes("/tokens?chains=")) {
      return response instanceof Error
        ? Promise.reject(response)
        : Promise.resolve(
            response instanceof Response ? response : Response.json({ tokens: response }, { status: 200 }),
          );
    }
    return originalFetch(input, init);
  });
}

const activityPayload = {
  header: {},
  json: {
    id: "event",
    type: "ADDRESS_ACTIVITY",
    webhookId: "activity",
    event: {
      network: "ANVIL",
      activity: [
        {
          fromAddress: "0x3372cf7cad49a330f7b7403eaa544444d5985877",
          toAddress: "0x34716d493d69b11fd52d3242cf1eeec8585a1491",
          hash: "0x9848781a8540d8d724ed86d3565506ab35eb309b332c52fef2cef22195dd184f",
          value: 0.000_001,
          asset: "ETH",
          category: "external",
          rawContract: { rawValue: "0xe8d4a51000" },
        },
        {
          fromAddress: "0xacd03d601e5bb1b275bb94076ff46ed9d753435a",
          toAddress: "0xbaff9578e9f473ffa1431334d57fdc153e759153",
          hash: "0x2c459cae2c7cb48394c5272c67dccc71f7f251cff2cbb36b8efb9b3c9f16656b",
          value: 99.973,
          asset: "WETH",
          category: "token",
          rawContract: {
            rawValue: "0x0000000000000000000000000000000000000000000000000000000005f57788",
            address: "0x0b2c639c533813f4aa9d7837caf62653d097ff85",
            decimals: 18,
          },
        },
        {
          fromAddress: "0x6d37817d118f72f362cf01e64d9454bdd8e8e92f",
          toAddress: "0xad0e941d2693286581520d320fd37377387cd868",
          blockNum: "0x88e6e99",
          hash: "0xd297a8fbd58223c82ea80ff6a730d210cde78a5774e263fa33f589ce249e39e9",
          log: { logIndex: "0x3" },
          value: 5,
          asset: "USDT",
          category: "token",
          rawContract: {
            rawValue: "0x00000000000000000000000000000000000000000000000000000000004c4b40",
            address: "0x94b008aa00579c1307b0ef2c499ad98a8ce58e58",
            decimals: 6,
          },
        },
      ],
    },
  },
} as const;

vi.mock("@account-kit/infra", { spy: true });
vi.mock("@sentry/node", { spy: true });
vi.mock("@exactly/common/generated/chain", async (importOriginal) => {
  const original = await importOriginal<typeof C>();
  return {
    ...original,
    factoryChains: new Map([
      ...original.factoryChains,
      ...[1, 10, 56, 42_161].map(
        (id) =>
          [id, original.alchemyChains.get(id) as NonNullable<ReturnType<typeof original.factoryChains.get>>] as const,
      ),
    ]),
  };
});
beforeEach(() => {
  vi.spyOn(manteca, "findRefund").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function key(toAddress: Address, chainId = 10) {
  return v5(
    `https://exact.ly/activity/${chainId}/${activityPayload.json.event.activity[2].hash}/0x3/${toAddress}`,
    v5.URL,
  );
}

function createHook(current = alchemy, pokes: ReturnType<typeof createPoke> = poke) {
  return activity({
    alchemy: current,
    database,
    manteca,
    onesignal,
    poke: pokes,
    redis,
    sardine: createSardine("sardine", "https://sardine.test"),
  });
}

function api() {
  return {
    addWebhookAddresses: vi.fn<ReturnType<typeof createAlchemy>["addWebhookAddresses"]>(),
    createWebhook: vi.fn<ReturnType<typeof createAlchemy>["createWebhook"]>(),
    deleteWebhook: vi.fn<ReturnType<typeof createAlchemy>["deleteWebhook"]>(),
    getWebhookAddresses: vi.fn<ReturnType<typeof createAlchemy>["getWebhookAddresses"]>(),
    getWebhooks: vi.fn<ReturnType<typeof createAlchemy>["getWebhooks"]>().mockResolvedValue([]),
    headers: { "Content-Type": "application/json", "X-Alchemy-Token": "test" },
    setWebhookActive: vi.fn<ReturnType<typeof createAlchemy>["setWebhookActive"]>(),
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

function payload(webhookId: string, network: string) {
  return JSON.stringify({ webhookId, type: "ADDRESS_ACTIVITY", event: { network, activity: [] } });
}

async function deliver(app: ReturnType<typeof activity>["app"], body: string, signingKey: string) {
  return app.request("/", {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "x-alchemy-signature": createHmac("sha256", signingKey).update(body).digest("hex"),
    },
  });
}
