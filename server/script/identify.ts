import { Analytics } from "@segment/analytics-node";
import { sql } from "drizzle-orm";
import { argv, env } from "node:process";
import { nonEmpty, parse, pipe, string } from "valibot";

import chain from "@exactly/common/generated/chain";
import { business } from "@exactly/common/tenants";
import { Address } from "@exactly/common/validation";

import database, { credentials } from "../database";

/* eslint-disable n/no-process-exit, unicorn/no-process-exit, no-console -- cli */
async function identify(write: boolean) {
  console.log(`${chain.name} (${chain.id}), business salt ${business}`);
  const rows = await database.query.credentials.findMany({
    columns: { account: true },
    where: sql`lower(${credentials.salt}) = ${business.toLowerCase()}`,
    orderBy: credentials.account,
  });
  const accounts = rows.map(({ account }) => parse(Address, account));
  for (const account of accounts) console.log(account);
  console.log(`${accounts.length} business accounts`);
  if (!write) {
    console.log("dry run: pass --write to identify them as business");
    return;
  }
  if (accounts.length === 0) throw new Error("no business accounts: is common generated for this database's chain?");
  const analytics = new Analytics({ writeKey: parse(pipe(string(), nonEmpty()), env.SEGMENT_WRITE_KEY) });
  let delivered = 0;
  for (const account of accounts) analytics.identify({ userId: account, traits: { tenant: "business" } }, count);
  await analytics.closeAndFlush();
  console.log(`identified ${delivered} of ${accounts.length} business accounts`);
  if (delivered < accounts.length) throw new Error(`${accounts.length - delivered} identifies not delivered`);

  function count(error?: unknown) {
    if (error === undefined) delivered += 1;
  }
}

function fail(error: unknown) {
  console.error(error);
  process.exit(1);
}

identify(argv.includes("--write")).then(() => process.exit(0), fail);
/* eslint-enable n/no-process-exit, unicorn/no-process-exit, no-console */
