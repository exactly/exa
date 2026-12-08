import { createMiddleware } from "hono/factory";
import { vi } from "vitest";

const authenticatedAt = new Date("2026-01-02T03:04:05.000Z");

vi.mock("../../middleware/auth", () => ({
  default: () =>
    createMiddleware(async (c, next) => {
      const credentialId = c.req.header("test-credential-id");
      if (!credentialId) return c.json({ code: "unauthorized", legacy: "unauthorized" }, 401);
      c.req.addValidatedData("cookie", { authenticatedAt, credentialId });
      await next();
    }),
}));

export default authenticatedAt;
