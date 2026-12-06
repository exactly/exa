import { digits, is, object, pipe, string } from "valibot";
import { parseUnits } from "viem";

import type { default as createManteca, PayCurrency } from "../../utils/ramps/manteca";
import type { Address } from "@exactly/common/validation";
import type { Job as BullJob } from "bullmq";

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

export async function refunding(
  synthetic: null | undefined | { status: string },
  check: BullJob<Job> | undefined,
  manteca: Pick<ReturnType<typeof createManteca>, "getMinimum">,
) {
  if (synthetic && synthetic.status !== "CANCELLED") return "none";
  const open = check && !check.finishedOn && inWindow(check.timestamp, check.data.timestamp);
  const amount =
    open && is(object({ amount: pipe(string(), digits()) }), check.data) ? BigInt(check.data.amount) : undefined;
  if (!open || amount === 0n) return "none";
  if (amount === undefined) return "pending";
  const min = await manteca.getMinimum();
  if (min === undefined) return "unavailable";
  return amount >= parseUnits(min, 6) ? "pending" : "none";
}
