import { pushSchema } from "drizzle-kit/api";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { env } from "node:process";
import { Pool } from "pg";
import { afterAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import * as schema from "../../database/schema";

import type * as Supervise from "../../supervise";
import type * as C from "@exactly/common/generated/chain";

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

    const { rows } = await pool.query("select to_regclass('push_empty') as table");
    expect(rows).toStrictEqual([{ table: null }]);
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
