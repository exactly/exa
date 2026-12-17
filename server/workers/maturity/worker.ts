import { SPAN_STATUS_ERROR, SPAN_STATUS_OK, type Scope, type Span } from "@sentry/core";
import {
  addBreadcrumb,
  captureException,
  continueTrace,
  getIsolationScope,
  spanToBaggageHeader,
  spanToTraceHeader,
  startNewTrace,
  startSpan,
  withActiveSpan,
  withIsolationScope,
} from "@sentry/node";
import { Queue, Worker, type Job } from "bullmq";
import { v5 } from "uuid";
import { array, number, object, optional, parse, picklist, string, type InferOutput } from "valibot";
import { decodeFunctionResult, encodeFunctionData, multicall3Abi } from "viem";

import { chains, marketAbi } from "@exactly/common/generated/chain";
import { Address } from "@exactly/common/validation";
import { MATURITY_INTERVAL } from "@exactly/lib";

import { credentials } from "../../database/schema";
import t from "../../i18n";
import { own } from "../../supervise";
import { clients } from "../../utils/publicClient";

import type * as schema from "../../database/schema";
import type createOnesignal from "../../utils/onesignal";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";

export default function worker({
  bullmq,
  database,
  onesignal,
}: {
  bullmq: Redis;
  database: NodePgDatabase<typeof schema>;
  onesignal: ReturnType<typeof createOnesignal>;
}) {
  const queue = new Queue<CheckDebts | ScanChunk>(queueName, { connection: bullmq, defaultJobOptions });
  const notificationQueue = new Queue<SendMaturityReminders>(notificationQueueName, {
    connection: bullmq,
    defaultJobOptions,
  });
  const workers = [
    createWorker({ bullmq, database, notificationQueue, queue }),
    createNotificationWorker({ bullmq, onesignal }),
  ];
  return own(
    {
      ready: reminders(queue)
        .catch(() => reminders(queue))
        .then(() => notificationQueue.setGlobalConcurrency(3)),
    },
    ...workers.map((target) => () => target.close()),
    () => queue.close(),
    () => notificationQueue.close(),
  );
}

const queueName = "maturity";
const notificationQueueName = "maturity-notifications";
const chunkSize = 768;
const defaultJobOptions = {
  attempts: 3,
  backoff: { type: "exponential", delay: 1000 },
  removeOnComplete: { age: 31 * 86_400, count: 100_000 },
  removeOnFail: { age: 7 * 86_400, count: 10_000 },
};
const windowSchema = picklist(["1h", "24h"]);
const scopes = new WeakMap<Error, { isolation: Scope; span: Span }>();

const traceSchema = { sentryBaggage: optional(string()), sentryTrace: optional(string()) };
const checkDebtsSchema = object({ window: windowSchema, ...traceSchema });
const scanChunkSchema = object({
  accounts: array(Address),
  chunkIndex: number(),
  maturity: number(),
  window: windowSchema,
  ...traceSchema,
});
const sendMaturityRemindersSchema = object({
  accounts: array(Address),
  maturity: number(),
  window: windowSchema,
  ...traceSchema,
});

type CheckDebts = InferOutput<typeof checkDebtsSchema>;
type ScanChunk = InferOutput<typeof scanChunkSchema>;
type SendMaturityReminders = InferOutput<typeof sendMaturityRemindersSchema>;

function processJob<T extends { sentryBaggage?: string; sentryTrace?: string }, R>(
  job: Job<T>,
  destination: string,
  name: string,
  process: (span: Span) => Promise<R>,
) {
  function callback() {
    return startSpan({ name: `${job.name} worker`, forceTransaction: true }, (parent) =>
      startSpan(
        {
          name,
          op: "queue.process",
          attributes: {
            "messaging.destination.name": destination,
            "messaging.message.body.size": Buffer.byteLength(JSON.stringify(job.data)),
            "messaging.message.id": job.id,
            "messaging.message.receive.latency": Date.now() - job.timestamp,
            "messaging.message.retry.count": job.attemptsMade,
          },
        },
        async (span) => {
          try {
            const result = await process(span);
            span.setStatus({ code: SPAN_STATUS_OK });
            parent.setStatus({ code: SPAN_STATUS_OK });
            return result;
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : "queue process failed";
            span.setStatus({ code: SPAN_STATUS_ERROR, message });
            parent.setStatus({ code: SPAN_STATUS_ERROR, message });
            if (error instanceof Error) scopes.set(error, { isolation: getIsolationScope(), span });
            throw error;
          }
        },
      ),
    );
  }
  return withIsolationScope(() =>
    job.data.sentryTrace || job.data.sentryBaggage
      ? continueTrace({ sentryTrace: job.data.sentryTrace, baggage: job.data.sentryBaggage }, callback)
      : startNewTrace(callback),
  );
}

function createWorker({
  bullmq,
  database,
  notificationQueue,
  queue,
}: {
  bullmq: Redis;
  database: NodePgDatabase<typeof schema>;
  notificationQueue: Queue<SendMaturityReminders>;
  queue: Queue<CheckDebts | ScanChunk>;
}) {
  return observe(
    new Worker<CheckDebts | ScanChunk>(
      queueName,
      (job) =>
        processJob(job, queueName, "maturity.worker", async (span) => {
          span.setAttributes({ job: job.name, window: job.data.window });
          switch (job.name) {
            case "check-debts": {
              const check = parse(checkDebtsSchema, job.data);
              const maturity = (Math.floor(Date.now() / 1000 / MATURITY_INTERVAL) + 1) * MATURITY_INTERVAL;
              const registered = await database.query.credentials
                .findMany({ columns: { account: true }, orderBy: credentials.account })
                .then((rows) => rows.map(({ account }) => parse(Address, account)));
              const chunks = await scanChunks(
                queue,
                maturity,
                check.window,
                Math.ceil(registered.length / chunkSize) + 1,
              );
              const planned = new Set(chunks.flatMap((chunk) => chunk ?? []));
              const next = chunks.findLastIndex(Boolean) + 1;
              const accounts = registered.filter((account) => !planned.has(account));
              const jobs = Array.from({ length: Math.ceil(accounts.length / chunkSize) }, (_, index) => ({
                name: "scan-chunk",
                data: {
                  accounts: accounts.slice(index * chunkSize, (index + 1) * chunkSize),
                  chunkIndex: next + index,
                  maturity,
                  window: check.window,
                },
                opts: { jobId: scanJobId(maturity, check.window, next + index) },
              }));
              if (jobs.length > 0)
                await startSpan(
                  {
                    name: "maturity.scan.publish",
                    op: "queue.publish",
                    attributes: {
                      "messaging.destination.name": queueName,
                      "maturity.chunk_count": jobs.length,
                    },
                  },
                  async (publishSpan) => {
                    publishSpan.setAttribute("messaging.message.id", scanJobId(maturity, check.window, next));
                    await queue.addBulk(
                      jobs.map(({ name, data, opts }) => ({
                        name,
                        data: {
                          ...data,
                          sentryBaggage: spanToBaggageHeader(publishSpan),
                          sentryTrace: spanToTraceHeader(publishSpan),
                        },
                        opts,
                      })),
                    );
                    publishSpan.setAttribute("messaging.message.body.size", Buffer.byteLength(JSON.stringify(jobs)));
                  },
                );
              break;
            }

            case "scan-chunk": {
              const scan = parse(scanChunkSchema, job.data);
              const failed = new Set<number>();
              const debts = await Promise.allSettled(
                [...chains].map(([id, { contracts, marketUSDC }]) => {
                  const client = clients.get(id)!; // eslint-disable-line @typescript-eslint/no-non-null-assertion -- every network has a client
                  return client
                    .readContract({
                      address: contracts!.multicall3!.address, // eslint-disable-line @typescript-eslint/no-non-null-assertion -- codegen requires multicall3 on every network
                      abi: multicall3Abi,
                      functionName: "aggregate3",
                      args: [
                        scan.accounts.map((account) => ({
                          target: marketUSDC,
                          allowFailure: true,
                          callData: encodeFunctionData({
                            abi: marketAbi,
                            functionName: "fixedBorrowPositions",
                            args: [BigInt(scan.maturity), account],
                          }),
                        })),
                      ],
                    })
                    .then((results) =>
                      scan.accounts.flatMap((account, index) => {
                        const result = results[index];
                        if (!result?.success) {
                          failed.add(id);
                          return [];
                        }
                        const [principal, fee] = decodeFunctionResult({
                          abi: marketAbi,
                          functionName: "fixedBorrowPositions",
                          data: result.returnData,
                        });
                        return [[account, principal + fee] as const];
                      }),
                    )
                    .catch((error: unknown) => {
                      failed.add(id);
                      throw error;
                    });
                }),
              );
              const reads = debts.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
              if (failed.size > 0) {
                const errors = debts.flatMap((result) =>
                  result.status === "rejected" ? Array.of<unknown>(result.reason) : [],
                );
                captureException(new AggregateError(errors, "fixed borrow position call failed"), {
                  level: "error",
                  extra: {
                    accounts: scan.accounts.length,
                    chainIds: [...failed].toSorted((a, b) => a - b),
                    kind: "rpc",
                    maturity: scan.maturity,
                    window: scan.window,
                  },
                });
                if (reads.length === 0 || job.attemptsMade + 1 < Number(job.opts.attempts))
                  throw new Error("rpc failed");
              }
              const accounts = [
                ...reads.reduce(
                  (totals, [account, debt]) => totals.set(account, (totals.get(account) ?? 0n) + debt),
                  new Map<Address, bigint>(),
                ),
              ].flatMap(([account, debt]) => (debt >= 2_000_000n ? [account] : []));
              if (accounts.length > 0) {
                const id = `maturity-reminders-${scan.maturity}-${scan.window}-${scan.chunkIndex}`;
                await startSpan(
                  {
                    name: "maturity.notification.publish",
                    op: "queue.publish",
                    attributes: {
                      "messaging.destination.name": notificationQueueName,
                      "maturity.account_count": accounts.length,
                    },
                  },
                  async (publishSpan) => {
                    publishSpan.setAttribute(
                      "messaging.message.id",
                      await notificationQueue
                        .add(
                          "send-maturity-reminders",
                          {
                            accounts,
                            maturity: scan.maturity,
                            sentryBaggage: spanToBaggageHeader(publishSpan),
                            sentryTrace: spanToTraceHeader(publishSpan),
                            window: scan.window,
                          },
                          { jobId: id },
                        )
                        .then((created) => created.id),
                    );
                    publishSpan.setAttribute(
                      "messaging.message.body.size",
                      Buffer.byteLength(JSON.stringify({ accounts, maturity: scan.maturity, window: scan.window })),
                    );
                  },
                );
              }
              break;
            }

            default: {
              const message = `Unknown job name: ${job.name}`;
              span.setStatus({ code: SPAN_STATUS_ERROR, message });
              throw new Error(message);
            }
          }
        }),
      { connection: bullmq, concurrency: 3 },
    ),
    queueName,
  );
}

function createNotificationWorker({
  bullmq,
  onesignal,
}: {
  bullmq: Redis;
  onesignal: ReturnType<typeof createOnesignal>;
}) {
  return observe(
    new Worker<SendMaturityReminders>(
      notificationQueueName,
      (job) =>
        processJob(job, notificationQueueName, "maturity.notification", async (span) => {
          span.setAttributes({
            job: job.name,
            maturity: job.data.maturity,
            window: job.data.window,
            accounts: job.data.accounts.length,
          });
          const reminder = parse(sendMaturityRemindersSchema, job.data);
          switch (job.name) {
            case "send-maturity-reminders": {
              const failedAccounts: Address[] = [];
              for (let offset = 0; offset < reminder.accounts.length; offset += 50) {
                const batch = reminder.accounts.slice(offset, offset + 50);
                const results = await Promise.allSettled(
                  batch.map((userId) =>
                    onesignal.sendPushNotification({
                      userId,
                      headings: t("Payment due soon"),
                      contents: t(
                        reminder.window === "24h"
                          ? "Your debt is due in 24 hours. Repay now to avoid penalties."
                          : "Your debt is due in 1 hour. Repay now to avoid penalties.",
                      ),
                      idempotencyKey: v5(
                        `https://exact.ly/maturity-reminder/${userId}/${reminder.maturity}/${reminder.window}`,
                        v5.URL,
                      ),
                      topic: `maturity/${reminder.maturity}`,
                      ttl: Math.max(0, reminder.maturity - Math.floor(Date.now() / 1000)),
                    }),
                  ),
                );
                for (const [index, result] of results.entries()) {
                  if (result.status === "rejected") {
                    const account = batch[index];
                    if (!account) continue;
                    failedAccounts.push(account);
                    captureException(result.reason, {
                      level: "error",
                      extra: { account, kind: "notification", maturity: reminder.maturity, window: reminder.window },
                    });
                  }
                }
              }
              if (failedAccounts.length > 0) {
                await job.updateData({ ...reminder, accounts: failedAccounts });
                throw new Error("notification failed");
              }
              break;
            }

            default: {
              const message = `Unknown job name: ${job.name}`;
              span.setStatus({ code: SPAN_STATUS_ERROR, message });
              throw new Error(message);
            }
          }
        }),
      { connection: bullmq, concurrency: 3 },
    ),
    notificationQueueName,
  );
}

export async function reminders(queue: Queue<CheckDebts | ScanChunk>) {
  await queue.setGlobalConcurrency(3);
  const [scheduled24h, scheduled1h] = await Promise.all([
    queue.getJobScheduler("check-debts-24h"),
    queue.getJobScheduler("check-debts-1h"),
  ]);
  const timestamp = Date.now();
  const now = Math.floor(timestamp / 1000);
  const maturity = now - (now % MATURITY_INTERVAL) + MATURITY_INTERVAL;
  const remaining = maturity - now;
  if (!scheduled24h && remaining >= 23 * 3600 && remaining < 24 * 3600)
    addBreadcrumb({
      category: "maturity-queue",
      message: "scheduler started inside reminder window",
      level: "warning",
      data: { maturity, now, remaining, window: "24h" },
    });
  if (!scheduled1h && remaining >= 55 * 60 && remaining < 3600)
    addBreadcrumb({
      category: "maturity-queue",
      message: "scheduler started inside reminder window",
      level: "warning",
      data: { maturity, now, remaining, window: "1h" },
    });
  const every = MATURITY_INTERVAL * 1000;
  const offset1h = -3600 * 1000;
  const offset24h = 24 * offset1h;
  return Promise.all([
    queue.upsertJobScheduler(
      "check-debts-24h",
      { every, offset: offset24h, startDate: Math.ceil((timestamp - offset24h) / every) * every + offset24h },
      { name: "check-debts", data: { window: "24h" } },
    ),
    queue.upsertJobScheduler(
      "check-debts-1h",
      { every, offset: offset1h, startDate: Math.ceil((timestamp - offset1h) / every) * every + offset1h },
      { name: "check-debts", data: { window: "1h" } },
    ),
  ]);
}

function observe<T>(target: Worker<T>, name: typeof notificationQueueName | typeof queueName) {
  target
    .on("error", (error) => {
      captureException(error, { level: "error", tags: { queue: name } });
    })
    .on("failed", (job, error) => {
      const report = () => captureException(error, { level: "error", extra: { job: job?.data } });
      const scope = scopes.get(error);
      if (scope) withIsolationScope(scope.isolation, () => withActiveSpan(scope.span, report));
      else report();
    });
  return target;
}

async function scanChunks(
  queue: Queue<CheckDebts | ScanChunk>,
  maturity: number,
  window: CheckDebts["window"],
  width: number,
  offset = 0,
): Promise<(Address[] | undefined)[]> {
  const batch = await Promise.all(
    Array.from({ length: width }, (_, index) =>
      queue
        .getJob(scanJobId(maturity, window, offset + index))
        .then((chunk) => chunk && parse(scanChunkSchema, chunk.data).accounts),
    ),
  );
  return batch.some(Boolean) ? [...batch, ...(await scanChunks(queue, maturity, window, width, offset + width))] : [];
}

function scanJobId(maturity: number, window: CheckDebts["window"], index: number) {
  return `maturity-scan-${maturity}-${window}-${index}`;
}
