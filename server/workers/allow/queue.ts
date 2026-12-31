import { concatHex, keccak256 } from "viem";

import { attempts, name, type Batch, type Job, type Removal } from "./job";
import createQueue from "../queue";

import type { Redis } from "ioredis";

export default function queue(redis: Redis) {
  const instance = createQueue<Batch | Job | Removal>(name, attempts, redis);
  return {
    close: () => instance.close(),
    ready: () => instance.ready(),
    async enqueue({
      account,
      assets,
      chainId,
      factory,
      publicKey,
      salt,
      source,
    }: Omit<Job, "sentryBaggage" | "sentryTrace">) {
      await instance.enqueue(
        { account, assets, chainId, factory, publicKey, salt, source },
        [chainId, account].join("-"),
      );
    },
    async remove({ account, chainId }: Pick<Removal, "account" | "chainId">) {
      await instance.enqueue({ account, accounts: [], chainId, remove: true }, [chainId, account, "remove"].join("-"));
    },
    async backfill(chainId: number, accounts: Batch["accounts"]) {
      await instance.bulk(
        Array.from({ length: Math.ceil(accounts.length / 10) }, (_, index) =>
          accounts.slice(index * 10, (index + 1) * 10),
        ).map((batch) => ({
          data: {
            accounts: batch.map(({ account, assets, factory, publicKey, salt, source }) => ({
              account,
              assets,
              factory,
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
