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
import createDebug from "debug";
import { and, arrayOverlaps, eq, inArray, ne, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { setTimeout } from "node:timers/promises";
import { TimeoutError } from "redis-semaphore";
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
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  withRetry,
  zeroHash,
  type Chain,
  type LocalAccount,
  type PublicClient,
  type StateOverride,
  type TransactionReceipt,
} from "viem";

import chain, {
  alchemyChains,
  auditorAbi,
  chains,
  exaPluginAbi,
  exaPluginAddress,
  exaPreviewerAbi,
  factories,
  issuerCheckerAbi,
  issuerCheckerAddress,
  issuerCheckerPreviewerCode,
  marketAbi,
  proposalManagerAbi,
  upgradeableModularAccountAbi,
} from "@exactly/common/generated/chain";
import MIN_BORROW_INTERVAL from "@exactly/common/MIN_BORROW_INTERVAL";
import ProposalType from "@exactly/common/ProposalType";
import revertReason from "@exactly/common/revertReason";
import { Address, Hash, type Hex } from "@exactly/common/validation";
import { MATURITY_INTERVAL, splitInstallments } from "@exactly/lib";

import { cards, credentials, transactions } from "../database/schema";
import t, { f } from "../i18n";
import { emit } from "../utils/events";
import { limit, key as liquidity, refresh, renew } from "../utils/liquidity";
import {
  acquireMutex,
  claimMutex,
  collectors,
  declineKey,
  declineMessage,
  declineMutex,
  E_DECLINED,
  home,
  markup,
  other,
  Payload,
  programChain,
  signIssuerOp,
  TransactionPayload,
  type Tenant,
  type Transaction,
} from "../utils/panda";
import publicClient, { clients as readers } from "../utils/publicClient";
import revertFingerprint from "../utils/revertFingerprint";
import { ramp, session } from "../utils/sardine";
import { tenant } from "../utils/segment";
import ServiceError from "../utils/ServiceError";
import traceClient, { tracer, type CallFrame } from "../utils/traceClient";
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
const backoff = { delay: ({ count }: { count: number }) => 200 * 2 ** count, retryCount: 5 };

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
  const locks = redis.duplicate({ commandTimeout: 1000 });
  redis.once("end", () => locks.disconnect());
  const keys = v.parse(v.array(v.pipe(v.string(), v.trim(), v.nonEmpty("panda webhooks"))), webhookKey.split(","));
  async function owner({ userId, companyId }: { companyId?: null | string; userId?: null | string }) {
    if (userId) return eq(credentials.pandaId, userId);
    if (!companyId) return;
    const { externalId } = await panda.program("BASE").getCompany(companyId);
    return externalId ? eq(credentials.id, externalId) : undefined;
  }
  const wallet = createWallet(settler);
  const subscriber = redis.duplicate();
  redis.once("end", () => subscriber.disconnect());
  const subscribed = subscriber.subscribe("issuer");
  let connected = false;
  subscriber.on("ready", () => {
    if (connected) {
      subscriber
        .subscribe("issuer")
        .then(reload)
        .catch((error: unknown) => captureException(error, { level: "error" }));
    }
    connected = true;
  });
  subscriber.on("message", (_, message: string) => {
    reread(message).catch((error: unknown) => captureException(error, { level: "error" }));
  });
  const networks = Promise.all(
    [...chains].map(async ([id, { auditor, exaPreviewer }]): Promise<Network> => {
      const clients =
        id === chain.id
          ? { reader: publicClient, tracer: traceClient, wallet }
          : (() => {
              const network = alchemyChains.get(id) as Chain;
              const reader = readers.get(id);
              if (!reader) throw new Error("missing network client");
              return {
                fees: "auto" as const,
                reader,
                tracer: tracer(network),
                wallet: createWallet(settler, network),
              };
            })();
      const { exaUSDC, issuerCheckers, plugins, usdc } = await clients.reader.readContract({
        address: exaPreviewer,
        functionName: "discover",
        args: [factories.versions],
        abi: exaPreviewerAbi,
      });
      const slot = keccak256(
        encodeAbiParameters(
          [{ type: "address" }, { type: "bytes32" }],
          [
            exaPreviewer,
            keccak256(
              encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [keccak256(toBytes("KEEPER_ROLE")), 0n]),
            ),
          ],
        ),
      );
      const value = encodeAbiParameters([{ type: "uint256" }], [1n]);
      const checkers = [...new Set(id === chain.id ? [...issuerCheckers, issuerCheckerAddress] : issuerCheckers)];
      await subscribed;
      const trusted = await Promise.all(
        checkers.map(async (address) => {
          const [block, until] = await latest(clients.reader, address);
          return { address, block, until };
        }),
      );
      return {
        ...clients,
        auditor,
        exaPreviewer,
        id,
        issuerCheckers,
        market: exaUSDC,
        overrides: [...new Set(id === chain.id ? [...plugins, exaPluginAddress] : plugins)].map((address) => ({
          address,
          stateDiff: [{ slot, value }],
        })),
        trusted,
        usdc,
      };
    }),
  );
  async function trust(reader: PublicClient, address: Hex, blockNumber: bigint) {
    const [current, previous, timestamp, window] = await Promise.all([
      reader.readContract({ address, abi: issuerCheckerAbi, functionName: "issuer", blockNumber }),
      reader.readContract({ address, abi: issuerCheckerAbi, functionName: "prevIssuer", blockNumber }),
      reader.readContract({ address, abi: issuerCheckerAbi, functionName: "prevIssuerTimestamp", blockNumber }),
      reader.readContract({ address, abi: issuerCheckerAbi, functionName: "prevIssuerWindow", blockNumber }),
    ]);
    if (isAddressEqual(current, issuer.address)) return Infinity;
    if (isAddressEqual(previous, issuer.address)) return Number(timestamp + window);
    return -Infinity;
  }
  async function reread(message: string) {
    const { address, block, chainId } = v.parse(IssuerChange, JSON.parse(message));
    const known = await networks;
    const network = known.find(({ id }) => id === chainId);
    const checkers = network?.trusted.filter((entry) => isAddressEqual(entry.address, address)) ?? [];
    if (!network || checkers.length === 0) return;
    const [at, until] = await withRetry(() => trust(network.reader, address, BigInt(block)), backoff).then(
      (value) => [block, value] as const,
      () => latest(network.reader, address, BigInt(block)),
    );
    adopt(checkers, at, until);
  }
  function latest(reader: PublicClient, address: Hex, from = 0n) {
    const deadline = Date.now() + 30_000;
    return withRetry(
      async () => {
        const head = await reader.getBlockNumber({ cacheTime: 0 });
        if (head < from) throw new Error("issuer change ahead of node");
        return [Number(head), await trust(reader, address, head)] as const;
      },
      { ...backoff, shouldRetry: () => Date.now() < deadline },
    );
  }
  async function reload() {
    const known = await networks;
    await Promise.all(
      known.flatMap((network) =>
        network.trusted.map(async (checker) => adopt([checker], ...(await latest(network.reader, checker.address)))),
      ),
    );
  }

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
      if ((payload.resource !== "transaction" && payload.resource !== "transactionTransfer") || !client) return next();
      const transfer = payload.resource === "transactionTransfer";
      const hash = keccak256(toBytes(transfer ? payload.body.id : (payload.body.id ?? payload.id)));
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
          startSpan(
            transfer
              ? {
                  name: `panda.transfer.${payload.body.transfer.status}`,
                  op: `panda.transfer.${payload.body.transfer.status}`,
                  attributes: { "ramp.id": payload.body.id },
                }
              : { name: `panda.tx.${payload.action}`, op: `panda.tx.${payload.action}` },
            async (span) => {
              await next();
              span.setStatus(getSpanStatusFromHttpCode(c.res.status));
            },
          ),
      );
    },
    async (c) => {
      const payload = c.req.valid("json");
      const cached =
        payload.resource === "transaction" && payload.action === "requested"
          ? Promise.race([
              redis.hgetall(liquidity(payload.body.spend.userId)).then((snapshot) => ({ snapshot })),
              setTimeout(100).then(() => ({ late: true, snapshot: undefined })),
            ]).catch((error: unknown) => ({ error, snapshot: undefined }))
          : undefined;
      getActiveSpan()?.setAttributes({ "panda.event": payload.id, "panda.transaction": payload.body.id });
      setTag("panda.resource", payload.resource);
      setTag("panda.action", payload.action);
      const jsonBody = await c.req.json(); // eslint-disable-line @typescript-eslint/no-unsafe-assignment
      setContext(
        "panda",
        payload.resource === "transactionTransfer" ||
          payload.resource === "paymentRoute" ||
          payload.resource === "microDeposit"
          ? {
              id: payload.id,
              resource: payload.resource,
              action: payload.action,
              body: {
                id: payload.body.id,
                status: payload.resource === "transactionTransfer" ? payload.body.transfer.status : payload.body.status,
              },
            }
          : (jsonBody as Record<string, unknown>),
      );
      if (payload.resource !== "transactionTransfer") {
        getActiveSpan()?.setAttribute(SENTRY_OP, `panda.${payload.resource}.${payload.action}`);
      }

      function push(userId: Address, headings: ReturnType<typeof t>, contents: ReturnType<typeof t>) {
        const topic = `panda-transfer/${payload.body.id}`;
        onesignal
          .sendPushNotification({
            userId,
            headings,
            contents,
            idempotencyKey: v5(`https://exact.ly/${topic}/${payload.action}`, v5.URL),
            topic,
          })
          .catch((error: unknown) => captureException(error, { level: "error" }));
      }

      if (payload.resource === "transactionTransfer") {
        const { id, transfer } = payload.body;
        const where = await owner(transfer);
        if (!where) return c.json({ code: "ok" });
        const credential = await database.query.credentials.findFirst({
          columns: { account: true, id: true, source: true },
          where,
        });
        if (!credential) return c.json({ code: "user not found" }, 404);
        const account = v.parse(Address, credential.account);
        setUser({ id: account });
        const onramp = transfer.destination.currency === "usdc";
        if (payload.action === "created") {
          if (onramp) {
            push(
              account,
              t("Funds received"),
              t("We received your {{amount}} {{asset}} transfer.", {
                amount: f(transfer.source.amount),
                asset: transfer.source.currency.toUpperCase(),
              }),
            );
          } else {
            push(account, t("Withdrawal in progress"), t("Your funds are on the way to your bank"));
          }
        }
        const received = transfer.destination.amount;
        if (payload.action === "completed" && transfer.status === "settled" && received) {
          const fiat = onramp
            ? { amount: transfer.source.amount, currency: transfer.source.currency }
            : { amount: received, currency: transfer.destination.currency };
          const usdc = onramp ? received : transfer.source.amount;
          push(
            account,
            t(onramp ? "Deposited funds" : "Withdraw completed"),
            t(onramp ? "{{amount}} {{asset}} deposited" : "{{amount}} {{asset}} withdrawn", {
              amount: f(onramp ? usdc : fiat.amount),
              asset: onramp ? "USDC" : fiat.currency.toUpperCase(),
            }),
          );
          sardine
            .customer(
              ramp("panda", onramp ? "onramp" : "offramp", {
                account,
                credentialId: credential.id,
                id,
                usdc: Number(usdc),
                fiat: { amount: Number(fiat.amount), currency: fiat.currency },
              }),
            )
            .catch((error: unknown) => captureException(error, { level: "error" }));
          segment.track({
            userId: account,
            messageId: id,
            event: onramp ? "Onramp" : "Offramp",
            properties: {
              currency: fiat.currency,
              amount: Number(fiat.amount),
              provider: "panda",
              source: credential.source,
              usdcAmount: Number(usdc),
            },
          });
        }
        return c.json({ code: "ok" });
      }
      if (payload.resource === "paymentRoute") {
        const where = await owner(payload.body);
        const credential =
          where &&
          (await database.query.credentials.findFirst({
            columns: { account: true },
            where,
          }));
        if (!credential) return c.json({ code: "ok" });
        emit(redis, v.parse(Address, credential.account), "ramp");
        return c.json({ code: "ok" });
      }
      if (payload.resource !== "transaction") {
        if (payload.resource === "dispute" || payload.resource === "microDeposit") return c.json({ code: "ok" });
        if (payload.resource === "company") {
          const { applicationStatus } = payload.body;
          try {
            const accounts = await panda
              .program("BASE")
              .getCompanyUsers(payload.body.id)
              .then((users) =>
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
            columns: { account: true, pandaId: true },
            where: or(eq(credentials.pandaId, pandaId), eq(credentials.otherPandaId, pandaId)),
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
              await webhook.enqueue(
                {
                  account: v.parse(Address, user.account),
                  tenant: user.pandaId === pandaId ? home() : other(),
                },
                payload.id,
              );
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
                properties: { cardId: card.id, source: card.credential.source },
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
            columns: { mode: true, status: true, tenant: true },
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
                card: { id: payload.body.spend.cardId, isVirtual: payload.body.spend.cardType === "virtual" },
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
          const transactionId = payload.body.id;
          let release: () => Promise<boolean | undefined>;
          try {
            release = await startSpan({ name: "acquire mutex", op: "panda.mutex" }, () =>
              acquireMutex(
                locks,
                account,
                transactionId ?? payload.id,
                transactionId === undefined
                  ? undefined
                  : classifier(database, transactionId, payload.body.spend.cardId),
              ),
            );
          } catch (error: unknown) {
            if (error === E_DECLINED) {
              trackAuthorizationRejected(account, payload, card.mode, card.credential.source, "declined", segment);
              return c.json({ code: "declined", rejectionCode: "UNKNOWN" }, 554 as UnofficialStatusCode);
            }
            if (error instanceof TimeoutError) {
              captureException(error, { level: "fatal", tags: { unhandled: true } });
              trackAuthorizationRejected(account, payload, card.mode, card.credential.source, "mutex-timeout", segment);
              return c.json({ code: "mutex timeout", rejectionCode: "UNKNOWN" }, 554 as UnofficialStatusCode);
            }
            trackAuthorizationRejected(account, payload, card.mode, card.credential.source, "unknown-error", segment);
            throw error;
          }
          setContext("mutex", { locked: true });

          try {
            const { amount, installments, maturity, sign, stamp } = await prepareCollection(
              card,
              payload,
              issuer,
              panda,
              {
                unsigned: true,
              },
            );
            const authorize = async () => {
              await (payload.body.id
                ? within(redis.set(`mode:${payload.body.id}`, card.mode, "EX", 4_838_400), "mode write timeout")
                : held(release()));
              trackAuthorized(account, payload, card.mode, card.credential.source, segment);
              return c.json({ code: "ok" });
            };
            if (!sign) {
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
              if (payload.body.id) await held(release());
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
              const inspect = async ({
                amount: value,
                network,
                timestamp = stamp(value),
              }: Part): Promise<Inspection> => {
                const call = await sign({ amount: value, network, timestamp });
                const trace = await startSpan(
                  { name: "debug_traceCall", op: "tx.trace", attributes: { chainId: network.id } },
                  () =>
                    network.tracer.traceCall({
                      from: account,
                      to: network.exaPreviewer,
                      data: encodeFunctionData({ abi: exaPluginAbi, ...call }),
                      stateOverride: [
                        ...network.overrides,
                        ...network.trusted
                          .filter(({ until }) => until >= Date.now() / 1000)
                          .map(({ address }) => ({ address, code: issuerCheckerPreviewerCode })),
                      ],
                    }),
                );
                const result = { amount: value, call, network, timestamp, trace };
                return value !== amount && replay(result) ? inspect({ ...result, timestamp: timestamp - 1 }) : result;
              };
              const known = await networks;
              const examine = (part: Part) =>
                inspect(part).catch((error: unknown) => {
                  captureException(error, { level: "warning", tags: { chainId: part.network.id } });
                  return null;
                });
              const results = known.map((network) => examine({ amount, network }));
              const timestamp = Math.floor(Date.now() / 1000);
              const attempt = Promise.resolve(cached).then(async (cache) => {
                const snapshot = cache?.snapshot ?? {};
                const parts = split(
                  amount,
                  known.map((network) => ({
                    network,
                    limit:
                      Number(snapshot[`${network.id}:at`]) >= timestamp - 3600
                        ? limit(snapshot[network.id], network.market, maturity, timestamp, installments)
                        : undefined,
                  })),
                );
                if (!parts) return null;
                return await Promise.all(
                  parts.map(async (part) => {
                    const result = await examine(part);
                    if (!result || !covers(result)) throw new Error("uncovered");
                  }),
                ).then(
                  () => true as const,
                  () => null,
                );
              });
              const winner = await race<Inspection | true>(
                [...results, attempt],
                (result) => result === true || replay(result) || covers(result),
              );
              if (winner === true) return await authorize();
              const failure = winner ? undefined : await cached;
              if (failure && "error" in failure) captureException(failure.error, { level: "warning" });
              if (failure && "late" in failure) getActiveSpan()?.setAttribute("panda.snapshot", "late");
              const planned = winner
                ? undefined
                : split(
                    amount,
                    await Promise.all(
                      known.map((network) =>
                        within(renew(redis, payload.body.spend.userId, account, network.id), "snapshot timeout").then(
                          (positions) => ({
                            network,
                            limit: below(amount, limit(positions, network.market, maturity, timestamp, installments)),
                          }),
                          (error: unknown) => {
                            captureException(error, { level: "warning", tags: { chainId: network.id } });
                            return { network, limit: undefined };
                          },
                        ),
                      ),
                    ),
                  );
              const all = planned && (await Promise.all(planned.map((part) => examine(part))));
              if (all?.every((result) => result && covers(result))) return await authorize();
              const settled =
                all?.find((result) => result && !covers(result)) ?? winner ?? fallback(await Promise.all(results));
              const { call, network, trace } = settled;
              setContext("tx", { call, chainId: network.id, trace });
              if (trace.output) {
                const locked = await held(release());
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
                          network.reader.readContract({
                            address: network.market,
                            abi: marketAbi,
                            functionName: "maxWithdraw",
                            args: [account],
                          }),
                        ).catch((error: unknown) => {
                          captureException(error, { level: "error" });
                          return maxUint256;
                        })) >= settled.amount
                      ) {
                        break;
                      }
                    // falls through
                    case "InsufficientAccountLiquidity":
                      setContext("mutex", { locked });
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
                            network.reader.readContract({
                              address: network.auditor,
                              abi: auditorAbi,
                              functionName: "accountMarkets",
                              args: [account],
                            }),
                            network.reader.readContract({
                              address: network.auditor,
                              abi: auditorAbi,
                              functionName: "allMarkets",
                            }),
                            network.reader.readContract({
                              address: network.exaPreviewer,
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
                      setContext("mutex", { locked });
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
                      setContext("mutex", { locked });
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
                setContext("mutex", { locked });
                captureException(new Error("tx reverted"), { level: "error", tags: { unhandled: true } });
                return c.json({ code: "tx reverted", rejectionCode: "UNKNOWN" }, 550 as UnofficialStatusCode);
              }
              if (collected(network, trace) !== settled.amount) {
                debug(`${payload.action}:${payload.body.spend.status}`, payload.body.id, "bad collection");
                captureException(new Error("bad collection"), {
                  level: "warning",
                  fingerprint: ["{{ default }}", "bad collection"],
                  contexts: { tx: { call, trace } },
                });
                setContext("mutex", { locked: await held(release()) });
                trackAuthorizationRejected(account, payload, card.mode, card.credential.source, "panda-error", segment);
                captureException(new Error("bad collection"), { level: "error", tags: { unhandled: true } });
                await reject(payload, jsonBody, "bad collection");
                return c.json({ code: "bad collection", rejectionCode: "UNKNOWN" }, 551 as UnofficialStatusCode);
              }
              return await authorize();
            } catch (error: unknown) {
              captureException(error);
              setContext("mutex", { locked: await held(release()) });
              trackAuthorizationRejected(account, payload, card.mode, card.credential.source, "panda-error", segment);
              captureException(new Error("unexpected error"), { level: "error", tags: { unhandled: true } });
              await reject(payload, jsonBody, "unexpected error");
              return c.json({ code: "unexpected error", rejectionCode: "UNKNOWN" }, 569 as UnofficialStatusCode);
            }
          } catch (error: unknown) {
            setContext("mutex", { locked: await held(release()) });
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
        case "updated": {
          const surplus =
            payload.body.spend.status === "completed" &&
            payload.body.spend.amount >= 0 &&
            payload.body.spend.authorizedAmount &&
            payload.body.spend.amount < payload.body.spend.authorizedAmount
              ? await refundable(payload.body)
              : 0;
          if (
            payload.body.spend.status === "reversed" ||
            (payload.body.spend.status === "completed" && (payload.body.spend.amount < 0 || surplus > 0))
          ) {
            getActiveSpan()?.setAttribute(SENTRY_OP, "panda.tx.refund");
            const refundAmountUsd =
              (() => {
                if (payload.body.spend.status === "reversed") return -payload.body.spend.authorizationUpdateAmount;
                if (payload.body.spend.amount < 0) return -payload.body.spend.amount;
                getActiveSpan()?.setAttribute(SENTRY_OP, "panda.tx.capture.partial");
                return surplus;
              })() / 100;
            const refundAmount = Math.round(refundAmountUsd * 1e6);
            const card = await database.query.cards.findFirst({
              columns: { mode: true, tenant: true },
              where: eq(cards.id, payload.body.spend.cardId),
              with: { credential: { columns: { account: true } } },
            });
            if (!card) throw new Error("card not found");
            const account = v.parse(Address, card.credential.account);
            setUser({ id: account });
            if (payload.body.spend.status === "reversed" && payload.body.spend.amount <= 0) {
              await declineMutex(locks, account, payload.body.id);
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

            if (payload.body.spend.signature && card.tenant === home()) {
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
              const chainId = programChain(card.tenant);
              const checker = chains.get(chainId)?.issuerChecker;
              if (!checker) throw new Error(`no issuer checker on ${chainId}`);
              await refund.enqueue(
                {
                  account,
                  amount: refundAmount,
                  tenant: card.tenant,
                  signature: await signIssuerOp(
                    { account, amount: -BigInt(refundAmount), timestamp },
                    issuer,
                    checker,
                    chainId,
                  ), // TODO replace with payload signature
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
        }
        // falls through
        case "created": {
          const card = await database.query.cards.findFirst({
            columns: { lastFour: true, mode: true, tenant: true },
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
            if (payload.action === "created") {
              setContext("mutex", { locked: await declineMutex(locks, account, payload.body.id) });
            }
            if (payload.action === "updated") {
              setContext("mutex", {
                locked: await declineMutex(locks, account, payload.body.id, {
                  lookup: classifier(database, payload.body.id, payload.body.spend.cardId),
                  when: (incremental) => incremental,
                }),
              });
            }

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
                card.lastFour,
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
              await webhook.enqueue({ account, tenant: card.tenant }, payload.id);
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
              await webhook.enqueue({ account, tenant: card.tenant }, payload.id);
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

          let claim: Awaited<ReturnType<typeof claimMutex>>;
          let finished = false;
          let repeated = false;
          try {
            claim = await claimMutex(
              locks,
              account,
              payload.body.id,
              payload.id,
              async (incremental) =>
                incremental
                  ? payload.action === "updated" && payload.body.spend.authorizationUpdateAmount > 0
                  : payload.action === "created" ||
                    (payload.action === "completed" &&
                      !(await isCreated(database, payload.body.id, payload.body.spend.cardId))),
              classifier(database, payload.body.id, payload.body.spend.cardId),
            );
            const [mode, stored, planned] = await Promise.all([
              within(redis.get(`mode:${payload.body.id}`), "mode read timeout"),
              database.query.transactions.findFirst({
                columns: { hashes: true, payload: true },
                where: and(eq(transactions.id, payload.body.id), eq(transactions.cardId, payload.body.spend.cardId)),
              }),
              within(redis.hgetall(`split:${payload.body.id}`), "plan read timeout"),
            ]);
            if (payload.action === "created" && mode === null) {
              captureMessage("authorized mode not found", { level: "warning" });
            }
            const authorized = mode === null ? card : { ...card, mode: Number(mode) };
            const hold =
              payload.action === "completed" &&
              payload.body.spend.authorizedAmount &&
              !captured(stored) &&
              !Object.keys(planned).some((field) => field.startsWith("created:"))
                ? await findCollections(
                    database,
                    payload.body.id,
                    account,
                    await networks,
                    (args) =>
                      args.timestamp === BigInt(Math.floor(new Date(payload.body.spend.authorizedAt).getTime() / 1000)),
                  ).then(({ free }) =>
                    free.some(({ args }) => args.amount === BigInt(Math.round((payload.body.spend.amount / 100) * 1e6)))
                      ? undefined
                      : free[0],
                  )
                : undefined;
            const operation = (value: bigint, timestamp: number) =>
              keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [value, BigInt(timestamp)]));
            const holds = (network: Network, value: bigint, timestamp: number, skip?: string) =>
              collects(network, account, value, timestamp, skip);
            const replaced = new Set<string>();
            for (const body of v.parse(Stored, stored?.payload ?? { bodies: [] }).bodies) {
              for (const key of body.replaced ?? []) replaced.add(key);
              replaced.delete(`${body.chainId}:${body.collected ?? body.whole}:${body.signed}`);
            }
            const finishing = payload.action === "completed" && !hold && !captured(stored);
            const resent =
              payload.action === "updated" &&
              v
                .parse(Stored, stored?.payload ?? { bodies: [] })
                .bodies.some(
                  (body) =>
                    body.id === payload.id &&
                    replaced.has(`${body.chainId}:${body.collected ?? body.whole}:${body.signed}`),
                );
            if (payload.action === "updated" && (resent || paid(stored) !== undefined)) {
              finished = true;
              repeated = resent;
              return c.json({ code: "ok" });
            }
            let missed: Set<string>;
            let net: bigint | undefined;
            let short = false;
            try {
              const live =
                payload.action === "completed" &&
                !payload.body.spend.authorizedAmount &&
                captured(stored) &&
                repeats(stored, payload)
                  ? [
                      ...new Map(
                        v
                          .parse(Stored, stored?.payload)
                          .bodies.filter(
                            ({ action, chainId, collected: part, replaced: slots, signed, status, whole }) =>
                              (action === "created" || slots !== undefined) &&
                              status !== "declined" &&
                              !replaced.has(`${chainId}:${part ?? whole}:${signed}`),
                          )
                          .flatMap(({ chainId, collected: part, signed, whole }) => {
                            const value = part ?? whole;
                            return value !== undefined && signed !== undefined
                              ? [[`${chainId}:${value}:${signed}`, { chainId, signed, value: BigInt(value) }] as const]
                              : [];
                          }),
                      ).entries(),
                    ]
                  : [];
              short =
                live.length > 0 &&
                live.reduce((total, [, { value }]) => total + value, 0n) <
                  BigInt(Math.round((payload.body.spend.amount / 100) * 1e6));
              const known = await networks;
              missed = new Set(
                await Promise.all(
                  live.map(async ([key, { chainId, signed, value }]) => {
                    const network = known.find(({ id }) => id === chainId);
                    return network && !(await holds(network, value, signed)) ? [key] : [];
                  }),
                ).then((missing) => missing.flat()),
              );
              net =
                payload.action === "completed" && missed.size === 0 && !short && (hold || captured(stored))
                  ? await retained(account, stored)
                  : undefined;
            } catch (error: unknown) {
              captureException(error, { level: "error" });
              return c.text(error instanceof Error ? error.message : String(error), 569 as UnofficialStatusCode);
            }
            const { amount, functionName, installments, maturity, sign, stamp } = await prepareCollection(
              authorized,
              payload,
              issuer,
              panda,
              { again: missed.size > 0 || short, hold: !!hold, settled: net, stored },
            );
            if (!sign) {
              const previous = v.parse(Stored, stored?.payload ?? { bodies: [] }).bodies;
              const updates = new Map(
                previous.flatMap(({ collected: part, whole, chainId, signed, ...body }) =>
                  body.action === "updated" && v.is(Update, body)
                    ? [
                        [
                          part === undefined ? body.id : `${chainId}:${part}:${signed}`,
                          BigInt(part ?? whole ?? body.body.spend.authorizationUpdateAmount * 10_000),
                        ] as const,
                      ]
                    : [],
                ),
              );
              const rest =
                BigInt(Math.round((payload.body.spend.amount / 100) * 1e6)) -
                [...updates.values()].reduce((total, value) => total + value, 0n);
              const appended = await database
                .update(transactions)
                .set({
                  hashes: sql`${transactions.hashes} || ARRAY[${zeroHash}]::text[]`,
                  payload: sql`jsonb_set(
                    ${transactions.payload},
                    '{bodies}',
                    COALESCE(${transactions.payload}::jsonb->'bodies', '[]'::jsonb) || ${JSON.stringify([{ ...(jsonBody as object), ...(payload.action === "completed" && !hold && { collected: "0" }), ...(hold && updates.size > 0 && !previous.some(({ action }) => action === "created") && { collected: String(rest > 0n ? rest : 0n) }), createdAt: new Date().toISOString() }])}::jsonb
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
                        hashes: [hold.transactionHash],
                        payload: {
                          bodies: [
                            { ...(jsonBody as object), createdAt: new Date().toISOString(), chainId: hold.network.id },
                          ],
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
                await webhook.enqueue({ account, tenant: card.tenant }, payload.id);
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
            const store = async (hash: Hash, { amount: value, network, timestamp: signed }: Part, partial: boolean) => {
              const body = {
                ...(jsonBody as object),
                createdAt: getCreatedAt(payload) ?? new Date().toISOString(),
                chainId: network.id,
                sentAt: new Date().toISOString(),
                ...(partial ? { collected: String(value), signed } : { signed, whole: String(value) }),
                ...((missed.size > 0 || short || finishing) && { replaced: [...missed] }),
              };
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
                  setWhere: sql`${transactions.cardId} = ${payload.body.spend.cardId} AND NOT (${hash} = ANY(${transactions.hashes}) AND COALESCE(${transactions.payload}::jsonb->'bodies', '[]'::jsonb) @> ${JSON.stringify([{ action: payload.action }])}::jsonb)`,
                })
                .returning({ id: transactions.id });
              if (written.length > 0) return;
              const tx = await database.query.transactions.findFirst({
                columns: { cardId: true },
                where: eq(transactions.id, payload.body.id),
              });
              if (tx?.cardId !== payload.body.spend.cardId) throw new Error("transaction card mismatch");
            };
            const writes: Promise<void>[] = [];
            let attempt: Collection | undefined;
            const deliver = (
              receipt: TransactionReceipt,
              chainId: number,
              detail = chainId === chain.id ? { block: receipt.blockNumber } : undefined,
            ) => {
              emit(redis, account, "card", detail);
              return webhook
                .enqueue(
                  {
                    account,
                    receipt: {
                      blockNumber: Number(receipt.blockNumber),
                      chainId,
                      transactionHash: receipt.transactionHash,
                    },
                    tenant: card.tenant,
                  },
                  payload.id,
                )
                .then(
                  () => true,
                  (error: unknown) => {
                    captureException(error, {
                      level: "error",
                      tags: { queue: hookName, job: hookName },
                      extra: { id: payload.id },
                    });
                    return false;
                  },
                );
            };
            try {
              const collect = (part: Inspection, partial: boolean) => {
                const { call: collection, network } = part;
                attempt = collection;
                return network.wallet.exaSend(
                  { name: "collect credit", op: "exa.collect", attributes: { account, chainId: network.id } },
                  {
                    address: account,
                    abi,
                    ...collection,
                  },
                  {
                    fees: network.fees,
                    gas: 5_000_000n,
                    onHash(hash) {
                      claim?.sent().catch((error: unknown) => captureException(error, { level: "error" }));
                      const written = withRetry(() => store(hash, part, partial), {
                        delay: 1000,
                        retryCount: 3,
                        shouldRetry: ({ error }) => isTransient(error),
                      });
                      writes.push(written);
                      return written;
                    },
                    onReceipt(receipt) {
                      if (receipt.status === "reverted") return;
                      refresh(database, redis, account, [network.id], { holder: payload.body.spend.userId });
                      if (!partial) return deliver(receipt, network.id);
                    },
                  },
                );
              };
              const probe = (network: Network, data: Hex) =>
                startSpan({ name: "debug_traceCall", op: "tx.trace", attributes: { chainId: network.id } }, () =>
                  network.tracer.traceCall({ from: wallet.account.address, to: account, data }),
                );
              const inspect = async ({ amount: value, network, timestamp = stamp(value) }: Part) => {
                const initial = await sign({ amount: value, network, timestamp });
                const trace = await probe(network, encodeFunctionData({ abi: exaPluginAbi, ...initial }));
                const checker = trace.output?.startsWith(toFunctionSelector("Unauthorized()"))
                  ? await resignable(network, trace, issuer) // cspell:ignore resignable
                  : undefined;
                if (
                  !checker ||
                  !(await network.reader
                    .readContract({
                      address: checker,
                      abi: issuerCheckerAbi,
                      functionName: "collections",
                      args: [account, operation(value, timestamp)],
                    })
                    .then(() => true, uncollected))
                ) {
                  return { amount: value, call: initial, network, timestamp, trace };
                }
                const resigned = await sign({ amount: value, checker, network, timestamp });
                return {
                  amount: value,
                  call: resigned,
                  network,
                  timestamp,
                  trace: await probe(network, encodeFunctionData({ abi: exaPluginAbi, ...resigned })),
                };
              };
              const elsewhere = async ({ amount: value, network, timestamp = stamp(value), trace }: Inspection) => {
                const checker = ["Expired()", "Timelocked()"].some((error) =>
                  trace.output?.startsWith(toFunctionSelector(error)),
                )
                  ? undefined
                  : frames(trace).find(({ input }) =>
                      input.startsWith(toFunctionSelector("checkIssuer(address,uint256,uint256,bytes)")),
                    )?.to;
                return await holds(network, value, timestamp, checker);
              };
              const vacant = async (part: Part, taken: readonly Inspection[] = []): Promise<Inspection> => {
                const timestamp = part.timestamp ?? stamp(part.amount);
                if (
                  part.amount !== amount &&
                  taken.some(
                    (inspection) =>
                      inspection.network === part.network &&
                      inspection.amount === part.amount &&
                      inspection.timestamp === timestamp,
                  )
                ) {
                  return vacant({ ...part, timestamp: timestamp - 1 }, taken);
                }
                const result = await inspect({ ...part, timestamp });
                return result.amount !== amount && (replay(result) || (await elsewhere(result)))
                  ? vacant({ ...part, timestamp: result.timestamp - 1 }, taken)
                  : result;
              };
              const settles = (result: Inspection) => replay(result) || covers(result);
              const check = async (pending: Promise<Inspection | null>) => {
                const result = await pending;
                if (!result || !settles(result)) return null;
                if (replay(result)) return { result, status: "kept" as const };
                const { network } = result;
                return startSpan({ name: "debug_traceCall", op: "tx.trace", attributes: { chainId: network.id } }, () =>
                  network.tracer.traceCall({
                    from: account,
                    to: network.exaPreviewer,
                    data: encodeFunctionData({ abi: exaPluginAbi, ...result.call }),
                    stateOverride: network.overrides,
                  }),
                ).then(
                  (trace) => ({
                    result,
                    status: covers({ ...result, trace })
                      ? ("kept" as const)
                      : trace.output?.startsWith(toFunctionSelector("InsufficientLiquidity()"))
                        ? ("reserved" as const)
                        : ("unknown" as const),
                  }),
                  (error: unknown) => {
                    captureException(error, { level: "warning", tags: { chainId: network.id } });
                    return { result, status: "unknown" as const };
                  },
                );
              };
              const settle = async (
                value: bigint,
                candidates: Network[],
                prior?: Inspection,
                taken: readonly Inspection[] = [],
              ) => {
                const results = candidates.map((network) =>
                  vacant({ amount: value, network }, taken).catch((error: unknown) => {
                    captureException(error, { level: "warning", tags: { chainId: network.id } });
                    return null;
                  }),
                );
                const landed = await Promise.all(taken.map(async (part) => replay(part) || (await elsewhere(part))));
                const owed = (network: Network) =>
                  taken.reduce(
                    (total, part, index) => (part.network === network && !landed[index] ? total + part.amount : total),
                    0n,
                  );
                const free = candidates.map((network) => owed(network) === 0n);
                const full = results.filter((_, index) => free[index]);
                const checked = full.map((result) => check(result));
                const winner = await race(checked, ({ status }) => status === "kept");
                if (winner) return [winner.result];
                const statuses = await Promise.all(checked);
                const unchecked = statuses.find((entry) => entry?.status === "unknown");
                if (unchecked) return [unchecked.result];
                const timestamp = Math.floor(Date.now() / 1000);
                const parts = split(
                  value,
                  await Promise.all(
                    (prior ? [prior.network, ...candidates] : candidates).map((network) =>
                      within(renew(redis, payload.body.spend.userId, account, network.id), "snapshot timeout").then(
                        (positions) => {
                          const available = limit(positions, network.market, maturity, timestamp, installments);
                          return { network, limit: owed(network) > 0n ? available : below(value, available) };
                        },
                        (error: unknown) => {
                          captureException(error, { level: "warning", tags: { chainId: network.id } });
                          return { network, limit: undefined };
                        },
                      ),
                    ),
                  ),
                  owed,
                );
                const inspected =
                  parts &&
                  (await Promise.all(
                    parts.map((part) =>
                      vacant(part, taken).catch((error: unknown) => {
                        captureException(error, { level: "warning", tags: { chainId: part.network.id } });
                        return null;
                      }),
                    ),
                  ));
                const found = inspected?.filter((part) => part !== null);
                if (found?.length === parts?.length && found?.every((part) => settles(part))) return found;
                const covering = await race(full, settles);
                if (covering) return [covering];
                if (found && found.length < (parts?.length ?? 0)) throw new Error("network failure");
                if (found) return found;
                const others = await Promise.all(results);
                return [
                  fallback([
                    ...(prior && !others.includes(null) ? [prior] : []),
                    ...(await Promise.all(
                      others.map(async (result, index) =>
                        result && !free[index] && settles(result)
                          ? await vacant({ amount: value + owed(result.network), network: result.network }, taken).then(
                              (combined) => (settles(combined) ? result : combined),
                              (error: unknown) => {
                                captureException(error, { level: "warning", tags: { chainId: result.network.id } });
                                return null;
                              },
                            )
                          : result,
                      ),
                    )),
                  ]),
                ];
              };
              const known = await networks;
              const records = v.parse(Stored, stored?.payload ?? { bodies: [] }).bodies;
              const bodies = records.filter(({ id }) => id === payload.id);
              const created = captured(stored) || !!hold;
              const refunded =
                payload.action === "completed" && !created
                  ? [
                      ...new Map(
                        records.flatMap((record) =>
                          v.is(Reversal, record)
                            ? [[record.id, -BigInt(record.body.spend.authorizationUpdateAmount) * 10_000n] as const]
                            : [],
                        ),
                      ).values(),
                    ].reduce((total, value) => total + value, 0n)
                  : 0n;
              const slot = (chainId: number | undefined, value: string, timestamp: number | undefined) =>
                `${chainId}:${value}:${timestamp ?? stamp(BigInt(value))}`;
              const plans = Object.entries(planned)
                .filter(
                  ([field]) =>
                    field === `${payload.action}:${payload.id}` ||
                    (payload.action === "completed" && !created && /^(?:created|updated|completed):/.test(field)) ||
                    (payload.action === "created" && /^(?:created|completed):/.test(field)),
                )
                .map(([field, value]) => [field, v.parse(Planned, JSON.parse(value))] as const);
              const settled = new Set(
                plans.flatMap(([field, parts]) =>
                  payload.action === "created" && field.startsWith("completed:")
                    ? parts.map(({ chainId, collected: value, timestamp }) => slot(chainId, value, timestamp))
                    : [],
                ),
              );
              const recovered = plans
                .flatMap(([field, parts]) =>
                  payload.action === "created" &&
                  field.startsWith("created:") &&
                  parts.reduce((total, { collected: value }) => total + BigInt(value), 0n) !== amount
                    ? []
                    : parts,
                )
                .filter(({ chainId, collected: value, timestamp }) => !replaced.has(slot(chainId, value, timestamp)));
              const logged = new Set<string>();
              const broadcast = new Map(
                records.flatMap(({ chainId, collected: part, sentAt, signed, whole }, index) => {
                  const hash = stored?.hashes[index];
                  const value = part ?? whole;
                  return hash && hash !== zeroHash && value !== undefined
                    ? [[slot(chainId, value, signed), { hash: v.parse(Hash, hash), sentAt }] as const]
                    : [];
                }),
              );
              const inflight = async ({ amount: value, network, timestamp }: Inspection) => {
                const entry = broadcast.get(slot(network.id, String(value), timestamp));
                if (!entry) return true;
                const { hash, sentAt } = entry;
                const receipt = await network.reader.getTransactionReceipt({ hash }).catch((error: unknown) => {
                  if (error instanceof TransactionReceiptNotFoundError) return null;
                  throw error;
                });
                if (receipt) return receipt.status === "success";
                const found = await network.reader.getTransaction({ hash }).then(
                  () => true,
                  (error: unknown) => {
                    if (error instanceof TransactionNotFoundError) return false;
                    throw error;
                  },
                );
                if (found || (sentAt !== undefined && Date.now() - Date.parse(sentAt) < 300_000)) {
                  throw new Error("collection pending");
                }
                return false;
              };
              const done = [
                ...new Map(
                  [
                    ...records
                      .filter(
                        (record) =>
                          !replaced.has(`${record.chainId}:${record.collected ?? record.whole}:${record.signed}`) &&
                          (record.id === payload.id ||
                            (payload.action === "created" &&
                              ((record.action === "created" &&
                                v.is(Authorized, record) &&
                                record.body.spend.amount === payload.body.spend.amount) ||
                                record.replaced !== undefined)) ||
                            ((missed.size > 0 || short) &&
                              (record.action === "created" || record.replaced !== undefined) &&
                              record.status !== "declined" &&
                              !missed.has(`${record.chainId}:${record.collected ?? record.whole}:${record.signed}`)) ||
                            (payload.action === "completed" &&
                              !created &&
                              (record.action === "created" ||
                                record.action === "updated" ||
                                record.action === "completed"))),
                      )
                      .flatMap(({ action, chainId, collected: part, signed, whole }) => {
                        const value = action === "updated" ? (part ?? whole) : part;
                        if (value === undefined) return [];
                        logged.add(slot(chainId, value, signed));
                        return [{ chainId, collected: value, timestamp: signed }];
                      }),
                    ...recovered,
                  ].flatMap((part) => {
                    const network = known.find(({ id }) => id === part.chainId);
                    return network
                      ? [
                          [
                            slot(part.chainId, part.collected, part.timestamp),
                            { amount: BigInt(part.collected), network, timestamp: part.timestamp },
                          ] as const,
                        ]
                      : [];
                  }),
                ),
              ];
              const plan = await (async () => {
                if (done.length > 0) {
                  const inspected = await Promise.all(
                    done.map(async ([id, part]) => [id, await inspect(part)] as const),
                  );
                  const retain = (keep: (id: string) => boolean) =>
                    Promise.all(
                      inspected.map(async ([id, part]) =>
                        keep(id) || replay(part) || (await elsewhere(part)) ? [part] : [],
                      ),
                    ).then((parts) => parts.flat());
                  if (settled.size > 0) {
                    const live = new Set(
                      await Promise.all(
                        inspected.map(async ([id, part]) => (replay(part) || (await elsewhere(part)) ? [id] : [])),
                      ).then((ids) => ids.flat()),
                    );
                    const [chosen] = plans
                      .filter(([field]) => field.startsWith("completed:"))
                      .map(([, parts]) => {
                        const ids = parts.map(({ chainId, collected: value, timestamp }) =>
                          slot(chainId, value, timestamp),
                        );
                        return {
                          ids: new Set(ids),
                          total: parts.reduce((total, { collected: value }) => total + BigInt(value), 0n),
                          value: parts.reduce(
                            (total, { collected: value }, index) =>
                              live.has(ids[index] ?? "") ? total + BigInt(value) : total,
                            0n,
                          ),
                        };
                      })
                      .toSorted((left, right) => Number(right.value - left.value));
                    return inspected.flatMap(([id, part]) =>
                      chosen?.ids.has(id) || live.has(id) || (chosen?.total !== amount && logged.has(id)) ? [part] : [],
                    );
                  }
                  const parts = inspected.map(([, part]) => part);
                  const listed =
                    payload.action === "completed" &&
                    !created &&
                    parts.reduce((total, part) => total + part.amount, 0n) > amount + refunded
                      ? await retain((id) => logged.has(id))
                      : parts;
                  const kept =
                    payload.action === "completed"
                      ? await Promise.all(
                          listed.map(async (part) => {
                            if (settles(part) || (await elsewhere(part))) return [part];
                            const id = slot(part.network.id, String(part.amount), part.timestamp);
                            if (!logged.has(id) && !broadcast.has(id)) return [];
                            if (await inflight(part)) return [part];
                            missed.add(id);
                            return [];
                          }),
                        ).then((found) => found.flat())
                      : listed;
                  const remaining = amount + refunded - kept.reduce((total, part) => total + part.amount, 0n);
                  return [...kept, ...(remaining > 0n ? await settle(remaining, known, undefined, kept) : [])];
                }
                const recorded = bodies.at(-1);
                const previous = recorded && known.find(({ id }) => id === (recorded.chainId ?? chain.id));
                const prior = previous && (await inspect({ amount, network: previous }));
                return prior && settles(prior)
                  ? [prior]
                  : await settle(
                      amount,
                      known.filter((network) => network !== previous),
                      prior,
                    );
              })();
              for (const part of plan) missed.delete(slot(part.network.id, String(part.amount), part.timestamp));
              const [whole, ...used] = await Promise.all([
                Promise.all(
                  known
                    .filter((network) => !plan.some((part) => part.network === network && part.amount === amount))
                    .map((network) =>
                      holds(network, amount, stamp(amount)).then((found) => (found ? network : undefined)),
                    ),
                ).then((holders) => holders.find((network) => network !== undefined)),
                ...plan.map((part) => elsewhere(part)),
              ]);
              const fresh = plan.filter((_, index) => !used[index]);
              const partial = plan.length > 1 || plan.some((part) => part.amount !== amount);
              const own = new Set(
                plans
                  .filter(([field]) => field === `${payload.action}:${payload.id}`)
                  .flatMap(([, parts]) =>
                    parts.map(({ chainId, collected: value, timestamp }) => slot(chainId, value, timestamp)),
                  ),
              );
              const spent = (part: (typeof plan)[number]) => replay(part) || !!used[plan.indexOf(part)];
              const lost = plan.filter((part) => {
                const key = slot(part.network.id, String(part.amount), part.timestamp);
                return spent(part) && own.has(key) && !logged.has(key);
              });
              const repair = async (parts: Part[], divided: boolean) => {
                let repairs;
                try {
                  repairs = await Promise.all(
                    parts.map(async ({ amount: value, timestamp = stamp(value), ...part }) => ({
                      part: { ...part, amount: value, timestamp },
                      found: await repairable(
                        database,
                        payload.body.id,
                        payload.body.spend.cardId,
                        payload.id,
                        payload.action,
                        account,
                        { ...part, amount: value, timestamp },
                      ),
                    })),
                  );
                } catch (repairError: unknown) {
                  captureException(repairError, { level: "error" });
                  return c.text(
                    repairError instanceof Error ? repairError.message : String(repairError),
                    569 as UnofficialStatusCode,
                  );
                }
                for (const { part, found } of repairs) {
                  if (found.hash) {
                    try {
                      await store(found.hash, part, divided);
                      emit(redis, account, "card");
                    } catch (repairError: unknown) {
                      captureException(repairError, { level: "error" });
                      if (isTransient(repairError)) return c.text(repairError.message, 569 as UnofficialStatusCode);
                    }
                  } else if (found.missing) {
                    captureException(new Error("collection not found"), { level: "error" });
                    if (!found.known) return c.text("collection not found", 569 as UnofficialStatusCode);
                  }
                }
              };
              if (whole || (fresh.length < plan.length && fresh.every((part) => replay(part)))) {
                getActiveSpan()?.setAttributes({ "panda.replay": true });
                finished = true;
                repeated = true;
                return (
                  (await repair(
                    (whole ? ([{ amount, network: whole }] satisfies Part[]) : (plan as Part[])).filter((part) => {
                      const key = slot(part.network.id, String(part.amount), part.timestamp);
                      return !logged.has(key);
                    }),
                    !whole && partial,
                  )) ?? c.json({ code: "ok" })
                );
              }
              const failure = fresh.find((part) => !settles(part));
              if (failure) {
                attempt = failure.call;
                await repair(lost, partial);
                throw failure.trace.output
                  ? getContractError(new RawContractError({ data: failure.trace.output }), { abi, ...failure.call })
                  : new Error("bad collection");
              }
              const claimed = await within(
                redis.eval(
                  'if (redis.call("hget", KEYS[1], ARGV[1]) or "") ~= ARGV[2] or (redis.call("hget", KEYS[1], "version") or "") ~= ARGV[5] then return 0 end redis.call("hset", KEYS[1], ARGV[1], ARGV[3]) redis.call("hincrby", KEYS[1], "version", 1) redis.call("expire", KEYS[1], ARGV[4]) return 1', // cspell:ignore hincrby
                  1,
                  `split:${payload.body.id}`,
                  `${payload.action}:${payload.id}`,
                  planned[`${payload.action}:${payload.id}`] ?? "",
                  JSON.stringify(
                    plan.map((part) => ({
                      chainId: part.network.id,
                      collected: String(part.amount),
                      timestamp: part.timestamp,
                    })),
                  ),
                  2_592_000,
                  planned.version ?? "",
                ),
                "plan write timeout",
              );
              if (claimed !== 1) return c.text("plan changed", 569 as UnofficialStatusCode);
              const pending = fresh.filter((part) => !replay(part));
              const sent = pending.length > 0 ? pending : plan.slice(0, 1);
              const results = await Promise.allSettled(sent.map((part) => collect(part, partial)));
              const rejected = results.filter((result) => result.status === "rejected");
              const rejection =
                rejected.find(({ reason }) => !replayed(reason)) ??
                (rejected.length === results.length ? rejected[0] : undefined);
              const landed = results.findLastIndex((result) => result.status === "fulfilled");
              const last = results[landed];
              const final = sent[landed];
              const delivered = `delivered:${payload.action}:${payload.id}`;
              if (partial && last?.status === "fulfilled" && last.value && final) {
                const landedHome = results.find(
                  (result, index) => result.status === "fulfilled" && sent[index]?.network.id === chain.id,
                );
                const detail =
                  landedHome?.status === "fulfilled" && landedHome.value
                    ? { block: landedHome.value.blockNumber }
                    : undefined;
                if (planned[delivered]) emit(redis, account, "card", detail);
                else if (await deliver(last.value, final.network.id, detail)) {
                  redis
                    .hset(`split:${payload.body.id}`, delivered, "1")
                    .catch((error: unknown) => captureException(error, { level: "warning" }));
                }
              }
              if (rejection) {
                attempt = sent[results.indexOf(rejection)]?.call;
                if (replayed(rejection.reason)) {
                  getActiveSpan()?.setAttributes({ "panda.replay": true });
                  finished = true;
                  repeated = true;
                  return (
                    (await repair(
                      plan.filter((part) => sent.includes(part) || spent(part)),
                      partial,
                    )) ?? c.json({ code: "ok" })
                  );
                }
                await repair(lost, partial);
                throw rejection.reason;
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
                      : t("Card purchase •••• {{lastFour}}", { lastFour: card.lastFour }),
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
                await Promise.all(writes);
              } catch (error: unknown) {
                if (isTransient(error) && payload.body.spend.authorizedAt) {
                  return c.text(error.message, 569 as UnofficialStatusCode);
                }
              }
              return (
                (await repair(
                  plan.filter((part) => {
                    const key = slot(part.network.id, String(part.amount), part.timestamp);
                    return (
                      !logged.has(key) &&
                      (results[sent.indexOf(part)]?.status === "rejected" || (spent(part) && own.has(key)))
                    );
                  }),
                  partial,
                )) ?? c.json({ code: "ok" })
              );
            } catch (error: unknown) {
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
                    contexts: { tx: { call: attempt } },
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
                  cardId: payload.body.spend.cardId,
                  cardMode: authorized.mode,
                  declinedReason: `collection:${payload.action}:${functionName}:${reason}`,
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
                  cardId: payload.body.spend.cardId,
                  cardMode: authorized.mode,
                  functionName,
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
                  functionName,
                  ...revertFingerprint(error).slice(1),
                ],
                tags: {
                  unhandled: true,
                  "panda.failure": "collection",
                  "panda.function": functionName,
                  "panda.reason": reason,
                  "panda.reasonName": reasonName,
                  "panda.settlement": String(settlement),
                },
                contexts: {
                  tx: { call: attempt },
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
                await panda.program(card.tenant).updateUser({ id: payload.body.spend.userId, isActive: false });
                getActiveSpan()?.setAttributes({ "panda.suspicious": true, "panda.amount": payload.body.spend.amount });
                return c.text(error instanceof Error ? error.message : String(error), 556 as UnofficialStatusCode);
              }
              return c.text(error instanceof Error ? error.message : String(error), 569 as UnofficialStatusCode);
            }
          } finally {
            if (claim) setContext("mutex", { locked: await held(claim.settle(finished, repeated)) });
          }
        }
        default:
          return c.json({ code: "ok" });
      }
    },
  );
  async function refundable({
    id,
    spend: { amount, authorizedAmount, cardId },
  }: {
    id: string;
    spend: { amount: number; authorizedAmount?: null | number; cardId: string };
  }) {
    const [stored, card] = await Promise.all([
      database.query.transactions.findFirst({
        columns: { hashes: true, payload: true },
        where: and(eq(transactions.id, id), eq(transactions.cardId, cardId)),
      }),
      database.query.cards.findFirst({
        columns: {},
        where: eq(cards.id, cardId),
        with: { credential: { columns: { account: true } } },
      }),
    ]);
    if (!card) throw new Error("card not found");
    const settled = await retained(v.parse(Address, card.credential.account), stored);
    const excess = (authorizedAmount ?? 0) - amount;
    return settled === undefined ? excess : Math.min(excess, Math.floor(Number(settled) / 1e4) - amount);
  }
  async function retained(account: Address, stored?: { hashes: string[]; payload: unknown }) {
    const settled = paid(stored);
    if (!settled) return;
    const known = await networks;
    const [values, refunds] = await Promise.all([
      Promise.all(
        settled.parts.map(async ({ chainId = chain.id, hash, sentAt, signed, value }) => {
          const network = known.find(({ id }) => id === chainId);
          if (!network || (await collects(network, account, value, signed))) return value;
          if (hash && hash !== zeroHash && (await waiting(network, v.parse(Hash, hash), sentAt))) {
            throw new Error("collection pending");
          }
          return 0n;
        }),
      ),
      Promise.all(
        settled.refunds.map(async ({ chainId = chain.id, hash, value }) => {
          const network = known.find(({ id }) => id === chainId);
          return network && hash && hash !== zeroHash && (await failed(network, v.parse(Hash, hash))) ? 0n : value;
        }),
      ),
    ]);
    return [...values, ...refunds.map((value) => -value)].reduce((sum, value) => sum + value, 0n);
  }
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
  return {
    app,
    ready: Promise.all([networks, subscribed]).then(() => undefined),
  };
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
      cardId: payload.body.spend.cardId,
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
      cardId: payload.body.spend.cardId,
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
      cardId: payload.body.spend.cardId,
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

function classifier(database: Database, id: string, cardId: string) {
  return () =>
    isCreated(database, id, cardId).catch((error: unknown) => {
      captureException(error, { level: "error" });
      return null;
    });
}

function held(locked: Promise<boolean | undefined>) {
  return locked.catch((error: unknown) => {
    captureException(error, { level: "error" });
    return true;
  });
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
  networks: readonly Network[],
  match: (args: { amount: bigint; timestamp: bigint }) => boolean,
) {
  const logs = await Promise.all(
    networks.map((network) =>
      network.reader
        .getContractEvents({
          abi: issuerCheckerAbi,
          eventName: "Collected",
          address: network.trusted.map(({ address }) => address),
          args: { account },
          toBlock: "latest",
          fromBlock: 0n,
          strict: true,
        })
        .then((entries) => entries.map((log) => ({ ...log, network }))),
    ),
  );
  const found = logs.flat().filter(({ args }) => match(args));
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
  { amount, network, timestamp }: Required<Part>,
) {
  const tx = await database.query.transactions.findFirst({
    columns: { cardId: true, payload: true },
    where: eq(transactions.id, id),
  });
  if (
    tx &&
    (tx.cardId !== cardId ||
      v
        .parse(Stored, tx.payload)
        .bodies.some(
          (body) =>
            body.id === webhookId &&
            body.action === action &&
            (body.chainId === undefined ||
              (body.chainId === network.id &&
                body.signed === timestamp &&
                (body.collected ?? body.whole) === String(amount))),
        ))
  ) {
    return {};
  }
  const { found, free } = await findCollections(
    database,
    id,
    account,
    [network],
    (args) => args.amount === amount && args.timestamp === BigInt(timestamp),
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
    /^connection terminated|timeout exceeded when trying to connect/i.test(error.message) || isTransient(error.cause)
  );
}

function adopt(checkers: Network["trusted"], block: number, until: number) {
  for (const checker of checkers) {
    if (checker.block > block) continue;
    checker.block = block;
    checker.until = until;
  }
}

function captured(stored?: { payload: unknown }) {
  if (!stored) return false;
  const bodies = v
    .parse(Stored, stored.payload)
    .bodies.filter(({ action, status }) => action === "created" && status !== "declined");
  const parts = bodies.flatMap(({ chainId, collected: value, signed }) =>
    value === undefined ? [] : [[`${chainId}:${value}:${signed}`, BigInt(value)] as const],
  );
  if (bodies.length === 0 || parts.length < bodies.length) return bodies.length > 0;
  const total = [...new Map(parts).values()].reduce((sum, value) => sum + value, 0n);
  const { body } = v.parse(Authorized, bodies[0]);
  return total >= BigInt(Math.round((body.spend.amount / 100) * 1e6));
}

function paid(stored?: { hashes: string[]; payload: unknown }) {
  if (!stored) return;
  const all = v.parse(Stored, stored.payload).bodies;
  const bodies = all.filter(({ action, status }) => action === "completed" && status !== "declined");
  const parts = bodies.flatMap(({ chainId, collected: part, signed, whole }) => {
    const value = part ?? whole;
    return value === undefined ? [] : [[`${chainId}:${value}:${signed}`, BigInt(value)] as const];
  });
  if (parts.length === 0) return;
  const total = [...new Map(parts).values()].reduce((sum, value) => sum + value, 0n);
  const { body } = v.parse(Authorized, bodies[0]);
  if (total < BigInt(Math.round((body.spend.amount / 100) * 1e6))) return;
  const live = new Map<string, { chainId?: number; hash?: string; sentAt?: string; signed: number; value: bigint }>();
  const refunds = new Map<string, { chainId?: number; hash?: string; value: bigint }>();
  for (const [index, entry] of all.entries()) {
    const {
      chainId,
      collected: part,
      id = String(index),
      refunded,
      replaced = [],
      sentAt,
      signed,
      status,
      whole,
    } = entry;
    if (refunded !== undefined) refunds.set(id, { chainId, hash: stored.hashes[index], value: BigInt(refunded) });
    for (const key of replaced) live.delete(key);
    const value = part ?? whole;
    if (status === "declined" || value === undefined || signed === undefined) continue;
    live.set(`${chainId}:${value}:${signed}`, {
      chainId,
      hash: stored.hashes[index],
      sentAt,
      signed,
      value: BigInt(value),
    });
  }
  return { parts: [...live.values()], refunds: [...refunds.values()] };
}

function repeats(stored: undefined | { payload: unknown }, payload: v.InferOutput<typeof Transaction>) {
  const { amount, authorizedAt } = payload.body.spend;
  const authorized = authorizedAt && Math.floor(new Date(authorizedAt).getTime() / 1000);
  return v
    .parse(Stored, stored?.payload)
    .bodies.some(
      (body) =>
        body.action === "created" &&
        body.status !== "declined" &&
        (body.collected ?? body.whole) !== undefined &&
        v.is(Repeated, body) &&
        body.body.spend.amount === amount &&
        Math.floor(new Date(body.body.spend.authorizedAt).getTime() / 1000) === authorized,
    );
}

async function prepareCollection(
  card: { credential: { account: string }; mode: number; tenant: Tenant },
  payload: v.InferOutput<typeof Transaction>,
  issuer: LocalAccount,
  panda: ReturnType<typeof createPanda>,
  {
    again = false,
    hold = false,
    settled,
    stored,
    unsigned = false,
  }: { again?: boolean; hold?: boolean; settled?: bigint; stored?: { payload: unknown }; unsigned?: boolean } = {},
) {
  const account = v.parse(Address, card.credential.account);
  setTag("exa.mode", card.mode);
  const usdAmount =
    (() => {
      switch (payload.action) {
        case "updated":
          return payload.body.spend.authorizationUpdateAmount;
        case "completed": {
          if (!hold && !captured(stored)) {
            getActiveSpan()?.setAttribute(SENTRY_OP, "panda.tx.capture.force");
            return payload.body.spend.amount;
          }
          getActiveSpan()?.setAttribute(SENTRY_OP, "panda.tx.capture.settlement");
          if (!again && !payload.body.spend.authorizedAmount && repeats(stored, payload)) return 0;
          const capture =
            settled === undefined || again
              ? payload.body.spend.amount - (payload.body.spend.authorizedAmount ?? 0)
              : Math.max(0, payload.body.spend.amount - Number(settled) / 1e4);
          if (capture > 0) getActiveSpan()?.setAttribute(SENTRY_OP, "panda.tx.capture.over");
          return capture;
        }
        case "created":
        case "requested":
          return payload.body.spend.amount;
        default:
          throw new Error("unexpected action");
      }
    })() / 100;
  const amount = BigInt(Math.round(usdAmount * 1e6));
  if (amount === 0n) return { amount, functionName: null, maturity: undefined, sign: null, stamp: null };
  const authorized = Math.floor(
    (payload.body.spend.authorizedAt ? new Date(payload.body.spend.authorizedAt) : new Date()).getTime() / 1000, // TODO remove fallback
  );
  const timestamp =
    payload.action === "updated" ||
    (payload.action === "completed" && amount !== BigInt(Math.round((payload.body.spend.amount / 100) * 1e6)))
      ? authorized - Number(BigInt(`0x${payload.id.replaceAll(/[^0-9a-f]/g, "")}`) % 3600n)
      : authorized;
  if (payload.body.spend.signature && card.tenant === home()) {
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

  const functionName =
    card.mode === 0
      ? "collectDebit"
      : card.mode === 1 || usdAmount < card.mode || payload.action === "requested"
        ? "collectCredit"
        : "collectInstallments";
  const now = Math.floor(Date.now() / 1000);
  const firstMaturity = earliest(authorized) > now ? earliest(authorized) : earliest(now);
  const lastMaturity = firstMaturity + (card.mode - 1) * MATURITY_INTERVAL;
  const stamp = (value: bigint) =>
    value === amount
      ? timestamp
      : timestamp - 1 - Number(BigInt(keccak256(toBytes(payload.body.id ?? payload.id))) % 3599n);
  async function sign({
    amount: value,
    checker,
    network,
    timestamp: signed,
  }: {
    amount: bigint;
    checker?: Hex;
    network: Network;
    timestamp: number;
  }) {
    const signature = unsigned
      ? "0x"
      : await signIssuerOp(
          { account, amount: value, timestamp: signed },
          issuer,
          checker ?? network.issuerCheckers.at(-1),
          network.id,
        ); // TODO replace with payload signature
    if (functionName === "collectDebit") {
      return { functionName: "collectDebit", args: [value, BigInt(signed), signature] } as const;
    }
    if (functionName === "collectCredit") {
      return {
        functionName: "collectCredit",
        args: [BigInt(lastMaturity), value, maxUint256, BigInt(signed), signature],
      } as const;
    }
    const preview = await startSpan({ name: "query onchain state", op: "exa.preview" }, () =>
      network.reader.readContract({
        abi: exaPreviewerAbi,
        address: network.exaPreviewer,
        functionName: "utilizations",
      }),
    );
    setContext("preview", preview);
    const installments = startSpan({ name: "split installments", op: "exa.split" }, () =>
      splitInstallments(
        value,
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
    return {
      functionName: "collectInstallments",
      args: [BigInt(firstMaturity), installments.amounts, maxUint256, BigInt(signed), signature],
    } as const;
  }
  return {
    amount,
    functionName,
    installments: functionName === "collectInstallments" ? card.mode : 1,
    maturity: functionName === "collectDebit" ? undefined : BigInt(lastMaturity),
    sign,
    stamp,
  };
}

function earliest(from: number) {
  const nextMaturity = from - (from % MATURITY_INTERVAL) + MATURITY_INTERVAL;
  return nextMaturity - from < MIN_BORROW_INTERVAL ? nextMaturity + MATURITY_INTERVAL : nextMaturity;
}

const abi = [...exaPluginAbi, ...issuerCheckerAbi, ...upgradeableModularAccountAbi, ...auditorAbi, ...marketAbi];

const [transferTopic] = encodeEventTopics({ abi: erc20Abi, eventName: "Transfer" });
function collected(network: Network, frame: CallFrame) {
  const usdc = network.usdc.toLowerCase();
  const receivers = new Set(collectors(network.id).map((address) => padHex(address.toLowerCase() as Hex)));
  return transfers(frame)
    .filter(
      (log): log is TransferLog =>
        log.address === usdc &&
        log.topics?.[0] === transferTopic &&
        log.topics[2] !== undefined &&
        receivers.has(log.topics[2]),
    )
    .reduce(
      (total, { topics, data }) =>
        total + decodeEventLog({ abi: erc20Abi, eventName: "Transfer", topics, data }).args.value,
      0n,
    );
}

function covers({ amount, network, trace }: { amount: bigint; network: Network; trace: CallFrame }) {
  return !trace.output && collected(network, trace) === amount;
}

function replay({ trace }: { trace: CallFrame }) {
  return trace.output?.startsWith(toFunctionSelector("Replay()")) ?? false;
}

function replayed(error: unknown) {
  return (
    error instanceof BaseError &&
    error.cause instanceof ContractFunctionRevertedError &&
    error.cause.data?.errorName === "Replay"
  );
}

function fallback<T extends { trace: CallFrame }>(results: (null | T)[]) {
  const valid = results.filter((result): result is T => result !== null);
  const [first] = valid;
  if (!first || valid.length !== results.length) throw new Error("network failure");
  const reverted = (error: string) => valid.find(({ trace }) => trace.output?.startsWith(toFunctionSelector(error)));
  return reverted("Unauthorized()") ?? reverted("InsufficientAccountLiquidity()") ?? first;
}

function transfers({ calls, logs }: CallFrame): NonNullable<CallFrame["logs"]> {
  return [...(logs ?? []), ...(calls?.flatMap((call) => transfers(call)) ?? [])];
}

async function resignable(network: Network, trace: CallFrame, issuer: LocalAccount) {
  const frame = frames(trace).find(({ input }) =>
    input.startsWith(toFunctionSelector("checkIssuer(address,uint256,uint256,bytes)")),
  );
  if (!frame) return;
  const checker = v.parse(Address, frame.to);
  if (isAddressEqual(checker, network.issuerCheckers.at(-1) ?? issuerCheckerAddress)) return;
  if (!network.trusted.some(({ address }) => isAddressEqual(address, checker))) return;
  const trusted = await Promise.all([
    network.reader.readContract({ address: checker, abi: issuerCheckerAbi, functionName: "issuer" }),
    network.reader.readContract({ address: checker, abi: issuerCheckerAbi, functionName: "prevIssuer" }),
    network.reader.readContract({ address: checker, abi: issuerCheckerAbi, functionName: "prevIssuerTimestamp" }),
    network.reader.readContract({ address: checker, abi: issuerCheckerAbi, functionName: "prevIssuerWindow" }),
    network.reader.getBlock(),
  ]).then(
    ([current, previous, timestamp, window, block]) =>
      isAddressEqual(current, issuer.address) ||
      (isAddressEqual(previous, issuer.address) && block.timestamp <= timestamp + window),
    (error: unknown) => {
      captureException(error, { level: "error", tags: { chainId: network.id } });
      return false;
    },
  );
  return trusted ? checker : undefined;
}

const CENT = 10_000n;

function split(
  amount: bigint,
  limits: { limit: bigint | undefined; network: Network }[],
  owed: (network: Network) => bigint = () => 0n,
) {
  const known = limits.flatMap(({ limit: value, network }) =>
    value === undefined ? [] : [{ network, value: value - owed(network) }],
  );
  const pending = known.find(({ network, value }) => owed(network) > 0n && value >= amount);
  if (pending) return [{ amount, network: pending.network }];
  if (known.some(({ value }) => value >= amount)) return;
  const usable = known.filter(({ value }) => value >= CENT);
  const total = usable.reduce((sum, { value }) => sum + value, 0n);
  if (total < amount) return;
  let cumulative = 0n;
  return usable.map(({ network, value }) => {
    const start = (amount * cumulative) / total;
    cumulative += value;
    return { amount: (amount * cumulative) / total - start, network };
  });
}

function below(amount: bigint, value: bigint | undefined) {
  return value === undefined || value < amount ? value : amount - 1n;
}

function race<T>(promises: Promise<null | T>[], test: (result: T) => boolean) {
  return Promise.any(
    promises.map(async (promise) => {
      const result = await promise;
      if (result === null || !test(result)) throw new Error("uncovered");
      return result;
    }),
  ).catch(() => null);
}

function frames(frame: CallFrame): CallFrame[] {
  return [frame, ...(frame.calls?.flatMap((call) => frames(call)) ?? [])];
}

type Collection = Awaited<ReturnType<NonNullable<Awaited<ReturnType<typeof prepareCollection>>["sign"]>>>;

type Inspection = Part & { call: Collection; trace: CallFrame };

type Database = NodePgDatabase<typeof schema>;

type Part = { amount: bigint; network: Network; timestamp?: number };

type Network = {
  auditor: Hex;
  exaPreviewer: Hex;
  fees?: "auto";
  id: number;
  issuerCheckers: readonly Hex[];
  market: Hex;
  overrides: StateOverride;
  reader: PublicClient;
  tracer: Pick<typeof traceClient, "traceCall">;
  trusted: readonly { address: Hex; block: number; until: number }[];
  usdc: Hex;
  wallet: ReturnType<typeof createWallet>;
};

const IssuerChange = v.object({ address: Address, block: v.number(), chainId: v.number() });
function within<T>(promise: Promise<T>, message: string) {
  return Promise.race([
    promise,
    setTimeout(1000).then(() => {
      throw new Error(message);
    }),
  ]);
}

const Planned = v.array(v.object({ chainId: v.number(), collected: v.string(), timestamp: v.optional(v.number()) }));

const Authorized = v.looseObject({ body: v.looseObject({ spend: v.looseObject({ amount: v.number() }) }) });

const Repeated = v.looseObject({
  body: v.looseObject({ spend: v.looseObject({ amount: v.number(), authorizedAt: v.string() }) }),
});

const Update = v.looseObject({
  id: v.string(),
  body: v.looseObject({ spend: v.looseObject({ authorizationUpdateAmount: v.number() }) }),
});

const Reversal = v.looseObject({
  id: v.string(),
  body: v.looseObject({
    spend: v.looseObject({ authorizationUpdateAmount: v.number(), status: v.literal("reversed") }),
  }),
});

const Stored = v.object({
  bodies: v.array(
    v.looseObject({
      action: v.optional(v.string()),
      chainId: v.optional(v.number()),
      collected: v.optional(v.string()),
      id: v.optional(v.string()),
      refunded: v.optional(v.string()),
      replaced: v.optional(v.array(v.string())),
      sentAt: v.optional(v.string()),
      signed: v.optional(v.number()),
      whole: v.optional(v.string()),
    }),
  ),
});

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
  lastFour: string,
  spend: v.InferOutput<typeof Transaction>["body"]["spend"],
  reason: string,
  onesignal: ReturnType<typeof createOnesignal>,
) {
  await onesignal.sendPushNotification({
    userId: account,
    headings: t("Card •••• {{lastFour}} purchase rejected", { lastFour }),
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

function collects(network: Network, account: Address, value: bigint, timestamp: number, skip?: string) {
  const operation = keccak256(
    encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [value, BigInt(timestamp)]),
  );
  return Promise.all(
    network.trusted
      .filter(({ address }) => address.toLowerCase() !== skip)
      .map(({ address }) =>
        network.reader
          .readContract({ address, abi: issuerCheckerAbi, functionName: "collections", args: [account, operation] })
          .catch(uncollected),
      ),
  ).then((collections) => collections.includes(true));
}

function mined(network: Network, hash: Hash) {
  return network.reader.getTransactionReceipt({ hash }).catch((error: unknown) => {
    if (error instanceof TransactionReceiptNotFoundError) return null;
    throw error;
  });
}

async function failed(network: Network, hash: Hash) {
  const receipt = await mined(network, hash);
  return receipt?.status === "reverted";
}

async function waiting(network: Network, hash: Hash, sentAt?: string) {
  if (await mined(network, hash)) return false;
  const found = await network.reader.getTransaction({ hash }).then(
    () => true,
    (error: unknown) => {
      if (error instanceof TransactionNotFoundError) return false;
      throw error;
    },
  );
  return found || (sentAt !== undefined && Date.now() - Date.parse(sentAt) < 300_000);
}

function uncollected(error: unknown): false {
  const revert =
    error instanceof BaseError && !error.walk((cause) => cause instanceof InternalRpcError)
      ? error.walk(
          (cause) => cause instanceof ContractFunctionRevertedError || cause instanceof ContractFunctionZeroDataError,
        )
      : null;
  if (
    !revert ||
    (revert instanceof ContractFunctionRevertedError && revert.data === undefined && (revert.raw ?? "0x") !== "0x")
  ) {
    throw error;
  }
  return false;
}
