import { KeyManagementServiceClient } from "@google-cloud/kms";
import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { drizzle } from "drizzle-orm/node-postgres";

import { name } from "./job";
import worker from "./worker";
import * as schema from "../../database/schema";
import supervise, { own } from "../../supervise";
import createPersona from "../../utils/persona";
import postgres from "../../utils/postgres";
import createSardine from "../../utils/sardine";
import secret from "../../utils/secret";
import { signer } from "../../utils/wallet";
import { connect } from "../worker";

const kms = new KeyManagementServiceClient();
const secrets = new SecretManagerServiceClient();

supervise(
  name,
  Promise.all([
    secret("redis-url", secrets).then((url) => connect(url)),
    postgres("allow", secrets).then((client) => drizzle({ client, schema })),
    Promise.all([secret("allow-persona-api-key", secrets), secret("persona-api-url", secrets)]).then(([key, url]) =>
      createPersona(key, url),
    ),
    Promise.all([secret("allow-sardine-api-key", secrets), secret("sardine-api-url", secrets)]).then(([key, url]) =>
      createSardine(key, url),
    ),
    signer("allower", kms),
  ]).then(([bullmq, database, persona, sardine, allower]) =>
    own(
      worker({ allower, bullmq, database, persona, sardine }),
      () => bullmq.quit(),
      () => database.$client.end(),
      () => kms.close(),
      () => secrets.close(),
    ),
  ),
);
