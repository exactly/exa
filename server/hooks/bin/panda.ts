import { KeyManagementServiceClient } from "@google-cloud/kms";
import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { drizzle } from "drizzle-orm/node-postgres";
import { Redis } from "ioredis";

import * as schema from "../../database/schema";
import supervise, { own } from "../../supervise";
import createOnesignal from "../../utils/onesignal";
import createPanda from "../../utils/panda";
import postgres from "../../utils/postgres";
import createSardine from "../../utils/sardine";
import secret from "../../utils/secret";
import createSegment from "../../utils/segment";
import { signer } from "../../utils/wallet";
import createHook from "../../workers/hook/queue";
import createRefund from "../../workers/refund/queue";
import panda from "../panda";

const kms = new KeyManagementServiceClient();
const secrets = new SecretManagerServiceClient();

supervise(
  "panda",
  Promise.all([
    postgres("panda", secrets, { idleTimeoutMillis: 0, query_timeout: 2000 }).then((client) =>
      drizzle({ client, schema }),
    ), // cspell:ignore millis
    signer("issuer", kms),
    secret("panda-onesignal-api-keys", secrets).then(createOnesignal),
    Promise.all([
      secret("panda-panda-api-key", secrets),
      secret("panda-api-url", secrets),
      secret("panda-panda-base-api-key", secrets),
      secret("panda-base-api-url", secrets),
    ]).then(([key, url, baseKey, baseUrl]) => createPanda({ key, url }, { key: baseKey, url: baseUrl })),
    secret("panda-webhooks-key", secrets),
    secret("redis-url", secrets)
      .then((url) => new Redis(url))
      .then((redis) => [redis, createRefund(redis), createHook(redis)] as const),
    Promise.all([secret("panda-sardine-api-key", secrets), secret("sardine-api-url", secrets)]).then(([key, url]) =>
      createSardine(key, url),
    ),
    secret("panda-segment-write-key", secrets).then((key) => createSegment(key)),
    signer("settler", kms),
  ]).then(
    ([database, issuer, onesignal, provider, webhookKey, [redis, refund, webhook], sardine, segment, settler]) => {
      const hook = panda({
        database,
        issuer,
        onesignal,
        panda: provider,
        redis,
        refund,
        sardine,
        segment,
        settler,
        webhook,
        webhookKey,
      });
      return own(
        { ...hook, ready: Promise.all([hook.ready, refund.ready(), webhook.ready()]) },
        () => database.$client.end(),
        () => kms.close(),
        () => secrets.close(),
        () => segment.close(),
        () => Promise.all([refund.close(), webhook.close()]).finally(() => redis.quit()),
      );
    },
  ),
);
