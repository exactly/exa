import { vValidator } from "@hono/valibot-validator";
import { SENTRY_OP } from "@sentry/conventions/attributes";
import { SPAN_STATUS_ERROR, SPAN_STATUS_OK } from "@sentry/core";
import {
  captureException,
  continueTrace,
  getActiveSpan,
  getRootSpan,
  getTraceData,
  logger,
  setContext,
  startSpan,
  withScope,
} from "@sentry/node";
import { deserialize, serialize } from "@wagmi/core";
import { Mutex } from "async-mutex";
import createDebug from "debug";
import { and, asc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { createHash } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { v5 } from "uuid";
import * as v from "valibot";
import {
  BaseError,
  CallExecutionError,
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  decodeEventLog,
  encodeErrorResult,
  ExecutionRevertedError,
  formatUnits,
  getAbiItem,
  getAddress,
  InternalRpcError,
  isAddressEqual,
  parseEventLogs,
  parseUnits,
  toEventSelector,
  TransactionReceiptNotFoundError,
  withRetry,
  zeroAddress,
  type LocalAccount,
  type PublicClient,
} from "viem";
import { entryPoint06Abi, entryPoint06Address } from "viem/account-abstraction";
import { optimism, optimismSepolia } from "viem/chains";

import chain, {
  auditorAbi,
  chains,
  exaAccountFactoryAbi,
  exaPluginAbi,
  exaPreviewerAbi,
  exaPreviewerAddress,
  factories,
  marketAbi,
  marketUSDCAddress,
  proposalManagerAbi,
  upgradeableModularAccountAbi,
} from "@exactly/common/generated/chain";
import ProposalType, { decodeWithdraw } from "@exactly/common/ProposalType";
import revertReason from "@exactly/common/revertReason";
import shortenHex from "@exactly/common/shortenHex";
import { Address, Hash, Hex } from "@exactly/common/validation";

import * as indexer from "../database/indexer";
import { credentials, transactions } from "../database/schema";
import t, { f } from "../i18n";
import { blockName, headerValidator } from "../utils/alchemy";
import ensClient from "../utils/ensClient";
import { emit } from "../utils/events";
import { refresh } from "../utils/liquidity";
import listen from "../utils/listen";
import { inPayTrace, linked } from "../utils/payTrace";
import publicClient, { alchemyClient } from "../utils/publicClient";
import {
  decodeNonceKey,
  entityOf,
  extend,
  offrampAmount,
  offrampExpiry,
  offrampOrder,
  offrampPrice,
  pay,
  refundCurrencies,
  refundCurrency,
  UnexpectedResponse,
} from "../utils/ramps/manteca";
import revertFingerprint from "../utils/revertFingerprint";
import validatorHook from "../utils/validatorHook";
import createWallet from "../utils/wallet";
import { checkDelay, describe, getPayment, summarize } from "../workers/pay/job";

import type * as schema from "../database/schema";
import type createAlchemy from "../utils/alchemy";
import type createOnesignal from "../utils/onesignal";
import type createPersona from "../utils/persona";
import type createManteca from "../utils/ramps/manteca";
import type createSegment from "../utils/segment";
import type createPay from "../workers/pay/queue";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { BlankEnv } from "hono/types";
import type { Redis } from "ioredis";
import type { Pool } from "pg";

const debug = createDebug("exa:block");
Object.assign(debug, { inspectOpts: { depth: undefined } });

export default function hook({
  alchemy,
  blockKey,
  database,
  executor,
  manteca,
  onesignal,
  persona,
  checks,
  redis,
  segment,
  source = "alchemy",
  views,
}: {
  alchemy: ReturnType<typeof createAlchemy>;
  blockKey?: string;
  checks: ReturnType<typeof createPay>;
  database: NodePgDatabase<typeof schema> & { $client: Pool };
  executor: LocalAccount;
  manteca: ReturnType<typeof createManteca>;
  onesignal: ReturnType<typeof createOnesignal>;
  persona: ReturnType<typeof createPersona>;
  redis: Redis;
  segment: ReturnType<typeof createSegment>;
  source?: "alchemy" | "indexer";
  views: NodePgDatabase<typeof schema> & { $client: Pool };
}) {
  const wallet = createWallet(executor);
  const signingKeys = new Set(blockKey && [blockKey]);
  const targets = new Map(
    [...chains.values()].flatMap((network) => {
      if (!network.smartAccount) return [];
      const home = network.id === chain.id;
      return [
        [
          network.id,
          {
            alchemyNetwork: network.alchemyNetwork,
            client: home ? publicClient : alchemyClient(network),
            exaPreviewer: network.exaPreviewer,
            factories: network.factories,
            keys: home ? signingKeys : new Set<string>(),
            wallet: home ? wallet : createWallet(executor, network),
          },
        ] as const,
      ];
    }),
  );
  const heads = new Map<number, Promise<{ head: bigint; now: number }>>();
  function readHead(chainId: number) {
    const pending = heads.get(chainId);
    if (pending) return pending;
    const head = (targets.get(chainId)?.client ?? publicClient)
      .getBlock()
      .then(({ timestamp }) => ({ head: timestamp, now: Date.now() }))
      .finally(() => heads.delete(chainId));
    heads.set(chainId, head);
    return head;
  }
  const waiters = new Map<number, { release: (head: bigint) => void; unlock: bigint }[]>();
  function wake(chainId: number, head: bigint) {
    const waiting = waiters.get(chainId) ?? [];
    waiters.set(
      chainId,
      waiting.filter(({ unlock }) => unlock > head),
    );
    for (const { release: ready } of waiting
      .filter(({ unlock }) => unlock <= head)
      .toSorted((a, b) => (a.unlock < b.unlock ? -1 : a.unlock > b.unlock ? 1 : 0)))
      ready(head);
  }
  const mutexes = new Map<string, Mutex>();
  function createMutex(key: string) {
    const mutex = new Mutex();
    mutexes.set(key, mutex);
    return mutex;
  }

  const initialized = new Set<string>();
  const foreign = new Map<string, number>();
  let discovered: Promise<Set<Address>> | undefined;
  function legacyPlugins() {
    discovered ??= discoverPlugins().catch((error: unknown) => {
      discovered = undefined;
      throw error;
    });
    return discovered;
  }
  const previewers: Record<number, Promise<Hex> | undefined> = {};

  const listener = source === "indexer" ? listen(views.$client, sync) : undefined;
  const watched = [...targets].filter(([chainId]) => source === "alchemy" || chainId === chain.id);
  if (!blockKey) debug("missing alchemy block key");
  const home = initializeAlchemy(alchemy, signingKeys, chain.id, chain.alchemyNetwork);
  const ready = Promise.all([
    redis
      .zrange("withdraw", 0, Infinity, "BYSCORE")
      .then((messages) => {
        for (const message of messages) scheduleWithdraw(message);
      })
      .catch((error: unknown) => captureException(error)),
    redis
      .zrange("proposals", 0, Infinity, "BYSCORE")
      .then((messages) => {
        for (const message of messages) scheduleMessage(message);
      })
      .catch((error: unknown) => captureException(error)),
    home,
    ...watched
      .filter(([chainId]) => chainId !== chain.id)
      .map(([chainId, { alchemyNetwork, keys }]) =>
        home
          .then(
            (url) => initializeAlchemy(alchemy, keys, chainId, alchemyNetwork, `${url}/${chainId}`),
            () => undefined,
          )
          .catch((error: unknown) => captureException(error, { level: "error" })),
      ),
    listener?.ready,
  ]);
  const payload = vValidator(
    "json",
    Payload,
    validatorHook({
      code: "bad alchemy",
      status: 200,
      filter: ({ event }) => event.data.block.logs.length > 0,
      debug,
    }),
  );
  const routes = watched
    .filter(([chainId]) => chainId !== chain.id)
    .map(
      ([chainId, { client, exaPreviewer, factories: networkFactories, keys }]) =>
        [chainId, client, exaPreviewer, networkFactories, headerValidator(keys)] as const,
    );
  const app = new Hono().post(
    "/",
    headerValidator(signingKeys),
    payload,
    receive(chain.id, publicClient, exaPreviewerAddress, factories),
  );
  for (const [chainId, client, exaPreviewer, networkFactories, validator] of routes)
    app.post(`/${chainId}`, validator, payload, receive(chainId, client, exaPreviewer, networkFactories));

  function receive(
    chainId: number,
    client: PublicClient,
    exaPreviewer: `0x${string}`,
    networkFactories: typeof factories,
  ) {
    return async (c: Context<BlankEnv, string, { out: { json: v.InferOutput<typeof Payload> } }>) => {
      getActiveSpan()?.setAttribute(SENTRY_OP, "alchemy.block");
      const { number, timestamp, logs } = c.req.valid("json").event.data.block;

      const outflows = logs
        .filter(
          ({ topics, account }) => topics[0] === withdrawTopic && isAddressEqual(account.address, marketUSDCAddress),
        )
        .map(({ topics, data, transaction }) => ({
          transaction,
          ...decodeEventLog({ abi: marketAbi, eventName: "Withdraw", topics, data }),
        }));
      function settle() {
        return (outflows.length > 0 ? manteca.getSettlements() : Promise.resolve({})).then(
          (settlements: Record<string, [Address, ...Address[]]>) => ({
            failure: undefined,
            settlements,
            settled: outflows.filter(({ args }) =>
              Object.values(settlements)
                .flat()
                .some((settlement) => isAddressEqual(settlement, args.receiver)),
            ),
          }),
          (error: unknown) => ({ failure: error, settlements: undefined, settled: outflows }),
        );
      }
      const payments = logs.every(({ topics }) => topics[0] === withdrawTopic) ? await settle() : undefined;
      if (payments?.settled.length === 0) return c.json({}, 200);
      setContext("alchemy", await c.req.json());

      const height = number === undefined ? undefined : BigInt(number);
      const proposalsBySignature = logs.reduce((accumulator, event) => {
        const signature = event.topics[0];
        if (!accumulator.has(signature)) {
          accumulator.set(signature, []);
        }
        accumulator.get(signature)?.push(event);
        return accumulator;
      }, new Map<string, typeof logs>());
      if (proposalsBySignature.size === 0 && outflows.length === 0) return c.json({}, 200);

      // TODO use .filter((event) => event.eventName === "Proposed") after migration
      const proposed =
        proposalsBySignature
          .get("0x4cf7794d9c19185f7d95767c53e511e2e67ae50f68ece9c9079c6ae83403a3e7")
          ?.flatMap(({ topics, data, account: { address } }) => {
            try {
              return [{ ...decodeEventLog({ topics, data, abi: [...exaPluginAbi, ...proposalManagerAbi] }), address }];
            } catch (error) {
              if (!(error instanceof BaseError)) throw error;
              debug("ignored malformed proposal from %s", address);
              return [];
            }
          })
          .map((event) => {
            const p = v.safeParse(Proposal, { ...event.args, chainId, timestamp, manager: event.address });
            if (p.success) return p.output;
            captureException(new v.ValiError(p.issues), { level: "error" });
            return null;
          })
          .filter((x) => x !== null)
          .reduce((accumulator, event) => {
            const account = event.account;
            if (!accumulator.has(account)) {
              accumulator.set(account, []);
            }
            accumulator.get(account)?.push(event);
            return accumulator;
          }, new Map<Address, v.InferOutput<typeof Proposal>[]>()) ??
        new Map<Address, v.InferOutput<typeof Proposal>[]>();

      const legacyWithdraws =
        chainId === chain.id
          ? (proposalsBySignature
              .get("0x0c652a21d96e4efed065c3ef5961e4be681be99b95dd55126669ae9be95767e0")
              ?.flatMap(({ topics, data, account: { address: emitter } }) => {
                try {
                  return [{ emitter, event: decodeEventLog({ topics, data, abi: legacyExaPluginAbi }) }];
                } catch (error) {
                  if (!(error instanceof BaseError)) throw error;
                  debug("ignored malformed withdraw from %s", emitter);
                  return [];
                }
              }) ?? [])
          : [];

      const nonces = (proposalsBySignature.get(proposalNonceSetTopic) ?? []).flatMap(
        ({ topics, data, account: { address } }) => {
          try {
            const { args } = decodeEventLog({ abi: proposalManagerAbi, eventName: "ProposalNonceSet", topics, data });
            return [{ account: v.parse(Address, args.account), emitter: v.parse(Address, address) }];
          } catch (error) {
            if (!(error instanceof BaseError)) throw error;
            debug("ignored malformed nonce from %s", address);
            return [];
          }
        },
      );
      const accounts = [...new Set([...proposed.keys(), ...legacyWithdraws.map(({ event }) => event.args.account)])];
      const [credentialed] = await Promise.all([
        accounts.length > 0 || nonces.length > 0
          ? database.query.credentials
              .findMany({
                columns: { account: true },
                where: inArray(credentials.account, [...accounts, ...nonces.map(({ account }) => account)]),
              })
              .then((rows) => new Set(rows.map(({ account }) => account)))
          : new Set<string>(),
        accounts.length > 0 && height !== undefined
          ? client.getBlockNumber({ cacheTime: 0 }).then((head) => {
              if (head < height) throw new Error("rpc behind block");
            })
          : undefined,
      ]);
      const now = Date.now();
      for (const [key, expiry] of foreign) if (expiry <= now) foreign.delete(key);
      const uncached = accounts.filter(
        (account) =>
          !credentialed.has(account) &&
          !initialized.has(`${chainId}:${account}`) &&
          !foreign.has(`${chainId}:${account}`),
      );
      const lookups = await initializedAccounts(client, uncached, height, networkFactories);
      for (const lookup of lookups) {
        if (lookup.status === "rejected") continue;
        for (const account of lookup.value.batch) {
          if (lookup.value.found.has(account)) initialized.add(`${chainId}:${account}`);
          else foreign.set(`${chainId}:${account}`, now + FOREIGN_TTL);
        }
      }
      const failed = lookups.find((lookup) => lookup.status === "rejected");
      if (failed) throw failed.reason;
      const known = new Set(
        accounts.filter((account) => credentialed.has(account) || initialized.has(`${chainId}:${account}`)),
      );
      const unknown = accounts.filter((account) => !known.has(account));
      if (unknown.length > 0) getActiveSpan()?.setAttribute("exa.unknown", unknown);
      const proposalsByAccount = new Map(proposed.entries().filter(([account]) => known.has(account)));
      const trusted = legacyWithdraws.length > 0 ? await legacyPlugins() : new Set<Address>();
      const untrusted = new Set<Address>();
      const oldWithdraws = legacyWithdraws.filter(({ emitter, event }) => {
        if (!known.has(event.args.account)) return false;
        if (trusted.has(emitter)) return true;
        untrusted.add(emitter);
        return false;
      });
      if (untrusted.size > 0) getActiveSpan()?.setAttribute("exa.untrusted", [...untrusted]);

      const [proposalManagers, plugins] = await Promise.all([
        Promise.all(
          [
            ...new Set([
              ...proposalsByAccount.keys(),
              ...nonces.filter(({ account }) => credentialed.has(account)).map(({ account }) => account),
            ]),
          ].map(
            async (account) =>
              [
                account,
                await client
                  .readContract({
                    address: exaPreviewer,
                    functionName: "proposalManager",
                    abi: exaPreviewerAbi,
                    args: [account],
                    ...(height === undefined
                      ? {}
                      : {
                          blockNumber: height,
                          stateOverride: [
                            {
                              address: exaPreviewer,
                              code: await (previewers[chainId] ??= client
                                .getCode({ address: exaPreviewer })
                                .then((code) => {
                                  if (!code) throw new Error("missing previewer code");
                                  return code;
                                })
                                .catch((error: unknown) => {
                                  previewers[chainId] = undefined;
                                  throw error;
                                })),
                            },
                          ],
                        }),
                  })
                  .catch((error: unknown) => {
                    if (reverted(error)) return zeroAddress;
                    throw error;
                  }),
              ] as const,
          ),
        ).then((entries) => new Map(entries)),
        Promise.all(
          [...new Set(oldWithdraws.map(({ event }) => event.args.account))].map(
            async (account) =>
              [
                account,
                await client
                  .readContract({
                    address: account,
                    abi: upgradeableModularAccountAbi,
                    functionName: "getInstalledPlugins",
                  })
                  .catch((error: unknown) => {
                    if (reverted(error)) return [];
                    throw error;
                  }),
              ] as const,
          ),
        ).then((entries) => new Map<string, readonly string[]>(entries)),
      ]);

      for (const { account, emitter } of nonces) {
        if (proposalManagers.get(account) === emitter)
          emit(redis, account, "proposal", { block: chainId === chain.id ? number : undefined });
        else debug("ignored nonce of %s from %s", account, emitter);
      }
      const failures: unknown[] = [];
      const published: Promise<unknown>[] = [];
      await Promise.all([
        ...proposalsByAccount.entries().map(async ([account, ps]) => {
          const manager = proposalManagers.get(account);
          for (const proposal of ps.toSorted((a, b) => Number(a.nonce - b.nonce))) {
            if (manager !== proposal.manager) {
              debug("ignored proposal %s of %s from %s", proposal.nonce, proposal.account, proposal.manager);
              continue;
            }
            await scheduleProposal(proposal, chainId === chain.id ? number : undefined);
          }
        }),
        ...oldWithdraws
          .filter(({ emitter, event }) => {
            if (plugins.get(event.args.account)?.includes(emitter)) return true;
            debug("ignored withdraw of %s from %s", event.args.account, emitter);
            return false;
          })
          .map(async ({ event }) => {
            const withdraw = v.parse(Withdraw, { ...event.args, timestamp });
            return startSpan(
              {
                name: "schedule withdraw",
                op: "queue.publish",
                attributes: {
                  account: withdraw.account,
                  market: withdraw.market,
                  receiver: withdraw.receiver,
                  amount: String(withdraw.amount),
                  unlock: Number(withdraw.unlock),
                  "messaging.system": "redis",
                  "messaging.operation.type": "send",
                  "messaging.destination.name": "withdraw",
                  "messaging.message.id": withdraw.id,
                },
              },
              async () => {
                const { "sentry-trace": sentryTrace, baggage: sentryBaggage } = getTraceData();
                withdraw.sentryTrace = sentryTrace;
                withdraw.sentryBaggage = sentryBaggage;
                const message = serialize(withdraw);
                getActiveSpan()?.setAttribute("messaging.message.body.size", Buffer.byteLength(message));
                const added = await redis.zadd("withdraw", Number(event.args.unlock), message);
                if (added) scheduleWithdraw(message);
                return added;
              },
            );
          }),
        Promise.resolve(payments ?? settle()).then(({ failure, settlements, settled }) =>
          Promise.all(
            new Set(settled.map(({ transaction }) => transaction?.hash)).values().map(async (hash) => {
              const payers = new Set<string>();
              if (hash) {
                const receipt = await withRetry(async () => await publicClient.getTransactionReceipt({ hash }), {
                  delay: ({ count }) => 200 * 2 ** count,
                  retryCount: 5,
                  shouldRetry: ({ error }) => error instanceof TransactionReceiptNotFoundError,
                });
                const operations = parseEventLogs({
                  abi: entryPoint06Abi,
                  eventName: "UserOperationEvent",
                  logs: receipt.logs,
                }).filter(({ address }) => isAddressEqual(address, entryPoint06Address));
                for (const [index, { args, logIndex }] of operations.entries()) {
                  if (!settled.some((p) => p.transaction?.hash === hash && isAddressEqual(p.args.owner, args.sender))) {
                    continue;
                  }
                  const sender = v.parse(Address, args.sender);
                  const credential = await database.query.credentials.findFirst({
                    where: eq(credentials.account, sender),
                    columns: { id: true, source: true },
                  });
                  if (!credential) continue;
                  payers.add(args.sender);
                  const start = operations[index - 1]?.logIndex ?? -1;
                  const events = receipt.logs.filter((log) => log.logIndex > start && log.logIndex < logIndex);
                  const code = decodeNonceKey(args.nonce);
                  if (code && failure && !failures.includes(failure)) {
                    failures.push(failure);
                    captureException(failure, { level: "error" });
                  }
                  const outgoing = parseEventLogs({ abi: marketAbi, eventName: "Withdraw", logs: events }).filter(
                    ({ address, args: { owner } }) =>
                      isAddressEqual(address, marketUSDCAddress) && isAddressEqual(owner, sender),
                  );
                  const sent = outgoing.map(({ args: { receiver, assets } }) => ({
                    receiver: v.parse(Address, receiver),
                    assets: String(assets),
                  }));
                  if (!(args.success && code) && !settlements) continue;
                  const active = getActiveSpan();
                  const request = active && getRootSpan(active);
                  await inPayTrace(code, () =>
                    startSpan(
                      {
                        name: "pay execute",
                        op: "pay.execute",
                        attributes: {
                          "pay.code": code,
                          "pay.userOpHash": args.userOpHash,
                          "pay.hash": hash,
                          "pay.block": Number(number),
                          "pay.latency": Date.now() - timestamp * 1000,
                          "pay.paid": String(
                            sent
                              .filter(
                                ({ receiver }) => settlements && Object.values(settlements).flat().includes(receiver),
                              )
                              .reduce((total, { assets }) => total + BigInt(assets), 0n),
                          ),
                        },
                        links: linked(request, "request"),
                      },
                      async (span) => {
                        request?.addLink({ context: span.spanContext(), attributes: { "sentry.link.type": "pay" } });
                        let queued = false;
                        let lock: PromiseSettledResult<Awaited<ReturnType<typeof manteca.getPaymentLock>>> | undefined;
                        let account:
                          | PromiseSettledResult<Awaited<ReturnType<typeof persona.getAccount<"basic">>> | undefined>
                          | undefined;
                        if (args.success && code) {
                          [lock, account] = await Promise.allSettled([
                            manteca.getPaymentLock(code),
                            settlements && persona.getAccount(credential.id, "basic"),
                          ]);
                        }
                        const currency = refundCurrency(
                          sent,
                          settlements,
                          lock?.status === "fulfilled"
                            ? lock.value
                              ? summarize(lock.value)?.currency
                              : await checks.getJob(args.userOpHash).then((job) => job?.data.payment?.currency)
                            : undefined,
                        );
                        const refundable: readonly Address[] =
                          (currency ? settlements?.[entityOf(currency)] : undefined) ?? [];
                        const unresolved =
                          lock?.status === "rejected" &&
                          !currency &&
                          refundCurrencies.some((paid) => refundCurrency(sent, settlements, paid));
                        span.setAttribute("pay.currency", currency);
                        if (args.success && code) {
                          queued = await checks
                            .enqueue(
                              {
                                account: sender,
                                ...(lock?.status === "fulfilled" && {
                                  expireAt: lock.value?.expireAt ?? null,
                                  lockedAt: lock.value?.creationTime,
                                  ...(lock.value && { payment: summarize(lock.value) }),
                                }),
                                ...(!unresolved &&
                                  refundCurrencies.some((asset) => settlements?.[entityOf(asset)]) && {
                                    amount: String(
                                      sent
                                        .filter(({ receiver }) => refundable.includes(receiver))
                                        .reduce((total, { assets }) => total + BigInt(assets), 0n),
                                    ),
                                  }),
                                ...(settlements && {
                                  withdraws: sent.filter(({ receiver }) =>
                                    Object.values(settlements).flat().includes(receiver),
                                  ),
                                }),
                                code,
                                timestamp,
                              },
                              args.userOpHash,
                              Math.max(0, (timestamp + checkDelay) * 1000 - Date.now()),
                            )
                            .then(
                              () => true,
                              (error: unknown) => {
                                failures.push(error);
                                captureException(error, {
                                  tags: { userOpHash: args.userOpHash },
                                  level: "error",
                                  contexts: { payment: { account: sender, userOpHash: args.userOpHash, code } },
                                });
                                return false;
                              },
                            );
                        }
                        let synthetic: Awaited<ReturnType<typeof manteca.getSynthetic>> | undefined;
                        function getSynthetic(id: string) {
                          return synthetic === undefined
                            ? manteca.getSynthetic(id).then((read) => (synthetic = read))
                            : Promise.resolve(synthetic);
                        }
                        function publish() {
                          return (
                            synthetic && synthetic.status !== "CANCELLED"
                              ? Promise.resolve({ id: synthetic.id, status: synthetic.status })
                              : code && lock?.status !== "rejected"
                                ? getPayment(
                                    {
                                      getPaymentLock: (lockCode) =>
                                        lock ? Promise.resolve(lock.value) : manteca.getPaymentLock(lockCode),
                                      getRefund: (id) => manteca.getRefund(id),
                                      getSynthetic,
                                    },
                                    (id) => checks.getJob(id),
                                    {
                                      timestamp: () => Promise.resolve(timestamp),
                                      code,
                                      payload: () =>
                                        database.query.transactions
                                          .findFirst({
                                            where: eq(transactions.id, args.userOpHash),
                                            columns: { payload: true },
                                          })
                                          .then((recorded) => recorded?.payload),
                                      success: args.success,
                                      userOpHash: args.userOpHash,
                                    },
                                  )
                                : Promise.resolve()
                          ).then(
                            (payment) => {
                              if (payment)
                                emit(redis, sender, "pay", { data: { userOpHash: args.userOpHash, ...payment } });
                            },
                            (error: unknown) => captureException(error, { level: "error" }),
                          );
                        }
                        if (!settlements) {
                          published.push(publish());
                          return;
                        }
                        const refund =
                          queued && (unresolved || sent.some(({ receiver }) => refundable.includes(receiver)));
                        span.setAttribute("pay.refund", refund ? "automatic" : "manual");
                        function report(error: unknown) {
                          failures.push(error);
                          captureException(error, {
                            tags: { userOpHash: args.userOpHash },
                            level: "error",
                            contexts: { payment: { account: args.sender, userOpHash: args.userOpHash, code } },
                          });
                        }
                        const withdrawn = outgoing.filter(({ args: { receiver } }) =>
                          Object.values(settlements)
                            .flat()
                            .some((settlement) => isAddressEqual(settlement, receiver)),
                        );
                        const included = withdrawn.map((withdraw) => ({
                          id: `${chain.id}:${receipt.blockNumber}:${receipt.transactionIndex}:${withdraw.logIndex}`,
                          assets: String(withdraw.args.assets),
                        }));
                        function write<T>(pending: PromiseLike<T>) {
                          return Promise.resolve(pending).catch((error: unknown) => {
                            if (refund) throw error;
                            report(error);
                          });
                        }
                        function record(body: object) {
                          return database
                            .update(transactions)
                            .set(extend(body))
                            .where(
                              and(
                                eq(transactions.id, args.userOpHash),
                                sql`NOT ${transactions.payload}->'bodies' @> ${JSON.stringify([body])}::jsonb`,
                              ),
                            );
                        }
                        const recorded = !!code && withdrawn.length > 0;
                        await Promise.resolve(
                          recorded &&
                            write(
                              database
                                .insert(transactions)
                                .values({
                                  id: args.userOpHash,
                                  credentialId: credential.id,
                                  hashes: [hash],
                                  payload: {
                                    type: "pay",
                                    bodies: [{ withdraws: included, createdAt: new Date().toISOString() }],
                                  },
                                })
                                .onConflictDoUpdate({
                                  target: transactions.id,
                                  set: {
                                    hashes: sql`ARRAY[${hash}]::text[] || ${transactions.hashes}[2:]`,
                                    payload: sql`jsonb_set(${transactions.payload}, '{bodies,0,withdraws}', ${JSON.stringify(included)}::jsonb)`,
                                  },
                                  setWhere: sql`${transactions.hashes}[1] IS DISTINCT FROM ${hash} OR ${transactions.payload}->'bodies'->0->'withdraws' IS DISTINCT FROM ${JSON.stringify(included)}::jsonb`,
                                })
                                .returning({ fresh: sql<boolean>`xmax = 0` }),
                            ),
                        )
                          .then((stored) =>
                            !recorded || (Array.isArray(stored) && stored[0]?.fresh)
                              ? false
                              : database
                                  .select({
                                    rejected: sql<boolean>`jsonb_path_exists(${transactions.payload}, '$.bodies[*].rejected')`,
                                  })
                                  .from(transactions)
                                  .where(eq(transactions.id, args.userOpHash))
                                  .then((rows) => rows.some(({ rejected }) => rejected)),
                          )
                          .then((rejected) =>
                            pay({ ...manteca, getSynthetic }, account, {
                              ...args,
                              lock,
                              rejected,
                              sender,
                              settlements,
                              logs: events,
                              persona,
                              refund,
                              accept: (accepted) =>
                                write(
                                  record({
                                    paymentRecipientName: accepted.paymentRecipientName,
                                    paymentRecipientLegalId: accepted.paymentRecipientLegalId,
                                    paymentAssetAmount: accepted.paymentAssetAmount,
                                    paymentAsset: accepted.paymentAsset,
                                    paymentAgainstAmount: accepted.paymentAgainstAmount,
                                    paymentPrice: accepted.paymentPrice,
                                  }),
                                ),
                              reject: (rejection) => record({ rejected: rejection }),
                            }),
                          )
                          .then(async (result) => {
                            if ("id" in result) synthetic = result;
                            if (!("id" in result)) {
                              if (!("cause" in result)) return;
                              const current = lock?.status === "fulfilled" ? lock.value : undefined;
                              const job = await checks.getJob(args.userOpHash);
                              const payment = job?.data.payment ?? (current ? summarize(current) : undefined);
                              if (job && !job.data.rejected) {
                                await job.updateData({
                                  ...job.data,
                                  ...(payment && { payment }),
                                  rejected: result.cause,
                                });
                              }
                              segment.track({
                                userId: sender,
                                event: "PayRejected",
                                messageId: v5(`https://exact.ly/pay-rejected/${args.userOpHash}`, v5.URL),
                                timestamp: new Date(timestamp * 1000),
                                properties: {
                                  ...describe(args.userOpHash, credential.source, payment),
                                  reason: job?.data.rejected ?? result.cause,
                                },
                              });
                              return;
                            }
                            span.setAttributes({ "pay.outcome": "executed", "pay.synthetic": result.id });
                            logger.info("pay executed", { "pay.code": code, "pay.userOpHash": args.userOpHash });
                            const current = lock?.status === "fulfilled" ? lock.value : undefined;
                            const job = await checks.getJob(args.userOpHash);
                            await job?.updateData({
                              ...job.data,
                              ...(!job.data.payment && current && { payment: summarize(current) }),
                              synthetic: result.id,
                            });
                            await record({ synthetic: result.id }).catch(report);
                          })
                          .catch((error: unknown) => {
                            span.setStatus({ code: SPAN_STATUS_ERROR, message: "internal_error" });
                            report(error);
                          });
                        published.push(publish());
                      },
                    ),
                  );
                }
              }
              if (!settlements) return;
              for (const { transaction, args } of settled) {
                if (transaction?.hash !== hash || payers.has(args.owner)) continue;
                captureException(new Error("usdc sent to settlement without pay lock"), {
                  level: "error",
                  contexts: { payment: { account: args.owner, transaction: hash, amount: String(args.assets) } },
                });
              }
            }),
          ),
        ),
      ]);
      await Promise.all(published);
      if (failures.length > 0) return c.json({}, 500);
      return c.json({}, 200);
    };
  }

  function scheduleProposal(proposal: v.InferOutput<typeof Proposal>, block?: number) {
    return startSpan(
      {
        name: "schedule proposal",
        op: "queue.publish",
        attributes: {
          account: proposal.account,
          amount: String(proposal.amount),
          data: proposal.data,
          market: proposal.market,
          nonce: Number(proposal.nonce),
          proposalType: proposal.proposalType,
          timestamp: proposal.timestamp,
          unlock: Number(proposal.unlock),
          "messaging.system": "redis",
          "messaging.operation.type": "send",
          "messaging.destination.name": "proposals",
          "messaging.message.id": proposal.id,
        },
      },
      async () => {
        const { "sentry-trace": sentryTrace, baggage: sentryBaggage } = getTraceData();
        proposal.sentryTrace = sentryTrace;
        proposal.sentryBaggage = sentryBaggage;
        const message = serialize(proposal);
        getActiveSpan()?.setAttribute("messaging.message.body.size", Buffer.byteLength(message));
        const added = await redis.zadd("proposals", Number(proposal.unlock + proposal.nonce), message);
        if (added) {
          scheduleMessage(message);
          emit(redis, proposal.account, "proposal", { block });
        }
        return added;
      },
    );
  }

  function scheduleMessage(message: string) {
    const proposal = v.parse(Proposal, deserialize(message));
    const {
      account,
      amount,
      chainId,
      data,
      held,
      id,
      market,
      nonce,
      proposalType,
      retryCount,
      sentryBaggage,
      sentryTrace,
      timestamp,
      unlock,
    } = proposal;
    const bodySize = Buffer.byteLength(message);
    const target = targets.get(chainId);

    const processProposal = () =>
      withScope((scope) => {
        if (!target) throw new Error(`unsupported proposal chain ${chainId}`);
        const { client, exaPreviewer, wallet: executorWallet } = target;
        scope.setUser({ id: account });
        scope.setContext("proposal", {
          account,
          nonce: Number(nonce),
          proposalType: ProposalType[proposalType],
          retryCount,
        });
        const readManager = () =>
          client.readContract({
            address: exaPreviewer,
            functionName: "proposalManager",
            abi: exaPreviewerAbi,
            args: [account],
          });
        const skipNonce = async () =>
          executorWallet.exaSend(
            { name: "exa.nonce", op: "exa.nonce", attributes: { account } },
            {
              address: account,
              functionName: "setProposalNonce",
              args: [nonce + 1n],
              abi: [...exaPluginAbi, ...upgradeableModularAccountAbi, ...proposalManagerAbi],
            },
            { ignore: ["NonceTooLow()"] },
          );
        let bound: undefined | { holder: string; synthetic: string };
        let rate: number | undefined;
        let currency: string | undefined;
        let sent: Hash | undefined;
        async function release() {
          if (bound === undefined) return;
          const { synthetic: own, holder } = bound;
          await database
            .update(transactions)
            .set({ payload: sql`${transactions.payload} - 'claim'` })
            .where(and(eq(transactions.id, own), sql`${transactions.payload}->>'claim' = ${holder}`))
            .catch((releaseError: unknown) =>
              captureException(releaseError, {
                fingerprint: ["offramp-release"],
                contexts: { offramp: { account, synthetic: own } },
              }),
            );
        }
        async function attach(hash: Hash) {
          if (bound === undefined) return;
          const { synthetic: own } = bound;
          await database
            .update(transactions)
            .set({
              hashes: sql`array_append(array_remove(${transactions.hashes}, ${hash}::text), ${hash}::text)`,
              payload: sql`'{"status":"ACTIVE"}'::jsonb || ${transactions.payload} || ${JSON.stringify({ provider: "manteca", currency, ...(rate && { quote: rate }) })}::jsonb`,
            })
            .where(eq(transactions.id, own))
            .then(
              () => emit(redis, account, "activity"),
              (error: unknown) => captureException(error, { level: "error", contexts: { offramp: { id: own, hash } } }),
            );
        }
        return startSpan({ name: "exa.execute", op: "exa.execute", forceTransaction: true }, (parent) =>
          startSpan(
            {
              name: "execute proposal",
              op: "queue.process",
              attributes: {
                account,
                amount: String(amount),
                data,
                market,
                nonce: Number(nonce),
                proposalType,
                timestamp,
                unlock: Number(unlock),
                "messaging.system": "redis",
                "messaging.operation.type": "process",
                "messaging.destination.name": "proposals",
                "messaging.message.id": id,
                "messaging.message.body.size": bodySize,
                "messaging.message.retry.count": retryCount,
                "messaging.message.receive.latency": Date.now() - Number(unlock) * 1000,
              },
            },
            async () => {
              const preflight = await Promise.all([
                client.readContract({
                  address: exaPreviewer,
                  functionName: "pendingProposals",
                  abi: exaPreviewerAbi,
                  args: [account],
                }),
                proposal.manager ?? readManager(),
              ]).catch((error: unknown) => {
                captureException(error, { level: "error" });
                return null;
              });
              if (!preflight) {
                const now = BigInt(Math.floor(Date.now() / 1000));
                const head = await readHead(chainId).then(
                  (read) => read.head,
                  () => now,
                );
                await scheduleProposal({
                  ...proposal,
                  retryCount: retryCount + 1,
                  unlock: head + 10n < now ? now - 9n : head + 1n,
                });
                parent.setStatus({ code: SPAN_STATUS_ERROR, message: "preflight_failed" });
                return redis.zrem("proposals", message);
              }
              const [pending, manager] = preflight;
              const holder = `${manager}:${nonce}`;
              const queued = pending.find((p) => p.nonce === nonce)?.proposal;
              if (
                queued &&
                (ProposalType[queued.proposalType] !== ProposalType[proposalType] ||
                  queued.amount !== amount ||
                  queued.data !== data ||
                  !isAddressEqual(queued.market, market))
              ) {
                parent.setStatus({ code: SPAN_STATUS_OK, message: "replaced" });
                return redis.zrem("proposals", message);
              }
              const check = await startSpan({ name: "offramp check", op: "offramp.check" }, async (span) => {
                if (proposalType !== ProposalType.Withdraw && proposalType !== ProposalType.Redeem) return;
                const deadline = (timestamp + 30 * 60) * 1000;
                let checkable = false;
                const outcome = await (async () => {
                  const receiver = withdrawReceiver(data);
                  if (!receiver) return;
                  const rows = await database
                    .select({ id: transactions.id, payload: transactions.payload })
                    .from(transactions)
                    .innerJoin(credentials, eq(credentials.id, transactions.credentialId))
                    .where(
                      and(
                        eq(credentials.account, account),
                        sql`${transactions.payload}->>'type' = 'offramp'`,
                        sql`lower(${transactions.payload}->>'address') = ${receiver.toLowerCase()}`,
                      ),
                    );
                  if (rows.length === 0) return;
                  if (!isAddressEqual(await readManager(), manager)) return "unmanaged";
                  const next = await client.readContract({
                    address: manager,
                    functionName: "nonces",
                    abi: proposalManagerAbi,
                    args: [account],
                  });
                  if (next > nonce) return;
                  if (next < nonce) {
                    if (held && Date.now() < deadline) return "hold";
                    for (const idle of pending.filter((entry) => entry.nonce < nonce)) {
                      await scheduleProposal(
                        v.parse(Proposal, {
                          ...idle.proposal,
                          timestamp: Number(idle.proposal.timestamp),
                          nonce: idle.nonce,
                          account,
                          held: true,
                          chainId,
                          unlock: idle.unlock,
                          retryCount: retryCount + 1,
                        }),
                      );
                    }
                    return "hold";
                  }
                  checkable = true;
                  if (chainId !== chain.id) return "network";
                  if (proposalType === ProposalType.Redeem || !isAddressEqual(market, marketUSDCAddress))
                    return "asset";
                  const deposit = rows
                    .map(({ id: synthetic, payload: stored }) => {
                      const quote = v.parse(Quote, stored);
                      return { synthetic, at: quote.at, expireAt: quote.expireAt };
                    })
                    .filter(({ at }) => at < timestamp)
                    .toSorted((a, b) => b.expireAt - a.expireAt || (b.synthetic > a.synthetic ? 1 : -1))
                    .at(0);
                  if (!deposit) return "unbound";
                  span.setAttribute("ramp.id", deposit.synthetic);
                  bound = { synthetic: deposit.synthetic, holder };
                  const read = async (
                    attempt: number,
                  ): Promise<"unavailable" | Awaited<ReturnType<typeof manteca.getOfframp>>> => {
                    try {
                      return await manteca.getOfframp(deposit.synthetic);
                    } catch (error: unknown) {
                      captureException(error, { level: "warning", fingerprint: ["offramp-check", "{{ default }}"] });
                      if (error instanceof UnexpectedResponse) return null;
                      const delay = Math.min(5000 * 2 ** attempt, 60_000);
                      if (Date.now() + delay >= deadline) return "unavailable";
                      await setTimeout(delay);
                      return read(attempt + 1);
                    }
                  };
                  const synthetic = await read(0);
                  if (synthetic === "unavailable") return synthetic;
                  const sold = synthetic && offrampAmount(synthetic);
                  const expiry = synthetic && offrampExpiry(synthetic);
                  if (
                    !(
                      synthetic?.userExternalId?.toLowerCase() === account.slice(2).toLowerCase() &&
                      synthetic.externalId === deposit.synthetic &&
                      synthetic.status === "ACTIVE" &&
                      !!sold &&
                      parseUnits(sold, 6) === amount &&
                      !!expiry &&
                      Date.now() + 30_000 < new Date(expiry).getTime()
                    )
                  )
                    return "expired";
                  const claimed = await database
                    .update(transactions)
                    .set({ payload: sql`jsonb_set(${transactions.payload}, '{claim}', to_jsonb(${holder}::text))` })
                    .where(
                      and(
                        eq(transactions.id, deposit.synthetic),
                        sql`coalesce(${transactions.payload}->>'claim', ${holder}) = ${holder}`,
                      ),
                    )
                    .returning({ id: transactions.id });
                  if (claimed.length === 0) return "claimed";
                  rate = Number(offrampPrice(synthetic)) || undefined;
                  currency = offrampOrder(synthetic)?.currency;
                  return "ok";
                })().catch((error: unknown) => {
                  captureException(error, { level: "warning", fingerprint: ["offramp-check", "{{ default }}"] });
                  return checkable && Date.now() >= deadline ? ("unavailable" as const) : ("retry" as const);
                });
                span.setAttribute("offramp.outcome", outcome ?? "none");
                return outcome;
              });
              if (check === "retry" || check === "hold") {
                await scheduleProposal({
                  ...proposal,
                  held: held || check === "hold",
                  retryCount: retryCount + 1,
                  unlock: BigInt(Math.floor(Date.now() / 1000) + Math.min(5 * 2 ** retryCount, 60)),
                });
                parent.setStatus({ code: SPAN_STATUS_OK, message: "retrying" });
                return redis.zrem("proposals", message);
              }
              if (check === "unmanaged") {
                parent.setStatus({ code: SPAN_STATUS_OK, message: "aborted" });
                return redis.zrem("proposals", message);
              }
              if (check !== undefined && check !== "ok") {
                const skipped = await skipNonce();
                parent.setStatus({ code: SPAN_STATUS_OK, message: "skipped" });
                if (!skipped) return redis.zrem("proposals", message);
                await release();
                onesignal
                  .sendPushNotification({
                    userId: account,
                    headings: t("Withdraw canceled"),
                    contents: t("Your funds stayed in your account."),
                    idempotencyKey: v5(
                      `https://exact.ly/proposal/${chain.id}/${manager}/${account}/${nonce}/skip`,
                      v5.URL,
                    ),
                  })
                  .catch((error: unknown) => captureException(error));
                return redis.zrem("proposals", message);
              }
              const receipt = await (proposalType === ProposalType.None
                ? skipNonce()
                : executorWallet.exaSend(
                    { name: "exa.execute", op: "exa.execute", attributes: { account } },
                    {
                      address: account,
                      functionName: "executeProposal",
                      args: [nonce],
                      abi: [
                        ...exaPluginAbi,
                        ...upgradeableModularAccountAbi,
                        ...proposalManagerAbi,
                        ...auditorAbi,
                        ...marketAbi,
                        { type: "error", name: "ExpiredTransaction", inputs: [] },
                        { type: "error", name: "InsufficientAmountOut", inputs: [] },
                        {
                          type: "error",
                          name: "MinimalOutputBalanceViolation",
                          inputs: [
                            { name: "token", type: "address" },
                            { name: "amount", type: "uint256" },
                          ],
                        },
                        {
                          type: "error",
                          name: "WrappedError",
                          inputs: [
                            { name: "target", type: "address" },
                            { name: "selector", type: "bytes4" },
                            { name: "reason", type: "bytes" },
                            { name: "details", type: "bytes" },
                          ],
                        },
                      ],
                    },
                    {
                      level: (reason, error) =>
                        reason === "NonceTooLow()" || reason === "NoProposal()" || reason === "Timelocked()"
                          ? false
                          : error instanceof ContractFunctionExecutionError
                            ? "warning"
                            : "error",
                      onHash: (hash) => {
                        sent = hash;
                        return check === "ok" ? attach(hash) : undefined;
                      },
                      onReceipt: ({ transactionHash }) =>
                        check === "ok" && transactionHash !== sent ? attach(transactionHash) : undefined,
                    },
                  ));

              parent.setStatus({ code: SPAN_STATUS_OK });
              refresh(database, redis, account, chainId);
              if (proposalType === ProposalType.Withdraw || proposalType === ProposalType.Redeem) {
                if (isWETHMarket(chainId, market)) {
                  await skipNonce().catch((nonceError: unknown) => {
                    captureException(nonceError, {
                      level: "error",
                      contexts: {
                        proposal: {
                          account,
                          nonce: Number(nonce),
                          proposalType: ProposalType[proposalType],
                          retryCount,
                        },
                      },
                      fingerprint: revertFingerprint(nonceError),
                    });
                  });
                }
                const receiver = v.parse(Address, decodeWithdraw(data));
                const assets =
                  proposalType === ProposalType.Withdraw
                    ? amount
                    : parseEventLogs({ abi: marketAbi, eventName: "Withdraw", logs: receipt?.logs ?? [] }).find(
                        ({ address, args }) => isAddressEqual(address, market) && isAddressEqual(args.owner, account),
                      )?.args.assets;
                if (assets === undefined) {
                  captureException(new Error("missing withdraw event"), {
                    level: "error",
                    contexts: {
                      proposal: { account, chainId, market, nonce: Number(nonce), hash: receipt?.transactionHash },
                    },
                  });
                }
                if (check === "ok") return redis.zrem("proposals", message);
                startSpan(
                  { name: "send withdraw notification", op: "notification.send", attributes: { account, receiver } },
                  () =>
                    Promise.all([
                      client.readContract({ address: market, abi: marketAbi, functionName: "decimals" }),
                      client.readContract({ address: market, abi: marketAbi, functionName: "symbol" }),
                      ensClient.getEnsName({ address: receiver }).catch(() => null),
                    ]).then(([decimals, symbol, ensName]) =>
                      onesignal.sendPushNotification({
                        userId: account,
                        headings: t("Withdraw completed"),
                        contents:
                          assets === undefined
                            ? t("{{symbol}} sent to {{recipient}}", {
                                symbol: symbol.slice(3),
                                recipient: ensName ?? shortenHex(receiver),
                              })
                            : t("{{amount}} {{symbol}} sent to {{recipient}}", {
                                amount: f(formatUnits(assets, decimals)),
                                symbol: symbol.slice(3),
                                recipient: ensName ?? shortenHex(receiver),
                              }),
                        idempotencyKey: v5(
                          `https://exact.ly/proposal/${chainId}/${manager}/${account}/${nonce}`,
                          v5.URL,
                        ),
                      }),
                    ),
                ).catch((error: unknown) => captureException(error));
              }
              return redis.zrem("proposals", message);
            },
          ).catch(async (error: unknown) => {
            switch (revertReason(error)) {
              case "NonceTooLow":
              case "NoProposal":
                parent.setStatus({ code: SPAN_STATUS_OK, message: "aborted" });
                return redis.zrem("proposals", message);
              case "NotNext": {
                const pendingProposals = await client.readContract({
                  address: exaPreviewer,
                  functionName: "pendingProposals",
                  abi: exaPreviewerAbi,
                  args: [account],
                });
                const idleProposals = pendingProposals
                  .filter((idle) => idle.nonce <= nonce)
                  .map((idle) =>
                    v.parse(Proposal, {
                      ...idle.proposal,
                      timestamp: Number(idle.proposal.timestamp),
                      nonce: idle.nonce,
                      account,
                      held: idle.nonce < nonce || held,
                      chainId,
                      unlock: idle.unlock,
                      retryCount: retryCount + 1,
                    }),
                  )
                  .toSorted((a, b) => Number(a.nonce - b.nonce));
                setContext("exa", { idleProposals });
                for (const p of idleProposals) await scheduleProposal(p);
                parent.setStatus({ code: SPAN_STATUS_OK, message: "rescheduled" });
                return redis.zrem("proposals", message);
              }
              case "Timelocked": {
                const pendingProposals = await client.readContract({
                  address: exaPreviewer,
                  functionName: "pendingProposals",
                  abi: exaPreviewerAbi,
                  args: [account],
                });
                const pending = pendingProposals.find((queued) => queued.nonce === nonce);
                const head = await readHead(chainId).then(
                  (read) => read.head,
                  () => BigInt(Math.floor(Date.now() / 1000)),
                );
                await scheduleProposal({
                  ...proposal,
                  retryCount: retryCount + 1,
                  unlock: pending && pending.unlock > head ? pending.unlock : head + 1n,
                });
                parent.setStatus({ code: SPAN_STATUS_OK, message: "retrying" });
                return redis.zrem("proposals", message);
              }
              default:
                parent.setStatus({ code: SPAN_STATUS_ERROR, message: "proposal_failed" });
                if (error instanceof ContractFunctionExecutionError) {
                  const skipped = await skipNonce()
                    .then((receipt) => (receipt ? ("skipped" as const) : ("consumed" as const)))
                    .catch((nonceError: unknown) => {
                      captureException(nonceError, {
                        level: "error",
                        contexts: {
                          proposal: {
                            account,
                            nonce: Number(nonce),
                            proposalType: ProposalType[proposalType],
                            retryCount,
                          },
                        },
                        fingerprint: revertFingerprint(nonceError),
                      });
                      return false;
                    });
                  if (skipped === "skipped") await release();
                  if (skipped) {
                    refresh(database, redis, account, chainId);
                    return redis.zrem("proposals", message);
                  }
                } else {
                  captureException(error, {
                    level: "error",
                    contexts: {
                      proposal: { account, nonce: Number(nonce), proposalType: ProposalType[proposalType], retryCount },
                    },
                    fingerprint: revertFingerprint(error),
                  });
                }
            }
          }),
        );
      });

    const { promise: woken, resolve } = Promise.withResolvers<bigint>();
    let waiting = true;
    waiters.set(chainId, [
      ...(waiters.get(chainId) ?? []),
      {
        release: (head) => {
          waiting = false;
          resolve(head);
        },
        unlock,
      },
    ]);
    const unlocked = (): Promise<unknown> =>
      readHead(chainId).then(
        ({ head, now }) => {
          if (head >= unlock) return wake(chainId, head);
          if (now >= (Number(unlock) + 10) * 1000) return wake(chainId, unlock);
          return setTimeout(Math.max(1000, Math.min(Number(unlock) * 1000 - now, Number(unlock - head) * 1000))).then(
            () => (waiting ? unlocked() : undefined),
          );
        },
        () => {
          const now = Date.now();
          if (now >= (Number(unlock) + 10) * 1000) return wake(chainId, unlock);
          return setTimeout(Math.max(1000, (Number(unlock) + 10) * 1000 - now)).then(() =>
            waiting ? unlocked() : undefined,
          );
        },
      );
    unlocked().catch((error: unknown) => captureException(error, { level: "error" }));
    woken
      .then(() => {
        const key = `${chainId}:${account}`;
        const mutex = mutexes.get(key) ?? createMutex(key);
        return continueTrace({ sentryTrace, baggage: sentryBaggage }, () =>
          withScope((scope) => {
            scope.setUser({ id: account });
            return startSpan(
              {
                name: "acquire mutex",
                op: "lock.acquire",
                attributes: { account, "lock.name": `proposal:${account}` },
              },
              () =>
                mutex.runExclusive(processProposal, -Number(nonce)).finally(() => {
                  if (!mutex.isLocked()) mutexes.delete(key);
                  publicClient.getBlockNumber({ cacheTime: 0 }).then(
                    (block) => emit(redis, account, "proposal", { block }),
                    (error: unknown) => {
                      captureException(error, { level: "error" });
                      emit(redis, account, "proposal");
                    },
                  );
                }),
            );
          }),
        );
      })
      .catch((error: unknown) => {
        withScope((scope) => {
          scope.setUser({ id: account });
          captureException(error, { level: "error", fingerprint: revertFingerprint(error) });
        });
      });
  }

  function scheduleWithdraw(message: string) {
    const withdraw = v.parse(Withdraw, deserialize(message));
    const { id, account, market, receiver, amount, unlock, retryCount, sentryTrace, sentryBaggage } = withdraw;
    const bodySize = Buffer.byteLength(message);

    const processWithdraw = () =>
      withScope((scope) => {
        scope.setUser({ id: account });
        return startSpan({ name: "exa.withdraw", op: "exa.withdraw", forceTransaction: true }, (parent) =>
          startSpan(
            {
              name: "process withdraw",
              op: "queue.process",
              attributes: {
                account,
                market,
                receiver,
                amount: String(amount),
                unlock: Number(unlock),
                "messaging.system": "redis",
                "messaging.operation.type": "process",
                "messaging.destination.name": "withdraw",
                "messaging.message.id": id,
                "messaging.message.body.size": bodySize,
                "messaging.message.retry.count": retryCount,
                "messaging.message.receive.latency": Date.now() - Number(unlock) * 1000,
              },
            },
            async () => {
              const receipt = await wallet.exaSend(
                { name: "exa.execute", op: "exa.execute", attributes: { account } },
                {
                  address: account,
                  functionName: "withdraw",
                  abi: [...legacyExaPluginAbi, ...upgradeableModularAccountAbi, ...auditorAbi, marketAbi[6]],
                },
                { ignore: isTerminalWithdrawReason },
              );
              if (receipt?.status !== "success") {
                parent.setStatus({ code: SPAN_STATUS_ERROR, message: "aborted" });
                return redis.zrem("withdraw", message);
              }
              parent.setStatus({ code: SPAN_STATUS_OK });
              refresh(database, redis, account, chain.id);
              startSpan(
                { name: "send withdraw notification", op: "notification.send", attributes: { account, receiver } },
                () =>
                  Promise.all([
                    publicClient.readContract({ address: market, abi: marketAbi, functionName: "decimals" }),
                    publicClient.readContract({ address: market, abi: marketAbi, functionName: "symbol" }),
                    ensClient.getEnsName({ address: receiver }).catch(() => null),
                  ]).then(([decimals, symbol, ensName]) =>
                    onesignal.sendPushNotification({
                      userId: account,
                      headings: t("Withdraw completed"),
                      contents: t("{{amount}} {{symbol}} sent to {{recipient}}", {
                        amount: f(formatUnits(amount, decimals)),
                        symbol: symbol.slice(3),
                        recipient: ensName ?? shortenHex(receiver),
                      }),
                      idempotencyKey: v5(
                        `https://exact.ly/withdraw/${chain.id}/${account}/${market}/${receiver}/${amount}/${unlock}`,
                        v5.URL,
                      ),
                    }),
                  ),
              ).catch((error: unknown) => captureException(error));
              return redis.zrem("withdraw", message);
            },
          ).catch((error: unknown) => {
            const reason = revertReason(error, { fallback: "unknown", withArguments: true });
            if (isTerminalWithdrawReason(reason)) {
              parent.setStatus({ code: SPAN_STATUS_ERROR, message: "aborted" });
              return redis.zrem("withdraw", message);
            }
            parent.setStatus({ code: SPAN_STATUS_ERROR, message: "failed_precondition" });
            captureException(error, {
              level: "error",
              contexts: { withdraw: { account, market, receiver, amount: String(amount), retryCount } },
              fingerprint: revertFingerprint(error),
            });
            if (
              chain.id === optimismSepolia.id &&
              error instanceof BaseError &&
              error.cause instanceof CallExecutionError &&
              error.cause.cause instanceof ExecutionRevertedError
            ) {
              return redis.zrem("withdraw", message);
            }
          }),
        );
      });

    setTimeout(Math.max(0, (Number(unlock) + 10) * 1000 - Date.now()))
      .then(() =>
        continueTrace({ sentryTrace, baggage: sentryBaggage }, () =>
          withScope((scope) => {
            scope.setUser({ id: account });
            return processWithdraw();
          }),
        ),
      )
      .catch((error: unknown) => {
        withScope((scope) => {
          scope.setUser({ id: account });
          captureException(error, { level: "error", fingerprint: revertFingerprint(error) });
        });
      });
  }

  function isWETHMarket(chainId: number, market: Address) {
    const weth = chains.get(chainId)?.marketWETH;
    return weth !== undefined && isAddressEqual(market, weth);
  }

  async function sync() {
    const failures: unknown[] = [];
    for (const [chainId, target] of targets) {
      const key = `cursor:proposals:${chainId}`;
      const cursor = await redis.get(key);
      const rows = await views
        .select({
          account: indexer.proposals.account,
          amount: indexer.proposals.amount,
          data: indexer.proposals.data,
          id: indexer.proposals.id,
          market: indexer.proposals.market,
          nonce: indexer.proposals.nonce,
          proposalType: indexer.proposals.proposalType,
          timestamp: indexer.proposals.timestamp,
          unlock: indexer.proposals.unlock,
          current: indexer.plugins.address,
        })
        .from(indexer.proposals)
        .leftJoin(
          indexer.plugins,
          and(
            eq(indexer.plugins.chainId, indexer.proposals.chainId),
            eq(indexer.plugins.account, indexer.proposals.account),
            isNull(indexer.plugins.uninstalled),
            sql`exists (select 1 from ${indexer.exaPlugins} where ${indexer.exaPlugins.chainId} = ${indexer.plugins.chainId} and ${indexer.exaPlugins.address} = ${indexer.plugins.address})`,
            sql`coalesce((select ${indexer.proposalManagers.address} from ${indexer.proposalManagers} where ${indexer.proposalManagers.chainId} = ${indexer.plugins.chainId} and ${indexer.proposalManagers.plugin} = ${indexer.plugins.address}), ${indexer.plugins.address}) = ${indexer.proposals.proposalManager}`,
          ),
        )
        .where(
          and(eq(indexer.proposals.chainId, chainId), cursor === null ? undefined : gt(indexer.proposals.id, cursor)),
        )
        .orderBy(asc(indexer.proposals.id));
      const last = rows.at(-1);
      if (cursor === null) {
        const recovered = await recover(target, chainId, rows).then(
          () => true,
          (error: unknown) => {
            captureException(error, { level: "error", tags: { chainId } });
            failures.push(error);
            return false;
          },
        );
        if (recovered) await redis.set(key, last?.id ?? "");
        continue;
      }
      for (const row of rows) {
        if (!row.current) {
          debug("ignored proposal %s of %s on %d", row.nonce, row.account, chainId);
          continue;
        }
        await scheduleProposal(
          v.parse(Proposal, {
            account: getAddress(row.account),
            amount: row.amount,
            chainId,
            data: row.data,
            market: getAddress(row.market),
            nonce: row.nonce,
            proposalType: row.proposalType,
            timestamp: Number(row.timestamp),
            unlock: row.unlock,
          }),
        );
      }
      if (last) await redis.set(key, last.id);
    }
    if (failures.length > 0) throw failures[0];
  }

  async function recover(
    { client, exaPreviewer }: NonNullable<ReturnType<typeof targets.get>>,
    chainId: number,
    rows: readonly { account: string; current: null | string }[],
  ) {
    for (const recovered of await Promise.all(
      [...new Set(rows.filter(({ current }) => current).map(({ account }) => getAddress(account)))].map((account) =>
        client
          .readContract({
            address: exaPreviewer,
            functionName: "pendingProposals",
            abi: exaPreviewerAbi,
            args: [account],
          })
          .then((pending) =>
            pending
              .toSorted((a, b) => Number(a.nonce - b.nonce))
              .map(({ nonce, proposal, unlock }) =>
                v.parse(Proposal, {
                  ...proposal,
                  timestamp: Number(proposal.timestamp),
                  nonce,
                  account,
                  chainId,
                  unlock,
                }),
              ),
          ),
      ),
    ).then((pending) => pending.flat()))
      await scheduleProposal(recovered);
  }

  return {
    app,
    ready,
    close: () => listener?.close() ?? Promise.resolve(),
  };
}

function reverted(error: unknown) {
  return (
    error instanceof BaseError &&
    error.walk(
      (cause) =>
        (cause instanceof ContractFunctionRevertedError &&
          (cause.raw !== undefined || cause.walk((inner) => inner instanceof InternalRpcError) === null)) ||
        cause instanceof ContractFunctionZeroDataError ||
        cause instanceof ExecutionRevertedError,
    ) !== null
  );
}

const isTerminalWithdrawReason = (reason: string) =>
  reason === "InsufficientAccountLiquidity()" ||
  reason === "RuntimeValidationFunctionMissing(0x3ccfd60b)" ||
  (reason.startsWith("PreExecHookReverted(") &&
    reason.endsWith(`,${encodeErrorResult({ errorName: "NoProposal", abi: proposalManagerAbi })})`));

const legacyEmitters: Partial<Record<number, { factories: Address[]; plugins: Address[] }>> = {
  [optimism.id]: {
    factories: [
      "0x8D493AF799162Ac3f273e8918B2842447f702163",
      "0x6E1b5A67adD32E8dC034c23b8022b54821ED297b",
      "0x3427a595eD6E05Cc2D8115e28BAd151cB879616e",
      "0xcbeaAF42Cc39c17e84cBeFe85160995B515A9668",
    ].map((address) => v.parse(Address, address)),
    plugins: ["0x87aF7e4892e47a7De34dF689bA5f3bCccED3e5DE", "0x2Bbaf52f13513CE325066D387c1dA1F260c26887"].map(
      (address) => v.parse(Address, address),
    ),
  },
};

function discoverPlugins() {
  const legacy = legacyEmitters[chain.id] ?? { factories: [], plugins: [] };
  return Promise.all(
    [...new Set([...factories.versions, ...factories.legacy, ...legacy.factories])].map((factory) =>
      publicClient
        .readContract({ address: factory, abi: exaAccountFactoryAbi, functionName: "EXA_PLUGIN" })
        .catch((error: unknown) => {
          if (reverted(error)) return;
          throw error;
        }),
    ),
  ).then(
    (addresses) =>
      new Set(
        [...addresses, ...legacy.plugins]
          .filter((address) => address !== undefined)
          .map((address) => v.parse(Address, address)),
      ),
  );
}

const LOOKUP_BATCH = 100;
const FOREIGN_TTL = 5 * 60_000;

async function initializedAccounts(
  client: PublicClient,
  accounts: string[],
  toBlock: bigint | undefined,
  { legacy, versions }: typeof factories,
) {
  if (accounts.length === 0) return [];
  const batches = Array.from({ length: Math.ceil(accounts.length / LOOKUP_BATCH) }, (_, index) =>
    accounts.slice(index * LOOKUP_BATCH, (index + 1) * LOOKUP_BATCH),
  );
  return Promise.allSettled(
    batches.map(async (batch) => {
      const logs = await client.getLogs({
        address: [...versions, ...legacy],
        event: getAbiItem({ abi: exaAccountFactoryAbi, name: "ExaAccountInitialized" }),
        args: { account: batch.map((account) => v.parse(Address, account)) },
        toBlock: toBlock ?? "latest",
        fromBlock: 0n,
        strict: true,
      });
      return { batch, found: new Set<string>(logs.map(({ args }) => args.account)) };
    }),
  );
}

const withdrawTopic = toEventSelector(getAbiItem({ abi: marketAbi, name: "Withdraw" }));
const proposalNonceSetTopic = toEventSelector(getAbiItem({ abi: proposalManagerAbi, name: "ProposalNonceSet" }));
const proposalsQuery = logsQuery(
  [],
  `"0x4cf7794d9c19185f7d95767c53e511e2e67ae50f68ece9c9079c6ae83403a3e7" # Proposed
            "0x0c652a21d96e4efed065c3ef5961e4be681be99b95dd55126669ae9be95767e0" # Proposed (legacy)
            "${proposalNonceSetTopic}" # ProposalNonceSet`,
);
const withdrawalsQuery = logsQuery([marketUSDCAddress], `"${withdrawTopic}" # Withdraw`);
function logsQuery(addresses: string[], topics: string) {
  return `#graphql
{
  block {
    number
    timestamp
    logs(
      filter: {
        addresses: ${JSON.stringify(addresses)}
        topics: [
          [
            ${topics}
          ]
        ]
      }
    ) {
      topics
      data
      account {
        address
      }
      transaction {
        hash
      }
    }
  }
}`;
}
async function initializeAlchemy(
  alchemy: ReturnType<typeof createAlchemy>,
  signingKeys: Set<string>,
  chainId: number,
  network: string,
  fallback?: string,
) {
  const name = chainId === chain.id ? blockName : `${blockName}:${chainId}`;
  const hooks = await alchemy
    .getWebhooks()
    .then((webhooks) =>
      webhooks.filter(
        ({ is_active, name: hookName, network: hookNetwork, webhook_type }) =>
          is_active && hookName === name && hookNetwork === network && webhook_type === "GRAPHQL",
      ),
    );
  const [url = fallback] = hooks[0]?.webhook_url.split("?") ?? [];
  if (!url) throw new Error("missing block webhook");
  for (const { signing_key } of hooks) signingKeys.add(signing_key);
  const subscriptions = (chainId === chain.id ? [proposalsQuery, withdrawalsQuery] : [proposalsQuery]).map((query) => ({
    query,
    search: `?query=${createHash("sha256").update(query).digest("hex")}`,
  }));
  const subscribed = (webhookUrl: string) => subscriptions.some(({ search }) => webhookUrl.endsWith(search));
  const created = await Promise.allSettled(
    subscriptions
      .filter(({ search }) => !hooks.some(({ webhook_url }) => webhook_url.endsWith(search)))
      .map(async ({ query, search }) => {
        const webhook = await alchemy.createWebhook({
          name,
          network,
          webhook_type: "GRAPHQL",
          webhook_url: `${url}${search}`,
          graphql_query: { skip_empty_messages: true, query },
        });
        signingKeys.add(webhook.signing_key);
        return webhook;
      }),
  );
  const missing = created.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (missing) {
    await Promise.all(
      created
        .filter((result) => result.status === "fulfilled")
        .map(({ value: { id, signing_key } }) =>
          alchemy.deleteWebhook(id).then(
            () => signingKeys.delete(signing_key),
            (error: unknown) => captureException(error, { level: "warning" }),
          ),
        ),
    );
    if (hooks.every(({ webhook_url }) => subscribed(webhook_url))) throw missing.reason;
    captureException(missing.reason, { level: "error" });
    return url;
  }
  const stale = hooks.filter(
    ({ webhook_url: current }, index) =>
      !subscribed(current) ||
      hooks.findIndex(({ webhook_url }) => webhook_url.split("?")[1] === current.split("?")[1]) !== index,
  );
  const results = await Promise.allSettled(stale.map(({ id }) => alchemy.deleteWebhook(id)));
  const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failure) captureException(failure.reason, { level: "warning" });
  return url;
}

const Payload = v.object({
  type: v.literal("GRAPHQL"),
  event: v.object({
    data: v.object({
      block: v.object({
        number: v.optional(v.number()), // TODO remove optional after migration
        timestamp: v.number(),
        logs: v.array(
          v.object({
            topics: v.tupleWithRest([Hash], Hash),
            data: Hex,
            account: v.object({ address: Address }),
            transaction: v.optional(v.object({ hash: Hash })),
          }),
        ),
      }),
    }),
  }),
});

const Proposal = v.pipe(
  v.object({
    account: Address,
    amount: v.bigint(),
    chainId: v.optional(v.number(), chain.id),
    data: Hex,
    held: v.optional(v.boolean(), false),
    manager: v.optional(Address),
    market: Address,
    nonce: v.bigint(),
    proposalType: v.enum(ProposalType),
    retryCount: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0)), 0),
    sentryBaggage: v.optional(v.string()),
    sentryTrace: v.optional(v.string()),
    timestamp: v.optional(v.number()),
    unlock: v.bigint(),
  }),
  v.transform((proposal) => {
    const timestamp = proposal.timestamp ?? Math.floor(Date.now() / 1000);
    return { id: `${proposal.account}:${proposal.market}:${timestamp}`, ...proposal, timestamp };
  }),
);

const Quote = v.object({ type: v.literal("offramp"), address: Address, at: v.number(), expireAt: v.number() });
const Withdraw = v.pipe(
  v.object({
    account: Address,
    market: Address,
    receiver: Address,
    amount: v.bigint(),
    unlock: v.bigint(),
    retryCount: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0)), 0),
    timestamp: v.optional(v.number()),
    sentryTrace: v.optional(v.string()),
    sentryBaggage: v.optional(v.string()),
  }),
  v.transform((withdraw) => ({
    id: `${withdraw.account}:${withdraw.market}:${withdraw.timestamp ?? Math.floor(Date.now() / 1000)}`,
    ...withdraw,
  })),
);

const legacyExaPluginAbi = [
  { type: "function", name: "withdraw", inputs: [], outputs: [], stateMutability: "nonpayable" },
  {
    type: "event",
    name: "Proposed",
    inputs: [
      { name: "account", internalType: "address", type: "address", indexed: true },
      { name: "market", internalType: "contract IMarket", type: "address", indexed: true },
      { name: "receiver", internalType: "address", type: "address", indexed: true },
      { name: "amount", internalType: "uint256", type: "uint256", indexed: false },
      { name: "unlock", internalType: "uint256", type: "uint256", indexed: false },
    ],
    anonymous: false,
  },
  { type: "error", name: "NoProposal", inputs: [] },
] as const;

function withdrawReceiver(data: Hex) {
  try {
    return decodeWithdraw(data);
  } catch {
    return null;
  }
}
