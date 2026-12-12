import { captureException, setUser, withScope } from "@sentry/node";
import { v5 } from "uuid";

import { attempts, name, type Job } from "./job";
import t, { f } from "../../i18n";
import createWorker from "../worker";

import type createOnesignal from "../../utils/onesignal";
import type createManteca from "../../utils/ramps/manteca";
import type { Redis } from "ioredis";

export default function worker({
  bullmq,
  manteca,
  onesignal,
}: {
  bullmq: Redis;
  manteca: ReturnType<typeof createManteca>;
  onesignal: ReturnType<typeof createOnesignal>;
}) {
  return createWorker<Job>({
    attempts,
    bullmq,
    failed(job, error) {
      withScope((scope) => {
        if (job) scope.setUser({ id: job.data.account });
        captureException(error, {
          level: "error",
          fingerprint: ["manteca-held-unconverted"],
          contexts: {
            [job?.data.kind ?? "deposit"]: {
              id: job?.data.id,
              amount: job?.data.amount,
              asset: job?.data.asset,
              attempts: job?.attemptsMade,
            },
          },
          tags: { queue: name },
        });
      });
    },
    name,
    async process(job) {
      const { account, asset, id, kind, userNumberId } = job.data;
      setUser({ id: account });
      const converted = await manteca
        .convertBalanceToUsdc(userNumberId, asset, { skipEmpty: true })
        .catch((error: unknown) => {
          if (error instanceof Error && error.message === "invalid order size") return;
          throw error;
        });
      if (!converted) return;
      await onesignal
        .sendPushNotification({
          userId: account,
          headings: t("Deposited funds"),
          contents: t("{{amount}} {{asset}} deposited", { amount: f(converted), asset }),
          idempotencyKey: v5(`https://exact.ly/manteca-${kind}/${id}/released`, v5.URL),
        })
        .catch((error: unknown) => captureException(error, { level: "error" }));
    },
  });
}
