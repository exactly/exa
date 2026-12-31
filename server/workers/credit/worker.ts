import { captureException, withScope } from "@sentry/node";
import { and, eq, inArray } from "drizzle-orm";
import { v5 } from "uuid";
import { zeroAddress } from "viem";

import chain, {
  auditorAbi,
  auditorAddress,
  chains,
  isBase,
  marketUSDCAddress,
  previewerAbi,
  previewerAddress,
} from "@exactly/common/generated/chain";

import { attempts, floor, name, type Job } from "./job";
import { cards, credentials } from "../../database/schema";
import t from "../../i18n";
import { refresh } from "../../utils/liquidity";
import publicClient from "../../utils/publicClient";
import createWorker from "../worker";

import type * as schema from "../../database/schema";
import type createOnesignal from "../../utils/onesignal";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";

export default function worker({
  bullmq,
  database,
  onesignal,
}: {
  bullmq: Redis;
  database: NodePgDatabase<typeof schema>;
  onesignal: ReturnType<typeof createOnesignal>;
}) {
  return createWorker<Job>({
    attempts,
    bullmq,
    failed(job, error) {
      withScope((scope) => {
        if (job) scope.setUser({ id: job.data.account });
        captureException(error, {
          extra: { account: job?.data.account, attempts: job?.attemptsMade, id: job?.id },
          level: "error",
          tags: { queue: name, job: job?.name },
        });
      });
    },
    name,
    async process(job, span) {
      const read = publicClient.readContract({
        address: previewerAddress,
        functionName: "exactly",
        abi: previewerAbi,
        args: [job.data.account],
      });
      refresh(database, bullmq, job.data.account, [...chains.keys()], { markets: new Map([[chain.id, read]]) });
      const markets = await read;
      let auto = false;
      for (const { floatingDepositAssets, market } of markets) {
        if (floatingDepositAssets <= 0n) continue;
        if (market === marketUSDCAddress) {
          auto = false;
          break;
        }
        auto = true;
      }
      const [[collateral, debt], credential] = auto
        ? await Promise.all([
            publicClient.readContract({
              address: auditorAddress,
              functionName: "accountLiquidity",
              abi: auditorAbi,
              args: [job.data.account, zeroAddress, 0n],
            }),
            database.query.credentials.findFirst({
              where: eq(credentials.account, job.data.account),
              columns: {},
              with: {
                cards: {
                  columns: { id: true },
                  where: and(
                    inArray(cards.status, ["ACTIVE", "FROZEN"]),
                    eq(cards.mode, 0),
                    eq(cards.tenant, isBase ? "BASE" : "OP"),
                  ),
                },
              },
            }),
          ])
        : [[0n, 0n], undefined];
      auto &&= collateral - debt >= floor;
      span.setAttribute("exa.autoCredit", auto);
      if (auto) {
        const ids = credential?.cards.map(({ id }) => id) ?? [];
        span.setAttribute("exa.cards", ids);
        if (ids.length > 0) {
          const updated = await database
            .update(cards)
            .set({ mode: 1 })
            .where(and(inArray(cards.id, ids), eq(cards.mode, 0)))
            .returning({ id: cards.id });
          if (updated.length === 0) return;
          span.setAttribute("exa.mode", 1);
          await onesignal
            .sendPushNotification({
              userId: job.data.account,
              headings: t("Credit mode activated"),
              contents: t("Your card is now in credit mode", { count: updated.length }),
              idempotencyKey: v5(`https://exact.ly/credit/${job.id}/${job.timestamp}`, v5.URL),
            })
            .catch((error: unknown) => captureException(error, { level: "error" }));
        }
      }
    },
  });
}
