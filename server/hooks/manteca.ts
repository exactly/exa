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
  fallback,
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
  safeParse,
  string,
  transform,
  union,
  unknown,
  ValiError,
  variant,
  type InferInput,
} from "valibot";
import { formatUnits, isAddress, isHash, keccak256, parseUnits, toBytes } from "viem";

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
  networks,
  noFunds,
  offramp,
  orderStatuses,
  payFailure,
  reclaim,
  recover,
  recoverFiat,
  sweep,
  SyntheticState,
  syntheticStatuses,
  UserOnboardingTasks,
  userStatuses,
  withdrawable,
  withdrawStatuses,
} from "../utils/ramps/manteca";
import { eventTime, ramp } from "../utils/sardine";
import ServiceError from "../utils/ServiceError";
import validatorHook from "../utils/validatorHook";
import verifySignature from "../utils/verifySignature";
import { describe, getPayment, refunding, type Job } from "../workers/pay/job";

import type * as schema from "../database/schema";
import type createOnesignal from "../utils/onesignal";
import type createManteca from "../utils/ramps/manteca";
import type createSardine from "../utils/sardine";
import type createSegment from "../utils/segment";
import type createPay from "../workers/pay/queue";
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
      network: literal("BANK_TRANSFER"),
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
  pay: ReturnType<typeof createPay>;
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
    async (_, next) => {
      getIsolationScope().addEventProcessor((event) => {
        if (typeof event.request?.data === "string") {
          try {
            event.request.data = JSON.stringify(redact(JSON.parse(event.request.data)));
          } catch {
            delete event.request.data;
          }
        }
        for (const exception of event.exception?.values ?? []) {
          if (exception.value) exception.value = scrub(exception.value);
        }
        if (event.fingerprint) event.fingerprint = event.fingerprint.map((part) => scrub(part));
        if (event.contexts) {
          event.contexts = Object.fromEntries(
            Object.entries(event.contexts).map(([key, context]) => [
              key,
              ["app", "cloud_resource", "culture", "device", "os", "otel", "runtime", "trace"].includes(key)
                ? context
                : redact(context),
            ]),
          ) as typeof event.contexts;
        }
        return event;
      });
      await next();
    },
    headerValidator(mantecaWebhookKey),
    vValidator("json", Payload, validatorHook({ code: "bad manteca", status: 200, debug })),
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
                : [];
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
                    if (
                      !prefix &&
                      payload.event === "SYNTHETIC_STATUS_UPDATE" &&
                      payload.data.status === "CANCELLED" &&
                      payFailure(payload.data.stages)
                    ) {
                      return Promise.resolve({
                        id: payload.data.id,
                        stages: payload.data.stages,
                        status: payload.data.status,
                      });
                    }
                    const known = reads.get(c)?.synthetic;
                    return known === undefined || known === unavailable
                      ? manteca.getSynthetic(id)
                      : Promise.resolve(known);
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
          (payment) => payment && emit(redis, account, "pay", { data: { userOpHash: hash, ...payment } }),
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
                currency: payload.data.asset,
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
        if (isOfframp) {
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
        if (
          details.status === "CANCELLED" &&
          !recipient?.refundedByRecipient &&
          !steps.some(({ stageType, internalRefund }) => stageType === "REFUND" && internalRefund === false)
        ) {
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
        if (!isOfframp || (details.status !== "CANCELLED" && details.status !== "COMPLETED")) {
          return c.json({ code: "ok" }, 200);
        }
        const synthetic = await manteca.getRampSynthetic(details.id);
        const stages = Object.values(synthetic.stages);
        const payout =
          details.status === "COMPLETED"
            ? stages.find(({ stageType, asset }) => stageType === "WITHDRAW" && asset === "ARS")
            : undefined;
        const paid = safeParse(Amount, payout?.amount);
        const destination = safeParse(object({ address: string() }), payout?.destination);
        const recorded = details.externalId;
        if (recorded && payout && !paid.success) {
          captureException(new ValiError(paid.issues), {
            level: "error",
            contexts: { offramp: { id: recorded, provider: "manteca" } },
          });
        }
        const account = safeParse(Address, `0x${synthetic.userExternalId}`);
        if (account.success) setUser({ id: account.output });
        const settle = async (status: string, reclaimable = false) => {
          if (!recorded) return;
          await database
            .update(transactions)
            .set({
              payload: sql`${transactions.payload} || ${JSON.stringify({
                status,
                ...(reclaimable && { reclaim: true }),
                ...(paid.success && { amount: Number(paid.output) }),
                ...(destination.success && { destination: destination.output.address }),
              })}::jsonb`,
            })
            .where(and(eq(transactions.id, recorded), sql`${transactions.payload}->>'type' = 'offramp'`));
          if (account.success) emit(redis, account.output, "activity");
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
        const unconfirmed = () =>
          paid.success
            ? notify(t("Withdraw completed"), t("Your funds are on the way to your bank"))
            : notify(
                t("Withdrawal in progress"),
                t("We're checking your withdrawal. Contact support if it doesn't arrive."),
                "review",
              );
        const funding = stages.find(({ stageType }) => stageType === "DEPOSIT");
        const fallbackEntity =
          funding?.legalEntity ?? stages.find(({ stageType }) => stageType === "ORDER")?.legalEntity ?? undefined;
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
            asset: pesos ? "ARS" : "USDC",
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
          const amount = usdc.reduce((total, { amountToRefund }) => total + parseUnits(amountToRefund ?? "0", 18), 0n);
          const reclaimable =
            amount <= 0n &&
            refunds.some(({ assetToRefund, internalRefund }) => assetToRefund === "ARS" && internalRefund === true);
          await settle(details.status, reclaimable);
          if (refunds.length === 0) {
            const detected = stages.filter(
              ({ stageType, depositIds }) => stageType === "DEPOSIT" && depositIds?.length,
            );
            if (detected.length > 0) {
              captureEvent({ message: "MantecaOfframpWithoutRefund", level: "warning", contexts: { details } });
              const held = detected.reduce(
                (total, { detectedAmount }) => total + parseUnits(detectedAmount ?? "0", 18),
                0n,
              );
              if (held > 0n) {
                notify(
                  t("Withdraw canceled"),
                  t("{{amount}} USDC withdraw canceled", { amount: f(formatUnits(held, 18)) }),
                  "held",
                );
              }
            }
            return c.json({ code: "ok" }, 200);
          }
          const refunded = (level: "error" | "info") =>
            captureEvent({ message: "MantecaOfframpRefund", level, contexts: { details } });
          if (amount <= 0n) {
            const support = () => {
              refunded("error");
              notify(t("Withdraw canceled"), t("Contact support to recover your funds."), "support");
            };
            const credential =
              account.success && reclaimable
                ? await database.query.credentials.findFirst({
                    columns: { id: true },
                    where: eq(credentials.account, account.output),
                  })
                : undefined;
            if (credential && recorded) {
              recoverFiat(database, manteca, credential.id, synthetic.userNumberId)
                .then((reclaimed) => {
                  if (reclaimed) refunded("info");
                  else support();
                })
                .catch((error: unknown) => {
                  captureException(error, { level: "error" });
                  support();
                });
              return c.json({ code: "ok" }, 200);
            }
            support();
            return c.json({ code: "ok" }, 200);
          }
          refunded("info");
          outcome = {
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

      if (payload.event === "USER_CRIPTO_STATUS_UPDATE" && payload.data.userExternalId === undefined) {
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
        columns: { id: true, account: true, source: true },
        where: eq(credentials.account, account),
      });
      if (!credential) {
        captureException(new Error("credential not found"), { level: "error", contexts: { details: { account } } });
        return c.json({ code: "credential not found" }, 200);
      }
      emit(redis, account, "ramp");

      switch (payload.event) {
        case "DEPOSIT_DETECTED":
          await handleDepositDetected(payload.data, account, manteca, onesignal);
          return c.json({ code: "ok" }, 200);
        case "ORDER_STATUS_UPDATE":
          if (payload.data.side === "SELL" || payload.data.externalId?.startsWith(offramp)) {
            return c.json({ code: "ok" }, 200);
          }
          if (payload.data.status === "CANCELLED") {
            captureException(new Error("order cancelled"), { level: "error", contexts: { details: { account } } });
            const prefix = [reclaim, recover].find((value) => payload.data.externalId?.startsWith(value));
            await manteca
              .convertBalanceToUsdc(payload.data.userNumberId, payload.data.against, {
                skipEmpty: true,
                ...(prefix && { externalId: `${prefix}${randomUUID()}` }),
              })
              .catch(async (error: unknown) =>
                hold(error, account, onesignal, "order", { id: payload.data.id, asset: payload.data.against }),
              );
            return c.json({ code: "ok" }, 200);
          }
          if (payload.data.status === "COMPLETED") {
            const reclaimed = payload.data.externalId?.startsWith(reclaim);
            if (reclaimed || payload.data.externalId?.startsWith(recover)) {
              onesignal
                .sendPushNotification({
                  userId: account,
                  ...(reclaimed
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
            if (reclaimed) {
              await database
                .update(transactions)
                .set({ payload: sql`${transactions.payload} || ${JSON.stringify({ reclaimed: true })}::jsonb` })
                .where(
                  and(
                    eq(transactions.credentialId, credential.id),
                    sql`${transactions.payload}->>'type' = 'offramp'`,
                    sql`${transactions.payload} ? 'reclaim'`,
                  ),
                );
            } else {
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
        case "USER_ONBOARDING_UPDATE":
        case "USER_CRIPTO_STATUS_UPDATE": {
          if (payload.event === "USER_ONBOARDING_UPDATE") {
            if (
              classify("user", userStatuses, payload.data.user.status, "UNKNOWN") !== "ACTIVE" ||
              !payload.data.updatedTasks.includes("IDENTITY_VALIDATION") ||
              payload.data.user.onboarding.IDENTITY_VALIDATION?.status !== "COMPLETED" ||
              classify(
                "crypto platform",
                userStatuses,
                payload.data.user.platformStatus?.CRIPTO ?? "ACTIVE", // cspell:ignore CRIPTO
                "UNKNOWN",
              ) !== "ACTIVE"
            ) {
              return c.json({ code: "ok" }, 200);
            }
          } else if (
            classify("user", userStatuses, payload.data.status, "UNKNOWN") !== "ACTIVE" ||
            classify("crypto platform", userStatuses, payload.data.platformStatus?.CRIPTO ?? "", "UNKNOWN") !== "ACTIVE" // cspell:ignore CRIPTO
          ) {
            return c.json({ code: "ok" }, 200);
          }
          const user = payload.event === "USER_ONBOARDING_UPDATE" ? payload.data.user : payload.data;
          recoverFiat(database, manteca, credential.id, user.id).catch((error: unknown) =>
            captureException(error, { level: "error" }),
          );
          const id = v5(`https://exact.ly/manteca-user/${user.id}/active`, v5.URL);
          segment.track({
            messageId: id,
            userId: account,
            event: "RampAccount",
            properties: { provider: "manteca", source: credential.source },
          });
          const exchange = classify("exchange", exchanges, user.exchange, "UNKNOWN");
          if (exchange !== "UNKNOWN" && currenciesByExchange[exchange].length > 0) {
            onesignal
              .sendPushNotification({
                userId: credential.account,
                headings: t("Fiat onramp activated"),
                contents: t("Your fiat onramp account has been activated"),
                idempotencyKey: id,
              })
              .catch((error: unknown) => captureException(error, { level: "error" }));
          }
          return c.json({ code: "ok" }, 200);
        }
      }
    },
  );
  return { app, ready: Promise.resolve() };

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
  manteca: ReturnType<typeof createManteca>,
  onesignal: ReturnType<typeof createOnesignal>,
) {
  switch (rampDirection(data.asset)) {
    case "offramp":
      break;
    case "onramp":
      await manteca
        .convertBalanceToUsdc(data.userNumberId, data.asset, { skipEmpty: true })
        .catch((error: unknown) => {
          if (!noFunds(error)) throw error;
          return false;
        })
        .then((ordered) => {
          if (!ordered) return;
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
  await onesignal.sendPushNotification({
    userId: account,
    headings: t("Deposit on hold"),
    contents: t(
      error.message === "blocked uif"
        ? "Manteca needs proof of your source of funds to convert your {{asset}}. Contact support."
        : "Manteca needs additional documents to convert your {{asset}}. Contact support.",
      { asset: details.asset },
    ),
    idempotencyKey: v5(`https://exact.ly/manteca-${kind}/${details.id}/blocked`, v5.URL),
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

function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => redact(item));
  if (typeof value === "string" && /^\s*[[{]/.test(value)) {
    try {
      return JSON.stringify(redact(JSON.parse(value)));
    } catch {
      return redacted;
    }
  }
  if (typeof value !== "object" || value === null) return value;
  const leak =
    "path" in value && Array.isArray(value.path)
      ? value.path.findIndex(
          (item: unknown) =>
            typeof item === "object" &&
            item !== null &&
            "key" in item &&
            typeof item.key === "string" &&
            sensitive(item.key, "value" in item ? item.value : undefined),
        )
      : -1;
  return Object.fromEntries(
    Object.entries(value).map(([key, field]) => [
      key,
      sensitive(key, field) || (leak !== -1 && ["input", "received", "message"].includes(key))
        ? redacted
        : typeof field === "string" && (key === "message" || (key === "cause" && !/^\s*[[{]/.test(field)))
          ? scrub(field)
          : key === "errors" && Array.isArray(field)
            ? field.map((item: unknown) =>
                typeof item === "string" && !/^\s*[[{]/.test(item) ? scrub(item) : redact(item),
              )
            : leak !== -1 && key === "path" && Array.isArray(field)
              ? field.map((item: unknown, index) =>
                  redact(
                    index < leak || typeof item !== "object" || item === null ? item : { ...item, value: redacted },
                  ),
                )
              : redact(field),
    ]),
  );
}

function scrub(text: string) {
  return text
    .replaceAll(/(?<![^\s@])[^\s@]+@[^\s@]+\.[a-z]{2,}\b/gi, redacted)
    .replaceAll(/\+\d[\d\s().-]{6,}\d/g, redacted)
    .replaceAll(/\b(?:[A-Z]{4}\d{6}[HM][A-Z]{5}[\dA-Z]\d|[&A-ZÑ]{3,4}\d{6}[\dA-Z]{3})\b/g, redacted)
    .replaceAll(
      /(?<!\d[,.]?)\(?\d{1,5}\)?\s+\d[\d\s]*\d(?:-\d\d\d\d)?(?!\d|[,.-]\d)/g,
      (run, offset: number, input: string) =>
        run.replaceAll(/\D/g, "").length < 7 ||
        currencies.has(/(\S+)\s?$/.exec(input.slice(Math.max(0, offset - 6), offset))?.[1] ?? "")
          ? run
          : redacted,
    )
    .replaceAll(/[^\s():;]+/g, (word, offset: number, input: string) => {
      const token = word.replace(/[,.]$/, "");
      const digits = token.replaceAll(/\D/g, "").length;
      // cspell:ignore cedula cédula cuil cuit nacimiento nascimento pasaporte
      if (
        /(?:^|[^a-z])(?:born|birth|birth[\s_]?date|cbu|cc|ce|cedula|cédula|ci|cnpj|cpf|cuil|cuit|cvu|dni|nac|nacimiento|nascimento|nit|pasaporte|passport|rut)\W*$/i.test(
          input.slice(Math.max(0, offset - 12), offset),
        )
      )
        return digits < 4 ? word : word.replace(/\d.*\d(?:-k)?/i, redacted);
      return digits < (/[a-z]/i.test(token) ? 6 : 7) ||
        (/^\d[\d,.]*[,.]\d{1,2}$/.test(token) &&
          token
            .split(/[,.]/)
            .slice(1, -1)
            .every((group) => group.length === 3)) ||
        /^\d{1,6}\.\d+$/.test(token) ||
        /^(?:\d{4}-\d{2}-\d{2}|\d{4}-\d{2}-\d{2}T\d{2}|\d{1,2}\/\d{1,2}\/\d{4})$/.test(token) ||
        /^0x[\da-f]+$/i.test(token) ||
        (/^[\da-f]{16,}$/i.test(token) && /[a-f]/i.test(token)) ||
        /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(token) ||
        currencies.has(token.replace(/[\d,.].*/, "")) ||
        currencies.has(/(\S+)\s$/.exec(input.slice(Math.max(0, offset - 6), offset))?.[1] ?? "") ||
        (/[,.]/.test(token) &&
          currencies.has(/^\s?([^\s),.:;]+)(?!\s?\d)/.exec(input.slice(offset + word.length))?.[1] ?? ""))
        ? word
        : word.replace(/\d.*\d(?:-k)?/i, redacted);
    });
}

function sensitive(key: string, value: unknown) {
  if (key.includes(".")) return key.split(".").some((segment) => personal.has(segment) || locations.has(segment));
  if (key === "message") return typeof value !== "string";
  if (!locations.has(key)) return personal.has(key);
  if (typeof value === "string") return !isAddress(value, { strict: false });
  return (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).some((field) => field !== "address" && field !== "network")
  );
}

const redacted = "[redacted]";

const currencies = new Set([
  "$",
  "ARS",
  "BOB",
  "BRL",
  "BTC",
  "CLP",
  "COP",
  "CRC",
  "ETH",
  "EUR",
  "GTQ",
  "MXN",
  "PAB",
  "PEN",
  "PHP",
  "R$",
  "S/",
  "USD",
  "USDC",
  "USDT",
]);

const locations = new Set(["address", "destination", "source"]);

const personal = new Set([
  "banking",
  "birthDate",
  "cbu",
  "cvu",
  "depositAddress",
  "depositAlias",
  "email",
  "fromLegalId",
  "fromName",
  "knownAddresses",
  "legalId",
  "name",
  "nationalId",
  "paymentDestination",
  "paymentRecipientLegalId",
  "paymentRecipientName",
  "personalData",
  "phoneNumber",
  "recipientLegalId",
  "recipientName",
  "refundReason",
  "surname",
  "toLegalId",
  "toName",
  "userLegalId",
]);

function headerValidator(signingKey: string) {
  return validator("header", async ({ "md-webhook-signature": signature }, c) => {
    const payload = await c.req.arrayBuffer();
    if (verifySignature({ signature, signingKey, payload })) return;
    return c.json({ code: "unauthorized", legacy: "unauthorized" }, 401);
  });
}
