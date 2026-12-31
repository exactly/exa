import * as sentry from "@sentry/node";
import { DrizzleQueryError } from "drizzle-orm";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { ContractFunctionExecutionError, ContractFunctionRevertedError, erc20Abi, zeroAddress } from "viem";
import { afterAll, afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import config from "../instrument.cjs";
import revertFingerprint from "../utils/revertFingerprint";
import ServiceError from "../utils/ServiceError";

import type { Integration } from "@sentry/core";
import type { ErrorEvent, EventHint } from "@sentry/node";
import type { AddressInfo } from "node:net";

const require = createRequire(import.meta.url);

const app = { frames: [{ in_app: false }, { in_app: true }] };

function origin(...tail: string[]) {
  return ["{{ error.type }}", "{{ stack.abs_path }}", "{{ stack.function }}", ...tail];
}

const causes = (config.integrations as Integration[]).find(({ name }) => name === "ErrorCauses");
function describeCauses(event: unknown, hint: EventHint) {
  return causes?.processEvent?.(event as ErrorEvent, hint, {} as never) as ErrorEvent;
}

afterAll(() => sentry.close());

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("instrument", () => {
  it("filters the email out of breadcrumbs", () => {
    const breadcrumb = { category: "http", data: { "http.query": "?email=a%40b.com&a=1", status_code: 200 } };

    expect(config.beforeBreadcrumb?.(breadcrumb)).toStrictEqual({
      category: "http",
      data: { "http.query": "?email=[Filtered]&a=1", status_code: 200 },
    });
    expect(config.beforeBreadcrumb?.({ message: "log" })).toStrictEqual({ message: "log" });
  });

  it("filters the email out of spans", () => {
    const span = {
      data: {
        "url.full": "https://bridge.test/customers?email=a%40b.com#top",
        "url.path": "/customers",
        "url.query": "?email=a%40b.com",
      },
    };

    expect(config.beforeSendSpan?.(span as never)).toStrictEqual({
      data: {
        "url.full": "https://bridge.test/customers?email=[Filtered]#top",
        "url.path": "/customers",
        "url.query": "?email=[Filtered]",
      },
    });
  });

  it("filters the session cookie out of spans with any separator", () => {
    expect(
      config.beforeSendSpan?.({
        data: {
          "http.request.header.cookie. credential_id": "secret",
          "http.request.header.cookie.credential_id": "secret",
          "http.request.header.cookie.other": "1;credential_id=secret;last=2",
        },
      } as never),
    ).toStrictEqual({
      data: {
        "http.request.header.cookie. credential_id": "[Filtered]",
        "http.request.header.cookie.credential_id": "[Filtered]",
        "http.request.header.cookie.other": "1;credential_id=[Filtered];last=2",
      },
    });
  });

  it("filters the withdraw destination out of breadcrumbs and spans", () => {
    const url = "https://manteca.test/crypto/v2/info/withdraw-destination/mi.alias?country=ARGENTINA";
    const filtered = "https://manteca.test/crypto/v2/info/withdraw-destination/[Filtered]?country=ARGENTINA";

    expect(config.beforeBreadcrumb?.({ category: "fetch", data: { url } })).toStrictEqual({
      category: "fetch",
      data: { url: filtered },
    });
    expect(
      config.beforeSendSpan?.({
        description: `GET ${url}`,
        data: { "url.full": url, "url.path": "/crypto/v2/info/withdraw-destination/mi.alias" },
      } as never),
    ).toStrictEqual({
      description: `GET ${filtered}`,
      data: { "url.full": filtered, "url.path": "/crypto/v2/info/withdraw-destination/[Filtered]" },
    });
  });

  it("filters the offramp key out of spans and breadcrumbs", () => {
    expect(
      config.beforeSendSpan?.({
        description: "GET https://exa.test/api/ramp/to?currency=ARS&key=alias.mp&a=1#top",
        data: {
          "url.full": "https://exa.test/api/ramp/to?currency=ARS&key=alias.mp&a=1#top",
          "url.path": "/api/ramp/to",
          "url.query": "?key=0000003100000000000000",
        },
      } as never),
    ).toStrictEqual({
      description: "GET https://exa.test/api/ramp/to?currency=ARS&key=[Filtered]&a=1#top",
      data: {
        "url.full": "https://exa.test/api/ramp/to?currency=ARS&key=[Filtered]&a=1#top",
        "url.path": "/api/ramp/to",
        "url.query": "?key=[Filtered]",
      },
    });
    expect(
      config.beforeBreadcrumb?.({
        category: "http",
        data: { url: "https://exa.test/api/ramp/to", "http.query": "?a=1&key=alias.mp" },
      }),
    ).toStrictEqual({
      category: "http",
      data: { url: "https://exa.test/api/ramp/to", "http.query": "?a=1&key=[Filtered]" },
    });
    expect(
      config.beforeBreadcrumb?.({
        category: "http",
        data: { url: "https://exa.test/api/ramp/to", "http.query": "?a=1&%6Bey=alias.mp" },
      }),
    ).toStrictEqual({
      category: "http",
      data: { url: "https://exa.test/api/ramp/to", "http.query": "?a=1&%6Bey=[Filtered]" },
    });
  });

  it("keeps the key of other routes in spans and breadcrumbs", () => {
    expect(
      config.beforeSendSpan?.({
        description: "GET https://exa.test/api/ramp/token?key=abc",
        data: {
          "url.full": "https://exa.test/api/ramp/token?key=abc",
          "url.path": "/api/ramp/token",
          "url.query": "?key=abc",
        },
      } as never),
    ).toStrictEqual({
      description: "GET https://exa.test/api/ramp/token?key=abc",
      data: {
        "url.full": "https://exa.test/api/ramp/token?key=abc",
        "url.path": "/api/ramp/token",
        "url.query": "?key=abc",
      },
    });
    expect(
      config.beforeBreadcrumb?.({
        category: "http",
        data: { url: "https://api.test/v1/items", "http.query": "?a=1&key=abc" },
      }),
    ).toStrictEqual({
      category: "http",
      data: { url: "https://api.test/v1/items", "http.query": "?a=1&key=abc" },
    });
  });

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

  it("keeps the reason of failed queries reported with a fingerprint", () => {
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

  it.each([
    "Secret [projects/1/secrets/sandbox-poke-onesignal-apps] not found or has no versions.",
    "Secret [projects/1/secrets/sandbox-refund-onesignal-apps] not found or has no versions.",
  ])("fingerprints missing grpc resources by their details (%s)", (details) => {
    const event = { exception: { values: [{ type: "Error", value: `5 NOT_FOUND: ${details}` }] } };

    const result = config.beforeSend?.(event as never, { originalException: grpcError(5, details) });

    expect(result).toBe(event);
    expect(event).toStrictEqual({
      exception: { values: [{ type: "Error", value: `5 NOT_FOUND: ${details}` }] },
      fingerprint: ["{{ default }}", "5", details],
    });
  });

  it.each([
    [7, "PERMISSION_DENIED", "Permission 'secretmanager.versions.access' denied for resource 'sandbox-redis-url'"],
    [
      9,
      "FAILED_PRECONDITION",
      "Secret Version [projects/1/secrets/sandbox-redis-url/versions/2] is in DISABLED state.",
    ],
    [
      9,
      "FAILED_PRECONDITION",
      "Secret Version [projects/1/secrets/sandbox-panda-api-key/versions/3] is in DISABLED state.",
    ],
  ])("fingerprints unusable grpc resources by their details (%i %s: %s)", (code, name, details) => {
    const event = { exception: { values: [{ type: "Error", value: `${code} ${name}: ${details}` }] } };

    config.beforeSend?.(event as never, { originalException: grpcError(code, details) });

    expect(event).toStrictEqual({
      exception: { values: [{ type: "Error", value: `${code} ${name}: ${details}` }] },
      fingerprint: ["{{ default }}", String(code), details],
    });
  });

  it.each([
    "Deadline exceeded after 60.000s,name resolution: 0.008s,metadata filters: 0.001s,Waiting for LB pick",
    "Deadline exceeded after 59.999s,name resolution: 0.007s,metadata filters: 0.002s,Waiting for LB pick",
  ])("fingerprints other grpc failures by their code regardless of details (%s)", (details) => {
    const event = { exception: { values: [{ type: "Error", value: `4 DEADLINE_EXCEEDED: ${details}` }] } };

    config.beforeSend?.(event as never, { originalException: grpcError(4, details) });

    expect(event).toStrictEqual({
      exception: { values: [{ type: "Error", value: `4 DEADLINE_EXCEEDED: ${details}` }] },
      fingerprint: ["{{ default }}", "4"],
    });
  });

  it("fingerprints grpc failures found through an outer error", () => {
    const details = "Secret [projects/1/secrets/sandbox-redis-url] not found or has no versions.";
    const event = { exception: { values: [{ type: "Error", value: "wrapper" }] } };

    config.beforeSend?.(event as never, {
      originalException: new Error("wrapper", { cause: grpcError(5, details) }),
    });

    expect(event).toStrictEqual({
      exception: { values: [{ type: "Error", value: "wrapper" }] },
      fingerprint: ["{{ default }}", "5", details],
    });
  });

  it("keeps the fingerprint of grpc failures reported with one", () => {
    const event = {
      exception: { values: [{ type: "Error", value: "5 NOT_FOUND: missing" }] },
      fingerprint: ["{{ default }}", "known"],
    };

    config.beforeSend?.(event as never, { originalException: grpcError(5, "missing") });

    expect(event).toStrictEqual({
      exception: { values: [{ type: "Error", value: "5 NOT_FOUND: missing" }] },
      fingerprint: ["{{ default }}", "known"],
    });
  });

  it("fingerprints grpc failures reported with an unknown revert fingerprint", () => {
    const details = "Deadline exceeded after 60.000s";
    const event = {
      exception: { values: [{ type: "Error", value: `4 DEADLINE_EXCEEDED: ${details}` }] },
      fingerprint: ["{{ default }}", "unknown"],
    };

    config.beforeSend?.(event as never, { originalException: grpcError(4, details) });

    expect(event).toStrictEqual({
      exception: { values: [{ type: "Error", value: `4 DEADLINE_EXCEEDED: ${details}` }] },
      fingerprint: ["{{ default }}", "4"],
    });
  });

  it("replaces a trailing unknown revert reason of grpc failures", () => {
    const details = "Secret [projects/1/secrets/sandbox-redis-url] not found or has no versions.";
    const event = {
      exception: { values: [{ type: "Error", value: `5 NOT_FOUND: ${details}` }] },
      fingerprint: ["{{ default }}", "refund.exhausted", "unknown"],
    };

    config.beforeSend?.(event as never, { originalException: grpcError(5, details) });

    expect(event).toStrictEqual({
      exception: { values: [{ type: "Error", value: `5 NOT_FOUND: ${details}` }] },
      fingerprint: ["{{ default }}", "refund.exhausted", "5", details],
    });
  });

  it.each([
    ["google.cloud.secretmanager.v1.SecretManagerService", "14 UNAVAILABLE: No connection established", ["14"]],
    ["google.cloud.secretmanager.v1.SecretManagerService", "8 RESOURCE_EXHAUSTED: Quota exceeded", ["8"]],
    ["google.cloud.kms.v1.KeyManagementService", "14 UNAVAILABLE: No connection established", ["14"]],
  ])("fingerprints exhausted client retries by their api and retried code (%s, %s)", (api, retried, parts) => {
    const message = `Total timeout of API ${api} exceeded 600000 milliseconds retrying error Error: ${retried} before any response was received.`;
    const event = { exception: { values: [{ type: "Error", value: message }] } };

    config.beforeSend?.(event as never, { originalException: gaxError(message) });

    expect(event).toStrictEqual({
      exception: { values: [{ type: "Error", value: message }] },
      fingerprint: ["{{ default }}", "4", api, ...parts],
    });
  });

  it("fingerprints exhausted client retries without a retried error by their api", () => {
    const message =
      "Total timeout of API google.cloud.kms.v1.KeyManagementService exceeded 600000 milliseconds before any response was received.";
    const event = { exception: { values: [{ type: "Error", value: message }] } };

    config.beforeSend?.(event as never, { originalException: gaxError(message) });

    expect(event).toStrictEqual({
      exception: { values: [{ type: "Error", value: message }] },
      fingerprint: ["{{ default }}", "4", "google.cloud.kms.v1.KeyManagementService"],
    });
  });

  it("fingerprints exhausted client retries without an api by their retried code", () => {
    const message =
      "Exceeded maximum number of retries retrying error Error: 14 UNAVAILABLE before any response was received";
    const event = { exception: { values: [{ type: "Error", value: message }] } };

    config.beforeSend?.(event as never, { originalException: gaxError(message) });

    expect(event).toStrictEqual({
      exception: { values: [{ type: "Error", value: message }] },
      fingerprint: ["{{ default }}", "4", "14"],
    });
  });

  it("fingerprints grpc failures reported with their revert fingerprint", () => {
    const error = grpcError(4, "Deadline exceeded after 60.000s");
    const event = {
      exception: { values: [{ type: "Error", value: "4 DEADLINE_EXCEEDED" }] },
      fingerprint: revertFingerprint(error),
    };

    config.beforeSend?.(event as never, { originalException: error });

    expect(event).toStrictEqual({
      exception: { values: [{ type: "Error", value: "4 DEADLINE_EXCEEDED" }] },
      fingerprint: ["{{ default }}", "4"],
    });
  });

  it("fingerprints grpc resource failures without details by their code", () => {
    const event = { exception: { values: [{ type: "Error", value: "5 NOT_FOUND" }] } };

    config.beforeSend?.(event as never, {
      originalException: Object.assign(new Error("5 NOT_FOUND"), { code: 5, metadata: {} }),
    });

    expect(event).toStrictEqual({
      exception: { values: [{ type: "Error", value: "5 NOT_FOUND" }] },
      fingerprint: ["{{ default }}", "5"],
    });
  });

  it("keeps fingerprints of grpc failures ending in a known reason", () => {
    const event = {
      exception: { values: [{ type: "Error", value: "5 NOT_FOUND: missing" }] },
      fingerprint: ["{{ default }}", "unknown", "known"],
    };

    config.beforeSend?.(event as never, { originalException: grpcError(5, "missing") });

    expect(event).toStrictEqual({
      exception: { values: [{ type: "Error", value: "5 NOT_FOUND: missing" }] },
      fingerprint: ["{{ default }}", "unknown", "known"],
    });
  });

  it.each([
    ["string code", Object.assign(new Error("boom"), { code: "5", details: "missing", metadata: {} })],
    ["no metadata", Object.assign(new Error("boom"), { code: 5, details: "missing" })],
  ])("keeps errors that are not grpc failures (%s)", (_, error) => {
    const event = { exception: { values: [{ type: "Error", value: "boom" }] } };

    const result = config.beforeSend?.(event as never, { originalException: error });

    expect(result).toBe(event);
    expect(event).toStrictEqual({ exception: { values: [{ type: "Error", value: "boom" }] } });
  });

  it("stops grpc fingerprints at cyclic causes", () => {
    const error = cyclic();
    const event = { exception: { values: [{ type: "Error", value: "outer" }] } };

    const result = config.beforeSend?.(event as never, { originalException: error });

    expect(result).toBe(event);
    expect(event).toStrictEqual({ exception: { values: [{ type: "Error", value: "outer" }] } });
  });

  it("stops at cyclic causes", () => {
    const error = cyclic();
    const event = { exception: { values: [{ type: "Error", value: "outer" }] } };

    const result = config.beforeSend?.(event as never, { originalException: error });

    expect(result).toBe(event);
    expect(event).toStrictEqual({ exception: { values: [{ type: "Error", value: "outer" }] } });
  });

  it("stops at cyclic causes of reverts", () => {
    const error = cyclic();
    const event = { exception: { values: [{ type: "ContractFunctionExecutionError", value: "outer" }] } };

    const result = config.beforeSend?.(event as never, { originalException: error });

    expect(result).toBe(event);
    expect(event).toStrictEqual({
      exception: { values: [{ type: "ContractFunctionExecutionError", value: "outer" }] },
    });
  });

  it("names reverts after the first reason in the cause chain", () => {
    const error = new Error("outer", {
      cause: Object.assign(new Error("inner"), { data: { errorName: "Disagreement" } }),
    });
    const event = { exception: { values: [{ type: "ContractFunctionExecutionError", value: "outer" }] } };

    const result = config.beforeSend?.(event as never, { originalException: error });

    expect(result).toBe(event);
    expect(event).toStrictEqual({ exception: { values: [{ type: "Disagreement", value: "outer" }] } });
  });

  it("keeps reverts without a reason in the cause chain", () => {
    const error = new Error("outer", { cause: new Error("inner") });
    const event = { exception: { values: [{ type: "ContractFunctionExecutionError", value: "outer" }] } };

    const result = config.beforeSend?.(event as never, { originalException: error });

    expect(result).toBe(event);
    expect(event).toStrictEqual({
      exception: { values: [{ type: "ContractFunctionExecutionError", value: "outer" }] },
    });
  });

  it("renames the reported exception to its revert reason, not its deepest cause", () => {
    const reverted = new ContractFunctionRevertedError({
      abi: erc20Abi,
      data: "0x4e487b710000000000000000000000000000000000000000000000000000000000000011",
      functionName: "transfer",
    });
    const error = new ContractFunctionExecutionError(reverted, {
      abi: erc20Abi,
      args: [zeroAddress, 1n],
      functionName: "transfer",
    });
    const event = {
      exception: {
        values: [
          { type: "ContractFunctionRevertedError", value: reverted.message },
          { type: "ContractFunctionExecutionError", value: error.message },
        ],
      },
    };

    config.beforeSend?.(event as never, { originalException: error });

    expect(event.exception.values.map(({ type }) => type)).toStrictEqual(["ContractFunctionRevertedError", "Panic"]);
  });

  it("renames string reverts to their reason", () => {
    const reverted = new ContractFunctionRevertedError({
      abi: erc20Abi,
      data: "0x08c379a000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000014696e73756666696369656e742062616c616e6365000000000000000000000000",
      functionName: "transfer",
    });
    const event = { exception: { values: [{ type: "ContractFunctionRevertedError", value: reverted.message }] } };

    config.beforeSend?.(event as never, { originalException: reverted });

    expect(event.exception.values.map(({ type }) => type)).toStrictEqual(["insufficient balance"]);
  });

  it.each([
    [
      "generic errors",
      new Error("request 3f2a9c1e-77b1-4c2d-9e0f-1a2b3c4d5e6f failed\nbody"),
      origin("request <id> failed"),
    ],
    ["service outages", new ServiceError("Persona", 503, "<html><title>down</title></html>"), ["Persona", "503"]],
    ["typed service outages", new ServiceError("Panda", 500, '{"error":"InternalError"}'), ["Panda", "500"]],
    ["service client errors", new ServiceError("Persona", 404, "not found"), undefined],
    ["errors with a service but no status", Object.assign(new Error("boom"), { service: "Persona" }), origin("boom")],
  ])("fingerprints %s", (_, error, fingerprint) => {
    const event: { exception: object; fingerprint?: string[] } = {
      exception: { values: [{ type: error.name, value: error.message, stacktrace: app }] },
    };

    config.beforeSend?.(event as never, { originalException: error });

    expect(event.fingerprint).toStrictEqual(fingerprint);
  });

  it.each([
    ["default", ["{{ default }}"], ["Persona", "503"]],
    ["labeled", ["{{ default }}", "panda.retry"], ["Persona", "503", "panda.retry"]],
    ["custom", ["card-limit-reached"], ["card-limit-reached"]],
  ])("handles service outages reported with a %s fingerprint", (_, fingerprint, expected) => {
    const event = { exception: { values: [{ type: "Persona503", value: "503" }] }, fingerprint };

    config.beforeSend?.(event as never, { originalException: new ServiceError("Persona", 503) });

    expect(event.fingerprint).toStrictEqual(expected);
  });

  it("swaps the default of generic fingerprints for the origin frame", () => {
    const event = {
      exception: { values: [{ type: "Error", value: "boom", stacktrace: app }] },
      fingerprint: ["{{ default }}", "bad collection"],
    };

    config.beforeSend?.(event as never, { originalException: new Error("boom") });

    expect(event.fingerprint).toStrictEqual(origin("bad collection"));
  });

  it("swaps the default of grpc fingerprints for the origin frame", () => {
    const details = "Secret [projects/1/secrets/sandbox-poke-onesignal-apps] not found or has no versions.";
    const event: { exception: object; fingerprint?: string[] } = {
      exception: { values: [{ type: "Error", value: `5 NOT_FOUND: ${details}`, stacktrace: app }] },
    };

    config.beforeSend?.(event as never, { originalException: grpcError(5, details) });

    expect(event.fingerprint).toStrictEqual(origin("5", details));
  });

  it("groups reverts by their reason through the error type", () => {
    const error = Object.assign(new Error('The contract function "propose" reverted.\nreason'), {
      cause: { data: { errorName: "InsufficientLiquidity" } },
    });
    const event = {
      exception: { values: [{ type: "ContractFunctionExecutionError", value: error.message, stacktrace: app }] },
    };

    config.beforeSend?.(event as never, { originalException: error });

    expect(event).toStrictEqual({
      exception: { values: [{ type: "InsufficientLiquidity", value: error.message, stacktrace: app }] },
      fingerprint: origin('The contract function "propose" reverted.'),
    });
  });

  it.each([
    ["library frames", [{ type: "Error", value: "boom", stacktrace: { frames: [{ in_app: false }] } }]],
    ["a stacktrace without frames", [{ type: "Error", value: "boom", stacktrace: {} }]],
    ["no exception values", []],
  ])("keeps default grouping for errors with %s", (_, values) => {
    const event: { exception: object; fingerprint?: string[] } = { exception: { values } };

    config.beforeSend?.(event as never, { originalException: new Error("boom") });

    expect(event.fingerprint).toBeUndefined();
  });

  it("keeps explicit fingerprints of generic errors", () => {
    const event = {
      exception: { values: [{ type: "Error", value: "boom", stacktrace: app }] },
      fingerprint: ["orphan-card-adopted"],
    };

    config.beforeSend?.(event as never, { originalException: new Error("boom") });

    expect(event.fingerprint).toStrictEqual(["orphan-card-adopted"]);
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

  describe("request body", () => {
    const body = (config.integrations as Integration[]).find(({ name }) => name === "RequestBody");
    function process(event: unknown) {
      return body?.processEvent?.(event as ErrorEvent, {}, {} as never) as ErrorEvent;
    }

    it("drops the body of requests that ignore it", () => {
      const sdkProcessingMetadata = { ignoreRequestBody: true };

      expect(
        process({ sdkProcessingMetadata, request: { url: "https://exa.test/a", method: "POST", data: { b: "1" } } }),
      ).toStrictEqual({ sdkProcessingMetadata, request: { url: "https://exa.test/a", method: "POST" } });
      expect(process({ type: "transaction", sdkProcessingMetadata, request: { data: "{}" } })).toStrictEqual({
        type: "transaction",
        sdkProcessingMetadata,
        request: {},
      });
      expect(process({ sdkProcessingMetadata, message: "log" })).toStrictEqual({
        sdkProcessingMetadata,
        message: "log",
      });
    });

    it("filters only credentials from errors and traces", async () => {
      const previous = sentry.getClient();
      if (!previous) throw new Error("no client");
      const items: string[] = [];
      const client = new sentry.NodeClient({
        ...previous.getOptions(),
        dsn: "https://key@sentry.test/1",
        transport: (options) =>
          sentry.createTransport(options, ({ body: envelope }) => {
            items.push(String(envelope));
            return Promise.resolve({});
          }),
      });
      client.init();
      sentry.setCurrentClient(client);
      const server = createServer((_, response) => {
        sentry.captureException(new Error("boom"));
        response.end();
      }).listen(0);
      onTestFinished(async () => {
        sentry.setCurrentClient(previous);
        server.close();
        await client.close();
      });
      await once(server, "listening");
      await sentry.startNewTrace(() =>
        fetch(`http://localhost:${(server.address() as AddressInfo).port}/api/card`, {
          headers: {
            authorization: "Bearer secret-bearer",
            cookie: "credential_id=secret-credential.sig%3D; other=kept",
            "exa-test": "kept",
            sessionid: "secret-session",
            "x-session-id": "secret-challenge",
          },
        }),
      );
      await vi.waitFor(() => {
        for (const type of ["event", "transaction"]) {
          if (!items.some((item) => item.includes(`"type":"${type}"`))) throw new Error("not exported");
        }
      });

      const reported = items.join("\n");

      expect(reported).not.toMatch(/secret-(?:bearer|challenge|credential|session)/);
      expect(reported.match(/"cookies":\{"credential_id":"\[Filtered\]","other":"kept"\}/g)).toHaveLength(2);
      expect(reported.match(/"cookie":"credential_id=\[Filtered\]; other=kept"/g)).toHaveLength(2);
      expect(reported.match(/"exa-test":"kept"/g)).toHaveLength(2);
      expect(reported).toContain('"http.request.header.cookie.credential_id":"[Filtered]"');
      expect(reported).toContain('"http.request.header.cookie.other":"kept"');
    });

    it.each(["cookie", "header"])("filters only credentials from failed %s validations", (target) => {
      const cookies = { credential_id: "secret-credential.sig=", other: "kept" };
      const headers = {
        authorization: "Bearer secret-bearer",
        cookie: "credential_id=secret-credential.sig%3D; other=kept",
        referer: "https://exa.test/?email=kept",
        sessionid: "secret-session",
        "x-session-id": "secret-challenge",
      };

      expect(
        process({
          request: { cookies, headers },
          contexts: {
            other: { input: "secret-session" },
            validation: {
              success: false,
              target,
              issues: [
                {
                  received: '"secret-challenge"',
                  requirement: Boolean,
                  path: [{ input: headers, key: "x-session-id" }],
                },
                { received: "undefined", path: [{ input: cookies, key: "session_id" }] },
              ],
            },
          },
        }),
      ).toStrictEqual({
        request: {
          cookies: { credential_id: "[Filtered]", other: "kept" },
          headers: {
            authorization: "[Filtered]",
            cookie: "credential_id=[Filtered]; other=kept",
            referer: "https://exa.test/?email=kept",
            sessionid: "[Filtered]",
            "x-session-id": "[Filtered]",
          },
        },
        contexts: {
          other: { input: "secret-session" },
          validation: {
            success: false,
            target,
            issues: [
              {
                received: '"[Filtered]"',
                requirement: Boolean,
                path: [
                  {
                    input: {
                      authorization: "[Filtered]",
                      cookie: "credential_id=[Filtered]; other=kept",
                      referer: "https://exa.test/?email=kept",
                      sessionid: "[Filtered]",
                      "x-session-id": "[Filtered]",
                    },
                    key: "x-session-id",
                  },
                ],
              },
              {
                received: "undefined",
                path: [{ input: { credential_id: "[Filtered]", other: "kept" }, key: "session_id" }],
              },
            ],
          },
        },
      });
      expect(headers.sessionid).toBe("secret-session");
    });

    it("keeps failed body validations", () => {
      const validation = { success: false, target: "json", issues: [{ path: [{ input: { key: "secret-session" } }] }] };

      expect(
        process({ request: { headers: { sessionid: "secret-session" } }, contexts: { validation } }).contexts
          ?.validation,
      ).toBe(validation);
    });

    it("keeps values too short to be credentials", () => {
      const headers = { authorization: "a", "exa-test": "a a a" };

      expect(process({ request: { headers } })).toStrictEqual({ request: { headers } });
    });

    it("filters the offramp key out of the request", () => {
      expect(
        process({
          type: "transaction",
          request: {
            url: "https://exa.test/api/ramp/to?currency=ARS&key=alias.mp&a=1",
            query_string: "currency=ARS&key=alias.mp&a=1",
          },
        }),
      ).toStrictEqual({
        type: "transaction",
        request: {
          url: "https://exa.test/api/ramp/to?currency=ARS&key=[Filtered]&a=1",
          query_string: "currency=ARS&key=[Filtered]&a=1",
        },
      });
    });

    it("keeps the key of other requests", () => {
      expect(
        process({
          type: "transaction",
          request: { url: "https://exa.test/api/other?key=abc", query_string: "key=abc" },
        }),
      ).toStrictEqual({
        type: "transaction",
        request: { url: "https://exa.test/api/other?key=abc", query_string: "key=abc" },
      });
    });

    it.each([
      ["BRL", "maria%40mail.com"],
      ["BRL", "%2B5511987654321"],
      ["COP", "%40maria01"],
    ])("filters the %s offramp key %s out of the request", (currency, key) => {
      expect(
        process({
          type: "transaction",
          request: {
            url: `https://exa.test/api/ramp/to?currency=${currency}&key=${key}`,
            query_string: `currency=${currency}&key=${key}`,
          },
        }),
      ).toStrictEqual({
        type: "transaction",
        request: {
          url: `https://exa.test/api/ramp/to?currency=${currency}&key=[Filtered]`,
          query_string: `currency=${currency}&key=[Filtered]`,
        },
      });
    });

    it("keeps the body of other requests", () => {
      expect(process({ request: { url: "https://exa.test/a", data: { b: "1" } } })).toStrictEqual({
        request: { url: "https://exa.test/a", data: { b: "1" } },
      });
      expect(process({ sdkProcessingMetadata: {}, request: { data: "{}" } })).toStrictEqual({
        sdkProcessingMetadata: {},
        request: { data: "{}" },
      });
    });
  });

  describe("error causes", () => {
    it("adds the data of every cause to the contexts", () => {
      const service = new ServiceError(
        "Manteca",
        400,
        '{"internalStatus":"NO_FUNDS","message":"Insufficient funds."}',
        "NoFunds",
        "Insufficient funds.",
      );
      const error = new Error("pay refund principal underfunded", { cause: new Error("no funds", { cause: service }) });
      const event = { contexts: { Error: {} }, exception: { values: [] } };

      const result = describeCauses(event, { originalException: error });

      expect(result.contexts).toStrictEqual({
        Error: {},
        "cause 2: MantecaNoFunds": {
          service: "Manteca",
          status: 400,
          cause: '{"internalStatus":"NO_FUNDS","message":"Insufficient funds."}',
        },
      });
    });

    it("keeps the body of a reported service error", () => {
      const error = new ServiceError("Manteca", 403, '{"internalStatus":"DEBT_BLOCKED"}', "DebtBlocked");
      const event = { contexts: { MantecaDebtBlocked: { status: 403 } } };

      const result = describeCauses(event, { originalException: error });

      expect(result.contexts).toStrictEqual({
        MantecaDebtBlocked: { status: 403, cause: '{"internalStatus":"DEBT_BLOCKED"}' },
      });
    });

    it("labels causes by their depth", () => {
      const inner = Object.assign(new Error("inner"), { code: "57014" });
      const outer = Object.assign(new Error("outer", { cause: inner }), { code: "40P01" });
      const event = { contexts: {} };

      const result = describeCauses(event, { originalException: new Error("top", { cause: outer }) });

      expect(result.contexts).toStrictEqual({
        "cause 1: Error": { code: "40P01" },
        "cause 2: Error": { code: "57014" },
      });
    });

    it("stops at a cause seen before", () => {
      const first = Object.assign(new Error("first"), { code: "a" });
      const second = Object.assign(new Error("second", { cause: first }), { code: "b" });
      Object.assign(first, { cause: second });
      const event = { contexts: {} };

      const result = describeCauses(event, { originalException: first });

      expect(result.contexts).toStrictEqual({ "cause 1: Error": { code: "b" } });
    });

    it("adds the context of a reported service error without others", () => {
      const error = new ServiceError("Manteca", 403, '{"internalStatus":"DEBT_BLOCKED"}', "DebtBlocked");

      const result = describeCauses({}, { originalException: error });

      expect(result.contexts).toStrictEqual({ MantecaDebtBlocked: { cause: '{"internalStatus":"DEBT_BLOCKED"}' } });
    });

    it("adds cause contexts to events without others", () => {
      const cause = Object.assign(new Error("timeout"), { code: "57014" });

      const result = describeCauses({}, { originalException: new Error("failed", { cause }) });

      expect(result.contexts).toStrictEqual({ "cause 1: Error": { code: "57014" } });
    });

    it("truncates long causes", () => {
      const body = `<html>${"x".repeat(8193)}`;
      const cause = new ServiceError("Persona", 502, body);

      const result = describeCauses({}, { originalException: new ServiceError("Manteca", 500, body) });
      const chained = describeCauses({}, { originalException: new Error("failed", { cause }) });

      expect(result.contexts).toStrictEqual({ Manteca500: { cause: `${body.slice(0, 8192)}...` } });
      expect(chained.contexts).toStrictEqual({
        "cause 1: Persona502": { service: "Persona", status: 502, cause: `${body.slice(0, 8192)}...` },
      });
    });

    it("names errors without a name by their class", () => {
      class Unnamed extends Error {
        override name = "";
      }
      const cause = Object.assign(new Unnamed("inner"), { code: "a" });

      const result = describeCauses({}, { originalException: new Unnamed("outer", { cause: "body" }) });
      const chained = describeCauses({}, { originalException: new Error("top", { cause }) });

      expect(result.contexts).toStrictEqual({ Unnamed: { cause: "body" } });
      expect(chained.contexts).toStrictEqual({ "cause 1: Unnamed": { code: "a" } });
    });

    it("stringifies error properties of causes", () => {
      const cause = Object.assign(new Error("inner"), { error: new TypeError("bad"), body: "y".repeat(8193) });

      const result = describeCauses({}, { originalException: new Error("top", { cause }) });

      expect(result.contexts).toStrictEqual({
        "cause 1: Error": { error: "TypeError: bad", body: `${"y".repeat(8192)}...` },
      });
    });

    it("drops abis from plain contexts without changing them", () => {
      const call = { abi: erc20Abi, functionName: "transfer", args: [zeroAddress, 1n] };
      const tx = { abi: erc20Abi, call, empty: null };
      const bare = Object.assign(Object.create(null) as Record<string, unknown>, { abi: erc20Abi, to: zeroAddress });
      const date = new Date(0);
      const event = { contexts: { tx, bare, date, text: "hello", nested: { date } } };

      const result = describeCauses(event, { originalException: new Error("reverted") });

      expect(result.contexts).toStrictEqual({
        tx: { call: { functionName: "transfer", args: [zeroAddress, 1n] }, empty: null },
        bare: { to: zeroAddress },
        date,
        text: "hello",
        nested: { date },
      });
      expect(result.contexts?.date).toBe(date);
      expect(tx.abi).toBe(erc20Abi);
      expect(call.abi).toBe(erc20Abi);
    });

    it("cleans the event when a cause cannot be read", () => {
      const cause = Object.defineProperty(new Error("inner"), "data", {
        enumerable: true,
        get() {
          throw new Error("unreadable");
        },
      });
      const event = { contexts: { tx: { abi: erc20Abi } } };

      const result = describeCauses(event, { originalException: new Error("top", { cause }) });

      expect(result.contexts).toStrictEqual({ tx: {}, "cause walk": { error: "Error: unreadable" } });
    });

    it("cleans the event when a cause failure cannot be read", () => {
      const cause = Object.defineProperty(new Error("inner"), "data", {
        enumerable: true,
        get() {
          throw Object.assign(new Error("unreadable"), {
            toString() {
              throw new Error("unprintable");
            },
          });
        },
      });
      const event = { contexts: { tx: { abi: erc20Abi } } };

      const result = describeCauses(event, { originalException: new Error("top", { cause }) });

      expect(result.contexts).toStrictEqual({ tx: {}, "cause walk": { error: "unreadable" } });
    });

    it("keeps the event when a context cannot be read", () => {
      const event = {
        contexts: {
          tx: {
            get call() {
              throw new Error("unreadable");
            },
          },
        },
      };

      expect(describeCauses(event, { originalException: new Error("top") })).toBe(event);
    });

    it("cleans frames and titles when a cause cannot be read", () => {
      const cause = Object.defineProperty(new Error("inner"), "data", {
        enumerable: true,
        get() {
          throw new Error("unreadable");
        },
      });
      const event = {
        exception: {
          values: [
            { type: "Error", value: "x:\ny", stacktrace: { frames: [{ in_app: true, module: "index", lineno: 1 }] } },
          ],
        },
      };

      const result = describeCauses(event, { originalException: new Error("top", { cause }) });

      expect(result.exception?.values).toStrictEqual([
        { type: "Error", value: "x: y", stacktrace: { frames: [{ in_app: true, lineno: 1 }] } },
      ]);
    });

    it("keeps exception values that are not strings", () => {
      const event = { exception: { values: [{ type: "Error", value: 404 }] } };

      const result = describeCauses(event as never, { originalException: new Error("x") });

      expect(result.exception?.values).toStrictEqual([{ type: "Error", value: 404 }]);
    });

    it("drops abis from error contexts", () => {
      const event = {
        contexts: { ContractFunctionExecutionError: { abi: erc20Abi, functionName: "transfer" }, empty: undefined },
      };

      const result = describeCauses(event, { originalException: new Error("reverted") });

      expect(result.contexts).toStrictEqual({
        ContractFunctionExecutionError: { functionName: "transfer" },
        empty: undefined,
      });
    });

    it("drops bundle chunk names from in-app frames", () => {
      const event = {
        exception: {
          values: [
            {
              type: "Error",
              value: "failed",
              stacktrace: {
                frames: [
                  { filename: "/prod/server/node_modules/bullmq/worker.js", module: "bullmq:worker", in_app: false },
                  { filename: "/prod/server/dist/index.cjs", module: "index", function: "withdraw", in_app: true },
                ],
              },
            },
          ],
        },
      };

      const result = describeCauses(event, {});

      expect(result.exception?.values?.[0]?.stacktrace?.frames).toStrictEqual([
        { filename: "/prod/server/node_modules/bullmq/worker.js", module: "bullmq:worker", in_app: false },
        { filename: "/prod/server/dist/index.cjs", function: "withdraw", in_app: true },
      ]);
    });

    it("titles errors with the line their first line introduces", () => {
      const event = {
        exception: {
          values: [
            { type: "Error", value: "inner:\nkept" },
            {
              type: "Panic",
              value:
                'The contract function "collectDebit" reverted with the following reason:\nArithmetic operation resulted in underflow or overflow.\n\nVersion: viem',
            },
          ],
        },
      };

      const result = describeCauses(event, {});

      expect(result.exception?.values?.map(({ value }) => value)).toStrictEqual([
        "inner:\nkept",
        'The contract function "collectDebit" reverted with the following reason: Arithmetic operation resulted in underflow or overflow.\n\nVersion: viem',
      ]);
    });
  });

  it("turns on spotlight and console logs on localhost", () => {
    expect(config.environment).toBe("localhost");
    expect(config.spotlight).toBe(true);
    expect((config.integrations as Integration[]).map(({ name }) => name)).toContain("ConsoleLogs");
  });

  it("keeps spotlight and console logs off outside localhost", async () => {
    vi.stubEnv("APP_STACK", "sandbox");
    vi.stubEnv("K_SERVICE", "sandbox-panda");
    const init = vi.spyOn(require("@sentry/node") as typeof sentry, "init").mockImplementation(() => undefined);
    reload();
    vi.resetModules();
    try {
      const { default: sandbox } = (await import("../instrument.cjs")) as { default: typeof config };

      expect(init).toHaveBeenCalledExactlyOnceWith(sandbox);
      expect(sandbox.environment).toBe("sandbox");
      expect(sandbox.serverName).toBe("sandbox-panda");
      expect(sandbox.spotlight).toBe(false);
      expect((sandbox.integrations as Integration[]).map(({ name }) => name)).not.toContain("ConsoleLogs");
    } finally {
      init.mockRestore();
      reload();
    }
  });

  it("adds the cloud run module to http transaction names", () => {
    vi.stubEnv("K_SERVICE", "localhost-panda");
    const transaction = { contexts: { trace: { op: "http.server" } }, transaction: "POST /" };

    const result = config.beforeSendTransaction?.(transaction as never, {} as never);

    expect(result).toBe(transaction);
    expect(transaction.transaction).toBe("POST / · panda");
  });

  it("keeps names of transactions that are not http routes", () => {
    vi.stubEnv("K_SERVICE", "localhost-manteca");
    const transaction = { contexts: { trace: { op: "pay.hook" } }, transaction: "synthetic completed" };

    const result = config.beforeSendTransaction?.(transaction as never, {} as never);

    expect(result).toBe(transaction);
    expect(transaction.transaction).toBe("synthetic completed");
  });

  it("keeps transaction names outside cloud run", () => {
    vi.stubEnv("K_SERVICE", "");
    const transaction = { contexts: { trace: { op: "http.server" } }, transaction: "POST /" };

    const result = config.beforeSendTransaction?.(transaction as never, {} as never);

    expect(result).toBe(transaction);
    expect(transaction.transaction).toBe("POST /");
  });

  it("drops ignored transactions", () => {
    vi.stubEnv("K_SERVICE", "sandbox-panda");
    const transaction = { extra: { "exa.ignore": true }, transaction: "POST /" };

    const result = config.beforeSendTransaction?.(transaction as never, {} as never);

    expect(result).toBeNull();
    expect(transaction.transaction).toBe("POST /");
  });
});

function reload() {
  for (const id of ["@exactly/common/domain", "@exactly/common/stack", "../instrument.cjs"]) {
    Reflect.deleteProperty(require.cache, require.resolve(id));
  }
}

function grpcError(code: number, details: string) {
  return Object.assign(new Error(`${code} ${details}`), { code, details, metadata: {} });
}

function gaxError(message: string) {
  return Object.assign(new Error(message), { code: 4, metadata: undefined, statusDetails: undefined });
}

function cyclic() {
  const error = new Error("outer");
  const inner = new Error("inner", { cause: error });
  let reads = 0;
  Object.defineProperty(error, "cause", {
    get() {
      if (++reads > 8) throw new Error("cause walk did not stop");
      return inner;
    },
  });
  return error;
}
