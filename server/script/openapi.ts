import { drizzle } from "drizzle-orm/node-postgres";
import { Hono } from "hono";
import { generateSpecs } from "hono-openapi";
import { Redis } from "ioredis";
import { writeFile } from "node:fs/promises";
import { zeroHash } from "viem";

import * as schema from "../database/schema";
import { version } from "../package.json";
import createIntercom from "../utils/intercom";
import createPanda from "../utils/panda";
import createPax from "../utils/pax";
import createPersona from "../utils/persona";
import createBridge from "../utils/ramps/bridge";
import createManteca from "../utils/ramps/manteca";
import createSardine from "../utils/sardine";
import createSegment from "../utils/segment";
import createWalletExtension from "../utils/walletExtension";

/* eslint-disable n/no-process-exit, unicorn/no-process-exit, no-console -- cli */
import("../api")
  .then(async ({ default: api }) => {
    const database = drizzle("postgres", { schema });
    const redis = new Redis({ lazyConnect: true });
    const segment = createSegment("segment");
    const handle = api({
      authSecret: zeroHash,
      bridge: createBridge("bridge", "https://bridge.test"),
      business: true,
      credit: { close: () => Promise.resolve(), ready: () => Promise.resolve(), enqueue: () => Promise.resolve() },
      database,
      intercom: createIntercom("intercom"),
      manteca: createManteca("manteca", "https://manteca.test"),
      panda: createPanda({ key: "panda", url: "https://panda.test" }),
      pax: createPax({ associateKey: "pax", key: "pax", url: "https://pax.test" }),
      persona: createPersona("persona", "https://persona.test"),
      pay: {
        close: () => Promise.resolve(),
        ready: () => Promise.resolve(),
        enqueue: () => Promise.resolve(),
        getJob: () => Promise.resolve(undefined), // eslint-disable-line unicorn/no-useless-undefined -- no job
      },
      redis,
      sardine: createSardine("sardine", "https://api.sardine.ai"),
      segment,
      subscribe: { close: () => Promise.resolve(), ready: () => Promise.resolve(), enqueue: () => Promise.resolve() },
      walletExtension: createWalletExtension(zeroHash),
    });
    const app = new Hono();
    app.route("/", handle.app);
    const spec = await generateSpecs(app, {
      defaultValidationErrorResponse: false,
      documentation: {
        info: { version, title: "Exa API" },
        servers: [
          { url: "https://web.exactly.app/api", description: "Production" },
          { url: "https://sandbox.exactly.app/api", description: "Sandbox" },
        ],
        components: {
          securitySchemes: {
            credentialAuth: {
              type: "apiKey",
              in: "cookie",
              name: "credential_id",
            },
            extensionAuth: { type: "http", scheme: "bearer" },
            siweAuth: { type: "apiKey", in: "cookie", name: "__Secure-better-auth.session_token" },
          },
        },
      },
    });
    await writeFile("generated/openapi.json", JSON.stringify(spec, null, 2));
    redis.disconnect();
    await Promise.all([database.$client.end(), segment.close()]);
    process.exit(0);
  })
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
/* eslint-enable n/no-process-exit, unicorn/no-process-exit, no-console */
