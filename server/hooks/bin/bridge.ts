import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { drizzle } from "drizzle-orm/node-postgres";
import { Redis } from "ioredis";

import * as schema from "../../database/schema";
import supervise, { own } from "../../supervise";
import { publisher } from "../../utils/events";
import createOnesignal from "../../utils/onesignal";
import createPersona from "../../utils/persona";
import postgres from "../../utils/postgres";
import createBridge from "../../utils/ramps/bridge";
import createSardine from "../../utils/sardine";
import secret from "../../utils/secret";
import createSegment from "../../utils/segment";
import bridge from "../bridge";

const secrets = new SecretManagerServiceClient();

supervise(
  "bridge",
  Promise.all([
    Promise.all([secret("bridge-bridge-api-key", secrets), secret("bridge-api-url", secrets)]).then(([key, url]) =>
      createBridge(key, url),
    ),
    postgres("bridge", secrets).then((client) => drizzle({ client, schema })),
    secret("bridge-onesignal-api-keys", secrets).then(createOnesignal),
    Promise.all([secret("bridge-persona-api-key", secrets), secret("persona-api-url", secrets)]).then(([key, url]) =>
      createPersona(key, url),
    ),
    Promise.all([secret("bridge-sardine-api-key", secrets), secret("sardine-api-url", secrets)]).then(([key, url]) =>
      createSardine(key, url),
    ),
    secret("redis-url", secrets).then((url) => publisher(new Redis(url))),
    secret("bridge-segment-write-key", secrets).then((key) => createSegment(key)),
    secret("bridge-webhook-public-key", secrets),
  ]).then(([provider, database, onesignal, persona, sardine, redis, segment, bridgeWebhookKey]) =>
    own(
      bridge({ bridge: provider, bridgeWebhookKey, database, onesignal, persona, sardine, segment }),
      () => database.$client.end(),
      () => redis.quit(),
      () => secrets.close(),
      () => segment.close(),
    ),
  ),
);
