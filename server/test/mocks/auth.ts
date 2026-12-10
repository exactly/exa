import { createMiddleware } from "hono/factory";
import { vi } from "vitest";

vi.mock("../../middleware/auth", async () => {
  const { default: AUTH_EXPIRY } = await import("@exactly/common/AUTH_EXPIRY");
  return {
    default: () =>
      createMiddleware(async (c, next) => {
        const credentialId = c.req.header("test-credential-id");
        if (!credentialId) return c.json({ code: "unauthorized", legacy: "unauthorized" }, 401);
        c.req.addValidatedData("cookie", {
          credentialId,
          expires: Number(c.req.header("test-expires") ?? Date.now() + AUTH_EXPIRY),
        });
        await next();
      }),
  };
});
