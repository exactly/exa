import { vValidator } from "@hono/valibot-validator";
import { captureEvent, getActiveSpan, SEMANTIC_ATTRIBUTE_SENTRY_OP, setContext } from "@sentry/node";
import createDebug from "debug";
import { Hono } from "hono";
import { validator } from "hono/validator";
import {
  array,
  notValues,
  nullish,
  number,
  object,
  picklist,
  pipe,
  string,
  toLowerCase,
  transform,
  union,
  unknown,
} from "valibot";

import { hold, release } from "../utils/hold";
import validatorHook from "../utils/validatorHook";
import verifySignature from "../utils/verifySignature";

import type * as schema from "../database/schema";
import type createSegment from "../utils/segment";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

const debug = createDebug("exa:sardine");
Object.assign(debug, { inspectOpts: { depth: undefined } });

export default function hook({
  database,
  segment,
  webhookSecret,
}: {
  database: NodePgDatabase<typeof schema>;
  segment: ReturnType<typeof createSegment>;
  webhookSecret: string;
}) {
  const app = new Hono().post(
    "/",
    validator("header", async ({ "x-sardine-signature": signature }, c) => {
      if (verifySignature({ signature, signingKey: webhookSecret, payload: await c.req.arrayBuffer() })) return;
      return c.json({ code: "unauthorized" }, 401);
    }),
    vValidator("json", Webhook, validatorHook({ code: "bad sardine", status: 200, debug })),
    async (c) => {
      const payload = c.req.valid("json");
      setContext("sardine", { id: payload.id, type: payload.type });
      getActiveSpan()?.setAttribute(SEMANTIC_ATTRIBUTE_SENTRY_OP, `sardine.${payload.type}`);
      if (payload.case) {
        const { id, decision, linkedCustomers } = payload.data.caseDetails;
        captureEvent({
          message: `sardine ${payload.type}`,
          level: "warning",
          contexts: { sardine: { case: id, decision, customers: linkedCustomers } },
        });
        const customers = linkedCustomers ?? [];
        if (customers.length === 0) return c.json({ code: "ok" }, 200);
        switch (decision) {
          case "decline":
          case "declined": {
            const held = await Promise.all(customers.map((customer) => hold({ database, segment }, customer)));
            return c.json({ code: held.some((cards) => cards.length > 0) ? "held" : "ok" }, 200);
          }
          case "approve":
          case "approved": {
            const released = await release({ database, segment }, customers);
            return c.json({ code: released.length > 0 ? "released" : "ok" }, 200);
          }
          default:
            return c.json({ code: "ok" }, 200);
        }
      }
      switch (payload.type) {
        case "alert.created":
        case "aml_screening_update.alerts":
          captureEvent({ message: `sardine ${payload.type}`, level: "warning" });
          return c.json({ code: "ok" }, 200);
        default:
          return c.json({ code: "ok" }, 200);
      }
    },
  );
  return { app, ready: Promise.resolve() };
}

const CaseEvents = ["case.created", "case.updated"] as const;
const Decisions = [
  "",
  "approve",
  "approved",
  "decline",
  "declined",
  "unsure",
  "in progress",
  "pending review",
] as const;

const Webhook = union([
  pipe(
    object({
      id: string(),
      type: picklist(CaseEvents),
      data: object({
        caseDetails: object({
          id: number(),
          decision: nullish(pipe(string(), toLowerCase(), picklist(Decisions))),
          linkedCustomers: nullish(array(string())),
        }),
      }),
    }),
    transform((event) => ({ ...event, case: true as const })),
  ),
  pipe(
    object({ id: string(), type: pipe(string(), notValues(CaseEvents)), data: unknown() }),
    transform((event) => ({ ...event, case: false as const })),
  ),
]);
