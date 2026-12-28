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
  const legacy = createQueue<Job>("pay", attempts, redis);
  return {
    async close() {
      await Promise.all([instance.close(), legacy.close()]);
    },
    ready: () => instance.ready(),
    enqueue: (data: Omit<Job, "sentryBaggage" | "sentryTrace">, id: string, delay: number) =>
      instance.enqueue(data, id, {
        delay,
        ...(data.kind === "offramp" && { backoff: { type: "capped" } }),
      }),
    getJob: (id: string) =>
      Promise.all([instance.getJob(id), legacy.getJob(id)]).then(
        ([job, drained]) => (job ?? drained) as BullMQ.Job<Job> | undefined,
      ),
  };
}
