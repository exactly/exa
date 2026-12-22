import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { drizzle } from "drizzle-orm/node-postgres";
import { Hono } from "hono";
import { Redis } from "ioredis";
import { parseJson, pipe, record, safeParse, string } from "valibot";

import appId from "@exactly/common/onesignalAppId.web";

import api, { web } from ".";
import * as schema from "../database/schema";
import supervise, { disabled, own } from "../supervise";
import { drain, listen } from "../utils/events";
import createIntercom from "../utils/intercom";
import createOnesignal from "../utils/onesignal";
import createPanda from "../utils/panda";
import createPax from "../utils/pax";
import createPersona from "../utils/persona";
import postgres from "../utils/postgres";
import createBridge from "../utils/ramps/bridge";
import createManteca from "../utils/ramps/manteca";
import createSardine from "../utils/sardine";
import secret from "../utils/secret";
import createSegment from "../utils/segment";
import createWalletExtension from "../utils/walletExtension";
import createCredit from "../workers/credit/queue";
import createMaturity from "../workers/maturity/worker";
import createPay from "../workers/pay/queue";
import createSubscribe from "../workers/subscribe/queue";
import { connect } from "../workers/worker";

const secrets = new SecretManagerServiceClient();
const redisUrl = secret("redis-url", secrets);

supervise(
  "api",
  Promise.all([
    redisUrl.then((url) => {
      const redis = new Redis(url);
      return [redis, createCredit(redis), createPay(redis), createSubscribe(redis)] as const;
    }),
    secret("api-auth-secret", secrets),
    secret("api-events-redis-urls", secrets).then(listen),
    Promise.all([secret("api-bridge-api-key", secrets), secret("bridge-api-url", secrets)]).then(([key, url]) =>
      createBridge(key, url),
    ),
    Promise.resolve(!disabled().has("business")),
    postgres("api", secrets).then((client) => drizzle({ client, schema })),
    secret("api-intercom-identity-key", secrets).then((key) => createIntercom(key)),
    Promise.all([secret("api-manteca-api-key", secrets), secret("manteca-api-url", secrets)]).then(([key, url]) =>
      createManteca(key, url),
    ),
    disabled().has("maturity")
      ? undefined
      : Promise.all([
          redisUrl.then((url) => connect(url)),
          secret("api-onesignal-api-keys", secrets).then((keys) => {
            const apps = safeParse(pipe(string(), parseJson(), record(string(), string())), keys);
            const key = apps.success && apps.output[appId];
            if (!key) throw new Error("invalid onesignal api keys");
            return createOnesignal(key);
          }),
        ]).then(([bullmq, onesignal]) => ({ bullmq, onesignal })),
    Promise.all([secret("api-panda-api-key", secrets), secret("panda-api-url", secrets)]).then(([key, url]) =>
      createPanda({ key, url }),
    ),
    disabled().has("pax")
      ? undefined
      : Promise.all([
          secret("pax-associate-id-key", secrets),
          secret("api-pax-api-key", secrets),
          secret("pax-api-url", secrets),
        ]).then(([associateKey, key, url]) => createPax({ associateKey, key, url })),
    Promise.all([secret("api-persona-api-key", secrets), secret("persona-api-url", secrets)]).then(([key, url]) =>
      createPersona(key, url),
    ),
    Promise.all([secret("api-sardine-api-key", secrets), secret("sardine-api-url", secrets)]).then(([key, url]) =>
      createSardine(key, url),
    ),
    secret("api-segment-write-key", secrets).then((key) => createSegment(key)),
    secret("api-wallet-extension-secret", secrets).then((value) => createWalletExtension(value)),
  ]).then(
    ([
      [redis, credit, pay, subscribe],
      authSecret,
      events,
      bridge,
      business,
      database,
      intercom,
      manteca,
      maturity,
      panda,
      pax,
      persona,
      sardine,
      segment,
      walletExtension,
    ]) => {
      const { app, ready } = api({
        authSecret,
        bridge,
        business,
        credit,
        database,
        intercom,
        manteca,
        panda,
        pax,
        persona,
        pay,
        redis,
        sardine,
        segment,
        subscribe,
        walletExtension,
      });
      const worker = maturity && own(createMaturity({ ...maturity, database }), () => maturity.bullmq.quit());
      return own(
        {
          app: web(new Hono().route("/api", app)),
          drain,
          ready: Promise.all([ready, events.ready, credit.ready(), pay.ready(), subscribe.ready(), worker?.ready]),
        },
        () => events.close(),
        () =>
          new Promise((resolve, reject) => {
            const deadline = setTimeout(() => reject(new Error("maturity close timed out")), 5000);
            Promise.resolve(worker?.close())
              .then(resolve, reject)
              .finally(() => clearTimeout(deadline));
          }).finally(() => database.$client.end()),
        () => secrets.close(),
        () => segment.close(),
        () => Promise.all([credit.close(), pay.close(), subscribe.close()]).finally(() => redis.quit()),
      );
    },
  ),
);
