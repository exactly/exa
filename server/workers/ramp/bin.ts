import { SecretManagerServiceClient } from "@google-cloud/secret-manager";

import { name } from "./job";
import worker from "./worker";
import supervise, { own } from "../../supervise";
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
  ]).then(([bullmq, manteca]) =>
    own(
      worker({ bullmq, manteca }),
      () => bullmq.quit(),
      () => secrets.close(),
    ),
  ),
);
