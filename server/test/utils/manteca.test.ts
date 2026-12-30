// cspell:ignore apto bloco exemplo fundos paulista sete setembro número
import "../mocks/sentry";

import { captureException, getActiveSpan, type Span } from "@sentry/core";
import { rawTimeZones } from "@vvo/tzdb";
import { parse, ValiError } from "valibot";
import { hexToBigInt, padHex, parseUnits } from "viem";
import { base, baseSepolia, optimism, optimismSepolia } from "viem/chains";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Address } from "@exactly/common/validation";

import createPersona from "../../utils/persona";
import createManteca, {
  currenciesOf,
  decodeNonceKey,
  encodeNonceKey,
  entityOf,
  isCPF,
  isSender,
  licenseDocuments,
  payCountry,
  payDocument,
  payFailure,
  payStep,
  quoteExpiry,
  refundCurrency,
  refundOfframp,
  withLicenses,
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
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  } as Response;
}

function mockPrices(live: string[], ...tickers: string[]) {
  return vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const url = input as string;
    const ticker = tickers.find((listed) => url.endsWith(`/prices/direct/${listed}`));
    return Promise.resolve(
      url.startsWith("https://manteca.test/crypto/v2/users")
        ? mockFetchResponse({ data: live.map((externalId) => ({ externalId, status: "ACTIVE" })) })
        : ticker
          ? mockFetchResponse({ ticker, timestamp: "2024-01-01T00:00:00Z", buy: "1.011", sell: "0.991" })
          : mockFetchError(404, JSON.stringify({ internalStatus: "PRICE_NF", message: "Price not found." })),
    );
  });
}

function pricesOf(fetchSpy: ReturnType<typeof mockPrices>) {
  return fetchSpy.mock.calls.flatMap(([url]) => (url as string).split("/prices/direct/")[1] ?? []);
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
    const funded = { WALLET_ARG: "1000", CRYPTO_GLOBAL: "100", CRYPTO_ARG: "1000" };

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
      ["CRYPTO_ARG", "below the minimum", { USDT: "999.999999" }, "999.999999"],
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
    const address = "0000003100000000000001";
    const brCode =
      "00020126580014br.gov.bcb.pix0136a1b2c3d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d5204000053039865802BR5911Maria Silva6009Sao Paulo62070503***63045AE8";

    it("returns the user's own cvu for argentina", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          mockFetchResponse({ address, status: "ACTIVE", currency: "ARS", externalId: `${account.slice(2)}-ARS` }),
        );

      await expect(manteca.getDepositDetails(account, "ARS", "ARGENTINA")).resolves.toStrictEqual([
        {
          cbu: address,
          displayName: "CVU",
          estimatedProcessingTime: "300",
          fee: "0.0",
          network: "ARG_FIAT_TRANSFER",
        },
      ]);
      expect(fetchSpy.mock.calls[0]?.[0]).toBe(`https://manteca.test/wallet/v1/accounts/${account.slice(2)}-ARS`);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns the shared cvu while virtual accounts are not enabled", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchError(403, JSON.stringify({ status: 403, internalStatus: "PERMISSIONS" })),
      );

      await expect(manteca.getDepositDetails(account, "ARS", "ARGENTINA")).resolves.toStrictEqual([
        {
          beneficiaryName: "Sixalime Sas",
          cbu: "0000234100000000000529",
          depositAlias: "exa.ars",
          displayName: "CVU",
          estimatedProcessingTime: "300",
          fee: "0.0",
          network: "ARG_FIAT_TRANSFER",
        },
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("reports the cvu pending for a pending account", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchResponse({ address, status: "PENDING", externalId: `${account.slice(2)}-ARS` }),
      );

      await expect(manteca.getDepositDetails(account, "ARS", "ARGENTINA")).rejects.toThrow("account pending");
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["without an address", {}],
      ["with an empty address", { address: "" }],
    ])("reports an unavailable cvu when ACTIVE %s", async (_, body) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchResponse({ status: "ACTIVE", externalId: `${account.slice(2)}-ARS`, ...body }),
      );

      await expect(manteca.getDepositDetails(account, "ARS", "ARGENTINA")).rejects.toThrow("account pending");
      expect(captureException).toHaveBeenLastCalledWith(new Error("virtual account unavailable"), {
        level: "error",
        contexts: { details: { currency: "ARS", status: "ACTIVE", address: false } },
      });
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
      ["ACTIVE with a wrong checksum", { status: "ACTIVE", qrCode: `${brCode.slice(0, -4)}ABCD` }, "ACTIVE", true],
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

    it.each(["FORBIDDEN", "PERMISSIONS"])("refuses BRL when manteca answers %s", async (internalStatus) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchError(403, JSON.stringify({ status: 403, internalStatus })),
      );

      await expect(manteca.getDepositDetails(account, "BRL", "BRAZIL")).rejects.toThrow("not supported currency");
      expect(captureException).not.toHaveBeenCalled();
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
        address: "a1b2",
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
        address: "a1b2",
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

    it("reads back the account when the assignment times out", async () => {
      const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValueOnce(timeout)
        .mockResolvedValueOnce(mockFetchResponse({ address: "a1b2", status: "PENDING", externalId }));

      await expect(manteca.assignVirtualAccount(account, "BRL")).resolves.toStrictEqual({
        address: "a1b2",
        externalId,
        status: "PENDING",
      });
      expect(fetchSpy.mock.calls[1]?.[0]).toBe(`https://manteca.test/wallet/v1/accounts/${externalId}`);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(timeout, {
        level: "warning",
        fingerprint: ["{{ default }}", "manteca virtual account timeout"],
      });
    });

    it("fails with the timeout when the read-back finds no account", async () => {
      const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
      vi.spyOn(globalThis, "fetch")
        .mockRejectedValueOnce(timeout)
        .mockResolvedValueOnce(mockFetchError(404, JSON.stringify({ status: 404, internalStatus: "ACCOUNT_NF" })));

      await expect(manteca.assignVirtualAccount(account, "BRL")).rejects.toBe(timeout);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("fails with the timeout when the read-back fails", async () => {
      const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
      vi.spyOn(globalThis, "fetch")
        .mockRejectedValueOnce(timeout)
        .mockResolvedValueOnce(mockFetchError(500, "internal"));

      await expect(manteca.assignVirtualAccount(account, "BRL")).rejects.toBe(timeout);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), {
        level: "warning",
        fingerprint: ["{{ default }}", "manteca virtual account read-back"],
      });
    });

    it("fails when manteca can't be reached", async () => {
      const error = new TypeError("fetch failed");
      vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(error);

      await expect(manteca.assignVirtualAccount(account, "BRL")).rejects.toBe(error);
    });

    it.each(["FORBIDDEN", "PERMISSIONS"])(
      "answers false when reading an existing account answers %s",
      async (internalStatus) => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            mockFetchError(409, JSON.stringify({ status: 409, internalStatus: "BANK_ACCOUNT_EXISTS" })),
          )
          .mockResolvedValueOnce(mockFetchError(403, JSON.stringify({ status: 403, internalStatus })));

        await expect(manteca.assignVirtualAccount(account, "BRL")).resolves.toBe(false);
        expect(captureException).not.toHaveBeenCalled();
      },
    );

    it.each(["FORBIDDEN", "PERMISSIONS"])("answers false when manteca answers %s", async (internalStatus) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchError(403, JSON.stringify({ status: 403, internalStatus })),
      );

      await expect(manteca.assignVirtualAccount(account, "BRL")).resolves.toBe(false);
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["another conflict", mockFetchError(409, JSON.stringify({ status: 409, internalStatus: "OTHER" }))],
      ["another 403", mockFetchError(403, JSON.stringify({ status: 403, internalStatus: "OTHER" }))],
      ["a non-json 403", mockFetchError(403, "forbidden")],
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

      const result = await createManteca("manteca", "https://manteca.test").getQuote("USDC_ARS");

      expect(result).toEqual({
        buy: "1000.00",
        sell: "990.00",
      });
    });

    it("quotes a live country that uses the dollar with the name manteca gives it", async () => {
      const fetchSpy = mockPrices(["Exactly-panama"], "USDC_PUSD");
      const quotes = createManteca("manteca", "https://manteca.test");

      await expect(quotes.getQuote("USDC_PAB")).resolves.toStrictEqual({ buy: "1.011", sell: "0.991" });
      await expect(quotes.getQuote("USDC_PAB")).resolves.toStrictEqual({ buy: "1.011", sell: "0.991" });
      expect(pricesOf(fetchSpy)).toStrictEqual(["USDC_PAB", "USDC_PUSD"]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("quotes a country that uses the dollar with its own currency once it has a price", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(0);
      const quotes = createManteca("manteca", "https://manteca.test");
      mockPrices(["Exactly-panama"], "USDC_PUSD");
      await quotes.getQuote("USDC_PAB");

      vi.setSystemTime(60_000);
      const fetchSpy = mockPrices(["Exactly-panama"], "USDC_PAB", "USDC_PUSD").mockClear();
      await expect(quotes.getQuote("USDC_PAB")).resolves.toStrictEqual({ buy: "1.011", sell: "0.991" });
      expect(pricesOf(fetchSpy)).toStrictEqual(["USDC_PAB"]);
      expect(captureException).not.toHaveBeenCalled();
      vi.useRealTimers();
    });

    it.each([
      ["BRL", "Exactly-brazil", "BUSD"], // cspell:ignore BUSD
      ["CLP", "Exactly-chile", "CUSD"], // cspell:ignore CUSD
      ["GTQ", "Exactly-guatemala", "GUSD"], // cspell:ignore GUSD
      ["PEN", "Exactly-peru", "PUSD"],
      ["PYG", "Exactly-paraguay", "PUSD"],
    ])("never quotes %s with a dollar when its price is missing", async (currency, country, dollar) => {
      const fetchSpy = mockPrices([country, "Exactly-panama"], "USDC_PUSD", `USDC_${dollar}`);
      const quotes = createManteca("manteca", "https://manteca.test");

      await expect(quotes.getQuote("USDC_PAB")).resolves.toStrictEqual({ buy: "1.011", sell: "0.991" });
      fetchSpy.mockClear();
      await expect(quotes.getQuote(`USDC_${currency}`)).rejects.toThrow(new Error("not supported currency"));
      expect(pricesOf(fetchSpy)).toStrictEqual([`USDC_${currency}`]);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), {
        level: "warning",
        fingerprint: ["{{ default }}", "PRICE_NF"],
      });
    });

    it("throws not supported currency when the dollar has no price either", async () => {
      const fetchSpy = mockPrices(["Exactly-panama"]);

      await expect(createManteca("manteca", "https://manteca.test").getQuote("USDC_PAB")).rejects.toThrow(
        new Error("not supported currency"),
      );
      expect(pricesOf(fetchSpy)).toStrictEqual(["USDC_PAB", "USDC_PUSD"]);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), {
        level: "warning",
        fingerprint: ["{{ default }}", "PRICE_NF"],
      });
    });

    it("asks for the dollar only when the price is missing", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(500, "error"));

      await expect(createManteca("manteca", "https://manteca.test").getQuote("USDC_PAB")).resolves.toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), { level: "error" });
    });

    it("returns undefined when the live countries can't be read", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          mockFetchError(404, JSON.stringify({ internalStatus: "PRICE_NF", message: "Price not found." })),
        )
        .mockResolvedValue(mockFetchError(500, "error"));

      await expect(createManteca("manteca", "https://manteca.test").getQuote("USDC_PAB")).resolves.toBeUndefined();
      expect(pricesOf(fetchSpy)).toStrictEqual(["USDC_PAB"]);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), { level: "error" });
    });

    it("never quotes a country that isn't live with its dollar", async () => {
      const fetchSpy = mockPrices(["Exactly-peru"], "USDC_PUSD");

      await expect(createManteca("manteca", "https://manteca.test").getQuote("USDC_PAB")).rejects.toThrow(
        new Error("not supported currency"),
      );
      expect(pricesOf(fetchSpy)).toStrictEqual(["USDC_PAB"]);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), {
        level: "warning",
        fingerprint: ["{{ default }}", "PRICE_NF"],
      });
    });

    it("returns undefined on error", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(500, "error"));

      const result = await createManteca("manteca", "https://manteca.test").getQuote("USDC_ARS");

      expect(result).toBeUndefined();
    });

    it("throws not supported currency when manteca has no price", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchError(404, JSON.stringify({ internalStatus: "PRICE_NF", message: "Price not found" })),
      );

      await expect(createManteca("manteca", "https://manteca.test").getQuote("USDC_XYZ")).rejects.toThrow(
        new Error("not supported currency"),
      );
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), {
        level: "warning",
        fingerprint: ["{{ default }}", "PRICE_NF"],
      });
    });

    it("shares the quote of a coin pair for a minute", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(0);
      const quotes = createManteca("manteca", "https://manteca.test");
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          mockFetchResponse({ ticker: "USDC_ARS", timestamp: "2024-01-01T00:00:00Z", buy: "1000.00", sell: "990.00" }),
        )
        .mockResolvedValueOnce(
          mockFetchResponse({ ticker: "USDC_BRL", timestamp: "2024-01-01T00:00:00Z", buy: "5.52", sell: "5.41" }),
        )
        .mockResolvedValueOnce(
          mockFetchResponse({ ticker: "USDC_ARS", timestamp: "2024-01-01T00:01:00Z", buy: "1010.00", sell: "1000.00" }),
        );

      await expect(
        Promise.all([quotes.getQuote("USDC_ARS"), quotes.getQuote("USDC_ARS"), quotes.getQuote("USDC_BRL")]),
      ).resolves.toStrictEqual([
        { buy: "1000.00", sell: "990.00" },
        { buy: "1000.00", sell: "990.00" },
        { buy: "5.52", sell: "5.41" },
      ]);
      vi.setSystemTime(59_999);
      const cached = await quotes.getQuote("USDC_ARS");
      expect(cached).toStrictEqual({ buy: "1000.00", sell: "990.00" });
      expect(quoteExpiry(cached ?? {})).toBe(60_000);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      vi.setSystemTime(60_000);
      await expect(quotes.getQuote("USDC_ARS")).resolves.toStrictEqual({ buy: "1010.00", sell: "1000.00" });
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(captureException).not.toHaveBeenCalled();
      vi.useRealTimers();
    });

    it("gives a quote from elsewhere a minute", () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(1000);
      expect(quoteExpiry({ buy: "1", sell: "1" })).toBe(61_000);
      vi.useRealTimers();
    });

    it("fetches the quote again 10 seconds after an error", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(0);
      const quotes = createManteca("manteca", "https://manteca.test");
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(500, "error"))
        .mockResolvedValueOnce(
          mockFetchResponse({ ticker: "USDC_ARS", timestamp: "2024-01-01T00:00:00Z", buy: "1000.00", sell: "990.00" }),
        );

      await expect(quotes.getQuote("USDC_ARS")).resolves.toBeUndefined();
      vi.setSystemTime(9999);
      await expect(quotes.getQuote("USDC_ARS")).resolves.toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledOnce();
      vi.setSystemTime(10_000);
      await expect(quotes.getQuote("USDC_ARS")).resolves.toStrictEqual({ buy: "1000.00", sell: "990.00" });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), { level: "error" });
      vi.useRealTimers();
    });

    it("keeps a newer quote when an expired request fails", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(0);
      const quotes = createManteca("manteca", "https://manteca.test");
      const { promise, reject } = Promise.withResolvers<Response>();
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockReturnValueOnce(promise)
        .mockResolvedValueOnce(
          mockFetchResponse({ ticker: "USDC_ARS", timestamp: "2024-01-01T00:01:00Z", buy: "1010.00", sell: "1000.00" }),
        );

      const expired = quotes.getQuote("USDC_ARS");
      vi.setSystemTime(60_000);
      await expect(quotes.getQuote("USDC_ARS")).resolves.toStrictEqual({ buy: "1010.00", sell: "1000.00" });
      reject(new Error("network"));
      await expect(expired).resolves.toBeUndefined();
      await expect(quotes.getQuote("USDC_ARS")).resolves.toStrictEqual({ buy: "1010.00", sell: "1000.00" });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("network"), { level: "error" });
      vi.useRealTimers();
    });

    it("shares an unsupported currency for a minute", async () => {
      const quotes = createManteca("manteca", "https://manteca.test");
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          mockFetchError(404, JSON.stringify({ internalStatus: "PRICE_NF", message: "Price not found" })),
        );

      await expect(quotes.getQuote("USDC_XYZ")).rejects.toThrow(new Error("not supported currency"));
      await expect(quotes.getQuote("USDC_XYZ")).rejects.toThrow(new Error("not supported currency"));
      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), {
        level: "warning",
        fingerprint: ["{{ default }}", "PRICE_NF"],
      });
    });
  });

  describe("convertBalanceToUsdc", () => {
    it.each([
      [
        "buys up to the limit and the rest as a recovery",
        parseUnits("1000", 18),
        [
          ["1000", "reclaim"],
          ["500.5", "recover"],
        ],
      ],
      ["buys the whole balance within the limit", parseUnits("2000", 18), [["1500.50", "reclaim"]]],
    ])("%s", async (_, limit, expected) => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { ARS: "1500.50" } }))
        .mockResolvedValueOnce(mockFetchResponse(mockOrderResponse))
        .mockResolvedValueOnce(mockFetchResponse(mockOrderResponse));

      await manteca.convertBalanceToUsdc("456", "ARS", { externalId: "reclaim-1", limit });

      expect(
        orders(fetchSpy).map(({ againstAmount, externalId }) => [againstAmount, String(externalId).split("-")[0]]),
      ).toStrictEqual(expected);
    });

    it("leaves a rest below the minimum order size for the next conversion", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { ARS: "1000.01" } }))
        .mockResolvedValueOnce(mockFetchResponse(mockOrderResponse))
        .mockResolvedValueOnce(mockFetchError(400, "MIN_SIZE"));

      await expect(
        manteca.convertBalanceToUsdc("456", "ARS", { externalId: "reclaim-1", limit: parseUnits("1000", 18) }),
      ).resolves.toBeUndefined();

      expect(
        orders(fetchSpy).map(({ againstAmount, externalId }) => [againstAmount, String(externalId).split("-")[0]]),
      ).toStrictEqual([
        ["1000", "reclaim"],
        ["0.01", "recover"],
      ]);
    });

    it("reports a failed rest without failing the order already placed", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { ARS: "1500.50" } }))
        .mockResolvedValueOnce(mockFetchResponse(mockOrderResponse))
        .mockResolvedValueOnce(mockFetchError(500, "timeout"));

      await expect(
        manteca.convertBalanceToUsdc("456", "ARS", { externalId: "reclaim-1", limit: parseUnits("1000", 18) }),
      ).resolves.toBeUndefined();

      expect(captureException).toHaveBeenCalledOnce();
      expect(vi.mocked(captureException).mock.calls[0]?.[0]).toMatchObject({ status: 500 });
      expect(vi.mocked(captureException).mock.calls[0]?.[1]).toMatchObject({
        level: "error",
        contexts: { order: { against: "ARS" } },
      });
      expect(
        (vi.mocked(captureException).mock.calls[0]?.[1] as { contexts: { order: { externalId: string } } }).contexts
          .order.externalId,
      ).toMatch(/^recover-/);
    });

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

    it("throws blocked uif when fund origin is needed", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { ARS: "1000.00" } }))
        .mockResolvedValueOnce(
          mockFetchError(400, JSON.stringify({ internalStatus: "BLOCKED_UIF", message: "Needs fund origin." })),
        );

      await expect(manteca.convertBalanceToUsdc("456", "ARS")).rejects.toThrow("blocked uif");
    });

    it("throws user needs extra doc when an extra document is needed", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { ARS: "1000.00" } }))
        .mockResolvedValueOnce(
          mockFetchError(
            409,
            JSON.stringify({ internalStatus: "USER_NEEDS_EXTRA_DOC", message: "User needs extra doc." }),
          ),
        );

      await expect(manteca.convertBalanceToUsdc("456", "ARS")).rejects.toThrow("user needs extra doc");
    });

    it.each([
      ["BLOCKED_UIF", "blocked uif"],
      ["USER_NEEDS_EXTRA_DOC", "user needs extra doc"],
    ])("throws %s before the minimum size fallback", async (internalStatus, code) => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { ARS: "1000.00" } }))
        .mockResolvedValueOnce(mockFetchError(400, JSON.stringify({ internalStatus, message: "MIN_SIZE" })));

      await expect(manteca.convertBalanceToUsdc("456", "ARS")).rejects.toThrow(code);
    });

    it.each([
      ["a server error", 500, { internalStatus: "BLOCKED_UIF", message: "Needs fund origin." }],
      ["another refusal", 400, { internalStatus: "BAD_REQUEST", message: "BLOCKED_UIF" }],
      ["a blocked uif error without internal status", 400, { error: "BlockedUifError" }],
      ["a user needs extra doc error without internal status", 400, { error: "UserNeedsExtraDocError" }],
    ])("rethrows %s that mentions a hold", async (_, status, body) => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { ARS: "1000.00" } }))
        .mockResolvedValueOnce(mockFetchError(status, JSON.stringify(body)));

      await expect(manteca.convertBalanceToUsdc("456", "ARS")).rejects.toBeInstanceOf(ServiceError);
    });

    it("rethrows order network errors", async () => {
      const error = new DOMException("timed out", "TimeoutError");
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { ARS: "1000.00" } }))
        .mockRejectedValueOnce(error);

      await expect(manteca.convertBalanceToUsdc("456", "ARS")).rejects.toBe(error);
    });

    it("rethrows other order errors", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { ARS: "1000.00" } }))
        .mockResolvedValueOnce(mockFetchError(500, "boom"));

      await expect(manteca.convertBalanceToUsdc("456", "ARS")).rejects.toMatchObject({
        name: "Manteca500",
        message: "boom",
        status: 500,
        cause: "boom",
      });
    });
  });

  describe("cashingOut", () => {
    it.each([
      ["no offramp", null, undefined, false],
      ["a settled offramp", { claimed: true, settled: true }, undefined, false],
      ["an unfunded quote still open", { claimed: false, settled: false }, { status: "ACTIVE" }, false],
      ["a funded offramp manteca still pays", { claimed: true, settled: false }, { status: "ACTIVE" }, true],
      ["a funded offramp manteca already ended", { claimed: true, settled: false }, { status: "COMPLETED" }, false],
      ["a funded offramp manteca can't find", { claimed: true, settled: false }, null, true],
    ])("answers for %s", async (_, row, synthetic, paying) => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          synthetic
            ? mockFetchResponse({ externalId: "offramp-1", ...synthetic })
            : mockFetchError(404, "SYNTHETIC_NF"),
        );

      await expect(manteca.cashingOut(row && { ...row, reclaimable: false, synthetic: "offramp-1" })).resolves.toBe(
        paying,
      );

      expect(fetchSpy).toHaveBeenCalledTimes(row && !row.settled ? 1 : 0);
    });

    it.each([
      ["a later one manteca still pays", [{ status: "COMPLETED" }, { status: "ACTIVE" }], true, "offramp-3"],
      ["no later one manteca pays", [null, { status: "CANCELLED" }], false, "offramp-1"],
    ])("answers for an offramp from the company balance manteca lacks with %s", async (_, later, paying, hold) => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(404, "SYNTHETIC_NF"));
      for (const synthetic of later) {
        fetchSpy.mockResolvedValueOnce(
          synthetic
            ? mockFetchResponse({ externalId: "offramp-2", ...synthetic })
            : mockFetchError(404, "SYNTHETIC_NF"),
        );
      }

      const row = {
        claimed: true,
        queued: ["offramp-2", "offramp-3"],
        quoted: true as const,
        settled: false,
        reclaimable: false as const,
        synthetic: "offramp-1",
      };

      await expect(manteca.cashingOut(row)).resolves.toBe(paying);

      expect(manteca.holdOn(row)).toBe(hold);
      expect(fetchSpy.mock.calls.map(([url]) => url)).toStrictEqual(
        ["offramp-1", "offramp-2", "offramp-3"].map((id) => `https://manteca.test/crypto/v2/synthetics/${id}`),
      );
      expect(captureException).not.toHaveBeenCalled();
    });
    it("answers for an offramp from the company balance manteca ended while a later one still pays", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ externalId: "offramp-1", status: "COMPLETED" }))
        .mockResolvedValueOnce(mockFetchResponse({ externalId: "offramp-2", status: "ACTIVE" }));

      const row = {
        claimed: true,
        queued: ["offramp-2"],
        quoted: true as const,
        settled: false,
        reclaimable: false as const,
        synthetic: "offramp-1",
      };

      await expect(manteca.cashingOut(row)).resolves.toBe(true);

      expect(manteca.holdOn(row)).toBe("offramp-2");
      expect(fetchSpy.mock.calls.map(([url]) => url)).toStrictEqual(
        ["offramp-1", "offramp-2"].map((id) => `https://manteca.test/crypto/v2/synthetics/${id}`),
      );
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("manteca offramp unsettled"), {
        level: "warning",
        contexts: { offramp: { id: "offramp-1", status: "COMPLETED" } },
      });
    });
  });

  describe("convertFiat", () => {
    const balance = { ARS: "1000.00", BRL: "0.00", USDC: "5" };

    it("converts every fiat balance left in the account", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { ...balance, USD: "20" } }))
        .mockResolvedValueOnce(mockFetchResponse(mockOrderResponse))
        .mockResolvedValueOnce(mockFetchResponse(mockOrderResponse));

      await expect(manteca.convertFiat("456")).resolves.toBe(false);

      expect(fetchSpy).toHaveBeenCalledTimes(3);
      const body = {
        userAnyId: "456",
        side: "BUY",
        disallowDebt: true,
        asset: "USDC",
        externalId: expect.stringMatching(/^recover-/) as unknown,
      };
      expect(orders(fetchSpy)).toStrictEqual([
        { ...body, against: "ARS", againstAmount: "1000.00" },
        { ...body, against: "USD", againstAmount: "20" },
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    const active = { externalId: "offramp-1", status: "ACTIVE" };
    const cancelled = { externalId: "offramp-1", status: "CANCELLED" };
    it.each([
      ["waits while an offramp is in flight", active, false, [], undefined],
      ["waits while a funded offramp is in flight", active, true, [], undefined],
      ["converts after an offramp that was never funded was cancelled", cancelled, false, ["recover"], false],
      ["converts after an offramp that was never funded is gone", null, false, ["recover"], false],
    ])("%s", async (_, synthetic, claimed, prefixes, reclaimed) => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(synthetic ? mockFetchResponse(synthetic) : mockFetchError(404, "SYNTHETIC_NF"))
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance }))
        .mockResolvedValueOnce(mockFetchResponse(mockOrderResponse));

      await expect(
        manteca.convertFiat("456", { claimed, settled: false, reclaimable: false, synthetic: "offramp-1" }),
      ).resolves.toBe(reclaimed);

      expect(fetchSpy.mock.calls[0]?.[0]).toContain("/crypto/v2/synthetics/offramp-1");
      expect(orders(fetchSpy).map(({ externalId }) => String(externalId).split("-")[0])).toStrictEqual(prefixes);
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["reclaims the fiat a cancelled funded offramp left", { ARS: "1000" }, ["reclaim"]],
      ["converts after a funded offramp that ended without fiat to reclaim", false as const, ["recover"]],
    ])("%s", async (_, reclaimable, prefixes) => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance }))
        .mockResolvedValueOnce(mockFetchResponse(mockOrderResponse));

      await expect(
        manteca.convertFiat("456", { claimed: true, settled: true, reclaimable, synthetic: "offramp-1" }),
      ).resolves.toBe(!!reclaimable);

      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(orders(fetchSpy).map(({ externalId }) => String(externalId).split("-")[0])).toStrictEqual(prefixes);
    });

    it("warns and waits while manteca can't find a funded offramp the hook hasn't settled", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(404, "SYNTHETIC_NF"));

      await expect(
        manteca.convertFiat("456", { claimed: true, settled: false, reclaimable: false, synthetic: "offramp-1" }),
      ).resolves.toBe(false);

      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("manteca offramp not found"), {
        level: "error",
        contexts: { offramp: { id: "offramp-1" } },
      });
    });

    it("converts while manteca has no offramp for an offramp from the company balance", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(404, "SYNTHETIC_NF"))
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { ARS: "1000" } }))
        .mockResolvedValueOnce(mockFetchResponse(mockOrderResponse));

      await manteca.convertFiat("456", {
        claimed: true,
        quoted: true,
        settled: false,
        reclaimable: false,
        synthetic: "offramp-1",
      });

      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(orders(fetchSpy)).toHaveLength(1);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("warns and waits while the hook hasn't settled a funded offramp manteca already ended", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(cancelled));

      await expect(
        manteca.convertFiat("456", { claimed: true, settled: false, reclaimable: false, synthetic: "offramp-1" }),
      ).resolves.toBeUndefined();

      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("manteca offramp unsettled"), {
        level: "warning",
        contexts: { offramp: { id: "offramp-1", status: "CANCELLED" } },
      });
    });

    it("reclaims only the currencies an offramp sells", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          mockFetchResponse({ ...mockBalanceBase, balance: { ...balance, BRL: "30.00", USD: "20.00", COP: "40000" } }),
        )
        .mockResolvedValueOnce(mockFetchResponse(mockOrderResponse))
        .mockResolvedValueOnce(mockFetchResponse(mockOrderResponse))
        .mockResolvedValueOnce(mockFetchResponse(mockOrderResponse))
        .mockResolvedValueOnce(mockFetchResponse(mockOrderResponse));

      await expect(
        manteca.convertFiat("456", {
          claimed: true,
          settled: true,
          reclaimable: { ARS: "1000", BRL: "30", COP: "40000" },
          synthetic: "offramp-1",
        }),
      ).resolves.toBe(true);

      expect(
        orders(fetchSpy).map(({ against, externalId }) => [against, String(externalId).split("-")[0]]),
      ).toStrictEqual([
        ["ARS", "reclaim"],
        ["BRL", "reclaim"],
        ["USD", "recover"],
        ["COP", "reclaim"],
      ]);
    });

    it("reclaims only what the offramp refunded and converts the rest as a deposit", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { ARS: "1500.50", BRL: "10" } }))
        .mockResolvedValueOnce(mockFetchResponse(mockOrderResponse))
        .mockResolvedValueOnce(mockFetchResponse(mockOrderResponse))
        .mockResolvedValueOnce(mockFetchResponse(mockOrderResponse));

      await expect(
        manteca.convertFiat("456", {
          claimed: true,
          settled: true,
          reclaimable: { ARS: "1000", BRL: "30" },
          synthetic: "offramp-1",
        }),
      ).resolves.toBe(true);

      expect(
        orders(fetchSpy).map(({ against, againstAmount, externalId }) => [
          against,
          againstAmount,
          String(externalId).split("-")[0],
        ]),
      ).toStrictEqual([
        ["ARS", "1000", "reclaim"],
        ["ARS", "500.5", "recover"],
        ["BRL", "10", "reclaim"],
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("leaves the reclaim to the order that already took the fiat", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { ARS: "1000.00" } }))
        .mockResolvedValueOnce(mockFetchError(400, "NO_FUNDS"));

      await expect(
        manteca.convertFiat("456", {
          claimed: true,
          settled: true,
          reclaimable: { ARS: "1000", BRL: "30", COP: "40000" },
          synthetic: "offramp-1",
        }),
      ).resolves.toBe(true);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws a failed reclaim so a later event tries it again", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { ARS: "1000.00" } }))
        .mockResolvedValueOnce(mockFetchError(500, "INTERNAL"));

      await expect(
        manteca.convertFiat("456", {
          claimed: true,
          settled: true,
          reclaimable: { ARS: "1000", BRL: "30", COP: "40000" },
          synthetic: "offramp-1",
        }),
      ).rejects.toThrow("manteca fiat conversion failed");
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), {
        level: "error",
        fingerprint: ["manteca-convert-fiat"],
        contexts: { fiat: { asset: "ARS" } },
      });
    });

    it("keeps the reclaim when only another currency fails", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { ARS: "1000.00", USD: "20" } }))
        .mockResolvedValueOnce(mockFetchResponse(mockOrderResponse))
        .mockResolvedValueOnce(mockFetchError(500, "INTERNAL"));

      await expect(
        manteca.convertFiat("456", {
          claimed: true,
          settled: true,
          reclaimable: { ARS: "1000", BRL: "30", COP: "40000" },
          synthetic: "offramp-1",
        }),
      ).resolves.toBe(true);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), {
        level: "error",
        fingerprint: ["manteca-convert-fiat"],
        contexts: { fiat: { asset: "USD" } },
      });
    });

    it("leaves the reclaim to the order that already took the fiat when none is left", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { USDC: "5" } }));

      await expect(
        manteca.convertFiat("456", {
          claimed: true,
          settled: true,
          reclaimable: { ARS: "1000", BRL: "30", COP: "40000" },
          synthetic: "offramp-1",
        }),
      ).resolves.toBe(true);
      expect(fetchSpy).toHaveBeenCalledOnce();
    });

    it("does nothing without fiat", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { USDC: "5" } }));

      await expect(manteca.convertFiat("456")).resolves.toBe(false);

      expect(fetchSpy).toHaveBeenCalledOnce();
    });

    it.each([
      ["blocked uif", { internalStatus: "BLOCKED_UIF" }],
      ["user needs extra doc", { internalStatus: "USER_NEEDS_EXTRA_DOC" }],
      ["no funds", { internalStatus: "NO_FUNDS" }],
      ["a minimum size", { internalStatus: "BAD_REQUEST", message: "MIN_SIZE" }],
    ])("leaves the balance quietly on %s", async (_, refusal) => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance }))
        .mockResolvedValueOnce(mockFetchError(400, JSON.stringify(refusal)));

      await expect(manteca.convertFiat("456")).resolves.toBe(false);
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["blocked uif", { internalStatus: "BLOCKED_UIF" }, false],
      ["user needs extra doc", { internalStatus: "USER_NEEDS_EXTRA_DOC" }, false],
      ["a minimum size", { internalStatus: "BAD_REQUEST", message: "MIN_SIZE" }, false],
      ["no funds", { internalStatus: "NO_FUNDS" }, true],
    ])("records the reclaim of a refund refused on %s", async (_, refusal, reclaimed) => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { ARS: "1000.00" } }))
        .mockResolvedValueOnce(mockFetchError(400, JSON.stringify(refusal)));

      await expect(
        manteca.convertFiat("456", {
          claimed: true,
          settled: true,
          reclaimable: { ARS: "1000" },
          synthetic: "offramp-1",
        }),
      ).resolves.toBe(reclaimed);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("tells the caller which deposits were refused, but not a refused reclaim", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { ARS: "1500", BRL: "10" } }))
        .mockResolvedValueOnce(mockFetchError(400, JSON.stringify({ internalStatus: "BLOCKED_UIF" })))
        .mockResolvedValueOnce(mockFetchError(400, JSON.stringify({ internalStatus: "USER_NEEDS_EXTRA_DOC" })))
        .mockResolvedValueOnce(mockFetchResponse(mockOrderResponse));
      const refused = vi.fn<(asset: string, error: Error) => Promise<void>>().mockResolvedValue();

      await expect(
        manteca.convertFiat(
          "456",
          { claimed: true, settled: true, reclaimable: { ARS: "1000" }, synthetic: "offramp-1" },
          refused,
        ),
      ).resolves.toBe(false);

      expect(refused).toHaveBeenCalledExactlyOnceWith("ARS", new Error("user needs extra doc"));
      expect(captureException).not.toHaveBeenCalled();
    });

    it("converts the balance as a recovery when the refund has no amount", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { ARS: "1000.00" } }))
        .mockResolvedValueOnce(mockFetchResponse(mockOrderResponse));

      await expect(
        manteca.convertFiat("456", {
          claimed: true,
          settled: true,
          reclaimable: { ARS: "0" },
          synthetic: "offramp-1",
        }),
      ).resolves.toBe(true);

      expect(
        orders(fetchSpy).map(({ againstAmount, externalId }) => [againstAmount, String(externalId).split("-")[0]]),
      ).toStrictEqual([["1000.00", "recover"]]);
    });

    it("reports a refusal it couldn't tell the caller about and still returns the reclaim", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { ARS: "1500" } }))
        .mockResolvedValueOnce(mockFetchResponse(mockOrderResponse))
        .mockResolvedValueOnce(mockFetchError(400, JSON.stringify({ internalStatus: "USER_NEEDS_EXTRA_DOC" })));
      const failure = new Error("push");

      await expect(
        manteca.convertFiat(
          "456",
          { claimed: true, settled: true, reclaimable: { ARS: "1000" }, synthetic: "offramp-1" },
          () => Promise.reject(failure),
        ),
      ).resolves.toBe(true);

      expect(captureException).toHaveBeenCalledExactlyOnceWith(failure, { level: "error" });
    });

    it("reports each unexpected failure, goes on with the next currency and then throws", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { ...balance, USD: "20" } }))
        .mockResolvedValueOnce(mockFetchError(500, "boom"))
        .mockResolvedValueOnce(mockFetchError(500, "boom"));

      await expect(manteca.convertFiat("456")).rejects.toThrow("manteca fiat conversion failed");

      const body = {
        userAnyId: "456",
        side: "BUY",
        disallowDebt: true,
        asset: "USDC",
        externalId: expect.stringMatching(/^recover-/) as unknown,
      };
      expect(orders(fetchSpy)).toStrictEqual([
        { ...body, against: "ARS", againstAmount: "1000.00" },
        { ...body, against: "USD", againstAmount: "20" },
      ]);
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([
        [
          expect.any(ServiceError),
          { level: "error", fingerprint: ["manteca-convert-fiat"], contexts: { fiat: { asset: "ARS" } } },
        ],
        [
          expect.any(ServiceError),
          { level: "error", fingerprint: ["manteca-convert-fiat"], contexts: { fiat: { asset: "USD" } } },
        ],
      ]);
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

      await expect(manteca.withdrawBalance("456", "USDC", address, sweep)).resolves.toBe(true);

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

    it("reports a withdraw that comes back canceled as not started", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { USDC: "100.00" } }))
        .mockResolvedValueOnce(mockFetchResponse({ ...mockWithdrawResponse, status: "CANCELLED" }));

      await expect(manteca.withdrawBalance("456", "USDC", address, sweep)).resolves.toBe(false);

      expect(captureException).not.toHaveBeenCalled();
    });

    it("withdraws only the amount of the operation", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { USDC: "250.12345678" } }))
        .mockResolvedValueOnce(mockFetchResponse(mockWithdrawResponse));

      await expect(
        manteca.withdrawBalance("456", "USDC", address, { amount: "1.52167628", externalId: "onramp-order123" }),
      ).resolves.toBe(true);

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
        new Error("manteca balance short"),
      );

      expect(fetchSpy.mock.calls.map(([, init]) => init?.method)).toStrictEqual(["GET", "GET"]);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("manteca withdraw above balance"), {
        level: "warning",
        fingerprint: ["manteca-withdraw-above-balance", "total"],
        tags: { legalEntity: "total" },
        contexts: {
          withdraw: {
            externalId: "onramp-order123",
            asset: "USDC",
            legalEntity: undefined,
            amount: "100.00",
            balance: "99.99999999",
          },
        },
      });

      await expect(manteca.withdrawBalance("456", "USDC", address, sweep)).resolves.toBe(true);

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
        .mockResolvedValueOnce(
          mockFetchResponse({
            ...mockBalanceBase,
            balance: { USDC: "0.25" },
            balances: { CRYPTO_ARG: { USDC: "0.25" } },
          }),
        )
        .mockResolvedValueOnce(mockFetchError(404, '{"internalStatus":"WITHDRAW_NF"}'));

      await expect(
        manteca.withdrawBalance("456", "USDC", address, {
          amount: "1",
          externalId: "return-synthetic123",
          legalEntity: "CRYPTO_ARG",
          network: "BASE",
        }),
      ).rejects.toThrow(new Error("manteca balance short"));

      expect(fetchSpy.mock.calls.map(([, init]) => init?.method)).toStrictEqual(["GET", "GET"]);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("manteca withdraw above balance"), {
        level: "warning",
        fingerprint: ["manteca-withdraw-above-balance", "CRYPTO_ARG"],
        tags: { legalEntity: "CRYPTO_ARG" },
        contexts: {
          withdraw: {
            externalId: "return-synthetic123",
            asset: "USDC",
            legalEntity: "CRYPTO_ARG",
            amount: "1",
            balance: "0.25",
          },
        },
      });
    });

    it.each([
      ["another entity", { CRYPTO_ARG: { USDC: "40" }, CRYPTO_GLOBAL: { USDC: "60" } }, "40"],
      ["an empty entity", { CRYPTO_ARG: {}, CRYPTO_GLOBAL: { USDC: "100" } }, "0"],
      ["a missing entity", { CRYPTO_GLOBAL: { USDC: "100" } }, "0"],
    ])("checks the legal entity's own balance when %s holds the rest", async (_, balances, balance) => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { USDC: "100" }, balances }))
        .mockResolvedValueOnce(mockFetchError(404, '{"internalStatus":"WITHDRAW_NF"}'));

      await expect(
        manteca.withdrawBalance("456", "USDC", address, {
          amount: "60",
          externalId: "return-synthetic123-CRYPTO_ARG",
          legalEntity: "CRYPTO_ARG",
          network: "BASE",
        }),
      ).rejects.toThrow(new Error("manteca balance short"));

      expect(fetchSpy.mock.calls.map(([, init]) => init?.method)).toStrictEqual(["GET", "GET"]);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("manteca withdraw above balance"), {
        level: "warning",
        fingerprint: ["manteca-withdraw-above-balance", "CRYPTO_ARG"],
        tags: { legalEntity: "CRYPTO_ARG" },
        contexts: {
          withdraw: {
            externalId: "return-synthetic123-CRYPTO_ARG",
            asset: "USDC",
            legalEntity: "CRYPTO_ARG",
            amount: "60",
            balance,
          },
        },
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

      await expect(manteca.withdrawBalance("456", "USDC", address, { ...sweep, cap: true })).resolves.toBe(true);

      expect(JSON.parse(fetchSpy.mock.calls[2]?.[1]?.body as string)).toStrictEqual({
        externalId: "onramp-order123",
        userAnyId: "456",
        asset: "USDC",
        amount: "99.00",
        destination: { address, network: "OPTIMISM" },
      });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("manteca withdraw above balance"), {
        level: "warning",
        fingerprint: ["manteca-withdraw-above-balance", "total"],
        tags: { legalEntity: "total" },
        contexts: {
          withdraw: {
            externalId: "onramp-order123",
            asset: "USDC",
            legalEntity: undefined,
            amount: "100.00",
            balance: "99.00",
          },
        },
      });

      await expect(manteca.withdrawBalance("456", "USDC", address, { ...sweep, cap: true })).resolves.toBe(true);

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
        new Error("manteca balance short"),
      );

      expect(fetchSpy.mock.calls.map(([, init]) => init?.method)).toStrictEqual(["GET", "GET"]);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("manteca withdraw above balance"), {
        level: "warning",
        fingerprint: ["manteca-withdraw-above-balance", "total"],
        tags: { legalEntity: "total" },
        contexts: {
          withdraw: {
            externalId: "onramp-order123",
            asset: "USDC",
            legalEntity: undefined,
            amount: "100.00",
            balance: reported,
          },
        },
      });
    });

    it("sends the network and legal entity it is given on any chain", async () => {
      chainMock.id = base.id;
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          mockFetchResponse({
            ...mockBalanceBase,
            balance: { USDC: "100.00" },
            balances: {
              CRYPTO_ARG: { USDC: "100.00" },
              CRYPTO_BRL: {},
              WALLET_ARG: { USDC: "0" },
            },
          }),
        )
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

    it("reports a short balance without withdrawing when it can't retry", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          mockFetchResponse({ ...mockBalanceBase, balance: { USDC: "1" }, balances: { CRYPTO_ARG: { USDC: "1" } } }),
        )
        .mockResolvedValueOnce(mockFetchError(404, '{"internalStatus":"WITHDRAW_NF"}'));

      await expect(
        manteca.withdrawBalance("456", "USDC", address, {
          amount: "2",
          externalId: "return-synthetic123-CRYPTO_ARG",
          legalEntity: "CRYPTO_ARG",
          network: "BASE",
          retry: false,
        }),
      ).resolves.toBe(false);

      expect(fetchSpy.mock.calls.map(([, init]) => init?.method)).toStrictEqual(["GET", "GET"]);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("manteca leftover not returned"), {
        level: "error",
        fingerprint: ["manteca-leftover-not-returned", "CRYPTO_ARG"],
        tags: { legalEntity: "CRYPTO_ARG" },
        contexts: {
          withdraw: {
            externalId: "return-synthetic123-CRYPTO_ARG",
            asset: "USDC",
            legalEntity: "CRYPTO_ARG",
            amount: "2",
            balance: "1",
          },
        },
      });
    });

    it("withdraws another asset from a typed group", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          mockFetchResponse({ ...mockBalanceBase, balance: {}, balances: { WALLET_ARG: { USDT: "10" } } }),
        )
        .mockResolvedValueOnce(mockFetchResponse(mockWithdrawResponse));

      await manteca.withdrawBalance("456", "USDT", address, { ...sweep, amount: "10", legalEntity: "WALLET_ARG" });

      expect(JSON.parse(fetchSpy.mock.calls[1]?.[1]?.body as string)).toStrictEqual({
        externalId: "onramp-order123",
        userAnyId: "456",
        legalEntity: "WALLET_ARG",
        asset: "USDT",
        amount: "10",
        destination: { address, network: "OPTIMISM" },
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each(["0", "0.00000000"])("ignores an amount of %s", async (amount) => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(manteca.withdrawBalance("456", "USDC", address, { ...sweep, amount })).resolves.toBe(false);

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

      await expect(manteca.withdrawBalance("456", "USDC", address, sweep)).resolves.toBe(true);

      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(fetchSpy.mock.calls[1]?.[0]).toBe("https://manteca.test/crypto/v2/withdraws/onramp-order123");
      expect(fetchSpy.mock.calls[1]?.[1]?.method).toBe("GET");
      expect(captureException).not.toHaveBeenCalled();
    });

    it("reports a cancelled withdrawal as not started", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: {} }))
        .mockResolvedValueOnce(mockFetchResponse({ ...mockWithdrawResponse, status: "CANCELLED" }));

      await expect(manteca.withdrawBalance("456", "USDC", address, sweep)).resolves.toBe(false);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws on an empty balance without a withdrawal", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: {} }))
        .mockResolvedValueOnce(mockFetchError(404, '{"internalStatus":"WITHDRAW_NF"}'));

      await expect(manteca.withdrawBalance("456", "USDC", address, sweep)).rejects.toThrow(
        new Error("manteca balance short"),
      );
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("manteca withdraw above balance"), {
        level: "warning",
        fingerprint: ["manteca-withdraw-above-balance", "total"],
        tags: { legalEntity: "total" },
        contexts: {
          withdraw: {
            externalId: "onramp-order123",
            asset: "USDC",
            legalEntity: undefined,
            amount: "100.00",
            balance: "0",
          },
        },
      });
    });

    it("throws when the withdrawal lookup fails", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: {} }))
        .mockResolvedValueOnce(mockFetchError(500, "internal"));

      await expect(manteca.withdrawBalance("456", "USDC", address, sweep)).rejects.toThrow(ServiceError);
    });

    it.each([
      ["started", mockFetchResponse(mockWithdrawResponse), true],
      ["cancelled", mockFetchResponse({ ...mockWithdrawResponse, status: "CANCELLED" }), false],
      ["missing", mockFetchError(404, '{"internalStatus":"WITHDRAW_NF"}'), false],
    ])("reports a repeated %s withdrawal without warning", async (_, existing, started) => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockBalanceBase, balance: { USDC: "100.00" } }))
        .mockResolvedValueOnce(mockFetchError(409, '{"internalStatus":"WITHDRAW_EXISTS"}'))
        .mockResolvedValueOnce(existing);

      await expect(manteca.withdrawBalance("456", "USDC", address, sweep)).resolves.toBe(started);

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

      await expect(manteca.withdrawBalance("456", "USDC", address, sweep)).resolves.toBe(true);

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
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
        ok: false,
        status: 404,
        text: () => Promise.resolve("USER_NF"),
      } as Response);

      const result = await manteca.getProvider(account, "AR");

      expect(result).toStrictEqual({
        onramp: { currencies: ["ARS", "USD"] },
        offramp: { currencies: ["ARS"] },
        status: "NOT_STARTED",
      });
      expect(fetchSpy).toHaveBeenCalledOnce();
    });

    it("reads no argentine account for an onboarding user", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(mockOnboardingUser));

      const result = await manteca.getProvider(account, "AR");

      expect(result.onramp).toStrictEqual({ currencies: ["ARS", "USD"] });
      expect(result.status).toBe("ONBOARDING");
      expect(fetchSpy).toHaveBeenCalledOnce();
    });

    it("lists no offramp currency without a country before onboarding", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(404, "USER_NF"));

      const result = await manteca.getProvider(account);

      expect(result.offramp).toStrictEqual({ currencies: [] });
      expect(result.status).toBe("NOT_STARTED");
    });

    it("lists the offramp currencies of the exchange of an onboarding user", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockOnboardingUser, exchange: "BRAZIL" }))
        .mockResolvedValueOnce(mockFetchError(404, JSON.stringify({ status: 404, internalStatus: "ACCOUNT_NF" })));

      const result = await manteca.getProvider(account, "AR");

      expect(result.offramp).toStrictEqual({ currencies: ["BRL"] });
      expect(result.status).toBe("ONBOARDING");
    });

    it("returns ACTIVE status and limits when user is ACTIVE", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(mockActiveUser))
        .mockResolvedValueOnce(mockFetchResponse(cvu(account)))
        .mockResolvedValueOnce(mockFetchResponse(mockLimitsResponse));

      const result = await manteca.getProvider(account, "AR");

      expect(result.status).toBe("ACTIVE");
      expect((result.onramp as Record<string, unknown>).limits).toEqual({
        monthly: { available: "8000.00", limit: "10000.00", symbol: "USD" },
        yearly: { available: "95000.00", limit: "100000.00", symbol: "USD" },
      });
    });

    it("reads exchange limits next to virtual account limits", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(mockActiveUser))
        .mockResolvedValueOnce(mockFetchResponse(cvu(account)))
        .mockResolvedValueOnce(
          mockFetchResponse([
            {
              exchangeCountry: "ARG",
              asset: "USDT",
              type: "VIRTUAL_ACCOUNTS",
              yearlyLimit: "50000.00",
              availableYearlyLimit: "50000.00",
              monthlyLimit: "5000.00",
              availableMonthlyLimit: "5000.00",
            },
            { ...mockLimitsResponse[0], type: "REMITTANCE", availableMonthlyLimit: "1.00" },
            ...mockLimitsResponse,
          ]),
        );

      const result = await manteca.getProvider(account, "AR");

      expect(result.status).toBe("ACTIVE");
      expect((result.onramp as Record<string, unknown>).limits).toStrictEqual({
        monthly: { available: "8000.00", limit: "10000.00", symbol: "USD" },
        yearly: { available: "95000.00", limit: "100000.00", symbol: "USD" },
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    describe("for a brazilian still onboarding", () => {
      const accountUrl = `https://manteca.test/wallet/v1/accounts/${account.slice(2)}-BRL`;

      it.each([
        ["ONBOARDING", {}],
        ["NOT_STARTED", owed],
        ["CONTACT_SUPPORT", { IDENTITY_VALIDATION: { required: true, status: "FAILED" } }],
      ])("hides BRL from a %s user when virtual accounts are not enabled", async (status, onboarding) => {
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockImplementation((url) =>
            Promise.resolve(
              url === accountUrl
                ? mockFetchError(403, JSON.stringify({ status: 403, internalStatus: "PERMISSIONS" }))
                : mockFetchResponse({ ...mockOnboardingUser, exchange: "BRAZIL", onboarding }),
            ),
          );

        await expect(manteca.getProvider(account, "BR")).resolves.toStrictEqual({
          onramp: { currencies: [] },
          offramp: { currencies: ["BRL"] },
          status,
        });
        expect(fetchSpy.mock.calls.filter(([url]) => url === accountUrl)).toHaveLength(1);
      });

      it.each([
        ["ONBOARDING", {}],
        ["NOT_STARTED", owed],
        ["CONTACT_SUPPORT", { IDENTITY_VALIDATION: { required: true, status: "FAILED" } }],
      ])("lists BRL for a %s user when virtual accounts are enabled", async (status, onboarding) => {
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockImplementation((url) =>
            Promise.resolve(
              url === accountUrl
                ? mockFetchError(404, JSON.stringify({ status: 404, internalStatus: "ACCOUNT_NF" }))
                : mockFetchResponse({ ...mockOnboardingUser, exchange: "BRAZIL", onboarding }),
            ),
          );

        await expect(manteca.getProvider(account, "BR")).resolves.toStrictEqual({
          onramp: { currencies: ["BRL"] },
          offramp: { currencies: ["BRL"] },
          status,
        });
        expect(fetchSpy.mock.calls.filter(([url]) => url === accountUrl)).toHaveLength(1);
      });
    });

    describe("for an active brazilian", () => {
      const brazilian = { ...mockActiveUser, exchange: "BRAZIL" };
      const externalId = `${account.slice(2)}-BRL`;
      const accountUrl = `https://manteca.test/wallet/v1/accounts/${externalId}`;
      const limitsUrl = `https://manteca.test/crypto/v2/limits/${brazilian.numberId}`;
      function mockReads(user: unknown, virtual: Response, limits: unknown = []) {
        return vi.spyOn(globalThis, "fetch").mockImplementation((url) => {
          if (url === accountUrl) return Promise.resolve(virtual);
          if (url === limitsUrl) return Promise.resolve(mockFetchResponse(limits));
          return Promise.resolve(mockFetchResponse(user));
        });
      }

      it("returns NOT_STARTED without a pix account, so onboarding assigns it", async () => {
        const fetchSpy = mockReads(
          brazilian,
          mockFetchError(404, JSON.stringify({ status: 404, internalStatus: "ACCOUNT_NF" })),
        );

        await expect(manteca.getProvider(account)).resolves.toStrictEqual({
          onramp: { currencies: ["BRL"] },
          offramp: { currencies: ["BRL"] },
          status: "NOT_STARTED",
        });
        expect(fetchSpy).toHaveBeenCalledWith(accountUrl, expect.objectContaining({ method: "GET" }));
      });

      it("reads a user whose platform statuses are null", async () => {
        mockReads(
          { ...brazilian, platformStatus: { CRIPTO: null, WALLET: null } }, // cspell:ignore CRIPTO
          mockFetchError(404, JSON.stringify({ status: 404, internalStatus: "ACCOUNT_NF" })),
        );

        await expect(manteca.getProvider(account, "AR")).resolves.toStrictEqual({
          onramp: { currencies: ["BRL"] },
          offramp: { currencies: ["BRL"] },
          status: "NOT_STARTED",
        });
      });

      it.each([
        ["INACTIVE", "CONTACT_SUPPORT", []],
        [
          "SUSPENDED",
          "CONTACT_SUPPORT",
          [
            [
              new Error("unknown manteca value"),
              {
                level: "warning",
                fingerprint: ["{{ default }}", "wallet platform", "SUSPENDED"],
                contexts: { manteca: { field: "wallet platform", value: "SUSPENDED" } },
              },
            ],
          ],
        ],
      ])("answers a %s wallet with %s", async (wallet, provider, reports) => {
        const fetchSpy = mockReads(
          { ...brazilian, platformStatus: { WALLET: wallet } },
          mockFetchError(404, JSON.stringify({ status: 404, internalStatus: "ACCOUNT_NF" })),
        );

        await expect(manteca.getProvider(account, "AR")).resolves.toStrictEqual({
          onramp: { currencies: ["BRL"] },
          offramp: { currencies: ["BRL"] },
          status: provider,
        });
        expect(fetchSpy).toHaveBeenCalledTimes(2);
        expect(fetchSpy).not.toHaveBeenCalledWith(limitsUrl, expect.anything());
        expect(vi.mocked(captureException).mock.calls).toStrictEqual(reports);
      });

      it.each([
        ["ACTIVE", "FORBIDDEN"],
        ["ACTIVE", "PERMISSIONS"],
        ["ONBOARDING", "FORBIDDEN"],
        ["ONBOARDING", "PERMISSIONS"],
      ])("hides BRL with a %s wallet when manteca answers %s", async (wallet, internalStatus) => {
        mockReads(
          { ...brazilian, platformStatus: { WALLET: wallet } },
          mockFetchError(403, JSON.stringify({ status: 403, internalStatus })),
        );

        await expect(manteca.getProvider(account, "AR")).resolves.toStrictEqual({
          onramp: { currencies: [] },
          offramp: { currencies: ["BRL"] },
          status: "ACTIVE",
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        ["PENDING", "ONBOARDING"],
        ["FAILED", "CONTACT_SUPPORT"],
        ["INACTIVE", "CONTACT_SUPPORT"],
      ])("answers a %s pix account with %s", async (status, provider) => {
        mockReads(
          { ...brazilian, platformStatus: { WALLET: "ACTIVE" } },
          mockFetchResponse({ address: "a1b2", status, externalId }),
        );

        await expect(manteca.getProvider(account, "AR")).resolves.toStrictEqual({
          onramp: { currencies: ["BRL"] },
          offramp: { currencies: ["BRL"] },
          status: provider,
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("answers an unknown pix account status with ONBOARDING", async () => {
        mockReads(brazilian, mockFetchResponse({ address: "a1b2", status: "BLOCKED", externalId }));

        await expect(manteca.getProvider(account, "BR")).resolves.toMatchObject({ status: "ONBOARDING" });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("unknown manteca value"), {
          level: "warning",
          fingerprint: ["{{ default }}", "virtual account", "BLOCKED"],
          contexts: { manteca: { field: "virtual account", value: "BLOCKED" } },
        });
      });

      it("answers a pix account without status with ONBOARDING", async () => {
        mockReads(brazilian, mockFetchResponse({ address: "a1b2", externalId }));

        await expect(manteca.getProvider(account, "BR")).resolves.toMatchObject({ status: "ONBOARDING" });
      });

      it("returns ACTIVE with an active pix account and its limits", async () => {
        const fetchSpy = mockReads(
          brazilian,
          mockFetchResponse({ address: "a1b2", status: "ACTIVE", externalId }),
          mockLimitsResponse,
        );

        await expect(manteca.getProvider(account, "BR")).resolves.toMatchObject({
          onramp: { limits: { monthly: { symbol: mockLimitsResponse[0]?.asset } } },
          status: "ACTIVE",
        });
        expect(fetchSpy).toHaveBeenCalledWith(limitsUrl, expect.objectContaining({ method: "GET" }));
      });

      it("reports a failed account read and keeps the ramp ACTIVE", async () => {
        mockReads(brazilian, mockFetchError(503, "unavailable"));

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
        "it has no personal data task",
        { EXTERNAL_LIVENESS_VALIDATION: { required: false, status: "COMPLETED" } },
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
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          mockFetchResponse({
            ...mockActiveUser,
            exchange: "BRAZIL",
            platformStatus: { WALLET: "ONBOARDING" },
            onboarding,
          }),
        )
        .mockResolvedValueOnce(mockFetchError(404, JSON.stringify({ status: 404, internalStatus: "ACCOUNT_NF" })));

      await expect(manteca.getProvider(account, "BR")).resolves.toStrictEqual({
        onramp: { currencies: ["BRL"] },
        offramp: { currencies: ["BRL"] },
        status,
      });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("skips the wallet onboarding for an active wallet", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          mockFetchResponse({ ...mockActiveUser, exchange: "BRAZIL", platformStatus: { WALLET: "ACTIVE" } }),
        )
        .mockResolvedValueOnce(
          mockFetchResponse({ address: "a1b2", status: "ACTIVE", externalId: `${account.slice(2)}-BRL` }),
        )
        .mockResolvedValueOnce(mockFetchResponse([]));

      await expect(manteca.getProvider(account, "BR")).resolves.toMatchObject({ status: "ACTIVE" });
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(captureException).not.toHaveBeenCalled();
    });

    describe("for an active argentine", () => {
      const externalId = `${account.slice(2)}-ARS`;
      const accountUrl = `https://manteca.test/wallet/v1/accounts/${externalId}`;
      const limitsUrl = `https://manteca.test/crypto/v2/limits/${mockActiveUser.numberId}`;
      function mockReads(user: unknown, virtual: Response, limits: unknown = mockLimitsResponse) {
        return vi.spyOn(globalThis, "fetch").mockImplementation((url) => {
          if (url === accountUrl) return Promise.resolve(virtual);
          if (url === limitsUrl) return Promise.resolve(mockFetchResponse(limits));
          return Promise.resolve(mockFetchResponse(user));
        });
      }
      const limits = {
        monthly: { available: "8000.00", limit: "10000.00", symbol: "USD" },
        yearly: { available: "95000.00", limit: "100000.00", symbol: "USD" },
      };

      it("keeps USD active and the cvu not started without an account, so onboarding assigns it", async () => {
        const fetchSpy = mockReads(
          { ...mockActiveUser, platformStatus: { WALLET: "ACTIVE" } },
          mockFetchError(404, JSON.stringify({ status: 404, internalStatus: "ACCOUNT_NF" })),
        );

        await expect(manteca.getProvider(account, "AR")).resolves.toStrictEqual({
          onramp: { currencies: ["USD"], limits },
          offramp: { currencies: ["ARS"] },
          pending: [{ currency: "ARS", status: "NOT_STARTED" }],
          status: "ACTIVE",
        });
        expect(fetchSpy).not.toHaveBeenCalledWith(expect.stringContaining("assign-virtual-account"), expect.anything());
      });

      it.each(["ACTIVE", "ONBOARDING"])(
        "offers ARS by the shared cvu while virtual accounts are not enabled, with a %s wallet",
        async (wallet) => {
          mockReads(
            { ...mockActiveUser, platformStatus: { WALLET: wallet } },
            mockFetchError(403, JSON.stringify({ status: 403, internalStatus: "PERMISSIONS" })),
          );

          await expect(manteca.getProvider(account, "AR")).resolves.toStrictEqual({
            onramp: { currencies: ["ARS", "USD"], limits },
            offramp: { currencies: ["ARS"] },
            status: "ACTIVE",
          });
          expect(captureException).not.toHaveBeenCalled();
        },
      );

      it("keeps USD active and the cvu onboarding without an account or a wallet status", async () => {
        const fetchSpy = mockReads(
          mockActiveUser,
          mockFetchError(404, JSON.stringify({ status: 404, internalStatus: "ACCOUNT_NF" })),
        );

        await expect(manteca.getProvider(account, "AR")).resolves.toStrictEqual({
          onramp: { currencies: ["USD"], limits },
          offramp: { currencies: ["ARS"] },
          pending: [{ currency: "ARS", status: "ONBOARDING" }],
          status: "ACTIVE",
        });
        expect(fetchSpy).not.toHaveBeenCalledWith(expect.stringContaining("assign-virtual-account"), expect.anything());
      });

      it.each([
        ["an ONBOARDING wallet with steps left", "NOT_STARTED", "ONBOARDING", {}],
        [
          "an ONBOARDING wallet with its steps done",
          "ONBOARDING",
          "ONBOARDING",
          {
            BASIC_PERSONAL_DATA_DEFINITION_VA: { required: false, status: "COMPLETED" },
            EXTERNAL_LIVENESS_VALIDATION: { required: false, status: "COMPLETED" },
          },
        ],
        ["an INACTIVE wallet", "CONTACT_SUPPORT", "INACTIVE", {}],
      ])("keeps USD active with %s and the cvu %s", async (_, status, wallet, steps) => {
        const fetchSpy = mockReads(
          {
            ...mockActiveUser,
            platformStatus: { WALLET: wallet },
            onboarding: { ...mockActiveUser.onboarding, ...steps },
          },
          mockFetchResponse(cvu(account)),
        );

        await expect(manteca.getProvider(account, "AR")).resolves.toStrictEqual({
          onramp: { currencies: ["USD"], limits },
          offramp: { currencies: ["ARS"] },
          pending: [{ currency: "ARS", status }],
          status: "ACTIVE",
        });
        expect(fetchSpy).toHaveBeenCalledWith(accountUrl, expect.objectContaining({ method: "GET" }));
      });

      it.each([
        ["PENDING", "ONBOARDING"],
        ["FAILED", "CONTACT_SUPPORT"],
      ])("keeps USD active with a %s cvu", async (account_, status) => {
        mockReads(mockActiveUser, mockFetchResponse({ ...cvu(account), status: account_ }));

        await expect(manteca.getProvider(account, "AR")).resolves.toStrictEqual({
          onramp: { currencies: ["USD"], limits },
          offramp: { currencies: ["ARS"] },
          pending: [{ currency: "ARS", status }],
          status: "ACTIVE",
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns both currencies with an active cvu", async () => {
        mockReads(mockActiveUser, mockFetchResponse(cvu(account)));

        await expect(manteca.getProvider(account, "AR")).resolves.toStrictEqual({
          onramp: { currencies: ["ARS", "USD"], limits },
          offramp: { currencies: ["ARS"] },
          status: "ACTIVE",
        });
      });
    });

    it("returns no limits when limits response is empty", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(mockActiveUser))
        .mockResolvedValueOnce(mockFetchResponse(cvu(account)))
        .mockResolvedValueOnce(mockFetchResponse([]));

      const result = await manteca.getProvider(account, "AR");

      expect((result.onramp as Record<string, unknown>).limits).toBeUndefined();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns no limits when no EXCHANGE type limit found", async () => {
      const remittanceLimits = [{ ...mockLimitsResponse[0], type: "REMITTANCE" }];
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(mockActiveUser))
        .mockResolvedValueOnce(mockFetchResponse(cvu(account)))
        .mockResolvedValueOnce(mockFetchResponse(remittanceLimits));

      const result = await manteca.getProvider(account, "AR");

      expect((result.onramp as Record<string, unknown>).limits).toBeUndefined();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns ACTIVE with no limits when limits fetch fails", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(mockActiveUser))
        .mockResolvedValueOnce(mockFetchResponse(cvu(account)))
        .mockResolvedValueOnce(mockFetchError(500, "limits error"));

      const result = await manteca.getProvider(account, "AR");

      expect(result.status).toBe("ACTIVE");
      expect((result.onramp as Record<string, unknown>).limits).toBeUndefined();
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), { level: "error" });
      expect(fetchSpy.mock.calls.map(([input]) => input)).toStrictEqual([
        `https://manteca.test/crypto/v2/users/${account.slice(2)}`,
        `https://manteca.test/wallet/v1/accounts/${account.slice(2)}-ARS`,
        `https://manteca.test/crypto/v2/limits/${mockActiveUser.numberId}`,
      ]);
    });

    it("returns NOT_AVAILABLE when user status is INACTIVE", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(mockInactiveUser));

      const result = await manteca.getProvider(account, "AR");

      expect(result.status).toBe("NOT_AVAILABLE");
    });

    it("reads no account for an inactive brazilian", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockInactiveUser, exchange: "BRAZIL" }));

      await expect(manteca.getProvider(account, "BR")).resolves.toStrictEqual({
        onramp: { currencies: [] },
        offramp: { currencies: [] },
        status: "NOT_AVAILABLE",
      });
      expect(fetchSpy).toHaveBeenCalledOnce();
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
      const onboarding = {
        EMAIL_VALIDATION: { required: true, status: "COMPLETED" },
        IDENTITY_VALIDATION: { required: true, status: "FAILED", rejectionReason: "document unreadable" },
      };
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse({ ...mockOnboardingUser, onboarding }));

      await expect(manteca.getProvider(account, "AR")).resolves.toStrictEqual({
        offramp: { currencies: ["ARS"] },
        onramp: { currencies: ["ARS", "USD"] },
        status: "CONTACT_SUPPORT",
      });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("manteca onboarding failed"), {
        level: "warning",
        fingerprint: ["{{ default }}", "manteca onboarding failed"],
        contexts: { onboarding },
      });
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
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("manteca onboarding failed"), {
        level: "warning",
        fingerprint: ["{{ default }}", "manteca onboarding failed"],
        contexts: {
          onboarding: {
            TYC_ACCEPTANCE: { required: true, status: "PENDING" },
            IDENTITY_VALIDATION: { required: true, status: "FAILED" },
          },
        },
      });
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
      expect(captureException).not.toHaveBeenCalled();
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

      await expect(manteca.getProvider(account)).resolves.toStrictEqual({
        onramp: { currencies: ["ARS", "USD"] },
        offramp: { currencies: ["ARS"] },
        status: "NOT_STARTED",
      });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("manteca onboarding incomplete"), {
        level: "warning",
        fingerprint: ["{{ default }}", "manteca onboarding incomplete"],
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

      await expect(manteca.getProvider(account, "BR")).resolves.toStrictEqual({
        onramp: { currencies: ["ARS", "USD"] },
        offramp: { currencies: ["ARS"] },
        status: "CONTACT_SUPPORT",
      });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("manteca onboarding expired"), {
        level: "warning",
        fingerprint: ["{{ default }}", "manteca onboarding expired"],
        contexts: { onboarding },
      });
    });

    it.each([
      [
        "fep documentation",
        {
          BASIC_PERSONAL_DATA_DEFINITION: { required: true, status: "COMPLETED" },
          FEP_DOCUMENTATION_VALIDATION: { required: true, status: "PENDING" },
          IDENTITY_DECLARATION: { required: true, status: "COMPLETED" },
          IDENTITY_VALIDATION: { required: true, status: "COMPLETED" },
          PEP_DOCUMENTATION_VALIDATION: { required: false, status: "PENDING" },
          POLITICAL_CONSTRAINTS_VALIDATION: { required: true, status: "COMPLETED" },
          SECURITY_VALIDATION: { required: true, status: "COMPLETED" },
          TYC_ACCEPTANCE: { required: false, status: "COMPLETED" },
        },
      ],
      [
        "pep documentation beside pending terms",
        {
          PEP_DOCUMENTATION_VALIDATION: { required: true, status: "PENDING" },
          POLITICAL_CONSTRAINTS_VALIDATION: { required: true, status: "COMPLETED" },
          TYC_ACCEPTANCE: { required: true, status: "PENDING" },
        },
      ],
    ])("returns CONTACT_SUPPORT and warns with pending %s", async (_, onboarding) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse({ ...mockOnboardingUser, onboarding }));

      await expect(manteca.getProvider(account, "AR")).resolves.toStrictEqual({
        onramp: { currencies: ["ARS", "USD"] },
        offramp: { currencies: ["ARS"] },
        status: "CONTACT_SUPPORT",
      });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("manteca documentation pending"), {
        level: "warning",
        fingerprint: ["{{ default }}", "manteca documentation pending"],
        contexts: { onboarding },
      });
    });

    it.each([
      ["fep", { FEP_DOCUMENTATION_VALIDATION: { required: true, status: "IN_PROGRESS" } }],
      ["pep", { PEP_DOCUMENTATION_VALIDATION: { required: true, status: "IN_PROGRESS" } }],
    ])("returns ONBOARDING with %s documentation in review", async (_, onboarding) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse({ ...mockOnboardingUser, onboarding }));

      await expect(manteca.getProvider(account, "AR")).resolves.toStrictEqual({
        onramp: { currencies: ["ARS", "USD"] },
        offramp: { currencies: ["ARS"] },
        status: "ONBOARDING",
      });
      expect(captureException).not.toHaveBeenCalled();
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
        "pending fep documentation that is not required",
        { FEP_DOCUMENTATION_VALIDATION: { required: false, status: "PENDING" } },
      ],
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
        offramp: { currencies: ["ARS"] },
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
        offramp: { currencies: ["ARS"] },
        status: "ONBOARDING",
      });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("manteca onboarding stuck"), {
        level: "warning",
        fingerprint: ["{{ default }}", "manteca onboarding stuck"],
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
        .mockResolvedValueOnce(mockFetchResponse(cvu(account)))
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
        offramp: { currencies: ["ARS"] },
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
        offramp: { currencies: ["ARS"] },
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
        offramp: { currencies: ["ARS"] },
        status: "CONTACT_SUPPORT",
      });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("unknown manteca value"), {
        level: "warning",
        fingerprint: ["{{ default }}", "user", "REVIEWING"],
        contexts: { manteca: { field: "user", value: "REVIEWING" } },
      });
    });

    it("lists ars for offramp to an active user in argentina", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(mockActiveUser))
        .mockResolvedValueOnce(mockFetchResponse([]));

      const result = await manteca.getProvider(account, "AR");

      expect(result.offramp).toStrictEqual({ currencies: ["ARS"] });
    });

    it.each([
      ["brl", "BRAZIL", ["BRL"], ["BRL"]],
      ["cop", "COLOMBIA", [], ["COP"]],
    ] as const)("lists %s for offramp to an active user in its country", async (_, exchange, onramp, offramp) => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockActiveUser, exchange }));
      if (exchange === "BRAZIL") {
        fetchSpy.mockResolvedValueOnce(
          mockFetchResponse({ address: "a1b2", status: "ACTIVE", externalId: `${account.slice(2)}-BRL` }),
        );
      }
      fetchSpy.mockResolvedValueOnce(mockFetchResponse([]));

      const result = await manteca.getProvider(account, "AR");

      expect(result).toStrictEqual({
        onramp: { currencies: onramp },
        offramp: { currencies: offramp },
        status: "ACTIVE",
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("lists no offramp currency to an active user where manteca has no offramp", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockActiveUser, exchange: "MEXICO" }))
        .mockResolvedValueOnce(mockFetchResponse([]));

      const result = await manteca.getProvider(account, "AR");

      expect(result).toStrictEqual({ onramp: { currencies: [] }, offramp: { currencies: [] }, status: "ACTIVE" });
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["CO", [], []],
      ["MX", [], []],
    ] as const)(
      "lists the offramp currency of %s before onboarding only where manteca onboards",
      async (country, onramp, offramp) => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
          ok: false,
          status: 404,
          text: () => Promise.resolve("USER_NF"),
        } as Response);

        const result = await manteca.getProvider(account, country);

        expect(result).toStrictEqual({
          onramp: { currencies: onramp },
          offramp: { currencies: offramp },
          status: "NOT_STARTED",
        });
        expect(captureException).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["offers BRL", mockFetchError(404, JSON.stringify({ status: 404, internalStatus: "ACCOUNT_NF" })), ["BRL"]],
      ["hides BRL on FORBIDDEN", mockFetchError(403, JSON.stringify({ status: 403, internalStatus: "FORBIDDEN" })), []],
      [
        "hides BRL on PERMISSIONS",
        mockFetchError(403, JSON.stringify({ status: 403, internalStatus: "PERMISSIONS" })),
        [],
      ],
    ])("%s to a brazilian before onboarding", async (_, virtual, onramp) => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(404, "USER_NF"))
        .mockResolvedValueOnce(virtual);

      await expect(manteca.getProvider(account, "BR")).resolves.toStrictEqual({
        onramp: { currencies: onramp },
        offramp: { currencies: ["BRL"] },
        status: "NOT_STARTED",
      });
      expect(fetchSpy.mock.calls[1]?.[0]).toBe(`https://manteca.test/wallet/v1/accounts/${account.slice(2)}-BRL`);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("offers BRL to a brazilian before onboarding when the account read fails", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(404, "USER_NF"))
        .mockResolvedValueOnce(mockFetchError(500, "internal"));

      await expect(manteca.getProvider(account, "BR")).resolves.toStrictEqual({
        onramp: { currencies: ["BRL"] },
        offramp: { currencies: ["BRL"] },
        status: "NOT_STARTED",
      });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), { level: "error" });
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
        offramp: { currencies: [] },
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

    it("activates an active argentine while virtual accounts are not enabled", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(mockActiveUser))
        .mockResolvedValueOnce(mockFetchError(403, JSON.stringify({ status: 403, internalStatus: "PERMISSIONS" })));

      await expect(manteca.onboarding(account, credentialId)).resolves.toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(fetchSpy.mock.calls[1]?.[0]).toBe("https://manteca.test/wallet/v1/user-actions/assign-virtual-account");
      expect(captureException).not.toHaveBeenCalled();
    });

    it("skips the wallet onboarding of an argentine while virtual accounts are not enabled", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockActiveUser, platformStatus: { WALLET: "ONBOARDING" } }))
        .mockResolvedValueOnce(mockFetchError(403, JSON.stringify({ status: 403, internalStatus: "PERMISSIONS" })));

      await expect(manteca.onboarding(account, credentialId)).resolves.toBeUndefined();
      expect(fetchSpy.mock.calls.map(([input]) => input)).toStrictEqual([
        `https://manteca.test/crypto/v2/users/${account.slice(2)}`,
        `https://manteca.test/wallet/v1/accounts/${account.slice(2)}-ARS`,
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("only assigns the cvu when user is already active", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(mockActiveUser))
        .mockResolvedValueOnce(mockFetchResponse(cvu(account)));

      await expect(manteca.onboarding(account, credentialId)).resolves.toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(JSON.parse(fetchSpy.mock.calls[1]?.[1]?.body as string)).toStrictEqual({
        userAnyId: account.slice(2),
        asset: "ARS",
        externalId: `${account.slice(2)}-ARS`,
      });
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
        )
        .mockResolvedValueOnce(mockFetchError(404, JSON.stringify({ status: 404, internalStatus: "ACCOUNT_NF" })));

      await expect(manteca.onboarding(account, credentialId)).rejects.toThrow("manteca user inactive");
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it.each(["ONBOARDING", "INACTIVE"])("skips a %s wallet while virtual accounts are not enabled", async (wallet) => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          mockFetchResponse({ ...mockActiveUser, exchange: "BRAZIL", platformStatus: { WALLET: wallet } }),
        )
        .mockResolvedValueOnce(mockFetchError(403, JSON.stringify({ status: 403, internalStatus: "PERMISSIONS" })));

      await expect(manteca.onboarding(account, credentialId)).resolves.toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(fetchSpy).not.toHaveBeenCalledWith(expect.stringContaining("assign-virtual-account"), expect.anything());
      expect(captureException).not.toHaveBeenCalled();
    });

    it("activates an active brazilian while virtual accounts are not enabled", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockActiveUser, exchange: "BRAZIL" }))
        .mockResolvedValueOnce(mockFetchError(403, JSON.stringify({ status: 403, internalStatus: "PERMISSIONS" })));

      await expect(manteca.onboarding(account, credentialId)).resolves.toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(fetchSpy.mock.calls[1]?.[0]).toBe("https://manteca.test/wallet/v1/user-actions/assign-virtual-account");
      expect(captureException).not.toHaveBeenCalled();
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

    it("throws missing fields when the persona account lacks manteca fields", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(404, "USER_NF"))
        .mockResolvedValueOnce(
          mockFetchResponse({
            data: [
              {
                ...mockPersonaAccount,
                attributes: {
                  ...mockPersonaAccount.attributes,
                  fields: {
                    ...mockPersonaAccount.attributes.fields,
                    isnotfacta: { value: null },
                    tin: { value: null },
                    sex_1: { value: null },
                    manteca_t_c: { value: null },
                  },
                },
              },
            ],
          }),
        );

      await expect(manteca.onboarding(account, credentialId)).rejects.toThrow(new Error("missing fields"));
    });

    it("rethrows a persona account failure", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(404, "USER_NF"))
        .mockResolvedValueOnce(mockFetchError(500, "persona down"));

      await expect(manteca.onboarding(account, credentialId)).rejects.toBeInstanceOf(ServiceError);
    });

    it("rethrows invalid manteca fields of the persona account", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(404, "USER_NF"))
        .mockResolvedValueOnce(
          mockFetchResponse({
            data: [
              {
                ...mockPersonaAccount,
                attributes: {
                  ...mockPersonaAccount.attributes,
                  fields: { ...mockPersonaAccount.attributes.fields, sex_1: { value: "Other" } },
                },
              },
            ],
          }),
        );

      await expect(manteca.onboarding(account, credentialId)).rejects.toBeInstanceOf(ValiError);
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

    it.each([null, { filename: "front.jpg", url: "" }])("throws when front document URL is %o", async (front) => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(404, "USER_NF"))
        .mockResolvedValueOnce(mockFetchResponse(mockNewUserResponse));
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(mockPersonaAccount);
      vi.spyOn(persona, "getDocumentForManteca").mockResolvedValueOnce(mockIdentityDocument);
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce({
        ...mockDocument,
        attributes: { ...mockDocument.attributes, "front-photo": front },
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
        )
        .mockResolvedValueOnce(mockFetchResponse(cvu(account)));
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
        "https://manteca.test/crypto/v2/onboarding-actions/upload-identity-image",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ userAnyId: account.slice(2), fileName: "back.jpg", side: "BACK" }),
        }),
      );
      expect(fetchSpy.mock.calls.filter(([url]) => url === "https://example.com/front.jpg")).toHaveLength(1);
      expect(fetchSpy.mock.calls.filter(([url]) => url === "https://example.com/back.jpg")).toHaveLength(1);
      expect(fetchSpy).toHaveBeenCalledWith(
        "https://manteca.test/crypto/v2/onboarding-actions/accept-tyc",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ userAnyId: account.slice(2) }) }),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([null, { filename: "back.jpg", url: "" }])("uploads front as back when back is %o", async (back) => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ ...mockActiveUser, onboarding: owed }))
        .mockResolvedValueOnce(mockFetchResponse({ url: "https://presigned.url/front" }))
        .mockResolvedValueOnce(mockFetchResponse({ url: "https://presigned.url/back" }))
        .mockResolvedValueOnce(mockFetchResponse({}));
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(mockPersonaAccount);
      vi.spyOn(persona, "getDocumentForManteca").mockResolvedValueOnce({
        ...mockIdentityDocument,
        id_class: { value: "pp" },
      });
      vi.spyOn(persona, "getDocument").mockResolvedValueOnce({
        ...mockDocument,
        attributes: { ...mockDocument.attributes, "back-photo": back, "id-class": "pp" },
      });

      await expect(manteca.onboarding(account, credentialId)).resolves.toBeUndefined();

      expect(fetchSpy).toHaveBeenCalledWith(
        "https://manteca.test/crypto/v2/onboarding-actions/upload-identity-image",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ userAnyId: account.slice(2), fileName: "front.jpg", side: "BACK" }),
        }),
      );
      expect(fetchSpy.mock.calls.filter(([url]) => url === "https://example.com/front.jpg")).toHaveLength(2);
      expect(fetchSpy).toHaveBeenCalledWith("https://presigned.url/back", expect.objectContaining({ method: "PUT" }));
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
        .mockResolvedValueOnce(mockFetchResponse({ ...mockActiveUser, onboarding }))
        .mockResolvedValueOnce(mockFetchResponse(cvu(account)));
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(mockPersonaAccount);
      vi.spyOn(persona, "getDocumentForManteca").mockResolvedValueOnce(mockIdentityDocument);
      const getDocument = vi.spyOn(persona, "getDocument");

      await expect(manteca.onboarding(account, credentialId)).resolves.toBeUndefined();

      expect(fetchSpy).toHaveBeenCalledTimes(4);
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
      const absent = mockFetchError(404, JSON.stringify({ status: 404, internalStatus: "ACCOUNT_NF" }));

      beforeEach(async () => {
        await redis.del(`kyc:link:${account}`);
      });

      it("gives the same link back for a while instead of asking again", async () => {
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: defined }))
          .mockResolvedValueOnce(absent)
          .mockResolvedValueOnce(mockFetchResponse({ url }))
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: defined }))
          .mockResolvedValueOnce(absent);

        await expect(manteca.onboarding(account, credentialId)).resolves.toStrictEqual({ url });
        await expect(manteca.onboarding(account, credentialId)).resolves.toStrictEqual({ url });
        expect(fetchSpy).toHaveBeenCalledTimes(5);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("gives the link when the account read fails", async () => {
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: defined }))
          .mockResolvedValueOnce(mockFetchError(500, "internal"))
          .mockResolvedValueOnce(mockFetchResponse({ url }));

        await expect(manteca.onboarding(account, credentialId)).resolves.toStrictEqual({ url });
        expect(fetchSpy).toHaveBeenCalledTimes(3);
        expect(fetchSpy).not.toHaveBeenCalledWith(expect.stringContaining("assign-virtual-account"), expect.anything());
        expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), { level: "error" });
      });

      it.each([
        ["missing", missing],
        ["without a task", {}],
      ])("sends personal data %s, then reuses the saved link", async (_, onboarding) => {
        const saved = "https://liveness.manteca.dev/session/old";
        await redis.set(`kyc:link:${account}`, saved, "EX", 300);
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding }))
          .mockResolvedValueOnce(absent)
          .mockResolvedValueOnce({
            ok: true,
            status: 204,
            arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
          } as Response);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(brazilian);

        await expect(manteca.onboarding(account, credentialId)).resolves.toStrictEqual({ url: saved });
        expect(fetchSpy.mock.calls.map(([input]) => input)).toStrictEqual([
          `https://manteca.test/crypto/v2/users/${account.slice(2)}`,
          `https://manteca.test/wallet/v1/accounts/${account.slice(2)}-BRL`,
          "https://manteca.test/wallet/v1/onboarding-actions/define-personal-data",
        ]);
        await expect(redis.get(`kyc:link:${account}`)).resolves.toBe(saved);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("asks manteca for the link when the saved one can't be read", async () => {
        const error = new Error("redis down");
        vi.spyOn(redis, "get").mockRejectedValueOnce(error);
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: defined }))
          .mockResolvedValueOnce(absent)
          .mockResolvedValueOnce(mockFetchResponse({ url }));

        await expect(manteca.onboarding(account, credentialId)).resolves.toStrictEqual({ url });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
          level: "warning",
          fingerprint: ["{{ default }}", "manteca-kyc-link"],
        });
      });

      it("gives the link back when it can't be saved", async () => {
        const error = new Error("redis down");
        vi.spyOn(redis, "set").mockRejectedValueOnce(error);
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: defined }))
          .mockResolvedValueOnce(absent)
          .mockResolvedValueOnce(mockFetchResponse({ url }));

        await expect(manteca.onboarding(account, credentialId)).resolves.toStrictEqual({ url });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
          level: "warning",
          fingerprint: ["{{ default }}", "manteca-kyc-link"],
        });
      });

      it("saves nothing after a link that was not ready", async () => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: defined }))
          .mockResolvedValueOnce(absent)
          .mockResolvedValueOnce(
            mockFetchError(409, JSON.stringify({ status: 409, internalStatus: "LIVENESS_URL_NOT_READY" })),
          );

        await expect(manteca.onboarding(account, credentialId)).resolves.toBe("not ready");
        await expect(redis.exists(`kyc:link:${account}`)).resolves.toBe(0);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("answers pending without a link once the liveness is done", async () => {
        await redis.set(`kyc:link:${account}`, url, "EX", 300);
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            mockFetchResponse({
              ...wallet,
              onboarding: {
                BASIC_PERSONAL_DATA_DEFINITION_VA: { required: false, status: "COMPLETED" },
                EXTERNAL_LIVENESS_VALIDATION: { required: false, status: "COMPLETED" },
              },
            }),
          )
          .mockResolvedValueOnce(absent);

        await expect(manteca.onboarding(account, credentialId)).resolves.toBe("pending");
        expect(captureException).not.toHaveBeenCalled();
      });

      it("saves nothing after a failed request", async () => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: defined }))
          .mockResolvedValueOnce(absent)
          .mockResolvedValueOnce(mockFetchError(500, "internal"));

        await expect(manteca.onboarding(account, credentialId)).rejects.toBeInstanceOf(ServiceError);
        expect(captureException).not.toHaveBeenCalled();
        await expect(redis.exists(`kyc:link:${account}`)).resolves.toBe(0);
      });

      it("sends the address and nationality, then returns the liveness link", async () => {
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: missing }))
          .mockResolvedValueOnce(absent)
          .mockResolvedValueOnce({
            ok: true,
            status: 204,
            arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
          } as Response)
          .mockResolvedValueOnce(mockFetchResponse({ url }));
        const getAccount = vi.spyOn(persona, "getAccount").mockResolvedValueOnce(brazilian);

        await expect(manteca.onboarding(account, credentialId)).resolves.toStrictEqual({ url });

        expect(getAccount).toHaveBeenCalledExactlyOnceWith(credentialId, "manteca");
        expect(fetchSpy.mock.calls[2]?.[0]).toBe(
          "https://manteca.test/wallet/v1/onboarding-actions/define-personal-data",
        );
        expect(JSON.parse(fetchSpy.mock.calls[2]?.[1]?.body as string)).toStrictEqual({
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
        expect(fetchSpy.mock.calls[3]?.[0]).toBe(
          "https://manteca.test/wallet/v1/onboarding-actions/perform-external-liveness",
        );
        expect(JSON.parse(fetchSpy.mock.calls[3]?.[1]?.body as string)).toStrictEqual({ userAnyId: account.slice(2) });
        expect(fetchSpy).toHaveBeenCalledTimes(4);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("sends a street without number as without number", async () => {
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: missing, externalId: undefined }))
          .mockResolvedValueOnce(absent)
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

        expect(JSON.parse(fetchSpy.mock.calls[2]?.[1]?.body as string)).toStrictEqual({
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
          .mockResolvedValueOnce(absent)
          .mockResolvedValueOnce(mockFetchResponse({}))
          .mockResolvedValueOnce(mockFetchResponse({ url }));
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
          ...brazilian,
          attributes: { ...brazilian.attributes, "address-street-1": line, "address-street-2": complement },
        });

        await expect(manteca.onboarding(account, credentialId)).resolves.toStrictEqual({ url });

        expect(JSON.parse(fetchSpy.mock.calls[2]?.[1]?.body as string)).toMatchObject({
          personalData: { address: { street, numeration, apartment } },
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("keeps going when manteca already has the personal data", async () => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: missing }))
          .mockResolvedValueOnce(absent)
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
          .mockResolvedValueOnce(absent)
          .mockResolvedValueOnce(response);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(brazilian);

        await expect(manteca.onboarding(account, credentialId)).rejects.toBeInstanceOf(ServiceError);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("fails with missing fields when the persona account lacks one", async () => {
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: missing }))
          .mockResolvedValueOnce(absent);
        vi.spyOn(persona, "getAccount").mockRejectedValueOnce(
          new ValiError([
            {
              kind: "schema",
              type: "string",
              input: undefined,
              expected: "string",
              received: "undefined",
              message: "Invalid type: Expected string but received undefined",
            } as never,
          ]),
        );

        await expect(manteca.onboarding(account, credentialId)).rejects.toThrow("missing fields");
        expect(fetchSpy).toHaveBeenCalledTimes(2);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("fails without a persona account", async () => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: missing }))
          .mockResolvedValueOnce(absent);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined

        await expect(manteca.onboarding(account, credentialId)).rejects.toThrow("no persona account");
        expect(captureException).not.toHaveBeenCalled();
      });

      it("sends the personal data of a new brazilian read back after a timeout with its persona account", async () => {
        const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchError(404, "USER_NF"))
          .mockRejectedValueOnce(timeout)
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: missing }))
          .mockResolvedValueOnce(absent)
          .mockResolvedValueOnce({
            ok: true,
            status: 204,
            arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
          } as Response)
          .mockResolvedValueOnce(mockFetchResponse({ url }));
        const getAccount = vi.spyOn(persona, "getAccount").mockResolvedValueOnce(brazilian);
        vi.spyOn(persona, "getDocumentForManteca").mockResolvedValueOnce(mockIdentityDocument);

        await expect(manteca.onboarding(account, credentialId)).resolves.toStrictEqual({ url });

        expect(getAccount).toHaveBeenCalledExactlyOnceWith(credentialId, "manteca");
        expect(fetchSpy.mock.calls.map(([input]) => input)).toStrictEqual([
          `https://manteca.test/crypto/v2/users/${account.slice(2)}`,
          "https://manteca.test/crypto/v2/onboarding-actions/initial",
          `https://manteca.test/crypto/v2/users/${account.slice(2)}`,
          `https://manteca.test/wallet/v1/accounts/${account.slice(2)}-BRL`,
          "https://manteca.test/wallet/v1/onboarding-actions/define-personal-data",
          "https://manteca.test/wallet/v1/onboarding-actions/perform-external-liveness",
        ]);
        expect(JSON.parse(fetchSpy.mock.calls[4]?.[1]?.body as string)).toStrictEqual({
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
        expect(captureException).toHaveBeenCalledExactlyOnceWith(timeout, {
          level: "warning",
          fingerprint: ["{{ default }}", "manteca onboarding timeout"],
        });
      });

      it("returns a new liveness link once the personal data is in", async () => {
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: defined }))
          .mockResolvedValueOnce(absent)
          .mockResolvedValueOnce(mockFetchResponse({ url }));
        const getAccount = vi.spyOn(persona, "getAccount");

        await expect(manteca.onboarding(account, credentialId)).resolves.toStrictEqual({ url });

        expect(getAccount).not.toHaveBeenCalled();
        expect(fetchSpy).toHaveBeenCalledTimes(3);
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        "http://liveness.manteca.dev/session/9f2c1b7a3d",
        "ftp://liveness.manteca.dev/session/9f2c1b7a3d",
        "liveness",
      ])("fails on a liveness link that is not https: %s", async (link) => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: defined }))
          .mockResolvedValueOnce(absent)
          .mockResolvedValueOnce(mockFetchResponse({ url: link }));

        await expect(manteca.onboarding(account, credentialId)).rejects.toThrow("invalid liveness link");
        await expect(redis.get(`kyc:link:${account}`)).resolves.toBeNull();
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each(["LIVENESS_URL_NOT_READY", "LIVENESS_RESTART_FAILED"])(
        "answers not ready when manteca answers %s",
        async (internalStatus) => {
          vi.spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: defined }))
            .mockResolvedValueOnce(absent)
            .mockResolvedValueOnce(mockFetchError(409, JSON.stringify({ status: 409, internalStatus })));

          await expect(manteca.onboarding(account, credentialId)).resolves.toBe("not ready");
          expect(captureException).not.toHaveBeenCalled();
        },
      );

      it("reports a user manteca refuses the liveness to", async () => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse({ ...wallet, onboarding: defined }))
          .mockResolvedValueOnce(absent)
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
          .mockResolvedValueOnce(absent)
          .mockResolvedValueOnce(mockFetchResponse({ url }));

        await expect(manteca.onboarding(account, credentialId)).resolves.toStrictEqual({ url });
        expect(fetchSpy).toHaveBeenCalledTimes(3);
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
          .mockResolvedValueOnce(absent)
          .mockResolvedValueOnce(mockFetchResponse({}));
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(brazilian);

        await expect(manteca.onboarding(account, credentialId)).resolves.toBe("pending");
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("manteca personal data failed"), {
          level: "warning",
        });
        expect(fetchSpy.mock.calls[2]?.[0]).toBe(
          "https://manteca.test/wallet/v1/onboarding-actions/define-personal-data",
        );
        expect(fetchSpy).toHaveBeenCalledTimes(3);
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
          .mockResolvedValueOnce(absent)
          .mockResolvedValueOnce(response);

        await expect(manteca.onboarding(account, credentialId)).rejects.toBeInstanceOf(ServiceError);
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each(["IN_PROGRESS", "COMPLETED"])("waits once the liveness is done and the data is %s", async (status) => {
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            mockFetchResponse({
              ...wallet,
              onboarding: {
                BASIC_PERSONAL_DATA_DEFINITION_VA: { required: false, status },
                EXTERNAL_LIVENESS_VALIDATION: { required: false, status: "COMPLETED" },
              },
            }),
          )
          .mockResolvedValueOnce(absent);

        await expect(manteca.onboarding(account, credentialId)).resolves.toBe("pending");
        expect(fetchSpy).toHaveBeenCalledTimes(2);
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
      expect(captureException).not.toHaveBeenCalled();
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
        sender: { legalId: "12345678", exchange: "ARGENTINA" },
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

    it("returns the iso code of a country that uses the dollar", async () => {
      const lock = {
        code: "1389ce57-0098-443b-b833-7c1ec6757f8c",
        type: "QR3",
        companyId: "68a6270d62a6d9f582f40c00",
        userId: "6adff39f0ee31861fc20cdaf",
        userNumberId: "100114168",
        sender: { exchange: "PANAMA", legalId: "812345678" },
        paymentAssetAmount: "5.00",
        paymentAsset: "PUSD",
        paymentAgainstAmount: "5.05500000",
        expireAt: "2026-12-23T20:12:43.000-03:00",
        creationTime: "2026-12-23T20:07:43.634-03:00",
      };
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(lock));

      await expect(
        manteca.lockPayment({
          paymentDestination: "qr",
          against: "USDC",
          sender: { legalIdNationality: "PANAMA", legalId: "812345678", name: "JANE", surname: "DOE" },
        }),
      ).resolves.toStrictEqual({ ...lock, paymentAsset: "PAB" });
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      [
        "invalid amount",
        400,
        {
          internalStatus: "BAD_REQUEST",
          message: "Bad request.",
          errors: ["amount has wrong value 0.00. Value should be valid number string in range (0,9007199254740991]."],
        },
      ],
      [
        "invalid pay",
        400,
        { internalStatus: "PAYMENT_DESTINATION", message: "Payment destination seems to be invalid" },
      ],
      ["invalid pay", 400, { internalStatus: "PAYMENT_DESTINATION_AMOUNT" }],
      ["invalid pay", 400, { internalStatus: "PAYMENT_DESTINATION_DECODING_ERROR" }],
      ["missing amount", 400, { internalStatus: "PAYMENT_DESTINATION_MISSING_AMOUNT" }],
      ["expired pay", 409, { internalStatus: "PAYMENT_DESTINATION_EXPIRED" }],
      ["invalid pay", 409, { internalStatus: "PAYMENT_DESTINATION_NOT_FOUND" }],
    ])("throws %s when manteca rejects the user input", async (code, status, body) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(status, JSON.stringify(body)));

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
      [400, "PAYMENT_DESTINATION", "invalid pay"],
      [400, "PAYMENT_DESTINATION_AMOUNT", "invalid pay"],
      [400, "PAYMENT_DESTINATION_DECODING_ERROR", "invalid pay"],
      [409, "PAYMENT_DESTINATION_NOT_FOUND", "invalid pay"],
      [400, "PAYMENT_DESTINATION_MISSING_AMOUNT", "missing amount"],
      [409, "PAYMENT_DESTINATION_EXPIRED", "expired pay"],
    ])("records the %s %s pay rejection", async (status, internalStatus, code) => {
      const setAttributes = vi.fn<Span["setAttributes"]>();
      vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttributes } as unknown as Span);
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(status, JSON.stringify({ internalStatus })));

      await expect(
        manteca.lockPayment({
          paymentDestination: "qr3",
          against: "USDC",
          sender: { legalIdNationality: "AR", legalId: "12345678", name: "JANE", surname: "DOE" },
        }),
      ).rejects.toThrow(new Error(code));
      expect(setAttributes).toHaveBeenCalledExactlyOnceWith({ "pay.rejection": internalStatus });
    });

    describe.each([
      [400, "PAYMENT_DESTINATION_DECODING_ERROR"],
      [409, "PAYMENT_DESTINATION_NOT_FOUND"],
    ])("with a %i %s", (status, internalStatus) => {
      it.each([
        ["missing amount", "a static emv code without amount", "00020101021153030325802AR6304E01B", undefined, true],
        ["missing amount", "a dynamic emv code without amount", "00020101021253030325802AR6304E069", undefined, true],
        ["invalid pay", "an emv code without amount sent with one", "00020101021153030325802AR6304E01B", "100", false],
        ["invalid pay", "an emv code with an amount", "00020101021153030325406100.005802AR6304205F", undefined, false],
        ["invalid pay", "a code that isn't emv", "qr3", undefined, false],
        [
          "invalid pay",
          "an emv code with a zero amount",
          "000201010211530303254040.005802AR63049B53",
          undefined,
          false,
        ],
      ])("throws %s for %s", async (code, _, paymentDestination, amount, pending) => {
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttributes } as unknown as Span);
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(status, JSON.stringify({ internalStatus })));

        await expect(
          manteca.lockPayment({
            paymentDestination,
            amount,
            against: "USDC",
            sender: { legalIdNationality: "AR", legalId: "12345678", name: "JANE", surname: "DOE" },
          }),
        ).rejects.toThrow(new Error(code));
        expect(setAttributes).toHaveBeenCalledExactlyOnceWith(
          pending ? { "pay.rejection": internalStatus, "pay.pending": true } : { "pay.rejection": internalStatus },
        );
        expect(captureException).not.toHaveBeenCalled();
      });

      it("throws missing amount without an active span", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(status, JSON.stringify({ internalStatus })));

        await expect(
          manteca.lockPayment({
            paymentDestination: "00020101021153030325802AR6304E01B",
            against: "USDC",
            sender: { legalIdNationality: "AR", legalId: "12345678", name: "JANE", surname: "DOE" },
          }),
        ).rejects.toThrow(new Error("missing amount"));
        expect(captureException).not.toHaveBeenCalled();
      });
    });

    it.each([
      ["max amount", 400, "PAYMENT_MAX_AMOUNT"],
      ["merchant blocked", 400, "MERCHANT_BLOCKED"],
      ["pay unavailable", 503, "PAYMENT_DESTINATION_DECODING_DISABLED"],
      ["pay unavailable", 503, "FAILED_TO_CONNECT_WITH_PROVIDER"],
    ])("throws %s for a %s %s lock refusal", async (code, status, internalStatus) => {
      const setAttributes = vi.fn<Span["setAttributes"]>();
      vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttributes } as unknown as Span);
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(status, JSON.stringify({ internalStatus })));

      await expect(
        manteca.lockPayment({
          paymentDestination: "qr3",
          amount: "1000",
          against: "USDC",
          sender: { legalIdNationality: "AR", legalId: "12345678", name: "JANE", surname: "DOE" },
        }),
      ).rejects.toThrow(new Error(code));
      expect(setAttributes).toHaveBeenCalledExactlyOnceWith({ "pay.rejection": internalStatus });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error(internalStatus), {
        level: "warning",
        fingerprint: ["pay-lock-refused", internalStatus],
      });
    });

    it.each([
      [
        "an unlisted status",
        JSON.stringify({ internalStatus: "PAYMENT_DESTINATION_UNLISTED" }),
        "PAYMENT_DESTINATION_UNLISTED",
        true,
      ],
      ["a non-json body without an active span", "PAYMENT_DESTINATION rejected", "unknown", false],
    ])("throws invalid pay and warns for %s", async (_, body, fingerprint, active) => {
      const setAttributes = vi.fn<Span["setAttributes"]>();
      if (active) vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttributes } as unknown as Span);
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(400, body));

      await expect(
        manteca.lockPayment({
          paymentDestination: "qr3",
          against: "USDC",
          sender: { legalIdNationality: "AR", legalId: "12345678", name: "JANE", surname: "DOE" },
        }),
      ).rejects.toThrow(new Error("invalid pay"));
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), {
        level: "warning",
        fingerprint: ["pay-destination-unknown", fingerprint],
      });
      expect(setAttributes.mock.calls).toStrictEqual(active ? [[{ "pay.rejection": "unknown" }]] : []);
    });

    it("rethrows a destination status on a server error", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchError(502, JSON.stringify({ internalStatus: "PAYMENT_DESTINATION_MISSING_AMOUNT" })),
      );

      await expect(
        manteca.lockPayment({
          paymentDestination: "qr3",
          against: "USDC",
          sender: { legalIdNationality: "AR", legalId: "12345678", name: "JANE", surname: "DOE" },
        }),
      ).rejects.toBeInstanceOf(ServiceError);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws not supported currency when manteca has payments disabled in the country", async () => {
      const body = { internalStatus: "PERMISSIONS", message: "User is not enabled for QR payments in this country" };
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(403, JSON.stringify(body)));

      await expect(
        manteca.lockPayment({
          paymentDestination: "qr3",
          against: "USDC",
          sender: { legalIdNationality: "AR", legalId: "12345678", name: "JANE", surname: "DOE" },
        }),
      ).rejects.toThrow(new Error("not supported currency"));
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), {
        level: "warning",
        fingerprint: ["pay-country-not-enabled"],
      });
    });

    it.each([
      ["ARS", "00020101021153030325802AR6304E01B"],
      ["unknown", "qr3"],
    ])("throws not available when manteca hasn't enabled the %s currency for the company", async (currency, code) => {
      const body = { internalStatus: "PERMISSIONS", message: "Company has no such permission." };
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(403, JSON.stringify(body)));

      await expect(
        manteca.lockPayment({
          paymentDestination: code,
          amount: "100",
          against: "USDC",
          sender: { legalIdNationality: "VE", legalId: "12345678", name: "JANE", surname: "DOE" },
        }),
      ).rejects.toThrow(new Error("not available"));
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), {
        level: "warning",
        fingerprint: ["pay-company-not-enabled", currency],
      });
    });

    it("rethrows another manteca permission error", async () => {
      const body = { internalStatus: "PERMISSIONS", message: "Forbidden" };
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(403, JSON.stringify(body)));

      await expect(
        manteca.lockPayment({
          paymentDestination: "qr3",
          against: "USDC",
          sender: { legalIdNationality: "AR", legalId: "12345678", name: "JANE", surname: "DOE" },
        }),
      ).rejects.toBeInstanceOf(ServiceError);
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["PAYER_BLOCKED", { internalStatus: "PAYER_BLOCKED", message: "Payer is blocked" }],
      ["PAYER_NAME_MISMATCH", { internalStatus: "PAYER_NAME_MISMATCH" }],
      ["RESTRICTED_NATIONALITY", { internalStatus: "RESTRICTED_NATIONALITY" }],
      [
        "INVALID_LEGAL_ID",
        { internalStatus: "BAD_REQUEST", errors: ["legalId has wrong value 2099. Value should be 11 digits."] },
      ],
    ])("records the %s payer rejection", async (rejection, body) => {
      const setAttributes = vi.fn<Span["setAttributes"]>();
      vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttributes } as unknown as Span);
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(400, JSON.stringify(body)));

      await expect(
        manteca.lockPayment({
          paymentDestination: "qr3",
          against: "USDC",
          sender: { legalIdNationality: "AR", legalId: "12345678", name: "JANE", surname: "DOE" },
        }),
      ).rejects.toThrow(new Error("payer rejected"));
      expect(setAttributes).toHaveBeenCalledExactlyOnceWith({ "pay.rejection": rejection });
      expect(vi.mocked(captureException).mock.calls).toStrictEqual([
        [new Error(rejection), { level: "warning", fingerprint: ["pay-payer-rejected", rejection] }],
      ]);
    });

    it.each([null, ""])("locks when manteca echoes %j as the exchange", async (exchange) => {
      const echoed = {
        code: "fa44218d-7b3c-4a1e-bc9f-2d5e8f01c3a7",
        type: "QR3",
        companyId: "64a1b2c3d4e5f6a7b8c9d0e1",
        userId: "64a1b2c3d4e5f6a7b8c9d0e2",
        userNumberId: "12345",
        sender: { legalId: "12345678", exchange },
        paymentAssetAmount: "15000.00",
        paymentAsset: "ARS",
        paymentPrice: "1250.50",
        paymentAgainstAmount: "12.00",
        expireAt: "2026-02-21T15:30:00.000Z",
        creationTime: "2026-02-21T15:25:00.000Z",
      };
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(echoed));

      await expect(
        manteca.lockPayment({
          paymentDestination: "qr3",
          against: "USDC",
          sender: { legalIdNationality: "AR", legalId: "12345678", name: "JANE", surname: "DOE" },
        }),
      ).resolves.toStrictEqual(echoed);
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

      await expect(manteca.executePayment("lock-code", "0xabc")).resolves.toStrictEqual({ ...synthetic, details: {} });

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
        details: {},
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
        sender: { legalId: "30123456", exchange: "ARGENTINA" },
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

    it("returns the iso code of a country that uses the dollar", async () => {
      const lock = {
        code: "1389ce57-0098-443b-b833-7c1ec6757f8c",
        type: "QR3",
        companyId: "68a6270d62a6d9f582f40c00",
        userId: "6adff39f0ee31861fc20cdaf",
        userNumberId: "100114168",
        sender: { exchange: "PANAMA", legalId: "812345678" },
        paymentAssetAmount: "5.00",
        paymentAsset: "PUSD",
        paymentAgainstAmount: "5.05500000",
        expireAt: "2026-12-23T20:12:43.000-03:00",
        creationTime: "2026-12-23T20:07:43.634-03:00",
      };
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(lock));

      await expect(manteca.getPaymentLock(lock.code)).resolves.toStrictEqual({
        ...lock,
        paymentAsset: "PAB",
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("keeps an asset that names no currency", async () => {
      const lock = {
        code: "1389ce57-0098-443b-b833-7c1ec6757f8c",
        type: "QR3",
        companyId: "68a6270d62a6d9f582f40c00",
        userId: "6adff39f0ee31861fc20cdaf",
        userNumberId: "100114168",
        paymentAssetAmount: "5.00",
        paymentAsset: "POINTS",
        paymentAgainstAmount: "5.05500000",
        expireAt: "2026-12-23T20:12:43.000-03:00",
        creationTime: "2026-12-23T20:07:43.634-03:00",
      };
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(lock));

      await expect(manteca.getPaymentLock(lock.code)).resolves.toStrictEqual(lock);
      expect(captureException).not.toHaveBeenCalled();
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

    it("returns the errors of the stages of a cancelled synthetic", async () => {
      const synthetic = {
        id: "6af4be64204ef0670ed08a32",
        numberId: "70528",
        status: "CANCELLED",
        type: "QR3_PAYMENT",
        stages: {
          "1": { stageType: "ORDER", side: "SELL" },
          "2": { stageType: "WITHDRAW", errors: ["P4: Payment blocked by receiver"] },
        },
      };
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(synthetic));

      await expect(manteca.getSynthetic("0xabc")).resolves.toStrictEqual({
        ...synthetic,
        stages: {
          "1": { stageType: "ORDER" },
          "2": { stageType: "WITHDRAW", errors: ["P4: Payment blocked by receiver"] },
        },
      });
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

  describe("getOfframp", () => {
    it("returns the offramp synthetic by external id", async () => {
      const synthetic = {
        externalId: "offramp-123",
        userExternalId: "user",
        status: "ACTIVE",
        expireAt: "2026-12-10T10:30:00.000Z",
        stages: { "2": { stageType: "ORDER", side: "SELL", assetAmount: "3.00000000" } },
      };
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchResponse({
          ...synthetic,
          id: "1",
          type: "RAMP_OPERATION",
          details: { price: "1400", depositAddress: padHex("0xdeb051", { size: 20 }) },
          stages: { ...synthetic.stages, "3": { stageType: "WITHDRAW", legalEntity: "WALLET_ARG" } },
        }),
      );

      await expect(manteca.getOfframp("offramp-123")).resolves.toStrictEqual({
        ...synthetic,
        details: { price: "1400", depositAddress: padHex("0xdeb051", { size: 20 }) },
      });
      expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://manteca.test/crypto/v2/synthetics/offramp-123");
    });

    it("reads a synthetic without stages", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse({ status: "ACTIVE" }));

      await expect(manteca.getOfframp("offramp-123")).resolves.toStrictEqual({
        status: "ACTIVE",
        details: {},
        stages: {},
      });
    });

    it.each([
      ["a zero amount", { stages: { "2": { stageType: "ORDER", assetAmount: "0" } } }],
      ["an amount that does not parse", { stages: { "2": { stageType: "ORDER", assetAmount: "3,0" } } }],
      ["a signed amount", { stages: { "2": { stageType: "ORDER", assetAmount: "+3" } } }],
      ["an infinite amount", { stages: { "2": { stageType: "ORDER", assetAmount: "9".repeat(309) } } }],
    ])("rejects a synthetic with %s", async (_, change) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse({ status: "ACTIVE", ...change }));

      await expect(manteca.getOfframp("offramp-123")).rejects.toThrow("unexpected manteca response");
    });

    it("returns null when the synthetic is not found", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchError(404, JSON.stringify({ internalStatus: "SYNTHETIC_NF", message: "Synthetic not found" })),
      );

      await expect(manteca.getOfframp("offramp-123")).resolves.toBeNull();
    });

    it("throws on other errors", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(500, "internal"));

      await expect(manteca.getOfframp("offramp-123")).rejects.toThrow(ServiceError);
    });
  });

  describe("offramp", () => {
    const userAnyId = "9b1ea28e5b36fb97d8548e60346e727584885e3f";
    const synthetic = {
      externalId: "offramp-6b1162ad",
      userExternalId: userAnyId,
      status: "ACTIVE",
      details: { depositAddress: "0x9B1eA28e5B36fB97d8548E60346e727584885E3f", price: "697.24" },
      stages: {
        "1": { stageType: "DEPOSIT" },
        "2": { stageType: "ORDER", side: "SELL", asset: "USDC", against: "ARS", assetAmount: "2.00000000" },
      },
    };
    const request = {
      externalId: synthetic.externalId,
      userAnyId,
      asset: "USDC",
      against: "ARS",
      assetAmount: "2",
      priceCode: "f29e7903-9431-4bf6-81b4-9287d5a3f6c3",
      skipDeposit: true,
      disallowBalance: true,
      destination: { address: "2850590940090418135201", network: "BANK_TRANSFER" },
    } as const;

    it("previews a destination", async () => {
      const preview = { exchange: "ARGENTINA", asset: "ARS", destination: "perez.mp", recipientLegalId: "20*******89" };
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(preview));

      await expect(manteca.getDestination("perez.mp", "ARGENTINA")).resolves.toStrictEqual(preview);
      expect(fetchSpy.mock.calls[0]?.[0]).toBe(
        "https://manteca.test/crypto/v2/info/withdraw-destination/perez.mp?country=ARGENTINA",
      );
    });

    it("returns null for an unrecognized destination", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchError(400, JSON.stringify({ internalStatus: "WITHDRAW_DESTINATION", message: "invalid" })),
      );

      await expect(manteca.getDestination("perez.mp", "ARGENTINA")).resolves.toBeNull();
    });

    it.each([
      ["destination lookup", () => manteca.getDestination("perez.mp", "ARGENTINA"), []],
      ["offramp creation", () => manteca.createOfframp(request), []],
      ["offramp lookup", () => manteca.getOfframp("offramp-1"), []],
      [
        "offramp recovery",
        () => manteca.createOfframp(request),
        [mockFetchError(409, JSON.stringify({ internalStatus: "SYNTHETIC_EXISTS", message: "perez.mp exists" }))],
      ],
    ])("throws a failed %s without the response body", async (_, call, before) => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      for (const response of before) fetchSpy.mockResolvedValueOnce(response);
      fetchSpy.mockResolvedValueOnce(
        mockFetchError(
          500,
          JSON.stringify({ error: "perez.mp", internalStatus: "INTERNAL", message: "perez.mp failed" }),
        ),
      );

      const error = await call().catch((error_: unknown) => error_);

      expect(error).toBeInstanceOf(ServiceError);
      expect(error).toMatchObject({ name: "MantecaInternal", status: 500, message: "500", cause: undefined });
      expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain("perez");
    });

    it.each([
      [
        "getDestination",
        () => manteca.getDestination("perez.mp", "ARGENTINA"),
        { exchange: "ARGENTINA", recipientName: "PEREZ" },
        [
          { type: "loose_object", path: "asset" },
          { type: "loose_object", path: "destination" },
        ],
      ],
      [
        "createOfframp",
        () => manteca.createOfframp(request),
        { ...synthetic, userExternalId: { name: "PEREZ" } },
        [{ type: "string", path: "userExternalId" }],
      ],
      [
        "getOfframp",
        () => manteca.getOfframp("offramp-1"),
        { ...synthetic, externalId: 7, userExternalId: "PEREZ" },
        [{ type: "string", path: "externalId" }],
      ],
    ])("%s throws an unexpected response without its values", async (_, call, body, cause) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(body));

      const error = await call().catch((error_: unknown) => error_);

      expect(error).toBeInstanceOf(Error);
      expect(error).toHaveProperty("message", "unexpected manteca response");
      expect((error as Error).cause).toStrictEqual(cause);
      expect(JSON.stringify((error as Error).cause)).not.toContain("PEREZ");
    });

    it.each([
      ["destination lookup", () => manteca.getDestination("perez.mp", "ARGENTINA")],
      ["offramp creation", () => manteca.createOfframp(request)],
      ["offramp lookup", () => manteca.getOfframp("offramp-1")],
      ["user lookup", () => manteca.getUser(parse(Address, padHex("0x1", { size: 20 })))],
    ])("throws a malformed %s body without its text", async (_, call) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
        ok: true,
        status: 200,
        arrayBuffer: () => Promise.resolve(new TextEncoder().encode("PEREZ").buffer),
      } as Response);

      const error = await call().catch((error_: unknown) => error_);

      expect(error).toStrictEqual(new Error("unexpected manteca body"));
      expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain("PEREZ");
    });

    it.each([null, 123])("reads a quote price of %s without failing", async (price) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchResponse({
          ...synthetic,
          details: { ...synthetic.details, price },
          stages: { ...synthetic.stages, "2": { ...synthetic.stages["2"], price } },
        }),
      );

      const offramp = await manteca.getOfframp("offramp-1");

      expect(offramp?.details.price).toBe(price);
      expect(offramp?.stages["2"]?.price).toBe(price);
      expect(offramp?.stages["2"]?.assetAmount).toBe(synthetic.stages["2"].assetAmount);
    });

    it.each([null, 123])("reads a deposit address of %s without failing", async (depositAddress) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchResponse({ ...synthetic, details: { ...synthetic.details, depositAddress } }),
      );

      const offramp = await manteca.getOfframp("offramp-1");

      expect(offramp?.details.depositAddress).toBe(depositAddress);
      expect(offramp?.externalId).toBe(synthetic.externalId);
    });

    it("reads a null quote detail as empty", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse({ ...synthetic, details: null }));

      await expect(manteca.getOfframp("offramp-1")).resolves.toStrictEqual({ ...synthetic, details: {} });
    });

    it("creates the offramp", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(synthetic));

      await expect(manteca.createOfframp(request)).resolves.toStrictEqual(synthetic);
      expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://manteca.test/crypto/v2/synthetics/ramp-off");
      expect(fetchSpy.mock.calls[0]?.[1]?.body).toBe(JSON.stringify(request));
    });

    it.each([
      [409, "SYNTHETIC_EXISTS"],
      [400, "DUPLICATE_REQUEST"],
    ])("returns the existing offramp on a %i %s", async (status, internalStatus) => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(status, JSON.stringify({ internalStatus })))
        .mockResolvedValueOnce(mockFetchResponse(synthetic));

      await expect(manteca.createOfframp(request)).resolves.toStrictEqual({ ...synthetic, existing: true });
    });

    it.each([
      ["MIN_SIZE", "invalid order size"],
      ["WITHDRAW_DESTINATION", "invalid destination"],
      ["ADDRESS_LOOP", "invalid destination"],
    ])("maps %s to %s", async (status, message) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchError(400, JSON.stringify({ internalStatus: status })),
      );

      await expect(manteca.createOfframp(request)).rejects.toThrow(message);
    });

    it.each([
      [400, "EXPIRED_LOCK", "expired lock"],
      [404, "PRICE_LOCK_NF", "expired lock"],
      [403, "DEBT_BLOCKED", "offramp unfunded"],
    ])("maps a %i %s to %s with its cause", async (status, internalStatus, message) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(status, JSON.stringify({ internalStatus })));

      const error = await manteca.createOfframp(request).catch((error_: unknown) => error_);

      expect(error).toStrictEqual(new Error(message));
      expect((error as Error).cause).toBeInstanceOf(ServiceError);
      expect((error as Error).cause).toMatchObject({ status });
    });

    it("locks the sell price of the user", async () => {
      const lock = {
        code: "3dfd130e-039a-4ce7-892e-e9a3a67bfb23",
        price: "1021.04",
        expireAt: "2026-12-22T16:30:40.537-03:00",
      };
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(lock));

      await expect(manteca.createPriceLock("100117213", "ARS")).resolves.toStrictEqual(lock);
      expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://manteca.test/crypto/v2/price-locks");
      expect(fetchSpy.mock.calls[0]?.[1]?.body).toBe(
        JSON.stringify({ userAnyId: "100117213", side: "SELL", asset: "USDC", against: "ARS" }),
      );
    });

    it("throws blocked uif on a third-party payout", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(400, JSON.stringify({ internalStatus: "BLOCKED_UIF" })));
      const payout = {
        ...request,
        sender: { legalIdNationality: "ARGENTINA", legalId: "20123456789", name: "Juan", surname: "Perez" },
        recipient: { legalIdNationality: "ARGENTINA" },
      } as const;

      await expect(manteca.createOfframp(payout)).rejects.toThrow("blocked uif");
      expect(fetchSpy.mock.calls[0]?.[1]?.body).toBe(JSON.stringify(payout));
    });

    it("throws blocked uif on an own payout", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchError(400, JSON.stringify({ internalStatus: "BLOCKED_UIF", message: "Needs fund origin." })),
      );

      await expect(manteca.createOfframp(request)).rejects.toThrow("blocked uif");
    });

    it.each([
      ["a server error", 500, { internalStatus: "BLOCKED_UIF" }],
      ["another refusal", 400, { internalStatus: "BAD_REQUEST", message: "BLOCKED_UIF" }],
    ])("rethrows %s that mentions BLOCKED_UIF as a manteca error", async (_, status, body) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(status, JSON.stringify(body)));

      await expect(manteca.createOfframp(request)).rejects.toThrow(ServiceError);
    });

    it("throws third party refused when manteca has not enabled third-party payouts", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchError(403, JSON.stringify({ internalStatus: "PERMISSIONS" })),
      );

      await expect(
        manteca.createOfframp({
          ...request,
          sender: { legalIdNationality: "ARGENTINA", legalId: "20123456789", name: "Juan", surname: "Perez" },
          recipient: { legalIdNationality: "ARGENTINA" },
        }),
      ).rejects.toThrow(new Error("third party refused", { cause: expect.any(ServiceError) }));
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.any(ServiceError), {
        level: "warning",
        fingerprint: ["offramp-third-party-refused"],
      });
    });

    it("throws PERMISSIONS on an own payout as a manteca error", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchError(403, JSON.stringify({ internalStatus: "PERMISSIONS" })),
      );

      await expect(manteca.createOfframp(request)).rejects.toThrow(ServiceError);
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["PERMISSIONS that is not a 403", 400, JSON.stringify({ internalStatus: "PERMISSIONS" })],
      ["another 403", 403, JSON.stringify({ internalStatus: "FORBIDDEN" })],
      ["a 403 without json", 403, "forbidden"],
    ])("throws %s on a third-party payout as a manteca error", async (_, status, body) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(status, body));

      await expect(
        manteca.createOfframp({
          ...request,
          sender: { legalIdNationality: "ARGENTINA", legalId: "20123456789", name: "Juan", surname: "Perez" },
          recipient: { legalIdNationality: "ARGENTINA" },
        }),
      ).rejects.toThrow(ServiceError);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws another refusal of a third-party payout as a manteca error", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchError(400, JSON.stringify({ internalStatus: "INVALID_COUNTERPARTY_LEGAL_ID" })),
      );

      await expect(
        manteca.createOfframp({
          ...request,
          sender: { legalIdNationality: "ARGENTINA", legalId: "2012345678", name: "Juan", surname: "Perez" },
          recipient: { legalIdNationality: "ARGENTINA" },
        }),
      ).rejects.toThrow(ServiceError);
    });

    it("throws a used external id without its offramp", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchError(409, JSON.stringify({ internalStatus: "SYNTHETIC_EXISTS" })))
        .mockResolvedValueOnce(mockFetchError(404, JSON.stringify({ internalStatus: "SYNTHETIC_NF" })));

      await expect(manteca.createOfframp(request)).rejects.toThrow(ServiceError);
    });

    it.each([
      ["createOfframp", () => manteca.createOfframp(request)],
      ["getDestination", () => manteca.getDestination("perez.mp", "ARGENTINA")],
      ["getOfframp", () => manteca.getOfframp("offramp-1")],
    ])("%s throws on other errors", async (_, call) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(500, "internal"));

      await expect(call()).rejects.toThrow(ServiceError);
    });

    it.each([
      ["createOfframp", () => manteca.createOfframp(request)],
      ["getDestination", () => manteca.getDestination("perez.mp", "ARGENTINA")],
    ])("%s throws a failed request", async (_, call) => {
      vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new TypeError("fetch failed"));

      await expect(call()).rejects.toThrow("fetch failed");
    });

    it("returns null for an unknown offramp", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchError(404, JSON.stringify({ internalStatus: "SYNTHETIC_NF" })),
      );

      await expect(manteca.getOfframp("offramp-missing")).resolves.toBeNull();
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

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "ARS", chainMock.id)).resolves.toStrictEqual({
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
      ["below 500", principal("499.999999"), "499.999999", "warning"],
      ["below 250", principal("249.999999"), "249.999999", "error"],
      ["without usdc", principal(), "0", "error"],
      [
        "without the entity",
        { ...mockBalanceBase, balance: { USDC: "5000" }, balances: { CRYPTO_ARG: {} } },
        "0",
        "error",
      ],
      ["without entities", { ...mockBalanceBase, balance: { USDC: "5000" } }, "0", "error"],
    ] as const)("alerts when the principal usdc is %s after the refund", async (_, balances, balance, level) => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(lock))
        .mockResolvedValueOnce(mockFetchResponse(refund))
        .mockResolvedValueOnce(mockFetchResponse(balances));

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "ARS", chainMock.id)).resolves.toStrictEqual({
        id: refund.id,
        numberId: refund.numberId,
        userExternalId: "Exactly-argentina",
        amount: refund.amount,
        created: true,
        status: "PENDING",
      });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay reserve low"), {
        level,
        fingerprint: ["pay-reserve-low", "WALLET_ARG", "Exactly-argentina", level],
        tags: { entity: "WALLET_ARG", principal: "Exactly-argentina" },
        contexts: { reserve: { balance, userOpHash, withdraw: refund.id } },
      });
    });

    it("stays silent at 500 usdc", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(lock))
        .mockResolvedValueOnce(mockFetchResponse(refund))
        .mockResolvedValueOnce(mockFetchResponse(principal("500")));

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "ARS", chainMock.id)).resolves.toHaveProperty(
        "id",
        refund.id,
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([base.id, baseSepolia.id])("refunds on the BASE network on chain %i", async (id) => {
      chainMock.id = id;
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ BASE: lock.OPTIMISM }))
        .mockResolvedValueOnce(mockFetchResponse(refund))
        .mockResolvedValueOnce(mockFetchResponse(principal("1000")));

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "ARS", chainMock.id)).resolves.toStrictEqual({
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

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "ARS", chainMock.id)).rejects.toThrow(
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

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "ARS", chainMock.id)).resolves.toStrictEqual({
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

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "ARS", chainMock.id)).resolves.toStrictEqual({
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

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "ARS", chainMock.id)).rejects.toThrow(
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

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "ARS", chainMock.id)).resolves.toStrictEqual({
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

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "ARS", chainMock.id)).rejects.toThrow(
        ServiceError,
      );
      expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    });

    it("throws no funds when the principal account can't cover the refund", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(lock))
        .mockResolvedValueOnce(
          mockFetchError(400, JSON.stringify({ internalStatus: "NO_FUNDS", message: "Insufficient funds." })),
        );

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "ARS", chainMock.id)).rejects.toMatchObject({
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

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "ARS", chainMock.id)).rejects.toThrow(
        ServiceError,
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws when the withdraw request fails", async () => {
      const failure = new TypeError("fetch failed");
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(lock)).mockRejectedValueOnce(failure);

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "ARS", chainMock.id)).rejects.toBe(failure);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws for unsupported chain id", async () => {
      chainMock.id = 1;
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "ARS", chainMock.id)).rejects.toThrow(
        "not supported chain id",
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("refunds through the user and entity of the currency", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(lock))
        .mockResolvedValueOnce(mockFetchResponse({ ...refund, userExternalId: "Exactly-brazil" }))
        .mockResolvedValueOnce(
          mockFetchResponse({ ...principal("1000"), balances: { CRYPTO_GLOBAL: { USDC: "499" }, WALLET_ARG: {} } }),
        );

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "BRL", chainMock.id)).resolves.toMatchObject({
        id: refund.id,
        userExternalId: "Exactly-brazil",
      });
      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toMatchObject({ userAnyId: "Exactly-brazil" });
      expect(JSON.parse(fetchSpy.mock.calls[1]?.[1]?.body as string)).toMatchObject({
        userAnyId: "Exactly-brazil",
        legalEntity: "CRYPTO_GLOBAL",
      });
      expect(fetchSpy.mock.calls[2]?.[0]).toBe("https://manteca.test/crypto/v2/user-balances/Exactly-brazil");
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay reserve low"), {
        level: "warning",
        fingerprint: ["pay-reserve-low", "CRYPTO_GLOBAL", "Exactly-brazil", "warning"],
        tags: { entity: "CRYPTO_GLOBAL", principal: "Exactly-brazil" },
        contexts: { reserve: { balance: "499", userOpHash, withdraw: refund.id } },
      });
    });

    it.each([
      ["BOB", "Exactly-bolivia"],
      ["CLP", "Exactly-chile"],
      ["COP", "Exactly-colombia"],
      ["PAB", "Exactly-panama"],
      ["PEN", "Exactly-peru"],
      ["PYG", "Exactly-paraguay"],
      ["VES", "Exactly-venezuela"],
    ] as const)("refunds a %s payment through the principal of its country", async (currency, principalId) => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(lock))
        .mockResolvedValueOnce(mockFetchResponse({ ...refund, userExternalId: principalId }))
        .mockResolvedValueOnce(
          mockFetchResponse({ ...principal("1000"), balances: { CRYPTO_GLOBAL: { USDC: "1000" }, WALLET_ARG: {} } }),
        );

      await expect(
        manteca.refundPayment(userOpHash, address, 2_449_218n, currency, chainMock.id),
      ).resolves.toMatchObject({
        userExternalId: principalId,
      });
      expect(JSON.parse(fetchSpy.mock.calls[1]?.[1]?.body as string)).toMatchObject({
        userAnyId: principalId,
        legalEntity: "CRYPTO_GLOBAL",
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("throws for a currency without a principal", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(manteca.refundPayment(userOpHash, address, 2_449_218n, "EUR", chainMock.id)).rejects.toThrow(
        "not supported currency",
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe("refundCurrency", () => {
    const argentina = parse(Address, padHex("0xa", { size: 20 }));
    const global = parse(Address, padHex("0xb", { size: 20 }));
    const settlements = { WALLET_ARG: [argentina], CRYPTO_GLOBAL: [global] };

    it.each([
      ["the currency of the lock", [global], "VES", "VES"],
      ["the currency of a colombian lock", [global], "COP", "COP"],
      ["the currency of a brazilian lock", [global], "BRL", "BRL"],
      ["a lock currency in another settlement", [argentina], "VES", undefined],
      ["argentina without lock", [argentina], undefined, "ARS"],
      ["a shared settlement without lock", [global], undefined, undefined],
    ] as const)("returns %s", (_, receivers, paid, currency) => {
      expect(
        refundCurrency(
          receivers.map((receiver) => ({ receiver })),
          settlements,
          paid,
        ),
      ).toBe(currency);
    });
  });

  describe("topUp", () => {
    const userOpHash = padHex("0x4337", { size: 32 });
    const deposit = parse(Address, padHex("0xc0", { size: 20 }));

    it.each([
      [optimism.id, "OPTIMISM"],
      [optimismSepolia.id, "OPTIMISM"],
      [base.id, "BASE"],
      [baseSepolia.id, "BASE"],
    ])(
      "moves the amount from the company credit to the deposit address of the principal on chain %i",
      async (id, network) => {
        chainMock.id = id;
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockFetchResponse(banking(deposit)))
          .mockResolvedValueOnce(new Response(null, { status: 204 }));

        await expect(
          createManteca("manteca", "https://manteca.test").topUp(userOpHash, 2_449_218n, "ARS"),
        ).resolves.toBeUndefined();
        expect(fetchSpy).toHaveBeenCalledTimes(2);
        expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://manteca.test/crypto/v2/users/Exactly-argentina");
        expect(fetchSpy.mock.calls[1]?.[0]).toBe("https://manteca.test/crypto/v2/accounting/withdraws");
        expect(fetchSpy.mock.calls[1]?.[1]?.method).toBe("POST");
        expect(JSON.parse(fetchSpy.mock.calls[1]?.[1]?.body as string)).toStrictEqual({
          externalId: `topup-${userOpHash}`,
          group: "WALLET_ARG",
          asset: "USDC",
          amount: "2.449218",
          network,
          source: "CREDIT",
          address: deposit,
        });
        expect(captureException).not.toHaveBeenCalled();
      },
    );

    it("tops up the principal of the currency's country in its entity", async () => {
      const venezuelan = parse(Address, padHex("0xbe", { size: 20 }));
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          mockFetchResponse({
            banking: {
              addresses: [
                { acceptedNetworks: ["OPTIMISM"], legalEntity: "WALLET_ARG", address: deposit, type: "DEPOSIT" },
                { acceptedNetworks: ["OPTIMISM"], legalEntity: "CRYPTO_GLOBAL", address: venezuelan, type: "DEPOSIT" },
              ],
            },
          }),
        )
        .mockResolvedValueOnce(new Response(null, { status: 204 }));

      await expect(
        createManteca("manteca", "https://manteca.test").topUp(userOpHash, 2_449_218n, "VES"),
      ).resolves.toBeUndefined();
      expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://manteca.test/crypto/v2/users/Exactly-venezuela");
      expect(JSON.parse(fetchSpy.mock.calls[1]?.[1]?.body as string)).toMatchObject({
        group: "CRYPTO_GLOBAL",
        address: venezuelan,
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("accepts a top-up that already exists", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(banking(deposit)))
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
        .mockResolvedValueOnce(mockFetchResponse(banking(deposit)))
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
        .mockResolvedValueOnce(mockFetchResponse(banking(deposit)))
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
        .mockResolvedValueOnce(mockFetchResponse(banking(deposit)))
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
        .mockResolvedValueOnce(mockFetchResponse(banking(deposit)))
        .mockRejectedValueOnce(failure);

      await expect(createManteca("manteca", "https://manteca.test").topUp(userOpHash, 2_449_218n, "ARS")).rejects.toBe(
        failure,
      );
      expectWithdraw(fetchSpy);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("never reads or withdraws for a currency whose country has no principal", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(
        createManteca("manteca", "https://manteca.test").topUp(userOpHash, 2_449_218n, "XYZ"),
      ).rejects.toThrow("not supported currency");
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("never withdraws without a deposit address of the principal in the entity", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(banking()));

      await expect(
        createManteca("manteca", "https://manteca.test").topUp(userOpHash, 2_449_218n, "ARS"),
      ).rejects.toThrow("missing deposit address");
      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("withdraws to a deposit address the principal lists twice", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(banking(deposit, deposit.toLowerCase())))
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
        address: deposit,
      });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("ignores a deposit address that is not valid", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(banking("0x1234", deposit)))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));

      await expect(
        createManteca("manteca", "https://manteca.test").topUp(userOpHash, 2_449_218n, "ARS"),
      ).resolves.toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(JSON.parse(fetchSpy.mock.calls[1]?.[1]?.body as string)).toHaveProperty("address", deposit);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("never withdraws when the only deposit address is not valid", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(banking("0x1234")));

      await expect(
        createManteca("manteca", "https://manteca.test").topUp(userOpHash, 2_449_218n, "ARS"),
      ).rejects.toThrow("missing deposit address");
      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("never withdraws when the principal lists more than one deposit address", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse(banking(deposit, padHex("0xc1", { size: 20 }))));

      await expect(
        createManteca("manteca", "https://manteca.test").topUp(userOpHash, 2_449_218n, "ARS"),
      ).rejects.toThrow("ambiguous deposit address");
      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://manteca.test/crypto/v2/users/Exactly-argentina");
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

    function banking(...deposits: string[]) {
      const acceptedNetworks = ["OPTIMISM", "BASE"];
      return {
        banking: {
          addresses: [
            { acceptedNetworks, legalEntity: "WALLET_ARG", address: padHex("0xa5", { size: 20 }), type: "SETTLEMENT" },
            { acceptedNetworks, legalEntity: "CRYPTO_GLOBAL", address: padHex("0xb1", { size: 20 }), type: "DEPOSIT" },
            { acceptedNetworks: ["TRON"], legalEntity: "WALLET_ARG", address: "TQBaz", type: "DEPOSIT" },
            ...deposits.map((address) => ({ acceptedNetworks, legalEntity: "WALLET_ARG", address, type: "DEPOSIT" })),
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
        address: deposit,
      });
    }
  });

  describe("getOrder", () => {
    it("reads an order by id", async () => {
      const order = {
        id: "6b1162bf5a21fdb97b14a4ad",
        userNumberId: "100117213",
        legalEntity: "CRYPTO_ARG",
        status: "COMPLETED",
        side: "SELL",
        asset: "USDC",
        assetAmount: "2.00000000",
        filledAmount: "2.00000000",
      };
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(order));

      await expect(manteca.getOrder(order.id)).resolves.toStrictEqual(order);
      expect(fetchSpy.mock.calls[0]?.[0]).toBe(`https://manteca.test/crypto/v2/orders/${order.id}`);
      expect(fetchSpy.mock.calls[0]?.[1]?.method).toBe("GET");
    });
  });

  describe("getAccountBalance", () => {
    it("reads the balance of a virtual account in a currency", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockFetchResponse({ address: "a1b2", platform: "WALLET", balance: { BRL: "200.00" } }));

      await expect(manteca.getAccountBalance("a1b2", "BRL")).resolves.toBe("200.00");
      expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://manteca.test/wallet/v1/account-balances/a1b2");
      expect(fetchSpy.mock.calls[0]?.[1]?.method).toBe("GET");
    });

    it.each([
      ["an empty balance", { balance: {} }],
      ["another currency only", { balance: { ARS: "10.00" } }],
      ["a malformed amount in another currency only", { balance: { ARS: "NaN" } }],
    ])("reads zero for %s", async (_, body) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse({ address: "a1b2", ...body }));

      await expect(manteca.getAccountBalance("a1b2", "BRL")).resolves.toBe("0");
    });

    it.each([
      ["no balance", {}],
      ["an empty amount", { balance: { BRL: "" } }],
      ["a non-numeric amount", { balance: { BRL: "NaN" } }],
      ["a negative amount", { balance: { BRL: "-1.00" } }],
    ])("fails on an answer with %s", async (_, body) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse({ address: "a1b2", ...body }));

      await expect(manteca.getAccountBalance("a1b2", "BRL")).rejects.toBeInstanceOf(ValiError);
    });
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

    it("returns nothing for an address with no virtual account", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        mockFetchError(404, '{"status":404,"internalStatus":"ACCOUNT_NF","message":"Account not found"}'),
      );

      await expect(manteca.getOwner("a1b2")).resolves.toBeUndefined();
    });

    it("throws other read failures", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchError(500, "internal error"));

      await expect(manteca.getOwner("a1b2")).rejects.toBeInstanceOf(ServiceError);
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

    const declaration = {
      ownerCategory: "NON_VASP", // cspell:ignore VASP
      type: "SELF_CUSTODY",
      holder: { personType: "REAL", isNational: true, legalId: "12345678909" },
    };

    it.each([
      [optimism.id, "OPTIMISM", "BRL", "12345678909", { declaration }],
      [optimism.id, "OPTIMISM", "BRL", undefined, {}],
      [base.id, "BASE", "ARS", "12345678909", {}],
    ])("converts a deposit on chain %i to usdc in the account", async (id, network, against, tin, declared) => {
      chainMock.id = id;
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(synthetic));

      await expect(manteca.rampOn(account, tin, "64c3", against, "150.00")).resolves.toStrictEqual(synthetic);
      expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://manteca.test/crypto/v2/synthetics/ramp-on");
      expect(fetchSpy.mock.calls[0]?.[1]?.method).toBe("POST");
      expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toStrictEqual({
        externalId: "transfer-64c3",
        userAnyId: account.slice(2),
        asset: "USDC",
        against,
        againstAmount: "150.00",
        balanceSource: "VIRTUAL_ACCOUNT",
        destination: { address: account, network, ...declared },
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

    it("keeps the fields it doesn't read", async () => {
      const synthetic = {
        id: "6b116d3d5a21fdb97b14b78d",
        numberId: "2401",
        userExternalId: "rampoff", // cspell:ignore rampoff
        userNumberId: "100117212",
        stages: { "3": { stageType: "WITHDRAW", withdrawId: "695c7c9263f8f5a0fb931f00" } },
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

  describe("getFullWithdraw", () => {
    it("reads the whole withdraw", async () => {
      const withdraw = {
        id: "695c7c9263f8f5a0fb931f00",
        numberId: "100022740",
        network: "BANK_TRANSFER",
        nationalId: "0000253100000000123456",
        status: "EXECUTED",
        asset: "ARS",
        amount: "1394.48",
      };
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse(withdraw));

      await expect(manteca.getFullWithdraw(withdraw.id)).resolves.toStrictEqual(withdraw);
      expect(fetchSpy.mock.calls[0]?.[0]).toBe(
        "https://manteca.test/crypto/v2/stats/withdraws/695c7c9263f8f5a0fb931f00",
      );
      expect(fetchSpy.mock.calls[0]?.[1]?.method).toBe("GET");
    });

    it("rejects a transfer id that isn't a string", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockFetchResponse({ id: "withdraw123", nationalId: null }));

      await expect(manteca.getFullWithdraw("withdraw123")).rejects.toThrow();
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
        WALLET_ARG: [parse(Address, padHex("0xa5", { size: 20 }))],
        CRYPTO_GLOBAL: [parse(Address, padHex("0xb1", { size: 20 }))],
      });
      await expect(settlements.getSettlement("ARS")).resolves.toBe(parse(Address, padHex("0xa5", { size: 20 })));
      await expect(settlements.getSettlement("BRL")).resolves.toBe(parse(Address, padHex("0xb1", { size: 20 })));
      await expect(settlements.getSettlement("PEN")).resolves.toBe(parse(Address, padHex("0xb1", { size: 20 })));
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
        CRYPTO_GLOBAL: [parse(Address, padHex("0xb1", { size: 20 }))],
      });
      await expect(settlements.getSettlement("ARS")).rejects.toThrow("missing settlement");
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
        WALLET_ARG: [parse(Address, padHex("0xa5", { size: 20 }))],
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
        WALLET_ARG: [parse(Address, padHex("0xa5", { size: 20 })), parse(Address, padHex("0xa6", { size: 20 }))],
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
        WALLET_ARG: [parse(Address, padHex("0xa4", { size: 20 }))],
        CRYPTO_GLOBAL: [parse(Address, padHex("0xb1", { size: 20 }))],
      });
    });

    it("picks the settlements of the network it is given", async () => {
      chainMock.id = optimism.id;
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
                acceptedNetworks: ["BASE"],
                legalEntity: "CRYPTO_ARG",
                address: padHex("0xb1", { size: 20 }),
                type: "SETTLEMENT",
              },
            ],
          },
        }),
      );

      await expect(settlements.getSettlements(base.id)).resolves.toStrictEqual({
        CRYPTO_ARG: [parse(Address, padHex("0xb1", { size: 20 }))],
      });
      await expect(settlements.getSettlements()).resolves.toStrictEqual({
        WALLET_ARG: [parse(Address, padHex("0xa5", { size: 20 }))],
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
        WALLET_ARG: [parse(Address, padHex("0xa5", { size: 20 }))],
      });
      vi.setSystemTime(10 * 60_000 - 1);
      await expect(settlements.getSettlements()).resolves.toStrictEqual({
        WALLET_ARG: [parse(Address, padHex("0xa5", { size: 20 }))],
      });
      expect(fetchSpy).toHaveBeenCalledOnce();
      vi.setSystemTime(10 * 60_000);
      await expect(settlements.getSettlements()).resolves.toStrictEqual({
        WALLET_ARG: [parse(Address, padHex("0xa6", { size: 20 }))],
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
        WALLET_ARG: [parse(Address, padHex("0xa5", { size: 20 }))],
      });
      vi.setSystemTime(20 * 60_000 - 1);
      await expect(settlements.getSettlements()).resolves.toStrictEqual({
        WALLET_ARG: [parse(Address, padHex("0xa5", { size: 20 }))],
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
        WALLET_ARG: [parse(Address, padHex("0xa5", { size: 20 }))],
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

  describe("payFailure", () => {
    it.each([
      [
        "the code of the withdraw stage",
        { "2": { stageType: "WITHDRAW", errors: ["P4: Payment blocked by receiver"] } },
        "P4",
      ],
      [
        "the last code of the withdraw stages",
        {
          "1": { stageType: "ORDER", errors: ["P2: Rejected by receiving bank"] },
          "2": { stageType: "WITHDRAW", errors: ["P8: Payment provider error", "P6:Invalid pix key"] },
        },
        "P6",
      ],
      ["no code for another stage", { "1": { stageType: "ORDER", errors: ["P2: Rejected"] } }, undefined],
      ["no code for an unknown one", { "2": { stageType: "WITHDRAW", errors: ["P9: New error"] } }, undefined],
      [
        "no code when the last error is unknown",
        { "2": { stageType: "WITHDRAW", errors: ["P4: Payment blocked by receiver", "P9: New error"] } },
        undefined,
      ],
      [
        "no code when the last error has none",
        { "2": { stageType: "WITHDRAW", errors: ["P4: Payment blocked by receiver", "timeout"] } },
        undefined,
      ],
      ["no code for a message without one", { "2": { stageType: "WITHDRAW", errors: ["timeout"] } }, undefined],
      ["no code without errors", { "2": { stageType: "WITHDRAW", errors: null } }, undefined],
      ["no code without stages", null, undefined],
    ])("returns %s", (_, stages, code) => {
      expect(payFailure(stages)).toBe(code);
    });
  });

  describe("payCountry", () => {
    it.each([
      ["ARS", "AR"],
      ["BRL", "BR"],
      ["PEN", "PE"],
      ["COP", "CO"],
    ])("maps %s to %s", (currency, country) => {
      expect(payCountry(currency)).toBe(country);
    });
  });

  describe("currenciesOf", () => {
    it("lists the currencies of the countries", () => {
      expect(currenciesOf(["AR", "BR", "PE"])).toStrictEqual(["ARS", "BRL", "PEN"]);
    });

    it("lists no currency without countries", () => {
      expect(currenciesOf([])).toStrictEqual([]);
    });
  });

  describe("entityOf", () => {
    it.each([
      ["ARS", "WALLET_ARG"],
      ["BRL", "CRYPTO_GLOBAL"],
      ["PEN", "CRYPTO_GLOBAL"],
    ])("settles %s in %s", (currency, entity) => {
      expect(entityOf(currency)).toBe(entity);
    });
  });

  describe("isSender", () => {
    it.each([
      ["the exchange of the document country", { legalId: "30123456", exchange: "ARGENTINA" }, true],
      ["the exchange of another country", { legalId: "30123456", exchange: "BRAZIL" }, false],
      ["another number", { legalId: "99999999", exchange: "ARGENTINA" }, false],
    ])("matches a sender with %s", (_, sender, expected) => {
      expect(isSender({ legalId: "30.123.456", legalIdNationality: "AR" }, sender)).toBe(expected);
    });

    it("marks the span with both exchanges when they differ", () => {
      const setAttributes = vi.fn<Span["setAttributes"]>();
      vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttributes } as unknown as Span);

      expect(
        isSender({ legalId: "30123456", legalIdNationality: "BR" }, { legalId: "30123456", exchange: "ARGENTINA" }),
      ).toBe(false);
      expect(setAttributes).toHaveBeenCalledExactlyOnceWith({
        "pay.exchange": "mismatch",
        "pay.exchange.document": "BRAZIL",
        "pay.exchange.lock": "ARGENTINA",
      });
    });

    it.each([
      ["missing", { legalId: "30123456", legalIdNationality: "AR" }, { legalId: "30123456", exchange: null }],
      ["unmapped", { legalId: "P1234567", legalIdNationality: "PT" }, { legalId: "P1234567", exchange: "ARGENTINA" }],
    ])("matches by number and marks the span when the exchange is %s", (reason, payer, sender) => {
      const setAttribute = vi.fn<Span["setAttribute"]>();
      vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttribute } as unknown as Span);

      expect(isSender(payer, sender)).toBe(true);
      expect(setAttribute).toHaveBeenCalledExactlyOnceWith("pay.exchange", reason);
      expect(vi.mocked(captureException).mock.calls).toStrictEqual(
        reason === "missing"
          ? [
              [
                new Error("pay lock without exchange"),
                { level: "warning", fingerprint: ["pay-lock-exchange", "missing"] },
              ],
            ]
          : [],
      );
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
      expect(payDocument(documents, countries)).toStrictEqual(
        expected && { legalId: expected[0], legalIdNationality: expected[1] },
      );
    });

    it.each([
      ["a national id before a passport", [document("id", "BR"), document("pp", "US")], "AR", "BR"],
      ["an id that fits every live country", [document("id", "AR"), document("id", "PT")], "BR", "AR"],
      ["an id issued in a live country", [document("id", "AR"), document("id", "UY")], "VE", "AR"],
      ["the device country's id before a newer live one", [document("id", "AR"), document("id", "PE")], "AR", "AR"],
      ["the class order over every live country", [document("id", "BR"), document("pp", "PT")], "AR", "BR"],
    ] as const)("prefers %s", (_, documents, country, issuer) => {
      expect(payDocument(documents, country, ["AR", "BR", "PE"])?.legalIdNationality).toBe(issuer);
    });
  });

  describe("tax ids", () => {
    it.each([
      ["a cpf", "529.982.247-25", true],
      ["a cpf without punctuation", "52998224725", true],
      ["a cpf with a wrong check digit", "529.982.247-26", false],
      ["repeated digits", "111.111.111-11", false],
      ["a short number", "5299822472", false],
      ["letters", "AB123456789", false],
    ] as const)("checks %s", (_, value, expected) => {
      expect(isCPF(value)).toBe(expected);
    });
  });

  describe("argentine licenses", () => {
    it.each([
      ["in argentina", [document("dl", "AR", "12.345.678")], "AR", ["12345678", "AR"]],
      ["with spaces", [document("dl", "AR", "12 345 678")], "AR", ["12345678", "AR"]],
      ["with seven digits", [document("dl", "AR", "2345678")], "AR", ["2345678", "AR"]],
      ["in brazil", [document("dl", "AR", "12345678")], "BR", ["12345678", "AR"]],
      [
        "after a foreign passport in argentina",
        [document("pp", "US"), document("dl", "AR", "12345678")],
        "AR",
        ["pp-US", "US"],
      ],
      [
        "before an argentine passport in argentina",
        [document("pp", "AR"), document("dl", "AR", "12345678")],
        "AR",
        ["12345678", "AR"],
      ],
      ["after a national id", [document("id", "AR"), document("dl", "AR", "12345678")], "AR", ["id-AR", "AR"]],
      [
        "after a passport outside argentina",
        [document("pp", "AR"), document("dl", "AR", "12345678")],
        "BR",
        ["pp-AR", "AR"],
      ],
      ["never with ten digits", [document("dl", "AR", "1234567890")], "AR", undefined],
      ["never blank", [document("dl", "AR", "..... ...")], "AR", undefined],
      ["never with only zeros", [document("dl", "AR", "00.000.000")], "AR", undefined],
      ["never with letters", [document("dl", "AR", "A2345678")], "AR", undefined],
      ["never of another country", [document("dl", "UY", "12345678")], "AR", undefined],
    ] as const)("pay %s", (_, documents, country, expected) => {
      expect(payDocument(documents, country)).toStrictEqual(
        expected && { legalId: expected[0], legalIdNationality: expected[1] },
      );
    });
  });

  describe("licenses", () => {
    const reader = { getDocument: vi.fn<Parameters<typeof withLicenses>[0]["getDocument"]>() };
    const numbers: Record<string, string> = { "doc-r1": "529.982.247-25", "doc-r2": "52998224735" };

    beforeEach(() => {
      reader.getDocument.mockImplementation((id) =>
        Promise.resolve({
          id,
          attributes: {
            "back-photo": null,
            "front-photo": null,
            "selfie-photo": null,
            "id-class": "dl",
            "document-number": numbers[id],
          },
        }),
      );
    });

    afterEach(() => reader.getDocument.mockReset());

    it.each([
      ["the cpf of a brazilian license in argentina", [document("dl", "BR", "r1")], "AR", ["52998224725", "BR"]],
      [
        "the cpf of a brazilian license before a passport",
        [document("dl", "BR", "r1"), document("pp", "US")],
        "AR",
        ["52998224725", "BR"],
      ],
      ["a passport in brazil", [document("dl", "BR", "r1"), document("pp", "US")], "BR", ["pp-US", "US"]],
      ["an id before a brazilian license", [document("id", "UY"), document("dl", "BR", "r1")], "AR", ["id-UY", "UY"]],
      ["no brazilian license in brazil", [document("dl", "BR", "r1")], "BR", undefined],
      ["no brazilian license with a wrong check digit", [document("dl", "BR", "r2")], "AR", undefined],
      ["no brazilian license without a document number", [document("dl", "BR", "r3")], "AR", undefined],
      ["no foreign license", [document("dl", "US", "r1")], "AR", undefined],
    ] as const)("picks %s", async (_, documents, country, expected) => {
      expect(payDocument(await withLicenses(reader, documents, [country]), country)).toStrictEqual(
        expected && { legalId: expected[0], legalIdNationality: expected[1] },
      );
    });

    it("sends the document number, never the license number", async () => {
      const documents = await withLicenses(reader, [document("dl", "BR", "52998224725")], ["AR"]);

      expect(reader.getDocument).toHaveBeenCalledWith("doc-52998224725");
      expect(payDocument(documents, "AR")).toBeUndefined();
    });

    it.each([
      ["an id pays", [document("id", "PT"), document("dl", "BR", "r1")], [["AR"]]],
      ["a passport pays in brazil", [document("pp", "PT"), document("dl", "BR", "r1")], [["BR"]]],
      ["only brazil is asked", [document("dl", "BR", "r1")], [["BR"]]],
      ["no brazilian license", [document("dl", "US", "r1")], [["AR"]]],
      ["the cpf is already read", [document("cpf", "BR", "52998224725"), document("dl", "BR", "r1")], [["AR"]]],
    ] as const)("reads no license when %s", async (_, documents, groups) => {
      expect(await withLicenses(reader, documents, ...groups)).toBe(documents);
      expect(reader.getDocument).not.toHaveBeenCalled();
    });

    it("picks the cpf of a brazilian license before an argentine license", async () => {
      const documents = [document("dl", "BR", "r1"), document("dl", "AR", "12345678")];

      expect(payDocument(await withLicenses(reader, documents, ["AR"]), "AR")).toStrictEqual({
        legalId: "52998224725",
        legalIdNationality: "BR",
      });
    });

    it("reads every brazilian license", async () => {
      const documents = [document("dl", "BR", "r2"), document("dl", "BR", "r1")];

      expect(await licenseDocuments(reader, documents)).toStrictEqual([
        {
          value: {
            ...document("dl", "BR", "r1").value,
            id_class: { value: "cpf" },
            id_number: { value: "52998224725" },
          },
        },
      ]);
      expect(reader.getDocument).toHaveBeenCalledTimes(2);
    });
  });

  describe("payStep", () => {
    it.each([
      ["nothing when a document pays", [document("id", "AR")], "AR", undefined],
      ["a document for a brazilian license in argentina", [document("dl", "BR", "1")], "AR", "document"],
      ["nothing for brazilian documents in brazil", [document("dl", "BR", "1")], "BR", undefined],
      ["a document for an argentine passport in argentina", [document("pp", "AR")], "AR", "document"],
      ["nothing for an argentine license in argentina", [document("dl", "AR", "12.345.678")], "AR", undefined],
      ["nothing for an argentine license in brazil", [document("dl", "AR", "12345678")], "BR", undefined],
      ["a document for a ten digit argentine license", [document("dl", "AR", "1234567890")], "AR", "document"],
      ["a document for a blank argentine license", [document("dl", "AR", "..... ...")], "AR", "document"],
      ["a document for a zero argentine license", [document("dl", "AR", "00.000.000")], "AR", "document"],
      ["a document for a foreign license", [document("dl", "US")], "AR", "document"],
      [
        "a document for a foreign license in brazil",
        [document("dl", "US"), document("dl", "BR", "1")],
        "BR",
        "document",
      ],
      ["a document without documents", [], "BR", "document"],
    ] as const)("asks %s", (_, documents, country, expected) => {
      expect(payStep(documents, country)).toBe(expected);
    });
  });

  describe("pay matrix", () => {
    const live = ["AR", "BR"];
    const cpf = "529.982.247-25";
    const profiles = {
      "an argentine id": [document("id", "AR")],
      "an argentine license": [document("dl", "AR", "30123456")],
      "a foreign resident's argentine id with a brazilian id": [document("id", "BR"), document("id", "AR")],
      "an argentine passport": [document("pp", "AR")],
      "a brazilian id": [document("id", "BR")],
      "a brazilian cpf": [document("cpf", "BR", cpf)],
      "a brazilian passport": [document("pp", "BR")],
      "a brazilian id and a portuguese passport": [document("id", "BR"), document("pp", "PT")],
      "a portuguese id": [document("id", "PT")],
      "an american passport": [document("pp", "US")],
      "a venezuelan id": [document("id", "VE")],
    };

    function outcome(name: keyof typeof profiles, device: string, currency: string) {
      const documents = profiles[name];
      const step = payDocument(documents, device, live) ? undefined : payStep(documents, device);
      const sender = payDocument(documents, device, live);
      const both = [device, currency.slice(0, 2)];
      const paid = sender && (payDocument(documents.filter(matches(sender)), both) ?? payDocument(documents, both));
      if (paid) return `pays as ${paid.legalIdNationality}`;
      if (step) return `asks ${step}`;
      return currency === "BRL" ? "no pix for brazilian documents" : "contact support";
    }

    it.each([
      ["an argentine id", "pays as AR", "pays as AR", "pays as AR", "pays as AR"],
      ["an argentine license", "pays as AR", "pays as AR", "pays as AR", "pays as AR"],
      ["a foreign resident's argentine id with a brazilian id", "pays as AR", "pays as AR", "pays as AR", "pays as AR"],
      ["an argentine passport", "asks document", "asks document", "contact support", "pays as AR"],
      [
        "a brazilian id",
        "pays as BR",
        "no pix for brazilian documents",
        "contact support",
        "no pix for brazilian documents",
      ],
      [
        "a brazilian cpf",
        "pays as BR",
        "no pix for brazilian documents",
        "contact support",
        "no pix for brazilian documents",
      ],
      [
        "a brazilian passport",
        "pays as BR",
        "no pix for brazilian documents",
        "contact support",
        "no pix for brazilian documents",
      ],
      ["a brazilian id and a portuguese passport", "pays as BR", "pays as PT", "pays as PT", "pays as PT"],
      ["a portuguese id", "pays as PT", "pays as PT", "pays as PT", "pays as PT"],
      ["an american passport", "pays as US", "pays as US", "pays as US", "pays as US"],
      ["a venezuelan id", "pays as VE", "pays as VE", "pays as VE", "pays as VE"],
    ] as const)("pays with %s", (name, inArgentinaARS, inArgentinaBRL, inBrazilARS, inBrazilBRL) => {
      expect({
        inArgentinaARS: outcome(name, "AR", "ARS"),
        inArgentinaBRL: outcome(name, "AR", "BRL"),
        inBrazilARS: outcome(name, "BR", "ARS"),
        inBrazilBRL: outcome(name, "BR", "BRL"),
      }).toStrictEqual({ inArgentinaARS, inArgentinaBRL, inBrazilARS, inBrazilBRL });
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

  describe("refundOfframp", () => {
    const account = parse(Address, padHex("0x1", { size: 20 }));
    const withdraw = {
      id: "withdraw",
      numberId: "1",
      userExternalId: "Exactly-argentina",
      amount: "2",
      created: true,
      status: "PENDING" as const,
    };

    it("tops up the refund account after the refund", async () => {
      const refundPayment = vi.fn().mockResolvedValue(withdraw);
      const topUp = vi.fn().mockResolvedValue(null);
      const getRefund = vi.fn();

      await expect(
        refundOfframp({ getRefund, refundPayment, topUp }, "offramp-1", account, 2_000_000n, "ARS", chainMock.id),
      ).resolves.toBe(withdraw);
      expect(refundPayment).toHaveBeenCalledExactlyOnceWith("offramp-1", account, 2_000_000n, "ARS", chainMock.id);
      expect(topUp).toHaveBeenCalledExactlyOnceWith("offramp-1", 2_000_000n, "ARS");
      expect(getRefund).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("reports a top up that fails and keeps the refund", async () => {
      const failure = new Error("duplicate request");
      const topUp = vi.fn().mockRejectedValue(failure);

      await expect(
        refundOfframp(
          { getRefund: vi.fn(), refundPayment: vi.fn().mockResolvedValue(withdraw), topUp },
          "offramp-1",
          account,
          2n,
          "ARS",
          chainMock.id,
        ),
      ).resolves.toBe(withdraw);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("offramp top up failed", { cause: failure }), {
        level: "error",
        fingerprint: ["offramp-top-up-failed"],
        contexts: { refund: { id: "offramp-1", account, amount: "2", currency: "ARS" } },
      });
    });

    it("answers a refund manteca canceled", async () => {
      const topUp = vi.fn();

      await expect(
        refundOfframp(
          { getRefund: vi.fn(), refundPayment: vi.fn().mockResolvedValue({ ...withdraw, status: "CANCELLED" }), topUp },
          "offramp-1",
          account,
          2n,
          "ARS",
          chainMock.id,
        ),
      ).resolves.toStrictEqual(new Error("refund canceled"));
      expect(topUp).not.toHaveBeenCalled();
    });

    it.each([
      ["not supported currency", new Error("not supported currency"), "not supported currency"],
      ["missing withdraw lock", new Error("missing withdraw lock"), "missing withdraw lock"],
      ["not supported chain id", new Error("not supported chain id"), "not supported chain id"],
      ["a 404", new ServiceError("Manteca", 404, JSON.stringify({ internalStatus: "USER_NF" })), "refund refused"],
    ])("answers a refund refused with %s", async (_, error, message) => {
      const topUp = vi.fn();
      const getRefund = vi.fn().mockResolvedValue(null);

      await expect(
        refundOfframp(
          { getRefund, refundPayment: vi.fn().mockRejectedValue(error), topUp },
          "offramp-1",
          account,
          2n,
          "ARS",
          chainMock.id,
        ),
      ).resolves.toStrictEqual(new Error(message));
      expect(getRefund).toHaveBeenCalledExactlyOnceWith("offramp-1");
      expect(topUp).not.toHaveBeenCalled();
    });

    it("leaves the top up of an account with no funds to the caller", async () => {
      const topUp = vi.fn().mockResolvedValue(null);

      await expect(
        refundOfframp(
          {
            getRefund: vi.fn().mockResolvedValue(null),
            refundPayment: vi.fn().mockRejectedValue(new Error("no funds")),
            topUp,
          },
          "offramp-1",
          account,
          2n,
          "ARS",
          chainMock.id,
        ),
      ).resolves.toStrictEqual(new Error("no funds"));
      expect(topUp).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("answers a refund sent before a refusal as sent", async () => {
      const topUp = vi.fn().mockResolvedValue(null);

      await expect(
        refundOfframp(
          {
            getRefund: vi.fn().mockResolvedValue(withdraw),
            refundPayment: vi.fn().mockRejectedValue(new Error("missing withdraw lock")),
            topUp,
          },
          "offramp-1",
          account,
          2n,
          "ARS",
          chainMock.id,
        ),
      ).resolves.toBe(withdraw);
      expect(topUp).toHaveBeenCalledExactlyOnceWith("offramp-1", 2n, "ARS");
    });

    it("throws when the refund read fails after a refusal", async () => {
      const failure = new Error("fetch failed");

      await expect(
        refundOfframp(
          {
            getRefund: vi.fn().mockRejectedValue(failure),
            refundPayment: vi.fn().mockRejectedValue(new Error("no funds")),
            topUp: vi.fn(),
          },
          "offramp-1",
          account,
          2n,
          "ARS",
          chainMock.id,
        ),
      ).rejects.toBe(failure);
    });

    it.each([
      ["a 401", new ServiceError("Manteca", 401, "unauthorized")],
      ["a 403", new ServiceError("Manteca", 403, "forbidden")],
      ["a 429", new ServiceError("Manteca", 429, "too many requests")],
      ["a 408", new ServiceError("Manteca", 408, "timeout")],
      [
        "a duplicate request",
        new ServiceError("Manteca", 400, JSON.stringify({ internalStatus: "DUPLICATE_REQUEST" })),
      ],
      [
        "an existing withdraw not found",
        new ServiceError("Manteca", 400, JSON.stringify({ internalStatus: "WITHDRAW_EXISTS" })),
      ],
      ["a 500", new ServiceError("Manteca", 500, "internal")],
      ["a network error", new Error("fetch failed")],
    ])("throws a refund that can still go out after %s", async (_, error) => {
      const getRefund = vi.fn();

      await expect(
        refundOfframp(
          { getRefund, refundPayment: vi.fn().mockRejectedValue(error), topUp: vi.fn() },
          "offramp-1",
          account,
          2n,
          "ARS",
          chainMock.id,
        ),
      ).rejects.toBe(error);
      expect(getRefund).not.toHaveBeenCalled();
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

function cvu(account: Address) {
  return { address: "0000003100000000000001", status: "ACTIVE", externalId: `${account.slice(2)}-ARS` };
}
const mockInactiveUser = { ...mockUserBase, status: "INACTIVE" as const };
const mockOnboardingUser = { ...mockUserBase, status: "ONBOARDING" as const };
const owed = {
  IDENTITY_VALIDATION: { required: true, status: "PENDING" },
  TYC_ACCEPTANCE: { required: true, status: "PENDING" },
};
const mockNewUserResponse = { user: mockOnboardingUser };

function orders(fetchSpy: { mock: { calls: unknown[][] } }) {
  return fetchSpy.mock.calls
    .filter(([, init]) => (init as RequestInit | undefined)?.method === "POST")
    .map(([, init]) => JSON.parse((init as RequestInit).body as string) as Record<string, unknown>);
}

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

function matches(sender: { legalId: string; legalIdNationality: string }) {
  return ({ value }: ReturnType<typeof document>) =>
    value.id_number.value === sender.legalId && value.id_issuing_country.value === sender.legalIdNationality;
}
