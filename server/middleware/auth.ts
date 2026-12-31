import { isAPIError } from "better-auth/api";
import { describeRoute, resolver } from "hono-openapi";
import { literal, object } from "valibot";

import type createBetterAuth from "../utils/auth";
import type { Context, Next } from "hono";
import type { BlankInput, Env, Input, MiddlewareHandler } from "hono/types";

export default function auth(betterAuth: ReturnType<typeof createBetterAuth>): Auth {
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
        if (!found) {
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
