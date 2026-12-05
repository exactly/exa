import { attempts, name, type Job } from "./job";
import createQueue from "../queue";

import type * as BullMQ from "bullmq";
import type { Redis } from "ioredis";

export default function queue(redis: Redis) {
  const instance = createQueue<Job>(name, attempts, redis, {
    backoff: { type: "fixed", delay: 600_000 },
    removeOnComplete: { age: 8 * 24 * 60 * 60 },
    removeOnFail: { age: 8 * 24 * 60 * 60 },
    stackTraceLimit: 1,
  });
  return {
    close: () => instance.close(),
    ready: () => instance.ready(),
    enqueue: (data: Omit<Job, "sentryBaggage" | "sentryTrace">, id: string, delay: number) =>
      instance.enqueue(data, { jobId: id, delay }),
    getJob: (id: string) => instance.getJob(id) as Promise<BullMQ.Job<Job> | undefined>,
  };
}
