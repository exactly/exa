import { SPAN_STATUS_ERROR, SPAN_STATUS_OK } from "@sentry/core";
import {
  captureException,
  continueTrace,
  getIsolationScope,
  startSpan,
  withActiveSpan,
  withIsolationScope,
  withScope,
} from "@sentry/node";
import { DelayedError, UnrecoverableError, Worker } from "bullmq";
import { Redis } from "ioredis";
import { argv } from "node:process";

import { own } from "../supervise";

import type { Breadcrumb, Scope, Span } from "@sentry/core";
import type * as BullMQ from "bullmq";

export default function worker<
  Job extends { sentryBaggage?: string; sentryTrace?: string },
  Ready = unknown,
  Result = void,
>({
  attempts,
  bullmq,
  completed,
  failed,
  name,
  process,
  ready,
  settings,
}: {
  attempts: number;
  bullmq: Redis;
  completed?: (job: BullMQ.Job<Job>, result: Result) => void;
  failed: (job: BullMQ.Job<Job> | undefined, error: Error) => void;
  name: string;
  process: (job: BullMQ.Job<Job>, span: Span, token?: string) => Promise<Result>;
  ready?: Promise<Ready>;
  settings?: BullMQ.WorkerOptions["settings"];
}) {
  const check = argv.includes("--check");
  const scopes = new WeakMap<Error, { isolation: Scope; span: Span }>();
  const breadcrumbs: Breadcrumb[] = [];
  let started = false;
  let pending: Error | undefined;
  const queue = new Worker<Job, Result>(
    name,
    (job, token) => {
      const callback = async () => {
        const outcome = await startSpan({ name: `${job.name} worker`, forceTransaction: true }, (parent) =>
          startSpan(
            {
              attributes: {
                "messaging.system": "redis",
                "messaging.destination.name": name,
                "messaging.message.body.size": Buffer.byteLength(JSON.stringify(job.data)),
                "messaging.message.id": job.id,
                "messaging.message.receive.latency": Date.now() - job.timestamp,
                "messaging.message.retry.count": job.attemptsMade,
              },
              name: job.name,
              op: "queue.process",
            },
            async (span) => {
              try {
                const result = await process(job, span, token);
                span.setStatus({ code: SPAN_STATUS_OK });
                parent.setStatus({ code: SPAN_STATUS_OK });
                return result;
              } catch (error: unknown) {
                if (error instanceof DelayedError) {
                  span.setStatus({ code: SPAN_STATUS_OK });
                  parent.setStatus({ code: SPAN_STATUS_OK });
                  return error;
                }
                const message =
                  error instanceof Error ? error.message : typeof error === "string" ? error : "queue process failed";
                const status = { code: SPAN_STATUS_ERROR, message } as const;
                span.setStatus(status);
                parent.setStatus(status);
                const failure = error instanceof Error ? error : new Error(message, { cause: error });
                scopes.set(failure, { isolation: getIsolationScope(), span });
                throw failure;
              }
            },
          ),
        );
        if (outcome instanceof DelayedError) throw outcome;
        return outcome;
      };
      return withIsolationScope(() =>
        job.data.sentryTrace || job.data.sentryBaggage
          ? continueTrace({ sentryTrace: job.data.sentryTrace, baggage: job.data.sentryBaggage }, callback)
          : callback(),
      );
    },
    { connection: bullmq, limiter: { max: 10, duration: 1000 }, autorun: !check, settings },
  )
    .on("completed", (job, result) => completed?.(job, result))
    .on("failed", (job, error) => {
      if (job && job.attemptsMade < (job.opts.attempts ?? attempts) && !(error instanceof UnrecoverableError)) return;
      const scope = scopes.get(error);
      if (scope) withIsolationScope(scope.isolation, () => withActiveSpan(scope.span, () => failed(job, error)));
      else failed(job, error);
    })
    .on("error", (error) => {
      if (started) {
        captureException(error, { level: "error", tags: { queue: name } });
        return;
      }
      breadcrumbs.push({
        category: "queue",
        data: { queue: name },
        level: "error",
        message: error.message,
        timestamp: Date.now() / 1000,
      });
      if (breadcrumbs.length > 20) breadcrumbs.shift();
      pending = error;
    });
  const deadline = setTimeout(() => {
    pending ??= new Error(`${name} worker not ready`);
    report();
  }, 120_000);
  const connected = queue.waitUntilReady().then((client) => {
    clearTimeout(deadline);
    started = true;
    return client;
  });
  return own({ check, queue, ready: Promise.all([connected, ready]) }, () => {
    clearTimeout(deadline);
    report();
    return queue.close().finally(report);
  });

  function report() {
    const error = pending;
    if (started || !error) return;
    withScope((scope) => {
      for (const breadcrumb of breadcrumbs) scope.addBreadcrumb(breadcrumb);
      captureException(error, { level: "error", tags: { queue: name } });
    });
    breadcrumbs.length = 0;
    pending = undefined;
  }
}

export function connect(redisUrl: string) {
  return new Redis(redisUrl, { maxRetriesPerRequest: null });
}
