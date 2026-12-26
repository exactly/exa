import { normalize } from "@sentry/core";
import { isIP } from "node:net";
import { isAddress } from "viem";

export default function scrub<T>(value: T) {
  return JSON.parse(JSON.stringify(normalize(value), redact)) as T;
}

function redact(this: unknown, key: string, value: unknown): unknown {
  if (sensitive(key, value) || (["input", "issues", "message", "received", "value"].includes(key) && leaks(this))) {
    return "[redacted]";
  }
  if (typeof value !== "string" || !/^\s*(?:["{]|\[\s*(?:[-\d"[\]{]|true\b|false\b|null\b))/.test(value)) return value;
  try {
    const parsed: unknown = JSON.parse(value);
    const redacted = JSON.stringify(parsed, redact);
    return redacted === JSON.stringify(parsed) ? value : redacted;
  } catch {
    return "[redacted]";
  }
}

function leaks(holder: unknown): boolean {
  if (typeof holder !== "object" || holder === null) return false;
  if ("key" in holder && typeof holder.key === "string" && sensitive(holder.key)) return true;
  return "path" in holder && Array.isArray(holder.path) && holder.path.some((item) => leaks(item));
}

function sensitive(key: string, value?: unknown) {
  return (
    key.split(".").some((part) => personal.has(part)) &&
    !(key === "address" && typeof value === "string" && (isAddress(value, { strict: false }) || isIP(value) !== 0))
  );
}

const personal = new Set([
  "accountNumber",
  "accountOwnerName",
  "address",
  "applicationCompletionLink",
  "applicationExternalVerificationLink",
  "beneficiaryAddress",
  "beneficiaryBusinessName",
  "beneficiaryFirstName",
  "beneficiaryLastName",
  "beneficiaryName",
  "billing",
  "birthDate",
  "brCode",
  "businessName",
  "clabe",
  "clabeNumber", // cspell:ignore clabe
  "documentNumber",
  "email",
  "firstName",
  "iban",
  "ipAddress",
  "lastName",
  "line1",
  "line2",
  "memo",
  "nationalId",
  "originator",
  "originatorAccount",
  "originatorName",
  "phoneCountryCode",
  "phoneNumber",
  "pixKey",
  "postalCode",
  "routingNumber",
  "shipping",
  "sortCode",
  "userEmail",
  "userFirstName",
  "userLastName",
]);
