import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { drizzle } from "drizzle-orm/node-postgres";
import { Redis } from "ioredis";

import * as schema from "../../database/schema";
import supervise, { own } from "../../supervise";
import createOnesignal from "../../utils/onesignal";
import createManteca from "../../utils/ramps/manteca";
import createSardine from "../../utils/sardine";
import secret from "../../utils/secret";
import createSegment from "../../utils/segment";
import createConvert from "../../workers/convert/queue";
import createPay from "../../workers/pay/queue";
import manteca from "../manteca";

const secrets = new SecretManagerServiceClient();

supervise(
  "manteca",
  Promise.all([
    secret("manteca-postgres-url", secrets).then((url) => drizzle(url, { schema })),
    Promise.all([secret("manteca-manteca-api-key", secrets), secret("manteca-api-url", secrets)]).then(([key, url]) =>
      createManteca(key, url),
    ),
    secret("manteca-webhooks-key", secrets),
    secret("manteca-onesignal-api-key", secrets).then((key) => createOnesignal(key)),
    secret("redis-url", secrets)
      .then((url) => new Redis(url))
      .then((redis) => [redis, createPay(redis), createConvert(redis)] as const),
    Promise.all([secret("manteca-sardine-api-key", secrets), secret("sardine-api-url", secrets)]).then(([key, url]) =>
      createSardine(key, url),
    ),
    secret("manteca-segment-write-key", secrets).then((key) => createSegment(key)),
  ]).then(([database, provider, mantecaWebhookKey, onesignal, [redis, pay, convert], sardine, segment]) =>
    own(
      manteca({ convert, database, manteca: provider, mantecaWebhookKey, onesignal, pay, redis, sardine, segment }),
      () => database.$client.end(),
      async () =>
        redis.status === "ready"
          ? Promise.all([pay.close(), convert.close()]).finally(() => redis.quit())
          : redis.disconnect(),
      () => secrets.close(),
      () => segment.close(),
    ),
  ),
);
