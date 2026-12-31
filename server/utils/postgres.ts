import { AuthTypes, Connector, IpAddressTypes } from "@google-cloud/cloud-sql-connector";
import { captureException } from "@sentry/node";
import { drizzle } from "drizzle-orm/node-postgres";
import { env } from "node:process";
import { Pool, type PoolConfig } from "pg";

import secret from "./secret";
import * as schema from "../database/schema";

import type { SecretManagerServiceClient } from "@google-cloud/secret-manager";

const connector = new Connector();

export default async function postgres(name: string, secrets: SecretManagerServiceClient, options: Options = {}) {
  const url = await secret(`${name}-postgres-url`, secrets).catch((error: unknown) => {
    if (!env.DATABASE_INSTANCE || !(error instanceof Error && "code" in error && error.code === 9)) throw error;
  });
  return typeof url === "string" ? open({ ...options, connectionString: url }) : primary(name, secrets, options);
}

export function primary(name: string, secrets: SecretManagerServiceClient, options: Options = {}) {
  return connect(env.DATABASE_INSTANCE, "exa", name, secrets, options);
}

export function indexer(name: string, secrets: SecretManagerServiceClient) {
  return connect(env.INDEXER_INSTANCE, env.INDEXER_DATABASE, name, secrets, {});
}

export async function databases(name: string, secrets: SecretManagerServiceClient) {
  const [server, views] = await Promise.all([
    postgres(name, secrets),
    env.INDEXER_INSTANCE ? indexer(name, secrets) : undefined,
  ]);
  return { database: drizzle({ client: server, schema }), views: drizzle({ client: views ?? server, schema }) };
}

export function end(...clients: { $client: Pool }[]) {
  return Promise.all([...new Set(clients.map(({ $client }) => $client))].map((client) => client.end()));
}

async function connect(
  instance: string | undefined,
  database: string | undefined,
  name: string,
  secrets: SecretManagerServiceClient,
  options: Options,
) {
  if (!instance) return open({ ...options, connectionString: await secret(`${name}-postgres-url`, secrets) });
  if (!database) throw new Error("missing indexer database");
  if (!env.DATABASE_USER) throw new Error("missing database user");
  if (env.DATABASE_IP_TYPE && env.DATABASE_IP_TYPE !== "PSC") throw new Error("unknown database ip type");
  return open({
    ...options,
    ...(await connector.getOptions({
      authType: AuthTypes.IAM,
      instanceConnectionName: instance,
      ipType: env.DATABASE_IP_TYPE === "PSC" ? IpAddressTypes.PSC : IpAddressTypes.PRIVATE,
    })),
    database,
    max: 5,
    user: env.DATABASE_USER,
  });
}

type Options = Pick<PoolConfig, "idleTimeoutMillis" | "query_timeout">; // cspell:ignore millis

function open(config: PoolConfig) {
  return new Pool(config).on("error", (error) => captureException(error, { level: "warning" }));
}
