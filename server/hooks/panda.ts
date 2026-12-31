import { vValidator } from "@hono/valibot-validator";
import { SENTRY_OP } from "@sentry/conventions/attributes";
import { dynamicSamplingContextToSentryBaggageHeader, getDynamicSamplingContextFromClient } from "@sentry/core";
import {
  captureException,
  captureMessage,
  continueTrace,
  getActiveSpan,
  getClient,
  getSpanStatusFromHttpCode,
  setContext,
  setTag,
  setUser,
  startSpan,
} from "@sentry/node";
import { E_TIMEOUT } from "async-mutex";
import createDebug from "debug";
import { and, arrayOverlaps, eq, inArray, ne, sql } from "drizzle-orm";
import { Hono } from "hono";
import { setTimeout } from "node:timers/promises";
import { v5 } from "uuid";
import * as v from "valibot";
import {
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  decodeEventLog,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  erc20Abi,
  getContractError,
  InternalRpcError,
  isAddressEqual,
  keccak256,
  maxUint256,
  padHex,
  RawContractError,
  toBytes,
  toFunctionSelector,
  withRetry,
  zeroHash,
  type LocalAccount,
} from "viem";

import {
  auditorAbi,
  auditorAddress,
  exaPluginAbi,
  exaPluginAddress,
  exaPreviewerAbi,
  exaPreviewerAddress,
  factories,
  issuerCheckerAbi,
  issuerCheckerAddress,
  issuerCheckerPreviewerCode,
  marketAbi,
  marketUSDCAddress,
  proposalManagerAbi,
  upgradeableModularAccountAbi,
  usdcAddress,
} from "@exactly/common/generated/chain";
import MIN_BORROW_INTERVAL from "@exactly/common/MIN_BORROW_INTERVAL";
import ProposalType from "@exactly/common/ProposalType";
import revertReason from "@exactly/common/revertReason";
import { Address, type Hash, type Hex } from "@exactly/common/validation";
import { MATURITY_INTERVAL, splitInstallments } from "@exactly/lib";

import { cards, credentials, transactions } from "../database/schema";
import t, { f } from "../i18n";
import { emit } from "../utils/events";
import {
  acquireMutex,
  claimMutex,
  collectors,
  createMutex,
  declineKey,
  declineMessage,
  declineMutex,
  E_DECLINED,
  getMutex,
  markup,
  Payload,
  signIssuerOp,
  TransactionPayload,
  type Transaction,
} from "../utils/panda";
import publicClient from "../utils/publicClient";
import revertFingerprint from "../utils/revertFingerprint";
import { session } from "../utils/sardine";
import { tenant } from "../utils/segment";
import ServiceError from "../utils/ServiceError";
import traceClient, { type CallFrame } from "../utils/traceClient";
import validatorHook from "../utils/validatorHook";
import verifySignature from "../utils/verifySignature";
import createWallet from "../utils/wallet";
import { name as hookName } from "../workers/hook/job";
import { name as refundName } from "../workers/refund/job";

import type * as schema from "../database/schema";
import type createOnesignal from "../utils/onesignal";
import type createPanda from "../utils/panda";
import type createSardine from "../utils/sardine";
import type {
  EntryCard,
  EntryCardHolder,
  EntryPan,
  RiskTransaction,
  TerminalOperator,
  TerminalType,
} from "../utils/sardine";
import type createSegment from "../utils/segment";
import type createHook from "../workers/hook/queue";
import type createRefund from "../workers/refund/queue";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { UnofficialStatusCode } from "hono/utils/http-status";
import type { Redis } from "ioredis";

const debug = createDebug("exa:panda");
Object.assign(debug, { inspectOpts: { depth: undefined } });

export default function hook({
  database,
  issuer,
  onesignal,
  panda,
  redis,
  refund,
  sardine,
  segment,
  settler,
  webhook,
  webhookKey,
}: {
  database: Database;
  issuer: LocalAccount;
  onesignal: ReturnType<typeof createOnesignal>;
  panda: ReturnType<typeof createPanda>;
  redis: Redis;
  refund: ReturnType<typeof createRefund>;
  sardine: ReturnType<typeof createSardine>;
  segment: ReturnType<typeof createSegment>;
  settler: LocalAccount;
  webhook: ReturnType<typeof createHook>;
  webhookKey: string;
}) {
  const keys = v.parse(v.array(v.pipe(v.string(), v.trim(), v.nonEmpty("panda webhooks"))), webhookKey.split(","));
  const wallet = createWallet(settler);
  const discovered = publicClient.readContract({
    address: exaPreviewerAddress,
    functionName: "discover",
    args: [factories.versions],
    abi: exaPreviewerAbi,
  });
  const overrides = discovered.then(({ issuerCheckers, plugins }) => {
    const slot = keccak256(
      encodeAbiParameters(
        [{ type: "address" }, { type: "bytes32" }],
        [
          exaPreviewerAddress,
          keccak256(
            encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [keccak256(toBytes("KEEPER_ROLE")), 0n]),
          ),
        ],
      ),
    );
    const value = encodeAbiParameters([{ type: "uint256" }], [1n]);
    return [
      ...[...new Set([...plugins, exaPluginAddress])].map((address) => ({ address, stateDiff: [{ slot, value }] })),
      ...[...new Set([...issuerCheckers, issuerCheckerAddress])].map((address) => ({
        address,
        code: issuerCheckerPreviewerCode,
      })),
    ];
  });
  const app = new Hono().post(
    "/",
    vValidator("header", v.object({ signature: v.string() }), async (r, c) => {
      if (!r.success) return c.text("bad request", 400);
      const payload = await c.req.arrayBuffer();
      if (keys.some((signingKey) => verifySignature({ ...r.output, signingKey, payload }))) return;
      return c.text("unauthorized", 401);
    }),
    vValidator("json", Payload, validatorHook({ code: "bad panda", status: 400, debug })),
    (c, next) => {
      const payload = c.req.valid("json");
      const client = getClient();
      if (payload.resource !== "transaction" || !client) return next();
      const hash = keccak256(toBytes(payload.body.id ?? payload.id));
      const traceId = hash.slice(2, 34);
      return continueTrace(
        {
          sentryTrace: `${traceId}-${hash.slice(34, 50)}`,
          baggage: dynamicSamplingContextToSentryBaggageHeader({
            ...getDynamicSamplingContextFromClient(traceId, client),
            sample_rand: String(Number.parseInt(hash.slice(-13), 16) / 2 ** 52),
          }),
        },
        () =>
          startSpan({ name: `panda.tx.${payload.action}`, op: `panda.tx.${payload.action}` }, async (span) => {
            await next();
            span.setStatus(getSpanStatusFromHttpCode(c.res.status));
          }),
      );
    },
    async (c) => {
      const payload = c.req.valid("json");
      getActiveSpan()?.setAttributes({ "panda.event": payload.id, "panda.transaction": payload.body.id });
      setTag("panda.resource", payload.resource);
      setTag("panda.action", payload.action);
      const jsonBody = await c.req.json(); // eslint-disable-line @typescript-eslint/no-unsafe-assignment
      setContext("panda", jsonBody); // eslint-disable-line @typescript-eslint/no-unsafe-argument
      getActiveSpan()?.setAttribute(SENTRY_OP, `panda.${payload.resource}.${payload.action}`);

      if (payload.resource !== "transaction") {
        if (payload.resource === "dispute") return c.json({ code: "ok" });
        if (payload.resource === "company") {
          const { applicationStatus } = payload.body;
          try {
            const accounts = await panda.getCompanyUsers(payload.body.id).then((users) =>
              users.flatMap(({ walletAddress }) => {
                const account = v.safeParse(Address, walletAddress);
                return account.success ? [account.output] : [];
              }),
            );
            for (const account of accounts) emit(redis, account, "kyc");
            if (applicationStatus && accounts.length > 0) {
              for (const credential of await database.query.credentials.findMany({
                columns: { account: true, salt: true, source: true },
                where: inArray(credentials.account, accounts),
              })) {
                segment.track({
                  userId: v.parse(Address, credential.account),
                  event: "CompanyApplicationUpdated",
                  messageId: v5(
                    `https://exact.ly/panda-company/${payload.body.id}/${applicationStatus}/${credential.account}`,
                    v5.URL,
                  ),
                  properties: { source: credential.source, status: applicationStatus, tenant: tenant(credential.salt) },
                });
              }
            }
          } catch (error: unknown) {
            captureException(error, { level: "error" });
            if (
              applicationStatus &&
              !(error instanceof v.ValiError) &&
              !(error instanceof ServiceError && error.status < 500 && ![408, 429].includes(error.status))
            ) {
              return c.json({ code: "unexpected error" }, 569 as UnofficialStatusCode);
            }
          }
          return c.json({ code: "ok" });
        }
        const pandaId =
          payload.resource === "card"
            ? payload.action === "updated"
              ? payload.body.userId
              : payload.body.card.userId
            : payload.body.id;
        let account: Address | undefined;
        if (pandaId) {
          const user = await database.query.credentials.findFirst({
            columns: { account: true },
            where: eq(credentials.pandaId, pandaId),
          });
          if (user) {
            account = v.parse(Address, user.account);
            setUser({ id: account });
          }
          if (payload.resource !== "card" || payload.action !== "notification") {
            if (!user) return c.json({ code: "user not found" }, 404);
            if (payload.resource === "user") {
              getActiveSpan()?.setAttribute("panda.application", payload.body.applicationStatus);
              emit(redis, v.parse(Address, user.account), "kyc");
            }
            try {
              await webhook.enqueue({ account: v.parse(Address, user.account) }, payload.id);
            } catch (error: unknown) {
              captureException(error, {
                level: "error",
                tags: { queue: hookName, job: hookName },
                extra: { id: payload.id },
              });
              return c.json(
                { code: error instanceof Error ? error.message : String(error) },
                569 as UnofficialStatusCode,
              );
            }
          }
        }
        if (payload.resource === "card" && payload.action === "updated" && payload.body.status === "canceled") {
          const card = await database.query.cards.findFirst({
            columns: { id: true },
            where: eq(cards.id, payload.body.id),
            with: { credential: { columns: { account: true, source: true } } },
          });
          if (card) {
            const [deleted] = await database
              .update(cards)
              .set({ status: "DELETED" })
              .where(and(eq(cards.id, card.id), ne(cards.status, "DELETED")))
              .returning({ id: cards.id });
            if (deleted) {
              segment.track({
                userId: v.parse(Address, card.credential.account),
                event: "CardDeleted",
                properties: { source: card.credential.source },
              });
            }
          }
        }
        if (account && payload.resource === "card" && payload.action !== "notification") emit(redis, account, "card");
        return c.json({ code: "ok" });
      }

      setTag("panda.status", payload.body.spend.status);
      getActiveSpan()?.setAttribute(SENTRY_OP, `panda.tx.${payload.action}`);

      switch (payload.action) {
        case "requested": {
          const card = await database.query.cards.findFirst({
            columns: { mode: true, status: true },
            where: eq(cards.id, payload.body.spend.cardId),
            with: { credential: { columns: { account: true, id: true, source: true } } },
          });
          if (!card) {
            return c.json({ code: "card not found", rejectionCode: "UNKNOWN" }, 404);
          }

          const account = v.parse(Address, card.credential.account);
          setUser({ id: account });

          if (card.status === "FROZEN") {
            trackAuthorizationRejected(account, payload, card.mode, card.credential.source, "frozen-card", segment);

            await reject(payload, jsonBody, "frozenCard");

            return c.json({ code: "frozen card", rejectionCode: "NOT_PERMITTED" }, 403 as UnofficialStatusCode);
          }

          if (card.status !== "ACTIVE") {
            trackAuthorizationRejected(account, payload, card.mode, card.credential.source, "card-not-active", segment);
            return c.json({ code: "card not active", rejectionCode: "NOT_PERMITTED" }, 403);
          }
          const assess = async () => {
            try {
              return await sardine.risk({
                sessionKey:
                  (await within(redis.get(session(card.credential.id)), "session read timeout").catch(
                    (error: unknown) => {
                      captureException(error, { level: "error" });
                      return null;
                    },
                  )) ??
                  payload.body.id ??
                  payload.id,
                customerId: card.credential.id,
                transaction: {
                  id: payload.body.id ?? payload.id,
                  currencyCode: "USD",
                  amount: Math.abs(payload.body.spend.amount) / 100,
                  originalCurrencyCode:
                    payload.body.spend.amount < 0 && payload.body.spend.localAmount === payload.body.spend.amount
                      ? "USD"
                      : payload.body.spend.localCurrency.toUpperCase(),
                  originalAmount: Math.abs(payload.body.spend.localAmount) / 100,
                  type: payload.body.spend.amount < 0 ? "return" : "purchase",
                  merchant: {
                    mcc: payload.body.spend.merchantCategoryCode,
                    name: payload.body.spend.merchantName,
                    ...(payload.body.spend.merchantId && { id: payload.body.spend.merchantId }),
                    ...(payload.body.spend.merchantCategory && {
                      mccDescription: payload.body.spend.merchantCategory.slice(0, 100),
                    }),
                  },
                  address: {
                    countryCode: payload.body.spend.merchantCountry,
                    ...(payload.body.spend.merchantCity && { city: payload.body.spend.merchantCity }),
                  },
                  status: "pending",
                  ...cardEntry(payload.body.spend),
                },
                card: { id: payload.body.spend.cardId },
                ...(payload.body.spend.authorizationMethod && {
                  customString: { authorizationMethod: payload.body.spend.authorizationMethod },
                }),
              });
            } catch (error) {
              captureException(error, { level: "error" });
              return {
                status: error instanceof Error && error.name === "TimeoutError" ? "timeout" : "error",
                level: "unknown",
                score: 0,
                amlLevel: undefined,
              };
            }
          };

          if (payload.body.spend.amount < 0) {
            startSpan({ name: "assess risk", op: "tx.risk.refund" }, async (span) => {
              const assessment = await assess();
              span.setAttributes({
                "exa.level": assessment.level,
                "exa.score": assessment.score,
                "exa.status": assessment.status,
                "exa.aml": assessment.amlLevel,
              });
              if (assessment.level === "high" || assessment.level === "very_high") {
                captureException(new Error("high risk refund"), { level: "error" });
              }
            }).catch((error: unknown) => captureException(error, { level: "error" }));
            return c.json({ code: "ok" });
          }
          const mutex = getMutex(account) ?? createMutex(account);
          const transactionId = payload.body.id;
          let release: () => void;
          try {
            release = await startSpan({ name: "acquire mutex", op: "panda.mutex" }, () =>
              acquireMutex(
                mutex,
                transactionId ?? payload.id,
                transactionId === undefined
                  ? undefined
                  : () =>
                      isCreated(database, transactionId, payload.body.spend.cardId).catch((error: unknown) => {
                        captureException(error, { level: "error" });
                        return null;
                      }),
              ),
            );
          } catch (error: unknown) {
            if (error === E_DECLINED) {
              trackAuthorizationRejected(account, payload, card.mode, card.credential.source, "declined", segment);
              return c.json({ code: "declined", rejectionCode: "UNKNOWN" }, 554 as UnofficialStatusCode);
            }
            if (error === E_TIMEOUT) {
              captureException(error, { level: "fatal", tags: { unhandled: true } });
              trackAuthorizationRejected(account, payload, card.mode, card.credential.source, "mutex-timeout", segment);
              return c.json({ code: "mutex timeout", rejectionCode: "UNKNOWN" }, 554 as UnofficialStatusCode);
            }
            trackAuthorizationRejected(account, payload, card.mode, card.credential.source, "unknown-error", segment);
            throw error;
          }
          setContext("mutex", { locked: mutex.isLocked() });

          try {
            const { amount, call, transaction } = await prepareCollection(
              card,
              payload,
              database,
              issuer,
              panda,
              wallet,
              true,
            );
            const authorize = async () => {
              if (payload.body.id) {
                await within(redis.set(`mode:${payload.body.id}`, card.mode, "EX", 4_838_400), "mode write timeout");
              } else {
                release();
              }
              trackAuthorized(account, payload, card.mode, card.credential.source, segment);
              return c.json({ code: "ok" });
            };
            if (!transaction) {
              startSpan({ name: "assess risk", op: "tx.risk.verification" }, async (span) => {
                const assessment = await assess();
                span.setAttributes({
                  "exa.level": assessment.level,
                  "exa.score": assessment.score,
                  "exa.status": assessment.status,
                  "exa.aml": assessment.amlLevel,
                });
                if (assessment.level === "high" || assessment.level === "very_high") {
                  captureException(new Error("high risk verification"), { level: "error" });
                }
              }).catch((error: unknown) => captureException(error, { level: "error" }));
              release();
              return await authorize();
            }

            startSpan({ name: "assess risk", op: "tx.risk.authorization" }, async (span) => {
              const assessment = await assess();
              span.setAttributes({
                "exa.level": assessment.level,
                "exa.score": assessment.score,
                "exa.status": assessment.status,
                "exa.aml": assessment.amlLevel,
              });
              if (assessment.level === "high" || assessment.level === "very_high") {
                captureException(new Error("high risk authorization"), { level: "error" });
              }
            }).catch((error: unknown) => captureException(error, { level: "error" }));
            try {
              const trace = await startSpan({ name: "debug_traceCall", op: "tx.trace" }, async () =>
                traceClient.traceCall({
                  from: account,
                  to: exaPreviewerAddress,
                  data: transaction.data,
                  stateOverride: await overrides,
                }),
              );

              setContext("tx", { call, trace });
              if (trace.output) {
                release();
                const contractError = getContractError(new RawContractError({ data: trace.output }), {
                  abi: [
                    ...exaPluginAbi,
                    ...issuerCheckerAbi,
                    ...proposalManagerAbi,
                    ...upgradeableModularAccountAbi,
                    ...auditorAbi,
                    ...marketAbi,
                  ],
                  ...call,
                });
                trackAuthorizationRejected(
                  account,
                  payload,
                  card.mode,
                  card.credential.source,
                  contractError.shortMessage,
                  segment,
                );
                if (
                  contractError instanceof BaseError &&
                  contractError.cause instanceof ContractFunctionRevertedError
                ) {
                  switch (contractError.cause.data?.errorName) {
                    case "Panic":
                      if (
                        call.functionName !== "collectDebit" ||
                        contractError.cause.data.args?.[0] !== 0x11n ||
                        (await startSpan({ name: "query deposit", op: "exa.deposit" }, () =>
                          publicClient.readContract({
                            address: marketUSDCAddress,
                            abi: marketAbi,
                            functionName: "maxWithdraw",
                            args: [account],
                          }),
                        ).catch((error: unknown) => {
                          captureException(error, { level: "error" });
                          return maxUint256;
                        })) >= amount
                      ) {
                        break;
                      }
                    // falls through
                    case "InsufficientAccountLiquidity":
                      setContext("mutex", { locked: mutex.isLocked() });
                      trackAuthorizationRejected(
                        account,
                        payload,
                        card.mode,
                        card.credential.source,
                        "panda-error",
                        segment,
                      );
                      await reject(payload, jsonBody, "InsufficientAccountLiquidity");
                      return c.json(
                        { code: "InsufficientAccountLiquidity", rejectionCode: "INSUFFICIENT_FUNDS" },
                        557 as UnofficialStatusCode,
                      );
                    case "InsufficientLiquidity":
                      if (
                        await startSpan({ name: "query collateral", op: "exa.collateral" }, async () => {
                          const [marketMap, markets, pending] = await Promise.all([
                            publicClient.readContract({
                              address: auditorAddress,
                              abi: auditorAbi,
                              functionName: "accountMarkets",
                              args: [account],
                            }),
                            publicClient.readContract({
                              address: auditorAddress,
                              abi: auditorAbi,
                              functionName: "allMarkets",
                            }),
                            publicClient.readContract({
                              address: exaPreviewerAddress,
                              abi: exaPreviewerAbi,
                              functionName: "pendingProposals",
                              args: [account],
                            }),
                          ]);
                          return pending.some(
                            ({ proposal: { market, proposalType } }) =>
                              ![ProposalType.BorrowAtMaturity, ProposalType.RollDebt].includes(proposalType) &&
                              (marketMap &
                                (1n << BigInt(markets.findIndex((listed) => isAddressEqual(listed, market))))) ===
                                0n,
                          );
                        }).catch((error: unknown) => {
                          captureException(error, { level: "error" });
                          return true;
                        })
                      ) {
                        break;
                      }
                      setContext("mutex", { locked: mutex.isLocked() });
                      trackAuthorizationRejected(
                        account,
                        payload,
                        card.mode,
                        card.credential.source,
                        "panda-error",
                        segment,
                      );
                      await reject(payload, jsonBody, "InsufficientAccountLiquidity");
                      return c.json(
                        { code: "InsufficientAccountLiquidity", rejectionCode: "INSUFFICIENT_FUNDS" },
                        557 as UnofficialStatusCode,
                      );
                    case "Replay":
                      setContext("mutex", { locked: mutex.isLocked() });
                      trackAuthorizationRejected(
                        account,
                        payload,
                        card.mode,
                        card.credential.source,
                        "panda-error",
                        segment,
                      );
                      captureException(new Error("Replay"), { level: "error", tags: { unhandled: true } });
                      return c.json({ code: "Replay", rejectionCode: "UNKNOWN" }, 558 as UnofficialStatusCode);
                  }
                }
                captureException(contractError, {
                  contexts: { tx: { call, trace } },
                  fingerprint: revertFingerprint(contractError),
                });
                setContext("mutex", { locked: mutex.isLocked() });
                captureException(new Error("tx reverted"), { level: "error", tags: { unhandled: true } });
                return c.json({ code: "tx reverted", rejectionCode: "UNKNOWN" }, 550 as UnofficialStatusCode);
              }
              if (
                usdcTransfersToCollectors(trace).reduce(
                  (total, { topics, data }) =>
                    total + decodeEventLog({ abi: erc20Abi, eventName: "Transfer", topics, data }).args.value,
                  0n,
                ) !== amount
              ) {
                debug(`${payload.action}:${payload.body.spend.status}`, payload.body.id, "bad collection");
                captureException(new Error("bad collection"), {
                  level: "warning",
                  fingerprint: ["{{ default }}", "bad collection"],
                  contexts: { tx: { call, trace } },
                });
                release();
                setContext("mutex", { locked: mutex.isLocked() });
                trackAuthorizationRejected(account, payload, card.mode, card.credential.source, "panda-error", segment);
                captureException(new Error("bad collection"), { level: "error", tags: { unhandled: true } });
                await reject(payload, jsonBody, "bad collection");
                return c.json({ code: "bad collection", rejectionCode: "UNKNOWN" }, 551 as UnofficialStatusCode);
              }
              return await authorize();
            } catch (error: unknown) {
              captureException(error, { contexts: { tx: { call } } });
              release();
              setContext("mutex", { locked: mutex.isLocked() });
              trackAuthorizationRejected(account, payload, card.mode, card.credential.source, "panda-error", segment);
              captureException(new Error("unexpected error"), { level: "error", tags: { unhandled: true } });
              await reject(payload, jsonBody, "unexpected error");
              return c.json({ code: "unexpected error", rejectionCode: "UNKNOWN" }, 569 as UnofficialStatusCode);
            }
          } catch (error: unknown) {
            release();
            setContext("mutex", { locked: mutex.isLocked() });
            trackAuthorizationRejected(
              account,
              payload,
              card.mode,
              card.credential.source,
              "unexpected-error",
              segment,
            );
            captureException(error, { level: "error", tags: { unhandled: true } });

            await reject(payload, jsonBody, "unexpected error");

            return c.json({ code: "ouch", rejectionCode: "UNKNOWN" }, 569 as UnofficialStatusCode);
          }
        }
        case "completed":
        // falls through
        case "updated":
          if (
            payload.body.spend.status === "reversed" ||
            (payload.body.spend.status === "completed" &&
              (payload.body.spend.amount < 0 ||
                (payload.body.spend.authorizedAmount &&
                  payload.body.spend.amount < payload.body.spend.authorizedAmount)))
          ) {
            getActiveSpan()?.setAttribute(SENTRY_OP, "panda.tx.refund");
            const refundAmountUsd =
              (() => {
                if (payload.body.spend.status === "reversed") return -payload.body.spend.authorizationUpdateAmount;
                if (payload.body.spend.amount < 0) return -payload.body.spend.amount;
                if (!payload.body.spend.authorizedAmount) throw new Error("authorized amount not found");
                getActiveSpan()?.setAttribute(SENTRY_OP, "panda.tx.capture.partial");
                return payload.body.spend.authorizedAmount - payload.body.spend.amount;
              })() / 100;
            const refundAmount = Math.round(refundAmountUsd * 1e6);
            const card = await database.query.cards.findFirst({
              columns: { mode: true },
              where: eq(cards.id, payload.body.spend.cardId),
              with: { credential: { columns: { account: true } } },
            });
            if (!card) throw new Error("card not found");
            const account = v.parse(Address, card.credential.account);
            setUser({ id: account });
            if (payload.body.spend.status === "reversed" && payload.body.spend.amount <= 0) {
              await declineMutex(getMutex(account), payload.body.id);
            }
            if (
              payload.body.spend.status === "reversed" &&
              !(await database.query.transactions.findFirst({
                columns: { id: true },
                where: and(eq(transactions.id, payload.body.id), eq(transactions.cardId, payload.body.spend.cardId)),
              }))
            ) {
              return c.json({ code: "transaction not found" }, 553 as UnofficialStatusCode);
            }
            const timestamp = // TODO use update timestamp when provided
              Math.floor(new Date(payload.body.spend.authorizedAt).getTime() / 1000) -
              Number(BigInt(`0x${payload.id.replaceAll(/[^0-9a-f]/g, "")}`) % 3600n);

            if (payload.body.spend.signature) {
              await startSpan(
                {
                  name: "panda.signature",
                  op: "panda.signature",
                  attributes: {
                    "signature.account": account,
                    "signature.amount": String(-refundAmount),
                    "signature.timestamp": String(payload.body.spend.timestamp ?? 0),
                  },
                },
                async (span) => {
                  if (!payload.body.spend.signature) throw new Error("signature not found");
                  if (!payload.body.spend.timestamp) throw new Error("timestamp not found");
                  const valid = await panda.verifyPandaSignature(
                    {
                      account,
                      amount: -BigInt(refundAmount),
                      timestamp: payload.body.spend.timestamp,
                      signature: payload.body.spend.signature,
                    },
                    issuer,
                  );
                  span.setAttribute("signature.valid", valid);
                  if (!valid) captureException(new Error("invalid panda signature"), { level: "error" });
                },
              ).catch((error: unknown) => captureException(error, { level: "error" }));
            }

            try {
              await refund.enqueue(
                {
                  account,
                  amount: refundAmount,
                  signature: await signIssuerOp({ account, amount: -BigInt(refundAmount), timestamp }, issuer), // TODO replace with payload signature
                  timestamp,
                },
                payload.id,
              );
            } catch (error: unknown) {
              captureException(error, {
                level: "error",
                tags: { queue: refundName, job: refundName },
                extra: { id: payload.id },
              });
              return c.json(
                { code: error instanceof Error ? error.message : String(error) },
                569 as UnofficialStatusCode,
              );
            }
            return c.json({ code: "ok" });
          }
        // falls through
        case "created": {
          const card = await database.query.cards.findFirst({
            columns: { mode: true },
            where: eq(cards.id, payload.body.spend.cardId),
            with: { credential: { columns: { account: true, id: true, source: true } } },
          });
          if (!card) return c.json({ code: "card not found" }, 404);

          const account = v.parse(Address, card.credential.account);
          setUser({ id: account });

          if (payload.body.spend.status === "declined") {
            getActiveSpan()?.setAttributes({
              [SENTRY_OP]: "panda.tx.declined",
              ...(payload.body.spend.declinedReason && { "span.description": payload.body.spend.declinedReason }),
            });
            const mutex = getMutex(account);
            if (payload.action === "created") await declineMutex(mutex, payload.body.id);
            if (payload.action === "updated") await declineMutex(mutex, payload.body.id, (incremental) => incremental);
            setContext("mutex", { locked: mutex?.isLocked() });

            const provider = payload.body.spend.declinedReason === "" ? undefined : payload.body.spend.declinedReason;
            const webhookDeclined = declineKey(provider) === "webhook declined";
            const requested = webhookDeclined
              ? await database.query.transactions
                  .findFirst({
                    columns: { payload: true },
                    where: and(
                      eq(transactions.id, payload.body.id),
                      eq(transactions.cardId, payload.body.spend.cardId),
                    ),
                  })
                  .then((transaction) => getRequestedDeclineReason(transaction?.payload))
              : undefined;
            const raw = requested ?? provider;
            const mapped = declineMessage(raw);
            const accepted = await reject(payload, jsonBody, raw ?? "transaction declined");
            if (accepted && payload.action === "created") {
              if (requested === undefined && raw && !mapped) {
                captureMessage("unknown panda decline reason", {
                  level: "warning",
                  tags: { reason: raw },
                });
              }
              if (declineKey(provider) === "webhook timeout")
                captureMessage("panda webhook timeout", { level: "warning" });
              sendDeclinedNotification(
                account,
                payload.id,
                payload.body.spend,
                mapped ?? (requested === undefined ? raw : undefined) ?? "transaction declined",
                onesignal,
              ).catch((error: unknown) => captureException(error, { level: "error" }));
            }

            trackRejected(account, payload, card.mode, card.credential.source, segment);
            sardine
              .feedback({
                kind: "issuing",
                customer: { id: card.credential.id },
                transaction: { id: payload.body.id },
                feedback: {
                  type: "authorization",
                  status: webhookDeclined ? "issuer_declined" : "network_declined",
                  reason: raw ?? "unknown",
                },
              })
              .catch((error: unknown) => captureException(error, { level: "error" }));
            try {
              await webhook.enqueue({ account }, payload.id);
            } catch (error: unknown) {
              captureException(error, {
                level: "error",
                tags: { queue: hookName, job: hookName },
                extra: { id: payload.id },
              });
              return c.json(
                { code: error instanceof Error ? error.message : String(error) },
                569 as UnofficialStatusCode,
              );
            }
            emit(redis, account, "card");
            return c.json({ code: "ok" });
          }
          if (payload.body.spend.amount < 0) {
            sardine
              .feedback({
                kind: "issuing",
                customer: { id: card.credential.id },
                transaction: { id: payload.body.id },
                feedback: { type: "authorization", status: "approved" },
              })
              .catch((error: unknown) => captureException(error, { level: "error" }));

            try {
              await webhook.enqueue({ account }, payload.id);
            } catch (error: unknown) {
              captureException(error, {
                level: "error",
                tags: { queue: hookName, job: hookName },
                extra: { id: payload.id },
              });
              return c.json(
                { code: error instanceof Error ? error.message : String(error) },
                569 as UnofficialStatusCode,
              );
            }
            return c.json({ code: "ok" });
          }
          if (payload.body.spend.status !== "pending" && payload.action !== "completed") return c.json({ code: "ok" });
          getActiveSpan()?.setAttribute(SENTRY_OP, "panda.tx.collect");

          const mutex = getMutex(account);
          let claim: Awaited<ReturnType<typeof claimMutex>>;
          let finished = false;
          let repeated = false;
          try {
            claim = await claimMutex(mutex, payload.body.id, payload.id, async (incremental) =>
              incremental
                ? payload.action === "updated" && payload.body.spend.authorizationUpdateAmount > 0
                : payload.action === "created" ||
                  (payload.action === "completed" &&
                    !(await isCreated(database, payload.body.id, payload.body.spend.cardId))),
            );
            const mode = await within(redis.get(`mode:${payload.body.id}`), "mode read timeout");
            if (payload.action === "created" && mode === null) {
              captureMessage("authorized mode not found", { level: "warning" });
            }
            const authorized = mode === null ? card : { ...card, mode: Number(mode) };
            const {
              amount,
              call,
              hash: operation,
              hold,
              sign,
            } = await prepareCollection(
              authorized,
              payload,
              database,
              issuer,
              panda,
              wallet,
              false,
              await discovered.then(({ issuerCheckers }) => [...new Set([...issuerCheckers, issuerCheckerAddress])]),
            );
            if (!call) {
              const appended = await database
                .update(transactions)
                .set({
                  hashes: sql`${transactions.hashes} || ARRAY[${zeroHash}]::text[]`,
                  payload: sql`jsonb_set(
                    ${transactions.payload},
                    '{bodies}',
                    COALESCE(${transactions.payload}::jsonb->'bodies', '[]'::jsonb) || ${JSON.stringify([{ ...(jsonBody as object), createdAt: new Date().toISOString() }])}::jsonb
                  )`,
                })
                .where(and(eq(transactions.id, payload.body.id), eq(transactions.cardId, payload.body.spend.cardId)))
                .returning({ id: transactions.id });
              if (appended.length === 0) {
                const repaired = hold
                  ? await database
                      .insert(transactions)
                      .values({
                        id: payload.body.id,
                        cardId: payload.body.spend.cardId,
                        hashes: [hold],
                        payload: {
                          bodies: [{ ...(jsonBody as object), createdAt: new Date().toISOString() }],
                          type: "panda",
                        },
                      })
                      .onConflictDoNothing()
                      .returning({ id: transactions.id })
                  : [];
                if (repaired.length === 0) throw new Error("transaction not found");
              }
              finished = true;

              sardine
                .feedback({
                  kind: "issuing",
                  customer: { id: card.credential.id },
                  transaction: { id: payload.body.id },
                  feedback: {
                    ...(payload.action === "created" || payload.action === "updated"
                      ? { type: "authorization", status: "approved" }
                      : { type: "settlement", status: "settled" }),
                  },
                })
                .catch((error: unknown) => captureException(error, { level: "error" }));

              try {
                await webhook.enqueue({ account }, payload.id);
              } catch (error: unknown) {
                captureException(error, {
                  level: "error",
                  tags: { queue: hookName, job: hookName },
                  extra: { id: payload.id },
                });
                return c.json(
                  { code: error instanceof Error ? error.message : String(error) },
                  569 as UnofficialStatusCode,
                );
              }
              emit(redis, account, "card");
              return c.json({ code: "ok" });
            }
            const body = {
              ...(jsonBody as object),
              createdAt: getCreatedAt(payload) ?? new Date().toISOString(),
            };
            const stored = sql`COALESCE(${transactions.payload}::jsonb->'bodies', '[]'::jsonb) @> ${JSON.stringify([{ action: payload.action }])}::jsonb`;
            const store = async (hash: Hash) => {
              const written = await database
                .insert(transactions)
                .values({
                  id: payload.body.id,
                  cardId: payload.body.spend.cardId,
                  hashes: [hash],
                  payload: { bodies: [body], type: "panda" },
                })
                .onConflictDoUpdate({
                  target: transactions.id,
                  set: {
                    hashes: sql`array_replace(${transactions.hashes}, ${hash}, ${zeroHash}) || ARRAY[${hash}]::text[]`,
                    payload: sql`jsonb_set(
                      ${transactions.payload},
                      '{bodies}',
                      COALESCE(${transactions.payload}::jsonb->'bodies', '[]'::jsonb) || ${JSON.stringify([body])}::jsonb
                    )`,
                  },
                  setWhere: sql`${transactions.cardId} = ${payload.body.spend.cardId} AND NOT (${hash} = ANY(${transactions.hashes}) AND ${stored})`,
                })
                .returning({ id: transactions.id });
              if (written.length > 0) return;
              const tx = await database.query.transactions.findFirst({
                columns: { cardId: true },
                where: eq(transactions.id, payload.body.id),
              });
              if (tx?.cardId !== payload.body.spend.cardId) throw new Error("transaction card mismatch");
            };
            const replay = async () => {
              getActiveSpan()?.setAttributes({ "panda.replay": true });
              finished = true;
              repeated = true;
              let repair;
              try {
                repair = await repairable(
                  database,
                  payload.body.id,
                  payload.body.spend.cardId,
                  payload.id,
                  payload.action,
                  account,
                  amount,
                  call,
                  await discovered.then(({ issuerCheckers }) => [
                    ...new Set([...issuerCheckers, issuerCheckerAddress]),
                  ]),
                );
              } catch (repairError: unknown) {
                captureException(repairError, { level: "error" });
                return c.text(
                  repairError instanceof Error ? repairError.message : String(repairError),
                  569 as UnofficialStatusCode,
                );
              }
              if (repair.hash) {
                try {
                  await store(repair.hash);
                  emit(redis, account, "card");
                } catch (repairError: unknown) {
                  captureException(repairError, { level: "error" });
                  if (isTransient(repairError)) return c.text(repairError.message, 569 as UnofficialStatusCode);
                }
              } else if (repair.missing) {
                captureException(new Error("collection not found"), { level: "error" });
                if (!repair.known) return c.text("collection not found", 569 as UnofficialStatusCode);
              }
              return c.json({ code: "ok" });
            };
            let written: Promise<void> | undefined;
            try {
              const unreadable: Hex[] = [];
              if (
                await discovered
                  .then(({ issuerCheckers }) =>
                    [...new Set(issuerCheckers)].filter((address) => !isAddressEqual(address, issuerCheckerAddress)),
                  )
                  .then((addresses) =>
                    Promise.all(
                      addresses.map((address) =>
                        publicClient
                          .readContract({
                            address,
                            abi: issuerCheckerAbi,
                            functionName: "collections",
                            args: [account, operation],
                          })
                          .catch((error: unknown) => {
                            const revert =
                              error instanceof BaseError && !error.walk((cause) => cause instanceof InternalRpcError)
                                ? error.walk(
                                    (cause) =>
                                      cause instanceof ContractFunctionRevertedError ||
                                      cause instanceof ContractFunctionZeroDataError,
                                  )
                                : null;
                            if (
                              !revert ||
                              (revert instanceof ContractFunctionRevertedError &&
                                revert.data === undefined &&
                                (revert.raw ?? "0x") !== "0x")
                            ) {
                              throw error;
                            }
                            unreadable.push(address);
                            return false;
                          }),
                      ),
                    ),
                  )
                  .then((collections) => collections.includes(true))
              ) {
                return await replay();
              }
              const collect = (collection: NonNullable<typeof call>, ignore?: (reason: string) => boolean) =>
                wallet.exaSend(
                  { name: "collect credit", op: "exa.collect", attributes: { account } },
                  {
                    address: account,
                    abi: [
                      ...exaPluginAbi,
                      ...issuerCheckerAbi,
                      ...upgradeableModularAccountAbi,
                      ...auditorAbi,
                      ...marketAbi,
                    ],
                    ...collection,
                  },
                  {
                    ignore,
                    onHash(hash) {
                      claim?.sent();
                      written = withRetry(() => store(hash), {
                        delay: 1000,
                        retryCount: 3,
                        shouldRetry: ({ error }) => isTransient(error),
                      });
                      return written;
                    },
                    onReceipt: (receipt) => {
                      if (receipt.status === "reverted") return;
                      emit(redis, account, "card", { block: receipt.blockNumber, chainId: wallet.chain.id });
                      return webhook
                        .enqueue(
                          {
                            account,
                            receipt: {
                              blockNumber: Number(receipt.blockNumber),
                              transactionHash: receipt.transactionHash,
                            },
                          },
                          payload.id,
                        )
                        .catch((error: unknown) =>
                          captureException(error, {
                            level: "error",
                            tags: { queue: hookName, job: hookName },
                            extra: { id: payload.id },
                          }),
                        );
                    },
                  },
                );
              if ((await collect(call, (reason) => reason === "Unauthorized()")) === null) {
                if (
                  await publicClient.readContract({
                    address: issuerCheckerAddress,
                    abi: issuerCheckerAbi,
                    functionName: "collections",
                    args: [account, operation],
                  })
                ) {
                  return await replay();
                }
                const traced = await startSpan({ name: "debug_traceCall", op: "tx.trace" }, () =>
                  traceClient.traceCall({
                    from: wallet.account.address,
                    to: account,
                    data: encodeFunctionData({ abi: exaPluginAbi, ...call }),
                  }),
                ).then(
                  (frame) =>
                    frames(frame).find(({ input }) =>
                      input.startsWith(toFunctionSelector("checkIssuer(address,uint256,uint256,bytes)")),
                    )?.to,
                  (error: unknown) => {
                    captureException(error, { level: "error" });
                  },
                );
                const checker = traced === undefined ? undefined : v.parse(Address, traced);
                await collect(
                  checker &&
                    !isAddressEqual(checker, issuerCheckerAddress) &&
                    (await discovered.then(({ issuerCheckers }) =>
                      issuerCheckers.some((address) => isAddressEqual(address, checker)),
                    )) &&
                    !unreadable.some((address) => isAddressEqual(address, checker)) &&
                    (await publicClient
                      .readContract({ address: checker, abi: issuerCheckerAbi, functionName: "issuer" })
                      .then(async (current) => {
                        if (isAddressEqual(current, issuer.address)) return true;
                        const [previous, timestamp, window, block] = await Promise.all([
                          publicClient.readContract({
                            address: checker,
                            abi: issuerCheckerAbi,
                            functionName: "prevIssuer",
                          }),
                          publicClient.readContract({
                            address: checker,
                            abi: issuerCheckerAbi,
                            functionName: "prevIssuerTimestamp",
                          }),
                          publicClient.readContract({
                            address: checker,
                            abi: issuerCheckerAbi,
                            functionName: "prevIssuerWindow",
                          }),
                          publicClient.getBlock(),
                        ]);
                        return isAddressEqual(previous, issuer.address) && block.timestamp <= timestamp + window;
                      })
                      .catch((error: unknown) => {
                        captureException(error, { level: "error" });
                        return false;
                      }))
                    ? await sign(checker)
                    : call,
                );
              }
              finished = true;

              if (
                payload.action === "created" ||
                (payload.action === "completed" &&
                  payload.body.spend.amount > 0 &&
                  !payload.body.spend.authorizedAmount) // force capture
              ) {
                const charged = markup(payload.body.spend);
                const price = (rate: number) => payload.body.spend.amount / (1 + rate) / 100;
                onesignal
                  .sendPushNotification({
                    userId: account,
                    headings: charged
                      ? charged.low === charged.high
                        ? t("You paid about {{extra}} extra", {
                            extra: f(payload.body.spend.amount / 100 - price(charged.low), "USD"),
                          })
                        : t("You paid {{low}} to {{high}} extra", {
                            low: f(payload.body.spend.amount / 100 - price(charged.low), "USD"),
                            high: f(payload.body.spend.amount / 100 - price(charged.high), "USD"),
                          })
                      : t("Card purchase"),
                    contents: t(
                      charged
                        ? charged.low === charged.high
                          ? "{{amount}} at {{merchantName}}. Paid in {{count}} installments. This purchase was charged in dollars instead of local currency. Next time, choose local currency to pay about {{price}}"
                          : "{{amount}} at {{merchantName}}. Paid in {{count}} installments. This purchase was charged in dollars instead of local currency. Next time, choose local currency to pay less"
                        : "{{amount}} at {{merchantName}}. Paid in {{count}} installments",
                      {
                        count: authorized.mode,
                        amount: f(payload.body.spend.localAmount / 100, payload.body.spend.localCurrency),
                        merchantName: payload.body.spend.merchantName.trim(),
                        price: charged && f(price(charged.low), "USD"),
                      },
                    ),
                    idempotencyKey: v5(`https://exact.ly/card-purchase/${payload.id}`, v5.URL),
                    topic: `card-purchase/${payload.body.id}`,
                  })
                  .catch((error: unknown) => captureException(error, { level: "error" }));
              }
              switch (payload.action) {
                case "created":
                case "updated":
                  sardine
                    .feedback({
                      kind: "issuing",
                      customer: { id: card.credential.id },
                      transaction: { id: payload.body.id },
                      feedback: { type: "authorization", status: "approved" },
                    })
                    .catch((error: unknown) => captureException(error, { level: "error" }));
                  break;
                case "completed":
                  sardine
                    .feedback({
                      kind: "issuing",
                      customer: { id: card.credential.id },
                      transaction: { id: payload.body.id, amount: payload.body.spend.amount / 100 },
                      feedback: { type: "settlement", status: "settled" },
                    })
                    .catch((error: unknown) => captureException(error, { level: "error" }));
                  break;
              }
              try {
                await written;
              } catch (error: unknown) {
                if (isTransient(error) && payload.body.spend.authorizedAt) {
                  return c.text(error.message, 569 as UnofficialStatusCode);
                }
              }
              return c.json({ code: "ok" });
            } catch (error: unknown) {
              if (
                error instanceof BaseError &&
                error.cause instanceof ContractFunctionRevertedError &&
                error.cause.data?.errorName === "Replay"
              ) {
                return await replay();
              }
              const settlement = payload.action === "completed";
              const transaction = await database.query.transactions
                .findFirst({
                  where: and(eq(transactions.id, payload.body.id), eq(transactions.cardId, payload.body.spend.cardId)),
                })
                .then((tx) => ({ failed: false, tx }))
                .catch((lookupError: unknown) => {
                  captureException(lookupError, {
                    level: "error",
                    tags: {
                      unhandled: true,
                      "panda.failure": "collection",
                      "panda.query": "transaction",
                    },
                    contexts: { tx: { call } },
                  });
                  return { failed: true, tx: null };
                });
              const tx = transaction.tx;
              const reason = revertReason(error, { fallback: "message" });
              const reasonName = revertReason(error, { fallback: "name" });
              const merchant = {
                name: payload.body.spend.merchantName,
                category: payload.body.spend.merchantCategory,
                city: payload.body.spend.merchantCity,
                country: payload.body.spend.merchantCountry,
              };
              segment.track({
                userId: account,
                event: "TransactionRejected",
                properties: {
                  cardMode: authorized.mode,
                  declinedReason: `collection:${payload.action}:${call.functionName}:${reason}`,
                  id: payload.body.id,
                  reasonName,
                  source: card.credential.source,
                  updated: payload.action !== "created",
                  usdAmount: payload.body.spend.amount / 100,
                  merchant,
                },
              });
              segment.track({
                userId: account,
                event: "PandaCollectionFailed",
                properties: {
                  action: payload.action,
                  amount: payload.body.spend.amount,
                  authorizedAmount: payload.body.spend.authorizedAmount ?? null,
                  cardMode: authorized.mode,
                  functionName: call.functionName,
                  id: payload.body.id,
                  knownTransaction: Boolean(tx),
                  merchant,
                  reason,
                  reasonName,
                  settlement,
                  source: card.credential.source,
                  usdAmount: payload.body.spend.amount / 100,
                  webhookId: payload.id,
                },
              });
              captureException(error, {
                level: "fatal",
                fingerprint: [
                  "{{ default }}",
                  "panda.collection",
                  payload.action,
                  call.functionName,
                  ...revertFingerprint(error).slice(1),
                ],
                tags: {
                  unhandled: true,
                  "panda.failure": "collection",
                  "panda.function": call.functionName,
                  "panda.reason": reason,
                  "panda.reasonName": reasonName,
                  "panda.settlement": String(settlement),
                },
                contexts: {
                  tx: { call },
                  pandaCollection: {
                    action: payload.action,
                    cardId: payload.body.spend.cardId,
                    transactionId: payload.body.id,
                    amount: payload.body.spend.amount,
                    authorizedAmount: payload.body.spend.authorizedAmount ?? null,
                    authorizationMethod: payload.body.spend.authorizationMethod ?? null,
                    knownTransaction: Boolean(tx),
                    reason,
                    reasonName,
                    webhookId: payload.id,
                  },
                },
              });
              const revert =
                error instanceof BaseError ? error.walk((r) => r instanceof ContractFunctionRevertedError) : undefined;
              if (
                settlement &&
                revert instanceof ContractFunctionRevertedError &&
                revert.data?.errorName === "InsufficientAccountLiquidity"
              ) {
                debug("suspicious-user:%j", {
                  eventId: payload.id,
                  transactionId: payload.body.id,
                  userId: payload.body.spend.userId,
                  account,
                  amount: payload.body.spend.amount,
                });
                await panda.updateUser({ id: payload.body.spend.userId, isActive: false });
                getActiveSpan()?.setAttributes({ "panda.suspicious": true, "panda.amount": payload.body.spend.amount });
                return c.text(error instanceof Error ? error.message : String(error), 556 as UnofficialStatusCode);
              }
              return c.text(error instanceof Error ? error.message : String(error), 569 as UnofficialStatusCode);
            }
          } finally {
            claim?.settle(finished, repeated);
            setContext("mutex", { locked: mutex?.isLocked() });
          }
        }
        default:
          return c.json({ code: "ok" });
      }
    },
  );
  async function reject(payload: v.InferOutput<typeof Transaction>, jsonBody: unknown, declineReason: string) {
    const { spend } = payload.body;
    const transactionId = payload.body.id ?? payload.id;

    const rawBody = v.parse(v.looseObject({ body: v.looseObject({ spend: v.looseObject({}) }) }), jsonBody);
    const createdAt = getCreatedAt(payload) ?? new Date().toISOString();
    const declinedBody = {
      ...rawBody,
      ...(payload.action === "requested" && {
        body: { ...rawBody.body, spend: { ...rawBody.body.spend, declinedReason: declineReason } },
      }),
      createdAt,
      status: "declined",
    };

    return database
      .insert(transactions)
      .values({
        id: transactionId,
        cardId: spend.cardId,
        hashes: [zeroHash],
        payload: { bodies: [declinedBody], type: "panda" },
      })
      .onConflictDoUpdate({
        target: transactions.id,
        set: {
          hashes: sql`${transactions.hashes} || ARRAY[${zeroHash}]::text[]`,
          payload: sql`jsonb_set(
            ${transactions.payload},
            '{bodies}',
            COALESCE(${transactions.payload}::jsonb->'bodies', '[]'::jsonb) || ${JSON.stringify([declinedBody])}::jsonb
          )`,
        },
        ...(payload.action === "created" && {
          setWhere: sql`NOT EXISTS (
          SELECT 1
          FROM jsonb_array_elements(COALESCE(${transactions.payload}::jsonb->'bodies', '[]'::jsonb)) AS body
          WHERE body->>'id' = ${payload.id}
        )`,
        }),
      })
      .returning({ id: transactions.id })
      .then((result) => result.length > 0)
      .catch((error: unknown) => {
        captureException(error, { level: "error" });
      });
  }
  return { app, ready: overrides.then(() => undefined) };
}

function trackAuthorized(
  account: Address,
  payload: v.InferOutput<typeof Transaction>,
  cardMode: number,
  source: null | string,
  segment: ReturnType<typeof createSegment>,
): void {
  segment.track({
    userId: account,
    event: "TransactionAuthorized",
    properties: {
      type: "panda",
      cardMode,
      source,
      usdAmount: payload.body.spend.amount / 100,
      merchant: {
        name: payload.body.spend.merchantName,
        category: payload.body.spend.merchantCategory,
        city: payload.body.spend.merchantCity,
        country: payload.body.spend.merchantCountry,
      },
    },
  });
}

function trackAuthorizationRejected(
  account: Address,
  payload: v.InferOutput<typeof Transaction>,
  cardMode: number,
  source: null | string,
  declinedReason: string,
  segment: ReturnType<typeof createSegment>,
): void {
  segment.track({
    userId: account,
    event: "AuthorizationRejected",
    properties: {
      cardMode,
      source,
      usdAmount: payload.body.spend.amount / 100,
      declinedReason,
      merchant: {
        name: payload.body.spend.merchantName,
        category: payload.body.spend.merchantCategory,
        city: payload.body.spend.merchantCity,
        country: payload.body.spend.merchantCountry,
      },
    },
  });
}

function trackRejected(
  account: Address,
  payload: v.InferOutput<typeof Transaction>,
  cardMode: number,
  source: null | string,
  segment: ReturnType<typeof createSegment>,
): void {
  if (payload.action !== "created" && payload.action !== "updated") {
    captureException(new Error("unsupported transaction type"), { contexts: { payload } });
    return;
  }
  segment.track({
    userId: account,
    event: "TransactionRejected",
    properties: {
      id: payload.body.id,
      cardMode,
      source,
      usdAmount: payload.body.spend.amount / 100,
      merchant: {
        name: payload.body.spend.merchantName,
        category: payload.body.spend.merchantCategory,
        city: payload.body.spend.merchantCity,
        country: payload.body.spend.merchantCountry,
      },
      updated: payload.action === "updated",
      declinedReason: payload.body.spend.declinedReason,
    },
  });
}

function getCreatedAt(payload: v.InferOutput<typeof Transaction>): string | undefined {
  switch (payload.action) {
    case "completed":
      return payload.body.spend.postedAt;
    case "created":
    case "updated":
      return payload.body.spend.authorizedAt;
    default:
      return undefined;
  }
}

async function isCreated(database: Database, id: string, cardId: string) {
  const tx = await database.query.transactions.findFirst({
    columns: { payload: true },
    where: and(eq(transactions.id, id), eq(transactions.cardId, cardId)),
  });
  return !!tx && v.parse(TransactionPayload, tx.payload).bodies.some((b) => b.action === "created");
}

async function findCollections(
  database: Database,
  id: string,
  account: Address,
  checkers: readonly Hex[],
  match: (args: { amount: bigint; timestamp: bigint }) => boolean,
) {
  const logs = await publicClient.getContractEvents({
    abi: issuerCheckerAbi,
    eventName: "Collected",
    address: [...checkers],
    args: { account },
    toBlock: "latest",
    fromBlock: 0n,
    strict: true,
  });
  const found = logs.filter(({ args }) => match(args));
  if (found.length === 0) return { found, free: found };
  const claimed = await database.query.transactions.findMany({
    columns: { hashes: true },
    where: and(
      arrayOverlaps(
        transactions.hashes,
        found.map(({ transactionHash }) => transactionHash),
      ),
      ne(transactions.id, id),
    ),
  });
  const taken = new Set(claimed.flatMap(({ hashes }) => hashes));
  return { found, free: found.filter(({ transactionHash }) => !taken.has(transactionHash)) };
}

async function repairable(
  database: Database,
  id: string,
  cardId: string,
  webhookId: string,
  action: string,
  account: Address,
  amount: bigint,
  call: { args: readonly unknown[] },
  checkers: readonly Hex[],
) {
  const tx = await database.query.transactions.findFirst({
    columns: { cardId: true, payload: true },
    where: eq(transactions.id, id),
  });
  if (
    tx &&
    (tx.cardId !== cardId ||
      v.parse(TransactionPayload, tx.payload).bodies.some((b) => b.id === webhookId && b.action === action))
  ) {
    return {};
  }
  const { found, free } = await findCollections(
    database,
    id,
    account,
    checkers,
    (args) => args.amount === amount && args.timestamp === call.args.at(-2),
  );
  if (found.length === 0) return { missing: true, known: !!tx };
  const [log] = free;
  if (!log) {
    captureException(new Error("collection already stored"), { level: "error" });
    return {};
  }
  return { hash: log.transactionHash };
}

function isTransient(error: unknown): error is Error {
  if (!(error instanceof Error)) return false;
  if (
    "code" in error &&
    typeof error.code === "string" &&
    /^(?:08|57P0|40001|40P01|53300|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE)/.test(error.code)
  ) {
    return true;
  }
  return (
    /^connection terminated|^query read timeout|timeout exceeded when trying to connect/i.test(error.message) ||
    isTransient(error.cause)
  );
}

async function prepareCollection(
  card: { credential: { account: string }; mode: number },
  payload: v.InferOutput<typeof Transaction>,
  database: Database,
  issuer: LocalAccount,
  panda: ReturnType<typeof createPanda>,
  wallet: ReturnType<typeof createWallet>,
  unsigned = false,
  checkers: readonly Hex[] = [issuerCheckerAddress],
) {
  const account = v.parse(Address, card.credential.account);
  setTag("exa.mode", card.mode);
  let hold: Hash | undefined;
  const usdAmount =
    (await (async () => {
      switch (payload.action) {
        case "updated":
          return payload.body.spend.authorizationUpdateAmount;
        case "completed": {
          const { amount, authorizedAmount, authorizedAt } = payload.body.spend;
          if (!(await isCreated(database, payload.body.id, payload.body.spend.cardId))) {
            const timestamp = BigInt(Math.floor(new Date(authorizedAt).getTime() / 1000));
            const { free } = authorizedAmount
              ? await findCollections(
                  database,
                  payload.body.id,
                  account,
                  checkers,
                  (args) => args.timestamp === timestamp,
                )
              : { free: [] };
            const [log] = free;
            if (!log || free.some(({ args }) => args.amount === BigInt(Math.round((amount / 100) * 1e6)))) {
              getActiveSpan()?.setAttribute(SENTRY_OP, "panda.tx.capture.force");
              return payload.body.spend.amount;
            }
            hold = log.transactionHash;
          }
          getActiveSpan()?.setAttribute(SENTRY_OP, "panda.tx.capture.settlement");
          const capture = payload.body.spend.amount - (payload.body.spend.authorizedAmount ?? 0);
          if (capture > 0) getActiveSpan()?.setAttribute(SENTRY_OP, "panda.tx.capture.over");
          return capture;
        }
        case "created":
        case "requested":
          return payload.body.spend.amount;
        default:
          throw new Error("unexpected action");
      }
    })()) / 100;
  const amount = BigInt(Math.round(usdAmount * 1e6));
  if (amount === 0n) return { amount, call: null, hash: zeroHash, hold, sign: null, transaction: null };
  const authorized = Math.floor(
    (payload.body.spend.authorizedAt ? new Date(payload.body.spend.authorizedAt) : new Date()).getTime() / 1000, // TODO remove fallback
  );
  const timestamp =
    payload.action === "updated" ||
    (payload.action === "completed" && amount !== BigInt(Math.round((payload.body.spend.amount / 100) * 1e6)))
      ? authorized - Number(BigInt(`0x${payload.id.replaceAll(/[^0-9a-f]/g, "")}`) % 3600n)
      : authorized;
  if (payload.body.spend.signature) {
    await startSpan(
      {
        name: "panda.signature",
        op: "panda.signature",
        attributes: {
          "signature.account": account,
          "signature.amount": String(amount),
          "signature.timestamp": String(payload.body.spend.timestamp ?? 0),
        },
      },
      async (span) => {
        if (!payload.body.spend.signature) throw new Error("signature not found");
        if (!payload.body.spend.timestamp) throw new Error("timestamp not found");
        const valid = await panda.verifyPandaSignature(
          {
            account,
            amount,
            timestamp: payload.body.spend.timestamp,
            signature: payload.body.spend.signature,
          },
          issuer,
        );
        span.setAttribute("signature.valid", valid);
        if (!valid) captureException(new Error("invalid panda signature"), { level: "error" });
      },
    ).catch((error: unknown) => captureException(error, { level: "error" }));
  }

  const build = await (async () => {
    if (card.mode === 0) {
      return (signature: Hex) =>
        ({ functionName: "collectDebit", args: [amount, BigInt(timestamp), signature] }) as const;
    }
    const now = Math.floor(Date.now() / 1000);
    const firstMaturity = earliest(authorized) > now ? earliest(authorized) : earliest(now);
    if (card.mode === 1 || usdAmount < card.mode || payload.action === "requested") {
      return (signature: Hex) =>
        ({
          functionName: "collectCredit",
          args: [
            BigInt(firstMaturity + (card.mode - 1) * MATURITY_INTERVAL),
            amount,
            maxUint256,
            BigInt(timestamp),
            signature,
          ],
        }) as const;
    }
    const preview = await startSpan({ name: "query onchain state", op: "exa.preview" }, () =>
      publicClient.readContract({
        abi: exaPreviewerAbi,
        address: exaPreviewerAddress,
        functionName: "utilizations",
      }),
    );
    setContext("preview", preview);
    const installments = startSpan({ name: "split installments", op: "exa.split" }, () =>
      splitInstallments(
        amount,
        preview.floatingAssets,
        firstMaturity,
        preview.fixedUtilizations.length,
        preview.fixedUtilizations
          .filter(
            ({ maturity }) => maturity >= firstMaturity && maturity < firstMaturity + card.mode * MATURITY_INTERVAL,
          )
          .map(({ utilization }) => utilization),
        preview.floatingUtilization,
        preview.globalUtilization,
        preview.interestRateModel,
      ),
    );
    setContext("installments", installments);
    return (signature: Hex) =>
      ({
        functionName: "collectInstallments",
        args: [BigInt(firstMaturity), installments.amounts, maxUint256, BigInt(timestamp), signature],
      }) as const;
  })();
  async function sign(checker?: Hex) {
    return build(unsigned ? "0x" : await signIssuerOp({ account, amount, timestamp }, issuer, checker)); // TODO replace with payload signature
  }
  const call = await sign();
  setContext("tx", { call });
  return {
    amount,
    call,
    hash: keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [amount, BigInt(timestamp)])),
    sign,
    transaction: {
      from: wallet.account.address,
      to: account,
      data: encodeFunctionData({ abi: exaPluginAbi, ...call }),
    } as const,
  };
}

function earliest(from: number) {
  const nextMaturity = from - (from % MATURITY_INTERVAL) + MATURITY_INTERVAL;
  return nextMaturity - from < MIN_BORROW_INTERVAL ? nextMaturity + MATURITY_INTERVAL : nextMaturity;
}

function within<T>(promise: Promise<T>, message: string) {
  return Promise.race([
    promise,
    setTimeout(1000).then(() => {
      throw new Error(message);
    }),
  ]);
}

const collectorTopics = new Set(collectors.map((address) => padHex(address.toLowerCase() as Hex)));
const [transferTopic] = encodeEventTopics({ abi: erc20Abi, eventName: "Transfer" });
const usdcLowercase = usdcAddress.toLowerCase() as Hex;
function usdcTransfersToCollectors({ calls, logs }: CallFrame): TransferLog[] {
  return [
    ...(logs?.filter(
      (log): log is TransferLog =>
        log.address === usdcLowercase &&
        log.topics?.[0] === transferTopic &&
        log.topics[2] !== undefined &&
        collectorTopics.has(log.topics[2]),
    ) ?? []),
    ...(calls?.flatMap((call) => usdcTransfersToCollectors(call)) ?? []),
  ];
}

function frames(frame: CallFrame): CallFrame[] {
  return [frame, ...(frame.calls?.flatMap((call) => frames(call)) ?? [])];
}

type Database = NodePgDatabase<typeof schema>;

type TransferLog = {
  address: Hex;
  data: Hex;
  position: Hex;
  topics: [Hash, Hash, Hash];
};

function getRequestedDeclineReason(transactionPayload: unknown) {
  const payload = v.safeParse(
    v.object({
      bodies: v.array(
        v.looseObject({
          action: v.string(),
          body: v.looseObject({ spend: v.looseObject({ declinedReason: v.nullish(v.string()) }) }),
          reason: v.optional(v.string()),
          status: v.optional(v.string()),
        }),
      ),
    }),
    transactionPayload,
  );
  if (!payload.success) return;
  const requested = payload.output.bodies.findLast(
    ({ action, status }) => action === "requested" && status === "declined",
  );
  return requested?.body.spend.declinedReason ?? requested?.reason;
}

async function sendDeclinedNotification(
  account: Address,
  id: string,
  spend: v.InferOutput<typeof Transaction>["body"]["spend"],
  reason: string,
  onesignal: ReturnType<typeof createOnesignal>,
) {
  await onesignal.sendPushNotification({
    userId: account,
    headings: t("Exa Card purchase rejected"),
    contents: t("Transaction at {{merchantName}} for {{amount}} rejected: {{reason}}", {
      amount: f(spend.localAmount / 100, spend.localCurrency),
      merchantName: spend.merchantName.trim(),
      reason: t(reason),
    }),
    idempotencyKey: v5(`https://exact.ly/card-declined/${id}`, v5.URL),
  });
}

type Condition = {
  entryInfo?: { card: EntryCard; cardHolder: EntryCardHolder; pan?: EntryPan };
  terminal?: { operator: TerminalOperator; type: TerminalType };
  wallet?: { card: EntryCard; cardHolder: EntryCardHolder };
};

const conditions = new Map<string, Condition>(
  (
    [
      ["00", "Normal presentment", { wallet: { card: "card_present", cardHolder: "customer_present" } }],
      [
        "59",
        "E-commerce request through public network",
        {
          terminal: { type: "electronic_commerce", operator: "customer_operated" },
          entryInfo: { card: "card_not_present", cardHolder: "ecommerce" },
        },
      ],
      [
        "08",
        "Mail/telephone order",
        {
          terminal: { type: "moto", operator: "unspecified" }, // cspell:ignore moto
          entryInfo: { card: "card_not_present", cardHolder: "customer_not_present" },
        },
      ],
      ["01", "Customer not present", { entryInfo: { card: "card_not_present", cardHolder: "customer_not_present" } }],
      [
        "05",
        "Customer present, card not present",
        { entryInfo: { card: "card_not_present", cardHolder: "customer_present" } },
      ],
      [
        "02",
        "Unattended terminal - card can be retained",
        {
          terminal: { type: "self_service", operator: "customer_operated" },
          wallet: { card: "card_present", cardHolder: "customer_present" },
        },
      ],
      [
        "27",
        "Unattended terminal - card cannot be retained",
        {
          terminal: { type: "self_service", operator: "customer_operated" },
          wallet: { card: "card_present", cardHolder: "customer_present" },
        },
      ],
      [
        "04",
        "Electronic Cash Register interface",
        {
          terminal: { type: "ecr", operator: "unspecified" },
          wallet: { card: "card_present", cardHolder: "customer_present" },
        },
      ],
      [
        "14",
        "Public utility terminal",
        {
          terminal: { type: "public_utility", operator: "unspecified" },
          wallet: { card: "card_present", cardHolder: "customer_present" },
        },
      ],
      ["15", "Customer's terminal", { terminal: { type: "home_terminal", operator: "customer_operated" } }],
      ["16", "Administrative terminal", { terminal: { type: "administrative_terminal", operator: "administrative" } }],
      [
        "06",
        "Pre-authorized request",
        { entryInfo: { card: "pre_authorized_purchase", cardHolder: "pre_authorized_purchase" } },
      ],
      [
        "51",
        "Request for account number verification without authorization, account number verification and address verification without authorization, or account number and CVV2 verification without authorization",
        { terminal: { type: "authorization", operator: "unspecified" } },
      ],
      [
        "71",
        "Card present, magnetic stripe cannot be read (key-entered), U.S. only",
        { entryInfo: { pan: "key_entered", card: "card_present", cardHolder: "customer_present" } },
      ],
    ] satisfies [string, string, Condition][]
  ).flatMap(([code, description, condition]): [string, Condition][] => [
    [code, condition],
    [description, condition],
  ]),
);

const wallets = new Map<string, EntryPan>([
  ["ApplePay", "apple_pay"],
  ["GooglePay", "google_pay"],
  ["SamsungPay", "samsung_pay"],
]);

function cardEntry(spend: {
  authorizationMethod?: string;
  iso8583?: null | { de41?: null | string };
  threeDSecure?: boolean | null;
  tokenizedSource?: null | string;
}): Pick<RiskTransaction, "authentication" | "entryInfo" | "terminal"> {
  const condition = conditions.get(spend.authorizationMethod ?? "") ?? {};
  const terminalId = spend.iso8583?.de41;
  const pan = spend.tokenizedSource ? (wallets.get(spend.tokenizedSource) ?? "token") : condition.entryInfo?.pan;
  const entry = (spend.tokenizedSource ? condition.wallet : undefined) ?? condition.entryInfo;
  return {
    ...((condition.terminal ?? terminalId) && {
      terminal: {
        ...(condition.terminal ?? { type: "unspecified", operator: "unspecified" }),
        ...(terminalId && { id: terminalId }),
      },
    }),
    ...((entry ?? pan) && {
      entryInfo: {
        ...(entry ?? { card: "unspecified", cardHolder: "unspecified" }),
        pan: pan ?? "unspecified",
      },
    }),
    ...(spend.threeDSecure && { authentication: { method: "3ds" } }),
  };
}
