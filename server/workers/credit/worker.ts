import { captureException, withScope } from "@sentry/node";
import { and, eq, inArray } from "drizzle-orm";
import { v5 } from "uuid";
import { erc20Abi, zeroAddress } from "viem";

import { auditorAbi, chains, previewerAbi } from "@exactly/common/generated/chain";

import { attempts, floor, name, type Job } from "./job";
import { cards, credentials } from "../../database/schema";
import t from "../../i18n";
import { refresh } from "../../utils/liquidity";
import { served } from "../../utils/panda";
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
      const positions = new Map(
        [...chains].flatMap(([chainId, { auditor, previewer }]) => {
          const client = clients.get(chainId);
          if (!client) return [];
          const blockNumber = client.getBlockNumber({ cacheTime: 0 });
          const markets = blockNumber.then((block) =>
            client.readContract({
              address: previewer,
              functionName: "exactly",
              abi: previewerAbi,
              args: [job.data.account],
              blockNumber: block,
            }),
          );
          return [[chainId, { auditor, blockNumber, client, markets }] as const];
        }),
      );
      refresh(database, bullmq, job.data.account, [...chains.keys()], {
        markets: new Map([...positions].map(([chainId, { markets }]) => [chainId, markets])),
      });
      const reads = await Promise.allSettled(
        [...chains].map(async ([chainId, { marketUSDC }]) => {
          const read = positions.get(chainId);
          if (!read) return [];
          const [blockNumber, markets] = await Promise.all([read.blockNumber, read.markets]);
          const usdc = markets.find(({ market }) => market === marketUSDC);
          return [
            ...markets
              .filter(({ floatingDepositAssets }) => floatingDepositAssets > 0n)
              .map(({ market }) => market === marketUSDC),
            ...(usdc &&
            (await read.client.readContract({
              address: usdc.asset,
              functionName: "balanceOf",
              abi: erc20Abi,
              args: [job.data.account],
              blockNumber,
            })) > 0n
              ? [true]
              : []),
          ];
        }),
      );
      const funds = reads.flatMap((read) => (read.status === "fulfilled" ? read.value : []));
      const failure = funds.includes(true) ? undefined : reads.find((read) => read.status === "rejected");
      if (failure) throw failure.reason;
      let auto = funds.length > 0 && !funds.includes(true);
      const [liquidity, credential] = auto
        ? await Promise.all([
            Promise.all(
              [...positions.values()].map(async ({ auditor, blockNumber, client }) => {
                const [collateral, debt] = await client.readContract({
                  address: auditor,
                  functionName: "accountLiquidity",
                  abi: auditorAbi,
                  args: [job.data.account, zeroAddress, 0n],
                  blockNumber: await blockNumber,
                });
                return collateral - debt;
              }),
            ),
            database.query.credentials.findFirst({
              where: eq(credentials.account, job.data.account),
              columns: {},
              with: {
                cards: {
                  columns: { id: true },
                  where: and(
                    inArray(cards.status, ["ACTIVE", "FROZEN"]),
                    eq(cards.mode, 0),
                    inArray(cards.tenant, served()),
                  ),
                },
              },
            }),
          ])
        : [[], undefined];
      auto &&= liquidity.reduce((total, available) => total + available, 0n) >= floor;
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
