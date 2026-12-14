import { Hono } from "hono";
import { cors } from "hono/cors";
import { csrf } from "hono/csrf";
import { describeRoute } from "hono-openapi";

import activity from "./activity";
import authentication from "./auth/authentication";
import registration from "./auth/registration";
import card from "./card";
import events from "./events";
import kyc from "./kyc";
import passkey from "./passkey";
import paxRoute from "./pax";
import ramp from "./ramp";
import webhook from "./webhook";
import createAuth from "../middleware/auth";
import createOrg from "../middleware/org";
import { origins } from "../utils/appOrigin";
import createBetterAuth from "../utils/auth";
import createCredential from "../utils/createCredential";

import type * as schema from "../database/schema";
import type createIntercom from "../utils/intercom";
import type createPanda from "../utils/panda";
import type createPax from "../utils/pax";
import type createPersona from "../utils/persona";
import type createBridge from "../utils/ramps/bridge";
import type createManteca from "../utils/ramps/manteca";
import type createSardine from "../utils/sardine";
import type createSegment from "../utils/segment";
import type createWalletExtension from "../utils/walletExtension";
import type createCredit from "../workers/credit/queue";
import type createPay from "../workers/pay/queue";
import type createSubscribe from "../workers/subscribe/queue";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Env, Schema } from "hono";
import type { SuccessStatusCode } from "hono/utils/http-status";
import type { Redis } from "ioredis";

export default function api({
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
}: {
  authSecret: string;
  bridge: ReturnType<typeof createBridge>;
  business: boolean;
  credit: ReturnType<typeof createCredit>;
  database: NodePgDatabase<typeof schema>;
  intercom: ReturnType<typeof createIntercom>;
  manteca: ReturnType<typeof createManteca>;
  panda: ReturnType<typeof createPanda>;
  pax?: ReturnType<typeof createPax>;
  pay: ReturnType<typeof createPay>;
  persona: ReturnType<typeof createPersona>;
  redis: Redis;
  sardine: ReturnType<typeof createSardine>;
  segment: ReturnType<typeof createSegment>;
  subscribe: ReturnType<typeof createSubscribe>;
  walletExtension: ReturnType<typeof createWalletExtension>;
}) {
  const betterAuth = createBetterAuth(database, authSecret);
  const auth = createAuth(authSecret);
  const org = createOrg(betterAuth);
  const credential = createCredential({ authSecret, database, redis, sardine, segment, subscribe });
  const app = new Hono()
    .use(async (c, next) => {
      const received = Date.now();
      await next();
      c.header("Server-Time", `${received} ${Date.now()}`);
    })
    .use(
      cors({
        origin: [...origins, "http://localhost:8081"],
        credentials: true,
        exposeHeaders: ["Server-Time", "User-Country", "X-Session-Id"],
      }),
    )
    .use((c, next) => {
      if (c.req.method.toUpperCase() === "OPTIONS") return next();
      if (!c.req.header("origin") && !c.req.header("sec-fetch-site")) return next();
      return csrf({ origin: [...origins, "http://localhost:8081"] })(c, next);
    })
    .route(
      "/auth/registration",
      registration({ business, createCredential: credential, intercom, redis, walletExtension }),
    )
    .route(
      "/auth/authentication",
      authentication({
        authSecret,
        business,
        createCredential: credential,
        database,
        intercom,
        redis,
        sardine,
        segment,
        walletExtension,
      }),
    )
    .route("/activity", activity({ auth, database }))
    .route("/events", events({ auth, database }))
    .route("/card", card({ auth, credit, database, panda, pax, persona, redis, sardine, segment, walletExtension }))
    .route("/kyc", kyc({ auth, business, database, panda, persona, redis }))
    .route("/passkey", passkey({ auth, database })) // eslint-disable-line @typescript-eslint/no-deprecated -- // TODO remove
    .route("/pax", paxRoute({ auth, database, pax }))
    .route("/ramp", ramp({ auth, bridge, database, manteca, persona, pay, redis, sardine }))
    .route("/webhook", webhook({ betterAuth, database, org }))
    .on(["POST", "GET"], "/auth/*", describeRoute({ hide: true }), (c) => betterAuth.handler(c.req.raw));
  return { app, ready: Promise.resolve() };
}

export type ExaAPI = ReturnType<typeof api>["app"];
export type { Kind as EventKind } from "../utils/events";
export type ErrorCode = Code<Endpoint<ExaAPI extends Hono<Env, infer S> ? S : never>>;

type Endpoint<S> =
  S extends Record<infer Path, Schema>
    ? Path extends string
      ? string extends Path
        ? never
        : S[Path][keyof S[Path]]
      : never
    : never;
type Code<E> = E extends { output: infer Output; status: infer Status }
  ? Status extends SuccessStatusCode
    ? never
    : OutputCode<Output>
  : never;
type OutputCode<Output> = Output extends unknown
  ? "code" extends keyof Output
    ? Extract<Output["code" & keyof Output], string>
    : never
  : never;
