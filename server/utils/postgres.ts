import { AuthTypes, Connector, IpAddressTypes } from "@google-cloud/cloud-sql-connector";
import { captureException } from "@sentry/node";
import { env } from "node:process";
import { Pool, type PoolConfig } from "pg";

import secret from "./secret";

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

async function connect(
  instance: string | undefined,
  database: string,
  name: string,
  secrets: SecretManagerServiceClient,
  options: Options,
) {
  if (!instance) return open({ ...options, connectionString: await secret(`${name}-postgres-url`, secrets) });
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
