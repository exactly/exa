import { isNotNull } from "drizzle-orm";
import { argv, env } from "node:process";
import { setTimeout } from "node:timers/promises";
import { nonEmpty, parse, pipe, string } from "valibot";

import chain from "@exactly/common/generated/chain";

import database, { credentials } from "../database";
import backfillOfframps from "../utils/backfillOfframps";
import createBridge from "../utils/ramps/bridge";

/* eslint-disable n/no-process-exit, unicorn/no-process-exit, no-console -- cli */
async function backfill(write: boolean) {
  console.log(`${chain.name} (${chain.id}), ${write ? "writing" : "dry run: pass --write to record them"}`);
  const bridge = createBridge(
    parse(pipe(string("bridge key"), nonEmpty("bridge key")), env.BRIDGE_API_KEY),
    parse(pipe(string("bridge url"), nonEmpty("bridge url")), env.BRIDGE_API_URL),
  );
  const rows = await database.query.credentials.findMany({
    columns: { id: true, bridgeId: true },
    where: isNotNull(credentials.bridgeId),
    orderBy: credentials.id,
  });
  const customers = rows.flatMap(({ id, bridgeId }) => (bridgeId ? [{ bridgeId, credentialId: id }] : []));
  const { found, recorded, failed } = await backfillOfframps(bridge, customers, write, (attempt) =>
    setTimeout(1000 * 2 ** attempt),
  );
  for (const { credentialId, error } of failed) console.error(credentialId, error);
  console.log(`${customers.length} customers, ${found} cash-outs with a deposit, ${recorded} recorded`);
  if (failed.length > 0) {
    throw new Error(`${failed.length} customers failed: ${failed.map(({ credentialId }) => credentialId).join(", ")}`);
  }
}

function fail(error: unknown) {
  console.error(error);
  process.exit(1);
}

backfill(argv.includes("--write")).then(() => process.exit(0), fail);
/* eslint-enable n/no-process-exit, unicorn/no-process-exit, no-console */
