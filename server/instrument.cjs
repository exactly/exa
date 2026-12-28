const { normalize } = require("@sentry/core");
const {
  consoleLoggingIntegration,
  extraErrorDataIntegration,
  httpIntegration,
  init,
  spanToJSON,
} = require("@sentry/node");
const { nodeProfilingIntegration } = require("@sentry/profiling-node");
const { isIP } = require("node:net");
const { env } = require("node:process");
const { isAddress } = require("viem");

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
  tracesSampler: ({ attributes, parentSampled }) => parentSampled ?? (attributes["db.system.name"] ? 0 : 1),
  strictTraceContinuation: true,
  profileSessionSampleRate: 1,
  profileLifecycle: "trace",
  attachStacktrace: true,
  maxValueLength,
  normalizeDepth: 69,
  dataCollection: {
    userInfo: false,
    cookies: false,
    httpHeaders: {
      request: { deny: ["forwarded", "-ip", "remote-", "via", "-user"] },
      response: { deny: ["forwarded", "-ip", "remote-", "via", "-user"] },
    },
    httpBodies: ["incomingRequest"],
    urlQueryParams: { deny: ["forwarded", "-ip", "remote-", "via", "-user"] },
    genAI: { inputs: false, outputs: false },
    databaseQueryData: false,
    graphQL: { document: false, variables: false },
  },
  integrations: [
    httpIntegration({
      ignoreIncomingRequests: (path) => !env.K_SERVICE && !/^\/(?:api|hooks|\.well-known)(?:\/|$)/.test(path),
    }),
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
      name: "ServiceNames",
      setup(client) {
        client.on("spanEnd", (span) => {
          const { attributes, is_segment: segment, name } = spanToJSON(span);
          if (!segment || !env.K_SERVICE || attributes["sentry.op"] !== "http.server") return;
          const source = attributes["sentry.segment.name.source"];
          span.updateName(`${name} · ${env.K_SERVICE.replace(`${stack}-`, "")}`);
          if (typeof source === "string") span.setAttribute("sentry.segment.name.source", source);
        });
      },
    },
    ...(development ? [consoleLoggingIntegration()] : []),
  ],
  beforeBreadcrumb: (breadcrumb) => {
    if (breadcrumb.data) scrub(breadcrumb.data);
    return breadcrumb;
  },
  beforeSendSpan: (span) => {
    const to = rampTo(span.name) || Object.values(span.attributes).some((value) => rampTo(value));
    span.name = filter(span.name, to);
    scrub(span.attributes, to);
    const body = span.attributes["http.request.body.data"];
    if (typeof body === "string") span.attributes["http.request.body.data"] = /** @type {string} */ (redact("", body));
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
    const to = rampTo(event.request?.url);
    if (event.request?.url) event.request.url = filter(event.request.url, to);
    if (typeof event.request?.query_string === "string") {
      event.request.query_string = filter(event.request.query_string, to);
    }
    return Object.assign(event, conceal({ request: event.request, contexts: event.contexts, extra: event.extra }));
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
  for (const [key, value] of Object.entries(data)) if (typeof value === "string") data[key] = filter(value, to);
}

/**
 * @param {string} value
 * @param {boolean} to whether the value belongs to a request to `/ramp/to`, the only route with a `key` to filter
 */
function filter(value, to) {
  const filtered = value
    .replaceAll(/(email=)[^&#]*/g, "$1[Filtered]")
    .replaceAll(/(withdraw-destination\/)[^/?#]*/g, "$1[Filtered]");
  return to ? filtered.replaceAll(/((?:^|[?&])(?:k|%6b)(?:e|%65)(?:y|%79)=)[^&#]*/gi, "$1[Filtered]") : filtered;
}

/** @param {unknown} value */
function rampTo(value) {
  return typeof value === "string" && /\/ramp\/to(?:[?#]|$)/.test(value);
}

/**
 * @template T
 * @param {T} value
 * @returns {T} the value with personal data redacted
 */
function conceal(value) {
  const concealed = /** @type {unknown} */ (JSON.parse(JSON.stringify(normalize(value), redact)));
  return /** @type {T} */ (concealed);
}

/**
 * @this {unknown}
 * @param {string} key
 * @param {unknown} value
 * @returns {unknown} the value, or its redaction
 */
function redact(key, value) {
  if (sensitive(key, value) || (["input", "issues", "message", "received", "value"].includes(key) && leaks(this))) {
    return "[redacted]";
  }
  if (typeof value !== "string" || !/^\s*(?:["{]|\[\s*(?:[-\d"[\]{]|true\b|false\b|null\b))/.test(value)) return value;
  try {
    const parsed = /** @type {unknown} */ (JSON.parse(value));
    const redacted = JSON.stringify(parsed, redact);
    return redacted === JSON.stringify(parsed) ? value : redacted;
  } catch {
    return "[redacted]";
  }
}

/**
 * @param {unknown} holder
 * @returns {boolean} whether the holder points at personal data
 */
function leaks(holder) {
  if (typeof holder !== "object" || holder === null) return false;
  if ("key" in holder && typeof holder.key === "string" && sensitive(holder.key)) return true;
  return "path" in holder && Array.isArray(holder.path) && holder.path.some((item) => leaks(item));
}

/**
 * @param {string} key
 * @param {unknown} [value]
 * @returns {boolean} whether the key holds personal data
 */
function sensitive(key, value) {
  if (key === "contact") return typeof value === "string";
  if (key === "recipient") return typeof value !== "string" || !isAddress(value, { strict: false });
  if (key === "destination" || key === "to") {
    if (typeof value === "string") return !isAddress(value, { strict: false });
    return typeof value !== "object" || value === null || Array.isArray(value);
  }
  return (
    key
      .split(".")
      .some(
        (part) =>
          /^ubo(?:[-_A-Z]|$)/.test(part) ||
          [part, part.replace(/[-_]\d+$/, "")].some((name) =>
            personal.has(name.replaceAll(/[-_]\w/g, (match) => match.slice(1).toUpperCase())),
          ),
      ) &&
    !(key === "address" && typeof value === "string" && (isAddress(value, { strict: false }) || isIP(value) !== 0))
  );
}

const personal = new Set([
  "accountNumber",
  "accountOwnerName",
  "address",
  "addressCity",
  "addressPostalCode",
  "addressStreet1",
  "addressStreet2",
  "addressSubdivision",
  "addressSubdivisionAbbr",
  "applicationCompletionLink",
  "applicationExternalVerificationLink",
  "authUserEmail",
  "authUserLastName",
  "authUserName",
  "beneficiaryAddress",
  "beneficiaryBusinessName",
  "beneficiaryFirstName",
  "beneficiaryLastName",
  "beneficiaryName",
  "billing",
  "birthDate",
  "birthdate",
  "birthplace",
  "brCode", // cspell:ignore brcode
  "caption",
  "clabe", // cspell:ignore clabe
  "clabeNumber",
  "collectedEmailAddress",
  "contacts",
  "documentNumber",
  "email",
  "emailAddress",
  "expirationMonth",
  "expirationYear",
  "first",
  "firstName",
  "fromLegalId",
  "fromUserId",
  "identificationNumber",
  "identificationNumbers",
  "ipAddress",
  "last",
  "last4",
  "lastName",
  "legalId",
  "line1",
  "line2",
  "memo",
  "middle",
  "middleName",
  "nameFirst",
  "nameLast",
  "nameMiddle",
  "nameSuffix",
  "nationalId",
  "originator",
  "originatorAccount",
  "originatorName",
  "paymentRecipientLegalId",
  "phoneCountryCode",
  "phoneNumber",
  "pixKey",
  "postalCode",
  "routingNumber",
  "selfiePhoto",
  "shipping",
  "socialSecurityNumber",
  "street1",
  "street2",
  "surname",
  "text",
  "tin",
  "toLegalId",
  "userEmail",
  "userFirstName",
  "userLastName",
  "userLegalId",
]);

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
