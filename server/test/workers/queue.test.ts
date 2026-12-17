import { Redis } from "ioredis";
import { expect, it } from "vitest";

import queue from "../../workers/queue";

it("closes a queue before its connection is ready", async () => {
  const redis = new Redis({ port: 1, lazyConnect: true, maxRetriesPerRequest: null, retryStrategy: () => null });
  const instance = queue("startup", 1, redis);

  await instance.close();

  await expect(instance.ready()).rejects.toThrow("Connection is closed.");
});
