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
import { nonEmpty, parse, pipe, string, ValiError, type InferOutput } from "valibot";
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
  keccak256,
  padHex,
  parseAbi,
  parseEventLogs,
  publicActions,
  testActions,
  toBytes,
  walletActions,
  zeroAddress,
  zeroHash,
  type HttpTransport,
  type PrivateKeyAccount,
  type PublicClient,
} from "viem";
import { entryPoint06Abi, entryPoint06Address, getUserOperationHash } from "viem/account-abstraction";
import { generatePrivateKey, privateKeyToAccount, privateKeyToAddress } from "viem/accounts";
import { anvil, base } from "viem/chains";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import deriveAddress from "@exactly/common/deriveAddress";
import chain, {
  chains,
  exaAccountFactoryAbi,
  exaAccountFactoryAddress,
  exaPluginAbi,
  exaPreviewerAbi,
  exaPreviewerAddress,
  marketAbi,
  marketUSDCAddress,
  marketWETHAddress,
  upgradeableModularAccountAbi,
  usdcAddress,
} from "@exactly/common/generated/chain";
import ProposalType from "@exactly/common/ProposalType";
import { business } from "@exactly/common/tenants";
import { Address, type Hex } from "@exactly/common/validation";
import deploy from "@exactly/plugin/deploy.json";

import route from "../../api/ramp";
import database, { credentials, transactions } from "../../database";
import authenticate from "../../middleware/auth";
import createPersona, {
  ADDRESS_TEMPLATE,
  MANTECA_TEMPLATE_EXTRA_FIELDS,
  MANTECA_TEMPLATE_WITH_ID_CLASS,
  PANDA_TEMPLATE,
  PAY_TEMPLATE,
} from "../../utils/persona";
import publicClient, { clients } from "../../utils/publicClient";
import createBridge from "../../utils/ramps/bridge";
import createManteca, { BalancesResponse, encodeNonceKey, type OfframpSynthetic } from "../../utils/ramps/manteca";
import redis from "../../utils/redis";
import createSardine, { session } from "../../utils/sardine";
import createSegment from "../../utils/segment";
import ServiceError from "../../utils/ServiceError";
import prepareUserOp, { networks } from "../../utils/userOp";
import createPay from "../../workers/pay/queue";
import anvilClient from "../anvilClient";

import type * as UserOpModule from "../../utils/userOp";

vi.mock("@sentry/core", { spy: true });
const buildUserOp = vi.hoisted(() =>
  vi.fn<(network: number, lock: Parameters<ReturnType<typeof prepareUserOp>["build"]>[0]) => Promise<unknown>>(),
);
vi.mock("../../utils/userOp", async (importOriginal) => {
  const original = await importOriginal<typeof UserOpModule>();
  return {
    ...original,
    default: vi.fn<typeof prepareUserOp>((credentialId, sender, network, receiver) => ({
      ...original.default(credentialId, sender, network, receiver),
      build: (paying) => buildUserOp(network, paying) as ReturnType<ReturnType<typeof prepareUserOp>["build"]>,
    })),
  };
});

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

      it("returns quote and deposit info for manteca BRL with pix details", async () => {
        vi.spyOn(manteca, "getUser").mockResolvedValue({ ...mantecaUser, exchange: "BRAZIL" as const });
        vi.spyOn(manteca, "getQuote").mockResolvedValue({ buy: "5.50", sell: "5.60" });
        vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce("0.1");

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
          min: "0.1",
        });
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
        await expect(response.json()).resolves.toStrictEqual({ quote, depositInfo: [], min: "0.1" });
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
                "do-connecting-ip": "203.0.113.7",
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
    const address = parse(Address, padHex("0x9b1e", { size: 20 }));
    const userAnyId = account.replace("0x", "");
    const externalId = `offramp-${v5(`${account}/${id}`, v5.URL)}`;
    const expireAt = new Date(Date.now() + 30 * 60_000).toISOString();
    const synthetic = {
      externalId,
      userExternalId: userAnyId,
      status: "ACTIVE" as InferOutput<typeof OfframpSynthetic>["status"],
      expireAt: expireAt as string | undefined,
      details: { depositAddress: address, price: "697.24" as string | undefined },
      stages: {
        "1": { stageType: "DEPOSIT", expireAt },
        "2": {
          stageType: "ORDER",
          side: "SELL",
          asset: "USDC",
          against: "ARS",
          assetAmount: "2",
          price: "697.24" as string | undefined,
        },
      },
    };
    const offramp = { address, amount: "2", currency: "ARS", price: "697.24", expireAt };
    const person = {
      tin: { value: "20-12345678-9" },
      name: { value: { first: { value: "Juan" }, last: { value: "Pérez" } } }, // cspell:ignore Pérez
    };

    afterEach(() =>
      database
        .delete(transactions)
        .where(and(like(transactions.credentialId, "ramp-%"), sql`${transactions.payload}->>'type' = 'offramp'`)),
    );

    function stored(row = externalId) {
      return database.query.transactions.findFirst({ where: eq(transactions.id, row) });
    }

    function quote(row: string, at: number, claim?: string, expiry = new Date(expireAt).getTime()) {
      return database.insert(transactions).values({
        id: row,
        credentialId: "ramp-test",
        hashes: [],
        payload: { type: "offramp", address, at, expireAt: expiry, ...(claim && { claim }) },
      });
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
      own = null as null | typeof synthetic,
      live = [] as (typeof synthetic)[],
      crypto = { USDC: "0" } as null | Record<string, string>,
      group = "CRYPTO_ARG",
      wallet = { USDC: "0" } as null | Record<string, string>,
    } = {}) {
      vi.spyOn(manteca, "balances").mockResolvedValueOnce(
        parse(BalancesResponse, {
          userId: "user123",
          userNumberId: "456",
          balance: {},
          balances: {
            CRYPTO_GLOBAL: { USDC: "0" },
            ...(crypto && { [group]: crypto }),
            ...(wallet && { WALLET_ARG: wallet }),
          },
          updatedAt: "2026-12-10T00:00:00Z",
        }),
      );
      vi.spyOn(manteca, "getUser").mockResolvedValueOnce(user);
      vi.spyOn(manteca, "getOfframp").mockResolvedValueOnce(own);
      vi.spyOn(manteca, "getOfframps").mockResolvedValueOnce(live);
      vi.spyOn(manteca, "getMinimum").mockResolvedValueOnce(minimum ?? undefined);
      vi.spyOn(manteca, "getDestination").mockResolvedValueOnce(destination);
      vi.spyOn(persona, "getAccount").mockResolvedValueOnce(fields ? ({ attributes: { fields } } as never) : undefined);
    }

    function post(
      json: Partial<{
        amount: string;
        currency: "ARS" | "BRL" | "COP";
        destination: string;
        id: string;
        to: string;
      }> = {},
      { credential = "ramp-test", ...options }: Parameters<typeof prepare>[0] & { credential?: string } = {},
    ) {
      prepare(options);
      return appClient.off.$post(
        { json: { id, currency: "ARS", amount: "2", destination: cbu, ...json } as never },
        { headers: { "test-credential-id": credential } },
      );
    }

    it("sends an alias of digits and dots as typed", async () => {
      vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(synthetic);

      const response = await post({ destination: "1234.5678" });

      expect(response.status).toBe(200);
      expect(manteca.getDestination).toHaveBeenCalledWith("1234.5678", "ARGENTINA");
      expect(manteca.createOfframp).toHaveBeenCalledWith(
        expect.objectContaining({ destination: { address: "1234.5678", network: "BANK_TRANSFER" } }),
      );
    });

    it("creates the offramp and stores its deposit address", async () => {
      const create = vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(synthetic);

      const response = await post();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
      expect(create).toHaveBeenCalledWith({
        externalId,
        userAnyId,
        asset: "USDC",
        against: "ARS",
        assetAmount: "2",
        disallowDebt: true,
        useOverflow: false,
        destination: { address: cbu, network: "BANK_TRANSFER" },
      });
      expect(manteca.getOfframps).toHaveBeenCalledWith(userAnyId);
      expect(manteca.balances).toHaveBeenCalledWith(mantecaUser.numberId);
      expect(manteca.getDestination).toHaveBeenCalledWith(cbu, "ARGENTINA");
      expect(captureException).not.toHaveBeenCalled();
      expect(logger.info).toHaveBeenCalledWith("offramp start", {
        "ramp.id": externalId,
        amount: "2",
        price: "697.24",
        expireAt,
      });
      await expect(stored()).resolves.toStrictEqual({
        id: externalId,
        cardId: null,
        credentialId: "ramp-test",
        hashes: [],
        payload: { type: "offramp", address, at: expect.any(Number) as number, expireAt: new Date(expireAt).getTime() },
      });
    });

    it("pays out to the account sent as to", async () => {
      const create = vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(synthetic);
      prepare();

      const response = await appClient.off.$post(
        { json: { id, currency: "ARS", amount: "2", to: ` ${cbu} ` } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
      expect(manteca.getDestination).toHaveBeenCalledExactlyOnceWith(cbu, "ARGENTINA");
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({ destination: { address: cbu, network: "BANK_TRANSFER" } }),
      );
    });

    it("returns bad offramp with both to and destination", async () => {
      const create = vi.spyOn(manteca, "createOfframp");

      const response = await post({ to: "1234.5678" });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "bad offramp" });
      expect(create).not.toHaveBeenCalled();
    });

    it("returns bad offramp without to or destination", async () => {
      const create = vi.spyOn(manteca, "createOfframp");

      const response = await appClient.off.$post(
        { json: { id, currency: "ARS", amount: "2" } as never },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({ code: "bad offramp" });
      expect(create).not.toHaveBeenCalled();
    });

    describe("in brazil", () => {
      const pix = "juan@example.com";
      const brazilian = { ...mantecaUser, exchange: "BRAZIL" as const };
      const order = { ...synthetic.stages["2"], against: "BRL", price: "5.42" };
      const real = {
        ...synthetic,
        details: { ...synthetic.details, price: "5.42" },
        stages: { ...synthetic.stages, "2": order },
      };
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
        group: "CRYPTO_GLOBAL",
      };

      it("creates the offramp to a pix key with the origin declaration", async () => {
        const create = vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(real);

        const response = await post({ currency: "BRL", destination: pix }, options);

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ ...offramp, currency: "BRL", price: "5.42" });
        expect(create).toHaveBeenCalledWith({
          externalId,
          userAnyId,
          asset: "USDC",
          against: "BRL",
          assetAmount: "2",
          disallowDebt: true,
          useOverflow: false,
          originDeclaration: {
            ownerCategory: "NON_VASP", // cspell:ignore VASP
            type: "SELF_CUSTODY",
            holder: { personType: "REAL", isNational: true, legalId: "12345678909" },
          },
          destination: { address: pix, network: "PIX" },
        });
        expect(manteca.getDestination).toHaveBeenCalledWith(pix, "BRAZIL");
        expect(captureException).not.toHaveBeenCalled();
      });

      it("ignores usdc in the argentine third-party entity", async () => {
        const create = vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(real);

        const response = await post({ currency: "BRL", destination: pix }, { ...options, wallet: { USDC: "1.5" } });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ ...offramp, currency: "BRL", price: "5.42" });
        expect(create).toHaveBeenCalledOnce();
      });

      it("returns 409 with the usdc left in the brazilian balance", async () => {
        const create = vi.spyOn(manteca, "createOfframp");

        const response = await post({ currency: "BRL", destination: pix }, { ...options, crypto: { USDC: "1.5" } });

        expect(response.status).toBe(409);
        await expect(response.json()).resolves.toStrictEqual({ code: "balance pending", amount: "1.5" });
        expect(create).not.toHaveBeenCalled();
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
        const create = vi.spyOn(manteca, "createOfframp");

        const response = await post({ currency: "BRL", destination: pix }, { ...options, ...override });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code });
        expect(create).not.toHaveBeenCalled();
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

      it("pays out to a confirmed pix holder with third-party payouts", async () => {
        const create = vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(real);
        const holder = { ...preview, recipientName: "GOMEZ PEDRO", recipientLegalId: "987******09" };
        prepare({ ...options, destination: holder });

        const response = await appClient.off.$post(
          {
            json: {
              id,
              currency: "BRL",
              amount: "2",
              destination: pix,
              recipient: { name: holder.recipientName, legalId: holder.recipientLegalId },
            },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ ...offramp, currency: "BRL", price: "5.42" });
        expect(create).toHaveBeenCalledExactlyOnceWith({
          externalId,
          userAnyId,
          asset: "USDC",
          against: "BRL",
          assetAmount: "2",
          disallowDebt: true,
          useOverflow: false,
          originDeclaration: {
            ownerCategory: "NON_VASP",
            type: "SELF_CUSTODY",
            holder: { personType: "REAL", isNational: true, legalId: "12345678909" },
          },
          destination: { address: pix, network: "PIX" },
          sender: { legalIdNationality: "BRAZIL", legalId: "12345678909", name: "Juan", surname: "Pérez" },
          recipient: { legalIdNationality: "BRAZIL" },
        });
        expect(captureException).not.toHaveBeenCalled();
        expect(logger.info).toHaveBeenCalledWith("offramp third party", { "ramp.id": externalId, reason: "tin" });
      });

      it.each([
        ["a cpf", "12345678909"],
        ["a phone", "+5511912345678"],
        ["a random key", "123e4567-e89b-12d3-a456-426614174000"],
        ["a random key of digits", "12345678-1234-4234-8234-123456789012"],
      ])("accepts %s as the pix key", async (_, key) => {
        vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(real);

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
        vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(real);

        const response = await post(
          { currency: "BRL", destination: key },
          { ...options, destination: { ...preview, destination: digits } },
        );

        expect(response.status).toBe(200);
        expect(manteca.getDestination).toHaveBeenCalledWith(digits, "BRAZIL");
        expect(manteca.createOfframp).toHaveBeenCalledWith(
          expect.objectContaining({ destination: { address: digits, network: "PIX" } }),
        );
      });

      it("answers a retry of an argentine offramp with its currency", async () => {
        const response = await post({}, { own: synthetic });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual(offramp);
      });
    });

    describe("in colombia", () => {
      const key = "@perez2025";
      const colombian = { ...mantecaUser, exchange: "COLOMBIA" as const };
      const order = { ...synthetic.stages["2"], against: "COP", price: "3950" };
      const peso = {
        ...synthetic,
        details: { ...synthetic.details, price: "3950" },
        stages: { ...synthetic.stages, "2": order },
      };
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
        group: "CRYPTO_GLOBAL",
      };

      it("creates the offramp to a bre-b key", async () => {
        const create = vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(peso);

        const response = await post({ currency: "COP", destination: key }, options);

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ ...offramp, currency: "COP", price: "3950" });
        expect(create).toHaveBeenCalledWith({
          externalId,
          userAnyId,
          asset: "USDC",
          against: "COP",
          assetAmount: "2",
          disallowDebt: true,
          useOverflow: false,
          destination: { address: key, network: "BREB" },
        });
        expect(manteca.getDestination).toHaveBeenCalledWith(key, "COLOMBIA");
        expect(captureException).not.toHaveBeenCalled();
      });

      it("pays out to a confirmed bre-b holder with third-party payouts", async () => {
        const create = vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(peso);
        const holder = { ...preview, recipientName: "GOMEZ PEDRO", recipientLegalId: "52******45" };
        prepare({ ...options, destination: holder });

        const response = await appClient.off.$post(
          {
            json: {
              id,
              currency: "COP",
              amount: "2",
              destination: key,
              recipient: { name: holder.recipientName, legalId: holder.recipientLegalId },
            },
          },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ ...offramp, currency: "COP", price: "3950" });
        expect(create).toHaveBeenCalledExactlyOnceWith({
          externalId,
          userAnyId,
          asset: "USDC",
          against: "COP",
          assetAmount: "2",
          disallowDebt: true,
          useOverflow: false,
          destination: { address: key, network: "BREB" },
          sender: { legalIdNationality: "COLOMBIA", legalId: "1012345645", name: "Juan", surname: "Pérez" },
          recipient: { legalIdNationality: "COLOMBIA" },
        });
        expect(captureException).not.toHaveBeenCalled();
        expect(logger.info).toHaveBeenCalledWith("offramp third party", { "ramp.id": externalId, reason: "tin" });
      });

      it("returns 409 with the usdc left in the colombian balance", async () => {
        const create = vi.spyOn(manteca, "createOfframp");

        const response = await post({ currency: "COP", destination: key }, { ...options, crypto: { USDC: "1.5" } });

        expect(response.status).toBe(409);
        await expect(response.json()).resolves.toStrictEqual({ code: "balance pending", amount: "1.5" });
        expect(create).not.toHaveBeenCalled();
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
        const create = vi.spyOn(manteca, "createOfframp");

        const response = await post({ currency: "COP", destination: key }, { ...options, ...override });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code });
        expect(create).not.toHaveBeenCalled();
        expect(vi.mocked(captureException).mock.calls).toStrictEqual(
          code === "not owner"
            ? [
                [
                  new Error("offramp destination not owned"),
                  {
                    level: "warning",
                    tags: { reason: "tin" },
                    contexts: { offramp: { accountType: "BREB", reason: "tin" } },
                  },
                ],
              ]
            : [],
        );
      });

      it.each([
        ["an id number", "1012345645"],
        ["an id number of 18 digits", "123456789012345678"],
        ["a phone", "+573001234567"],
        ["an email", "juan@example.com"],
      ])("accepts %s as the bre-b key", async (_, destination) => {
        vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(peso);

        const response = await post(
          { currency: "COP", destination },
          { ...options, destination: { ...preview, destination } },
        );

        expect(response.status).toBe(200);
        expect(manteca.getDestination).toHaveBeenCalledWith(destination, "COLOMBIA");
      });

      it("sends a formatted phone as digits", async () => {
        vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(peso);

        const response = await post(
          { currency: "COP", destination: "+57 (300) 123-4567" },
          { ...options, destination: { ...preview, destination: "+573001234567" } },
        );

        expect(response.status).toBe(200);
        expect(manteca.createOfframp).toHaveBeenCalledWith(
          expect.objectContaining({ destination: { address: "+573001234567", network: "BREB" } }),
        );
      });
    });

    it.each([
      ["a new attempt", "expires later", () => post(), 60_000, "offramp-other"],
      ["a retry", "expires later", () => post({}, { own: synthetic }), 60_000, "offramp-other"],
      ["a new attempt", "expires with it and sorts after it", () => post(), 0, "offramp-~"],
    ])("returns 409 when %s answers an offramp while another one %s", async (_, __, send, later, other) => {
      await quote(other, 1, undefined, new Date(expireAt).getTime() + later);
      vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(synthetic);

      const response = await send();

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toStrictEqual({ code: "offramp open" });
    });

    it.each([
      ["expires earlier", -60_000, "offramp-~"],
      ["expires with it and sorts before it", 0, "offramp-"],
    ])("answers an offramp while another one %s", async (_, earlier, other) => {
      await quote(other, 1, undefined, new Date(expireAt).getTime() + earlier);
      vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(synthetic);

      const response = await post();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
    });

    it("fails without a quote when a write fails", async () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(synthetic);
      vi.spyOn(database, "insert").mockImplementationOnce(
        () => ({ values: () => ({ onConflictDoNothing: () => Promise.reject(new Error("oom")) }) }) as never,
      );

      const response = await post();

      expect(response.status).toBe(500);
      expect(log).toHaveBeenCalledWith(new Error("oom"));
    });

    it("records the outcome of a refused offramp on the request span", async () => {
      const metadata = vi.spyOn(getIsolationScope(), "setSDKProcessingMetadata");
      const setAttribute = vi.fn<Span["setAttribute"]>();
      vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttribute } as unknown as Span);
      const response = await post({}, { live: [{ ...synthetic, externalId: "offramp-other" }] });

      expect(response.status).toBe(409);
      expect(setAttribute).toHaveBeenCalledWith("ramp.id", externalId);
      expect(setAttribute).toHaveBeenCalledWith("offramp.code", "offramp open");
      expect(metadata).toHaveBeenCalledWith({ ignoreRequestBody: true });
    });

    it("accepts the requested amount with trailing zeros", async () => {
      vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce({
        ...synthetic,
        stages: { ...synthetic.stages, "2": { ...synthetic.stages["2"], assetAmount: "2.00000000" } },
      });

      const response = await post();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ ...offramp, amount: "2.00000000" });
    });

    it("reads the expiry and the price from their fallbacks", async () => {
      vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce({
        ...synthetic,
        expireAt: undefined,
        stages: { ...synthetic.stages, "2": { ...synthetic.stages["2"], price: undefined } },
      });

      const response = await post({}, { crypto: null });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
    });

    it("fails on an offramp of another currency", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce({
        ...synthetic,
        stages: { ...synthetic.stages, "2": { ...synthetic.stages["2"], against: "BRL" } },
      });

      const response = await post();

      expect(response.status).toBe(500);
      expect(error).toHaveBeenCalledExactlyOnceWith(
        new Error("unexpected offramp", { cause: { status: synthetic.status, fields: ["currency"] } }),
      );
      await expect(stored()).resolves.toBeUndefined();
    });

    it("returns the starting offramp of the same id", async () => {
      const create = vi.spyOn(manteca, "createOfframp");

      const response = await post({}, { own: { ...synthetic, status: "STARTING" } });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
      expect(create).not.toHaveBeenCalled();
      await expect(stored()).resolves.toStrictEqual({
        id: externalId,
        cardId: null,
        credentialId: "ramp-test",
        hashes: [],
        payload: { type: "offramp", address, at: expect.any(Number) as number, expireAt: new Date(expireAt).getTime() },
      });
    });

    it("returns 409 when the created offramp is still starting without a quote", async () => {
      vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce({ ...synthetic, status: "STARTING", details: {} });

      const response = await post();

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toStrictEqual({ code: "offramp pending" });
      await expect(stored()).resolves.toBeUndefined();
    });

    it("answers an offramp whose user id comes in another case", async () => {
      vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce({
        ...synthetic,
        userExternalId: synthetic.userExternalId.toLowerCase(),
      });

      const response = await post();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
    });

    it.each(["WAITING", "PAUSED"] as const)("returns 409 when the created offramp is already %s", async (status) => {
      vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce({ ...synthetic, status });

      const response = await post();

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toStrictEqual({ code: "offramp pending" });
      await expect(stored()).resolves.toBeUndefined();
    });

    it.each([
      ["Juan", "Pérez García", "PEREZ JUAN CARLOS"], // cspell:ignore García, Pérez
      ["Ana", "Gómez de Pérez", "GOMEZ ANA"], // cspell:ignore Gómez, Pérez
      ["Juan Carlos", "Pérez", "JUAN CARLOS PEREZ"], // cspell:ignore Pérez
      ["Juan", "D'Alessandro", "DALESSANDRO JUAN"], // cspell:ignore Alessandro DALESSANDRO
    ])("accepts a holder named %s %s as %s", async (first, last, recipientName) => {
      vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(synthetic);

      const response = await post(
        {},
        {
          fields: { ...person, name: { value: { first: { value: first }, last: { value: last } } } },
          destination: {
            exchange: "ARGENTINA",
            asset: "ARS",
            destination: cbu,
            recipientName,
            recipientLegalId: "20*******89",
            accountType: "CBU",
          },
        },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("accepts the tax id mask with one more asterisk", async () => {
      vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(synthetic);

      const response = await post(
        {},
        {
          destination: {
            exchange: "ARGENTINA",
            asset: "ARS",
            destination: cbu,
            recipientName: "PEREZ JUAN",
            recipientLegalId: "20********89",
            accountType: "CBU",
          },
        },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
    });

    it("reads the id in any case", async () => {
      const create = vi.spyOn(manteca, "createOfframp");

      const response = await post({ id: id.toUpperCase() }, { own: synthetic });

      expect(response.status).toBe(200);
      expect(manteca.getOfframp).toHaveBeenCalledWith(externalId);
      expect(create).not.toHaveBeenCalled();
    });

    it.each([
      ["the minimum", () => vi.mocked(manteca.getMinimum)],
      ["the destination", () => vi.mocked(manteca.getDestination)],
      ["the persona account", () => vi.mocked(persona.getAccount)],
    ])("returns the offramp of the same id when the read of %s fails", async (_, read) => {
      prepare({ own: synthetic });
      read().mockReset().mockRejectedValueOnce(new Error("unavailable"));

      const response = await appClient.off.$post(
        { json: { id, currency: "ARS", amount: "2", destination: cbu } },
        { headers: { "test-credential-id": "ramp-test" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
    });

    it.each([
      ["the destination is no longer valid", { destination: null }],
      ["the minimum rose above the amount", { minimum: "5" }],
      ["the persona account is gone", { fields: null }],
      [
        "the holder no longer matches the user",
        {
          destination: {
            exchange: "ARGENTINA",
            asset: "ARS",
            destination: cbu,
            recipientName: "GOMEZ JUAN",
            recipientLegalId: "27*******01",
          } as Awaited<ReturnType<typeof manteca.getDestination>>,
        },
      ],
    ])("returns the offramp of the same id when %s", async (_, options) => {
      const readContract = vi.spyOn(publicClient, "readContract");

      const response = await post({}, { own: synthetic, ...options });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
      expect(manteca.balances).not.toHaveBeenCalled();
      expect(readContract).not.toHaveBeenCalledWith(expect.objectContaining({ functionName: "pendingProposals" }));
      expect(captureException).not.toHaveBeenCalled();
    });

    it("reads the offramp of the same id while the manteca user loads", async () => {
      const getOfframp = vi.spyOn(manteca, "getOfframp");
      vi.spyOn(manteca, "getUser").mockImplementationOnce(async () => {
        await vi.waitFor(() => expect(getOfframp).toHaveBeenCalledWith(externalId));
        return mantecaUser;
      });

      const response = await post({}, { own: synthetic });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
    });

    it("reports the reads a retry of the same id leaves unread", async () => {
      const error = new ServiceError("Manteca", 400, "unavailable");
      vi.spyOn(manteca, "getOfframps").mockRejectedValueOnce(error);
      const getMinimum = vi.spyOn(manteca, "getMinimum");
      const getDestination = vi.spyOn(manteca, "getDestination");
      const getAccount = vi.spyOn(persona, "getAccount");

      const response = await post({}, { own: synthetic });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
      await vi.waitFor(() =>
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
          level: "error",
          fingerprint: ["{{ default }}", error.name, error.message],
        }),
      );
      expect(getMinimum).not.toHaveBeenCalled();
      expect(getDestination).not.toHaveBeenCalled();
      expect(getAccount).not.toHaveBeenCalled();
    });

    it("reports a failed read the first failure of its group leaves unread", async () => {
      const error = new Error("unavailable");
      const minimum = new Error("minimum unavailable");
      vi.spyOn(manteca, "getMinimum").mockRejectedValueOnce(minimum);
      vi.spyOn(manteca, "getDestination").mockRejectedValueOnce(error);
      const create = vi.spyOn(manteca, "createOfframp");

      const response = await post();

      expect(response.status).toBe(500);
      expect(create).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "error" }));
    });

    it.each([
      ["offramp of the same id", () => vi.spyOn(manteca, "getOfframp").mockRejectedValueOnce(new Error("unavailable"))],
      ["live offramps", () => vi.spyOn(manteca, "getOfframps").mockRejectedValueOnce(new Error("unavailable"))],
      ["balances", () => vi.spyOn(manteca, "balances").mockRejectedValueOnce(new Error("unavailable"))],
      [
        "pending proposals",
        () => {
          const read = publicClient.readContract.bind(publicClient);
          vi.spyOn(publicClient, "readContract").mockImplementation((parameters) =>
            parameters.functionName === "pendingProposals" && parameters.args?.[0] === account
              ? Promise.reject(new Error("unavailable"))
              : read(parameters as never),
          );
        },
      ],
    ])("fails when the read of the %s fails for a new attempt", async (_, fail) => {
      fail();
      const create = vi.spyOn(manteca, "createOfframp");

      const response = await post();

      expect(response.status).toBe(500);
      expect(create).not.toHaveBeenCalled();
    });

    it("fails when the read of the latest block fails for a new attempt with an address to scan", async () => {
      await quote("offramp-ramp-scan", 1, undefined, 1);
      vi.spyOn(publicClient, "getBlock").mockRejectedValueOnce(new Error("unavailable"));
      const create = vi.spyOn(manteca, "createOfframp");

      const response = await post();

      expect(response.status).toBe(500);
      expect(create).not.toHaveBeenCalled();
    });

    it("reports the latest block read a new attempt with no address to scan leaves unread", async () => {
      const error = new Error("unavailable");
      vi.spyOn(publicClient, "getBlock").mockRejectedValueOnce(error);
      vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(synthetic);

      const response = await post();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
      await vi.waitFor(() => expect(captureException).toHaveBeenCalledWith(error, { level: "error" }));
    });

    it("fails when the read of the claims fails for a new attempt", async () => {
      vi.spyOn(database.query.transactions, "findFirst").mockRejectedValueOnce(new Error("unavailable"));
      const create = vi.spyOn(manteca, "createOfframp");

      const response = await post({}, { live: [{ ...synthetic, externalId: "offramp-other" }] });

      expect(response.status).toBe(500);
      expect(create).not.toHaveBeenCalled();
    });

    it("fails when the read of the recent withdraws fails for a new attempt", async () => {
      vi.spyOn(publicClient, "getContractEvents").mockRejectedValueOnce(new Error("unavailable"));
      const create = vi.spyOn(manteca, "createOfframp");

      const response = await post(
        {},
        {
          live: [{ ...synthetic, externalId: "offramp-other", expireAt: new Date(Date.now() + 60_000).toISOString() }],
        },
      );

      expect(response.status).toBe(500);
      expect(create).not.toHaveBeenCalled();
    });

    it("returns 409 for a waiting offramp when the other reads fail", async () => {
      const read = publicClient.readContract.bind(publicClient);
      vi.spyOn(publicClient, "readContract").mockImplementation((parameters) =>
        parameters.functionName === "pendingProposals" && parameters.args?.[0] === account
          ? Promise.reject(new Error("unavailable"))
          : read(parameters as never),
      );
      vi.spyOn(publicClient, "getBlock").mockRejectedValueOnce(new Error("unavailable"));
      const create = vi.spyOn(manteca, "createOfframp");

      const response = await post({}, { live: [{ ...synthetic, externalId: "offramp-other", status: "WAITING" }] });

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toStrictEqual({ code: "offramp pending" });
      expect(create).not.toHaveBeenCalled();
    });

    it("answers a live offramp before an invalid destination", async () => {
      const response = await post(
        {},
        { destination: null, live: [{ ...synthetic, externalId: "offramp-other", status: "WAITING" }] },
      );

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toStrictEqual({ code: "offramp pending" });
    });

    it("returns the live offramp of the same id", async () => {
      const create = vi.spyOn(manteca, "createOfframp");

      const response = await post({ amount: "3" }, { own: synthetic, live: [synthetic] });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
      expect(manteca.getOfframp).toHaveBeenCalledWith(externalId);
      expect(create).not.toHaveBeenCalled();
    });

    it("returns the offramp of a retried id without waiting for the attempt reads", async () => {
      vi.spyOn(manteca, "getDestination").mockReturnValueOnce(new Promise(() => undefined));

      const response = await post({ amount: "3" }, { own: synthetic, live: [synthetic] });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
    });

    it("keeps the time of a concurrent retry that stored it first", async () => {
      await quote(externalId, 1);
      vi.spyOn(database.query.transactions, "findFirst").mockImplementationOnce(() => Promise.resolve() as never);

      const response = await post({ amount: "3" }, { own: synthetic, live: [synthetic] });

      expect(response.status).toBe(200);
      await expect(stored()).resolves.toStrictEqual({
        id: externalId,
        cardId: null,
        credentialId: "ramp-test",
        hashes: [],
        payload: { type: "offramp", address, at: 1, expireAt: new Date(expireAt).getTime() },
      });
    });

    it("returns 409 when a withdraw already claimed the offramp of a retried id", async () => {
      await quote(externalId, 1, "holder");

      const response = await post({}, { own: synthetic, live: [synthetic] });

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toStrictEqual({ code: "offramp pending" });
    });

    it("returns the offramp a concurrent start of the same id created for another amount", async () => {
      vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce({ ...synthetic, existing: true });

      const response = await post({ amount: "3" });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
    });

    it("keeps the stored time of the same offramp on a retry", async () => {
      await quote(externalId, 1);
      const getBlock = vi.spyOn(publicClient, "getBlock");

      const response = await post({ amount: "3" }, { own: synthetic, live: [synthetic] });

      expect(response.status).toBe(200);
      await expect(stored()).resolves.toStrictEqual({
        id: externalId,
        cardId: null,
        credentialId: "ramp-test",
        hashes: [],
        payload: { type: "offramp", address, at: 1, expireAt: new Date(expireAt).getTime() },
      });
      expect(getBlock).not.toHaveBeenCalled();
    });

    it("stamps the retried offramp when only another one is stored", async () => {
      await quote("offramp-other", 1, undefined, new Date(expireAt).getTime() - 60_000);
      const before = await anvilClient.getBlock({ blockTag: "latest" });

      const response = await post({ amount: "3" }, { own: synthetic, live: [synthetic] });

      const after = await anvilClient.getBlock({ blockTag: "latest" });
      expect(response.status).toBe(200);
      const row = await stored();
      expect(row).toStrictEqual({
        id: externalId,
        cardId: null,
        credentialId: "ramp-test",
        hashes: [],
        payload: { type: "offramp", address, at: expect.any(Number) as number, expireAt: new Date(expireAt).getTime() },
      });
      const { at } = row?.payload as { at: number };
      expect(at).toBeGreaterThanOrEqual(Number(before.timestamp));
      expect(at).toBeLessThanOrEqual(Number(after.timestamp));
    });

    it.each([
      ["completed", { ...synthetic, status: "COMPLETED" as const }],
      ["expires", { ...synthetic, expireAt: new Date(Date.now() + 60_000).toISOString() }],
      ["cancelled without details", { externalId, status: "CANCELLED" as const, details: {}, stages: {} } as never],
    ])("returns 409 when the offramp of a retried id %s while another one matches", async (_, own) => {
      const create = vi.spyOn(manteca, "createOfframp");

      const response = await post({}, { own, live: [{ ...synthetic, externalId: "offramp-other" }] });

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toStrictEqual({ code: "offramp expired" });
      expect(create).not.toHaveBeenCalled();
      await expect(stored()).resolves.toBeUndefined();
    });

    it.each(["WAITING", "PAUSED"] as const)("returns 409 while the offramp of a retried id is %s", async (status) => {
      const create = vi.spyOn(manteca, "createOfframp");

      const response = await post({}, { own: { ...synthetic, status }, live: [{ ...synthetic, status }] });

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toStrictEqual({ code: "offramp pending" });
      expect(create).not.toHaveBeenCalled();
    });

    it.each([
      ["of another id for the same amount and destination", { externalId: "offramp-other" }],
      [
        "for another amount",
        {
          externalId: "offramp-amount",
          stages: { ...synthetic.stages, "2": { ...synthetic.stages["2"], assetAmount: "3" } },
        },
      ],
    ])("returns 409 while an offramp %s is live", async (_, change) => {
      const create = vi.spyOn(manteca, "createOfframp");

      const response = await post({}, { live: [{ ...synthetic, ...change } as never] });

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toStrictEqual({ code: "offramp open" });
      expect(create).not.toHaveBeenCalled();
      await expect(stored()).resolves.toBeUndefined();
    });

    it("returns its own offramp from the list when the attempt reads fail", async () => {
      vi.spyOn(manteca, "getDestination").mockRejectedValueOnce(new Error("unavailable"));
      const create = vi.spyOn(manteca, "createOfframp");

      const response = await post({}, { live: [synthetic] });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
      expect(create).not.toHaveBeenCalled();
    });

    it("returns its own offramp when the list already holds it", async () => {
      const create = vi.spyOn(manteca, "createOfframp");

      const response = await post({}, { live: [synthetic] });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
      expect(create).not.toHaveBeenCalled();
      await expect(stored()).resolves.toStrictEqual({
        id: externalId,
        cardId: null,
        credentialId: "ramp-test",
        hashes: [],
        payload: { type: "offramp", address, at: expect.any(Number) as number, expireAt: new Date(expireAt).getTime() },
      });
    });

    it("replaces live offramps that expire before a withdraw can reach them or never got a quote", async () => {
      const soon = new Date(Date.now() + 60_000).toISOString();
      const create = vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(synthetic);

      const response = await post(
        {},
        {
          live: [
            { ...synthetic, externalId: "offramp-previous", expireAt: soon },
            {
              ...synthetic,
              externalId: "offramp-unknown",
              expireAt: undefined,
              stages: { ...synthetic.stages, "1": { ...synthetic.stages["1"], expireAt: soon } },
              details: { ...synthetic.details, depositAddress: "unknown" as never },
            },
            {
              ...synthetic,
              externalId: "offramp-starting",
              status: "STARTING",
              expireAt: undefined,
              stages: { ...synthetic.stages, "1": { stageType: "DEPOSIT" } } as never,
            },
          ],
        },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
      expect(create).toHaveBeenCalledOnce();
    });

    it("returns 409 while a live offramp already took its withdraw", async () => {
      await quote("offramp-previous", 1, "holder");
      const create = vi.spyOn(manteca, "createOfframp");

      const response = await post(
        {},
        {
          live: [{ ...synthetic, externalId: "offramp-previous" }],
        },
      );

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toStrictEqual({ code: "offramp pending" });
      expect(create).not.toHaveBeenCalled();
    });

    it.each(["WAITING", "PAUSED"] as const)("returns 409 while a %s offramp holds funds", async (status) => {
      const create = vi.spyOn(manteca, "createOfframp");

      const response = await post(
        { amount: "3" },
        { live: [{ ...synthetic, externalId: "offramp-previous", status }] },
      );

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toStrictEqual({ code: "offramp pending" });
      expect(create).not.toHaveBeenCalled();
    });

    it("returns 409 when the offramp of a retried id ended", async () => {
      vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce({ ...synthetic, status: "CANCELLED" });

      const response = await post();

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toStrictEqual({ code: "offramp expired" });
      await expect(stored()).resolves.toBeUndefined();
    });

    it("returns 409 with the usdc left in the manteca balance", async () => {
      const create = vi.spyOn(manteca, "createOfframp");

      const response = await post({}, { crypto: { USDC: "1.5" } });

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toStrictEqual({ code: "balance pending", amount: "1.5" });
      expect(create).not.toHaveBeenCalled();
    });

    it.each([
      ["the third-party entity", { wallet: { USDC: "1.5" } }, "1.5"],
      ["both entities", { crypto: { USDC: "1.5" }, wallet: { USDC: "0.25" } }, "1.75"],
    ])("returns 409 with the usdc left in %s", async (_, balances, amount) => {
      const create = vi.spyOn(manteca, "createOfframp");

      const response = await post({}, balances);

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toStrictEqual({ code: "balance pending", amount });
      expect(create).not.toHaveBeenCalled();
    });

    it("returns 409 with the usdc left in the manteca balance before the destination resolves", async () => {
      const create = vi.spyOn(manteca, "createOfframp");
      vi.spyOn(manteca, "getDestination").mockRejectedValueOnce(new Error("timeout"));

      const response = await post({}, { crypto: { USDC: "1.5" } });

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toStrictEqual({ code: "balance pending", amount: "1.5" });
      expect(create).not.toHaveBeenCalled();
    });

    it.each([
      ["usdc below one unit", { crypto: { USDC: "0.00000001" } }],
      ["a missing usdc balance", { crypto: {} }],
      ["a missing third-party entity", { wallet: null }],
      ["usdc below one unit in each entity", { crypto: { USDC: "0.0000006" }, wallet: { USDC: "0.0000006" } }],
    ])("counts %s in the manteca balance as empty", async (_, balances) => {
      const create = vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(synthetic);

      const response = await post({}, balances);

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual(offramp);
      expect(create).toHaveBeenCalledWith({
        externalId,
        userAnyId,
        asset: "USDC",
        against: "ARS",
        assetAmount: "2",
        disallowDebt: true,
        useOverflow: false,
        destination: { address: cbu, network: "BANK_TRANSFER" },
      });
      await expect(stored()).resolves.toStrictEqual({
        id: externalId,
        cardId: null,
        credentialId: "ramp-test",
        hashes: [],
        payload: { type: "offramp", address, at: expect.any(Number) as number, expireAt: new Date(expireAt).getTime() },
      });
    });

    describe("with funds onchain", () => {
      const receiver = parse(Address, padHex("0xd3f", { size: 20 }));
      let signer: ReturnType<typeof createWalletClient<HttpTransport, typeof chain, PrivateKeyAccount>>;
      let exa: Address;
      let credential: string;

      beforeEach(async () => {
        signer = createWalletClient({ chain, transport: http(), account: privateKeyToAccount(generatePrivateKey()) });
        exa = deriveAddress(exaAccountFactoryAddress, { x: padHex(signer.account.address), y: zeroHash });
        credential = `ramp-offramp-${signer.account.address}`;
        await Promise.all([
          anvilClient.setBalance({ address: signer.account.address, value: 10n ** 24n }),
          database.insert(credentials).values({
            id: credential,
            publicKey: new Uint8Array(hexToBytes(signer.account.address)),
            account: exa,
            factory: exaAccountFactoryAddress,
          }),
        ]);
        await anvilClient.waitForTransactionReceipt({
          hash: await signer.writeContract({
            address: exaAccountFactoryAddress,
            abi: exaAccountFactoryAbi,
            functionName: "createAccount",
            args: [0n, [{ x: hexToBigInt(signer.account.address), y: 0n }]],
          }),
        });
        await anvilClient.waitForTransactionReceipt({
          hash: await signer.writeContract({
            address: usdcAddress,
            abi: parseAbi(["function mint(address to, uint256 amount)"]),
            functionName: "mint",
            args: [signer.account.address, 10_000_000n],
          }),
        });
        await anvilClient.waitForTransactionReceipt({
          hash: await signer.writeContract({
            address: usdcAddress,
            abi: erc20Abi,
            functionName: "approve",
            args: [marketUSDCAddress, 10_000_000n],
          }),
        });
        await anvilClient.waitForTransactionReceipt({
          hash: await signer.writeContract({
            address: marketUSDCAddress,
            abi: marketAbi,
            functionName: "deposit",
            args: [10_000_000n, exa],
            gas: 1_000_000n,
          }),
        });
      });

      function previous() {
        return {
          ...synthetic,
          userExternalId: exa.replace("0x", ""),
          externalId: "offramp-previous",
          expireAt: new Date(Date.now() + 60_000).toISOString(),
          details: { ...synthetic.details, depositAddress: receiver },
        };
      }

      function execute(data: Hex) {
        return signer
          .writeContract({
            address: exa,
            abi: [...exaPluginAbi, ...upgradeableModularAccountAbi],
            functionName: "execute",
            args: [exa, 0n, data],
            gas: 6_666_666n,
          })
          .then((hash) => anvilClient.waitForTransactionReceipt({ hash }));
      }

      function propose(proposalType: ProposalType, data: Hex, market: Hex = marketUSDCAddress) {
        return execute(
          encodeFunctionData({
            abi: exaPluginAbi,
            functionName: "propose",
            args: [market, 1_000_000n, proposalType, data],
          }),
        );
      }

      it("ignores pending proposals of other kinds, markets or receivers", async () => {
        await propose(
          ProposalType.Withdraw,
          encodeAbiParameters([{ type: "address" }], [padHex("0x69", { size: 20 })]),
        );
        await propose(ProposalType.Withdraw, "0x1234");
        await propose(ProposalType.Withdraw, encodeAbiParameters([{ type: "address" }], [receiver]), marketWETHAddress);
        await propose(
          ProposalType.BorrowAtMaturity,
          encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "address" }], [0n, 0n, receiver]),
        );
        const create = vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce({
          ...synthetic,
          userExternalId: exa.replace("0x", ""),
          externalId: `offramp-${v5(`${exa}/${id}`, v5.URL)}`,
          details: { ...synthetic.details, depositAddress: receiver },
        });

        const response = await post({}, { credential, live: [previous()] });

        expect(response.status).toBe(200);
        expect(create).toHaveBeenCalledOnce();
      });

      it.each([ProposalType.Withdraw, ProposalType.Redeem])(
        "returns 409 while a proposal of type %i to the deposit address is pending",
        async (proposalType) => {
          await propose(proposalType, encodeAbiParameters([{ type: "address" }], [receiver]));
          const create = vi.spyOn(manteca, "createOfframp");

          const response = await post({}, { credential, live: [previous()] });

          expect(response.status).toBe(409);
          await expect(response.json()).resolves.toStrictEqual({ code: "offramp pending" });
          expect(create).not.toHaveBeenCalled();
        },
      );

      it("returns 409 for a pending withdraw before the destination resolves", async () => {
        await database.insert(transactions).values({
          id: "offramp-unresolved",
          credentialId: credential,
          hashes: [],
          payload: { type: "offramp", address: receiver, at: 1, expireAt: 1 },
        });
        await propose(ProposalType.Withdraw, encodeAbiParameters([{ type: "address" }], [receiver]));
        const create = vi.spyOn(manteca, "createOfframp");
        prepare();
        vi.spyOn(manteca, "getDestination").mockReset().mockRejectedValueOnce(new Error("timeout"));

        const response = await appClient.off.$post(
          { json: { id, currency: "ARS", amount: "2", destination: cbu } },
          { headers: { "test-credential-id": credential } },
        );

        expect(response.status).toBe(409);
        await expect(response.json()).resolves.toStrictEqual({ code: "offramp pending" });
        expect(create).not.toHaveBeenCalled();
      });

      it("returns 409 after a withdraw to the address of a quote manteca no longer lists", async () => {
        await database.insert(transactions).values({
          id: "offramp-expired",
          credentialId: credential,
          hashes: [],
          payload: { type: "offramp", address: receiver, at: 1, expireAt: 1 },
        });
        await propose(ProposalType.Withdraw, encodeAbiParameters([{ type: "address" }], [receiver]));
        const create = vi.spyOn(manteca, "createOfframp");

        const response = await post({}, { credential });

        expect(response.status).toBe(409);
        await expect(response.json()).resolves.toStrictEqual({ code: "offramp pending" });
        expect(create).not.toHaveBeenCalled();
      });

      it("returns 409 after a withdraw to the deposit address executed", async () => {
        await propose(ProposalType.Withdraw, encodeAbiParameters([{ type: "address" }], [receiver]));
        await anvilClient.mine({ blocks: 1, interval: deploy.proposalManager.delay[anvil.id] });
        const [proposal] = await anvilClient.readContract({
          address: exaPreviewerAddress,
          abi: exaPreviewerAbi,
          functionName: "pendingProposals",
          args: [exa],
        });
        if (!proposal) throw new Error("no proposal");
        const { status } = await execute(
          encodeFunctionData({ abi: exaPluginAbi, functionName: "executeProposal", args: [proposal.nonce] }),
        );
        expect(status).toBe("success");
        await expect(
          anvilClient.readContract({
            address: exaPreviewerAddress,
            abi: exaPreviewerAbi,
            functionName: "pendingProposals",
            args: [exa],
          }),
        ).resolves.toStrictEqual([]);
        const create = vi.spyOn(manteca, "createOfframp");

        const response = await post({}, { credential, live: [previous()] });

        expect(response.status).toBe(409);
        await expect(response.json()).resolves.toStrictEqual({ code: "offramp pending" });
        expect(create).not.toHaveBeenCalled();
      });

      it("returns 409 for a withdraw that executes after the head is read", async () => {
        await propose(ProposalType.Withdraw, encodeAbiParameters([{ type: "address" }], [receiver]));
        await anvilClient.mine({ blocks: 1, interval: deploy.proposalManager.delay[anvil.id] });
        const [proposal] = await anvilClient.readContract({
          address: exaPreviewerAddress,
          abi: exaPreviewerAbi,
          functionName: "pendingProposals",
          args: [exa],
        });
        if (!proposal) throw new Error("no proposal");
        const executed = Promise.withResolvers<string>();
        const getBlock = publicClient.getBlock.bind(publicClient);
        vi.spyOn(publicClient, "getBlock").mockImplementationOnce(async (parameters) => {
          const head = await getBlock(parameters as never);
          const { status } = await execute(
            encodeFunctionData({ abi: exaPluginAbi, functionName: "executeProposal", args: [proposal.nonce] }),
          );
          executed.resolve(status);
          return head;
        });
        const readContract = publicClient.readContract.bind(publicClient);
        vi.spyOn(publicClient, "readContract").mockImplementation(async (parameters) => {
          if (parameters.functionName === "pendingProposals") await executed.promise;
          return readContract(parameters as never);
        });
        const create = vi.spyOn(manteca, "createOfframp");

        const response = await post({}, { credential, live: [previous()] });

        await expect(executed.promise).resolves.toBe("success");
        expect(response.status).toBe(409);
        await expect(response.json()).resolves.toStrictEqual({ code: "offramp pending" });
        expect(create).not.toHaveBeenCalled();
      });
    });

    describe("rejects", () => {
      it.each([
        ["more than 6 decimals", { amount: "2.0000004" }, "amount", "regex"],
        ["a sign", { amount: "+2" }, "amount", "regex"],
        ["a negative amount", { amount: "-1" }, "amount", "regex"],
        ["an exponent", { amount: "1e3" }, "amount", "regex"],
        ["a trailing point", { amount: "2." }, "amount", "regex"],
        ["a zero amount", { amount: "0" }, "amount", "regex"],
        ["an amount of 25 digits", { amount: "1".repeat(25) }, "amount", "max_length"],
        ["a zero amount with decimals", { amount: "0.000000" }, "amount", "regex"],
        ["a short destination", { destination: "123" }, "destination", "regex"],
        ["a cbu of 25 digits", { destination: "0001234567890123456789012" }, "destination", "regex"],
        ["a destination with spaces", { destination: "no spaces" }, "destination", "regex"],
        ["a bad id", { id: "1" }, "id", "uuid"],
        ["a cbu as a pix key", { currency: "BRL", destination: cbu }, "destination", "check"],
        ["a cnpj as a pix key", { currency: "BRL", destination: "12345678000195" }, "destination", "check"],
        [
          "a pix key over 77 characters",
          { currency: "BRL", destination: `${"a".repeat(70)}@example.com` },
          "destination",
          "max_length",
        ],
        ["a cbu as a bre-b key", { currency: "COP", destination: cbu }, "destination", "check"],
        ["a bre-b key without its @", { currency: "COP", destination: "perez2025" }, "destination", "check"],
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
          { json: { id, currency: "ARS", amount: "2", destination: cbu, ...json } as never },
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
          { json: { id, currency: "ARS", amount: "2", destination: cbu, pad: "x".repeat(1024) } as never },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "bad offramp" });
        expect(getUser).not.toHaveBeenCalled();
        expect(metadata).toHaveBeenCalledWith({ ignoreRequestBody: true });
      });

      it("an unknown credential", async () => {
        const response = await appClient.off.$post(
          { json: { id, currency: "ARS", amount: "2", destination: cbu } },
          { headers: { "test-credential-id": "non-existent" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no credential" });
      });

      it("a business account", async () => {
        const getUser = vi.spyOn(manteca, "getUser");
        await setBridgeCredential({ salt: business });

        const response = await appClient.off.$post(
          { json: { id, currency: "ARS", amount: "2", destination: cbu } },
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
        vi.spyOn(manteca, "getUser").mockResolvedValueOnce(user);
        vi.spyOn(manteca, "getOfframp").mockResolvedValueOnce(null);
        vi.spyOn(manteca, "getOfframps").mockResolvedValueOnce([]);

        const response = await appClient.off.$post(
          { json: { id, currency: "ARS", amount: "2", destination: cbu } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code });
      });

      it.each([
        ["an amount below the minimum", { amount: "0.05" }, {}, "invalid order size"],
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
        const create = vi.spyOn(manteca, "createOfframp");
        prepare(options as Parameters<typeof prepare>[0]);

        const response = await appClient.off.$post(
          { json: { id, currency: "ARS", amount: "2", destination: cbu, ...json } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code });
        expect(create).not.toHaveBeenCalled();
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
          { json: { id, currency: "ARS", amount: "2", destination: cbu } },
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
          ["another tax id", stranger],
          ["the same masked tax id", { ...stranger, recipientLegalId: "20*******89" }],
        ])("pays out to a holder with %s from the user", async (_, destination) => {
          const create = vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(synthetic);
          prepare({ destination });

          const response = await appClient.off.$post(
            {
              json: {
                id,
                currency: "ARS",
                amount: "2",
                destination: cbu,
                recipient: { name: destination.recipientName, legalId: destination.recipientLegalId },
              },
            },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual(offramp);
          expect(create).toHaveBeenCalledExactlyOnceWith({
            externalId,
            userAnyId,
            asset: "USDC",
            against: "ARS",
            assetAmount: "2",
            disallowDebt: true,
            useOverflow: false,
            destination: { address: cbu, network: "BANK_TRANSFER" },
            sender: { legalIdNationality: "ARGENTINA", legalId: "20123456789", name: "Juan", surname: "Pérez" },
            recipient: { legalIdNationality: "ARGENTINA" },
          });
          expect(captureException).not.toHaveBeenCalled();
          expect(logger.info).toHaveBeenCalledWith("offramp third party", {
            "ramp.id": externalId,
            reason: destination.recipientLegalId === "20*******89" ? "name" : "tin",
          });
          await expect(stored()).resolves.toStrictEqual({
            id: externalId,
            cardId: null,
            credentialId: "ramp-test",
            hashes: [],
            payload: {
              type: "offramp",
              address,
              at: expect.any(Number) as number,
              expireAt: new Date(expireAt).getTime(),
            },
          });
        });

        it("pays out to an account of the user as its own", async () => {
          const create = vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce(synthetic);
          prepare();

          const response = await appClient.off.$post(
            { json: { id, currency: "ARS", amount: "2", destination: cbu, recipient: confirmed } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(200);
          expect(create).toHaveBeenCalledExactlyOnceWith({
            externalId,
            userAnyId,
            asset: "USDC",
            against: "ARS",
            assetAmount: "2",
            disallowDebt: true,
            useOverflow: false,
            destination: { address: cbu, network: "BANK_TRANSFER" },
          });
          await expect(response.json()).resolves.toStrictEqual(offramp);
          expect(captureException).not.toHaveBeenCalled();
          expect(logger.info).not.toHaveBeenCalledWith("offramp third party", expect.anything());
          await expect(stored()).resolves.toMatchObject({ id: externalId, payload: { type: "offramp", address } });
        });

        it.each([
          ["without a confirmed recipient", stranger, {}],
          ["for another confirmed name", stranger, { recipient: { ...confirmed, name: "GOMEZ JUAN" } }],
          ["for another confirmed tax id", stranger, { recipient: { ...confirmed, legalId: "27*******82" } }],
          ["for a holder without tax id", { ...stranger, recipientLegalId: undefined }, { recipient: confirmed }],
          ["for a holder with an empty name", { ...stranger, recipientName: "" }, { recipient: confirmed }],
        ])("keeps not owner %s", async (_, destination, json) => {
          const create = vi.spyOn(manteca, "createOfframp");
          prepare({ destination });

          const response = await appClient.off.$post(
            { json: { id, currency: "ARS", amount: "2", destination: cbu, ...json } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code: "not owner" });
          expect(create).not.toHaveBeenCalled();
          expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("offramp destination not owned"), {
            level: "warning",
            tags: { reason: "tin" },
            contexts: { offramp: { accountType: "CVU", reason: "tin" } },
          });
          expect(logger.info).not.toHaveBeenCalledWith("offramp third party", expect.anything());
        });

        it.each([
          ["blocked uif", "offramp held"],
          ["third party refused", "not owner"],
        ])("maps %s from manteca to %s", async (message, code) => {
          const setAttribute = vi.fn<Span["setAttribute"]>();
          vi.mocked(getActiveSpan).mockReturnValueOnce({ setAttribute } as unknown as Span);
          vi.spyOn(manteca, "createOfframp").mockRejectedValueOnce(new Error(message));
          prepare({ destination: stranger });

          const response = await appClient.off.$post(
            { json: { id, currency: "ARS", amount: "2", destination: cbu, recipient: confirmed } },
            { headers: { "test-credential-id": "ramp-test" } },
          );

          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toStrictEqual({ code });
          expect(setAttribute).toHaveBeenCalledWith("offramp.code", code);
          expect(captureException).not.toHaveBeenCalled();
          await expect(stored()).resolves.toBeUndefined();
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
          { json: { id, currency: "ARS", amount: "2", destination: cbu } },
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
          { json: { id, currency: "ARS", amount: "2", destination: cbu } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no persona account" });
      });

      it("fails when persona fails", async () => {
        prepare();
        vi.mocked(persona.getAccount).mockReset().mockRejectedValueOnce(new Error("boom"));

        const response = await appClient.off.$post(
          { json: { id, currency: "ARS", amount: "2", destination: cbu } },
          { headers: { "test-credential-id": "ramp-test" } },
        );

        expect(response.status).toBe(500);
      });

      it("skips the minimum when it is unavailable", async () => {
        vi.spyOn(manteca, "createOfframp").mockResolvedValueOnce({
          ...synthetic,
          stages: { ...synthetic.stages, "2": { ...synthetic.stages["2"], assetAmount: "0.01" } },
        });

        const response = await post({ amount: "0.01" }, { minimum: null });

        expect(response.status).toBe(200);
        expect(manteca.createOfframp).toHaveBeenCalledWith(expect.objectContaining({ assetAmount: "0.01" }));
      });

      it.each(["invalid order size", "invalid destination"])("maps %s from manteca", async (message) => {
        vi.spyOn(manteca, "createOfframp").mockRejectedValueOnce(new Error(message));

        const response = await post();

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: message });
      });

      it("maps blocked uif from manteca to offramp held", async () => {
        vi.spyOn(manteca, "createOfframp").mockRejectedValueOnce(new Error("blocked uif"));

        const response = await post();

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "offramp held" });
        expect(captureException).not.toHaveBeenCalled();
        await expect(stored()).resolves.toBeUndefined();
      });

      it("fails on another manteca error", async () => {
        vi.spyOn(manteca, "createOfframp").mockRejectedValueOnce(new Error("boom"));

        const response = await post();

        expect(response.status).toBe(500);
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
          "argentina with a brazilian license and a cpf as tax id",
          "America/Argentina/Buenos_Aires",
          licenseAccount("529.982.247-26", "BR", "52998224725"),
          false,
          [],
          "document",
        ],
        [
          "brazil with a brazilian license and a cpf as tax id",
          "America/Sao_Paulo",
          licenseAccount("529.982.247-26", "BR", "52998224725"),
          false,
          [],
        ],
        [
          "argentina with only an argentine passport and a cuit as tax id",
          "America/Argentina/Cordoba",
          withTin(passportAccount, "20-12345678-6"),
          false,
          [br],
          "document",
        ],
        [
          "argentina with an argentine license and its cuit as tax id",
          "America/Argentina/Cordoba",
          withTin(argentineLicense, "20-12345678-6"),
          true,
          [ar, br],
        ],
        [
          "argentina with only an argentine passport and a cpf as tax id",
          "America/Argentina/Cordoba",
          withTin(passportAccount, "52998224725"),
          false,
          [br],
          "document",
        ],
        [
          "argentina with an argentine license",
          "America/Argentina/Buenos_Aires",
          licenseAccount("30123456", "AR"),
          false,
          [],
          "cuit",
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
        expect(getAccount).toHaveBeenCalledWith("ramp-other-kyc", "basic");
        expect(captureException).not.toHaveBeenCalled();
      });

      it("is not available without a persona account", async () => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR"]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined

        const response = await appClient.pay.$get(
          {},
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ available: false, currencies: [] });
        expect(captureException).not.toHaveBeenCalled();
      });
    });

    describe("tax", () => {
      it("returns 400 for no credential", async () => {
        const updateTaxId = vi.spyOn(persona, "updateTaxId");

        const response = await appClient.pay.tax.$post(
          { json: { tin: "20-12345678-6" } },
          { headers: { "test-credential-id": "non-existent", "time-zone": "America/Argentina/Cordoba" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no credential" });
        expect(updateTaxId).not.toHaveBeenCalled();
      });

      it("adds a cuit of an argentine payer", async () => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR", "BR"]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(argentineLicense);
        const updateTaxId = vi
          .spyOn(persona, "updateTaxId")
          .mockResolvedValueOnce({ id: "act_pay", attributes: { fields: { tin: { value: "20123456786" } } } });

        const response = await appClient.pay.tax.$post(
          { json: { tin: "20-12345678-6" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Cordoba" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ available: true, currencies: ["ARS", "BRL"] });
        expect(updateTaxId).toHaveBeenCalledExactlyOnceWith("act_pay", "20123456786");
        expect(captureException).not.toHaveBeenCalled();
      });

      it("keeps the same tax id", async () => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR", "BR"]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(withTin(argentineLicense, "20-12345678-6"));
        const updateTaxId = vi.spyOn(persona, "updateTaxId");

        const response = await appClient.pay.tax.$post(
          { json: { tin: "20123456786" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Cordoba" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({ available: true, currencies: ["ARS", "BRL"] });
        expect(updateTaxId).not.toHaveBeenCalled();
      });

      it("returns 400 when the user has another tax id", async () => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR", "BR"]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(withTin(argentineLicense, "27-30123456-8"));
        const updateTaxId = vi.spyOn(persona, "updateTaxId");

        const response = await appClient.pay.tax.$post(
          { json: { tin: "20-12345678-6" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Cordoba" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "tax id exists" });
        expect(updateTaxId).not.toHaveBeenCalled();
      });

      it("fails before the write when the account read fails", async () => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR", "BR"]);
        vi.spyOn(persona, "getAccount").mockRejectedValueOnce(new Error("persona down"));
        const updateTaxId = vi.spyOn(persona, "updateTaxId");

        const response = await appClient.pay.tax.$post(
          { json: { tin: "20-12345678-6" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Cordoba" } },
        );

        expect(response.status).toBe(500);
        expect(updateTaxId).not.toHaveBeenCalled();
      });

      it("fails before the write when a license read fails", async () => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR", "BR"]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce({
          ...argentineLicense,
          attributes: {
            ...argentineLicense.attributes,
            fields: {
              ...argentineLicense.attributes.fields,
              documents: {
                value: [
                  ...argentineLicense.attributes.fields.documents.value,
                  ...licenseAccount("cnh").attributes.fields.documents.value,
                ],
              },
            },
          },
        });
        vi.spyOn(persona, "getDocument").mockRejectedValueOnce(new Error("persona down"));
        const updateTaxId = vi.spyOn(persona, "updateTaxId");

        const response = await appClient.pay.tax.$post(
          { json: { tin: "20-12345678-6" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Cordoba" } },
        );

        expect(response.status).toBe(500);
        expect(updateTaxId).not.toHaveBeenCalled();
      });

      it("fails before the write when the countries read fails", async () => {
        vi.spyOn(manteca, "getPayCountries").mockRejectedValueOnce(new Error("manteca down"));
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(argentineLicense);
        const updateTaxId = vi.spyOn(persona, "updateTaxId");

        const response = await appClient.pay.tax.$post(
          { json: { tin: "20-12345678-6" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Cordoba" } },
        );

        expect(response.status).toBe(500);
        expect(updateTaxId).not.toHaveBeenCalled();
      });

      it.each([
        ["a wrong check digit", argentineLicense, "20-12345678-5", "bad tax id"],
        ["a cuit with remainder one", argentineLicense, "20-12345693-9", "bad tax id"],
        ["a cuit of another document", argentineLicense, "27-30123456-8", "bad tax id"],
        ["a cpf", argentineLicense, "529.982.247-25", "bad tax id"],
        ["a short number", argentineLicense, "2012345678", "bad tax id"],
        ["an argentine passport", passportAccount, "20-12345678-6", "not needed"],
        ["a brazilian license", licenseAccount("529.982.247-26"), "20-12345678-6", "not needed"],
        ["a document that pays", basicAccount, "20-30123456-1", "not needed"],
      ])("returns 400 for %s", async (_, personaAccount, tin, expected) => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR", "BR"]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(personaAccount);
        vi.spyOn(persona, "getDocument").mockImplementation(licenseDocument);
        const updateTaxId = vi.spyOn(persona, "updateTaxId");

        const response = await appClient.pay.tax.$post(
          { json: { tin } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: expected });
        expect(updateTaxId).not.toHaveBeenCalled();
      });

      it("returns 400 without a persona account", async () => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR"]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(undefined); // eslint-disable-line unicorn/no-useless-undefined
        const updateTaxId = vi.spyOn(persona, "updateTaxId");

        const response = await appClient.pay.tax.$post(
          { json: { tin: "20-12345678-6" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "no persona account" });
        expect(updateTaxId).not.toHaveBeenCalled();
      });

      it("returns 400 for a business account", async () => {
        await setBridgeCredential({ salt: business });
        vi.spyOn(manteca, "getPayCountries").mockResolvedValueOnce(["AR"]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(passportAccount);
        const updateTaxId = vi.spyOn(persona, "updateTaxId");

        const response = await appClient.pay.tax.$post(
          { json: { tin: "20-12345678-6" } },
          { headers: { "test-credential-id": "ramp-bridge", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ code: "not supported" });
        expect(updateTaxId).not.toHaveBeenCalled();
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
        nonce: "0x65786100000000008d0f05d6fb174adc8003de9a0ec9c7790000000000000000",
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

      beforeAll(() => depositUSDC(chain.id, account, 10_000_000n));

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

      const unpaid = { ...lock, code: "8d0f05d6-fb17-4adc-8003-de9a0ec9c779" };

      it("answers the lock with the user operation that pays it", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce(unpaid);
        vi.spyOn(manteca, "getSettlement").mockResolvedValue(settlement);
        buildUserOp.mockResolvedValueOnce(userOp);
        const ended: Span[] = [];
        const off = getClient()?.on("spanEnd", (span) => ended.push(span));

        const response = await appClient.pay.$post(
          { json: { pay: "qr3", userOp: true } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );
        await vi.waitFor(() => expect(ended.filter((span) => spanToJSON(span).op === "pay.userOp")).toHaveLength(1));
        off?.();

        expect(response.status).toBe(200);
        expect(ended.map((span) => spanToJSON(span)).filter(({ op }) => op === "pay.userOp")).toMatchObject([
          { description: "pay userOp", data: { "pay.code": unpaid.code, "pay.chain": chain.id } },
        ]);
        const paying = {
          code: unpaid.code,
          nonceKey: "0x65786100000000008d0f05d6fb174adc8003de9a0ec9c779",
          amount: "2.44921774",
          expireAt: lock.expireAt,
          recipient: "Ricardo Fort",
          receiver: settlement,
          asset: "ARS",
          assetAmount: "1706.37",
        };
        expect(prepareUserOp).toHaveBeenCalledWith("ramp-test", account, chain.id, expect.any(Promise));
        expect(buildUserOp).toHaveBeenCalledExactlyOnceWith(chain.id, paying);
        await expect(response.json()).resolves.toStrictEqual({
          ...paying,
          operations: [{ chainId: chain.id, receiver: settlement, amount: paying.amount, userOp }],
        });
        expect(captureException).not.toHaveBeenCalled();
      });

      it("waits for the user operation however long it takes", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce(unpaid);
        vi.spyOn(manteca, "getSettlement").mockResolvedValue(settlement);
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

        try {
          buildUserOp.mockImplementationOnce(
            () =>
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
          await expect(response.json()).resolves.toMatchObject({ code: unpaid.code, operations: [{ userOp }] });
          expect(captureException).not.toHaveBeenCalled();
        } finally {
          vi.useRealTimers();
        }
      });

      it.each([new Error("paymaster"), "paymaster"])(
        "answers the lock alone when the user operation fails with %s",
        async (error) => {
          vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
          vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce(unpaid);
          vi.spyOn(manteca, "getSettlement").mockResolvedValue(settlement);
          buildUserOp.mockRejectedValueOnce(error);

          const response = await appClient.pay.$post(
            { json: { pay: "qr3", userOp: true } },
            { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
          );

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual({
            code: unpaid.code,
            nonceKey: "0x65786100000000008d0f05d6fb174adc8003de9a0ec9c779",
            amount: "2.44921774",
            expireAt: lock.expireAt,
            recipient: "Ricardo Fort",
            receiver: settlement,
            asset: "ARS",
            assetAmount: "1706.37",
          });
          expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
            level: "error",
            contexts: { pay: { code: unpaid.code, network: chain.id } },
          });
        },
      );

      it("reports an account that isn't deployed", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce(unpaid);
        vi.spyOn(manteca, "getSettlement").mockResolvedValue(settlement);
        const error = new Error("pay userOp undeployed");
        buildUserOp.mockRejectedValueOnce(error);

        const response = await appClient.pay.$post(
          { json: { pay: "qr3", userOp: true } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toStrictEqual({
          code: unpaid.code,
          nonceKey: "0x65786100000000008d0f05d6fb174adc8003de9a0ec9c779",
          amount: "2.44921774",
          expireAt: lock.expireAt,
          recipient: "Ricardo Fort",
          receiver: settlement,
          asset: "ARS",
          assetAmount: "1706.37",
        });
        expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
          level: "warning",
          fingerprint: ["pay userOp undeployed"],
          contexts: { pay: { code: unpaid.code, network: chain.id } },
        });
      });

      describe("with base deposits", () => {
        const baseChain = 1281;
        const baseSettlement = parse(Address, padHex("0xba5e", { size: 20 }));
        const baseOp = { ...userOp, callData: "0xba5e", paymasterAndData: "0x9b" } as const;
        const paying = {
          code: unpaid.code,
          nonceKey: encodeNonceKey(unpaid.code),
          amount: "2.44921774",
          expireAt: lock.expireAt,
          recipient: "Ricardo Fort",
          receiver: settlement,
          asset: "ARS",
          assetAmount: "1706.37",
        };
        const elsewhere = { chainId: chain.id, receiver: settlement, amount: paying.amount, userOp };

        const prepared = vi.mocked(prepareUserOp).getMockImplementation()!; // eslint-disable-line @typescript-eslint/no-non-null-assertion

        beforeEach(() => {
          const { id } = base;
          Object.defineProperty(base, "id", { value: baseChain });
          onTestFinished(() => {
            Object.defineProperty(base, "id", { value: id });
          });
          vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
          vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce(unpaid);
          vi.spyOn(manteca, "getSettlement").mockImplementation((_, chainId) =>
            Promise.resolve(chainId === baseChain ? baseSettlement : settlement),
          );
          buildUserOp.mockImplementation((network) => Promise.resolve(network === baseChain ? baseOp : userOp));
        });

        it("prepares the user operations before the lock answers", async () => {
          vi.spyOn(manteca, "getSettlements").mockImplementation((chainId) =>
            Promise.resolve({ WALLET_ARG: [chainId === baseChain ? baseSettlement : settlement] }),
          );
          vi.spyOn(manteca, "lockPayment")
            .mockReset()
            .mockImplementationOnce(() => {
              expect(vi.mocked(prepareUserOp).mock.calls.map((call) => call[2])).toStrictEqual([baseChain, chain.id]);
              expect(buildUserOp).not.toHaveBeenCalled();
              return Promise.resolve(unpaid);
            });

          const response = await lockWithUserOp();

          expect(response.status).toBe(200);
          await expect(Promise.all(vi.mocked(prepareUserOp).mock.calls.map((call) => call[3]))).resolves.toStrictEqual([
            baseSettlement,
            settlement,
          ]);
        });

        it("reports the base balance read failure and answers the lock without it", async () => {
          const error = new Error("rpc down");
          failBalance(baseChain, error);

          const response = await lockWithUserOp();

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual({ ...paying, operations: [elsewhere] });
          expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
            level: "error",
            contexts: { pay: { code: unpaid.code, network: baseChain } },
          });
        });

        it("answers the lock without the base user operation when base deposits fall short", async () => {
          const client = networks.get(baseChain)?.client;
          if (!client) throw new Error("missing network");
          const readContract = vi.spyOn(client, "readContract");

          const response = await lockWithUserOp();

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual({ ...paying, operations: [elsewhere] });
          expect(buildUserOp).toHaveBeenCalledExactlyOnceWith(chain.id, paying);
          expect(readContract.mock.calls.filter(([{ functionName }]) => functionName === "maxWithdraw")).toHaveLength(
            1,
          );
          expect(captureException).not.toHaveBeenCalled();
        });

        it("answers the lock alone and reports once when no network covers it", async () => {
          vi.spyOn(manteca, "lockPayment")
            .mockReset()
            .mockResolvedValueOnce({ ...unpaid, paymentAgainstAmount: "50" });

          const response = await lockWithUserOp();

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual({ ...paying, amount: "50" });
          expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay userOp insufficient"), {
            level: "warning",
            fingerprint: ["pay userOp insufficient"],
            contexts: { pay: { code: unpaid.code } },
          });
        });

        it("answers the lock alone and reports only the failure when no other network covers it", async () => {
          const error = new Error("rpc down");
          failBalance(chain.id, error);

          const response = await lockWithUserOp();

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual(paying);
          expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
            level: "error",
            contexts: { pay: { code: unpaid.code, network: chain.id } },
          });
        });

        it("answers the lock alone when it was already paid from a network that no longer covers it", async () => {
          const spent = "8d0f05d6-fb17-4adc-8003-de9a0ec9c77b";
          await spend(baseChain, spent);
          vi.spyOn(manteca, "lockPayment")
            .mockReset()
            .mockResolvedValueOnce({ ...lock, code: spent });

          const response = await lockWithUserOp();

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual({
            ...paying,
            code: spent,
            nonceKey: encodeNonceKey(spent),
          });
          expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay userOp nonce used"), {
            level: "warning",
            fingerprint: ["pay userOp nonce used"],
            contexts: { pay: { code: spent } },
          });
        });

        it("reports the build that failed when a network can't tell if it was paid", async () => {
          const failure = new Error("paymaster");
          const error = new Error("rpc down");
          buildUserOp.mockRejectedValue(failure);
          vi.mocked(prepareUserOp)
            .mockImplementationOnce(prepared)
            .mockImplementationOnce((...parameters) => ({
              ...prepared(...parameters),
              nonce: () => Promise.reject(error),
            }));

          const response = await lockWithUserOp();

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual(paying);
          expect(vi.mocked(captureException).mock.calls).toStrictEqual([
            [
              failure,
              { level: "error", fingerprint: undefined, contexts: { pay: { code: unpaid.code, network: chain.id } } },
            ],
            [
              error,
              { level: "error", fingerprint: undefined, contexts: { pay: { code: unpaid.code, network: chain.id } } },
            ],
          ]);
        });

        it("answers the user operation when another network can't tell if the lock was paid", async () => {
          const error = new Error("rpc down");
          const client = networks.get(baseChain)?.client;
          if (!client) throw new Error("missing network");
          const readContract = client.readContract.bind(client);
          vi.spyOn(client, "readContract").mockImplementation(((parameters: Parameters<typeof readContract>[0]) =>
            parameters.functionName === "getNonce" && parameters.args?.[0] === account
              ? Promise.reject(error)
              : readContract(parameters)) as typeof client.readContract);

          const response = await lockWithUserOp();

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual({ ...paying, operations: [elsewhere] });
          expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
            level: "error",
            contexts: { pay: { code: unpaid.code, network: baseChain } },
          });
        });

        it("answers the lock alone without waiting for its nonce when no network covers it", async () => {
          vi.spyOn(manteca, "lockPayment")
            .mockReset()
            .mockResolvedValueOnce({ ...unpaid, paymentAgainstAmount: "50" });
          vi.mocked(prepareUserOp).mockImplementationOnce(stallNonce).mockImplementationOnce(stallNonce);

          const response = await lockWithUserOp();

          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toStrictEqual({ ...paying, amount: "50" });
          expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay userOp insufficient"), {
            level: "warning",
            fingerprint: ["pay userOp insufficient"],
            contexts: { pay: { code: unpaid.code } },
          });
        });

        async function spend(network: number, used: string) {
          const { depositor } = depositorOn(network);
          await depositor.impersonateAccount({ address: account });
          await depositor.setBalance({ address: account, value: 10n ** 18n });
          await depositor.waitForTransactionReceipt({
            hash: await depositor.writeContract({
              account,
              address: entryPoint06Address,
              abi: entryPoint06Abi,
              functionName: "incrementNonce",
              args: [hexToBigInt(encodeNonceKey(used))],
            }),
          });
          await depositor.stopImpersonatingAccount({ address: account });
        }

        function stallNonce(...parameters: Parameters<typeof prepareUserOp>) {
          return { ...prepared(...parameters), nonce: () => new Promise<bigint>(() => undefined) };
        }

        function failBalance(network: number, error: Error) {
          const client = networks.get(network)?.client;
          if (!client) throw new Error("missing network");
          const readContract = client.readContract.bind(client);
          vi.spyOn(client, "readContract").mockImplementation(((parameters: Parameters<typeof readContract>[0]) =>
            parameters.functionName === "maxWithdraw" && parameters.args?.[0] === account
              ? Promise.reject(error)
              : readContract(parameters)) as typeof client.readContract);
        }

        describe("once deposited", () => {
          beforeAll(async () => {
            const { auditor, depositor } = depositorOn(baseChain);
            const firewall = await depositor.readContract({
              address: auditor,
              abi: firewallAbi,
              functionName: "firewall",
            });
            for (const allowed of [depositor.account.address, account]) {
              await depositor.waitForTransactionReceipt({
                hash: await depositor.writeContract({
                  address: firewall,
                  abi: firewallAbi,
                  functionName: "allow",
                  args: [allowed, true],
                }),
              });
            }
            await depositUSDC(baseChain, account, 100_000_000n);
          });

          it("answers the lock with the base user operation when base deposits cover it", async () => {
            const response = await lockWithUserOp();

            expect(response.status).toBe(200);
            await expect(response.json()).resolves.toStrictEqual({
              ...paying,
              operations: [{ chainId: baseChain, receiver: baseSettlement, amount: paying.amount, userOp: baseOp }],
            });
            expect(buildUserOp).toHaveBeenCalledExactlyOnceWith(baseChain, { ...paying, receiver: baseSettlement });
            expect(captureException).not.toHaveBeenCalled();
          });

          it("stops every user operation of a lock paid from a network that still covers it", async () => {
            const spent = "8d0f05d6-fb17-4adc-8003-de9a0ec9c77c";
            await spend(baseChain, spent);
            vi.spyOn(manteca, "lockPayment")
              .mockReset()
              .mockResolvedValueOnce({ ...unpaid, code: spent });

            const response = await lockWithUserOp();

            expect(response.status).toBe(200);
            await expect(response.json()).resolves.toStrictEqual({
              ...paying,
              code: spent,
              nonceKey: encodeNonceKey(spent),
            });
            expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay userOp nonce used"), {
              level: "warning",
              fingerprint: ["pay userOp nonce used"],
              contexts: { pay: { code: spent } },
            });
          });

          it("answers the lock alone when it was already paid from another network while base covers it", async () => {
            const spent = "8d0f05d6-fb17-4adc-8003-de9a0ec9c77e";
            await spend(chain.id, spent);
            vi.spyOn(manteca, "lockPayment")
              .mockReset()
              .mockResolvedValueOnce({ ...unpaid, code: spent });

            const response = await lockWithUserOp();

            expect(response.status).toBe(200);
            await expect(response.json()).resolves.toStrictEqual({
              ...paying,
              code: spent,
              nonceKey: encodeNonceKey(spent),
            });
            expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay userOp nonce used"), {
              level: "warning",
              fingerprint: ["pay userOp nonce used"],
              contexts: { pay: { code: spent } },
            });
          });

          it("reports only the payment when a lock already paid also fails to build", async () => {
            const spent = "8d0f05d6-fb17-4adc-8003-de9a0ec9c77d";
            await spend(baseChain, spent);
            vi.spyOn(manteca, "lockPayment")
              .mockReset()
              .mockResolvedValueOnce({ ...unpaid, code: spent });
            buildUserOp.mockRejectedValue(new Error("pay userOp reverted"));

            const response = await lockWithUserOp();

            expect(response.status).toBe(200);
            await expect(response.json()).resolves.toStrictEqual({
              ...paying,
              code: spent,
              nonceKey: encodeNonceKey(spent),
            });
            expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("pay userOp nonce used"), {
              level: "warning",
              fingerprint: ["pay userOp nonce used"],
              contexts: { pay: { code: spent } },
            });
          });

          it("answers the base user operation when a deposit during the lock covers it", async () => {
            vi.spyOn(manteca, "lockPayment")
              .mockReset()
              .mockImplementationOnce(async () => {
                await Promise.all(
                  vi
                    .mocked(prepareUserOp)
                    .mock.results.map(({ value }) => (value as ReturnType<typeof prepareUserOp>).balance()),
                );
                await depositUSDC(baseChain, account, 100_000_000n);
                return { ...unpaid, paymentAgainstAmount: "150" };
              });

            const response = await lockWithUserOp();

            expect(response.status).toBe(200);
            await expect(response.json()).resolves.toStrictEqual({
              ...paying,
              amount: "150",
              operations: [{ chainId: baseChain, receiver: baseSettlement, amount: "150", userOp: baseOp }],
            });
            expect(captureException).not.toHaveBeenCalled();
          });

          it("reads the deposits of every short network again at the same time", async () => {
            const { promise, resolve } = Promise.withResolvers<bigint>();
            const short: typeof prepared = (...parameters) => ({
              ...prepared(...parameters),
              balance: (again) => {
                if (!again) return Promise.resolve(0n);
                if (parameters[2] === baseChain) return promise;
                resolve(100_000_000n);
                return Promise.resolve(0n);
              },
            });
            vi.mocked(prepareUserOp).mockImplementationOnce(short).mockImplementationOnce(short);

            const response = await lockWithUserOp();

            expect(response.status).toBe(200);
            await expect(response.json()).resolves.toStrictEqual({
              ...paying,
              operations: [{ chainId: baseChain, receiver: baseSettlement, amount: paying.amount, userOp: baseOp }],
            });
          });

          it("asks to sponsor only the user operation that pays", async () => {
            const response = await lockWithUserOp();

            expect(response.status).toBe(200);
            expect(buildUserOp.mock.calls.map(([network]) => network)).toStrictEqual([baseChain]);
          });

          it("answers the base user operation when the other deposits fall short", async () => {
            vi.spyOn(manteca, "lockPayment")
              .mockReset()
              .mockResolvedValueOnce({ ...unpaid, paymentAgainstAmount: "50" });

            const response = await lockWithUserOp();

            expect(response.status).toBe(200);
            await expect(response.json()).resolves.toStrictEqual({
              ...paying,
              amount: "50",
              operations: [{ chainId: baseChain, receiver: baseSettlement, amount: "50", userOp: baseOp }],
            });
            expect(captureException).not.toHaveBeenCalled();
          });

          it("reports a missing base settlement when base deposits cover it", async () => {
            const error = new Error("missing settlement");
            vi.spyOn(manteca, "getSettlement").mockImplementation((_, chainId) =>
              chainId === baseChain ? Promise.reject(error) : Promise.resolve(settlement),
            );

            const response = await lockWithUserOp();

            expect(response.status).toBe(200);
            await expect(response.json()).resolves.toStrictEqual({ ...paying, operations: [elsewhere] });
            expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
              level: "error",
              contexts: { pay: { code: unpaid.code, network: baseChain } },
            });
          });

          it("answers the other user operation when the debt on base keeps it from withdrawing", async () => {
            buildUserOp.mockImplementation((network) =>
              network === baseChain ? Promise.reject(new Error("pay userOp insufficient")) : Promise.resolve(userOp),
            );

            const response = await lockWithUserOp();

            expect(response.status).toBe(200);
            await expect(response.json()).resolves.toStrictEqual({ ...paying, operations: [elsewhere] });
            expect(captureException).not.toHaveBeenCalled();
          });

          it("reports the base user operation failure when base deposits cover it", async () => {
            const error = new Error("paymaster");
            buildUserOp.mockImplementation((network) =>
              network === baseChain ? Promise.reject(error) : Promise.resolve(userOp),
            );

            const response = await lockWithUserOp();

            expect(response.status).toBe(200);
            await expect(response.json()).resolves.toStrictEqual({ ...paying, operations: [elsewhere] });
            expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
              level: "error",
              contexts: { pay: { code: unpaid.code, network: baseChain } },
            });
          });
        });
      });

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

      it("leaves a missing first settlement to the build", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(basicAccount);
        vi.spyOn(manteca, "getSettlements").mockResolvedValue({});
        vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce(unpaid);
        vi.spyOn(manteca, "getSettlement").mockResolvedValue(settlement);
        buildUserOp.mockResolvedValueOnce(userOp);

        const response = await appClient.pay.$post(
          { json: { pay: "qr3", userOp: true } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({ receiver: settlement, operations: [{ userOp }] });
        await expect(vi.mocked(prepareUserOp).mock.calls[0]?.[3]).rejects.toThrow(new Error("missing settlement"));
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

      it("locks in argentina with the cuit added as tax id as sender", async () => {
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(withTin(argentineLicense, "20-12345678-6"));
        const lockPayment = vi.spyOn(manteca, "lockPayment").mockResolvedValueOnce({ ...lock, code: undefined });

        const response = await appClient.pay.$post(
          { json: { pay: "qr3" } },
          { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
        );

        expect(response.status).toBe(206);
        expect(lockPayment).toHaveBeenCalledExactlyOnceWith({
          paymentDestination: "qr3",
          against: "USDC",
          sender: { legalIdNationality: "AR", legalId: "20123456786", name: "Jane", surname: "Doe" },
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

      it("locks a pix in brazil with the passport of an argentine with a tax id", async () => {
        vi.spyOn(manteca, "getPayCountries").mockResolvedValue(["AR", "BR"]);
        vi.spyOn(persona, "getAccount").mockResolvedValueOnce(
          withTin(
            {
              ...basicAccount,
              attributes: {
                ...basicAccount.attributes,
                fields: {
                  ...basicAccount.attributes.fields,
                  documents: { value: [passport, ...argentineLicense.attributes.fields.documents.value] },
                },
              },
            },
            "20-12345678-6",
          ),
        );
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

      it("reads the block time of a payment from its own network", async () => {
        const operation = await payOnSecondNetwork("ramp-second-network", code);
        const client = clients.get(operation.network);
        if (!client) throw new Error("missing client");
        await mockAge(operation.blockNumber, 60, client);
        const getBlock = vi.spyOn(publicClient, "getBlock");
        const getSecondBlock = vi.spyOn(client, "getBlock");
        const getPaymentLock = vi.spyOn(manteca, "getPaymentLock").mockResolvedValueOnce(null);
        const getSynthetic = vi.spyOn(manteca, "getSynthetic").mockResolvedValue(null);
        const getRefund = vi.spyOn(manteca, "getRefund").mockResolvedValueOnce(null);

        const response = await appClient.pay[":userOpHash"].$get(
          { param: { userOpHash: operation.args.userOpHash } },
          { headers: { "test-credential-id": "ramp-second-network" } },
        );

        expect(response.status).toBe(404);
        await expect(response.json()).resolves.toStrictEqual({ code: "payment not executed" });
        expect(getSecondBlock).toHaveBeenCalledExactlyOnceWith({ blockNumber: operation.blockNumber });
        expect(getBlock).not.toHaveBeenCalled();
        expect(getPaymentLock).toHaveBeenCalledExactlyOnceWith(code);
        expect(getSynthetic.mock.calls).toStrictEqual([[operation.args.userOpHash], [operation.args.userOpHash]]);
        expect(getRefund).toHaveBeenCalledExactlyOnceWith(operation.args.userOpHash);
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

function lockWithUserOp() {
  return appClient.pay.$post(
    { json: { pay: "qr3", userOp: true } },
    { headers: { "test-credential-id": "ramp-test", "time-zone": "America/Argentina/Buenos_Aires" } },
  );
}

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

function setBridgeCredential(values: { bridgeId?: null | string; salt?: string } = bridgeCredential) {
  return database.update(credentials).set(values).where(eq(credentials.id, "ramp-bridge"));
}

const fixture = await publicClient.getContractEvents({
  address: entryPoint06Address,
  abi: entryPoint06Abi,
  eventName: "UserOperationEvent",
  strict: true,
  fromBlock: 0n,
});

async function payOnSecondNetwork(credentialId: string, code: string) {
  const network = [...chains.values()].find(({ id }) => id !== chain.id);
  if (!network) throw new Error("missing second network");
  const owner = privateKeyToAccount(generatePrivateKey());
  const client = createTestClient({ chain: network, mode: "anvil", transport: http(), account: owner })
    .extend(publicActions)
    .extend(walletActions);
  const sender = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner.address), y: zeroHash });
  await database.insert(credentials).values({
    id: credentialId,
    publicKey: new Uint8Array(hexToBytes(owner.address)),
    account: sender,
    factory: exaAccountFactoryAddress,
  });
  await client.setBalance({ address: owner.address, value: 10n ** 20n });
  await client.setBalance({ address: sender, value: 10n ** 18n });
  await client.waitForTransactionReceipt({
    hash: await client.writeContract({
      address: exaAccountFactoryAddress,
      abi: exaAccountFactoryAbi,
      functionName: "createAccount",
      args: [0n, [{ x: hexToBigInt(owner.address), y: 0n }]],
    }),
  });
  const userOperation = {
    sender,
    nonce: BigInt(encodeNonceKey(code)) << 64n,
    initCode: "0x",
    callData: encodeFunctionData({ abi: upgradeableModularAccountAbi, functionName: "executeBatch", args: [[]] }),
    callGasLimit: 1_000_000n,
    verificationGasLimit: 1_000_000n,
    preVerificationGas: 100_000n,
    maxFeePerGas: 1_000_000_000n,
    maxPriorityFeePerGas: 1_000_000n,
    paymasterAndData: "0x",
    signature: "0x",
  } as const;
  const raw = getUserOperationHash({
    chainId: network.id,
    entryPointAddress: entryPoint06Address,
    entryPointVersion: "0.6",
    userOperation,
  });
  const { logs } = await client.waitForTransactionReceipt({
    hash: await client.writeContract({
      address: entryPoint06Address,
      abi: entryPoint06Abi,
      functionName: "handleOps",
      args: [
        [
          {
            ...userOperation,
            signature: encodePacked(["uint8", "bytes"], [0, await owner.signMessage({ message: { raw } })]),
          },
        ],
        owner.address,
      ],
    }),
  });
  const [operation] = parseEventLogs({ abi: entryPoint06Abi, eventName: "UserOperationEvent", logs });
  if (!operation) throw new Error("missing user operation");
  return { ...operation, network: network.id };
}

async function mockAge(blockNumber: bigint, seconds: number, client: Pick<PublicClient, "getBlock"> = publicClient) {
  const { timestamp } = await client.getBlock({ blockNumber });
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

function licenseAccount(number: string, issuer = "BR", tin?: string) {
  const account = {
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
  return tin === undefined ? account : withTin(account, tin);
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

function withTin<T extends typeof basicAccount>(account: T, tin: string) {
  return {
    ...account,
    attributes: { ...account.attributes, fields: { ...account.attributes.fields, tin: { value: tin } } },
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

function screening() {
  return vi
    .spyOn(bridge, "onboarding")
    .mockImplementation((_params, _database, _persona, screen) => screen().then(() => undefined));
}

function depositorOn(chainId: number) {
  const network = chains.get(chainId);
  if (!network?.smartAccount) throw new Error("missing network");
  return {
    ...network,
    depositor: createWalletClient({
      chain: network,
      transport: http(),
      account: privateKeyToAccount(keccak256(toBytes("api/ramp.test.ts"))),
    })
      .extend(publicActions)
      .extend(testActions({ mode: "anvil" })),
  };
}

async function depositUSDC(chainId: number, account: Address, assets: bigint) {
  const { depositor, marketUSDC: market } = depositorOn(chainId);
  const usdc = await depositor.readContract({ address: market, abi: marketAbi, functionName: "asset" });
  await depositor.waitForTransactionReceipt({
    hash: await depositor.writeContract({
      address: usdc,
      abi: mintAbi,
      functionName: "mint",
      args: [depositor.account.address, assets],
    }),
  });
  await depositor.waitForTransactionReceipt({
    hash: await depositor.writeContract({
      address: usdc,
      abi: erc20Abi,
      functionName: "approve",
      args: [market, assets],
    }),
  });
  await depositor.waitForTransactionReceipt({
    hash: await depositor.writeContract({
      address: market,
      abi: marketAbi,
      functionName: "deposit",
      args: [assets, account],
    }),
  });
}

const mintAbi = parseAbi(["function mint(address to, uint256 amount)"]);
const firewallAbi = parseAbi([
  "function firewall() view returns (address)",
  "function allow(address account, bool allowed)",
]);
