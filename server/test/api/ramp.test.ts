// cspell:ignore SEPA, SPEI, GABCDEFGHIJ, xinvalid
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
import {
  createWalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  hexToBigInt,
  hexToBytes,
  http,
  InvalidParamsRpcError,
  numberToHex,
  padHex,
  zeroAddress,
  zeroHash,
} from "viem";
import { entryPoint06Address } from "viem/account-abstraction";
import { generatePrivateKey, privateKeyToAccount, privateKeyToAddress } from "viem/accounts";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import deriveAddress from "@exactly/common/deriveAddress";
import chain, {
  exaAccountFactoryAbi,
  exaAccountFactoryAddress,
  exaPluginAbi,
  exaPreviewerAbi,
  exaPreviewerAddress,
  marketUSDCAddress,
  upgradeableModularAccountAbi,
} from "@exactly/common/generated/chain";
import ProposalType from "@exactly/common/ProposalType";
import { business } from "@exactly/common/tenants";
import { Address } from "@exactly/common/validation";

import route from "../../api/ramp";
import database, { credentials, transactions } from "../../database";
import authenticate from "../../middleware/auth";
import createPanda, { BusinessApplicationError } from "../../utils/panda";
import createPersona, { ADDRESS_TEMPLATE, MANTECA_TEMPLATE_WITH_ID_CLASS, PANDA_TEMPLATE } from "../../utils/persona";
import publicClient from "../../utils/publicClient";
import createBridge, * as Bridge from "../../utils/ramps/bridge";
import createManteca, { encodeNonceKey } from "../../utils/ramps/manteca";
import { deferred, edits, finalizing, payouts, replaced, retired } from "../../utils/ramps/panda";
import redis from "../../utils/redis";
import ServiceError from "../../utils/ServiceError";
import createPay from "../../workers/pay/queue";
import anvilClient from "../anvilClient";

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

const panda = createPanda(
  {
    key: parse(pipe(string(), nonEmpty()), env.PANDA_API_KEY),
    url: parse(pipe(string(), nonEmpty()), env.PANDA_API_URL),
  },
  { key: "base", url: "https://base.panda.test" },
);
const pay = createPay(redis);
const app = route({
  auth: authenticate(""),
  bridge,
  database,
  manteca,
  panda,
  persona,
  pay,
  redis,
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
      const getUser = vi.spyOn(panda, "getUser").mockResolvedValue(pandaUser);

      const response = await appClient.index.$get(
        { query: { panda: "true" } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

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
        panda: {
          provider: "panda",
          onramp: { currencies: ["USD", "MXN", "BRL"] },
          offramp: { currencies: ["USD", "MXN"] },
          status: "ACTIVE",
          holder: { beneficiaryType: "individual", name: "First Last" },
        },
      });
      expect(getUser).toHaveBeenCalledExactlyOnceWith("rampPandaId");
    });

    it("replaces bridge currencies that panda covers", async () => {
      vi.spyOn(manteca, "getProvider").mockResolvedValue({ onramp: { currencies: [] }, status: "NOT_AVAILABLE" });
      const usdc = { currency: "USDC", network: "SOLANA" } as const;
      vi.spyOn(bridge, "getProvider").mockResolvedValue({
        onramp: { currencies: [usdc, "USD", "EUR", "MXN", "BRL"] },
        offramp: { currencies: [usdc, "USD", "EUR", "MXN", "BRL"] },
        status: "ACTIVE",
        futureRequirement: undefined,
      });
      vi.spyOn(panda, "getUser").mockResolvedValue(pandaUser);
      const getVirtualAccounts = vi.spyOn(bridge, "getVirtualAccounts");

      const response = await appClient.index.$get(
        { query: { panda: "true" } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        manteca: { provider: "manteca", onramp: { currencies: [] }, status: "NOT_AVAILABLE" },
        bridge: {
          provider: "bridge",
          onramp: { currencies: [usdc, "EUR"] },
          offramp: { currencies: [usdc, "EUR", "BRL"] },
          status: "ACTIVE",
        },
        panda: {
          provider: "panda",
          onramp: { currencies: ["USD", "MXN", "BRL"] },
          offramp: { currencies: ["USD", "MXN"] },
          status: "ACTIVE",
          holder: { beneficiaryType: "individual", name: "First Last" },
        },
      });
      expect(getVirtualAccounts).not.toHaveBeenCalled();
    });

    it("replaces bridge verification currencies that panda covers", async () => {
      vi.spyOn(manteca, "getProvider").mockResolvedValue({ onramp: { currencies: [] }, status: "NOT_AVAILABLE" });
      vi.spyOn(bridge, "getProvider").mockResolvedValue({
        onramp: { currencies: [] },
        offramp: { currencies: [] },
        status: "ACTIVE",
        futureRequirement: undefined,
        kycLink: "https://bridge.test/kyc",
        kycCurrencies: { onramp: ["BRL", "EUR"], offramp: ["MXN"] },
        reviewCurrencies: { onramp: ["USD"], offramp: [] },
      });
      vi.spyOn(panda, "getUser").mockResolvedValue(pandaUser);

      const response = await appClient.index.$get(
        { query: { panda: "true" } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        manteca: { provider: "manteca", onramp: { currencies: [] }, status: "NOT_AVAILABLE" },
        bridge: {
          provider: "bridge",
          onramp: { currencies: [] },
          offramp: { currencies: [] },
          status: "ACTIVE",
          kycLink: "https://bridge.test/kyc",
          kycCurrencies: { onramp: ["EUR"], offramp: [] },
        },
        panda: {
          provider: "panda",
          onramp: { currencies: ["USD", "MXN", "BRL"] },
          offramp: { currencies: ["USD", "MXN"] },
          status: "ACTIVE",
          holder: { beneficiaryType: "individual", name: "First Last" },
        },
      });
    });

    it("skips bridge account reads without a panda customer", async () => {
      await setBridgeCredential({ pandaId: null });
      vi.spyOn(manteca, "getProvider").mockResolvedValue({ onramp: { currencies: [] }, status: "NOT_AVAILABLE" });
      vi.spyOn(bridge, "getProvider").mockResolvedValue({
        onramp: { currencies: ["USD", "EUR"] },
        offramp: { currencies: ["USD", "EUR"] },
        status: "ACTIVE",
        futureRequirement: undefined,
      });
      const getVirtualAccounts = vi.spyOn(bridge, "getVirtualAccounts");
      const listExternalAccounts = vi.spyOn(bridge, "listExternalAccounts");

      const response = await appClient.index.$get(
        { query: { panda: "true" } },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        bridge: { onramp: { currencies: ["USD", "EUR"] }, offramp: { currencies: ["USD", "EUR"] } },
        panda: { status: "NOT_AVAILABLE" },
      });
      expect(getVirtualAccounts).not.toHaveBeenCalled();
      expect(listExternalAccounts).not.toHaveBeenCalled();
    });

    it.each([
      ["keeps existing bridge accounts in currencies that panda covers", "optimism", ["USD", "EUR"], ["USD"]],
      ["leaves out a bridge virtual account that settles on another network", "base", ["EUR"], []],
    ] as const)("%s", async (_, paymentRail, onramp, replacedOnramp) => {
      vi.spyOn(Bridge, "settlementRail").mockReturnValue("optimism");
      vi.spyOn(manteca, "getProvider").mockResolvedValue({ onramp: { currencies: [] }, status: "NOT_AVAILABLE" });
      vi.spyOn(bridge, "getProvider").mockResolvedValue({
        onramp: { currencies: ["USD", "EUR", "MXN", "BRL"] },
        offramp: { currencies: ["USD", "EUR", "MXN", "BRL"] },
        status: "ACTIVE",
        futureRequirement: undefined,
      });
      vi.spyOn(panda, "getUser").mockResolvedValue(pandaUser);
      const getVirtualAccounts = vi.spyOn(bridge, "getVirtualAccounts").mockResolvedValue([
        {
          id: "usd-virtual-account",
          status: "activated",
          source_deposit_instructions: {
            currency: "usd",
            bank_name: "bank",
            bank_address: "address",
            bank_routing_number: "123",
            bank_account_number: "456",
            bank_beneficiary_name: "name",
            bank_beneficiary_address: "address",
          },
          destination: { address: account, payment_rail: paymentRail },
        },
        {
          id: "mxn-virtual-account",
          status: "deactivated",
          source_deposit_instructions: { currency: "mxn", account_holder_name: "name", clabe: "789" },
          destination: { address: account, payment_rail: "optimism" },
        },
      ]);
      const listExternalAccounts = vi
        .spyOn(bridge, "listExternalAccounts")
        .mockResolvedValue([
          { addressValid: true, bankName: "bank", currency: "MXN", id: "mxn-account", ownerName: "name" },
        ]);

      const response = await appClient.index.$get(
        { query: { panda: "true" } },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        manteca: { provider: "manteca", onramp: { currencies: [] }, status: "NOT_AVAILABLE" },
        bridge: {
          provider: "bridge",
          onramp: { currencies: onramp },
          offramp: { currencies: ["EUR", "MXN", "BRL"] },
          status: "ACTIVE",
          replacedCurrencies: { onramp: replacedOnramp, offramp: ["MXN"] },
        },
        panda: {
          provider: "panda",
          onramp: { currencies: ["USD", "MXN", "BRL"] },
          offramp: { currencies: ["USD", "MXN"] },
          status: "ACTIVE",
          holder: { beneficiaryType: "individual", name: "First Last" },
        },
      });
      expect(getVirtualAccounts).toHaveBeenCalledExactlyOnceWith(bridgeCustomer.id);
      expect(listExternalAccounts).toHaveBeenCalledExactlyOnceWith(bridgeCustomer.id);
    });

    it.each(["ACTIVE", "NOT_STARTED", "ONBOARDING"] as const)(
      "prefers manteca for reals when manteca status is %s",
      async (status) => {
        vi.spyOn(manteca, "getProvider").mockResolvedValue({ onramp: { currencies: ["BRL"] }, status });
        vi.spyOn(bridge, "getProvider").mockResolvedValue({
          onramp: { currencies: ["BRL", "EUR"] },
          offramp: { currencies: ["BRL", "EUR"] },
          status: "ACTIVE",
          futureRequirement: undefined,
        });
        vi.spyOn(panda, "getUser").mockResolvedValue(pandaUser);

        const response = await appClient.index.$get(
          { query: { panda: "true", countryCode: "BR" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          manteca: { provider: "manteca", onramp: { currencies: ["BRL"] }, status },
          bridge: {
            provider: "bridge",
            onramp: { currencies: ["EUR"] },
            offramp: { currencies: ["BRL", "EUR"] },
            status: "ACTIVE",
          },
          panda: {
            provider: "panda",
            onramp: { currencies: ["USD", "MXN"] },
            offramp: { currencies: ["USD", "MXN"] },
            status: "ACTIVE",
            holder: { beneficiaryType: "individual", name: "First Last" },
          },
        });
      },
    );

    it("keeps panda reals when manteca can not serve them", async () => {
      vi.spyOn(manteca, "getProvider").mockResolvedValue({
        onramp: { currencies: ["BRL"] },
        status: "CONTACT_SUPPORT",
      });
      vi.spyOn(bridge, "getProvider").mockResolvedValue({
        onramp: { currencies: [] },
        offramp: { currencies: [] },
        status: "NOT_AVAILABLE",
      });
      vi.spyOn(panda, "getUser").mockResolvedValue(pandaUser);

      const response = await appClient.index.$get(
        { query: { panda: "true", countryCode: "BR" } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        manteca: { provider: "manteca", onramp: { currencies: ["BRL"] }, status: "CONTACT_SUPPORT" },
        bridge: {
          provider: "bridge",
          onramp: { currencies: [] },
          offramp: { currencies: [] },
          status: "NOT_AVAILABLE",
        },
        panda: {
          provider: "panda",
          onramp: { currencies: ["USD", "MXN", "BRL"] },
          offramp: { currencies: ["USD", "MXN"] },
          status: "ACTIVE",
          holder: { beneficiaryType: "individual", name: "First Last" },
        },
      });
    });

    it.each(["onramp", "offramp"] as const)(
      "keeps bridge currencies as replaced when existing %s accounts fail to load",
      async (ramp) => {
        vi.spyOn(manteca, "getProvider").mockResolvedValue({ onramp: { currencies: [] }, status: "NOT_AVAILABLE" });
        vi.spyOn(bridge, "getProvider").mockResolvedValue({
          onramp: { currencies: ["USD", "EUR"] },
          offramp: { currencies: ["USD", "EUR"] },
          status: "ACTIVE",
          futureRequirement: undefined,
        });
        vi.spyOn(panda, "getUser").mockResolvedValue(pandaUser);
        const error = new Error("bridge down");
        if (ramp === "onramp") {
          vi.spyOn(bridge, "getVirtualAccounts").mockRejectedValue(error);
          vi.spyOn(bridge, "listExternalAccounts").mockResolvedValue([]);
        } else {
          vi.spyOn(bridge, "getVirtualAccounts").mockResolvedValue([]);
          vi.spyOn(bridge, "listExternalAccounts").mockRejectedValue(error);
        }

        const response = await appClient.index.$get(
          { query: { panda: "true" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          manteca: { provider: "manteca", onramp: { currencies: [] }, status: "NOT_AVAILABLE" },
          bridge: {
            provider: "bridge",
            onramp: { currencies: ramp === "onramp" ? ["USD", "EUR"] : ["EUR"] },
            offramp: { currencies: ramp === "offramp" ? ["USD", "EUR"] : ["EUR"] },
            status: "ACTIVE",
            replacedCurrencies: {
              onramp: ramp === "onramp" ? ["USD"] : [],
              offramp: ramp === "offramp" ? ["USD"] : [],
            },
          },
          panda: {
            provider: "panda",
            onramp: { currencies: ["USD", "MXN", "BRL"] },
            offramp: { currencies: ["USD", "MXN"] },
            status: "ACTIVE",
            holder: { beneficiaryType: "individual", name: "First Last" },
          },
        });
        expect(captureException).toHaveBeenCalledWith(error, expect.objectContaining({ level: "error" }));
      },
    );

    it("keeps bridge currencies for clients without panda", async () => {
      vi.spyOn(manteca, "getProvider").mockResolvedValue({ onramp: { currencies: [] }, status: "NOT_AVAILABLE" });
      vi.spyOn(bridge, "getProvider").mockResolvedValue({
        onramp: { currencies: ["USD", "EUR", "MXN", "BRL"] },
        offramp: { currencies: ["USD", "EUR", "MXN"] },
        status: "ACTIVE",
        futureRequirement: undefined,
      });
      const getUser = vi.spyOn(panda, "getUser").mockResolvedValue(pandaUser);

      const response = await appClient.index.$get({ query: {} }, { headers: { "test-credential-id": "ramp-test" } });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        manteca: { provider: "manteca", onramp: { currencies: [] }, status: "NOT_AVAILABLE" },
        bridge: {
          provider: "bridge",
          onramp: { currencies: ["USD", "EUR", "MXN", "BRL"] },
          offramp: { currencies: ["USD", "EUR", "MXN"] },
          status: "ACTIVE",
        },
        panda: { provider: "panda", onramp: { currencies: [] }, offramp: { currencies: [] }, status: "NOT_AVAILABLE" },
      });
      expect(getUser).not.toHaveBeenCalled();
    });

    it("keeps bridge currencies when panda is not available", async () => {
      vi.spyOn(manteca, "getProvider").mockResolvedValue({ onramp: { currencies: [] }, status: "NOT_AVAILABLE" });
      vi.spyOn(bridge, "getProvider").mockResolvedValue({
        onramp: { currencies: ["USD", "EUR"] },
        offramp: { currencies: ["USD", "EUR"] },
        status: "ACTIVE",
        futureRequirement: undefined,
      });
      vi.spyOn(panda, "getUser").mockResolvedValue({ ...pandaUser, applicationStatus: "pending" });

      const response = await appClient.index.$get(
        { query: { panda: "true" } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        manteca: { provider: "manteca", onramp: { currencies: [] }, status: "NOT_AVAILABLE" },
        bridge: {
          provider: "bridge",
          onramp: { currencies: ["USD", "EUR"] },
          offramp: { currencies: ["USD", "EUR"] },
          status: "ACTIVE",
        },
        panda: { provider: "panda", onramp: { currencies: [] }, offramp: { currencies: [] }, status: "NOT_AVAILABLE" },
      });
    });

    it("returns NOT_AVAILABLE without calling panda when the credential has no panda user", async () => {
      await setBridgeCredential({ pandaId: null });
      vi.spyOn(manteca, "getProvider").mockResolvedValue({ onramp: { currencies: [] }, status: "NOT_AVAILABLE" });
      vi.spyOn(bridge, "getProvider").mockResolvedValue({
        onramp: { currencies: ["USD", "EUR"] },
        offramp: { currencies: ["USD", "EUR"] },
        status: "ACTIVE",
        futureRequirement: undefined,
      });
      const getUser = vi.spyOn(panda, "getUser").mockResolvedValue(pandaUser);

      const response = await appClient.index.$get(
        { query: { panda: "true" } },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        manteca: { provider: "manteca", onramp: { currencies: [] }, status: "NOT_AVAILABLE" },
        bridge: {
          provider: "bridge",
          onramp: { currencies: ["USD", "EUR"] },
          offramp: { currencies: ["USD", "EUR"] },
          status: "ACTIVE",
        },
        panda: { provider: "panda", onramp: { currencies: [] }, offramp: { currencies: [] }, status: "NOT_AVAILABLE" },
      });
      expect(getUser).not.toHaveBeenCalled();
    });

    it("returns NOT_AVAILABLE and keeps bridge currencies when panda provider fails", async () => {
      vi.spyOn(manteca, "getProvider").mockResolvedValue({ onramp: { currencies: [] }, status: "NOT_AVAILABLE" });
      vi.spyOn(bridge, "getProvider").mockResolvedValue({
        onramp: { currencies: ["USD", "MXN", "BRL", "EUR"] },
        offramp: { currencies: ["USD", "MXN", "EUR"] },
        status: "ACTIVE",
        futureRequirement: undefined,
      });
      const error = new Error("panda error");
      vi.spyOn(panda, "getUser").mockRejectedValue(error);

      const response = await appClient.index.$get(
        { query: { panda: "true" } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        manteca: { provider: "manteca", onramp: { currencies: [] }, status: "NOT_AVAILABLE" },
        bridge: {
          provider: "bridge",
          onramp: { currencies: ["USD", "MXN", "BRL", "EUR"] },
          offramp: { currencies: ["USD", "MXN", "EUR"] },
          status: "ACTIVE",
        },
        panda: { provider: "panda", onramp: { currencies: [] }, offramp: { currencies: [] }, status: "NOT_AVAILABLE" },
      });
      expect(captureException).toHaveBeenCalledWith(error, {
        level: "error",
        contexts: { credential: { account, bridgeId: null, pandaId: "rampPandaId", salt: zeroAddress } },
      });
    });

    it("returns NOT_AVAILABLE when manteca provider fails", async () => {
      vi.spyOn(manteca, "getProvider").mockRejectedValue(new Error("manteca error"));
      vi.spyOn(bridge, "getProvider").mockResolvedValue({
        onramp: { currencies: [] },
        offramp: { currencies: [] },
        status: "NOT_AVAILABLE",
      });

      vi.spyOn(panda, "getUser").mockResolvedValue({ ...pandaUser, applicationStatus: "pending" });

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
        panda: {
          provider: "panda",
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

      vi.spyOn(panda, "getUser").mockResolvedValue({ ...pandaUser, applicationStatus: "pending" });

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
        panda: {
          provider: "panda",
          onramp: { currencies: [] },
          offramp: { currencies: [] },
          status: "NOT_AVAILABLE",
        },
      });
    });

    it("passes the business account type without a bridge customer", async () => {
      await setBridgeCredential({ bridgeId: null, salt: business });
      api({});
      const mantecaSpy = vi.spyOn(manteca, "getProvider");
      const getUser = vi.spyOn(panda, "getUser");
      const bridgeSpy = vi.spyOn(bridge, "getProvider").mockResolvedValue({
        onramp: { currencies: [] },
        offramp: { currencies: [] },
        status: "NOT_STARTED",
        tosLink: "https://bridge.test/agreement?session=one",
      });

      const response = await appClient.index.$get({ query: {} }, { headers: { "test-credential-id": "ramp-bridge" } });

      expect(response.status).toBe(200);
      expect(mantecaSpy).not.toHaveBeenCalled();
      expect(getUser).not.toHaveBeenCalled();
      expect(bridgeSpy).toHaveBeenCalledWith(
        expect.objectContaining({ accountType: "business", customerId: null }),
        persona,
      );
      await expect(response.json()).resolves.toStrictEqual({
        manteca: { provider: "manteca", onramp: { currencies: [] }, status: "NOT_AVAILABLE" },
        bridge: {
          provider: "bridge",
          onramp: { currencies: [] },
          offramp: { currencies: [] },
          status: "NOT_STARTED",
          tosLink: "https://bridge.test/agreement?session=one",
        },
        panda: { provider: "panda", onramp: { currencies: [] }, offramp: { currencies: [] }, status: "NOT_AVAILABLE" },
      });
      expect(captureException).not.toHaveBeenCalled();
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

      it.each(["email already exists", "denylisted country", "not supported chain id"])(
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
        { query: {} },
        { headers: { "test-credential-id": "non-existent" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "no credential" });
    });

    it("returns 400 when bridgeId is missing", async () => {
      const response = await appClient["external-account"].$get(
        { query: {} },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
    });

    it("returns 400 when bridge customer not found", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
      const listSpy = vi.spyOn(bridge, "listExternalAccounts");

      const response = await appClient["external-account"].$get(
        { query: {} },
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
        { query: {} },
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
        { query: {} },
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
        { param: { id: "ext-acc-1" }, query: {} },
        { headers: { "test-credential-id": "non-existent" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "no credential" });
    });

    it("returns 400 when bridgeId is missing", async () => {
      const response = await appClient["external-account"][":id"].$delete(
        { param: { id: "ext-acc-1" }, query: {} },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
    });

    it("returns 400 when bridge customer not found", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
      const removeSpy = vi.spyOn(bridge, "removeExternalAccount");

      const response = await appClient["external-account"][":id"].$delete(
        { param: { id: "ext-acc-1" }, query: {} },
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
        { param: { id: "ext-acc-1" }, query: {} },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "not approved" });
      expect(removeSpy).not.toHaveBeenCalled();
    });

    it.each(["../../other/external_accounts/ext-acc-1", "%2e%2e"])("returns 400 for id %s", async (id) => {
      const getCustomerSpy = vi.spyOn(bridge, "getCustomer");

      const response = await appClient["external-account"][":id"].$delete(
        { param: { id: encodeURIComponent(id) }, query: {} },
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
        { param: { id: "ext-acc-missing" }, query: {} },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "external account not found" });
    });

    it("returns 400 when a withdrawal is in progress", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
      vi.spyOn(bridge, "removeExternalAccount").mockRejectedValue(new Error("withdrawal in progress"));

      const response = await appClient["external-account"][":id"].$delete(
        { param: { id: "ext-acc-1" }, query: {} },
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
        { param: { id: "ext-acc-1" }, query: {} },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(500);
      await expect(response.text()).resolves.toBe("Internal Server Error");
    });

    it("returns 500 when bridge util throws an unexpected error", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
      vi.spyOn(bridge, "removeExternalAccount").mockRejectedValue(new Error("unexpected"));

      const response = await appClient["external-account"][":id"].$delete(
        { param: { id: "ext-acc-1" }, query: {} },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(500);
    });

    it("delegates to removeExternalAccount and returns ok", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
      const removeSpy = vi.spyOn(bridge, "removeExternalAccount").mockResolvedValue();

      const response = await appClient["external-account"][":id"].$delete(
        { param: { id: "ext-acc-1" }, query: {} },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
      expect(removeSpy).toHaveBeenCalledWith(bridgeCustomer, "ext-acc-1");
    });
  });

  describe("panda", () => {
    afterEach(async () => {
      await redis.del(edits("pa-2"), edits("pa-3"), replaced("pa-1"));
    });

    const onramp = {
      id: "route-on",
      status: "active",
      source: { currency: "usd", rail: "ach" },
      destination: { currency: "usdc", rail: "optimism", address: { type: "onchain", address: account } },
      depositAddresses: [
        {
          type: "fiat",
          rail: "ach",
          accountNumber: "900000001",
          routingNumber: "101019644",
          beneficiaryName: "Test Beneficiary",
          beneficiaryAddress: "1 Main St",
          beneficiaryBankName: "Test Bank",
          beneficiaryBankAddress: "2 Bank St",
        },
        { type: "fiat", rail: "wire", accountNumber: "900000002", routingNumber: "101019645" },
        { type: "fiat", rail: "rtp", accountNumber: "900000003", routingNumber: "101019646" },
        { type: "fiat", rail: "ach", routingNumber: "101019647" },
        { type: "fiat", rail: "ach", accountNumber: "900000004" },
        { type: "onchain", rail: "optimism", address: deposit },
      ],
    } as const;
    const offramp = {
      id: "route-off",
      status: "active",
      source: { currency: "usdc", rail: "optimism" },
      destination: { currency: "usd", rail: "ach", address: { type: "paymentAccount", id: "pa-1" } },
      depositAddresses: [{ type: "onchain", rail: "optimism", address: deposit }],
      refundAddress: account,
      transferMessage: "EXA 123",
    } as const;
    const paymentAccount = {
      id: "pa-1",
      nickname: "John Doe",
      externalFiatAccount: {
        thirdParty: false,
        beneficiaryType: "individual",
        beneficiaryFirstName: "John",
        beneficiaryLastName: "Doe",
        bankName: "Test Bank",
        currency: "usd",
        rail: "ach",
      },
    } as const;
    const input = {
      provider: "panda" as const,
      currency: "USD" as const,
      firstName: "John",
      lastName: "Doe",
      accountNumber: "1210002481111",
      routingNumber: "121000248",
      checkingOrSavings: "checking" as const,
      bankName: "Test Bank",
      address: { streetLine1: "123 Main St", city: "Anytown", state: "CA", postalCode: "94105", country: "USA" },
    };

    it.each([
      [
        "a quote",
        "external account not found",
        () =>
          appClient.quote.$get(
            { query: { provider: "panda", currency: "USD", direction: "offramp", externalAccountId: "pa-1" } },
            { headers: { "test-credential-id": "ramp-test" } },
          ),
      ],
      [
        "a new contact",
        "pending route",
        () => appClient["external-account"].$post({ json: input }, { headers: { "test-credential-id": "ramp-test" } }),
      ],
      [
        "a contact edit",
        "currency mismatch",
        () =>
          appClient["external-account"][":id"].$patch(
            {
              param: { id: "pa-1" },
              json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "checking" } },
            },
            { headers: { "test-credential-id": "ramp-test" } },
          ),
      ],
      [
        "a contact delete",
        "external account not found",
        () =>
          appClient["external-account"][":id"].$delete(
            { param: { id: "pa-1" }, query: { provider: "panda" } },
            { headers: { "test-credential-id": "ramp-test" } },
          ),
      ],
    ])("answers 500 when panda fails %s with a message that reads %s", async (name, message, send) => {
      const failure = () => Response.json({ message }, { status: 400 });
      const fetch = api({
        "GET /issuing/transactions": [],
        "GET /issuing/users/rampPandaId": pandaUser,
        "GET /payment-accounts":
          name === "a new contact"
            ? [
                {
                  ...paymentAccount,
                  externalFiatAccount: {
                    beneficiaryType: "individual",
                    beneficiaryFirstName: "John",
                    beneficiaryLastName: "Doe",
                    currency: "usd",
                    rail: "ach",
                    thirdParty: true,
                    beneficiaryAddress: {
                      addressLine1: "123 Main St",
                      city: "Anytown",
                      region: "CA",
                      postalCode: "94105",
                      countryCode: "US",
                    },
                    bankName: "Test Bank",
                    accountNumber: "1210002481111",
                    routingNumber: "121000248",
                    bankAccountType: "checking",
                  },
                },
              ]
            : failure,
        "GET /payment-routes": failure,
      });

      const response = await send();

      expect(response.status).toBe(500);
      expect(calls(fetch).map(([call]) => call.split("?")[0])).toContain("GET /payment-routes");
      expect(calls(fetch).map(([call]) => call)).not.toContain("POST /payment-accounts");
    });

    describe("quote", () => {
      it("returns 400 when panda user not started", async () => {
        await setBridgeCredential({ pandaId: null });
        const fetch = api({});

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
        expect(fetch).not.toHaveBeenCalled();
      });

      it("returns 400 when panda user is not approved", async () => {
        const fetch = api({ "GET /issuing/users/rampPandaId": { ...pandaUser, applicationStatus: "pending" } });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not approved" });
        expect(calls(fetch)).toStrictEqual([["GET /issuing/users/rampPandaId", undefined]]);
      });

      it("returns quote and ach and wire details of the onramp route", async () => {
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "0.8" },
          "GET /payment-routes": {
            paymentRoutes: [
              { ...onramp, id: "deleted", status: "deleted" },
              { ...onramp, id: "deactivated", status: "deactivated" },
              { ...onramp, id: "eur", source: { currency: "eur", rail: "sepa" } },
              { ...onramp, id: "usdt", destination: { ...onramp.destination, currency: "usdt" } },
              { ...onramp, id: "base", destination: { ...onramp.destination, rail: "base" } },
              { ...onramp, id: "account", destination: { ...offramp.destination, currency: "usdc", rail: "optimism" } },
              {
                ...onramp,
                id: "other",
                destination: { ...onramp.destination, address: { type: "onchain", address: deposit } },
              },
              onramp,
            ],
          },
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          quote: { buyRate: "1.25", sellRate: "1.25" },
          depositInfo: [
            {
              network: "ACH",
              displayName: "ACH",
              beneficiaryName: "Test Beneficiary",
              routingNumber: "101019644",
              accountNumber: "900000001",
              bankName: "Test Bank",
              bankAddress: "2 Bank St",
              beneficiaryAddress: "1 Main St",
              fee: "0.0",
              estimatedProcessingTime: "1-3 business days",
            },
            {
              network: "WIRE",
              displayName: "WIRE",
              beneficiaryName: "",
              routingNumber: "101019645",
              accountNumber: "900000002",
              bankName: "",
              bankAddress: "",
              beneficiaryAddress: "",
              fee: "0.0",
              estimatedProcessingTime: "Same or next business day (US banking days)",
            },
          ],
        });
        expect(calls(fetch)).toStrictEqual([
          ["GET /issuing/users/rampPandaId", undefined],
          [
            "GET /exchange-rates?sourceCurrency=usd&sourceRail=ach&destinationCurrency=usdc&destinationRail=optimism",
            undefined,
          ],
          ["GET /payment-routes?userId=rampPandaId&limit=100", undefined],
        ]);
      });

      it("finds the onramp route past the first page", async () => {
        const pages = [Array.from({ length: 100 }, (_, index) => ({ ...offramp, id: `route-${index}` })), [onramp]];
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "1" },
          "GET /payment-routes": () => Response.json({ paymentRoutes: pages.shift() }),
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          quote: { buyRate: "1", sellRate: "1" },
          depositInfo: [
            {
              network: "ACH",
              displayName: "ACH",
              beneficiaryName: "Test Beneficiary",
              routingNumber: "101019644",
              accountNumber: "900000001",
              bankName: "Test Bank",
              bankAddress: "2 Bank St",
              beneficiaryAddress: "1 Main St",
              fee: "0.0",
              estimatedProcessingTime: "1-3 business days",
            },
            {
              network: "WIRE",
              displayName: "WIRE",
              beneficiaryName: "",
              routingNumber: "101019645",
              accountNumber: "900000002",
              bankName: "",
              bankAddress: "",
              beneficiaryAddress: "",
              fee: "0.0",
              estimatedProcessingTime: "Same or next business day (US banking days)",
            },
          ],
        });
        expect(calls(fetch).slice(2)).toStrictEqual([
          ["GET /payment-routes?userId=rampPandaId&limit=100", undefined],
          ["GET /payment-routes?userId=rampPandaId&limit=100&cursor=route-99", undefined],
        ]);
      });

      it("stops paging when panda repeats the last page", async () => {
        const page = Array.from({ length: 100 }, (_, index) => ({ ...offramp, id: `route-${index}` }));
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "1" },
          "GET /payment-routes": () => Response.json({ paymentRoutes: page }),
          "POST /payment-routes": onramp,
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        expect(
          calls(fetch)
            .map(([call]) => call)
            .slice(2),
        ).toStrictEqual([
          "GET /payment-routes?userId=rampPandaId&limit=100",
          "GET /payment-routes?userId=rampPandaId&limit=100&cursor=route-99",
          "POST /payment-routes",
          "GET /payment-routes?userId=rampPandaId&limit=100",
          "GET /payment-routes?userId=rampPandaId&limit=100&cursor=route-99",
        ]);
      });

      it("creates the onramp route when missing", async () => {
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "1" },
          "GET /payment-routes": { paymentRoutes: [] },
          "POST /payment-routes": onramp,
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD", direction: "onramp" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          quote: { buyRate: "1", sellRate: "1" },
          depositInfo: [
            {
              network: "ACH",
              displayName: "ACH",
              beneficiaryName: "Test Beneficiary",
              routingNumber: "101019644",
              accountNumber: "900000001",
              bankName: "Test Bank",
              bankAddress: "2 Bank St",
              beneficiaryAddress: "1 Main St",
              fee: "0.0",
              estimatedProcessingTime: "1-3 business days",
            },
            {
              network: "WIRE",
              displayName: "WIRE",
              beneficiaryName: "",
              routingNumber: "101019645",
              accountNumber: "900000002",
              bankName: "",
              bankAddress: "",
              beneficiaryAddress: "",
              fee: "0.0",
              estimatedProcessingTime: "Same or next business day (US banking days)",
            },
          ],
        });
        expect(calls(fetch).slice(-2)).toStrictEqual([
          [
            "POST /payment-routes",
            {
              userId: "rampPandaId",
              source: { currency: "usd", rail: "ach" },
              destination: { currency: "usdc", rail: "optimism", address: { type: "onchain", address: account } },
            },
          ],
          ["GET /payment-routes?userId=rampPandaId&limit=100", undefined],
        ]);
      });

      it("returns the oldest onramp route without removing a concurrent one", async () => {
        const mine = { ...onramp, id: "route-mine", createdAt: "2026-12-07T21:00:01.000Z" };
        const theirs = {
          ...onramp,
          id: "route-theirs",
          createdAt: "2026-12-07T21:00:00.000Z",
          depositAddresses: [{ type: "fiat", rail: "ach", accountNumber: "900000009", routingNumber: "101019649" }],
        };
        let listed = 0;
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "1" },
          "GET /payment-routes": () => Response.json({ paymentRoutes: listed++ === 0 ? [] : [mine, theirs] }),
          "POST /payment-routes": mine,
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({
          depositInfo: [{ network: "ACH", accountNumber: "900000009", routingNumber: "101019649" }],
        });
        expect(calls(fetch).map(([call]) => call)).not.toContainEqual(expect.stringMatching(/^DELETE /));
      });

      it("returns the oldest offramp route without removing a concurrent one", async () => {
        const mine = { ...offramp, id: "route-mine", createdAt: "2026-12-07T21:00:01.000Z" };
        const theirs = {
          ...offramp,
          id: "route-theirs",
          createdAt: "2026-12-07T21:00:00.000Z",
          depositAddresses: [{ type: "onchain", rail: "optimism", address: account }],
        };
        let listed = 0;
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "1" },
          "GET /payment-routes": () => Response.json({ paymentRoutes: listed++ === 0 ? [] : [mine, theirs] }),
          "GET /payment-accounts": [paymentAccount],
          "POST /payment-routes": mine,
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD", direction: "offramp", externalAccountId: "pa-1" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({ depositInfo: [{ address: account }] });
        expect(calls(fetch).map(([call]) => call)).not.toContainEqual(expect.stringMatching(/^DELETE /));
      });

      it("returns the created active offramp route when the follow-up list only has a pending one", async () => {
        const mine = { ...offramp, id: "route-mine", createdAt: "2026-12-07T21:00:01.000Z" };
        const theirs = {
          ...offramp,
          id: "route-theirs",
          status: "pending",
          createdAt: "2026-12-07T21:00:00.000Z",
          depositAddresses: undefined,
        };
        let listed = 0;
        api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "1" },
          "GET /payment-routes": () => Response.json({ paymentRoutes: listed++ === 0 ? [] : [theirs] }),
          "GET /payment-accounts": [paymentAccount],
          "POST /payment-routes": mine,
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD", direction: "offramp", externalAccountId: "pa-1" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({ depositInfo: [{ address: deposit }] });
      });

      it("returns the created offramp route over an older one from another network", async () => {
        const mine = { ...offramp, id: "route-mine", createdAt: "2026-12-07T21:00:01.000Z" };
        const other = {
          ...offramp,
          id: "route-other",
          createdAt: "2026-12-07T21:00:00.000Z",
          source: { currency: "usdc", rail: "base" },
          depositAddresses: [{ type: "onchain", rail: "base", address: account }],
        };
        let listed = 0;
        api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "1" },
          "GET /payment-routes": () => Response.json({ paymentRoutes: listed++ === 0 ? [other] : [other, mine] }),
          "GET /payment-accounts": [paymentAccount],
          "POST /payment-routes": mine,
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD", direction: "offramp", externalAccountId: "pa-1" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({ depositInfo: [{ address: deposit }] });
      });

      it("keeps the created onramp route when it sorts first", async () => {
        const mine = { ...onramp, id: "route-a" };
        const theirs = {
          ...onramp,
          id: "route-b",
          depositAddresses: [{ type: "fiat", rail: "ach", accountNumber: "900000009", routingNumber: "101019649" }],
        };
        let listed = 0;
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "1" },
          "GET /payment-routes": () => Response.json({ paymentRoutes: listed++ === 0 ? [] : [theirs, mine] }),
          "POST /payment-routes": mine,
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        const { depositInfo } = (await response.json()) as { depositInfo: { accountNumber?: string }[] };
        expect(depositInfo.map(({ accountNumber }) => accountNumber)).toStrictEqual(["900000001", "900000002"]);
        expect(calls(fetch).map(([call]) => call)).not.toContainEqual(expect.stringMatching(/^DELETE /));
      });

      it("returns 500 when panda fails to create the onramp route", async () => {
        api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "1" },
          "GET /payment-routes": { paymentRoutes: [] },
          "POST /payment-routes": () => new Response("unavailable", { status: 503 }),
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
      });

      it.each([
        [403, { statusCode: 403, error: "ForbiddenError", message: "restricted", code: "REGION_RESTRICTED" }, false],
        [403, { statusCode: 403, error: "ForbiddenError", message: "restricted", code: "INDUSTRY_RESTRICTED" }, false],
        [422, { statusCode: 422, error: "UnprocessableEntityError", message: "unverified" }, true],
      ] as const)("returns route on hold when panda refuses the route with %i", async (status, body, reported) => {
        api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "1" },
          "GET /payment-routes": { paymentRoutes: [] },
          "POST /payment-routes": () => Response.json(body, { status }),
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "route on hold" });
        expect(captureException).toHaveBeenCalledTimes(reported ? 1 : 0);
      });

      it.each([
        [401, "unauthorized"],
        [403, "forbidden"],
        [404, "not found"],
        [429, "too many requests"],
      ] as const)("returns 500 when panda fails to create the route with %i", async (status, body) => {
        api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "1" },
          "GET /payment-routes": { paymentRoutes: [] },
          "POST /payment-routes": () => new Response(body, { status }),
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
      });

      it("returns the active onramp route over an older one on hold", async () => {
        const held = { ...onramp, id: "route-held", status: "frozen", createdAt: "2026-12-07T21:00:00.000Z" };
        const active = {
          ...onramp,
          id: "route-active",
          createdAt: "2026-12-07T21:00:01.000Z",
          depositAddresses: [{ type: "fiat", rail: "ach", accountNumber: "900000009", routingNumber: "101019649" }],
        };
        api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "1" },
          "GET /payment-routes": { paymentRoutes: [held, active] },
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({
          depositInfo: [{ network: "ACH", accountNumber: "900000009", routingNumber: "101019649" }],
        });
      });

      it.each([
        ["onramp", { provider: "panda", currency: "USD" }, { paymentRoutes: [] }],
        [
          "offramp",
          { provider: "panda", currency: "USD", direction: "offramp", externalAccountId: "pa-1" },
          { paymentRoutes: [] },
        ],
      ] as const)("returns 400 when panda refuses the %s route", async (_, query, routes) => {
        api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "1" },
          "GET /payment-routes": routes,
          "GET /payment-accounts": [paymentAccount],
          "POST /payment-routes": () =>
            Response.json({ error: "BadRequestError", message: "not eligible" }, { status: 400 }),
        });

        const response = await appClient.quote.$get({ query }, { headers: { "test-credential-id": "ramp-test" } });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "route on hold" });
        expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ status: 400 }), { level: "error" });
      });

      it("returns 400 when the active onramp route has no deposit details", async () => {
        api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "1" },
          "GET /payment-routes": { paymentRoutes: [{ ...onramp, depositAddresses: undefined }] },
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD", direction: "onramp" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "route on hold" });
      });

      it.each([
        [
          "MXN",
          { currency: "mxn", rail: "mx_spei" },
          { type: "fiat", rail: "mx_spei", clabeNumber: "032180000118359719" },
          {
            network: "SPEI",
            displayName: "SPEI",
            beneficiaryName: "",
            clabe: "032180000118359719",
            fee: "0.0",
            estimatedProcessingTime: "300",
          },
        ],
        [
          "BRL",
          { currency: "brl", rail: "br_pix" },
          { type: "fiat", rail: "br_pix", pixKey: "3fa85f64-5717-4562-b3fc-2c963f66afa6" },
          {
            network: "PIX",
            displayName: "PIX KEY",
            beneficiaryName: "",
            pixKey: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
            fee: "0.0",
            estimatedProcessingTime: "300",
          },
        ],
      ] as const)("creates the %s onramp route", async (currency, source, depositAddress, depositInfo) => {
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "0.05" },
          "GET /payment-routes": { paymentRoutes: [onramp] },
          "POST /payment-routes": {
            ...onramp,
            source,
            depositAddresses: [depositAddress, { type: "fiat", rail: source.rail }],
          },
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          quote: { buyRate: "20", sellRate: "20" },
          depositInfo: [depositInfo],
        });
        expect(calls(fetch).slice(1)).toStrictEqual([
          [
            `GET /exchange-rates?sourceCurrency=${source.currency}&sourceRail=${source.rail}&destinationCurrency=usdc&destinationRail=optimism`,
            undefined,
          ],
          ["GET /payment-routes?userId=rampPandaId&limit=100", undefined],
          [
            "POST /payment-routes",
            {
              userId: "rampPandaId",
              source,
              destination: { currency: "usdc", rail: "optimism", address: { type: "onchain", address: account } },
            },
          ],
          ["GET /payment-routes?userId=rampPandaId&limit=100", undefined],
        ]);
      });

      it.each([
        ["pending", "route in review"],
        ["frozen", "route on hold"],
      ])("returns 400 when the onramp route is %s", async (status, code) => {
        api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "1" },
          "GET /payment-routes": { paymentRoutes: [{ ...onramp, status }] },
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code });
      });

      it("returns quote and deposit address of the offramp route", async () => {
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "0.997" },
          "GET /payment-routes": {
            paymentRoutes: [
              { ...offramp, id: "deleted", status: "deleted" },
              { ...offramp, id: "deactivated", status: "deactivated" },
              onramp,
              { ...offramp, id: "base", source: { currency: "usdc", rail: "base" } },
              { ...offramp, id: "onchain", destination: onramp.destination },
              {
                ...offramp,
                id: "other",
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
              },
              offramp,
            ],
          },
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD", direction: "offramp", externalAccountId: "pa-1" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          quote: { buyRate: "0.997", sellRate: "0.997" },
          depositInfo: [
            {
              network: "OPTIMISM",
              displayName: "Optimism",
              address: deposit,
              fee: "0.0",
              estimatedProcessingTime: "300",
              rail: "ach",
              reference: "EXA 123",
            },
          ],
        });
        expect(calls(fetch).at(-1)).toStrictEqual([
          "GET /exchange-rates?sourceCurrency=usdc&sourceRail=optimism&destinationCurrency=usd&destinationRail=ach",
          undefined,
        ]);
      });

      it("creates the offramp route when missing", async () => {
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "1" },
          "GET /payment-routes": { paymentRoutes: [] },
          "GET /payment-accounts": [
            { ...paymentAccount, id: "pa-2" },
            { ...paymentAccount, externalFiatAccount: { ...paymentAccount.externalFiatAccount, rail: "wire" } },
          ],
          "POST /payment-routes": {
            ...offramp,
            destination: { ...offramp.destination, rail: "wire" },
            transferMessage: undefined,
          },
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD", direction: "offramp", externalAccountId: "pa-1" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          quote: { buyRate: "1", sellRate: "1" },
          depositInfo: [
            {
              network: "OPTIMISM",
              displayName: "Optimism",
              address: deposit,
              fee: "0.0",
              estimatedProcessingTime: "300",
              rail: "wire",
            },
          ],
        });
        expect(calls(fetch).slice(-4, -1)).toStrictEqual([
          ["GET /payment-accounts?userId=rampPandaId&limit=100", undefined],
          [
            "POST /payment-routes",
            {
              userId: "rampPandaId",
              source: { currency: "usdc", rail: "optimism" },
              destination: { currency: "usd", rail: "wire", address: { type: "paymentAccount", id: "pa-1" } },
              refundAddress: account,
            },
          ],
          ["GET /payment-routes?userId=rampPandaId&limit=100", undefined],
        ]);
      });

      it("creates the mxn offramp route when missing", async () => {
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "19.75" },
          "GET /payment-routes": { paymentRoutes: [] },
          "GET /payment-accounts": [
            {
              ...paymentAccount,
              externalFiatAccount: { ...paymentAccount.externalFiatAccount, currency: "mxn", rail: "mx_spei" },
            },
          ],
          "POST /payment-routes": {
            ...offramp,
            destination: { ...offramp.destination, currency: "mxn", rail: "mx_spei" },
            transferMessage: undefined,
          },
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "MXN", direction: "offramp", externalAccountId: "pa-1" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          quote: { buyRate: "19.75", sellRate: "19.75" },
          depositInfo: [
            {
              network: "OPTIMISM",
              displayName: "Optimism",
              address: deposit,
              fee: "0.0",
              estimatedProcessingTime: "300",
            },
          ],
        });
        expect(calls(fetch).at(-1)).toStrictEqual([
          "GET /exchange-rates?sourceCurrency=usdc&sourceRail=optimism&destinationCurrency=mxn&destinationRail=mx_spei",
          undefined,
        ]);
        expect(calls(fetch).at(-2)).toStrictEqual(["GET /payment-routes?userId=rampPandaId&limit=100", undefined]);
        expect(calls(fetch).at(-3)).toStrictEqual([
          "POST /payment-routes",
          {
            userId: "rampPandaId",
            source: { currency: "usdc", rail: "optimism" },
            destination: { currency: "mxn", rail: "mx_spei", address: { type: "paymentAccount", id: "pa-1" } },
            refundAddress: account,
          },
        ]);
      });

      it("returns 400 when the external account currency differs", async () => {
        api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "19.75" },
          "GET /payment-routes": { paymentRoutes: [offramp] },
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "MXN", direction: "offramp", externalAccountId: "pa-1" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "external account currency mismatch" });
      });

      it("returns 400 without creating a route when the saved account currency differs", async () => {
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "19.75" },
          "GET /payment-routes": { paymentRoutes: [] },
          "GET /payment-accounts": [paymentAccount],
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "MXN", direction: "offramp", externalAccountId: "pa-1" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "external account currency mismatch" });
        expect(calls(fetch).map(([call]) => call)).not.toContain("POST /payment-routes");
      });

      it("returns 400 for a retired payment account even with an active route", async () => {
        await redis.set(retired("pa-1"), "1");
        onTestFinished(() => redis.del(retired("pa-1")).then(() => undefined));
        api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "1" },
          "GET /payment-routes": { paymentRoutes: [offramp] },
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD", direction: "offramp", externalAccountId: "pa-1" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "external account not found" });
      });

      it("returns 400 when the external account is missing", async () => {
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "1" },
          "GET /payment-routes": { paymentRoutes: [] },
          "GET /payment-accounts": [],
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD", direction: "offramp", externalAccountId: "pa-1" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "external account not found" });
        expect(calls(fetch).map(([call]) => call)).not.toContain("POST /payment-routes");
      });

      it.each([
        ["pending", { ...offramp, status: "pending" }, "route in review"],
        ["frozen", { ...offramp, status: "frozen" }, "route on hold"],
        ["without deposit address", { ...offramp, depositAddresses: undefined }, "route on hold"],
        [
          "only funded from another network",
          { ...offramp, depositAddresses: [{ type: "onchain", rail: "base", address: deposit }] },
          "route on hold",
        ],
      ])("returns 400 when the offramp route is %s", async (_, paymentRoute, code) => {
        api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "1" },
          "GET /payment-routes": { paymentRoutes: [paymentRoute] },
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD", direction: "offramp", externalAccountId: "pa-1" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code });
      });

      it.each([
        ["fails", () => Response.json({ error: "BadRequestError", message: "bad rail" }, { status: 400 }), "bad rail"],
        ["is zero", { exchangeRate: "0" }, "positive decimal"],
        ["is not a decimal", { exchangeRate: "1e-310" }, "positive decimal"],
        ["can't be inverted", { exchangeRate: `0.${"0".repeat(320)}1` }, "positive decimal"],
        ["is negative", { exchangeRate: "-1" }, "positive decimal"],
        ["is hexadecimal", { exchangeRate: "0x10" }, "positive decimal"],
      ])("returns the deposit details without a quote when the rate %s", async (_, exchangeRate, message) => {
        api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": exchangeRate,
          "GET /payment-routes": { paymentRoutes: [onramp] },
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        const json = await response.json();
        expect(json).not.toHaveProperty("quote");
        expect(json).toStrictEqual({
          depositInfo: [
            {
              network: "ACH",
              displayName: "ACH",
              beneficiaryName: "Test Beneficiary",
              routingNumber: "101019644",
              accountNumber: "900000001",
              bankName: "Test Bank",
              bankAddress: "2 Bank St",
              beneficiaryAddress: "1 Main St",
              fee: "0.0",
              estimatedProcessingTime: "1-3 business days",
            },
            {
              network: "WIRE",
              displayName: "WIRE",
              beneficiaryName: "",
              routingNumber: "101019645",
              accountNumber: "900000002",
              bankName: "",
              bankAddress: "",
              beneficiaryAddress: "",
              fee: "0.0",
              estimatedProcessingTime: "Same or next business day (US banking days)",
            },
          ],
        });
        expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ message }), { level: "error" });
      });

      it("returns no quote on an offramp when the rate fails", async () => {
        api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": () =>
            Response.json({ error: "BadRequestError", message: "bad rail" }, { status: 400 }),
          "GET /payment-routes": { paymentRoutes: [offramp] },
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD", direction: "offramp", externalAccountId: "pa-1" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(503);
        await expect(response.json()).resolves.toStrictEqual({ code: "no quote" });
        expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ message: "bad rail" }), {
          level: "error",
        });
      });

      it("quotes the offramp on the route rail", async () => {
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "1" },
          "GET /payment-routes": {
            paymentRoutes: [{ ...offramp, destination: { ...offramp.destination, rail: "wire" } }],
          },
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD", direction: "offramp", externalAccountId: "pa-1" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          quote: { buyRate: "1", sellRate: "1" },
          depositInfo: [
            {
              network: "OPTIMISM",
              displayName: "Optimism",
              address: deposit,
              fee: "0.0",
              estimatedProcessingTime: "300",
              rail: "wire",
              reference: "EXA 123",
            },
          ],
        });
        expect(calls(fetch).at(-1)).toStrictEqual([
          "GET /exchange-rates?sourceCurrency=usdc&sourceRail=optimism&destinationCurrency=usd&destinationRail=wire",
          undefined,
        ]);
      });

      it("rethrows unknown panda error", async () => {
        api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "1" },
          "GET /payment-routes": () => Response.json({ error: "BadRequestError", message: "bad" }, { status: 400 }),
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
      });
    });

    describe("create external account", () => {
      it("returns 400 when panda user not started", async () => {
        await setBridgeCredential({ pandaId: null });
        const fetch = api({});

        const response = await appClient["external-account"].$post(
          { json: input },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
        expect(fetch).not.toHaveBeenCalled();
      });

      it("returns 400 when panda user is not approved", async () => {
        const fetch = api({ "GET /issuing/users/rampPandaId": { ...pandaUser, applicationStatus: "denied" } });

        const response = await appClient["external-account"].$post(
          { json: input },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not approved" });
        expect(fetch).toHaveBeenCalledOnce();
      });

      it("returns 400 when the new offramp route is frozen", async () => {
        api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [],
          "POST /payment-accounts": paymentAccount,
          "POST /payment-routes": { ...offramp, status: "frozen" },
        });

        const response = await appClient["external-account"].$post(
          { json: input },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "route on hold" });
      });

      it("returns the saved payment account in review when the new offramp route is pending", async () => {
        api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [],
          "POST /payment-accounts": paymentAccount,
          "POST /payment-routes": { ...offramp, status: "pending", depositAddresses: undefined },
        });

        const response = await appClient["external-account"].$post(
          { json: input },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-1",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: false,
          inReview: true,
        });
      });

      it("creates the payment account and its offramp route", async () => {
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [],
          "POST /payment-accounts": paymentAccount,
          "POST /payment-routes": offramp,
        });

        const response = await appClient["external-account"].$post(
          { json: input },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-1",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: true,
        });
        expect(calls(fetch).slice(2)).toStrictEqual([
          [
            "POST /payment-accounts",
            {
              userId: "rampPandaId",
              type: "externalFiatAccount",
              nickname: "John Doe",
              externalFiatAccount: {
                beneficiaryType: "individual",
                beneficiaryFirstName: "John",
                beneficiaryLastName: "Doe",
                currency: "usd",
                rail: "ach",
                thirdParty: true,
                beneficiaryAddress: {
                  addressLine1: "123 Main St",
                  city: "Anytown",
                  region: "CA",
                  postalCode: "94105",
                  countryCode: "US",
                },
                bankName: "Test Bank",
                accountNumber: "1210002481111",
                routingNumber: "121000248",
                bankAccountType: "checking",
              },
            },
          ],
          [
            "POST /payment-routes",
            {
              userId: "rampPandaId",
              source: { currency: "usdc", rail: "optimism" },
              destination: { currency: "usd", rail: "ach", address: { type: "paymentAccount", id: "pa-1" } },
              refundAddress: account,
            },
          ],
        ]);
      });

      it("reuses the saved payment account with the same details, even a retired one", async () => {
        await redis.set(retired("pa-1"), "1");
        await redis.set(edits("pa-1"), "pa-other");
        await redis.set(replaced("pa-other"), "pa-1");
        await redis.set(deferred("pa-1"), "1");
        onTestFinished(() =>
          redis.del(retired("pa-1"), edits("pa-1"), replaced("pa-other"), deferred("pa-1")).then(() => undefined),
        );
        const saved = {
          ...paymentAccount,
          externalFiatAccount: {
            beneficiaryType: "individual",
            beneficiaryFirstName: "John",
            beneficiaryLastName: "Doe",
            currency: "usd",
            rail: "ach",
            thirdParty: true,
            beneficiaryAddress: {
              addressLine1: "123 Main St",
              city: "Anytown",
              region: "CA",
              postalCode: "94105",
              countryCode: "US",
            },
            bankName: "Test Bank",
            accountNumber: "1210002481111",
            routingNumber: "121000248",
            bankAccountType: "checking",
          },
        };
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [
            {
              ...saved,
              id: "pa-other",
              externalFiatAccount: { ...saved.externalFiatAccount, bankAccountType: "savings" },
            },
            saved,
          ],
          "GET /payment-routes": { paymentRoutes: [offramp] },
        });

        const response = await appClient["external-account"].$post(
          { json: input },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-1",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: true,
        });
        expect(calls(fetch).map(([call]) => call)).toStrictEqual([
          "GET /issuing/users/rampPandaId",
          "GET /payment-accounts?userId=rampPandaId&limit=100",
          "GET /payment-routes?userId=rampPandaId&limit=100",
        ]);
        await expect(
          redis.exists(retired("pa-1"), edits("pa-1"), replaced("pa-other"), deferred("pa-1")),
        ).resolves.toBe(0);
      });

      it("reuses the saved mxn payment account with the same clabe", async () => {
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [
            {
              id: "pa-4",
              nickname: "John Doe",
              externalFiatAccount: {
                beneficiaryType: "individual",
                beneficiaryFirstName: "John",
                beneficiaryLastName: "Doe",
                clabeNumber: "032180000118359719",
                currency: "mxn",
                rail: "mx_spei",
                thirdParty: true,
              },
            },
          ],
          "GET /payment-routes": {
            paymentRoutes: [
              {
                ...offramp,
                destination: { currency: "mxn", rail: "mx_spei", address: { type: "paymentAccount", id: "pa-4" } },
              },
            ],
          },
        });

        const response = await appClient["external-account"].$post(
          {
            json: {
              provider: "panda",
              currency: "MXN",
              firstName: "John",
              lastName: "Doe",
              clabe: "032180000118359719",
            },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-4",
          currency: "MXN",
          ownerName: "John Doe",
          addressValid: true,
        });
        expect(calls(fetch).map(([call]) => call)).not.toContain("POST /payment-accounts");
      });

      it("creates a new payment account when the saved one differs", async () => {
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [
            {
              ...paymentAccount,
              externalFiatAccount: {
                ...paymentAccount.externalFiatAccount,
                accountNumber: "1210002481111",
                routingNumber: "121000248",
              },
            },
          ],
          "POST /payment-accounts": paymentAccount,
          "POST /payment-routes": offramp,
        });

        const response = await appClient["external-account"].$post(
          { json: input },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        expect(calls(fetch).map(([call]) => call)).toContain("POST /payment-accounts");
      });

      it("declares a bank account the user marks as own as first party", async () => {
        const fetch = api({
          "GET /issuing/users/rampPandaId": { ...pandaUser, firstName: "Zoë", lastName: "da Silva" },
          "GET /payment-accounts": [],
          "POST /payment-accounts": paymentAccount,
          "POST /payment-routes": offramp,
        });

        const response = await appClient["external-account"].$post(
          { json: { ...input, firstName: " zoe ", lastName: "DA  SILVA", ownAccount: true } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        expect(calls(fetch)).toStrictEqual([
          ["GET /issuing/users/rampPandaId", undefined],
          ["GET /payment-accounts?userId=rampPandaId&limit=100", undefined],
          [
            "POST /payment-accounts",
            {
              userId: "rampPandaId",
              type: "externalFiatAccount",
              nickname: " zoe  DA  SILVA",
              externalFiatAccount: {
                beneficiaryType: "individual",
                beneficiaryFirstName: " zoe ",
                beneficiaryLastName: "DA  SILVA",
                currency: "usd",
                rail: "ach",
                thirdParty: false,
                beneficiaryAddress: {
                  addressLine1: "123 Main St",
                  city: "Anytown",
                  region: "CA",
                  postalCode: "94105",
                  countryCode: "US",
                },
                bankName: "Test Bank",
                accountNumber: "1210002481111",
                routingNumber: "121000248",
                bankAccountType: "checking",
              },
            },
          ],
          [
            "POST /payment-routes",
            {
              userId: "rampPandaId",
              source: { currency: "usdc", rail: "optimism" },
              destination: { currency: "usd", rail: "ach", address: { type: "paymentAccount", id: "pa-1" } },
              refundAddress: account,
            },
          ],
        ]);
      });

      it("creates a business payment account on the wire rail", async () => {
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [],
          "POST /payment-accounts": {
            id: "pa-3",
            nickname: "Acme LLC",
            externalFiatAccount: {
              thirdParty: false,
              beneficiaryType: "business",
              beneficiaryBusinessName: "Acme LLC",
              currency: "usd",
              rail: "wire",
            },
          },
          "POST /payment-routes": { ...offramp, destination: { ...offramp.destination, rail: "wire" } },
        });

        const response = await appClient["external-account"].$post(
          {
            json: {
              provider: "panda",
              currency: "USD",
              rail: "wire",
              accountOwnerType: "business",
              businessName: "Acme LLC",
              accountNumber: "12345678",
              routingNumber: "121000248",
              checkingOrSavings: "savings",
              address: { ...input.address, streetLine2: "Suite 5" },
            },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-3",
          currency: "USD",
          ownerName: "Acme LLC",
          addressValid: true,
        });
        expect(calls(fetch)[2]).toStrictEqual([
          "POST /payment-accounts",
          {
            userId: "rampPandaId",
            type: "externalFiatAccount",
            nickname: "Acme LLC",
            externalFiatAccount: {
              beneficiaryType: "business",
              beneficiaryBusinessName: "Acme LLC",
              currency: "usd",
              rail: "wire",
              thirdParty: true,
              beneficiaryAddress: {
                addressLine1: "123 Main St",
                addressLine2: "Suite 5",
                city: "Anytown",
                region: "CA",
                postalCode: "94105",
                countryCode: "US",
              },
              accountNumber: "12345678",
              routingNumber: "121000248",
              bankAccountType: "savings",
            },
          },
        ]);
        expect(calls(fetch)[3]?.[1]).toStrictEqual({
          userId: "rampPandaId",
          source: { currency: "usdc", rail: "optimism" },
          destination: { currency: "usd", rail: "wire", address: { type: "paymentAccount", id: "pa-3" } },
          refundAddress: account,
        });
      });

      it("creates a mxn payment account and its offramp route", async () => {
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [],
          "POST /payment-accounts": {
            id: "pa-4",
            nickname: "John Doe",
            externalFiatAccount: {
              thirdParty: false,
              beneficiaryType: "individual",
              beneficiaryFirstName: "John",
              beneficiaryLastName: "Doe",
              clabeNumber: "032180000118359719",
              currency: "mxn",
              rail: "mx_spei",
            },
          },
          "POST /payment-routes": {
            ...offramp,
            destination: { ...offramp.destination, currency: "mxn", rail: "mx_spei" },
          },
        });

        const response = await appClient["external-account"].$post(
          {
            json: {
              provider: "panda",
              currency: "MXN",
              firstName: "John",
              lastName: "Doe",
              clabe: "032180000118359719",
            },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-4",
          currency: "MXN",
          ownerName: "John Doe",
          addressValid: true,
        });
        expect(calls(fetch).slice(2)).toStrictEqual([
          [
            "POST /payment-accounts",
            {
              userId: "rampPandaId",
              type: "externalFiatAccount",
              nickname: "John Doe",
              externalFiatAccount: {
                beneficiaryType: "individual",
                beneficiaryFirstName: "John",
                beneficiaryLastName: "Doe",
                currency: "mxn",
                rail: "mx_spei",
                thirdParty: true,
                clabeNumber: "032180000118359719",
              },
            },
          ],
          [
            "POST /payment-routes",
            {
              userId: "rampPandaId",
              source: { currency: "usdc", rail: "optimism" },
              destination: { currency: "mxn", rail: "mx_spei", address: { type: "paymentAccount", id: "pa-4" } },
              refundAddress: account,
            },
          ],
        ]);
      });

      it.each([
        ["individual", { firstName: undefined }, 'firstName Invalid key: Expected "firstName" but received undefined'],
        [
          "business",
          { accountOwnerType: "business" as const },
          'businessName Invalid key: Expected "businessName" but received undefined',
        ],
      ])("returns 400 without the %s beneficiary name", async (_, override, issue) => {
        const fetch = api({});

        const response = await appClient["external-account"].$post(
          { json: { ...input, ...override } as never },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({
          code: "bad request",
          message: expect.arrayContaining([issue]) as unknown,
        });
        expect(captureNodeException).toHaveBeenCalledExactlyOnceWith(new Error("bad request"), {
          fingerprint: ["{{ default }}", "bad request"],
          contexts: { validation: expect.objectContaining({ success: false }) as unknown },
        });
        expect(fetch).not.toHaveBeenCalled();
      });

      it("returns 400 for an unknown country", async () => {
        const fetch = api({ "GET /issuing/users/rampPandaId": pandaUser });

        const response = await appClient["external-account"].$post(
          { json: { ...input, address: { ...input.address, country: "XXX" } } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({
          code: "bad request",
          message: expect.arrayContaining(["address/country 3-letter iso 3166-1 code"]) as unknown,
        });
        expect(captureNodeException).toHaveBeenCalledExactlyOnceWith(new Error("bad request"), {
          fingerprint: ["{{ default }}", "bad request"],
          contexts: { validation: expect.objectContaining({ success: false }) as unknown },
        });
        expect(fetch).not.toHaveBeenCalled();
      });

      it("returns 400 for an invalid routing number", async () => {
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [],
          "POST /payment-accounts": () =>
            Response.json({ error: "BadRequestError", message: "Invalid routing number" }, { status: 400 }),
        });

        const response = await appClient["external-account"].$post(
          { json: input },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "invalid routing number" });
        expect(calls(fetch).map(([call]) => call)).not.toContain("POST /payment-routes");
      });

      it.each([
        ["a bad request", () => Response.json({ error: "BadRequestError", message: "bad account" }, { status: 400 })],
        ["an outage", () => new Response("unavailable", { status: 503 })],
        ["an invalid response", () => Response.json({ id: 1 })],
      ])("rethrows %s", async (_, failure) => {
        api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [],
          "POST /payment-accounts": failure,
        });

        const response = await appClient["external-account"].$post(
          { json: input },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
      });
    });

    describe("list external accounts", () => {
      it("returns 400 when panda user not started", async () => {
        await setBridgeCredential({ pandaId: null });

        const response = await appClient["external-account"].$get(
          { query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
      });

      it("rejects an unsupported provider", async () => {
        const listBridge = vi.spyOn(bridge, "listExternalAccounts");
        const fetch = api({});

        const response = await appClient["external-account"].$get(
          { query: { provider: "manteca" as "panda" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({
          code: "bad request",
          message: [expect.stringMatching(/^provider Invalid type/)],
        });
        expect(listBridge).not.toHaveBeenCalled();
        expect(calls(fetch)).toStrictEqual([]);
      });

      it("lists held and in review payment accounts as invalid and leaves out the ones without a route", async () => {
        api({
          "GET /payment-accounts": ["pa-1", "pa-2", "pa-3", "pa-4"].map((id) => ({ ...paymentAccount, id })),
          "GET /payment-routes": {
            paymentRoutes: [
              offramp,
              {
                ...offramp,
                id: "route-2",
                status: "pending",
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
              },
              {
                ...offramp,
                id: "route-3",
                status: "frozen",
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-3" } },
              },
            ],
          },
        });

        const response = await appClient["external-account"].$get(
          { query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual([
          { id: "pa-1", currency: "USD", ownerName: "John Doe", bankName: "Test Bank", addressValid: true },
          {
            id: "pa-2",
            currency: "USD",
            ownerName: "John Doe",
            bankName: "Test Bank",
            addressValid: false,
            inReview: true,
          },
          { id: "pa-3", currency: "USD", ownerName: "John Doe", bankName: "Test Bank", addressValid: false },
        ]);
      });

      it.each([
        ["leaves out an edit replacement while its original exists", "pa-1", []],
        [
          "lists an edit replacement whose original is gone",
          "pa-9",
          [
            {
              id: "pa-2",
              currency: "USD",
              ownerName: "John Doe",
              bankName: "Test Bank",
              addressValid: false,
              inReview: true,
            },
          ],
        ],
      ])("%s", async (_, original, replacement) => {
        await redis.set(edits("pa-2"), original);
        api({
          "GET /payment-accounts": ["pa-1", "pa-2"].map((id) => ({ ...paymentAccount, id })),
          "GET /payment-routes": {
            paymentRoutes: [
              offramp,
              {
                ...offramp,
                id: "route-2",
                status: "pending",
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
              },
            ],
          },
        });

        const response = await appClient["external-account"].$get(
          { query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual([
          { id: "pa-1", currency: "USD", ownerName: "John Doe", bankName: "Test Bank", addressValid: true },
          ...replacement,
        ]);
      });

      it.each([
        ["finishes an approved edit in review before listing", "idle"],
        ["keeps an approved edit in review while a payout to the original is pending", "paying"],
        ["keeps an approved edit in review when panda fails to list the payouts", "failing"],
      ] as const)("%s", async (_, state) => {
        const kept = state !== "idle";
        await redis.set(edits("pa-2"), "pa-1");
        await redis.set(replaced("pa-1"), "pa-2");
        if (state === "paying") await redis.hset(payouts("pa-1"), "transfer-1", "pending"); // cspell:ignore hset
        onTestFinished(() =>
          redis.del(edits("pa-2"), replaced("pa-1"), payouts("pa-1"), deferred("pa-2")).then(() => undefined),
        );
        let removed = false;
        const approved = {
          ...offramp,
          id: "route-2",
          destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
        };
        const fetch = api({
          "GET /issuing/transactions": state === "failing" ? () => new Response("unavailable", { status: 503 }) : [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": () =>
            Response.json((removed ? ["pa-2"] : ["pa-1", "pa-2"]).map((id) => ({ ...paymentAccount, id }))),
          "GET /payment-routes": () => Response.json({ paymentRoutes: removed ? [approved] : [offramp, approved] }),
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => {
            removed = true;
            return new Response(null, { status: 204 });
          },
        });

        const response = await appClient["external-account"].$get(
          { query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual([
          {
            id: kept ? "pa-1" : "pa-2",
            currency: "USD",
            ownerName: "John Doe",
            bankName: "Test Bank",
            addressValid: true,
          },
        ]);
        expect(calls(fetch).filter(([call]) => call.startsWith("DELETE"))).toHaveLength(kept ? 0 : 2);
        expect(calls(fetch).filter(([call]) => call.startsWith("GET /payment-accounts"))).toHaveLength(
          state === "paying" ? 2 : 3,
        );
        await expect(redis.get(replaced("pa-1"))).resolves.toBe(kept ? "pa-2" : null);
        await expect(redis.get(edits("pa-2"))).resolves.toBe(kept ? "pa-1" : null);
        await expect(redis.get(deferred("pa-2"))).resolves.toBe(state === "paying" ? "1" : null);
        expect(captureException).toHaveBeenCalledTimes(state === "failing" ? 1 : 0);
      });

      it("holds an approved edit in review past the queued withdrawals to the original until panda can see them", async () => {
        const credential = await propose([ProposalType.Withdraw, deposit], [ProposalType.Redeem, deposit]);
        await redis.set(edits("pa-2"), "pa-1");
        await redis.set(replaced("pa-1"), "pa-2");
        onTestFinished(() => redis.del(edits("pa-2"), replaced("pa-1"), deferred("pa-2")).then(() => undefined));
        const approved = {
          ...offramp,
          id: "route-2",
          destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
        };
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": ["pa-1", "pa-2"].map((id) => ({ ...paymentAccount, id })),
          "GET /payment-routes": { paymentRoutes: [offramp, approved] },
        });
        const list = () =>
          appClient["external-account"].$get(
            { query: { provider: "panda" } },
            { headers: { "test-credential-id": credential } },
          );
        const contact = {
          id: "pa-1",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: true,
        };

        const start = Math.floor(Date.now() / 1000);
        const response = await list();
        const proposals = await publicClient.readContract({
          address: exaPreviewerAddress,
          abi: exaPreviewerAbi,
          functionName: "pendingProposals",
          args: [parse(Address, credential)],
        });
        const unlock = Math.max(...proposals.map((proposal) => Number(proposal.unlock)));
        const hold = Math.max(unlock - start, 0) + 3600;
        const again = await list();

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual([contact]);
        expect(again.status).toBe(200);
        await expect(again.json()).resolves.toStrictEqual([contact]);
        expect(calls(fetch).filter(([call]) => call.startsWith("DELETE"))).toHaveLength(0);
        expect(calls(fetch).filter(([call]) => call.startsWith("GET /payment-accounts"))).toHaveLength(3);
        await expect(redis.get(deferred("pa-2"))).resolves.toBe("proposal");
        const ttl = await redis.ttl(deferred("pa-2"));
        expect(ttl).toBeGreaterThan(hold - 10);
        expect(ttl).toBeLessThanOrEqual(hold);
        await expect(redis.get(replaced("pa-1"))).resolves.toBe("pa-2");
        await expect(redis.get(edits("pa-2"))).resolves.toBe("pa-1");
        expect(captureException).not.toHaveBeenCalled();
      });

      it("keeps the usable old route when panda refuses another during an edit finish", async () => {
        await redis.set(edits("pa-2"), "pa-1");
        await redis.set(replaced("pa-1"), "pa-2");
        onTestFinished(() => redis.del(edits("pa-2"), replaced("pa-1"), deferred("pa-2")).then(() => undefined));
        const approved = {
          ...offramp,
          id: "route-2",
          destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
        };
        const wire = { ...offramp, id: "route-wire", status: "frozen", createdAt: "2026-12-07T21:00:01.000Z" };
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": ["pa-1", "pa-2"].map((id) => ({ ...paymentAccount, id })),
          "GET /payment-routes": { paymentRoutes: [offramp, wire, approved] },
          "DELETE /payment-routes/route-wire": () => new Response("conflict", { status: 409 }),
        });

        const response = await appClient["external-account"].$get(
          { query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual([
          { id: "pa-1", currency: "USD", ownerName: "John Doe", bankName: "Test Bank", addressValid: true },
        ]);
        expect(calls(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([
          ["DELETE /payment-routes/route-wire", undefined],
        ]);
        expect(calls(fetch).filter(([call]) => call.startsWith("GET /payment-accounts"))).toHaveLength(3);
        await expect(redis.get(deferred("pa-2"))).resolves.toBe("1");
        await expect(redis.get(edits("pa-2"))).resolves.toBe("pa-1");
        await expect(redis.get(replaced("pa-1"))).resolves.toBe("pa-2");
        await expect(redis.get(finalizing("pa-2"))).resolves.toBeNull();
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new ServiceError("Panda", 409, "conflict"), {
          level: "error",
        });
      });

      it("keeps the usable route from another network when panda refuses another during an edit finish", async () => {
        await redis.set(edits("pa-2"), "pa-1");
        await redis.set(replaced("pa-1"), "pa-2");
        onTestFinished(() => redis.del(edits("pa-2"), replaced("pa-1"), deferred("pa-2")).then(() => undefined));
        const other = { ...offramp.source, rail: "base" } as const;
        const approved = {
          ...offramp,
          id: "route-2",
          destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
        };
        const foreign = {
          ...offramp,
          id: "route-base",
          source: other,
          depositAddresses: [{ type: "onchain", rail: "base", address: deposit }],
        };
        const frozen = { ...offramp, id: "route-wire", source: other, status: "frozen" };
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": ["pa-1", "pa-2"].map((id) => ({ ...paymentAccount, id })),
          "GET /payment-routes": { paymentRoutes: [frozen, foreign, approved] },
          "DELETE /payment-routes/route-wire": () => new Response("conflict", { status: 409 }),
        });

        const response = await appClient["external-account"].$get(
          { query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual([
          { id: "pa-1", currency: "USD", ownerName: "John Doe", bankName: "Test Bank", addressValid: true },
        ]);
        expect(calls(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([
          ["DELETE /payment-routes/route-wire", undefined],
        ]);
        await expect(redis.get(edits("pa-2"))).resolves.toBe("pa-1");
        await expect(redis.get(replaced("pa-1"))).resolves.toBe("pa-2");
      });

      it.each(["active", "frozen"] as const)(
        "resumes an edit finish that stopped after claiming the edit with its replacement route %s",
        async (status) => {
          await redis.set(finalizing("pa-2"), "pa-1");
          await redis.set(replaced("pa-1"), "pa-2");
          onTestFinished(() => redis.del(finalizing("pa-2"), retired("pa-1")).then(() => undefined));
          let removed = false;
          const approved = {
            ...offramp,
            id: "route-2",
            status,
            destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
          };
          const fetch = api({
            "GET /issuing/transactions": [],
            "GET /issuing/users/rampPandaId": pandaUser,
            "GET /payment-accounts": () =>
              Response.json((removed ? ["pa-2"] : ["pa-1", "pa-2"]).map((id) => ({ ...paymentAccount, id }))),
            "GET /payment-routes": () => Response.json({ paymentRoutes: removed ? [approved] : [offramp, approved] }),
            "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
            "DELETE /payment-accounts/pa-1": () => {
              removed = true;
              return new Response(null, { status: 204 });
            },
          });

          const response = await appClient["external-account"].$get(
            { query: { provider: "panda" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual([
            {
              id: "pa-2",
              currency: "USD",
              ownerName: "John Doe",
              bankName: "Test Bank",
              addressValid: status === "active",
            },
          ]);
          expect(calls(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([
            ["DELETE /payment-routes/route-off", undefined],
            ["DELETE /payment-accounts/pa-1", undefined],
          ]);
          await expect(redis.get(finalizing("pa-2"))).resolves.toBeNull();
          await expect(redis.get(replaced("pa-1"))).resolves.toBeNull();
          await expect(redis.exists(retired("pa-1"))).resolves.toBe(0);
          expect(captureException).not.toHaveBeenCalled();
        },
      );

      it("hands a newer edit over to the replacement when a finish stopped after panda removed the original", async () => {
        await redis.set(finalizing("pa-2"), "pa-1");
        await redis.set(replaced("pa-1"), "pa-3");
        await redis.set(edits("pa-3"), "pa-1");
        onTestFinished(() =>
          redis.del(finalizing("pa-2"), replaced("pa-1"), edits("pa-3"), replaced("pa-2")).then(() => undefined),
        );
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": ["pa-2", "pa-3"].map((id) => ({ ...paymentAccount, id })),
          "GET /payment-routes": {
            paymentRoutes: ["pa-2", "pa-3"].map((id) => ({
              ...offramp,
              id: `route-${id}`,
              status: id === "pa-2" ? "active" : "pending",
              destination: { ...offramp.destination, address: { type: "paymentAccount", id } },
            })),
          },
        });

        const response = await appClient["external-account"].$get(
          { query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual([
          { id: "pa-2", currency: "USD", ownerName: "John Doe", bankName: "Test Bank", addressValid: true },
        ]);
        expect(calls(fetch).filter(([call]) => !call.startsWith("GET"))).toStrictEqual([]);
        await expect(redis.get(finalizing("pa-2"))).resolves.toBeNull();
        await expect(redis.get(replaced("pa-1"))).resolves.toBeNull();
        await expect(redis.get(edits("pa-3"))).resolves.toBe("pa-2");
        await expect(redis.get(replaced("pa-2"))).resolves.toBe("pa-3");
        expect(captureException).not.toHaveBeenCalled();
      });

      it("leaves out a retired payment account even with an active route", async () => {
        await redis.set(retired("pa-2"), "1");
        onTestFinished(() => redis.del(retired("pa-2")).then(() => undefined));
        api({
          "GET /payment-accounts": ["pa-1", "pa-2"].map((id) => ({ ...paymentAccount, id })),
          "GET /payment-routes": {
            paymentRoutes: [
              offramp,
              {
                ...offramp,
                id: "route-2",
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
              },
            ],
          },
        });

        const response = await appClient["external-account"].$get(
          { query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual([
          { id: "pa-1", currency: "USD", ownerName: "John Doe", bankName: "Test Bank", addressValid: true },
        ]);
      });

      it("leaves a retired edit in review out of the list without finishing it", async () => {
        await redis.set(edits("pa-2"), "pa-1");
        await redis.set(replaced("pa-1"), "pa-2");
        await redis.set(retired("pa-2"), "1");
        onTestFinished(() => redis.del(edits("pa-2"), replaced("pa-1"), retired("pa-2")).then(() => undefined));
        const fetch = api({
          "GET /payment-accounts": ["pa-1", "pa-2"].map((id) => ({ ...paymentAccount, id })),
          "GET /payment-routes": {
            paymentRoutes: [
              offramp,
              {
                ...offramp,
                id: "route-2",
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
              },
            ],
          },
        });

        const response = await appClient["external-account"].$get(
          { query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual([
          { id: "pa-1", currency: "USD", ownerName: "John Doe", bankName: "Test Bank", addressValid: true },
        ]);
        expect(calls(fetch).map(([call]) => call.split("?")[0])).toStrictEqual([
          "GET /payment-accounts",
          "GET /payment-routes",
        ]);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("leaves a deferred edit in review to its webhooks", async () => {
        await redis.set(edits("pa-2"), "pa-1");
        await redis.set(replaced("pa-1"), "pa-2");
        await redis.set(deferred("pa-2"), "1");
        onTestFinished(() => redis.del(edits("pa-2"), replaced("pa-1"), deferred("pa-2")).then(() => undefined));
        const fetch = api({
          "GET /payment-accounts": ["pa-1", "pa-2"].map((id) => ({ ...paymentAccount, id })),
          "GET /payment-routes": {
            paymentRoutes: [
              offramp,
              {
                ...offramp,
                id: "route-2",
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
              },
            ],
          },
        });

        const response = await appClient["external-account"].$get(
          { query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual([
          { id: "pa-1", currency: "USD", ownerName: "John Doe", bankName: "Test Bank", addressValid: true },
        ]);
        expect(calls(fetch).map(([call]) => call.split("?")[0])).toStrictEqual([
          "GET /payment-accounts",
          "GET /payment-routes",
        ]);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("lists a payment account by its home route, then by a route from another network", async () => {
        const other = { ...offramp.source, rail: "base" } as const;
        api({
          "GET /payment-accounts": ["pa-1", "pa-2", "pa-3"].map((id) => ({ ...paymentAccount, id })),
          "GET /payment-routes": {
            paymentRoutes: [
              { ...offramp, source: other, status: "frozen" },
              { ...offramp, id: "route-home", depositAddresses: undefined, createdAt: "2026-12-07T21:00:01.000Z" },
              {
                ...offramp,
                id: "route-2",
                source: other,
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
                depositAddresses: [{ type: "onchain", rail: "base", address: deposit }],
              },
            ],
          },
        });

        const response = await appClient["external-account"].$get(
          { query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual([
          { id: "pa-1", currency: "USD", ownerName: "John Doe", bankName: "Test Bank", addressValid: false },
          { id: "pa-2", currency: "USD", ownerName: "John Doe", bankName: "Test Bank", addressValid: true },
        ]);
      });

      it("lists the usd and mxn payment accounts", async () => {
        const fetch = api({
          "GET /payment-accounts": [
            paymentAccount,
            {
              id: "pa-2",
              nickname: "Acme",
              externalFiatAccount: {
                thirdParty: true,
                beneficiaryType: "business",
                beneficiaryBusinessName: "Acme",
                currency: "usd",
                rail: "wire",
              },
            },
            {
              ...paymentAccount,
              id: "pa-3",
              externalFiatAccount: { ...paymentAccount.externalFiatAccount, currency: "eur" },
            },
            {
              id: "pa-4",
              nickname: "Juan",
              externalFiatAccount: {
                thirdParty: true,
                beneficiaryType: "individual",
                beneficiaryFirstName: "Juan",
                currency: "mxn",
                rail: "mx_spei",
              },
            },
          ],
          "GET /payment-routes": {
            paymentRoutes: ["pa-1", "pa-2", "pa-3", "pa-4"].map((id) => ({
              ...offramp,
              id: `route-${id}`,
              destination: { ...offramp.destination, address: { type: "paymentAccount", id } },
            })),
          },
        });

        const response = await appClient["external-account"].$get(
          { query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual([
          { id: "pa-1", currency: "USD", ownerName: "John Doe", bankName: "Test Bank", addressValid: true },
          { id: "pa-2", currency: "USD", ownerName: "Acme", addressValid: true },
          { id: "pa-4", currency: "MXN", ownerName: "Juan", addressValid: true },
        ]);
        expect(calls(fetch).map(([call]) => call)).toStrictEqual([
          expect.stringMatching(/^GET \/payment-(accounts|routes)\?userId=rampPandaId&limit=100$/),
          expect.stringMatching(/^GET \/payment-(accounts|routes)\?userId=rampPandaId&limit=100$/),
        ]);
      });
    });

    describe("delete external account", () => {
      it("returns 400 when panda user not started", async () => {
        await setBridgeCredential({ pandaId: null });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
      });

      it("rejects an unsupported provider", async () => {
        const getBridgeCustomer = vi.spyOn(bridge, "getCustomer");
        const fetch = api({});

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "manteca" as "panda" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({
          code: "bad request",
          message: [expect.stringMatching(/^provider Invalid type/)],
        });
        expect(getBridgeCustomer).not.toHaveBeenCalled();
        expect(calls(fetch)).toStrictEqual([]);
      });

      it("deletes the payment account and its routes", async () => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /payment-accounts": [paymentAccount],
          "GET /payment-routes": {
            paymentRoutes: [
              onramp,
              { ...offramp, id: "route-deleted", status: "deleted" },
              {
                ...offramp,
                id: "route-other",
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
              },
              offramp,
            ],
          },
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(calls(fetch).slice(3)).toStrictEqual([
          ["DELETE /payment-routes/route-off", undefined],
          ["DELETE /payment-accounts/pa-1", undefined],
        ]);
      });

      it.each([
        ["its pending edit replacement", ["pa-1", "pa-2"], ["route-2"], ["pa-2"], edits],
        ["its replacement past the finish claim", ["pa-1", "pa-2"], ["route-2"], ["pa-2"], finalizing],
        ["a link to a replacement already gone", ["pa-1"], [], [], edits],
        ["the finish record of a replacement already gone", ["pa-1"], [], [], finalizing],
      ])("deletes the payment account with %s", async (_, accounts, routes, replacements, link) => {
        await redis.set(link("pa-2"), "pa-1");
        await redis.set(replaced("pa-1"), "pa-2");
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /payment-accounts": accounts.map((id) => ({ ...paymentAccount, id })),
          "GET /payment-routes": {
            paymentRoutes: [
              offramp,
              {
                ...offramp,
                id: "route-2",
                status: "pending",
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
              },
            ],
          },
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-routes/route-2": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-2": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(calls(fetch).slice(3)).toStrictEqual([
          ["DELETE /payment-routes/route-off", undefined],
          ...routes.map((id) => [`DELETE /payment-routes/${id}`, undefined]),
          ...replacements.map((id) => [`DELETE /payment-accounts/${id}`, undefined]),
          ["DELETE /payment-accounts/pa-1", undefined],
        ]);
        await expect(redis.get(edits("pa-2"))).resolves.toBeNull();
        await expect(redis.get(finalizing("pa-2"))).resolves.toBeNull();
        await expect(redis.get(replaced("pa-1"))).resolves.toBeNull();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("deletes a payment account whose route and account a concurrent delete already removed", async () => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [paymentAccount],
          "GET /payment-routes": { paymentRoutes: [offramp] },
          "DELETE /payment-routes/route-off": () => new Response("not found", { status: 404 }),
          "DELETE /payment-accounts/pa-1": () => new Response("not found", { status: 404 }),
        });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(calls(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([
          ["DELETE /payment-routes/route-off", undefined],
          ["DELETE /payment-accounts/pa-1", undefined],
        ]);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("keeps the payment account when panda fails to remove its route", async () => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [paymentAccount],
          "GET /payment-routes": { paymentRoutes: [offramp] },
          "DELETE /payment-routes/route-off": () => new Response("conflict", { status: 409 }),
        });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
        expect(calls(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([
          ["DELETE /payment-routes/route-off", undefined],
        ]);
      });

      it("deletes past a malformed deposit address while a withdrawal elsewhere is queued", async () => {
        const queued = await propose([ProposalType.Withdraw, parse(Address, padHex("0xbe1", { size: 20 }))]);
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /payment-accounts": [paymentAccount],
          "GET /payment-routes": {
            paymentRoutes: [
              {
                ...offramp,
                id: "route-malformed",
                depositAddresses: [{ type: "onchain", rail: "optimism", address: "0x1234" }],
              },
              offramp,
            ],
          },
          "DELETE /payment-routes/route-malformed": () => new Response(null, { status: 204 }),
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "panda" } },
          { headers: { "test-credential-id": queued } },
        );

        expect(response.status).toBe(200);
        expect(calls(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([
          ["DELETE /payment-routes/route-malformed", undefined],
          ["DELETE /payment-routes/route-off", undefined],
          ["DELETE /payment-accounts/pa-1", undefined],
        ]);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 400 while a redemption to the route is queued", async () => {
        const queued = await propose([ProposalType.Redeem, deposit]);
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /payment-accounts": [paymentAccount],
          "GET /payment-routes": {
            paymentRoutes: [
              { ...offramp, id: "route-pending", status: "pending", depositAddresses: undefined },
              offramp,
            ],
          },
        });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "panda" } },
          { headers: { "test-credential-id": queued } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "withdrawal in progress" });
        expect(calls(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([]);
      });

      it.each([
        ["pending", 400],
        ["completed", 200],
      ] as const)("answers %s payouts to the payment account with %i", async (state, status) => {
        const id = `pa-payout-${state}`;
        const payoutRoute = {
          ...offramp,
          destination: { ...offramp.destination, address: { type: "paymentAccount", id } },
        };
        await redis.hset(payouts(id), "transfer-1", state); // cspell:ignore hset
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /payment-accounts": [{ ...paymentAccount, id }],
          "GET /payment-routes": { paymentRoutes: [payoutRoute] },
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          [`DELETE /payment-accounts/${id}`]: () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id }, query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );
        await redis.del(payouts(id));

        expect(response.status).toBe(status);
        await expect(response.json()).resolves.toStrictEqual(
          status === 400 ? { code: "withdrawal in progress" } : { code: "ok" },
        );
        expect(calls(fetch).filter(([call]) => call.startsWith("DELETE"))).toHaveLength(status === 400 ? 0 : 2);
      });

      it("deletes when the recorded pending payout already ended at panda", async () => {
        await redis.hset(payouts("pa-1"), "transfer-1", "pending"); // cspell:ignore hset
        const fetch = api({
          "GET /issuing/transactions": [
            {
              id: "transfer-1",
              type: "transfer",
              transfer: { destination: { address: { type: "paymentAccount", id: "pa-1" } }, status: "settled" },
            },
          ],
          "GET /payment-accounts": [paymentAccount],
          "GET /payment-routes": { paymentRoutes: [offramp] },
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );
        await redis.del(payouts("pa-1"));

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(calls(fetch).filter(([call]) => call.startsWith("DELETE"))).toHaveLength(2);
      });

      it.each([
        ["processing", "pa-1", 400],
        ["pending_review", "pa-1", 400],
        ["settled", "pa-1", 200],
        ["processing", "pa-2", 200],
      ] as const)("answers a %s panda payout to %s with %i", async (state, id, status) => {
        const fetch = api({
          "GET /issuing/transactions": [
            {
              id: "transfer-1",
              type: "transfer",
              transfer: { destination: { address: { type: "paymentAccount", id } }, status: state },
            },
          ],
          "GET /payment-accounts": [paymentAccount],
          "GET /payment-routes": { paymentRoutes: [offramp] },
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(status);
        await expect(response.json()).resolves.toStrictEqual(
          status === 400 ? { code: "withdrawal in progress" } : { code: "ok" },
        );
        expect(calls(fetch).filter(([call]) => call.startsWith("DELETE"))).toHaveLength(status === 400 ? 0 : 2);
      });

      it("stops paging panda payouts when panda repeats the last page", async () => {
        const page = Array.from({ length: 100 }, (_, index) => ({
          id: `transfer-${index}`,
          type: "transfer",
          transfer: { destination: { address: { type: "paymentAccount", id: "pa-1" } }, status: "settled" },
        }));
        const fetch = api({
          "GET /issuing/transactions": () => Response.json(page),
          "GET /payment-accounts": [paymentAccount],
          "GET /payment-routes": { paymentRoutes: [offramp] },
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        expect(calls(fetch).filter(([call]) => call.startsWith("GET /issuing/transactions"))).toStrictEqual([
          ["GET /issuing/transactions?userId=rampPandaId&limit=100&type=transfer", undefined],
          ["GET /issuing/transactions?userId=rampPandaId&limit=100&cursor=transfer-99&type=transfer", undefined],
        ]);
      });

      it("reads every page of panda payouts before deleting", async () => {
        const settled = Array.from({ length: 100 }, (_, index) => ({
          id: `transfer-${index}`,
          type: "transfer",
          transfer: { destination: { address: { type: "paymentAccount", id: "pa-1" } }, status: "settled" },
        }));
        const pages = [
          settled,
          [
            settled[99],
            {
              id: "transfer-100",
              type: "transfer",
              transfer: { destination: { address: { type: "paymentAccount", id: "pa-1" } }, status: "processing" },
            },
          ],
        ];
        const fetch = api({
          "GET /issuing/transactions": () => Response.json(pages.shift()),
          "GET /payment-accounts": [paymentAccount],
          "GET /payment-routes": { paymentRoutes: [offramp] },
        });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "withdrawal in progress" });
        expect(calls(fetch).map(([call]) => call)).toContain(
          "GET /issuing/transactions?userId=rampPandaId&limit=100&cursor=transfer-99&type=transfer",
        );
      });

      it("answers ok without deleting when the payment account is already gone", async () => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /payment-accounts": [],
          "GET /payment-routes": { paymentRoutes: [offramp] },
        });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(calls(fetch).map(([call]) => call)).not.toContainEqual(expect.stringMatching(/^DELETE /));
      });

      it("rethrows unknown panda error", async () => {
        api({
          "GET /issuing/transactions": [],
          "GET /payment-accounts": [paymentAccount],
          "GET /payment-routes": { paymentRoutes: [] },
          "DELETE /payment-accounts/pa-1": () => new Response("unavailable", { status: 503 }),
        });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
      });
    });

    describe("update external account", () => {
      const saved = {
        ...paymentAccount,
        externalFiatAccount: {
          beneficiaryType: "individual",
          beneficiaryFirstName: "John",
          beneficiaryLastName: "Doe",
          currency: "usd",
          rail: "ach",
          thirdParty: false,
          beneficiaryAddress: {
            addressLine1: "123 Main St",
            city: "Anytown",
            region: "CA",
            postalCode: "94105",
            countryCode: "US",
          },
          bankName: "Test Bank",
          accountNumber: "1210002481111",
          routingNumber: "121000248",
          bankAccountType: "checking",
        },
      } as const;

      it("keeps the payment account when the edit changes nothing", async () => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /payment-routes": { paymentRoutes: [offramp] },
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved],
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "checking" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-1",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: true,
        });
        expect(calls(fetch).map(([call]) => call)).toStrictEqual([
          "GET /issuing/users/rampPandaId",
          expect.stringMatching(
            /^GET \/(payment-accounts|payment-routes|issuing\/transactions)\?userId=rampPandaId&limit=100/,
          ),
          expect.stringMatching(
            /^GET \/(payment-accounts|payment-routes|issuing\/transactions)\?userId=rampPandaId&limit=100/,
          ),
          expect.stringMatching(
            /^GET \/(payment-accounts|payment-routes|issuing\/transactions)\?userId=rampPandaId&limit=100/,
          ),
        ]);
      });

      it("creates the home route when the edit changes nothing and only another network has one", async () => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /payment-routes": {
            paymentRoutes: [{ ...offramp, id: "route-base", source: { currency: "usdc", rail: "base" } }],
          },
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved],
          "POST /payment-routes": offramp,
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "checking" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-1",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: true,
        });
        expect(calls(fetch).find(([call]) => call === "POST /payment-routes")?.[1]).toMatchObject({
          source: { currency: "usdc", rail: "optimism" },
          destination: { currency: "usd", rail: "ach", address: { type: "paymentAccount", id: "pa-1" } },
        });
      });

      it.each([
        ["pending", "route in review"],
        ["frozen", "route on hold"],
        ["deactivated", "route on hold"],
      ])("returns 400 when the edit changes nothing and the route is %s", async (status, code) => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /payment-routes": { paymentRoutes: [{ ...offramp, status }] },
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved],
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "checking" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code });
        expect(calls(fetch).map(([call]) => call)).toStrictEqual([
          "GET /issuing/users/rampPandaId",
          expect.stringMatching(
            /^GET \/(payment-accounts|payment-routes|issuing\/transactions)\?userId=rampPandaId&limit=100/,
          ),
          expect.stringMatching(
            /^GET \/(payment-accounts|payment-routes|issuing\/transactions)\?userId=rampPandaId&limit=100/,
          ),
          expect.stringMatching(
            /^GET \/(payment-accounts|payment-routes|issuing\/transactions)\?userId=rampPandaId&limit=100/,
          ),
        ]);
      });

      it("keeps the corrected payment account when panda refuses to remove the old one", async () => {
        onTestFinished(() => redis.del(retired("pa-1")).then(() => undefined));
        const correctedRoute = {
          ...offramp,
          id: "route-new",
          destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
        };
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved],
          "POST /payment-accounts": { ...saved, id: "pa-2" },
          "POST /payment-routes": correctedRoute,
          "GET /payment-routes": { paymentRoutes: [offramp, correctedRoute] },
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response("conflict", { status: 409 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-2",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: true,
        });
        expect(calls(fetch).map(([call]) => call)).toStrictEqual([
          "GET /issuing/users/rampPandaId",
          expect.stringMatching(
            /^GET \/(payment-accounts|payment-routes|issuing\/transactions)\?userId=rampPandaId&limit=100/,
          ),
          expect.stringMatching(
            /^GET \/(payment-accounts|payment-routes|issuing\/transactions)\?userId=rampPandaId&limit=100/,
          ),
          expect.stringMatching(
            /^GET \/(payment-accounts|payment-routes|issuing\/transactions)\?userId=rampPandaId&limit=100/,
          ),
          "POST /payment-accounts",
          "POST /payment-routes",
          "DELETE /payment-routes/route-off",
          "DELETE /payment-accounts/pa-1",
        ]);
        await expect(redis.get(edits("pa-2"))).resolves.toBeNull();
        await expect(redis.get(retired("pa-1"))).resolves.toBe("1");
        await expect(redis.ttl(retired("pa-1"))).resolves.toBe(-1);
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new ServiceError("Panda", 409, "conflict"), {
          level: "error",
        });

        const made = calls(fetch).length;
        const stale = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-routes": { paymentRoutes: [correctedRoute] },
          "GET /payment-accounts": [saved, { ...saved, id: "pa-2" }],
        });
        const quote = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD", direction: "offramp", externalAccountId: "pa-1" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(quote.status).toBe(400);
        await expect(quote.json()).resolves.toStrictEqual({ code: "external account not found" });
        expect(
          calls(stale)
            .slice(made)
            .map(([call]) => call),
        ).not.toContain("POST /payment-routes");
      });

      it("keeps the edit in review when panda refuses to remove one of the old routes", async () => {
        onTestFinished(() => redis.del(deferred("pa-2")).then(() => undefined));
        const correctedRoute = {
          ...offramp,
          id: "route-new",
          destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
        };
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved],
          "POST /payment-accounts": { ...saved, id: "pa-2" },
          "POST /payment-routes": correctedRoute,
          "GET /payment-routes": { paymentRoutes: [offramp, { ...offramp, id: "route-wire" }] },
          "DELETE /payment-routes/route-off": () => new Response("conflict", { status: 409 }),
          "DELETE /payment-routes/route-wire": () => new Response("not found", { status: 404 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-2",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: false,
          inReview: true,
        });
        expect(calls(fetch).map(([call]) => call)).not.toContain("DELETE /payment-accounts/pa-1");
        await expect(redis.get(edits("pa-2"))).resolves.toBe("pa-1");
        await expect(redis.get(replaced("pa-1"))).resolves.toBe("pa-2");
        await expect(redis.get(deferred("pa-2"))).resolves.toBe("1");
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new ServiceError("Panda", 409, "conflict"), {
          level: "error",
        });
      });

      it("treats an old route panda already removed as deleted", async () => {
        const correctedRoute = {
          ...offramp,
          id: "route-new",
          destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
        };
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved],
          "POST /payment-accounts": { ...saved, id: "pa-2" },
          "POST /payment-routes": correctedRoute,
          "GET /payment-routes": { paymentRoutes: [offramp, correctedRoute] },
          "DELETE /payment-routes/route-off": () => new Response("not found", { status: 404 }),
          "DELETE /payment-accounts/pa-1": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-2",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: true,
        });
        expect(calls(fetch).slice(-2)).toStrictEqual([
          ["DELETE /payment-routes/route-off", undefined],
          ["DELETE /payment-accounts/pa-1", undefined],
        ]);
      });

      it("rethrows unknown panda error", async () => {
        api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved],
          "GET /payment-routes": { paymentRoutes: [offramp] },
          "POST /payment-accounts": () => new Response("unavailable", { status: 503 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
      });

      it("keeps the replacement when another request removed the old payment account", async () => {
        const correctedRoute = {
          ...offramp,
          id: "route-new",
          destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
        };
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved],
          "POST /payment-accounts": { ...saved, id: "pa-2" },
          "POST /payment-routes": correctedRoute,
          "GET /payment-routes": { paymentRoutes: [offramp] },
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response("not found", { status: 404 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-2",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: true,
        });
        expect(calls(fetch).at(-1)).toStrictEqual(["DELETE /payment-accounts/pa-1", undefined]);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("keeps a reused payment account when another request removed the old one", async () => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [
            saved,
            { ...saved, id: "pa-2", externalFiatAccount: { ...saved.externalFiatAccount, bankAccountType: "savings" } },
          ],
          "GET /payment-routes": {
            paymentRoutes: [
              offramp,
              {
                ...offramp,
                id: "route-2",
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
              },
            ],
          },
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response("not found", { status: 404 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-2",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: true,
        });
        expect(calls(fetch).at(-1)).toStrictEqual(["DELETE /payment-accounts/pa-1", undefined]);
      });

      it("retires the old payment account when its removal is ambiguous", async () => {
        onTestFinished(() => redis.del(retired("pa-1")).then(() => undefined));
        const correctedRoute = {
          ...offramp,
          id: "route-new",
          destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
        };
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved],
          "POST /payment-accounts": { ...saved, id: "pa-2" },
          "POST /payment-routes": correctedRoute,
          "GET /payment-routes": { paymentRoutes: [offramp, correctedRoute] },
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response(null, { status: 500 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
        expect(calls(fetch).at(-1)).toStrictEqual(["DELETE /payment-accounts/pa-1", undefined]);
        await expect(redis.get(retired("pa-1"))).resolves.toBe("1");
        await expect(redis.get(edits("pa-2"))).resolves.toBeNull();
        await expect(redis.get(replaced("pa-1"))).resolves.toBeNull();
      });

      it("keeps both payment accounts while the reused replacement route is on hold", async () => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [
            saved,
            { ...saved, id: "pa-2", externalFiatAccount: { ...saved.externalFiatAccount, bankAccountType: "savings" } },
          ],
          "GET /payment-routes": {
            paymentRoutes: [
              offramp,
              {
                ...offramp,
                id: "route-2",
                status: "frozen",
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
              },
            ],
          },
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "route on hold" });
        expect(calls(fetch).filter(([call]) => !call.startsWith("GET"))).toStrictEqual([]);
      });

      it("creates the missing route of a reused payment account", async () => {
        const corrected = {
          ...saved,
          id: "pa-2",
          externalFiatAccount: { ...saved.externalFiatAccount, bankAccountType: "savings" },
        };
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved, corrected],
          "GET /payment-routes": { paymentRoutes: [offramp] },
          "POST /payment-routes": {
            ...offramp,
            id: "route-2",
            destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
          },
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-2",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: true,
        });
        expect(calls(fetch).slice(4)).toStrictEqual([
          [
            "POST /payment-routes",
            {
              userId: "rampPandaId",
              source: { currency: "usdc", rail: expect.any(String) as unknown },
              destination: { currency: "usd", rail: "ach", address: { type: "paymentAccount", id: "pa-2" } },
              refundAddress: account,
            },
          ],
          ["GET /payment-routes?userId=rampPandaId&limit=100", undefined],
          ["DELETE /payment-routes/route-off", undefined],
          ["DELETE /payment-accounts/pa-1", undefined],
        ]);
      });

      it("retries the old route removal while panda rate limits it", async () => {
        let limited = 0;
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved],
          "GET /payment-routes": { paymentRoutes: [offramp] },
          "POST /payment-accounts": { ...saved, id: "pa-2" },
          "POST /payment-routes": {
            ...offramp,
            id: "route-2",
            destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
          },
          "DELETE /payment-routes/route-off": () =>
            limited++ === 0
              ? Response.json({ error: "TooManyRequestsError", message: "slow down" }, { status: 429 })
              : new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-2",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: true,
        });
        expect(
          calls(fetch)
            .map(([call]) => call)
            .filter((call) => call.startsWith("DELETE")),
        ).toStrictEqual([
          "DELETE /payment-routes/route-off",
          "DELETE /payment-routes/route-off",
          "DELETE /payment-accounts/pa-1",
        ]);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("fails the edit while panda keeps rate limiting the old route removal", async () => {
        api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved],
          "GET /payment-routes": { paymentRoutes: [offramp] },
          "POST /payment-accounts": { ...saved, id: "pa-2" },
          "POST /payment-routes": {
            ...offramp,
            id: "route-2",
            destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
          },
          "DELETE /payment-routes/route-off": () =>
            Response.json({ error: "TooManyRequestsError", message: "slow down" }, { status: 429 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
        await expect(redis.get(edits("pa-2"))).resolves.toBeNull();
      });

      it("keeps a reused payment account when the old one can't be removed", async () => {
        onTestFinished(() => redis.del(retired("pa-1")).then(() => undefined));
        const corrected = {
          ...saved,
          id: "pa-2",
          externalFiatAccount: { ...saved.externalFiatAccount, bankAccountType: "savings" },
        };
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved, corrected],
          "GET /payment-routes": {
            paymentRoutes: [
              offramp,
              {
                ...offramp,
                id: "route-2",
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
              },
            ],
          },
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response(null, { status: 500 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
        expect(calls(fetch).at(-1)).toStrictEqual(["DELETE /payment-accounts/pa-1", undefined]);
        await expect(redis.get(retired("pa-1"))).resolves.toBe("1");
      });

      it("returns 400 while a withdrawal to the contact is queued", async () => {
        const queued = await propose([ProposalType.Withdraw, deposit]);
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved],
          "GET /payment-routes": { paymentRoutes: [offramp] },
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": queued } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "withdrawal in progress" });
        expect(calls(fetch)).toHaveLength(4);
      });

      it("returns 400 when the saved payment account can't be rebuilt", async () => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /payment-routes": { paymentRoutes: [offramp] },
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [
            { ...saved, externalFiatAccount: { ...saved.externalFiatAccount, accountNumber: "****1111" } },
          ],
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "external account not supported" });
        expect(calls(fetch).map(([call]) => call)).toStrictEqual([
          "GET /issuing/users/rampPandaId",
          expect.stringMatching(
            /^GET \/(payment-accounts|payment-routes|issuing\/transactions)\?userId=rampPandaId&limit=100/,
          ),
          expect.stringMatching(
            /^GET \/(payment-accounts|payment-routes|issuing\/transactions)\?userId=rampPandaId&limit=100/,
          ),
          expect.stringMatching(
            /^GET \/(payment-accounts|payment-routes|issuing\/transactions)\?userId=rampPandaId&limit=100/,
          ),
        ]);
      });

      it("replaces the payment account with the corrected details", async () => {
        const replacement = {
          ...offramp,
          id: "route-2",
          destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
        };
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved],
          "POST /payment-accounts": { ...saved, id: "pa-2" },
          "POST /payment-routes": replacement,
          "GET /payment-routes": { paymentRoutes: [offramp] },
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: {
              provider: "panda",
              currency: "USD",
              account: { checkingOrSavings: "savings", routingNumber: "021000021" },
              address: {
                streetLine1: "1 Broadway",
                city: "New York",
                state: "NY",
                postalCode: "10004",
                country: "USA",
              },
            },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-2",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: true,
        });
        const requests = calls(fetch).map(([call]) => call);
        expect(requests).toStrictEqual([
          "GET /issuing/users/rampPandaId",
          expect.stringMatching(
            /^GET \/(payment-accounts|payment-routes|issuing\/transactions)\?userId=rampPandaId&limit=100/,
          ),
          expect.stringMatching(
            /^GET \/(payment-accounts|payment-routes|issuing\/transactions)\?userId=rampPandaId&limit=100/,
          ),
          expect.stringMatching(
            /^GET \/(payment-accounts|payment-routes|issuing\/transactions)\?userId=rampPandaId&limit=100/,
          ),
          "POST /payment-accounts",
          "POST /payment-routes",
          "DELETE /payment-routes/route-off",
          "DELETE /payment-accounts/pa-1",
        ]);
        expect(calls(fetch)[4]?.[1]).toStrictEqual({
          type: "externalFiatAccount",
          userId: "rampPandaId",
          nickname: "John Doe",
          externalFiatAccount: {
            ...saved.externalFiatAccount,
            routingNumber: "021000021",
            bankAccountType: "savings",
            beneficiaryAddress: {
              addressLine1: "1 Broadway",
              city: "New York",
              region: "NY",
              postalCode: "10004",
              countryCode: "US",
            },
          },
        });
      });

      it("answers 500 when panda fails the relisting of a pending replacement with a message that reads pending route", async () => {
        let listed = false;
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved],
          "POST /payment-accounts": { ...saved, id: "pa-2" },
          "POST /payment-routes": {
            ...offramp,
            id: "route-2",
            status: "pending",
            destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
          },
          "GET /payment-routes": () => {
            if (listed) return Response.json({ message: "pending route" }, { status: 400 });
            listed = true;
            return Response.json({ paymentRoutes: [offramp] });
          },
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
        expect(calls(fetch).map(([call]) => call.split("?")[0])).toStrictEqual([
          "GET /issuing/users/rampPandaId",
          expect.stringMatching(/^GET \/(payment-accounts|payment-routes|issuing\/transactions)$/),
          expect.stringMatching(/^GET \/(payment-accounts|payment-routes|issuing\/transactions)$/),
          expect.stringMatching(/^GET \/(payment-accounts|payment-routes|issuing\/transactions)$/),
          "POST /payment-accounts",
          "POST /payment-routes",
          "GET /payment-routes",
        ]);
      });

      it("replaces the payment account when the edit removes the second address line", async () => {
        const unit = {
          ...saved,
          externalFiatAccount: {
            ...saved.externalFiatAccount,
            beneficiaryAddress: { ...saved.externalFiatAccount.beneficiaryAddress, addressLine2: "Apt 4" },
          },
        };
        const replacement = {
          ...offramp,
          id: "route-2",
          destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
        };
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [unit],
          "POST /payment-accounts": { ...saved, id: "pa-2" },
          "POST /payment-routes": replacement,
          "GET /payment-routes": { paymentRoutes: [offramp] },
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: {
              provider: "panda",
              currency: "USD",
              address: {
                streetLine1: "123 Main St",
                city: "Anytown",
                state: "CA",
                postalCode: "94105",
                country: "USA",
              },
            },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-2",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: true,
        });
        expect(calls(fetch)[4]?.[1]).toStrictEqual({
          type: "externalFiatAccount",
          userId: "rampPandaId",
          nickname: "John Doe",
          externalFiatAccount: saved.externalFiatAccount,
        });
      });

      it("keeps both payment accounts while panda reviews the replacement route", async () => {
        const pending = {
          ...offramp,
          id: "route-2",
          destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
          status: "pending",
        };
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved],
          "POST /payment-accounts": { ...saved, id: "pa-2" },
          "POST /payment-routes": pending,
          "GET /payment-routes": { paymentRoutes: [offramp, pending] },
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-2",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: false,
          inReview: true,
        });
        expect(
          calls(fetch)
            .slice(4)
            .map(([call]) => call),
        ).toStrictEqual([
          "POST /payment-accounts",
          "POST /payment-routes",
          "GET /payment-routes?userId=rampPandaId&limit=100",
        ]);
        await expect(redis.get(edits("pa-2"))).resolves.toBe("pa-1");
        await expect(redis.get(replaced("pa-1"))).resolves.toBe("pa-2");
        expect(captureException).not.toHaveBeenCalled();
      });

      it("finishes the edit when the replacement route turns active before the edit is recorded", async () => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved],
          "POST /payment-accounts": { ...saved, id: "pa-2" },
          "POST /payment-routes": {
            ...offramp,
            id: "route-2",
            destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
            status: "pending",
          },
          "GET /payment-routes": {
            paymentRoutes: [
              offramp,
              {
                ...offramp,
                id: "route-2",
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
              },
            ],
          },
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-2",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: true,
        });
        expect(
          calls(fetch)
            .slice(4)
            .map(([call]) => call),
        ).toStrictEqual([
          "POST /payment-accounts",
          "POST /payment-routes",
          "GET /payment-routes?userId=rampPandaId&limit=100",
          "DELETE /payment-routes/route-off",
          "DELETE /payment-accounts/pa-1",
        ]);
        await expect(redis.get(edits("pa-2"))).resolves.toBeNull();
        await expect(redis.get(replaced("pa-1"))).resolves.toBeNull();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("replaces the edit in review when the contact is edited again", async () => {
        await redis.set(edits("pa-2"), "pa-1");
        await redis.set(replaced("pa-1"), "pa-2");
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [
            saved,
            { ...saved, id: "pa-2", externalFiatAccount: { ...saved.externalFiatAccount, bankAccountType: "savings" } },
          ],
          "POST /payment-accounts": { ...saved, id: "pa-3" },
          "POST /payment-routes": {
            ...offramp,
            id: "route-3",
            destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-3" } },
            status: "pending",
          },
          "GET /payment-routes": {
            paymentRoutes: [
              offramp,
              {
                ...offramp,
                id: "route-2",
                status: "pending",
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
              },
              {
                ...offramp,
                id: "route-3",
                status: "pending",
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-3" } },
              },
            ],
          },
          "DELETE /payment-routes/route-2": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-2": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { routingNumber: "021000021" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-3",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: false,
          inReview: true,
        });
        expect(
          calls(fetch)
            .slice(4)
            .map(([call]) => call),
        ).toStrictEqual([
          "POST /payment-accounts",
          "POST /payment-routes",
          "GET /payment-routes?userId=rampPandaId&limit=100",
          "DELETE /payment-routes/route-2",
          "DELETE /payment-accounts/pa-2",
        ]);
        await expect(redis.get(edits("pa-2"))).resolves.toBeNull();
        await expect(redis.get(edits("pa-3"))).resolves.toBe("pa-1");
        await expect(redis.get(replaced("pa-1"))).resolves.toBe("pa-3");
        expect(captureException).not.toHaveBeenCalled();
      });

      it("drops the edit in review when a newer edit takes over at once", async () => {
        await redis.set(edits("pa-2"), "pa-1");
        await redis.set(replaced("pa-1"), "pa-2");
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [
            saved,
            { ...saved, id: "pa-2", externalFiatAccount: { ...saved.externalFiatAccount, bankAccountType: "savings" } },
          ],
          "POST /payment-accounts": { ...saved, id: "pa-3" },
          "POST /payment-routes": {
            ...offramp,
            id: "route-3",
            destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-3" } },
          },
          "GET /payment-routes": {
            paymentRoutes: [
              offramp,
              {
                ...offramp,
                id: "route-2",
                status: "pending",
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
              },
            ],
          },
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response(null, { status: 204 }),
          "DELETE /payment-routes/route-2": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-2": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { routingNumber: "021000021" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-3",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: true,
        });
        expect(
          calls(fetch)
            .slice(4)
            .map(([call]) => call),
        ).toStrictEqual([
          "POST /payment-accounts",
          "POST /payment-routes",
          "DELETE /payment-routes/route-off",
          "DELETE /payment-accounts/pa-1",
          "DELETE /payment-routes/route-2",
          "DELETE /payment-accounts/pa-2",
        ]);
        await expect(redis.get(edits("pa-2"))).resolves.toBeNull();
        await expect(redis.get(edits("pa-3"))).resolves.toBeNull();
        await expect(redis.get(replaced("pa-1"))).resolves.toBeNull();
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        ["answers the newer edit when panda fails to drop the edit in review", false],
        ["answers the newer edit when marking the dropped edit retired fails too", true],
      ] as const)("%s", async (_, marking) => {
        await redis.set(edits("pa-2"), "pa-1");
        await redis.set(replaced("pa-1"), "pa-2");
        onTestFinished(() => redis.del(retired("pa-2")).then(() => undefined));
        const set = redis.set.bind(redis);
        if (marking) {
          vi.spyOn(redis, "set").mockImplementation(((key: string, ...rest: unknown[]) =>
            key === retired("pa-2")
              ? Promise.reject(new Error("redis down"))
              : (set as (...arguments_: unknown[]) => unknown)(key, ...rest)) as never);
        }
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [
            saved,
            { ...saved, id: "pa-2", externalFiatAccount: { ...saved.externalFiatAccount, bankAccountType: "savings" } },
          ],
          "POST /payment-accounts": { ...saved, id: "pa-3" },
          "POST /payment-routes": {
            ...offramp,
            id: "route-3",
            destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-3" } },
          },
          "GET /payment-routes": {
            paymentRoutes: [
              offramp,
              {
                ...offramp,
                id: "route-2",
                status: "pending",
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
              },
            ],
          },
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response(null, { status: 204 }),
          "DELETE /payment-routes/route-2": () => new Response("unavailable", { status: 503 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { routingNumber: "021000021" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-3",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: true,
        });
        expect(
          calls(fetch)
            .slice(4)
            .map(([call]) => call),
        ).toStrictEqual([
          "POST /payment-accounts",
          "POST /payment-routes",
          "DELETE /payment-routes/route-off",
          "DELETE /payment-accounts/pa-1",
          "DELETE /payment-routes/route-2",
          "DELETE /payment-routes/route-2",
          "DELETE /payment-routes/route-2",
        ]);
        await expect(redis.get(edits("pa-2"))).resolves.toBe("pa-1");
        await expect(redis.get(edits("pa-3"))).resolves.toBeNull();
        await expect(redis.get(replaced("pa-1"))).resolves.toBeNull();
        await expect(redis.get(retired("pa-2"))).resolves.toBe(marking ? null : "1");
        expect(vi.mocked(captureException).mock.calls).toStrictEqual([
          [new ServiceError("Panda", 503, "unavailable"), { level: "error" }],
          ...(marking ? [[new Error("redis down"), { level: "error" }]] : []),
        ]);
      });

      it("keeps one replacement route while panda has not listed it yet", async () => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved],
          "POST /payment-accounts": { ...saved, id: "pa-2" },
          "POST /payment-routes": {
            ...offramp,
            id: "route-2",
            destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
            status: "pending",
          },
          "GET /payment-routes": { paymentRoutes: [offramp] },
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-2",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: false,
          inReview: true,
        });
        expect(
          calls(fetch)
            .slice(4)
            .map(([call]) => call),
        ).toStrictEqual([
          "POST /payment-accounts",
          "POST /payment-routes",
          "GET /payment-routes?userId=rampPandaId&limit=100",
        ]);
        await expect(redis.get(edits("pa-2"))).resolves.toBe("pa-1");
        await expect(redis.get(replaced("pa-1"))).resolves.toBe("pa-2");
        expect(captureException).not.toHaveBeenCalled();
      });

      it("drops the edit in review when the contact is saved unchanged", async () => {
        await redis.set(edits("pa-2"), "pa-1");
        await redis.set(replaced("pa-1"), "pa-2");
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [
            saved,
            { ...saved, id: "pa-2", externalFiatAccount: { ...saved.externalFiatAccount, bankAccountType: "savings" } },
          ],
          "GET /payment-routes": {
            paymentRoutes: [
              offramp,
              {
                ...offramp,
                id: "route-2",
                status: "pending",
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
              },
            ],
          },
          "DELETE /payment-routes/route-2": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-2": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "checking" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-1",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: true,
        });
        expect(
          calls(fetch)
            .slice(4)
            .map(([call]) => call),
        ).toStrictEqual(["DELETE /payment-routes/route-2", "DELETE /payment-accounts/pa-2"]);
        await expect(redis.get(edits("pa-2"))).resolves.toBeNull();
        await expect(redis.get(replaced("pa-1"))).resolves.toBeNull();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("answers the unchanged contact when panda fails to drop the edit in review", async () => {
        await redis.set(edits("pa-2"), "pa-1");
        await redis.set(replaced("pa-1"), "pa-2");
        onTestFinished(() => redis.del(edits("pa-2"), retired("pa-2")).then(() => undefined));
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [
            saved,
            { ...saved, id: "pa-2", externalFiatAccount: { ...saved.externalFiatAccount, bankAccountType: "savings" } },
          ],
          "GET /payment-routes": {
            paymentRoutes: [
              offramp,
              {
                ...offramp,
                id: "route-2",
                status: "pending",
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
              },
            ],
          },
          "DELETE /payment-routes/route-2": () => new Response("unavailable", { status: 503 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "checking" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-1",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: true,
        });
        expect(calls(fetch).map(([call]) => call)).not.toContain("DELETE /payment-accounts/pa-2");
        await expect(redis.get(replaced("pa-1"))).resolves.toBeNull();
        await expect(redis.get(retired("pa-2"))).resolves.toBe("1");
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new ServiceError("Panda", 503, "unavailable"), {
          level: "error",
        });
      });

      it("links a dropped edit again when the contact saves it again after panda failed to drop it", async () => {
        await redis.set(edits("pa-2"), "pa-1");
        await redis.set(replaced("pa-1"), "pa-2");
        onTestFinished(() => redis.del(edits("pa-2"), replaced("pa-1"), retired("pa-2")).then(() => undefined));
        const savings = { ...saved.externalFiatAccount, bankAccountType: "savings" };
        const review = {
          ...offramp,
          id: "route-2",
          status: "pending",
          destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
        };
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved, { ...saved, id: "pa-2", externalFiatAccount: savings }],
          "GET /payment-routes": { paymentRoutes: [offramp, review] },
          "DELETE /payment-routes/route-2": () => new Response("unavailable", { status: 503 }),
        });
        const dropped = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "checking" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );
        const again = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(dropped.status).toBe(200);
        expect(again.status).toBe(200);
        await expect(again.json()).resolves.toStrictEqual({
          id: "pa-2",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: false,
          inReview: true,
        });
        expect(new Set(calls(fetch).flatMap(([call]) => (call.startsWith("DELETE") ? [call] : [])))).toStrictEqual(
          new Set(["DELETE /payment-routes/route-2"]),
        );
        expect(calls(fetch).filter(([call]) => call.startsWith("POST"))).toStrictEqual([]);
        await expect(redis.get(edits("pa-2"))).resolves.toBe("pa-1");
        await expect(redis.get(replaced("pa-1"))).resolves.toBe("pa-2");
        await expect(redis.get(retired("pa-2"))).resolves.toBeNull();
      });

      it("keeps the replacement when an unchanged save of the original overlaps a finish past its claim", async () => {
        await redis.set(edits("pa-2"), "pa-1");
        await redis.set(replaced("pa-1"), "pa-2");
        onTestFinished(() => redis.del(edits("pa-2"), finalizing("pa-2"), replaced("pa-1")).then(() => undefined));
        const approved = {
          ...offramp,
          id: "route-2",
          destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
        };
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved, { ...saved, id: "pa-2" }],
          "GET /payment-routes": async () => {
            if (await redis.exists(edits("pa-2"))) await redis.rename(edits("pa-2"), finalizing("pa-2"));
            return Response.json({ paymentRoutes: [offramp, approved] });
          },
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "checking" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        expect(calls(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([]);
        await expect(redis.get(finalizing("pa-2"))).resolves.toBe("pa-1");
        await expect(redis.get(edits("pa-2"))).resolves.toBeNull();
        await expect(redis.exists(retired("pa-2"))).resolves.toBe(0);
      });

      it("leaves a finish record alone when the customer does not list its replacement", async () => {
        await redis.set(finalizing("pa-9"), "pa-1");
        await redis.set(replaced("pa-1"), "pa-9");
        await redis.set(edits("pa-10"), "pa-1");
        onTestFinished(() =>
          redis.del(finalizing("pa-9"), replaced("pa-1"), edits("pa-10"), replaced("pa-9")).then(() => undefined),
        );
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [{ ...paymentAccount, id: "pa-5" }],
          "GET /payment-routes": { paymentRoutes: [] },
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "checking" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "external account not found" });
        expect(calls(fetch).filter(([call]) => !call.startsWith("GET"))).toStrictEqual([]);
        await expect(redis.get(finalizing("pa-9"))).resolves.toBe("pa-1");
        await expect(redis.get(replaced("pa-1"))).resolves.toBe("pa-9");
        await expect(redis.get(edits("pa-10"))).resolves.toBe("pa-1");
        await expect(redis.get(replaced("pa-9"))).resolves.toBeNull();
      });

      it("goes on with an edit of the original when panda no longer lists the replacement it finishes", async () => {
        await redis.set(finalizing("pa-2"), "pa-1");
        await redis.set(replaced("pa-1"), "pa-2");
        onTestFinished(() => redis.del(edits("pa-2"), finalizing("pa-2"), replaced("pa-1")).then(() => undefined));
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved],
          "GET /payment-routes": { paymentRoutes: [offramp] },
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "checking" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({ id: "pa-1" });
        expect(calls(fetch).filter(([call]) => !call.startsWith("GET"))).toStrictEqual([]);
        await expect(redis.get(finalizing("pa-2"))).resolves.toBeNull();
        await expect(redis.get(replaced("pa-1"))).resolves.toBeNull();
        await expect(redis.get(edits("pa-2"))).resolves.toBeNull();
      });

      it.each([
        ["answers not found once it finishes", "idle", 400, { code: "external account not found" }],
        ["answers a withdrawal in progress while a payout holds it", "paying", 400, { code: "withdrawal in progress" }],
        ["goes on with the edit once panda refuses the cleanup", "refused", 200, { id: "pa-1" }],
        [
          "answers not found once it finishes past a frozen replacement route",
          "frozen",
          400,
          { code: "external account not found" },
        ],
        [
          "answers not found once it finishes when panda refuses to delete the original",
          "kept",
          400,
          { code: "external account not found" },
        ],
      ] as const)(
        "resumes a finish past its claim before an edit of the original %s",
        async (_, state, status, body) => {
          await redis.set(finalizing("pa-2"), "pa-1");
          await redis.set(replaced("pa-1"), "pa-2");
          if (state === "paying") await redis.hset(payouts("pa-1"), "transfer-1", "pending");
          onTestFinished(() =>
            redis
              .del(
                edits("pa-2"),
                finalizing("pa-2"),
                replaced("pa-1"),
                payouts("pa-1"),
                deferred("pa-2"),
                retired("pa-2"),
                retired("pa-1"),
              )
              .then(() => undefined),
          );
          let removed = false;
          const approved = {
            ...offramp,
            id: "route-2",
            status: state === "frozen" ? "frozen" : "active",
            destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
          };
          const fetch = api({
            "GET /issuing/transactions": [],
            "GET /issuing/users/rampPandaId": pandaUser,
            "GET /payment-accounts": () =>
              Response.json(removed ? [{ ...saved, id: "pa-2" }] : [saved, { ...saved, id: "pa-2" }]),
            "GET /payment-routes": () => Response.json({ paymentRoutes: removed ? [approved] : [offramp, approved] }),
            "DELETE /payment-routes/route-off": () =>
              state === "refused" ? new Response("conflict", { status: 409 }) : new Response(null, { status: 204 }),
            "DELETE /payment-routes/route-2": () => new Response(null, { status: 204 }),
            "DELETE /payment-accounts/pa-1": () => {
              if (state === "kept") return new Response("conflict", { status: 409 });
              removed = true;
              return new Response(null, { status: 204 });
            },
            "DELETE /payment-accounts/pa-2": () => new Response(null, { status: 204 }),
          });

          const response = await appClient["external-account"][":id"].$patch(
            {
              param: { id: "pa-1" },
              json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "checking" } },
            },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(status);
          await expect(response.json()).resolves.toMatchObject(body);
          expect(calls(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual(
            {
              idle: [
                ["DELETE /payment-routes/route-off", undefined],
                ["DELETE /payment-accounts/pa-1", undefined],
              ],
              frozen: [
                ["DELETE /payment-routes/route-off", undefined],
                ["DELETE /payment-accounts/pa-1", undefined],
              ],
              kept: [
                ["DELETE /payment-routes/route-off", undefined],
                ["DELETE /payment-accounts/pa-1", undefined],
              ],
              paying: [],
              refused: [
                ["DELETE /payment-routes/route-off", undefined],
                ["DELETE /payment-routes/route-2", undefined],
                ["DELETE /payment-accounts/pa-2", undefined],
              ],
            }[state],
          );
          await expect(redis.get(finalizing("pa-2"))).resolves.toBe(state === "paying" ? "pa-1" : null);
          await expect(redis.get(edits("pa-2"))).resolves.toBeNull();
          await expect(redis.get(replaced("pa-1"))).resolves.toBe(state === "paying" ? "pa-2" : null);
          await expect(redis.exists(retired("pa-1"))).resolves.toBe(state === "kept" ? 1 : 0);
        },
      );

      it("keeps a retired payment account retired until the edit that saves it again links it", async () => {
        await redis.set(retired("pa-2"), "1");
        onTestFinished(() => redis.del(edits("pa-2"), replaced("pa-1"), retired("pa-2")).then(() => undefined));
        const savings = { ...saved.externalFiatAccount, bankAccountType: "savings" };
        const review = {
          ...offramp,
          id: "route-2",
          status: "pending",
          destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
        };
        let available = false;
        api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved, { ...saved, id: "pa-2", externalFiatAccount: savings }],
          "GET /payment-routes": () => Response.json({ paymentRoutes: available ? [offramp, review] : [offramp] }),
          "POST /payment-routes": () => {
            if (!available) return new Response("internal", { status: 500 });
            return Response.json(review);
          },
        });
        const edit = [
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        ] as const;

        const failed = await appClient["external-account"][":id"].$patch(...edit);
        const mark = await redis.get(retired("pa-2"));
        const link = await redis.get(edits("pa-2"));
        available = true;
        const again = await appClient["external-account"][":id"].$patch(...edit);

        expect(failed.status).toBe(500);
        expect(mark).toBe("1");
        expect(link).toBeNull();
        expect(again.status).toBe(200);
        await expect(again.json()).resolves.toStrictEqual({
          id: "pa-2",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: false,
          inReview: true,
        });
        await expect(redis.get(edits("pa-2"))).resolves.toBe("pa-1");
        await expect(redis.get(replaced("pa-1"))).resolves.toBe("pa-2");
        await expect(redis.get(retired("pa-2"))).resolves.toBeNull();
      });

      it("answers not found for an edit of a retired payment account with a payout in flight", async () => {
        await redis.set(retired("pa-1"), "1");
        await redis.hset(payouts("pa-1"), "transfer-1", "pending");
        onTestFinished(() => redis.del(retired("pa-1"), payouts("pa-1")).then(() => undefined));
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved],
          "GET /payment-routes": { paymentRoutes: [offramp] },
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "checking" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "external account not found" });
        expect(calls(fetch).map(([call]) => call.split("?")[0])).toStrictEqual(["GET /issuing/users/rampPandaId"]);
      });

      it("keeps the contact when panda refuses to drop the edit in review", async () => {
        await redis.set(edits("pa-2"), "pa-1");
        await redis.set(replaced("pa-1"), "pa-2");
        onTestFinished(() => redis.del(edits("pa-2"), retired("pa-2")).then(() => undefined));
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [
            saved,
            { ...saved, id: "pa-2", externalFiatAccount: { ...saved.externalFiatAccount, bankAccountType: "savings" } },
          ],
          "GET /payment-routes": {
            paymentRoutes: [
              offramp,
              {
                ...offramp,
                id: "route-2",
                status: "pending",
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
              },
            ],
          },
          "DELETE /payment-routes/route-2": () =>
            Response.json({ error: "BadRequestError", message: "route in use" }, { status: 400 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "checking" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-1",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: true,
        });
        expect(
          calls(fetch)
            .slice(4)
            .map(([call]) => call),
        ).toStrictEqual(["DELETE /payment-routes/route-2"]);
        await expect(redis.get(edits("pa-2"))).resolves.toBe("pa-1");
        await expect(redis.get(replaced("pa-1"))).resolves.toBeNull();
        await expect(redis.get(retired("pa-2"))).resolves.toBe("1");
        expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 400 }), {
          level: "error",
        });
      });

      it("keeps a newer edit when the contact is saved unchanged meanwhile", async () => {
        await redis.set(edits("pa-2"), "pa-1");
        await redis.set(replaced("pa-1"), "pa-2");
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [
            saved,
            { ...saved, id: "pa-2", externalFiatAccount: { ...saved.externalFiatAccount, bankAccountType: "savings" } },
          ],
          "GET /payment-routes": {
            paymentRoutes: [
              offramp,
              {
                ...offramp,
                id: "route-2",
                status: "pending",
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
              },
            ],
          },
          "DELETE /payment-routes/route-2": async () => {
            await redis.set(edits("pa-3"), "pa-1");
            await redis.set(replaced("pa-1"), "pa-3");
            return new Response(null, { status: 204 });
          },
          "DELETE /payment-accounts/pa-2": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "checking" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        expect(
          calls(fetch)
            .slice(4)
            .map(([call]) => call),
        ).toStrictEqual(["DELETE /payment-routes/route-2", "DELETE /payment-accounts/pa-2"]);
        await expect(redis.get(edits("pa-2"))).resolves.toBeNull();
        await expect(redis.get(edits("pa-3"))).resolves.toBe("pa-1");
        await expect(redis.get(replaced("pa-1"))).resolves.toBe("pa-3");
        expect(captureException).not.toHaveBeenCalled();
      });

      it("applies a newer partial edit over the edit in review", async () => {
        await redis.set(edits("pa-2"), "pa-1");
        await redis.set(replaced("pa-1"), "pa-2");
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [
            saved,
            {
              ...saved,
              id: "pa-2",
              externalFiatAccount: { ...saved.externalFiatAccount, routingNumber: "021000021" },
            },
          ],
          "POST /payment-accounts": {
            ...saved,
            id: "pa-3",
            externalFiatAccount: {
              ...saved.externalFiatAccount,
              routingNumber: "021000021",
              bankAccountType: "savings",
            },
          },
          "POST /payment-routes": {
            ...offramp,
            id: "route-3",
            destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-3" } },
            status: "pending",
          },
          "GET /payment-routes": {
            paymentRoutes: [
              offramp,
              {
                ...offramp,
                id: "route-2",
                status: "pending",
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
              },
            ],
          },
          "DELETE /payment-routes/route-2": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-2": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-3",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: false,
          inReview: true,
        });
        expect(calls(fetch).find(([call]) => call === "POST /payment-accounts")?.[1]).toMatchObject({
          externalFiatAccount: { routingNumber: "021000021", bankAccountType: "savings" },
        });
        await expect(redis.get(replaced("pa-1"))).resolves.toBe("pa-3");
        await expect(redis.get(edits("pa-2"))).resolves.toBeNull();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("keeps the edit in review when it is submitted again", async () => {
        await redis.set(edits("pa-2"), "pa-1");
        await redis.set(replaced("pa-1"), "pa-2");
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [
            saved,
            {
              ...saved,
              id: "pa-2",
              externalFiatAccount: { ...saved.externalFiatAccount, routingNumber: "021000021" },
            },
          ],
          "GET /payment-routes": {
            paymentRoutes: [
              offramp,
              {
                ...offramp,
                id: "route-2",
                status: "pending",
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
              },
            ],
          },
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { routingNumber: "021000021" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-2",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: false,
          inReview: true,
        });
        expect(calls(fetch).slice(4)).toStrictEqual([["GET /payment-routes?userId=rampPandaId&limit=100", undefined]]);
        await expect(redis.get(replaced("pa-1"))).resolves.toBe("pa-2");
        expect(captureException).not.toHaveBeenCalled();
      });

      it("keeps a replacement that another request already finished", async () => {
        await redis.set(replaced("pa-1"), "pa-2");
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved, { ...saved, id: "pa-2" }],
          "GET /payment-routes": { paymentRoutes: [offramp] },
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "checking" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        expect(calls(fetch).slice(4)).toStrictEqual([]);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("links a replacement left without a route by a failed edit", async () => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [
            saved,
            { ...saved, id: "pa-2", externalFiatAccount: { ...saved.externalFiatAccount, bankAccountType: "savings" } },
          ],
          "POST /payment-routes": {
            ...offramp,
            id: "route-2",
            destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
            status: "pending",
          },
          "GET /payment-routes": { paymentRoutes: [offramp] },
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-2",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: false,
          inReview: true,
        });
        expect(calls(fetch).filter(([call]) => call === "POST /payment-routes")).toHaveLength(1);
        await expect(redis.get(edits("pa-2"))).resolves.toBe("pa-1");
        await expect(redis.get(replaced("pa-1"))).resolves.toBe("pa-2");
        expect(captureException).not.toHaveBeenCalled();
      });

      it("keeps the edit in review when a newer edit fails", async () => {
        await redis.set(edits("pa-2"), "pa-1");
        await redis.set(replaced("pa-1"), "pa-2");
        const savings = {
          ...saved,
          id: "pa-2",
          externalFiatAccount: { ...saved.externalFiatAccount, bankAccountType: "savings" },
        };
        const replacement = {
          ...offramp,
          id: "route-2",
          destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
        };
        const failed = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [
            saved,
            savings,
            { ...saved, id: "pa-3", externalFiatAccount: { ...saved.externalFiatAccount, routingNumber: "021000021" } },
          ],
          "GET /payment-routes": { paymentRoutes: [offramp, { ...replacement, status: "pending" }] },
          "POST /payment-routes": () => Response.json({ message: "unavailable" }, { status: 503 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { routingNumber: "021000021" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
        expect(calls(failed).map(([call]) => call)).not.toContainEqual(expect.stringMatching(/^DELETE /));
        await expect(redis.get(edits("pa-2"))).resolves.toBe("pa-1");
        await expect(redis.get(replaced("pa-1"))).resolves.toBe("pa-2");

        failed.mockRestore();
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved, savings],
          "GET /payment-routes": { paymentRoutes: [offramp, replacement] },
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response(null, { status: 204 }),
        });

        const finished = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(finished.status).toBe(200);
        await expect(finished.json()).resolves.toStrictEqual({
          id: "pa-2",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: true,
        });
        expect(
          calls(fetch)
            .map(([call]) => call)
            .filter((call) => call.startsWith("DELETE ")),
        ).toStrictEqual(["DELETE /payment-routes/route-off", "DELETE /payment-accounts/pa-1"]);
        await expect(redis.get(edits("pa-2"))).resolves.toBeNull();
        await expect(redis.get(replaced("pa-1"))).resolves.toBeNull();
      });

      it("fails the edit when panda refuses the route of a reused replacement", async () => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [
            saved,
            { ...saved, id: "pa-2", externalFiatAccount: { ...saved.externalFiatAccount, bankAccountType: "savings" } },
          ],
          "GET /payment-routes": { paymentRoutes: [offramp] },
          "POST /payment-routes": () => Response.json({ message: "unavailable" }, { status: 503 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
        expect(calls(fetch).map(([call]) => call)).not.toContainEqual(expect.stringMatching(/^DELETE /));
        await expect(redis.get(edits("pa-2"))).resolves.toBeNull();
      });

      it("finishes the edit once the replacement route is active", async () => {
        await redis.set(edits("pa-2"), "pa-1");
        await redis.set(replaced("pa-1"), "pa-2");
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [
            saved,
            { ...saved, id: "pa-2", externalFiatAccount: { ...saved.externalFiatAccount, bankAccountType: "savings" } },
          ],
          "GET /payment-routes": {
            paymentRoutes: [
              offramp,
              {
                ...offramp,
                id: "route-2",
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
              },
            ],
          },
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-2",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: true,
        });
        expect(calls(fetch).map(([call]) => call)).toContainEqual("DELETE /payment-accounts/pa-1");
        await expect(redis.get(edits("pa-2"))).resolves.toBeNull();
        await expect(redis.get(replaced("pa-1"))).resolves.toBeNull();
      });

      it.each([
        ["no deposit address", []],
        ["an invalid deposit address", [{ type: "onchain", rail: "optimism", address: "0xinvalid" }]],
      ] as const)("keeps the old payment account when the active replacement route has %s", async (_, deposits) => {
        const held = {
          ...offramp,
          id: "route-2",
          destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
          depositAddresses: deposits,
        };
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved],
          "POST /payment-accounts": { ...saved, id: "pa-2" },
          "POST /payment-routes": held,
          "GET /payment-routes": { paymentRoutes: [offramp, held] },
          "DELETE /payment-routes/route-2": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-2": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "route on hold" });
        expect(
          calls(fetch)
            .slice(4)
            .map(([call]) => call),
        ).toStrictEqual([
          "POST /payment-accounts",
          "POST /payment-routes",
          "GET /payment-routes?userId=rampPandaId&limit=100",
        ]);
        await expect(redis.get(edits("pa-2"))).resolves.toBe("pa-1");
      });

      it("reuses a saved payment account that already has the corrected details", async () => {
        const savings = {
          ...saved,
          id: "pa-2",
          externalFiatAccount: { ...saved.externalFiatAccount, bankAccountType: "savings" },
        } as const;
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved, savings],
          "GET /payment-routes": {
            paymentRoutes: [
              offramp,
              {
                ...offramp,
                id: "route-2",
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
              },
            ],
          },
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          id: "pa-2",
          currency: "USD",
          ownerName: "John Doe",
          bankName: "Test Bank",
          addressValid: true,
        });
        expect(calls(fetch).map(([call]) => call)).not.toContain("POST /payment-accounts");
        expect(calls(fetch).at(-1)?.[0]).toBe("DELETE /payment-accounts/pa-1");
      });

      it.each([
        ["its route is in review", "pending", () => new Response(null, { status: 204 })],
        ["panda refuses to remove the old route", "active", () => new Response("conflict", { status: 409 })],
      ] as const)("keeps a reused saved payment account listed when %s", async (_, status, deleteOld) => {
        const savings = {
          ...saved,
          id: "pa-2",
          externalFiatAccount: { ...saved.externalFiatAccount, bankAccountType: "savings" },
        } as const;
        api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved, savings],
          "GET /payment-routes": {
            paymentRoutes: [
              offramp,
              {
                ...offramp,
                id: "route-2",
                status,
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
              },
            ],
          },
          "DELETE /payment-routes/route-off": deleteOld,
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "route in review" });
        await expect(redis.get(edits("pa-2"))).resolves.toBeNull();
        await expect(redis.get(replaced("pa-1"))).resolves.toBeNull();
      });

      it("returns 400 when the payment account is missing", async () => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /payment-routes": { paymentRoutes: [offramp] },
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [],
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "external account not found" });
        expect(calls(fetch)).toHaveLength(4);
      });

      it("returns 400 for a mxn payment account", async () => {
        api({
          "GET /issuing/transactions": [],
          "GET /payment-routes": { paymentRoutes: [offramp] },
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [
            {
              ...paymentAccount,
              externalFiatAccount: {
                thirdParty: false,
                beneficiaryType: "individual",
                beneficiaryFirstName: "John",
                beneficiaryLastName: "Doe",
                clabeNumber: "032180000118359719",
                currency: "mxn",
                rail: "mx_spei",
              },
            },
          ],
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "external account currency mismatch" });
      });

      it("returns 400 for an unsupported country", async () => {
        const fetch = api({});

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: {
              provider: "panda",
              currency: "USD",
              address: { streetLine1: "1 Main", city: "Nowhere", state: "XX", postalCode: "1", country: "ZZZ" },
            },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({
          code: "bad request",
          message: expect.arrayContaining(["address/country 3-letter iso 3166-1 code"]) as unknown,
        });
        expect(captureNodeException).toHaveBeenCalledExactlyOnceWith(new Error("bad request"), {
          fingerprint: ["{{ default }}", "bad request"],
          contexts: { validation: expect.objectContaining({ success: false }) as unknown },
        });
        expect(fetch).not.toHaveBeenCalled();
      });

      it("returns 400 for a routing number panda rejects", async () => {
        api({
          "GET /issuing/transactions": [],
          "GET /payment-routes": { paymentRoutes: [offramp] },
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved],
          "POST /payment-accounts": () =>
            Response.json({ error: "BadRequestError", message: "Invalid routing number" }, { status: 400 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { routingNumber: "000000000" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "invalid routing number" });
      });

      it("returns 400 when panda user not approved", async () => {
        const fetch = api({ "GET /issuing/users/rampPandaId": { ...pandaUser, applicationStatus: "pending" } });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not approved" });
        expect(calls(fetch)).toHaveLength(1);
      });

      it("returns 400 when panda user not started", async () => {
        await setBridgeCredential({ pandaId: null });
        const fetch = api({});

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
        expect(calls(fetch)).toHaveLength(0);
      });

      it("returns 400 without an address or account change", async () => {
        const response = await appClient["external-account"][":id"].$patch(
          { param: { id: "pa-1" }, json: { provider: "panda", currency: "USD", account: {} } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({
          code: "bad request",
          message: ["address or account is required"],
        });
        expect(captureNodeException).toHaveBeenCalledExactlyOnceWith(new Error("bad request"), {
          fingerprint: ["{{ default }}", "bad request"],
          contexts: { validation: expect.objectContaining({ success: false }) as unknown },
        });
      });
    });

    describe("business", () => {
      const company = { id: "company-1", applicationStatus: "approved", externalId: "ramp-bridge" } as const;
      const companyAccount = deriveAddress(factory, { x: padHex(privateKeyToAddress(padHex("0xbee"))), y: zeroHash });
      const companyAddress = {
        line1: "1 Main St",
        city: "Springfield",
        region: "IL",
        postalCode: "62701",
        countryCode: "US",
      };

      beforeEach(async () => {
        await setBridgeCredential({ bridgeId: null, pandaId: "companyUserId", salt: business });
      });

      it("reads the company from the base program", async () => {
        const fetch = api({
          "GET /issuing/applications/company/external/ramp-bridge": company,
          "GET /payment-accounts": [],
          "GET /payment-routes": { paymentRoutes: [] },
        });

        const response = await appClient["external-account"].$get(
          { query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual([]);
        expect(
          fetch.mock.calls.map(([request]) => new URL(request instanceof Request ? request.url : request).hostname),
        ).toStrictEqual(["base.panda.test", "base.panda.test", "base.panda.test"]);
      });

      it("returns panda for an approved company", async () => {
        const fetch = api({
          "GET /issuing/applications/company/external/ramp-bridge": company,
          "GET /issuing/companies/company-1": { address: companyAddress, externalId: "ramp-bridge", name: "Acme LLC" },
        });
        vi.spyOn(bridge, "getProvider").mockResolvedValue({
          onramp: { currencies: ["USD", "EUR"] },
          offramp: { currencies: ["USD", "EUR"] },
          status: "ACTIVE",
          futureRequirement: undefined,
        });

        const response = await appClient.index.$get(
          { query: { panda: "true" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          manteca: { provider: "manteca", onramp: { currencies: [] }, status: "NOT_AVAILABLE" },
          bridge: {
            provider: "bridge",
            onramp: { currencies: ["EUR"] },
            offramp: { currencies: ["EUR"] },
            status: "ACTIVE",
          },
          panda: {
            provider: "panda",
            onramp: { currencies: ["USD", "MXN", "BRL"] },
            offramp: { currencies: ["USD", "MXN"] },
            status: "ACTIVE",
            holder: { beneficiaryType: "business", name: "Acme LLC" },
          },
        });
        expect(calls(fetch)).toStrictEqual([
          ["GET /issuing/applications/company/external/ramp-bridge", undefined],
          ["GET /issuing/companies/company-1", undefined],
        ]);
      });

      it("returns panda without the holder when the company read fails", async () => {
        api({
          "GET /issuing/applications/company/external/ramp-bridge": company,
          "GET /issuing/companies/company-1": () =>
            Response.json({ error: "ForbiddenError", message: "forbidden" }, { status: 403 }),
        });
        vi.spyOn(bridge, "getProvider").mockResolvedValue({
          onramp: { currencies: ["USD", "EUR"] },
          offramp: { currencies: ["USD", "EUR"] },
          status: "ACTIVE",
          futureRequirement: undefined,
        });

        const response = await appClient.index.$get(
          { query: { panda: "true" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({
          bridge: { onramp: { currencies: ["EUR"] }, offramp: { currencies: ["EUR"] } },
          panda: {
            provider: "panda",
            onramp: { currencies: ["USD", "MXN", "BRL"] },
            offramp: { currencies: ["USD", "MXN"] },
            status: "ACTIVE",
          },
        });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 403 }), {
          level: "error",
        });
      });

      it("returns 400 when the company application is missing", async () => {
        api({});

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not started" });
      });

      it("returns 400 when the company is not approved", async () => {
        api({ "GET /issuing/applications/company/external/ramp-bridge": { ...company, applicationStatus: "pending" } });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not approved" });
      });

      it("creates the onramp route for the company", async () => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/applications/company/external/ramp-bridge": company,
          "GET /exchange-rates": { exchangeRate: "1" },
          "GET /payment-routes": { paymentRoutes: [] },
          "POST /payment-routes": onramp,
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(200);
        expect(calls(fetch).slice(2)).toStrictEqual([
          ["GET /payment-routes?companyId=company-1&limit=100", undefined],
          [
            "POST /payment-routes",
            {
              companyId: "company-1",
              source: { currency: "usd", rail: "ach" },
              destination: {
                currency: "usdc",
                rail: "optimism",
                address: { type: "onchain", address: companyAccount },
              },
            },
          ],
          ["GET /payment-routes?companyId=company-1&limit=100", undefined],
        ]);
      });

      it("creates the payment account and offramp route for the company", async () => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/applications/company/external/ramp-bridge": company,
          "GET /payment-accounts": [],
          "POST /payment-accounts": paymentAccount,
          "POST /payment-routes": offramp,
        });

        const response = await appClient["external-account"].$post(
          { json: { ...input, accountOwnerType: "business", businessName: "acme cafe llc", ownAccount: true } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(200);
        expect(calls(fetch).slice(1)).toStrictEqual([
          ["GET /payment-accounts?companyId=company-1&limit=100", undefined],
          [
            "POST /payment-accounts",
            {
              companyId: "company-1",
              type: "externalFiatAccount",
              nickname: "acme cafe llc",
              externalFiatAccount: {
                beneficiaryType: "business",
                beneficiaryBusinessName: "acme cafe llc",
                currency: "usd",
                rail: "ach",
                thirdParty: false,
                beneficiaryAddress: {
                  addressLine1: "123 Main St",
                  city: "Anytown",
                  region: "CA",
                  postalCode: "94105",
                  countryCode: "US",
                },
                bankName: "Test Bank",
                accountNumber: "1210002481111",
                routingNumber: "121000248",
                bankAccountType: "checking",
              },
            },
          ],
          [
            "POST /payment-routes",
            {
              companyId: "company-1",
              source: { currency: "usdc", rail: "optimism" },
              destination: { currency: "usd", rail: "ach", address: { type: "paymentAccount", id: "pa-1" } },
              refundAddress: companyAccount,
            },
          ],
        ]);
      });

      it("declares a company bank account not marked as own as a third party", async () => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/applications/company/external/ramp-bridge": company,
          "GET /payment-accounts": [],
          "POST /payment-accounts": paymentAccount,
          "POST /payment-routes": offramp,
        });

        const response = await appClient["external-account"].$post(
          { json: input },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(200);
        expect(calls(fetch)[2]).toStrictEqual([
          "POST /payment-accounts",
          {
            companyId: "company-1",
            type: "externalFiatAccount",
            nickname: "John Doe",
            externalFiatAccount: {
              beneficiaryType: "individual",
              beneficiaryFirstName: "John",
              beneficiaryLastName: "Doe",
              currency: "usd",
              rail: "ach",
              thirdParty: true,
              beneficiaryAddress: {
                addressLine1: "123 Main St",
                city: "Anytown",
                region: "CA",
                postalCode: "94105",
                countryCode: "US",
              },
              bankName: "Test Bank",
              accountNumber: "1210002481111",
              routingNumber: "121000248",
              bankAccountType: "checking",
            },
          },
        ]);
      });

      it("lists the company payment accounts past the first page", async () => {
        const pages = [
          Array.from({ length: 100 }, (_, index) => ({ ...paymentAccount, id: `pa-${index + 2}` })),
          [paymentAccount],
        ];
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/applications/company/external/ramp-bridge": company,
          "GET /payment-accounts": () => Response.json(pages.shift()),
          "GET /payment-routes": {
            paymentRoutes: pages.flat().map(({ id }) => ({
              ...offramp,
              id: `route-${id}`,
              destination: { ...offramp.destination, address: { type: "paymentAccount" as const, id } },
            })),
          },
        });

        const response = await appClient["external-account"].$get(
          { query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toHaveLength(101);
        expect(calls(fetch).filter(([call]) => call.startsWith("GET /payment-accounts"))).toStrictEqual([
          ["GET /payment-accounts?companyId=company-1&limit=100", undefined],
          ["GET /payment-accounts?companyId=company-1&limit=100&cursor=pa-101", undefined],
        ]);
      });

      it("lists each company payment account once when panda repeats the last page", async () => {
        const page = Array.from({ length: 100 }, (_, index) => ({ ...paymentAccount, id: `pa-${index + 2}` }));
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/applications/company/external/ramp-bridge": company,
          "GET /payment-accounts": () => Response.json(page),
          "GET /payment-routes": {
            paymentRoutes: page.map(({ id }) => ({
              ...offramp,
              id: `route-${id}`,
              destination: { ...offramp.destination, address: { type: "paymentAccount" as const, id } },
            })),
          },
        });

        const response = await appClient["external-account"].$get(
          { query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual(
          page.map(({ id }) => ({
            id,
            currency: "USD",
            ownerName: "John Doe",
            bankName: "Test Bank",
            addressValid: true,
          })),
        );
        expect(calls(fetch).filter(([call]) => call.startsWith("GET /payment-accounts"))).toStrictEqual([
          ["GET /payment-accounts?companyId=company-1&limit=100", undefined],
          ["GET /payment-accounts?companyId=company-1&limit=100&cursor=pa-101", undefined],
        ]);
      });

      it("lists the company payment accounts", async () => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/applications/company/external/ramp-bridge": company,
          "GET /payment-accounts": [paymentAccount],
          "GET /payment-routes": { paymentRoutes: [offramp] },
        });

        const response = await appClient["external-account"].$get(
          { query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual([
          { id: "pa-1", currency: "USD", ownerName: "John Doe", bankName: "Test Bank", addressValid: true },
        ]);
        expect(calls(fetch)).toContainEqual(["GET /payment-accounts?companyId=company-1&limit=100", undefined]);
      });

      it("deletes the company payment account", async () => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/applications/company/external/ramp-bridge": company,
          "GET /payment-accounts": [paymentAccount],
          "GET /payment-routes": { paymentRoutes: [offramp] },
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(200);
        expect(calls(fetch).slice(1, 3)).toStrictEqual([
          ["GET /payment-accounts?companyId=company-1&limit=100", undefined],
          ["GET /payment-routes?companyId=company-1&limit=100", undefined],
        ]);
      });
    });
  });
});

const pandaUser = {
  id: "rampPandaId",
  applicationStatus: "approved",
  applicationReason: "",
  email: "user@example.com",
  firstName: "First",
  lastName: "Last",
  isActive: true,
} as const;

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

function setBridgeCredential(values?: { bridgeId?: null | string; pandaId?: null | string; salt?: string }) {
  return database
    .update(credentials)
    .set(values ?? { ...bridgeCredential, pandaId: "bridgePandaId" })
    .where(eq(credentials.id, "ramp-bridge"));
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

function api(routes: Record<string, (() => Promise<Response> | Response) | object>) {
  const rpc = globalThis.fetch;
  return vi.spyOn(globalThis, "fetch").mockImplementation((request, init) => {
    const { hostname, pathname } = new URL(request instanceof Request ? request.url : request);
    if (hostname === "localhost" || hostname === "127.0.0.1") return rpc(request, init);
    const handler = routes[`${init?.method ?? "GET"} ${pathname}`];
    if (!handler) return Promise.resolve(new Response("Not Found", { status: 404 }));
    return Promise.resolve(typeof handler === "function" ? handler() : Response.json(handler));
  });
}

function calls(fetch: ReturnType<typeof api>) {
  return fetch.mock.calls.flatMap(([request, init]) => {
    const url = new URL(request instanceof Request ? request.url : request);
    if (url.hostname === "localhost" || url.hostname === "127.0.0.1") return [];
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    return [[`${init?.method ?? "GET"} ${url.pathname}${url.search}`, body] as const];
  });
}

async function propose(...proposals: [ProposalType.Redeem | ProposalType.Withdraw, Address][]) {
  const owner = createWalletClient({ chain, transport: http(), account: privateKeyToAccount(generatePrivateKey()) });
  const account = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.account.address), y: zeroHash });
  await Promise.all([
    anvilClient.setBalance({ address: owner.account.address, value: 10n ** 24n }),
    database.insert(credentials).values({
      id: account,
      publicKey: new Uint8Array(hexToBytes(owner.account.address)),
      account,
      factory: exaAccountFactoryAddress,
      pandaId: "rampPandaId",
    }),
  ]);
  await anvilClient.waitForTransactionReceipt({
    hash: await owner.writeContract({
      address: exaAccountFactoryAddress,
      abi: exaAccountFactoryAbi,
      functionName: "createAccount",
      args: [0n, [{ x: hexToBigInt(owner.account.address), y: 0n }]],
    }),
  });
  const { status } = await anvilClient.waitForTransactionReceipt({
    hash: await owner.writeContract({
      address: account,
      abi: upgradeableModularAccountAbi,
      functionName: "executeBatch",
      gas: 6_666_666n,
      args: [
        proposals.map(([proposalType, receiver]) => ({
          target: account,
          value: 0n,
          data: encodeFunctionData({
            abi: exaPluginAbi,
            functionName: "propose",
            args: [marketUSDCAddress, 1_000_000n, proposalType, encodeAbiParameters([{ type: "address" }], [receiver])],
          }),
        })),
      ],
    }),
  });
  expect(status).toBe("success");
  return account;
}
