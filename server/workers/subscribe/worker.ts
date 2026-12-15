import { captureException, captureMessage, withScope } from "@sentry/node";
import { setTimeout as wait } from "node:timers/promises";
import { parse } from "valibot";

import chain, { activityChains } from "@exactly/common/generated/chain";
import { Address } from "@exactly/common/validation";

import { attempts, name, type Job } from "./job";
import { activityChain, activityName } from "../../utils/alchemy";
import createWorker from "../worker";

import type * as schema from "../../database/schema";
import type createAlchemy from "../../utils/alchemy";
import type { Webhook } from "../../utils/alchemy";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";

export default function worker({
  alchemy,
  bullmq,
  database,
}: {
  alchemy: ReturnType<typeof createAlchemy>;
  bullmq: Redis;
  database: NodePgDatabase<typeof schema>;
}) {
  let next = 0;
  const webhooks = request(() => alchemy.getWebhooks()).then(async (existing) => {
    const named = existing.filter((hook) => hook.webhook_type === "ADDRESS_ACTIVITY" && hook.name === activityName);
    const url = (named.find((hook) => hook.network === chain.alchemyNetwork) ?? named[0])?.webhook_url;
    return {
      own: await attempt(
        activityChains.values(),
        async ({ alchemyNetwork: network }) => {
          const matches = named.filter((hook) => hook.network === network);
          if (matches.length > 1) throw new Error(`duplicate ${network} activity webhooks`);
          const current = matches[0];
          if (current) return current;
          if (!url) throw new Error("missing activity webhook");
          if (
            existing.some(
              (hook) =>
                hook.webhook_type === "ADDRESS_ACTIVITY" && hook.network === network && hook.webhook_url === url,
            )
          ) {
            throw new Error(`unnamed ${network} activity webhook`);
          }
          return request(() =>
            alchemy.createWebhook({
              addresses: [],
              name: activityName,
              network,
              webhook_type: "ADDRESS_ACTIVITY",
              webhook_url: url,
            }),
          );
        },
        "activity webhook discovery failed",
      ),
      peers: existing.filter(
        (hook) =>
          hook.webhook_type === "ADDRESS_ACTIVITY" &&
          hook.name !== activityName &&
          !!hook.name?.startsWith("activity:") &&
          hook.is_active &&
          !!activityChain(hook.network),
      ),
    };
  });
  return createWorker<Job>({
    attempts,
    bullmq,
    failed(job, error) {
      withScope((scope) => {
        if (job) scope.setUser({ id: job.data.account });
        captureException(error, {
          level: "error",
          tags: { queue: name, job: job?.name },
          extra: { account: job?.data.account, attempts: job?.attemptsMade, id: job?.id },
        });
      });
    },
    name,
    ready: webhooks.then(async ({ own }) => {
      const persisted = await database.query.credentials.findMany({ columns: { account: true } });
      const accounts = persisted.map(({ account }) => parse(Address, account));
      await attempt(
        own,
        async (hook) => {
          let total = await count(hook);
          if (total < accounts.length) {
            for (let index = 0; index < accounts.length; index += 500)
              await request(() => alchemy.addWebhookAddresses(hook.id, accounts.slice(index, index + 500)));
            total = await count(hook);
          }
          if (hook.is_active || !(total > 0)) {
            return;
          }

          await request(() => alchemy.setWebhookActive(hook.id, true));
          hook.is_active = true;
        },
        "activity webhook reconciliation failed",
      );
    }),
    async process(job) {
      await attempt(
        await webhooks.then(({ own, peers }) => [...own, ...peers]),
        async (hook) => {
          await alchemy.addWebhookAddresses(hook.id, [job.data.account]);
          if (hook.is_active) {
            return;
          }

          await alchemy.setWebhookActive(hook.id, true);
          hook.is_active = true;
        },
        "account subscription failed",
      );
    },
  });

  async function count(hook: Webhook) {
    const {
      pagination: { total_count: total },
    } = await request(() => alchemy.getWebhookAddresses(hook.id));
    if (total >= 90_000)
      captureMessage("alchemy activity webhook nearing capacity", {
        level: "warning",
        tags: { network: hook.network, webhook: hook.id },
        extra: { addresses: total },
      });
    if (total >= 100_000) throw new Error(`${hook.network} activity webhook capacity reached`);
    return total;
  }

  async function request<T>(callback: () => Promise<T>) {
    await wait(Math.max(0, next - Date.now()));
    next = Date.now() + 500;
    return callback();
  }
}

async function attempt<T, Result>(values: Iterable<T>, callback: (value: T) => Promise<Result>, message: string) {
  const results: Result[] = [];
  const errors: unknown[] = [];
  for (const value of values) {
    try {
      results.push(await callback(value));
    } catch (error: unknown) {
      errors.push(error);
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, message);
  return results;
}
