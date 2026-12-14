import { argv, env } from "node:process";
import { setTimeout } from "node:timers/promises";
import { nonEmpty, parse, pipe, string } from "valibot";

import chain from "@exactly/common/generated/chain";
import { Address } from "@exactly/common/validation";

import database, { credentials } from "../database";
import createManteca, { currenciesByExchange, isVirtual } from "../utils/ramps/manteca";

/* eslint-disable n/no-process-exit, unicorn/no-process-exit, no-console -- cli */
async function virtual(write: boolean) {
  console.log(`${chain.name} (${chain.id})`);
  const manteca = createManteca(
    parse(pipe(string(), nonEmpty()), env.MANTECA_API_KEY),
    parse(pipe(string(), nonEmpty()), env.MANTECA_API_URL),
  );
  const rows = await database.query.credentials.findMany({
    columns: { account: true },
    orderBy: credentials.account,
  });
  let missing = 0;
  let assigned = 0;
  let failed = 0;
  for (const { account: raw } of rows) {
    const account = parse(Address, raw);
    await setTimeout(500);
    try {
      const user = await manteca.getUser(account);
      if (user?.status !== "ACTIVE") continue;
      const wallet = user.platformStatus?.WALLET;
      if (wallet !== undefined && wallet !== "ACTIVE") {
        console.log(account, "wallet not active");
        continue;
      }
      for (const currency of currenciesByExchange[user.exchange].filter(isVirtual)) {
        if (await manteca.getVirtualAccount(account, currency)) continue;
        missing += 1;
        if (!write) {
          console.log(account, currency, "missing");
          continue;
        }
        const { status } = await manteca.assignVirtualAccount(account, currency);
        assigned += 1;
        console.log(account, currency, "assigned", status);
      }
    } catch (error) {
      failed += 1;
      console.error(account, error instanceof Error ? error.message : error);
    }
  }
  console.log(`${missing} missing virtual accounts in ${rows.length} accounts, ${failed} failed`);
  console.log(write ? `assigned ${assigned} of ${missing}` : "dry run: pass --write to assign them");
}

function fail(error: unknown) {
  console.error(error);
  process.exit(1);
}

virtual(argv.includes("--write")).then(() => process.exit(0), fail);
/* eslint-enable n/no-process-exit, unicorn/no-process-exit, no-console */
