import { close } from "@sentry/node";
import { DrizzleQueryError } from "drizzle-orm";
import { array, boolean, object, safeParse, string, ValiError } from "valibot";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import config from "../instrument.cjs";

afterAll(() => close());

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("instrument", () => {
  it("titles failed queries by their database cause", () => {
    const cause = new Error('column "salt" does not exist');
    const error = new DrizzleQueryError("select salt from credentials", [], cause);
    const event = {
      exception: {
        values: [
          { type: "error", value: 'column "salt" does not exist' },
          { type: "Error", value: "Failed query: select salt from credentials\nparams: " },
        ],
      },
    };

    const result = config.beforeSend?.(event as never, { originalException: error });

    expect(result).toBe(event);
    expect(event).toStrictEqual({
      exception: {
        values: [
          { type: "error", value: 'column "salt" does not exist' },
          { type: "DrizzleQueryError", value: 'column "salt" does not exist' },
        ],
      },
    });
  });

  it("fingerprints failed queries by their database error code", () => {
    const event = { exception: { values: [{ type: "Error", value: "Failed query: select 1" }] } };

    const result = config.beforeSend?.(event as never, {
      originalException: new DrizzleQueryError(
        "select 1",
        [],
        Object.assign(new Error("deadlock detected"), { code: "40P01" }),
      ),
    });

    expect(result).toBe(event);
    expect(event).toStrictEqual({
      exception: { values: [{ type: "DrizzleQueryError", value: "deadlock detected" }] },
      fingerprint: ["{{ default }}", "40P01"],
    });
  });

  it.each(["connect ECONNREFUSED 10.0.0.1:5432", "connect ECONNREFUSED 10.0.0.2:5433"])(
    "fingerprints failed queries by their code regardless of message (%s)",
    (message) => {
      const event = { exception: { values: [{ type: "Error", value: "Failed query: select 1" }] } };

      config.beforeSend?.(event as never, {
        originalException: new DrizzleQueryError(
          "select 1",
          [],
          Object.assign(new Error(message), { code: "ECONNREFUSED" }),
        ),
      });

      expect(event).toStrictEqual({
        exception: { values: [{ type: "DrizzleQueryError", value: message }] },
        fingerprint: ["{{ default }}", "ECONNREFUSED"],
      });
    },
  );

  it("keeps the fingerprint of failed queries reported with one", () => {
    const event = {
      exception: { values: [{ type: "Error", value: "Failed query: select 1" }] },
      fingerprint: ["{{ default }}", "bad collection"],
    };

    const result = config.beforeSend?.(event as never, {
      originalException: new DrizzleQueryError("select 1", [], Object.assign(new Error("timeout"), { code: "57014" })),
    });

    expect(result).toBe(event);
    expect(event).toStrictEqual({
      exception: { values: [{ type: "DrizzleQueryError", value: "timeout" }] },
      fingerprint: ["{{ default }}", "bad collection"],
    });
  });

  it("keeps failed queries without exceptions", () => {
    const event = { message: "failed" };

    const result = config.beforeSend?.(event as never, {
      originalException: new DrizzleQueryError("select 1", [], new Error("timeout")),
    });

    expect(result).toStrictEqual({ message: "failed" });
  });

  it("keeps failed queries whose cause is not an error", () => {
    const event = { exception: { values: [{ type: "Error", value: "Failed query: select 1" }] } };

    const result = config.beforeSend?.(event as never, { originalException: new DrizzleQueryError("select 1", []) });

    expect(result).toBe(event);
    expect(event).toStrictEqual({ exception: { values: [{ type: "Error", value: "Failed query: select 1" }] } });
  });

  it("titles failed queries found through an outer error", () => {
    const cause = new Error('column "salt" does not exist');
    const event = { exception: { values: [{ type: "Error", value: "Failed query: select salt" }] } };

    const result = config.beforeSend?.(event as never, {
      originalException: new Error("wrapper", { cause: new DrizzleQueryError("select salt", [], cause) }),
    });

    expect(result).toBe(event);
    expect(event).toStrictEqual({
      exception: { values: [{ type: "DrizzleQueryError", value: 'column "salt" does not exist' }] },
    });
  });

  it("keeps validation inputs out of error data", () => {
    const result = safeParse(object({ data: array(object({ email: string(), verified: boolean() })) }), {
      data: [{ email: "a@example.com", verified: null }],
    });
    if (result.success) throw new Error("validation should fail");
    const event = {
      exception: { values: [{ type: "ValiError", value: "Invalid type: Expected boolean but received null" }] },
      contexts: { ValiError: { issues: result.issues } },
    };

    const sent = JSON.stringify(
      config.beforeSend?.(event as never, { originalException: new ValiError(result.issues) }),
    );

    expect(sent).not.toContain("a@example.com");
    expect(event.contexts.ValiError.issues).toStrictEqual([
      {
        kind: "schema",
        type: "boolean",
        expected: "boolean",
        received: "null",
        message: "Invalid type: Expected boolean but received null",
        path: ["data", 0, "verified"],
        issues: undefined,
      },
    ]);
  });

  it("moves synthetic message stacks to threads", () => {
    const stacktrace = { frames: [{ filename: "hooks/panda.ts", lineno: 546 }] };
    const event = {
      level: "warning",
      message: "unknown panda decline reason",
      exception: {
        values: [
          { value: "unknown panda decline reason", stacktrace, mechanism: { type: "generic", synthetic: true } },
        ],
      },
    };

    const result = config.beforeSend?.(event as never, {});

    expect(result).toStrictEqual({
      level: "warning",
      message: "unknown panda decline reason",
      exception: undefined,
      threads: { values: [{ stacktrace, crashed: false, current: true }] },
    });
  });

  it("keeps synthetic message exceptions without stacks", () => {
    const event = {
      message: "failed",
      exception: { values: [{ value: "failed", mechanism: { type: "generic", synthetic: true } }] },
    };

    const result = config.beforeSend?.(event as never, {});

    expect(result).toBe(event);
    expect(event).toStrictEqual({
      message: "failed",
      exception: { values: [{ value: "failed", mechanism: { type: "generic", synthetic: true } }] },
    });
  });

  it("keeps message events with real exceptions", () => {
    const event = {
      message: "failed",
      exception: { values: [{ type: "Error", value: "boom", mechanism: { type: "generic", handled: true } }] },
    };

    const result = config.beforeSend?.(event as never, {});

    expect(result).toBe(event);
    expect(event).toStrictEqual({
      message: "failed",
      exception: { values: [{ type: "Error", value: "boom", mechanism: { type: "generic", handled: true } }] },
    });
  });

  it("adds the cloud run service to transaction names", () => {
    vi.stubEnv("K_SERVICE", "sandbox-chat");
    const transaction = { transaction: "POST /" };

    const result = config.beforeSendTransaction?.(transaction as never, {} as never);

    expect(result).toBe(transaction);
    expect(transaction.transaction).toBe("POST / · sandbox-chat");
  });

  it("keeps transaction names outside cloud run", () => {
    vi.stubEnv("K_SERVICE", "");
    const transaction = { transaction: "POST /" };

    const result = config.beforeSendTransaction?.(transaction as never, {} as never);

    expect(result).toBe(transaction);
    expect(transaction.transaction).toBe("POST /");
  });

  it("drops ignored transactions", () => {
    vi.stubEnv("K_SERVICE", "sandbox-chat");
    const transaction = { extra: { "exa.ignore": true }, transaction: "POST /" };

    const result = config.beforeSendTransaction?.(transaction as never, {} as never);

    expect(result).toBeNull();
    expect(transaction.transaction).toBe("POST /");
  });
});
