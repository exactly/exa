import "../mocks/auth";
import "../mocks/onesignal";
import "../mocks/panda";
import * as pax from "../mocks/pax";
import "../mocks/persona";
import * as sardine from "../mocks/sardine";
import * as segment from "../mocks/segment";
import "../mocks/wallet";

import { KeyManagementServiceClient } from "@google-cloud/kms";
import { Queue } from "bullmq";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { testClient } from "hono/testing";
import { serializeSigned } from "hono/utils/cookie";
import { SignJWT } from "jose";
import { createSecretKey } from "node:crypto";
import { env } from "node:process";
import { nonEmpty, parse, pipe, string } from "valibot";
import {
  checksumAddress,
  hexToBigInt,
  hexToBytes,
  isAddress,
  padHex,
  parseEther,
  zeroAddress,
  zeroHash,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount, privateKeyToAddress } from "viem/accounts";
import { base, optimism } from "viem/chains";
import { createSiweMessage, parseSiweMessage } from "viem/siwe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import deriveAddress from "@exactly/common/deriveAddress";
import domain from "@exactly/common/domain";
import chain, {
  exaAccountFactoryAbi,
  exaAccountFactoryAddress,
  exaPluginAbi,
  marketAbi,
  marketUSDCAddress,
  marketWETHAddress,
  wethAddress,
} from "@exactly/common/generated/chain";
import {
  BASE_PRODUCT_ID,
  CLASSIC_PRODUCT_ID,
  PHYSICAL_SIGNATURE_PRODUCT_ID,
  PLATINUM_PRODUCT_ID,
  SIGNATURE_PRODUCT_ID,
} from "@exactly/common/panda";
import { business } from "@exactly/common/tenants";
import { Address } from "@exactly/common/validation";

import route from "../../api/card";
import database, { cards, credentials } from "../../database";
import authenticate from "../../middleware/auth";
import createAuth from "../../utils/auth";
import authSecret from "../../utils/authSecret";
import exceptionType from "../../utils/exceptionType";
import createPanda from "../../utils/panda";
import createPax from "../../utils/pax";
import createPersona from "../../utils/persona";
import publicClient from "../../utils/publicClient";
import redis, { bullmq } from "../../utils/redis";
import createSardine, { session as loginSession } from "../../utils/sardine";
import createSegment from "../../utils/segment";
import ServiceError from "../../utils/ServiceError";
import wallet, { signer } from "../../utils/wallet";
import createWalletExtension from "../../utils/walletExtension";
import createCredit from "../../workers/credit/queue";

import type * as PandaModule from "../../utils/panda";
import type * as C from "@exactly/common/generated/chain";
import type * as sentry from "@sentry/node";
import type { UnofficialStatusCode } from "hono/utils/http-status";

let keeper: ReturnType<typeof wallet>;

const kms = new KeyManagementServiceClient();
const { WALLET_EXTENSION_SECRET } = env;
if (!WALLET_EXTENSION_SECRET) throw new Error("missing wallet extension secret");
const walletExtensionKey = createSecretKey(Buffer.from(WALLET_EXTENSION_SECRET, "utf8"));
const auth = createAuth(database, authSecret);
const queue = createCredit(redis);
const credit = { ...queue, enqueue: vi.fn(queue.enqueue.bind(queue)) };
const panda = createPanda({
  key: parse(pipe(string(), nonEmpty()), env.PANDA_API_KEY),
  url: parse(pipe(string(), nonEmpty()), env.PANDA_API_URL),
});
const persona = createPersona(
  parse(pipe(string(), nonEmpty()), env.PERSONA_API_KEY),
  parse(pipe(string(), nonEmpty()), env.PERSONA_URL),
);
const walletExtension = createWalletExtension(WALLET_EXTENSION_SECRET);
const dependencies = {
  auth: authenticate(undefined as never),
  credit,
  database,
  panda,
  pax: createPax({
    associateKey: parse(pipe(string(), nonEmpty()), env.PAX_ASSOCIATE_ID_KEY),
    key: parse(pipe(string(), nonEmpty()), env.PAX_API_KEY),
    url: parse(pipe(string(), nonEmpty()), env.PAX_API_URL),
  }),
  persona,
  redis,
  sardine: createSardine(
    parse(pipe(string(), nonEmpty()), env.SARDINE_API_KEY),
    parse(pipe(string(), nonEmpty()), env.SARDINE_API_URL),
  ),
  segment: createSegment(parse(pipe(string(), nonEmpty()), env.SEGMENT_WRITE_KEY)),
  walletExtension,
};
const app = route(dependencies);
const appClient = testClient(app);
const { default: createPrograms } = await vi.importActual<typeof PandaModule>("../../utils/panda");
const programs = createPrograms(
  { key: "panda", url: "https://panda.test" },
  { key: "base", url: "https://base.panda.test" },
);
const baseProgram = programs.program("BASE");
const programsClient = testClient(route({ ...dependencies, panda: programs }));

beforeAll(async () => {
  keeper = wallet(await signer("keeper", kms));
});

afterAll(() => Promise.all([kms.close(), credit.close()]));

const tenants = [
  { isBase: false, own: "OP", other: "BASE" },
  { isBase: true, own: "BASE", other: "OP" },
] as const;

describe("authenticated", () => {
  beforeAll(async () => {
    const owner = privateKeyToAddress(padHex("0xbeef"));
    const account = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner), y: zeroHash });
    const publicKey = new Uint8Array();
    await database.insert(credentials).values([
      { id: "eth", publicKey, account, factory: exaAccountFactoryAddress, pandaId: "eth" },
      {
        id: "default",
        publicKey,
        account: padHex("0x1", { size: 20 }),
        factory: exaAccountFactoryAddress,
        pandaId: "default",
      },
      {
        id: "sig",
        publicKey,
        account: padHex("0x2", { size: 20 }),
        factory: exaAccountFactoryAddress,
        pandaId: "sig",
      },
      {
        id: "404",
        publicKey,
        account: padHex("0x3", { size: 20 }),
        factory: exaAccountFactoryAddress,
        pandaId: "404",
      },
      {
        id: "debit",
        publicKey,
        account: padHex("0x4", { size: 20 }),
        factory: exaAccountFactoryAddress,
        pandaId: "debit",
      },
      {
        id: "cancel",
        publicKey,
        account: padHex("0x5", { size: 20 }),
        factory: exaAccountFactoryAddress,
        pandaId: "cancel",
      },
      {
        id: "cancel-race",
        publicKey,
        account: padHex("0x5c", { size: 20 }),
        factory: exaAccountFactoryAddress,
        pandaId: "cancel-race",
      },
      {
        id: "freeze-race",
        publicKey,
        account: padHex("0x5d", { size: 20 }),
        factory: exaAccountFactoryAddress,
        pandaId: "freeze-race",
      },
      {
        id: "migrate-card-upgraded-plugin",
        publicKey,
        account: padHex("0x6", { size: 20 }),
        factory: exaAccountFactoryAddress,
        pandaId: "migrate",
      },
      {
        id: "migrate-card-non-upgraded-plugin",
        publicKey,
        account: padHex("0x7", { size: 20 }),
        factory: exaAccountFactoryAddress,
        pandaId: "migrate",
      },
      {
        id: "frozen",
        publicKey,
        account: padHex("0x8", { size: 20 }),
        factory: exaAccountFactoryAddress,
        pandaId: "frozen",
      },
    ]);
    await database.insert(cards).values([
      { id: "543c1771-beae-4f26-b662-44ea48b40dc6", credentialId: "default", tenant: "OP", lastFour: "1234" },
      {
        id: "543c1771-beae-4f26-b662-44ea48b40dc7",
        credentialId: "sig",
        tenant: "OP",
        lastFour: "1234",
        productId: SIGNATURE_PRODUCT_ID,
      },
      {
        id: "543c1771-beae-4f26-b662-44ea48b40dc8",
        credentialId: "404",
        tenant: "OP",
        lastFour: "1234",
        status: "DELETED",
      },
      {
        id: "543c1771-beae-4f26-b662-44ea48b40dc9",
        credentialId: "frozen",
        tenant: "OP",
        lastFour: "5678",
        status: "FROZEN",
      },
    ]);

    await Promise.all([
      keeper.exaSend(
        { name: "create account", op: "exa.account" },
        {
          address: exaAccountFactoryAddress,
          abi: exaAccountFactoryAbi,
          functionName: "createAccount",
          args: [0n, [{ x: hexToBigInt(owner), y: 0n }]],
        },
      ),
      keeper.exaSend(
        { name: "mint weth", op: "exa.weth" },
        { address: wethAddress, abi: mockERC20Abi, functionName: "mint", args: [account, parseEther("1")] },
      ),
    ]);
    await keeper.exaSend(
      { name: "poke", op: "exa.poke" },
      { address: account, abi: exaPluginAbi, functionName: "poke", args: [marketWETHAddress] },
    );
  });

  afterEach(async () => {
    await redis.ping();
    await new Promise((resolve) => setImmediate(resolve));
    vi.resetAllMocks();
  });
  beforeEach(() => {
    vi.spyOn(persona, "getAccount").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
    vi.spyOn(panda, "getCards").mockResolvedValue([]);
  });

  it("returns 404 card not found", async () => {
    const response = await appClient.index.$get(
      { header: { sessionid: "fakeSession" } },
      { headers: { "test-credential-id": "404" } },
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toStrictEqual({ code: "no card" });
  });

  it("returns 404 card not found when card is deleted", async () => {
    const response = await appClient.index.$get(
      { header: { sessionid: "fakeSession" } },
      { headers: { "test-credential-id": "404" } },
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toStrictEqual({ code: "no card" });
  });

  it("returns 404 card not found when card is not a panda card", async () => {
    const credentialId = "legacy-card";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x4055", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database
      .insert(cards)
      .values({ id: "4b52a1d0f2c94e3d8a7b6c5d4e3f2a1b", credentialId, tenant: "OP", lastFour: "8888" });
    const getCard = vi.spyOn(panda, "getCard");
    const getSecrets = vi.spyOn(panda, "getSecrets");
    const getPIN = vi.spyOn(panda, "getPIN");

    const response = await appClient.index.$get(
      { header: { sessionid: "fakeSession" } },
      { headers: { "test-credential-id": credentialId } },
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toStrictEqual({ code: "no card" });
    expect(getCard).not.toHaveBeenCalled();
    expect(getSecrets).not.toHaveBeenCalled();
    expect(getPIN).not.toHaveBeenCalled();
  });

  it("returns 404 card not found on update", async () => {
    const response = await appClient.index.$patch({
      // @ts-expect-error - bad hono patch type
      header: { "test-credential-id": "404" },
      json: { status: "FROZEN" },
    });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toStrictEqual({ code: "no card" });
  });

  it("returns 400 when the mode exceeds the market pools", async () => {
    const credentialId = "mode-over-pools";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x40d1", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database.insert(cards).values({ id: credentialId, credentialId, tenant: "OP", lastFour: "1003" });
    const max =
      (await publicClient.readContract({
        address: marketUSDCAddress,
        abi: marketAbi,
        functionName: "maxFuturePools",
      })) - 1;
    const updateCard = vi.spyOn(panda, "updateCard");

    const response = await appClient.index.$patch({
      // @ts-expect-error - bad hono patch type
      header: { "test-credential-id": credentialId },
      json: { mode: max + 1 },
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toStrictEqual({ code: "too many installments", max });
    await expect(
      database.query.cards.findFirst({ columns: { mode: true }, where: eq(cards.id, credentialId) }),
    ).resolves.toStrictEqual({ mode: 0 });
    expect(updateCard).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("sets the mode up to the market pools and back to debit", async () => {
    const credentialId = "mode-at-pools";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x40d2", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database.insert(cards).values({ id: credentialId, credentialId, tenant: "OP", lastFour: "1004" });
    const max =
      (await publicClient.readContract({
        address: marketUSDCAddress,
        abi: marketAbi,
        functionName: "maxFuturePools",
      })) - 1;
    const updateCard = vi.spyOn(panda, "updateCard");

    const installments = await appClient.index.$patch({
      // @ts-expect-error - bad hono patch type
      header: { "test-credential-id": credentialId },
      json: { mode: max },
    });

    expect(installments.status).toBe(200);
    await expect(installments.json()).resolves.toStrictEqual({ mode: max });
    await expect(
      database.query.cards.findFirst({ columns: { mode: true }, where: eq(cards.id, credentialId) }),
    ).resolves.toStrictEqual({ mode: max });

    const debit = await appClient.index.$patch({
      // @ts-expect-error - bad hono patch type
      header: { "test-credential-id": credentialId },
      json: { mode: 0 },
    });

    expect(debit.status).toBe(200);
    await expect(debit.json()).resolves.toStrictEqual({ mode: 0 });
    await expect(
      database.query.cards.findFirst({ columns: { mode: true }, where: eq(cards.id, credentialId) }),
    ).resolves.toStrictEqual({ mode: 0 });
    expect(updateCard).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns 404 no card and deletes a card canceled on panda", async () => {
    const credentialId = "get-canceled";
    const cardId = "00000000-0000-4000-8000-000000000008";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x404e", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database
      .insert(cards)
      .values({ id: cardId, credentialId, tenant: "OP", lastFour: "9994", productId: SIGNATURE_PRODUCT_ID });

    vi.spyOn(panda, "getCard").mockResolvedValueOnce({ ...cardTemplate, id: cardId, status: "canceled" });
    const getUser = vi.spyOn(panda, "getUser").mockResolvedValue(userTemplate);

    const response = await appClient.index.$get({ header: {} }, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toStrictEqual({ code: "no card" });
    await expect(
      database.query.cards.findFirst({ columns: { status: true }, where: eq(cards.id, cardId) }),
    ).resolves.toStrictEqual({ status: "DELETED" });
    expect(captureException).not.toHaveBeenCalled();
    expect(getUser).not.toHaveBeenCalled();
  });

  it("returns 404 no card and deletes a card canceled on panda when secrets fail", async () => {
    const credentialId = "get-canceled-secrets";
    const cardId = "00000000-0000-4000-8000-0000000000e6";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x40a6", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database
      .insert(cards)
      .values({ id: cardId, credentialId, tenant: "OP", lastFour: "9996", productId: SIGNATURE_PRODUCT_ID });

    vi.spyOn(panda, "getCard").mockResolvedValueOnce({ ...cardTemplate, id: cardId, status: "canceled" });
    const getUser = vi.spyOn(panda, "getUser").mockResolvedValue(userTemplate);
    vi.spyOn(panda, "getSecrets").mockRejectedValueOnce(
      new ServiceError(
        "Panda",
        400,
        '{"message":"Cannot retrieve details for a non-active card","error":"BadRequestError","statusCode":400}',
        "BadRequestError",
        "Cannot retrieve details for a non-active card",
      ),
    );
    vi.spyOn(panda, "getPIN").mockResolvedValueOnce(pinTemplate);

    const response = await appClient.index.$get(
      { header: { sessionid: "fakeSession" } },
      { headers: { "test-credential-id": credentialId } },
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toStrictEqual({ code: "no card" });
    await expect(
      database.query.cards.findFirst({ columns: { status: true }, where: eq(cards.id, cardId) }),
    ).resolves.toStrictEqual({ status: "DELETED" });
    expect(captureException).not.toHaveBeenCalled();
    expect(getUser).not.toHaveBeenCalled();
  });

  it.each(tenants)("returns 404 card not found when the card belongs to $other tenant", async ({ isBase, other }) => {
    mocks.isBase.mockReturnValue(isBase);
    const credentialId = `tenant-get-${other}`;
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex(isBase ? "0x4156" : "0x4056", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database.insert(cards).values({ id: credentialId, credentialId, tenant: other, lastFour: "1001" });
    const getCard = vi.spyOn(panda, "getCard");
    const getSecrets = vi.spyOn(panda, "getSecrets");

    const response = await appClient.index.$get(
      { header: { sessionid: "fakeSession" } },
      { headers: { "test-credential-id": credentialId } },
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toStrictEqual({ code: "no card" });
    expect(getCard).not.toHaveBeenCalled();
    expect(getSecrets).not.toHaveBeenCalled();
  });

  it.each(tenants)(
    "returns 404 card not found on update when the card belongs to $other tenant",
    async ({ isBase, other }) => {
      mocks.isBase.mockReturnValue(isBase);
      const credentialId = `tenant-patch-${other}`;
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account: padHex(isBase ? "0x4157" : "0x4057", { size: 20 }),
        factory: exaAccountFactoryAddress,
        pandaId: credentialId,
      });
      await database.insert(cards).values({ id: credentialId, credentialId, tenant: other, lastFour: "1002" });
      const updateCard = vi.spyOn(panda, "updateCard");

      const response = await appClient.index.$patch({
        // @ts-expect-error - bad hono patch type
        header: { "test-credential-id": credentialId },
        json: { status: "FROZEN" },
      });

      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toStrictEqual({ code: "no card" });
      expect(updateCard).not.toHaveBeenCalled();
      await expect(
        database.query.cards.findFirst({
          columns: { status: true, tenant: true },
          where: eq(cards.id, credentialId),
        }),
      ).resolves.toStrictEqual({ status: "ACTIVE", tenant: other });
    },
  );

  it("returns panda card as default platinum product", async () => {
    vi.spyOn(panda, "getSecrets").mockResolvedValueOnce(panTemplate);
    vi.spyOn(panda, "getPIN").mockResolvedValueOnce(pinTemplate);

    vi.spyOn(panda, "getCard").mockResolvedValueOnce({ ...cardTemplate });
    vi.spyOn(panda, "getUser").mockResolvedValueOnce(userTemplate);
    const processorDetails = vi.spyOn(panda, "getProcessorDetails").mockResolvedValueOnce({
      processorCardId: "proc-default",
      timeBasedSecret: "secret-default",
    });

    const response = await appClient.index.$get(
      { header: { sessionid: "fakeSession" } },
      { headers: { "test-credential-id": "default" } },
    );
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBeNull();
    expect(json).toStrictEqual({
      ...panTemplate,
      ...pinTemplate,
      cardId: "543c1771-beae-4f26-b662-44ea48b40dc6",
      displayName: "First Last",
      expirationMonth: "9",
      expirationYear: "2029",
      lastFour: "1234",
      mode: 0,
      provider: "panda",
      status: "ACTIVE",
      limit: { amount: 5000, frequency: "per24HourPeriod" },
      productId: PLATINUM_PRODUCT_ID,
    });
    expect(processorDetails).not.toHaveBeenCalled();
  });

  it("returns panda card provisioning when requested", async () => {
    vi.spyOn(panda, "getSecrets").mockResolvedValueOnce(panTemplate);
    vi.spyOn(panda, "getPIN").mockResolvedValueOnce(pinTemplate);
    vi.spyOn(panda, "getCard").mockResolvedValueOnce(cardTemplate);
    vi.spyOn(panda, "getUser").mockResolvedValueOnce(userTemplate);
    const processorDetails = vi.spyOn(panda, "getProcessorDetails").mockResolvedValueOnce({
      processorCardId: "proc-default",
      timeBasedSecret: "secret-default",
    });

    const response = await appClient.index.$get(
      { header: { sessionid: "fakeSession" }, query: { scope: "provisioning" } },
      { headers: { "test-credential-id": "default" } },
    );
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(json).toStrictEqual({
      ...panTemplate,
      ...pinTemplate,
      cardId: "543c1771-beae-4f26-b662-44ea48b40dc6",
      displayName: "First Last",
      expirationMonth: "9",
      expirationYear: "2029",
      lastFour: "1234",
      mode: 0,
      provider: "panda",
      status: "ACTIVE",
      limit: { amount: 5000, frequency: "per24HourPeriod" },
      productId: PLATINUM_PRODUCT_ID,
      provisioning: { id: "proc-default", secret: "secret-default" },
    });
    expect(processorDetails).toHaveBeenCalledExactlyOnceWith("543c1771-beae-4f26-b662-44ea48b40dc6");
  });

  it("returns panda card with signature product id", async () => {
    vi.spyOn(panda, "getSecrets").mockResolvedValueOnce(panTemplate);
    vi.spyOn(panda, "getPIN").mockResolvedValueOnce(pinTemplate);

    vi.spyOn(panda, "getCard").mockResolvedValueOnce(cardTemplate);
    vi.spyOn(panda, "getUser").mockResolvedValueOnce(userTemplate);
    const processorDetails = vi.spyOn(panda, "getProcessorDetails").mockResolvedValueOnce({
      processorCardId: "proc-sig",
      timeBasedSecret: "secret-sig",
    });

    const response = await appClient.index.$get(
      { header: { sessionid: "fakeSession" } },
      { headers: { "test-credential-id": "sig" } },
    );
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBeNull();
    expect(json).toStrictEqual({
      ...panTemplate,
      ...pinTemplate,
      cardId: "543c1771-beae-4f26-b662-44ea48b40dc7",
      displayName: "First Last",
      expirationMonth: "9",
      expirationYear: "2029",
      lastFour: "1234",
      mode: 0,
      provider: "panda",
      status: "ACTIVE",
      limit: { amount: 5000, frequency: "per24HourPeriod" },
      productId: SIGNATURE_PRODUCT_ID,
    });
    expect(processorDetails).not.toHaveBeenCalled();
  });

  it("returns the card holder as display name for business cards", async () => {
    vi.spyOn(panda, "getCard").mockResolvedValueOnce({ ...cardTemplate, userId: "company-user" });
    vi.spyOn(panda, "getUser").mockResolvedValueOnce({ ...userTemplate, firstName: "Card", lastName: "Holder" });

    const response = await appClient.index.$get({ header: {} }, { headers: { "test-credential-id": "default" } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({
      cardId: "543c1771-beae-4f26-b662-44ea48b40dc6",
      displayName: "Card Holder",
      expirationMonth: "9",
      expirationYear: "2029",
      lastFour: "1234",
      mode: 0,
      provider: "panda",
      status: "ACTIVE",
      limit: { amount: 5000, frequency: "per24HourPeriod" },
      productId: PLATINUM_PRODUCT_ID,
    });
    expect(panda.getUser).toHaveBeenCalledExactlyOnceWith("company-user");
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns 403 no panda when no panda customer", async () => {
    const foo = deriveAddress(exaAccountFactoryAddress, {
      x: padHex(privateKeyToAddress(padHex("0xf00"))),
      y: zeroHash,
    });

    await database.insert(credentials).values([
      {
        id: foo,
        publicKey: new Uint8Array(),
        account: foo,
        factory: exaAccountFactoryAddress,
      },
    ]);

    const response = await appClient.index.$get(
      { header: { sessionid: "fakeSession" } },
      { headers: { "test-credential-id": foo } },
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code: "no panda" });
  });

  it("returns 403 offboarded and keeps the card when panda user is not found", async () => {
    const credentialId = "get-lost-user";
    const cardId = "00000000-0000-4000-8000-0000000000e1";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x40a1", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database
      .insert(cards)
      .values({ id: cardId, credentialId, tenant: "OP", lastFour: "9993", productId: SIGNATURE_PRODUCT_ID });

    vi.spyOn(panda, "getCard").mockResolvedValueOnce({ ...cardTemplate, id: cardId });
    vi.spyOn(panda, "getUser").mockRejectedValueOnce(
      new ServiceError(
        "Panda",
        404,
        '{"message":"Not Found","error":"NotFoundError","statusCode":404}',
        "NotFoundError",
        "Not Found",
      ),
    );

    const response = await appClient.index.$get({ header: {} }, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code: "offboarded" });
    await expect(
      database.query.cards.findFirst({ columns: { status: true }, where: eq(cards.id, cardId) }),
    ).resolves.toStrictEqual({ status: "ACTIVE" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError) as ServiceError, {
      level: "warning",
      fingerprint: ["{{ default }}", "PandaNotFound"],
      extra: {
        cardId,
        credentialId,
        pandaId: credentialId,
        status: "ACTIVE",
        shouldCapture: true,
        userIssue: "PandaNotFound",
      },
    });
  });

  it("returns 403 when panda user is not approved on get", async () => {
    vi.spyOn(panda, "getSecrets").mockResolvedValueOnce(panTemplate);
    vi.spyOn(panda, "getPIN").mockResolvedValueOnce(pinTemplate);
    vi.spyOn(panda, "getCard").mockResolvedValueOnce(cardTemplate);
    vi.spyOn(panda, "getUser").mockRejectedValueOnce(
      new ServiceError(
        "Panda",
        403,
        '{"message":"User exists but is not approved yet","error":"ForbiddenError","statusCode":403}',
        "ForbiddenError",
        "User exists but is not approved yet",
      ),
    );
    vi.spyOn(panda, "getProcessorDetails").mockResolvedValueOnce({
      processorCardId: "proc-x",
      timeBasedSecret: "secret-x",
    });

    const response = await appClient.index.$get(
      { header: { sessionid: "fakeSession" } },
      { headers: { "test-credential-id": "default" } },
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code: "no panda" });
    expect(captureException).toHaveBeenCalledOnce();
  });

  it("returns 403 when panda user is not approved on get with plain text", async () => {
    vi.spyOn(panda, "getSecrets").mockResolvedValueOnce(panTemplate);
    vi.spyOn(panda, "getPIN").mockResolvedValueOnce(pinTemplate);
    vi.spyOn(panda, "getCard").mockResolvedValueOnce(cardTemplate);
    vi.spyOn(panda, "getUser").mockRejectedValueOnce(
      new ServiceError(
        "Panda",
        403,
        "user exists but is not approved",
        "ForbiddenError",
        "user exists but is not approved",
      ),
    );
    vi.spyOn(panda, "getProcessorDetails").mockResolvedValueOnce({
      processorCardId: "proc-x",
      timeBasedSecret: "secret-x",
    });

    const response = await appClient.index.$get(
      { header: { sessionid: "fakeSession" } },
      { headers: { "test-credential-id": "default" } },
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code: "no panda" });
    expect(captureException).toHaveBeenCalledOnce();
  });

  it("returns 403 offboarded when panda user is not found on get with empty body", async () => {
    const credentialId = "get-lost-user-empty";
    const cardId = "00000000-0000-4000-8000-0000000000e2";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x40a2", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database
      .insert(cards)
      .values({ id: cardId, credentialId, tenant: "OP", lastFour: "9993", productId: SIGNATURE_PRODUCT_ID });

    vi.spyOn(panda, "getCard").mockResolvedValueOnce({ ...cardTemplate, id: cardId });
    vi.spyOn(panda, "getUser").mockRejectedValueOnce(new ServiceError("Panda", 404, "", "NotFoundError"));

    const response = await appClient.index.$get({ header: {} }, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code: "offboarded" });
    await expect(
      database.query.cards.findFirst({ columns: { status: true }, where: eq(cards.id, cardId) }),
    ).resolves.toStrictEqual({ status: "ACTIVE" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError) as ServiceError, {
      level: "warning",
      fingerprint: ["{{ default }}", "PandaNotFound"],
      extra: {
        cardId,
        credentialId,
        pandaId: credentialId,
        status: "ACTIVE",
        shouldCapture: true,
        userIssue: "PandaNotFound",
      },
    });
  });

  it("returns 404 no card without waiting for pending card extras", async () => {
    const credentialId = "get-canceled-pending";
    const cardId = "00000000-0000-4000-8000-0000000000f1";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x40f1", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database
      .insert(cards)
      .values({ id: cardId, credentialId, tenant: "OP", lastFour: "9991", productId: SIGNATURE_PRODUCT_ID });

    vi.spyOn(panda, "getCard").mockResolvedValueOnce({ ...cardTemplate, id: cardId, status: "canceled" });
    const getUser = vi.spyOn(panda, "getUser");
    const getSecrets = vi.spyOn(panda, "getSecrets").mockReturnValueOnce(new Promise(() => undefined));
    vi.spyOn(panda, "getPIN").mockResolvedValueOnce(pinTemplate);

    const response = await appClient.index.$get(
      { header: { sessionid: "fakeSession" } },
      { headers: { "test-credential-id": credentialId } },
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toStrictEqual({ code: "no card" });
    await expect(
      database.query.cards.findFirst({ columns: { status: true }, where: eq(cards.id, cardId) }),
    ).resolves.toStrictEqual({ status: "DELETED" });
    expect(getSecrets).toHaveBeenCalledExactlyOnceWith(cardId, "fakeSession");
    expect(getUser).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns 403 offboarded without waiting for pending card extras", async () => {
    const credentialId = "get-lost-user-pending";
    const cardId = "00000000-0000-4000-8000-0000000000f2";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x40f2", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database
      .insert(cards)
      .values({ id: cardId, credentialId, tenant: "OP", lastFour: "9992", productId: SIGNATURE_PRODUCT_ID });

    vi.spyOn(panda, "getCard").mockResolvedValueOnce({ ...cardTemplate, id: cardId });
    vi.spyOn(panda, "getUser").mockRejectedValueOnce(new ServiceError("Panda", 404, "", "NotFoundError"));
    const getSecrets = vi.spyOn(panda, "getSecrets").mockReturnValueOnce(new Promise(() => undefined));
    vi.spyOn(panda, "getPIN").mockResolvedValueOnce(pinTemplate);

    const response = await appClient.index.$get(
      { header: { sessionid: "fakeSession" } },
      { headers: { "test-credential-id": credentialId } },
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code: "offboarded" });
    await expect(
      database.query.cards.findFirst({ columns: { status: true }, where: eq(cards.id, cardId) }),
    ).resolves.toStrictEqual({ status: "ACTIVE" });
    expect(getSecrets).toHaveBeenCalledExactlyOnceWith(cardId, "fakeSession");
    expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError) as ServiceError, {
      level: "warning",
      fingerprint: ["{{ default }}", "PandaNotFound"],
      extra: {
        cardId,
        credentialId,
        pandaId: credentialId,
        status: "ACTIVE",
        shouldCapture: true,
        userIssue: "PandaNotFound",
      },
    });
  });

  it("returns 403 offboarded when panda user is not found and secrets fail", async () => {
    const credentialId = "get-lost-user-secrets";
    const cardId = "00000000-0000-4000-8000-0000000000e4";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x40a5", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database
      .insert(cards)
      .values({ id: cardId, credentialId, tenant: "OP", lastFour: "9994", productId: SIGNATURE_PRODUCT_ID });

    vi.spyOn(panda, "getCard").mockResolvedValueOnce({ ...cardTemplate, id: cardId });
    vi.spyOn(panda, "getUser").mockRejectedValueOnce(new ServiceError("Panda", 404, "", "NotFoundError"));
    vi.spyOn(panda, "getSecrets").mockRejectedValueOnce(
      new ServiceError(
        "Panda",
        400,
        '{"message":"Cannot retrieve details for a non-active card","error":"BadRequestError","statusCode":400}',
        "BadRequestError",
        "Cannot retrieve details for a non-active card",
      ),
    );
    vi.spyOn(panda, "getPIN").mockResolvedValueOnce(pinTemplate);

    const response = await appClient.index.$get(
      { header: { sessionid: "fakeSession" } },
      { headers: { "test-credential-id": credentialId } },
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code: "offboarded" });
    await expect(
      database.query.cards.findFirst({ columns: { status: true }, where: eq(cards.id, cardId) }),
    ).resolves.toStrictEqual({ status: "ACTIVE" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError) as ServiceError, {
      level: "warning",
      fingerprint: ["{{ default }}", "PandaNotFound"],
      extra: {
        cardId,
        credentialId,
        pandaId: credentialId,
        status: "ACTIVE",
        shouldCapture: true,
        userIssue: "PandaNotFound",
      },
    });
  });

  it.each([
    { status: "locked" as const, suffix: "f3" },
    { status: "notActivated" as const, suffix: "f4" },
  ])("returns 403 card not active without waiting for secrets of a $status card", async ({ status, suffix }) => {
    const credentialId = `get-secrets-${status}`;
    const cardId = `00000000-0000-4000-8000-0000000000${suffix}`;
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex(`0x40${suffix}`, { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database
      .insert(cards)
      .values({ id: cardId, credentialId, tenant: "OP", lastFour: "9993", productId: SIGNATURE_PRODUCT_ID });

    vi.spyOn(panda, "getCard").mockResolvedValueOnce({ ...cardTemplate, id: cardId, status });
    vi.spyOn(panda, "getUser").mockResolvedValueOnce(userTemplate);
    const getSecrets = vi
      .spyOn(panda, "getSecrets")
      .mockRejectedValueOnce(
        new ServiceError(
          "Panda",
          400,
          '{"message":"Cannot retrieve details for a non-active card","error":"BadRequestError","statusCode":400}',
          "BadRequestError",
          "Cannot retrieve details for a non-active card",
        ),
      );
    vi.spyOn(panda, "getPIN").mockReturnValueOnce(new Promise(() => undefined));

    const response = await appClient.index.$get(
      { header: { sessionid: "fakeSession" } },
      { headers: { "test-credential-id": credentialId } },
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code: "card not active" });
    await expect(
      database.query.cards.findFirst({ columns: { status: true }, where: eq(cards.id, cardId) }),
    ).resolves.toStrictEqual({ status: "ACTIVE" });
    expect(getSecrets).toHaveBeenCalledExactlyOnceWith(cardId, "fakeSession");
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns a locked card without secrets when no session id is sent", async () => {
    const credentialId = "get-locked";
    const cardId = "00000000-0000-4000-8000-0000000000f5";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x40f5", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database
      .insert(cards)
      .values({ id: cardId, credentialId, tenant: "OP", lastFour: "9990", productId: SIGNATURE_PRODUCT_ID });

    vi.spyOn(panda, "getCard").mockResolvedValueOnce({ ...cardTemplate, id: cardId, status: "locked" });
    vi.spyOn(panda, "getUser").mockResolvedValueOnce(userTemplate);
    const getSecrets = vi.spyOn(panda, "getSecrets");
    const getPIN = vi.spyOn(panda, "getPIN");

    const response = await appClient.index.$get({ header: {} }, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({
      cardId,
      displayName: "First Last",
      expirationMonth: "9",
      expirationYear: "2029",
      lastFour: "9990",
      limit: { amount: 5000, frequency: "per24HourPeriod" },
      mode: 0,
      productId: SIGNATURE_PRODUCT_ID,
      provider: "panda",
      status: "ACTIVE",
    });
    expect(getSecrets).not.toHaveBeenCalled();
    expect(getPIN).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("throws when panda user is forbidden on get with empty body", async () => {
    vi.spyOn(panda, "getSecrets").mockResolvedValueOnce(panTemplate);
    vi.spyOn(panda, "getPIN").mockResolvedValueOnce(pinTemplate);
    vi.spyOn(panda, "getCard").mockResolvedValueOnce(cardTemplate);
    vi.spyOn(panda, "getUser").mockRejectedValueOnce(new HTTPException(500, { message: "unexpected panda failure" }));
    vi.spyOn(panda, "getProcessorDetails").mockResolvedValueOnce({
      processorCardId: "proc-x",
      timeBasedSecret: "secret-x",
    });

    const response = await appClient.index.$get(
      { header: { sessionid: "fakeSession" } },
      { headers: { "test-credential-id": "default" } },
    );

    expect(response.status).toBe(500);
  });

  it("returns 403 without capture when frozen card user is not approved on get", async () => {
    vi.spyOn(panda, "getSecrets").mockResolvedValueOnce(panTemplate);
    vi.spyOn(panda, "getPIN").mockResolvedValueOnce(pinTemplate);
    vi.spyOn(panda, "getCard").mockResolvedValueOnce(cardTemplate);
    vi.spyOn(panda, "getUser").mockRejectedValueOnce(
      new ServiceError(
        "Panda",
        403,
        '{"message":"User exists, but is not approved","error":"ForbiddenError","statusCode":403}',
        "ForbiddenError",
        "User exists, but is not approved",
      ),
    );
    vi.spyOn(panda, "getProcessorDetails").mockResolvedValueOnce({
      processorCardId: "proc-x",
      timeBasedSecret: "secret-x",
    });

    const response = await appClient.index.$get(
      { header: { sessionid: "fakeSession" } },
      { headers: { "test-credential-id": "frozen" } },
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code: "no panda" });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("throws when getUser fails with non-404 error", async () => {
    vi.spyOn(panda, "getSecrets").mockResolvedValueOnce(panTemplate);
    vi.spyOn(panda, "getPIN").mockResolvedValueOnce(pinTemplate);
    vi.spyOn(panda, "getCard").mockResolvedValueOnce(cardTemplate);
    vi.spyOn(panda, "getUser").mockRejectedValueOnce(new HTTPException(500, { message: "internal server error" }));
    vi.spyOn(panda, "getProcessorDetails").mockResolvedValueOnce({
      processorCardId: "proc-x",
      timeBasedSecret: "secret-x",
    });

    const response = await appClient.index.$get(
      { header: { sessionid: "fakeSession" } },
      { headers: { "test-credential-id": "default" } },
    );

    expect(response.status).toBe(500);
  });

  it("returns 403 when panda user exists but is not approved", async () => {
    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: "pandaId", applicationStatus: "denied" });
    const credentialId = "not-approved";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x4040", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code: "kyc not approved" });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("throws when createCard fails with empty-body 403", async () => {
    const credentialId = "not-approved-empty";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x4045", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });

    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: "pandaId", applicationStatus: "approved" });
    const createCard = vi
      .spyOn(panda, "createCard")
      .mockRejectedValueOnce(new HTTPException(500, { message: "unexpected panda failure" }));

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(500);
    expect(createCard).toHaveBeenCalledOnce();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("throws when createCard fails with a different 403 error", async () => {
    const credentialId = "not-approved-different";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x4041", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });

    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: "pandaId", applicationStatus: "approved" });
    const createCard = vi
      .spyOn(panda, "createCard")
      .mockRejectedValueOnce(new HTTPException(500, { message: "User is locked" }));

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(500);
    expect(createCard).toHaveBeenCalledOnce();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns 409 card limit reached when panda rejects with the max cards error", async () => {
    const credentialId = "card-limit-reached";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x4042", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });

    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: "pandaId", applicationStatus: "approved" });
    const createCard = vi
      .spyOn(panda, "createCard")
      .mockRejectedValueOnce(
        new ServiceError(
          "Panda",
          400,
          '{"message":"User has reached the maximum number of cards allowed: 3","error":"BadRequestError","statusCode":400}',
        ),
      );

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toStrictEqual({ code: "card limit reached" });
    expect(createCard).toHaveBeenCalledOnce();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError) as ServiceError, {
      level: "warning",
      fingerprint: ["card-limit-reached"],
      extra: { credentialId, pandaId: credentialId },
    });
    const persisted = await database.query.cards.findFirst({ where: eq(cards.credentialId, credentialId) });
    expect(persisted).toBeUndefined();
  });

  it("returns 409 card limit reached without checking kyc when user has a frozen signature card", async () => {
    const credentialId = crypto.randomUUID();
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: privateKeyToAddress(generatePrivateKey()),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database.insert(cards).values({
      id: crypto.randomUUID(),
      credentialId,
      tenant: "OP",
      lastFour: "0001",
      productId: SIGNATURE_PRODUCT_ID,
      status: "FROZEN",
    });

    vi.spyOn(panda, "getCard").mockResolvedValueOnce({ ...cardTemplate, status: "locked" });
    const getApplicationStatus = vi.spyOn(panda, "getApplicationStatus");
    const createCard = vi.spyOn(panda, "createCard");

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toStrictEqual({ code: "card limit reached" });
    expect(getApplicationStatus).not.toHaveBeenCalled();
    expect(createCard).not.toHaveBeenCalled();
  });

  it("throws when createCard fails with an unrelated 400 error", async () => {
    const credentialId = "card-bad-request";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x4043", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });

    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: "pandaId", applicationStatus: "approved" });
    const createCard = vi
      .spyOn(panda, "createCard")
      .mockRejectedValueOnce(
        new ServiceError("Panda", 400, '{"message":"Invalid request","error":"BadRequestError","statusCode":400}'),
      );

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(500);
    expect(createCard).toHaveBeenCalledOnce();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("adopts an existing active panda card instead of creating a duplicate", async () => {
    const credentialId = "orphan-adopt";
    const orphanId = "00000000-0000-4000-8000-0000000000aa";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x4051", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });

    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: "pandaId", applicationStatus: "approved" });
    vi.spyOn(panda, "getCards").mockResolvedValueOnce([
      { id: orphanId, type: "virtual", status: "active", last4: "4242", expirationMonth: "9", expirationYear: "2029" },
    ]);
    const createCard = vi.spyOn(panda, "createCard");
    vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
      id: "acc_orphan",
      type: "account",
      attributes: {
        "country-code": "SA",
        "name-first": "محمد",
        "name-last": "المصري",
        fields: {
          card_limit_usd: { value: 20_000 },
          documents: {
            value: [
              {
                value: {
                  id_class: { value: "pp" },
                  id_document_id: { value: "doc_orphan" },
                  id_issuing_country: { value: "EG" },
                },
              },
            ],
          },
        },
      },
    });
    const getDocument = vi.spyOn(persona, "getDocument");
    const updateCard = vi.spyOn(panda, "updateCard").mockResolvedValueOnce({ ...cardTemplate, id: orphanId });

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({
      status: "ACTIVE",
      lastFour: "4242",
      cardId: orphanId,
      productId: SIGNATURE_PRODUCT_ID,
    });
    expect(createCard).not.toHaveBeenCalled();
    expect(updateCard).toHaveBeenCalledExactlyOnceWith({
      id: orphanId,
      limit: { amount: 2_000_000, frequency: "per7DayPeriod" },
    });
    expect(getDocument).not.toHaveBeenCalled();
    const adopted = await database.query.cards.findFirst({
      columns: { id: true, status: true, lastFour: true, productId: true },
      where: eq(cards.credentialId, credentialId),
    });
    expect(adopted).toStrictEqual({
      id: orphanId,
      status: "ACTIVE",
      lastFour: "4242",
      productId: SIGNATURE_PRODUCT_ID,
    });
    expect(credit.enqueue).toHaveBeenCalledExactlyOnceWith(padHex("0x4051", { size: 20 }));
    expect(
      vi
        .mocked(captureException)
        .mock.calls.filter(([, context]) =>
          (context as undefined | { fingerprint?: string[] })?.fingerprint?.includes("orphan-card-adopted"),
        ),
    ).toStrictEqual([
      [
        expect.any(Error) as Error,
        {
          level: "warning",
          fingerprint: ["orphan-card-adopted"],
          extra: { credentialId, pandaId: credentialId, cardId: orphanId },
        },
      ],
    ]);
  });

  it("adopts only the first active card when panda has multiple orphans", async () => {
    const credentialId = "orphan-multi";
    const account = padHex("0x4053", { size: 20 });
    const first = "00000000-0000-4000-8000-0000000000c1";
    const second = "00000000-0000-4000-8000-0000000000c2";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account,
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });

    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: "pandaId", applicationStatus: "approved" });
    vi.spyOn(panda, "getCards").mockResolvedValueOnce([
      { id: first, type: "virtual", status: "active", last4: "4444", expirationMonth: "9", expirationYear: "2029" },
      { id: second, type: "virtual", status: "active", last4: "5555", expirationMonth: "9", expirationYear: "2029" },
      {
        id: "00000000-0000-4000-8000-0000000000c3",
        type: "virtual",
        status: "canceled",
        last4: "6666",
        expirationMonth: "9",
        expirationYear: "2029",
      },
    ]);
    const createCard = vi.spyOn(panda, "createCard");
    const updateCard = vi.spyOn(panda, "updateCard");

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({
      status: "ACTIVE",
      lastFour: "4444",
      cardId: first,
      productId: SIGNATURE_PRODUCT_ID,
    });
    expect(createCard).not.toHaveBeenCalled();
    expect(updateCard).not.toHaveBeenCalled();
    const persisted = await database.query.cards.findMany({
      columns: { id: true },
      where: eq(cards.credentialId, credentialId),
    });
    expect(persisted).toStrictEqual([{ id: first }]);
    expect(credit.enqueue).toHaveBeenCalledExactlyOnceWith(account);
    expect(
      vi
        .mocked(captureException)
        .mock.calls.filter(([, context]) =>
          (context as undefined | { fingerprint?: string[] })?.fingerprint?.includes("orphan-card-adopted"),
        ),
    ).toStrictEqual([
      [
        expect.any(Error) as Error,
        {
          level: "warning",
          fingerprint: ["orphan-card-adopted"],
          extra: { credentialId, pandaId: credentialId, cardId: first },
        },
      ],
    ]);
  });
  it("adopts an unknown orphan without reviving deleted card history", async () => {
    const credentialId = "orphan-history";
    const account = padHex("0x4097", { size: 20 });
    const deletedId = "00000000-0000-4000-8000-0000000000f7";
    const orphanId = "00000000-0000-4000-8000-0000000000f8";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account,
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database.insert(cards).values({
      id: deletedId,
      credentialId,
      tenant: "OP",
      status: "DELETED",
      lastFour: "7777",
      productId: SIGNATURE_PRODUCT_ID,
    });

    const getCard = vi.spyOn(panda, "getCard");
    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: "pandaId", applicationStatus: "approved" });
    vi.spyOn(panda, "getCards").mockResolvedValueOnce([
      { id: deletedId, type: "virtual", status: "active", last4: "7777", expirationMonth: "9", expirationYear: "2029" },
      { id: orphanId, type: "virtual", status: "active", last4: "8888", expirationMonth: "9", expirationYear: "2029" },
    ]);
    const createCard = vi.spyOn(panda, "createCard");

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({
      status: "ACTIVE",
      lastFour: "8888",
      cardId: orphanId,
      productId: SIGNATURE_PRODUCT_ID,
    });
    expect(getCard).not.toHaveBeenCalled();
    expect(createCard).not.toHaveBeenCalled();
    await expect(
      database.query.cards.findMany({
        columns: { id: true, status: true, lastFour: true },
        where: eq(cards.credentialId, credentialId),
        orderBy: cards.id,
      }),
    ).resolves.toStrictEqual([
      { id: deletedId, status: "DELETED", lastFour: "7777" },
      { id: orphanId, status: "ACTIVE", lastFour: "8888" },
    ]);
    expect(credit.enqueue).toHaveBeenCalledExactlyOnceWith(account);
    expect(
      vi
        .mocked(captureException)
        .mock.calls.filter(([, context]) =>
          (context as undefined | { fingerprint?: string[] })?.fingerprint?.includes("orphan-card-adopted"),
        ),
    ).toStrictEqual([
      [
        expect.any(Error) as Error,
        {
          level: "warning",
          fingerprint: ["orphan-card-adopted"],
          extra: { credentialId, pandaId: credentialId, cardId: orphanId },
        },
      ],
    ]);
  });

  it("creates a new card when panda has only non-active cards", async () => {
    const credentialId = "orphan-nonactive";
    const createdId = "00000000-0000-4000-8000-0000000000bb";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x4052", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });

    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: "pandaId", applicationStatus: "approved" });
    vi.spyOn(panda, "getCards").mockResolvedValueOnce([
      {
        id: "00000000-0000-4000-8000-0000000000b1",
        type: "virtual",
        status: "canceled",
        last4: "1111",
        expirationMonth: "9",
        expirationYear: "2029",
      },
      {
        id: "00000000-0000-4000-8000-0000000000b2",
        type: "virtual",
        status: "locked",
        last4: "2222",
        expirationMonth: "9",
        expirationYear: "2029",
      },
    ]);
    const createCard = vi
      .spyOn(panda, "createCard")
      .mockResolvedValueOnce({ ...cardTemplate, id: createdId, last4: "3333" });

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({
      status: "ACTIVE",
      lastFour: "3333",
      cardId: createdId,
      productId: SIGNATURE_PRODUCT_ID,
    });
    expect(createCard).toHaveBeenCalledOnce();
    expect(captureException).not.toHaveBeenCalled();
    const created = await database.query.cards.findFirst({
      columns: { id: true },
      where: eq(cards.credentialId, credentialId),
    });
    expect(created).toStrictEqual({ id: createdId });
  });

  it("throws and does not create a card when getCards fails", async () => {
    const credentialId = "orphan-list-fail";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x4054", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });

    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: "pandaId", applicationStatus: "approved" });
    vi.spyOn(panda, "getCards").mockRejectedValueOnce(new ServiceError("Panda", 500, "internal error"));
    const createCard = vi.spyOn(panda, "createCard");

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(500);
    expect(createCard).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    const persisted = await database.query.cards.findFirst({ where: eq(cards.credentialId, credentialId) });
    expect(persisted).toBeUndefined();
  });

  it("returns 403 offboarded when getApplicationStatus reports user not found", async () => {
    const credentialId = "stale-panda-id";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x4046", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });

    vi.spyOn(panda, "getApplicationStatus").mockRejectedValueOnce(
      new ServiceError(
        "Panda",
        404,
        '{"message":"Not Found","error":"NotFoundError","statusCode":404}',
        "NotFoundError",
        "Not Found",
      ),
    );
    const createCard = vi.spyOn(panda, "createCard");

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code: "offboarded" });
    expect(createCard).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError) as ServiceError, {
      level: "warning",
      fingerprint: ["{{ default }}", "PandaNotFound"],
      extra: {
        credentialId,
        hasCardHistory: false,
        pandaId: credentialId,
        statuses: [],
        userIssue: "PandaNotFound",
      },
    });
  });

  it("returns 403 offboarded when panda lost the user of a deleted card", async () => {
    const credentialId = "deleted-user";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x4044", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database.insert(cards).values({
      id: "00000000-0000-4000-8000-00000000000d",
      credentialId,
      tenant: "OP",
      status: "DELETED",
      lastFour: "9997",
      productId: SIGNATURE_PRODUCT_ID,
    });

    const getCard = vi.spyOn(panda, "getCard");
    vi.spyOn(panda, "getApplicationStatus").mockRejectedValueOnce(
      new ServiceError(
        "Panda",
        404,
        '{"statusCode":404,"error":"Not Found","message":"Not Found"}',
        "NotFoundError",
        "application",
      ),
    );
    const createCard = vi.spyOn(panda, "createCard");

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code: "offboarded" });
    expect(getCard).not.toHaveBeenCalled();
    expect(createCard).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError) as ServiceError, {
      level: "warning",
      fingerprint: ["{{ default }}", "PandaNotFound"],
      extra: {
        credentialId,
        hasCardHistory: true,
        pandaId: credentialId,
        statuses: ["DELETED"],
        userIssue: "PandaNotFound",
      },
    });
  });

  it("returns 403 no panda when createCard reports not found", async () => {
    const credentialId = "create-not-found";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x4050", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });

    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: "pandaId", applicationStatus: "approved" });
    const createCard = vi
      .spyOn(panda, "createCard")
      .mockRejectedValueOnce(
        new ServiceError(
          "Panda",
          404,
          '{"message":"Not Found","error":"NotFoundError","statusCode":404}',
          "NotFoundError",
          "Not Found",
        ),
      );

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code: "no panda" });
    expect(createCard).toHaveBeenCalledOnce();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError) as ServiceError, {
      level: "warning",
      fingerprint: ["{{ default }}", "PandaNotFound"],
      extra: {
        credentialId,
        hasCardHistory: false,
        pandaId: credentialId,
        statuses: [],
        userIssue: "PandaNotFound",
      },
    });
  });

  it("returns 403 no panda when getApplicationStatus reports user not approved", async () => {
    const credentialId = "forbidden-panda-id";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x4047", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });

    vi.spyOn(panda, "getApplicationStatus").mockRejectedValueOnce(
      new ServiceError(
        "Panda",
        403,
        '{"message":"User exists but is not approved yet","error":"ForbiddenError","statusCode":403}',
        "ForbiddenError",
        "User exists but is not approved yet",
      ),
    );
    const createCard = vi.spyOn(panda, "createCard");

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code: "no panda" });
    expect(createCard).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("throws when getApplicationStatus fails with an unrelated error", async () => {
    const credentialId = "panda-status-500";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x4048", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });

    vi.spyOn(panda, "getApplicationStatus").mockRejectedValueOnce(new ServiceError("Panda", 500, "internal error"));
    const createCard = vi.spyOn(panda, "createCard");

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(500);
    expect(createCard).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("creates a new card instead of adopting a deleted one", async () => {
    const credentialId = "another-card";
    const cardId = "00000000-0000-4000-8000-000000000001";
    const createdId = "00000000-0000-4000-8000-000000000009";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x4049", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database.insert(cards).values({
      id: cardId,
      credentialId,
      tenant: "OP",
      lastFour: "9999",
      productId: SIGNATURE_PRODUCT_ID,
      status: "DELETED",
    });

    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: "pandaId", applicationStatus: "approved" });
    vi.spyOn(panda, "getCards").mockResolvedValueOnce([
      { id: cardId, type: "virtual", status: "active", last4: "9999", expirationMonth: "9", expirationYear: "2029" },
    ]);
    const createCard = vi
      .spyOn(panda, "createCard")
      .mockResolvedValueOnce({ ...cardTemplate, id: createdId, last4: "1111" });

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({
      status: "ACTIVE",
      lastFour: "1111",
      cardId: createdId,
      productId: SIGNATURE_PRODUCT_ID,
    });
    expect(createCard).toHaveBeenCalledOnce();
    await expect(
      database.query.cards.findMany({
        columns: { id: true, status: true },
        where: eq(cards.credentialId, credentialId),
        orderBy: cards.id,
      }),
    ).resolves.toStrictEqual([
      { id: cardId, status: "DELETED" },
      { id: createdId, status: "ACTIVE" },
    ]);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns 403 offboarded when the active card was canceled with its panda user", async () => {
    const credentialId = "canceled-user";
    const cardId = "00000000-0000-4000-8000-000000000002";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x404a", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database
      .insert(cards)
      .values({ id: cardId, credentialId, tenant: "OP", lastFour: "9998", productId: SIGNATURE_PRODUCT_ID });

    vi.spyOn(panda, "getCard").mockResolvedValueOnce({ ...cardTemplate, id: cardId, status: "canceled" });
    vi.spyOn(panda, "getApplicationStatus").mockRejectedValueOnce(
      new ServiceError(
        "Panda",
        404,
        '{"message":"Not Found","error":"NotFoundError","statusCode":404}',
        "NotFoundError",
        "Not Found",
      ),
    );
    const createCard = vi.spyOn(panda, "createCard");

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code: "offboarded" });
    expect(createCard).not.toHaveBeenCalled();
    await expect(
      database.query.cards.findFirst({ columns: { status: true }, where: eq(cards.id, cardId) }),
    ).resolves.toStrictEqual({ status: "DELETED" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError) as ServiceError, {
      level: "warning",
      fingerprint: ["{{ default }}", "PandaNotFound"],
      extra: {
        credentialId,
        hasCardHistory: true,
        pandaId: credentialId,
        statuses: ["DELETED"],
        userIssue: "PandaNotFound",
      },
    });
    expect(credit.enqueue).not.toHaveBeenCalled();
    expect(segment.track).not.toHaveBeenCalled();
    expect(sardine.customer).not.toHaveBeenCalled();
  });

  it("replaces an active card canceled on panda", async () => {
    const credentialId = "canceled-card";
    const cardId = "00000000-0000-4000-8000-000000000003";
    const id = "00000000-0000-4000-8000-000000000004";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x404b", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database
      .insert(cards)
      .values({ id: cardId, credentialId, tenant: "OP", lastFour: "9997", productId: SIGNATURE_PRODUCT_ID });

    vi.spyOn(panda, "getCard").mockResolvedValueOnce({ ...cardTemplate, id: cardId, status: "canceled" });
    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: credentialId, applicationStatus: "approved" });
    vi.spyOn(panda, "getCards").mockResolvedValueOnce([]);
    vi.spyOn(panda, "createCard").mockResolvedValueOnce({ ...cardTemplate, id });

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({
      status: "ACTIVE",
      lastFour: "7394",
      cardId: id,
      productId: SIGNATURE_PRODUCT_ID,
    });
    await expect(
      database.query.cards.findMany({
        columns: { id: true, status: true },
        where: eq(cards.credentialId, credentialId),
      }),
    ).resolves.toStrictEqual(
      expect.arrayContaining([
        { id: cardId, status: "DELETED" },
        { id, status: "ACTIVE" },
      ]),
    );
    expect(credit.enqueue).toHaveBeenCalledExactlyOnceWith(padHex("0x404b", { size: 20 }));
    expect(segment.track).toHaveBeenCalledExactlyOnceWith({
      event: "CardIssued",
      userId: padHex("0x404b", { size: 20 }),
      properties: { cardId: id, productId: SIGNATURE_PRODUCT_ID, source: null },
    });
    await vi.waitFor(() =>
      expect(sardine.customer).toHaveBeenCalledExactlyOnceWith({
        flow: { name: "card.issued", type: "payment_method_link" },
        customer: { id: credentialId, type: "customer" },
        transaction: {
          id,
          paymentMethod: {
            type: "card",
            card: { hash: id, last4: "7394", expiryMonth: "9", expiryYear: "2029", type: "virtual" },
          },
        },
      }),
    );
    expect(captureException).not.toHaveBeenCalled();
  });

  it("replaces an active card missing on panda", async () => {
    const credentialId = "missing-card";
    const cardId = "00000000-0000-4000-8000-000000000005";
    const id = "00000000-0000-4000-8000-000000000006";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x404c", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database
      .insert(cards)
      .values({ id: cardId, credentialId, tenant: "OP", lastFour: "9996", productId: SIGNATURE_PRODUCT_ID });

    vi.spyOn(panda, "getCard").mockRejectedValueOnce(
      new ServiceError(
        "Panda",
        404,
        '{"message":"Not Found","error":"NotFoundError","statusCode":404}',
        "NotFoundError",
        "Not Found",
      ),
    );
    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: credentialId, applicationStatus: "approved" });
    vi.spyOn(panda, "getCards").mockResolvedValueOnce([]);
    vi.spyOn(panda, "createCard").mockResolvedValueOnce({ ...cardTemplate, id });

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({
      status: "ACTIVE",
      lastFour: "7394",
      cardId: id,
      productId: SIGNATURE_PRODUCT_ID,
    });
    await expect(
      database.query.cards.findMany({
        columns: { id: true, status: true },
        where: eq(cards.credentialId, credentialId),
      }),
    ).resolves.toStrictEqual(
      expect.arrayContaining([
        { id: cardId, status: "DELETED" },
        { id, status: "ACTIVE" },
      ]),
    );
    expect(credit.enqueue).toHaveBeenCalledExactlyOnceWith(padHex("0x404c", { size: 20 }));
    expect(segment.track).toHaveBeenCalledExactlyOnceWith({
      event: "CardIssued",
      userId: padHex("0x404c", { size: 20 }),
      properties: { cardId: id, productId: SIGNATURE_PRODUCT_ID, source: null },
    });
    await vi.waitFor(() =>
      expect(sardine.customer).toHaveBeenCalledExactlyOnceWith({
        flow: { name: "card.issued", type: "payment_method_link" },
        customer: { id: credentialId, type: "customer" },
        transaction: {
          id,
          paymentMethod: {
            type: "card",
            card: { hash: id, last4: "7394", expiryMonth: "9", expiryYear: "2029", type: "virtual" },
          },
        },
      }),
    );
    expect(captureException).not.toHaveBeenCalled();
  });

  it("keeps the active card when panda fails to return it", async () => {
    const credentialId = "unavailable-card";
    const cardId = "00000000-0000-4000-8000-000000000007";
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x404d", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database
      .insert(cards)
      .values({ id: cardId, credentialId, tenant: "OP", lastFour: "9995", productId: SIGNATURE_PRODUCT_ID });

    vi.spyOn(panda, "getCard").mockRejectedValueOnce(new ServiceError("Panda", 500, "internal error"));
    const getApplicationStatus = vi.spyOn(panda, "getApplicationStatus");
    const createCard = vi.spyOn(panda, "createCard");

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(500);
    await expect(
      database.query.cards.findFirst({ columns: { status: true }, where: eq(cards.id, cardId) }),
    ).resolves.toStrictEqual({ status: "ACTIVE" });
    expect(getApplicationStatus).not.toHaveBeenCalled();
    expect(createCard).not.toHaveBeenCalled();
    expect(credit.enqueue).not.toHaveBeenCalled();
    expect(segment.track).not.toHaveBeenCalled();
    expect(sardine.customer).not.toHaveBeenCalled();
  });

  it("keeps the active card when panda is unreachable", async () => {
    const credentialId = "unreachable-card";
    const cardId = "00000000-0000-4000-8000-0000000000f9";
    const error = new Error("network");
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x4098", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database
      .insert(cards)
      .values({ id: cardId, credentialId, tenant: "OP", lastFour: "9994", productId: SIGNATURE_PRODUCT_ID });

    vi.spyOn(panda, "getCard").mockRejectedValueOnce(error);
    const getApplicationStatus = vi.spyOn(panda, "getApplicationStatus");
    const createCard = vi.spyOn(panda, "createCard");

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(500);
    await expect(
      database.query.cards.findFirst({ columns: { status: true }, where: eq(cards.id, cardId) }),
    ).resolves.toStrictEqual({ status: "ACTIVE" });
    expect(getApplicationStatus).not.toHaveBeenCalled();
    expect(createCard).not.toHaveBeenCalled();
    expect(credit.enqueue).not.toHaveBeenCalled();
    expect(segment.track).not.toHaveBeenCalled();
    expect(sardine.customer).not.toHaveBeenCalled();
  });

  it("creates a panda debit card with signature product id", async () => {
    const id = "123e4567-e89b-12d3-a456-426655440000";

    vi.spyOn(panda, "createCard").mockResolvedValueOnce({ ...cardTemplate, id });
    vi.spyOn(panda, "getCard").mockResolvedValueOnce({ ...cardTemplate, id });
    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: "pandaId", applicationStatus: "approved" });
    const response = await appClient.index.$post({}, { headers: { "test-credential-id": "debit" } });

    expect(response.status).toBe(200);

    await expect(
      database.query.cards.findFirst({ columns: { mode: true, tenant: true }, where: eq(cards.credentialId, "debit") }),
    ).resolves.toStrictEqual({ mode: 0, tenant: "OP" });
    expect(credit.enqueue).toHaveBeenCalledExactlyOnceWith(padHex("0x4", { size: 20 }));
    await expect(response.json()).resolves.toStrictEqual({
      status: "ACTIVE",
      lastFour: "7394",
      cardId: id,
      productId: SIGNATURE_PRODUCT_ID,
    });
  });

  it.each(tenants)("creates a card when the active card belongs to $other tenant", async ({ isBase, own, other }) => {
    mocks.isBase.mockReturnValue(isBase);
    const credentialId = `tenant-post-${other}`;
    const id = `7e2a0b1c-0000-4000-8000-00000000${isBase ? "b" : "a"}004`;
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex(isBase ? "0x4158" : "0x4058", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database.insert(cards).values({
      id: credentialId,
      credentialId,
      tenant: other,
      lastFour: "1003",
      productId: SIGNATURE_PRODUCT_ID,
    });
    const getCard = vi.spyOn(panda, "getCard");
    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({
      id: credentialId,
      applicationStatus: "approved",
    });
    const createCard = vi.spyOn(panda, "createCard").mockResolvedValueOnce({ ...cardTemplate, id });

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({
      status: "ACTIVE",
      lastFour: "7394",
      cardId: id,
      productId: SIGNATURE_PRODUCT_ID,
    });
    expect(getCard).not.toHaveBeenCalled();
    expect(createCard.mock.calls).toStrictEqual([
      [credentialId, SIGNATURE_PRODUCT_ID, undefined, undefined, null, undefined, undefined],
    ]);
    await expect(
      database.query.cards.findFirst({ columns: { status: true, tenant: true }, where: eq(cards.id, credentialId) }),
    ).resolves.toStrictEqual({ status: "ACTIVE", tenant: other });
    await expect(
      database.query.cards.findFirst({ columns: { status: true, tenant: true }, where: eq(cards.id, id) }),
    ).resolves.toStrictEqual({ status: "ACTIVE", tenant: own });
  });

  it("queues credit after creating a panda card", async () => {
    const credentialId = privateKeyToAddress(generatePrivateKey());
    const account = deriveAddress(exaAccountFactoryAddress, { x: padHex(credentialId), y: zeroHash });
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(hexToBytes(credentialId)),
      account,
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    vi.spyOn(panda, "createCard").mockResolvedValueOnce({
      ...cardTemplate,
      id: "123e4567-e89b-12d3-a456-426655440001",
      last4: "1224",
    });
    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: "pandaId", applicationStatus: "approved" });
    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });
    expect(response.status).toBe(200);
    const created = await database.query.cards.findFirst({
      columns: { mode: true },
      where: eq(cards.credentialId, credentialId),
    });
    expect(created?.mode).toBe(0);
    expect(credit.enqueue).toHaveBeenCalledExactlyOnceWith(account);
    expect(captureException).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toStrictEqual({
      status: "ACTIVE",
      lastFour: "1224",
      cardId: "123e4567-e89b-12d3-a456-426655440001",
      productId: SIGNATURE_PRODUCT_ID,
    });
  });

  it("keeps the card when credit cannot be queued", async () => {
    const credentialId = crypto.randomUUID();
    const account = privateKeyToAddress(generatePrivateKey());
    const cardId = crypto.randomUUID();
    const error = new Error("queue error");
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account,
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    vi.spyOn(panda, "createCard").mockResolvedValueOnce({ ...cardTemplate, id: cardId, last4: "4054" });
    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: "pandaId", applicationStatus: "approved" });
    vi.mocked(credit.enqueue).mockRejectedValueOnce(error);

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({
      status: "ACTIVE",
      lastFour: "4054",
      cardId,
      productId: SIGNATURE_PRODUCT_ID,
    });
    await expect(
      database.query.cards.findFirst({ columns: { id: true }, where: eq(cards.credentialId, credentialId) }),
    ).resolves.toStrictEqual({ id: cardId });
    expect(credit.enqueue).toHaveBeenCalledExactlyOnceWith(account);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
      level: "error",
      tags: { queue: "credit", job: "credit" },
      extra: { account },
    });
  });

  describe("product selection by chain", () => {
    const defaultChainId = chain.id;

    beforeAll(async () => {
      await database.insert(credentials).values([
        {
          id: "base-default",
          publicKey: new Uint8Array(),
          account: padHex("0xba51", { size: 20 }),
          factory: exaAccountFactoryAddress,
          pandaId: "base-default-panda",
          source: null,
        },
        {
          id: "base-signature",
          publicKey: new Uint8Array(),
          account: padHex("0xba52", { size: 20 }),
          factory: exaAccountFactoryAddress,
          pandaId: "base-signature-panda",
          source: "5lu2sNu0v0ZElC2m77QR3rAZBHLr8PoG", // cspell:ignore azbh
        },
        {
          id: "base-business",
          publicKey: new Uint8Array(),
          account: padHex("0xba53", { size: 20 }),
          factory: exaAccountFactoryAddress,
          pandaId: "base-business-panda",
          salt: business,
        },
        {
          id: "optimism-credential",
          publicKey: new Uint8Array(),
          account: padHex("0x0b71", { size: 20 }),
          factory: exaAccountFactoryAddress,
          pandaId: "optimism-panda",
          source: null,
        },
      ]);
    });

    afterEach(() => {
      chain.id = defaultChainId;
    });

    it("issues a base product card on base", async () => {
      chain.id = base.id;
      vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({
        id: "base-default-panda",
        applicationStatus: "approved",
      });
      const createCard = vi
        .spyOn(panda, "createCard")
        .mockResolvedValueOnce({ ...cardTemplate, id: "543c1771-beae-4f26-b662-44ea48b40ba1", last4: "4081" });

      const response = await appClient.index.$post({}, { headers: { "test-credential-id": "base-default" } });

      expect(response.status).toBe(200);
      expect(createCard).toHaveBeenCalledWith(
        "base-default-panda",
        BASE_PRODUCT_ID,
        undefined,
        undefined,
        null,
        undefined,
        undefined,
      );
      await expect(response.json()).resolves.toStrictEqual({
        status: "ACTIVE",
        lastFour: "4081",
        cardId: "543c1771-beae-4f26-b662-44ea48b40ba1",
        productId: BASE_PRODUCT_ID,
      });
      const created = await database.query.cards.findFirst({
        columns: { productId: true },
        where: eq(cards.credentialId, "base-default"),
      });
      expect(created?.productId).toBe(BASE_PRODUCT_ID);
    });

    it("issues a signature product card on base for the override source", async () => {
      chain.id = base.id;
      vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({
        id: "base-signature-panda",
        applicationStatus: "approved",
      });
      const createCard = vi
        .spyOn(panda, "createCard")
        .mockResolvedValueOnce({ ...cardTemplate, id: "543c1771-beae-4f26-b662-44ea48b40ba2", last4: "4242" });

      const response = await appClient.index.$post({}, { headers: { "test-credential-id": "base-signature" } });

      expect(response.status).toBe(200);
      expect(createCard).toHaveBeenCalledWith(
        "base-signature-panda",
        SIGNATURE_PRODUCT_ID,
        undefined,
        undefined,
        "5lu2sNu0v0ZElC2m77QR3rAZBHLr8PoG", // cspell:ignore azbh
        undefined,
        undefined,
      );
      await expect(response.json()).resolves.toStrictEqual({
        status: "ACTIVE",
        lastFour: "4242",
        cardId: "543c1771-beae-4f26-b662-44ea48b40ba2",
        productId: SIGNATURE_PRODUCT_ID,
      });
      const created = await database.query.cards.findFirst({
        columns: { productId: true },
        where: eq(cards.credentialId, "base-signature"),
      });
      expect(created?.productId).toBe(SIGNATURE_PRODUCT_ID);
    });

    it("rejects business credentials", async () => {
      chain.id = base.id;
      const getApplicationStatus = vi.spyOn(panda, "getApplicationStatus");
      const createCard = vi.spyOn(panda, "createCard");

      const response = await appClient.index.$post({}, { headers: { "test-credential-id": "base-business" } });

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toStrictEqual({ code: "business" });
      expect(getApplicationStatus).not.toHaveBeenCalled();
      expect(createCard).not.toHaveBeenCalled();
      expect(credit.enqueue).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      await expect(
        database.query.cards.findFirst({ where: eq(cards.credentialId, "base-business") }),
      ).resolves.toBeUndefined();
    });

    it("issues a signature product card on optimism", async () => {
      chain.id = optimism.id;
      vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({
        id: "optimism-panda",
        applicationStatus: "approved",
      });
      const createCard = vi
        .spyOn(panda, "createCard")
        .mockResolvedValueOnce({ ...cardTemplate, id: "543c1771-beae-4f26-b662-44ea48b40fa1", last4: "1010" });

      const response = await appClient.index.$post({}, { headers: { "test-credential-id": "optimism-credential" } });

      expect(response.status).toBe(200);
      expect(createCard).toHaveBeenCalledWith(
        "optimism-panda",
        SIGNATURE_PRODUCT_ID,
        undefined,
        undefined,
        null,
        undefined,
        undefined,
      );
      await expect(response.json()).resolves.toStrictEqual({
        status: "ACTIVE",
        lastFour: "1010",
        cardId: "543c1771-beae-4f26-b662-44ea48b40fa1",
        productId: SIGNATURE_PRODUCT_ID,
      });
      const created = await database.query.cards.findFirst({
        columns: { productId: true },
        where: eq(cards.credentialId, "optimism-credential"),
      });
      expect(created?.productId).toBe(SIGNATURE_PRODUCT_ID);
    });

    it("keeps the classic card when issuing a signature product card on optimism", async () => {
      chain.id = optimism.id;
      const credentialId = crypto.randomUUID();
      const account = privateKeyToAddress(generatePrivateKey());
      const classicId = crypto.randomUUID();
      const signatureId = crypto.randomUUID();
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account,
        factory: exaAccountFactoryAddress,
        pandaId: credentialId,
      });
      await database
        .insert(cards)
        .values({ id: classicId, credentialId, tenant: "OP", lastFour: "4040", productId: CLASSIC_PRODUCT_ID });
      vi.spyOn(panda, "getCard").mockResolvedValueOnce({ ...cardTemplate, id: classicId });
      vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({
        id: credentialId,
        applicationStatus: "approved",
      });
      const updateCard = vi.spyOn(panda, "updateCard");
      const createCard = vi
        .spyOn(panda, "createCard")
        .mockResolvedValueOnce({ ...cardTemplate, id: signatureId, last4: "2424" });

      const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        status: "ACTIVE",
        lastFour: "2424",
        cardId: signatureId,
        productId: SIGNATURE_PRODUCT_ID,
      });
      expect(createCard).toHaveBeenCalledWith(
        credentialId,
        SIGNATURE_PRODUCT_ID,
        undefined,
        undefined,
        null,
        undefined,
        undefined,
      );
      expect(updateCard).not.toHaveBeenCalled();
      await expect(
        database.query.cards.findFirst({ columns: { status: true, productId: true }, where: eq(cards.id, classicId) }),
      ).resolves.toStrictEqual({ status: "ACTIVE", productId: CLASSIC_PRODUCT_ID });
      await expect(
        database.query.cards.findFirst({
          columns: { status: true, productId: true },
          where: eq(cards.id, signatureId),
        }),
      ).resolves.toStrictEqual({ status: "ACTIVE", productId: SIGNATURE_PRODUCT_ID });
      expect(credit.enqueue).toHaveBeenCalledExactlyOnceWith(account);
      expect(segment.track).toHaveBeenCalledExactlyOnceWith({
        event: "CardIssued",
        userId: account,
        properties: { cardId: signatureId, productId: SIGNATURE_PRODUCT_ID, source: null },
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["base", base.id, BASE_PRODUCT_ID],
      ["optimism", optimism.id, SIGNATURE_PRODUCT_ID],
    ])("issues an exa product card on %s for a source without limits", async (_, id, productId) => {
      chain.id = id;
      const credentialId = crypto.randomUUID();
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account: privateKeyToAddress(generatePrivateKey()),
        factory: exaAccountFactoryAddress,
        pandaId: credentialId,
        source: "some-other-source",
      });
      vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({
        id: credentialId,
        applicationStatus: "approved",
      });
      const createCard = vi
        .spyOn(panda, "createCard")
        .mockResolvedValueOnce({ ...cardTemplate, id: crypto.randomUUID(), last4: "7777" });

      const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

      expect(response.status).toBe(200);
      expect(createCard).toHaveBeenCalledWith(
        credentialId,
        productId,
        undefined,
        undefined,
        "some-other-source",
        undefined,
        undefined,
      );
    });
  });

  describe("physical", () => {
    const defaultChainId = chain.id;
    const source = "5lu2sNu0v0ZElC2m77QR3rAZBHLr8PoG"; // cspell:ignore azbh
    const shipping = {
      line1: "123 Main St",
      line2: "Apt 4B",
      city: "San Francisco",
      region: "CA",
      postalCode: "94105",
      countryCode: "US",
      phoneNumber: "+14155551234",
    };

    beforeEach(() => {
      chain.id = base.id;
    });

    afterEach(() => {
      chain.id = defaultChainId;
    });

    it("issues a frozen physical card next to the virtual one", async () => {
      const credentialId = crypto.randomUUID();
      const account = privateKeyToAddress(generatePrivateKey());
      const cardId = crypto.randomUUID();
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account,
        factory: exaAccountFactoryAddress,
        pandaId: credentialId,
        source,
      });
      await database.insert(cards).values({
        id: crypto.randomUUID(),
        credentialId,
        tenant: "OP",
        lastFour: "1111",
        productId: SIGNATURE_PRODUCT_ID,
      });
      vi.spyOn(panda, "getCard").mockResolvedValueOnce(cardTemplate);
      vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({
        id: credentialId,
        applicationStatus: "approved",
      });
      const createCard = vi
        .spyOn(panda, "createCard")
        .mockResolvedValueOnce({ ...cardTemplate, id: cardId, last4: "4250", type: "physical" });

      const response = await appClient.index.$post(
        { json: { shipping: { ...shipping, displayName: "SEÁN O'CONNOR" } } }, // cspell:ignore seán
        { headers: { "test-credential-id": credentialId } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        status: "FROZEN",
        lastFour: "4250",
        cardId,
        productId: PHYSICAL_SIGNATURE_PRODUCT_ID,
      });
      expect(createCard).toHaveBeenCalledExactlyOnceWith(
        credentialId,
        PHYSICAL_SIGNATURE_PRODUCT_ID,
        undefined,
        undefined,
        source,
        undefined,
        {
          ...shipping,
          displayName: "SEAN OCONNOR", // cspell:ignore oconnor
        },
      );
      await expect(
        database.query.cards.findMany({
          columns: { lastFour: true, status: true, productId: true },
          where: eq(cards.credentialId, credentialId),
          orderBy: cards.lastFour,
        }),
      ).resolves.toStrictEqual([
        { lastFour: "1111", status: "ACTIVE", productId: SIGNATURE_PRODUCT_ID },
        { lastFour: "4250", status: "FROZEN", productId: PHYSICAL_SIGNATURE_PRODUCT_ID },
      ]);
      expect(credit.enqueue).toHaveBeenCalledExactlyOnceWith(account);
      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      expect(segment.track).toHaveBeenCalledExactlyOnceWith({
        event: "CardIssued",
        userId: account,
        properties: { cardId, productId: PHYSICAL_SIGNATURE_PRODUCT_ID, source },
      });
      await vi.waitFor(() =>
        expect(sardine.customer).toHaveBeenCalledExactlyOnceWith({
          flow: { name: "card.issued", type: "payment_method_link" },
          customer: { id: credentialId, type: "customer" },
          transaction: {
            id: cardId,
            paymentMethod: {
              type: "card",
              card: { hash: cardId, last4: "4250", expiryMonth: "9", expiryYear: "2029", type: "physical" },
            },
          },
        }),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it("serves and updates the virtual card by default next to a physical one", async () => {
      const credentialId = crypto.randomUUID();
      const virtualId = crypto.randomUUID();
      const physicalId = crypto.randomUUID();
      const account = privateKeyToAddress(generatePrivateKey());
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account,
        factory: exaAccountFactoryAddress,
        pandaId: credentialId,
        source,
      });
      await database.insert(cards).values([
        {
          id: physicalId,
          credentialId,
          tenant: "OP",
          lastFour: "4251",
          status: "FROZEN",
          productId: PHYSICAL_SIGNATURE_PRODUCT_ID,
        },
        { id: virtualId, credentialId, tenant: "OP", lastFour: "1112", productId: SIGNATURE_PRODUCT_ID },
      ]);
      const getCard = vi.spyOn(panda, "getCard").mockResolvedValue({ ...cardTemplate, id: virtualId, last4: "1112" });
      vi.spyOn(panda, "getUser").mockResolvedValue(userTemplate);

      const served = await appClient.index.$get({ header: {} }, { headers: { "test-credential-id": credentialId } });
      const updated = await appClient.index.$patch({
        // @ts-expect-error - bad hono patch type
        header: { "test-credential-id": credentialId },
        json: { mode: 4 },
      });
      const again = await appClient.index.$get({ header: {} }, { headers: { "test-credential-id": credentialId } });

      expect(served.status).toBe(200);
      await expect(served.json()).resolves.toStrictEqual({
        cardId: virtualId,
        displayName: "First Last",
        expirationMonth: "9",
        expirationYear: "2029",
        lastFour: "1112",
        mode: 0,
        provider: "panda",
        status: "ACTIVE",
        limit: { amount: 5000, frequency: "per24HourPeriod" },
        productId: SIGNATURE_PRODUCT_ID,
      });
      expect(updated.status).toBe(200);
      await expect(updated.json()).resolves.toStrictEqual({ mode: 4 });
      expect(again.status).toBe(200);
      await expect(again.json()).resolves.toStrictEqual({
        cardId: virtualId,
        displayName: "First Last",
        expirationMonth: "9",
        expirationYear: "2029",
        lastFour: "1112",
        mode: 4,
        provider: "panda",
        status: "ACTIVE",
        limit: { amount: 5000, frequency: "per24HourPeriod" },
        productId: SIGNATURE_PRODUCT_ID,
      });
      expect(getCard.mock.calls).toStrictEqual([[virtualId], [virtualId]]);
      expect(setUser.mock.calls).toStrictEqual([[{ id: account }], [{ id: account }], [{ id: account }]]);
      expect(credit.enqueue).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sardine.customer).not.toHaveBeenCalled();
      await expect(
        database.query.cards.findMany({
          columns: { id: true, mode: true, status: true },
          where: eq(cards.credentialId, credentialId),
          orderBy: cards.lastFour,
        }),
      ).resolves.toStrictEqual([
        { id: virtualId, mode: 4, status: "ACTIVE" },
        { id: physicalId, mode: 0, status: "FROZEN" },
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("activates a physical card that shares the virtual card last four at panda when it is unfrozen", async () => {
      const credentialId = crypto.randomUUID();
      const physicalId = crypto.randomUUID();
      const account = privateKeyToAddress(generatePrivateKey());
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account,
        factory: exaAccountFactoryAddress,
        pandaId: credentialId,
        source,
      });
      await database.insert(cards).values([
        {
          id: crypto.randomUUID(),
          credentialId,
          tenant: "OP",
          lastFour: "4251",
          productId: SIGNATURE_PRODUCT_ID,
        },
        {
          id: physicalId,
          credentialId,
          tenant: "OP",
          lastFour: "4251",
          status: "FROZEN",
          productId: PHYSICAL_SIGNATURE_PRODUCT_ID,
        },
      ]);
      vi.spyOn(panda, "getCard").mockResolvedValueOnce({
        ...cardTemplate,
        id: physicalId,
        type: "physical",
        status: "notActivated",
      });
      const updateCard = vi
        .spyOn(panda, "updateCard")
        .mockResolvedValueOnce({ ...cardTemplate, id: physicalId, type: "physical" });

      const response = await appClient.index.$patch({
        // @ts-expect-error - bad hono patch type
        header: { "test-credential-id": credentialId },
        json: { cardId: physicalId, status: "ACTIVE" },
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ status: "ACTIVE" });
      expect(updateCard).toHaveBeenCalledExactlyOnceWith({ id: physicalId, status: "active" });
      await expect(
        database.query.cards.findFirst({ columns: { status: true }, where: eq(cards.id, physicalId) }),
      ).resolves.toStrictEqual({ status: "ACTIVE" });
      expect(segment.track).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        event: "CardUnfrozen",
        properties: { cardId: physicalId, source },
      });
      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      await vi.waitFor(() =>
        expect(sardine.customer).toHaveBeenCalledExactlyOnceWith({
          flow: { name: "card.unfrozen", type: "account_update" },
          customer: { id: credentialId, type: "customer" },
        }),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each(["active", "locked"] as const)("keeps a %s physical card at panda when it is unfrozen", async (current) => {
      const credentialId = crypto.randomUUID();
      const physicalId = crypto.randomUUID();
      const account = privateKeyToAddress(generatePrivateKey());
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account,
        factory: exaAccountFactoryAddress,
        pandaId: credentialId,
        source,
      });
      await database.insert(cards).values({
        id: physicalId,
        credentialId,
        tenant: "OP",
        lastFour: "4252",
        status: "FROZEN",
        productId: PHYSICAL_SIGNATURE_PRODUCT_ID,
      });
      const getCard = vi
        .spyOn(panda, "getCard")
        .mockResolvedValueOnce({ ...cardTemplate, id: physicalId, type: "physical", status: current });
      const updateCard = vi.spyOn(panda, "updateCard");

      const response = await appClient.index.$patch({
        // @ts-expect-error - bad hono patch type
        header: { "test-credential-id": credentialId },
        json: { cardId: physicalId, status: "ACTIVE" },
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ status: "ACTIVE" });
      expect(getCard).toHaveBeenCalledExactlyOnceWith(physicalId);
      expect(updateCard).not.toHaveBeenCalled();
      await expect(
        database.query.cards.findFirst({ columns: { status: true }, where: eq(cards.id, physicalId) }),
      ).resolves.toStrictEqual({ status: "ACTIVE" });
      expect(segment.track).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        event: "CardUnfrozen",
        properties: { cardId: physicalId, source },
      });
      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      await vi.waitFor(() =>
        expect(sardine.customer).toHaveBeenCalledExactlyOnceWith({
          flow: { name: "card.unfrozen", type: "account_update" },
          customer: { id: credentialId, type: "customer" },
        }),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it("keeps the platinum card when ordering a physical card", async () => {
      const credentialId = crypto.randomUUID();
      const platinumId = crypto.randomUUID();
      const cardId = crypto.randomUUID();
      const account = privateKeyToAddress(generatePrivateKey());
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account,
        factory: exaAccountFactoryAddress,
        pandaId: credentialId,
        source,
      });
      await database.insert(cards).values({
        id: platinumId,
        credentialId,
        tenant: "OP",
        lastFour: "1112",
        productId: PLATINUM_PRODUCT_ID,
      });
      vi.spyOn(panda, "getCard").mockResolvedValueOnce({ ...cardTemplate, id: platinumId });
      vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({
        id: credentialId,
        applicationStatus: "approved",
      });
      vi.spyOn(persona, "getAccount").mockImplementation((_, scope) =>
        Promise.resolve(scope === "basic" ? holder : undefined),
      );
      vi.spyOn(pax, "addCapita").mockResolvedValueOnce({});
      const updateCard = vi.spyOn(panda, "updateCard");
      vi.spyOn(panda, "createCard").mockResolvedValueOnce({
        ...cardTemplate,
        id: cardId,
        last4: "4251",
        type: "physical",
      });

      const response = await appClient.index.$post(
        { json: { shipping } },
        { headers: { "test-credential-id": credentialId } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        status: "FROZEN",
        lastFour: "4251",
        cardId,
        productId: PHYSICAL_SIGNATURE_PRODUCT_ID,
      });
      expect(updateCard).not.toHaveBeenCalled();
      await expect(
        database.query.cards.findMany({
          columns: { lastFour: true, status: true, productId: true },
          where: eq(cards.credentialId, credentialId),
          orderBy: cards.lastFour,
        }),
      ).resolves.toStrictEqual([
        { lastFour: "1112", status: "ACTIVE", productId: PLATINUM_PRODUCT_ID },
        { lastFour: "4251", status: "FROZEN", productId: PHYSICAL_SIGNATURE_PRODUCT_ID },
      ]);
      expect(credit.enqueue).toHaveBeenCalledExactlyOnceWith(account);
      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      expect(segment.track).toHaveBeenCalledExactlyOnceWith({
        event: "CardIssued",
        userId: account,
        properties: { cardId, productId: PHYSICAL_SIGNATURE_PRODUCT_ID, source },
      });
      await vi.waitFor(() =>
        expect(sardine.customer).toHaveBeenCalledExactlyOnceWith({
          flow: { name: "card.issued", type: "payment_method_link" },
          customer: { id: credentialId, type: "customer" },
          transaction: {
            id: cardId,
            paymentMethod: {
              type: "card",
              card: { hash: cardId, last4: "4251", expiryMonth: "9", expiryYear: "2029", type: "physical" },
            },
          },
        }),
      );
      await vi.waitFor(() =>
        expect(pax.addCapita).toHaveBeenCalledExactlyOnceWith({
          firstName: "John",
          lastName: "Doe",
          birthdate: "1990-01-01",
          document: "DOC123456",
          email: "john@example.com",
          phone: "+1234567890",
          internalId: expect.stringMatching(/.+/) as string,
          product: "travel insurance",
        }),
      );
      expect(persona.getAccount).toHaveBeenCalledWith(credentialId, "basic");
      expect(captureException).not.toHaveBeenCalled();
    });

    it("enrolls travel insurance once when ordering a virtual card after a physical one", async () => {
      const credentialId = crypto.randomUUID();
      const platinumId = crypto.randomUUID();
      const physicalId = crypto.randomUUID();
      const cardId = crypto.randomUUID();
      const account = privateKeyToAddress(generatePrivateKey());
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account,
        factory: exaAccountFactoryAddress,
        pandaId: credentialId,
        source,
      });
      await database.insert(cards).values([
        { id: platinumId, credentialId, tenant: "OP", lastFour: "1113", productId: PLATINUM_PRODUCT_ID },
        {
          id: physicalId,
          credentialId,
          tenant: "OP",
          lastFour: "4253",
          status: "FROZEN",
          productId: PHYSICAL_SIGNATURE_PRODUCT_ID,
        },
      ]);
      vi.spyOn(panda, "getCard").mockImplementation((id) => Promise.resolve({ ...cardTemplate, id }));
      vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({
        id: credentialId,
        applicationStatus: "approved",
      });
      vi.spyOn(persona, "getAccount").mockImplementation((_, scope) =>
        Promise.resolve(scope === "basic" ? holder : undefined),
      );
      vi.spyOn(pax, "addCapita").mockResolvedValueOnce({});
      const updateCard = vi.spyOn(panda, "updateCard").mockResolvedValueOnce({ ...cardTemplate, id: platinumId });
      vi.spyOn(panda, "createCard").mockResolvedValueOnce({ ...cardTemplate, id: cardId, last4: "4254" });

      const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        status: "ACTIVE",
        lastFour: "4254",
        cardId,
        productId: SIGNATURE_PRODUCT_ID,
      });
      expect(updateCard).toHaveBeenCalledExactlyOnceWith({ id: platinumId, status: "canceled" });
      await expect(
        database.query.cards.findMany({
          columns: { lastFour: true, status: true, productId: true },
          where: eq(cards.credentialId, credentialId),
          orderBy: cards.lastFour,
        }),
      ).resolves.toStrictEqual([
        { lastFour: "1113", status: "DELETED", productId: PLATINUM_PRODUCT_ID },
        { lastFour: "4253", status: "FROZEN", productId: PHYSICAL_SIGNATURE_PRODUCT_ID },
        { lastFour: "4254", status: "ACTIVE", productId: SIGNATURE_PRODUCT_ID },
      ]);
      expect(credit.enqueue).toHaveBeenCalledExactlyOnceWith(account);
      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      expect(segment.track).toHaveBeenCalledTimes(2);
      expect(segment.track).toHaveBeenNthCalledWith(1, {
        userId: account,
        event: "CardDeleted",
        properties: { cardId: platinumId, source },
      });
      expect(segment.track).toHaveBeenNthCalledWith(2, {
        event: "CardIssued",
        userId: account,
        properties: { cardId, productId: SIGNATURE_PRODUCT_ID, source },
      });
      await vi.waitFor(() =>
        expect(sardine.customer).toHaveBeenCalledExactlyOnceWith({
          flow: { name: "card.issued", type: "payment_method_link" },
          customer: { id: credentialId, type: "customer" },
          transaction: {
            id: cardId,
            paymentMethod: {
              type: "card",
              card: { hash: cardId, last4: "4254", expiryMonth: "9", expiryYear: "2029", type: "virtual" },
            },
          },
        }),
      );
      expect(persona.getAccount).not.toHaveBeenCalledWith(credentialId, "basic");
      expect(pax.addCapita).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("issues a virtual card for an empty json body", async () => {
      const credentialId = crypto.randomUUID();
      const cardId = crypto.randomUUID();
      const account = privateKeyToAddress(generatePrivateKey());
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account,
        factory: exaAccountFactoryAddress,
        pandaId: credentialId,
      });
      vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({
        id: credentialId,
        applicationStatus: "approved",
      });
      const createCard = vi
        .spyOn(panda, "createCard")
        .mockResolvedValueOnce({ ...cardTemplate, id: cardId, last4: "4252" });

      const response = await app.request("/", {
        method: "POST",
        headers: { "test-credential-id": credentialId, "content-type": "application/json" },
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        status: "ACTIVE",
        lastFour: "4252",
        cardId,
        productId: BASE_PRODUCT_ID,
      });
      expect(createCard).toHaveBeenCalledExactlyOnceWith(
        credentialId,
        BASE_PRODUCT_ID,
        undefined,
        undefined,
        null,
        undefined,
        undefined, // eslint-disable-line unicorn/no-useless-undefined
      );
      expect(credit.enqueue).toHaveBeenCalledExactlyOnceWith(account);
      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      expect(segment.track).toHaveBeenCalledExactlyOnceWith({
        event: "CardIssued",
        userId: account,
        properties: { cardId, productId: BASE_PRODUCT_ID, source: null },
      });
      await vi.waitFor(() =>
        expect(sardine.customer).toHaveBeenCalledExactlyOnceWith({
          flow: { name: "card.issued", type: "payment_method_link" },
          customer: { id: credentialId, type: "customer" },
          transaction: {
            id: cardId,
            paymentMethod: {
              type: "card",
              card: { hash: cardId, last4: "4252", expiryMonth: "9", expiryYear: "2029", type: "virtual" },
            },
          },
        }),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it("rejects a physical card order sent without a json content type", async () => {
      const credentialId = crypto.randomUUID();
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account: privateKeyToAddress(generatePrivateKey()),
        factory: exaAccountFactoryAddress,
        pandaId: credentialId,
        source,
      });
      const createCard = vi.spyOn(panda, "createCard");

      const responses = await Promise.all([
        app.request("/", {
          method: "POST",
          headers: { "test-credential-id": credentialId, "content-type": "text/plain;charset=UTF-8" },
          body: JSON.stringify({ shipping }),
        }),
        app.request("/", {
          method: "POST",
          headers: { "test-credential-id": credentialId },
          body: new Blob([JSON.stringify({ shipping })]),
        }),
      ]);

      expect(responses.map(({ status }) => status)).toStrictEqual([400, 400]);
      await expect(Promise.all(responses.map((response) => response.json()))).resolves.toStrictEqual([
        { code: "bad request" },
        { code: "bad request" },
      ]);
      expect(setUser).not.toHaveBeenCalled();
      expect(createCard).not.toHaveBeenCalled();
      expect(credit.enqueue).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sardine.customer).not.toHaveBeenCalled();
      await expect(
        database.query.cards.findFirst({ where: eq(cards.credentialId, credentialId) }),
      ).resolves.toBeUndefined();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("rejects malformed json", async () => {
      const credentialId = crypto.randomUUID();
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account: privateKeyToAddress(generatePrivateKey()),
        factory: exaAccountFactoryAddress,
        pandaId: credentialId,
      });
      const createCard = vi.spyOn(panda, "createCard");

      const response = await app.request("/", {
        method: "POST",
        headers: { "test-credential-id": credentialId, "content-type": "application/json" },
        body: "{",
      });

      expect(response.status).toBe(400);
      await expect(response.text()).resolves.toBe("Malformed JSON in request body");
      expect(setUser).not.toHaveBeenCalled();
      expect(createCard).not.toHaveBeenCalled();
      expect(credit.enqueue).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sardine.customer).not.toHaveBeenCalled();
      await expect(
        database.query.cards.findFirst({ where: eq(cards.credentialId, credentialId) }),
      ).resolves.toBeUndefined();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns 409 card limit reached for a source without physical cards", async () => {
      const credentialId = crypto.randomUUID();
      const account = privateKeyToAddress(generatePrivateKey());
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account,
        factory: exaAccountFactoryAddress,
        pandaId: credentialId,
      });
      const getApplicationStatus = vi.spyOn(panda, "getApplicationStatus");
      const createCard = vi.spyOn(panda, "createCard");

      const response = await appClient.index.$post(
        { json: { shipping } },
        { headers: { "test-credential-id": credentialId } },
      );

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toStrictEqual({ code: "card limit reached" });
      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      expect(getApplicationStatus).not.toHaveBeenCalled();
      expect(createCard).not.toHaveBeenCalled();
      await expect(
        database.query.cards.findFirst({ where: eq(cards.credentialId, credentialId) }),
      ).resolves.toBeUndefined();
      expect(credit.enqueue).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sardine.customer).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("adopts a physical orphan as frozen instead of shipping another card", async () => {
      const credentialId = crypto.randomUUID();
      const physicalId = crypto.randomUUID();
      const account = privateKeyToAddress(generatePrivateKey());
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account,
        factory: exaAccountFactoryAddress,
        pandaId: credentialId,
        source,
      });
      vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({
        id: credentialId,
        applicationStatus: "approved",
      });
      vi.spyOn(panda, "getCards").mockResolvedValueOnce([
        {
          id: crypto.randomUUID(),
          type: "virtual",
          status: "active",
          last4: "1212",
          expirationMonth: "9",
          expirationYear: "2029",
        },
        {
          id: physicalId,
          type: "physical",
          status: "notActivated",
          last4: "3434",
          expirationMonth: "9",
          expirationYear: "2029",
        },
      ]);
      const createCard = vi.spyOn(panda, "createCard");

      const response = await appClient.index.$post(
        { json: { shipping } },
        { headers: { "test-credential-id": credentialId } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        status: "FROZEN",
        lastFour: "3434",
        cardId: physicalId,
        productId: PHYSICAL_SIGNATURE_PRODUCT_ID,
      });
      expect(createCard).not.toHaveBeenCalled();
      await expect(
        database.query.cards.findMany({
          columns: { id: true, status: true, productId: true },
          where: eq(cards.credentialId, credentialId),
        }),
      ).resolves.toStrictEqual([{ id: physicalId, status: "FROZEN", productId: PHYSICAL_SIGNATURE_PRODUCT_ID }]);
      expect(credit.enqueue).toHaveBeenCalledExactlyOnceWith(account);
      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      expect(segment.track).toHaveBeenCalledExactlyOnceWith({
        event: "CardIssued",
        userId: account,
        properties: { cardId: physicalId, productId: PHYSICAL_SIGNATURE_PRODUCT_ID, source },
      });
      await vi.waitFor(() =>
        expect(sardine.customer).toHaveBeenCalledExactlyOnceWith({
          flow: { name: "card.issued", type: "payment_method_link" },
          customer: { id: credentialId, type: "customer" },
          transaction: {
            id: physicalId,
            paymentMethod: {
              type: "card",
              card: { hash: physicalId, last4: "3434", expiryMonth: "9", expiryYear: "2029", type: "physical" },
            },
          },
        }),
      );
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(Error), {
        level: "warning",
        fingerprint: ["orphan-card-adopted"],
        extra: { credentialId, pandaId: credentialId, cardId: physicalId },
      });
    });

    it("creates a virtual card instead of adopting a physical orphan", async () => {
      const credentialId = crypto.randomUUID();
      const cardId = crypto.randomUUID();
      const account = privateKeyToAddress(generatePrivateKey());
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account,
        factory: exaAccountFactoryAddress,
        pandaId: credentialId,
        source,
      });
      vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({
        id: credentialId,
        applicationStatus: "approved",
      });
      vi.spyOn(panda, "getCards").mockResolvedValueOnce([
        {
          id: crypto.randomUUID(),
          type: "physical",
          status: "active",
          last4: "3434",
          expirationMonth: "9",
          expirationYear: "2029",
        },
      ]);
      const createCard = vi
        .spyOn(panda, "createCard")
        .mockResolvedValueOnce({ ...cardTemplate, id: cardId, last4: "5656" });

      const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        status: "ACTIVE",
        lastFour: "5656",
        cardId,
        productId: SIGNATURE_PRODUCT_ID,
      });
      expect(createCard).toHaveBeenCalledWith(
        credentialId,
        SIGNATURE_PRODUCT_ID,
        undefined,
        undefined,
        source,
        undefined,
        undefined,
      );
      await expect(
        database.query.cards.findMany({
          columns: { id: true, status: true },
          where: eq(cards.credentialId, credentialId),
        }),
      ).resolves.toStrictEqual([{ id: cardId, status: "ACTIVE" }]);
      expect(credit.enqueue).toHaveBeenCalledExactlyOnceWith(account);
      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      expect(segment.track).toHaveBeenCalledExactlyOnceWith({
        event: "CardIssued",
        userId: account,
        properties: { cardId, productId: SIGNATURE_PRODUCT_ID, source },
      });
      await vi.waitFor(() =>
        expect(sardine.customer).toHaveBeenCalledExactlyOnceWith({
          flow: { name: "card.issued", type: "payment_method_link" },
          customer: { id: credentialId, type: "customer" },
          transaction: {
            id: cardId,
            paymentMethod: {
              type: "card",
              card: { hash: cardId, last4: "5656", expiryMonth: "9", expiryYear: "2029", type: "virtual" },
            },
          },
        }),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it("romanizes accented addresses before ordering a physical card", async () => {
      const credentialId = crypto.randomUUID();
      const account = privateKeyToAddress(generatePrivateKey());
      const cardId = crypto.randomUUID();
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account,
        factory: exaAccountFactoryAddress,
        pandaId: credentialId,
        source,
      });
      vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({
        id: credentialId,
        applicationStatus: "approved",
      });
      const createCard = vi
        .spyOn(panda, "createCard")
        .mockResolvedValueOnce({ ...cardTemplate, id: cardId, last4: "4251", type: "physical" });

      const response = await appClient.index.$post(
        {
          json: {
            shipping: {
              line1: "Øster Allé 4, Nº 2", // cspell:ignore øster allé oster
              city: "São Paulo",
              region: "São Paulo",
              postalCode: "01310 – 100",
              countryCode: "BR",
              phoneNumber: shipping.phoneNumber,
            },
          },
        },
        { headers: { "test-credential-id": credentialId } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        status: "FROZEN",
        lastFour: "4251",
        cardId,
        productId: PHYSICAL_SIGNATURE_PRODUCT_ID,
      });
      expect(createCard).toHaveBeenCalledExactlyOnceWith(
        credentialId,
        PHYSICAL_SIGNATURE_PRODUCT_ID,
        undefined,
        undefined,
        source,
        undefined,
        {
          line1: "Oster Alle 4, No 2",
          city: "Sao Paulo",
          region: "Sao Paulo",
          postalCode: "01310-100",
          countryCode: "BR",
          phoneNumber: shipping.phoneNumber,
        },
      );
      await expect(
        database.query.cards.findMany({
          columns: { id: true, lastFour: true, status: true, productId: true },
          where: eq(cards.credentialId, credentialId),
        }),
      ).resolves.toStrictEqual([
        { id: cardId, lastFour: "4251", status: "FROZEN", productId: PHYSICAL_SIGNATURE_PRODUCT_ID },
      ]);
      expect(credit.enqueue).toHaveBeenCalledExactlyOnceWith(account);
      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      expect(segment.track).toHaveBeenCalledExactlyOnceWith({
        event: "CardIssued",
        userId: account,
        properties: { cardId, productId: PHYSICAL_SIGNATURE_PRODUCT_ID, source },
      });
      await vi.waitFor(() =>
        expect(sardine.customer).toHaveBeenCalledExactlyOnceWith({
          flow: { name: "card.issued", type: "payment_method_link" },
          customer: { id: credentialId, type: "customer" },
          transaction: {
            id: cardId,
            paymentMethod: {
              type: "card",
              card: { hash: cardId, last4: "4251", expiryMonth: "9", expiryYear: "2029", type: "physical" },
            },
          },
        }),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it("drops a blank second address line before ordering a physical card", async () => {
      const credentialId = crypto.randomUUID();
      const account = privateKeyToAddress(generatePrivateKey());
      const cardId = crypto.randomUUID();
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account,
        factory: exaAccountFactoryAddress,
        pandaId: credentialId,
        source,
      });
      vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({
        id: credentialId,
        applicationStatus: "approved",
      });
      const createCard = vi
        .spyOn(panda, "createCard")
        .mockResolvedValueOnce({ ...cardTemplate, id: cardId, last4: "4253", type: "physical" });

      const response = await appClient.index.$post(
        { json: { shipping: { ...shipping, line2: "  " } } },
        { headers: { "test-credential-id": credentialId } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        status: "FROZEN",
        lastFour: "4253",
        cardId,
        productId: PHYSICAL_SIGNATURE_PRODUCT_ID,
      });
      const { line2: _, ...rest } = shipping;
      expect(createCard).toHaveBeenCalledExactlyOnceWith(
        credentialId,
        PHYSICAL_SIGNATURE_PRODUCT_ID,
        undefined,
        undefined,
        source,
        undefined,
        rest,
      );
      await expect(
        database.query.cards.findMany({
          columns: { id: true, lastFour: true, status: true, productId: true },
          where: eq(cards.credentialId, credentialId),
        }),
      ).resolves.toStrictEqual([
        { id: cardId, lastFour: "4253", status: "FROZEN", productId: PHYSICAL_SIGNATURE_PRODUCT_ID },
      ]);
      expect(credit.enqueue).toHaveBeenCalledExactlyOnceWith(account);
      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      expect(segment.track).toHaveBeenCalledExactlyOnceWith({
        event: "CardIssued",
        userId: account,
        properties: { cardId, productId: PHYSICAL_SIGNATURE_PRODUCT_ID, source },
      });
      await vi.waitFor(() =>
        expect(sardine.customer).toHaveBeenCalledExactlyOnceWith({
          flow: { name: "card.issued", type: "payment_method_link" },
          customer: { id: credentialId, type: "customer" },
          transaction: {
            id: cardId,
            paymentMethod: {
              type: "card",
              card: { hash: cardId, last4: "4253", expiryMonth: "9", expiryYear: "2029", type: "physical" },
            },
          },
        }),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it("joins zip+4 codes before ordering a physical card", async () => {
      const credentialId = crypto.randomUUID();
      const account = privateKeyToAddress(generatePrivateKey());
      const cardId = crypto.randomUUID();
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account,
        factory: exaAccountFactoryAddress,
        pandaId: credentialId,
        source,
      });
      vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({
        id: credentialId,
        applicationStatus: "approved",
      });
      const createCard = vi
        .spyOn(panda, "createCard")
        .mockResolvedValueOnce({ ...cardTemplate, id: cardId, last4: "4252", type: "physical" });

      const response = await appClient.index.$post(
        { json: { shipping: { ...shipping, postalCode: "94105-1234" } } },
        { headers: { "test-credential-id": credentialId } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        status: "FROZEN",
        lastFour: "4252",
        cardId,
        productId: PHYSICAL_SIGNATURE_PRODUCT_ID,
      });
      expect(createCard).toHaveBeenCalledExactlyOnceWith(
        credentialId,
        PHYSICAL_SIGNATURE_PRODUCT_ID,
        undefined,
        undefined,
        source,
        undefined,
        { ...shipping, postalCode: "941051234" },
      );
      await expect(
        database.query.cards.findMany({
          columns: { id: true, lastFour: true, status: true, productId: true },
          where: eq(cards.credentialId, credentialId),
        }),
      ).resolves.toStrictEqual([
        { id: cardId, lastFour: "4252", status: "FROZEN", productId: PHYSICAL_SIGNATURE_PRODUCT_ID },
      ]);
      expect(credit.enqueue).toHaveBeenCalledExactlyOnceWith(account);
      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      expect(segment.track).toHaveBeenCalledExactlyOnceWith({
        event: "CardIssued",
        userId: account,
        properties: { cardId, productId: PHYSICAL_SIGNATURE_PRODUCT_ID, source },
      });
      await vi.waitFor(() =>
        expect(sardine.customer).toHaveBeenCalledExactlyOnceWith({
          flow: { name: "card.issued", type: "payment_method_link" },
          customer: { id: credentialId, type: "customer" },
          transaction: {
            id: cardId,
            paymentMethod: {
              type: "card",
              card: { hash: cardId, last4: "4252", expiryMonth: "9", expiryYear: "2029", type: "physical" },
            },
          },
        }),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["long postal codes", { shipping: { ...shipping, postalCode: "1234567890" } }, "shipping.postalCode"],
      ["lowercase country codes", { shipping: { ...shipping, countryCode: "us" } }, "shipping.countryCode"],
      ["local phone numbers", { shipping: { ...shipping, phoneNumber: "4155551234" } }, "shipping.phoneNumber"],
      ["shipping methods", { shipping: { ...shipping, method: "express" } }, "shipping.method"],
      [
        "long display names",
        { shipping: { ...shipping, displayName: "ALEXANDRA CATHERINE WILLIAMS" } },
        "shipping.displayName",
      ],
      ["display names outside shipping", { shipping, displayName: "JOSE NUNEZ" }, "displayName"],
    ])("rejects %s", async (_, json, path) => {
      const credentialId = crypto.randomUUID();
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account: privateKeyToAddress(generatePrivateKey()),
        factory: exaAccountFactoryAddress,
        pandaId: credentialId,
        source,
      });
      const createCard = vi.spyOn(panda, "createCard");

      const response = await appClient.index.$post({ json }, { headers: { "test-credential-id": credentialId } });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "bad request" });
      expect(setUser).not.toHaveBeenCalled();
      expect(createCard).not.toHaveBeenCalled();
      expect(credit.enqueue).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sardine.customer).not.toHaveBeenCalled();
      await expect(
        database.query.cards.findFirst({ where: eq(cards.credentialId, credentialId) }),
      ).resolves.toBeUndefined();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bad request"), {
        fingerprint: ["{{ default }}", "bad request"],
        contexts: {
          validation: expect.objectContaining({
            success: false,
            flatten: { nested: { [path]: [expect.any(String)] } },
          }) as unknown,
        },
      });
    });
  });

  it("adds user to pax when signature card is issued (upgrade from platinum)", async () => {
    const testCredentialId = "pax-test";
    const testAccount = padHex("0x999", { size: 20 });
    await database.insert(credentials).values({
      id: testCredentialId,
      publicKey: new Uint8Array(),
      account: testAccount,
      factory: exaAccountFactoryAddress,
      pandaId: "pax-test-panda",
    });

    await database.insert(cards).values({
      id: "old-platinum-card",
      credentialId: testCredentialId,
      tenant: "OP",
      lastFour: "0000",
      status: "DELETED",
      productId: PLATINUM_PRODUCT_ID,
    });

    const deletedCard = await database.query.cards.findFirst({
      where: eq(cards.id, "old-platinum-card"),
    });
    expect(deletedCard?.status).toBe("DELETED");
    expect(deletedCard?.productId).toBe(PLATINUM_PRODUCT_ID);

    const mockAccount = {
      id: "acc_123",
      type: "account" as const,
      attributes: {
        "name-first": "John",
        "name-middle": null,
        "name-last": "Doe",
        birthdate: "1990-01-01",
        "email-address": "john@example.com",
        "phone-number": "+1234567890",
        "country-code": "US",
        "address-street-1": "123 Main St",
        "address-street-2": null,
        "address-city": "New York",
        "address-subdivision": "NY",
        "address-postal-code": "10001",
        "social-security-number": null,
        fields: {
          name: {
            value: {
              first: { value: "John" },
              middle: { value: null },
              last: { value: "Doe" },
            },
          },
          address: {
            value: {
              street_1: { value: "123 Main St" },
              street_2: { value: null },
              city: { value: "New York" },
              subdivision: { value: "NY" },
              postal_code: { value: "10001" },
            },
          },
          documents: {
            value: [
              {
                value: {
                  id_class: { value: "dl" },
                  id_number: { value: "DOC123456" },
                  id_issuing_country: { value: "US" },
                  id_document_id: { value: "doc_id_123" },
                },
              },
            ],
          },
        },
      },
    };
    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: "pandaId", applicationStatus: "approved" });
    vi.spyOn(persona, "getAccount").mockResolvedValueOnce(undefined).mockResolvedValueOnce(mockAccount); // eslint-disable-line unicorn/no-useless-undefined
    vi.spyOn(pax, "addCapita").mockResolvedValueOnce({});
    vi.spyOn(panda, "createCard").mockResolvedValueOnce({
      ...cardTemplate,
      id: "123e4567-e89b-12d3-a456-426655440016",
      last4: "5555",
    });

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": testCredentialId } });

    expect(response.status).toBe(200);

    await vi.waitFor(() => {
      expect(pax.addCapita).toHaveBeenCalledWith({
        firstName: "John",
        lastName: "Doe",
        birthdate: "1990-01-01",
        document: "DOC123456",
        email: "john@example.com",
        phone: "+1234567890",
        internalId: expect.stringMatching(/.+/) as string,
        product: "travel insurance",
      });
    });

    expect(persona.getAccount).toHaveBeenCalledWith(testCredentialId, "basic");
  });

  it("does not add user to pax for new signature card (no upgrade)", async () => {
    const testCredentialId = "new-user-test";
    const cardId = "123e4567-e89b-12d3-a456-426655440017";
    await database.insert(credentials).values({
      id: testCredentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x888", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: "new-user-panda",
    });

    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: "pandaId", applicationStatus: "approved" });
    vi.spyOn(pax, "addCapita").mockResolvedValueOnce({});
    vi.spyOn(panda, "createCard").mockResolvedValueOnce({ ...cardTemplate, id: cardId, last4: "8888" });

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": testCredentialId } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({
      status: "ACTIVE",
      lastFour: "8888",
      cardId,
      productId: SIGNATURE_PRODUCT_ID,
    });

    expect(pax.addCapita).not.toHaveBeenCalled();
  });

  it("does not add user to pax without its config", async () => {
    const testCredentialId = "pax-disabled-test";
    const cardId = "123e4567-e89b-12d3-a456-426655440020";
    await database.insert(credentials).values({
      id: testCredentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x555", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: "pax-disabled-panda",
    });
    await database.insert(cards).values({
      id: "old-platinum-disabled",
      credentialId: testCredentialId,
      tenant: "OP",
      lastFour: "0002",
      status: "DELETED",
      productId: PLATINUM_PRODUCT_ID,
    });
    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: "pandaId", applicationStatus: "approved" });
    vi.spyOn(persona, "getAccount").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
    vi.spyOn(panda, "createCard").mockResolvedValueOnce({ ...cardTemplate, id: cardId, last4: "5555" });

    const response = await testClient(
      route({
        auth: authenticate(undefined as never),
        credit,
        database,
        panda,
        persona,
        redis,
        sardine: createSardine(
          parse(pipe(string(), nonEmpty()), env.SARDINE_API_KEY),
          parse(pipe(string(), nonEmpty()), env.SARDINE_API_URL),
        ),
        segment: createSegment(parse(pipe(string(), nonEmpty()), env.SEGMENT_WRITE_KEY)),
        walletExtension,
      }),
    ).index.$post({}, { headers: { "test-credential-id": testCredentialId } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({
      status: "ACTIVE",
      lastFour: "5555",
      cardId,
      productId: SIGNATURE_PRODUCT_ID,
    });
    await expect(
      database.query.cards.findFirst({
        columns: { credentialId: true, tenant: true, lastFour: true, status: true, productId: true },
        where: eq(cards.id, cardId),
      }),
    ).resolves.toStrictEqual({
      credentialId: testCredentialId,
      tenant: "OP",
      lastFour: "5555",
      status: "ACTIVE",
      productId: SIGNATURE_PRODUCT_ID,
    });
    expect(persona.getAccount).toHaveBeenCalledExactlyOnceWith(testCredentialId, "cardLimit");
    expect(credit.enqueue).toHaveBeenCalledExactlyOnceWith(padHex("0x555", { size: 20 }));
    expect(segment.track).toHaveBeenCalledExactlyOnceWith({
      event: "CardIssued",
      userId: padHex("0x555", { size: 20 }),
      properties: { cardId, productId: SIGNATURE_PRODUCT_ID, source: null },
    });
    await vi.waitFor(() =>
      expect(sardine.customer).toHaveBeenCalledExactlyOnceWith({
        flow: { name: "card.issued", type: "payment_method_link" },
        customer: { id: testCredentialId, type: "customer" },
        transaction: {
          id: cardId,
          paymentMethod: {
            type: "card",
            card: { hash: cardId, last4: "5555", expiryMonth: "9", expiryYear: "2029", type: "virtual" },
          },
        },
      }),
    );
    expect(pax.addCapita).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each(["ACTIVE", "FROZEN"] as const)("migrates a %s platinum card to signature", async (status) => {
    const credentialId = crypto.randomUUID();
    const account = privateKeyToAddress(generatePrivateKey());
    const platinumId = crypto.randomUUID();
    const signatureId = crypto.randomUUID();
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account,
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database.insert(cards).values({
      id: platinumId,
      credentialId,
      tenant: "OP",
      lastFour: "4060",
      status,
      productId: PLATINUM_PRODUCT_ID,
    });

    vi.spyOn(panda, "getCard").mockResolvedValueOnce({
      ...cardTemplate,
      id: platinumId,
      status: status === "FROZEN" ? "locked" : "active",
    });
    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: "pandaId", applicationStatus: "approved" });
    const updateCard = vi
      .spyOn(panda, "updateCard")
      .mockResolvedValueOnce({ ...cardTemplate, id: platinumId, status: "canceled" });
    const createCard = vi
      .spyOn(panda, "createCard")
      .mockResolvedValueOnce({ ...cardTemplate, id: signatureId, last4: "4240" });

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({
      status: "ACTIVE",
      lastFour: "4240",
      cardId: signatureId,
      productId: SIGNATURE_PRODUCT_ID,
    });
    expect(updateCard).toHaveBeenCalledExactlyOnceWith({ id: platinumId, status: "canceled" });
    expect(updateCard).toHaveBeenCalledBefore(createCard);
    await expect(
      database.query.cards.findFirst({ columns: { status: true }, where: eq(cards.id, platinumId) }),
    ).resolves.toStrictEqual({ status: "DELETED" });
    await expect(
      database.query.cards.findFirst({ columns: { status: true, productId: true }, where: eq(cards.id, signatureId) }),
    ).resolves.toStrictEqual({ status: "ACTIVE", productId: SIGNATURE_PRODUCT_ID });
    expect(segment.track).toHaveBeenCalledWith({
      userId: account,
      event: "CardDeleted",
      properties: { cardId: platinumId, source: null },
    });
    expect(segment.track).toHaveBeenCalledWith({
      event: "CardIssued",
      userId: account,
      properties: { cardId: signatureId, productId: SIGNATURE_PRODUCT_ID, source: null },
    });
    expect(persona.getAccount).toHaveBeenCalledWith(credentialId, "basic");
  });

  it("tracks no deletion when the platinum card is deleted while migrating", async () => {
    const credentialId = crypto.randomUUID();
    const account = privateKeyToAddress(generatePrivateKey());
    const platinumId = crypto.randomUUID();
    const signatureId = crypto.randomUUID();
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account,
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database.insert(cards).values({
      id: platinumId,
      credentialId,
      tenant: "OP",
      lastFour: "4063",
      productId: PLATINUM_PRODUCT_ID,
    });
    vi.spyOn(panda, "getCard").mockResolvedValueOnce({ ...cardTemplate, id: platinumId });
    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: "pandaId", applicationStatus: "approved" });
    vi.spyOn(panda, "updateCard").mockImplementationOnce(async () => {
      await database.update(cards).set({ status: "DELETED" }).where(eq(cards.id, platinumId));
      return { ...cardTemplate, id: platinumId, status: "canceled" };
    });
    vi.spyOn(panda, "createCard").mockResolvedValueOnce({ ...cardTemplate, id: signatureId, last4: "4244" });

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({
      status: "ACTIVE",
      lastFour: "4244",
      cardId: signatureId,
      productId: SIGNATURE_PRODUCT_ID,
    });
    await expect(
      database.query.cards.findFirst({ columns: { status: true }, where: eq(cards.id, platinumId) }),
    ).resolves.toStrictEqual({ status: "DELETED" });
    expect(segment.track).not.toHaveBeenCalledWith(expect.objectContaining({ event: "CardDeleted" }));
    expect(segment.track).toHaveBeenCalledWith({
      event: "CardIssued",
      userId: account,
      properties: { cardId: signatureId, productId: SIGNATURE_PRODUCT_ID, source: null },
    });
  });

  it("keeps the platinum card when kyc is not approved", async () => {
    const credentialId = crypto.randomUUID();
    const platinumId = crypto.randomUUID();
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: privateKeyToAddress(generatePrivateKey()),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database.insert(cards).values({
      id: platinumId,
      credentialId,
      tenant: "OP",
      lastFour: "4061",
      productId: PLATINUM_PRODUCT_ID,
    });

    vi.spyOn(panda, "getCard").mockResolvedValueOnce({ ...cardTemplate, id: platinumId });
    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: "pandaId", applicationStatus: "denied" });
    const updateCard = vi.spyOn(panda, "updateCard");
    const createCard = vi.spyOn(panda, "createCard");

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code: "kyc not approved" });
    expect(updateCard).not.toHaveBeenCalled();
    expect(createCard).not.toHaveBeenCalled();
    await expect(
      database.query.cards.findFirst({ columns: { status: true }, where: eq(cards.id, platinumId) }),
    ).resolves.toStrictEqual({ status: "ACTIVE" });
  });

  it("does not add user to pax after the first signature card", async () => {
    const credentialId = crypto.randomUUID();
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: privateKeyToAddress(generatePrivateKey()),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database.insert(cards).values([
      {
        id: crypto.randomUUID(),
        credentialId,
        tenant: "OP",
        lastFour: "4062",
        status: "DELETED",
        productId: PLATINUM_PRODUCT_ID,
      },
      {
        id: crypto.randomUUID(),
        credentialId,
        tenant: "OP",
        lastFour: "4242",
        status: "DELETED",
        productId: SIGNATURE_PRODUCT_ID,
      },
    ]);

    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: "pandaId", applicationStatus: "approved" });
    vi.spyOn(panda, "createCard").mockResolvedValueOnce({ ...cardTemplate, id: crypto.randomUUID(), last4: "4243" });

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

    expect(response.status).toBe(200);
    expect(persona.getAccount).not.toHaveBeenCalledWith(credentialId, "basic");
  });

  it.each([
    ["pax api error", "426655440018", "0x777", { level: "error" }, []],
    [
      "missing pax config",
      "426655440099",
      "0x778",
      { level: "warning", fingerprint: ["{{ default }}", "missing pax"] },
      [["missing pax"]],
    ],
  ] as const)("reports %s during signature card creation", async (message, uuid, address, options, renames) => {
    const testCredentialId = `pax-error-${options.level}`;
    const cardId = `123e4567-e89b-12d3-a456-${uuid}`;
    await database.insert(credentials).values({
      id: testCredentialId,
      publicKey: new Uint8Array(),
      account: padHex(address, { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: `pax-error-panda-${options.level}`,
    });

    await database.insert(cards).values({
      id: `old-platinum-error-${options.level}`,
      credentialId: testCredentialId,
      tenant: "OP",
      lastFour: "0001",
      status: "DELETED",
      productId: PLATINUM_PRODUCT_ID,
    });

    const mockAccount = {
      id: "acc_456",
      type: "account" as const,
      attributes: {
        "name-first": "Jane",
        "name-middle": null,
        "name-last": "Smith",
        birthdate: "1985-05-15",
        "email-address": "jane@example.com",
        "phone-number": "+9876543210",
        "country-code": "US",
        "address-street-1": "456 Oak Ave",
        "address-street-2": null,
        "address-city": "Boston",
        "address-subdivision": "MA",
        "address-postal-code": "02101",
        "social-security-number": null,
        fields: {
          name: {
            value: {
              first: { value: "Jane" },
              middle: { value: null },
              last: { value: "Smith" },
            },
          },
          address: {
            value: {
              street_1: { value: "456 Oak Ave" },
              street_2: { value: null },
              city: { value: "Boston" },
              subdivision: { value: "MA" },
              postal_code: { value: "02101" },
            },
          },
          documents: {
            value: [
              {
                value: {
                  id_class: { value: "passport" },
                  id_number: { value: "ABC987654" },
                  id_issuing_country: { value: "US" },
                  id_document_id: { value: "doc_id_456" },
                },
              },
            ],
          },
        },
      },
    };
    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: "pandaId", applicationStatus: "approved" });
    vi.spyOn(persona, "getAccount").mockResolvedValueOnce(undefined).mockResolvedValueOnce(mockAccount); // eslint-disable-line unicorn/no-useless-undefined
    const error = new Error(message);
    vi.spyOn(pax, "addCapita").mockRejectedValueOnce(error);
    vi.spyOn(panda, "createCard").mockResolvedValueOnce({ ...cardTemplate, id: cardId, last4: "6666" });

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": testCredentialId } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({
      status: "ACTIVE",
      lastFour: "6666",
      cardId,
      productId: SIGNATURE_PRODUCT_ID,
    });
    await vi.waitFor(() =>
      expect(captureException).toHaveBeenCalledWith(error, {
        ...options,
        extra: {
          credentialId: testCredentialId,
          account: checksumAddress(padHex(address, { size: 20 })),
          productId: SIGNATURE_PRODUCT_ID,
          scope: "basic",
          isPaxConfigError: "fingerprint" in options,
        },
      }),
    );
    expect(vi.mocked(exceptionType).mock.calls).toStrictEqual(renames);
  });

  it("handles missing persona account during signature card creation", async () => {
    const testCredentialId = "no-account-test";
    const cardId = "123e4567-e89b-12d3-a456-426655440019";

    await database.insert(credentials).values({
      id: testCredentialId,
      publicKey: new Uint8Array(),
      account: padHex("0x666", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: "no-account-panda",
    });

    await database.insert(cards).values({
      id: "old-platinum-card-no-account",
      credentialId: testCredentialId,
      tenant: "OP",
      lastFour: "0000",
      status: "DELETED",
      productId: PLATINUM_PRODUCT_ID,
    });

    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: "pandaId", applicationStatus: "approved" });
    vi.spyOn(pax, "addCapita").mockResolvedValueOnce({});
    vi.spyOn(panda, "createCard").mockResolvedValueOnce({ ...cardTemplate, id: cardId, last4: "7777" });

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": testCredentialId } });

    expect(response.status).toBe(200);

    expect(pax.addCapita).not.toHaveBeenCalled();
  });

  it("cancels a card", async () => {
    const id = "123e4567-e89b-12d3-a456-426655440009";
    const cardResponse = { ...cardTemplate, id, last4: "1224", status: "active" as const };
    vi.spyOn(panda, "createCard").mockResolvedValueOnce(cardResponse);
    vi.spyOn(panda, "updateCard").mockResolvedValueOnce({ ...cardResponse, status: "canceled" });
    vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: "pandaId", applicationStatus: "approved" });

    const response = await appClient.index.$post({}, { headers: { "test-credential-id": "cancel" } });

    const cancelResponse = await appClient.index.$patch({
      // @ts-expect-error - bad hono patch type
      header: { "test-credential-id": "cancel" },
      json: { status: "DELETED" },
    });

    expect(response.status).toBe(200);
    expect(cancelResponse.status).toBe(200);

    const card = await database.query.cards.findFirst({ columns: { status: true }, where: eq(cards.id, id) });

    expect(card?.status).toBe("DELETED");
    expect(segment.track).toHaveBeenCalledTimes(2);
    expect(segment.track).toHaveBeenNthCalledWith(1, {
      event: "CardIssued",
      userId: padHex("0x5", { size: 20 }),
      properties: { cardId: id, productId: SIGNATURE_PRODUCT_ID, source: null },
    });
    expect(segment.track).toHaveBeenNthCalledWith(2, {
      userId: padHex("0x5", { size: 20 }),
      event: "CardDeleted",
      properties: { cardId: id, source: null },
    });
  });

  it("returns 404 no card when a status change follows a webhook cancel", async () => {
    const id = "123e4567-e89b-12d3-a456-42665544000d";
    await database.insert(cards).values({ id, credentialId: "freeze-race", tenant: "OP", lastFour: "1226" });
    const findFirst = database.query.credentials.findFirst.bind(database.query.credentials);
    vi.spyOn(database.query.credentials, "findFirst").mockImplementationOnce((async (
      config: Parameters<typeof findFirst>[0],
    ) => {
      const credential = await findFirst(config);
      await database.update(cards).set({ status: "DELETED" }).where(eq(cards.id, id));
      return credential;
    }) as unknown as typeof findFirst);

    const response = await appClient.index.$patch({
      // @ts-expect-error - bad hono patch type
      header: { "test-credential-id": "freeze-race" },
      json: { status: "FROZEN" },
    });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toStrictEqual({ code: "no card" });
    await expect(
      database.query.cards.findFirst({ columns: { status: true }, where: eq(cards.id, id) }),
    ).resolves.toStrictEqual({ status: "DELETED" });
    expect(segment.track).not.toHaveBeenCalled();
  });

  it("skips tracking a card already canceled by the webhook", async () => {
    const id = "123e4567-e89b-12d3-a456-42665544000c";
    await database.insert(cards).values({ id, credentialId: "cancel-race", tenant: "OP", lastFour: "1225" });
    vi.spyOn(panda, "updateCard").mockImplementationOnce(async () => {
      await database.update(cards).set({ status: "DELETED" }).where(eq(cards.id, id));
      return { ...cardTemplate, id, last4: "1225", status: "canceled" };
    });

    const response = await appClient.index.$patch({
      // @ts-expect-error - bad hono patch type
      header: { "test-credential-id": "cancel-race" },
      json: { status: "DELETED" },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ status: "DELETED" });
    expect(panda.updateCard).toHaveBeenCalledExactlyOnceWith({ id, status: "canceled" });
    await expect(
      database.query.cards.findFirst({ columns: { status: true }, where: eq(cards.id, id) }),
    ).resolves.toStrictEqual({ status: "DELETED" });
    expect(segment.track).not.toHaveBeenCalled();
  });

  it("propagates stale card provisioning errors", async () => {
    vi.spyOn(panda, "getSecrets").mockResolvedValueOnce(panTemplate);
    vi.spyOn(panda, "getPIN").mockResolvedValueOnce(pinTemplate);
    vi.spyOn(panda, "getCard").mockResolvedValueOnce(cardTemplate);
    vi.spyOn(panda, "getUser").mockResolvedValueOnce(userTemplate);
    vi.spyOn(panda, "getProcessorDetails").mockRejectedValueOnce(new ServiceError("Panda", 404, "not found"));

    const response = await appClient.index.$get(
      { header: { sessionid: "fakeSession" }, query: { scope: "provisioning" } },
      { headers: { "test-credential-id": "default" } },
    );

    expect(response.status).toBe(500);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("bubbles provisioning errors through parent onError", async () => {
    vi.spyOn(panda, "getSecrets").mockResolvedValueOnce(panTemplate);
    vi.spyOn(panda, "getPIN").mockResolvedValueOnce(pinTemplate);
    vi.spyOn(panda, "getCard").mockResolvedValueOnce(cardTemplate);
    vi.spyOn(panda, "getUser").mockResolvedValueOnce(userTemplate);
    vi.spyOn(panda, "getProcessorDetails").mockRejectedValueOnce(new ServiceError("Panda", 404, "not found"));

    const server = new Hono().route("/api/card", app);
    server.onError((_error, c) => c.json({ code: "unexpected error" }, 555 as UnofficialStatusCode));

    const response = await server.request("http://example.com/api/card?scope=provisioning", {
      headers: { sessionid: "fakeSession", "test-credential-id": "default" },
    });

    expect(response.status).toBe(555);
    await expect(response.json()).resolves.toStrictEqual({ code: "unexpected error" });
  });

  it("propagates stale card provisioning errors when user lookup fails", async () => {
    const stale = new ServiceError("Panda", 404, "not found");
    const forbidden = new ServiceError(
      "Panda",
      403,
      '{"message":"User exists but is not approved yet","error":"ForbiddenError","statusCode":403}',
      "ForbiddenError",
      "User exists but is not approved yet",
    );
    vi.spyOn(panda, "getSecrets").mockResolvedValueOnce(panTemplate);
    vi.spyOn(panda, "getPIN").mockResolvedValueOnce(pinTemplate);
    vi.spyOn(panda, "getCard").mockResolvedValueOnce(cardTemplate);
    vi.spyOn(panda, "getUser").mockRejectedValueOnce(forbidden);
    vi.spyOn(panda, "getProcessorDetails").mockRejectedValueOnce(stale);

    const response = await appClient.index.$get(
      { header: { sessionid: "fakeSession" }, query: { scope: "provisioning" } },
      { headers: { "test-credential-id": "default" } },
    );

    expect(response.status).toBe(500);
  });

  it("propagates unapproved user provisioning errors", async () => {
    vi.spyOn(panda, "getSecrets").mockResolvedValueOnce(panTemplate);
    vi.spyOn(panda, "getPIN").mockResolvedValueOnce(pinTemplate);
    vi.spyOn(panda, "getCard").mockResolvedValueOnce(cardTemplate);
    vi.spyOn(panda, "getUser").mockResolvedValueOnce(userTemplate);
    vi.spyOn(panda, "getProcessorDetails").mockRejectedValueOnce(
      new ServiceError(
        "Panda",
        403,
        '{"message":"User exists but is not approved yet","error":"ForbiddenError","statusCode":403}',
        "ForbiddenError",
        "User exists but is not approved yet",
      ),
    );

    const response = await appClient.index.$get(
      { header: { sessionid: "fakeSession" }, query: { scope: "provisioning" } },
      { headers: { "test-credential-id": "default" } },
    );

    expect(response.status).toBe(500);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns 500 when provisioning reports unexpected error", async () => {
    vi.spyOn(panda, "getSecrets").mockResolvedValueOnce(panTemplate);
    vi.spyOn(panda, "getPIN").mockResolvedValueOnce(pinTemplate);
    vi.spyOn(panda, "getCard").mockResolvedValueOnce(cardTemplate);
    vi.spyOn(panda, "getUser").mockResolvedValueOnce(userTemplate);
    vi.spyOn(panda, "getProcessorDetails").mockRejectedValueOnce(new ServiceError("Panda", 500, "internal error"));

    const response = await appClient.index.$get(
      { header: { sessionid: "fakeSession" }, query: { scope: "provisioning" } },
      { headers: { "test-credential-id": "default" } },
    );

    expect(response.status).toBe(500);
    expect(panda.getProcessorDetails).toHaveBeenCalledWith("543c1771-beae-4f26-b662-44ea48b40dc6");
    expect(captureException).not.toHaveBeenCalled();
  });

  describe("with card id", () => {
    beforeAll(async () => {
      await database.insert(credentials).values({
        id: "multi-card",
        publicKey: new Uint8Array(),
        account: padHex("0xc4d1", { size: 20 }),
        factory: exaAccountFactoryAddress,
        pandaId: "multi-card",
      });
      await database.insert(cards).values([
        { id: "c4d10000-0000-4000-8000-000000000001", credentialId: "multi-card", tenant: "OP", lastFour: "1111" },
        {
          id: "c4d10000-0000-4000-8000-000000000002",
          credentialId: "multi-card",
          tenant: "OP",
          lastFour: "1111",
          status: "FROZEN",
        },
      ]);
    });

    it("returns the requested card when another card shares its last four", async () => {
      vi.spyOn(panda, "getCard").mockResolvedValueOnce(cardTemplate);
      vi.spyOn(panda, "getUser").mockResolvedValueOnce(userTemplate);

      const response = await appClient.index.$get(
        { header: {}, query: { cardId: "c4d10000-0000-4000-8000-000000000002" } },
        { headers: { "test-credential-id": "multi-card" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        cardId: "c4d10000-0000-4000-8000-000000000002",
        lastFour: "1111",
        status: "FROZEN",
      });
      expect(panda.getCard).toHaveBeenCalledExactlyOnceWith("c4d10000-0000-4000-8000-000000000002");
    });

    it("returns 404 no card when card belongs to another user", async () => {
      const response = await appClient.index.$get(
        { header: {}, query: { cardId: "543c1771-beae-4f26-b662-44ea48b40dc6" } },
        { headers: { "test-credential-id": "multi-card" } },
      );

      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toStrictEqual({ code: "no card" });
    });

    it("returns 400 bad request when card id is invalid", async () => {
      const response = await appClient.index.$get(
        { header: {}, query: { cardId: "1111" } },
        { headers: { "test-credential-id": "multi-card" } },
      );

      expect(response.status).toBe(400);
    });

    it("updates the requested card when another card shares its last four", async () => {
      const response = await appClient.index.$patch({
        // @ts-expect-error - bad hono patch type
        header: { "test-credential-id": "multi-card" },
        json: { cardId: "c4d10000-0000-4000-8000-000000000002", mode: 4 },
      });
      const updated = await database.query.cards.findMany({
        columns: { id: true, mode: true },
        where: eq(cards.credentialId, "multi-card"),
        orderBy: cards.id,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ mode: 4 });
      expect(updated).toStrictEqual([
        { id: "c4d10000-0000-4000-8000-000000000001", mode: 0 },
        { id: "c4d10000-0000-4000-8000-000000000002", mode: 4 },
      ]);
    });

    it("tracks status changes of the requested card", async () => {
      const updateCard = vi.spyOn(panda, "updateCard");
      const frozen = await appClient.index.$patch({
        // @ts-expect-error - bad hono patch type
        header: { "test-credential-id": "multi-card" },
        json: { cardId: "c4d10000-0000-4000-8000-000000000001", status: "FROZEN" },
      });
      const active = await appClient.index.$patch({
        // @ts-expect-error - bad hono patch type
        header: { "test-credential-id": "multi-card" },
        json: { cardId: "c4d10000-0000-4000-8000-000000000001", status: "ACTIVE" },
      });

      expect(frozen.status).toBe(200);
      await expect(frozen.json()).resolves.toStrictEqual({ status: "FROZEN" });
      expect(active.status).toBe(200);
      await expect(active.json()).resolves.toStrictEqual({ status: "ACTIVE" });
      expect(segment.track).toHaveBeenCalledTimes(2);
      expect(segment.track).toHaveBeenNthCalledWith(1, {
        userId: checksumAddress(padHex("0xc4d1", { size: 20 })),
        event: "CardFrozen",
        properties: { cardId: "c4d10000-0000-4000-8000-000000000001", source: null },
      });
      expect(segment.track).toHaveBeenNthCalledWith(2, {
        userId: checksumAddress(padHex("0xc4d1", { size: 20 })),
        event: "CardUnfrozen",
        properties: { cardId: "c4d10000-0000-4000-8000-000000000001", source: null },
      });
      expect(updateCard).not.toHaveBeenCalled();
    });

    it("returns 404 no card on update when card belongs to another user", async () => {
      const response = await appClient.index.$patch({
        // @ts-expect-error - bad hono patch type
        header: { "test-credential-id": "multi-card" },
        json: { cardId: "543c1771-beae-4f26-b662-44ea48b40dc6", mode: 4 },
      });

      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toStrictEqual({ code: "no card" });
    });

    it("returns 400 bad request on update when card id is invalid", async () => {
      const response = await appClient.index.$patch({
        // @ts-expect-error - bad hono patch type
        header: { "test-credential-id": "multi-card" },
        json: { cardId: "1111", mode: 4 },
      });

      expect(response.status).toBe(400);
    });
  });

  describe("signature", () => {
    describe("siwe", () => {
      it("returns a siwe message", async () => {
        const credentialId = privateKeyToAddress(padHex("0xcafe"));
        const account = padHex("0xbbb1", { size: 20 });
        await database.insert(credentials).values({
          id: credentialId,
          publicKey: new Uint8Array(hexToBytes(credentialId)),
          account,
          factory: exaAccountFactoryAddress,
          pandaId: "siwe-ok-panda",
        });
        await database
          .insert(cards)
          .values({ id: "543c1771-beae-4f26-b662-44ea48b40e01", credentialId, tenant: "OP", lastFour: "7777" });
        const nonceSpy = vi.spyOn(panda, "getNonce").mockResolvedValueOnce({ nonce: "Db2ItfTPLuZ2dV0ZQ" });
        vi.spyOn(panda, "getCard").mockResolvedValueOnce({ ...cardTemplate, last4: "7777" });
        vi.spyOn(panda, "getUser").mockResolvedValueOnce(userTemplate);

        const response = await appClient.index.$get(
          { header: {}, query: { scope: "siwe" } },
          { headers: { "test-credential-id": credentialId } },
        );

        expect(response.status).toBe(200);
        const body = (await response.json()) as { challenge: string };
        expect(body).toStrictEqual({
          cardId: "543c1771-beae-4f26-b662-44ea48b40e01",
          displayName: `${userTemplate.firstName} ${userTemplate.lastName}`,
          expirationMonth: cardTemplate.expirationMonth,
          expirationYear: cardTemplate.expirationYear,
          lastFour: "7777",
          mode: 0,
          provider: "panda",
          status: "ACTIVE",
          limit: cardTemplate.limit,
          productId: PLATINUM_PRODUCT_ID,
          challenge: expect.any(String), // eslint-disable-line @typescript-eslint/no-unsafe-assignment
        });
        expect(parseSiweMessage(body.challenge)).toStrictEqual({
          domain,
          address: credentialId,
          statement: `I authorize the account ${checksumAddress(account)} to be linked with the card ending in 7777 for my user (siwe-ok-panda)`,
          uri: `https://${domain}`,
          version: "1",
          chainId: chain.id,
          nonce: "Db2ItfTPLuZ2dV0ZQ",
          issuedAt: expect.any(Date), // eslint-disable-line @typescript-eslint/no-unsafe-assignment
        });
        expect(nonceSpy).toHaveBeenCalledWith("siwe-ok-panda");
      });

      it("returns 403 on message when credential has no panda id", async () => {
        const credentialId = privateKeyToAddress(padHex("0xdeadbeef"));
        await database.insert(credentials).values({
          id: credentialId,
          publicKey: new Uint8Array(hexToBytes(credentialId)),
          account: padHex("0xbbb2", { size: 20 }),
          factory: exaAccountFactoryAddress,
        });
        await database.insert(cards).values({ id: "siwe-no-panda-card", credentialId, tenant: "OP", lastFour: "8888" });
        const nonceSpy = vi.spyOn(panda, "getNonce").mockResolvedValue({ nonce: "unreachable" });

        const response = await appClient.index.$get(
          { header: {}, query: { scope: "siwe" } },
          { headers: { "test-credential-id": credentialId } },
        );

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toStrictEqual({ code: "no panda" });
        expect(nonceSpy).not.toHaveBeenCalled();
      });

      it("propagates getNonce failure", async () => {
        const credentialId = privateKeyToAddress(padHex("0xfeed"));
        await database.insert(credentials).values({
          id: credentialId,
          publicKey: new Uint8Array(hexToBytes(credentialId)),
          account: padHex("0xbbb3", { size: 20 }),
          factory: exaAccountFactoryAddress,
          pandaId: "siwe-nonce-fail-panda",
        });
        await database
          .insert(cards)
          .values({ id: "00000000-0000-4000-8000-0000000000fe", credentialId, tenant: "OP", lastFour: "6666" });
        const nonceSpy = vi.spyOn(panda, "getNonce").mockRejectedValueOnce(new Error("nonce unreachable"));
        vi.spyOn(panda, "getCard").mockResolvedValueOnce({ ...cardTemplate, last4: "6666" });
        vi.spyOn(panda, "getUser").mockResolvedValueOnce(userTemplate);

        const response = await appClient.index.$get(
          { header: {}, query: { scope: "siwe" } },
          { headers: { "test-credential-id": credentialId } },
        );

        expect(response.status).toBe(500);
        expect(nonceSpy).toHaveBeenCalledWith("siwe-nonce-fail-panda");
        expect(captureException).not.toHaveBeenCalled();
      });

      it("verifies the signed message", async () => {
        const owner = privateKeyToAccount(padHex("0xc0d1"));
        const credentialId = owner.address;
        const account = checksumAddress(padHex("0xbbc1", { size: 20 }));
        await database.insert(credentials).values({
          id: credentialId,
          publicKey: new Uint8Array(hexToBytes(credentialId)),
          account,
          factory: exaAccountFactoryAddress,
          pandaId: "siwe-verify-panda",
        });
        await database.insert(cards).values({ id: "siwe-verify-card", credentialId, tenant: "OP", lastFour: "9999" });
        const verifySpy = vi.spyOn(panda, "verify").mockResolvedValueOnce({});
        const message = createSiweMessage({
          domain,
          address: credentialId,
          statement: `I authorize the account ${account} to be linked with the card ending in 9999 for my user (siwe-verify-panda)`,
          uri: `https://${domain}`,
          version: "1",
          chainId: chain.id,
          nonce: "Db2ItfTPLuZ2dV0ZQ",
        });
        const signature = await owner.signMessage({ message });

        const response = await appClient.index.$patch({
          // @ts-expect-error - bad hono patch type
          header: { "test-credential-id": credentialId },
          json: { method: "siwe", message, signature },
        });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ verification: "OK" });
        expect(verifySpy).toHaveBeenCalledWith("siwe-verify-panda", { message, signature, authType: "siwe" });
      });

      it("links a second tenant account with the owner signature", async () => {
        const owner = privateKeyToAccount(padHex("0xc0d2"));
        const account = checksumAddress(padHex("0xbbcb", { size: 20 }));
        await database.insert(credentials).values({
          id: account,
          publicKey: new Uint8Array(hexToBytes(owner.address)),
          account,
          factory: exaAccountFactoryAddress,
          pandaId: "siwe-tenant-panda",
        });
        await database.insert(cards).values({
          id: "00000000-0000-4000-8000-0000000000fd",
          credentialId: account,
          tenant: "OP",
          lastFour: "9998",
        });
        vi.spyOn(panda, "getNonce").mockResolvedValueOnce({ nonce: "Db2ItfTPLuZ2dV0ZQ" });
        vi.spyOn(panda, "getCard").mockResolvedValueOnce({ ...cardTemplate, last4: "9998" });
        vi.spyOn(panda, "getUser").mockResolvedValueOnce(userTemplate);
        const verifySpy = vi.spyOn(panda, "verify").mockResolvedValueOnce({});

        const challenge = await appClient.index.$get(
          { header: {}, query: { scope: "siwe" } },
          { headers: { "test-credential-id": account } },
        );

        expect(challenge.status).toBe(200);
        const { challenge: message } = (await challenge.json()) as { challenge: string };
        expect(parseSiweMessage(message).address).toBe(owner.address);
        const signature = await owner.signMessage({ message });

        const response = await appClient.index.$patch({
          // @ts-expect-error - bad hono patch type
          header: { "test-credential-id": account },
          json: { method: "siwe", message, signature },
        });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ verification: "OK" });
        expect(verifySpy).toHaveBeenCalledWith("siwe-tenant-panda", { message, signature, authType: "siwe" });
      });

      it("rejects siwe message with non-canonical statement", async () => {
        const owner = privateKeyToAccount(padHex("0xc0d3"));
        const credentialId = owner.address;
        const account = checksumAddress(padHex("0xbbc4", { size: 20 }));
        await database.insert(credentials).values({
          id: credentialId,
          publicKey: new Uint8Array(hexToBytes(credentialId)),
          account,
          factory: exaAccountFactoryAddress,
          pandaId: "siwe-any-statement-panda",
        });
        await database
          .insert(cards)
          .values({ id: "siwe-any-statement-card", credentialId, tenant: "OP", lastFour: "2020" });
        const verifySpy = vi.spyOn(panda, "verify").mockResolvedValueOnce({});
        const message = createSiweMessage({
          domain,
          address: credentialId,
          statement: "arbitrary statement that does not match the canonical authorization phrase",
          uri: `https://${domain}`,
          version: "1",
          chainId: chain.id,
          nonce: "Db2ItfTPLuZ2dV0ZQ",
        });
        const signature = await owner.signMessage({ message });

        const response = await appClient.index.$patch({
          // @ts-expect-error - bad hono patch type
          header: { "test-credential-id": credentialId },
          json: { method: "siwe", message, signature },
        });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "bad signature" });
        expect(verifySpy).not.toHaveBeenCalled();
      });

      it("rejects siwe message with mismatched chain id", async () => {
        const owner = privateKeyToAccount(padHex("0xc0d8"));
        const credentialId = owner.address;
        const account = checksumAddress(padHex("0xbbc8", { size: 20 }));
        await database.insert(credentials).values({
          id: credentialId,
          publicKey: new Uint8Array(hexToBytes(credentialId)),
          account,
          factory: exaAccountFactoryAddress,
          pandaId: "siwe-bad-chain-panda",
        });
        await database
          .insert(cards)
          .values({ id: "siwe-bad-chain-card", credentialId, tenant: "OP", lastFour: "5050" });
        const verifySpy = vi.spyOn(panda, "verify").mockResolvedValueOnce({});
        const message = createSiweMessage({
          domain,
          address: credentialId,
          statement: `I authorize the account ${account} to be linked with the card ending in 5050 for my user (siwe-bad-chain-panda)`,
          uri: `https://${domain}`,
          version: "1",
          chainId: chain.id + 1,
          nonce: "Db2ItfTPLuZ2dV0ZQ",
        });
        const signature = await owner.signMessage({ message });

        const response = await appClient.index.$patch({
          // @ts-expect-error - bad hono patch type
          header: { "test-credential-id": credentialId },
          json: { method: "siwe", message, signature },
        });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "bad signature" });
        expect(verifySpy).not.toHaveBeenCalled();
      });

      it("rejects siwe message with mismatched domain", async () => {
        const owner = privateKeyToAccount(padHex("0xc0d9"));
        const credentialId = owner.address;
        const account = checksumAddress(padHex("0xbbc9", { size: 20 }));
        await database.insert(credentials).values({
          id: credentialId,
          publicKey: new Uint8Array(hexToBytes(credentialId)),
          account,
          factory: exaAccountFactoryAddress,
          pandaId: "siwe-bad-domain-panda",
        });
        await database
          .insert(cards)
          .values({ id: "siwe-bad-domain-card", credentialId, tenant: "OP", lastFour: "6060" });
        const verifySpy = vi.spyOn(panda, "verify").mockResolvedValueOnce({});
        const message = createSiweMessage({
          domain: "evil.example",
          address: credentialId,
          statement: `I authorize the account ${account} to be linked with the card ending in 6060 for my user (siwe-bad-domain-panda)`,
          uri: `https://${domain}`,
          version: "1",
          chainId: chain.id,
          nonce: "Db2ItfTPLuZ2dV0ZQ",
        });
        const signature = await owner.signMessage({ message });

        const response = await appClient.index.$patch({
          // @ts-expect-error - bad hono patch type
          header: { "test-credential-id": credentialId },
          json: { method: "siwe", message, signature },
        });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "bad signature" });
        expect(verifySpy).not.toHaveBeenCalled();
      });

      it("rejects siwe signature from a different signer", async () => {
        const owner = privateKeyToAccount(padHex("0xc0d4"));
        const attacker = privateKeyToAccount(padHex("0xbad1"));
        const credentialId = owner.address;
        const account = checksumAddress(padHex("0xbbc5", { size: 20 }));
        await database.insert(credentials).values({
          id: credentialId,
          publicKey: new Uint8Array(hexToBytes(credentialId)),
          account,
          factory: exaAccountFactoryAddress,
          pandaId: "siwe-bad-signer-panda",
        });
        await database
          .insert(cards)
          .values({ id: "siwe-bad-signer-card", credentialId, tenant: "OP", lastFour: "3030" });
        const verifySpy = vi.spyOn(panda, "verify").mockResolvedValue({});
        const message = createSiweMessage({
          domain,
          address: credentialId,
          statement: `I authorize the account ${account} to be linked with the card ending in 3030 for my user (siwe-bad-signer-panda)`,
          uri: `https://${domain}`,
          version: "1",
          chainId: chain.id,
          nonce: "Db2ItfTPLuZ2dV0ZQ",
        });
        const signature = await attacker.signMessage({ message });

        const response = await appClient.index.$patch({
          // @ts-expect-error - bad hono patch type
          header: { "test-credential-id": credentialId },
          json: { method: "siwe", message, signature },
        });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "bad signature" });
        expect(verifySpy).not.toHaveBeenCalled();
      });

      it("returns 403 on verify when credential has no panda id", async () => {
        const owner = privateKeyToAccount(padHex("0xc0d5"));
        const credentialId = owner.address;
        const account = checksumAddress(padHex("0xbbc2", { size: 20 }));
        await database.insert(credentials).values({
          id: credentialId,
          publicKey: new Uint8Array(hexToBytes(credentialId)),
          account,
          factory: exaAccountFactoryAddress,
        });
        await database
          .insert(cards)
          .values({ id: "siwe-verify-no-panda-card", credentialId, tenant: "OP", lastFour: "1010" });
        const verifySpy = vi.spyOn(panda, "verify").mockResolvedValue({});
        const message = createSiweMessage({
          domain,
          address: credentialId,
          statement: `I authorize the account ${account} to be linked with the card ending in 1010 for my user (none)`,
          uri: `https://${domain}`,
          version: "1",
          chainId: chain.id,
          nonce: "Db2ItfTPLuZ2dV0ZQ",
        });
        const signature = await owner.signMessage({ message });

        const response = await appClient.index.$patch({
          // @ts-expect-error - bad hono patch type
          header: { "test-credential-id": credentialId },
          json: { method: "siwe", message, signature },
        });

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toStrictEqual({ code: "no panda" });
        expect(verifySpy).not.toHaveBeenCalled();
      });

      it("returns 400 bad signature when panda rejects siwe verify with 401", async () => {
        const owner = privateKeyToAccount(padHex("0xc0d6"));
        const credentialId = owner.address;
        const account = checksumAddress(padHex("0xbbc6", { size: 20 }));
        await database.insert(credentials).values({
          id: credentialId,
          publicKey: new Uint8Array(hexToBytes(credentialId)),
          account,
          factory: exaAccountFactoryAddress,
          pandaId: "siwe-panda-401-panda",
        });
        await database
          .insert(cards)
          .values({ id: "siwe-panda-401-card", credentialId, tenant: "OP", lastFour: "4040" });
        const verifySpy = vi
          .spyOn(panda, "verify")
          .mockRejectedValueOnce(new ServiceError("Panda", 401, "invalid signature"));
        const message = createSiweMessage({
          domain,
          address: credentialId,
          statement: `I authorize the account ${account} to be linked with the card ending in 4040 for my user (siwe-panda-401-panda)`,
          uri: `https://${domain}`,
          version: "1",
          chainId: chain.id,
          nonce: "Db2ItfTPLuZ2dV0ZQ",
        });
        const signature = await owner.signMessage({ message });

        const response = await appClient.index.$patch({
          // @ts-expect-error - bad hono patch type
          header: { "test-credential-id": credentialId },
          json: { method: "siwe", message, signature },
        });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "bad signature" });
        expect(verifySpy).toHaveBeenCalledWith("siwe-panda-401-panda", { message, signature, authType: "siwe" });
      });

      it("propagates non-401 panda errors from siwe verify", async () => {
        const owner = privateKeyToAccount(padHex("0xc0d7"));
        const credentialId = owner.address;
        const account = checksumAddress(padHex("0xbbc7", { size: 20 }));
        await database.insert(credentials).values({
          id: credentialId,
          publicKey: new Uint8Array(hexToBytes(credentialId)),
          account,
          factory: exaAccountFactoryAddress,
          pandaId: "siwe-panda-503-panda",
        });
        await database
          .insert(cards)
          .values({ id: "siwe-panda-503-card", credentialId, tenant: "OP", lastFour: "5050" });
        const verifySpy = vi
          .spyOn(panda, "verify")
          .mockRejectedValueOnce(new ServiceError("Panda", 503, "service unavailable"));
        const message = createSiweMessage({
          domain,
          address: credentialId,
          statement: `I authorize the account ${account} to be linked with the card ending in 5050 for my user (siwe-panda-503-panda)`,
          uri: `https://${domain}`,
          version: "1",
          chainId: chain.id,
          nonce: "Db2ItfTPLuZ2dV0ZQ",
        });
        const signature = await owner.signMessage({ message });

        const response = await appClient.index.$patch({
          // @ts-expect-error - bad hono patch type
          header: { "test-credential-id": credentialId },
          json: { method: "siwe", message, signature },
        });

        expect(response.status).toBe(500);
        expect(verifySpy).toHaveBeenCalledWith("siwe-panda-503-panda", { message, signature, authType: "siwe" });
      });
    });

    describe("webauthn", () => {
      const assertion = {
        id: "I8d7DPRtg1GZ83as5R9LWw",
        rawId: "I8d7DPRtg1GZ83as5R9LWw",
        response: {
          clientDataJSON: "eyJ0eXBlIjoid2ViYXV0aG4uZ2V0In0", // cspell:ignore eyJ0eXBlIjoid2ViYXV0aG4uZ2V0In0
          authenticatorData: "5d85uxU17437HNUygAfwlrv58UORvl7p-OfSMVnQe64dAAAAAA", // cspell:ignore 5d85uxU17437HNUygAfwlrv58UORvl7p-OfSMVnQe64dAAAAAA
          signature: "MEYCIQD2d5ovtuEXMvfRdJa4JiotIYLnCCR3oEWQRX0xggyfwA",
          userHandle: "cv99bMRjY0w-G2076bDKKTbxiLDpv6_iI19xJRifYzM",
        },
        clientExtensionResults: {},
        type: "public-key" as const,
      };

      it("returns the statement as the challenge", async () => {
        const credentialId = "webauthn-challenge-ok";
        const account = padHex("0xbbd1", { size: 20 });
        await database.insert(credentials).values({
          id: credentialId,
          publicKey: new Uint8Array([1, 2, 3]),
          account,
          factory: exaAccountFactoryAddress,
          pandaId: "webauthn-challenge-panda",
        });
        await database
          .insert(cards)
          .values({ id: "543c1771-beae-4f26-b662-44ea48b40e02", credentialId, tenant: "OP", lastFour: "3377" });
        const nonceSpy = vi.spyOn(panda, "getNonce").mockResolvedValue({ nonce: "unreachable" });
        vi.spyOn(panda, "getCard").mockResolvedValueOnce({ ...cardTemplate, last4: "3377" });
        vi.spyOn(panda, "getUser").mockResolvedValueOnce(userTemplate);

        const response = await appClient.index.$get(
          { header: {}, query: { scope: "webauthn" } },
          { headers: { "test-credential-id": credentialId } },
        );

        const expectedStatement = `I authorize the account ${checksumAddress(account)} to be linked with the card ending in 3377 for my user (webauthn-challenge-panda)`;
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          cardId: "543c1771-beae-4f26-b662-44ea48b40e02",
          displayName: `${userTemplate.firstName} ${userTemplate.lastName}`,
          expirationMonth: cardTemplate.expirationMonth,
          expirationYear: cardTemplate.expirationYear,
          lastFour: "3377",
          mode: 0,
          provider: "panda",
          status: "ACTIVE",
          limit: cardTemplate.limit,
          productId: PLATINUM_PRODUCT_ID,
          challenge: expectedStatement,
        });
        expect(nonceSpy).not.toHaveBeenCalled();
      });

      it("returns 403 on challenge when credential has no panda id", async () => {
        const credentialId = "webauthn-challenge-no-panda";
        await database.insert(credentials).values({
          id: credentialId,
          publicKey: new Uint8Array([1, 2, 3]),
          account: padHex("0xbbd2", { size: 20 }),
          factory: exaAccountFactoryAddress,
        });
        await database
          .insert(cards)
          .values({ id: "webauthn-challenge-no-panda-card", credentialId, tenant: "OP", lastFour: "4488" });

        const response = await appClient.index.$get(
          { header: {}, query: { scope: "webauthn" } },
          { headers: { "test-credential-id": credentialId } },
        );

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toStrictEqual({ code: "no panda" });
      });

      it("verifies the webauthn assertion", async () => {
        const credentialId = "webauthn-verify-ok";
        const account = padHex("0xbbe1", { size: 20 });
        const factory = exaAccountFactoryAddress;
        await database.insert(credentials).values({
          id: credentialId,
          publicKey: new Uint8Array([1, 2, 3]),
          account,
          factory,
          pandaId: "webauthn-verify-panda",
          transports: ["internal"],
        });
        await database
          .insert(cards)
          .values({ id: "webauthn-verify-card", credentialId, tenant: "OP", lastFour: "3377" });
        const verifySpy = vi.spyOn(panda, "verify").mockResolvedValueOnce({});
        const statement = `I authorize the account ${checksumAddress(account)} to be linked with the card ending in 3377 for my user (webauthn-verify-panda)`;

        const response = await appClient.index.$patch({
          // @ts-expect-error - bad hono patch type
          header: { "test-credential-id": credentialId },
          json: { method: "webauthn", assertion },
        });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ verification: "OK" });
        expect(verifySpy).toHaveBeenCalledWith("webauthn-verify-panda", {
          authType: "webauthn",
          credential: {
            publicKey: { type: "Buffer", data: [1, 2, 3] },
            transports: ["internal"],
          },
          assertion,
          factory,
          salt: zeroAddress,
          statement,
        });
      });

      it("forwards null transports verbatim", async () => {
        const credentialId = "webauthn-verify-null-transports";
        const account = padHex("0xbbe3", { size: 20 });
        const factory = exaAccountFactoryAddress;
        await database.insert(credentials).values({
          id: credentialId,
          publicKey: new Uint8Array([9, 8, 7]),
          account,
          factory,
          pandaId: "webauthn-null-panda",
        });
        await database.insert(cards).values({ id: "webauthn-null-card", credentialId, tenant: "OP", lastFour: "2020" });
        const verifySpy = vi.spyOn(panda, "verify").mockResolvedValueOnce({});
        const statement = `I authorize the account ${checksumAddress(account)} to be linked with the card ending in 2020 for my user (webauthn-null-panda)`;

        const response = await appClient.index.$patch({
          // @ts-expect-error - bad hono patch type
          header: { "test-credential-id": credentialId },
          json: { method: "webauthn", assertion },
        });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ verification: "OK" });
        expect(verifySpy).toHaveBeenCalledWith("webauthn-null-panda", {
          authType: "webauthn",
          credential: { publicKey: { type: "Buffer", data: [9, 8, 7] }, transports: null },
          assertion,
          factory,
          salt: zeroAddress,
          statement,
        });
      });

      it("returns 403 on verify when credential has no panda id", async () => {
        const credentialId = "webauthn-verify-no-panda";
        await database.insert(credentials).values({
          id: credentialId,
          publicKey: new Uint8Array([1]),
          account: padHex("0xbbe2", { size: 20 }),
          factory: exaAccountFactoryAddress,
        });
        await database
          .insert(cards)
          .values({ id: "webauthn-verify-no-panda-card", credentialId, tenant: "OP", lastFour: "3030" });
        const verifySpy = vi.spyOn(panda, "verify").mockResolvedValue({});

        const response = await appClient.index.$patch({
          // @ts-expect-error - bad hono patch type
          header: { "test-credential-id": credentialId },
          json: { method: "webauthn", assertion },
        });

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toStrictEqual({ code: "no panda" });
        expect(verifySpy).not.toHaveBeenCalled();
      });

      it("returns 400 bad signature when panda rejects webauthn verify with 401", async () => {
        const credentialId = "webauthn-panda-401";
        const account = padHex("0xbbe4", { size: 20 });
        const factory = exaAccountFactoryAddress;
        await database.insert(credentials).values({
          id: credentialId,
          publicKey: new Uint8Array([1, 2, 3]),
          account,
          factory,
          pandaId: "webauthn-panda-401-panda",
          transports: ["internal"],
        });
        await database
          .insert(cards)
          .values({ id: "webauthn-panda-401-card", credentialId, tenant: "OP", lastFour: "4141" });
        const verifySpy = vi
          .spyOn(panda, "verify")
          .mockRejectedValueOnce(new ServiceError("Panda", 401, "invalid signature"));

        const response = await appClient.index.$patch({
          // @ts-expect-error - bad hono patch type
          header: { "test-credential-id": credentialId },
          json: { method: "webauthn", assertion },
        });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "bad signature" });
        expect(verifySpy).toHaveBeenCalledWith("webauthn-panda-401-panda", {
          authType: "webauthn",
          credential: { publicKey: { type: "Buffer", data: [1, 2, 3] }, transports: ["internal"] },
          assertion,
          factory,
          salt: zeroAddress,
          statement: `I authorize the account ${checksumAddress(account)} to be linked with the card ending in 4141 for my user (webauthn-panda-401-panda)`,
        });
      });

      it("propagates non-401 panda errors from webauthn verify", async () => {
        const credentialId = "webauthn-panda-503";
        const account = padHex("0xbbe5", { size: 20 });
        const factory = exaAccountFactoryAddress;
        await database.insert(credentials).values({
          id: credentialId,
          publicKey: new Uint8Array([4, 5, 6]),
          account,
          factory,
          pandaId: "webauthn-panda-503-panda",
          transports: ["internal"],
        });
        await database
          .insert(cards)
          .values({ id: "webauthn-panda-503-card", credentialId, tenant: "OP", lastFour: "5151" });
        const verifySpy = vi
          .spyOn(panda, "verify")
          .mockRejectedValueOnce(new ServiceError("Panda", 503, "service unavailable"));

        const response = await appClient.index.$patch({
          // @ts-expect-error - bad hono patch type
          header: { "test-credential-id": credentialId },
          json: { method: "webauthn", assertion },
        });

        expect(response.status).toBe(500);
        expect(verifySpy).toHaveBeenCalledWith("webauthn-panda-503-panda", {
          authType: "webauthn",
          credential: { publicKey: { type: "Buffer", data: [4, 5, 6] }, transports: ["internal"] },
          assertion,
          factory,
          salt: zeroAddress,
          statement: `I authorize the account ${checksumAddress(account)} to be linked with the card ending in 5151 for my user (webauthn-panda-503-panda)`,
        });
      });
    });

    it("rejects combined siwe and webauthn scope", async () => {
      const credentialId = privateKeyToAddress(padHex("0xc0de"));
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account: padHex("0xbbf1", { size: 20 }),
        factory: exaAccountFactoryAddress,
        pandaId: "combined-scope-panda",
      });
      await database.insert(cards).values({ id: "combined-scope-card", credentialId, tenant: "OP", lastFour: "5050" });
      const nonceSpy = vi.spyOn(panda, "getNonce").mockResolvedValue({ nonce: "unreachable" });

      const response = await appClient.index.$get(
        { header: {}, query: { scope: ["siwe", "webauthn"] } },
        { headers: { "test-credential-id": credentialId } },
      );

      expect(response.status).toBe(400);
      expect(nonceSpy).not.toHaveBeenCalled();
    });
  });

  describe("card limit sync", () => {
    it("passes persona card limit to createCard", async () => {
      const credentialId = "limit-sync-test";
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account: padHex("0xaaa1", { size: 20 }),
        factory: exaAccountFactoryAddress,
        pandaId: "limit-sync-panda",
      });

      vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({
        id: "limit-sync-panda",
        applicationStatus: "approved",
      });
      const createCardSpy = vi
        .spyOn(panda, "createCard")
        .mockResolvedValueOnce({ ...cardTemplate, id: "543c1771-beae-4f26-b662-44ea48b40e10", last4: "1111" });
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
        id: "acc_limit",
        type: "account",
        attributes: { fields: { card_limit_usd: { value: 20_000 } } },
      });

      const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

      expect(response.status).toBe(200);
      expect(createCardSpy).toHaveBeenCalledWith(
        "limit-sync-panda",
        SIGNATURE_PRODUCT_ID,
        2_000_000,
        undefined,
        null,
        undefined,
        undefined,
      );
    });

    it.each([
      { name: "with country", country: "EG", expected: "Mohamed El-Masry" }, // cspell:ignore Masry
      { name: "without country", country: null, expected: "Mohammed Al-Masri" }, // cspell:ignore Masri
    ])("passes persona name to createCard $name", async ({ name, country, expected }) => {
      const credentialId = `card-name-${name.replaceAll(" ", "-")}`;
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account: padHex(country ? "0xaab1" : "0xaab2", { size: 20 }),
        factory: exaAccountFactoryAddress,
        pandaId: credentialId,
      });

      vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({
        id: credentialId,
        applicationStatus: "approved",
      });
      const cardId = crypto.randomUUID();
      const createCardSpy = vi
        .spyOn(panda, "createCard")
        .mockResolvedValueOnce({ ...cardTemplate, id: cardId, last4: "2222" });
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
        id: "acc_name",
        type: "account",
        attributes: {
          "country-code": country,
          "name-first": "محمد", // cspell:ignore محمد
          "name-last": "المصري", // cspell:ignore المصري
          fields: { card_limit_usd: { value: null } },
        },
      });

      const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        status: "ACTIVE",
        lastFour: "2222",
        cardId,
        productId: SIGNATURE_PRODUCT_ID,
      });
      await expect(
        database.query.cards.findFirst({ columns: { id: true }, where: eq(cards.credentialId, credentialId) }),
      ).resolves.toStrictEqual({ id: cardId });
      expect(createCardSpy.mock.calls).toStrictEqual([
        [credentialId, SIGNATURE_PRODUCT_ID, undefined, undefined, null, expected, undefined],
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      { name: "prefers the latin name from the document", document: true, expected: "MOHAMED ELMASRY" }, // cspell:ignore ELMASRY
      {
        name: "romanizes with the issuing country when the document fails",
        document: false,
        expected: "Mohamed El-Masry",
      },
    ])("$name", async ({ name, document, expected }) => {
      const credentialId = `card-document-${String(document)}`;
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account: padHex(document ? "0xaab6" : "0xaab7", { size: 20 }),
        factory: exaAccountFactoryAddress,
        pandaId: credentialId,
      });
      vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({
        id: credentialId,
        applicationStatus: "approved",
      });
      const cardId = crypto.randomUUID();
      const createCardSpy = vi
        .spyOn(panda, "createCard")
        .mockResolvedValueOnce({ ...cardTemplate, id: cardId, last4: "3333" });
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
        id: "acc_document",
        type: "account",
        attributes: {
          "country-code": "SA",
          "name-first": "محمد",
          "name-last": "المصري",
          fields: {
            card_limit_usd: { value: null },
            documents: {
              value: [
                {
                  value: {
                    id_class: { value: "pp" },
                    id_document_id: { value: "doc_old" },
                    id_issuing_country: { value: "SA" },
                  },
                },
                {
                  value: {
                    id_class: { value: "pp" },
                    id_document_id: { value: "doc_new" },
                    id_issuing_country: { value: "EG" },
                  },
                },
                {
                  value: {
                    id_class: { value: "wp" },
                    id_document_id: { value: "doc_permit" },
                    id_issuing_country: { value: "SA" },
                  },
                },
              ],
            },
          },
        },
      });
      const getDocumentSpy = vi.spyOn(persona, "getDocument");
      if (document) {
        getDocumentSpy.mockResolvedValueOnce({
          id: "doc_new",
          attributes: {
            "back-photo": null,
            "front-photo": null,
            "selfie-photo": null,
            "id-class": "pp",
            "name-first": "MOHAMED",
            "name-last": "ELMASRY",
          },
        });
      } else {
        getDocumentSpy.mockRejectedValueOnce(new Error(name));
      }

      const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        status: "ACTIVE",
        lastFour: "3333",
        cardId,
        productId: SIGNATURE_PRODUCT_ID,
      });
      await expect(
        database.query.cards.findFirst({ columns: { id: true }, where: eq(cards.credentialId, credentialId) }),
      ).resolves.toStrictEqual({ id: cardId });
      expect(getDocumentSpy).toHaveBeenCalledExactlyOnceWith("doc_new");
      expect(createCardSpy.mock.calls).toStrictEqual([
        [credentialId, SIGNATURE_PRODUCT_ID, undefined, undefined, null, expected, undefined],
      ]);
      expect(vi.mocked(captureException).mock.calls).toStrictEqual(
        document ? [] : [[new Error(name), { level: "warning", contexts: { details: { credentialId } } }]],
      );
    });

    it.each([
      {
        part: "surname",
        account: "0xaabb",
        first: "Omar",
        last: "المصري",
        document: { first: "OMAR", last: "ELMASRY" },
        displayName: "Omar ELMASRY",
      },
      {
        part: "first name",
        account: "0xaabc",
        first: "محمد",
        last: "Silva",
        document: { first: "MOHAMED", last: "SILVA" },
        displayName: "MOHAMED Silva",
      },
    ] as const)(
      "fetches the document for a non-latin $part alone",
      async ({ part, account, first, last, document, displayName }) => {
        const credentialId = `card-document-${part.replace(" ", "-")}`;
        await database.insert(credentials).values({
          id: credentialId,
          publicKey: new Uint8Array(),
          account: padHex(account, { size: 20 }),
          factory: exaAccountFactoryAddress,
          pandaId: credentialId,
        });
        vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({
          id: credentialId,
          applicationStatus: "approved",
        });
        const cardId = crypto.randomUUID();
        const createCardSpy = vi
          .spyOn(panda, "createCard")
          .mockResolvedValueOnce({ ...cardTemplate, id: cardId, last4: "4444" });
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
          id: "acc_part",
          type: "account",
          attributes: {
            "country-code": "SA",
            "name-first": first,
            "name-last": last,
            fields: {
              card_limit_usd: { value: null },
              documents: {
                value: [
                  {
                    value: {
                      id_class: { value: "pp" },
                      id_document_id: { value: "doc_part" },
                      id_issuing_country: { value: "EG" },
                    },
                  },
                ],
              },
            },
          },
        });
        const getDocumentSpy = vi.spyOn(persona, "getDocument").mockResolvedValueOnce({
          id: "doc_part",
          attributes: {
            "back-photo": null,
            "front-photo": null,
            "selfie-photo": null,
            "id-class": "pp",
            "name-first": document.first,
            "name-last": document.last,
          },
        });

        const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          status: "ACTIVE",
          lastFour: "4444",
          cardId,
          productId: SIGNATURE_PRODUCT_ID,
        });
        await expect(
          database.query.cards.findFirst({ columns: { id: true }, where: eq(cards.credentialId, credentialId) }),
        ).resolves.toStrictEqual({ id: cardId });
        expect(getDocumentSpy).toHaveBeenCalledExactlyOnceWith("doc_part");
        expect(createCardSpy.mock.calls).toStrictEqual([
          [credentialId, SIGNATURE_PRODUCT_ID, undefined, undefined, null, displayName, undefined],
        ]);
        expect(vi.mocked(captureException).mock.calls).toStrictEqual([]);
      },
    );

    it("skips the document and display name for a latin name", async () => {
      const credentialId = "card-document-latin";
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account: padHex("0xaab8", { size: 20 }),
        factory: exaAccountFactoryAddress,
        pandaId: credentialId,
      });
      vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({
        id: credentialId,
        applicationStatus: "approved",
      });
      const cardId = crypto.randomUUID();
      const createCardSpy = vi
        .spyOn(panda, "createCard")
        .mockResolvedValueOnce({ ...cardTemplate, id: cardId, last4: "4444" });
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
        id: "acc_latin",
        type: "account",
        attributes: {
          "country-code": "US",
          "name-first": "John",
          "name-last": "Doe",
          fields: {
            card_limit_usd: { value: null },
            documents: {
              value: [
                {
                  value: {
                    id_class: { value: "pp" },
                    id_document_id: { value: "doc" },
                    id_issuing_country: { value: "US" },
                  },
                },
              ],
            },
          },
        },
      });
      const getDocumentSpy = vi.spyOn(persona, "getDocument");

      const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        status: "ACTIVE",
        lastFour: "4444",
        cardId,
        productId: SIGNATURE_PRODUCT_ID,
      });
      await expect(
        database.query.cards.findFirst({ columns: { id: true }, where: eq(cards.credentialId, credentialId) }),
      ).resolves.toStrictEqual({ id: cardId });
      expect(getDocumentSpy).not.toHaveBeenCalled();
      expect(createCardSpy.mock.calls).toStrictEqual([
        [credentialId, SIGNATURE_PRODUCT_ID, undefined, undefined, null, undefined, undefined],
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      { name: "normalizes", first: "Jose\u0301", account: "0xaab9", displayName: "Jos\u00E9 Silva" },
      { name: "folds", first: "Şükrü", account: "0xaaba", displayName: "Sükrü Silva" }, // cspell:ignore Şükrü Sükrü
    ] as const)("skips the document for a name that $name to latin", async ({ name, first, account, displayName }) => {
      const credentialId = `card-document-${name}`;
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account: padHex(account, { size: 20 }),
        factory: exaAccountFactoryAddress,
        pandaId: credentialId,
      });
      vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({
        id: credentialId,
        applicationStatus: "approved",
      });
      const cardId = crypto.randomUUID();
      const createCardSpy = vi
        .spyOn(panda, "createCard")
        .mockResolvedValueOnce({ ...cardTemplate, id: cardId, last4: "4445" });
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
        id: "acc_normalized",
        type: "account",
        attributes: {
          "country-code": "US",
          "name-first": first,
          "name-last": "Silva",
          fields: {
            card_limit_usd: { value: null },
            documents: {
              value: [
                {
                  value: {
                    id_class: { value: "pp" },
                    id_document_id: { value: "doc" },
                    id_issuing_country: { value: "US" },
                  },
                },
              ],
            },
          },
        },
      });
      const getDocumentSpy = vi.spyOn(persona, "getDocument");

      const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        status: "ACTIVE",
        lastFour: "4445",
        cardId,
        productId: SIGNATURE_PRODUCT_ID,
      });
      await expect(
        database.query.cards.findFirst({ columns: { id: true }, where: eq(cards.credentialId, credentialId) }),
      ).resolves.toStrictEqual({ id: cardId });
      expect(getDocumentSpy).not.toHaveBeenCalled();
      expect(createCardSpy.mock.calls).toStrictEqual([
        [credentialId, SIGNATURE_PRODUCT_ID, undefined, undefined, null, displayName, undefined],
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      { name: "missing", last: undefined, account: "0xaab3" },
      { name: "null", last: null, account: "0xaab4" },
      { name: "empty", last: "", account: "0xaab5" },
    ] as const)("skips name override when persona last name is $name", async ({ name, last, account }) => {
      const credentialId = `card-partial-name-${name}`;
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account: padHex(account, { size: 20 }),
        factory: exaAccountFactoryAddress,
        pandaId: credentialId,
      });

      vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({
        id: credentialId,
        applicationStatus: "approved",
      });
      const cardId = crypto.randomUUID();
      const createCardSpy = vi
        .spyOn(panda, "createCard")
        .mockResolvedValueOnce({ ...cardTemplate, id: cardId, last4: "3333" });
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
        id: "acc_partial_name",
        type: "account",
        attributes: {
          "country-code": "EG",
          "name-first": "محمد", // cspell:ignore محمد
          ...(last === undefined ? {} : { "name-last": last }),
          fields: { card_limit_usd: { value: 20_000 } },
        },
      });

      const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        status: "ACTIVE",
        lastFour: "3333",
        cardId,
        productId: SIGNATURE_PRODUCT_ID,
      });
      await expect(
        database.query.cards.findFirst({ columns: { id: true }, where: eq(cards.credentialId, credentialId) }),
      ).resolves.toStrictEqual({ id: cardId });
      expect(createCardSpy.mock.calls).toStrictEqual([
        [credentialId, SIGNATURE_PRODUCT_ID, 2_000_000, undefined, null, undefined, undefined],
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("uses default limit when persona account has no card limit", async () => {
      const credentialId = "limit-null-test";
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account: padHex("0xaaa2", { size: 20 }),
        factory: exaAccountFactoryAddress,
        pandaId: "limit-null-panda",
      });

      vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({
        id: "limit-null-panda",
        applicationStatus: "approved",
      });
      const createCardSpy = vi
        .spyOn(panda, "createCard")
        .mockResolvedValueOnce({ ...cardTemplate, id: "543c1771-beae-4f26-b662-44ea48b40e11", last4: "2222" });
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
        id: "acc_no_limit",
        type: "account",
        attributes: { fields: { card_limit_usd: { value: null } } },
      });

      const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

      expect(response.status).toBe(200);
      expect(createCardSpy).toHaveBeenCalledWith(
        "limit-null-panda",
        SIGNATURE_PRODUCT_ID,
        undefined,
        undefined,
        null,
        undefined,
        undefined,
      );
    });

    it("falls back to default limit and captures when getAccount fails", async () => {
      const credentialId = "limit-fail-test";
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account: padHex("0xaaa3", { size: 20 }),
        factory: exaAccountFactoryAddress,
        pandaId: "limit-fail-panda",
      });

      vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({
        id: "limit-fail-panda",
        applicationStatus: "approved",
      });
      const createCardSpy = vi
        .spyOn(panda, "createCard")
        .mockResolvedValueOnce({ ...cardTemplate, id: "543c1771-beae-4f26-b662-44ea48b40e12", last4: "3333" });
      const error = new Error("persona api error");
      vi.spyOn(persona, "getAccount").mockRejectedValueOnce(error);

      const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

      expect(response.status).toBe(200);
      expect(createCardSpy).toHaveBeenCalledWith(
        "limit-fail-panda",
        SIGNATURE_PRODUCT_ID,
        undefined,
        undefined,
        null,
        undefined,
        undefined,
      );
      expect(captureException).toHaveBeenCalledWith(
        error,
        expect.objectContaining({
          level: "error",
          contexts: { details: { credentialId, scope: "cardLimit" } },
        }),
      );
    });
  });

  it("rejects weak PIN with appropriate error code", async () => {
    const setPIN = vi
      .spyOn(panda, "setPIN")
      .mockRejectedValueOnce(
        new ServiceError(
          "Panda",
          400,
          '{"message":"Weak PIN. Avoid repeating (1111) or sequential (1234) numbers.","error":"BadRequestError","statusCode":400}',
          "BadRequestError",
          "Weak PIN. Avoid repeating (1111) or sequential (1234) numbers.",
        ),
      );

    const response = await appClient.index.$patch({
      // @ts-expect-error - bad hono patch type
      header: { "test-credential-id": "default" },
      json: { sessionId: "sessionId", data: "data", iv: "iv" },
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toStrictEqual({ code: "weak pin" });
    expect(setPIN).toHaveBeenCalledOnce();
  });

  describe("sardine card events", () => {
    const CARD = "543c1771-beae-4f26-b662-44ea48b4e7e0";

    beforeEach(async () => {
      await database
        .insert(credentials)
        .values({
          id: "card-events",
          publicKey: new Uint8Array(),
          account: padHex("0x4e7e", { size: 20 }),
          factory: exaAccountFactoryAddress,
          pandaId: "card-events",
        })
        .onConflictDoNothing();
      await database
        .insert(cards)
        .values({ id: CARD, credentialId: "card-events", tenant: "OP", lastFour: "4444" })
        .onConflictDoUpdate({ target: cards.id, set: { status: "ACTIVE" } });
      await redis.set(loginSession("card-events"), "login-session");
    });

    afterEach(() => redis.del(loginSession("card-events")));

    it("reports card details and wallet provisioning with the login session", async () => {
      vi.spyOn(panda, "getSecrets").mockResolvedValueOnce(panTemplate);
      vi.spyOn(panda, "getPIN").mockResolvedValueOnce(pinTemplate);
      vi.spyOn(panda, "getCard").mockResolvedValueOnce(cardTemplate);
      vi.spyOn(panda, "getUser").mockResolvedValueOnce(userTemplate);
      vi.spyOn(panda, "getProcessorDetails").mockResolvedValueOnce({ processorCardId: "proc", timeBasedSecret: "s" });

      const response = await appClient.index.$get(
        { header: { sessionid: "fakeSession" }, query: { scope: "provisioning" } },
        {
          headers: { "test-credential-id": "card-events", "client-ip": "203.0.113.7", "user-agent": "Exa/1.0" },
        },
      );

      expect(response.status).toBe(200);
      await vi.waitFor(() => expect(sardine.customer).toHaveBeenCalledTimes(2));
      expect(sardine.customer.mock.calls.map(([call]) => call)).toStrictEqual([
        {
          flow: { name: "card.details", type: "other" },
          sessionKey: "login-session",
          customer: { id: "card-events", type: "customer" },
          device: { ip: "203.0.113.7", userAgent: "Exa/1.0" },
        },
        {
          flow: { name: "card.provisioning", type: "payment_method_link" },
          sessionKey: "login-session",
          customer: { id: "card-events", type: "customer" },
          device: { ip: "203.0.113.7", userAgent: "Exa/1.0" },
        },
      ]);
    });

    it.each([
      ["FROZEN", "card.frozen"],
      ["ACTIVE", "card.unfrozen"],
      ["DELETED", "card.deleted"],
    ] as const)("reports a %s status change", async (status, name) => {
      if (status === "ACTIVE") {
        await database.update(cards).set({ status: "FROZEN" }).where(eq(cards.id, CARD));
      }
      vi.spyOn(panda, "updateCard").mockResolvedValueOnce({ ...cardTemplate, id: CARD, status: "canceled" });

      const response = await appClient.index.$patch(
        // @ts-expect-error - bad hono patch type
        { header: { "test-credential-id": "card-events" }, json: { status } },
        { headers: { "client-ip": "not-an-ip" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ status });
      await expect(
        database.query.cards.findFirst({ columns: { status: true }, where: eq(cards.id, CARD) }),
      ).resolves.toStrictEqual({ status });
      await vi.waitFor(() =>
        expect(sardine.customer).toHaveBeenCalledExactlyOnceWith({
          flow: { name, type: "account_update" },
          sessionKey: "login-session",
          customer: { id: "card-events", type: "customer" },
        }),
      );
    });

    it("reports a pin change without a session when the session lookup fails", async () => {
      const error = new Error("redis down");
      const setPIN = vi.spyOn(panda, "setPIN").mockResolvedValueOnce({});
      vi.spyOn(redis, "get").mockRejectedValueOnce(error);

      const response = await appClient.index.$patch({
        // @ts-expect-error - bad hono patch type
        header: { "test-credential-id": "card-events" },
        json: { sessionId: "sessionId", data: "data", iv: "iv" },
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ data: "data", iv: "iv" });
      expect(setPIN).toHaveBeenCalledExactlyOnceWith(CARD, "sessionId", { data: "data", iv: "iv" });
      await vi.waitFor(() =>
        expect(sardine.customer).toHaveBeenCalledExactlyOnceWith({
          flow: { name: "card.pin", type: "account_update" },
          customer: { id: "card-events", type: "customer" },
        }),
      );
      expect(captureException).toHaveBeenCalledWith(error, { level: "error" });
    });

    it("captures sardine failures on card events", async () => {
      const error = new Error("sardine down");
      const setPIN = vi.spyOn(panda, "setPIN").mockResolvedValueOnce({});
      sardine.customer.mockRejectedValueOnce(error);

      const response = await appClient.index.$patch({
        // @ts-expect-error - bad hono patch type
        header: { "test-credential-id": "card-events" },
        json: { sessionId: "sessionId", data: "data", iv: "iv" },
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ data: "data", iv: "iv" });
      expect(setPIN).toHaveBeenCalledExactlyOnceWith(CARD, "sessionId", { data: "data", iv: "iv" });
      await vi.waitFor(() => expect(captureException).toHaveBeenCalledWith(error, { level: "error" }));
    });
  });

  describe("migration", () => {
    it("creates a panda card having a cm card with upgraded plugin", async () => {
      const cardId = "cm-not-uuid";
      const migratedCardId = "123e4567-e89b-12d3-a456-426655440003";
      await database
        .insert(cards)
        .values([{ id: cardId, credentialId: "migrate-card-upgraded-plugin", tenant: "OP", lastFour: "1234" }]);

      vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: "pandaId", applicationStatus: "approved" });
      vi.spyOn(panda, "createCard").mockResolvedValueOnce({ ...cardTemplate, id: migratedCardId });

      const response = await appClient.index.$post(
        {},
        { headers: { "test-credential-id": "migrate-card-upgraded-plugin" } },
      );

      const created = await database.query.cards.findFirst({ where: eq(cards.id, migratedCardId) });
      const deleted = await database.query.cards.findFirst({ where: eq(cards.id, cardId) });

      expect(response.status).toBe(200);
      expect(created?.status).toBe("ACTIVE");
      expect(deleted?.status).toBe("DELETED");
    });

    it("creates a panda card having a cm card with invalid uuid", async () => {
      const migratedCardId = "123e4567-e89b-12d3-a456-426655440005";
      const credentialId = "migrate-card-non-upgraded-plugin";
      await database.insert(cards).values([{ id: "not-uuid", credentialId, tenant: "OP", lastFour: "1234" }]);

      vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({ id: "pandaId", applicationStatus: "approved" });
      vi.spyOn(panda, "createCard").mockResolvedValueOnce({ ...cardTemplate, id: migratedCardId });
      const getCard = vi.spyOn(panda, "getCard");

      const response = await appClient.index.$post({}, { headers: { "test-credential-id": credentialId } });

      const created = await database.query.cards.findFirst({ where: eq(cards.id, migratedCardId) });
      const deleted = await database.query.cards.findFirst({ where: eq(cards.id, "not-uuid") });

      expect(response.status).toBe(200);
      expect(created?.status).toBe("ACTIVE");
      expect(deleted?.status).toBe("DELETED");
      expect(getCard).not.toHaveBeenCalled();
    });
  });
});

describe("wallet extension", () => {
  beforeAll(async () => {
    await database.insert(credentials).values([
      {
        id: "wallet-extension",
        publicKey: new Uint8Array(),
        account: parse(Address, "0x0000000000000000000000000000000000000456"),
        factory: parse(Address, exaAccountFactoryAddress),
        pandaId: "wallet-extension",
      },
      {
        id: "wallet-extension-empty",
        publicKey: new Uint8Array(),
        account: parse(Address, "0x0000000000000000000000000000000000000457"),
        factory: parse(Address, exaAccountFactoryAddress),
        pandaId: "wallet-extension-empty",
      },
      {
        id: "wallet-extension-no-panda",
        publicKey: new Uint8Array(),
        account: parse(Address, "0x0000000000000000000000000000000000000458"),
        factory: parse(Address, exaAccountFactoryAddress),
      },
      {
        id: "wallet-extension-frozen",
        publicKey: new Uint8Array(),
        account: parse(Address, "0x0000000000000000000000000000000000000460"),
        factory: parse(Address, exaAccountFactoryAddress),
        pandaId: "wallet-extension-frozen",
      },
      {
        id: "wallet-extension-deleted",
        publicKey: new Uint8Array(),
        account: parse(Address, "0x0000000000000000000000000000000000000461"),
        factory: parse(Address, exaAccountFactoryAddress),
        pandaId: "wallet-extension-deleted",
      },
    ]);
    await database.insert(cards).values([
      {
        id: "wallet-extension-card",
        credentialId: "wallet-extension",
        tenant: "OP",
        lastFour: "4567",
      },
      {
        id: "wallet-extension-no-panda-card",
        credentialId: "wallet-extension-no-panda",
        tenant: "OP",
        lastFour: "4568",
      },
      {
        id: "wallet-extension-frozen-card",
        credentialId: "wallet-extension-frozen",
        tenant: "OP",
        lastFour: "4570",
        status: "FROZEN",
      },
      {
        id: "wallet-extension-deleted-card",
        credentialId: "wallet-extension-deleted",
        tenant: "OP",
        lastFour: "4571",
        status: "DELETED",
      },
    ]);
  });

  afterEach(() => vi.restoreAllMocks());

  it("rejects cookie auth", async () => {
    const response = await app.request("/provisioning", {
      headers: { cookie: await serializeSigned("credential_id", "wallet-extension", authSecret) },
    });

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
  });

  it("rejects better auth", async () => {
    const session = vi.spyOn(auth.api, "getSession");
    const response = await app.request("/provisioning", {
      headers: { cookie: "__Secure-better-auth.session_token=session" },
    });

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
    expect(session).not.toHaveBeenCalled();
  });

  it("rejects missing authorization", async () => {
    const getProcessorDetails = vi.spyOn(panda, "getProcessorDetails");
    const response = await app.request("/provisioning");

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
    expect(getProcessorDetails).not.toHaveBeenCalled();
  });

  it("rejects bearer auth with credential cookie", async () => {
    const response = await app.request("/provisioning", {
      headers: {
        authorization: await bearer(),
        cookie: await serializeSigned("credential_id", "wallet-extension", authSecret),
      },
    });

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
  });

  it("rejects bearer auth with sessionid", async () => {
    const response = await app.request("/provisioning", {
      headers: {
        authorization: await bearer(),
        sessionid: "session",
      },
    });

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
  });

  it.each([
    ["malformed", "Bearer nope"],
    ["wrong scheme", "Basic nope"],
    ["missing token", "Bearer"],
  ])("rejects %s authorization", async (_, authorization) => {
    const getProcessorDetails = vi.spyOn(panda, "getProcessorDetails");
    const response = await app.request("/provisioning", { headers: { authorization } });

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
    expect(getProcessorDetails).not.toHaveBeenCalled();
  });

  it.each([
    { name: "expired", expires: Date.now() - 1000 },
    { name: "wrong algorithm", algorithm: "HS384" },
    { name: "wrong audience", audience: "other" },
    { name: "wrong issuer", issuer: "other" },
    { name: "wrong scope", payload: { scope: "other" } },
  ])(
    "rejects $name token",
    async ({
      algorithm = "HS256",
      audience = "wallet-extension",
      expires = Date.now() + 60_000,
      issuer = "exa-server",
      payload = {},
    }) => {
      const getProcessorDetails = vi.spyOn(panda, "getProcessorDetails");
      const response = await app.request("/provisioning", {
        headers: {
          authorization: `Bearer ${await new SignJWT({
            credentialId: "wallet-extension",
            scope: "card:provisioning",
            ...payload,
          })
            .setProtectedHeader({ alg: algorithm })
            .setAudience(audience)
            .setIssuer(issuer)
            .setIssuedAt()
            .setExpirationTime(Math.floor(expires / 1000))
            .sign(walletExtensionKey)}`,
        },
      });

      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
      expect(getProcessorDetails).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(Error), { level: "warning" });
    },
  );

  it("rejects bearer auth with extra authorization segments", async () => {
    const getProcessorDetails = vi.spyOn(panda, "getProcessorDetails");
    const response = await app.request("/provisioning", {
      headers: { authorization: `${await bearer()} extra` },
    });

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
    expect(getProcessorDetails).not.toHaveBeenCalled();
  });

  it("returns bearer card secret", async () => {
    vi.spyOn(panda, "getCard").mockResolvedValueOnce({
      ...cardTemplate,
      expirationMonth: "1",
      expirationYear: "2030",
      id: "wallet-extension-card",
      last4: "4567",
      limit: { amount: 100, frequency: "per24HourPeriod" },
      userId: "wallet-extension",
    });
    const getUser = vi.spyOn(panda, "getUser");
    vi.spyOn(panda, "getProcessorDetails").mockResolvedValueOnce({
      processorCardId: "proc-wallet-extension",
      timeBasedSecret: "secret-wallet-extension",
    });
    vi.spyOn(panda, "getPIN");
    vi.spyOn(panda, "getSecrets");

    const response = await app.request("/provisioning", {
      headers: { authorization: await bearer() },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    await expect(response.json()).resolves.toStrictEqual({
      id: "proc-wallet-extension",
      secret: "secret-wallet-extension",
    });
    expect(getUser).not.toHaveBeenCalled();
    expect(panda.getCard).toHaveBeenCalledExactlyOnceWith("wallet-extension-card");
    expect(panda.getProcessorDetails).toHaveBeenCalledExactlyOnceWith("wallet-extension-card");
    expect(panda.getPIN).not.toHaveBeenCalled();
    expect(panda.getSecrets).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(sardine.customer).toHaveBeenCalledWith({
        flow: { name: "card.provisioning", type: "payment_method_link" },
        customer: { id: "wallet-extension", type: "customer" },
      }),
    );
  });

  it("returns bearer card secret when local card is frozen", async () => {
    vi.spyOn(panda, "getCard").mockResolvedValueOnce({
      ...cardTemplate,
      id: "wallet-extension-frozen-card",
      last4: "4570",
      status: "locked",
      userId: "wallet-extension-frozen",
    });
    vi.spyOn(panda, "getProcessorDetails").mockResolvedValueOnce({
      processorCardId: "proc-wallet-extension-frozen",
      timeBasedSecret: "secret-wallet-extension-frozen",
    });
    vi.spyOn(panda, "getPIN");
    vi.spyOn(panda, "getSecrets");

    const response = await app.request("/provisioning", {
      headers: { authorization: await bearer("wallet-extension-frozen") },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    await expect(response.json()).resolves.toStrictEqual({
      id: "proc-wallet-extension-frozen",
      secret: "secret-wallet-extension-frozen",
    });
    expect(panda.getCard).toHaveBeenCalledExactlyOnceWith("wallet-extension-frozen-card");
    expect(panda.getProcessorDetails).toHaveBeenCalledExactlyOnceWith("wallet-extension-frozen-card");
    expect(panda.getPIN).not.toHaveBeenCalled();
    expect(panda.getSecrets).not.toHaveBeenCalled();
  });

  it("returns no card when provider card is stale", async () => {
    vi.spyOn(panda, "getCard").mockRejectedValueOnce(new ServiceError("Panda", 404, "card not found"));
    vi.spyOn(panda, "getProcessorDetails");

    const response = await app.request("/provisioning", {
      headers: { authorization: await bearer() },
    });

    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    await expect(response.json()).resolves.toStrictEqual({ code: "no card" });
    expect(panda.getCard).toHaveBeenCalledExactlyOnceWith("wallet-extension-card");
    expect(panda.getProcessorDetails).not.toHaveBeenCalled();
  });

  it.each([
    [404, "no card"],
    [403, "no panda"],
  ])("returns %s when processor details fail with %s", async (status, code) => {
    vi.spyOn(panda, "getCard").mockResolvedValueOnce({
      ...cardTemplate,
      id: "wallet-extension-card",
      userId: "wallet-extension",
    });
    vi.spyOn(panda, "getProcessorDetails").mockRejectedValueOnce(new ServiceError("Panda", status, code));

    const response = await app.request("/provisioning", {
      headers: { authorization: await bearer() },
    });

    expect(response.status).toBe(status);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    await expect(response.json()).resolves.toStrictEqual({ code });
    expect(panda.getProcessorDetails).toHaveBeenCalledExactlyOnceWith("wallet-extension-card");
  });

  it("rejects bearer card secret when credential is missing", async () => {
    const getProcessorDetails = vi.spyOn(panda, "getProcessorDetails");
    const response = await app.request("/provisioning", {
      headers: { authorization: await bearer("missing-wallet-extension") },
    });

    expect(response.status).toBe(401);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
    expect(getProcessorDetails).not.toHaveBeenCalled();
  });

  it("rejects bearer card secret when card is missing", async () => {
    const getProcessorDetails = vi.spyOn(panda, "getProcessorDetails");
    const response = await app.request("/provisioning", {
      headers: { authorization: await bearer("wallet-extension-empty") },
    });

    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    await expect(response.json()).resolves.toStrictEqual({ code: "no card" });
    expect(getProcessorDetails).not.toHaveBeenCalled();
  });

  it.each(tenants)("rejects bearer card secret when the card belongs to $other tenant", async ({ isBase, other }) => {
    mocks.isBase.mockReturnValue(isBase);
    const credentialId = `wallet-extension-${other}`;
    await database.insert(credentials).values({
      id: credentialId,
      publicKey: new Uint8Array(),
      account: padHex(isBase ? "0x4159" : "0x4059", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: credentialId,
    });
    await database.insert(cards).values({ id: `${credentialId}-card`, credentialId, tenant: other, lastFour: "4572" });
    const getCard = vi.spyOn(panda, "getCard");
    const getProcessorDetails = vi.spyOn(panda, "getProcessorDetails");
    const response = await app.request("/provisioning", { headers: { authorization: await bearer(credentialId) } });

    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    await expect(response.json()).resolves.toStrictEqual({ code: "no card" });
    expect(getCard).not.toHaveBeenCalled();
    expect(getProcessorDetails).not.toHaveBeenCalled();
  });

  it("rejects bearer card secret when local card is deleted", async () => {
    const getCard = vi.spyOn(panda, "getCard");
    const getProcessorDetails = vi.spyOn(panda, "getProcessorDetails");
    const response = await app.request("/provisioning", {
      headers: { authorization: await bearer("wallet-extension-deleted") },
    });

    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    await expect(response.json()).resolves.toStrictEqual({ code: "no card" });
    expect(getCard).not.toHaveBeenCalled();
    expect(getProcessorDetails).not.toHaveBeenCalled();
  });

  it("rejects bearer card secret when credential has no panda user", async () => {
    const getProcessorDetails = vi.spyOn(panda, "getProcessorDetails");
    const response = await app.request("/provisioning", {
      headers: { authorization: await bearer("wallet-extension-no-panda") },
    });

    expect(response.status).toBe(403);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    await expect(response.json()).resolves.toStrictEqual({ code: "no panda" });
    expect(getProcessorDetails).not.toHaveBeenCalled();
  });

  it("returns bearer card secret when provider card belongs to another company user", async () => {
    vi.spyOn(panda, "getCard").mockResolvedValueOnce({ ...cardTemplate, id: "wallet-extension-card", userId: "other" });
    vi.spyOn(panda, "getProcessorDetails").mockResolvedValueOnce({
      processorCardId: "proc-wallet-extension",
      timeBasedSecret: "secret-wallet-extension",
    });

    const response = await app.request("/provisioning", {
      headers: { authorization: await bearer() },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    await expect(response.json()).resolves.toStrictEqual({
      id: "proc-wallet-extension",
      secret: "secret-wallet-extension",
    });
    expect(panda.getCard).toHaveBeenCalledExactlyOnceWith("wallet-extension-card");
    expect(panda.getProcessorDetails).toHaveBeenCalledExactlyOnceWith("wallet-extension-card");
  });

  it("rejects bearer card secret when provider card is not active", async () => {
    vi.spyOn(panda, "getCard").mockResolvedValueOnce({
      ...cardTemplate,
      id: "wallet-extension-card",
      status: "canceled",
      userId: "wallet-extension",
    });
    vi.spyOn(panda, "getProcessorDetails");

    const response = await app.request("/provisioning", {
      headers: { authorization: await bearer() },
    });

    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    await expect(response.json()).resolves.toStrictEqual({ code: "no card" });
    expect(panda.getProcessorDetails).not.toHaveBeenCalled();
  });
});

const cardTemplate = {
  expirationMonth: "9",
  expirationYear: "2029",
  id: "default",
  last4: "7394",
  limit: { amount: 5000, frequency: "per24HourPeriod" },
  status: "active",
  type: "virtual",
  userId: "pandaId",
} as const;

const panTemplate = {
  encryptedCvc: { iv: "TnHuny8FHZ4lkdm1f622Dg==", data: "SRg1oMmouzr7v4FrVBURcWE9Yw==" }, // cspell:ignore TnHuny8FHZ4lkdm1f622Dg SRg1oMmouzr7v4FrVBURcWE9Yw
  encryptedPan: { iv: "xfQikHU/pxVSniCKKKyv8w==", data: "VUPy5u3xdg6fnvT/ZmrE1Lev28SVRjLTTTJEaO9X7is=" },
} as const;

const pinTemplate = {
  pin: { iv: "xfQikHU/pxVSniCKKKyv8w==", data: "VUPy5u3xdg6fnvT/ZmrE1Lev28SVRjLTTTJEaO9X7is=" },
} as const;

const userTemplate = {
  applicationReason: "test",
  applicationStatus: "approved",
  email: "email@example.com",
  firstName: "First",
  id: "default",
  isActive: true,
  lastName: "Last",
  phoneCountryCode: "AR",
  phoneNumber: "1234567890",
} as const;

const mockERC20Abi = [
  {
    type: "function",
    name: "mint",
    inputs: [{ type: "address" }, { type: "uint256" }],
    outputs: [],
    stateMutability: "nonpayable",
  },
] as const;

const holder = {
  id: "acc_123",
  type: "account" as const,
  attributes: {
    "name-first": "John",
    "name-middle": null,
    "name-last": "Doe",
    birthdate: "1990-01-01",
    "email-address": "john@example.com",
    "phone-number": "+1234567890",
    "country-code": "US",
    "address-street-1": "123 Main St",
    "address-street-2": null,
    "address-city": "New York",
    "address-subdivision": "NY",
    "address-postal-code": "10001",
    "social-security-number": null,
    fields: {
      name: {
        value: {
          first: { value: "John" },
          middle: { value: null },
          last: { value: "Doe" },
        },
      },
      address: {
        value: {
          street_1: { value: "123 Main St" },
          street_2: { value: null },
          city: { value: "New York" },
          subdivision: { value: "NY" },
          postal_code: { value: "10001" },
        },
      },
      documents: {
        value: [
          {
            value: {
              id_class: { value: "dl" },
              id_number: { value: "DOC123456" },
              id_issuing_country: { value: "US" },
              id_document_id: { value: "doc_id_123" },
            },
          },
        ],
      },
    },
  },
};

describe("base program", () => {
  const partner = "5lu2sNu0v0ZElC2m77QR3rAZBHLr8PoG"; // cspell:ignore azbh
  const partnerShipping = {
    line1: "123 Main St",
    city: "San Francisco",
    region: "CA",
    postalCode: "94105",
    countryCode: "US",
    phoneNumber: "+14155551234",
    displayName: "JOSE NUNEZ",
  };
  const assertion = {
    id: "I8d7DPRtg1GZ83as5R9LWw",
    rawId: "I8d7DPRtg1GZ83as5R9LWw",
    response: {
      clientDataJSON: "eyJ0eXBlIjoid2ViYXV0aG4uZ2V0In0",
      authenticatorData: "5d85uxU17437HNUygAfwlrv58UORvl7p-OfSMVnQe64dAAAAAA",
      signature: "MEYCIQD2d5ovtuEXMvfRdJa4JiotIYLnCCR3oEWQRX0xggyfwA",
      userHandle: "cv99bMRjY0w-G2076bDKKTbxiLDpv6_iI19xJRifYzM",
    },
    clientExtensionResults: {},
    type: "public-key" as const,
  };

  afterEach(() => vi.restoreAllMocks());

  it("serves a base card from the base program", async () => {
    const id = "6a1e3c5d-0000-4000-8000-0000000b0001";
    const account = await baseUser("base-get", 0xba_5e_01, { cardId: id });
    const homeCard = vi.spyOn(programs, "getCard");
    vi.spyOn(baseProgram, "getCard").mockResolvedValueOnce({ ...cardTemplate, id, userId: "base-get-base" });
    const getUser = vi.spyOn(baseProgram, "getUser").mockResolvedValueOnce(userTemplate);
    const getSecrets = vi.spyOn(baseProgram, "getSecrets").mockResolvedValueOnce(panTemplate);
    const getPIN = vi.spyOn(baseProgram, "getPIN").mockResolvedValueOnce(pinTemplate);

    const response = await programsClient.index.$get(
      { header: { sessionid: "fakeSession" }, query: { scope: "webauthn" } },
      { headers: { "test-credential-id": "base-get" } },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({
      ...panTemplate,
      ...pinTemplate,
      cardId: id,
      challenge: `I authorize the account ${checksumAddress(account)} to be linked with the card ending in 8642 for my user (base-get-base)`,
      displayName: "First Last",
      expirationMonth: "9",
      expirationYear: "2029",
      lastFour: "8642",
      mode: 0,
      provider: "panda",
      status: "ACTIVE",
      limit: { amount: 5000, frequency: "per24HourPeriod" },
      productId: PLATINUM_PRODUCT_ID,
    });
    expect(getUser).toHaveBeenCalledExactlyOnceWith("base-get-base");
    expect(getSecrets).toHaveBeenCalledExactlyOnceWith(id, "fakeSession");
    expect(getPIN).toHaveBeenCalledExactlyOnceWith(id, "fakeSession");
    expect(homeCard).not.toHaveBeenCalled();
  });

  it("signs the base card siwe challenge with the base program nonce", async () => {
    const id = "6a1e3c5d-0000-4000-8000-0000000b0002";
    const credentialId = privateKeyToAddress(padHex("0xba5e02"));
    await baseUser(credentialId, 0xba_5e_02, { cardId: id });
    vi.spyOn(baseProgram, "getCard").mockResolvedValueOnce({ ...cardTemplate, id, userId: `${credentialId}-base` });
    vi.spyOn(baseProgram, "getUser").mockResolvedValueOnce(userTemplate);
    const getNonce = vi.spyOn(baseProgram, "getNonce").mockResolvedValueOnce({ nonce: "basenonce" }); // cspell:ignore basenonce

    const response = await programsClient.index.$get(
      { header: {}, query: { scope: "siwe" } },
      { headers: { "test-credential-id": credentialId } },
    );
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(getNonce).toHaveBeenCalledExactlyOnceWith(`${credentialId}-base`);
    const message = parseSiweMessage("challenge" in json && typeof json.challenge === "string" ? json.challenge : "");
    expect(message.nonce).toBe("basenonce");
    expect(message.statement).toContain(`for my user (${credentialId}-base)`);
  });

  it("asks base users without a card to onboard on the home program", async () => {
    await baseUser("base-no-card", 0xba_5e_03);
    const getCard = vi.spyOn(baseProgram, "getCard");

    const response = await programsClient.index.$get(
      { header: {} },
      { headers: { "test-credential-id": "base-no-card" } },
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code: "no panda" });
    expect(getCard).not.toHaveBeenCalled();
  });

  it("issues new cards on the home program only", async () => {
    await baseUser("base-post", 0xba_5e_04, { cardId: "6a1e3c5d-0000-4000-8000-0000000b0004" });
    const createCard = vi.spyOn(baseProgram, "createCard");
    const homeCreate = vi.spyOn(programs, "createCard");

    const response = await programsClient.index.$post({}, { headers: { "test-credential-id": "base-post" } });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code: "no panda" });
    expect(createCard).not.toHaveBeenCalled();
    expect(homeCreate).not.toHaveBeenCalled();
  });

  describe("partner issuance", () => {
    const queued = createCredit(bullmq);
    const queuedPrograms = testClient(route({ ...dependencies, credit: queued, panda: programs }));
    const queuedApp = testClient(route({ ...dependencies, credit: queued }));

    afterAll(async () => {
      await queued.close();
    });

    it.each([
      {
        name: "virtual",
        seed: "0xba5e0a",
        json: {},
        productId: SIGNATURE_PRODUCT_ID,
        shipping: undefined,
        status: "ACTIVE",
      },
      {
        name: "physical",
        seed: "0xba5e0b",
        json: { shipping: partnerShipping },
        productId: PHYSICAL_SIGNATURE_PRODUCT_ID,
        shipping: partnerShipping,
        status: "FROZEN",
      },
    ] as const)(
      "issues partner $name cards on the base program",
      async ({ name, seed, json, productId, shipping, status }) => {
        const credentialId = `base-partner-${name}`;
        const id = crypto.randomUUID();
        const account = await withCollateral(seed);
        await database.insert(credentials).values({
          id: credentialId,
          publicKey: new Uint8Array(),
          account,
          factory: exaAccountFactoryAddress,
          otherPandaId: `${credentialId}-base`,
          source: partner,
        });
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
        vi.spyOn(baseProgram, "getApplicationStatus").mockResolvedValueOnce({
          id: `${credentialId}-base`,
          applicationStatus: "approved",
        });
        vi.spyOn(baseProgram, "getCards").mockResolvedValueOnce([]);
        const createCard = vi
          .spyOn(baseProgram, "createCard")
          .mockResolvedValueOnce({ ...cardTemplate, id, last4: "9090", type: shipping ? "physical" : "virtual" });
        const homeStatus = vi.spyOn(programs, "getApplicationStatus");
        const homeCreate = vi.spyOn(programs, "createCard");
        const add = vi.spyOn(Queue.prototype, "add");

        const response = await queuedPrograms.index.$post(
          { json },
          { headers: { "test-credential-id": credentialId } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ status, lastFour: "9090", cardId: id, productId });
        expect(createCard).toHaveBeenCalledExactlyOnceWith(
          `${credentialId}-base`,
          productId,
          undefined,
          undefined,
          partner,
          undefined,
          shipping,
        );
        expect(homeStatus).not.toHaveBeenCalled();
        expect(homeCreate).not.toHaveBeenCalled();
        expect(credits(add, account)).toStrictEqual([
          ["credit", expect.objectContaining({ account }), { jobId: account }],
        ]);
        await expect(
          database.query.cards.findFirst({
            columns: { tenant: true },
            where: eq(cards.credentialId, credentialId),
          }),
        ).resolves.toStrictEqual({ tenant: "BASE" });
      },
    );

    it("issues partner cards on the home program without the base program", async () => {
      const credentialId = "home-partner";
      const account = await withCollateral("0xba5e0c");
      await database.insert(credentials).values({
        id: credentialId,
        publicKey: new Uint8Array(),
        account,
        factory: exaAccountFactoryAddress,
        pandaId: `${credentialId}-home`,
        source: partner,
      });
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
      vi.spyOn(panda, "getApplicationStatus").mockResolvedValueOnce({
        id: `${credentialId}-home`,
        applicationStatus: "approved",
      });
      vi.spyOn(panda, "getCards").mockResolvedValueOnce([]);
      const createCard = vi
        .spyOn(panda, "createCard")
        .mockResolvedValueOnce({ ...cardTemplate, id: crypto.randomUUID(), last4: "9191" });
      const add = vi.spyOn(Queue.prototype, "add");

      const response = await queuedApp.index.$post({}, { headers: { "test-credential-id": credentialId } });

      expect(response.status).toBe(200);
      expect(createCard).toHaveBeenCalledExactlyOnceWith(
        `${credentialId}-home`,
        SIGNATURE_PRODUCT_ID,
        undefined,
        undefined,
        partner,
        undefined,
        undefined, // eslint-disable-line unicorn/no-useless-undefined
      );
      expect(credits(add, account)).toStrictEqual([
        ["credit", expect.objectContaining({ account }), { jobId: account }],
      ]);
      await expect(
        database.query.cards.findFirst({
          columns: { tenant: true },
          where: eq(cards.credentialId, credentialId),
        }),
      ).resolves.toStrictEqual({ tenant: "OP" });
    });
  });

  it("deletes a base card on the base program", async () => {
    const id = "6a1e3c5d-0000-4000-8000-0000000b0005";
    await baseUser("base-delete", 0xba_5e_05, { cardId: id });
    const updateCard = vi.spyOn(baseProgram, "updateCard").mockResolvedValueOnce({ ...cardTemplate, id });
    const homeUpdate = vi.spyOn(programs, "updateCard");

    const response = await programsClient.index.$patch({
      // @ts-expect-error - bad hono patch type
      header: { "test-credential-id": "base-delete" },
      json: { status: "DELETED" },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ status: "DELETED" });
    expect(updateCard).toHaveBeenCalledExactlyOnceWith({ id, status: "canceled" });
    expect(homeUpdate).not.toHaveBeenCalled();
    await expect(
      database.query.cards.findFirst({ columns: { status: true, tenant: true }, where: eq(cards.id, id) }),
    ).resolves.toStrictEqual({ status: "DELETED", tenant: "BASE" });
  });

  it("activates a base physical card on the base program", async () => {
    const id = "6a1e3c5d-0000-4000-8000-0000000b000a";
    await baseUser("base-activate", 0xba_5e_0a);
    await database.insert(cards).values({
      id,
      credentialId: "base-activate",
      tenant: "BASE",
      lastFour: "8643",
      status: "FROZEN",
      productId: PHYSICAL_SIGNATURE_PRODUCT_ID,
    });
    const getCard = vi
      .spyOn(baseProgram, "getCard")
      .mockResolvedValueOnce({ ...cardTemplate, id, type: "physical", status: "notActivated" });
    const updateCard = vi
      .spyOn(baseProgram, "updateCard")
      .mockResolvedValueOnce({ ...cardTemplate, id, type: "physical" });
    const homeGet = vi.spyOn(programs, "getCard");
    const homeUpdate = vi.spyOn(programs, "updateCard");

    const response = await programsClient.index.$patch({
      // @ts-expect-error - bad hono patch type
      header: { "test-credential-id": "base-activate" },
      json: { cardId: id, status: "ACTIVE" },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ status: "ACTIVE" });
    expect(getCard).toHaveBeenCalledExactlyOnceWith(id);
    expect(updateCard).toHaveBeenCalledExactlyOnceWith({ id, status: "active" });
    expect(homeGet).not.toHaveBeenCalled();
    expect(homeUpdate).not.toHaveBeenCalled();
    await expect(
      database.query.cards.findFirst({ columns: { status: true, tenant: true }, where: eq(cards.id, id) }),
    ).resolves.toStrictEqual({ status: "ACTIVE", tenant: "BASE" });
  });

  it("sets a base card pin on the base program", async () => {
    const id = "6a1e3c5d-0000-4000-8000-0000000b0006";
    await baseUser("base-pin", 0xba_5e_06, { cardId: id });
    const setPIN = vi.spyOn(baseProgram, "setPIN").mockResolvedValueOnce({});
    const homePIN = vi.spyOn(programs, "setPIN");

    const response = await programsClient.index.$patch({
      // @ts-expect-error - bad hono patch type
      header: { "test-credential-id": "base-pin" },
      json: { sessionId: "session", data: "data", iv: "iv" },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ data: "data", iv: "iv" });
    expect(setPIN).toHaveBeenCalledExactlyOnceWith(id, "session", { data: "data", iv: "iv" });
    expect(homePIN).not.toHaveBeenCalled();
  });

  it("verifies a base card signature with the base user", async () => {
    const id = "6a1e3c5d-0000-4000-8000-0000000b0007";
    const account = await baseUser("base-verify", 0xba_5e_07, { cardId: id, home: "base-verify-home" });
    const verify = vi.spyOn(baseProgram, "verify").mockResolvedValueOnce({});
    const homeVerify = vi.spyOn(programs, "verify");

    const response = await programsClient.index.$patch({
      // @ts-expect-error - bad hono patch type
      header: { "test-credential-id": "base-verify" },
      json: { method: "webauthn", assertion },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ verification: "OK" });
    expect(verify).toHaveBeenCalledExactlyOnceWith("base-verify-base", {
      authType: "webauthn",
      credential: { publicKey: { type: "Buffer", data: [4, 5, 6] }, transports: null },
      assertion,
      factory: exaAccountFactoryAddress,
      salt: zeroAddress,
      statement: `I authorize the account ${checksumAddress(account)} to be linked with the card ending in 8642 for my user (base-verify-base)`,
    });
    expect(homeVerify).not.toHaveBeenCalled();
  });

  it("provisions a base card from the base program", async () => {
    const id = "6a1e3c5d-0000-4000-8000-0000000b0008";
    await baseUser("base-provisioning", 0xba_5e_08, { cardId: id });
    vi.spyOn(baseProgram, "getCard").mockResolvedValueOnce({ ...cardTemplate, id });
    const getProcessorDetails = vi
      .spyOn(baseProgram, "getProcessorDetails")
      .mockResolvedValueOnce({ processorCardId: "proc-base", timeBasedSecret: "secret-base" });
    const homeDetails = vi.spyOn(programs, "getProcessorDetails");

    const response = await route({ ...dependencies, panda: programs }).request("/provisioning", {
      headers: { authorization: await bearer("base-provisioning") },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ id: "proc-base", secret: "secret-base" });
    expect(getProcessorDetails).toHaveBeenCalledExactlyOnceWith(id);
    expect(homeDetails).not.toHaveBeenCalled();
  });

  it.each([
    ["base", 0xba_5e_10, ["BASE", "OP"]],
    ["home", 0xba_5e_12, ["OP", "BASE"]],
  ] as const)(
    "serves the home card to clients without last four when the %s card comes first",
    async (first, seed, order) => {
      const name = `base-default-${first}`;
      const ids = {
        BASE: `6a1e3c5d-0000-4000-8000-000000${seed.toString(16)}`,
        OP: `6a1e3c5d-0000-4000-8000-000000${(seed + 1).toString(16)}`,
      };
      const account = await baseUser(name, seed, { home: `${name}-home` });
      for (const tenant of order) {
        await database
          .insert(cards)
          .values({ id: ids[tenant], credentialId: name, tenant, lastFour: tenant === "OP" ? "1111" : "8642" });
      }
      const baseCard = vi.spyOn(baseProgram, "getCard");
      const homeCard = vi
        .spyOn(programs, "getCard")
        .mockResolvedValueOnce({ ...cardTemplate, id: ids.OP, userId: `${name}-home` });
      const getUser = vi.spyOn(programs, "getUser").mockResolvedValueOnce(userTemplate);
      const getSecrets = vi.spyOn(programs, "getSecrets").mockResolvedValueOnce(panTemplate);
      const getPIN = vi.spyOn(programs, "getPIN").mockResolvedValueOnce(pinTemplate);
      const captured = vi.mocked(captureException).mock.calls.length;

      const response = await programsClient.index.$get(
        { header: { sessionid: "fakeSession" }, query: { scope: "webauthn" } },
        { headers: { "test-credential-id": name } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        ...panTemplate,
        ...pinTemplate,
        cardId: ids.OP,
        challenge: `I authorize the account ${checksumAddress(account)} to be linked with the card ending in 1111 for my user (${name}-home)`,
        displayName: "First Last",
        expirationMonth: "9",
        expirationYear: "2029",
        lastFour: "1111",
        mode: 0,
        provider: "panda",
        status: "ACTIVE",
        limit: { amount: 5000, frequency: "per24HourPeriod" },
        productId: PLATINUM_PRODUCT_ID,
      });
      expect(homeCard).toHaveBeenCalledExactlyOnceWith(ids.OP);
      expect(getUser).toHaveBeenCalledExactlyOnceWith(`${name}-home`);
      expect(getSecrets).toHaveBeenCalledExactlyOnceWith(ids.OP, "fakeSession");
      expect(getPIN).toHaveBeenCalledExactlyOnceWith(ids.OP, "fakeSession");
      expect(baseCard).not.toHaveBeenCalled();
      expect(vi.mocked(captureException).mock.calls.slice(captured)).toStrictEqual([]);
    },
  );

  it("skips a first card of a program the user is not on", async () => {
    const ids = { BASE: "6a1e3c5d-0000-4000-8000-0000000b0014", OP: "6a1e3c5d-0000-4000-8000-0000000b0015" };
    const account = padHex("0xba5e14", { size: 20 });
    await database.insert(credentials).values({
      id: "base-unlinked-first",
      publicKey: new Uint8Array([4, 5, 6]),
      account,
      factory: exaAccountFactoryAddress,
      pandaId: "base-unlinked-first-home",
    });
    await database.insert(cards).values([
      { id: ids.BASE, credentialId: "base-unlinked-first", tenant: "BASE", lastFour: "8642" },
      { id: ids.OP, credentialId: "base-unlinked-first", tenant: "OP", lastFour: "1111" },
    ]);
    const baseCard = vi.spyOn(baseProgram, "getCard");
    const homeCard = vi
      .spyOn(programs, "getCard")
      .mockResolvedValueOnce({ ...cardTemplate, id: ids.OP, userId: "base-unlinked-first-home" });
    const getUser = vi.spyOn(programs, "getUser").mockResolvedValueOnce(userTemplate);
    const getSecrets = vi.spyOn(programs, "getSecrets").mockResolvedValueOnce(panTemplate);
    const getPIN = vi.spyOn(programs, "getPIN").mockResolvedValueOnce(pinTemplate);
    const captured = vi.mocked(captureException).mock.calls.length;

    const response = await programsClient.index.$get(
      { header: { sessionid: "fakeSession" }, query: { scope: "webauthn" } },
      { headers: { "test-credential-id": "base-unlinked-first" } },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({
      ...panTemplate,
      ...pinTemplate,
      cardId: ids.OP,
      challenge: `I authorize the account ${checksumAddress(account)} to be linked with the card ending in 1111 for my user (base-unlinked-first-home)`,
      displayName: "First Last",
      expirationMonth: "9",
      expirationYear: "2029",
      lastFour: "1111",
      mode: 0,
      provider: "panda",
      status: "ACTIVE",
      limit: { amount: 5000, frequency: "per24HourPeriod" },
      productId: PLATINUM_PRODUCT_ID,
    });
    expect(homeCard).toHaveBeenCalledExactlyOnceWith(ids.OP);
    expect(getUser).toHaveBeenCalledExactlyOnceWith("base-unlinked-first-home");
    expect(getSecrets).toHaveBeenCalledExactlyOnceWith(ids.OP, "fakeSession");
    expect(getPIN).toHaveBeenCalledExactlyOnceWith(ids.OP, "fakeSession");
    expect(baseCard).not.toHaveBeenCalled();
    expect(vi.mocked(captureException).mock.calls.slice(captured)).toStrictEqual([]);
  });

  it("freezes the home card for clients without last four", async () => {
    const ids = { BASE: "6a1e3c5d-0000-4000-8000-0000000b0016", OP: "6a1e3c5d-0000-4000-8000-0000000b0017" };
    await baseUser("base-freeze-default", 0xba_5e_16, { home: "base-freeze-default-home" });
    await database.insert(cards).values([
      { id: ids.BASE, credentialId: "base-freeze-default", tenant: "BASE", lastFour: "8642" },
      { id: ids.OP, credentialId: "base-freeze-default", tenant: "OP", lastFour: "1111" },
    ]);
    const baseUpdate = vi.spyOn(baseProgram, "updateCard");
    const homeUpdate = vi.spyOn(programs, "updateCard");

    const response = await programsClient.index.$patch({
      // @ts-expect-error - bad hono patch type
      header: { "test-credential-id": "base-freeze-default" },
      json: { status: "FROZEN" },
    });

    expect(response.status).toBe(200);
    await expect(
      database.query.cards.findMany({
        columns: { status: true, tenant: true },
        where: eq(cards.credentialId, "base-freeze-default"),
        orderBy: cards.tenant,
      }),
    ).resolves.toStrictEqual([
      { status: "ACTIVE", tenant: "BASE" },
      { status: "FROZEN", tenant: "OP" },
    ]);
    expect(homeUpdate).not.toHaveBeenCalled();
    expect(baseUpdate).not.toHaveBeenCalled();
  });

  it("rejects updating a card of a program the user is not on", async () => {
    const id = "6a1e3c5d-0000-4000-8000-0000000b0018";
    await database.insert(credentials).values({
      id: "base-update-orphan",
      publicKey: new Uint8Array([4, 5, 6]),
      account: padHex("0xba5e18", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: "base-update-orphan-home",
    });
    await database.insert(cards).values({ id, credentialId: "base-update-orphan", tenant: "BASE", lastFour: "8642" });
    const baseUpdate = vi.spyOn(baseProgram, "updateCard");

    const response = await programsClient.index.$patch({
      // @ts-expect-error - bad hono patch type
      header: { "test-credential-id": "base-update-orphan" },
      json: { status: "FROZEN" },
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code: "no panda" });
    expect(baseUpdate).not.toHaveBeenCalled();
  });

  it("rejects provisioning a base card without a base user", async () => {
    const id = "6a1e3c5d-0000-4000-8000-0000000b0009";
    await database.insert(credentials).values({
      id: "base-provisioning-orphan",
      publicKey: new Uint8Array(),
      account: padHex("0xba5e09", { size: 20 }),
      factory: exaAccountFactoryAddress,
      pandaId: "base-provisioning-orphan-home",
    });
    await database
      .insert(cards)
      .values({ id, credentialId: "base-provisioning-orphan", tenant: "BASE", lastFour: "8643" });
    const getCard = vi.spyOn(baseProgram, "getCard");

    const response = await route({ ...dependencies, panda: programs }).request("/provisioning", {
      headers: { authorization: await bearer("base-provisioning-orphan") },
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({ code: "no panda" });
    expect(getCard).not.toHaveBeenCalled();
  });
});

async function baseUser(name: string, seed: number, { cardId, home }: { cardId?: string; home?: string } = {}) {
  const account = padHex(`0x${seed.toString(16)}`, { size: 20 });
  await database.insert(credentials).values({
    id: name,
    publicKey: new Uint8Array(isAddress(name) ? hexToBytes(name) : [4, 5, 6]),
    account,
    factory: exaAccountFactoryAddress,
    otherPandaId: `${name}-base`,
    ...(home && { pandaId: home }),
  });
  if (cardId) await database.insert(cards).values({ id: cardId, credentialId: name, tenant: "BASE", lastFour: "8642" });
  return account;
}

async function withCollateral(seed: Hex) {
  const owner = privateKeyToAddress(padHex(seed));
  const account = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner), y: zeroHash });
  await Promise.all([
    keeper.exaSend(
      { name: "create account", op: "exa.account" },
      {
        address: exaAccountFactoryAddress,
        abi: exaAccountFactoryAbi,
        functionName: "createAccount",
        args: [0n, [{ x: hexToBigInt(owner), y: 0n }]],
      },
    ),
    keeper.exaSend(
      { name: "mint weth", op: "exa.weth" },
      { address: wethAddress, abi: mockERC20Abi, functionName: "mint", args: [account, parseEther("1")] },
    ),
  ]);
  await keeper.exaSend(
    { name: "poke", op: "exa.poke" },
    { address: account, abi: exaPluginAbi, functionName: "poke", args: [marketWETHAddress] },
  );
  return account;
}

async function bearer(credentialId = "wallet-extension") {
  const { walletExtension: extension } = await walletExtension.create(credentialId);
  return `Bearer ${extension.token}`;
}

function credits(add: MockInstance<Queue["add"]>, account: Hex) {
  return add.mock.calls.filter(([name, data]) => name === "credit" && (data as { account: Hex }).account === account);
}

const { captureException, setUser } = vi.hoisted(() => ({
  captureException: vi.fn<typeof sentry.captureException>(),
  setUser: vi.fn<typeof sentry.setUser>(),
}));
vi.mock("@sentry/node", async (importOriginal) => {
  const module = await importOriginal();
  if (typeof module !== "object" || module === null) return { captureException, setUser };
  return { ...module, captureException, setUser };
});

vi.mock("../../utils/exceptionType", { spy: true });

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

beforeEach(() => {
  mocks.isBase.mockReset().mockImplementation((value) => value);
});
