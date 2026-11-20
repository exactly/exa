import "../mocks/sentry";

import { captureException } from "@sentry/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import database from "../../database";
import indexed from "../../utils/indexed";
import anvilClient from "../anvilClient";

const pool = database.$client;
const query = pool.query.bind(pool) as (config: string | { text: string }) => Promise<unknown>;

describe("indexed", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reads the indexed block from the checkpoint", async () => {
    const indexer = indexed(database);
    await indexer.ready;
    const later = vi.fn();
    const earlier = vi.fn();

    indexer.after("later", 31_337, (await anvilClient.getBlockNumber()) + 1000n, later);
    indexer.after("earlier", 31_337, 1n, earlier);

    await vi.waitFor(() => expect(earlier).toHaveBeenCalledOnce());
    expect(later).not.toHaveBeenCalled();
    await indexer.close();
  });

  it("runs once the indexer has the block", async () => {
    const reads = mockCheckpoints(5n);
    const indexer = indexed(database);
    await indexer.ready;
    const run = vi.fn();

    indexer.after("account", 31_337, 6n, run);
    await vi.waitFor(() => expect(reads).toHaveBeenCalled());
    expect(run).not.toHaveBeenCalled();
    mockCheckpoints(6n);
    await pool.query(`NOTIFY "indexer_live_query"`);

    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    await indexer.close();
  });

  it("runs right away when the indexer is already past the block", async () => {
    mockCheckpoints(9n);
    const indexer = indexed(database);
    await indexer.ready;
    const run = vi.fn();

    indexer.after("account", 31_337, 6n, run);

    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    await indexer.close();
  });

  it("runs right away on chains the indexer does not cover", async () => {
    mockCheckpoints(0n);
    const indexer = indexed(database);
    await indexer.ready;
    const run = vi.fn();

    indexer.after("account", 10, 6n, run);

    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    await indexer.close();
  });

  it("waits for the latest block of each key", async () => {
    mockCheckpoints(5n);
    const indexer = indexed(database);
    await indexer.ready;
    const first = vi.fn();
    const second = vi.fn();

    indexer.after("account", 31_337, 8n, first);
    indexer.after("account", 31_337, 7n, second);
    const reads = mockCheckpoints(7n);
    await pool.query(`NOTIFY "indexer_live_query"`);
    await vi.waitFor(() => expect(reads).toHaveBeenCalled());
    expect(second).not.toHaveBeenCalled();
    mockCheckpoints(8n);
    await pool.query(`NOTIFY "indexer_live_query"`);

    await vi.waitFor(() => expect(second).toHaveBeenCalledOnce());
    expect(first).not.toHaveBeenCalled();
    await indexer.close();
  });

  it("shares one listener per pool", async () => {
    mockCheckpoints(5n);
    const connect = vi.spyOn(pool, "connect");
    const activity = indexed(database);
    const panda = indexed(database);
    await Promise.all([activity.ready, panda.ready]);
    expect(connect).toHaveBeenCalledOnce();
    const first = vi.fn();
    const second = vi.fn();

    activity.after("account", 31_337, 6n, first);
    panda.after("account", 31_337, 6n, second);
    mockCheckpoints(6n);
    await pool.query(`NOTIFY "indexer_live_query"`);

    await vi.waitFor(() => expect(second).toHaveBeenCalledOnce());
    expect(first).toHaveBeenCalledOnce();
    await activity.close();
    await panda.close();
  });

  it("runs everything when the indexer can not be read", async () => {
    const indexer = indexed(database);
    await indexer.ready;
    const error = new Error("down");
    vi.spyOn(pool as { query: typeof query }, "query").mockRejectedValueOnce(error);
    const run = vi.fn();

    indexer.after("account", 31_337, 6n, run);

    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ cause: error }), { level: "error" });
    await indexer.close();
  });
});

function mockCheckpoints(block: bigint) {
  const checkpoint = `1700000000${"31337".padStart(16, "0")}${String(block).padStart(16, "0")}${"0".repeat(33)}`;
  const reads = vi.fn<() => void>();
  vi.spyOn(pool as { query: typeof query }, "query").mockImplementation((config) => {
    if (!(typeof config === "string" ? config : config.text).includes("_ponder_checkpoint")) return query(config);
    reads();
    return Promise.resolve({ rows: [["31337", checkpoint]] });
  });
  return reads;
}
