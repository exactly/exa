import "../mocks/sentry";

import { captureException } from "@sentry/node";
import { parse, ValiError } from "valibot";
import { padHex } from "viem";
import { anvil, base, baseSepolia, moonbeamDev, optimism, optimismSepolia } from "viem/chains";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import {
  CLASSIC_PRODUCT_ID,
  PHYSICAL_SIGNATURE_PRODUCT_ID,
  PLATINUM_PRODUCT_ID,
  SIGNATURE_PRODUCT_ID,
} from "@exactly/common/panda";
import { Address } from "@exactly/common/validation";

import createPanda from "../../utils/panda";
import * as Panda from "../../utils/panda";
import * as PandaRamp from "../../utils/ramps/panda";
import ServiceError from "../../utils/ServiceError";

import type * as viem from "viem";

const chainMock = vi.hoisted(() => ({ id: 0, isBase: false, testnet: true as boolean | undefined }));

vi.mock("@exactly/common/generated/chain", async (importOriginal) => ({
  ...(await importOriginal()),
  default: Object.assign(chainMock, baseSepolia, {
    rpcUrls: { ...baseSepolia.rpcUrls, alchemy: baseSepolia.rpcUrls.default },
  }),
  get isBase() {
    return chainMock.isBase;
  },
}));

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

const panda = { ...Panda, ...createPanda({ key: "panda", url: "https://panda.test" }) };

describe("programs", () => {
  afterEach(() => {
    chainMock.isBase = false;
  });

  it.each([
    { id: optimism.id, isBase: false, testnet: false, tenant: "OP", network: optimism.id },
    { id: optimism.id, isBase: false, testnet: false, tenant: "BASE", network: base.id },
    { id: optimismSepolia.id, isBase: false, testnet: true, tenant: "OP", network: optimismSepolia.id },
    { id: optimismSepolia.id, isBase: false, testnet: true, tenant: "BASE", network: baseSepolia.id },
    { id: base.id, isBase: true, testnet: false, tenant: "BASE", network: base.id },
    { id: base.id, isBase: true, testnet: false, tenant: "OP", network: optimism.id },
    { id: baseSepolia.id, isBase: true, testnet: true, tenant: "BASE", network: baseSepolia.id },
    { id: baseSepolia.id, isBase: true, testnet: true, tenant: "OP", network: optimismSepolia.id },
    { id: anvil.id, isBase: false, testnet: undefined, tenant: "OP", network: anvil.id },
    { id: anvil.id, isBase: false, testnet: undefined, tenant: "BASE", network: moonbeamDev.id },
  ] as const)(
    "runs $tenant cards on $network when the server runs on $id",
    ({ id, isBase, testnet, tenant, network }) => {
      const { id: previous, testnet: wasTestnet } = chainMock;
      onTestFinished(() => {
        Object.assign(chainMock, { id: previous, testnet: wasTestnet });
      });
      Object.assign(chainMock, { id, isBase, testnet });

      expect(Panda.programChain(tenant)).toBe(network);
    },
  );

  it("serves only the home program without a base config", () => {
    const client = createPanda({ key: "panda", url: "https://panda.test" });

    expect(client.tenants()).toStrictEqual(["OP"]);
    expect(client.program("OP")).toBe(client);
    expect(() => client.program("BASE")).toThrow("no BASE program");
    expect(client.issuing(Panda.partner)).toBe("OP");
  });

  it("routes base cards to the base program", async () => {
    const client = createPanda(
      { key: "panda", url: "https://panda.test" },
      { key: "base", url: "https://base.panda.test" },
    );
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ nonce: "base" }));

    expect(client.tenants()).toStrictEqual(["OP", "BASE"]);
    expect(client.program("OP")).toBe(client);
    expect(client.program("BASE")).not.toBe(client);
    await expect(client.program("BASE").getNonce("user")).resolves.toStrictEqual({ nonce: "base" });
    expect(fetch).toHaveBeenCalledOnce();
    const [request, init] = fetch.mock.calls[0] ?? [];
    expect(request).toBe("https://base.panda.test/issuing/users/user/signatures/generate-nonce");
    expect(new Headers(init?.headers).get("api-key")).toBe("base");
  });

  it("issues partner cards on the base program", () => {
    const client = createPanda(
      { key: "panda", url: "https://panda.test" },
      { key: "base", url: "https://base.panda.test" },
    );

    expect(client.issuing(Panda.partner)).toBe("BASE");
    expect(client.issuing("other")).toBe("OP");
    expect(client.issuing(null)).toBe("OP");
  });

  it("ignores the base config on base stacks", () => {
    chainMock.isBase = true;
    const client = createPanda(
      { key: "panda", url: "https://panda.test" },
      { key: "base", url: "https://base.panda.test" },
    );

    expect(client.tenants()).toStrictEqual(["BASE"]);
    expect(client.program("BASE")).toBe(client);
    expect(() => client.program("OP")).toThrow("no OP program");
    expect(client.issuing(Panda.partner)).toBe("BASE");
    expect(client.issuing(null)).toBe("BASE");
    expect(Panda.home()).toBe("BASE");
    expect(Panda.other()).toBe("OP");
    expect(Panda.pandaUser({ pandaId: "home", otherPandaId: "other" }, "BASE")).toBe("home");
  });

  it("picks the user id of each program", () => {
    expect(Panda.home()).toBe("OP");
    expect(Panda.other()).toBe("BASE");
    expect(Panda.pandaUser({ pandaId: "home", otherPandaId: "other" }, "OP")).toBe("home");
    expect(Panda.pandaUser({ pandaId: "home", otherPandaId: "other" }, "BASE")).toBe("other");
  });
});

describe("ramps", () => {
  afterEach(() => {
    chainMock.isBase = false;
  });

  it("quotes on the base rail on base stacks", async () => {
    chainMock.isBase = true;
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ exchangeRate: "0.999" }));

    await expect(PandaRamp.getQuote(panda, "offramp", "USD")).resolves.toStrictEqual({ buy: "0.999", sell: "0.999" });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "https://panda.test/exchange-rates?sourceCurrency=usdc&sourceRail=base&destinationCurrency=usd&destinationRail=ach",
      expect.objectContaining({ method: "GET" }),
    );
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["route", () => panda.deletePaymentRoute("route-id"), "payment-routes/route-id"],
    ["account", () => panda.deletePaymentAccount("account-id"), "payment-accounts/account-id"],
  ])("deletes a payment %s without a json content type", async (_, remove, path) => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({}));

    await expect(remove()).resolves.toStrictEqual({});
    expect(fetch).toHaveBeenCalledExactlyOnceWith(`https://panda.test/${path}`, {
      method: "DELETE",
      headers: { "Api-Key": "panda", accept: "application/json" },
      body: undefined,
      signal: expect.any(AbortSignal), // eslint-disable-line @typescript-eslint/no-unsafe-assignment
    });
  });
});

describe("decline reasons", () => {
  it.each([
    ["frozen card", "frozen card"],
    ["bad collection", "transaction declined"],
    ["unexpected error", "transaction declined"],
    ["webhook timeout", "transaction timed out. try again."],
    ["expiry in de14 not matching database stored expiry for this card", "transaction declined"],
    ["Incorrect PIN", "transaction declined"],
    ["card locked", "card locked. contact support."],
    ["card enrolled to 3ds verification but verification failed", "transaction declined"],
    ["block transaction from high-risk merchant category codes", "this merchant is not accepted"],
    ["block transaction from high-risk merchant category codes [v3-correlation]", "this merchant is not accepted"],
    ["triggers for transactions from mcc 6050 and 6051 [v3-correlation]", "this merchant is not accepted"],
    ["block transactions from specified high ecom merchant [v3-correlation]", "this merchant is not accepted"], // cspell:ignore ecom
    ["block transactions from specified high-risk e-commerce merchants", "this merchant is not accepted"],
    ["block transaction from restricted countries [v3-correlation]", "merchants from this country are not accepted"],
    ["incorrect [v3-correlation] pin", "transaction declined"],
    ["atm (mcc 6011) transaction velocity limit reached", "atm limit reached"],
    [
      "transaction velocity limit reached, more than 25 transactions were attempted within a 2-day period",
      "too many transactions. try again later.",
    ],
  ])("maps %s to %s", (reason, message) => {
    expect(Panda.declineMessage(reason)).toStrictEqual(message);
  });

  it.each([undefined, null, "", "some new reason", "constructor", "__proto__"])("leaves %s unmapped", (reason) => {
    expect(Panda.declineMessage(reason)).toBeUndefined();
  });
});

describe("markup", () => {
  const measured = { low: 0.133, high: 0.133 };
  const unknown = { low: 0.029, high: 0.179 };
  it.each([
    [{ authorizationMethod: "00", localCurrency: "usd", merchantCountry: "BR" }, measured],
    [{ authorizationMethod: "04", localCurrency: "usd", merchantCountry: "BR" }, measured],
    [
      { authorizationMethod: "Normal presentment", localCurrency: "USD", merchantCountry: "es" },
      { low: 0.039, high: 0.039 },
    ],
    [
      { authorizationMethod: "Electronic Cash Register interface", localCurrency: "usd", merchantCountry: "IT" },
      unknown,
    ],
    [{ authorizationMethod: "00", localCurrency: "brl", merchantCountry: "BR" }, undefined],
    [{ authorizationMethod: "00", localCurrency: "usd", merchantCountry: "UY" }, undefined],
    [{ authorizationMethod: "59", localCurrency: "usd", merchantCountry: "BR" }, undefined],
    [{ localCurrency: "usd", merchantCountry: "BR" }, undefined],
    [{ authorizationMethod: "00", localCurrency: "usd", merchantCountry: null }, undefined],
    [{ authorizationMethod: "00", localCurrency: "usd", merchantCountry: "US" }, undefined],
    [{ authorizationMethod: "00", localCurrency: "usd", merchantCountry: "ec" }, undefined],
  ])("returns %o as %o", (spend, expected) => {
    expect(Panda.markup(spend)).toStrictEqual(expected);
  });
});

describe("panda request", () => {
  afterEach(() => vi.clearAllMocks());

  it("extracts entity from url on not found", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: false,
      status: 404,
      text: () => Promise.resolve('{"message":"Not Found","error":"NotFoundError","statusCode":404}'),
    } as Response);

    const rejection = panda.getUser("some-id");
    await expect(rejection).rejects.toBeInstanceOf(ServiceError);
    await expect(rejection).rejects.toMatchObject({ name: "PandaNotFound", status: 404, message: "user" });
  });

  it("classifies generic not found as not found", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: false,
      status: 404,
      text: () => Promise.resolve('{"statusCode":404,"error":"Not Found","message":"Not Found"}'),
    } as Response);

    const rejection = panda.getUser("some-id");
    await expect(rejection).rejects.toBeInstanceOf(ServiceError);
    await expect(rejection).rejects.toMatchObject({ name: "PandaNotFound", status: 404, message: "user" });
  });

  it("keeps typed non-404 classification", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: false,
      status: 400,
      text: () => Promise.resolve('{"statusCode":400,"error":"Not Found","message":"invalid"}'),
    } as Response);

    await expect(panda.getUser("some-id")).rejects.toMatchObject({
      name: "PandaNotFound",
      status: 400,
      message: "invalid",
    });
  });

  it("gets a company by id", async () => {
    const companyAddress = {
      line1: "1 Main St",
      city: "Springfield",
      region: "IL",
      postalCode: "62701",
      countryCode: "US",
    };
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json({ id: "company-id", address: companyAddress, externalId: "credential-id", name: "Company" }),
      );

    await expect(panda.getCompany("company-id")).resolves.toStrictEqual({
      address: companyAddress,
      externalId: "credential-id",
      name: "Company",
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "https://panda.test/issuing/companies/company-id",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("gets a company user without a phone", async () => {
    const user = {
      id: "user-id",
      firstName: "John",
      lastName: "Doe",
      email: "john@example.com",
      isActive: true,
      applicationStatus: "approved",
      applicationReason: "",
    };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json(user));

    await expect(panda.getUser("user-id")).resolves.toStrictEqual(user);
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining("/issuing/users/user-id"),
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("extracts card entity from url on not found", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: false,
      status: 404,
      text: () => Promise.resolve('{"message":"Not Found","error":"NotFoundError","statusCode":404}'),
    } as Response);

    const rejection = panda.getCard("some-id");
    await expect(rejection).rejects.toBeInstanceOf(ServiceError);
    await expect(rejection).rejects.toMatchObject({ name: "PandaNotFound", status: 404, message: "card" });
  });

  it("lists a user's cards", async () => {
    const cards = [
      {
        id: "3c90c3cc-0d44-4b50-8888-8dd25736052a",
        type: "virtual",
        status: "active",
        last4: "4242",
        expirationMonth: "9",
        expirationYear: "2029",
      },
    ];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: true,
      arrayBuffer: () => Promise.resolve(new TextEncoder().encode(JSON.stringify(cards)).buffer),
    } as Response);

    await expect(panda.getCards("e5cd86bb-a19e-4a66-9728-9e6c5d97e616")).resolves.toStrictEqual(cards);
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining("/issuing/cards?userId=e5cd86bb-a19e-4a66-9728-9e6c5d97e616&limit=100"),
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("lists tenant contracts", async () => {
    const contract = {
      chainId: baseSepolia.id,
      contractVersion: 1,
      controllerAddress: parse(Address, padHex("0xc0", { size: 20 })),
      proxyAddress: parse(Address, padHex("0xb0", { size: 20 })),
    };
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json([
          { ...contract, id: "contract", depositAddress: contract.proxyAddress, adminAddresses: [], tokens: [] },
        ]),
      );

    await expect(panda.getContracts()).resolves.toStrictEqual([contract]);
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining("/issuing/tenants/contracts"),
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("lists company users through the parent tenant", async () => {
    const users = [{ id: "user-id", email: "user@example.com", walletAddress: "0x1234" }];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json(users));

    await expect(panda.getCompanyUsers("company-id")).resolves.toStrictEqual(users);
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://panda.test/issuing/users?companyId=company-id",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("drops a company user address without a country code", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json([{ id: "user-id", address: { city: "Lisbon", countryCode: null } }]),
    );

    await expect(panda.getCompanyUsers("company-id")).resolves.toStrictEqual([{ id: "user-id", address: undefined }]);
  });

  it("filters company users by email", async () => {
    const users = [{ id: "user-id", email: "user+card@example.com" }];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json(users));

    await expect(panda.getCompanyUsers("company-id", { email: "user+card@example.com" })).resolves.toStrictEqual(users);
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://panda.test/issuing/users?companyId=company-id&email=user%2Bcard%40example.com",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("retries a read on an upstream 5xx", async () => {
    const cards = [
      {
        id: "3c90c3cc-0d44-4b50-8888-8dd25736052a",
        status: "active",
        last4: "4242",
        expirationMonth: "9",
        expirationYear: "2029",
        type: "virtual",
      },
    ];
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("<html><title>Error 502 (Bad Gateway)!</title></html>", { status: 502 }))
      .mockResolvedValueOnce(Response.json(cards));

    await expect(panda.getCards("user-id")).resolves.toStrictEqual(cards);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[1]?.[1]?.signal).toBe(fetchSpy.mock.calls[0]?.[1]?.signal);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: "Panda502", status: 502 }),
      { level: "warning", fingerprint: ["{{ default }}", "panda.retry"] },
    );
    expect(fetchSpy).toHaveBeenLastCalledWith(
      "https://panda.test/issuing/cards?userId=user-id&limit=100",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("throws the last upstream 5xx when every read fails", async () => {
    const html = "<html><title>Error 502 (Bad Gateway)!</title></html>";
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(html, { status: 502 }))
      .mockResolvedValueOnce(new Response(html, { status: 502 }))
      .mockResolvedValueOnce(new Response(html, { status: 502 }));

    const rejection = panda.getUser("user-id");
    await expect(rejection).rejects.toBeInstanceOf(ServiceError);
    await expect(rejection).rejects.toMatchObject({ name: "Panda502", status: 502 });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(captureException).toHaveBeenCalledTimes(2);
    expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ name: "Panda502", status: 502 }), {
      level: "warning",
      fingerprint: ["{{ default }}", "panda.retry"],
    });
  });

  it("does not retry a write on an upstream 5xx", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("unavailable", { status: 503 }));

    await expect(panda.setPIN("card-id", "session-id", { data: "data", iv: "iv" })).rejects.toMatchObject({
      name: "Panda503",
      status: 503,
    });
    expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
      "https://panda.test/issuing/cards/card-id/pin",
      expect.objectContaining({ method: "PUT" }),
    );
    expect(captureException).not.toHaveBeenCalled();
  });

  it("does not retry a read on a client error", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("Not Found", { status: 404 }));

    await expect(panda.getUser("user-id")).rejects.toMatchObject({ name: "PandaNotFound", status: 404 });
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("does not retry a read with an invalid response", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ id: 1 }));

    await expect(panda.getUser("user-id")).rejects.toThrow(ValiError);
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(captureException).not.toHaveBeenCalled();
  });
});

describe("business application", () => {
  const account = parse(Address, padHex("0xb0b", { size: 20 }));
  const address = {
    line1: "1 Main St",
    city: "New York",
    region: "NY",
    postalCode: "10001",
    countryCode: "US",
  };
  const owner = {
    firstName: "Jane",
    lastName: "Doe",
    birthDate: "1990-01-01",
    nationalId: "123456789",
    countryOfIssue: "US",
    email: "jane@example.com",
    address,
  };
  const company = {
    name: "Account Acme",
    address,
    entity: {
      name: "Account Acme",
      description: "Account software",
      industry: "541511",
      registrationNumber: "123",
      taxId: "456",
      website: "https://example.com",
    },
    initialUser: { ...owner, ipAddress: "127.0.0.1", walletAddress: account },
    representatives: [owner],
    ultimateBeneficialOwners: [owner],
  } satisfies Parameters<typeof panda.createCompanyApplication>[1];

  afterEach(() => vi.restoreAllMocks());

  it("creates a company application", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ id: "company-1", name: "Account Acme", address }));

    await expect(panda.createCompanyApplication("reference-id", company)).resolves.toStrictEqual({
      id: "company-1",
      name: "Account Acme",
      address,
    });
    expect(fetchSpy).toHaveBeenLastCalledWith(
      expect.stringContaining("/issuing/applications/company"),
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "Idempotency-Key": "business-application:reference-id" }) as unknown,
      }),
    );
    expect(JSON.parse(fetchSpy.mock.lastCall?.[1]?.body as string)).toStrictEqual({
      ...company,
      sourceKey: "EXA",
      externalId: "reference-id",
    });
  });

  it.each([
    [
      "website",
      { ...company, entity: { ...company.entity, website: "not a url" } },
      { "entity.website": ['Invalid URL: Received "not a url"'] },
    ],
    [
      "email",
      {
        ...company,
        ultimateBeneficialOwners: [owner, { ...owner, email: "jane" }, { ...owner, email: "1 Main St, New York" }],
      },
      {
        "ultimateBeneficialOwners.1.email": ['Invalid email: Received "jane"'],
        "ultimateBeneficialOwners.2.email": ['Invalid email: Received "1 Main St, New York"'],
      },
    ],
  ])("rejects a company with an invalid %s", async (field, invalid, nested) => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await expect(panda.createCompanyApplication("reference-id", invalid)).resolves.toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bad request"), {
      level: "error",
      contexts: { validation: { flatten: { nested } } },
      fingerprint: ["{{ default }}", field],
    });
  });

  it("creates a company user", async () => {
    const user = { email: "authorized@example.com", firstName: "Authorized", lastName: "User", walletAddress: account };
    const created = {
      ...user,
      id: "0e3c467c-01e3-4fe8-8778-1c88e02fd000",
      companyId: "4bd36e16-f65f-4b69-b227-68fa07f78c64",
      isActive: true,
      applicationStatus: "approved" as const,
      createdAt: "2026-11-03T19:07:35.000Z",
    };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json(created));

    await expect(panda.createCompanyUser("company-1", user, "evt-1")).resolves.toStrictEqual(created);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      expect.stringContaining("/issuing/companies/company-1/users"),
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "Idempotency-Key": "company-user:evt-1" }) as unknown,
      }),
    );
    expect(JSON.parse(fetchSpy.mock.lastCall?.[1]?.body as string)).toStrictEqual(user);
  });

  it("rejects an invalid company user", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await expect(
      panda.createCompanyUser(
        "company-1",
        { email: "not an email", firstName: "Authorized", lastName: "User" },
        "evt-1",
      ),
    ).rejects.toThrow(ValiError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("preserves the verification link signature", async () => {
    const externalId = "0x7fE85c89A8406B6Fc911f064e344fac2DFfD1C1b";
    const signature = "x".repeat(156);
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({
        id: "company-1",
        externalId,
        applicationStatus: "needsVerification",
        applicationExternalVerificationLink: {
          url: "https://cardmemberportal.com/kyc",
          params: { userId: "0e3c467c-01e3-4fe8-8778-1c88e02fd000", signature },
        },
      }),
    );
    const application = await panda.getCompanyApplication(externalId);

    expect(application?.applicationExternalVerificationLink).toStrictEqual({
      url: "https://cardmemberportal.com/kyc",
      params: { userId: "0e3c467c-01e3-4fe8-8778-1c88e02fd000", signature },
    });
  });

  it("returns nothing when the company application does not exist", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("Not Found", { status: 404 }));

    await expect(panda.getCompanyApplication("0x269E1Eb82cc3c3Ee64b47cDA34acAED8203aF066")).resolves.toBeUndefined();
  });

  it("rethrows non-404 company application errors", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(() => Promise.resolve(new Response("server error", { status: 500 })));
    await expect(panda.getCompanyApplication("0xbeef")).rejects.toMatchObject({ status: 500 });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it("rejects a company application for another reference id", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({ id: "company-1", externalId: "0xdead", applicationStatus: "pending" }),
    );

    await expect(panda.getCompanyApplication("0xbeef")).rejects.toThrow("panda company external id mismatch");
  });

  it("accepts a company application without a reference id", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({ id: "company-1", applicationStatus: "pending" }),
    );

    await expect(panda.getCompanyApplication("0xbeef")).resolves.toMatchObject({ id: "company-1" });
  });

  it("drops a company application address without a country code", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({ id: "company-1", applicationStatus: "approved", address: { city: "Lisbon" } }),
    );

    await expect(panda.getCompanyApplication("0xbeef")).resolves.toStrictEqual({
      id: "company-1",
      applicationStatus: "approved",
      address: undefined,
    });
  });

  it("accepts a not started company application", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({ id: "company-1", applicationStatus: "notStarted" }),
    );

    await expect(panda.getCompanyApplication("0xbeef")).resolves.toMatchObject({
      id: "company-1",
      applicationStatus: "notStarted",
    });
  });

  it("reads the company address", async () => {
    const full = { ...address, line2: "Suite 2", country: "United States" };
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ id: "company-1", name: "Exa", address: full }));

    await expect(panda.getCompany("company-1")).resolves.toStrictEqual({ address: full, name: "Exa" });
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://panda.test/issuing/companies/company-1",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("drops empty optional company address fields before creating a company user", async () => {
    const user = { email: "authorized@example.com", firstName: "Authorized", lastName: "User" };
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json({ id: "company-1", name: "Exa", address: { ...address, line2: null, country: "" } }),
      )
      .mockResolvedValueOnce(
        Response.json({
          ...user,
          address,
          id: "0e3c467c-01e3-4fe8-8778-1c88e02fd000",
          isActive: true,
          applicationStatus: "approved",
        }),
      );

    const { address: companyAddress } = await panda.getCompany("company-1");

    expect(companyAddress).toStrictEqual({ ...address, line2: undefined, country: undefined });
    await panda.createCompanyUser("company-1", { ...user, address: companyAddress }, "evt-1");
    expect(JSON.parse(fetchSpy.mock.lastCall?.[1]?.body as string)).toStrictEqual({ ...user, address });
  });

  it("updates a company user address", async () => {
    const updated = {
      address,
      applicationReason: null,
      applicationStatus: "notStarted" as const,
      email: "authorized@example.com",
      firstName: "Authorized",
      id: "0e3c467c-01e3-4fe8-8778-1c88e02fd000",
      isActive: true,
      lastName: "User",
    };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json(updated));

    await expect(panda.updateCompanyUser(updated.id, address)).resolves.toStrictEqual(updated);
    expect(fetchSpy).toHaveBeenCalledWith(
      `https://panda.test/issuing/users/${updated.id}`,
      expect.objectContaining({ method: "PATCH" }),
    );
    expect(JSON.parse(fetchSpy.mock.lastCall?.[1]?.body as string)).toStrictEqual({ address });
  });

  it("rejects a company without an address", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ id: "company-1" }));

    await expect(panda.getCompany("company-1")).rejects.toThrow(ValiError);
  });
});

describe("withdrawals", () => {
  const account = parse(Address, padHex("0xb0b", { size: 20 }));

  it("requests withdrawals on the given network", async () => {
    chainMock.id = optimism.id;
    chainMock.testnet = false;
    const token = parse(Address, padHex("0x70c", { size: 20 }));
    const parameters = [account, token, "100", account, 1, [1, 2], "0x1234"];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ parameters }));

    await expect(panda.getWithdrawal(100, account, account, base.id, token)).resolves.toStrictEqual({ parameters });
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        `/issuing/tenants/signatures/withdrawals?token=${token}&amount=100&recipientAddress=${account}&adminAddress=${account}&chainId=${base.id}`,
      ),
      expect.objectContaining({ method: "GET" }),
    );
    chainMock.testnet = true;
  });
});

describe("create user", () => {
  afterEach(() => vi.restoreAllMocks());

  it("creates the user with the idempotency key", async () => {
    const user = {
      accountPurpose: "business",
      annualSalary: "100000",
      expectedMonthlyVolume: "1000",
      ipAddress: "127.0.0.1",
      isTermsOfServiceAccepted: true as const,
      occupation: "engineer",
      personaShareToken: "inq_123",
    };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ id: "user-1" }));

    await expect(panda.createUser(user, "evt_123")).resolves.toStrictEqual({ id: "user-1" });
    expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("/issuing/applications/user"),
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "Idempotency-Key": "user:evt_123" }) as unknown,
      }),
    );
    expect(JSON.parse(fetchSpy.mock.lastCall?.[1]?.body as string)).toStrictEqual(user);
  });
});

describe("create card", () => {
  afterEach(() => vi.clearAllMocks());

  const card = {
    id: "card-id",
    userId: "user-id",
    type: "virtual",
    status: "active",
    limit: { amount: 1_000_000, frequency: "per7DayPeriod" },
    last4: "1234",
    expirationMonth: "12",
    expirationYear: "2030",
  };

  it("sends sandbox card art on base sepolia", async () => {
    chainMock.id = baseSepolia.id;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: true,
      arrayBuffer: () => Promise.resolve(new TextEncoder().encode(JSON.stringify(card)).buffer),
    } as Response);

    await expect(panda.createCard("user-id", PLATINUM_PRODUCT_ID)).resolves.toStrictEqual(card);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      expect.stringContaining("/issuing/users/user-id/cards"),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          type: "virtual",
          status: "active",
          limit: { amount: 1_000_000, frequency: "per7DayPeriod" },
          configuration: { productId: PLATINUM_PRODUCT_ID, virtualCardArt: "0c515d7eb0a140fa8f938f8242b0780a" },
        }),
      }),
    );
  });

  it("sends sandbox card art on optimism sepolia", async () => {
    chainMock.id = optimismSepolia.id;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: true,
      arrayBuffer: () => Promise.resolve(new TextEncoder().encode(JSON.stringify(card)).buffer),
    } as Response);

    await expect(panda.createCard("user-id", SIGNATURE_PRODUCT_ID)).resolves.toStrictEqual(card);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      expect.stringContaining("/issuing/users/user-id/cards"),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          type: "virtual",
          status: "active",
          limit: { amount: 1_000_000, frequency: "per7DayPeriod" },
          configuration: { productId: SIGNATURE_PRODUCT_ID, virtualCardArt: "0c515d7eb0a140fa8f938f8242b0780a" },
        }),
      }),
    );
  });

  it("sends platinum card art on optimism", async () => {
    chainMock.id = optimism.id;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: true,
      arrayBuffer: () => Promise.resolve(new TextEncoder().encode(JSON.stringify(card)).buffer),
    } as Response);

    await expect(panda.createCard("user-id", PLATINUM_PRODUCT_ID)).resolves.toStrictEqual(card);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      expect.stringContaining("/issuing/users/user-id/cards"),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          type: "virtual",
          status: "active",
          limit: { amount: 1_000_000, frequency: "per7DayPeriod" },
          configuration: { productId: PLATINUM_PRODUCT_ID, virtualCardArt: "81e42f27affd4e328f19651d4f2b438e" },
        }),
      }),
    );
  });

  it("sends signature card art on base", async () => {
    chainMock.id = base.id;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: true,
      arrayBuffer: () => Promise.resolve(new TextEncoder().encode(JSON.stringify(card)).buffer),
    } as Response);

    await expect(panda.createCard("user-id", SIGNATURE_PRODUCT_ID)).resolves.toStrictEqual(card);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      expect.stringContaining("/issuing/users/user-id/cards"),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          type: "virtual",
          status: "active",
          limit: { amount: 1_000_000, frequency: "per7DayPeriod" },
          configuration: { productId: SIGNATURE_PRODUCT_ID, virtualCardArt: "398c4919514b4ec4927e6a9114a4c816" },
        }),
      }),
    );
    expect(fetchSpy.mock.lastCall?.[1]?.headers).not.toHaveProperty("Idempotency-Key");
  });

  it("sends classic card art on base", async () => {
    chainMock.id = base.id;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: true,
      arrayBuffer: () => Promise.resolve(new TextEncoder().encode(JSON.stringify(card)).buffer),
    } as Response);

    await expect(panda.createCard("user-id", CLASSIC_PRODUCT_ID)).resolves.toStrictEqual(card);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      expect.stringContaining("/issuing/users/user-id/cards"),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          type: "virtual",
          status: "active",
          limit: { amount: 1_000_000, frequency: "per7DayPeriod" },
          configuration: { productId: CLASSIC_PRODUCT_ID, virtualCardArt: "1f3e23aaeb024388a0373c59ff3a5a7e" },
        }),
      }),
    );
  });

  it("sends the idempotency key", async () => {
    chainMock.id = base.id;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: true,
      arrayBuffer: () => Promise.resolve(new TextEncoder().encode(JSON.stringify(card)).buffer),
    } as Response);

    await expect(panda.createCard("user-id", SIGNATURE_PRODUCT_ID, 200_000, "evt_123")).resolves.toStrictEqual(card);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      expect.stringContaining("/issuing/users/user-id/cards"),
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "Idempotency-Key": "card:evt_123" }) as unknown,
        body: JSON.stringify({
          type: "virtual",
          status: "active",
          limit: { amount: 200_000, frequency: "per7DayPeriod" },
          configuration: { productId: SIGNATURE_PRODUCT_ID, virtualCardArt: "398c4919514b4ec4927e6a9114a4c816" },
        }),
      }),
    );
  });

  it("sends the display name", async () => {
    // cspell:ignore Zhang
    chainMock.id = optimism.id;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: true,
      arrayBuffer: () => Promise.resolve(new TextEncoder().encode(JSON.stringify(card)).buffer),
    } as Response);

    await expect(
      panda.createCard("user-id", SIGNATURE_PRODUCT_ID, 1_000_000, undefined, null, "John Zhang"),
    ).resolves.toStrictEqual(card);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      expect.stringContaining("/issuing/users/user-id/cards"),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          type: "virtual",
          status: "active",
          limit: { amount: 1_000_000, frequency: "per7DayPeriod" },
          configuration: {
            displayName: "John Zhang",
            productId: SIGNATURE_PRODUCT_ID,
            virtualCardArt: "398c4919514b4ec4927e6a9114a4c816",
          },
        }),
      }),
    );
  });

  it.each([
    [base.id, "c4c03256d6764a8390f41b60561d27af"],
    [optimism.id, "398c4919514b4ec4927e6a9114a4c816"],
  ] as const)("sends partner card art only on base (chain %i)", async (id, art) => {
    chainMock.id = id;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: true,
      arrayBuffer: () => Promise.resolve(new TextEncoder().encode(JSON.stringify(card)).buffer),
    } as Response);

    await expect(
      panda.createCard("user-id", SIGNATURE_PRODUCT_ID, 1_000_000, undefined, Panda.partner),
    ).resolves.toStrictEqual(card);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      expect.stringContaining("/issuing/users/user-id/cards"),
      expect.objectContaining({
        method: "POST",
        headers: { "Api-Key": "panda", accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({
          type: "virtual",
          status: "active",
          limit: { amount: 1_000_000, frequency: "per7DayPeriod" },
          configuration: { productId: SIGNATURE_PRODUCT_ID, virtualCardArt: art },
        }),
      }),
    );
  });

  it("sends partner card art from the base program on other chains", async () => {
    chainMock.id = optimism.id;
    const client = createPanda(
      { key: "panda", url: "https://panda.test" },
      { key: "base", url: "https://base.panda.test" },
    );
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json(card));

    await expect(
      client.program("BASE").createCard("user-id", SIGNATURE_PRODUCT_ID, 1_000_000, undefined, Panda.partner),
    ).resolves.toStrictEqual(card);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      "https://base.panda.test/issuing/users/user-id/cards",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          type: "virtual",
          status: "active",
          limit: { amount: 1_000_000, frequency: "per7DayPeriod" },
          configuration: { productId: SIGNATURE_PRODUCT_ID, virtualCardArt: "c4c03256d6764a8390f41b60561d27af" },
        }),
      }),
    );
  });

  it("ships a us physical card with standard method", async () => {
    const physical = { ...card, type: "physical" };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json(physical));

    await expect(
      panda.createCard("user-id", PHYSICAL_SIGNATURE_PRODUCT_ID, 2_000_000, undefined, undefined, undefined, {
        displayName: "JOSE NUNEZ",
        line1: "123 Main St",
        line2: "Apt 4B",
        city: "San Francisco",
        region: "CA",
        postalCode: "94105",
        countryCode: "US",
        phoneNumber: "+14155551234",
      }),
    ).resolves.toStrictEqual(physical);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      expect.stringContaining("/issuing/users/user-id/cards"),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          type: "physical",
          status: "notActivated",
          limit: { amount: 2_000_000, frequency: "per7DayPeriod" },
          configuration: { productId: PHYSICAL_SIGNATURE_PRODUCT_ID, displayName: "JOSE NUNEZ" },
          shipping: {
            line1: "123 Main St",
            line2: "Apt 4B",
            city: "San Francisco",
            region: "CA",
            postalCode: "94105",
            countryCode: "US",
            phoneNumber: "+14155551234",
            country: "United States",
            method: "standard",
          },
        }),
      }),
    );
    expect(captureException).not.toHaveBeenCalled();
  });

  it("ships a non-us physical card with international method", async () => {
    const physical = { ...card, type: "physical" };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json(physical));

    await expect(
      panda.createCard("user-id", PHYSICAL_SIGNATURE_PRODUCT_ID, undefined, undefined, undefined, undefined, {
        line1: "Av. Corrientes 1234",
        city: "Buenos Aires",
        region: "Buenos Aires",
        postalCode: "C1043",
        countryCode: "AR",
        phoneNumber: "+541143211234",
      }),
    ).resolves.toStrictEqual(physical);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      expect.stringContaining("/issuing/users/user-id/cards"),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          type: "physical",
          status: "notActivated",
          limit: { amount: 1_000_000, frequency: "per7DayPeriod" },
          configuration: { productId: PHYSICAL_SIGNATURE_PRODUCT_ID },
          shipping: {
            line1: "Av. Corrientes 1234",
            city: "Buenos Aires",
            region: "Buenos Aires",
            postalCode: "C1043",
            countryCode: "AR",
            phoneNumber: "+541143211234",
            country: "Argentina",
            method: "international",
          },
        }),
      }),
    );
    expect(captureException).not.toHaveBeenCalled();
  });

  it("embosses the card name when a physical card has no display name", async () => {
    const physical = { ...card, type: "physical" };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json(physical));

    await expect(
      panda.createCard(
        "user-id",
        PHYSICAL_SIGNATURE_PRODUCT_ID,
        undefined,
        undefined,
        undefined,
        "Anna Wójcik-O'Neil", // cspell:ignore Wójcik
        {
          line1: "Av. Corrientes 1234",
          city: "Buenos Aires",
          region: "Buenos Aires",
          postalCode: "C1043",
          countryCode: "AR",
          phoneNumber: "+541143211234",
        },
      ),
    ).resolves.toStrictEqual(physical);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      expect.stringContaining("/issuing/users/user-id/cards"),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          type: "physical",
          status: "notActivated",
          limit: { amount: 1_000_000, frequency: "per7DayPeriod" },
          configuration: { productId: PHYSICAL_SIGNATURE_PRODUCT_ID, displayName: "Anna Wojcik-ONeil" }, // cspell:ignore Wojcik
          shipping: {
            line1: "Av. Corrientes 1234",
            city: "Buenos Aires",
            region: "Buenos Aires",
            postalCode: "C1043",
            countryCode: "AR",
            phoneNumber: "+541143211234",
            country: "Argentina",
            method: "international",
          },
        }),
      }),
    );
    expect(captureException).not.toHaveBeenCalled();
  });

  it("rejects a physical card without shipping", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockClear();

    await expect(panda.createCard("user-id", PHYSICAL_SIGNATURE_PRODUCT_ID)).rejects.toThrow(ValiError);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });
});

describe("siwe", () => {
  it("returns the generated nonce", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: true,
      arrayBuffer: () => Promise.resolve(new TextEncoder().encode('{"nonce":"Db2ItfTPLuZ2dV0ZQ"}').buffer),
    } as Response);

    await expect(panda.getNonce("e5cd86bb-a19e-4a66-9728-9e6c5d97e616")).resolves.toStrictEqual({
      nonce: "Db2ItfTPLuZ2dV0ZQ",
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining("/issuing/users/e5cd86bb-a19e-4a66-9728-9e6c5d97e616/signatures/generate-nonce"),
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("verify message", async () => {
    const payload = {
      authType: "siwe" as const,
      message: "I authorize the account 0xabc to be linked with the card ending in 1234 for my user (e5cd86bb).",
      signature: "0x57d2c1f0c01b9173e080bd3cdd40600924cc0c4c31dfe45353d9d967c35d16944a",
    };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: true,
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
    } as Response);

    await expect(panda.verify("e5cd86bb-a19e-4a66-9728-9e6c5d97e616", payload)).resolves.toStrictEqual({});
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining("/issuing/users/e5cd86bb-a19e-4a66-9728-9e6c5d97e616/signatures/verify"),
      expect.objectContaining({ method: "PUT", body: JSON.stringify(payload) }),
    );
  });
});
