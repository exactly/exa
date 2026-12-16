import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { describeRoute, resolver } from "hono-openapi";
import { literal, object, picklist, safeParse, string } from "valibot";

import { Address } from "@exactly/common/validation";

import { credentials } from "../database/schema";

import type * as schema from "../database/schema";
import type { Auth } from "../middleware/auth";
import type createPax from "../utils/pax";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

export default function route({
  auth,
  database,
  pax,
}: {
  auth: Auth;
  database: NodePgDatabase<typeof schema>;
  pax?: ReturnType<typeof createPax>;
}) {
  return new Hono().get(
    "/",
    auth,
    describeRoute({
      summary: "Get associate data",
      description: "Get the associate data for the authenticated user",
      tags: ["Pax"],
      responses: {
        200: {
          description: "Associate data",
          content: { "application/json": { schema: resolver(object({ associateId: string() })) } },
        },
        404: {
          description: "Pax disabled",
          content: {
            "application/json": { schema: resolver(object({ code: literal("pax disabled") })) },
          },
        },
        500: {
          description: "Internal server error",
          content: {
            "application/json": { schema: resolver(object({ code: picklist(["no credential", "invalid account"]) })) },
          },
        },
      },
    }),
    async (c) => {
      if (!pax) return c.json({ code: "pax disabled" }, 404);
      const credential = await database.query.credentials.findFirst({
        where: eq(credentials.id, c.req.valid("cookie").credentialId),
        columns: { account: true },
      });

      if (!credential) return c.json({ code: "no credential" }, 500);

      const account = safeParse(Address, credential.account);
      if (!account.success) return c.json({ code: "invalid account" }, 500);
      return c.json({ associateId: pax.deriveAssociateId(account.output) }, 200);
    },
  );
}
