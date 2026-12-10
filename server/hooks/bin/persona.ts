import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { drizzle } from "drizzle-orm/node-postgres";
import { Redis } from "ioredis";

import * as schema from "../../database/schema";
import supervise, { disabled, own } from "../../supervise";
import { publisher } from "../../utils/events";
import createPanda from "../../utils/panda";
import createPax from "../../utils/pax";
import createPersona from "../../utils/persona";
import postgres from "../../utils/postgres";
import createSardine from "../../utils/sardine";
import secret from "../../utils/secret";
import createAllow from "../../workers/allow/queue";
import persona from "../persona";

const secrets = new SecretManagerServiceClient();

supervise(
  "persona",
  Promise.all([
    postgres("persona", secrets).then((client) => drizzle({ client, schema })),
    Promise.all([
      secret("persona-panda-api-key", secrets),
      secret("panda-api-url", secrets),
      secret("persona-panda-base-api-key", secrets),
      secret("panda-base-api-url", secrets),
    ]).then(([key, url, baseKey, baseUrl]) => createPanda({ key, url }, { key: baseKey, url: baseUrl })),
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
      .then((url) => publisher(new Redis(url)))
      .then((redis) => [redis, createAllow(redis)] as const),
    Promise.all([secret("persona-sardine-api-key", secrets), secret("sardine-api-url", secrets)]).then(([key, url]) =>
      createSardine(key, url),
    ),
  ]).then(([database, panda, pax, provider, personaWebhookSecret, [redis, allow], sardine]) => {
    const hook = persona({ allow, database, panda, pax, persona: provider, personaWebhookSecret, sardine });
    return own(
      { ...hook, ready: Promise.all([hook.ready, allow.ready()]) },
      () => database.$client.end(),
      () => allow.close().finally(() => redis.quit()),
      () => secrets.close(),
    );
  }),
);
