import { serveStatic } from "@hono/node-server/serve-static";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { csrf } from "hono/csrf";
import { secureHeaders } from "hono/secure-headers";
import { trimTrailingSlash } from "hono/trailing-slash";
import { describeRoute } from "hono-openapi";
import { createHash } from "node:crypto";
import { base } from "viem/chains";

import domain from "@exactly/common/domain";
import chain from "@exactly/common/generated/chain";
import links from "@exactly/common/links";
import { tenantScript } from "@exactly/common/tenants";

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
import androidFingerprints from "../utils/android/fingerprints";
import appOrigin, { origins, related } from "../utils/appOrigin";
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
import type createRamp from "../workers/ramp/queue";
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
  pay: ReturnType<typeof createRamp>;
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
    .use(
      cors({
        origin: [...origins, "http://localhost:8081"],
        credentials: true,
        exposeHeaders: ["User-Country", "X-Session-Id"],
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
    .route("/kyc", kyc({ auth, business, database, manteca, panda, persona, redis, segment }))
    .route("/passkey", passkey({ auth, database })) // eslint-disable-line @typescript-eslint/no-deprecated -- // TODO remove
    .route("/pax", paxRoute({ auth, database, pax }))
    .route("/ramp", ramp({ auth, bridge, database, manteca, persona, pay, redis, sardine, segment }))
    .route("/webhook", webhook({ betterAuth, database, org }))
    .on(["POST", "GET"], "/auth/*", describeRoute({ hide: true }), (c) => betterAuth.handler(c.req.raw));
  return { app, ready: Promise.resolve() };
}

const appID = "665NDX7LBZ.app.exactly";

export function web(routes: Hono) {
  const app = new Hono();
  app.use(trimTrailingSlash());
  app.route("/", routes);

  app.get("/.well-known/webauthn", (c) => c.json({ origins: [...origins.slice(1), ...related, appOrigin] }));
  app.get("/.well-known/apple-app-site-association", (c) =>
    c.json({
      applinks: {
        details: [
          {
            appIDs: [appID],
            components: [
              { "/": "*", "?": { ref: "?*" }, exclude: true },
              { "/": "/" },
              ...links.flatMap((link) => [{ "/": `/${link}` }, { "/": `/${link}/*` }]),
            ],
          },
        ],
      },
      webcredentials: { apps: [appID] },
    }),
  );
  app.get("/.well-known/assetlinks.json", (c) =>
    c.json([
      {
        relation: ["delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"],
        target: {
          namespace: "android_app",
          package_name: "app.exactly",
          sha256_cert_fingerprints: androidFingerprints,
        },
      },
    ]),
  );
  app.get("/.well-known/farcaster.json", (c) =>
    c.json({
      miniapp: {
        version: "1",
        homeUrl: appOrigin,
        canonicalDomain: domain,
        name: "Exa App",
        ogTitle: "Exa App",
        tagline: "What finance should be today",
        subtitle: "What finance should be today",
        description: "Get your Visa Signature Exa Credit Card and access to fixed interest loans",
        ogDescription: "Get your Visa Signature Exa Credit Card and access to fixed interest loans",
        buttonTitle: "Get your card",
        iconUrl: `${appOrigin}/assets/src/assets/icon.ee8db558f86485a670692d730dc29e85.png`,
        imageUrl: "https://assets.exactly.app/miniapp-image.webp",
        ogImageUrl: "https://assets.exactly.app/og-image.webp",
        heroImageUrl: "https://assets.exactly.app/og-image.webp",
        splashImageUrl: "https://assets.exactly.app/miniapp-splash.webp",
        splashBackgroundColor: "#FBFDFC",
        requiredChains: [`eip155:${chain.id}`],
        primaryCategory: "finance",
        tags: ["defi", "card", "yield", "credit", "earn"],
        noindex: chain.id !== base.id,
      },
      accountAssociation: {
        header: isoBase64URL.fromUTF8String(
          `{"fid":1331679,"type":"custody","key":"0x5041Ec4691686c5756249deC0A08A3F00605B1b5"}`,
        ),
        payload: isoBase64URL.fromUTF8String(`{"domain":"${domain}"}`),
        signature: {
          "base.exactly.app":
            "0lyEaPuI4Z8Nrc1Yq9rqdPbsimYLnOzMYwv8z8GjwgUCzm4bGx/C1KylzUafPqS9bmtL/iaj0eNU1+MFZUXRGRs=",
          "web.exactly.app":
            "MHg1NDJkZTQ0ZGNkOThlMTBmMGI4NWMwY2I4YjU0ODliNTBlYWViYWY2YzE1YTk3NGVkNzk4NTY4ZmE2NDhiY2M2MDhlNWQ4NzliYTQ5M2E3NjhiMmQzYmM0YWZkN2U0ODNkMjQ1MDkxM2RjZDdlNTIzZWRhMzRkN2VlYjc0NmQ3ZjFi",
          "sandbox.exactly.app":
            "MHhiMzMwY2QyN2Y4NDFkNjQ4NzZmNmI2OTMyYzY0YWExMjljNGQ5MWM4OTkyNjM0NzY4MzhhMzE5YmRhMzcxMmZjMjE2NzdiZjdlZTJkZDE5MDc5MmUzNzYwZjc1Yzg3NmVkMmQ5YmRhZTdhZjg5MzVmMTgyNDdlYzBkNzg3MzI4OTFj",
        }[domain],
      },
      baseBuilder: { allowedAddresses: ["0xCc6565b0222f59102291B94b0D4F8292038811C5"] },
    }),
  );

  app.route("/", frontend);
  app.notFound(async () => {
    const page = await frontend.request("/+not-found.html");
    return new Response(page.body, { status: 404, headers: page.headers });
  });
  return app;
}

export type ExaAPI = ReturnType<typeof api>["app"];
export type { Data as EventData, Kind as EventKind } from "../utils/events";
export type ErrorCode = Code<Endpoint<ExaAPI extends Hono<Env, infer S> ? S : never>>;

const frontend = new Hono();
const reportUri = `https://o1351734.ingest.us.sentry.io/api/4506186349674496/security/?sentry_key=ac8875331e4cecd67dd0a7519a36dfeb&sentry_environment=${
  { "web.exactly.app": "production" }[domain] ?? /^(.+)\.exactly\.app$/.exec(domain)?.[1] ?? domain
}`;
frontend.use(
  "/assets/*",
  secureHeaders({
    xFrameOptions: false,
    crossOriginResourcePolicy: "cross-origin",
  }),
);
frontend.use(
  secureHeaders({
    xFrameOptions: false,
    reportingEndpoints: [{ name: "sentry", url: reportUri }],
    contentSecurityPolicyReportOnly: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://onesignal.com"],
      scriptSrc: [
        "'self'",
        "'wasm-unsafe-eval'",
        ...[tenantScript, "globalThis.__EXPO_ROUTER_HYDRATE__=true;"].map(
          (script) => `'sha256-${createHash("sha256").update(script).digest("base64")}'`,
        ),
        "https://api.onesignal.com",
        "https://cdn.onesignal.com",
        "https://cdn.segment.com", // https://www.twilio.com/docs/segment/connections/sources/catalog/libraries/website/javascript/faq#does-segment-support-using-strict-content-security-policy-csp-on-the-page
        "https://www.googletagmanager.com", // https://developers.google.com/tag-platform/security/guides/csp#google_analytics
        // #region intercom https://www.intercom.com/help/en/articles/3894-using-intercom-with-content-security-policy
        "https://app.intercom.io",
        "https://widget.intercom.io",
        "https://js.intercomcdn.com",
        // #endregion
      ],
      connectSrc: [
        "'self'",
        "https://li.quest",
        "https://*.g.alchemy.com",
        "https://assets.smold.app",
        "https://assets.exactly.app",
        "https://api.onesignal.com",
        "https://cdn.onesignal.com",
        "https://*.ingest.us.sentry.io",
        "https://raw.githubusercontent.com",
        "https://reference-data-directory.vercel.app", // https://docs.chain.link/data-feeds/price-feeds/addresses
        "https://api.web3modal.org",
        "wss://relay.walletconnect.org",
        // #region segment https://www.twilio.com/docs/segment/connections/sources/catalog/libraries/website/javascript/faq#does-segment-support-using-strict-content-security-policy-csp-on-the-page
        "https://api.segment.io",
        "https://cdn.segment.com",
        // #endregion
        // #region google analytics https://developers.google.com/tag-platform/security/guides/csp#google_analytics
        "https://www.googletagmanager.com",
        "https://*.google-analytics.com",
        "https://www.google.com",
        // #endregion
        // #region intercom https://www.intercom.com/help/en/articles/3894-using-intercom-with-content-security-policy
        "https://via.intercom.io",
        "https://api.intercom.io",
        "https://api.au.intercom.io",
        "https://api.eu.intercom.io",
        "https://api-iam.intercom.io",
        "https://api-iam.eu.intercom.io",
        "https://api-iam.au.intercom.io",
        "https://api-ping.intercom.io",
        "https://*.intercom-messenger.com",
        "wss://*.intercom-messenger.com",
        "https://nexus-websocket-a.intercom.io",
        "wss://nexus-websocket-a.intercom.io",
        "https://nexus-websocket-b.intercom.io",
        "wss://nexus-websocket-b.intercom.io",
        "https://nexus-europe-websocket.intercom.io",
        "wss://nexus-europe-websocket.intercom.io",
        "https://nexus-australia-websocket.intercom.io",
        "wss://nexus-australia-websocket.intercom.io",
        "https://uploads.intercomcdn.com",
        "https://uploads.intercomcdn.eu",
        "https://uploads.au.intercomcdn.com",
        "https://uploads.eu.intercomcdn.com",
        "https://uploads.intercomusercontent.com",
        // #endregion
        ...(domain === "localhost" || domain.endsWith(".localhost")
          ? ["http://localhost:3000", "http://localhost:8969", "http://127.0.0.1:8545", "http://127.0.0.1:9944"]
          : []),
      ],
      childSrc: [
        "'self'",
        "https://verify.walletconnect.org",
        "https://inquiry.withpersona.com", // https://docs.withpersona.com/embedded-flow-security#embedding-the-persona-iframe
        // #region bridge
        "https://bridge.withpersona.com", // https://apidocs.bridge.xyz/platform/customers/customers/kyclinks#embedding-as-an-iframe
        "https://compliance.bridge.xyz", // https://apidocs.bridge.xyz/platform/customers/customers/tos
        "https://compliance.sandbox.bridge.xyz", // https://apidocs.bridge.xyz/platform/customers/customers/tos
        // #endregion
        // #region intercom https://www.intercom.com/help/en/articles/3894-using-intercom-with-content-security-policy
        "https://intercom-sheets.com",
        "https://www.intercom-reporting.com",
        "https://www.youtube.com",
        "https://player.vimeo.com",
        "https://fast.wistia.net",
        // #endregion
      ],
      fontSrc: [
        "'self'",
        // #region intercom https://www.intercom.com/help/en/articles/3894-using-intercom-with-content-security-policy
        "https://fonts.intercomcdn.com",
        "https://js.intercomcdn.com",
        // #endregion
      ],
      formAction: [
        "'self'",
        // #region intercom https://www.intercom.com/help/en/articles/3894-using-intercom-with-content-security-policy
        "https://intercom.help",
        "https://api-iam.intercom.io",
        "https://api-iam.eu.intercom.io",
        "https://api-iam.au.intercom.io",
        // #endregion
      ],
      mediaSrc: [
        "'self'",
        // #region intercom https://www.intercom.com/help/en/articles/3894-using-intercom-with-content-security-policy
        "https://js.intercomcdn.com",
        "https://downloads.intercomcdn.com",
        "https://downloads.intercomcdn.eu",
        "https://downloads.au.intercomcdn.com",
        // #endregion
      ],
      imgSrc: [
        "'self'",
        "blob:",
        "data:",
        "https://app.exact.ly",
        "https://assets.exactly.app",
        "https://static.debank.com",
        "https://storage.googleapis.com",
        "https://optimistic.etherscan.io",
        "https://raw.githubusercontent.com",
        "https://avatars.githubusercontent.com",
        "https://api.web3modal.org",
        "https://play-lh.googleusercontent.com", // https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Manifest/Reference/related_applications
        // #region lifi token logos https://li.quest/v1/tokens
        "https://ipfs.io",
        "https://assets.coingecko.com",
        "https://coin-images.coingecko.com",
        "https://s2.coinmarketcap.com",
        "https://financialmodelingprep.com",
        "https://lifinance.github.io",
        "https://strapi.jumper.exchange",
        "https://cdn.ondo.finance",
        // #endregion
        // #region google analytics https://developers.google.com/tag-platform/security/guides/csp#google_analytics
        "https://www.googletagmanager.com",
        "https://*.google-analytics.com",
        // #endregion
        // #region intercom https://www.intercom.com/help/en/articles/3894-using-intercom-with-content-security-policy
        "https://js.intercomcdn.com",
        "https://static.intercomassets.com",
        "https://downloads.intercomcdn.com",
        "https://downloads.intercomcdn.eu",
        "https://downloads.au.intercomcdn.com",
        "https://uploads.intercomusercontent.com",
        "https://gifs.intercomcdn.com",
        "https://video-messages.intercomcdn.com",
        "https://messenger-apps.intercom.io",
        "https://messenger-apps.eu.intercom.io",
        "https://messenger-apps.au.intercom.io",
        "https://*.intercom-attachments-1.com",
        "https://*.intercom-attachments.eu",
        "https://*.au.intercom-attachments.com",
        "https://*.intercom-attachments-2.com",
        "https://*.intercom-attachments-3.com",
        "https://*.intercom-attachments-4.com",
        "https://*.intercom-attachments-5.com",
        "https://*.intercom-attachments-6.com",
        "https://*.intercom-attachments-7.com",
        "https://*.intercom-attachments-8.com",
        "https://*.intercom-attachments-9.com",
        "https://static.intercomassets.eu",
        "https://static.au.intercomassets.com",
        // #endregion
      ],
      frameAncestors: [
        "'self'",
        "https://farcaster.xyz",
        "https://base.app",
        "https://base.org",
        "https://base.dev",
        "https://*.base.app",
        "https://*.base.org",
        "https://*.base.dev",
        "https://sura.gg",
        "https://*.sura.gg",
      ],
      scriptSrcAttr: ["'none'"],
      objectSrc: ["'none'"],
      baseUri: ["'none'"],
      reportTo: "sentry",
      reportUri,
    },
  }),
);
frontend.use(async (c, next) => {
  if (/^\/(?:_expo\/static|assets)\//.test(c.req.path)) {
    c.header("Cache-Control", "public, max-age=31536000, immutable");
    return next();
  }
  c.header("Cache-Control", "no-cache");
  await next();
  if (
    c.res.status !== 200 ||
    c.req.header("If-None-Match") !== undefined ||
    c.req.header("If-Modified-Since") !== c.res.headers.get("Last-Modified")
  ) {
    return;
  }
  await c.res.body?.cancel();
  c.res = new Response(null, { status: 304 });
});
frontend.use(
  serveStatic({
    root: "app",
    rewriteRequestPath: (path) => {
      const basePath = path.replace(/[?#].*/s, "");
      return basePath === "/" ||
        basePath.endsWith("/") ||
        (/\.[^./]+$/.test(basePath) && basePath.lastIndexOf(".") > basePath.lastIndexOf("/"))
        ? path
        : `${basePath}.html`;
    },
  }),
);
frontend.use(
  serveStatic({
    root: "app",
    rewriteRequestPath: (path) => {
      const basePath = path.replace(/[?#].*/s, "");
      return basePath === "/" ||
        basePath.endsWith("/") ||
        (/\.[^./]+$/.test(basePath) && basePath.lastIndexOf(".") > basePath.lastIndexOf("/"))
        ? path
        : `${basePath}/`;
    },
  }),
);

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
