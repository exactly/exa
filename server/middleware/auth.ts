import { getSignedCookie } from "hono/cookie";
import { describeRoute, resolver } from "hono-openapi";
import { literal, object } from "valibot";

import AUTH_EXPIRY from "@exactly/common/AUTH_EXPIRY";

import type { Context, Next } from "hono";
import type { BlankInput, Env, Input, MiddlewareHandler } from "hono/types";

export default function auth(secret: string): Auth {
  return Object.assign(
    async <E extends Env = Env, P extends string = string, I extends Input = BlankInput>(
      c: Context<E, P, AuthInput & I>,
      next: Next,
    ) => {
      await documentation(c, async () => {
        const cookie = await getSignedCookie(c, secret, "credential_id");
        const [, credentialId, expires] = (cookie ? /^(.+)\.(\d+)$/.exec(cookie) : null) ?? [];
        const remaining = Number(expires) - Date.now();
        if (!credentialId || !(remaining > 0 && remaining <= AUTH_EXPIRY + 60_000)) {
          c.res = c.json({ code: "unauthorized", legacy: "unauthorized" }, 401);
          return;
        }
        c.req.addValidatedData("cookie", {
          authenticatedAt: new Date(Math.min(Date.now(), Number(expires) - AUTH_EXPIRY)),
          credentialId,
          expires: Number(expires),
        });
        await next();
      });
      return c.res;
    },
    documentation,
  );
}

const documentation = describeRoute({
  responses: {
    401: {
      description: "Missing or expired credential",
      content: {
        "application/json": {
          schema: resolver(object({ code: literal("unauthorized"), legacy: literal("unauthorized") })),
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

type AuthInput = { out: { cookie: { authenticatedAt: Date; credentialId: string; expires: number } } };
