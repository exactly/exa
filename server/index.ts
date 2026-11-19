import { Hono } from "hono";
import { env } from "node:process";
import { array, nonEmpty, optional, parse, picklist, pipe, string, transform } from "valibot";

import chain from "@exactly/common/generated/chain";

import createApi, { web } from "./api";
import database from "./database";
import createActivityHook from "./hooks/activity";
import createBlockHook from "./hooks/block";
import createBridgeHook from "./hooks/bridge";
import createMantecaHook from "./hooks/manteca";
import createPandaHook from "./hooks/panda";
import createPersonaHook from "./hooks/persona";
import supervise, { own } from "./supervise";
import createAlchemy from "./utils/alchemy";
import { drain, listen } from "./utils/events";
import createIntercom from "./utils/intercom";
import createOnesignal from "./utils/onesignal";
import createPanda from "./utils/panda";
import createPax from "./utils/pax";
import createPersona from "./utils/persona";
import createBridge from "./utils/ramps/bridge";
import createManteca from "./utils/ramps/manteca";
import redis, { bullmq, close as closeRedis } from "./utils/redis";
import createSardine from "./utils/sardine";
import createSegment from "./utils/segment";
import { legacy } from "./utils/wallet";
import createWalletExtension from "./utils/walletExtension";
import createAllow from "./workers/allow/queue";
import createCredit from "./workers/credit/queue";
import createHook from "./workers/hook/queue";
import createHookWorker from "./workers/hook/worker";
import createMaturity from "./workers/maturity/worker";
import createPoke from "./workers/poke/queue";
import createRamp from "./workers/ramp/queue";
import createRampWorker from "./workers/ramp/worker";
import createRefund from "./workers/refund/queue";
import createSubscribe from "./workers/subscribe/queue";

const alchemy = createAlchemy(parse(pipe(string("alchemy"), nonEmpty("alchemy")), env.ALCHEMY_WEBHOOKS_KEY));
const bridge = createBridge(
  parse(pipe(string("bridge key"), nonEmpty("bridge key")), env.BRIDGE_API_KEY),
  parse(pipe(string("bridge url"), nonEmpty("bridge url")), env.BRIDGE_API_URL),
);
const issuer = legacy("issuer"); // eslint-disable-line @typescript-eslint/no-deprecated -- legacy monolith
const keeper = legacy("keeper"); // eslint-disable-line @typescript-eslint/no-deprecated -- legacy monolith
const manteca = createManteca(
  parse(pipe(string("manteca key"), nonEmpty("manteca key")), env.MANTECA_API_KEY),
  parse(pipe(string("manteca url"), nonEmpty("manteca url")), env.MANTECA_API_URL),
);
const onesignal = createOnesignal(parse(pipe(string("onesignal"), nonEmpty("onesignal")), env.ONESIGNAL_API_KEYS));
const panda = createPanda(
  {
    key: parse(pipe(string("panda key"), nonEmpty("panda key")), env.PANDA_API_KEY),
    url: parse(pipe(string("panda url"), nonEmpty("panda url")), env.PANDA_API_URL),
  },
  env.PANDA_BASE_API_KEY
    ? {
        key: env.PANDA_BASE_API_KEY,
        url: parse(pipe(string("panda base url"), nonEmpty("panda base url")), env.PANDA_BASE_API_URL),
      }
    : undefined,
);
const persona = createPersona(
  parse(pipe(string("persona key"), nonEmpty("persona key")), env.PERSONA_API_KEY),
  parse(pipe(string("persona url"), nonEmpty("persona url")), env.PERSONA_URL),
);
const allow = createAllow(redis);
const credit = createCredit(redis);
const poke = createPoke(redis);
const pay = createRamp(redis);
const refund = createRefund(redis);
const webhook = createHook(redis);
const sardine = createSardine(
  parse(pipe(string("sardine key"), nonEmpty("sardine key")), env.SARDINE_API_KEY),
  parse(pipe(string("sardine url"), nonEmpty("sardine url")), env.SARDINE_API_URL),
);
const segment = createSegment(parse(pipe(string("segment"), nonEmpty("segment")), env.SEGMENT_WRITE_KEY));
const subscribe = createSubscribe(redis);
const source = chain.testnet ? "indexer" : "alchemy";
const hooks = {
  activity: () => createActivityHook({ alchemy, database, onesignal, poke, redis, sardine }),
  block: () =>
    createBlockHook({
      alchemy,
      database,
      executor: keeper,
      manteca,
      onesignal,
      persona,
      checks: pay,
      redis,
      segment,
      source,
      views: database,
    }),
  bridge: () =>
    createBridgeHook({
      bridge,
      bridgeWebhookKey: env.BRIDGE_WEBHOOK_PUBLIC_KEY,
      database,
      onesignal,
      persona,
      redis,
      sardine,
      segment,
    }),
  manteca: () =>
    createMantecaHook({
      database,
      manteca,
      mantecaWebhookKey: parse(pipe(string("manteca webhook"), nonEmpty("manteca webhook")), env.MANTECA_WEBHOOKS_KEY),
      onesignal,
      pay,
      redis,
      sardine,
      segment,
    }),
  panda: () =>
    createPandaHook({
      database,
      issuer,
      onesignal,
      panda,
      redis,
      refund,
      sardine,
      segment,
      settler: keeper,
      webhook,
      webhookKey: parse(pipe(string("panda webhooks"), nonEmpty("panda webhooks")), env.PANDA_WEBHOOKS_KEY),
    }),
  persona: () =>
    createPersonaHook({
      allow,
      credit,
      database,
      panda,
      pax,
      persona,
      personaWebhookSecret: parse(pipe(string("persona hook"), nonEmpty("persona hook")), env.PERSONA_WEBHOOK_SECRET),
      redis,
      sardine,
      segment,
    }),
};
const workers = {
  hook: () => createHookWorker({ bullmq, database, panda }),
  maturity: () => createMaturity({ bullmq, database, onesignal }),
  ramp: () => createRampWorker({ bullmq, database, manteca, onesignal }),
};
const disabled = new Set<string>(
  parse(
    pipe(
      optional(string(), ""),
      transform((value) => value.split(",").filter(Boolean)),
      array(
        picklist([...Object.keys(hooks), ...Object.keys(workers), "api", "business", "pax", "web"], "unknown module"),
      ),
    ),
    env.DISABLED_MODULES,
  ),
);
const pax = disabled.has("pax")
  ? undefined
  : createPax({
      associateKey: parse(pipe(string("pax associate"), nonEmpty("pax associate")), env.PAX_ASSOCIATE_ID_KEY),
      key: parse(pipe(string("pax key"), nonEmpty("pax key")), env.PAX_API_KEY),
      url: parse(pipe(string("pax url"), nonEmpty("pax url")), env.PAX_API_URL),
    });
const api = disabled.has("api")
  ? undefined
  : createApi({
      authSecret: parse(pipe(string("auth"), nonEmpty("auth")), env.AUTH_SECRET),
      bridge,
      business: !disabled.has("business"),
      credit,
      database,
      intercom: createIntercom(parse(pipe(string("intercom"), nonEmpty("intercom")), env.INTERCOM_IDENTITY_KEY)),
      manteca,
      panda,
      pax,
      persona,
      pay,
      redis,
      sardine,
      segment,
      subscribe,
      walletExtension: createWalletExtension(
        parse(pipe(string("wallet"), nonEmpty("wallet")), env.WALLET_EXTENSION_SECRET),
      ),
      views: database,
    });
const enabledHooks = Object.entries(hooks)
  .filter(([name]) => !disabled.has(name))
  .map(([name, create]) => [name, create()] as const);
const enabledWorkers = Object.entries(workers)
  .filter(([name]) => !disabled.has(name))
  .map(([, create]) => create());

const events = disabled.has("api")
  ? undefined
  : listen(parse(pipe(string("events"), nonEmpty("events")), env.EVENTS_REDIS_URLS));
const routes = new Hono();
if (api) routes.route("/api", api.app);
for (const [name, hook] of enabledHooks) routes.route(`/hooks/${name}`, hook.app);
const app = disabled.has("web") ? routes : web(routes);

export default app;

export const close = supervise(
  "server",
  Promise.resolve(
    own(
      own(
        {
          app,
          drain,
          ready: Promise.all([
            api?.ready,
            events?.ready,
            allow.ready(),
            credit.ready(),
            poke.ready(),
            pay.ready(),
            refund.ready(),
            subscribe.ready(),
            webhook.ready(),
            ...enabledHooks.map(([, { ready }]) => ready),
            ...enabledWorkers.map(({ ready }) => ready),
          ]),
        },
        () => allow.close(),
        ...(events ? [() => events.close()] : []),
        () => credit.close(),
        ...enabledHooks.flatMap(([, hook]) => ("close" in hook ? [hook.close] : [])),
        ...enabledWorkers.map((worker) => () => worker.close()),
        () => poke.close(),
        () => pay.close(),
        () => refund.close(),
        () => segment.close(),
        () => subscribe.close(),
        () => webhook.close(),
      ),
      () => database.$client.end(),
      closeRedis,
    ),
  ),
);
