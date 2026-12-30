import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { drizzle } from "drizzle-orm/node-postgres";
import { Redis } from "ioredis";

import * as schema from "../../database/schema";
import supervise, { disabled, own } from "../../supervise";
import createPanda from "../../utils/panda";
import createPax from "../../utils/pax";
import createPersona from "../../utils/persona";
import postgres from "../../utils/postgres";
import createManteca from "../../utils/ramps/manteca";
import createSardine from "../../utils/sardine";
import secret from "../../utils/secret";
import createSegment from "../../utils/segment";
import createAllow from "../../workers/allow/queue";
import createCredit from "../../workers/credit/queue";
import persona from "../persona";

const secrets = new SecretManagerServiceClient();

supervise(
  "persona",
  Promise.all([
    postgres("persona", secrets).then((client) => drizzle({ client, schema })),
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
      .then((redis) => [redis, createAllow(redis), createCredit(redis)] as const),
    Promise.all([secret("persona-sardine-api-key", secrets), secret("sardine-api-url", secrets)]).then(([key, url]) =>
      createSardine(key, url),
    ),
    secret("persona-segment-write-key", secrets).then((key) => createSegment(key)),
  ]).then(
    ([database, manteca, panda, pax, provider, personaWebhookSecret, [redis, allow, credit], sardine, segment]) => {
      const hook = persona({
        allow,
        credit,
        database,
        manteca,
        panda,
        pax,
        persona: provider,
        personaWebhookSecret,
        redis,
        sardine,
        segment,
      });
      return own(
        { ...hook, ready: Promise.all([hook.ready, allow.ready(), credit.ready()]) },
        () => database.$client.end(),
        () => Promise.allSettled([allow.close(), credit.close()]).finally(() => redis.quit()),
        () => secrets.close(),
        () => segment.close(),
      );
    },
  ),
);
