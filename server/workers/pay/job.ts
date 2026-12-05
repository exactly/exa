import type { PayCurrency } from "../../utils/ramps/manteca";
import type { Address } from "@exactly/common/validation";

export const name = "pay";
export const attempts = 7 * 24 * 6;

export type Job = {
  account: Address;
  amount?: string;
  code: string;
  currency?: (typeof PayCurrency)[number];
  expireAt?: null | string;
  missing?: boolean;
  refunded?: boolean;
  reported?: string[];
  sentryBaggage?: string;
  sentryTrace?: string;
  synthetic?: string;
  timestamp: number;
  toppedUp?: boolean;
  withdraws?: { assets: string; receiver: Address }[];
};

export function inWindow(queued: number, timestamp: number) {
  return queued - timestamp * 1000 <= 24 * 60 * 60_000 && timestamp * 1000 >= Date.parse("2026-12-01T00:00:00Z");
}
