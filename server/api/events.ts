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

const LIFETIME = 5 * 60_000;
const JITTER = 60_000;

export default function events({ auth, database }: { auth: Auth; database: NodePgDatabase<typeof schema> }) {
  return new Hono().get(
    "/",
    auth,
    describeRoute({
      summary: "Stream account events",
      description: `
Open a server-sent event stream for the authenticated user's account.

The stream starts with a \`ready\` event and then sends an event named after what changed for the account:
- \`activity\`: its balances or activity, after funds arrive or are deposited.
- \`card\`: its card or card purchases, when the card changes, a purchase is collected, declined or refunded.
- \`kyc\`: one of its identity verifications.
- \`pay\`: the status of one of its payments.
- \`proposal\`: its queued proposals, when one is queued and after each execution attempt.
- \`ramp\`: its onramp and offramp providers.

An event that carries data sends JSON with the new state in \`data\` and, for an onchain change, the home chain block number it is visible at in \`block\`. An event with only a block sends the block number alone, and an event with neither sends empty data. Write \`data\` over what was read before; get onchain state again from a node that reached \`block\`.

\`pay\` data is the payment as \`GET /ramp/pay/{userOpHash}\` returns it, with its \`userOpHash\`. Statuses of one payment can arrive out of order: keep \`REFUNDED\` and \`FAILED\` over any later status, and \`COMPLETED\` over any later status but \`REFUNDING\` and \`REFUNDED\`, since a completed payment can be refunded.

Get everything again after every \`ready\`, since changes made while disconnected are not replayed. Changes driven only by time, such as a payment lock that expires, send no event. A comment line is sent every 30 seconds to keep idle connections open. The stream ends after four to five minutes, or earlier when the session expires. Reconnect with backoff when the stream ends.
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
                  (kind, event) =>
                    stream
                      .writeSSE({
                        event: kind,
                        data:
                          event?.data === undefined
                            ? (event?.block ?? "")
                            : JSON.stringify({ block: event.block, data: event.data }),
                      })
                      .catch(end),
                  end,
                );
            if (!unsubscribe) {
              resolve();
              return;
            }
            const heartbeat = setInterval(() => {
              stream.write(": \n\n").catch(end);
            }, 30_000);
            const expiry = setTimeout(end, Math.min(expires - Date.now(), LIFETIME - Math.random() * JITTER));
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
