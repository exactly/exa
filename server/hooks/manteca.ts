import { vValidator } from "@hono/valibot-validator";
import {
  captureEvent,
  captureException,
  continueTrace,
  dynamicSamplingContextToSentryBaggageHeader,
  getActiveSpan,
  getClient,
  getDynamicSamplingContextFromClient,
  getIsolationScope,
  getRootSpan,
  getSpanStatusFromHttpCode,
  logger,
  setHttpStatus,
  setUser,
  startInactiveSpan,
  startSpan,
} from "@sentry/core";
import createDebug from "debug";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import { validator } from "hono/validator";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { v5 } from "uuid";
import {
  array,
  boolean,
  decimal,
  fallback,
  getDotPath,
  is,
  literal,
  nullish,
  number,
  object,
  optional,
  parse,
  picklist,
  pipe,
  record,
  regex,
  safeParse,
  string,
  transform,
  union,
  unknown,
  ValiError,
  variant,
  type InferInput,
  type InferOutput,
} from "valibot";
import { formatUnits, isHash, keccak256, parseUnits, toBytes } from "viem";

import { Address, Hash } from "@exactly/common/validation";

import { credentials, transactions } from "../database/schema";
import t, { f } from "../i18n";
import { emit } from "../utils/events";
import { inPayTrace, linked } from "../utils/payTrace";
import {
  Amount,
  classify,
  CompanyUser,
  currenciesByExchange,
  exchanges,
  extend,
  findOperation,
  isVirtual,
  lastOfframp,
  networks,
  noFunds,
  offramp,
  Offramp,
  OfframpQuote,
  offramps,
  orderStatuses,
  payFailure,
  reclaim,
  recover,
  recoverFiat,
  refundOfframp,
  sweep,
  SyntheticState,
  syntheticStatuses,
  topUpOfframp,
  transfer,
  UserOnboardingTasks,
  userStatuses,
  virtualAccountId,
  virtualAccountStatuses,
  withdrawable,
  withdrawStatuses,
} from "../utils/ramps/manteca";
import { eventTime, ramp } from "../utils/sardine";
import { tenant } from "../utils/segment";
import ServiceError from "../utils/ServiceError";
import validatorHook from "../utils/validatorHook";
import verifySignature from "../utils/verifySignature";
import {
  announce,
  describe,
  getPayment,
  refundedByMerchant,
  refunding,
  refundStatus,
  type Job,
} from "../workers/ramp/job";

import type * as schema from "../database/schema";
import type createOnesignal from "../utils/onesignal";
import type createManteca from "../utils/ramps/manteca";
import type createSardine from "../utils/sardine";
import type createSegment from "../utils/segment";
import type createRamp from "../workers/ramp/queue";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";

const unavailable = "unavailable" as const;

const debug = createDebug("exa:manteca");
Object.assign(debug, { inspectOpts: { depth: undefined } });

const DepositDetectedData = object({
  id: string(),
  asset: string(),
  amount: string(),
  userExternalId: string(),
  userNumberId: string(),
  userLegalId: string(),
  network: string(),
});

const Conversion = object({
  usdc: pipe(string(), decimal(), regex(/^\d/u), regex(/[1-9]/u)),
  fiat: pipe(string(), decimal(), regex(/^\d/u), regex(/[1-9]/u)),
  currency: string(),
});

const Payload = variant("event", [
  object({ event: literal("DEPOSIT_DETECTED"), data: DepositDetectedData }),
  object({
    event: literal("USER_ONBOARDING_UPDATE"),
    data: pipe(
      object({
        updatedTasks: array(string()),
        user: object({
          id: string(),
          numberId: string(),
          externalId: string(),
          exchange: string(),
          status: string(),
          onboarding: UserOnboardingTasks,
          platformStatus: optional(object({ CRIPTO: optional(string()) })), // cspell:ignore CRIPTO
        }),
      }),
      transform((data) => ({ ...data, userExternalId: data.user.externalId })),
    ),
  }),
  object({
    event: literal("USER_CRIPTO_STATUS_UPDATE"), // cspell:ignore CRIPTO
    data: pipe(
      object({
        id: string(),
        externalId: optional(string()),
        exchange: string(),
        status: string(),
        platformStatus: optional(object({ CRIPTO: optional(string()) })), // cspell:ignore CRIPTO
      }),
      transform((user) => ({ ...user, userExternalId: user.externalId })),
    ),
  }),
  object({ event: literal("USER_STATUS_UPDATE"), data: unknown() }),
  object({
    event: literal("USER_WALLET_STATUS_UPDATE"),
    data: pipe(
      object({
        id: string(),
        externalId: optional(string()),
        exchange: string(),
        status: string(),
        platformStatus: optional(object({ WALLET: optional(string()) })),
      }),
      transform((user) => ({ ...user, userExternalId: user.externalId })),
    ),
  }),
  object({
    event: literal("WITHDRAW_STATUS_UPDATE"),
    data: object({
      id: string(),
      externalId: optional(string()),
      asset: string(),
      amount: string(),
      legalEntity: nullish(string()),
      network: nullish(string()),
      userExternalId: string(),
      status: picklist(withdrawStatuses),
      updatedAt: optional(unknown()),
      userNumberId: string(),
      destination: Address,
      networkId: nullish(string()),
    }),
  }),
  object({
    event: literal("WITHDRAW_STATUS_UPDATE"),
    data: object({
      id: string(),
      externalId: optional(string()),
      asset: string(),
      amount: string(),
      userExternalId: optional(
        pipe(
          CompanyUser,
          transform(() => undefined),
        ),
      ),
      networkId: nullish(string()),
      status: picklist(withdrawStatuses),
      updatedAt: optional(unknown()),
    }),
  }),
  object({
    event: literal("WITHDRAW_STATUS_UPDATE"),
    data: object({
      id: string(),
      externalId: optional(string()),
      asset: string(),
      amount: string(),
      userExternalId: string(),
      status: picklist(withdrawStatuses),
      updatedAt: optional(unknown()),
      userNumberId: string(),
      network: picklist(["BANK_TRANSFER", "BREB", "PIX"]),
    }),
  }),
  object({
    event: literal("ORDER_STATUS_UPDATE"),
    data: object({
      id: string(),
      against: string(),
      asset: string(),
      assetAmount: string(),
      effectivePrice: string(),
      exchange: string(),
      externalId: fallback(nullish(string()), null),
      side: fallback(nullish(string()), null),
      status: picklist(orderStatuses),
      updatedAt: optional(unknown()),
      userExternalId: string(),
      userNumberId: string(),
    }),
  }),
  object({
    event: literal("COMPLIANCE_NOTICE"),
    data: variant("type", [
      object({
        type: literal("CLOSE_TO_OPERATION_LIMIT"),
        exchange: string(),
        legalId: string(),
        message: string(),
        payload: object({
          limit: union([number(), string()]),
          operatedAmount: union([number(), string()]),
          timeframe: string(),
        }),
      }),
      object({
        type: literal("OPERATION_LIMIT_UPDATED"),
        exchange: string(),
        legalId: optional(unknown()),
        message: string(),
        payload: object({
          expirationTime: string(),
          limitAction: string(),
          timeframe: string(),
          updateReason: string(),
        }),
      }),
      object({
        type: literal("USER_BLOCKED"),
        exchange: nullish(string()),
        payload: object({ platform: string(), expirationDate: nullish(string()) }),
      }),
      object({ type: literal("USER_UNBLOCKED"), exchange: nullish(string()), payload: object({ platform: string() }) }),
      object({ type: string(), exchange: nullish(string()), legalId: optional(unknown()) }),
    ]),
  }),
  object({
    event: literal("PAYMENT_REFUND"),
    data: object({
      amount: string(),
      amountToRefund: optional(string()),
      asset: string(),
      assetToRefund: optional(string()),
      partial: boolean(),
      paymentExternalId: optional(string()),
      paymentNumberId: string(),
      refundId: optional(string()),
      refundReason: string(),
      refundedAt: string(),
      userId: string(),
      userNumberId: string(),
    }),
  }),
  object({
    event: literal("SYNTHETIC_STATUS_UPDATE"),
    data: object({
      id: string(),
      externalId: optional(string()),
      status: union([
        picklist(syntheticStatuses),
        pipe(
          SyntheticState,
          transform(() => undefined),
        ),
      ]),
      type: string(),
      updatedAt: optional(unknown()),
      userExternalId: fallback(nullish(string()), null),
      details: fallback(nullish(object({ refundedByRecipient: fallback(nullish(boolean()), null) })), null),
      stages: fallback(
        nullish(
          record(
            string(),
            object({
              stageType: fallback(nullish(string()), null),
              internalRefund: fallback(nullish(boolean()), null),
              errors: fallback(nullish(array(string())), null),
              refundReason: fallback(nullish(string()), null),
            }),
          ),
        ),
        null,
      ),
    }),
  }),
  object({ event: literal("VIRTUAL_ACCOUNT_DEPOSIT_DETECTED"), data: unknown() }),
  object({
    event: literal("VIRTUAL_ACCOUNT_STATUS_UPDATE"),
    data: object({ externalId: nullish(string()), status: string() }),
  }),
  object({ event: literal("VIRTUAL_ACCOUNT_WITHDRAW_STATUS"), data: unknown() }),
  object({
    event: literal("VIRTUAL_ACCOUNT_TRANSFER_STATUS"),
    data: object({
      id: string(),
      type: string(),
      to: nullish(string()),
      toLegalId: nullish(string()),
      currency: string(),
      amount: string(),
      status: string(),
      reversalId: nullish(string()),
    }),
  }),
  object({
    event: literal("VIRTUAL_ACCOUNT_TRANSFER_REVERTED"),
    data: object({
      transferId: string(),
      reversalId: string(),
      type: string(),
      currency: string(),
      amount: string(),
      filledAmount: string(),
      partial: boolean(),
    }),
  }),
  object({
    event: literal("SYSTEM_NOTICE"),
    data: fallback(
      object({
        type: fallback(nullish(string()), null),
        entityType: fallback(nullish(string()), null),
        entity: fallback(
          nullish(object({ id: nullish(string()), externalId: nullish(string()), userExternalId: nullish(string()) })),
          null,
        ),
      }),
      { type: null, entityType: null, entity: null },
    ),
  }),
]);

export default function hook({
  database,
  manteca,
  mantecaWebhookKey,
  onesignal,
  pay,
  redis,
  sardine,
  segment,
}: {
  database: NodePgDatabase<typeof schema>;
  manteca: ReturnType<typeof createManteca>;
  mantecaWebhookKey: string;
  onesignal: ReturnType<typeof createOnesignal>;
  pay: ReturnType<typeof createRamp>;
  redis: Redis;
  sardine: ReturnType<typeof createSardine>;
  segment: ReturnType<typeof createSegment>;
}) {
  const checks = new WeakMap<object, ReturnType<typeof pay.getJob>>();
  const reads = new WeakMap<
    object,
    {
      synthetic: Awaited<ReturnType<typeof manteca.getSynthetic>> | typeof unavailable;
      withdraw: Awaited<ReturnType<typeof manteca.getRefund>> | typeof unavailable;
    }
  >();
  const app = new Hono().post(
    "/",
    headerValidator(mantecaWebhookKey),
    vValidator("json", Payload, async (result, c) => {
      if (result.success) return;
      const raw = safeParse(
        object({ data: object({ externalId: unknown(), network: unknown() }) }),
        await c.req.json().catch(() => null),
      );
      if (
        !raw.success ||
        (!(typeof raw.output.data.externalId === "string" && raw.output.data.externalId.startsWith(offramp)) &&
          raw.output.data.network !== "BANK_TRANSFER" &&
          raw.output.data.network !== "BREB" &&
          raw.output.data.network !== "PIX")
      ) {
        return validatorHook({ code: "bad manteca", status: 200, debug })(result, c);
      }
      getIsolationScope().setSDKProcessingMetadata({ ignoreRequestBody: true });
      captureException(new Error("bad manteca"), {
        fingerprint: ["{{ default }}", "bad manteca"],
        contexts: {
          validation: { issues: result.issues.map((issue) => ({ type: issue.type, path: getDotPath(issue) })) },
        },
      });
      return c.json({ code: "bad manteca" }, 200);
    }),
    (c, next) => {
      const payload = c.req.valid("json");
      const client = getClient();
      const [kind, external, own, status] =
        payload.event === "DEPOSIT_DETECTED"
          ? ["deposit", undefined, payload.data.id, "detected"]
          : payload.event === "ORDER_STATUS_UPDATE"
            ? ["order", payload.data.externalId, payload.data.id, payload.data.status.toLowerCase()]
            : payload.event === "WITHDRAW_STATUS_UPDATE"
              ? ["withdraw", payload.data.externalId, payload.data.id, payload.data.status.toLowerCase()]
              : payload.event === "SYNTHETIC_STATUS_UPDATE"
                ? [
                    "synthetic",
                    payload.data.externalId,
                    payload.data.id,
                    payload.data.status?.toLowerCase() ?? "unknown",
                  ]
                : payload.event === "VIRTUAL_ACCOUNT_TRANSFER_STATUS"
                  ? ["transfer", `${transfer}${payload.data.id}`, undefined, payload.data.status.toLowerCase()]
                  : payload.event === "VIRTUAL_ACCOUNT_TRANSFER_REVERTED"
                    ? ["transfer", `${transfer}${payload.data.transferId}`, undefined, "reverted"]
                    : [];
      if (
        external?.startsWith(offramp) ||
        (payload.event === "WITHDRAW_STATUS_UPDATE" &&
          "network" in payload.data &&
          (payload.data.network === "BANK_TRANSFER" ||
            payload.data.network === "BREB" ||
            payload.data.network === "PIX"))
      ) {
        getIsolationScope().setSDKProcessingMetadata({ ignoreRequestBody: true });
      }
      const id = external?.replace(/^(?:refund|topup)-/, "") ?? own;
      if (!id || isHash(id) || !client) return next();
      const hash = keccak256(toBytes(id));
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
            { name: `manteca.${kind}.${status}`, op: `manteca.${kind}.${status}`, attributes: { "ramp.id": id } },
            async (span) => {
              await next();
              span.setStatus(getSpanStatusFromHttpCode(c.res.status));
            },
          ),
      );
    },
    async (c, next) => {
      const payload = c.req.valid("json");
      const traced =
        payload.event === "PAYMENT_REFUND"
          ? { kind: "refund", reference: payload.data.paymentExternalId, status: undefined }
          : payload.event === "WITHDRAW_STATUS_UPDATE" ||
              payload.event === "SYNTHETIC_STATUS_UPDATE" ||
              payload.event === "ORDER_STATUS_UPDATE"
            ? {
                kind: payload.event.split("_")[0]?.toLowerCase(),
                reference: payload.data.externalId,
                status: payload.data.status?.toLowerCase(),
              }
            : undefined;
      const prefix = /^(refund|topup)-/.exec(traced?.reference ?? "")?.[1];
      const userOpHash = traced?.reference?.replace(/^(?:refund|topup)-/, "").toLowerCase();
      if (!userOpHash || !isHash(userOpHash)) return next();
      const start = Date.now();
      const check = pay.getJob(userOpHash);
      checks.set(c, check);
      const lookup: { done: boolean; job?: Awaited<typeof check> } = { done: false };
      const read = check.then(
        (job) => Object.assign(lookup, { done: true, job }),
        () => Object.assign(lookup, { done: true }),
      );
      const active = getActiveSpan();
      const request = active && getRootSpan(active);
      await next();
      const end = Date.now();
      const status = c.res.status;
      function send(job: Awaited<typeof check>, linkBack: boolean) {
        const code = job?.data.code;
        if (!code) return;
        const { account, timestamp } = job.data;
        const hash = parse(Hash, userOpHash);
        const synthetic =
          !prefix &&
          payload.event === "SYNTHETIC_STATUS_UPDATE" &&
          payload.data.status &&
          payload.data.status !== "CANCELLED"
            ? { id: payload.data.id, status: payload.data.status }
            : undefined;
        let fetched: Parameters<typeof refundedByMerchant>[0];
        const sent = (
          synthetic
            ? Promise.resolve(synthetic)
            : getPayment(
                {
                  getPaymentLock: (lockCode) => manteca.getPaymentLock(lockCode),
                  getRefund: (id) => {
                    if (
                      prefix === "refund" &&
                      payload.event === "WITHDRAW_STATUS_UPDATE" &&
                      payload.data.status !== "PENDING"
                    ) {
                      return Promise.resolve(payload.data);
                    }
                    const known = reads.get(c)?.withdraw;
                    return known === undefined || known === unavailable
                      ? manteca.getRefund(id)
                      : Promise.resolve(known);
                  },
                  getSynthetic: (id) => {
                    const known = reads.get(c)?.synthetic;
                    return (
                      !prefix &&
                      payload.event === "SYNTHETIC_STATUS_UPDATE" &&
                      payload.data.status === "CANCELLED" &&
                      payFailure(payload.data.stages)
                        ? Promise.resolve({
                            id: payload.data.id,
                            details: payload.data.details,
                            stages: payload.data.stages,
                            status: payload.data.status,
                          })
                        : known === undefined || known === unavailable
                          ? manteca.getSynthetic(id)
                          : Promise.resolve(known)
                    ).then((found) => (fetched = found));
                  },
                },
                () => Promise.resolve(job),
                {
                  code,
                  payload: () =>
                    database.query.transactions
                      .findFirst({ where: eq(transactions.id, hash), columns: { payload: true } })
                      .then((recorded) => recorded?.payload),
                  success: true,
                  timestamp: () => Promise.resolve(timestamp),
                  userOpHash: hash,
                },
              )
        ).then(
          (payment) => {
            if (!payment) return;
            emit(redis, account, "pay", { data: { userOpHash: hash, ...payment } });
            if (
              payload.event === "PAYMENT_REFUND" ||
              (payload.event === "SYNTHETIC_STATUS_UPDATE" && refundedByMerchant(payload.data)) ||
              (payment.status !== "EXPIRED" && refundedByMerchant(fetched))
            ) {
              return;
            }
            return announce(onesignal, account, hash, payment, job.data.payment)?.catch((error: unknown) =>
              captureException(error, { level: "error" }),
            );
          },
          (error: unknown) => captureException(error, { level: "error" }),
        );
        const attributes = { "pay.code": code, "pay.userOpHash": userOpHash };
        const name = [prefix, traced?.kind, traced?.status].filter(Boolean).join(" ");
        inPayTrace(code, () => {
          const span = startInactiveSpan({
            name,
            op: "pay.hook",
            startTime: start,
            attributes,
            links: linked(request, "request"),
          });
          if (linkBack) request?.addLink({ context: span.spanContext(), attributes: { "sentry.link.type": "pay" } });
          setHttpStatus(span, status);
          span.end(end);
          logger.info("pay hook", { ...attributes, "pay.hook": name });
        });
        return sent;
      }
      if (!lookup.done) {
        read
          .then(() => send(lookup.job, false))
          .catch((error: unknown) => captureException(error, { level: "warning" }));
        return;
      }
      try {
        send(lookup.job, true)?.catch((error: unknown) => captureException(error, { level: "warning" }));
      } catch (error: unknown) {
        captureException(error, { level: "warning" });
      }
    },
    async (c) => {
      const payload = c.req.valid("json");

      if (payload.event === "USER_STATUS_UPDATE") {
        return c.json({ code: "deprecated" }, 200);
      }

      if (payload.event === "SYSTEM_NOTICE") {
        captureEvent({
          message: "MantecaSystemNotice",
          level: "info",
          fingerprint: ["{{ default }}", String(payload.data.type)],
          contexts: { details: payload.data },
        });
        return c.json({ code: "ok" }, 200);
      }

      if (payload.event === "COMPLIANCE_NOTICE") {
        // TODO evaluate send a push notification
        captureEvent({
          message: "MantecaComplianceNotice",
          level: "info",
          fingerprint: ["{{ default }}", payload.data.type],
          contexts: {
            details: {
              type: payload.data.type,
              ...("exchange" in payload.data && payload.data.exchange && { exchange: payload.data.exchange }),
              ...("payload" in payload.data && payload.data.payload),
            },
          },
          ...(payload.data.type === "OPERATION_LIMIT_UPDATED" && {
            tags: { legalId: "legalId" in payload.data && !!payload.data.legalId },
          }),
        });
        return c.json({ code: "ok" }, 200);
      }

      if (payload.event === "VIRTUAL_ACCOUNT_DEPOSIT_DETECTED" || payload.event === "VIRTUAL_ACCOUNT_WITHDRAW_STATUS") {
        return c.json({ code: "ok" }, 200);
      }

      if (payload.event === "VIRTUAL_ACCOUNT_STATUS_UPDATE") {
        const { externalId, status } = payload.data;
        if (!externalId) return c.json({ code: "ok" }, 200);
        const [id = "", currency = ""] = externalId.split("-");
        const owner = safeParse(Address, `0x${id}`);
        if (!owner.success || !isVirtual(currency)) {
          captureException(new Error("unknown virtual account"), {
            level: "warning",
            contexts: { details: { externalId, status } },
          });
          return c.json({ code: "unknown virtual account" }, 200);
        }
        setUser({ id: owner.output });
        switch (classify("virtual account", virtualAccountStatuses, status, "UNKNOWN")) {
          case "ACTIVE":
            activated(owner.output, externalId);
            break;
          case "FAILED":
          case "INACTIVE":
            captureEvent({
              message: "MantecaVirtualAccountUnavailable",
              level: "error",
              tags: { status },
              contexts: { details: { currency } },
            });
            break;
        }
        emit(redis, owner.output, "ramp");
        return c.json({ code: "ok" }, 200);
      }

      if (payload.event === "VIRTUAL_ACCOUNT_TRANSFER_STATUS") {
        const { amount, currency, id, reversalId, status, to, toLegalId, type } = payload.data;
        if (type === "DEPOSIT" && status === "CANCELLED" && reversalId) {
          await revert(id, to, { id, reversalId, currency, amount }, manteca);
          return c.json({ code: "ok" }, 200);
        }
        if (type !== "DEPOSIT" || status !== "COMPLETED") return c.json({ code: "ok" }, 200);
        const owner = to ? await manteca.getOwner(to) : undefined;
        if (!owner || (currency === "BRL" && !toLegalId)) {
          captureException(new Error("unknown virtual account"), { level: "error", contexts: { details: { id } } });
          return c.json({ code: "unknown virtual account" }, 200);
        }
        setUser({ id: owner });
        await manteca.rampOn(owner, toLegalId ?? undefined, id, currency, amount).catch(async (error: unknown) => {
          if (
            error instanceof Error &&
            ["blocked uif", "user blocked", "user needs extra doc"].includes(error.message)
          ) {
            captureEvent({
              message: "MantecaTransferRejected",
              level: "error",
              tags: { code: error.message },
              contexts: { details: { id, currency, amount } },
            });
            if (error.message !== "user blocked") {
              notifyHeld(
                onesignal,
                owner,
                error.message,
                currency,
                `https://exact.ly/manteca-transfer/${id}/blocked`,
              ).catch((error_: unknown) => captureException(error_, { level: "error" }));
            }
            return;
          }
          if (error instanceof Error && ["no funds", "operation blocked"].includes(error.message)) {
            if (error.message === "no funds" && (await manteca.getSynthetic(`${transfer}${id}`))) return;
            captureException(error, {
              level: "warning",
              fingerprint: ["{{ default }}", error.message],
              contexts: { details: { id, code: error.message } },
            });
            throw error;
          }
          if (!(error instanceof Error && error.message === "invalid order size")) throw error;
          captureEvent({
            message: "MantecaTransferBelowMinimum",
            level: "warning",
            contexts: { details: { id, currency, amount } },
          });
          onesignal
            .sendPushNotification({
              userId: owner,
              headings: t("Deposit below minimum"),
              contents: t("{{amount}} {{asset}} is below the minimum to convert and stays in your bank account", {
                amount: f(amount),
                asset: currency,
              }),
              idempotencyKey: v5(
                `https://exact.ly/manteca-minimum/${owner}/${new Date().toISOString().slice(0, 10)}`,
                v5.URL,
              ),
            })
            .catch((error_: unknown) => captureException(error_, { level: "error" }));
        });
        return c.json({ code: "ok" }, 200);
      }

      if (payload.event === "VIRTUAL_ACCOUNT_TRANSFER_REVERTED") {
        if (!payload.data.partial) return c.json({ code: "ok" }, 200);
        const { to } = await manteca.getTransfer(payload.data.transferId);
        await revert(payload.data.transferId, to, payload.data, manteca);
        return c.json({ code: "ok" }, 200);
      }

      if (payload.event === "PAYMENT_REFUND") {
        const userOpHash = payload.data.paymentExternalId?.toLowerCase();
        const lookup = userOpHash !== undefined && isHash(userOpHash);
        if (lookup) await append(database, userOpHash, "refundedAt", { refundedAt: payload.data.refundedAt });
        const missed: string[] = [];
        const deadline = sleep(3000, "missed" as const, { ref: false });
        const within = <T>(name: string, promise: Promise<T>) =>
          Promise.race([
            promise.catch((error: unknown) => {
              captureException(error, { level: "warning" });
              return unavailable;
            }),
            deadline,
          ]).then((result) => {
            if (result !== "missed") return result;
            missed.push(name);
            return unavailable;
          });
        const [operation, refund] = await Promise.all([
          within("operation", findOperation(userOpHash)),
          lookup &&
            Promise.all([
              within("withdraw", manteca.getRefund(userOpHash)),
              within("synthetic", manteca.getSynthetic(userOpHash)),
              within("check", Promise.resolve(checks.get(c))),
            ]).then(([withdraw, synthetic, check]) => {
              reads.set(c, { synthetic, withdraw });
              return {
                withdraw,
                synthetic,
                automatic:
                  (withdraw && withdraw !== unavailable) ||
                  (synthetic && synthetic !== unavailable && synthetic.status !== "CANCELLED")
                    ? "none"
                    : withdraw === unavailable || synthetic === unavailable || check === unavailable
                      ? unavailable
                      : refunding(check),
              };
            }),
        ]);
        if (operation && operation !== unavailable) setUser({ id: operation.sender });
        trackPayment(
          checks.get(c),
          userOpHash,
          (userId, properties) =>
            segment.track({
              userId,
              event: "PayRefund",
              messageId: v5(
                `https://exact.ly/pay-refund/${payload.data.refundId ?? `${properties.id}/${payload.data.refundedAt}`}`,
                v5.URL,
              ),
              timestamp: occurred(payload.data.refundedAt),
              properties: {
                ...properties,
                amount: Number(payload.data.amount),
                currency: properties.currency ?? payload.data.asset,
                partial: payload.data.partial,
                reason: payload.data.refundReason,
                type: "merchant",
                usdAmount:
                  payload.data.amountToRefund !== undefined &&
                  ["USD", "USDC", "USDT"].includes(payload.data.assetToRefund ?? "")
                    ? Number(payload.data.amountToRefund)
                    : undefined,
              },
            }),
          operation && operation !== unavailable ? operation.sender : undefined,
        );
        captureEvent({
          message: "MantecaPaymentRefund",
          level: "error",
          tags: refund
            ? {
                automatic: refund.automatic,
                synthetic: refund.synthetic === unavailable ? unavailable : (refund.synthetic?.status ?? "none"),
                withdraw: refund.withdraw === unavailable ? unavailable : (refund.withdraw?.status ?? "none"),
              }
            : {},
          contexts: {
            details: payload.data,
            ...(refund &&
              refund.withdraw &&
              refund.withdraw !== unavailable && {
                withdraw: { id: refund.withdraw.id, amount: refund.withdraw.amount },
              }),
            ...(missed.length > 0 && { deadline: { missed } }),
          },
        });
        return c.json({ code: "ok" }, 200);
      }

      if (payload.event === "SYNTHETIC_STATUS_UPDATE") {
        const { details: recipient, stages: phases, updatedAt, userExternalId, ...details } = payload.data;
        await identify(details.externalId);
        const failure = details.status === "CANCELLED" ? payFailure(phases) : undefined;
        if (failure) getActiveSpan()?.setAttributes({ "pay.failure": failure });
        if (
          details.status &&
          !(await append(database, details.externalId, "status", { status: details.status })) &&
          (await paying(c))
        ) {
          return c.json({ code: "no transaction" }, 503);
        }
        const isOfframp = details.externalId?.startsWith(offramp);
        if (isOfframp || details.externalId?.startsWith(transfer)) {
          const account = safeParse(Address, `0x${userExternalId}`);
          if (account.success) setUser({ id: account.output });
        }
        captureEvent({ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details } });
        if (details.status === "COMPLETED") {
          trackPayment(checks.get(c), details.externalId, (userId, properties) =>
            segment.track({
              userId,
              event: "PayCompleted",
              messageId: v5(`https://exact.ly/pay-completed/${properties.id}`, v5.URL),
              timestamp: occurred(updatedAt),
              properties,
            }),
          );
        }
        const steps = Object.values(phases ?? {});
        if (details.status === "CANCELLED" && !refundedByMerchant({ details: recipient, stages: phases })) {
          trackPayment(checks.get(c), details.externalId, (userId, properties) =>
            segment.track({
              userId,
              event: "PayRejected",
              messageId: v5(`https://exact.ly/pay-rejected/${properties.id}`, v5.URL),
              timestamp: occurred(updatedAt),
              properties: {
                ...properties,
                reason:
                  steps.flatMap(({ errors }) => errors ?? []).at(-1) ??
                  steps.find(({ refundReason }) => refundReason)?.refundReason ??
                  undefined,
              },
            }),
          );
        }
        if (details.externalId?.startsWith(transfer)) {
          if (details.status === "CANCELLED") {
            captureEvent({ message: "MantecaTransferConversionCancelled", level: "error", contexts: { details } });
          }
          if (details.status !== "COMPLETED") return c.json({ code: "ok" }, 200);
          const synthetic = await manteca.getRampSynthetic(details.id);
          const account = safeParse(Address, `0x${synthetic.userExternalId}`);
          if (account.success) setUser({ id: account.output });
          const credential =
            account.success &&
            (await database.query.credentials.findFirst({
              columns: { id: true, source: true },
              where: eq(credentials.account, account.output),
            }));
          if (!account.success || !credential) {
            captureException(new Error("credential not found"), {
              level: "error",
              contexts: { details: { account: synthetic.userExternalId, synthetic: synthetic.id } },
            });
            return c.json({ code: "credential not found" }, 200);
          }
          const { usdc, fiat, currency } = parse(Conversion, {
            usdc: synthetic.details.assetAmountOperated,
            fiat: synthetic.details.againstAmountOperated,
            currency: Object.values(synthetic.stages).find(({ stageType }) => stageType === "ORDER")?.against,
          });
          sardine
            .customer(
              ramp("manteca", "onramp", {
                account: account.output,
                credentialId: credential.id,
                id: synthetic.id,
                usdc: Number(usdc),
                fiat: { amount: Number(fiat), currency },
              }),
            )
            .catch((error: unknown) => captureException(error, { level: "error" }));
          segment.track({
            messageId: v5(`https://exact.ly/manteca-synthetic/${synthetic.id}/onramp`, v5.URL),
            userId: account.output,
            event: "Onramp",
            properties: {
              currency,
              amount: Number(fiat),
              provider: "manteca",
              source: credential.source,
              usdcAmount: Number(usdc),
            },
          });
          onesignal
            .sendPushNotification({
              userId: account.output,
              headings: t("Deposited funds"),
              contents: t("{{amount}} {{asset}} deposited", { amount: f(fiat), asset: currency }),
              idempotencyKey: v5(`https://exact.ly/manteca-synthetic/${synthetic.id}/deposited`, v5.URL),
            })
            .catch((error: unknown) => captureException(error, { level: "error" }));
          return c.json({ code: "ok" }, 200);
        }
        const { externalId } = details;
        if (!externalId?.startsWith(offramp) || (details.status !== "CANCELLED" && details.status !== "COMPLETED")) {
          return c.json({ code: "ok" }, 200);
        }
        let recovery:
          | undefined
          | {
              credentialId: string;
              refused: (asset: string, error: Error) => Promise<void>;
              user: string;
              waiting: InferOutput<typeof Waiting>;
            };
        try {
          const synthetic = await manteca.getRampSynthetic(details.id);
          const stages = Object.values(synthetic.stages);
          const payout =
            details.status === "COMPLETED"
              ? stages.find(
                  ({ stageType, asset }) => stageType === "WITHDRAW" && !!asset && Object.hasOwn(offramps, asset),
                )
              : undefined;
          const withdrawId = safeParse(string(), payout?.withdrawId);
          const receipt = withdrawId.success
            ? manteca.getFullWithdraw(withdrawId.output).catch((error: unknown) => {
                captureException(error, { level: "warning", contexts: { offramp: { id: externalId } } });
              })
            : undefined;
          const paid = safeParse(Amount, payout?.amount);
          const destination = safeParse(object({ address: string() }), payout?.destination);
          if (payout && !paid.success) {
            captureException(new ValiError(paid.issues), {
              level: "error",
              contexts: { offramp: { id: externalId, provider: "manteca" } },
            });
          }
          let account = safeParse(Address, `0x${synthetic.userExternalId}`);
          if (account.success) setUser({ id: account.output });
          let company = false;
          let waiting: InferOutput<typeof Waiting> = [];
          const settle = async (status: string, reclaimable?: Record<string, string>) => {
            const withdraw = await receipt;
            const previous = database.$with("previous").as(
              database
                .select({
                  id: transactions.id,
                  waiting: sql<unknown>`${transactions.payload}->'waiting'`.as("waiting"),
                })
                .from(transactions)
                .where(eq(transactions.id, externalId))
                .for("update"),
            );
            const [row] = await database
              .with(previous)
              .update(transactions)
              .set({
                payload: sql`(${transactions.payload} - 'waiting') || ${JSON.stringify({
                  status,
                  ...(reclaimable && { reclaimable }),
                  ...(paid.success && { amount: Number(paid.output) }),
                  ...(destination.success && { destination: destination.output.address }),
                })}::jsonb || jsonb_build_object('raw', COALESCE(${transactions.payload}->'raw', '{}'::jsonb) || ${JSON.stringify(
                  { synthetic, ...(withdraw?.nationalId && { withdraw }) },
                )}::jsonb)`,
              })
              .from(previous)
              .where(and(eq(transactions.id, previous.id), sql`${transactions.payload}->>'type' = 'offramp'`))
              .returning({
                credentialId: transactions.credentialId,
                operation: sql<null | string>`${transactions.payload}->>'operation'`,
                reclaimed: sql<boolean | null>`(${transactions.payload}->>'reclaimed')::boolean`,
                refund: sql<boolean>`${transactions.payload} ? 'refund'`,
                support: sql<boolean>`${transactions.payload} ? 'support'`,
                waiting: previous.waiting,
              });
            const deposits = safeParse(Waiting, row?.waiting);
            if (deposits.success) waiting = deposits.output;
            if (account.success) emit(redis, account.output, "activity");
            const operation = safeParse(Hash, row?.operation);
            if (
              company &&
              account.success &&
              operation.success &&
              is(picklist(syntheticStatuses), status) &&
              !(status === "CANCELLED" && row?.refund && !row.support)
            ) {
              emit(redis, account.output, "pay", {
                data: {
                  userOpHash: operation.output,
                  ...(status === "CANCELLED"
                    ? { status: row?.support ? "EXPIRED" : "REFUNDING" }
                    : { id: externalId, status }),
                },
              });
            }
            if (row?.credentialId && !reclaimable && !company)
              recovery = { credentialId: row.credentialId, refused, user: synthetic.userNumberId, waiting };
            return row;
          };
          let outcome: {
            contents: ReturnType<typeof t>;
            headings: ReturnType<typeof t>;
            refunded: (rest: ReturnType<typeof f>) => ReturnType<typeof t>;
          };
          const notify = (headings: ReturnType<typeof t>, contents: ReturnType<typeof t>, step?: string) => {
            if (!account.success) return;
            onesignal
              .sendPushNotification({
                userId: account.output,
                headings,
                contents,
                idempotencyKey: v5(
                  `https://exact.ly/offramp/${synthetic.id}/${details.status}${step ? `/${step}` : ""}`,
                  v5.URL,
                ),
              })
              .catch((error: unknown) => captureException(error, { level: "error" }));
          };
          const refused = async (asset: string, error: Error) => {
            if (!account.success) return;
            const held = waiting.filter((deposit) => deposit.asset === asset);
            if (held.length === 0) {
              if (error.message !== "invalid order size") {
                captureEvent({
                  message: "MantecaDepositHeld",
                  level: "warning",
                  tags: { reason: error.message },
                  contexts: { deposit: { id: `${synthetic.id}-${asset}`, asset } },
                });
              }
              return;
            }
            for (const deposit of held) {
              await hold(error, account.output, onesignal, "deposit", deposit).catch((error_: unknown) =>
                captureException(error_, { level: "error" }),
              );
            }
          };
          const unconfirmed = () =>
            paid.success
              ? notify(t("Withdraw completed"), t("Your funds are on the way to your bank"))
              : notify(
                  t("Withdrawal in progress"),
                  t("We're checking your withdrawal. Contact support if it doesn't arrive."),
                  "review",
                );
          const funding = stages.find(({ stageType }) => stageType === "DEPOSIT");
          const quoted = await database.query.transactions.findFirst({
            where: eq(transactions.id, externalId),
            columns: { payload: true },
            with: { credential: { columns: { account: true } } },
          });
          const typed = safeParse(
            object({ pay: object({ amount: string() }), holder: object({ name: string() }) }),
            quoted?.payload,
          );
          if (typed.success && quoted) {
            company = true;
            account = safeParse(Address, quoted.credential?.account);
            if (account.success) setUser({ id: account.output });
          }
          const fallbackEntity =
            funding?.legalEntity ?? stages.find(({ stageType }) => stageType === "ORDER")?.legalEntity ?? undefined;
          if (is(OfframpQuote, quoted?.payload)) {
            if (details.status === "COMPLETED") {
              await settle(details.status);
              if (typed.success) {
                notify(
                  t("Payment completed"),
                  t("You paid {{amount}} to {{merchant}}", {
                    amount: f(typed.output.pay.amount, quoted.payload.currency),
                    merchant: typed.output.holder.name.trim(),
                  }),
                );
              } else if (paid.success && payout?.asset) {
                notify(
                  t("Withdraw completed"),
                  t("{{amount}} {{asset}} withdrawn", { amount: f(paid.output), asset: payout.asset }),
                );
              } else unconfirmed();
              return c.json({ code: "ok" }, 200);
            }
            await settle(details.status);
            if (
              company &&
              stages.some(({ stageType }) => stageType === "ORDER") &&
              !stages.some(({ stageType }) => stageType === "ORDER_REVERSAL")
            ) {
              captureEvent({ message: "MantecaPayCanceledAfterOrder", level: "error", contexts: { details } });
            }
            const assets = safeParse(
              object({ assets: pipe(string(), regex(/^\d+$/)), chainId: number() }),
              quoted.payload,
            );
            const { currency } = quoted.payload;
            const report = async (reason: string, error?: unknown) => {
              const [stored] = await database
                .update(transactions)
                .set({ payload: sql`${transactions.payload} || ${JSON.stringify({ support: reason })}::jsonb` })
                .where(and(eq(transactions.id, externalId), sql`NOT ${transactions.payload} ? 'refund'`))
                .returning({ id: transactions.id });
              if (!stored) return c.json({ code: "ok" }, 200);
              if (account.success && is(Transferring, quoted.payload)) {
                emit(redis, account.output, "pay", {
                  data: { userOpHash: quoted.payload.operation, status: "EXPIRED" },
                });
              }
              captureEvent({
                message: "MantecaOfframpCanceledAfterWithdraw",
                level: "error",
                tags: { reason },
                contexts: {
                  details,
                  refund: {
                    currency,
                    externalId: `refund-${externalId}`,
                    ...(assets.success && { amount: formatUnits(BigInt(assets.output.assets), 6) }),
                  },
                  ...(error instanceof Error && {
                    error: {
                      message: error.message,
                      ...(error.cause instanceof ServiceError && {
                        status: error.cause.status,
                        response: String(error.cause.cause),
                      }),
                    },
                  }),
                },
              });
              notify(
                company ? t("The payment failed") : t("Withdraw canceled"),
                t("Contact support to recover your funds."),
                "support",
              );
              if (reason === "no funds" && account.success && assets.success) {
                await topUpOfframp(manteca, externalId, account.output, BigInt(assets.output.assets), currency);
              }
              return c.json({ code: "ok" }, 200);
            };
            if ("support" in quoted.payload) return c.json({ code: "ok" }, 200);
            if (!account.success || !assets.success) return await report("no refund address");
            const amount = BigInt(assets.output.assets);
            const refund = await refundOfframp(
              manteca,
              externalId,
              account.output,
              amount,
              currency,
              assets.output.chainId,
            );
            if (refund instanceof Error) return await report(refund.message, refund);
            await database
              .update(transactions)
              .set({
                payload: sql`(${transactions.payload} - 'support') || ${JSON.stringify({ refund: refund.id })}::jsonb`,
              })
              .where(eq(transactions.id, externalId));
            if (refund.status !== "PENDING" && is(Transferring, quoted.payload)) {
              emit(redis, account.output, "pay", {
                data: { userOpHash: quoted.payload.operation, status: refundStatus[refund.status] },
              });
            }
            captureEvent({
              message: "MantecaOfframpCanceledAfterWithdraw",
              level: "warning",
              contexts: { details, refund: { currency, amount: formatUnits(amount, 6), withdraw: refund.id } },
            });
            notify(
              company ? t("The payment failed") : t("Withdraw canceled"),
              company
                ? t("Your funds are on the way back to your account.")
                : t("{{amount}} USDC is on its way back to your account.", { amount: f(formatUnits(amount, 6)) }),
            );
            return c.json({ code: "ok" }, 200);
          }
          const amounts = new Map<string | undefined, bigint>();
          if (details.status === "COMPLETED") {
            const deposits = stages.filter(({ stageType }) => stageType === "DEPOSIT");
            const deposited = deposits.reduce(
              (total, { detectedAmount }) => total + parseUnits(detectedAmount ?? "0", 18),
              0n,
            );
            if (deposited <= 0n || deposits.some(({ detectedAmount }) => !detectedAmount)) {
              captureEvent({
                message: "MantecaOfframpDepositUnexpected",
                level: "error",
                tags: { reason: deposits.length === 0 ? "no deposit" : "no amount" },
                contexts: { details, leftover: { deposited: formatUnits(deposited, 18) } },
              });
              await settle(details.status);
              unconfirmed();
              return c.json({ code: "ok" }, 200);
            }
            const ordered = stages.filter(({ stageType }) => stageType === "ORDER");
            const sales = await Promise.all(
              ordered
                .filter((stage): stage is typeof stage & { orderId: string } => !!stage.orderId)
                .map(({ orderId }) => manteca.getOrder(orderId).then((order) => ({ order }))),
            );
            const sold = sales.reduce((total, { order }) => total + parseUnits(order.filledAmount, 18), 0n);
            const entity = sales[0]?.order.legalEntity ?? fallbackEntity;
            const reason =
              ordered.length === 0
                ? "no order"
                : sales.length === ordered.length
                  ? sold > deposited
                    ? "sold above deposit"
                    : new Set(sales.map(({ order }) => order.legalEntity ?? undefined)).size > 1 ||
                        (funding?.legalEntity && entity !== funding.legalEntity)
                      ? "mixed entities"
                      : sales.find(
                          ({ order }) =>
                            order.userNumberId !== synthetic.userNumberId ||
                            order.side !== "SELL" ||
                            order.asset !== "USDC" ||
                            parseUnits(order.filledAmount, 18) < 0n ||
                            order.status === "PENDING",
                        ) && "unexpected order"
                  : "no order id";
            const totals = { deposited: formatUnits(deposited, 18), sold: formatUnits(sold, 18) };
            await settle(!reason && sold === 0n ? "CANCELLED" : details.status);
            if (reason) {
              captureEvent({
                message: "MantecaOfframpOrderUnexpected",
                level: "error",
                tags: { reason },
                contexts: { details, leftover: totals, orders: { orders: sales.map(({ order }) => order) } },
              });
              unconfirmed();
              return c.json({ code: "ok" }, 200);
            }
            const leftover = withdrawable(deposited - sold);
            const pesos = paid.success ? paid.output : undefined;
            const withdrawn = {
              amount: f(pesos ?? formatUnits(sold, 18)),
              asset: pesos && payout?.asset ? payout.asset : "USDC",
              rest: f(formatUnits(leftover, 18)),
            };
            if (leftover === 0n) {
              notify(t("Withdraw completed"), t("{{amount}} {{asset}} withdrawn", withdrawn));
              return c.json({ code: "ok" }, 200);
            }
            outcome =
              sold === 0n
                ? {
                    headings: t("Withdraw canceled"),
                    contents: t("{{amount}} USDC withdraw canceled", { amount: withdrawn.rest }),
                    refunded: (rest) => t("{{amount}} USDC is on its way back to your account.", { amount: rest }),
                  }
                : {
                    headings: t("Withdraw completed"),
                    contents: t("{{amount}} {{asset}} withdrawn", withdrawn),
                    refunded: (rest) =>
                      t("{{amount}} {{asset}} withdrawn. {{rest}} USDC is on its way back to your account.", {
                        ...withdrawn,
                        rest,
                      }),
                  };
            captureEvent({
              message: "MantecaOfframpLeftover",
              level: "info",
              tags: { leftover: formatUnits(leftover, 18) },
              contexts: { details, leftover: totals },
            });
            amounts.set(entity, leftover);
          } else {
            const refunds = stages.filter(({ stageType }) => stageType === "REFUND");
            const usdc = refunds.filter(
              ({ assetToRefund, internalRefund }) => assetToRefund === "USDC" && internalRefund === true,
            );
            const amount = usdc.reduce(
              (total, { amountToRefund }) => total + parseUnits(amountToRefund ?? "0", 18),
              0n,
            );
            const owed = new Map<string, bigint>();
            for (const { assetToRefund, amountToRefund, internalRefund } of refunds) {
              if (internalRefund !== true || !is(Offramp.entries.against, assetToRefund)) continue;
              const told = safeParse(Refunded, amountToRefund);
              if (!told.success) continue;
              const refunded = parseUnits(told.output, 18);
              if (refunded > 0n) owed.set(assetToRefund, (owed.get(assetToRefund) ?? 0n) + refunded);
            }
            const untold = refunds.some(
              ({ assetToRefund, amountToRefund, internalRefund }) =>
                internalRefund === true && is(Offramp.entries.against, assetToRefund) && !is(Refunded, amountToRefund),
            );
            const reclaimable = owed.size > 0;
            const settled = await settle(
              details.status,
              reclaimable
                ? Object.fromEntries([...owed].map(([asset, total]) => [asset, formatUnits(total, 18)]))
                : undefined,
            );
            const buyBack = async () =>
              settled?.reclaimed ??
              (settled?.credentialId
                ? await release(
                    database,
                    manteca,
                    settled.credentialId,
                    synthetic.userNumberId,
                    waiting,
                    refused,
                    new Set(owed.keys()),
                    onesignal,
                    externalId,
                  ).catch((error: unknown) => {
                    captureException(error, {
                      level: "error",
                      ...(waiting.length > 0 && { contexts: { waiting: { deposits: waiting } } }),
                    });
                    return false;
                  })
                : false);
            if (refunds.length === 0) {
              const detected = stages.filter(
                ({ stageType, depositIds }) => stageType === "DEPOSIT" && depositIds?.length,
              );
              if (detected.length > 0) {
                captureEvent({ message: "MantecaOfframpWithoutRefund", level: "warning", contexts: { details } });
                if (detected.some(({ detectedAmount }) => safeParse(Amount, detectedAmount).success)) {
                  notify(t("Withdraw canceled"), t("Contact support to recover your funds."), "held");
                }
              }
              return c.json({ code: "ok" }, 200);
            }
            const lost =
              untold ||
              refunds.some(
                ({ assetToRefund, internalRefund }) =>
                  internalRefund !== true || (assetToRefund !== "USDC" && !is(Offramp.entries.against, assetToRefund)),
              );
            const refunded = (level: "error" | "info") =>
              captureEvent({ message: "MantecaOfframpRefund", level, contexts: { details } });
            if (amount <= 0n) {
              const support = () => {
                refunded("error");
                notify(t("Withdraw canceled"), t("Contact support to recover your funds."), "support");
              };
              if (reclaimable && (await buyBack()) !== false && !lost) refunded("info");
              else support();
              return c.json({ code: "ok" }, 200);
            }
            const bought = !reclaimable || (await buyBack()) !== false;
            const kept = lost || !bought;
            refunded(kept ? "error" : "info");
            outcome = kept
              ? {
                  headings: t("Withdraw canceled"),
                  contents: t("Contact support to recover your funds."),
                  refunded: (rest) =>
                    t("{{amount}} USDC is on its way back to your account. Contact support to recover the rest.", {
                      amount: rest,
                    }),
                }
              : {
                  headings: t("Withdraw canceled"),
                  contents: t("{{amount}} USDC withdraw canceled", { amount: f(formatUnits(amount, 18)) }),
                  refunded: (rest) => t("{{amount}} USDC is on its way back to your account.", { amount: rest }),
                };
            for (const { legalEntity, amountToRefund } of usdc) {
              const entity = legalEntity ?? fallbackEntity;
              amounts.set(entity, (amounts.get(entity) ?? 0n) + parseUnits(amountToRefund ?? "0", 18));
            }
          }
          if (
            !account.success ||
            !(await database.query.credentials.findFirst({
              columns: { id: true },
              where: eq(credentials.account, account.output),
            }))
          ) {
            captureException(new Error("credential not found"), {
              level: "error",
              contexts: { details: { account: synthetic.userExternalId, synthetic: synthetic.id } },
            });
            notify(outcome.headings, outcome.contents);
            return c.json({ code: "credential not found" }, 200);
          }
          const depositId = funding?.depositIds?.[0];
          const deposit = depositId ? await manteca.getDeposit(depositId) : undefined;
          const network = safeParse(picklist(networks), deposit?.network);
          if (!network.success) {
            captureException(new Error("manteca unsupported network"), {
              level: "error",
              contexts: { details: { account: account.output, id: synthetic.id, network: deposit?.network } },
            });
            notify(outcome.headings, outcome.contents);
            return c.json({ code: "ok" }, 200);
          }
          const returns = [...amounts].filter(([, subtotal]) => subtotal > 0n);
          const started = await Promise.all(
            returns.map(([legalEntity, subtotal]) =>
              manteca.withdrawBalance(synthetic.userNumberId, "USDC", account.output, {
                amount: formatUnits(subtotal, 18),
                externalId: `${sweep.return}${synthetic.id}${legalEntity ? `-${legalEntity}` : ""}`,
                legalEntity,
                network: network.output,
                ...(details.status === "COMPLETED" && { retry: false }),
              }),
            ),
          );
          const returning = returns.reduce(
            (total, [, subtotal], index) => (started[index] ? total + subtotal : total),
            0n,
          );
          notify(outcome.headings, returning > 0n ? outcome.refunded(f(formatUnits(returning, 18))) : outcome.contents);
          return c.json({ code: "ok" }, 200);
        } finally {
          if (recovery) {
            const { credentialId, refused, user, waiting } = recovery;
            await release(database, manteca, credentialId, user, waiting, refused, undefined, onesignal).catch(
              (error: unknown) => {
                captureException(error, {
                  level: "error",
                  ...(waiting.length > 0 && { contexts: { waiting: { deposits: waiting } } }),
                });
              },
            );
          }
        }
      }

      if (payload.event === "WITHDRAW_STATUS_UPDATE" && payload.data.externalId?.startsWith(`refund-${offramp}`)) {
        const id = payload.data.externalId.slice("refund-".length);
        const row = await database.query.transactions.findFirst({
          where: eq(transactions.id, id),
          columns: { payload: true },
          with: { credential: { columns: { account: true } } },
        });
        const user = safeParse(Address, row?.credential?.account);
        if (user.success && is(Transferring, row?.payload) && payload.data.status !== "PENDING") {
          emit(redis, user.output, "pay", {
            data: { userOpHash: row.payload.operation, status: refundStatus[payload.data.status] },
          });
        }
        if (payload.data.status === "CANCELLED") {
          const owner = row?.credential?.account;
          if (owner) setUser({ id: owner });
          captureEvent({
            message: "MantecaOfframpRefundCanceled",
            level: "error",
            contexts: { refund: { offramp: id, withdraw: payload.data.id, amount: payload.data.amount } },
          });
          if (owner) {
            onesignal
              .sendPushNotification({
                userId: owner,
                headings: is(Paying, row.payload) ? t("The payment failed") : t("Withdraw canceled"),
                contents: t("Contact support to recover your funds."),
                idempotencyKey: v5(`https://exact.ly/offramp/${id}/refund/${payload.data.id}`, v5.URL),
              })
              .catch((error: unknown) => captureException(error, { level: "error" }));
          }
        }
        return c.json({ code: "ok" }, 200);
      }

      if (payload.event === "WITHDRAW_STATUS_UPDATE" && payload.data.externalId?.startsWith("refund-")) {
        const userOpHash = payload.data.externalId.slice("refund-".length);
        const hash = "networkId" in payload.data ? payload.data.networkId?.toLowerCase() : undefined;
        const body = {
          refund: payload.data.status,
          withdraw: payload.data.id,
          amount: payload.data.amount,
          ...(hash && isHash(hash) && { hash }),
        };
        const saved = await append(database, userOpHash, "refund", body);
        if (!saved && payload.data.status !== "CANCELLED" && (await paying(c))) {
          return c.json({ code: "no transaction" }, 503);
        }
        if (payload.data.status === "CANCELLED") {
          await identify(userOpHash);
          captureEvent({
            message: "pay refund cancelled",
            level: "error",
            tags: { userOpHash },
            contexts: {
              refund: {
                userOpHash,
                withdraw: payload.data.id,
                amount: payload.data.amount,
              },
            },
          });
        }
        if (payload.data.status === "EXECUTED") {
          if (saved === "stored" && !body.hash) {
            captureException(new Error("pay refund hash missing"), {
              level: "warning",
              tags: { userOpHash },
              contexts: {
                refund: {
                  userOpHash,
                  withdraw: payload.data.id,
                  networkId: "networkId" in payload.data ? payload.data.networkId : undefined,
                },
              },
            });
          }
          trackPayment(
            checks.get(c),
            payload.data.externalId.slice("refund-".length),
            (userId, properties, { refundReason }) =>
              segment.track({
                userId,
                event: "PayRefund",
                messageId: v5(`https://exact.ly/pay-refund/${properties.id}/automatic`, v5.URL),
                timestamp: occurred(payload.data.updatedAt),
                properties: {
                  ...properties,
                  amount: undefined,
                  currency: undefined,
                  partial: false,
                  reason: refundReason,
                  type: "automatic",
                  usdAmount: Number(payload.data.amount),
                },
              }),
          );
        }
        return c.json({ code: "ok" }, 200);
      }

      if (payload.event === "WITHDRAW_STATUS_UPDATE" && payload.data.externalId?.startsWith(`topup-${offramp}`)) {
        if (payload.data.status === "PENDING") return c.json({ code: "ok" }, 200);
        const id = payload.data.externalId.slice("topup-".length);
        const row = await database.query.transactions.findFirst({
          where: eq(transactions.id, id),
          columns: { payload: true },
          with: { credential: { columns: { account: true } } },
        });
        if (payload.data.status === "CANCELLED") {
          if (row?.credential?.account) setUser({ id: row.credential.account });
          captureEvent({
            message: "MantecaOfframpTopUpCanceled",
            level: "error",
            contexts: { refund: { offramp: id, withdraw: payload.data.id, amount: payload.data.amount } },
          });
          return c.json({ code: "ok" }, 200);
        }
        const stuck = safeParse(
          object({ support: literal("no funds"), assets: pipe(string(), regex(/^\d+$/)), chainId: number() }),
          row?.payload,
        );
        const owner = row?.credential?.account;
        if (!owner || !stuck.success || !is(OfframpQuote, row.payload)) return c.json({ code: "ok" }, 200);
        const existing = await manteca.getOfframp(id);
        setUser({ id: owner });
        if (existing && existing.status !== "CANCELLED") {
          captureEvent({
            message: "MantecaOfframpRefundHeldByPayout",
            level: "error",
            contexts: { refund: { offramp: id, status: existing.status } },
          });
          return c.json({ code: "ok" }, 200);
        }
        const amount = BigInt(stuck.output.assets);
        const refund = await refundOfframp(
          manteca,
          id,
          parse(Address, owner),
          amount,
          row.payload.currency,
          stuck.output.chainId,
        );
        if (refund instanceof Error) {
          captureEvent({
            message: "MantecaOfframpRefundFailedAfterTopUp",
            level: "error",
            tags: { reason: refund.message },
            contexts: { refund: { offramp: id, externalId: `refund-${id}`, amount: formatUnits(amount, 6) } },
          });
          return c.json({ code: "ok" }, 200);
        }
        await database
          .update(transactions)
          .set({
            payload: sql`(${transactions.payload} - 'support') || ${JSON.stringify({ refund: refund.id })}::jsonb`,
          })
          .where(eq(transactions.id, id));
        if (is(Transferring, row.payload)) {
          emit(redis, parse(Address, owner), "pay", {
            data: { userOpHash: row.payload.operation, status: refundStatus[refund.status] },
          });
        }
        captureEvent({
          message: "MantecaOfframpRefundedAfterTopUp",
          level: "warning",
          contexts: { refund: { offramp: id, withdraw: refund.id, amount: formatUnits(amount, 6) } },
        });
        onesignal
          .sendPushNotification({
            userId: owner,
            ...(is(Paying, row.payload)
              ? {
                  headings: t("The payment failed"),
                  contents: t("Your funds are on the way back to your account."),
                }
              : {
                  headings: t("Withdraw canceled"),
                  contents: t("{{amount}} USDC is on its way back to your account.", {
                    amount: f(formatUnits(amount, 6)),
                  }),
                }),
            idempotencyKey: v5(`https://exact.ly/offramp/${id}/refund/${refund.id}/sent`, v5.URL),
          })
          .catch((error: unknown) => captureException(error, { level: "error" }));
        return c.json({ code: "ok" }, 200);
      }

      if (payload.event === "WITHDRAW_STATUS_UPDATE" && payload.data.externalId?.startsWith("topup-")) {
        if (payload.data.status === "CANCELLED") {
          const userOpHash = payload.data.externalId.slice("topup-".length);
          await identify(userOpHash);
          captureEvent({
            message: "pay top up cancelled",
            level: "error",
            tags: { userOpHash },
            contexts: { refund: { userOpHash, withdraw: payload.data.id, amount: payload.data.amount } },
          });
        }
        return c.json({ code: "ok" }, 200);
      }

      if (
        (payload.event === "USER_CRIPTO_STATUS_UPDATE" || payload.event === "USER_WALLET_STATUS_UPDATE") &&
        payload.data.userExternalId === undefined
      ) {
        captureException(new Error("invalid account address"), {
          level: "error",
          contexts: { details: { event: payload.event, ...payload.data } },
        });
        return c.json({ code: "invalid account address" }, 200);
      }

      if (payload.data.userExternalId === undefined || is(CompanyUser, payload.data.userExternalId)) {
        if (
          (payload.event === "WITHDRAW_STATUS_UPDATE" || payload.event === "ORDER_STATUS_UPDATE") &&
          payload.data.status === "CANCELLED"
        ) {
          const [kind, amount] =
            payload.event === "WITHDRAW_STATUS_UPDATE"
              ? (["withdraw", payload.data.amount] as const)
              : (["order", payload.data.assetAmount] as const);
          const { id, asset, externalId } = payload.data;
          const userOpHash = externalId && isHash(externalId) ? externalId : undefined;
          await identify(userOpHash);
          captureEvent({
            message: `${userOpHash ? "pay" : "company"} ${kind} cancelled`,
            level: "error",
            ...(userOpHash && { tags: { userOpHash } }),
            contexts: { [kind]: { id, externalId, asset, amount } },
          });
        }
        return c.json({ code: "ok" }, 200);
      }

      const rawAccount = `0x${payload.data.userExternalId}`;
      const result = safeParse(Address, rawAccount);
      if (!result.success) {
        captureException(new Error("invalid account address"), {
          level: "error",
          contexts: { details: { rawAccount } },
        });
        return c.json({ code: "invalid account address" }, 200);
      }
      const account = result.output;
      setUser({ id: account });

      const credential = await database.query.credentials.findFirst({
        columns: { id: true, account: true, salt: true, source: true },
        where: eq(credentials.account, account),
      });
      if (!credential) {
        captureException(new Error("credential not found"), { level: "error", contexts: { details: { account } } });
        return c.json({ code: "credential not found" }, 200);
      }
      emit(redis, account, "ramp");

      switch (payload.event) {
        case "DEPOSIT_DETECTED":
          await handleDepositDetected(payload.data, account, credential.id, database, manteca, onesignal);
          return c.json({ code: "ok" }, 200);
        case "ORDER_STATUS_UPDATE":
          if (
            payload.data.side === "SELL" ||
            payload.data.externalId?.startsWith(offramp) ||
            payload.data.externalId?.startsWith(transfer)
          ) {
            return c.json({ code: "ok" }, 200);
          }
          if (payload.data.status === "CANCELLED") {
            captureException(new Error("order cancelled"), { level: "error", contexts: { details: { account } } });
            if (await manteca.cashingOut(await lastOfframp(database, credential.id))) {
              return c.json({ code: "ok" }, 200);
            }
            const prefix = [reclaim, recover].find((value) => payload.data.externalId?.startsWith(value));
            const limit = prefix === reclaim ? cents(payload.data.assetAmount, payload.data.effectivePrice) : 0n;
            await manteca
              .convertBalanceToUsdc(payload.data.userNumberId, payload.data.against, {
                skipEmpty: true,
                ...(prefix && { externalId: `${prefix}${randomUUID()}` }),
                ...(limit > 0n && { limit }),
              })
              .catch(async (error: unknown) =>
                hold(error, account, onesignal, "order", { id: payload.data.id, asset: payload.data.against }),
              );
            return c.json({ code: "ok" }, 200);
          }
          if (payload.data.status === "COMPLETED") {
            const reclaiming = payload.data.externalId?.startsWith(reclaim);
            if (reclaiming || payload.data.externalId?.startsWith(recover)) {
              onesignal
                .sendPushNotification({
                  userId: account,
                  ...(reclaiming
                    ? {
                        headings: t("Withdraw canceled"),
                        contents: t("{{amount}} USDC is on its way back to your account.", {
                          amount: f(payload.data.assetAmount),
                        }),
                      }
                    : {
                        headings: t("Deposited funds"),
                        contents: t("{{amount}} {{asset}} deposited", {
                          amount: f(
                            (Number(payload.data.assetAmount) * Number(payload.data.effectivePrice)).toFixed(2),
                          ),
                          asset: payload.data.against,
                        }),
                      }),
                  idempotencyKey: v5(`https://exact.ly/manteca-order/${payload.data.id}/recovered`, v5.URL),
                })
                .catch((error: unknown) => captureException(error, { level: "error" }));
            }
            if (!reclaiming) {
              sardine
                .customer(
                  ramp("manteca", "onramp", {
                    account,
                    credentialId: credential.id,
                    id: payload.data.id,
                    usdc: Number(payload.data.assetAmount),
                    fiat: {
                      amount: Number(payload.data.assetAmount) * Number(payload.data.effectivePrice),
                      currency: payload.data.against,
                    },
                    at: eventTime(payload.data.updatedAt),
                  }),
                )
                .catch((error: unknown) => captureException(error, { level: "error" }));
              segment.track({
                userId: account,
                event: "Onramp",
                properties: {
                  currency: payload.data.against,
                  amount: Number(payload.data.assetAmount) * Number(payload.data.effectivePrice),
                  provider: "manteca",
                  source: credential.source,
                  usdcAmount: Number(payload.data.assetAmount),
                },
              });
            }
            await manteca.withdrawBalance(payload.data.userNumberId, payload.data.asset, account, {
              amount: payload.data.assetAmount,
              cap: true,
              externalId: `${sweep.onramp}${payload.data.id}`,
            });
            return c.json({ code: "ok" }, 200);
          }
          return c.json({ code: "ok" }, 200);
        case "WITHDRAW_STATUS_UPDATE":
          if (payload.data.status === "CANCELLED") {
            if (
              !("destination" in payload.data) ||
              payload.data.network === "BANK_TRANSFER" ||
              payload.data.externalId?.startsWith(offramp)
            ) {
              captureEvent({
                message: "MantecaOfframpWithdrawCancelled",
                level: "error",
                contexts: {
                  details: {
                    id: payload.data.id,
                    externalId: payload.data.externalId,
                    asset: payload.data.asset,
                    amount: payload.data.amount,
                    ...("destination" in payload.data
                      ? { destination: payload.data.destination }
                      : { network: payload.data.network }),
                  },
                },
              });
              return c.json({ code: "ok" }, 200);
            }
            if (
              payload.data.externalId?.startsWith(sweep.retry) ||
              (payload.data.externalId === undefined
                ? payload.data.destination !== account
                : !Object.values(sweep).some((prefix) => payload.data.externalId?.startsWith(prefix)))
            ) {
              captureEvent({
                message: "MantecaWithdrawCancelled",
                level: "error",
                contexts: {
                  details: {
                    id: payload.data.id,
                    externalId: payload.data.externalId,
                    asset: payload.data.asset,
                    amount: payload.data.amount,
                    network: payload.data.network,
                    destination: payload.data.destination,
                  },
                },
              });
              return c.json({ code: "ok" }, 200);
            }
            const network = safeParse(nullish(picklist(networks)), payload.data.network);
            if (!network.success || (!network.output && payload.data.externalId?.startsWith(sweep.return))) {
              captureException(new Error("manteca unsupported network"), {
                level: "error",
                contexts: { details: { account, id: payload.data.id, network: payload.data.network } },
              });
              return c.json({ code: "ok" }, 200);
            }
            await manteca.withdrawBalance(payload.data.userNumberId, payload.data.asset, account, {
              amount: payload.data.amount,
              externalId: `${sweep.retry}${payload.data.id}`,
              legalEntity: payload.data.legalEntity ?? undefined,
              network: network.output ?? undefined,
            });
          }
          return c.json({ code: "ok" }, 200);
        case "USER_WALLET_STATUS_UPDATE": {
          const { exchange, platformStatus, status } = payload.data;
          if (classify("wallet platform", userStatuses, platformStatus?.WALLET ?? status, "UNKNOWN") !== "ACTIVE") {
            return c.json({ code: "ok" }, 200);
          }
          const known = classify("exchange", exchanges, exchange, "UNKNOWN");
          if (known === "UNKNOWN") return c.json({ code: "ok" }, 200);
          for (const currency of currenciesByExchange[known].filter(isVirtual)) {
            const virtual = await manteca.assignVirtualAccount(account, currency).catch((error: unknown) => {
              if (!(error instanceof Error && error.message === "owner conflict")) throw error;
              captureException(error, { level: "error", contexts: { details: { currency } } });
            });
            if (virtual && virtual.status === "ACTIVE") activated(account, virtualAccountId(account, currency));
          }
          emit(redis, account, "ramp");
          return c.json({ code: "ok" }, 200);
        }
        case "USER_ONBOARDING_UPDATE":
        case "USER_CRIPTO_STATUS_UPDATE": {
          if (payload.event === "USER_ONBOARDING_UPDATE") {
            if (
              classify("user", userStatuses, payload.data.user.status, "UNKNOWN") !== "ACTIVE" ||
              classify(
                "crypto platform",
                userStatuses,
                payload.data.user.platformStatus?.CRIPTO ?? "ACTIVE", // cspell:ignore CRIPTO
                "UNKNOWN",
              ) !== "ACTIVE"
            ) {
              return c.json({ code: "ok" }, 200);
            }
            if (
              !payload.data.updatedTasks.includes("IDENTITY_VALIDATION") ||
              payload.data.user.onboarding.IDENTITY_VALIDATION?.status !== "COMPLETED"
            ) {
              await recoverFiat(
                database,
                manteca,
                credential.id,
                payload.data.user.id,
                undefined,
                undefined,
                onesignal,
              );
              return c.json({ code: "ok" }, 200);
            }
          } else if (
            classify("user", userStatuses, payload.data.status, "UNKNOWN") !== "ACTIVE" ||
            classify("crypto platform", userStatuses, payload.data.platformStatus?.CRIPTO ?? "", "UNKNOWN") !== "ACTIVE" // cspell:ignore CRIPTO
          ) {
            return c.json({ code: "ok" }, 200);
          }
          const user = payload.event === "USER_ONBOARDING_UPDATE" ? payload.data.user : payload.data;
          const id = v5(`https://exact.ly/manteca-user/${user.id}/active`, v5.URL);
          segment.track({
            messageId: id,
            userId: account,
            event: "RampAccount",
            properties: { provider: "manteca", source: credential.source, tenant: tenant(credential.salt) },
          });
          const exchange = classify("exchange", exchanges, user.exchange, "UNKNOWN");
          if (exchange !== "UNKNOWN" && currenciesByExchange[exchange].some((currency) => !isVirtual(currency))) {
            onesignal
              .sendPushNotification({
                userId: credential.account,
                headings: t("Fiat onramp activated"),
                contents: t("Your fiat onramp account has been activated"),
                idempotencyKey: id,
              })
              .catch((error: unknown) => captureException(error, { level: "error" }));
          }
          await recoverFiat(database, manteca, credential.id, user.id, undefined, undefined, onesignal);
          return c.json({ code: "ok" }, 200);
        }
      }
    },
  );
  return { app, ready: Promise.resolve() };

  function activated(owner: Address, externalId: string) {
    onesignal
      .sendPushNotification({
        userId: owner,
        headings: t("Fiat onramp activated"),
        contents: t("Your fiat onramp account has been activated"),
        idempotencyKey: v5(`https://exact.ly/manteca-account/${externalId}/active`, v5.URL),
      })
      .catch((error: unknown) => captureException(error, { level: "error" }));
  }

  function paying(c: object) {
    return Promise.resolve(checks.get(c)).then(
      (job) => !!job && Date.now() - job.timestamp < 3_600_000,
      () => true,
    );
  }

  function trackPayment(
    check: ReturnType<typeof pay.getJob> | undefined,
    externalId: string | undefined,
    send: (
      userId: Address,
      properties: Extract<Parameters<typeof segment.track>[0], { event: "PayCompleted" }>["properties"],
      data: Pick<Job, "refundReason">,
    ) => void,
    sender?: string,
  ) {
    const id = externalId?.toLowerCase();
    if (!id || !isHash(id)) return;
    Promise.resolve(check)
      .then(async (job) => {
        const account = job?.data.account ?? (sender && parse(Address, sender));
        if (!account) return;
        const credential = await database.query.credentials.findFirst({
          columns: { source: true },
          where: eq(credentials.account, account),
        });
        send(account, describe(id, credential?.source ?? null, job?.data.payment), job?.data ?? {});
      })
      .catch((error: unknown) => captureException(error, { level: "warning" }));
  }
}

async function handleDepositDetected(
  data: InferInput<typeof DepositDetectedData>,
  account: Address,
  credentialId: string,
  database: NodePgDatabase<typeof schema>,
  manteca: ReturnType<typeof createManteca>,
  onesignal: ReturnType<typeof createOnesignal>,
) {
  switch (rampDirection(data.asset)) {
    case "offramp":
      break;
    case "onramp":
      {
        const last = await lastOfframp(database, credentialId);
        if (
          last &&
          (await manteca.cashingOut(last)) &&
          (await wait(database, manteca.holdOn(last), [{ id: data.id, amount: data.amount, asset: data.asset }]))
        ) {
          return;
        }
      }
      await manteca
        .convertBalanceToUsdc(data.userNumberId, data.asset, { skipEmpty: true })
        .catch((error: unknown) => {
          if (!noFunds(error)) throw error;
        })
        .then(() => {
          onesignal
            .sendPushNotification({
              userId: account,
              headings: t("Deposited funds"),
              contents: t("{{amount}} {{asset}} deposited", { amount: f(data.amount), asset: data.asset }),
              idempotencyKey: v5(`https://exact.ly/manteca-deposit/${data.id}`, v5.URL),
            })
            .catch((error: unknown) => captureException(error, { level: "error" }));
        })
        .catch(async (error: unknown) =>
          hold(error, account, onesignal, "deposit", { id: data.id, amount: data.amount, asset: data.asset }),
        );
  }
}

const Waiting = array(object({ id: string(), amount: string(), asset: string() }));

async function release(
  database: NodePgDatabase<typeof schema>,
  manteca: ReturnType<typeof createManteca>,
  credentialId: string,
  user: string,
  deposits: InferOutput<typeof Waiting>,
  refused: (asset: string, error: Error) => Promise<void>,
  reclaimable: ReadonlySet<string> = new Set(),
  onesignal?: ReturnType<typeof createOnesignal>,
  own?: string,
) {
  const before = deposits.length > 0 ? await lastOfframp(database, credentialId) : undefined;
  const state = before ? await manteca.offrampState(before) : "idle";
  const reclaimed =
    state === "idle" || state === "missing"
      ? await recoverFiat(database, manteca, credentialId, user, refused, before, onesignal, own)
      : undefined;
  if (!before || state === "idle") return reclaimed;
  if (
    (state === "paying" || state === "missing") &&
    (await wait(database, manteca.holdOn(before), deposits).catch((error: unknown) => {
      captureException(error, { level: "error", contexts: { waiting: { deposits } } });
      return true;
    }))
  ) {
    return reclaimed;
  }
  for (const asset of new Set(deposits.map((deposit) => deposit.asset))) {
    if (reclaimable.has(asset)) continue;
    await manteca
      .convertBalanceToUsdc(user, asset, { externalId: `${recover}${randomUUID()}`, skipEmpty: true })
      .catch(async (error: unknown) => {
        if (
          error instanceof Error &&
          (error.message === "blocked uif" ||
            error.message === "user needs extra doc" ||
            error.message === "invalid order size")
        ) {
          await refused(asset, error);
          return;
        }
        if (noFunds(error)) return;
        captureException(error, {
          level: "error",
          contexts: { waiting: { deposits: deposits.filter((deposit) => deposit.asset === asset) } },
        });
      });
  }
  return reclaimed;
}

async function wait(database: NodePgDatabase<typeof schema>, synthetic: string, deposits: InferOutput<typeof Waiting>) {
  const waiting = sql`coalesce(${transactions.payload}->'waiting', '[]'::jsonb)`;
  const [recorded] = await database
    .update(transactions)
    .set({
      payload: sql`jsonb_set(${transactions.payload}, '{waiting}', ${waiting} || coalesce((select jsonb_agg(deposit) from jsonb_array_elements(${JSON.stringify(deposits)}::jsonb) deposit where not ${waiting} @> jsonb_build_array(jsonb_build_object('id', deposit->'id'))), '[]'::jsonb))`,
    })
    .where(
      and(
        eq(transactions.id, synthetic),
        sql`coalesce(${transactions.payload}->>'status', '') not in ('COMPLETED', 'CANCELLED')`,
      ),
    )
    .returning({ id: transactions.id });
  return !!recorded;
}

const Refunded = pipe(string(), regex(/^(?:\d+|\d*\.\d+)$/));

function cents(amount: string, price: string) {
  try {
    const spent = (parseUnits(amount, 18) * parseUnits(price, 18)) / 10n ** 18n;
    const rest = spent % 10n ** 16n;
    return rest > 0n ? spent - rest + 10n ** 16n : spent;
  } catch {
    return 0n;
  }
}

async function hold(
  error: unknown,
  account: Address,
  onesignal: ReturnType<typeof createOnesignal>,
  kind: "deposit" | "order",
  details: { amount?: string; asset: string; id: string },
) {
  if (!(error instanceof Error) || error instanceof ServiceError) throw error;
  if (error.message === "invalid order size") {
    // TODO send a push notification to the user
    captureEvent({ message: "MantecaInvalidOrderSize", level: "error", contexts: { [kind]: details } });
    return;
  }
  if (error.message !== "blocked uif" && error.message !== "user needs extra doc") throw error;
  captureEvent({
    message: "MantecaDepositHeld",
    level: "error",
    tags: { reason: error.message },
    contexts: { [kind]: details },
  });
  await notifyHeld(
    onesignal,
    account,
    error.message,
    details.asset,
    `https://exact.ly/manteca-${kind}/${details.id}/blocked`,
  );
}

function notifyHeld(
  onesignal: ReturnType<typeof createOnesignal>,
  account: Address,
  reason: string,
  asset: string,
  key: string,
) {
  return onesignal.sendPushNotification({
    userId: account,
    headings: t("Deposit on hold"),
    contents: t(
      reason === "blocked uif"
        ? "Manteca needs proof of your source of funds to convert your {{asset}}. Contact support."
        : "Manteca needs additional documents to convert your {{asset}}. Contact support.",
      { asset },
    ),
    idempotencyKey: v5(key, v5.URL),
  });
}

async function revert(
  id: string,
  to: null | string | undefined,
  details: Record<string, unknown>,
  manteca: ReturnType<typeof createManteca>,
) {
  const [owner, synthetic] = await Promise.all([
    to ? manteca.getOwner(to) : undefined,
    manteca.getSynthetic(`${transfer}${id}`),
  ]);
  if (owner) setUser({ id: owner });
  captureEvent({
    message: "MantecaVirtualAccountReverted",
    level: synthetic ? "error" : "warning",
    tags: { converted: synthetic?.status ?? "none" },
    contexts: { details },
  });
}

function rampDirection(asset: string): "offramp" | "onramp" {
  switch (asset) {
    case "USDC":
      return "offramp";
    default:
      return "onramp";
  }
}

async function append(
  database: NodePgDatabase<typeof schema>,
  externalId: string | undefined,
  key: "refund" | "refundedAt" | "status",
  body: { amount?: string; hash?: string; refund?: string; refundedAt?: string; status?: string; withdraw?: string },
) {
  const userOpHash = externalId?.toLowerCase();
  if (!userOpHash || !isHash(userOpHash)) return "kept";
  if (
    !(await database.query.transactions.findFirst({ columns: { id: true }, where: eq(transactions.id, userOpHash) }))
  ) {
    captureException(new Error("pay transaction not found"), {
      level: "warning",
      tags: { userOpHash },
      contexts: { [key === "status" ? "synthetic" : "refund"]: { userOpHash, ...body } },
    });
    return false;
  }
  const bodies = sql`jsonb_array_elements(${transactions.payload}->'bodies') WITH ORDINALITY AS entry(body, position)`; // cspell:ignore ORDINALITY
  return database
    .update(transactions)
    .set(extend(body))
    .where(
      and(
        eq(transactions.id, userOpHash),
        isNotNull(transactions.credentialId),
        sql`NOT EXISTS (SELECT 1 FROM ${bodies} WHERE body->>${key}::text IN ('CANCELLED', 'COMPLETED', 'EXECUTED'))`,
        sql`${body[key]}::text IS DISTINCT FROM (SELECT body->>${key}::text FROM ${bodies} WHERE body->>${key}::text IS NOT NULL ORDER BY position DESC LIMIT 1)`,
      ),
    )
    .returning({ id: transactions.id })
    .then((rows) => (rows.length > 0 ? "stored" : "kept"));
}

function occurred(value: unknown) {
  const time = eventTime(value);
  return time === undefined ? undefined : new Date(time);
}

async function identify(hash: string | undefined) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const operation = await Promise.race([
    findOperation(hash),
    new Promise<undefined>((resolve) => {
      timer = setTimeout(resolve, 5000, undefined);
    }),
  ])
    .catch((error: unknown) => {
      captureException(error, { level: "warning" });
    })
    .finally(() => clearTimeout(timer));
  if (operation) setUser({ id: operation.sender });
}

function headerValidator(signingKey: string) {
  return validator("header", async ({ "md-webhook-signature": signature }, c) => {
    const payload = await c.req.arrayBuffer();
    if (verifySignature({ signature, signingKey, payload })) return;
    return c.json({ code: "unauthorized" }, 401);
  });
}

const Paying = object({ pay: object({ amount: string() }) });

const Transferring = object({ ...Paying.entries, operation: Hash });
