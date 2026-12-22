import { Platform } from "react-native";
import { get } from "react-native-passkeys";

import {
  buildUserOperation,
  createBundlerClient,
  createSmartAccountClient,
  defaultGasEstimator,
  getEntryPoint,
  smartAccountClientActions,
  toSmartContractAccount,
  type ClientMiddlewareArgs,
  type ClientMiddlewareFn,
  type Deferrable,
  type GetEntryPointFromAccount,
  type MiddlewareClient,
  type SmartAccountClient,
  type SmartContractAccount,
  type UserOperationContext,
  type UserOperationStruct,
  type UserOperationStruct_v6,
} from "@aa-sdk/core";
import {
  alchemy,
  alchemyFeeEstimator,
  alchemyGasManagerMiddleware,
  createAlchemyPublicRpcClient,
  getAlchemyPaymasterAddress,
} from "@account-kit/infra";
// @ts-expect-error deep import to avoid broken dependency
import { standardExecutor } from "@account-kit/smart-contracts/dist/esm/src/msca/account/standardExecutor"; // cspell:ignore msca
import { ECDSASigValue } from "@peculiar/asn1-ecc";
import { AsnParser } from "@peculiar/asn1-schema";
import { timestampInSeconds } from "@sentry/core";
import { setUser } from "@sentry/react-native";
import {
  base64URLStringToBuffer,
  bufferToBase64URLString,
  type AuthenticatorAssertionResponseJSON,
} from "@simplewebauthn/browser";
import { queryOptions } from "@tanstack/react-query";
import {
  getCallsStatus,
  getConnection,
  getConnectorClient,
  getPublicClient,
  sendCalls,
  sendTransaction,
  signMessage,
  signTypedData,
  switchChain,
  waitForTransactionReceipt,
} from "@wagmi/core/actions";
import {
  BaseError,
  bytesToBigInt,
  bytesToHex,
  concat,
  concatHex,
  createClient,
  custom,
  encodeFunctionData,
  erc20Abi,
  FeeCapTooHighError,
  FeeCapTooLowError,
  getAddress,
  hashMessage,
  hashTypedData,
  hexToBigInt,
  hexToBytes,
  hexToNumber,
  HttpRequestError,
  InsufficientFundsError,
  InternalRpcError,
  IntrinsicGasTooHighError,
  IntrinsicGasTooLowError,
  isAddressEqual,
  isHex,
  keccak256,
  maxUint256,
  MethodNotFoundRpcError,
  MethodNotSupportedRpcError,
  NonceMaxValueError,
  NonceTooHighError,
  numberToHex,
  pad,
  parseTransaction,
  RpcRequestError,
  serializeErc6492Signature,
  serializeTransaction,
  size,
  sliceHex,
  TimeoutError,
  TipAboveFeeCapError,
  TransactionTypeNotSupportedError,
  trim,
  UnknownRpcError,
  UnsupportedChainIdError,
  UnsupportedProviderMethodError,
  UserRejectedRequestError,
  withRetry,
  withTimeout,
  zeroAddress,
  type Address,
  type Call,
  type Chain,
  type ExtractCapabilities,
  type Hex,
  type Transport,
  type TypedDataDefinition,
} from "viem";
import { AccountNotDeployedError } from "viem/account-abstraction";
import {
  getBalance,
  readContract,
  sendRawTransaction,
  signTransaction,
  getCallsStatus as viemGetCallsStatus,
  getTransaction as viemGetTransaction,
  sendCalls as viemSendCalls,
} from "viem/actions";
import { anvil } from "viem/chains";
import { getBytecodeQueryOptions, hashFn } from "wagmi/query";

import accountInit from "@exactly/common/accountInit";
import alchemyAPIKey from "@exactly/common/alchemyAPIKey";
import alchemyGasPolicyId from "@exactly/common/alchemyGasPolicyId";
import { dataSuffix } from "@exactly/common/attribution";
import deriveAddress from "@exactly/common/deriveAddress";
import domain from "@exactly/common/domain";
import chain, {
  alchemyChains,
  exaAccountFactoryAbi,
  upgradeableModularAccountAbi,
} from "@exactly/common/generated/chain";
import multicall3 from "@exactly/common/multicall3";
import {
  LONGEST_ORIGIN,
  P256_N,
  placeholderSignature,
  SPONSOR_SIGNATURE,
  webauthnSignature,
  wrapSignature,
} from "@exactly/common/userOp";
import { sum } from "@exactly/lib";

import {
  balancesOptions,
  bridgePolicyId,
  bridgePolicyTokens,
  gasReserveBuffer,
  lifiChainsOptions,
  quoteValidity,
  type Spend,
} from "./lifi";
import { login } from "./onesignal";
import parseAmount from "./parseAmount";
import publicClient from "./publicClient";
import queryClient, { type AuthMethod } from "./queryClient";
import reportError, { classifyError } from "./reportError";
import { identify } from "./segment";
import { visit } from "./update";
import ownerConfig from "./wagmi/owner";
import waitForCalls, { TX_MAGIC_ID, UO_MAGIC_ID } from "./waitForCalls";
import { connectWallet } from "./wallet";

import type { Credential } from "@exactly/common/validation";
import type { Token } from "@lifi/sdk";
import type { Config, Connector, SendCallsParameters } from "@wagmi/core";

export default async function createAccountClient({ credentialId, factory, x, y, salt, rpId = domain }: Credential) {
  const accountAddress = deriveAddress(factory, { x, y, salt });
  setUser({ id: accountAddress });
  login(accountAddress);
  identify(accountAddress);
  const transport = custom(publicClient);
  async function ownerConnection() {
    if (!getConnection(ownerConfig).address && !(await connectWallet())) {
      throw new UserRejectedRequestError(new Error("wallet connection cancelled"));
    }
    const connection = getConnection(ownerConfig);
    if (connection.address?.toLowerCase() !== credentialId.toLowerCase()) {
      throw new UserRejectedRequestError(new Error("wallet changed"));
    }
    return connection;
  }
  async function signWithOwner(chainId: number, bound: boolean, prompt: (connector?: Connector) => Promise<Hex>) {
    const { chainId: current, connector } = await ownerConnection();
    const switched =
      current !== undefined &&
      current !== chainId &&
      (bound || (await isContractOwner(chainId))) &&
      (await switchChain(ownerConfig, { chainId, connector }).then(
        () => true,
        (error: unknown) => {
          if (classifyError(error).walletRejected) throw error;
          return false;
        },
      ));
    try {
      return wrapSignature(0, await prompt(connector));
    } finally {
      if (switched && getConnection(ownerConfig).chainId === chainId) {
        await switchChain(ownerConfig, { chainId: current, connector }).catch(() => undefined);
      }
    }
  }
  async function signWithPasskey(challenge: Hex) {
    const credential = await get({
      rpId,
      challenge: bufferToBase64URLString(hexToBytes(challenge, { size: 32 }).buffer as ArrayBuffer),
      allowCredentials: [{ id: credentialId, type: "public-key" }],
      userVerification: "preferred",
    }).finally(visit());
    if (!credential) throw new Error("no credential");
    const response: AuthenticatorAssertionResponseJSON = credential.response;
    const clientDataJSON = new TextDecoder().decode(base64URLStringToBuffer(response.clientDataJSON));
    const typeIndex = BigInt(clientDataJSON.indexOf('"type":"'));
    const challengeIndex = BigInt(clientDataJSON.indexOf('"challenge":"'));
    const authenticatorData = bytesToHex(new Uint8Array(base64URLStringToBuffer(response.authenticatorData)));
    const signature = AsnParser.parse(base64URLStringToBuffer(response.signature), ECDSASigValue);
    const r = bytesToBigInt(new Uint8Array(signature.r));
    let s = bytesToBigInt(new Uint8Array(signature.s));
    s += (P256_N - 2n * s) * BigInt(s > P256_N / 2n); // pass malleability guard
    return webauthnSignature({ authenticatorData, clientDataJSON, challengeIndex, typeIndex, r, s });
  }
  function signUserOperationHash(uoHash: Hex, chainId = chain.id) {
    return isSiwe()
      ? signWithOwner(chainId, false, (connector) => signMessage(ownerConfig, { connector, message: { raw: uoHash } }))
      : signWithPasskey(hashMessage({ raw: uoHash }));
  }
  async function signDigest(digest: Hex, chainId: number) {
    const { account: signer, rpc } =
      chainId === chain.id ? { account, rpc: publicClient } : await getCrossChainAccount(smartAccountChain(chainId));
    const [deployed, plugin] = await Promise.all([
      signer.isAccountDeployed(),
      readContract(rpc, { address: factory, abi: exaAccountFactoryAbi, functionName: "WEBAUTHN_OWNER_PLUGIN" }),
    ]);
    const data = {
      domain: {
        name: "Webauthn Owner Plugin",
        version: "1.0.0",
        chainId,
        verifyingContract: accountAddress,
        salt: pad(plugin, { dir: "right" }),
      },
      types: { AlchemyModularAccountMessage: [{ name: "message", type: "bytes" }] },
      primaryType: "AlchemyModularAccountMessage",
      message: { message: digest },
    } as const;
    const signature = isSiwe()
      ? await signWithOwner(chainId, true, (connector) => signTypedData(ownerConfig, { ...data, connector }))
      : await signWithPasskey(hashTypedData(data));
    return deployed
      ? signature
      : serializeErc6492Signature({ address: factory, data: accountInit({ x, y, salt }), signature });
  }
  const accountOptions = {
    accountAddress,
    source: "WebauthnAccount" as const,
    getDummySignature: () => DUMMY_SIGNATURE,
    signUserOperationHash,
    signMessage: () => Promise.reject(new Error("not implemented")),
    signTypedData: () => Promise.reject(new Error("not implemented")),
    ...(standardExecutor as Pick<SmartContractAccount, "encodeBatchExecute" | "encodeExecute">),
  };
  const account = await toSmartContractAccount({
    chain,
    transport,
    entryPoint: getEntryPoint(chain),
    getAccountInitCode: () => getAccountInitCode(publicClient),
    ...accountOptions,
  });
  const client = createSmartAccountClient({
    chain,
    transport,
    account,
    ...gasManager(alchemyGasPolicyId),
    gasEstimator,
  });
  const crossChainAccounts = new Map<number, Promise<Remote>>();
  async function ownerPays(targetChain: Chain) {
    if (targetChain.id === chain.id || !isSiwe()) return false;
    try {
      const home = await ownerCode(chain.id, 60_000);
      if (!home || home.startsWith(DELEGATION_PREFIX) || (await ownerCode(targetChain.id))) return false;
      const { account: remote } = await getCrossChainAccount(targetChain);
      return await remote.isAccountDeployed();
    } catch {
      return false;
    }
  }
  function getCrossChainAccount(targetChain: Chain) {
    const cached = crossChainAccounts.get(targetChain.id);
    if (cached) return cached;
    const alchemyTransport = multicall3(alchemy({ apiKey: alchemyAPIKey }));
    const targetClient = createAlchemyPublicRpcClient({ chain: targetChain, transport: alchemyTransport });
    const targetTransport = custom(targetClient);
    const promise = toSmartContractAccount({
      chain: targetChain,
      transport: targetTransport,
      entryPoint: getEntryPoint(targetChain),
      getAccountInitCode: () => getAccountInitCode(targetClient),
      ...accountOptions,
      signUserOperationHash: (uoHash) => signUserOperationHash(uoHash, targetChain.id),
    })
      .then((targetAccount) => ({
        account: targetAccount,
        alchemyTransport,
        rpc: targetClient,
        readClient: createSmartAccountClient({
          chain: targetChain,
          transport: targetTransport,
          account: targetAccount,
        }),
        transport: targetTransport,
      }))
      .catch((error: unknown) => {
        crossChainAccounts.delete(targetChain.id);
        throw error;
      });
    crossChainAccounts.set(targetChain.id, promise);
    return promise;
  }
  async function getReadClient(chainId: number) {
    if (chainId === chain.id) return client;
    const { readClient } = await getCrossChainAccount(smartAccountChain(chainId));
    return readClient;
  }
  let prepared: undefined | { at: number; key: string; plan: ReturnType<typeof plan> };
  function prepare(targetChain: Chain, calls: readonly Call[], spend?: Spend) {
    const result = plan(targetChain, calls, spend);
    prepared = { at: Date.now(), key: planKey(targetChain, calls, spend), plan: result };
    return result;
  }
  function planned(targetChain: Chain, calls: readonly Call[], spend?: Spend) {
    const cached = prepared;
    prepared = undefined;
    if (cached?.key !== planKey(targetChain, calls, spend) || Date.now() - cached.at > quoteValidity) {
      return plan(targetChain, calls, spend);
    }
    return cached.plan.catch(() => plan(targetChain, calls, spend));
  }
  async function plan(targetChain: Chain, calls: readonly Call[], spend?: Spend) {
    const {
      account: remoteAccount,
      alchemyTransport,
      rpc,
      transport: remoteTransport,
    } = await getCrossChainAccount(targetChain);
    const uo = calls.map(({ to, data = "0x", value }) => ({ target: to, data, value }));
    const operation = dataSuffix ? concatHex([await remoteAccount.encodeBatchExecute(uo), dataSuffix]) : uo;
    function estimate(dummyPaymasterAndData?: ClientMiddlewareFn, funded?: bigint) {
      return buildUserOperation(
        createSmartAccountClient({
          chain: targetChain,
          transport: remoteTransport,
          account: remoteAccount,
          feeEstimator: alchemyFeeEstimator(alchemyTransport),
          dummyPaymasterAndData,
          gasEstimator,
        }),
        {
          uo: operation,
          ...(funded !== undefined && { overrides: { stateOverride: [{ address: accountAddress, balance: funded }] } }),
        },
      ) as Promise<Required<UserOperationStruct_v6>>;
    }
    const value = sum([0n, ...calls.map((call) => BigInt(call.value ?? 0))]);
    const balance = getBalance(rpc, { address: accountAddress });
    const sponsor = alchemyGasManagerMiddleware(
      targetChain.id === chain.id ? alchemyGasPolicyId : sponsorPolicy(targetChain),
    ).dummyPaymasterAndData;
    const tokens = bridgePolicyTokens[targetChain.id] ?? [];
    const holdings =
      targetChain.id === chain.id
        ? undefined
        : queryClient.ensureQueryData(balancesOptions(accountAddress)).then(
            (all) => all[targetChain.id],
            () => undefined,
          );
    const [{ callGasLimit, maxFeePerGas, preVerificationGas, verificationGasLimit }, nativeBalance, balances, chains] =
      await Promise.all([
        estimate(sponsor).catch(async (error: unknown) => {
          if (!rejected(error)) throw error;
          const funds = await balance;
          const funded = value > funds ? funds + value : undefined;
          const listed = spend && spend.token !== zeroAddress ? await holdings : undefined;
          const held = listed?.find(
            ({ address, amount }) => tokens.includes(address.toLowerCase()) && !!amount && amount > 0n,
          );
          const stub = held?.amount
            ? alchemyGasManagerMiddleware([bridgePolicyId, sponsorPolicy(targetChain)], {
                address: getAddress(held.address),
                maxTokenAmount: held.amount,
              }).dummyPaymasterAndData
            : undefined;
          const fallback = () =>
            stub ? estimate(stub, funded).catch(() => estimate(undefined, funded)) : estimate(undefined, funded);
          return (funded === undefined ? fallback() : estimate(sponsor, funded).catch(fallback)).catch(() => {
            throw error;
          });
        }),
        balance,
        holdings,
        queryClient.ensureQueryData(lifiChainsOptions).catch(() => undefined),
      ]);
    const cost =
      (BigInt(callGasLimit) + BigInt(preVerificationGas) + BigInt(verificationGasLimit)) * BigInt(maxFeePerGas);
    const nativeToken = chains?.find(({ id }) => id === targetChain.id)?.nativeToken;
    const unfunded = value > nativeBalance;
    const principal = spend?.token === zeroAddress ? spend.amount : 0n;
    if (targetChain.id === chain.id) {
      return {
        cost,
        payers: [],
        shortfall:
          unfunded && nativeToken && value > principal
            ? { amount: value - principal, native: true, token: nativeToken }
            : undefined,
      };
    }
    if (!spend) throw new Error("missing spend");
    const native = spend.token === zeroAddress;
    const source = tokens.includes(spend.token.toLowerCase()) ? spend.token : undefined;
    const gasToken = native
      ? undefined
      : (balances?.find(({ address }) => address.toLowerCase() === source?.toLowerCase()) ??
        balances?.find(
          ({ address, amount }) =>
            address !== nativeToken?.address && tokens.includes(address.toLowerCase()) && !!amount && amount > 0n,
        ));
    const nativeGasReserve = (cost * gasReserveBuffer) / 100n;
    const nativeCovered = value + nativeGasReserve <= nativeBalance;
    const paymasterAddress = getAlchemyPaymasterAddress(targetChain, "0.6.0");
    const nativeUsd = nativeToken && gasToken && nativeGasReserve > 0n ? parseAmount(nativeToken.priceUSD, 18) : 0n;
    const tokenUsd = nativeUsd > 0n && gasToken ? parseAmount(gasToken.priceUSD, 18) : 0n;
    const erc20GasReserve =
      nativeToken && gasToken && tokenUsd > 0n
        ? (nativeGasReserve * nativeUsd * 10n ** BigInt(gasToken.decimals)) /
          (tokenUsd * 10n ** BigInt(nativeToken.decimals))
        : 0n;
    const feeIsSource = !!gasToken && gasToken.address.toLowerCase() === source?.toLowerCase();
    const [held, allowance] =
      gasToken && erc20GasReserve > 0n
        ? await Promise.all([
            readContract(rpc, {
              address: getAddress(gasToken.address),
              abi: erc20Abi,
              functionName: "balanceOf",
              args: [accountAddress],
            }).catch((error: unknown) => ({ error })),
            readContract(rpc, {
              address: getAddress(gasToken.address),
              abi: erc20Abi,
              functionName: "allowance",
              args: [accountAddress, paymasterAddress],
            }).catch(() => 0n),
          ])
        : [0n, 0n];
    const sponsored = !native && !feeIsSource;
    if (typeof held !== "bigint" && !nativeCovered && !sponsored) throw held.error;
    const payable =
      typeof held === "bigint" &&
      gasToken &&
      erc20GasReserve > 0n &&
      (feeIsSource ? spend.amount + erc20GasReserve : erc20GasReserve) <= held
        ? gasToken
        : undefined;
    const payers: Payer[] = [
      ...(nativeCovered ? [{}] : []),
      ...(payable
        ? [
            {
              approvals: (allowance < erc20GasReserve ? (allowance > 0n ? [0n, maxUint256] : [maxUint256]) : []).map(
                (limit) => ({
                  target: getAddress(payable.address),
                  data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [paymasterAddress, limit] }),
                }),
              ),
              policyId: [bridgePolicyId, sponsorPolicy(targetChain)],
              token: { address: getAddress(payable.address), maxTokenAmount: erc20GasReserve },
            },
          ]
        : []),
      ...(sponsored || nativeCovered || payable
        ? [{ policyId: [alchemyGasPolicyId, sponsorPolicy(targetChain)] }]
        : []),
    ];
    return {
      cost,
      payers,
      shortfall:
        unfunded || (nativeGasReserve > 0n && !nativeCovered && !payable && !sponsored)
          ? !unfunded && gasToken && feeIsSource && erc20GasReserve > 0n
            ? { amount: erc20GasReserve, native: false, token: gasToken }
            : nativeToken && { amount: value + nativeGasReserve - principal, native: true, token: nativeToken }
          : undefined,
    };
  }
  const initCodes = new Map<number, Promise<Hex>>();
  function getAccountInitCode(rpc: typeof publicClient) {
    const cached = initCodes.get(rpc.chain.id);
    if (cached) return cached;
    const { address, abi } = getEntryPoint(rpc.chain);
    const promise = (async () => {
      let ready: boolean;
      try {
        const { staked } = await rpc.readContract({ address, abi, functionName: "getDepositInfo", args: [factory] });
        if (staked) return concatHex([factory, accountInit({ x, y, salt })]);
        ready = !!(await rpc.getCode({ address: factory }));
        for (let attempt = 0; ready && attempt < 30; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 2000));
          if (await rpc.getCode({ address: accountAddress })) return "0x";
        }
      } catch (error: unknown) {
        initCodes.delete(rpc.chain.id);
        throw error;
      }
      throw ready ? new AccountNotDeployedError({}) : new Error("factory not deployed");
    })();
    initCodes.set(rpc.chain.id, promise);
    return promise;
  }
  return createBundlerClient({
    chain,
    // @ts-expect-error bad alchemy types
    account,
    type: "SmartAccountClient",
    transport: noRetry({
      async request({ method, params }) {
        switch (method) {
          case "wallet_sendCalls": {
            if (!Array.isArray(params) || params.length !== 1) throw new Error("bad params");
            const { calls, capabilities, chainId, from, id } = params[0] as {
              calls: readonly Call[];
              capabilities?: ExtractCapabilities<"sendCalls", "Request"> & {
                dataSuffix?: { value?: unknown };
                deadline?: unknown;
                fresh?: unknown;
                nonceKey?: unknown;
                operation?: unknown;
                retry?: () => void;
                signed?: (start: number, end: number, validUntil?: number) => Promise<void> | void;
                spend?: Spend;
              };
              chainId?: Hex;
              from?: Address;
              id?: string;
            };
            if (from && from !== accountAddress) throw new Error("bad account");
            if (isSiwe()) await ownerConnection();
            const targetChainId = chainId ? hexToNumber(chainId) : chain.id;
            const suffix = isHex(capabilities?.dataSuffix?.value) ? capabilities.dataSuffix.value : dataSuffix;
            const nonceKey = isHex(capabilities?.nonceKey) ? hexToBigInt(capabilities.nonceKey) : undefined;
            const deadline = typeof capabilities?.deadline === "number" ? capabilities.deadline : undefined;
            const uo = calls.map(({ to, data = "0x", value }) => ({ from: accountAddress, target: to, data, value }));
            const execute = {
              to: accountAddress,
              functionName: "executeBatch",
              args: [calls.map(({ to, data = "0x", value = 0n }) => ({ target: to, data, value }))],
              abi: upgradeableModularAccountAbi,
            } as const;
            if (targetChainId !== chain.id) {
              const targetChain = smartAccountChain(targetChainId);
              const remote = await getCrossChainAccount(targetChain);
              if (nonceKey !== undefined || deadline !== undefined) {
                const prebuilt = capabilities?.operation;
                const data = await remote.account.encodeBatchExecute(uo);
                if (
                  nonceKey === undefined ||
                  deadline === undefined ||
                  !isPrepared(prebuilt, accountAddress, nonceKey << 64n, suffix ? concatHex([data, suffix]) : data) ||
                  !isUsable(prebuilt, null)
                ) {
                  throw new Error("bad prepared operation");
                }
                if (Date.now() >= deadline) throw new Error("deadline exceeded");
                const start = timestampInSeconds();
                const signed = await remote.readClient.signUserOperation({ uoStruct: prebuilt });
                if (Date.now() >= deadline) throw new Error("deadline exceeded");
                await capabilities?.signed?.(start, timestampInSeconds(), validity(signed));
                if (Date.now() >= deadline) throw new Error("deadline exceeded");
                return submitted(
                  await remote.readClient.sendRawUserOperation(signed, remote.account.getEntryPoint().address),
                  targetChainId,
                  signed,
                );
              }
              function sendFromOwner() {
                return sendOwnerCalls({
                  account: getAddress(credentialId),
                  chainId: targetChainId,
                  calls: [{ to: accountAddress, data: encodeFunctionData(execute), dataSuffix: suffix }],
                  experimental_fallback: true,
                });
              }
              if (await ownerPays(targetChain)) return sendFromOwner();
              async function build({ approvals = [], policyId: ids, token }: Payer) {
                const batch = [...approvals, ...uo];
                const sender = createSmartAccountClient({
                  chain: targetChain,
                  transport: remote.transport,
                  account: remote.account,
                  feeEstimator: alchemyFeeEstimator(remote.alchemyTransport),
                  ...(ids
                    ? gasManager(ids, token)
                    : { opts: { feeOptions: { maxPriorityFeePerGas: { multiplier: 1.5 } } } }),
                  gasEstimator,
                });
                const operation = await sender.buildUserOperation({
                  uo: suffix ? concatHex([await remote.account.encodeBatchExecute(batch), suffix]) : batch,
                });
                return async () =>
                  sender.sendRawUserOperation(
                    await sender.signUserOperation({ uoStruct: operation }),
                    remote.account.getEntryPoint().address,
                  );
              }
              try {
                const { payers } = await planned(targetChain, calls, capabilities?.spend);
                let send: (() => Promise<Hex>) | undefined;
                let erc20 = false;
                for (const [index, payer] of payers.entries()) {
                  try {
                    send = await build(payer);
                    erc20 = !!payer.token;
                    break;
                  } catch (error) {
                    if (index === payers.length - 1 || !(payer.token ? denied(error) : rejected(error))) throw error;
                  }
                }
                if (!send) throw new Error("no gas payer");
                const hash = await send().catch((error: unknown) => {
                  if (!erc20 || !rejected(error) || (isSiwe() && delegable(error))) throw error;
                  reportError(error, { level: "warning" });
                });
                const receipt =
                  hash && erc20
                    ? await remote.readClient
                        .waitForUserOperationTransaction({
                          hash,
                          retries: { intervalMs: 1000, maxRetries: 60, multiplier: 1 },
                        })
                        .then(() => remote.readClient.getUserOperationReceipt(hash))
                        .catch(() => undefined)
                    : undefined;
                const sent =
                  hash && receipt?.success !== false
                    ? hash
                    : await build({ policyId: [alchemyGasPolicyId, sponsorPolicy(targetChain)] }).then((sponsored) => {
                        capabilities?.retry?.();
                        return sponsored();
                      });
                return { id: concat([sent, numberToHex(targetChainId, { size: 32 }), UO_MAGIC_ID]) };
              } catch (error) {
                if (!isSiwe() || !delegable(error) || !(await remote.account.isAccountDeployed())) throw error;
                reportError(error, { level: "warning", extra: { cause: error.cause } });
                return sendFromOwner();
              }
            }
            if (nonceKey === undefined && deadline === undefined && isSiwe() && (await account.isAccountDeployed())) {
              const sent = await sendOwnerCalls({
                account: getAddress(credentialId),
                id,
                chainId: chain.id,
                calls: [{ to: accountAddress, data: encodeFunctionData(execute) }],
                capabilities: {
                  ...(suffix ? { dataSuffix: { optional: true, ...capabilities?.dataSuffix, value: suffix } } : {}),
                  paymasterService: {
                    optional: true,
                    url: `${chain.rpcUrls.alchemy.http[0]}/${alchemyAPIKey}`,
                    context: { policyId: [alchemyGasPolicyId] },
                  },
                },
              });
              if (sent) return sent;
            }
            const operation = suffix ? concatHex([await account.encodeBatchExecute(uo), suffix]) : uo;
            const overrides = nonceKey === undefined ? undefined : { nonce: nonceKey << 64n };
            if (deadline === undefined) {
              const { hash } = await client.sendUserOperation({ uo: operation, overrides });
              return { id: concat([hash, numberToHex(chain.id, { size: 32 }), UO_MAGIC_ID]) };
            }
            async function submit(uoStruct: UserOperationStruct, until: number) {
              if (Date.now() >= until) throw new Error("deadline exceeded");
              const start = timestampInSeconds();
              const signed = await client.signUserOperation({ uoStruct });
              if (Date.now() >= until) throw new Error("deadline exceeded");
              await capabilities?.signed?.(start, timestampInSeconds(), validity(signed));
              if (Date.now() >= until) throw new Error("deadline exceeded");
              return { signed, hash: await client.sendRawUserOperation(signed, account.getEntryPoint().address) };
            }
            function buildOperation() {
              return client.buildUserOperation({ uo: operation, overrides }).catch((error: unknown) => {
                if (
                  error instanceof BaseError &&
                  error.walk((cause) => cause instanceof HttpRequestError || cause instanceof TimeoutError) !== null
                ) {
                  return client.buildUserOperation({ uo: operation, overrides });
                }
                throw error;
              });
            }
            const prebuilt = capabilities?.operation;
            const fresh = capabilities?.fresh === true;
            const reused =
              overrides &&
              isPrepared(
                prebuilt,
                accountAddress,
                overrides.nonce,
                typeof operation === "string" ? operation : await account.encodeBatchExecute(operation),
              )
                ? prebuilt
                : undefined;
            const usable =
              reused && isUsable(reused, fresh ? null : await queryClient.fetchQuery(baseFeeOptions).catch(() => null))
                ? reused
                : undefined;
            if (fresh && !usable) throw new Error("prepared operation not reused");
            const { signed, hash } = usable
              ? await submit(usable, deadline).catch(async (error: unknown) => {
                  if (fresh || !rejected(error) || Date.now() >= deadline) throw error;
                  reportError(error, { level: "warning" });
                  return submit(await buildOperation(), deadline).catch((error_: unknown) => {
                    throw error_ instanceof Error && error_.message === "deadline exceeded" ? error : error_;
                  });
                })
              : await submit(await buildOperation(), deadline);
            return submitted(hash, chain.id, signed);
          }
          case "wallet_prepareCalls": {
            if (!Array.isArray(params) || params.length !== 1) throw new Error("bad params");
            const { calls, capabilities, chainId } = params[0] as {
              calls: readonly Call[];
              capabilities?: { nonceKey?: unknown; spend?: Spend };
              chainId?: Hex;
            };
            const targetChainId = chainId ? hexToNumber(chainId) : chain.id;
            if (capabilities?.nonceKey !== undefined) {
              if (!isHex(capabilities.nonceKey) || targetChainId !== chain.id) throw new Error("bad nonce key");
              const uo = calls.map(({ to, data = "0x", value }) => ({ from: accountAddress, target: to, data, value }));
              return {
                chainId: numberToHex(targetChainId),
                data: await client.buildUserOperation({
                  uo: dataSuffix ? concatHex([await account.encodeBatchExecute(uo), dataSuffix]) : uo,
                  overrides: { nonce: hexToBigInt(capabilities.nonceKey) << 64n, maxFeePerGas: { multiplier: 2 } },
                }),
                type: "user-operation-v060",
              };
            }
            const targetChain = targetChainId === chain.id ? chain : smartAccountChain(targetChainId);
            if (await ownerPays(targetChain)) {
              const value = sum([0n, ...calls.map((call) => BigInt(call.value ?? 0))]);
              const principal = capabilities?.spend?.token === zeroAddress ? capabilities.spend.amount : 0n;
              const [nativeBalance, chains] =
                value > principal
                  ? await Promise.all([
                      getCrossChainAccount(targetChain).then(({ rpc }) => getBalance(rpc, { address: accountAddress })),
                      queryClient.ensureQueryData(lifiChainsOptions).catch(() => undefined),
                    ])
                  : [];
              const nativeToken = chains?.find(({ id }) => id === targetChainId)?.nativeToken;
              return {
                chainId: numberToHex(targetChainId),
                cost: 0n,
                owner: true,
                shortfall:
                  nativeBalance !== undefined && value > nativeBalance && nativeToken
                    ? { amount: value - principal, native: true, token: nativeToken }
                    : undefined,
                type: "user-operation-v060",
              };
            }
            const { cost, shortfall } = await prepare(targetChain, calls, capabilities?.spend);
            return { chainId: numberToHex(targetChainId), cost, shortfall, type: "user-operation-v060" };
          }
          case "wallet_sign": {
            if (!Array.isArray(params) || params.length !== 1) throw new Error("bad params");
            const { chainId, request } = params[0] as {
              chainId: Hex;
              request: { data: TypedDataDefinition; type: "0x01" } | { data: { message: Hex }; type: "0x45" };
            };
            return signDigest(
              request.type === "0x45" ? hashMessage({ raw: request.data.message }) : hashTypedData(request.data),
              hexToNumber(chainId),
            );
          }
          case "wallet_getCallsStatus": {
            if (!Array.isArray(params) || params.length !== 1 || typeof params[0] !== "string") throw new Error("bad");
            if (params[0].endsWith(UO_MAGIC_ID.slice(2)) && isHex(params[0]) && params[0].length === 194) {
              const uoChainId = hexToNumber(trim(sliceHex(params[0], -64, -32)));
              const uoClient = await getReadClient(uoChainId);
              const receipt = await uoClient.getUserOperationReceipt(sliceHex(params[0], 0, 32));
              return {
                version: "2.0.0",
                id: params[0],
                atomic: true,
                receipts: receipt ? [receipt.receipt] : [],
                status: receipt ? (receipt.success ? 200 : 500) : 100,
                chainId: uoChainId,
              };
            }
            if (params[0].endsWith(TX_MAGIC_ID.slice(2)) && isHex(params[0])) {
              const result = await viemGetCallsStatus(
                await getReadClient(hexToNumber(trim(sliceHex(params[0], -64, -32)))),
                { id: params[0] },
              );
              return { ...result, status: result.statusCode };
            }
            const result = await getCallsStatus(ownerConfig, { id: params[0] });
            return { ...result, status: result.statusCode };
          }
          case "wallet_getCapabilities":
            return Object.fromEntries(
              (Array.isArray(params) && Array.isArray(params[1]) ? (params[1] as unknown[]) : [numberToHex(chain.id)])
                .filter((id): id is Hex => isHex(id))
                .map((id) => [id, { dataSuffix: { supported: true } }]),
            );
          default:
            return client.request({ method: method as never, params: params as never });
        }
      },
    }),
  }).extend(smartAccountClientActions) as unknown as typeof client;
}

function gasManager(...args: Parameters<typeof alchemyGasManagerMiddleware>) {
  const middleware = alchemyGasManagerMiddleware(...args);
  const paymasterAndData: ClientMiddlewareFn = async (uo, context) =>
    Object.assign(await middleware.paymasterAndData({ ...uo, signature: SPONSOR_SIGNATURE }, context), {
      signature: uo.signature,
    });
  return { ...middleware, paymasterAndData };
}

function noRetry(provider: Parameters<typeof custom>[0]) {
  return custom(provider, { retryCount: 0 });
}

function dummySignature() {
  if (Platform.OS === "android") return placeholderSignature(LONGEST_ORIGIN, ',"androidPackageName":"app.exactly"');
  return placeholderSignature(
    Platform.OS === "web" && typeof window !== "undefined" ? window.location.origin : `https://${domain}`,
    Platform.OS === "ios" ? "" : ',"crossOrigin":false',
  );
}

async function gasEstimator<
  TAccount extends SmartContractAccount,
  C extends MiddlewareClient,
  TEntryPointVersion extends GetEntryPointFromAccount<TAccount> = GetEntryPointFromAccount<TAccount>,
>(
  userOp: Deferrable<UserOperationStruct<TEntryPointVersion>>,
  context: ClientMiddlewareArgs<TAccount, C, undefined | UserOperationContext, TEntryPointVersion>,
): Promise<Deferrable<UserOperationStruct<TEntryPointVersion>>> {
  const result = await defaultGasEstimator(context.client)(userOp, {
    ...context,
    feeOptions: { callGasLimit: { multiplier: 1.2 }, ...context.feeOptions },
  });
  if (isSiwe()) return result;
  const limit = BigInt((await result.verificationGasLimit) ?? 0);
  if (!limit) throw new Error("missing verification gas limit");
  result.verificationGasLimit = limit + 10_000n;
  return result;
}

function planKey(targetChain: Chain, calls: readonly Call[], spend?: Spend) {
  return hashFn([
    targetChain.id,
    calls.map(({ to, data = "0x", value }) => [to.toLowerCase(), data, BigInt(value ?? 0)]),
    spend,
  ]);
}

function smartAccountChain(chainId: number) {
  const targetChain = alchemyChains.get(chainId);
  if (!targetChain?.smartAccount) throw new Error(`unsupported chain ${chainId}`);
  return targetChain;
}

function sponsorPolicy(targetChain: Chain) {
  return targetChain.testnet ? "dc767b7d-9ce8-4512-ba67-ebe2cf7a1577" : "cb9db554-658f-46eb-ae73-8bff8ed2556b";
}

export async function isContractOwner(chainId: number) {
  const code = await ownerCode(chainId).catch(() => undefined);
  return !!code && !code.startsWith(DELEGATION_PREFIX);
}

async function ownerCode(chainId: number, staleTime?: number) {
  const { address } = getConnection(ownerConfig);
  if (!address) return;
  return queryClient.fetchQuery({
    ...getBytecodeQueryOptions(ownerConfig, { address, chainId }),
    ...(staleTime && { staleTime }),
  });
}

function isSiwe() {
  return queryClient.getQueryData<AuthMethod>(["method"]) === "siwe";
}

const DELEGATION_PREFIX = "0xef0100";
const DUMMY_SIGNATURE = dummySignature();

export async function sign(
  config: Config,
  chainId: number,
  request: { data: TypedDataDefinition; type: "0x01" } | { data: { message: Hex }; type: "0x45" },
) {
  const client = await getConnectorClient(config);
  return client.request<{ ReturnType: Hex }>({
    method: "wallet_sign",
    params: [{ address: client.account.address, chainId: numberToHex(chainId), request }],
  });
}

export async function prepareCalls(config: Config, chainId: number, calls: readonly Call[], nonceKey: Hex) {
  const client = await getConnectorClient(config);
  return client
    .request<{ ReturnType: { data: UserOperationStruct } }>({
      method: "wallet_prepareCalls",
      params: [
        {
          calls: calls.map((call) => ({
            ...call,
            value: call.value === undefined ? undefined : numberToHex(call.value),
          })),
          chainId: numberToHex(chainId),
          capabilities: { nonceKey },
        },
      ],
    })
    .then(({ data }) => data);
}

function submitted(hash: Hex, chainId: number, signed: UserOperationStruct) {
  const validUntil = validity(signed);
  return {
    id: concat([hash, numberToHex(chainId, { size: 32 }), UO_MAGIC_ID]),
    ...(validUntil !== undefined && { capabilities: { validUntil } }),
  };
}

function validity(operation: UserOperationStruct) {
  const sponsorship =
    "paymasterAndData" in operation && isHex(operation.paymasterAndData) ? operation.paymasterAndData : "0x";
  return size(sponsorship) >= 32
    ? Math.max(hexToNumber(sliceHex(sponsorship, 20, 26)), hexToNumber(sliceHex(sponsorship, 26, 32)))
    : undefined;
}

export function isSponsored(operation: UserOperationStruct, chainId = chain.id) {
  const sponsorship =
    "paymasterAndData" in operation && isHex(operation.paymasterAndData) ? operation.paymasterAndData : "0x";
  return (
    size(sponsorship) >= 32 &&
    (chain.id === anvil.id ||
      isAddressEqual(
        sliceHex(sponsorship, 0, 20),
        getAlchemyPaymasterAddress(chainId === chain.id ? chain : smartAccountChain(chainId), "0.6.0"),
      ))
  );
}

export function isUsable(operation: UserOperationStruct, baseFeePerGas: bigint | null, at = Date.now()) {
  const sponsorship =
    "paymasterAndData" in operation && isHex(operation.paymasterAndData) ? operation.paymasterAndData : "0x";
  const expiry =
    size(sponsorship) < 32
      ? undefined
      : Math.max(hexToNumber(sliceHex(sponsorship, 20, 26)), hexToNumber(sliceHex(sponsorship, 26, 32))) || undefined;
  return (
    (expiry === undefined || expiry * 1000 >= at + 30_000) &&
    operation.maxFeePerGas !== undefined &&
    operation.maxPriorityFeePerGas !== undefined &&
    (baseFeePerGas === null ||
      BigInt(operation.maxFeePerGas) >= (baseFeePerGas * 6n) / 5n + BigInt(operation.maxPriorityFeePerGas))
  );
}

export const baseFeeOptions = queryOptions({
  queryKey: ["fee", "base", chain.id],
  queryFn: async () => {
    const { baseFeePerGas } = await publicClient.getFeeHistory({
      blockCount: 1,
      blockTag: "latest",
      rewardPercentiles: [],
    });
    return baseFeePerGas.at(-1) ?? null;
  },
  staleTime: 10_000,
  meta: { reportOnce: true },
});

function isPrepared(value: unknown, sender: Address, nonce: bigint, callData: Hex): value is UserOperationStruct {
  if (typeof value !== "object" || value === null) return false;
  if (!("sender" in value) || !("nonce" in value) || !("callData" in value)) return false;
  const { sender: from, nonce: sequence, callData: data } = value;
  return (
    typeof from === "string" &&
    from.toLowerCase() === sender.toLowerCase() &&
    (typeof sequence === "bigint" || isHex(sequence)) &&
    BigInt(sequence) === nonce &&
    data === callData
  );
}

export async function estimateCalls(config: Config, chainId: number, calls: readonly Call[], spend?: Spend) {
  const client = await getConnectorClient(config);
  return client.request<{
    ReturnType: { cost: bigint; owner?: boolean; shortfall?: { amount: bigint; native: boolean; token: Token } };
  }>({
    method: "wallet_prepareCalls",
    params: [
      {
        calls: calls.map((call) => ({
          ...call,
          value: call.value === undefined ? undefined : numberToHex(call.value),
        })),
        chainId: numberToHex(chainId),
        ...(spend && { capabilities: { spend } }),
      },
    ],
  });
}

function delegable(error: unknown): error is BaseError {
  return (
    error instanceof BaseError &&
    !!error.walk((cause) => cause instanceof RpcRequestError && [-32_502, -32_507].includes(cause.code))
  );
}

function rejected(error: unknown) {
  return error instanceof BaseError && !!error.walk((cause) => cause instanceof RpcRequestError);
}

export function unconfirmed(error: unknown) {
  if (classifyError(error).authKnown || !(error instanceof BaseError)) return false;
  return !!error.walk((cause) =>
    cause instanceof HttpRequestError
      ? sending.test(cause.message) && (!cause.status || cause.status === 408 || cause.status >= 500)
      : cause instanceof TimeoutError
        ? sending.test(cause.message)
        : isSiwe() &&
          !rejected(error) &&
          !refused(error) &&
          (cause instanceof UnknownRpcError || cause instanceof InternalRpcError),
  );
}

const sending = /eth_send(?:RawTransaction|Transaction|UserOperation)/;

function refused(error: BaseError) {
  return [
    FeeCapTooHighError,
    FeeCapTooLowError,
    InsufficientFundsError,
    IntrinsicGasTooHighError,
    IntrinsicGasTooLowError,
    NonceMaxValueError,
    NonceTooHighError,
    TipAboveFeeCapError,
    TransactionTypeNotSupportedError,
  ].some(({ nodeMessage }) => nodeMessage.test(error.message.toLowerCase()));
}

function denied(error: unknown) {
  const { authKnown, network } = classifyError(error);
  return !authKnown && network === undefined;
}

type Remote = {
  account: SmartContractAccount;
  alchemyTransport: ReturnType<typeof alchemy>;
  readClient: SmartAccountClient<Transport, Chain, SmartContractAccount>;
  rpc: ReturnType<typeof createAlchemyPublicRpcClient>;
  transport: Transport;
};

type Payer = {
  approvals?: { data: Hex; target: Address }[];
  policyId?: string[];
  token?: { address: Address; maxTokenAmount: bigint };
};

export async function callsStatus(config: Config, id: string, chainId?: number) {
  const { status } = await callsResult(config, id, chainId);
  return status;
}

export async function callsResult(config: Config, id: string, chainId?: number) {
  const bundle =
    isHex(id) && chainId !== undefined ? concat([id, numberToHex(chainId, { size: 32 }), TX_MAGIC_ID]) : id;
  const sent = isHex(bundle) && bundle.endsWith(TX_MAGIC_ID.slice(2)) ? sliceHex(bundle, 0, -64) : undefined;
  try {
    if (isHex(bundle) && sent) {
      let reason: string | undefined;
      const receipt = await waitForTransactionReceipt(config, {
        hash: sent,
        chainId: hexToNumber(trim(sliceHex(bundle, -64, -32))),
        onReplaced: (replacement) => (reason = replacement.reason),
      });
      if (receipt.status === "reverted" || reason === "cancelled" || reason === "replaced") {
        return { status: "failure" as const, hash: undefined };
      }
      return { status: "success" as const, hash: receipt.transactionHash };
    }
    const { status, receipts } = await waitForCalls(config, bundle);
    return { status, hash: receipts?.at(-1)?.transactionHash };
  } catch (error) {
    reportError(error, { level: "warning" });
    return { status: "unknown" as const, hash: undefined };
  }
}

const unsupported = new Map<string, BaseError>();

type OwnerCalls = SendCallsParameters<
  typeof ownerConfig,
  (typeof ownerConfig)["chains"][number]["id"],
  readonly { data?: Hex; dataSuffix?: Hex; to: Address; value?: bigint }[]
>;

export async function sendOwnerCalls(parameters: OwnerCalls & { experimental_fallback: true }): Promise<{ id: string }>;
export async function sendOwnerCalls(parameters: OwnerCalls): Promise<undefined | { id: string }>;
export async function sendOwnerCalls({ chainId = chain.id, experimental_fallback, ...parameters }: OwnerCalls) {
  const { chainId: current, connector } = getConnection(ownerConfig);
  if (connector?.id === "walletConnect" && !experimental_fallback) return;
  if (current !== chainId) await switchChain(ownerConfig, { chainId });
  const key = `${connector?.uid}:${chainId}`;
  if (connector?.id === "walletConnect")
    unsupported.set(key, new MethodNotFoundRpcError(new Error("wallet_sendCalls")));
  try {
    const remembered = unsupported.get(key);
    if (remembered) throw remembered;
    return await sendCalls(ownerConfig, { ...parameters, chainId });
  } catch (error) {
    if (
      !(error instanceof BaseError) ||
      error.walk((cause) => cause instanceof UnknownRpcError) ||
      !(await viemSendCalls(
        createClient({
          chain,
          transport: custom({
            request: (args: { method: string }) =>
              args.method === "wallet_sendCalls"
                ? Promise.reject(
                    error.walk(
                      (cause) =>
                        cause instanceof UnsupportedProviderMethodError || cause instanceof UnsupportedChainIdError,
                    )
                      ? new MethodNotSupportedRpcError(error)
                      : error.walk(),
                  )
                : Promise.resolve(numberToHex(chain.id)),
          }),
        }),
        {
          account: zeroAddress,
          calls: parameters.calls.map(() => ({ to: zeroAddress })),
          capabilities: parameters.capabilities,
          forceAtomic: parameters.forceAtomic && !error.walk((cause) => cause instanceof UnsupportedChainIdError),
          experimental_fallback: true,
          experimental_fallbackDelay: 0,
        },
      ).then(
        () => true,
        () => false,
      ))
    ) {
      throw error;
    }
    if (!unsupported.has(key)) reportError(error, { level: "warning", extra: { cause: error.cause } });
    if (
      error.walk(
        (cause) =>
          cause instanceof MethodNotFoundRpcError ||
          cause instanceof MethodNotSupportedRpcError ||
          cause instanceof UnsupportedProviderMethodError,
      ) ||
      (!unsupported.has(key) &&
        error.walk((cause) => cause instanceof UnsupportedChainIdError) &&
        (await connector?.getChainId().catch(() => undefined)) === chainId)
    ) {
      unsupported.set(key, error);
    }
  }
  if (!experimental_fallback) return;
  let hash: Hex | undefined;
  for (const { data, dataSuffix: suffix, to, value } of parameters.calls) {
    if (hash && (await callsStatus(ownerConfig, hash, chainId)) !== "success") throw new Error("transaction failed");
    const client = await getConnectorClient(ownerConfig, { account: parameters.account, chainId });
    hash = await signTransaction(client, { to, value, data: suffix ? concat([data ?? "0x", suffix]) : data }).then(
      (signed) => {
        let serializedTransaction = signed;
        try {
          const { r, s, v, ...transaction } = parseTransaction(signed); // eslint-disable-line @typescript-eslint/no-deprecated -- legacy transactions sign with v
          if (r && s && v !== undefined) serializedTransaction = serializeTransaction(transaction, { r, s, v });
        } catch {} // eslint-disable-line no-empty -- chain specific transaction types go out as the wallet signed them
        return sendRawTransaction(client, { serializedTransaction }).catch(async (error: unknown) => {
          if (classifyError(error).walletRejected) throw error;
          if (
            error instanceof BaseError &&
            (error.walk(
              (cause) =>
                cause instanceof MethodNotFoundRpcError ||
                cause instanceof MethodNotSupportedRpcError ||
                cause instanceof UnsupportedProviderMethodError,
            ) ||
              refused(error))
          ) {
            throw error;
          }
          const sent = keccak256(serializedTransaction);
          const node = getPublicClient(ownerConfig, { chainId });
          if (
            !node ||
            (!(
              (!(error instanceof BaseError) ||
                !!error.walk(
                  (cause) =>
                    cause instanceof HttpRequestError ||
                    cause instanceof TimeoutError ||
                    cause instanceof UnknownRpcError ||
                    cause instanceof InternalRpcError,
                )) &&
              (await sendRawTransaction(node, { serializedTransaction }).then(
                () => true,
                () => false,
              ))
            ) &&
              !(await withRetry(
                async () => {
                  const [wallet, known] = await Promise.allSettled([
                    withTimeout(() => viemGetTransaction(client, { hash: sent }), { timeout: 5000 }),
                    withTimeout(() => viemGetTransaction(node, { hash: sent }), { timeout: 5000 }),
                  ]);
                  if (wallet.status === "rejected" && known.status === "rejected") throw known.reason;
                },
                { retryCount: 4, delay: ({ count }) => 1000 * 2 ** count },
              ).then(
                () => true,
                () => false,
              )))
          ) {
            throw error;
          }
          return sent;
        });
      },
      (error: unknown) => {
        if (classifyError(error).walletRejected) throw error;
        return sendTransaction(ownerConfig, {
          account: parameters.account,
          chainId,
          to,
          data,
          dataSuffix: suffix,
          value,
        });
      },
    );
  }
  if (!hash) throw new Error("no calls");
  return { id: concat([hash, numberToHex(chainId, { size: 32 }), TX_MAGIC_ID]) };
}
