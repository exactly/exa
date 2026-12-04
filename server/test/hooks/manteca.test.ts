import "../mocks/manteca";
import sendPushNotificationMock from "../mocks/onesignal";
import sardineCustomer from "../mocks/sardine";
import * as segment from "../mocks/segment";
import "../mocks/sentry";

import { captureEvent, captureException, setUser } from "@sentry/core";
import { captureException as captureRejection } from "@sentry/node";
import { testClient } from "hono/testing";
import { createHmac } from "node:crypto";
import { v5 } from "uuid";
import { hexToBytes, padHex, zeroAddress, zeroHash } from "viem";
import { entryPoint06Address } from "viem/account-abstraction";
import { privateKeyToAddress } from "viem/accounts";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import deriveAddress from "@exactly/common/deriveAddress";
import { exaAccountFactoryAddress } from "@exactly/common/generated/chain";

import database, { credentials } from "../../database";
import createMantecaHook from "../../hooks/manteca";
import t, { f } from "../../i18n";
import createOnesignal from "../../utils/onesignal";
import publicClient from "../../utils/publicClient";
import createManteca from "../../utils/ramps/manteca";
import createSardine from "../../utils/sardine";
import createSegment from "../../utils/segment";

const provider = { key: "manteca", url: "https://manteca.test" };
const manteca = createManteca(provider.key, provider.url);
const mantecaHook = createMantecaHook({
  database,
  manteca,
  mantecaWebhookKey: "manteca",
  onesignal: createOnesignal("onesignal"),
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
    ["an unknown type", "USER_REVIEWED", { platform: "GENERAL" }],
    ["a known type of unexpected shape", "USER_BLOCKED", "GENERAL"],
  ])("captures a compliance notice of %s with its type and exchange", async (_, type, details) => {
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
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns ok for CLOSE_TO_OPERATION_LIMIT notice", async () => {
    vi.mocked(captureEvent).mockReturnValueOnce("event");
    const payload = {
      event: "COMPLIANCE_NOTICE",
      data: {
        type: "CLOSE_TO_OPERATION_LIMIT",
        exchange: "ARGENTINA",
        legalId: "12345678",
        message: "close to limit",
        payload: { limit: 1000, operatedAmount: 900, timeframe: "MONTHLY" },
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
      contexts: { details: { type: "CLOSE_TO_OPERATION_LIMIT", exchange: "ARGENTINA", ...payload.data.payload } },
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns ok for OPERATION_LIMIT_UPDATED notice", async () => {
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
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("returns ok for PAYMENT_REFUND", async () => {
    vi.spyOn(manteca, "withdrawBalance").mockResolvedValue();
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
    expect(manteca.withdrawBalance).not.toHaveBeenCalled();
    expect(setUser).not.toHaveBeenCalled();
  });

  it("finds the account of a payment refund by the user operation hash", async () => {
    const request = vi.spyOn(publicClient, "request").mockResolvedValueOnce(operation(account));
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
        message: "MantecaPaymentRefund",
        level: "error",
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        contexts: expect.objectContaining({
          details: {
            amount: "4128.09",
            amountToRefund: "5.92562980",
            asset: "ARS",
            assetToRefund: "USDC",
            partial: false,
            paymentExternalId: userOpHash,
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

  it("captures a payment refund when the account lookup fails", async () => {
    const error = new Error("bundler down");
    vi.spyOn(publicClient, "request").mockRejectedValueOnce(error);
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
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "warning" });
    expect(setUser).not.toHaveBeenCalled();
    expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: "MantecaPaymentRefund",
        level: "error",
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        contexts: expect.objectContaining({ details: payload.data }),
      }),
    );
  });

  it("does not look up a payment refund without external id", async () => {
    const request = vi.spyOn(publicClient, "request");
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
    expect(setUser).not.toHaveBeenCalled();
  });

  describe("when a synthetic status is updated", () => {
    it("finds the account of a payment by the user operation hash", async () => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue();
      vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();
      const request = vi.spyOn(publicClient, "request").mockResolvedValueOnce(operation(account));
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
      const request = vi.spyOn(publicClient, "request").mockResolvedValueOnce(null);
      const payload = {
        event: "SYNTHETIC_STATUS_UPDATE",
        data: { ...refundedSynthetic, externalId: userOpHash, status: "CANCELLED", currentStage: 5 },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(request).toHaveBeenCalledExactlyOnceWith(receiptQuery, { dedupe: true });
      expect(setUser).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(captureEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: "MantecaSyntheticStatusUpdate", level: "info" }),
      );
    });

    it("returns ok for a payment", async () => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue();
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

  describe("when a deposit is detected", () => {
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
      expect(manteca.convertBalanceToUsdc).toHaveBeenCalledWith("456", "ARS");
      expect(sendPushNotification).toHaveBeenCalledWith({
        userId: account,
        headings: t("Deposited funds"),
        contents: t("{{amount}} {{asset}} deposited", { amount: f("1000"), asset: "ARS" }),
        idempotencyKey: v5("https://exact.ly/manteca-deposit/deposit123", v5.URL),
      });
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
      expect(manteca.convertBalanceToUsdc).toHaveBeenCalledWith("456", "ARS");
    });

    it("handles completed order and withdraws balance", async () => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue();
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
      expect(manteca.withdrawBalance).toHaveBeenCalledWith("456", "USDC", account);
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

    it("withdraws a completed order with a null update time", async () => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue();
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
      expect(manteca.withdrawBalance).toHaveBeenCalledWith("456", "USDC", account);
      expect(sardineCustomer.mock.calls[0]?.[0].transaction).not.toHaveProperty("createdAtMillis");
      expect(captureException).not.toHaveBeenCalled();
    });

    it("captures sardine errors on completed orders", async () => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue();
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
      expect(manteca.withdrawBalance).toHaveBeenCalledWith("456", "USDC", account);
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
    it("handles cancelled withdrawal and retries", async () => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue();
      const payload = {
        event: "WITHDRAW_STATUS_UPDATE",
        data: {
          id: "withdraw123",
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
      expect(manteca.withdrawBalance).toHaveBeenCalledWith("456", "USDC", account);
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

    it("rejects a withdrawal of a user without destination", async () => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue();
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
      await expect(response.json()).resolves.toMatchObject({ code: "bad manteca" });
      expect(captureEvent).not.toHaveBeenCalled();
      expect(manteca.withdrawBalance).not.toHaveBeenCalled();
    });
  });

  describe("when a merchant withdrawal status is updated", () => {
    it("captures a withdrawal of the company as an error without retrying", async () => {
      vi.spyOn(manteca, "withdrawBalance").mockResolvedValue();
      const payload = {
        event: "WITHDRAW_STATUS_UPDATE",
        data: {
          amount: "4128.09",
          asset: "ARS",
          externalId: userOpHash,
          id: "6af4a2b5f66675b8af775fd8",
          status: "CANCELLED",
          userExternalId: "Exactly-argentina",
        },
      };
      const response = await appClient.index.$post({
        header: { "md-webhook-signature": createSignature(payload) },
        json: payload as never,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "invalid account address" });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("invalid account address"), {
        level: "error",
        contexts: {
          details: {
            event: "WITHDRAW_STATUS_UPDATE",
            id: "6af4a2b5f66675b8af775fd8",
            externalId: userOpHash,
            asset: "ARS",
            amount: "4128.09",
            status: "CANCELLED",
          },
        },
      });
      expect(manteca.withdrawBalance).not.toHaveBeenCalled();
    });

    it.each([
      ["with the account of its operation", operation(account), { id: account }],
      ["without an operation", null, undefined],
      ["when the operation lookup fails", new Error("bundler down"), undefined],
    ] as const)("reports a cancelled pay refund once %s", async (_, result, user) => {
      const request = vi.spyOn(publicClient, "request");
      if (result instanceof Error) request.mockRejectedValueOnce(result);
      else request.mockResolvedValueOnce(result);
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

    it.each(["PENDING", "EXECUTED"] as const)("doesn't report a %s pay refund", async (status) => {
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
      expect(captureEvent).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });
  });

  describe("when a user is updated", () => {
    const activation = v5("https://exact.ly/manteca-user/user123/active", v5.URL);
    const tracked = {
      messageId: activation,
      userId: account,
      event: "RampAccount",
      properties: { provider: "manteca", source: null },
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

    it("tracks and notifies when an argentine becomes active", async () => {
      vi.spyOn(segment, "track").mockReturnValue();

      await expect(post({ event: "USER_CRIPTO_STATUS_UPDATE", data: profile() })).resolves.toStrictEqual({
        code: "ok",
      });

      expect(segment.track).toHaveBeenCalledExactlyOnceWith(tracked);
      expect(sendPushNotificationMock).toHaveBeenCalledExactlyOnceWith({
        userId: account,
        headings: t("Fiat onramp activated"),
        contents: t("Your fiat onramp account has been activated"),
        idempotencyKey: activation,
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("tracks without notifying when a brazilian becomes active", async () => {
      vi.spyOn(segment, "track").mockReturnValue();

      await expect(post({ event: "USER_CRIPTO_STATUS_UPDATE", data: profile(brazilian) })).resolves.toStrictEqual({
        code: "ok",
      });

      expect(segment.track).toHaveBeenCalledExactlyOnceWith(tracked);
      expect(sendPushNotificationMock).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("notifies once for the events of one activation and the later task updates", async () => {
      vi.spyOn(segment, "track").mockReturnValue();

      await post({ event: "USER_ONBOARDING_UPDATE", data: { updatedTasks: [], user: profile() } });
      await post({ event: "USER_CRIPTO_STATUS_UPDATE", data: profile() });
      await post({ event: "USER_ONBOARDING_UPDATE", data: { updatedTasks: ["IDENTITY_VALIDATION"], user: profile() } });

      expect(segment.track).toHaveBeenCalledOnce();
      expect(sendPushNotificationMock).toHaveBeenCalledOnce();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("keys both activation events of a user alike", async () => {
      vi.spyOn(segment, "track").mockReturnValue();

      await post({ event: "USER_CRIPTO_STATUS_UPDATE", data: profile() });
      await post({ event: "USER_CRIPTO_STATUS_UPDATE", data: profile() });

      expect(vi.mocked(segment.track).mock.calls).toStrictEqual([[tracked], [tracked]]);
      expect(sendPushNotificationMock.mock.calls.map(([notification]) => notification.idempotencyKey)).toStrictEqual([
        activation,
        activation,
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("activates with only the fields it reads", async () => {
      vi.spyOn(segment, "track").mockReturnValue();
      const data = { id: "user123", externalId: userExternalId, exchange: "ARGENTINA", status: "ACTIVE" };

      await expect(post({ event: "USER_CRIPTO_STATUS_UPDATE", data })).resolves.toStrictEqual({ code: "ok" });

      expect(segment.track).toHaveBeenCalledExactlyOnceWith(tracked);
      expect(sendPushNotificationMock).toHaveBeenCalledOnce();
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each(["id", "exchange", "status"])("rejects an activation without %s", async (key) => {
      const findFirst = vi.spyOn(database.query.credentials, "findFirst");
      vi.spyOn(segment, "track").mockReturnValue();

      await expect(
        post({ event: "USER_CRIPTO_STATUS_UPDATE", data: profile({ [key]: undefined }) }),
      ).resolves.toMatchObject({ code: "bad manteca" });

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
        post({ event: "USER_CRIPTO_STATUS_UPDATE", data: profile({ externalId: undefined }) }),
      ).resolves.toStrictEqual({ code: "invalid account address" });

      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("invalid account address"), {
        level: "error",
        contexts: {
          details: {
            event: "USER_CRIPTO_STATUS_UPDATE",
            id: "user123",
            exchange: "ARGENTINA",
            status: "ACTIVE",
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

      await expect(post({ event: "USER_CRIPTO_STATUS_UPDATE", data: profile({ status }) })).resolves.toStrictEqual({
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

      await expect(post({ event: "USER_CRIPTO_STATUS_UPDATE", data: profile() })).resolves.toStrictEqual({
        code: "ok",
      });
      await vi.waitUntil(() => vi.mocked(captureException).mock.calls.some(([captured]) => captured === error));

      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
    });

    it.each([
      ["for an account without a credential", { updatedTasks: [], user: { externalId: "9".repeat(40) } }],
      ["with an unexpected shape", "update"],
    ])("ignores an onboarding update %s", async (_, data) => {
      const findFirst = vi.spyOn(database.query.credentials, "findFirst");
      vi.spyOn(segment, "track").mockReturnValue();

      await expect(post({ event: "USER_ONBOARDING_UPDATE", data })).resolves.toStrictEqual({ code: "ok" });

      expect(findFirst).not.toHaveBeenCalled();
      expect(setUser).not.toHaveBeenCalled();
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
      ["no platform status", { platformStatus: undefined }],
    ])("accepts an active user with %s", async (_, overrides) => {
      vi.spyOn(segment, "track").mockReturnValue();

      await expect(post({ event: "USER_CRIPTO_STATUS_UPDATE", data: profile(overrides) })).resolves.toStrictEqual({
        code: "ok",
      });

      expect(segment.track).toHaveBeenCalledExactlyOnceWith(tracked);
      expect(sendPushNotificationMock).toHaveBeenCalledOnce();
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["user", { status: "REVIEWING" }, 0],
      ["exchange", { exchange: "REVIEWING" }, 1],
    ])("warns once about an unknown %s after identifying it", async (field, overrides, notified) => {
      vi.spyOn(segment, "track").mockReturnValue();

      await expect(post({ event: "USER_CRIPTO_STATUS_UPDATE", data: profile(overrides) })).resolves.toStrictEqual({
        code: "ok",
      });

      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("unknown manteca value"), {
        level: "warning",
        fingerprint: ["{{ default }}", field, "REVIEWING"],
        contexts: { manteca: { field, value: "REVIEWING" } },
      });
      expect(setUser).toHaveBeenCalledExactlyOnceWith({ id: account });
      expect(vi.mocked(setUser).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(captureException).mock.invocationCallOrder[0] ?? 0,
      );
      expect(segment.track).toHaveBeenCalledTimes(notified);
      expect(sendPushNotificationMock).toHaveBeenCalledTimes(notified);
    });
  });
});

vi.mock("@sentry/core", { spy: true });

const userOpHash = padHex("0x4337", { size: 32 });

const receiptQuery = { method: "eth_getUserOperationReceipt", params: [userOpHash] };

async function post(payload: object) {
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
