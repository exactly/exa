import { SPAN_STATUS_ERROR, SPAN_STATUS_OK } from "@sentry/core";
import {
  captureEvent,
  captureException,
  logger,
  Scope,
  setTag,
  setUser,
  withIsolationScope,
  withScope,
} from "@sentry/node";
import { DelayedError, UnrecoverableError } from "bullmq";
import { v5 } from "uuid";
import * as v from "valibot";
import { formatUnits, isAddressEqual, parseUnits } from "viem";

import { chains } from "@exactly/common/generated/chain";
import { Address, Hash } from "@exactly/common/validation";

import { announce, attempts, getPayment, inWindow, name, refundedByMerchant, summarize, type Job } from "./job";
import off, { missingOperation } from "./off";
import t from "../../i18n";
import { own } from "../../supervise";
import { emit } from "../../utils/events";
import { sendPayRoot } from "../../utils/payTrace";
import {
  decodeNonceKey,
  entityOf,
  findOperation,
  outflows,
  payCurrencies,
  refundCurrency,
} from "../../utils/ramps/manteca";
import createWorker from "../worker";

import type db from "../../database";
import type createOnesignal from "../../utils/onesignal";
import type createManteca from "../../utils/ramps/manteca";
import type { Job as BullJob } from "bullmq";
import type { Redis } from "ioredis";

export default function worker({
  bullmq,
  database,
  manteca,
  onesignal,
}: {
  bullmq: Redis;
  database: typeof db;
  manteca: ReturnType<typeof createManteca>;
  onesignal: ReturnType<typeof createOnesignal>;
}) {
  const publishing = new Set<Promise<unknown>>();
  const reads = new WeakMap<
    BullJob<Job>,
    {
      refund?: Awaited<ReturnType<typeof manteca.getRefund>>;
      synthetic?: Awaited<ReturnType<typeof manteca.getSynthetic>>;
    }
  >();
  function publish(job: BullJob<Job>, result?: string) {
    const userOpHash = v.parse(v.pipe(v.string(), v.toLowerCase(), Hash), job.id);
    const { synthetic } = job.data;
    const read = reads.get(job);
    let fetched: Awaited<ReturnType<typeof manteca.getSynthetic>> | undefined;
    const sent = (
      result === "completed" && synthetic
        ? Promise.resolve({ id: synthetic, status: "COMPLETED" as const })
        : getPayment(
            {
              ...manteca,
              getRefund: (id) => (read?.refund ? Promise.resolve(read.refund) : manteca.getRefund(id)),
              getSynthetic: (id) =>
                (read?.synthetic === undefined ? manteca.getSynthetic(id) : Promise.resolve(read.synthetic)).then(
                  (found) => (fetched = found),
                ),
            },
            () => Promise.resolve(job),
            {
              code: job.data.code,
              success: result !== "reverted",
              timestamp: () => Promise.resolve(job.data.timestamp),
              userOpHash,
            },
          )
    )
      .then(
        (payment) => {
          if (!payment) return;
          emit(bullmq, job.data.account, "pay", { data: { userOpHash, ...payment } });
          if (payment.status !== "EXPIRED" && result !== undefined && refundedByMerchant(fetched ?? read?.synthetic)) {
            return;
          }
          return announce(onesignal, job.data.account, userOpHash, payment, job.data.payment)?.catch((error: unknown) =>
            captureException(error, { level: "error" }),
          );
        },
        (error: unknown) => captureException(error, { level: "error" }),
      )
      .finally(() => publishing.delete(sent));
    publishing.add(sent);
  }
  const options: Parameters<
    typeof createWorker<
      Job,
      unknown,
      "completed" | "manual" | "mismatch" | "offramp" | "refunded" | "reverted" | "unpaid"
    >
  >[0] = {
    attempts,
    bullmq,
    settings: { backoffStrategy: (attemptsMade: number) => Math.min(2 ** (attemptsMade - 1) * 1000, 600_000) },
    completed(job, result) {
      if (result === "offramp") return;
      publish(job, result);
      withScope((scope) => {
        scope.setUser({ id: job.data.account });
        sendPayRoot(
          job.data.code,
          started(job),
          result === "completed"
            ? { code: SPAN_STATUS_OK }
            : {
                code: SPAN_STATUS_ERROR,
                message:
                  result === "refunded" || result === "reverted" || result === "unpaid"
                    ? "failed_precondition"
                    : "internal_error",
              },
          { ...outcome(job), "pay.outcome": result },
        );
      });
    },
    failed(job, error) {
      if (job?.data.kind === "offramp") {
        const { account, code, hash } = job.data;
        captureException(error, {
          level: "error",
          fingerprint: ["offramp-failed"],
          contexts: { offramp: { id: code, account, hash, attempts: job.attemptsMade } },
        });
        onesignal
          .sendPushNotification({
            userId: account,
            headings: t("Withdrawal in progress"),
            contents: t("We're checking your withdrawal. Contact support if it doesn't arrive."),
            idempotencyKey: v5(`https://exact.ly/offramp/${code}/failed`, v5.URL),
          })
          .catch((error_: unknown) => captureException(error_, { level: "error" }));
        return;
      }
      if (job) publish(job);
      withScope((scope) => {
        if (job) {
          scope.setUser({ id: job.data.account });
          sendPayRoot(
            job.data.code,
            started(job),
            { code: SPAN_STATUS_ERROR, message: "internal_error" },
            { ...outcome(job), "pay.outcome": error instanceof UnrecoverableError ? error.message : kind(error) },
          );
        }
        captureException(error, {
          level: "error",
          contexts: {
            refund: {
              account: job?.data.account,
              userOpHash: job?.id,
              attempts: job?.attemptsMade,
              refunded: job?.data.refunded,
              toppedUp: job?.data.toppedUp,
            },
          },
          tags: { queue: name, userOpHash: job?.id },
        });
      });
    },
    name,
    async process(job, span, token) {
      if (job.data.kind === "offramp") {
        try {
          const offramp = v.safeParse(Off, { ...job.data, userOpHash: job.id });
          if (!offramp.success) {
            throw Object.assign(new UnrecoverableError("invalid job data"), { cause: new v.ValiError(offramp.issues) });
          }
          setUser({ id: offramp.output.account });
          withIsolationScope(new Scope(), () => manteca.checkCredit());
          await off({ bullmq, database, manteca, onesignal }, offramp.output, span);
          return "offramp";
        } catch (error) {
          const missing = error instanceof Error && error.message === missingOperation;
          const late = missing && job.attemptsMade >= 10;
          const report = late ? `${String(error)} after retries` : String(error);
          if (!job.data.reported?.includes(report)) {
            captureException(error, {
              level: missing && !late ? "warning" : "error",
              ...(missing && { fingerprint: [late ? "offramp-operation-missing" : "offramp-operation-not-found"] }),
              contexts: { offramp: { id: job.data.code, hash: job.data.hash } },
            });
            await job.updateData({ ...job.data, reported: [...(job.data.reported ?? []), report] });
          }
          throw error;
        }
      }
      const data = v.safeParse(Check, { ...job.data, userOpHash: job.id });
      if (!data.success) {
        throw Object.assign(new UnrecoverableError("invalid job data"), { cause: new v.ValiError(data.issues) });
      }
      withIsolationScope(new Scope(), () => manteca.checkCredit());
      const { account, code, expireAt, refunded, timestamp, userOpHash } = data.output;
      const attributes = { "pay.code": code, "pay.userOpHash": userOpHash };
      span.setAttributes({
        ...attributes,
        "pay.refunded": Boolean(refunded),
        "pay.toppedUp": Boolean(job.data.toppedUp),
        "pay.synthetic": job.data.synthetic,
      });
      setUser({ id: account });
      setTag("userOpHash", userOpHash);
      let throttled = false;
      let manual = false;
      if (refunded) {
        if (job.data.toppedUp) return await executed();
        const refund = await manteca.getRefund(userOpHash).catch(async (error: unknown) => {
          const report = `pay refund status unavailable: ${kind(error)}`;
          if (!job.data.reported?.includes(report)) {
            captureException(new Error("pay refund status unavailable", { cause: error }), {
              level: "error",
              fingerprint: ["pay-refund-status-unavailable"],
              contexts: { refund: { account, userOpHash } },
            });
            await job.updateData({ ...job.data, reported: [...(job.data.reported ?? []), report] });
          }
          throw error;
        });
        if (!refund) {
          if (!job.data.reported?.includes("pay refund not found")) {
            captureException(new Error("pay refund not found"), {
              level: "warning",
              fingerprint: ["pay-refund-not-found"],
              contexts: { refund: { account, userOpHash } },
            });
            await job.updateData({ ...job.data, reported: [...(job.data.reported ?? []), "pay refund not found"] });
          }
          return later("pay refund not found");
        }
        if (refund.status === "CANCELLED") throw new UnrecoverableError("pay refund cancelled");
        await topUp(parseUnits(refund.amount, 6), data.output.currency);
        if (job.data.toppedUp === false) return later("pay top up not sent");
        reads.set(job, { refund });
        return await executed();
      }
      const settlement = await settled(await manteca.getSynthetic(userOpHash));
      if (settlement) return settlement;
      if (expireAt === undefined) {
        const lock = await manteca.getPaymentLock(code);
        const payment = (lock ? summarize(lock) : undefined) ?? job.data.payment;
        const sent = job.data.amount === undefined ? job.data.withdraws : undefined;
        const listed =
          sent &&
          (await Promise.all([...chains.keys()].map((network) => manteca.getSettlements(network))).then(
            (lists) =>
              Object.fromEntries(
                Map.groupBy(
                  lists.flatMap((list) => Object.entries(list)),
                  ([entity]) => entity,
                )
                  .entries()
                  .map(([entity, group]) => [entity, group.flatMap(([, addresses]) => addresses)]),
              ),
            async (error: unknown) => {
              if (lock && payment) await job.updateData({ ...job.data, payment });
              throw error;
            },
          ));
        const owed = listed && refundCurrency(sent, listed, payment?.currency);
        const owner = owed ? listed[entityOf(owed)] : undefined;
        const amount =
          sent &&
          String(
            sent
              .filter(({ receiver }) => owner?.includes(receiver))
              .reduce((total, { assets }) => total + BigInt(assets), 0n),
          );
        await job.updateData({
          ...job.data,
          expireAt: lock?.expireAt ?? new Date().toISOString(),
          ...(lock && { lockedAt: lock.creationTime }),
          ...(lock && { payment }),
          ...(amount !== undefined && { amount }),
        });
        return later("pay lock valid");
      }
      if (expireAt !== null && Date.now() < Date.parse(expireAt) + 5 * 60_000) return later("pay lock valid");
      const synthetic = await manteca.getSynthetic(userOpHash);
      const final = await settled(synthetic);
      if (final) return final;
      const operation = await findOperation(userOpHash);
      if (!operation) {
        if (!job.data.missing) {
          captureException(new Error("pay refund operation not found"), {
            level: "warning",
            fingerprint: ["pay-refund-operation-not-found"],
            contexts: { refund: { account, userOpHash } },
          });
          await job.updateData({ ...job.data, missing: true });
        }
        return later("pay refund operation not found");
      }
      if (!operation.success) {
        captureException(new Error("pay refund operation reverted"), {
          level: "warning",
          contexts: { refund: { account, userOpHash } },
        });
        return "reverted";
      }
      if (
        !isAddressEqual(operation.sender, account) ||
        decodeNonceKey(BigInt(operation.nonce)) !== code // eslint-disable-line @typescript-eslint/no-unnecessary-type-conversion -- viem keeps the rpc hex
      ) {
        captureException(new Error("pay refund operation mismatch"), {
          level: "error",
          contexts: { refund: { account, code, userOpHash } },
        });
        return "mismatch";
      }
      const market = v.parse(Address, chains.get(operation.chainId)?.marketUSDC);
      const withdraws = outflows(operation.logs, market)
        .filter(({ args: { owner } }) => isAddressEqual(owner, account))
        .map(({ args: { receiver, assets } }) => ({ receiver: v.parse(Address, receiver), assets }));
      const settlements = await manteca.getSettlements(operation.chainId);
      const currency = refundCurrency(withdraws, settlements, job.data.payment?.currency);
      const refundable = currency ? settlements[entityOf(currency)] : undefined;
      const foreign = new Set(Object.values(settlements).flatMap((listed) => (listed === refundable ? [] : listed)));
      const amount = withdraws
        .filter(({ receiver }) => refundable?.includes(receiver))
        .reduce((total, { assets }) => total + assets, 0n);
      const unsupported = withdraws
        .filter(({ receiver }) => !refundable?.includes(receiver) && foreign.has(receiver))
        .reduce((total, { assets }) => total + assets, 0n);
      const unknown = (data.output.withdraws ?? withdraws).filter(
        ({ receiver }) => !refundable?.includes(receiver) && !foreign.has(receiver),
      );
      manual ||= unknown.length > 0 || unsupported > 0n;
      if (unknown.length > 0 && !job.data.reported?.includes("pay refund unknown settlement")) {
        captureException(new Error("pay refund unknown settlement"), {
          level: "error",
          contexts: {
            refund: {
              account,
              userOpHash,
              amount: String(amount),
              withdraws: unknown.map(({ receiver, assets }) => `${receiver}:${assets}`),
            },
          },
        });
        await job.updateData({
          ...job.data,
          reported: [...(job.data.reported ?? []), "pay refund unknown settlement"],
        });
      }
      if (currency && amount > 0n) {
        if (inWindow(job.timestamp, timestamp)) {
          const reason = job.data.rejected ?? (synthetic ? "synthetic cancelled" : "expired");
          await job.updateData({ ...job.data, refundReason: reason }).catch((error: unknown) => {
            captureException(new Error("pay refund reason not saved", { cause: error }), {
              level: "warning",
              fingerprint: ["pay-refund-reason-not-saved"],
              contexts: { refund: { account, userOpHash, reason } },
            });
          });
          const withdraw = await manteca
            .refundPayment(userOpHash, account, amount, currency, operation.chainId)
            .catch(async (error: unknown) => {
              if (error instanceof Error && error.message === "no funds") {
                if (job.data.toppedUp && !job.data.reported?.includes("pay top up cancelled")) {
                  await manteca.getTopUp(userOpHash).then(
                    async (sent) => {
                      if (sent === null && !job.data.reported?.includes("pay top up not found")) {
                        captureEvent({
                          message: "pay top up not found",
                          level: "error",
                          tags: { userOpHash },
                          contexts: { refund: { account, userOpHash, amount: String(amount) } },
                        });
                        await job.updateData({
                          ...job.data,
                          reported: [...(job.data.reported ?? []), "pay top up not found"],
                        });
                      }
                      if (sent?.status === "CANCELLED") {
                        captureEvent({
                          message: "pay top up cancelled",
                          level: "error",
                          tags: { userOpHash },
                          contexts: { refund: { account, userOpHash, withdraw: sent.id, amount: sent.amount } },
                        });
                        await job.updateData({
                          ...job.data,
                          reported: [...(job.data.reported ?? []), "pay top up cancelled"],
                        });
                      }
                    },
                    async (error_: unknown) => {
                      const report = `pay top up status unavailable: ${kind(error_)}`;
                      if (job.data.reported?.includes(report)) return;
                      captureException(new Error("pay top up status unavailable", { cause: error_ }), {
                        level: "error",
                        fingerprint: ["pay-top-up-status-unavailable"],
                        contexts: { refund: { account, userOpHash, amount: String(amount) } },
                      });
                      await job.updateData({ ...job.data, reported: [...(job.data.reported ?? []), report] });
                    },
                  );
                }
                await topUp(amount, currency);
                captureException(new Error("pay refund principal underfunded", { cause: error }), {
                  level: "error",
                  fingerprint: ["pay-refund-no-funds"],
                  tags: {
                    withdraw: "none",
                    automatic: (throttled ? !expired() : job.attemptsMade + 1 < attempts) ? "pending" : "none",
                  },
                  contexts: { refund: { account, userOpHash, amount: String(amount), attempts: job.attemptsMade + 1 } },
                });
                if (throttled) return later("pay top up not sent");
              } else if (!job.data.reported?.includes(String(error)) && job.attemptsMade + 1 < attempts) {
                captureException(error, {
                  level: "error",
                  contexts: { refund: { account, userOpHash, amount: String(amount) } },
                });
                await job.updateData({ ...job.data, reported: [...(job.data.reported ?? []), String(error)] });
              }
              throw error;
            });
          if (withdraw.status === "CANCELLED") throw new UnrecoverableError("pay refund cancelled");
          reads.set(job, { ...reads.get(job), refund: withdraw });
          await job.updateData({ ...job.data, currency, refunded: true, ...(manual && { manual }) });
          span.setAttributes({ "pay.refund": withdraw.id, "pay.refunded": true });
          logger.info("pay refund sent", { ...attributes, "pay.refund": withdraw.id, "pay.amount": withdraw.amount });
          captureEvent({
            message: "PayRefund",
            level: "warning",
            contexts: {
              refund: {
                account,
                userOpHash,
                amount: String(amount),
                created: withdraw.created,
                reason,
                withdraw: withdraw.id,
                withdrawn: withdraw.amount,
              },
            },
          });
          await topUp(parseUnits(withdraw.amount, 6), currency);
        } else {
          manual = true;
          captureException(new Error("pay refund out of window"), {
            level: "error",
            contexts: { refund: { account, userOpHash, amount: String(amount), queued: job.timestamp, timestamp } },
          });
        }
      }
      if (unsupported > 0n) {
        captureException(new Error("pay refund unsupported entity"), {
          level: "error",
          contexts: { refund: { account, userOpHash, amount: String(unsupported) } },
        });
      }
      if (job.data.refunded && job.data.toppedUp === false) return later("pay top up not sent");
      if (job.data.refunded && job.data.toppedUp) return await executed();
      if (manual) return "manual";
      if (job.data.refunded) return "refunded";
      return data.output.withdraws?.length ? "manual" : "unpaid";

      async function topUp(value: bigint, asset: string) {
        if (job.data.toppedUp) return;
        await manteca.topUp(userOpHash, value, asset).then(
          () => {
            span.setAttribute("pay.toppedUp", true);
            logger.info("pay top up sent", { ...attributes, "pay.amount": formatUnits(value, 6) });
            return job.updateData({ ...job.data, toppedUp: true, toppedUpAt: Date.now() });
          },
          async (error: unknown) => {
            await job.updateData({ ...job.data, toppedUp: false });
            if (error instanceof Error && error.message === "duplicate request") {
              throttled = true;
              return;
            }
            const report = `pay top up failed: ${kind(error)}`;
            if (job.data.reported?.includes(report)) return;
            captureException(new Error("pay top up failed", { cause: error }), {
              level: "error",
              fingerprint: ["pay-top-up-failed"],
              contexts: { refund: { account, userOpHash, amount: String(value) } },
            });
            await job.updateData({ ...job.data, reported: [...(job.data.reported ?? []), report] });
          },
        );
      }

      async function executed() {
        const sentAt = job.data.toppedUpAt ?? job.timestamp;
        return manteca.getTopUp(userOpHash).then(
          (sent) => {
            if (sent?.status === "EXECUTED") return job.data.manual ? "manual" : "refunded";
            if (sent?.status === "CANCELLED") return "manual";
            return pending(sent?.status ?? "not found", sent?.id);
          },
          (error: unknown) => pending("unavailable", undefined, error),
        );

        function pending(status: string, withdraw?: string, cause?: unknown) {
          if (Date.now() < sentAt + stuck) return later("pay top up pending", sentAt + stuck);
          captureException(new Error("pay top up stuck", cause === undefined ? undefined : { cause }), {
            level: "error",
            fingerprint: ["pay-top-up-stuck"],
            tags: { userOpHash },
            contexts: {
              refund: { account, userOpHash, status, toppedUpAt: new Date(sentAt).toISOString(), withdraw },
            },
          });
          return "manual" as const;
        }
      }

      async function settled(current: Awaited<ReturnType<typeof manteca.getSynthetic>>) {
        reads.set(job, { synthetic: current });
        if (!current) return job.data.synthetic ? later("pay synthetic pending") : false;
        if (job.data.synthetic && current.id !== job.data.synthetic) {
          captureException(new Error("pay refund synthetic mismatch"), {
            level: "error",
            contexts: {
              refund: { account, userOpHash, stored: job.data.synthetic, current: current.id, status: current.status },
            },
          });
          return "mismatch";
        }
        if (current.status === "CANCELLED") return false;
        if (current.status === "COMPLETED") {
          span.setAttributes({ "pay.synthetic": current.id, "pay.outcome": "completed" });
          logger.info("pay completed", { ...attributes, "pay.synthetic": current.id });
          job.data.synthetic ??= current.id;
          return "completed";
        }
        return later("pay synthetic pending");
      }

      async function later(reason: string, at?: number): Promise<never> {
        span.setAttribute("pay.wait", reason);
        if (at === undefined && expired()) throw new UnrecoverableError(reason);
        await job.moveToDelayed(at ?? Date.now() + (throttled ? 10_000 + Math.random() * 20_000 : 600_000), token);
        throw new DelayedError();
      }

      function expired() {
        return Date.now() - timestamp * 1000 > 7 * 24 * 60 * 60_000;
      }
    },
  };
  const created = createWorker(options);
  const legacy = createWorker({ ...options, name: "pay" });
  return own(created, () => legacy.close().finally(() => Promise.allSettled(publishing)));
}

const stuck = 8 * 60 * 60_000;

function started({ data }: BullJob<Job>) {
  const locked = Date.parse(data.lockedAt ?? "");
  return Number.isFinite(locked) ? locked : data.timestamp * 1000;
}

function outcome({ data, id }: BullJob<Job>) {
  return {
    "pay.code": data.code,
    "pay.userOpHash": id,
    "pay.refunded": Boolean(data.refunded),
    "pay.toppedUp": Boolean(data.toppedUp),
    "pay.synthetic": data.synthetic,
  };
}

function kind(error: unknown) {
  if (!(error instanceof Error)) return "unknown";
  return error.constructor === Error ? error.message : error.name;
}

const Check = v.object({
  account: Address,
  code: v.string(),
  currency: v.optional(payCurrencies, "ARS"),
  expireAt: v.nullish(v.pipe(v.string(), v.isoTimestamp())),
  refunded: v.optional(v.boolean()),
  timestamp: v.number(),
  userOpHash: v.pipe(v.string(), v.toLowerCase(), Hash),
  withdraws: v.optional(v.array(v.object({ assets: v.string(), receiver: Address }))),
});

const Off = v.object({
  account: Address,
  chainId: v.number(),
  code: v.string(),
  credential: v.string(),
  hash: Hash,
  userOpHash: v.pipe(v.string(), v.toLowerCase(), Hash),
});
