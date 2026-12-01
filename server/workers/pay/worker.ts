import { captureEvent, captureException, setTag, setUser, withScope } from "@sentry/node";
import { DelayedError, UnrecoverableError } from "bullmq";
import * as v from "valibot";
import { isAddressEqual, parseEventLogs, parseUnits } from "viem";

import { marketAbi, marketUSDCAddress } from "@exactly/common/generated/chain";
import { Address, Hash } from "@exactly/common/validation";

import { attempts, inWindow, name, type Job } from "./job";
import { decodeNonceKey, ErrorCodes, findOperation } from "../../utils/ramps/manteca";
import createWorker from "../worker";

import type createManteca from "../../utils/ramps/manteca";
import type { Redis } from "ioredis";

export default function worker({ bullmq, manteca }: { bullmq: Redis; manteca: ReturnType<typeof createManteca> }) {
  return createWorker<Job>({
    attempts,
    bullmq,
    failed(job, error) {
      withScope((scope) => {
        if (job) scope.setUser({ id: job.data.account });
        captureException(error, {
          level: "error",
          contexts: { refund: { account: job?.data.account, userOpHash: job?.id, attempts: job?.attemptsMade } },
          tags: { queue: name, userOpHash: job?.id },
        });
      });
    },
    name,
    async process(job, _, token) {
      const data = v.safeParse(Check, { ...job.data, userOpHash: job.id });
      if (!data.success) {
        throw Object.assign(new UnrecoverableError("invalid job data"), { cause: new v.ValiError(data.issues) });
      }
      const { account, code, expireAt, timestamp, userOpHash } = data.output;
      setUser({ id: account });
      setTag("userOpHash", userOpHash);
      if (await settled(await manteca.getSynthetic(userOpHash))) return;
      if (expireAt === undefined) {
        await job.updateData({
          ...job.data,
          expireAt: await manteca.getPaymentLock(code).then((lock) => lock?.expireAt ?? new Date().toISOString()),
        });
        return later("pay lock valid");
      }
      if (expireAt !== null && Date.now() < Date.parse(expireAt) + 5 * 60_000) return later("pay lock valid");
      const synthetic = await manteca.getSynthetic(userOpHash);
      if (await settled(synthetic)) return;
      const operation = await findOperation(userOpHash);
      if (!operation) {
        if (!job.data.missing) {
          captureException(new Error("pay refund operation not found"), {
            level: "warning",
            fingerprint: ["pay-refund-operation-not-found"],
            contexts: { refund: { account, userOpHash } },
          });
          await job.updateData({ ...job.data, missing: true });
        }
        return later("pay refund operation not found");
      }
      if (!operation.success) {
        captureException(new Error("pay refund operation reverted"), {
          level: "warning",
          contexts: { refund: { account, userOpHash } },
        });
        return;
      }
      if (
        !isAddressEqual(operation.sender, account) ||
        decodeNonceKey(BigInt(operation.nonce)) !== code // eslint-disable-line @typescript-eslint/no-unnecessary-type-conversion -- viem keeps the rpc hex
      ) {
        captureException(new Error("pay refund operation mismatch"), {
          level: "error",
          contexts: { refund: { account, code, userOpHash } },
        });
        return;
      }
      const withdraws = parseEventLogs({ abi: marketAbi, eventName: "Withdraw", logs: operation.logs })
        .filter(
          ({ address, args: { owner } }) =>
            isAddressEqual(address, marketUSDCAddress) && isAddressEqual(owner, account),
        )
        .map(({ args: { receiver, assets } }) => ({ receiver: v.parse(Address, receiver), assets }));
      const settlements = await manteca.getSettlements();
      const ars = data.output.settlement ?? settlements.ARS;
      const amount = withdraws
        .filter(({ receiver }) => receiver === ars)
        .reduce((total, { assets }) => total + assets, 0n);
      const unsupported = withdraws
        .filter(({ receiver }) => receiver !== ars && Object.values(settlements).includes(receiver))
        .reduce((total, { assets }) => total + assets, 0n);
      const unknown = (data.output.withdraws ?? withdraws).filter(
        ({ receiver }) => receiver !== ars && !Object.values(settlements).includes(receiver),
      );
      if (unknown.length > 0 && !job.data.reported?.includes("pay refund unknown settlement")) {
        captureException(new Error("pay refund unknown settlement"), {
          level: "error",
          contexts: {
            refund: {
              account,
              userOpHash,
              amount: String(amount),
              withdraws: unknown.map(({ receiver, assets }) => `${receiver}:${assets}`),
            },
          },
        });
        await job.updateData({
          ...job.data,
          reported: [...(job.data.reported ?? []), "pay refund unknown settlement"],
        });
      }
      if (amount > 0n) {
        const min = await manteca.getMinimum();
        if (min === undefined) return later("pay minimum unavailable");
        if (!inWindow(job.timestamp, timestamp)) {
          captureException(new Error("pay refund out of window"), {
            level: "error",
            contexts: { refund: { account, userOpHash, amount: String(amount), queued: job.timestamp, timestamp } },
          });
        } else if (amount < parseUnits(min, 6)) {
          captureException(new Error("pay refund below minimum"), {
            level: "warning",
            contexts: { refund: { account, userOpHash, amount: String(amount), min } },
          });
        } else {
          const withdraw = await manteca.refundPayment(userOpHash, account, amount).catch(async (error: unknown) => {
            if (error instanceof Error && error.message === ErrorCodes.NO_FUNDS) {
              captureException(new Error("pay refund principal underfunded", { cause: error }), {
                level: "error",
                fingerprint: ["pay-refund-no-funds"],
                tags: { withdraw: "none", automatic: job.attemptsMade + 1 < attempts ? "pending" : "none" },
                contexts: { refund: { account, userOpHash, amount: String(amount), attempts: job.attemptsMade + 1 } },
              });
            } else if (!job.data.reported?.includes(String(error)) && job.attemptsMade + 1 < attempts) {
              captureException(error, {
                level: "error",
                contexts: { refund: { account, userOpHash, amount: String(amount) } },
              });
              await job.updateData({ ...job.data, reported: [...(job.data.reported ?? []), String(error)] });
            }
            throw error;
          });
          if (withdraw.status === "CANCELLED") throw new UnrecoverableError("pay refund cancelled");
          captureEvent({
            message: "PayRefund",
            level: "warning",
            contexts: {
              refund: {
                account,
                userOpHash,
                amount: String(amount),
                created: withdraw.created,
                reason: synthetic ? "synthetic cancelled" : ErrorCodes.EXPIRED_LOCK,
                withdraw: withdraw.id,
                withdrawn: withdraw.amount,
              },
            },
          });
        }
      }
      if (unsupported > 0n) {
        captureException(new Error("pay refund unsupported entity"), {
          level: "error",
          contexts: { refund: { account, userOpHash, amount: String(unsupported) } },
        });
      }

      async function settled(current: Awaited<ReturnType<typeof manteca.getSynthetic>>) {
        if (!current) return job.data.synthetic ? later("pay synthetic pending") : false;
        if (job.data.synthetic && current.id !== job.data.synthetic) {
          captureException(new Error("pay refund synthetic mismatch"), {
            level: "error",
            contexts: {
              refund: { account, userOpHash, stored: job.data.synthetic, current: current.id, status: current.status },
            },
          });
          return true;
        }
        if (current.status === "CANCELLED") return false;
        if (current.status === "COMPLETED") return true;
        return later("pay synthetic pending");
      }

      async function later(reason: string): Promise<never> {
        if (Date.now() - timestamp * 1000 > 7 * 24 * 60 * 60_000) throw new UnrecoverableError(reason);
        await job.moveToDelayed(Date.now() + 600_000, token);
        throw new DelayedError();
      }
    },
  });
}

const Check = v.object({
  account: Address,
  code: v.string(),
  expireAt: v.nullish(v.pipe(v.string(), v.isoTimestamp())),
  settlement: v.optional(Address),
  timestamp: v.number(),
  userOpHash: v.pipe(v.string(), v.toLowerCase(), Hash),
  withdraws: v.optional(v.array(v.object({ assets: v.string(), receiver: Address }))),
});
