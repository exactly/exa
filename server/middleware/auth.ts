import { captureException } from "@sentry/node";
import { isAPIError } from "better-auth/api";
import { and, DrizzleQueryError, eq, inArray } from "drizzle-orm";
import { describeRoute, resolver } from "hono-openapi";
import { literal, object } from "valibot";
import { padHex, size, slice, zeroHash, type Hex } from "viem";

import chain from "@exactly/common/generated/chain";

import * as indexer from "../database/indexer";
import { credentials } from "../database/schema";

import type * as schema from "../database/schema";
import type createBetterAuth from "../utils/auth";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Context, Next } from "hono";
import type { BlankInput, Env, Input, MiddlewareHandler } from "hono/types";

export default function auth({
  betterAuth,
  database,
  views,
}: {
  betterAuth: ReturnType<typeof createBetterAuth>;
  database: NodePgDatabase<typeof schema>;
  views: NodePgDatabase<typeof schema>;
}): Auth {
  return Object.assign(
    async <E extends Env = Env, P extends string = string, I extends Input = BlankInput>(
      c: Context<E, P, AuthInput & I>,
      next: Next,
    ) => {
      await documentation(c, async () => {
        const { headers, response: found } = await betterAuth.api
          .getSession({ headers: c.req.raw.headers, returnHeaders: true })
          .catch((error: unknown) => {
            if (isAPIError(error) && error.status === "UNAUTHORIZED") return { headers: new Headers(), response: null };
            throw error;
          });
        const credentialId = found?.session.credentialId;
        if (!found || (credentialId && !(await owns(found.user.id as Hex, credentialId)))) {
          if (found) {
            const { internalAdapter } = await betterAuth.$context;
            await internalAdapter.deleteSession(found.session.token);
          }
          c.res = c.json({ code: "unauthorized" }, 401);
          return;
        }
        for (const cookie of headers.getSetCookie()) c.header("set-cookie", cookie, { append: true });
        c.req.addValidatedData("cookie", {
          credentialId: found.session.credentialId ?? found.user.id,
          expires: found.session.expiresAt.getTime(),
        });
        await next();
      });
      return c.res;
    },
    documentation,
  );

  async function owns(owner: Hex, credentialId: string) {
    const accounts = await database
      .select({ account: credentials.account })
      .from(credentials)
      .where(eq(credentials.id, credentialId));
    const rows = await views
      .select({ x: indexer.owners.x, y: indexer.owners.y })
      .from(indexer.owners)
      .where(
        and(
          eq(indexer.owners.chainId, chain.id),
          inArray(
            indexer.owners.account,
            accounts.map(({ account }) => account.toLowerCase() as Hex),
          ),
        ),
      )
      .catch((error: unknown) => {
        if (
          error instanceof DrizzleQueryError &&
          error.cause &&
          "code" in error.cause &&
          error.cause.code === "42P01"
        ) {
          captureException(error, { level: "error" });
          return [];
        }
        throw error;
      });
    const [x, y] = size(owner) === 20 ? [padHex(owner), zeroHash] : [slice(owner, 0, 32), slice(owner, 32)];
    return rows.length === 0 || rows.some((row) => row.x === x && row.y === y);
  }
}

const documentation = describeRoute({
  responses: {
    401: {
      description: "Missing or expired credential",
      content: {
        "application/json": {
          schema: resolver(object({ code: literal("unauthorized") })),
        },
      },
    },
  },
});

export type Auth = (<E extends Env = Env, P extends string = string, I extends Input = BlankInput>(
  c: Context<E, P, AuthInput & I>,
  next: Next,
) => Promise<Response | undefined>) &
  MiddlewareHandler<Env, string, AuthInput>;

type AuthInput = { out: { cookie: { credentialId: string; expires: number } } };
