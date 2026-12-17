import { captureException, getActiveSpan } from "@sentry/core";
import { array, is, literal, object, picklist, safeParse, string, variant } from "valibot";

import { BusinessApplicationError } from "../panda";
import { getAllowedMantecaIds, idClassToBridge, identificationClasses } from "../persona";
import { session } from "../sardine";
import ServiceError from "../ServiceError";

import type createPersona from "../persona";
import type createSardine from "../sardine";
import type { signals } from "../sardine";
import type { Redis } from "ioredis";

export const Onboarding = variant("provider", [
  object({ provider: literal("bridge"), acceptedTermsId: string() }),
  object({ provider: literal("manteca") }),
]);

export function started(credentialId: string, provider: "bridge" | "manteca") {
  return `ramp:onboarding:${credentialId}:${provider}`;
}

export function waiting(error: unknown) {
  if (error instanceof BusinessApplicationError) return error.code === "not started" || error.code === "processing";
  return (
    error instanceof Error &&
    (["invalid address", "invalid legal id", "missing fields", "no document"].includes(error.message) ||
      (error.message === "not enabled" && error.cause === "missing fields"))
  );
}

export function refused(error: unknown): boolean {
  return (
    (error instanceof AggregateError && error.errors.length > 0 && error.errors.every((failure) => refused(failure))) ||
    error instanceof BusinessApplicationError ||
    (error instanceof ServiceError && [400, 404, 409, 422].includes(error.status)) ||
    (error instanceof Error &&
      [
        "denylisted country",
        "email already exists",
        "manteca user inactive",
        "not available",
        "not enabled",
        "not supported account type",
        "not supported chain id",
      ].includes(error.message))
  );
}

export function screen(
  sardine: ReturnType<typeof createSardine>,
  redis: Redis,
  credentialId: string,
  device?: ReturnType<typeof signals>,
) {
  return async () => {
    const sessionKey = await redis.get(session(credentialId)).catch((error: unknown) => {
      captureException(error, { level: "error" });
      return null;
    });
    const risk = await sardine.customer({
      flow: { name: "bridge onboarding", type: "onboarding" },
      checkpoints: ["onboarding"],
      ...(sessionKey && { sessionKey }),
      customer: { id: credentialId, type: "customer" },
      ...(device && { device }),
    });
    if (risk.status !== "Success") throw new Error("sardine timeout");
    getActiveSpan()?.setAttributes({ "exa.risk": risk.level, "exa.score": risk.customer?.score });
    if (risk.level === "very_high") throw new Error("not available");
  };
}

export function documented(
  provider: "bridge" | "manteca",
  error: Error,
  verification: Awaited<ReturnType<ReturnType<typeof createPersona>["getLatestInquiry"]>>,
) {
  const approved = verification?.attributes.status === "approved";
  if (provider === "bridge") {
    const idClass = safeParse(
      picklist(identificationClasses),
      verification?.attributes.fields?.["selected-id-class-1"],
    );
    const allowed = idClass.success && !!idClassToBridge[idClass.output];
    return { allowed, idClass: idClass.output, issue: allowed && approved ? "document not added" : undefined };
  }
  const idClass = verification?.attributes.fields?.["selected-id-class-1"];
  const documents = is(object({ country: string(), idClasses: array(string()) }), error.cause)
    ? error.cause
    : undefined;
  const allowed = !!documents && !!getAllowedMantecaIds(documents.country)?.some(({ id }) => id === idClass);
  return {
    allowed,
    idClass,
    issue:
      allowed && approved
        ? typeof idClass === "string" && documents.idClasses.includes(idClass)
          ? "document unusable"
          : "document not added"
        : undefined,
  };
}
