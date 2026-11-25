import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { generateDrizzleJson, pushSchema } from "drizzle-kit/api";
import { drizzle } from "drizzle-orm/node-postgres";

import * as schema from "./schema";
import supervise, { own } from "../supervise";
import { primary } from "../utils/postgres";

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
            const [{ rows }, types] = await Promise.all([
              client.query<{ column_name: string; table_name: string }>(
                "select table_name, column_name from information_schema.columns where table_schema = 'public' order by table_name, ordinal_position",
              ),
              client.query<{ typname: string }>( // cspell:ignore nspname typname typnamespace typtype
                "select typname from pg_type join pg_namespace on pg_namespace.oid = typnamespace where nspname = 'public' and typtype = 'e' order by typname",
              ),
            ]);
            const live = new Map<string, string[]>();
            for (const { column_name: column, table_name: table } of rows)
              live.set(table, [...(live.get(table) ?? []), column]);
            const { enums, tables: definitions } = generateDrizzleJson(schema);
            const tables = Object.values(definitions).map(({ columns, name }) => ({
              columns: Object.keys(columns),
              name,
            }));
            throw new Error(
              [
                "push can't tell renames from drops, so rename or drop by hand and push again",
                ...[
                  { after: tables.map(({ name }) => name), before: [...live.keys()], name: "tables" },
                  {
                    after: Object.values(enums).map(({ name }) => name),
                    before: types.rows.map(({ typname }) => typname),
                    name: "enums",
                  },
                  ...tables.map(({ columns, name }) => ({ after: columns, before: live.get(name) ?? columns, name })),
                ].flatMap(({ after, before, name }) => {
                  const dropped = before.filter((item) => !after.includes(item));
                  const added = after.filter((item) => !before.includes(item));
                  return dropped.length > 0 && added.length > 0
                    ? [`${name}: dropped ${dropped.join(", ")}, added ${added.join(", ")}`]
                    : [];
                }),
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
