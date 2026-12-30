import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";

import database from "../../database";
import createOrg from "../../middleware/org";
import createBetterAuth from "../../utils/auth";
import authSecret from "../../utils/authSecret";

const betterAuth = createBetterAuth(database, authSecret);
const org = createOrg(betterAuth);

describe("organization middleware", () => {
  it("returns unauthorized when no session is present", async () => {
    vi.spyOn(betterAuth.api, "getSession").mockResolvedValueOnce(null);
    const app = new Hono().get("/", org, (c) => c.text("ok"));
    const response = await app.request("/");
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
  });

  it("passes through and exposes the session when authenticated", async () => {
    const fakeSession = {
      session: { id: "ses01", activeOrganizationId: "org01" },
      user: { id: "user01", email: "user01@example.com" },
    };
    const getSession = vi
      .spyOn(betterAuth.api, "getSession")
      .mockResolvedValueOnce(fakeSession as never)
      .mockResolvedValueOnce(fakeSession as never);
    const app = new Hono().get("/", org, (c) => c.json(c.var.session));
    const response = await app.request("/");
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual(fakeSession);
    expect(getSession).toHaveBeenCalledTimes(2);
    expect(getSession).toHaveBeenNthCalledWith(1, {
      headers: expect.any(Headers) as Headers,
      query: { disableRefresh: true },
    });
    expect(getSession).toHaveBeenNthCalledWith(2, { headers: expect.any(Headers) as Headers });
  });

  it("returns unauthorized when the session ends between lookups", async () => {
    const fakeSession = {
      session: { id: "ses02", activeOrganizationId: "org01" },
      user: { id: "user02", email: "user02@example.com" },
    };
    vi.spyOn(betterAuth.api, "getSession")
      .mockResolvedValueOnce(fakeSession as never)
      .mockResolvedValueOnce(null);
    const next = vi.fn<() => Response>(() => new Response("ok"));
    const response = await new Hono().get("/", org, next).request("/");
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toStrictEqual({ code: "unauthorized" });
    expect(next).not.toHaveBeenCalled();
  });
});
