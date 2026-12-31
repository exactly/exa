import "../mocks/sentry";

import { captureException, setContext, setUser, startSpan } from "@sentry/node";
import { createHmac } from "node:crypto";
import {
  concatHex,
  createPublicClient,
  encodeFunctionData,
  hexToBigInt,
  hexToBytes,
  http,
  MethodNotFoundRpcError,
  numberToHex,
  padHex,
  parseAbi,
  zeroAddress,
  zeroHash,
} from "viem";
import { entryPoint06Address, entryPoint07Address, entryPoint08Address } from "viem/account-abstraction";
import { privateKeyToAddress } from "viem/accounts";
import { anvil, base, gnosis, moonbeamDev } from "viem/chains";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import deriveAddress from "@exactly/common/deriveAddress";
import { exaAccountFactoryAddress, factories } from "@exactly/common/generated/chain";
import { business } from "@exactly/common/tenants";

import database, { credentials } from "../../database";
import createSponsorHook from "../../hooks/sponsor";
import publicClient from "../../utils/publicClient";

import type * as sentry from "@sentry/node";

const signingKey = "whsec_sponsor"; // cspell:ignore whsec
const { app } = createSponsorHook({ database, signingKey });

describe("sponsor hook", () => {
  const owner = privateKeyToAddress(padHex("0x5905"));
  const wallet = privateKeyToAddress(padHex("0x5906"));
  const account = deriveAddress(exaAccountFactoryAddress, { x: padHex(owner), y: zeroHash });
  const verified = privateKeyToAddress(padHex("0x5908"));
  const other = privateKeyToAddress(padHex("0x5909"));
  const tenant = privateKeyToAddress(padHex("0x590a"));
  const tenantAccount = deriveAddress(exaAccountFactoryAddress, { x: padHex(tenant), y: zeroHash, salt: business });
  const legacy = privateKeyToAddress(padHex("0x590b"));
  const legacyFactory = factories.versions.find((factory) => factory !== exaAccountFactoryAddress) ?? zeroAddress;
  const legacyAccount = deriveAddress(legacyFactory, { x: padHex(legacy), y: zeroHash });
  let spans: Map<string, Record<string, unknown>>;

  beforeAll(async () => {
    await database.insert(credentials).values({
      id: account,
      publicKey: new Uint8Array(hexToBytes(account)),
      account: deriveAddress(exaAccountFactoryAddress, { x: padHex(account), y: zeroHash }),
      factory: exaAccountFactoryAddress,
      pandaId: "sponsor-self",
    });
    await database.insert(credentials).values([
      { id: owner, publicKey: new Uint8Array(hexToBytes(owner)), account, factory: exaAccountFactoryAddress },
      {
        id: wallet,
        publicKey: new Uint8Array(hexToBytes(wallet)),
        account: deriveAddress(exaAccountFactoryAddress, { x: padHex(wallet), y: zeroHash }),
        factory: exaAccountFactoryAddress,
      },
      {
        id: verified,
        publicKey: new Uint8Array(hexToBytes(verified)),
        account: deriveAddress(exaAccountFactoryAddress, { x: padHex(verified), y: zeroHash }),
        factory: exaAccountFactoryAddress,
        pandaId: "sponsor-kyc",
      },
      {
        id: other,
        publicKey: new Uint8Array(hexToBytes(other)),
        account: deriveAddress(exaAccountFactoryAddress, { x: padHex(other), y: zeroHash }),
        factory: exaAccountFactoryAddress,
        otherPandaId: "sponsor-other-kyc",
      },
      {
        id: tenant,
        publicKey: new Uint8Array(hexToBytes(tenant)),
        account: deriveAddress(exaAccountFactoryAddress, { x: padHex(tenant), y: zeroHash }),
        factory: exaAccountFactoryAddress,
      },
      {
        id: tenantAccount,
        publicKey: new Uint8Array(hexToBytes(tenant)),
        account: tenantAccount,
        factory: exaAccountFactoryAddress,
        salt: business,
        pandaId: "sponsor-tenant-kyc",
      },
      {
        id: legacy,
        publicKey: new Uint8Array(hexToBytes(legacy)),
        account: deriveAddress(exaAccountFactoryAddress, { x: padHex(legacy), y: zeroHash }),
        factory: exaAccountFactoryAddress,
      },
      {
        id: legacyAccount,
        publicKey: new Uint8Array(hexToBytes(legacy)),
        account: legacyAccount,
        factory: legacyFactory,
        pandaId: "sponsor-legacy-kyc",
      },
    ]);
  });

  beforeEach(async () => {
    spans = await spySpans();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it("approves an exa account", async () => {
    vi.useFakeTimers({ now: 0, toFake: ["Date"] });
    const gasPrice = await publicClient.getGasPrice();
    const priorityFee = hexToBigInt(await publicClient.request({ method: "eth_maxPriorityFeePerGas" }));
    bundler(gasPrice);
    const response = await sponsor({ chainId: anvil.id, sender: account.toLowerCase(), maxFeePerGas: gasPrice });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ approved: true });
    expect(setUser).toHaveBeenCalledWith({ id: account });
    expect(setContext).toHaveBeenCalledWith("sponsor", { chainId: anvil.id, policyId: "anvil" });
    const attributes = {
      "sponsor.chain": anvil.id,
      "sponsor.sender": account,
      "sponsor.entrypoint": entryPoint06Address,
      "sponsor.callGasLimit": 390_625,
      "sponsor.gas": 760_625,
      "sponsor.maxFeePerGas": Number(gasPrice),
      "sponsor.maxPriorityFeePerGas": Number(gasPrice),
      "sponsor.paymasterPostOpGasLimit": 0,
      "sponsor.preVerificationGas": 70_000,
    };
    expect(Object.fromEntries(spans)).toStrictEqual({
      sponsor: { ...attributes, "sponsor.approved": true },
      "find sender": { "sponsor.known": true },
      eth_gasPrice: {
        ...requests("eth_gasPrice()", "eth_maxPriorityFeePerGas()"),
        "sponsor.gasPrice": Number(gasPrice),
        "sponsor.gasPrice.ratio": 1,
      },
      "priority fee": {
        "sponsor.priorityFee.network": Number(priorityFee),
        "sponsor.priorityFee.bundler": Number(gasPrice),
        "sponsor.priorityFee.ratio": 1,
      },
    });
    expect(startSpan).toHaveBeenCalledWith({ name: "sponsor", op: "sponsor.check", attributes }, expect.any(Function));
    expect(startSpan).toHaveBeenCalledWith({ name: "find sender", op: "sponsor.sender" }, expect.any(Function));
    expect(startSpan).toHaveBeenCalledWith({ name: "eth_gasPrice", op: "sponsor.gasPrice" }, expect.any(Function));
    expect(startSpan).toHaveBeenCalledWith({ name: "priority fee", op: "sponsor.priorityFee" }, expect.any(Function));
    expect(captureException).not.toHaveBeenCalled();
  });

  it("approves the owner wallet of an exa account on entrypoint v0.7", async () => {
    const gasPrice = await publicClient.getGasPrice();
    bundler(gasPrice);
    const { initCode, paymasterAndData, signature, ...userOperation } = operation(wallet, gasPrice, 170_000n);
    const response = await sponsor({
      chainId: numberToHex(anvil.id),
      userOperation: {
        ...userOperation,
        factory: exaAccountFactoryAddress,
        factoryData: padHex("0x5906"),
        entryPointVersionNumber: "V0_7",
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ approved: true });
    expect(initCode).toBe("0x");
    expect(paymasterAndData).toBe("0x");
    expect(signature).toBe("0x");
    expect(spans.get("sponsor")).toStrictEqual({
      "sponsor.chain": anvil.id,
      "sponsor.sender": wallet,
      "sponsor.entrypoint": entryPoint07Address,
      "sponsor.callGasLimit": 390_625,
      "sponsor.gas": 660_625,
      "sponsor.maxFeePerGas": Number(gasPrice),
      "sponsor.maxPriorityFeePerGas": Number(gasPrice),
      "sponsor.paymasterPostOpGasLimit": 0,
      "sponsor.preVerificationGas": 170_000,
      "sponsor.approved": true,
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["V0_6", entryPoint06Address],
    ["V0_8", entryPoint08Address],
    ["V0_9", entryPoint07Address],
    [null, entryPoint07Address],
    [7, entryPoint07Address],
  ])("labels the entrypoint of a %s operation", async (version, entryPoint) => {
    const gasPrice = await publicClient.getGasPrice();
    bundler(gasPrice);
    const response = await sponsor({
      chainId: anvil.id,
      userOperation: {
        ...operation(wallet, gasPrice),
        initCode: undefined,
        paymasterAndData: undefined,
        signature: undefined,
        entryPointVersionNumber: version,
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ approved: true });
    expect(spans.get("sponsor")).toMatchObject({ "sponsor.entrypoint": entryPoint, "sponsor.approved": true });
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["v0.6", "0x"],
    ["v0.7", undefined],
  ])("approves a stub request without a signature on entrypoint %s", async (_, initCode) => {
    const request = bundler();
    const response = await sponsor({
      chainId: String(anvil.id),
      userOperation: {
        ...operation(account, 0n, 0n),
        initCode,
        callGasLimit: "0x0",
        verificationGasLimit: undefined,
        signature: undefined,
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ approved: true });
    expect(spans.get("sponsor")).toMatchObject({
      "sponsor.gas": 0,
      "sponsor.preVerificationGas": 0,
      "sponsor.approved": true,
    });
    expect(spans.get("find sender")).toStrictEqual({ "sponsor.known": true });
    expect(spans.has("eth_gasPrice")).toBe(false);
    expect(spans.has("priority fee")).toBe(false);
    expect(spans.has("data fee")).toBe(false);
    expect(request).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("denies an unknown sender before any network call", async () => {
    const sender = privateKeyToAddress(padHex("0x5907"));
    const response = await sponsor({ chainId: anvil.id, sender, maxFeePerGas: await publicClient.getGasPrice() });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ approved: false });
    expect(spans.get("find sender")).toStrictEqual({ "sponsor.known": false });
    expect(spans.has("eth_gasPrice")).toBe(false);
    expect(spans.has("priority fee")).toBe(false);
    expect(spans.get("sponsor")).toMatchObject({ "sponsor.approved": false, "sponsor.reason": "unknown sender" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("unknown sender"), {
      level: "warning",
      fingerprint: ["{{ default }}", "unknown sender"],
      extra: { chainId: anvil.id, sender },
    });
  });

  it("denies a fee far above the network", async () => {
    bundler();
    const gasPrice = await publicClient.getGasPrice();
    const maxFeePerGas = 100n * gasPrice;
    const response = await sponsor({ chainId: anvil.id, sender: account, maxFeePerGas });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ approved: false });
    expect(spans.get("sponsor")).toMatchObject({ "sponsor.approved": false, "sponsor.reason": "excessive fee" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("excessive fee"), {
      level: "warning",
      fingerprint: ["{{ default }}", "excessive fee"],
      extra: {
        chainId: anvil.id,
        sender: account,
        maxFeePerGas: String(maxFeePerGas),
        gasPrice: String(gasPrice),
      },
    });
  });

  it("approves a tip far above the network that the bundler asks for", async () => {
    const gasPrice = await publicClient.getGasPrice();
    const priorityFee = hexToBigInt(await publicClient.request({ method: "eth_maxPriorityFeePerGas" }));
    const maxPriorityFeePerGas = 2n * priorityFee;
    bundler(maxPriorityFeePerGas);
    const response = await sponsor({
      chainId: anvil.id,
      userOperation: { ...operation(account, gasPrice), maxPriorityFeePerGas: numberToHex(maxPriorityFeePerGas) },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ approved: true });
    expect(spans.get("priority fee")).toStrictEqual({
      "sponsor.priorityFee.network": Number(priorityFee),
      "sponsor.priorityFee.bundler": Number(maxPriorityFeePerGas),
      "sponsor.priorityFee.ratio": 1,
    });
    expect(spans.get("sponsor")).toMatchObject({ "sponsor.approved": true });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("denies a tip far above both the network and the bundler", async () => {
    const gasPrice = await publicClient.getGasPrice();
    const priorityFee = hexToBigInt(await publicClient.request({ method: "eth_maxPriorityFeePerGas" }));
    bundler(priorityFee / 2n);
    const maxPriorityFeePerGas = 2n * priorityFee;
    const response = await sponsor({
      chainId: anvil.id,
      userOperation: { ...operation(account, gasPrice), maxPriorityFeePerGas: numberToHex(maxPriorityFeePerGas) },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ approved: false });
    expect(spans.get("priority fee")).toStrictEqual({
      "sponsor.priorityFee.network": Number(priorityFee),
      "sponsor.priorityFee.bundler": Number(priorityFee / 2n),
      "sponsor.priorityFee.ratio": 2,
    });
    expect(spans.get("sponsor")).toMatchObject({ "sponsor.approved": false, "sponsor.reason": "excessive tip" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("excessive tip"), {
      level: "warning",
      fingerprint: ["{{ default }}", "excessive tip"],
      extra: {
        chainId: anvil.id,
        sender: account,
        maxPriorityFeePerGas: String(maxPriorityFeePerGas),
        network: String(priorityFee),
        bundler: String(priorityFee / 2n),
      },
    });
  });

  it("denies a tip far above both the network and the bundler without a max fee", async () => {
    vi.useFakeTimers({ now: 0, toFake: ["Date"] });
    const priorityFee = hexToBigInt(await publicClient.request({ method: "eth_maxPriorityFeePerGas" }));
    bundler(priorityFee / 2n);
    const maxPriorityFeePerGas = 2n * priorityFee;
    const response = await sponsor({
      chainId: anvil.id,
      userOperation: {
        ...operation(account, 0n, 2_200_000n),
        maxPriorityFeePerGas: numberToHex(maxPriorityFeePerGas),
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ approved: false });
    expect(spans.get("priority fee")).toStrictEqual({
      "eth[0]": "eth_maxPriorityFeePerGas()",
      "sponsor.priorityFee.network": Number(priorityFee),
      "sponsor.priorityFee.bundler": Number(priorityFee / 2n),
      "sponsor.priorityFee.ratio": 2,
    });
    expect(spans.has("eth_gasPrice")).toBe(false);
    expect(spans.has("data fee")).toBe(false);
    expect(spans.get("sponsor")).toMatchObject({ "sponsor.approved": false, "sponsor.reason": "excessive tip" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("excessive tip"), {
      level: "warning",
      fingerprint: ["{{ default }}", "excessive tip"],
      extra: {
        chainId: anvil.id,
        sender: account,
        maxPriorityFeePerGas: String(maxPriorityFeePerGas),
        network: String(priorityFee),
        bundler: String(priorityFee / 2n),
      },
    });
  });

  it("approves a zero tip without priority fee lookups", async () => {
    vi.useFakeTimers({ now: 0, toFake: ["Date"] });
    const gasPrice = await publicClient.getGasPrice();
    const request = bundler();
    const response = await sponsor({
      chainId: anvil.id,
      userOperation: { ...operation(account, gasPrice), maxPriorityFeePerGas: "0x0" },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ approved: true });
    expect(spans.get("eth_gasPrice")).toStrictEqual({
      "eth[0]": "eth_gasPrice()",
      "sponsor.gasPrice": Number(gasPrice),
      "sponsor.gasPrice.ratio": 1,
    });
    expect(spans.has("priority fee")).toBe(false);
    expect(request).not.toHaveBeenCalled();
    expect(spans.get("sponsor")).toMatchObject({ "sponsor.approved": true });
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["an owner wallet with a panda id", () => verified, 25n],
    ["an owner wallet with only the other panda id", () => other, 25n],
    ["an owner wallet with a panda id on another tenant", () => tenant, 25n],
    ["an owner wallet with a panda id on another factory", () => legacy, 25n],
    ["an owner wallet without a panda id", () => wallet, 12n],
    ["an exa account", () => account, 12n],
  ])("approves the tip bound of %s", async (_, sender, bound) => {
    const gasPrice = await publicClient.getGasPrice();
    const priorityFee = hexToBigInt(await publicClient.request({ method: "eth_maxPriorityFeePerGas" }));
    bundler(priorityFee / 2n);
    const response = await sponsor({
      chainId: anvil.id,
      userOperation: {
        ...operation(sender(), gasPrice),
        maxPriorityFeePerGas: numberToHex((bound * priorityFee) / 10n),
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ approved: true });
    expect(spans.get("find sender")).toStrictEqual({ "sponsor.known": true });
    expect(spans.get("sponsor")).toMatchObject({ "sponsor.approved": true });
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["an owner wallet with a panda id", () => verified, 25n],
    ["an owner wallet without a panda id", () => wallet, 12n],
    ["an exa account", () => account, 12n],
    [
      "the exa account of a panda user",
      () => deriveAddress(exaAccountFactoryAddress, { x: padHex(verified), y: zeroHash }),
      12n,
    ],
    ["the exa account of another tenant", () => tenantAccount, 12n],
  ])("denies a tip over the bound of %s", async (_, sender, bound) => {
    const gasPrice = await publicClient.getGasPrice();
    const priorityFee = hexToBigInt(await publicClient.request({ method: "eth_maxPriorityFeePerGas" }));
    bundler(priorityFee / 2n);
    const maxPriorityFeePerGas = (bound * priorityFee) / 10n + 1n;
    const response = await sponsor({
      chainId: anvil.id,
      userOperation: { ...operation(sender(), gasPrice), maxPriorityFeePerGas: numberToHex(maxPriorityFeePerGas) },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ approved: false });
    expect(spans.get("find sender")).toStrictEqual({ "sponsor.known": true });
    expect(spans.get("sponsor")).toMatchObject({ "sponsor.approved": false, "sponsor.reason": "excessive tip" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("excessive tip"), {
      level: "warning",
      fingerprint: ["{{ default }}", "excessive tip"],
      extra: {
        chainId: anvil.id,
        sender: sender(),
        maxPriorityFeePerGas: String(maxPriorityFeePerGas),
        network: String(priorityFee),
        bundler: String(priorityFee / 2n),
      },
    });
  });

  it("denies a check that outlasts the deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { promise: asking, resolve } = Promise.withResolvers<unknown>();
    const request = publicClient.request;
    vi.spyOn(publicClient, "request").mockImplementation(((parameters: Parameters<typeof request>[0], options) => {
      if ((parameters as { method: string }).method !== "rundler_maxPriorityFeePerGas") {
        return request(parameters, options);
      }
      resolve(parameters);
      return new Promise(() => undefined);
    }) as typeof publicClient.request);
    const pending = sponsor({ chainId: anvil.id, sender: account, maxFeePerGas: 1n });
    await asking;
    await vi.advanceTimersByTimeAsync(3000);
    const response = await pending;

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ approved: false });
    expect(spans.get("sponsor")).toMatchObject({ "sponsor.approved": false, "sponsor.reason": "slow check" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("slow check"), {
      level: "warning",
      fingerprint: ["{{ default }}", "slow check"],
      extra: { chainId: anvil.id, sender: account },
    });
  });

  it("starts no network call once the deadline passes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { promise: finding, resolve: found } = Promise.withResolvers<unknown>();
    const { promise: release, resolve: proceed } = Promise.withResolvers<boolean>();
    const query = database.query.credentials;
    const findMany = query.findMany.bind(query);
    vi.spyOn(query, "findMany").mockImplementation(((config: Parameters<typeof findMany>[0]) => {
      found(config);
      return release.then(() => findMany(config));
    }) as typeof findMany);
    const request = vi.spyOn(publicClient, "request");
    const pending = sponsor({ chainId: anvil.id, sender: account, maxFeePerGas: 1n });
    await finding;
    await vi.advanceTimersByTimeAsync(3000);
    const response = await pending;
    proceed(true);
    await vi.waitFor(() => expect(spans.get("find sender")).toStrictEqual({ "sponsor.known": true }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ approved: false });
    expect(spans.get("sponsor")).toMatchObject({ "sponsor.approved": false, "sponsor.reason": "slow check" });
    expect(spans.has("eth_gasPrice")).toBe(false);
    expect(request).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("slow check"), {
      level: "warning",
      fingerprint: ["{{ default }}", "slow check"],
      extra: { chainId: anvil.id, sender: account },
    });
  });

  it.each([anvil.id, base.id])(
    "denies post-op gas above what the alchemy paymaster asks for before any network call on %i",
    async (chainId) => {
      const { initCode, ...userOperation } = operation(wallet, 1n);
      const response = await sponsor({
        chainId,
        userOperation: { ...userOperation, paymasterPostOpGasLimit: numberToHex(75_001n) },
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({ approved: false });
      expect(spans.has("find sender")).toBe(false);
      expect(spans.get("sponsor")).toMatchObject({
        "sponsor.paymasterPostOpGasLimit": 75_001,
        "sponsor.approved": false,
        "sponsor.reason": "excessive post-op gas",
      });
      expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("excessive post-op gas"), {
        level: "warning",
        fingerprint: ["{{ default }}", "excessive post-op gas"],
        extra: { chainId, sender: wallet, paymasterPostOpGasLimit: "75001" },
      });
    },
  );

  it("approves an operation at the absolute gas ceiling", async () => {
    const gasPrice = await publicClient.getGasPrice();
    bundler(gasPrice);
    const response = await sponsor({ chainId: anvil.id, userOperation: heavy(wallet, gasPrice, 19_000_000n) });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ approved: true });
    expect(spans.get("sponsor")).toMatchObject({ "sponsor.gas": 20_000_000, "sponsor.approved": true });
    expect(captureException).not.toHaveBeenCalled();
  });

  it("denies an operation above the absolute gas ceiling before any lookup", async () => {
    const findMany = vi.spyOn(database.query.credentials, "findMany");
    const request = vi.spyOn(publicClient, "request");
    const response = await sponsor({ chainId: anvil.id, userOperation: heavy(wallet, 1n, 19_000_001n) });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ approved: false });
    expect(spans.get("sponsor")).toMatchObject({
      "sponsor.gas": 20_000_001,
      "sponsor.approved": false,
      "sponsor.reason": "excessive gas",
    });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("excessive gas"), {
      level: "warning",
      fingerprint: ["{{ default }}", "excessive gas"],
      extra: { chainId: anvil.id, sender: wallet, gas: "20000001" },
    });
    expect(findMany).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it.each<Bound>([
    { name: "approves pre-verification gas at the calldata bound", gas: 177_744n },
    { name: "approves pre-verification gas at the optimism data fee bound", gas: 2_177_744n, optimism: 1_000_000n },
    { name: "approves pre-verification gas at the arbitrum data fee bound", gas: 6_089_744n, arbitrum: 1000n },
    { name: "approves pre-verification gas at the calldata bound of a larger operation", gas: 181_960n, ...larger },
    {
      name: "approves pre-verification gas at the optimism data fee bound of a larger operation",
      gas: 2_181_960n,
      optimism: 1_000_000n,
      ...larger,
    },
    {
      name: "approves pre-verification gas at the arbitrum data fee bound of a larger operation",
      gas: 6_341_960n,
      arbitrum: 1000n,
      ...larger,
    },
    { name: "approves pre-verification gas at the calldata bound of a factory operation", gas: 179_648n, ...deploy },
  ])("$name", async ({ gas, optimism, arbitrum, length = 2816n, fields = {} }) => {
    const gasPrice = await publicClient.getGasPrice();
    bundler(gasPrice, {
      optimism: optimism === undefined ? undefined : optimism * gasPrice,
      arbitrum: arbitrum === undefined ? undefined : arbitrum * gasPrice,
      length,
    });
    const response = await sponsor({
      chainId: anvil.id,
      userOperation: { ...operation(account, gasPrice, gas), ...fields },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ approved: true });
    expect(spans.get("data fee")).toStrictEqual(
      gas > 2n * (41_000n + 17n * length)
        ? {
            "sponsor.dataFee.optimism": Number((optimism ?? 0n) * gasPrice),
            "sponsor.dataFee.arbitrum": Number((arbitrum ?? 0n) * gasPrice * (length + 140n)),
          }
        : undefined,
    );
    expect(spans.get("sponsor")).toMatchObject({ "sponsor.approved": true });
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each<Bound>([
    { name: "denies pre-verification gas above the calldata bound", gas: 177_745n },
    { name: "denies pre-verification gas above the optimism data fee bound", gas: 2_177_745n, optimism: 1_000_000n },
    { name: "denies pre-verification gas above the arbitrum data fee bound", gas: 6_089_745n, arbitrum: 1000n },
    { name: "denies pre-verification gas above the calldata bound of a larger operation", gas: 181_961n, ...larger },
    {
      name: "denies pre-verification gas above the optimism data fee bound of a larger operation",
      gas: 2_181_961n,
      optimism: 1_000_000n,
      ...larger,
    },
    {
      name: "denies pre-verification gas above the arbitrum data fee bound of a larger operation",
      gas: 6_341_961n,
      arbitrum: 1000n,
      ...larger,
    },
    { name: "denies pre-verification gas above the calldata bound of a factory operation", gas: 179_649n, ...deploy },
  ])("$name", async ({ gas, optimism = 0n, arbitrum = 0n, length = 2816n, fields = {} }) => {
    const gasPrice = await publicClient.getGasPrice();
    const { baseFeePerGas } = await publicClient.getBlock();
    bundler(gasPrice, { optimism: optimism * gasPrice, arbitrum: arbitrum * gasPrice, length });
    const response = await sponsor({
      chainId: anvil.id,
      userOperation: { ...operation(account, gasPrice, gas), ...fields },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ approved: false });
    expect(spans.get("sponsor")).toMatchObject({
      "sponsor.approved": false,
      "sponsor.reason": "excessive pre-verification gas",
    });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("excessive pre-verification gas"), {
      level: "warning",
      fingerprint: ["{{ default }}", "excessive pre-verification gas"],
      extra: {
        chainId: anvil.id,
        sender: account,
        preVerificationGas: String(gas),
        overhead: String(41_000n + 17n * length),
        dataFee: String(optimism * gasPrice + arbitrum * gasPrice * (length + 140n)),
        baseFee: String(baseFeePerGas),
      },
    });
  });

  it("approves pre-verification gas at the tip bound without a base fee", async () => {
    const gasPrice = await publicClient.getGasPrice();
    bundler(gasPrice, { legacy: true, optimism: 1_000_000n * gasPrice });
    const response = await sponsor({
      chainId: anvil.id,
      userOperation: { ...operation(account, gasPrice, 2_177_744n), maxFeePerGas: numberToHex(2n * gasPrice) },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ approved: true });
    expect(spans.get("sponsor")).toMatchObject({ "sponsor.approved": true });
    expect(spans.get("sponsor")).not.toHaveProperty("sponsor.reason");
    expect(captureException).not.toHaveBeenCalled();
  });

  it("denies pre-verification gas above the tip bound without a base fee", async () => {
    const gasPrice = await publicClient.getGasPrice();
    bundler(gasPrice, { legacy: true, optimism: 1_000_000n * gasPrice });
    const response = await sponsor({
      chainId: anvil.id,
      userOperation: { ...operation(account, gasPrice, 2_177_745n), maxFeePerGas: numberToHex(2n * gasPrice) },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ approved: false });
    expect(spans.get("sponsor")).toMatchObject({
      "sponsor.approved": false,
      "sponsor.reason": "excessive pre-verification gas",
    });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("excessive pre-verification gas"), {
      level: "warning",
      fingerprint: ["{{ default }}", "excessive pre-verification gas"],
      extra: {
        chainId: anvil.id,
        sender: account,
        preVerificationGas: "2177745",
        overhead: "88872",
        dataFee: String(1_000_000n * gasPrice),
        baseFee: "0",
      },
    });
  });

  it("denies an unsupported chain", async () => {
    const response = await sponsor({ chainId: 4337, sender: account, maxFeePerGas: 0n });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ approved: false });
    expect(spans.get("sponsor")).toMatchObject({ "sponsor.approved": false, "sponsor.reason": "unsupported chain" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("unsupported chain"), {
      level: "warning",
      fingerprint: ["{{ default }}", "unsupported chain"],
      extra: { chainId: 4337, sender: account },
    });
  });

  it("denies a known chain without smart accounts before any lookup", async () => {
    const findMany = vi.spyOn(database.query.credentials, "findMany");
    const request = vi.spyOn(publicClient, "request");
    const response = await sponsor({ chainId: gnosis.id, sender: account, maxFeePerGas: 0n });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ approved: false });
    expect(spans.get("sponsor")).toMatchObject({ "sponsor.approved": false, "sponsor.reason": "unsupported chain" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("unsupported chain"), {
      level: "warning",
      fingerprint: ["{{ default }}", "unsupported chain"],
      extra: { chainId: gnosis.id, sender: account },
    });
    expect(findMany).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("approves an exa account on another chain", async () => {
    vi.useFakeTimers({ now: 0, toFake: ["Date"] });
    const client = createPublicClient({ chain: moonbeamDev, transport: http() });
    const gasPrice = await client.getGasPrice();
    const priorityFee = hexToBigInt(await client.request({ method: "eth_maxPriorityFeePerGas" }));
    rundler(gasPrice);
    const response = await sponsor({ chainId: moonbeamDev.id, sender: account, maxFeePerGas: gasPrice });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ approved: true });
    expect(setContext).toHaveBeenCalledWith("sponsor", { chainId: moonbeamDev.id, policyId: "anvil" });
    expect(spans.get("sponsor")).toStrictEqual({
      "sponsor.chain": moonbeamDev.id,
      "sponsor.sender": account,
      "sponsor.entrypoint": entryPoint06Address,
      "sponsor.callGasLimit": 390_625,
      "sponsor.gas": 760_625,
      "sponsor.maxFeePerGas": Number(gasPrice),
      "sponsor.maxPriorityFeePerGas": Number(gasPrice),
      "sponsor.paymasterPostOpGasLimit": 0,
      "sponsor.preVerificationGas": 70_000,
      "sponsor.approved": true,
    });
    expect(spans.get("eth_gasPrice")).toStrictEqual({
      ...requests("eth_gasPrice()", "eth_maxPriorityFeePerGas()", "rundler_maxPriorityFeePerGas()"),
      "sponsor.gasPrice": Number(gasPrice),
      "sponsor.gasPrice.ratio": 1,
    });
    expect(spans.get("priority fee")).toStrictEqual({
      "sponsor.priorityFee.network": Number(priorityFee),
      "sponsor.priorityFee.bundler": Number(gasPrice),
      "sponsor.priorityFee.ratio": 1,
    });
    expect(spans.has("data fee")).toBe(false);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("fails when the bundler of another chain lacks its fee method", async () => {
    rundler();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = await sponsor({ chainId: moonbeamDev.id, sender: account, maxFeePerGas: 1n });

    expect(response.status).toBe(500);
    await expect(response.text()).resolves.toBe("Internal Server Error");
    expect(error).toHaveBeenCalledExactlyOnceWith(expect.any(MethodNotFoundRpcError));
    expect(spans.get("sponsor")).not.toHaveProperty("sponsor.approved");
    expect(captureException).not.toHaveBeenCalled();
  });

  it("refuses to start without a signing key", () => {
    expect(() => createSponsorHook({ database, signingKey: "" })).toThrow("missing sponsor signing key");
  });

  it.each([
    ["without a signature", "/", () => undefined],
    ["with the signing key in the query", `/?token=${signingKey}`, () => undefined],
    ["signed with another key", "/", (body: string) => sign(body, "whsec_other")],
    ["signed over another body", "/", (body: string) => sign(`${body} `)],
    ["with an uppercase signature", "/", (body: string) => sign(body).toUpperCase()],
    ["with a longer signature", "/", (body: string) => `${sign(body)}0`],
  ])("denies a request %s before any work", async (_, path, signature) => {
    const body = JSON.stringify({ chainId: anvil.id, policyId: "anvil", userOperation: operation(account, 1n) });
    const header = signature(body);
    const response = await app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", ...(header && { "x-alchemy-signature": header }) },
      body,
    });

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({ code: "invalid signature" });
    expect(spans.size).toBe(0);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("denies a body far larger than any real operation before checking its signature", async () => {
    const body = JSON.stringify({
      chainId: anvil.id,
      policyId: "anvil",
      userOperation: { ...operation(account, 1n), callData: padHex("0x", { size: 32 * 1024 }) },
    });
    const response = await app.request("/", {
      method: "POST",
      headers: { "content-type": "application/json", "x-alchemy-signature": sign(body) },
      body,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ approved: false });
    expect(spans.size).toBe(0);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("denies a body far larger than any real operation without a signature before reading it", async () => {
    const response = await app.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: padHex("0x", { size: 128 * 1024 }),
    });

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({ code: "invalid signature" });
    expect(spans.size).toBe(0);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("checks the signature over the raw bytes", async () => {
    const sender = privateKeyToAddress(padHex("0x5907"));
    const [head = "", tail = ""] = JSON.stringify({
      chainId: anvil.id,
      policyId: "~",
      userOperation: operation(sender, 1n),
    }).split("~");
    const body = new Uint8Array(Buffer.concat([Buffer.from(head), Buffer.from([0xff]), Buffer.from(tail)]));
    const response = await app.request("/", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-alchemy-signature": createHmac("sha256", signingKey).update(body).digest("hex"),
      },
      body,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ approved: false });
    expect(spans.get("sponsor")).toMatchObject({ "sponsor.reason": "unknown sender" });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("unknown sender"), {
      level: "warning",
      fingerprint: ["{{ default }}", "unknown sender"],
      extra: { chainId: anvil.id, sender },
    });
  });

  it.each([
    [
      "without gas fields",
      { sender: zeroAddress },
      Object.fromEntries(
        ["callData", "callGasLimit", "maxFeePerGas", "maxPriorityFeePerGas", "preVerificationGas"].map((key) => [
          `userOperation.${key}`,
          [`Invalid key: Expected "${key}" but received undefined`],
        ]),
      ),
    ],
    [
      "with an empty fee",
      { ...operation(zeroAddress, 1n), maxFeePerGas: "0x" },
      { "userOperation.maxFeePerGas": ["bad quantity"] },
    ],
  ])("denies a malformed operation %s", async (_, userOperation, nested) => {
    const response = await sponsor({ chainId: anvil.id, userOperation });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ approved: false });
    expect(spans.size).toBe(0);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error("bad sponsor"), {
      fingerprint: ["{{ default }}", "bad sponsor"],
      contexts: { validation: expect.objectContaining({ success: false, flatten: { nested } }) as unknown },
    });
  });
});

function operation(sender: string, maxFeePerGas: bigint, gas = 70_000n) {
  return {
    sender,
    nonce: "0x0",
    initCode: "0x",
    callData: "0x",
    callGasLimit: "0x5f5e1",
    verificationGasLimit: "0x186a0",
    preVerificationGas: numberToHex(gas),
    maxFeePerGas: numberToHex(maxFeePerGas),
    maxPriorityFeePerGas: numberToHex(maxFeePerGas),
    paymasterAndData: "0x",
    signature: "0x",
  };
}

function heavy(sender: string, maxFeePerGas: bigint, callGasLimit: bigint) {
  const { initCode, paymasterAndData, ...userOperation } = operation(sender, maxFeePerGas, 100_000n);
  return {
    ...userOperation,
    callGasLimit: numberToHex(callGasLimit),
    verificationGasLimit: numberToHex(800_000n),
    paymasterVerificationGasLimit: numberToHex(50_000n),
    paymasterPostOpGasLimit: numberToHex(50_000n),
  };
}

function sponsor({
  chainId,
  maxFeePerGas = 0n,
  sender = zeroAddress,
  userOperation = operation(sender, maxFeePerGas),
}: {
  chainId: number | string;
  maxFeePerGas?: bigint;
  sender?: string;
  userOperation?: Record<string, unknown>;
}) {
  const body = JSON.stringify({ chainId, policyId: "anvil", userOperation });
  return app.request("/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-alchemy-signature": sign(body) },
    body,
  });
}

function sign(body: string, key = signingKey) {
  return createHmac("sha256", key).update(body).digest("hex");
}

function bundler(
  priorityFee = 0n,
  {
    arbitrum,
    legacy,
    length = 2816n,
    optimism,
  }: { arbitrum?: bigint; legacy?: boolean; length?: bigint; optimism?: bigint } = {},
) {
  const request = publicClient.request;
  return vi.spyOn(publicClient, "request").mockImplementation(((parameters: Parameters<typeof request>[0], options) => {
    const { method, params } = parameters as { method: string; params?: [{ data?: string; to?: string }] };
    if (method === "rundler_maxPriorityFeePerGas") return Promise.resolve(numberToHex(priorityFee)); // cspell:ignore rundler
    if (
      method === "eth_call" &&
      optimism !== undefined &&
      params?.[0].to === "0x420000000000000000000000000000000000000F" &&
      params[0].data === encodeFunctionData({ abi: oracles, functionName: "getL1FeeUpperBound", args: [length] })
    ) {
      return Promise.resolve(numberToHex(optimism, { size: 32 }));
    }
    if (
      method === "eth_call" &&
      arbitrum !== undefined &&
      params?.[0].to === "0x000000000000000000000000000000000000006C" &&
      params[0].data === encodeFunctionData({ abi: oracles, functionName: "getPricesInWei" })
    ) {
      return Promise.resolve(
        concatHex([0n, arbitrum, 0n, 0n, 0n, 0n].map((value) => numberToHex(value, { size: 32 }))),
      );
    }
    if (method === "eth_getBlockByNumber" && legacy) {
      return request(parameters, options).then((block) => ({ ...(block as object), baseFeePerGas: undefined }));
    }
    return request(parameters, options);
  }) as typeof publicClient.request);
}

function rundler(priorityFee?: bigint) {
  const { fetch } = globalThis;
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const calls = [
      JSON.parse(typeof init?.body === "string" ? init.body : "") as { id: number; method: string },
    ].flat();
    const fees = calls.filter(({ method }) => method === "rundler_maxPriorityFeePerGas");
    if (fees.length === 0) return fetch(input, init);
    const rest = calls.filter(({ method }) => method !== "rundler_maxPriorityFeePerGas");
    const results =
      rest.length === 0
        ? []
        : [await fetch(input, { ...init, body: JSON.stringify(rest) }).then((response) => response.json())].flat();
    return Response.json([
      ...results,
      ...fees.map(({ id }) => ({
        jsonrpc: "2.0",
        id,
        ...(priorityFee === undefined
          ? { error: { code: -32_601, message: "method not found" } }
          : { result: numberToHex(priorityFee) }),
      })),
    ]);
  });
}

function requests(...calls: string[]) {
  return Object.fromEntries(calls.map((call, index) => [`eth[0][${index}]`, call]));
}

type Bound = {
  arbitrum?: bigint;
  fields?: Record<string, string | undefined>;
  gas: bigint;
  length?: bigint;
  name: string;
  optimism?: bigint;
};

const larger = {
  length: 2940n,
  fields: { callData: `0x${"ab".repeat(100)}`, initCode: `0x${"cd".repeat(24)}` },
} as const;

const deploy = {
  length: 2872n,
  fields: { initCode: undefined, factory: exaAccountFactoryAddress, factoryData: `0x${"ef".repeat(36)}` },
} as const;

const oracles = parseAbi([
  "function getL1FeeUpperBound(uint256) view returns (uint256)",
  "function getPricesInWei() view returns (uint256, uint256, uint256, uint256, uint256, uint256)",
]);

async function spySpans() {
  const { startSpan: real } = await vi.importActual<typeof sentry>("@sentry/node");
  const spans = new Map<string, Record<string, unknown>>();
  vi.mocked(startSpan).mockImplementation(((options, callback) =>
    real(options, (span) => {
      const attributes: Record<string, unknown> = { ...options.attributes };
      spans.set(options.name, attributes);
      const setAttribute = span.setAttribute.bind(span);
      const setAttributes = span.setAttributes.bind(span);
      span.setAttribute = (key, value) => {
        attributes[key] = value;
        return setAttribute(key, value);
      };
      span.setAttributes = (values) => {
        Object.assign(attributes, values);
        return setAttributes(values);
      };
      return callback(span);
    })) as typeof startSpan);
  return spans;
}
