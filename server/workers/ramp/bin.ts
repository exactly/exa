import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { drizzle } from "drizzle-orm/node-postgres";

import { name } from "./job";
import worker from "./worker";
import * as schema from "../../database/schema";
import supervise, { own } from "../../supervise";
import createOnesignal from "../../utils/onesignal";
import postgres from "../../utils/postgres";
import createManteca from "../../utils/ramps/manteca";
import secret from "../../utils/secret";
import { connect } from "../worker";

const secrets = new SecretManagerServiceClient();

supervise(
  name,
  Promise.all([
    secret("redis-url", secrets).then((url) => connect(url)),
    Promise.all([secret("ramp-manteca-api-key", secrets), secret("manteca-api-url", secrets)]).then(([key, url]) =>
      createManteca(key, url),
    ),
    postgres("ramp", secrets).then((client) => drizzle({ client, schema })),
    secret("ramp-onesignal-api-key", secrets).then((key) => createOnesignal(key)),
  ]).then(([bullmq, manteca, database, onesignal]) =>
    own(
      worker({ bullmq, database, manteca, onesignal }),
      () => bullmq.quit(),
      () => database.$client.end(),
      () => secrets.close(),
    ),
  ),
);
