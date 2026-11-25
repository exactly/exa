import { serveStatic } from "@hono/node-server/serve-static";
import { setExtra } from "@sentry/node";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { Hono } from "hono";
import { secureHeaders } from "hono/secure-headers";
import { trimTrailingSlash } from "hono/trailing-slash";
import { createHash } from "node:crypto";
import { env } from "node:process";
import { array, nonEmpty, optional, parse, picklist, pipe, string, transform } from "valibot";
import { base } from "viem/chains";

import domain from "@exactly/common/domain";
import chain, { lifiURL } from "@exactly/common/generated/chain";
import { tenantScript } from "@exactly/common/tenants";

import createApi from "./api";
import database from "./database";
import createActivityHook from "./hooks/activity";
import createBlockHook from "./hooks/block";
import createBridgeHook from "./hooks/bridge";
import createMantecaHook from "./hooks/manteca";
import createPandaHook from "./hooks/panda";
import createPersonaHook from "./hooks/persona";
import supervise, { own } from "./supervise";
import createAlchemy from "./utils/alchemy";
import androidFingerprints from "./utils/android/fingerprints";
import appOrigin, { origins, related } from "./utils/appOrigin";
import { close as drain, listen, publisher } from "./utils/events";
import createIntercom from "./utils/intercom";
import createMaturity from "./utils/maturity";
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
import createPay from "./workers/pay/queue";
import createPayWorker from "./workers/pay/worker";
import createPoke from "./workers/poke/queue";
import createRefund from "./workers/refund/queue";
import createSubscribe from "./workers/subscribe/queue";

const alchemy = createAlchemy(parse(pipe(string("alchemy"), nonEmpty("alchemy")), env.ALCHEMY_WEBHOOKS_KEY));
const bridge = createBridge(
  parse(pipe(string("bridge key"), nonEmpty("bridge key")), env.BRIDGE_API_KEY),
  parse(pipe(string("bridge url"), nonEmpty("bridge url")), env.BRIDGE_API_URL),
);
const intercom = createIntercom(parse(pipe(string("intercom"), nonEmpty("intercom")), env.INTERCOM_IDENTITY_KEY));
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
const pay = createPay(redis);
const refund = createRefund(redis);
const webhook = createHook(redis);
const sardine = createSardine(
  parse(pipe(string("sardine key"), nonEmpty("sardine key")), env.SARDINE_API_KEY),
  parse(pipe(string("sardine url"), nonEmpty("sardine url")), env.SARDINE_API_URL),
);
const segment = createSegment(parse(pipe(string("segment"), nonEmpty("segment")), env.SEGMENT_WRITE_KEY));
const subscribe = createSubscribe(redis);
publisher(database);
const events = listen(database.$client);
const walletExtension = createWalletExtension(
  parse(pipe(string("wallet"), nonEmpty("wallet")), env.WALLET_EXTENSION_SECRET),
);
const source = chain.testnet ? "indexer" : "alchemy";
const hooks = {
  activity: () => createActivityHook({ alchemy, database, onesignal, poke, redis, sardine, views: database }),
  block: () =>
    createBlockHook({
      alchemy,
      blockKey: env.ALCHEMY_BLOCK_KEY,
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
      views: database,
      webhook,
      webhookKey: parse(pipe(string("panda webhooks"), nonEmpty("panda webhooks")), env.PANDA_WEBHOOKS_KEY),
    }),
  persona: () =>
    createPersonaHook({
      allow,
      database,
      panda,
      pax,
      persona,
      personaWebhookSecret: parse(pipe(string("persona hook"), nonEmpty("persona hook")), env.PERSONA_WEBHOOK_SECRET),
      sardine,
    }),
};
const workers = {
  hook: () => createHookWorker({ bullmq, database, panda }),
  maturity: () => createMaturity(onesignal),
  pay: () => createPayWorker({ bullmq, manteca }),
};
const disabled = new Set<string>(
  parse(
    pipe(
      optional(string(), ""),
      transform((value) => value.split(",").filter(Boolean)),
      array(picklist([...Object.keys(hooks), ...Object.keys(workers), "business", "pax"], "unknown module")),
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
const api = createApi({
  authSecret: parse(pipe(string("auth"), nonEmpty("auth")), env.AUTH_SECRET),
  bridge,
  business: !disabled.has("business"),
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
  views: database,
  walletExtension,
});
const enabledHooks = Object.entries(hooks)
  .filter(([name]) => !disabled.has(name))
  .map(([name, create]) => [name, create()] as const);
const enabledWorkers = Object.entries(workers)
  .filter(([name]) => !disabled.has(name))
  .map(([, create]) => create());

const app = new Hono();
app.use(trimTrailingSlash());
app.route("/api", api.app);
for (const [name, hook] of enabledHooks) app.route(`/hooks/${name}`, hook.app);

app.get("/.well-known/webauthn", (c) => c.json({ origins: [...origins.slice(1), ...related, appOrigin] }));
app.get("/.well-known/apple-app-site-association", (c) =>
  c.json({ webcredentials: { apps: ["665NDX7LBZ.app.exactly"] } }),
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
      description: "A Card. A Wallet. A DeFi Protocol. All of it together.",
      ogDescription: "A Card. A Wallet. A DeFi Protocol. All of it together.",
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
        "base.exactly.app": "0lyEaPuI4Z8Nrc1Yq9rqdPbsimYLnOzMYwv8z8GjwgUCzm4bGx/C1KylzUafPqS9bmtL/iaj0eNU1+MFZUXRGRs=",
        "web.exactly.app":
          "MHg1NDJkZTQ0ZGNkOThlMTBmMGI4NWMwY2I4YjU0ODliNTBlYWViYWY2YzE1YTk3NGVkNzk4NTY4ZmE2NDhiY2M2MDhlNWQ4NzliYTQ5M2E3NjhiMmQzYmM0YWZkN2U0ODNkMjQ1MDkxM2RjZDdlNTIzZWRhMzRkN2VlYjc0NmQ3ZjFi",
        "sandbox.exactly.app":
          "MHhiMzMwY2QyN2Y4NDFkNjQ4NzZmNmI2OTMyYzY0YWExMjljNGQ5MWM4OTkyNjM0NzY4MzhhMzE5YmRhMzcxMmZjMjE2NzdiZjdlZTJkZDE5MDc5MmUzNzYwZjc1Yzg3NmVkMmQ5YmRhZTdhZjg5MzVmMTgyNDdlYzBkNzg3MzI4OTFj",
      }[domain],
    },
    baseBuilder: { allowedAddresses: ["0xCc6565b0222f59102291B94b0D4F8292038811C5"] },
  }),
);

const frontend = new Hono();
frontend.use((_, next) => {
  setExtra("exa.ignore", true);
  return next();
});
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
        ...(lifiURL.startsWith("https://") ? [new URL(lifiURL).origin] : []),
        "https://*.g.alchemy.com",
        "https://assets.smold.app",
        "https://assets.exactly.app",
        "https://api.onesignal.com",
        "https://cdn.onesignal.com",
        "https://*.ingest.us.sentry.io",
        "https://raw.githubusercontent.com",
        "https://reference-data-directory.vercel.app", // https://docs.chain.link/data-feeds/price-feeds/addresses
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
      const basePath = (path.split("?")[0] ?? "").split("#")[0] ?? "";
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
      const basePath = (path.split("?")[0] ?? "").split("#")[0] ?? "";
      return basePath === "/" ||
        basePath.endsWith("/") ||
        (/\.[^./]+$/.test(basePath) && basePath.lastIndexOf(".") > basePath.lastIndexOf("/"))
        ? path
        : `${basePath}/`;
    },
  }),
);
app.route("/", frontend);
app.notFound(async () => {
  const page = await frontend.request("/+not-found.html");
  return new Response(page.body, { status: 404, headers: page.headers });
});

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
            api.ready,
            allow.ready(),
            credit.ready(),
            poke.ready(),
            pay.ready(),
            refund.ready(),
            subscribe.ready(),
            webhook.ready(),
            events.ready,
            ...enabledHooks.map(([, { ready }]) => ready),
            ...enabledWorkers.map(({ ready }) => ready),
          ]),
        },
        () => allow.close(),
        () => credit.close(),
        ...enabledHooks.flatMap(([, hook]) => ("close" in hook ? [hook.close] : [])),
        ...enabledWorkers.map((worker) => () => worker.close()),
        () => poke.close(),
        () => pay.close(),
        () => refund.close(),
        () => segment.close(),
        () => subscribe.close(),
        () => webhook.close(),
        () => events.close(),
      ),
      () => database.$client.end(),
      closeRedis,
    ),
  ),
);
