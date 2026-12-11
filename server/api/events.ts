import { setUser } from "@sentry/node";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { describeRoute, resolver } from "hono-openapi";
import { literal, object, parse } from "valibot";

import { Address } from "@exactly/common/validation";

import { credentials } from "../database/schema";
import { subscribe } from "../utils/events";

import type * as schema from "../database/schema";
import type { Auth } from "../middleware/auth";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

export default function events({ auth, database }: { auth: Auth; database: NodePgDatabase<typeof schema> }) {
  return new Hono().get(
    "/",
    auth,
    describeRoute({
      summary: "Stream account events",
      description: `
Open a server-sent event stream for the authenticated user's account.

The stream starts with a \`ready\` event and then sends an event named after what may have changed for the account:
- \`activity\`: its balances or activity, after funds arrive or are deposited.
- \`card\`: its card or card purchases, when the card changes, a purchase is collected, declined or refunded.
- \`pay\`: the status of one of its payments.
- \`proposal\`: its queued proposals, when one is queued and after each execution attempt.
- \`kyc\`: one of its identity verifications.
- \`ramp\`: its onramp and offramp providers, their onboarding or deposits.

\`card\` and \`proposal\` events carry the home chain block number the change is visible at, when known: read it from a node that reached that block. Other events carry no data: get what they name again when one arrives, and get everything again after every \`ready\`, since changes made while disconnected are not replayed. Changes driven only by time, such as a payment lock that expires, send no event: get the payment again at the lock's expiry. A comment line is sent every 30 seconds to keep idle connections open. The stream ends when the session expires. Reconnect with backoff when the stream ends.
      `,
      tags: ["Events"],
      security: [{ credentialAuth: [] }],
      responses: {
        200: { description: "Account event stream", content: { "text/event-stream": { schema: { type: "string" } } } },
        500: {
          description: "Credential not found",
          content: { "application/json": { schema: resolver(object({ code: literal("no credential") })) } },
        },
      },
    }),
    async (c) => {
      const { credentialId, expires } = c.req.valid("cookie");
      const credential = await database.query.credentials.findFirst({
        where: eq(credentials.id, credentialId),
        columns: { account: true },
      });
      if (!credential) return c.json({ code: "no credential" }, 500);
      const account = parse(Address, credential.account);
      setUser({ id: account });
      c.header("X-Accel-Buffering", "no");
      return streamSSE(
        c,
        (stream) =>
          new Promise<void>((resolve) => {
            const { signal } = c.req.raw;
            const unsubscribe = signal.aborted
              ? undefined
              : subscribe(
                  account,
                  (kind, block) => stream.writeSSE({ event: kind, data: block ?? "" }).catch(end),
                  end,
                );
            if (!unsubscribe) {
              resolve();
              return;
            }
            const heartbeat = setInterval(() => {
              stream.write(": \n\n").catch(end);
            }, 30_000);
            const expiry = setTimeout(end, expires - Date.now());
            signal.addEventListener("abort", end);
            stream.writeSSE({ event: "ready", data: "" }).catch(end);

            function end() {
              clearInterval(heartbeat);
              clearTimeout(expiry);
              unsubscribe?.();
              resolve();
            }
          }),
      );
    },
  );
}
