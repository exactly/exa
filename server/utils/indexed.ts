import { captureException } from "@sentry/node";

import listen from "./listen";
import { checkpoints } from "../database/indexer";

import type * as schema from "../database/schema";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

type Entry = { block: bigint; chainId: number; run: () => void };
type Watcher = { flush: (blocks: Map<number, bigint>) => void; waiting: Map<string, Entry> };

const shared = new Map<
  Pool,
  { listener: ReturnType<typeof listen>; read: () => Promise<void>; watchers: Set<Watcher> }
>();

export default function indexed(database: NodePgDatabase<typeof schema> & { $client: Pool }) {
  const waiting = new Map<string, Entry>();
  const watcher = {
    waiting,
    flush: (blocks: Map<number, bigint>) => {
      flush(({ block, chainId }) => {
        const latest = blocks.get(chainId);
        return latest === undefined || latest >= block;
      });
    },
  };
  const pool = database.$client;
  const current = shared.get(pool) ?? share(database);
  current.watchers.add(watcher);
  return {
    ready: current.listener.ready,
    close() {
      current.watchers.delete(watcher);
      if (current.watchers.size > 0 || shared.get(pool) !== current) return Promise.resolve();
      shared.delete(pool);
      return current.listener.close();
    },
    after(key: string, chainId: number, block: bigint, run: () => void) {
      const entry = waiting.get(key);
      waiting.set(key, { block: entry && entry.block > block ? entry.block : block, chainId, run });
      current.read().catch((error: unknown) => {
        captureException(error, { level: "error" });
        flush(() => true);
      });
    },
  };

  function flush(ready: (entry: { block: bigint; chainId: number }) => boolean) {
    for (const [key, entry] of waiting) {
      if (!ready(entry)) continue;
      waiting.delete(key);
      entry.run();
    }
  }
}

export function checkpointBlock(checkpoint: string) {
  return BigInt(checkpoint.slice(26, 42));
}

function share(database: NodePgDatabase<typeof schema> & { $client: Pool }) {
  const watchers = new Set<Watcher>();
  const read = async () => {
    if (![...watchers].some(({ waiting }) => waiting.size > 0)) return;
    const rows = await database.select({ chainId: checkpoints.chainId, latest: checkpoints.latest }).from(checkpoints);
    const blocks = new Map(rows.map(({ chainId, latest }) => [chainId, checkpointBlock(latest)]));
    for (const watcher of watchers) watcher.flush(blocks);
  };
  const current = { listener: listen(database.$client, read, { listener: "indexed" }), read, watchers };
  shared.set(database.$client, current);
  return current;
}
