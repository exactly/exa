import { $ } from "execa";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

describe("promote", () => {
  const url = "postgres://postgres:postgres@localhost:8432/promote?sslmode=disable"; // cspell:ignore sslmode nspname plpgsql
  const client = new pg.Client({ connectionString: url });
  const promote = (schema: string, timeout?: number) =>
    $({
      cwd: "node_modules/@exactly/indexer",
      env: { POSTGRES_URL: url },
      reject: false,
      timeout,
    })`node promote.ts ${schema}`;
  const targets = () =>
    client
      .query<{
        table_name: string;
        table_schema: string;
      }>(
        "select table_name, table_schema from information_schema.view_table_usage where view_schema = 'indexer' order by table_name",
      )
      .then(({ rows }) => rows.map(({ table_name, table_schema }) => `${table_name}:${table_schema}`));

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url.replace("/promote?", "/postgres?") });
    await admin.connect();
    await admin.query("drop database if exists promote");
    await admin.query("create database promote");
    await admin.end();
    await client.connect();
    await client.query(`
      create schema indexer;
      create function indexer.live_query_notify() returns trigger language plpgsql as $$ begin return null; end $$;
    `);
    for (const [schema, columns] of [
      ["live", "id text, assets numeric(78)"],
      ["candidate", "id text, receiver text, assets numeric(78)"],
      ["stale", "id text, assets numeric(78)"],
      ["broken", "id text"],
      ["stopped", "id text, receiver text, assets numeric(78)"],
    ] as const) {
      await client.query(`
        create schema ${schema};
        create table ${schema}._ponder_meta (key text primary key, value jsonb);
        insert into ${schema}._ponder_meta values ('app', '{"is_ready": 1, "is_locked": 1, "heartbeat_at": ${Date.now()}, "table_names": ["withdraws"]}');
        create table ${schema}._ponder_checkpoint (chain_id bigint, latest_checkpoint text);
        create table ${schema}.withdraws (${columns});
      `);
    }
    await client.query(`
      create view indexer.withdraws as select * from live.withdraws;
      create view indexer._ponder_meta as select * from live._ponder_meta;
      create view indexer._ponder_checkpoint as select * from live._ponder_checkpoint;
      create view indexer.executions as select * from live.withdraws;
    `);
  });

  afterAll(() => client.end());

  it("refuses a deployment that lacks a live column", async () => {
    const { exitCode, stderr } = await promote("broken");

    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("broken lacks withdraws.assets");
    await expect(targets()).resolves.toStrictEqual([
      "_ponder_checkpoint:live",
      "_ponder_meta:live",
      "withdraws:live",
      "withdraws:live",
    ]);
  });

  it("waits for a ready deployment whose indexer stopped", async () => {
    await client.query(
      "update stopped._ponder_meta set value = jsonb_set(value, '{heartbeat_at}', to_jsonb($1::bigint))",
      [Date.now() - 60_000],
    );

    const { timedOut } = await promote("stopped", 3000);

    expect(timedOut).toBe(true);
    await expect(targets()).resolves.toStrictEqual([
      "_ponder_checkpoint:live",
      "_ponder_meta:live",
      "withdraws:live",
      "withdraws:live",
    ]);
  });

  it("swaps the views, moves the trigger and drops stale deployments", async () => {
    const { exitCode } = await promote("candidate");

    expect(exitCode).toBe(0);
    await expect(targets()).resolves.toStrictEqual([
      "_ponder_checkpoint:candidate",
      "_ponder_meta:candidate",
      "withdraws:candidate",
    ]);
    await expect(
      client
        .query<{
          column_name: string;
        }>(
          "select column_name from information_schema.columns where table_schema = 'indexer' and table_name = 'withdraws' order by ordinal_position",
        )
        .then(({ rows }) => rows.map(({ column_name }) => column_name)),
    ).resolves.toStrictEqual(["id", "receiver", "assets"]);
    await expect(
      client
        .query<{
          table: string;
        }>(
          "select event_object_schema as table from information_schema.triggers where trigger_name = 'indexer_live_query_notify'",
        )
        .then(({ rows }) => [...new Set(rows.map(({ table }) => table))]),
    ).resolves.toStrictEqual(["candidate"]);
    await expect(
      client
        .query<{
          nspname: string;
        }>(
          "select nspname from pg_namespace where nspname in ('live', 'candidate', 'stale', 'broken') order by nspname",
        )
        .then(({ rows }) => rows.map(({ nspname }) => nspname)),
    ).resolves.toStrictEqual(["candidate", "live"]);
  });
});
