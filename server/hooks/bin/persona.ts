import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { drizzle } from "drizzle-orm/node-postgres";
import { Redis } from "ioredis";

import * as schema from "../../database/schema";
import supervise, { disabled, own } from "../../supervise";
import createPanda from "../../utils/panda";
import createPax from "../../utils/pax";
import createPersona from "../../utils/persona";
import createBridge from "../../utils/ramps/bridge";
import createManteca from "../../utils/ramps/manteca";
import createSardine from "../../utils/sardine";
import secret from "../../utils/secret";
import createAllow from "../../workers/allow/queue";
import persona from "../persona";

const secrets = new SecretManagerServiceClient();

supervise(
  "persona",
  Promise.all([
    Promise.all([secret("persona-bridge-api-key", secrets), secret("bridge-api-url", secrets)]).then(([key, url]) =>
      createBridge(key, url),
    ),
    secret("persona-postgres-url", secrets).then((url) => drizzle(url, { schema })),
    Promise.all([secret("persona-manteca-api-key", secrets), secret("manteca-api-url", secrets)]).then(([key, url]) =>
      createManteca(key, url),
    ),
    Promise.all([secret("persona-panda-api-key", secrets), secret("panda-api-url", secrets)]).then(([key, url]) =>
      createPanda({ key, url }),
    ),
    disabled().has("pax")
      ? undefined
      : Promise.all([
          secret("pax-associate-id-key", secrets),
          secret("persona-pax-api-key", secrets),
          secret("pax-api-url", secrets),
        ]).then(([associateKey, key, url]) => createPax({ associateKey, key, url })),
    Promise.all([secret("persona-persona-api-key", secrets), secret("persona-api-url", secrets)]).then(([key, url]) =>
      createPersona(key, url),
    ),
    secret("persona-persona-webhook-secret", secrets),
    secret("redis-url", secrets)
      .then((url) => new Redis(url))
      .then((redis) => [redis, createAllow(redis)] as const),
    Promise.all([secret("persona-sardine-api-key", secrets), secret("sardine-api-url", secrets)]).then(([key, url]) =>
      createSardine(key, url),
    ),
  ]).then(([bridge, database, manteca, panda, pax, provider, personaWebhookSecret, [redis, allow], sardine]) => {
    const hook = persona({
      allow,
      bridge,
      database,
      manteca,
      panda,
      pax,
      persona: provider,
      personaWebhookSecret,
      redis,
      sardine,
    });
    return own(
      { ...hook, ready: Promise.all([hook.ready, allow.ready()]) },
      () => database.$client.end(),
      () => allow.close().finally(() => redis.quit()),
      () => secrets.close(),
    );
  }),
);
