import { v5 } from "uuid";
import {
  array,
  digits,
  is,
  literal,
  object,
  optional,
  picklist,
  pipe,
  safeParse,
  someItem,
  string,
  transform,
  union,
  type InferOutput,
} from "valibot";

import t, { f } from "../../i18n";
import { payCountry, payCurrencies, payFailure, payFailures, syntheticStatuses } from "../../utils/ramps/manteca";

import type createOnesignal from "../../utils/onesignal";
import type createManteca from "../../utils/ramps/manteca";
import type { PaymentLockResponse, SyntheticResponse, WithdrawResponse } from "../../utils/ramps/manteca";
import type { Address, Hash } from "@exactly/common/validation";
import type { Job as BullJob } from "bullmq";

export const name = "ramp";
export const attempts = 7 * 24 * 6;
export const checkDelay = 15 * 60;

export type Job = {
  account: Address;
  amount?: string;
  chainId?: number;
  code: string;
  credential?: string;
  currency?: string;
  expireAt?: null | string;
  hash?: Hash;
  kind?: "offramp" | "pay";
  lockedAt?: string;
  manual?: boolean;
  missing?: boolean;
  payment?: { amount: string; currency: string; merchant?: string; usd: string };
  refunded?: boolean;
  refundReason?: string;
  rejected?: string;
  reported?: string[];
  sentryBaggage?: string;
  sentryTrace?: string;
  synthetic?: string;
  timestamp: number;
  toppedUp?: boolean;
  toppedUpAt?: number;
  withdraws?: { assets: string; receiver: Address }[];
};

export function inWindow(queued: number, timestamp: number) {
  return queued - timestamp * 1000 <= 24 * 60 * 60_000 && timestamp * 1000 >= Date.parse("2026-12-01T00:00:00Z");
}

export function summarize(lock: InferOutput<typeof PaymentLockResponse>) {
  if (!is(payCurrencies, lock.paymentAsset)) return;
  return {
    amount: lock.paymentAssetAmount,
    currency: lock.paymentAsset,
    merchant: lock.paymentRecipientName,
    usd: lock.paymentAgainstAmount,
  };
}

export function describe(id: Hash, source: null | string, payment: Job["payment"]) {
  return {
    id,
    source,
    merchant: {
      name: payment?.merchant,
      country: payment && payCountry(payment.currency),
    },
    amount: payment && Number(payment.amount),
    currency: payment?.currency,
    usdAmount: payment && Number(payment.usd),
  };
}

export function announce(
  onesignal: ReturnType<typeof createOnesignal>,
  account: Address,
  userOpHash: Hash,
  payment: InferOutput<typeof Payment>,
  summary: Job["payment"],
) {
  const merchant = summary?.merchant?.trim();
  const amount = summary && f(summary.amount, summary.currency);
  const push =
    payment.status === "COMPLETED"
      ? {
          outcome: "completed",
          headings: t("Payment completed"),
          contents: amount
            ? merchant
              ? t("You paid {{amount}} to {{merchant}}", { amount, merchant })
              : t("You paid {{amount}}", { amount })
            : t("Your payment went through"),
        }
      : payment.status === "FAILED"
        ? { outcome: "reverted", headings: t("The payment failed"), contents: t("Your funds stayed in your account.") }
        : payment.status === "REFUNDING" && payment.reason !== undefined
          ? {
              outcome: "refunding",
              headings: t("Refund in progress"),
              contents: t("Your funds are on the way back to your account."),
            }
          : payment.status === "CANCELLED" || payment.status === "EXPIRED"
            ? {
                outcome: "stuck",
                headings: t("The payment failed"),
                contents: t("Contact support to recover your funds."),
              }
            : undefined;
  if (!push) return;
  return onesignal.sendPushNotification({
    userId: account,
    headings: push.headings,
    contents: push.contents,
    data: { userOpHash },
    idempotencyKey: v5(`https://exact.ly/pay/${userOpHash}/${push.outcome}`, v5.URL),
  });
}

export function refunding(check: BullJob<Job> | undefined) {
  const open = check && !check.finishedOn && inWindow(check.timestamp, check.data.timestamp);
  const amount =
    open && is(object({ amount: pipe(string(), digits()) }), check.data) ? BigInt(check.data.amount) : undefined;
  return !open || amount === 0n ? "none" : "pending";
}

export const Payment = union([
  object({ id: string(), status: picklist(syntheticStatuses), reason: optional(picklist(payFailures)) }),
  object({ status: picklist(["EXPIRED", "FAILED", "REFUNDING", "REFUNDED"]), reason: optional(picklist(payFailures)) }),
]);

export const PayCompleted = pipe(
  object({
    type: literal("pay"),
    bodies: array(
      object({
        refundedAt: optional(string()),
        status: optional(picklist(syntheticStatuses)),
        synthetic: optional(string()),
      }),
    ),
  }),
  transform(({ bodies }) =>
    bodies.some(({ status }) => status === "COMPLETED") && bodies.every(({ refundedAt }) => refundedAt === undefined)
      ? bodies.findLast(({ synthetic }) => synthetic !== undefined)?.synthetic
      : undefined,
  ),
);

const PayRejected = object({
  type: literal("pay"),
  bodies: pipe(
    array(object({ rejected: optional(string()) })),
    someItem(({ rejected }) => rejected !== undefined),
  ),
});

export function refundedByMerchant(
  synthetic?: null | {
    details?: null | { refundedByRecipient?: boolean | null };
    stages?: null | Record<string, { internalRefund?: boolean | null; stageType?: null | string }>;
  },
) {
  return (
    !!synthetic?.details?.refundedByRecipient ||
    Object.values(synthetic?.stages ?? {}).some(
      ({ stageType, internalRefund }) => stageType === "REFUND" && internalRefund === false,
    )
  );
}

export const refundStatus = { PENDING: "REFUNDING", EXECUTED: "REFUNDED", CANCELLED: "EXPIRED" } as const;

export async function getPayment(
  manteca: Pick<ReturnType<typeof createManteca>, "getPaymentLock"> & {
    getRefund: (userOpHash: string) => Promise<null | Pick<InferOutput<typeof WithdrawResponse>, "status">>;
    getSynthetic: (
      userOpHash: string,
    ) => Promise<null | Pick<InferOutput<typeof SyntheticResponse>, "id" | "stages" | "status">>;
  },
  getJob: (userOpHash: Hash) => Promise<BullJob<Job> | undefined>,
  {
    code,
    payload,
    success,
    timestamp,
    userOpHash,
  }: {
    code: string;
    payload?: () => Promise<unknown>;
    success: boolean;
    timestamp: () => Promise<number>;
    userOpHash: Hash;
  },
): Promise<InferOutput<typeof Payment> | undefined> {
  if (!success) return { status: "FAILED" };
  const recorded = await payload?.();
  const completed = safeParse(PayCompleted, recorded);
  if (completed.success && completed.output) return { id: completed.output, status: "COMPLETED" };
  const rejected = is(PayRejected, recorded);
  const executed = await manteca.getSynthetic(userOpHash);
  if (executed && executed.status !== "CANCELLED") return { id: executed.id, status: executed.status };
  const job = executed || rejected ? undefined : await getJob(userOpHash);
  const live = !executed && !rejected && !job?.finishedOn;
  const lock = live ? await manteca.getPaymentLock(code) : undefined;
  const synthetic = executed ?? (live && !lock ? await manteca.getSynthetic(userOpHash) : null);
  if (synthetic && synthetic.status !== "CANCELLED") return { id: synthetic.id, status: synthetic.status };
  if (lock && !synthetic) return;
  const failure = synthetic ? payFailure(synthetic.stages) : undefined;
  const reason = failure && { reason: failure };
  const refund = await manteca.getRefund(userOpHash);
  if (refund) return { status: refundStatus[refund.status], ...reason };
  const settled = executed || rejected ? await getJob(userOpHash) : job;
  if (!settled && !synthetic) {
    return inWindow(Date.now(), await timestamp()) ? undefined : { status: "EXPIRED" };
  }
  const automatic = refunding(settled);
  if (synthetic && automatic === "none") return { id: synthetic.id, status: synthetic.status, ...reason };
  return { status: automatic === "none" ? "EXPIRED" : "REFUNDING", ...reason };
}
