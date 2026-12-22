import { vValidator } from "@hono/valibot-validator";
import { SPAN_STATUS_ERROR, SPAN_STATUS_OK } from "@sentry/core";
import {
  captureException,
  continueTrace,
  getActiveSpan,
  getRootSpan,
  getTraceData,
  logger,
  SEMANTIC_ATTRIBUTE_SENTRY_OP,
  setContext,
  setExtra,
  startSpan,
  withScope,
} from "@sentry/node";
import { deserialize, serialize } from "@wagmi/core";
import { Mutex } from "async-mutex";
import createDebug from "debug";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { createHash } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { v5 } from "uuid";
import * as v from "valibot";
import {
  BaseError,
  ContractFunctionExecutionError,
  ContractFunctionZeroDataError,
  decodeEventLog,
  DecodeLogDataMismatch,
  DecodeLogTopicsMismatch,
  encodeErrorResult,
  EstimateGasExecutionError,
  ExecutionRevertedError,
  formatUnits,
  getAbiItem,
  isAddressEqual,
  parseEventLogs,
  parseUnits,
  toEventSelector,
  TransactionReceiptNotFoundError,
  withRetry,
  type LocalAccount,
} from "viem";
import { entryPoint06Abi, entryPoint06Address } from "viem/account-abstraction";
import { optimism, optimismSepolia } from "viem/chains";

import chain, {
  auditorAbi,
  exaAccountFactoryAbi,
  exaPluginAbi,
  exaPluginAddress,
  exaPreviewerAbi,
  exaPreviewerAddress,
  factories,
  marketAbi,
  marketUSDCAddress,
  marketWETHAddress,
  proposalManagerAbi,
  proposalManagerAddress,
  upgradeableModularAccountAbi,
} from "@exactly/common/generated/chain";
import ProposalType, { decodeWithdraw } from "@exactly/common/ProposalType";
import revertReason from "@exactly/common/revertReason";
import shortenHex from "@exactly/common/shortenHex";
import { Address, Hash, Hex } from "@exactly/common/validation";

import { credentials, transactions } from "../database/schema";
import t, { f } from "../i18n";
import { blockName, headerValidator } from "../utils/alchemy";
import ensClient from "../utils/ensClient";
import { emit } from "../utils/events";
import { inPayTrace, linked } from "../utils/payTrace";
import publicClient from "../utils/publicClient";
import {
  decodeNonceKey,
  decodeOfframpNonceKey,
  entityOf,
  extend,
  offrampAmount,
  offrampExpiry,
  offrampOrder,
  offrampPrice,
  OfframpQuote,
  offramps,
  outflows,
  pay,
  recoverFiat,
  refundCurrencies,
  refundCurrency,
  refundOfframp,
  topUpOfframp,
  words,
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
import type { Redis } from "ioredis";

const debug = createDebug("exa:block");
Object.assign(debug, { inspectOpts: { depth: undefined } });

export default function hook({
  alchemy,
  blockKey,
  chainId = chain.id,
  database,
  executor,
  manteca,
  onesignal,
  persona,
  checks,
  redis,
  segment,
}: {
  alchemy: ReturnType<typeof createAlchemy>;
  blockKey?: string;
  chainId?: number;
  checks: ReturnType<typeof createPay>;
  database: NodePgDatabase<typeof schema>;
  executor: LocalAccount;
  manteca: ReturnType<typeof createManteca>;
  onesignal: ReturnType<typeof createOnesignal>;
  persona: ReturnType<typeof createPersona>;
  redis: Redis;
  segment: ReturnType<typeof createSegment>;
}) {
  const wallet = createWallet(executor);
  const mutexes = new Map<Address, Mutex>();
  function createMutex(address: Address) {
    const mutex = new Mutex();
    mutexes.set(address, mutex);
    return mutex;
  }

  const initialized = new Set<string>();
  const foreign = new Map<string, number>();
  let emitters: Promise<Set<Address>> | undefined;
  function proposalEmitters() {
    emitters ??= discoverEmitters(chainId).catch((error: unknown) => {
      emitters = undefined;
      throw error;
    });
    return emitters;
  }

  if (!blockKey) debug("missing alchemy block key");
  const signingKeys = new Set(blockKey && [blockKey]);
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
    initializeAlchemy(alchemy, signingKeys),
  ]);
  const app = new Hono().post(
    "/",
    headerValidator(signingKeys),
    vValidator(
      "json",
      v.object({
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
      }),
      validatorHook({
        code: "bad alchemy",
        status: 200,
        filter: ({ event }) => event.data.block.logs.length > 0,
        debug,
      }),
    ),
    async (c) => {
      getActiveSpan()?.setAttribute(SEMANTIC_ATTRIBUTE_SENTRY_OP, "alchemy.block");
      const { number, timestamp, logs } = c.req.valid("json").event.data.block;

      if (logs.length === 0) {
        setExtra("exa.ignore", true);
        return c.json({}, 200);
      }

      const transfers = logs
        .filter(
          ({ topics, account }) =>
            (topics[0] === withdrawTopic || topics[0] === borrowTopic) &&
            isAddressEqual(account.address, marketUSDCAddress),
        )
        .map(({ topics, data, transaction }) => {
          const event = decodeEventLog({
            abi: marketAbi,
            eventName: topics[0] === withdrawTopic ? "Withdraw" : "BorrowAtMaturity",
            topics,
            data,
          });
          return {
            transaction,
            args: {
              owner: event.eventName === "Withdraw" ? event.args.owner : event.args.borrower,
              receiver: event.args.receiver,
              assets: event.args.assets,
            },
          };
        });
      function settle() {
        return (transfers.length > 0 ? manteca.getSettlements() : Promise.resolve({})).then(
          (settlements: Record<string, [Address, ...Address[]]>) => ({
            failure: undefined,
            settlements,
            settled: transfers.filter(({ args }) =>
              Object.values(settlements)
                .flat()
                .some((settlement) => isAddressEqual(settlement, args.receiver)),
            ),
          }),
          (error: unknown) => ({ failure: error, settlements: undefined, settled: transfers }),
        );
      }
      const payments = logs.every(({ topics }) => topics[0] === withdrawTopic || topics[0] === borrowTopic)
        ? await settle()
        : undefined;
      if (payments?.settled.length === 0) {
        setExtra("exa.ignore", true);
        return c.json({}, 200);
      }
      setContext("alchemy", await c.req.json());

      const trusted = payments ? new Set<Address>() : await proposalEmitters();
      const proposalsBySignature = logs.reduce((accumulator, event) => {
        if (!trusted.has(event.account.address)) {
          debug("ignored log from %s", event.account.address);
          return accumulator;
        }
        const signature = event.topics[0];
        if (!accumulator.has(signature)) {
          accumulator.set(signature, []);
        }
        accumulator.get(signature)?.push(event);
        return accumulator;
      }, new Map<string, typeof logs>());
      for (const { topics, data } of proposalsBySignature.get(proposalNonceSetTopic) ?? []) {
        for (const { args } of decoded(() =>
          decodeEventLog({ abi: proposalManagerAbi, eventName: "ProposalNonceSet", topics, data }),
        )) {
          emit(redis, v.parse(Address, args.account), "proposal", { block: number });
        }
      }
      if (proposalsBySignature.size === 0 && transfers.length === 0) {
        setExtra("exa.ignore", true);
        return c.json({}, 200);
      }

      // TODO use .filter((event) => event.eventName === "Proposed") after migration
      const proposed =
        proposalsBySignature
          .get("0x4cf7794d9c19185f7d95767c53e511e2e67ae50f68ece9c9079c6ae83403a3e7")
          ?.flatMap(({ topics, data, account: { address } }) =>
            decoded(() => ({
              ...decodeEventLog({ topics, data, abi: [...exaPluginAbi, ...proposalManagerAbi] }),
              address,
            })),
          )
          .map((event) => {
            const p = v.safeParse(Proposal, { ...event.args, timestamp, manager: event.address });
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
          }, new Map<string, v.InferOutput<typeof Proposal>[]>()) ??
        new Map<string, v.InferOutput<typeof Proposal>[]>();

      const withdraws =
        proposalsBySignature
          .get("0x0c652a21d96e4efed065c3ef5961e4be681be99b95dd55126669ae9be95767e0")
          ?.flatMap(({ topics, data }) => decoded(() => decodeEventLog({ topics, data, abi: legacyExaPluginAbi }))) ??
        [];

      const accounts = [...new Set([...proposed.keys(), ...withdraws.map(({ args }) => args.account)])];
      const credentialed =
        accounts.length > 0
          ? await database.query.credentials
              .findMany({ columns: { account: true }, where: inArray(credentials.account, accounts) })
              .then((rows) => new Set(rows.map(({ account }) => account)))
          : new Set<string>();
      const now = Date.now();
      for (const [account, expiry] of foreign) if (expiry <= now) foreign.delete(account);
      const uncached = accounts.filter(
        (account) => !credentialed.has(account) && !initialized.has(account) && !foreign.has(account),
      );
      const lookups = await initializedAccounts(uncached, number);
      for (const lookup of lookups) {
        if (lookup.status === "rejected") continue;
        for (const account of lookup.value.batch) {
          if (lookup.value.found.has(account)) initialized.add(account);
          else foreign.set(account, now + FOREIGN_TTL);
        }
      }
      const failed = lookups.find((lookup) => lookup.status === "rejected");
      if (failed) throw failed.reason;
      const known = new Set(accounts.filter((account) => credentialed.has(account) || initialized.has(account)));
      const unknown = accounts.filter((account) => !known.has(account));
      if (unknown.length > 0) getActiveSpan()?.setAttribute("exa.unknown", unknown);
      const proposalsByAccount = new Map(proposed.entries().filter(([account]) => known.has(account)));
      const oldWithdraws = withdraws.filter(({ args }) => known.has(args.account));

      const failures: unknown[] = [];
      const published: Promise<unknown>[] = [];
      await Promise.all([
        ...proposalsByAccount.values().map(async (ps) => {
          for (const proposal of ps.toSorted((a, b) => Number(a.nonce - b.nonce))) {
            await scheduleProposal(proposal, number);
          }
        }),
        ...oldWithdraws.map(async (event) => {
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
                  const outgoing = outflows(events).filter(({ args: { owner } }) => isAddressEqual(owner, sender));
                  const sent = outgoing.map(({ args: { receiver, assets } }) => ({
                    receiver: v.parse(Address, receiver),
                    assets: String(assets),
                  }));
                  const offrampId = decodeOfframpNonceKey(args.nonce);
                  if (offrampId) {
                    if (args.success) {
                      await startSpan(
                        {
                          name: "offramp execute",
                          op: "offramp.execute",
                          attributes: { "ramp.id": offrampId, "offramp.hash": hash },
                        },
                        async (span) => {
                          if (!settlements) throw new Error("offramp settlements unavailable");
                          const row = await database.query.transactions.findFirst({
                            where: and(eq(transactions.id, offrampId), eq(transactions.credentialId, credential.id)),
                            columns: { payload: true },
                          });
                          const quote = v.safeParse(OfframpQuote, row?.payload);
                          const receivers = quote.success
                            ? (settlements[
                                quote.output.sender
                                  ? entityOf(quote.output.currency)
                                  : offramps[quote.output.currency].group
                              ] ?? [])
                            : [];
                          const assets = outgoing
                            .filter(({ args: { receiver } }) =>
                              receivers.some((settlement) => isAddressEqual(settlement, receiver)),
                            )
                            .reduce((total, { args: { assets: withdrawn } }) => total + withdrawn, 0n);
                          if (!quote.success || assets === 0n) {
                            span.setAttribute("offramp.outcome", "unquoted");
                            captureException(new Error("usdc sent to settlement without offramp quote"), {
                              level: "error",
                              contexts: { offramp: { id: offrampId, account: sender, transaction: hash } },
                            });
                            return;
                          }
                          const { currency, usdc, to, holder, tin, sender: payer } = quote.output;
                          const giveBack = async () => {
                            const existing = await manteca.getOfframp(offrampId);
                            if (existing) {
                              span.setAttribute("offramp.outcome", "executed");
                              captureException(new Error("offramp refused while manteca pays it"), {
                                level: "warning",
                                contexts: { offramp: { id: offrampId, account: sender, transaction: hash } },
                              });
                              await database
                                .update(transactions)
                                .set({
                                  payload: sql`(${transactions.payload} - 'rejected') || jsonb_build_object('status', CASE WHEN ${transactions.payload}->>'status' = 'COMPLETED' THEN 'COMPLETED' ELSE ${existing.status === "COMPLETED" || existing.status === "CANCELLED" ? existing.status : "ACTIVE"} END)`,
                                })
                                .where(eq(transactions.id, offrampId));
                              return;
                            }
                            const refund = await refundOfframp(manteca, offrampId, sender, assets, currency);
                            const [stored] = await database
                              .update(transactions)
                              .set({
                                payload: sql`${transactions.payload} || ${JSON.stringify(refund instanceof Error ? { support: refund.message } : { refund: refund.id })}::jsonb`,
                              })
                              .where(and(eq(transactions.id, offrampId), sql`NOT ${transactions.payload} ? 'refund'`))
                              .returning({ id: transactions.id });
                            if (!stored) return;
                            if (refund instanceof Error) {
                              captureException(refund, {
                                level: "error",
                                fingerprint: ["offramp-refund-failed", refund.message],
                                contexts: {
                                  offramp: {
                                    id: offrampId,
                                    account: sender,
                                    assets: String(assets),
                                    refund: `refund-${offrampId}`,
                                  },
                                },
                              });
                            }
                            emit(redis, sender, "activity");
                            onesignal
                              .sendPushNotification({
                                userId: sender,
                                headings: t("Withdraw canceled"),
                                contents:
                                  refund instanceof Error
                                    ? t("Contact support to recover your funds.")
                                    : t("{{amount}} USDC is on its way back to your account.", {
                                        amount: f(formatUnits(assets, 6)),
                                      }),
                                idempotencyKey: v5(`https://exact.ly/offramp/${offrampId}/rejected`, v5.URL),
                              })
                              .catch((error_: unknown) => captureException(error_, { level: "error" }));
                            if (refund instanceof Error && refund.message === "no funds") {
                              await topUpOfframp(manteca, offrampId, sender, assets, currency);
                            }
                          };
                          if (
                            v.is(
                              v.object({ operation: v.literal(args.userOpHash), rejected: v.string() }),
                              row?.payload,
                            )
                          ) {
                            span.setAttribute("offramp.outcome", "rejected");
                            if (!("refund" in row.payload) && !("support" in row.payload)) await giveBack();
                            return;
                          }
                          const retried = v.is(v.object({ operation: v.literal(args.userOpHash) }), row?.payload);
                          const { exchange, network } = offramps[currency];
                          const [claimed] = await database
                            .update(transactions)
                            .set({
                              hashes: [hash],
                              payload: sql`'{"status":"ACTIVE"}'::jsonb || ${transactions.payload} || ${JSON.stringify({ provider: "manteca", operation: args.userOpHash, assets: String(assets) })}::jsonb || CASE WHEN ${transactions.payload} ? 'operation' THEN '{}'::jsonb ELSE jsonb_build_object('quote', (${transactions.payload}->>'price')::numeric) END`,
                            })
                            .where(
                              and(
                                eq(transactions.id, offrampId),
                                or(
                                  sql`cardinality(${transactions.hashes}) = 0`,
                                  sql`(${transactions.payload}->>'operation' = ${args.userOpHash} AND NOT ${transactions.payload} ? 'rejected')`,
                                ),
                              ),
                            )
                            .returning({ priceCode: sql<string>`${transactions.payload}->>'priceCode'` });
                          if (!claimed) {
                            span.setAttribute("offramp.outcome", "repeated");
                            captureException(new Error("offramp withdrawn twice"), {
                              level: "error",
                              contexts: {
                                offramp: { id: offrampId, account: sender, transaction: hash, assets: String(assets) },
                              },
                            });
                            return;
                          }
                          emit(redis, sender, "activity");
                          const ramp: Parameters<typeof manteca.createOfframp>[0] = {
                            externalId: offrampId,
                            userAnyId: sender.replace("0x", ""),
                            asset: "USDC",
                            against: currency,
                            assetAmount: formatUnits(assets, 6),
                            skipDeposit: true,
                            disallowBalance: true,
                            ...(tin !== undefined && {
                              originDeclaration: {
                                ownerCategory: "NON_VASP", // cspell:ignore VASP
                                type: "SELF_CUSTODY",
                                holder: { personType: "REAL", isNational: true, legalId: tin },
                              },
                            }),
                            destination: { address: to, network },
                            ...(payer && {
                              sender: { legalIdNationality: exchange, ...payer },
                              recipient: { legalIdNationality: exchange },
                            }),
                          };
                          let overlapped = false;
                          const create = async (order: typeof ramp) => {
                            const current = await database.query.transactions.findFirst({
                              where: eq(transactions.id, offrampId),
                              columns: { payload: true },
                            });
                            if (v.is(v.object({ rejected: v.string() }), current?.payload)) {
                              if (!("refund" in current.payload) && !("support" in current.payload)) {
                                throw new Error("offramp refund pending");
                              }
                              overlapped = true;
                              return;
                            }
                            await manteca.createOfframp(order);
                          };
                          await (retried ? manteca.getOfframp(offrampId) : Promise.resolve(null))
                            .then(async (existing) => {
                              if (existing) return;
                              const found = await manteca.getDestination(to, exchange);
                              if (
                                !found?.recipientName ||
                                words(found.recipientName).join(" ") !== words(holder.name ?? "").join(" ") ||
                                found.recipientLegalId?.replaceAll(/\*+/g, "*") !==
                                  holder.legalId?.replaceAll(/\*+/g, "*")
                              ) {
                                if (await manteca.getOfframp(offrampId)) return;
                                throw new Error("invalid destination");
                              }
                              const market = async () => {
                                span.setAttribute("offramp.price", "market");
                                await database
                                  .update(transactions)
                                  .set({ payload: sql`${transactions.payload} - 'quote'` })
                                  .where(eq(transactions.id, offrampId));
                                await create(ramp);
                              };
                              if (assets > (parseUnits(usdc, 8) + 99n) / 100n) return market();
                              return create({ ...ramp, priceCode: claimed.priceCode }).then(
                                () => undefined,
                                (error: unknown) => {
                                  if (!(error instanceof Error && error.message === "expired lock")) throw error;
                                  return market();
                                },
                              );
                            })
                            .then(
                              () => span.setAttribute("offramp.outcome", overlapped ? "rejected" : "executed"),
                              async (error: unknown) => {
                                if (
                                  !(
                                    error instanceof Error &&
                                    [
                                      "blocked uif",
                                      "invalid destination",
                                      "invalid order size",
                                      "third party refused",
                                    ].includes(error.message)
                                  )
                                ) {
                                  throw error;
                                }
                                const reason = error.message;
                                span.setAttribute("offramp.outcome", "rejected");
                                captureException(error, {
                                  level: "error",
                                  fingerprint: ["offramp-not-executed", reason],
                                  tags: { reason },
                                  contexts: {
                                    offramp: {
                                      id: offrampId,
                                      account: sender,
                                      transaction: hash,
                                      assets: String(assets),
                                    },
                                  },
                                });
                                const [refused] = await database
                                  .update(transactions)
                                  .set({
                                    payload: sql`${transactions.payload} || ${JSON.stringify({ rejected: reason, status: "CANCELLED" })}::jsonb`,
                                  })
                                  .where(
                                    and(
                                      eq(transactions.id, offrampId),
                                      sql`${transactions.payload}->>'status' = 'ACTIVE'`,
                                    ),
                                  )
                                  .returning({
                                    held: sql<boolean>`jsonb_array_length(coalesce(${transactions.payload}->'waiting', '[]'::jsonb)) > 0`,
                                  });
                                if (!refused) {
                                  const current = await database.query.transactions.findFirst({
                                    where: eq(transactions.id, offrampId),
                                    columns: { payload: true },
                                  });
                                  if (
                                    v.is(v.object({ rejected: v.string() }), current?.payload) &&
                                    !("refund" in current.payload) &&
                                    !("support" in current.payload)
                                  ) {
                                    throw new Error("offramp refund pending");
                                  }
                                  return;
                                }
                                if (refused.held) {
                                  await recoverFiat(
                                    database,
                                    manteca,
                                    credential.id,
                                    sender.replace("0x", ""),
                                    undefined,
                                    undefined,
                                    onesignal,
                                  ).catch((error_: unknown) =>
                                    captureException(error_, {
                                      level: "error",
                                      contexts: { offramp: { id: offrampId, account: sender } },
                                    }),
                                  );
                                }
                                await giveBack();
                              },
                            );
                        },
                      ).catch((error: unknown) => {
                        failures.push(error);
                        captureException(error, { level: "error", contexts: { offramp: { id: offrampId, hash } } });
                      });
                    }
                    continue;
                  }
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
      return c.json({}, failures.length > 0 ? 500 : 200);
    },
  );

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
      data,
      held,
      id,
      manager,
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

    const processProposal = () =>
      withScope((scope) => {
        scope.setUser({ id: account });
        scope.setContext("proposal", {
          account,
          nonce: Number(nonce),
          proposalType: ProposalType[proposalType],
          retryCount,
        });
        const skipNonce = async () =>
          wallet.exaSend(
            { name: "exa.nonce", op: "exa.nonce", attributes: { account } },
            {
              address: account,
              functionName: "setProposalNonce",
              args: [nonce + 1n],
              abi: [...exaPluginAbi, ...upgradeableModularAccountAbi, ...proposalManagerAbi],
            },
            { ignore: ["NonceTooLow()"] },
          );
        const holder = `${manager}:${nonce}`;
        let bound: string | undefined;
        let rate: number | undefined;
        let currency: string | undefined;
        let sent: Hash | undefined;
        async function release() {
          if (bound === undefined) return;
          const own = bound;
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
          const own = bound;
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
                  const external = !isAddressEqual(manager, proposalManagerAddress);
                  if (external) {
                    const plugins = await publicClient.readContract({
                      address: account,
                      functionName: "getInstalledPlugins",
                      abi: upgradeableModularAccountAbi,
                    });
                    const managers = await Promise.all(
                      plugins.map((plugin) =>
                        publicClient
                          .readContract({ address: plugin, functionName: "proposalManager", abi: exaPluginAbi })
                          .catch((error: unknown) => {
                            if (
                              error instanceof BaseError &&
                              error.walk(
                                (cause) =>
                                  cause instanceof ExecutionRevertedError ||
                                  (cause instanceof ContractFunctionZeroDataError && Date.now() >= deadline),
                              )
                            )
                              return;
                            throw error;
                          }),
                      ),
                    );
                    if (!managers.some((installed) => installed !== undefined && isAddressEqual(installed, manager)))
                      return "unmanaged";
                  }
                  const next = await publicClient.readContract({
                    address: manager,
                    functionName: "nonces",
                    abi: proposalManagerAbi,
                    args: [account],
                  });
                  if (next > nonce) return;
                  if (next < nonce) {
                    if (external) return Date.now() < deadline ? "hold" : "stalled";
                    if (held && Date.now() < deadline) return "hold";
                    const pending = await publicClient.readContract({
                      address: exaPreviewerAddress,
                      functionName: "pendingProposals",
                      abi: exaPreviewerAbi,
                      args: [account],
                    });
                    for (const idle of pending.filter((queued) => queued.nonce < nonce)) {
                      await scheduleProposal(
                        v.parse(Proposal, {
                          ...idle.proposal,
                          timestamp: Number(idle.proposal.timestamp),
                          nonce: idle.nonce,
                          account,
                          held: true,
                          unlock: idle.unlock,
                          retryCount: retryCount + 1,
                        }),
                      );
                    }
                    return "hold";
                  }
                  checkable = true;
                  if (proposalType === ProposalType.Redeem || !isAddressEqual(market, marketUSDCAddress))
                    return "asset";
                  const deposit = rows
                    .map(({ id: synthetic, payload }) => {
                      const quote = v.parse(Quote, payload);
                      return { synthetic, at: quote.at, expireAt: quote.expireAt };
                    })
                    .filter(({ at }) => at < timestamp)
                    .toSorted((a, b) => b.expireAt - a.expireAt || (b.synthetic > a.synthetic ? 1 : -1))
                    .at(0);
                  if (!deposit) return "unbound";
                  span.setAttribute("ramp.id", deposit.synthetic);
                  bound = deposit.synthetic;
                  const read = async (
                    attempt: number,
                  ): Promise<"unavailable" | Awaited<ReturnType<typeof manteca.getOfframp>>> => {
                    try {
                      return await manteca.getOfframp(deposit.synthetic);
                    } catch (error: unknown) {
                      captureException(error, { level: "warning", fingerprint: ["offramp-check", "{{ default }}"] });
                      if (error instanceof Error && error.message === "unexpected manteca response") return null;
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
              if (check === "unmanaged" || check === "stalled") {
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
                : wallet.exaSend(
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
                        reason === "NonceTooLow()" || reason === "NoProposal()"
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
              if (proposalType === ProposalType.Withdraw || proposalType === ProposalType.Redeem) {
                if (market.toLowerCase() === marketWETHAddress.toLowerCase()) {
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
                    contexts: { proposal: { account, market, nonce: Number(nonce), hash: receipt?.transactionHash } },
                  });
                }
                if (check === "ok") return redis.zrem("proposals", message);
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
                          `https://exact.ly/proposal/${chain.id}/${proposalManagerAddress}/${account}/${nonce}`,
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
                const pendingProposals = await publicClient.readContract({
                  address: exaPreviewerAddress,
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
                const pendingProposals = await publicClient.readContract({
                  address: exaPreviewerAddress,
                  functionName: "pendingProposals",
                  abi: exaPreviewerAbi,
                  args: [account],
                });
                const pending = pendingProposals.find((queued) => queued.nonce === nonce);
                let nextUnlock = pending?.unlock;
                if (!nextUnlock) {
                  const latest = await publicClient.getBlock();
                  nextUnlock = latest.timestamp + 1n;
                }
                await scheduleProposal({ ...proposal, retryCount: retryCount + 1, unlock: nextUnlock });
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
                  if (skipped) return redis.zrem("proposals", message);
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

    setTimeout(Math.max(0, (Number(unlock) + 10) * 1000 - Date.now()))
      .then(() => {
        const mutex = mutexes.get(account) ?? createMutex(account);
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
                  if (!mutex.isLocked()) mutexes.delete(account);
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
              error.cause instanceof EstimateGasExecutionError &&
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

  return { app, ready };
}

const isTerminalWithdrawReason = (reason: string) =>
  reason === "InsufficientAccountLiquidity()" ||
  reason === "RuntimeValidationFunctionMissing(0x3ccfd60b)" ||
  (reason.startsWith("PreExecHookReverted(") &&
    reason.endsWith(`,${encodeErrorResult({ errorName: "NoProposal", abi: proposalManagerAbi })})`));

function unlessReverted(error: unknown) {
  if (
    !(error instanceof BaseError) ||
    error.walk((cause) => cause instanceof ContractFunctionZeroDataError || cause instanceof ExecutionRevertedError) ===
      null
  ) {
    throw error;
  }
}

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

const LOOKUP_BATCH = 100;
const FOREIGN_TTL = 5 * 60_000;

async function initializedAccounts(accounts: string[], blockNumber?: number) {
  if (accounts.length === 0) return [];
  const toBlock = blockNumber === undefined ? undefined : BigInt(blockNumber);
  if (toBlock !== undefined && (await publicClient.getBlockNumber({ cacheTime: 0 })) < toBlock) {
    throw new Error("rpc behind block");
  }
  const batches = Array.from({ length: Math.ceil(accounts.length / LOOKUP_BATCH) }, (_, index) =>
    accounts.slice(index * LOOKUP_BATCH, (index + 1) * LOOKUP_BATCH),
  );
  return Promise.allSettled(
    batches.map(async (batch) => {
      const logs = await publicClient.getLogs({
        address: [...factories.versions, ...factories.legacy],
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

function discoverEmitters(chainId: number) {
  const legacy = legacyEmitters[chainId] ?? { factories: [], plugins: [] };
  return Promise.all(
    [...new Set([...factories.versions, ...factories.legacy, ...legacy.factories])].map((factory) =>
      publicClient
        .readContract({ address: factory, abi: exaAccountFactoryAbi, functionName: "EXA_PLUGIN" })
        .catch(unlessReverted),
    ),
  )
    .then((plugins) =>
      Promise.all(
        [...new Set([...plugins.filter((plugin) => plugin !== undefined), ...legacy.plugins])].map(async (plugin) => [
          plugin,
          await publicClient
            .readContract({ address: plugin, abi: exaPluginAbi, functionName: "proposalManager" })
            .catch(unlessReverted),
        ]),
      ),
    )
    .then(
      (addresses) =>
        new Set(
          [exaPluginAddress, proposalManagerAddress, ...addresses.flat()]
            .filter((address) => address !== undefined)
            .map((address) => v.parse(Address, address))
            .toSorted(),
        ),
    );
}

const withdrawTopic = toEventSelector(getAbiItem({ abi: marketAbi, name: "Withdraw" }));
const borrowTopic = toEventSelector(getAbiItem({ abi: marketAbi, name: "BorrowAtMaturity" }));
function decoded<T>(decode: () => T): T[] {
  try {
    return [decode()];
  } catch (error) {
    if (error instanceof DecodeLogTopicsMismatch || error instanceof DecodeLogDataMismatch) return [];
    throw error;
  }
}

const proposalNonceSetTopic = toEventSelector(getAbiItem({ abi: proposalManagerAbi, name: "ProposalNonceSet" }));
const proposalsQuery = logsQuery(
  [],
  `"0x4cf7794d9c19185f7d95767c53e511e2e67ae50f68ece9c9079c6ae83403a3e7" # Proposed
            "0x0c652a21d96e4efed065c3ef5961e4be681be99b95dd55126669ae9be95767e0" # Proposed (legacy)
            "${proposalNonceSetTopic}" # ProposalNonceSet`,
);
const outflowsQuery = logsQuery(
  [marketUSDCAddress],
  `"${withdrawTopic}" # Withdraw
            "${borrowTopic}" # BorrowAtMaturity`,
);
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
async function initializeAlchemy(alchemy: ReturnType<typeof createAlchemy>, signingKeys: Set<string>) {
  const hooks = await alchemy
    .getWebhooks()
    .then((webhooks) =>
      webhooks.filter(
        ({ is_active, name, network, webhook_type }) =>
          is_active && name === blockName && network === chain.alchemyNetwork && webhook_type === "GRAPHQL",
      ),
    );
  const [url] = hooks[0]?.webhook_url.split("?") ?? [];
  if (!url) throw new Error("missing block webhook");
  for (const { signing_key } of hooks) signingKeys.add(signing_key);
  const subscriptions = [proposalsQuery, outflowsQuery].map((query) => ({
    query,
    search: `?query=${createHash("sha256").update(query).digest("hex")}`,
  }));
  const subscribed = (webhookUrl: string) => subscriptions.some(({ search }) => webhookUrl.endsWith(search));
  const created = await Promise.allSettled(
    subscriptions
      .filter(({ search }) => !hooks.some(({ webhook_url }) => webhook_url.endsWith(search)))
      .map(async ({ query, search }) => {
        const webhook = await alchemy.createWebhook({
          name: blockName,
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
    return;
  }
  const stale = hooks.filter(
    ({ webhook_url: current }, index) =>
      !subscribed(current) ||
      hooks.findIndex(({ webhook_url }) => webhook_url.split("?")[1] === current.split("?")[1]) !== index,
  );
  const results = await Promise.allSettled(stale.map(({ id }) => alchemy.deleteWebhook(id)));
  const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failure) captureException(failure.reason, { level: "warning" });
}

const Proposal = v.pipe(
  v.object({
    account: Address,
    amount: v.bigint(),
    data: Hex,
    held: v.optional(v.boolean(), false),
    manager: v.optional(Address, proposalManagerAddress),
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
