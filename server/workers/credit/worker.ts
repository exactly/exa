import { captureException, withScope } from "@sentry/node";
import { and, eq, inArray } from "drizzle-orm";
import { v5 } from "uuid";

import { chains, previewerAbi } from "@exactly/common/generated/chain";

import { attempts, name, type Job } from "./job";
import { cards, credentials } from "../../database/schema";
import t from "../../i18n";
import { refresh } from "../../utils/liquidity";
import { programChain, served } from "../../utils/panda";
import { clients } from "../../utils/publicClient";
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
      for (const chainId of chains.keys()) refresh(database, bullmq, job.data.account, chainId);
      const tenants = await Promise.all(
        served().map(async (tenant) => {
          const network = chains.get(programChain(tenant));
          const client = clients.get(programChain(tenant));
          if (!network || !client) return [];
          const markets = await client.readContract({
            address: network.previewer,
            functionName: "exactly",
            abi: previewerAbi,
            args: [job.data.account],
          });
          let auto = false;
          for (const { floatingDepositAssets, market } of markets) {
            if (floatingDepositAssets <= 0n) continue;
            if (market === network.marketUSDC) {
              auto = false;
              break;
            }
            auto = true;
          }
          return auto ? [tenant] : [];
        }),
      ).then((results) => results.flat());
      span.setAttribute("exa.autoCredit", tenants.length > 0);
      if (tenants.length > 0) {
        const credential = await database.query.credentials.findFirst({
          where: eq(credentials.account, job.data.account),
          columns: {},
          with: {
            cards: {
              columns: { id: true },
              where: and(
                inArray(cards.status, ["ACTIVE", "FROZEN"]),
                eq(cards.mode, 0),
                inArray(cards.tenant, tenants),
              ),
            },
          },
        });
        const ids = credential?.cards.map(({ id }) => id) ?? [];
        span.setAttribute("exa.cards", ids);
        if (ids.length > 0) {
          await database.update(cards).set({ mode: 1 }).where(inArray(cards.id, ids));
          span.setAttribute("exa.mode", 1);
          await onesignal
            .sendPushNotification({
              userId: job.data.account,
              headings: t("Credit mode activated"),
              contents: t("Your card is now in credit mode", { count: ids.length }),
              idempotencyKey: v5(`https://exact.ly/credit/${job.id}/${job.timestamp}`, v5.URL),
            })
            .catch((error: unknown) => captureException(error, { level: "error" }));
        }
      }
    },
  });
}
