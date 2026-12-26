const { consoleLoggingIntegration, extraErrorDataIntegration, init } = require("@sentry/node");
const { nodeProfilingIntegration } = require("@sentry/profiling-node");
const { env } = require("node:process");

const stableMessage = require("@exactly/common/stableMessage");
const stack = require("@exactly/common/stack");

const development = stack === "localhost";
const maxValueLength = 8192;

/** @type {import("@sentry/node").NodeOptions} */
const config = {
  dsn: env.SENTRY_DSN,
  release: require("./generated/release"),
  environment: stack,
  serverName: env.K_SERVICE,
  tracesSampler: ({ attributes, parentSampled }) => parentSampled ?? (attributes?.["db.system.name"] ? 0 : 1),
  strictTraceContinuation: true,
  streamGenAiSpans: false,
  profilesSampleRate: 1,
  attachStacktrace: true,
  maxValueLength,
  normalizeDepth: 69,
  enableLogs: true,
  integrations: [
    nodeProfilingIntegration(),
    extraErrorDataIntegration({ depth: 69, captureErrorCause: false }),
    {
      name: "ErrorCauses",
      processEvent: (event, hint) => {
        try {
          try {
            const seen = new Set();
            let error = hint.originalException;
            for (let depth = 0; error instanceof Error && !seen.has(error); ++depth) {
              seen.add(error);
              const name = error.name || error.constructor.name;
              if (depth === 0) {
                if (error.cause !== undefined && !(error.cause instanceof Error)) {
                  event.contexts = {
                    ...event.contexts,
                    [name]: { ...event.contexts?.[name], cause: truncate(error.cause) },
                  };
                }
              } else {
                /** @type {Record<string, unknown>} */
                const data = {};
                for (const [key, value] of Object.entries(error)) {
                  if (!["abi", "cause", "message", "name", "stack"].includes(key)) {
                    data[key] = value instanceof Error ? String(value) : truncate(value);
                  }
                }
                if (error.cause !== undefined && !(error.cause instanceof Error)) data.cause = truncate(error.cause);
                if (Object.keys(data).length > 0)
                  event.contexts = { ...event.contexts, [`cause ${depth}: ${name}`]: data };
              }
              error = error.cause;
            }
          } catch (error) {
            let message;
            try {
              message = String(error);
            } catch {
              message = "unreadable";
            }
            event.contexts = { ...event.contexts, "cause walk": { error: message } };
          }
          if (event.contexts) {
            event.contexts = Object.fromEntries(
              Object.entries(event.contexts).map(([key, context]) => [
                key,
                plain(context)
                  ? Object.fromEntries(
                      Object.entries(omitAbi(context)).map(([field, value]) => [
                        field,
                        plain(value) ? omitAbi(value) : value,
                      ]),
                    )
                  : context,
              ]),
            );
          }
          for (const value of event.exception?.values ?? []) {
            for (const frame of value.stacktrace?.frames ?? []) if (frame.in_app) delete frame.module;
          }
          const outer = event.exception?.values?.at(-1);
          if (typeof outer?.value === "string") outer.value = outer.value.replace(/^([^\n]*:)\n+(?=\S)/, "$1 ");
          return event;
        } catch {
          return event;
        }
      },
    },
    {
      name: "RequestBody",
      processEvent: (event) => {
        if (!event.request) return event;
        if (event.sdkProcessingMetadata?.ignoreRequestBody) delete event.request.data;
        const to = rampTo(event.request.url);
        if (event.request.url) event.request.url = clean(event.request.url, to);
        if (typeof event.request.query_string === "string") {
          event.request.query_string = clean(event.request.query_string, to);
        }
        const { cookies, headers } = event.request;
        const secrets = [
          cookies?.credential_id,
          headers?.authorization,
          headers?.sessionid,
          headers?.["x-session-id"],
        ].flatMap((secret) => (secret && secret.length > 10 ? [secret] : []));
        if (cookies) event.request.cookies = redact(cookies, secrets);
        if (headers) event.request.headers = redact(headers, secrets);
        if (event.contexts?.validation && ["cookie", "header"].includes(String(event.contexts.validation.target))) {
          event.contexts.validation = redact(event.contexts.validation, secrets);
        }
        return event;
      },
    },
    ...(development ? [consoleLoggingIntegration()] : []),
  ],
  beforeBreadcrumb: (breadcrumb) => {
    if (breadcrumb.data) scrub(breadcrumb.data);
    return breadcrumb;
  },
  beforeSendSpan: (span) => {
    const to = rampTo(span.description) || Object.values(span.data).some((value) => rampTo(value));
    scrub(span.data, to);
    if (span.description) span.description = clean(span.description, to);
    return span;
  },
  beforeSend: (event, hint) => {
    const exception = event.exception?.values?.at(-1);
    if (
      exception &&
      (exception.type === "ContractFunctionExecutionError" ||
        exception.type === "ContractFunctionRevertedError" ||
        exception.type === "BaseError")
    ) {
      /** @typedef {{ cause?: unknown; data?: { errorName?: string }; reason?: string; signature?: string }} RevertError */
      const visited = new Set();
      for (
        let error = /** @type {RevertError | undefined} */ (hint.originalException);
        error && !visited.has(error);
        error = /** @type {RevertError | undefined} */ (error.cause)
      ) {
        visited.add(error);
        const reason =
          (error.data?.errorName === "Error" ? error.reason : error.data?.errorName) ?? error.reason ?? error.signature;
        if (reason) {
          exception.type = reason;
          break;
        }
      }
    }
    const visited = new Set();
    for (
      let error = /** @type {{ cause?: unknown; query?: unknown } | undefined} */ (hint.originalException);
      error && !visited.has(error);
      error = /** @type {{ cause?: unknown; query?: unknown } | undefined} */ (error.cause)
    ) {
      visited.add(error);
      if (typeof error.query === "string" && error.cause instanceof Error) {
        for (const value of event.exception?.values ?? []) {
          if (value.value?.startsWith("Failed query: ")) {
            value.type = "DrizzleQueryError";
            value.value = error.cause.message;
          }
        }
        const { code } = /** @type {Error & { code?: unknown }} */ (error.cause);
        if (typeof code === "string") event.fingerprint ??= ["{{ default }}", code];
        break;
      }
    }
    /** @typedef {{ cause?: unknown; code?: unknown; details?: unknown; message?: unknown; metadata?: unknown }} GrpcError */
    const walked = new Set();
    for (
      let error = /** @type {GrpcError | undefined} */ (hint.originalException);
      error && !walked.has(error);
      error = /** @type {GrpcError | undefined} */ (error.cause)
    ) {
      walked.add(error);
      if (typeof error.code === "number" && (error.metadata || "statusDetails" in error)) {
        const fingerprint = event.fingerprint ?? ["{{ default }}", "unknown"];
        if (fingerprint.at(-1) === "unknown") {
          const api = /^Total timeout of API (\S+)/.exec(String(error.message))?.[1];
          const retried = /retrying error \S+ (\d+) /.exec(String(error.message))?.[1];
          event.fingerprint = [
            ...fingerprint.slice(0, -1),
            String(error.code),
            ...([5, 7, 9].includes(error.code) && typeof error.details === "string" ? [error.details] : []),
            ...(api ? [api] : []),
            ...(retried ? [retried] : []),
          ];
        }
        break;
      }
    }
    const error = /** @type {Error & { service?: unknown; status?: unknown }} */ (hint.originalException);
    if (error instanceof Error && typeof error.service === "string" && typeof error.status === "number") {
      if (error.status >= 500 && (!event.fingerprint || event.fingerprint[0] === "{{ default }}")) {
        event.fingerprint = [error.service, String(error.status), ...(event.fingerprint?.slice(1) ?? [])];
      }
    } else if (error instanceof Error && event.exception?.values?.at(-1)?.stacktrace?.frames?.some((f) => f.in_app)) {
      const origin = ["{{ error.type }}", "{{ stack.abs_path }}", "{{ stack.function }}"];
      if (!event.fingerprint) event.fingerprint = [...origin, stableMessage(error.message)];
      else if (event.fingerprint[0] === "{{ default }}") event.fingerprint = [...origin, ...event.fingerprint.slice(1)];
    }
    const synthetic = event.exception?.values?.[0];
    if (event.message && synthetic?.mechanism?.synthetic && synthetic.stacktrace) {
      event.threads = { values: [{ stacktrace: synthetic.stacktrace, crashed: false, current: true }] };
      event.exception = undefined;
    }
    return event;
  },
  beforeSendTransaction: (transaction) => {
    if (transaction.extra?.["exa.ignore"]) return null;
    if (env.K_SERVICE && transaction.contexts?.trace?.op === "http.server") {
      transaction.transaction = `${transaction.transaction} · ${env.K_SERVICE.replace(`${stack}-`, "")}`;
    }
    return transaction;
  },
  spotlight: development,
};
init(config);

/** @param {Record<string, unknown>} object */
function omitAbi(object) {
  return /** @type {Record<string, unknown>} */ (
    Object.fromEntries(Object.entries(object).filter(([key]) => key !== "abi"))
  );
}

/**
 * @param {Record<string, unknown>} data
 * @param {boolean} [to] whether the data belongs to a request to `/ramp/to`
 */
function scrub(data, to = Object.values(data).some((value) => rampTo(value))) {
  for (const [key, value] of Object.entries(data)) {
    if (typeof value === "string")
      data[key] = /cookie\.\s*credential_id$/.test(key) ? "[Filtered]" : redact(clean(value, to), []);
  }
}

/**
 * @param {string} value
 * @param {boolean} to whether the value belongs to a request to `/ramp/to`, the only route with a `key` to filter
 */
function clean(value, to) {
  const filtered = value
    .replaceAll(/(email=)[^&#]*/g, "$1[Filtered]")
    .replaceAll(/(withdraw-destination\/)[^/?#]*/g, "$1[Filtered]");
  return to ? filtered.replaceAll(/((?:^|[?&])(?:k|%6b)(?:e|%65)(?:y|%79)=)[^&#]*/gi, "$1[Filtered]") : filtered;
}

/**
 * @template T
 * @param {T} value
 * @param {string[]} secrets
 * @returns {T} the value with each secret filtered
 */
function redact(value, secrets) {
  if (typeof value === "string") {
    return /** @type {T} */ (
      secrets.reduce(
        (text, secret) => text.replaceAll(secret, "[Filtered]"),
        value.replaceAll(/(credential_id=)[^;\s]*/g, "$1[Filtered]"),
      )
    );
  }
  if (Array.isArray(value))
    return /** @type {T} */ (value.map((item) => /** @type {unknown} */ (redact(item, secrets))));
  if (!plain(value)) return value;
  return /** @type {T} */ (
    Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item, secrets)]))
  );
}

/** @param {unknown} value */
function rampTo(value) {
  return typeof value === "string" && /\/ramp\/to(?:[?#]|$)/.test(value);
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>} whether the value is a plain object
 */
function plain(value) {
  if (typeof value !== "object" || value === null) return false;
  const prototype = /** @type {unknown} */ (Object.getPrototypeOf(value));
  return prototype === Object.prototype || prototype === null;
}

/** @param {unknown} value */
function truncate(value) {
  return typeof value === "string" && value.length > maxValueLength ? `${value.slice(0, maxValueLength)}...` : value;
}

module.exports = config;
