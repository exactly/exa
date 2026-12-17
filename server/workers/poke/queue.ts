import { attempts, name, type Job } from "./job";
import createQueue from "../queue";

import type { Redis } from "ioredis";

export default function queue(bullmq: Redis) {
  const instance = createQueue<Job>(name, attempts, bullmq);
  return {
    close: () => instance.close(),
    ready: () => instance.ready(),
    async enqueue({
      account,
      assets,
      chainId,
      factory,
      origin,
      otherPandaId,
      pandaId,
      publicKey,
      salt,
      source,
    }: Omit<Job, "sentryBaggage" | "sentryTrace">) {
      const id = [chainId, account, ...(assets ?? [])].join("-");
      await instance.enqueue(
        { account, assets, chainId, factory, origin, otherPandaId, pandaId, publicKey, salt, source },
        id,
      );
      const job = await instance.getJob(id);
      if (!job || !(await job.isDelayed())) return;
      await job.promote().catch(async (error: unknown) => {
        if (await job.isDelayed()) throw error;
      });
    },
    promote: ({
      account,
      assets,
      chainId,
      factory,
      origin,
      otherPandaId,
      pandaId,
      publicKey,
      salt,
      source,
    }: Omit<Job, "sentryBaggage" | "sentryTrace">) =>
      instance.promote([chainId, account, ...(assets ?? [])].join("-"), {
        account,
        assets,
        chainId,
        factory,
        origin,
        ...(otherPandaId && { otherPandaId }),
        ...(pandaId && { pandaId }),
        publicKey,
        salt,
        source,
      }),
    async backfill(jobs: Omit<Job, "sentryBaggage" | "sentryTrace">[]) {
      await instance.bulk(
        jobs.map(({ account, assets, chainId, factory, origin, otherPandaId, pandaId, publicKey, salt, source }) => ({
          data: { account, assets, chainId, factory, origin, otherPandaId, pandaId, publicKey, salt, source },
          id: [chainId, account, ...(assets ?? [])].join("-"),
        })),
        1,
      );
    },
  };
}
