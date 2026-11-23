import "../mocks/bridge";
import sendPushNotificationMock from "../mocks/onesignal";
import "../mocks/persona";
import sardineCustomer from "../mocks/sardine";
import * as segment from "../mocks/segment";
import "../mocks/sentry";

import { captureEvent, captureException, getClient, spanToJSON } from "@sentry/core";
import { eq, inArray } from "drizzle-orm";
import { testClient } from "hono/testing";
import { createHash, createPrivateKey, createSign, generateKeyPairSync } from "node:crypto";
import { env } from "node:process";
import { v5 } from "uuid";
import { nonEmpty, parse, pipe, string } from "valibot";
import { hexToBytes, keccak256, padHex, toBytes, zeroHash } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import deriveAddress from "@exactly/common/deriveAddress";
import { exaAccountFactoryAddress } from "@exactly/common/generated/chain";
import { business } from "@exactly/common/tenants";

import database, { credentials, transactions } from "../../database";
import createBridgeHook from "../../hooks/bridge";
import t, { f } from "../../i18n";
import createOnesignal from "../../utils/onesignal";
import createPersona from "../../utils/persona";
import createBridge from "../../utils/ramps/bridge";
import redis from "../../utils/redis";
import createSardine from "../../utils/sardine";
import createSegment from "../../utils/segment";
import listen, { flush } from "../events";

const bridgeConfig = { key: "bridge", url: "https://bridge.test" };
const personaConfig = { key: "persona", url: "https://persona.test" };
const bridge = createBridge(bridgeConfig.key, bridgeConfig.url);
const persona = createPersona(personaConfig.key, personaConfig.url);
const bridgeHook = createBridgeHook({
  bridge,
  bridgeWebhookKey: parse(pipe(string(), nonEmpty()), env.BRIDGE_WEBHOOK_PUBLIC_KEY),
  database,
  onesignal: createOnesignal('{"2f79a35c-8b11-4725-84d8-fc096f3f216e":"onesignal"}'),
  persona,
  redis,
  sardine: createSardine("sardine", "https://sardine.test"),
  segment: createSegment("segment"),
});
const app = bridgeHook.app;
const appClient = testClient(app);

describe("bridge hook", () => {
  const owner = privateKeyToAddress(padHex("0xb1e"));
  const fallbackOwner = privateKeyToAddress(padHex("0xfa11"));
  const conflictOwner = privateKeyToAddress(padHex("0xc0f1"));
  const businessOwner = privateKeyToAddress(padHex("0xb12"));
  const unpairedBusinessOwner = privateKeyToAddress(padHex("0xb13"));
  const consumerOwner = privateKeyToAddress(padHex("0xc12"));
  const factory = exaAccountFactoryAddress;
  const account = deriveAddress(factory, { x: padHex(owner), y: zeroHash });
  const fallbackAccount = deriveAddress(factory, { x: padHex(fallbackOwner), y: zeroHash });
  const businessAccount = deriveAddress(factory, { x: padHex(businessOwner), y: zeroHash, salt: business });
  const fundsReceivedPush = {
    userId: account,
    headings: t("Funds received"),
    contents: t("We received your {{amount}} {{asset}} transfer.", {
      amount: f("1000"),
      asset: "USD",
    }),
    idempotencyKey: v5("https://exact.ly/bridge-deposit/deposit_123", v5.URL),
    topic: "bridge-deposit/deposit_123",
  };

  beforeAll(async () => {
    await database.insert(credentials).values([
      {
        id: "bridge-test",
        publicKey: new Uint8Array(hexToBytes(owner)),
        account,
        factory,
        pandaId: "bridgePandaId",
        bridgeId: "bridgeCustomerId",
      },
      {
        id: "fallback-test",
        publicKey: new Uint8Array(hexToBytes(fallbackOwner)),
        account: fallbackAccount,
        factory,
      },
      {
        id: "conflict-test",
        publicKey: new Uint8Array(hexToBytes(conflictOwner)),
        account: deriveAddress(factory, { x: padHex(conflictOwner), y: zeroHash }),
        factory,
        bridgeId: "conflict-bridge-id",
      },
      {
        id: "business-test",
        publicKey: new Uint8Array(hexToBytes(businessOwner)),
        account: businessAccount,
        factory,
        salt: business,
      },
      {
        id: "unpaired-business-test",
        publicKey: new Uint8Array(hexToBytes(unpairedBusinessOwner)),
        account: deriveAddress(factory, { x: padHex(unpairedBusinessOwner), y: zeroHash, salt: business }),
        factory,
        salt: business,
      },
      {
        id: "consumer-test",
        publicKey: new Uint8Array(hexToBytes(consumerOwner)),
        account: deriveAddress(factory, { x: padHex(consumerOwner), y: zeroHash }),
        factory,
      },
    ]);
  });

  beforeEach(() => {
    vi.spyOn(bridge, "getDepositEvents").mockResolvedValue({ data: [{ type: "funds_received" }] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns 200 with valid signature and payload", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(paymentSubmitted) },
      json: paymentSubmitted as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
  });

  it("returns 401 with missing signature header", async () => {
    const response = await appClient.index.$post({
      header: {},
      json: fundsReceived as never,
    });

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
  });

  it("returns 401 with invalid signature", async () => {
    const { privateKey: wrongKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const timestamp = Date.now();
    const digest = createHash("sha256")
      .update(`${timestamp}.${JSON.stringify(fundsReceived)}`)
      .digest();
    const signer = createSign("RSA-SHA256");
    signer.update(digest);
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": `t=${timestamp},v0=${signer.sign(wrongKey, "base64")}` },
      json: fundsReceived as never,
    });

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
  });

  it("returns 401 with expired timestamp", async () => {
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(fundsReceived, Date.now() - 600_001) },
      json: fundsReceived as never,
    });

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
  });

  it("returns 401 with malformed signature header missing t=", async () => {
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": "v0=abc123" },
      json: fundsReceived as never,
    });

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
  });

  it("returns 401 with malformed signature header missing v0=", async () => {
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": `t=${Date.now()}` },
      json: fundsReceived as never,
    });

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
  });

  it("returns 200 with bad payload schema", async () => {
    const payload = { invalid: true };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ code: "bad bridge" });
  });

  it("returns 200 without side effects for non-payment virtual account types", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const sendPushNotification = sendPushNotificationMock;
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(fundsScheduled) },
      json: fundsScheduled as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(segment.track).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("sends push notification on funds_received virtual account", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const sendPushNotification = sendPushNotificationMock;
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(fundsReceived) },
      json: fundsReceived as never,
    });

    await vi.waitUntil(() => sendPushNotification.mock.calls.length > 0);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(segment.track).not.toHaveBeenCalled();
    expect(bridge.getDepositEvents).toHaveBeenCalledExactlyOnceWith("deposit_123");
    expect(sendPushNotification).toHaveBeenCalledWith(fundsReceivedPush);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("skips funds_received push when the deposit already moved on", async () => {
    vi.mocked(bridge.getDepositEvents).mockResolvedValueOnce({
      data: [{ type: "payment_submitted" }, { type: "funds_received" }],
    });
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(fundsReceived) },
      json: fundsReceived as never,
    });

    await vi.mocked(bridge.getDepositEvents).mock.results[0]?.value;
    await new Promise((resolve) => setImmediate(resolve));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(bridge.getDepositEvents).toHaveBeenCalledExactlyOnceWith("deposit_123");
    expect(sendPushNotificationMock).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("sends funds_received push without a processing claim when deposit events resolve late", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const events = Promise.withResolvers<{ data: { type: string }[] }>();
    vi.mocked(bridge.getDepositEvents).mockReturnValueOnce(events.promise);
    await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(fundsReceived) },
      json: fundsReceived as never,
    });
    await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(paymentSubmitted) },
      json: paymentSubmitted as never,
    });
    await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length > 0);

    events.resolve({ data: [{ type: "funds_received" }] });
    await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length > 1);

    expect(sendPushNotificationMock.mock.calls.map(([push]) => push.headings)).toStrictEqual([
      t("Deposited funds"),
      t("Funds received"),
    ]);
    expect(sendPushNotificationMock).toHaveBeenLastCalledWith(fundsReceivedPush);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("sends funds_received push when deposit events fail", async () => {
    const error = new Error("bridge failed");
    vi.mocked(bridge.getDepositEvents).mockRejectedValueOnce(error);
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(fundsReceived) },
      json: fundsReceived as never,
    });

    await vi.waitUntil(() => sendPushNotificationMock.mock.calls.length > 0);

    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "warning" });
    expect(sendPushNotificationMock).toHaveBeenCalledWith(fundsReceivedPush);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
  });

  it("captures funds_received notification errors", async () => {
    const error = new Error("push failed");
    vi.spyOn(segment, "track").mockReturnValue();
    sendPushNotificationMock.mockRejectedValueOnce(error);
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(fundsReceived) },
      json: fundsReceived as never,
    });

    await vi.waitUntil(() => vi.mocked(captureException).mock.calls.some(([captured]) => captured === error));

    expect(sendPushNotificationMock).toHaveBeenCalledWith(fundsReceivedPush);
    expect(segment.track).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledWith(error, { level: "error" });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
  });

  it("does not track onramp for payment_submitted virtual account", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(paymentSubmitted) },
      json: paymentSubmitted as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(segment.track).not.toHaveBeenCalled();
  });

  it("sends push notification on payment_submitted virtual account", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const sendPushNotification = sendPushNotificationMock;
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(paymentSubmitted) },
      json: paymentSubmitted as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(sendPushNotification).toHaveBeenCalledWith({
      userId: account,
      headings: t("Deposited funds"),
      contents: t("{{amount}} {{asset}} deposited", { amount: f("1000"), asset: "USD" }),
      idempotencyKey: v5("https://exact.ly/bridge-virtual-account/evt_123", v5.URL),
      topic: "bridge-deposit/deposit_123",
    });
  });

  it("stacks payment_submitted push without deposit_id", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const { deposit_id: _, ...eventObject } = paymentSubmitted.event_object;
    const payload = { ...paymentSubmitted, event_object: eventObject };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
      userId: account,
      headings: t("Deposited funds"),
      contents: t("{{amount}} {{asset}} deposited", { amount: f("1000"), asset: "USD" }),
      idempotencyKey: v5("https://exact.ly/bridge-virtual-account/evt_123", v5.URL),
      topic: undefined,
    });
    expect(segment.track).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("captures payment_submitted notification errors", async () => {
    const error = new Error("push failed");
    vi.spyOn(segment, "track").mockReturnValue();
    sendPushNotificationMock.mockRejectedValueOnce(error);
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(paymentSubmitted) },
      json: paymentSubmitted as never,
    });

    await vi.waitUntil(() => vi.mocked(captureException).mock.calls.some(([captured]) => captured === error));

    expect(captureException).toHaveBeenCalledWith(error, { level: "error" });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
  });

  it("tracks onramp for payment_processed virtual account", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const sendPushNotification = sendPushNotificationMock;
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(paymentProcessed) },
      json: paymentProcessed as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(segment.track).toHaveBeenCalledWith({
      userId: account,
      event: "Onramp",
      properties: { currency: "usd", amount: 1000, provider: "bridge", source: null, usdcAmount: 995 },
    });
    expect(sardineCustomer).toHaveBeenCalledExactlyOnceWith({
      flow: {
        id: v5("https://exact.ly/sardine/bridge-onramp/evt_123", v5.URL),
        name: "bridge onramp",
        type: "transaction",
      },
      sessionKey: v5("https://exact.ly/sardine/bridge-onramp/evt_123", v5.URL),
      checkpoints: ["aml"],
      customer: { id: "bridge-test" },
      transaction: {
        id: "evt_123",
        actionType: "buy",
        amount: 995,
        currencyCode: "USD",
        sentAmount: 1000,
        sentCurrencyCode: "USD",
        receivedAmount: 995,
        receivedCurrencyCode: "USD",
        itemCategory: "USDC",
        paymentMethod: { type: "crypto", crypto: { assetSymbol: "USDC", address: account } },
      },
    });
    expect(sendPushNotification).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  const deactivated = { id: "va-usd", status: "deactivated" } as Awaited<
    ReturnType<typeof bridge.deactivateVirtualAccounts>
  >[number];

  it("deactivates virtual accounts when sardine rates an onramp very high", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const spans: ReturnType<typeof spanToJSON>[] = [];
    const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
    onTestFinished(() => off?.());
    sardineCustomer.mockResolvedValueOnce({
      status: "Success",
      level: "very_high",
      sessionKey: "risk",
      customer: { score: 97, level: "very_high", reasonCodes: ["AV0", "DV1"] },
      transaction: { level: "high", amlLevel: "very_high" },
    });
    const deactivate = vi.spyOn(bridge, "deactivateVirtualAccounts").mockResolvedValue([deactivated]);

    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(paymentProcessed) },
      json: paymentProcessed as never,
    });

    expect(response.status).toBe(200);
    expect(deactivate).toHaveBeenCalledExactlyOnceWith("bridgeCustomerId");
    expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: "bridge customer blocked",
        level: "warning",
        contexts: expect.objectContaining({
          details: { bridgeId: "bridgeCustomerId", credentialId: "bridge-test", level: "very_high" },
        }) as unknown,
      }),
    );
    expect(
      spans.find(({ attributes }) => attributes["sentry.op"] === "bridge.deposit.payment_processed")?.attributes,
    ).toMatchObject({
      "exa.risk": "very_high",
      "exa.score": 97,
      "exa.aml": "very_high",
      "exa.reasons": ["AV0", "DV1"],
    });
  });

  it("reports a redelivered very high onramp as blocked", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    sardineCustomer
      .mockResolvedValueOnce({ status: "Success", level: "very_high", sessionKey: "risk" })
      .mockResolvedValueOnce({ status: "Success", level: "very_high", sessionKey: "risk" });
    vi.spyOn(bridge, "deactivateVirtualAccounts").mockResolvedValue([deactivated]);

    for (let delivery = 0; delivery < 2; delivery++) {
      const response = await appClient.index.$post({
        header: { "x-webhook-signature": createSignature(paymentProcessed) },
        json: paymentProcessed as never,
      });
      expect(response.status).toBe(200);
    }

    expect(captureEvent).toHaveBeenCalledTimes(2);
    expect(captureEvent).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ message: "bridge customer blocked", level: "warning" }),
    );
  });

  it("reports a very high onramp with no virtual account to deactivate", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    sardineCustomer.mockResolvedValueOnce({ status: "Success", level: "very_high", sessionKey: "risk" });
    vi.spyOn(bridge, "deactivateVirtualAccounts").mockResolvedValue([]);

    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(paymentProcessed) },
      json: paymentProcessed as never,
    });

    expect(response.status).toBe(200);
    expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "bridge customer not blocked", level: "error" }),
    );
  });

  it("fails the onramp when sardine times out so bridge retries it", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    sardineCustomer.mockResolvedValueOnce({ status: "Timeout", level: "low", sessionKey: "risk" });

    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(paymentProcessed) },
      json: paymentProcessed as never,
    });

    expect(response.status).toBe(500);
    expect(segment.track).not.toHaveBeenCalled();
  });

  it("deactivates virtual accounts when sardine rates a drain very high", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const spans: ReturnType<typeof spanToJSON>[] = [];
    const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
    onTestFinished(() => off?.());
    sardineCustomer.mockResolvedValueOnce({
      status: "Success",
      level: "very_high",
      sessionKey: "risk",
      customer: { score: 95, level: "high", reasonCodes: ["AV0"] },
      transaction: { level: "very_high", amlLevel: "very_high" },
    });
    const deactivate = vi.spyOn(bridge, "deactivateVirtualAccounts").mockResolvedValue([]);
    const payload = { ...drain, event_object: { ...drain.event_object, state: "payment_processed" } };

    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    expect(deactivate).toHaveBeenCalledExactlyOnceWith(drain.event_object.customer_id);
    expect(
      spans.find(({ attributes }) => attributes["sentry.op"] === "bridge.drain.payment_processed")?.attributes,
    ).toMatchObject({
      "exa.risk": "very_high",
      "exa.score": 95,
      "exa.aml": "very_high",
      "exa.reasons": ["AV0"],
    });
  });

  it("keeps virtual accounts when sardine rates an onramp high", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const spans: ReturnType<typeof spanToJSON>[] = [];
    const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
    onTestFinished(() => off?.());
    sardineCustomer.mockResolvedValueOnce({
      status: "Success",
      level: "high",
      sessionKey: "risk",
      customer: { score: 80, level: "high", reasonCodes: ["DV1"] },
      transaction: { level: "high", amlLevel: "medium" },
    });
    const deactivate = vi.spyOn(bridge, "deactivateVirtualAccounts").mockResolvedValue([]);

    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(paymentProcessed) },
      json: paymentProcessed as never,
    });

    expect(response.status).toBe(200);
    expect(deactivate).not.toHaveBeenCalled();
    expect(captureEvent).not.toHaveBeenCalled();
    expect(
      spans.find(({ attributes }) => attributes["sentry.op"] === "bridge.deposit.payment_processed")?.attributes,
    ).toMatchObject({
      "exa.risk": "high",
      "exa.score": 80,
      "exa.aml": "medium",
      "exa.reasons": ["DV1"],
    });
  });

  it("fails the onramp when deactivation fails so bridge retries it", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    sardineCustomer.mockResolvedValueOnce({ status: "Success", level: "very_high", sessionKey: "risk" });
    const deactivate = vi
      .spyOn(bridge, "deactivateVirtualAccounts")
      .mockRejectedValueOnce(new Error("bridge down"))
      .mockResolvedValueOnce([deactivated]);

    const failed = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(paymentProcessed) },
      json: paymentProcessed as never,
    });

    expect(failed.status).toBe(500);
    expect(captureEvent).not.toHaveBeenCalled();
    expect(segment.track).not.toHaveBeenCalled();

    sardineCustomer.mockResolvedValueOnce({ status: "Success", level: "very_high", sessionKey: "risk" });
    const retried = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(paymentProcessed) },
      json: paymentProcessed as never,
    });

    expect(retried.status).toBe(200);
    expect(deactivate).toHaveBeenCalledTimes(2);
    expect(captureEvent).toHaveBeenCalledOnce();
    expect(segment.track).toHaveBeenCalledOnce();
  });

  it("returns 200 with credential not found when bridgeId does not match", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const sendPushNotification = sendPushNotificationMock;
    const payload = {
      ...fundsReceived,
      event_object: { ...fundsReceived.event_object, customer_id: "unknown-customer" },
    };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "credential not found" });
    expect(segment.track).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
  });

  it("captures sentry exception when credential not found", async () => {
    const payload = {
      ...fundsReceived,
      event_object: { ...fundsReceived.event_object, customer_id: "unknown-customer" },
    };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "credential not found" }),
      { level: "error", contexts: { details: { bridgeId: "unknown-customer" } } },
    );
  });

  it("resolves credential via persona email fallback on status_transitioned", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const sendPushNotification = sendPushNotificationMock;
    vi.spyOn(bridge, "getCustomer").mockResolvedValue({
      id: "fallback-bridge-id",
      email: "fallback@example.com",
      status: "active",
      endorsements: [],
    });
    vi.spyOn(persona, "searchAccounts").mockResolvedValue([{ attributes: { "reference-id": "fallback-test" } }]);
    const payload = {
      ...statusTransitioned,
      event_object: { ...statusTransitioned.event_object, id: "fallback-bridge-id" },
    };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(captureException).not.toHaveBeenCalled();
    expect(captureEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "bridge credential paired",
        level: "warning",
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        contexts: expect.objectContaining({
          details: { bridgeId: "fallback-bridge-id", referenceId: "fallback-test" },
        }),
      }),
    );
    const updated = await database.query.credentials.findFirst({
      columns: { bridgeId: true },
      where: eq(credentials.id, "fallback-test"),
    });
    expect(updated?.bridgeId).toBe("fallback-bridge-id");
    expect(segment.track).toHaveBeenCalledWith({
      userId: fallbackAccount,
      event: "RampAccount",
      properties: { provider: "bridge", source: null },
    });
    expect(sendPushNotification).toHaveBeenCalledWith({
      userId: fallbackAccount,
      headings: t("Fiat onramp activated"),
      contents: t("Your fiat onramp account has been activated"),
      idempotencyKey: v5("https://exact.ly/bridge-customer/fallback-bridge-id/active", v5.URL),
    });
  });

  it("pairs business customer by client reference id on status_transitioned", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const getCustomer = vi.spyOn(bridge, "getCustomer");
    const searchAccounts = vi.spyOn(persona, "searchAccounts");
    const payload = {
      ...statusTransitioned,
      event_object: {
        ...statusTransitioned.event_object,
        id: "business-bridge-id",
        type: "business",
        client_reference_id: "business-test",
      },
    };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(getCustomer).not.toHaveBeenCalled();
    expect(searchAccounts).not.toHaveBeenCalled();
    expect(captureEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "bridge credential paired",
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        contexts: expect.objectContaining({
          details: { bridgeId: "business-bridge-id", referenceId: "business-test" },
        }),
      }),
    );
    const updated = await database.query.credentials.findFirst({
      columns: { bridgeId: true },
      where: eq(credentials.id, "business-test"),
    });
    expect(updated?.bridgeId).toBe("business-bridge-id");
    expect(segment.track).toHaveBeenCalledWith({
      userId: businessAccount,
      event: "RampAccount",
      properties: { provider: "bridge", source: null },
    });
  });

  it("does not pair business customer with a consumer credential", async () => {
    const searchAccounts = vi.spyOn(persona, "searchAccounts");
    const payload = {
      ...statusTransitioned,
      event_object: {
        ...statusTransitioned.event_object,
        id: "business-consumer-bridge-id",
        type: "business",
        client_reference_id: "consumer-test",
      },
    };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "credential not found" });
    expect(searchAccounts).not.toHaveBeenCalled();
    expect(captureEvent).not.toHaveBeenCalled();
    const consumer = await database.query.credentials.findFirst({
      columns: { bridgeId: true },
      where: eq(credentials.id, "consumer-test"),
    });
    expect(consumer?.bridgeId).toBeNull();
  });

  it("returns credential not found for business customer without client reference id", async () => {
    const searchAccounts = vi.spyOn(persona, "searchAccounts");
    const payload = {
      ...statusTransitioned,
      event_object: { ...statusTransitioned.event_object, id: "business-orphan-bridge-id", type: "business" },
    };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "credential not found" });
    expect(searchAccounts).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "credential not found" }),
      { level: "error", contexts: { details: { bridgeId: "business-orphan-bridge-id" } } },
    );
  });

  it("does not pair consumer customer with a business credential", async () => {
    vi.spyOn(bridge, "getCustomer").mockResolvedValue({
      id: "consumer-business-bridge-id",
      email: "consumer-business@example.com",
      status: "active",
      endorsements: [],
    });
    vi.spyOn(persona, "searchAccounts").mockResolvedValue([
      { attributes: { "reference-id": "unpaired-business-test" } },
    ]);
    const payload = {
      ...statusTransitioned,
      event_object: { ...statusTransitioned.event_object, id: "consumer-business-bridge-id" },
    };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "credential not found" });
    expect(captureEvent).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "credential not found" }),
      { level: "error", contexts: { details: { bridgeId: "consumer-business-bridge-id" } } },
    );
    const unpaired = await database.query.credentials.findFirst({
      columns: { bridgeId: true },
      where: eq(credentials.id, "unpaired-business-test"),
    });
    expect(unpaired?.bridgeId).toBeNull();
  });

  it("returns credential not found when fallback credential already paired", async () => {
    vi.spyOn(
      Reflect.getPrototypeOf(database.query.credentials) as typeof database.query.credentials,
      "findFirst",
    ).mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
    vi.spyOn(bridge, "getCustomer").mockResolvedValue({
      id: "conflict-bridge-id",
      email: "conflict@example.com",
      status: "active",
      endorsements: [],
    });
    vi.spyOn(persona, "searchAccounts").mockResolvedValue([{ attributes: { "reference-id": "fallback-test" } }]);
    const payload = {
      ...statusTransitioned,
      event_object: { ...statusTransitioned.event_object, id: "conflict-bridge-id" },
    };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "credential not found" });
    expect(captureEvent).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "credential not found" }),
      { level: "error", contexts: { details: { bridgeId: "conflict-bridge-id" } } },
    );
  });

  it("returns credential not found when multiple persona accounts found on status_transitioned fallback", async () => {
    vi.spyOn(bridge, "getCustomer").mockResolvedValue({
      id: "multi-bridge-id",
      email: "multi@example.com",
      status: "active",
      endorsements: [],
    });
    vi.spyOn(persona, "searchAccounts").mockResolvedValue([
      { attributes: { "reference-id": "ref-1" } },
      { attributes: { "reference-id": "ref-2" } },
    ]);
    const payload = {
      ...statusTransitioned,
      event_object: { ...statusTransitioned.event_object, id: "multi-bridge-id" },
    };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "credential not found" });
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: "multiple persona accounts found" }),
      { level: "fatal", contexts: { details: { bridgeId: "multi-bridge-id", matches: 2 } } },
    );
  });

  it("returns credential not found when status_transitioned fallback finds no accounts", async () => {
    vi.spyOn(bridge, "getCustomer").mockResolvedValue({
      id: "empty-bridge-id",
      email: "empty@example.com",
      status: "active",
      endorsements: [],
    });
    vi.spyOn(persona, "searchAccounts").mockResolvedValue([]);
    const payload = {
      ...statusTransitioned,
      event_object: { ...statusTransitioned.event_object, id: "empty-bridge-id" },
    };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "credential not found" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "credential not found" }),
      { level: "error", contexts: { details: { bridgeId: "empty-bridge-id" } } },
    );
  });

  it("returns credential not found when fallback reference-id has no credential", async () => {
    vi.spyOn(bridge, "getCustomer").mockResolvedValue({
      id: "orphan-bridge-id",
      email: "orphan@example.com",
      status: "active",
      endorsements: [],
    });
    vi.spyOn(persona, "searchAccounts").mockResolvedValue([
      { attributes: { "reference-id": "nonexistent-credential" } },
    ]);
    const payload = {
      ...statusTransitioned,
      event_object: { ...statusTransitioned.event_object, id: "orphan-bridge-id" },
    };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "credential not found" });
    expect(captureEvent).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "credential not found" }),
      { level: "error", contexts: { details: { bridgeId: "orphan-bridge-id" } } },
    );
  });

  it("tracks RampAccount and sends notification on status_transitioned to active", async () => {
    const events = await listen(account);
    vi.spyOn(segment, "track").mockReturnValue();
    const sendPushNotification = sendPushNotificationMock;
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(statusTransitioned) },
      json: statusTransitioned as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(segment.track).toHaveBeenCalledWith({
      userId: account,
      event: "RampAccount",
      properties: { provider: "bridge", source: null },
    });
    expect(sendPushNotification).toHaveBeenCalledWith({
      userId: account,
      headings: t("Fiat onramp activated"),
      contents: t("Your fiat onramp account has been activated"),
      idempotencyKey: v5("https://exact.ly/bridge-customer/bridgeCustomerId/active", v5.URL),
    });
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("ramp"));
  });

  it("captures status_transitioned notification errors", async () => {
    const error = new Error("push failed");
    vi.spyOn(segment, "track").mockReturnValue();
    sendPushNotificationMock.mockRejectedValueOnce(error);
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(statusTransitioned) },
      json: statusTransitioned as never,
    });

    await vi.waitUntil(() => vi.mocked(captureException).mock.calls.some(([captured]) => captured === error));

    expect(captureException).toHaveBeenCalledWith(error, { level: "error" });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
  });

  it.each(["incomplete", "deposits_restricted"])(
    "returns 200 without tracking for status_transitioned to %s",
    async (status) => {
      vi.spyOn(segment, "track").mockReturnValue();
      const sendPushNotification = sendPushNotificationMock;
      const payload = {
        ...statusTransitioned,
        event_object: { ...statusTransitioned.event_object, status },
      };
      const response = await appClient.index.$post({
        header: { "x-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(segment.track).not.toHaveBeenCalled();
      expect(sendPushNotification).not.toHaveBeenCalled();
    },
  );

  it("publishes a ramp event without tracking for customer.updated events", async () => {
    const events = await listen(account);
    vi.spyOn(segment, "track").mockReturnValue();
    const sendPushNotification = sendPushNotificationMock;
    const payload = { event_type: "customer.updated", event_object: { id: "bridgeCustomerId", status: "active" } };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(segment.track).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("ramp"));
  });

  it("returns 200 for customer.updated events of unknown customers", async () => {
    const payload = { event_type: "customer.updated", event_object: { id: "unknownCustomerId" } };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
  });

  it("captures sentry exception when status_transitioned credential not found and customer not in bridge", async () => {
    vi.spyOn(bridge, "getCustomer").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
    const payload = {
      ...statusTransitioned,
      event_object: { ...statusTransitioned.event_object, id: "unknown-customer" },
    };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "credential not found" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "credential not found" }),
      { level: "error", contexts: { details: { bridgeId: "unknown-customer" } } },
    );
  });

  it("returns 200 and tracks onramp for drain payment_submitted", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(drain) },
      json: drain as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(segment.track).toHaveBeenCalledWith({
      userId: account,
      event: "Onramp",
      properties: { currency: "usdc", amount: 500, provider: "bridge", source: null, usdcAmount: 500 },
    });
    expect(sardineCustomer).not.toHaveBeenCalled();
  });

  it("monitors drain payment_processed on sardine", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const payload = { ...drain, event_object: { ...drain.event_object, state: "payment_processed" } };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(sardineCustomer).toHaveBeenCalledExactlyOnceWith({
      flow: {
        id: v5("https://exact.ly/sardine/bridge-onramp/drain_123", v5.URL),
        name: "bridge onramp",
        type: "transaction",
      },
      sessionKey: v5("https://exact.ly/sardine/bridge-onramp/drain_123", v5.URL),
      checkpoints: ["aml"],
      customer: { id: "bridge-test" },
      transaction: {
        id: "drain_123",
        actionType: "buy",
        amount: 500,
        currencyCode: "USD",
        receivedAmount: 500,
        receivedCurrencyCode: "USD",
        itemCategory: "USDC",
        paymentMethod: { type: "crypto", crypto: { assetSymbol: "USDC", address: account } },
      },
    });
    expect(segment.track).not.toHaveBeenCalled();
    expect(sendPushNotificationMock).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["virtual account", paymentProcessed],
    ["drain", { ...drain, event_object: { ...drain.event_object, state: "payment_processed" } }],
  ])("fails the %s onramp on sardine errors so bridge retries it", async (_, payload) => {
    vi.spyOn(segment, "track").mockReturnValue();
    sardineCustomer.mockRejectedValueOnce(new Error("sardine failed"));
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(500);
    expect(segment.track).not.toHaveBeenCalled();
  });

  it("captures sardine errors on transfer ramps", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const error = new Error("sardine failed");
    sardineCustomer.mockRejectedValueOnce(error);
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(transferProcessed) },
      json: transferProcessed as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    await vi.waitFor(() => expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" }));
  });

  it("sends push notification on drain payment_submitted", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const sendPushNotification = sendPushNotificationMock;
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(drain) },
      json: drain as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(sendPushNotification).toHaveBeenCalledWith({
      userId: account,
      headings: t("Deposited funds"),
      contents: t("{{amount}} {{asset}} deposited", { amount: f("500"), asset: "USDC" }),
      idempotencyKey: v5("https://exact.ly/bridge-drain/drain_123/payment_submitted", v5.URL),
    });
  });

  it("captures drain payment_submitted notification errors", async () => {
    const error = new Error("push failed");
    vi.spyOn(segment, "track").mockReturnValue();
    sendPushNotificationMock.mockRejectedValueOnce(error);
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(drain) },
      json: drain as never,
    });

    await vi.waitUntil(() => vi.mocked(captureException).mock.calls.some(([captured]) => captured === error));

    expect(captureException).toHaveBeenCalledWith(error, { level: "error" });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
  });

  it("returns 200 with credential not found for drain with unknown customer", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const sendPushNotification = sendPushNotificationMock;
    const payload = { ...drain, event_object: { ...drain.event_object, customer_id: "unknown-customer" } };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "credential not found" });
    expect(segment.track).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
  });

  it("captures sentry exception when drain credential not found", async () => {
    const payload = { ...drain, event_object: { ...drain.event_object, customer_id: "unknown-customer" } };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "credential not found" }),
      { level: "error", contexts: { details: { bridgeId: "unknown-customer" } } },
    );
  });

  it("returns 200 without tracking for liquidation_address.drain.updated events", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const sendPushNotification = sendPushNotificationMock;
    const payload = { event_type: "liquidation_address.drain.updated", event_object: { id: "drain_123" } };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(segment.track).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns 200 without tracking for customer.created events", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const sendPushNotification = sendPushNotificationMock;
    const payload = { event_type: "customer.created", event_object: { id: "bridgeCustomerId" } };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(segment.track).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns 200 without tracking for liquidation_address.drain.created events", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const sendPushNotification = sendPushNotificationMock;
    const payload = { event_type: "liquidation_address.drain.created", event_object: { id: "drain_123" } };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(segment.track).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns 200 without tracking for virtual_account.activity.updated events", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const sendPushNotification = sendPushNotificationMock;
    const payload = { event_type: "virtual_account.activity.updated", event_object: { id: "evt_123" } };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(segment.track).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns 200 without tracking for drain non-payment_submitted state", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const sendPushNotification = sendPushNotificationMock;
    const payload = { ...drain, event_object: { ...drain.event_object, state: "funds_received" } };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(segment.track).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
    expect(sardineCustomer).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns 200 without tracking for transfer.created events", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const sendPushNotification = sendPushNotificationMock;
    const payload = { event_type: "transfer.created", event_object: { id: "tr_1" } };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(segment.track).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns 200 without tracking for transfer.updated events", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const sendPushNotification = sendPushNotificationMock;
    const payload = { event_type: "transfer.updated", event_object: { id: "tr_1" } };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(segment.track).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns 200 without tracking for external_account.created events", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const sendPushNotification = sendPushNotificationMock;
    const payload = { event_type: "external_account.created", event_object: { id: "ext_1" } };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(segment.track).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns 200 without tracking for external_account.updated events", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const sendPushNotification = sendPushNotificationMock;
    const payload = { event_type: "external_account.updated", event_object: { id: "ext_1" } };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(segment.track).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("tracks offramp and notifies on transfer payment_processed", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const sendPushNotification = sendPushNotificationMock;
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(transferProcessed) },
      json: transferProcessed as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(segment.track).toHaveBeenCalledExactlyOnceWith({
      userId: account,
      event: "Offramp",
      messageId: v5("https://exact.ly/bridge-transfer/tr_123/payment_processed", v5.URL),
      properties: { currency: "usd", amount: 2.97, provider: "bridge", source: null, usdcAmount: 3 },
    });
    expect(sardineCustomer).toHaveBeenCalledExactlyOnceWith({
      flow: {
        id: v5("https://exact.ly/sardine/bridge-offramp/tr_123", v5.URL),
        name: "bridge offramp",
        type: "transaction",
      },
      sessionKey: v5("https://exact.ly/sardine/bridge-offramp/tr_123", v5.URL),
      checkpoints: ["aml"],
      customer: { id: "bridge-test" },
      transaction: {
        id: "tr_123",
        actionType: "sell",
        amount: 3,
        currencyCode: "USD",
        sentAmount: 3,
        sentCurrencyCode: "USD",
        receivedAmount: 2.97,
        receivedCurrencyCode: "USD",
        itemCategory: "USDC",
        paymentMethod: { type: "crypto", crypto: { assetSymbol: "USDC", address: account } },
      },
    });
    expect(sendPushNotification).toHaveBeenCalledExactlyOnceWith({
      userId: account,
      headings: t("Withdraw completed"),
      contents: t("{{amount}} {{asset}} withdrawn", { amount: f("2.97"), asset: "USD" }),
      idempotencyKey: v5("https://exact.ly/bridge-transfer/tr_123/payment_processed", v5.URL),
      topic: "bridge-transfer/tr_123",
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("notifies on transfer funds_received without tracking", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const sendPushNotification = sendPushNotificationMock;
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(transferFundsReceived) },
      json: transferFundsReceived as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(sendPushNotification).toHaveBeenCalledExactlyOnceWith({
      userId: account,
      headings: t("Withdrawal in progress"),
      contents: t("Your funds are on the way to your bank"),
      idempotencyKey: v5("https://exact.ly/bridge-transfer/tr_123/funds_received", v5.URL),
      topic: "bridge-transfer/tr_123",
    });
    expect(segment.track).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  describe("cash-out", () => {
    const deposit = padHex("0xde9051", { size: 32 });
    beforeEach(() => {
      vi.spyOn(segment, "track").mockReturnValue();
    });

    afterEach(() =>
      database
        .delete(transactions)
        .where(inArray(transactions.id, ["tr_withdraw", "tr_pending", "tr_returned", "tr_template"])),
    );

    it("records the deposit and its outcome", async () => {
      const events = await listen(account);
      await expect(
        transfer("tr_withdraw", "funds_received", {
          initial_amount: "3",
          final_amount: "2.97",
          source_tx_hash: deposit,
        }),
      ).resolves.toHaveProperty("status", 200);
      await expect(recorded("tr_withdraw")).resolves.toStrictEqual({
        credentialId: "bridge-test",
        hashes: [deposit],
        payload: { type: "offramp", provider: "bridge", status: "ACTIVE", currency: "USD" },
      });

      await deliver("tr_withdraw", "payment_processed", {
        initial_amount: "3",
        final_amount: "2.97",
        source_tx_hash: deposit,
      });
      await expect(recorded("tr_withdraw")).resolves.toStrictEqual({
        credentialId: "bridge-test",
        hashes: [deposit],
        payload: { type: "offramp", provider: "bridge", status: "COMPLETED", currency: "USD", amount: 2.97 },
      });
      expect(sendPushNotificationMock.mock.calls).toStrictEqual([[funded("tr_withdraw")], [withdrawn("tr_withdraw")]]);
      expect(segment.track).toHaveBeenCalledExactlyOnceWith(offramp("tr_withdraw"));
      expect(sardineCustomer).toHaveBeenCalledExactlyOnceWith(screened("tr_withdraw"));
      await vi.waitFor(() => expect(events.mock.calls).toStrictEqual([["ramp"], ["activity"], ["ramp"], ["activity"]]));

      sendPushNotificationMock.mockClear();
      vi.mocked(segment.track).mockClear();
      sardineCustomer.mockClear();
      const late = await transfer("tr_withdraw", "payment_submitted", {
        initial_amount: "3",
        final_amount: "2.97",
        source_tx_hash: deposit,
      });
      expect(late.status).toBe(200);
      await expect(late.json()).resolves.toStrictEqual({ code: "ok" });
      await expect(recorded("tr_withdraw")).resolves.toStrictEqual({
        credentialId: "bridge-test",
        hashes: [deposit],
        payload: { type: "offramp", provider: "bridge", status: "COMPLETED", currency: "USD", amount: 2.97 },
      });
      expect(captureException).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sardineCustomer).not.toHaveBeenCalled();
    });

    it("records a cash-out in the currency it pays out", async () => {
      const payload = {
        ...transferProcessed,
        event_object: {
          ...transferProcessed.event_object,
          id: "tr_withdraw",
          destination: { ...transferProcessed.event_object.destination, currency: "eur" },
          receipt: { initial_amount: "3", final_amount: "2.55", source_tx_hash: deposit },
        },
      };
      const response = await appClient.index.$post({
        header: { "x-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      await expect(recorded("tr_withdraw")).resolves.toStrictEqual({
        credentialId: "bridge-test",
        hashes: [deposit],
        payload: { type: "offramp", provider: "bridge", status: "COMPLETED", currency: "EUR", amount: 2.55 },
      });
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        ...withdrawn("tr_withdraw", "2.55"),
        contents: t("{{amount}} {{asset}} withdrawn", { amount: f("2.55"), asset: "EUR" }),
      });
      expect(segment.track).toHaveBeenCalledExactlyOnceWith({
        ...offramp("tr_withdraw", "2.55"),
        properties: { currency: "eur", amount: 2.55, provider: "bridge", source: null, usdcAmount: 3 },
      });
      const screening = screened("tr_withdraw", "2.55");
      expect(sardineCustomer).toHaveBeenCalledExactlyOnceWith({
        ...screening,
        transaction: { ...screening.transaction, receivedCurrencyCode: "EUR" },
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("records a returned cash-out", async () => {
      await expect(
        transfer("tr_returned", "returned", { initial_amount: "3", final_amount: "0", source_tx_hash: deposit }),
      ).resolves.toHaveProperty("status", 200);

      await expect(recorded("tr_returned")).resolves.toStrictEqual({
        credentialId: "bridge-test",
        hashes: [deposit],
        payload: { type: "offramp", provider: "bridge", status: "CANCELLED", currency: "USD" },
      });
      expect(captureException).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sardineCustomer).not.toHaveBeenCalled();
    });

    it("records a refunded cash-out whose receipt has no amounts", async () => {
      await deliver("tr_returned", "refunded", { source_tx_hash: deposit });

      await expect(recorded("tr_returned")).resolves.toStrictEqual({
        credentialId: "bridge-test",
        hashes: [deposit],
        payload: { type: "offramp", provider: "bridge", status: "CANCELLED", currency: "USD" },
      });
      expect(captureException).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sardineCustomer).not.toHaveBeenCalled();
    });

    it("keeps a returned cash-out whose event without a receipt comes before its funding", async () => {
      await deliver("tr_returned", "returned");

      await deliver("tr_returned", "funds_received", {
        initial_amount: "3",
        final_amount: "2.97",
        source_tx_hash: deposit,
      });

      await expect(recorded("tr_returned")).resolves.toStrictEqual({
        credentialId: "bridge-test",
        hashes: [deposit],
        payload: { type: "offramp", provider: "bridge", status: "CANCELLED", currency: "USD" },
      });
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith(funded("tr_returned"));
      expect(captureException).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sardineCustomer).not.toHaveBeenCalled();
    });

    it("doesn't report a completion without its receipt that arrives after the return", async () => {
      await deliver("tr_returned", "returned");

      const response = await transfer("tr_returned", "payment_processed");

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      await expect(recorded("tr_returned")).resolves.toStrictEqual({
        credentialId: "bridge-test",
        hashes: [],
        payload: { type: "offramp", provider: "bridge", status: "CANCELLED", currency: "USD" },
      });
      expect(captureException).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sardineCustomer).not.toHaveBeenCalled();
    });

    it("cancels a known cash-out on an event without its receipt", async () => {
      await deliver("tr_pending", "funds_received", {
        initial_amount: "3",
        final_amount: "2.97",
        source_tx_hash: deposit,
      });
      const events = await listen(account);

      await deliver("tr_pending", "canceled");

      await expect(recorded("tr_pending")).resolves.toStrictEqual({
        credentialId: "bridge-test",
        hashes: [deposit],
        payload: { type: "offramp", provider: "bridge", status: "CANCELLED", currency: "USD" },
      });
      await vi.waitFor(() => expect(events).toHaveBeenCalledWith("activity"));
      expect(captureException).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith(funded("tr_pending"));
      expect(segment.track).not.toHaveBeenCalled();
      expect(sardineCustomer).not.toHaveBeenCalled();
    });

    it("doesn't record a canceled template", async () => {
      const events = await listen(account);

      await deliver("tr_template", "canceled");

      await expect(recorded("tr_template")).resolves.toBeUndefined();
      await flush();
      expect(events).not.toHaveBeenCalledWith("activity");
      expect(captureException).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sardineCustomer).not.toHaveBeenCalled();
    });

    it.each([
      ["initial", { final_amount: "2.97", source_tx_hash: deposit }, []],
      [
        "final",
        { initial_amount: "3", source_tx_hash: deposit },
        [
          [
            expect.objectContaining({ name: "ValiError" }),
            { level: "error", contexts: { offramp: { id: "tr_pending", provider: "bridge" } } },
          ],
        ],
      ],
    ])("records a completed cash-out without its %s amount and doesn't track it", async (_, receipt, reported) => {
      await deliver("tr_pending", "payment_processed", receipt);

      await expect(recorded("tr_pending")).resolves.toStrictEqual({
        credentialId: "bridge-test",
        hashes: [deposit],
        payload: {
          type: "offramp",
          provider: "bridge",
          status: "COMPLETED",
          currency: "USD",
          ...("final_amount" in receipt && { amount: 2.97 }),
        },
      });
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith(
        "final_amount" in receipt
          ? withdrawn("tr_pending")
          : {
              ...withdrawn("tr_pending"),
              contents: t("Your funds are on the way to your bank"),
            },
      );
      expect(segment.track).not.toHaveBeenCalled();
      expect(sardineCustomer).not.toHaveBeenCalled();
      expect(vi.mocked(captureException).mock.calls).toStrictEqual(reported);
    });

    it("drops the amount of a cash-out returned after its payment", async () => {
      await deliver("tr_returned", "payment_processed", {
        initial_amount: "3",
        final_amount: "2.97",
        source_tx_hash: deposit,
      });
      await deliver("tr_returned", "returned", { initial_amount: "3", final_amount: "0", source_tx_hash: deposit });
      await expect(recorded("tr_returned")).resolves.toStrictEqual({
        credentialId: "bridge-test",
        hashes: [deposit],
        payload: { type: "offramp", provider: "bridge", status: "CANCELLED", currency: "USD" },
      });
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith(withdrawn("tr_returned"));
      expect(segment.track).toHaveBeenCalledExactlyOnceWith(offramp("tr_returned"));
      expect(sardineCustomer).toHaveBeenCalledExactlyOnceWith(screened("tr_returned"));

      sendPushNotificationMock.mockClear();
      vi.mocked(segment.track).mockClear();
      sardineCustomer.mockClear();
      const late = await transfer("tr_returned", "payment_processed", {
        initial_amount: "3",
        final_amount: "2.97",
        source_tx_hash: deposit,
      });
      expect(late.status).toBe(200);
      await expect(late.json()).resolves.toStrictEqual({ code: "ok" });
      await expect(recorded("tr_returned")).resolves.toStrictEqual({
        credentialId: "bridge-test",
        hashes: [deposit],
        payload: { type: "offramp", provider: "bridge", status: "CANCELLED", currency: "USD" },
      });
      expect(captureException).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith(withdrawn("tr_returned"));
      expect(segment.track).toHaveBeenCalledExactlyOnceWith(offramp("tr_returned"));
      expect(sardineCustomer).toHaveBeenCalledExactlyOnceWith(screened("tr_returned"));
    });

    it("keeps a returned cash-out on a late funding event", async () => {
      await deliver("tr_returned", "returned", { initial_amount: "3", final_amount: "0", source_tx_hash: deposit });

      await deliver("tr_returned", "funds_received", {
        initial_amount: "3",
        final_amount: "2.97",
        source_tx_hash: deposit,
      });

      await expect(recorded("tr_returned")).resolves.toStrictEqual({
        credentialId: "bridge-test",
        hashes: [deposit],
        payload: { type: "offramp", provider: "bridge", status: "CANCELLED", currency: "USD" },
      });
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith(funded("tr_returned"));
      expect(captureException).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sardineCustomer).not.toHaveBeenCalled();
    });

    it("stores the deposit hash in lowercase", async () => {
      await deliver("tr_pending", "funds_received", {
        initial_amount: "3",
        final_amount: "2.97",
        source_tx_hash: `0x${deposit.slice(2).toUpperCase()}`,
      });

      await expect(recorded("tr_pending")).resolves.toStrictEqual({
        credentialId: "bridge-test",
        hashes: [deposit],
        payload: { type: "offramp", provider: "bridge", status: "ACTIVE", currency: "USD" },
      });
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith(funded("tr_pending"));
      expect(captureException).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sardineCustomer).not.toHaveBeenCalled();
    });

    it("records the outcome of a known cash-out without its deposit", async () => {
      await deliver("tr_pending", "funds_received", {
        initial_amount: "3",
        final_amount: "2.97",
        source_tx_hash: deposit,
      });
      await deliver("tr_pending", "payment_processed", { initial_amount: "3", final_amount: "2.97" });

      await expect(recorded("tr_pending")).resolves.toStrictEqual({
        credentialId: "bridge-test",
        hashes: [deposit],
        payload: { type: "offramp", provider: "bridge", status: "COMPLETED", currency: "USD", amount: 2.97 },
      });
      expect(sendPushNotificationMock.mock.calls).toStrictEqual([[funded("tr_pending")], [withdrawn("tr_pending")]]);
      expect(segment.track).toHaveBeenCalledExactlyOnceWith(offramp("tr_pending"));
      expect(sardineCustomer).toHaveBeenCalledExactlyOnceWith(screened("tr_pending"));
      expect(captureException).not.toHaveBeenCalled();
    });

    it("keeps an outcome that arrives before its deposit", async () => {
      await deliver("tr_pending", "payment_processed", { initial_amount: "3", final_amount: "2.97" });
      await deliver("tr_pending", "funds_received", {
        initial_amount: "3",
        final_amount: "2.97",
        source_tx_hash: deposit,
      });

      await expect(recorded("tr_pending")).resolves.toStrictEqual({
        credentialId: "bridge-test",
        hashes: [deposit],
        payload: { type: "offramp", provider: "bridge", status: "COMPLETED", currency: "USD", amount: 2.97 },
      });
      expect(sendPushNotificationMock.mock.calls).toStrictEqual([[withdrawn("tr_pending")], [funded("tr_pending")]]);
      expect(segment.track).toHaveBeenCalledExactlyOnceWith(offramp("tr_pending"));
      expect(sardineCustomer).toHaveBeenCalledExactlyOnceWith(screened("tr_pending"));
      expect(captureException).not.toHaveBeenCalled();
    });

    it("keeps the paid amount on a later update without its receipt", async () => {
      await deliver("tr_pending", "payment_processed", {
        initial_amount: "3",
        final_amount: "2.97",
        source_tx_hash: deposit,
      });
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith(withdrawn("tr_pending"));
      expect(segment.track).toHaveBeenCalledExactlyOnceWith(offramp("tr_pending"));
      expect(sardineCustomer).toHaveBeenCalledExactlyOnceWith(screened("tr_pending"));
      sendPushNotificationMock.mockClear();
      vi.mocked(segment.track).mockClear();
      sardineCustomer.mockClear();

      const response = await transfer("tr_pending", "payment_processed");

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });

      await expect(recorded("tr_pending")).resolves.toStrictEqual({
        credentialId: "bridge-test",
        hashes: [deposit],
        payload: { type: "offramp", provider: "bridge", status: "COMPLETED", currency: "USD", amount: 2.97 },
      });
      expect(captureException).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sardineCustomer).not.toHaveBeenCalled();
    });

    it("reports a completed cash-out recorded without its receipt", async () => {
      const response = await transfer("tr_pending", "payment_processed");

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      await expect(recorded("tr_pending")).resolves.toStrictEqual({
        credentialId: "bridge-test",
        hashes: [],
        payload: { type: "offramp", provider: "bridge", status: "COMPLETED", currency: "USD" },
      });
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sardineCustomer).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "ValiError" }), {
        level: "error",
        contexts: { offramp: { id: "tr_pending", provider: "bridge" } },
      });
    });

    it("skips a transfer without its deposit", async () => {
      const events = await listen(account);
      await deliver("tr_pending", "funds_received", { initial_amount: "3", final_amount: "2.97" });

      await expect(recorded("tr_pending")).resolves.toBeUndefined();
      await flush();
      expect(events).toHaveBeenCalledExactlyOnceWith("ramp");
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith(funded("tr_pending"));
      expect(captureException).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sardineCustomer).not.toHaveBeenCalled();
    });

    it("fails a cash-out it can't record so bridge retries it", async () => {
      const spans: ReturnType<typeof spanToJSON>[] = [];
      const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
      onTestFinished(() => off?.());
      vi.spyOn(database, "insert").mockReturnValueOnce({
        values: () => ({
          onConflictDoUpdate: () => ({ returning: () => Promise.reject(new Error("database down")) }),
        }),
      } as never);

      await expect(
        transfer("tr_pending", "funds_received", {
          initial_amount: "3",
          final_amount: "2.97",
          source_tx_hash: deposit,
        }),
      ).resolves.toHaveProperty("status", 500);
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sardineCustomer).not.toHaveBeenCalled();
      await expect(recorded("tr_pending")).resolves.toBeUndefined();
      expect(
        spans
          .filter(({ attributes }) => String(attributes["sentry.op"]).startsWith("bridge."))
          .map(({ attributes, status, trace_id: trace }) => ({
            op: attributes["sentry.op"],
            status: attributes["sentry.status.message"] ?? status,
            trace,
            ramp: attributes["ramp.id"],
          })),
      ).toStrictEqual([
        {
          op: "bridge.transfer.funds_received",
          status: "internal_error",
          trace: keccak256(toBytes("tr_pending")).slice(2, 34),
          ramp: "tr_pending",
        },
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });
  });

  it("captures transfer funds_received notification errors", async () => {
    const error = new Error("push failed");
    vi.spyOn(segment, "track").mockReturnValue();
    sendPushNotificationMock.mockRejectedValueOnce(error);
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(transferFundsReceived) },
      json: transferFundsReceived as never,
    });

    await vi.waitUntil(() => vi.mocked(captureException).mock.calls.some(([captured]) => captured === error));

    expect(captureException).toHaveBeenCalledWith(error, { level: "error" });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(segment.track).not.toHaveBeenCalled();
  });

  it("captures transfer payment_processed notification errors", async () => {
    const error = new Error("push failed");
    vi.spyOn(segment, "track").mockReturnValue();
    sendPushNotificationMock.mockRejectedValueOnce(error);
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(transferProcessed) },
      json: transferProcessed as never,
    });

    await vi.waitUntil(() => vi.mocked(captureException).mock.calls.some(([captured]) => captured === error));

    expect(captureException).toHaveBeenCalledWith(error, { level: "error" });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(segment.track).toHaveBeenCalledExactlyOnceWith({
      userId: account,
      event: "Offramp",
      messageId: v5("https://exact.ly/bridge-transfer/tr_123/payment_processed", v5.URL),
      properties: { currency: "usd", amount: 2.97, provider: "bridge", source: null, usdcAmount: 3 },
    });
  });

  it("returns 200 without tracking for transfer non-payment_processed state", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const sendPushNotification = sendPushNotificationMock;
    const payload = {
      ...transferProcessed,
      event_object: { ...transferProcessed.event_object, state: "payment_submitted" },
    };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(segment.track).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns 200 without tracking for transfer without external_account_id", async () => {
    const spans: ReturnType<typeof spanToJSON>[] = [];
    const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
    onTestFinished(() => off?.());
    vi.spyOn(segment, "track").mockReturnValue();
    const sendPushNotification = sendPushNotificationMock;
    const payload = {
      ...transferProcessed,
      event_object: {
        ...transferProcessed.event_object,
        destination: { ...transferProcessed.event_object.destination, external_account_id: null },
      },
    };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(segment.track).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
    expect(spans.filter(({ attributes }) => String(attributes["sentry.op"]).startsWith("bridge."))).toStrictEqual([]);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns 200 without tracking for transfer payment_processed without receipt", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const sendPushNotification = sendPushNotificationMock;
    const { receipt: _receipt, ...rest } = transferProcessed.event_object;
    const payload = { ...transferProcessed, event_object: rest };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(segment.track).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns 200 with credential not found for transfer with unknown on_behalf_of", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const sendPushNotification = sendPushNotificationMock;
    const payload = {
      ...transferProcessed,
      event_object: { ...transferProcessed.event_object, on_behalf_of: "unknown-customer" },
    };
    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "credential not found" });
    expect(segment.track).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "credential not found" }),
      { level: "error", contexts: { details: { bridgeId: "unknown-customer" } } },
    );
  });

  it("traces every webhook of a ramp in one trace", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const spans: ReturnType<typeof spanToJSON>[] = [];
    const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
    onTestFinished(() => off?.());
    const deposit = { ...fundsScheduled, event_object: { ...fundsScheduled.event_object, deposit_id: "deposit_123" } };

    const responses = await Promise.all(
      [
        deposit,
        fundsReceived,
        { ...deposit, event_object: { ...deposit.event_object, type: "in_review" } },
        paymentSubmitted,
        paymentProcessed,
        { ...deposit, event_object: { ...deposit.event_object, type: "refund" } },
        drain,
        { ...drain, event_object: { ...drain.event_object, state: "payment_processed" } },
        transferFundsReceived,
        transferProcessed,
      ].map((payload) =>
        appClient.index.$post({
          header: { "x-webhook-signature": createSignature(payload) },
          json: payload as never,
        }),
      ),
    );

    expect(responses.map(({ status }) => status)).toStrictEqual([200, 200, 200, 200, 200, 200, 200, 200, 200, 200]);
    expect(
      spans
        .filter(({ attributes }) => String(attributes["sentry.op"]).startsWith("bridge."))
        .map(({ attributes, name, status, trace_id: trace }) => ({
          description: name,
          op: attributes["sentry.op"],
          status: attributes["sentry.status.message"] ?? status,
          trace,
          data: attributes["ramp.id"],
        }))
        .toSorted((a, b) => String(a.op).localeCompare(String(b.op))),
    ).toStrictEqual(
      [
        ["deposit", "deposit_123", "funds_received"],
        ["deposit", "deposit_123", "funds_scheduled"],
        ["deposit", "deposit_123", "in_review"],
        ["deposit", "deposit_123", "payment_processed"],
        ["deposit", "deposit_123", "payment_submitted"],
        ["deposit", "deposit_123", "refund"],
        ["drain", "drain_123", "payment_processed"],
        ["drain", "drain_123", "payment_submitted"],
        ["transfer", "tr_123", "funds_received"],
        ["transfer", "tr_123", "payment_processed"],
      ].map(([kind, id = "", status]) => ({
        description: `bridge.${kind}.${status}`,
        op: `bridge.${kind}.${status}`,
        status: "ok",
        trace: keccak256(toBytes(id)).slice(2, 34),
        data: id,
      })),
    );
  });

  it("tracks onramp for payment_processed with a null deposit id", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const spans: ReturnType<typeof spanToJSON>[] = [];
    const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
    onTestFinished(() => off?.());
    const payload = { ...paymentProcessed, event_object: { ...paymentProcessed.event_object, deposit_id: null } };

    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(segment.track).toHaveBeenCalledExactlyOnceWith({
      userId: account,
      event: "Onramp",
      properties: { currency: "usd", amount: 1000, provider: "bridge", source: null, usdcAmount: 995 },
    });
    expect(spans.filter(({ attributes }) => String(attributes["sentry.op"]).startsWith("bridge."))).toStrictEqual([]);
  });

  it("marks the ramp span when the webhook fails", async () => {
    const spans: ReturnType<typeof spanToJSON>[] = [];
    const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
    onTestFinished(() => off?.());
    vi.spyOn(
      Reflect.getPrototypeOf(database.query.credentials) as typeof database.query.credentials,
      "findFirst",
    ).mockRejectedValueOnce(new Error("database down"));

    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(drain) },
      json: drain as never,
    });

    expect(response.status).toBe(500);
    expect(
      spans
        .filter(({ attributes }) => String(attributes["sentry.op"]).startsWith("bridge."))
        .map(({ attributes, name, status, trace_id: trace }) => ({
          description: name,
          op: attributes["sentry.op"],
          status: attributes["sentry.status.message"] ?? status,
          trace,
          ramp: attributes["ramp.id"],
        })),
    ).toStrictEqual([
      {
        description: "bridge.drain.payment_submitted",
        op: "bridge.drain.payment_submitted",
        status: "internal_error",
        trace: keccak256(toBytes("drain_123")).slice(2, 34),
        ramp: "drain_123",
      },
    ]);
    expect(sendPushNotificationMock).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("skips the ramp trace without a sentry client", async () => {
    vi.spyOn(segment, "track").mockReturnValue();
    const spans: ReturnType<typeof spanToJSON>[] = [];
    const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
    onTestFinished(() => off?.());
    vi.mocked(getClient).mockReturnValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined -- typed mock

    const response = await appClient.index.$post({
      header: { "x-webhook-signature": createSignature(drain) },
      json: drain as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
      userId: account,
      headings: t("Deposited funds"),
      contents: t("{{amount}} {{asset}} deposited", { amount: f("500"), asset: "USDC" }),
      idempotencyKey: v5("https://exact.ly/bridge-drain/drain_123/payment_submitted", v5.URL),
    });
    expect(segment.track).toHaveBeenCalledExactlyOnceWith({
      userId: account,
      event: "Onramp",
      properties: { currency: "usdc", amount: 500, provider: "bridge", source: null, usdcAmount: 500 },
    });
    expect(spans.filter(({ attributes }) => String(attributes["sentry.op"]).startsWith("bridge."))).toStrictEqual([]);
    expect(captureException).not.toHaveBeenCalled();
  });

  function funded(id: string) {
    return {
      userId: account,
      headings: t("Withdrawal in progress"),
      contents: t("Your funds are on the way to your bank"),
      idempotencyKey: v5(`https://exact.ly/bridge-transfer/${id}/funds_received`, v5.URL),
      topic: `bridge-transfer/${id}`,
    };
  }
  function withdrawn(id: string, amount = "2.97") {
    return {
      userId: account,
      headings: t("Withdraw completed"),
      contents: t("{{amount}} {{asset}} withdrawn", { amount: f(amount), asset: "USD" }),
      idempotencyKey: v5(`https://exact.ly/bridge-transfer/${id}/payment_processed`, v5.URL),
      topic: `bridge-transfer/${id}`,
    };
  }
  function offramp(id: string, amount = "2.97") {
    return {
      userId: account,
      event: "Offramp",
      messageId: v5(`https://exact.ly/bridge-transfer/${id}/payment_processed`, v5.URL),
      properties: { currency: "usd", amount: Number(amount), provider: "bridge", source: null, usdcAmount: 3 },
    };
  }

  function screened(id: string, amount = "2.97") {
    return {
      flow: {
        id: v5(`https://exact.ly/sardine/bridge-offramp/${id}`, v5.URL),
        name: "bridge offramp",
        type: "transaction",
      },
      sessionKey: v5(`https://exact.ly/sardine/bridge-offramp/${id}`, v5.URL),
      checkpoints: ["aml"],
      customer: { id: "bridge-test" },
      transaction: {
        id,
        actionType: "sell",
        amount: 3,
        currencyCode: "USD",
        sentAmount: 3,
        sentCurrencyCode: "USD",
        receivedAmount: Number(amount),
        receivedCurrencyCode: "USD",
        itemCategory: "USDC",
        paymentMethod: { type: "crypto", crypto: { assetSymbol: "USDC", address: account } },
      },
    };
  }
});

const testSigningKey = createPrivateKey(`-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDh/1AC4d9nGevP
7Fe6a+bdoegChtT5oBKMGfR3RRUpvm0YB3vrn4hzunJARZzGOMAfXFD+VV2mDSfL
RCtZlJUUhZmbiMS3SBr9taIH/kWdKT04cRjDIi/ORQentVl/Y/Ea5PcsbG2T/K/+
wydmUTadSS48BVq3Hi3owDr6O+MsANPcuHdgjOV/zsZ3w92h9jjzhLpgm17ImRPu
e18j5L/hfIXNA3tvWxJ0sFIKy6v6NzcyJvS1JBKvyZR/1MatwHnJEaMQ/tMmAyHs
98iYRuqVfWHLwnuPt2lhjEZdlxRC5Mv752731D3LEb/SgWsT0gvCphklJw6VwC6V
8gKR68lhAgMBAAECggEANITelSzke9M8R7+Gy53TsuGzRxMKX1BhvwkxFJ6LQn4s
YA8tLx6N2UcU0fbbbf02OJN9hv1TnAkmnEglQtYSpwg9IDXycR1imF8jXnQqvVEe
FwXBWWeScH7+Pm0YdVBGcZeQEVTJSkDIrY2wlEh/RqIBCpW79R4gURyLGCferRS8
W8qkeDstuc+sf43vlYkmUyqfsDAsSo8QCX5cjKJq+XjF62pXs8Si9IDKnMB4wg/t
925lX+gppQ/0w8K5yl4Y1lG4qS3ZcieqYyR8G00brIvye4RkDIVAnEpSt/IGlVBd
Y9RJx2YuxPxJnwKmM6lPegNvdrua5A+pfRgjKkbl+QKBgQDxT5StHoVHvfa3jw3G
ZXlOW8Tumcwp2RYRO/PX8MEC0G6W5QRDJuIa2im//vIaEv0svlvMfdiSHjRsjFjR
L0rKKMJi7FsgVqoofNtX9XgkVt1bdl29HCIc/PTczOO2F3Gj2hP8zSVotuT2yppm
DMobWvIPWhLkdWdXv85zI8AyRwKBgQDvwRif4n5jjE0CcyRwZlRxXIg+s9FRD7qA
7E/Sln9rx84rne6x1+oLp4GkvtjFdswK7wfS44bpmplT3F0a9aMMxjib+NOpIMBX
FW3XaMvmhgkqAtjVbkiHoqJjcTjJyqXobEuAfkHw9kVZiEA4l4/4r7sj8fToAXFj
R3iTUrQTFwKBgQCMXRcFUDCEl5nwEdUYZyQVkUnO5EUevniYk7/2BsOuiGEbgqFl
EjQJHIeWd4yJ4CvGIAAzxav46nrh/Q0YuKKPTwArHIKxH9ggbugDlPRKZwChWAuU
mc26AOXJnaCC5cYjYhGoRggRjflHGHiRDbVuDgupJGLC4wu2vgovbUc5twKBgQCN
wmCq+KK+fZBzKF2dUAQR2yJ74JqdEW23GQLBg1boBYXz6DfgU8gBCBPxsx4881cG
B/taSEnXCiAqo5sxe5fiz7ldD60mzUSsuPDvcvlM3mfAvVo0KDcea50UqzdmqTmb
yZyC5yRaM2Mh4xwF2ie4ZT+Dq2ahX2kJyJKUmUv8FQKBgEkrv3xpZhKCADrNIyhW
LSumwgofMoFHkyDYZUAbdyj9kY3UHErmD0TZQkHEkL721prfPaEFrjHRVfJ1E6eM
WVPBXOPA2xRr1i4K3aETJd42XMrx0PNe3k05Lf/bCLdjaOEvPkdvDJ3s+vltFA+w
wjKVfw0300Nahs8Jfru7MLNR
-----END PRIVATE KEY-----`); // gitleaks:allow test private key

function createSignature(payload: object, timestamp = Date.now()) {
  const body = JSON.stringify(payload);
  const digest = createHash("sha256").update(`${timestamp}.${body}`).digest();
  const signer = createSign("RSA-SHA256");
  signer.update(digest);
  return `t=${timestamp},v0=${signer.sign(testSigningKey, "base64")}`;
}

const fundsReceived = {
  event_type: "virtual_account.activity.created",
  event_object: {
    id: "evt_123",
    type: "funds_received",
    amount: "1000",
    currency: "usd",
    customer_id: "bridgeCustomerId",
    deposit_id: "deposit_123",
  },
};

const fundsScheduled = {
  event_type: "virtual_account.activity.created",
  event_object: { id: "evt_123", type: "funds_scheduled", customer_id: "bridgeCustomerId" },
};

const paymentSubmitted = {
  event_type: "virtual_account.activity.created",
  event_object: {
    id: "evt_123",
    type: "payment_submitted",
    currency: "usd",
    customer_id: "bridgeCustomerId",
    deposit_id: "deposit_123",
    receipt: { initial_amount: "1000" },
  },
};

const paymentProcessed = {
  event_type: "virtual_account.activity.created",
  event_object: {
    id: "evt_123",
    type: "payment_processed",
    currency: "usd",
    customer_id: "bridgeCustomerId",
    deposit_id: "deposit_123",
    receipt: { initial_amount: "1000", final_amount: "995" },
  },
};

const statusTransitioned = {
  event_type: "customer.updated.status_transitioned",
  event_object: { id: "bridgeCustomerId", status: "active" },
};

const drain = {
  event_type: "liquidation_address.drain.updated.status_transitioned",
  event_object: {
    id: "drain_123",
    state: "payment_submitted",
    currency: "usdc",
    customer_id: "bridgeCustomerId",
    receipt: { initial_amount: "500", outgoing_amount: "500" },
  },
};

const transferProcessed = {
  event_type: "transfer.updated.status_transitioned",
  event_object: {
    id: "tr_123",
    on_behalf_of: "bridgeCustomerId",
    state: "payment_processed",
    currency: "usd",
    destination: { payment_rail: "ach", currency: "usd", external_account_id: "ext_123" },
    receipt: { initial_amount: "3", final_amount: "2.97" },
  },
};

const transferFundsReceived = {
  event_type: "transfer.updated.status_transitioned",
  event_object: {
    id: "tr_123",
    on_behalf_of: "bridgeCustomerId",
    state: "funds_received",
    currency: "usd",
    destination: { payment_rail: "ach", currency: "usd", external_account_id: "ext_123" },
  },
};

vi.mock("@sentry/core", { spy: true });

function transfer(id: string, state: string, receipt?: object) {
  const payload = {
    ...transferProcessed,
    event_object: { ...transferProcessed.event_object, id, state, receipt },
  };
  return appClient.index.$post({
    header: { "x-webhook-signature": createSignature(payload) },
    json: payload as never,
  });
}
async function deliver(...args: Parameters<typeof transfer>) {
  const response = await transfer(...args);
  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
}
function recorded(id: string) {
  return database.query.transactions.findFirst({
    columns: { credentialId: true, hashes: true, payload: true },
    where: eq(transactions.id, id),
  });
}
