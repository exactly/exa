import { Hono } from "hono";
import { describeRoute, resolver } from "hono-openapi";
import { array, literal, object, optional, record, string, union, variant } from "valibot";
import { describe, expect, it } from "vitest";

import gaps from "./openapi";

const json = (schema: Parameters<typeof resolver>[0]) => ({
  content: { "application/json": { schema: resolver(schema) } },
});

describe("openapi gap check", () => {
  it("flags an undocumented status", async () => {
    await new Hono().get("/", describeRoute({ responses: {} }), (c) => c.json({ code: "bad" }, 400)).request("/");
    expect(gaps.splice(0)).toStrictEqual(["GET / 400 undocumented"]);
  });

  it("flags a json response without schema", async () => {
    await new Hono()
      .get("/", describeRoute({ responses: { 200: { description: "ok" } } }), (c) => c.json({ code: "ok" }, 200))
      .request("/");
    expect(gaps.splice(0)).toStrictEqual(["GET / 200 without json schema"]);
  });

  it("flags a body off its schema", async () => {
    await new Hono()
      .get(
        "/",
        describeRoute({ responses: { 200: { description: "ok", ...json(object({ code: literal("ok") })) } } }),
        (c) => c.json({ code: "ko" }, 200),
      )
      .request("/");
    expect(gaps.splice(0)).toStrictEqual(['GET / 200 {"code":"ko"}']);
  });

  it("flags undocumented fields", async () => {
    await new Hono()
      .get(
        "/",
        describeRoute({
          responses: {
            200: { description: "ok", ...json(object({ code: literal("ok"), nested: optional(object({})) })) },
          },
        }),
        (c) => c.json({ code: "ok", extra: 1, nested: { deep: true } }, 200),
      )
      .request("/");
    expect(gaps.splice(0)).toStrictEqual(["GET / 200 undocumented extra, nested.deep"]);
  });

  it("flags fields of another variant", async () => {
    await new Hono()
      .get(
        "/",
        describeRoute({
          responses: {
            200: {
              description: "ok",
              ...json(
                variant("type", [
                  object({ type: literal("a"), a: string() }),
                  object({ type: literal("b"), a: string(), b: string() }),
                ]),
              ),
            },
          },
        }),
        (c) => c.json({ type: "a", a: "a", b: "b" }, 200),
      )
      .request("/");
    expect(gaps.splice(0)).toStrictEqual(["GET / 200 undocumented b"]);
  });

  it("flags fields of another array item variant", async () => {
    await new Hono()
      .get(
        "/",
        describeRoute({
          responses: {
            200: {
              description: "ok",
              ...json(
                union([
                  array(object({ type: literal("a"), a: string() })),
                  array(object({ type: literal("b"), a: string(), b: string() })),
                ]),
              ),
            },
          },
        }),
        (c) => c.json([{ type: "a", a: "a", b: "b" }], 200),
      )
      .request("/");
    expect(gaps.splice(0)).toStrictEqual(["GET / 200 undocumented 0.b"]);
  });

  it("flags fields a record branch would hide", async () => {
    await new Hono()
      .get(
        "/",
        describeRoute({
          responses: {
            200: {
              description: "ok",
              ...json(union([object({ url: string() }), record(string(), object({ url: string() }))])),
            },
          },
        }),
        (c) => c.json({ url: "https://example.com", extra: 1 }, 200),
      )
      .request("/");
    expect(gaps.splice(0)).toStrictEqual(["GET / 200 undocumented extra"]);
  });

  it("checks early responses against every entered spec", async () => {
    const app = new Hono().get(
      "/:early",
      describeRoute({ responses: { 401: { description: "early", ...json(object({ code: literal("early") })) } } }),
      async (c, next) => (c.req.param("early") === "yes" ? c.json({ code: "early" }, 401) : next()),
      describeRoute({ responses: { 200: { description: "ok", ...json(object({ code: string() })) } } }),
      (c) => c.json({ code: "ok" }, 200),
    );
    await app.request("/yes");
    await app.request("/no");
    expect(gaps.splice(0)).toStrictEqual([]);
  });

  it("skips hidden routes and thrown errors", async () => {
    await new Hono().get("/", describeRoute({ hide: true }), (c) => c.json({}, 200)).request("/");
    await new Hono()
      .get("/", describeRoute({ responses: {} }), () => {
        throw new Error("boom");
      })
      .onError((_, c) => c.json({ code: "boom" }, 500))
      .request("/");
    expect(gaps.splice(0)).toStrictEqual([]);
  });
});
