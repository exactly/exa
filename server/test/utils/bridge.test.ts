// cspell:ignore cust midmarket sepa spei iban COBADEFFXXX Anytown Joao Zdestination Adestination GABCDEFGHIJKLMNOPQRSTUVWXYZSTELLARDESTINATION Xiaoming Dawen Zeng Zhang Иван Abudula Aili Xiao Юрій Шевченко Shevchenko Тверская التحرير المصري شارع محمد Shar Tahrir Yurii Москва Moskva Tverskaia Corrientes Piso Masry Shaka MULLER José Müller
import "../mocks/sentry";

import { captureException, setContext } from "@sentry/core";
import { eq } from "drizzle-orm";
import { parse, safeParse, ValiError, type InferOutput } from "valibot";
import { hexToBytes, padHex, zeroHash } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { base, baseSepolia, optimism, optimismSepolia } from "viem/chains";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import deriveAddress from "@exactly/common/deriveAddress";
import { exaAccountFactoryAddress } from "@exactly/common/generated/chain";
import { Address } from "@exactly/common/validation";

import database, { credentials } from "../../database";
import createPersona, { BridgeAccount, BUSINESS_TEMPLATE, type Inquiry } from "../../utils/persona";
import createBridge, { ExternalAccountInput, UpdateExternalAccountInput } from "../../utils/ramps/bridge";

const chainMock = vi.hoisted(() => ({ id: 10 }));

vi.mock("@exactly/common/generated/chain", async (importOriginal) => ({
  ...(await importOriginal()),
  default: chainMock,
}));

vi.mock("@sentry/core", { spy: true });

const persona = createPersona("persona", "https://persona.test");
const ramp = createBridge("bridge", "https://bridge.test");
const bridge = {
  ...ramp,
  getProvider: (params: Parameters<typeof ramp.getProvider>[0]) => ramp.getProvider(params, persona),
  onboarding: (params: Parameters<typeof ramp.onboarding>[0], screen = () => Promise.resolve()) =>
    ramp.onboarding(params, database, persona, screen),
};

describe("bridge utils", () => {
  const owner = privateKeyToAddress(padHex("0xb1d"));
  const conflictOwner = privateKeyToAddress(padHex("0xb1f"));
  const factory = exaAccountFactoryAddress;

  beforeAll(async () => {
    await database.insert(credentials).values([
      {
        id: "cred-1",
        publicKey: new Uint8Array(hexToBytes(owner)),
        account: deriveAddress(factory, { x: padHex(owner), y: zeroHash }),
        factory,
      },
      {
        id: "cred-conflict",
        publicKey: new Uint8Array(hexToBytes(conflictOwner)),
        account: deriveAddress(factory, { x: padHex(conflictOwner), y: zeroHash }),
        factory,
        bridgeId: "taken-bridge-id",
      },
    ]);
  });

  beforeEach(() => {
    chainMock.id = optimism.id;
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({}),
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      text: () => Promise.resolve(""),
    } as Response);
  });

  afterEach(() => vi.restoreAllMocks());

  describe("getCustomer", () => {
    it("returns customer when found", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchResponse(activeCustomer));

      const result = await bridge.getCustomer("cust-123");

      expect(result).toStrictEqual(activeCustomer);
    });

    it("returns undefined when not found", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchError(404, "not_found"));

      const result = await bridge.getCustomer("cust-missing");

      expect(result).toBeUndefined();
    });

    it("throws on other errors", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchError(500, "internal error"));

      await expect(bridge.getCustomer("cust-123")).rejects.toThrow("internal error");
    });

    it("throws on a not found body without 404", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchError(502, "not_found"));

      await expect(bridge.getCustomer("cust-123")).rejects.toThrow("not_found");
    });

    it("preserves associated person requirements without throwing", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        fetchResponse({ ...activeCustomer, status: "awaiting_ubo", endorsements: [associatedPersonEndorsement] }),
      );

      const result = await bridge.getCustomer("cust-123");

      expect(result).toStrictEqual({
        ...activeCustomer,
        status: "awaiting_ubo",
        endorsements: [associatedPersonEndorsement],
      });
    });

    it("preserves unknown issues and missing requirements without throwing", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        fetchResponse({
          ...activeCustomer,
          endorsements: [
            {
              name: "base",
              status: "approved",
              requirements: {
                complete: [],
                pending: [],
                missing: "unknown_requirement",
                issues: ["government_id_verification_failed", "unknown_issue", { unknown: true }, 42],
              },
            },
          ],
        }),
      );

      const result = await bridge.getCustomer("cust-123");

      expect(result?.endorsements[0]?.requirements).toStrictEqual({
        complete: [],
        pending: [],
        missing: "unknown_requirement",
        issues: ["government_id_verification_failed", "unknown_issue", { unknown: true }, 42],
      });
    });
  });

  describe("getQuote", () => {
    it("returns 1:1 rate for USD", async () => {
      const result = await bridge.getQuote("USD", "USD");

      expect(result).toStrictEqual({ buy: "1.0", sell: "1.0" });
    });

    it("returns 1:1 rate for USDC", async () => {
      const result = await bridge.getQuote("USD", "USDC");

      expect(result).toStrictEqual({ buy: "1.0", sell: "1.0" });
    });

    it("returns transformed quote", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        fetchResponse({ midmarket_rate: "1.00", buy_rate: "0.99", sell_rate: "1.01" }),
      );

      const result = await bridge.getQuote("USD", "EUR");

      expect(result).toStrictEqual({ buy: "0.99", sell: "1.01" });
    });

    it("returns undefined on error", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchError(500, "error"));

      const result = await bridge.getQuote("USD", "EUR");

      expect(result).toBeUndefined();
      expect(captureException).toHaveBeenCalled();
    });
  });

  describe("createCustomer", () => {
    it("returns new customer", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchResponse({ id: "cust-new", status: "not_started" }));

      const result = await bridge.createCustomer(createCustomerPayload, "customer-request-1");

      expect(result).toStrictEqual({ id: "cust-new", status: "not_started" });
    });

    it.each([
      ["personal", () => bridge.createCustomer(createCustomerPayload, "customer-request-1")],
      ["business", () => bridge.createCustomer(businessCustomerPayload, "customer-request-1")],
    ])("throws EMAIL_ALREADY_EXISTS when the %s email is taken", async (_name, create) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchError(409, "A customer with this email already exists"));

      await expect(create()).rejects.toThrow("email already exists");
    });

    it("throws invalid address when residential_address is invalid", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        fetchError(400, "invalid_parameters: residential_address is not valid"),
      );

      await expect(bridge.createCustomer(createCustomerPayload, "customer-request-1")).rejects.toThrow(
        "invalid address",
      );
      expect(captureException).toHaveBeenLastCalledWith(
        expect.objectContaining({ message: "invalid_parameters: residential_address is not valid" }),
        expect.objectContaining({ level: "warning" }),
      );
    });

    it("throws on other errors", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchError(400, "bad request"));

      await expect(bridge.createCustomer(createCustomerPayload, "customer-request-1")).rejects.toThrow("bad request");
    });
  });

  describe("business onboarding", () => {
    beforeEach(() => {
      chainMock.id = base.id;
    });

    afterEach(() => database.update(credentials).set({ bridgeId: null }).where(eq(credentials.id, "cred-1")));

    it("creates the business customer from an approved persona inquiry and stores the bridge id", async () => {
      const getInquiry = vi.spyOn(persona, "getInquiry").mockResolvedValueOnce(businessInquiry);
      const getAccount = vi.spyOn(persona, "getAccount");
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse({ id: "customer-1", status: "not_started" }));

      await expect(
        bridge.onboarding({
          accountType: "business",
          acceptedTermsId: "agreement-1",
          credentialId: "cred-1",
          customerId: null,
        }),
      ).resolves.toStrictEqual({ id: "customer-1", status: "not_started" });

      expect(getInquiry).toHaveBeenCalledExactlyOnceWith("cred-1", BUSINESS_TEMPLATE);
      expect(getAccount).not.toHaveBeenCalled();
      expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
        "https://bridge.test/customers",
        expect.objectContaining({
          body: JSON.stringify({
            business_legal_name: "Example LLC",
            client_reference_id: "cred-1",
            email: "business@example.com",
            endorsements: ["base", "sepa"],
            signed_agreement_id: "agreement-1",
            type: "business",
          }),
          headers: {
            "api-key": "bridge",
            "Idempotency-Key": expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
            accept: "application/json",
            "content-type": "application/json",
          },
          method: "POST",
        }),
      );
      await expect(
        database.query.credentials.findFirst({ columns: { bridgeId: true }, where: eq(credentials.id, "cred-1") }),
      ).resolves.toStrictEqual({ bridgeId: "customer-1" });
    });

    it.each([
      ["claims the customer the credential created", "cred-1", "customer-1"],
      ["claims the customer the credential created with its status", "cred-1", "customer-1", "under_review"],
      ["keeps the conflict when another credential created the customer", "cred-2", undefined],
    ])("%s when the email exists", async (_name, reference, claimed, status?: string) => {
      vi.spyOn(persona, "getInquiry").mockResolvedValueOnce(businessInquiry);
      vi.mocked(captureException).mockClear();
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchError(400, '{"message":"A customer with this email already exists"}'))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [
              {
                id: "customer-1",
                email: "business@example.com",
                type: "business",
                client_reference_id: reference,
                ...(status && { status }),
              },
            ],
          }),
        );

      const onboarding = bridge.onboarding({
        accountType: "business",
        acceptedTermsId: "agreement-1",
        credentialId: "cred-1",
        customerId: null,
      });
      await expect(
        onboarding.catch((error: unknown) => (error instanceof Error ? error.message : error)),
      ).resolves.toStrictEqual(
        claimed ? { id: claimed, client_reference_id: reference, ...(status && { status }) } : "email already exists",
      );
      expect(captureException).not.toHaveBeenCalled();
      expect(fetchSpy).toHaveBeenLastCalledWith(
        "https://bridge.test/customers?email=business%40example.com",
        expect.objectContaining({ method: "GET" }),
      );
      await expect(
        database.query.credentials.findFirst({ columns: { bridgeId: true }, where: eq(credentials.id, "cred-1") }),
      ).resolves.toStrictEqual({ bridgeId: claimed ?? null });
    });

    it("trims a padded required field", async () => {
      vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
        ...businessInquiry,
        attributes: {
          ...businessInquiry.attributes,
          fields: { ...businessInquiry.attributes.fields, "business-name": " Example LLC " },
        },
      });
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse({ id: "customer-1", status: "not_started" }));

      await expect(
        bridge.onboarding({
          accountType: "business",
          acceptedTermsId: "agreement-1",
          credentialId: "cred-1",
          customerId: null,
        }),
      ).resolves.toStrictEqual({ id: "customer-1", status: "not_started" });

      expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
        "https://bridge.test/customers",
        expect.objectContaining({
          body: JSON.stringify({ ...businessCustomerPayload, client_reference_id: "cred-1" }),
        }),
      );
    });

    it("rejects a missing business inquiry", async () => {
      vi.spyOn(persona, "getInquiry").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
      const getAccount = vi.spyOn(persona, "getAccount");
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(
        bridge.onboarding({
          accountType: "business",
          acceptedTermsId: "agreement-1",
          credentialId: "cred-1",
          customerId: null,
        }),
      ).rejects.toThrow(new Error("not started"));
      expect(getAccount).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("rejects a mismatched business inquiry reference id", async () => {
      vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
        ...businessInquiry,
        attributes: { ...businessInquiry.attributes, "reference-id": "other-credential" },
      });
      const getAccount = vi.spyOn(persona, "getAccount");
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(
        bridge.onboarding({
          accountType: "business",
          acceptedTermsId: "agreement-1",
          credentialId: "cred-1",
          customerId: null,
        }),
      ).rejects.toThrow(new Error("bad request"));
      expect(getAccount).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it.each([
      ["created", "not started"],
      ["expired", "not started"],
      ["pending", "not started"],
      ["failed", "bad kyb"],
      ["declined", "bad kyb"],
      ["completed", "processing"],
      ["needs_review", "processing"],
    ] as const)("rejects a %s business inquiry", async (status, code) => {
      vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
        ...businessInquiry,
        attributes: { ...businessInquiry.attributes, status },
      });
      const getAccount = vi.spyOn(persona, "getAccount");
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(
        bridge.onboarding({
          accountType: "business",
          acceptedTermsId: "agreement-1",
          credentialId: "cred-1",
          customerId: null,
        }),
      ).rejects.toThrow(new Error(code));
      expect(getAccount).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("rejects a business inquiry without fields", async () => {
      vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
        ...businessInquiry,
        attributes: { "reference-id": "cred-1", status: "approved" },
      });
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(
        bridge.onboarding({
          accountType: "business",
          acceptedTermsId: "agreement-1",
          credentialId: "cred-1",
          customerId: null,
        }),
      ).rejects.toMatchObject({ name: "ValiError", issues: [{ expected: "Object", received: "undefined" }] });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it.each([
      ["a blank business-name", "business-name", " ", "0"],
      ["a null business-name", "business-name", null, "null"],
      ["a blank primary-contact-email", "primary-contact-email", " ", '""'],
      ["an invalid primary-contact-email", "primary-contact-email", "business", '"business"'],
      ["a null primary-contact-email", "primary-contact-email", null, "null"],
      ["a non-string business-name", "business-name", 123, "123"],
    ] as const)("rejects %s", async (_name, field, value, received) => {
      vi.spyOn(persona, "getInquiry").mockResolvedValueOnce({
        ...businessInquiry,
        attributes: { ...businessInquiry.attributes, fields: { ...businessInquiry.attributes.fields, [field]: value } },
      });
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(
        bridge.onboarding({
          accountType: "business",
          acceptedTermsId: "agreement-1",
          credentialId: "cred-1",
          customerId: null,
        }),
      ).rejects.toMatchObject({ name: "ValiError", issues: [{ path: [{ key: field }], received }] });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("skips onboarding when the business credential has a customer", async () => {
      const getInquiry = vi.spyOn(persona, "getInquiry");
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchResponse(activeCustomer));
      vi.mocked(captureException).mockClear();

      await expect(
        bridge.onboarding({
          accountType: "business",
          acceptedTermsId: "agreement-1",
          credentialId: "cred-1",
          customerId: "cust-1",
        }),
      ).resolves.toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
        "https://bridge.test/customers/cust-1",
        expect.objectContaining({ method: "GET" }),
      );
      expect(getInquiry).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("replaces a customer that bridge no longer has", async () => {
      await database.update(credentials).set({ bridgeId: "cust-gone" }).where(eq(credentials.id, "cred-1"));
      vi.spyOn(persona, "getInquiry").mockResolvedValueOnce(businessInquiry);
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchError(404, "not_found"))
        .mockResolvedValueOnce(fetchResponse({ id: "customer-1", status: "not_started" }));
      vi.mocked(captureException).mockClear();

      await expect(
        bridge.onboarding({
          accountType: "business",
          acceptedTermsId: "agreement-1",
          credentialId: "cred-1",
          customerId: "cust-gone",
        }),
      ).resolves.toStrictEqual({ id: "customer-1", status: "not_started" });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(fetchSpy).toHaveBeenNthCalledWith(
        1,
        "https://bridge.test/customers/cust-gone",
        expect.objectContaining({ method: "GET" }),
      );
      expect(fetchSpy).toHaveBeenNthCalledWith(
        2,
        "https://bridge.test/customers",
        expect.objectContaining({
          body: JSON.stringify({
            business_legal_name: "Example LLC",
            client_reference_id: "cred-1",
            email: "business@example.com",
            endorsements: ["base", "sepa"],
            signed_agreement_id: "agreement-1",
            type: "business",
          }),
          method: "POST",
        }),
      );
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bridge customer replaced"), {
        contexts: { bridge: { credentialId: "cred-1", stale: "cust-gone", bridgeId: "customer-1" } },
        level: "warning",
      });
      await expect(
        database.query.credentials.findFirst({ columns: { bridgeId: true }, where: eq(credentials.id, "cred-1") }),
      ).resolves.toStrictEqual({ bridgeId: "customer-1" });
    });

    it("keeps a customer that another onboarding replaced first", async () => {
      await database.update(credentials).set({ bridgeId: "customer-2" }).where(eq(credentials.id, "cred-1"));
      vi.spyOn(persona, "getInquiry").mockResolvedValueOnce(businessInquiry);
      vi.mocked(captureException).mockClear();
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchError(404, "not_found"))
        .mockResolvedValueOnce(fetchResponse({ id: "customer-1", status: "not_started" }));

      await expect(
        bridge.onboarding({
          accountType: "business",
          acceptedTermsId: "agreement-1",
          credentialId: "cred-1",
          customerId: "cust-gone",
        }),
      ).resolves.toBeUndefined();
      expect(captureException).not.toHaveBeenCalled();
      await expect(
        database.query.credentials.findFirst({ columns: { bridgeId: true }, where: eq(credentials.id, "cred-1") }),
      ).resolves.toStrictEqual({ bridgeId: "customer-2" });
    });

    it("keeps the stored customer when bridge fails to answer", async () => {
      const getInquiry = vi.spyOn(persona, "getInquiry");
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchError(500, "internal error"));
      vi.mocked(captureException).mockClear();

      await expect(
        bridge.onboarding({
          accountType: "business",
          acceptedTermsId: "agreement-1",
          credentialId: "cred-1",
          customerId: "cust-1",
        }),
      ).resolves.toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
        "https://bridge.test/customers/cust-1",
        expect.objectContaining({ method: "GET" }),
      );
      expect(getInquiry).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "internal error" }), {
        contexts: { bridge: { credentialId: "cred-1", bridgeId: "cust-1" } },
        level: "warning",
      });
    });

    it.each(["offboarded", "rejected", "paused"])("keeps a stored %s customer", async (status) => {
      const getInquiry = vi.spyOn(persona, "getInquiry");
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse({ ...activeCustomer, status }));
      vi.mocked(captureException).mockClear();

      await expect(
        bridge.onboarding({
          accountType: "business",
          acceptedTermsId: "agreement-1",
          credentialId: "cred-1",
          customerId: "cust-1",
        }),
      ).resolves.toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(getInquiry).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws not supported chain id for unsupported chain", async () => {
      chainMock.id = 1;
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(
        bridge.onboarding({
          accountType: "business",
          acceptedTermsId: "agreement-1",
          credentialId: "cred-1",
          customerId: null,
        }),
      ).rejects.toThrow("not supported chain id");
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: "bridge not supported chain id" }),
        expect.objectContaining({ level: "error" }),
      );
    });

    it("creates a business customer with the caller idempotency key", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(fetchResponse({ id: "customer-1", status: "not_started" }));

      await expect(bridge.createCustomer(businessCustomerPayload, "customer-request-1")).resolves.toStrictEqual({
        id: "customer-1",
        status: "not_started",
      });
      expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
        "https://bridge.test/customers",
        expect.objectContaining({
          body: JSON.stringify(businessCustomerPayload),
          headers: {
            "api-key": "bridge",
            "Idempotency-Key": "customer-request-1",
            accept: "application/json",
            "content-type": "application/json",
          },
          method: "POST",
        }),
      );
    });

    it("requests a kyc link with the encoded redirect url", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(fetchResponse({ url: "https://verify.bridge.test/session" }));

      await expect(bridge.getKYCLink("customer/1", "https://app.test/kyc?step=business&next=/home")).resolves.toBe(
        "https://verify.bridge.test/session",
      );
      expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
        "https://bridge.test/customers/customer/1/kyc_link?redirect_uri=https%3A%2F%2Fapp.test%2Fkyc%3Fstep%3Dbusiness%26next%3D%2Fhome",
        expect.objectContaining({ method: "GET" }),
      );
    });

    it("creates an agreement link with the redirect url", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(fetchResponse({ url: "https://bridge.test/agreement?session=one" }));

      await expect(bridge.agreementLink("https://app.test/return?provider=bridge")).resolves.toBe(
        "https://bridge.test/agreement?session=one&redirect_uri=https%3A%2F%2Fapp.test%2Freturn%3Fprovider%3Dbridge",
      );
      expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
        "https://bridge.test/customers/tos_links",
        expect.objectContaining({
          body: undefined,
          headers: {
            "api-key": "bridge",
            "Idempotency-Key": expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
            accept: "application/json",
            "content-type": "application/json",
          },
          method: "POST",
        }),
      );
    });

    it("rejects an invalid business customer response", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(fetchResponse({ id: 1, status: "not_started" }));

      await expect(bridge.createCustomer(businessCustomerPayload, "customer-request-1")).rejects.toThrow(
        /Invalid type/,
      );
    });
  });

  describe("getProvider", () => {
    it("returns NOT_AVAILABLE for unsupported chain id", async () => {
      chainMock.id = 1;

      const result = await bridge.getProvider({ accountType: "consumer", credentialId: "cred-1" });

      expect(result).toStrictEqual({
        status: "NOT_AVAILABLE",
        onramp: { currencies: [] },
        offramp: { currencies: [] },
      });
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: "bridge not supported chain id" }),
        expect.objectContaining({ level: "error" }),
      );
    });

    it.each([
      { accountType: "business" as const, chain: optimism },
      { accountType: "business" as const, chain: optimismSepolia },
      { accountType: "consumer" as const, chain: base },
      { accountType: "consumer" as const, chain: baseSepolia },
    ])("returns NOT_AVAILABLE for $accountType on $chain.name", async ({ accountType, chain }) => {
      chainMock.id = chain.id;
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const getAccount = vi.spyOn(persona, "getAccount");
      vi.mocked(captureException).mockClear();

      await expect(
        bridge.getProvider({ accountType, credentialId: "cred-1", customerId: "cust-1" }),
      ).resolves.toStrictEqual({ status: "NOT_AVAILABLE", onramp: { currencies: [] }, offramp: { currencies: [] } });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(getAccount).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    describe("with existing customer", () => {
      it("returns NOT_STARTED when customer is gone", async () => {
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({ data: [incompletePersonaAccount] });
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(fetchError(404, "not_found"))
          .mockResolvedValueOnce(fetchResponse({ url: "https://tos.link/agree" }));
        vi.mocked(captureException).mockClear();

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-bad" }),
        ).resolves.toStrictEqual({
          status: "NOT_STARTED",
          tosLink: "https://tos.link/agree",
          onramp: { currencies: [...baseCurrencies, "USD", "EUR"] },
          offramp: { currencies: [...baseCurrencies, "USD", "EUR"] },
        });
        expect(fetchSpy).toHaveBeenNthCalledWith(
          1,
          "https://bridge.test/customers/cust-bad",
          expect.objectContaining({ method: "GET" }),
        );
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bridge customer not found"), {
          contexts: { bridge: { bridgeId: "cust-bad" } },
          level: "warning",
        });
      });

      it.each([
        { name: "false", bridgeEnable: { value: false } },
        { name: "null", bridgeEnable: { value: null } },
        { name: "missing", bridgeEnable: undefined },
      ])("returns CONTACT_SUPPORT when customer is gone and bridge_enable is $name", async ({ bridgeEnable }) => {
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({
          data: [
            {
              ...personaAccount,
              attributes: {
                ...personaAccount.attributes,
                fields: { ...personaAccount.attributes.fields, bridge_enable: bridgeEnable },
              },
            },
          ],
        });
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchError(404, "not_found"));
        vi.mocked(captureException).mockClear();

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-bad" }),
        ).resolves.toStrictEqual({
          status: "CONTACT_SUPPORT",
          onramp: { currencies: [] },
          offramp: { currencies: [] },
        });
        expect(fetchSpy).toHaveBeenCalledOnce();
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bridge customer not found"), {
          contexts: { bridge: { bridgeId: "cust-bad" } },
          level: "warning",
        });
      });

      it.each([
        { accountType: "consumer" as const, chain: optimism, status: "offboarded", expected: "CONTACT_SUPPORT" },
        {
          accountType: "consumer" as const,
          chain: optimism,
          status: "deposits_restricted",
          expected: "CONTACT_SUPPORT",
        },
        { accountType: "business" as const, chain: base, status: "offboarded", expected: "NOT_AVAILABLE" },
        { accountType: "business" as const, chain: base, status: "deposits_restricted", expected: "NOT_AVAILABLE" },
      ])(
        "returns $expected when $accountType customer is $status",
        async ({ accountType, chain, status, expected }) => {
          chainMock.id = chain.id;
          vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchResponse({ ...activeCustomer, status }));
          vi.mocked(captureException).mockClear();

          const result = await bridge.getProvider({ accountType, credentialId: "cred-1", customerId: "cust-1" });

          expect(result).toStrictEqual({
            status: expected,
            onramp: { currencies: [] },
            offramp: { currencies: [] },
          });
          expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bridge user not available"), {
            contexts: { bridgeUser: { ...activeCustomer, status } },
            level: "warning",
          });
        },
      );

      it("returns ONBOARDING when customer is rejected", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchResponse({ ...activeCustomer, status: "rejected" }));

        const result = await bridge.getProvider({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: "cust-1",
        });

        expect(result).toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: undefined,
        });
        expect(captureException).toHaveBeenCalledWith(
          expect.objectContaining({ message: "bridge user onboarding" }),
          expect.objectContaining({ level: "warning" }),
        );
      });

      it("returns ONBOARDING when customer is paused", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchResponse({ ...activeCustomer, status: "paused" }));

        const result = await bridge.getProvider({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: "cust-1",
        });

        expect(result).toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: undefined,
        });
        expect(captureException).toHaveBeenCalledWith(
          expect.objectContaining({ message: "bridge user onboarding" }),
          expect.objectContaining({ level: "warning" }),
        );
      });

      it("returns ONBOARDING when customer is under_review", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({ ...activeCustomer, status: "under_review" }),
        );

        const result = await bridge.getProvider({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: "cust-1",
        });

        expect(result).toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: undefined,
        });
      });

      it("returns ONBOARDING when customer is incomplete", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchResponse({ ...activeCustomer, status: "incomplete" }));

        const result = await bridge.getProvider({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: "cust-1",
        });

        expect(result).toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: undefined,
        });
      });

      it("returns ONBOARDING with kycLink when business has not started kyb", async () => {
        chainMock.id = base.id;
        const customer = {
          ...activeCustomer,
          id: "4140f117-1a4e-4b44-8e70-884063536b66",
          status: "not_started",
          endorsements: [
            {
              name: "base",
              status: "incomplete",
              additional_requirements: ["kyc_approval"],
              requirements: {
                complete: [],
                pending: [],
                missing: {
                  all_of: [
                    "business_type",
                    "business_description",
                    "address_of_incorporation",
                    "address_of_operation",
                    "kyb_review",
                    "tax_identification_number",
                    { any_of: ["control_person_ownership_attestation", "business_ownership_documents"] },
                    "source_of_funds_questionnaire",
                    "associated_persons",
                    "proof_of_address",
                    { any_of: ["business_website", "proof_of_nature_of_business_document"] },
                    { any_of: ["business_website", "proof_of_nature_of_business_document_verification"] },
                    "business_formation_document",
                    "post_processing",
                  ],
                },
                issues: [],
              },
            },
          ],
        };
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(fetchResponse(customer))
          .mockResolvedValueOnce(fetchResponse({ url: "https://kyc.bridge.xyz/link" }));
        vi.mocked(captureException).mockClear();

        const result = await bridge.getProvider({
          accountType: "business",
          credentialId: "cred-1",
          customerId: "cust-1",
        });

        expect(result).toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: [...businessCurrencies, "USD"] },
          offramp: { currencies: [...businessCurrencies, "USD"] },
          kycLink: "https://kyc.bridge.xyz/link",
        });
        expect(fetchSpy).toHaveBeenCalledTimes(2);
        expect(fetchSpy.mock.calls[1]?.[0]).toBe(
          "https://bridge.test/customers/4140f117-1a4e-4b44-8e70-884063536b66/kyc_link",
        );
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bridge user onboarding"), {
          contexts: { bridgeUser: customer },
          level: "warning",
        });
      });

      it("returns ONBOARDING with kycLink when business misses only a business requirement", async () => {
        chainMock.id = base.id;
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              status: "incomplete",
              endorsements: [
                {
                  name: "base",
                  status: "incomplete",
                  requirements: {
                    complete: [],
                    pending: [],
                    missing: { all_of: ["kyb_review", "business_formation_document"] },
                    issues: [],
                  },
                },
              ],
            }),
          )
          .mockResolvedValueOnce(fetchResponse({ url: "https://kyc.bridge.xyz/link" }));

        const result = await bridge.getProvider({
          accountType: "business",
          credentialId: "cred-1",
          customerId: "cust-1",
        });

        expect(result).toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: [...businessCurrencies, "USD"] },
          offramp: { currencies: [...businessCurrencies, "USD"] },
          kycLink: "https://kyc.bridge.xyz/link",
        });
        expect(fetchSpy).toHaveBeenCalledTimes(2);
        expect(fetchSpy.mock.calls[1]?.[0]).toBe("https://bridge.test/customers/cust-123/kyc_link");
      });

      it.each([
        {
          id: "1cdd82f1-eb59-48a3-af5a-fb671026fae2",
          persons: ["4a74646f-3d01-4b5b-aa4b-5568327b4799", "c72c5709-dbb1-4ffa-9d49-444e68d2233a"],
          issues: ["high_risk_business_activities", "tax_identification_number_fake_pattern"],
        },
        {
          id: "2fd8a9f1-67bd-4c41-8265-ad2b47db1f11",
          persons: [
            "c7f2eb58-5482-4c93-98f8-a60859404967",
            "7ed5aa2f-8264-4d4d-ac9a-f6e65ff7bdaf",
            "d53c30fe-4894-4ef2-878b-0172f6ac7e1e",
          ],
          issues: ["suspicious_primary_purpose", "tax_identification_number_fake_pattern"],
        },
      ])(
        "returns ONBOARDING without kycLink when business $id waits on owners and review",
        async ({ id, persons, issues }) => {
          chainMock.id = base.id;
          const customer = {
            ...activeCustomer,
            id,
            status: "awaiting_ubo",
            endorsements: [
              {
                name: "base",
                status: "incomplete",
                additional_requirements: ["kyc_approval"],
                requirements: {
                  complete: [],
                  pending: [],
                  missing: {
                    all_of: [
                      "kyb_review",
                      "sof_questionnaire_review",
                      ...persons.map((person) => ({
                        object_type: "associated_person",
                        object_id: person,
                        all_of: [
                          "tax_identification_number",
                          "date_of_birth",
                          "address_of_residence",
                          "government_id_document",
                          "min_age_18",
                        ],
                      })),
                      "manual_review",
                      "post_processing",
                    ],
                  },
                  issues,
                },
              },
            ],
          };
          const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchResponse(customer));
          vi.mocked(captureException).mockClear();

          const result = await bridge.getProvider({
            accountType: "business",
            credentialId: "cred-1",
            customerId: "cust-1",
          });

          expect(result).toStrictEqual({
            status: "ONBOARDING",
            onramp: { currencies: [...businessCurrencies, "USD"] },
            offramp: { currencies: [...businessCurrencies, "USD"] },
            kycLink: undefined,
          });
          expect(fetchSpy).toHaveBeenCalledOnce();
          expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bridge user onboarding"), {
            contexts: { bridgeUser: customer },
            level: "warning",
          });
        },
      );

      it("returns ONBOARDING without kycLink when endorsements are empty", async () => {
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(fetchResponse({ ...activeCustomer, status: "incomplete" }));

        const result = await bridge.getProvider({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: "cust-1",
        });

        expect(result).toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: undefined,
        });
        expect(fetchSpy).toHaveBeenCalledOnce();
      });

      it("returns ONBOARDING without kycLink when no missing or issues", async () => {
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({ ...activeCustomer, status: "incomplete", endorsements: [endorsement("base", "approved")] }),
          );

        const result = await bridge.getProvider({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: "cust-1",
        });

        expect(result).toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: undefined,
        });
        expect(fetchSpy).toHaveBeenCalledOnce();
      });

      it("returns ONBOARDING without kycLink when issues do not match allowlist", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            status: "incomplete",
            endorsements: [
              {
                name: "base",
                status: "approved",
                requirements: { complete: [], pending: [], missing: null, issues: [{ unknown: true }] },
              },
            ],
          }),
        );

        const result = await bridge.getProvider({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: "cust-1",
        });

        expect(result).toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: undefined,
        });
        expect(fetchSpy).toHaveBeenCalledOnce();
      });

      it("returns ONBOARDING without kycLink when missing does not match allowlist", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            status: "incomplete",
            endorsements: [
              {
                name: "base",
                status: "approved",
                requirements: { complete: [], pending: [], missing: "address_of_residence", issues: [] },
              },
            ],
          }),
        );

        const result = await bridge.getProvider({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: "cust-1",
        });

        expect(result).toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: undefined,
        });
        expect(fetchSpy).toHaveBeenCalledOnce();
      });

      it("returns ONBOARDING without kycLink when blocklist_check_failed", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            status: "incomplete",
            endorsements: [
              {
                name: "base",
                status: "approved",
                requirements: { complete: [], pending: [], missing: null, issues: ["blocklist_check_failed"] },
              },
            ],
          }),
        );

        const result = await bridge.getProvider({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: "cust-1",
        });

        expect(result).toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: undefined,
        });
        expect(fetchSpy).toHaveBeenCalledOnce();
      });

      it("returns ONBOARDING without kycLink when issue is unknown", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            status: "incomplete",
            endorsements: [
              {
                name: "base",
                status: "approved",
                requirements: { complete: [], pending: [], missing: null, issues: ["unknown_issue"] },
              },
            ],
          }),
        );

        const result = await bridge.getProvider({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: "cust-1",
        });

        expect(result).toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: undefined,
        });
        expect(fetchSpy).toHaveBeenCalledOnce();
      });

      it("returns ONBOARDING without kycLink when issue is non-string", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            status: "incomplete",
            endorsements: [
              {
                name: "base",
                status: "approved",
                requirements: { complete: [], pending: [], missing: null, issues: [{ unknown: true }, 42] },
              },
            ],
          }),
        );

        const result = await bridge.getProvider({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: "cust-1",
        });

        expect(result).toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: undefined,
        });
        expect(fetchSpy).toHaveBeenCalledOnce();
      });

      it("returns ONBOARDING without kycLink when missing has unknown shape", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            status: "incomplete",
            endorsements: [
              {
                name: "base",
                status: "approved",
                requirements: { complete: [], pending: [], missing: { unexpected_shape: true }, issues: [] },
              },
            ],
          }),
        );

        const result = await bridge.getProvider({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: "cust-1",
        });

        expect(result).toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: undefined,
        });
        expect(fetchSpy).toHaveBeenCalledOnce();
      });

      it("returns ONBOARDING without kycLink when missing is unknown string", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            status: "incomplete",
            endorsements: [
              {
                name: "base",
                status: "approved",
                requirements: { complete: [], pending: [], missing: "unknown_requirement", issues: [] },
              },
            ],
          }),
        );

        const result = await bridge.getProvider({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: "cust-1",
        });

        expect(result).toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: undefined,
        });
        expect(fetchSpy).toHaveBeenCalledOnce();
      });

      it("returns ONBOARDING without kycLink when all endorsements have endorsement_not_available_in_customers_region", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            status: "incomplete",
            endorsements: [
              {
                name: "base",
                status: "approved",
                requirements: {
                  complete: [],
                  pending: [],
                  missing: null,
                  issues: ["endorsement_not_available_in_customers_region"],
                },
              },
            ],
          }),
        );

        const result = await bridge.getProvider({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: "cust-1",
        });

        expect(result).toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: undefined,
        });
        expect(fetchSpy).toHaveBeenCalledOnce();
      });

      it("returns ONBOARDING with kycLink when issues contain government_id_verification_failed", async () => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              status: "incomplete",
              endorsements: [
                {
                  name: "base",
                  status: "approved",
                  requirements: {
                    complete: [],
                    pending: [],
                    missing: null,
                    issues: ["government_id_verification_failed"],
                  },
                },
              ],
            }),
          )
          .mockResolvedValueOnce(fetchResponse({ url: "https://kyc.bridge.xyz/link" }));

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: "https://kyc.bridge.xyz/link",
        });
      });

      it("returns ONBOARDING with kycLink when issues contain invalid_brazilian_tax_id", async () => {
        vi.mocked(captureException).mockClear();
        const customer = { ...activeCustomer, status: "incomplete", endorsements: [invalidTaxId("pix_onramp")] };
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(fetchResponse(customer))
          .mockResolvedValueOnce(fetchResponse({ url: "https://kyc.bridge.xyz/link" }));

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: "https://kyc.bridge.xyz/link",
        });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bridge user onboarding"), {
          contexts: { bridgeUser: customer },
          level: "warning",
        });
      });

      it("returns ONBOARDING with kycLink when issues contain place_of_birth_missing nested in an object", async () => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              status: "incomplete",
              endorsements: [
                {
                  name: "base",
                  status: "approved",
                  requirements: {
                    complete: [],
                    pending: [],
                    missing: null,
                    issues: [{ place_of_birth: ["place_of_birth_missing"] }],
                  },
                },
              ],
            }),
          )
          .mockResolvedValueOnce(fetchResponse({ url: "https://kyc.bridge.xyz/link" }));

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: "https://kyc.bridge.xyz/link",
        });
      });

      it("returns ONBOARDING with kycLink when missing is tax_identification_number string", async () => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              status: "incomplete",
              endorsements: [
                {
                  name: "base",
                  status: "approved",
                  requirements: { complete: [], pending: [], missing: "tax_identification_number", issues: [] },
                },
              ],
            }),
          )
          .mockResolvedValueOnce(fetchResponse({ url: "https://kyc.bridge.xyz/link" }));

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: "https://kyc.bridge.xyz/link",
        });
      });

      it("returns ONBOARDING with kycLink when missing is source_of_funds_questionnaire string", async () => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              status: "incomplete",
              endorsements: [
                {
                  name: "base",
                  status: "approved",
                  requirements: {
                    complete: [],
                    pending: [],
                    missing: "source_of_funds_questionnaire",
                    issues: [],
                  },
                },
              ],
            }),
          )
          .mockResolvedValueOnce(fetchResponse({ url: "https://kyc.bridge.xyz/link" }));

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: "https://kyc.bridge.xyz/link",
        });
      });

      it("returns ONBOARDING with kycLink when missing contains source_of_funds_questionnaire in all_of", async () => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              status: "incomplete",
              endorsements: [
                {
                  name: "base",
                  status: "approved",
                  requirements: {
                    complete: [],
                    pending: [],
                    missing: { all_of: ["source_of_funds_questionnaire", "post_processing"] },
                    issues: [],
                  },
                },
              ],
            }),
          )
          .mockResolvedValueOnce(fetchResponse({ url: "https://kyc.bridge.xyz/link" }));

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: "https://kyc.bridge.xyz/link",
        });
      });

      it("returns ONBOARDING with kycLink when missing contains tax_identification_number in all_of", async () => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              status: "incomplete",
              endorsements: [
                {
                  name: "base",
                  status: "approved",
                  requirements: {
                    complete: [],
                    pending: [],
                    missing: { all_of: ["address_of_residence", "tax_identification_number"] },
                    issues: [],
                  },
                },
              ],
            }),
          )
          .mockResolvedValueOnce(fetchResponse({ url: "https://kyc.bridge.xyz/link" }));

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: "https://kyc.bridge.xyz/link",
        });
      });

      it("returns ONBOARDING with kycLink when missing contains tax_identification_number in any_of", async () => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              status: "incomplete",
              endorsements: [
                {
                  name: "base",
                  status: "approved",
                  requirements: {
                    complete: [],
                    pending: [],
                    missing: { any_of: ["source_of_funds_questionnaire", "tax_identification_number"] },
                    issues: [],
                  },
                },
              ],
            }),
          )
          .mockResolvedValueOnce(fetchResponse({ url: "https://kyc.bridge.xyz/link" }));

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: "https://kyc.bridge.xyz/link",
        });
      });

      it("returns ONBOARDING with kycLink when missing has nested all_of and any_of", async () => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              status: "incomplete",
              endorsements: [
                {
                  name: "base",
                  status: "approved",
                  requirements: {
                    complete: [],
                    pending: [],
                    missing: {
                      all_of: ["address_of_residence", { any_of: ["first_name", "tax_identification_number"] }],
                    },
                    issues: [],
                  },
                },
              ],
            }),
          )
          .mockResolvedValueOnce(fetchResponse({ url: "https://kyc.bridge.xyz/link" }));

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: "https://kyc.bridge.xyz/link",
        });
      });

      it("encodes redirect_uri in kyc link request", async () => {
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              status: "incomplete",
              endorsements: [
                {
                  name: "base",
                  status: "approved",
                  requirements: { complete: [], pending: [], missing: "tax_identification_number", issues: [] },
                },
              ],
            }),
          )
          .mockResolvedValueOnce(fetchResponse({ url: "https://kyc.bridge.xyz/link" }));

        await bridge.getProvider({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: "cust-1",
          redirectURL: "https://app.example.com/callback",
        });

        const kycCall = fetchSpy.mock.calls[1]?.[0] as string;
        expect(kycCall).toContain("redirect_uri="); // cspell:ignore Fapp Fcallback Fprovider Dbridge
        const parameter = new URL(kycCall).searchParams.get("redirect_uri");
        expect(parameter).toBeDefined();
        const redirect = new URL(parameter ?? "");
        expect(redirect.origin + redirect.pathname).toBe("https://app.example.com/callback");
        expect(redirect.searchParams.get("provider")).toBe("bridge");
      });

      it("omits redirect_uri from kyc link request when not provided", async () => {
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              status: "incomplete",
              endorsements: [
                {
                  name: "base",
                  status: "approved",
                  requirements: { complete: [], pending: [], missing: "tax_identification_number", issues: [] },
                },
              ],
            }),
          )
          .mockResolvedValueOnce(fetchResponse({ url: "https://kyc.bridge.xyz/link" }));

        await bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" });

        const kycCall = fetchSpy.mock.calls[1]?.[0] as string;
        expect(kycCall).not.toContain("redirect_uri");
      });

      it("captures exception when kyc link url is invalid", async () => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              status: "incomplete",
              endorsements: [
                {
                  name: "base",
                  status: "approved",
                  requirements: { complete: [], pending: [], missing: "tax_identification_number", issues: [] },
                },
              ],
            }),
          )
          .mockResolvedValueOnce(fetchResponse({ url: "not-a-valid-url" }));

        const result = await bridge.getProvider({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: "cust-1",
        });

        expect(result).toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: undefined,
        });
        expect(captureException).toHaveBeenCalledWith(
          expect.objectContaining({ message: 'Invalid URL: Received "not-a-valid-url"' }),
          expect.objectContaining({ level: "error" }),
        );
      });

      it("returns ONBOARDING without kycLink when nested missing has no matching targets", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            status: "incomplete",
            endorsements: [
              {
                name: "base",
                status: "approved",
                requirements: {
                  complete: [],
                  pending: [],
                  missing: { all_of: ["address_of_residence", { any_of: ["first_name", "last_name"] }] },
                  issues: [],
                },
              },
            ],
          }),
        );

        const result = await bridge.getProvider({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: "cust-1",
        });

        expect(result).toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: undefined,
        });
        expect(fetchSpy).toHaveBeenCalledOnce();
      });

      it("returns ONBOARDING without kycLink when getKycLink fails", async () => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              status: "incomplete",
              endorsements: [
                {
                  name: "base",
                  status: "approved",
                  requirements: { complete: [], pending: [], missing: "tax_identification_number", issues: [] },
                },
              ],
            }),
          )
          .mockResolvedValueOnce(fetchError(500, "bridge kyc error"));

        const result = await bridge.getProvider({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: "cust-1",
        });

        expect(result).toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: undefined,
        });
        expect(captureException).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ level: "error" }));
      });

      it("returns ONBOARDING without kycLink when blocklist overrides valid issue", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            status: "incomplete",
            endorsements: [
              {
                name: "base",
                status: "approved",
                requirements: {
                  complete: [],
                  pending: [],
                  missing: null,
                  issues: ["government_id_verification_failed", "blocklist_check_failed"],
                },
              },
            ],
          }),
        );

        const result = await bridge.getProvider({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: "cust-1",
        });

        expect(result.status).toBe("ONBOARDING");
        expect(result.kycLink).toBeUndefined();
        expect(fetchSpy).toHaveBeenCalledOnce();
      });

      it("returns ONBOARDING without kycLink when blocklist overrides valid missing", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            status: "incomplete",
            endorsements: [
              {
                name: "base",
                status: "approved",
                requirements: {
                  complete: [],
                  pending: [],
                  missing: "tax_identification_number",
                  issues: ["blocklist_check_failed"],
                },
              },
            ],
          }),
        );

        const result = await bridge.getProvider({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: "cust-1",
        });

        expect(result).toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: undefined,
        });
        expect(fetchSpy).toHaveBeenCalledOnce();
      });

      it("returns ONBOARDING without kycLink when region unavailable overrides valid issue", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            status: "incomplete",
            endorsements: [
              {
                name: "base",
                status: "approved",
                requirements: {
                  complete: [],
                  pending: [],
                  missing: null,
                  issues: ["government_id_verification_failed", "endorsement_not_available_in_customers_region"],
                },
              },
            ],
          }),
        );

        const result = await bridge.getProvider({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: "cust-1",
        });

        expect(result).toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: undefined,
        });
        expect(fetchSpy).toHaveBeenCalledOnce();
      });

      it("returns ONBOARDING with kycLink when only some endorsements have region issue", async () => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              status: "incomplete",
              endorsements: [
                {
                  name: "base",
                  status: "approved",
                  requirements: {
                    complete: [],
                    pending: [],
                    missing: null,
                    issues: ["endorsement_not_available_in_customers_region"],
                  },
                },
                {
                  name: "sepa",
                  status: "approved",
                  requirements: {
                    complete: [],
                    pending: [],
                    missing: null,
                    issues: ["government_id_verification_failed"],
                  },
                },
              ],
            }),
          )
          .mockResolvedValueOnce(fetchResponse({ url: "https://kyc.bridge.xyz/link" }));

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: "https://kyc.bridge.xyz/link",
        });
      });

      it("returns ONBOARDING with kycLink when active customer still has missing requirements", async () => {
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              endorsements: [
                {
                  name: "base",
                  status: "incomplete",
                  requirements: {
                    complete: [],
                    pending: [],
                    missing: {
                      all_of: [
                        "sof_individual_primary_purpose",
                        {
                          any_of: [
                            { all_of: ["selfie_document_in_persona", "selfie_verification"] },
                            "proof_of_address_document",
                            "gov_id_address_to_residential_address_match",
                          ],
                        },
                      ],
                    },
                    issues: ["database_check_failed_on_address", "database_check_failed_on_birth_date"],
                  },
                },
              ],
            }),
          )
          .mockResolvedValueOnce(fetchResponse({ url: "https://kyc.bridge.xyz/link" }));

        await expect(
          bridge.getProvider({
            accountType: "consumer",
            credentialId: "cred-1",
            customerId: "cust-1",
            redirectURL: "https://app.example.com/callback",
          }),
        ).resolves.toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: "https://kyc.bridge.xyz/link",
        });
        expect(captureException).not.toHaveBeenCalled();
        const redirect = new URL(new URL(fetchSpy.mock.calls[1]?.[0] as string).searchParams.get("redirect_uri") ?? "");
        expect(redirect.origin + redirect.pathname).toBe("https://app.example.com/callback");
        expect(redirect.searchParams.get("provider")).toBe("bridge");
      });

      it("returns ONBOARDING with kycLink when active customer has database check issues", async () => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              endorsements: [
                {
                  name: "base",
                  status: "incomplete",
                  requirements: {
                    complete: [],
                    pending: [],
                    missing: null,
                    issues: ["database_check_failed_on_birth_date"],
                  },
                },
              ],
            }),
          )
          .mockResolvedValueOnce(fetchResponse({ url: "https://kyc.bridge.xyz/link" }));

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          kycLink: "https://kyc.bridge.xyz/link",
        });
      });

      it("returns ACTIVE with GBP from faster_payments endorsement", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            endorsements: [endorsement("base", "approved"), endorsement("faster_payments", "approved")],
          }),
        );

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD", "GBP"] },
          offramp: { currencies: [...baseCurrencies, "USD", "GBP"] },
          futureRequirement: undefined,
        });
      });

      it("returns ACTIVE with currencies from approved endorsements", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            endorsements: [endorsement("base", "approved"), endorsement("sepa", "approved")],
          }),
        );

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD", "EUR"] },
          offramp: { currencies: [...baseCurrencies, "USD", "EUR"] },
          futureRequirement: undefined,
        });
      });

      it("returns ACTIVE with BRL once when bridge grants pix alongside its directional endorsements", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            endorsements: [
              endorsement("base", "approved"),
              endorsement("pix", "approved"),
              endorsement("pix_offramp", "approved"),
              endorsement("pix_onramp", "approved"),
            ],
          }),
        );

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD", "BRL"] },
          offramp: { currencies: [...baseCurrencies, "USD", "BRL"] },
          futureRequirement: undefined,
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns ACTIVE with BRL only on the direction its endorsement grants", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            endorsements: [endorsement("base", "approved"), endorsement("pix_offramp", "approved")],
          }),
        );

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD"] },
          offramp: { currencies: [...baseCurrencies, "USD", "BRL"] },
          futureRequirement: undefined,
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("keeps approved rails and captures when bridge returns an unrecognized endorsement", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            endorsements: [endorsement("base", "approved"), { ...endorsement("sepa", "approved"), name: "ach_push" }],
          }),
        );

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD"] },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          futureRequirement: undefined,
        });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("unknown bridge endorsement"), {
          contexts: { bridge: { endorsement: "ach_push" } },
          level: "error",
        });
      });

      it("returns the four crypto offramp options regardless of endorsements", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchResponse({ ...activeCustomer, endorsements: [] }));

        const result = await bridge.getProvider({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: "cust-1",
        });

        expect(result.offramp.currencies).toStrictEqual([
          { currency: "USDC", network: "BASE" },
          { currency: "USDC", network: "SOLANA" },
          { currency: "USDC", network: "STELLAR" },
          { currency: "USDT", network: "TRON" },
        ]);
      });

      it("omits crypto rails on the native network", async () => {
        chainMock.id = baseSepolia.id;
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({ ...activeCustomer, endorsements: [endorsement("base", "approved")] }),
        );

        await expect(
          bridge.getProvider({ accountType: "business", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: {
            currencies: [
              { currency: "USDC", network: "SOLANA" },
              { currency: "USDC", network: "STELLAR" },
              { currency: "USDT", network: "TRON" },
              "USD",
            ],
          },
          offramp: {
            currencies: [
              { currency: "USDC", network: "SOLANA" },
              { currency: "USDC", network: "STELLAR" },
              { currency: "USDT", network: "TRON" },
              "USD",
            ],
          },
          futureRequirement: undefined,
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("skips non-approved endorsements and continues collecting", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            endorsements: [
              endorsement("base", "approved"),
              endorsement("sepa", "incomplete"),
              endorsement("pix", "approved"),
            ],
          }),
        );

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD", "BRL"] },
          offramp: { currencies: [...baseCurrencies, "USD", "BRL"] },
          futureRequirement: undefined,
        });
        expect(captureException).toHaveBeenCalledWith(
          expect.objectContaining({ message: "endorsement not approved" }),
          expect.objectContaining({ level: "warning" }),
        );
      });

      it("captures exception for additional requirements on endorsement", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            endorsements: [{ ...endorsement("base", "approved"), additional_requirements: ["tos_acceptance"] }],
          }),
        );

        const result = await bridge.getProvider({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: "cust-1",
        });

        expect(result).toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD"] },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          futureRequirement: undefined,
        });
        expect(captureException).toHaveBeenCalledWith(
          expect.objectContaining({ message: "additional requirements" }),
          expect.objectContaining({ level: "warning" }),
        );
      });

      it("captures exception for missing requirements on endorsement", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            endorsements: [
              {
                ...endorsement("base", "approved"),
                requirements: { complete: [], pending: [], missing: "post_processing", issues: [] },
              },
            ],
          }),
        );

        const result = await bridge.getProvider({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: "cust-1",
        });

        expect(result).toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD"] },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          futureRequirement: undefined,
        });
        expect(captureException).toHaveBeenCalledWith(
          expect.objectContaining({ message: "requirements missing" }),
          expect.objectContaining({ level: "warning" }),
        );
      });

      it("returns ACTIVE without consulting persona when bridge_enable is unset", async () => {
        const getAccount = vi.spyOn(persona, "getAccount");
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({ ...activeCustomer, endorsements: [endorsement("base", "approved")] }),
        );

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD"] },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          futureRequirement: undefined,
        });
        expect(getAccount).not.toHaveBeenCalled();
      });

      it("returns ACTIVE without consulting persona when bridge_enable is true", async () => {
        const getAccount = vi.spyOn(persona, "getAccount").mockResolvedValueOnce(personaAccount);
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({ ...activeCustomer, endorsements: [endorsement("base", "approved")] }),
        );

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD"] },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          futureRequirement: undefined,
        });
        expect(getAccount).not.toHaveBeenCalled();
      });

      it("returns ACTIVE with futureRequirement when a future requirement falls within the window", async () => {
        const date = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              endorsements: [
                {
                  ...endorsement("base", "approved"),
                  future_requirements: [{ effective_date: date, pending: [], missing: null, issues: [] }],
                },
              ],
            }),
          )
          .mockResolvedValueOnce(fetchResponse({ url: "https://kyc.bridge.xyz/link" }));

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD"] },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          futureRequirement: { url: "https://kyc.bridge.xyz/link", date },
        });
        expect(fetchSpy.mock.calls[1]?.[0]).toBe("https://bridge.test/customers/cust-123/kyc_link");
      });

      it("returns ACTIVE without futureRequirement when future requirement has pending items", async () => {
        const date = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            endorsements: [
              {
                ...endorsement("base", "approved"),
                future_requirements: [{ effective_date: date, pending: ["task-1"], missing: null, issues: [] }],
              },
            ],
          }),
        );

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD"] },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          futureRequirement: undefined,
        });
        expect(fetchSpy).toHaveBeenCalledOnce();
      });

      it("returns ACTIVE without futureRequirement when all future requirements are beyond the window", async () => {
        const date = new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10);
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            endorsements: [
              {
                ...endorsement("base", "approved"),
                future_requirements: [{ effective_date: date, pending: [], missing: null, issues: [] }],
              },
            ],
          }),
        );

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD"] },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          futureRequirement: undefined,
        });
        expect(fetchSpy).toHaveBeenCalledOnce();
      });

      it("picks the earliest in-window future requirement when multiple apply unordered", async () => {
        const later = new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10);
        const earlier = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
        const middle = new Date(Date.now() + 15 * 86_400_000).toISOString().slice(0, 10);
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              endorsements: [
                {
                  ...endorsement("base", "approved"),
                  future_requirements: [
                    { effective_date: later, pending: [], missing: null, issues: [] },
                    { effective_date: earlier, pending: [], missing: null, issues: [] },
                    { effective_date: middle, pending: [], missing: null, issues: [] },
                  ],
                },
              ],
            }),
          )
          .mockResolvedValueOnce(fetchResponse({ url: "https://kyc.bridge.xyz/link" }));

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toMatchObject({
          futureRequirement: { url: "https://kyc.bridge.xyz/link", date: earlier },
        });
      });

      it("ignores beyond-window items and returns the in-window one", async () => {
        const inWindow = new Date(Date.now() + 12 * 86_400_000).toISOString().slice(0, 10);
        const beyond = new Date(Date.now() + 200 * 86_400_000).toISOString().slice(0, 10);
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              endorsements: [
                {
                  ...endorsement("base", "approved"),
                  future_requirements: [
                    { effective_date: beyond, pending: [], missing: null, issues: [] },
                    { effective_date: inWindow, pending: [], missing: null, issues: [] },
                  ],
                },
              ],
            }),
          )
          .mockResolvedValueOnce(fetchResponse({ url: "https://kyc.bridge.xyz/link" }));

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toMatchObject({
          futureRequirement: { url: "https://kyc.bridge.xyz/link", date: inWindow },
        });
      });

      it("skips in-window items with pending and picks the next in-window one", async () => {
        const pendingDate = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
        const cleanDate = new Date(Date.now() + 12 * 86_400_000).toISOString().slice(0, 10);
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              endorsements: [
                {
                  ...endorsement("base", "approved"),
                  future_requirements: [
                    { effective_date: pendingDate, pending: ["task-1"], missing: null, issues: [] },
                    { effective_date: cleanDate, pending: [], missing: null, issues: [] },
                  ],
                },
              ],
            }),
          )
          .mockResolvedValueOnce(fetchResponse({ url: "https://kyc.bridge.xyz/link" }));

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toMatchObject({
          futureRequirement: { url: "https://kyc.bridge.xyz/link", date: cleanDate },
        });
      });

      it("aggregates future_requirements across multiple endorsements and picks the earliest", async () => {
        const baseDate = new Date(Date.now() + 25 * 86_400_000).toISOString().slice(0, 10);
        const sepaDate = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              endorsements: [
                {
                  ...endorsement("base", "approved"),
                  future_requirements: [{ effective_date: baseDate, pending: [], missing: null, issues: [] }],
                },
                {
                  ...endorsement("sepa", "approved"),
                  future_requirements: [{ effective_date: sepaDate, pending: [], missing: null, issues: [] }],
                },
              ],
            }),
          )
          .mockResolvedValueOnce(fetchResponse({ url: "https://kyc.bridge.xyz/link" }));

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toMatchObject({
          futureRequirement: { url: "https://kyc.bridge.xyz/link", date: sepaDate },
        });
      });

      it("returns undefined when every in-window item has pending", async () => {
        const a = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
        const b = new Date(Date.now() + 15 * 86_400_000).toISOString().slice(0, 10);
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            endorsements: [
              {
                ...endorsement("base", "approved"),
                future_requirements: [
                  { effective_date: a, pending: ["task-a"], missing: null, issues: [] },
                  { effective_date: b, pending: ["task-b"], missing: null, issues: [] },
                ],
              },
            ],
          }),
        );

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD"] },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          futureRequirement: undefined,
        });
        expect(fetchSpy).toHaveBeenCalledOnce();
      });

      it("captures exception and returns undefined when effective_date cannot be parsed", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            endorsements: [
              {
                ...endorsement("base", "approved"),
                future_requirements: [{ effective_date: "not-a-date", pending: [], missing: null, issues: [] }],
              },
            ],
          }),
        );

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD"] },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          futureRequirement: undefined,
        });
        expect(fetchSpy).toHaveBeenCalledOnce();
        expect(captureException).toHaveBeenCalledWith(new Error("invalid bridge future requirement effective date"), {
          contexts: { bridge: { effectiveDate: "not-a-date" } },
          level: "error",
        });
      });

      it("captures exception and returns undefined when futureRequirement fetch fails", async () => {
        const date = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              endorsements: [
                {
                  ...endorsement("base", "approved"),
                  future_requirements: [{ effective_date: date, pending: [], missing: null, issues: [] }],
                },
              ],
            }),
          )
          .mockResolvedValueOnce(fetchError(500, "boom"));

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD"] },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          futureRequirement: undefined,
        });
        expect(captureException).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ level: "error" }));
      });

      it("returns ACTIVE with kycLink when a brazilian tax id is invalid", async () => {
        vi.mocked(captureException).mockClear();
        const endorsements = [endorsement("base", "approved"), invalidTaxId("pix_offramp"), invalidTaxId("pix_onramp")];
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              endorsements,
            }),
          )
          .mockResolvedValueOnce(fetchResponse({ url: "https://kyc.bridge.xyz/link" }));

        await expect(
          bridge.getProvider({
            accountType: "consumer",
            credentialId: "cred-1",
            customerId: "cust-1",
            redirectURL: "https://app.test/add-funds",
          }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD"] },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          futureRequirement: undefined,
          kycLink: "https://kyc.bridge.xyz/link",
          kycCurrencies: { onramp: ["BRL"], offramp: ["BRL"] },
        });
        expect(fetchSpy).toHaveBeenCalledTimes(2);
        expect(fetchSpy.mock.calls[1]?.[0]).toBe(
          "https://bridge.test/customers/cust-123/kyc_link?dedicated=true&redirect_uri=https%3A%2F%2Fapp.test%2Fadd-funds%3Fprovider%3Dbridge",
        );
        expectNotApproved(endorsements);
      });

      it("returns kycCurrencies only for the ramp the fixable endorsement serves", async () => {
        vi.mocked(captureException).mockClear();
        const endorsements = [endorsement("base", "approved"), invalidTaxId("pix_offramp")];
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              endorsements,
            }),
          )
          .mockResolvedValueOnce(fetchResponse({ url: "https://kyc.bridge.xyz/link" }));

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD"] },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          futureRequirement: undefined,
          kycLink: "https://kyc.bridge.xyz/link",
          kycCurrencies: { onramp: [], offramp: ["BRL"] },
        });
        expectNotApproved(endorsements);
      });

      it("skips the kyc link when an approved endorsement already serves the fixable currencies", async () => {
        vi.mocked(captureException).mockClear();
        const endorsements = [
          endorsement("base", "approved"),
          endorsement("pix", "approved"),
          invalidTaxId("pix_onramp"),
        ];
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            endorsements,
          }),
        );

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD", "BRL"] },
          offramp: { currencies: [...baseCurrencies, "USD", "BRL"] },
          futureRequirement: undefined,
        });
        expect(fetchSpy).toHaveBeenCalledOnce();
        expectNotApproved(endorsements);
      });

      it("returns ACTIVE without kycLink when a non-approved endorsement has no fixable issue", async () => {
        vi.mocked(captureException).mockClear();
        const endorsements = [
          endorsement("base", "approved"),
          {
            ...endorsement("pix_onramp", "incomplete"),
            requirements: {
              complete: [],
              pending: [],
              missing: null,
              issues: ["endorsement_not_available_in_customers_region"],
            },
          },
        ];
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            endorsements,
          }),
        );

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD"] },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          futureRequirement: undefined,
        });
        expect(fetchSpy).toHaveBeenCalledOnce();
        expectNotApproved(endorsements);
      });

      it("returns ACTIVE with reviewCurrencies while bridge reviews a fixed tax id", async () => {
        vi.mocked(captureException).mockClear();
        const endorsements = [endorsement("base", "approved"), reviewing("pix_offramp"), reviewing("pix_onramp")];
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            endorsements,
          }),
        );

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD"] },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          futureRequirement: undefined,
          reviewCurrencies: { onramp: ["BRL"], offramp: ["BRL"] },
        });
        expect(fetchSpy).toHaveBeenCalledOnce();
        expectNotApproved(endorsements);
      });

      it.each([
        { case: "still missing requirements", changes: { missing: { all_of: ["account_processing"] } } },
        { case: "not pending review", changes: { pending: [] } },
        { case: "carrying another issue", changes: { issues: ["sanctions_check_failed"] } },
      ])("returns ACTIVE without reviewCurrencies when the endorsement is $case", async ({ changes }) => {
        vi.mocked(captureException).mockClear();
        const pending = reviewing("pix_onramp");
        const endorsements = [
          endorsement("base", "approved"),
          { ...pending, requirements: { ...pending.requirements, ...changes } },
        ];
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            endorsements,
          }),
        );

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD"] },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          futureRequirement: undefined,
        });
        expectNotApproved(endorsements);
      });

      it.each([
        {
          case: "owes additional requirements",
          endorsements: [
            endorsement("base", "approved"),
            { ...reviewing("pix_onramp"), additional_requirements: ["tos_v2_acceptance"] },
          ],
        },
        {
          case: "is revoked",
          endorsements: [endorsement("base", "approved"), { ...reviewing("pix_onramp"), status: "revoked" }],
        },
        {
          case: "belongs to a customer failing the blocklist check",
          endorsements: [
            endorsement("base", "approved"),
            {
              ...endorsement("sepa", "incomplete"),
              requirements: { complete: [], pending: [], missing: null, issues: ["blocklist_check_failed"] },
            },
            reviewing("pix_onramp"),
          ],
        },
      ])("returns ACTIVE without reviewCurrencies when the endorsement $case", async ({ endorsements }) => {
        vi.mocked(captureException).mockClear();
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchResponse({ ...activeCustomer, endorsements }));

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD"] },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          futureRequirement: undefined,
        });
        expectNotApproved(endorsements);
      });

      it("keeps currencies an approved endorsement serves out of reviewCurrencies", async () => {
        vi.mocked(captureException).mockClear();
        const endorsements = [endorsement("base", "approved"), endorsement("pix_onramp", "approved"), reviewing("pix")];
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            endorsements,
          }),
        );

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD", "BRL"] },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          futureRequirement: undefined,
          reviewCurrencies: { onramp: [], offramp: ["BRL"] },
        });
        expectNotApproved(endorsements);
      });

      it("returns kycCurrencies over reviewCurrencies for the same currency and ramp", async () => {
        vi.mocked(captureException).mockClear();
        const endorsements = [endorsement("base", "approved"), reviewing("pix"), invalidTaxId("pix_onramp")];
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              endorsements,
            }),
          )
          .mockResolvedValueOnce(fetchResponse({ url: "https://kyc.bridge.xyz/link" }));

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD"] },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          futureRequirement: undefined,
          kycLink: "https://kyc.bridge.xyz/link",
          kycCurrencies: { onramp: ["BRL"], offramp: [] },
          reviewCurrencies: { onramp: [], offramp: ["BRL"] },
        });
        expectNotApproved(endorsements);
      });

      it("returns reviewCurrencies for a currency whose kyc link fails", async () => {
        vi.mocked(captureException).mockClear();
        const endorsements = [endorsement("base", "approved"), reviewing("pix"), invalidTaxId("pix_onramp")];
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              endorsements,
            }),
          )
          .mockResolvedValueOnce(fetchResponse({ url: "" }));

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD"] },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          futureRequirement: undefined,
          reviewCurrencies: { onramp: ["BRL"], offramp: ["BRL"] },
        });
        expect(captureException).toHaveBeenCalledTimes(3);
        expect(captureException).toHaveBeenNthCalledWith(1, new Error("endorsement not approved"), {
          contexts: { bridge: { bridgeId: "cust-1", endorsement: endorsements[1] } },
          level: "warning",
        });
        expect(captureException).toHaveBeenNthCalledWith(2, new Error("endorsement not approved"), {
          contexts: { bridge: { bridgeId: "cust-1", endorsement: endorsements[2] } },
          level: "warning",
        });
        expect(captureException).toHaveBeenNthCalledWith(3, expect.any(ValiError), { level: "error" });
      });

      it("captures exception and reports fixable currency in review when bridge returns an empty link", async () => {
        vi.mocked(captureException).mockClear();
        const endorsements = [endorsement("base", "approved"), invalidTaxId("pix_onramp")];
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              endorsements,
            }),
          )
          .mockResolvedValueOnce(fetchResponse({ url: "" }));

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD"] },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          futureRequirement: undefined,
          reviewCurrencies: { onramp: ["BRL"], offramp: [] },
        });
        expect(captureException).toHaveBeenCalledTimes(2);
        expect(captureException).toHaveBeenNthCalledWith(1, new Error("endorsement not approved"), {
          contexts: { bridge: { bridgeId: "cust-1", endorsement: invalidTaxId("pix_onramp") } },
          level: "warning",
        });
        expect(captureException).toHaveBeenNthCalledWith(2, expect.any(ValiError), { level: "error" });
      });

      it.each([
        {
          case: "failing the blocklist check",
          issues: ["blocklist_check_failed", "invalid_brazilian_tax_id"],
          status: "incomplete",
        },
        {
          case: "unavailable in region",
          issues: ["endorsement_not_available_in_customers_region", "invalid_brazilian_tax_id"],
          status: "incomplete",
        },
        { case: "revoked", issues: ["invalid_brazilian_tax_id"], status: "revoked" },
      ] as const)("returns ACTIVE without kycLink when the endorsement is $case", async ({ issues, status }) => {
        vi.mocked(captureException).mockClear();
        const endorsements = [
          endorsement("base", "approved"),
          {
            ...endorsement("pix_onramp", status),
            requirements: { complete: [], pending: [], missing: null, issues },
          },
        ];
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            endorsements,
          }),
        );

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD"] },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          futureRequirement: undefined,
        });
        expect(fetchSpy).toHaveBeenCalledOnce();
        expectNotApproved(endorsements);
      });

      it("returns ACTIVE without reviewCurrencies for business customers", async () => {
        vi.mocked(captureException).mockClear();
        const endorsements = [
          endorsement("base", "approved"),
          {
            ...endorsement("sepa", "incomplete"),
            requirements: { complete: [], pending: ["sanctions_screen"], missing: null, issues: [] },
          },
        ];
        chainMock.id = base.id;
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            endorsements,
          }),
        );

        await expect(
          bridge.getProvider({ accountType: "business", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...businessCurrencies, "USD"] },
          offramp: { currencies: [...businessCurrencies, "USD"] },
          futureRequirement: undefined,
        });
        expectNotApproved(endorsements);
      });

      it("returns ACTIVE without kycLink for business customers with a fixable issue", async () => {
        vi.mocked(captureException).mockClear();
        const endorsements = [
          endorsement("base", "approved"),
          {
            ...endorsement("sepa", "incomplete"),
            requirements: {
              complete: [],
              pending: [],
              missing: null,
              issues: ["government_id_verification_failed"],
            },
          },
        ];
        chainMock.id = base.id;
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({
            ...activeCustomer,
            endorsements,
          }),
        );

        await expect(
          bridge.getProvider({ accountType: "business", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...businessCurrencies, "USD"] },
          offramp: { currencies: [...businessCurrencies, "USD"] },
          futureRequirement: undefined,
        });
        expect(fetchSpy).toHaveBeenCalledOnce();
        expectNotApproved(endorsements);
      });

      it("captures exception and reports fixable currency in review when the link fetch fails", async () => {
        vi.mocked(captureException).mockClear();
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            fetchResponse({
              ...activeCustomer,
              endorsements: [endorsement("base", "approved"), invalidTaxId("pix_onramp")],
            }),
          )
          .mockResolvedValueOnce(fetchError(500, "boom"));

        await expect(
          bridge.getProvider({ accountType: "consumer", credentialId: "cred-1", customerId: "cust-1" }),
        ).resolves.toStrictEqual({
          status: "ACTIVE",
          onramp: { currencies: [...baseCurrencies, "USD"] },
          offramp: { currencies: [...baseCurrencies, "USD"] },
          futureRequirement: undefined,
          reviewCurrencies: { onramp: ["BRL"], offramp: [] },
        });
        expect(captureException).toHaveBeenCalledTimes(2);
        expect(captureException).toHaveBeenNthCalledWith(1, new Error("endorsement not approved"), {
          contexts: { bridge: { bridgeId: "cust-1", endorsement: invalidTaxId("pix_onramp") } },
          level: "warning",
        });
        expect(captureException).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({ name: "Bridge500", message: "boom", status: 500 }),
          { level: "error" },
        );
      });
    });

    describe("without existing customer", () => {
      it("throws when persona account not found", async () => {
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({ data: [] });

        await expect(bridge.getProvider({ accountType: "consumer", credentialId: "cred-1" })).rejects.toThrow(
          "no persona account",
        );
      });

      it("throws when enabled account is invalid", async () => {
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({
          data: [{ ...enabledPersonaAccount, attributes: { ...enabledPersonaAccount.attributes, "name-first": 3 } }],
        });

        const error = await bridge
          .getProvider({ accountType: "consumer", credentialId: "cred-1" })
          .catch((error_: unknown) => error_);

        expect(error).toBeInstanceOf(ValiError);
        expect((error as ValiError<typeof BridgeAccount>).issues).toStrictEqual([
          {
            kind: "schema",
            type: "string",
            input: undefined,
            expected: "string",
            received: "3",
            message: "Invalid type: Expected string but received 3",
            path: [
              { type: "object", origin: "value", key: "attributes" },
              { type: "object", origin: "value", key: "name-first" },
            ],
          },
        ]);
        expect(setContext).toHaveBeenCalledExactlyOnceWith("validation", {
          flatten: { nested: { "attributes.name-first": ["Invalid type: Expected string but received 3"] } },
        });
      });

      it("returns NOT_STARTED when enabled account misses fields", async () => {
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({ data: [incompletePersonaAccount] });
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchResponse({ url: "https://tos.link/agree" }));

        await expect(bridge.getProvider({ accountType: "consumer", credentialId: "cred-1" })).resolves.toStrictEqual({
          status: "NOT_STARTED",
          tosLink: "https://tos.link/agree",
          onramp: { currencies: [...baseCurrencies, "USD", "EUR"] },
          offramp: { currencies: [...baseCurrencies, "USD", "EUR"] },
        });
        expect(captureException).not.toHaveBeenCalled();
        expect(setContext).not.toHaveBeenCalled();
      });

      it("returns NOT_STARTED when incomplete account has no documents", async () => {
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({
          data: [
            {
              ...incompletePersonaAccount,
              attributes: {
                ...incompletePersonaAccount.attributes,
                fields: { ...incompletePersonaAccount.attributes.fields, documents: { value: null } },
              },
            },
          ],
        });
        vi.spyOn(persona, "getDocumentForBridge");
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchResponse({ url: "https://tos.link/agree" }));

        await expect(bridge.getProvider({ accountType: "consumer", credentialId: "cred-1" })).resolves.toStrictEqual({
          status: "NOT_STARTED",
          tosLink: "https://tos.link/agree",
          onramp: { currencies: [...baseCurrencies, "USD", "EUR"] },
          offramp: { currencies: [...baseCurrencies, "USD", "EUR"] },
        });
        expect(persona.getDocumentForBridge).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
        expect(setContext).not.toHaveBeenCalled();
      });

      it("returns NOT_STARTED when incomplete account has unsupported id class", async () => {
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({
          data: [withDocumentClass(incompletePersonaAccount, "wp")],
        });
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchResponse({ url: "https://tos.link/agree" }));

        await expect(bridge.getProvider({ accountType: "consumer", credentialId: "cred-1" })).resolves.toStrictEqual({
          status: "NOT_STARTED",
          tosLink: "https://tos.link/agree",
          onramp: { currencies: [...baseCurrencies, "USD", "EUR"] },
          offramp: { currencies: [...baseCurrencies, "USD", "EUR"] },
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("throws when incomplete US account has no SSN", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({
          data: [
            {
              ...incompletePersonaAccount,
              attributes: { ...incompletePersonaAccount.attributes, "country-code": "US" },
            },
          ],
        });

        await expect(bridge.getProvider({ accountType: "consumer", credentialId: "cred-1" })).rejects.toThrow(
          "no social security number",
        );
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
        expect(setContext).not.toHaveBeenCalled();
      });

      it("throws when incomplete US account has no SSN nor documents", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({
          data: [
            {
              ...incompletePersonaAccount,
              attributes: {
                ...incompletePersonaAccount.attributes,
                "country-code": "US",
                fields: { ...incompletePersonaAccount.attributes.fields, documents: { value: null } },
              },
            },
          ],
        });

        await expect(bridge.getProvider({ accountType: "consumer", credentialId: "cred-1" })).rejects.toThrow(
          "no social security number",
        );
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
        expect(setContext).not.toHaveBeenCalled();
      });

      it("throws when incomplete account has invalid country nor documents", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({
          data: [
            {
              ...incompletePersonaAccount,
              attributes: {
                ...incompletePersonaAccount.attributes,
                "country-code": "XX",
                fields: { ...incompletePersonaAccount.attributes.fields, documents: { value: null } },
              },
            },
          ],
        });

        await expect(bridge.getProvider({ accountType: "consumer", credentialId: "cred-1" })).rejects.toThrow(
          "no country alpha3",
        );
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
        expect(setContext).not.toHaveBeenCalled();
      });

      it("returns NOT_STARTED when incomplete account has no country", async () => {
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({
          data: [
            {
              ...incompletePersonaAccount,
              attributes: { ...incompletePersonaAccount.attributes, "country-code": null },
            },
          ],
        });
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchResponse({ url: "https://tos.link/agree" }));

        await expect(bridge.getProvider({ accountType: "consumer", credentialId: "cred-1" })).resolves.toStrictEqual({
          status: "NOT_STARTED",
          tosLink: "https://tos.link/agree",
          onramp: { currencies: [...baseCurrencies, "USD", "EUR"] },
          offramp: { currencies: [...baseCurrencies, "USD", "EUR"] },
        });
        expect(captureException).not.toHaveBeenCalled();
        expect(setContext).not.toHaveBeenCalled();
      });

      it("returns ONBOARDING when account lacks basic fields", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({
          data: [{ id: "account-123", type: "account", attributes: {} }],
        });

        const result = await bridge.getProvider({ accountType: "consumer", credentialId: "cred-1" });

        expect(persona.getUnknownAccount).toHaveBeenCalledWith("cred-1");
        expect(result).toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: onboardingCurrencies },
        });
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
        expect(setContext).not.toHaveBeenCalled();
      });

      it("returns NOT_AVAILABLE when country is denylisted", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({
          data: [{ ...personaAccount, attributes: { ...personaAccount.attributes, "country-code": "ID" } }],
        });

        const result = await bridge.getProvider({ accountType: "consumer", credentialId: "cred-1" });

        expect(result).toStrictEqual({
          onramp: { currencies: [] },
          offramp: { currencies: [] },
          status: "NOT_AVAILABLE",
        });
        expect(fetchSpy).not.toHaveBeenCalled();
      });

      it("returns ONBOARDING when bridge_enable is missing", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({ data: [personaAccount] });

        const result = await bridge.getProvider({ accountType: "consumer", credentialId: "cred-1" });

        expect(result).toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: onboardingCurrencies },
        });
        expect(fetchSpy).not.toHaveBeenCalled();
      });

      it("returns ONBOARDING when bridge_enable is false", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({
          data: [
            {
              ...personaAccount,
              attributes: {
                ...personaAccount.attributes,
                fields: { ...personaAccount.attributes.fields, bridge_enable: { value: false } },
              },
            },
          ],
        });

        const result = await bridge.getProvider({ accountType: "consumer", credentialId: "cred-1" });

        expect(result).toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: onboardingCurrencies },
        });
        expect(fetchSpy).not.toHaveBeenCalled();
      });

      it("returns ONBOARDING when bridge_enable value is null", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({
          data: [
            {
              ...personaAccount,
              attributes: {
                ...personaAccount.attributes,
                fields: { ...personaAccount.attributes.fields, bridge_enable: { value: null } },
              },
            },
          ],
        });

        const result = await bridge.getProvider({ accountType: "consumer", credentialId: "cred-1" });

        expect(result).toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: onboardingCurrencies },
        });
        expect(fetchSpy).not.toHaveBeenCalled();
      });

      it("returns ONBOARDING when bridge_enable value is not boolean", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({
          data: [
            {
              ...personaAccount,
              attributes: {
                ...personaAccount.attributes,
                fields: { ...personaAccount.attributes.fields, bridge_enable: { value: "true" } },
              },
            },
          ],
        });

        const result = await bridge.getProvider({ accountType: "consumer", credentialId: "cred-1" });

        expect(result).toStrictEqual({
          status: "ONBOARDING",
          onramp: { currencies: onboardingCurrencies },
          offramp: { currencies: onboardingCurrencies },
        });
        expect(fetchSpy).not.toHaveBeenCalled();
      });

      it.each(["wp", "unknown_type"])(
        "returns NOT_STARTED when id class %s is not supported by bridge",
        async (idClass) => {
          vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({
            data: [withDocumentClass(enabledPersonaAccount, idClass)],
          });
          vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchResponse({ url: "https://tos.link/agree" }));

          await expect(bridge.getProvider({ accountType: "consumer", credentialId: "cred-1" })).resolves.toStrictEqual({
            status: "NOT_STARTED",
            tosLink: "https://tos.link/agree",
            onramp: { currencies: [...baseCurrencies, "USD", "EUR"] },
            offramp: { currencies: [...baseCurrencies, "USD", "EUR"] },
          });
          expect(captureException).not.toHaveBeenCalled();
        },
      );

      it("returns NOT_STARTED when enabled account has no documents", async () => {
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({
          data: [
            {
              ...enabledPersonaAccount,
              attributes: {
                ...enabledPersonaAccount.attributes,
                fields: { ...enabledPersonaAccount.attributes.fields, documents: { value: [] } },
              },
            },
          ],
        });
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchResponse({ url: "https://tos.link/agree" }));

        await expect(bridge.getProvider({ accountType: "consumer", credentialId: "cred-1" })).resolves.toStrictEqual({
          status: "NOT_STARTED",
          tosLink: "https://tos.link/agree",
          onramp: { currencies: [...baseCurrencies, "USD", "EUR"] },
          offramp: { currencies: [...baseCurrencies, "USD", "EUR"] },
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("throws when country alpha3 conversion fails", async () => {
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({
          data: [
            {
              ...enabledPersonaAccount,
              attributes: { ...enabledPersonaAccount.attributes, "country-code": "INVALID" },
            },
          ],
        });

        await expect(bridge.getProvider({ accountType: "consumer", credentialId: "cred-1" })).rejects.toThrow(
          "no country alpha3",
        );
      });

      it("throws when US user has no SSN", async () => {
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({
          data: [
            {
              ...enabledPersonaAccount,
              attributes: {
                ...enabledPersonaAccount.attributes,
                "country-code": "US",
                "social-security-number": null,
              },
            },
          ],
        });

        await expect(bridge.getProvider({ accountType: "consumer", credentialId: "cred-1" })).rejects.toThrow(
          "no social security number",
        );
      });

      it("returns NOT_STARTED with basic currencies for standard country", async () => {
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({ data: [enabledPersonaAccount] });
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchResponse({ url: "https://tos.link/agree" }));

        await expect(bridge.getProvider({ accountType: "consumer", credentialId: "cred-1" })).resolves.toStrictEqual({
          status: "NOT_STARTED",
          tosLink: "https://tos.link/agree",
          onramp: { currencies: [...baseCurrencies, "USD", "EUR"] },
          offramp: { currencies: [...baseCurrencies, "USD", "EUR"] },
        });
      });

      it("returns NOT_STARTED with a business tos link when no customer exists", async () => {
        chainMock.id = base.id;
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(fetchResponse({ url: "https://tos.link/agree" }));

        await expect(bridge.getProvider({ accountType: "business", credentialId: "cred-1" })).resolves.toStrictEqual({
          status: "NOT_STARTED",
          tosLink: "https://tos.link/agree",
          onramp: { currencies: [...businessCurrencies, "USD", "EUR"] },
          offramp: { currencies: [...businessCurrencies, "USD", "EUR"] },
        });
        expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://bridge.test/customers/tos_links");
      });

      it("appends the redirect URL with the provider param to the business tos link", async () => {
        chainMock.id = base.id;
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(fetchResponse({ url: "https://tos.link/agree" }));

        const result = await bridge.getProvider({
          accountType: "business",
          credentialId: "cred-1",
          redirectURL: "https://app.example.com/callback",
        });

        expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://bridge.test/customers/tos_links");
        expect(result).toMatchObject({
          status: "NOT_STARTED",
          tosLink: "https://tos.link/agree?redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback%3Fprovider%3Dbridge",
          onramp: { currencies: [...businessCurrencies, "USD", "EUR"] },
        });
      });

      it("appends spei endorsement for MX country", async () => {
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({
          data: [
            {
              ...enabledPersonaAccount,
              attributes: { ...enabledPersonaAccount.attributes, "country-code": "MX" },
            },
          ],
        });
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchResponse({ url: "https://tos.link/agree" }));

        const result = await bridge.getProvider({ accountType: "consumer", credentialId: "cred-1" });

        expect(persona.getUnknownAccount).toHaveBeenCalledExactlyOnceWith("cred-1");
        expect(result).toStrictEqual({
          status: "NOT_STARTED",
          tosLink: "https://tos.link/agree",
          onramp: { currencies: [...baseCurrencies, "USD", "EUR", "MXN"] },
          offramp: { currencies: [...baseCurrencies, "USD", "EUR", "MXN"] },
        });
      });

      it("appends pix endorsement for BR country", async () => {
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({
          data: [
            {
              ...enabledPersonaAccount,
              attributes: { ...enabledPersonaAccount.attributes, "country-code": "BR" },
            },
          ],
        });
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchResponse({ url: "https://tos.link/agree" }));

        const result = await bridge.getProvider({ accountType: "consumer", credentialId: "cred-1" });

        expect(persona.getUnknownAccount).toHaveBeenCalledExactlyOnceWith("cred-1");
        expect(result).toStrictEqual({
          status: "NOT_STARTED",
          tosLink: "https://tos.link/agree",
          onramp: { currencies: [...baseCurrencies, "USD", "EUR", "BRL"] },
          offramp: { currencies: [...baseCurrencies, "USD", "EUR", "BRL"] },
        });
      });

      it("appends faster_payments endorsement for GB country", async () => {
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({
          data: [
            {
              ...enabledPersonaAccount,
              attributes: { ...enabledPersonaAccount.attributes, "country-code": "GB" },
            },
          ],
        });
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchResponse({ url: "https://tos.link/agree" }));

        const result = await bridge.getProvider({ accountType: "consumer", credentialId: "cred-1" });

        expect(persona.getUnknownAccount).toHaveBeenCalledExactlyOnceWith("cred-1");
        expect(result).toStrictEqual({
          status: "NOT_STARTED",
          tosLink: "https://tos.link/agree",
          onramp: { currencies: [...baseCurrencies, "USD", "EUR", "GBP"] },
          offramp: { currencies: [...baseCurrencies, "USD", "EUR", "GBP"] },
        });
      });

      it("appends redirect URL with provider param", async () => {
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({ data: [enabledPersonaAccount] });
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(fetchResponse({ url: "https://tos.link/agree" }));

        const result = await bridge.getProvider({
          accountType: "consumer",
          credentialId: "cred-1",
          redirectURL: "https://app.example.com/callback",
        });

        const tosCall = fetchSpy.mock.calls[0];
        const url = tosCall?.[0] as string;
        expect(url).toContain("/customers/tos_links");
        expect(result).toMatchObject({
          tosLink: "https://tos.link/agree?redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback%3Fprovider%3Dbridge",
        });
      });

      it("preserves existing query params in tos URL when appending redirect_uri", async () => {
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({ data: [enabledPersonaAccount] });
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          fetchResponse({ url: "https://tos.link/agree?session_token=abc" }),
        );

        const result = await bridge.getProvider({
          accountType: "consumer",
          credentialId: "cred-1",
          redirectURL: "https://app.example.com/callback",
        });

        expect(result).toMatchObject({
          tosLink:
            "https://tos.link/agree?session_token=abc&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback%3Fprovider%3Dbridge",
        });
      });

      it("works on development chain", async () => {
        chainMock.id = optimismSepolia.id;
        vi.spyOn(persona, "getUnknownAccount").mockResolvedValueOnce({ data: [enabledPersonaAccount] });
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchResponse({ url: "https://tos.link/agree" }));

        await expect(bridge.getProvider({ accountType: "consumer", credentialId: "cred-1" })).resolves.toStrictEqual({
          status: "NOT_STARTED",
          tosLink: "https://tos.link/agree",
          onramp: { currencies: [...baseCurrencies, "USD", "EUR"] },
          offramp: { currencies: [...baseCurrencies, "USD", "EUR"] },
        });
      });
    });
  });

  describe("onboarding", () => {
    it("skips onboarding when customerId exists", async () => {
      const getAccount = vi.spyOn(persona, "getAccount");
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchResponse(activeCustomer));
      vi.mocked(captureException).mockClear();

      await expect(
        bridge.onboarding({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: "cust-1",
          acceptedTermsId: "terms-1",
        }),
      ).resolves.toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
        "https://bridge.test/customers/cust-1",
        expect.objectContaining({ method: "GET" }),
      );
      expect(getAccount).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws not supported chain id for unsupported chain", async () => {
      chainMock.id = 1;

      await expect(
        bridge.onboarding({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: null,
          acceptedTermsId: "terms-1",
        }),
      ).rejects.toThrow("not supported chain id");
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: "bridge not supported chain id" }),
        expect.objectContaining({ level: "error" }),
      );
    });

    it.each([
      { accountType: "business" as const, chain: optimism },
      { accountType: "business" as const, chain: optimismSepolia },
      { accountType: "consumer" as const, chain: base },
      { accountType: "consumer" as const, chain: baseSepolia },
    ])("throws NOT_SUPPORTED_ACCOUNT_TYPE for $accountType on $chain.name", async ({ accountType, chain }) => {
      chainMock.id = chain.id;
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const getAccount = vi.spyOn(persona, "getAccount");
      const getInquiry = vi.spyOn(persona, "getInquiry");
      vi.mocked(captureException).mockClear();

      await expect(
        bridge.onboarding({ accountType, acceptedTermsId: "terms-1", credentialId: "cred-1", customerId: null }),
      ).rejects.toThrow("not supported account type");
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(getAccount).not.toHaveBeenCalled();
      expect(getInquiry).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      await expect(
        database.query.credentials.findFirst({ columns: { bridgeId: true }, where: eq(credentials.id, "cred-1") }),
      ).resolves.toStrictEqual({ bridgeId: null });
    });

    it("throws when persona account not found", async () => {
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined

      await expect(
        bridge.onboarding({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: null,
          acceptedTermsId: "terms-1",
        }),
      ).rejects.toThrow("no persona account");
    });

    it("throws missing fields when account misses fields", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(Response.json({ data: [incompletePersonaAccount] }))
        .mockResolvedValueOnce(Response.json({ data: [incompletePersonaAccount] }));

      await expect(
        bridge.onboarding({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: null,
          acceptedTermsId: "terms-1",
        }),
      ).rejects.toThrow("missing fields");
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      for (const [url] of fetchSpy.mock.calls) {
        expect(url).toMatch(/\/accounts\?page\[size\]=1&filter\[reference-id\]=cred-1$/);
      }
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws denylisted country before missing fields", async () => {
      const account = {
        ...incompletePersonaAccount,
        attributes: { ...incompletePersonaAccount.attributes, "country-code": "ID" },
      };
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(Response.json({ data: [account] }))
        .mockResolvedValueOnce(Response.json({ data: [account] }));

      await expect(
        bridge.onboarding({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: null,
          acceptedTermsId: "terms-1",
        }),
      ).rejects.toThrow("denylisted country");
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws not enabled before missing fields", async () => {
      const account = {
        ...incompletePersonaAccount,
        attributes: {
          ...incompletePersonaAccount.attributes,
          fields: { ...incompletePersonaAccount.attributes.fields, bridge_enable: { value: false } },
        },
      };
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(Response.json({ data: [account] }))
        .mockResolvedValueOnce(Response.json({ data: [account] }));

      await expect(
        bridge.onboarding({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: null,
          acceptedTermsId: "terms-1",
        }),
      ).rejects.toMatchObject({ message: "not enabled", cause: "missing fields" });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws missing fields when account misses fields and country", async () => {
      const account = {
        ...incompletePersonaAccount,
        attributes: { ...incompletePersonaAccount.attributes, "country-code": null },
      };
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(Response.json({ data: [account] }))
        .mockResolvedValueOnce(Response.json({ data: [account] }));

      await expect(
        bridge.onboarding({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: null,
          acceptedTermsId: "terms-1",
        }),
      ).rejects.toThrow("missing fields");
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["fields", { data: [{ ...incompletePersonaAccount, attributes: { "country-code": "US" } }] }],
      ["account", { data: [] }],
    ])("throws NOT_ENABLED when missing fields and unknown %s", async (_, unknownAccount) => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(Response.json({ data: [incompletePersonaAccount] }))
        .mockResolvedValueOnce(Response.json(unknownAccount));

      await expect(
        bridge.onboarding({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: null,
          acceptedTermsId: "terms-1",
        }),
      ).rejects.toMatchObject({ message: "not enabled", cause: "missing fields" });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws validation error when account fields are invalid", async () => {
      vi.spyOn(persona, "getAccount").mockImplementationOnce(() =>
        Promise.resolve().then(() =>
          parse(BridgeAccount, {
            ...enabledPersonaAccount,
            attributes: { ...enabledPersonaAccount.attributes, "name-first": 3 },
          }),
        ),
      );

      await expect(
        bridge.onboarding({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: null,
          acceptedTermsId: "terms-1",
        }),
      ).rejects.toThrow(ValiError);
    });

    it("throws when no valid document found", async () => {
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(enabledPersonaAccount);
      vi.spyOn(persona, "getDocumentForBridge").mockReturnValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
      const screen = vi.fn(() => Promise.resolve());

      await expect(
        bridge.onboarding(
          { accountType: "consumer", credentialId: "cred-1", customerId: null, acceptedTermsId: "terms-1" },
          screen,
        ),
      ).rejects.toThrow("no document");
      expect(screen).not.toHaveBeenCalled();
    });

    it("stops before the bridge customer when the screen rejects", async () => {
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(enabledPersonaAccount);
      const getDocument = vi.spyOn(persona, "getDocument");
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(
        bridge.onboarding(
          { accountType: "consumer", credentialId: "cred-1", customerId: null, acceptedTermsId: "terms-1" },
          () => Promise.reject(new Error("not available")),
        ),
      ).rejects.toThrow("not available");
      expect(getDocument).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("throws denylisted country when country is denylisted", async () => {
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
        ...personaAccount,
        attributes: { ...personaAccount.attributes, "country-code": "ID" },
      });
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(
        bridge.onboarding({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: null,
          acceptedTermsId: "terms-1",
        }),
      ).rejects.toThrow("denylisted country");
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: "bridge denylisted country" }),
        expect.objectContaining({
          contexts: { bridge: { credentialId: "cred-1", countryCode: "ID" } },
          level: "warning",
        }),
      );
    });

    it("throws not enabled when bridge_enable is missing", async () => {
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(personaAccount);
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(
        bridge.onboarding({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: null,
          acceptedTermsId: "terms-1",
        }),
      ).rejects.toThrow("not enabled");
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: "bridge not enabled" }),
        expect.objectContaining({
          contexts: { bridge: { credentialId: "cred-1" } },
          level: "warning",
        }),
      );
    });

    it("throws not enabled when bridge_enable is false", async () => {
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
        ...personaAccount,
        attributes: {
          ...personaAccount.attributes,
          fields: { ...personaAccount.attributes.fields, bridge_enable: { value: false } },
        },
      });
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(
        bridge.onboarding({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: null,
          acceptedTermsId: "terms-1",
        }),
      ).rejects.toThrow("not enabled");
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: "bridge not enabled" }),
        expect.objectContaining({
          contexts: { bridge: { credentialId: "cred-1" } },
          level: "warning",
        }),
      );
    });

    it("throws not enabled when bridge_enable value is null", async () => {
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
        ...personaAccount,
        attributes: {
          ...personaAccount.attributes,
          fields: { ...personaAccount.attributes.fields, bridge_enable: { value: null } },
        },
      });
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(
        bridge.onboarding({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: null,
          acceptedTermsId: "terms-1",
        }),
      ).rejects.toThrow("not enabled");
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: "bridge not enabled" }),
        expect.objectContaining({
          contexts: { bridge: { credentialId: "cred-1" } },
          level: "warning",
        }),
      );
    });

    it("throws when front document photo is missing", async () => {
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(enabledPersonaAccount);
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce({
        ...documentResponse,
        attributes: { ...documentResponse.attributes, "front-photo": null },
      });

      await expect(
        bridge.onboarding({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: null,
          acceptedTermsId: "terms-1",
        }),
      ).rejects.toThrow("no document file");
    });

    it("throws no document when only document has unsupported id class", async () => {
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
        ...enabledPersonaAccount,
        attributes: {
          ...enabledPersonaAccount.attributes,
          fields: {
            ...enabledPersonaAccount.attributes.fields,
            documents: { value: [{ value: { ...identityDocument, id_class: { value: "wp" } } }] },
          },
        },
      });

      await expect(
        bridge.onboarding({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: null,
          acceptedTermsId: "terms-1",
        }),
      ).rejects.toThrow("no document");
    });

    it("throws not found identification class when getDocumentForBridge returns not supported class", async () => {
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(enabledPersonaAccount);
      vi.spyOn(persona, "getDocumentForBridge").mockReturnValueOnce({
        ...identityDocument,
        id_class: { value: "wp" },
      });
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(documentResponse);
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(blobResponse()).mockResolvedValueOnce(blobResponse());

      await expect(
        bridge.onboarding({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: null,
          acceptedTermsId: "terms-1",
        }),
      ).rejects.toThrow("not found identification class");
    });

    it("throws not found identification class when id class is not listed in identification classes", async () => {
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(enabledPersonaAccount);
      vi.spyOn(persona, "getDocumentForBridge").mockReturnValueOnce({
        ...identityDocument,
        id_class: { value: "unknown_type" },
      });
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(documentResponse);
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(blobResponse()).mockResolvedValueOnce(blobResponse());

      await expect(
        bridge.onboarding({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: null,
          acceptedTermsId: "terms-1",
        }),
      ).rejects.toThrow("not found identification class");
    });

    it("throws when country alpha3 conversion fails", async () => {
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
        ...enabledPersonaAccount,
        attributes: { ...enabledPersonaAccount.attributes, "country-code": "INVALID" },
      });
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(documentResponse);
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(blobResponse()).mockResolvedValueOnce(blobResponse());

      await expect(
        bridge.onboarding({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: null,
          acceptedTermsId: "terms-1",
        }),
      ).rejects.toThrow("no country alpha3");
    });

    it("throws when US user has no SSN", async () => {
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
        ...enabledPersonaAccount,
        attributes: {
          ...enabledPersonaAccount.attributes,
          "country-code": "US",
          "social-security-number": null,
        },
      });
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(documentResponse);
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(blobResponse()).mockResolvedValueOnce(blobResponse());

      await expect(
        bridge.onboarding({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: null,
          acceptedTermsId: "terms-1",
        }),
      ).rejects.toThrow("no social security number");
    });

    it("includes ssn and subdivision for US country", async () => {
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
        ...enabledPersonaAccount,
        attributes: {
          ...enabledPersonaAccount.attributes,
          "country-code": "US",
          "address-subdivision": "CA",
          "social-security-number": "123456789",
        },
      });
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(documentResponse);
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce({ ok: true, blob: () => Promise.resolve(new Blob(["front"])) } as Response)
        .mockResolvedValueOnce({ ok: true, blob: () => Promise.resolve(new Blob(["back"])) } as Response)
        .mockResolvedValueOnce(fetchResponse({ id: "cust-new", status: "not_started" }));

      await bridge.onboarding({
        accountType: "consumer",
        credentialId: "cred-1",
        customerId: null,
        acceptedTermsId: "terms-1",
      });

      const createCall = fetchSpy.mock.calls[2];
      const body = JSON.parse(createCall?.[1]?.body as string) as {
        identifying_information: { issuing_country: string; number: string; type: string }[];
        residential_address: { subdivision?: string };
      };
      expect(body.identifying_information).toContainEqual({ type: "ssn", number: "123456789", issuing_country: "USA" });
      expect(body.residential_address.subdivision).toBe("CA");
    });

    it.each([
      ["US", "state_or_provincial_id"],
      ["AR", "national_id"],
    ])("sends id issued by %s as %s", async (issuingCountry, type) => {
      const account = {
        ...enabledPersonaAccount,
        attributes: {
          ...enabledPersonaAccount.attributes,
          "country-code": "US",
          "address-subdivision": "CA",
          "social-security-number": "123456789",
          fields: {
            ...enabledPersonaAccount.attributes.fields,
            documents: {
              value: [
                {
                  value: {
                    ...identityDocument,
                    id_class: { value: "id" },
                    id_issuing_country: { value: issuingCountry },
                  },
                },
              ],
            },
          },
        },
      };
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(account);
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(documentResponse);
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(blobResponse())
        .mockResolvedValueOnce(blobResponse())
        .mockResolvedValueOnce(fetchResponse({ id: "cust-new", status: "not_started" }));

      await bridge.onboarding({
        accountType: "consumer",
        credentialId: "cred-1",
        customerId: null,
        acceptedTermsId: "terms-1",
      });

      const body = JSON.parse(fetchSpy.mock.calls[2]?.[1]?.body as string) as { identifying_information: unknown };
      expect(body.identifying_information).toStrictEqual([
        {
          type,
          issuing_country: issuingCountry,
          number: "AB123456",
          image_front: "data:image/jpeg;base64,aW1n",
          image_back: "data:image/jpeg;base64,aW1n",
        },
        { type: "ssn", number: "123456789", issuing_country: "USA" },
      ]);
    });

    it("omits subdivision for non-US country", async () => {
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(enabledPersonaAccount);
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(documentResponse);
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce({ ok: true, blob: () => Promise.resolve(new Blob(["front"])) } as Response)
        .mockResolvedValueOnce({ ok: true, blob: () => Promise.resolve(new Blob(["back"])) } as Response)
        .mockResolvedValueOnce(fetchResponse({ id: "cust-new", status: "not_started" }));

      await bridge.onboarding({
        accountType: "consumer",
        credentialId: "cred-1",
        customerId: null,
        acceptedTermsId: "terms-1",
      });

      const createCall = fetchSpy.mock.calls[2];
      const { residential_address: address } = JSON.parse(createCall?.[1]?.body as string) as {
        residential_address: { subdivision?: string };
      };
      expect(address.subdivision).toBeUndefined();
    });

    it.each([
      { first: "小明", last: "吕", issuer: "CN", transliterated: { first: "Xiaoming", last: "Lyu" } },
      { first: "大文", last: "曾", issuer: "CN", transliterated: { first: "Dawen", last: "Zeng" } },
      { first: "Иван", last: "张", issuer: "CN", transliterated: { first: "Ivan", last: "Zhang" } },
      { first: "阿卜杜拉·艾力", last: "吕", issuer: "CN", transliterated: { first: "Abudula Aili", last: "Lyu" } },
      {
        first: "太郎",
        last: "山田",
        issuer: "JP",
        document: { first: "TARO", last: "YAMADA" },
        transliterated: { first: "TARO", last: "YAMADA" },
      },
      {
        first: "大文",
        last: "陳",
        issuer: "HK",
        document: { first: "TAI MAN", last: "CHAN" },
        transliterated: { first: "TAI MAN", last: "CHAN" },
      },
      { first: "محمد", last: "المصري", issuer: "EG", transliterated: { first: "Mohamed", last: "El-Masry" } },
      { first: "Юрій", last: "Шевченко", issuer: "UA", transliterated: { first: "Yurii", last: "Shevchenko" } },
      { first: "José", last: "Müller", issuer: "AR", document: { first: "JOSE", last: "MULLER" }, transliterated: {} },
    ])("transliterates names $first $last from $issuer", async ({ first, last, issuer, document, transliterated }) => {
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
        ...enabledPersonaAccount,
        attributes: {
          ...enabledPersonaAccount.attributes,
          fields: {
            ...enabledPersonaAccount.attributes.fields,
            name: { value: { first: { value: first }, middle: { value: null }, last: { value: last } } },
            documents: { value: [{ value: { ...identityDocument, id_issuing_country: { value: issuer } } }] },
          },
        },
      });
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce({
        ...documentResponse,
        attributes: { ...documentResponse.attributes, "name-first": document?.first, "name-last": document?.last },
      });
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce({ ok: true, blob: () => Promise.resolve(new Blob(["front"])) } as Response)
        .mockResolvedValueOnce({ ok: true, blob: () => Promise.resolve(new Blob(["back"])) } as Response)
        .mockResolvedValueOnce(fetchResponse({ id: "cust-new", status: "not_started" }));

      await bridge.onboarding({
        accountType: "consumer",
        credentialId: "cred-1",
        customerId: null,
        acceptedTermsId: "terms-1",
      });

      const body = JSON.parse(fetchSpy.mock.calls[2]?.[1]?.body as string) as Record<string, unknown>;
      expect(body).toMatchObject({ first_name: first, last_name: last });
      expect(body.transliterated_first_name).toBe(transliterated.first);
      expect(body.transliterated_last_name).toBe(transliterated.last);
      expect(body.transliterated_residential_address).toBeUndefined();
      expect(captureException).not.toHaveBeenCalled();
      await expect(
        database.query.credentials.findFirst({ columns: { bridgeId: true }, where: eq(credentials.id, "cred-1") }),
      ).resolves.toStrictEqual({ bridgeId: "cust-new" });
    });

    it.each([
      {
        country: "RU",
        alpha3: "RUS",
        address: { street1: "ул. Тверская, д. 7", street2: null, city: "Москва", postal: "125009" },
        postalCode: "125009",
        transliterated: { street_line_1: "ul. Tverskaia, d. 7", postal_code: "125009", country: "RUS", city: "Moskva" },
      },
      {
        country: "EG",
        alpha3: "EGY",
        address: { street1: "شارع التحرير ١٢", street2: "شقة ٥", city: "Cairo", postal: "١١٥١١" },
        postalCode: "11511",
        transliterated: {
          street_line_1: "Shar El-Tahrir 12",
          street_line_2: "Shaka 5",
          postal_code: "11511",
          country: "EGY",
          city: "Cairo",
        },
      },
      {
        country: "EG",
        alpha3: "EGY",
        address: { street1: "12 Tahrir St", street2: null, city: "Cairo", postal: "\u200F١١٥ ١١" },
        postalCode: "11511",
        transliterated: undefined,
      },
      {
        country: "EG",
        alpha3: "EGY",
        address: { street1: "شارع التحرير ١٢", street2: null, city: "Cairo", postal: "\u{11DE0}1511" },
        postalCode: "\u{11DE0}1511",
        transliterated: {
          street_line_1: "Shar El-Tahrir 12",
          postal_code: "\u{11DE0}1511",
          country: "EGY",
          city: "Cairo",
        },
      },
      {
        country: "AR",
        alpha3: "ARG",
        address: { street1: "Av. Corrientes 1234", street2: "Piso 3", city: "Buenos Aires", postal: "1000" },
        postalCode: "1000",
        transliterated: undefined,
      },
    ])("transliterates address from $country", async ({ country, alpha3, address, postalCode, transliterated }) => {
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
        ...enabledPersonaAccount,
        attributes: {
          ...enabledPersonaAccount.attributes,
          "country-code": country,
          "address-street-1": address.street1,
          "address-street-2": address.street2,
          "address-city": address.city,
          "address-postal-code": address.postal,
        },
      });
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(documentResponse);
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce({ ok: true, blob: () => Promise.resolve(new Blob(["front"])) } as Response)
        .mockResolvedValueOnce({ ok: true, blob: () => Promise.resolve(new Blob(["back"])) } as Response)
        .mockResolvedValueOnce(fetchResponse({ id: "cust-new", status: "not_started" }));

      await bridge.onboarding({
        accountType: "consumer",
        credentialId: "cred-1",
        customerId: null,
        acceptedTermsId: "terms-1",
      });

      const body = JSON.parse(fetchSpy.mock.calls[2]?.[1]?.body as string) as Record<string, unknown>;
      expect(body.residential_address).toStrictEqual({
        street_line_1: address.street1,
        ...(address.street2 && { street_line_2: address.street2 }),
        postal_code: postalCode,
        country: alpha3,
        city: address.city,
      });
      expect(body.transliterated_residential_address).toStrictEqual(transliterated);
      expect(body.transliterated_first_name).toBeUndefined();
      expect(body.transliterated_last_name).toBeUndefined();
      expect(captureException).not.toHaveBeenCalled();
      await expect(
        database.query.credentials.findFirst({ columns: { bridgeId: true }, where: eq(credentials.id, "cred-1") }),
      ).resolves.toStrictEqual({ bridgeId: "cust-new" });
    });

    it("includes spei endorsement for MX country", async () => {
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
        ...enabledPersonaAccount,
        attributes: { ...enabledPersonaAccount.attributes, "country-code": "MX" },
      });
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(documentResponse);
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce({ ok: true, blob: () => Promise.resolve(new Blob(["front"])) } as Response)
        .mockResolvedValueOnce({ ok: true, blob: () => Promise.resolve(new Blob(["back"])) } as Response)
        .mockResolvedValueOnce(fetchResponse({ id: "cust-new", status: "not_started" }));

      await bridge.onboarding({
        accountType: "consumer",
        credentialId: "cred-1",
        customerId: null,
        acceptedTermsId: "terms-1",
      });

      const createCall = fetchSpy.mock.calls[2];
      const body = JSON.parse(createCall?.[1]?.body as string) as { endorsements: string[] };
      expect(body.endorsements).toContain("spei");
    });

    it("includes faster_payments endorsement for GB country", async () => {
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
        ...enabledPersonaAccount,
        attributes: { ...enabledPersonaAccount.attributes, "country-code": "GB" },
      });
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(documentResponse);
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce({ ok: true, blob: () => Promise.resolve(new Blob(["front"])) } as Response)
        .mockResolvedValueOnce({ ok: true, blob: () => Promise.resolve(new Blob(["back"])) } as Response)
        .mockResolvedValueOnce(fetchResponse({ id: "cust-new", status: "not_started" }));

      await bridge.onboarding({
        accountType: "consumer",
        credentialId: "cred-1",
        customerId: null,
        acceptedTermsId: "terms-1",
      });

      const createCall = fetchSpy.mock.calls[2];
      const body = JSON.parse(createCall?.[1]?.body as string) as { endorsements: string[] };
      expect(body.endorsements).toContain("faster_payments");
    });

    it("includes pix endorsement for BR country", async () => {
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
        ...enabledPersonaAccount,
        attributes: { ...enabledPersonaAccount.attributes, "country-code": "BR" },
      });
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(documentResponse);
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce({ ok: true, blob: () => Promise.resolve(new Blob(["front"])) } as Response)
        .mockResolvedValueOnce({ ok: true, blob: () => Promise.resolve(new Blob(["back"])) } as Response)
        .mockResolvedValueOnce(fetchResponse({ id: "cust-new", status: "not_started" }));

      await bridge.onboarding({
        accountType: "consumer",
        credentialId: "cred-1",
        customerId: null,
        acceptedTermsId: "terms-1",
      });

      const createCall = fetchSpy.mock.calls[2];
      const body = JSON.parse(createCall?.[1]?.body as string) as { endorsements: string[] };
      expect(body.endorsements).toContain("pix_offramp");
      expect(body.endorsements).toContain("pix_onramp");
      expect(body.endorsements).not.toContain("pix");
    });

    it("retries on timeout and succeeds", async () => {
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(enabledPersonaAccount);
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(documentResponse);
      const timeout = Object.assign(new Error("signal timed out"), { name: "TimeoutError" });
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(blobResponse())
        .mockResolvedValueOnce(blobResponse())
        .mockRejectedValueOnce(timeout)
        .mockResolvedValueOnce(fetchResponse({ id: "cust-retry", status: "not_started" }));

      await bridge.onboarding({
        accountType: "consumer",
        credentialId: "cred-1",
        customerId: null,
        acceptedTermsId: "terms-1",
      });

      expect(captureException).toHaveBeenCalledWith(timeout, { level: "warning" });
      const updated = await database.query.credentials.findFirst({
        columns: { bridgeId: true },
        where: eq(credentials.id, "cred-1"),
      });
      expect(updated?.bridgeId).toBe("cust-retry");
    });

    it("retries on 500 and succeeds", async () => {
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(enabledPersonaAccount);
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(documentResponse);
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(blobResponse())
        .mockResolvedValueOnce(blobResponse())
        .mockResolvedValueOnce(fetchError(500, "internal server error"))
        .mockResolvedValueOnce(fetchResponse({ id: "cust-retry-500", status: "not_started" }));

      await bridge.onboarding({
        accountType: "consumer",
        credentialId: "cred-1",
        customerId: null,
        acceptedTermsId: "terms-1",
      });

      expect(captureException).toHaveBeenCalledWith(expect.any(Error), { level: "warning" });
      const updated = await database.query.credentials.findFirst({
        columns: { bridgeId: true },
        where: eq(credentials.id, "cred-1"),
      });
      expect(updated?.bridgeId).toBe("cust-retry-500");
    });

    it("throws after exhausting retries on timeout", async () => {
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(enabledPersonaAccount);
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(documentResponse);
      const timeout = Object.assign(new Error("signal timed out"), { name: "TimeoutError" });
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(blobResponse())
        .mockResolvedValueOnce(blobResponse())
        .mockRejectedValueOnce(timeout)
        .mockRejectedValueOnce(timeout)
        .mockRejectedValueOnce(timeout);

      await expect(
        bridge.onboarding({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: null,
          acceptedTermsId: "terms-1",
        }),
      ).rejects.toThrow("signal timed out");
      expect(fetchSpy).toHaveBeenCalledTimes(5);
    });

    it("does not retry on non-retryable errors", async () => {
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(enabledPersonaAccount);
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(documentResponse);
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(blobResponse())
        .mockResolvedValueOnce(blobResponse())
        .mockResolvedValueOnce(fetchError(400, '{"message":"A customer with this email already exists"}'))
        .mockResolvedValueOnce(fetchResponse({ count: 0, data: [] }));

      await expect(
        bridge.onboarding({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: null,
          acceptedTermsId: "terms-1",
        }),
      ).rejects.toThrow("email already exists");
      expect(fetchSpy).toHaveBeenCalledTimes(4);
    });

    it("keeps a non-error rejection from customer creation", async () => {
      const { bridgeId } = (await database.query.credentials.findFirst({
        columns: { bridgeId: true },
        where: eq(credentials.id, "cred-1"),
      })) ?? { bridgeId: null };
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(enabledPersonaAccount);
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(documentResponse);
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(blobResponse())
        .mockResolvedValueOnce(blobResponse())
        .mockRejectedValueOnce("offline");

      await expect(
        bridge.onboarding({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: null,
          acceptedTermsId: "terms-1",
        }),
      ).rejects.toBe("offline");
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      await expect(
        database.query.credentials.findFirst({ columns: { bridgeId: true }, where: eq(credentials.id, "cred-1") }),
      ).resolves.toStrictEqual({ bridgeId });
    });

    it.each([
      ["claims the customer the credential created", "cred-1", "orphan-1"],
      ["claims the customer the credential created with its status", "cred-1", "orphan-1", "under_review"],
      ["keeps the conflict when the customer has no credential", null, undefined],
      ["keeps the conflict when another credential created the customer", "cred-2", undefined],
    ])("%s when the email exists", async (_name, reference, claimed, status?: string) => {
      const { bridgeId } = (await database.query.credentials.findFirst({
        columns: { bridgeId: true },
        where: eq(credentials.id, "cred-1"),
      })) ?? { bridgeId: null };
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(enabledPersonaAccount);
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(documentResponse);
      vi.mocked(captureException).mockClear();
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(blobResponse())
        .mockResolvedValueOnce(blobResponse())
        .mockResolvedValueOnce(fetchError(400, '{"message":"A customer with this email already exists"}'))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [
              {
                id: "orphan-1",
                email: "test@example.com",
                type: "individual",
                client_reference_id: reference,
                ...(status && { status }),
              },
            ],
          }),
        );
      try {
        const onboarding = bridge.onboarding({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: null,
          acceptedTermsId: "terms-1",
        });
        await expect(
          onboarding.catch((error: unknown) => (error instanceof Error ? error.message : error)),
        ).resolves.toStrictEqual(
          claimed ? { id: claimed, client_reference_id: reference, ...(status && { status }) } : "email already exists",
        );
        expect(captureException).not.toHaveBeenCalled();
        expect(fetchSpy).toHaveBeenLastCalledWith(
          "https://bridge.test/customers?email=test%40example.com",
          expect.objectContaining({ method: "GET" }),
        );
        await expect(
          database.query.credentials.findFirst({ columns: { bridgeId: true }, where: eq(credentials.id, "cred-1") }),
        ).resolves.toStrictEqual({ bridgeId: claimed ?? bridgeId });
      } finally {
        await database.update(credentials).set({ bridgeId }).where(eq(credentials.id, "cred-1"));
      }
    });

    it("replaces a consumer customer that bridge no longer has", async () => {
      const { bridgeId } = (await database.query.credentials.findFirst({
        columns: { bridgeId: true },
        where: eq(credentials.id, "cred-1"),
      })) ?? { bridgeId: null };
      await database.update(credentials).set({ bridgeId: "cust-gone" }).where(eq(credentials.id, "cred-1"));
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(enabledPersonaAccount);
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(documentResponse);
      vi.mocked(captureException).mockClear();
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchError(404, "not_found"))
        .mockResolvedValueOnce(blobResponse())
        .mockResolvedValueOnce(blobResponse())
        .mockResolvedValueOnce(fetchResponse({ id: "cust-replaced", status: "not_started" }));
      try {
        await expect(
          bridge.onboarding({
            accountType: "consumer",
            credentialId: "cred-1",
            customerId: "cust-gone",
            acceptedTermsId: "terms-1",
          }),
        ).resolves.toStrictEqual({ id: "cust-replaced", status: "not_started" });
        expect(fetchSpy).toHaveBeenCalledTimes(4);
        expect(fetchSpy).toHaveBeenNthCalledWith(
          1,
          "https://bridge.test/customers/cust-gone",
          expect.objectContaining({ method: "GET" }),
        );
        expect(fetchSpy).toHaveBeenLastCalledWith(
          "https://bridge.test/customers",
          expect.objectContaining({ method: "POST" }),
        );
        expect(JSON.parse(fetchSpy.mock.calls[3]?.[1]?.body as string)).toMatchObject({
          type: "individual",
          client_reference_id: "cred-1",
          email: "test@example.com",
          signed_agreement_id: "terms-1",
        });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bridge customer replaced"), {
          contexts: { bridge: { credentialId: "cred-1", stale: "cust-gone", bridgeId: "cust-replaced" } },
          level: "warning",
        });
        await expect(
          database.query.credentials.findFirst({ columns: { bridgeId: true }, where: eq(credentials.id, "cred-1") }),
        ).resolves.toStrictEqual({ bridgeId: "cust-replaced" });
      } finally {
        await database.update(credentials).set({ bridgeId }).where(eq(credentials.id, "cred-1"));
      }
    });

    it("keeps the stale customer when its email is still taken", async () => {
      const { bridgeId } = (await database.query.credentials.findFirst({
        columns: { bridgeId: true },
        where: eq(credentials.id, "cred-1"),
      })) ?? { bridgeId: null };
      await database.update(credentials).set({ bridgeId: "cust-gone" }).where(eq(credentials.id, "cred-1"));
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(enabledPersonaAccount);
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(documentResponse);
      vi.mocked(captureException).mockClear();
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchError(404, "not_found"))
        .mockResolvedValueOnce(blobResponse())
        .mockResolvedValueOnce(blobResponse())
        .mockResolvedValueOnce(fetchError(400, '{"message":"A customer with this email already exists"}'))
        .mockResolvedValueOnce(fetchResponse({ count: 0, data: [] }));
      try {
        await expect(
          bridge.onboarding({
            accountType: "consumer",
            credentialId: "cred-1",
            customerId: "cust-gone",
            acceptedTermsId: "terms-1",
          }),
        ).rejects.toThrow("email already exists");
        expect(captureException).not.toHaveBeenCalled();
        await expect(
          database.query.credentials.findFirst({ columns: { bridgeId: true }, where: eq(credentials.id, "cred-1") }),
        ).resolves.toStrictEqual({ bridgeId: "cust-gone" });
      } finally {
        await database.update(credentials).set({ bridgeId }).where(eq(credentials.id, "cred-1"));
      }
    });

    it("rejects duplicate bridgeId on customer creation", async () => {
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(enabledPersonaAccount);
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(documentResponse);
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(blobResponse())
        .mockResolvedValueOnce(blobResponse())
        .mockResolvedValueOnce(fetchResponse({ id: "taken-bridge-id", status: "not_started" }));

      await expect(
        bridge.onboarding({
          accountType: "consumer",
          credentialId: "cred-1",
          customerId: null,
          acceptedTermsId: "terms-1",
        }),
      ).rejects.toThrow("Failed query");
    });

    it("uses same idempotency key across retries", async () => {
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(enabledPersonaAccount);
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(documentResponse);
      const timeout = Object.assign(new Error("signal timed out"), { name: "TimeoutError" });
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(blobResponse())
        .mockResolvedValueOnce(blobResponse())
        .mockRejectedValueOnce(timeout)
        .mockResolvedValueOnce(fetchResponse({ id: "cust-idem", status: "not_started" }));

      await bridge.onboarding({
        accountType: "consumer",
        credentialId: "cred-1",
        customerId: null,
        acceptedTermsId: "terms-1",
      });

      const firstKey = (fetchSpy.mock.calls[2]?.[1]?.headers as Record<string, string>)["Idempotency-Key"];
      const retryKey = (fetchSpy.mock.calls[3]?.[1]?.headers as Record<string, string>)["Idempotency-Key"];
      expect(firstKey).toBeDefined();
      expect(firstKey).toBe(retryKey);
    });
  });

  describe("deactivateVirtualAccounts", () => {
    const account = parse(Address, padHex("0x1", { size: 20 }));

    it("deactivates every activated virtual account", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          fetchResponse({
            count: 2,
            data: [usdVirtualAccount(account), { ...eurVirtualAccount(account), status: "deactivated" }],
          }),
        )
        .mockResolvedValueOnce(fetchResponse({ ...usdVirtualAccount(account), status: "deactivated" }));

      await expect(bridge.deactivateVirtualAccounts("cus_123")).resolves.toMatchObject([
        { id: "va-usd", status: "deactivated" },
        { id: "va-eur", status: "deactivated" },
      ]);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(fetchSpy.mock.calls[1]?.[0]).toBe(
        "https://bridge.test/customers/cus_123/virtual_accounts/va-usd/deactivate",
      );
      expect(fetchSpy.mock.calls[1]?.[1]?.method).toBe("POST");
    });

    it("returns virtual accounts already deactivated without calling deactivate", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          fetchResponse({ count: 1, data: [{ ...usdVirtualAccount(account), status: "deactivated" }] }),
        );

      await expect(bridge.deactivateVirtualAccounts("cus_123")).resolves.toMatchObject([
        { id: "va-usd", status: "deactivated" },
      ]);
      expect(fetchSpy).toHaveBeenCalledOnce();
    });
  });

  describe("getDepositDetails", () => {
    const account = parse(Address, padHex("0x1", { size: 20 }));

    it("throws not supported chain id for unsupported chain", async () => {
      chainMock.id = 1;

      await expect(bridge.getDepositDetails("USD", account, activeCustomer)).rejects.toThrow("not supported chain id");
    });

    it("throws not active customer when customer is not active", async () => {
      await expect(
        bridge.getDepositDetails("USD", account, { ...activeCustomer, status: "under_review" }),
      ).rejects.toThrow("not active customer");
    });

    it("throws unavailable currency when currency is not endorsed", async () => {
      await expect(bridge.getDepositDetails("EUR", account, activeCustomer)).rejects.toThrow("unavailable currency");
    });

    it("returns USD deposit details from existing virtual account", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        fetchResponse({ count: 1, data: [usdVirtualAccount(account)] }),
      );

      const result = await bridge.getDepositDetails("USD", account, activeCustomerWithBaseEndorsement);

      expect(result).toHaveLength(2);
      expect(result[0]).toStrictEqual({
        network: "ACH",
        displayName: "ACH",
        beneficiaryName: "Test Beneficiary",
        routingNumber: "111000025",
        accountNumber: "000123456789",
        bankAddress: "123 Bank St",
        beneficiaryAddress: "456 Beneficiary Ave",
        bankName: "Test Bank",
        fee: "0.0",
        estimatedProcessingTime: "1-3 business days",
      });
      expect(result[1]).toStrictEqual({
        network: "WIRE",
        displayName: "WIRE",
        beneficiaryName: "Test Beneficiary",
        routingNumber: "111000025",
        accountNumber: "000123456789",
        bankAddress: "123 Bank St",
        beneficiaryAddress: "456 Beneficiary Ave",
        bankName: "Test Bank",
        fee: "0.0",
        estimatedProcessingTime: "Same or next business day (US banking days)",
      });
    });

    it("creates virtual account when none exists", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse({ count: 0, data: [] }))
        .mockResolvedValueOnce(fetchResponse(usdVirtualAccount(account)));

      const result = await bridge.getDepositDetails("USD", account, activeCustomerWithBaseEndorsement);

      expect(result).toHaveLength(2);
      const createCall = fetchSpy.mock.calls[1];
      expect(createCall?.[0]).toContain("/virtual_accounts");
      expect(JSON.parse(createCall?.[1]?.body as string)).toStrictEqual({
        source: { currency: "usd" },
        developer_fee_percentage: "0.0",
        destination: { currency: "usdc", payment_rail: "optimism", address: account },
        travel_rule_data: {
          beneficiary: {
            is_self: true,
            wallet_type: "self_custodied", // cspell:ignore custodied
            wallet_attested_ownership_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/) as unknown,
          },
        },
      });
    });

    it("refuses a new virtual account when every one was deactivated", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          fetchResponse({ count: 1, data: [{ ...eurVirtualAccount(account), status: "deactivated" }] }),
        );

      await expect(bridge.getDepositDetails("USD", account, activeCustomerWithBaseEndorsement)).rejects.toThrow(
        "not available",
      );
      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bridge deposit blocked"), {
        level: "warning",
        contexts: { bridge: { customerId: activeCustomerWithBaseEndorsement.id, currency: "USD" } },
      });
    });

    it("refuses a new virtual account when the only one on another chain was deactivated", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          fetchResponse({ count: 1, data: [{ ...usdVirtualAccount(account, "base"), status: "deactivated" }] }),
        );

      await expect(bridge.getDepositDetails("USD", account, activeCustomerWithBaseEndorsement)).rejects.toThrow(
        "not available",
      );
      expect(fetchSpy).toHaveBeenCalledOnce();
    });

    it("creates a virtual account when one on another chain is still activated", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          fetchResponse({
            count: 2,
            data: [{ ...usdVirtualAccount(account), status: "deactivated" }, usdVirtualAccount(account, "base")],
          }),
        )
        .mockResolvedValueOnce(fetchResponse(usdVirtualAccount(account)));

      await expect(bridge.getDepositDetails("USD", account, activeCustomerWithBaseEndorsement)).resolves.toBeDefined();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it("creates a virtual account when another on the chain is still activated", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          fetchResponse({
            count: 2,
            data: [{ ...usdVirtualAccount(account), id: "va-old", status: "deactivated" }, eurVirtualAccount(account)],
          }),
        )
        .mockResolvedValueOnce(fetchResponse(usdVirtualAccount(account)));

      await expect(bridge.getDepositDetails("USD", account, activeCustomerWithBaseEndorsement)).resolves.toBeDefined();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it("creates virtual account on base for base sepolia chain", async () => {
      chainMock.id = baseSepolia.id;
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse({ count: 0, data: [] }))
        .mockResolvedValueOnce(fetchResponse(usdVirtualAccount(account, "base")));

      await bridge.getDepositDetails("USD", account, activeCustomerWithBaseEndorsement);

      expect(JSON.parse(fetchSpy.mock.calls[1]?.[1]?.body as string)).toMatchObject({
        destination: { currency: "usdc", payment_rail: "base", address: account },
      });
    });

    it("creates virtual account on base when existing one sends to optimism", async () => {
      chainMock.id = baseSepolia.id;
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse({ count: 1, data: [usdVirtualAccount(account)] }))
        .mockResolvedValueOnce(fetchResponse(usdVirtualAccount(account, "base")));

      await bridge.getDepositDetails("USD", account, activeCustomerWithBaseEndorsement);

      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(JSON.parse(fetchSpy.mock.calls[1]?.[1]?.body as string)).toMatchObject({
        destination: { currency: "usdc", payment_rail: "base", address: account },
      });
    });

    it("returns EUR deposit details with SEPA info", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        fetchResponse({ count: 1, data: [eurVirtualAccount(account)] }),
      );

      const result = await bridge.getDepositDetails("EUR", account, activeCustomerWithSepaEndorsement);

      expect(result).toHaveLength(1);
      expect(result[0]).toStrictEqual({
        network: "SEPA",
        displayName: "SEPA",
        beneficiaryName: "Test Holder",
        iban: "DE89370400440532013000",
        fee: "0.0",
        estimatedProcessingTime: "1-2 business days",
      });
    });

    it("returns MXN deposit details with SPEI info", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        fetchResponse({ count: 1, data: [mxnVirtualAccount(account)] }),
      );

      const customer = {
        ...activeCustomer,
        endorsements: [endorsement("base", "approved"), endorsement("spei", "approved")],
      };

      const result = await bridge.getDepositDetails("MXN", account, customer);

      expect(result).toHaveLength(1);
      expect(result[0]).toStrictEqual({
        network: "SPEI",
        displayName: "SPEI",
        beneficiaryName: "Test Holder MX",
        clabe: "646180171800000178", // cspell:ignore clabe
        fee: "0.0",
        estimatedProcessingTime: "300",
      });
    });

    it("returns BRL deposit details with PIX BR code info", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        fetchResponse({ count: 1, data: [brlVirtualAccount(account)] }),
      );

      const customer = {
        ...activeCustomer,
        endorsements: [endorsement("base", "approved"), endorsement("pix", "approved")],
      };

      const result = await bridge.getDepositDetails("BRL", account, customer);

      expect(result).toHaveLength(1);
      expect(result[0]).toStrictEqual({
        network: "PIX-BR",
        displayName: "PIX BR",
        beneficiaryName: "Test Holder BR",
        brCode: "00020126580014br.gov.bcb.pix", // cspell:ignore bcb
        fee: "0.0",
        estimatedProcessingTime: "300",
      });
    });

    it("creates BRL virtual account when none exists", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse({ count: 0, data: [] }))
        .mockResolvedValueOnce(fetchResponse(brlVirtualAccount(account)));

      const customer = {
        ...activeCustomer,
        endorsements: [endorsement("base", "approved"), endorsement("pix", "approved")],
      };

      const result = await bridge.getDepositDetails("BRL", account, customer);

      expect(result).toHaveLength(1);
      expect(result[0]).toStrictEqual(
        expect.objectContaining({ network: "PIX-BR", brCode: "00020126580014br.gov.bcb.pix" }),
      );
    });

    it("returns BRL deposit details for a customer holding only pix_onramp", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        fetchResponse({ count: 1, data: [brlVirtualAccount(account)] }),
      );

      const customer = { ...activeCustomer, endorsements: [endorsement("pix_onramp", "approved")] };

      await expect(bridge.getDepositDetails("BRL", account, customer)).resolves.toHaveLength(1);
    });

    it("rejects BRL deposit details for a customer holding only pix_offramp", async () => {
      const customer = { ...activeCustomer, endorsements: [endorsement("pix_offramp", "approved")] };

      await expect(bridge.getDepositDetails("BRL", account, customer)).rejects.toThrow("unavailable currency");
    });

    it("returns GBP deposit details with Faster Payments info", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        fetchResponse({ count: 1, data: [gbpVirtualAccount(account)] }),
      );

      const result = await bridge.getDepositDetails("GBP", account, activeCustomerWithFasterPaymentsEndorsement);

      expect(result).toHaveLength(1);
      expect(result[0]).toStrictEqual({
        network: "FASTER_PAYMENTS",
        displayName: "Faster Payments",
        accountNumber: "12345678",
        sortCode: "123456",
        accountHolderName: "Test Holder GB",
        bankName: "UK Bank",
        bankAddress: "10 Downing St",
        fee: "0.0",
        estimatedProcessingTime: "300",
      });
    });

    it("throws INVALID_ACCOUNT when virtual account destination does not match", async () => {
      const wrongAccount = parse(Address, padHex("0x999", { size: 20 }));
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        fetchResponse({ count: 1, data: [usdVirtualAccount(wrongAccount)] }),
      );

      await expect(bridge.getDepositDetails("USD", account, activeCustomerWithBaseEndorsement)).rejects.toThrow(
        "invalid destination account",
      );
    });
  });

  describe("getDepositEvents", () => {
    it("returns the deposit's virtual account events", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse({ count: 1, data: [{ id: "va_event_1", type: "funds_received" }] }));

      const result = await bridge.getDepositEvents("deposit_123");

      expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://bridge.test/virtual_accounts/history?deposit_id=deposit_123");
      expect(result).toStrictEqual({ data: [{ type: "funds_received" }] });
    });
  });

  describe("getVirtualAccounts", () => {
    it("paginates when count exceeds first page", async () => {
      const page1 = Array.from({ length: 20 }, (_, index) => ({
        ...usdVirtualAccount(padHex(`0x${(index + 1).toString(16)}`, { size: 20 })),
        id: `va-${String(index)}`,
      }));
      const page2 = [{ ...usdVirtualAccount(padHex("0x15", { size: 20 })), id: "va-20" }];
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse({ count: 21, data: page1 }))
        .mockResolvedValueOnce(fetchResponse({ count: 21, data: page2 }));

      const result = await bridge.getVirtualAccounts("cust-1");

      expect(result).toHaveLength(21);
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: "bridge virtual accounts pagination" }),
        expect.objectContaining({ level: "warning" }),
      );
    });

    it("does not paginate when all results fit in first page", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse({ count: 1, data: [usdVirtualAccount(padHex("0x1", { size: 20 }))] }));

      const result = await bridge.getVirtualAccounts("cust-1");

      expect(result).toHaveLength(1);
      expect(fetchSpy).toHaveBeenCalledOnce();
    });

    it("stops paginating and warns when a subsequent page returns empty data", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          fetchResponse({
            count: 5,
            data: [{ ...usdVirtualAccount(padHex("0x1", { size: 20 })), id: "va-1" }],
          }),
        )
        .mockResolvedValueOnce(fetchResponse({ count: 5, data: [] }));

      const result = await bridge.getVirtualAccounts("cust-1");

      expect(result).toHaveLength(1);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: "bridge virtual accounts empty page" }),
        { level: "warning", contexts: { bridge: { customerId: "cust-1", count: 5, fetched: 1 } } },
      );
    });
  });

  describe("getLiquidationAddresses", () => {
    it("paginates when count exceeds first page", async () => {
      const page1 = Array.from({ length: 20 }, (_, index) => ({
        id: `la-${String(index)}`,
        currency: "usdt" as const,
        chain: "tron" as const,
        address: `TAddr${String(index)}`,
        destination_address: padHex(`0x${(index + 1).toString(16)}`, { size: 20 }),
        destination_payment_rail: "optimism",
      }));
      const page2 = [
        {
          id: "la-20",
          currency: "usdt" as const,
          chain: "tron" as const,
          address: "TAddr20",
          destination_address: padHex("0x15", { size: 20 }),
          destination_payment_rail: "optimism",
        },
      ];
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse({ count: 21, data: page1 }))
        .mockResolvedValueOnce(fetchResponse({ count: 21, data: page2 }));

      const result = await bridge.getLiquidationAddresses("cust-1");

      expect(result).toHaveLength(21);
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: "bridge liquidation addresses pagination" }),
        expect.objectContaining({ level: "warning" }),
      );
    });

    it("does not paginate when all results fit in first page", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        fetchResponse({
          count: 1,
          data: [
            {
              id: "la-1",
              currency: "usdt",
              chain: "tron",
              address: "TAddr1",
              destination_address: padHex("0x1", { size: 20 }),
              destination_payment_rail: "optimism",
            },
          ],
        }),
      );

      const result = await bridge.getLiquidationAddresses("cust-1");

      expect(result).toHaveLength(1);
      expect(fetchSpy).toHaveBeenCalledOnce();
    });

    it("stops paginating and warns when a subsequent page returns empty data", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          fetchResponse({
            count: 5,
            data: [
              {
                id: "la-1",
                currency: "usdt",
                chain: "tron",
                address: "TAddr1",
                destination_address: padHex("0x1", { size: 20 }),
                destination_payment_rail: "optimism",
              },
            ],
          }),
        )
        .mockResolvedValueOnce(fetchResponse({ count: 5, data: [] }));

      const result = await bridge.getLiquidationAddresses("cust-1");

      expect(result).toHaveLength(1);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: "bridge liquidation addresses empty page" }),
        { level: "warning", contexts: { bridge: { customerId: "cust-1", count: 5, fetched: 1 } } },
      );
    });
  });

  describe("getCryptoDepositDetails", () => {
    const account = parse(Address, padHex("0x1", { size: 20 }));
    const deposit = parse(Address, padHex("0xde9", { size: 20 }));

    it("throws not supported chain id for unsupported chain", async () => {
      chainMock.id = 1;

      await expect(bridge.getCryptoDepositDetails("USDT", "TRON", account, activeCustomer)).rejects.toThrow(
        "not supported chain id",
      );
    });

    it("throws not active customer when customer is not active", async () => {
      await expect(
        bridge.getCryptoDepositDetails("USDT", "TRON", account, { ...activeCustomer, status: "rejected" }),
      ).rejects.toThrow("not active customer");
    });

    it("throws not supported for invalid combination", async () => {
      await expect(bridge.getCryptoDepositDetails("USDC", "TRON", account, activeCustomer)).rejects.toThrow(
        /^not supported$/,
      );
    });

    it("returns TRON deposit details from existing liquidation address", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse({ count: 0, data: [] }))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [
              {
                id: "la-1",
                currency: "usdt",
                chain: "tron",
                address: "TAddr123",
                destination_address: account,
                destination_payment_rail: "optimism",
              },
            ],
          }),
        );

      const result = await bridge.getCryptoDepositDetails("USDT", "TRON", account, activeCustomer);

      expect(result).toHaveLength(1);
      expect(result[0]).toStrictEqual({
        network: "TRON",
        displayName: "TRON",
        address: "TAddr123",
        fee: "0.0",
        estimatedProcessingTime: "300",
      });
    });

    it("returns SOLANA deposit details", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse({ count: 0, data: [] }))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [
              {
                id: "la-2",
                currency: "usdc",
                chain: "solana",
                address: "SolAddr456",
                destination_address: account,
                destination_payment_rail: "optimism",
              },
            ],
          }),
        );

      const result = await bridge.getCryptoDepositDetails("USDC", "SOLANA", account, activeCustomer);

      expect(result).toHaveLength(1);
      expect(result[0]).toStrictEqual({
        network: "SOLANA",
        displayName: "SOLANA",
        address: "SolAddr456",
        fee: "0.0",
        estimatedProcessingTime: "300",
      });
    });

    it("returns STELLAR deposit details", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse({ count: 0, data: [] }))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [
              {
                id: "la-3",
                currency: "usdc",
                chain: "stellar",
                address: "StellarAddr789",
                destination_address: account,
                destination_payment_rail: "optimism",
                blockchain_memo: "123456",
              },
            ],
          }),
        );

      const result = await bridge.getCryptoDepositDetails("USDC", "STELLAR", account, activeCustomer);

      expect(result).toHaveLength(1);
      expect(result[0]).toStrictEqual({
        network: "STELLAR",
        displayName: "STELLAR",
        address: "StellarAddr789",
        fee: "0.0",
        estimatedProcessingTime: "300",
        memo: "123456",
      });
    });

    it("throws when STELLAR liquidation address has no memo", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse({ count: 0, data: [] }))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [
              {
                id: "la-3",
                currency: "usdc",
                chain: "stellar",
                address: "StellarAddr789",
                destination_address: account,
                destination_payment_rail: "optimism",
              },
            ],
          }),
        );

      await expect(bridge.getCryptoDepositDetails("USDC", "STELLAR", account, activeCustomer)).rejects.toThrow(
        "missing stellar memo",
      );
    });

    it("creates liquidation address when none exists", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse({ count: 0, data: [] }))
        .mockResolvedValueOnce(fetchResponse({ count: 0, data: [] }))
        .mockResolvedValueOnce(
          fetchResponse({
            id: "la-new",
            currency: "usdt",
            chain: "tron",
            address: "TNewAddr",
            destination_address: account,
            destination_payment_rail: "optimism",
          }),
        );

      const result = await bridge.getCryptoDepositDetails("USDT", "TRON", account, activeCustomer);

      expect(result).toHaveLength(1);
      expect(result[0]).toStrictEqual(expect.objectContaining({ address: "TNewAddr" }));
    });

    it("throws INVALID_ACCOUNT when liquidation address destination does not match", async () => {
      const wrongAccount = parse(Address, padHex("0x999", { size: 20 }));
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse({ count: 0, data: [] }))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [
              {
                id: "la-1",
                currency: "usdt",
                chain: "tron",
                address: "TAddr123",
                destination_address: wrongAccount,
                destination_payment_rail: "optimism",
              },
            ],
          }),
        );

      await expect(bridge.getCryptoDepositDetails("USDT", "TRON", account, activeCustomer)).rejects.toThrow(
        "invalid destination account",
      );
    });

    it("returns BASE deposit details from existing evm liquidation address", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse({ count: 0, data: [] }))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [
              {
                id: "la-evm",
                currency: "usdc",
                chain: "evm",
                address: deposit,
                destination_address: account,
                destination_payment_rail: "optimism",
              },
            ],
          }),
        );

      const result = await bridge.getCryptoDepositDetails("USDC", "BASE", account, activeCustomer);

      expect(result).toHaveLength(1);
      expect(result[0]).toStrictEqual({
        network: "BASE",
        displayName: "BASE",
        address: deposit,
        fee: "0.0",
        estimatedProcessingTime: "300",
      });
    });

    it("creates evm liquidation address when none exists for BASE", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse({ count: 0, data: [] }))
        .mockResolvedValueOnce(fetchResponse({ count: 0, data: [] }))
        .mockResolvedValueOnce(
          fetchResponse({
            id: "la-evm-new",
            currency: "usdc",
            chain: "evm",
            address: deposit,
            destination_address: account,
            destination_payment_rail: "optimism",
          }),
        );

      const result = await bridge.getCryptoDepositDetails("USDC", "BASE", account, activeCustomer);

      expect(result).toHaveLength(1);
      expect(result[0]).toStrictEqual({
        network: "BASE",
        displayName: "BASE",
        address: deposit,
        fee: "0.0",
        estimatedProcessingTime: "300",
      });
    });

    it("throws not supported for USDT on BASE", async () => {
      await expect(bridge.getCryptoDepositDetails("USDT", "BASE", account, activeCustomer)).rejects.toThrow(
        /^not supported$/,
      );
    });

    it("throws not supported for USDC on BASE on base sepolia", async () => {
      chainMock.id = baseSepolia.id;
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(bridge.getCryptoDepositDetails("USDC", "BASE", account, activeCustomer)).rejects.toThrow(
        /^not supported$/,
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("creates liquidation address on base when existing one sends to optimism", async () => {
      chainMock.id = baseSepolia.id;
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse({ count: 0, data: [] }))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [
              {
                id: "la-1",
                currency: "usdt",
                chain: "tron",
                address: "TAddr123",
                destination_address: account,
                destination_payment_rail: "optimism",
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          fetchResponse({
            id: "la-base",
            currency: "usdt",
            chain: "tron",
            address: "TBaseAddr",
            destination_address: account,
            destination_payment_rail: "base",
          }),
        );

      const result = await bridge.getCryptoDepositDetails("USDT", "TRON", account, activeCustomer);

      expect(result).toStrictEqual([
        { network: "TRON", displayName: "TRON", address: "TBaseAddr", fee: "0.0", estimatedProcessingTime: "300" },
      ]);
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(fetchSpy.mock.calls[2]?.[1]?.method).toBe("POST");
      expect(JSON.parse(fetchSpy.mock.calls[2]?.[1]?.body as string)).toStrictEqual({
        currency: "usdt",
        chain: "tron",
        destination_payment_rail: "base",
        destination_currency: "usdc",
        destination_address: account,
      });
    });
    it("refuses deposit details when every virtual account was deactivated", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          fetchResponse({ count: 1, data: [{ ...usdVirtualAccount(account), status: "deactivated" }] }),
        )
        .mockResolvedValueOnce(fetchResponse({ count: 0, data: [] }));

      await expect(bridge.getCryptoDepositDetails("USDT", "TRON", account, activeCustomer)).rejects.toThrow(
        "not available",
      );
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bridge deposit blocked"), {
        level: "warning",
        contexts: { bridge: { customerId: activeCustomer.id, currency: "USDT", network: "TRON" } },
      });
    });

    it("refuses deposit details when blocked even if the liquidation address read fails", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          fetchResponse({ count: 1, data: [{ ...usdVirtualAccount(account), status: "deactivated" }] }),
        )
        .mockRejectedValueOnce(new Error("bridge down"));

      await expect(bridge.getCryptoDepositDetails("USDT", "TRON", account, activeCustomer)).rejects.toThrow(
        "not available",
      );
      expect(captureException).toHaveBeenCalledWith(new Error("bridge deposit blocked"), expect.anything());
    });

    it("returns deposit details when a virtual account is still activated", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          fetchResponse({
            count: 2,
            data: [{ ...usdVirtualAccount(account), status: "deactivated" }, eurVirtualAccount(account)],
          }),
        )
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [
              {
                id: "la-1",
                currency: "usdt",
                chain: "tron",
                address: "TAddr123",
                destination_address: account,
                destination_payment_rail: "optimism",
              },
            ],
          }),
        );

      await expect(bridge.getCryptoDepositDetails("USDT", "TRON", account, activeCustomer)).resolves.toStrictEqual([
        expect.objectContaining({ address: "TAddr123" }),
      ]);
    });
  });

  describe("getExternalAccount", () => {
    it("returns external account when found", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")));

      const result = await bridge.getExternalAccount("cust-123", "ext-acc-1");

      expect(result).toStrictEqual(externalAccountResponse("usd"));
      expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("/customers/cust-123/external_accounts/ext-acc-1"),
        expect.objectContaining({ method: "GET" }),
      );
    });

    it("returns undefined when not found", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchError(404, "not_found"));

      const result = await bridge.getExternalAccount("cust-123", "ext-acc-missing");

      expect(result).toBeUndefined();
    });

    it("throws on other errors", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchError(500, "internal error"));

      await expect(bridge.getExternalAccount("cust-123", "ext-acc-1")).rejects.toThrow("internal error");
    });
  });

  describe("getOfframpDepositDetails", () => {
    const account = parse(Address, padHex("0x1", { size: 20 }));
    const deposit = parse(Address, padHex("0xde9", { size: 20 }));

    it("throws not active customer when customer is not active", async () => {
      await expect(
        bridge.getOfframpDepositDetails("ext-acc-1", account, { ...activeCustomer, status: "under_review" }, "USD"),
      ).rejects.toThrow("not active customer");
    });

    it("throws not supported chain id for unsupported chain", async () => {
      chainMock.id = 1;

      await expect(bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, "USD")).rejects.toThrow(
        "not supported chain id",
      );
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: "bridge not supported chain id" }),
        expect.objectContaining({ level: "error" }),
      );
    });

    it("throws external account not found when external account is missing", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchError(404, "not_found"));

      await expect(bridge.getOfframpDepositDetails("ext-acc-missing", account, activeCustomer, "USD")).rejects.toThrow(
        "external account not found",
      );
    });

    it("throws external account not found when external account is inactive", async () => {
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse({ ...externalAccountResponse("usd"), active: false }));

      await expect(bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, "USD")).rejects.toThrow(
        "external account not found",
      );
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws external account currency mismatch when query currency does not match the external account", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")));

      await expect(bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, "EUR")).rejects.toThrow(
        "external account currency mismatch",
      );
    });

    it("returns deposit details from existing static template", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: deposit })],
          }),
        );

      const result = await bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, "USD");

      expect(result).toStrictEqual([
        {
          network: "OPTIMISM",
          displayName: "Optimism",
          address: deposit,
          fee: "0.0",
          estimatedProcessingTime: "300",
          rail: "ach",
          reference: undefined,
        },
      ]);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it.each([
      {
        name: "ach_reference from a usd account",
        accountCurrency: "usd" as const,
        currency: "USD" as const,
        template: staticTemplate({
          externalAccountId: "ext-acc-1",
          currency: "usd",
          toAddress: deposit,
          reference: "rent 04",
        }),
        rail: "ach" as const,
        reference: "rent 04",
      },
      {
        name: "wire_message from a usd wire account",
        accountCurrency: "usd" as const,
        currency: "USD" as const,
        template: {
          ...staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: deposit }),
          destination: {
            payment_rail: "wire",
            currency: "usd",
            external_account_id: "ext-acc-1",
            wire_message: "invoice 4021",
          },
        },
        rail: "wire" as const,
        reference: "invoice 4021",
      },
      {
        name: "sepa_reference from a eur account",
        accountCurrency: "eur" as const,
        currency: "EUR" as const,
        template: staticTemplate({
          externalAccountId: "ext-acc-1",
          currency: "eur",
          toAddress: deposit,
          reference: "invoice 4021",
        }),
        rail: undefined,
        reference: "invoice 4021",
      },
      {
        name: "spei_reference from a mxn account",
        accountCurrency: "mxn" as const,
        currency: "MXN" as const,
        template: staticTemplate({
          externalAccountId: "ext-acc-1",
          currency: "mxn",
          toAddress: deposit,
          reference: "order 04",
        }),
        rail: undefined,
        reference: "order 04",
      },
      {
        name: "generic reference from a brl account",
        accountCurrency: "brl" as const,
        currency: "BRL" as const,
        template: staticTemplate({
          externalAccountId: "ext-acc-1",
          currency: "brl",
          toAddress: deposit,
          reference: "order 05",
        }),
        rail: undefined,
        reference: "order 05",
      },
    ])("returns the stored $name", async ({ accountCurrency, currency, template, rail, reference }) => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse(accountCurrency)))
        .mockResolvedValueOnce(fetchResponse({ count: 1, data: [template] }));

      const result = await bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, currency);

      expect(result).toStrictEqual([
        {
          network: "OPTIMISM",
          displayName: "Optimism",
          address: deposit,
          fee: "0.0",
          estimatedProcessingTime: "300",
          rail,
          reference,
        },
      ]);
    });

    it("matches static template on optimism for optimism sepolia chain", async () => {
      chainMock.id = optimismSepolia.id;
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("eur")))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [staticTemplate({ externalAccountId: "ext-acc-1", currency: "eur", toAddress: deposit })],
          }),
        );

      const result = await bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, "EUR");

      expect(result).toStrictEqual([
        {
          network: "OPTIMISM",
          displayName: "Optimism",
          address: deposit,
          fee: "0.0",
          estimatedProcessingTime: "300",
          rail: undefined,
          reference: undefined,
        },
      ]);
    });

    it("returns base deposit details from static template on base sepolia", async () => {
      chainMock.id = baseSepolia.id;
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [
              staticTemplate({
                externalAccountId: "ext-acc-1",
                currency: "usd",
                toAddress: deposit,
                sourcePaymentRail: "base",
              }),
            ],
          }),
        );

      const result = await bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, "USD");

      expect(result).toStrictEqual([
        {
          network: "BASE",
          displayName: "Base",
          address: deposit,
          fee: "0.0",
          estimatedProcessingTime: "300",
          rail: "ach",
          reference: undefined,
        },
      ]);
    });

    it("throws transfer not found when no matching static template exists", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(fetchResponse({ count: 0, data: [] }));

      await expect(bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, "USD")).rejects.toThrow(
        "transfer not found",
      );
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(fetchSpy.mock.calls.every((call) => call[1]?.method !== "POST")).toBe(true);
    });

    it.each([
      {
        name: "ach_reference",
        accountCurrency: "usd" as const,
        currency: "USD" as const,
        destination: { currency: "usd", payment_rail: "ach", ach_reference: "invoice 4021" },
        rail: "ach" as const,
        reference: "invoice 4021",
      },
      {
        name: "wire_message",
        accountCurrency: "usd" as const,
        currency: "USD" as const,
        destination: { currency: "usd", payment_rail: "wire", wire_message: "invoice 4021" },
        rail: "wire" as const,
        reference: "invoice 4021",
      },
      {
        name: "sepa_reference",
        accountCurrency: "eur" as const,
        currency: "EUR" as const,
        destination: { currency: "eur", payment_rail: "sepa", sepa_reference: "invoice 4021" },
        rail: undefined,
        reference: "invoice 4021",
      },
      {
        name: "spei_reference",
        accountCurrency: "mxn" as const,
        currency: "MXN" as const,
        destination: { currency: "mxn", payment_rail: "spei", spei_reference: "order 04" },
        rail: undefined,
        reference: "order 04",
      },
      {
        name: "generic reference",
        accountCurrency: "brl" as const,
        currency: "BRL" as const,
        destination: { currency: "brl", payment_rail: "pix", reference: "order 05" },
        rail: undefined,
        reference: "order 05",
      },
      {
        name: "no reference",
        accountCurrency: "eur" as const,
        currency: "EUR" as const,
        destination: { currency: "eur", payment_rail: "sepa" },
        rail: undefined,
        reference: undefined,
      },
    ])(
      "creates a static template on the build network from another network template with $name",
      async ({ accountCurrency, currency, destination, rail, reference }) => {
        const created = parse(Address, padHex("0xde8", { size: 20 }));
        const template = (toAddress: string, sourcePaymentRail: "base" | "optimism") => ({
          ...staticTemplate({
            externalAccountId: "ext-acc-1",
            currency: accountCurrency,
            toAddress,
            sourcePaymentRail,
          }),
          destination: { ...destination, external_account_id: "ext-acc-1" },
        });
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(fetchResponse(externalAccountResponse(accountCurrency)))
          .mockResolvedValueOnce(fetchResponse({ count: 1, data: [template(deposit, "base")] }))
          .mockResolvedValueOnce(fetchResponse(template(created, "optimism")));

        const result = await bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, currency);

        expect(result).toStrictEqual([
          {
            network: "OPTIMISM",
            displayName: "Optimism",
            address: created,
            fee: "0.0",
            estimatedProcessingTime: "300",
            rail,
            reference,
          },
        ]);
        expect(fetchSpy).toHaveBeenCalledTimes(3);
        expect(fetchSpy.mock.calls[2]?.[0]).toBe("https://bridge.test/transfers");
        expect(fetchSpy.mock.calls[2]?.[1]?.method).toBe("POST");
        expect(fetchSpy.mock.calls[2]?.[1]?.headers).toMatchObject({ "Idempotency-Key": "ext-acc-1-optimism-0" });
        expect(JSON.parse(fetchSpy.mock.calls[2]?.[1]?.body as string)).toStrictEqual({
          on_behalf_of: activeCustomer.id,
          client_reference_id: account,
          source: { currency: "usdc", payment_rail: "optimism" },
          destination: { ...destination, external_account_id: "ext-acc-1" },
          features: { flexible_amount: true, static_template: true, allow_any_from_address: true },
        });
        expect(captureException).not.toHaveBeenCalled();
      },
    );

    it.each([
      { name: "another network", instructions: { payment_rail: "base", currency: "usdc" } },
      { name: "another currency", instructions: { payment_rail: "optimism", currency: "usdt" } },
    ])("cancels a created template that deposits on $name", async ({ instructions }) => {
      const created = parse(Address, padHex("0xde8", { size: 20 }));
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [
              staticTemplate({
                externalAccountId: "ext-acc-1",
                currency: "usd",
                toAddress: deposit,
                sourcePaymentRail: "base",
              }),
            ],
          }),
        )
        .mockResolvedValueOnce(
          fetchResponse({
            ...staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: created }),
            id: "tr-created",
            source_deposit_instructions: { ...instructions, to_address: created },
          }),
        )
        .mockResolvedValueOnce(fetchResponse({}));
      vi.mocked(captureException).mockClear();

      await expect(bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, "USD")).rejects.toThrow(
        "deposit rail mismatch",
      );
      expect(fetch.mock.calls.map(([input, init]) => [input, init?.method]).at(-1)).toStrictEqual([
        "https://bridge.test/transfers/tr-created",
        "DELETE",
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("cancels an existing template that deposits on another network", async () => {
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [
              {
                ...staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: deposit }),
                id: "tr-stale",
                source_deposit_instructions: { payment_rail: "base", currency: "usdc", to_address: deposit },
              },
            ],
          }),
        )
        .mockResolvedValueOnce(fetchResponse({}));
      vi.mocked(captureException).mockClear();

      await expect(bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, "USD")).rejects.toThrow(
        "deposit rail mismatch",
      );
      expect(fetch.mock.calls.map(([input, init]) => [input, init?.method]).at(-1)).toStrictEqual([
        "https://bridge.test/transfers/tr-stale",
        "DELETE",
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws deposit rail mismatch when the template cancel fails", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [
              {
                ...staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: deposit }),
                id: "tr-stale",
                source_deposit_instructions: { payment_rail: "base", currency: "usdc", to_address: deposit },
              },
            ],
          }),
        )
        .mockResolvedValueOnce(fetchError(500, "cancel"));

      await expect(bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, "USD")).rejects.toThrow(
        "deposit rail mismatch",
      );
      expect(captureException).toHaveBeenLastCalledWith(
        expect.objectContaining({ name: "Bridge500", message: "cancel", service: "Bridge", status: 500 }),
        { level: "warning" },
      );
    });

    it("recreates the only template of an external account from its canceled copy", async () => {
      const created = parse(Address, padHex("0xde8", { size: 20 }));
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [
              {
                ...staticTemplate({
                  externalAccountId: "ext-acc-1",
                  currency: "usd",
                  toAddress: deposit,
                  reference: "exa-ref",
                }),
                id: "tr-stale",
                state: "canceled",
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          fetchResponse(
            staticTemplate({
              externalAccountId: "ext-acc-1",
              currency: "usd",
              toAddress: created,
              reference: "exa-ref",
            }),
          ),
        );

      const result = await bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, "USD");

      expect(result).toStrictEqual([
        {
          network: "OPTIMISM",
          displayName: "Optimism",
          address: created,
          fee: "0.0",
          estimatedProcessingTime: "300",
          rail: "ach",
          reference: "exa-ref",
        },
      ]);
      expect(fetchSpy.mock.calls[2]?.[1]?.method).toBe("POST");
      expect(fetchSpy.mock.calls[2]?.[1]?.headers).toMatchObject({ "Idempotency-Key": "ext-acc-1-optimism-1" });
      expect(JSON.parse(fetchSpy.mock.calls[2]?.[1]?.body as string)).toStrictEqual({
        on_behalf_of: "cust-123",
        client_reference_id: account,
        source: { currency: "usdc", payment_rail: "optimism" },
        destination: {
          currency: "usd",
          payment_rail: "ach",
          external_account_id: "ext-acc-1",
          ach_reference: "exa-ref",
        },
        features: { flexible_amount: true, static_template: true, allow_any_from_address: true },
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("recreates a template from its canceled usdc copy past another source currency", async () => {
      const created = parse(Address, padHex("0xdea", { size: 20 }));
      const usdt = staticTemplate({
        externalAccountId: "ext-acc-1",
        currency: "usd",
        toAddress: deposit,
        reference: "usdt-ref",
      });
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 2,
            data: [
              { ...usdt, id: "tr-usdt", source: { ...usdt.source, currency: "usdt" } },
              {
                ...staticTemplate({
                  externalAccountId: "ext-acc-1",
                  currency: "usd",
                  toAddress: deposit,
                  reference: "exa-ref",
                }),
                id: "tr-stale",
                state: "canceled",
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          fetchResponse(
            staticTemplate({
              externalAccountId: "ext-acc-1",
              currency: "usd",
              toAddress: created,
              reference: "exa-ref",
            }),
          ),
        );

      await expect(bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, "USD")).resolves.toStrictEqual(
        [
          {
            network: "OPTIMISM",
            displayName: "Optimism",
            address: created,
            fee: "0.0",
            estimatedProcessingTime: "300",
            rail: "ach",
            reference: "exa-ref",
          },
        ],
      );
      expect(fetchSpy.mock.calls[2]?.[1]?.headers).toMatchObject({ "Idempotency-Key": "ext-acc-1-optimism-1" });
      expect(JSON.parse(fetchSpy.mock.calls[2]?.[1]?.body as string)).toStrictEqual({
        on_behalf_of: "cust-123",
        client_reference_id: account,
        source: { currency: "usdc", payment_rail: "optimism" },
        destination: {
          currency: "usd",
          payment_rail: "ach",
          external_account_id: "ext-acc-1",
          ach_reference: "exa-ref",
        },
        features: { flexible_amount: true, static_template: true, allow_any_from_address: true },
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws transfer not found when the external account only has templates of another source currency", async () => {
      const usdt = staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: deposit });
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 2,
            data: [
              { ...usdt, id: "tr-usdt", source: { ...usdt.source, currency: "usdt" } },
              { ...usdt, id: "tr-usdt-canceled", source: { ...usdt.source, currency: "usdt" }, state: "canceled" },
            ],
          }),
        );

      await expect(bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, "USD")).rejects.toThrow(
        "transfer not found",
      );
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("counts canceled templates that report another source rail in the idempotency key", async () => {
      const created = parse(Address, padHex("0xde9", { size: 20 }));
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [
              {
                ...staticTemplate({
                  externalAccountId: "ext-acc-1",
                  currency: "usd",
                  toAddress: deposit,
                  sourcePaymentRail: "base",
                }),
                id: "tr-stale",
                state: "canceled",
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          fetchResponse(staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: created })),
        );

      await expect(bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, "USD")).resolves.toStrictEqual(
        [
          {
            network: "OPTIMISM",
            displayName: "Optimism",
            address: created,
            fee: "0.0",
            estimatedProcessingTime: "300",
            rail: "ach",
            reference: undefined,
          },
        ],
      );
      expect(fetchSpy.mock.calls[2]?.[1]?.headers).toMatchObject({ "Idempotency-Key": "ext-acc-1-optimism-1" });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("follows static template pages before creating a template", async () => {
      const others = Array.from({ length: 100 }, (_, index) => ({
        ...staticTemplate({ externalAccountId: `ext-acc-${index + 2}`, currency: "usd", toAddress: deposit }),
        id: `tr-other-${index}`,
      }));
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(fetchResponse({ count: 100, data: others }))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: deposit })],
          }),
        );

      const result = await bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, "USD");

      expect(result).toStrictEqual([
        {
          network: "OPTIMISM",
          displayName: "Optimism",
          address: deposit,
          fee: "0.0",
          estimatedProcessingTime: "300",
          rail: "ach",
          reference: undefined,
        },
      ]);
      expect(fetchSpy.mock.calls.map(([url]) => url)).toStrictEqual([
        "https://bridge.test/customers/cust-123/external_accounts/ext-acc-1",
        "https://bridge.test/customers/cust-123/transfers/static_templates?limit=100",
        "https://bridge.test/customers/cust-123/transfers/static_templates?limit=100&starting_after=tr-other-99",
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("stops paging static templates when a page repeats", async () => {
      const page = Array.from({ length: 100 }, (_, index) => ({
        ...staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: deposit }),
        id: `tr-page-${index}`,
      }));
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(fetchResponse({ count: 100, data: page }))
        .mockResolvedValueOnce(fetchResponse({ count: 100, data: page }));

      const result = await bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, "USD");

      expect(result).toStrictEqual([
        {
          network: "OPTIMISM",
          displayName: "Optimism",
          address: deposit,
          fee: "0.0",
          estimatedProcessingTime: "300",
          rail: "ach",
          reference: undefined,
        },
      ]);
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: "bridge static templates repeated page" }),
        { level: "warning", contexts: { bridge: { customerId: "cust-123", fetched: 100 } } },
      );
    });

    it("returns the template another request created when creation fails", async () => {
      const created = parse(Address, padHex("0xde8", { size: 20 }));
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [
              staticTemplate({
                externalAccountId: "ext-acc-1",
                currency: "usd",
                toAddress: deposit,
                sourcePaymentRail: "base",
              }),
            ],
          }),
        )
        .mockResolvedValueOnce(fetchError(409, "conflict"))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 5,
            data: [
              ...ineligibleTemplates(deposit),
              {
                ...staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: created }),
                id: "tr-created",
              },
              staticTemplate({
                externalAccountId: "ext-acc-1",
                currency: "usd",
                toAddress: deposit,
                sourcePaymentRail: "base",
              }),
            ],
          }),
        );

      const result = await bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, "USD");

      expect(result).toStrictEqual([
        {
          network: "OPTIMISM",
          displayName: "Optimism",
          address: created,
          fee: "0.0",
          estimatedProcessingTime: "300",
          rail: "ach",
          reference: undefined,
        },
      ]);
      expect(fetchSpy.mock.calls[2]?.[1]?.method).toBe("POST");
      expect(fetchSpy).toHaveBeenCalledTimes(4);
      expect(captureException).toHaveBeenLastCalledWith(
        expect.objectContaining({ name: "Bridge409", message: "conflict", service: "Bridge", status: 409 }),
        { level: "warning" },
      );
    });

    it("throws the creation failure when no template was created", async () => {
      const template = staticTemplate({
        externalAccountId: "ext-acc-1",
        currency: "usd",
        toAddress: deposit,
        sourcePaymentRail: "base",
      });
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(fetchResponse({ count: 1, data: [template] }))
        .mockResolvedValueOnce(fetchError(400, "invalid"))
        .mockResolvedValueOnce(fetchResponse({ count: 4, data: [...ineligibleTemplates(deposit), template] }));

      await expect(bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, "USD")).rejects.toThrow(
        "invalid",
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws the creation failure when the relist fails", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [
              staticTemplate({
                externalAccountId: "ext-acc-1",
                currency: "usd",
                toAddress: deposit,
                sourcePaymentRail: "base",
              }),
            ],
          }),
        )
        .mockResolvedValueOnce(fetchError(400, "invalid"))
        .mockResolvedValueOnce(fetchError(500, "relist"));

      await expect(bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, "USD")).rejects.toThrow(
        "invalid",
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it("recreates a canceled static template on the requested source network with a new idempotency key", async () => {
      const created = parse(Address, padHex("0xde8", { size: 20 }));
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 3,
            data: [
              staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: deposit }),
              {
                ...staticTemplate({
                  externalAccountId: "ext-acc-1",
                  currency: "usd",
                  toAddress: padHex("0xdead", { size: 20 }),
                  sourcePaymentRail: "base",
                }),
                state: "canceled",
              },
              {
                ...staticTemplate({
                  externalAccountId: "ext-acc-other",
                  currency: "usd",
                  toAddress: padHex("0xdead", { size: 20 }),
                  sourcePaymentRail: "base",
                }),
                state: "canceled",
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          fetchResponse(
            staticTemplate({
              externalAccountId: "ext-acc-1",
              currency: "usd",
              toAddress: created,
              sourcePaymentRail: "base",
            }),
          ),
        );

      const result = await bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, "USD", "BASE");

      expect(result).toStrictEqual([
        {
          network: "BASE",
          displayName: "Base",
          address: created,
          fee: "0.0",
          estimatedProcessingTime: "300",
          rail: "ach",
          reference: undefined,
        },
      ]);
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(fetchSpy.mock.calls[2]?.[1]?.headers).toMatchObject({ "Idempotency-Key": "ext-acc-1-base-1" });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("clones the usdc template when a non-usdc template is on the requested source network", async () => {
      const created = parse(Address, padHex("0xde8", { size: 20 }));
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 2,
            data: [
              {
                ...staticTemplate({
                  externalAccountId: "ext-acc-1",
                  currency: "usd",
                  toAddress: padHex("0xdead", { size: 20 }),
                  sourcePaymentRail: "base",
                  reference: "usdt invoice",
                }),
                source: { payment_rail: "base", currency: "usdt" },
              },
              staticTemplate({
                externalAccountId: "ext-acc-1",
                currency: "usd",
                toAddress: deposit,
                reference: "invoice 4021",
              }),
            ],
          }),
        )
        .mockResolvedValueOnce(
          fetchResponse(
            staticTemplate({
              externalAccountId: "ext-acc-1",
              currency: "usd",
              toAddress: created,
              sourcePaymentRail: "base",
              reference: "invoice 4021",
            }),
          ),
        );

      const result = await bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, "USD", "BASE");

      expect(result).toStrictEqual([
        {
          network: "BASE",
          displayName: "Base",
          address: created,
          fee: "0.0",
          estimatedProcessingTime: "300",
          rail: "ach",
          reference: "invoice 4021",
        },
      ]);
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(fetchSpy.mock.calls[2]?.[1]?.headers).toMatchObject({ "Idempotency-Key": "ext-acc-1-base-0" });
      expect(JSON.parse(fetchSpy.mock.calls[2]?.[1]?.body as string)).toStrictEqual({
        on_behalf_of: activeCustomer.id,
        client_reference_id: account,
        source: { currency: "usdc", payment_rail: "base" },
        destination: {
          currency: "usd",
          payment_rail: "ach",
          external_account_id: "ext-acc-1",
          ach_reference: "invoice 4021",
        },
        features: { flexible_amount: true, static_template: true, allow_any_from_address: true },
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns deposit details on the requested source network", async () => {
      const optimismDeposit = parse(Address, padHex("0xde7", { size: 20 }));
      chainMock.id = 1;
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 2,
            data: [
              staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: optimismDeposit }),
              staticTemplate({
                externalAccountId: "ext-acc-1",
                currency: "usd",
                toAddress: deposit,
                sourcePaymentRail: "base",
              }),
            ],
          }),
        );

      const result = await bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, "USD", "BASE");

      expect(result).toStrictEqual([
        {
          network: "BASE",
          displayName: "Base",
          address: deposit,
          fee: "0.0",
          estimatedProcessingTime: "300",
          rail: "ach",
          reference: undefined,
        },
      ]);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("ignores static templates for a different external account", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [staticTemplate({ externalAccountId: "ext-acc-other", currency: "usd", toAddress: deposit })],
          }),
        );

      await expect(bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, "USD")).rejects.toThrow(
        "transfer not found",
      );
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws on an invalid to_address", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: "not-an-address" })],
          }),
        );

      await expect(bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, "USD")).rejects.toThrow(
        "bad address",
      );
    });

    it("throws on a null to_address", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: null })],
          }),
        );

      await expect(bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, "USD")).rejects.toThrow(
        "bad address",
      );
    });

    it("throws external account not supported when bridge currency has no payment rail mapping", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchResponse(externalAccountResponse("usdc")));

      await expect(bridge.getOfframpDepositDetails("ext-acc-usdc", account, activeCustomer, "USDC")).rejects.toThrow(
        "external account not supported",
      );
    });

    it("reuses an existing static template that is not in awaiting_funds state", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [
              {
                ...staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: deposit }),
                state: "funds_received",
              },
            ],
          }),
        );

      const result = await bridge.getOfframpDepositDetails("ext-acc-1", account, activeCustomer, "USD");

      expect(result).toStrictEqual([
        {
          network: "OPTIMISM",
          displayName: "Optimism",
          address: deposit,
          fee: "0.0",
          estimatedProcessingTime: "300",
          rail: "ach",
          reference: undefined,
        },
      ]);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(fetchSpy.mock.calls.every((call) => call[1]?.method !== "POST")).toBe(true);
    });
  });

  describe("createOfframpTransfer", () => {
    const account = parse(Address, padHex("0x1", { size: 20 }));
    const deposit = parse(Address, padHex("0xde9", { size: 20 }));

    it("throws not supported chain id for unsupported chain", async () => {
      chainMock.id = 1;
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(bridge.createOfframpTransfer(activeCustomer.id, account, "ext-acc-1", "USD")).rejects.toThrow(
        "not supported chain id",
      );
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: "bridge not supported chain id" }),
        { contexts: { chain: { id: 1 } }, level: "error" },
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("throws unavailable currency when currency has no payment rail mapping", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      vi.mocked(captureException).mockClear();

      await expect(
        bridge.createOfframpTransfer(activeCustomer.id, account, "ext-acc-usdc", "USDC" as never),
      ).rejects.toThrow("unavailable currency");
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      {
        name: "uses the ach rail for a usd account",
        currency: "USD",
        rail: undefined,
        reference: undefined,
        destination: { currency: "usd", payment_rail: "ach", external_account_id: "ext-acc-1" },
      },
      {
        name: "uses the sepa rail for a eur account",
        currency: "EUR",
        rail: undefined,
        reference: undefined,
        destination: { currency: "eur", payment_rail: "sepa", external_account_id: "ext-acc-1" },
      },
      {
        name: "sends the ach reference for a usd account",
        currency: "USD",
        rail: "ach",
        reference: "rent 04",
        destination: {
          currency: "usd",
          payment_rail: "ach",
          external_account_id: "ext-acc-1",
          ach_reference: "rent 04",
        },
      },
      {
        name: "sends the wire message for a usd wire account",
        currency: "USD",
        rail: "wire",
        reference: "invoice 4021",
        destination: {
          currency: "usd",
          payment_rail: "wire",
          external_account_id: "ext-acc-1",
          wire_message: "invoice 4021",
        },
      },
      {
        name: "sends the spei reference for a mxn account",
        currency: "MXN",
        rail: undefined,
        reference: "order 04",
        destination: {
          currency: "mxn",
          payment_rail: "spei",
          external_account_id: "ext-acc-1",
          spei_reference: "order 04",
        },
      },
      {
        name: "sends the generic reference for a brl pix account",
        currency: "BRL",
        rail: undefined,
        reference: "order 05",
        destination: { currency: "brl", payment_rail: "pix", external_account_id: "ext-acc-1", reference: "order 05" },
      },
      {
        name: "sends the sepa reference for a eur account",
        currency: "EUR",
        rail: undefined,
        reference: "invoice 4021",
        destination: {
          currency: "eur",
          payment_rail: "sepa",
          external_account_id: "ext-acc-1",
          sepa_reference: "invoice 4021",
        },
      },
      {
        name: "sends the generic reference for a gbp faster payments account",
        currency: "GBP",
        rail: undefined,
        reference: "fp memo 4021",
        destination: {
          currency: "gbp",
          payment_rail: "faster_payments",
          external_account_id: "ext-acc-1",
          reference: "fp memo 4021",
        },
      },
      {
        name: "omits the reference when none is provided",
        currency: "GBP",
        rail: undefined,
        reference: undefined,
        destination: { currency: "gbp", payment_rail: "faster_payments", external_account_id: "ext-acc-1" },
      },
    ] as const)("$name", async ({ currency, rail, reference, destination }) => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          fetchResponse(
            staticTemplate({ externalAccountId: "ext-acc-1", currency: destination.currency, toAddress: deposit }),
          ),
        );

      const result = await bridge.createOfframpTransfer(
        activeCustomer.id,
        account,
        "ext-acc-1",
        currency,
        rail,
        reference,
      );

      expect(result.source_deposit_instructions.to_address).toBe(deposit);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy.mock.calls[0]?.[0]).toContain("/transfers");
      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        on_behalf_of: activeCustomer.id,
        client_reference_id: account,
        source: { currency: "usdc", payment_rail: "optimism" },
        destination,
        features: { flexible_amount: true, static_template: true, allow_any_from_address: true },
      });
    });
  });

  describe("getCryptoOfframpDepositDetails", () => {
    const account = parse(Address, padHex("0x1", { size: 20 }));
    const deposit = parse(Address, padHex("0xde9", { size: 20 }));
    const tronAddress = "TXYZdestinationTRONAddress";

    it("throws not active customer when customer is not active", async () => {
      await expect(
        bridge.getCryptoOfframpDepositDetails("USDT", "TRON", tronAddress, account, {
          ...activeCustomer,
          status: "under_review",
        }),
      ).rejects.toThrow("not active customer");
    });

    it("throws not supported chain id for unsupported chain", async () => {
      chainMock.id = 1;

      await expect(
        bridge.getCryptoOfframpDepositDetails("USDT", "TRON", tronAddress, account, activeCustomer),
      ).rejects.toThrow("not supported chain id");
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: "bridge not supported chain id" }),
        expect.objectContaining({ level: "error" }),
      );
    });

    it("throws not supported when currency is not supported on the payment rail", async () => {
      await expect(
        bridge.getCryptoOfframpDepositDetails("USDC", "TRON", tronAddress, account, activeCustomer),
      ).rejects.toThrow(/^not supported$/);
    });

    it("creates a transfer to the TRON address and returns the Optimism deposit details", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        fetchResponse({
          id: "tr-tron-1",
          state: "awaiting_funds",
          on_behalf_of: activeCustomer.id,
          source: { payment_rail: "optimism", currency: "usdc" },
          destination: { payment_rail: "tron", currency: "usdt", to_address: tronAddress },
          source_deposit_instructions: { payment_rail: "optimism", currency: "usdc", to_address: deposit },
        }),
      );

      const result = await bridge.getCryptoOfframpDepositDetails("USDT", "TRON", tronAddress, account, activeCustomer);

      expect(result).toStrictEqual([
        { network: "OPTIMISM", displayName: "Optimism", address: deposit, fee: "0.0", estimatedProcessingTime: "300" },
      ]);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy.mock.calls[0]?.[0] as string).toContain("/transfers");
      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        on_behalf_of: activeCustomer.id,
        client_reference_id: account,
        source: { currency: "usdc", payment_rail: "optimism" },
        destination: { currency: "usdt", payment_rail: "tron", to_address: tronAddress },
        features: { flexible_amount: true, allow_any_from_address: true },
      });
    });

    it("creates a transfer from the requested source network", async () => {
      chainMock.id = 1;
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        fetchResponse({
          id: "tr-tron-1",
          state: "awaiting_funds",
          on_behalf_of: activeCustomer.id,
          source: { payment_rail: "base", currency: "usdc" },
          destination: { payment_rail: "tron", currency: "usdt", to_address: tronAddress },
          source_deposit_instructions: { payment_rail: "base", currency: "usdc", to_address: deposit },
        }),
      );

      const result = await bridge.getCryptoOfframpDepositDetails(
        "USDT",
        "TRON",
        tronAddress,
        account,
        activeCustomer,
        undefined,
        "BASE",
      );

      expect(result).toStrictEqual([
        { network: "BASE", displayName: "Base", address: deposit, fee: "0.0", estimatedProcessingTime: "300" },
      ]);
      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        on_behalf_of: activeCustomer.id,
        client_reference_id: account,
        source: { currency: "usdc", payment_rail: "base" },
        destination: { currency: "usdt", payment_rail: "tron", to_address: tronAddress },
        features: { flexible_amount: true, allow_any_from_address: true },
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws not supported for USDC on BASE from base", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(
        bridge.getCryptoOfframpDepositDetails("USDC", "BASE", deposit, account, activeCustomer, undefined, "BASE"),
      ).rejects.toThrow("not supported");
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws on a bad source deposit to_address", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        fetchResponse({
          id: "tr-tron-1",
          state: "awaiting_funds",
          on_behalf_of: activeCustomer.id,
          source: { payment_rail: "optimism", currency: "usdc" },
          destination: { payment_rail: "tron", currency: "usdt", to_address: tronAddress },
          source_deposit_instructions: { payment_rail: "optimism", currency: "usdc", to_address: "not-an-address" },
        }),
      );

      await expect(
        bridge.getCryptoOfframpDepositDetails("USDT", "TRON", tronAddress, account, activeCustomer),
      ).rejects.toThrow("bad address");
    });

    it.each([
      { name: "another network", instructions: { payment_rail: "base", currency: "usdc" } },
      { name: "another currency", instructions: { payment_rail: "optimism", currency: "usdt" } },
    ])("cancels the transfer and throws DEPOSIT_RAIL_MISMATCH when it deposits on $name", async ({ instructions }) => {
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          fetchResponse({
            id: "tr-tron-1",
            state: "awaiting_funds",
            on_behalf_of: activeCustomer.id,
            source: { payment_rail: "optimism", currency: "usdc" },
            destination: { payment_rail: "tron", currency: "usdt", to_address: tronAddress },
            source_deposit_instructions: { ...instructions, to_address: deposit },
          }),
        )
        .mockResolvedValueOnce(fetchResponse({}));
      vi.mocked(captureException).mockClear();

      await expect(
        bridge.getCryptoOfframpDepositDetails("USDT", "TRON", tronAddress, account, activeCustomer),
      ).rejects.toThrow("deposit rail mismatch");
      expect(fetch.mock.calls.map(([input, init]) => [input, init?.method])).toStrictEqual([
        [expect.stringMatching(/\/transfers$/), "POST"],
        [expect.stringMatching(/\/transfers\/tr-tron-1$/), "DELETE"],
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws deposit rail mismatch when the cancel fails", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          fetchResponse({
            id: "tr-tron-1",
            state: "awaiting_funds",
            on_behalf_of: activeCustomer.id,
            source: { payment_rail: "optimism", currency: "usdc" },
            destination: { payment_rail: "tron", currency: "usdt", to_address: tronAddress },
            source_deposit_instructions: { payment_rail: "base", currency: "usdc", to_address: deposit },
          }),
        )
        .mockResolvedValueOnce(fetchError(500, "cancel"));

      await expect(
        bridge.getCryptoOfframpDepositDetails("USDT", "TRON", tronAddress, account, activeCustomer),
      ).rejects.toThrow("deposit rail mismatch");
      expect(captureException).toHaveBeenLastCalledWith(
        expect.objectContaining({ name: "Bridge500", message: "cancel", service: "Bridge", status: 500 }),
        { level: "warning" },
      );
    });

    it("throws invalid deposit address when bridge rejects to_address", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        fetchError(
          400,
          '{"code":"invalid_parameters","message":"Please resubmit","source":{"location":"body","key":{"to_address":"blockchain address format not valid for tron"}}}',
        ),
      );

      await expect(
        bridge.getCryptoOfframpDepositDetails("USDT", "TRON", tronAddress, account, activeCustomer),
      ).rejects.toThrow("invalid deposit address");
    });

    it("rethrows other bridge errors when creating a transfer", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchError(500, "internal error"));

      await expect(
        bridge.getCryptoOfframpDepositDetails("USDT", "TRON", tronAddress, account, activeCustomer),
      ).rejects.toThrow("internal error");
    });

    it("creates a USDC transfer on BASE", async () => {
      const baseAddress = parse(Address, padHex("0xba5e", { size: 20 }));
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        fetchResponse({
          id: "tr-base-1",
          state: "awaiting_funds",
          on_behalf_of: activeCustomer.id,
          source: { payment_rail: "optimism", currency: "usdc" },
          destination: { payment_rail: "base", currency: "usdc", to_address: baseAddress },
          source_deposit_instructions: { payment_rail: "optimism", currency: "usdc", to_address: deposit },
        }),
      );

      const result = await bridge.getCryptoOfframpDepositDetails("USDC", "BASE", baseAddress, account, activeCustomer);

      expect(result).toStrictEqual([
        { network: "OPTIMISM", displayName: "Optimism", address: deposit, fee: "0.0", estimatedProcessingTime: "300" },
      ]);
      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        on_behalf_of: activeCustomer.id,
        client_reference_id: account,
        source: { currency: "usdc", payment_rail: "optimism" },
        destination: { currency: "usdc", payment_rail: "base", to_address: baseAddress },
        features: { flexible_amount: true, allow_any_from_address: true },
      });
    });

    it("creates a transfer from base and returns the base deposit details on base sepolia", async () => {
      chainMock.id = baseSepolia.id;
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        fetchResponse({
          id: "tr-tron-1",
          state: "awaiting_funds",
          on_behalf_of: activeCustomer.id,
          source: { payment_rail: "base", currency: "usdc" },
          destination: { payment_rail: "tron", currency: "usdt", to_address: tronAddress },
          source_deposit_instructions: { payment_rail: "base", currency: "usdc", to_address: deposit },
        }),
      );

      const result = await bridge.getCryptoOfframpDepositDetails("USDT", "TRON", tronAddress, account, activeCustomer);

      expect(result).toStrictEqual([
        { network: "BASE", displayName: "Base", address: deposit, fee: "0.0", estimatedProcessingTime: "300" },
      ]);
      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        on_behalf_of: activeCustomer.id,
        client_reference_id: account,
        source: { currency: "usdc", payment_rail: "base" },
        destination: { currency: "usdt", payment_rail: "tron", to_address: tronAddress },
        features: { flexible_amount: true, allow_any_from_address: true },
      });
    });

    it("throws not supported for USDC on BASE on base sepolia", async () => {
      chainMock.id = baseSepolia.id;
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(
        bridge.getCryptoOfframpDepositDetails("USDC", "BASE", deposit, account, activeCustomer),
      ).rejects.toThrow(/^not supported$/);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("creates a USDC transfer on SOLANA", async () => {
      const solanaAddress = "SoLAnAdestinationAddress11111111111111111111";
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        fetchResponse({
          id: "tr-sol-1",
          state: "awaiting_funds",
          on_behalf_of: activeCustomer.id,
          source: { payment_rail: "optimism", currency: "usdc" },
          destination: { payment_rail: "solana", currency: "usdc", to_address: solanaAddress },
          source_deposit_instructions: { payment_rail: "optimism", currency: "usdc", to_address: deposit },
        }),
      );

      await bridge.getCryptoOfframpDepositDetails("USDC", "SOLANA", solanaAddress, account, activeCustomer);

      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        on_behalf_of: activeCustomer.id,
        client_reference_id: account,
        source: { currency: "usdc", payment_rail: "optimism" },
        destination: { currency: "usdc", payment_rail: "solana", to_address: solanaAddress },
        features: { flexible_amount: true, allow_any_from_address: true },
      });
    });

    it("creates a USDC transfer on STELLAR forwarding the memo as blockchain_memo", async () => {
      const stellarAddress = "GABCDEFGHIJKLMNOPQRSTUVWXYZSTELLARDESTINATION";
      const memo = "12345";
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        fetchResponse({
          id: "tr-stellar-1",
          state: "awaiting_funds",
          on_behalf_of: activeCustomer.id,
          source: { payment_rail: "optimism", currency: "usdc" },
          destination: { payment_rail: "stellar", currency: "usdc", to_address: stellarAddress },
          source_deposit_instructions: { payment_rail: "optimism", currency: "usdc", to_address: deposit },
        }),
      );

      await bridge.getCryptoOfframpDepositDetails("USDC", "STELLAR", stellarAddress, account, activeCustomer, memo);

      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        on_behalf_of: activeCustomer.id,
        client_reference_id: account,
        source: { currency: "usdc", payment_rail: "optimism" },
        destination: { currency: "usdc", payment_rail: "stellar", to_address: stellarAddress, blockchain_memo: memo },
        features: { flexible_amount: true, allow_any_from_address: true },
      });
    });
  });

  describe("createExternalAccount", () => {
    const usdAddress = { streetLine1: "123 Main St", city: "Anytown", state: "CA", country: "USA" };
    const nonUsAddress = {
      streetLine1: "221B Baker St",
      streetLine2: "Flat 2",
      city: "London",
      state: "ENG",
      postalCode: "NW16XE",
      country: "GBR",
    };
    const expectedNonUsAddress = {
      street_line_1: "221B Baker St",
      street_line_2: "Flat 2",
      city: "London",
      state: "ENG",
      postal_code: "NW16XE",
      country: "GBR",
    };

    it("rejects USD input without state at the schema level", () => {
      const result = safeParse(ExternalAccountInput, {
        currency: "USD",
        accountOwnerName: "John Doe",
        accountNumber: "1210002481111",
        routingNumber: "121000248",
        address: { streetLine1: usdAddress.streetLine1, city: usdAddress.city, country: usdAddress.country },
      });
      expect(result.success).toBe(false);
      expect(result.issues?.some((issue) => issue.path?.at(-1)?.key === "state")).toBe(true);
    });

    it("accepts non-USD input without state at the schema level", () => {
      const result = safeParse(ExternalAccountInput, {
        currency: "EUR",
        accountOwnerName: "Jane Doe",
        accountOwnerType: "individual",
        firstName: "Jane",
        lastName: "Doe",
        accountNumber: "DE89370400440532013000",
        country: "DEU",
      });
      expect(result.success).toBe(true);
    });

    it("accepts legacy USD input without rail or reference", () => {
      const result = safeParse(ExternalAccountInput, {
        currency: "USD",
        accountOwnerName: "John Doe",
        accountNumber: "1210002481111",
        routingNumber: "121000248",
        address: usdAddress,
      });
      expect(result.success).toBe(true);
    });

    it("accepts USD wire input with a reference", () => {
      const result = safeParse(ExternalAccountInput, {
        currency: "USD",
        rail: "wire",
        accountOwnerName: "John Doe",
        accountNumber: "1210002481111",
        routingNumber: "121000248",
        address: usdAddress,
        reference: "invoice 4021",
      });
      expect(result.success).toBe(true);
    });

    it("rejects a wire message with a line over 35 characters", () => {
      const result = safeParse(ExternalAccountInput, {
        currency: "USD",
        rail: "wire",
        accountOwnerName: "John Doe",
        accountNumber: "1210002481111",
        routingNumber: "121000248",
        address: usdAddress,
        reference: "this single wire line is way too long to pass",
      });
      expect(result.success).toBe(false);
    });

    it("accepts a wire message spread over four lines", () => {
      const result = safeParse(ExternalAccountInput, {
        currency: "USD",
        rail: "wire",
        accountOwnerName: "John Doe",
        accountNumber: "1210002481111",
        routingNumber: "121000248",
        address: usdAddress,
        reference: "line one\nline two\nline three\nline four",
      });
      expect(result.success).toBe(true);
    });

    it("rejects a wire message with more than four lines", () => {
      const result = safeParse(ExternalAccountInput, {
        currency: "USD",
        rail: "wire",
        accountOwnerName: "John Doe",
        accountNumber: "1210002481111",
        routingNumber: "121000248",
        address: usdAddress,
        reference: "line one\nline two\nline three\nline four\nline five",
      });
      expect(result.success).toBe(false);
    });

    it("accepts USD ach input with a short reference", () => {
      const result = safeParse(ExternalAccountInput, {
        currency: "USD",
        accountOwnerName: "John Doe",
        accountNumber: "1210002481111",
        routingNumber: "121000248",
        address: usdAddress,
        reference: "rent 04",
      });
      expect(result.success).toBe(true);
    });

    it("rejects a USD ach reference longer than 10 characters", () => {
      const result = safeParse(ExternalAccountInput, {
        currency: "USD",
        accountOwnerName: "John Doe",
        accountNumber: "1210002481111",
        routingNumber: "121000248",
        address: usdAddress,
        reference: "way too long reference",
      });
      expect(result.success).toBe(false);
    });

    it("accepts a non-USD reference", () => {
      const result = safeParse(ExternalAccountInput, {
        currency: "GBP",
        accountOwnerName: "Jane Doe",
        accountNumber: "12345678",
        sortCode: "123456",
        reference: "fp memo 4021",
      });
      expect(result.success).toBe(true);
    });

    it("rejects a faster payments reference longer than 18 characters", () => {
      const result = safeParse(ExternalAccountInput, {
        currency: "GBP",
        accountOwnerName: "Jane Doe",
        accountNumber: "12345678",
        sortCode: "123456",
        reference: "this reference is definitely too long",
      });
      expect(result.success).toBe(false);
    });

    it("rejects a sepa reference shorter than 6 characters", () => {
      const result = safeParse(ExternalAccountInput, {
        currency: "EUR",
        accountOwnerName: "Jane Doe",
        accountOwnerType: "individual",
        firstName: "Jane",
        lastName: "Doe",
        accountNumber: "DE89370400440532013000",
        country: "DEU",
        reference: "abc",
      });
      expect(result.success).toBe(false);
    });

    it("accepts a pix reference longer than 18 characters", () => {
      const result = safeParse(ExternalAccountInput, {
        currency: "BRL",
        accountOwnerName: "John Doe",
        account: { pixKey: "john@example.com" },
        reference: "payment for july rent invoice 4021",
      });
      expect(result.success).toBe(true);
    });

    it("accepts a spei reference longer than 18 characters", () => {
      const result = safeParse(ExternalAccountInput, {
        currency: "MXN",
        accountOwnerName: "John Doe",
        clabe: "012345678901234567",
        reference: "monthly rent payment 07",
      });
      expect(result.success).toBe(true);
    });

    it("throws not approved when the customer lacks the required endorsement", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      await expect(
        bridge.createExternalAccount(activeCustomer, {
          currency: "USD",
          accountOwnerName: "John Doe",
          accountNumber: "1210002481111",
          routingNumber: "121000248",
          address: usdAddress,
        }),
      ).rejects.toThrow("not approved");
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("throws invalid bank name when bridge cannot determine the bank name", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        fetchError(
          400,
          '{"code":"invalid_parameters","message":"Please resubmit the following parameters that are either missing or invalid","source":{"location":"body","key":{"bank_name":"must be provided for this routing number as we are unable to determine the name automatically"}}}',
        ),
      );

      await expect(
        bridge.createExternalAccount(activeCustomerWithBaseEndorsement, {
          currency: "USD",
          accountOwnerName: "John Doe",
          accountNumber: "1210002481111",
          routingNumber: "121000248",
          address: usdAddress,
        }),
      ).rejects.toThrow("invalid bank name");
    });

    it("throws postal code required when bridge requires the postal code", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        fetchError(
          400,
          '{"code":"invalid_parameters","message":"Please resubmit the following parameters that are either missing or invalid","source":{"location":"body","key":{"address.postal_code":"is required"}}}',
        ),
      );

      await expect(
        bridge.createExternalAccount(activeCustomerWithBaseEndorsement, {
          currency: "USD",
          accountOwnerName: "John Doe",
          accountNumber: "1210002481111",
          routingNumber: "121000248",
          address: usdAddress,
        }),
      ).rejects.toThrow("postal code required");
    });

    it("throws external account already exists when the account is a duplicate", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        fetchError(
          400,
          '{"id":"f9d1715c-0196-4fe2-84a7-385568b86d0c","code":"duplicate_external_account","message":"An external account with the same information has already been added for this customer"}',
        ),
      );

      await expect(
        bridge.createExternalAccount(activeCustomerWithBaseEndorsement, {
          currency: "USD",
          accountOwnerName: "John Doe",
          accountNumber: "1210002481111",
          routingNumber: "121000248",
          address: usdAddress,
        }),
      ).rejects.toThrow("external account already exists");
    });

    it("rethrows other invalid_parameters errors", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        fetchError(
          400,
          '{"code":"invalid_parameters","message":"Please resubmit","source":{"location":"body","key":{"account.routing_number":"is not valid"}}}',
        ),
      );

      await expect(
        bridge.createExternalAccount(activeCustomerWithBaseEndorsement, {
          currency: "USD",
          accountOwnerName: "John Doe",
          accountNumber: "1210002481111",
          routingNumber: "121000248",
          address: usdAddress,
        }),
      ).rejects.toThrow("Please resubmit");
    });

    it("posts a US bank account to bridge and returns the ExternalAccount shape", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")));

      const result = await bridge.createExternalAccount(activeCustomerWithBaseEndorsement, {
        currency: "USD",
        accountOwnerName: "John Doe",
        accountNumber: "1210002481111",
        routingNumber: "121000248",
        checkingOrSavings: "checking",
        bankName: "Test Bank",
        address: usdAddress,
      });

      expect(result).toStrictEqual({
        addressValid: true,
        bankName: "Test Bank",
        currency: "USD",
        id: "ext-acc-1",
        ownerName: "John Doe",
      });
      expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("/customers/cust-123/external_accounts"),
        expect.objectContaining({ method: "POST" }),
      );
      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        account_type: "us",
        currency: "usd",
        account_owner_name: "John Doe",
        bank_name: "Test Bank",
        account: { account_number: "1210002481111", routing_number: "121000248", checking_or_savings: "checking" },
        address: { city: "Anytown", country: "USA", state: "CA", street_line_1: "123 Main St" },
      });
    });

    it("returns bankName and ownerName from the bridge response, not the request input", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        fetchResponse({
          ...externalAccountResponse("usd"),
          account_owner_name: "JOHN DOE",
          bank_name: "Test Bank Normalized",
        }),
      );

      const result = await bridge.createExternalAccount(activeCustomerWithBaseEndorsement, {
        currency: "USD",
        accountOwnerName: "  John Doe  ",
        accountNumber: "1210002481111",
        routingNumber: "121000248",
        bankName: "test bank",
        address: usdAddress,
      });

      expect(result).toStrictEqual({
        addressValid: true,
        bankName: "Test Bank Normalized",
        currency: "USD",
        id: "ext-acc-1",
        ownerName: "JOHN DOE",
      });
    });

    it("posts an EUR IBAN account for an individual", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("eur")));

      await bridge.createExternalAccount(activeCustomerWithSepaEndorsement, {
        currency: "EUR",
        accountOwnerName: "Jane Doe",
        accountOwnerType: "individual",
        firstName: "Jane",
        lastName: "Doe",
        accountNumber: "DE89370400440532013000",
        country: "DEU",
      });

      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        account_type: "iban",
        currency: "eur",
        account_owner_name: "Jane Doe",
        account_owner_type: "individual",
        first_name: "Jane",
        last_name: "Doe",
        iban: { account_number: "DE89370400440532013000", country: "DEU" },
      });
    });

    it("forwards address on an EUR IBAN account for an individual", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("eur")));

      await bridge.createExternalAccount(activeCustomerWithSepaEndorsement, {
        currency: "EUR",
        accountOwnerName: "Jane Doe",
        accountOwnerType: "individual",
        firstName: "Jane",
        lastName: "Doe",
        accountNumber: "DE89370400440532013000",
        country: "DEU",
        address: nonUsAddress,
      });

      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        account_type: "iban",
        address: expectedNonUsAddress,
        currency: "eur",
        account_owner_name: "Jane Doe",
        account_owner_type: "individual",
        first_name: "Jane",
        last_name: "Doe",
        iban: { account_number: "DE89370400440532013000", country: "DEU" },
      });
    });

    it("posts an EUR IBAN account for a business", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("eur")));

      await bridge.createExternalAccount(activeCustomerWithSepaEndorsement, {
        currency: "EUR",
        accountOwnerName: "Acme GmbH",
        accountOwnerType: "business",
        businessName: "Acme GmbH",
        accountNumber: "DE89370400440532013000",
        country: "DEU",
      });

      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        account_type: "iban",
        currency: "eur",
        account_owner_name: "Acme GmbH",
        account_owner_type: "business",
        business_name: "Acme GmbH",
        iban: { account_number: "DE89370400440532013000", country: "DEU" },
      });
    });

    it("forwards address on an EUR IBAN account for a business", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("eur")));

      await bridge.createExternalAccount(activeCustomerWithSepaEndorsement, {
        currency: "EUR",
        accountOwnerName: "Acme GmbH",
        accountOwnerType: "business",
        businessName: "Acme GmbH",
        accountNumber: "DE89370400440532013000",
        country: "DEU",
        address: nonUsAddress,
      });

      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        account_type: "iban",
        address: expectedNonUsAddress,
        currency: "eur",
        account_owner_name: "Acme GmbH",
        account_owner_type: "business",
        business_name: "Acme GmbH",
        iban: { account_number: "DE89370400440532013000", country: "DEU" },
      });
    });

    it("forwards the IBAN bic when provided", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("eur")));

      await bridge.createExternalAccount(activeCustomerWithSepaEndorsement, {
        currency: "EUR",
        accountOwnerName: "Jane Doe",
        accountOwnerType: "individual",
        firstName: "Jane",
        lastName: "Doe",
        accountNumber: "DE89370400440532013000",
        bic: "COBADEFFXXX",
        country: "DEU",
      });

      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual(
        expect.objectContaining({
          iban: { account_number: "DE89370400440532013000", bic: "COBADEFFXXX", country: "DEU" },
        }),
      );
    });

    it("posts an MXN CLABE account", async () => {
      const customer = { ...activeCustomer, endorsements: [endorsement("spei", "approved")] };
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("mxn")));

      await bridge.createExternalAccount(customer, {
        currency: "MXN",
        accountOwnerName: "Juan Perez",
        clabe: "646180171800000178",
      });

      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        account_type: "clabe",
        currency: "mxn",
        account_owner_name: "Juan Perez",
        clabe: { account_number: "646180171800000178" },
      });
    });

    it("forwards address on an MXN CLABE account", async () => {
      const customer = { ...activeCustomer, endorsements: [endorsement("spei", "approved")] };
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("mxn")));

      await bridge.createExternalAccount(customer, {
        currency: "MXN",
        accountOwnerName: "Juan Perez",
        clabe: "646180171800000178",
        address: nonUsAddress,
      });

      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        account_type: "clabe",
        address: expectedNonUsAddress,
        currency: "mxn",
        account_owner_name: "Juan Perez",
        clabe: { account_number: "646180171800000178" },
      });
    });

    it("posts a BRL Pix key account for a customer holding only pix_offramp", async () => {
      const customer = { ...activeCustomer, endorsements: [endorsement("pix_offramp", "approved")] };
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("brl")));

      await bridge.createExternalAccount(customer, {
        currency: "BRL",
        accountOwnerName: "Joao Silva",
        account: { pixKey: "12345678901", documentNumber: "12345678901" },
      });

      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toMatchObject({ currency: "brl" });
    });

    it("rejects a BRL Pix key account for a customer holding only pix_onramp", async () => {
      const customer = { ...activeCustomer, endorsements: [endorsement("pix_onramp", "approved")] };

      await expect(
        bridge.createExternalAccount(customer, {
          currency: "BRL",
          accountOwnerName: "Joao Silva",
          account: { pixKey: "12345678901", documentNumber: "12345678901" },
        }),
      ).rejects.toThrow("not approved");
    });

    it("posts a BRL Pix key account", async () => {
      const customer = { ...activeCustomer, endorsements: [endorsement("pix", "approved")] };
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("brl")));

      await bridge.createExternalAccount(customer, {
        currency: "BRL",
        accountOwnerName: "Joao Silva",
        account: { pixKey: "12345678901", documentNumber: "12345678901" },
      });

      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        account_type: "pix",
        currency: "brl",
        account_owner_name: "Joao Silva",
        pix_key: { pix_key: "12345678901", document_number: "12345678901" },
      });
    });

    it("forwards address on a BRL Pix key account", async () => {
      const customer = { ...activeCustomer, endorsements: [endorsement("pix", "approved")] };
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("brl")));

      await bridge.createExternalAccount(customer, {
        currency: "BRL",
        accountOwnerName: "Joao Silva",
        account: { pixKey: "12345678901", documentNumber: "12345678901" },
        address: nonUsAddress,
      });

      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        account_type: "pix",
        address: expectedNonUsAddress,
        currency: "brl",
        account_owner_name: "Joao Silva",
        pix_key: { pix_key: "12345678901", document_number: "12345678901" },
      });
    });

    it("posts a BRL Pix BR Code account", async () => {
      const customer = { ...activeCustomer, endorsements: [endorsement("pix", "approved")] };
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("brl")));

      await bridge.createExternalAccount(customer, {
        currency: "BRL",
        accountOwnerName: "Joao Silva",
        account: { brCode: "00020126580014br.gov.bcb.pix", documentNumber: "12345678901" },
      });

      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        account_type: "pix",
        currency: "brl",
        account_owner_name: "Joao Silva",
        br_code: { br_code: "00020126580014br.gov.bcb.pix", document_number: "12345678901" },
      });
    });

    it("forwards address on a BRL Pix BR Code account", async () => {
      const customer = { ...activeCustomer, endorsements: [endorsement("pix", "approved")] };
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("brl")));

      await bridge.createExternalAccount(customer, {
        currency: "BRL",
        accountOwnerName: "Joao Silva",
        account: { brCode: "00020126580014br.gov.bcb.pix", documentNumber: "12345678901" },
        address: nonUsAddress,
      });

      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        account_type: "pix",
        address: expectedNonUsAddress,
        currency: "brl",
        account_owner_name: "Joao Silva",
        br_code: { br_code: "00020126580014br.gov.bcb.pix", document_number: "12345678901" },
      });
    });

    it("returns the validated owner and bank of a BRL Pix account", async () => {
      const customer = { ...activeCustomer, endorsements: [endorsement("pix", "approved")] };
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        fetchResponse({
          ...externalAccountResponse("brl"),
          account_validation: { validated_account_owner_name: "Joao Silva", validated_bank_name: "Banco Silva" },
        }),
      );

      const result = await bridge.createExternalAccount(customer, {
        currency: "BRL",
        accountOwnerName: "Maria Silva",
        account: { pixKey: "12345678901" },
      });

      expect(result).toStrictEqual({
        addressValid: undefined,
        bankName: "Test Bank",
        currency: "BRL",
        id: "ext-acc-1",
        ownerName: "John Doe",
        verifiedBank: "Banco Silva",
        verifiedName: "Joao Silva",
      });
    });

    it("posts a GBP Faster Payments account for an individual", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("gbp")));

      await bridge.createExternalAccount(activeCustomerWithFasterPaymentsEndorsement, {
        currency: "GBP",
        accountOwnerName: "Holly Smith",
        accountOwnerType: "individual",
        firstName: "Holly",
        lastName: "Smith",
        accountNumber: "12345678",
        sortCode: "123456",
      });

      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        account_type: "gb",
        currency: "gbp",
        account_owner_name: "Holly Smith",
        account_owner_type: "individual",
        first_name: "Holly",
        last_name: "Smith",
        account: { account_number: "12345678", sort_code: "123456" },
      });
    });

    it("forwards address on a GBP Faster Payments account for an individual", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("gbp")));

      await bridge.createExternalAccount(activeCustomerWithFasterPaymentsEndorsement, {
        currency: "GBP",
        accountOwnerName: "Holly Smith",
        accountOwnerType: "individual",
        firstName: "Holly",
        lastName: "Smith",
        accountNumber: "12345678",
        sortCode: "123456",
        address: nonUsAddress,
      });

      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        account_type: "gb",
        address: expectedNonUsAddress,
        currency: "gbp",
        account_owner_name: "Holly Smith",
        account_owner_type: "individual",
        first_name: "Holly",
        last_name: "Smith",
        account: { account_number: "12345678", sort_code: "123456" },
      });
    });

    it("posts a GBP Faster Payments account for a business", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("gbp")));

      await bridge.createExternalAccount(activeCustomerWithFasterPaymentsEndorsement, {
        currency: "GBP",
        accountOwnerName: "Acme Ltd",
        accountOwnerType: "business",
        businessName: "Acme Ltd",
        accountNumber: "12345678",
        sortCode: "123456",
      });

      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        account_type: "gb",
        currency: "gbp",
        account_owner_name: "Acme Ltd",
        account_owner_type: "business",
        business_name: "Acme Ltd",
        account: { account_number: "12345678", sort_code: "123456" },
      });
    });

    it("forwards address on a GBP Faster Payments account for a business", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("gbp")));

      await bridge.createExternalAccount(activeCustomerWithFasterPaymentsEndorsement, {
        currency: "GBP",
        accountOwnerName: "Acme Ltd",
        accountOwnerType: "business",
        businessName: "Acme Ltd",
        accountNumber: "12345678",
        sortCode: "123456",
        address: nonUsAddress,
      });

      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        account_type: "gb",
        address: expectedNonUsAddress,
        currency: "gbp",
        account_owner_name: "Acme Ltd",
        account_owner_type: "business",
        business_name: "Acme Ltd",
        account: { account_number: "12345678", sort_code: "123456" },
      });
    });

    it("posts a GBP Faster Payments account without an owner type", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("gbp")));

      await bridge.createExternalAccount(activeCustomerWithFasterPaymentsEndorsement, {
        currency: "GBP",
        accountOwnerName: "Holly Smith",
        accountNumber: "12345678",
        sortCode: "123456",
      });

      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        account_type: "gb",
        currency: "gbp",
        account_owner_name: "Holly Smith",
        account: { account_number: "12345678", sort_code: "123456" },
      });
    });

    it("forwards address on a GBP Faster Payments account without an owner type", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("gbp")));

      await bridge.createExternalAccount(activeCustomerWithFasterPaymentsEndorsement, {
        currency: "GBP",
        accountOwnerName: "Holly Smith",
        accountNumber: "12345678",
        sortCode: "123456",
        address: nonUsAddress,
      });

      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        account_type: "gb",
        address: expectedNonUsAddress,
        currency: "gbp",
        account_owner_name: "Holly Smith",
        account: { account_number: "12345678", sort_code: "123456" },
      });
    });
  });

  describe("updateExternalAccount", () => {
    const address = { streetLine1: "10 Downing St", city: "London", state: "ENG", country: "GBR", postalCode: "SW1A" };

    it("sends a PUT with address and account and returns the ExternalAccount shape", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")));

      const result = await bridge.updateExternalAccount(activeCustomer, "ext-acc-1", {
        currency: "USD",
        address,
        account: { routingNumber: "121000248", checkingOrSavings: "savings" },
      });

      expect(result).toStrictEqual({
        addressValid: true,
        bankName: "Test Bank",
        currency: "USD",
        id: "ext-acc-1",
        ownerName: "John Doe",
      });
      expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("/customers/cust-123/external_accounts/ext-acc-1"),
        expect.objectContaining({ method: "PUT" }),
      );
      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        address: {
          street_line_1: "10 Downing St",
          city: "London",
          state: "ENG",
          country: "GBR",
          postal_code: "SW1A",
        },
        account: { routing_number: "121000248", checking_or_savings: "savings" },
      });
    });

    it("returns the validated bank and drops an empty owner on update", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        fetchResponse({
          ...externalAccountResponse("brl"),
          account_validation: { validated_account_owner_name: "", validated_bank_name: "Banco Silva" },
        }),
      );

      const result = await bridge.updateExternalAccount(activeCustomer, "ext-acc-1", { currency: "BRL", address });

      expect(result).toStrictEqual({
        addressValid: undefined,
        bankName: "Test Bank",
        currency: "BRL",
        id: "ext-acc-1",
        ownerName: "John Doe",
        verifiedBank: "Banco Silva",
      });
    });

    it("omits address when not provided", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")));

      await bridge.updateExternalAccount(activeCustomer, "ext-acc-1", {
        currency: "USD",
        account: { routingNumber: "121000248" },
      });

      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        account: { routing_number: "121000248" },
      });
    });

    it("omits account when not provided", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")));

      await bridge.updateExternalAccount(activeCustomer, "ext-acc-1", { currency: "USD", address });

      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        address: {
          street_line_1: "10 Downing St",
          city: "London",
          state: "ENG",
          country: "GBR",
          postal_code: "SW1A",
        },
      });
    });

    it("maps a missing beneficiary_address_valid for non-us accounts", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("eur")));

      const result = await bridge.updateExternalAccount(activeCustomer, "ext-acc-1", { currency: "EUR", address });

      expect(result).toStrictEqual({
        addressValid: undefined,
        bankName: "Test Bank",
        currency: "EUR",
        id: "ext-acc-1",
        ownerName: "John Doe",
      });
      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        address: {
          street_line_1: "10 Downing St",
          city: "London",
          state: "ENG",
          country: "GBR",
          postal_code: "SW1A",
        },
      });
    });

    it("rejects empty update payloads at the schema level", () => {
      const result = safeParse(UpdateExternalAccountInput, { currency: "USD" });
      expect(result.success).toBe(false);
      expect(result.issues?.[0]?.message).toBe("address or account is required");
    });

    it("rejects account-only updates with no fields at the schema level", () => {
      const result = safeParse(UpdateExternalAccountInput, { currency: "USD", account: {} });
      expect(result.success).toBe(false);
      expect(result.issues?.[0]?.message).toBe("account requires at least one field");
    });

    it("rejects non-us updates without address at the schema level", () => {
      const result = safeParse(UpdateExternalAccountInput, {
        currency: "EUR",
        account: { routingNumber: "121000248" },
      });
      expect(result.success).toBe(false);
      expect(result.issues?.some((issue) => issue.path?.at(-1)?.key === "address")).toBe(true);
    });

    it("drops account for non-us updates at the schema level", () => {
      const result = safeParse(UpdateExternalAccountInput, {
        currency: "EUR",
        address,
        account: { routingNumber: "121000248" },
      });
      expect(result.success).toBe(true);
      expect(result.output).toStrictEqual({ currency: "EUR", address });
    });

    it("normalizes bridge 404 into external account not found", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchError(404, "not_found"));

      await expect(
        bridge.updateExternalAccount(activeCustomer, "ext-acc-missing", { currency: "GBP", address }),
      ).rejects.toThrow("external account not found");
    });

    it("propagates non-404 bridge errors", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(fetchError(500, "internal error"));

      await expect(
        bridge.updateExternalAccount(activeCustomer, "ext-acc-1", { currency: "GBP", address }),
      ).rejects.toThrow("internal error");
    });
  });

  describe("listExternalAccounts", () => {
    const deposit = parse(Address, padHex("0xde9", { size: 20 }));

    it("returns mapped fiat accounts on a single page", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse({ count: 1, data: [externalAccountResponse("usd")] }))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: deposit })],
          }),
        );

      const result = await bridge.listExternalAccounts("cust-123");

      expect(result).toStrictEqual([
        { addressValid: true, bankName: "Test Bank", currency: "USD", id: "ext-acc-1", ownerName: "John Doe" },
      ]);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(fetchSpy).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining("/customers/cust-123/external_accounts?limit=20"),
        expect.objectContaining({ method: "GET" }),
      );
      expect(fetchSpy).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining("/customers/cust-123/transfers/static_templates?limit=100"),
        expect.objectContaining({ method: "GET" }),
      );
    });

    it("maps null bank_name and beneficiary_address_valid to undefined", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [{ ...externalAccountResponse("eur"), bank_name: null, beneficiary_address_valid: null }],
          }),
        )
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [staticTemplate({ externalAccountId: "ext-acc-1", currency: "eur", toAddress: deposit })],
          }),
        );

      const result = await bridge.listExternalAccounts("cust-123");

      expect(result).toStrictEqual([
        { addressValid: undefined, bankName: undefined, currency: "EUR", id: "ext-acc-1", ownerName: "John Doe" },
      ]);
    });

    it("maps the pix account validation", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          fetchResponse({
            count: 3,
            data: [
              {
                ...externalAccountResponse("brl"),
                account_validation: { validated_account_owner_name: "Joao Silva", validated_bank_name: null },
              },
              { ...externalAccountResponse("brl"), id: "ext-acc-2", account_validation: null },
              {
                ...externalAccountResponse("brl"),
                id: "ext-acc-3",
                br_code: { account_preview: "0002", document_number_last4: "8901" },
                account_validation: { validated_account_owner_name: "Joao Silva", validated_bank_name: "Banco Silva" },
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          fetchResponse({
            count: 3,
            data: [
              staticTemplate({ externalAccountId: "ext-acc-1", currency: "brl", toAddress: deposit }),
              staticTemplate({ externalAccountId: "ext-acc-2", currency: "brl", toAddress: deposit }),
              staticTemplate({ externalAccountId: "ext-acc-3", currency: "brl", toAddress: deposit }),
            ],
          }),
        );

      const result = await bridge.listExternalAccounts("cust-123");

      expect(result).toStrictEqual([
        {
          addressValid: undefined,
          bankName: "Test Bank",
          currency: "BRL",
          id: "ext-acc-1",
          ownerName: "John Doe",
          verifiedName: "Joao Silva",
        },
        { addressValid: undefined, bankName: "Test Bank", currency: "BRL", id: "ext-acc-2", ownerName: "John Doe" },
        { addressValid: undefined, bankName: "Test Bank", currency: "BRL", id: "ext-acc-3", ownerName: "John Doe" },
      ]);
    });

    it("filters out non-fiat currencies", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          fetchResponse({ count: 2, data: [externalAccountResponse("usd"), externalAccountResponse("usdc")] }),
        )
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: deposit })],
          }),
        );

      const result = await bridge.listExternalAccounts("cust-123");

      expect(result).toStrictEqual([
        { addressValid: true, bankName: "Test Bank", currency: "USD", id: "ext-acc-1", ownerName: "John Doe" },
      ]);
    });

    it("filters out inactive accounts", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          fetchResponse({
            count: 2,
            data: [
              { ...externalAccountResponse("usd"), id: "ext-acc-active" },
              { ...externalAccountResponse("eur"), id: "ext-acc-inactive", active: false },
            ],
          }),
        )
        .mockResolvedValueOnce(
          fetchResponse({
            count: 2,
            data: [
              staticTemplate({ externalAccountId: "ext-acc-active", currency: "usd", toAddress: deposit }),
              staticTemplate({ externalAccountId: "ext-acc-inactive", currency: "eur", toAddress: deposit }),
            ],
          }),
        );

      const result = await bridge.listExternalAccounts("cust-123");

      expect(result).toStrictEqual([
        { addressValid: true, bankName: "Test Bank", currency: "USD", id: "ext-acc-active", ownerName: "John Doe" },
      ]);
    });

    it("filters out accounts without a usdc static template on a supported network", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          fetchResponse({
            count: 6,
            data: [
              { ...externalAccountResponse("usd"), id: "ext-acc-ready" },
              { ...externalAccountResponse("usd"), id: "ext-acc-base" },
              { ...externalAccountResponse("usd"), id: "ext-acc-canceled" },
              { ...externalAccountResponse("usd"), id: "ext-acc-usdt" },
              { ...externalAccountResponse("usd"), id: "ext-acc-ethereum" },
              { ...externalAccountResponse("usd"), id: "ext-acc-bare" },
            ],
          }),
        )
        .mockResolvedValueOnce(
          fetchResponse({
            count: 5,
            data: [
              staticTemplate({ externalAccountId: "ext-acc-ready", currency: "usd", toAddress: deposit }),
              staticTemplate({
                externalAccountId: "ext-acc-base",
                currency: "usd",
                toAddress: deposit,
                sourcePaymentRail: "base",
              }),
              {
                ...staticTemplate({ externalAccountId: "ext-acc-canceled", currency: "usd", toAddress: deposit }),
                state: "canceled",
              },
              {
                ...staticTemplate({ externalAccountId: "ext-acc-usdt", currency: "usd", toAddress: deposit }),
                source: { payment_rail: "optimism", currency: "usdt" },
              },
              {
                ...staticTemplate({ externalAccountId: "ext-acc-ethereum", currency: "usd", toAddress: deposit }),
                source: { payment_rail: "ethereum", currency: "usdc" },
              },
            ],
          }),
        );

      const result = await bridge.listExternalAccounts("cust-123");

      expect(result).toStrictEqual([
        { addressValid: true, bankName: "Test Bank", currency: "USD", id: "ext-acc-ready", ownerName: "John Doe" },
        { addressValid: true, bankName: "Test Bank", currency: "USD", id: "ext-acc-base", ownerName: "John Doe" },
        { addressValid: true, bankName: "Test Bank", currency: "USD", id: "ext-acc-canceled", ownerName: "John Doe" },
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("lists accounts with a static template on any network", async () => {
      chainMock.id = baseSepolia.id;
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          fetchResponse({
            count: 2,
            data: [
              { ...externalAccountResponse("usd"), id: "ext-acc-base" },
              { ...externalAccountResponse("usd"), id: "ext-acc-optimism" },
            ],
          }),
        )
        .mockResolvedValueOnce(
          fetchResponse({
            count: 2,
            data: [
              staticTemplate({
                externalAccountId: "ext-acc-base",
                currency: "usd",
                toAddress: deposit,
                sourcePaymentRail: "base",
              }),
              staticTemplate({ externalAccountId: "ext-acc-optimism", currency: "usd", toAddress: deposit }),
            ],
          }),
        );

      const result = await bridge.listExternalAccounts("cust-123");

      expect(result).toStrictEqual([
        { addressValid: true, bankName: "Test Bank", currency: "USD", id: "ext-acc-base", ownerName: "John Doe" },
        { addressValid: true, bankName: "Test Bank", currency: "USD", id: "ext-acc-optimism", ownerName: "John Doe" },
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("paginates and reports pagination via captureException", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          fetchResponse({ count: 2, data: [{ ...externalAccountResponse("usd"), id: "ext-acc-1" }] }),
        )
        .mockResolvedValueOnce(
          fetchResponse({
            count: 2,
            data: [
              staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: deposit }),
              staticTemplate({ externalAccountId: "ext-acc-2", currency: "eur", toAddress: deposit }),
            ],
          }),
        )
        .mockResolvedValueOnce(
          fetchResponse({ count: 2, data: [{ ...externalAccountResponse("eur"), id: "ext-acc-2" }] }),
        );

      const result = await bridge.listExternalAccounts("cust-123");

      expect(result).toHaveLength(2);
      expect(result.map((account) => account.id)).toStrictEqual(["ext-acc-1", "ext-acc-2"]);
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(fetchSpy.mock.calls[2]?.[0] as string).toContain("external_accounts?limit=20&starting_after=ext-acc-1");
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: "bridge external accounts pagination" }),
        { level: "warning", contexts: { bridge: { customerId: "cust-123", count: 2 } } },
      );
    });

    it("stops paginating when a subsequent page returns empty data", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          fetchResponse({ count: 5, data: [{ ...externalAccountResponse("usd"), id: "ext-acc-1" }] }),
        )
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: deposit })],
          }),
        )
        .mockResolvedValueOnce(fetchResponse({ count: 5, data: [] }));

      const result = await bridge.listExternalAccounts("cust-123");

      expect(result.map((account) => account.id)).toStrictEqual(["ext-acc-1"]);
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: "bridge external accounts empty page" }),
        { level: "warning", contexts: { bridge: { customerId: "cust-123", count: 5, fetched: 1 } } },
      );
    });

    it("returns an empty list when no accounts exist", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse({ count: 0, data: [] }))
        .mockResolvedValueOnce(fetchResponse({ count: 0, data: [] }));

      const result = await bridge.listExternalAccounts("cust-123");

      expect(result).toStrictEqual([]);
      expect(captureException).not.toHaveBeenCalled();
    });
  });

  describe("removeExternalAccount", () => {
    it("throws external account not found when external account is missing", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchError(404, "not_found"))
        .mockResolvedValueOnce(fetchResponse({ count: 0, data: [] }));

      await expect(bridge.removeExternalAccount(activeCustomer, "ext-acc-missing")).rejects.toThrow(
        "external account not found",
      );
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it("deletes the awaiting_funds static template before the external account", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: null })],
          }),
        )
        .mockResolvedValueOnce(
          fetchResponse(staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: null })),
        )
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")));

      await bridge.removeExternalAccount(activeCustomer, "ext-acc-1");

      expect(fetchSpy).toHaveBeenCalledTimes(4);
      expect(fetchSpy.mock.calls[2]?.[0] as string).toContain("/transfers/tr-ext-acc-1-usd");
      expect(fetchSpy.mock.calls[2]?.[1]?.method).toBe("DELETE");
      expect(fetchSpy.mock.calls[3]?.[0] as string).toContain("/customers/cust-123/external_accounts/ext-acc-1");
      expect(fetchSpy.mock.calls[3]?.[1]?.method).toBe("DELETE");
    });

    it("aborts without deleting the external account when transfer deletion fails", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: null })],
          }),
        )
        .mockResolvedValueOnce(fetchError(500, "transfer delete failed"));

      await expect(bridge.removeExternalAccount(activeCustomer, "ext-acc-1")).rejects.toThrow("transfer delete failed");

      const transferDeleteCalls = fetchSpy.mock.calls.filter(
        ([url, init]) => init?.method === "DELETE" && (url as string).includes("/transfers/tr-ext-acc-1-usd"),
      );
      expect(transferDeleteCalls).toHaveLength(1);
      const accountDeleteCalls = fetchSpy.mock.calls.filter(
        ([url, init]) => init?.method === "DELETE" && (url as string).includes("/external_accounts/ext-acc-1"),
      );
      expect(accountDeleteCalls).toHaveLength(0);
    });

    it("deletes the external account on a follow-up call when the transfer is already gone", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(fetchResponse({ count: 0, data: [] }))
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")));

      await bridge.removeExternalAccount(activeCustomer, "ext-acc-1");

      const transferDeleteCalls = fetchSpy.mock.calls.filter(
        ([url, init]) => init?.method === "DELETE" && (url as string).includes("/transfers/"),
      );
      expect(transferDeleteCalls).toHaveLength(0);
      const accountDeleteCalls = fetchSpy.mock.calls.filter(
        ([url, init]) => init?.method === "DELETE" && (url as string).includes("/external_accounts/ext-acc-1"),
      );
      expect(accountDeleteCalls).toHaveLength(1);
    });

    it("deletes only the external account when no templates exist", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(fetchResponse({ count: 0, data: [] }))
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")));

      await bridge.removeExternalAccount(activeCustomer, "ext-acc-1");

      const deleteCalls = fetchSpy.mock.calls.filter(([, init]) => init?.method === "DELETE");
      expect(deleteCalls).toHaveLength(1);
      expect(deleteCalls[0]?.[0] as string).toContain("/customers/cust-123/external_accounts/ext-acc-1");
    });

    it("throws withdrawal in progress when matching template is not in awaiting_funds state", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [
              {
                ...staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: null }),
                state: "funds_received",
              },
            ],
          }),
        );

      await expect(bridge.removeExternalAccount(activeCustomer, "ext-acc-1")).rejects.toThrow("withdrawal in progress");

      const deleteCalls = fetchSpy.mock.calls.filter(([, init]) => init?.method === "DELETE");
      expect(deleteCalls).toHaveLength(0);
    });

    it("skips canceled templates and deletes only the external account", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [
              {
                ...staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: null }),
                state: "canceled",
              },
            ],
          }),
        )
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")));

      await bridge.removeExternalAccount(activeCustomer, "ext-acc-1");

      const deleteCalls = fetchSpy.mock.calls.filter(([, init]) => init?.method === "DELETE");
      expect(deleteCalls).toHaveLength(1);
      expect(deleteCalls[0]?.[0] as string).toContain("/customers/cust-123/external_accounts/ext-acc-1");
    });

    it("skips template deletion when template belongs to a different external account", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 1,
            data: [staticTemplate({ externalAccountId: "ext-acc-other", currency: "usd", toAddress: null })],
          }),
        )
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")));

      await bridge.removeExternalAccount(activeCustomer, "ext-acc-1");

      const deleteCalls = fetchSpy.mock.calls.filter(([, init]) => init?.method === "DELETE");
      expect(deleteCalls).toHaveLength(1);
      expect(deleteCalls[0]?.[0] as string).toContain("/customers/cust-123/external_accounts/ext-acc-1");
    });

    it("deletes every awaiting_funds template for the external account in parallel", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 2,
            data: [
              { ...staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: null }), id: "tr-a" },
              { ...staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: null }), id: "tr-b" },
            ],
          }),
        )
        .mockResolvedValueOnce(fetchResponse({}))
        .mockResolvedValueOnce(fetchResponse({}))
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")));

      await bridge.removeExternalAccount(activeCustomer, "ext-acc-1");

      const deleteCalls = fetchSpy.mock.calls.filter(([, init]) => init?.method === "DELETE");
      expect(deleteCalls).toHaveLength(3);
      const urls = deleteCalls.map(([url]) => url as string);
      expect(urls.some((url) => url.includes("/transfers/tr-a"))).toBe(true);
      expect(urls.some((url) => url.includes("/transfers/tr-b"))).toBe(true);
      expect(urls.some((url) => url.includes("/customers/cust-123/external_accounts/ext-acc-1"))).toBe(true);
    });

    it("throws withdrawal in progress when any of the matching templates is not awaiting_funds", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 2,
            data: [
              { ...staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: null }), id: "tr-a" },
              {
                ...staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: null }),
                id: "tr-b",
                state: "funds_received",
              },
            ],
          }),
        );

      await expect(bridge.removeExternalAccount(activeCustomer, "ext-acc-1")).rejects.toThrow("withdrawal in progress");

      const deleteCalls = fetchSpy.mock.calls.filter(([, init]) => init?.method === "DELETE");
      expect(deleteCalls).toHaveLength(0);
    });

    it("ignores canceled templates and deletes only the awaiting_funds ones", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")))
        .mockResolvedValueOnce(
          fetchResponse({
            count: 2,
            data: [
              {
                ...staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: null }),
                id: "tr-canceled",
                state: "canceled",
              },
              {
                ...staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress: null }),
                id: "tr-live",
              },
            ],
          }),
        )
        .mockResolvedValueOnce(fetchResponse({}))
        .mockResolvedValueOnce(fetchResponse(externalAccountResponse("usd")));

      await bridge.removeExternalAccount(activeCustomer, "ext-acc-1");

      const deleteCalls = fetchSpy.mock.calls.filter(([, init]) => init?.method === "DELETE");
      expect(deleteCalls).toHaveLength(2);
      const urls = deleteCalls.map(([url]) => url as string);
      expect(urls.some((url) => url.includes("/transfers/tr-live"))).toBe(true);
      expect(urls.every((url) => !url.includes("/transfers/tr-canceled"))).toBe(true);
      expect(urls.some((url) => url.includes("/external_accounts/ext-acc-1"))).toBe(true);
    });
  });
});

function externalAccountResponse(currency: "brl" | "eur" | "gbp" | "mxn" | "usd" | "usdc") {
  return {
    id: "ext-acc-1",
    customer_id: "cust-123",
    account_type: currency === "usd" ? "us" : "iban",
    currency,
    account_owner_name: "John Doe",
    bank_name: "Test Bank",
    active: true,
    ...(currency === "usd" && { beneficiary_address_valid: true }),
  };
}

function ineligibleTemplates(toAddress: string) {
  const template = staticTemplate({ externalAccountId: "ext-acc-1", currency: "usd", toAddress });
  return [
    { ...template, id: "tr-other-account", destination: { ...template.destination, external_account_id: "ext-acc-2" } },
    { ...template, id: "tr-usdt", source: { ...template.source, currency: "usdt" } },
    { ...template, id: "tr-canceled", state: "canceled" },
  ];
}

function staticTemplate({
  externalAccountId,
  currency,
  toAddress,
  sourcePaymentRail = "optimism",
  reference,
}: {
  currency: "brl" | "eur" | "gbp" | "mxn" | "usd";
  externalAccountId: string;
  reference?: string;
  sourcePaymentRail?: "base" | "optimism";
  toAddress: null | string;
}) {
  const destinationPaymentRail = { brl: "pix", eur: "sepa", gbp: "faster_payments", mxn: "spei", usd: "ach" }[currency];
  const referenceField = {
    brl: "reference",
    eur: "sepa_reference",
    gbp: "reference",
    mxn: "spei_reference",
    usd: "ach_reference",
  }[currency];
  return {
    id: `tr-${externalAccountId}-${currency}`,
    state: "awaiting_funds" as const,
    on_behalf_of: "cust-123",
    source: { payment_rail: sourcePaymentRail, currency: "usdc" },
    destination: {
      payment_rail: destinationPaymentRail,
      currency,
      external_account_id: externalAccountId,
      ...(reference && { [referenceField]: reference }),
    },
    source_deposit_instructions: { payment_rail: sourcePaymentRail, currency: "usdc", to_address: toAddress },
  };
}

const identityDocument = {
  id_class: { value: "pp" },
  id_number: { value: "AB123456" },
  id_issuing_country: { value: "AR" },
  id_document_id: { value: "doc-123" },
};

const documentResponse = {
  id: "doc-123",
  attributes: {
    "front-photo": { filename: "front.jpg", url: "https://example.com/front.jpg" },
    "back-photo": { filename: "back.jpg", url: "https://example.com/back.jpg" },
    "selfie-photo": null,
    "id-class": "pp",
  },
};

const personaAccount = {
  id: "account-123",
  type: "account" as const,
  attributes: {
    "country-code": "AR",
    "email-address": "test@example.com",
    "name-first": "John",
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
      name: { value: { first: { value: "John" }, middle: { value: null }, last: { value: "Doe" } } },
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
      email_address: { value: "test@example.com" },
      selfie_photo: { value: { filename: "selfie.jpg", url: "https://persona.test/selfie.jpg" } },
      rain_e_sign_consent: { value: true },
      exa_card_tc: { value: true },
      privacy__policy: { value: true },
      account_opening_disclosure: { value: null },
      economic_activity: { value: "employed" },
      annual_salary: { value: "50000" },
      expected_monthly_volume: { value: "1000" },
      accurate_info_confirmation: { value: true },
      non_unauthorized_solicitation: { value: true },
      non_illegal_activities_2: { value: "No" as const },
      documents: { value: [{ value: identityDocument }] },
    },
  },
};

const enabledPersonaAccount = {
  ...personaAccount,
  attributes: {
    ...personaAccount.attributes,
    fields: { ...personaAccount.attributes.fields, bridge_enable: { value: true } },
  },
};

const incompletePersonaAccount = {
  ...enabledPersonaAccount,
  attributes: {
    ...enabledPersonaAccount.attributes,
    fields: {
      ...enabledPersonaAccount.attributes.fields,
      economic_activity: { value: null },
      annual_salary: { value: null },
    },
  },
};

function withDocumentClass<T extends { attributes: { fields: object } }>(account: T, idClass: string) {
  return {
    ...account,
    attributes: {
      ...account.attributes,
      fields: {
        ...account.attributes.fields,
        documents: { value: [{ value: { ...identityDocument, id_class: { value: idClass } } }] },
      },
    },
  };
}

function endorsement(
  name: "base" | "faster_payments" | "pix" | "pix_offramp" | "pix_onramp" | "sepa" | "spei",
  status: "approved" | "incomplete" | "revoked",
) {
  return { name, status, requirements: { complete: [], pending: [], missing: null, issues: [] } };
}

function expectNotApproved(endorsements: readonly { status: string }[]) {
  const pending = endorsements.filter(({ status }) => status !== "approved");
  expect(captureException).toHaveBeenCalledTimes(pending.length);
  for (const [index, item] of pending.entries()) {
    expect(captureException).toHaveBeenNthCalledWith(index + 1, new Error("endorsement not approved"), {
      contexts: { bridge: { bridgeId: "cust-1", endorsement: item } },
      level: "warning",
    });
  }
}

function reviewing(name: "pix" | "pix_offramp" | "pix_onramp") {
  return {
    ...endorsement(name, "incomplete"),
    requirements: { complete: [], pending: ["has_valid_cpf_cnpj"], missing: null, issues: [] },
  };
}

function invalidTaxId(name: "pix_offramp" | "pix_onramp") {
  return {
    ...endorsement(name, "incomplete"),
    requirements: { complete: [], pending: [], missing: null, issues: ["invalid_brazilian_tax_id"] },
  };
}

const baseCurrencies = [
  { currency: "USDC", network: "BASE" },
  { currency: "USDC", network: "SOLANA" },
  { currency: "USDC", network: "STELLAR" },
  { currency: "USDT", network: "TRON" },
];
const onboardingCurrencies = [...baseCurrencies, "USD"];
const businessCurrencies = [
  { currency: "USDC", network: "SOLANA" },
  { currency: "USDC", network: "STELLAR" },
  { currency: "USDT", network: "TRON" },
];

const activeCustomer = {
  id: "cust-123",
  email: "test@example.com",
  status: "active" as const,
  endorsements: [] as ReturnType<typeof endorsement>[],
};

const associatedPersonEndorsement = {
  name: "base" as const,
  status: "incomplete" as const,
  requirements: {
    complete: [
      "business_name",
      { associated_person: "person-1", items: ["first_name", "last_name", "selfie_verification"] },
    ],
    pending: [{ associated_person: "person-2", items: ["government_id_verification"] }],
    missing: null,
    issues: [],
  },
};

const activeCustomerWithBaseEndorsement = {
  ...activeCustomer,
  endorsements: [endorsement("base", "approved")],
};

const activeCustomerWithSepaEndorsement = {
  ...activeCustomer,
  endorsements: [endorsement("sepa", "approved")],
};

const activeCustomerWithFasterPaymentsEndorsement = {
  ...activeCustomer,
  endorsements: [endorsement("faster_payments", "approved")],
};

function usdVirtualAccount(account: string, paymentRail = "optimism") {
  return {
    id: "va-usd",
    status: "activated",
    source_deposit_instructions: {
      currency: "usd",
      bank_name: "Test Bank",
      bank_address: "123 Bank St",
      bank_routing_number: "111000025",
      bank_account_number: "000123456789",
      bank_beneficiary_name: "Test Beneficiary",
      bank_beneficiary_address: "456 Beneficiary Ave",
    },
    destination: { address: account, payment_rail: paymentRail },
  };
}

function eurVirtualAccount(account: string) {
  return {
    id: "va-eur",
    status: "activated",
    source_deposit_instructions: {
      currency: "eur",
      bank_name: "EU Bank",
      bank_address: "789 EU St",
      account_holder_name: "Test Holder",
      iban: "DE89370400440532013000",
      bic: "COBADEFFXXX",
    },
    destination: { address: account, payment_rail: "optimism" },
  };
}

function mxnVirtualAccount(account: string) {
  return {
    id: "va-mxn",
    status: "activated",
    source_deposit_instructions: {
      currency: "mxn",
      account_holder_name: "Test Holder MX",
      clabe: "646180171800000178", // cspell:ignore clabe
    },
    destination: { address: account, payment_rail: "optimism" },
  };
}

function brlVirtualAccount(account: string) {
  return {
    id: "va-brl",
    status: "activated",
    source_deposit_instructions: {
      currency: "brl",
      account_holder_name: "Test Holder BR",
      br_code: "00020126580014br.gov.bcb.pix", // cspell:ignore bcb
    },
    destination: { address: account, payment_rail: "optimism" },
  };
}

function gbpVirtualAccount(account: string) {
  return {
    id: "va-gbp",
    status: "activated",
    source_deposit_instructions: {
      currency: "gbp",
      account_number: "12345678",
      sort_code: "123456",
      account_holder_name: "Test Holder GB",
      bank_name: "UK Bank",
      bank_address: "10 Downing St",
    },
    destination: { address: account, payment_rail: "optimism" },
  };
}

function fetchResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    arrayBuffer: () => Promise.resolve(new TextEncoder().encode(JSON.stringify(body)).buffer),
    text: () => Promise.resolve(JSON.stringify(body)),
  } as Response;
}

function fetchError(status: number, message: string) {
  return {
    ok: false,
    status,
    text: () => Promise.resolve(message),
  } as Response;
}

function blobResponse() {
  return { ok: true, blob: () => Promise.resolve(new Blob(["img"], { type: "image/jpeg" })) } as Response;
}

const createCustomerPayload = {
  type: "individual" as const,
  client_reference_id: "cred-1",
  first_name: "John",
  last_name: "Doe",
  email: "john@example.com",
  phone: "+1234567890",
  residential_address: {
    street_line_1: "123 Main St",
    city: "Buenos Aires",
    country: "ARG",
  },
  birth_date: "1990-01-01",
  signed_agreement_id: "terms-123",
  nationality: "ARG",
  identifying_information: [
    { type: "passport" as const, issuing_country: "AR", number: "AB123456", image_front: "data:image/jpg;base64,abc" },
  ],
};

const businessCustomerPayload: Parameters<typeof ramp.createCustomer>[0] = {
  business_legal_name: "Example LLC",
  client_reference_id: "business-1",
  email: "business@example.com",
  endorsements: ["base", "sepa"],
  signed_agreement_id: "agreement-1",
  type: "business",
};

const businessInquiry = {
  id: "inquiry-1",
  type: "inquiry",
  attributes: {
    fields: { "business-name": "Example LLC", "primary-contact-email": "business@example.com" },
    "reference-id": "cred-1",
    status: "approved",
  },
} satisfies InferOutput<typeof Inquiry>;
