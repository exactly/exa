import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { generateDrizzleJson, pushSchema } from "drizzle-kit/api";
import { drizzle } from "drizzle-orm/node-postgres";

import * as schema from "./schema";
import supervise, { own } from "../supervise";
import { primary } from "../utils/postgres";

import type { Pool } from "pg";

const secrets = new SecretManagerServiceClient();

supervise(
  "push",
  primary("push", secrets).then((client) =>
    own(
      {
        check: true,
        ready: pushSchema(schema, drizzle({ client }))
          .catch(async (error: unknown) => {
            if (!(error instanceof Error && error.message.startsWith("Interactive prompts require a TTY"))) throw error;
            throw new Error(
              [
                "push can't tell renames from drops, so rename or drop by hand and push again",
                ...(await conflicts(client)),
              ].join("\n"),
              { cause: error },
            );
          })
          .then(({ apply, hasDataLoss, warnings }) => {
            if (hasDataLoss || warnings.length > 0) throw new Error(warnings.join("\n") || "data loss");
            return apply();
          }),
      },
      () => client.end(),
      () => secrets.close(),
    ),
  ),
);

async function conflicts(client: Pool) {
  const { rows } = await client.query<{ column_name: string; table_name: string }>(
    "select table_name, column_name from information_schema.columns where table_schema = 'public' order by table_name, ordinal_position",
  );
  const live = new Map<string, string[]>();
  for (const { column_name: column, table_name: table } of rows) live.set(table, [...(live.get(table) ?? []), column]);
  const tables = Object.values(generateDrizzleJson(schema).tables).map(({ columns, name }) => ({
    columns: Object.keys(columns),
    name,
  }));
  return [
    { after: tables.map(({ name }) => name), before: [...live.keys()], name: "tables" },
    ...tables.map(({ columns, name }) => ({ after: columns, before: live.get(name) ?? columns, name })),
  ].flatMap(({ after, before, name }) => {
    const dropped = before.filter((item) => !after.includes(item));
    const added = after.filter((item) => !before.includes(item));
    return dropped.length > 0 && added.length > 0
      ? [`${name}: dropped ${dropped.join(", ")}, added ${added.join(", ")}`]
      : [];
  });
}
