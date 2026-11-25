import { AuthTypes, IpAddressTypes } from "@google-cloud/cloud-sql-connector";
import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { captureException } from "@sentry/node";
import { sql } from "drizzle-orm";
import { once } from "node:events";
import { createConnection } from "node:net";
import { env } from "node:process";
import { Pool } from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import postgres, { databases, end } from "../../utils/postgres";

import type * as CloudSqlConnector from "@google-cloud/cloud-sql-connector";

if (!env.POSTGRES_URL) throw new Error("missing postgres url");
const postgresUrl = env.POSTGRES_URL;
const { hostname, password, port, username } = new URL(postgresUrl);

const mocks = vi.hoisted(() => ({
  accessSecretVersion: vi.fn<(request: { name: string }) => Promise<[{ payload?: { data?: Buffer } }]>>(),
  getOptions:
    vi.fn<
      (options: CloudSqlConnector.ConnectionOptions) => Promise<CloudSqlConnector.DriverOptions & { password: string }>
    >(),
}));

vi.mock("@google-cloud/cloud-sql-connector", async (importOriginal) => ({
  ...(await importOriginal<typeof CloudSqlConnector>()),
  Connector: class {
    getOptions = mocks.getOptions;
  },
}));

vi.mock("@google-cloud/secret-manager", () => ({
  SecretManagerServiceClient: class {
    accessSecretVersion = mocks.accessSecretVersion;
    close = () => Promise.resolve();
    getProjectId = () => Promise.resolve("exa-test");
  },
}));

vi.mock("@sentry/node", { spy: true });

const secrets = new SecretManagerServiceClient();
const url = () => mocks.accessSecretVersion.mockResolvedValue([{ payload: { data: Buffer.from(postgresUrl) } }]);
const failure = (code: number) => Object.assign(new Error(`secret failed with ${code}`), { code });

afterAll(() => secrets.close());

describe("postgres", () => {
  beforeEach(() => {
    vi.mocked(captureException).mockClear();
    mocks.accessSecretVersion.mockReset().mockRejectedValue(failure(9));
    mocks.getOptions.mockReset().mockImplementation(() =>
      Promise.resolve({
        password,
        stream: () => {
          const socket = createConnection(Number(port), hostname);
          socket.connect = () => socket;
          return socket;
        },
      }),
    );
    vi.stubEnv("DATABASE_INSTANCE", "exa-dev:us-west1:sandbox-database");
    vi.stubEnv("DATABASE_IP_TYPE", "");
    vi.stubEnv("DATABASE_USER", username);
    vi.stubEnv("INDEXER_DATABASE", "");
    vi.stubEnv("INDEXER_INSTANCE", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("connects to the url of its secret without an instance", async () => {
    vi.stubEnv("DATABASE_INSTANCE", "");
    url();

    const pool = await postgres("api", secrets);
    const { rows } = await pool.query("select current_user, current_database()").finally(() => pool.end());

    expect(rows).toStrictEqual([{ current_user: username, current_database: "postgres" }]);
    expect(mocks.accessSecretVersion).toHaveBeenCalledExactlyOnceWith(
      { name: "projects/exa-test/secrets/localhost-api-postgres-url/versions/latest" },
      { timeout: 240_000 },
    );
    expect(mocks.getOptions).not.toHaveBeenCalled();
  });

  it("connects to the url of its secret while it is enabled", async () => {
    url();

    const pool = await postgres("api", secrets);
    const { rows } = await pool.query("select current_database()").finally(() => pool.end());

    expect(rows).toStrictEqual([{ current_database: "postgres" }]);
    expect(mocks.getOptions).not.toHaveBeenCalled();
  });

  it("connects to the exa database of its instance as its iam user once its url is disabled", async () => {
    mocks.accessSecretVersion.mockRejectedValue(failure(9));

    const pool = await postgres("api", secrets);
    const { rows } = await pool.query("select current_user, current_database()").finally(() => pool.end());

    expect(rows).toStrictEqual([{ current_user: username, current_database: "exa" }]);
    expect(mocks.accessSecretVersion).toHaveBeenCalledExactlyOnceWith(
      { name: "projects/exa-test/secrets/localhost-api-postgres-url/versions/latest" },
      { timeout: 240_000 },
    );
    expect(mocks.getOptions).toHaveBeenCalledExactlyOnceWith({
      authType: AuthTypes.IAM,
      instanceConnectionName: "exa-dev:us-west1:sandbox-database",
      ipType: IpAddressTypes.PRIVATE,
    });
    expect(pool.options.max).toBe(5);
  });

  it.each([
    { source: "url", connect: url },
    { source: "instance", connect: () => mocks.accessSecretVersion.mockRejectedValue(failure(9)) },
  ])("reports an idle connection lost by its $source and opens another", async ({ connect }) => {
    connect();
    const pool = await postgres("api", secrets);
    const admin = new Pool({ connectionString: postgresUrl });
    const { rows } = await pool.query<{ pid: number }>("select pg_backend_pid() as pid");
    const lost = once(pool, "error") as Promise<[Error]>;
    await admin.query("select pg_terminate_backend($1)", [rows[0]?.pid]).finally(() => admin.end());
    const [error] = await lost;

    const next = await pool.query<{ pid: number }>("select pg_backend_pid() as pid").finally(() => pool.end());

    expect(error.message).toBe("terminating connection due to administrator command");
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { level: "warning" });
    expect(next.rows).toStrictEqual([{ pid: expect.any(Number) as number }]);
    expect(next.rows[0]?.pid).not.toBe(rows[0]?.pid);
  });

  it.each([
    { behavior: "keeps", source: "url", connect: url, options: { idleTimeoutMillis: 0 }, open: 1 }, // cspell:ignore millis
    { behavior: "keeps", source: "instance", connect: () => undefined, options: { idleTimeoutMillis: 0 }, open: 1 },
    { behavior: "closes", source: "instance", connect: () => undefined, options: {}, open: 0 },
  ])("$behavior an idle connection by its $source with $options", async ({ connect, options, open }) => {
    connect();
    const pool = await postgres("panda", secrets, options);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await pool.query("select 1");
      vi.advanceTimersByTime(60_000);
    } finally {
      vi.useRealTimers();
    }
    const connections = pool.totalCount;
    await pool.end();

    expect(connections).toBe(open);
  });

  it.each([
    { source: "url", connect: url },
    { source: "instance", connect: () => undefined },
  ])("fails a query past its timeout and replaces its $source connection", async ({ connect }) => {
    connect();
    const pool = await postgres("panda", secrets, { query_timeout: 100 });
    const { rows } = await pool.query<{ pid: number }>("select pg_backend_pid() as pid");

    const slow = pool.query("select pg_sleep(1)");
    await expect(slow).rejects.toThrow("Query read timeout");
    const next = await pool.query<{ pid: number }>("select pg_backend_pid() as pid").finally(() => pool.end());

    expect(next.rows[0]?.pid).not.toBe(rows[0]?.pid);
  });

  it.each([
    { state: "deleted", code: 5 },
    { state: "denied", code: 7 },
  ])("keeps the error of a $state url", async ({ code }) => {
    const error = failure(code);
    mocks.accessSecretVersion.mockRejectedValue(error);

    await expect(postgres("api", secrets)).rejects.toBe(error);
    expect(mocks.getOptions).not.toHaveBeenCalled();
  });

  it("keeps a disabled url without an instance", async () => {
    vi.stubEnv("DATABASE_INSTANCE", "");
    const error = failure(9);
    mocks.accessSecretVersion.mockRejectedValue(error);

    await expect(postgres("api", secrets)).rejects.toBe(error);
    expect(mocks.getOptions).not.toHaveBeenCalled();
  });

  it("keeps a code 9 rejection that isn't an error", async () => {
    const rejection = { code: 9 };
    mocks.accessSecretVersion.mockRejectedValue(rejection);

    await expect(postgres("api", secrets)).rejects.toBe(rejection);
    expect(mocks.getOptions).not.toHaveBeenCalled();
  });

  it("keeps the error of a url without data", async () => {
    mocks.accessSecretVersion.mockResolvedValue([{ payload: {} }]);

    await expect(postgres("api", secrets)).rejects.toThrow("missing secret api-postgres-url");
    expect(mocks.getOptions).not.toHaveBeenCalled();
  });

  it("connects to the exa database of its instance over private service connect", async () => {
    vi.stubEnv("DATABASE_IP_TYPE", "PSC");

    const pool = await postgres("api", secrets);
    const { rows } = await pool.query("select current_user, current_database()").finally(() => pool.end());

    expect(rows).toStrictEqual([{ current_user: username, current_database: "exa" }]);
    expect(mocks.getOptions).toHaveBeenCalledExactlyOnceWith({
      authType: AuthTypes.IAM,
      instanceConnectionName: "exa-dev:us-west1:sandbox-database",
      ipType: IpAddressTypes.PSC,
    });
  });

  it("rejects an unknown ip type", async () => {
    vi.stubEnv("DATABASE_IP_TYPE", "psc");

    await expect(postgres("api", secrets)).rejects.toThrow("unknown database ip type");
    expect(mocks.getOptions).not.toHaveBeenCalled();
  });

  it("rejects an instance without its database user", async () => {
    vi.stubEnv("DATABASE_USER", "");

    await expect(postgres("api", secrets)).rejects.toThrow("missing database user");
    expect(mocks.getOptions).not.toHaveBeenCalled();
  });

  it("reads views from the indexer database", async () => {
    vi.stubEnv("INDEXER_DATABASE", "postgres");
    vi.stubEnv("INDEXER_INSTANCE", "exa-dev:us-west1:sandbox-indexer");

    const { database, views } = await databases("api", secrets);
    const query = sql`select current_database()`;
    const [server, indexer] = await Promise.all([database.execute(query), views.execute(query)]).finally(() =>
      end(database, views),
    );

    expect(server.rows).toStrictEqual([{ current_database: "exa" }]);
    expect(indexer.rows).toStrictEqual([{ current_database: "postgres" }]);
    expect(mocks.getOptions).toHaveBeenCalledTimes(2);
    expect(mocks.getOptions).toHaveBeenCalledWith({
      authType: AuthTypes.IAM,
      instanceConnectionName: "exa-dev:us-west1:sandbox-database",
      ipType: IpAddressTypes.PRIVATE,
    });
    expect(mocks.getOptions).toHaveBeenCalledWith({
      authType: AuthTypes.IAM,
      instanceConnectionName: "exa-dev:us-west1:sandbox-indexer",
      ipType: IpAddressTypes.PRIVATE,
    });
    expect(database.$client.ended).toBe(true);
    expect(views.$client.ended).toBe(true);
  });

  it("rejects an indexer instance without its database", async () => {
    vi.stubEnv("INDEXER_INSTANCE", "exa-dev:us-west1:sandbox-indexer");

    await expect(databases("api", secrets)).rejects.toThrow("missing indexer database");
  });

  it("reads views from its own database without an indexer instance", async () => {
    const { database, views } = await databases("api", secrets);
    const { rows } = await Promise.resolve(views.execute(sql`select current_database()`)).finally(() =>
      end(database, views),
    );

    expect(rows).toStrictEqual([{ current_database: "exa" }]);
    expect(views.$client).toBe(database.$client);
    expect(database.$client.ended).toBe(true);
    expect(mocks.getOptions).toHaveBeenCalledOnce();
  });
});
