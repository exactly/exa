import "../mocks/sentry";

import { captureException, setContext } from "@sentry/node";
import { number, object, optional, safeParse, string, union, type InferOutput } from "valibot";
import { describe, expect, it, vi } from "vitest";

import validatorHook from "../../utils/validatorHook";

import type { Debugger } from "debug";
import type { Context } from "hono";

vi.mock("@sentry/node", { spy: true });

function createMockContext(text = () => Promise.resolve("payload")) {
  return { req: { text }, json: vi.fn<() => void>() } as unknown as Context;
}

describe("validation error hook", () => {
  const mockContext = createMockContext();
  const mockText = vi.spyOn(mockContext.req, "text").mockResolvedValue("text-payload");
  const mockDebug = vi.fn<() => void>();
  const mockDebugger = Object.assign(mockDebug, { enabled: true });

  const TestSchema = object({
    name: string(),
    optional: optional(number()),
  });

  it("should handle successful validation with debug function", async () => {
    const hook = validatorHook({ debug: mockDebugger as unknown as Debugger });

    const result = safeParse(TestSchema, { name: "test" });
    hook(result, mockContext);

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(mockText).toHaveBeenCalledWith();
    expect(mockDebug).toHaveBeenCalledWith("text-payload");
    expect(mockContext.json).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  describe("when the validation fails", () => {
    it("should debug payload and return 400 as default error code", async () => {
      const hook = validatorHook({ debug: mockDebugger as unknown as Debugger });

      const result = safeParse(TestSchema, { invalid: "data" });
      if (result.success) throw new Error("validation should fail");
      hook(result, mockContext);

      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(mockText).toHaveBeenCalledWith();
      expect(mockDebug).toHaveBeenCalledWith("text-payload");
      expect(captureException).toHaveBeenCalledWith(new Error("bad request"), {
        fingerprint: ["{{ default }}", "bad request"],
        contexts: { validation: { issues: [{ type: "object", expected: '"name"', path: "name" }] } },
      });
      expect(mockContext.json).toHaveBeenCalledWith(
        expect.objectContaining({ code: "bad request", legacy: "bad request" }),
        400,
      );
    });

    it("should capture exception and return 400 when captureException is provided", () => {
      const hook = validatorHook();

      const result = safeParse(TestSchema, { invalid: "data" });
      if (result.success) throw new Error("validation should fail");
      hook(result, mockContext);

      expect(captureException).toHaveBeenCalledWith(new Error("bad request"), {
        fingerprint: ["{{ default }}", "bad request"],
        contexts: { validation: { issues: [{ type: "object", expected: '"name"', path: "name" }] } },
      });
      expect(mockContext.json).toHaveBeenCalledWith(
        expect.objectContaining({ code: "bad request", legacy: "bad request" }),
        400,
      );
    });

    it("keeps the request input out of sentry", () => {
      const hook = validatorHook();

      const result = safeParse(TestSchema, { name: "123456789", optional: "secret" });
      if (result.success) throw new Error("validation should fail");
      hook(result, mockContext);

      const validation = { issues: [{ type: "number", expected: "number", path: "optional" }] };
      expect(vi.mocked(captureException).mock.lastCall).toStrictEqual([
        new Error("bad request"),
        { fingerprint: ["{{ default }}", "bad request"], contexts: { validation } },
      ]);
      expect(vi.mocked(setContext).mock.lastCall).toStrictEqual(["validation", validation]);
    });

    it("keeps the failed branches of a union without their input", () => {
      const hook = validatorHook();

      const result = safeParse(object({ data: union([object({ a: string() }), object({ b: number() })]) }), {
        data: { a: 1, b: "secret" },
      });
      if (result.success) throw new Error("validation should fail");
      hook(result, mockContext);

      expect(vi.mocked(captureException).mock.lastCall).toStrictEqual([
        new Error("bad request"),
        {
          fingerprint: ["{{ default }}", "bad request"],
          contexts: {
            validation: {
              issues: [
                {
                  type: "union",
                  expected: "Object",
                  path: "data",
                  issues: [
                    { type: "string", expected: "string", path: "a" },
                    { type: "number", expected: "number", path: "b" },
                  ],
                },
              ],
            },
          },
        },
      ]);
    });

    it("should return custom error code and message when provided", () => {
      const customErrorMessage = "custom error message";
      const hook = validatorHook({ code: customErrorMessage, status: 401 });

      const result = safeParse(TestSchema, { invalid: "data" });
      if (result.success) throw new Error("validation should fail");
      hook(result, mockContext);

      expect(mockContext.json).toHaveBeenCalledWith(
        expect.objectContaining({ code: customErrorMessage, legacy: customErrorMessage }),
        401,
      );

      expect(captureException).toHaveBeenCalledWith(new Error(customErrorMessage), {
        fingerprint: ["{{ default }}", customErrorMessage],
        contexts: { validation: { issues: [{ type: "object", expected: '"name"', path: "name" }] } },
      });
    });

    it("should return issues in the response", () => {
      const hook = validatorHook();

      const result = safeParse(TestSchema, { invalid: "data" });
      if (!result.issues) throw new Error("validation should fail");

      hook(result, mockContext);

      expect(mockContext.json).toHaveBeenCalledWith(
        expect.objectContaining({
          code: "bad request",
          legacy: "bad request",
          message: result.issues.map((issue) => `${issue.path?.map((p) => p.key).join("/")} ${issue.message}`),
        }),
        400,
      );
    });

    it("should not debug payload when filter is provided", async () => {
      const hook = validatorHook({ filter: (output: InferOutput<typeof TestSchema>) => output.name === "test" });

      const result = safeParse(TestSchema, { name: "test", optional: "data" });
      if (!result.issues) throw new Error("validation should fail");

      hook(result, mockContext);

      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(mockText).not.toHaveBeenCalled();
      expect(mockDebug).not.toHaveBeenCalled();
      expect(mockContext.json).toHaveBeenCalledWith(
        expect.objectContaining({ code: "bad request", legacy: "bad request" }),
        400,
      );
    });
  });
});
