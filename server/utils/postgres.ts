import { AuthTypes, Connector, IpAddressTypes } from "@google-cloud/cloud-sql-connector";
import { drizzle } from "drizzle-orm/node-postgres";
import { env } from "node:process";
import { Pool } from "pg";

import stack from "@exactly/common/stack";

import secret from "./secret";
import * as schema from "../database/schema";

import type { SecretManagerServiceClient } from "@google-cloud/secret-manager";

const connector = new Connector();

export default async function postgres(name: string, secrets: SecretManagerServiceClient) {
  const url = await secret(`${name}-postgres-url`, secrets).catch((error: unknown) => {
    if (!env.DATABASE_INSTANCE || !retired(error)) throw error;
  });
  return typeof url === "string" ? new Pool({ connectionString: url }) : primary(name, secrets);
}

export function primary(name: string, secrets: SecretManagerServiceClient) {
  return connect(env.DATABASE_INSTANCE, "exa", name, secrets);
}

export function indexer(name: string, secrets: SecretManagerServiceClient) {
  return connect(env.INDEXER_INSTANCE, stack, name, secrets);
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
  database: string,
  name: string,
  secrets: SecretManagerServiceClient,
) {
  if (!instance) return new Pool({ connectionString: await secret(`${name}-postgres-url`, secrets) });
  if (!env.DATABASE_USER) throw new Error("missing database user");
  if (env.DATABASE_IP_TYPE && env.DATABASE_IP_TYPE !== "PSC") throw new Error("unknown database ip type");
  return new Pool({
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

function retired(error: unknown) {
  return error instanceof Error && "code" in error && (error.code === 5 || error.code === 9);
}
