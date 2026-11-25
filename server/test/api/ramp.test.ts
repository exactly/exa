// cspell:ignore SEPA, SPEI, GABCDEFGHIJ
import "../mocks/auth";
import "../mocks/bridge";
import "../mocks/manteca";
import "../mocks/persona";
import "../mocks/sentry";

import {
  captureEvent,
  captureException,
  getActiveSpan,
  getClient,
  logger,
  spanToJSON,
  startSpan,
  type Span,
} from "@sentry/core";
import { captureException as captureNodeException } from "@sentry/node";
import { eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { testClient } from "hono/testing";
import { env } from "node:process";
import { nonEmpty, parse, pipe, string, ValiError } from "valibot";
import { hexToBytes, InvalidParamsRpcError, numberToHex, padHex, zeroAddress, zeroHash } from "viem";
import { entryPoint06Address } from "viem/account-abstraction";
import { privateKeyToAddress } from "viem/accounts";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import deriveAddress from "@exactly/common/deriveAddress";
import { exaAccountFactoryAddress } from "@exactly/common/generated/chain";
import { business } from "@exactly/common/tenants";
import { Address } from "@exactly/common/validation";

import route from "../../api/ramp";
import database, { credentials, transactions } from "../../database";
import authenticate from "../../middleware/auth";
import { BusinessApplicationError } from "../../utils/panda";
import createPersona, { ADDRESS_TEMPLATE, MANTECA_TEMPLATE_WITH_ID_CLASS, PANDA_TEMPLATE } from "../../utils/persona";
import publicClient from "../../utils/publicClient";
import createBridge from "../../utils/ramps/bridge";
import createManteca, { encodeNonceKey } from "../../utils/ramps/manteca";
import redis from "../../utils/redis";
import ServiceError from "../../utils/ServiceError";
import createPay from "../../workers/pay/queue";

vi.mock("@sentry/core", { spy: true });

const bridge = createBridge(
  parse(pipe(string(), nonEmpty()), env.BRIDGE_API_KEY),
  parse(pipe(string(), nonEmpty()), env.BRIDGE_API_URL),
);
const manteca = createManteca(
  parse(pipe(string(), nonEmpty()), env.MANTECA_API_KEY),
  parse(pipe(string(), nonEmpty()), env.MANTECA_API_URL),
);
const persona = createPersona(
  parse(pipe(string(), nonEmpty()), env.PERSONA_API_KEY),
  parse(pipe(string(), nonEmpty()), env.PERSONA_URL),
);

const pay = createPay(redis);
const app = route({
  auth: authenticate(""),
  bridge,
  database,
  manteca,
  persona,
  pay,
});
const appClient = testClient(app);

describe("ramp api", () => {
  const owner = privateKeyToAddress(padHex("0xdef"));
  const factory = exaAccountFactoryAddress;
  const account = deriveAddress(factory, { x: padHex(owner), y: zeroHash });
  const deposit = parse(Address, padHex("0xde9", { size: 20 }));

  beforeAll(async () => {
    await database.insert(credentials).values([
      { id: "ramp-test", publicKey: new Uint8Array(hexToBytes(owner)), account, factory, pandaId: "rampPandaId" },
      {
        ...bridgeCredential,
        id: "ramp-bridge",
        publicKey: new Uint8Array(hexToBytes(owner)),
        account: deriveAddress(factory, { x: padHex(privateKeyToAddress(padHex("0xbee"))), y: zeroHash }),
        factory,
        pandaId: "bridgePandaId",
      },
    ]);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await setBridgeCredential();
  });

  describe("get", () => {
    it("returns 400 for no credential", async () => {
      const response = await appClient.index.$get({ query: {} }, { headers: { "test-credential-id": "non-existent" } });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "no credential" });
    });

    it("returns providers info", async () => {
      vi.spyOn(manteca, "getProvider").mockResolvedValue({
        onramp: { currencies: ["ARS", "USD"] },
        status: "NOT_STARTED",
      });
      vi.spyOn(bridge, "getProvider").mockResolvedValue({
        onramp: { currencies: [] },
        offramp: { currencies: [] },
        status: "NOT_AVAILABLE",
      });

      const response = await appClient.index.$get({ query: {} }, { headers: { "test-credential-id": "ramp-test" } });

      expect(response.status).toBe(200);
      const json = await response.json();
      expect(json).toStrictEqual({
        manteca: {
          provider: "manteca",
          onramp: { currencies: ["ARS", "USD"] },
          status: "NOT_STARTED",
        },
        bridge: {
          provider: "bridge",
          onramp: { currencies: [] },
          offramp: { currencies: [] },
          status: "NOT_AVAILABLE",
        },
      });
    });

    it("returns NOT_AVAILABLE when manteca provider fails", async () => {
      vi.spyOn(manteca, "getProvider").mockRejectedValue(new Error("manteca error"));
      vi.spyOn(bridge, "getProvider").mockResolvedValue({
        onramp: { currencies: [] },
        offramp: { currencies: [] },
        status: "NOT_AVAILABLE",
      });

      const response = await appClient.index.$get({ query: {} }, { headers: { "test-credential-id": "ramp-test" } });

      expect(response.status).toBe(200);
      const json = await response.json();
      expect(json).toStrictEqual({
        manteca: { provider: "manteca", onramp: { currencies: [] }, status: "NOT_AVAILABLE" },
        bridge: {
          provider: "bridge",
          onramp: { currencies: [] },
          offramp: { currencies: [] },
          status: "NOT_AVAILABLE",
        },
      });
    });

    it("returns NOT_AVAILABLE when bridge provider fails", async () => {
      vi.spyOn(manteca, "getProvider").mockResolvedValue({
        onramp: { currencies: ["ARS"] },
        status: "ACTIVE",
      });
      vi.spyOn(bridge, "getProvider").mockRejectedValue(new Error("bridge error"));

      const response = await appClient.index.$get({ query: {} }, { headers: { "test-credential-id": "ramp-test" } });

      expect(response.status).toBe(200);
      const json = await response.json();
      expect(json).toStrictEqual({
        manteca: { provider: "manteca", onramp: { currencies: ["ARS"] }, status: "ACTIVE" },
        bridge: {
          provider: "bridge",
          onramp: { currencies: [] },
          offramp: { currencies: [] },
          status: "NOT_AVAILABLE",
        },
      });
    });

    it("passes the business account type without a bridge customer", async () => {
      await setBridgeCredential({ bridgeId: null, salt: business });
      const mantecaSpy = vi.spyOn(manteca, "getProvider");
      const bridgeSpy = vi.spyOn(bridge, "getProvider").mockResolvedValue({
        onramp: { currencies: [] },
        offramp: { currencies: [] },
        status: "NOT_STARTED",
        tosLink: "https://bridge.test/agreement?session=one",
      });

      const response = await appClient.index.$get({ query: {} }, { headers: { "test-credential-id": "ramp-bridge" } });

      expect(response.status).toBe(200);
      expect(mantecaSpy).not.toHaveBeenCalled();
      expect(bridgeSpy).toHaveBeenCalledWith(
        expect.objectContaining({ accountType: "business", customerId: null }),
        persona,
      );
      await expect(response.json()).resolves.toMatchObject({
        manteca: { onramp: { currencies: [] }, status: "NOT_AVAILABLE" },
        bridge: { tosLink: "https://bridge.test/agreement?session=one" },
      });
    });

    it("forwards valid redirectURL to bridge provider", async () => {
      const mantecaSpy = vi.spyOn(manteca, "getProvider").mockResolvedValue({
        onramp: { currencies: [] },
        status: "NOT_AVAILABLE",
      });
      const bridgeSpy = vi.spyOn(bridge, "getProvider").mockResolvedValue({
        onramp: { currencies: [] },
        offramp: { currencies: [] },
        status: "NOT_AVAILABLE",
      });

      const response = await appClient.index.$get(
        { query: { redirectURL: "https://app.example.com/callback" } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(200);
      expect(mantecaSpy).toHaveBeenCalledOnce();
      expect(bridgeSpy).toHaveBeenCalledWith(
        expect.objectContaining({ redirectURL: "https://app.example.com/callback" }),
        persona,
      );
    });

    it("returns 400 when redirectURL is not absolute", async () => {
      const mantecaSpy = vi.spyOn(manteca, "getProvider");
      const bridgeSpy = vi.spyOn(bridge, "getProvider");

      const response = await appClient.index.$get(
        { query: { redirectURL: "/callback" } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({
        code: "bad request",
        legacy: "bad request",
        message: ['redirectURL Invalid URL: Received "/callback"'],
      });
      expect(mantecaSpy).not.toHaveBeenCalled();
      expect(bridgeSpy).not.toHaveBeenCalled();
    });

    it("returns 400 when redirectURL is malformed", async () => {
      const mantecaSpy = vi.spyOn(manteca, "getProvider");
      const bridgeSpy = vi.spyOn(bridge, "getProvider");

      const response = await appClient.index.$get(
        { query: { redirectURL: "not a url" } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(400);
      expect(mantecaSpy).not.toHaveBeenCalled();
      expect(bridgeSpy).not.toHaveBeenCalled();
    });
  });

  describe("quote", () => {
    describe("manteca provider", () => {
      it("returns 400 if manteca user not started", async () => {
        vi.spyOn(manteca, "getUser").mockResolvedValue(null);

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "ARS" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
      });

      it("returns 400 if manteca user is not active", async () => {
        vi.spyOn(manteca, "getUser").mockResolvedValue({ ...mantecaUser, status: "ONBOARDING" });
        const depositSpy = vi.spyOn(manteca, "getDepositDetails");

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "ARS" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not approved" });
        expect(depositSpy).not.toHaveBeenCalled();
      });

      it("returns 400 and warns on an unknown manteca user status", async () => {
        vi.spyOn(manteca, "getUser").mockResolvedValue({ ...mantecaUser, status: "REVIEWING" });
        const depositSpy = vi.spyOn(manteca, "getDepositDetails");

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "ARS" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not approved" });
        expect(depositSpy).not.toHaveBeenCalled();
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("unknown manteca value"), {
          level: "warning",
          fingerprint: ["{{ default }}", "user", "REVIEWING"],
          contexts: { manteca: { field: "user", value: "REVIEWING" } },
        });
      });

      it("returns quote and deposit info for manteca ARS", async () => {
        vi.spyOn(manteca, "getUser").mockResolvedValue(mantecaUser);
        vi.spyOn(manteca, "getQuote").mockResolvedValue({ buyRate: "1000", sellRate: "1010" });

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "ARS" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          quote: { buyRate: "1000", sellRate: "1010" },
          depositInfo: [
            {
              beneficiaryName: "Sixalime Sas", // cspell:ignore Sixalime
              cbu: "0000234100000000000529",
              depositAlias: "exa.ars",
              displayName: "CVU",
              estimatedProcessingTime: "300",
              fee: "0.0",
              network: "ARG_FIAT_TRANSFER",
            },
          ],
        });
      });

      it("returns quote and deposit info for manteca USD", async () => {
        vi.spyOn(manteca, "getUser").mockResolvedValue(mantecaUser);
        vi.spyOn(manteca, "getQuote").mockResolvedValue({ buyRate: "1", sellRate: "1" });

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "USD" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          quote: { buyRate: "1", sellRate: "1" },
          depositInfo: [
            {
              beneficiaryName: "Sixalime Sas", // cspell:ignore Sixalime
              cbu: "4310009942700000124934",
              depositAlias: "exa.usd",
              displayName: "CBU",
              estimatedProcessingTime: "300",
              fee: "0.0",
              network: "ARG_FIAT_TRANSFER",
            },
          ],
        });
      });

      it("returns the pay quote of any currency code", async () => {
        const getQuote = vi.spyOn(manteca, "getQuote").mockResolvedValueOnce({ buyRate: "839", sellRate: "830" });
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "VES", direction: "pay" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          quote: { buyRate: "839", sellRate: "830" },
          depositInfo: [],
          min: "0.1",
        });
        expect(getQuote).toHaveBeenCalledExactlyOnceWith("USDC_VES");
        expect(captureException).not.toHaveBeenCalled();
      });

      it("rejects a pay quote without a currency code", async () => {
        const getQuote = vi.spyOn(manteca, "getQuote");

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "../company", direction: "pay" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({
          code: "bad request",
          legacy: "bad request",
          message: [expect.stringMatching(/^currency Invalid format/)],
        });
        expect(getQuote).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 400 for a pay quote of a currency without a price", async () => {
        vi.spyOn(manteca, "getQuote").mockRejectedValueOnce(new Error("not supported currency"));
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "XYZ", direction: "pay" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not supported currency" });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 500 when the pay quote fails unexpectedly", async () => {
        vi.spyOn(manteca, "getQuote").mockResolvedValueOnce({ buyRate: "839", sellRate: "830" });
        vi.spyOn(manteca, "getMinimum").mockRejectedValueOnce(new Error("manteca down"));

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "VES", direction: "pay" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
        await expect(response.text()).resolves.toBe("Internal Server Error");
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns quote and deposit info for manteca BRL with pix details", async () => {
        vi.spyOn(manteca, "getUser").mockResolvedValue({ ...mantecaUser, exchange: "BRAZIL" as const });
        vi.spyOn(manteca, "getQuote").mockResolvedValue({ buyRate: "5.50", sellRate: "5.60" });

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "BRL" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          quote: { buyRate: "5.50", sellRate: "5.60" },
          depositInfo: [
            {
              beneficiaryName: "JUST PAGAMENTOS LTDA", // cspell:ignore PAGAMENTOS LTDA
              displayName: "PIX KEY",
              estimatedProcessingTime: "300",
              fee: "0.0",
              merchantCity: "São Paulo",
              network: "PIX",
              pixKey: "100d6f24-c507-43a1-935c-ba3fb9d1c16d",
              postalCode: "09751-000",
            },
          ],
        });
      });

      it("returns deposit info without quote when manteca has no price for the onramp", async () => {
        const error = new Error("not supported currency");
        vi.spyOn(manteca, "getUser").mockResolvedValueOnce({ ...mantecaUser, exchange: "BRAZIL" as const });
        const getQuote = vi.spyOn(manteca, "getQuote").mockRejectedValueOnce(error);

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "BRL" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          depositInfo: [
            {
              beneficiaryName: "JUST PAGAMENTOS LTDA", // cspell:ignore PAGAMENTOS LTDA
              displayName: "PIX KEY",
              estimatedProcessingTime: "300",
              fee: "0.0",
              merchantCity: "São Paulo",
              network: "PIX",
              pixKey: "100d6f24-c507-43a1-935c-ba3fb9d1c16d",
              postalCode: "09751-000",
            },
          ],
        });
        expect(getQuote).toHaveBeenCalledExactlyOnceWith("USDC_BRL");
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
      });

      it("returns the pay quote and minimum without manteca user", async () => {
        const getUser = vi.spyOn(manteca, "getUser").mockResolvedValue(null);
        const getQuote = vi.spyOn(manteca, "getQuote").mockResolvedValue({ buyRate: "5.52", sellRate: "5.41" });
        const getMinimum = vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");
        const getDepositDetails = vi.spyOn(manteca, "getDepositDetails");

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "BRL", direction: "pay" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          quote: { buyRate: "5.52", sellRate: "5.41" },
          depositInfo: [],
          min: "0.1",
        });
        expect(getQuote).toHaveBeenCalledExactlyOnceWith("USDC_BRL");
        expect(getMinimum).toHaveBeenCalledExactlyOnceWith();
        expect(getUser).not.toHaveBeenCalled();
        expect(getDepositDetails).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 503 when the pay quote fails", async () => {
        const getQuote = vi.spyOn(manteca, "getQuote").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "ARS", direction: "pay" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(503);
        await expect(response.json()).resolves.toStrictEqual({ code: "no quote" });
        expect(getQuote).toHaveBeenCalledExactlyOnceWith("USDC_ARS");
      });

      it("omits the pay minimum when the operation limits fail", async () => {
        vi.spyOn(manteca, "getQuote").mockResolvedValue({ buyRate: "1650.10", sellRate: "1607.89" });
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("internal", { status: 500 }));

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "ARS", direction: "pay" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          quote: { buyRate: "1650.10", sellRate: "1607.89" },
          depositInfo: [],
        });
        expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
          `${env.MANTECA_API_URL}/crypto/v2/info/operation-limits`,
          expect.objectContaining({ method: "GET" }),
        );
        expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), { level: "warning" });
      });

      it("returns 400 for unsupported currency", async () => {
        vi.spyOn(manteca, "getUser").mockResolvedValue(mantecaUser);

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "BRL" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not supported currency" });
      });

      it("rethrows unknown manteca error", async () => {
        vi.spyOn(manteca, "getUser").mockResolvedValue(mantecaUser);
        vi.spyOn(manteca, "getDepositDetails").mockImplementation(() => {
          throw new HTTPException(500, { message: "unexpected manteca failure" });
        });

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "ARS" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
      });
    });

    describe("bridge provider", () => {
      it("returns 400 if bridge user not started", async () => {
        const response = await appClient.quote.$get(
          { query: { provider: "bridge", currency: "USD" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
      });

      it("returns 400 if bridge customer not found", async () => {
        vi.spyOn(bridge, "getCustomer").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined

        const response = await appClient.quote.$get(
          { query: { provider: "bridge", currency: "USD" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
      });

      it("returns quote and deposit info for bridge USD with ACH and WIRE", async () => {
        vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
        vi.spyOn(bridge, "getDepositDetails").mockResolvedValue([
          {
            network: "ACH" as const,
            displayName: "ACH" as const,
            beneficiaryName: "Test User",
            routingNumber: "987654321",
            accountNumber: "123456789",
            bankAddress: "123 Test St",
            beneficiaryAddress: "456 Beneficiary Ave",
            bankName: "Test Bank",
            fee: "0.0",
            estimatedProcessingTime: "1-3 business days",
          },
          {
            network: "WIRE" as const,
            displayName: "WIRE" as const,
            beneficiaryName: "Test User",
            routingNumber: "987654321",
            accountNumber: "123456789",
            bankAddress: "123 Test St",
            beneficiaryAddress: "456 Beneficiary Ave",
            bankName: "Test Bank",
            fee: "0.0",
            estimatedProcessingTime: "Same or next business day (US banking days)",
          },
        ]);
        vi.spyOn(bridge, "getQuote").mockResolvedValue({ buyRate: "1.00", sellRate: "1.00" });

        const response = await appClient.quote.$get(
          { query: { provider: "bridge", currency: "USD" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(200);
        expect(bridge.getCustomer).toHaveBeenCalledWith("bridge-customer-123");
        await expect(response.json()).resolves.toStrictEqual({
          quote: { buyRate: "1.00", sellRate: "1.00" },
          depositInfo: [
            {
              network: "ACH",
              displayName: "ACH",
              beneficiaryName: "Test User",
              routingNumber: "987654321",
              accountNumber: "123456789",
              bankAddress: "123 Test St",
              beneficiaryAddress: "456 Beneficiary Ave",
              bankName: "Test Bank",
              fee: "0.0",
              estimatedProcessingTime: "1-3 business days",
            },
            {
              network: "WIRE",
              displayName: "WIRE",
              beneficiaryName: "Test User",
              routingNumber: "987654321",
              accountNumber: "123456789",
              bankAddress: "123 Test St",
              beneficiaryAddress: "456 Beneficiary Ave",
              bankName: "Test Bank",
              fee: "0.0",
              estimatedProcessingTime: "Same or next business day (US banking days)",
            },
          ],
        });
      });

      it("returns quote and deposit info for bridge EUR with SEPA", async () => {
        vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
        vi.spyOn(bridge, "getDepositDetails").mockResolvedValue([
          {
            network: "SEPA" as const,
            displayName: "SEPA" as const,
            beneficiaryName: "Test User",
            iban: "DE89370400440532013000", // cspell:ignore iban
            fee: "0.0",
            estimatedProcessingTime: "1-2 business days",
          },
        ]);
        vi.spyOn(bridge, "getQuote").mockResolvedValue({ buyRate: "0.92", sellRate: "0.93" });

        const response = await appClient.quote.$get(
          { query: { provider: "bridge", currency: "EUR" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          quote: { buyRate: "0.92", sellRate: "0.93" },
          depositInfo: [
            {
              network: "SEPA",
              displayName: "SEPA",
              beneficiaryName: "Test User",
              iban: "DE89370400440532013000",
              fee: "0.0",
              estimatedProcessingTime: "1-2 business days",
            },
          ],
        });
      });

      it("returns quote and deposit info for bridge MXN with SPEI", async () => {
        vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
        vi.spyOn(bridge, "getDepositDetails").mockResolvedValue([
          {
            network: "SPEI" as const,
            displayName: "SPEI" as const,
            beneficiaryName: "Test User",
            clabe: "032180000118359719", // cspell:ignore clabe
            fee: "0.0",
            estimatedProcessingTime: "300",
          },
        ]);
        vi.spyOn(bridge, "getQuote").mockResolvedValue({ buyRate: "17.20", sellRate: "17.30" });

        const response = await appClient.quote.$get(
          { query: { provider: "bridge", currency: "MXN" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          quote: { buyRate: "17.20", sellRate: "17.30" },
          depositInfo: [
            {
              network: "SPEI",
              displayName: "SPEI",
              beneficiaryName: "Test User",
              clabe: "032180000118359719",
              fee: "0.0",
              estimatedProcessingTime: "300",
            },
          ],
        });
      });

      it("returns quote and deposit info for bridge BRL with PIX-BR", async () => {
        vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
        vi.spyOn(bridge, "getDepositDetails").mockResolvedValue([
          {
            network: "PIX-BR" as const,
            displayName: "PIX BR" as const,
            beneficiaryName: "Test User",
            brCode: "00020126360014BR.GOV.BCB.PIX", // cspell:ignore brCode
            fee: "0.0",
            estimatedProcessingTime: "300",
          },
        ]);
        vi.spyOn(bridge, "getQuote").mockResolvedValue({ buyRate: "5.10", sellRate: "5.20" });

        const response = await appClient.quote.$get(
          { query: { provider: "bridge", currency: "BRL" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          quote: { buyRate: "5.10", sellRate: "5.20" },
          depositInfo: [
            {
              network: "PIX-BR",
              displayName: "PIX BR",
              beneficiaryName: "Test User",
              brCode: "00020126360014BR.GOV.BCB.PIX",
              fee: "0.0",
              estimatedProcessingTime: "300",
            },
          ],
        });
      });

      it("returns quote and deposit info for bridge GBP with faster payments", async () => {
        vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
        vi.spyOn(bridge, "getDepositDetails").mockResolvedValue([
          {
            network: "FASTER_PAYMENTS" as const,
            displayName: "Faster Payments" as const,
            accountNumber: "12345678",
            sortCode: "040004",
            accountHolderName: "Test User",
            bankName: "Test Bank",
            bankAddress: "London, UK",
            fee: "0.0",
            estimatedProcessingTime: "300",
          },
        ]);
        vi.spyOn(bridge, "getQuote").mockResolvedValue({ buyRate: "0.79", sellRate: "0.80" });

        const response = await appClient.quote.$get(
          { query: { provider: "bridge", currency: "GBP" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          quote: { buyRate: "0.79", sellRate: "0.80" },
          depositInfo: [
            {
              network: "FASTER_PAYMENTS",
              displayName: "Faster Payments",
              accountNumber: "12345678",
              sortCode: "040004",
              accountHolderName: "Test User",
              bankName: "Test Bank",
              bankAddress: "London, UK",
              fee: "0.0",
              estimatedProcessingTime: "300",
            },
          ],
        });
      });

      it("returns deposit info with undefined quote for bridge USDT/TRON", async () => {
        vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
        vi.spyOn(bridge, "getCryptoDepositDetails").mockResolvedValue([
          {
            network: "TRON" as const,
            displayName: "TRON" as const,
            address: "TXyz123456789",
            fee: "0.0",
            estimatedProcessingTime: "300",
          },
        ]);

        const response = await appClient.quote.$get(
          { query: { provider: "bridge", currency: "USDT", network: "TRON" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          depositInfo: [
            {
              network: "TRON",
              displayName: "TRON",
              address: "TXyz123456789",
              fee: "0.0",
              estimatedProcessingTime: "300",
            },
          ],
        });
      });

      it("returns deposit info with default quote for bridge USDC/SOLANA", async () => {
        vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
        vi.spyOn(bridge, "getCryptoDepositDetails").mockResolvedValue([
          {
            network: "SOLANA" as const,
            displayName: "SOLANA" as const,
            address: "So1anaAddress123",
            fee: "0.0",
            estimatedProcessingTime: "300",
          },
        ]);

        const response = await appClient.quote.$get(
          { query: { provider: "bridge", currency: "USDC", network: "SOLANA" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          quote: { buyRate: "1.0", sellRate: "1.0" },
          depositInfo: [
            {
              network: "SOLANA",
              displayName: "SOLANA",
              address: "So1anaAddress123",
              fee: "0.0",
              estimatedProcessingTime: "300",
            },
          ],
        });
      });

      it("returns deposit info with default quote for bridge USDC/STELLAR", async () => {
        vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
        vi.spyOn(bridge, "getCryptoDepositDetails").mockResolvedValue([
          {
            network: "STELLAR" as const,
            displayName: "STELLAR" as const,
            address: "STELLAR123456",
            fee: "0.0",
            estimatedProcessingTime: "300",
            memo: "789012",
          },
        ]);

        const response = await appClient.quote.$get(
          { query: { provider: "bridge", currency: "USDC", network: "STELLAR" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          quote: { buyRate: "1.0", sellRate: "1.0" },
          depositInfo: [
            {
              network: "STELLAR",
              displayName: "STELLAR",
              address: "STELLAR123456",
              fee: "0.0",
              estimatedProcessingTime: "300",
              memo: "789012",
            },
          ],
        });
      });

      it("returns deposit info with default quote for bridge USDC/BASE", async () => {
        vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
        vi.spyOn(bridge, "getCryptoDepositDetails").mockResolvedValue([
          {
            network: "BASE" as const,
            displayName: "BASE" as const,
            address: deposit,
            fee: "0.0",
            estimatedProcessingTime: "300",
          },
        ]);

        const response = await appClient.quote.$get(
          { query: { provider: "bridge", currency: "USDC", network: "BASE" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          quote: { buyRate: "1.0", sellRate: "1.0" },
          depositInfo: [
            {
              network: "BASE",
              displayName: "BASE",
              address: deposit,
              fee: "0.0",
              estimatedProcessingTime: "300",
            },
          ],
        });
      });

      it("returns 400 when bridge crypto onramp rail is not available", async () => {
        vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
        vi.spyOn(bridge, "getCryptoDepositDetails").mockRejectedValue(new Error("not supported"));

        const response = await appClient.quote.$get(
          { query: { provider: "bridge", currency: "USDC", network: "BASE" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not supported" });
      });

      it("returns 500 when bridge answers crypto onramp with a known code", async () => {
        vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
        vi.spyOn(bridge, "getCryptoDepositDetails").mockRejectedValue(
          new ServiceError("Bridge", 400, JSON.stringify({ message: "not supported" })),
        );

        const response = await appClient.quote.$get(
          { query: { provider: "bridge", currency: "USDC", network: "BASE" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(500);
        await expect(response.text()).resolves.toBe("Internal Server Error");
      });

      it("returns 500 when bridge crypto onramp util throws an unexpected error", async () => {
        vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
        vi.spyOn(bridge, "getCryptoDepositDetails").mockRejectedValue(new Error("unexpected"));

        const response = await appClient.quote.$get(
          { query: { provider: "bridge", currency: "USDC", network: "BASE" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(500);
      });

      describe("offramp", () => {
        it("returns 400 when bridgeId is missing", async () => {
          const response = await appClient.quote.$get(
            {
              query: {
                provider: "bridge",
                currency: "USD",
                direction: "offramp",
                externalAccountId: "ext-acc-1",
              },
            },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
        });

        it("returns 400 when bridge customer not found", async () => {
          vi.spyOn(bridge, "getCustomer").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined

          const response = await appClient.quote.$get(
            {
              query: {
                provider: "bridge",
                currency: "USD",
                direction: "offramp",
                externalAccountId: "ext-acc-1",
              },
            },
            { headers: { "test-credential-id": "ramp-bridge" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
        });

        it.each(["../../other/external_accounts/ext-acc-1", ".."])(
          "returns 400 for external account id %s",
          async (externalAccountId) => {
            const getCustomerSpy = vi.spyOn(bridge, "getCustomer");

            const response = await appClient.quote.$get(
              {
                query: {
                  provider: "bridge",
                  currency: "USD",
                  direction: "offramp",
                  externalAccountId,
                },
              },
              { headers: { "test-credential-id": "ramp-bridge" } },
            );

            expect(response.status).toBe(400);
            await expect(response.json()).resolves.toStrictEqual({
              code: "bad request",
              legacy: "bad request",
              message: [expect.stringMatching(/^externalAccountId Invalid format/)],
            });
            expect(getCustomerSpy).not.toHaveBeenCalled();
          },
        );

        it("returns 400 when external account is not found", async () => {
          vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
          vi.spyOn(bridge, "getQuote").mockResolvedValue({ buyRate: "1.00", sellRate: "1.00" });
          vi.spyOn(bridge, "getOfframpDepositDetails").mockRejectedValue(new Error("external account not found"));

          const response = await appClient.quote.$get(
            {
              query: {
                provider: "bridge",
                currency: "USD",
                direction: "offramp",
                externalAccountId: "ext-acc-missing",
              },
            },
            { headers: { "test-credential-id": "ramp-bridge" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code: "external account not found" });
        });

        it("returns 400 when the offramp transfer is not found", async () => {
          vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
          vi.spyOn(bridge, "getQuote").mockResolvedValue({ buyRate: "1.00", sellRate: "1.00" });
          vi.spyOn(bridge, "getOfframpDepositDetails").mockRejectedValue(new Error("transfer not found"));

          const response = await appClient.quote.$get(
            {
              query: {
                provider: "bridge",
                currency: "USD",
                direction: "offramp",
                externalAccountId: "ext-acc-1",
              },
            },
            { headers: { "test-credential-id": "ramp-bridge" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code: "transfer not found" });
        });

        it("returns 500 when bridge answers with a known offramp code", async () => {
          vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
          vi.spyOn(bridge, "getQuote").mockResolvedValue({ buyRate: "1.00", sellRate: "1.00" });
          vi.spyOn(bridge, "getOfframpDepositDetails").mockRejectedValue(
            new ServiceError("Bridge", 404, JSON.stringify({ message: "transfer not found" })),
          );

          const response = await appClient.quote.$get(
            {
              query: {
                provider: "bridge",
                currency: "USD",
                direction: "offramp",
                externalAccountId: "ext-acc-1",
              },
            },
            { headers: { "test-credential-id": "ramp-bridge" } },
          );

          expect(response.status).toBe(500);
          await expect(response.text()).resolves.toBe("Internal Server Error");
        });

        it("returns 500 when bridge util throws an unexpected error", async () => {
          vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
          vi.spyOn(bridge, "getQuote").mockResolvedValue({ buyRate: "1.00", sellRate: "1.00" });
          vi.spyOn(bridge, "getOfframpDepositDetails").mockRejectedValue(new Error("unexpected"));

          const response = await appClient.quote.$get(
            {
              query: {
                provider: "bridge",
                currency: "USD",
                direction: "offramp",
                externalAccountId: "ext-acc-1",
              },
            },
            { headers: { "test-credential-id": "ramp-bridge" } },
          );

          expect(response.status).toBe(500);
        });

        it("returns quote and deposit info for USD offramp", async () => {
          vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
          vi.spyOn(bridge, "getQuote").mockResolvedValue({ buyRate: "1.00", sellRate: "1.00" });
          vi.spyOn(bridge, "getOfframpDepositDetails").mockResolvedValue([
            {
              network: "OPTIMISM" as const,
              displayName: "Optimism" as const,
              address: deposit,
              fee: "0.0",
              estimatedProcessingTime: "300",
              rail: "wire",
              reference: "invoice 4021",
            },
          ]);

          const response = await appClient.quote.$get(
            {
              query: {
                provider: "bridge",
                currency: "USD",
                direction: "offramp",
                externalAccountId: "ext-acc-1",
              },
            },
            { headers: { "test-credential-id": "ramp-bridge" } },
          );

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual({
            quote: { buyRate: "1.00", sellRate: "1.00" },
            depositInfo: [
              {
                network: "OPTIMISM",
                displayName: "Optimism",
                address: deposit,
                fee: "0.0",
                estimatedProcessingTime: "300",
                rail: "wire",
                reference: "invoice 4021",
              },
            ],
          });
          expect(bridge.getOfframpDepositDetails).toHaveBeenCalledWith(
            "ext-acc-1",
            expect.any(String),
            bridgeCustomer,
            "USD",
            undefined,
          );
        });

        it("forwards the source network on offramp quotes", async () => {
          vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
          vi.spyOn(bridge, "getQuote").mockResolvedValue({ buyRate: "1.00", sellRate: "1.00" });
          vi.spyOn(bridge, "getOfframpDepositDetails").mockResolvedValue([
            {
              network: "BASE",
              displayName: "Base",
              address: deposit,
              fee: "0.0",
              estimatedProcessingTime: "300",
              rail: undefined,
              reference: undefined,
            },
          ]);
          vi.spyOn(bridge, "getCryptoOfframpDepositDetails").mockResolvedValue([
            { network: "BASE", displayName: "Base", address: deposit, fee: "0.0", estimatedProcessingTime: "300" },
          ]);

          const [fiat, crypto] = await Promise.all([
            appClient.quote.$get(
              {
                query: {
                  provider: "bridge",
                  currency: "USD",
                  direction: "offramp",
                  externalAccountId: "ext-acc-1",
                  source: "BASE",
                },
              },
              { headers: { "test-credential-id": "ramp-bridge" } },
            ),
            appClient.quote.$get(
              {
                query: {
                  provider: "bridge",
                  currency: "USDT",
                  direction: "offramp",
                  network: "TRON",
                  address: "TXyz123456789",
                  source: "BASE",
                },
              },
              { headers: { "test-credential-id": "ramp-bridge" } },
            ),
          ]);

          expect(fiat.status).toBe(200);
          await expect(fiat.json()).resolves.toStrictEqual({
            quote: { buyRate: "1.00", sellRate: "1.00" },
            depositInfo: [
              { network: "BASE", displayName: "Base", address: deposit, fee: "0.0", estimatedProcessingTime: "300" },
            ],
          });
          expect(crypto.status).toBe(200);
          await expect(crypto.json()).resolves.toStrictEqual({
            quote: { buyRate: "1.00", sellRate: "1.00" },
            depositInfo: [
              { network: "BASE", displayName: "Base", address: deposit, fee: "0.0", estimatedProcessingTime: "300" },
            ],
          });
          expect(bridge.getOfframpDepositDetails).toHaveBeenCalledWith(
            "ext-acc-1",
            expect.any(String),
            bridgeCustomer,
            "USD",
            "BASE",
          );
          expect(bridge.getCryptoOfframpDepositDetails).toHaveBeenCalledWith(
            "USDT",
            "TRON",
            "TXyz123456789",
            expect.any(String),
            bridgeCustomer,
            undefined,
            "BASE",
          );
          expect(captureException).not.toHaveBeenCalled();
        });

        it.each([
          { currency: "USD", direction: "offramp", externalAccountId: "ext-acc-1" },
          { currency: "USDT", direction: "offramp", network: "TRON", address: "TXyz123456789" },
        ] as const)("returns 400 for an unsupported source network on $currency offramp quotes", async (query) => {
          const getOfframpDepositDetails = vi.spyOn(bridge, "getOfframpDepositDetails");
          const getCryptoOfframpDepositDetails = vi.spyOn(bridge, "getCryptoOfframpDepositDetails");

          const response = await appClient.quote.$get(
            { query: { provider: "bridge", ...query, source: "ETHEREUM" as "BASE" } },
            { headers: { "test-credential-id": "ramp-bridge" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({
            code: "bad request",
            legacy: "bad request",
            message: expect.any(Array) as unknown,
          });
          expect(getOfframpDepositDetails).not.toHaveBeenCalled();
          expect(getCryptoOfframpDepositDetails).not.toHaveBeenCalled();
          expect(captureException).not.toHaveBeenCalled();
        });

        it("returns 400 when crypto offramp to_address is invalid", async () => {
          vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
          vi.spyOn(bridge, "getCryptoOfframpDepositDetails").mockRejectedValue(new Error("invalid deposit address"));

          const response = await appClient.quote.$get(
            {
              query: {
                provider: "bridge",
                currency: "USDT",
                direction: "offramp",
                network: "TRON",
                address: "not-a-tron-address",
              },
            },
            { headers: { "test-credential-id": "ramp-bridge" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code: "invalid deposit address" });
        });

        it("returns 400 when crypto offramp rail is not available", async () => {
          vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
          vi.spyOn(bridge, "getCryptoOfframpDepositDetails").mockRejectedValue(new Error("not supported"));

          const response = await appClient.quote.$get(
            {
              query: {
                provider: "bridge",
                currency: "USDC",
                direction: "offramp",
                network: "BASE",
                address: deposit,
              },
            },
            { headers: { "test-credential-id": "ramp-bridge" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code: "not supported" });
        });

        it("returns 500 when bridge answers crypto offramp with a known code", async () => {
          vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
          vi.spyOn(bridge, "getCryptoOfframpDepositDetails").mockRejectedValue(
            new ServiceError("Bridge", 400, JSON.stringify({ message: "not supported" })),
          );

          const response = await appClient.quote.$get(
            {
              query: {
                provider: "bridge",
                currency: "USDC",
                direction: "offramp",
                network: "BASE",
                address: deposit,
              },
            },
            { headers: { "test-credential-id": "ramp-bridge" } },
          );

          expect(response.status).toBe(500);
          await expect(response.text()).resolves.toBe("Internal Server Error");
        });

        it("returns 500 when crypto offramp util throws an unexpected error", async () => {
          vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
          vi.spyOn(bridge, "getCryptoOfframpDepositDetails").mockRejectedValue(new Error("unexpected"));

          const response = await appClient.quote.$get(
            {
              query: {
                provider: "bridge",
                currency: "USDT",
                direction: "offramp",
                network: "TRON",
                address: "TXyz",
              },
            },
            { headers: { "test-credential-id": "ramp-bridge" } },
          );

          expect(response.status).toBe(500);
        });

        it("returns 400 when STELLAR offramp is missing the memo", async () => {
          const cryptoSpy = vi.spyOn(bridge, "getCryptoOfframpDepositDetails");

          const response = await appClient.quote.$get(
            {
              query: {
                provider: "bridge",
                currency: "USDC",
                direction: "offramp",
                network: "STELLAR",
                address: "GABCDEFGHIJ",
              } as never,
            },
            { headers: { "test-credential-id": "ramp-bridge" } },
          );

          expect(response.status).toBe(400);
          expect(cryptoSpy).not.toHaveBeenCalled();
        });
      });
    });
  });

  describe("onboarding", () => {
    describe("manteca", () => {
      it("onboards manteca successfully", async () => {
        vi.spyOn(manteca, "onboarding").mockResolvedValue();

        const response = await appClient.index.$post(
          { json: { provider: "manteca" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(manteca.onboarding).toHaveBeenCalledWith(account, "ramp-test", persona);
      });

      it("returns 400 when manteca refuses onboarding for an inactive user", async () => {
        const onboarding = vi.spyOn(manteca, "onboarding").mockRejectedValueOnce(new Error("manteca user inactive"));
        const inquiry = vi.spyOn(persona, "getLatestInquiry");

        const response = await appClient.index.$post(
          { json: { provider: "manteca" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not approved" });
        expect(onboarding).toHaveBeenCalledExactlyOnceWith(account, "ramp-test", persona);
        expect(inquiry).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("does not treat a non-error onboarding rejection as an expected refusal", async () => {
        vi.spyOn(manteca, "onboarding").mockRejectedValueOnce("manteca user inactive");

        await expect(
          appClient.index.$post({ json: { provider: "manteca" } }, { headers: { "test-credential-id": "ramp-test" } }),
        ).rejects.toBe("manteca user inactive");
        expect(captureException).toHaveBeenCalledExactlyOnceWith("manteca user inactive", {
          level: "error",
          contexts: { credential: { account, bridgeId: null, salt: zeroAddress } },
        });
      });

      it("returns 400 with new inquiry for invalid legal id when no existing inquiry", async () => {
        const error = new Error("invalid legal id");
        vi.spyOn(manteca, "onboarding").mockRejectedValue(error);
        vi.spyOn(persona, "getInquiry").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        vi.spyOn(persona, "createInquiry").mockResolvedValue({
          data: {
            id: "inq_abc123",
            type: "inquiry" as const,
            attributes: { status: "created" as const, "reference-id": "ramp-test" },
          },
        });
        vi.spyOn(persona, "resumeInquiry").mockResolvedValue({
          data: { id: "inq_abc123", type: "inquiry" as const },
          meta: { "session-token": "token_xyz" },
        });

        const response = await appClient.index.$post(
          { json: { provider: "manteca" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({
          code: "invalid legal id",
          inquiryId: "inq_abc123",
          sessionToken: "token_xyz",
        });
        expect(persona.createInquiry).toHaveBeenCalledTimes(1);
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
          level: "error",
          contexts: { credential: expect.objectContaining({ account: expect.any(String) as unknown }) as unknown },
        });
      });

      it("resumes existing inquiry for invalid legal id when inquiry is resumable", async () => {
        vi.spyOn(manteca, "onboarding").mockRejectedValue(new Error("invalid legal id"));
        vi.spyOn(persona, "getInquiry").mockResolvedValue({
          id: "inq_existing",
          type: "inquiry" as const,
          attributes: { status: "created" as const, "reference-id": "ramp-test" },
        });
        const createInquirySpy = vi.spyOn(persona, "createInquiry");
        vi.spyOn(persona, "resumeInquiry").mockResolvedValue({
          data: { id: "inq_existing", type: "inquiry" as const },
          meta: { "session-token": "token_existing" },
        });

        const response = await appClient.index.$post(
          { json: { provider: "manteca" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({
          code: "invalid legal id",
          inquiryId: "inq_existing",
          sessionToken: "token_existing",
        });
        expect(createInquirySpy).not.toHaveBeenCalled();
      });

      it("creates new inquiry for invalid legal id when existing inquiry is not resumable", async () => {
        vi.spyOn(manteca, "onboarding").mockRejectedValue(new Error("invalid legal id"));
        vi.spyOn(persona, "getInquiry").mockResolvedValue({
          id: "inq_approved",
          type: "inquiry" as const,
          attributes: { status: "approved" as const, "reference-id": "ramp-test" },
        });
        vi.spyOn(persona, "createInquiry").mockResolvedValue({
          data: {
            id: "inq_new",
            type: "inquiry" as const,
            attributes: { status: "created" as const, "reference-id": "ramp-test" },
          },
        });
        vi.spyOn(persona, "resumeInquiry").mockResolvedValue({
          data: { id: "inq_new", type: "inquiry" as const },
          meta: { "session-token": "token_new" },
        });

        const response = await appClient.index.$post(
          { json: { provider: "manteca" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({
          code: "invalid legal id",
          inquiryId: "inq_new",
          sessionToken: "token_new",
        });
        expect(persona.createInquiry).toHaveBeenCalledTimes(1);
      });

      it("returns 400 for no document error when no id class inquiry exists", async () => {
        const error = new Error("no document", { cause: { country: "AR", idClasses: [] } });
        vi.spyOn(manteca, "onboarding").mockRejectedValue(error);
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        vi.spyOn(persona, "getAccount");

        const response = await appClient.index.$post(
          { json: { provider: "manteca" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no document" });
        expect(persona.getLatestInquiry).toHaveBeenCalledWith("ramp-test", MANTECA_TEMPLATE_WITH_ID_CLASS);
        expect(persona.getAccount).not.toHaveBeenCalled();
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
          level: "warning",
          fingerprint: ["{{ default }}", "no document"],
          contexts: {
            credential: expect.objectContaining({ account: expect.any(String) as unknown }) as unknown,
            inquiry: { id: undefined, status: undefined, idClass: undefined },
          },
        });
      });

      it.each([
        ["declined", 120_000, "id"],
        ["failed", 120_000, "id"],
        ["approved", 10_000, "dl"],
        ["approved", 600_000, "dl"],
      ] as const)(
        "returns 400 for no document error when id class inquiry is %s decisioned %i ms ago with %s",
        async (status, age, idClass) => {
          const error = new Error("no document", { cause: { country: "AR", idClasses: [] } });
          vi.spyOn(manteca, "onboarding").mockRejectedValue(error);
          vi.spyOn(persona, "getLatestInquiry").mockResolvedValue({
            id: "inq_doc_old",
            type: "inquiry" as const,
            attributes: {
              status,
              "reference-id": "ramp-test",
              "decisioned-at": new Date(Date.now() - age).toISOString(),
              fields: { "selected-id-class-1": idClass },
            },
          });

          const response = await appClient.index.$post(
            { json: { provider: "manteca" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code: "no document" });
          expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
            level: "warning",
            fingerprint: ["{{ default }}", "no document"],
            contexts: {
              credential: expect.objectContaining({ account: expect.any(String) as unknown }) as unknown,
              inquiry: { id: "inq_doc_old", status, idClass },
            },
          });
        },
      );

      it.each([
        ["no country", undefined],
        ["unsupported country", { country: "XX", idClasses: ["id"] }],
      ])("returns 400 for no document error with %s", async (_, cause) => {
        const error = new Error("no document", { cause });
        vi.spyOn(manteca, "onboarding").mockRejectedValue(error);
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValue({
          id: "inq_doc_new",
          type: "inquiry" as const,
          attributes: {
            status: "approved" as const,
            "reference-id": "ramp-test",
            "decisioned-at": new Date(Date.now() - 10_000).toISOString(),
            fields: { "selected-id-class-1": "id" },
          },
        });

        const response = await appClient.index.$post(
          { json: { provider: "manteca" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no document" });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
          level: "warning",
          fingerprint: ["{{ default }}", "no document"],
          contexts: {
            credential: expect.objectContaining({ account: expect.any(String) as unknown }) as unknown,
            inquiry: { id: "inq_doc_new", status: "approved", idClass: "id" },
          },
        });
      });

      it.each([
        ["no documents", []],
        ["only documents of another class", ["dl"]],
      ])(
        "reports document not added when approved manteca document never reached an account with %s",
        async (_, idClasses) => {
          const error = new Error("no document", { cause: { country: "AR", idClasses } });
          vi.spyOn(manteca, "onboarding").mockRejectedValue(error);
          vi.spyOn(persona, "getLatestInquiry").mockResolvedValue({
            id: "inq_doc_lost",
            type: "inquiry" as const,
            attributes: {
              status: "approved" as const,
              "reference-id": "ramp-test",
              "decisioned-at": new Date(Date.now() - 600_000).toISOString(),
              fields: { "selected-id-class-1": "id" },
            },
          });

          const response = await appClient.index.$post(
            { json: { provider: "manteca" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code: "no document" });
          expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("document not added", { cause: error }), {
            level: "error",
            fingerprint: ["{{ default }}", "document not added"],
            contexts: {
              credential: expect.objectContaining({ account: expect.any(String) as unknown }) as unknown,
              inquiry: { id: "inq_doc_lost", status: "approved", idClass: "id" },
            },
          });
        },
      );

      it("reports document unusable when approved manteca document reached the account unusable", async () => {
        const error = new Error("no document", { cause: { country: "AR", idClasses: ["id"] } });
        vi.spyOn(manteca, "onboarding").mockRejectedValue(error);
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValue({
          id: "inq_doc_unusable",
          type: "inquiry" as const,
          attributes: {
            status: "approved" as const,
            "reference-id": "ramp-test",
            "decisioned-at": new Date(Date.now() - 600_000).toISOString(),
            fields: { "selected-id-class-1": "id" },
          },
        });

        const response = await appClient.index.$post(
          { json: { provider: "manteca" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no document" });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("document unusable", { cause: error }), {
          level: "error",
          fingerprint: ["{{ default }}", "document unusable"],
          contexts: {
            credential: expect.objectContaining({ account: expect.any(String) as unknown }) as unknown,
            inquiry: { id: "inq_doc_unusable", status: "approved", idClass: "id" },
          },
        });
      });

      it.each(["completed", "needs_review"] as const)(
        "returns pending for no document when id class inquiry is %s",
        async (status) => {
          const error = new Error("no document", { cause: { country: "AR", idClasses: [] } });
          vi.spyOn(manteca, "onboarding").mockRejectedValue(error);
          vi.spyOn(persona, "getLatestInquiry").mockResolvedValue({
            id: "inq_doc_done",
            type: "inquiry" as const,
            attributes: { status, "reference-id": "ramp-test", fields: { "selected-id-class-1": "id" } },
          });

          const response = await appClient.index.$post(
            { json: { provider: "manteca" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual({ code: "pending" });
          expect(persona.getLatestInquiry).toHaveBeenCalledWith("ramp-test", MANTECA_TEMPLATE_WITH_ID_CLASS);
          expect(captureException).not.toHaveBeenCalled();
        },
      );

      it.each(["completed", "needs_review"] as const)(
        "returns pending for no document when id class inquiry is %s without id class yet",
        async (status) => {
          const error = new Error("no document", { cause: { country: "AR", idClasses: [] } });
          vi.spyOn(manteca, "onboarding").mockRejectedValue(error);
          vi.spyOn(persona, "getLatestInquiry").mockResolvedValue({
            id: "inq_doc_unknown",
            type: "inquiry" as const,
            attributes: { status, "reference-id": "ramp-test" },
          });

          const response = await appClient.index.$post(
            { json: { provider: "manteca" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual({ code: "pending" });
          expect(captureException).not.toHaveBeenCalled();
        },
      );

      it.each(["completed", "needs_review"] as const)(
        "returns 400 for no document when id class inquiry is %s with an unusable id class",
        async (status) => {
          const error = new Error("no document", { cause: { country: "AR", idClasses: [] } });
          vi.spyOn(manteca, "onboarding").mockRejectedValue(error);
          vi.spyOn(persona, "getLatestInquiry").mockResolvedValue({
            id: "inq_doc_unusable",
            type: "inquiry" as const,
            attributes: { status, "reference-id": "ramp-test", fields: { "selected-id-class-1": "dl" } },
          });

          const response = await appClient.index.$post(
            { json: { provider: "manteca" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code: "no document" });
          expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
            level: "warning",
            fingerprint: ["{{ default }}", "no document"],
            contexts: {
              credential: expect.objectContaining({ account: expect.any(String) as unknown }) as unknown,
              inquiry: { id: "inq_doc_unusable", status, idClass: "dl" },
            },
          });
        },
      );

      it("returns pending for no document while persona adds the approved document", async () => {
        const error = new Error("no document", { cause: { country: "AR", idClasses: [] } });
        vi.spyOn(manteca, "onboarding").mockRejectedValue(error);
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValue({
          id: "inq_doc_approved",
          type: "inquiry" as const,
          attributes: {
            status: "approved" as const,
            "reference-id": "ramp-test",
            "decisioned-at": new Date(Date.now() - 10_000).toISOString(),
            fields: { "selected-id-class-1": "id" },
          },
        });

        const response = await appClient.index.$post(
          { json: { provider: "manteca" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "pending" });
        expect(persona.getLatestInquiry).toHaveBeenCalledWith("ramp-test", MANTECA_TEMPLATE_WITH_ID_CLASS);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 500 on unknown manteca error", async () => {
        const error = new Error("unexpected manteca failure");
        vi.spyOn(manteca, "onboarding").mockRejectedValue(error);
        const getLatestInquiry = vi.spyOn(persona, "getLatestInquiry");
        const getInquiry = vi.spyOn(persona, "getInquiry");
        const createInquiry = vi.spyOn(persona, "createInquiry");

        const response = await appClient.index.$post(
          { json: { provider: "manteca" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
        await expect(response.text()).resolves.toBe("Internal Server Error");
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
          level: "error",
          contexts: { credential: { account, bridgeId: null, salt: zeroAddress } },
        });
        expect(getLatestInquiry).not.toHaveBeenCalled();
        expect(getInquiry).not.toHaveBeenCalled();
        expect(createInquiry).not.toHaveBeenCalled();
      });

      it("rethrows a non-error manteca rejection", async () => {
        vi.spyOn(manteca, "onboarding").mockRejectedValue("unexpected manteca failure");

        await expect(
          appClient.index.$post({ json: { provider: "manteca" } }, { headers: { "test-credential-id": "ramp-test" } }),
        ).rejects.toBe("unexpected manteca failure");
        expect(captureException).toHaveBeenCalledExactlyOnceWith("unexpected manteca failure", {
          level: "error",
          contexts: { credential: { account, bridgeId: null, salt: zeroAddress } },
        });
      });
    });

    describe("bridge", () => {
      it("onboards bridge successfully", async () => {
        vi.spyOn(bridge, "onboarding").mockResolvedValue();

        const response = await appClient.index.$post(
          { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(bridge.onboarding).toHaveBeenCalledWith(
          { accountType: "consumer", acceptedTermsId: "terms_123", credentialId: "ramp-test", customerId: null },
          database,
          persona,
        );
      });

      it("passes existing bridgeId as customerId", async () => {
        vi.spyOn(bridge, "onboarding").mockResolvedValue();

        const response = await appClient.index.$post(
          { json: { provider: "bridge", acceptedTermsId: "terms_456" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(bridge.onboarding).toHaveBeenCalledWith(
          {
            accountType: "consumer",
            acceptedTermsId: "terms_456",
            credentialId: "ramp-bridge",
            customerId: "bridge-customer-123",
          },
          database,
          persona,
        );
      });

      it("onboards a business credential", async () => {
        await setBridgeCredential({ bridgeId: null, salt: business });
        const onboarding = vi.spyOn(bridge, "onboarding").mockResolvedValue();

        const response = await appClient.index.$post(
          { json: { provider: "bridge", acceptedTermsId: "terms_789" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(onboarding).toHaveBeenCalledWith(
          { accountType: "business", acceptedTermsId: "terms_789", credentialId: "ramp-bridge", customerId: null },
          database,
          persona,
        );
      });

      it("rejects onboarding for a business credential without bridge", async () => {
        await setBridgeCredential({ bridgeId: null, salt: business });
        const onboarding = vi.spyOn(manteca, "onboarding");

        const response = await appClient.index.$post(
          { json: { provider: "manteca" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not supported" });
        expect(onboarding).not.toHaveBeenCalled();
      });

      it("returns 400 when the business profile is not approved", async () => {
        await setBridgeCredential({ bridgeId: null, salt: business });
        vi.spyOn(bridge, "onboarding").mockRejectedValue(
          new BusinessApplicationError("business account is not complete", "processing"),
        );

        const response = await appClient.index.$post(
          { json: { provider: "bridge", acceptedTermsId: "terms_789" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "processing" });
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each(["email already exists", "not supported account type", "not supported chain id"])(
        "returns 400 for %s",
        async (code) => {
          await setBridgeCredential({ bridgeId: null, salt: business });
          vi.spyOn(bridge, "onboarding").mockRejectedValue(new Error(code));

          const response = await appClient.index.$post(
            { json: { provider: "bridge", acceptedTermsId: "terms_789" } },
            { headers: { "test-credential-id": "ramp-bridge" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code });
          expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error(code), {
            level: "error",
            contexts: { credential: expect.objectContaining({ bridgeId: null, salt: business }) as unknown },
          });
        },
      );

      it("returns 400 when bridge rejects the business payload as unprocessable", async () => {
        await setBridgeCredential({ bridgeId: null, salt: business });
        vi.spyOn(bridge, "onboarding").mockRejectedValue(
          new ServiceError("bridge", 422, "invalid_parameters", "UnprocessableEntityError", "invalid agreement"),
        );

        const response = await appClient.index.$post(
          { json: { provider: "bridge", acceptedTermsId: "terms_789" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not supported" });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 422 }), {
          level: "error",
          contexts: { credential: expect.objectContaining({ bridgeId: null, salt: business }) as unknown },
        });
      });

      it("returns 400 when the bridge terms are missing", async () => {
        const response = await app.request("/", {
          method: "POST",
          headers: { "content-type": "application/json", "test-credential-id": "ramp-test" },
          body: JSON.stringify({ provider: "bridge" }),
        });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({ code: "bad onboarding", legacy: "bad onboarding" });
      });

      it("returns 400 when country is denylisted", async () => {
        vi.spyOn(bridge, "onboarding").mockRejectedValue(new Error("denylisted country"));

        const response = await appClient.index.$post(
          { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "denylisted country" });
      });

      it("returns 400 when bridge is not enabled", async () => {
        vi.spyOn(bridge, "onboarding").mockRejectedValue(new Error("not enabled"));
        vi.spyOn(persona, "getLatestInquiry");

        const response = await appClient.index.$post(
          { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not enabled" });
        expect(persona.getLatestInquiry).not.toHaveBeenCalled();
      });

      it("returns 400 when bridge is not enabled and persona fails", async () => {
        const notEnabled = new Error("not enabled", { cause: "missing fields" });
        const personaError = new Error("persona unavailable");
        vi.spyOn(bridge, "onboarding").mockRejectedValue(notEnabled);
        vi.spyOn(persona, "getLatestInquiry").mockRejectedValue(personaError);

        const response = await appClient.index.$post(
          { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not enabled" });
        const context = {
          level: "error",
          contexts: { credential: expect.objectContaining(bridgeCredential) as unknown },
        };
        expect(vi.mocked(captureException).mock.calls).toStrictEqual([
          [personaError, context],
          [notEnabled, context],
        ]);
      });

      it("fails when fields are missing and persona fails", async () => {
        vi.spyOn(bridge, "onboarding").mockRejectedValue(new Error("missing fields"));
        vi.spyOn(persona, "getLatestInquiry").mockRejectedValue(new Error("persona unavailable"));
        vi.spyOn(persona, "createInquiry");
        vi.spyOn(persona, "resumeInquiry");

        const response = await appClient.index.$post(
          { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(500);
        expect(persona.createInquiry).not.toHaveBeenCalled();
        expect(persona.resumeInquiry).not.toHaveBeenCalled();
      });

      it("rethrows a non-error bridge rejection", async () => {
        vi.spyOn(bridge, "onboarding").mockRejectedValue("unexpected bridge failure");

        await expect(
          appClient.index.$post(
            { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
            { headers: { "test-credential-id": "ramp-bridge" } },
          ),
        ).rejects.toBe("unexpected bridge failure");
        expect(captureException).toHaveBeenCalledExactlyOnceWith("unexpected bridge failure", {
          level: "error",
          contexts: {
            credential: {
              ...bridgeCredential,
              account: deriveAddress(factory, { x: padHex(privateKeyToAddress(padHex("0xbee"))), y: zeroHash }),
            },
          },
        });
      });

      it("returns 400 with new inquiry for invalid address when no existing inquiry", async () => {
        vi.spyOn(bridge, "onboarding").mockRejectedValue(new Error("invalid address"));
        vi.spyOn(persona, "getInquiry").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        vi.spyOn(persona, "createInquiry").mockResolvedValue({
          data: {
            id: "inq_addr_new",
            type: "inquiry" as const,
            attributes: { status: "created" as const, "reference-id": "ramp-test" },
          },
        });
        vi.spyOn(persona, "resumeInquiry").mockResolvedValue({
          data: { id: "inq_addr_new", type: "inquiry" as const },
          meta: { "session-token": "token_addr" },
        });

        const response = await appClient.index.$post(
          { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({
          code: "invalid address",
          inquiryId: "inq_addr_new",
          sessionToken: "token_addr",
        });
        expect(persona.createInquiry).toHaveBeenCalledTimes(1);
        expect(persona.getInquiry).toHaveBeenCalledWith("ramp-test", ADDRESS_TEMPLATE);
      });

      it("resumes existing inquiry for invalid address when inquiry is resumable", async () => {
        vi.spyOn(bridge, "onboarding").mockRejectedValue(new Error("invalid address"));
        vi.spyOn(persona, "getInquiry").mockResolvedValue({
          id: "inq_addr_existing",
          type: "inquiry" as const,
          attributes: { status: "created" as const, "reference-id": "ramp-test" },
        });
        const createInquirySpy = vi.spyOn(persona, "createInquiry");
        vi.spyOn(persona, "resumeInquiry").mockResolvedValue({
          data: { id: "inq_addr_existing", type: "inquiry" as const },
          meta: { "session-token": "token_addr_existing" },
        });

        const response = await appClient.index.$post(
          { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({
          code: "invalid address",
          inquiryId: "inq_addr_existing",
          sessionToken: "token_addr_existing",
        });
        expect(createInquirySpy).not.toHaveBeenCalled();
      });

      it("resumes existing inquiry for invalid address when inquiry is pending", async () => {
        vi.spyOn(bridge, "onboarding").mockRejectedValue(new Error("invalid address"));
        vi.spyOn(persona, "getInquiry").mockResolvedValue({
          id: "inq_addr_pending",
          type: "inquiry" as const,
          attributes: { status: "pending" as const, "reference-id": "ramp-test" },
        });
        const createInquirySpy = vi.spyOn(persona, "createInquiry");
        vi.spyOn(persona, "resumeInquiry").mockResolvedValue({
          data: { id: "inq_addr_pending", type: "inquiry" as const },
          meta: { "session-token": "token_addr_pending" },
        });

        const response = await appClient.index.$post(
          { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({
          code: "invalid address",
          inquiryId: "inq_addr_pending",
          sessionToken: "token_addr_pending",
        });
        expect(createInquirySpy).not.toHaveBeenCalled();
      });

      it("resumes existing inquiry for invalid address when inquiry is expired", async () => {
        vi.spyOn(bridge, "onboarding").mockRejectedValue(new Error("invalid address"));
        vi.spyOn(persona, "getInquiry").mockResolvedValue({
          id: "inq_addr_expired",
          type: "inquiry" as const,
          attributes: { status: "expired" as const, "reference-id": "ramp-test" },
        });
        const createInquirySpy = vi.spyOn(persona, "createInquiry");
        vi.spyOn(persona, "resumeInquiry").mockResolvedValue({
          data: { id: "inq_addr_expired", type: "inquiry" as const },
          meta: { "session-token": "token_addr_expired" },
        });

        const response = await appClient.index.$post(
          { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({
          code: "invalid address",
          inquiryId: "inq_addr_expired",
          sessionToken: "token_addr_expired",
        });
        expect(createInquirySpy).not.toHaveBeenCalled();
      });

      it("creates new inquiry for invalid address when existing inquiry is not resumable", async () => {
        vi.spyOn(bridge, "onboarding").mockRejectedValue(new Error("invalid address"));
        vi.spyOn(persona, "getInquiry").mockResolvedValue({
          id: "inq_addr_approved",
          type: "inquiry" as const,
          attributes: { status: "approved" as const, "reference-id": "ramp-test" },
        });
        vi.spyOn(persona, "createInquiry").mockResolvedValue({
          data: {
            id: "inq_addr_fresh",
            type: "inquiry" as const,
            attributes: { status: "created" as const, "reference-id": "ramp-test" },
          },
        });
        vi.spyOn(persona, "resumeInquiry").mockResolvedValue({
          data: { id: "inq_addr_fresh", type: "inquiry" as const },
          meta: { "session-token": "token_addr_fresh" },
        });

        const response = await appClient.index.$post(
          { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({
          code: "invalid address",
          inquiryId: "inq_addr_fresh",
          sessionToken: "token_addr_fresh",
        });
        expect(persona.createInquiry).toHaveBeenCalledTimes(1);
      });

      it.each([new Error("missing fields"), new Error("not enabled", { cause: "missing fields" })])(
        "returns pending for $message while persona updates the account",
        async (error) => {
          vi.spyOn(bridge, "onboarding").mockRejectedValue(error);
          vi.spyOn(persona, "getLatestInquiry").mockResolvedValue({
            id: "inq_basic",
            type: "inquiry" as const,
            attributes: {
              status: "approved",
              "reference-id": "ramp-test",
              "decisioned-at": new Date(Date.now() - 120_000).toISOString(),
            },
          });
          vi.spyOn(persona, "createInquiry");

          const response = await appClient.index.$post(
            { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual({ code: "pending" });
          expect(persona.getLatestInquiry).toHaveBeenCalledExactlyOnceWith("ramp-test", PANDA_TEMPLATE);
          expect(persona.createInquiry).not.toHaveBeenCalled();
          expect(captureException).not.toHaveBeenCalled();
        },
      );

      it.each([
        ["expired", undefined, 120_000],
        ["expired", "pp", 120_000],
        ["approved", "wp", 120_000],
        ["approved", undefined, 120_000],
        ["approved", "pp", 600_000],
      ] as const)(
        "returns 400 with an id class inquiry for no document when latest is %s with %s decisioned %i ms ago",
        async (status, idClass, age) => {
          vi.spyOn(bridge, "onboarding").mockRejectedValue(new Error("no document"));
          vi.spyOn(persona, "getLatestInquiry").mockResolvedValue({
            id: "inq_doc_old",
            type: "inquiry" as const,
            attributes: {
              status,
              "reference-id": "ramp-test",
              "decisioned-at": new Date(Date.now() - age).toISOString(),
              fields: { "selected-id-class-1": idClass },
            },
          });
          vi.spyOn(persona, "createInquiry").mockResolvedValue({
            data: {
              id: "inq_doc_new",
              type: "inquiry" as const,
              attributes: { status: "created" as const, "reference-id": "ramp-test" },
            },
          });
          vi.spyOn(persona, "resumeInquiry").mockImplementation((id) =>
            Promise.resolve({ data: { id, type: "inquiry" as const }, meta: { "session-token": "token_doc" } }),
          );

          const response = await appClient.index.$post(
            { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({
            code: "no document",
            inquiryId: status === "expired" ? "inq_doc_old" : "inq_doc_new",
            sessionToken: "token_doc",
          });
          expect(persona.getLatestInquiry).toHaveBeenCalledWith("ramp-test", MANTECA_TEMPLATE_WITH_ID_CLASS);
          expect(persona.createInquiry).toHaveBeenCalledTimes(status === "expired" ? 0 : 1);
          expect(captureException).toHaveBeenCalledExactlyOnceWith(
            ...noDocumentCapture({ id: "inq_doc_old", status, idClass }, status === "approved" && idClass === "pp"),
          );
        },
      );

      it.each(["completed", "needs_review"] as const)(
        "returns pending for no document when id class inquiry is %s",
        async (status) => {
          vi.spyOn(bridge, "onboarding").mockRejectedValue(new Error("no document"));
          vi.spyOn(persona, "getLatestInquiry").mockResolvedValue({
            id: "inq_doc_done",
            type: "inquiry" as const,
            attributes: { status, "reference-id": "ramp-test" },
          });
          vi.spyOn(persona, "createInquiry");
          vi.spyOn(persona, "resumeInquiry");

          const response = await appClient.index.$post(
            { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual({ code: "pending" });
          expect(persona.createInquiry).not.toHaveBeenCalled();
          expect(persona.resumeInquiry).not.toHaveBeenCalled();
          expect(captureException).not.toHaveBeenCalled();
        },
      );

      it("returns pending for no document while persona adds an approved bridge class", async () => {
        vi.spyOn(bridge, "onboarding").mockRejectedValue(new Error("no document"));
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValue({
          id: "inq_doc_approved",
          type: "inquiry" as const,
          attributes: {
            status: "approved" as const,
            "reference-id": "ramp-test",
            "decisioned-at": new Date(Date.now() - 120_000).toISOString(),
            fields: { "selected-id-class-1": "pp" },
          },
        });
        vi.spyOn(persona, "createInquiry");
        vi.spyOn(persona, "resumeInquiry");

        const response = await appClient.index.$post(
          { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "pending" });
        expect(persona.createInquiry).not.toHaveBeenCalled();
        expect(persona.resumeInquiry).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 400 with new id class inquiry for no document when none exists", async () => {
        vi.spyOn(bridge, "onboarding").mockRejectedValue(new Error("no document"));
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        vi.spyOn(persona, "getFailedInquiries");
        vi.spyOn(persona, "createInquiry").mockResolvedValue({
          data: {
            id: "inq_doc_first",
            type: "inquiry" as const,
            attributes: { status: "created" as const, "reference-id": "ramp-test" },
          },
        });
        vi.spyOn(persona, "resumeInquiry").mockResolvedValue({
          data: { id: "inq_doc_first", type: "inquiry" as const },
          meta: { "session-token": "token_doc_first" },
        });

        const response = await appClient.index.$post(
          { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({
          code: "no document",
          inquiryId: "inq_doc_first",
          sessionToken: "token_doc_first",
        });
        expect(persona.getLatestInquiry).toHaveBeenCalledExactlyOnceWith("ramp-test", MANTECA_TEMPLATE_WITH_ID_CLASS);
        expect(persona.getFailedInquiries).not.toHaveBeenCalled();
        expect(persona.createInquiry).toHaveBeenCalledExactlyOnceWith("ramp-test", MANTECA_TEMPLATE_WITH_ID_CLASS);
        expect(persona.resumeInquiry).toHaveBeenCalledExactlyOnceWith("inq_doc_first");
        expect(captureException).toHaveBeenCalledExactlyOnceWith(
          ...noDocumentCapture({ id: undefined, status: undefined, idClass: undefined }),
        );
      });

      it("returns failed for no document when id class inquiry is declined", async () => {
        vi.spyOn(bridge, "onboarding").mockRejectedValue(new Error("no document"));
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValue({
          id: "inq_doc_declined",
          type: "inquiry" as const,
          attributes: { status: "declined" as const, "reference-id": "ramp-test" },
        });
        const createInquiry = vi.spyOn(persona, "createInquiry");

        const response = await appClient.index.$post(
          { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "failed" });
        expect(createInquiry).not.toHaveBeenCalled();
        expect(captureException).toHaveBeenCalledExactlyOnceWith(
          ...noDocumentCapture({ id: "inq_doc_declined", status: "declined", idClass: undefined }),
        );
      });

      it("returns 400 with new id class inquiry for no document when failed inquiries are below the limit", async () => {
        const failed = {
          id: "inq_doc_failed",
          type: "inquiry" as const,
          attributes: { status: "failed" as const, "reference-id": "ramp-test" },
        };
        vi.spyOn(bridge, "onboarding").mockRejectedValue(new Error("no document"));
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValue(failed);
        vi.spyOn(persona, "getFailedInquiries").mockResolvedValue([failed]);
        vi.spyOn(persona, "createInquiry").mockResolvedValue({
          data: {
            id: "inq_doc_retry",
            type: "inquiry" as const,
            attributes: { status: "created" as const, "reference-id": "ramp-test" },
          },
        });
        vi.spyOn(persona, "resumeInquiry").mockResolvedValue({
          data: { id: "inq_doc_retry", type: "inquiry" as const },
          meta: { "session-token": "token_doc_retry" },
        });

        const response = await appClient.index.$post(
          { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({
          code: "no document",
          inquiryId: "inq_doc_retry",
          sessionToken: "token_doc_retry",
        });
        expect(persona.getFailedInquiries).toHaveBeenCalledExactlyOnceWith(
          "ramp-test",
          MANTECA_TEMPLATE_WITH_ID_CLASS,
          3,
        );
        expect(persona.createInquiry).toHaveBeenCalledExactlyOnceWith("ramp-test", MANTECA_TEMPLATE_WITH_ID_CLASS);
        expect(persona.resumeInquiry).toHaveBeenCalledExactlyOnceWith("inq_doc_retry");
        expect(captureException).toHaveBeenCalledExactlyOnceWith(
          ...noDocumentCapture({ id: "inq_doc_failed", status: "failed", idClass: undefined }),
        );
      });

      it("returns failed for no document when failed id class inquiries reach the limit", async () => {
        const failed = {
          id: "inq_doc_failed",
          type: "inquiry" as const,
          attributes: { status: "failed" as const, "reference-id": "ramp-test" },
        };
        vi.spyOn(bridge, "onboarding").mockRejectedValue(new Error("no document"));
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValue(failed);
        vi.spyOn(persona, "getFailedInquiries").mockResolvedValue([failed, failed, failed]);
        vi.spyOn(persona, "createInquiry");
        vi.spyOn(persona, "resumeInquiry");

        const response = await appClient.index.$post(
          { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "failed" });
        expect(persona.getFailedInquiries).toHaveBeenCalledExactlyOnceWith(
          "ramp-test",
          MANTECA_TEMPLATE_WITH_ID_CLASS,
          3,
        );
        expect(persona.createInquiry).not.toHaveBeenCalled();
        expect(persona.resumeInquiry).not.toHaveBeenCalled();
        expect(captureException).toHaveBeenCalledExactlyOnceWith(
          ...noDocumentCapture({ id: "inq_doc_failed", status: "failed", idClass: undefined }),
        );
      });

      it.each(["approved", "failed"] as const)(
        "returns 400 with new basic inquiry for missing fields when latest is %s",
        async (status) => {
          vi.spyOn(bridge, "onboarding").mockRejectedValue(new Error("missing fields"));
          vi.spyOn(persona, "getFailedInquiries").mockResolvedValue([]);
          vi.spyOn(persona, "getInquiry");
          vi.spyOn(persona, "getLatestInquiry").mockResolvedValue({
            id: "inq_basic_old",
            type: "inquiry" as const,
            attributes: { status, "reference-id": "ramp-test" },
          });
          vi.spyOn(persona, "createInquiry").mockResolvedValue({
            data: {
              id: "inq_basic_new",
              type: "inquiry" as const,
              attributes: { status: "created" as const, "reference-id": "ramp-test" },
            },
          });
          vi.spyOn(persona, "resumeInquiry").mockResolvedValue({
            data: { id: "inq_basic_new", type: "inquiry" as const },
            meta: { "session-token": "token_basic" },
          });

          const response = await appClient.index.$post(
            { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({
            code: "missing fields",
            inquiryId: "inq_basic_new",
            sessionToken: "token_basic",
          });
          expect(persona.getLatestInquiry).toHaveBeenCalledExactlyOnceWith("ramp-test", PANDA_TEMPLATE);
          expect(persona.getInquiry).not.toHaveBeenCalled();
          expect(captureException).not.toHaveBeenCalled();
          expect(persona.createInquiry).toHaveBeenCalledExactlyOnceWith("ramp-test", PANDA_TEMPLATE);
          expect(persona.resumeInquiry).toHaveBeenCalledExactlyOnceWith("inq_basic_new");
        },
      );

      it("returns failed for missing fields when latest basic inquiry is declined", async () => {
        vi.spyOn(bridge, "onboarding").mockRejectedValue(new Error("missing fields"));
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValue({
          id: "inq_basic_declined",
          type: "inquiry" as const,
          attributes: { status: "declined", "reference-id": "ramp-test" },
        });
        vi.spyOn(persona, "getFailedInquiries");
        vi.spyOn(persona, "createInquiry");
        vi.spyOn(persona, "resumeInquiry");

        const response = await appClient.index.$post(
          { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "failed" });
        expect(persona.getFailedInquiries).not.toHaveBeenCalled();
        expect(persona.createInquiry).not.toHaveBeenCalled();
        expect(persona.resumeInquiry).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns failed for missing fields when failed basic inquiries reach the limit", async () => {
        const failed = {
          id: "inq_basic_failed",
          type: "inquiry" as const,
          attributes: { status: "failed" as const, "reference-id": "ramp-test" },
        };
        vi.spyOn(bridge, "onboarding").mockRejectedValue(new Error("missing fields"));
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValue(failed);
        vi.spyOn(persona, "getFailedInquiries").mockResolvedValue([failed, failed, failed]);
        vi.spyOn(persona, "createInquiry");
        vi.spyOn(persona, "resumeInquiry");

        const response = await appClient.index.$post(
          { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "failed" });
        expect(persona.getFailedInquiries).toHaveBeenCalledExactlyOnceWith("ramp-test", PANDA_TEMPLATE, 3);
        expect(persona.createInquiry).not.toHaveBeenCalled();
        expect(persona.resumeInquiry).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 400 with new basic inquiry for missing fields when none exists", async () => {
        vi.spyOn(bridge, "onboarding").mockRejectedValue(new Error("missing fields"));
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        vi.spyOn(persona, "createInquiry").mockResolvedValue({
          data: {
            id: "inq_basic_first",
            type: "inquiry" as const,
            attributes: { status: "created" as const, "reference-id": "ramp-test" },
          },
        });
        vi.spyOn(persona, "resumeInquiry").mockResolvedValue({
          data: { id: "inq_basic_first", type: "inquiry" as const },
          meta: { "session-token": "token_basic_first" },
        });

        const response = await appClient.index.$post(
          { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({
          code: "missing fields",
          inquiryId: "inq_basic_first",
          sessionToken: "token_basic_first",
        });
        expect(persona.getLatestInquiry).toHaveBeenCalledExactlyOnceWith("ramp-test", PANDA_TEMPLATE);
        expect(persona.createInquiry).toHaveBeenCalledExactlyOnceWith("ramp-test", PANDA_TEMPLATE);
        expect(persona.resumeInquiry).toHaveBeenCalledExactlyOnceWith("inq_basic_first");
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each(["created", "pending", "expired"] as const)(
        "resumes latest basic inquiry for missing fields when it is %s",
        async (status) => {
          vi.spyOn(bridge, "onboarding").mockRejectedValue(new Error("missing fields"));
          vi.spyOn(persona, "getLatestInquiry").mockResolvedValue({
            id: "inq_basic_open",
            type: "inquiry" as const,
            attributes: { status, "reference-id": "ramp-test" },
          });
          vi.spyOn(persona, "createInquiry");
          vi.spyOn(persona, "resumeInquiry").mockResolvedValue({
            data: { id: "inq_basic_open", type: "inquiry" as const },
            meta: { "session-token": "token_basic_open" },
          });

          const response = await appClient.index.$post(
            { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({
            code: "missing fields",
            inquiryId: "inq_basic_open",
            sessionToken: "token_basic_open",
          });
          expect(persona.createInquiry).not.toHaveBeenCalled();
          expect(persona.resumeInquiry).toHaveBeenCalledExactlyOnceWith("inq_basic_open");
          expect(captureException).not.toHaveBeenCalled();
        },
      );

      it.each(["completed", "needs_review"] as const)(
        "returns pending for missing fields when latest basic inquiry is %s",
        async (status) => {
          vi.spyOn(bridge, "onboarding").mockRejectedValue(new Error("missing fields"));
          vi.spyOn(persona, "getLatestInquiry").mockResolvedValue({
            id: "inq_basic_done",
            type: "inquiry" as const,
            attributes: { status, "reference-id": "ramp-test" },
          });
          vi.spyOn(persona, "createInquiry");
          vi.spyOn(persona, "resumeInquiry");

          const response = await appClient.index.$post(
            { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual({ code: "pending" });
          expect(persona.createInquiry).not.toHaveBeenCalled();
          expect(persona.resumeInquiry).not.toHaveBeenCalled();
          expect(captureException).not.toHaveBeenCalled();
        },
      );

      it("onboards with the same terms after pending basic inquiry is approved", async () => {
        vi.spyOn(bridge, "onboarding")
          .mockRejectedValueOnce(new Error("missing fields"))
          .mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValueOnce({
          id: "inq_basic_done",
          type: "inquiry" as const,
          attributes: { status: "completed" as const, "reference-id": "ramp-test" },
        });

        const pending = await appClient.index.$post(
          { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );
        const approved = await appClient.index.$post(
          { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(pending.status).toBe(200);
        await expect(pending.json()).resolves.toStrictEqual({ code: "pending" });
        expect(approved.status).toBe(200);
        await expect(approved.json()).resolves.toStrictEqual({ code: "ok" });
        expect(bridge.onboarding).toHaveBeenCalledTimes(2);
        expect(bridge.onboarding).toHaveBeenLastCalledWith(
          { accountType: "consumer", acceptedTermsId: "terms_123", credentialId: "ramp-test", customerId: null },
          database,
          persona,
        );
      });

      it("returns 500 on unknown bridge error", async () => {
        vi.spyOn(bridge, "onboarding").mockRejectedValue(
          new HTTPException(500, { message: "unexpected bridge failure" }),
        );

        const response = await appClient.index.$post(
          { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
      });

      it("returns 400 for no credential", async () => {
        const response = await appClient.index.$post(
          { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
          { headers: { "test-credential-id": "non-existent" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no credential" });
      });
    });
  });

  describe("pay", () => {
    const settlement = parse(Address, padHex("0x5e7", { size: 20 }));
    const code = "8d0f05d6-fb17-4adc-8003-de9a0ec9c77a";
    const userOpHash = padHex("0x7a3", { size: 32 });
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
    const synthetic = {
      id: "synthetic",
      numberId: "70009",
      externalId: userOpHash,
      status: "STARTING" as const,
      type: "QR3_PAYMENT",
    };

    function post(locked: Awaited<ReturnType<typeof manteca.lockPayment>> = lock) {
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
      vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce(locked);
      vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");
      vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);
      return appClient.pay.$post({ json: { pay: "qr3" } }, { headers: { "test-credential-id": "ramp-test" } });
    }

    it("returns 400 for no credential", async () => {
      const response = await appClient.pay.$post(
        { json: { pay: "qr3" } },
        { headers: { "test-credential-id": "non-existent" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "no credential" });
    });

    describe("lock", () => {
      beforeEach(() => {
        vi.spyOn(manteca, "getPaymentDestination").mockImplementation((destination) =>
          Promise.resolve({ paymentAsset: destination === brazilian ? "BRL" : "ARS" }),
        );
      });

      it("locks a currency only manteca knows about", async () => {
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttributes } as unknown as Span);
        vi.mocked(manteca.getPaymentDestination).mockResolvedValueOnce({
          paymentAsset: "VES",
          paymentExchange: "VENEZUELA",
        });
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(holder([["id", "BR", "123456789"]]));
        const lockPayment = vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({
          ...lock,
          userExternalId: "Exactly-venezuela",
          paymentAsset: "VES",
          sender: { legalId: "123456789" },
        });
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");
        const getSettlement = vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);

        const response = await appClient.pay.$post(
          { json: { pay: "pagomovil" } }, // cspell:ignore pagomovil
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          code,
          nonceKey: "0x65786100000000008d0f05d6fb174adc8003de9a0ec9c77a",
          amount: "2.44921774",
          expireAt: lock.expireAt,
          recipient: "Ricardo Fort",
          receiver: settlement,
          asset: "VES",
          assetAmount: "1706.37",
        });
        expect(manteca.getPaymentDestination).toHaveBeenCalledExactlyOnceWith("pagomovil");
        expect(lockPayment).toHaveBeenCalledExactlyOnceWith({
          paymentDestination: "pagomovil",
          against: "USDC",
          sender: { legalIdNationality: "BR", legalId: "123456789", name: "Jane", surname: "Doe" },
        });
        expect(getSettlement).toHaveBeenCalledExactlyOnceWith("VES");
        expect(setAttributes).toHaveBeenCalledExactlyOnceWith({
          "pay.input": undefined,
          "pay.asset": "VES",
          "pay.exchange": "VENEZUELA",
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        [400, '{"code":"invalid pay"}', new Error("invalid pay")],
        [500, "Internal Server Error", new Error("manteca down")],
      ])("returns %i without locking when the destination read fails", async (status, body, error) => {
        vi.mocked(manteca.getPaymentDestination).mockRejectedValueOnce(error);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(status);
        await expect(response.text()).resolves.toBe(body);
        expect(lockPayment).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 400 for a business account", async () => {
        await setBridgeCredential({ salt: business });
        const getAccount = vi.spyOn(persona, "getAccount");
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not supported" });
        expect(getAccount).not.toHaveBeenCalled();
        expect(lockPayment).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("locks with the persona dni as sender", async () => {
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan)
          .mockReturnValueOnce({ setAttributes } as unknown as Span)
          .mockReturnValueOnce({ setAttributes } as unknown as Span);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        const lockPayment = vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce(lock);
        const getMinimum = vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");
        vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          code,
          nonceKey: "0x65786100000000008d0f05d6fb174adc8003de9a0ec9c77a",
          amount: "2.44921774",
          expireAt: lock.expireAt,
          recipient: "Ricardo Fort",
          receiver: settlement,
          asset: "ARS",
          assetAmount: "1706.37",
        });
        expect(lockPayment).toHaveBeenCalledWith({
          paymentDestination: "qr3",
          against: "USDC",
          sender: { legalIdNationality: "AR", legalId: "30123456", name: "Jane", surname: "Doe" },
        });
        expect(manteca.getSettlement).toHaveBeenCalledWith("ARS");
        expect(getMinimum).toHaveBeenCalledExactlyOnceWith();
        expect(setAttributes).toHaveBeenCalledTimes(2);
        expect(setAttributes).toHaveBeenNthCalledWith(1, {
          "pay.input": undefined,
          "pay.asset": "ARS",
          "pay.exchange": undefined,
        });
        expect(setAttributes).toHaveBeenNthCalledWith(2, {
          "pay.attempts": 1,
          "pay.code": code,
          "pay.asset": "ARS",
          "pay.amount": "1706.37",
          "pay.price": "696.70000000",
          "pay.usdc": "2.44921774",
          "pay.expiry": lock.expireAt,
        });
      });

      it("sends the payment root span with the lock code as its trace", async () => {
        const ended: Span[] = [];
        const off = getClient()?.on("spanEnd", (span) => ended.push(span));
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce(lock);
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");
        vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);

        const [request, status] = await startSpan({ name: "lock request" }, async (span) => {
          const response = await appClient.pay.$post(
            { json: { pay: "qr3" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );
          return [span, response.status] as const;
        });
        off?.();

        expect(status).toBe(200);
        const { traceId, spanId } = request.spanContext();
        expect(ended.map((span) => spanToJSON(span)).find(({ description }) => description === "pay")).toMatchObject({
          trace_id: "8d0f05d6fb174adc8003de9a0ec9c77a",
          span_id: "8003de9a0ec9c77a",
          parent_span_id: undefined,
          op: "pay",
          status: "ok",
          data: expect.objectContaining({
            "pay.code": code,
            "pay.asset": "ARS",
            "pay.amount": "1706.37",
            "pay.usdc": "2.44921774",
            "pay.expiry": lock.expireAt,
          }) as unknown,
          links: [{ trace_id: traceId, span_id: spanId, sampled: true, attributes: { "sentry.link.type": "request" } }],
        });
        expect(spanToJSON(request).links).toStrictEqual([
          {
            trace_id: "8d0f05d6fb174adc8003de9a0ec9c77a",
            span_id: "8003de9a0ec9c77a",
            sampled: true,
            attributes: { "sentry.link.type": "pay" },
          },
        ]);
        expect(logger.info).toHaveBeenCalledExactlyOnceWith("pay lock", {
          "pay.code": code,
          "pay.asset": "ARS",
          "pay.amount": "1706.37",
          "pay.usdc": "2.44921774",
          "pay.expiry": lock.expireAt,
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("locks at the minimum order", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, paymentAgainstAmount: "0.10000000" });
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");
        vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          code,
          nonceKey: "0x65786100000000008d0f05d6fb174adc8003de9a0ec9c77a",
          amount: "0.10000000",
          expireAt: lock.expireAt,
          recipient: "Ricardo Fort",
          receiver: settlement,
          asset: "ARS",
          assetAmount: "1706.37",
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 400 when the lock is below the minimum order", async () => {
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan)
          .mockReturnValueOnce({ setAttributes } as unknown as Span)
          .mockReturnValueOnce({ setAttributes } as unknown as Span);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, paymentAgainstAmount: "0.05839416" });
        const getMinimum = vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");
        vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "invalid order size" });
        expect(getMinimum).toHaveBeenCalledExactlyOnceWith();
        expect(logger.info).not.toHaveBeenCalledWith("pay lock", expect.anything());
        expect(captureException).not.toHaveBeenCalled();
        expect(setAttributes).toHaveBeenCalledTimes(2);
        expect(setAttributes).toHaveBeenNthCalledWith(1, {
          "pay.input": undefined,
          "pay.asset": "ARS",
          "pay.exchange": undefined,
        });
        expect(setAttributes).toHaveBeenNthCalledWith(2, {
          "pay.attempts": 1,
          "pay.code": code,
          "pay.asset": "ARS",
          "pay.amount": "1706.37",
          "pay.price": "696.70000000",
          "pay.usdc": "0.05839416",
          "pay.expiry": lock.expireAt,
        });
      });

      it("returns 503 when the minimum is unavailable", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, paymentAgainstAmount: "0.05839416" });
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
        vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(503);
        await expect(response.json()).resolves.toStrictEqual({ code: "no quote" });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 206 when the destination has no amount", async () => {
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan)
          .mockReturnValueOnce({ setAttributes } as unknown as Span)
          .mockReturnValueOnce({ setAttributes } as unknown as Span);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        const { paymentPrice: _, ...unpriced } = lock;
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({
          ...unpriced,
          code: "",
          paymentAssetAmount: "0",
          paymentAgainstAmount: "0",
        });
        const getMinimum = vi.spyOn(manteca, "getMinimum");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3manualamount" } }, // cspell:ignore manualamount
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(206);
        await expect(response.json()).resolves.toStrictEqual({ recipient: "Ricardo Fort", asset: "ARS" });
        expect(getMinimum).not.toHaveBeenCalled();
        expect(setAttributes).toHaveBeenCalledTimes(2);
        expect(setAttributes).toHaveBeenNthCalledWith(1, {
          "pay.input": undefined,
          "pay.asset": "ARS",
          "pay.exchange": undefined,
        });
        expect(setAttributes).toHaveBeenNthCalledWith(2, {
          "pay.attempts": 1,
          "pay.code": "",
          "pay.asset": "ARS",
          "pay.amount": "0",
          "pay.price": undefined,
          "pay.usdc": "0",
          "pay.expiry": lock.expireAt,
        });
      });

      it("fails without payment instructions when the settlement is missing", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce(lock);
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");
        vi.spyOn(manteca, "getSettlement").mockRejectedValueOnce(new Error("missing settlement"));

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
      });

      it("returns 206 with the price when the destination has no amount", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({
          ...lock,
          code: "",
          paymentAssetAmount: "0",
          paymentAgainstAmount: "0",
        });

        const response = await appClient.pay.$post(
          { json: { pay: "qr3manualamount" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(206);
        await expect(response.json()).resolves.toStrictEqual({
          recipient: "Ricardo Fort",
          asset: "ARS",
          price: "696.70000000",
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 400 for a lock without a currency code", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, paymentAsset: "USDC" });
        const getSettlement = vi.spyOn(manteca, "getSettlement");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not supported currency" });
        expect(getSettlement).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 400 for a destination without amount nor currency code", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, code: "", paymentAsset: "USDC" });

        const response = await appClient.pay.$post(
          { json: { pay: "qr3manualamount" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not supported currency" });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 400 for a destination in a currency that isn't a code before picking a document", async () => {
        vi.mocked(manteca.getPaymentDestination).mockResolvedValueOnce({ paymentAsset: "USDC" });
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(holder([]));
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not supported currency" });
        expect(lockPayment).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 400 for a destination in a country manteca has not enabled", async () => {
        vi.mocked(manteca.getPaymentDestination).mockResolvedValueOnce({ paymentAsset: "PEN" });
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(holder([["id", "AR", "30123456"]]));
        const lockPayment = vi.spyOn(manteca, "lockPayment").mockRejectedValueOnce(new Error("not supported currency"));
        const getSettlement = vi.spyOn(manteca, "getSettlement");

        const response = await appClient.pay.$post(
          { json: { pay: peruvian } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not supported currency" });
        expect(manteca.getPaymentDestination).toHaveBeenCalledExactlyOnceWith(peruvian);
        expect(lockPayment).toHaveBeenCalledExactlyOnceWith({
          paymentDestination: peruvian,
          against: "USDC",
          sender: { legalIdNationality: "AR", legalId: "30123456", name: "Jane", surname: "Doe" },
        });
        expect(getSettlement).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 400 without a persona account before reading the destination", async () => {
        const getAccount = vi.spyOn(persona, "getAccount").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "hello" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no persona account" });
        expect(getAccount).toHaveBeenCalledExactlyOnceWith("ramp-test", "basic");
        expect(manteca.getPaymentDestination).not.toHaveBeenCalled();
        expect(lockPayment).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 400 without a persona account", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no persona account" });
        expect(lockPayment).not.toHaveBeenCalled();
      });

      it("returns 400 with a persona account without kyc", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ data: [startedAccount] }));
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no persona account" });
        expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
          `${env.PERSONA_URL}/accounts?page[size]=1&filter[reference-id]=ramp-test`,
          expect.objectContaining({ method: "GET" }),
        );
        expect(lockPayment).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("fails when persona fails", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("internal", { status: 500 }));
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
        expect(lockPayment).not.toHaveBeenCalled();
      });

      it.each(["invalid amount", "invalid pay", "not supported currency", "payer rejected"])(
        "returns 400 with %s",
        async (error) => {
          const setAttributes = vi.fn<Span["setAttributes"]>();
          vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttributes } as unknown as Span);
          vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
          const lockPayment = vi.spyOn(manteca, "lockPayment").mockRejectedValueOnce(new Error(error));
          const getSettlement = vi.spyOn(manteca, "getSettlement");

          const response = await appClient.pay.$post(
            { json: { pay: "qr3", amount: "0" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code: error });
          expect(lockPayment).toHaveBeenCalledOnce();
          expect(getSettlement).not.toHaveBeenCalled();
          expect(captureException).not.toHaveBeenCalled();
          expect(setAttributes).toHaveBeenCalledExactlyOnceWith({
            "pay.input": "0",
            "pay.asset": "ARS",
            "pay.exchange": undefined,
          });
        },
      );

      it("returns 400 with a pay longer than 512 characters", async () => {
        const getAccount = vi.spyOn(persona, "getAccount");
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "0".repeat(513) } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({ code: "bad pay" });
        expect(getAccount).not.toHaveBeenCalled();
        expect(manteca.getPaymentDestination).not.toHaveBeenCalled();
        expect(lockPayment).not.toHaveBeenCalled();
      });

      it("returns 400 with a pay that is not a well formed string", async () => {
        const getAccount = vi.spyOn(persona, "getAccount");
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3\uD800" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({ code: "bad pay" });
        expect(getAccount).not.toHaveBeenCalled();
        expect(manteca.getPaymentDestination).not.toHaveBeenCalled();
        expect(lockPayment).not.toHaveBeenCalled();
      });

      it("returns 400 with an empty amount", async () => {
        const getAccount = vi.spyOn(persona, "getAccount");
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3", amount: "" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({ code: "bad pay" });
        expect(getAccount).not.toHaveBeenCalled();
        expect(lockPayment).not.toHaveBeenCalled();
      });

      it("returns 400 without a national id", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(passportAccount);
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no document", asset: "ARS" });
        expect(lockPayment).not.toHaveBeenCalled();
      });

      it.each([
        ["a national id issued outside argentina", [["id", "BR", "30123456"]], "BR"],
        [
          "an argentine national id over a newer one of another country",
          [
            ["id", "AR", "30123456"],
            ["id", "UY", "41234567"],
          ],
          "AR",
        ],
      ] as const)("locks an argentine destination with %s", async (_, documents, nationality) => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(holder(documents));
        const lockPayment = vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce(lock);
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");
        const getSettlement = vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);

        const response = await appClient.pay.$post(
          { json: { pay: argentine } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          code,
          nonceKey: "0x65786100000000008d0f05d6fb174adc8003de9a0ec9c77a",
          amount: "2.44921774",
          expireAt: lock.expireAt,
          recipient: "Ricardo Fort",
          receiver: settlement,
          asset: "ARS",
          assetAmount: "1706.37",
        });
        expect(lockPayment).toHaveBeenCalledExactlyOnceWith({
          paymentDestination: argentine,
          against: "USDC",
          sender: { legalIdNationality: nationality, legalId: "30123456", name: "Jane", surname: "Doe" },
        });
        expect(getSettlement).toHaveBeenCalledExactlyOnceWith("ARS");
        expect(captureException).not.toHaveBeenCalled();
      });

      it("locks with the next document when manteca rejects the payer", async () => {
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan)
          .mockReturnValueOnce({ setAttributes } as unknown as Span)
          .mockReturnValueOnce({ setAttributes } as unknown as Span);
        vi.mocked(manteca.getPaymentDestination).mockResolvedValueOnce({ paymentAsset: "PEN" });
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(
          holder([
            ["pp", "AR", "AAA123456"],
            ["id", "AR", "30123456"],
            ["id", "PE", "41234567"],
          ]),
        );
        const lockPayment = vi
          .spyOn(manteca, "lockPayment")
          .mockRejectedValueOnce(new Error("payer rejected", { cause: "RESTRICTED_NATIONALITY" }))
          .mockResolvedValueOnce({ ...lock, paymentAsset: "PEN" });
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");
        const getSettlement = vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);

        const response = await appClient.pay.$post(
          { json: { pay: "pe" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          code,
          nonceKey: "0x65786100000000008d0f05d6fb174adc8003de9a0ec9c77a",
          amount: "2.44921774",
          expireAt: lock.expireAt,
          recipient: "Ricardo Fort",
          receiver: settlement,
          asset: "PEN",
          assetAmount: "1706.37",
        });
        expect(lockPayment.mock.calls).toStrictEqual([
          [
            {
              paymentDestination: "pe",
              amount: undefined,
              against: "USDC",
              sender: { legalIdNationality: "PE", legalId: "41234567", name: "Jane", surname: "Doe" },
            },
          ],
          [
            {
              paymentDestination: "pe",
              amount: undefined,
              against: "USDC",
              sender: { legalIdNationality: "AR", legalId: "30123456", name: "Jane", surname: "Doe" },
            },
          ],
        ]);
        expect(setAttributes).toHaveBeenCalledWith(expect.objectContaining({ "pay.attempts": 2, "pay.code": code }));
        expect(getSettlement).toHaveBeenCalledExactlyOnceWith("PEN");
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        [400, '{"code":"payer rejected"}', new Error("payer rejected", { cause: "INVALID_LEGAL_ID" }), 3],
        [400, '{"code":"payer rejected"}', new Error("payer rejected", { cause: "PAYER_BLOCKED" }), 1],
        [400, '{"code":"payer rejected"}', new Error("payer rejected", { cause: "PAYER_NAME_MISMATCH" }), 1],
        [500, "Internal Server Error", new Error("manteca down"), 1],
      ])("returns %i when manteca fails the lock with %s", async (status, body, error, attempts) => {
        vi.mocked(manteca.getPaymentDestination).mockResolvedValueOnce({ paymentAsset: "PEN" });
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(
          holder([
            ["pp", "AR", "AAA123456"],
            ["id", "AR", "30123456"],
            ["id", "PE", "41234567"],
          ]),
        );
        const lockPayment = vi.spyOn(manteca, "lockPayment").mockRejectedValue(error);
        const getSettlement = vi.spyOn(manteca, "getSettlement");

        const response = await appClient.pay.$post(
          { json: { pay: "pe" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(status);
        await expect(response.text()).resolves.toBe(body);
        expect(lockPayment).toHaveBeenCalledTimes(attempts);
        expect(lockPayment).toHaveBeenLastCalledWith({
          paymentDestination: "pe",
          against: "USDC",
          sender: {
            legalIdNationality: attempts === 1 ? "PE" : "AR",
            legalId: attempts === 1 ? "41234567" : "AAA123456",
            name: "Jane",
            surname: "Doe",
          },
        });
        expect(getSettlement).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        [
          "the national id of any country over an argentine passport",
          [
            ["pp", "AR", "AAA123456"],
            ["id", "UY", "41234567"],
          ],
          { legalIdNationality: "UY", legalId: "41234567" },
        ],
        [
          "an argentine national id over a brazilian one",
          [
            ["id", "BR", "123456789"],
            ["id", "AR", "30123456"],
          ],
          { legalIdNationality: "AR", legalId: "30123456" },
        ],
        [
          "an argentine passport without a national id",
          [
            ["pp", "UY", "FZ123456"],
            ["pp", "AR", "AAA123456"],
          ],
          { legalIdNationality: "AR", legalId: "AAA123456" },
        ],
      ] as const)("locks a destination outside argentina with %s", async (_, documents, sender) => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(holder(documents));
        const lockPayment = vi
          .spyOn(manteca, "lockPayment")
          .mockResolvedValueOnce({ ...lock, paymentAsset: "BRL", sender: { legalId: sender.legalId } });
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");
        const getSettlement = vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);

        const response = await appClient.pay.$post(
          { json: { pay: brazilian } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          code,
          nonceKey: "0x65786100000000008d0f05d6fb174adc8003de9a0ec9c77a",
          amount: "2.44921774",
          expireAt: lock.expireAt,
          recipient: "Ricardo Fort",
          receiver: settlement,
          asset: "BRL",
          assetAmount: "1706.37",
        });
        expect(lockPayment).toHaveBeenCalledExactlyOnceWith({
          paymentDestination: brazilian,
          against: "USDC",
          sender: { ...sender, name: "Jane", surname: "Doe" },
        });
        expect(getSettlement).toHaveBeenCalledExactlyOnceWith("BRL");
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        ["an argentine destination without a national id", argentine, "ARS", [["pp", "AR", "AAA123456"]]],
        ["a destination outside argentina without a valid document", brazilian, "BRL", [["visa", "UY", "V123456"]]],
        [
          "a brazilian destination with only a passport of another country",
          brazilian,
          "BRL",
          [["pp", "UY", "FZ123456"]],
        ],
        ["a brazilian destination with only an argentine driver license", brazilian, "BRL", [["dl", "AR", "30123456"]]],
        ["a brazilian destination with only a brazilian national id", brazilian, "BRL", [["id", "BR", "123456789"]]],
      ] as const)("returns 400 for %s", async (_, destination, asset, documents) => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(holder(documents));
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: destination } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no document", asset });
        expect(lockPayment).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        ["an amount", code],
        ["no amount", ""],
      ])("returns 400 when manteca locks %s in a currency the sender cannot pay", async (_, lockCode) => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(holder([["pp", "AR", "FZA123456"]]));
        const lockPayment = vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, code: lockCode });
        const getMinimum = vi.spyOn(manteca, "getMinimum");
        const getSettlement = vi.spyOn(manteca, "getSettlement");

        const response = await appClient.pay.$post(
          { json: { pay: brazilian } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no document", asset: "ARS" });
        expect(lockPayment).toHaveBeenCalledOnce();
        expect(getMinimum).not.toHaveBeenCalled();
        expect(getSettlement).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("locks when manteca locks an argentine currency for a national id of another country", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(
          holder([
            ["id", "AR", "30123456"],
            ["id", "UY", "41234567"],
          ]),
        );
        const lockPayment = vi
          .spyOn(manteca, "lockPayment")
          .mockResolvedValueOnce({ ...lock, sender: { legalId: "41234567" } });
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");
        const getSettlement = vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);

        const response = await appClient.pay.$post(
          { json: { pay: brazilian } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          code,
          nonceKey: "0x65786100000000008d0f05d6fb174adc8003de9a0ec9c77a",
          amount: "2.44921774",
          expireAt: lock.expireAt,
          recipient: "Ricardo Fort",
          receiver: settlement,
          asset: "ARS",
          assetAmount: "1706.37",
        });
        expect(lockPayment).toHaveBeenCalledExactlyOnceWith({
          paymentDestination: brazilian,
          against: "USDC",
          sender: { legalIdNationality: "UY", legalId: "41234567", name: "Jane", surname: "Doe" },
        });
        expect(getSettlement).toHaveBeenCalledExactlyOnceWith("ARS");
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        ["in another case with punctuation", { legalId: "fza-123.456" }],
        ["with its issuing country", { legalId: "FZA123456", legalIdNationality: "AR" }],
        ["with a null issuing country", { legalId: "FZA123456", legalIdNationality: null }],
        ["with an empty issuing country", { legalId: "FZA123456", legalIdNationality: "" }],
      ])("accepts the passport manteca echoes %s", async (_, sender) => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(holder([["pp", "AR", "FZA123456"]]));
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, paymentAsset: "BRL", sender });
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");
        vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);

        const response = await appClient.pay.$post(
          { json: { pay: brazilian } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          code,
          nonceKey: "0x65786100000000008d0f05d6fb174adc8003de9a0ec9c77a",
          amount: "2.44921774",
          expireAt: lock.expireAt,
          recipient: "Ricardo Fort",
          receiver: settlement,
          asset: "BRL",
          assetAmount: "1706.37",
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        ["with a space", { legalId: "FZA 123456" }],
        ["as another number", { legalId: "30123456" }],
        ["from another country", { legalId: "FZA123456", legalIdNationality: "UY" }],
      ])("returns 400 when manteca echoes the passport %s", async (_, echo) => {
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan)
          .mockReturnValueOnce({ setAttributes } as unknown as Span)
          .mockReturnValueOnce({ setAttributes } as unknown as Span)
          .mockReturnValueOnce({ setAttributes } as unknown as Span);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(holder([["pp", "AR", "FZA123456"]]));
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({
          ...lock,
          paymentAsset: "BRL",
          sender: echo,
        });
        const getMinimum = vi.spyOn(manteca, "getMinimum");
        const getSettlement = vi.spyOn(manteca, "getSettlement");

        const response = await appClient.pay.$post(
          { json: { pay: brazilian } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "payer rejected" });
        expect(setAttributes).toHaveBeenCalledTimes(3);
        expect(setAttributes).toHaveBeenNthCalledWith(3, { "pay.rejection": "SENDER_MISMATCH" });
        expect(vi.mocked(captureException).mock.calls).toStrictEqual([
          [
            new Error("pay sender mismatch"),
            { level: "warning", fingerprint: ["pay-payer-rejected", "SENDER_MISMATCH"] },
          ],
        ]);
        expect(getMinimum).not.toHaveBeenCalled();
        expect(getSettlement).not.toHaveBeenCalled();
      });

      it("fails without payment instructions when the lock has no sender", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, sender: undefined });
        const getSettlement = vi.spyOn(manteca, "getSettlement");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
        expect(getSettlement).not.toHaveBeenCalled();
      });

      describe("with recent payments", () => {
        const accepted = {
          paymentRecipientName: "Ricardo Fort",
          paymentRecipientLegalId: "20505736195",
          paymentAssetAmount: "1706.37",
          paymentAsset: "ARS",
          paymentAgainstAmount: "2.44921774",
          paymentPrice: "696.70000000",
        };

        afterEach(() => database.delete(transactions).where(eq(transactions.credentialId, "ramp-test")));

        it("returns 409 for a pending payment to the same recipient", async () => {
          const pending = await save([accepted]);

          const response = await post();

          expect(response.status).toBe(409);
          await expect(response.json()).resolves.toStrictEqual({ code: "payment pending", userOpHash: pending });
          expect(logger.info).not.toHaveBeenCalledWith("pay lock", expect.anything());
          expect(captureException).not.toHaveBeenCalled();
        });

        it.each([
          ["the payment", { ...accepted, paymentRecipientName: undefined }, undefined],
          ["the lock", accepted, { paymentRecipientName: undefined }],
        ])("returns 409 for a pending payment without a recipient name on %s", async (_, body, changes) => {
          const pending = await save([body]);

          const response = await post(changes && { ...lock, ...changes });

          expect(response.status).toBe(409);
          await expect(response.json()).resolves.toStrictEqual({ code: "payment pending", userOpHash: pending });
        });

        it.each([
          [409, [accepted]],
          [200, []],
        ])("answers %i with manteca calls to destination, lock, minimum and settlement", async (status, bodies) => {
          await save(bodies);
          const others = (Object.keys(manteca) as (keyof typeof manteca)[])
            .filter((key) => !["getPaymentDestination", "lockPayment", "getMinimum", "getSettlement"].includes(key))
            .map((key) => vi.spyOn(manteca, key));

          const response = await post();

          expect(response.status).toBe(status);
          for (const spy of others) expect(spy).not.toHaveBeenCalled();
        });

        it("returns 409 for the same amount written with other decimals", async () => {
          const pending = await save([{ ...accepted, paymentAssetAmount: "1706.370" }]);

          const response = await post();

          expect(response.status).toBe(409);
          await expect(response.json()).resolves.toStrictEqual({ code: "payment pending", userOpHash: pending });
        });

        it("returns 409 for a payment whose synthetic runs", async () => {
          const pending = await save([accepted, { synthetic: "synthetic" }, { status: "STARTING" }]);

          const response = await post();

          expect(response.status).toBe(409);
          await expect(response.json()).resolves.toStrictEqual({ code: "payment pending", userOpHash: pending });
        });

        it("returns 409 for the newest of two pending payments", async () => {
          await save([accepted], new Date(Date.now() - 60_000));
          const newest = await save([accepted]);

          const response = await post();

          expect(response.status).toBe(409);
          await expect(response.json()).resolves.toStrictEqual({ code: "payment pending", userOpHash: newest });
        });

        it("returns 409 for a payment 19 minutes old", async () => {
          const pending = await save([accepted], new Date(Date.now() - 19 * 60_000));

          const response = await post();

          expect(response.status).toBe(409);
          await expect(response.json()).resolves.toStrictEqual({ code: "payment pending", userOpHash: pending });
        });

        it.each([
          ["completed", [{ status: "COMPLETED" }]],
          ["cancelled", [{ status: "CANCELLED" }]],
          ["refunded", [{ refund: "EXECUTED" }]],
          ["with a cancelled refund", [{ refund: "CANCELLED" }]],
        ])("locks after a payment %s", async (_, bodies) => {
          await save([accepted, { synthetic: "synthetic" }, ...bodies]);

          const response = await post();

          expect(response.status).toBe(200);
          expect(captureException).not.toHaveBeenCalled();
        });

        it.each([
          ["its synthetic", { synthetic: "synthetic" }],
          ["a synthetic status", { status: "ACTIVE" }],
        ])("returns 409 for a rejected payment an overlapping delivery executes, seen by %s", async (_, executed) => {
          const pending = await save([accepted, { rejected: "INSUFFICIENT_CREDIT" }, executed]);

          const response = await post();

          expect(response.status).toBe(409);
          await expect(response.json()).resolves.toStrictEqual({ code: "payment pending", userOpHash: pending });
          expect(captureException).not.toHaveBeenCalled();
        });

        it("locks again after manteca rejects the payment", async () => {
          await save([accepted, { rejected: "INSUFFICIENT_CREDIT" }]);

          const response = await post();

          expect(response.status).toBe(200);
          expect(captureException).not.toHaveBeenCalled();
        });

        it.each([
          ["to another recipient", { paymentRecipientLegalId: "20111111112" }],
          ["to another recipient with the same id", { paymentRecipientName: "Other Merchant" }],
          ["without a recipient", { paymentRecipientLegalId: undefined }],
          ["in another asset", { paymentAsset: "BRL" }],
          ["for another amount", { paymentAssetAmount: "1706.38" }],
        ])("locks with a pending payment %s", async (_, changes) => {
          await save([{ ...accepted, ...changes }]);

          const response = await post();

          expect(response.status).toBe(200);
        });

        it("locks without a recipient id on both the lock and the payment", async () => {
          await save([{ ...accepted, paymentRecipientLegalId: undefined }]);

          const response = await post({ ...lock, paymentRecipientLegalId: undefined });

          expect(response.status).toBe(200);
        });

        it("locks with a payment not accepted yet", async () => {
          await save([]);

          const response = await post();

          expect(response.status).toBe(200);
        });

        it("locks with a payment 21 minutes old", async () => {
          await save([accepted], new Date(Date.now() - 21 * 60_000));

          const response = await post();

          expect(response.status).toBe(200);
        });

        it("locks with a pending payment of another account", async () => {
          await save([accepted], new Date(), "ramp-bridge");

          const response = await post();

          expect(response.status).toBe(200);
          await database.delete(transactions).where(eq(transactions.credentialId, "ramp-bridge"));
        });

        it("reports a payment it cannot read and counts it as absent", async () => {
          const unreadable = padHex("0xbad", { size: 32 });
          const orderBy = vi
            .fn()
            .mockResolvedValueOnce([
              { id: unreadable, payload: { type: "pay", bodies: [{ ...accepted, paymentAssetAmount: "1,706.37" }] } },
            ]);
          vi.spyOn(database, "select").mockReturnValueOnce({
            from: () => ({ where: () => ({ orderBy }) }),
          } as unknown as ReturnType<typeof database.select>);

          const response = await post();

          expect(response.status).toBe(200);
          expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ValiError), {
            level: "error",
            contexts: { pay: { id: unreadable } },
          });
        });

        it("fails without a lock when the payments read fails", async () => {
          vi.spyOn(database, "select").mockImplementationOnce(() => {
            throw new Error("database");
          });

          const response = await post();

          expect(response.status).toBe(500);
          expect(logger.info).not.toHaveBeenCalledWith("pay lock", expect.anything());
        });
      });
    });

    describe("status", () => {
      const nonce = BigInt(encodeNonceKey(code)) << 64n;

      it("returns the synthetic of a payment of the account", async () => {
        const request = vi.spyOn(publicClient, "request").mockResolvedValueOnce(operation(account, nonce));
        const getPaymentLock = vi.spyOn(manteca, "getPaymentLock");
        const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce(synthetic);

        const response = await appClient.pay[":userOpHash"].$get(
          { param: { userOpHash } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ id: "synthetic", status: "STARTING" });
        expect(request).toHaveBeenCalledExactlyOnceWith(
          { method: "eth_getUserOperationReceipt", params: [userOpHash] },
          { dedupe: true },
        );
        expect(getPaymentLock).not.toHaveBeenCalled();
        expect(getSynthetic).toHaveBeenCalledExactlyOnceWith(userOpHash);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns the synthetic of a payment executed after its lock expired", async () => {
        vi.spyOn(publicClient, "request").mockResolvedValueOnce(operation(account, nonce));
        const getPaymentLock = vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(null);
        const getSynthetic = vi
          .spyOn(manteca, "getSynthetic")
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ ...synthetic, status: "COMPLETED" });
        const getRefund = vi.spyOn(manteca, "getRefund");

        const response = await appClient.pay[":userOpHash"].$get(
          { param: { userOpHash } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ id: "synthetic", status: "COMPLETED" });
        expect(getSynthetic.mock.calls).toStrictEqual([[userOpHash], [userOpHash]]);
        expect(getPaymentLock).toHaveBeenCalledExactlyOnceWith(code);
        expect(getSynthetic.mock.invocationCallOrder[0]).toBeLessThan(getPaymentLock.mock.invocationCallOrder[0] ?? 0);
        expect(getPaymentLock.mock.invocationCallOrder[0]).toBeLessThan(getSynthetic.mock.invocationCallOrder[1] ?? 0);
        expect(getRefund).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 404 for an expired payment the server has not processed yet", async () => {
        vi.spyOn(publicClient, "request").mockResolvedValueOnce({
          ...operation(account, nonce),
          receipt: { blockNumber: "0x2a" },
        });
        const getBlock = vi
          .spyOn(publicClient, "getBlock")
          .mockResolvedValueOnce({ timestamp: BigInt(Math.floor(Date.now() / 1000) - 60) } as Awaited<
            ReturnType<typeof publicClient.getBlock>
          >);
        const getPaymentLock = vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(null);
        const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
        const getRefund = vi.spyOn(manteca, "getRefund").mockResolvedValueOnce(null);

        const response = await appClient.pay[":userOpHash"].$get(
          { param: { userOpHash } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(404);
        await expect(response.json()).resolves.toStrictEqual({ code: "payment not executed" });
        expect(getBlock).toHaveBeenCalledExactlyOnceWith({ blockNumber: 42n });
        expect(getPaymentLock).toHaveBeenCalledExactlyOnceWith(code);
        expect(getSynthetic.mock.calls).toStrictEqual([[userOpHash], [userOpHash]]);
        expect(getRefund).toHaveBeenCalledExactlyOnceWith(userOpHash);
        expect(captureException).not.toHaveBeenCalled();
        expect(captureEvent).not.toHaveBeenCalled();
      });

      it("returns expired for an old payment without a refund check", async () => {
        vi.spyOn(publicClient, "request").mockResolvedValueOnce({
          ...operation(account, nonce),
          receipt: { blockNumber: "0x2a" },
        });
        vi.spyOn(publicClient, "getBlock").mockResolvedValueOnce({
          timestamp: BigInt(Math.floor(Date.now() / 1000) - 8 * 24 * 60 * 60),
        } as Awaited<ReturnType<typeof publicClient.getBlock>>);
        vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(null);
        vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
        vi.spyOn(manteca, "getRefund").mockResolvedValueOnce(null);

        const response = await appClient.pay[":userOpHash"].$get(
          { param: { userOpHash } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ status: "EXPIRED" });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns failed for a reverted user operation", async () => {
        vi.spyOn(publicClient, "request").mockResolvedValueOnce({ ...operation(account, nonce), success: false });
        const getPaymentLock = vi.spyOn(manteca, "getPaymentLock");
        const getSynthetic = vi.spyOn(manteca, "getSynthetic");

        const response = await appClient.pay[":userOpHash"].$get(
          { param: { userOpHash } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ status: "FAILED" });
        expect(getPaymentLock).not.toHaveBeenCalled();
        expect(getSynthetic).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        ["PENDING", "REFUNDING"],
        ["EXECUTED", "REFUNDED"],
      ] as const)("returns the refund of an expired payment with a %s withdraw", async (withdraw, status) => {
        vi.spyOn(publicClient, "request").mockResolvedValueOnce(operation(account, nonce));
        vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(null);
        vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
        const getRefund = vi
          .spyOn(manteca, "getRefund")
          .mockResolvedValueOnce({ id: "refund", numberId: "100069658", amount: "2.449218", status: withdraw });

        const response = await appClient.pay[":userOpHash"].$get(
          { param: { userOpHash } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ status });
        expect(getRefund).toHaveBeenCalledExactlyOnceWith(userOpHash);
        expect(captureException).not.toHaveBeenCalled();
        expect(captureEvent).not.toHaveBeenCalled();
      });

      it.each([
        ["PENDING", "REFUNDING"],
        ["EXECUTED", "REFUNDED"],
        ["CANCELLED", "EXPIRED"],
      ] as const)("returns the refund of a cancelled synthetic with a %s withdraw", async (withdraw, status) => {
        vi.spyOn(publicClient, "request").mockResolvedValueOnce(operation(account, nonce));
        vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(lock);
        vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce({ ...synthetic, status: "CANCELLED" });
        const getRefund = vi
          .spyOn(manteca, "getRefund")
          .mockResolvedValueOnce({ id: "refund", numberId: "100069658", amount: "2.449218", status: withdraw });

        const response = await appClient.pay[":userOpHash"].$get(
          { param: { userOpHash } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ status });
        expect(getRefund).toHaveBeenCalledExactlyOnceWith(userOpHash);
        expect(captureException).not.toHaveBeenCalled();
        expect(captureEvent).not.toHaveBeenCalled();
      });

      it("returns expired for a cancelled refund", async () => {
        vi.spyOn(publicClient, "request").mockResolvedValueOnce(operation(account, nonce));
        vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(null);
        vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
        vi.spyOn(manteca, "getRefund").mockResolvedValueOnce({
          id: "refund",
          numberId: "100069658",
          amount: "2.449218",
          status: "CANCELLED",
        });

        const response = await appClient.pay[":userOpHash"].$get(
          { param: { userOpHash } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ status: "EXPIRED" });
        expect(captureEvent).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        ["refunding while the refund check of its lock is pending", null, "2449218", { status: "REFUNDING" }],
        [
          "refunding while the refund check of its cancelled synthetic is pending",
          { ...synthetic, status: "CANCELLED" },
          "2449218",
          { status: "REFUNDING" },
        ],
        [
          "refunding while the refund check of a payment without the settled amount is pending",
          null,
          undefined,
          { status: "REFUNDING" },
        ],
        [
          "expired while the refund check of a payment to another settlement is pending",
          null,
          "0",
          { status: "EXPIRED" },
        ],
        [
          "the cancelled synthetic while the refund check of a payment to another settlement is pending",
          { ...synthetic, status: "CANCELLED" },
          "0",
          { id: "synthetic", status: "CANCELLED" },
        ],
        [
          "expired while the refund check of a payment below the minimum order is pending",
          null,
          "99999",
          { status: "EXPIRED" },
        ],
        [
          "refunding while the refund check of a payment at the minimum order is pending",
          null,
          "100000",
          { status: "REFUNDING" },
        ],
        [
          "expired while the refund check of a payment to another settlement is pending and the minimum order is unavailable",
          null,
          "0",
          { status: "EXPIRED" },
          { min: undefined },
        ],
        [
          "refunding while the refund check is pending and the minimum order is unavailable",
          null,
          "99999",
          { status: "REFUNDING" },
          { min: undefined },
        ],
        [
          "expired while the refund check of a payment outside the refund window is pending",
          null,
          "2449218",
          { status: "EXPIRED" },
          { timestamp: 0 },
        ],
      ] as const)("returns %s", async (_, current, amount, payment, options?: { min?: string; timestamp?: number }) => {
        const { min, timestamp } = { min: "0.1", timestamp: Math.floor(Date.now() / 1000), ...options };
        await pay.enqueue({ account, amount, code, timestamp }, userOpHash, 3_600_000);
        vi.spyOn(manteca, "getMinimum").mockResolvedValue(min);
        const getSettlements = vi.spyOn(manteca, "getSettlements");
        vi.spyOn(publicClient, "request").mockResolvedValueOnce(operation(account, nonce));
        const getPaymentLock = vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(null);
        const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValue(current);
        const getRefund = vi.spyOn(manteca, "getRefund").mockResolvedValueOnce(null);

        const response = await appClient.pay[":userOpHash"]
          .$get({ param: { userOpHash } }, { headers: { "test-credential-id": "ramp-test" } })
          .finally(() => pay.getJob(userOpHash).then((job) => job?.remove()));

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual(payment);
        expect(getSynthetic.mock.calls).toStrictEqual(current ? [[userOpHash]] : [[userOpHash], [userOpHash]]);
        expect(getPaymentLock.mock.calls).toStrictEqual(current ? [] : [[code]]);
        expect(getRefund).toHaveBeenCalledExactlyOnceWith(userOpHash);
        expect(getSettlements).not.toHaveBeenCalled();
        expect(captureEvent).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("reads the refund check of a mixed-case hash", async () => {
        await pay.enqueue(
          { account, amount: "2449218", code, timestamp: Math.floor(Date.now() / 1000) },
          userOpHash,
          3_600_000,
        );
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");
        const request = vi.spyOn(publicClient, "request").mockResolvedValueOnce(operation(account, nonce));
        vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(null);
        const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
        const getRefund = vi.spyOn(manteca, "getRefund").mockResolvedValueOnce(null);

        const response = await appClient.pay[":userOpHash"]
          .$get(
            { param: { userOpHash: `0x${userOpHash.slice(2).toUpperCase()}` } },
            { headers: { "test-credential-id": "ramp-test" } },
          )
          .finally(() => pay.getJob(userOpHash).then((job) => job?.remove()));

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ status: "REFUNDING" });
        expect(request).toHaveBeenCalledExactlyOnceWith(
          { method: "eth_getUserOperationReceipt", params: [userOpHash] },
          { dedupe: true },
        );
        expect(getSynthetic.mock.calls).toStrictEqual([[userOpHash], [userOpHash]]);
        expect(getRefund).toHaveBeenCalledExactlyOnceWith(userOpHash);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns the refund of a payment whose lock is not found", async () => {
        vi.spyOn(publicClient, "request").mockResolvedValueOnce(operation(account, nonce));
        const getPaymentLock = vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined -- unknown lock
        const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
        const getRefund = vi
          .spyOn(manteca, "getRefund")
          .mockResolvedValueOnce({ id: "refund", numberId: "100069658", amount: "2.449218", status: "PENDING" });

        const response = await appClient.pay[":userOpHash"].$get(
          { param: { userOpHash } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ status: "REFUNDING" });
        expect(getPaymentLock).toHaveBeenCalledExactlyOnceWith(code);
        expect(getSynthetic.mock.calls).toStrictEqual([[userOpHash], [userOpHash]]);
        expect(getRefund).toHaveBeenCalledExactlyOnceWith(userOpHash);
        expect(captureException).not.toHaveBeenCalled();
        expect(captureEvent).not.toHaveBeenCalled();
      });

      it("fails when the synthetic lookup fails", async () => {
        vi.spyOn(publicClient, "request").mockResolvedValueOnce(operation(account, nonce));
        const getSynthetic = vi
          .spyOn(manteca, "getSynthetic")
          .mockRejectedValueOnce(new ServiceError("Manteca", 500, "internal"));
        const getPaymentLock = vi.spyOn(manteca, "getPaymentLock");
        const getRefund = vi.spyOn(manteca, "getRefund");

        const response = await appClient.pay[":userOpHash"].$get(
          { param: { userOpHash } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
        await expect(response.text()).resolves.toBe("Internal Server Error");
        expect(getSynthetic).toHaveBeenCalledExactlyOnceWith(userOpHash);
        expect(getPaymentLock).not.toHaveBeenCalled();
        expect(getRefund).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
        expect(captureEvent).not.toHaveBeenCalled();
      });

      it("fails when the synthetic lookup after a missing lock fails", async () => {
        vi.spyOn(publicClient, "request").mockResolvedValueOnce(operation(account, nonce));
        const getSynthetic = vi
          .spyOn(manteca, "getSynthetic")
          .mockResolvedValueOnce(null)
          .mockRejectedValueOnce(new ServiceError("Manteca", 500, "internal"));
        const getPaymentLock = vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(null);
        const getRefund = vi.spyOn(manteca, "getRefund");

        const response = await appClient.pay[":userOpHash"].$get(
          { param: { userOpHash } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
        await expect(response.text()).resolves.toBe("Internal Server Error");
        expect(getSynthetic.mock.calls).toStrictEqual([[userOpHash], [userOpHash]]);
        expect(getPaymentLock).toHaveBeenCalledExactlyOnceWith(code);
        expect(getRefund).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
        expect(captureEvent).not.toHaveBeenCalled();
      });

      it("fails when the lock lookup fails", async () => {
        vi.spyOn(publicClient, "request").mockResolvedValueOnce(operation(account, nonce));
        const getPaymentLock = vi
          .spyOn(manteca, "getPaymentLock")
          .mockRejectedValueOnce(new ServiceError("Manteca", 500, "internal"));
        const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce(null);
        const getRefund = vi.spyOn(manteca, "getRefund");

        const response = await appClient.pay[":userOpHash"].$get(
          { param: { userOpHash } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
        await expect(response.text()).resolves.toBe("Internal Server Error");
        expect(getSynthetic).toHaveBeenCalledExactlyOnceWith(userOpHash);
        expect(getSynthetic.mock.invocationCallOrder[0]).toBeLessThan(getPaymentLock.mock.invocationCallOrder[0] ?? 0);
        expect(getRefund).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
        expect(captureEvent).not.toHaveBeenCalled();
      });

      it("fails when the refund lookup fails", async () => {
        vi.spyOn(publicClient, "request").mockResolvedValueOnce(operation(account, nonce));
        vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(null);
        vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
        vi.spyOn(manteca, "getRefund").mockRejectedValueOnce(new ServiceError("Manteca", 500, "internal"));

        const response = await appClient.pay[":userOpHash"].$get(
          { param: { userOpHash } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
      });

      it("returns 404 for a payment not executed", async () => {
        vi.spyOn(publicClient, "request").mockResolvedValueOnce(operation(account, nonce));
        const getPaymentLock = vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(lock);
        const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce(null);
        const getRefund = vi.spyOn(manteca, "getRefund");

        const response = await appClient.pay[":userOpHash"].$get(
          { param: { userOpHash } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(404);
        await expect(response.json()).resolves.toStrictEqual({ code: "payment not executed" });
        expect(getPaymentLock).toHaveBeenCalledExactlyOnceWith(code);
        expect(getSynthetic).toHaveBeenCalledExactlyOnceWith(userOpHash);
        expect(getRefund).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        ["another account", operation(deposit, nonce)],
        ["an unknown user operation", null],
        ["a user operation without lock", operation(account, 0n)],
      ])("returns 404 for %s", async (_, receipt) => {
        vi.spyOn(publicClient, "request").mockResolvedValueOnce(receipt);
        const getPaymentLock = vi.spyOn(manteca, "getPaymentLock");
        const getSynthetic = vi.spyOn(manteca, "getSynthetic");

        const response = await appClient.pay[":userOpHash"].$get(
          { param: { userOpHash } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(404);
        await expect(response.json()).resolves.toStrictEqual({ code: "payment not found" });
        expect(getPaymentLock).not.toHaveBeenCalled();
        expect(getSynthetic).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 404 for a user operation hash the bundler rejects", async () => {
        vi.spyOn(publicClient, "request").mockRejectedValueOnce(
          new InvalidParamsRpcError(new Error("Missing/invalid userOpHash")),
        );
        const getPaymentLock = vi.spyOn(manteca, "getPaymentLock");

        const response = await appClient.pay[":userOpHash"].$get(
          { param: { userOpHash: zeroHash } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(404);
        await expect(response.json()).resolves.toStrictEqual({ code: "payment not found" });
        expect(getPaymentLock).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("fails when the bundler fails", async () => {
        vi.spyOn(publicClient, "request").mockRejectedValueOnce(new Error("bundler down"));
        const getPaymentLock = vi.spyOn(manteca, "getPaymentLock");

        const response = await appClient.pay[":userOpHash"].$get(
          { param: { userOpHash } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
        expect(getPaymentLock).not.toHaveBeenCalled();
      });

      it("returns 400 for no credential", async () => {
        const request = vi.spyOn(publicClient, "request");

        const response = await appClient.pay[":userOpHash"].$get(
          { param: { userOpHash } },
          { headers: { "test-credential-id": "non-existent" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no credential" });
        expect(request).not.toHaveBeenCalled();
      });

      it("returns 400 for a bad user operation hash", async () => {
        const request = vi.spyOn(publicClient, "request");

        const response = await appClient.pay[":userOpHash"].$get(
          { param: { userOpHash: "0x4337" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        expect(request).not.toHaveBeenCalled();
      });

      it("rejects a user operation hash on the lock route", async () => {
        const getPaymentLock = vi.spyOn(manteca, "getPaymentLock");
        const executePayment = vi.spyOn(manteca, "executePayment");

        const response = await appClient.pay.$post(
          { json: { userOpHash } as never },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({ code: "bad pay" });
        expect(getPaymentLock).not.toHaveBeenCalled();
        expect(executePayment).not.toHaveBeenCalled();
      });
    });
  });

  describe("create external account", () => {
    const input = {
      currency: "USD" as const,
      accountOwnerName: "John Doe",
      accountNumber: "1210002481111",
      routingNumber: "121000248",
      address: { streetLine1: "123 Main St", city: "Anytown", state: "CA", country: "USA" }, // cspell:ignore anytown
    };

    it("returns 400 for no credential", async () => {
      const response = await appClient["external-account"].$post(
        { json: input },
        { headers: { "test-credential-id": "non-existent" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "no credential" });
    });

    it("returns 400 when bridgeId is missing", async () => {
      const response = await appClient["external-account"].$post(
        { json: input },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
    });

    it("returns 400 when bridge customer not found", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
      const createSpy = vi.spyOn(bridge, "createExternalAccount");

      const response = await appClient["external-account"].$post(
        { json: input },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
      expect(createSpy).not.toHaveBeenCalled();
    });

    it("returns 400 when customer is not active", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue({ ...bridgeCustomer, status: "under_review" });
      const createSpy = vi.spyOn(bridge, "createExternalAccount");

      const response = await appClient["external-account"].$post(
        { json: input },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "not approved" });
      expect(createSpy).not.toHaveBeenCalled();
    });

    it("returns 400 for input without account details", async () => {
      const createSpy = vi.spyOn(bridge, "createExternalAccount");

      const response = await appClient["external-account"].$post(
        { json: { currency: "USD" } as never },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(400);
      expect(createSpy).not.toHaveBeenCalled();
    });

    it("returns 400 when the customer lacks the required endorsement", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
      vi.spyOn(bridge, "createExternalAccount").mockRejectedValue(new Error("not approved"));

      const response = await appClient["external-account"].$post(
        { json: input },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "not approved" });
    });

    it("returns 500 when bridge answers external account creation with a known code", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
      vi.spyOn(bridge, "createExternalAccount").mockRejectedValue(
        new ServiceError("Bridge", 400, JSON.stringify({ message: "not approved" })),
      );

      const response = await appClient["external-account"].$post(
        { json: input },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(500);
      await expect(response.text()).resolves.toBe("Internal Server Error");
    });

    it("returns 400 when bridge cannot determine the bank name", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
      vi.spyOn(bridge, "createExternalAccount").mockRejectedValue(new Error("invalid bank name"));

      const response = await appClient["external-account"].$post(
        { json: input },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "invalid bank name" });
    });

    it("returns 400 when bridge requires the postal code", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
      vi.spyOn(bridge, "createExternalAccount").mockRejectedValue(new Error("postal code required"));

      const response = await appClient["external-account"].$post(
        { json: input },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "postal code required" });
    });

    it("returns 400 when the external account already exists", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
      vi.spyOn(bridge, "createExternalAccount").mockRejectedValue(new Error("external account already exists"));

      const response = await appClient["external-account"].$post(
        { json: input },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "external account already exists" });
    });

    it("returns 500 when bridge util throws an unexpected error", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
      vi.spyOn(bridge, "createExternalAccount").mockRejectedValue(new Error("unexpected"));

      const response = await appClient["external-account"].$post(
        { json: input },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(500);
    });

    it("creates the external account and its offramp transfer, then returns the external account", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
      const createSpy = vi.spyOn(bridge, "createExternalAccount").mockResolvedValue(externalAccount);
      const transferSpy = vi.spyOn(bridge, "createOfframpTransfer").mockResolvedValue(undefined as never);

      const response = await appClient["external-account"].$post(
        { json: input },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(externalAccount);
      expect(createSpy).toHaveBeenCalledWith(bridgeCustomer, input);
      expect(transferSpy).toHaveBeenCalledWith(
        bridgeCustomer.id,
        deriveAddress(factory, { x: padHex(privateKeyToAddress(padHex("0xbee"))), y: zeroHash }),
        externalAccount.id,
        externalAccount.currency,
        undefined,
        undefined,
      );
    });

    it("forwards the wire rail and reference to the offramp transfer", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
      vi.spyOn(bridge, "createExternalAccount").mockResolvedValue(externalAccount);
      const transferSpy = vi.spyOn(bridge, "createOfframpTransfer").mockResolvedValue(undefined as never);

      const response = await appClient["external-account"].$post(
        { json: { ...input, rail: "wire", reference: "invoice 4021" } },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(200);
      expect(transferSpy).toHaveBeenCalledWith(
        bridgeCustomer.id,
        deriveAddress(factory, { x: padHex(privateKeyToAddress(padHex("0xbee"))), y: zeroHash }),
        externalAccount.id,
        externalAccount.currency,
        "wire",
        "invoice 4021",
      );
    });

    it("omits the rail but forwards the reference for a non-usd account", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
      vi.spyOn(bridge, "createExternalAccount").mockResolvedValue({ ...externalAccount, currency: "EUR" });
      const transferSpy = vi.spyOn(bridge, "createOfframpTransfer").mockResolvedValue(undefined as never);

      const response = await appClient["external-account"].$post(
        {
          json: {
            currency: "EUR",
            accountOwnerName: "Jane Doe",
            accountOwnerType: "individual",
            firstName: "Jane",
            lastName: "Doe",
            accountNumber: "DE89370400440532013000",
            country: "DEU",
            reference: "invoice 4021",
          },
        },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(200);
      expect(transferSpy).toHaveBeenCalledWith(
        bridgeCustomer.id,
        deriveAddress(factory, { x: padHex(privateKeyToAddress(padHex("0xbee"))), y: zeroHash }),
        externalAccount.id,
        "EUR",
        undefined,
        "invoice 4021",
      );
    });

    it("sends a pasted IBAN in electronic format", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
      const createSpy = vi
        .spyOn(bridge, "createExternalAccount")
        .mockResolvedValue({ ...externalAccount, currency: "EUR" });
      const transferSpy = vi.spyOn(bridge, "createOfframpTransfer").mockResolvedValue(undefined as never);

      const response = await appClient["external-account"].$post(
        {
          json: {
            currency: "EUR",
            accountOwnerName: "Jane Doe",
            accountOwnerType: "individual",
            firstName: "Jane",
            lastName: "Doe",
            accountNumber: "IBAN\uFF1A \u200Bde89-3704\u20130044\uFF0E0532\u00AD0130\u2212\uFF10\uFF10\u200E",
            country: "DEU",
          },
        },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(200);
      expect(createSpy).toHaveBeenCalledExactlyOnceWith(bridgeCustomer, {
        currency: "EUR",
        accountOwnerName: "Jane Doe",
        accountOwnerType: "individual",
        firstName: "Jane",
        lastName: "Doe",
        accountNumber: "DE89370400440532013000",
        country: "DEU",
      });
      await expect(response.json()).resolves.toStrictEqual({ ...externalAccount, currency: "EUR" });
      expect(transferSpy.mock.calls).toStrictEqual([
        [
          bridgeCustomer.id,
          deriveAddress(factory, { x: padHex(privateKeyToAddress(padHex("0xbee"))), y: zeroHash }),
          externalAccount.id,
          "EUR",
          undefined,
          undefined,
        ],
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("rejects an IBAN with symbols", async () => {
      const createSpy = vi.spyOn(bridge, "createExternalAccount");

      const response = await appClient["external-account"].$post(
        {
          json: {
            currency: "EUR",
            accountOwnerName: "Acme",
            accountOwnerType: "business",
            businessName: "Acme",
            accountNumber: "DE89/3704/0044/0532/0130/00",
            country: "DEU",
          },
        },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({
        code: "bad request",
        legacy: "bad request",
        message: expect.arrayContaining(["accountNumber IBAN"]) as unknown,
      });
      expect(createSpy).not.toHaveBeenCalled();
      expect(captureNodeException).toHaveBeenCalledExactlyOnceWith(new Error("bad request"), {
        fingerprint: ["{{ default }}", "bad request"],
        contexts: { validation: expect.objectContaining({ success: false }) as unknown },
      });
    });

    it("rejects an IBAN longer than its printed form", async () => {
      const createSpy = vi.spyOn(bridge, "createExternalAccount");

      const response = await appClient["external-account"].$post(
        {
          json: {
            currency: "EUR",
            accountOwnerName: "Jane Doe",
            accountOwnerType: "individual",
            firstName: "Jane",
            lastName: "Doe",
            accountNumber: "DE89 3704 0044 0532 0130 00".padEnd(65, " "),
            country: "DEU",
          },
        },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({
        code: "bad request",
        legacy: "bad request",
        message: expect.arrayContaining(["accountNumber IBAN"]) as unknown,
      });
      expect(createSpy).not.toHaveBeenCalled();
      expect(captureNodeException).toHaveBeenCalledExactlyOnceWith(new Error("bad request"), {
        fingerprint: ["{{ default }}", "bad request"],
        contexts: { validation: expect.objectContaining({ success: false }) as unknown },
      });
    });

    it("rejects an IBAN with a wrong checksum", async () => {
      const createSpy = vi.spyOn(bridge, "createExternalAccount");

      const response = await appClient["external-account"].$post(
        {
          json: {
            currency: "EUR",
            accountOwnerName: "Jane Doe",
            accountOwnerType: "individual",
            firstName: "Jane",
            lastName: "Doe",
            accountNumber: "DE89 3704 0044 0532 0130 01",
            country: "DEU",
          },
        },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({
        code: "bad request",
        legacy: "bad request",
        message: expect.arrayContaining(["accountNumber IBAN checksum"]) as unknown,
      });
      expect(createSpy).not.toHaveBeenCalled();
      expect(captureNodeException).toHaveBeenCalledExactlyOnceWith(new Error("bad request"), {
        fingerprint: ["{{ default }}", "bad request"],
        contexts: { validation: expect.objectContaining({ success: false }) as unknown },
      });
    });

    it("rejects a reference that exceeds the ach length", async () => {
      const createSpy = vi.spyOn(bridge, "createExternalAccount");

      const response = await appClient["external-account"].$post(
        { json: { ...input, reference: "way too long reference" } },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(400);
      expect(createSpy).not.toHaveBeenCalled();
    });

    it("returns 500 when the offramp transfer fails", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
      vi.spyOn(bridge, "createExternalAccount").mockResolvedValue(externalAccount);
      vi.spyOn(bridge, "createOfframpTransfer").mockRejectedValue(new Error("boom"));

      const response = await appClient["external-account"].$post(
        { json: input },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(500);
    });
  });

  describe("list external accounts", () => {
    it("returns 400 for no credential", async () => {
      const response = await appClient["external-account"].$get(
        {},
        { headers: { "test-credential-id": "non-existent" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "no credential" });
    });

    it("returns 400 when bridgeId is missing", async () => {
      const response = await appClient["external-account"].$get({}, { headers: { "test-credential-id": "ramp-test" } });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
    });

    it("returns 400 when bridge customer not found", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
      const listSpy = vi.spyOn(bridge, "listExternalAccounts");

      const response = await appClient["external-account"].$get(
        {},
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
      expect(listSpy).not.toHaveBeenCalled();
    });

    it("returns 400 when customer is not active", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue({ ...bridgeCustomer, status: "under_review" });
      const listSpy = vi.spyOn(bridge, "listExternalAccounts");

      const response = await appClient["external-account"].$get(
        {},
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "not approved" });
      expect(listSpy).not.toHaveBeenCalled();
    });

    it("delegates to listExternalAccounts and returns the external accounts", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
      const listSpy = vi.spyOn(bridge, "listExternalAccounts").mockResolvedValue([externalAccount]);

      const response = await appClient["external-account"].$get(
        {},
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual([externalAccount]);
      expect(listSpy).toHaveBeenCalledWith("bridge-customer-123");
    });
  });

  describe("update external account", () => {
    const address = { streetLine1: "10 Downing St", city: "London", state: "ENG", country: "GBR", postalCode: "SW1A" };

    it("returns 400 for no credential", async () => {
      const response = await appClient["external-account"][":id"].$patch(
        { param: { id: "ext-acc-1" }, json: { currency: "USD", address } },
        { headers: { "test-credential-id": "non-existent" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "no credential" });
    });

    it("returns 400 when bridgeId is missing", async () => {
      const response = await appClient["external-account"][":id"].$patch(
        { param: { id: "ext-acc-1" }, json: { currency: "USD", address } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
    });

    it("returns 400 when bridge customer not found", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
      const updateSpy = vi.spyOn(bridge, "updateExternalAccount");

      const response = await appClient["external-account"][":id"].$patch(
        { param: { id: "ext-acc-1" }, json: { currency: "USD", address } },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
      expect(updateSpy).not.toHaveBeenCalled();
    });

    it("returns 400 when customer is not active", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue({ ...bridgeCustomer, status: "under_review" });
      const updateSpy = vi.spyOn(bridge, "updateExternalAccount");

      const response = await appClient["external-account"][":id"].$patch(
        { param: { id: "ext-acc-1" }, json: { currency: "USD", address } },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "not approved" });
      expect(updateSpy).not.toHaveBeenCalled();
    });

    it("returns 400 for input without currency", async () => {
      const updateSpy = vi.spyOn(bridge, "updateExternalAccount");

      const response = await appClient["external-account"][":id"].$patch(
        { param: { id: "ext-acc-1" }, json: { address } as never },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(400);
      expect(updateSpy).not.toHaveBeenCalled();
    });

    it.each(["../../other/external_accounts/ext-acc-1", "%2e%2e"])("returns 400 for id %s", async (id) => {
      const getCustomerSpy = vi.spyOn(bridge, "getCustomer");

      const response = await appClient["external-account"][":id"].$patch(
        {
          param: { id: encodeURIComponent(id) },
          json: { currency: "USD", address },
        },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({
        code: "bad request",
        legacy: "bad request",
        message: [expect.stringMatching(/^id Invalid format/)],
      });
      expect(getCustomerSpy).not.toHaveBeenCalled();
    });

    it("returns 400 when external account is not found", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
      vi.spyOn(bridge, "updateExternalAccount").mockRejectedValue(new Error("external account not found"));

      const response = await appClient["external-account"][":id"].$patch(
        { param: { id: "ext-acc-missing" }, json: { currency: "USD", address } },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "external account not found" });
    });

    it("returns 500 when bridge util throws an unexpected error", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
      vi.spyOn(bridge, "updateExternalAccount").mockRejectedValue(new Error("unexpected"));

      const response = await appClient["external-account"][":id"].$patch(
        { param: { id: "ext-acc-1" }, json: { currency: "USD", address } },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(500);
    });

    it("delegates to updateExternalAccount and returns the external account", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
      const updateSpy = vi.spyOn(bridge, "updateExternalAccount").mockResolvedValue(externalAccount);

      const response = await appClient["external-account"][":id"].$patch(
        {
          param: { id: "ext-acc-1" },
          json: { currency: "USD", address, account: { routingNumber: "121000248" } },
        },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(externalAccount);
      expect(updateSpy).toHaveBeenCalledWith(bridgeCustomer, "ext-acc-1", {
        currency: "USD",
        address,
        account: { routingNumber: "121000248" },
      });
    });

    it("drops account for non-us accounts", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
      const updateSpy = vi
        .spyOn(bridge, "updateExternalAccount")
        .mockResolvedValue({ ...externalAccount, currency: "EUR", addressValid: undefined });

      const response = await appClient["external-account"][":id"].$patch(
        {
          param: { id: "ext-acc-1" },
          json: { currency: "EUR", address, account: { routingNumber: "121000248" } } as never,
        },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        bankName: "Test Bank",
        currency: "EUR",
        id: "ext-acc-1",
        ownerName: "John Doe",
      });
      expect(updateSpy).toHaveBeenCalledWith(bridgeCustomer, "ext-acc-1", { currency: "EUR", address });
    });
  });

  describe("delete external account", () => {
    it("returns 400 for no credential", async () => {
      const response = await appClient["external-account"][":id"].$delete(
        { param: { id: "ext-acc-1" } },
        { headers: { "test-credential-id": "non-existent" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "no credential" });
    });

    it("returns 400 when bridgeId is missing", async () => {
      const response = await appClient["external-account"][":id"].$delete(
        { param: { id: "ext-acc-1" } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
    });

    it("returns 400 when bridge customer not found", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
      const removeSpy = vi.spyOn(bridge, "removeExternalAccount");

      const response = await appClient["external-account"][":id"].$delete(
        { param: { id: "ext-acc-1" } },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
      expect(removeSpy).not.toHaveBeenCalled();
    });

    it("returns 400 when customer is not active", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue({ ...bridgeCustomer, status: "under_review" });
      const removeSpy = vi.spyOn(bridge, "removeExternalAccount");

      const response = await appClient["external-account"][":id"].$delete(
        { param: { id: "ext-acc-1" } },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "not approved" });
      expect(removeSpy).not.toHaveBeenCalled();
    });

    it.each(["../../other/external_accounts/ext-acc-1", "%2e%2e"])("returns 400 for id %s", async (id) => {
      const getCustomerSpy = vi.spyOn(bridge, "getCustomer");

      const response = await appClient["external-account"][":id"].$delete(
        { param: { id: encodeURIComponent(id) } },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({
        code: "bad request",
        legacy: "bad request",
        message: [expect.stringMatching(/^id Invalid format/)],
      });
      expect(getCustomerSpy).not.toHaveBeenCalled();
    });

    it("returns 400 when external account is not found", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
      vi.spyOn(bridge, "removeExternalAccount").mockRejectedValue(new Error("external account not found"));

      const response = await appClient["external-account"][":id"].$delete(
        { param: { id: "ext-acc-missing" } },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "external account not found" });
    });

    it("returns 400 when a withdrawal is in progress", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
      vi.spyOn(bridge, "removeExternalAccount").mockRejectedValue(new Error("withdrawal in progress"));

      const response = await appClient["external-account"][":id"].$delete(
        { param: { id: "ext-acc-1" } },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "withdrawal in progress" });
    });

    it("returns 500 when bridge answers external account removal with a known code", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
      vi.spyOn(bridge, "removeExternalAccount").mockRejectedValue(
        new ServiceError("Bridge", 400, JSON.stringify({ message: "withdrawal in progress" })),
      );

      const response = await appClient["external-account"][":id"].$delete(
        { param: { id: "ext-acc-1" } },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(500);
      await expect(response.text()).resolves.toBe("Internal Server Error");
    });

    it("returns 500 when bridge util throws an unexpected error", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
      vi.spyOn(bridge, "removeExternalAccount").mockRejectedValue(new Error("unexpected"));

      const response = await appClient["external-account"][":id"].$delete(
        { param: { id: "ext-acc-1" } },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(500);
    });

    it("delegates to removeExternalAccount and returns ok", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
      const removeSpy = vi.spyOn(bridge, "removeExternalAccount").mockResolvedValue();

      const response = await appClient["external-account"][":id"].$delete(
        { param: { id: "ext-acc-1" } },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(removeSpy).toHaveBeenCalledWith(bridgeCustomer, "ext-acc-1");
    });
  });
});

const mantecaUser = {
  id: "user123",
  numberId: "456",
  status: "ACTIVE" as const,
  type: "INDIVIDUAL" as const,
  exchange: "ARGENTINA" as const,
  onboarding: {},
  creationTime: "2024-01-01T00:00:00Z",
  updatedAt: "2024-01-01T00:00:00Z",
};

const bridgeCustomer = {
  id: "bridge-customer-123",
  email: "test@example.com",
  status: "active" as const,
  endorsements: [],
};

const bridgeCredential = { bridgeId: bridgeCustomer.id, salt: zeroAddress };

const externalAccount = {
  addressValid: true,
  bankName: "Test Bank",
  currency: "USD" as const,
  id: "ext-acc-1",
  ownerName: "John Doe",
};

async function save(bodies: object[], createdAt = new Date(), credentialId = "ramp-test") {
  const id = padHex(`0x${crypto.randomUUID().replaceAll("-", "")}`, { size: 32 });
  await database.insert(transactions).values({
    id,
    credentialId,
    hashes: [zeroHash],
    payload: {
      type: "pay",
      bodies: [
        { withdraws: [{ id: "10:1:0:0", assets: "2449218" }], createdAt: createdAt.toISOString() },
        ...bodies.map((body) => ({ ...body, createdAt: createdAt.toISOString() })),
      ],
    },
  });
  return id;
}

function setBridgeCredential(values: { bridgeId?: null | string; salt?: string } = bridgeCredential) {
  return database.update(credentials).set(values).where(eq(credentials.id, "ramp-bridge"));
}

function operation(sender: Address, nonce: bigint) {
  return {
    userOpHash: padHex("0x4337", { size: 32 }),
    entryPoint: entryPoint06Address,
    sender,
    nonce: numberToHex(nonce),
    paymaster: zeroAddress,
    actualGasCost: "0x0",
    actualGasUsed: "0x0",
    success: true,
    reason: "",
    logs: [],
  };
}

const passport = {
  value: {
    id_class: { value: "pp" },
    id_number: { value: "AAA123456" },
    id_issuing_country: { value: "AR" },
    id_document_id: { value: "doc_pp" },
  },
};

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
          passport,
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

const startedAccount = {
  id: "act_pay",
  type: "account",
  attributes: {
    "country-code": null,
    "email-address": null,
    "name-first": null,
    "name-middle": null,
    "name-last": null,
    "phone-number": null,
    birthdate: null,
    fields: {
      name: { type: "hash", value: { first: { value: null }, middle: { value: null }, last: { value: null } } },
      birthdate: { type: "date", value: null },
      selfie_photo: { type: "file", value: null },
      documents: { type: "array", value: [] },
    },
  },
};

const passportAccount = {
  ...basicAccount,
  attributes: {
    ...basicAccount.attributes,
    fields: { ...basicAccount.attributes.fields, documents: { value: [passport] } },
  },
};

const argentine = "00020153030325802AR6304252E";
const brazilian = "00020153039865802BR6304EA87";
const peruvian = "00020153036045802PE63046284";

function holder(documents: readonly (readonly [string, string, string])[]) {
  return {
    ...basicAccount,
    attributes: {
      ...basicAccount.attributes,
      fields: {
        ...basicAccount.attributes.fields,
        documents: {
          value: documents.map(([idClass, country, number]) => ({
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
  };
}

function noDocumentCapture(inquiry: { id?: string; idClass?: string; status?: string }, documented = false) {
  return [
    documented ? new Error("document not added", { cause: new Error("no document") }) : new Error("no document"),
    {
      level: documented ? "error" : "warning",
      fingerprint: ["{{ default }}", documented ? "document not added" : "no document"],
      contexts: { credential: expect.objectContaining({ account: expect.any(String) as unknown }) as unknown, inquiry },
    },
  ] as const;
}
