// cspell:ignore SEPA, SPEI, GABCDEFGHIJ
import "../mocks/auth";
import "../mocks/bridge";
import "../mocks/manteca";
import "../mocks/persona";
import * as sardine from "../mocks/sardine";
import * as segment from "../mocks/segment";
import "../mocks/sentry";

import {
  captureEvent,
  captureException,
  getActiveSpan,
  getClient,
  getIsolationScope,
  logger,
  spanToJSON,
  startSpan,
  type Span,
} from "@sentry/core";
import { captureException as captureNodeException } from "@sentry/node";
import { and, eq, like, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { testClient } from "hono/testing";
import { Redis } from "ioredis";
import { env } from "node:process";
import { v5 } from "uuid";
import { nonEmpty, parse, pipe, string, ValiError } from "valibot";
import {
  createTestClient,
  createWalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  erc20Abi,
  hexToBigInt,
  hexToBytes,
  http,
  InvalidParamsRpcError,
  isAddressEqual,
  padHex,
  parseEventLogs,
  publicActions,
  zeroAddress,
  zeroHash,
  type Chain,
} from "viem";
import { entryPoint06Abi, entryPoint06Address, getUserOperationHash } from "viem/account-abstraction";
import { generatePrivateKey, privateKeyToAccount, privateKeyToAddress } from "viem/accounts";
import { moonbeamDev } from "viem/chains";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import deriveAddress from "@exactly/common/deriveAddress";
import chain, {
  chains,
  exaAccountFactoryAbi,
  exaAccountFactoryAddress,
  exaPluginAbi,
  marketAbi,
  marketUSDCAddress,
  upgradeableModularAccountAbi,
  usdcAddress,
} from "@exactly/common/generated/chain";
import ProposalType from "@exactly/common/ProposalType";
import { business } from "@exactly/common/tenants";
import { Address, type Hex } from "@exactly/common/validation";

import route from "../../api/ramp";
import database, { credentials, transactions } from "../../database";
import authenticate from "../../middleware/auth";
import createPanda from "../../utils/panda";
import createPersona, {
  ADDRESS_TEMPLATE,
  MANTECA_TEMPLATE_EXTRA_FIELDS,
  MANTECA_TEMPLATE_WITH_ID_CLASS,
  PANDA_TEMPLATE,
  PAY_TEMPLATE,
} from "../../utils/persona";
import publicClient, { clients } from "../../utils/publicClient";
import createBridge, * as Bridge from "../../utils/ramps/bridge";
import createManteca, { encodeOfframpNonceKey } from "../../utils/ramps/manteca";
import redis from "../../utils/redis";
import createSardine, { session } from "../../utils/sardine";
import createSegment from "../../utils/segment";
import ServiceError from "../../utils/ServiceError";
import prepareUserOp from "../../utils/userOp";
import wallet from "../../utils/wallet";
import createRamp from "../../workers/ramp/queue";
import anvilClient from "../anvilClient";

import type * as UserOpModule from "../../utils/userOp";

vi.mock("@sentry/core", { spy: true });
const buildUserOp = vi.hoisted(() => vi.fn<ReturnType<typeof prepareUserOp>>());
vi.mock("../../utils/userOp", async (importOriginal) => ({
  ...(await importOriginal<typeof UserOpModule>()),
  default: vi.fn<typeof prepareUserOp>((_, __, first) => {
    const settled = Promise.allSettled([first]);
    return async (paying) => {
      await settled;
      return buildUserOp(paying);
    };
  }),
}));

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

const panda = createPanda({
  key: parse(pipe(string(), nonEmpty()), env.PANDA_API_KEY),
  url: parse(pipe(string(), nonEmpty()), env.PANDA_API_URL),
});
const pay = createRamp(redis);
const app = route({
  auth: authenticate(""),
  bridge,
  database,
  manteca,
  panda,
  persona,
  pay,
  redis,
  sardine: createSardine(
    parse(pipe(string(), nonEmpty()), env.SARDINE_API_KEY),
    parse(pipe(string(), nonEmpty()), env.SARDINE_API_URL),
  ),
  segment: createSegment("segment"),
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
        offramp: { currencies: ["ARS"] },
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
        offramp: { currencies: ["ARS"] },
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

    it("names the directions on and off with include", async () => {
      vi.spyOn(manteca, "getProvider").mockResolvedValue({
        onramp: { currencies: ["ARS", "USD"] },
        offramp: { currencies: ["ARS"] },
        status: "ACTIVE",
      });
      vi.spyOn(bridge, "getProvider").mockResolvedValue({
        onramp: { currencies: ["USD"] },
        offramp: { currencies: ["USD", { currency: "USDT", network: "TRON" }] },
        status: "ACTIVE",
        futureRequirement: undefined,
        kycLink: "https://bridge.test/kyc",
        kycCurrencies: { onramp: ["EUR"], offramp: ["MXN"] },
        reviewCurrencies: { onramp: ["GBP"], offramp: ["BRL"] },
      });

      const response = await appClient.index.$get(
        { query: { include: ["bridge-on", "bridge-off", "manteca-on", "manteca-off"] } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        manteca: {
          provider: "manteca",
          on: { currencies: ["ARS", "USD"] },
          off: { currencies: ["ARS"] },
          status: "ACTIVE",
        },
        bridge: {
          provider: "bridge",
          on: { currencies: ["USD"] },
          off: { currencies: ["USD", { currency: "USDT", network: "TRON" }] },
          status: "ACTIVE",
          kycLink: "https://bridge.test/kyc",
          kycCurrencies: { on: ["EUR"], off: ["MXN"] },
          reviewCurrencies: { on: ["GBP"], off: ["BRL"] },
        },
      });
    });

    it("limits the response to include", async () => {
      const mantecaSpy = vi.spyOn(manteca, "getProvider").mockResolvedValue({
        onramp: { currencies: ["ARS"] },
        offramp: { currencies: ["ARS"] },
        status: "ACTIVE",
      });
      const bridgeSpy = vi.spyOn(bridge, "getProvider");

      const response = await appClient.index.$get(
        { query: { include: "manteca-off" } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        manteca: { provider: "manteca", off: { currencies: ["ARS"] }, status: "ACTIVE" },
      });
      expect(mantecaSpy).toHaveBeenCalledExactlyOnceWith(account, undefined); // eslint-disable-line unicorn/no-useless-undefined
      expect(bridgeSpy).not.toHaveBeenCalled();
    });

    it("limits the manteca response to include on", async () => {
      vi.spyOn(manteca, "getProvider").mockResolvedValue({
        onramp: { currencies: ["ARS"] },
        offramp: { currencies: ["ARS"] },
        status: "ACTIVE",
      });

      const response = await appClient.index.$get(
        { query: { include: "manteca-on" } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        manteca: { provider: "manteca", on: { currencies: ["ARS"] }, status: "ACTIVE" },
      });
    });

    it("limits the bridge currencies to include", async () => {
      const mantecaSpy = vi.spyOn(manteca, "getProvider");
      vi.spyOn(bridge, "getProvider").mockResolvedValue({
        onramp: { currencies: ["USD"] },
        offramp: { currencies: ["USD"] },
        status: "ACTIVE",
        futureRequirement: { url: "https://bridge.test/requirement", date: "2027-01-01" },
        kycLink: "https://bridge.test/kyc",
        kycCurrencies: { onramp: ["EUR"], offramp: ["MXN"] },
      });

      const response = await appClient.index.$get(
        { query: { include: ["bridge-off"] } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        bridge: {
          provider: "bridge",
          off: { currencies: ["USD"] },
          status: "ACTIVE",
          kycLink: "https://bridge.test/kyc",
          kycCurrencies: { off: ["MXN"] },
          futureRequirement: { url: "https://bridge.test/requirement", date: "2027-01-01" },
        },
      });
      expect(mantecaSpy).not.toHaveBeenCalled();
    });

    it("limits the bridge currencies to include on", async () => {
      vi.spyOn(bridge, "getProvider").mockResolvedValue({
        onramp: { currencies: ["USD"] },
        offramp: { currencies: ["USD"] },
        status: "ACTIVE",
        futureRequirement: undefined,
        kycLink: "https://bridge.test/kyc",
        kycCurrencies: { onramp: ["EUR"], offramp: ["MXN"] },
        reviewCurrencies: { onramp: ["BRL"], offramp: ["GBP"] },
      });

      const response = await appClient.index.$get(
        { query: { include: ["bridge-on"] } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        bridge: {
          provider: "bridge",
          on: { currencies: ["USD"] },
          status: "ACTIVE",
          kycLink: "https://bridge.test/kyc",
          kycCurrencies: { on: ["EUR"] },
          reviewCurrencies: { on: ["BRL"] },
        },
      });
    });

    it("keeps the bridge agreement link with include", async () => {
      vi.spyOn(bridge, "getProvider").mockResolvedValue({
        onramp: { currencies: [] },
        offramp: { currencies: [] },
        status: "NOT_STARTED",
        tosLink: "https://bridge.test/agreement?session=one",
      });

      const response = await appClient.index.$get(
        { query: { include: ["bridge-on", "bridge-off"] } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        bridge: {
          provider: "bridge",
          on: { currencies: [] },
          off: { currencies: [] },
          status: "NOT_STARTED",
          tosLink: "https://bridge.test/agreement?session=one",
        },
      });
    });

    it("returns 400 for an unknown include", async () => {
      const mantecaSpy = vi.spyOn(manteca, "getProvider");
      const bridgeSpy = vi.spyOn(bridge, "getProvider");

      const response = await appClient.index.$get(
        { query: { include: "manteca-pay" as "manteca-on" } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "bad request" });
      expect(mantecaSpy).not.toHaveBeenCalled();
      expect(bridgeSpy).not.toHaveBeenCalled();
    });

    it("returns panda provider info with include", async () => {
      vi.spyOn(manteca, "getProvider").mockResolvedValue({
        onramp: { currencies: ["ARS", "USD"] },
        offramp: { currencies: ["ARS"] },
        status: "NOT_STARTED",
      });
      vi.spyOn(bridge, "getProvider").mockResolvedValue({
        onramp: { currencies: [] },
        offramp: { currencies: [] },
        status: "NOT_AVAILABLE",
      });
      const getUser = vi.spyOn(panda, "getUser").mockResolvedValue(pandaUser);

      const response = await appClient.index.$get(
        { query: { include: ["manteca-on", "manteca-off", "bridge-on", "bridge-off", "panda-on", "panda-off"] } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(200);
      const json = await response.json();
      expect(json).toStrictEqual({
        manteca: {
          provider: "manteca",
          on: { currencies: ["ARS", "USD"] },
          off: { currencies: ["ARS"] },
          status: "NOT_STARTED",
        },
        bridge: {
          provider: "bridge",
          on: { currencies: [] },
          off: { currencies: [] },
          status: "NOT_AVAILABLE",
        },
        panda: {
          provider: "panda",
          on: { currencies: ["USD", "MXN"] },
          off: { currencies: ["USD", "MXN"] },
          status: "ACTIVE",
          holder: { beneficiaryType: "individual", name: "First Last" },
        },
      });
      expect(getUser).toHaveBeenCalledExactlyOnceWith("rampPandaId");
    });

    it("skips bridge account reads without bridge sides", async () => {
      vi.spyOn(manteca, "getProvider").mockResolvedValue({
        onramp: { currencies: [] },
        offramp: { currencies: [] },
        status: "NOT_AVAILABLE",
      });
      vi.spyOn(panda, "getUser").mockResolvedValue(pandaUser);
      const getVirtualAccounts = vi.spyOn(bridge, "getVirtualAccounts");
      const listExternalAccounts = vi.spyOn(bridge, "listExternalAccounts");

      const response = await appClient.index.$get(
        { query: { include: ["panda-on", "panda-off"] } },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        panda: {
          provider: "panda",
          on: { currencies: ["USD", "MXN"] },
          off: { currencies: ["USD", "MXN"] },
          status: "ACTIVE",
          holder: { beneficiaryType: "individual", name: "First Last" },
        },
      });
      expect(getVirtualAccounts).not.toHaveBeenCalled();
      expect(listExternalAccounts).not.toHaveBeenCalled();
    });

    it("lists bridge currencies that panda also covers", async () => {
      vi.spyOn(manteca, "getProvider").mockResolvedValue({
        onramp: { currencies: [] },
        offramp: { currencies: [] },
        status: "NOT_AVAILABLE",
      });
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
        { query: { include: ["manteca-on", "manteca-off", "bridge-on", "bridge-off", "panda-on", "panda-off"] } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        manteca: {
          provider: "manteca",
          on: { currencies: [] },
          off: { currencies: [] },
          status: "NOT_AVAILABLE",
        },
        bridge: {
          provider: "bridge",
          on: { currencies: [usdc, "USD", "EUR", "MXN", "BRL"] },
          off: { currencies: [usdc, "USD", "EUR", "MXN", "BRL"] },
          status: "ACTIVE",
        },
        panda: {
          provider: "panda",
          on: { currencies: ["USD", "MXN"] },
          off: { currencies: ["USD", "MXN"] },
          status: "ACTIVE",
          holder: { beneficiaryType: "individual", name: "First Last" },
        },
      });
      expect(getVirtualAccounts).not.toHaveBeenCalled();
    });

    it("lists bridge verification currencies that panda also covers", async () => {
      vi.spyOn(manteca, "getProvider").mockResolvedValue({
        onramp: { currencies: [] },
        offramp: { currencies: [] },
        status: "NOT_AVAILABLE",
      });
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
        { query: { include: ["manteca-on", "manteca-off", "bridge-on", "bridge-off", "panda-on", "panda-off"] } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        manteca: {
          provider: "manteca",
          on: { currencies: [] },
          off: { currencies: [] },
          status: "NOT_AVAILABLE",
        },
        bridge: {
          provider: "bridge",
          on: { currencies: [] },
          off: { currencies: [] },
          status: "ACTIVE",
          kycLink: "https://bridge.test/kyc",
          kycCurrencies: { on: ["BRL", "EUR"], off: ["MXN"] },
          reviewCurrencies: { on: ["USD"], off: [] },
        },
        panda: {
          provider: "panda",
          on: { currencies: ["USD", "MXN"] },
          off: { currencies: ["USD", "MXN"] },
          status: "ACTIVE",
          holder: { beneficiaryType: "individual", name: "First Last" },
        },
      });
    });

    it("skips bridge account reads without a panda customer", async () => {
      await setBridgeCredential({ pandaId: null });
      vi.spyOn(manteca, "getProvider").mockResolvedValue({
        onramp: { currencies: [] },
        offramp: { currencies: [] },
        status: "NOT_AVAILABLE",
      });
      vi.spyOn(bridge, "getProvider").mockResolvedValue({
        onramp: { currencies: ["USD", "EUR"] },
        offramp: { currencies: ["USD", "EUR"] },
        status: "ACTIVE",
        futureRequirement: undefined,
      });
      const getVirtualAccounts = vi.spyOn(bridge, "getVirtualAccounts");
      const listExternalAccounts = vi.spyOn(bridge, "listExternalAccounts");

      const response = await appClient.index.$get(
        { query: { include: ["manteca-on", "manteca-off", "bridge-on", "bridge-off", "panda-on", "panda-off"] } },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        bridge: { on: { currencies: ["USD", "EUR"] }, off: { currencies: ["USD", "EUR"] } },
        panda: { status: "NOT_AVAILABLE" },
      });
      expect(getVirtualAccounts).not.toHaveBeenCalled();
      expect(listExternalAccounts).not.toHaveBeenCalled();
    });

    it.each([
      ["marks existing bridge accounts in currencies that panda covers", "optimism", ["USD"]],
      ["leaves out a bridge virtual account that settles on another network", "base", []],
    ] as const)("%s", async (_, paymentRail, replacedOnramp) => {
      const settlementRail = vi.spyOn(Bridge, "settlementRail").mockReturnValue("optimism");
      vi.spyOn(manteca, "getProvider").mockResolvedValue({
        onramp: { currencies: [] },
        offramp: { currencies: [] },
        status: "NOT_AVAILABLE",
      });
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
        { query: { include: ["manteca-on", "manteca-off", "bridge-on", "bridge-off", "panda-on", "panda-off"] } },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        manteca: {
          provider: "manteca",
          on: { currencies: [] },
          off: { currencies: [] },
          status: "NOT_AVAILABLE",
        },
        bridge: {
          provider: "bridge",
          on: { currencies: ["USD", "EUR", "MXN", "BRL"] },
          off: { currencies: ["USD", "EUR", "MXN", "BRL"] },
          status: "ACTIVE",
          replacedCurrencies: { on: replacedOnramp, off: ["MXN"] },
        },
        panda: {
          provider: "panda",
          on: { currencies: ["USD", "MXN"] },
          off: { currencies: ["USD", "MXN"] },
          status: "ACTIVE",
          holder: { beneficiaryType: "individual", name: "First Last" },
        },
      });
      expect(getVirtualAccounts).toHaveBeenCalledExactlyOnceWith(bridgeCustomer.id);
      expect(listExternalAccounts).toHaveBeenCalledExactlyOnceWith(bridgeCustomer.id);
      expect(settlementRail).toHaveBeenCalledWith(chain.id);
    });

    it.each([
      [10, "optimism"],
      [11_155_420, "optimism"],
      [8453, "base"],
      [84_532, "base"],
      [chain.id, undefined],
    ] as const)("settles bridge accounts of network %i on the %s rail", (chainId, rail) => {
      expect(Bridge.settlementRail(chainId)).toBe(rail);
    });

    it.each([
      [
        "reads only bridge virtual accounts for onramp sides",
        ["bridge-on", "bridge-off", "panda-on"],
        {
          on: { currencies: ["USD", "EUR", "MXN", "BRL"] },
          off: { currencies: ["USD", "EUR", "MXN", "BRL"] },
          replacedCurrencies: { on: ["USD"], off: [] },
        },
        { on: { currencies: ["USD", "MXN"] } },
        true,
      ],
      [
        "reads only bridge external accounts for offramp sides",
        ["bridge-on", "bridge-off", "panda-off"],
        {
          on: { currencies: ["USD", "EUR", "MXN", "BRL"] },
          off: { currencies: ["USD", "EUR", "MXN", "BRL"] },
          replacedCurrencies: { on: [], off: ["MXN"] },
        },
        { off: { currencies: ["USD", "MXN"] } },
        false,
      ],
    ] as const)("%s", async (_, include, bridgeSides, pandaSides, onramp) => {
      vi.spyOn(Bridge, "settlementRail").mockReturnValue("optimism");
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
          destination: { address: account, payment_rail: "optimism" },
        },
      ]);
      const listExternalAccounts = vi
        .spyOn(bridge, "listExternalAccounts")
        .mockResolvedValue([
          { addressValid: true, bankName: "bank", currency: "MXN", id: "mxn-account", ownerName: "name" },
        ]);

      const response = await appClient.index.$get(
        { query: { include: [...include] } },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        bridge: { provider: "bridge", ...bridgeSides, status: "ACTIVE" },
        panda: {
          provider: "panda",
          ...pandaSides,
          status: "ACTIVE",
          holder: { beneficiaryType: "individual", name: "First Last" },
        },
      });
      expect(getVirtualAccounts).toHaveBeenCalledTimes(onramp ? 1 : 0);
      expect(listExternalAccounts).toHaveBeenCalledTimes(onramp ? 0 : 1);
    });

    it.each(["ACTIVE", "NOT_STARTED", "ONBOARDING"] as const)(
      "lists each provider as it answers when manteca status is %s",
      async (status) => {
        vi.spyOn(manteca, "getProvider").mockResolvedValue({
          onramp: { currencies: ["BRL"] },
          offramp: { currencies: [] },
          status,
        });
        vi.spyOn(bridge, "getProvider").mockResolvedValue({
          onramp: { currencies: ["BRL", "EUR"] },
          offramp: { currencies: ["BRL", "EUR"] },
          status: "ACTIVE",
          futureRequirement: undefined,
        });
        vi.spyOn(panda, "getUser").mockResolvedValue(pandaUser);

        const response = await appClient.index.$get(
          {
            query: {
              include: ["manteca-on", "manteca-off", "bridge-on", "bridge-off", "panda-on", "panda-off"],
              countryCode: "BR",
            },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          manteca: { provider: "manteca", on: { currencies: ["BRL"] }, off: { currencies: [] }, status },
          bridge: {
            provider: "bridge",
            on: { currencies: ["BRL", "EUR"] },
            off: { currencies: ["BRL", "EUR"] },
            status: "ACTIVE",
          },
          panda: {
            provider: "panda",
            on: { currencies: ["USD", "MXN"] },
            off: { currencies: ["USD", "MXN"] },
            status: "ACTIVE",
            holder: { beneficiaryType: "individual", name: "First Last" },
          },
        });
      },
    );

    it.each(["onramp", "offramp"] as const)(
      "keeps bridge currencies as replaced when existing %s accounts fail to load",
      async (ramp) => {
        vi.spyOn(manteca, "getProvider").mockResolvedValue({
          onramp: { currencies: [] },
          offramp: { currencies: [] },
          status: "NOT_AVAILABLE",
        });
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
          { query: { include: ["manteca-on", "manteca-off", "bridge-on", "bridge-off", "panda-on", "panda-off"] } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          manteca: {
            provider: "manteca",
            on: { currencies: [] },
            off: { currencies: [] },
            status: "NOT_AVAILABLE",
          },
          bridge: {
            provider: "bridge",
            on: { currencies: ["USD", "EUR"] },
            off: { currencies: ["USD", "EUR"] },
            status: "ACTIVE",
            replacedCurrencies: {
              on: ramp === "onramp" ? ["USD"] : [],
              off: ramp === "offramp" ? ["USD"] : [],
            },
          },
          panda: {
            provider: "panda",
            on: { currencies: ["USD", "MXN"] },
            off: { currencies: ["USD", "MXN"] },
            status: "ACTIVE",
            holder: { beneficiaryType: "individual", name: "First Last" },
          },
        });
        expect(captureException).toHaveBeenCalledWith(error, expect.objectContaining({ level: "error" }));
      },
    );

    it("keeps bridge currencies for clients without panda", async () => {
      vi.spyOn(manteca, "getProvider").mockResolvedValue({
        onramp: { currencies: [] },
        offramp: { currencies: [] },
        status: "NOT_AVAILABLE",
      });
      vi.spyOn(bridge, "getProvider").mockResolvedValue({
        onramp: { currencies: ["USD", "EUR", "MXN", "BRL"] },
        offramp: { currencies: ["USD", "EUR", "MXN"] },
        status: "ACTIVE",
        futureRequirement: undefined,
      });
      const getUser = vi.spyOn(panda, "getUser").mockResolvedValue(pandaUser);

      const response = await appClient.index.$get(
        { query: { include: ["manteca-on", "manteca-off", "bridge-on", "bridge-off"] } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        manteca: {
          provider: "manteca",
          on: { currencies: [] },
          off: { currencies: [] },
          status: "NOT_AVAILABLE",
        },
        bridge: {
          provider: "bridge",
          on: { currencies: ["USD", "EUR", "MXN", "BRL"] },
          off: { currencies: ["USD", "EUR", "MXN"] },
          status: "ACTIVE",
        },
      });
      expect(getUser).not.toHaveBeenCalled();
    });

    it("keeps bridge currencies when panda is not available", async () => {
      vi.spyOn(manteca, "getProvider").mockResolvedValue({
        onramp: { currencies: [] },
        offramp: { currencies: [] },
        status: "NOT_AVAILABLE",
      });
      vi.spyOn(bridge, "getProvider").mockResolvedValue({
        onramp: { currencies: ["USD", "EUR"] },
        offramp: { currencies: ["USD", "EUR"] },
        status: "ACTIVE",
        futureRequirement: undefined,
      });
      vi.spyOn(panda, "getUser").mockResolvedValue({ ...pandaUser, applicationStatus: "pending" });

      const response = await appClient.index.$get(
        { query: { include: ["manteca-on", "manteca-off", "bridge-on", "bridge-off", "panda-on", "panda-off"] } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        manteca: {
          provider: "manteca",
          on: { currencies: [] },
          off: { currencies: [] },
          status: "NOT_AVAILABLE",
        },
        bridge: {
          provider: "bridge",
          on: { currencies: ["USD", "EUR"] },
          off: { currencies: ["USD", "EUR"] },
          status: "ACTIVE",
        },
        panda: { provider: "panda", on: { currencies: [] }, off: { currencies: [] }, status: "NOT_AVAILABLE" },
      });
    });

    it("returns NOT_AVAILABLE without calling panda when the credential has no panda user", async () => {
      await setBridgeCredential({ pandaId: null });
      vi.spyOn(manteca, "getProvider").mockResolvedValue({
        onramp: { currencies: [] },
        offramp: { currencies: [] },
        status: "NOT_AVAILABLE",
      });
      vi.spyOn(bridge, "getProvider").mockResolvedValue({
        onramp: { currencies: ["USD", "EUR"] },
        offramp: { currencies: ["USD", "EUR"] },
        status: "ACTIVE",
        futureRequirement: undefined,
      });
      const getUser = vi.spyOn(panda, "getUser").mockResolvedValue(pandaUser);

      const response = await appClient.index.$get(
        { query: { include: ["manteca-on", "manteca-off", "bridge-on", "bridge-off", "panda-on", "panda-off"] } },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        manteca: {
          provider: "manteca",
          on: { currencies: [] },
          off: { currencies: [] },
          status: "NOT_AVAILABLE",
        },
        bridge: {
          provider: "bridge",
          on: { currencies: ["USD", "EUR"] },
          off: { currencies: ["USD", "EUR"] },
          status: "ACTIVE",
        },
        panda: { provider: "panda", on: { currencies: [] }, off: { currencies: [] }, status: "NOT_AVAILABLE" },
      });
      expect(getUser).not.toHaveBeenCalled();
    });

    it("returns NOT_AVAILABLE and keeps bridge currencies when panda provider fails", async () => {
      vi.spyOn(manteca, "getProvider").mockResolvedValue({
        onramp: { currencies: [] },
        offramp: { currencies: [] },
        status: "NOT_AVAILABLE",
      });
      vi.spyOn(bridge, "getProvider").mockResolvedValue({
        onramp: { currencies: ["USD", "MXN", "BRL", "EUR"] },
        offramp: { currencies: ["USD", "MXN", "EUR"] },
        status: "ACTIVE",
        futureRequirement: undefined,
      });
      const error = new Error("panda error");
      vi.spyOn(panda, "getUser").mockRejectedValue(error);

      const response = await appClient.index.$get(
        { query: { include: ["manteca-on", "manteca-off", "bridge-on", "bridge-off", "panda-on", "panda-off"] } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        manteca: {
          provider: "manteca",
          on: { currencies: [] },
          off: { currencies: [] },
          status: "NOT_AVAILABLE",
        },
        bridge: {
          provider: "bridge",
          on: { currencies: ["USD", "MXN", "BRL", "EUR"] },
          off: { currencies: ["USD", "MXN", "EUR"] },
          status: "ACTIVE",
        },
        panda: { provider: "panda", on: { currencies: [] }, off: { currencies: [] }, status: "NOT_AVAILABLE" },
      });
      expect(captureException).toHaveBeenCalledWith(error, {
        level: "error",
        contexts: { credential: { account, bridgeId: null, pandaId: "rampPandaId", salt: zeroAddress } },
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
        offramp: { currencies: [] },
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
      await expect(response.json()).resolves.toStrictEqual({ code: "bad request" });
      expect(captureNodeException).toHaveBeenCalledExactlyOnceWith(new Error("bad request"), {
        fingerprint: ["{{ default }}", "bad request"],
        contexts: {
          validation: expect.objectContaining({
            success: false,
            flatten: { nested: { redirectURL: ['Invalid URL: Received "/callback"'] } },
          }) as unknown,
        },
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

      it.each([
        [{}, { buyRate: "1000", sellRate: "1010" }],
        [{ direction: "onramp" as const }, { buyRate: "1000", sellRate: "1010" }],
        [{ direction: "on" as const }, { buy: "1000", sell: "1010" }],
      ])("returns quote, deposit info and minimum for manteca ARS with %o", async (direction, quote) => {
        vi.spyOn(manteca, "getUser").mockResolvedValue(mantecaUser);
        vi.spyOn(manteca, "getQuote").mockResolvedValue({ buy: "1000", sell: "1010" });
        const getMinimum = vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "ARS", ...direction } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          quote,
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
          min: "0.1",
        });
        expect(getMinimum).toHaveBeenCalledExactlyOnceWith();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns deposit info without quote when manteca has no price for the currency", async () => {
        vi.spyOn(manteca, "getUser").mockResolvedValue(mantecaUser);
        const error = new Error("not supported currency");
        vi.spyOn(manteca, "getQuote").mockRejectedValue(error);
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "ARS" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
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
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns quote and deposit info for manteca USD", async () => {
        vi.spyOn(manteca, "getUser").mockResolvedValue(mantecaUser);
        vi.spyOn(manteca, "getQuote").mockResolvedValue({ buy: "1", sell: "1" });
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");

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
          min: "0.1",
        });
      });

      it("returns quote and the user's own pix account for manteca BRL", async () => {
        vi.spyOn(manteca, "getUser").mockResolvedValue({ ...mantecaUser, exchange: "BRAZIL" as const });
        vi.spyOn(manteca, "getQuote").mockResolvedValue({ buy: "5.50", sell: "5.60" });
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");
        const brCode =
          "00020126580014br.gov.bcb.pix0136a1b2c3d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d5204000053039865802BR5911Maria Silva6009Sao Paulo62070503***63045AE8";
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            Response.json(
              { address: "a1b2", status: "ACTIVE", qrCode: brCode, externalId: `${account.slice(2)}-BRL` },
              { status: 200 },
            ),
          );

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "BRL" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          quote: { buyRate: "5.50", sellRate: "5.60" },
          depositInfo: [
            {
              network: "PIX-BR",
              displayName: "PIX BR",
              beneficiaryName: "Maria Silva",
              brCode,
              fee: "0.0",
              estimatedProcessingTime: "300",
            },
          ],
          min: "0.1",
        });
        expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
          `${env.MANTECA_API_URL}/wallet/v1/accounts/${account.slice(2)}-BRL`,
          expect.objectContaining({ method: "GET" }),
        );
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 400 while the user's pix account is being prepared", async () => {
        vi.spyOn(manteca, "getUser").mockResolvedValue({ ...mantecaUser, exchange: "BRAZIL" as const });
        vi.spyOn(manteca, "getQuote").mockResolvedValue({ buy: "5.52", sell: "5.41" });
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          Response.json({ status: 404, internalStatus: "ACCOUNT_NF" }, { status: 404 }),
        );

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "BRL" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "account pending" });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("answers account pending before a failed quote", async () => {
        vi.spyOn(manteca, "getUser").mockResolvedValue({ ...mantecaUser, exchange: "BRAZIL" as const });
        vi.spyOn(manteca, "getQuote").mockRejectedValue(new Error("quote unavailable"));
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          Response.json({ status: 404, internalStatus: "ACCOUNT_NF" }, { status: 404 }),
        );

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "BRL" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "account pending" });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns the pay quote and minimum without manteca user", async () => {
        const getUser = vi.spyOn(manteca, "getUser").mockResolvedValue(null);
        const getQuote = vi.spyOn(manteca, "getQuote").mockResolvedValue({ buy: "5.52", sell: "5.41" });
        const getMinimum = vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");
        const getDepositDetails = vi.spyOn(manteca, "getDepositDetails");

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "BRL", direction: "pay" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("public, max-age=60, must-revalidate");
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

      it("returns the pay quote without authentication", async () => {
        const getQuote = vi.spyOn(manteca, "getQuote").mockResolvedValue({ buy: "5.52", sell: "5.41" });
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");
        const getUser = vi.spyOn(manteca, "getUser");

        const response = await appClient.quote.$get({
          query: { provider: "manteca", currency: "BRL", direction: "pay" },
        });

        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("public, max-age=60, must-revalidate");
        await expect(response.json()).resolves.toStrictEqual({
          quote: { buyRate: "5.52", sellRate: "5.41" },
          depositInfo: [],
          min: "0.1",
        });
        expect(getQuote).toHaveBeenCalledExactlyOnceWith("USDC_BRL");
        expect(getUser).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("requires a currency for the pay quote with provider", async () => {
        const getQuote = vi.spyOn(manteca, "getQuote");

        const response = await app.request("/quote?provider=manteca&direction=pay");

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "bad request" });
        expect(getQuote).not.toHaveBeenCalled();
        expect(captureNodeException).toHaveBeenCalledExactlyOnceWith(new Error("bad request"), {
          fingerprint: ["{{ default }}", "bad request"],
          contexts: {
            validation: expect.objectContaining({
              success: false,
              flatten: {
                nested: {
                  currency: ['Invalid key: Expected "currency" but received undefined'],
                  direction: ['Invalid type: Expected ("onramp" | "on") but received "pay"'],
                },
              },
            }) as unknown,
          },
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        ["?currency=BRL", { currency: ['Invalid key: Expected never but received "currency"'] }],
        ["?direction=pay", { direction: ['Invalid key: Expected never but received "direction"'] }],
      ])("rejects parameters without provider (%s)", async (query, nested) => {
        const getQuote = vi.spyOn(manteca, "getQuote");

        const response = await app.request(`/quote${query}`);

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "bad request" });
        expect(getQuote).not.toHaveBeenCalled();
        expect(captureNodeException).toHaveBeenCalledExactlyOnceWith(new Error("bad request"), {
          fingerprint: ["{{ default }}", "bad request"],
          contexts: { validation: expect.objectContaining({ success: false, flatten: { nested } }) as unknown },
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns the pay prices of every live currency without parameters and without authentication", async () => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR", "BR"]);
        const getQuote = vi
          .spyOn(manteca, "getQuote")
          .mockImplementation((pair) =>
            Promise.resolve(pair === "USDC_ARS" ? { buy: "1650.10", sell: "1607.89" } : { buy: "5.52", sell: "5.41" }),
          );
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");
        const getUser = vi.spyOn(manteca, "getUser");

        const response = await app.request("/quote");

        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("public, max-age=60, must-revalidate");
        await expect(response.json()).resolves.toStrictEqual({
          ARS: { buy: "1650.10", sell: "1607.89", min: "0.1" },
          BRL: { buy: "5.52", sell: "5.41", min: "0.1" },
        });
        expect(getQuote.mock.calls).toStrictEqual([["USDC_ARS"], ["USDC_BRL"]]);
        expect(getUser).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("leaves out the live pay currencies without a quote", async () => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR", "BR", "PE"]);
        vi.spyOn(manteca, "getQuote").mockImplementation((pair) =>
          pair === "USDC_ARS"
            ? Promise.resolve({ buy: "1650.10", sell: "1607.89" })
            : pair === "USDC_BRL"
              ? Promise.resolve(undefined) // eslint-disable-line unicorn/no-useless-undefined
              : Promise.reject(new Error("unexpected")),
        );
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");

        const response = await app.request("/quote");

        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("public, max-age=10, must-revalidate");
        await expect(response.json()).resolves.toStrictEqual({
          ARS: { buy: "1650.10", sell: "1607.89", min: "0.1" },
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("caches every live pay quote for 10 seconds when a quote rejects", async () => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR", "BR"]);
        vi.spyOn(manteca, "getQuote").mockImplementation((pair) =>
          pair === "USDC_ARS"
            ? Promise.resolve({ buy: "1650.10", sell: "1607.89" })
            : Promise.reject(new Error("unexpected")),
        );
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");

        const response = await app.request("/quote");

        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("public, max-age=10, must-revalidate");
        await expect(response.json()).resolves.toStrictEqual({
          ARS: { buy: "1650.10", sell: "1607.89", min: "0.1" },
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("caches every live pay quote for 10 seconds when a quote rejects with a non-error", async () => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR", "BR"]);
        vi.spyOn(manteca, "getQuote").mockImplementation(
          (pair) =>
            pair === "USDC_ARS" ? Promise.resolve({ buy: "1650.10", sell: "1607.89" }) : Promise.reject("unexpected"), // eslint-disable-line @typescript-eslint/prefer-promise-reject-errors
        );
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");

        const response = await app.request("/quote");

        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("public, max-age=10, must-revalidate");
        await expect(response.json()).resolves.toStrictEqual({
          ARS: { buy: "1650.10", sell: "1607.89", min: "0.1" },
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("keeps the full cache when only unsupported pay currencies are left out", async () => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR", "BR"]);
        vi.spyOn(manteca, "getQuote").mockImplementation((pair) =>
          pair === "USDC_ARS"
            ? Promise.resolve({ buy: "1650.10", sell: "1607.89" })
            : Promise.reject(new Error("not supported currency")),
        );
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");

        const response = await app.request("/quote");

        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("public, max-age=60, must-revalidate");
        await expect(response.json()).resolves.toStrictEqual({
          ARS: { buy: "1650.10", sell: "1607.89", min: "0.1" },
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("caches every live pay quote only for what is left of the oldest memo", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(0);
        vi.spyOn(manteca, "getPayCountries").mockResolvedValue(["CL", "MX"]);
        vi.spyOn(manteca, "getMinimum").mockResolvedValue("0.1");
        vi.spyOn(globalThis, "fetch").mockImplementation((url) =>
          Promise.resolve(
            (typeof url === "string" ? url : url instanceof URL ? url.href : url.url).endsWith("USDC_CLP")
              ? Response.json({
                  ticker: "USDC_CLP",
                  timestamp: "2024-01-01T00:00:00Z",
                  buy: "1650.10",
                  sell: "1607.89",
                })
              : Response.json({ ticker: "USDC_MXN", timestamp: "2024-01-01T00:00:00Z", buy: "5.52", sell: "5.41" }),
          ),
        );
        await appClient.quote.$get({ query: { provider: "manteca", currency: "CLP", direction: "pay" } });
        vi.setSystemTime(20_000);

        const response = await app.request("/quote");

        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("public, max-age=40, must-revalidate");
        await expect(response.json()).resolves.toStrictEqual({
          CLP: { buy: "1650.10", sell: "1607.89", min: "0.1" },
          MXN: { buy: "5.52", sell: "5.41", min: "0.1" },
        });
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(captureException).not.toHaveBeenCalled();
        vi.useRealTimers();
      });

      it("returns no pay quotes when pay is live nowhere", async () => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce([]);
        const getQuote = vi.spyOn(manteca, "getQuote");
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");

        const response = await app.request("/quote");

        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("public, max-age=60, must-revalidate");
        await expect(response.json()).resolves.toStrictEqual({});
        expect(getQuote).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("rethrows a non-error rejection when no live pay currency has a quote", async () => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR"]);
        vi.spyOn(manteca, "getQuote").mockRejectedValueOnce("unexpected");
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");

        await expect(app.request("/quote")).rejects.toBe("unexpected");
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 503 when no live pay currency has a quote", async () => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR", "BR"]);
        vi.spyOn(manteca, "getQuote").mockImplementation(
          (pair) =>
            pair === "USDC_ARS" ? Promise.resolve(undefined) : Promise.reject(new Error("not supported currency")), // eslint-disable-line unicorn/no-useless-undefined
        );
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");

        const response = await app.request("/quote");

        expect(response.status).toBe(503);
        await expect(response.json()).resolves.toStrictEqual({ code: "no quote" });
        expect(response.headers.get("cache-control")).toBeNull();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("rethrows an unexpected error when no live pay currency has a quote", async () => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR"]);
        vi.spyOn(manteca, "getQuote").mockRejectedValueOnce(new Error("unexpected"));
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");

        const response = await app.request("/quote");

        expect(response.status).toBe(500);
        await expect(response.text()).resolves.toBe("Internal Server Error");
        expect(response.headers.get("cache-control")).toBeNull();
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        ["off" as const, { buy: "1650.10", sell: "1607.89" }],
        ["offramp" as const, { buyRate: "1650.10", sellRate: "1607.89" }],
      ])("returns the offramp quote and minimum with %s", async (direction, quote) => {
        const getQuote = vi.spyOn(manteca, "getQuote").mockResolvedValue({ buy: "1650.10", sell: "1607.89" });
        const getMinimum = vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");
        const getUser = vi.spyOn(manteca, "getUser");

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "ARS", direction } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          quote,
          depositInfo: [],
          min: "0.1",
          chainId: chain.id,
        });
        expect(getQuote).toHaveBeenCalledExactlyOnceWith("USDC_ARS");
        expect(getMinimum).toHaveBeenCalledExactlyOnceWith();
        expect(getUser).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 503 when the offramp quote fails", async () => {
        const getQuote = vi.spyOn(manteca, "getQuote").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "ARS", direction: "offramp" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(503);
        await expect(response.json()).resolves.toStrictEqual({ code: "no quote" });
        expect(getQuote).toHaveBeenCalledExactlyOnceWith("USDC_ARS");
      });

      it("returns 400 when manteca has no offramp price", async () => {
        const getQuote = vi.spyOn(manteca, "getQuote").mockRejectedValueOnce(new Error("not supported currency"));
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "ARS", direction: "offramp" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "unsupported currency" });
        expect(getQuote).toHaveBeenCalledExactlyOnceWith("USDC_ARS");
        expect(captureException).not.toHaveBeenCalled();
      });

      it("rethrows an unexpected offramp quote error", async () => {
        const getQuote = vi.spyOn(manteca, "getQuote").mockRejectedValueOnce(new Error("unexpected"));
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "ARS", direction: "offramp" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
        await expect(response.text()).resolves.toBe("Internal Server Error");
        expect(getQuote).toHaveBeenCalledExactlyOnceWith("USDC_ARS");
      });

      it.each(["BRL", "COP"] as const)("quotes the offramp in %s", async (currency) => {
        const quote = { buy: "5.52", sell: "5.41" };
        const getQuote = vi.spyOn(manteca, "getQuote").mockResolvedValueOnce(quote);
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency, direction: "off" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ quote, depositInfo: [], min: "0.1", chainId: chain.id });
        expect(getQuote).toHaveBeenCalledExactlyOnceWith(`USDC_${currency}`);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 400 for an offramp currency manteca can't pay out", async () => {
        const getQuote = vi.spyOn(manteca, "getQuote");

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "USD", direction: "offramp" as "pay" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        expect(getQuote).not.toHaveBeenCalled();
      });

      it("caches the pay quote only for what is left of the memo", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(0);
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          Response.json({ ticker: "USDC_BRL", timestamp: "2024-01-01T00:00:00Z", buy: "5.52", sell: "5.41" }),
        );
        vi.spyOn(manteca, "getMinimum")
          .mockResolvedValueOnce("0.1")
          .mockResolvedValueOnce("0.1")
          .mockImplementationOnce(() => {
            vi.setSystemTime(61_000);
            return Promise.resolve("0.1");
          });
        const query = { provider: "manteca", currency: "BRL", direction: "pay" } as const;

        const first = await appClient.quote.$get({ query });
        vi.setSystemTime(45_000);
        const second = await appClient.quote.$get({ query });
        vi.setSystemTime(59_000);
        const third = await appClient.quote.$get({ query });

        expect([first, second, third].map(({ status }) => status)).toStrictEqual([200, 200, 200]);
        expect([first, second, third].map(({ headers }) => headers.get("cache-control"))).toStrictEqual([
          "public, max-age=60, must-revalidate",
          "public, max-age=15, must-revalidate",
          "public, max-age=0, must-revalidate",
        ]);
        await expect(third.json()).resolves.toStrictEqual({
          quote: { buyRate: "5.52", sellRate: "5.41" },
          depositInfo: [],
          min: "0.1",
        });
        expect(fetch).toHaveBeenCalledOnce();
        expect(captureException).not.toHaveBeenCalled();
        vi.useRealTimers();
      });

      it.each(["provider=manteca", "provider=manteca&currency=ARS", "provider=bridge&currency=USD&direction=pay"])(
        "requires authentication for a quote that isn't for pay (%s)",
        async (query) => {
          const getQuote = vi.spyOn(manteca, "getQuote");

          const response = await app.request(`/quote?${query}`);

          expect(response.status).toBe(401);
          await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
          expect(getQuote).not.toHaveBeenCalled();
        },
      );

      it("returns 400 for a pay currency without a quote", async () => {
        const getQuote = vi.spyOn(manteca, "getQuote").mockRejectedValueOnce(new Error("not supported currency"));
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");

        const response = await appClient.quote.$get(
          { query: { provider: "manteca", currency: "ZAR", direction: "pay" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "unsupported currency" });
        expect(getQuote).toHaveBeenCalledExactlyOnceWith("USDC_ZAR");
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each(["XYZ", "USX", "XAU"])("returns 400 for %s without asking for a pay quote", async (currency) => {
        const getQuote = vi.spyOn(manteca, "getQuote");

        const response = await appClient.quote.$get({ query: { provider: "manteca", currency, direction: "pay" } });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "unsupported currency" });
        expect(getQuote).not.toHaveBeenCalled();
      });

      it("rethrows an unexpected pay quote error", async () => {
        const getQuote = vi.spyOn(manteca, "getQuote").mockRejectedValueOnce(new Error("unexpected"));
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");

        const response = await appClient.quote.$get({
          query: { provider: "manteca", currency: "ARS", direction: "pay" },
        });

        expect(response.status).toBe(500);
        await expect(response.text()).resolves.toBe("Internal Server Error");
        expect(response.headers.get("cache-control")).toBeNull();
        expect(getQuote).toHaveBeenCalledExactlyOnceWith("USDC_ARS");
        expect(captureException).not.toHaveBeenCalled();
      });

      it("rethrows a pay quote rejection that isn't an error", async () => {
        const getQuote = vi.spyOn(manteca, "getQuote").mockRejectedValueOnce("unexpected");
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");

        await expect(
          appClient.quote.$get({ query: { provider: "manteca", currency: "ARS", direction: "pay" } }),
        ).rejects.toBe("unexpected");
        expect(getQuote).toHaveBeenCalledExactlyOnceWith("USDC_ARS");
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
        vi.spyOn(manteca, "getQuote").mockResolvedValue({ buy: "1650.10", sell: "1607.89" });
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
        await expect(response.json()).resolves.toStrictEqual({ code: "unsupported currency" });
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

      it("returns 400 when bridge deposit details are not available", async () => {
        vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
        vi.spyOn(bridge, "getDepositDetails").mockRejectedValue(new Error("not available"));
        vi.spyOn(bridge, "getQuote").mockResolvedValue({ buy: "1.00", sell: "1.00" });

        const response = await appClient.quote.$get(
          { query: { provider: "bridge", currency: "USD" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not available" });
      });

      it("returns 400 when bridge currency is not endorsed", async () => {
        vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
        vi.spyOn(bridge, "getDepositDetails").mockRejectedValue(new Error("unavailable currency"));
        vi.spyOn(bridge, "getQuote").mockResolvedValue({ buy: "1.00", sell: "1.00" });

        const response = await appClient.quote.$get(
          { query: { provider: "bridge", currency: "USD" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "unavailable currency" });
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        [{}, { buyRate: "1.00", sellRate: "1.00" }],
        [{ direction: "onramp" as const }, { buyRate: "1.00", sellRate: "1.00" }],
        [{ direction: "on" as const }, { buy: "1.00", sell: "1.00" }],
      ])("returns quote and deposit info for bridge USD with ACH and WIRE with %o", async (direction, quote) => {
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
        vi.spyOn(bridge, "getQuote").mockResolvedValue({ buy: "1.00", sell: "1.00" });

        const response = await appClient.quote.$get(
          { query: { provider: "bridge", currency: "USD", ...direction } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(200);
        expect(bridge.getCustomer).toHaveBeenCalledWith("bridge-customer-123");
        await expect(response.json()).resolves.toStrictEqual({
          quote,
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
        vi.spyOn(bridge, "getQuote").mockResolvedValue({ buy: "0.92", sell: "0.93" });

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
        vi.spyOn(bridge, "getQuote").mockResolvedValue({ buy: "17.20", sell: "17.30" });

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
        vi.spyOn(bridge, "getQuote").mockResolvedValue({ buy: "5.10", sell: "5.20" });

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
        vi.spyOn(bridge, "getQuote").mockResolvedValue({ buy: "0.79", sell: "0.80" });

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

      it("returns 400 when bridge crypto deposit details are not available", async () => {
        vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
        vi.spyOn(bridge, "getCryptoDepositDetails").mockRejectedValue(new Error("not available"));

        const response = await appClient.quote.$get(
          { query: { provider: "bridge", currency: "USDC", network: "BASE" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not available" });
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
            await expect(response.json()).resolves.toStrictEqual({ code: "bad request" });
            expect(captureNodeException).toHaveBeenCalledExactlyOnceWith(new Error("bad request"), {
              fingerprint: ["{{ default }}", "bad request"],
              contexts: {
                validation: expect.objectContaining({
                  success: false,
                  flatten: { nested: { externalAccountId: [expect.stringMatching(/^Invalid format/)] } },
                }) as unknown,
              },
            });
            expect(getCustomerSpy).not.toHaveBeenCalled();
          },
        );

        it.each(["offramp", "off"] as const)(
          "returns 400 when external account is not found with %s",
          async (direction) => {
            vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
            vi.spyOn(bridge, "getQuote").mockResolvedValue({ buy: "1.00", sell: "1.00" });
            vi.spyOn(bridge, "getOfframpDepositDetails").mockRejectedValue(new Error("external account not found"));

            const response = await appClient.quote.$get(
              {
                query: {
                  provider: "bridge",
                  currency: "USD",
                  direction,
                  externalAccountId: "ext-acc-missing",
                },
              },
              { headers: { "test-credential-id": "ramp-bridge" } },
            );

            expect(response.status).toBe(400);
            await expect(response.json()).resolves.toStrictEqual({ code: "external account not found" });
          },
        );

        it("returns 400 when the offramp transfer is not found", async () => {
          vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
          vi.spyOn(bridge, "getQuote").mockResolvedValue({ buy: "1.00", sell: "1.00" });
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
          vi.spyOn(bridge, "getQuote").mockResolvedValue({ buy: "1.00", sell: "1.00" });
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
          vi.spyOn(bridge, "getQuote").mockResolvedValue({ buy: "1.00", sell: "1.00" });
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

        it.each([
          ["offramp" as const, { buyRate: "1.00", sellRate: "1.00" }],
          ["off" as const, { buy: "1.00", sell: "1.00" }],
        ])("returns quote and deposit info for USD offramp with %s", async (direction, quote) => {
          vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
          vi.spyOn(bridge, "getQuote").mockResolvedValue({ buy: "1.00", sell: "1.00" });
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
                direction,
                externalAccountId: "ext-acc-1",
              },
            },
            { headers: { "test-credential-id": "ramp-bridge" } },
          );

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual({
            quote,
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
          );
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
        vi.spyOn(manteca, "onboarding").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined

        const response = await appClient.index.$post(
          { json: { provider: "manteca" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(manteca.onboarding).toHaveBeenCalledWith(account, "ramp-test", persona, redis);
      });

      it("returns pending while the manteca wallet is not active", async () => {
        vi.spyOn(manteca, "onboarding").mockResolvedValueOnce("pending");

        const response = await appClient.index.$post(
          { json: { provider: "manteca" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "pending" });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns the liveness link of a brazilian wallet", async () => {
        const url = "https://liveness.manteca.dev/session/9f2c1b7a3d";
        vi.spyOn(manteca, "onboarding").mockResolvedValueOnce({ url });

        const response = await appClient.index.$post(
          { json: { provider: "manteca" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "liveness required", url });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns liveness pending while the liveness link is not ready", async () => {
        vi.spyOn(manteca, "onboarding").mockResolvedValueOnce("not ready");

        const response = await appClient.index.$post(
          { json: { provider: "manteca" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "liveness pending" });
        expect(captureException).not.toHaveBeenCalled();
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
        expect(onboarding).toHaveBeenCalledExactlyOnceWith(account, "ramp-test", persona, redis);
        expect(inquiry).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 400 and reports a pix account owned by someone else", async () => {
        const error = new Error("owner conflict");
        vi.spyOn(manteca, "onboarding").mockRejectedValueOnce(error);

        const response = await appClient.index.$post(
          { json: { provider: "manteca" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not approved" });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
          level: "error",
          contexts: { credential: { account, bridgeId: null, salt: zeroAddress, source: null } },
        });
      });

      it("does not treat a non-error onboarding rejection as an expected refusal", async () => {
        vi.spyOn(manteca, "onboarding").mockRejectedValueOnce("manteca user inactive");

        await expect(
          appClient.index.$post({ json: { provider: "manteca" } }, { headers: { "test-credential-id": "ramp-test" } }),
        ).rejects.toBe("manteca user inactive");
        expect(captureException).toHaveBeenCalledExactlyOnceWith("manteca user inactive", {
          level: "error",
          contexts: { credential: { account, bridgeId: null, salt: zeroAddress, source: null } },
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

      it("returns 400 with the pending manteca inquiry for missing fields", async () => {
        vi.spyOn(manteca, "onboarding").mockRejectedValue(new Error("missing fields"));
        vi.spyOn(persona, "getPendingInquiryTemplate").mockResolvedValue(MANTECA_TEMPLATE_EXTRA_FIELDS);
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        vi.spyOn(persona, "createInquiry").mockResolvedValue({
          data: {
            id: "inq_fields",
            type: "inquiry" as const,
            attributes: { status: "created" as const, "reference-id": "ramp-test" },
          },
        });
        vi.spyOn(persona, "resumeInquiry").mockResolvedValue({
          data: { id: "inq_fields", type: "inquiry" as const },
          meta: { "session-token": "token_fields" },
        });

        const response = await appClient.index.$post(
          { json: { provider: "manteca" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({
          code: "missing fields",
          inquiryId: "inq_fields",
          sessionToken: "token_fields",
        });
        expect(persona.getPendingInquiryTemplate).toHaveBeenCalledExactlyOnceWith("ramp-test", "manteca");
        expect(persona.createInquiry).toHaveBeenCalledExactlyOnceWith("ramp-test", MANTECA_TEMPLATE_EXTRA_FIELDS);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns pending for missing fields while persona adds the approved manteca fields", async () => {
        vi.spyOn(manteca, "onboarding").mockRejectedValue(new Error("missing fields"));
        vi.spyOn(persona, "getPendingInquiryTemplate").mockResolvedValue(MANTECA_TEMPLATE_EXTRA_FIELDS);
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValue({
          id: "inq_fields_approved",
          type: "inquiry" as const,
          attributes: {
            status: "approved" as const,
            "reference-id": "ramp-test",
            "decisioned-at": new Date(Date.now() - 10_000).toISOString(),
          },
        });
        const createInquiry = vi.spyOn(persona, "createInquiry");

        const response = await appClient.index.$post(
          { json: { provider: "manteca" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "pending" });
        expect(createInquiry).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each(["completed", "needs_review"] as const)(
        "returns pending for missing fields while the manteca inquiry is %s",
        async (status) => {
          vi.spyOn(manteca, "onboarding").mockRejectedValue(new Error("missing fields"));
          vi.spyOn(persona, "getPendingInquiryTemplate").mockResolvedValue(MANTECA_TEMPLATE_EXTRA_FIELDS);
          vi.spyOn(persona, "getLatestInquiry").mockResolvedValue({
            id: "inq_fields_review",
            type: "inquiry" as const,
            attributes: { status, "reference-id": "ramp-test" },
          });

          const response = await appClient.index.$post(
            { json: { provider: "manteca" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual({ code: "pending" });
        },
      );

      it("returns pending for missing fields once persona needs no manteca inquiry", async () => {
        vi.spyOn(manteca, "onboarding").mockRejectedValue(new Error("missing fields"));
        vi.spyOn(persona, "getPendingInquiryTemplate").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const getLatestInquiry = vi.spyOn(persona, "getLatestInquiry");

        const response = await appClient.index.$post(
          { json: { provider: "manteca" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "pending" });
        expect(getLatestInquiry).not.toHaveBeenCalled();
      });

      it("returns 400 for missing fields when the persona country is not supported by manteca", async () => {
        vi.spyOn(manteca, "onboarding").mockRejectedValue(new Error("missing fields"));
        vi.spyOn(persona, "getPendingInquiryTemplate").mockRejectedValue(new Error("not supported"));
        const getLatestInquiry = vi.spyOn(persona, "getLatestInquiry");

        const response = await appClient.index.$post(
          { json: { provider: "manteca" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not supported" });
        expect(getLatestInquiry).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 500 for missing fields when persona fails to pick the manteca inquiry", async () => {
        vi.spyOn(manteca, "onboarding").mockRejectedValue(new Error("missing fields"));
        vi.spyOn(persona, "getPendingInquiryTemplate").mockRejectedValue(new Error("persona down"));

        const response = await appClient.index.$post(
          { json: { provider: "manteca" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
      });

      it("returns failed for missing fields when the manteca inquiry is declined", async () => {
        vi.spyOn(manteca, "onboarding").mockRejectedValue(new Error("missing fields"));
        vi.spyOn(persona, "getPendingInquiryTemplate").mockResolvedValue(MANTECA_TEMPLATE_EXTRA_FIELDS);
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValue({
          id: "inq_fields_declined",
          type: "inquiry" as const,
          attributes: { status: "declined" as const, "reference-id": "ramp-test" },
        });
        const createInquiry = vi.spyOn(persona, "createInquiry");

        const response = await appClient.index.$post(
          { json: { provider: "manteca" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "failed" });
        expect(createInquiry).not.toHaveBeenCalled();
      });

      it("returns failed for missing fields when failed manteca inquiries reach the limit", async () => {
        const failed = {
          id: "inq_fields_failed",
          type: "inquiry" as const,
          attributes: { status: "failed" as const, "reference-id": "ramp-test" },
        };
        vi.spyOn(manteca, "onboarding").mockRejectedValue(new Error("missing fields"));
        vi.spyOn(persona, "getPendingInquiryTemplate").mockResolvedValue(MANTECA_TEMPLATE_EXTRA_FIELDS);
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValue(failed);
        vi.spyOn(persona, "getFailedInquiries").mockResolvedValue([failed, failed, failed]);
        const createInquiry = vi.spyOn(persona, "createInquiry");

        const response = await appClient.index.$post(
          { json: { provider: "manteca" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "failed" });
        expect(persona.getFailedInquiries).toHaveBeenCalledExactlyOnceWith(
          "ramp-test",
          MANTECA_TEMPLATE_EXTRA_FIELDS,
          3,
        );
        expect(createInquiry).not.toHaveBeenCalled();
      });

      it("returns 400 with a new manteca inquiry for missing fields after a retryable failure", async () => {
        const failed = {
          id: "inq_fields_failed",
          type: "inquiry" as const,
          attributes: { status: "failed" as const, "reference-id": "ramp-test" },
        };
        vi.spyOn(manteca, "onboarding").mockRejectedValue(new Error("missing fields"));
        vi.spyOn(persona, "getPendingInquiryTemplate").mockResolvedValue(MANTECA_TEMPLATE_EXTRA_FIELDS);
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValue(failed);
        vi.spyOn(persona, "getFailedInquiries").mockResolvedValue([failed]);
        vi.spyOn(persona, "createInquiry").mockResolvedValue({
          data: {
            id: "inq_fields_retry",
            type: "inquiry" as const,
            attributes: { status: "created" as const, "reference-id": "ramp-test" },
          },
        });
        vi.spyOn(persona, "resumeInquiry").mockResolvedValue({
          data: { id: "inq_fields_retry", type: "inquiry" as const },
          meta: { "session-token": "token_retry" },
        });

        const response = await appClient.index.$post(
          { json: { provider: "manteca" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({
          code: "missing fields",
          inquiryId: "inq_fields_retry",
          sessionToken: "token_retry",
        });
        expect(persona.createInquiry).toHaveBeenCalledExactlyOnceWith("ramp-test", MANTECA_TEMPLATE_EXTRA_FIELDS);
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

      it("returns 400 when manteca is not on the chain", async () => {
        vi.spyOn(manteca, "onboarding").mockRejectedValue(new Error("not supported chain id"));
        const getLatestInquiry = vi.spyOn(persona, "getLatestInquiry");

        const response = await appClient.index.$post(
          { json: { provider: "manteca" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not supported chain id" });
        expect(captureException).not.toHaveBeenCalled();
        expect(getLatestInquiry).not.toHaveBeenCalled();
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
          contexts: { credential: { account, bridgeId: null, salt: zeroAddress, source: null } },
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
          contexts: { credential: { account, bridgeId: null, salt: zeroAddress, source: null } },
        });
      });
    });

    describe("bridge", () => {
      it.each(["not_started", undefined])("onboards bridge successfully with %s status", async (status) => {
        vi.spyOn(bridge, "onboarding").mockResolvedValue({ id: "bridge-customer-new", status });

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
          expect.any(Function),
        );
        expect(segment.track).toHaveBeenCalledExactlyOnceWith({
          userId: account,
          event: "RampAccountUpdated",
          messageId: v5("https://exact.ly/bridge-customer/bridge-customer-new/created", v5.URL),
          properties: { provider: "bridge", source: null, status, tenant: "personal" },
        });
      });

      describe("screen", () => {
        it("asks sardine for the onboarding risk", async () => {
          screening();

          const response = await appClient.index.$post(
            { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
          expect(sardine.customer).toHaveBeenCalledExactlyOnceWith({
            flow: { name: "bridge onboarding", type: "onboarding" },
            checkpoints: ["onboarding"],
            customer: { id: "ramp-test", type: "customer" },
          });
        });

        it("sends the device session to sardine", async () => {
          await redis.set(session("ramp-test"), "device-session", "EX", 60);
          screening();

          const response = await appClient.index.$post(
            { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
            {
              headers: {
                "test-credential-id": "ramp-test",
                "user-agent": "exa-test",
                "accept-language": "en",
                "client-ip": "203.0.113.7",
              },
            },
          );

          expect(response.status).toBe(200);
          expect(sardine.customer).toHaveBeenCalledExactlyOnceWith({
            flow: { name: "bridge onboarding", type: "onboarding" },
            checkpoints: ["onboarding"],
            sessionKey: "device-session",
            customer: { id: "ramp-test", type: "customer" },
            device: { ip: "203.0.113.7", userAgent: "exa-test", language: "en" },
          });
          await redis.del(session("ramp-test"));
        });

        it("answers not available when sardine rates the customer very high", async () => {
          sardine.customer.mockResolvedValueOnce({ status: "Success", level: "very_high", sessionKey: "risk" });
          screening();

          const response = await appClient.index.$post(
            { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code: "not available" });
          expect(captureException).not.toHaveBeenCalled();
        });

        it("onboards when sardine rates the customer high", async () => {
          sardine.customer.mockResolvedValueOnce({ status: "Success", level: "high", sessionKey: "risk" });
          screening();

          const response = await appClient.index.$post(
            { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        });

        it("fails when sardine fails", async () => {
          sardine.customer.mockRejectedValueOnce(new Error("sardine down"));
          screening();

          const response = await appClient.index.$post(
            { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(500);
        });

        it("fails when sardine times out", async () => {
          sardine.customer.mockResolvedValueOnce({ status: "Timeout", level: "low", sessionKey: "risk" });
          screening();

          const response = await appClient.index.$post(
            { json: { provider: "bridge", acceptedTermsId: "terms_123" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(500);
          expect(captureException).toHaveBeenCalledWith(new Error("sardine timeout"), expect.anything());
        });
      });

      it("passes existing bridgeId as customerId", async () => {
        vi.spyOn(bridge, "onboarding").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined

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
          expect.any(Function),
        );
        expect(segment.track).not.toHaveBeenCalled();
      });

      it("onboards a business credential", async () => {
        await setBridgeCredential({ bridgeId: null, salt: business });
        const onboarding = vi
          .spyOn(bridge, "onboarding")
          .mockResolvedValue({ id: "bridge-business-customer", status: "under_review" });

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
          expect.any(Function),
        );
        expect(segment.track).toHaveBeenCalledExactlyOnceWith({
          userId: deriveAddress(factory, { x: padHex(privateKeyToAddress(padHex("0xbee"))), y: zeroHash }),
          event: "RampAccountUpdated",
          messageId: v5("https://exact.ly/bridge-customer/bridge-business-customer/created", v5.URL),
          properties: { provider: "bridge", source: null, status: "under_review", tenant: "business" },
        });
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

      it.each(["bad kyb", "bad request", "not started", "processing"])(
        "returns 400 when the business profile is %s",
        async (code) => {
          await setBridgeCredential({ bridgeId: null, salt: business });
          vi.spyOn(bridge, "onboarding").mockRejectedValue(new Error(code));

          const response = await appClient.index.$post(
            { json: { provider: "bridge", acceptedTermsId: "terms_789" } },
            { headers: { "test-credential-id": "ramp-bridge" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code });
          expect(captureException).not.toHaveBeenCalled();
          expect(segment.track).not.toHaveBeenCalled();
        },
      );

      it.each(["bad kyb", "bad request", "not started", "processing"])(
        "returns 500 when a service answers onboarding with %s",
        async (message) => {
          await setBridgeCredential({ bridgeId: null, salt: business });
          const error = new ServiceError("Bridge", 400, JSON.stringify({ message }));
          vi.spyOn(bridge, "onboarding").mockRejectedValue(error);

          const response = await appClient.index.$post(
            { json: { provider: "bridge", acceptedTermsId: "terms_789" } },
            { headers: { "test-credential-id": "ramp-bridge" } },
          );

          expect(response.status).toBe(500);
          expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
            level: "error",
            contexts: {
              credential: {
                account: deriveAddress(factory, { x: padHex(privateKeyToAddress(padHex("0xbee"))), y: zeroHash }),
                bridgeId: null,
                salt: business,
                source: null,
              },
            },
          });
          expect(segment.track).not.toHaveBeenCalled();
        },
      );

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
        await expect(response.json()).resolves.toStrictEqual({ code: "bad onboarding" });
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
              source: null,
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
          expect.any(Function),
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

  describe("offramp", () => {
    const id = "0b6f3d2e-6c1d-4f4e-9a57-3f1e0f6f8c11";
    const cbu = "2850590940090418135201";
    const receiver = parse(Address, padHex("0x5e77", { size: 20 }));
    const externalId = `offramp-${v5(`${account}/${id}`, v5.URL)}`;
    const nonceKey = encodeOfframpNonceKey(externalId);
    const expireAt = new Date(Date.now() + 120_000).toISOString();
    const lock = { code: "f29e7903-9431-4bf6-81b4-9287d5a3f6c3", price: "697.24", expireAt };
    const offramp = {
      receiver,
      nonceKey,
      amount: "1394.48",
      assets: "2",
      currency: "ARS",
      price: "697.24",
      expireAt,
      chainId: chain.id,
    };
    const quote = {
      type: "offramp",
      currency: "ARS",
      usdc: "2",
      to: cbu,
      holder: { name: "PEREZ JUAN CARLOS", legalId: "20*******89" },
      price: "697.24",
      priceCode: lock.code,
      priceExpireAt: expireAt,
    };
    const person = {
      tin: { value: "20-12345678-9" },
      name: { value: { first: { value: "Juan" }, last: { value: "Pérez" } } }, // cspell:ignore Pérez
    };
    const userOp = {
      sender: account,
      nonce: `${nonceKey}0000000000000000`,
      initCode: "0x",
      callData: "0xca1d",
      callGasLimit: "0x1",
      verificationGasLimit: "0x2",
      preVerificationGas: "0x3",
      maxFeePerGas: "0x4",
      maxPriorityFeePerGas: "0x5",
      paymasterAndData: "0x9a",
      signature: "0x",
    } as const;

    afterEach(() =>
      database
        .delete(transactions)
        .where(and(like(transactions.credentialId, "ramp-%"), sql`${transactions.payload}->>'type' = 'offramp'`)),
    );

    function stored(row = externalId) {
      return database.query.transactions.findFirst({ where: eq(transactions.id, row) });
    }

    function prepare({
      user = mantecaUser as Awaited<ReturnType<typeof manteca.getUser>>,
      minimum = "0.1" as null | string,
      destination = {
        exchange: "ARGENTINA",
        asset: "ARS",
        destination: cbu,
        recipientName: "PEREZ JUAN CARLOS" as string | undefined,
        recipientLegalId: "20*******89" as string | undefined,
        accountType: "CBU",
      } as Awaited<ReturnType<typeof manteca.getDestination>>,
      fields = person as null | object,
      price = lock,
    } = {}) {
      vi.spyOn(manteca, "getUser").mockResolvedValueOnce(user);
      vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce(minimum ?? undefined);
      vi.spyOn(manteca, "getDestination").mockResolvedValueOnce(destination);
      vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(receiver);
      vi.spyOn(manteca, "createPriceLock").mockResolvedValueOnce(price);
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(fields ? ({ attributes: { fields } } as never) : undefined);
    }

    function post(
      json: Partial<{
        amount: string;
        assets: string;
        currency: "ARS" | "BRL" | "COP";
        destination: string;
        id: string;
        to: string;
        userOp: boolean;
      }> = {},
      { credential = "ramp-test", ...options }: Parameters<typeof prepare>[0] & { credential?: string } = {},
    ) {
      prepare(options);
      return appClient.off.$post(
        { json: { id, currency: "ARS", assets: "2", destination: cbu, ...json } as never },
        { headers: { "test-credential-id": credential } },
      );
    }

    it("locks the price and stores the quote", async () => {
      const setAttribute = vi.fn<Span["setAttribute"]>();
      vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttribute } as unknown as Span);

      const response = await post();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
      expect(manteca.createPriceLock).toHaveBeenCalledExactlyOnceWith(mantecaUser.numberId, "ARS");
      expect(manteca.getSettlement).toHaveBeenCalledExactlyOnceWith("ARS", "CRYPTO_ARG");
      expect(manteca.getDestination).toHaveBeenCalledExactlyOnceWith(cbu, "ARGENTINA");
      expect(buildUserOp).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(setAttribute).toHaveBeenCalledWith("ramp.id", externalId);
      expect(setAttribute).not.toHaveBeenCalledWith("offramp.code", expect.anything());
      expect(logger.info).toHaveBeenCalledWith("offramp start", {
        "ramp.id": externalId,
        amount: "1394.48",
        assets: "2",
        price: "697.24",
        expireAt,
      });
      await expect(stored()).resolves.toStrictEqual({
        id: externalId,
        cardId: null,
        credentialId: "ramp-test",
        hashes: [],
        payload: {
          ...quote,
          attempt: id,
          raw: {
            destination: {
              exchange: "ARGENTINA",
              asset: "ARS",
              destination: cbu,
              recipientName: "PEREZ JUAN CARLOS",
              recipientLegalId: "20*******89",
              accountType: "CBU",
            },
          },
        },
      });
    });

    it("sends an alias of digits and dots as typed", async () => {
      const response = await post({ destination: "1234.5678" });

      expect(response.status).toBe(200);
      expect(manteca.getDestination).toHaveBeenCalledWith("1234.5678", "ARGENTINA");
      await expect(stored()).resolves.toMatchObject({ payload: { ...quote, to: "1234.5678" } });
    });

    it("pays out to the account sent as to", async () => {
      prepare();

      const response = await appClient.off.$post(
        { json: { id, currency: "ARS", assets: "2", to: ` ${cbu} ` } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
      expect(manteca.getDestination).toHaveBeenCalledExactlyOnceWith(cbu, "ARGENTINA");
      await expect(stored()).resolves.toMatchObject({ payload: quote });
    });

    it("returns bad offramp with both to and destination", async () => {
      const lockPrice = vi.spyOn(manteca, "createPriceLock");

      const response = await post({ to: "1234.5678" });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "bad offramp" });
      expect(lockPrice).not.toHaveBeenCalled();
    });

    it("returns bad offramp without to or destination", async () => {
      const lockPrice = vi.spyOn(manteca, "createPriceLock");

      const response = await appClient.off.$post(
        { json: { id, currency: "ARS", assets: "2" } as never },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "bad offramp" });
      expect(lockPrice).not.toHaveBeenCalled();
    });

    it("returns the user operation that pays the offramp", async () => {
      vi.mocked(buildUserOp).mockResolvedValueOnce(userOp);
      const ended: Span[] = [];
      const off = getClient()?.on("spanEnd", (span) => ended.push(span));

      const response = await post({ userOp: true });
      off?.();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        ...offramp,
        operations: [{ chainId: chain.id, receiver, assets: "2", userOp }],
      });
      expect(prepareUserOp).toHaveBeenCalledExactlyOnceWith("ramp-test", account, expect.any(Promise));
      await expect(vi.mocked(prepareUserOp).mock.calls[0]?.[2]).resolves.toBe(receiver);
      expect(buildUserOp).toHaveBeenCalledExactlyOnceWith({ amount: "2", nonceKey, receiver });
      expect(ended.map((span) => spanToJSON(span)).filter(({ op }) => op === "offramp.userOp")).toMatchObject([
        {
          description: "offramp userOp",
          op: "offramp.userOp",
          data: expect.objectContaining({ "ramp.id": externalId }) as unknown,
        },
      ]);
      expect(captureException).not.toHaveBeenCalled();
    });

    it.each([
      ["a known miss", new Error("pay userOp insufficient"), "warning", ["pay userOp insufficient"]],
      ["an unexpected failure", new Error("paymaster"), "error", undefined],
    ])("reports %s preparing the user operation and answers without it", async (_, error, level, fingerprint) => {
      vi.mocked(buildUserOp).mockRejectedValueOnce(error);

      const response = await post({ userOp: true });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        level,
        fingerprint,
        contexts: { offramp: { id: externalId } },
      });
    });

    it("answers a retry of the same id with its stored quote", async () => {
      await database
        .insert(transactions)
        .values({ id: externalId, credentialId: "ramp-test", hashes: [], payload: quote });

      const response = await post({ assets: "5", id: id.toUpperCase() });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
      expect(manteca.createPriceLock).not.toHaveBeenCalled();
    });

    it("answers a stored attempt without waiting on the checks of a new one", async () => {
      await database
        .insert(transactions)
        .values({ id: externalId, credentialId: "ramp-test", hashes: [], payload: quote });
      vi.spyOn(manteca, "getUser").mockResolvedValueOnce(mantecaUser as Awaited<ReturnType<typeof manteca.getUser>>);
      vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(receiver);
      vi.spyOn(manteca, "getMinimum").mockReturnValueOnce(new Promise(() => undefined));
      vi.spyOn(manteca, "getDestination").mockReturnValueOnce(new Promise(() => undefined));
      vi.spyOn(persona, "getAccount").mockReturnValueOnce(new Promise(() => undefined));

      const response = await appClient.off.$post(
        { json: { id, currency: "ARS", assets: "2", destination: cbu } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
    });

    it("locks a new price for a retry whose lock expired", async () => {
      await database.insert(transactions).values({
        id: externalId,
        credentialId: "ramp-test",
        hashes: [],
        payload: { ...quote, price: "690", priceCode: "expired", priceExpireAt: "2026-12-22T10:00:00.000Z" },
      });

      const response = await post();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
      expect(manteca.createPriceLock).toHaveBeenCalledExactlyOnceWith(mantecaUser.numberId, "ARS");
      await expect(stored()).resolves.toMatchObject({ hashes: [], payload: quote });
    });

    it("locks a new price for a retry whose lock ends within 30 seconds", async () => {
      await database.insert(transactions).values({
        id: externalId,
        credentialId: "ramp-test",
        hashes: [],
        payload: {
          ...quote,
          price: "690",
          priceCode: "ending",
          priceExpireAt: new Date(Date.now() + 29_000).toISOString(),
        },
      });

      const response = await post();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
      expect(manteca.createPriceLock).toHaveBeenCalledExactlyOnceWith(mantecaUser.numberId, "ARS");
      await expect(stored()).resolves.toMatchObject({ hashes: [], payload: quote });
    });

    it("answers the price another retry locked first", async () => {
      await database.insert(transactions).values({
        id: externalId,
        credentialId: "ramp-test",
        hashes: [],
        payload: { ...quote, priceCode: "expired", priceExpireAt: "2026-12-22T10:00:00.000Z" },
      });
      prepare();
      vi.mocked(manteca.createPriceLock)
        .mockReset()
        .mockImplementationOnce(async () => {
          await database.update(transactions).set({ payload: quote }).where(eq(transactions.id, externalId));
          return { ...lock, code: "late", price: "700" };
        });

      const response = await appClient.off.$post(
        { json: { id, currency: "ARS", assets: "2", destination: cbu } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
      await expect(stored()).resolves.toMatchObject({ hashes: [], payload: quote });
    });

    it("returns 409 for a retry whose lock expired once its withdraw is recorded", async () => {
      await database.insert(transactions).values({
        id: externalId,
        credentialId: "ramp-test",
        hashes: [],
        payload: { ...quote, priceExpireAt: "2026-12-22T10:00:00.000Z" },
      });
      prepare();
      vi.mocked(manteca.createPriceLock)
        .mockReset()
        .mockImplementationOnce(async () => {
          await database
            .update(transactions)
            .set({ hashes: [zeroHash] })
            .where(eq(transactions.id, externalId));
          return lock;
        });

      const response = await appClient.off.$post(
        { json: { id, currency: "ARS", assets: "2", destination: cbu } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toStrictEqual({ code: "offramp pending" });
    });

    it.each([
      ["onchain", [true], "offramp pending"],
      ["reverted", [false, false], "offramp expired"],
      ["reverted before one went through", [false, true], "offramp pending"],
    ])("returns 409 for a retry whose withdraw is %s", async (_, outcomes, code) => {
      const setAttribute = vi.fn<Span["setAttribute"]>();
      const spender = await spend(outcomes);
      vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttribute } as unknown as Span);

      const response = await post({}, { credential: spender.credential });

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toStrictEqual({ code });
      expect(setAttribute).toHaveBeenCalledWith("offramp.code", code);
      expect(manteca.createPriceLock).not.toHaveBeenCalled();
    });

    it.each([
      ["no longer active", { ...mantecaUser, status: "INACTIVE" as const }],
      ["outside argentina now", { ...mantecaUser, exchange: "BRAZIL" as const }],
    ])("returns 409 for a retry whose withdraw is onchain when its manteca user is %s", async (_, user) => {
      const setAttribute = vi.fn<Span["setAttribute"]>();
      const spender = await spend([true]);
      vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttribute } as unknown as Span);

      const response = await post({}, { credential: spender.credential, user });

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toStrictEqual({ code: "offramp pending" });
      expect(setAttribute).toHaveBeenCalledWith("offramp.code", "offramp pending");
      expect(manteca.createPriceLock).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("returns 409 for a retry whose withdraw is onchain when the manteca user read fails", async () => {
      const error = new Error("manteca down");
      const setAttribute = vi.fn<Span["setAttribute"]>();
      const spender = await spend([true]);
      vi.spyOn(manteca, "getUser").mockRejectedValueOnce(error);
      vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttribute } as unknown as Span);

      const response = await post({}, { credential: spender.credential });

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toStrictEqual({ code: "offramp pending" });
      expect(setAttribute).toHaveBeenCalledWith("offramp.code", "offramp pending");
      expect(manteca.createPriceLock).not.toHaveBeenCalled();
      await vi.waitFor(() =>
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error", fingerprint: undefined }),
      );
    });

    it.each([
      ["no longer active", { ...mantecaUser, status: "INACTIVE" as const }, "not active"],
      ["outside argentina now", { ...mantecaUser, exchange: "BRAZIL" as const }, "not supported"],
    ])("refuses a retry with no withdraw when its manteca user is %s", async (_, user, code) => {
      await database
        .insert(transactions)
        .values({ id: externalId, credentialId: "ramp-test", hashes: [], payload: quote });

      const setAttribute = vi.fn<Span["setAttribute"]>();
      vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttribute } as unknown as Span);

      const response = await post({}, { user });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code });
      expect(setAttribute).toHaveBeenCalledWith("offramp.code", code);
      expect(manteca.createPriceLock).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      await expect(stored()).resolves.toMatchObject({ hashes: [], payload: quote });
    });

    it("returns 409 for a retry whose withdraw is onchain and not indexed yet", async () => {
      const setAttribute = vi.fn<Span["setAttribute"]>();
      const spender = await spend([true]);
      vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttribute } as unknown as Span);
      const getContractEvents = vi.spyOn(publicClient, "getContractEvents").mockResolvedValueOnce([]);

      const response = await post({}, { credential: spender.credential });

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toStrictEqual({ code: "offramp pending" });
      expect(setAttribute).toHaveBeenCalledWith("offramp.code", "offramp pending");
      expect(getContractEvents).toHaveBeenCalledExactlyOnceWith({
        address: entryPoint06Address,
        abi: entryPoint06Abi,
        eventName: "UserOperationEvent",
        args: { sender: spender.account },
        fromBlock: 0n,
      });
      expect(manteca.createPriceLock).not.toHaveBeenCalled();
    });

    async function spend(outcomes: readonly boolean[]) {
      const signer = privateKeyToAccount(generatePrivateKey());
      const spender = deriveAddress(factory, { x: padHex(signer.address), y: zeroHash });
      const credential = `ramp-${signer.address}`;
      await database
        .insert(credentials)
        .values({ id: credential, publicKey: new Uint8Array(hexToBytes(signer.address)), account: spender, factory });
      onTestFinished(async () => {
        await database.delete(transactions).where(eq(transactions.credentialId, credential));
        await database.delete(credentials).where(eq(credentials.id, credential));
      });
      const keeper = wallet(privateKeyToAccount(padHex("0x69")));
      await keeper.exaSend(
        { name: "create account", op: "exa.account" },
        {
          address: exaAccountFactoryAddress,
          abi: exaAccountFactoryAbi,
          functionName: "createAccount",
          args: [0n, [{ x: hexToBigInt(signer.address), y: 0n }]],
        },
      );
      await anvilClient.setBalance({ address: spender, value: 10n ** 18n });
      const row = `offramp-${v5(`${spender}/${id}`, v5.URL)}`;
      await database.insert(transactions).values({ id: row, credentialId: credential, hashes: [], payload: quote });
      const key = BigInt(encodeOfframpNonceKey(row));
      for (const [sequence, success] of [[7n, false] as const, ...outcomes.map((outcome) => [key, outcome] as const)]) {
        const userOperation = {
          sender: spender,
          nonce: await publicClient.readContract({
            address: entryPoint06Address,
            abi: entryPoint06Abi,
            functionName: "getNonce",
            args: [spender, sequence],
          }),
          initCode: "0x",
          callData: encodeFunctionData({
            abi: upgradeableModularAccountAbi,
            functionName: "executeBatch",
            args: [
              success
                ? []
                : [
                    {
                      target: usdcAddress,
                      value: 0n,
                      data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [receiver, 1n] }),
                    },
                  ],
            ],
          }),
          callGasLimit: 1_000_000n,
          verificationGasLimit: 1_000_000n,
          preVerificationGas: 100_000n,
          maxFeePerGas: 1_000_000_000n,
          maxPriorityFeePerGas: 1_000_000n,
          paymasterAndData: "0x",
          signature: "0x",
        } as const;
        const hash = getUserOperationHash({
          chainId: chain.id,
          entryPointAddress: entryPoint06Address,
          entryPointVersion: "0.6",
          userOperation,
        });
        const receipt = await keeper.exaSend(
          { name: "handle ops", op: "exa.ops" },
          {
            address: entryPoint06Address,
            abi: entryPoint06Abi,
            functionName: "handleOps",
            args: [
              [
                {
                  ...userOperation,
                  signature: encodePacked(
                    ["uint8", "bytes"],
                    [0, await signer.signMessage({ message: { raw: hash } })],
                  ),
                },
              ],
              keeper.account.address,
            ],
          },
        );
        expect(
          parseEventLogs({ abi: entryPoint06Abi, eventName: "UserOperationEvent", logs: receipt?.logs ?? [] }).map(
            ({ args }) => args.success,
          ),
        ).toStrictEqual([success]);
      }
      return { account: spender, credential };
    }

    it("returns 409 for a retry whose withdraw is onchain", async () => {
      const setAttribute = vi.fn<Span["setAttribute"]>();
      vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttribute } as unknown as Span);
      await database
        .insert(transactions)
        .values({ id: externalId, credentialId: "ramp-test", hashes: [zeroHash], payload: quote });

      const response = await post();

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toStrictEqual({ code: "offramp pending" });
      expect(setAttribute).toHaveBeenCalledWith("offramp.code", "offramp pending");
      expect(manteca.createPriceLock).not.toHaveBeenCalled();
    });

    it("returns 409 for a retry of an offramp started before this flow", async () => {
      await database.insert(transactions).values({
        id: externalId,
        credentialId: "ramp-test",
        hashes: [],
        payload: { type: "offramp", address: receiver, at: 1, expireAt: Date.now() + 60_000 },
      });

      const response = await post();

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toStrictEqual({ code: "offramp expired" });
      expect(manteca.createPriceLock).not.toHaveBeenCalled();
    });

    it("answers with the quote a concurrent start of the same id stored first", async () => {
      await database
        .insert(transactions)
        .values({ id: externalId, credentialId: "ramp-test", hashes: [], payload: { ...quote, price: "700" } });
      vi.spyOn(database.query.transactions, "findFirst").mockReturnValueOnce(Promise.resolve() as never);

      const response = await post();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ ...offramp, amount: "1400", price: "700" });
      await expect(stored()).resolves.toMatchObject({ payload: { ...quote, price: "700" } });
    });

    it("fails when the quote is neither stored nor found", async () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.spyOn(database, "insert").mockImplementationOnce(
        () => ({ values: () => ({ onConflictDoNothing: () => ({ returning: () => Promise.resolve([]) }) }) }) as never,
      );

      const response = await post();

      expect(response.status).toBe(500);
      expect(log).toHaveBeenCalledWith(new Error("offramp quote not stored"));
    });

    it("fails when manteca can't lock the price", async () => {
      prepare();
      vi.mocked(manteca.createPriceLock).mockReset().mockRejectedValueOnce(new Error("boom"));

      const response = await appClient.off.$post(
        { json: { id, currency: "ARS", assets: "2", destination: cbu } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(500);
      await expect(stored()).resolves.toBeUndefined();
    });

    describe("with the amount to pay out", () => {
      it("locks the price and withdraws the usdc that pays out that amount", async () => {
        const response = await post({ assets: undefined, amount: "1000" });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ ...offramp, amount: "1000", assets: "1.434227" });
        expect(logger.info).toHaveBeenCalledWith("offramp start", {
          "ramp.id": externalId,
          amount: "1000",
          assets: "1.434227",
          price: "697.24",
          expireAt,
        });
        await expect(stored()).resolves.toMatchObject({
          payload: { ...quote, usdc: "1.434227", assetAmount: "1000" },
        });
      });

      it("answers a stored attempt whose payout wrote the amount paid", async () => {
        await database.insert(transactions).values({
          id: externalId,
          credentialId: "ramp-test",
          hashes: [],
          payload: { ...quote, usdc: "1.434227", assetAmount: "1000", amount: 1000 },
        });

        const response = await post({ assets: undefined, amount: "1000" });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ ...offramp, amount: "1000", assets: "1.434227" });
        expect(manteca.createPriceLock).not.toHaveBeenCalled();
      });

      it("withdraws the usdc of a payout in cents", async () => {
        const response = await post({ assets: undefined, amount: "697.25" });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({ amount: "697.25", assets: "1.000015" });
      });

      it("returns invalid order size when the usdc is below the minimum", async () => {
        const setAttribute = vi.fn<Span["setAttribute"]>();
        vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttribute } as unknown as Span);
        const response = await post({ assets: undefined, amount: "1000" }, { minimum: "2" });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "invalid order size" });
        expect(setAttribute).toHaveBeenCalledWith("offramp.code", "invalid order size");
        await expect(stored()).resolves.toBeUndefined();
      });

      it("returns bad offramp with both amounts", async () => {
        const lockPrice = vi.spyOn(manteca, "createPriceLock");

        const response = await appClient.off.$post(
          { json: { id, currency: "ARS", assets: "2", amount: "1000", destination: cbu } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "bad offramp" });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bad offramp"), {
          fingerprint: ["{{ default }}", "bad offramp"],
          contexts: { validation: { issues: [{ type: "check", path: null }] } },
        });
        expect(lockPrice).not.toHaveBeenCalled();
      });

      it("returns bad offramp without an amount", async () => {
        const lockPrice = vi.spyOn(manteca, "createPriceLock");

        const response = await appClient.off.$post(
          { json: { id, currency: "ARS", destination: cbu } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "bad offramp" });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bad offramp"), {
          fingerprint: ["{{ default }}", "bad offramp"],
          contexts: { validation: { issues: [{ type: "check", path: null }] } },
        });
        expect(lockPrice).not.toHaveBeenCalled();
      });

      it("returns bad offramp for an amount to pay out with more than 2 decimals", async () => {
        const response = await post({ assets: undefined, amount: "1000.001" });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "bad offramp" });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bad offramp"), {
          fingerprint: ["{{ default }}", "bad offramp"],
          contexts: { validation: { issues: [{ type: "regex", path: "amount" }] } },
        });
      });

      it("withdraws the usdc at the new price for a retry whose lock expired", async () => {
        await database.insert(transactions).values({
          id: externalId,
          credentialId: "ramp-test",
          hashes: [],
          payload: {
            ...quote,
            usdc: "1.449276",
            assetAmount: "1000",
            price: "690",
            priceCode: "expired",
            priceExpireAt: "2026-12-22T10:00:00.000Z",
          },
        });

        const response = await post({ assets: undefined, amount: "5" });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ ...offramp, amount: "1000", assets: "1.434227" });
        await expect(stored()).resolves.toMatchObject({
          hashes: [],
          payload: { ...quote, usdc: "1.434227", assetAmount: "1000", limit: "1.449276" },
        });
      });

      it("keeps the highest usdc quoted for the attempt as the limit of a retry at a lower price", async () => {
        await database.insert(transactions).values({
          id: externalId,
          credentialId: "ramp-test",
          hashes: [],
          payload: {
            ...quote,
            usdc: "1.434227",
            assetAmount: "1000",
            limit: "1.44",
            priceCode: "expired",
            priceExpireAt: "2026-12-22T10:00:00.000Z",
          },
        });

        const response = await post({ assets: undefined, amount: "1000" }, { price: { ...lock, price: "690" } });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          ...offramp,
          amount: "1000",
          assets: "1.449276",
          price: "690",
        });
        await expect(stored()).resolves.toMatchObject({
          payload: { ...quote, usdc: "1.449276", assetAmount: "1000", limit: "1.449276", price: "690" },
        });
      });

      it("keeps an earlier limit above every new quote of the attempt", async () => {
        await database.insert(transactions).values({
          id: externalId,
          credentialId: "ramp-test",
          hashes: [],
          payload: {
            ...quote,
            usdc: "1.434227",
            assetAmount: "1000",
            limit: "1.5",
            priceCode: "expired",
            priceExpireAt: "2026-12-22T10:00:00.000Z",
          },
        });

        const response = await post({ assets: undefined, amount: "1000" }, { price: { ...lock, price: "690" } });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          ...offramp,
          amount: "1000",
          assets: "1.449276",
          price: "690",
        });
        await expect(stored()).resolves.toMatchObject({
          payload: { ...quote, usdc: "1.449276", assetAmount: "1000", limit: "1.5", price: "690" },
        });
      });

      it("returns 503 for a retry whose new usdc can't be checked against the minimum", async () => {
        await database.insert(transactions).values({
          id: externalId,
          credentialId: "ramp-test",
          hashes: [],
          payload: {
            ...quote,
            usdc: "1.449276",
            assetAmount: "1000",
            price: "690",
            priceCode: "expired",
            priceExpireAt: "2026-12-22T10:00:00.000Z",
          },
        });

        const setAttribute = vi.fn<Span["setAttribute"]>();
        vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttribute } as unknown as Span);
        const response = await post({ assets: undefined, amount: "1000" }, { minimum: null });

        expect(response.status).toBe(503);
        await expect(response.json()).resolves.toStrictEqual({ code: "no quote" });
        expect(setAttribute).toHaveBeenCalledWith("offramp.code", "no quote");
        await expect(stored()).resolves.toMatchObject({ payload: { usdc: "1.449276", priceCode: "expired" } });
      });

      it("returns invalid order size for a retry at the same usdc once the minimum rose above it", async () => {
        await database.insert(transactions).values({
          id: externalId,
          credentialId: "ramp-test",
          hashes: [],
          payload: {
            ...quote,
            usdc: "1.434227",
            assetAmount: "1000",
            priceCode: "expired",
            priceExpireAt: "2026-12-22T10:00:00.000Z",
          },
        });

        const setAttribute = vi.fn<Span["setAttribute"]>();
        vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttribute } as unknown as Span);
        const response = await post({ assets: undefined, amount: "1000" }, { minimum: "2" });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "invalid order size" });
        expect(setAttribute).toHaveBeenCalledWith("offramp.code", "invalid order size");
        await expect(stored()).resolves.toMatchObject({ payload: { usdc: "1.434227", priceCode: "expired" } });
      });

      it("returns invalid order size for a retry whose new price leaves the usdc below the minimum", async () => {
        await database.insert(transactions).values({
          id: externalId,
          credentialId: "ramp-test",
          hashes: [],
          payload: {
            ...quote,
            usdc: "2.898551",
            assetAmount: "2000",
            price: "690",
            priceCode: "expired",
            priceExpireAt: "2026-12-22T10:00:00.000Z",
          },
        });

        const setAttribute = vi.fn<Span["setAttribute"]>();
        vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttribute } as unknown as Span);
        const response = await post({ assets: undefined, amount: "2000" }, { minimum: "2.9" });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "invalid order size" });
        expect(setAttribute).toHaveBeenCalledWith("offramp.code", "invalid order size");
        await expect(stored()).resolves.toMatchObject({ payload: { usdc: "2.898551", priceCode: "expired" } });
      });
    });

    it("accepts the requested amount with trailing zeros", async () => {
      const response = await post({ assets: "2.000000" });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ ...offramp, assets: "2.000000" });
    });

    describe("in brazil", () => {
      const pix = "juan@example.com";
      const brazilian = { ...mantecaUser, exchange: "BRAZIL" as const };
      const preview = {
        exchange: "BRAZIL",
        asset: "BRL",
        destination: pix,
        recipientName: "JUAN PEREZ",
        recipientLegalId: "123******09",
        accountType: "PIX",
      };
      const options = {
        user: brazilian,
        destination: preview,
        fields: { ...person, tin: { value: "123.456.789-09" } },
        price: { ...lock, price: "5.42" },
      };

      it("locks the price of a pix payout and stores the origin tax id", async () => {
        const response = await post({ currency: "BRL", destination: pix }, options);

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          ...offramp,
          amount: "10.84",
          currency: "BRL",
          price: "5.42",
        });
        expect(manteca.createPriceLock).toHaveBeenCalledExactlyOnceWith(mantecaUser.numberId, "BRL");
        expect(manteca.getSettlement).toHaveBeenCalledExactlyOnceWith("BRL", "CRYPTO_GLOBAL");
        expect(manteca.getDestination).toHaveBeenCalledWith(pix, "BRAZIL");
        expect(captureException).not.toHaveBeenCalled();
        await expect(stored()).resolves.toMatchObject({
          payload: {
            ...quote,
            currency: "BRL",
            to: pix,
            holder: { name: "JUAN PEREZ", legalId: "123******09" },
            price: "5.42",
            tin: "12345678909",
          },
        });
      });

      it.each([
        [
          "an argentine destination",
          { destination: { ...preview, exchange: "ARGENTINA", asset: "ARS" } },
          "invalid destination",
        ],
        ["a pix key of someone else", { destination: { ...preview, recipientLegalId: "987******09" } }, "not owner"],
        ["an argentine user", { user: mantecaUser }, "not supported"],
      ])("returns 400 for %s", async (_, override, code) => {
        const response = await post({ currency: "BRL", destination: pix }, { ...options, ...override });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code });
        expect(manteca.createPriceLock).not.toHaveBeenCalled();
        expect(vi.mocked(captureException).mock.calls).toStrictEqual(
          code === "not owner"
            ? [
                [
                  new Error("offramp destination not owned"),
                  {
                    level: "warning",
                    tags: { reason: "tin" },
                    contexts: { offramp: { accountType: "PIX", reason: "tin" } },
                  },
                ],
              ]
            : [],
        );
      });

      it.each([
        ["a cpf", "12345678909"],
        ["a phone", "+5511912345678"],
        ["a random key", "123e4567-e89b-12d3-a456-426614174000"],
        ["a random key of digits", "12345678-1234-4234-8234-123456789012"],
      ])("accepts %s as the pix key", async (_, key) => {
        const response = await post(
          { currency: "BRL", destination: key },
          { ...options, destination: { ...preview, destination: key } },
        );

        expect(response.status).toBe(200);
        expect(manteca.getDestination).toHaveBeenCalledWith(key, "BRAZIL");
      });

      it.each([
        ["a formatted cpf", "123.456.789-09", "12345678909"],
        ["a formatted phone", "+55 (11) 91234-5678", "+5511912345678"],
      ])("sends %s as digits", async (_, key, digits) => {
        const response = await post(
          { currency: "BRL", destination: key },
          { ...options, destination: { ...preview, destination: digits } },
        );

        expect(response.status).toBe(200);
        expect(manteca.getDestination).toHaveBeenCalledWith(digits, "BRAZIL");
        await expect(stored()).resolves.toMatchObject({ payload: { to: digits } });
      });
    });

    describe("in colombia", () => {
      const key = "@perez2025";
      const colombian = { ...mantecaUser, exchange: "COLOMBIA" as const };
      const preview = {
        exchange: "COLOMBIA",
        asset: "COP",
        destination: key,
        recipientName: "JUAN PEREZ",
        recipientLegalId: "10******45",
        accountType: "BREB",
      };
      const options = {
        user: colombian,
        destination: preview,
        fields: { ...person, tin: { value: "1012345645" } },
        price: { ...lock, price: "3950" },
      };

      it("locks the price of a bre-b payout", async () => {
        const response = await post({ currency: "COP", destination: key }, options);

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          ...offramp,
          amount: "7900",
          currency: "COP",
          price: "3950",
        });
        expect(manteca.getSettlement).toHaveBeenCalledExactlyOnceWith("COP", "CRYPTO_GLOBAL");
        expect(manteca.getDestination).toHaveBeenCalledWith(key, "COLOMBIA");
        await expect(stored()).resolves.toMatchObject({
          payload: {
            ...quote,
            currency: "COP",
            to: key,
            holder: { name: "JUAN PEREZ", legalId: "10******45" },
            price: "3950",
          },
        });
      });

      it("returns not owner for a confirmed bre-b holder of someone else", async () => {
        const holder = { ...preview, recipientName: "GOMEZ PEDRO", recipientLegalId: "52******45" };
        prepare({ ...options, destination: holder });

        const response = await appClient.off.$post(
          {
            json: {
              id,
              currency: "COP",
              assets: "2",
              destination: key,
              recipient: { name: holder.recipientName, legalId: holder.recipientLegalId },
            },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not owner" });
        expect(manteca.createPriceLock).not.toHaveBeenCalled();
        await expect(stored()).resolves.toBeUndefined();
      });

      it.each([
        [
          "a brazilian destination",
          { destination: { ...preview, exchange: "BRAZIL", asset: "BRL" } },
          "invalid destination",
        ],
        ["a key of someone else", { destination: { ...preview, recipientLegalId: "52******45" } }, "not owner"],
        ["a key with a longer id", { destination: { ...preview, recipientLegalId: "10*******45" } }, "not owner"],
        ["a key with a short mask", { destination: { ...preview, recipientLegalId: "1********5" } }, "not owner"],
        ["a key with a short suffix", { destination: { ...preview, recipientLegalId: "10*******5" } }, "not owner"],
        ["a brazilian user", { user: { ...mantecaUser, exchange: "BRAZIL" as const } }, "not supported"],
      ])("returns 400 for %s", async (_, override, code) => {
        const response = await post({ currency: "COP", destination: key }, { ...options, ...override });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code });
        expect(manteca.createPriceLock).not.toHaveBeenCalled();
      });

      it.each([
        ["an id number", "1012345645"],
        ["an id number of 18 digits", "123456789012345678"],
        ["a phone", "+573001234567"],
        ["an email", "juan@example.com"],
      ])("accepts %s as the bre-b key", async (_, destination) => {
        const response = await post(
          { currency: "COP", destination },
          { ...options, destination: { ...preview, destination } },
        );

        expect(response.status).toBe(200);
        expect(manteca.getDestination).toHaveBeenCalledWith(destination, "COLOMBIA");
      });
    });
    describe("rejects", () => {
      it.each([
        ["more than 6 decimals", { assets: "2.0000004" }, "assets", "regex"],
        ["a sign", { assets: "+2" }, "assets", "regex"],
        ["a negative amount", { assets: "-1" }, "assets", "regex"],
        ["an exponent", { assets: "1e3" }, "assets", "regex"],
        ["a trailing point", { assets: "2." }, "assets", "regex"],
        ["a zero amount", { assets: "0" }, "assets", "regex"],
        ["an amount of 25 digits", { assets: "1".repeat(25) }, "assets", "max_length"],
        ["a zero amount with decimals", { assets: "0.000000" }, "assets", "regex"],
        ["a short destination", { destination: "123" }, "destination", "regex"],
        ["a cbu of 25 digits", { destination: "0001234567890123456789012" }, "destination", "regex"],
        ["a destination with spaces", { destination: "no spaces" }, "destination", "regex"],
        ["a bad id", { id: "1" }, "id", "uuid"],
        ["a cbu as a pix key", { currency: "BRL", destination: cbu }, "destination", "regex"],
        ["a cnpj as a pix key", { currency: "BRL", destination: "12345678000195" }, "destination", "regex"],
        [
          "a pix key over 77 characters",
          { currency: "BRL", destination: `${"a".repeat(70)}@example.com` },
          "destination",
          "max_length",
        ],
        ["a cbu as a bre-b key", { currency: "COP", destination: cbu }, "destination", "regex"],
        ["a bre-b key without its @", { currency: "COP", destination: "perez2025" }, "destination", "regex"],
        [
          "a bre-b key over 92 characters",
          { currency: "COP", destination: `${"a".repeat(85)}@example.com` },
          "destination",
          "max_length",
        ],
        ["an unknown currency", { currency: "USD" }, "currency", "variant"],
        [
          "an empty recipient name",
          { recipient: { name: "", legalId: "27*******81" } },
          "recipient.name",
          "min_length",
        ],
        [
          "an empty recipient tax id",
          { recipient: { name: "GOMEZ PEDRO", legalId: "" } },
          "recipient.legalId",
          "min_length",
        ],
        [
          "a recipient name over 100 characters",
          { recipient: { name: "A".repeat(101), legalId: "27*******81" } },
          "recipient.name",
          "max_length",
        ],
        [
          "a recipient tax id over 20 characters",
          { recipient: { name: "GOMEZ PEDRO", legalId: "2".repeat(21) } },
          "recipient.legalId",
          "max_length",
        ],
      ])("%s", async (_, json, path, type) => {
        const metadata = vi.spyOn(getIsolationScope(), "setSDKProcessingMetadata");
        const response = await appClient.off.$post(
          { json: { id, currency: "ARS", assets: "2", destination: cbu, ...json } as never },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "bad offramp" });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bad offramp"), {
          fingerprint: ["{{ default }}", "bad offramp"],
          contexts: { validation: { issues: [{ type, path }] } },
        });
        expect(JSON.stringify(vi.mocked(captureException).mock.calls)).not.toContain(cbu);
        expect(metadata).toHaveBeenCalledWith({ ignoreRequestBody: true });
      });

      it("a body over 1 kB", async () => {
        const metadata = vi.spyOn(getIsolationScope(), "setSDKProcessingMetadata");
        const getUser = vi.spyOn(manteca, "getUser");

        const response = await appClient.off.$post(
          { json: { id, currency: "ARS", assets: "2", destination: cbu, pad: "x".repeat(1024) } as never },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "bad offramp" });
        expect(getUser).not.toHaveBeenCalled();
        expect(metadata).toHaveBeenCalledWith({ ignoreRequestBody: true });
      });

      it("an unknown credential", async () => {
        const response = await appClient.off.$post(
          { json: { id, currency: "ARS", assets: "2", destination: cbu } },
          { headers: { "test-credential-id": "non-existent" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no credential" });
      });

      it("a business account", async () => {
        const getUser = vi.spyOn(manteca, "getUser");
        await setBridgeCredential({ salt: business });

        const response = await appClient.off.$post(
          { json: { id, currency: "ARS", assets: "2", destination: cbu } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not supported" });
        expect(getUser).not.toHaveBeenCalled();
      });

      it.each([
        ["no manteca user", null, "not active"],
        ["an onboarding manteca user", { ...mantecaUser, status: "ONBOARDING" as const }, "not active"],
        ["a manteca user outside argentina", { ...mantecaUser, exchange: "BRAZIL" as const }, "not supported"],
      ])("%s", async (_, user, code) => {
        prepare({ user });

        const response = await appClient.off.$post(
          { json: { id, currency: "ARS", assets: "2", destination: cbu } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code });
        expect(manteca.createPriceLock).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        ["an amount below the minimum", { assets: "0.05" }, {}, "invalid order size"],
        ["an unknown destination", {}, { destination: null }, "invalid destination"],
        [
          "a destination in another currency",
          {},
          { destination: { exchange: "BRAZIL", asset: "BRL", destination: cbu } },
          "invalid destination",
        ],
        ["no persona account", {}, { fields: null }, "no persona account"],
        [
          "a holder with another name",
          {},
          {
            destination: {
              exchange: "ARGENTINA",
              asset: "ARS",
              destination: cbu,
              recipientName: "GOMEZ JUAN",
              recipientLegalId: "20*******89",
            },
          },
          "not owner",
        ],
        [
          "a holder that shares only a surname particle",
          {},
          {
            fields: { ...person, name: { value: { first: { value: "Ana" }, last: { value: "de la Paz" } } } },
            destination: {
              exchange: "ARGENTINA",
              asset: "ARS",
              destination: cbu,
              recipientName: "DE LA FUENTE ANA", // cspell:ignore FUENTE
              recipientLegalId: "20*******89",
            },
          },
          "not owner",
        ],
        [
          "a holder with another first name",
          {},
          {
            destination: {
              exchange: "ARGENTINA",
              asset: "ARS",
              destination: cbu,
              recipientName: "PEREZ PEDRO",
              recipientLegalId: "20*******89",
            },
          },
          "not owner",
        ],
        [
          "a holder without name",
          {},
          { destination: { exchange: "ARGENTINA", asset: "ARS", destination: cbu, recipientLegalId: "20*******89" } },
          "not owner",
        ],
        [
          "a holder without tax id",
          {},
          { destination: { exchange: "ARGENTINA", asset: "ARS", destination: cbu, recipientName: "PEREZ JUAN" } },
          "not owner",
        ],
        [
          "a longer tax id",
          {},
          {
            destination: {
              exchange: "ARGENTINA",
              asset: "ARS",
              destination: cbu,
              recipientName: "PEREZ JUAN",
              recipientLegalId: "20*********89",
            },
          },
          "not owner",
        ],
        [
          "another tax id prefix",
          {},
          {
            destination: {
              exchange: "ARGENTINA",
              asset: "ARS",
              destination: cbu,
              recipientName: "PEREZ JUAN",
              recipientLegalId: "27*******89",
            },
          },
          "not owner",
        ],
        [
          "another tax id suffix",
          {},
          {
            destination: {
              exchange: "ARGENTINA",
              asset: "ARS",
              destination: cbu,
              recipientName: "PEREZ JUAN",
              recipientLegalId: "20*******81",
            },
          },
          "not owner",
        ],
        [
          "a first name that only shares particles",
          {},
          {
            fields: {
              ...person,
              name: { value: { first: { value: "María de los Ángeles" }, last: { value: "Pérez" } } }, // cspell:ignore María Ángeles
            },
            destination: {
              exchange: "ARGENTINA",
              asset: "ARS",
              destination: cbu,
              recipientName: "PEREZ DE LOS SANTOS",
              recipientLegalId: "20*******89",
            },
          },
          "not owner",
        ],
        [
          "a user without last name",
          {},
          { fields: { ...person, name: { value: { first: { value: "Juan" }, last: { value: "-" } } } } },
          "not owner",
        ],
      ])("%s", async (_, json, options, code) => {
        prepare(options as Parameters<typeof prepare>[0]);

        const response = await appClient.off.$post(
          { json: { id, currency: "ARS", assets: "2", destination: cbu, ...json } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code });
        expect(manteca.createPriceLock).not.toHaveBeenCalled();
      });

      it.each([
        ["name", "GOMEZ JUAN", "20*******89"],
        ["tin", "PEREZ JUAN", "27*******89"],
      ])("reports a holder that is not the user by %s", async (reason, recipientName, recipientLegalId) => {
        prepare({
          destination: {
            exchange: "ARGENTINA",
            asset: "ARS",
            destination: cbu,
            recipientName,
            recipientLegalId,
            accountType: "CBU",
          },
        });

        await appClient.off.$post(
          { json: { id, currency: "ARS", assets: "2", destination: cbu } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("offramp destination not owned"), {
          level: "warning",
          tags: { reason },
          contexts: { offramp: { accountType: "CBU", reason } },
        });
      });

      describe("with third-party payouts", () => {
        const stranger = {
          exchange: "ARGENTINA",
          asset: "ARS",
          destination: cbu,
          recipientName: "GOMEZ PEDRO",
          recipientLegalId: "27*******81",
          accountType: "CVU",
        };
        const confirmed = { name: stranger.recipientName, legalId: stranger.recipientLegalId };

        it.each([
          ["another tax id", stranger, "tin"],
          ["the same masked tax id", { ...stranger, recipientLegalId: "20*******89" }, "name"],
        ])(
          "pays out to a confirmed holder with %s from the user's settlement for transfers",
          async (_, destination, reason) => {
            const transfers = parse(Address, padHex("0x7a11", { size: 20 }));
            prepare({ destination });
            vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(transfers);

            const response = await appClient.off.$post(
              {
                json: {
                  id,
                  currency: "ARS",
                  assets: "2",
                  destination: cbu,
                  recipient: { name: destination.recipientName, legalId: destination.recipientLegalId },
                },
              },
              { headers: { "test-credential-id": "ramp-test" } },
            );

            expect(response.status).toBe(200);
            await expect(response.json()).resolves.toStrictEqual({ ...offramp, receiver: transfers });
            expect(manteca.getSettlement).toHaveBeenLastCalledWith("ARS");
            expect(logger.info).toHaveBeenCalledWith("offramp third party", { "ramp.id": externalId, reason });
            expect(captureException).not.toHaveBeenCalled();
            await expect(stored()).resolves.toMatchObject({
              payload: {
                ...quote,
                holder: { name: destination.recipientName, legalId: destination.recipientLegalId },
                sender: { legalId: "20123456789", name: "Juan", surname: "Pérez" },
              },
            });
          },
        );

        it("returns not owner for a confirmed holder of a brl account", async () => {
          const pix = "12345678909";
          prepare({
            user: { ...mantecaUser, exchange: "BRAZIL" } as Awaited<ReturnType<typeof manteca.getUser>>,
            destination: { ...stranger, exchange: "BRAZIL", asset: "BRL", destination: pix, accountType: "PIX" },
          });

          const response = await appClient.off.$post(
            {
              json: {
                id,
                currency: "BRL",
                assets: "2",
                destination: pix,
                recipient: confirmed,
              },
            },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code: "not owner" });
          expect(manteca.createPriceLock).not.toHaveBeenCalled();
          await expect(stored()).resolves.toBeUndefined();
        });

        it("pays out to an account of the user as its own", async () => {
          prepare();

          const response = await appClient.off.$post(
            { json: { id, currency: "ARS", assets: "2", destination: cbu, recipient: confirmed } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual(offramp);
          expect(captureException).not.toHaveBeenCalled();
          await expect(stored()).resolves.toMatchObject({ payload: quote });
        });

        it.each([
          ["without a confirmed recipient", stranger, {}],
          ["for another confirmed name", stranger, { recipient: { ...confirmed, name: "GOMEZ JUAN" } }],
          ["for another confirmed tax id", stranger, { recipient: { ...confirmed, legalId: "27*******82" } }],
          ["for a holder without tax id", { ...stranger, recipientLegalId: undefined }, { recipient: confirmed }],
          ["for a holder with an empty name", { ...stranger, recipientName: "" }, { recipient: confirmed }],
        ])("keeps not owner %s", async (_, destination, json) => {
          prepare({ destination });

          const response = await appClient.off.$post(
            { json: { id, currency: "ARS", assets: "2", destination: cbu, ...json } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code: "not owner" });
          expect(manteca.createPriceLock).not.toHaveBeenCalled();
          expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("offramp destination not owned"), {
            level: "warning",
            tags: { reason: "tin" },
            contexts: { offramp: { accountType: "CVU", reason: "tin" } },
          });
        });
      });

      it("an unexpected persona account without its values", async () => {
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        prepare();
        vi.mocked(persona.getAccount)
          .mockReset()
          .mockRejectedValueOnce(
            new ValiError([
              {
                kind: "schema",
                type: "string",
                input: 7,
                expected: "string",
                received: "PEREZ",
                message: "Invalid type: Expected string but received PEREZ",
                path: [{ type: "object", origin: "value", input: { tin: 7 }, key: "tin", value: 7 }],
              } as never,
            ]),
          );

        const response = await appClient.off.$post(
          { json: { id, currency: "ARS", assets: "2", destination: cbu } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
        const error: unknown = log.mock.calls.find(([logged]) => logged instanceof Error)?.[0];
        expect(error).toStrictEqual(new Error("unexpected persona account"));
        expect((error as Error).cause).toStrictEqual([{ type: "string", path: "tin" }]);
      });

      it("a persona account without the onboarding fields", async () => {
        prepare();
        vi.mocked(persona.getAccount)
          .mockReset()
          .mockRejectedValueOnce(
            new ValiError([
              {
                kind: "schema",
                type: "object",
                input: undefined,
                expected: "Object",
                received: "undefined",
                message: "missing",
                path: undefined,
              } as never,
            ]),
          );

        const response = await appClient.off.$post(
          { json: { id, currency: "ARS", assets: "2", destination: cbu } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no persona account" });
      });

      it("fails when persona fails", async () => {
        prepare();
        vi.mocked(persona.getAccount).mockReset().mockRejectedValueOnce(new Error("boom"));

        const response = await appClient.off.$post(
          { json: { id, currency: "ARS", assets: "2", destination: cbu } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
      });

      it("returns 503 when the minimum is unavailable", async () => {
        const response = await post({ assets: "0.01" }, { minimum: null });

        expect(response.status).toBe(503);
        await expect(response.json()).resolves.toStrictEqual({ code: "no quote" });
        expect(manteca.createPriceLock).not.toHaveBeenCalled();
        await expect(stored()).resolves.toBeUndefined();
      });
    });
  });

  describe("offramp recipient", () => {
    const cbu = "2850590940090418135201";
    const destination = {
      exchange: "ARGENTINA",
      asset: "ARS",
      destination: cbu,
      recipientName: "GOMEZ MARIA",
      recipientLegalId: "27*******41",
      accountType: "CBU",
    };

    function lookup(
      {
        user = mantecaUser as Awaited<ReturnType<typeof manteca.getUser>>,
        found = destination as Awaited<ReturnType<typeof manteca.getDestination>>,
      } = {},
      key = cbu,
    ) {
      vi.spyOn(manteca, "getUser").mockResolvedValueOnce(user);
      vi.spyOn(manteca, "getDestination").mockResolvedValueOnce(found);
      return appClient.to.$get({ query: { currency: "ARS", key } }, { headers: { "test-credential-id": "ramp-test" } });
    }

    it("returns the holder of an account held by someone else", async () => {
      const getAccount = vi.spyOn(persona, "getAccount");

      const response = await lookup();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ name: "GOMEZ MARIA", legalId: "27*******41" });
      expect(manteca.getDestination).toHaveBeenCalledExactlyOnceWith(cbu, "ARGENTINA");
      expect(getAccount).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it("trims the key", async () => {
      const response = await lookup({}, ` ${cbu} `);

      expect(response.status).toBe(200);
      expect(manteca.getDestination).toHaveBeenCalledExactlyOnceWith(cbu, "ARGENTINA");
    });

    it.each([
      ["unknown", null],
      ["not in ars", { ...destination, asset: "USD" }],
      ["without a holder name", { ...destination, recipientName: undefined }],
      ["without a holder tax id", { ...destination, recipientLegalId: undefined }],
    ])("returns invalid key for a key %s", async (_, found) => {
      const response = await lookup({ found });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "invalid key" });
    });

    it.each([
      ["without a manteca user", null],
      ["for an onboarding manteca user", { ...mantecaUser, status: "ONBOARDING" as const }],
    ])("returns not active %s before reading the key", async (_, user) => {
      const response = await lookup({ user });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "not active" });
      expect(manteca.getDestination).not.toHaveBeenCalled();
    });

    it.each([
      ["BRL", "COLOMBIA"],
      ["COP", "BRAZIL"],
      ["ARS", "BRAZIL"],
    ] as const)("returns not supported for %s to a user in %s", async (currency, exchange) => {
      vi.spyOn(manteca, "getUser").mockResolvedValueOnce({ ...mantecaUser, exchange });
      const getDestination = vi.spyOn(manteca, "getDestination");

      const response = await appClient.to.$get(
        { query: { currency, key: { ARS: cbu, BRL: "12345678909", COP: "@alias" }[currency] } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "not supported" });
      expect(getDestination).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    describe.each([
      {
        currency: "BRL",
        exchange: "BRAZIL",
        typed: " 123.456.789-09 ",
        key: "12345678909",
        found: { accountType: "PIX", recipientName: "Maria Silva", recipientLegalId: "***.456.789-**" },
      },
      {
        currency: "COP",
        exchange: "COLOMBIA",
        typed: "@Maria01",
        key: "@Maria01",
        found: { accountType: "BREB", recipientName: "Maria Gomez", recipientLegalId: "10******78" },
      },
    ] as const)("in $currency", ({ currency, exchange, typed, key, found }) => {
      const resolved = { exchange, asset: currency, destination: key, ...found };

      function get(result: Awaited<ReturnType<typeof manteca.getDestination>> = resolved) {
        vi.spyOn(manteca, "getUser").mockResolvedValueOnce({ ...mantecaUser, exchange });
        vi.spyOn(manteca, "getDestination").mockResolvedValueOnce(result);
        return appClient.to.$get(
          { query: { currency, key: typed } },
          { headers: { "test-credential-id": "ramp-test" } },
        );
      }

      it("returns the holder of the compacted key", async () => {
        const response = await get();

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          name: found.recipientName,
          legalId: found.recipientLegalId,
        });
        expect(manteca.getDestination).toHaveBeenCalledExactlyOnceWith(key, exchange);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns invalid key for a key manteca resolves in another currency", async () => {
        const response = await get({ ...resolved, exchange: "ARGENTINA", asset: "ARS" });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "invalid key" });
        expect(captureException).not.toHaveBeenCalled();
      });
    });

    it("returns not supported for a user outside argentina", async () => {
      const response = await lookup({ user: { ...mantecaUser, exchange: "BRAZIL" } });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "not supported" });
      expect(manteca.getDestination).not.toHaveBeenCalled();
    });

    it("returns no credential for an unknown credential", async () => {
      const getUser = vi.spyOn(manteca, "getUser");
      const getDestination = vi.spyOn(manteca, "getDestination");

      const response = await appClient.to.$get(
        { query: { currency: "ARS", key: cbu } },
        { headers: { "test-credential-id": "non-existent" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "no credential" });
      expect(getUser).not.toHaveBeenCalled();
      expect(getDestination).not.toHaveBeenCalled();
    });

    it("returns no kyc without kyc before reading the user", async () => {
      const getUser = vi.spyOn(manteca, "getUser");
      const getDestination = vi.spyOn(manteca, "getDestination");
      await database.update(credentials).set({ pandaId: null }).where(eq(credentials.id, "ramp-bridge"));
      onTestFinished(async () => {
        await database.update(credentials).set({ pandaId: "bridgePandaId" }).where(eq(credentials.id, "ramp-bridge"));
      });

      const response = await appClient.to.$get(
        { query: { currency: "ARS", key: cbu } },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "no kyc" });
      expect(getUser).not.toHaveBeenCalled();
      expect(getDestination).not.toHaveBeenCalled();
    });

    it("looks up the key with kyc on the other deployment", async () => {
      vi.spyOn(manteca, "getUser").mockResolvedValueOnce(mantecaUser);
      vi.spyOn(manteca, "getDestination").mockResolvedValueOnce(destination);
      await database
        .update(credentials)
        .set({ pandaId: null, otherPandaId: "otherPandaId" })
        .where(eq(credentials.id, "ramp-bridge"));
      onTestFinished(async () => {
        await database
          .update(credentials)
          .set({ pandaId: "bridgePandaId", otherPandaId: null })
          .where(eq(credentials.id, "ramp-bridge"));
      });

      const response = await appClient.to.$get(
        { query: { currency: "ARS", key: cbu } },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ name: "GOMEZ MARIA", legalId: "27*******41" });
    });

    it("returns not supported for a business account", async () => {
      const getUser = vi.spyOn(manteca, "getUser");
      await setBridgeCredential({ salt: business });

      const response = await appClient.to.$get(
        { query: { currency: "ARS", key: cbu } },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "not supported" });
      expect(getUser).not.toHaveBeenCalled();
    });

    it("fails when the key lookup fails", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.spyOn(manteca, "getUser").mockResolvedValueOnce(mantecaUser);
      vi.spyOn(manteca, "getDestination").mockRejectedValueOnce(new Error("timeout"));

      const response = await appClient.to.$get(
        { query: { currency: "ARS", key: cbu } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(500);
    });

    it.each([
      ["a malformed key", { currency: "ARS", key: "x" }],
      ["a malformed pix key", { currency: "BRL", key: "x" }],
      ["a malformed bre-b key", { currency: "COP", key: "x" }],
      ["a currency manteca can't pay out", { currency: "USD", key: cbu }],
      ["no currency", { key: cbu }],
    ])("returns bad request for %s", async (_, query) => {
      const getDestination = vi.spyOn(manteca, "getDestination");

      const response = await appClient.to.$get(
        { query: query as { currency: "ARS"; key: string } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "bad request" });
      expect(getDestination).not.toHaveBeenCalled();
      expect(captureNodeException).toHaveBeenCalledExactlyOnceWith(new Error("bad request"), {
        fingerprint: ["{{ default }}", "bad request"],
        contexts: { validation: expect.objectContaining({ success: false }) as unknown },
      });
    });
  });

  describe("pay", () => {
    const settlement = parse(Address, padHex("0x5e7", { size: 20 }));
    const code = "8d0f05d6-fb17-4adc-8003-de9a0ec9c77a";
    const [paid, reverted, unlocked] = fixture.filter(({ args }) => isAddressEqual(args.sender, account));
    const other = fixture.find(({ args }) =>
      isAddressEqual(
        args.sender,
        deriveAddress(exaAccountFactoryAddress, { x: padHex(privateKeyToAddress(padHex("0xa11"))), y: zeroHash }),
      ),
    );
    if (!paid || !reverted || !unlocked || !other) throw new Error("missing fixture operations");
    const { userOpHash } = paid.args;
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
      return appClient.pay.$post(
        { json: { pay: "qr3" } },
        { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
      );
    }

    it("returns 400 for no credential", async () => {
      const response = await appClient.pay.$post(
        { json: { pay: "qr3" } },
        { headers: { "test-credential-id": "non-existent" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "no credential" });
    });

    describe("availability", () => {
      const ar = "ARS";
      const br = "BRL";

      it("returns 400 for no credential", async () => {
        const getPayCountries = vi.spyOn(manteca, "getPayCountries");
        const getAccount = vi.spyOn(persona, "getAccount");
        const response = await appClient.pay.$get({}, { headers: { "test-credential-id": "non-existent" } });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no credential" });
        expect(getPayCountries).not.toHaveBeenCalled();
        expect(getAccount).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("fails when the persona read fails", async () => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR"]);
        vi.spyOn(persona, "getAccount").mockRejectedValueOnce(new Error("persona down"));

        const response = await appClient.pay.$get(
          {},
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(500);
      });

      it("fails when the countries read fails", async () => {
        vi.spyOn(manteca, "getPayCountries").mockRejectedValueOnce(new Error("manteca down"));
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);

        const response = await appClient.pay.$get(
          {},
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(500);
      });

      it.each([
        ["argentina with an argentine id", "America/Argentina/Buenos_Aires", basicAccount, true, [ar, br]],
        ["a legacy argentine zone", "America/Buenos_Aires", basicAccount, true, [ar, br]],
        [
          "argentina with only an argentine passport",
          "America/Argentina/Cordoba",
          passportAccount,
          false,
          [br],
          "document",
        ],
        ["argentina with a brazilian id", "America/Argentina/Buenos_Aires", foreignAccount, true, [ar]],
        ["argentina with a foreign passport", "America/Argentina/Buenos_Aires", foreignPassportAccount, true, [ar, br]],
        ["brazil with only an argentine passport", "America/Sao_Paulo", passportAccount, true, [br]],
        ["brazil with an argentine id", "America/Sao_Paulo", basicAccount, true, [ar, br]],
        ["brazil with only a brazilian id", "America/Fortaleza", foreignAccount, false, [ar]],
        ["argentina with a brazilian license", "America/Argentina/Buenos_Aires", licenseAccount("cnh"), true, [ar]],
        ["brazil with a brazilian license", "America/Sao_Paulo", licenseAccount("cnh"), false, [ar]],
        [
          "argentina with a brazilian license without a cpf",
          "America/Argentina/Buenos_Aires",
          licenseAccount("529.982.247-26"),
          false,
          [],
          "document",
        ],
        [
          "argentina with an argentine license",
          "America/Argentina/Cordoba",
          licenseAccount("12.345.678", "AR"),
          true,
          [ar, br],
        ],
        ["brazil with an argentine license", "America/Sao_Paulo", licenseAccount("12345678", "AR"), true, [ar, br]],
        [
          "argentina with an argentine license without a national id number",
          "America/Argentina/Buenos_Aires",
          licenseAccount("1234567890", "AR"),
          false,
          [],
          "document",
        ],
        [
          "argentina with a foreign license",
          "America/Argentina/Buenos_Aires",
          licenseAccount("D1234567", "US"),
          false,
          [],
          "document",
        ],
        ["brazil with a foreign license", "America/Sao_Paulo", licenseAccount("D1234567", "US"), false, [], "document"],
        [
          "brazil without documents",
          "America/Sao_Paulo",
          {
            ...basicAccount,
            attributes: {
              ...basicAccount.attributes,
              fields: { ...basicAccount.attributes.fields, documents: { value: [] } },
            },
          },
          false,
          [],
          "document",
        ],
      ])("answers for %s", async (_, zone, personaAccount, available, currencies, step?: string) => {
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan).mockReturnValue({ setAttributes } as unknown as Span);
        onTestFinished(() => {
          vi.mocked(getActiveSpan).mockReset();
        });
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR", "BR"]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(personaAccount);
        vi.spyOn(persona, "getDocument").mockImplementation(licenseDocument);

        const response = await appClient.pay.$get(
          {},
          { headers: { "test-credential-id": "ramp-test", "time-zone": zone } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ available, currencies, ...(step && { step }) });
        expect(setAttributes).toHaveBeenCalledWith(
          expect.objectContaining({
            "pay.available": available,
            "pay.currencies": currencies.join(","),
            "pay.step": step,
          }),
        );
        expect(captureException).not.toHaveBeenCalled();
      });

      it("reads no license when an id pays", async () => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR", "BR"]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
          ...foreignAccount,
          attributes: {
            ...foreignAccount.attributes,
            fields: {
              ...foreignAccount.attributes.fields,
              documents: {
                value: [
                  ...foreignAccount.attributes.fields.documents.value,
                  ...licenseAccount("cnh").attributes.fields.documents.value,
                ],
              },
            },
          },
        });
        const getDocument = vi.spyOn(persona, "getDocument");

        const response = await appClient.pay.$get(
          {},
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ available: true, currencies: [ar] });
        expect(getDocument).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("reads no license when a passport pays", async () => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR", "BR"]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
          ...basicAccount,
          attributes: {
            ...basicAccount.attributes,
            fields: {
              ...basicAccount.attributes.fields,
              documents: {
                value: [
                  ...foreignPassportAccount.attributes.fields.documents.value,
                  ...licenseAccount("cnh").attributes.fields.documents.value,
                ],
              },
            },
          },
        });
        const getDocument = vi.spyOn(persona, "getDocument");

        const response = await appClient.pay.$get(
          {},
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ available: true, currencies: [ar, br] });
        expect(getDocument).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("fails when the license read fails", async () => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR", "BR"]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(licenseAccount("cnh"));
        vi.spyOn(persona, "getDocument").mockRejectedValueOnce(new Error("persona down"));

        const response = await appClient.pay.$get(
          {},
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(500);
      });

      it.each([
        ["a country where pay is not live", { "time-zone": "America/Lima" }],
        ["a zone without country", { "time-zone": "Etc/UTC" }],
        ["no time zone", {}],
      ])("is not available for %s", async (_, headers) => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR", "BR"]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);

        const response = await appClient.pay.$get({}, { headers: { "test-credential-id": "ramp-test", ...headers } });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ available: false, currencies: [ar, br] });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("lists the currency of every live country", async () => {
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan).mockReturnValue({ setAttributes } as unknown as Span);
        onTestFinished(() => {
          vi.mocked(getActiveSpan).mockReset();
        });
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR", "BR", "PE"]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);

        const response = await appClient.pay.$get(
          {},
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Lima" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ available: true, currencies: [ar, br, "PEN"] });
        expect(setAttributes).toHaveBeenCalledWith({
          "pay.available": true,
          "pay.country": "PE",
          "pay.currencies": "ARS,BRL,PEN",
          "pay.step": undefined,
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("is not available for a business account", async () => {
        await setBridgeCredential({ salt: business });
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan).mockReturnValue({ setAttributes } as unknown as Span);
        onTestFinished(() => {
          vi.mocked(getActiveSpan).mockReset();
        });
        const getPayCountries = vi.spyOn(manteca, "getPayCountries");
        const getAccount = vi.spyOn(persona, "getAccount");

        const response = await appClient.pay.$get(
          {},
          { headers: { "test-credential-id": "ramp-bridge", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ available: false, currencies: [] });
        expect(setAttributes).toHaveBeenCalledWith({
          "pay.available": false,
          "pay.country": "AR",
          "pay.exit": "business",
        });
        expect(getPayCountries).not.toHaveBeenCalled();
        expect(getAccount).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("is not available without kyc and calls no provider", async () => {
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan).mockReturnValue({ setAttributes } as unknown as Span);
        onTestFinished(() => {
          vi.mocked(getActiveSpan).mockReset();
        });
        await database.insert(credentials).values({
          id: "ramp-no-kyc",
          publicKey: new Uint8Array(hexToBytes(owner)),
          account: deriveAddress(factory, { x: padHex(privateKeyToAddress(padHex("0xca7d"))), y: zeroHash }),
          factory,
        });
        const getPayCountries = vi.spyOn(manteca, "getPayCountries");
        const getAccount = vi.spyOn(persona, "getAccount");

        const response = await appClient.pay.$get(
          {},
          { headers: { "test-credential-id": "ramp-no-kyc", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ available: false, currencies: [] });
        expect(setAttributes).toHaveBeenCalledWith({ "pay.available": false, "pay.country": "AR", "pay.exit": "kyc" });
        expect(getPayCountries).not.toHaveBeenCalled();
        expect(getAccount).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("calls the providers for kyc on the other tenant", async () => {
        await database.insert(credentials).values({
          id: "ramp-other-kyc",
          publicKey: new Uint8Array(hexToBytes(owner)),
          account: deriveAddress(factory, { x: padHex(privateKeyToAddress(padHex("0xca7e"))), y: zeroHash }),
          factory,
          otherPandaId: "ramp-other-kyc",
        });
        const getPayCountries = vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR", "BR", "PE"]);
        const getAccount = vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);

        const response = await appClient.pay.$get(
          {},
          { headers: { "test-credential-id": "ramp-other-kyc", "time-zone": "America/Lima" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ available: true, currencies: [ar, br, "PEN"] });
        expect(getPayCountries).toHaveBeenCalledOnce();
        expect(getAccount).toHaveBeenCalledWith("ramp-other-kyc", "pay");
        expect(captureException).not.toHaveBeenCalled();
      });

      it("is not available without a persona account", async () => {
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan).mockReturnValue({ setAttributes } as unknown as Span);
        onTestFinished(() => {
          vi.mocked(getActiveSpan).mockReset();
        });
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR"]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined

        const response = await appClient.pay.$get(
          {},
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ available: false, currencies: [] });
        expect(setAttributes).toHaveBeenCalledTimes(2);
        expect(setAttributes).toHaveBeenNthCalledWith(1, { "pay.exit": "no persona account" });
        expect(setAttributes).toHaveBeenNthCalledWith(2, {
          "pay.available": false,
          "pay.country": "AR",
          "pay.currencies": "",
          "pay.step": undefined,
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("asks for a document of an account verified without the current kyc fields", async () => {
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan).mockReturnValue({ setAttributes } as unknown as Span);
        onTestFinished(() => {
          vi.mocked(getActiveSpan).mockReset();
        });
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR"]);
        const {
          documents,
          privacy__policy, // cspell:ignore privacy__policy
          exa_card_tc,
          economic_activity,
          annual_salary,
          expected_monthly_volume,
          ...fields
        } = basicAccount.attributes.fields;
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            Response.json({ data: [{ ...basicAccount, attributes: { ...basicAccount.attributes, fields } }] }),
          );
        const getDocument = vi.spyOn(persona, "getDocument");

        const response = await appClient.pay.$get(
          {},
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ available: false, currencies: [], step: "document" });
        expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
          `${env.PERSONA_URL}/accounts?page[size]=1&filter[reference-id]=ramp-test`,
          expect.objectContaining({ method: "GET" }),
        );
        expect(setAttributes).toHaveBeenCalledExactlyOnceWith({
          "pay.available": false,
          "pay.country": "AR",
          "pay.currencies": "",
          "pay.step": "document",
        });
        expect(getDocument).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });
    });

    describe("document", () => {
      const headers = { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" };

      beforeEach(() => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValue(["AR", "BR"]);
        vi.spyOn(persona, "getAccount").mockResolvedValue(licenseAccount("D1234567", "US"));
      });

      it("returns 400 for no credential", async () => {
        const createInquiry = vi.spyOn(persona, "createInquiry");
        const resumeInquiry = vi.spyOn(persona, "resumeInquiry");

        const response = await appClient.pay.document.$post(
          {},
          { headers: { ...headers, "test-credential-id": "non-existent" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no credential" });
        expect(createInquiry).not.toHaveBeenCalled();
        expect(resumeInquiry).not.toHaveBeenCalled();
      });

      it("creates the id class inquiry", async () => {
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
        vi.spyOn(persona, "createInquiry").mockResolvedValueOnce({
          data: { id: "inq_pay", type: "inquiry", attributes: { status: "created", "reference-id": "ramp-test" } },
        });
        vi.spyOn(persona, "resumeInquiry").mockResolvedValueOnce({
          data: { id: "inq_pay", type: "inquiry" },
          meta: { "session-token": "token_pay" },
        });

        const response = await appClient.pay.document.$post({}, { headers });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ inquiryId: "inq_pay", sessionToken: "token_pay" });
        expect(persona.getLatestInquiry).toHaveBeenCalledExactlyOnceWith("ramp-test", PAY_TEMPLATE);
        expect(persona.createInquiry).toHaveBeenCalledExactlyOnceWith("ramp-test", PAY_TEMPLATE);
      });

      it("creates the inquiry for an account verified without the current kyc fields", async () => {
        vi.mocked(persona.getAccount).mockRestore();
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          Response.json({
            data: [
              {
                ...basicAccount,
                attributes: { ...basicAccount.attributes, fields: { name: basicAccount.attributes.fields.name } },
              },
            ],
          }),
        );
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
        vi.spyOn(persona, "createInquiry").mockResolvedValueOnce({
          data: { id: "inq_pay", type: "inquiry", attributes: { status: "created", "reference-id": "ramp-test" } },
        });
        vi.spyOn(persona, "resumeInquiry").mockResolvedValueOnce({
          data: { id: "inq_pay", type: "inquiry" },
          meta: { "session-token": "token_pay" },
        });

        const response = await appClient.pay.document.$post({}, { headers });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ inquiryId: "inq_pay", sessionToken: "token_pay" });
        expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
          `${env.PERSONA_URL}/accounts?page[size]=1&filter[reference-id]=ramp-test`,
          expect.objectContaining({ method: "GET" }),
        );
        expect(persona.createInquiry).toHaveBeenCalledExactlyOnceWith("ramp-test", PAY_TEMPLATE);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 400 without kyc", async () => {
        await database.insert(credentials).values({
          id: "ramp-document-no-kyc",
          publicKey: new Uint8Array(hexToBytes(owner)),
          account: deriveAddress(factory, { x: padHex(privateKeyToAddress(padHex("0xca8b"))), y: zeroHash }),
          factory,
        });
        const getAccount = vi.spyOn(persona, "getAccount");
        const getLatestInquiry = vi.spyOn(persona, "getLatestInquiry");
        const createInquiry = vi.spyOn(persona, "createInquiry");

        const response = await appClient.pay.document.$post(
          {},
          { headers: { ...headers, "test-credential-id": "ramp-document-no-kyc" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not needed" });
        expect(getAccount).not.toHaveBeenCalled();
        expect(getLatestInquiry).not.toHaveBeenCalled();
        expect(createInquiry).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("creates the inquiry with kyc on the other tenant", async () => {
        await database.insert(credentials).values({
          id: "ramp-document-other-kyc",
          publicKey: new Uint8Array(hexToBytes(owner)),
          account: deriveAddress(factory, { x: padHex(privateKeyToAddress(padHex("0xca8e"))), y: zeroHash }),
          factory,
          otherPandaId: "ramp-document-other-kyc",
        });
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
        vi.spyOn(persona, "createInquiry").mockResolvedValueOnce({
          data: {
            id: "inq_pay",
            type: "inquiry",
            attributes: { status: "created", "reference-id": "ramp-document-other-kyc" },
          },
        });
        vi.spyOn(persona, "resumeInquiry").mockResolvedValueOnce({
          data: { id: "inq_pay", type: "inquiry" },
          meta: { "session-token": "token_pay" },
        });

        const response = await appClient.pay.document.$post(
          {},
          { headers: { ...headers, "test-credential-id": "ramp-document-other-kyc" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ inquiryId: "inq_pay", sessionToken: "token_pay" });
        expect(persona.createInquiry).toHaveBeenCalledExactlyOnceWith("ramp-document-other-kyc", PAY_TEMPLATE);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("resumes a pending inquiry", async () => {
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValueOnce({
          id: "inq_open",
          type: "inquiry",
          attributes: { status: "pending", "reference-id": "ramp-test" },
        });
        const createInquiry = vi.spyOn(persona, "createInquiry");
        vi.spyOn(persona, "resumeInquiry").mockResolvedValueOnce({
          data: { id: "inq_open", type: "inquiry" },
          meta: { "session-token": "token_open" },
        });

        const response = await appClient.pay.document.$post({}, { headers });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ inquiryId: "inq_open", sessionToken: "token_open" });
        expect(createInquiry).not.toHaveBeenCalled();
      });

      it.each([
        ["completed", { status: "completed" as const }],
        ["in review", { status: "needs_review" as const }],
        ["just approved", { status: "approved" as const, "decisioned-at": new Date().toISOString() }],
      ])("answers pending while the inquiry is %s", async (_, attributes) => {
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValueOnce({
          id: "inq_done",
          type: "inquiry",
          attributes: { "reference-id": "ramp-test", ...attributes },
        });
        const createInquiry = vi.spyOn(persona, "createInquiry");

        const response = await appClient.pay.document.$post({}, { headers });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ code: "pending" });
        expect(createInquiry).not.toHaveBeenCalled();
      });

      it("creates a new inquiry when a failed one can be retried", async () => {
        const failed = {
          id: "inq_failed",
          type: "inquiry" as const,
          attributes: { status: "failed" as const, "reference-id": "ramp-test" },
        };
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValueOnce(failed);
        vi.spyOn(persona, "getFailedInquiries").mockResolvedValueOnce([failed]);
        vi.spyOn(persona, "createInquiry").mockResolvedValueOnce({
          data: { id: "inq_retry", type: "inquiry", attributes: { status: "created", "reference-id": "ramp-test" } },
        });
        vi.spyOn(persona, "resumeInquiry").mockResolvedValueOnce({
          data: { id: "inq_retry", type: "inquiry" },
          meta: { "session-token": "token_retry" },
        });

        const response = await appClient.pay.document.$post({}, { headers });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ inquiryId: "inq_retry", sessionToken: "token_retry" });
        expect(persona.createInquiry).toHaveBeenCalledExactlyOnceWith("ramp-test", PAY_TEMPLATE);
      });

      it("returns failed when the inquiry is declined", async () => {
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValueOnce({
          id: "inq_declined",
          type: "inquiry",
          attributes: { status: "declined", "reference-id": "ramp-test" },
        });
        const createInquiry = vi.spyOn(persona, "createInquiry");

        const response = await appClient.pay.document.$post({}, { headers });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "failed" });
        expect(createInquiry).not.toHaveBeenCalled();
      });

      it.each([
        ["a document pays", basicAccount],
        ["only brazilian documents in brazil", foreignAccount, "America/Sao_Paulo"],
      ])("returns not needed when %s", async (_, personaAccount, zone = "America/Argentina/Buenos_Aires") => {
        vi.spyOn(persona, "getAccount").mockResolvedValue(personaAccount);
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValueOnce({
          id: "inq_approved",
          type: "inquiry",
          attributes: { status: "approved", "reference-id": "ramp-test" },
        });
        const createInquiry = vi.spyOn(persona, "createInquiry");

        const response = await appClient.pay.document.$post({}, { headers: { ...headers, "time-zone": zone } });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not needed" });
        expect(createInquiry).not.toHaveBeenCalled();
      });

      it("fails when the countries read fails", async () => {
        vi.spyOn(manteca, "getPayCountries").mockReset().mockRejectedValueOnce(new Error("manteca down"));
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const createInquiry = vi.spyOn(persona, "createInquiry");
        const resumeInquiry = vi.spyOn(persona, "resumeInquiry");

        const response = await appClient.pay.document.$post({}, { headers });

        expect(response.status).toBe(500);
        expect(createInquiry).not.toHaveBeenCalled();
        expect(resumeInquiry).not.toHaveBeenCalled();
      });

      it("fails when the account read fails", async () => {
        vi.spyOn(persona, "getAccount").mockReset().mockRejectedValueOnce(new Error("persona down"));
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const createInquiry = vi.spyOn(persona, "createInquiry");
        const resumeInquiry = vi.spyOn(persona, "resumeInquiry");

        const response = await appClient.pay.document.$post({}, { headers });

        expect(response.status).toBe(500);
        expect(createInquiry).not.toHaveBeenCalled();
        expect(resumeInquiry).not.toHaveBeenCalled();
      });

      it("fails when the inquiry read fails", async () => {
        vi.spyOn(persona, "getLatestInquiry").mockRejectedValueOnce(new Error("persona down"));
        const createInquiry = vi.spyOn(persona, "createInquiry");

        const response = await appClient.pay.document.$post({}, { headers });

        expect(response.status).toBe(500);
        expect(createInquiry).not.toHaveBeenCalled();
      });

      it("returns failed when the inquiry can't be retried", async () => {
        const failed = {
          id: "inq_failed",
          type: "inquiry" as const,
          attributes: { status: "failed" as const, "reference-id": "ramp-test" },
        };
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValueOnce(failed);
        vi.spyOn(persona, "getFailedInquiries").mockResolvedValueOnce([failed, failed, failed]);
        const createInquiry = vi.spyOn(persona, "createInquiry");

        const response = await appClient.pay.document.$post({}, { headers });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "failed" });
        expect(createInquiry).not.toHaveBeenCalled();
      });

      it("returns 400 for a business account", async () => {
        await setBridgeCredential({ salt: business });
        vi.spyOn(persona, "getLatestInquiry").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const createInquiry = vi.spyOn(persona, "createInquiry");

        const response = await appClient.pay.document.$post(
          {},
          { headers: { ...headers, "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not supported" });
        expect(createInquiry).not.toHaveBeenCalled();
      });
    });

    describe("lock", () => {
      const userOp = {
        sender: account,
        nonce: "0x65786100000000008d0f05d6fb174adc8003de9a0ec9c77a0000000000000000",
        initCode: "0x",
        callData: "0xca1d",
        callGasLimit: "0x1",
        verificationGasLimit: "0x2",
        preVerificationGas: "0x3",
        maxFeePerGas: "0x4",
        maxPriorityFeePerGas: "0x5",
        paymasterAndData: "0x9a",
        signature: "0x",
      } as const;

      beforeEach(() => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValue(["AR", "BR"]);
        vi.spyOn(manteca, "getMinimum").mockResolvedValue("0.1");
        vi.spyOn(manteca, "getSettlements").mockResolvedValue({});
      });

      it("returns 400 for a business account", async () => {
        await setBridgeCredential({ salt: business });
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan).mockReturnValue({ setAttributes } as unknown as Span);
        onTestFinished(() => {
          vi.mocked(getActiveSpan).mockReset();
        });
        const getAccount = vi.spyOn(persona, "getAccount");
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not supported" });
        expect(setAttributes).toHaveBeenLastCalledWith({ "pay.exit": "not supported" });
        expect(getAccount).not.toHaveBeenCalled();
        expect(lockPayment).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("reads the minimum and the settlements before the lock answers", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        const getMinimum = vi.spyOn(manteca, "getMinimum");
        const getSettlements = vi.spyOn(manteca, "getSettlements").mockRejectedValueOnce(new Error("company"));
        const lockPayment = vi.spyOn(manteca, "lockPayment").mockImplementationOnce(async () => {
          await Promise.resolve();
          expect(getMinimum).toHaveBeenCalledExactlyOnceWith();
          expect(getSettlements).toHaveBeenCalledExactlyOnceWith();
          return lock;
        });
        vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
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
        expect(lockPayment).toHaveBeenCalledOnce();
        expect(getMinimum).toHaveBeenCalledTimes(2);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("answers the lock with the user operation that pays it", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce(lock);
        vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);
        buildUserOp.mockResolvedValueOnce(userOp);
        const ended: Span[] = [];
        const off = getClient()?.on("spanEnd", (span) => ended.push(span));

        const response = await appClient.pay.$post(
          { json: { pay: "qr3", userOp: true } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );
        off?.();

        expect(response.status).toBe(200);
        expect(ended.map((span) => spanToJSON(span)).filter(({ op }) => op === "pay.userOp")).toMatchObject([
          {
            description: "pay userOp",
            op: "pay.userOp",
            data: expect.objectContaining({ "pay.code": code }) as unknown,
          },
        ]);
        const paying = {
          code,
          nonceKey: "0x65786100000000008d0f05d6fb174adc8003de9a0ec9c77a",
          amount: "2.44921774",
          expireAt: lock.expireAt,
          recipient: "Ricardo Fort",
          receiver: settlement,
          asset: "ARS",
          assetAmount: "1706.37",
        };
        expect(prepareUserOp).toHaveBeenCalledExactlyOnceWith("ramp-test", account, expect.any(Promise));
        expect(buildUserOp).toHaveBeenCalledExactlyOnceWith(paying);
        await expect(response.json()).resolves.toStrictEqual({
          ...paying,
          operations: [{ chainId: chain.id, receiver: settlement, amount: paying.amount, userOp }],
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("waits for the user operation however long it takes", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce(lock);
        vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

        try {
          buildUserOp.mockReturnValueOnce(
            new Promise((resolve) => {
              setTimeout(() => resolve(userOp), 5000);
            }),
          );
          const pending = appClient.pay.$post(
            { json: { pay: "qr3", userOp: true } },
            { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
          );
          await vi.waitFor(() => expect(buildUserOp).toHaveBeenCalledOnce());
          await vi.advanceTimersByTimeAsync(5000);
          const response = await pending;

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toMatchObject({ code, operations: [{ userOp }] });
          expect(captureException).not.toHaveBeenCalled();
        } finally {
          vi.useRealTimers();
        }
      });

      it.each([new Error("paymaster"), "paymaster"])(
        "answers the lock alone when the user operation fails with %s",
        async (error) => {
          vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
          vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce(lock);
          vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);
          buildUserOp.mockRejectedValueOnce(error);

          const response = await appClient.pay.$post(
            { json: { pay: "qr3", userOp: true } },
            { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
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
          expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
            level: "error",
            contexts: { pay: { code } },
          });
        },
      );

      it.each(["pay userOp undeployed", "pay userOp nonce used", "pay userOp insufficient"])(
        "answers the lock alone and reports %s",
        async (message) => {
          vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
          vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce(lock);
          vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);
          const error = new Error(message);
          buildUserOp.mockRejectedValueOnce(error);

          const response = await appClient.pay.$post(
            { json: { pay: "qr3", userOp: true } },
            { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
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
          expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
            level: "warning",
            fingerprint: [message],
            contexts: { pay: { code } },
          });
        },
      );

      it("answers the lock without a user operation when the device doesn't ask for one", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce(lock);
        vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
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
        expect(prepareUserOp).not.toHaveBeenCalled();
      });

      it("prepares the user operation before the lock answers", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "getSettlements").mockResolvedValue({ WALLET_ARG: [settlement] });
        vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);
        buildUserOp.mockRejectedValueOnce(new Error("pay userOp insufficient"));
        vi.spyOn(manteca, "lockPayment").mockImplementationOnce(() => {
          expect(prepareUserOp).toHaveBeenCalledOnce();
          expect(buildUserOp).not.toHaveBeenCalled();
          return Promise.resolve(lock);
        });

        const response = await appClient.pay.$post(
          { json: { pay: "qr3", userOp: true } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(200);
        await expect(vi.mocked(prepareUserOp).mock.calls[0]?.[2]).resolves.toBe(settlement);
        expect(buildUserOp).toHaveBeenCalledOnce();
      });

      it("leaves a missing first settlement to the build", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "getSettlements").mockResolvedValue({});
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce(lock);
        vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);
        buildUserOp.mockResolvedValueOnce(userOp);

        const response = await appClient.pay.$post(
          { json: { pay: "qr3", userOp: true } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({ receiver: settlement, operations: [{ userOp }] });
        await expect(vi.mocked(prepareUserOp).mock.calls[0]?.[2]).rejects.toThrow(new Error("missing settlement"));
        expect(captureException).not.toHaveBeenCalled();
      });

      it("prepares nothing for a payment refused before the lock", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3", userOp: true } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no persona account", country: "AR" });
        expect(prepareUserOp).not.toHaveBeenCalled();
        expect(lockPayment).not.toHaveBeenCalled();
      });

      it("reads the minimum again after a failed read", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        const getMinimum = vi.spyOn(manteca, "getMinimum").mockRejectedValueOnce(new Error("limits"));
        const lockPayment = vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce(lock);
        vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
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
        expect(lockPayment).toHaveBeenCalledOnce();
        expect(getMinimum).toHaveBeenCalledTimes(2);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("locks with the persona dni as sender", async () => {
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan)
          .mockReturnValueOnce({ setAttributes } as unknown as Span)
          .mockReturnValueOnce({ setAttributes } as unknown as Span);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        const lockPayment = vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce(lock);
        const getMinimum = vi.spyOn(manteca, "getMinimum").mockResolvedValue("0.1");
        vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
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
        expect(getMinimum).toHaveBeenCalledTimes(2);
        expect(setAttributes).toHaveBeenCalledTimes(2);
        expect(setAttributes).toHaveBeenNthCalledWith(1, {
          "pay.country": "AR",
          "pay.input": undefined,
          "pay.qr.length": 3,
          "pay.qr.valid": false,
        });
        expect(setAttributes).toHaveBeenNthCalledWith(2, {
          "pay.code": code,
          "pay.asset": "ARS",
          "pay.amount": "1706.37",
          "pay.price": "696.70000000",
          "pay.usdc": "2.44921774",
          "pay.expiry": lock.expireAt,
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 400 for no credential", async () => {
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan).mockReturnValue({ setAttributes } as unknown as Span);
        onTestFinished(() => {
          vi.mocked(getActiveSpan).mockReset();
        });
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "non-existent", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no credential" });
        expect(setAttributes).toHaveBeenLastCalledWith({ "pay.exit": "no credential" });
        expect(lockPayment).not.toHaveBeenCalled();
      });

      it("returns 400 for a country where pay is not live", async () => {
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan).mockReturnValue({ setAttributes } as unknown as Span);
        onTestFinished(() => {
          vi.mocked(getActiveSpan).mockReset();
        });
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR"]);
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "pix" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Sao_Paulo" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not available" });
        expect(setAttributes).toHaveBeenLastCalledWith({ "pay.exit": "not available" });
        expect(lockPayment).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("locks a destination in any live country", async () => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValue(["AR", "BR", "PE"]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        const lockPayment = vi
          .spyOn(manteca, "lockPayment")
          .mockResolvedValueOnce({ ...lock, code: undefined, paymentAsset: "PEN" });

        const response = await appClient.pay.$post(
          { json: { pay: "yape" } }, // cspell:ignore yape
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Lima" } },
        );

        expect(response.status).toBe(206);
        await expect(response.json()).resolves.toStrictEqual({
          recipient: "Ricardo Fort",
          asset: "PEN",
          price: "696.70000000",
        });
        expect(lockPayment).toHaveBeenCalledOnce();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("locks a destination with a code in a new currency against its entity settlement", async () => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValue(["AR", "BR", "PE"]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        const lockPayment = vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, paymentAsset: "PEN" });
        vi.spyOn(manteca, "getMinimum").mockResolvedValue("0.1");
        const getSettlement = vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);

        const response = await appClient.pay.$post(
          { json: { pay: "yape" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Lima" } },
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
        expect(lockPayment).toHaveBeenCalledOnce();
        expect(getSettlement).toHaveBeenCalledWith("PEN");
        expect(captureException).not.toHaveBeenCalled();
      });

      it("answers not available before reading the persona account result in a zone where pay is not live", async () => {
        vi.spyOn(persona, "getAccount").mockRejectedValueOnce(new Error("persona down"));
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR"]);
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "pix" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Sao_Paulo" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not available" });
        expect(lockPayment).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("answers not available to a user without persona account in a zone where pay is not live", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR"]);

        const response = await appClient.pay.$post(
          { json: { pay: "pix" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Sao_Paulo" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not available" });
      });

      it("returns 400 for a destination in a country where manteca has payments disabled", async () => {
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan).mockReturnValue({ setAttributes } as unknown as Span);
        onTestFinished(() => {
          vi.mocked(getActiveSpan).mockReset();
        });
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "lockPayment").mockRejectedValueOnce(new Error("not supported currency"));

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "unsupported currency" });
        expect(setAttributes).toHaveBeenLastCalledWith({ "pay.exit": "unsupported currency" });
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        ["with", true],
        ["without", false],
      ])("returns 400 for a destination in a currency manteca hasn't enabled %s an active span", async (_, active) => {
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan).mockReturnValue(active ? ({ setAttributes } as unknown as Span) : undefined);
        onTestFinished(() => {
          vi.mocked(getActiveSpan).mockReset();
        });
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "lockPayment").mockRejectedValueOnce(new Error("not available"));

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "unsupported currency" });
        expect(setAttributes.mock.calls.at(-1)).toStrictEqual(
          active ? [{ "pay.exit": "currency not enabled" }] : undefined,
        );
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        ["a zone without country", { "time-zone": "Etc/UTC" }],
        ["an empty time zone", { "time-zone": "" }],
      ])("returns 400 for %s without reading providers", async (_, headers) => {
        const getAccount = vi.spyOn(persona, "getAccount");
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test", ...headers } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not available" });
        expect(getAccount).not.toHaveBeenCalled();
        expect(manteca.getPayCountries).not.toHaveBeenCalled();
        expect(lockPayment).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      describe("without time zone", () => {
        it("locks with the persona dni as sender", async () => {
          const setAttributes = vi.fn<Span["setAttributes"]>();
          vi.mocked(getActiveSpan)
            .mockReturnValueOnce({ setAttributes } as unknown as Span)
            .mockReturnValueOnce({ setAttributes } as unknown as Span);
          vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
          const lockPayment = vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce(lock);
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
            amount: "2.44921774",
            expireAt: lock.expireAt,
            recipient: "Ricardo Fort",
            receiver: settlement,
            asset: "ARS",
            assetAmount: "1706.37",
          });
          expect(lockPayment).toHaveBeenCalledExactlyOnceWith({
            paymentDestination: "qr3",
            against: "USDC",
            sender: { legalIdNationality: "AR", legalId: "30123456", name: "Jane", surname: "Doe" },
          });
          expect(setAttributes).toHaveBeenCalledTimes(2);
          expect(setAttributes).toHaveBeenNthCalledWith(1, {
            "pay.country": "AR",
            "pay.input": undefined,
            "pay.qr.length": 3,
            "pay.qr.valid": false,
          });
          expect(setAttributes).toHaveBeenNthCalledWith(2, {
            "pay.code": code,
            "pay.asset": "ARS",
            "pay.amount": "1706.37",
            "pay.price": "696.70000000",
            "pay.usdc": "2.44921774",
            "pay.expiry": lock.expireAt,
          });
          expect(captureException).not.toHaveBeenCalled();
        });

        it("locks in brazil with a foreign passport as sender", async () => {
          vi.spyOn(persona, "getAccount").mockResolvedValueOnce(foreignPassportAccount);
          const lockPayment = vi
            .spyOn(manteca, "lockPayment")
            .mockResolvedValueOnce({ ...lock, code: undefined, paymentAsset: "BRL" });

          const response = await appClient.pay.$post(
            { json: { pay: "pix" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(206);
          await expect(response.json()).resolves.toStrictEqual({
            recipient: "Ricardo Fort",
            asset: "BRL",
            price: "696.70000000",
          });
          expect(lockPayment).toHaveBeenCalledExactlyOnceWith({
            paymentDestination: "pix",
            against: "USDC",
            sender: { legalIdNationality: "PT", legalId: "P1234567", name: "Jane", surname: "Doe" },
          });
          expect(captureException).not.toHaveBeenCalled();
        });

        it("returns 400 for a brazilian id in brazil", async () => {
          vi.spyOn(persona, "getAccount").mockResolvedValueOnce(foreignAccount);
          const lockPayment = vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, paymentAsset: "BRL" });
          const getSettlement = vi.spyOn(manteca, "getSettlement");

          const response = await appClient.pay.$post(
            { json: { pay: "pix" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code: "no document", asset: "BRL", country: "AR" });
          expect(lockPayment).toHaveBeenCalledExactlyOnceWith({
            paymentDestination: "pix",
            against: "USDC",
            sender: { legalIdNationality: "BR", legalId: "30123456", name: "Jane", surname: "Doe" },
          });
          expect(getSettlement).not.toHaveBeenCalled();
          expect(captureException).not.toHaveBeenCalled();
        });

        it("rejects a brazilian id before the lock of a pix qr, as released apps expect", async () => {
          vi.spyOn(persona, "getAccount").mockResolvedValueOnce(foreignAccount);
          const lockPayment = vi.spyOn(manteca, "lockPayment");
          const setAttributes = vi.fn<Span["setAttributes"]>();
          vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttributes } as unknown as Span);

          const response = await appClient.pay.$post(
            { json: { pay: "00020153039865802BR5912Ricardo Fort6304E1D1" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code: "payer rejected", asset: "BRL" });
          expect(lockPayment).not.toHaveBeenCalled();
          expect(setAttributes).toHaveBeenCalledTimes(2);
          expect(setAttributes).toHaveBeenNthCalledWith(1, {
            "pay.country": "AR",
            "pay.input": undefined,
            "pay.qr.length": 43,
            "pay.qr.valid": true,
            "pay.qr.open": true,
            "pay.qr.currency": "BRL",
            "pay.qr.currencyCode": "986",
          });
          expect(setAttributes).toHaveBeenNthCalledWith(2, { "pay.exit": "payer rejected" });
          expect(captureException).not.toHaveBeenCalled();
        });

        it("returns no document before the lock when no document fits the qr's country", async () => {
          vi.spyOn(manteca, "getPayCountries").mockResolvedValue(["AR", "BR"]);
          vi.spyOn(persona, "getAccount").mockResolvedValueOnce(passportAccount);
          const lockPayment = vi.spyOn(manteca, "lockPayment");

          const response = await appClient.pay.$post(
            { json: { pay: "00020153030325802AR5912Ricardo Fort63045C2D" } },
            { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Sao_Paulo" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code: "no document", asset: "ARS", country: "BR" });
          expect(lockPayment).not.toHaveBeenCalled();
          expect(captureException).not.toHaveBeenCalled();
        });

        it("reports a failed license read that can't help before the lock", async () => {
          const error = new Error("persona down");
          vi.spyOn(manteca, "getPayCountries").mockResolvedValue(["AR", "BR"]);
          vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
            ...basicAccount,
            attributes: {
              ...basicAccount.attributes,
              fields: {
                ...basicAccount.attributes.fields,
                documents: {
                  value: [
                    { value: { ...passport.value, id_issuing_country: { value: "BR" } } },
                    ...licenseAccount("cnh").attributes.fields.documents.value,
                  ],
                },
              },
            },
          });
          const getDocument = vi.spyOn(persona, "getDocument").mockRejectedValueOnce(error);
          const lockPayment = vi.spyOn(manteca, "lockPayment");

          const response = await appClient.pay.$post(
            { json: { pay: "00020153039865802BR5912Ricardo Fort6304E1D1" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code: "payer rejected", asset: "BRL" });
          expect(getDocument).toHaveBeenCalledExactlyOnceWith("doc_cnh");
          expect(lockPayment).not.toHaveBeenCalled();
          expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "warning" });
        });

        it("locks a qr that states the currency of a country where pay is not live", async () => {
          vi.spyOn(manteca, "getPayCountries").mockResolvedValue(["AR"]);
          vi.spyOn(persona, "getAccount").mockResolvedValueOnce(foreignAccount);
          const lockPayment = vi
            .spyOn(manteca, "lockPayment")
            .mockResolvedValueOnce({ ...lock, code: undefined, paymentAsset: "BRL" });

          const response = await appClient.pay.$post(
            { json: { pay: "00020153039865802BR5912Ricardo Fort6304E1D1" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code: "not available", asset: "BRL" });
          expect(lockPayment).toHaveBeenCalledExactlyOnceWith({
            paymentDestination: "00020153039865802BR5912Ricardo Fort6304E1D1",
            against: "USDC",
            sender: { legalIdNationality: "BR", legalId: "30123456", name: "Jane", surname: "Doe" },
          });
          expect(captureException).not.toHaveBeenCalled();
        });

        it("returns 400 for a destination in a country where pay is not live", async () => {
          const setAttributes = vi.fn<Span["setAttributes"]>();
          vi.mocked(getActiveSpan).mockReturnValue({ setAttributes } as unknown as Span);
          onTestFinished(() => {
            vi.mocked(getActiveSpan).mockReset();
          });
          vi.spyOn(manteca, "getPayCountries").mockResolvedValue(["AR"]);
          vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
          const lockPayment = vi
            .spyOn(manteca, "lockPayment")
            .mockResolvedValueOnce({ ...lock, code: undefined, paymentAsset: "BRL" });

          const response = await appClient.pay.$post(
            { json: { pay: "pix" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code: "not available", asset: "BRL" });
          expect(setAttributes).toHaveBeenLastCalledWith({ "pay.exit": "not available" });
          expect(lockPayment).toHaveBeenCalledExactlyOnceWith({
            paymentDestination: "pix",
            against: "USDC",
            sender: { legalIdNationality: "AR", legalId: "30123456", name: "Jane", surname: "Doe" },
          });
          expect(captureException).not.toHaveBeenCalled();
        });

        it("locks with the persona dni over a newer foreign id", async () => {
          vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
            ...basicAccount,
            attributes: {
              ...basicAccount.attributes,
              fields: {
                ...basicAccount.attributes.fields,
                documents: {
                  value: [
                    ...basicAccount.attributes.fields.documents.value,
                    {
                      value: {
                        id_class: { value: "id" },
                        id_number: { value: "UY123" },
                        id_issuing_country: { value: "UY" },
                        id_document_id: { value: "doc_uy" },
                      },
                    },
                  ],
                },
              },
            },
          });
          const lockPayment = vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, code: undefined });

          const response = await appClient.pay.$post(
            { json: { pay: "qr3" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(206);
          await expect(response.json()).resolves.toStrictEqual({
            recipient: "Ricardo Fort",
            asset: "ARS",
            price: "696.70000000",
          });
          expect(lockPayment).toHaveBeenCalledExactlyOnceWith({
            paymentDestination: "qr3",
            against: "USDC",
            sender: { legalIdNationality: "AR", legalId: "30123456", name: "Jane", surname: "Doe" },
          });
          expect(captureException).not.toHaveBeenCalled();
        });
      });

      it("returns 400 for a brazilian id in brazil", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(foreignAccount);
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "pix" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Sao_Paulo" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no document", country: "BR" });
        expect(lockPayment).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("locks in brazil with a foreign passport as sender", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(foreignPassportAccount);
        const lockPayment = vi
          .spyOn(manteca, "lockPayment")
          .mockResolvedValueOnce({ ...lock, code: undefined, paymentAsset: "BRL" });

        const response = await appClient.pay.$post(
          { json: { pay: "pix" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Sao_Paulo" } },
        );

        expect(response.status).toBe(206);
        await expect(response.json()).resolves.toStrictEqual({
          recipient: "Ricardo Fort",
          asset: "BRL",
          price: "696.70000000",
        });
        expect(lockPayment).toHaveBeenCalledWith({
          paymentDestination: "pix",
          against: "USDC",
          sender: { legalIdNationality: "PT", legalId: "P1234567", name: "Jane", surname: "Doe" },
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("locks in argentina with an argentine license as sender", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(argentineLicense);
        const lockPayment = vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, code: undefined });

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(206);
        expect(lockPayment).toHaveBeenCalledExactlyOnceWith({
          paymentDestination: "qr3",
          against: "USDC",
          sender: { legalIdNationality: "AR", legalId: "12345678", name: "Jane", surname: "Doe" },
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("locks in argentina with the cpf of a brazilian license as sender", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(licenseAccount("cnh"));
        const getDocument = vi.spyOn(persona, "getDocument").mockImplementation(licenseDocument);
        const lockPayment = vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, code: undefined });

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(206);
        expect(getDocument).toHaveBeenCalledExactlyOnceWith("doc_cnh");
        expect(lockPayment).toHaveBeenCalledExactlyOnceWith({
          paymentDestination: "qr3",
          against: "USDC",
          sender: { legalIdNationality: "BR", legalId: "52998224725", name: "Jane", surname: "Doe" },
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("locks a pix with the cpf of a brazilian license, then with the passport", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
          ...basicAccount,
          attributes: {
            ...basicAccount.attributes,
            fields: {
              ...basicAccount.attributes.fields,
              documents: {
                value: [
                  ...foreignPassportAccount.attributes.fields.documents.value,
                  ...licenseAccount("cnh").attributes.fields.documents.value,
                ],
              },
            },
          },
        });
        const getDocument = vi.spyOn(persona, "getDocument").mockImplementation(licenseDocument);
        const lockPayment = vi
          .spyOn(manteca, "lockPayment")
          .mockResolvedValueOnce({
            ...lock,
            code: "00000000-0000-4000-8000-000000000000",
            paymentAgainstAmount: "9",
            paymentAsset: "BRL",
          })
          .mockResolvedValueOnce({
            ...lock,
            paymentAsset: "BRL",
            sender: { legalId: "P1234567", exchange: null },
          });
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");
        vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);

        const setAttributes = vi.fn<Span["setAttributes"]>();
        for (let call = 0; call < 4; call++) {
          vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttributes } as unknown as Span);
        }

        const response = await appClient.pay.$post(
          { json: { pay: "pix" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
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
        expect(getDocument).toHaveBeenCalledExactlyOnceWith("doc_cnh");
        expect(lockPayment).toHaveBeenCalledTimes(2);
        expect(lockPayment).toHaveBeenNthCalledWith(1, {
          paymentDestination: "pix",
          against: "USDC",
          sender: { legalIdNationality: "BR", legalId: "52998224725", name: "Jane", surname: "Doe" },
        });
        expect(lockPayment).toHaveBeenNthCalledWith(2, {
          paymentDestination: "pix",
          against: "USDC",
          sender: { legalIdNationality: "PT", legalId: "P1234567", name: "Jane", surname: "Doe" },
        });
        expect(setAttributes).toHaveBeenCalledTimes(4);
        expect(setAttributes).toHaveBeenNthCalledWith(1, {
          "pay.country": "AR",
          "pay.input": undefined,
          "pay.qr.length": 3,
          "pay.qr.valid": false,
        });
        expect(setAttributes).toHaveBeenNthCalledWith(2, {
          "pay.code": "00000000-0000-4000-8000-000000000000",
          "pay.asset": "BRL",
          "pay.amount": "1706.37",
          "pay.price": "696.70000000",
          "pay.usdc": "9",
          "pay.expiry": lock.expireAt,
        });
        expect(setAttributes).toHaveBeenNthCalledWith(3, { "pay.relock": "00000000-0000-4000-8000-000000000000" });
        expect(setAttributes).toHaveBeenNthCalledWith(4, {
          "pay.code": code,
          "pay.asset": "BRL",
          "pay.amount": "1706.37",
          "pay.price": "696.70000000",
          "pay.usdc": "2.44921774",
          "pay.expiry": lock.expireAt,
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("locks with the passport when the license read fails", async () => {
        const error = new Error("persona down");
        vi.spyOn(manteca, "getPayCountries").mockResolvedValue(["AR", "PE"]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
          ...basicAccount,
          attributes: {
            ...basicAccount.attributes,
            fields: {
              ...basicAccount.attributes.fields,
              documents: {
                value: [
                  ...foreignPassportAccount.attributes.fields.documents.value,
                  ...licenseAccount("cnh").attributes.fields.documents.value,
                ],
              },
            },
          },
        });
        vi.spyOn(persona, "getDocument").mockRejectedValueOnce(error);
        const lockPayment = vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, code: undefined });

        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan)
          .mockReturnValueOnce({ setAttributes } as unknown as Span)
          .mockReturnValueOnce({ setAttributes } as unknown as Span);

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(206);
        await expect(response.json()).resolves.toStrictEqual({
          recipient: "Ricardo Fort",
          asset: "ARS",
          price: "696.70000000",
        });
        expect(lockPayment).toHaveBeenCalledExactlyOnceWith({
          paymentDestination: "qr3",
          against: "USDC",
          sender: { legalIdNationality: "PT", legalId: "P1234567", name: "Jane", surname: "Doe" },
        });
        expect(setAttributes).toHaveBeenCalledTimes(2);
        expect(setAttributes).toHaveBeenNthCalledWith(1, {
          "pay.country": "AR",
          "pay.input": undefined,
          "pay.qr.length": 3,
          "pay.qr.valid": false,
        });
        expect(setAttributes).toHaveBeenNthCalledWith(2, {
          "pay.code": undefined,
          "pay.asset": "ARS",
          "pay.amount": "1706.37",
          "pay.price": "696.70000000",
          "pay.usdc": "2.44921774",
          "pay.expiry": lock.expireAt,
        });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "warning" });
      });

      it.each([
        ["pix isn't live", ["AR", "PE"], "PT"],
        ["no document fits every live country", ["AR", "BR"], "BR"],
      ] as const)("locks with the cpf of a brazilian license before a passport when %s", async (_, live, issuer) => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValue([...live]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
          ...basicAccount,
          attributes: {
            ...basicAccount.attributes,
            fields: {
              ...basicAccount.attributes.fields,
              documents: {
                value: [
                  {
                    value: {
                      id_class: { value: "pp" },
                      id_number: { value: "P1234567" },
                      id_issuing_country: { value: issuer },
                      id_document_id: { value: "doc_pp" },
                    },
                  },
                  ...licenseAccount("cnh").attributes.fields.documents.value,
                ],
              },
            },
          },
        });
        const getDocument = vi.spyOn(persona, "getDocument").mockImplementation(licenseDocument);
        const lockPayment = vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, code: undefined });

        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan)
          .mockReturnValueOnce({ setAttributes } as unknown as Span)
          .mockReturnValueOnce({ setAttributes } as unknown as Span);

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(206);
        await expect(response.json()).resolves.toStrictEqual({
          recipient: "Ricardo Fort",
          asset: "ARS",
          price: "696.70000000",
        });
        expect(getDocument).toHaveBeenCalledExactlyOnceWith("doc_cnh");
        expect(lockPayment).toHaveBeenCalledExactlyOnceWith({
          paymentDestination: "qr3",
          against: "USDC",
          sender: { legalIdNationality: "BR", legalId: "52998224725", name: "Jane", surname: "Doe" },
        });
        expect(setAttributes).toHaveBeenCalledTimes(2);
        expect(setAttributes).toHaveBeenNthCalledWith(1, {
          "pay.country": "AR",
          "pay.input": undefined,
          "pay.qr.length": 3,
          "pay.qr.valid": false,
        });
        expect(setAttributes).toHaveBeenNthCalledWith(2, {
          "pay.code": undefined,
          "pay.asset": "ARS",
          "pay.amount": "1706.37",
          "pay.price": "696.70000000",
          "pay.usdc": "2.44921774",
          "pay.expiry": lock.expireAt,
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("fails when the only document is a license that fails to read", async () => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValue(["AR", "BR"]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(licenseAccount("cnh"));
        const getDocument = vi.spyOn(persona, "getDocument").mockRejectedValueOnce(new Error("persona down"));
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(500);
        expect(getDocument).toHaveBeenCalledExactlyOnceWith("doc_cnh");
        expect(lockPayment).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("answers no document at the relock when the license could not fit", async () => {
        const error = new Error("persona down");
        vi.spyOn(manteca, "getPayCountries").mockResolvedValue(["AR", "BR"]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
          ...basicAccount,
          attributes: {
            ...basicAccount.attributes,
            fields: {
              ...basicAccount.attributes.fields,
              documents: {
                value: [
                  {
                    value: {
                      ...passport.value,
                      id_number: { value: "BBB123456" },
                      id_issuing_country: { value: "BR" },
                    },
                  },
                  ...licenseAccount("cnh").attributes.fields.documents.value,
                ],
              },
            },
          },
        });
        const getDocument = vi.spyOn(persona, "getDocument").mockRejectedValueOnce(error);
        const lockPayment = vi
          .spyOn(manteca, "lockPayment")
          .mockResolvedValueOnce({ ...lock, code: undefined, paymentAsset: "BRL" });

        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan)
          .mockReturnValueOnce({ setAttributes } as unknown as Span)
          .mockReturnValueOnce({ setAttributes } as unknown as Span)
          .mockReturnValueOnce({ setAttributes } as unknown as Span);

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no document", asset: "BRL", country: "AR" });
        expect(getDocument).toHaveBeenCalledExactlyOnceWith("doc_cnh");
        expect(lockPayment).toHaveBeenCalledExactlyOnceWith({
          paymentDestination: "qr3",
          against: "USDC",
          sender: { legalIdNationality: "BR", legalId: "BBB123456", name: "Jane", surname: "Doe" },
        });
        expect(setAttributes).toHaveBeenCalledTimes(3);
        expect(setAttributes).toHaveBeenNthCalledWith(1, {
          "pay.country": "AR",
          "pay.input": undefined,
          "pay.qr.length": 3,
          "pay.qr.valid": false,
        });
        expect(setAttributes).toHaveBeenNthCalledWith(2, {
          "pay.code": undefined,
          "pay.asset": "BRL",
          "pay.amount": "1706.37",
          "pay.price": "696.70000000",
          "pay.usdc": "2.44921774",
          "pay.expiry": lock.expireAt,
        });
        expect(setAttributes).toHaveBeenNthCalledWith(3, { "pay.exit": "no document" });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "warning" });
      });

      it("fails the relock when the license read failed", async () => {
        const error = new Error("persona down");
        vi.spyOn(manteca, "getPayCountries").mockResolvedValue(["AR", "PE"]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
          ...basicAccount,
          attributes: {
            ...basicAccount.attributes,
            fields: {
              ...basicAccount.attributes.fields,
              documents: { value: [passport, ...licenseAccount("cnh").attributes.fields.documents.value] },
            },
          },
        });
        const getDocument = vi.spyOn(persona, "getDocument").mockRejectedValueOnce(error);
        const lockPayment = vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, code: undefined });

        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan)
          .mockReturnValueOnce({ setAttributes } as unknown as Span)
          .mockReturnValueOnce({ setAttributes } as unknown as Span);

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Lima" } },
        );

        expect(response.status).toBe(500);
        expect(getDocument).toHaveBeenCalledExactlyOnceWith("doc_cnh");
        expect(lockPayment).toHaveBeenCalledExactlyOnceWith({
          paymentDestination: "qr3",
          against: "USDC",
          sender: { legalIdNationality: "AR", legalId: "AAA123456", name: "Jane", surname: "Doe" },
        });
        expect(setAttributes).toHaveBeenCalledTimes(2);
        expect(setAttributes).toHaveBeenNthCalledWith(1, {
          "pay.country": "PE",
          "pay.input": undefined,
          "pay.qr.length": 3,
          "pay.qr.valid": false,
        });
        expect(setAttributes).toHaveBeenNthCalledWith(2, {
          "pay.code": undefined,
          "pay.asset": "ARS",
          "pay.amount": "1706.37",
          "pay.price": "696.70000000",
          "pay.usdc": "2.44921774",
          "pay.expiry": lock.expireAt,
        });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "warning" });
      });

      it("fails before the lock when the license read failed for a qr that states its currency", async () => {
        const error = new Error("persona down");
        vi.spyOn(manteca, "getPayCountries").mockResolvedValue(["AR", "PE"]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
          ...basicAccount,
          attributes: {
            ...basicAccount.attributes,
            fields: {
              ...basicAccount.attributes.fields,
              documents: { value: [passport, ...licenseAccount("cnh").attributes.fields.documents.value] },
            },
          },
        });
        const getDocument = vi.spyOn(persona, "getDocument").mockRejectedValueOnce(error);
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "00020153030325802AR5912Ricardo Fort63045C2D" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Lima" } },
        );

        expect(response.status).toBe(500);
        expect(getDocument).toHaveBeenCalledExactlyOnceWith("doc_cnh");
        expect(lockPayment).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("locks a pix in brazil with the passport of an argentine with a license", async () => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValue(["AR", "BR"]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
          ...basicAccount,
          attributes: {
            ...basicAccount.attributes,
            fields: {
              ...basicAccount.attributes.fields,
              documents: { value: [passport, ...argentineLicense.attributes.fields.documents.value] },
            },
          },
        });
        const lockPayment = vi
          .spyOn(manteca, "lockPayment")
          .mockResolvedValueOnce({ ...lock, code: undefined, paymentAsset: "BRL" });

        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan)
          .mockReturnValueOnce({ setAttributes } as unknown as Span)
          .mockReturnValueOnce({ setAttributes } as unknown as Span);

        const response = await appClient.pay.$post(
          { json: { pay: "pix" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Sao_Paulo" } },
        );

        expect(response.status).toBe(206);
        await expect(response.json()).resolves.toStrictEqual({
          recipient: "Ricardo Fort",
          asset: "BRL",
          price: "696.70000000",
        });
        expect(lockPayment).toHaveBeenCalledExactlyOnceWith({
          paymentDestination: "pix",
          against: "USDC",
          sender: { legalIdNationality: "AR", legalId: "AAA123456", name: "Jane", surname: "Doe" },
        });
        expect(setAttributes).toHaveBeenCalledTimes(2);
        expect(setAttributes).toHaveBeenNthCalledWith(1, {
          "pay.country": "BR",
          "pay.input": undefined,
          "pay.qr.length": 3,
          "pay.qr.valid": false,
        });
        expect(setAttributes).toHaveBeenNthCalledWith(2, {
          "pay.code": undefined,
          "pay.asset": "BRL",
          "pay.amount": "1706.37",
          "pay.price": "696.70000000",
          "pay.usdc": "2.44921774",
          "pay.expiry": lock.expireAt,
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 400 for a document the currency of the destination does not take", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(foreignAccount);
        const lockPayment = vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, paymentAsset: "BRL" });
        const getSettlement = vi.spyOn(manteca, "getSettlement");

        const response = await appClient.pay.$post(
          { json: { pay: "pix" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no document", asset: "BRL", country: "AR" });
        expect(lockPayment).toHaveBeenCalledWith({
          paymentDestination: "pix",
          against: "USDC",
          sender: { legalIdNationality: "BR", legalId: "30123456", name: "Jane", surname: "Doe" },
        });
        expect(getSettlement).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 400 when manteca rejects the payer", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(foreignAccount);
        const lockPayment = vi
          .spyOn(manteca, "lockPayment")
          .mockRejectedValueOnce(new Error("payer rejected", { cause: new Error("synthetic provider error") }));

        const response = await appClient.pay.$post(
          { json: { pay: "pix" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "payer rejected" });
        expect(lockPayment).toHaveBeenCalledOnce();
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        ["another number", { legalId: "99999999", exchange: "ARGENTINA" }, 4],
        ["another exchange", { legalId: "30123456", exchange: "BRAZIL" }, 5],
      ])("returns 400 when the lock has a sender with %s", async (_, sender, spans) => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        const setAttributes = vi.fn<Span["setAttributes"]>();
        for (let call = 0; call < spans; call++) {
          vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttributes } as unknown as Span);
        }
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, sender });
        const getSettlement = vi.spyOn(manteca, "getSettlement");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "payer rejected" });
        expect(setAttributes).toHaveBeenCalledWith({ "pay.rejection": "SENDER_MISMATCH" });
        expect(setAttributes).toHaveBeenLastCalledWith({ "pay.exit": "payer rejected" });
        expect(getSettlement).not.toHaveBeenCalled();
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay sender mismatch"), {
          level: "warning",
          fingerprint: ["pay-payer-rejected", "SENDER_MISMATCH"],
        });
      });

      it.each([
        ["a null", null],
        ["an empty", ""],
      ])("returns 200 when the lock echoes the sender with %s exchange", async (_, exchange) => {
        const response = await post({ ...lock, sender: { ...lock.sender, exchange } });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({ code, recipient: "Ricardo Fort" });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay lock without exchange"), {
          level: "warning",
          fingerprint: ["pay-lock-exchange", "missing"],
        });
      });

      it("locks first with the document that fits every live country", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
          ...basicAccount,
          attributes: {
            ...basicAccount.attributes,
            fields: {
              ...basicAccount.attributes.fields,
              documents: {
                value: [
                  ...basicAccount.attributes.fields.documents.value,
                  {
                    value: {
                      id_class: { value: "id" },
                      id_number: { value: "PT12345" },
                      id_issuing_country: { value: "PT" },
                      id_document_id: { value: "doc_pt" },
                    },
                  },
                ],
              },
            },
          },
        });
        const lockPayment = vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, code: undefined });

        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan)
          .mockReturnValueOnce({ setAttributes } as unknown as Span)
          .mockReturnValueOnce({ setAttributes } as unknown as Span);

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Sao_Paulo" } },
        );

        expect(response.status).toBe(206);
        await expect(response.json()).resolves.toStrictEqual({
          recipient: "Ricardo Fort",
          asset: "ARS",
          price: "696.70000000",
        });
        expect(lockPayment).toHaveBeenCalledExactlyOnceWith({
          paymentDestination: "qr3",
          against: "USDC",
          sender: { legalIdNationality: "AR", legalId: "30123456", name: "Jane", surname: "Doe" },
        });
        expect(setAttributes).toHaveBeenCalledTimes(2);
        expect(setAttributes).toHaveBeenNthCalledWith(1, {
          "pay.country": "BR",
          "pay.input": undefined,
          "pay.qr.length": 3,
          "pay.qr.valid": false,
        });
        expect(setAttributes).toHaveBeenNthCalledWith(2, {
          "pay.code": undefined,
          "pay.asset": "ARS",
          "pay.amount": "1706.37",
          "pay.price": "696.70000000",
          "pay.usdc": "2.44921774",
          "pay.expiry": lock.expireAt,
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("locks a destination in another live country with the same document", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        const lockPayment = vi
          .spyOn(manteca, "lockPayment")
          .mockResolvedValueOnce({ ...lock, code: undefined, paymentAsset: "BRL" });

        const response = await appClient.pay.$post(
          { json: { pay: "pix" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(206);
        await expect(response.json()).resolves.toStrictEqual({
          recipient: "Ricardo Fort",
          asset: "BRL",
          price: "696.70000000",
        });
        expect(lockPayment).toHaveBeenCalledOnce();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("locks a destination in another live country with an id of the device country", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
          ...basicAccount,
          attributes: {
            ...basicAccount.attributes,
            fields: {
              ...basicAccount.attributes.fields,
              documents: {
                value: [
                  ...basicAccount.attributes.fields.documents.value,
                  {
                    value: {
                      id_class: { value: "id" },
                      id_number: { value: "PT12345" },
                      id_issuing_country: { value: "PT" },
                      id_document_id: { value: "doc_pt" },
                    },
                  },
                ],
              },
            },
          },
        });
        const lockPayment = vi
          .spyOn(manteca, "lockPayment")
          .mockResolvedValueOnce({ ...lock, code: undefined, paymentAsset: "BRL" });

        const response = await appClient.pay.$post(
          { json: { pay: "pix" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(206);
        await expect(response.json()).resolves.toStrictEqual({
          recipient: "Ricardo Fort",
          asset: "BRL",
          price: "696.70000000",
        });
        expect(lockPayment).toHaveBeenCalledExactlyOnceWith({
          paymentDestination: "pix",
          against: "USDC",
          sender: { legalIdNationality: "AR", legalId: "30123456", name: "Jane", surname: "Doe" },
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("locks again with a document that fits the country of the destination too", async () => {
        const number = "AAA123456";
        vi.spyOn(manteca, "getPayCountries").mockResolvedValue(["AR", "BR", "PE"]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
          ...basicAccount,
          attributes: {
            ...basicAccount.attributes,
            fields: {
              ...basicAccount.attributes.fields,
              documents: {
                value: [
                  {
                    value: {
                      id_class: { value: "pp" },
                      id_number: { value: number },
                      id_issuing_country: { value: "AR" },
                      id_document_id: { value: "doc_pt" },
                    },
                  },
                  ...foreignAccount.attributes.fields.documents.value,
                ],
              },
            },
          },
        });
        const setAttributes = vi.fn<Span["setAttributes"]>();
        for (let call = 0; call < 4; call++) {
          vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttributes } as unknown as Span);
        }
        const lockPayment = vi
          .spyOn(manteca, "lockPayment")
          .mockResolvedValueOnce({
            ...lock,
            code: "00000000-0000-4000-8000-000000000000",
            paymentAgainstAmount: "9",
            paymentAsset: "BRL",
          })
          .mockResolvedValueOnce({
            ...lock,
            paymentAsset: "BRL",
            sender: { legalId: number, exchange: "ARGENTINA" },
          });
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");
        vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);

        const response = await appClient.pay.$post(
          { json: { pay: "pix" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Lima" } },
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
        expect(setAttributes).toHaveBeenNthCalledWith(3, { "pay.relock": "00000000-0000-4000-8000-000000000000" }); // cspell:ignore relock
        expect(lockPayment).toHaveBeenCalledTimes(2);
        expect(lockPayment).toHaveBeenNthCalledWith(1, {
          paymentDestination: "pix",
          against: "USDC",
          sender: { legalIdNationality: "BR", legalId: "30123456", name: "Jane", surname: "Doe" },
        });
        expect(lockPayment).toHaveBeenNthCalledWith(2, {
          paymentDestination: "pix",
          against: "USDC",
          sender: { legalIdNationality: "AR", legalId: number, name: "Jane", surname: "Doe" },
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("fails when the second lock changes the currency", async () => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValue(["AR", "BR", "PE"]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
          ...basicAccount,
          attributes: {
            ...basicAccount.attributes,
            fields: {
              ...basicAccount.attributes.fields,
              documents: {
                value: [
                  {
                    value: {
                      id_class: { value: "pp" },
                      id_number: { value: "AAA123456" },
                      id_issuing_country: { value: "AR" },
                      id_document_id: { value: "doc_pt" },
                    },
                  },
                  ...foreignAccount.attributes.fields.documents.value,
                ],
              },
            },
          },
        });
        const lockPayment = vi
          .spyOn(manteca, "lockPayment")
          .mockResolvedValueOnce({ ...lock, paymentAsset: "BRL" })
          .mockResolvedValueOnce(lock);
        const getSettlement = vi.spyOn(manteca, "getSettlement");

        const response = await appClient.pay.$post(
          { json: { pay: "pix" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Lima" } },
        );

        expect(response.status).toBe(500);
        expect(lockPayment).toHaveBeenCalledTimes(2);
        expect(getSettlement).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 400 for a destination in a country where pay is not live", async () => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValue(["AR"]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        const lockPayment = vi
          .spyOn(manteca, "lockPayment")
          .mockResolvedValueOnce({ ...lock, code: undefined, paymentAsset: "BRL" });

        const response = await appClient.pay.$post(
          { json: { pay: "pix" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not available", asset: "BRL" });
        expect(lockPayment).toHaveBeenCalledOnce();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("sends the lock span in the trace of its lock code", async () => {
        const ended: Span[] = [];
        const off = getClient()?.on("spanEnd", (span) => ended.push(span));
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce(lock);
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");
        vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);

        const [request, status] = await startSpan({ name: "lock request" }, async (span) => {
          const response = await appClient.pay.$post(
            { json: { pay: "qr3" } },
            { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
          );
          return [span, response.status] as const;
        });
        off?.();

        expect(status).toBe(200);
        const { traceId, spanId } = request.spanContext();
        const spans = ended.map((span) => spanToJSON(span));
        expect(spans.find(({ op }) => op === "pay")).toBeUndefined();
        const locked = spans.find(({ op }) => op === "pay.lock");
        expect(locked).toMatchObject({
          description: "pay lock",
          trace_id: "8d0f05d6fb174adc8003de9a0ec9c77a",
          parent_span_id: "8003de9a0ec9c77a",
          start_timestamp: spanToJSON(request).start_timestamp,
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
            span_id: locked?.span_id,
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
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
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
          .mockReturnValueOnce({ setAttributes } as unknown as Span)
          .mockReturnValueOnce({ setAttributes } as unknown as Span);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, paymentAgainstAmount: "0.05839416" });
        const getMinimum = vi.spyOn(manteca, "getMinimum").mockResolvedValue("0.1");
        vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "invalid order size" });
        expect(getMinimum).toHaveBeenCalledTimes(2);
        expect(logger.info).not.toHaveBeenCalledWith("pay lock", expect.anything());
        expect(captureException).not.toHaveBeenCalled();
        expect(setAttributes).toHaveBeenCalledTimes(3);
        expect(setAttributes).toHaveBeenNthCalledWith(1, {
          "pay.country": "AR",
          "pay.input": undefined,
          "pay.qr.length": 3,
          "pay.qr.valid": false,
        });
        expect(setAttributes).toHaveBeenNthCalledWith(2, {
          "pay.code": code,
          "pay.asset": "ARS",
          "pay.amount": "1706.37",
          "pay.price": "696.70000000",
          "pay.usdc": "0.05839416",
          "pay.expiry": lock.expireAt,
        });
        expect(setAttributes).toHaveBeenNthCalledWith(3, { "pay.exit": "invalid order size" });
      });

      it("returns 503 when the minimum is unavailable", async () => {
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan).mockReturnValue({ setAttributes } as unknown as Span);
        onTestFinished(() => {
          vi.mocked(getActiveSpan).mockReset();
        });
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, paymentAgainstAmount: "0.05839416" });
        vi.spyOn(manteca, "getMinimum").mockResolvedValue(undefined); // eslint-disable-line unicorn/no-useless-undefined
        vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(503);
        await expect(response.json()).resolves.toStrictEqual({ code: "no quote" });
        expect(setAttributes).toHaveBeenLastCalledWith({ "pay.exit": "no quote" });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 206 when the destination has no amount", async () => {
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan)
          .mockReturnValueOnce({ setAttributes } as unknown as Span)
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
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(206);
        await expect(response.json()).resolves.toStrictEqual({ recipient: "Ricardo Fort", asset: "ARS" });
        expect(getMinimum).toHaveBeenCalledExactlyOnceWith();
        expect(setAttributes).toHaveBeenCalledTimes(3);
        expect(setAttributes).toHaveBeenNthCalledWith(1, {
          "pay.country": "AR",
          "pay.input": undefined,
          "pay.qr.length": 15,
          "pay.qr.valid": false,
        });
        expect(setAttributes).toHaveBeenNthCalledWith(2, {
          "pay.code": "",
          "pay.asset": "ARS",
          "pay.amount": "0",
          "pay.price": undefined,
          "pay.usdc": "0",
          "pay.expiry": lock.expireAt,
        });
        expect(setAttributes).toHaveBeenNthCalledWith(3, { "pay.exit": "no amount" });
      });

      it("returns 400 for a destination without a currency code", async () => {
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan).mockReturnValue({ setAttributes } as unknown as Span);
        onTestFinished(() => {
          vi.mocked(getActiveSpan).mockReset();
        });
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, paymentAsset: "USDC" });
        const getSettlement = vi.spyOn(manteca, "getSettlement");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "unsupported currency" });
        expect(setAttributes).toHaveBeenLastCalledWith({ "pay.exit": "unsupported currency" });
        expect(getSettlement).not.toHaveBeenCalled();
      });

      it("fails without payment instructions when the settlement is missing", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce(lock);
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");
        vi.spyOn(manteca, "getSettlement").mockRejectedValueOnce(new Error("missing settlement"));

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(500);
      });

      it("returns 400 for a destination without amount or a currency code", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, code: "", paymentAsset: "USDC" });

        const response = await appClient.pay.$post(
          { json: { pay: "qr3manualamount" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "unsupported currency" });
      });

      it("returns 400 without a persona account", async () => {
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan).mockReturnValue({ setAttributes } as unknown as Span);
        onTestFinished(() => {
          vi.mocked(getActiveSpan).mockReset();
        });
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no persona account", country: "AR" });
        expect(setAttributes).toHaveBeenCalledWith(
          expect.objectContaining({ "pay.country": "AR", "pay.qr.length": 3, "pay.qr.valid": false }),
        );
        expect(setAttributes).toHaveBeenLastCalledWith({ "pay.exit": "no persona account" });
        expect(lockPayment).not.toHaveBeenCalled();
      });

      it("reads the documents of a user with kyc on the other tenant", async () => {
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan).mockReturnValue({ setAttributes } as unknown as Span);
        onTestFinished(() => {
          vi.mocked(getActiveSpan).mockReset();
        });
        await database.insert(credentials).values({
          id: "ramp-pay-other-kyc",
          publicKey: new Uint8Array(hexToBytes(owner)),
          account: deriveAddress(factory, { x: padHex(privateKeyToAddress(padHex("0xca8f"))), y: zeroHash }),
          factory,
          otherPandaId: "ramp-pay-other-kyc",
        });
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(licenseAccount("D1234567", "US"));
        vi.spyOn(persona, "getDocument").mockImplementation(licenseDocument);
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-pay-other-kyc", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no document", country: "AR" });
        expect(setAttributes).toHaveBeenLastCalledWith({ "pay.exit": "no document" });
        expect(lockPayment).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 400 without kyc", async () => {
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan).mockReturnValue({ setAttributes } as unknown as Span);
        onTestFinished(() => {
          vi.mocked(getActiveSpan).mockReset();
        });
        await database.insert(credentials).values({
          id: "ramp-pay-no-kyc",
          publicKey: new Uint8Array(hexToBytes(owner)),
          account: deriveAddress(factory, { x: padHex(privateKeyToAddress(padHex("0xca8c"))), y: zeroHash }),
          factory,
        });
        const getAccount = vi.spyOn(persona, "getAccount");
        const getPayCountries = vi.spyOn(manteca, "getPayCountries");
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-pay-no-kyc", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no persona account", country: "AR" });
        expect(setAttributes).toHaveBeenLastCalledWith({ "pay.exit": "kyc" });
        expect(getAccount).not.toHaveBeenCalled();
        expect(getPayCountries).not.toHaveBeenCalled();
        expect(lockPayment).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 400 without kyc where pay isn't live", async () => {
        await database.insert(credentials).values({
          id: "ramp-pay-no-kyc-not-live",
          publicKey: new Uint8Array(hexToBytes(owner)),
          account: deriveAddress(factory, { x: padHex(privateKeyToAddress(padHex("0xca8d"))), y: zeroHash }),
          factory,
        });
        const getAccount = vi.spyOn(persona, "getAccount");
        const getPayCountries = vi.spyOn(manteca, "getPayCountries").mockResolvedValue(["AR"]);
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-pay-no-kyc-not-live", "time-zone": "America/Sao_Paulo" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no persona account", country: "BR" });
        expect(getAccount).not.toHaveBeenCalled();
        expect(getPayCountries).not.toHaveBeenCalled();
        expect(lockPayment).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("reads the documents of an account verified without the current kyc fields", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          Response.json({
            data: [
              {
                ...basicAccount,
                attributes: { ...basicAccount.attributes, fields: { name: basicAccount.attributes.fields.name } },
              },
            ],
          }),
        );
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no document", country: "AR" });
        expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
          `${env.PERSONA_URL}/accounts?page[size]=1&filter[reference-id]=ramp-test`,
          expect.objectContaining({ method: "GET" }),
        );
        expect(lockPayment).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("returns 400 with a persona account without kyc", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ data: [startedAccount] }));
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no persona account", country: "AR" });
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
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(500);
        expect(lockPayment).not.toHaveBeenCalled();
      });

      it.each([
        [400, "invalid amount", "invalid amount"],
        [400, "invalid pay", "invalid pay"],
        [400, "missing amount", "missing amount"],
        [400, "expired pay", "expired pay"],
        [400, "max amount", "amount too high"],
        [400, "merchant blocked", "merchant blocked"],
        [503, "pay unavailable", "pay unavailable"],
      ] as const)("returns %s for %s", async (status, error, expected) => {
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan)
          .mockReturnValueOnce({ setAttributes } as unknown as Span)
          .mockReturnValueOnce({ setAttributes } as unknown as Span);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        const lockPayment = vi.spyOn(manteca, "lockPayment").mockRejectedValueOnce(new Error(error));
        const getSettlement = vi.spyOn(manteca, "getSettlement");

        const response = await appClient.pay.$post(
          { json: { pay: "000201530303254071500.505802AR5912Ricardo Fort6304F1C9", amount: "0" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(status);
        await expect(response.json()).resolves.toStrictEqual({ code: expected });
        expect(lockPayment).toHaveBeenCalledOnce();
        expect(getSettlement).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
        expect(setAttributes).toHaveBeenCalledTimes(2);
        expect(setAttributes).toHaveBeenNthCalledWith(1, {
          "pay.country": "AR",
          "pay.input": "0",
          "pay.qr.length": 54,
          "pay.qr.valid": true,
          "pay.qr.open": false,
          "pay.qr.currency": "ARS",
          "pay.qr.currencyCode": "032",
        });
        expect(setAttributes).toHaveBeenNthCalledWith(2, { "pay.exit": expected });
      });

      it.each([
        ["longer than 512 characters", "0".repeat(513)],
        ["with a lone surrogate", "qr3\uD800"],
      ])("returns 400 with a destination %s", async (_, destination) => {
        const getAccount = vi.spyOn(persona, "getAccount");
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: destination } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "bad pay" });
        expect(getAccount).not.toHaveBeenCalled();
        expect(lockPayment).not.toHaveBeenCalled();
      });

      it("returns 400 with an empty amount", async () => {
        const getAccount = vi.spyOn(persona, "getAccount");
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3", amount: "" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "bad pay" });
        expect(getAccount).not.toHaveBeenCalled();
        expect(lockPayment).not.toHaveBeenCalled();
      });

      it("returns 400 without a national id", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(passportAccount);
        const lockPayment = vi.spyOn(manteca, "lockPayment");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no document", country: "AR" });
        expect(lockPayment).not.toHaveBeenCalled();
      });

      it("locks in argentina with a national id issued outside argentina", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(foreignAccount);
        const lockPayment = vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, code: undefined });

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(206);
        await expect(response.json()).resolves.toStrictEqual({
          recipient: "Ricardo Fort",
          asset: "ARS",
          price: "696.70000000",
        });
        expect(lockPayment).toHaveBeenCalledExactlyOnceWith({
          paymentDestination: "qr3",
          against: "USDC",
          sender: { legalIdNationality: "BR", legalId: "30123456", name: "Jane", surname: "Doe" },
        });
      });

      it("fails without payment instructions when the lock has no sender", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, sender: undefined });
        const getSettlement = vi.spyOn(manteca, "getSettlement");

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(500);
        expect(getSettlement).not.toHaveBeenCalled();
      });

      describe("with the destination in to", () => {
        const headers = { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" };

        it("locks the payment with amount in the currency and the usdc as assets", async () => {
          vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
          const lockPayment = vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce(lock);
          vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);
          buildUserOp.mockResolvedValueOnce(userOp);

          const response = await appClient.pay.$post({ json: { to: "qr3", amount: "100", userOp: true } }, { headers });

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual({
            code,
            nonceKey: "0x65786100000000008d0f05d6fb174adc8003de9a0ec9c77a",
            currency: "ARS",
            amount: "1706.37",
            assets: "2.44921774",
            expireAt: lock.expireAt,
            recipient: "Ricardo Fort",
            receiver: settlement,
            operations: [{ chainId: chain.id, receiver: settlement, assets: "2.44921774", userOp }],
          });
          expect(lockPayment).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ paymentDestination: "qr3", amount: "100" }),
          );
          expect(buildUserOp).toHaveBeenCalledExactlyOnceWith({
            code,
            nonceKey: "0x65786100000000008d0f05d6fb174adc8003de9a0ec9c77a",
            amount: "2.44921774",
            expireAt: lock.expireAt,
            recipient: "Ricardo Fort",
            receiver: settlement,
            asset: "ARS",
            assetAmount: "1706.37",
          });
          expect(captureException).not.toHaveBeenCalled();
        });

        it("locks the payment without operations", async () => {
          const setAttributes = vi.fn<Span["setAttributes"]>();
          vi.mocked(getActiveSpan)
            .mockReturnValueOnce({ setAttributes } as unknown as Span)
            .mockReturnValueOnce({ setAttributes } as unknown as Span);
          vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
          vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce(lock);
          vi.spyOn(manteca, "getSettlement").mockResolvedValueOnce(settlement);

          const response = await appClient.pay.$post({ json: { to: "qr3" } }, { headers });

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual({
            code,
            nonceKey: "0x65786100000000008d0f05d6fb174adc8003de9a0ec9c77a",
            currency: "ARS",
            amount: "1706.37",
            assets: "2.44921774",
            expireAt: lock.expireAt,
            recipient: "Ricardo Fort",
            receiver: settlement,
          });
          expect(buildUserOp).not.toHaveBeenCalled();
          expect(setAttributes).toHaveBeenCalledTimes(2);
          expect(setAttributes).toHaveBeenNthCalledWith(1, {
            "pay.country": "AR",
            "pay.input": undefined,
            "pay.qr.length": 3,
            "pay.qr.valid": false,
          });
          expect(setAttributes).toHaveBeenNthCalledWith(2, {
            "pay.code": code,
            "pay.asset": "ARS",
            "pay.amount": "1706.37",
            "pay.price": "696.70000000",
            "pay.usdc": "2.44921774",
            "pay.expiry": lock.expireAt,
          });
        });

        it("returns 206 with the currency of a destination without amount", async () => {
          const setAttributes = vi.fn<Span["setAttributes"]>();
          vi.mocked(getActiveSpan).mockReturnValue({ setAttributes } as unknown as Span);
          onTestFinished(() => {
            vi.mocked(getActiveSpan).mockReset();
          });
          vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
          vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, code: undefined });

          const response = await appClient.pay.$post({ json: { to: "qr3" } }, { headers });

          expect(response.status).toBe(206);
          await expect(response.json()).resolves.toStrictEqual({
            recipient: "Ricardo Fort",
            currency: "ARS",
            price: "696.70000000",
          });
          expect(setAttributes).toHaveBeenLastCalledWith({ "pay.exit": "no amount" });
          expect(captureException).not.toHaveBeenCalled();
        });

        it("returns not available with the currency of a country where pay is not live", async () => {
          const setAttributes = vi.fn<Span["setAttributes"]>();
          vi.mocked(getActiveSpan).mockReturnValue({ setAttributes } as unknown as Span);
          onTestFinished(() => {
            vi.mocked(getActiveSpan).mockReset();
          });
          vi.spyOn(manteca, "getPayCountries").mockResolvedValue(["AR"]);
          vi.spyOn(persona, "getAccount").mockResolvedValueOnce(foreignAccount);
          vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, code: undefined, paymentAsset: "BRL" });

          const response = await appClient.pay.$post(
            { json: { to: "00020153039865802BR5912Ricardo Fort6304E1D1" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code: "not available", currency: "BRL" });
          expect(setAttributes).toHaveBeenLastCalledWith({ "pay.exit": "not available" });
          expect(captureException).not.toHaveBeenCalled();
        });

        it("returns no document with the currency after the lock", async () => {
          const setAttributes = vi.fn<Span["setAttributes"]>();
          vi.mocked(getActiveSpan).mockReturnValue({ setAttributes } as unknown as Span);
          onTestFinished(() => {
            vi.mocked(getActiveSpan).mockReset();
          });
          vi.spyOn(persona, "getAccount").mockResolvedValueOnce(foreignAccount);
          vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, paymentAsset: "BRL" });

          const response = await appClient.pay.$post(
            { json: { to: "pix" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({
            code: "no document",
            currency: "BRL",
            country: "AR",
          });
          expect(setAttributes).toHaveBeenLastCalledWith({ "pay.exit": "no document" });
          expect(captureException).not.toHaveBeenCalled();
        });

        it("returns payer rejected with the currency a pix qr states", async () => {
          vi.spyOn(persona, "getAccount").mockResolvedValueOnce(foreignAccount);
          const lockPayment = vi.spyOn(manteca, "lockPayment");
          const setAttributes = vi.fn<Span["setAttributes"]>();
          vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttributes } as unknown as Span);

          const response = await appClient.pay.$post(
            { json: { to: "00020153039865802BR5912Ricardo Fort6304E1D1" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code: "payer rejected", currency: "BRL" });
          expect(lockPayment).not.toHaveBeenCalled();
          expect(setAttributes).toHaveBeenCalledTimes(2);
          expect(setAttributes).toHaveBeenNthCalledWith(1, {
            "pay.country": "AR",
            "pay.input": undefined,
            "pay.qr.length": 43,
            "pay.qr.valid": true,
            "pay.qr.open": true,
            "pay.qr.currency": "BRL",
            "pay.qr.currencyCode": "986",
          });
          expect(setAttributes).toHaveBeenNthCalledWith(2, { "pay.exit": "payer rejected" });
          expect(captureException).not.toHaveBeenCalled();
        });

        it("returns no document with the currency a qr states before the lock", async () => {
          const setAttributes = vi.fn<Span["setAttributes"]>();
          vi.mocked(getActiveSpan).mockReturnValue({ setAttributes } as unknown as Span);
          onTestFinished(() => {
            vi.mocked(getActiveSpan).mockReset();
          });
          vi.spyOn(persona, "getAccount").mockResolvedValueOnce(passportAccount);
          const lockPayment = vi.spyOn(manteca, "lockPayment");

          const response = await appClient.pay.$post(
            { json: { to: "00020153030325802AR5912Ricardo Fort63045C2D" } },
            { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Sao_Paulo" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({
            code: "no document",
            currency: "ARS",
            country: "BR",
          });
          expect(setAttributes).toHaveBeenLastCalledWith({ "pay.exit": "no document" });
          expect(captureException).not.toHaveBeenCalled();
          expect(lockPayment).not.toHaveBeenCalled();
        });

        it.each([
          ["both pay and to", { pay: "qr3", to: "qr3" }],
          ["neither pay nor to", { amount: "100" }],
        ])("returns bad pay with %s", async (_, json) => {
          const lockPayment = vi.spyOn(manteca, "lockPayment");

          const response = await appClient.pay.$post({ json: json as never }, { headers });

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code: "bad pay" });
          expect(captureNodeException).toHaveBeenCalledExactlyOnceWith(new Error("bad pay"), {
            fingerprint: ["{{ default }}", "bad pay"],
            contexts: { validation: expect.objectContaining({ success: false }) as unknown },
          });
          expect(lockPayment).not.toHaveBeenCalled();
        });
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
          const setAttributes = vi.fn<Span["setAttributes"]>();
          vi.mocked(getActiveSpan).mockReturnValue({ setAttributes } as unknown as Span);
          onTestFinished(() => {
            vi.mocked(getActiveSpan).mockReset();
          });
          const pending = await save([accepted]);

          const response = await post();

          expect(response.status).toBe(409);
          await expect(response.json()).resolves.toStrictEqual({ code: "payment pending", userOpHash: pending });
          expect(setAttributes).toHaveBeenLastCalledWith({ "pay.exit": "payment pending" });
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
        ])(
          "answers %i with manteca calls to pay countries, lock, minimum and settlements only",
          async (status, bodies) => {
            await save(bodies);
            const calls = new Set(["getPayCountries", "lockPayment", "getMinimum", "getSettlements", "getSettlement"]);
            const others = (Object.keys(manteca) as (keyof typeof manteca)[])
              .filter((key) => !calls.has(key))
              .map((key) => vi.spyOn(manteca, key));

            const response = await post();

            expect(response.status).toBe(status);
            for (const spy of others) expect(spy).not.toHaveBeenCalled();
          },
        );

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

        it.each([
          ["manteca rejects the payment", "INSUFFICIENT_CREDIT"],
          ["a delivery finds the lock expired", "expired"],
        ])("locks again after %s", async (_, rejected) => {
          await save([accepted, { rejected }]);

          const response = await post();

          expect(response.status).toBe(200);
          expect(captureException).not.toHaveBeenCalled();
        });

        it("returns 409 for a payment manteca rejects on debt block", async () => {
          const pending = await save([accepted, { rejected: "DEBT_BLOCKED" }]);

          const response = await post();

          expect(response.status).toBe(409);
          await expect(response.json()).resolves.toStrictEqual({ code: "payment pending", userOpHash: pending });
          expect(logger.info).not.toHaveBeenCalledWith("pay lock", expect.anything());
          expect(captureException).not.toHaveBeenCalled();
        });

        it("returns 409 for a payment rejected on debt block that a redelivery finds expired", async () => {
          const pending = await save([accepted, { rejected: "DEBT_BLOCKED" }, { rejected: "expired" }]);

          const response = await post();

          expect(response.status).toBe(409);
          await expect(response.json()).resolves.toStrictEqual({ code: "payment pending", userOpHash: pending });
          expect(logger.info).not.toHaveBeenCalledWith("pay lock", expect.anything());
          expect(captureException).not.toHaveBeenCalled();
        });

        it.each([
          ["refunded", [{ refund: "EXECUTED" }]],
          ["with a cancelled refund", [{ refund: "CANCELLED" }]],
          ["refunded after a delivery finds it expired", [{ rejected: "expired" }, { refund: "EXECUTED" }]],
        ])("locks after a payment rejected on debt block %s", async (_, bodies) => {
          await save([accepted, { rejected: "DEBT_BLOCKED" }, ...bodies]);

          const response = await post();

          expect(response.status).toBe(200);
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

        it("fails without a lock when the payments read rejects", async () => {
          const error = new Error("database");
          vi.spyOn(database, "select").mockReturnValueOnce({
            from: () => ({ where: () => ({ orderBy: () => Promise.reject(error) }) }),
          } as never);
          const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

          const response = await post();

          expect(response.status).toBe(500);
          expect(manteca.lockPayment).toHaveBeenCalledOnce();
          expect(consoleError).toHaveBeenCalledWith(error);
          expect(logger.info).not.toHaveBeenCalledWith("pay lock", expect.anything());
        });
      });
    });

    describe("status", () => {
      describe("with a pay record", () => {
        afterEach(() => database.delete(transactions).where(eq(transactions.id, userOpHash)));

        it("returns a completed payment without receipt or manteca calls", async () => {
          await save(
            [{ synthetic: "synthetic" }, { status: "ACTIVE" }, { status: "COMPLETED" }],
            new Date(),
            "ramp-test",
            userOpHash,
          );
          const request = vi.spyOn(publicClient, "request").mockRejectedValue(new Error("unexpected rpc"));
          const calls = (Object.keys(manteca) as (keyof typeof manteca)[]).map((key) => vi.spyOn(manteca, key));

          const response = await appClient.pay[":userOpHash"].$get(
            { param: { userOpHash } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual({ id: "synthetic", status: "COMPLETED" });
          expect(request).not.toHaveBeenCalled();
          for (const spy of calls) expect(spy).not.toHaveBeenCalled();
          expect(captureException).not.toHaveBeenCalled();
        });

        it.each([
          ["refunding while its refund check is pending", "2449218", null, { status: "REFUNDING" }],
          [
            "expired while the refund check of a payment to another settlement is pending",
            "0",
            null,
            { status: "EXPIRED" },
          ],
          [
            "refunded once its refund is sent",
            "2449218",
            { id: "refund", numberId: "100069658", amount: "2.449218", status: "EXECUTED" as const },
            { status: "REFUNDED" },
          ],
        ] as const)(
          "returns a payment manteca refused as %s without a lock read",
          async (_, amount, refund, payment) => {
            await save([{ rejected: "DEBT_BLOCKED" }], new Date(), "ramp-test", userOpHash);
            await pay.enqueue(
              { account, amount, code, timestamp: Math.floor(Date.now() / 1000) },
              userOpHash,
              3_600_000,
            );
            vi.spyOn(manteca, "getMinimum").mockResolvedValue("0.1");
            const getBlock = vi.spyOn(publicClient, "getBlock");
            const getPaymentLock = vi.spyOn(manteca, "getPaymentLock");
            const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce(null);
            const getRefund = vi.spyOn(manteca, "getRefund").mockResolvedValueOnce(refund);

            const response = await appClient.pay[":userOpHash"]
              .$get({ param: { userOpHash } }, { headers: { "test-credential-id": "ramp-test" } })
              .finally(() => pay.getJob(userOpHash).then((job) => job?.remove()));

            expect(response.status).toBe(200);
            await expect(response.json()).resolves.toStrictEqual(payment);
            expect(getRefund).toHaveBeenCalledExactlyOnceWith(userOpHash);
            expect(getPaymentLock).not.toHaveBeenCalled();
            expect(getSynthetic).toHaveBeenCalledExactlyOnceWith(userOpHash);
            expect(getBlock).not.toHaveBeenCalled();
            expect(captureException).not.toHaveBeenCalled();
          },
        );

        it("returns the synthetic of a payment manteca refused after executing it", async () => {
          await save([{ rejected: "DEBT_BLOCKED" }], new Date(), "ramp-test", userOpHash);
          const getPaymentLock = vi.spyOn(manteca, "getPaymentLock");
          vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce({ ...synthetic, status: "COMPLETED" });
          const getRefund = vi.spyOn(manteca, "getRefund");

          const response = await appClient.pay[":userOpHash"].$get(
            { param: { userOpHash } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual({ id: "synthetic", status: "COMPLETED" });
          expect(getPaymentLock).not.toHaveBeenCalled();
          expect(getRefund).not.toHaveBeenCalled();
        });

        it("returns 404 for a payment manteca refused before its refund check is queued", async () => {
          await save([{ rejected: "DEBT_BLOCKED" }], new Date(), "ramp-test", userOpHash);
          await mockAge(paid.blockNumber, 60);
          const getPaymentLock = vi.spyOn(manteca, "getPaymentLock");
          vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce(null);
          vi.spyOn(manteca, "getRefund").mockResolvedValueOnce(null);

          const response = await appClient.pay[":userOpHash"].$get(
            { param: { userOpHash } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(404);
          await expect(response.json()).resolves.toStrictEqual({ code: "payment not executed" });
          expect(getPaymentLock).not.toHaveBeenCalled();
        });

        it.each([
          ["a running payment", [{ synthetic: "synthetic" }, { status: "ACTIVE" }], "ramp-test"],
          ["a completed payment without synthetic", [{ status: "COMPLETED" }], "ramp-test"],
          [
            "a completed payment the merchant refunded",
            [{ synthetic: "synthetic" }, { status: "COMPLETED" }, { refundedAt: "2026-12-07T13:00:00.000Z" }],
            "ramp-test",
          ],
          ["a record it can't read", [{ synthetic: "synthetic" }, { status: 1 }], "ramp-test"],
          [
            "a completed payment of another credential",
            [{ synthetic: "other" }, { status: "COMPLETED" }],
            "ramp-bridge",
          ],
        ])("reads manteca for %s", async (_, bodies, credentialId) => {
          await save(bodies, new Date(), credentialId, userOpHash);
          vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(lock);
          const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce(synthetic);

          const response = await appClient.pay[":userOpHash"].$get(
            { param: { userOpHash } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual({ id: "synthetic", status: "STARTING" });
          expect(getSynthetic).toHaveBeenCalledExactlyOnceWith(userOpHash);
        });
      });

      it("returns the synthetic of a payment of the account", async () => {
        const request = vi.spyOn(publicClient, "request");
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
        await mockAge(paid.blockNumber, 60);
        const getBlock = vi.spyOn(publicClient, "getBlock");
        const getPaymentLock = vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(null);
        const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
        const getRefund = vi.spyOn(manteca, "getRefund").mockResolvedValueOnce(null);

        const response = await appClient.pay[":userOpHash"].$get(
          { param: { userOpHash } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(404);
        await expect(response.json()).resolves.toStrictEqual({ code: "payment not executed" });
        expect(getBlock).toHaveBeenCalledExactlyOnceWith({ blockNumber: paid.blockNumber });
        expect(getPaymentLock).toHaveBeenCalledExactlyOnceWith(code);
        expect(getSynthetic.mock.calls).toStrictEqual([[userOpHash], [userOpHash]]);
        expect(getRefund).toHaveBeenCalledExactlyOnceWith(userOpHash);
        expect(captureException).not.toHaveBeenCalled();
        expect(captureEvent).not.toHaveBeenCalled();
      });

      it("returns expired for an old payment without a refund check", async () => {
        await mockAge(paid.blockNumber, 8 * 24 * 60 * 60);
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
        const getPaymentLock = vi.spyOn(manteca, "getPaymentLock");
        const getSynthetic = vi.spyOn(manteca, "getSynthetic");

        const response = await appClient.pay[":userOpHash"].$get(
          { param: { userOpHash: reverted.args.userOpHash } },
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
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan).mockReturnValue({ setAttributes } as unknown as Span);
        onTestFinished(() => {
          vi.mocked(getActiveSpan).mockReset();
        });
        const sendCommand = vi.spyOn(Redis.prototype, "sendCommand");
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
        expect(setAttributes).not.toHaveBeenCalled();
        expect(getRefund).toHaveBeenCalledExactlyOnceWith(userOpHash);
        expect(
          sendCommand.mock.calls.some(
            ([command]) => command.name === "hgetall" && String(command.args[0]).endsWith(`:${userOpHash}`),
          ),
        ).toBe(false);
        expect(captureException).not.toHaveBeenCalled();
        expect(captureEvent).not.toHaveBeenCalled();
      });

      it.each([
        ["REFUNDING", "PENDING", "P4"],
        ["REFUNDED", "EXECUTED", "P2"],
        ["EXPIRED", "CANCELLED", "P8"],
      ] as const)("returns %s with why manteca cancelled the payment", async (status, withdraw, reason) => {
        const setAttributes = vi.fn<Span["setAttributes"]>();
        vi.mocked(getActiveSpan).mockReturnValue({ setAttributes } as unknown as Span);
        onTestFinished(() => {
          vi.mocked(getActiveSpan).mockReset();
        });
        vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(lock);
        vi.spyOn(manteca, "getSynthetic").mockResolvedValueOnce({
          ...synthetic,
          status: "CANCELLED",
          stages: { "2": { stageType: "WITHDRAW", errors: [`${reason}: Payment failed`] } },
        });
        vi.spyOn(manteca, "getRefund").mockResolvedValueOnce({
          id: "refund",
          numberId: "100069658",
          amount: "2.449218",
          status: withdraw,
        });

        const response = await appClient.pay[":userOpHash"].$get(
          { param: { userOpHash } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ status, reason });
        expect(setAttributes.mock.calls).toStrictEqual([[{ "pay.failure": reason }]]);
        expect(captureException).not.toHaveBeenCalled();
      });

      it.each([
        ["the cancelled synthetic", "0", { id: "synthetic", status: "CANCELLED", reason: "P5" }],
        ["refunding", "2449218", { status: "REFUNDING", reason: "P5" }],
      ] as const)(
        "returns %s with why manteca cancelled the payment while its refund check is pending",
        async (_, amount, payment) => {
          await pay.enqueue({ account, amount, code, timestamp: Math.floor(Date.now() / 1000) }, userOpHash, 3_600_000);
          vi.spyOn(manteca, "getSynthetic").mockResolvedValue({
            ...synthetic,
            status: "CANCELLED",
            stages: { "2": { stageType: "WITHDRAW", errors: ["P5: Invalid QR"] } },
          });
          vi.spyOn(manteca, "getRefund").mockResolvedValueOnce(null);

          const response = await appClient.pay[":userOpHash"]
            .$get({ param: { userOpHash } }, { headers: { "test-credential-id": "ramp-test" } })
            .finally(() => pay.getJob(userOpHash).then((job) => job?.remove()));

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual(payment);
          expect(captureException).not.toHaveBeenCalled();
        },
      );

      it("returns expired for a cancelled refund", async () => {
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
          "refunding while the refund check of a payment below the minimum order is pending",
          null,
          "99999",
          { status: "REFUNDING" },
        ],
        [
          "expired while the refund check of a payment outside the refund window is pending",
          null,
          "2449218",
          { status: "EXPIRED" },
          { timestamp: 0 },
        ],
      ] as const)("returns %s", async (_, current, amount, payment, options?: { timestamp?: number }) => {
        const { timestamp } = { timestamp: Math.floor(Date.now() / 1000), ...options };
        await pay.enqueue({ account, amount, code, timestamp }, userOpHash, 3_600_000);
        const getMinimum = vi.spyOn(manteca, "getMinimum");
        const getSettlements = vi.spyOn(manteca, "getSettlements");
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
        expect(getMinimum).not.toHaveBeenCalled();
        expect(captureEvent).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
      });

      it("reads the refund check of a mixed-case hash", async () => {
        await pay.enqueue(
          { account, amount: "2449218", code, timestamp: Math.floor(Date.now() / 1000) },
          userOpHash,
          3_600_000,
        );
        const request = vi.spyOn(publicClient, "request");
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
        ["another account", other.args.userOpHash],
        ["an unknown user operation", padHex("0x7a3", { size: 32 })],
        ["a user operation without lock", unlocked.args.userOpHash],
      ])("returns 404 for %s", async (_, hash) => {
        const getPaymentLock = vi.spyOn(manteca, "getPaymentLock");
        const getSynthetic = vi.spyOn(manteca, "getSynthetic");

        const response = await appClient.pay[":userOpHash"].$get(
          { param: { userOpHash: hash } },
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
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "bad pay" });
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
      await expect(response.json()).resolves.toStrictEqual({ code: "bad request" });
      expect(createSpy).not.toHaveBeenCalled();
      expect(captureNodeException).toHaveBeenCalledExactlyOnceWith(new Error("bad request"), {
        fingerprint: ["{{ default }}", "bad request"],
        contexts: {
          validation: expect.objectContaining({
            success: false,
            flatten: { nested: { accountNumber: ["IBAN", "IBAN checksum"] } },
          }) as unknown,
        },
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
      await expect(response.json()).resolves.toStrictEqual({ code: "bad request" });
      expect(createSpy).not.toHaveBeenCalled();
      expect(captureNodeException).toHaveBeenCalledExactlyOnceWith(new Error("bad request"), {
        fingerprint: ["{{ default }}", "bad request"],
        contexts: {
          validation: expect.objectContaining({
            success: false,
            flatten: { nested: { accountNumber: ["IBAN"] } },
          }) as unknown,
        },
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
      await expect(response.json()).resolves.toStrictEqual({ code: "bad request" });
      expect(createSpy).not.toHaveBeenCalled();
      expect(captureNodeException).toHaveBeenCalledExactlyOnceWith(new Error("bad request"), {
        fingerprint: ["{{ default }}", "bad request"],
        contexts: {
          validation: expect.objectContaining({
            success: false,
            flatten: { nested: { accountNumber: ["IBAN checksum"] } },
          }) as unknown,
        },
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

    it("removes the external account and returns 500 when the offramp transfer fails", async () => {
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
      vi.spyOn(bridge, "createExternalAccount").mockResolvedValue(externalAccount);
      vi.spyOn(bridge, "createOfframpTransfer").mockRejectedValue(new Error("boom"));
      const removeSpy = vi.spyOn(bridge, "removeExternalAccount").mockResolvedValue();

      const response = await appClient["external-account"].$post(
        { json: input },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(500);
      expect(removeSpy).toHaveBeenCalledExactlyOnceWith(bridgeCustomer, externalAccount.id);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("reports a failed removal and returns 500 when the offramp transfer fails", async () => {
      const error = new Error("remove failed");
      vi.spyOn(bridge, "getCustomer").mockResolvedValue(bridgeCustomer);
      vi.spyOn(bridge, "createExternalAccount").mockResolvedValue(externalAccount);
      vi.spyOn(bridge, "createOfframpTransfer").mockRejectedValue(new Error("boom"));
      vi.spyOn(bridge, "removeExternalAccount").mockRejectedValue(error);

      const response = await appClient["external-account"].$post(
        { json: input },
        { headers: { "test-credential-id": "ramp-bridge" } },
      );

      expect(response.status).toBe(500);
      expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
        level: "error",
        contexts: { bridge: { id: externalAccount.id } },
      });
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
      await expect(response.json()).resolves.toStrictEqual({ code: "bad request" });
      expect(captureNodeException).toHaveBeenCalledExactlyOnceWith(new Error("bad request"), {
        fingerprint: ["{{ default }}", "bad request"],
        contexts: {
          validation: expect.objectContaining({
            success: false,
            flatten: { nested: { id: [expect.stringMatching(/^Invalid format/)] } },
          }) as unknown,
        },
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
      await expect(response.json()).resolves.toStrictEqual({ code: "bad request" });
      expect(captureNodeException).toHaveBeenCalledExactlyOnceWith(new Error("bad request"), {
        fingerprint: ["{{ default }}", "bad request"],
        contexts: {
          validation: expect.objectContaining({
            success: false,
            flatten: { nested: { id: [expect.stringMatching(/^Invalid format/)] } },
          }) as unknown,
        },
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
      expect(requested(fetch).map(([call]) => call.split("?")[0])).toContain("GET /payment-routes");
      expect(requested(fetch).map(([call]) => call)).not.toContain("POST /payment-accounts");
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
        expect(requested(fetch)).toStrictEqual([["GET /issuing/users/rampPandaId", undefined]]);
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
        expect(requested(fetch)).toStrictEqual([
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
        expect(requested(fetch).slice(2)).toStrictEqual([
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
          requested(fetch)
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
          { query: { provider: "panda", currency: "USD", direction: "on" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          quote: { buy: "1", sell: "1" },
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
        expect(requested(fetch).slice(-2)).toStrictEqual([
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
        expect(requested(fetch).map(([call]) => call)).not.toContainEqual(expect.stringMatching(/^DELETE /));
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
          "GET /payment-routes": () =>
            Response.json({
              paymentRoutes:
                listed++ === 0
                  ? [{ ...offramp, id: "route-base", source: { currency: "usdc", rail: "base" } }]
                  : [mine, theirs],
            }),
          "GET /payment-accounts": [paymentAccount],
          "POST /payment-routes": mine,
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD", direction: "offramp", externalAccountId: "pa-1" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({ depositInfo: [{ address: account }] });
        expect(requested(fetch).map(([call]) => call)).not.toContainEqual(expect.stringMatching(/^DELETE /));
      });

      it.each([
        ["no deposit address", undefined],
        ["a deposit address on another rail", [{ type: "onchain", rail: "solana", address: "So1ana" }]],
      ] as const)(
        "returns the deposit address of the active offramp route that has one over one with %s",
        async (_, depositAddresses) => {
          api({
            "GET /issuing/users/rampPandaId": pandaUser,
            "GET /exchange-rates": { exchangeRate: "1" },
            "GET /payment-routes": {
              paymentRoutes: [
                { ...offramp, id: "route-bare", createdAt: "2026-12-07T20:00:00.000Z", depositAddresses },
                { ...offramp, createdAt: "2026-12-07T21:00:00.000Z" },
              ],
            },
          });

          const response = await appClient.quote.$get(
            { query: { provider: "panda", currency: "USD", direction: "offramp", externalAccountId: "pa-1" } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toMatchObject({ depositInfo: [{ address: deposit }] });
        },
      );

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
          "GET /payment-routes": () =>
            Response.json({
              paymentRoutes:
                listed++ === 0
                  ? [{ ...offramp, id: "route-base", source: { currency: "usdc", rail: "base" } }]
                  : [theirs],
            }),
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
        expect(requested(fetch).map(([call]) => call)).not.toContainEqual(expect.stringMatching(/^DELETE /));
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
          { paymentRoutes: [{ ...offramp, id: "route-base", source: { currency: "usdc", rail: "base" } }] },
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
        expect(requested(fetch).slice(1)).toStrictEqual([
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
        expect(requested(fetch).at(-1)).toStrictEqual([
          "GET /exchange-rates?sourceCurrency=usdc&sourceRail=optimism&destinationCurrency=usd&destinationRail=ach",
          undefined,
        ]);
      });

      it("creates the offramp route missing on this network", async () => {
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "1" },
          "GET /payment-routes": {
            paymentRoutes: [{ ...offramp, id: "route-base", source: { currency: "usdc", rail: "base" } }],
          },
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
        expect(requested(fetch).slice(-4, -1)).toStrictEqual([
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

      it("creates the mxn offramp route missing on this network", async () => {
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "19.75" },
          "GET /payment-routes": {
            paymentRoutes: [{ ...offramp, id: "route-base", source: { currency: "usdc", rail: "base" } }],
          },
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
          { query: { provider: "panda", currency: "MXN", direction: "off", externalAccountId: "pa-1" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          quote: { buy: "19.75", sell: "19.75" },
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
        expect(requested(fetch).at(-1)).toStrictEqual([
          "GET /exchange-rates?sourceCurrency=usdc&sourceRail=optimism&destinationCurrency=mxn&destinationRail=mx_spei",
          undefined,
        ]);
        expect(requested(fetch).at(-2)).toStrictEqual(["GET /payment-routes?userId=rampPandaId&limit=100", undefined]);
        expect(requested(fetch).at(-3)).toStrictEqual([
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
          "GET /payment-routes": {
            paymentRoutes: [{ ...offramp, id: "route-base", source: { currency: "usdc", rail: "base" } }],
          },
          "GET /payment-accounts": [paymentAccount],
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "MXN", direction: "offramp", externalAccountId: "pa-1" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "external account currency mismatch" });
        expect(requested(fetch).map(([call]) => call)).not.toContain("POST /payment-routes");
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
        expect(requested(fetch).map(([call]) => call)).not.toContain("POST /payment-routes");
      });

      it.each([
        ["without a route", []],
        ["whose routes were all deleted", [{ ...offramp, status: "deleted" }]],
      ])("returns 400 without a new route for an external account %s", async (_, own) => {
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "1" },
          "GET /payment-routes": {
            paymentRoutes: [
              onramp,
              ...own,
              {
                ...offramp,
                id: "route-other",
                destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
              },
            ],
          },
          "GET /payment-accounts": [paymentAccount],
        });

        const response = await appClient.quote.$get(
          { query: { provider: "panda", currency: "USD", direction: "offramp", externalAccountId: "pa-1" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "external account not found" });
        expect(requested(fetch).map(([call]) => call)).not.toContain("POST /payment-routes");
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
        expect(requested(fetch).at(-1)).toStrictEqual([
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

      it("rethrows an invalid panda response", async () => {
        api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /exchange-rates": { exchangeRate: "1" },
          "GET /payment-routes": () => Response.json({ id: 1 }),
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

      it("drops the new payment account and route when the new offramp route is frozen", async () => {
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [],
          "POST /payment-accounts": paymentAccount,
          "POST /payment-routes": { ...offramp, status: "frozen" },
          "GET /payment-routes": { paymentRoutes: [{ ...offramp, status: "frozen" }] },
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"].$post(
          { json: input },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "route on hold" });
        expect(requested(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([
          ["DELETE /payment-routes/route-off", undefined],
          ["DELETE /payment-accounts/pa-1", undefined],
        ]);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("reports the new payment account panda fails to drop after its route came back frozen", async () => {
        api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [],
          "POST /payment-accounts": paymentAccount,
          "POST /payment-routes": { ...offramp, status: "frozen" },
          "GET /payment-routes": { paymentRoutes: [{ ...offramp, status: "frozen" }] },
          "DELETE /payment-routes/route-off": () => new Response("conflict", { status: 409 }),
        });

        const response = await appClient["external-account"].$post(
          { json: input },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "route on hold" });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new ServiceError("Panda", 409, "conflict"), {
          level: "error",
        });
      });

      it("saves the contact when the created route has its deposit address only on the reread", async () => {
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [],
          "POST /payment-accounts": paymentAccount,
          "POST /payment-routes": { ...offramp, depositAddresses: undefined },
          "GET /payment-routes": { paymentRoutes: [offramp] },
        });

        const response = await appClient["external-account"].$post(
          { json: input },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.not.toHaveProperty("inReview");
        expect(requested(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([]);
      });

      it("drops the new payment account when panda refuses its offramp route", async () => {
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [],
          "POST /payment-accounts": paymentAccount,
          "POST /payment-routes": () => new Response("bad request", { status: 400 }),
          "DELETE /payment-accounts/pa-1": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"].$post(
          { json: input },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "route on hold" });
        expect(requested(fetch).map(([call]) => call)).toContain("DELETE /payment-accounts/pa-1");
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new ServiceError("Panda", 400, "bad request"), {
          level: "error",
        });
      });

      it("reports the new payment account panda fails to drop after refusing its offramp route", async () => {
        api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [],
          "POST /payment-accounts": paymentAccount,
          "POST /payment-routes": () => new Response("bad request", { status: 400 }),
          "DELETE /payment-accounts/pa-1": () => new Response("conflict", { status: 409 }),
        });

        const response = await appClient["external-account"].$post(
          { json: input },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "route on hold" });
        expect(captureException).toHaveBeenCalledTimes(2);
        expect(captureException).toHaveBeenNthCalledWith(2, new ServiceError("Panda", 409, "conflict"), {
          level: "error",
        });
      });

      it("returns the saved payment account in review when the new offramp route is pending", async () => {
        api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [],
          "POST /payment-accounts": paymentAccount,
          "POST /payment-routes": { ...offramp, status: "pending", depositAddresses: undefined },
          "GET /payment-routes": { paymentRoutes: [{ ...offramp, status: "pending", depositAddresses: undefined }] },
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

      it("returns the new payment account in review when the reread of its pending route fails", async () => {
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [],
          "POST /payment-accounts": paymentAccount,
          "POST /payment-routes": { ...offramp, status: "pending", depositAddresses: undefined },
          "GET /payment-routes": () => new Response("unavailable", { status: 503 }),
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
        expect(requested(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([]);
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new ServiceError("Panda", 503, "unavailable"), {
          level: "error",
        });
      });

      it("drops the new payment account and route when the reread of its frozen route fails", async () => {
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [],
          "POST /payment-accounts": paymentAccount,
          "POST /payment-routes": { ...offramp, status: "frozen" },
          "GET /payment-routes": () => new Response("unavailable", { status: 503 }),
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"].$post(
          { json: input },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "route on hold" });
        expect(requested(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([
          ["DELETE /payment-routes/route-off", undefined],
          ["DELETE /payment-accounts/pa-1", undefined],
        ]);
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new ServiceError("Panda", 503, "unavailable"), {
          level: "error",
        });
      });

      it("keeps the new contact when the reread of its active route without deposit address fails", async () => {
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [],
          "POST /payment-accounts": paymentAccount,
          "POST /payment-routes": { ...offramp, depositAddresses: undefined },
          "GET /payment-routes": () => new Response("unavailable", { status: 503 }),
        });

        const response = await appClient["external-account"].$post(
          { json: input },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
        expect(requested(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([]);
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
        expect(requested(fetch).slice(2)).toStrictEqual([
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

      it("reuses the saved payment account with the same details", async () => {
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
        expect(requested(fetch).map(([call]) => call)).toStrictEqual([
          "GET /issuing/users/rampPandaId",
          "GET /payment-accounts?userId=rampPandaId&limit=100",
          "GET /payment-routes?userId=rampPandaId&limit=100",
        ]);
      });

      it("reuses the saved payment account panda lists with an empty second address line", async () => {
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [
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
                  addressLine2: null,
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
          "GET /payment-routes": { paymentRoutes: [offramp] },
        });

        const response = await appClient["external-account"].$post(
          { json: input },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        expect(requested(fetch).map(([call]) => call)).not.toContain("POST /payment-accounts");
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
        expect(requested(fetch).map(([call]) => call)).not.toContain("POST /payment-accounts");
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
        expect(requested(fetch).map(([call]) => call)).toContain("POST /payment-accounts");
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
        expect(requested(fetch)).toStrictEqual([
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
        expect(requested(fetch)[2]).toStrictEqual([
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
        expect(requested(fetch)[3]?.[1]).toStrictEqual({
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
        expect(requested(fetch).slice(2)).toStrictEqual([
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
        ["individual", { firstName: undefined }],
        ["business", { accountOwnerType: "business" as const }],
      ])("returns 400 without the %s beneficiary name", async (_, override) => {
        const fetch = api({});

        const response = await appClient["external-account"].$post(
          { json: { ...input, ...override } as never },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "bad request" });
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
        await expect(response.json()).resolves.toStrictEqual({ code: "bad request" });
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
        expect(requested(fetch).map(([call]) => call)).not.toContain("POST /payment-routes");
      });

      it.each([
        [
          "creating",
          () =>
            appClient["external-account"].$post(
              { json: { ...input, routingNumber: "1" } },
              { headers: { "test-credential-id": "ramp-test" } },
            ),
        ],
        [
          "editing",
          () =>
            appClient["external-account"][":id"].$patch(
              {
                param: { id: "pa-1" },
                json: { provider: "panda", currency: "USD", account: { routingNumber: "1" } },
              },
              { headers: { "test-credential-id": "ramp-test" } },
            ),
        ],
      ])("redacts the bank details in sentry events when %s a contact", async (_, send) => {
        const addEventProcessor = vi.spyOn(getIsolationScope(), "addEventProcessor");

        const response = await send();

        expect(response.status).toBe(400);
        const processor = addEventProcessor.mock.calls.at(-1)?.[0];
        expect(
          processor?.({ request: { data: JSON.stringify(input) }, contexts: { validation: { input } } }, {}),
        ).toStrictEqual({
          request: {
            data: JSON.stringify({
              ...input,
              firstName: "[redacted]",
              lastName: "[redacted]",
              accountNumber: "[redacted]",
              routingNumber: "[redacted]",
              address: "[redacted]",
            }),
          },
          contexts: {
            validation: {
              input: {
                ...input,
                firstName: "[redacted]",
                lastName: "[redacted]",
                accountNumber: "[redacted]",
                routingNumber: "[redacted]",
                address: "[redacted]",
              },
            },
          },
        });
      });

      it("redacts clabe, tax ids, pix codes, business and owner names in sentry events", async () => {
        const addEventProcessor = vi.spyOn(getIsolationScope(), "addEventProcessor");
        const body = {
          provider: "panda" as const,
          currency: "MXN" as const,
          accountOwnerType: "business" as const,
          businessName: "Acme",
          clabe: "1",
        };

        const response = await appClient["external-account"].$post(
          { json: body },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        const processor = addEventProcessor.mock.calls.at(-1)?.[0];
        expect(
          processor?.(
            {
              request: {
                data: JSON.stringify({
                  ...body,
                  accountOwnerName: "Jane Roe",
                  sortCode: "1",
                  account: { documentNumber: "1", brCode: "1" },
                }),
              },
            },
            {},
          ),
        ).toStrictEqual({
          request: {
            data: JSON.stringify({
              ...body,
              businessName: "[redacted]",
              clabe: "[redacted]",
              accountOwnerName: "[redacted]",
              sortCode: "[redacted]",
              account: { documentNumber: "[redacted]", brCode: "[redacted]" },
            }),
          },
        });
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
        await expect(response.json()).resolves.toStrictEqual({ code: "bad request" });
        expect(listBridge).not.toHaveBeenCalled();
        expect(requested(fetch)).toStrictEqual([]);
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
        expect(requested(fetch).map(([call]) => call)).toStrictEqual([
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
        await expect(response.json()).resolves.toStrictEqual({ code: "bad request" });
        expect(getBridgeCustomer).not.toHaveBeenCalled();
        expect(requested(fetch)).toStrictEqual([]);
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
        expect(requested(fetch).slice(3)).toStrictEqual([
          ["DELETE /payment-routes/route-off", undefined],
          ["DELETE /payment-accounts/pa-1", undefined],
        ]);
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
        expect(requested(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([
          ["DELETE /payment-routes/route-off", undefined],
          ["DELETE /payment-accounts/pa-1", undefined],
        ]);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("removes the payment account when panda removed its route but the answer was lost", async () => {
        let removed = false;
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [paymentAccount],
          "GET /payment-routes": () =>
            Response.json({ paymentRoutes: [removed ? { ...offramp, status: "deleted" } : offramp] }),
          "DELETE /payment-routes/route-off": () => {
            removed = true;
            return Promise.reject(new Error("timeout"));
          },
          "DELETE /payment-accounts/pa-1": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        expect(requested(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([
          ["DELETE /payment-routes/route-off", undefined],
          ["DELETE /payment-accounts/pa-1", undefined],
        ]);
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("timeout"), { level: "error" });
      });

      it("returns 500 when panda fails to remove the route and still lists it", async () => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [paymentAccount],
          "GET /payment-routes": { paymentRoutes: [offramp] },
          "DELETE /payment-routes/route-off": () => Promise.reject(new Error("timeout")),
        });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
        expect(requested(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([
          ["DELETE /payment-routes/route-off", undefined],
        ]);
      });

      it("keeps the payment account when panda refuses to remove its route", async () => {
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

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "withdrawal in progress" });
        expect(requested(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([
          ["DELETE /payment-routes/route-off", undefined],
        ]);
      });

      it.each([401, 403])("answers 500 when panda answers %i to the route removal", async (status) => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [paymentAccount],
          "GET /payment-routes": { paymentRoutes: [offramp] },
          "DELETE /payment-routes/route-off": () => new Response("denied", { status }),
        });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
        expect(requested(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([
          ["DELETE /payment-routes/route-off", undefined],
        ]);
      });

      it("keeps the usable route when panda refuses to remove another route of the contact", async () => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [paymentAccount],
          "GET /payment-routes": { paymentRoutes: [offramp, { ...offramp, id: "route-wire" }] },
          "DELETE /payment-routes/route-wire": () => new Response("conflict", { status: 409 }),
        });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "withdrawal in progress" });
        expect(requested(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([
          ["DELETE /payment-routes/route-wire", undefined],
        ]);
      });

      it.each([
        ["a frozen route here", { status: "frozen" }, {}],
        ["an active route here without a deposit address", { depositAddresses: undefined }, {}],
        [
          "a frozen route here before an active one there without a deposit address",
          { status: "frozen" },
          { depositAddresses: undefined },
        ],
      ] as const)("keeps the route on another network when panda refuses to remove %s", async (_, here, there) => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [paymentAccount],
          "GET /payment-routes": {
            paymentRoutes: [
              { ...offramp, ...here },
              {
                ...offramp,
                id: "route-base",
                source: { currency: "usdc", rail: "base" },
                depositAddresses: [{ type: "onchain", rail: "base", address: deposit }],
                ...there,
              },
            ],
          },
          "DELETE /payment-routes/route-off": () => new Response("conflict", { status: 409 }),
        });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "withdrawal in progress" });
        expect(requested(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([
          ["DELETE /payment-routes/route-off", undefined],
        ]);
      });

      it("deletes a contact whose only route is frozen", async () => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [paymentAccount],
          "GET /payment-routes": { paymentRoutes: [{ ...offramp, status: "frozen" }] },
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        expect(requested(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([
          ["DELETE /payment-routes/route-off", undefined],
          ["DELETE /payment-accounts/pa-1", undefined],
        ]);
      });

      it("keeps the payment account when panda fails to remove its route", async () => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [paymentAccount],
          "GET /payment-routes": { paymentRoutes: [offramp] },
          "DELETE /payment-routes/route-off": () => new Response("unavailable", { status: 503 }),
        });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
        expect(requested(fetch).filter(([call]) => call.startsWith("DELETE"))).not.toContainEqual([
          "DELETE /payment-accounts/pa-1",
          undefined,
        ]);
      });

      it.each([
        [409, "conflict"],
        [503, "unavailable"],
      ])("removes the routes and reports the payment account panda fails to remove with %i", async (status, body) => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [paymentAccount],
          "GET /payment-routes": { paymentRoutes: [offramp] },
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response(body, { status }),
        });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        expect([
          ...new Set(
            requested(fetch)
              .map(([call]) => call)
              .filter((call) => call.startsWith("DELETE")),
          ),
        ]).toStrictEqual(["DELETE /payment-routes/route-off", "DELETE /payment-accounts/pa-1"]);
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new ServiceError("Panda", status, body), {
          level: "error",
        });
      });

      it("returns 500 on a network without a deployment", async () => {
        vi.spyOn(chains, "get").mockReturnValueOnce(chains.get(0));
        const fetch = api({
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [paymentAccount],
          "GET /payment-routes": { paymentRoutes: [offramp] },
        });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
        expect(requested(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([]);
      });

      it("deletes past queued proposals that pay no route or do not decode", async () => {
        const queued = await proposing(
          [ProposalType.RepayAtMaturity, "0x1234"],
          [ProposalType.BorrowAtMaturity, "0x1234"],
          [ProposalType.Withdraw, "0x1234"],
        );
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [paymentAccount],
          "GET /payment-routes": { paymentRoutes: [offramp] },
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "panda" } },
          { headers: { "test-credential-id": queued } },
        );

        expect(response.status).toBe(200);
        expect(requested(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([
          ["DELETE /payment-routes/route-off", undefined],
          ["DELETE /payment-accounts/pa-1", undefined],
        ]);
      });

      it.each([
        ["delete", 0xd_e1],
        ["edit", 0xd_e5],
      ] as const)("returns 400 on %s while the route deposit address holds usdc", async (action, seed) => {
        const held = parse(Address, padHex(`0x${seed.toString(16)}`, { size: 20 }));
        await wallet(privateKeyToAccount(padHex("0x69"))).exaSend(
          { name: "mint usdc", op: "tx.mint" },
          { address: usdcAddress, abi: mockERC20Abi, functionName: "mint", args: [held, 1_000_000n] },
        );
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [paymentAccount],
          "GET /payment-routes": {
            paymentRoutes: [
              {
                ...offramp,
                depositAddresses: [
                  { type: "onchain", rail: "optimism", address: held.toUpperCase().replace("0X", "0x") },
                ],
              },
            ],
          },
        });

        const response = await (action === "delete"
          ? appClient["external-account"][":id"].$delete(
              { param: { id: "pa-1" }, query: { provider: "panda" } },
              { headers: { "test-credential-id": "ramp-test" } },
            )
          : appClient["external-account"][":id"].$patch(
              {
                param: { id: "pa-1" },
                json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
              },
              { headers: { "test-credential-id": "ramp-test" } },
            ));

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "withdrawal in progress" });
        expect(requested(fetch).filter(([call]) => call.startsWith("DELETE") || call.startsWith("POST"))).toStrictEqual(
          [],
        );
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("deposit balance"), {
          level: "warning",
          fingerprint: ["{{ default }}", "deposit balance"],
          contexts: {
            deposits: {
              externalAccountId: "pa-1",
              balances: [{ address: held, network: "optimism", balance: "1000000" }],
            },
          },
        });
      });

      it("returns 400 on delete while usdc sits at a contact deposit address on another network", async () => {
        const held = parse(Address, padHex("0xde3", { size: 20 }));
        const network = chains.get(moonbeamDev.id);
        const second = clients.get(moonbeamDev.id);
        if (!network || !second) throw new Error("missing second network");
        const anvil = createTestClient({ chain: moonbeamDev, mode: "anvil", transport: http() }).extend(publicActions);
        const minter = createWalletClient({
          chain: moonbeamDev,
          transport: http(),
          account: privateKeyToAccount(generatePrivateKey()),
        });
        await anvil.setBalance({ address: minter.account.address, value: 10n ** 24n });
        await anvil.waitForTransactionReceipt({
          hash: await minter.writeContract({
            address: usdcAddress,
            abi: mockERC20Abi,
            functionName: "mint",
            args: [held, 1_000_000n],
          }),
        });
        const entries = [...chains];
        vi.spyOn(chains, Symbol.iterator).mockImplementation(() =>
          new Map([...entries, [8453, network] as const])[Symbol.iterator](),
        );
        const other = { ...second, readContract: vi.fn(second.readContract) } as typeof second;
        const get = clients.get.bind(clients);
        vi.spyOn(clients, "get").mockImplementation((id) => (id === 8453 ? other : get(id)));
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [paymentAccount],
          "GET /payment-routes": {
            paymentRoutes: [
              {
                ...offramp,
                source: { currency: "usdc", rail: "base" },
                depositAddresses: [{ type: "onchain", rail: "base", address: held }],
              },
            ],
          },
        });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "withdrawal in progress" });
        expect(requested(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([]);
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("deposit balance"), {
          level: "warning",
          fingerprint: ["{{ default }}", "deposit balance"],
          contexts: {
            deposits: { externalAccountId: "pa-1", balances: [{ address: held, network: "base", balance: "1000000" }] },
          },
        });
        expect(other.readContract).toHaveBeenCalledWith({
          address: marketUSDCAddress,
          abi: marketAbi,
          functionName: "asset",
        });
        expect(other.readContract).toHaveBeenCalledWith({
          address: usdcAddress,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [held],
        });
        await expect(
          publicClient.readContract({ address: usdcAddress, abi: erc20Abi, functionName: "balanceOf", args: [held] }),
        ).resolves.toBe(0n);
      });

      it("deletes a contact whose deposit addresses are on networks without a deployment", async () => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [paymentAccount],
          "GET /payment-routes": {
            paymentRoutes: [
              {
                ...offramp,
                id: "route-sol",
                source: { currency: "usdc", rail: "solana" },
                depositAddresses: [
                  { type: "onchain", rail: "solana", address: "7EcDhSYGxXyscszYEp35KHN8vvw3svAuLKTzXwCFLtV" },
                ],
              },
              {
                ...offramp,
                source: { currency: "usdc", rail: "arbitrum" },
                depositAddresses: [{ type: "onchain", rail: "arbitrum", address: padHex("0xde4", { size: 20 }) }],
              },
            ],
          },
          "DELETE /payment-routes/route-sol": () => new Response(null, { status: 204 }),
          "DELETE /payment-routes/route-off": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-1": () => new Response(null, { status: 204 }),
        });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        expect(requested(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([
          ["DELETE /payment-routes/route-sol", undefined],
          ["DELETE /payment-routes/route-off", undefined],
          ["DELETE /payment-accounts/pa-1", undefined],
        ]);
      });

      it("returns 400 while a redemption to the route is queued", async () => {
        const queued = await proposing([ProposalType.Redeem, payee(deposit)]);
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
        expect(requested(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([]);
      });

      it.each([
        ["processing", "pa-1", 400],
        ["pending_review", "pa-1", 400],
        ["settled", "pa-1", 200],
        ["processing", "pa-2", 200],
      ] as const)("answers a %s panda transfer to %s with %i", async (state, id, status) => {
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
        expect(requested(fetch).filter(([call]) => call.startsWith("DELETE"))).toHaveLength(status === 400 ? 0 : 2);
      });

      it("stops paging panda transfers when panda repeats the last page", async () => {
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
        expect(requested(fetch).filter(([call]) => call.startsWith("GET /issuing/transactions"))).toStrictEqual([
          ["GET /issuing/transactions?userId=rampPandaId&limit=100&type=transfer", undefined],
          ["GET /issuing/transactions?userId=rampPandaId&limit=100&cursor=transfer-99&type=transfer", undefined],
        ]);
      });

      it("reads every page of panda transfers before deleting", async () => {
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
        expect(requested(fetch).map(([call]) => call)).toContain(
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
        expect(requested(fetch).map(([call]) => call)).not.toContainEqual(expect.stringMatching(/^DELETE /));
      });

      it("rethrows unknown panda error", async () => {
        api({
          "GET /issuing/transactions": [],
          "GET /payment-accounts": [paymentAccount],
          "GET /payment-routes": () => new Response("unavailable", { status: 503 }),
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
        expect(requested(fetch).map(([call]) => call)).toStrictEqual([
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

      it.each([
        ["changes nothing on a contact without a route", "checking", []],
        ["changes nothing on a contact whose routes were all deleted", "checking", [{ ...offramp, status: "deleted" }]],
        ["changes a contact without a route", "savings", []],
        ["changes a contact whose routes were all deleted", "savings", [{ ...offramp, status: "deleted" }]],
      ] as const)("returns 400 when the edit %s", async (_, checkingOrSavings, routes) => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /payment-routes": { paymentRoutes: routes },
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved],
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "external account not found" });
        expect(requested(fetch).filter(([call]) => !call.startsWith("GET"))).toStrictEqual([]);
      });

      it("replaces a saved payment account panda lists with an empty second address line", async () => {
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [
            {
              ...saved,
              externalFiatAccount: {
                ...saved.externalFiatAccount,
                beneficiaryAddress: { ...saved.externalFiatAccount.beneficiaryAddress, addressLine2: null },
              },
            },
          ],
          "POST /payment-accounts": { ...saved, id: "pa-2" },
          "POST /payment-routes": {
            ...offramp,
            id: "route-new",
            destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
          },
          "GET /payment-routes": { paymentRoutes: [offramp] },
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
        await expect(response.json()).resolves.toMatchObject({ id: "pa-2" });
        expect(requested(fetch).find(([call]) => call === "POST /payment-accounts")?.[1]).toStrictEqual({
          type: "externalFiatAccount",
          userId: "rampPandaId",
          nickname: "John Doe",
          externalFiatAccount: { ...saved.externalFiatAccount, bankAccountType: "savings" },
        });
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
        expect(requested(fetch).find(([call]) => call === "POST /payment-routes")?.[1]).toMatchObject({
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
        expect(requested(fetch).map(([call]) => call)).toStrictEqual([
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
        expect(requested(fetch).map(([call]) => call)).toStrictEqual([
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
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new ServiceError("Panda", 409, "conflict"), {
          level: "error",
        });
      });

      it("keeps the contact and drops the corrected one when panda refuses to remove an old route", async () => {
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
          "DELETE /payment-routes/route-new": () => new Response(null, { status: 204 }),
          "DELETE /payment-accounts/pa-2": () => new Response("not found", { status: 404 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "withdrawal in progress" });
        expect(
          requested(fetch)
            .map(([call]) => call)
            .filter((call) => call.startsWith("DELETE")),
        ).toStrictEqual([
          "DELETE /payment-routes/route-wire",
          "DELETE /payment-routes/route-off",
          "DELETE /payment-routes/route-new",
          "DELETE /payment-accounts/pa-2",
        ]);
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new ServiceError("Panda", 409, "conflict"), {
          level: "error",
        });
      });

      it.each([
        ["on this network", { ...offramp, id: "route-usable" }],
        ["on another network", { ...offramp, id: "route-usable", source: { currency: "usdc", rail: "base" } }],
      ])("keeps the usable old route %s when panda refuses to remove another", async (_, usableRoute) => {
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
          "GET /payment-routes": {
            paymentRoutes: [
              usableRoute,
              { ...offramp, id: "route-other", source: usableRoute.source, status: "frozen" },
            ],
          },
          "DELETE /payment-routes/route-other": () => new Response("conflict", { status: 409 }),
          "DELETE /payment-routes/route-new": () => new Response(null, { status: 204 }),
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
        await expect(response.json()).resolves.toStrictEqual({ code: "withdrawal in progress" });
        expect(
          requested(fetch)
            .map(([call]) => call)
            .filter((call) => call.startsWith("DELETE")),
        ).toStrictEqual([
          "DELETE /payment-routes/route-other",
          "DELETE /payment-routes/route-new",
          "DELETE /payment-accounts/pa-2",
        ]);
      });

      it("reports the corrected payment account panda fails to drop after refusing to remove an old route", async () => {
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
          "DELETE /payment-routes/route-off": () => new Response("conflict", { status: 409 }),
          "DELETE /payment-routes/route-new": () => new Response("bad request", { status: 400 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "withdrawal in progress" });
        expect(
          requested(fetch)
            .map(([call]) => call)
            .filter((call) => call.startsWith("DELETE")),
        ).toStrictEqual(["DELETE /payment-routes/route-off", "DELETE /payment-routes/route-new"]);
        expect(captureException).toHaveBeenCalledTimes(2);
        expect(captureException).toHaveBeenNthCalledWith(1, new ServiceError("Panda", 409, "conflict"), {
          level: "error",
        });
        expect(captureException).toHaveBeenNthCalledWith(2, new ServiceError("Panda", 400, "bad request"), {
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
        expect(requested(fetch).slice(-2)).toStrictEqual([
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

      it("rethrows an invalid panda response", async () => {
        api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": () => Response.json({ id: 1 }),
          "GET /payment-routes": { paymentRoutes: [offramp] },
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
        expect(requested(fetch).at(-1)).toStrictEqual(["DELETE /payment-accounts/pa-1", undefined]);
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
        expect(requested(fetch).at(-1)).toStrictEqual(["DELETE /payment-accounts/pa-1", undefined]);
      });

      it("answers the corrected contact and reports the old payment account panda fails to remove", async () => {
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

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({ id: "pa-2" });
        expect(requested(fetch).at(-1)).toStrictEqual(["DELETE /payment-accounts/pa-1", undefined]);
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new ServiceError("Panda", 500, ""), {
          level: "error",
        });
      });

      it("keeps the contact while the route of the reused payment account is on hold", async () => {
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
        expect(requested(fetch).filter(([call]) => !call.startsWith("GET"))).toStrictEqual([]);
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
        expect(requested(fetch).slice(4)).toStrictEqual([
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
          requested(fetch)
            .map(([call]) => call)
            .filter((call) => call.startsWith("DELETE")),
        ).toStrictEqual([
          "DELETE /payment-routes/route-off",
          "DELETE /payment-routes/route-off",
          "DELETE /payment-accounts/pa-1",
        ]);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("keeps the corrected payment account when panda removed the old route but its answer failed", async () => {
        let removed = false;
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved],
          "GET /payment-routes": () =>
            Response.json({ paymentRoutes: [removed ? { ...offramp, status: "deleted" } : offramp] }),
          "POST /payment-accounts": { ...saved, id: "pa-2" },
          "POST /payment-routes": {
            ...offramp,
            id: "route-2",
            destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
          },
          "DELETE /payment-routes/route-off": () => {
            removed = true;
            return Promise.reject(new Error("timeout"));
          },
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
        await expect(response.json()).resolves.toMatchObject({ id: "pa-2" });
        expect(requested(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([
          ["DELETE /payment-routes/route-off", undefined],
          ["DELETE /payment-accounts/pa-1", undefined],
        ]);
        expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("timeout"), { level: "error" });
      });

      it("drops the corrected payment account while panda keeps rate limiting the old route removal", async () => {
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
            Response.json({ error: "TooManyRequestsError", message: "slow down" }, { status: 429 }),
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

        expect(response.status).toBe(500);
        expect(requested(fetch).slice(-2)).toStrictEqual([
          ["DELETE /payment-routes/route-2", undefined],
          ["DELETE /payment-accounts/pa-2", undefined],
        ]);
      });

      it.each([
        ["a withdrawal", ProposalType.Withdraw, payee(deposit)],
        [
          "a loan",
          ProposalType.BorrowAtMaturity,
          encodeAbiParameters(
            [
              {
                type: "tuple",
                components: [
                  { name: "maturity", type: "uint256" },
                  { name: "maxAssets", type: "uint256" },
                  { name: "receiver", type: "address" },
                ],
              },
            ],
            [{ maturity: 0n, maxAssets: 1_000_000n, receiver: deposit }],
          ),
        ],
      ] as const)("returns 400 while %s to the contact is queued", async (_, proposalType, data) => {
        const queued = await proposing([proposalType, data]);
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
        expect(requested(fetch)).toHaveLength(3);
        expect(requested(fetch).filter(([call]) => call.startsWith("GET /issuing/transactions"))).toStrictEqual([]);
      });

      it("returns 400 while a withdrawal to the contact is queued on another network", async () => {
        const network = chains.get(moonbeamDev.id);
        if (!network) throw new Error("missing second network");
        const queued = await proposingOn(moonbeamDev, [ProposalType.Withdraw, payee(deposit)]);
        const entries = [...chains];
        vi.spyOn(chains, Symbol.iterator).mockImplementation(() =>
          new Map([...entries, [8453, network] as const])[Symbol.iterator](),
        );
        const get = clients.get.bind(clients);
        vi.spyOn(clients, "get").mockImplementation((id) => get(id === 8453 ? moonbeamDev.id : id));
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [saved],
          "GET /payment-routes": {
            paymentRoutes: [
              {
                ...offramp,
                source: { currency: "usdc", rail: "base" },
                depositAddresses: [{ type: "onchain", rail: "base", address: deposit }],
              },
            ],
          },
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
        expect(requested(fetch).filter(([call]) => !call.startsWith("GET "))).toStrictEqual([]);
      });

      it("answers 500 and writes nothing to panda when the proposals read on another network fails", async () => {
        const entries = [...chains];
        vi.spyOn(chains, Symbol.iterator).mockImplementation(() =>
          new Map([...entries, ...entries.map(([, deployment]) => [8453, deployment] as const)])[Symbol.iterator](),
        );
        const read = publicClient.readContract;
        const other = {
          ...publicClient,
          readContract: vi.fn(((parameters: Parameters<typeof read>[0]) =>
            parameters.functionName === "pendingProposals"
              ? Promise.reject(new Error("rpc down"))
              : read(parameters)) as typeof read),
        } as typeof publicClient;
        vi.spyOn(clients, "get").mockImplementation((id) => (id === 8453 ? other : publicClient));
        const fetch = api({
          "GET /issuing/transactions": [],
          "GET /issuing/users/rampPandaId": pandaUser,
          "GET /payment-accounts": [paymentAccount],
          "GET /payment-routes": {
            paymentRoutes: [
              {
                ...offramp,
                source: { currency: "usdc", rail: "base" },
                depositAddresses: [{ type: "onchain", rail: "base", address: deposit }],
              },
            ],
          },
        });

        const response = await appClient["external-account"][":id"].$delete(
          { param: { id: "pa-1" }, query: { provider: "panda" } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
        expect(requested(fetch).filter(([call]) => !call.startsWith("GET "))).toStrictEqual([]);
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
        expect(requested(fetch).map(([call]) => call)).toStrictEqual([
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
        const requests = requested(fetch).map(([call]) => call);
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
        expect(requested(fetch)[4]?.[1]).toStrictEqual({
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

      it("drops the corrected payment account when panda fails the relisting of its pending route", async () => {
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

        expect(response.status).toBe(500);
        expect(requested(fetch).map(([call]) => call.split("?")[0])).toStrictEqual([
          "GET /issuing/users/rampPandaId",
          expect.stringMatching(/^GET \/(payment-accounts|payment-routes|issuing\/transactions)$/),
          expect.stringMatching(/^GET \/(payment-accounts|payment-routes|issuing\/transactions)$/),
          expect.stringMatching(/^GET \/(payment-accounts|payment-routes|issuing\/transactions)$/),
          "POST /payment-accounts",
          "POST /payment-routes",
          "GET /payment-routes",
          "DELETE /payment-routes/route-2",
          "DELETE /payment-accounts/pa-2",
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
        expect(requested(fetch)[4]?.[1]).toStrictEqual({
          type: "externalFiatAccount",
          userId: "rampPandaId",
          nickname: "John Doe",
          externalFiatAccount: saved.externalFiatAccount,
        });
      });

      it("replaces the payment account at once and answers it in review while panda reviews its route", async () => {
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
          addressValid: false,
          inReview: true,
        });
        expect(
          requested(fetch)
            .slice(4)
            .map(([call]) => call),
        ).toStrictEqual([
          "POST /payment-accounts",
          "POST /payment-routes",
          "GET /payment-routes?userId=rampPandaId&limit=100",
          "DELETE /payment-routes/route-off",
          "DELETE /payment-accounts/pa-1",
        ]);
        expect(captureException).not.toHaveBeenCalled();
      });

      it("replaces the payment account when panda lists its new route as active", async () => {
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
          requested(fetch)
            .slice(4)
            .map(([call]) => call),
        ).toStrictEqual([
          "POST /payment-accounts",
          "POST /payment-routes",
          "GET /payment-routes?userId=rampPandaId&limit=100",
          "DELETE /payment-routes/route-off",
          "DELETE /payment-accounts/pa-1",
        ]);
        expect(captureException).not.toHaveBeenCalled();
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
        expect(requested(fetch).map(([call]) => call)).not.toContainEqual(expect.stringMatching(/^DELETE /));
      });

      it("keeps the old payment account and drops the corrected one when its active route has no deposit address", async () => {
        const held = {
          ...offramp,
          id: "route-2",
          destination: { ...offramp.destination, address: { type: "paymentAccount", id: "pa-2" } },
          depositAddresses: [],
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
          requested(fetch)
            .slice(4)
            .map(([call]) => call),
        ).toStrictEqual([
          "POST /payment-accounts",
          "POST /payment-routes",
          "GET /payment-routes?userId=rampPandaId&limit=100",
          "DELETE /payment-routes/route-2",
          "DELETE /payment-accounts/pa-2",
        ]);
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
        expect(requested(fetch).map(([call]) => call)).not.toContain("POST /payment-accounts");
        expect(requested(fetch).at(-1)?.[0]).toBe("DELETE /payment-accounts/pa-1");
      });

      it("replaces the payment account with a reused one whose route is in review", async () => {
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
                status: "pending",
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
          addressValid: false,
          inReview: true,
        });
        expect(requested(fetch).slice(-2)).toStrictEqual([
          ["DELETE /payment-routes/route-off", undefined],
          ["DELETE /payment-accounts/pa-1", undefined],
        ]);
      });

      it("keeps a reused payment account when panda refuses to remove the old route", async () => {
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
          "DELETE /payment-routes/route-off": () => new Response("conflict", { status: 409 }),
        });

        const response = await appClient["external-account"][":id"].$patch(
          {
            param: { id: "pa-1" },
            json: { provider: "panda", currency: "USD", account: { checkingOrSavings: "savings" } },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "withdrawal in progress" });
        expect(
          requested(fetch)
            .map(([call]) => call)
            .filter((call) => call.startsWith("DELETE")),
        ).toStrictEqual(["DELETE /payment-routes/route-off"]);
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
        expect(requested(fetch)).toHaveLength(3);
        expect(requested(fetch).filter(([call]) => call.startsWith("GET /issuing/transactions"))).toStrictEqual([]);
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
        await expect(response.json()).resolves.toStrictEqual({ code: "bad request" });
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
        expect(requested(fetch)).toHaveLength(1);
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
        expect(requested(fetch)).toHaveLength(0);
      });

      it("returns 400 without an address or account change", async () => {
        const response = await appClient["external-account"][":id"].$patch(
          { param: { id: "pa-1" }, json: { provider: "panda", currency: "USD", account: {} } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "bad request" });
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
          { query: { include: ["manteca-on", "manteca-off", "bridge-on", "bridge-off", "panda-on", "panda-off"] } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          manteca: {
            provider: "manteca",
            on: { currencies: [] },
            off: { currencies: [] },
            status: "NOT_AVAILABLE",
          },
          bridge: {
            provider: "bridge",
            on: { currencies: ["USD", "EUR"] },
            off: { currencies: ["USD", "EUR"] },
            status: "ACTIVE",
          },
          panda: {
            provider: "panda",
            on: { currencies: ["USD", "MXN"] },
            off: { currencies: ["USD", "MXN"] },
            status: "ACTIVE",
            holder: { beneficiaryType: "business", name: "Acme LLC" },
          },
        });
        expect(requested(fetch)).toStrictEqual([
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
          { query: { include: ["manteca-on", "manteca-off", "bridge-on", "bridge-off", "panda-on", "panda-off"] } },
          { headers: { "test-credential-id": "ramp-bridge" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({
          bridge: { on: { currencies: ["USD", "EUR"] }, off: { currencies: ["USD", "EUR"] } },
          panda: {
            provider: "panda",
            on: { currencies: ["USD", "MXN"] },
            off: { currencies: ["USD", "MXN"] },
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
        expect(requested(fetch).slice(2)).toStrictEqual([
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
        expect(requested(fetch).slice(1)).toStrictEqual([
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
        expect(requested(fetch)[2]).toStrictEqual([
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
        expect(requested(fetch).filter(([call]) => call.startsWith("GET /payment-accounts"))).toStrictEqual([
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
        expect(requested(fetch).filter(([call]) => call.startsWith("GET /payment-accounts"))).toStrictEqual([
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
        expect(requested(fetch)).toContainEqual(["GET /payment-accounts?companyId=company-1&limit=100", undefined]);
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
        await expect(response.json()).resolves.toStrictEqual({ code: "ok" });
        expect(requested(fetch).slice(1, 3)).toStrictEqual([
          ["GET /payment-accounts?companyId=company-1&limit=100", undefined],
          ["GET /payment-routes?companyId=company-1&limit=100", undefined],
        ]);
        expect(requested(fetch).filter(([call]) => call.startsWith("DELETE"))).toStrictEqual([
          ["DELETE /payment-routes/route-off", undefined],
          ["DELETE /payment-accounts/pa-1", undefined],
        ]);
        expect(captureException).not.toHaveBeenCalled();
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

async function save(
  bodies: object[],
  createdAt = new Date(),
  credentialId = "ramp-test",
  id: Hex = padHex(`0x${crypto.randomUUID().replaceAll("-", "")}`, { size: 32 }),
) {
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

const fixture = await publicClient.getContractEvents({
  address: entryPoint06Address,
  abi: entryPoint06Abi,
  eventName: "UserOperationEvent",
  strict: true,
  fromBlock: 0n,
});

async function mockAge(blockNumber: bigint, seconds: number) {
  const { timestamp } = await publicClient.getBlock({ blockNumber });
  vi.setSystemTime(Number(timestamp + BigInt(seconds)) * 1000);
  onTestFinished(() => {
    vi.useRealTimers();
  });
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

const foreignPassportAccount = {
  ...basicAccount,
  attributes: {
    ...basicAccount.attributes,
    fields: {
      ...basicAccount.attributes.fields,
      documents: {
        value: [
          {
            value: {
              id_class: { value: "pp" },
              id_number: { value: "P1234567" },
              id_issuing_country: { value: "PT" },
              id_document_id: { value: "doc_pp" },
            },
          },
        ],
      },
    },
  },
};

const foreignAccount = {
  ...basicAccount,
  attributes: {
    ...basicAccount.attributes,
    fields: {
      ...basicAccount.attributes.fields,
      documents: {
        value: [
          {
            value: {
              id_class: { value: "id" },
              id_number: { value: "30123456" },
              id_issuing_country: { value: "BR" },
              id_document_id: { value: "doc_id" },
            },
          },
        ],
      },
    },
  },
};

function licenseAccount(number: string, issuer = "BR") {
  return {
    ...basicAccount,
    attributes: {
      ...basicAccount.attributes,
      fields: {
        ...basicAccount.attributes.fields,
        documents: {
          value: [
            {
              value: {
                id_class: { value: "dl" },
                id_number: { value: number },
                id_issuing_country: { value: issuer },
                id_document_id: { value: `doc_${number}` },
              },
            },
          ],
        },
      },
    },
  };
}

const argentineLicense = licenseAccount("12.345.678", "AR");

function licenseDocument(id: string) {
  return Promise.resolve({
    id,
    attributes: {
      "back-photo": null,
      "front-photo": null,
      "selfie-photo": null,
      "id-class": "dl",
      "document-number": id === "doc_cnh" ? "529.982.247-25" : undefined,
    },
  });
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

function screening() {
  return vi
    .spyOn(bridge, "onboarding")
    .mockImplementation((_params, _database, _persona, screen) => screen().then(() => undefined));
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

const mockERC20Abi = [
  {
    type: "function",
    name: "mint",
    inputs: [{ type: "address" }, { type: "uint256" }],
    outputs: [],
    stateMutability: "nonpayable",
  },
] as const;

function requested(fetch: ReturnType<typeof api>) {
  return fetch.mock.calls.flatMap(([request, init]) => {
    const url = new URL(request instanceof Request ? request.url : request);
    if (url.hostname === "localhost" || url.hostname === "127.0.0.1") return [];
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    return [[`${init?.method ?? "GET"} ${url.pathname}${url.search}`, body] as const];
  });
}

function proposing(...proposals: [ProposalType, Hex][]) {
  return proposingOn(chain, ...proposals);
}

async function proposingOn(network: Chain, ...proposals: [ProposalType, Hex][]) {
  const client = createTestClient({ chain: network, mode: "anvil", transport: http() }).extend(publicActions);
  const owner = createWalletClient({
    chain: network,
    transport: http(),
    account: privateKeyToAccount(generatePrivateKey()),
  });
  const account = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.account.address), y: zeroHash });
  await Promise.all([
    client.setBalance({ address: owner.account.address, value: 10n ** 24n }),
    database.insert(credentials).values({
      id: account,
      publicKey: new Uint8Array(hexToBytes(owner.account.address)),
      account,
      factory: exaAccountFactoryAddress,
      pandaId: "rampPandaId",
    }),
  ]);
  await client.waitForTransactionReceipt({
    hash: await owner.writeContract({
      address: exaAccountFactoryAddress,
      abi: exaAccountFactoryAbi,
      functionName: "createAccount",
      args: [0n, [{ x: hexToBigInt(owner.account.address), y: 0n }]],
    }),
  });
  const { status } = await client.waitForTransactionReceipt({
    hash: await owner.writeContract({
      address: account,
      abi: upgradeableModularAccountAbi,
      functionName: "executeBatch",
      gas: 6_666_666n,
      args: [
        proposals.map(([proposalType, data]) => ({
          target: account,
          value: 0n,
          data: encodeFunctionData({
            abi: exaPluginAbi,
            functionName: "propose",
            args: [marketUSDCAddress, 1_000_000n, proposalType, data],
          }),
        })),
      ],
    }),
  });
  expect(status).toBe("success");
  return account;
}

function payee(address: Hex) {
  return encodeAbiParameters([{ type: "address" }], [address]);
}
