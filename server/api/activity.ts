import { renderToBuffer } from "@react-pdf/renderer";

import { captureException, setUser } from "@sentry/node";
import { Semaphore } from "async-mutex";
import {
  and,
  arrayOverlaps,
  asc,
  desc,
  eq,
  exists,
  getViewSelectedFields,
  gt,
  inArray,
  lte,
  min,
  not,
  notExists,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { alias, type AnyPgColumn, type PgSelect } from "drizzle-orm/pg-core";
import { Hono } from "hono";
import { accepts } from "hono/accepts";
import { describeRoute, resolver } from "hono-openapi";
import {
  array,
  bigint,
  boolean,
  check,
  decimal,
  digits,
  fallback,
  finite,
  flatten,
  gtValue,
  intersect,
  is,
  isoTimestamp,
  length,
  literal,
  looseObject,
  minLength,
  minValue,
  nullable,
  nullish,
  number,
  object,
  omit,
  optional,
  parse,
  picklist,
  pipe,
  regex,
  safeParse,
  string,
  transform,
  undefined_,
  union,
  variant,
  type InferInput,
  type InferOutput,
} from "valibot";
import { bytesToString, hexToBigInt, hexToBytes, TransactionReceiptNotFoundError, zeroHash } from "viem";
import { entryPoint06Abi, entryPoint06Address } from "viem/account-abstraction";

import dollars from "@exactly/common/dollars";
import fixedRate from "@exactly/common/fixedRate";
import chain, { chains, debtManagerAddress, marketAbi, marketUSDCAddress } from "@exactly/common/generated/chain";
import ProposalType, { decodeWithdraw } from "@exactly/common/ProposalType";
import { Address, Hash, Hex } from "@exactly/common/validation";
import { effectiveRate, WAD } from "@exactly/lib";

import * as indexer from "../database/indexer";
import { cards, credentials, transactions } from "../database/schema";
import { collectors as cryptomateCollectors } from "../utils/cryptomate";
import {
  declineKey,
  declineMessage,
  markup,
  collectors as pandaCollectors,
  programChain,
  served,
} from "../utils/panda";
import publicClient, { clients } from "../utils/publicClient";
import { decodeNonceKey, syntheticStatuses, withdrawStatuses } from "../utils/ramps/manteca";
import Statement from "../utils/Statement";
import vValidator from "../utils/validator";
import validatorHook from "../utils/validatorHook";

import type * as schema from "../database/schema";
import type { Auth } from "../middleware/auth";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

const ActivityTypes = picklist([
  "card",
  "pay",
  "received",
  "repay",
  "sent",
  "loan",
  "rollover",
  "swap",
  "liquidation",
  "bridge",
]);
const legacyTypes = new Set<InferInput<typeof ActivityTypes>>(["card", "received", "repay", "sent"]);

const fromToken = alias(indexer.tokens, "from_token");
const toToken = alias(indexer.tokens, "to_token");

export default function route({
  auth,
  database,
  views,
}: {
  auth: Auth;
  database: NodePgDatabase<typeof schema>;
  views: NodePgDatabase<typeof schema>;
}) {
  return new Hono().get(
    "/",
    auth,
    describeRoute({
      summary: "Get activity",
      description: `
Get the activity of the authenticated user, newest first: card purchases, payments, deposits, repays, withdraws, loans, rollovers, swaps, liquidations and bridges. A payment borrowed at a fixed rate carries its installments in the \`borrow\` of its operation, like a card purchase.

\`include\` limits the activity to the given types. Without it, the response holds card purchases, deposits, repays and withdraws only. A row without a usd price leaves \`usdAmount\` out, unless the request has no \`maturity\` and includes no type beyond card purchases, payments, deposits, repays and withdraws: then the row is left out, so app versions that predate the other types get a usd amount on every row. With \`maturity\`, card purchases, payments and repays are limited to that maturity, so only payments borrowed with an installment in it are left, and the response is a pdf statement when the request accepts \`application/pdf\`, with the card purchases and the payments borrowed in installments. When the request accepts \`text/csv\`, the response is the card purchases as csv, without declined ones. Send the IANA time zone of the device in the \`time-zone\` header to date statements and csv rows in it: statement purchases, payments and the period by day, the statement due date with its time and zone, and csv rows by second. Without it, or with a time zone the server doesn't know, they are in UTC.

\`limit\` pages the activity, at most that many items per page. \`before\` takes the \`<timestamp>,<id>\` of the last item of a page and returns the older items that follow it. \`after\` takes the first item's and returns the newer items that precede it. Pages are newest first either way. Without \`limit\`, the response holds the whole activity.

A withdraw that funded an offramp carries it in \`offramp\`, as recorded when the withdraw ran and updated by the provider's outcome. A manteca offramp also carries the \`id\` of the attempt that started it, the key \`to\` it was sent to, its \`recipient\`, the holder's \`name\` and masked \`legalId\` as manteca resolved them when it started, and, once paid, the \`transfer\` id the banking network gave it, such as the end-to-end id of a pix.
      `,
      tags: ["Activity"],
      security: [{ credentialAuth: [] }],
      responses: {
        200: {
          description: "Activity",
          content: {
            "application/json": { schema: resolver(Activity) },
            "application/pdf": { schema: { type: "string", format: "binary" } },
            "text/csv": { schema: { type: "string" } },
          },
        },
        400: {
          description: "Bad request",
          content: {
            "application/json": {
              schema: resolver(
                object({
                  code: picklist(["bad request", "invalid maturity"]),
                }),
              ),
            },
          },
        },
        500: {
          description: "Credential not found",
          content: {
            "application/json": {
              schema: resolver(object({ code: literal("no credential") })),
            },
          },
        },
      },
    }),
    vValidator(
      "query",
      optional(
        pipe(
          object({
            include: optional(union([ActivityTypes, array(ActivityTypes)])),
            maturity: optional(pipe(string(), digits(), transform(Number))),
            limit: optional(pipe(string(), regex(/^(?:[1-9]\d{0,2}|1000)$/))),
            before: optional(Cursor),
            after: optional(Cursor),
          }),
          check(({ before, after }) => !before || !after, "bad cursor"),
        ),
        {},
      ),
      validatorHook(),
    ),
    vValidator(
      "header",
      optional(
        object({
          "time-zone": fallback(
            optional(
              pipe(
                string(),
                check((zone) => {
                  try {
                    return new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone.length > 0;
                  } catch {
                    return false;
                  }
                }),
              ),
            ),
            () => undefined,
          ),
        }),
        {},
      ),
      validatorHook(),
    ),
    async (c) => {
      const { include, maturity, before, after, ...page } = c.req.valid("query");
      const limit = page.limit === undefined ? undefined : Number(page.limit);
      const timeZone = c.req.valid("header")["time-zone"];
      if (maturity !== undefined && maturity > 864e10) return c.json({ code: "invalid maturity" }, 400);
      const accept = accepts(c, {
        header: "Accept",
        supports:
          maturity === undefined
            ? ["application/json", "text/csv"]
            : ["application/json", "application/pdf", "text/csv"],
        default: "application/json",
      });
      const pdf = accept === "application/pdf";
      const legacy =
        accept === "application/json" &&
        maturity === undefined &&
        [include ?? []].flat().every((type) => type === "pay" || legacyTypes.has(type));

      function ignore(type: InferInput<typeof ActivityTypes>) {
        if (accept === "text/csv" && type !== "card") return true;
        if (!include) return !legacyTypes.has(type) && !(pdf && type === "pay");
        return Array.isArray(include) ? !include.includes(type) : include !== type;
      }

      const { credentialId } = c.req.valid("cookie");
      const credential = await database.query.credentials.findFirst({
        where: eq(credentials.id, credentialId),
        columns: { account: true },
        with: {
          cards: {
            columns: { id: true, lastFour: true, tenant: true },
            where: inArray(cards.tenant, served()),
            with: { transactions: { columns: { hashes: true, payload: true } } },
            limit: ignore("card") || maturity !== undefined ? 0 : undefined,
          },
          transactions: {
            columns: { id: true, hashes: true, payload: true },
            where: or(
              sql`${transactions.payload}->>'type' = 'pay'`,
              and(sql`${transactions.payload}->>'type' = 'offramp'`, sql`cardinality(${transactions.hashes}) > 0`),
            ),
            limit: ignore("pay") && ignore("sent") ? 0 : undefined,
          },
        },
      });
      if (!credential) return c.json({ code: "no credential" }, 500);
      const account = parse(Address, credential.account);
      setUser({ id: account });

      const owner = account.toLowerCase() as Hex;
      const offramps = new Map(
        credential.transactions.flatMap(({ id, hashes, payload }) => {
          if (hashes.length === 0 || !is(OfframpRecord, payload)) return [];
          const offramp = safeParse(OfframpActivity, payload);
          if (offramp.success) return hashes.map((hash) => [hash, offramp.output] as const);
          captureException(new Error("bad offramp transaction"), {
            level: "error",
            contexts: { offramp: { id, ...flatten(offramp.issues) } },
          });
          return [];
        }),
      );
      const cardChains = credential.cards.flatMap(({ tenant, transactions: txs }) =>
        txs.flatMap(({ payload }) => {
          const parsed = safeParse(Attempts, payload);
          return parsed.success ? parsed.output.bodies.map(({ chainId = programChain(tenant) }) => chainId) : [];
        }),
      );
      const deployed = views.selectDistinct({ chainId: indexer.markets.chainId }).from(indexer.markets);
      const [networks, installed] = await Promise.all([
        views
          .select({
            chainId: indexer.markets.chainId,
            address: indexer.markets.address,
            symbol: indexer.markets.symbol,
            decimals: indexer.markets.decimals,
          })
          .from(indexer.markets)
          .then((rows) =>
            rows.reduce(
              (map, { chainId, address, ...m }) => map.set(chainId, new Map(map.get(chainId)).set(address, m)),
              new Map<number, ReadonlyMap<Hex, { decimals: number; symbol: string }>>(),
            ),
          ),
        !ignore("repay") ||
        !ignore("sent") ||
        !ignore("pay") ||
        !ignore("received") ||
        !ignore("rollover") ||
        !ignore("loan")
          ? Promise.all([
              views
                .select({ chainId: indexer.accounts.chainId, plugin: indexer.accounts.owner })
                .from(indexer.accounts)
                .where(and(inArray(indexer.accounts.chainId, deployed), eq(indexer.accounts.address, owner))),
              views
                .select({ chainId: indexer.plugins.chainId, plugin: indexer.plugins.address })
                .from(indexer.plugins)
                .innerJoin(
                  indexer.exaPlugins,
                  and(
                    eq(indexer.exaPlugins.chainId, indexer.plugins.chainId),
                    eq(indexer.exaPlugins.address, indexer.plugins.address),
                  ),
                )
                .where(and(inArray(indexer.plugins.chainId, deployed), eq(indexer.plugins.account, owner))),
            ]).then(([owners, plugins]) =>
              [...owners, ...plugins].reduce(
                (map, { chainId, plugin }) => (plugin ? map.set(chainId, new Set(map.get(chainId)).add(plugin)) : map),
                new Map<number, ReadonlySet<Hex>>(),
              ),
            )
          : undefined,
      ]);
      const markets = new Map(networks.get(chain.id));
      const plugins = installed ? new Set(installed.get(chain.id)) : forbid(new Set<Hex>());

      const market = (address: Hex, usdPrice: bigint | null, chainId = chain.id) => {
        const found = networks.get(chainId)?.get(address.toLowerCase() as Hex);
        if (!found) throw new Error("market not found");
        return { ...found, usdPrice };
      };

      let start = before ?? after;
      function rank(a: { id: string; timestamp: string }, b: { id: string; timestamp: string }) {
        return after ? order(b, a) : order(a, b);
      }
      const boundaries: { id: string; timestamp: string }[] = [];
      function beyond(view: Paged) {
        if (!start) return;
        const seconds = BigInt(Math.floor(Date.parse(start.timestamp) / 1000));
        const position = /^(\d+):(\d+):\d+:(\d+)$/.exec(start.id);
        if (position) {
          const [, chainId, block, logIndex] = position;
          const row = sql`(${view.timestamp}, ${view.chainId}, ${view.block}, ${view.logIndex})`;
          const cursor = sql`(${seconds}, ${chainId}, ${block}, ${logIndex})`;
          return after ? sql`${row} > ${cursor}` : sql`${row} < ${cursor}`;
        }
        const older = (() => {
          const leading = Number(/^\d+/.exec(start.id)?.[0]);
          if (!start.timestamp.endsWith(".000Z") || !(leading <= 0x7f_ff_ff_ff)) return lte(view.timestamp, seconds);
          const tie = collator.compare(`${leading}:`, start.id) < 0 ? sql` or ${view.chainId} = ${leading}` : sql``;
          return sql`(${view.timestamp} < ${seconds} or (${view.timestamp} = ${seconds} and (${view.chainId} < ${leading}${tie})))`;
        })();
        return after ? not(older) : older;
      }
      function paged<T extends PgSelect>(query: T, view: Paged) {
        return limit === undefined
          ? query
          : query
              .orderBy(
                ...[view.timestamp, view.chainId, view.block, view.logIndex].map((column) =>
                  after ? asc(column) : desc(column),
                ),
              )
              .limit(limit);
      }
      function bound<R>(rows: R[], last: Position | undefined) {
        if (limit !== undefined && rows.length === limit && last) {
          const { chainId, block, transactionIndex, logIndex, timestamp } = last;
          boundaries.push({
            id: `${chainId}:${block}:${transactionIndex}:${logIndex}`,
            timestamp: new Date(Number(timestamp) * 1000).toISOString(),
          });
        }
        return rows;
      }

      const repayHash = views
        .select({
          chainId: indexer.repays.chainId,
          account: indexer.repays.account,
          hash: indexer.repays.hash,
          market: indexer.repays.market,
          caller: indexer.repays.caller,
        })
        .from(indexer.repays)
        .as("repay_hash");

      const nextBorrow = views
        .select({
          chainId: indexer.borrows.chainId,
          account: indexer.borrows.account,
          hash: indexer.borrows.hash,
          market: indexer.borrows.market,
          caller: indexer.borrows.caller,
          logIndex: indexer.borrows.logIndex,
        })
        .from(indexer.borrows)
        .as("next_borrow");
      const borrowed =
        ignore("card") && ignore("pay")
          ? Promise.resolve([])
          : views
              .select({ latest: indexer.checkpoints.latest })
              .from(indexer.checkpoints)
              .where(eq(indexer.checkpoints.chainId, chain.id))
              .then(async ([checkpoint]) => {
                if (!checkpoint) throw new Error("indexer not ready");
                const block = BigInt(checkpoint.latest.slice(26, 42));
                const [rows, recent] = await Promise.all([
                  views
                    .select()
                    .from(indexer.borrows)
                    .where(
                      and(
                        eq(indexer.borrows.chainId, chain.id),
                        eq(indexer.borrows.account, owner),
                        eq(indexer.borrows.market, marketUSDCAddress.toLowerCase() as Hex),
                        lte(indexer.borrows.block, block),
                      ),
                    )
                    .orderBy(indexer.borrows.block, indexer.borrows.logIndex),
                  publicClient
                    .request({ method: "eth_blockNumber" })
                    .then(hexToBigInt)
                    .then(async (head) =>
                      head <= block
                        ? []
                        : publicClient.getContractEvents({
                            address: marketUSDCAddress,
                            abi: marketAbi,
                            eventName: "BorrowAtMaturity",
                            args: { borrower: account },
                            fromBlock: block + 1n,
                            toBlock: head,
                            strict: true,
                          }),
                    )
                    .then((logs) =>
                      Promise.all(
                        Map.groupBy(logs, ({ blockNumber }) => blockNumber)
                          .entries()
                          .map(([blockNumber, events]) =>
                            publicClient.getBlock({ blockNumber }).then(({ timestamp }) =>
                              events.map(({ transactionHash: hash, transactionIndex, logIndex, args }) => ({
                                block: blockNumber,
                                timestamp,
                                hash,
                                transactionIndex,
                                logIndex,
                                ...args,
                                usdPrice: null,
                              })),
                            ),
                          ),
                      ),
                    ),
                ]);
                return [...rows, ...recent.flat()];
              });
      function roller(chainId: number) {
        return chainId === chain.id
          ? eq(indexer.repays.caller, debtManagerAddress.toLowerCase() as Hex)
          : and(
              notInArray(indexer.repays.caller, [...(installed?.get(chainId) ?? []), owner]),
              exists(
                views
                  .select({ logIndex: nextBorrow.logIndex })
                  .from(nextBorrow)
                  .where(
                    and(
                      eq(nextBorrow.chainId, indexer.repays.chainId),
                      eq(nextBorrow.account, indexer.repays.account),
                      eq(nextBorrow.hash, indexer.repays.hash),
                      eq(nextBorrow.market, indexer.repays.market),
                      eq(nextBorrow.caller, indexer.repays.caller),
                      gt(nextBorrow.logIndex, indexer.repays.logIndex),
                    ),
                  ),
              ),
            );
      }
      async function load(first: boolean) {
        const rolloverPromise = ignore("rollover")
          ? Promise.resolve(forbid([]))
          : paged(
              views
                .select({
                  repay: getViewSelectedFields(indexer.repays),
                  borrow: {
                    maturity: indexer.borrows.maturity,
                    assets: indexer.borrows.assets,
                    fee: indexer.borrows.fee,
                  },
                })
                .from(indexer.repays)
                .innerJoin(
                  indexer.borrows,
                  and(
                    eq(indexer.borrows.chainId, indexer.repays.chainId),
                    eq(indexer.borrows.hash, indexer.repays.hash),
                    eq(
                      indexer.borrows.logIndex,
                      views
                        .select({ logIndex: min(nextBorrow.logIndex) })
                        .from(nextBorrow)
                        .where(
                          and(
                            eq(nextBorrow.chainId, indexer.repays.chainId),
                            eq(nextBorrow.account, indexer.repays.account),
                            eq(nextBorrow.hash, indexer.repays.hash),
                            eq(nextBorrow.market, indexer.repays.market),
                            eq(nextBorrow.caller, indexer.repays.caller),
                            gt(nextBorrow.logIndex, indexer.repays.logIndex),
                          ),
                        ),
                    ),
                  ),
                )
                .where(
                  and(
                    eq(indexer.repays.account, owner),
                    or(
                      sql`false`,
                      ...[...networks].map(([chainId, assets]) =>
                        and(
                          eq(indexer.repays.chainId, chainId),
                          roller(chainId),
                          inArray(indexer.repays.market, [...assets.keys()]),
                        ),
                      ),
                    ),
                    maturity === undefined ? undefined : eq(indexer.repays.maturity, BigInt(maturity)),
                    beyond(indexer.repays),
                  ),
                )
                .$dynamic(),
              indexer.repays,
            ).then((rows) => bound(rows, rows.at(-1)?.repay));

        const swapPromise = ignore("swap")
          ? Promise.resolve(forbid([]))
          : paged(
              views
                .select({
                  swap: getViewSelectedFields(indexer.swaps),
                  from: { symbol: fromToken.symbol, decimals: fromToken.decimals },
                  to: { symbol: toToken.symbol, decimals: toToken.decimals },
                })
                .from(indexer.swaps)
                .innerJoin(
                  fromToken,
                  and(eq(fromToken.chainId, indexer.swaps.chainId), eq(fromToken.address, indexer.swaps.fromAsset)),
                )
                .innerJoin(
                  toToken,
                  and(eq(toToken.chainId, indexer.swaps.chainId), eq(toToken.address, indexer.swaps.toAsset)),
                )
                .where(
                  and(
                    inArray(indexer.swaps.chainId, [...networks.keys()]),
                    eq(indexer.swaps.account, owner),
                    beyond(indexer.swaps),
                  ),
                )
                .$dynamic(),
              indexer.swaps,
            ).then((rows) => bound(rows, rows.at(-1)?.swap));

        return Promise.all([
          ignore("received")
            ? []
            : paged(
                views
                  .select()
                  .from(indexer.deposits)
                  .where(
                    and(
                      eq(indexer.deposits.account, owner),
                      eq(indexer.deposits.caller, owner),
                      or(
                        sql`false`,
                        ...[...networks].flatMap(([chainId, assets]) =>
                          legacy && chainId !== chain.id
                            ? []
                            : and(
                                eq(indexer.deposits.chainId, chainId),
                                inArray(indexer.deposits.market, [...assets.keys()]),
                                notExists(
                                  views
                                    .select({ hash: repayHash.hash })
                                    .from(repayHash)
                                    .where(
                                      and(
                                        eq(repayHash.chainId, indexer.deposits.chainId),
                                        eq(repayHash.account, indexer.deposits.account),
                                        eq(repayHash.hash, indexer.deposits.hash),
                                        inArray(
                                          repayHash.caller,
                                          chainId === chain.id
                                            ? [...plugins, debtManagerAddress.toLowerCase() as Hex]
                                            : [...(installed?.get(chainId) ?? [])],
                                        ),
                                        inArray(repayHash.market, [...assets.keys()]),
                                      ),
                                    ),
                                ),
                              ),
                        ),
                      ),
                      beyond(indexer.deposits),
                    ),
                  )
                  .$dynamic(),
                indexer.deposits,
              )
                .then((rows) => bound(rows, rows.at(-1)))
                .then((rows) =>
                  rows
                    .filter(({ usdPrice }) => !legacy || usdPrice !== null)
                    .map((row) =>
                      parse(DepositActivity, { ...row, market: market(row.market, row.usdPrice, row.chainId) }),
                    ),
                ),
          ignore("repay")
            ? []
            : Promise.all([
                paged(
                  views
                    .select()
                    .from(indexer.repays)
                    .where(
                      and(
                        eq(indexer.repays.account, owner),
                        or(
                          sql`false`,
                          ...[...networks].flatMap(([chainId, assets]) =>
                            legacy && chainId !== chain.id
                              ? []
                              : and(
                                  eq(indexer.repays.chainId, chainId),
                                  or(
                                    inArray(indexer.repays.caller, [...(installed?.get(chainId) ?? [])]),
                                    roller(chainId),
                                  ),
                                  inArray(indexer.repays.market, [...assets.keys()]),
                                ),
                          ),
                        ),
                        maturity === undefined ? undefined : eq(indexer.repays.maturity, BigInt(maturity)),
                        beyond(indexer.repays),
                      ),
                    )
                    .$dynamic(),
                  indexer.repays,
                ).then((rows) => bound(rows, rows.at(-1))),
                pdf || ignore("rollover") ? [] : rolloverPromise,
              ]).then(([rows, rolled]) =>
                rows
                  .filter((row) => !rolled.some(({ repay }) => repay.id === row.id))
                  .filter(({ usdPrice }) => !legacy || usdPrice !== null)
                  .map((row) =>
                    parse(RepayActivity, { ...row, market: market(row.market, row.usdPrice, row.chainId) }),
                  ),
              ),
          ignore("sent")
            ? []
            : Promise.all([
                paged(
                  views
                    .select()
                    .from(indexer.withdraws)
                    .where(
                      and(
                        eq(indexer.withdraws.account, owner),
                        eq(indexer.withdraws.caller, owner),
                        or(
                          sql`false`,
                          ...[...networks].flatMap(([chainId, assets]) => {
                            if (legacy && chainId !== chain.id) return [];
                            const trusted = [...(installed?.get(chainId) ?? [])];
                            return and(
                              eq(indexer.withdraws.chainId, chainId),
                              inArray(indexer.withdraws.market, [...assets.keys()]),
                              or(
                                notInArray(indexer.withdraws.receiver, [...collectors(chainId), ...trusted, owner]),
                                and(
                                  inArray(indexer.withdraws.receiver, trusted),
                                  inArray(indexer.withdraws.market, weth(assets)),
                                ),
                              ),
                              notExists(
                                views
                                  .select({ address: indexer.collectors.address })
                                  .from(indexer.collectors)
                                  .where(
                                    and(
                                      eq(indexer.collectors.chainId, chainId),
                                      eq(indexer.collectors.address, indexer.withdraws.receiver),
                                      inArray(indexer.collectors.plugin, trusted),
                                      sql`(${indexer.collectors.block}, ${indexer.collectors.logIndex}) < (${indexer.withdraws.block}, ${indexer.withdraws.logIndex})`,
                                      sql`not exists (select 1 from ${indexer.collectors} next where next.chain_id = ${indexer.collectors.chainId} and next.plugin = ${indexer.collectors.plugin} and (next.block, next.log_index) > (${indexer.collectors.block}, ${indexer.collectors.logIndex}) and (next.block, next.log_index) < (${indexer.withdraws.block}, ${indexer.withdraws.logIndex}))`,
                                    ),
                                  ),
                              ),
                            );
                          }),
                        ),
                        beyond(indexer.withdraws),
                      ),
                    )
                    .$dynamic(),
                  indexer.withdraws,
                ).then((rows) => bound(rows, rows.at(-1))),
                views
                  .select()
                  .from(indexer.proposals)
                  .where(
                    and(
                      eq(indexer.proposals.account, owner),
                      inArray(indexer.proposals.proposalType, [ProposalType.Withdraw, ProposalType.Redeem]),
                      or(
                        sql`false`,
                        ...[...networks].map(([chainId, assets]) =>
                          and(eq(indexer.proposals.chainId, chainId), inArray(indexer.proposals.market, weth(assets))),
                        ),
                      ),
                    ),
                  ),
                views
                  .select()
                  .from(indexer.legacyProposals)
                  .where(
                    and(
                      eq(indexer.legacyProposals.account, owner),
                      or(
                        sql`false`,
                        ...[...networks].map(([chainId, assets]) =>
                          and(
                            eq(indexer.legacyProposals.chainId, chainId),
                            inArray(indexer.legacyProposals.market, weth(assets)),
                          ),
                        ),
                      ),
                    ),
                  )
                  .orderBy(indexer.legacyProposals.block, indexer.legacyProposals.logIndex),
              ]).then(([withdraw, proposed, legacyProposals]) => {
                const internal = new Set(
                  [...networks.keys()].flatMap((chainId) =>
                    [...collectors(chainId), ...(installed?.get(chainId) ?? []), owner].map(
                      (address) => `${chainId}:${address}`,
                    ),
                  ),
                );
                return withdraw
                  .map((row) => {
                    if (!internal.has(`${row.chainId}:${row.receiver}`)) return row;
                    if (row.proposalManager === row.receiver) {
                      const proposal = legacyProposals.findLast(
                        ({ chainId, plugin, block, logIndex }) =>
                          chainId === row.chainId &&
                          plugin === row.receiver &&
                          (block < row.block || (block === row.block && logIndex < row.logIndex)),
                      );
                      return { ...row, receiver: proposal?.receiver ?? row.receiver };
                    }
                    const proposal = proposed.find(
                      ({ chainId, proposalManager, nonce }) =>
                        chainId === row.chainId && proposalManager === row.proposalManager && nonce === row.nonce,
                    );
                    if (!proposal) return;
                    return { ...row, receiver: decodeWithdraw(proposal.data) };
                  })
                  .filter((row) => !!row)
                  .filter(({ usdPrice }) => !legacy || usdPrice !== null)
                  .map((row) => {
                    const offramp =
                      row.market === chains.get(row.chainId)?.marketUSDC.toLowerCase()
                        ? offramps.get(row.hash)
                        : undefined;
                    return {
                      ...parse(WithdrawActivity, { ...row, market: market(row.market, row.usdPrice, row.chainId) }),
                      ...(offramp && {
                        offramp: {
                          provider: offramp.provider,
                          status: offramp.status,
                          currency: offramp.currency,
                          amount: offramp.amount,
                          quote: offramp.quote,
                          destination: offramp.destination,
                          to: offramp.to,
                          id: offramp.attempt,
                          ...(offramp.raw?.destination?.recipientName &&
                            offramp.raw.destination.recipientLegalId && {
                              recipient: {
                                name: offramp.raw.destination.recipientName,
                                legalId: offramp.raw.destination.recipientLegalId,
                              },
                            }),
                          transfer: offramp.raw?.withdraw?.nationalId,
                        },
                      }),
                    };
                  });
              }),
          ignore("card") || !first
            ? undefined
            : Promise.all([
                borrowed,
                (maturity === undefined
                  ? Promise.resolve(cardChains)
                  : database
                      .selectDistinct({
                        tenant: cards.tenant,
                        chainId: sql<
                          null | number
                        >`jsonb_path_query(${transactions.payload}, '$.bodies[*]')->'chainId'`,
                      })
                      .from(transactions)
                      .innerJoin(cards, eq(cards.id, transactions.cardId))
                      .where(and(eq(cards.credentialId, credentialId), inArray(cards.tenant, served())))
                      .then((rows) => rows.map(({ tenant, chainId }) => chainId ?? programChain(tenant)))
                ).then(async (spent) => {
                  const charged = new Set(spent.filter((id) => id !== chain.id && clients.has(id)));
                  if (charged.size === 0) return [];
                  const [checkpoints, usdc] = await Promise.all([
                    views
                      .select({ chainId: indexer.checkpoints.chainId, latest: indexer.checkpoints.latest })
                      .from(indexer.checkpoints),
                    views
                      .select({ chainId: indexer.markets.chainId, address: indexer.markets.address })
                      .from(indexer.markets)
                      .where(eq(indexer.markets.symbol, "USDC")),
                  ]);
                  const blocks = new Map(
                    checkpoints
                      .filter(({ chainId }) => charged.has(chainId))
                      .map(({ chainId, latest }) => [chainId, BigInt(latest.slice(26, 42))]),
                  );
                  if ([...charged].some((chainId) => !blocks.has(chainId))) throw new Error("indexer not ready");
                  const [rows, recent] = await Promise.all([
                    views
                      .select({
                        hash: indexer.borrows.hash,
                        timestamp: indexer.borrows.timestamp,
                        maturity: indexer.borrows.maturity,
                        assets: indexer.borrows.assets,
                        fee: indexer.borrows.fee,
                      })
                      .from(indexer.borrows)
                      .innerJoin(
                        indexer.markets,
                        and(
                          eq(indexer.markets.chainId, indexer.borrows.chainId),
                          eq(indexer.markets.address, indexer.borrows.market),
                        ),
                      )
                      .where(
                        and(
                          eq(indexer.borrows.account, owner),
                          eq(indexer.markets.symbol, "USDC"),
                          or(
                            ...[...blocks].map(([chainId, block]) =>
                              and(eq(indexer.borrows.chainId, chainId), lte(indexer.borrows.block, block)),
                            ),
                          ),
                        ),
                      )
                      .orderBy(indexer.borrows.chainId, indexer.borrows.block, indexer.borrows.logIndex),
                    Promise.all(
                      [...blocks].flatMap(([chainId, block]) => {
                        const client = clients.get(chainId);
                        const address = usdc.filter((row) => row.chainId === chainId).map((row) => row.address);
                        if (!client || address.length === 0) return [];
                        return [
                          client
                            .request({ method: "eth_blockNumber" })
                            .then(hexToBigInt)
                            .then(async (head) =>
                              head <= block
                                ? []
                                : client.getContractEvents({
                                    address,
                                    abi: marketAbi,
                                    eventName: "BorrowAtMaturity",
                                    args: { borrower: account },
                                    fromBlock: block + 1n,
                                    toBlock: head,
                                    strict: true,
                                  }),
                            )
                            .then((logs) =>
                              Promise.all(
                                Map.groupBy(logs, ({ blockNumber }) => blockNumber)
                                  .entries()
                                  .map(([blockNumber, events]) =>
                                    client
                                      .getBlock({ blockNumber })
                                      .then(({ timestamp }) =>
                                        events.map(({ transactionHash: hash, args }) => ({ hash, timestamp, ...args })),
                                      ),
                                  ),
                              ),
                            )
                            .then((found) => found.flat()),
                        ];
                      }),
                    ),
                  ]);
                  return [...rows, ...recent.flat()];
                }),
              ]).then(([home, remote]) =>
                [...home, ...remote].reduce((map, { hash, timestamp, maturity: m, assets, fee }) => {
                  const data = map.get(hash);
                  if (!data) return map.set(hash, { timestamp, events: [{ maturity: m, assets, fee }] });
                  data.events.push({ maturity: m, assets, fee });
                  return map;
                }, new Map<Hash, { events: { assets: bigint; fee: bigint; maturity: bigint }[]; timestamp: bigint }>()),
              ),
          ignore("loan")
            ? []
            : paged(
                views
                  .select()
                  .from(indexer.borrows)
                  .where(
                    and(
                      eq(indexer.borrows.account, owner),
                      eq(indexer.borrows.caller, owner),
                      or(
                        sql`false`,
                        ...[...networks].map(([chainId, assets]) =>
                          and(
                            eq(indexer.borrows.chainId, chainId),
                            inArray(indexer.borrows.market, [...assets.keys()]),
                            notInArray(indexer.borrows.receiver, collectors(chainId)),
                            notExists(
                              views
                                .select({ address: indexer.collectors.address })
                                .from(indexer.collectors)
                                .where(
                                  and(
                                    eq(indexer.collectors.chainId, chainId),
                                    eq(indexer.collectors.address, indexer.borrows.receiver),
                                    inArray(indexer.collectors.plugin, [...(installed?.get(chainId) ?? [])]),
                                    sql`(${indexer.collectors.block}, ${indexer.collectors.logIndex}) < (${indexer.borrows.block}, ${indexer.borrows.logIndex})`,
                                    sql`not exists (select 1 from ${indexer.collectors} next where next.chain_id = ${indexer.collectors.chainId} and next.plugin = ${indexer.collectors.plugin} and (next.block, next.log_index) > (${indexer.collectors.block}, ${indexer.collectors.logIndex}) and (next.block, next.log_index) < (${indexer.borrows.block}, ${indexer.borrows.logIndex}))`,
                                  ),
                                ),
                            ),
                          ),
                        ),
                      ),
                      beyond(indexer.borrows),
                    ),
                  )
                  .$dynamic(),
                indexer.borrows,
              ).then((rows) =>
                bound(rows, rows.at(-1)).map((row) =>
                  parse(LoanActivity, { ...row, market: market(row.market, row.usdPrice, row.chainId) }),
                ),
              ),
          ignore("rollover")
            ? []
            : rolloverPromise.then((rows) =>
                rows.map(({ repay, borrow }) =>
                  parse(RolloverActivity, {
                    ...repay,
                    market: market(repay.market, repay.usdPrice, repay.chainId),
                    borrow,
                  }),
                ),
              ),
          ignore("swap")
            ? []
            : swapPromise.then((rows) => rows.map(({ swap, from, to }) => parse(SwapActivity, { ...swap, from, to }))),
          ignore("liquidation")
            ? []
            : paged(
                views
                  .select()
                  .from(indexer.liquidations)
                  .where(
                    and(
                      eq(indexer.liquidations.account, owner),
                      or(
                        sql`false`,
                        ...[...networks].map(([chainId, assets]) =>
                          and(
                            eq(indexer.liquidations.chainId, chainId),
                            inArray(indexer.liquidations.market, [...assets.keys()]),
                            inArray(indexer.liquidations.seizeMarket, [...assets.keys()]),
                          ),
                        ),
                      ),
                      beyond(indexer.liquidations),
                    ),
                  )
                  .$dynamic(),
                indexer.liquidations,
              )
                .then((rows) => bound(rows, rows.at(-1)))
                .then((rows) =>
                  rows.map((row) =>
                    parse(LiquidationActivity, {
                      ...row,
                      market: market(row.market, row.usdPrice, row.chainId),
                      seizeMarket: market(row.seizeMarket, row.seizeUsdPrice, row.chainId),
                    }),
                  ),
                ),
          ignore("bridge")
            ? []
            : paged(
                views
                  .select({
                    bridge: getViewSelectedFields(indexer.bridges),
                    token: { symbol: indexer.tokens.symbol, decimals: indexer.tokens.decimals },
                  })
                  .from(indexer.bridges)
                  .innerJoin(
                    indexer.tokens,
                    and(
                      eq(indexer.tokens.chainId, indexer.bridges.chainId),
                      eq(indexer.tokens.address, indexer.bridges.asset),
                    ),
                  )
                  .where(
                    and(
                      or(
                        and(inArray(indexer.bridges.chainId, [...networks.keys()]), eq(indexer.bridges.account, owner)),
                        and(
                          inArray(indexer.bridges.destinationChainId, [...networks.keys()].map(BigInt)),
                          eq(indexer.bridges.receiver, owner),
                        ),
                      ),
                      beyond(indexer.bridges),
                    ),
                  )
                  .$dynamic(),
                indexer.bridges,
              )
                .then((rows) => bound(rows, rows.at(-1)?.bridge))
                .then((rows) =>
                  rows.map(({ bridge, token }) => parse(BridgeActivity, { ...bridge, assets: bridge.amount, token })),
                ),
        ]);
      }
      const [
        [deposits, repays, withdraws, borrows, loans, rollovers, swapped, liquidated, bridged],
        userOperations,
        lent,
      ] = await Promise.all([
        load(true),
        ignore("pay")
          ? []
          : publicClient
              .getContractEvents({
                abi: entryPoint06Abi,
                eventName: "UserOperationEvent",
                address: entryPoint06Address,
                args: { sender: account },
                toBlock: "latest",
                fromBlock: 0n,
                strict: true,
              })
              .catch((error: unknown) => {
                captureException(error, { level: "error" });
                return [];
              }),
        ignore("pay") ? [] : borrowed,
      ]);
      const usdc = markets.get(marketUSDCAddress.toLowerCase() as Hex)?.symbol;
      const stored = new Set(credential.transactions.map(({ id }) => id));
      const batched = new Set(
        Map.groupBy(userOperations, ({ transactionHash }) => transactionHash)
          .entries()
          .filter(([, operations]) => operations.length > 1)
          .map(([hash]) => hash),
      );
      const unrecorded = new Set<string>();
      const pays = [
        ...credential.transactions
          .flatMap(({ id, hashes, payload }) => {
            if (is(OfframpRecord, payload)) return [];
            const pay = safeParse(PayActivity, payload);
            if (pay.success) return [{ id, hashes, ...pay.output }];
            captureException(new Error("bad pay transaction"), {
              level: "error",
              contexts: { pay: { id, ...flatten(pay.issues) } },
            });
            return [];
          })
          .filter(({ ids }) => ids.length === 0 || ids.some((sent) => sent.startsWith(`${chain.id}:`))),
        ...userOperations.flatMap(({ args: { nonce, userOpHash }, transactionHash }) => {
          if (batched.has(transactionHash) || stored.has(userOpHash) || decodeNonceKey(nonce) === undefined) return [];
          unrecorded.add(userOpHash);
          return [
            {
              ...parse(PayActivity, { type: "pay", bodies: [] }),
              status: "COMPLETED" as const,
              id: userOpHash,
              hashes: [transactionHash as string],
            },
          ];
        }),
      ];
      function funding(
        pay: (typeof pays)[number],
        { id, transactionHash, currency }: Pick<WithdrawActivity, "currency" | "id" | "transactionHash">,
      ) {
        if (!pay.hashes.includes(transactionHash)) return false;
        return unrecorded.has(pay.id) ? currency === usdc : pay.ids.includes(id);
      }
      function paid<T extends LoanActivity | WithdrawActivity>(sent: T[]) {
        if (ignore("pay")) return sent;
        return sent.filter((send) => !pays.some((pay) => funding(pay, send)));
      }
      const credits = lent.flatMap((row) => {
        if (!pays.some(({ hashes }) => hashes.includes(row.hash))) return [];
        const activity = { ...row, market: market(marketUSDCAddress, row.usdPrice) };
        return [{ ...activity, activity: transformActivity(activity) }];
      });
      const funds = await (ignore("pay") || pays.length === 0
        ? new Map<string, WithdrawActivity>()
        : views
            .select()
            .from(indexer.withdraws)
            .where(
              and(
                eq(indexer.withdraws.chainId, chain.id),
                eq(indexer.withdraws.account, owner),
                inArray(indexer.withdraws.market, [...markets.keys()]),
                inArray(
                  indexer.withdraws.hash,
                  pays.flatMap(({ hashes }) => hashes as Hex[]),
                ),
              ),
            )
            .orderBy(indexer.withdraws.block, indexer.withdraws.logIndex)
            .then(
              (rows) =>
                new Map(
                  rows
                    .map((row) => parse(WithdrawActivity, { ...row, market: market(row.market, row.usdPrice) }))
                    .map((send) => [send.id, send]),
                ),
            ));
      const payments = ignore("pay")
        ? []
        : pays
            .map((entry) => {
              const { id, hashes, ids, createdAt, amount, ...pay } = entry;
              const trimmed = maturity !== undefined && !pdf;
              const sends = (
                unrecorded.has(id)
                  ? funds
                      .values()
                      .filter((send) => funding(entry, send))
                      .toArray()
                  : ids.flatMap((sent) => {
                      const send = funds.get(sent);
                      return send && funding(entry, send) ? [send] : [];
                    })
              ).map(({ receiver: _, type: __, ...operation }) => ({ ...operation, mode: 0 }));
              const credit = credits.filter(({ activity }) => funding(entry, activity));
              if (maturity !== undefined && !credit.some((loan) => Number(loan.maturity) === maturity)) return;
              const owed = credit.filter((loan) => !trimmed || Number(loan.maturity) === maturity);
              const operations = [
                ...(trimmed ? [] : sends),
                ...credit.slice(0, 1).map((head) => {
                  const loan = transformActivity(
                    { ...head, assets: owed.reduce((sum, { assets }) => sum + assets, 0n) },
                    displayPrice(head.market),
                  );
                  if (credit.length === 1) return { ...loan, mode: 1, borrow: transformBorrow(head, head.timestamp) };
                  const plan = schedule(credit, head.timestamp);
                  const due = plan.installments.filter((installment) => installment.maturity === maturity);
                  return {
                    ...loan,
                    mode: credit.length,
                    borrow: trimmed
                      ? {
                          fee: due.reduce((sum, { fee }) => sum + fee, 0),
                          rate: due.reduce((sum, { rate }) => sum + rate, 0) / due.length,
                          installments: due,
                        }
                      : plan,
                  };
                }),
              ];
              const [hash] = hashes;
              const timestamp = operations[0]?.timestamp ?? createdAt;
              if (!hash || (unrecorded.has(id) && operations.length === 0)) return;
              if (timestamp === undefined) {
                captureException(new Error("pay without timestamp"), { level: "error", contexts: { pay: { id } } });
                return;
              }
              const usdAmount = operations.reduce<number | undefined>(
                (sum, { usdAmount: value }) => (sum === undefined || value === undefined ? undefined : sum + value),
                0,
              );
              if (legacy && usdAmount === undefined) return;
              return {
                ...pay,
                amount:
                  trimmed && amount !== undefined
                    ? (amount * owed.reduce((sum, { assets }) => sum + Number(assets) / 1e6, 0)) /
                      (credit.reduce((sum, { assets }) => sum + Number(assets) / 1e6, 0) +
                        sends.reduce((sum, send) => sum + send.amount, 0))
                    : amount,
                type: "pay" as const,
                id,
                timestamp,
                transactionHash: hash,
                usdAmount,
                operations,
              };
            })
            .filter(<T>(value: T | undefined): value is T => value !== undefined);
      const purchases =
        !ignore("card") && borrows && maturity !== undefined
          ? await (() => {
              const hashes = borrows
                .entries()
                .filter(([_, { events }]) => events.some(({ maturity: m }) => Number(m) === maturity))
                .map(([hash]) => hash)
                .toArray();
              if (hashes.length === 0) return [];
              return database.query.cards.findMany({
                where: and(eq(cards.credentialId, credentialId), inArray(cards.tenant, served())),
                columns: { id: true, lastFour: true, tenant: true },
                with: {
                  transactions: {
                    columns: { hashes: true, payload: true },
                    where: arrayOverlaps(transactions.hashes, hashes),
                  },
                },
              });
            })()
          : credential.cards;

      const receipts = new Semaphore(8);
      let failed = false;
      const landed = new Set(
        maturity === undefined
          ? await Promise.all(
              [
                ...new Map(
                  purchases.flatMap(({ tenant, transactions: txs }) =>
                    txs.flatMap(({ hashes, payload }) => retried(hashes, payload, programChain(tenant))),
                  ),
                ),
              ]
                .filter(([hash]) => hash !== zeroHash && !borrows?.has(hash))
                .map(([hash, client]) =>
                  receipts.runExclusive(() =>
                    failed
                      ? undefined
                      : client.getTransactionReceipt({ hash }).then(
                          ({ status }) => (status === "success" ? hash : undefined),
                          (error: unknown) => {
                            if (error instanceof TransactionReceiptNotFoundError) return;
                            failed = true;
                            throw error;
                          },
                        ),
                  ),
                ),
            )
          : [],
      );

      const purchased = purchases
        .flatMap(({ id: cardId, lastFour, tenant, transactions: txs }) =>
          txs.map(({ hashes, payload }) => {
            const panda = safeParse(PandaActivity, {
              ...(payload as object),
              home: programChain(tenant),
              hashes,
              mined: hashes.map((h) => !!borrows?.has(h as Hash) || landed.has(h as Hash)),
              borrows: hashes.map((h) => {
                const b = borrows?.get(h as Hash);
                if (!b) return null;
                const filtered =
                  maturity === undefined ? b.events : b.events.filter(({ maturity: m }) => Number(m) === maturity);
                if (filtered.length === 0) return null;
                return {
                  events: maturity !== undefined && b.events.length > 1 ? b.events : filtered,
                  timestamp: b.timestamp,
                };
              }),
            });
            if (panda.success) {
              if (maturity === undefined || pdf) return { ...panda.output, cardId, lastFour };
              const operations: typeof panda.output.operations = [];
              for (const operation of panda.output.operations) {
                if (!("borrow" in operation)) continue;
                const { borrow } = operation;
                if (!("installments" in borrow)) {
                  const event = borrows?.get(operation.transactionHash)?.events[0];
                  if (event && Number(event.maturity) === maturity) operations.push(operation);
                  continue;
                }
                const raw = borrows?.get(operation.transactionHash)?.events;
                if (!raw) continue;
                const sorted = raw.toSorted((a, b) => Number(a.maturity) - Number(b.maturity));
                const installments = sorted.flatMap((event, n) => {
                  const installment = borrow.installments[n];
                  if (Number(event.maturity) !== maturity || !installment) return [];
                  return [installment];
                });
                if (installments.length === 0) continue;
                const usdAmount = raw.reduce(
                  (sum, { assets, maturity: m }) => (Number(m) === maturity ? sum + Number(assets) / 1e6 : sum),
                  0,
                );
                const exchangeRate = operation.usdAmount === 0 ? 1 : operation.amount / operation.usdAmount;
                operations.push({
                  ...operation,
                  amount: usdAmount * exchangeRate,
                  borrow: {
                    ...operation.borrow,
                    fee: installments.reduce((sum, { fee }) => sum + fee, 0),
                    rate: installments.reduce((sum, { rate }) => sum + rate, 0) / installments.length,
                    installments,
                  },
                  usdAmount,
                });
              }
              const [first] = operations;
              if (!first) return;
              return {
                ...panda.output,
                currency: first.currency,
                amount: operations.reduce((sum, { amount }) => sum + amount, 0),
                cardId,
                lastFour,
                operations,
                usdAmount: operations.reduce((sum, { usdAmount }) => sum + usdAmount, 0),
              };
            }

            if (hashes.length !== 1) throw new Error("cryptomate transactions need to have only one hash");
            const hash = hashes[0];
            const borrow = borrows?.get(hash as Hash);
            const filtered =
              maturity === undefined || !borrow
                ? borrow?.events
                : borrow.events.filter(({ maturity: m }) => Number(m) === maturity);
            if (maturity !== undefined && borrow && filtered?.length === 0) return;
            const events = !borrow || maturity === undefined || borrow.events.length <= 1 ? filtered : borrow.events;
            const cryptomate = safeParse(
              { 0: DebitActivity, 1: CreditActivity }[events?.length ?? 0] ?? InstallmentsActivity,
              {
                ...(payload as object),
                hash,
                events,
                blockTimestamp: borrow?.timestamp,
              },
            );
            if (cryptomate.success) {
              if (maturity === undefined || pdf) return { ...cryptomate.output, cardId, lastFour };
              if (!borrow) return;
              if (borrow.events.length <= 1) return { ...cryptomate.output, cardId, lastFour };
              if (!("borrow" in cryptomate.output) || !("installments" in cryptomate.output.borrow))
                return { ...cryptomate.output, cardId, lastFour };
              const { borrow: outputBorrow } = cryptomate.output;
              const sortedEvents = borrow.events.toSorted((a, b) => Number(a.maturity) - Number(b.maturity));
              const installments = sortedEvents.flatMap((event, n) => {
                const installment = outputBorrow.installments[n];
                if (Number(event.maturity) !== maturity || !installment) return [];
                return [installment];
              });
              if (installments.length === 0) return;
              const usdAmount = borrow.events.reduce(
                (sum, { assets, maturity: m }) => (Number(m) === maturity ? sum + Number(assets) / 1e6 : sum),
                0,
              );
              const exchangeRate =
                cryptomate.output.usdAmount === 0 ? 1 : cryptomate.output.amount / cryptomate.output.usdAmount;
              return {
                ...cryptomate.output,
                amount: usdAmount * exchangeRate,
                borrow: {
                  ...outputBorrow,
                  fee: installments.reduce((sum, { fee }) => sum + fee, 0),
                  rate: installments.reduce((sum, { rate }) => sum + rate, 0) / installments.length,
                  installments,
                },
                cardId,
                lastFour,
                usdAmount,
              };
            }
            captureException(new Error("bad transaction"), {
              level: "error",
              contexts: {
                cryptomate: { success: cryptomate.success, ...flatten(cryptomate.issues) },
                panda: { success: panda.success, ...flatten(panda.issues) },
              },
            });
          }),
        )
        .filter(<T>(value: T | undefined): value is T => value !== undefined);
      const response: (
        | (typeof bridged)[number]
        | (typeof deposits)[number]
        | (typeof liquidated)[number]
        | (typeof payments)[number]
        | (typeof purchased)[number]
        | (typeof repays)[number]
        | (typeof rollovers)[number]
        | (typeof swapped)[number]
        | (typeof withdraws)[number]
        | LoanActivity
      )[] = [];
      for (
        let batch = [deposits, repays, paid(withdraws), paid(loans), rollovers, swapped, liquidated, bridged].flat();
        ;
      ) {
        const boundary = boundaries.toSorted(rank)[0];
        response.push(
          ...[...purchased, ...payments, ...batch]
            .filter((item) => (!start || rank(start, item) < 0) && (!boundary || rank(item, boundary) <= 0))
            .toSorted(rank),
        );
        if (limit === undefined || response.length >= limit || !boundary) break;
        start = boundary;
        boundaries.length = 0;
        batch = await load(false).then(([d, r, w, , l, o, s, q, b]) => [d, r, paid(w), paid(l), o, s, q, b].flat());
      }
      response.splice(limit ?? Infinity);
      if (after) response.reverse();

      if (maturity !== undefined && pdf) {
        const listed = response.flatMap((item) => {
          if (item.type !== "panda" && item.type !== "pay" && (item.type !== "card" || !("borrow" in item))) {
            return [];
          }
          const installments = (item.type === "card" ? [item] : item.operations)
            .reduce((accumulator, operation) => {
              const borrow = "borrow" in operation ? operation.borrow : undefined;
              if (!borrow) return accumulator;
              for (const { amount, current, total } of "installments" in borrow
                ? borrow.installments.flatMap((installment) =>
                    installment.maturity === maturity ? [{ ...installment, total: borrow.installments.length }] : [],
                  )
                : [{ amount: borrow.amount, current: 1, total: 1 }]) {
                const status = accumulator.get(`${current}/${total}`) ?? { current, total, amount: 0 };
                status.amount += amount;
                accumulator.set(`${current}/${total}`, status);
              }
              return accumulator;
            }, new Map<string, { amount: number; current: number; total: number }>())
            .values()
            .toArray();
          return [
            {
              cardId: item.type === "pay" ? undefined : item.cardId,
              id: item.id,
              timestamp: item.timestamp,
              description:
                item.type === "pay"
                  ? (item.merchant?.name ?? "Account purchase")
                  : `${item.merchant.name}${item.merchant.city ? `, ${item.merchant.city}` : ""}`,
              installments,
            },
          ];
        });
        const purchasesByCard = Map.groupBy(listed, ({ cardId }) => cardId);
        const statement = {
          account: `${account.slice(0, 6)}...${account.slice(-6)}`,
          maturity,
          cards: purchases
            .filter(({ id }) => purchasesByCard.has(id))
            .toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
            .map(({ id, lastFour }) => ({
              id,
              lastFour,
              purchases: (purchasesByCard.get(id) ?? []).map(({ cardId: _, ...rest }) => rest),
            })),
          pays: listed.filter(({ cardId }) => cardId === undefined).map(({ cardId: _, ...rest }) => rest),
          payments: response
            .filter((item) => item.type === "repay")
            .filter((repay) => repay.currency === markets.get(marketUSDCAddress.toLowerCase() as Hex)?.symbol)
            .map(({ id, timestamp, amount, positionAmount }) => ({
              id,
              timestamp,
              amount,
              positionAmount,
            })),
          timeZone,
        };
        return c.body(new Uint8Array(await renderToBuffer(Statement(statement))), 200, {
          "content-type": "application/pdf",
        });
      }
      if (accept === "text/csv") {
        const date = new Intl.DateTimeFormat("sv-SE", {
          timeZone: timeZone ?? "UTC",
          dateStyle: "short",
          timeStyle: "medium",
        });
        return c.body(
          `\uFEFF${[
            [
              `date (${timeZone ?? "UTC"})`,
              "card",
              "merchant",
              "city",
              "country",
              "amount",
              "currency",
              "usd amount",
              "status",
            ],
            ...response
              .filter((item) => item.type === "card" || item.type === "panda")
              .filter((item) => !("status" in item) || item.status !== "declined")
              .map((item) => [
                date.format(new Date(item.timestamp)),
                text(item.lastFour),
                text(item.merchant.name.trim()),
                text(item.merchant.city?.trim()),
                text(item.merchant.country?.trim()),
                item.amount.toFixed(2),
                text(item.currency),
                item.usdAmount.toFixed(2),
                ("status" in item ? item.status : undefined) ?? "settled",
              ]),
          ]
            .map((row) =>
              row.map((cell) => (/[\n\r",]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell)).join(","),
            )
            .join("\r\n")}`,
          200,
          { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="activity.csv"' },
        );
      }
      return c.json(response satisfies InferOutput<typeof Activity>, 200);
    },
  );
}

const OfframpRecord = object({ type: literal("offramp") });

const OfframpActivity = object({
  type: literal("offramp"),
  provider: picklist(["bridge", "manteca"]),
  status: picklist(syntheticStatuses),
  currency: string(),
  amount: optional(pipe(number(), finite(), minValue(0))),
  quote: optional(pipe(number(), finite(), gtValue(0))),
  destination: optional(string()),
  to: optional(string()),
  attempt: optional(string()),
  raw: optional(
    object({
      destination: optional(looseObject({ recipientName: optional(string()), recipientLegalId: optional(string()) })),
      withdraw: optional(looseObject({ nationalId: optional(string()) })),
    }),
  ),
});

const Borrow = object({ maturity: bigint(), assets: bigint(), fee: bigint() });

const Merchant = object({
  name: string(),
  city: nullish(string()),
  country: nullish(string()),
  state: nullish(string()),
  icon: optional(string()),
  mcc: optional(string()),
});

const Markup = object({ low: number(), high: number() });

const Installment = object({ amount: number(), maturity: number(), fee: number(), rate: number() });

const Credit = union([
  Installment,
  object({ fee: number(), rate: number(), installments: array(object({ ...Installment.entries, current: number() })) }),
]);

const CardOperation = object({
  type: literal("card"),
  provider: picklist(["cryptomate", "panda"]),
  action: optional(picklist(["completed", "created", "requested", "updated"])),
  id: string(),
  transactionHash: string(),
  timestamp: string(),
  currency: nullish(string()),
  exchangeRate: optional(number()),
  amount: number(),
  usdAmount: number(),
  merchant: Merchant,
  markup: optional(Markup),
  status: optional(literal("declined")),
  reason: optional(string()),
  mode: number(),
  chainId: optional(number()),
  borrow: optional(Credit),
});

const Onchain = {
  id: string(),
  currency: string(),
  amount: number(),
  usdAmount: optional(number()),
  transactionHash: string(),
  timestamp: string(),
  chainId: optional(number()),
};

const Activity = array(
  variant("type", [
    object({ ...CardOperation.entries, cardId: string(), lastFour: string() }),
    object({
      type: literal("panda"),
      id: string(),
      currency: string(),
      amount: number(),
      usdAmount: number(),
      merchant: Merchant,
      markup: optional(Markup),
      operations: array(CardOperation),
      timestamp: string(),
      status: picklist(["declined", "pending", "settled"]),
      reason: optional(string()),
      cardId: string(),
      lastFour: string(),
    }),
    object({
      type: literal("pay"),
      id: string(),
      timestamp: string(),
      transactionHash: string(),
      usdAmount: optional(number()),
      operations: array(
        object({ ...Onchain, timestamp: optional(string()), mode: number(), borrow: optional(Credit) }),
      ),
      merchant: optional(object({ name: string() })),
      amount: optional(number()),
      currency: optional(string()),
      rate: optional(number()),
      status: optional(picklist(syntheticStatuses)),
      refund: optional(picklist(withdrawStatuses)),
    }),
    object({ ...Onchain, type: literal("received") }),
    object({ ...Onchain, type: literal("repay"), positionAmount: number() }),
    object({
      ...Onchain,
      type: literal("sent"),
      receiver: Address,
      offramp: optional(
        object({
          provider: picklist(["bridge", "manteca"]),
          status: picklist(syntheticStatuses),
          currency: string(),
          amount: optional(number()),
          quote: optional(number()),
          destination: optional(string()),
          to: optional(string()),
          id: optional(string()),
          recipient: optional(object({ name: string(), legalId: string() })),
          transfer: optional(string()),
        }),
      ),
    }),
    object({ ...Onchain, type: literal("loan"), fee: number(), maturity: number(), rate: number(), receiver: Address }),
    object({
      ...Onchain,
      type: literal("rollover"),
      positionAmount: number(),
      maturity: number(),
      borrow: object({ amount: number(), fee: number(), maturity: number(), rate: number() }),
    }),
    object({ ...Onchain, type: literal("swap"), from: object({ currency: string(), amount: number() }) }),
    object({
      ...Onchain,
      type: literal("liquidation"),
      seize: object({ currency: string(), amount: number(), usdAmount: optional(number()) }),
    }),
    object({
      ...Onchain,
      type: literal("bridge"),
      bridge: string(),
      sender: optional(Address),
      receiver: Address,
      nonEVMReceiver: optional(string()),
      sourceChainId: number(),
      destinationChainId: number(),
    }),
  ]),
);

const Attempts = object({
  bodies: array(
    looseObject({
      chainId: optional(number()),
      collected: optional(string()),
      id: optional(string()),
      signed: optional(number()),
      whole: optional(string()),
    }),
  ),
});

function retried(hashes: string[], payload: unknown, home: number) {
  const parsed = safeParse(Attempts, payload);
  if (!parsed.success) return [];
  const { bodies } = parsed.output;
  const keys = bodies.map((body) => attempt(body, bodies));
  return hashes.flatMap((hash, index) => {
    const key = keys[index];
    const client = clients.get(bodies[index]?.chainId ?? home);
    return key !== undefined && client && keys.indexOf(key) !== keys.lastIndexOf(key)
      ? [[hash as Hash, client] as const]
      : [];
  });
}

type Attempt = { chainId?: number; collected?: string; id?: string; signed?: number; whole?: string };

function attempt(body: Attempt | undefined, bodies: readonly Attempt[]) {
  if (body?.id === undefined) return;
  const value = body.collected ?? body.whole;
  if (value === undefined) return body.id;
  const key = `${body.chainId}:${value}:${body.signed}`;
  if (body.collected !== undefined) return key;
  return bodies.some(
    (other) =>
      (other.collected !== undefined || other.id !== body.id) &&
      `${other.chainId}:${other.collected ?? other.whole}:${other.signed}` === key,
  )
    ? key
    : body.id;
}

export const PandaActivity = pipe(
  object({
    bodies: array(
      looseObject({
        action: picklist(["completed", "created", "requested", "updated"]),
        body: looseObject({
          spend: looseObject({ declinedReason: nullish(string()) }),
        }),
        chainId: optional(number()),
        collected: optional(string()),
        id: optional(string()),
        reason: optional(string()),
        replaced: optional(array(string())),
        signed: optional(number()),
        status: optional(string()),
        whole: optional(string()),
      }),
    ),
    borrows: array(nullable(object({ timestamp: optional(bigint()), events: array(Borrow) }))),
    home: optional(number(), chain.id),
    hashes: array(Hash),
    mined: optional(array(boolean()), []),
    type: literal("panda"),
  }),
  transform(({ bodies, borrows, home, hashes, mined, type }) => {
    const requestedBody = bodies.findLast((body) => body.action === "requested" && body.status === "declined");
    const requestedReason = requestedBody?.body.spend.declinedReason ?? requestedBody?.reason;
    const landed = (index: number) => !!borrows[index] || mined[index] === true;
    const attempts = Map.groupBy(
      hashes.keys().filter((index) => attempt(bodies[index], bodies) !== undefined),
      (index) => attempt(bodies[index], bodies),
    );
    const kept = new Set(
      attempts.values().flatMap((indexes) => {
        const settled = indexes.filter((index) => landed(index));
        const picked = settled.length > 0 ? settled : indexes.slice(0, 1);
        return picked.filter((index, n) => picked.findIndex((other) => hashes[other] === hashes[index]) === n);
      }),
    );
    const parsed = hashes
      .map((hash, index) => {
        const borrow = borrows[index];
        const body = bodies[index];
        const declinedReason =
          declineKey(body?.body.spend.declinedReason) === "webhook declined"
            ? (requestedReason ?? body?.body.spend.declinedReason)
            : body?.body.spend.declinedReason;
        const validation = safeParse(
          { 0: DebitActivity, 1: CreditActivity }[borrow?.events.length ?? 0] ?? InstallmentsActivity,
          {
            ...body,
            ...(body?.chainId === undefined && home !== chain.id && { chainId: home }),
            ...(body?.status === "declined" && {
              reason:
                declineMessage(declinedReason) ??
                body.reason ??
                (declinedReason === "" ? "transaction declined" : declinedReason) ??
                "transaction declined",
            }),
            forceCapture: body?.action === "completed" && !bodies.some((b) => b.action === "created"),
            type,
            hash,
            events: borrow?.events,
            blockTimestamp: borrow?.timestamp,
          },
        );
        if (validation.success) return { index, operation: validation.output };
        throw new Error("bad panda activity");
      })
      .filter(
        (entry): entry is { index: number; operation: Extract<(typeof entry)["operation"], { provider: "panda" }> } =>
          entry.operation.provider === "panda",
      );
    const entries = parsed.filter(({ index }) => attempt(bodies[index], bodies) === undefined || kept.has(index));
    const operations = entries.map(({ operation }) => operation);

    const declined = (function () {
      const operation = operations.findLast((b) => b.action === "created" && b.status === "declined");
      if (operation) {
        if (operation.reason === "webhook declined") {
          const requested = operations.findLast((b) => b.action === "requested");
          return requested
            ? { ...operation, reason: requested.reason }
            : { ...operation, reason: "transaction declined" };
        }
        return operation;
      }
      return operations.findLast((b) => b.action === "requested");
    })();

    const flow = operations.reduce<{
      completed: (typeof operations)[number] | undefined;
      created: (typeof operations)[number] | undefined;
      updates: (typeof operations)[number][];
    }>(
      (f, operation) => {
        switch (operation.action) {
          case "updated":
            f.updates.push(operation);
            break;

          case "created":
          case "completed":
            f[operation.action] = operation;
            break;

          case "requested":
            return f;
          default:
            throw new Error("bad action");
        }
        return f;
      },
      { created: undefined, updates: [], completed: undefined },
    );
    const completed = flow.completed ?? parsed.findLast(({ operation }) => operation.action === "completed")?.operation;

    const details = flow.created ?? completed;
    if (!details) throw new Error("invalid flow");

    const {
      id,
      timestamp,
      merchant: { city, country, mcc, name, state },
    } = details;
    const replaced = new Set<string>();
    for (const body of bodies) {
      for (const key of body.replaced ?? []) replaced.add(key);
      replaced.delete(`${body.chainId}:${body.collected ?? body.whole}:${body.signed}`);
    }
    const live = (index: number) =>
      !replaced.has(
        `${bodies[index]?.chainId}:${bodies[index]?.collected ?? bodies[index]?.whole}:${bodies[index]?.signed}`,
      );
    const usdAmount = entries
      .filter(
        ({ index, operation }, n) =>
          operation.action !== "requested" &&
          live(index) &&
          (attempt(bodies[index], bodies) === undefined ||
            entries.findIndex((other) => attempt(bodies[other.index], bodies) === attempt(bodies[index], bodies)) ===
              n),
      )
      .reduce((sum, { operation }) => sum + operation.usdAmount, 0);
    const latest = completed ?? flow.updates.at(-1) ?? details;
    return {
      id,
      currency: latest.currency,
      amount: usdAmount * latest.exchangeRate,
      merchant: {
        name: name.trim(),
        city: city?.trim(),
        country: country?.trim(),
        state: state.trim(),
        icon: completed?.merchant.icon ?? flow.updates.at(-1)?.merchant.icon,
        mcc,
      },
      markup: latest.currency === details.currency ? details.markup : latest.markup,
      operations: entries
        .filter(({ index, operation }) => operation.transactionHash !== zeroHash && live(index))
        .map(({ operation }) => operation),
      timestamp,
      type,
      usdAmount,
      status: declined ? ("declined" as const) : completed ? ("settled" as const) : ("pending" as const),
      ...(declined && { reason: declined.reason ?? "transaction declined" }),
    };
  }),
);

const PandaBase = {
  type: literal("panda"),
  createdAt: pipe(string(), isoTimestamp()),
  body: object({
    id: string(),
    spend: object({
      amount: number(),
      authorizationMethod: nullish(string()),
      authorizedAmount: nullish(number()),
      currency: literal("usd"),
      localAmount: number(),
      localCurrency: string(),
      merchantCity: nullish(string()),
      merchantCountry: nullish(string()),
      merchantName: string(),
      merchantCategoryCode: optional(string()),
      authorizationUpdateAmount: optional(number()),
      enrichedMerchantIcon: optional(string()),
    }),
  }),
  forceCapture: boolean(),
  hash: Hash,
  chainId: optional(number()),
  collected: optional(pipe(string(), digits())),
  whole: optional(pipe(string(), digits())),
};

const CardActivity = pipe(
  variant("type", [
    pipe(
      variant("action", [
        object({ ...PandaBase, action: picklist(["completed", "updated"]) }),
        object({
          ...PandaBase,
          action: literal("created"),
          status: optional(literal("declined")),
          reason: optional(string()),
        }),
        object({ ...PandaBase, action: literal("requested"), status: literal("declined"), reason: string() }),
      ]),
    ),
    object({
      type: literal("cryptomate"),
      operation_id: string(),
      data: object({
        created_at: pipe(string(), isoTimestamp()),
        bill_amount: number(),
        merchant_data: object({
          name: string(),
          country: nullish(string()),
          state: nullish(string()),
          city: nullish(string()),
        }),
        transaction_amount: number(),
        transaction_currency_code: nullish(string()),
      }),
      hash: Hash,
    }),
  ]),
  transform((activity) =>
    activity.type === "panda" ? activity : { ...activity, createdAt: activity.data.created_at },
  ),
);

function schedule(events: InferOutput<typeof Borrow>[], timestamp: bigint) {
  const sorted = events.toSorted((a, b) => Number(a.maturity) - Number(b.maturity));
  return {
    fee: Number(sorted.reduce((sum, { fee }) => sum + fee, 0n)) / 1e6,
    rate:
      Number(
        effectiveRate(
          sorted.reduce((sum, { assets }) => sum + assets, 0n),
          Number(sorted[0]!.maturity), // eslint-disable-line @typescript-eslint/no-non-null-assertion
          sorted.map(({ assets, fee }) => assets + fee),
          sorted.map(({ maturity, assets, fee }) => fixedRate(maturity, assets, fee, timestamp)),
          Number(timestamp),
        ),
      ) / 1e18,
    installments: sorted.map((borrow, n) => ({ ...transformBorrow(borrow, timestamp), current: n + 1 })),
  };
}

function transformBorrow(borrow: InferOutput<typeof Borrow>, timestamp: bigint) {
  return {
    amount: Number(borrow.assets + borrow.fee) / 1e6,
    maturity: Number(borrow.maturity),
    fee: Number(borrow.fee) / 1e6,
    rate: Number(fixedRate(borrow.maturity, borrow.assets, borrow.fee, timestamp)) / 1e18,
  };
}

function transformCard(activity: InferOutput<typeof CardActivity>) {
  if (activity.type === "panda") {
    const usdAmount =
      (function () {
        const collected = activity.collected ?? activity.whole;
        if (collected !== undefined) return Number(collected) / 1e4;
        if (activity.action === "completed") {
          if (activity.forceCapture) return activity.body.spend.amount;
          return activity.body.spend.amount - (activity.body.spend.authorizedAmount ?? 0);
        }
        return activity.body.spend.authorizationUpdateAmount ?? activity.body.spend.amount;
      })() / 100;
    const exchangeRate =
      activity.body.spend.amount === 0 ? 1 : activity.body.spend.localAmount / activity.body.spend.amount;
    return {
      type: "card" as const,
      provider: "panda" as const,
      action: activity.action,
      id: activity.body.id,
      transactionHash: activity.hash,
      ...(activity.chainId !== undefined && { chainId: activity.chainId }),
      timestamp: instant(activity.createdAt),
      currency:
        activity.body.spend.amount < 0 && activity.body.spend.localAmount === activity.body.spend.amount
          ? "USD"
          : activity.body.spend.localCurrency.toUpperCase(),
      exchangeRate,
      amount: usdAmount * exchangeRate,
      usdAmount,
      merchant: {
        name: activity.body.spend.merchantName,
        city: activity.body.spend.merchantCity,
        country: activity.body.spend.merchantCountry,
        state: "",
        icon: activity.body.spend.enrichedMerchantIcon,
        mcc: activity.body.spend.merchantCategoryCode,
      },
      markup: markup(activity.body.spend),
      ...((activity.action === "requested" || activity.action === "created") && {
        status: activity.status,
        reason: activity.reason,
      }),
    };
  }
  return {
    type: "card" as const,
    provider: "cryptomate" as const,
    id: activity.operation_id,
    transactionHash: activity.hash,
    timestamp: instant(activity.data.created_at),
    currency: activity.data.transaction_currency_code,
    amount: activity.data.transaction_amount,
    usdAmount: activity.data.bill_amount,
    merchant: {
      name: activity.data.merchant_data.name,
      city: activity.data.merchant_data.city,
      country: activity.data.merchant_data.country,
      state: activity.data.merchant_data.state,
    },
  };
}

export const DebitActivity = pipe(
  intersect([CardActivity, object({ events: undefined_(), blockTimestamp: undefined_() })]),
  transform((activity) => ({ ...transformCard(activity), mode: 0 as const })),
);

export const CreditActivity = pipe(
  intersect([CardActivity, object({ events: pipe(array(Borrow), length(1)), blockTimestamp: optional(bigint()) })]),
  transform((activity) => ({
    ...transformCard(activity),
    mode: 1 as const,
    borrow: transformBorrow(
      activity.events[0]!, // eslint-disable-line @typescript-eslint/no-non-null-assertion
      activity.blockTimestamp ?? BigInt(Math.floor(new Date(activity.createdAt).getTime() / 1000)),
    ),
  })),
);

export const InstallmentsActivity = pipe(
  intersect([CardActivity, object({ events: pipe(array(Borrow), minLength(2)), blockTimestamp: optional(bigint()) })]),
  transform((activity) => {
    const { createdAt, events, blockTimestamp } = activity;
    const timestamp = blockTimestamp ?? BigInt(Math.floor(new Date(createdAt).getTime() / 1000));
    return { ...transformCard(activity), mode: events.length, borrow: schedule(events, timestamp) };
  }),
);

export const OnchainActivity = object({
  chainId: optional(number()),
  assets: bigint(),
  market: object({ decimals: number(), symbol: string(), usdPrice: nullable(bigint()) }),
  block: bigint(),
  timestamp: bigint(),
  hash: Hash,
  transactionIndex: number(),
  logIndex: number(),
});

function transformActivity(
  {
    chainId = chain.id,
    assets: value,
    market: { decimals, symbol, usdPrice: price },
    block,
    timestamp,
    hash,
    transactionIndex,
    logIndex,
  }: InferOutput<typeof OnchainActivity>,
  usdPrice = price,
) {
  const baseUnit = 10 ** decimals;
  return {
    id: `${chainId}:${block}:${transactionIndex}:${logIndex}`,
    ...(chainId !== chain.id && { chainId }),
    currency: symbol,
    amount: Number(value) / baseUnit,
    usdAmount: usdPrice === null ? undefined : Number((value * usdPrice) / WAD) / baseUnit,
    timestamp: new Date(Number(timestamp) * 1000).toISOString(),
    transactionHash: hash,
  };
}

function displayPrice({ symbol, usdPrice }: InferOutput<typeof OnchainActivity>["market"]) {
  return usdPrice !== null && dollars.has(symbol) ? WAD : usdPrice;
}

export const DepositActivity = pipe(
  OnchainActivity,
  transform((activity) => ({
    ...transformActivity(activity, displayPrice(activity.market)),
    type: "received" as const,
  })),
);

export const RepayActivity = pipe(
  object({ ...OnchainActivity.entries, positionAssets: bigint() }),
  transform((activity) => ({
    ...transformActivity(activity),
    positionAmount: Number(activity.positionAssets) / 10 ** activity.market.decimals,
    type: "repay" as const,
  })),
);

export const WithdrawActivity = pipe(
  object({ ...OnchainActivity.entries, receiver: Address }),
  transform((activity) => ({
    ...transformActivity(activity, displayPrice(activity.market)),
    receiver: activity.receiver,
    type: "sent" as const,
  })),
);

const PayActivity = pipe(
  object({
    type: literal("pay"),
    bodies: array(
      object({
        createdAt: optional(pipe(string(), isoTimestamp())),
        paymentAsset: optional(string()),
        paymentAssetAmount: optional(pipe(string(), decimal())),
        paymentPrice: optional(pipe(string(), decimal())),
        paymentRecipientName: optional(string()),
        refund: optional(picklist(withdrawStatuses)),
        status: optional(picklist(syntheticStatuses)),
        withdraws: optional(array(object({ id: string() }))),
      }),
    ),
  }),
  transform(({ bodies }) => {
    const latest = bodies.reduce<(typeof bodies)[number]>((merged, body) => ({ ...merged, ...body }), {});
    return {
      ids: bodies.flatMap(({ withdraws }) => withdraws?.map(({ id }) => id) ?? []),
      createdAt: bodies[0]?.createdAt,
      merchant: latest.paymentRecipientName ? { name: latest.paymentRecipientName } : undefined,
      amount: latest.paymentAssetAmount === undefined ? undefined : Number(latest.paymentAssetAmount),
      currency: latest.paymentAsset,
      rate: latest.paymentPrice === undefined ? undefined : Number(latest.paymentPrice),
      status: latest.status,
      refund: latest.refund,
    };
  }),
);

export const LoanActivity = pipe(
  object({ ...OnchainActivity.entries, maturity: bigint(), fee: bigint(), receiver: Address }),
  transform((activity) => ({
    ...transformActivity(activity),
    fee: Number(activity.fee) / 10 ** activity.market.decimals,
    maturity: Number(activity.maturity),
    rate: Number(fixedRate(activity.maturity, activity.assets, activity.fee, activity.timestamp)) / 1e18,
    receiver: activity.receiver,
    type: "loan" as const,
  })),
);

export const RolloverActivity = pipe(
  object({ ...OnchainActivity.entries, maturity: bigint(), positionAssets: bigint(), borrow: Borrow }),
  transform((activity) => {
    const { decimals } = activity.market;
    return {
      ...transformActivity(activity),
      positionAmount: Number(activity.positionAssets) / 10 ** decimals,
      maturity: Number(activity.maturity),
      borrow: {
        amount: Number(activity.borrow.assets + activity.borrow.fee) / 10 ** decimals,
        fee: Number(activity.borrow.fee) / 10 ** decimals,
        maturity: Number(activity.borrow.maturity),
        rate:
          Number(fixedRate(activity.borrow.maturity, activity.borrow.assets, activity.borrow.fee, activity.timestamp)) /
          1e18,
      },
      type: "rollover" as const,
    };
  }),
);

export const LiquidationActivity = pipe(
  object({ ...OnchainActivity.entries, seizeMarket: OnchainActivity.entries.market, seizedAssets: bigint() }),
  transform(({ seizeMarket, seizedAssets, ...activity }) => {
    const { currency, amount, usdAmount } = transformActivity({
      ...activity,
      assets: seizedAssets,
      market: seizeMarket,
    });
    return { ...transformActivity(activity), seize: { currency, amount, usdAmount }, type: "liquidation" as const };
  }),
);

const Token = object({ symbol: string(), decimals: number() });

export const SwapActivity = pipe(
  object({
    ...omit(OnchainActivity, ["assets", "market"]).entries,
    from: Token,
    to: Token,
    fromAmount: bigint(),
    toAmount: bigint(),
    fromUsdPrice: nullable(bigint()),
    toUsdPrice: nullable(bigint()),
  }),
  transform(({ from, to, fromAmount, toAmount, fromUsdPrice, toUsdPrice, ...activity }) => {
    const usd =
      toUsdPrice === null
        ? fromUsdPrice === null
          ? undefined
          : { assets: fromAmount, usdPrice: fromUsdPrice, decimals: from.decimals }
        : { assets: toAmount, usdPrice: toUsdPrice, decimals: to.decimals };
    return {
      ...transformActivity({ ...activity, assets: toAmount, market: { ...to, usdPrice: toUsdPrice ?? 0n } }),
      usdAmount: usd && Number((usd.assets * usd.usdPrice) / WAD) / 10 ** usd.decimals,
      from: { currency: from.symbol, amount: Number(fromAmount) / 10 ** from.decimals },
      type: "swap" as const,
    };
  }),
);

export const BridgeActivity = pipe(
  object({
    ...omit(OnchainActivity, ["market"]).entries,
    chainId: number(),
    token: Token,
    usdPrice: nullable(bigint()),
    account: optional(nullable(Address)),
    bridge: string(),
    receiver: Address,
    nonEVMReceiver: optional(nullable(Hex)),
    destinationChainId: bigint(),
  }),
  transform(
    ({ chainId, token, usdPrice, account, bridge, receiver, nonEVMReceiver, destinationChainId, ...activity }) => ({
      ...transformActivity({ ...activity, market: { ...token, usdPrice } }),
      id: `${chainId}:${activity.block}:${activity.transactionIndex}:${activity.logIndex}`,
      bridge,
      ...(account && { sender: account }),
      receiver,
      ...(nonEVMReceiver && { nonEVMReceiver: nonEVM(destinationChainId, nonEVMReceiver) }),
      sourceChainId: chainId,
      destinationChainId: Number(destinationChainId),
      type: "bridge" as const,
    }),
  ),
);

function nonEVM(chainId: bigint, receiver: Hex) {
  const bytes = hexToBytes(receiver);
  if (chainId === 1_151_111_081_099_710n && bytes.length === 32) {
    let encoded = "";
    for (let value = hexToBigInt(receiver); value > 0n; value /= 58n)
      encoded = base58.charAt(Number(value % 58n)) + encoded;
    const zeros = bytes.findIndex((byte) => byte !== 0);
    return "1".repeat(zeros === -1 ? bytes.length : zeros) + encoded;
  }
  if (bytes.length > 0 && bytes.every((byte) => byte > 0x20 && byte < 0x7f)) return bytesToString(bytes);
  return receiver;
}

const base58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"; // cspell:ignore ABCDEFGHJKLMNPQRSTUVWXY Zabcdefghijkmnopqrstuvwxyz

function collectors(chainId: number) {
  return [...cryptomateCollectors, ...pandaCollectors(chainId)].map((address) => address.toLowerCase() as Hex);
}

function weth(assets: ReadonlyMap<Hex, { symbol: string }>) {
  return [...assets].flatMap(([address, { symbol }]) => (symbol === "WETH" ? [address] : []));
}

function forbid<T extends object>(value: T) {
  return new Proxy(value, {
    /* v8 ignore start */
    get(target, property) {
      // @ts-expect-error forward the getter
      if (property === "then") return target[property]; // eslint-disable-line @typescript-eslint/no-unsafe-return
      throw new Error("implementation error");
    },
    set() {
      throw new Error("implementation error");
    },
    /* v8 ignore end */
  });
}

function instant(timestamp: string) {
  return new Date(
    timestamp.replace(/ ?([+-]\d\d):?(\d\d)?$/, (_, hours: string, minutes = "00") => `${hours}:${minutes}`),
  ).toISOString();
}

const collator = new Intl.Collator(undefined, { numeric: true });

function order(a: { id: string; timestamp: string }, b: { id: string; timestamp: string }) {
  return b.timestamp.localeCompare(a.timestamp) || collator.compare(b.id, a.id);
}

const Cursor = pipe(
  string(),
  regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z,.+$/),
  transform((value) => {
    const index = value.indexOf(",");
    return { timestamp: value.slice(0, index), id: value.slice(index + 1) };
  }),
  check(({ timestamp }) => new Date(timestamp).toJSON() === timestamp, "invalid cursor"),
  check(({ id }) => {
    const position = /^(\d+):(\d+):(\d+):(\d+)$/.exec(id);
    if (!position) return true;
    const [, chainId, block = "", transactionIndex, logIndex] = position;
    return block.length <= 78 && [chainId, transactionIndex, logIndex].every((value) => Number(value) <= 0x7f_ff_ff_ff);
  }, "invalid cursor"),
);

type Paged = { block: AnyPgColumn; chainId: AnyPgColumn; logIndex: AnyPgColumn; timestamp: AnyPgColumn };
type Position = { block: bigint; chainId: number; logIndex: number; timestamp: bigint; transactionIndex: number };

function text(value?: null | string) {
  if (!value) return "";
  return value.replaceAll(/(^|[\t\n\r",;])(?=[\t\r+=@-])/g, "$1'");
}

export type BridgeActivity = InferOutput<typeof BridgeActivity>;
export type CreditActivity = InferOutput<typeof CreditActivity>;
export type DebitActivity = InferOutput<typeof DebitActivity>;
export type DepositActivity = InferOutput<typeof DepositActivity>;
export type InstallmentsActivity = InferOutput<typeof InstallmentsActivity>;
export type LiquidationActivity = InferOutput<typeof LiquidationActivity>;
export type LoanActivity = InferOutput<typeof LoanActivity>;
export type OnchainActivity = InferOutput<typeof OnchainActivity>;
export type PandaActivity = InferOutput<typeof PandaActivity>;
export type RepayActivity = InferOutput<typeof RepayActivity>;
export type RolloverActivity = InferOutput<typeof RolloverActivity>;
export type SwapActivity = InferOutput<typeof SwapActivity>;
export type WithdrawActivity = InferOutput<typeof WithdrawActivity>;
