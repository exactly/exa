import { createMiddleware } from "hono/factory";
import { vi } from "vitest";

import AUTH_EXPIRY from "@exactly/common/AUTH_EXPIRY";

vi.mock("../../middleware/auth", () => ({
  default: () =>
    createMiddleware(async (c, next) => {
      const credentialId = c.req.header("test-credential-id");
      if (!credentialId) return c.json({ code: "unauthorized", legacy: "unauthorized" }, 401);
      c.req.addValidatedData("cookie", {
        credentialId,
        expires: Number(c.req.header("test-credential-expires") ?? Date.now() + AUTH_EXPIRY),
      });
      await next();
    }),
}));
