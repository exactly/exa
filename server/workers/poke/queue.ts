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
      await instance.enqueue(
        { account, assets, chainId, factory, origin, otherPandaId, pandaId, publicKey, salt, source },
        [chainId, account, ...(assets ?? [])].join("-"),
      );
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
