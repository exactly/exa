import { Platform } from "react-native";
import type { Environment } from "react-native-persona";

import { sdk } from "@farcaster/miniapp-sdk";
import { startNewTrace } from "@sentry/browser";
import { flush, metrics, startInactiveSpan, startSpan, withActiveSpan, type Span } from "@sentry/react-native";

import domain from "@exactly/common/domain";

import queryClient, { type EmbeddingContext } from "./queryClient";
import reportError from "./reportError";
import { getKYCTokens, origin, type KYCStatus } from "./server";
import { cover } from "./update";
import { isBusiness } from "./useIsBusiness";

import type { UseMutationOptions } from "@tanstack/react-query";

export const environment = (__DEV__ || process.env.EXPO_PUBLIC_ENV === "e2e" ? "sandbox" : "production") as Environment;

type KYCResult = { status: "cancel" } | { status: "complete" };
type InquiryResult = KYCResult | { status: "error" };

let current:
  | undefined
  | {
      controller: AbortController;
      promise: Promise<InquiryResult>;
      scope: "bridge" | "cardLimit" | "manteca" | "panda-business" | "pay";
      tokens?: { inquiryId: string; sessionToken: string };
    }
  | { controller: AbortController; promise: Promise<KYCResult>; scope: "basic" };

export function startKYC(root: Span) {
  if (current && !current.controller.signal.aborted && current.scope === "basic") return current.promise;

  current?.controller.abort(new Error("persona inquiry aborted"));
  const controller = new AbortController();

  const promise = (async () => {
    const { signal } = controller;
    const onPageHide = () => controller.abort(unloaded);

    if (Platform.OS === "web") {
      globalThis.addEventListener("pagehide", onPageHide);
      signal.addEventListener("abort", () => globalThis.removeEventListener("pagehide", onPageHide), { once: true });
    }

    const scope = isBusiness() ? "business" : "basic";
    const tokens = startSpan({ name: "kyc.tokens", op: "kyc.tokens", parentSpan: root }, async () =>
      getKYCTokens(scope, await getRedirectURI()),
    );
    if (Platform.OS === "web") {
      const [{ Client }, { inquiryId, sessionToken }] = await Promise.all([import("persona"), tokens]);
      if (signal.aborted) throw signal.reason;

      const inquiry = startInactiveSpan({ name: "kyc.inquiry", op: "kyc.inquiry", parentSpan: root });
      return new Promise<KYCResult>((resolve, reject) => {
        let camera = false;
        const onAbort = () => {
          client.destroy();
          inquiry.setStatus({ code: 2, message: signal.reason === expired ? "deadline_exceeded" : "cancelled" }).end();
          reject(new Error("persona inquiry aborted", { cause: signal.reason }));
        };
        const timer = expire(controller);
        const client = new Client({
          inquiryId,
          sessionToken,
          environment: environment as "production" | "sandbox", // TODO implement environmentId
          onReady: () => {
            clearTimeout(timer);
            client.open();
          },
          onComplete: () => {
            signal.removeEventListener("abort", onAbort);
            globalThis.removeEventListener("pagehide", onPageHide);
            client.destroy();
            inquiry.setStatus({ code: 1 }).end();
            handleComplete();
            resolve({ status: "complete" });
            if (camera) count({ scope, outcome: "complete" });
          },
          onCancel: () => {
            signal.removeEventListener("abort", onAbort);
            globalThis.removeEventListener("pagehide", onPageHide);
            client.destroy();
            inquiry.setStatus({ code: 2, message: "cancelled" }).end();
            handleCancel();
            resolve({ status: "cancel" });
            if (camera) count({ scope, outcome: "cancel" });
          },
          onError: (error: { code: string }) => {
            if (error.code === "camera_error") {
              if (!camera) {
                camera = true;
                count({ scope });
              }
              return;
            }
            signal.removeEventListener("abort", onAbort);
            globalThis.removeEventListener("pagehide", onPageHide);
            client.destroy();
            inquiry.setAttribute("persona.error", error.code).setStatus({ code: 2, message: "internal_error" }).end();
            withActiveSpan(inquiry, () => reportError(error));
            reject(new Error("persona inquiry failed", { cause: error }));
            if (camera) count({ scope, outcome: "error" });
          },
        });
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }

    const { inquiryId, sessionToken } = await tokens;
    if (signal.aborted) throw signal.reason;

    const { Inquiry } = await import("react-native-persona");
    const uncover = cover({ native: true });
    const inquiry = startInactiveSpan({ name: "kyc.inquiry", op: "kyc.inquiry", parentSpan: root });
    return new Promise<KYCResult>((resolve, reject) => {
      const onAbort = () => {
        inquiry.setStatus({ code: 2, message: "cancelled" }).end();
        reject(new Error("persona inquiry aborted", { cause: signal.reason }));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      Inquiry.fromInquiry(inquiryId)
        .sessionToken(sessionToken)
        .onCanceled(() => {
          signal.removeEventListener("abort", onAbort);
          inquiry.setStatus({ code: 2, message: "cancelled" }).end();
          handleCancel();
          resolve({ status: "cancel" });
        })
        .onComplete(() => {
          signal.removeEventListener("abort", onAbort);
          inquiry.setStatus({ code: 1 }).end();
          handleComplete();
          resolve({ status: "complete" });
        })
        .onError((error, errorCode) => {
          signal.removeEventListener("abort", onAbort);
          inquiry.setAttribute("persona.error", errorCode).setStatus({ code: 2, message: "internal_error" }).end();
          withActiveSpan(inquiry, () => reportError(error));
          reject(error);
        })
        .build()
        .start();
    }).finally(uncover);
  })()
    .catch((error: unknown) => {
      if (controller.signal.reason === unloaded) return { status: "cancel" } as const;
      throw error;
    })
    .finally(() => {
      if (current?.controller === controller) current = undefined;
    });

  current = { scope: "basic", controller, promise };
  return promise;
}

export function cancelKYC() {
  current?.controller.abort(new Error("persona inquiry cancelled"));
}

export function startMantecaKYC(tokens?: { inquiryId: string; sessionToken: string }) {
  return startScopedInquiry("manteca", tokens);
}

export function startAddressKYC(tokens?: { inquiryId: string; sessionToken: string }) {
  return startScopedInquiry("bridge", tokens);
}

export function startCardLimitKYC() {
  return startScopedInquiry("cardLimit");
}

export function startPayKYC() {
  return startScopedInquiry("pay");
}

export function startBusinessKYC(tokens: { inquiryId: string; sessionToken: string }) {
  return startScopedInquiry("panda-business", tokens);
}

function startScopedInquiry(
  scope: "bridge" | "cardLimit" | "manteca" | "panda-business" | "pay",
  tokens?: { inquiryId: string; sessionToken: string },
) {
  if (current && !current.controller.signal.aborted && current.scope === scope && current.tokens === tokens)
    return current.promise;

  current?.controller.abort(new Error("persona inquiry aborted"));
  const controller = new AbortController();
  const queryKey = ["kyc", scope];

  const promise = (async () => {
    const { signal } = controller;
    const onPageHide = () => controller.abort(unloaded);

    if (Platform.OS === "web") {
      globalThis.addEventListener("pagehide", onPageHide);
      signal.addEventListener("abort", () => globalThis.removeEventListener("pagehide", onPageHide), { once: true });
    }

    if (Platform.OS === "web") {
      const [{ Client }, { inquiryId, sessionToken }] = await Promise.all([
        import("persona"),
        tokens ?? getKYCTokens(scope, await getRedirectURI()),
      ]);
      if (signal.aborted) throw signal.reason;

      return new Promise<InquiryResult>((resolve, reject) => {
        let camera = false;
        const onAbort = () => {
          client.destroy();
          reject(new Error("persona inquiry aborted", { cause: signal.reason }));
        };
        const timer = expire(controller);
        const client = new Client({
          inquiryId,
          sessionToken,
          environment: environment as "production" | "sandbox",
          onReady: () => {
            clearTimeout(timer);
            client.open();
          },
          onComplete: () => {
            signal.removeEventListener("abort", onAbort);
            globalThis.removeEventListener("pagehide", onPageHide);
            client.destroy();
            queryClient.invalidateQueries({ queryKey }).catch(reportError);
            resolve({ status: "complete" });
            if (camera) count({ scope, outcome: "complete" });
          },
          onCancel: () => {
            signal.removeEventListener("abort", onAbort);
            globalThis.removeEventListener("pagehide", onPageHide);
            client.destroy();
            queryClient.invalidateQueries({ queryKey }).catch(reportError);
            resolve({ status: "cancel" });
            if (camera) count({ scope, outcome: "cancel" });
          },
          onError: (error: { code: string }) => {
            if (error.code === "camera_error") {
              if (!camera) {
                camera = true;
                count({ scope });
              }
              return;
            }
            signal.removeEventListener("abort", onAbort);
            globalThis.removeEventListener("pagehide", onPageHide);
            client.destroy();
            reportError(error);
            resolve({ status: "error" });
            if (camera) count({ scope, outcome: "error" });
          },
        });
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }

    const { inquiryId, sessionToken } = tokens ?? (await getKYCTokens(scope, await getRedirectURI()));
    if (signal.aborted) throw signal.reason;

    const { Inquiry } = await import("react-native-persona");
    const uncover = cover({ native: true });
    return new Promise<InquiryResult>((resolve, reject) => {
      const onAbort = () => reject(new Error("persona inquiry aborted", { cause: signal.reason }));
      signal.addEventListener("abort", onAbort, { once: true });
      Inquiry.fromInquiry(inquiryId)
        .sessionToken(sessionToken)
        .onCanceled(() => {
          signal.removeEventListener("abort", onAbort);
          queryClient.invalidateQueries({ queryKey }).catch(reportError);
          resolve({ status: "cancel" });
        })
        .onComplete(() => {
          signal.removeEventListener("abort", onAbort);
          queryClient.invalidateQueries({ queryKey }).catch(reportError);
          resolve({ status: "complete" });
        })
        .onError((error) => {
          signal.removeEventListener("abort", onAbort);
          reportError(error);
          resolve({ status: "error" });
        })
        .build()
        .start();
    }).finally(uncover);
  })()
    .catch((error: unknown) => {
      if (controller.signal.reason === unloaded) return { status: "cancel" } as const;
      if (controller.signal.reason === expired) {
        reportError(error);
        return { status: "error" } as const;
      }
      throw error;
    })
    .finally(() => {
      if (current?.controller === controller) current = undefined;
    });

  current = { scope, controller, promise, tokens };
  return promise;
}

function expire(controller: AbortController) {
  return setTimeout(() => controller.abort(expired), 60_000);
}

async function getRedirectURI() {
  if (Platform.OS === "web" && (await sdk.isInMiniApp())) {
    const { client } = await sdk.context;
    if ("appUrl" in client && typeof client.appUrl === "string") return client.appUrl;
  }
  switch (queryClient.getQueryData<EmbeddingContext>(["embedding-context"])) {
    case "farcaster-web":
      return `https://farcaster.xyz/miniapps/${
        {
          "web.exactly.app": "410vYppvUo1p", // cspell:ignore 410vYppvUo1p
          "sandbox.exactly.app": "nsbPHUIBynR4", // cspell:ignore nsbPHUIBynR4
        }[domain]
      }/exa-app`;
  }
  return Platform.OS === "web" ? origin : undefined;
}

function count(attributes: { outcome?: "cancel" | "complete" | "error"; scope: string }) {
  metrics.count("persona.camera", 1, { attributes });
  flush().catch(reportError);
}

function handleComplete() {
  queryClient.invalidateQueries({ queryKey: ["kyc", "status"] }).catch(reportError);
  queryClient.invalidateQueries({ queryKey: ["user", "country"] }).catch(reportError);
  queryClient.invalidateQueries({ queryKey: ["ramp", "pay", "available"] }).catch(reportError);
}

function handleCancel() {
  queryClient.invalidateQueries({ queryKey: ["kyc", "status"] }).catch(reportError);
}

export type KYCMutationResult =
  | { kyc: KYCStatus; status: "blocked" }
  | { kyc: KYCStatus; status: "complete" }
  | { status: "cancel" };

export function kycMutationOptions(): Pick<
  UseMutationOptions<KYCMutationResult, Error, Span | undefined>,
  "mutationFn" | "mutationKey" | "onSettled"
> {
  return {
    mutationKey: ["kyc"],
    async mutationFn(parent) {
      const root = parent
        ? startInactiveSpan({ name: "kyc", op: "kyc", parentSpan: parent })
        : startNewTrace(() => startInactiveSpan({ name: "kyc", op: "kyc" }));
      try {
        const status = await startSpan({ name: "kyc.status", op: "kyc.status", parentSpan: root }, () =>
          queryClient.fetchQuery<KYCStatus>({ queryKey: ["kyc", "status"], staleTime: 0 }),
        );
        const code = "code" in status ? status.code : undefined;
        root.setAttribute("kyc.code", code);
        if (code === "ok" || code === "legacy kyc") {
          root.setStatus({ code: 1 });
          return { status: "complete", kyc: status };
        }
        if (code !== "not started" && code !== "no kyc") {
          root.setStatus({ code: 2, message: "failed_precondition" });
          return { status: "blocked", kyc: status };
        }
        const result = await startKYC(root);
        if (result.status === "cancel") {
          root.setStatus({ code: 2, message: "cancelled" });
          return { status: "cancel" };
        }
        const kyc = await startSpan({ name: "kyc.status", op: "kyc.status", parentSpan: root }, () =>
          queryClient.fetchQuery<KYCStatus>({ queryKey: ["kyc", "status"], staleTime: 0 }),
        );
        const after = "code" in kyc ? kyc.code : undefined;
        root
          .setAttribute("kyc.code", after)
          .setStatus(after === "bad kyc" ? { code: 2, message: "failed_precondition" } : { code: 1 });
        return { status: after === "ok" || after === "legacy kyc" ? "complete" : "blocked", kyc };
      } catch (error) {
        root.setStatus({ code: 2, message: "internal_error" });
        throw error;
      } finally {
        root.end();
      }
    },
    async onSettled() {
      await queryClient.invalidateQueries({ queryKey: ["kyc", "status"] });
    },
  };
}

const expired = new Error("persona window timed out");
const unloaded = new Error("page unloaded");
