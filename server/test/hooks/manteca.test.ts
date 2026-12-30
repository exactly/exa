import "../mocks/manteca";
import sendPushNotificationMock from "../mocks/onesignal";
import sardineCustomer from "../mocks/sardine";
import * as segment from "../mocks/segment";
import "../mocks/sentry";

import {
  captureEvent,
  captureException,
  getActiveSpan,
  getClient,
  getIsolationScope,
  logger,
  setUser,
  spanToJSON,
  startSpan,
  type Span,
} from "@sentry/core";
import { captureException as captureRejection } from "@sentry/node";
import { and, eq, inArray, sql } from "drizzle-orm";
import { testClient } from "hono/testing";
import { Redis } from "ioredis";
import { createHmac, randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { v5 } from "uuid";
import {
  hexToBytes,
  keccak256,
  numberToHex,
  padHex,
  parseUnits,
  toBytes,
  zeroAddress,
  zeroHash,
  type Hash,
  type Hex,
} from "viem";
import { entryPoint06Abi, entryPoint06Address } from "viem/account-abstraction";
import { privateKeyToAddress } from "viem/accounts";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import deriveAddress from "@exactly/common/deriveAddress";
import chain, { chains, exaAccountFactoryAddress } from "@exactly/common/generated/chain";

import database, { cards, credentials, transactions } from "../../database";
import createMantecaHook from "../../hooks/manteca";
import t, { f } from "../../i18n";
import createOnesignal from "../../utils/onesignal";
import publicClient from "../../utils/publicClient";
import createManteca, { lastOfframp } from "../../utils/ramps/manteca";
import redis from "../../utils/redis";
import createSardine from "../../utils/sardine";
import createSegment from "../../utils/segment";
import ServiceError from "../../utils/ServiceError";
import createRamp from "../../workers/ramp/queue";
import listen, { flush } from "../events";

const provider = { key: "manteca", url: "https://manteca.test" };
const manteca = createManteca(provider.key, provider.url);
const pay = createRamp(redis);
const mantecaHook = createMantecaHook({
  database,
  manteca,
  mantecaWebhookKey: "manteca",
  onesignal: createOnesignal('{"2f79a35c-8b11-4725-84d8-fc096f3f216e":"onesignal"}'),
  pay,
  redis,
  sardine: createSardine("sardine", "https://sardine.test"),
  segment: createSegment("segment"),
});
const appClient = testClient(mantecaHook.app);

function createSignature(payload: object) {
  return createHmac("sha256", "manteca")
    .update(Buffer.from(JSON.stringify(payload)))
    .digest("hex");
}

describe("manteca hook", () => {
  const owner = privateKeyToAddress(padHex("0xabc"));
  const factory = exaAccountFactoryAddress;
  const account = deriveAddress(factory, { x: padHex(owner), y: zeroHash });
  const userExternalId = account.replace("0x", "");

  beforeAll(async () => {
    await database.insert(credentials).values([
      {
        id: "manteca-test",
        publicKey: new Uint8Array(hexToBytes(owner)),
        account,
        factory,
        pandaId: "mantecaPandaId",
      },
    ]);
    await database.insert(transactions).values(
      [userOpHash, absent].map((id) => ({
        id,
        credentialId: "manteca-test",
        hashes: [zeroHash],
        payload: { type: "pay" as const, bodies: [] },
      })),
    );
  });

  beforeEach(() => {
    vi.spyOn(manteca, "getPaymentLock").mockResolvedValue(null);
    vi.spyOn(manteca, "getRefund").mockResolvedValue(null);
    vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
  });

  beforeEach(() => {
    vi.spyOn(manteca, "convertFiat").mockResolvedValue(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function profile(overrides: object = {}) {
    return {
      addresses: { depositAddresses: {}, knownAddresses: [], withdrawAddresses: [] },
      banking: { accounts: [], addresses: [] },
      creationTime: "2026-12-02T10:00:00.000-03:00",
      email: "user@example.com",
      exchange: "ARGENTINA",
      externalId: userExternalId,
      id: "user123",
      numberId: "456",
      onboarding: {
        BANK_ACCOUNT_DEFINITION: { required: false, status: "PENDING" },
        BASIC_PERSONAL_DATA_DEFINITION: { required: true, status: "COMPLETED" },
        BASIC_PERSONAL_DATA_DEFINITION_VA: { required: false, status: "COMPLETED" },
        EMAIL_VALIDATION: { required: false, status: "PENDING" },
        EXTERNAL_LIVENESS_VALIDATION: { required: false, status: "PENDING" },
        FEP_DOCUMENTATION_VALIDATION: { required: false, status: "PENDING" },
        IDENTITY_DECLARATION: { required: true, status: "COMPLETED" },
        IDENTITY_VALIDATION: { required: true, status: "COMPLETED" },
        IDENTITY_VALIDATION_BUSINESS: { required: false, status: "PENDING" },
        LEGAL_REPRESENTATIVES_ACTIVE: { required: false, status: "PENDING" },
        PEP_DOCUMENTATION_VALIDATION: { required: false, status: "PENDING" },
        POLITICAL_CONSTRAINTS_VALIDATION: { required: true, status: "COMPLETED" },
        SECURITY_VALIDATION: { required: true, status: "COMPLETED" },
        SELFIE_VALIDATION: { required: false, status: "PENDING" },
        SHAREHOLDERS_ACTIVE: { required: false, status: "PENDING" },
        TYC_ACCEPTANCE: { required: false, status: "COMPLETED" },
      },
      platformStatus: { BROKER: "ONBOARDING", CAMBIO: "ONBOARDING", CRIPTO: "ACTIVE", WALLET: "ACTIVE" }, // cspell:ignore CAMBIO CRIPTO
      status: "ACTIVE",
      type: "INDIVIDUAL",
      updatedAt: "2026-12-02T10:00:30.000-03:00",
      ...overrides,
    };
  }

  it("returns 401 with invalid signature on valid payload", async () => {
    const payload = {
      event: "DEPOSIT_DETECTED",
      data: {
        id: "deposit123",
        asset: "ARS",
        amount: "1000",
        userExternalId,
        userNumberId: "456",
        userLegalId: "12345678",
        network: "ARG_FIAT_TRANSFER",
      },
    };
    const wrongSignature = createHmac("sha256", "wrong-key")
      .update(Buffer.from(JSON.stringify(payload)))
      .digest("hex");
    const response = await appClient.index.$post({
      header: { "md-webhook-signature": wrongSignature },
      json: payload as never,
    });

    expect(response.status).toBe(401);
  });

  it("returns 401 with invalid signature on bad payload", async () => {
    const payload = { event: "UNKNOWN_EVENT", data: {} };
    const response = await appClient.index.$post({
      header: {
        "md-webhook-signature": createHmac("sha256", "wrong-key").update(JSON.stringify(payload)).digest("hex"),
      },
      json: payload as never,
    });

    expect(response.status).toBe(401);
  });

  it("returns 200 with bad payload", async () => {
    const payload = { event: "UNKNOWN_EVENT", data: {} };
    const response = await appClient.index.$post({
      header: { "md-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
  });

  it("returns ok for USER_STATUS_UPDATE deprecated event", async () => {
    const payload = { event: "USER_STATUS_UPDATE", data: { userExternalId } };
    const response = await appClient.index.$post({
      header: { "md-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "deprecated" });
  });

  it("returns ok for SYSTEM_NOTICE without type", async () => {
    vi.mocked(captureEvent).mockReturnValueOnce("event");
    const payload = { event: "SYSTEM_NOTICE", data: { message: "system notice" } };
    const response = await appClient.index.$post({
      header: { "md-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
      message: "MantecaSystemNotice",
      level: "info",
      fingerprint: ["{{ default }}", "null"],
      contexts: { details: { type: null, entityType: null, entity: null } },
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["SYNTHETIC", "SYNTHETIC_EXPIRED", { id: "synthetic123", externalId: "external123", userExternalId: "account123" }],
    ["DEPOSIT", "FLAGGED_AS_RISKY", { id: "deposit123", externalId: null, userExternalId: "account123" }],
    ["WITHDRAW", "NETWORK_CONGESTION", { id: "withdraw123" }],
    ["DEPOSIT", "WAITING_CONFIRMATIONS", undefined],
    [null, null, null],
  ])("captures a %s system notice of %s without personal data", async (entityType, type, entity) => {
    vi.mocked(captureEvent).mockReturnValueOnce("event");
    const payload = {
      event: "SYSTEM_NOTICE",
      data: { entityType, entity: entity && { ...entity, userLegalId: "20300000003" }, type, message: "notice" },
    };
    const response = await appClient.index.$post({
      header: { "md-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
      message: "MantecaSystemNotice",
      level: "info",
      fingerprint: ["{{ default }}", String(type)],
      contexts: { details: { entityType, entity: entity ?? null, type } },
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["a text", "notice", { type: null, entityType: null, entity: null }],
    ["no data", undefined, { type: null, entityType: null, entity: null }],
    [
      "an unexpected entity",
      { entityType: "DEPOSIT", type: "FLAGGED_AS_RISKY", entity: { id: 1, userLegalId: "20300000003" } },
      { entityType: "DEPOSIT", type: "FLAGGED_AS_RISKY", entity: null },
    ],
    [
      "unexpected types",
      { entityType: 1, type: { userLegalId: "20300000003" }, entity: "20300000003" },
      { entityType: null, type: null, entity: null },
    ],
  ])("captures a system notice with %s without the raw data", async (_, data, details) => {
    vi.mocked(captureEvent).mockReturnValueOnce("event");
    const payload = { event: "SYSTEM_NOTICE", data };
    const response = await appClient.index.$post({
      header: { "md-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
      message: "MantecaSystemNotice",
      level: "info",
      fingerprint: ["{{ default }}", String(details.type)],
      contexts: { details },
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["USER_BLOCKED", "ARGENTINA", { platform: "GENERAL", expirationDate: "2027-03-21T00:00:00.000Z" }],
    ["USER_BLOCKED", undefined, { platform: "WALLET", expirationDate: null }],
    ["USER_UNBLOCKED", "BRAZIL", { platform: "QR" }],
  ])("captures a %s notice without personal data", async (type, exchange, details) => {
    vi.mocked(captureEvent).mockReturnValueOnce("event");
    const payload = {
      event: "COMPLIANCE_NOTICE",
      data: {
        legalId: "20300000003",
        exchange,
        type,
        message: "the user with legal id 20300000003 changed",
        payload: details,
      },
    };
    const response = await appClient.index.$post({
      header: { "md-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
      message: "MantecaComplianceNotice",
      level: "info",
      fingerprint: ["{{ default }}", type],
      contexts: { details: { type, ...(exchange && { exchange }), ...details } },
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["an unknown type", "USER_REVIEWED", { platform: "GENERAL" }, {}],
    ["a known type of unexpected shape", "USER_BLOCKED", "GENERAL", {}],
    ["a limit update of unexpected shape", "OPERATION_LIMIT_UPDATED", "GENERAL", { tags: { legalId: true } }],
  ])("captures a compliance notice of %s with its type and exchange", async (_, type, details, extra) => {
    vi.mocked(captureEvent).mockReturnValueOnce("event");
    const payload = {
      event: "COMPLIANCE_NOTICE",
      data: {
        type,
        exchange: "ARGENTINA",
        legalId: "20300000003",
        message: "the user with legal id 20300000003 changed",
        payload: details,
      },
    };
    const response = await appClient.index.$post({
      header: { "md-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
      message: "MantecaComplianceNotice",
      level: "info",
      fingerprint: ["{{ default }}", type],
      contexts: { details: { type, exchange: "ARGENTINA" } },
      ...extra,
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["number", { limit: 1000, operatedAmount: 900 }],
    ["string", { limit: "1000", operatedAmount: "900" }],
  ])("reports a CLOSE_TO_OPERATION_LIMIT notice with %s amounts", async (_, amounts) => {
    vi.mocked(captureEvent).mockReturnValueOnce("event");
    const payload = {
      event: "COMPLIANCE_NOTICE",
      data: {
        type: "CLOSE_TO_OPERATION_LIMIT",
        exchange: "ARGENTINA",
        legalId: "12345678",
        message: "close to limit",
        payload: { ...amounts, timeframe: "YEAR", type: "EXCHANGE" },
      },
    };
    const response = await appClient.index.$post({
      header: { "md-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
      message: "MantecaComplianceNotice",
      level: "info",
      fingerprint: ["{{ default }}", "CLOSE_TO_OPERATION_LIMIT"],
      contexts: { details: { type: "CLOSE_TO_OPERATION_LIMIT", exchange: "ARGENTINA", ...amounts, timeframe: "YEAR" } },
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["with", { legalId: "12345678" }, true],
    ["without", {}, false],
  ])("reports an OPERATION_LIMIT_UPDATED notice %s legal id", async (_, extra, legalId) => {
    vi.mocked(captureEvent).mockReturnValueOnce("event");
    const payload = {
      event: "COMPLIANCE_NOTICE",
      data: {
        type: "OPERATION_LIMIT_UPDATED",
        exchange: "ARGENTINA",
        message: "limit updated",
        payload: {
          expirationTime: "2024-12-31T23:59:59Z",
          limitAction: "INCREASE",
          timeframe: "MONTHLY",
          updateReason: "compliance review",
        },
        ...extra,
      },
    };
    const response = await appClient.index.$post({
      header: { "md-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
      message: "MantecaComplianceNotice",
      level: "info",
      fingerprint: ["{{ default }}", "OPERATION_LIMIT_UPDATED"],
      contexts: { details: { type: "OPERATION_LIMIT_UPDATED", exchange: "ARGENTINA", ...payload.data.payload } },
      tags: { legalId },
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  describe("pay trace", () => {
    const code = randomUUID();
    const traceId = code.replaceAll("-", "");
    const reference = padHex("0x7ace", { size: 32 });
    const withdraw = {
      event: "WITHDRAW_STATUS_UPDATE",
      data: {
        amount: "1.0",
        asset: "USDC",
        creationTime: "2026-11-24T10:04:20.034-03:00",
        destination: account,
        externalId: `refund-${reference}`,
        filledAmount: "1.0",
        id: "6b058b534f2bf5256e10c47f",
        legalEntity: "WALLET_ARG",
        network: "BASE",
        numberId: "100071577",
        status: "EXECUTED",
        updatedAt: "2026-11-24T10:04:36.172-03:00",
        userExternalId: "Exactly-argentina",
        userId: "6adff39f0ee31861fc20cdaf",
        userNumberId: "100114168",
      },
    };

    const refund = {
      event: "PAYMENT_REFUND",
      data: {
        amount: "5000.00",
        asset: "ARS",
        partial: false,
        paymentExternalId: reference,
        paymentNumberId: "98765",
        refundReason: "Refund",
        refundedAt: "2026-02-21T15:35:00.000Z",
        userId: "64a1b2c3d4e5f6a7b8c9d0e2",
        userNumberId: "12345",
      },
    };

    beforeEach(() =>
      database
        .insert(transactions)
        .values({
          id: reference,
          credentialId: "manteca-test",
          hashes: [reference],
          payload: { type: "pay", bodies: [] },
        })
        .onConflictDoNothing(),
    );
    afterEach(() => pay.getJob(reference).then((job) => job?.remove()));

    it("sends a webhook of a payment in the trace of its lock code", async () => {
      await pay.enqueue({ account, code, timestamp: Math.floor(Date.now() / 1000) }, reference, 3_600_000);
      const update = {
        event: "SYNTHETIC_STATUS_UPDATE",
        data: { id: "synthetic", externalId: reference, status: "COMPLETED", type: "QR3_PAYMENT" },
      };
      const ended: Span[] = [];
      const off = getClient()?.on("spanEnd", (span) => ended.push(span));

      const [request, status] = await startSpan({ name: "manteca request" }, async (span) => {
        const response = await appClient.index.$post({
          header: { "md-webhook-signature": createSignature(update) },
          json: update as never,
        });
        return [span, response.status] as const;
      });
      await vi.waitFor(() =>
        expect(ended.map((span) => spanToJSON(span).description)).toContain("synthetic completed"),
      );
      off?.();

      expect(status).toBe(200);
      const webhook = ended.find((span) => spanToJSON(span).description === "synthetic completed");
      expect(webhook && spanToJSON(webhook)).toMatchObject({
        trace_id: traceId,
        parent_span_id: traceId.slice(16),
        op: "pay.hook",
        data: expect.objectContaining({
          "pay.code": code,
          "pay.userOpHash": reference,
          "http.response.status_code": 200,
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
      expect(logger.info).toHaveBeenCalledWith("pay hook", {
        "pay.code": code,
        "pay.userOpHash": reference,
        "pay.hook": "synthetic completed",
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("publishes the refund of a pay to its account with the status of its webhook", async () => {
      await pay.enqueue({ account, code, timestamp: Math.floor(Date.now() / 1000) }, reference, 3_600_000);
      const getRefund = vi.spyOn(manteca, "getRefund");
      const events = await listen(account);

      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(withdraw) },
        json: withdraw as never,
      });

      expect(response.status).toBe(200);
      await vi.waitFor(() =>
        expect(events).toHaveBeenCalledExactlyOnceWith("pay", { userOpHash: reference, status: "REFUNDED" }),
      );
      expect(getRefund).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
    });

    it("reads the refund of a pay when its webhook is pending", async () => {
      await pay.enqueue({ account, code, timestamp: Math.floor(Date.now() / 1000) }, reference, 3_600_000);
      const getRefund = vi.spyOn(manteca, "getRefund").mockResolvedValueOnce({ status: "EXECUTED" } as never);
      const events = await listen(account);
      const pending = { ...withdraw, data: { ...withdraw.data, status: "PENDING" } };

      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(pending) },
        json: pending as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      await vi.waitFor(() =>
        expect(events).toHaveBeenCalledExactlyOnceWith("pay", { userOpHash: reference, status: "REFUNDED" }),
      );
      expect(getRefund).toHaveBeenCalledExactlyOnceWith(reference);
    });

    it("reads the refund of a cancelled synthetic without reading the synthetic", async () => {
      await pay.enqueue({ account, code, timestamp: Math.floor(Date.now() / 1000) }, reference, 3_600_000);
      const getSynthetic = vi.spyOn(manteca, "getSynthetic");
      const getRefund = vi.spyOn(manteca, "getRefund").mockResolvedValueOnce({ status: "EXECUTED" } as never);
      const events = await listen(account);
      const update = {
        event: "SYNTHETIC_STATUS_UPDATE",
        data: {
          id: "synthetic",
          externalId: reference,
          status: "CANCELLED",
          type: "QR3_PAYMENT",
          stages: { "1": { stageType: "WITHDRAW", errors: ["P4: Payment blocked by receiver"] } },
        },
      };

      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(update) },
        json: update as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      await vi.waitFor(() =>
        expect(events).toHaveBeenCalledExactlyOnceWith("pay", {
          userOpHash: reference,
          status: "REFUNDED",
          reason: "P4",
        }),
      );
      expect(getSynthetic).not.toHaveBeenCalled();
      expect(getRefund).toHaveBeenCalledExactlyOnceWith(reference);
    });

    it.each([
      ["without stages", {}],
      ["without a failure code", { stages: { "1": { stageType: "WITHDRAW", errors: null } } }],
    ])("reads the synthetic of a cancellation %s", async (_, stages) => {
      await pay.enqueue({ account, code, timestamp: Math.floor(Date.now() / 1000) }, reference, 3_600_000);
      const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce({
        id: "synthetic",
        status: "CANCELLED",
        stages: { "1": { stageType: "WITHDRAW", errors: ["P2: Payment rejected"] } },
      } as never);
      vi.spyOn(manteca, "getRefund").mockResolvedValueOnce({ status: "EXECUTED" } as never);
      const events = await listen(account);
      const update = {
        event: "SYNTHETIC_STATUS_UPDATE",
        data: { id: "synthetic", externalId: reference, status: "CANCELLED", type: "QR3_PAYMENT", ...stages },
      };

      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(update) },
        json: update as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      await vi.waitFor(() =>
        expect(events).toHaveBeenCalledExactlyOnceWith("pay", {
          userOpHash: reference,
          status: "REFUNDED",
          reason: "P2",
        }),
      );
      expect(getSynthetic).toHaveBeenCalledWith(reference);
    });

    it("publishes the synthetic of a pay to its account without reading it", async () => {
      await pay.enqueue({ account, code, timestamp: Math.floor(Date.now() / 1000) }, reference, 3_600_000);
      const getSynthetic = vi.spyOn(manteca, "getSynthetic");
      const events = await listen(account);
      const update = {
        event: "SYNTHETIC_STATUS_UPDATE",
        data: { id: "synthetic", externalId: reference, status: "COMPLETED", type: "QR3_PAYMENT" },
      };

      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(update) },
        json: update as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      await vi.waitFor(() =>
        expect(events).toHaveBeenCalledExactlyOnceWith("pay", {
          userOpHash: reference,
          id: "synthetic",
          status: "COMPLETED",
        }),
      );
      expect(getSynthetic).not.toHaveBeenCalled();
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: "MantecaSyntheticStatusUpdate",
          level: "info",
          contexts: expect.objectContaining({ details: update.data }) as unknown,
        }),
      );
    });

    it.each([
      [
        "with its merchant",
        { amount: "5000.5", currency: "ARS", merchant: " Ricardo Fort ", usd: "5" },
        t("You paid {{amount}} to {{merchant}}", { amount: f("5000.5", "ARS"), merchant: "Ricardo Fort" }),
      ],
      [
        "without its merchant",
        { amount: "25", currency: "BRL", merchant: " ", usd: "5" },
        t("You paid {{amount}}", { amount: f("25", "BRL") }),
      ],
      ["without its lock", undefined, t("Your payment went through")],
    ])("notifies the account of a completed pay %s", async (_, payment, contents) => {
      await pay.enqueue(
        { account, code, timestamp: Math.floor(Date.now() / 1000), ...(payment && { payment }) },
        reference,
        3_600_000,
      );
      const events = await listen(account);
      const update = {
        event: "SYNTHETIC_STATUS_UPDATE",
        data: { id: "synthetic", externalId: reference, status: "COMPLETED", type: "QR3_PAYMENT" },
      };

      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(update) },
        json: update as never,
      });

      expect(response.status).toBe(200);
      await vi.waitFor(() =>
        expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
          userId: account,
          headings: t("Payment completed"),
          contents,
          data: { userOpHash: reference },
          idempotencyKey: v5(`https://exact.ly/pay/${reference}/completed`, v5.URL),
        }),
      );
      await vi.waitFor(() =>
        expect(events).toHaveBeenCalledExactlyOnceWith("pay", {
          userOpHash: reference,
          id: "synthetic",
          status: "COMPLETED",
        }),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it("notifies the account of a pay whose refund manteca cancelled", async () => {
      await pay.enqueue({ account, code, timestamp: Math.floor(Date.now() / 1000) }, reference, 3_600_000);
      const events = await listen(account);
      const cancelled = { ...withdraw, data: { ...withdraw.data, status: "CANCELLED" } };

      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(cancelled) },
        json: cancelled as never,
      });

      expect(response.status).toBe(200);
      await vi.waitFor(() =>
        expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
          userId: account,
          headings: t("The payment failed"),
          contents: t("Contact support to recover your funds."),
          data: { userOpHash: reference },
          idempotencyKey: v5(`https://exact.ly/pay/${reference}/stuck`, v5.URL),
        }),
      );
      await vi.waitFor(() =>
        expect(events).toHaveBeenCalledExactlyOnceWith("pay", { userOpHash: reference, status: "EXPIRED" }),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it("notifies the account of a pay manteca cancelled without a refund to send", async () => {
      await pay.enqueue({ account, code, amount: "0", timestamp: Math.floor(Date.now() / 1000) }, reference, 3_600_000);
      const events = await listen(account);
      const update = {
        event: "SYNTHETIC_STATUS_UPDATE",
        data: {
          id: "synthetic",
          externalId: reference,
          status: "CANCELLED",
          type: "QR3_PAYMENT",
          stages: { "1": { stageType: "WITHDRAW", errors: ["P4: Payment blocked by receiver"] } },
        },
      };

      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(update) },
        json: update as never,
      });

      expect(response.status).toBe(200);
      await vi.waitFor(() =>
        expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
          userId: account,
          headings: t("The payment failed"),
          contents: t("Contact support to recover your funds."),
          data: { userOpHash: reference },
          idempotencyKey: v5(`https://exact.ly/pay/${reference}/stuck`, v5.URL),
        }),
      );
      await vi.waitFor(() =>
        expect(events).toHaveBeenCalledExactlyOnceWith("pay", {
          userOpHash: reference,
          id: "synthetic",
          status: "CANCELLED",
          reason: "P4",
        }),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["the recipient refunded", { details: { refundedByRecipient: true } }],
      ["a merchant refund stage", { stages: { "1": { stageType: "REFUND", internalRefund: false } } }],
    ])("pushes nothing for the cancelled synthetic of a pay %s", async (_, merchant) => {
      await pay.enqueue({ account, code, amount: "0", timestamp: Math.floor(Date.now() / 1000) }, reference, 3_600_000);
      const events = await listen(account);
      const update = {
        event: "SYNTHETIC_STATUS_UPDATE",
        data: { id: "synthetic", externalId: reference, status: "CANCELLED", type: "QR3_PAYMENT", ...merchant },
      };

      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(update) },
        json: update as never,
      });

      expect(response.status).toBe(200);
      await vi.waitFor(() =>
        expect(events).toHaveBeenCalledExactlyOnceWith("pay", { userOpHash: reference, status: "EXPIRED" }),
      );
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["the recipient refunded", { details: { refundedByRecipient: true } }],
      ["a merchant refund stage", { stages: { "1": { stageType: "REFUND", internalRefund: false } } }],
    ])("pushes nothing for a withdraw of a cancelled pay %s", async (_, merchant) => {
      await pay.enqueue({ account, code, amount: "0", timestamp: Math.floor(Date.now() / 1000) }, reference, 3_600_000);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce({
        id: "synthetic",
        numberId: "1",
        externalId: reference,
        status: "CANCELLED",
        type: "QR3_PAYMENT",
        ...merchant,
      });
      const events = await listen(account);
      const update = { ...withdraw, data: { ...withdraw.data, externalId: reference, status: "CANCELLED" } };

      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(update) },
        json: update as never,
      });

      expect(response.status).toBe(200);
      await vi.waitFor(() =>
        expect(events).toHaveBeenCalledExactlyOnceWith("pay", {
          userOpHash: reference,
          id: "synthetic",
          status: "CANCELLED",
        }),
      );
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("notifies the account of a cancelled refund of a pay the merchant refunded", async () => {
      await pay.enqueue({ account, code, amount: "0", timestamp: Math.floor(Date.now() / 1000) }, reference, 3_600_000);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce({
        id: "synthetic",
        numberId: "1",
        externalId: reference,
        status: "CANCELLED",
        type: "QR3_PAYMENT",
        details: { refundedByRecipient: true },
      });
      const events = await listen(account);
      const update = { ...withdraw, data: { ...withdraw.data, status: "CANCELLED" } };

      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(update) },
        json: update as never,
      });

      expect(response.status).toBe(200);
      await vi.waitFor(() =>
        expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
          userId: account,
          headings: t("The payment failed"),
          contents: t("Contact support to recover your funds."),
          data: { userOpHash: reference },
          idempotencyKey: v5(`https://exact.ly/pay/${reference}/stuck`, v5.URL),
        }),
      );
      expect(events).toHaveBeenCalledExactlyOnceWith("pay", { userOpHash: reference, status: "EXPIRED" });
    });

    it("notifies the account of a pay manteca failed while its refund is pending", async () => {
      await pay.enqueue({ account, code, timestamp: Math.floor(Date.now() / 1000) }, reference, 3_600_000);
      vi.spyOn(manteca, "getRefund").mockResolvedValueOnce({ status: "PENDING" } as never);
      const events = await listen(account);
      const update = {
        event: "SYNTHETIC_STATUS_UPDATE",
        data: {
          id: "synthetic",
          externalId: reference,
          status: "CANCELLED",
          type: "QR3_PAYMENT",
          stages: { "1": { stageType: "WITHDRAW", errors: ["P4: Payment blocked by receiver"] } },
        },
      };

      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(update) },
        json: update as never,
      });

      expect(response.status).toBe(200);
      await vi.waitFor(() =>
        expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
          userId: account,
          headings: t("Refund in progress"),
          contents: t("Your funds are on the way back to your account."),
          data: { userOpHash: reference },
          idempotencyKey: v5(`https://exact.ly/pay/${reference}/refunding`, v5.URL),
        }),
      );
      await vi.waitFor(() =>
        expect(events).toHaveBeenCalledExactlyOnceWith("pay", {
          userOpHash: reference,
          status: "REFUNDING",
          reason: "P4",
        }),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it("publishes a completed pay when its push fails", async () => {
      await pay.enqueue({ account, code, timestamp: Math.floor(Date.now() / 1000) }, reference, 3_600_000);
      const error = new Error("onesignal down");
      sendPushNotificationMock.mockRejectedValueOnce(error);
      const events = await listen(account);
      const update = {
        event: "SYNTHETIC_STATUS_UPDATE",
        data: { id: "synthetic", externalId: reference, status: "COMPLETED", type: "QR3_PAYMENT" },
      };

      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(update) },
        json: update as never,
      });

      expect(response.status).toBe(200);
      await vi.waitFor(() =>
        expect(events).toHaveBeenCalledExactlyOnceWith("pay", {
          userOpHash: reference,
          id: "synthetic",
          status: "COMPLETED",
        }),
      );
      await vi.waitFor(() => expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" }));
    });

    it("reads the pay of a refund synthetic instead of sending its status", async () => {
      await pay.enqueue({ account, code, timestamp: Math.floor(Date.now() / 1000) }, reference, 3_600_000);
      const getSynthetic = vi.spyOn(manteca, "getSynthetic");
      const events = await listen(account);
      const update = {
        event: "SYNTHETIC_STATUS_UPDATE",
        data: { id: "refund", externalId: `refund-${reference}`, status: "COMPLETED", type: "QR3_PAYMENT" },
      };

      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(update) },
        json: update as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      await vi.waitFor(() =>
        expect(events).toHaveBeenCalledExactlyOnceWith("pay", { userOpHash: reference, status: "REFUNDING" }),
      );
      expect(getSynthetic).toHaveBeenCalledWith(reference);
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: "MantecaSyntheticStatusUpdate",
          level: "info",
          contexts: expect.objectContaining({ details: update.data }) as unknown,
        }),
      );
      expect(segment.track).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("answers a webhook of a payment before a slow check read and sends its span after", async () => {
      await pay.enqueue({ account, code, timestamp: Math.floor(Date.now() / 1000) }, reference, 3_600_000);
      const read = Promise.withResolvers<boolean>();
      interceptJobRead(reference, (job) => read.promise.then(job));
      const ended: Span[] = [];
      const off = getClient()?.on("spanEnd", (span) => ended.push(span));

      const [request, status] = await startSpan({ name: "manteca request" }, async (span) => {
        const response = await appClient.index.$post({
          header: { "md-webhook-signature": createSignature(withdraw) },
          json: withdraw as never,
        });
        return [span, response.status] as const;
      });
      const answered = ended.map((span) => spanToJSON(span).description);
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now + 5000);
      read.resolve(true);
      await vi.waitFor(() =>
        expect(ended.map((span) => spanToJSON(span).description)).toContain("refund withdraw executed"),
      );
      clock.mockRestore();
      off?.();

      expect(status).toBe(200);
      expect(answered).not.toContain("refund withdraw executed");
      const webhook = ended
        .map((span) => spanToJSON(span))
        .find(({ description }) => description === "refund withdraw executed");
      expect(webhook).toMatchObject({
        trace_id: traceId,
        parent_span_id: traceId.slice(16),
        op: "pay.hook",
        links: [
          {
            trace_id: request.spanContext().traceId,
            span_id: request.spanContext().spanId,
            sampled: true,
            attributes: { "sentry.link.type": "request" },
          },
        ],
      });
      expect(webhook?.timestamp).toBeLessThanOrEqual(now / 1000);
      expect((webhook?.timestamp ?? Infinity) - (webhook?.start_timestamp ?? 0)).toBeLessThan(1);
      expect(logger.info).toHaveBeenCalledExactlyOnceWith("pay hook", {
        "pay.code": code,
        "pay.userOpHash": reference,
        "pay.hook": "refund withdraw executed",
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("reports a payment webhook span that fails after the answer", async () => {
      await pay.enqueue({ account, code, timestamp: Math.floor(Date.now() / 1000) }, reference, 3_600_000);
      const read = Promise.withResolvers<boolean>();
      interceptJobRead(reference, (job) => read.promise.then(job));
      const events = await listen(account);
      const error = new Error("log down");
      const ended: Span[] = [];
      const off = getClient()?.on("spanEnd", (span) => ended.push(span));

      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(withdraw) },
        json: withdraw as never,
      });
      vi.mocked(logger.info).mockImplementationOnce(() => {
        throw error;
      });
      read.resolve(true);

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      await vi.waitFor(() => expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "warning" }));
      off?.();
      expect(ended.map((span) => spanToJSON(span).description)).toContain("refund withdraw executed");
      await vi.waitFor(() =>
        expect(events).toHaveBeenCalledExactlyOnceWith("pay", { userOpHash: reference, status: "REFUNDED" }),
      );
    });

    it("reports a payment webhook span that fails before the answer", async () => {
      await pay.enqueue({ account, code, timestamp: Math.floor(Date.now() / 1000) }, reference, 3_600_000);
      vi.spyOn(manteca, "getRefund").mockResolvedValueOnce(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce(null);
      const error = new Error("log down");
      vi.mocked(logger.info).mockImplementationOnce(() => {
        throw error;
      });
      const events = await listen(account);
      const ended: Span[] = [];
      const off = getClient()?.on("spanEnd", (span) => ended.push(span));

      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(refund) },
        json: refund as never,
      });
      off?.();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "warning" });
      expect(ended.map((span) => spanToJSON(span).description)).toContain("refund");
      await vi.waitFor(() =>
        expect(events).toHaveBeenCalledExactlyOnceWith("pay", { userOpHash: reference, status: "REFUNDING" }),
      );
    });

    it("answers a webhook of a payment whose check read fails outside any payment trace", async () => {
      await pay.enqueue({ account, code, timestamp: Math.floor(Date.now() / 1000) }, reference, 3_600_000);
      interceptJobRead(reference, () => Promise.reject(new Error("redis down")));
      const ended: Span[] = [];
      const off = getClient()?.on("spanEnd", (span) => ended.push(span));

      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(withdraw) },
        json: withdraw as never,
      });
      off?.();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(ended.map((span) => spanToJSON(span).description)).not.toContain("refund withdraw executed");
      expect(logger.info).not.toHaveBeenCalledWith("pay hook", expect.anything());
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("redis down"), { level: "warning" });
    });

    it("handles a webhook of a payment without a check outside any payment trace", async () => {
      const ended: Span[] = [];
      const off = getClient()?.on("spanEnd", (span) => ended.push(span));

      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(withdraw) },
        json: withdraw as never,
      });
      off?.();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(ended.map((span) => spanToJSON(span).description)).not.toContain("refund withdraw executed");
      expect(logger.info).not.toHaveBeenCalledWith("pay hook", expect.anything());
      expect(captureException).not.toHaveBeenCalled();
    });

    it("reads the check of a payment refund once", async () => {
      await pay.enqueue({ account, code, timestamp: Math.floor(Date.now() / 1000) }, reference, 3_600_000);
      const getJob = vi.spyOn(pay, "getJob");
      vi.spyOn(manteca, "getRefund").mockResolvedValueOnce(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce(null);
      const events = await listen(account);

      const ended: Span[] = [];
      const off = getClient()?.on("spanEnd", (span) => ended.push(span));

      const [request, status] = await startSpan({ name: "manteca request" }, async (span) => {
        const response = await appClient.index.$post({
          header: { "md-webhook-signature": createSignature(refund) },
          json: refund as never,
        });
        return [span, response.status] as const;
      });
      off?.();

      expect(status).toBe(200);
      expect(getJob).toHaveBeenCalledExactlyOnceWith(reference);
      expect(logger.info).toHaveBeenCalledExactlyOnceWith("pay hook", {
        "pay.code": code,
        "pay.userOpHash": reference,
        "pay.hook": "refund",
      });
      const webhook = ended.find((span) => spanToJSON(span).description === "refund");
      expect(webhook && spanToJSON(webhook).trace_id).toBe(traceId);
      expect(spanToJSON(request).links).toStrictEqual([
        {
          trace_id: traceId,
          span_id: webhook?.spanContext().spanId,
          sampled: true,
          attributes: { "sentry.link.type": "pay" },
        },
      ]);
      await vi.waitFor(() =>
        expect(events).toHaveBeenCalledExactlyOnceWith("pay", { userOpHash: reference, status: "REFUNDING" }),
      );
    });
  });

  it("returns ok for PAYMENT_REFUND", async () => {
    vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
    const getRefund = vi.spyOn(manteca, "getRefund");
    const getSynthetic = vi.spyOn(manteca, "getSynthetic");
    const payload = {
      event: "PAYMENT_REFUND",
      data: {
        refundId: "9b1c8e7a-2f4d-4a6b-8c3e-1d5f7a9b0c2d",
        amount: "5000.00",
        totalAmount: "10000.00",
        asset: "ARS",
        amountToRefund: "4.00",
        totalAmountToRefund: "8.00",
        assetToRefund: "USDT",
        paymentNumberId: "98765",
        paymentExternalId: "my-external-ref-001",
        networkId: "xxx-xxx-xxx-xxx",
        refundReason: "Refund",
        partial: true,
        refundedAt: "2026-02-21T15:35:00.000Z",
        userId: "64a1b2c3d4e5f6a7b8c9d0e2",
        userNumberId: "12345",
        userExternalId: "ext-001",
      },
    };
    const response = await appClient.index.$post({
      header: { "md-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: "MantecaPaymentRefund",
        level: "error",
        tags: {},
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        contexts: expect.objectContaining({
          details: {
            amount: "5000.00",
            amountToRefund: "4.00",
            asset: "ARS",
            assetToRefund: "USDT",
            partial: true,
            paymentExternalId: "my-external-ref-001",
            paymentNumberId: "98765",
            refundId: "9b1c8e7a-2f4d-4a6b-8c3e-1d5f7a9b0c2d",
            refundReason: "Refund",
            refundedAt: "2026-02-21T15:35:00.000Z",
            userId: "64a1b2c3d4e5f6a7b8c9d0e2",
            userNumberId: "12345",
          },
        }),
      }),
    );
    expect(captureException).not.toHaveBeenCalled();
    expect(getRefund).not.toHaveBeenCalled();
    expect(getSynthetic).not.toHaveBeenCalled();
    expect(manteca.withdrawBalance).not.toHaveBeenCalled();
    expect(setUser).not.toHaveBeenCalled();
  });

  it("finds the account, withdraw and synthetic of a payment refund by the user operation hash", async () => {
    const request = vi.spyOn(publicClient, "request");
    const getRefund = vi
      .spyOn(manteca, "getRefund")
      .mockResolvedValueOnce({ id: "6b058b534f2bf5256e10c47f", numberId: "1", amount: "5.92", status: "PENDING" });
    const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce(null);
    const getMinimum = vi.spyOn(manteca, "getMinimum");
    await pay.enqueue({ account, code: "code", timestamp: Math.floor(Date.now() / 1000) }, userOpHash, 3_600_000);
    const payload = {
      event: "PAYMENT_REFUND",
      data: {
        amount: "4128.09",
        amountToRefund: "5.92562980",
        asset: "ARS",
        assetToRefund: "USDC",
        networkId: "e49507ed-33f0-4189-a67c-f232f446d33f",
        partial: false,
        paymentExternalId: `0x${userOpHash.slice(2).toUpperCase()}`,
        paymentNumberId: "70516",
        paymentRefundedAmount: "4128.09",
        paymentTotalRefundedAmount: "4128.09",
        refundId: "AAA:e49507ed-33f0-4189-a67c-f232f446d33f:4128.09",
        refundReason: "User initiated refund",
        refundedAt: "2026-11-11T14:16:04.288-03:00",
        totalAmount: "4128.09",
        totalAmountToRefund: "5.92562980",
        userExternalId: "Exactly-argentina",
        userId: "6adff39f0ee31861fc20cdaf",
        userNumberId: "100114168",
      },
    };
    const events = await listen(account);
    const response = await appClient.index
      .$post({ header: { "md-webhook-signature": createSignature(payload) }, json: payload as never })
      .finally(() => pay.getJob(userOpHash).then((job) => job?.remove()));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("pay", { userOpHash, status: "REFUNDING" }));
    expect(request).toHaveBeenCalledExactlyOnceWith(receiptQuery, { dedupe: true });
    expect(getRefund).toHaveBeenCalledExactlyOnceWith(userOpHash);
    expect(getSynthetic).toHaveBeenCalledExactlyOnceWith(userOpHash);
    expect(getMinimum).not.toHaveBeenCalled();
    expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
    expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: "MantecaPaymentRefund",
        level: "error",
        tags: { automatic: "none", synthetic: "none", withdraw: "PENDING" },
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        contexts: expect.objectContaining({
          withdraw: { id: "6b058b534f2bf5256e10c47f", amount: "5.92" },
          details: {
            amount: "4128.09",
            amountToRefund: "5.92562980",
            asset: "ARS",
            assetToRefund: "USDC",
            partial: false,
            paymentExternalId: `0x${userOpHash.slice(2).toUpperCase()}`,
            paymentNumberId: "70516",
            refundId: "AAA:e49507ed-33f0-4189-a67c-f232f446d33f:4128.09",
            refundReason: "User initiated refund",
            refundedAt: "2026-11-11T14:16:04.288-03:00",
            userId: "6adff39f0ee31861fc20cdaf",
            userNumberId: "100114168",
          },
        }),
      }),
    );
    expect(captureException).not.toHaveBeenCalled();
  });

  it("pushes nothing for a merchant refund of a completed pay", async () => {
    vi.spyOn(manteca, "getRefund").mockResolvedValueOnce(null);
    vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce({
      id: "synthetic",
      numberId: "1",
      externalId: userOpHash,
      status: "COMPLETED",
      type: "QR3_PAYMENT",
    });
    await pay.enqueue(
      {
        account,
        code: "code",
        timestamp: Math.floor(Date.now() / 1000),
        payment: { amount: "4128.09", currency: "ARS", merchant: "Ricardo Fort", usd: "5.92" },
      },
      userOpHash,
      3_600_000,
    );
    const payload = {
      event: "PAYMENT_REFUND",
      data: {
        amount: "4128.09",
        amountToRefund: "5.92562980",
        asset: "ARS",
        assetToRefund: "USDC",
        networkId: "e49507ed-33f0-4189-a67c-f232f446d33f",
        partial: false,
        paymentExternalId: userOpHash,
        paymentNumberId: "70516",
        paymentRefundedAmount: "4128.09",
        paymentTotalRefundedAmount: "4128.09",
        refundId: "BBB:e49507ed-33f0-4189-a67c-f232f446d33f:4128.09",
        refundReason: "Merchant refund",
        refundedAt: "2026-11-11T14:16:04.288-03:00",
        totalAmount: "4128.09",
        totalAmountToRefund: "5.92562980",
        userExternalId: "Exactly-argentina",
        userId: "6adff39f0ee31861fc20cdaf",
        userNumberId: "100114168",
      },
    };
    const events = await listen(account);
    const response = await appClient.index
      .$post({ header: { "md-webhook-signature": createSignature(payload) }, json: payload as never })
      .finally(() => pay.getJob(userOpHash).then((job) => job?.remove()));

    expect(response.status).toBe(200);
    await vi.waitFor(() =>
      expect(events).toHaveBeenCalledExactlyOnceWith("pay", { userOpHash, id: "synthetic", status: "COMPLETED" }),
    );
    expect(sendPushNotificationMock).not.toHaveBeenCalled();
  });

  it("captures a payment refund when the lookups fail", async () => {
    const error = new Error("bundler down");
    const unavailable = new Error("manteca down");
    const missing = new Error("synthetic down");
    vi.spyOn(publicClient, "request").mockRejectedValueOnce(error);
    vi.spyOn(manteca, "getRefund").mockRejectedValueOnce(unavailable);
    vi.spyOn(manteca, "getSynthetic").mockRejectedValueOnce(missing);
    const payload = {
      event: "PAYMENT_REFUND",
      data: {
        amount: "4128.09",
        asset: "ARS",
        partial: false,
        paymentExternalId: userOpHash,
        paymentNumberId: "70516",
        refundReason: "User initiated refund",
        refundedAt: "2026-11-11T14:16:04.288-03:00",
        userId: "6adff39f0ee31861fc20cdaf",
        userNumberId: "100114168",
      },
    };
    const response = await appClient.index.$post({
      header: { "md-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(captureException).toHaveBeenCalledTimes(3);
    expect(captureException).toHaveBeenCalledWith(error, { level: "warning" });
    expect(captureException).toHaveBeenCalledWith(unavailable, { level: "warning" });
    expect(captureException).toHaveBeenCalledWith(missing, { level: "warning" });
    expect(setUser).not.toHaveBeenCalled();
    expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: "MantecaPaymentRefund",
        level: "error",
        tags: { automatic: "unavailable", synthetic: "unavailable", withdraw: "unavailable" },
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        contexts: expect.objectContaining({ details: payload.data }),
      }),
    );
  });

  it("tags a payment refund without withdraw, synthetic or automatic refund", async () => {
    const request = vi.spyOn(publicClient, "request");
    const getRefund = vi.spyOn(manteca, "getRefund").mockResolvedValueOnce(null);
    const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce(null);
    const payload = {
      event: "PAYMENT_REFUND",
      data: {
        amount: "4128.09",
        asset: "ARS",
        partial: false,
        paymentExternalId: absent,
        paymentNumberId: "70516",
        refundReason: "User initiated refund",
        refundedAt: "2026-11-11T14:16:04.288-03:00",
        userId: "6adff39f0ee31861fc20cdaf",
        userNumberId: "100114168",
      },
    };
    const response = await appClient.index.$post({
      header: { "md-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(request).toHaveBeenCalledExactlyOnceWith(absentQuery, { dedupe: true });
    expect(getRefund).toHaveBeenCalledExactlyOnceWith(absent);
    expect(getSynthetic).toHaveBeenCalledExactlyOnceWith(absent);
    expect(captureException).not.toHaveBeenCalled();
    expect(setUser).not.toHaveBeenCalled();
    expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: "MantecaPaymentRefund",
        level: "error",
        tags: { automatic: "none", synthetic: "none", withdraw: "none" },
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        contexts: expect.objectContaining({ details: payload.data }),
      }),
    );
  });

  it("does not look up a payment refund without external id", async () => {
    const request = vi.spyOn(publicClient, "request");
    const getRefund = vi.spyOn(manteca, "getRefund");
    const getSynthetic = vi.spyOn(manteca, "getSynthetic");
    const payload = {
      event: "PAYMENT_REFUND",
      data: {
        amount: "4128.09",
        asset: "ARS",
        paymentNumberId: "70516",
        refundReason: "User initiated refund",
        partial: false,
        refundedAt: "2026-11-11T14:16:04.288-03:00",
        userId: "6adff39f0ee31861fc20cdaf",
        userNumberId: "100114168",
      },
    };
    const response = await appClient.index.$post({
      header: { "md-webhook-signature": createSignature(payload) },
      json: payload as never,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    expect(request).not.toHaveBeenCalled();
    expect(getRefund).not.toHaveBeenCalled();
    expect(getSynthetic).not.toHaveBeenCalled();
    expect(setUser).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: "MantecaPaymentRefund",
        level: "error",
        tags: {},
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        contexts: expect.objectContaining({ details: payload.data }),
      }),
    );
  });

  describe("when a payment refund finds the automatic refund", () => {
    const payload = {
      event: "PAYMENT_REFUND",
      data: {
        amount: "4128.09",
        asset: "ARS",
        partial: false,
        paymentExternalId: absent,
        paymentNumberId: "70516",
        refundReason: "User initiated refund",
        refundedAt: "2026-11-11T14:16:04.288-03:00",
        userId: "6adff39f0ee31861fc20cdaf",
        userNumberId: "100114168",
      },
    };

    it("tags it pending while the check is open", async () => {
      vi.spyOn(manteca, "getRefund").mockResolvedValueOnce(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce(null);
      const getMinimum = vi.spyOn(manteca, "getMinimum");
      vi.mocked(captureEvent).mockReturnValueOnce("");
      await pay.enqueue(
        { account, amount: "2449218", code: "code", timestamp: Math.floor(Date.now() / 1000) },
        absent,
        3_600_000,
      );

      const events = await listen(account);
      const response = await appClient.index
        .$post({ header: { "md-webhook-signature": createSignature(payload) }, json: payload as never })
        .finally(() => pay.getJob(absent).then((job) => job?.remove()));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      await vi.waitFor(() =>
        expect(events).toHaveBeenCalledExactlyOnceWith("pay", { userOpHash: absent, status: "REFUNDING" }),
      );
      expect(getMinimum).not.toHaveBeenCalled();
      expect(setUser).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
        message: "MantecaPaymentRefund",
        level: "error",
        tags: { automatic: "pending", synthetic: "none", withdraw: "none" },
        contexts: { details: payload.data },
      });
    });

    it("tags it pending for a cancelled synthetic while the check is open", async () => {
      vi.spyOn(manteca, "getRefund").mockResolvedValueOnce(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce({
        id: "6af4a2b4f66675b8af775fbe",
        numberId: "1",
        status: "CANCELLED",
        type: "QR3_PAYMENT",
      });
      const getMinimum = vi.spyOn(manteca, "getMinimum");
      vi.mocked(captureEvent).mockReturnValueOnce("");
      await pay.enqueue(
        { account, amount: "2449218", code: "code", timestamp: Math.floor(Date.now() / 1000) },
        absent,
        3_600_000,
      );

      const events = await listen(account);
      const response = await appClient.index
        .$post({ header: { "md-webhook-signature": createSignature(payload) }, json: payload as never })
        .finally(() => pay.getJob(absent).then((job) => job?.remove()));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      await vi.waitFor(() =>
        expect(events).toHaveBeenCalledExactlyOnceWith("pay", { userOpHash: absent, status: "REFUNDING" }),
      );
      expect(getMinimum).not.toHaveBeenCalled();
      expect(setUser).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
        message: "MantecaPaymentRefund",
        level: "error",
        tags: { automatic: "pending", synthetic: "CANCELLED", withdraw: "none" },
        contexts: { details: payload.data },
      });
    });

    it("tags it none for an active synthetic while the check is open", async () => {
      vi.spyOn(manteca, "getRefund").mockResolvedValueOnce(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce({
        id: "6af4a2b4f66675b8af775fbe",
        numberId: "1",
        status: "ACTIVE",
        type: "QR3_PAYMENT",
      });
      const getMinimum = vi.spyOn(manteca, "getMinimum");
      vi.mocked(captureEvent).mockReturnValueOnce("");
      await pay.enqueue(
        { account, amount: "2449218", code: "code", timestamp: Math.floor(Date.now() / 1000) },
        absent,
        3_600_000,
      );

      const events = await listen(account);
      const response = await appClient.index
        .$post({ header: { "md-webhook-signature": createSignature(payload) }, json: payload as never })
        .finally(() => pay.getJob(absent).then((job) => job?.remove()));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      await vi.waitFor(() =>
        expect(events).toHaveBeenCalledExactlyOnceWith("pay", {
          userOpHash: absent,
          id: "6af4a2b4f66675b8af775fbe",
          status: "ACTIVE",
        }),
      );
      expect(getMinimum).not.toHaveBeenCalled();
      expect(setUser).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
        message: "MantecaPaymentRefund",
        level: "error",
        tags: { automatic: "none", synthetic: "ACTIVE", withdraw: "none" },
        contexts: { details: payload.data },
      });
    });

    it.each(["STARTING", "ACTIVE", "WAITING"] as const)(
      "tags it none for synthetic %s while the withdraw fails",
      async (status) => {
        const error = new Error("withdraw down");
        vi.spyOn(manteca, "getRefund").mockRejectedValueOnce(error);
        vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce({
          id: "6af4a2b4f66675b8af775fbe",
          numberId: "1",
          status,
          type: "QR3_PAYMENT",
        });
        const getMinimum = vi.spyOn(manteca, "getMinimum");
        vi.mocked(captureEvent).mockReturnValueOnce("");

        const response = await appClient.index.$post({
          header: { "md-webhook-signature": createSignature(payload) },
          json: payload as never,
        });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(getMinimum).not.toHaveBeenCalled();
        expect(setUser).not.toHaveBeenCalled();
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "warning" });
        expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
          message: "MantecaPaymentRefund",
          level: "error",
          tags: { automatic: "none", synthetic: status, withdraw: "unavailable" },
          contexts: { details: payload.data },
        });
      },
    );

    it("tags it unavailable for a cancelled synthetic while the withdraw fails", async () => {
      const error = new Error("withdraw down");
      vi.spyOn(manteca, "getRefund").mockRejectedValueOnce(error);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce({
        id: "6af4a2b4f66675b8af775fbe",
        numberId: "1",
        status: "CANCELLED",
        type: "QR3_PAYMENT",
      });
      const getMinimum = vi.spyOn(manteca, "getMinimum");
      vi.mocked(captureEvent).mockReturnValueOnce("");

      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(getMinimum).not.toHaveBeenCalled();
      expect(setUser).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "warning" });
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
        message: "MantecaPaymentRefund",
        level: "error",
        tags: { automatic: "unavailable", synthetic: "CANCELLED", withdraw: "unavailable" },
        contexts: { details: payload.data },
      });
    });

    it("tags it none for a pending withdraw while the check is open", async () => {
      vi.spyOn(manteca, "getRefund").mockResolvedValueOnce({
        id: "6b058b534f2bf5256e10c47f",
        numberId: "1",
        amount: "2.44",
        status: "PENDING",
      });
      vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce(null);
      const getMinimum = vi.spyOn(manteca, "getMinimum");
      vi.mocked(captureEvent).mockReturnValueOnce("");
      await pay.enqueue(
        { account, amount: "2449218", code: "code", timestamp: Math.floor(Date.now() / 1000) },
        absent,
        3_600_000,
      );

      const events = await listen(account);
      const response = await appClient.index
        .$post({ header: { "md-webhook-signature": createSignature(payload) }, json: payload as never })
        .finally(() => pay.getJob(absent).then((job) => job?.remove()));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      await vi.waitFor(() =>
        expect(events).toHaveBeenCalledExactlyOnceWith("pay", { userOpHash: absent, status: "REFUNDING" }),
      );
      expect(getMinimum).not.toHaveBeenCalled();
      expect(setUser).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
        message: "MantecaPaymentRefund",
        level: "error",
        tags: { automatic: "none", synthetic: "none", withdraw: "PENDING" },
        contexts: { details: payload.data, withdraw: { id: "6b058b534f2bf5256e10c47f", amount: "2.44" } },
      });
    });

    it("tags it none for a pending withdraw while the synthetic fails", async () => {
      const error = new Error("synthetic down");
      vi.spyOn(manteca, "getRefund").mockResolvedValueOnce({
        id: "6b058b534f2bf5256e10c47f",
        numberId: "1",
        amount: "2.44",
        status: "PENDING",
      });
      vi.spyOn(manteca, "getSynthetic").mockRejectedValueOnce(error);
      const getMinimum = vi.spyOn(manteca, "getMinimum");
      vi.mocked(captureEvent).mockReturnValueOnce("");
      await pay.enqueue(
        { account, amount: "2449218", code: "code", timestamp: Math.floor(Date.now() / 1000) },
        absent,
        3_600_000,
      );

      const events = await listen(account);
      const response = await appClient.index
        .$post({ header: { "md-webhook-signature": createSignature(payload) }, json: payload as never })
        .finally(() => pay.getJob(absent).then((job) => job?.remove()));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      await vi.waitFor(() =>
        expect(events).toHaveBeenCalledExactlyOnceWith("pay", { userOpHash: absent, status: "REFUNDING" }),
      );
      expect(getMinimum).not.toHaveBeenCalled();
      expect(setUser).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "warning" });
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
        message: "MantecaPaymentRefund",
        level: "error",
        tags: { automatic: "none", synthetic: "unavailable", withdraw: "PENDING" },
        contexts: { details: payload.data, withdraw: { id: "6b058b534f2bf5256e10c47f", amount: "2.44" } },
      });
    });

    it("tags it unavailable when only the synthetic fails", async () => {
      const error = new Error("synthetic down");
      vi.spyOn(manteca, "getRefund").mockResolvedValueOnce(null);
      vi.spyOn(manteca, "getSynthetic").mockRejectedValueOnce(error);
      const getMinimum = vi.spyOn(manteca, "getMinimum");
      vi.mocked(captureEvent).mockReturnValueOnce("");
      await pay.enqueue(
        { account, amount: "2449218", code: "code", timestamp: Math.floor(Date.now() / 1000) },
        absent,
        3_600_000,
      );

      const events = await listen(account);
      const response = await appClient.index
        .$post({ header: { "md-webhook-signature": createSignature(payload) }, json: payload as never })
        .finally(() => pay.getJob(absent).then((job) => job?.remove()));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      await vi.waitFor(() =>
        expect(events).toHaveBeenCalledExactlyOnceWith("pay", { userOpHash: absent, status: "REFUNDING" }),
      );
      expect(getMinimum).not.toHaveBeenCalled();
      expect(setUser).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "warning" });
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
        message: "MantecaPaymentRefund",
        level: "error",
        tags: { automatic: "unavailable", synthetic: "unavailable", withdraw: "none" },
        contexts: { details: payload.data },
      });
    });

    it("tags it none for a completed synthetic", async () => {
      vi.spyOn(manteca, "getRefund").mockResolvedValueOnce(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce({
        id: "6af4a2b4f66675b8af775fbe",
        numberId: "1",
        status: "COMPLETED",
        type: "QR3_PAYMENT",
      });
      const getMinimum = vi.spyOn(manteca, "getMinimum");
      vi.mocked(captureEvent).mockReturnValueOnce("");
      await pay.enqueue(
        { account, amount: "2449218", code: "code", timestamp: Math.floor(Date.now() / 1000) },
        absent,
        3_600_000,
      );

      const events = await listen(account);
      const response = await appClient.index
        .$post({ header: { "md-webhook-signature": createSignature(payload) }, json: payload as never })
        .finally(() => pay.getJob(absent).then((job) => job?.remove()));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      await vi.waitFor(() =>
        expect(events).toHaveBeenCalledExactlyOnceWith("pay", {
          userOpHash: absent,
          id: "6af4a2b4f66675b8af775fbe",
          status: "COMPLETED",
        }),
      );
      expect(getMinimum).not.toHaveBeenCalled();
      expect(setUser).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
        message: "MantecaPaymentRefund",
        level: "error",
        tags: { automatic: "none", synthetic: "COMPLETED", withdraw: "none" },
        contexts: { details: payload.data },
      });
    });

    it("tags it none for a completed synthetic while the operation misses the deadline", async () => {
      const request = vi.spyOn(publicClient, "request").mockReturnValueOnce(new Promise<never>(() => undefined));
      vi.spyOn(manteca, "getRefund").mockResolvedValueOnce(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce({
        id: "6af4a2b4f66675b8af775fbe",
        numberId: "1",
        status: "COMPLETED",
        type: "QR3_PAYMENT",
      });
      const getMinimum = vi.spyOn(manteca, "getMinimum");
      vi.mocked(captureEvent).mockReturnValueOnce("");

      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(request).toHaveBeenCalledExactlyOnceWith(absentQuery, { dedupe: true });
      expect(getMinimum).not.toHaveBeenCalled();
      expect(setUser).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
        message: "MantecaPaymentRefund",
        level: "error",
        tags: { automatic: "none", synthetic: "COMPLETED", withdraw: "none" },
        contexts: { details: payload.data, deadline: { missed: ["operation"] } },
      });
    });

    it("tags it none for a completed synthetic while the withdraw fails", async () => {
      const error = new Error("withdraw down");
      vi.spyOn(manteca, "getRefund").mockRejectedValueOnce(error);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce({
        id: "6af4a2b4f66675b8af775fbe",
        numberId: "1",
        status: "COMPLETED",
        type: "QR3_PAYMENT",
      });
      const getMinimum = vi.spyOn(manteca, "getMinimum");
      vi.mocked(captureEvent).mockReturnValueOnce("");

      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(getMinimum).not.toHaveBeenCalled();
      expect(setUser).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "warning" });
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
        message: "MantecaPaymentRefund",
        level: "error",
        tags: { automatic: "none", synthetic: "COMPLETED", withdraw: "unavailable" },
        contexts: { details: payload.data },
      });
    });

    it.each([
      { automatic: "unavailable", synthetic: null },
      {
        automatic: "none",
        synthetic: { id: "6af4a2b4f66675b8af775fbe", numberId: "1", status: "COMPLETED" as const, type: "QR3_PAYMENT" },
      },
    ])("answers and tags it $automatic when the queue never answers", async ({ automatic, synthetic }) => {
      const blocked = redis.duplicate();
      const key = `manteca-test:${randomUUID()}`;
      const held = blocked.blpop(key, 0); // cspell:ignore blpop
      const queue = createRamp(blocked);
      const blockedApp = testClient(
        createMantecaHook({
          database,
          manteca,
          mantecaWebhookKey: "manteca",
          onesignal: createOnesignal('{"2f79a35c-8b11-4725-84d8-fc096f3f216e":"onesignal"}'),
          pay: queue,
          redis,
          sardine: createSardine("sardine", "https://sardine.test"),
          segment: createSegment("segment"),
        }).app,
      );
      vi.spyOn(manteca, "getRefund").mockResolvedValueOnce(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce(synthetic);
      vi.mocked(captureEvent).mockReturnValueOnce("");

      const response = await blockedApp.index
        .$post({ header: { "md-webhook-signature": createSignature(payload) }, json: payload as never })
        .finally(async () => {
          await redis.lpush(key, "release"); // cspell:ignore lpush
          await held;
          await queue.close();
          await blocked.quit();
        });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(setUser).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
        message: "MantecaPaymentRefund",
        level: "error",
        tags: { automatic, synthetic: synthetic?.status ?? "none", withdraw: "none" },
        contexts: { details: payload.data, deadline: { missed: ["check"] } },
      });
    });
  });

  describe("when a synthetic status is updated", () => {
    it("finds the account of a payment by the user operation hash", async () => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
      vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
      const request = vi.spyOn(publicClient, "request");
      const payload = { event: "SYNTHETIC_STATUS_UPDATE", data: { ...refundedSynthetic, externalId: userOpHash } };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(request).toHaveBeenCalledExactlyOnceWith(receiptQuery, { dedupe: true });
      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: "MantecaSyntheticStatusUpdate",
          level: "info",
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          contexts: expect.objectContaining({
            details: { id: "6af4a2b4f66675b8af775fbe", externalId: userOpHash, status: "WAITING", type: "QR3_PAYMENT" },
          }),
        }),
      );
      expect(captureException).not.toHaveBeenCalled();
      expect(manteca.withdrawBalance).not.toHaveBeenCalled();
      expect(manteca.convertBalanceToUsdc).not.toHaveBeenCalled();
    });

    it("captures a payment when the account lookup fails", async () => {
      const error = new Error("bundler down");
      const request = vi.spyOn(publicClient, "request").mockRejectedValueOnce(error);
      const payload = { event: "SYNTHETIC_STATUS_UPDATE", data: { ...refundedSynthetic, externalId: userOpHash } };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(request).toHaveBeenCalledExactlyOnceWith(receiptQuery, { dedupe: true });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "warning" });
      expect(setUser).not.toHaveBeenCalled();
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: "MantecaSyntheticStatusUpdate",
          level: "info",
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          contexts: expect.objectContaining({
            details: { id: "6af4a2b4f66675b8af775fbe", externalId: userOpHash, status: "WAITING", type: "QR3_PAYMENT" },
          }),
        }),
      );
    });

    it("captures a payment whose user operation is not found", async () => {
      const request = vi.spyOn(publicClient, "request");
      const payload = {
        event: "SYNTHETIC_STATUS_UPDATE",
        data: { ...refundedSynthetic, externalId: absent, status: "CANCELLED", currentStage: 5 },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(request).toHaveBeenCalledExactlyOnceWith(absentQuery, { dedupe: true });
      expect(setUser).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: "MantecaSyntheticStatusUpdate", level: "info" }),
      );
    });

    it("returns ok for a payment", async () => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
      vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
      const payload = {
        event: "SYNTHETIC_STATUS_UPDATE",
        data: {
          id: "65b2c3d4e5f6a7b8c9d0e1f2",
          numberId: "98765",
          externalId: "my-external-ref-001",
          userId: "64a1b2c3d4e5f6a7b8c9d0e2",
          userNumberId: "12345",
          userExternalId: "ext-001",
          sessionId: "session-abc-123",
          status: "COMPLETED",
          type: "QR3_PAYMENT",
          details: {
            depositAddress: "0x1a2b3c4d5e6f...",
            paymentAssetAmount: "15000.00",
            paymentAsset: "ARS",
            paymentAgainstAmount: "12.00",
            paymentAgainst: "USDT",
            paymentPrice: "1250.50",
            priceExpireAt: "2026-02-21T15:30:00.000Z",
            qrType: "QR3",
            nationalId: "2026022100009876",
          },
          currentStage: 2,
          stages: {
            "0": { stageType: "ORDER", asset: "USDT_ARS", operation: "SELL", amount: "12.00" },
            "1": { stageType: "WITHDRAW", asset: "ARS", network: "QR3", amount: "15000.00" },
          },
          creationTime: "2026-02-21T15:25:30.000Z",
          updatedAt: "2026-02-21T15:26:45.000Z",
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: "MantecaSyntheticStatusUpdate",
          level: "info",
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          contexts: expect.objectContaining({
            details: {
              id: "65b2c3d4e5f6a7b8c9d0e1f2",
              externalId: "my-external-ref-001",
              status: "COMPLETED",
              type: "QR3_PAYMENT",
            },
          }),
        }),
      );
      expect(captureException).not.toHaveBeenCalled();
      expect(manteca.withdrawBalance).not.toHaveBeenCalled();
      expect(manteca.convertBalanceToUsdc).not.toHaveBeenCalled();
      expect(setUser).not.toHaveBeenCalled();
    });

    it("returns ok for a waiting payment of the company", async () => {
      const payload = { event: "SYNTHETIC_STATUS_UPDATE", data: refundedSynthetic };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: "MantecaSyntheticStatusUpdate",
          level: "info",
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          contexts: expect.objectContaining({
            details: {
              id: "6af4a2b4f66675b8af775fbe",
              externalId: "exa-sandbox-mwcdqru6-qr3-refund",
              status: "WAITING",
              type: "QR3_PAYMENT",
            },
          }),
        }),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns ok for a synthetic without user external id", async () => {
      const payload = {
        event: "SYNTHETIC_STATUS_UPDATE",
        data: {
          id: "687f839bc536d39525e68a6e",
          numberId: "5987",
          externalId: "ramp-ref-478",
          status: "CANCELLED",
          type: "RAMP_OPERATION",
          currentStage: 4,
          details: { depositAddress: "4310001343800000045110", depositAlias: "COMPANY.ARS", price: "1637.70" },
          userId: "685eba4842d304517432f6c5",
          userNumberId: "100009791",
          creationTime: "2025-07-22T09:27:07.506-03:00",
          updatedAt: "2025-07-22T09:33:19.701-03:00",
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: "MantecaSyntheticStatusUpdate",
          level: "info",
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          contexts: expect.objectContaining({
            details: {
              id: "687f839bc536d39525e68a6e",
              externalId: "ramp-ref-478",
              status: "CANCELLED",
              type: "RAMP_OPERATION",
            },
          }),
        }),
      );
      expect(captureException).not.toHaveBeenCalled();
    });
  });

  describe("when an offramp synthetic is updated", () => {
    const details = {
      id: "synthetic123",
      externalId: "offramp-123",
      status: "CANCELLED",
      type: "RAMP_OPERATION",
    };
    const ramp = {
      id: details.id,
      userExternalId,
      userNumberId: "100117212",
      details: {},
      stages: offrampSynthetic.stages,
    };

    function spies(synthetic: Partial<Awaited<ReturnType<typeof manteca.getRampSynthetic>>> = {}, network = "BASE") {
      return {
        getRampSynthetic: vi.spyOn(manteca, "getRampSynthetic").mockResolvedValue({ ...ramp, ...synthetic }),
        getDeposit: vi.spyOn(manteca, "getDeposit").mockResolvedValue({ network }),
        withdrawBalance: vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true),
      };
    }

    function postSynthetic(data: object = {}) {
      const payload = { event: "SYNTHETIC_STATUS_UPDATE", data: { ...offrampSynthetic, ...data } };
      return appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });
    }

    it.each([
      ["BASE", "with a sell order", offrampSynthetic.stages],
      ["OPTIMISM", "without an order", { "1": offrampSynthetic.stages["1"], "4": offrampSynthetic.stages["4"] }],
    ])("returns the refunded usdc to the account on %s %s", async (network, _, stages) => {
      const { getRampSynthetic, getDeposit, withdrawBalance } = spies({ stages }, network);
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(getRampSynthetic).toHaveBeenCalledExactlyOnceWith(details.id);
      expect(getDeposit).toHaveBeenCalledExactlyOnceWith("6b116e825a21fdb97b14badf");
      expect(withdrawBalance).toHaveBeenCalledExactlyOnceWith("100117212", "USDC", account, {
        amount: "1",
        externalId: "return-synthetic123-CRYPTO_ARG",
        legalEntity: "CRYPTO_ARG",
        network,
      });
      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details } }],
        [{ message: "MantecaOfframpRefund", level: "info", contexts: { details } }],
      ]);
      expect(vi.mocked(captureEvent).mock.invocationCallOrder[1]).toBeLessThan(
        withdrawBalance.mock.invocationCallOrder[0] ?? 0,
      );
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Withdraw canceled"),
        contents: t("{{amount}} USDC is on its way back to your account.", { amount: f("1") }),
        idempotencyKey: v5("https://exact.ly/offramp/synthetic123/CANCELLED", v5.URL),
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["ARS", "Exactly-argentina", chain.id],
      ["BRL", "Exactly-brazil", [...chains.keys()].find((id) => id !== chain.id) ?? chain.id],
    ] as const)(
      "refunds the usdc of an offramp in %s canceled after the withdraw from the company, on its network",
      async (currency, principal, chainId) => {
        const events = await listen(account);
        const { getDeposit, withdrawBalance } = spies({
          stages: { "1": offrampSynthetic.stages["2"], "2": offrampSynthetic.stages["4"] },
        });
        const withdraw = {
          id: "6af4aa45204ef0670ed07817",
          numberId: "100069658",
          userExternalId: principal,
          amount: "2",
          created: true,
          status: "PENDING" as const,
        };
        const refund = vi.spyOn(manteca, "refundPayment").mockResolvedValueOnce(withdraw);
        const topUp = vi.spyOn(manteca, "topUp").mockResolvedValueOnce();
        vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("canceled");
        onTestFinished(async () => {
          await database.delete(transactions).where(eq(transactions.id, "offramp-quoted"));
        });
        await database.insert(transactions).values({
          id: "offramp-quoted",
          credentialId: "manteca-test",
          hashes: [zeroHash],
          payload: { ...quoted, currency, chainId },
        });

        const response = await postSynthetic({ externalId: "offramp-quoted" });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(refund).toHaveBeenCalledExactlyOnceWith("offramp-quoted", account, 2_000_000n, currency, chainId);
        expect(topUp).toHaveBeenCalledExactlyOnceWith("offramp-quoted", 2_000_000n, currency);
        expect(getDeposit).not.toHaveBeenCalled();
        expect(withdrawBalance).not.toHaveBeenCalled();
        await expect(
          database.query.transactions.findFirst({
            columns: { payload: true },
            where: eq(transactions.id, "offramp-quoted"),
          }),
        ).resolves.toStrictEqual({
          payload: {
            ...quoted,
            currency,
            chainId,
            status: "CANCELLED",
            refund: withdraw.id,
            raw: { synthetic: expect.any(Object) as object },
          },
        });
        await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("activity"));
        const canceled = { ...details, externalId: "offramp-quoted" };
        expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
          [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details: canceled } }],
          [
            {
              message: "MantecaOfframpCanceledAfterWithdraw",
              level: "warning",
              contexts: { details: canceled, refund: { currency, amount: "2", withdraw: withdraw.id } },
            },
          ],
        ]);
        expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
          userId: account,
          headings: t("Withdraw canceled"),
          contents: t("{{amount}} USDC is on its way back to your account.", { amount: f("2") }),
          idempotencyKey: v5("https://exact.ly/offramp/synthetic123/CANCELLED", v5.URL),
        });
        expect(captureException).not.toHaveBeenCalled();
      },
    );

    it.each([
      [
        "refunds the usdc from the company",
        "PENDING" as const,
        t("Your funds are on the way back to your account."),
        [] as string[],
      ],
      [
        "sends the usdc back from the company",
        "EXECUTED" as const,
        t("Your funds are on the way back to your account."),
        ["REFUNDED"],
      ],
      ["asks for a manual refund", "CANCELLED" as const, t("Contact support to recover your funds.")],
    ])(
      "%s of a canceled payment to a typed cvu to the account of its record",
      async (_, status, contents, after = ["EXPIRED"]) => {
        spies({
          userExternalId: "Exactly-argentina",
          userNumberId: "100114168",
          stages: {
            "1": offrampSynthetic.stages["2"],
            "2": offrampSynthetic.stages["4"],
            "3": offrampSynthetic.stages["5"],
          },
        });
        const refund = vi.spyOn(manteca, "refundPayment").mockResolvedValueOnce({
          id: "6af4aa45204ef0670ed07817",
          numberId: "100069658",
          userExternalId: "Exactly-argentina",
          amount: "2",
          created: status === "PENDING",
          status,
        });
        vi.spyOn(manteca, "topUp").mockResolvedValue();
        const convertFiat = vi.spyOn(manteca, "convertFiat");
        onTestFinished(async () => {
          await database.delete(transactions).where(eq(transactions.id, "offramp-quoted"));
        });
        await database.insert(transactions).values({
          id: "offramp-quoted",
          credentialId: "manteca-test",
          hashes: [zeroHash],
          payload: { ...quoted, pay: { amount: "2042.08" }, operation: zeroHash },
        });
        const events = await listen(account);

        const response = await postSynthetic({ externalId: "offramp-quoted" });

        expect(response.status).toBe(200);
        expect(refund).toHaveBeenCalledExactlyOnceWith("offramp-quoted", account, 2_000_000n, "ARS", chain.id);
        expect(convertFiat).not.toHaveBeenCalled();
        expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
          userId: account,
          headings: t("The payment failed"),
          contents,
          idempotencyKey: v5(
            `https://exact.ly/offramp/synthetic123/CANCELLED${status === "CANCELLED" ? "/support" : ""}`,
            v5.URL,
          ),
        });
        await vi.waitFor(() =>
          expect(events.mock.calls.filter(([kind]) => kind === "pay")).toStrictEqual([
            ["pay", { userOpHash: zeroHash, status: "REFUNDING" }],
            ...after.map((refunded) => ["pay", { userOpHash: zeroHash, status: refunded }]),
          ]),
        );
        expect(captureEvent).not.toHaveBeenCalledWith(
          expect.objectContaining({ message: "MantecaPayCanceledAfterOrder" }),
        );
      },
    );

    it("leaves payments to a typed cvu out of the last offramp of the user", async () => {
      onTestFinished(async () => {
        await database.delete(transactions).where(inArray(transactions.id, ["offramp-last", "offramp-paying"]));
      });
      await database.insert(transactions).values([
        {
          id: "offramp-last",
          credentialId: "manteca-test",
          hashes: [padHex("0x1", { size: 32 })],
          payload: { ...quoted, operation: padHex("0x1", { size: 32 }), status: "ACTIVE" },
        },
        {
          id: "offramp-paying",
          credentialId: "manteca-test",
          hashes: [padHex("0x2", { size: 32 })],
          payload: {
            ...quoted,
            priceExpireAt: "2026-12-22T16:20:40.537-03:00",
            pay: { amount: "2042.08" },
            operation: padHex("0x2", { size: 32 }),
            status: "ACTIVE",
          },
        },
      ]);

      const last = await lastOfframp(database, "manteca-test");

      expect(last).toMatchObject({ synthetic: "offramp-last", quoted: true, settled: false });
      expect(last).not.toHaveProperty("queued");
    });

    it("reports a canceled payment to a typed cvu whose order manteca didn't reverse", async () => {
      spies({
        userExternalId: "Exactly-argentina",
        userNumberId: "100114168",
        stages: { "1": offrampSynthetic.stages["2"], "2": offrampSynthetic.stages["3"] },
      });
      vi.spyOn(manteca, "refundPayment").mockResolvedValueOnce({
        id: "6af4aa45204ef0670ed07817",
        numberId: "100069658",
        userExternalId: "Exactly-argentina",
        amount: "2",
        created: true,
        status: "PENDING",
      });
      vi.spyOn(manteca, "topUp").mockResolvedValue();
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-quoted"));
      });
      await database.insert(transactions).values({
        id: "offramp-quoted",
        credentialId: "manteca-test",
        hashes: [zeroHash],
        payload: { ...quoted, pay: { amount: "2042.08" }, operation: zeroHash },
      });

      const response = await postSynthetic({
        externalId: "offramp-quoted",
        stages: { "1": offrampSynthetic.stages["2"], "2": offrampSynthetic.stages["3"] },
      });

      expect(response.status).toBe(200);
      expect(captureEvent).toHaveBeenCalledWith(
        expect.objectContaining({ message: "MantecaPayCanceledAfterOrder", level: "error" }),
      );
    });

    it.each([
      ["no funds", "ARS", () => Promise.reject(new Error("no funds"))],
      [
        "refund refused",
        "COP",
        () => Promise.reject(new ServiceError("Manteca", 404, JSON.stringify({ internalStatus: "USER_NF" }))),
      ],
      [
        "refund canceled",
        "ARS",
        () =>
          Promise.resolve({
            id: "6af4aa45204ef0670ed07817",
            numberId: "100069658",
            userExternalId: "Exactly-argentina",
            amount: "2",
            created: false,
            status: "CANCELLED" as const,
          }),
      ],
    ] as const)(
      "asks for a manual refund of a canceled offramp when the company answers %s",
      async (reason, currency, answer) => {
        const { withdrawBalance } = spies();
        const refund = vi.spyOn(manteca, "refundPayment").mockImplementationOnce(answer);
        vi.spyOn(manteca, "getRefund").mockResolvedValue(null);
        const topUp = vi.spyOn(manteca, "topUp").mockResolvedValue();
        vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("canceled");
        onTestFinished(async () => {
          await database.delete(transactions).where(eq(transactions.id, "offramp-quoted"));
        });
        await database.insert(transactions).values({
          id: "offramp-quoted",
          credentialId: "manteca-test",
          hashes: [zeroHash],
          payload: { ...quoted, currency },
        });

        const response = await postSynthetic({ externalId: "offramp-quoted" });

        expect(response.status).toBe(200);
        expect(refund).toHaveBeenCalledExactlyOnceWith("offramp-quoted", account, 2_000_000n, currency, chain.id);
        expect(withdrawBalance).not.toHaveBeenCalled();
        await expect(
          database.query.transactions.findFirst({
            columns: { payload: true },
            where: eq(transactions.id, "offramp-quoted"),
          }),
        ).resolves.toStrictEqual({
          payload: {
            ...quoted,
            currency,
            status: "CANCELLED",
            support: reason,
            raw: { synthetic: expect.any(Object) as object },
          },
        });
        expect(topUp.mock.calls).toStrictEqual(reason === "no funds" ? [["offramp-quoted", 2_000_000n, currency]] : []);
        expect(
          topUp.mock.invocationCallOrder.every(
            (order) => order > (vi.mocked(captureEvent).mock.invocationCallOrder.at(-1) ?? Infinity),
          ),
        ).toBe(true);
        const canceled = { ...details, externalId: "offramp-quoted" };
        expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
          [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details: canceled } }],
          [
            {
              message: "MantecaOfframpCanceledAfterWithdraw",
              level: "error",
              tags: { reason },
              contexts: {
                details: canceled,
                refund: { currency, externalId: "refund-offramp-quoted", amount: "2" },
                error: {
                  message: reason,
                  ...(reason === "refund refused" && {
                    status: 404,
                    response: JSON.stringify({ internalStatus: "USER_NF" }),
                  }),
                },
              },
            },
          ],
        ]);
        expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
          userId: account,
          headings: t("Withdraw canceled"),
          contents: t("Contact support to recover your funds."),
          idempotencyKey: v5("https://exact.ly/offramp/synthetic123/CANCELLED/support", v5.URL),
        });
        expect(captureException).not.toHaveBeenCalled();
      },
    );

    it("asks for a manual refund of a canceled offramp whose row has no network", async () => {
      const { withdrawBalance } = spies();
      const refund = vi.spyOn(manteca, "refundPayment");
      const topUp = vi.spyOn(manteca, "topUp");
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("canceled");
      const { chainId: _, ...legacy } = quoted;
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-quoted"));
      });
      await database.insert(transactions).values({
        id: "offramp-quoted",
        credentialId: "manteca-test",
        hashes: [zeroHash],
        payload: legacy,
      });

      const response = await postSynthetic({ externalId: "offramp-quoted" });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(refund).not.toHaveBeenCalled();
      expect(topUp).not.toHaveBeenCalled();
      expect(withdrawBalance).not.toHaveBeenCalled();
      await expect(
        database.query.transactions.findFirst({
          columns: { payload: true },
          where: eq(transactions.id, "offramp-quoted"),
        }),
      ).resolves.toStrictEqual({
        payload: {
          ...legacy,
          status: "CANCELLED",
          support: "no refund address",
          raw: { synthetic: expect.any(Object) as object },
        },
      });
      const canceled = { ...details, externalId: "offramp-quoted" };
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details: canceled } }],
        [
          {
            message: "MantecaOfframpCanceledAfterWithdraw",
            level: "error",
            tags: { reason: "no refund address" },
            contexts: { details: canceled, refund: { currency: "ARS", externalId: "refund-offramp-quoted" } },
          },
        ],
      ]);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Withdraw canceled"),
        contents: t("Contact support to recover your funds."),
        idempotencyKey: v5("https://exact.ly/offramp/synthetic123/CANCELLED/support", v5.URL),
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("keeps a canceled offramp an overlapping delivery refunded out of support", async () => {
      spies();
      const refund = vi.spyOn(manteca, "refundPayment").mockImplementationOnce(async () => {
        await database
          .update(transactions)
          .set({ payload: sql`${transactions.payload} || '{"refund":"6af4aa45204ef0670ed07817"}'::jsonb` })
          .where(eq(transactions.id, "offramp-quoted"));
        throw new Error("no funds");
      });
      vi.spyOn(manteca, "getRefund").mockResolvedValue(null);
      const topUp = vi.spyOn(manteca, "topUp").mockResolvedValue();
      vi.mocked(captureEvent).mockReturnValueOnce("info");
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-quoted"));
      });
      await database
        .insert(transactions)
        .values({ id: "offramp-quoted", credentialId: "manteca-test", hashes: [zeroHash], payload: quoted });

      const response = await postSynthetic({ externalId: "offramp-quoted" });

      expect(response.status).toBe(200);
      expect(refund).toHaveBeenCalledOnce();
      expect(topUp).not.toHaveBeenCalled();
      await expect(
        database.query.transactions.findFirst({
          columns: { payload: true },
          where: eq(transactions.id, "offramp-quoted"),
        }),
      ).resolves.toStrictEqual({
        payload: {
          ...quoted,
          status: "CANCELLED",
          refund: "6af4aa45204ef0670ed07817",
          raw: { synthetic: expect.any(Object) as object },
        },
      });
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        [
          {
            message: "MantecaSyntheticStatusUpdate",
            level: "info",
            contexts: { details: { ...details, externalId: "offramp-quoted" } },
          },
        ],
      ]);
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("fails the delivery when the company refund of a canceled offramp can't be sent now", async () => {
      spies();
      const refund = vi.spyOn(manteca, "refundPayment").mockRejectedValueOnce(new Error("manteca down"));
      vi.mocked(captureEvent).mockReturnValueOnce("info");
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-quoted"));
      });
      await database
        .insert(transactions)
        .values({ id: "offramp-quoted", credentialId: "manteca-test", hashes: [zeroHash], payload: quoted });

      const response = await postSynthetic({ externalId: "offramp-quoted" });

      expect(response.status).toBe(500);
      expect(refund).toHaveBeenCalledExactlyOnceWith("offramp-quoted", account, 2_000_000n, "ARS", chain.id);
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      await expect(
        database.query.transactions.findFirst({
          columns: { payload: true },
          where: eq(transactions.id, "offramp-quoted"),
        }),
      ).resolves.toStrictEqual({
        payload: { ...quoted, status: "CANCELLED", raw: { synthetic: expect.any(Object) as object } },
      });
    });

    it("keeps a canceled offramp sent to support out of the automatic refund", async () => {
      const { withdrawBalance } = spies();
      const refund = vi.spyOn(manteca, "refundPayment");
      vi.mocked(captureEvent).mockReturnValueOnce("info");
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-quoted"));
      });
      await database.insert(transactions).values({
        id: "offramp-quoted",
        credentialId: "manteca-test",
        hashes: [zeroHash],
        payload: { ...quoted, support: "no funds" },
      });

      const response = await postSynthetic({ externalId: "offramp-quoted" });

      expect(response.status).toBe(200);
      expect(refund).not.toHaveBeenCalled();
      expect(withdrawBalance).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      await expect(
        database.query.transactions.findFirst({
          columns: { payload: true },
          where: eq(transactions.id, "offramp-quoted"),
        }),
      ).resolves.toStrictEqual({
        payload: {
          ...quoted,
          support: "no funds",
          status: "CANCELLED",
          raw: { synthetic: expect.any(Object) as object },
        },
      });
    });

    it("keeps a payment to a typed cvu sent to support expired when manteca cancels it again", async () => {
      spies();
      const refund = vi.spyOn(manteca, "refundPayment");
      vi.mocked(captureEvent).mockReturnValueOnce("info");
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-quoted"));
      });
      await database.insert(transactions).values({
        id: "offramp-quoted",
        credentialId: "manteca-test",
        hashes: [zeroHash],
        payload: { ...quoted, pay: { amount: "2042.08" }, operation: zeroHash, support: "no funds" },
      });
      const events = await listen(account);

      const response = await postSynthetic({ externalId: "offramp-quoted" });

      expect(response.status).toBe(200);
      expect(refund).not.toHaveBeenCalled();
      await flush();
      expect(events.mock.calls.filter(([kind]) => kind === "pay")).toStrictEqual([
        ["pay", { userOpHash: zeroHash, status: "EXPIRED" }],
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("publishes nothing when manteca cancels a payment to a typed cvu again after its refund was created", async () => {
      spies();
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-quoted"));
      });
      await database.insert(transactions).values({
        id: "offramp-quoted",
        credentialId: "manteca-test",
        hashes: [zeroHash],
        payload: {
          ...quoted,
          pay: { amount: "2042.08" },
          operation: zeroHash,
          status: "CANCELLED",
          refund: "withdraw",
        },
      });
      const events = await listen(account);

      const response = await postSynthetic({ externalId: "offramp-quoted" });

      expect(response.status).toBe(200);
      await flush();
      expect(events.mock.calls.filter(([kind]) => kind === "pay")).toStrictEqual([]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("publishes nothing for a pending company refund of a payment to a typed cvu", async () => {
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-quoted"));
      });
      await database.insert(transactions).values({
        id: "offramp-quoted",
        credentialId: "manteca-test",
        hashes: [zeroHash],
        payload: { ...quoted, pay: { amount: "2042.08" }, operation: zeroHash, status: "CANCELLED" },
      });
      const events = await listen(account);

      await reimburse("offramp-quoted", "PENDING");

      await flush();
      expect(events.mock.calls.filter(([kind]) => kind === "pay")).toStrictEqual([]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["an offramp", quoted, t("Withdraw canceled"), []],
      [
        "a payment to a typed cvu",
        { ...quoted, pay: { amount: "2042.08" }, operation: zeroHash },
        t("The payment failed"),
        [
          ["pay", { userOpHash: zeroHash, status: "REFUNDED" }],
          ["pay", { userOpHash: zeroHash, status: "EXPIRED" }],
        ],
      ],
    ])("asks for a manual refund when manteca cancels the company refund of %s", async (_, payload, headings, paid) => {
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-quoted"));
      });
      await database
        .insert(transactions)
        .values({ id: "offramp-quoted", credentialId: "manteca-test", hashes: [zeroHash], payload });

      vi.mocked(captureEvent).mockReturnValueOnce("canceled");
      const events = await listen(account);

      await reimburse("offramp-quoted", "EXECUTED");
      await reimburse("offramp-quoted", "CANCELLED");

      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        [
          {
            message: "MantecaOfframpRefundCanceled",
            level: "error",
            contexts: { refund: { offramp: "offramp-quoted", withdraw: "withdraw", amount: "1.0" } },
          },
        ],
      ]);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings,
        contents: t("Contact support to recover your funds."),
        idempotencyKey: v5("https://exact.ly/offramp/offramp-quoted/refund/withdraw", v5.URL),
      });
      await flush();
      expect(events.mock.calls.filter(([kind]) => kind === "pay")).toStrictEqual(paid);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("alerts a canceled company refund of an offramp without a row", async () => {
      vi.mocked(captureEvent).mockReturnValueOnce("canceled");

      await reimburse("offramp-missing", "CANCELLED");

      expect(setUser).not.toHaveBeenCalled();
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        [
          {
            message: "MantecaOfframpRefundCanceled",
            level: "error",
            contexts: { refund: { offramp: "offramp-missing", withdraw: "withdraw", amount: "1.0" } },
          },
        ],
      ]);
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
    });

    it.each([
      ["without a ramp-off", null],
      ["with a canceled ramp-off", "CANCELLED"],
    ] as const)("sends the refund of an offramp that had no funds once its top up goes out, %s", async (_, state) => {
      const chainId = [...chains.keys()].find((id) => id !== chain.id) ?? chain.id;
      const withdraw = {
        id: "6af4aa45204ef0670ed07817",
        numberId: "100069658",
        userExternalId: "Exactly-argentina",
        amount: "2",
        created: true,
        status: "PENDING" as const,
      };
      const refund = vi.spyOn(manteca, "refundPayment").mockResolvedValueOnce(withdraw);
      const topUp = vi.spyOn(manteca, "topUp").mockResolvedValueOnce();
      const getOfframp = vi
        .spyOn(manteca, "getOfframp")
        .mockResolvedValueOnce(state && { status: state, details: {}, stages: {} });
      vi.mocked(captureEvent).mockReturnValueOnce("refunded");
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-quoted"));
      });
      await database.insert(transactions).values({
        id: "offramp-quoted",
        credentialId: "manteca-test",
        hashes: [zeroHash],
        payload: { ...quoted, chainId, status: "CANCELLED", support: "no funds" },
      });

      const response = await post({
        event: "WITHDRAW_STATUS_UPDATE",
        data: { id: "topup", externalId: "topup-offramp-quoted", asset: "USDC", amount: "2", status: "EXECUTED" },
      });

      expect(response.status).toBe(200);
      expect(getOfframp).toHaveBeenCalledExactlyOnceWith("offramp-quoted");
      expect(refund).toHaveBeenCalledExactlyOnceWith("offramp-quoted", account, 2_000_000n, "ARS", chainId);
      expect(topUp).toHaveBeenCalledExactlyOnceWith("offramp-quoted", 2_000_000n, "ARS");
      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      await expect(
        database.query.transactions.findFirst({
          columns: { payload: true },
          where: eq(transactions.id, "offramp-quoted"),
        }),
      ).resolves.toStrictEqual({ payload: { ...quoted, chainId, status: "CANCELLED", refund: withdraw.id } });
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        [
          {
            message: "MantecaOfframpRefundedAfterTopUp",
            level: "warning",
            contexts: { refund: { offramp: "offramp-quoted", withdraw: withdraw.id, amount: "2" } },
          },
        ],
      ]);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Withdraw canceled"),
        contents: t("{{amount}} USDC is on its way back to your account.", { amount: f("2") }),
        idempotencyKey: v5(`https://exact.ly/offramp/offramp-quoted/refund/${withdraw.id}/sent`, v5.URL),
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("tells the user the refund of a failed payment to a typed cvu goes out once its top up does", async () => {
      vi.spyOn(manteca, "refundPayment").mockResolvedValueOnce({
        id: "6af4aa45204ef0670ed07817",
        numberId: "100069658",
        userExternalId: "Exactly-argentina",
        amount: "2",
        created: true,
        status: "PENDING" as const,
      });
      vi.spyOn(manteca, "topUp").mockResolvedValueOnce();
      vi.spyOn(manteca, "getOfframp").mockResolvedValueOnce(null);
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-quoted"));
      });
      await database.insert(transactions).values({
        id: "offramp-quoted",
        credentialId: "manteca-test",
        hashes: [zeroHash],
        payload: {
          ...quoted,
          pay: { amount: "2042.08" },
          operation: zeroHash,
          status: "CANCELLED",
          support: "no funds",
        },
      });
      const events = await listen(account);

      const response = await post({
        event: "WITHDRAW_STATUS_UPDATE",
        data: { id: "topup", externalId: "topup-offramp-quoted", asset: "USDC", amount: "2", status: "EXECUTED" },
      });

      expect(response.status).toBe(200);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("The payment failed"),
        contents: t("Your funds are on the way back to your account."),
        idempotencyKey: v5("https://exact.ly/offramp/offramp-quoted/refund/6af4aa45204ef0670ed07817/sent", v5.URL),
      });
      await vi.waitFor(() =>
        expect(events.mock.calls.filter(([kind]) => kind === "pay")).toStrictEqual([
          ["pay", { userOpHash: zeroHash, status: "REFUNDING" }],
        ]),
      );
    });

    it("keeps an offramp that had no funds in support when its row has no network", async () => {
      const refund = vi.spyOn(manteca, "refundPayment");
      const getOfframp = vi.spyOn(manteca, "getOfframp");
      const { chainId: _, ...legacy } = quoted;
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-quoted"));
      });
      await database.insert(transactions).values({
        id: "offramp-quoted",
        credentialId: "manteca-test",
        hashes: [zeroHash],
        payload: { ...legacy, status: "CANCELLED", support: "no funds" },
      });

      const response = await post({
        event: "WITHDRAW_STATUS_UPDATE",
        data: { id: "topup", externalId: "topup-offramp-quoted", asset: "USDC", amount: "2", status: "EXECUTED" },
      });

      expect(response.status).toBe(200);
      expect(getOfframp).not.toHaveBeenCalled();
      expect(refund).not.toHaveBeenCalled();
      await expect(
        database.query.transactions.findFirst({
          columns: { payload: true },
          where: eq(transactions.id, "offramp-quoted"),
        }),
      ).resolves.toStrictEqual({ payload: { ...legacy, status: "CANCELLED", support: "no funds" } });
      expect(captureEvent).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["with its row", "offramp-quoted", [{ id: account }]],
      ["without a row", "offramp-missing", []],
    ])("alerts a canceled top up of an offramp %s", async (_, id, users) => {
      const refund = vi.spyOn(manteca, "refundPayment");
      vi.mocked(captureEvent).mockReturnValueOnce("canceled");
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-quoted"));
      });
      await database.insert(transactions).values({
        id: "offramp-quoted",
        credentialId: "manteca-test",
        hashes: [zeroHash],
        payload: { ...quoted, status: "CANCELLED", support: "no funds" },
      });

      const response = await post({
        event: "WITHDRAW_STATUS_UPDATE",
        data: { id: "topup", externalId: `topup-${id}`, asset: "USDC", amount: "2", status: "CANCELLED" },
      });

      expect(response.status).toBe(200);
      expect(refund).not.toHaveBeenCalled();
      expect(vi.mocked(setUser).mock.calls).toStrictEqual(users.map((user) => [user]));
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        [
          {
            message: "MantecaOfframpTopUpCanceled",
            level: "error",
            contexts: { refund: { offramp: id, withdraw: "topup", amount: "2" } },
          },
        ],
      ]);
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
    });

    it.each([
      [
        "still has no funds",
        { support: "no funds" },
        null,
        1,
        [
          [
            {
              message: "MantecaOfframpRefundFailedAfterTopUp",
              level: "error",
              tags: { reason: "no funds" },
              contexts: { refund: { offramp: "offramp-quoted", externalId: "refund-offramp-quoted", amount: "2" } },
            },
          ],
        ],
      ],
      [
        "manteca still pays",
        { support: "no funds" },
        "STARTING",
        0,
        [
          [
            {
              message: "MantecaOfframpRefundHeldByPayout",
              level: "error",
              contexts: { refund: { offramp: "offramp-quoted", status: "STARTING" } },
            },
          ],
        ],
      ],
      [
        "manteca already paid",
        { support: "no funds" },
        "COMPLETED",
        0,
        [
          [
            {
              message: "MantecaOfframpRefundHeldByPayout",
              level: "error",
              contexts: { refund: { offramp: "offramp-quoted", status: "COMPLETED" } },
            },
          ],
        ],
      ],
      ["went to support for another reason", { support: "refund refused" }, null, 0, []],
      ["was refunded", { refund: "withdraw" }, null, 0, []],
    ] as const)("leaves an offramp that %s when its top up goes out", async (_, marker, state, refunds, events) => {
      if (events.length > 0) vi.mocked(captureEvent).mockReturnValueOnce("held");
      vi.spyOn(manteca, "getOfframp").mockResolvedValueOnce(state && { status: state, details: {}, stages: {} });
      const refund = vi.spyOn(manteca, "refundPayment").mockRejectedValueOnce(new Error("no funds"));
      vi.spyOn(manteca, "getRefund").mockResolvedValueOnce(null);
      vi.spyOn(manteca, "topUp").mockResolvedValueOnce();
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-quoted"));
      });
      await database.insert(transactions).values({
        id: "offramp-quoted",
        credentialId: "manteca-test",
        hashes: [zeroHash],
        payload: { ...quoted, status: "CANCELLED", ...marker },
      });

      const response = await post({
        event: "WITHDRAW_STATUS_UPDATE",
        data: { id: "topup", externalId: "topup-offramp-quoted", asset: "USDC", amount: "2", status: "EXECUTED" },
      });

      expect(response.status).toBe(200);
      expect(refund).toHaveBeenCalledTimes(refunds);
      await expect(
        database.query.transactions.findFirst({
          columns: { payload: true },
          where: eq(transactions.id, "offramp-quoted"),
        }),
      ).resolves.toStrictEqual({ payload: { ...quoted, status: "CANCELLED", ...marker } });
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual(events);
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("records a canceled cash-out", async () => {
      const events = await listen(account);
      const { withdrawBalance } = spies();
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-canceled"));
      });
      await database.insert(transactions).values({
        id: "offramp-canceled",
        credentialId: "manteca-test",
        hashes: [zeroHash],
        payload: { type: "offramp", provider: "manteca", status: "ACTIVE", currency: "ARS", quote: 1394.48 },
      });

      const response = await postSynthetic({ externalId: "offramp-canceled" });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      await expect(
        database.query.transactions.findFirst({
          columns: { hashes: true, payload: true },
          where: eq(transactions.id, "offramp-canceled"),
        }),
      ).resolves.toStrictEqual({
        hashes: [zeroHash],
        payload: {
          type: "offramp",
          provider: "manteca",
          status: "CANCELLED",
          currency: "ARS",
          quote: 1394.48,
          raw: { synthetic: ramp },
        },
      });
      await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("activity"));
      expect(withdrawBalance).toHaveBeenCalledExactlyOnceWith("100117212", "USDC", account, {
        amount: "1",
        externalId: "return-synthetic123-CRYPTO_ARG",
        legalEntity: "CRYPTO_ARG",
        network: "BASE",
      });
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Withdraw canceled"),
        contents: t("{{amount}} USDC is on its way back to your account.", { amount: f("1") }),
        idempotencyKey: v5("https://exact.ly/offramp/synthetic123/CANCELLED", v5.URL),
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("reports a push that fails without failing the return", async () => {
      const { withdrawBalance } = spies();
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");
      sendPushNotificationMock.mockRejectedValueOnce(new Error("onesignal down"));

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(withdrawBalance).toHaveBeenCalledExactlyOnceWith("100117212", "USDC", account, {
        amount: "1",
        externalId: "return-synthetic123-CRYPTO_ARG",
        legalEntity: "CRYPTO_ARG",
        network: "BASE",
      });
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details } }],
        [{ message: "MantecaOfframpRefund", level: "info", contexts: { details } }],
      ]);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Withdraw canceled"),
        contents: t("{{amount}} USDC is on its way back to your account.", { amount: f("1") }),
        idempotencyKey: v5("https://exact.ly/offramp/synthetic123/CANCELLED", v5.URL),
      });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("onesignal down"), { level: "error" });
    });

    it("returns the refund through the manteca api", async () => {
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(Response.json(ramp))
        .mockResolvedValueOnce(Response.json({ network: "OPTIMISM" }))
        .mockResolvedValueOnce(
          Response.json({
            userId: "user",
            userNumberId: "100117212",
            balance: { USDC: "1" },
            balances: { CRYPTO_ARG: { USDC: "1" } },
            updatedAt: "2026-12-08",
          }),
        )
        .mockResolvedValueOnce(Response.json({ id: "withdraw", numberId: "1", amount: "1", status: "PENDING" }));
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(fetch.mock.calls.map(([url, init]) => [init?.method, url])).toStrictEqual([
        ["GET", `${provider.url}/crypto/v2/synthetics/${details.id}`],
        ["GET", `${provider.url}/crypto/v2/deposits/6b116e825a21fdb97b14badf`],
        ["GET", `${provider.url}/crypto/v2/user-balances/100117212`],
        ["POST", `${provider.url}/crypto/v2/withdraws`],
      ]);
      expect(JSON.parse(fetch.mock.calls[3]?.[1]?.body as string)).toStrictEqual({
        externalId: "return-synthetic123-CRYPTO_ARG",
        userAnyId: "100117212",
        legalEntity: "CRYPTO_ARG",
        asset: "USDC",
        amount: "1",
        destination: { address: account, network: "OPTIMISM" },
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns a refund with its stages in another order", async () => {
      const { getDeposit, withdrawBalance } = spies({
        stages: {
          "1": offrampSynthetic.stages["2"],
          "2": offrampSynthetic.stages["4"],
          "3": offrampSynthetic.stages["1"],
        },
      });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(getDeposit).toHaveBeenCalledExactlyOnceWith("6b116e825a21fdb97b14badf");
      expect(withdrawBalance).toHaveBeenCalledExactlyOnceWith("100117212", "USDC", account, {
        amount: "1",
        externalId: "return-synthetic123-CRYPTO_ARG",
        legalEntity: "CRYPTO_ARG",
        network: "BASE",
      });
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details } }],
        [{ message: "MantecaOfframpRefund", level: "info", contexts: { details } }],
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns the sum of every usdc refund", async () => {
      const { withdrawBalance } = spies({
        stages: {
          ...offrampSynthetic.stages,
          "4": { stageType: "REFUND", assetToRefund: "USDC", amountToRefund: "0.10000001", internalRefund: true },
          "6": { stageType: "REFUND", assetToRefund: "USDC", amountToRefund: "0.20000002", internalRefund: true },
          "7": { stageType: "REFUND", assetToRefund: "ARS", amountToRefund: "100", internalRefund: true },
          "8": { stageType: "REFUND", assetToRefund: "USDC", amountToRefund: "5", internalRefund: false },
          "9": { stageType: "REFUND", assetToRefund: "USDC", amountToRefund: "7" },
          "10": { stageType: "REFUND", assetToRefund: "USDC", internalRefund: true },
        },
      });

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(withdrawBalance).toHaveBeenCalledExactlyOnceWith("100117212", "USDC", account, {
        amount: "0.30000003",
        externalId: "return-synthetic123-CRYPTO_ARG",
        legalEntity: "CRYPTO_ARG",
        network: "BASE",
      });
      expect(captureEvent).toHaveBeenCalledWith(
        expect.objectContaining({ message: "MantecaOfframpRefund", level: "error" }),
      );
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Withdraw canceled"),
        contents: t("{{amount}} USDC is on its way back to your account. Contact support to recover the rest.", {
          amount: f("0.30000003"),
        }),
        idempotencyKey: v5("https://exact.ly/offramp/synthetic123/CANCELLED", v5.URL),
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("asks a mixed refund that can't start to contact support", async () => {
      const { withdrawBalance } = spies({
        stages: {
          ...offrampSynthetic.stages,
          "7": { stageType: "REFUND", assetToRefund: "ARS", amountToRefund: "100", internalRefund: false },
        },
      });
      withdrawBalance.mockResolvedValueOnce(false);

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(withdrawBalance).toHaveBeenCalledExactlyOnceWith("100117212", "USDC", account, {
        amount: "1",
        externalId: "return-synthetic123-CRYPTO_ARG",
        legalEntity: "CRYPTO_ARG",
        network: "BASE",
      });
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Withdraw canceled"),
        contents: t("Contact support to recover your funds."),
        idempotencyKey: v5("https://exact.ly/offramp/synthetic123/CANCELLED", v5.URL),
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["with a usdc refund", {}, false as const],
      [
        "with an internal ars refund, reclaiming only the refund",
        { "6": { stageType: "REFUND", assetToRefund: "ARS", amountToRefund: "100", internalRefund: true } },
        { ARS: "100" },
      ],
    ])(
      "converts a deposit that waited for the cash-out once the cash-out settles %s",
      async (_, refunds, reclaimable) => {
        onTestFinished(async () => {
          await database.delete(transactions).where(eq(transactions.id, "offramp-123"));
        });
        await database.insert(transactions).values({
          id: "offramp-123",
          credentialId: "manteca-test",
          hashes: [],
          payload: { type: "offramp", address: account, at: 1, expireAt: 1, claim: "holder" },
        });
        vi.spyOn(manteca, "cashingOut").mockResolvedValueOnce(true);
        vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
        const deposit = {
          event: "DEPOSIT_DETECTED",
          data: {
            id: "deposit123",
            asset: "ARS",
            amount: "1000",
            userExternalId,
            userNumberId: "456",
            userLegalId: "12345678",
            network: "ARG_FIAT_TRANSFER",
          },
        };
        await appClient.index.$post({
          header: { "md-webhook-signature": createSignature(deposit) },
          json: deposit as never,
        });
        expect(manteca.convertBalanceToUsdc).not.toHaveBeenCalled();
        expect(manteca.convertFiat).not.toHaveBeenCalled();
        spies({ stages: { ...offrampSynthetic.stages, ...refunds } });
        vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

        const response = await postSynthetic();

        expect(response.status).toBe(200);
        expect(manteca.convertFiat).toHaveBeenCalledExactlyOnceWith(
          "100117212",
          {
            claimed: true,
            settled: true,
            reclaimable,
            synthetic: "offramp-123",
          },
          expect.any(Function),
        );
      },
    );

    it("tells the user a deposit that waited for the cash-out is on hold when manteca refuses it", async () => {
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-123"));
      });
      await database.insert(transactions).values({
        id: "offramp-123",
        credentialId: "manteca-test",
        hashes: [],
        payload: {
          type: "offramp",
          address: account,
          at: 1,
          expireAt: 1,
          claim: "holder",
          waiting: [{ id: "deposit123", amount: "1000", asset: "ARS" }],
        },
      });
      vi.spyOn(manteca, "convertFiat").mockImplementation(async (_, __, refused) => {
        await refused?.("ARS", new Error("user needs extra doc"));
        await refused?.("BRL", new Error("invalid order size"));
        await refused?.("COP", new Error("blocked uif"));
        return false;
      });
      spies();
      vi.mocked(captureEvent)
        .mockReturnValueOnce("info")
        .mockReturnValueOnce("refund")
        .mockReturnValueOnce("held")
        .mockReturnValueOnce("size");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      expect(vi.mocked(captureEvent).mock.calls.slice(2)).toStrictEqual([
        [
          {
            message: "MantecaDepositHeld",
            level: "error",
            tags: { reason: "user needs extra doc" },
            contexts: { deposit: { id: "deposit123", amount: "1000", asset: "ARS" } },
          },
        ],
        [
          {
            message: "MantecaDepositHeld",
            level: "warning",
            tags: { reason: "blocked uif" },
            contexts: { deposit: { id: "synthetic123-COP", asset: "COP" } },
          },
        ],
      ]);
      expect(
        sendPushNotificationMock.mock.calls.filter(([push]) => isDeepStrictEqual(push.headings, t("Deposit on hold"))),
      ).toHaveLength(1);
      expect(sendPushNotificationMock).toHaveBeenCalledWith({
        userId: account,
        headings: t("Deposit on hold"),
        contents: t("Manteca needs additional documents to convert your {{asset}}. Contact support.", {
          asset: "ARS",
        }),
        idempotencyKey: v5("https://exact.ly/manteca-deposit/deposit123/blocked", v5.URL),
      });
      const row = await database.query.transactions.findFirst({ where: eq(transactions.id, "offramp-123") });
      expect(row?.payload).not.toHaveProperty("waiting");
    });

    it("reports a failed on-hold push of a deposit that waited and still holds the next one", async () => {
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-123"));
      });
      await database.insert(transactions).values({
        id: "offramp-123",
        credentialId: "manteca-test",
        hashes: [],
        payload: {
          type: "offramp",
          address: account,
          at: 1,
          expireAt: 1,
          claim: "holder",
          waiting: [
            { id: "deposit123", amount: "1000", asset: "ARS" },
            { id: "deposit456", amount: "500", asset: "ARS" },
          ],
        },
      });
      const error = new Error("push");
      const failed = v5("https://exact.ly/manteca-deposit/deposit123/blocked", v5.URL);
      sendPushNotificationMock.mockImplementation((push) =>
        push.idempotencyKey === failed ? Promise.reject(error) : Promise.resolve({}),
      );
      vi.spyOn(manteca, "convertFiat").mockImplementation(async (_, __, refused) => {
        await refused?.("ARS", new Error("user needs extra doc"));
        return false;
      });
      spies();
      vi.mocked(captureEvent)
        .mockReturnValueOnce("info")
        .mockReturnValueOnce("refund")
        .mockReturnValueOnce("held")
        .mockReturnValueOnce("held");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
      expect(sendPushNotificationMock).toHaveBeenCalledWith({
        userId: account,
        headings: t("Deposit on hold"),
        contents: t("Manteca needs additional documents to convert your {{asset}}. Contact support.", {
          asset: "ARS",
        }),
        idempotencyKey: v5("https://exact.ly/manteca-deposit/deposit456/blocked", v5.URL),
      });
    });

    it("reports a failed recovery and still returns the refund once the offramp settles", async () => {
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-123"));
      });
      await database.insert(transactions).values({
        id: "offramp-123",
        credentialId: "manteca-test",
        hashes: [],
        payload: {
          type: "offramp",
          address: account,
          at: 1,
          expireAt: 1,
          claim: "holder",
          waiting: [{ id: "deposit123", amount: "1000", asset: "ARS" }],
        },
      });
      vi.spyOn(manteca, "convertFiat").mockRejectedValue(new Error("convert"));
      const { withdrawBalance } = spies({ stages: offrampSynthetic.stages });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("convert"), {
        level: "error",
        contexts: { waiting: { deposits: [{ id: "deposit123", amount: "1000", asset: "ARS" }] } },
      });
      expect(withdrawBalance).toHaveBeenCalledExactlyOnceWith("100117212", "USDC", account, {
        amount: "1",
        externalId: "return-synthetic123-CRYPTO_ARG",
        legalEntity: "CRYPTO_ARG",
        network: "BASE",
      });
    });

    it("moves deposits that waited to the offramp manteca still pays, not the newest one", async () => {
      onTestFinished(async () => {
        await database
          .delete(transactions)
          .where(inArray(transactions.id, ["offramp-123", "offramp-newer", "offramp-later"]));
      });
      await database.insert(transactions).values(
        (
          [
            ["offramp-123", 1, [{ id: "deposit123", amount: "1000", asset: "ARS" }]],
            ["offramp-newer", 2, undefined],
            ["offramp-later", 3, undefined],
          ] as const
        ).map(([id, at, waiting]) => ({
          id,
          credentialId: "manteca-test",
          hashes: [],
          payload: { type: "offramp", address: account, at, expireAt: at, claim: "holder", waiting },
        })),
      );
      vi.spyOn(manteca, "convertFiat").mockResolvedValue(false);
      vi.spyOn(manteca, "offrampState").mockResolvedValue("paying");
      vi.spyOn(manteca, "holdOn").mockReturnValue("offramp-newer");
      spies({ stages: offrampSynthetic.stages });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      expect(captureException).not.toHaveBeenCalled();
      await expect(
        database.query.transactions.findMany({
          columns: { id: true, payload: true },
          where: and(
            inArray(transactions.id, ["offramp-123", "offramp-newer", "offramp-later"]),
            sql`${transactions.payload} ? 'waiting'`,
          ),
        }),
      ).resolves.toMatchObject([
        { id: "offramp-newer", payload: { waiting: [{ id: "deposit123", amount: "1000", asset: "ARS" }] } },
      ]);
    });

    it("moves deposits that waited to a newer cash-out still paying out", async () => {
      onTestFinished(async () => {
        await database.delete(transactions).where(inArray(transactions.id, ["offramp-123", "offramp-newer"]));
      });
      await database.insert(transactions).values([
        {
          id: "offramp-123",
          credentialId: "manteca-test",
          hashes: [],
          payload: {
            type: "offramp",
            address: account,
            at: 1,
            expireAt: 1,
            claim: "holder",
            waiting: [
              { id: "deposit123", amount: "1000", asset: "ARS" },
              { id: "deposit456", amount: "500", asset: "ARS" },
            ],
          },
        },
        {
          id: "offramp-newer",
          credentialId: "manteca-test",
          hashes: [],
          payload: {
            type: "offramp",
            address: account,
            at: 2,
            expireAt: 2,
            claim: "holder",
            waiting: [{ id: "deposit123", amount: "1000", asset: "ARS" }],
          },
        },
      ]);
      vi.spyOn(manteca, "convertFiat").mockResolvedValue(false);
      vi.spyOn(manteca, "offrampState").mockResolvedValue("paying");
      spies({ stages: offrampSynthetic.stages });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      expect(manteca.offrampState).toHaveBeenCalledExactlyOnceWith({
        claimed: true,
        reclaimable: false,
        settled: false,
        synthetic: "offramp-newer",
      });
      expect(captureException).not.toHaveBeenCalled();
      const [settled, newer] = await Promise.all(
        ["offramp-123", "offramp-newer"].map((id) =>
          database.query.transactions.findFirst({ where: eq(transactions.id, id) }),
        ),
      );
      expect(settled?.payload).not.toHaveProperty("waiting");
      expect(newer?.payload).toMatchObject({
        waiting: [
          { id: "deposit123", amount: "1000", asset: "ARS" },
          { id: "deposit456", amount: "500", asset: "ARS" },
        ],
      });
      expect((newer?.payload as { waiting: unknown[] }).waiting).toHaveLength(2);
    });

    it.each([
      ["fails", () => vi.spyOn(manteca, "convertFiat").mockRejectedValue(new Error("convert")), true],
      ["is refused", () => vi.spyOn(manteca, "convertFiat").mockResolvedValue(false), false],
    ])("asks support for the rest of a mixed refund whose buy-back %s", async (_, mock, failed) => {
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-123"));
      });
      await database.insert(transactions).values({
        id: "offramp-123",
        credentialId: "manteca-test",
        hashes: [],
        payload: { type: "offramp", address: account, at: 1, expireAt: 1, claim: "holder" },
      });
      mock();
      const { withdrawBalance } = spies({
        stages: {
          ...offrampSynthetic.stages,
          "6": { stageType: "REFUND", assetToRefund: "ARS", amountToRefund: "100", internalRefund: true },
        },
      });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(vi.mocked(captureException).mock.calls).toStrictEqual(
        failed ? [[new Error("convert"), { level: "error" }]] : [],
      );
      expect(withdrawBalance).toHaveBeenCalledExactlyOnceWith("100117212", "USDC", account, {
        amount: "1",
        externalId: "return-synthetic123-CRYPTO_ARG",
        legalEntity: "CRYPTO_ARG",
        network: "BASE",
      });
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details } }],
        [{ message: "MantecaOfframpRefund", level: "error", contexts: { details } }],
      ]);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Withdraw canceled"),
        contents: t("{{amount}} USDC is on its way back to your account. Contact support to recover the rest.", {
          amount: f("1"),
        }),
        idempotencyKey: v5("https://exact.ly/offramp/synthetic123/CANCELLED", v5.URL),
      });
    });

    it("converts fiat that waited on the offramp once it settles", async () => {
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-123"));
      });
      await database.insert(transactions).values({
        id: "offramp-123",
        credentialId: "manteca-test",
        hashes: [],
        payload: { type: "offramp", address: account, at: 1, expireAt: 1, claim: "holder" },
      });
      const { withdrawBalance } = spies({ stages: offrampSynthetic.stages });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(manteca.convertFiat).toHaveBeenCalledExactlyOnceWith(
        "100117212",
        {
          claimed: true,
          reclaimable: false,
          settled: true,
          synthetic: "offramp-123",
        },
        expect.any(Function),
      );
      expect(withdrawBalance).toHaveBeenCalledOnce();
      expect(withdrawBalance.mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(manteca.convertFiat).mock.invocationCallOrder[0] ?? 0,
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it("converts deposits that waited when a newer quote is only open", async () => {
      onTestFinished(async () => {
        await database.delete(transactions).where(inArray(transactions.id, ["offramp-123", "offramp-newer"]));
      });
      await database.insert(transactions).values([
        {
          id: "offramp-123",
          credentialId: "manteca-test",
          hashes: [],
          payload: {
            type: "offramp",
            address: account,
            at: 1,
            expireAt: 1,
            claim: "holder",
            waiting: [
              { id: "deposit123", amount: "1000", asset: "ARS" },
              { id: "deposit456", amount: "500", asset: "ARS" },
            ],
          },
        },
        {
          id: "offramp-newer",
          credentialId: "manteca-test",
          hashes: [],
          payload: { type: "offramp", address: account, at: 2, expireAt: 2 },
        },
      ]);
      vi.spyOn(manteca, "convertFiat").mockResolvedValue(false);
      vi.spyOn(manteca, "offrampState").mockResolvedValue("open");
      vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
      spies({ stages: offrampSynthetic.stages });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      expect(manteca.convertBalanceToUsdc).toHaveBeenCalledExactlyOnceWith("100117212", "ARS", {
        externalId: expect.stringMatching(/^recover-/) as unknown,
        skipEmpty: true,
      });
      expect(manteca.convertFiat).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      const newer = await database.query.transactions.findFirst({ where: eq(transactions.id, "offramp-newer") });
      expect(newer?.payload).not.toHaveProperty("waiting");
    });

    it("tells the user deposits that waited are on hold when manteca refuses them with a newer quote open and converts the next currency", async () => {
      onTestFinished(async () => {
        await database.delete(transactions).where(inArray(transactions.id, ["offramp-123", "offramp-newer"]));
      });
      await database.insert(transactions).values([
        {
          id: "offramp-123",
          credentialId: "manteca-test",
          hashes: [],
          payload: {
            type: "offramp",
            address: account,
            at: 1,
            expireAt: 1,
            claim: "holder",
            waiting: [
              { id: "deposit123", amount: "1000", asset: "ARS" },
              { id: "deposit456", amount: "50", asset: "BRL" },
            ],
          },
        },
        {
          id: "offramp-newer",
          credentialId: "manteca-test",
          hashes: [],
          payload: { type: "offramp", address: account, at: 2, expireAt: 2 },
        },
      ]);
      vi.spyOn(manteca, "convertFiat").mockResolvedValue(false);
      vi.spyOn(manteca, "offrampState").mockResolvedValue("open");
      vi.spyOn(manteca, "convertBalanceToUsdc").mockImplementation((_, asset) =>
        asset === "ARS" ? Promise.reject(new Error("user needs extra doc")) : Promise.resolve(),
      );
      spies({ stages: offrampSynthetic.stages });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund").mockReturnValueOnce("held");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      expect(captureException).not.toHaveBeenCalled();
      expect(vi.mocked(captureEvent).mock.calls[2]).toStrictEqual([
        {
          message: "MantecaDepositHeld",
          level: "error",
          tags: { reason: "user needs extra doc" },
          contexts: { deposit: { id: "deposit123", amount: "1000", asset: "ARS" } },
        },
      ]);
      expect(sendPushNotificationMock).toHaveBeenCalledWith({
        userId: account,
        headings: t("Deposit on hold"),
        contents: t("Manteca needs additional documents to convert your {{asset}}. Contact support.", {
          asset: "ARS",
        }),
        idempotencyKey: v5("https://exact.ly/manteca-deposit/deposit123/blocked", v5.URL),
      });
      expect(manteca.convertBalanceToUsdc).toHaveBeenCalledWith("100117212", "BRL", {
        externalId: expect.stringMatching(/^recover-/) as unknown,
        skipEmpty: true,
      });
    });

    it("reports a failed conversion of deposits that waited with a newer quote open and skips no funds", async () => {
      onTestFinished(async () => {
        await database.delete(transactions).where(inArray(transactions.id, ["offramp-123", "offramp-newer"]));
      });
      await database.insert(transactions).values([
        {
          id: "offramp-123",
          credentialId: "manteca-test",
          hashes: [],
          payload: {
            type: "offramp",
            address: account,
            at: 1,
            expireAt: 1,
            claim: "holder",
            waiting: [
              { id: "deposit123", amount: "1000", asset: "ARS" },
              { id: "deposit456", amount: "50", asset: "BRL" },
            ],
          },
        },
        {
          id: "offramp-newer",
          credentialId: "manteca-test",
          hashes: [],
          payload: { type: "offramp", address: account, at: 2, expireAt: 2 },
        },
      ]);
      vi.spyOn(manteca, "convertFiat").mockResolvedValue(false);
      vi.spyOn(manteca, "offrampState").mockResolvedValue("open");
      vi.spyOn(manteca, "convertBalanceToUsdc").mockImplementation((_, asset) =>
        Promise.reject(
          asset === "ARS"
            ? new ServiceError("Manteca", 400, JSON.stringify({ internalStatus: "NO_FUNDS" }))
            : new Error("convert"),
        ),
      );
      const { withdrawBalance } = spies({ stages: offrampSynthetic.stages });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(manteca.convertBalanceToUsdc).toHaveBeenCalledTimes(2);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("convert"), {
        level: "error",
        contexts: { waiting: { deposits: [{ id: "deposit456", amount: "50", asset: "BRL" }] } },
      });
      expect(withdrawBalance).toHaveBeenCalledExactlyOnceWith("100117212", "USDC", account, {
        amount: "1",
        externalId: "return-synthetic123-CRYPTO_ARG",
        legalEntity: "CRYPTO_ARG",
        network: "BASE",
      });
    });

    it("converts deposits that waited when the newer cash-out settles before they move to it", async () => {
      onTestFinished(async () => {
        await database.delete(transactions).where(inArray(transactions.id, ["offramp-123", "offramp-newer"]));
      });
      await database.insert(transactions).values([
        {
          id: "offramp-123",
          credentialId: "manteca-test",
          hashes: [],
          payload: {
            type: "offramp",
            address: account,
            at: 1,
            expireAt: 1,
            claim: "holder",
            waiting: [{ id: "deposit123", amount: "1000", asset: "ARS" }],
          },
        },
        {
          id: "offramp-newer",
          credentialId: "manteca-test",
          hashes: [],
          payload: { type: "offramp", address: account, at: 2, expireAt: 2, claim: "holder" },
        },
      ]);
      vi.spyOn(manteca, "offrampState").mockImplementation(async () => {
        await database
          .update(transactions)
          .set({ payload: sql`${transactions.payload} || '{"status":"COMPLETED"}'::jsonb` })
          .where(eq(transactions.id, "offramp-newer"));
        return "paying";
      });
      vi.spyOn(manteca, "convertFiat").mockResolvedValue(false);
      vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
      spies({ stages: offrampSynthetic.stages });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      expect(manteca.convertBalanceToUsdc).toHaveBeenCalledExactlyOnceWith("100117212", "ARS", {
        externalId: expect.stringMatching(/^recover-/) as unknown,
        skipEmpty: true,
      });
      const newer = await database.query.transactions.findFirst({ where: eq(transactions.id, "offramp-newer") });
      expect(newer?.payload).not.toHaveProperty("waiting");
      expect(captureException).not.toHaveBeenCalled();
    });

    it("leaves deposits that waited to the recovery when the newer quote already ended", async () => {
      onTestFinished(async () => {
        await database.delete(transactions).where(inArray(transactions.id, ["offramp-123", "offramp-newer"]));
      });
      await database.insert(transactions).values([
        {
          id: "offramp-123",
          credentialId: "manteca-test",
          hashes: [],
          payload: {
            type: "offramp",
            address: account,
            at: 1,
            expireAt: 1,
            claim: "holder",
            waiting: [{ id: "deposit123", amount: "1000", asset: "ARS" }],
          },
        },
        {
          id: "offramp-newer",
          credentialId: "manteca-test",
          hashes: [],
          payload: { type: "offramp", address: account, at: 2, expireAt: 2 },
        },
      ]);
      vi.spyOn(manteca, "offrampState").mockResolvedValue("idle");
      vi.spyOn(manteca, "convertFiat").mockResolvedValue(false);
      vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
      spies({ stages: offrampSynthetic.stages });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      expect(manteca.convertFiat).toHaveBeenCalledExactlyOnceWith(
        "100117212",
        { claimed: false, reclaimable: false, settled: false, synthetic: "offramp-newer" },
        expect.any(Function),
      );
      expect(manteca.convertBalanceToUsdc).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("leaves deposits that waited to the buy-back when the newer quote is only open", async () => {
      onTestFinished(async () => {
        await database.delete(transactions).where(inArray(transactions.id, ["offramp-123", "offramp-newer"]));
      });
      await database.insert(transactions).values([
        {
          id: "offramp-123",
          credentialId: "manteca-test",
          hashes: [],
          payload: {
            type: "offramp",
            address: account,
            at: 1,
            expireAt: 1,
            claim: "holder",
            waiting: [{ id: "deposit123", amount: "1000", asset: "ARS" }],
          },
        },
        {
          id: "offramp-newer",
          credentialId: "manteca-test",
          hashes: [],
          payload: { type: "offramp", address: account, at: 2, expireAt: 2 },
        },
      ]);
      vi.spyOn(manteca, "convertFiat").mockResolvedValue(true);
      vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
      spies({
        stages: {
          ...offrampSynthetic.stages,
          "6": { stageType: "REFUND", assetToRefund: "ARS", amountToRefund: "100", internalRefund: true },
        },
      });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      expect(manteca.convertFiat).toHaveBeenCalledOnce();
      expect(manteca.convertBalanceToUsdc).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("closes the buy-back of deposits that waited when manteca lacks the newer offramp", async () => {
      onTestFinished(async () => {
        await database.delete(transactions).where(inArray(transactions.id, ["offramp-123", "offramp-newer"]));
      });
      await database.insert(transactions).values([
        {
          id: "offramp-123",
          credentialId: "manteca-test",
          hashes: [],
          payload: {
            type: "offramp",
            address: account,
            at: 1,
            expireAt: 1,
            claim: "holder",
            waiting: [{ id: "deposit123", amount: "1000", asset: "ARS" }],
          },
        },
        {
          id: "offramp-newer",
          credentialId: "manteca-test",
          hashes: [],
          payload: { type: "offramp", address: account, at: 2, expireAt: 2, claim: "holder" },
        },
      ]);
      vi.spyOn(manteca, "offrampState").mockResolvedValue("missing");
      vi.spyOn(manteca, "convertFiat").mockResolvedValue(false);
      vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
      spies({
        stages: {
          ...offrampSynthetic.stages,
          "6": { stageType: "REFUND", assetToRefund: "ARS", amountToRefund: "100", internalRefund: true },
        },
      });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      expect(manteca.convertFiat).toHaveBeenCalledOnce();
      await expect(
        database.query.transactions.findFirst({
          columns: { payload: true },
          where: eq(transactions.id, "offramp-123"),
        }),
      ).resolves.toMatchObject({ payload: { reclaimable: { ARS: "100" }, reclaimed: false } });
    });

    it("leaves the refunded currency to the recovery when a newer cash-out is unsettled after a buy-back", async () => {
      onTestFinished(async () => {
        await database.delete(transactions).where(inArray(transactions.id, ["offramp-123", "offramp-newer"]));
      });
      await database.insert(transactions).values([
        {
          id: "offramp-123",
          credentialId: "manteca-test",
          hashes: [],
          payload: {
            type: "offramp",
            address: account,
            at: 1,
            expireAt: 1,
            claim: "holder",
            waiting: [
              { id: "deposit123", amount: "1000", asset: "ARS" },
              { id: "deposit456", amount: "50", asset: "BRL" },
            ],
          },
        },
        {
          id: "offramp-newer",
          credentialId: "manteca-test",
          hashes: [],
          payload: { type: "offramp", address: account, at: 2, expireAt: 2, claim: "holder" },
        },
      ]);
      vi.spyOn(manteca, "convertFiat").mockResolvedValue(true);
      vi.spyOn(manteca, "offrampState").mockResolvedValue("unsettled");
      vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
      spies({
        stages: {
          ...offrampSynthetic.stages,
          "6": { stageType: "REFUND", assetToRefund: "ARS", amountToRefund: "100", internalRefund: true },
        },
      });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      expect(manteca.convertFiat).not.toHaveBeenCalled();
      expect(manteca.convertBalanceToUsdc).toHaveBeenCalledExactlyOnceWith("100117212", "BRL", {
        externalId: expect.stringMatching(/^recover-/) as unknown,
        skipEmpty: true,
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("reports deposits that waited when moving them fails after a buy-back", async () => {
      onTestFinished(async () => {
        await database.delete(transactions).where(inArray(transactions.id, ["offramp-123", "offramp-newer"]));
      });
      await database.insert(transactions).values([
        {
          id: "offramp-123",
          credentialId: "manteca-test",
          hashes: [],
          payload: {
            type: "offramp",
            address: account,
            at: 1,
            expireAt: 1,
            claim: "holder",
            waiting: [{ id: "deposit123", amount: "1000", asset: "ARS" }],
          },
        },
        {
          id: "offramp-newer",
          credentialId: "manteca-test",
          hashes: [],
          payload: { type: "offramp", address: account, at: 2, expireAt: 2, claim: "holder" },
        },
      ]);
      vi.spyOn(manteca, "convertFiat").mockResolvedValue(true);
      vi.spyOn(manteca, "offrampState").mockResolvedValue("paying");
      vi.spyOn(database, "update").mockImplementationOnce(() => {
        throw new Error("lookup");
      });
      const { withdrawBalance } = spies({
        stages: {
          ...offrampSynthetic.stages,
          "6": { stageType: "REFUND", assetToRefund: "ARS", amountToRefund: "100", internalRefund: true },
        },
      });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("lookup"), {
        level: "error",
        contexts: { waiting: { deposits: [{ id: "deposit123", amount: "1000", asset: "ARS" }] } },
      });
      expect(withdrawBalance).toHaveBeenCalledExactlyOnceWith("100117212", "USDC", account, {
        amount: "1",
        externalId: "return-synthetic123-CRYPTO_ARG",
        legalEntity: "CRYPTO_ARG",
        network: "BASE",
      });
    });

    it("buys back the internal ars of a mixed refund that also left manteca", async () => {
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-123"));
      });
      await database.insert(transactions).values({
        id: "offramp-123",
        credentialId: "manteca-test",
        hashes: [],
        payload: { type: "offramp", address: account, at: 1, expireAt: 1, claim: "holder" },
      });
      vi.spyOn(manteca, "convertFiat").mockResolvedValue(true);
      const { withdrawBalance } = spies({
        stages: {
          ...offrampSynthetic.stages,
          "6": { stageType: "REFUND", assetToRefund: "ARS", amountToRefund: "100", internalRefund: true },
          "7": { stageType: "REFUND", assetToRefund: "ARS", amountToRefund: "50", internalRefund: false },
        },
      });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(manteca.convertFiat).toHaveBeenCalledExactlyOnceWith(
        "100117212",
        {
          claimed: true,
          reclaimable: { ARS: "100" },
          settled: true,
          synthetic: "offramp-123",
        },
        expect.any(Function),
      );
      expect(withdrawBalance).toHaveBeenCalledOnce();
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details } }],
        [{ message: "MantecaOfframpRefund", level: "error", contexts: { details } }],
      ]);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Withdraw canceled"),
        contents: t("{{amount}} USDC is on its way back to your account. Contact support to recover the rest.", {
          amount: f("1"),
        }),
        idempotencyKey: v5("https://exact.ly/offramp/synthetic123/CANCELLED", v5.URL),
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      [
        "an unknown asset",
        { "4": { stageType: "REFUND", assetToRefund: "EUR", amountToRefund: "10", internalRefund: true } },
      ],
      ["no asset", { "4": { stageType: "REFUND", amountToRefund: "10", internalRefund: true } }],
      [
        "an unknown asset next to usdc",
        { "6": { stageType: "REFUND", assetToRefund: "EUR", amountToRefund: "10", internalRefund: true } },
      ],
    ])("sends an internal refund in %s to support without reclaiming it", async (_, refunds) => {
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-123"));
      });
      await database.insert(transactions).values({
        id: "offramp-123",
        credentialId: "manteca-test",
        hashes: [],
        payload: { type: "offramp", address: account, at: 1, expireAt: 1, claim: "holder" },
      });
      vi.spyOn(manteca, "convertFiat").mockResolvedValue(true);
      const usdc = !("4" in refunds);
      const { withdrawBalance } = spies({ stages: { ...offrampSynthetic.stages, ...refunds } });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      await vi.waitFor(() =>
        expect(manteca.convertFiat).toHaveBeenCalledExactlyOnceWith(
          "100117212",
          {
            claimed: true,
            reclaimable: false,
            settled: true,
            synthetic: "offramp-123",
          },
          expect.any(Function),
        ),
      );
      expect(withdrawBalance).toHaveBeenCalledTimes(usdc ? 1 : 0);
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details } }],
        [{ message: "MantecaOfframpRefund", level: "error", contexts: { details } }],
      ]);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith(
        usdc
          ? {
              userId: account,
              headings: t("Withdraw canceled"),
              contents: t("{{amount}} USDC is on its way back to your account. Contact support to recover the rest.", {
                amount: f("1"),
              }),
              idempotencyKey: v5("https://exact.ly/offramp/synthetic123/CANCELLED", v5.URL),
            }
          : {
              userId: account,
              headings: t("Withdraw canceled"),
              contents: t("Contact support to recover your funds."),
              idempotencyKey: v5("https://exact.ly/offramp/synthetic123/CANCELLED/support", v5.URL),
            },
      );
      expect(captureException).not.toHaveBeenCalled();
      const row = await database.query.transactions.findFirst({ where: eq(transactions.id, "offramp-123") });
      expect(row?.payload).toStrictEqual({
        type: "offramp",
        address: account,
        at: 1,
        expireAt: 1,
        claim: "holder",
        status: "CANCELLED",
        raw: { synthetic: expect.any(Object) as object },
      });
    });

    it("buys back an internal ars refund that comes with a usdc refund", async () => {
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-123"));
      });
      await database.insert(transactions).values({
        id: "offramp-123",
        credentialId: "manteca-test",
        hashes: [],
        payload: { type: "offramp", address: account, at: 1, expireAt: 1, claim: "holder" },
      });
      vi.spyOn(manteca, "convertFiat").mockResolvedValue(true);
      const { withdrawBalance } = spies({
        stages: {
          ...offrampSynthetic.stages,
          "6": { stageType: "REFUND", assetToRefund: "ARS", amountToRefund: "100", internalRefund: true },
        },
      });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(withdrawBalance).toHaveBeenCalledExactlyOnceWith("100117212", "USDC", account, {
        amount: "1",
        externalId: "return-synthetic123-CRYPTO_ARG",
        legalEntity: "CRYPTO_ARG",
        network: "BASE",
      });
      await vi.waitFor(() =>
        expect(manteca.convertFiat).toHaveBeenCalledExactlyOnceWith(
          "100117212",
          {
            claimed: true,
            reclaimable: { ARS: "100" },
            settled: true,
            synthetic: "offramp-123",
          },
          expect.any(Function),
        ),
      );
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details } }],
        [{ message: "MantecaOfframpRefund", level: "info", contexts: { details } }],
      ]);
      expect(captureException).not.toHaveBeenCalled();
      const row = await database.query.transactions.findFirst({ where: eq(transactions.id, "offramp-123") });
      expect(row?.payload).toStrictEqual({
        type: "offramp",
        address: account,
        at: 1,
        expireAt: 1,
        claim: "holder",
        status: "CANCELLED",
        raw: { synthetic: expect.any(Object) as object },
        reclaimable: { ARS: "100" },
        reclaimed: true,
      });
    });

    it.each([null, "abc"])(
      "leaves an internal ars refund with amount %s to support and recovers the balance",
      async (amountToRefund) => {
        onTestFinished(async () => {
          await database.delete(transactions).where(eq(transactions.id, "offramp-123"));
        });
        await database.insert(transactions).values({
          id: "offramp-123",
          credentialId: "manteca-test",
          hashes: [],
          payload: { type: "offramp", address: account, at: 1, expireAt: 1, claim: "holder" },
        });
        vi.spyOn(manteca, "convertFiat").mockResolvedValue(true);
        const { withdrawBalance } = spies({
          stages: {
            ...offrampSynthetic.stages,
            "6": { stageType: "REFUND", assetToRefund: "ARS", amountToRefund, internalRefund: true },
          },
        });
        vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

        const response = await postSynthetic();

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(withdrawBalance).toHaveBeenCalledOnce();
        expect(manteca.convertFiat).toHaveBeenCalledOnce();
        expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
          [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details } }],
          [{ message: "MantecaOfframpRefund", level: "error", contexts: { details } }],
        ]);
        const row = await database.query.transactions.findFirst({ where: eq(transactions.id, "offramp-123") });
        expect(row?.payload).not.toHaveProperty("reclaimable");
      },
    );

    it.each([
      ["of the refund stage", "CRYPTO_GLOBAL", "CRYPTO_ARG", "CRYPTO_ARG", "CRYPTO_GLOBAL"],
      ["of the deposit stage", undefined, "CRYPTO_ARG", "CRYPTO_GLOBAL", "CRYPTO_ARG"],
      ["of the order stage", undefined, undefined, "CRYPTO_ARG", "CRYPTO_ARG"],
      ["of no stage", undefined, undefined, undefined, undefined],
      ["of stages with null entities", null, null, null, undefined],
    ])("returns a refund with the legal entity %s", async (_, refunded, deposited, ordered, legalEntity) => {
      const { withdrawBalance } = spies({
        stages: {
          "1": { ...offrampSynthetic.stages["1"], legalEntity: deposited },
          "2": { ...offrampSynthetic.stages["2"], legalEntity: ordered },
          "4": { ...offrampSynthetic.stages["4"], legalEntity: refunded },
        },
      });

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(withdrawBalance).toHaveBeenCalledExactlyOnceWith("100117212", "USDC", account, {
        amount: "1",
        externalId: legalEntity ? `return-synthetic123-${legalEntity}` : "return-synthetic123",
        legalEntity,
        network: "BASE",
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns the usdc refunds of each legal entity from it", async () => {
      const { withdrawBalance } = spies({
        stages: {
          ...offrampSynthetic.stages,
          "6": { ...offrampSynthetic.stages["4"], legalEntity: "CRYPTO_GLOBAL", amountToRefund: "0.5" },
          "7": { ...offrampSynthetic.stages["4"], legalEntity: "CRYPTO_GLOBAL", amountToRefund: "0.25" },
          "8": { ...offrampSynthetic.stages["4"], legalEntity: null, amountToRefund: "2" },
        },
      });

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(withdrawBalance.mock.calls).toStrictEqual([
        [
          "100117212",
          "USDC",
          account,
          { amount: "3", externalId: "return-synthetic123-CRYPTO_ARG", legalEntity: "CRYPTO_ARG", network: "BASE" },
        ],
        [
          "100117212",
          "USDC",
          account,
          {
            amount: "0.75",
            externalId: "return-synthetic123-CRYPTO_GLOBAL",
            legalEntity: "CRYPTO_GLOBAL",
            network: "BASE",
          },
        ],
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("tells the user only the refund that started", async () => {
      const { withdrawBalance } = spies({
        stages: {
          ...offrampSynthetic.stages,
          "6": { ...offrampSynthetic.stages["4"], legalEntity: "CRYPTO_GLOBAL", amountToRefund: "0.5" },
        },
      });
      withdrawBalance.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(withdrawBalance.mock.calls).toStrictEqual([
        [
          "100117212",
          "USDC",
          account,
          { amount: "1", externalId: "return-synthetic123-CRYPTO_ARG", legalEntity: "CRYPTO_ARG", network: "BASE" },
        ],
        [
          "100117212",
          "USDC",
          account,
          {
            amount: "0.5",
            externalId: "return-synthetic123-CRYPTO_GLOBAL",
            legalEntity: "CRYPTO_GLOBAL",
            network: "BASE",
          },
        ],
      ]);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Withdraw canceled"),
        contents: t("{{amount}} USDC is on its way back to your account.", { amount: f("1") }),
        idempotencyKey: v5("https://exact.ly/offramp/synthetic123/CANCELLED", v5.URL),
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns the usdc refunds of a known and an unknown legal entity apart", async () => {
      const { withdrawBalance } = spies({
        stages: {
          "1": { ...offrampSynthetic.stages["1"], legalEntity: null },
          "4": { ...offrampSynthetic.stages["4"], legalEntity: null },
          "6": { ...offrampSynthetic.stages["4"], legalEntity: "CRYPTO_GLOBAL" },
        },
      });

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(withdrawBalance.mock.calls).toStrictEqual([
        [
          "100117212",
          "USDC",
          account,
          { amount: "1", externalId: "return-synthetic123", legalEntity: undefined, network: "BASE" },
        ],
        [
          "100117212",
          "USDC",
          account,
          {
            amount: "1",
            externalId: "return-synthetic123-CRYPTO_GLOBAL",
            legalEntity: "CRYPTO_GLOBAL",
            network: "BASE",
          },
        ],
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["without user fields", {}],
      ["with a null user", { userExternalId: null }],
      ["with an unreadable user", { userExternalId: 1 }],
      ["of a company user", { userExternalId: "Exactly-argentina" }],
    ])("identifies no one from an update %s", async (_, data) => {
      const { withdrawBalance } = spies({ userExternalId: "Exactly-argentina" });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic(data);

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "credential not found" });
      expect(setUser).not.toHaveBeenCalled();
      expect(vi.mocked(captureEvent).mock.lastCall).toStrictEqual([
        {
          message: "MantecaOfframpRefund",
          level: "info",
          contexts: { details },
        },
      ]);
      expect(withdrawBalance).not.toHaveBeenCalled();
    });

    it("identifies the user of an offramp before capturing its update", async () => {
      const { getRampSynthetic } = spies();
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("deposit");

      const response = await postSynthetic({ status: "COMPLETED", userExternalId });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(vi.mocked(setUser).mock.calls).toStrictEqual([[{ id: account }], [{ id: account }]]);
      expect(setUser).toHaveBeenCalledBefore(vi.mocked(captureEvent));
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        [
          {
            message: "MantecaSyntheticStatusUpdate",
            level: "info",
            contexts: { details: { ...details, status: "COMPLETED" } },
          },
        ],
        [
          {
            message: "MantecaOfframpDepositUnexpected",
            level: "error",
            tags: { reason: "no amount" },
            contexts: { details: { ...details, status: "COMPLETED" }, leftover: { deposited: "0" } },
          },
        ],
      ]);
      expect(getRampSynthetic).toHaveBeenCalledExactlyOnceWith(details.id);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("identifies the user of a refund before capturing anything", async () => {
      spies();

      const response = await postSynthetic({ userExternalId });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(vi.mocked(setUser).mock.calls).toStrictEqual([[{ id: account }], [{ id: account }]]);
      expect(setUser).toHaveBeenCalledBefore(vi.mocked(captureEvent));
      expect(captureEvent).toHaveBeenCalledTimes(2);
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["a completed synthetic without the prefix", { status: "COMPLETED", externalId: "ramp-123" }],
      ["a cancelled synthetic without the prefix", { externalId: "ramp-123" }],
      ["a cancelled synthetic without external id", { externalId: undefined }],
    ])("doesn't read %s", async (_, data) => {
      const { getRampSynthetic, withdrawBalance } = spies();

      const response = await postSynthetic(data);

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(getRampSynthetic).not.toHaveBeenCalled();
      expect(withdrawBalance).not.toHaveBeenCalled();
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: "MantecaSyntheticStatusUpdate", level: "info" }),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    describe("when it completes", () => {
      const stages = {
        "1": { ...offrampSynthetic.stages["1"], detectedAmount: "2.00000000" },
        "2": { ...offrampSynthetic.stages["2"], orderId: "order123" },
        "3": offrampSynthetic.stages["3"],
      };
      const completed = { ...details, status: "COMPLETED" };
      beforeEach(() => {
        vi.mocked(captureEvent).mockReturnValue("event");
      });
      const order = {
        id: "order123",
        userNumberId: "100117212",
        legalEntity: "CRYPTO_ARG",
        status: "COMPLETED" as const,
        side: "SELL" as const,
        asset: "USDC",
        assetAmount: "2.00000000",
        filledAmount: "2.00000000",
      };

      it.each([
        [
          "a partial sale",
          { filledAmount: "1.50000000" },
          "0.5",
          "1.5",
          {
            headings: t("Withdraw completed"),
            contents: t("{{amount}} {{asset}} withdrawn. {{rest}} USDC is on its way back to your account.", {
              amount: f("1.5"),
              asset: "USDC",
              rest: f("0.5"),
            }),
          },
        ],
        [
          "a reverted sale",
          { status: "CANCELLED" as const, filledAmount: "0" },
          "2",
          "0",
          {
            headings: t("Withdraw canceled"),
            contents: t("{{amount}} USDC is on its way back to your account.", { amount: f("2") }),
          },
        ],
        [
          "a partially filled cancel",
          { status: "CANCELLED" as const, filledAmount: "0.50000000" },
          "1.5",
          "0.5",
          {
            headings: t("Withdraw completed"),
            contents: t("{{amount}} {{asset}} withdrawn. {{rest}} USDC is on its way back to your account.", {
              amount: f("0.5"),
              asset: "USDC",
              rest: f("1.5"),
            }),
          },
        ],
      ])("returns the usdc left after %s", async (_, sale, amount, sold, push) => {
        const { getDeposit, withdrawBalance } = spies({ stages });
        const getOrder = vi.spyOn(manteca, "getOrder").mockResolvedValue({ ...order, ...sale });

        const response = await postSynthetic({ status: "COMPLETED" });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(getOrder).toHaveBeenCalledExactlyOnceWith("order123");
        expect(getDeposit).toHaveBeenCalledExactlyOnceWith("6b116e825a21fdb97b14badf");
        expect(withdrawBalance).toHaveBeenCalledExactlyOnceWith("100117212", "USDC", account, {
          amount,
          externalId: "return-synthetic123-CRYPTO_ARG",
          legalEntity: "CRYPTO_ARG",
          network: "BASE",
          retry: false,
        });
        expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
          [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details: completed } }],
          [
            {
              message: "MantecaOfframpLeftover",
              level: "info",
              tags: { leftover: amount },
              contexts: { details: completed, leftover: { deposited: "2", sold } },
            },
          ],
        ]);
        expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
          userId: account,
          ...push,
          idempotencyKey: v5("https://exact.ly/offramp/synthetic123/COMPLETED", v5.URL),
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns the whole deposit with an order outside an entity from the deposit's entity", async () => {
        const { withdrawBalance } = spies({ stages });
        const getOrder = vi
          .spyOn(manteca, "getOrder")
          .mockResolvedValue({ ...order, status: "CANCELLED", filledAmount: "0", legalEntity: null });

        const response = await postSynthetic({ status: "COMPLETED" });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(getOrder).toHaveBeenCalledExactlyOnceWith(order.id);
        expect(withdrawBalance).toHaveBeenCalledExactlyOnceWith("100117212", "USDC", account, {
          amount: "2",
          externalId: "return-synthetic123-CRYPTO_ARG",
          legalEntity: "CRYPTO_ARG",
          network: "BASE",
          retry: false,
        });
        expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
          [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details: completed } }],
          [
            {
              message: "MantecaOfframpLeftover",
              level: "info",
              tags: { leftover: "2" },
              contexts: { details: completed, leftover: { deposited: "2", sold: "0" } },
            },
          ],
        ]);
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        ["usdc without a peso payout", stages, f("2"), "USDC"],
        [
          "the pesos paid out",
          { ...stages, "3": { ...stages["3"], asset: "ARS", amount: "1394.48" } },
          f("1394.48"),
          "ARS",
        ],
        ["the brl paid out", { ...stages, "3": { ...stages["3"], asset: "BRL", amount: "10.52" } }, f("10.52"), "BRL"],
        [
          "usdc for a zero peso payout",
          { ...stages, "3": { ...stages["3"], asset: "ARS", amount: "0" } },
          f("2"),
          "USDC",
          true,
        ],
      ])("tells the user the %s when the whole deposit sold", async (_, paid, amount, asset, unread = false) => {
        const { withdrawBalance } = spies({ stages: paid });
        vi.spyOn(manteca, "getOrder").mockResolvedValue(order);

        const response = await postSynthetic({ status: "COMPLETED" });

        expect(response.status).toBe(200);
        expect(withdrawBalance).not.toHaveBeenCalled();
        expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
          message: "MantecaSyntheticStatusUpdate",
          level: "info",
          contexts: { details: completed },
        });
        expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
          userId: account,
          headings: t("Withdraw completed"),
          contents: t("{{amount}} {{asset}} withdrawn", { amount, asset }),
          idempotencyKey: v5("https://exact.ly/offramp/synthetic123/COMPLETED", v5.URL),
        });
        expect(vi.mocked(captureException).mock.calls).toStrictEqual(
          [
            [
              expect.objectContaining({ name: "ValiError" }),
              { level: "error", contexts: { offramp: { id: details.externalId, provider: "manteca" } } },
            ],
          ].slice(0, unread ? 1 : 0),
        );
      });

      it("returns nothing for a leftover below a usdc unit", async () => {
        const { withdrawBalance } = spies({ stages });
        vi.spyOn(manteca, "getOrder").mockResolvedValue({ ...order, filledAmount: "1.99999999" });

        const response = await postSynthetic({ status: "COMPLETED" });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(withdrawBalance).not.toHaveBeenCalled();
        expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
          message: "MantecaSyntheticStatusUpdate",
          level: "info",
          contexts: { details: completed },
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        [
          "the pesos and destination it paid",
          {
            ...stages,
            "3": {
              ...stages["3"],
              asset: "ARS",
              amount: "1394.48",
              destination: { address: "2850590940090418135201" },
              withdrawId: "withdraw123",
            },
          },
          { amount: 1394.48, destination: "2850590940090418135201" },
          { id: "withdraw123", numberId: "100022740", nationalId: "0000253100000000123456" },
        ],
        [
          "the amount without a destination it can't read",
          {
            ...stages,
            "3": { ...stages["3"], asset: "ARS", amount: "1394.48", destination: "2850590940090418135201" },
          },
          { amount: 1394.48 },
          undefined,
        ],
      ])("records %s on the offramp", async (_, paid, payout, withdraw) => {
        const events = await listen(account);
        spies({ stages: paid });
        const getFullWithdraw = vi.spyOn(manteca, "getFullWithdraw").mockResolvedValue(withdraw ?? {});
        const getOrder = vi.spyOn(manteca, "getOrder").mockResolvedValue(order);
        onTestFinished(async () => {
          await database.delete(transactions).where(eq(transactions.id, "offramp-recorded"));
        });
        await database.insert(transactions).values({
          id: "offramp-recorded",
          credentialId: "manteca-test",
          hashes: [zeroHash],
          payload: { type: "offramp", provider: "manteca", status: "ACTIVE", currency: "ARS", quote: 1394.48 },
        });

        const response = await postSynthetic({ status: "COMPLETED", externalId: "offramp-recorded" });

        expect(response.status).toBe(200);
        await expect(
          database.query.transactions.findFirst({
            columns: { payload: true },
            where: eq(transactions.id, "offramp-recorded"),
          }),
        ).resolves.toStrictEqual({
          payload: {
            type: "offramp",
            provider: "manteca",
            status: "COMPLETED",
            currency: "ARS",
            quote: 1394.48,
            ...payout,
            raw: { synthetic: { ...ramp, stages: paid }, ...(withdraw && { withdraw }) },
          },
        });
        expect(getFullWithdraw.mock.calls).toStrictEqual(withdraw ? [[withdraw.id]] : []);
        expect(
          getFullWithdraw.mock.invocationCallOrder.filter((at) => at > (getOrder.mock.invocationCallOrder[0] ?? 0)),
        ).toStrictEqual([]);
        await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("activity"));
        expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
          userId: account,
          headings: t("Withdraw completed"),
          contents: t("{{amount}} {{asset}} withdrawn", { amount: f("1394.48"), asset: "ARS" }),
          idempotencyKey: v5("https://exact.ly/offramp/synthetic123/COMPLETED", v5.URL),
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("records a paid offramp when the withdraw can't be read", async () => {
        const paid = { ...stages, "3": { ...stages["3"], asset: "ARS", amount: "1394.48", withdrawId: "withdraw123" } };
        spies({ stages: paid });
        vi.spyOn(manteca, "getOrder").mockResolvedValue(order);
        const error = new Error("manteca down");
        vi.spyOn(manteca, "getFullWithdraw").mockRejectedValue(error);
        onTestFinished(async () => {
          await database.delete(transactions).where(eq(transactions.id, "offramp-unread"));
        });
        await database.insert(transactions).values({
          id: "offramp-unread",
          credentialId: "manteca-test",
          hashes: [zeroHash],
          payload: { type: "offramp", provider: "manteca", status: "ACTIVE", currency: "ARS" },
        });

        const response = await postSynthetic({ status: "COMPLETED", externalId: "offramp-unread" });

        expect(response.status).toBe(200);
        await expect(
          database.query.transactions.findFirst({
            columns: { payload: true },
            where: eq(transactions.id, "offramp-unread"),
          }),
        ).resolves.toStrictEqual({
          payload: {
            type: "offramp",
            provider: "manteca",
            status: "COMPLETED",
            currency: "ARS",
            amount: 1394.48,
            destination: "1111111111111111111111",
            raw: { synthetic: { ...ramp, stages: paid } },
          },
        });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
          level: "warning",
          contexts: { offramp: { id: "offramp-unread" } },
        });
      });

      it("keeps the transfer id of a paid offramp when a replay reads none", async () => {
        const paid = { ...stages, "3": { ...stages["3"], asset: "ARS", amount: "1394.48", withdrawId: "withdraw123" } };
        const withdraw = { id: "withdraw123", nationalId: "0000253100000000123456" };
        spies({ stages: paid });
        vi.spyOn(manteca, "getOrder").mockResolvedValue(order);
        vi.spyOn(manteca, "getFullWithdraw").mockResolvedValue({});
        onTestFinished(async () => {
          await database.delete(transactions).where(eq(transactions.id, "offramp-replayed"));
        });
        await database.insert(transactions).values({
          id: "offramp-replayed",
          credentialId: "manteca-test",
          hashes: [zeroHash],
          payload: { type: "offramp", provider: "manteca", status: "COMPLETED", currency: "ARS", raw: { withdraw } },
        });

        const response = await postSynthetic({ status: "COMPLETED", externalId: "offramp-replayed" });

        expect(response.status).toBe(200);
        await expect(
          database.query.transactions.findFirst({
            columns: { payload: true },
            where: eq(transactions.id, "offramp-replayed"),
          }),
        ).resolves.toStrictEqual({
          payload: {
            type: "offramp",
            provider: "manteca",
            status: "COMPLETED",
            currency: "ARS",
            amount: 1394.48,
            destination: "1111111111111111111111",
            raw: { withdraw, synthetic: { ...ramp, stages: paid } },
          },
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("records a sale that filled nothing as canceled", async () => {
        const events = await listen(account);
        const { withdrawBalance } = spies({ stages });
        vi.spyOn(manteca, "getOrder").mockResolvedValue({ ...order, status: "CANCELLED", filledAmount: "0" });
        onTestFinished(async () => {
          await database.delete(transactions).where(eq(transactions.id, "offramp-reverted"));
        });
        await database.insert(transactions).values({
          id: "offramp-reverted",
          credentialId: "manteca-test",
          hashes: [zeroHash],
          payload: { type: "offramp", provider: "manteca", status: "ACTIVE", currency: "ARS" },
        });

        const response = await postSynthetic({ status: "COMPLETED", externalId: "offramp-reverted" });

        expect(response.status).toBe(200);
        await expect(
          database.query.transactions.findFirst({
            columns: { payload: true },
            where: eq(transactions.id, "offramp-reverted"),
          }),
        ).resolves.toStrictEqual({
          payload: {
            type: "offramp",
            provider: "manteca",
            status: "CANCELLED",
            currency: "ARS",
            raw: { synthetic: { ...ramp, stages } },
          },
        });
        expect(withdrawBalance).toHaveBeenCalledExactlyOnceWith("100117212", "USDC", account, {
          amount: "2",
          externalId: "return-synthetic123-CRYPTO_ARG",
          legalEntity: "CRYPTO_ARG",
          network: "BASE",
          retry: false,
        });
        await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("activity"));
        expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
          userId: account,
          headings: t("Withdraw canceled"),
          contents: t("{{amount}} USDC is on its way back to your account.", { amount: f("2") }),
          idempotencyKey: v5("https://exact.ly/offramp/synthetic123/COMPLETED", v5.URL),
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("fails a cash-out record it can't update so manteca retries it", async () => {
        const { withdrawBalance } = spies({ stages });
        vi.spyOn(manteca, "getOrder").mockResolvedValue(order);
        vi.spyOn(database, "with").mockReturnValueOnce({
          update: () => ({
            set: () => ({
              from: () => ({ where: () => ({ returning: () => Promise.reject(new Error("database down")) }) }),
            }),
          }),
        } as never);

        const response = await postSynthetic({ status: "COMPLETED" });

        expect(response.status).toBe(500);
        expect(withdrawBalance).not.toHaveBeenCalled();
        expect(sendPushNotificationMock).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        ["an order stage without its order", { ...stages, "2": offrampSynthetic.stages["2"] }, "no order id", false],
        ["no order stage", { "1": stages["1"], "3": stages["3"] }, "no order", false],
        [
          "no order stage with a peso payout",
          { "1": stages["1"], "3": { ...stages["3"], asset: "ARS", amount: "1394.48" } },
          "no order",
          true,
        ],
      ])("returns nothing for %s", async (_, ordered, reason, payout) => {
        const { withdrawBalance } = spies({ stages: ordered });
        const getOrder = vi.spyOn(manteca, "getOrder");

        const response = await postSynthetic({ status: "COMPLETED" });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(getOrder).not.toHaveBeenCalled();
        expect(withdrawBalance).not.toHaveBeenCalled();
        expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
          [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details: completed } }],
          [
            {
              message: "MantecaOfframpOrderUnexpected",
              level: "error",
              tags: { reason },
              contexts: { details: completed, leftover: { deposited: "2", sold: "0" }, orders: { orders: [] } },
            },
          ],
        ]);
        expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
          userId: account,
          ...(payout
            ? {
                headings: t("Withdraw completed"),
                contents: t("Your funds are on the way to your bank"),
                idempotencyKey: v5("https://exact.ly/offramp/synthetic123/COMPLETED", v5.URL),
              }
            : {
                headings: t("Withdrawal in progress"),
                contents: t("We're checking your withdrawal. Contact support if it doesn't arrive."),
                idempotencyKey: v5("https://exact.ly/offramp/synthetic123/COMPLETED/review", v5.URL),
              }),
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        ["a deposit without its amount", { ...stages, "4": offrampSynthetic.stages["1"] }, "no amount", "2"],
        ["no deposit", { "2": stages["2"], "3": stages["3"] }, "no deposit", "0"],
      ])("returns nothing for %s", async (_, deposits, reason, deposited) => {
        const { withdrawBalance } = spies({ stages: deposits });
        const getOrder = vi.spyOn(manteca, "getOrder");

        const response = await postSynthetic({ status: "COMPLETED" });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(getOrder).not.toHaveBeenCalled();
        expect(withdrawBalance).not.toHaveBeenCalled();
        expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
          [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details: completed } }],
          [
            {
              message: "MantecaOfframpDepositUnexpected",
              level: "error",
              tags: { reason },
              contexts: { details: completed, leftover: { deposited } },
            },
          ],
        ]);
        expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
          userId: account,
          headings: t("Withdrawal in progress"),
          contents: t("We're checking your withdrawal. Contact support if it doesn't arrive."),
          idempotencyKey: v5("https://exact.ly/offramp/synthetic123/COMPLETED/review", v5.URL),
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        [
          "the peso payout",
          { ...stages["3"], asset: "ARS", amount: "2042.08" },
          t("Withdraw completed"),
          t("{{amount}} {{asset}} withdrawn", { amount: f("2042.08"), asset: "ARS" }),
          "",
        ],
        [
          "a check of a payout without its amount",
          stages["3"],
          t("Withdrawal in progress"),
          t("We're checking your withdrawal. Contact support if it doesn't arrive."),
          "/review",
        ],
      ])("tells %s of an offramp at the locked price", async (_, payout, headings, contents, step) => {
        const { getDeposit, withdrawBalance } = spies({ stages: { "1": stages["2"], "2": payout } });
        const getOrder = vi.spyOn(manteca, "getOrder");
        const convertFiat = vi.spyOn(manteca, "convertFiat");
        onTestFinished(async () => {
          await database.delete(transactions).where(eq(transactions.id, "offramp-quoted"));
        });
        await database
          .insert(transactions)
          .values({ id: "offramp-quoted", credentialId: "manteca-test", hashes: [zeroHash], payload: quoted });

        const response = await postSynthetic({ status: "COMPLETED", externalId: "offramp-quoted" });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(getOrder).not.toHaveBeenCalled();
        expect(getDeposit).not.toHaveBeenCalled();
        expect(withdrawBalance).not.toHaveBeenCalled();
        expect(convertFiat).toHaveBeenCalledOnce();
        expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
          message: "MantecaSyntheticStatusUpdate",
          level: "info",
          contexts: { details: { ...completed, externalId: "offramp-quoted" } },
        });
        expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
          userId: account,
          headings,
          contents,
          idempotencyKey: v5(`https://exact.ly/offramp/synthetic123/COMPLETED${step}`, v5.URL),
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("tells the user of a completed payment to a typed cvu without touching the company account", async () => {
        const { withdrawBalance } = spies({
          userExternalId: "Exactly-argentina",
          userNumberId: "100114168",
          stages: { "1": stages["2"], "2": { ...stages["3"], asset: "ARS", amount: "2042.08" } },
        });
        const convertFiat = vi.spyOn(manteca, "convertFiat");
        onTestFinished(async () => {
          await database.delete(transactions).where(eq(transactions.id, "offramp-quoted"));
        });
        await database.insert(transactions).values({
          id: "offramp-quoted",
          credentialId: "manteca-test",
          hashes: [zeroHash],
          payload: { ...quoted, pay: { amount: "2042.08" }, operation: zeroHash },
        });
        const events = await listen(account);

        const response = await postSynthetic({ status: "COMPLETED", externalId: "offramp-quoted" });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(withdrawBalance).not.toHaveBeenCalled();
        expect(convertFiat).not.toHaveBeenCalled();
        expect(setUser).toHaveBeenLastCalledWith({ id: account });
        expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
          userId: account,
          headings: t("Payment completed"),
          contents: t("You paid {{amount}} to {{merchant}}", {
            amount: f("2042.08", "ARS"),
            merchant: "PEREZ JUAN CARLOS",
          }),
          idempotencyKey: v5("https://exact.ly/offramp/synthetic123/COMPLETED", v5.URL),
        });
        await vi.waitFor(() =>
          expect(events.mock.calls.filter(([kind]) => kind === "pay")).toStrictEqual([
            ["pay", { userOpHash: zeroHash, id: "offramp-quoted", status: "COMPLETED" }],
          ]),
        );
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns the usdc left after orders without an entity in either form", async () => {
        const { withdrawBalance } = spies({ stages: { ...stages, "4": { ...stages["2"], orderId: "order456" } } });
        vi.spyOn(manteca, "getOrder")
          .mockResolvedValueOnce({ ...order, legalEntity: null, filledAmount: "1" })
          .mockResolvedValueOnce({ ...order, id: "order456", legalEntity: undefined, filledAmount: "0.5" });

        const response = await postSynthetic({ status: "COMPLETED" });

        expect(response.status).toBe(200);
        expect(withdrawBalance).toHaveBeenCalledExactlyOnceWith("100117212", "USDC", account, {
          amount: "0.5",
          externalId: "return-synthetic123-CRYPTO_ARG",
          legalEntity: "CRYPTO_ARG",
          network: "BASE",
          retry: false,
        });
        expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
          [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details: completed } }],
          [
            {
              message: "MantecaOfframpLeftover",
              level: "info",
              tags: { leftover: "0.5" },
              contexts: { details: completed, leftover: { deposited: "2", sold: "1.5" } },
            },
          ],
        ]);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns the usdc left in the order entity when the deposit has none", async () => {
        const { withdrawBalance } = spies({ stages: { ...stages, "1": { ...stages["1"], legalEntity: null } } });
        vi.spyOn(manteca, "getOrder").mockResolvedValue({ ...order, filledAmount: "1.5" });

        const response = await postSynthetic({ status: "COMPLETED" });

        expect(response.status).toBe(200);
        expect(withdrawBalance).toHaveBeenCalledExactlyOnceWith("100117212", "USDC", account, {
          amount: "0.5",
          externalId: "return-synthetic123-CRYPTO_ARG",
          legalEntity: "CRYPTO_ARG",
          network: "BASE",
          retry: false,
        });
        expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
          [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details: completed } }],
          [
            {
              message: "MantecaOfframpLeftover",
              level: "info",
              tags: { leftover: "0.5" },
              contexts: { details: completed, leftover: { deposited: "2", sold: "1.5" } },
            },
          ],
        ]);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns nothing for orders in more than one legal entity", async () => {
        const { withdrawBalance } = spies({ stages: { ...stages, "4": { ...stages["2"], orderId: "order456" } } });
        const other = { ...order, id: "order456", legalEntity: "CRYPTO_GLOBAL", filledAmount: "0" };
        vi.spyOn(manteca, "getOrder")
          .mockResolvedValueOnce({ ...order, filledAmount: "1" })
          .mockResolvedValueOnce(other);

        const response = await postSynthetic({ status: "COMPLETED" });

        expect(response.status).toBe(200);
        expect(withdrawBalance).not.toHaveBeenCalled();
        expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
          [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details: completed } }],
          [
            {
              message: "MantecaOfframpOrderUnexpected",
              level: "error",
              tags: { reason: "mixed entities" },
              contexts: {
                details: completed,
                leftover: { deposited: "2", sold: "1" },
                orders: { orders: [{ ...order, filledAmount: "1" }, other] },
              },
            },
          ],
        ]);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("fails the delivery when the order lookup fails", async () => {
        const { withdrawBalance } = spies({ stages });
        vi.spyOn(manteca, "getOrder").mockRejectedValue(new Error("manteca down"));

        const response = await postSynthetic({ status: "COMPLETED" });

        expect(response.status).toBe(500);
        expect(withdrawBalance).not.toHaveBeenCalled();
        expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
          [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details: completed } }],
        ]);
      });

      it.each([
        ["of another user", { userNumberId: "999" }, "unexpected order", "2"],
        ["that buys", { side: "BUY" as const }, "unexpected order", "2"],
        ["of another asset", { asset: "USDT" }, "unexpected order", "2"],
        ["that sold more than the deposit", { filledAmount: "2.50000000" }, "sold above deposit", "2.5"],
        ["with a negative fill", { filledAmount: "-1" }, "unexpected order", "-1"],
        ["still pending", { status: "PENDING" as const, filledAmount: "0" }, "unexpected order", "0"],
        ["in another entity than the deposit", { legalEntity: "CRYPTO_GLOBAL" }, "mixed entities", "2"],
      ])("returns nothing for an order %s", async (_, sale, reason, sold) => {
        const { withdrawBalance } = spies({ stages });
        vi.spyOn(manteca, "getOrder").mockResolvedValue({ ...order, ...sale });

        const response = await postSynthetic({ status: "COMPLETED" });

        expect(response.status).toBe(200);
        expect(withdrawBalance).not.toHaveBeenCalled();
        expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
          [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details: completed } }],
          [
            {
              message: "MantecaOfframpOrderUnexpected",
              level: "error",
              tags: { reason },
              contexts: {
                details: completed,
                leftover: { deposited: "2", sold },
                orders: { orders: [{ ...order, ...sale }] },
              },
            },
          ],
        ]);
        expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
          userId: account,
          headings: t("Withdrawal in progress"),
          contents: t("We're checking your withdrawal. Contact support if it doesn't arrive."),
          idempotencyKey: v5("https://exact.ly/offramp/synthetic123/COMPLETED/review", v5.URL),
        });
        expect(captureException).not.toHaveBeenCalled();
      });
    });

    it("doesn't return a synthetic that expired without a refund", async () => {
      const { getDeposit, withdrawBalance } = spies({
        stages: { "1": offrampSynthetic.stages["1"], "2": offrampSynthetic.stages["2"] },
      });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("warning");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(getDeposit).not.toHaveBeenCalled();
      expect(withdrawBalance).not.toHaveBeenCalled();
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details } }],
        [{ message: "MantecaOfframpWithoutRefund", level: "warning", contexts: { details } }],
      ]);
      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("skips an empty refund of another entity", async () => {
      const { withdrawBalance } = spies({
        stages: {
          ...offrampSynthetic.stages,
          "5": {
            stageType: "REFUND",
            legalEntity: "WALLET_ARG",
            assetToRefund: "USDC",
            amountToRefund: "0",
            internalRefund: true,
          },
        },
      });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(withdrawBalance).toHaveBeenCalledExactlyOnceWith("100117212", "USDC", account, {
        amount: "1",
        externalId: "return-synthetic123-CRYPTO_ARG",
        legalEntity: "CRYPTO_ARG",
        network: "BASE",
      });
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details } }],
        [{ message: "MantecaOfframpRefund", level: "info", contexts: { details } }],
      ]);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Withdraw canceled"),
        contents: t("{{amount}} USDC is on its way back to your account.", { amount: f("1") }),
        idempotencyKey: v5("https://exact.ly/offramp/synthetic123/CANCELLED", v5.URL),
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("tells the user a detected deposit was canceled without a refund", async () => {
      const { withdrawBalance } = spies({
        stages: { "1": { ...offrampSynthetic.stages["1"], detectedAmount: "1.5" }, "2": offrampSynthetic.stages["2"] },
      });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("warning");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(withdrawBalance).not.toHaveBeenCalled();
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details } }],
        [{ message: "MantecaOfframpWithoutRefund", level: "warning", contexts: { details } }],
      ]);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Withdraw canceled"),
        contents: t("Contact support to recover your funds."),
        idempotencyKey: v5("https://exact.ly/offramp/synthetic123/CANCELLED/held", v5.URL),
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("answers ok for a canceled deposit without a detected amount", async () => {
      const { withdrawBalance } = spies({
        stages: { "1": { ...offrampSynthetic.stages["1"], detectedAmount: null }, "2": offrampSynthetic.stages["2"] },
      });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("warning");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(withdrawBalance).not.toHaveBeenCalled();
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details } }],
        [{ message: "MantecaOfframpWithoutRefund", level: "warning", contexts: { details } }],
      ]);
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["without stages", {}],
      ["with null deposit ids", { "1": { ...offrampSynthetic.stages["1"], depositIds: null } }],
      ["expired without a deposit", { "1": { ...offrampSynthetic.stages["1"], depositIds: [] } }],
      ["with a deposit stage without ids", { "1": { stageType: "DEPOSIT" } }],
    ])("doesn't alert a synthetic %s", async (_, stages) => {
      const { getDeposit, withdrawBalance } = spies({ stages });
      vi.mocked(captureEvent).mockReturnValueOnce("info");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(getDeposit).not.toHaveBeenCalled();
      expect(withdrawBalance).not.toHaveBeenCalled();
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details } }],
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["buys back an internal ars refund without sending the user to support", true, false, "ARS"],
      ["buys back an internal brl refund without sending the user to support", true, false, "BRL"],
      ["buys back an internal cop refund without sending the user to support", true, false, "COP"],
      ["sends the user to support when an internal ars refund isn't bought back", false, false, "ARS"],
      ["sends the user to support when buying back an internal ars refund fails", new Error("convert"), true, "ARS"],
    ])("%s", async (_, outcome, failed, asset) => {
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-123"));
      });
      await database.insert(transactions).values({
        id: "offramp-123",
        credentialId: "manteca-test",
        hashes: [],
        payload: { type: "offramp", address: account, at: 1, expireAt: 1, claim: "holder" },
      });
      vi.spyOn(manteca, "convertFiat").mockImplementation(() =>
        outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome),
      );
      const { getDeposit, withdrawBalance } = spies({
        stages: {
          ...offrampSynthetic.stages,
          "4": { stageType: "REFUND", assetToRefund: asset, amountToRefund: "697.28", internalRefund: true },
        },
      });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      const support = {
        userId: account,
        headings: t("Withdraw canceled"),
        contents: t("Contact support to recover your funds."),
        idempotencyKey: v5("https://exact.ly/offramp/synthetic123/CANCELLED/support", v5.URL),
      };
      await vi.waitFor(() =>
        expect(manteca.convertFiat).toHaveBeenCalledExactlyOnceWith(
          "100117212",
          {
            claimed: true,
            reclaimable: { [asset]: "697.28" },
            settled: true,
            synthetic: "offramp-123",
          },
          expect.any(Function),
        ),
      );
      await vi.waitFor(() =>
        expect(sendPushNotificationMock.mock.calls).toStrictEqual(outcome === true ? [] : [[support]]),
      );
      await vi.waitFor(() =>
        expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
          [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details } }],
          [{ message: "MantecaOfframpRefund", level: outcome === true ? "info" : "error", contexts: { details } }],
        ]),
      );
      expect(getDeposit).not.toHaveBeenCalled();
      expect(withdrawBalance).not.toHaveBeenCalled();
      expect(vi.mocked(captureException).mock.calls).toStrictEqual(
        failed ? [[new Error("convert"), { level: "error" }]] : [],
      );
      const row = await database.query.transactions.findFirst({ where: eq(transactions.id, "offramp-123") });
      expect(row?.payload).toStrictEqual({
        type: "offramp",
        address: account,
        at: 1,
        expireAt: 1,
        claim: "holder",
        status: "CANCELLED",
        raw: { synthetic: expect.any(Object) as object },
        reclaimable: { [asset]: "697.28" },
        ...(!(outcome instanceof Error) && { reclaimed: outcome }),
      });
    });

    it("records the buy-back on every offramp left to reclaim", async () => {
      const older = `offramp-${randomUUID()}`;
      onTestFinished(async () => {
        await database.delete(transactions).where(inArray(transactions.id, ["offramp-123", older]));
      });
      await database.insert(transactions).values([
        {
          id: "offramp-123",
          credentialId: "manteca-test",
          hashes: [],
          payload: { type: "offramp", address: account, at: 1, expireAt: 1, claim: "holder" },
        },
        {
          id: older,
          credentialId: "manteca-test",
          hashes: [],
          payload: {
            type: "offramp",
            address: account,
            at: 0,
            expireAt: 0,
            claim: "holder",
            status: "CANCELLED",
            reclaimable: { ARS: "100" },
          },
        },
      ]);
      vi.spyOn(manteca, "convertFiat").mockResolvedValue(true);
      spies({
        stages: {
          ...offrampSynthetic.stages,
          "4": { stageType: "REFUND", assetToRefund: "ARS", amountToRefund: "697.28", internalRefund: true },
        },
      });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(manteca.convertFiat).toHaveBeenCalledExactlyOnceWith(
        "100117212",
        {
          claimed: true,
          reclaimable: { ARS: "797.28" },
          settled: true,
          synthetic: "offramp-123",
        },
        expect.any(Function),
      );
      const rows = await database.query.transactions.findMany({
        where: inArray(transactions.id, ["offramp-123", older]),
        columns: { id: true, payload: true },
      });
      expect(Object.fromEntries(rows.map(({ id, payload }) => [id, payload]))).toStrictEqual({
        "offramp-123": {
          type: "offramp",
          address: account,
          at: 1,
          expireAt: 1,
          claim: "holder",
          status: "CANCELLED",
          raw: { synthetic: expect.any(Object) as object },
          reclaimable: { ARS: "697.28" },
          reclaimed: true,
        },
        [older]: {
          type: "offramp",
          address: account,
          at: 0,
          expireAt: 0,
          claim: "holder",
          status: "CANCELLED",
          reclaimable: { ARS: "100" },
          reclaimed: true,
        },
      });
    });

    it.each([
      ["already reclaimed without a push", true],
      ["whose buy-back was refused with the support push again", false],
    ])("answers a repeated cancel of an offramp %s", async (_, reclaimed) => {
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-123"));
      });
      await database.insert(transactions).values({
        id: "offramp-123",
        credentialId: "manteca-test",
        hashes: [],
        payload: {
          type: "offramp",
          address: account,
          at: 1,
          expireAt: 1,
          claim: "holder",
          status: "CANCELLED",
          reclaimable: { ARS: "697.28" },
          reclaimed,
        },
      });
      vi.spyOn(manteca, "convertFiat").mockResolvedValue(false);
      const { withdrawBalance } = spies({
        stages: {
          ...offrampSynthetic.stages,
          "4": { stageType: "REFUND", assetToRefund: "ARS", amountToRefund: "697.28", internalRefund: true },
        },
      });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(manteca.convertFiat).not.toHaveBeenCalled();
      expect(withdrawBalance).not.toHaveBeenCalled();
      await vi.waitFor(() =>
        expect(sendPushNotificationMock.mock.calls).toStrictEqual(
          reclaimed
            ? []
            : [
                [
                  {
                    userId: account,
                    headings: t("Withdraw canceled"),
                    contents: t("Contact support to recover your funds."),
                    idempotencyKey: v5("https://exact.ly/offramp/synthetic123/CANCELLED/support", v5.URL),
                  },
                ],
              ],
        ),
      );
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details } }],
        [{ message: "MantecaOfframpRefund", level: reclaimed ? "info" : "error", contexts: { details } }],
      ]);
      expect(captureException).not.toHaveBeenCalled();
      const row = await database.query.transactions.findFirst({ where: eq(transactions.id, "offramp-123") });
      expect(row?.payload).toStrictEqual({
        type: "offramp",
        address: account,
        at: 1,
        expireAt: 1,
        claim: "holder",
        status: "CANCELLED",
        raw: { synthetic: expect.any(Object) as object },
        reclaimable: { ARS: "697.28" },
        reclaimed,
      });
    });

    it("leaves an internal ars refund to support while a newer offramp is in flight", async () => {
      const newer = `offramp-${randomUUID()}`;
      onTestFinished(async () => {
        await database.delete(transactions).where(inArray(transactions.id, ["offramp-123", newer]));
      });
      await database.insert(transactions).values([
        {
          id: "offramp-123",
          credentialId: "manteca-test",
          hashes: [],
          payload: { type: "offramp", address: account, at: 1, expireAt: 1, claim: "holder" },
        },
        {
          id: newer,
          credentialId: "manteca-test",
          hashes: [],
          payload: { type: "offramp", address: account, at: 2, expireAt: 2, claim: "holder" },
        },
      ]);
      vi.spyOn(manteca, "convertFiat").mockResolvedValue(false);
      const { withdrawBalance } = spies({
        stages: {
          ...offrampSynthetic.stages,
          "4": { stageType: "REFUND", assetToRefund: "ARS", amountToRefund: "697.28", internalRefund: true },
        },
      });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      await vi.waitFor(() =>
        expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
          userId: account,
          headings: t("Withdraw canceled"),
          contents: t("Contact support to recover your funds."),
          idempotencyKey: v5("https://exact.ly/offramp/synthetic123/CANCELLED/support", v5.URL),
        }),
      );
      expect(manteca.convertFiat).toHaveBeenCalledExactlyOnceWith(
        "100117212",
        {
          claimed: true,
          reclaimable: { ARS: "697.28" },
          settled: false,
          synthetic: newer,
        },
        expect.any(Function),
      );
      expect(withdrawBalance).not.toHaveBeenCalled();
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details } }],
        [{ message: "MantecaOfframpRefund", level: "error", contexts: { details } }],
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      [
        "an internal ars refund",
        { "4": { stageType: "REFUND", assetToRefund: "ARS", amountToRefund: "697.28", internalRefund: true } },
        false,
      ],
      [
        "the ars of an internal usdc and ars refund",
        { "6": { stageType: "REFUND", assetToRefund: "ARS", amountToRefund: "697.28", internalRefund: true } },
        true,
      ],
    ])("leaves %s pending while a newer offramp is in flight", async (_, refund, usdc) => {
      const newer = `offramp-${randomUUID()}`;
      onTestFinished(async () => {
        await database.delete(transactions).where(inArray(transactions.id, ["offramp-123", newer]));
      });
      await database.insert(transactions).values([
        {
          id: "offramp-123",
          credentialId: "manteca-test",
          hashes: [],
          payload: { type: "offramp", address: account, at: 1, expireAt: 1, claim: "holder" },
        },
        {
          id: newer,
          credentialId: "manteca-test",
          hashes: [],
          payload: { type: "offramp", address: account, at: 2, expireAt: 2, claim: "holder" },
        },
      ]);
      vi.spyOn(manteca, "convertFiat").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined -- deferred
      const { withdrawBalance } = spies({
        stages: { ...offrampSynthetic.stages, ...refund },
      });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(manteca.convertFiat).toHaveBeenCalledExactlyOnceWith(
        "100117212",
        {
          claimed: true,
          reclaimable: { ARS: "697.28" },
          settled: false,
          synthetic: newer,
        },
        expect.any(Function),
      );
      expect(withdrawBalance).toHaveBeenCalledTimes(usdc ? 1 : 0);
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details } }],
        [{ message: "MantecaOfframpRefund", level: "info", contexts: { details } }],
      ]);
      expect(sendPushNotificationMock.mock.calls.map(([notification]) => notification.contents)).toStrictEqual(
        usdc ? [t("{{amount}} USDC is on its way back to your account.", { amount: f("1") })] : [],
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      [
        "ars paid outside",
        { stageType: "REFUND", assetToRefund: "ARS", amountToRefund: "697.28", internalRefund: false },
      ],
      ["no amount", { stageType: "REFUND", assetToRefund: "USDC", internalRefund: true }],
      ["zero", { stageType: "REFUND", assetToRefund: "USDC", amountToRefund: "0.00000000", internalRefund: true }],
      ["usdc not marked internal", { stageType: "REFUND", assetToRefund: "USDC", amountToRefund: "1" }],
      ["usdc paid outside", { stageType: "REFUND", assetToRefund: "USDC", amountToRefund: "1", internalRefund: false }],
    ])("alerts a refund of %s without returning it", async (_, refund) => {
      const { getDeposit, withdrawBalance } = spies({ stages: { ...offrampSynthetic.stages, "4": refund } });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(getDeposit).not.toHaveBeenCalled();
      expect(withdrawBalance).not.toHaveBeenCalled();
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details } }],
        [{ message: "MantecaOfframpRefund", level: "error", contexts: { details } }],
      ]);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Withdraw canceled"),
        contents: t("Contact support to recover your funds."),
        idempotencyKey: v5("https://exact.ly/offramp/synthetic123/CANCELLED/support", v5.URL),
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["of a company user", "Exactly-argentina", 0],
      ["of an unknown account", padHex("0x9", { size: 20 }).slice(2), 1],
    ])("doesn't return a refund %s", async (_, user, pushes) => {
      const { getDeposit, withdrawBalance } = spies({ userExternalId: user });
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "credential not found" });
      expect(getDeposit).not.toHaveBeenCalled();
      expect(withdrawBalance).not.toHaveBeenCalled();
      expect(captureEvent).toHaveBeenCalledTimes(2);
      expect(captureEvent).toHaveBeenLastCalledWith({
        message: "MantecaOfframpRefund",
        level: "info",
        contexts: { details },
      });
      expect(sendPushNotificationMock.mock.calls).toStrictEqual(
        pushes
          ? [
              [
                {
                  userId: `0x${user}`,
                  headings: t("Withdraw canceled"),
                  contents: t("{{amount}} USDC withdraw canceled", { amount: f("1") }),
                  idempotencyKey: v5("https://exact.ly/offramp/synthetic123/CANCELLED", v5.URL),
                },
              ],
            ]
          : [],
      );
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("credential not found"), {
        level: "error",
        contexts: { details: { account: user, synthetic: details.id } },
      });
    });

    it.each([
      ["a deposit on an unsupported network", offrampSynthetic.stages, "POLYGON", "POLYGON"],
      ["a deposit without network", offrampSynthetic.stages, "", ""],
      [
        "a synthetic without deposits",
        { ...offrampSynthetic.stages, "1": { stageType: "DEPOSIT" } },
        "BASE",
        undefined,
      ],
      [
        "a synthetic without a deposit stage",
        { "2": offrampSynthetic.stages["2"], "4": offrampSynthetic.stages["4"] },
        "BASE",
        undefined,
      ],
    ])("doesn't return a refund of %s", async (_, stages, network, reported) => {
      const { withdrawBalance } = spies({ stages }, network);
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(withdrawBalance).not.toHaveBeenCalled();
      expect(captureEvent).toHaveBeenCalledTimes(2);
      expect(captureEvent).toHaveBeenLastCalledWith({
        message: "MantecaOfframpRefund",
        level: "info",
        contexts: { details },
      });
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Withdraw canceled"),
        contents: t("{{amount}} USDC withdraw canceled", { amount: f("1") }),
        idempotencyKey: v5("https://exact.ly/offramp/synthetic123/CANCELLED", v5.URL),
      });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("manteca unsupported network"), {
        level: "error",
        contexts: { details: { account, id: details.id, network: reported } },
      });
    });

    it("doesn't promise a refund that wasn't sent", async () => {
      const { withdrawBalance } = spies();
      withdrawBalance.mockResolvedValue(false);
      vi.mocked(captureEvent).mockReturnValueOnce("info").mockReturnValueOnce("refund");

      const response = await postSynthetic();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(withdrawBalance).toHaveBeenCalledExactlyOnceWith("100117212", "USDC", account, {
        amount: "1",
        externalId: "return-synthetic123-CRYPTO_ARG",
        legalEntity: "CRYPTO_ARG",
        network: "BASE",
      });
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        [{ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details } }],
        [{ message: "MantecaOfframpRefund", level: "info", contexts: { details } }],
      ]);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Withdraw canceled"),
        contents: t("{{amount}} USDC withdraw canceled", { amount: f("1") }),
        idempotencyKey: v5("https://exact.ly/offramp/synthetic123/CANCELLED", v5.URL),
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["getRampSynthetic", 0, 0, ["MantecaSyntheticStatusUpdate"]],
      ["getDeposit", 1, 0, ["MantecaSyntheticStatusUpdate", "MantecaOfframpRefund"]],
      ["withdrawBalance", 1, 1, ["MantecaSyntheticStatusUpdate", "MantecaOfframpRefund"]],
    ] as const)("fails the delivery when %s fails", async (name, deposits, withdrawals, events) => {
      const mocks = spies();
      mocks[name].mockRejectedValue(new Error("manteca down"));

      const response = await postSynthetic();

      expect(response.status).toBe(500);
      expect(mocks.getDeposit).toHaveBeenCalledTimes(deposits);
      expect(mocks.withdrawBalance).toHaveBeenCalledTimes(withdrawals);
      expect(vi.mocked(captureEvent).mock.calls.map(([{ message, level }]) => [message, level])).toStrictEqual(
        events.map((message) => [message, "info"]),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["PAUSED", "PAUSED", "paused", []],
      ["REVIEWING", undefined, "unknown", [unknownStatus("REVIEWING", "REVIEWING")]],
      [7, undefined, "unknown", [unknownStatus(7, "number")]],
      [{ toString: 1 }, undefined, "unknown", [unknownStatus({ toString: 1 }, "object")]],
    ])("reads a %s synthetic as %s", async (status, read, name, reports) => {
      const spans: ReturnType<typeof spanToJSON>[] = [];
      const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
      onTestFinished(() => off?.());
      const payload = { event: "SYNTHETIC_STATUS_UPDATE", data: { ...offrampSynthetic, status } };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: "MantecaSyntheticStatusUpdate",
          level: "info",
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          contexts: expect.objectContaining({
            details: {
              id: "synthetic123",
              externalId: "offramp-123",
              status: read,
              type: "RAMP_OPERATION",
            },
          }),
        }),
      );
      expect(spans.filter(({ op }) => op?.startsWith("manteca.")).map(({ op }) => op)).toStrictEqual([
        `manteca.synthetic.${name}`,
      ]);
      expect(vi.mocked(captureException).mock.calls).toStrictEqual(reports);
    });
  });

  describe("when a pay is tracked", () => {
    const payer = deriveAddress(factory, { x: padHex("0x5e9"), y: zeroHash });
    const payment = { amount: "4128.09", currency: "ARS" as const, merchant: "Ricardo Fort", usd: "5.92562980" };
    const at = "2026-11-11T14:16:04.288-03:00";
    let count = 0;
    let id: Hash;

    beforeAll(async () => {
      await database.insert(credentials).values({
        id: "manteca-pay",
        publicKey: new Uint8Array(hexToBytes(payer)),
        account: payer,
        factory,
        source: "pay-source",
      });
    });

    beforeEach(() => {
      count += 1;
      id = padHex(numberToHex(0x5e_90_00 + count), { size: 32 });
      vi.spyOn(segment, "track").mockReturnValue();
    });

    afterEach(() =>
      Promise.all([
        pay.getJob(id).then((job) => job?.remove()),
        database.delete(transactions).where(eq(transactions.id, id)),
      ]),
    );

    const record = () =>
      database
        .insert(transactions)
        .values({ id, credentialId: "manteca-pay", hashes: [id], payload: { type: "pay", bodies: [] } });

    async function enqueue(data?: Partial<Parameters<typeof pay.enqueue>[0]>) {
      await record();
      return pay.enqueue({ account: payer, code: "code", timestamp: 0, payment, ...data }, id, 3_600_000);
    }

    const synthetic = (data: object) => ({
      event: "SYNTHETIC_STATUS_UPDATE",
      data: { id: "synthetic", externalId: id, status: "COMPLETED", type: "QR3_PAYMENT", updatedAt: at, ...data },
    });

    const withdraw = (data: object) => ({
      event: "WITHDRAW_STATUS_UPDATE",
      data: {
        id: "withdraw",
        externalId: `refund-${id}`,
        asset: "USDC",
        amount: "5.925629",
        userExternalId: "Exactly-argentina",
        userNumberId: "100114168",
        destination: payer,
        status: "EXECUTED",
        networkId: padHex("0xee", { size: 32 }),
        updatedAt: at,
        ...data,
      },
    });

    const refund = (data: object) => ({
      event: "PAYMENT_REFUND",
      data: {
        amount: "1000.00",
        amountToRefund: "1.43",
        asset: "ARS",
        assetToRefund: "USDT",
        partial: true,
        paymentExternalId: id,
        paymentNumberId: "70516",
        refundReason: "User initiated refund",
        refundedAt: at,
        userId: "6adff39f0ee31861fc20cdaf",
        userNumberId: "100114168",
        ...data,
      },
    });

    const properties = () => ({
      id,
      source: "pay-source",
      merchant: { name: "Ricardo Fort", country: "AR" },
      amount: 4128.09,
      currency: "ARS",
      usdAmount: 5.925_629_8,
    });

    function expectTracked(event: string, path: string, expected: object) {
      return vi.waitFor(() =>
        expect(segment.track).toHaveBeenCalledExactlyOnceWith({
          userId: payer,
          event,
          messageId: messageId(path),
          timestamp: new Date(at),
          properties: expected,
        }),
      );
    }

    it("tracks a completed payment", async () => {
      await enqueue();
      await post(synthetic({ externalId: `0x${id.slice(2).toUpperCase()}` }));

      await expectTracked("PayCompleted", `pay-completed/${id}`, properties());
      expect(captureException).not.toHaveBeenCalled();
    });

    it("takes the country from the currency", async () => {
      await enqueue({ payment: { ...payment, currency: "BRL" } });
      await post(synthetic({}));

      await expectTracked("PayCompleted", `pay-completed/${id}`, {
        ...properties(),
        currency: "BRL",
        merchant: { name: "Ricardo Fort", country: "BR" },
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("tracks a payment whose job has no lock data nor a known credential", async () => {
      const unknown = deriveAddress(factory, { x: padHex("0x5ea"), y: zeroHash });
      await enqueue({ account: unknown, payment: undefined });
      await post(synthetic({ updatedAt: undefined }));

      await vi.waitFor(() =>
        expect(segment.track).toHaveBeenCalledExactlyOnceWith({
          userId: unknown,
          event: "PayCompleted",
          messageId: messageId(`pay-completed/${id}`),
          properties: { id, source: null, merchant: {} },
        }),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      [
        "the error of the failed stage",
        {
          "1": { stageType: "WITHDRAW", errors: ["P4: Payment blocked by receiver"] },
          "2": { stageType: "REFUND", internalRefund: true, refundReason: "Refund" },
        },
        "P4: Payment blocked by receiver",
      ],
      ["the refund reason", { "1": { stageType: "ORDER" }, "2": { refundReason: "Refund" } }, "Refund"],
      ["no reason", undefined, undefined],
    ])("tracks a rejected payment with %s", async (_, stages, reason) => {
      await enqueue();
      await post(synthetic({ status: "CANCELLED", stages }));

      await expectTracked("PayRejected", `pay-rejected/${id}`, { ...properties(), reason });
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["a cancelled synthetic", { refundReason: "synthetic cancelled" }, "synthetic cancelled"],
      ["an expired lock", { refundReason: "expired" }, "expired"],
      ["a job without a reason", {}, undefined],
    ])("tracks an executed automatic refund of %s", async (_, data, reason) => {
      await enqueue(data);
      await post(withdraw({}));

      await expectTracked("PayRefund", `pay-refund/${id}/automatic`, {
        ...properties(),
        amount: undefined,
        currency: undefined,
        partial: false,
        reason,
        type: "automatic",
        usdAmount: 5.925_629,
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["", {}, 1.43, (): string => `pay-refund/${id}/2026-11-11T14:16:04.288-03:00`],
      [" with a refund id", { refundId: "AAA:refund:1000.00" }, 1.43, (): string => "pay-refund/AAA:refund:1000.00"],
      [
        " without the amount in usd",
        { amountToRefund: undefined },
        undefined,
        (): string => `pay-refund/${id}/2026-11-11T14:16:04.288-03:00`,
      ],
      [
        " without the asset to refund",
        { assetToRefund: undefined },
        undefined,
        (): string => `pay-refund/${id}/2026-11-11T14:16:04.288-03:00`,
      ],
      [
        " in an asset other than the dollar",
        { assetToRefund: "ARS" },
        undefined,
        (): string => `pay-refund/${id}/2026-11-11T14:16:04.288-03:00`,
      ],
    ])("tracks a merchant refund%s", async (_, data, usdAmount, path) => {
      await enqueue();
      await post(refund(data));

      await expectTracked("PayRefund", path(), {
        ...properties(),
        amount: 1000,
        partial: true,
        reason: "User initiated refund",
        type: "merchant",
        usdAmount,
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("tracks a merchant refund with the currency of its payment", async () => {
      await enqueue({ payment: { ...payment, currency: "PAB" } });
      await post(refund({ asset: "PUSD" })); // cspell:ignore PUSD

      await expectTracked("PayRefund", `pay-refund/${id}/${at}`, {
        ...properties(),
        merchant: { name: "Ricardo Fort", country: "PA" },
        amount: 1000,
        currency: "PAB",
        partial: true,
        reason: "User initiated refund",
        type: "merchant",
        usdAmount: 1.43,
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("tracks a merchant refund without a payment job", async () => {
      vi.spyOn(publicClient, "request").mockResolvedValueOnce(operation(payer));
      await record();
      await post(refund({}));

      await expectTracked("PayRefund", `pay-refund/${id}/${at}`, {
        id,
        source: "pay-source",
        merchant: {},
        amount: 1000,
        currency: "ARS",
        partial: true,
        reason: "User initiated refund",
        type: "merchant",
        usdAmount: 1.43,
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      [
        "synthetic",
        () => synthetic({}),
        () =>
          expect(vi.mocked(captureException).mock.calls).toStrictEqual([
            [
              new Error("pay transaction not found"),
              {
                level: "warning",
                tags: { userOpHash: id },
                contexts: { synthetic: { userOpHash: id, status: "COMPLETED" } },
              },
            ],
          ]),
      ],
      [
        "refund withdraw",
        () => withdraw({}),
        () =>
          expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay transaction not found"), {
            level: "warning",
            tags: { userOpHash: id },
            contexts: {
              refund: {
                userOpHash: id,
                refund: "EXECUTED",
                withdraw: "withdraw",
                amount: "5.925629",
                hash: padHex("0xee", { size: 32 }),
              },
            },
          }),
      ],
      [
        "merchant refund",
        () => refund({}),
        () =>
          expect(vi.mocked(captureException).mock.calls).toStrictEqual([
            [
              new Error("pay transaction not found"),
              {
                level: "warning",
                tags: { userOpHash: id },
                contexts: { refund: { userOpHash: id, refundedAt: at } },
              },
            ],
          ]),
      ],
    ])("doesn't track a %s without a payment job nor an operation", async (_, payload, expectCaptures) => {
      const getJob = vi.spyOn(pay, "getJob");
      const findCredential = vi.spyOn(database.query.credentials, "findFirst");
      await post(payload());

      await Promise.all(getJob.mock.results.map(({ value }) => value as Promise<unknown>));
      await setImmediate();
      expect(findCredential).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(getJob).toHaveBeenCalledWith(id);
      expectCaptures();
    });

    it.each([
      ["a running synthetic", () => synthetic({ status: "ACTIVE" }), expectSilence],
      [
        "an offramp synthetic",
        () => {
          vi.spyOn(manteca, "getRampSynthetic").mockResolvedValue({
            id: "synthetic",
            userExternalId: payer.slice(2),
            userNumberId: "100117212",
            details: {},
            stages: {
              "1": { ...offrampSynthetic.stages["1"], detectedAmount: "1.00000000" },
              "2": { ...offrampSynthetic.stages["2"], orderId: "order123" },
              "3": offrampSynthetic.stages["3"],
            },
          });
          vi.spyOn(manteca, "getOrder").mockResolvedValue({
            id: "order123",
            userNumberId: "100117212",
            legalEntity: "CRYPTO_ARG",
            status: "COMPLETED",
            side: "SELL",
            asset: "USDC",
            assetAmount: "1.00000000",
            filledAmount: "1.00000000",
          });
          return synthetic({ externalId: `offramp-${id}` });
        },
        expectSilence,
      ],
      ["a synthetic without an external id", () => synthetic({ externalId: undefined }), expectSilence],
      ["a pending refund", () => withdraw({ status: "PENDING" }), expectSilence],
      ["a manual refund", () => withdraw({ externalId: `refund-${id}-manual` }), expectSilence],
      ["a top up", () => withdraw({ externalId: `topup-${id}` }), expectSilence],
      [
        "a merchant refunded synthetic",
        () => synthetic({ status: "CANCELLED", stages: refundedSynthetic.stages }),
        expectSilence,
      ],
      [
        "a cancelled synthetic refunded by the recipient without stages",
        () => synthetic({ status: "CANCELLED", details: refundedSynthetic.details }),
        expectSilence,
      ],
    ])("doesn't track %s", async (_, payload, expectCaptures) => {
      const getJob = vi.spyOn(pay, "getJob");
      const findCredential = vi.spyOn(database.query.credentials, "findFirst");
      await enqueue();
      await post(payload());

      await Promise.all(getJob.mock.results.map(({ value }) => value as Promise<unknown>));
      await setImmediate();
      expect(findCredential).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expectCaptures();
    });

    it("answers when the job lookup fails", async () => {
      await record();
      await redis.set(`bull:pay:${id}`, "corrupt");
      await post(synthetic({}));

      await vi.waitFor(() => expect(captureException).toHaveBeenCalledTimes(1));
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining("WRONGTYPE") as unknown }), // cspell:ignore WRONGTYPE
        { level: "warning" },
      );
      expect(segment.track).not.toHaveBeenCalled();
      await redis.del(`bull:pay:${id}`);
    });
  });

  describe("when a virtual account transfer arrives", () => {
    const deposit = {
      id: "64c3d4e5f6a7b8c9d0e1f2a3",
      type: "DEPOSIT",
      to: "a1b2c3d4-0000-4000-8000-000000000001",
      toLegalId: "12345678909",
      currency: "BRL",
      amount: "150.00",
      status: "COMPLETED",
    };

    it.each([
      ["completed deposit", { event: "VIRTUAL_ACCOUNT_TRANSFER_STATUS", data: deposit }, "completed"],
      [
        "partial return",
        {
          event: "VIRTUAL_ACCOUNT_TRANSFER_REVERTED",
          data: {
            transferId: deposit.id,
            reversalId: "64c3d4e5f6a7b8c9d0e1f2a9",
            type: "DEPOSIT",
            currency: "BRL",
            amount: "150.00",
            filledAmount: "100.00",
            partial: true,
          },
        },
        "reverted",
      ],
    ])("traces a %s with its conversion", async (_, payload, status) => {
      const spans: ReturnType<typeof spanToJSON>[] = [];
      const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
      onTestFinished(() => off?.());
      vi.spyOn(manteca, "getOwner").mockResolvedValue(account);
      vi.spyOn(manteca, "rampOn").mockResolvedValue(converting);
      vi.spyOn(manteca, "getTransfer").mockResolvedValue({ to: deposit.to });
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(converting);

      await deliver(payload);

      expect(
        spans.filter(({ op }) => op?.startsWith("manteca.")).map(({ data, op }) => ({ op, id: data["ramp.id"] })),
      ).toStrictEqual([{ op: `manteca.transfer.${status}`, id: `transfer-${deposit.id}` }]);
    });

    it("converts a completed deposit to USDC", async () => {
      const getOwner = vi.spyOn(manteca, "getOwner").mockResolvedValue(account);
      const rampOn = vi.spyOn(manteca, "rampOn").mockResolvedValue(converting);

      await expect(deliver({ event: "VIRTUAL_ACCOUNT_TRANSFER_STATUS", data: deposit })).resolves.toStrictEqual({
        code: "ok",
      });

      expect(getOwner).toHaveBeenCalledExactlyOnceWith(deposit.to);
      expect(rampOn).toHaveBeenCalledExactlyOnceWith(account, deposit.toLegalId, deposit.id, "BRL", "150.00");
      expect(setUser).toHaveBeenCalledWith({ id: account });
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["a pending deposit", { status: "PENDING" }],
      ["a cancelled deposit", { status: "CANCELLED" }],
      ["a withdrawal", { type: "WITHDRAW" }],
      ["a withdrawal without recipient", { type: "WITHDRAW", to: null, toLegalId: null }],
    ])("ignores %s", async (_, overrides) => {
      const getOwner = vi.spyOn(manteca, "getOwner");
      const rampOn = vi.spyOn(manteca, "rampOn");

      await expect(
        deliver({ event: "VIRTUAL_ACCOUNT_TRANSFER_STATUS", data: { ...deposit, ...overrides } }),
      ).resolves.toStrictEqual({ code: "ok" });

      expect(getOwner).not.toHaveBeenCalled();
      expect(rampOn).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("reports a deposit to an unknown account", async () => {
      vi.spyOn(manteca, "getOwner").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined -- no owner
      const rampOn = vi.spyOn(manteca, "rampOn");

      await expect(deliver({ event: "VIRTUAL_ACCOUNT_TRANSFER_STATUS", data: deposit })).resolves.toStrictEqual({
        code: "unknown virtual account",
      });

      expect(rampOn).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("unknown virtual account"), {
        level: "error",
        contexts: { details: { id: deposit.id } },
      });
    });

    it("converts an ars deposit without the recipient legal id", async () => {
      vi.spyOn(manteca, "getOwner").mockResolvedValue(account);
      const rampOn = vi.spyOn(manteca, "rampOn").mockResolvedValue(converting);

      await expect(
        deliver({ event: "VIRTUAL_ACCOUNT_TRANSFER_STATUS", data: { ...deposit, currency: "ARS", toLegalId: null } }),
      ).resolves.toStrictEqual({ code: "ok" });

      expect(rampOn).toHaveBeenCalledExactlyOnceWith(account, undefined, deposit.id, "ARS", "150.00");
    });

    it.each([
      ["recipient", { to: null }, 0],
      ["recipient legal id", { toLegalId: null }, 1],
    ])("reports a deposit without %s", async (_, overrides, lookups) => {
      const getOwner = vi.spyOn(manteca, "getOwner").mockResolvedValue(account);
      const rampOn = vi.spyOn(manteca, "rampOn");

      await expect(
        deliver({ event: "VIRTUAL_ACCOUNT_TRANSFER_STATUS", data: { ...deposit, ...overrides } }),
      ).resolves.toStrictEqual({ code: "unknown virtual account" });

      expect(getOwner).toHaveBeenCalledTimes(lookups);
      expect(rampOn).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("unknown virtual account"), {
        level: "error",
        contexts: { details: { id: deposit.id } },
      });
    });

    it("tells the user a deposit below the minimum stays in the account", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      vi.setSystemTime(new Date("2026-12-07T23:59:59Z"));
      vi.mocked(captureEvent).mockReturnValueOnce("event");
      vi.spyOn(manteca, "getOwner").mockResolvedValue(account);
      vi.spyOn(manteca, "rampOn").mockRejectedValue(new Error("invalid order size"));

      await expect(deliver({ event: "VIRTUAL_ACCOUNT_TRANSFER_STATUS", data: deposit })).resolves.toStrictEqual({
        code: "ok",
      });

      expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
        message: "MantecaTransferBelowMinimum",
        level: "warning",
        contexts: { details: { id: deposit.id, currency: "BRL", amount: "150.00" } },
      });
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Deposit below minimum"),
        contents: t("{{amount}} {{asset}} is below the minimum to convert and stays in your bank account", {
          amount: f("150.00"),
          asset: "BRL",
        }),
        idempotencyKey: v5(`https://exact.ly/manteca-minimum/${account}/2026-12-07`, v5.URL),
      });
      expect(setUser).toHaveBeenCalledWith({ id: account });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("tells the user about deposits below the minimum once a day", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      vi.mocked(captureEvent).mockReturnValueOnce("event").mockReturnValueOnce("event").mockReturnValueOnce("event");
      vi.spyOn(manteca, "getOwner").mockResolvedValue(account);
      vi.spyOn(manteca, "rampOn").mockRejectedValue(new Error("invalid order size"));

      vi.setSystemTime(new Date("2026-12-07T00:00:00Z"));
      await post({ event: "VIRTUAL_ACCOUNT_TRANSFER_STATUS", data: deposit });
      vi.setSystemTime(new Date("2026-12-07T23:59:59Z"));
      await post({ event: "VIRTUAL_ACCOUNT_TRANSFER_STATUS", data: { ...deposit, id: "64c3d4e5f6a7b8c9d0e1f2a4" } });
      vi.setSystemTime(new Date("2026-12-08T00:00:00Z"));
      await post({ event: "VIRTUAL_ACCOUNT_TRANSFER_STATUS", data: { ...deposit, id: "64c3d4e5f6a7b8c9d0e1f2a5" } });

      expect(sendPushNotificationMock.mock.calls.map(([push]) => push.idempotencyKey)).toStrictEqual([
        v5(`https://exact.ly/manteca-minimum/${account}/2026-12-07`, v5.URL),
        v5(`https://exact.ly/manteca-minimum/${account}/2026-12-07`, v5.URL),
        v5(`https://exact.ly/manteca-minimum/${account}/2026-12-08`, v5.URL),
      ]);
      expect(vi.mocked(captureEvent).mock.calls.map(([event]) => event.contexts?.details)).toStrictEqual([
        { id: deposit.id, currency: "BRL", amount: "150.00" },
        { id: "64c3d4e5f6a7b8c9d0e1f2a4", currency: "BRL", amount: "150.00" },
        { id: "64c3d4e5f6a7b8c9d0e1f2a5", currency: "BRL", amount: "150.00" },
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["blocked uif", "Manteca needs proof of your source of funds to convert your {{asset}}. Contact support."],
      ["user blocked", undefined],
      ["user needs extra doc", "Manteca needs additional documents to convert your {{asset}}. Contact support."],
    ])("alerts a deposit whose conversion is rejected with %s", async (code, copy) => {
      vi.mocked(captureEvent).mockReturnValueOnce("event");
      vi.spyOn(manteca, "getOwner").mockResolvedValue(account);
      vi.spyOn(manteca, "rampOn").mockRejectedValue(new Error(code));

      await expect(deliver({ event: "VIRTUAL_ACCOUNT_TRANSFER_STATUS", data: deposit })).resolves.toStrictEqual({
        code: "ok",
      });

      expect(setUser).toHaveBeenCalledWith({ id: account });
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
        message: "MantecaTransferRejected",
        level: "error",
        tags: { code },
        contexts: { details: { id: deposit.id, currency: "BRL", amount: "150.00" } },
      });
      expect(sendPushNotificationMock.mock.calls).toStrictEqual(
        copy
          ? [
              [
                {
                  userId: account,
                  headings: t("Deposit on hold"),
                  contents: t(copy, { asset: "BRL" }),
                  idempotencyKey: v5(`https://exact.ly/manteca-transfer/${deposit.id}/blocked`, v5.URL),
                },
              ],
            ]
          : [],
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it("reports a failed push for a deposit held for documents", async () => {
      const error = new Error("onesignal down");
      vi.spyOn(manteca, "getOwner").mockResolvedValue(account);
      vi.spyOn(manteca, "rampOn").mockRejectedValue(new Error("user needs extra doc"));
      sendPushNotificationMock.mockRejectedValueOnce(error);

      await expect(deliver({ event: "VIRTUAL_ACCOUNT_TRANSFER_STATUS", data: deposit })).resolves.toStrictEqual({
        code: "ok",
      });

      await vi.waitFor(() => expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" }));
    });

    it.each([
      ["no funds", 1],
      ["operation blocked", 0],
    ])("fails the delivery of a deposit whose conversion is rejected with %s", async (code, lookups) => {
      const error = new Error(code);
      vi.spyOn(manteca, "getOwner").mockResolvedValue(account);
      vi.spyOn(manteca, "rampOn").mockRejectedValue(error);
      const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);

      const response = await appClient.index.$post({
        header: {
          "md-webhook-signature": createSignature({ event: "VIRTUAL_ACCOUNT_TRANSFER_STATUS", data: deposit }),
        },
        json: { event: "VIRTUAL_ACCOUNT_TRANSFER_STATUS", data: deposit } as never,
      });

      expect(response.status).toBe(500);
      expect(getSynthetic).toHaveBeenCalledTimes(lookups);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        level: "warning",
        fingerprint: ["{{ default }}", code],
        contexts: { details: { id: deposit.id, code } },
      });
      expect(captureEvent).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
    });

    it("accepts a deposit rejected with no funds when its conversion already exists", async () => {
      vi.spyOn(manteca, "getOwner").mockResolvedValue(account);
      vi.spyOn(manteca, "rampOn").mockRejectedValue(new Error("no funds"));
      const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValue(converting);

      await expect(deliver({ event: "VIRTUAL_ACCOUNT_TRANSFER_STATUS", data: deposit })).resolves.toStrictEqual({
        code: "ok",
      });

      expect(getSynthetic).toHaveBeenCalledExactlyOnceWith(`transfer-${deposit.id}`);
      expect(captureException).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
    });

    it("reports a failed push for a deposit below the minimum", async () => {
      const error = new Error("onesignal down");
      vi.spyOn(manteca, "getOwner").mockResolvedValue(account);
      vi.spyOn(manteca, "rampOn").mockRejectedValue(new Error("invalid order size"));
      sendPushNotificationMock.mockRejectedValueOnce(error);

      await expect(deliver({ event: "VIRTUAL_ACCOUNT_TRANSFER_STATUS", data: deposit })).resolves.toStrictEqual({
        code: "ok",
      });

      await vi.waitFor(() => expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" }));
    });

    it("fails the delivery when the conversion fails", async () => {
      vi.spyOn(manteca, "getOwner").mockResolvedValue(account);
      vi.spyOn(manteca, "rampOn").mockRejectedValue(new Error("manteca down"));

      const response = await appClient.index.$post({
        header: {
          "md-webhook-signature": createSignature({ event: "VIRTUAL_ACCOUNT_TRANSFER_STATUS", data: deposit }),
        },
        json: { event: "VIRTUAL_ACCOUNT_TRANSFER_STATUS", data: deposit } as never,
      });

      expect(response.status).toBe(500);
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("alerts a deposit returned in full", async () => {
      vi.mocked(captureEvent).mockReturnValueOnce("event");
      const getTransfer = vi.spyOn(manteca, "getTransfer");
      const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValue(converting);
      const getOwner = vi.spyOn(manteca, "getOwner").mockResolvedValue(account);
      const rampOn = vi.spyOn(manteca, "rampOn");
      const reversalId = "b2c3d4e5-0000-4000-8000-000000000003";

      await expect(
        deliver({
          event: "VIRTUAL_ACCOUNT_TRANSFER_STATUS",
          data: { ...deposit, status: "CANCELLED", filledAmount: "0", reversalId },
        }),
      ).resolves.toStrictEqual({ code: "ok" });

      expect(getTransfer).not.toHaveBeenCalled();
      expect(getOwner).toHaveBeenCalledExactlyOnceWith(deposit.to);
      expect(getSynthetic).toHaveBeenCalledExactlyOnceWith(`transfer-${deposit.id}`);
      expect(rampOn).not.toHaveBeenCalled();
      expect(setUser).toHaveBeenCalledWith({ id: account });
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
        message: "MantecaVirtualAccountReverted",
        level: "error",
        tags: { converted: "ACTIVE" },
        contexts: { details: { id: deposit.id, reversalId, currency: "BRL", amount: "150.00" } },
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("alerts a deposit without recipient returned in full", async () => {
      vi.mocked(captureEvent).mockReturnValueOnce("event");
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      const getOwner = vi.spyOn(manteca, "getOwner");
      const reversalId = "b2c3d4e5-0000-4000-8000-000000000004";

      await expect(
        deliver({
          event: "VIRTUAL_ACCOUNT_TRANSFER_STATUS",
          data: { ...deposit, to: null, status: "CANCELLED", reversalId },
        }),
      ).resolves.toStrictEqual({ code: "ok" });

      expect(getOwner).not.toHaveBeenCalled();
      expect(setUser).not.toHaveBeenCalled();
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
        message: "MantecaVirtualAccountReverted",
        level: "warning",
        tags: { converted: "none" },
        contexts: { details: { id: deposit.id, reversalId, currency: "BRL", amount: "150.00" } },
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["VIRTUAL_ACCOUNT_DEPOSIT_DETECTED", deposit],
      ["VIRTUAL_ACCOUNT_WITHDRAW_STATUS", { ...deposit, type: "WITHDRAW", externalId: `transfer-${deposit.id}` }],
    ])("accepts %s", async (event, data) => {
      const getOwner = vi.spyOn(manteca, "getOwner");
      const rampOn = vi.spyOn(manteca, "rampOn");

      await expect(deliver({ event, data })).resolves.toStrictEqual({ code: "ok" });

      expect(getOwner).not.toHaveBeenCalled();
      expect(rampOn).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    describe("and it is reverted", () => {
      const reversal = {
        reversalId: "b2c3d4e5-0000-4000-8000-000000000002",
        transferId: deposit.id,
        type: "DEPOSIT",
        currency: "BRL",
        amount: "50.00",
        filledAmount: "100.00",
        totalAmount: "50.00",
        partial: true,
        revertedAt: "2026-03-26T15:10:12.000-03:00",
      };
      const details = {
        transferId: reversal.transferId,
        reversalId: reversal.reversalId,
        type: "DEPOSIT",
        currency: "BRL",
        amount: "50.00",
        filledAmount: "100.00",
        partial: true,
      };

      it("alerts with the conversion status", async () => {
        vi.mocked(captureEvent).mockReturnValueOnce("event");
        const getTransfer = vi.spyOn(manteca, "getTransfer").mockResolvedValue({ to: deposit.to });
        const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValue(converting);
        vi.spyOn(manteca, "getOwner").mockResolvedValue(account);

        await expect(deliver({ event: "VIRTUAL_ACCOUNT_TRANSFER_REVERTED", data: reversal })).resolves.toStrictEqual({
          code: "ok",
        });

        expect(getTransfer).toHaveBeenCalledExactlyOnceWith(deposit.id);
        expect(getSynthetic).toHaveBeenCalledExactlyOnceWith(`transfer-${deposit.id}`);
        expect(setUser).toHaveBeenCalledWith({ id: account });
        expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
          message: "MantecaVirtualAccountReverted",
          level: "error",
          tags: { converted: "ACTIVE" },
          contexts: { details },
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("alerts a partial return of a transfer without recipient", async () => {
        vi.mocked(captureEvent).mockReturnValueOnce("event");
        vi.spyOn(manteca, "getTransfer").mockResolvedValue({ to: null });
        vi.spyOn(manteca, "getSynthetic").mockResolvedValue(converting);
        const getOwner = vi.spyOn(manteca, "getOwner");

        await expect(deliver({ event: "VIRTUAL_ACCOUNT_TRANSFER_REVERTED", data: reversal })).resolves.toStrictEqual({
          code: "ok",
        });

        expect(getOwner).not.toHaveBeenCalled();
        expect(setUser).not.toHaveBeenCalled();
        expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
          message: "MantecaVirtualAccountReverted",
          level: "error",
          tags: { converted: "ACTIVE" },
          contexts: { details },
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("alerts a reversal of an unconverted deposit to an unknown account", async () => {
        vi.mocked(captureEvent).mockReturnValueOnce("event");
        vi.spyOn(manteca, "getTransfer").mockResolvedValue({ to: deposit.to });
        vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
        vi.spyOn(manteca, "getOwner").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined -- no owner

        await expect(deliver({ event: "VIRTUAL_ACCOUNT_TRANSFER_REVERTED", data: reversal })).resolves.toStrictEqual({
          code: "ok",
        });

        expect(setUser).not.toHaveBeenCalled();
        expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
          message: "MantecaVirtualAccountReverted",
          level: "warning",
          tags: { converted: "none" },
          contexts: { details },
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("leaves a full reversal to the cancelled transfer", async () => {
        const getTransfer = vi.spyOn(manteca, "getTransfer");
        const getSynthetic = vi.spyOn(manteca, "getSynthetic");
        const getOwner = vi.spyOn(manteca, "getOwner");

        await expect(
          deliver({
            event: "VIRTUAL_ACCOUNT_TRANSFER_REVERTED",
            data: { ...reversal, amount: "150.00", filledAmount: "0.00", totalAmount: "150.00", partial: false },
          }),
        ).resolves.toStrictEqual({ code: "ok" });

        expect(getTransfer).not.toHaveBeenCalled();
        expect(getSynthetic).not.toHaveBeenCalled();
        expect(getOwner).not.toHaveBeenCalled();
        expect(setUser).not.toHaveBeenCalled();
        expect(captureEvent).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });
    });

    describe("and its conversion is updated", () => {
      const details = { id: "synthetic456", externalId: `transfer-${deposit.id}`, type: "RAMP_OPERATION" };
      const conversion = {
        id: details.id,
        userExternalId,
        userNumberId: "456",
        details: { assetAmountOperated: "27.50000000", againstAmountOperated: "150.00" },
        stages: {
          "1": { stageType: "ORDER", side: "BUY", against: "BRL", legalEntity: "CRYPTO_BRL" },
          "2": { stageType: "WITHDRAW", legalEntity: "CRYPTO_BRL" },
        },
      };

      it("notifies and tracks a completed conversion", async () => {
        vi.mocked(captureEvent).mockReturnValueOnce("event");
        vi.spyOn(manteca, "getRampSynthetic").mockResolvedValue(conversion);

        await expect(
          deliver({ event: "SYNTHETIC_STATUS_UPDATE", data: { ...details, status: "COMPLETED" } }),
        ).resolves.toStrictEqual({ code: "ok" });

        expect(manteca.getRampSynthetic).toHaveBeenCalledExactlyOnceWith(details.id);
        expect(setUser).toHaveBeenCalledWith({ id: account });
        expect(segment.track).toHaveBeenCalledExactlyOnceWith({
          messageId: v5(`https://exact.ly/manteca-synthetic/${details.id}/onramp`, v5.URL),
          userId: account,
          event: "Onramp",
          properties: { currency: "BRL", amount: 150, provider: "manteca", source: null, usdcAmount: 27.5 },
        });
        expect(sardineCustomer).toHaveBeenCalledExactlyOnceWith({
          flow: {
            id: v5(`https://exact.ly/sardine/manteca-onramp/${details.id}`, v5.URL),
            name: "manteca onramp",
            type: "transaction",
          },
          sessionKey: v5(`https://exact.ly/sardine/manteca-onramp/${details.id}`, v5.URL),
          checkpoints: ["aml"],
          customer: { id: "manteca-test" },
          transaction: {
            id: details.id,
            actionType: "buy",
            amount: 27.5,
            currencyCode: "USD",
            sentAmount: 150,
            sentCurrencyCode: "BRL",
            receivedAmount: 27.5,
            receivedCurrencyCode: "USD",
            itemCategory: "USDC",
            paymentMethod: { type: "crypto", crypto: { assetSymbol: "USDC", address: account } },
          },
        });
        expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
          userId: account,
          headings: t("Deposited funds"),
          contents: t("{{amount}} {{asset}} deposited", { amount: f("150.00"), asset: "BRL" }),
          idempotencyKey: v5(`https://exact.ly/manteca-synthetic/${details.id}/deposited`, v5.URL),
        });
        expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
          message: "MantecaSyntheticStatusUpdate",
          level: "info",
          contexts: { details: { ...details, status: "COMPLETED" } },
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("reports failed push and risk calls of a completed conversion", async () => {
        const push = new Error("onesignal down");
        const risk = new Error("sardine down");
        vi.spyOn(manteca, "getRampSynthetic").mockResolvedValue(conversion);
        sendPushNotificationMock.mockRejectedValueOnce(push);
        sardineCustomer.mockRejectedValueOnce(risk);

        await expect(
          deliver({ event: "SYNTHETIC_STATUS_UPDATE", data: { ...details, status: "COMPLETED" } }),
        ).resolves.toStrictEqual({ code: "ok" });

        await vi.waitFor(() => expect(captureException).toHaveBeenCalledTimes(2));
        expect(captureException).toHaveBeenCalledWith(push, { level: "error" });
        expect(captureException).toHaveBeenCalledWith(risk, { level: "error" });
      });

      it.each([
        ["an invalid account", { userExternalId: "va-probe" }, "va-probe"],
        ["an unknown account", { userExternalId: zeroAddress.replace("0x", "") }, zeroAddress.replace("0x", "")],
      ])("reports a completed conversion of %s", async (_, overrides, reported) => {
        vi.spyOn(manteca, "getRampSynthetic").mockResolvedValue({ ...conversion, ...overrides });

        await expect(
          deliver({ event: "SYNTHETIC_STATUS_UPDATE", data: { ...details, status: "COMPLETED" } }),
        ).resolves.toStrictEqual({ code: "credential not found" });

        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("credential not found"), {
          level: "error",
          contexts: { details: { account: reported, synthetic: details.id } },
        });
        expect(segment.track).not.toHaveBeenCalled();
        expect(sendPushNotificationMock).not.toHaveBeenCalled();
      });

      it("alerts a cancelled conversion", async () => {
        vi.mocked(captureEvent).mockReturnValueOnce("event").mockReturnValueOnce("event");
        const getRampSynthetic = vi.spyOn(manteca, "getRampSynthetic");

        await expect(
          deliver({ event: "SYNTHETIC_STATUS_UPDATE", data: { ...details, status: "CANCELLED", userExternalId } }),
        ).resolves.toStrictEqual({ code: "ok" });

        expect(getRampSynthetic).not.toHaveBeenCalled();
        expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
        expect(setUser).toHaveBeenCalledBefore(vi.mocked(captureEvent));
        expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
          [
            {
              message: "MantecaSyntheticStatusUpdate",
              level: "info",
              contexts: { details: { ...details, status: "CANCELLED" } },
            },
          ],
          [
            {
              message: "MantecaTransferConversionCancelled",
              level: "error",
              contexts: { details: { ...details, status: "CANCELLED" } },
            },
          ],
        ]);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("waits for an active conversion", async () => {
        vi.mocked(captureEvent).mockReturnValueOnce("event");
        const getRampSynthetic = vi.spyOn(manteca, "getRampSynthetic");

        await expect(
          deliver({ event: "SYNTHETIC_STATUS_UPDATE", data: { ...details, status: "ACTIVE" } }),
        ).resolves.toStrictEqual({ code: "ok" });

        expect(getRampSynthetic).not.toHaveBeenCalled();
        expect(setUser).not.toHaveBeenCalled();
        expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
          message: "MantecaSyntheticStatusUpdate",
          level: "info",
          contexts: { details: { ...details, status: "ACTIVE" } },
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("ignores the executed withdrawal of a conversion", async () => {
        const withdrawBalance = vi.spyOn(manteca, "withdrawBalance");

        await expect(
          deliver({
            event: "WITHDRAW_STATUS_UPDATE",
            data: {
              ...cancelledWithdraw,
              status: "EXECUTED",
              externalId: details.externalId,
              network: "BASE",
              userExternalId,
            },
          }),
        ).resolves.toStrictEqual({ code: "ok" });

        expect(withdrawBalance).not.toHaveBeenCalled();
        expect(sendPushNotificationMock).not.toHaveBeenCalled();
        expect(captureEvent).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("ignores the order of a conversion", async () => {
        const withdrawBalance = vi.spyOn(manteca, "withdrawBalance");
        const convertBalanceToUsdc = vi.spyOn(manteca, "convertBalanceToUsdc");

        for (const status of ["COMPLETED", "CANCELLED"]) {
          await expect(
            deliver({
              event: "ORDER_STATUS_UPDATE",
              data: {
                id: "order456",
                against: "BRL",
                asset: "USDC",
                assetAmount: "27.50000000",
                effectivePrice: "5.4545",
                exchange: "BRAZIL",
                externalId: details.externalId,
                side: "BUY",
                status,
                userExternalId,
                userNumberId: "456",
              },
            }),
          ).resolves.toStrictEqual({ code: "ok" });
        }

        expect(withdrawBalance).not.toHaveBeenCalled();
        expect(convertBalanceToUsdc).not.toHaveBeenCalled();
        expect(segment.track).not.toHaveBeenCalled();
        expect(sardineCustomer).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });
    });
  });

  describe("when a deposit is detected", () => {
    it("converts a pix deposit to USDC without the virtual account conversion", async () => {
      const convertBalanceToUsdc = vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
      const getOwner = vi.spyOn(manteca, "getOwner");
      const rampOn = vi.spyOn(manteca, "rampOn");

      await expect(
        deliver({
          event: "DEPOSIT_DETECTED",
          data: {
            id: "deposit456",
            asset: "BRL",
            amount: "150.00",
            userExternalId,
            userNumberId: "456",
            userLegalId: "12345678",
            network: "PIX",
          },
        }),
      ).resolves.toStrictEqual({ code: "ok" });

      expect(convertBalanceToUsdc).toHaveBeenCalledExactlyOnceWith("456", "BRL", { skipEmpty: true });
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Deposited funds"),
        contents: t("{{amount}} {{asset}} deposited", { amount: f("150.00"), asset: "BRL" }),
        idempotencyKey: v5("https://exact.ly/manteca-deposit/deposit456", v5.URL),
      });
      expect(getOwner).not.toHaveBeenCalled();
      expect(rampOn).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("converts to USDC", async () => {
      vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
      const sendPushNotification = sendPushNotificationMock;
      const payload = {
        event: "DEPOSIT_DETECTED",
        data: {
          id: "deposit123",
          asset: "ARS",
          amount: "1000",
          userExternalId,
          userNumberId: "456",
          userLegalId: "12345678",
          network: "ARG_FIAT_TRANSFER",
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(manteca.convertBalanceToUsdc).toHaveBeenCalledWith("456", "ARS", { skipEmpty: true });
      expect(sendPushNotification).toHaveBeenCalledWith({
        userId: account,
        headings: t("Deposited funds"),
        contents: t("{{amount}} {{asset}} deposited", { amount: f("1000"), asset: "ARS" }),
        idempotencyKey: v5("https://exact.ly/manteca-deposit/deposit123", v5.URL),
      });
    });

    it.each([
      [
        "another order already took the balance",
        () => Promise.reject(new ServiceError("Manteca", 400, JSON.stringify({ internalStatus: "NO_FUNDS" }))),
      ],
      ["the balance is already gone", () => Promise.resolve()],
    ])("still sends the deposit push when %s", async (_, convert) => {
      vi.spyOn(manteca, "convertBalanceToUsdc").mockImplementation(convert);
      const payload = {
        event: "DEPOSIT_DETECTED",
        data: {
          id: "deposit123",
          asset: "ARS",
          amount: "1000",
          userExternalId,
          userNumberId: "456",
          userLegalId: "12345678",
          network: "ARG_FIAT_TRANSFER",
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(manteca.convertBalanceToUsdc).toHaveBeenCalledExactlyOnceWith("456", "ARS", { skipEmpty: true });
      await vi.waitFor(() =>
        expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
          userId: account,
          headings: t("Deposited funds"),
          contents: t("{{amount}} {{asset}} deposited", { amount: f("1000"), asset: "ARS" }),
          idempotencyKey: v5("https://exact.ly/manteca-deposit/deposit123", v5.URL),
        }),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["a deposit address", { type: "offramp", address: account, at: 1, expireAt: 1, claim: "holder" }, {}],
      [
        "the company balance",
        { ...quoted, status: "ACTIVE", provider: "manteca", operation: zeroHash },
        { quoted: true },
      ],
    ])("leaves the deposit for the offramp in progress from %s to convert", async (_, stored, kind) => {
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-123"));
      });
      await database
        .insert(transactions)
        .values({ id: "offramp-123", credentialId: "manteca-test", hashes: [], payload: stored });
      vi.spyOn(manteca, "cashingOut").mockResolvedValue(true);
      vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
      const payload = {
        event: "DEPOSIT_DETECTED",
        data: {
          id: "deposit123",
          asset: "ARS",
          amount: "1000",
          userExternalId,
          userNumberId: "456",
          userLegalId: "12345678",
          network: "ARG_FIAT_TRANSFER",
        },
      };
      const redeliver = () =>
        appClient.index.$post({ header: { "md-webhook-signature": createSignature(payload) }, json: payload as never });
      await redeliver();
      const response = await redeliver();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(manteca.cashingOut).toHaveBeenLastCalledWith({
        claimed: true,
        ...kind,
        settled: false,
        reclaimable: false,
        synthetic: "offramp-123",
      });
      expect(manteca.convertBalanceToUsdc).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      const row = await database.query.transactions.findFirst({ where: eq(transactions.id, "offramp-123") });
      expect(row?.payload).toMatchObject({ waiting: [{ id: "deposit123", amount: "1000", asset: "ARS" }] });
      expect((row?.payload as { waiting: unknown[] }).waiting).toHaveLength(1);
    });

    it("holds the deposit for the oldest offramp in progress from the company balance", async () => {
      onTestFinished(async () => {
        await database
          .delete(transactions)
          .where(inArray(transactions.id, ["offramp-older", "offramp-newer", "offramp-claim"]));
      });
      await database.insert(transactions).values([
        ...[
          ["offramp-newer", "2026-12-22T16:40:40.537-03:00"],
          ["offramp-older", "2026-12-22T16:30:40.537-03:00"],
        ].map(([id, priceExpireAt]) => ({
          id: String(id),
          credentialId: "manteca-test",
          hashes: [zeroHash],
          payload: { ...quoted, priceExpireAt, status: "ACTIVE", provider: "manteca", operation: zeroHash },
        })),
        {
          id: "offramp-claim",
          credentialId: "manteca-test",
          hashes: [],
          payload: { type: "offramp", address: account, at: 1, expireAt: 1, claim: "holder" },
        },
      ]);
      vi.spyOn(manteca, "cashingOut").mockResolvedValue(true);
      vi.spyOn(manteca, "holdOn").mockReturnValue("offramp-newer");
      vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
      const payload = {
        event: "DEPOSIT_DETECTED",
        data: {
          id: "deposit123",
          asset: "ARS",
          amount: "1000",
          userExternalId,
          userNumberId: "456",
          userLegalId: "12345678",
          network: "ARG_FIAT_TRANSFER",
        },
      };

      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      expect(manteca.cashingOut).toHaveBeenCalledExactlyOnceWith({
        claimed: true,
        queued: ["offramp-newer", "offramp-claim"],
        quoted: true,
        settled: false,
        reclaimable: false,
        synthetic: "offramp-older",
      });
      expect(manteca.convertBalanceToUsdc).not.toHaveBeenCalled();
      await expect(
        database.query.transactions.findMany({
          columns: { id: true },
          where: and(
            inArray(transactions.id, ["offramp-older", "offramp-newer"]),
            sql`${transactions.payload} ? 'waiting'`,
          ),
        }),
      ).resolves.toStrictEqual([{ id: "offramp-newer" }]);
    });

    it("converts a deposit when the cash-out it read settled before it was recorded", async () => {
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-123"));
      });
      await database.insert(transactions).values({
        id: "offramp-123",
        credentialId: "manteca-test",
        hashes: [],
        payload: { type: "offramp", address: account, at: 1, expireAt: 1, claim: "holder", status: "CANCELLED" },
      });
      vi.spyOn(manteca, "cashingOut").mockResolvedValue(true);
      vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
      const payload = {
        event: "DEPOSIT_DETECTED",
        data: {
          id: "deposit123",
          asset: "ARS",
          amount: "1000",
          userExternalId,
          userNumberId: "456",
          userLegalId: "12345678",
          network: "ARG_FIAT_TRANSFER",
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      expect(manteca.convertBalanceToUsdc).toHaveBeenCalledExactlyOnceWith("456", "ARS", { skipEmpty: true });
      const row = await database.query.transactions.findFirst({ where: eq(transactions.id, "offramp-123") });
      expect(row?.payload).not.toHaveProperty("waiting");
    });

    it("returns ok if credential does not exist", async () => {
      vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
      const payload = {
        event: "DEPOSIT_DETECTED",
        data: {
          id: "deposit123",
          asset: "ARS",
          amount: "1000",
          userExternalId: padHex("0x9", { size: 20 }).slice(2),
          userNumberId: "456",
          userLegalId: "12345678",
          network: "ARG_FIAT_TRANSFER",
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      expect(manteca.convertBalanceToUsdc).not.toHaveBeenCalled();
      await expect(response.json()).resolves.toStrictEqual({ code: "credential not found" });
    });

    it("returns ok if account address is invalid", async () => {
      vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
      const payload = {
        event: "DEPOSIT_DETECTED",
        data: {
          id: "deposit123",
          asset: "ARS",
          amount: "1000",
          userExternalId: "invalid",
          userNumberId: "456",
          userLegalId: "12345678",
          network: "ARG_FIAT_TRANSFER",
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      expect(manteca.convertBalanceToUsdc).not.toHaveBeenCalled();
      await expect(response.json()).resolves.toStrictEqual({ code: "invalid account address" });
    });

    it("handles invalid order size error gracefully", async () => {
      vi.spyOn(manteca, "convertBalanceToUsdc").mockRejectedValue(new Error("invalid order size"));
      vi.mocked(captureEvent).mockReturnValueOnce("");
      const payload = {
        event: "DEPOSIT_DETECTED",
        data: {
          id: "deposit123",
          asset: "ARS",
          amount: "1",
          userExternalId,
          userNumberId: "456",
          userLegalId: "12345678",
          network: "ARG_FIAT_TRANSFER",
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
        message: "MantecaInvalidOrderSize",
        level: "error",
        contexts: { deposit: { id: "deposit123", amount: "1", asset: "ARS" } },
      });
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    describe("when manteca refuses the conversion", () => {
      const deposit = {
        event: "DEPOSIT_DETECTED",
        data: {
          id: "deposit123",
          asset: "ARS",
          amount: "1000",
          userExternalId,
          userNumberId: "456",
          userLegalId: "12345678",
          network: "ARG_FIAT_TRANSFER",
        },
      };
      const order = {
        event: "ORDER_STATUS_UPDATE",
        data: {
          id: "order123",
          against: "ARS",
          asset: "USDC",
          assetAmount: "100",
          effectivePrice: "1000",
          exchange: "ARGENTINA",
          status: "CANCELLED",
          userExternalId,
          userNumberId: "456",
        },
      };
      const cases = [
        [
          "deposit",
          deposit,
          { id: "deposit123", amount: "1000", asset: "ARS" },
          "https://exact.ly/manteca-deposit/deposit123/blocked",
        ],
        ["order", order, { id: "order123", asset: "ARS" }, "https://exact.ly/manteca-order/order123/blocked"],
      ] as const;

      describe.each([
        ["blocked uif", "Manteca needs proof of your source of funds to convert your {{asset}}. Contact support."],
        ["user needs extra doc", "Manteca needs additional documents to convert your {{asset}}. Contact support."],
      ])("with %s", (reason, copy) => {
        it.each(cases)("holds the %s and warns the user", async (kind, payload, context, key) => {
          vi.spyOn(manteca, "convertBalanceToUsdc").mockRejectedValue(new Error(reason));
          vi.mocked(captureEvent).mockReturnValueOnce("");
          const response = await appClient.index.$post({
            header: { "md-webhook-signature": createSignature(payload) },
            json: payload as never,
          });

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
          expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
            message: "MantecaDepositHeld",
            level: "error",
            tags: { reason },
            contexts: { [kind]: context },
          });
          expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
            userId: account,
            headings: t("Deposit on hold"),
            contents: t(copy, {
              asset: "ARS",
            }),
            idempotencyKey: v5(key, v5.URL),
          });
          expect(vi.mocked(captureException).mock.calls).toStrictEqual(
            kind === "order"
              ? [[new Error("order cancelled"), { level: "error", contexts: { details: { account } } }]]
              : [],
          );
        });
      });

      it.each(cases)("fails the delivery of a held %s when the warning fails", async (kind, payload, context, key) => {
        vi.spyOn(manteca, "convertBalanceToUsdc").mockRejectedValue(new Error("blocked uif"));
        vi.mocked(captureEvent).mockReturnValueOnce("");
        sendPushNotificationMock.mockRejectedValueOnce(new Error("push failed"));
        const response = await appClient.index.$post({
          header: { "md-webhook-signature": createSignature(payload) },
          json: payload as never,
        });

        expect(response.status).toBe(500);
        expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
          userId: account,
          headings: t("Deposit on hold"),
          contents: t("Manteca needs proof of your source of funds to convert your {{asset}}. Contact support.", {
            asset: "ARS",
          }),
          idempotencyKey: v5(key, v5.URL),
        });
        expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
          message: "MantecaDepositHeld",
          level: "error",
          tags: { reason: "blocked uif" },
          contexts: { [kind]: context },
        });
        expect(vi.mocked(captureException).mock.calls).toStrictEqual(
          kind === "order"
            ? [[new Error("order cancelled"), { level: "error", contexts: { details: { account } } }]]
            : [],
        );
      });

      it("acknowledges a cancelled order below the minimum size", async () => {
        vi.spyOn(manteca, "convertBalanceToUsdc").mockRejectedValue(new Error("invalid order size"));
        vi.mocked(captureEvent).mockReturnValueOnce("");
        const response = await appClient.index.$post({
          header: { "md-webhook-signature": createSignature(order) },
          json: order as never,
        });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
          message: "MantecaInvalidOrderSize",
          level: "error",
          contexts: { order: { id: "order123", asset: "ARS" } },
        });
        expect(sendPushNotificationMock).not.toHaveBeenCalled();
        expect(vi.mocked(captureException).mock.calls).toStrictEqual([
          [new Error("order cancelled"), { level: "error", contexts: { details: { account } } }],
        ]);
      });

      describe.each([
        ["an error", new Error("manteca down")],
        [
          "a server error that reads as a hold",
          new ServiceError("Manteca", 500, JSON.stringify({ internalStatus: "BLOCKED_UIF", message: "blocked uif" })),
        ],
      ])("with %s", (_, rejection) => {
        it.each(cases)("fails the delivery of the %s", async (kind, payload) => {
          vi.spyOn(manteca, "convertBalanceToUsdc").mockRejectedValue(rejection);
          const response = await appClient.index.$post({
            header: { "md-webhook-signature": createSignature(payload) },
            json: payload as never,
          });

          expect(response.status).toBe(500);
          expect(sendPushNotificationMock).not.toHaveBeenCalled();
          expect(captureEvent).not.toHaveBeenCalled();
          expect(vi.mocked(captureException).mock.calls).toStrictEqual(
            kind === "order"
              ? [[new Error("order cancelled"), { level: "error", contexts: { details: { account } } }]]
              : [],
          );
        });
      });

      it.each(cases)("rethrows a non-error rejection of the %s conversion", async (kind, payload) => {
        vi.spyOn(manteca, "convertBalanceToUsdc").mockRejectedValue("manteca down");

        await expect(
          appClient.index.$post({
            header: { "md-webhook-signature": createSignature(payload) },
            json: payload as never,
          }),
        ).rejects.toBe("manteca down");
        expect(sendPushNotificationMock).not.toHaveBeenCalled();
        expect(captureEvent).not.toHaveBeenCalled();
        expect(vi.mocked(captureException).mock.calls).toStrictEqual(
          kind === "order"
            ? [[new Error("order cancelled"), { level: "error", contexts: { details: { account } } }]]
            : [],
        );
      });
    });

    it("captures deposit notification errors", async () => {
      const error = new Error("push failed");
      vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
      sendPushNotificationMock.mockRejectedValueOnce(error);
      const payload = {
        event: "DEPOSIT_DETECTED",
        data: {
          id: "deposit123",
          asset: "ARS",
          amount: "1000",
          userExternalId,
          userNumberId: "456",
          userLegalId: "12345678",
          network: "ARG_FIAT_TRANSFER",
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      await vi.waitUntil(() => vi.mocked(captureException).mock.calls.some(([captured]) => captured === error));

      expect(captureException).toHaveBeenCalledWith(error, { level: "error" });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    });

    it("fails the delivery when the conversion fails", async () => {
      const spans: ReturnType<typeof spanToJSON>[] = [];
      const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
      onTestFinished(() => off?.());
      vi.spyOn(manteca, "convertBalanceToUsdc").mockRejectedValue(new Error("manteca down"));
      const payload = {
        event: "DEPOSIT_DETECTED",
        data: {
          id: "deposit123",
          asset: "ARS",
          amount: "1",
          userExternalId,
          userNumberId: "456",
          userLegalId: "12345678",
          network: "ARG_FIAT_TRANSFER",
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(500);
      expect(
        spans
          .filter(({ op }) => op?.startsWith("manteca."))
          .map(({ data, description, op, status, trace_id: trace }) => ({
            description,
            op,
            status,
            trace,
            ramp: data["ramp.id"],
          })),
      ).toStrictEqual([
        {
          description: "manteca.deposit.detected",
          op: "manteca.deposit.detected",
          status: "internal_error",
          trace: keccak256(toBytes("deposit123")).slice(2, 34),
          ramp: "deposit123",
        },
      ]);
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("does not convert if asset is USDC", async () => {
      vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
      const payload = {
        event: "DEPOSIT_DETECTED",
        data: {
          id: "deposit123",
          asset: "USDC",
          amount: "100",
          userExternalId,
          userNumberId: "456",
          userLegalId: "12345678",
          network: "OPTIMISM",
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(manteca.convertBalanceToUsdc).not.toHaveBeenCalled();
    });
  });

  describe("when an order status is updated", () => {
    it("handles cancelled order and retries conversion", async () => {
      vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
      const payload = {
        event: "ORDER_STATUS_UPDATE",
        data: {
          id: "order123",
          against: "ARS",
          asset: "USDC",
          assetAmount: "100",
          effectivePrice: "1000",
          exchange: "ARGENTINA",
          status: "CANCELLED",
          userExternalId,
          userNumberId: "456",
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(manteca.convertBalanceToUsdc).toHaveBeenCalledWith("456", "ARS", { skipEmpty: true });
    });

    it.each([
      ["recover", /^recover-[\da-f-]{36}$/, {}, "100"],
      ["reclaim", /^reclaim-[\da-f-]{36}$/, { limit: parseUnits("100000", 18) }, "100"],
      ["reclaim", /^reclaim-[\da-f-]{36}$/, { limit: parseUnits("1000", 18) }, "0.714285", "1400"],
      ["reclaim", /^reclaim-[\da-f-]{36}$/, {}, "100", "0"],
      ["reclaim", /^reclaim-[\da-f-]{36}$/, {}, "", ""],
    ])(
      "keeps a cancelled %s order's retry under its prefix",
      async (prefix, retry, limit, assetAmount, effectivePrice = "1000") => {
        vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
        const payload = {
          event: "ORDER_STATUS_UPDATE",
          data: {
            id: "order123",
            externalId: `${prefix}-1`,
            against: "ARS",
            asset: "USDC",
            assetAmount,
            effectivePrice,
            exchange: "ARGENTINA",
            status: "CANCELLED",
            userExternalId,
            userNumberId: "456",
          },
        };
        const response = await appClient.index.$post({
          header: { "md-webhook-signature": createSignature(payload) },
          json: payload as never,
        });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(manteca.convertBalanceToUsdc).toHaveBeenCalledExactlyOnceWith("456", "ARS", {
          skipEmpty: true,
          externalId: expect.stringMatching(retry) as unknown,
          ...limit,
        });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("order cancelled"), {
          level: "error",
          contexts: { details: { account } },
        });
      },
    );

    it.each([
      ["an untagged", undefined, { skipEmpty: true }],
      [
        "a recover",
        "recover",
        { skipEmpty: true, externalId: expect.stringMatching(/^recover-[\da-f-]{36}$/) as unknown },
      ],
      [
        "a reclaim",
        "reclaim",
        {
          skipEmpty: true,
          externalId: expect.stringMatching(/^reclaim-[\da-f-]{36}$/) as unknown,
          limit: parseUnits("100000", 18),
        },
      ],
    ])("retries %s cancelled order only after the cash-out in progress", async (_, prefix, options) => {
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, "offramp-123"));
      });
      await database.insert(transactions).values({
        id: "offramp-123",
        credentialId: "manteca-test",
        hashes: [],
        payload: { type: "offramp", address: account, at: 1, expireAt: 1, claim: "holder" },
      });
      vi.spyOn(manteca, "cashingOut").mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
      const payload = {
        event: "ORDER_STATUS_UPDATE",
        data: {
          id: "order123",
          ...(prefix && { externalId: `${prefix}-1` }),
          against: "ARS",
          asset: "USDC",
          assetAmount: "100",
          effectivePrice: "1000",
          exchange: "ARGENTINA",
          status: "CANCELLED",
          userExternalId,
          userNumberId: "456",
        },
      };
      const cancel = () =>
        appClient.index.$post({ header: { "md-webhook-signature": createSignature(payload) }, json: payload as never });

      const waiting = await cancel();

      expect(waiting.status).toBe(200);
      await expect(waiting.json()).resolves.toStrictEqual({ code: "ok" });
      expect(manteca.cashingOut).toHaveBeenCalledExactlyOnceWith({
        claimed: true,
        settled: false,
        reclaimable: false,
        synthetic: "offramp-123",
      });
      expect(manteca.convertBalanceToUsdc).not.toHaveBeenCalled();

      await database
        .update(transactions)
        .set({ payload: sql`${transactions.payload} || '{"status":"COMPLETED"}'::jsonb` })
        .where(eq(transactions.id, "offramp-123"));
      const retried = await cancel();

      expect(retried.status).toBe(200);
      expect(manteca.cashingOut).toHaveBeenLastCalledWith({
        claimed: true,
        settled: true,
        reclaimable: false,
        synthetic: "offramp-123",
      });
      expect(manteca.convertBalanceToUsdc).toHaveBeenCalledExactlyOnceWith("456", "ARS", options);
    });

    it("handles completed order and withdraws balance", async () => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
      vi.spyOn(segment, "track").mockReturnValue();
      const payload = {
        event: "ORDER_STATUS_UPDATE",
        data: {
          id: "order123",
          against: "ARS",
          asset: "USDC",
          assetAmount: "100",
          effectivePrice: "1000",
          exchange: "ARGENTINA",
          status: "COMPLETED",
          updatedAt: "2026-02-21T15:26:45.000-03:00",
          userExternalId,
          userNumberId: "456",
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(segment.track).toHaveBeenCalledWith({
        userId: account,
        event: "Onramp",
        properties: { currency: "ARS", amount: 100_000, provider: "manteca", source: null, usdcAmount: 100 },
      });
      expect(manteca.withdrawBalance).toHaveBeenCalledWith("456", "USDC", account, onrampSweep);
      expect(sardineCustomer).toHaveBeenCalledExactlyOnceWith({
        flow: {
          id: v5("https://exact.ly/sardine/manteca-onramp/order123", v5.URL),
          name: "manteca onramp",
          type: "transaction",
        },
        sessionKey: v5("https://exact.ly/sardine/manteca-onramp/order123", v5.URL),
        checkpoints: ["aml"],
        customer: { id: "manteca-test" },
        transaction: {
          id: "order123",
          createdAtMillis: Date.parse("2026-02-21T18:26:45.000Z"), //cspell:ignore createdAtMillis
          actionType: "buy",
          amount: 100,
          currencyCode: "USD",
          sentAmount: 100_000,
          sentCurrencyCode: "ARS",
          receivedAmount: 100,
          receivedCurrencyCode: "USD",
          itemCategory: "USDC",
          paymentMethod: { type: "crypto", crypto: { assetSymbol: "USDC", address: account } },
        },
      });
    });

    it.each([
      ["tells the user a recovered deposit arrived", "recover-1", 1],
      ["sends no deposit push for a regular order", undefined, 0],
    ])("%s", async (_, externalId, pushes) => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
      vi.spyOn(segment, "track").mockReturnValue();
      const payload = {
        event: "ORDER_STATUS_UPDATE",
        data: {
          id: "order123",
          ...(externalId && { externalId }),
          against: "ARS",
          asset: "USDC",
          assetAmount: "1234.56789",
          effectivePrice: "1000",
          exchange: "ARGENTINA",
          status: "COMPLETED",
          userExternalId,
          userNumberId: "456",
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(sendPushNotificationMock.mock.calls).toStrictEqual(
        pushes
          ? [
              [
                {
                  userId: account,
                  headings: t("Deposited funds"),
                  contents: t("{{amount}} {{asset}} deposited", { amount: f("1234567.89"), asset: "ARS" }),
                  idempotencyKey: v5("https://exact.ly/manteca-order/order123/recovered", v5.URL),
                },
              ],
            ]
          : [],
      );
      expect(segment.track).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        event: "Onramp",
        properties: {
          currency: "ARS",
          amount: expect.closeTo(1_234_567.89), // eslint-disable-line @typescript-eslint/no-unsafe-assignment
          provider: "manteca",
          source: null,
          usdcAmount: 1234.567_89,
        },
      });
      expect(sardineCustomer).toHaveBeenCalledOnce();
      expect(manteca.withdrawBalance).toHaveBeenCalledExactlyOnceWith("456", "USDC", account, {
        ...onrampSweep,
        amount: "1234.56789",
      });
    });

    it("tells the user a reclaimed withdraw came back without recording an onramp or marking offramps", async () => {
      const ids = [`offramp-${randomUUID()}`, `offramp-${randomUUID()}`] as const;
      onTestFinished(async () => {
        await database.delete(transactions).where(inArray(transactions.id, ids));
      });
      await database.insert(transactions).values([
        {
          id: ids[0],
          credentialId: "manteca-test",
          hashes: [],
          payload: {
            type: "offramp",
            address: account,
            claim: "holder",
            status: "CANCELLED",
            reclaimable: { ARS: "100" },
          },
        },
        {
          id: ids[1],
          credentialId: "manteca-test",
          hashes: [],
          payload: { type: "offramp", address: account, claim: "holder", status: "CANCELLED" },
        },
      ]);
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
      vi.spyOn(segment, "track").mockReturnValue();
      const payload = {
        event: "ORDER_STATUS_UPDATE",
        data: {
          id: "order123",
          externalId: "reclaim-1",
          against: "ARS",
          asset: "USDC",
          assetAmount: "1234.56789",
          effectivePrice: "1000",
          exchange: "ARGENTINA",
          status: "COMPLETED",
          userExternalId,
          userNumberId: "456",
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(sendPushNotificationMock.mock.calls).toStrictEqual([
        [
          {
            userId: account,
            headings: t("Withdraw canceled"),
            contents: t("{{amount}} USDC is on its way back to your account.", { amount: f("1234.56789") }),
            idempotencyKey: v5("https://exact.ly/manteca-order/order123/recovered", v5.URL),
          },
        ],
      ]);
      expect(segment.track).not.toHaveBeenCalled();
      expect(sardineCustomer).not.toHaveBeenCalled();
      expect(manteca.withdrawBalance).toHaveBeenCalledExactlyOnceWith("456", "USDC", account, {
        ...onrampSweep,
        amount: "1234.56789",
      });
      const rows = await database.query.transactions.findMany({
        where: inArray(transactions.id, ids),
        columns: { id: true, payload: true },
      });
      expect(Object.fromEntries(rows.map((row) => [row.id, row.payload]))).toStrictEqual({
        [ids[0]]: {
          type: "offramp",
          address: account,
          claim: "holder",
          status: "CANCELLED",
          reclaimable: { ARS: "100" },
        },
        [ids[1]]: { type: "offramp", address: account, claim: "holder", status: "CANCELLED" },
      });
    });

    it("reports a failed recovery push and still withdraws", async () => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
      vi.spyOn(segment, "track").mockReturnValue();
      const error = new Error("push failed");
      sendPushNotificationMock.mockRejectedValueOnce(error);
      const payload = {
        event: "ORDER_STATUS_UPDATE",
        data: {
          id: "order123",
          externalId: "recover-1",
          against: "ARS",
          asset: "USDC",
          assetAmount: "100",
          effectivePrice: "1000",
          exchange: "ARGENTINA",
          status: "COMPLETED",
          userExternalId,
          userNumberId: "456",
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(manteca.withdrawBalance).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" }));
    });

    it("withdraws a completed order with a null update time", async () => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
      vi.spyOn(segment, "track").mockReturnValue();
      const payload = {
        event: "ORDER_STATUS_UPDATE",
        data: {
          id: "order123",
          against: "ARS",
          asset: "USDC",
          assetAmount: "100",
          effectivePrice: "1000",
          exchange: "ARGENTINA",
          status: "COMPLETED",
          updatedAt: null,
          userExternalId,
          userNumberId: "456",
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(manteca.withdrawBalance).toHaveBeenCalledWith("456", "USDC", account, onrampSweep);
      expect(sardineCustomer.mock.calls[0]?.[0].transaction).not.toHaveProperty("createdAtMillis");
      expect(captureException).not.toHaveBeenCalled();
    });

    it("captures sardine errors on completed orders", async () => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
      vi.spyOn(segment, "track").mockReturnValue();
      const error = new Error("sardine failed");
      sardineCustomer.mockRejectedValueOnce(error);
      const payload = {
        event: "ORDER_STATUS_UPDATE",
        data: {
          id: "order123",
          against: "ARS",
          asset: "USDC",
          assetAmount: "100",
          effectivePrice: "1000",
          exchange: "ARGENTINA",
          status: "COMPLETED",
          userExternalId,
          userNumberId: "456",
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      await vi.waitUntil(() => vi.mocked(captureException).mock.calls.some(([captured]) => captured === error));

      expect(captureException).toHaveBeenCalledWith(error, { level: "error" });
      expect(manteca.withdrawBalance).toHaveBeenCalledWith("456", "USDC", account, onrampSweep);
    });

    it.each([
      ["a completed sell order", { externalId: null, status: "COMPLETED" }],
      ["a cancelled sell order", { externalId: null, status: "CANCELLED" }],
      ["a completed sell order without external id", { externalId: undefined, status: "COMPLETED" }],
      ["a completed sell order of another external id", { externalId: "ramp-ref-478", status: "COMPLETED" }],
      ["a completed offramp order without side", { side: null, status: "COMPLETED" }],
      ["a cancelled offramp order without side", { side: null, status: "CANCELLED" }],
    ])("skips %s", async (_, data) => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
      vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
      vi.spyOn(segment, "track").mockReturnValue();
      const payload = { event: "ORDER_STATUS_UPDATE", data: { ...offrampOrder, userExternalId, ...data } };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(manteca.withdrawBalance).not.toHaveBeenCalled();
      expect(manteca.convertBalanceToUsdc).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sardineCustomer).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["a buy side", { side: "BUY", externalId: "ramp-ref-478" }],
      ["null side and external id", { side: null, externalId: null }],
      ["unreadable side and external id", { side: 1, externalId: 1 }],
    ])("withdraws a completed order with %s", async (_, data) => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
      vi.spyOn(segment, "track").mockReturnValue();
      const payload = {
        event: "ORDER_STATUS_UPDATE",
        data: { ...offrampOrder, userExternalId, ...data },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(manteca.withdrawBalance).toHaveBeenCalledExactlyOnceWith("456", "USDC", account, {
        amount: "1.00000000",
        cap: true,
        externalId: "onramp-order123",
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns ok for pending order status", async () => {
      const payload = {
        event: "ORDER_STATUS_UPDATE",
        data: {
          id: "order123",
          against: "ARS",
          asset: "USDC",
          assetAmount: "100",
          effectivePrice: "1000",
          exchange: "ARGENTINA",
          status: "PENDING",
          userExternalId,
          userNumberId: "456",
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    });
  });

  describe("when a withdrawal status is updated", () => {
    it.each([
      ["an onramp", { externalId: "onramp-order123", network: "BASE" }, { network: "BASE" }],
      ["a returned refund", { externalId: "return-synthetic123", network: "BASE" }, { network: "BASE" }],
      [
        "a null legal entity",
        { externalId: "onramp-order123", network: "OPTIMISM", legalEntity: null },
        { network: "OPTIMISM" },
      ],
      [
        "a legal entity",
        { externalId: "onramp-order123", network: "BASE", legalEntity: "CRYPTO_ARG" },
        { network: "BASE", legalEntity: "CRYPTO_ARG" },
      ],
      ["an onramp without network", { externalId: "onramp-order123" }, { network: undefined }],
      ["an onramp with a null network", { externalId: "onramp-order123", network: null }, { network: undefined }],
      ["a legacy onramp", { destination: account, network: "OPTIMISM" }, { network: "OPTIMISM" }],
      ["a legacy onramp without network", { destination: account }, { network: undefined }],
    ])("retries a cancelled withdrawal of %s", async (_, data, sent) => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
      const payload = { event: "WITHDRAW_STATUS_UPDATE", data: { ...cancelledWithdraw, userExternalId, ...data } };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(manteca.withdrawBalance).toHaveBeenCalledExactlyOnceWith("456", "USDC", account, {
        amount: "100",
        externalId: "retry-withdraw123",
        legalEntity: undefined,
        ...sent,
      });
      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["an onramp on an unsupported", { externalId: "onramp-order123", network: "POLYGON" }, "POLYGON"],
      ["an onramp on an empty", { externalId: "onramp-order123", network: "" }, ""],
      ["a returned refund on a null", { externalId: "return-synthetic123", network: null }, null],
      ["a returned refund on no", { externalId: "return-synthetic123" }, undefined],
    ])("doesn't retry a cancelled withdrawal of %s network", async (_, data, network) => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
      const payload = { event: "WITHDRAW_STATUS_UPDATE", data: { ...cancelledWithdraw, userExternalId, ...data } };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(manteca.withdrawBalance).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("manteca unsupported network"), {
        level: "error",
        contexts: { details: { account, id: "withdraw123", network } },
      });
    });

    it.each([
      ["without an external id", {}, undefined],
      ["of another external id", { externalId: "ramp-ref-478" }, "ramp-ref-478"],
      ["of another external id to the account", { externalId: "ramp-ref-478", destination: account }, "ramp-ref-478"],
      ["of a retry", { externalId: "retry-withdraw000" }, "retry-withdraw000"],
      ["of a virtual account conversion", { externalId: "transfer-64c3" }, "transfer-64c3"],
      ["without an external id or network", { network: undefined }, undefined],
    ])("alerts a cancelled onchain withdrawal %s without sweeping", async (_, data, externalId) => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
      vi.mocked(captureEvent).mockReturnValueOnce("withdraw");
      const payload = {
        event: "WITHDRAW_STATUS_UPDATE",
        data: { ...cancelledWithdraw, userExternalId, network: "BASE", ...data },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      expect(setUser).toHaveBeenCalledBefore(vi.mocked(captureEvent));
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
        message: "MantecaWithdrawCancelled",
        level: "error",
        contexts: {
          details: {
            id: "withdraw123",
            externalId,
            asset: "USDC",
            amount: "100",
            network: "network" in data ? data.network : "BASE",
            destination: "destination" in data ? data.destination : cancelledWithdraw.destination,
          },
        },
      });
      expect(manteca.withdrawBalance).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["bank transfer", "BANK_TRANSFER"],
      ["pix", "PIX"],
      ["bre-b", "BREB"],
    ])("keeps the body of a %s withdrawal that fails validation out of sentry", async (_, network) => {
      const metadata = vi.spyOn(getIsolationScope(), "setSDKProcessingMetadata");
      const payload = {
        event: "WITHDRAW_STATUS_UPDATE",
        data: { id: "withdraw123", externalId: null, network, destination: account },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "bad manteca" });
      expect(metadata).toHaveBeenCalledWith({ ignoreRequestBody: true });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bad manteca"), {
        fingerprint: ["{{ default }}", "bad manteca"],
        contexts: { validation: { issues: expect.any(Array) as unknown[] } },
      });
      expect(JSON.stringify(vi.mocked(captureException).mock.calls)).not.toContain(account);
      expect(captureRejection).not.toHaveBeenCalled();
    });

    it("alerts a cancelled onchain offramp withdrawal without sweeping", async () => {
      const metadata = vi.spyOn(getIsolationScope(), "setSDKProcessingMetadata");
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
      vi.mocked(captureEvent).mockReturnValueOnce("withdraw");
      const payload = {
        event: "WITHDRAW_STATUS_UPDATE",
        data: {
          id: "withdraw123",
          externalId: "offramp-123",
          asset: "USDC",
          amount: "100",
          userExternalId,
          status: "CANCELLED",
          userNumberId: "456",
          destination: account,
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
        message: "MantecaOfframpWithdrawCancelled",
        level: "error",
        contexts: {
          details: {
            id: "withdraw123",
            externalId: "offramp-123",
            asset: "USDC",
            amount: "100",
            destination: account,
          },
        },
      });
      expect(metadata).toHaveBeenCalledWith({ ignoreRequestBody: true });
      expect(manteca.withdrawBalance).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns ok for executed withdrawal", async () => {
      const payload = {
        event: "WITHDRAW_STATUS_UPDATE",
        data: {
          id: "withdraw123",
          asset: "USDC",
          amount: "100",
          userExternalId,
          status: "EXECUTED",
          userNumberId: "456",
          destination: account,
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    });

    it("returns ok for pending withdrawal", async () => {
      const payload = {
        event: "WITHDRAW_STATUS_UPDATE",
        data: {
          id: "withdraw123",
          asset: "USDC",
          amount: "100",
          userExternalId,
          status: "PENDING",
          userNumberId: "456",
          destination: account,
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
    });

    it("alerts a cancelled bank transfer with a destination without sweeping", async () => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
      const payload = {
        event: "WITHDRAW_STATUS_UPDATE",
        data: { ...cancelledWithdraw, userExternalId, network: "BANK_TRANSFER" },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: "MantecaOfframpWithdrawCancelled", level: "error" }),
      );
      expect(manteca.withdrawBalance).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["a cancelled fiat withdrawal", fiatWithdraw],
      [
        "a cancelled pix withdrawal",
        { ...fiatWithdraw, asset: "BRL", destination: "juan@example.com", legalEntity: "CRYPTO_BRL", network: "PIX" },
      ],
      [
        "a cancelled bre-b withdrawal",
        { ...fiatWithdraw, asset: "COP", destination: "@perez2025", legalEntity: "CRYPTO_GLOBAL", network: "BREB" },
      ],
    ])("alerts %s without sweeping", async (_, withdraw) => {
      const metadata = vi.spyOn(getIsolationScope(), "setSDKProcessingMetadata");
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
      vi.mocked(captureEvent).mockReturnValueOnce("withdraw");
      const payload = { event: "WITHDRAW_STATUS_UPDATE", data: { ...withdraw, userExternalId } };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      expect(setUser).toHaveBeenCalledBefore(vi.mocked(captureEvent));
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
        message: "MantecaOfframpWithdrawCancelled",
        level: "error",
        contexts: {
          details: {
            id: "withdraw456",
            externalId: "ramp-123",
            asset: withdraw.asset,
            amount: "697.28",
            network: withdraw.network,
          },
        },
      });
      expect(metadata).toHaveBeenCalledWith({ ignoreRequestBody: true });
      expect(manteca.withdrawBalance).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each(["PENDING", "EXECUTED"])("never sweeps a %s fiat withdrawal", async (status) => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
      const payload = { event: "WITHDRAW_STATUS_UPDATE", data: { ...fiatWithdraw, userExternalId, status } };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(manteca.withdrawBalance).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
    });

    it("rejects a withdrawal of a user without destination", async () => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
      const payload = {
        event: "WITHDRAW_STATUS_UPDATE",
        data: {
          id: "withdraw123",
          asset: "USDC",
          amount: "100",
          userExternalId,
          status: "CANCELLED",
          userNumberId: "456",
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "bad manteca" });
      expect(captureEvent).not.toHaveBeenCalled();
      expect(manteca.withdrawBalance).not.toHaveBeenCalled();
    });
  });

  describe("when a merchant withdrawal status is updated", () => {
    it.each([
      ["with the account of its operation", merchantWithdraw, "mined", { id: account }],
      ["without an operation", merchantWithdraw, null, undefined],
      ["when the operation lookup fails", merchantWithdraw, new Error("bundler down"), undefined],
      ["of the company", { ...merchantWithdraw, userExternalId: "Exactly-argentina" }, "mined", { id: account }],
      [
        "of the company to an address",
        { ...merchantWithdraw, destination: account, userExternalId: "Exactly-argentina", userNumberId: "100114168" },
        "mined",
        { id: account },
      ],
      [
        "of the company to a qr",
        {
          ...merchantWithdraw,
          destination: "ARS-.-5800.00-.-merchant-.-ARG-.-0-.-qr3-.-PLUSBILLETERA", // cspell:ignore PLUSBILLETERA
          network: "QR3",
          userExternalId: "Exactly-argentina",
          userNumberId: "100114168",
        },
        "mined",
        { id: account },
      ],
      [
        "of the company to a bank",
        { ...fiatWithdraw, externalId: userOpHash, userExternalId: "Exactly-argentina" },
        "mined",
        { id: account },
      ],
    ] as const)("reports a cancelled merchant withdrawal once %s", async (_, data, result, user) => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
      vi.spyOn(segment, "track").mockReturnValue();
      const request = vi.spyOn(publicClient, "request");
      if (result instanceof Error) request.mockRejectedValueOnce(result);
      else if (result !== "mined") request.mockResolvedValueOnce(result);
      const payload = { event: "WITHDRAW_STATUS_UPDATE", data };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: "pay withdraw cancelled",
          level: "error",
          tags: { userOpHash },
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          contexts: expect.objectContaining({
            withdraw: { id: data.id, externalId: userOpHash, asset: data.asset, amount: data.amount },
          }),
        }),
      );
      expect(request).toHaveBeenCalledExactlyOnceWith(receiptQuery, { dedupe: true });
      expect(vi.mocked(setUser).mock.calls).toStrictEqual(user ? [[user]] : []);
      expect(vi.mocked(captureException).mock.calls).toStrictEqual(
        result instanceof Error ? [[result, { level: "warning" }]] : [],
      );
      expect(manteca.withdrawBalance).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
    });

    it.each([
      ["PENDING", undefined],
      ["EXECUTED", undefined],
      ["PENDING", "Exactly-brazil"],
      ["EXECUTED", "Exactly-brazil"],
    ] as const)("doesn't report a %s merchant withdrawal of %s", async (status, company) => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
      vi.spyOn(segment, "track").mockReturnValue();
      const request = vi.spyOn(publicClient, "request");
      const payload = {
        event: "WITHDRAW_STATUS_UPDATE",
        data: { ...merchantWithdraw, status, userExternalId: company },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(request).not.toHaveBeenCalled();
      expect(setUser).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(manteca.withdrawBalance).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
    });

    it.each([
      ["without an external id", undefined],
      ["with an external id that isn't a hash", "treasury-1"],
    ])("reports a cancelled company withdrawal %s without a pay", async (_, externalId) => {
      vi.spyOn(segment, "track").mockReturnValue();
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
      const request = vi.spyOn(publicClient, "request");
      const payload = {
        event: "WITHDRAW_STATUS_UPDATE",
        data: { ...merchantWithdraw, externalId, userExternalId: "Exactly-argentina" },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
        expect.not.objectContaining({ tags: expect.anything() }), // eslint-disable-line @typescript-eslint/no-unsafe-assignment
      );
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: "company withdraw cancelled",
          level: "error",
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          contexts: expect.objectContaining({
            withdraw: { id: "6b142acd2b7fa66fd89303bd", externalId, asset: "ARS", amount: "5800.00" },
          }),
        }),
      );
      expect(request).not.toHaveBeenCalled();
      expect(setUser).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(manteca.withdrawBalance).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
    });

    it("rejects a withdrawal of a user outside the company map", async () => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
      const payload = {
        event: "WITHDRAW_STATUS_UPDATE",
        data: { ...merchantWithdraw, userExternalId: "Exactly-atlantis" },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "bad manteca" });
      expect(captureEvent).not.toHaveBeenCalled();
      expect(manteca.withdrawBalance).not.toHaveBeenCalled();
    });

    it.each([
      ["with the account of its operation", "mined", { id: account }],
      ["without an operation", null, undefined],
      ["when the operation lookup fails", new Error("bundler down"), undefined],
    ] as const)("reports a cancelled pay refund once %s", async (_, result, user) => {
      const request = vi.spyOn(publicClient, "request");
      if (result instanceof Error) request.mockRejectedValueOnce(result);
      else if (result !== "mined") request.mockResolvedValueOnce(result);
      const payload = {
        event: "WITHDRAW_STATUS_UPDATE",
        data: {
          amount: "1.0",
          asset: "USDC",
          creationTime: "2026-11-24T10:04:20.034-03:00",
          destination: account,
          externalId: `refund-${userOpHash}`,
          filledAmount: "0.0",
          id: "6b058b534f2bf5256e10c47f",
          legalEntity: "WALLET_ARG",
          network: "BASE",
          numberId: "100071577",
          status: "CANCELLED",
          updatedAt: "2026-11-24T10:04:36.172-03:00",
          userExternalId: "Exactly-argentina",
          userId: "6adff39f0ee31861fc20cdaf",
          userNumberId: "100114168",
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: "pay refund cancelled",
          level: "error",
          tags: { userOpHash },
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          contexts: expect.objectContaining({
            refund: { userOpHash, withdraw: "6b058b534f2bf5256e10c47f", amount: "1.0" },
          }),
        }),
      );
      expect(request).toHaveBeenCalledExactlyOnceWith(receiptQuery, { dedupe: true });
      expect(vi.mocked(setUser).mock.calls).toStrictEqual(user ? [[user]] : []);
      expect(vi.mocked(captureException).mock.calls).toStrictEqual(
        result instanceof Error ? [[result, { level: "warning" }]] : [],
      );
    });

    it.each([
      ["with the account of its operation", "mined", { id: account }],
      ["without an operation", null, undefined],
      ["when the operation lookup fails", new Error("bundler down"), undefined],
    ] as const)("reports a cancelled pay top-up of the company once %s", async (_, result, user) => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
      const request = vi.spyOn(publicClient, "request");
      if (result instanceof Error) request.mockRejectedValueOnce(result);
      else if (result !== "mined") request.mockResolvedValueOnce(result);
      const payload = {
        event: "WITHDRAW_STATUS_UPDATE",
        data: {
          amount: "2.449218",
          asset: "USDC",
          destination: account,
          externalId: `topup-${userOpHash}`,
          id: "6b11a6125a21fdb97b1555e3",
          legalEntity: "WALLET_ARG",
          network: "BASE",
          numberId: "100073427",
          status: "CANCELLED",
          userId: "68a6270d62a6d9f582f40c00",
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: "pay top up cancelled",
          level: "error",
          tags: { userOpHash },
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          contexts: expect.objectContaining({
            refund: { userOpHash, withdraw: "6b11a6125a21fdb97b1555e3", amount: "2.449218" },
          }),
        }),
      );
      expect(request).toHaveBeenCalledExactlyOnceWith(receiptQuery, { dedupe: true });
      expect(vi.mocked(setUser).mock.calls).toStrictEqual(user ? [[user]] : []);
      expect(vi.mocked(captureException).mock.calls).toStrictEqual(
        result instanceof Error ? [[result, { level: "warning" }]] : [],
      );
      expect(manteca.withdrawBalance).not.toHaveBeenCalled();
    });

    it.each(["PENDING", "EXECUTED"] as const)("doesn't report a %s pay top-up of the company", async (status) => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
      const request = vi.spyOn(publicClient, "request");
      const payload = {
        event: "WITHDRAW_STATUS_UPDATE",
        data: {
          amount: "2.449218",
          asset: "USDC",
          destination: account,
          externalId: `topup-${userOpHash}`,
          id: "6b11a6125a21fdb97b1555e3",
          legalEntity: "WALLET_ARG",
          network: "BASE",
          numberId: "100073427",
          status,
          userId: "68a6270d62a6d9f582f40c00",
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(request).not.toHaveBeenCalled();
      expect(setUser).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(manteca.withdrawBalance).not.toHaveBeenCalled();
    });

    it.each(["PENDING", "EXECUTED"] as const)("doesn't report a %s pay refund", async (status) => {
      const request = vi.spyOn(publicClient, "request");
      const payload = {
        event: "WITHDRAW_STATUS_UPDATE",
        data: {
          amount: "1.0",
          asset: "USDC",
          destination: account,
          externalId: `refund-${userOpHash}`,
          id: "6b058b534f2bf5256e10c47f",
          status,
          userExternalId: "Exactly-argentina",
          userNumberId: "100114168",
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(request).not.toHaveBeenCalled();
      expect(setUser).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });
  });

  describe("when the receipt lookup stalls", () => {
    it.each([
      [
        "a synthetic status update",
        "SYNTHETIC_STATUS_UPDATE",
        { ...refundedSynthetic, externalId: userOpHash },
        "MantecaSyntheticStatusUpdate",
      ],
      [
        "a cancelled pay refund",
        "WITHDRAW_STATUS_UPDATE",
        {
          amount: "1.0",
          asset: "USDC",
          destination: account,
          externalId: `refund-${userOpHash}`,
          id: "6b058b534f2bf5256e10c47f",
          status: "CANCELLED",
          userExternalId: "Exactly-argentina",
          userNumberId: "100114168",
        },
        "pay refund cancelled",
      ],
      [
        "a cancelled pay top-up",
        "WITHDRAW_STATUS_UPDATE",
        {
          amount: "2.449218",
          asset: "USDC",
          destination: account,
          externalId: `topup-${userOpHash}`,
          id: "6b11a6125a21fdb97b1555e3",
          status: "CANCELLED",
        },
        "pay top up cancelled",
      ],
      ["a cancelled merchant withdrawal", "WITHDRAW_STATUS_UPDATE", merchantWithdraw, "pay withdraw cancelled"],
    ] as const)("reports %s without its sender", async (_, event, data, message) => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
      vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
      vi.spyOn(segment, "track").mockReturnValue();
      const called = Promise.withResolvers<boolean>();
      const request = vi.spyOn(publicClient, "request").mockImplementationOnce(() => {
        called.resolve(true);
        return new Promise(() => undefined);
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const payload = { event, data };
      const pending = appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });
      await called.promise;
      await vi.advanceTimersByTimeAsync(5000);
      const response = await pending;
      vi.useRealTimers();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message }));
      expect(request).toHaveBeenCalledExactlyOnceWith(receiptQuery, { dedupe: true });
      expect(setUser).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(manteca.withdrawBalance).not.toHaveBeenCalled();
      expect(manteca.convertBalanceToUsdc).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
    });

    it("waits for a slow lookup up to its bound", async () => {
      vi.spyOn(segment, "track").mockReturnValue();
      const receipt = await publicClient.request(receiptQuery as never);
      const request = vi
        .spyOn(publicClient, "request")
        .mockImplementationOnce(() => new Promise((resolve) => setTimeout(resolve, 4999, receipt)));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const payload = { event: "WITHDRAW_STATUS_UPDATE", data: merchantWithdraw };
      const pending = appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });
      await vi.advanceTimersByTimeAsync(5000);
      const response = await pending;
      vi.useRealTimers();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(request).toHaveBeenCalledExactlyOnceWith(receiptQuery, { dedupe: true });
      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: "pay withdraw cancelled" }),
      );
      expect(captureException).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
    });
  });

  describe("when a company webhook arrives", () => {
    it.each(["Exactly-argentina", "Exactly-brazil"])("acknowledges a deposit of %s", async (company) => {
      vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
      vi.spyOn(segment, "track").mockReturnValue();
      const payload = {
        event: "DEPOSIT_DETECTED",
        data: {
          id: "deposit123",
          asset: "ARS",
          amount: "1000",
          userExternalId: company,
          userNumberId: "456",
          userLegalId: "30000000000",
          network: "ARG_FIAT_TRANSFER",
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(manteca.convertBalanceToUsdc).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sardineCustomer).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(setUser).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each(["PENDING", "COMPLETED"])("acknowledges a %s order", async (status) => {
      vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
      vi.spyOn(segment, "track").mockReturnValue();
      const request = vi.spyOn(publicClient, "request");
      const payload = { event: "ORDER_STATUS_UPDATE", data: { ...companyOrder, status } };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(request).not.toHaveBeenCalled();
      expect(manteca.withdrawBalance).not.toHaveBeenCalled();
      expect(manteca.convertBalanceToUsdc).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sardineCustomer).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(setUser).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["of a pay", userOpHash, "pay order cancelled", "mined", { userOpHash }],
      ["without a pay", "treasury-1", "company order cancelled", undefined, undefined],
    ] as const)("reports a cancelled order %s without converting", async (_, externalId, message, result, tags) => {
      vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue(true);
      vi.spyOn(segment, "track").mockReturnValue();
      const request = vi.spyOn(publicClient, "request");
      const payload = { event: "ORDER_STATUS_UPDATE", data: { ...companyOrder, externalId, status: "CANCELLED" } };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message,
          level: "error",
          ...(tags && { tags }),
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          contexts: expect.objectContaining({
            order: { id: "6b142acd2b7fa66fd89303c1", externalId, asset: "USDC", amount: "8.32000000" },
          }),
        }),
      );
      expect(vi.mocked(request).mock.calls).toStrictEqual(result ? [[receiptQuery, { dedupe: true }]] : []);
      expect(vi.mocked(setUser).mock.calls).toStrictEqual(result ? [[{ id: account }]] : []);
      expect(captureException).not.toHaveBeenCalled();
      expect(manteca.convertBalanceToUsdc).not.toHaveBeenCalled();
      expect(manteca.withdrawBalance).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sardineCustomer).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
    });

    it("acknowledges an onboarding update", async () => {
      vi.spyOn(segment, "track").mockReturnValue();
      const payload = {
        event: "USER_ONBOARDING_UPDATE",
        data: {
          updatedTasks: ["IDENTITY_VALIDATION"],
          user: {
            id: "user123",
            numberId: "456",
            externalId: "Exactly-argentina",
            exchange: "ARGENTINA",
            status: "ACTIVE",
            onboarding: { IDENTITY_VALIDATION: { required: true, status: "COMPLETED" } },
          },
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(segment.track).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(setUser).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("rejects a user outside the company map as an invalid account address", async () => {
      vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
      const payload = { event: "ORDER_STATUS_UPDATE", data: { ...companyOrder, userExternalId: "Exactly-atlantis" } };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "invalid account address" });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("invalid account address"), {
        level: "error",
        contexts: { details: { rawAccount: "0xExactly-atlantis" } },
      });
      expect(manteca.convertBalanceToUsdc).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
    });
  });

  describe("when a pay transaction is updated", () => {
    beforeEach(() => {
      vi.setSystemTime(new Date(createdAt));
      vi.mocked(captureEvent).mockReturnValue("");
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.mocked(captureEvent).mockReset();
    });

    it("appends each new status once and keeps the final one", async () => {
      const id = padHex("0xa1", { size: 32 });
      await seed(id);

      await transition(id, "ACTIVE");
      await transition(id, "ACTIVE");
      await transition(id, "WAITING");
      await transition(id.toUpperCase().replace("0X", "0x"), "COMPLETED");
      await transition(id, "WAITING");
      await transition(id, "CANCELLED");

      await expect(read(id)).resolves.toStrictEqual({
        id,
        cardId: null,
        credentialId: "manteca-test",
        hashes: [id, zeroHash, zeroHash, zeroHash],
        payload: {
          type: "pay",
          bodies: appended([{ status: "ACTIVE" }, { status: "WAITING" }, { status: "COMPLETED" }]),
        },
      });
      expect(captureException).not.toHaveBeenCalled();
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        updated(id, "ACTIVE"),
        updated(id, "ACTIVE"),
        updated(id, "WAITING"),
        updated(id.toUpperCase().replace("0X", "0x"), "COMPLETED"),
        updated(id, "WAITING"),
        updated(id, "CANCELLED"),
      ]);
    });

    it.each([
      ["why manteca cancelled the payment", ["P4: Payment blocked by receiver"], "0xb7", [[{ "pay.failure": "P4" }]]],
      ["no failure without a failure code", null, "0xb8", []],
    ] as const)("traces %s", async (_, errors, hex, traced) => {
      const id = padHex(hex, { size: 32 });
      await seed(id);
      const setAttributes = vi.fn<Span["setAttributes"]>();
      vi.mocked(getActiveSpan).mockReturnValue({ setAttributes } as unknown as Span);
      onTestFinished(() => {
        vi.mocked(getActiveSpan).mockReset();
      });

      await post({
        event: "SYNTHETIC_STATUS_UPDATE",
        data: {
          ...refundedSynthetic,
          externalId: id,
          status: "CANCELLED",
          stages: { ...refundedSynthetic.stages, "2": { stageType: "WITHDRAW", errors } },
        },
      });

      await expect(read(id)).resolves.toStrictEqual({
        id,
        cardId: null,
        credentialId: "manteca-test",
        hashes: [id, zeroHash],
        payload: { type: "pay", bodies: appended([{ status: "CANCELLED" }]) },
      });
      expect(setAttributes.mock.calls.filter(([attributes]) => "pay.failure" in attributes)).toStrictEqual(traced);
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each(["CANCELLED", "EXECUTED"])("keeps a %s refund after a late pending update", async (status) => {
      const id = padHex(status === "CANCELLED" ? "0xa2" : "0xa3", { size: 32 });
      await seed(id);

      await transition(id, "CANCELLED");
      await reimburse(id, "PENDING");
      await reimburse(id, "PENDING");
      await reimburse(id, status);
      await reimburse(id, "PENDING");

      await expect(read(id)).resolves.toStrictEqual({
        id,
        cardId: null,
        credentialId: "manteca-test",
        hashes: [id, zeroHash, zeroHash, zeroHash],
        payload: {
          type: "pay",
          bodies: appended([
            { status: "CANCELLED" },
            { refund: "PENDING", withdraw: "withdraw", amount: "1.0" },
            { refund: status, withdraw: "withdraw", amount: "1.0" },
          ]),
        },
      });
      expect(vi.mocked(captureException).mock.calls).toStrictEqual(
        status === "EXECUTED"
          ? [
              [
                new Error("pay refund hash missing"),
                {
                  level: "warning",
                  tags: { userOpHash: id },
                  contexts: { refund: { userOpHash: id, withdraw: "withdraw", networkId: undefined } },
                },
              ],
            ]
          : [],
      );
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        updated(id, "CANCELLED"),
        ...(status === "CANCELLED"
          ? [
              [
                {
                  message: "pay refund cancelled",
                  level: "error",
                  tags: { userOpHash: id },
                  contexts: { refund: { userOpHash: id, withdraw: "withdraw", amount: "1.0" } },
                },
              ],
            ]
          : []),
      ]);
    });

    it("records the transaction hash of an executed company refund", async () => {
      const id = padHex("0xc4", { size: 32 });
      await seed(id);

      await post({
        event: "WITHDRAW_STATUS_UPDATE",
        data: {
          id: "withdraw",
          externalId: `refund-${id}`,
          asset: "USDC",
          amount: "1.0",
          status: "EXECUTED",
          networkId: padHex("0xab", { size: 32 }),
        },
      });

      await expect(read(id)).resolves.toStrictEqual({
        id,
        cardId: null,
        credentialId: "manteca-test",
        hashes: [id, zeroHash],
        payload: {
          type: "pay",
          bodies: appended([
            { refund: "EXECUTED", withdraw: "withdraw", amount: "1.0", hash: padHex("0xab", { size: 32 }) },
          ]),
        },
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["its transaction hash", "0xc1", padHex("0xAB", { size: 32 }), { hash: padHex("0xab", { size: 32 }) }],
      ["no transaction hash for a network id that isn't one", "0xc2", "100012359", {}],
      ["no transaction hash without a network id", "0xc3", null, {}],
    ] as const)("records an executed refund with %s", async (_, key, networkId, recorded) => {
      const id = padHex(key, { size: 32 });
      await seed(id);

      await post({
        event: "WITHDRAW_STATUS_UPDATE",
        data: {
          id: "withdraw",
          externalId: `refund-${id}`,
          asset: "USDC",
          amount: "1.0",
          status: "EXECUTED",
          userExternalId: "Exactly-argentina",
          userNumberId: "100114168",
          destination: account,
          networkId,
        },
      });

      await expect(read(id)).resolves.toStrictEqual({
        id,
        cardId: null,
        credentialId: "manteca-test",
        hashes: [id, zeroHash],
        payload: {
          type: "pay",
          bodies: appended([{ refund: "EXECUTED", withdraw: "withdraw", amount: "1.0", ...recorded }]),
        },
      });
      expect(vi.mocked(captureException).mock.calls).toStrictEqual(
        "hash" in recorded
          ? []
          : [
              [
                new Error("pay refund hash missing"),
                {
                  level: "warning",
                  tags: { userOpHash: id },
                  contexts: { refund: { userOpHash: id, withdraw: "withdraw", networkId } },
                },
              ],
            ],
      );
    });

    it.each([
      ["status", transition, "COMPLETED", "synthetic", { status: "COMPLETED" }, [[{ id: account }]]],
      ["refund", reimburse, "PENDING", "refund", { refund: "PENDING", withdraw: "withdraw", amount: "1.0" }, []],
    ] as const)("asks for a %s again until its transaction exists", async (_, send, status, context, body, users) => {
      vi.spyOn(publicClient, "request").mockResolvedValue(operation(account));
      const id = padHex(send === transition ? "0xa4" : "0xa5", { size: 32 });
      vi.useRealTimers();
      await pay.enqueue({ account, code: randomUUID(), timestamp: Math.floor(Date.now() / 1000) }, id, 3_600_000);
      vi.setSystemTime(new Date(Date.now() + 300_000));

      const missed = await send(id, status, 503);

      await expect(missed.json()).resolves.toStrictEqual({ code: "no transaction" });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay transaction not found"), {
        level: "warning",
        tags: { userOpHash: id },
        contexts: { [context]: { userOpHash: id, ...body } },
      });
      expect(vi.mocked(setUser).mock.calls).toStrictEqual(users);
      expect(captureEvent).not.toHaveBeenCalled();
      await expect(read(id)).resolves.toBeUndefined();

      vi.setSystemTime(new Date(createdAt));
      await seed(id);
      await send(id, status);

      await expect(read(id)).resolves.toMatchObject({ payload: { type: "pay", bodies: appended([body]) } });
      expect(captureException).toHaveBeenCalledOnce();
      await pay.getJob(id).then((job) => job?.remove());
    });

    it.each([
      ["status", transition, "COMPLETED", "synthetic", { status: "COMPLETED" }],
      ["refund", reimburse, "PENDING", "refund", { refund: "PENDING", withdraw: "withdraw", amount: "1.0" }],
    ] as const)("acknowledges a %s of a payment without a job", async (_, send, status, context, body) => {
      const id = padHex(send === transition ? "0xac" : "0xad", { size: 32 });

      await send(id, status);

      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay transaction not found"), {
        level: "warning",
        tags: { userOpHash: id },
        contexts: { [context]: { userOpHash: id, ...body } },
      });
      await expect(read(id)).resolves.toBeUndefined();
    });

    it.each([
      ["status", transition, "COMPLETED", "synthetic", { status: "COMPLETED" }],
      ["refund", reimburse, "PENDING", "refund", { refund: "PENDING", withdraw: "withdraw", amount: "1.0" }],
    ] as const)("acknowledges a %s of a payment whose job is an hour old", async (_, send, status, context, body) => {
      const id = padHex(send === transition ? "0xb0" : "0xb1", { size: 32 });
      vi.useRealTimers();
      await pay.enqueue({ account, code: randomUUID(), timestamp: Math.floor(Date.now() / 1000) }, id, 3_600_000);
      vi.setSystemTime(new Date(Date.now() + 3_600_000));

      await send(id, status);

      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay transaction not found"), {
        level: "warning",
        tags: { userOpHash: id },
        contexts: { [context]: { userOpHash: id, ...body } },
      });
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual(send === transition ? [updated(id, status)] : []);
      await expect(read(id)).resolves.toBeUndefined();
      await pay.getJob(id).then((job) => job?.remove());
    });

    it.each([
      ["status", transition, "COMPLETED", "synthetic", { status: "COMPLETED" }],
      ["refund", reimburse, "PENDING", "refund", { refund: "PENDING", withdraw: "withdraw", amount: "1.0" }],
    ] as const)("asks for a %s again when its job read fails", async (_, send, status, context, body) => {
      const id = padHex(send === transition ? "0xae" : "0xaf", { size: 32 });
      interceptJobRead(id, () => Promise.reject(new Error("redis down")));

      const missed = await send(id, status, 503);

      await expect(missed.json()).resolves.toStrictEqual({ code: "no transaction" });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay transaction not found"), {
        level: "warning",
        tags: { userOpHash: id },
        contexts: { [context]: { userOpHash: id, ...body } },
      });
      await expect(read(id)).resolves.toBeUndefined();
    });

    it("alerts a cancelled refund without a transaction", async () => {
      vi.spyOn(publicClient, "request").mockResolvedValue(operation(account));
      const id = padHex("0xab", { size: 32 });
      const body = { refund: "CANCELLED", withdraw: "withdraw", amount: "1.0" };

      await reimburse(id, "CANCELLED");

      expect(vi.mocked(captureException).mock.calls).toStrictEqual([
        [
          new Error("pay transaction not found"),
          { level: "warning", tags: { userOpHash: id }, contexts: { refund: { userOpHash: id, ...body } } },
        ],
      ]);
      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      expect(vi.mocked(captureEvent).mock.calls).toStrictEqual([
        [
          {
            message: "pay refund cancelled",
            level: "error",
            tags: { userOpHash: id },
            contexts: { refund: { userOpHash: id, withdraw: "withdraw", amount: "1.0" } },
          },
        ],
      ]);
      await expect(read(id)).resolves.toBeUndefined();
    });

    it.each([
      ["status", "0xa6", transition, "MantecaSyntheticStatusUpdate"],
      ["refund", "0xa7", reimburse, "pay refund cancelled"],
      [
        "merchant refund",
        "0xad",
        (id: string, _: string, code?: number) => refundPayment(id, "2026-12-07T13:00:00.000Z", code),
        "MantecaPaymentRefund",
      ],
    ] as const)("fails a %s whose write fails before it alerts", async (_, key, send, message) => {
      const id = padHex(key, { size: 32 });
      await seed(id);
      vi.spyOn(manteca, "getRefund").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
      vi.spyOn(database, "update").mockReturnValueOnce({
        set: () => ({ where: () => ({ returning: () => Promise.reject(new Error("database down")) }) }),
      } as never);

      await send(id, "CANCELLED", 500);
      await send(id, "CANCELLED");

      expect(vi.mocked(captureEvent).mock.calls.filter(([event]) => event.message === message)).toHaveLength(1);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("keeps the last known status when manteca sends an unknown one", async () => {
      const id = padHex("0xa8", { size: 32 });
      await seed(id);

      await transition(id, "ACTIVE");
      await transition(id, "REVIEWING");

      await expect(read(id)).resolves.toMatchObject({ payload: { bodies: appended([{ status: "ACTIVE" }]) } });
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([unknownStatus("REVIEWING", "REVIEWING")]);
    });

    it("leaves a card transaction with a user operation hash id alone", async () => {
      const id = padHex("0xa9", { size: 32 });
      await database
        .insert(cards)
        .values({ id: "manteca-card", credentialId: "manteca-test", tenant: "BASE", lastFour: "1234" });
      await database
        .insert(transactions)
        .values({ id, cardId: "manteca-card", hashes: [id], payload: { type: "panda", bodies: [] } });

      await transition(id, "COMPLETED");
      await reimburse(id, "EXECUTED");

      await expect(read(id)).resolves.toStrictEqual({
        id,
        cardId: "manteca-card",
        credentialId: null,
        hashes: [id],
        payload: { type: "panda", bodies: [] },
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("starts the bodies of a transaction without them", async () => {
      const id = padHex("0xaa", { size: 32 });
      await database
        .insert(transactions)
        .values({ id, credentialId: "manteca-test", hashes: [id], payload: { type: "pay" } });

      await transition(id, "COMPLETED");

      await expect(read(id)).resolves.toMatchObject({
        hashes: [id, zeroHash],
        payload: { type: "pay", bodies: appended([{ status: "COMPLETED" }]) },
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("records each merchant refund of a completed payment once", async () => {
      const id = padHex("0xac", { size: 32 });
      await seed(id);
      vi.spyOn(manteca, "getRefund").mockResolvedValue(null);
      vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);

      await transition(id, "COMPLETED");
      await refundPayment(id, "2026-12-07T13:00:00.000Z");
      await refundPayment(id, "2026-12-07T13:00:00.000Z");
      await transition(id, "CANCELLED");

      await expect(read(id)).resolves.toMatchObject({
        payload: {
          type: "pay",
          bodies: appended([{ status: "COMPLETED" }, { refundedAt: "2026-12-07T13:00:00.000Z" }]),
        },
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("ignores a refund whose id is not a user operation hash", async () => {
      await reimburse("manual", "PENDING");

      expect(captureException).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
    });
  });

  describe("when a user is updated", () => {
    const activation = v5("https://exact.ly/manteca-user/user123/active", v5.URL);
    const tracked = {
      messageId: activation,
      userId: account,
      event: "RampAccount",
      properties: { provider: "manteca", source: null, tenant: "personal" },
    };
    const notification = {
      userId: account,
      headings: t("Fiat onramp activated"),
      contents: t("Your fiat onramp account has been activated"),
      idempotencyKey: activation,
    };
    const brazilian = {
      exchange: "BRAZIL",
      onboarding: {
        BASIC_PERSONAL_DATA_DEFINITION: { required: true, status: "COMPLETED" },
        EXTERNAL_LIVENESS_VALIDATION: { required: false, status: "PENDING" },
        IDENTITY_VALIDATION: { required: false, status: "IN_PROGRESS" },
      },
      platformStatus: { BROKER: "ONBOARDING", CAMBIO: "ONBOARDING", CRIPTO: "ACTIVE", WALLET: "ONBOARDING" }, // cspell:ignore CAMBIO CRIPTO
    };

    it("tracks and notifies when the crypto platform becomes active", async () => {
      const events = await listen(account);
      vi.spyOn(segment, "track").mockReturnValue();

      await expect(deliver({ event: "USER_CRIPTO_STATUS_UPDATE", data: profile() })).resolves.toStrictEqual({
        code: "ok",
      });

      expect(segment.track).toHaveBeenCalledExactlyOnceWith(tracked);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith(notification);
      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      expect(captureException).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("ramp"));
    });

    it.each([
      ["the crypto platform", { event: "USER_CRIPTO_STATUS_UPDATE", data: profile() }],
      [
        "onboarding",
        { event: "USER_ONBOARDING_UPDATE", data: { updatedTasks: ["IDENTITY_VALIDATION"], user: profile() } },
      ],
    ])("converts fiat left in manteca when %s becomes active", async (_, payload) => {
      vi.spyOn(segment, "track").mockReturnValue();
      await expect(deliver(payload)).resolves.toStrictEqual({ code: "ok" });

      await vi.waitFor(() => expect(manteca.convertFiat).toHaveBeenCalledExactlyOnceWith("user123", null));
    });

    it.each([
      [
        "an offramp never funded",
        "COMPLETED",
        false,
        { status: "COMPLETED" },
        { claimed: false, reclaimable: false, settled: false, synthetic: 1 },
      ],
      [
        "a funded offramp",
        "COMPLETED",
        true,
        { status: "COMPLETED" },
        { claimed: true, reclaimable: false, settled: false, synthetic: 1 },
      ],
      [
        "an older funded offramp in flight",
        undefined,
        false,
        { status: "COMPLETED" },
        { claimed: true, reclaimable: false, settled: false, synthetic: 0 },
      ],
      [
        "an older funded offramp active",
        "ACTIVE",
        false,
        { status: "COMPLETED" },
        { claimed: true, reclaimable: false, settled: false, synthetic: 0 },
      ],
      [
        "an older funded offramp cancelled",
        "CANCELLED",
        false,
        { status: "COMPLETED" },
        { claimed: false, reclaimable: false, settled: false, synthetic: 1 },
      ],
      [
        "a cancelled offramp left to reclaim",
        "COMPLETED",
        true,
        { status: "CANCELLED", reclaimable: { ARS: "100" } },
        { claimed: true, reclaimable: { ARS: "100" }, settled: true, synthetic: 1 },
      ],
      [
        "a cancelled offramp already reclaimed",
        "COMPLETED",
        true,
        { status: "CANCELLED", reclaimable: { ARS: "100" }, reclaimed: true },
        { claimed: true, reclaimable: false, settled: true, synthetic: 1 },
      ],
      [
        "a cancelled offramp whose buy-back was refused",
        "COMPLETED",
        true,
        { status: "CANCELLED", reclaimable: { ARS: "100" }, reclaimed: false },
        { claimed: true, reclaimable: false, settled: true, synthetic: 1 },
      ],
    ])("converts fiat left in manteca when the user turns active with %s", async (_, older, claimed, flags, last) => {
      const base = `offramp-${randomUUID()}`;
      const ids = [`${base}-0`, `${base}-1`, `${base}-2`] as const;
      onTestFinished(async () => {
        await database.delete(transactions).where(inArray(transactions.id, ids));
      });
      await database.insert(transactions).values([
        {
          id: ids[0],
          credentialId: "manteca-test",
          hashes: [],
          payload: { type: "offramp", address: account, at: 3, expireAt: 2, claim: "holder", status: older },
        },
        {
          id: ids[1],
          credentialId: "manteca-test",
          hashes: [],
          payload: {
            type: "offramp",
            address: account,
            at: 2,
            expireAt: 2,
            ...(claimed && { claim: "holder" }),
            ...(flags.status === "CANCELLED" && flags),
          },
        },
        { id: ids[2], credentialId: "manteca-test", hashes: [], payload: { type: "offramp", address: account } },
      ]);
      vi.spyOn(segment, "track").mockReturnValue();

      await expect(deliver({ event: "USER_CRIPTO_STATUS_UPDATE", data: profile() })).resolves.toStrictEqual({
        code: "ok",
      });

      expect(manteca.convertFiat).toHaveBeenCalledExactlyOnceWith("user123", {
        ...last,
        synthetic: ids[last.synthetic],
      });
    });

    it("reports a fiat refund left to reclaim that manteca refuses when the user turns active", async () => {
      const id = `offramp-${randomUUID()}`;
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.id, id));
      });
      await database.insert(transactions).values({
        id,
        credentialId: "manteca-test",
        hashes: [],
        payload: {
          type: "offramp",
          address: "0x0000000000000000000000000000000000000001",
          at: 2,
          expireAt: 2,
          claim: "holder",
          status: "CANCELLED",
          reclaimable: { ARS: "100" },
        },
      });
      vi.spyOn(segment, "track").mockReturnValue();
      vi.mocked(manteca.convertFiat).mockResolvedValueOnce(false);

      await expect(deliver({ event: "USER_CRIPTO_STATUS_UPDATE", data: profile() })).resolves.toStrictEqual({
        code: "ok",
      });

      await expect(
        database.query.transactions.findFirst({ columns: { payload: true }, where: eq(transactions.id, id) }),
      ).resolves.toMatchObject({ payload: { reclaimable: { ARS: "100" }, reclaimed: false } });
      expect(
        vi.mocked(captureEvent).mock.calls.map(([event]) => [event.message, event.level, event.contexts?.reclaim]),
      ).toStrictEqual([["MantecaOfframpReclaimRefused", "error", { offramps: [id], fiat: { ARS: "100" } }]]);
      expect(sendPushNotificationMock).toHaveBeenLastCalledWith({
        userId: account,
        headings: t("Withdraw canceled"),
        contents: t("Contact support to recover your funds."),
        idempotencyKey: v5(`https://exact.ly/offramp/${id}/reclaim`, v5.URL),
      });
      expect(sendPushNotificationMock).toHaveBeenCalledTimes(2);
    });

    it("reclaims an older cancelled offramp before a newer settled one", async () => {
      const base = `offramp-${randomUUID()}`;
      const ids = [`${base}-0`, `${base}-1`] as const;
      onTestFinished(async () => {
        await database.delete(transactions).where(inArray(transactions.id, ids));
      });
      await database.insert(transactions).values([
        {
          id: ids[0],
          credentialId: "manteca-test",
          hashes: [],
          payload: {
            type: "offramp",
            address: account,
            at: 1,
            expireAt: 1,
            claim: "holder",
            status: "CANCELLED",
            reclaimable: { ARS: "100" },
          },
        },
        {
          id: ids[1],
          credentialId: "manteca-test",
          hashes: [],
          payload: { type: "offramp", address: account, at: 2, expireAt: 2, claim: "holder", status: "CANCELLED" },
        },
      ]);
      vi.spyOn(segment, "track").mockReturnValue();

      await expect(deliver({ event: "USER_CRIPTO_STATUS_UPDATE", data: profile() })).resolves.toStrictEqual({
        code: "ok",
      });

      expect(manteca.convertFiat).toHaveBeenCalledExactlyOnceWith("user123", {
        claimed: true,
        reclaimable: { ARS: "100" },
        settled: true,
        synthetic: ids[0],
      });
    });

    it("fails the delivery when the conversion fails as the crypto platform becomes active", async () => {
      vi.spyOn(segment, "track").mockReturnValue();
      vi.spyOn(manteca, "convertFiat").mockRejectedValue(new Error("convert"));
      const payload = { event: "USER_CRIPTO_STATUS_UPDATE", data: profile() };

      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(500);
      expect(manteca.convertFiat).toHaveBeenCalledExactlyOnceWith("user123", null);
      expect(segment.track).toHaveBeenCalledExactlyOnceWith(tracked);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith(notification);
    });

    it("tracks an active brazilian without notifying until the pix account is active", async () => {
      vi.spyOn(segment, "track").mockReturnValue();

      await expect(deliver({ event: "USER_CRIPTO_STATUS_UPDATE", data: profile(brazilian) })).resolves.toStrictEqual({
        code: "ok",
      });

      expect(segment.track).toHaveBeenCalledExactlyOnceWith(tracked);
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("tracks without notifying when the exchange has no onramp currencies", async () => {
      vi.spyOn(segment, "track").mockReturnValue();

      await expect(
        deliver({ event: "USER_CRIPTO_STATUS_UPDATE", data: profile({ exchange: "CHILE" }) }),
      ).resolves.toStrictEqual({ code: "ok" });

      expect(segment.track).toHaveBeenCalledExactlyOnceWith(tracked);
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("tracks and notifies when a legacy update completes identity validation for an active user", async () => {
      vi.spyOn(segment, "track").mockReturnValue();

      await expect(
        deliver({
          event: "USER_ONBOARDING_UPDATE",
          data: { updatedTasks: ["IDENTITY_VALIDATION"], user: profile({ platformStatus: undefined }) },
        }),
      ).resolves.toStrictEqual({ code: "ok" });

      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      expect(segment.track).toHaveBeenCalledExactlyOnceWith(tracked);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith(notification);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("keys the legacy and crypto activation events of a user alike", async () => {
      vi.spyOn(segment, "track").mockReturnValue();

      await deliver({ event: "USER_CRIPTO_STATUS_UPDATE", data: profile() });
      await deliver({
        event: "USER_ONBOARDING_UPDATE",
        data: { updatedTasks: ["IDENTITY_VALIDATION"], user: profile() },
      });

      expect(vi.mocked(segment.track).mock.calls).toStrictEqual([[tracked], [tracked]]);
      expect(sendPushNotificationMock.mock.calls).toStrictEqual([[notification], [notification]]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("activates with only the fields it reads", async () => {
      vi.spyOn(segment, "track").mockReturnValue();
      const data = {
        id: "user123",
        externalId: userExternalId,
        exchange: "ARGENTINA",
        status: "ACTIVE",
        platformStatus: { CRIPTO: "ACTIVE" }, // cspell:ignore CRIPTO
      };

      await expect(deliver({ event: "USER_CRIPTO_STATUS_UPDATE", data })).resolves.toStrictEqual({ code: "ok" });

      expect(segment.track).toHaveBeenCalledExactlyOnceWith(tracked);
      expect(sendPushNotificationMock).toHaveBeenCalledOnce();
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each(["id", "exchange", "status"])("rejects an activation without %s", async (key) => {
      const findFirst = vi.spyOn(database.query.credentials, "findFirst");
      vi.spyOn(segment, "track").mockReturnValue();

      await expect(
        deliver({ event: "USER_CRIPTO_STATUS_UPDATE", data: profile({ [key]: undefined }) }),
      ).resolves.toStrictEqual({ code: "bad manteca" });

      expect(captureRejection).toHaveBeenCalledExactlyOnceWith(
        new Error("bad manteca"),
        expect.objectContaining({ fingerprint: ["{{ default }}", "bad manteca"] }),
      );
      expect(captureException).not.toHaveBeenCalled();
      expect(findFirst).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
    });

    it("reports an activation without external id as an invalid account address", async () => {
      const findFirst = vi.spyOn(database.query.credentials, "findFirst");
      vi.spyOn(segment, "track").mockReturnValue();

      await expect(
        deliver({ event: "USER_CRIPTO_STATUS_UPDATE", data: profile({ externalId: undefined }) }),
      ).resolves.toStrictEqual({ code: "invalid account address" });

      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("invalid account address"), {
        level: "error",
        contexts: {
          details: {
            event: "USER_CRIPTO_STATUS_UPDATE",
            id: "user123",
            exchange: "ARGENTINA",
            status: "ACTIVE",
            platformStatus: { CRIPTO: "ACTIVE" }, // cspell:ignore CRIPTO
            userExternalId: undefined,
          },
        },
      });
      expect(findFirst).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
    });

    it.each(["ONBOARDING", "INACTIVE"])("does not track or notify a user in %s", async (status) => {
      vi.spyOn(segment, "track").mockReturnValue();

      await expect(deliver({ event: "USER_CRIPTO_STATUS_UPDATE", data: profile({ status }) })).resolves.toStrictEqual({
        code: "ok",
      });

      expect(segment.track).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("captures activation notification errors", async () => {
      const error = new Error("push failed");
      vi.spyOn(segment, "track").mockReturnValue();
      sendPushNotificationMock.mockRejectedValueOnce(error);

      await expect(deliver({ event: "USER_CRIPTO_STATUS_UPDATE", data: profile() })).resolves.toStrictEqual({
        code: "ok",
      });
      await vi.waitUntil(() => vi.mocked(captureException).mock.calls.some(([captured]) => captured === error));

      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
    });

    it("reports an onboarding update for an account without a credential", async () => {
      vi.spyOn(segment, "track").mockReturnValue();
      const missing = "0x9999999999999999999999999999999999999999";

      await expect(
        deliver({
          event: "USER_ONBOARDING_UPDATE",
          data: { updatedTasks: ["IDENTITY_VALIDATION"], user: profile({ externalId: missing.slice(2) }) },
        }),
      ).resolves.toStrictEqual({ code: "credential not found" });

      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: missing });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("credential not found"), {
        level: "error",
        contexts: { details: { account: missing } },
      });
      expect(segment.track).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
    });

    it("rejects an onboarding update with an unexpected shape", async () => {
      const findFirst = vi.spyOn(database.query.credentials, "findFirst");
      vi.spyOn(segment, "track").mockReturnValue();

      await expect(deliver({ event: "USER_ONBOARDING_UPDATE", data: "update" })).resolves.toMatchObject({
        code: "bad manteca",
      });

      expect(captureRejection).toHaveBeenCalledExactlyOnceWith(
        new Error("bad manteca"),
        expect.objectContaining({ fingerprint: ["{{ default }}", "bad manteca"] }),
      );
      expect(findFirst).not.toHaveBeenCalled();
      expect(setUser).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
    });

    it.each([
      ["an inactive user", ["IDENTITY_VALIDATION"], { status: "INACTIVE" }, []],
      ["an unrelated task update", ["FEP_DOCUMENTATION_VALIDATION"], {}, [["user123", null]]],
      [
        "an identity validation in progress",
        ["IDENTITY_VALIDATION"],
        { onboarding: { IDENTITY_VALIDATION: { required: true, status: "IN_PROGRESS" } } },
        [["user123", null]],
      ],
      ["a missing identity validation", ["IDENTITY_VALIDATION"], { onboarding: {} }, [["user123", null]]],
      ["an onboarding crypto platform", ["IDENTITY_VALIDATION"], { platformStatus: { CRIPTO: "ONBOARDING" } }, []], // cspell:ignore CRIPTO
    ])("ignores a legacy onboarding update with %s", async (_, updatedTasks, overrides, conversions) => {
      vi.spyOn(segment, "track").mockReturnValue();

      await expect(
        deliver({ event: "USER_ONBOARDING_UPDATE", data: { updatedTasks, user: profile(overrides) } }),
      ).resolves.toStrictEqual({ code: "ok" });

      expect(vi.mocked(manteca.convertFiat).mock.calls).toStrictEqual(conversions);
      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      expect(captureException).not.toHaveBeenCalled();
      expect(segment.track).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
    });

    it.each([
      ["an expired task", { onboarding: { IDENTITY_VALIDATION: { required: true, status: "EXPIRED" } } }],
      [
        "a task without the required flag",
        { onboarding: { BASIC_PERSONAL_DATA_DEFINITION_VA: { status: "COMPLETED" } } },
      ],
    ])("accepts an active user with %s", async (_, overrides) => {
      vi.spyOn(segment, "track").mockReturnValue();

      await expect(deliver({ event: "USER_CRIPTO_STATUS_UPDATE", data: profile(overrides) })).resolves.toStrictEqual({
        code: "ok",
      });

      expect(segment.track).toHaveBeenCalledExactlyOnceWith(tracked);
      expect(sendPushNotificationMock).toHaveBeenCalledOnce();
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["an onboarding crypto platform", { CRIPTO: "ONBOARDING", WALLET: "ACTIVE" }, undefined], // cspell:ignore CRIPTO
      ["an unknown crypto platform status", { CRIPTO: "REVIEWING", WALLET: "ACTIVE" }, "REVIEWING"], // cspell:ignore CRIPTO
      ["no crypto platform status", { WALLET: "ACTIVE" }, ""],
      ["no platform status", undefined, ""],
    ])("does not track or notify an active user with %s", async (_, platformStatus, unknown) => {
      vi.spyOn(segment, "track").mockReturnValue();

      await expect(
        deliver({ event: "USER_CRIPTO_STATUS_UPDATE", data: profile({ platformStatus }) }),
      ).resolves.toStrictEqual({ code: "ok" });

      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      expect(segment.track).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(vi.mocked(captureException).mock.calls).toStrictEqual(
        unknown === undefined
          ? []
          : [
              [
                new Error("unknown manteca value"),
                {
                  level: "warning",
                  fingerprint: ["{{ default }}", "crypto platform", unknown],
                  contexts: { manteca: { field: "crypto platform", value: unknown } },
                },
              ],
            ],
      );
    });

    it.each([
      ["user", "USER_CRIPTO_STATUS_UPDATE", { status: "REVIEWING" }, 0],
      ["user", "USER_ONBOARDING_UPDATE", { status: "REVIEWING" }, 0],
      ["exchange", "USER_CRIPTO_STATUS_UPDATE", { exchange: "REVIEWING" }, 1],
      ["exchange", "USER_ONBOARDING_UPDATE", { exchange: "REVIEWING" }, 1],
    ])("warns once about an unknown %s on %s after identifying it", async (field, event, overrides, trackedCount) => {
      vi.spyOn(segment, "track").mockReturnValue();

      await expect(
        deliver(
          event === "USER_ONBOARDING_UPDATE"
            ? { event, data: { updatedTasks: ["IDENTITY_VALIDATION"], user: profile(overrides) } }
            : { event, data: profile(overrides) },
        ),
      ).resolves.toStrictEqual({ code: "ok" });

      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("unknown manteca value"), {
        level: "warning",
        fingerprint: ["{{ default }}", field, "REVIEWING"],
        contexts: { manteca: { field, value: "REVIEWING" } },
      });
      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      expect(vi.mocked(setUser).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(captureException).mock.invocationCallOrder[0] ?? 0,
      );
      expect(vi.mocked(segment.track).mock.calls).toStrictEqual(trackedCount ? [[tracked]] : []);
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
    });
  });

  describe("when the wallet of a user is updated", () => {
    const brazilian = { exchange: "BRAZIL", platformStatus: { CRIPTO: "ACTIVE", WALLET: "ACTIVE" } }; // cspell:ignore CRIPTO

    it("assigns the pix account of an active brazilian", async () => {
      const events = await listen(account);
      const assign = vi
        .spyOn(manteca, "assignVirtualAccount")
        .mockResolvedValue({ externalId: `${userExternalId}-BRL`, status: "PENDING" });

      await expect(deliver({ event: "USER_WALLET_STATUS_UPDATE", data: profile(brazilian) })).resolves.toStrictEqual({
        code: "ok",
      });

      expect(assign).toHaveBeenCalledExactlyOnceWith(account, "BRL");
      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(events.mock.calls).toStrictEqual([["ramp"], ["ramp"]]));
    });

    it("notifies when the assigned pix account is already active", async () => {
      vi.spyOn(manteca, "assignVirtualAccount").mockResolvedValue({
        externalId: `${userExternalId}-BRL`,
        status: "ACTIVE",
      });

      await expect(deliver({ event: "USER_WALLET_STATUS_UPDATE", data: profile(brazilian) })).resolves.toStrictEqual({
        code: "ok",
      });

      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Fiat onramp activated"),
        contents: t("Your fiat onramp account has been activated"),
        idempotencyKey: v5(`https://exact.ly/manteca-account/${userExternalId}-BRL/active`, v5.URL),
      });
    });

    it("skips the pix account while virtual accounts are not enabled", async () => {
      const assign = vi.spyOn(manteca, "assignVirtualAccount").mockResolvedValue(false);

      await expect(deliver({ event: "USER_WALLET_STATUS_UPDATE", data: profile(brazilian) })).resolves.toStrictEqual({
        code: "ok",
      });

      expect(assign).toHaveBeenCalledExactlyOnceWith(account, "BRL");
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("reads the user status when the wallet platform is missing", async () => {
      const assign = vi.spyOn(manteca, "assignVirtualAccount").mockResolvedValue({ status: "PENDING" });

      await expect(
        deliver({ event: "USER_WALLET_STATUS_UPDATE", data: profile({ ...brazilian, platformStatus: undefined }) }),
      ).resolves.toStrictEqual({ code: "ok" });

      expect(assign).toHaveBeenCalledExactlyOnceWith(account, "BRL");
    });

    it.each([
      ["a wallet in onboarding", { platformStatus: { CRIPTO: "ACTIVE", WALLET: "ONBOARDING" } }], // cspell:ignore CRIPTO
      ["an exchange without pix accounts", { exchange: "ARGENTINA" }],
    ])("assigns nothing for %s", async (_, overrides) => {
      const assign = vi.spyOn(manteca, "assignVirtualAccount");

      await expect(
        deliver({ event: "USER_WALLET_STATUS_UPDATE", data: profile({ ...brazilian, ...overrides }) }),
      ).resolves.toStrictEqual({
        code: "ok",
      });

      expect(assign).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("warns and assigns nothing for an unknown exchange", async () => {
      const assign = vi.spyOn(manteca, "assignVirtualAccount");

      await expect(
        deliver({ event: "USER_WALLET_STATUS_UPDATE", data: profile({ ...brazilian, exchange: "URUGUAY" }) }),
      ).resolves.toStrictEqual({ code: "ok" });

      expect(assign).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("unknown manteca value"), {
        level: "warning",
        fingerprint: ["{{ default }}", "exchange", "URUGUAY"],
        contexts: { manteca: { field: "exchange", value: "URUGUAY" } },
      });
    });

    it("reports an owner conflict without retrying", async () => {
      const error = new Error("owner conflict");
      vi.spyOn(manteca, "assignVirtualAccount").mockRejectedValue(error);

      await expect(deliver({ event: "USER_WALLET_STATUS_UPDATE", data: profile(brazilian) })).resolves.toStrictEqual({
        code: "ok",
      });

      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        level: "error",
        contexts: { details: { currency: "BRL" } },
      });
    });

    it("fails the delivery when the wallet is not active for manteca yet", async () => {
      vi.spyOn(manteca, "assignVirtualAccount").mockRejectedValue(new Error("wallet not active"));
      const payload = { event: "USER_WALLET_STATUS_UPDATE", data: profile(brazilian) };

      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(500);
    });

    it("reports a wallet update without external id as an invalid account address", async () => {
      const assign = vi.spyOn(manteca, "assignVirtualAccount");

      await expect(
        deliver({ event: "USER_WALLET_STATUS_UPDATE", data: profile({ ...brazilian, externalId: undefined }) }),
      ).resolves.toStrictEqual({ code: "invalid account address" });

      expect(assign).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("invalid account address"), {
        level: "error",
        contexts: {
          details: {
            event: "USER_WALLET_STATUS_UPDATE",
            id: "user123",
            exchange: "BRAZIL",
            status: "ACTIVE",
            platformStatus: { WALLET: "ACTIVE" },
            userExternalId: undefined,
          },
        },
      });
    });
  });

  describe("when a virtual account status is updated", () => {
    const externalId = `${userExternalId}-BRL`;
    const update = (overrides: object = {}) => ({
      event: "VIRTUAL_ACCOUNT_STATUS_UPDATE",
      data: { address: "a1b2", alias: "EXA.USER.BRL", platform: "WALLET", status: "ACTIVE", externalId, ...overrides },
    });

    it("notifies the owner when the pix account is active", async () => {
      const events = await listen(account);

      await expect(deliver(update())).resolves.toStrictEqual({ code: "ok" });

      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Fiat onramp activated"),
        contents: t("Your fiat onramp account has been activated"),
        idempotencyKey: v5(`https://exact.ly/manteca-account/${externalId}/active`, v5.URL),
      });
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith("ramp"));
    });

    it("captures activation notification errors", async () => {
      const error = new Error("push failed");
      sendPushNotificationMock.mockRejectedValueOnce(error);

      await expect(deliver(update())).resolves.toStrictEqual({ code: "ok" });
      await vi.waitUntil(() => vi.mocked(captureException).mock.calls.some(([captured]) => captured === error));

      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
    });

    it("waits while the pix account is pending", async () => {
      await expect(deliver(update({ status: "PENDING" }))).resolves.toStrictEqual({ code: "ok" });

      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each(["FAILED", "INACTIVE"])("reports a %s pix account", async (status) => {
      vi.mocked(captureEvent).mockReturnValueOnce("event");

      await expect(deliver(update({ status }))).resolves.toStrictEqual({ code: "ok" });

      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
        message: "MantecaVirtualAccountUnavailable",
        level: "error",
        tags: { status },
        contexts: { details: { currency: "BRL" } },
      });
    });

    it("warns on an unknown status", async () => {
      await expect(deliver(update({ status: "BLOCKED" }))).resolves.toStrictEqual({ code: "ok" });

      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("unknown manteca value"), {
        level: "warning",
        fingerprint: ["{{ default }}", "virtual account", "BLOCKED"],
        contexts: { manteca: { field: "virtual account", value: "BLOCKED" } },
      });
    });

    it("ignores an account without external id", async () => {
      await expect(deliver(update({ externalId: null }))).resolves.toStrictEqual({ code: "ok" });

      expect(setUser).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["an external id that is no account", { externalId: "va5-probe-brl" }],
      ["a currency without pix accounts", { externalId: `${userExternalId}-ARS` }],
    ])("warns on an account with %s", async (_, overrides) => {
      const { data } = update(overrides);

      await expect(deliver(update(overrides))).resolves.toStrictEqual({ code: "unknown virtual account" });

      expect(setUser).not.toHaveBeenCalled();
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("unknown virtual account"), {
        level: "warning",
        contexts: { details: { externalId: data.externalId, status: "ACTIVE" } },
      });
    });
  });

  describe("ramp trace", () => {
    it("traces every webhook of a ramp in one trace", async () => {
      const spans: ReturnType<typeof spanToJSON>[] = [];
      const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
      onTestFinished(() => off?.());
      const payloads = [
        { event: "SYNTHETIC_STATUS_UPDATE", data: { ...offrampSynthetic, status: "ACTIVE", userExternalId } },
        {
          event: "ORDER_STATUS_UPDATE",
          data: {
            id: "order123",
            against: "ARS",
            asset: "USDC",
            assetAmount: "1",
            effectivePrice: "1400",
            exchange: "ARGENTINA",
            externalId: "offramp-123",
            side: "SELL",
            status: "COMPLETED",
            userExternalId,
            userNumberId: "456",
          },
        },
        {
          event: "WITHDRAW_STATUS_UPDATE",
          data: { ...fiatWithdraw, externalId: "offramp-123", status: "EXECUTED", userExternalId },
        },
        {
          event: "WITHDRAW_STATUS_UPDATE",
          data: { ...fiatWithdraw, id: "withdraw-123", externalId: undefined, status: "PENDING", userExternalId },
        },
      ];

      const responses = await Promise.all(
        payloads.map((payload) =>
          appClient.index.$post({
            header: { "md-webhook-signature": createSignature(payload) },
            json: payload as never,
          }),
        ),
      );

      expect(responses.map(({ status }) => status)).toStrictEqual([200, 200, 200, 200]);
      expect(
        spans
          .filter(({ op }) => op?.startsWith("manteca."))
          .map(({ data, description, op, status, trace_id: trace }) => ({
            description,
            op,
            status,
            trace,
            ramp: data["ramp.id"],
          }))
          .toSorted((a, b) => (a.op ?? "").localeCompare(b.op ?? "")),
      ).toStrictEqual(
        [
          ["order.completed", "offramp-123"],
          ["synthetic.active", "offramp-123"],
          ["withdraw.executed", "offramp-123"],
          ["withdraw.pending", "withdraw-123"],
        ].map(([op, ramp = ""]) => ({
          description: `manteca.${op}`,
          op: `manteca.${op}`,
          status: "ok",
          trace: keccak256(toBytes(ramp)).slice(2, 34),
          ramp,
        })),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it("traces a deposit by its id", async () => {
      const spans: ReturnType<typeof spanToJSON>[] = [];
      const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
      onTestFinished(() => off?.());
      const payload = {
        event: "DEPOSIT_DETECTED",
        data: {
          id: "deposit456",
          asset: "USDC",
          amount: "100",
          userExternalId,
          userNumberId: "456",
          userLegalId: "12345678",
          network: "OPTIMISM",
        },
      };

      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(
        spans
          .filter(({ op }) => op?.startsWith("manteca."))
          .map(({ data, description, op, status, trace_id: trace }) => ({
            description,
            op,
            status,
            trace,
            ramp: data["ramp.id"],
          })),
      ).toStrictEqual([
        {
          description: "manteca.deposit.detected",
          op: "manteca.deposit.detected",
          status: "ok",
          trace: keccak256(toBytes("deposit456")).slice(2, 34),
          ramp: "deposit456",
        },
      ]);
    });

    it("leaves payments to the trace of their lock code", async () => {
      const spans: ReturnType<typeof spanToJSON>[] = [];
      const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
      onTestFinished(() => off?.());
      const payload = {
        event: "WITHDRAW_STATUS_UPDATE",
        data: { ...fiatWithdraw, externalId: `refund-${userOpHash}`, status: "EXECUTED", userExternalId },
      };

      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(spans.filter(({ op }) => op?.startsWith("manteca."))).toStrictEqual([]);
    });

    it("skips the ramp trace without a sentry client", async () => {
      const spans: ReturnType<typeof spanToJSON>[] = [];
      const off = getClient()?.on("spanEnd", (span) => spans.push(spanToJSON(span)));
      onTestFinished(() => off?.());
      vi.mocked(getClient).mockReturnValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined -- typed mock
      const payload = {
        event: "WITHDRAW_STATUS_UPDATE",
        data: { ...fiatWithdraw, externalId: "offramp-123", status: "EXECUTED", userExternalId },
      };

      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(spans.filter(({ op }) => op?.startsWith("manteca."))).toStrictEqual([]);
    });
  });
});

vi.mock("@sentry/core", { spy: true });

const fiatWithdraw = {
  amount: "697.28",
  asset: "ARS",
  creationTime: "2026-12-03T10:28:52.246-03:00",
  destination: "1111111111111111111111",
  externalId: "ramp-123",
  filledAmount: "0.00",
  id: "withdraw456",
  legalEntity: "CRYPTO_ARG",
  network: "BANK_TRANSFER",
  networkId: "network123",
  numberId: "789",
  status: "CANCELLED",
  statusMessage: "C4: Account number is inactive or disabled",
  updatedAt: "2026-12-03T10:28:54.583-03:00",
  userId: "user123",
  userLegalId: "20999999999",
  userNumberId: "456",
};

const cancelledWithdraw = {
  id: "withdraw123",
  asset: "USDC",
  amount: "100",
  status: "CANCELLED",
  userNumberId: "456",
  destination: padHex("0x1", { size: 20 }),
};

const onrampSweep = { amount: "100", cap: true, externalId: "onramp-order123" };

const offrampOrder = {
  id: "order123",
  against: "ARS",
  asset: "USDC",
  assetAmount: "1.00000000",
  effectivePrice: "697.28",
  exchange: "ARGENTINA",
  externalId: "offramp-123",
  side: "SELL",
  status: "COMPLETED",
  userNumberId: "456",
};

const converting = {
  id: "synthetic456",
  numberId: "2401",
  externalId: "transfer-64c3d4e5f6a7b8c9d0e1f2a3",
  status: "ACTIVE" as const,
  type: "RAMP_OPERATION",
};

const quoted = {
  type: "offramp",
  currency: "ARS",
  usdc: "2",
  to: "2850590940090418135201",
  holder: { name: "PEREZ JUAN CARLOS", legalId: "20*******89" },
  price: "1021.04",
  priceCode: "3dfd130e-039a-4ce7-892e-e9a3a67bfb23",
  priceExpireAt: "2026-12-22T16:30:40.537-03:00",
  assets: "2000000",
  chainId: chain.id,
};

const offrampSynthetic = {
  id: "synthetic123",
  externalId: "offramp-123",
  status: "CANCELLED",
  type: "RAMP_OPERATION",
  currentStage: 5,
  stages: {
    "1": {
      stageType: "DEPOSIT",
      legalEntity: "CRYPTO_ARG",
      asset: "USDC",
      thresholdAmount: "1.00000000",
      depositIds: ["6b116e825a21fdb97b14badf"],
    },
    "2": {
      stageType: "ORDER",
      legalEntity: "CRYPTO_ARG",
      side: "SELL",
      asset: "USDC",
      against: "ARS",
      assetAmount: "1.00000000",
    },
    "3": { stageType: "WITHDRAW", destination: { address: "1111111111111111111111", network: "BANK_TRANSFER" } },
    "4": {
      stageType: "REFUND",
      assetToRefund: "USDC",
      amountToRefund: "1.00000000",
      internalRefund: true,
    },
    "5": { stageType: "ORDER_REVERSAL" },
  },
};

const expectSilence = () => expect(captureException).not.toHaveBeenCalled();

const absent = padHex("0x4e7d", { size: 32 });

const absentQuery = { method: "eth_getUserOperationReceipt", params: [absent] };

const [fixture] = await publicClient.getContractEvents({
  address: entryPoint06Address,
  abi: entryPoint06Abi,
  eventName: "UserOperationEvent",
  strict: true,
  args: {
    sender: deriveAddress(exaAccountFactoryAddress, { x: padHex(privateKeyToAddress(padHex("0xabc"))), y: zeroHash }),
  },
  fromBlock: 0n,
});
if (!fixture) throw new Error("missing fixture operation");
const { userOpHash } = fixture.args;

const receiptQuery = { method: "eth_getUserOperationReceipt", params: [userOpHash] };

const merchantWithdraw = {
  amount: "5800.00",
  asset: "ARS",
  externalId: userOpHash,
  id: "6b142acd2b7fa66fd89303bd",
  status: "CANCELLED",
};

const companyOrder = {
  id: "6b142acd2b7fa66fd89303c1",
  against: "ARS",
  asset: "USDC",
  assetAmount: "8.32000000",
  effectivePrice: "697.12",
  exchange: "ARGENTINA",
  externalId: userOpHash,
  side: "SELL",
  status: "COMPLETED",
  userExternalId: "Exactly-argentina",
  userNumberId: "100114168",
};

async function deliver(payload: object) {
  const response = await appClient.index.$post({
    header: { "md-webhook-signature": createSignature(payload) },
    json: payload as never,
  });
  expect(response.status).toBe(200);
  return response.json();
}

function operation(sender: string) {
  return {
    userOpHash,
    entryPoint: entryPoint06Address,
    sender,
    nonce: "0x0",
    paymaster: zeroAddress,
    actualGasCost: "0x0",
    actualGasUsed: "0x0",
    success: true,
    reason: "",
    logs: [],
  };
}

const refundedSynthetic = {
  creationTime: "2026-11-11T14:15:32.965-03:00",
  currentStage: 4,
  details: {
    againstAmountOperated: "4128.09",
    assetAmountOperated: "5.92562980",
    merchant: { category: "UNKNOWN", categoryCode: "0000", legalId: "20608344401", name: "Jorge hanne" }, // cspell:ignore hanne
    nationalId: "fake-nationalId-100069655",
    paymentAgainst: "USDC",
    paymentAgainstAmount: "5.92562980",
    paymentAsset: "ARS",
    paymentAssetAmount: "4128.09",
    paymentEffectivePrice: "696.64999997",
    paymentPrice: "696.65000000",
    priceExpireAt: "2026-11-11T14:20:32.749-03:00",
    qrType: "QR3",
    refundedByRecipient: true,
    sender: { exchange: "ARGENTINA", legalId: "30123456", name: "Juan", surname: "Perez" },
  },
  externalId: "exa-sandbox-mwcdqru6-qr3-refund", // cspell:ignore mwcdqru6
  id: "6af4a2b4f66675b8af775fbe",
  numberId: "70516",
  platform: "CRIPTO", // cspell:ignore CRIPTO
  stages: {
    "1": {
      against: "ARS",
      asset: "USDC",
      assetAmount: "5.92562980",
      disallowDebt: false,
      legalEntity: "WALLET_ARG",
      orderId: "6af4a2b5f66675b8af775fc4",
      price: "696.65",
      side: "SELL",
      stageType: "ORDER",
      type: "MARKET",
    },
    "2": {
      amount: "4128.09",
      asset: "ARS",
      destination: {
        address: "ARS-.-4128.09-.-Jorge hanne-.-ARG-.-20608344401-.-qr3refund-.-PLUSBILLETERA", // cspell:ignore PLUSBILLETERA
        network: "QR3",
      },
      legalEntity: "WALLET_ARG",
      stageType: "WITHDRAW",
      withdrawId: "6af4a2b5f66675b8af775fd8",
    },
    "3": {
      amount: "4128.09",
      amountToRefund: "5.92562980",
      asset: "ARS",
      assetToRefund: "USDC",
      fullyRefunded: true,
      internalRefund: false,
      legalEntity: "WALLET_ARG",
      networkId: "e49507ed-33f0-4189-a67c-f232f446d33f",
      partial: false,
      paymentRefundedAmount: "4128.09",
      paymentTotalRefundedAmount: "4128.09",
      refundId: "AAA:e49507ed-33f0-4189-a67c-f232f446d33f:4128.09",
      refundReason: "User initiated refund",
      refundedAt: "2026-11-11T14:16:04.288-03:00",
      stageType: "REFUND",
      totalAmount: "4128.09",
      totalAmountToRefund: "5.92562980",
    },
    "4": { orderId: "6af4a2b5f66675b8af775fc4", stageType: "ORDER_REVERSAL" },
  },
  status: "WAITING",
  type: "QR3_PAYMENT",
  updatedAt: "2026-11-11T14:16:04.383-03:00",
  userExternalId: "Exactly-argentina",
  userId: "6adff39f0ee31861fc20cdaf",
  userNumberId: "100114168",
};

function interceptJobRead(id: string, intercept: (read: () => Promise<unknown>) => Promise<unknown>) {
  let pending = true;
  const sendCommand = Object.getOwnPropertyDescriptor(Redis.prototype, "sendCommand")?.value as Redis["sendCommand"];
  vi.spyOn(Redis.prototype, "sendCommand").mockImplementation(function (this: Redis, command, stream) {
    if (!pending || command.name !== "hgetall" || !String(command.args[0]).endsWith(`:${id}`)) {
      return sendCommand.call(this, command, stream);
    }
    pending = false;
    intercept(() => {
      sendCommand.call(this, command, stream);
      return command.promise as Promise<unknown>;
    }).catch((error: unknown) => command.reject(error as Error));
    return command.promise;
  });
}

function messageId(path: string) {
  return v5(`https://exact.ly/${path}`, v5.URL);
}

function unknownStatus(status: unknown, fingerprint: string) {
  return [
    new Error("unknown synthetic status"),
    {
      level: "error",
      fingerprint: ["manteca-unknown-synthetic-status", fingerprint],
      contexts: { synthetic: { status } },
    },
  ];
}

async function post(payload: object, status = 200) {
  const response = await appClient.index.$post({
    header: { "md-webhook-signature": createSignature(payload) },
    json: payload as never,
  });
  expect(response.status).toBe(status);
  if (status === 200) await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
  return response;
}
function transition(externalId: string, status: string, code?: number) {
  return post({ event: "SYNTHETIC_STATUS_UPDATE", data: { ...refundedSynthetic, externalId, status } }, code);
}
function reimburse(externalId: string, status: string, code?: number) {
  return post(
    {
      event: "WITHDRAW_STATUS_UPDATE",
      data: { id: "withdraw", externalId: `refund-${externalId}`, asset: "USDC", amount: "1.0", status },
    },
    code,
  );
}

function refundPayment(paymentExternalId: string, refundedAt: string, code?: number) {
  return post(
    {
      event: "PAYMENT_REFUND",
      data: {
        amount: "4128.09",
        asset: "ARS",
        partial: false,
        paymentExternalId,
        paymentNumberId: "1",
        refundReason: "Refund",
        refundedAt,
        userId: "user",
        userNumberId: "1",
      },
    },
    code,
  );
}

async function seed(id: Hex) {
  const { request } = publicClient;
  vi.spyOn(publicClient, "request").mockImplementation(((query: { method: string; params?: unknown }, options) =>
    query.method === "eth_getUserOperationReceipt" &&
    Array.isArray(query.params) &&
    String(query.params[0]).toLowerCase() === id
      ? Promise.resolve(null)
      : request(query as never, options)) as typeof request);
  await database
    .insert(transactions)
    .values({ id, credentialId: "manteca-test", hashes: [id], payload: { type: "pay", bodies: [] } });
}

const read = (id: Hex) => database.query.transactions.findFirst({ where: eq(transactions.id, id) });

function updated(externalId: string, status: string) {
  const { id, type } = refundedSynthetic;
  return [
    { message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details: { id, externalId, status, type } } },
  ];
}

const createdAt = "2026-12-07T12:00:00.000Z";
const appended = (bodies: object[]) => bodies.map((body) => ({ ...body, createdAt }));
