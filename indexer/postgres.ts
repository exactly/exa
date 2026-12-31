import { AuthTypes, Connector, IpAddressTypes } from "@google-cloud/cloud-sql-connector";
import { env } from "node:process";

const connector = new Connector();

export default async function postgres() {
  if (!env.INDEXER_INSTANCE) return;
  if (!env.DATABASE_USER) throw new Error("missing database user");
  if (env.DATABASE_IP_TYPE && env.DATABASE_IP_TYPE !== "PSC") throw new Error("unknown database ip type");
  const { default: stack } = await import("@exactly/common/stack.js");
  return {
    ...(await connector.getOptions({
      authType: AuthTypes.IAM,
      instanceConnectionName: env.INDEXER_INSTANCE,
      ipType: env.DATABASE_IP_TYPE === "PSC" ? IpAddressTypes.PSC : IpAddressTypes.PRIVATE,
    })),
    database: stack,
    user: env.DATABASE_USER,
  };
}

export function close() {
  connector.close();
}
