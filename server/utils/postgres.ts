import { AuthTypes, Connector, IpAddressTypes } from "@google-cloud/cloud-sql-connector";
import { captureException } from "@sentry/node";
import { env } from "node:process";
import { Pool, type PoolConfig } from "pg";

import secret from "./secret";

import type { SecretManagerServiceClient } from "@google-cloud/secret-manager";

const connector = new Connector();

export default async function postgres(name: string, secrets: SecretManagerServiceClient) {
  const url = await secret(`${name}-postgres-url`, secrets).catch((error: unknown) => {
    if (!env.DATABASE_INSTANCE || !(error instanceof Error && "code" in error && error.code === 9)) throw error;
  });
  return typeof url === "string" ? open({ connectionString: url }) : primary(name, secrets);
}

export function primary(name: string, secrets: SecretManagerServiceClient) {
  return connect(env.DATABASE_INSTANCE, "exa", name, secrets);
}

async function connect(
  instance: string | undefined,
  database: string,
  name: string,
  secrets: SecretManagerServiceClient,
) {
  if (!instance) return open({ connectionString: await secret(`${name}-postgres-url`, secrets) });
  if (!env.DATABASE_USER) throw new Error("missing database user");
  if (env.DATABASE_IP_TYPE && env.DATABASE_IP_TYPE !== "PSC") throw new Error("unknown database ip type");
  return open({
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

function open(config: PoolConfig) {
  return new Pool(config).on("error", (error) => captureException(error, { level: "warning" }));
}
