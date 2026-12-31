import { concatHex, keccak256 } from "viem";

import { attempts, name, type Batch, type Job } from "./job";
import createQueue from "../queue";

import type { Redis } from "ioredis";

export default function queue(redis: Redis) {
  const instance = createQueue<Batch | Job>(name, attempts, redis);
  return {
    close: () => instance.close(),
    ready: () => instance.ready(),
    async enqueue({
      account,
      assets,
      chainId,
      factory,
      otherPandaId,
      pandaId,
      publicKey,
      salt,
      source,
    }: Omit<Job, "sentryBaggage" | "sentryTrace">) {
      await instance.enqueue(
        { account, assets, chainId, factory, otherPandaId, pandaId, publicKey, salt, source },
        [chainId, account].join("-"),
      );
    },
    async backfill(chainId: number, accounts: Batch["accounts"]) {
      await instance.bulk(
        Array.from({ length: Math.ceil(accounts.length / 100) }, (_, index) =>
          accounts.slice(index * 100, (index + 1) * 100),
        ).map((batch) => ({
          data: {
            accounts: batch.map(({ account, assets, factory, otherPandaId, pandaId, publicKey, salt, source }) => ({
              account,
              assets,
              factory,
              otherPandaId,
              pandaId,
              publicKey,
              salt,
              source,
            })),
            chainId,
          },
          id: [chainId, keccak256(concatHex(batch.map(({ account }) => account)))].join("-"),
        })),
        1,
      );
    },
  };
}
