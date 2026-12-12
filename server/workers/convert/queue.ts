import { attempts, name, retryDelay, type Job } from "./job";
import createQueue from "../queue";

import type { Redis } from "ioredis";

export default function queue(redis: Redis) {
  const instance = createQueue<Job>(name, attempts, redis, {
    backoff: { type: "fixed", delay: retryDelay },
    removeOnFail: { age: 8 * 24 * 60 * 60 },
    stackTraceLimit: 1,
  });
  return {
    close: () => instance.close(),
    ready: () => instance.ready(),
    enqueue: (data: Omit<Job, "sentryBaggage" | "sentryTrace">) =>
      instance.enqueue(data, `${data.kind}-${data.id}`, { delay: retryDelay }),
  };
}
