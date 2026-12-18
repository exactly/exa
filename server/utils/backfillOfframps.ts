import { sql } from "drizzle-orm";

import database, { transactions } from "../database";
import { offramp } from "../hooks/bridge";

import type createBridge from "./ramps/bridge";

export default async function backfillOfframps(
  bridge: Pick<ReturnType<typeof createBridge>, "getStaticTemplates" | "getTemplateTransfers">,
  customers: { bridgeId: string; credentialId: string }[],
  write: boolean,
  wait: (attempt: number) => Promise<unknown>,
) {
  const failed: { credentialId: string; error: unknown }[] = [];
  let found = 0;
  let recorded = 0;
  for (const { bridgeId, credentialId } of customers) {
    try {
      const rows = await retry(async () => {
        const templates = await bridge.getStaticTemplates(bridgeId);
        const instances = await Promise.all(
          templates
            .filter(({ destination }) => destination.external_account_id)
            .map(({ id }) => bridge.getTemplateTransfers(id)),
        );
        return instances.flat().flatMap(({ id, state, destination, receipt }) => {
          const { hash, record } = offramp(state, destination.currency, receipt);
          return hash ? [{ id, credentialId, hashes: [hash], payload: record }] : [];
        });
      });
      found += rows.length;
      if (!write || rows.length === 0) continue;
      const inserted = await retry(() =>
        database
          .insert(transactions)
          .values(rows)
          .onConflictDoUpdate({
            target: transactions.id,
            set: { hashes: sql`excluded.hashes` },
            setWhere: sql`cardinality(${transactions.hashes}) = 0 AND ${transactions.payload}->>'type' = 'offramp'`,
          })
          .returning({ id: transactions.id }),
      );
      recorded += inserted.length;
    } catch (error: unknown) {
      failed.push({ credentialId, error });
    }
  }
  return { customers: customers.length, found, recorded, failed };

  async function retry<T>(task: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await task();
      } catch (error: unknown) {
        if (attempt >= 5) throw error;
        await wait(attempt);
      }
    }
  }
}
