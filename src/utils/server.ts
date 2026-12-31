import { AppState, Platform } from "react-native";
import { get as assert, create } from "react-native-passkeys";

import { getCalendars } from "expo-localization";

import { sdk } from "@farcaster/miniapp-sdk";
import { getTraceData, SEMANTIC_ATTRIBUTE_SENTRY_SOURCE, setHttpStatus, startNewTrace } from "@sentry/browser";
import { getActiveSpan, startInactiveSpan, withActiveSpan } from "@sentry/react-native";
import { base64URLStringToBuffer } from "@simplewebauthn/browser";
import { infiniteQueryOptions, onlineManager, type InfiniteData } from "@tanstack/react-query";
import { getConnection, signMessage } from "@wagmi/core";
import { hc, parseResponse, type InferRequestType, type InferResponseType } from "hono/client";
import i18n from "i18next";
import { check, number, object, parse, picklist, pipe, regex, safeParse, string, ValiError } from "valibot";

import AUTH_EXPIRY from "@exactly/common/AUTH_EXPIRY";
import deriveAddress from "@exactly/common/deriveAddress";
import domain from "@exactly/common/domain";
import { Credential } from "@exactly/common/validation";

import { answered, base, ping } from "./connectivity";
import { login as loginIntercom, type Session } from "./intercom";
import { decrypt, decryptPIN, encryptPIN, session } from "./panda";
import queryClient, { APIError, isServer, NetworkError, type AuthMethod } from "./queryClient";
import reportError, { classifyError, requestSpans } from "./reportError";
import { isBusiness } from "./useIsBusiness";
import ownerConfig, { reconnected, walletChainId } from "./wagmi/owner";

import type { Hex } from "@exactly/common/validation";
import type { ExaAPI } from "@exactly/server/api"; // eslint-disable-line @nx/enforce-module-boundaries
import type { Span } from "@sentry/react-native";
import type { InferOutput } from "valibot";

let issued: undefined | { at: number; expires: number };
queryClient.setQueryDefaults<number | undefined>(["auth"], {
  retry: (count, error) => count === 0 && error instanceof Error && "abandoned" in error,
  retryDelay: 0,
  enabled: false,
  staleTime: AUTH_EXPIRY,
  gcTime: isServer ? Infinity : AUTH_EXPIRY,
  queryFn: async ({ signal }) => {
    const method = queryClient.getQueryData<AuthMethod>(["method"]);
    const query = queryClient.getQueryCache().find({ queryKey: ["auth"], exact: true });
    if (method === "siwe") {
      await reconnected();
      if (queryClient.getQueryCache().find({ queryKey: ["auth"], exact: true }) !== query) return 0;
    }
    const stored = queryClient.getQueryData<Credential>(["credential"]);
    const current = stored?.credentialId;
    const owner = method === "siwe" ? getConnection(ownerConfig).address : current;
    if (method === "siwe" && (!owner || (current && owner.toLowerCase() !== current.toLowerCase()))) {
      return queryClient.getQueryData<number>(["auth"]) ?? 0;
    }
    const chainId = method === "siwe" ? walletChainId() : undefined;
    const get = await api.auth.authentication.$get(
      { query: { credentialId: owner, ...(chainId && { chainId: String(chainId) }) } },
      { init: { signal: deadline(signal) } },
    );
    if (!get.ok) {
      const { code } = await get.json();
      throw new APIError("GET", get, code);
    }
    const sessionId = get.headers.get("x-session-id");
    const options = await get.json();
    const asked = Date.now();
    const json: InferRequestType<typeof api.auth.authentication.$post>["json"] =
      options.method === "siwe"
        ? {
            method: "siwe" as const,
            id: options.address,
            signature: await signMessage(ownerConfig, { account: options.address, message: options.message }),
          }
        : await settled(
            assert({
              ...options,
              rpId: stored ? (stored.rpId ?? domain) : options.rpId,
              extensions: options.extensions as Record<string, unknown> | undefined,
            }),
            "Passkey Get",
            options.timeout,
          ).then((assertion) => {
            if (!assertion) throw new Error("bad assertion");
            return { method: "webauthn" as const, ...assertion };
          });
    const post = await api.auth.authentication.$post(
      { json },
      { init: { signal: deadline(signal) }, headers: authHeaders(sessionId) },
    );
    if (!post.ok) {
      const { code } = await post.json();
      throw Object.assign(new APIError("POST", post, code), {
        assertion: json.id,
        owner,
        elapsed: Date.now() - asked,
        attachment: "authenticatorAttachment" in json ? json.authenticatorAttachment : undefined,
        backupEligible:
          json.method === "webauthn"
            ? ((new Uint8Array(base64URLStringToBuffer(json.response.authenticatorData))[32] ?? 0) & 0x08) !== 0
            : undefined,
      });
    }
    forgetReferral();
    const result = await post.json();
    const { expires, intercomToken, credentialId, factory, x, y, salt } = result;
    if (queryClient.getQueryCache().find({ queryKey: ["auth"], exact: true }) !== query) return 0;
    queryClient.setQueryData(["credential"], {
      credentialId,
      factory,
      x,
      y,
      salt,
      rpId: "rpId" in result ? result.rpId : undefined,
    });
    await loginIntercom(deriveAddress(factory, { x, y, salt }), intercomToken, expires);
    issued = { at: Date.now(), expires: parse(Auth, expires) };
    return issued.expires;
  },
  meta: {
    dropError: (error) => {
      if (error instanceof ValiError || (error instanceof APIError && error.text === "other tenant")) return true;
      const { bundleCancelled, passkeyCancelled, passkeyNotAllowed, walletRejected } = classifyError(error);
      return bundleCancelled || passkeyCancelled || passkeyNotAllowed || walletRejected;
    },
    warnError: (error) => classifyError(error).passkeyWarning || isUnlinked(error),
  },
});

export function isUnlinked(error: unknown) {
  return error instanceof APIError && error.text === "no credential" && "owner" in error && error.owner === undefined;
}

const Referral = pipe(string(), regex(/^[\w-]{1,32}$/));
let referral = rememberReferral();

const api = hc<ExaAPI>(base, {
  init: { credentials: "include" },
  fetch: async (input: Request | string | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    if (Platform.OS !== "web" && i18n.language) headers.set("Accept-Language", i18n.language);
    if (Platform.OS === "ios") headers.set("Client-Platform", Platform.OS);
    const { timeZone } = getCalendars()[0];
    if (timeZone) headers.set("time-zone", timeZone);
    if (await sdk.isInMiniApp()) {
      const { client } = await sdk.context;
      headers.set("Client-Fid", String(client.clientFid));
    }
    const method = init?.method ?? "GET";
    const url = input instanceof Request ? input.url : String(input);
    const expires = queryClient.getQueryData<number>(["auth"]);
    const root =
      headers.has("sentry-trace") || getActiveSpan()
        ? undefined
        : startNewTrace(() =>
            startInactiveSpan({
              name: `${method} ${new URL(url).pathname}`,
              op: "app.request",
              attributes: { [SEMANTIC_ATTRIBUTE_SENTRY_SOURCE]: "url" },
            }),
          );
    const response = await (
      root
        ? withActiveSpan(root, () => [fetch(input, { ...init, headers })] as const)[0]
        : fetch(input, { ...init, headers })
    ).catch(async (error: unknown) => {
      const timeout = init?.signal && expired.has(init.signal);
      if (timeout) root?.setStatus({ code: 2, message: "deadline_exceeded" });
      else root?.setStatus({ code: 2, message: init?.signal?.aborted ? "cancelled" : "internal_error" });
      root?.end();
      const cause = timeout ? new Error("request timed out") : error;
      if (classifyError(cause).network !== undefined) await ping();
      throw new NetworkError(method, url, cause, root);
    });
    if (root) {
      setHttpStatus(root, response.status);
      root.end();
      requestSpans.set(response, root);
    }
    answered();
    if (
      response.status === 401 &&
      expires !== undefined &&
      (expires !== issued?.expires || Date.now() - issued.at > 5 * 60_000)
    ) {
      const body = (await response
        .clone()
        .json()
        .catch(() => undefined)) as undefined | { code?: unknown };
      if (
        body?.code === "unauthorized" &&
        queryClient.getQueryData<number>(["auth"]) === expires &&
        queryClient.isFetching({ queryKey: ["auth"], exact: true }) === 0
      ) {
        queryClient.removeQueries({ queryKey: ["auth"], exact: true });
        if (Platform.OS === "web") {
          queryClient.setQueryData<Session>(["intercom"], (saved) => saved && { ...saved, expires: 0 });
        }
      }
    }
    if (!response.ok && !response.headers.get("content-type")?.startsWith("application/json")) {
      throw new APIError(method, response);
    }
    return response;
  },
});

function settled<T>(request: Promise<T>, code: string, timeout = 10 * 60_000) {
  if (Platform.OS !== "android") return request;
  return new Promise<T>((resolve, reject) => {
    let grace: ReturnType<typeof setTimeout> | undefined;
    const ceiling = setTimeout(() => {
      end();
      reject(new Error("TimeoutError"));
    }, timeout);
    const subscription = AppState.addEventListener("change", (state) => {
      clearTimeout(grace);
      if (state !== "active") return;
      grace = setTimeout(() => {
        end();
        reportError(new Error("passkey request abandoned"), { level: "warning", fingerprint: [code, "abandoned"] });
        reject(Object.assign(new Error("UserCancelled"), { code, abandoned: true }));
      }, 3000);
    });
    function end() {
      clearTimeout(ceiling);
      clearTimeout(grace);
      subscription.remove();
    }
    request.then(resolve, reject).finally(end);
  }).catch((error: unknown) => {
    if (!(error instanceof Error && /\bTimeoutError\b/.test(error.message))) throw error;
    reportError(new Error("passkey request expired"), { level: "warning", fingerprint: [code, "ceiling"] });
    throw Object.assign(new Error("UserCancelled"), { code, abandoned: true });
  });
}

const expired = new WeakSet<AbortSignal>();
function deadline(signal?: AbortSignal) {
  const controller = new AbortController();
  setTimeout(() => {
    expired.add(controller.signal);
    controller.abort();
  }, 60_000);
  if (signal?.aborted) controller.abort();
  signal?.addEventListener("abort", () => {
    controller.abort();
  });
  return controller.signal;
}

async function traceRequest<T>(
  parent: Span | undefined,
  name: string,
  op: string,
  run: (headers?: Record<string, string>) => Promise<T>,
) {
  if (!parent) return run();
  const span = startInactiveSpan({ name, op, parentSpan: parent });
  const { "sentry-trace": trace, baggage } = getTraceData({ span });
  try {
    const result = await run(trace ? { "sentry-trace": trace, ...(baggage && { baggage }) } : undefined);
    if (result instanceof Response) {
      setHttpStatus(span, result.status);
      requestSpans.set(result, span);
    }
    return result;
  } catch (error) {
    if (error instanceof APIError) setHttpStatus(span, error.code);
    else span.setStatus({ code: 2, message: "internal_error" });
    if (error instanceof Error) requestSpans.set(error, span);
    throw error;
  } finally {
    span.end();
  }
}

export function isUnavailable(error: unknown) {
  return error instanceof APIError && (error.text === "offboarded" || error.text === "card not active");
}

function retryUnlessUnavailable(failureCount: number, error: unknown) {
  return (
    !isUnavailable(error) &&
    !(error instanceof Error && error.message === "UserCancelled") &&
    failureCount < 3 &&
    onlineManager.isOnline()
  );
}

queryClient.setQueryDefaults(["card", "details"], {
  async queryFn() {
    await auth();
    const credentialId = queryClient.getQueryData<Credential>(["credential"])?.credentialId;
    const response = await api.cards.$get();
    if (!response.ok) {
      const { code } = await response.json();
      if (response.status === 403 && code === "no panda") return null;
      throw new APIError("GET", response, code);
    }
    const live = await response.json().then((cards) => cards.filter(({ status }) => status !== "DELETED"));
    const card =
      live.find(({ cardId }) => cardId === queryClient.getQueryData<CardDetails>(["card", "details"])?.cardId) ??
      live.sort(
        (a, b) =>
          Number(a.status === "FROZEN") - Number(b.status === "FROZEN") ||
          Number(a.type === "physical") - Number(b.type === "physical"),
      )[0];
    if (!card) return null;
    if (queryClient.getQueryData<Credential>(["credential"])?.credentialId === credentialId) {
      if (card.mode > 0) queryClient.setQueryData(["settings", "installments"], card.mode);
      queryClient.setQueryData(["user", "name"], card.displayName.split(" ")[0]);
    }
    return card;
  },
  retry: retryUnlessUnavailable,
  meta: {
    dropError: isUnavailable,
    events: ["card"],
    persist: (card: Card) => ({
      cardId: card.cardId,
      limit: card.limit,
      mode: card.mode,
      productId: card.productId,
      status: card.status,
    }),
  },
});
export type CardDetails = null | (Partial<Card> & Pick<Card, "cardId" | "limit" | "mode" | "productId" | "status">);
type Card = InferResponseType<typeof api.cards.$get, 200>[number];

async function getSecrets(cardId: string | undefined) {
  const { id, secret } = await session();
  await auth();
  const response = await api.card.$get({ header: { sessionid: id }, query: { cardId } });
  if (!response.ok) {
    const { code } = await response.json();
    if (response.status === 404 && code === "no card") {
      if (!cardId) return null;
      queryClient.invalidateQueries({ queryKey: ["card", "details"] }).catch(reportError);
    }
    if (response.status === 403 && code === "no panda") return null;
    throw new APIError("GET", response, code);
  }
  const card = await response.json();
  const { encryptedPan, encryptedCvc } = card;
  const [pan, cvc] =
    encryptedPan && encryptedCvc
      ? await Promise.all([
          decrypt(encryptedPan.data, encryptedPan.iv, secret),
          decrypt(encryptedCvc.data, encryptedCvc.iv, secret),
        ])
      : [];
  return { ...card, secret, pan, cvc };
}
queryClient.setQueryDefaults(["card", "secrets"], {
  queryFn: ({ queryKey }) => getSecrets(typeof queryKey[2] === "string" ? queryKey[2] : undefined),
  retry: retryUnlessUnavailable,
  meta: { dropError: isUnavailable },
});
export type CardSecrets = Awaited<ReturnType<typeof getSecrets>>;

async function getPIN(cardId: string | undefined) {
  const result = await getSecrets(cardId);
  if (!result?.pan || !result.cvc) return null;
  const { secret, pan, cvc, pin } = result;
  const decryptedPIN = pin ? await decryptPIN(pin.data, pin.iv, secret) : null;
  if (!decryptedPIN) {
    const newPIN = String(Math.floor(Math.random() * 10_000)).padStart(4, "0");
    await setCardPIN(newPIN, cardId);
    return { ...result, details: { pan, cvc, pin: newPIN } };
  }
  return { ...result, details: { pan, cvc, pin: decryptedPIN } };
}
queryClient.setQueryDefaults(["card", "pin"], {
  queryFn: ({ queryKey }) => getPIN(typeof queryKey[2] === "string" ? queryKey[2] : undefined),
  retry: retryUnlessUnavailable,
  meta: { dropError: isUnavailable },
});
export type CardWithPIN = Awaited<ReturnType<typeof getPIN>>;

export async function createCard() {
  await auth();
  const response = await api.card.$post();
  if (!response.ok) {
    const { code } = await response.json();
    throw new APIError("POST", response, code);
  }
  return response.json();
}

export async function setCardStatus(status: "ACTIVE" | "DELETED" | "FROZEN") {
  const cardId = queryClient.getQueryData<CardDetails>(["card", "details"])?.cardId;
  await auth();
  const response = await api.card.$patch({ json: { cardId, status } });
  if (response.ok) return response.json();
  const body = await response.json();
  if (body.code === "already set") return { status };
  throw new APIError("PATCH", response, body.code);
}

async function setCardMode(mode: number) {
  const cardId = queryClient.getQueryData<CardDetails>(["card", "details"])?.cardId;
  await auth();
  const response = await api.card.$patch({ json: { cardId, mode } });
  if (response.ok) return response.json();
  const body = await response.json();
  if (body.code === "already set") return { mode };
  throw new APIError("PATCH", response, body.code);
}
export const cardModeMutationOptions = {
  mutationKey: ["card", "mode"] as const,
  mutationFn: setCardMode,
};
queryClient.setMutationDefaults(cardModeMutationOptions.mutationKey, {
  ...cardModeMutationOptions,
  onMutate: async (newMode: number) => {
    await queryClient.cancelQueries({ queryKey: ["card", "details"] });
    const previous = queryClient.getQueryData(["card", "details"]);
    queryClient.setQueryData(["card", "details"], (old: CardDetails) => (old ? { ...old, mode: newMode } : old));
    return { previous, credentialId: queryClient.getQueryData<Credential>(["credential"])?.credentialId };
  },
  onError: (error, _, context) => {
    if (
      context?.previous &&
      queryClient.getQueryData<Credential>(["credential"])?.credentialId === context.credentialId
    ) {
      queryClient.setQueryData(["card", "details"], context.previous);
    }
    reportError(error);
  },
  onSettled: async (data, _error, _variables, context) => {
    if (queryClient.getQueryData<Credential>(["credential"])?.credentialId !== context?.credentialId) return;
    await queryClient.invalidateQueries({ queryKey: ["card", "details"] });
    if (data && "mode" in data && data.mode > 0) queryClient.setQueryData(["settings", "installments"], data.mode);
  },
});

export async function setCardPIN(pin: string, cardId: string | undefined) {
  await auth();
  const json = await encryptPIN(pin);
  const response = await api.card.$patch({ json: { ...json, cardId } });
  if (!response.ok) {
    const { code } = await response.json();
    throw new APIError("PATCH", response, code);
  }
}

export async function getKYCTokens(
  scope: InferRequestType<typeof api.kyc.$post>["json"]["scope"] = "basic",
  redirectURI?: string,
) {
  await auth();
  const response = await api.kyc.$post({ json: { scope, redirectURI } });
  if (!response.ok) {
    const { code } = await response.json();
    throw new APIError("POST", response, code);
  }
  const result = await response.json();
  if (result.type !== "persona") throw new Error("panda inquiry returns no tokens");
  return result;
}

export async function getKYCStatus(
  scope: InferRequestType<typeof api.kyc.$get>["query"]["scope"] = "basic",
  includeCountryCode?: boolean,
  parent?: Span,
) {
  await auth();
  const credentialId = queryClient.getQueryData<Credential>(["credential"])?.credentialId;
  const query: InferRequestType<typeof api.kyc.$get>["query"] = {
    scope,
    countryCode: includeCountryCode ? "true" : undefined,
  };
  const response = await traceRequest(parent, `GET ${api.kyc.$url().href}`, "http.client", (headers) =>
    api.kyc.$get({ query }, { headers }),
  );
  if (!response.ok) {
    const body = await response.json();
    if (body.code === "denied") return body;
    throw new APIError("GET", response, body.code);
  }
  if (includeCountryCode && queryClient.getQueryData<Credential>(["credential"])?.credentialId === credentialId) {
    const country = response.headers.get("User-Country");
    if (country) queryClient.setQueryData(["user", "country"], country);
  }
  return response.json();
}

queryClient.setQueryDefaults(["kyc", "status"], {
  meta: { events: ["kyc"] },
  staleTime: 5 * 60_000,
  gcTime: isServer ? Infinity : 60 * 60_000,
  queryFn: () => {
    const business = isBusiness();
    return getKYCStatus(business ? "business" : "basic", true).catch((error: unknown) => {
      const status = kycFallback(error);
      if (
        (status.code === "bad kyc" || status.code === "processing") &&
        queryClient.getQueryData<KYCStatus>(["kyc", "status"])?.code !== status.code
      ) {
        reportError(error, { level: "warning" });
      }
      return status;
    });
  },
});
if (Platform.OS !== "web") {
  AppState.addEventListener("change", (state) => {
    if (state !== "active" || !safeParse(Auth, queryClient.getQueryData(["auth"])).success) return;
    queryClient
      .refetchQueries({
        queryKey: ["kyc", "status"],
        exact: true,
        stale: true,
        predicate: ({ state: { data } }) => (data as KYCStatus | undefined)?.code === "processing",
      })
      .catch(reportError);
  });
}
queryClient.setQueryDefaults(["kyc", "cardLimit"], {
  staleTime: 5 * 60_000,
  gcTime: isServer ? Infinity : 60 * 60_000,
  queryFn: () => getKYCStatus("cardLimit").catch(kycFallback),
});
export type KYCStatus = Awaited<ReturnType<typeof getKYCStatus>> | { code: InferOutput<typeof KYCCode> };

export function refusal(application?: KYCStatus | null) {
  if (application?.code === "denied") return application.reason;
}

function kycFallback(error: unknown) {
  if (!(error instanceof APIError) || error.code !== 400) throw error;
  const result = safeParse(KYCCode, error.text);
  if (!result.success) throw error;
  return { code: result.output };
}

function rememberReferral() {
  if (Platform.OS !== "web" || typeof window === "undefined") return;
  const parameter = safeParse(Referral, new URLSearchParams(window.location.search).get("ref"));
  try {
    if (parameter.success) localStorage.setItem("referral", parameter.output);
    const stored = safeParse(Referral, localStorage.getItem("referral"));
    return stored.success ? stored.output : undefined;
  } catch {
    return parameter.success ? parameter.output : undefined;
  }
}

function forgetReferral() {
  if (!referral) return;
  referral = undefined;
  try {
    localStorage.removeItem("referral");
  } catch (error) {
    reportError(error);
  }
}

function authHeaders(sessionId: null | string) {
  return { ...(sessionId && { "x-session-id": sessionId }), ...(referral && { "Client-Fid": `ref:${referral}` }) };
}

const KYCCode = picklist([
  "bad kyb",
  "bad kyc",
  "no kyc",
  "not started",
  "not supported",
  "processing",
  "representative",
  "terms",
]);

queryClient.setQueryDefaults(["kyc", "panda"], {
  meta: { events: ["kyc"] },
  staleTime: 5 * 60_000,
  gcTime: isServer ? Infinity : 60 * 60_000,
  queryFn: () => getKYCStatus("panda").catch(kycFallback),
});

queryClient.setQueryDefaults(["kyc", "panda-business"], {
  meta: { events: ["kyc"] },
  staleTime: 5 * 60_000,
  gcTime: isServer ? Infinity : 60 * 60_000,
  queryFn: async () => {
    const application = await getKYCStatus("panda-business").catch(kycFallback);
    if (application.code === "ok" && !queryClient.getQueryData(["card", "details"])) {
      await queryClient.invalidateQueries({ queryKey: ["card", "details"] });
    }
    return application;
  },
});

export async function startApplication() {
  await auth();
  const response = await api.kyc.$post({ json: { scope: "panda-business" } });
  if (!response.ok) {
    const { code } = await response.json();
    throw new APIError("POST", response, code);
  }
  return response.json();
}

export async function getCredential() {
  const cached = queryClient.getQueryData<Credential>(["credential"]);
  if (cached) return cached;
  await auth();
  const credential = queryClient.getQueryData<Credential>(["credential"]);
  if (!credential) throw new Error("missing credential");
  return credential;
}

export function createCredential(hints?: string[]) {
  return register(hints).catch(async (error: unknown) => {
    const reason =
      Platform.OS === "android" && error instanceof Error && "code" in error && error.code === "Passkey Create"
        ? error.message === "Interrupted"
          ? "Interrupted"
          : error.message.startsWith("androidx.credentials.exceptions.domerrors.InvalidStateError")
            ? "InvalidStateError"
            : undefined
        : undefined;
    if (!reason) throw error;
    reportError(error, { level: "warning", fingerprint: ["Passkey Create", reason, "retried"] });
    if (AppState.currentState !== "active") {
      await new Promise<void>((resolve) => {
        const subscription = AppState.addEventListener("change", (state) => {
          if (state !== "active") return;
          subscription.remove();
          resolve();
        });
      });
    }
    return register(hints);
  });
}

async function register(hints?: string[]) {
  const method = queryClient.getQueryData<AuthMethod>(["method"]);
  const credentialId = method === "siwe" ? getConnection(ownerConfig).address : undefined;
  if (method === "siwe" && !credentialId) throw new Error("invalid operation");
  const chainId = credentialId ? walletChainId() : undefined;
  const get = await api.auth.registration.$get(
    { query: { credentialId, ...(chainId && { chainId: String(chainId) }) } },
    { init: { signal: deadline() } },
  );
  if (!get.ok) {
    const { code } = await get.json();
    throw new APIError("GET", get, code);
  }
  const sessionId = get.headers.get("x-session-id");
  const options = await get.json();
  const json: InferRequestType<typeof api.auth.registration.$post>["json"] =
    options.method === "siwe"
      ? {
          method: options.method,
          id: options.address,
          signature: await signMessage(ownerConfig, { account: options.address, message: options.message }),
        }
      : await Promise.resolve({
          ...options,
          ...(hints && { hints }),
          extensions: options.extensions as Record<string, unknown> | undefined,
        })
          .then((request) =>
            settled(create(request), "Passkey Create", options.timeout).catch((error: unknown) => {
              if (
                Platform.OS !== "ios" ||
                AppState.currentState !== "active" ||
                !(error instanceof Error && "code" in error && error.code === "ERR_PASSKEY_REQUEST_FAILED")
              ) {
                throw error;
              }
              reportError(error);
              return create(request);
            }),
          )
          .then((attestation) => {
            if (!attestation) throw new Error("bad attestation");
            return attestation;
          });
  const post = await api.auth.registration.$post(
    { json },
    { init: { signal: deadline() }, headers: authHeaders(sessionId) },
  );
  if (!post.ok) {
    const body = await post.json();
    throw Object.assign(new APIError("POST", post, body.code), {
      attestation: json.id,
      attachment: "authenticatorAttachment" in json ? json.authenticatorAttachment : undefined,
      aaguid: typeof body === "object" && "aaguid" in body ? body.aaguid : undefined,
    });
  }
  forgetReferral();
  const { auth: expires, intercomToken, ...credential } = await post.json();
  await loginIntercom(
    deriveAddress(credential.factory, { x: credential.x, y: credential.y, salt: credential.salt }),
    intercomToken,
    expires,
  );
  issued = { at: Date.now(), expires: parse(Auth, expires) };
  await queryClient.setQueryData(["auth"], issued.expires);
  return parse(Credential, credential);
}

export type Activity = Exclude<InferResponseType<typeof api.activity.$get, 200>, string | Uint8Array>;
export type CardActivity = Extract<Activity[number], { type: "card" | "panda" }>;

async function getActivity(
  parameters: NonNullable<NonNullable<Parameters<typeof api.activity.$get>[0]>["query"]> & {
    maturity: NonNullable<NonNullable<NonNullable<Parameters<typeof api.activity.$get>[0]>["query"]>["maturity"]>;
  },
  accept: "application/pdf",
): Promise<Uint8Array>;
async function getActivity(
  parameters?: NonNullable<Parameters<typeof api.activity.$get>[0]>["query"],
): Promise<Activity>;
async function getActivity(
  parameters?: NonNullable<Parameters<typeof api.activity.$get>[0]>["query"],
  accept?: "application/pdf",
): Promise<Activity | Uint8Array> {
  await auth();
  const response = await api.activity.$get(parameters === undefined ? undefined : { query: parameters }, {
    headers: { accept: accept ?? "application/json" },
  });
  if (!response.ok) {
    const { code } = await response.json();
    throw new APIError("GET", response, code);
  }
  if (accept === "application/pdf") {
    if (!response.headers.get("content-type")?.startsWith("application/pdf")) throw new Error("bad activity response");
    return new Uint8Array(await response.arrayBuffer());
  }
  const activity = await parseResponse(response);
  if (typeof activity === "string" || activity instanceof Uint8Array) throw new Error("bad activity response");
  return activity;
}
const activityPage = 50;
const activityQuery = {
  include: ["card", "pay", "received", "repay", "sent", "loan", "rollover", "swap", "liquidation", "bridge"],
  limit: String(activityPage),
} satisfies NonNullable<Parameters<typeof api.activity.$get>[0]>["query"];
const collator = new Intl.Collator(undefined, { numeric: true });
queryClient.setQueryDefaults(["activity"], { staleTime: 60_000, gcTime: isServer ? Infinity : 60 * 60_000 });
export const activityOptions = infiniteQueryOptions<
  Activity,
  Error,
  InfiniteData<Activity>,
  string[],
  { before?: string }
>({
  queryKey: ["activity"],
  initialPageParam: {},
  queryFn: ({ pageParam }) => getActivity({ ...activityQuery, ...pageParam }),
  getNextPageParam: (page) => {
    const last = page.at(-1);
    return page.length >= activityPage && last ? { before: `${last.timestamp},${last.id}` } : undefined;
  },
  meta: { events: ["activity", "card", "pay"], rerun: true },
});
export function refreshActivity() {
  queryClient.setQueryData(
    activityOptions.queryKey,
    (data) => data && { pages: data.pages.slice(0, 1), pageParams: data.pageParams.slice(0, 1) },
  );
  return queryClient.invalidateQueries({ queryKey: activityOptions.queryKey, exact: true });
}
export async function mergeActivity() {
  const query = queryClient.getQueryCache().find<Activity, Error, InfiniteData<Activity>>({
    queryKey: activityOptions.queryKey,
    exact: true,
  });
  const merge = { stale: false };
  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (
      event.type === "updated" &&
      event.query === query &&
      event.action.type === "fetch" &&
      !event.action.meta?.fetchMore
    ) {
      merge.stale = true;
    }
  });
  let latest: Activity;
  try {
    latest = await queryClient.fetchQuery({
      queryKey: ["activity", "latest"],
      queryFn: () => getActivity(activityQuery),
      staleTime: 0,
      gcTime: 0,
    });
    while (query?.state.fetchStatus === "fetching" && query.promise) await query.promise.catch(() => undefined);
  } finally {
    unsubscribe();
  }
  const data = queryClient.getQueryData(activityOptions.queryKey);
  if (!data || merge.stale) return;
  const fresh = new Map(latest.map(({ id, timestamp }) => [id, timestamp]));
  const oldest = latest.length >= activityPage ? latest.at(-1) : undefined;
  if (oldest && !data.pages.some((page) => page.some(({ id, timestamp }) => fresh.get(id) === timestamp))) {
    return refreshActivity();
  }
  const rows = [
    ...latest,
    ...data.pages.flat().filter((item) => !fresh.has(item.id) && oldest && newest(item, oldest) > 0),
  ];
  const count = Math.max(1, Math.floor(rows.length / activityPage));
  const head = rows.length - (count - 1) * activityPage;
  const pages = Array.from({ length: count }, (_, index) =>
    index === 0 ? rows.slice(0, head) : rows.slice(head + (index - 1) * activityPage, head + index * activityPage),
  );
  queryClient.setQueryData(activityOptions.queryKey, {
    pages,
    pageParams: pages.map((_, index) => {
      const last = pages[index - 1]?.at(-1);
      return last ? { before: `${last.timestamp},${last.id}` } : {};
    }),
  });
}
function newest(a: Activity[number], b: Activity[number]) {
  return b.timestamp.localeCompare(a.timestamp) || collator.compare(b.id, a.id);
}
export function syncActivity() {
  return (queryClient.getQueryData(activityOptions.queryKey)?.pages.length ?? 0) > 1
    ? mergeActivity()
    : queryClient.invalidateQueries({ queryKey: activityOptions.queryKey, exact: true });
}
export async function findActivity(id: string) {
  const cached = await queryClient.ensureInfiniteQueryData(activityOptions);
  if (!cached.pages.some((page) => page.some((entry) => entry.id === id))) await mergeActivity();
  const { pages } = queryClient.getQueryData(activityOptions.queryKey) ?? cached;
  const item = pages.flat().find((entry) => entry.id === id);
  if (item) return item;
  const last = pages.at(-1);
  let cursor = last && last.length >= activityPage ? last.at(-1) : undefined;
  while (cursor) {
    const { timestamp, id: previous } = cursor;
    const page = await getActivity({ ...activityQuery, limit: "1000", before: `${timestamp},${previous}` });
    const found = page.find((entry) => entry.id === id);
    if (found) return found;
    cursor = page.length >= 1000 && !page.some((entry) => entry.id === previous) ? page.at(-1) : undefined;
  }
  return null;
}
queryClient.setQueryDefaults(["activity", "card"], {
  queryFn: async () => {
    const activity = await getActivity({ include: "card" });
    const cards = activity.filter((item): item is CardActivity => item.type === "card" || item.type === "panda");
    const fresh = new Map(cards.map((item) => [item.id, item]));
    queryClient.setQueryData(
      activityOptions.queryKey,
      (data) => data && { ...data, pages: data.pages.map((page) => page.map((item) => fresh.get(item.id) ?? item)) },
    );
    return cards;
  },
  meta: { events: ["card"] },
});

export async function getStatement(maturity: number) {
  return getActivity({ maturity: String(maturity) }, "application/pdf");
}

export async function getStatementActivity(maturity: number) {
  return getActivity({ maturity: String(maturity), include: ["card", "repay"] });
}

let authenticating: Promise<void> | undefined;
export async function auth() {
  if (authenticating) return authenticating;
  if (safeParse(Auth, queryClient.getQueryData<number | undefined>(["auth"])).success) return;
  await (authenticating = queryClient
    .fetchQuery({ ...queryClient.getQueryDefaults(["auth"]), queryKey: ["auth"], staleTime: 0 })
    .finally(() => {
      authenticating = undefined;
    }));
}

const Auth = pipe(
  number("no auth"),
  check((expires) => Date.now() < expires, "auth expired"),
);

export { origin } from "./connectivity";
export { APIError, type ErrorCode } from "./queryClient";

export async function getRampProviders(countryCode?: string, redirectURL?: string) {
  await auth();
  const response = await api.ramp.$get({
    query: { countryCode, redirectURL, include: ["bridge-on", "bridge-off", "manteca-on", "manteca-off"] },
  });
  if (!response.ok) {
    const { code } = await response.json();
    throw new APIError("GET", response, code);
  }
  const { manteca, bridge } = await response.json();
  if (!manteca || !bridge) return badProviders();
  const sided =
    "onramp" in manteca
      ? { provider: manteca.provider, status: manteca.status, on: manteca.onramp, off: { currencies: [] } }
      : manteca.on && manteca.off
        ? { ...manteca, on: manteca.on, off: manteca.off }
        : badProviders();
  if ("onramp" in bridge) {
    const { onramp, offramp, ...legacy } = bridge;
    return {
      manteca: sided,
      bridge: {
        ...legacy,
        on: onramp,
        off: offramp,
        kycCurrencies: "kycCurrencies" in legacy && legacy.kycCurrencies ? sides(legacy.kycCurrencies) : undefined,
        reviewCurrencies:
          "reviewCurrencies" in legacy && legacy.reviewCurrencies ? sides(legacy.reviewCurrencies) : undefined,
      },
    };
  }
  if (!bridge.on || !bridge.off) return badProviders();
  return { manteca: sided, bridge: { ...bridge, on: bridge.on, off: bridge.off } };
}

function badProviders(): never {
  throw new Error("bad ramp providers");
}

function sides<T>({ onramp, offramp }: { offramp: T; onramp: T }) {
  return { on: onramp, off: offramp };
}
export type RampProviders = Awaited<ReturnType<typeof getRampProviders>>;
queryClient.setQueryDefaults(["ramp", "providers"], {
  meta: {
    events: ["ramp"],
    persist: ({ bridge, ...providers }: RampProviders) => ({
      ...providers,
      bridge: {
        ...bridge,
        ...("kycLink" in bridge && { kycLink: "" }),
        ...("futureRequirement" in bridge &&
          bridge.futureRequirement && { futureRequirement: { ...bridge.futureRequirement, url: "" } }),
      },
    }),
  },
});

export async function getBridgeLink(
  options: { queryFn: () => Promise<RampProviders>; queryKey: readonly unknown[]; staleTime?: number },
  pick: (bridge: RampProviders["bridge"]) => string | undefined,
) {
  const link = await queryClient.fetchQuery({ staleTime: 30_000, ...options }).then((data) => pick(data.bridge));
  if (link !== "") return link;
  return queryClient.fetchQuery({ ...options, staleTime: 0 }).then((data) => pick(data.bridge));
}

export async function getPayAvailability() {
  await auth();
  const response = await api.ramp.pay.$get();
  if (!response.ok) {
    const { code } = await response.json();
    throw new APIError("GET", response, code);
  }
  return response.json();
}

export async function getRampQuote(
  query: NonNullable<Parameters<typeof api.ramp.quote.$get>[0]>["query"] & { currency: string },
  parent?: Span,
) {
  await auth();
  const response = await traceRequest(parent, `GET ${api.ramp.quote.$url().href}`, "http.client", (headers) =>
    api.ramp.quote.$get({ query }, { headers }),
  );
  if (!response.ok) {
    const { code } = await response.json();
    throw new APIError("GET", response, code);
  }
  const quote = await response.json();
  if (!isRampQuote(quote)) throw new Error("unexpected pay prices");
  const { quote: price, ...rest } = quote;
  if (price && !("buy" in price)) throw new Error("unexpected quote names");
  return { ...rest, quote: price };
}

export async function lockPayment(pay: string, amount?: string, parent?: Span) {
  await auth();
  const response = await traceRequest(parent, `POST ${api.ramp.pay.$url().href}`, "http.client", (headers) =>
    api.ramp.pay.$post({ json: { pay, amount, userOp: true } }, { headers }),
  );
  if (response.status === 200) {
    const lock = await response.json();
    if (!("asset" in lock)) throw new Error("unexpected pay names");
    return lock;
  }
  if (response.status === 206) {
    const destination = await response.json();
    if (!("asset" in destination)) throw new Error("unexpected pay names");
    return { ...destination, code: undefined };
  }
  const body = await response.json();
  throw Object.assign(
    new APIError("POST", response, body.code),
    "asset" in body && { asset: body.asset },
    "country" in body && { country: body.country },
    "userOpHash" in body && { userOpHash: body.userOpHash },
  );
}

export async function getPayQuotes(currencies: Awaited<ReturnType<typeof getPayAvailability>>["currencies"]) {
  const response = await traceRequest(undefined, `GET ${api.ramp.quote.$url().href}`, "http.client", (headers) =>
    api.ramp.quote.$get({ query: {} }, { headers }),
  );
  if (!response.ok) {
    const { code } = await response.json();
    throw new APIError("GET", response, code);
  }
  const prices = await response.json();
  if (isRampQuote(prices)) throw new Error("unexpected quote");
  return {
    rates: Object.fromEntries(
      currencies.flatMap((currency) => {
        const price = prices[currency];
        return price ? [[currency, price.sell] as const] : [];
      }),
    ),
    min: Object.values(prices).find(({ min }) => min !== undefined)?.min,
  };
}

export async function getPayment(userOpHash: Hex, parent?: Span) {
  await auth();
  const route = api.ramp.pay[":userOpHash"];
  const response = await traceRequest(
    parent,
    `GET ${route.$url({ param: { userOpHash } }).href}`,
    "http.client",
    (headers) => route.$get({ param: { userOpHash } }, { headers }),
  );
  if (response.status === 404) {
    const { code } = await response.json();
    return code === "payment not found" ? { status: "NOT_FOUND" as const } : null;
  }
  if (!response.ok) {
    const { code } = await response.json();
    throw new APIError("GET", response, code);
  }
  return response.json();
}

export async function startRampOnboarding(
  onboarding: InferRequestType<typeof api.ramp.$post>["json"],
  parent?: Span,
  { signal }: { signal?: AbortSignal } = {},
) {
  await auth();
  if (signal?.aborted) throw new Error("cancelled");
  const response = await traceRequest(parent, `POST ${api.ramp.$url().href}`, "http.client", (headers) =>
    api.ramp.$post({ json: onboarding }, { headers, init: { signal } }),
  );
  if (!response.ok) {
    const body = await response.json();
    if (
      body.code === "invalid legal id" ||
      body.code === "invalid address" ||
      body.code === "missing fields" ||
      (body.code === "no document" && "inquiryId" in body)
    ) {
      const { inquiryId, sessionToken } = parse(object({ inquiryId: string(), sessionToken: string() }), body);
      return { code: body.code, inquiryId, sessionToken };
    }
    throw new APIError("POST", response, body.code);
  }
  return response.json();
}

export async function getRecipient(key: string, currency: "ARS" | "BRL" | "COP") {
  await auth();
  const response = await api.ramp.to.$get({ query: { currency, key } });
  if (!response.ok) {
    const { code } = await response.json();
    throw new APIError("GET", response, code);
  }
  return response.json();
}

export async function startOfframp(
  offramp: Extract<InferRequestType<typeof api.ramp.off.$post>["json"], { to: string }>,
) {
  await auth();
  const asked = Date.now();
  const response = await api.ramp.off.$post({ json: offramp });
  const parsed = Date.parse(response.headers.get("date") ?? "");
  const served = Number.isNaN(parsed) ? undefined : parsed;
  if (!response.ok) {
    const { code } = await response.json();
    throw Object.assign(new APIError("POST", response, code), { served });
  }
  const received = Date.now();
  return {
    ...(await response.json()),
    received: served !== undefined && received - asked > 5000 ? asked : received,
    served,
  };
}

export async function listExternalAccounts() {
  await auth();
  const response = await api.ramp["external-account"].$get();
  if (!response.ok) {
    const { code } = await response.json();
    throw new APIError("GET", response, code);
  }
  return response.json();
}

export async function createExternalAccount(
  input: InferRequestType<(typeof api.ramp)["external-account"]["$post"]>["json"],
) {
  await auth();
  const response = await api.ramp["external-account"].$post({ json: input });
  if (!response.ok) {
    const { code } = await response.json();
    throw new APIError("POST", response, code);
  }
  return response.json();
}

export async function updateExternalAccount(
  id: string,
  input: InferRequestType<(typeof api.ramp)["external-account"][":id"]["$patch"]>["json"],
) {
  await auth();
  const response = await api.ramp["external-account"][":id"].$patch({ param: { id }, json: input });
  if (!response.ok) {
    const { code } = await response.json();
    throw new APIError("PATCH", response, code);
  }
  return response.json();
}

export async function deleteExternalAccount(id: string) {
  await auth();
  const response = await api.ramp["external-account"][":id"].$delete({ param: { id } });
  if (!response.ok) {
    const { code } = await response.json();
    throw new APIError("DELETE", response, code);
  }
  return response.json();
}

function isRampQuote<T extends object>(quote: T): quote is Extract<T, { depositInfo: unknown[] }> {
  return "depositInfo" in quote && Array.isArray(quote.depositInfo);
}
