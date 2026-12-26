import { SecretManagerServiceClient } from "@google-cloud/secret-manager";

import { name } from "./job";
import worker from "./worker";
import supervise, { own } from "../../supervise";
import createOnesignal from "../../utils/onesignal";
import createManteca from "../../utils/ramps/manteca";
import secret from "../../utils/secret";
import { connect } from "../worker";

const secrets = new SecretManagerServiceClient();

supervise(
  name,
  Promise.all([
    secret("redis-url", secrets).then((url) => connect(url)),
    Promise.all([secret("pay-manteca-api-key", secrets), secret("manteca-api-url", secrets)]).then(([key, url]) =>
      createManteca(key, url),
    ),
    secret("pay-onesignal-api-key", secrets).then((key) => createOnesignal(key)),
  ]).then(([bullmq, manteca, onesignal]) =>
    own(
      worker({ bullmq, manteca, onesignal }),
      () => bullmq.quit(),
      () => secrets.close(),
    ),
  ),
);
