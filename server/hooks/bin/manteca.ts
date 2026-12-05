import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { drizzle } from "drizzle-orm/node-postgres";
import { Redis } from "ioredis";

import * as schema from "../../database/schema";
import supervise, { own } from "../../supervise";
import { publisher } from "../../utils/events";
import createOnesignal from "../../utils/onesignal";
import postgres from "../../utils/postgres";
import createManteca from "../../utils/ramps/manteca";
import createSardine from "../../utils/sardine";
import secret from "../../utils/secret";
import createSegment from "../../utils/segment";
import createPay from "../../workers/pay/queue";
import manteca from "../manteca";

const secrets = new SecretManagerServiceClient();

supervise(
  "manteca",
  Promise.all([
    postgres("manteca", secrets).then((client) => publisher(drizzle({ client, schema }))),
    Promise.all([secret("manteca-manteca-api-key", secrets), secret("manteca-api-url", secrets)]).then(([key, url]) =>
      createManteca(key, url),
    ),
    secret("manteca-webhooks-key", secrets),
    secret("manteca-onesignal-api-keys", secrets).then((key) => createOnesignal(key)),
    secret("redis-url", secrets)
      .then((url) => new Redis(url))
      .then((redis) => [redis, createPay(redis)] as const),
    Promise.all([secret("manteca-sardine-api-key", secrets), secret("sardine-api-url", secrets)]).then(([key, url]) =>
      createSardine(key, url),
    ),
    secret("manteca-segment-write-key", secrets).then((key) => createSegment(key)),
  ]).then(([database, provider, mantecaWebhookKey, onesignal, [redis, pay], sardine, segment]) =>
    own(
      manteca({ database, manteca: provider, mantecaWebhookKey, onesignal, pay, sardine, segment }),
      () => database.$client.end(),
      async () => (redis.status === "ready" ? pay.close().finally(() => redis.quit()) : redis.disconnect()),
      () => secrets.close(),
      () => segment.close(),
    ),
  ),
);
