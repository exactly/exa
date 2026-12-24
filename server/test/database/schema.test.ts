import { pushSchema } from "drizzle-kit/api";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { env } from "node:process";
import { Pool } from "pg";
import { afterAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import * as schema from "../../database/schema";

import type * as Supervise from "../../supervise";
import type * as C from "@exactly/common/generated/chain";
import type * as DrizzleKit from "drizzle-kit/api";

if (!env.POSTGRES_URL) throw new Error("missing postgres url");
const url = new URL(env.POSTGRES_URL);
url.pathname = "/exa";
const pool = new Pool({ connectionString: url.href });
const mocks = {
  closeSecrets: vi.fn<() => Promise<void>>(),
  secret: vi.fn<(name: string, secrets: object) => Promise<string>>(),
  supervise: vi.fn<(name: string, created: Promise<Handle>) => void>(),
};

afterAll(() => pool.end());

describe("credentials", () => {
  it.each([
    { isBase: false, pandaId: "panda_id", otherPandaId: "bamboo_id" },
    { isBase: true, pandaId: "bamboo_id", otherPandaId: "panda_id" },
  ])("maps panda id to $pandaId when base is $isBase", async ({ isBase, pandaId, otherPandaId }) => {
    vi.resetModules();
    vi.doMock("@exactly/common/generated/chain", async (importOriginal) => ({
      ...(await importOriginal<typeof C>()),
      isBase,
    }));

    const { credentials } = await import("../../database/schema");

    expect(getTableColumns(credentials).pandaId.name).toBe(pandaId);
    expect(getTableColumns(credentials).otherPandaId.name).toBe(otherPandaId);
  });
});

describe("push", () => {
  beforeEach(() => {
    mocks.closeSecrets.mockReset().mockResolvedValue();
    mocks.secret.mockReset().mockResolvedValue(url.href);
    vi.doUnmock("@exactly/common/generated/chain");
    vi.doUnmock("drizzle-kit/api");
    vi.doMock("@google-cloud/secret-manager", () => ({
      SecretManagerServiceClient: class {
        close = mocks.closeSecrets;
      },
    }));
    vi.doMock("../../supervise", async (importOriginal) => ({
      ...(await importOriginal<typeof Supervise>()),
      default: mocks.supervise,
    }));
    vi.doMock("../../utils/secret", () => ({ default: mocks.secret }));
  });

  it("brings the database to the schema and drops empty tables", async () => {
    await push();
    await pool.query("create table push_empty (id integer)");

    await push();

    const { rows } = await pool.query(
      "select table_name from information_schema.tables where table_name = 'push_empty'",
    );
    expect(rows).toStrictEqual([]);
    await expect(pushSchema(schema, drizzle({ client: pool }))).resolves.toStrictEqual({
      apply: expect.any(Function) as unknown,
      hasDataLoss: false,
      statementsToExecute: [],
      warnings: [],
    });
    expect(mocks.secret.mock.calls.map(([name]) => name)).toStrictEqual(["push-postgres-url", "push-postgres-url"]);
    expect(mocks.closeSecrets).toHaveBeenCalledTimes(2);
  });

  it("refuses to drop rows", async () => {
    await push();
    await pool.query("create table push_rows (id integer); insert into push_rows values (1)");
    onTestFinished(async () => {
      await pool.query("drop table push_rows");
    });

    await expect(push()).rejects.toThrow(/push_rows\S* table with 1 items/);

    const { rows } = await pool.query("select id from push_rows");
    expect(rows).toStrictEqual([{ id: 1 }]);
    expect(mocks.closeSecrets).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      change: "alter table cards rename column mode to legacy_mode",
      conflict: "cards: dropped legacy_mode, added mode",
      undo: "alter table cards rename column legacy_mode to mode",
    },
    {
      change: "alter table sources rename to legacy_sources",
      conflict: "tables: dropped legacy_sources, added sources",
      undo: "alter table legacy_sources rename to sources",
    },
    {
      change: "alter type card_status rename to legacy_card_status",
      conflict: "enums: dropped legacy_card_status, added card_status",
      undo: "alter type legacy_card_status rename to card_status",
    },
  ])("names the conflict in $conflict", async ({ change, conflict, undo }) => {
    await push();
    await pool.query(change);
    onTestFinished(async () => {
      await pool.query(undo);
    });

    await expect(push()).rejects.toStrictEqual(
      new Error(`push can't tell renames from drops, so rename or drop by hand and push again\n${conflict}`, {
        cause: new Error(
          "Interactive prompts require a TTY terminal (process.stdin.isTTY or process.stdout.isTTY is false). This can happen when running in CI, piped input, or non-interactive shells.",
        ),
      }),
    );

    expect(mocks.closeSecrets).toHaveBeenCalledTimes(2);
  });

  it("keeps other push errors", async () => {
    const error = new Error("introspection failed");
    vi.doMock("drizzle-kit/api", async (importOriginal) => ({
      ...(await importOriginal<typeof DrizzleKit>()),
      pushSchema: () => Promise.reject(error),
    }));

    await expect(push()).rejects.toBe(error);

    expect(mocks.closeSecrets).toHaveBeenCalledOnce();
  });

  it("keeps a rejection that isn't an error", async () => {
    const rejection = { message: "Interactive prompts require a TTY terminal" };
    vi.doMock("drizzle-kit/api", async (importOriginal) => ({
      ...(await importOriginal<typeof DrizzleKit>()),
      pushSchema: vi.fn<typeof DrizzleKit.pushSchema>().mockRejectedValue(rejection),
    }));

    await expect(push()).rejects.toBe(rejection);

    expect(mocks.closeSecrets).toHaveBeenCalledOnce();
  });
});

async function push() {
  vi.resetModules();
  mocks.supervise.mockReset();
  await import("../../database/push");
  const created = mocks.supervise.mock.calls[0]?.[1];
  if (!created) throw new Error("missing push");
  expect(mocks.supervise).toHaveBeenCalledExactlyOnceWith("push", created);
  const handle = await created;
  expect(handle.check).toBe(true);
  return handle.ready.finally(() => handle.close());
}

type Handle = { check?: boolean; close(): Promise<unknown>; ready: Promise<unknown> };
