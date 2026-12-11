// cspell:ignore apto bloco exemplo fundos paulista sete setembro número
import "../mocks/sentry";

import { captureException } from "@sentry/core";
import { rawTimeZones } from "@vvo/tzdb";
import { parse, ValiError } from "valibot";
import { hexToBigInt, padHex } from "viem";
import { base, baseSepolia, optimism, optimismSepolia } from "viem/chains";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { Address } from "@exactly/common/validation";

import createPersona from "../../utils/persona";
import createManteca, {
  decodeNonceKey,
  encodeNonceKey,
  payCountry,
  payCurrencies,
  payDocument,
  refundCurrencies,
} from "../../utils/ramps/manteca";
import redis from "../../utils/redis";
import ServiceError from "../../utils/ServiceError";

import type * as viem from "viem";

const chainMock = vi.hoisted(() => ({ id: 10 }));

vi.mock("viem", async (importOriginal) => {
  const original = await importOriginal<typeof viem>();
  return {
    ...original,
    withRetry: (
      callback: Parameters<typeof original.withRetry>[0],
      options: Parameters<typeof original.withRetry>[1],
    ) => original.withRetry(callback, { ...options, delay: 1 }),
  };
});

vi.mock("@sentry/core", { spy: true });

vi.mock("@exactly/common/generated/chain", () => ({
  default: chainMock,
  isBase: false,
}));

vi.mock("../../utils/publicClient", () => ({ default: {} }));

const persona = createPersona("persona", "https://persona.test");
const ramp = createManteca("manteca", "https://manteca.test");
const manteca = {
  ...ramp,
  onboarding: (account: Parameters<typeof ramp.onboarding>[0], credentialId: string) =>
    ramp.onboarding(account, credentialId, persona, redis),
};

async function check(instance = createManteca("manteca", "https://manteca.test")) {
  instance.checkCredit();
  await new Promise((resolve) => setImmediate(resolve));
}

function mockFetchResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    arrayBuffer: () => Promise.resolve(new TextEncoder().encode(JSON.stringify(body)).buffer),
    text: () => Promise.resolve(JSON.stringify(body)),
  } as Response;
}

function mockFetchError(status: number, message: string) {
  return {
    ok: false,
    status,
    text: () => Promise.resolve(message),
  } as Response;
}

describe("manteca utils", () => {
  beforeEach(() => {
    chainMock.id = optimism.id;
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      body: new ReadableStream(),
      headers: new Headers(),
      json: () => Promise.resolve({}),
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      text: () => Promise.resolve(""),
    } as Response);
  });

  afterEach(() => vi.restoreAllMocks());

  describe("checkCredit", () => {
    const funded = { WALLET_ARG: "1000", CRYPTO_GLOBAL: "100", CRYPTO_ARG: "40" };

    function mockCredit(bodies: Record<string, Response>) {
      return vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
        const group = new URL(input as string).searchParams.get("group") as keyof typeof funded;
        return Promise.resolve(bodies[group] ?? mockFetchResponse({ USDT: funded[group] }));
      });
    }

    it("reads each entity and stays silent at the minimum", async () => {
      const fetchSpy = mockCredit({});

      await check();

      expect(fetchSpy.mock.calls.map(([url, init]) => [url, init?.method])).toStrictEqual(
        ["WALLET_ARG", "CRYPTO_GLOBAL", "CRYPTO_ARG"].map((group) => [
          `https://manteca.test/crypto/v2/accounting/net-balance?group=${group}`,
          "GET",
        ]),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it("shares a read and its warning for 60 seconds", async () => {
      const start = Date.now();
      const now = vi.spyOn(Date, "now").mockReturnValue(start);
      const fetchSpy = mockCredit({ CRYPTO_ARG: mockFetchResponse({ USDT: "0" }) });
      const instance = createManteca("manteca", "https://manteca.test");

      instance.checkCredit();
      await check(instance);
      now.mockReturnValue(start + 59_999);
      await check(instance);

      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(captureException).toHaveBeenCalledOnce();

      now.mockReturnValue(start + 60_000);
      await check(instance);

      expect(fetchSpy).toHaveBeenCalledTimes(6);
      expect(captureException).toHaveBeenCalledTimes(2);
    });

    it.each([
      ["WALLET_ARG", "below the minimum", { USDT: "999.999999000000000000", ARS: "5000.00" }, "999.999999000000000000"],
      ["CRYPTO_GLOBAL", "below the minimum", { USDT: "99.999999" }, "99.999999"],
      ["CRYPTO_ARG", "in debt", { USDT: "-7.880000" }, "-7.880000"],
      ["WALLET_ARG", "without movements", {}, "0"],
      ["CRYPTO_ARG", "without usdt", { ARS: "4620.00" }, "0"],
    ])("warns when %s is %s", async (group, _, body, balance) => {
      mockCredit({ [group]: mockFetchResponse(body) });

      await check();

      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay credit low"), {
        level: "warning",
        fingerprint: ["pay-credit-low", group],
        tags: { group },
        contexts: { credit: { group, balance } },
      });
    });

    it.each([
      ["the request fails", mockFetchError(500, "internal"), expect.any(ServiceError) as unknown],
      ["the balance is not a string", mockFetchResponse({ USDT: 100 }), expect.any(ValiError) as unknown],
      [
        "the balance is malformed",
        mockFetchResponse({ USDT: "1,000.00" }),
        expect.objectContaining({ name: "Value.InvalidDecimalNumberError" }) as unknown,
      ],
    ])("reports when %s", async (_, body, cause) => {
      mockCredit({ CRYPTO_GLOBAL: body });

      await check();

      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay credit unavailable", { cause }), {
        level: "error",
        fingerprint: ["pay-credit-unavailable", "CRYPTO_GLOBAL"],
        tags: { group: "CRYPTO_GLOBAL" },
      });
      expect(vi.mocked(captureException).mock.calls[0]?.[0]).toHaveProperty("cause", cause);
    });
  });

  describe("getDepositDetails", () => {
    const account = parse(Address, padHex("0xa11ce", { size: 20 }));
    const brCode =
      "00020126580014br.gov.bcb.pix0136a1b2c3d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d5204000053039865802BR5911Maria Silva6009Sao Paulo62070503***6304ABCD";

    it("returns ARS deposit details for argentina", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(manteca.getDepositDetails(account, "ARS", "ARGENTINA")).resolves.toStrictEqual([
        {
          beneficiaryName: "Sixalime Sas", // cspell:ignore Sixalime
          cbu: "0000234100000000000529",
          depositAlias: "exa.ars",
          displayName: "CVU",
          estimatedProcessingTime: "300",
          fee: "0.0",
          network: "ARG_FIAT_TRANSFER",
        },
      ]);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("returns USD deposit details for argentina", async () => {
      await expect(manteca.getDepositDetails(account, "USD", "ARGENTINA")).resolves.toStrictEqual([
        {
          beneficiaryName: "Sixalime Sas",
          cbu: "4310009942700000124934",
          depositAlias: "exa.usd",
          displayName: "CBU",
          estimatedProcessingTime: "300",
          fee: "0.0",
          network: "ARG_FIAT_TRANSFER",
        },
      ]);
    });

    it("returns the user's own pix account for brazil", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchResponse({
          address: "a1b2c3d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
          status: "ACTIVE",
          qrCode: brCode,
          externalId: `${account.slice(2)}-BRL`,
        }),
      );

      await expect(manteca.getDepositDetails(account, "BRL", "BRAZIL")).resolves.toStrictEqual([
        {
          network: "PIX-BR",
          displayName: "PIX BR",
          beneficiaryName: "Maria Silva",
          brCode,
          fee: "0.0",
          estimatedProcessingTime: "300",
        },
      ]);
      expect(fetchSpy.mock.calls[0]?.[0]).toBe(`https://manteca.test/wallet/v1/accounts/${account.slice(2)}-BRL`);
      expect(fetchSpy.mock.calls[0]?.[1]?.method).toBe("GET");
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["no account yet", mockFetchError(404, JSON.stringify({ status: 404, internalStatus: "ACCOUNT_NF" }))],
      [
        "a pending account",
        mockFetchResponse({ address: "a1b2", status: "PENDING", externalId: `${account.slice(2)}-BRL` }),
      ],
      ["an account of someone else", mockFetchResponse({ address: "a1b2", status: "ACTIVE", externalId: "other-BRL" })],
    ])("reports the account pending for %s", async (_, response) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(response);

      await expect(manteca.getDepositDetails(account, "BRL", "BRAZIL")).rejects.toThrow("account pending");
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["FAILED", { status: "FAILED", qrCode: brCode }, "FAILED", true],
      ["INACTIVE", { status: "INACTIVE", qrCode: null }, "INACTIVE", false],
      ["ACTIVE without a pix code", { status: "ACTIVE" }, "ACTIVE", false],
      ["ACTIVE with a pix code without name", { status: "ACTIVE", qrCode: "000201" }, "ACTIVE", true],
      ["ACTIVE with a malformed pix code", { status: "ACTIVE", qrCode: "0002ab01xx" }, "ACTIVE", true],
      ["ACTIVE with an empty name", { status: "ACTIVE", qrCode: "000201590060" }, "ACTIVE", true],
      ["ACTIVE with a negative length", { status: "ACTIVE", qrCode: "00-4abcd" }, "ACTIVE", true],
      ["without status", { qrCode: brCode }, "UNKNOWN", true],
    ])("reports an unavailable account when %s", async (_, body, status, qrCode) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchResponse({ address: "a1b2", externalId: `${account.slice(2)}-BRL`, ...body }),
      );

      await expect(manteca.getDepositDetails(account, "BRL", "BRAZIL")).rejects.toThrow("account pending");
      expect(captureException).toHaveBeenLastCalledWith(new Error("virtual account unavailable"), {
        level: "error",
        contexts: { details: { currency: "BRL", status, qrCode } },
      });
    });

    it("fails when the account lookup fails", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(500, "internal"));

      await expect(manteca.getDepositDetails(account, "BRL", "BRAZIL")).rejects.toBeInstanceOf(ServiceError);
    });

    it("throws for unsupported currency-exchange combination", async () => {
      await expect(manteca.getDepositDetails(account, "ARS", "BRAZIL")).rejects.toThrow("not supported currency");
    });
  });

  describe("assignVirtualAccount", () => {
    const account = parse(Address, padHex("0xa11ce", { size: 20 }));
    const externalId = `${account.slice(2)}-BRL`;

    it("assigns a virtual account keyed by the account and currency", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ id: "va1", address: "a1b2", status: "PENDING", externalId }));

      await expect(manteca.assignVirtualAccount(account, "BRL")).resolves.toStrictEqual({
        externalId,
        status: "PENDING",
      });
      expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://manteca.test/wallet/v1/user-actions/assign-virtual-account");
      expect(fetchSpy.mock.calls[0]?.[1]?.method).toBe("POST");
      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        userAnyId: account.slice(2),
        asset: "BRL",
        externalId,
      });
    });

    it("returns the existing account when it was already assigned", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          mockFetchError(409, JSON.stringify({ status: 409, internalStatus: "BANK_ACCOUNT_EXISTS" })),
        )
        .mockResolvedValueOnce(mockFetchResponse({ address: "a1b2", status: "ACTIVE", externalId }));

      await expect(manteca.assignVirtualAccount(account, "BRL")).resolves.toStrictEqual({
        externalId,
        status: "ACTIVE",
      });
      expect(fetchSpy.mock.calls[1]?.[0]).toBe(`https://manteca.test/wallet/v1/accounts/${externalId}`);
    });

    it("fails as an owner conflict when the existing account is not ours", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          mockFetchError(409, JSON.stringify({ status: 409, internalStatus: "BANK_ACCOUNT_EXISTS" })),
        )
        .mockResolvedValueOnce(mockFetchError(404, JSON.stringify({ status: 404, internalStatus: "ACCOUNT_NF" })));

      await expect(manteca.assignVirtualAccount(account, "BRL")).rejects.toThrow("owner conflict");
    });

    it("fails when the existing account can't be read", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          mockFetchError(409, JSON.stringify({ status: 409, internalStatus: "BANK_ACCOUNT_EXISTS" })),
        )
        .mockResolvedValueOnce(mockFetchError(404, "<html>not found</html>"));

      await expect(manteca.assignVirtualAccount(account, "BRL")).rejects.toBeInstanceOf(ServiceError);
    });

    it.each([
      ["USER_STATUS", "wallet not active"],
      ["OWNER_CONFLICT", "owner conflict"],
    ])("maps %s", async (internalStatus, message) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchError(409, JSON.stringify({ status: 409, internalStatus })),
      );

      await expect(manteca.assignVirtualAccount(account, "BRL")).rejects.toThrow(message);
    });

    it("fails when manteca can't be reached", async () => {
      const error = new TypeError("fetch failed");
      vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(error);

      await expect(manteca.assignVirtualAccount(account, "BRL")).rejects.toBe(error);
    });

    it.each([
      ["another conflict", mockFetchError(409, JSON.stringify({ status: 409, internalStatus: "OTHER" }))],
      ["a non-json error", mockFetchError(500, "internal")],
    ])("fails on %s", async (_, response) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(response);

      await expect(manteca.assignVirtualAccount(account, "BRL")).rejects.toBeInstanceOf(ServiceError);
    });
  });

  describe("getUser", () => {
    const account: Address = parse(Address, padHex("0x1", { size: 20 }));

    it("returns user when found", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(mockActiveUser));

      const result = await manteca.getUser(account);

      expect(result).toMatchObject({ id: "123", numberId: "456", status: "ACTIVE" });
    });

    it("returns null when user not found", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(404, "USER_NF"));

      const result = await manteca.getUser(account);

      expect(result).toBeNull();
    });

    it("throws on other errors", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(500, "internal error"));

      const rejection = manteca.getUser(account);
      await expect(rejection).rejects.toBeInstanceOf(ServiceError);
      await expect(rejection).rejects.toMatchObject({
        name: "Manteca500",
        status: 500,
        message: "internal error",
        cause: "internal error",
      });
    });

    it("extracts field path from errors array stripping pii", async () => {
      const body =
        '{"internalStatus":"BAD_REQUEST","message":"Bad request.","errors":["personalData..phoneNumber has wrong value *1234567890"]}';
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(400, body));

      const rejection = manteca.getUser(account);
      await expect(rejection).rejects.toBeInstanceOf(ServiceError);
      await expect(rejection).rejects.toMatchObject({
        name: "MantecaBadRequest",
        status: 400,
        message: "personalData..phoneNumber has wrong value",
        cause:
          '{"internalStatus":"BAD_REQUEST","message":"Bad request.","errors":["personalData..phoneNumber has wrong value ***"]}',
      });
    });

    it("masks values echoed in non-json errors", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchError(400, 'legalId has wrong value "20991231239"\nretry later'),
      );

      const rejection = manteca.getUser(account);
      await expect(rejection).rejects.toMatchObject({
        message: "legalId has wrong value ***\nretry later",
        cause: "legalId has wrong value ***\nretry later",
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("keeps amounts and hints echoed in errors", async () => {
      const body = JSON.stringify({
        internalStatus: "BAD_REQUEST",
        errors: [
          "amount has wrong value 0.00. Value should be valid number string in range (0,9007199254740991].",
          "legalId has wrong value 2099. Value should be 11 digits.",
          "personalData.name has wrong value Juan P. Perez",
          "personalData.address has wrong value Main St. Value Heights 12",
        ],
      });
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(400, body));

      const rejection = manteca.getUser(account);
      await expect(rejection).rejects.toMatchObject({
        message: "amount has wrong value",
        cause: JSON.stringify({
          internalStatus: "BAD_REQUEST",
          errors: [
            "amount has wrong value 0.00. Value should be valid number string in range (0,9007199254740991].",
            "legalId has wrong value ***. Value should be 11 digits.",
            "personalData.name has wrong value ***",
            "personalData.address has wrong value ***",
          ],
        }),
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("falls back to message when errors array is absent", async () => {
      const body = '{"internalStatus":"BAD_REQUEST","message":"Bad request."}';
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(400, body));

      const rejection = manteca.getUser(account);
      await expect(rejection).rejects.toMatchObject({ name: "MantecaBadRequest", message: "Bad request." });
    });

    it("keeps errors entry without has wrong value pattern", async () => {
      const body = '{"internalStatus":"BAD_REQUEST","errors":["personalData..email is required"]}';
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(400, body));

      const rejection = manteca.getUser(account);
      await expect(rejection).rejects.toMatchObject({
        name: "MantecaBadRequest",
        message: "personalData..email is required",
      });
    });

    it("falls back to generic classification without internalStatus", async () => {
      const body = '{"message":"something went wrong"}';
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(422, body));

      const rejection = manteca.getUser(account);
      await expect(rejection).rejects.toMatchObject({ name: "Manteca422", message: "something went wrong" });
    });
  });

  describe("getQuote", () => {
    it("returns transformed quote response", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchResponse({
          ticker: "USDC_ARS",
          timestamp: "2024-01-01T00:00:00Z",
          buy: "1000.00",
          sell: "990.00",
        }),
      );

      const result = await manteca.getQuote("USDC_ARS");

      expect(result).toEqual({
        buyRate: "1000.00",
        sellRate: "990.00",
      });
    });

    it("returns undefined on error", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(500, "error"));

      const result = await manteca.getQuote("USDC_ARS");

      expect(result).toBeUndefined();
    });
  });

  describe("convertBalanceToUsdc", () => {
    it("converts balance to usdc", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { ARS: "1000.00" } }))
        .mockResolvedValueOnce(mockFetchResponse({ ...mockOrderResponse, status: "COMPLETED" }));

      await expect(manteca.convertBalanceToUsdc("456", "ARS")).resolves.toBeUndefined();

      const orderCall = fetchSpy.mock.calls[1];
      const body = JSON.parse(orderCall?.[1]?.body as string) as Record<string, unknown>;
      expect(body).toMatchObject({
        userAnyId: "456",
        side: "BUY",
        disallowDebt: true,
        asset: "USDC",
        against: "ARS",
        againstAmount: "1000.00",
      });
    });

    it.each([
      ["a missing", {}],
      ["a zero", { ARS: "0.00" }],
    ])("throws on %s balance", async (_, balance) => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance }));

      await expect(manteca.convertBalanceToUsdc("456", "ARS")).rejects.toThrow(new Error("asset balance not found"));
      expect(fetchSpy).toHaveBeenCalledOnce();
    });

    it.each([
      ["a missing", {}],
      ["a zero", { ARS: "0.00" }],
    ])("skips %s balance when asked to", async (_, balance) => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance }));

      await expect(manteca.convertBalanceToUsdc("456", "ARS", { skipEmpty: true })).resolves.toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledOnce();
    });

    it.each([false, true])("throws when the asset balance can't be read, skipping empty: %s", async (skipEmpty) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: {} }));

      await expect(manteca.convertBalanceToUsdc("456", "USDT", { skipEmpty })).rejects.toThrow(
        new Error("asset balance not found"),
      );
    });

    it("throws invalid order size on MIN_SIZE error", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { ARS: "1.00" } }))
        .mockResolvedValueOnce(mockFetchError(400, "MIN_SIZE"));

      await expect(manteca.convertBalanceToUsdc("456", "ARS")).rejects.toThrow("invalid order size");
    });
  });

  describe("withdrawBalance", () => {
    const address: Address = parse(Address, padHex("0x1", { size: 20 }));
    const sweep = { amount: "100.00", externalId: "onramp-order123" };

    it("withdraws balance", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { USDC: "100.00" } }))
        .mockResolvedValueOnce(mockFetchResponse(mockWithdrawResponse));

      await expect(manteca.withdrawBalance("456", "USDC", address, sweep)).resolves.toBeUndefined();

      const withdrawCall = fetchSpy.mock.calls[1];
      const body = JSON.parse(withdrawCall?.[1]?.body as string) as Record<string, unknown>;
      expect(body).toStrictEqual({
        externalId: "onramp-order123",
        userAnyId: "456",
        asset: "USDC",
        amount: "100.00",
        destination: { address, network: "OPTIMISM" },
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("withdraws only the amount of the operation", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { USDC: "250.12345678" } }))
        .mockResolvedValueOnce(mockFetchResponse(mockWithdrawResponse));

      await expect(
        manteca.withdrawBalance("456", "USDC", address, { amount: "1.52167628", externalId: "onramp-order123" }),
      ).resolves.toBeUndefined();

      expect(JSON.parse(fetchSpy.mock.calls[1]?.[1]?.body as string)).toStrictEqual({
        externalId: "onramp-order123",
        userAnyId: "456",
        asset: "USDC",
        amount: "1.52167628",
        destination: { address, network: "OPTIMISM" },
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws without withdrawing a short balance and sends the whole amount on redelivery", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { USDC: "99.99999999" } }))
        .mockResolvedValueOnce(mockFetchError(404, '{"internalStatus":"WITHDRAW_NF"}'))
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { USDC: "100.00" } }))
        .mockResolvedValueOnce(mockFetchResponse(mockWithdrawResponse));

      await expect(manteca.withdrawBalance("456", "USDC", address, sweep)).rejects.toThrow(
        new Error("asset balance not found"),
      );

      expect(fetchSpy.mock.calls.map(([, init]) => init?.method)).toStrictEqual(["GET", "GET"]);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("manteca withdraw above balance"), {
        level: "warning",
        contexts: { withdraw: { externalId: "onramp-order123", amount: "100.00", balance: "99.99999999" } },
      });

      await expect(manteca.withdrawBalance("456", "USDC", address, sweep)).resolves.toBeUndefined();

      expect(JSON.parse(fetchSpy.mock.calls[3]?.[1]?.body as string)).toStrictEqual({
        externalId: "onramp-order123",
        userAnyId: "456",
        asset: "USDC",
        amount: "100.00",
        destination: { address, network: "OPTIMISM" },
      });
      expect(captureException).toHaveBeenCalledOnce();
    });

    it("throws for an offramp refund that is not in the balance yet", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { USDC: "0.25" } }))
        .mockResolvedValueOnce(mockFetchError(404, '{"internalStatus":"WITHDRAW_NF"}'));

      await expect(
        manteca.withdrawBalance("456", "USDC", address, {
          amount: "1",
          externalId: "return-synthetic123",
          legalEntity: "CRYPTO_ARG",
          network: "BASE",
        }),
      ).rejects.toThrow(new Error("asset balance not found"));

      expect(fetchSpy.mock.calls.map(([, init]) => init?.method)).toStrictEqual(["GET", "GET"]);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("manteca withdraw above balance"), {
        level: "warning",
        contexts: { withdraw: { externalId: "return-synthetic123", amount: "1", balance: "0.25" } },
      });
    });

    it("withdraws a balance one percent short of a capped sweep under its own external id", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { USDC: "99.00" } }))
        .mockResolvedValueOnce(mockFetchError(404, '{"internalStatus":"WITHDRAW_NF"}'))
        .mockResolvedValueOnce(mockFetchResponse(mockWithdrawResponse))
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: {} }))
        .mockResolvedValueOnce(mockFetchResponse(mockWithdrawResponse));

      await expect(manteca.withdrawBalance("456", "USDC", address, { ...sweep, cap: true })).resolves.toBeUndefined();

      expect(JSON.parse(fetchSpy.mock.calls[2]?.[1]?.body as string)).toStrictEqual({
        externalId: "onramp-order123",
        userAnyId: "456",
        asset: "USDC",
        amount: "99.00",
        destination: { address, network: "OPTIMISM" },
      });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("manteca withdraw above balance"), {
        level: "warning",
        contexts: { withdraw: { externalId: "onramp-order123", amount: "100.00", balance: "99.00" } },
      });

      await expect(manteca.withdrawBalance("456", "USDC", address, { ...sweep, cap: true })).resolves.toBeUndefined();

      expect(fetchSpy.mock.calls.map(([, init]) => init?.method)).toStrictEqual(["GET", "GET", "POST", "GET", "GET"]);
      expect(captureException).toHaveBeenCalledOnce();
    });

    it.each([
      ["a missing", {}, "0"],
      ["a zero", { USDC: "0.00" }, "0.00"],
      ["an unrelated", { USDC: "5.00" }, "5.00"],
      ["a more than one percent short", { USDC: "98.99999999" }, "98.99999999"],
    ])("throws on %s balance of a capped sweep", async (_, balance, reported) => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance }))
        .mockResolvedValueOnce(mockFetchError(404, '{"internalStatus":"WITHDRAW_NF"}'));

      await expect(manteca.withdrawBalance("456", "USDC", address, { ...sweep, cap: true })).rejects.toThrow(
        new Error("asset balance not found"),
      );

      expect(fetchSpy.mock.calls.map(([, init]) => init?.method)).toStrictEqual(["GET", "GET"]);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("manteca withdraw above balance"), {
        level: "warning",
        contexts: { withdraw: { externalId: "onramp-order123", amount: "100.00", balance: reported } },
      });
    });

    it("sends the network and legal entity it is given on any chain", async () => {
      chainMock.id = base.id;
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { USDC: "100.00" } }))
        .mockResolvedValueOnce(mockFetchResponse(mockWithdrawResponse));

      await manteca.withdrawBalance("456", "USDC", address, { ...sweep, legalEntity: "CRYPTO_ARG", network: "BASE" });

      expect(JSON.parse(fetchSpy.mock.calls[1]?.[1]?.body as string)).toStrictEqual({
        externalId: "onramp-order123",
        userAnyId: "456",
        legalEntity: "CRYPTO_ARG",
        asset: "USDC",
        amount: "100.00",
        destination: { address, network: "BASE" },
      });
    });

    it.each(["0", "0.00000000"])("ignores an amount of %s", async (amount) => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(manteca.withdrawBalance("456", "USDC", address, { ...sweep, amount })).resolves.toBeUndefined();

      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it.each([
      ["a missing", {}],
      ["a zero", { USDC: "0.0" }],
      ["a short", { USDC: "1.00" }],
    ])("accepts %s balance when the withdrawal exists", async (_, balance) => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance }))
        .mockResolvedValueOnce(mockFetchResponse(mockWithdrawResponse));

      await expect(manteca.withdrawBalance("456", "USDC", address, sweep)).resolves.toBeUndefined();

      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(fetchSpy.mock.calls[1]?.[0]).toBe("https://manteca.test/crypto/v2/withdraws/onramp-order123");
      expect(fetchSpy.mock.calls[1]?.[1]?.method).toBe("GET");
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws on an empty balance without a withdrawal", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: {} }))
        .mockResolvedValueOnce(mockFetchError(404, '{"internalStatus":"WITHDRAW_NF"}'));

      await expect(manteca.withdrawBalance("456", "USDC", address, sweep)).rejects.toThrow(
        new Error("asset balance not found"),
      );
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("manteca withdraw above balance"), {
        level: "warning",
        contexts: { withdraw: { externalId: "onramp-order123", amount: "100.00", balance: "0" } },
      });
    });

    it("throws when the withdrawal lookup fails", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: {} }))
        .mockResolvedValueOnce(mockFetchError(500, "internal"));

      await expect(manteca.withdrawBalance("456", "USDC", address, sweep)).rejects.toThrow(ServiceError);
    });

    it("accepts a repeated withdrawal without warning", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { USDC: "100.00" } }))
        .mockResolvedValueOnce(mockFetchError(409, '{"internalStatus":"WITHDRAW_EXISTS"}'));

      await expect(manteca.withdrawBalance("456", "USDC", address, sweep)).resolves.toBeUndefined();

      expect(captureException).not.toHaveBeenCalled();
    });

    it.each(["DUPLICATE_REQUEST", "NO_FUNDS"])("throws on %s", async (status) => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { USDC: "100.00" } }))
        .mockResolvedValueOnce(mockFetchError(400, `{"internalStatus":"${status}"}`));

      await expect(manteca.withdrawBalance("456", "USDC", address, sweep)).rejects.toThrow(ServiceError);
    });

    it("propagates a withdrawal transport error", async () => {
      const failure = new TypeError("fetch failed");
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { USDC: "100.00" } }))
        .mockRejectedValueOnce(failure);

      await expect(manteca.withdrawBalance("456", "USDC", address, sweep)).rejects.toBe(failure);

      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(fetchSpy.mock.calls[1]?.[0]).toBe("https://manteca.test/crypto/v2/withdraws");
      expect(fetchSpy.mock.calls[1]?.[1]?.method).toBe("POST");
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws for unsupported chain id", async () => {
      chainMock.id = 1;
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchResponse({ ...mockBalanceBase, balance: { USDC: "100.00" } }),
      );

      await expect(manteca.withdrawBalance("456", "USDC", address, sweep)).rejects.toThrow("not supported chain id");
    });

    it("withdraws with OPTIMISM network on development chain", async () => {
      chainMock.id = optimismSepolia.id;
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { USDC: "100.00" } }))
        .mockResolvedValueOnce(mockFetchResponse(mockWithdrawResponse));

      await expect(manteca.withdrawBalance("456", "USDC", address, sweep)).resolves.toBeUndefined();

      const withdrawCall = fetchSpy.mock.calls[1];
      const body = JSON.parse(withdrawCall?.[1]?.body as string) as Record<string, unknown>;
      expect(body).toMatchObject({
        destination: { address, network: "OPTIMISM" },
      });
    });

    it.each([base.id, baseSepolia.id])("doesn't withdraw on chain %i", async (id) => {
      chainMock.id = id;
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { USDC: "100.00" } }));

      await expect(manteca.withdrawBalance("456", "USDC", address, sweep)).rejects.toThrow("not supported chain id");
      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("manteca not supported chain id"), {
        level: "error",
        contexts: { chain: { id } },
      });
    });
  });

  describe("getProvider", () => {
    const account: Address = parse(Address, padHex("0x1", { size: 20 }));

    it("returns NOT_STARTED when user does not exist", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
        ok: false,
        status: 404,
        text: () => Promise.resolve("USER_NF"),
      } as Response);

      const result = await manteca.getProvider(account, "AR");

      expect(result.status).toBe("NOT_STARTED");
    });

    it("returns ACTIVE status and limits when user is ACTIVE", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(mockActiveUser))
        .mockResolvedValueOnce(mockFetchResponse(mockLimitsResponse));

      const result = await manteca.getProvider(account, "AR");

      expect(result.status).toBe("ACTIVE");
      expect((result.onramp as Record<string, unknown>).limits).toEqual({
        monthly: { available: "8000.00", limit: "10000.00", symbol: "USD" },
        yearly: { available: "95000.00", limit: "100000.00", symbol: "USD" },
      });
    });

    describe("for an active brazilian", () => {
      const brazilian = { ...mockActiveUser, exchange: "BRAZIL" };
      const externalId = `${account.slice(2)}-BRL`;

      it("returns NOT_STARTED without a pix account, so onboarding assigns it", async () => {
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse(brazilian))
          .mockResolvedValueOnce(mockFetchError(404, JSON.stringify({ status: 404, internalStatus: "ACCOUNT_NF" })));

        await expect(manteca.getProvider(account, "BR")).resolves.toStrictEqual({
          onramp: { currencies: ["BRL"] },
          status: "NOT_STARTED",
        });
        expect(fetchSpy.mock.calls[1]?.[0]).toBe(`https://manteca.test/wallet/v1/accounts/${externalId}`);
        expect(fetchSpy).toHaveBeenCalledTimes(2);
      });

      it.each([
        ["INACTIVE", "CONTACT_SUPPORT"],
        ["SUSPENDED", "CONTACT_SUPPORT"],
      ])("answers a %s wallet with %s", async (wallet, provider) => {
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...brazilian, platformStatus: { WALLET: wallet } }));

        await expect(manteca.getProvider(account, "BR")).resolves.toStrictEqual({
          onramp: { currencies: ["BRL"] },
          status: provider,
        });
        expect(fetchSpy).toHaveBeenCalledOnce();
      });

      it.each([
        ["PENDING", "ONBOARDING"],
        ["FAILED", "CONTACT_SUPPORT"],
        ["INACTIVE", "CONTACT_SUPPORT"],
      ])("answers a %s pix account with %s", async (status, provider) => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...brazilian, platformStatus: { WALLET: "ACTIVE" } }))
          .mockResolvedValueOnce(mockFetchResponse({ address: "a1b2", status, externalId }));

        await expect(manteca.getProvider(account, "BR")).resolves.toStrictEqual({
          onramp: { currencies: ["BRL"] },
          status: provider,
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("answers an unknown pix account status with ONBOARDING", async () => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse(brazilian))
          .mockResolvedValueOnce(mockFetchResponse({ address: "a1b2", status: "BLOCKED", externalId }));

        await expect(manteca.getProvider(account, "BR")).resolves.toMatchObject({ status: "ONBOARDING" });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("unknown manteca value"), {
          level: "warning",
          fingerprint: ["{{ default }}", "virtual account", "BLOCKED"],
          contexts: { manteca: { field: "virtual account", value: "BLOCKED" } },
        });
      });

      it("answers a pix account without status with ONBOARDING", async () => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse(brazilian))
          .mockResolvedValueOnce(mockFetchResponse({ address: "a1b2", externalId }));

        await expect(manteca.getProvider(account, "BR")).resolves.toMatchObject({ status: "ONBOARDING" });
      });

      it("returns ACTIVE with an active pix account", async () => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse(brazilian))
          .mockResolvedValueOnce(mockFetchResponse({ address: "a1b2", status: "ACTIVE", externalId }))
          .mockResolvedValueOnce(mockFetchResponse([]));

        await expect(manteca.getProvider(account, "BR")).resolves.toMatchObject({ status: "ACTIVE" });
      });

      it("reports a failed account read and keeps the ramp ACTIVE", async () => {
        const error = mockFetchError(503, "unavailable");
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse(brazilian))
          .mockResolvedValueOnce(error)
          .mockResolvedValueOnce(mockFetchResponse([]));

        await expect(manteca.getProvider(account, "BR")).resolves.toMatchObject({ status: "ACTIVE" });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), { level: "error" });
      });
    });

    it.each([
      [
        "its personal data is missing",
        { BASIC_PERSONAL_DATA_DEFINITION_VA: { required: false, status: "PENDING" } },
        "NOT_STARTED",
      ],
      [
        "its liveness is pending",
        {
          BASIC_PERSONAL_DATA_DEFINITION_VA: { required: false, status: "COMPLETED" },
          EXTERNAL_LIVENESS_VALIDATION: { required: false, status: "PENDING" },
        },
        "NOT_STARTED",
      ],
      [
        "it has no liveness task",
        { BASIC_PERSONAL_DATA_DEFINITION_VA: { required: false, status: "COMPLETED" } },
        "NOT_STARTED",
      ],
      [
        "its liveness is in progress",
        {
          BASIC_PERSONAL_DATA_DEFINITION_VA: { required: false, status: "COMPLETED" },
          EXTERNAL_LIVENESS_VALIDATION: { required: false, status: "IN_PROGRESS" },
        },
        "NOT_STARTED",
      ],
      [
        "its personal data failed after the liveness",
        {
          BASIC_PERSONAL_DATA_DEFINITION_VA: { required: false, status: "FAILED" },
          EXTERNAL_LIVENESS_VALIDATION: { required: false, status: "COMPLETED" },
        },
        "NOT_STARTED",
      ],
      [
        "its personal data is in review",
        {
          BASIC_PERSONAL_DATA_DEFINITION_VA: { required: false, status: "IN_PROGRESS" },
          EXTERNAL_LIVENESS_VALIDATION: { required: false, status: "COMPLETED" },
        },
        "ONBOARDING",
      ],
      [
        "both steps are done",
        {
          BASIC_PERSONAL_DATA_DEFINITION_VA: { required: false, status: "COMPLETED" },
          EXTERNAL_LIVENESS_VALIDATION: { required: false, status: "COMPLETED" },
        },
        "ONBOARDING",
      ],
    ])("returns the wallet onboarding of an active brazilian when %s", async (_, onboarding, status) => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchResponse({
          ...mockActiveUser,
          exchange: "BRAZIL",
          platformStatus: { WALLET: "ONBOARDING" },
          onboarding,
        }),
      );

      await expect(manteca.getProvider(account, "BR")).resolves.toStrictEqual({
        onramp: { currencies: ["BRL"] },
        status,
      });
      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["an active wallet", { exchange: "BRAZIL", platformStatus: { WALLET: "ACTIVE" } }, 3],
      ["an exchange without virtual accounts", { platformStatus: { WALLET: "ONBOARDING" } }, 2],
    ])("skips the wallet onboarding for %s", async (_, overrides, calls) => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockActiveUser, ...overrides }))
        .mockResolvedValueOnce(
          calls === 3
            ? mockFetchResponse({ address: "a1b2", status: "ACTIVE", externalId: `${account.slice(2)}-BRL` })
            : mockFetchResponse([]),
        )
        .mockResolvedValueOnce(mockFetchResponse([]));

      await expect(manteca.getProvider(account, calls === 3 ? "BR" : "AR")).resolves.toMatchObject({
        status: "ACTIVE",
      });
      expect(fetchSpy).toHaveBeenCalledTimes(calls);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns no limits when limits response is empty", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(mockActiveUser))
        .mockResolvedValueOnce(mockFetchResponse([]));

      const result = await manteca.getProvider(account, "AR");

      expect((result.onramp as Record<string, unknown>).limits).toBeUndefined();
    });

    it("returns no limits when no EXCHANGE type limit found", async () => {
      const remittanceLimits = [{ ...mockLimitsResponse[0], type: "REMITTANCE" }];
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(mockActiveUser))
        .mockResolvedValueOnce(mockFetchResponse(remittanceLimits));

      const result = await manteca.getProvider(account, "AR");

      expect((result.onramp as Record<string, unknown>).limits).toBeUndefined();
    });

    it("returns ACTIVE with no limits when limits fetch fails", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(mockActiveUser))
        .mockResolvedValueOnce(mockFetchError(500, "limits error"));

      const result = await manteca.getProvider(account, "AR");

      expect(result.status).toBe("ACTIVE");
      expect((result.onramp as Record<string, unknown>).limits).toBeUndefined();
    });

    it("returns NOT_AVAILABLE when user status is INACTIVE", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(mockInactiveUser));

      const result = await manteca.getProvider(account, "AR");

      expect(result.status).toBe("NOT_AVAILABLE");
    });

    it("returns NOT_STARTED when user has pending required tasks", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchResponse({
          ...mockOnboardingUser,
          onboarding: {
            TYC_ACCEPTANCE: { required: true, status: "PENDING" },
            IDENTITY_DECLARATION: { required: true, status: "COMPLETED" },
          },
        }),
      );

      const result = await manteca.getProvider(account, "AR");

      expect(result.status).toBe("NOT_STARTED");
    });

    it("returns CONTACT_SUPPORT when user has failed required tasks", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchResponse({
          ...mockOnboardingUser,
          onboarding: {
            EMAIL_VALIDATION: { required: true, status: "COMPLETED" },
            IDENTITY_VALIDATION: { required: true, status: "FAILED", rejectionReason: "document unreadable" },
          },
        }),
      );

      const result = await manteca.getProvider(account, "AR");

      expect(result.status).toBe("CONTACT_SUPPORT");
    });

    it("prioritizes CONTACT_SUPPORT over pending required tasks", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchResponse({
          ...mockOnboardingUser,
          onboarding: {
            TYC_ACCEPTANCE: { required: true, status: "PENDING" },
            IDENTITY_VALIDATION: { required: true, status: "FAILED" },
          },
        }),
      );

      const result = await manteca.getProvider(account, "AR");

      expect(result.status).toBe("CONTACT_SUPPORT");
    });

    it("ignores failed tasks that are not required", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchResponse({
          ...mockOnboardingUser,
          onboarding: {
            EMAIL_VALIDATION: { required: true, status: "COMPLETED" },
            IDENTITY_VALIDATION: { required: false, status: "FAILED" },
          },
        }),
      );

      const result = await manteca.getProvider(account, "AR");

      expect(result.status).toBe("ONBOARDING");
    });

    it("returns ONBOARDING when user has no pending required tasks", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchResponse({
          ...mockOnboardingUser,
          onboarding: {
            EMAIL_VALIDATION: { required: true, status: "COMPLETED" },
            IDENTITY_DECLARATION: { required: false, status: "PENDING" },
            BASIC_PERSONAL_DATA_DEFINITION: { required: true, status: "IN_PROGRESS" },
          },
        }),
      );

      const result = await manteca.getProvider(account, "AR");

      expect(result.status).toBe("ONBOARDING");
    });

    it("handles onboarding with only some tasks defined without throwing", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchResponse({
          ...mockOnboardingUser,
          onboarding: { TYC_ACCEPTANCE: { required: true, status: "PENDING" } },
        }),
      );

      const result = await manteca.getProvider(account, "AR");

      expect(result.status).toBe("NOT_STARTED");
    });

    it("handles empty onboarding object without throwing", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(mockOnboardingUser));

      const result = await manteca.getProvider(account, "AR");

      expect(result.status).toBe("ONBOARDING");
    });

    it.each([
      ["IDENTITY_VALIDATION", "EXPIRED"],
      ["IDENTITY_VALIDATION", "PENDING"],
      ["TYC_ACCEPTANCE", "EXPIRED"],
      ["TYC_ACCEPTANCE", "PENDING"],
    ])("returns NOT_STARTED with a required %s task in %s", async (name, status) => {
      const onboarding = { [name]: { required: true, status } };
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse({ ...mockOnboardingUser, onboarding }));

      await expect(manteca.getProvider(account, "AR")).resolves.toStrictEqual({
        onramp: { currencies: ["ARS", "USD"] },
        status: "NOT_STARTED",
      });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("has pending tasks"), {
        level: "warning",
        fingerprint: ["{{ default }}", "has pending tasks"],
        contexts: { onboarding },
      });
    });

    it.each([
      ["alone", { EXTERNAL_LIVENESS_VALIDATION: { required: true, status: "EXPIRED" } }],
      [
        "beside a pending identity validation",
        {
          EXTERNAL_LIVENESS_VALIDATION: { required: true, status: "EXPIRED" },
          IDENTITY_VALIDATION: { required: true, status: "PENDING" },
        },
      ],
    ])("returns CONTACT_SUPPORT with an expired task onboarding cannot redo %s", async (_, onboarding) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse({ ...mockOnboardingUser, onboarding }));

      await expect(manteca.getProvider(account, "AR")).resolves.toStrictEqual({
        onramp: { currencies: ["ARS", "USD"] },
        status: "CONTACT_SUPPORT",
      });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("has expired tasks"), {
        level: "warning",
        fingerprint: ["{{ default }}", "has expired tasks"],
        contexts: { onboarding },
      });
    });

    it.each([
      [
        "an expired task that is not required",
        { EXTERNAL_LIVENESS_VALIDATION: { required: false, status: "EXPIRED" } },
      ],
      ["an expired identity validation that is not required", { IDENTITY_VALIDATION: { status: "EXPIRED" } }],
      ["a completed required task", { IDENTITY_VALIDATION: { required: true, status: "COMPLETED" } }],
      ["a pending task without the required flag", { TYC_ACCEPTANCE: { status: "PENDING" } }],
      [
        "a non-required task in progress alongside a waiting task",
        {
          IDENTITY_VALIDATION: { required: false, status: "IN_PROGRESS" },
          SECURITY_VALIDATION: { required: true, status: "PENDING" },
        },
      ],
    ])("returns ONBOARDING with %s", async (_, onboarding) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse({ ...mockOnboardingUser, onboarding }));

      await expect(manteca.getProvider(account, "AR")).resolves.toStrictEqual({
        onramp: { currencies: ["ARS", "USD"] },
        status: "ONBOARDING",
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["liveness", { EXTERNAL_LIVENESS_VALIDATION: { required: true, status: "PENDING" } }],
      ["personal data", { BASIC_PERSONAL_DATA_DEFINITION_VA: { required: true, status: "PENDING" } }],
      [
        "security",
        {
          IDENTITY_VALIDATION: { required: true, status: "COMPLETED" },
          POLITICAL_CONSTRAINTS_VALIDATION: { required: true, status: "PENDING" },
          SECURITY_VALIDATION: { required: true, status: "PENDING" },
        },
      ],
    ])("returns ONBOARDING and warns with a pending %s task onboarding cannot redo", async (_, onboarding) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse({ ...mockOnboardingUser, onboarding }));

      await expect(manteca.getProvider(account, "AR")).resolves.toStrictEqual({
        onramp: { currencies: ["ARS", "USD"] },
        status: "ONBOARDING",
      });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("has waiting tasks"), {
        level: "warning",
        fingerprint: ["{{ default }}", "has waiting tasks"],
        contexts: { onboarding },
      });
    });

    it("does not warn about an unknown task status of an active user", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          mockFetchResponse({
            ...mockActiveUser,
            onboarding: { BASIC_PERSONAL_DATA_DEFINITION_VA: { required: true, status: "REVIEWING" } },
          }),
        )
        .mockResolvedValueOnce(mockFetchResponse([]));

      await expect(manteca.getProvider(account, "AR")).resolves.toMatchObject({ status: "ACTIVE" });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns ONBOARDING and warns on an unknown task status", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchResponse({
          ...mockOnboardingUser,
          onboarding: { BASIC_PERSONAL_DATA_DEFINITION_VA: { required: true, status: "REVIEWING" } },
        }),
      );

      await expect(manteca.getProvider(account, "AR")).resolves.toStrictEqual({
        onramp: { currencies: ["ARS", "USD"] },
        status: "ONBOARDING",
      });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("unknown manteca value"), {
        level: "warning",
        fingerprint: ["{{ default }}", "task", "REVIEWING"],
        contexts: { manteca: { field: "task", value: "REVIEWING" } },
      });
    });

    it.each([true, false])("warns once per distinct unknown task status when required is %s", async (required) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchResponse({
          ...mockOnboardingUser,
          onboarding: {
            EMAIL_VALIDATION: { required, status: "REVIEWING" },
            IDENTITY_DECLARATION: { required, status: "QUEUED" },
            BASIC_PERSONAL_DATA_DEFINITION: { required, status: "REVIEWING" },
          },
        }),
      );

      await expect(manteca.getProvider(account, "AR")).resolves.toStrictEqual({
        onramp: { currencies: ["ARS", "USD"] },
        status: "ONBOARDING",
      });
      expect(vi.mocked(captureException).mock.calls).toStrictEqual(
        ["REVIEWING", "QUEUED"].map((value) => [
          new Error("unknown manteca value"),
          {
            level: "warning",
            fingerprint: ["{{ default }}", "task", value],
            contexts: { manteca: { field: "task", value } },
          },
        ]),
      );
    });

    it("returns CONTACT_SUPPORT and warns once on an unknown user status", async () => {
      const onboarding = { IDENTITY_VALIDATION: { required: true, status: "PENDING" } };
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchResponse({ ...mockOnboardingUser, status: "REVIEWING", onboarding }),
      );

      await expect(manteca.getProvider(account, "AR")).resolves.toStrictEqual({
        onramp: { currencies: ["ARS", "USD"] },
        status: "CONTACT_SUPPORT",
      });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("unknown manteca value"), {
        level: "warning",
        fingerprint: ["{{ default }}", "user", "REVIEWING"],
        contexts: { manteca: { field: "user", value: "REVIEWING" } },
      });
    });

    it("returns NOT_AVAILABLE for unsupported chain id", async () => {
      chainMock.id = 1;

      const result = await manteca.getProvider(account, "AR");

      expect(result.status).toBe("NOT_AVAILABLE");
      expect(result.onramp.currencies).toEqual([]);
    });

    it("returns currencies on development chain", async () => {
      chainMock.id = optimismSepolia.id;
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
        ok: false,
        status: 404,
        text: () => Promise.resolve("USER_NF"),
      } as Response);

      const result = await manteca.getProvider(account, "AR");

      expect(result.status).toBe("NOT_STARTED");
      expect(result.onramp.currencies).toEqual(["ARS", "USD"]);
    });

    it.each([base.id, baseSepolia.id])("keeps the onramp off on chain %i", async (id) => {
      chainMock.id = id;
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(manteca.getProvider(account, "BR")).resolves.toStrictEqual({
        onramp: { currencies: [] },
        status: "NOT_AVAILABLE",
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });
  });

  describe("mantecaOnboarding", () => {
    const account: Address = parse(Address, padHex("0x1", { size: 20 }));
    const credentialId = "credential-123";

    const mockIdentityDocument = {
      id_class: { value: "dl" },
      id_number: { value: "123456" },
      id_issuing_country: { value: "AR" },
      id_document_id: { value: "doc-123" },
    };

    const mockPersonaAccount = {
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
          documents: { value: [{ value: mockIdentityDocument }] },
          isnotfacta: { value: true }, // cspell:ignore isnotfacta
          tin: { value: "12345678" },
          sex_1: { value: "Male" as const },
          manteca_t_c: { value: true },
        },
      },
    };

    const mockDocument = {
      id: "doc-123",
      attributes: {
        "front-photo": { filename: "front.jpg", url: "https://example.com/front.jpg" },
        "back-photo": { filename: "back.jpg", url: "https://example.com/back.jpg" },
        "selfie-photo": null,
        "id-class": "dl",
      },
    };

    it.each([1, base.id, baseSepolia.id])("throws for chain %i", async (id) => {
      chainMock.id = id;
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(manteca.onboarding(account, credentialId)).rejects.toThrow("not supported chain id");
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns early when user is already active", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(mockActiveUser));

      await expect(manteca.onboarding(account, credentialId)).resolves.toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledOnce();
    });

    it.each([
      ["PENDING", "pending"],
      [undefined, "pending"],
      ["ACTIVE", undefined],
    ])("assigns the virtual account of an active brazilian, %s answers %s", async (status, answer) => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockActiveUser, exchange: "BRAZIL" }))
        .mockResolvedValueOnce(mockFetchResponse({ address: "a1b2", status }));

      await expect(manteca.onboarding(account, credentialId)).resolves.toBe(answer);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(fetchSpy.mock.calls[1]?.[0]).toBe("https://manteca.test/wallet/v1/user-actions/assign-virtual-account");
      expect(JSON.parse(fetchSpy.mock.calls[1]?.[1]?.body as string)).toStrictEqual({
        userAnyId: account.slice(2),
        asset: "BRL",
        externalId: `${account.slice(2)}-BRL`,
      });
    });

    it.each(["FAILED", "INACTIVE"])("refuses an active brazilian whose virtual account is %s", async (status) => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockActiveUser, exchange: "BRAZIL" }))
        .mockResolvedValueOnce(mockFetchResponse({ address: "a1b2", status }));

      await expect(manteca.onboarding(account, credentialId)).rejects.toThrow("manteca user inactive");
      expect(captureException).not.toHaveBeenCalled();
    });

    it("answers pending for an active brazilian whose wallet is not active yet", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockActiveUser, exchange: "BRAZIL" }))
        .mockResolvedValueOnce(mockFetchError(409, JSON.stringify({ status: 409, internalStatus: "USER_STATUS" })));

      await expect(manteca.onboarding(account, credentialId)).resolves.toBe("pending");
    });

    it.each(["INACTIVE", "SUSPENDED"])("refuses onboarding of a %s wallet", async (wallet) => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          mockFetchResponse({ ...mockActiveUser, exchange: "BRAZIL", platformStatus: { WALLET: wallet } }),
        );

      await expect(manteca.onboarding(account, credentialId)).rejects.toThrow("manteca user inactive");
      expect(fetchSpy).toHaveBeenCalledOnce();
    });

    it("fails with an owner conflict of an active brazilian", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockActiveUser, exchange: "BRAZIL" }))
        .mockResolvedValueOnce(mockFetchError(409, JSON.stringify({ status: 409, internalStatus: "OWNER_CONFLICT" })));

      await expect(manteca.onboarding(account, credentialId)).rejects.toThrow("owner conflict");
    });

    it("fails when the virtual account of an active brazilian can't be assigned", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockActiveUser, exchange: "BRAZIL" }))
        .mockResolvedValueOnce(mockFetchError(500, "internal"));

      await expect(manteca.onboarding(account, credentialId)).rejects.toBeInstanceOf(ServiceError);
    });

    it("throws when user is inactive", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(mockInactiveUser));

      await expect(manteca.onboarding(account, credentialId)).rejects.toThrow("manteca user inactive");
    });

    it("does not upload documents or accept terms for a user in an unknown status", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockOnboardingUser, status: "REVIEWING" }));
      const getAccount = vi.spyOn(persona, "getAccount");

      await expect(manteca.onboarding(account, credentialId)).rejects.toThrow("manteca user inactive");

      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(getAccount).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("unknown manteca value"), {
        level: "warning",
        fingerprint: ["{{ default }}", "user", "REVIEWING"],
        contexts: { manteca: { field: "user", value: "REVIEWING" } },
      });
    });

    it("throws when no persona account found", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(404, "USER_NF"));
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined

      await expect(manteca.onboarding(account, credentialId)).rejects.toThrow("no persona account");
    });

    it("throws when no identity document found", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(404, "USER_NF"))
        .mockResolvedValueOnce(mockFetchResponse(mockNewUserResponse));
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(mockPersonaAccount);
      vi.spyOn(persona, "getDocumentForManteca").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined

      await expect(manteca.onboarding(account, credentialId)).rejects.toThrow(
        new Error("no document", {
          cause: {
            country: mockPersonaAccount.attributes["country-code"],
            idClasses: [mockIdentityDocument.id_class.value],
          },
        }),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws when front document URL not found", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(404, "USER_NF"))
        .mockResolvedValueOnce(mockFetchResponse(mockNewUserResponse));
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(mockPersonaAccount);
      vi.spyOn(persona, "getDocumentForManteca").mockResolvedValueOnce(mockIdentityDocument);
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce({
        ...mockDocument,
        attributes: { ...mockDocument.attributes, "front-photo": null },
      });

      await expect(manteca.onboarding(account, credentialId)).rejects.toThrow("front document URL not found");
    });

    it.each(["20991231239", "20 99123123 9", String.raw`\"20991231239\"`])(
      "throws INVALID_LEGAL_ID without legal id %s",
      async (legalId) => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchError(404, "USER_NF"))
          .mockResolvedValueOnce(
            mockFetchError(
              400,
              `{"internalStatus":"BAD_REQUEST","message":"Bad request.","errors":["legalId has wrong value ${legalId}"]}`,
            ),
          );
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(mockPersonaAccount);
        vi.spyOn(persona, "getDocumentForManteca").mockResolvedValueOnce(mockIdentityDocument);

        const onboarding = manteca.onboarding(account, credentialId);

        await expect(onboarding).rejects.toThrow("invalid legal id");
        await expect(onboarding).rejects.toHaveProperty(
          "cause.cause",
          '{"internalStatus":"BAD_REQUEST","message":"Bad request.","errors":["legalId has wrong value ***"]}',
        );
      },
    );

    it.each([
      ["INACTIVE", []],
      [
        "REVIEWING",
        [
          [
            new Error("unknown manteca value"),
            {
              level: "warning",
              fingerprint: ["{{ default }}", "user", "REVIEWING"],
              contexts: { manteca: { field: "user", value: "REVIEWING" } },
            },
          ],
        ],
      ],
    ])("blocks uploads and terms for a new %s user", async (status, reports) => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(404, "USER_NF"))
        .mockResolvedValueOnce(mockFetchResponse({ user: { ...mockOnboardingUser, status } }));
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(mockPersonaAccount);
      vi.spyOn(persona, "getDocumentForManteca").mockResolvedValueOnce(mockIdentityDocument);
      const getDocument = vi.spyOn(persona, "getDocument").mockResolvedValueOnce(mockDocument);

      await expect(manteca.onboarding(account, credentialId)).rejects.toThrow("manteca user inactive");

      expect(getDocument).not.toHaveBeenCalled();
      expect(fetchSpy.mock.calls.map(([input]) => input)).toStrictEqual([
        `https://manteca.test/crypto/v2/users/${account.slice(2)}`,
        "https://manteca.test/crypto/v2/onboarding-actions/initial",
      ]);
      expect(vi.mocked(captureException).mock.calls).toStrictEqual(reports);
    });

    it("uploads documents and accepts terms on a retry for an active user that still owes its tasks", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockActiveUser, onboarding: owed }))
        .mockResolvedValueOnce(mockFetchResponse({ url: "https://presigned.url/front" }))
        .mockResolvedValueOnce(mockFetchResponse({ url: "https://presigned.url/back" }))
        .mockResolvedValueOnce(mockFetchResponse({}));
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(mockPersonaAccount);
      vi.spyOn(persona, "getDocumentForManteca").mockResolvedValueOnce(mockIdentityDocument);
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(mockDocument);

      await expect(manteca.onboarding(account, credentialId)).resolves.toBeUndefined();

      expect(fetchSpy).toHaveBeenCalledWith("https://presigned.url/front", expect.objectContaining({ method: "PUT" }));
      expect(fetchSpy).toHaveBeenCalledWith(
        "https://manteca.test/crypto/v2/onboarding-actions/accept-tyc",
        expect.objectContaining({ method: "POST" }),
      );
    });

    it("stops when initiate times out and the active user owes only optional tasks", async () => {
      const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(404, "USER_NF"))
        .mockRejectedValueOnce(timeout)
        .mockResolvedValueOnce(
          mockFetchResponse({
            ...mockActiveUser,
            onboarding: {
              IDENTITY_VALIDATION: { required: false, status: "PENDING" },
              TYC_ACCEPTANCE: { required: true, status: "COMPLETED" },
            },
          }),
        );
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(mockPersonaAccount);
      vi.spyOn(persona, "getDocumentForManteca").mockResolvedValueOnce(mockIdentityDocument);
      const getDocument = vi.spyOn(persona, "getDocument");

      await expect(manteca.onboarding(account, credentialId)).resolves.toBeUndefined();

      expect(getDocument).not.toHaveBeenCalled();
    });

    it.each(["ONBOARDING", "ACTIVE"])("uploads documents and accepts terms for a new %s user", async (status) => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(404, "USER_NF"))
        .mockResolvedValueOnce(mockFetchResponse({ user: { ...mockOnboardingUser, status, onboarding: owed } }))
        .mockResolvedValueOnce(mockFetchResponse({ url: "https://presigned.url/front" }))
        .mockResolvedValueOnce(mockFetchResponse({ url: "https://presigned.url/back" }))
        .mockResolvedValueOnce(mockFetchResponse({}));

      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(mockPersonaAccount);
      vi.spyOn(persona, "getDocumentForManteca").mockResolvedValueOnce(mockIdentityDocument);
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(mockDocument);

      await expect(manteca.onboarding(account, credentialId)).resolves.toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledWith("https://presigned.url/front", expect.objectContaining({ method: "PUT" }));
      expect(fetchSpy).toHaveBeenCalledWith("https://presigned.url/back", expect.objectContaining({ method: "PUT" }));
      expect(fetchSpy).toHaveBeenCalledWith(
        "https://manteca.test/crypto/v2/onboarding-actions/accept-tyc",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ userAnyId: account.slice(2) }) }),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it("continues onboarding when initiate times out after creating the user", async () => {
      const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(404, "USER_NF"))
        .mockRejectedValueOnce(timeout)
        .mockResolvedValueOnce(mockFetchResponse(mockOnboardingUser))
        .mockResolvedValueOnce(mockFetchResponse({ url: "https://presigned.url/front" }))
        .mockResolvedValueOnce(mockFetchResponse({ url: "https://presigned.url/back" }))
        .mockResolvedValueOnce(mockFetchResponse({}));
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(mockPersonaAccount);
      vi.spyOn(persona, "getDocumentForManteca").mockResolvedValueOnce(mockIdentityDocument);
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(mockDocument);

      await expect(manteca.onboarding(account, credentialId)).resolves.toBeUndefined();

      expect(fetchSpy).toHaveBeenNthCalledWith(
        2,
        expect.stringMatching(/\/onboarding-actions\/initial$/),
        expect.objectContaining({ method: "POST" }),
      );
      expect(fetchSpy).toHaveBeenNthCalledWith(
        3,
        expect.stringContaining(`/users/${account.slice(2)}`),
        expect.objectContaining({ method: "GET" }),
      );
      for (const side of ["FRONT", "BACK"]) {
        expect(fetchSpy).toHaveBeenCalledWith(
          expect.stringMatching(/\/onboarding-actions\/upload-identity-image$/),
          expect.objectContaining({ method: "POST", body: expect.stringContaining(`"side":"${side}"`) as never }),
        );
      }
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringMatching(/\/onboarding-actions\/accept-tyc$/),
        expect.objectContaining({ method: "POST" }),
      );
      expect(captureException).toHaveBeenCalledExactlyOnceWith(timeout, {
        level: "warning",
        fingerprint: ["{{ default }}", "manteca onboarding timeout"],
      });
    });

    it.each([
      ["no", {}],
      [
        "completed",
        {
          IDENTITY_VALIDATION: { required: true, status: "COMPLETED" },
          TYC_ACCEPTANCE: { required: true, status: "COMPLETED" },
        },
      ],
      [
        "in-progress",
        {
          IDENTITY_VALIDATION: { required: true, status: "IN_PROGRESS" },
          TYC_ACCEPTANCE: { required: true, status: "IN_PROGRESS" },
        },
      ],
    ])("stops when initiate times out and the user is already active with %s tasks", async (_, onboarding) => {
      const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(404, "USER_NF"))
        .mockRejectedValueOnce(timeout)
        .mockResolvedValueOnce(mockFetchResponse({ ...mockActiveUser, onboarding }));
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(mockPersonaAccount);
      vi.spyOn(persona, "getDocumentForManteca").mockResolvedValueOnce(mockIdentityDocument);
      const getDocument = vi.spyOn(persona, "getDocument");

      await expect(manteca.onboarding(account, credentialId)).resolves.toBeUndefined();

      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(getDocument).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(timeout, {
        level: "warning",
        fingerprint: ["{{ default }}", "manteca onboarding timeout"],
      });
    });

    it("assigns the virtual account of a new brazilian that comes back active", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(404, "USER_NF"))
        .mockResolvedValueOnce(mockFetchResponse({ user: { ...mockActiveUser, exchange: "BRAZIL" } }))
        .mockResolvedValueOnce(mockFetchError(409, JSON.stringify({ status: 409, internalStatus: "USER_STATUS" })));
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(mockPersonaAccount);
      vi.spyOn(persona, "getDocumentForManteca").mockResolvedValueOnce(mockIdentityDocument);

      await expect(manteca.onboarding(account, credentialId)).resolves.toBe("pending");
      expect(fetchSpy.mock.calls[2]?.[0]).toBe("https://manteca.test/wallet/v1/user-actions/assign-virtual-account");
    });

    it("continues when initiate times out and the read-back active user still owes its tasks", async () => {
      const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(404, "USER_NF"))
        .mockRejectedValueOnce(timeout)
        .mockResolvedValueOnce(
          mockFetchResponse({
            ...mockActiveUser,
            onboarding: {
              IDENTITY_VALIDATION: { required: true, status: "PENDING" },
              TYC_ACCEPTANCE: { required: true, status: "PENDING" },
            },
          }),
        )
        .mockResolvedValueOnce(mockFetchResponse({ url: "https://presigned.url/front" }))
        .mockResolvedValueOnce(mockFetchResponse({ url: "https://presigned.url/back" }))
        .mockResolvedValueOnce(mockFetchResponse({}));
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(mockPersonaAccount);
      vi.spyOn(persona, "getDocumentForManteca").mockResolvedValueOnce(mockIdentityDocument);
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(mockDocument);

      await expect(manteca.onboarding(account, credentialId)).resolves.toBeUndefined();

      expect(fetchSpy).toHaveBeenCalledWith(
        "https://manteca.test/crypto/v2/onboarding-actions/accept-tyc",
        expect.objectContaining({ method: "POST" }),
      );
    });

    it("throws when initiate times out and the user is inactive", async () => {
      const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(404, "USER_NF"))
        .mockRejectedValueOnce(timeout)
        .mockResolvedValueOnce(mockFetchResponse(mockInactiveUser));
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(mockPersonaAccount);
      vi.spyOn(persona, "getDocumentForManteca").mockResolvedValueOnce(mockIdentityDocument);
      const getDocument = vi.spyOn(persona, "getDocument");

      await expect(manteca.onboarding(account, credentialId)).rejects.toThrow("manteca user inactive");

      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(getDocument).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(timeout, {
        level: "warning",
        fingerprint: ["{{ default }}", "manteca onboarding timeout"],
      });
    });

    it("throws timeout when initiate times out and the read-back fails", async () => {
      const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(404, "USER_NF"))
        .mockRejectedValueOnce(timeout)
        .mockResolvedValueOnce(mockFetchError(500, "internal error"));
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(mockPersonaAccount);
      vi.spyOn(persona, "getDocumentForManteca").mockResolvedValueOnce(mockIdentityDocument);
      const getDocument = vi.spyOn(persona, "getDocument");

      await expect(manteca.onboarding(account, credentialId)).rejects.toBe(timeout);

      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(getDocument).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), {
        level: "warning",
        fingerprint: ["{{ default }}", "manteca onboarding read-back"],
      });
    });

    it("throws other initiate errors without reading the user again", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(404, "USER_NF"))
        .mockResolvedValueOnce(mockFetchError(500, "internal error"));
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(mockPersonaAccount);
      vi.spyOn(persona, "getDocumentForManteca").mockResolvedValueOnce(mockIdentityDocument);
      const getDocument = vi.spyOn(persona, "getDocument");

      await expect(manteca.onboarding(account, credentialId)).rejects.toBeInstanceOf(ServiceError);

      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(getDocument).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws non-error initiate rejections without reading the user again", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(404, "USER_NF"))
        .mockRejectedValueOnce("socket closed");
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(mockPersonaAccount);
      vi.spyOn(persona, "getDocumentForManteca").mockResolvedValueOnce(mockIdentityDocument);
      const getDocument = vi.spyOn(persona, "getDocument");

      await expect(manteca.onboarding(account, credentialId)).rejects.toBe("socket closed");

      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(getDocument).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws timeout when initiate times out without creating the user", async () => {
      const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(404, "USER_NF"))
        .mockRejectedValueOnce(timeout)
        .mockResolvedValueOnce(mockFetchError(404, "USER_NF"));
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(mockPersonaAccount);
      vi.spyOn(persona, "getDocumentForManteca").mockResolvedValueOnce(mockIdentityDocument);
      const getDocument = vi.spyOn(persona, "getDocument");

      await expect(manteca.onboarding(account, credentialId)).rejects.toBe(timeout);

      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(getDocument).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("skips initiateOnboarding for existing onboarding user", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(mockOnboardingUser))
        .mockResolvedValueOnce(mockFetchResponse({ url: "https://presigned.url/front" }))
        .mockResolvedValueOnce(mockFetchResponse({ url: "https://presigned.url/back" }))
        .mockResolvedValueOnce(mockFetchResponse({}));

      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(mockPersonaAccount);
      vi.spyOn(persona, "getDocumentForManteca").mockResolvedValueOnce(mockIdentityDocument);
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(mockDocument);

      await expect(manteca.onboarding(account, credentialId)).resolves.toBeUndefined();
    });

    describe("for an active brazilian whose wallet is onboarding", () => {
      const brazilian = {
        ...mockPersonaAccount,
        attributes: {
          ...mockPersonaAccount.attributes,
          "country-code": "BR",
          "address-street-1": "Rua Exemplo, 100",
          "address-street-2": "apto 12",
          "address-city": "São Paulo",
          "address-subdivision": "BR-SP",
          "address-postal-code": "01000-000",
        },
      };
      const wallet = {
        ...mockActiveUser,
        exchange: "BRAZIL",
        externalId: account.slice(2),
        platformStatus: { WALLET: "ONBOARDING" },
      };
      const missing = { BASIC_PERSONAL_DATA_DEFINITION_VA: { required: false, status: "PENDING" } };
      const defined = {
        BASIC_PERSONAL_DATA_DEFINITION_VA: { required: false, status: "COMPLETED" },
        EXTERNAL_LIVENESS_VALIDATION: { required: false, status: "FAILED" },
      };
      const url = "https://liveness.manteca.dev/session/9f2c1b7a3d";

      beforeEach(async () => {
        await redis.del("manteca:wallet:456");
      });

      it("gives the same link back for a while instead of asking again", async () => {
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: defined }))
          .mockResolvedValueOnce(mockFetchResponse({ url }))
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: defined }));

        await expect(manteca.onboarding(account, credentialId)).resolves.toStrictEqual({ url });
        await expect(manteca.onboarding(account, credentialId)).resolves.toStrictEqual({ url });
        expect(fetchSpy).toHaveBeenCalledTimes(3);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("sends missing personal data, then reuses the saved link", async () => {
        const saved = "https://liveness.manteca.dev/session/old";
        await redis.set("manteca:wallet:456", saved, "EX", 300);
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: missing }))
          .mockResolvedValueOnce({
            ok: true,
            status: 204,
            arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
          } as Response);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(brazilian);

        await expect(manteca.onboarding(account, credentialId)).resolves.toStrictEqual({ url: saved });
        expect(fetchSpy.mock.calls.map(([input]) => input)).toStrictEqual([
          `https://manteca.test/crypto/v2/users/${account.slice(2)}`,
          "https://manteca.test/wallet/v1/onboarding-actions/define-personal-data",
        ]);
        await expect(redis.get("manteca:wallet:456")).resolves.toBe(saved);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("asks manteca for the link when the saved one can't be read", async () => {
        const error = new Error("redis down");
        vi.spyOn(redis, "get").mockRejectedValueOnce(error);
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: defined }))
          .mockResolvedValueOnce(mockFetchResponse({ url }));

        await expect(manteca.onboarding(account, credentialId)).resolves.toStrictEqual({ url });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
          level: "warning",
          fingerprint: ["{{ default }}", "manteca-wallet-cache"],
        });
      });

      it("gives the link back when it can't be saved", async () => {
        const error = new Error("redis down");
        vi.spyOn(redis, "set").mockRejectedValueOnce(error);
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: defined }))
          .mockResolvedValueOnce(mockFetchResponse({ url }));

        await expect(manteca.onboarding(account, credentialId)).resolves.toStrictEqual({ url });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
          level: "warning",
          fingerprint: ["{{ default }}", "manteca-wallet-cache"],
        });
      });

      it("saves nothing after a link that was not ready", async () => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: defined }))
          .mockResolvedValueOnce(
            mockFetchError(409, JSON.stringify({ status: 409, internalStatus: "LIVENESS_URL_NOT_READY" })),
          );

        await expect(manteca.onboarding(account, credentialId)).resolves.toBe("not ready");
        await expect(redis.exists("manteca:wallet:456")).resolves.toBe(0);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("answers pending without a link once the liveness is done", async () => {
        await redis.set("manteca:wallet:456", url, "EX", 300);
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          mockFetchResponse({
            ...wallet,
            onboarding: {
              BASIC_PERSONAL_DATA_DEFINITION_VA: { required: false, status: "COMPLETED" },
              EXTERNAL_LIVENESS_VALIDATION: { required: false, status: "COMPLETED" },
            },
          }),
        );

        await expect(manteca.onboarding(account, credentialId)).resolves.toBe("pending");
        expect(captureException).not.toHaveBeenCalled();
      });

      it("saves nothing after a failed request", async () => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: defined }))
          .mockResolvedValueOnce(mockFetchError(500, "internal"));

        await expect(manteca.onboarding(account, credentialId)).rejects.toBeInstanceOf(ServiceError);
        await expect(redis.exists("manteca:wallet:456")).resolves.toBe(0);
      });

      it("sends the address and nationality, then returns the liveness link", async () => {
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: missing }))
          .mockResolvedValueOnce({
            ok: true,
            status: 204,
            arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
          } as Response)
          .mockResolvedValueOnce(mockFetchResponse({ url }));
        const getAccount = vi.spyOn(persona, "getAccount").mockResolvedValueOnce(brazilian);

        await expect(manteca.onboarding(account, credentialId)).resolves.toStrictEqual({ url });

        expect(getAccount).toHaveBeenCalledExactlyOnceWith(credentialId, "manteca");
        expect(fetchSpy.mock.calls[1]?.[0]).toBe(
          "https://manteca.test/wallet/v1/onboarding-actions/define-personal-data",
        );
        expect(JSON.parse(fetchSpy.mock.calls[1]?.[1]?.body as string)).toStrictEqual({
          userAnyId: account.slice(2),
          personalData: {
            nationality: "Brasil",
            address: {
              street: "Rua Exemplo",
              numeration: "100",
              postalCode: "01000000",
              locality: "São Paulo",
              province: "SP",
              floor: "",
              apartment: "apto 12",
            },
          },
        });
        expect(fetchSpy.mock.calls[2]?.[0]).toBe(
          "https://manteca.test/wallet/v1/onboarding-actions/perform-external-liveness",
        );
        expect(JSON.parse(fetchSpy.mock.calls[2]?.[1]?.body as string)).toStrictEqual({ userAnyId: account.slice(2) });
        expect(fetchSpy).toHaveBeenCalledTimes(3);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("sends a street without number as without number", async () => {
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: missing, externalId: undefined }))
          .mockResolvedValueOnce(mockFetchResponse({}))
          .mockResolvedValueOnce(mockFetchResponse({ url }));
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
          ...brazilian,
          attributes: {
            ...brazilian.attributes,
            "address-street-1": "Rua Sete de Setembro",
            "address-street-2": null,
            "address-subdivision": "SP",
          },
        });

        await expect(manteca.onboarding(account, credentialId)).resolves.toStrictEqual({ url });

        expect(JSON.parse(fetchSpy.mock.calls[1]?.[1]?.body as string)).toStrictEqual({
          userAnyId: "456",
          personalData: {
            nationality: "Brasil",
            address: {
              street: "Rua Sete de Setembro",
              numeration: "S/N",
              postalCode: "01000000",
              locality: "São Paulo",
              province: "SP",
              floor: "",
              apartment: "",
            },
          },
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        ["Rua Exemplo, 100 - apto 12", null, "Rua Exemplo", "100", "apto 12"],
        ["Rua Exemplo, nº 100", "bloco B", "Rua Exemplo", "100", "bloco B"],
        ["Av. Paulista, 1000 - Bela Vista", null, "Av. Paulista", "1000", "Bela Vista"],
        ["Rua Exemplo, 100, Bloco B", "apto 3", "Rua Exemplo", "100", "Bloco B, apto 3"],
        ["Rua 7", null, "Rua 7", "S/N", ""],
        ["Rua Exemplo, sem número", null, "Rua Exemplo, sem número", "S/N", ""],
        ["Rua 7 de Setembro, 1.234", null, "Rua 7 de Setembro", "1234", ""],
        ["Rua L, 10.000 - fundos", null, "Rua L", "10000", "fundos"],
        ["Rua Exemplo, 100/302", null, "Rua Exemplo, 100/302", "S/N", ""],
        ["Rua Exemplo, 100.5", null, "Rua Exemplo, 100.5", "S/N", ""],
        ["Rua Exemplo, 1234.567", null, "Rua Exemplo, 1234.567", "S/N", ""],
        ["Rua Exemplo, .5", null, "Rua Exemplo, .5", "S/N", ""],
        ["Rua Exemplo, 12b", null, "Rua Exemplo", "12b", ""],
        ["Rua Exemplo, 1.234a", null, "Rua Exemplo, 1.234a", "S/N", ""],
        ["Rua Exemplo, 100.", null, "Rua Exemplo", "100", ""],
        ["Rua Exemplo, 100. Apto 3", null, "Rua Exemplo", "100", "Apto 3"],
      ])("splits %s", async (line, complement, street, numeration, apartment) => {
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: missing }))
          .mockResolvedValueOnce(mockFetchResponse({}))
          .mockResolvedValueOnce(mockFetchResponse({ url }));
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
          ...brazilian,
          attributes: { ...brazilian.attributes, "address-street-1": line, "address-street-2": complement },
        });

        await expect(manteca.onboarding(account, credentialId)).resolves.toStrictEqual({ url });

        expect(JSON.parse(fetchSpy.mock.calls[1]?.[1]?.body as string)).toMatchObject({
          personalData: { address: { street, numeration, apartment } },
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("keeps going when manteca already has the personal data", async () => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: missing }))
          .mockResolvedValueOnce(mockFetchError(409, JSON.stringify({ status: 409, internalStatus: "USER_IS_ACTIVE" })))
          .mockResolvedValueOnce(mockFetchResponse({ url }));
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(brazilian);

        await expect(manteca.onboarding(account, credentialId)).resolves.toStrictEqual({ url });
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        ["a rejected request", mockFetchError(400, JSON.stringify({ status: 400, internalStatus: "INVALID_PARAMS" }))],
        ["a non-json error", mockFetchError(500, "internal")],
      ])("fails on %s while sending the personal data", async (_, response) => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: missing }))
          .mockResolvedValueOnce(response);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(brazilian);

        await expect(manteca.onboarding(account, credentialId)).rejects.toBeInstanceOf(ServiceError);
      });

      it("fails without a persona account", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: missing }));
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined

        await expect(manteca.onboarding(account, credentialId)).rejects.toThrow("no persona account");
      });

      it("returns a new liveness link once the personal data is in", async () => {
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: defined }))
          .mockResolvedValueOnce(mockFetchResponse({ url }));
        const getAccount = vi.spyOn(persona, "getAccount");

        await expect(manteca.onboarding(account, credentialId)).resolves.toStrictEqual({ url });

        expect(getAccount).not.toHaveBeenCalled();
        expect(fetchSpy).toHaveBeenCalledTimes(2);
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each(["LIVENESS_URL_NOT_READY", "LIVENESS_RESTART_FAILED"])(
        "answers not ready when manteca answers %s",
        async (internalStatus) => {
          vi.spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: defined }))
            .mockResolvedValueOnce(mockFetchError(409, JSON.stringify({ status: 409, internalStatus })));

          await expect(manteca.onboarding(account, credentialId)).resolves.toBe("not ready");
          expect(captureException).not.toHaveBeenCalled();
        },
      );

      it("reports a user manteca refuses the liveness to", async () => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: defined }))
          .mockResolvedValueOnce(mockFetchError(409, JSON.stringify({ status: 409, internalStatus: "USER_STATUS" })));

        await expect(manteca.onboarding(account, credentialId)).resolves.toBe("not ready");
        expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), { level: "warning" });
      });

      it("returns a new liveness link while the last one is in progress", async () => {
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            mockFetchResponse({
              ...wallet,
              onboarding: { ...defined, EXTERNAL_LIVENESS_VALIDATION: { required: false, status: "IN_PROGRESS" } },
            }),
          )
          .mockResolvedValueOnce(mockFetchResponse({ url }));

        await expect(manteca.onboarding(account, credentialId)).resolves.toStrictEqual({ url });
        expect(fetchSpy).toHaveBeenCalledTimes(2);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("sends the personal data again when it failed after the liveness", async () => {
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            mockFetchResponse({
              ...wallet,
              onboarding: {
                BASIC_PERSONAL_DATA_DEFINITION_VA: { required: false, status: "FAILED" },
                EXTERNAL_LIVENESS_VALIDATION: { required: false, status: "COMPLETED" },
              },
            }),
          )
          .mockResolvedValueOnce(mockFetchResponse({}));
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(brazilian);

        await expect(manteca.onboarding(account, credentialId)).resolves.toBe("pending");
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("manteca personal data failed"), {
          level: "warning",
        });
        expect(fetchSpy.mock.calls[1]?.[0]).toBe(
          "https://manteca.test/wallet/v1/onboarding-actions/define-personal-data",
        );
        expect(fetchSpy).toHaveBeenCalledTimes(2);
      });

      it.each([
        [
          "another conflict",
          mockFetchError(409, JSON.stringify({ status: 409, internalStatus: "LIVENESS_METHOD_LOCKED" })),
        ],
        ["a non-json error", mockFetchError(500, "internal")],
      ])("fails on %s while asking for the liveness link", async (_, response) => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: defined }))
          .mockResolvedValueOnce(response);

        await expect(manteca.onboarding(account, credentialId)).rejects.toBeInstanceOf(ServiceError);
      });

      it.each(["IN_PROGRESS", "COMPLETED"])("waits once the liveness is done and the data is %s", async (status) => {
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          mockFetchResponse({
            ...wallet,
            onboarding: {
              BASIC_PERSONAL_DATA_DEFINITION_VA: { required: false, status },
              EXTERNAL_LIVENESS_VALIDATION: { required: false, status: "COMPLETED" },
            },
          }),
        );

        await expect(manteca.onboarding(account, credentialId)).resolves.toBe("pending");
        expect(fetchSpy).toHaveBeenCalledOnce();
        expect(captureException).not.toHaveBeenCalled();
      });
    });

    it("sends the address of a new brazilian user", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(404, "USER_NF"))
        .mockResolvedValueOnce(mockFetchResponse({ user: { ...mockOnboardingUser, exchange: "BRAZIL" } }))
        .mockResolvedValueOnce(mockFetchResponse({ url: "https://presigned.url/front" }))
        .mockResolvedValueOnce(mockFetchResponse({ url: "https://presigned.url/back" }))
        .mockResolvedValueOnce(mockFetchResponse({}));
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
        ...mockPersonaAccount,
        attributes: {
          ...mockPersonaAccount.attributes,
          "country-code": "BR",
          "address-street-1": "Av. Paulista, 1000",
          "address-subdivision": "SP",
          "address-postal-code": "01310-100",
          "address-city": "São Paulo",
        },
      });
      vi.spyOn(persona, "getDocumentForManteca").mockResolvedValueOnce(mockIdentityDocument);
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(mockDocument);

      await expect(manteca.onboarding(account, credentialId)).resolves.toBeUndefined();

      const body = JSON.parse(fetchSpy.mock.calls[1]?.[1]?.body as string) as { personalData: { address: unknown } };
      expect(body.personalData.address).toStrictEqual({
        street: "Av. Paulista",
        numeration: "1000",
        postalCode: "01310100",
        locality: "São Paulo",
        province: "SP",
        floor: "",
        apartment: "",
      });
    });

    it("handles female sex mapping", async () => {
      const femalePersonaAccount = {
        ...mockPersonaAccount,
        attributes: {
          ...mockPersonaAccount.attributes,
          fields: { ...mockPersonaAccount.attributes.fields, sex_1: { value: "Female" as const } },
        },
      };

      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(404, "USER_NF"))
        .mockResolvedValueOnce(mockFetchResponse(mockNewUserResponse))
        .mockResolvedValueOnce(mockFetchResponse({ url: "https://presigned.url/front" }))
        .mockResolvedValueOnce(mockFetchResponse({ url: "https://presigned.url/back" }))
        .mockResolvedValueOnce(mockFetchResponse({}));

      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(femalePersonaAccount);
      vi.spyOn(persona, "getDocumentForManteca").mockResolvedValueOnce(mockIdentityDocument);
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(mockDocument);

      await manteca.onboarding(account, credentialId);

      const initiateCall = fetchSpy.mock.calls[1];
      const body = JSON.parse(initiateCall?.[1]?.body as string) as { personalData: { sex: string } };
      expect(body.personalData.sex).toBe("F");
    });

    it("handles non-binary sex mapping", async () => {
      const nonBinaryPersonaAccount = {
        ...mockPersonaAccount,
        attributes: {
          ...mockPersonaAccount.attributes,
          fields: { ...mockPersonaAccount.attributes.fields, sex_1: { value: "Prefer not to say" as const } },
        },
      };

      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(404, "USER_NF"))
        .mockResolvedValueOnce(mockFetchResponse(mockNewUserResponse))
        .mockResolvedValueOnce(mockFetchResponse({ url: "https://presigned.url/front" }))
        .mockResolvedValueOnce(mockFetchResponse({ url: "https://presigned.url/back" }))
        .mockResolvedValueOnce(mockFetchResponse({}));

      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(nonBinaryPersonaAccount);
      vi.spyOn(persona, "getDocumentForManteca").mockResolvedValueOnce(mockIdentityDocument);
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce(mockDocument);

      await manteca.onboarding(account, credentialId);

      const initiateCall = fetchSpy.mock.calls[1];
      const body = JSON.parse(initiateCall?.[1]?.body as string) as { personalData: { sex: string } };
      expect(body.personalData.sex).toBe("X");
    });
  });

  describe("lockPayment", () => {
    it("locks with the real payer as sender", async () => {
      const lock = {
        code: "fa44218d-7b3c-4a1e-bc9f-2d5e8f01c3a7",
        type: "QR3",
        companyId: "64a1b2c3d4e5f6a7b8c9d0e1",
        userId: "64a1b2c3d4e5f6a7b8c9d0e2",
        userNumberId: "12345",
        userExternalId: "ext-001",
        sender: { exchange: "ARGENTINA", legalId: "12345678", name: "JANE", surname: "DOE" },
        paymentRecipientName: "Merchant",
        paymentRecipientLegalId: "30712345678",
        paymentAssetAmount: "15000.00",
        paymentAsset: "ARS",
        paymentPrice: "1250.50",
        paymentAgainstAmount: "12.00",
        expireAt: "2026-02-21T15:30:00.000Z",
        creationTime: "2026-02-21T15:25:00.000Z",
      };
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(lock));
      const sender = { legalIdNationality: "ARGENTINA", legalId: "12345678", name: "JANE", surname: "DOE" };

      await expect(manteca.lockPayment({ paymentDestination: "qr3", against: "USDC", sender })).resolves.toStrictEqual({
        ...lock,
        sender: { legalId: "12345678" },
      });

      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://manteca.test/crypto/v2/payment-locks");
      expect(fetchSpy.mock.calls[0]?.[1]?.method).toBe("POST");
      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        paymentDestination: "qr3",
        against: "USDC",
        sender,
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      [
        "invalid amount",
        {
          internalStatus: "BAD_REQUEST",
          message: "Bad request.",
          errors: ["amount has wrong value 0.00. Value should be valid number string in range (0,9007199254740991]."],
        },
      ],
      ["invalid pay", { internalStatus: "PAYMENT_DESTINATION", message: "Payment destination seems to be invalid" }],
      ["no document", { internalStatus: "PAYER_BLOCKED", message: "Payer is blocked" }],
    ])("throws %s when manteca rejects the user input", async (code, body) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(400, JSON.stringify(body)));

      await expect(
        manteca.lockPayment({
          paymentDestination: "qr3",
          amount: "0",
          against: "USDC",
          sender: { legalIdNationality: "AR", legalId: "12345678", name: "JANE", surname: "DOE" },
        }),
      ).rejects.toThrow(new Error(code));
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["manteca", ServiceError, () => Promise.resolve(mockFetchError(500, "internal"))],
      ["network", TypeError, () => Promise.reject(new TypeError("fetch failed"))],
    ])("throws on %s errors", async (_, type, response) => {
      vi.spyOn(globalThis, "fetch").mockImplementationOnce(response);

      await expect(
        manteca.lockPayment({
          paymentDestination: "qr3",
          against: "USDC",
          sender: { legalIdNationality: "AR", legalId: "12345678", name: "JANE", surname: "DOE" },
        }),
      ).rejects.toThrow(type);
    });

    it("throws for unsupported chain id", async () => {
      chainMock.id = 1;
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(
        manteca.lockPayment({
          paymentDestination: "qr3",
          against: "USDC",
          sender: { legalIdNationality: "AR", legalId: "12345678", name: "JANE", surname: "DOE" },
        }),
      ).rejects.toThrow("not supported chain id");

      expect(captureException).toHaveBeenCalledWith(new Error("manteca not supported chain id"), {
        level: "error",
        contexts: { chain: { id: 1 } },
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  it("parses a lock without amount", async () => {
    const lock = {
      code: "",
      type: "QR3",
      companyId: "68a6270d62a6d9f582f40c00",
      userId: "6adff39f0ee31861fc20cdaf",
      userNumberId: "100114168",
      userExternalId: "Exactly-argentina",
      paymentAsset: "ARS",
      paymentAgainst: "USDC",
      paymentRecipientName: "Ricardo Fort",
      paymentRecipientLegalId: "27295426294",
      paymentAssetAmount: "0",
      paymentAgainstAmount: "0",
      expireAt: "2026-11-11T16:39:17.205-03:00",
      creationTime: "2026-11-11T16:39:17.205-03:00",
    };
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(lock));

    await expect(
      manteca.lockPayment({
        paymentDestination: "qr3manualamount", // cspell:ignore manualamount
        against: "USDC",
        sender: { legalIdNationality: "AR", legalId: "30123456", name: "Juan", surname: "Perez" },
      }),
    ).resolves.toStrictEqual({
      code: "",
      type: "QR3",
      companyId: lock.companyId,
      userId: lock.userId,
      userNumberId: "100114168",
      userExternalId: "Exactly-argentina",
      paymentRecipientName: "Ricardo Fort",
      paymentRecipientLegalId: "27295426294",
      paymentAsset: "ARS",
      paymentAssetAmount: "0",
      paymentAgainstAmount: "0",
      expireAt: lock.expireAt,
      creationTime: lock.creationTime,
    });
  });

  describe("executePayment", () => {
    const synthetic = {
      id: "6af20ec32e3420b0fdc3e1d0",
      numberId: "70009",
      externalId: "0xabc",
      status: "STARTING",
      type: "QR3_PAYMENT",
    };
    const body = {
      ...synthetic,
      userId: "6adff39f0ee31861fc20cdaf",
      userNumberId: "100114168",
      userExternalId: "Exactly-argentina",
      platform: "CRIPTO", // cspell:ignore CRIPTO
      details: {
        sender: { exchange: "ARGENTINA", legalId: "30123456", name: "JANE", surname: "DOE" },
        paymentAssetAmount: "1265.67",
        paymentAsset: "ARS",
        paymentAgainstAmount: "1.81",
        paymentAgainst: "USDC",
      },
    };

    it("executes the lock with the external id", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(body));

      await expect(manteca.executePayment("lock-code", "0xabc")).resolves.toStrictEqual(synthetic);

      expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://manteca.test/crypto/v2/synthetics/qr-payment");
      expect(fetchSpy.mock.calls[0]?.[1]?.method).toBe("POST");
      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        qrCode: "lock-code",
        externalId: "0xabc",
        disallowBalance: true,
        skipDeposit: true,
      });
    });

    it.each([
      [409, { internalStatus: "SYNTHETIC_EXISTS", message: "Synthetic exists" }],
      [400, { internalStatus: "DUPLICATE_REQUEST", message: "Same request executed too many times." }],
    ])("returns the existing synthetic on %i %o", async (status, error) => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(status, JSON.stringify(error)))
        .mockResolvedValueOnce(mockFetchResponse({ ...body, status: "COMPLETED" }));

      await expect(manteca.executePayment("lock-code", "0xabc")).resolves.toStrictEqual({
        ...synthetic,
        status: "COMPLETED",
      });

      expect(fetchSpy.mock.calls[1]?.[0]).toBe("https://manteca.test/crypto/v2/synthetics/0xabc");
      expect(fetchSpy.mock.calls[1]?.[1]?.method).toBe("GET");
    });

    it("throws when the existing synthetic is not found", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          mockFetchError(
            400,
            JSON.stringify({ internalStatus: "DUPLICATE_REQUEST", message: "Same request executed too many times." }),
          ),
        )
        .mockResolvedValueOnce(
          mockFetchError(404, JSON.stringify({ internalStatus: "SYNTHETIC_NF", message: "Synthetic not found" })),
        );

      await expect(manteca.executePayment("lock-code", "0xabc")).rejects.toThrow(ServiceError);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it("throws on other 409 errors", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          mockFetchError(409, JSON.stringify({ internalStatus: "OPERATION_BLOCKED", message: "blocked" })),
        );

      await expect(manteca.executePayment("lock-code", "0xabc")).rejects.toThrow(ServiceError);
      expect(fetchSpy).toHaveBeenCalledOnce();
    });
  });

  describe("getPaymentLock", () => {
    it("returns the lock with its sender", async () => {
      const lock = {
        code: "1389ce57-0098-443b-b833-7c1ec6757f8c",
        type: "QR3",
        companyId: "68a6270d62a6d9f582f40c00",
        userId: "6adff39f0ee31861fc20cdaf",
        userNumberId: "100114168",
        userExternalId: "Exactly-argentina",
        sender: { exchange: "ARGENTINA", legalId: "30123456", name: "Juan", surname: "Perez" },
        paymentRecipientName: "Diego Maradona", // cspell:ignore Maradona
        paymentRecipientLegalId: "20814518820",
        paymentAssetAmount: "3441.05",
        paymentAsset: "ARS",
        paymentPrice: "696.63000000",
        paymentEffectivePrice: "696.62999961",
        paymentAgainstAmount: "4.93956620",
        paymentAgainst: "USDC",
        expireAt: "2026-11-11T16:12:43.000-03:00",
        creationTime: "2026-11-11T16:07:43.634-03:00",
      };
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(lock));

      await expect(manteca.getPaymentLock(lock.code)).resolves.toStrictEqual({
        code: lock.code,
        type: "QR3",
        companyId: lock.companyId,
        userId: lock.userId,
        userNumberId: "100114168",
        userExternalId: "Exactly-argentina",
        sender: { legalId: "30123456" },
        paymentRecipientName: "Diego Maradona",
        paymentRecipientLegalId: "20814518820",
        paymentAssetAmount: "3441.05",
        paymentAsset: "ARS",
        paymentPrice: "696.63000000",
        paymentAgainstAmount: "4.93956620",
        expireAt: lock.expireAt,
        creationTime: lock.creationTime,
      });
      expect(fetchSpy.mock.calls[0]?.[0]).toBe(`https://manteca.test/crypto/v2/payment-locks/${lock.code}`);
      expect(fetchSpy.mock.calls[0]?.[1]?.method).toBe("GET");
    });

    it("returns null for an expired lock", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchError(400, JSON.stringify({ internalStatus: "EXPIRED_LOCK", message: "Expired price code." })),
      );

      await expect(manteca.getPaymentLock("lock-code")).resolves.toBeNull();
    });

    it("returns undefined for an unknown lock", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchError(404, JSON.stringify({ internalStatus: "PAYMENT_LOCK_NF" })),
      );

      await expect(manteca.getPaymentLock("lock-code")).resolves.toBeUndefined();
    });

    it("throws on other errors", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(500, "internal"));

      await expect(manteca.getPaymentLock("lock-code")).rejects.toThrow(ServiceError);
    });
  });

  describe("getSynthetic", () => {
    it("returns the synthetic by external id", async () => {
      const synthetic = {
        id: "6af4be64204ef0670ed08a32",
        numberId: "70528",
        externalId: padHex("0x4337", { size: 32 }),
        status: "ACTIVE",
        type: "QR3_PAYMENT",
      };
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...synthetic, userExternalId: "Exactly-argentina" }));

      await expect(manteca.getSynthetic(synthetic.externalId)).resolves.toStrictEqual(synthetic);
      expect(fetchSpy.mock.calls[0]?.[0]).toBe(`https://manteca.test/crypto/v2/synthetics/${synthetic.externalId}`);
    });

    it.each([
      ["PAUSED", "PAUSED", []],
      ["REVIEWING", "WAITING", [unknownStatus("REVIEWING", "REVIEWING")]],
      [7, "WAITING", [unknownStatus(7, "number")]],
      [{ toString: 1 }, "WAITING", [unknownStatus({ toString: 1 }, "object")]],
    ])("reads a %s synthetic as %s", async (status, read, reports) => {
      const synthetic = { id: "6af4be64204ef0670ed08a32", numberId: "70528", status, type: "RAMP_OPERATION" };
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(synthetic));

      await expect(manteca.getSynthetic("0xabc")).resolves.toStrictEqual({ ...synthetic, status: read });
      expect(vi.mocked(captureException).mock.calls).toStrictEqual(reports);
    });

    it("returns null when the synthetic is not found", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchError(404, JSON.stringify({ internalStatus: "SYNTHETIC_NF", message: "Synthetic not found" })),
      );

      await expect(manteca.getSynthetic("0xabc")).resolves.toBeNull();
    });

    it("throws on other errors", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(500, "internal"));

      await expect(manteca.getSynthetic("0xabc")).rejects.toThrow(ServiceError);
    });
  });

  describe("getMinimum", () => {
    it("returns the minimum order in usd", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ order: { min: "0.1", currency: "USD" } }));

      await expect(createManteca("manteca", "https://manteca.test").getMinimum()).resolves.toBe("0.1");
      expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://manteca.test/crypto/v2/info/operation-limits");
      expect(fetchSpy.mock.calls[0]?.[1]?.method).toBe("GET");
      expect(captureException).not.toHaveBeenCalled();
    });

    it("fetches the minimum again after ten minutes", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(0);
      const limits = createManteca("manteca", "https://manteca.test");
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ order: { min: "0.1", currency: "USD" } }))
        .mockResolvedValueOnce(mockFetchResponse({ order: { min: "0.2", currency: "USD" } }));

      await expect(limits.getMinimum()).resolves.toBe("0.1");
      vi.setSystemTime(10 * 60_000 - 1);
      await expect(limits.getMinimum()).resolves.toBe("0.1");
      expect(fetchSpy).toHaveBeenCalledOnce();
      vi.setSystemTime(10 * 60_000);
      await expect(limits.getMinimum()).resolves.toBe("0.2");
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(captureException).not.toHaveBeenCalled();
      vi.useRealTimers();
    });

    it("keeps the previous minimum when the refresh fails", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(0);
      const limits = createManteca("manteca", "https://manteca.test");
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ order: { min: "0.1", currency: "USD" } }))
        .mockResolvedValueOnce(mockFetchError(500, "internal"));

      await expect(limits.getMinimum()).resolves.toBe("0.1");
      vi.setSystemTime(10 * 60_000);
      await expect(limits.getMinimum()).resolves.toBe("0.1");
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), { level: "warning" });
      vi.useRealTimers();
    });

    it("drops the previous minimum an hour after the last refresh", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(0);
      const limits = createManteca("manteca", "https://manteca.test");
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ order: { min: "0.1", currency: "USD" } }))
        .mockResolvedValueOnce(mockFetchError(500, "internal"))
        .mockResolvedValueOnce(mockFetchError(500, "internal"));

      await expect(limits.getMinimum()).resolves.toBe("0.1");
      vi.setSystemTime(55 * 60_000);
      await expect(limits.getMinimum()).resolves.toBe("0.1");
      vi.setSystemTime(60 * 60_000);
      await expect(limits.getMinimum()).resolves.toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([
        [expect.any(ServiceError), { level: "warning" }],
        [expect.any(ServiceError), { level: "warning" }],
      ]);
      vi.useRealTimers();
    });

    it("warns about a minimum in another currency", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchResponse({ order: { min: "100", max: "5000000", currency: "ARS" } }),
      );

      await expect(createManteca("manteca", "https://manteca.test").getMinimum()).resolves.toBeUndefined();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("unsupported pay minimum currency"), {
        level: "warning",
        fingerprint: ["unsupported-pay-minimum-currency", "ARS"],
        contexts: { order: { currency: "ARS", min: "100" } },
      });
    });

    it("warns on errors and retries on the next call", async () => {
      const limits = createManteca("manteca", "https://manteca.test");
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(500, "internal"))
        .mockResolvedValueOnce(mockFetchResponse({ order: { min: "0.1", currency: "USD" } }));

      await expect(limits.getMinimum()).resolves.toBeUndefined();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), { level: "warning" });
      await expect(limits.getMinimum()).resolves.toBe("0.1");
    });
  });

  describe("refundPayment", () => {
    const userOpHash = padHex("0x4337", { size: 32 });
    const address = parse(Address, padHex("0xa11ce", { size: 20 }));

    const lock = { OPTIMISM: { code: "360a2f93-988a-42c6-ba07-6b6ef05c1745", cost: "0.130829" } };

    it("withdraws the paid amount from the principal account to the account", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(lock))
        .mockResolvedValueOnce(mockFetchResponse(refund))
        .mockResolvedValueOnce(mockFetchResponse(principal("1000")));

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "ARS")).resolves.toStrictEqual({
        id: refund.id,
        numberId: refund.numberId,
        userExternalId: "Exactly-argentina",
        amount: refund.amount,
        created: true,
        status: "PENDING",
      });
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://manteca.test/crypto/v2/withdraw-locks");
      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        userAnyId: "Exactly-argentina",
        asset: "USDC",
        destination: { address, network: "OPTIMISM" },
      });
      expect(fetchSpy.mock.calls[1]?.[0]).toBe("https://manteca.test/crypto/v2/withdraws");
      expect(fetchSpy.mock.calls[1]?.[1]?.method).toBe("POST");
      expect(JSON.parse(fetchSpy.mock.calls[1]?.[1]?.body as string)).toStrictEqual({
        externalId: `refund-${userOpHash}`,
        userAnyId: "Exactly-argentina",
        legalEntity: "WALLET_ARG",
        asset: "USDC",
        amount: "2.449218",
        withdrawLockCode: lock.OPTIMISM.code,
        destination: { address, network: "OPTIMISM" },
      });
      expect(fetchSpy.mock.calls[2]?.[0]).toBe("https://manteca.test/crypto/v2/user-balances/Exactly-argentina");
      expect(fetchSpy.mock.calls[2]?.[1]?.method).toBe("GET");
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["below the minimum", principal("999.999999"), "999.999999"],
      ["without usdc", principal(), "0"],
      ["without the entity", { ...mockBalanceBase, balance: { USDC: "5000" }, balances: { CRYPTO_ARG: {} } }, "0"],
      ["without entities", { ...mockBalanceBase, balance: { USDC: "5000" } }, "0"],
    ])("warns when the principal usdc is %s after the refund", async (_, balances, balance) => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(lock))
        .mockResolvedValueOnce(mockFetchResponse(refund))
        .mockResolvedValueOnce(mockFetchResponse(balances));

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "ARS")).resolves.toStrictEqual({
        id: refund.id,
        numberId: refund.numberId,
        userExternalId: "Exactly-argentina",
        amount: refund.amount,
        created: true,
        status: "PENDING",
      });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay refund balance low"), {
        level: "warning",
        contexts: { refund: { balance, userOpHash, withdraw: refund.id } },
      });
    });

    it.each([base.id, baseSepolia.id])("refunds on the BASE network on chain %i", async (id) => {
      chainMock.id = id;
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ BASE: lock.OPTIMISM }))
        .mockResolvedValueOnce(mockFetchResponse(refund))
        .mockResolvedValueOnce(mockFetchResponse(principal("1000")));

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "ARS")).resolves.toStrictEqual({
        id: refund.id,
        numberId: refund.numberId,
        userExternalId: "Exactly-argentina",
        amount: refund.amount,
        created: true,
        status: "PENDING",
      });
      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        userAnyId: "Exactly-argentina",
        asset: "USDC",
        destination: { address, network: "BASE" },
      });
      expect(JSON.parse(fetchSpy.mock.calls[1]?.[1]?.body as string)).toStrictEqual({
        externalId: `refund-${userOpHash}`,
        userAnyId: "Exactly-argentina",
        legalEntity: "WALLET_ARG",
        asset: "USDC",
        amount: "2.449218",
        withdrawLockCode: lock.OPTIMISM.code,
        destination: { address, network: "BASE" },
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws when manteca locks gas only on another network", async () => {
      chainMock.id = base.id;
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(lock));

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "ARS")).rejects.toThrow(
        "missing withdraw lock",
      );
      expect(fetchSpy).toHaveBeenCalledOnce();
    });

    it("refunds when the principal balance fails to load", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(lock))
        .mockResolvedValueOnce(mockFetchResponse(refund))
        .mockResolvedValueOnce(mockFetchError(500, "internal"));

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "ARS")).resolves.toStrictEqual({
        id: refund.id,
        numberId: refund.numberId,
        userExternalId: "Exactly-argentina",
        amount: refund.amount,
        created: true,
        status: "PENDING",
      });
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), {
        level: "error",
        contexts: { refund: { userOpHash, withdraw: refund.id } },
      });
    });

    it("warns when manteca withdraws another amount", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(lock))
        .mockResolvedValueOnce(mockFetchResponse({ ...refund, amount: "2.318389" }))
        .mockResolvedValueOnce(mockFetchResponse(principal("1000")));

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "ARS")).resolves.toStrictEqual({
        id: refund.id,
        numberId: refund.numberId,
        userExternalId: "Exactly-argentina",
        amount: "2.318389",
        created: true,
        status: "PENDING",
      });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay refund amount mismatch"), {
        level: "warning",
        contexts: { refund: { userOpHash, address, amount: "2449218", withdraw: refund.id, withdrawn: "2.318389" } },
      });
    });

    it("throws when manteca locks no gas for the network", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse({}));

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "ARS")).rejects.toThrow(
        "missing withdraw lock",
      );
      expect(fetchSpy).toHaveBeenCalledOnce();
    });

    it("returns the existing refund", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(lock))
        .mockResolvedValueOnce(
          mockFetchError(
            409,
            JSON.stringify({ internalStatus: "WITHDRAW_EXISTS", message: "Withdraw already exists." }),
          ),
        )
        .mockResolvedValueOnce(mockFetchResponse({ ...refund, status: "EXECUTED" }))
        .mockResolvedValueOnce(mockFetchResponse(principal("1000")));

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "ARS")).resolves.toStrictEqual({
        id: refund.id,
        numberId: refund.numberId,
        userExternalId: "Exactly-argentina",
        amount: refund.amount,
        created: false,
        status: "EXECUTED",
      });
      expect(fetchSpy).toHaveBeenCalledTimes(4);
      expect(fetchSpy.mock.calls[2]?.[0]).toBe(`https://manteca.test/crypto/v2/withdraws/refund-${userOpHash}`);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws when the existing refund is not found", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(lock))
        .mockResolvedValueOnce(
          mockFetchError(
            409,
            JSON.stringify({ internalStatus: "WITHDRAW_EXISTS", message: "Withdraw already exists." }),
          ),
        )
        .mockResolvedValueOnce(mockFetchError(404, JSON.stringify({ internalStatus: "WITHDRAW_NF" })));

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "ARS")).rejects.toThrow(ServiceError);
      expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    });

    it("throws no funds when the principal account can't cover the refund", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(lock))
        .mockResolvedValueOnce(
          mockFetchError(400, JSON.stringify({ internalStatus: "NO_FUNDS", message: "Insufficient funds." })),
        );

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "ARS")).rejects.toMatchObject({
        message: "no funds",
        cause: { name: "MantecaNoFunds", message: "Insufficient funds.", status: 400 },
      });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      [409, JSON.stringify({ internalStatus: "OPERATION_BLOCKED", message: "Operation blocked." })],
      [500, "internal"],
    ])("throws on %i %s", async (status, error) => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(lock))
        .mockResolvedValueOnce(mockFetchError(status, error));

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "ARS")).rejects.toThrow(ServiceError);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws when the withdraw request fails", async () => {
      const failure = new TypeError("fetch failed");
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(lock)).mockRejectedValueOnce(failure);

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "ARS")).rejects.toBe(failure);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws for unsupported chain id", async () => {
      chainMock.id = 1;
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "ARS")).rejects.toThrow(
        "not supported chain id",
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("refunds through the user and entity of a mapped currency", async () => {
      refundCurrencies.push("BRL");
      onTestFinished(() => {
        refundCurrencies.pop();
      });
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(lock))
        .mockResolvedValueOnce(mockFetchResponse({ ...refund, userExternalId: "Exactly-brazil" }))
        .mockResolvedValueOnce(
          mockFetchResponse({ ...principal("1000"), balances: { CRYPTO_GLOBAL: { USDC: "999" }, WALLET_ARG: {} } }),
        );

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "BRL")).resolves.toMatchObject({
        id: refund.id,
        userExternalId: "Exactly-brazil",
      });
      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toMatchObject({ userAnyId: "Exactly-brazil" });
      expect(JSON.parse(fetchSpy.mock.calls[1]?.[1]?.body as string)).toMatchObject({
        userAnyId: "Exactly-brazil",
        legalEntity: "CRYPTO_GLOBAL",
      });
      expect(fetchSpy.mock.calls[2]?.[0]).toBe("https://manteca.test/crypto/v2/user-balances/Exactly-brazil");
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay refund balance low"), {
        level: "warning",
        contexts: { refund: { balance: "999", userOpHash, withdraw: refund.id } },
      });
    });

    it("throws for a currency that is not refundable", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "BRL")).rejects.toThrow(
        "not supported currency",
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe("topUp", () => {
    const userOpHash = padHex("0x4337", { size: 32 });
    const collect = parse(Address, padHex("0xc0", { size: 20 }));

    it.each([
      [optimism.id, "OPTIMISM"],
      [optimismSepolia.id, "OPTIMISM"],
      [base.id, "BASE"],
      [baseSepolia.id, "BASE"],
    ])("moves the amount from the company credit to the principal account on chain %i", async (id, network) => {
      chainMock.id = id;
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(banking(collect)))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));

      await expect(
        createManteca("manteca", "https://manteca.test").topUp(userOpHash, 2_449_218n, "ARS"),
      ).resolves.toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://manteca.test/crypto/v2/company");
      expect(fetchSpy.mock.calls[1]?.[0]).toBe("https://manteca.test/crypto/v2/accounting/withdraws");
      expect(fetchSpy.mock.calls[1]?.[1]?.method).toBe("POST");
      expect(JSON.parse(fetchSpy.mock.calls[1]?.[1]?.body as string)).toStrictEqual({
        externalId: `topup-${userOpHash}`,
        group: "WALLET_ARG",
        asset: "USDC",
        amount: "2.449218",
        network,
        source: "CREDIT",
        address: collect,
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("accepts a top-up that already exists", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(banking(collect)))
        .mockResolvedValueOnce(
          mockFetchError(409, '{"internalStatus":"WITHDRAW_EXISTS","message":"Withdraw already exists."}'),
        );

      await expect(
        createManteca("manteca", "https://manteca.test").topUp(userOpHash, 2_449_218n, "ARS"),
      ).resolves.toBeUndefined();
      expectWithdraw(fetchSpy);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws a throttled top-up apart from the other errors", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(banking(collect)))
        .mockResolvedValueOnce(
          mockFetchError(
            400,
            '{"internalStatus":"DUPLICATE_REQUEST","message":"Same request executed too many times."}',
          ),
        );

      await expect(
        createManteca("manteca", "https://manteca.test").topUp(userOpHash, 2_449_218n, "ARS"),
      ).rejects.toThrow(new Error("duplicate request"));
      expectWithdraw(fetchSpy);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws a conflict that is not an existing top-up", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(banking(collect)))
        .mockResolvedValueOnce(
          mockFetchError(409, '{"internalStatus":"OPERATION_BLOCKED","message":"Withdraw blocked by compliance."}'),
        );

      await expect(
        createManteca("manteca", "https://manteca.test").topUp(userOpHash, 2_449_218n, "ARS"),
      ).rejects.toMatchObject({
        name: "MantecaOperationBlocked",
        message: "Withdraw blocked by compliance.",
        status: 409,
      });
      expectWithdraw(fetchSpy);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws a rejected top-up", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(banking(collect)))
        .mockResolvedValueOnce(mockFetchError(403, '{"internalStatus":"FORBIDDEN"}'));

      await expect(
        createManteca("manteca", "https://manteca.test").topUp(userOpHash, 2_449_218n, "ARS"),
      ).rejects.toMatchObject({
        name: "MantecaForbidden",
        message: "403",
        service: "Manteca",
        status: 403,
        cause: '{"internalStatus":"FORBIDDEN"}',
      });
      expectWithdraw(fetchSpy);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws a network failure", async () => {
      const failure = new Error("network down");
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(banking(collect)))
        .mockRejectedValueOnce(failure);

      await expect(createManteca("manteca", "https://manteca.test").topUp(userOpHash, 2_449_218n, "ARS")).rejects.toBe(
        failure,
      );
      expectWithdraw(fetchSpy);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("never withdraws without the collect address of the entity", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(banking()));

      await expect(
        createManteca("manteca", "https://manteca.test").topUp(userOpHash, 2_449_218n, "ARS"),
      ).rejects.toThrow("missing collect address");
      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("withdraws to a collect address the entity lists twice", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(banking(collect, collect.toLowerCase())))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));

      await expect(
        createManteca("manteca", "https://manteca.test").topUp(userOpHash, 2_449_218n, "ARS"),
      ).resolves.toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(fetchSpy.mock.calls[1]?.[0]).toBe("https://manteca.test/crypto/v2/accounting/withdraws");
      expect(JSON.parse(fetchSpy.mock.calls[1]?.[1]?.body as string)).toStrictEqual({
        externalId: `topup-${userOpHash}`,
        group: "WALLET_ARG",
        asset: "USDC",
        amount: "2.449218",
        network: "OPTIMISM",
        source: "CREDIT",
        address: collect,
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("ignores a collect address that is not valid", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(banking("0x1234", collect)))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));

      await expect(
        createManteca("manteca", "https://manteca.test").topUp(userOpHash, 2_449_218n, "ARS"),
      ).resolves.toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(JSON.parse(fetchSpy.mock.calls[1]?.[1]?.body as string)).toHaveProperty("address", collect);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("never withdraws when the only collect address is not valid", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(banking("0x1234")));

      await expect(
        createManteca("manteca", "https://manteca.test").topUp(userOpHash, 2_449_218n, "ARS"),
      ).rejects.toThrow("missing collect address");
      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("never withdraws when the entity lists more than one collect address", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(banking(collect, padHex("0xc1", { size: 20 }))));

      await expect(
        createManteca("manteca", "https://manteca.test").topUp(userOpHash, 2_449_218n, "ARS"),
      ).rejects.toThrow("ambiguous collect address");
      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://manteca.test/crypto/v2/company");
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws on an unsupported chain", async () => {
      chainMock.id = 1;
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(
        createManteca("manteca", "https://manteca.test").topUp(userOpHash, 2_449_218n, "ARS"),
      ).rejects.toThrow("not supported chain id");
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    function banking(...collects: string[]) {
      const acceptedNetworks = ["OPTIMISM", "BASE"];
      return {
        banking: {
          addresses: [
            { acceptedNetworks, legalEntity: "WALLET_ARG", address: padHex("0xa5", { size: 20 }), type: "SETTLEMENT" },
            { acceptedNetworks, legalEntity: "CRYPTO_GLOBAL", address: padHex("0xb1", { size: 20 }), type: "COLLECT" },
            ...collects.map((address) => ({ acceptedNetworks, legalEntity: "WALLET_ARG", address, type: "COLLECT" })),
          ],
        },
      };
    }

    function expectWithdraw(fetchSpy: { mock: { calls: unknown[][] } }) {
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(fetchSpy.mock.calls[1]?.[0]).toBe("https://manteca.test/crypto/v2/accounting/withdraws");
      expect((fetchSpy.mock.calls[1]?.[1] as RequestInit).method).toBe("POST");
      expect(JSON.parse((fetchSpy.mock.calls[1]?.[1] as RequestInit).body as string)).toStrictEqual({
        externalId: `topup-${userOpHash}`,
        group: "WALLET_ARG",
        asset: "USDC",
        amount: "2.449218",
        network: "OPTIMISM",
        source: "CREDIT",
        address: collect,
      });
    }
  });

  describe("getOwner", () => {
    const account = parse(Address, padHex("0xa11ce", { size: 20 }));

    it("reads the account that owns a virtual account", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          mockFetchResponse({ address: "a1b2", status: "ACTIVE", externalId: `${account.slice(2).toLowerCase()}-BRL` }),
        );

      await expect(manteca.getOwner("a1b2")).resolves.toBe(account);
      expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://manteca.test/wallet/v1/accounts/a1b2");
      expect(fetchSpy.mock.calls[0]?.[1]?.method).toBe("GET");
    });

    it.each([
      ["no external id", {}],
      ["an external id that is no account", { externalId: "va5-probe-ars" }],
      ["a null external id", { externalId: null }],
    ])("returns nothing for %s", async (_, body) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse({ address: "a1b2", ...body }));

      await expect(manteca.getOwner("a1b2")).resolves.toBeUndefined();
    });
  });

  describe("getTransfer", () => {
    it("reads a transfer", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ id: "64c3", to: "a1b2", type: "DEPOSIT", status: "COMPLETED" }));

      await expect(manteca.getTransfer("64c3")).resolves.toStrictEqual({ to: "a1b2" });
      expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://manteca.test/wallet/v1/transfers/64c3");
    });

    it("reads a transfer without recipient", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse({ id: "64c3", to: null, type: "DEPOSIT" }));

      await expect(manteca.getTransfer("64c3")).resolves.toStrictEqual({ to: null });
    });
  });

  describe("rampOn", () => {
    const account = parse(Address, padHex("0xa11ce", { size: 20 }));
    const synthetic = {
      id: "synthetic456",
      numberId: "2401",
      externalId: "transfer-64c3",
      status: "STARTING",
      type: "RAMP_OPERATION",
    };

    it.each([
      [optimism.id, "OPTIMISM", "BRL", true],
      [base.id, "BASE", "ARS", false],
    ])("converts a deposit on chain %i to usdc in the account", async (id, network, against, isNational) => {
      chainMock.id = id;
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(synthetic));

      await expect(manteca.rampOn(account, "12345678909", "64c3", against, "150.00")).resolves.toStrictEqual(synthetic);
      expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://manteca.test/crypto/v2/synthetics/ramp-on");
      expect(fetchSpy.mock.calls[0]?.[1]?.method).toBe("POST");
      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        externalId: "transfer-64c3",
        userAnyId: account.slice(2),
        asset: "USDC",
        against,
        againstAmount: "150.00",
        balanceSource: "VIRTUAL_ACCOUNT",
        destination: {
          address: account,
          network,
          declaration: {
            ownerCategory: "NON_VASP", // cspell:ignore VASP
            type: "SELF_CUSTODY",
            holder: { personType: "REAL", isNational, legalId: "12345678909" },
          },
        },
      });
    });

    it("throws on an unsupported chain", async () => {
      chainMock.id = 1;
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(manteca.rampOn(account, "12345678909", "64c3", "BRL", "150.00")).rejects.toThrow(
        "not supported chain id",
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it.each([
      [409, { internalStatus: "SYNTHETIC_EXISTS", message: "Synthetic exists" }],
      [400, { internalStatus: "DUPLICATE_REQUEST", message: "Same request executed too many times." }],
    ])("returns the existing conversion on %i %o", async (status, error) => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(status, JSON.stringify(error)))
        .mockResolvedValueOnce(mockFetchResponse({ ...synthetic, status: "COMPLETED" }));

      await expect(manteca.rampOn(account, "12345678909", "64c3", "BRL", "150.00")).resolves.toStrictEqual({
        ...synthetic,
        status: "COMPLETED",
      });
      expect(fetchSpy.mock.calls[1]?.[0]).toBe("https://manteca.test/crypto/v2/synthetics/transfer-64c3");
      expect(fetchSpy.mock.calls[1]?.[1]?.method).toBe("GET");
    });

    it("throws when the existing conversion is not found", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          mockFetchError(409, JSON.stringify({ internalStatus: "SYNTHETIC_EXISTS", message: "Synthetic exists" })),
        )
        .mockResolvedValueOnce(
          mockFetchError(404, JSON.stringify({ internalStatus: "SYNTHETIC_NF", message: "Synthetic not found" })),
        );

      await expect(manteca.rampOn(account, "12345678909", "64c3", "BRL", "150.00")).rejects.toThrow(ServiceError);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it.each([
      [400, "MIN_SIZE", "invalid order size"],
      [400, "NO_FUNDS", "no funds"],
      [400, "BLOCKED_UIF", "blocked uif"],
      [409, "OPERATION_BLOCKED", "operation blocked"],
      [400, "USER_BLOCKED", "user blocked"],
      [400, "USER_NEEDS_EXTRA_DOC", "user needs extra doc"],
    ])("maps a %i %s rejection", async (status, internalStatus, code) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchError(status, JSON.stringify({ internalStatus, message: "rejected" })),
      );

      await expect(manteca.rampOn(account, "12345678909", "64c3", "BRL", "1.00")).rejects.toThrow(new Error(code));
    });

    it.each([
      [400, JSON.stringify({ internalStatus: "INVALID_REQUEST", message: "bad request" })],
      [429, JSON.stringify({ internalStatus: "TOO_MANY_REQUESTS", message: "slow down" })],
      [500, ""],
    ])("rethrows a %i error", async (status, body) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(status, body));

      await expect(manteca.rampOn(account, "12345678909", "64c3", "BRL", "150.00")).rejects.toThrow(ServiceError);
    });

    it("rethrows a network error", async () => {
      const error = new Error("network down");
      vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(error);

      await expect(manteca.rampOn(account, "12345678909", "64c3", "BRL", "150.00")).rejects.toBe(error);
    });
  });

  describe("getRampSynthetic", () => {
    it("reads a stage with null deposit ids", async () => {
      vi.mocked(captureException).mockClear();
      const synthetic = {
        id: "6b116d3d5a21fdb97b14b78d",
        userExternalId: "rampoff", // cspell:ignore rampoff
        userNumberId: "100117212",
        stages: { "1": { stageType: "DEPOSIT", legalEntity: "CRYPTO_ARG", depositIds: null } },
      };
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(synthetic));

      await expect(manteca.getRampSynthetic(synthetic.id)).resolves.toStrictEqual({ ...synthetic, details: {} });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("reads null optional fields", async () => {
      const synthetic = {
        id: "6b116d3d5a21fdb97b14b78d",
        userExternalId: "rampoff", // cspell:ignore rampoff
        userNumberId: "100117212",
        stages: {
          "4": {
            stageType: "REFUND",
            legalEntity: null,
            assetToRefund: null,
            amountToRefund: null,
            internalRefund: null,
          },
        },
      };
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(synthetic));

      await expect(manteca.getRampSynthetic(synthetic.id)).resolves.toStrictEqual({ ...synthetic, details: {} });
    });

    it("reads the stages of a synthetic", async () => {
      const synthetic = {
        id: "6b116d3d5a21fdb97b14b78d",
        userExternalId: "rampoff", // cspell:ignore rampoff
        userNumberId: "100117212",
        details: { assetAmountOperated: "1.00000000", againstAmountOperated: "1455.00" },
        stages: {
          "1": { stageType: "DEPOSIT", legalEntity: "CRYPTO_ARG", depositIds: ["6b116e825a21fdb97b14badf"] },
          "2": { stageType: "ORDER", legalEntity: "CRYPTO_ARG", against: "ARS" },
          "4": { stageType: "REFUND", assetToRefund: "USDC", amountToRefund: "1.00000000" },
        },
      };
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(synthetic));

      await expect(manteca.getRampSynthetic(synthetic.id)).resolves.toStrictEqual(synthetic);
      expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://manteca.test/crypto/v2/synthetics/6b116d3d5a21fdb97b14b78d");
      expect(fetchSpy.mock.calls[0]?.[1]?.method).toBe("GET");
    });
  });

  describe("getDeposit", () => {
    it("reads a null network", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse({ network: null }));

      await expect(manteca.getDeposit("6b116e825a21fdb97b14badf")).resolves.toStrictEqual({ network: null });
    });

    it("reads the network of a deposit", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ id: "6b116e825a21fdb97b14badf", network: "BASE" }));

      await expect(manteca.getDeposit("6b116e825a21fdb97b14badf")).resolves.toStrictEqual({ network: "BASE" });
      expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://manteca.test/crypto/v2/deposits/6b116e825a21fdb97b14badf");
      expect(fetchSpy.mock.calls[0]?.[1]?.method).toBe("GET");
    });
  });

  describe("getRefund", () => {
    const userOpHash = padHex("0x4337", { size: 32 });

    it("returns the refund of the user operation", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...refund, status: "EXECUTED" }));

      await expect(manteca.getRefund(userOpHash)).resolves.toStrictEqual({
        id: refund.id,
        numberId: refund.numberId,
        userExternalId: "Exactly-argentina",
        amount: refund.amount,
        status: "EXECUTED",
      });
      expect(fetchSpy.mock.calls[0]?.[0]).toBe(`https://manteca.test/crypto/v2/withdraws/refund-${userOpHash}`);
      expect(fetchSpy.mock.calls[0]?.[1]?.method).toBe("GET");
    });

    it("returns null when there is no refund", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchError(404, JSON.stringify({ internalStatus: "WITHDRAW_NF", message: "Withdraw not found." })),
      );

      await expect(manteca.getRefund(userOpHash)).resolves.toBeNull();
    });

    it("throws on other errors", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(500, "internal"));

      await expect(manteca.getRefund(userOpHash)).rejects.toThrow(ServiceError);
    });
  });

  describe("getTopUp", () => {
    const userOpHash = padHex("0x4337", { size: 32 });

    it("returns the top-up of the user operation", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchResponse({
          id: "6b11ac455a21fdb97b156746",
          numberId: "100073431",
          network: "BASE",
          networkId: "100029562",
          userId: "",
          legalEntity: "WALLET_ARG",
          status: "CANCELLED",
          asset: "USDC",
          amount: "2.449218",
          filledAmount: "2.449218",
          destination: padHex("0xc0", { size: 20 }),
          externalId: `topup-${userOpHash}`,
        }),
      );

      await expect(manteca.getTopUp(userOpHash)).resolves.toStrictEqual({
        id: "6b11ac455a21fdb97b156746",
        numberId: "100073431",
        amount: "2.449218",
        status: "CANCELLED",
      });
      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(fetchSpy.mock.calls[0]?.[0]).toBe(`https://manteca.test/crypto/v2/withdraws/topup-${userOpHash}`);
      expect(fetchSpy.mock.calls[0]?.[1]?.method).toBe("GET");
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns null when there is no top-up", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchError(404, '{"internalStatus":"WITHDRAW_NF","message":"Withdraw not found"}'),
      );

      await expect(manteca.getTopUp(userOpHash)).resolves.toBeNull();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws on other errors", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(500, "internal"));

      await expect(manteca.getTopUp(userOpHash)).rejects.toThrow(ServiceError);
      expect(captureException).not.toHaveBeenCalled();
    });
  });

  describe("getSettlement", () => {
    it("returns the evm settlement address of the entity and memoizes the company", async () => {
      const evm = ["ETHEREUM", "OPTIMISM", "BASE"];
      const settlements = createManteca("manteca", "https://manteca.test");
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchResponse({
          id: "68a6270d62a6d9f582f40c00",
          banking: {
            addresses: [
              {
                acceptedNetworks: ["TRON"],
                legalEntity: "WALLET_ARG",
                address: "TD5SNtuAf2gCcbzcwBtHyYwGcfuSfJJxY3",
                type: "SETTLEMENT",
              }, // cspell:ignore TD5SNtuAf2gCcbzcwBtHyYwGcfuSfJJxY3
              {
                acceptedNetworks: evm,
                legalEntity: "WALLET_ARG",
                address: padHex("0xc0", { size: 20 }),
                type: "COLLECT",
              },
              {
                acceptedNetworks: evm,
                legalEntity: "WALLET_ARG",
                address: padHex("0xa5", { size: 20 }),
                type: "SETTLEMENT",
              },
              {
                acceptedNetworks: evm,
                legalEntity: "CRYPTO_GLOBAL",
                address: padHex("0xb1", { size: 20 }),
                type: "SETTLEMENT",
              },
            ],
          },
        }),
      );

      await expect(settlements.getSettlements()).resolves.toStrictEqual({
        ARS: [parse(Address, padHex("0xa5", { size: 20 }))],
        BRL: [parse(Address, padHex("0xb1", { size: 20 }))],
      });
      await expect(settlements.getSettlement("ARS")).resolves.toBe(parse(Address, padHex("0xa5", { size: 20 })));
      await expect(settlements.getSettlement("BRL")).resolves.toBe(parse(Address, padHex("0xb1", { size: 20 })));
      await expect(settlements.getSettlement("USD")).rejects.toThrow("not supported currency");
      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://manteca.test/crypto/v2/company");
    });

    it("skips an entity without evm settlement and retries the company after a failure", async () => {
      const settlements = createManteca("manteca", "https://manteca.test");
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(500, "internal"))
        .mockResolvedValueOnce(
          mockFetchResponse({
            banking: {
              addresses: [
                {
                  acceptedNetworks: ["OPTIMISM"],
                  legalEntity: "CRYPTO_GLOBAL",
                  address: padHex("0xb1", { size: 20 }),
                  type: "SETTLEMENT",
                },
              ],
            },
          }),
        );

      await expect(settlements.getSettlements()).rejects.toThrow(ServiceError);
      await expect(settlements.getSettlements()).resolves.toStrictEqual({
        BRL: [parse(Address, padHex("0xb1", { size: 20 }))],
      });
      await expect(settlements.getSettlement("ARS")).rejects.toThrow("not supported currency");
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("skips settlements that do not list the network of the chain", async () => {
      const settlements = createManteca("manteca", "https://manteca.test");
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchResponse({
          banking: {
            addresses: [
              {
                acceptedNetworks: ["ETHEREUM", "BASE"],
                legalEntity: "WALLET_ARG",
                address: padHex("0xa4", { size: 20 }),
                type: "SETTLEMENT",
              },
              { legalEntity: "WALLET_ARG", address: padHex("0xa3", { size: 20 }), type: "SETTLEMENT" },
              {
                acceptedNetworks: ["OPTIMISM"],
                legalEntity: "WALLET_ARG",
                address: padHex("0xa5", { size: 20 }),
                type: "SETTLEMENT",
              },
              {
                acceptedNetworks: ["BASE"],
                legalEntity: "CRYPTO_GLOBAL",
                address: padHex("0xb1", { size: 20 }),
                type: "SETTLEMENT",
              },
            ],
          },
        }),
      );

      await expect(settlements.getSettlements()).resolves.toStrictEqual({
        ARS: [parse(Address, padHex("0xa5", { size: 20 }))],
      });
    });

    it("lists every settlement of the entity and picks the first one to pay", async () => {
      const settlements = createManteca("manteca", "https://manteca.test");
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchResponse({
          banking: {
            addresses: (["0xa5", "0xa6"] as const).map((address) => ({
              acceptedNetworks: ["OPTIMISM"],
              legalEntity: "WALLET_ARG",
              address: padHex(address, { size: 20 }),
              type: "SETTLEMENT",
            })),
          },
        }),
      );

      await expect(settlements.getSettlements()).resolves.toStrictEqual({
        ARS: [parse(Address, padHex("0xa5", { size: 20 })), parse(Address, padHex("0xa6", { size: 20 }))],
      });
      await expect(settlements.getSettlement("ARS")).resolves.toBe(parse(Address, padHex("0xa5", { size: 20 })));
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([base.id, baseSepolia.id])("picks the settlements that list BASE on chain %i", async (id) => {
      chainMock.id = id;
      const settlements = createManteca("manteca", "https://manteca.test");
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchResponse({
          banking: {
            addresses: [
              {
                acceptedNetworks: ["OPTIMISM"],
                legalEntity: "WALLET_ARG",
                address: padHex("0xa5", { size: 20 }),
                type: "SETTLEMENT",
              },
              {
                acceptedNetworks: ["ETHEREUM", "BASE"],
                legalEntity: "WALLET_ARG",
                address: padHex("0xa4", { size: 20 }),
                type: "SETTLEMENT",
              },
              {
                acceptedNetworks: ["BASE"],
                legalEntity: "CRYPTO_GLOBAL",
                address: padHex("0xb1", { size: 20 }),
                type: "SETTLEMENT",
              },
            ],
          },
        }),
      );

      await expect(settlements.getSettlements()).resolves.toStrictEqual({
        ARS: [parse(Address, padHex("0xa4", { size: 20 }))],
        BRL: [parse(Address, padHex("0xb1", { size: 20 }))],
      });
    });

    it("returns no settlements on an unsupported chain", async () => {
      chainMock.id = 1;
      const settlements = createManteca("manteca", "https://manteca.test");
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(company(padHex("0xa5", { size: 20 })));

      await expect(settlements.getSettlements()).resolves.toStrictEqual({});
    });

    it("fetches the company again after ten minutes", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(0);
      const settlements = createManteca("manteca", "https://manteca.test");
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(company(padHex("0xa5", { size: 20 })))
        .mockResolvedValueOnce(company(padHex("0xa6", { size: 20 })));

      await expect(settlements.getSettlements()).resolves.toStrictEqual({
        ARS: [parse(Address, padHex("0xa5", { size: 20 }))],
      });
      vi.setSystemTime(10 * 60_000 - 1);
      await expect(settlements.getSettlements()).resolves.toStrictEqual({
        ARS: [parse(Address, padHex("0xa5", { size: 20 }))],
      });
      expect(fetchSpy).toHaveBeenCalledOnce();
      vi.setSystemTime(10 * 60_000);
      await expect(settlements.getSettlements()).resolves.toStrictEqual({
        ARS: [parse(Address, padHex("0xa6", { size: 20 }))],
      });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(fetchSpy.mock.calls.map(([url]) => url)).toStrictEqual([
        "https://manteca.test/crypto/v2/company",
        "https://manteca.test/crypto/v2/company",
      ]);
      expect(captureException).not.toHaveBeenCalled();
      vi.useRealTimers();
    });

    it("keeps the previous company when the refresh fails", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(0);
      const settlements = createManteca("manteca", "https://manteca.test");
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(company(padHex("0xa5", { size: 20 })))
        .mockResolvedValueOnce(mockFetchError(500, "internal"));

      await settlements.getSettlements();
      vi.setSystemTime(10 * 60_000);
      await expect(settlements.getSettlements()).resolves.toStrictEqual({
        ARS: [parse(Address, padHex("0xa5", { size: 20 }))],
      });
      vi.setSystemTime(20 * 60_000 - 1);
      await expect(settlements.getSettlements()).resolves.toStrictEqual({
        ARS: [parse(Address, padHex("0xa5", { size: 20 }))],
      });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), { level: "warning" });
      vi.useRealTimers();
    });

    it("drops the previous company an hour after the last refresh", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(0);
      const settlements = createManteca("manteca", "https://manteca.test");
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(company(padHex("0xa5", { size: 20 })))
        .mockResolvedValueOnce(mockFetchError(500, "internal"))
        .mockResolvedValueOnce(mockFetchError(500, "internal"));

      await settlements.getSettlements();
      vi.setSystemTime(55 * 60_000);
      await expect(settlements.getSettlements()).resolves.toStrictEqual({
        ARS: [parse(Address, padHex("0xa5", { size: 20 }))],
      });
      vi.setSystemTime(60 * 60_000);
      await expect(settlements.getSettlements()).rejects.toThrow(ServiceError);
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), { level: "warning" });
      vi.useRealTimers();
    });
  });

  describe("getPayCountries", () => {
    it("returns the countries of the active principals", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
        principals([
          { externalId: "Exactly-argentina", status: "ACTIVE" },
          { externalId: "Exactly-brazil", status: "ACTIVE" },
          { externalId: "Exactly-venezuela", status: "ONBOARDING" },
          { externalId: "Exactly-peru", status: "INACTIVE" },
        ]),
      );

      await expect(createManteca("manteca", "https://manteca.test").getPayCountries()).resolves.toStrictEqual([
        "AR",
        "BR",
      ]);
      const urls = fetchSpy.mock.calls.map(([url]) => fetchURL(url));
      expect(urls.every(({ pathname }) => pathname === "/crypto/v2/users")).toBe(true);
      expect(urls.every(({ searchParams }) => !searchParams.has("status"))).toBe(true);
      expect(urls.every(({ href }) => href.length < 4096)).toBe(true);
      const ids = urls.flatMap(({ searchParams }) => searchParams.getAll("userAnyId"));
      expect(ids).toHaveLength(new Set(rawTimeZones.map(({ countryName }) => countryName)).size);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toStrictEqual(
        expect.arrayContaining(["Exactly-argentina", "Exactly-brazil", "Exactly-venezuela", "Exactly-united-states"]),
      );
      expect(fetchSpy.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["a user that is not a principal", { externalId: "Exactly-mars", status: "ACTIVE" }],
      ["a user without external id", { status: "ACTIVE" }],
    ])("rejects %s", async (_, user) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(mockFetchResponse({ data: [user] }));

      await expect(createManteca("manteca", "https://manteca.test").getPayCountries()).rejects.toThrow(ValiError);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns no countries when every principal is inactive", async () => {
      vi.spyOn(globalThis, "fetch").mockImplementation(
        principals([
          { externalId: "Exactly-argentina", status: "INACTIVE" },
          { externalId: "Exactly-brazil", status: "ONBOARDING" },
        ]),
      );

      await expect(createManteca("manteca", "https://manteca.test").getPayCountries()).resolves.toStrictEqual([]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("rejects an unknown principal status", async () => {
      vi.spyOn(globalThis, "fetch").mockImplementation(
        principals([{ externalId: "Exactly-argentina", status: "PAUSED" }]),
      );

      await expect(createManteca("manteca", "https://manteca.test").getPayCountries()).rejects.toThrow(ValiError);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("rejects an answer without principals", async () => {
      vi.spyOn(globalThis, "fetch").mockImplementation(principals([]));

      await expect(createManteca("manteca", "https://manteca.test").getPayCountries()).rejects.toThrow(
        "unexpected manteca principals",
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it("fetches the countries again after ten minutes", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(0);
      const countries = createManteca("manteca", "https://manteca.test");
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(principals([{ externalId: "Exactly-argentina", status: "ACTIVE" }]));

      await expect(countries.getPayCountries()).resolves.toStrictEqual(["AR"]);
      const calls = fetchSpy.mock.calls.length;
      vi.setSystemTime(10 * 60_000 - 1);
      await expect(countries.getPayCountries()).resolves.toStrictEqual(["AR"]);
      expect(fetchSpy).toHaveBeenCalledTimes(calls);
      fetchSpy.mockImplementation(
        principals([
          { externalId: "Exactly-argentina", status: "ACTIVE" },
          { externalId: "Exactly-venezuela", status: "ACTIVE" },
        ]),
      );
      vi.setSystemTime(10 * 60_000);
      await expect(countries.getPayCountries()).resolves.toStrictEqual(["AR", "VE"]);
      expect(fetchSpy).toHaveBeenCalledTimes(2 * calls);
      expect(captureException).not.toHaveBeenCalled();
      vi.useRealTimers();
    });

    it("retries the countries 30 seconds after a failed first fetch", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(0);
      const countries = createManteca("manteca", "https://manteca.test");
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(mockFetchError(500, "internal"));

      await expect(countries.getPayCountries()).rejects.toThrow(ServiceError);
      const calls = fetchSpy.mock.calls.length;
      fetchSpy.mockImplementation(principals([{ externalId: "Exactly-argentina", status: "ACTIVE" }]));
      vi.setSystemTime(30_000 - 1);
      await expect(countries.getPayCountries()).rejects.toThrow(ServiceError);
      expect(fetchSpy).toHaveBeenCalledTimes(calls);
      vi.setSystemTime(30_000);
      await expect(countries.getPayCountries()).resolves.toStrictEqual(["AR"]);
      expect(captureException).not.toHaveBeenCalled();
      vi.useRealTimers();
    });

    it("keeps the previous countries when the refresh fails, for an hour", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(0);
      const countries = createManteca("manteca", "https://manteca.test");
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(principals([{ externalId: "Exactly-argentina", status: "ACTIVE" }]));

      await countries.getPayCountries();
      fetchSpy.mockResolvedValue(mockFetchError(500, "internal"));
      vi.setSystemTime(55 * 60_000);
      await expect(countries.getPayCountries()).resolves.toStrictEqual(["AR"]);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), { level: "warning" });
      vi.setSystemTime(60 * 60_000);
      await expect(countries.getPayCountries()).rejects.toThrow(ServiceError);
      vi.useRealTimers();
    });
  });

  describe("payCountry", () => {
    it("maps every pay currency to its country", () => {
      expect(payCurrencies.map((currency) => payCountry(currency))).toStrictEqual(["AR", "BR"]);
    });
  });

  describe("payDocument", () => {
    it.each([
      ["an argentine id in argentina", [document("pp", "AR"), document("id", "AR")], "AR", ["id-AR", "AR"]],
      ["a brazilian id in argentina", [document("pp", "AR"), document("id", "BR")], "AR", ["id-BR", "BR"]],
      [
        "an argentine id before a newer foreign one in argentina",
        [document("id", "AR"), document("id", "UY")],
        "AR",
        ["id-AR", "AR"],
      ],
      ["the newest foreign id elsewhere", [document("id", "AR"), document("id", "UY")], "VE", ["id-UY", "UY"]],
      ["a foreign passport in argentina", [document("pp", "US")], "AR", ["pp-US", "US"]],
      ["an argentine passport outside argentina", [document("pp", "AR")], "BR", ["pp-AR", "AR"]],
      ["an id before a passport", [document("pp", "PT"), document("id", "AR")], "BR", ["id-AR", "AR"]],
      ["a passport without an id", [document("pp", "PT")], "BR", ["pp-PT", "PT"]],
      ["the newest passport", [document("pp", "PT", "old"), document("pp", "PT", "new")], "BR", ["new", "PT"]],
      ["a brazilian id in brazil", [document("id", "BR")], "BR", undefined],
      ["a brazilian id elsewhere", [document("id", "BR")], "VE", ["id-BR", "BR"]],
      ["no documents", [], "VE", undefined],
    ] as const)("picks for %s", (_, documents, country, expected) => {
      expect(payDocument(documents, country)).toStrictEqual(
        expected && { legalId: expected[0], legalIdNationality: expected[1] },
      );
    });

    it.each([
      [
        "an argentine id for brazil and argentina",
        [document("id", "PT"), document("id", "AR")],
        ["BR", "AR"],
        ["id-AR", "AR"],
      ],
      ["no argentine passport for argentina", [document("pp", "AR")], ["BR", "AR"], undefined],
      ["no brazilian id for argentina and brazil", [document("id", "BR")], ["AR", "BR"], undefined],
      ["a foreign passport for argentina and brazil", [document("pp", "PT")], ["AR", "BR"], ["pp-PT", "PT"]],
      ["no brazilian id for brazil", [document("id", "BR"), document("pp", "PT")], ["VE", "BR"], ["pp-PT", "PT"]],
    ] as const)("picks across countries %s", (_, documents, countries, expected) => {
      expect(payDocument(documents, ...countries)).toStrictEqual(
        expected && { legalId: expected[0], legalIdNationality: expected[1] },
      );
    });
  });

  describe("nonce key", () => {
    it("decodes the lock code of an onchain nonce", () => {
      expect(decodeNonceKey(hexToBigInt("0x6578610000000000dd1f1124a4c64601a509849e3ab0b8e50000000000000000"))).toBe(
        "dd1f1124-a4c6-4601-a509-849e3ab0b8e5",
      );
    });

    it("encodes the lock code after the tag", () => {
      expect(encodeNonceKey("dd1f1124-a4c6-4601-a509-849e3ab0b8e5")).toBe(
        "0x6578610000000000dd1f1124a4c64601a509849e3ab0b8e5",
      );
      expect(decodeNonceKey((hexToBigInt(encodeNonceKey("8d0f05d6-fb17-4adc-8003-de9a0ec9c77a")) << 64n) | 7n)).toBe(
        "8d0f05d6-fb17-4adc-8003-de9a0ec9c77a",
      );
    });

    it("rejects a code that is not an uuid", () => {
      expect(() => encodeNonceKey("qr3")).toThrow();
    });

    it.each([
      ["the default key", 5n],
      ["a key without tag", hexToBigInt("0x0000000000000000dd1f1124a4c64601a509849e3ab0b8e50000000000000000")],
      ["another tag", hexToBigInt("0x6578612d71720001dd1f1124a4c64601a509849e3ab0b8e50000000000000000")],
    ])("ignores %s", (_, nonce) => {
      expect(decodeNonceKey(nonce)).toBeUndefined();
    });
  });

  describe("uploadIdentityFile", () => {
    it("retries file upload on failure and succeeds", async () => {
      let forwardAttempt = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes("upload-identity-image")) {
          return Promise.resolve(mockFetchResponse({ url: "https://presigned.url/upload" }));
        }
        if (url === "https://example.com/document.jpg") {
          return Promise.resolve({
            ok: true,
            status: 200,
            body: new ReadableStream(),
            headers: new Headers({ "content-type": "image/jpeg", "content-length": "1000" }),
          } as Response);
        }
        if (url === "https://presigned.url/upload") {
          forwardAttempt++;
          if (forwardAttempt < 2) {
            return Promise.resolve({
              ok: false,
              status: 500,
              statusText: "Internal Server Error",
              text: () => Promise.resolve("server error"),
            } as Response);
          }
          return Promise.resolve({ ok: true, status: 200 } as Response);
        }
        return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve("") } as Response);
      });

      await manteca.uploadIdentityFile("user-123", "FRONT", "document.jpg", "https://example.com/document.jpg");

      expect(forwardAttempt).toBe(2);
    });

    it("throws after max retries exceeded", async () => {
      let forwardAttempt = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes("upload-identity-image")) {
          return Promise.resolve(mockFetchResponse({ url: "https://presigned.url/upload" }));
        }
        if (url === "https://example.com/document.jpg") {
          return Promise.resolve({
            ok: true,
            status: 200,
            body: new ReadableStream(),
            headers: new Headers({ "content-type": "image/jpeg" }),
          } as Response);
        }
        if (url === "https://presigned.url/upload") {
          forwardAttempt++;
          return Promise.resolve({
            ok: false,
            status: 500,
            statusText: "Internal Server Error",
            text: () => Promise.resolve("server error"),
          } as Response);
        }
        return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve("") } as Response);
      });

      await expect(
        manteca.uploadIdentityFile("user-123", "FRONT", "document.jpg", "https://example.com/document.jpg"),
      ).rejects.toThrow("Destination upload failed");

      expect(forwardAttempt).toBe(3);
    });

    it("retries when fetch throws an error", async () => {
      let forwardAttempt = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes("upload-identity-image")) {
          return Promise.resolve(mockFetchResponse({ url: "https://presigned.url/upload" }));
        }
        if (url === "https://example.com/document.jpg") {
          return Promise.resolve({
            ok: true,
            status: 200,
            body: new ReadableStream(),
            headers: new Headers({ "content-type": "image/jpeg" }),
          } as Response);
        }
        if (url === "https://presigned.url/upload") {
          forwardAttempt++;
          if (forwardAttempt < 2) return Promise.reject(new Error("fetch error"));
          return Promise.resolve({ ok: true, status: 200 } as Response);
        }
        return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve("") } as Response);
      });

      await manteca.uploadIdentityFile("user-123", "FRONT", "document.jpg", "https://example.com/document.jpg");

      expect(forwardAttempt).toBe(2);
    });

    it("retries when presigned URL request fails", async () => {
      let presignedAttempt = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes("upload-identity-image")) {
          presignedAttempt++;
          if (presignedAttempt < 2) {
            return Promise.resolve({
              ok: false,
              status: 500,
              statusText: "Internal Server Error",
              text: () => Promise.resolve("presigned url error"),
            } as Response);
          }
          return Promise.resolve(mockFetchResponse({ url: "https://presigned.url/upload" }));
        }
        if (url === "https://example.com/document.jpg") {
          return Promise.resolve({
            ok: true,
            status: 200,
            body: new ReadableStream(),
            headers: new Headers({ "content-type": "image/jpeg" }),
          } as Response);
        }
        if (url === "https://presigned.url/upload") {
          return Promise.resolve({ ok: true, status: 200 } as Response);
        }
        return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve("") } as Response);
      });

      await manteca.uploadIdentityFile("user-123", "FRONT", "document.jpg", "https://example.com/document.jpg");

      expect(presignedAttempt).toBe(2);
    });
  });
});

const mockUserBase = {
  id: "123",
  numberId: "456",
  type: "INDIVIDUAL" as const,
  exchange: "ARGENTINA" as const,
  onboarding: {},
  creationTime: "2024-01-01T00:00:00Z",
  updatedAt: "2024-01-01T00:00:00Z",
};

const mockActiveUser = { ...mockUserBase, status: "ACTIVE" as const };
const mockInactiveUser = { ...mockUserBase, status: "INACTIVE" as const };
const mockOnboardingUser = { ...mockUserBase, status: "ONBOARDING" as const };
const owed = {
  IDENTITY_VALIDATION: { required: true, status: "PENDING" },
  TYC_ACCEPTANCE: { required: true, status: "PENDING" },
};
const mockNewUserResponse = { user: mockOnboardingUser };

const mockBalanceBase = {
  userId: "123",
  userNumberId: "456",
  updatedAt: "2024-01-01T00:00:00Z",
};

function principal(usdc?: string) {
  return {
    ...mockBalanceBase,
    balance: { USDC: "5000" },
    balances: { CRYPTO_ARG: { USDC: "5000" }, WALLET_ARG: { USDC: usdc } },
  };
}

const mockOrderResponse = { id: "order-123", numberId: "789", status: "PENDING" as const };
const mockWithdrawResponse = { id: "withdraw-123", numberId: "789", amount: "100.00", status: "PENDING" as const };

const refund = {
  id: "6af4aa45204ef0670ed07817",
  numberId: "100069658",
  network: "OPTIMISM",
  networkId: "100028332",
  userId: "6adff39f0ee31861fc20cdaf",
  userNumberId: "100114168",
  userExternalId: "Exactly-argentina",
  userLegalId: "30717771806",
  legalEntity: "WALLET_ARG",
  status: "PENDING",
  asset: "USDC",
  amount: "2.449218",
  filledAmount: "2.449218",
  destination: "0x00000000000000000000000000000000000A11cE",
  externalId: `refund-${padHex("0x4337", { size: 32 })}`,
  creationTime: "2026-11-11T14:47:49.984-03:00",
  updatedAt: "2026-11-11T14:47:49.984-03:00",
};

const mockLimitsResponse = [
  {
    exchangeCountry: "ARGENTINA",
    asset: "USD",
    type: "EXCHANGE" as const,
    yearlyLimit: "100000.00",
    availableYearlyLimit: "95000.00",
    monthlyLimit: "10000.00",
    availableMonthlyLimit: "8000.00",
  },
];

function company(address: string) {
  return mockFetchResponse({
    banking: {
      addresses: [{ acceptedNetworks: ["OPTIMISM"], legalEntity: "WALLET_ARG", address, type: "SETTLEMENT" }],
    },
  });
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

function principals(data: { externalId: string; status: string }[]) {
  return (input: Parameters<typeof fetch>[0]) =>
    Promise.resolve(
      mockFetchResponse({
        data: data.filter(({ externalId }) => fetchURL(input).searchParams.getAll("userAnyId").includes(externalId)),
      }),
    );
}

function document(idClass: string, country: string, number = `${idClass}-${country}`) {
  return {
    value: {
      id_class: { value: idClass },
      id_number: { value: number },
      id_issuing_country: { value: country },
      id_document_id: { value: `doc-${number}` },
    },
  };
}

function fetchURL(input: Parameters<typeof fetch>[0]) {
  return new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
}
