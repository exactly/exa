import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { drizzle } from "drizzle-orm/node-postgres";
import { Redis } from "ioredis";

import * as schema from "../../database/schema";
import supervise, { own } from "../../supervise";
import createAlchemy from "../../utils/alchemy";
import { publisher } from "../../utils/events";
import createOnesignal from "../../utils/onesignal";
import secret from "../../utils/secret";
import createPoke from "../../workers/poke/queue";
import activity from "../activity";

const secrets = new SecretManagerServiceClient();

supervise(
  "activity",
  Promise.all([
    secret("activity-alchemy-webhooks-key", secrets).then((key) => createAlchemy(key)),
    secret("activity-postgres-url", secrets).then((url) => publisher(drizzle(url, { schema }))),
    secret("activity-onesignal-api-keys", secrets).then((key) => createOnesignal(key)),
    secret("redis-url", secrets)
      .then((url) => new Redis(url))
      .then((redis) => [redis, createPoke(redis)] as const),
  ]).then(([alchemy, database, onesignal, [redis, poke]]) => {
    const hook = activity({ alchemy, database, onesignal, poke, redis });
    return own(
      { ...hook, ready: Promise.all([hook.ready, poke.ready()]) },
      () => database.$client.end(),
      () => poke.close().finally(() => redis.quit()),
      () => secrets.close(),
    );
  }),
);
