import { renderToBuffer } from "@react-pdf/renderer";

import { captureException, setUser } from "@sentry/node";
import { Semaphore } from "async-mutex";
import { and, arrayOverlaps, eq, or, sql } from "drizzle-orm";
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
  optional,
  parse,
  picklist,
  pipe,
  safeParse,
  string,
  transform,
  undefined_,
  union,
  variant,
  type InferInput,
  type InferOutput,
} from "valibot";
import {
  encodeEventTopics,
  getAbiItem,
  hexToBigInt,
  parseAbi,
  slice,
  toFunctionSelector,
  TransactionReceiptNotFoundError,
  zeroHash,
  type Log,
} from "viem";
import { entryPoint06Abi, entryPoint06Address } from "viem/account-abstraction";

import dollars from "@exactly/common/dollars";
import fixedRate from "@exactly/common/fixedRate";
import chain, {
  chains,
  debtManagerAddress,
  exaPluginAbi,
  exaPreviewerAbi,
  exaPreviewerAddress,
  isBase,
  marketAbi,
  marketUSDCAddress,
  marketWETHAddress,
  proposalManagerAbi,
  proposalManagerAddress,
  upgradeableModularAccountAbi,
} from "@exactly/common/generated/chain";
import ProposalType, { decodeWithdraw } from "@exactly/common/ProposalType";
import { Address, Hash, type Hex } from "@exactly/common/validation";
import { effectiveRate, WAD } from "@exactly/lib";

import { cards, credentials, transactions } from "../database/schema";
import { collectors as cryptomateCollectors } from "../utils/cryptomate";
import { declineKey, declineMessage, markup, collectors as pandaCollectors } from "../utils/panda";
import publicClient from "../utils/publicClient";
import { decodeNonceKey, syntheticStatuses, withdrawStatuses } from "../utils/ramps/manteca";
import Statement from "../utils/Statement";
import traceClient, { type CallFrame } from "../utils/traceClient";
import vValidator from "../utils/validator";
import validatorHook from "../utils/validatorHook";

import type * as schema from "../database/schema";
import type { Auth } from "../middleware/auth";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

const ActivityTypes = picklist(["card", "pay", "received", "repay", "sent"]);

const collectors = new Set([...cryptomateCollectors, ...pandaCollectors].map((a) => a.toLowerCase() as Hex));

export default function route({ auth, database }: { auth: Auth; database: NodePgDatabase<typeof schema> }) {
  return new Hono().get(
    "/",
    auth,
    describeRoute({
      summary: "Get activity",
      description: `
Get the card purchases, deposits, repays, withdraws and pays of the authenticated user, newest first. A pay borrowed at a fixed rate carries its installments in the \`borrow\` of its operation, like a card purchase.

\`include\` limits the activity to the given types. With \`maturity\`, card purchases, pays and repays are limited to that maturity, so only pays borrowed with an installment in it are left, and the response is a pdf statement when the request accepts \`application/pdf\`, with the card purchases and the pays borrowed in installments. When the request accepts \`text/csv\`, the response is the card purchases as csv, without declined ones. Send the IANA time zone of the device in the \`time-zone\` header to date statements and csv rows in it: statement purchases, payments and the period by day, the statement due date with its time and zone, and csv rows by second. Without it, or with a time zone the server doesn't know, they are in UTC.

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
        object({
          include: optional(union([ActivityTypes, array(ActivityTypes)])),
          maturity: optional(pipe(string(), digits(), transform(Number))),
        }),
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
      const { include, maturity } = c.req.valid("query");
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
      function ignore(type: InferInput<typeof ActivityTypes>) {
        if (accept === "text/csv" && type !== "card") return true;
        if (include === undefined) return type === "pay" && !pdf;
        return Array.isArray(include) ? !include.includes(type) : include !== type;
      }

      const { credentialId } = c.req.valid("cookie");
      const credential = await database.query.credentials.findFirst({
        where: eq(credentials.id, credentialId),
        columns: { account: true },
        with: {
          cards: {
            columns: { id: true, lastFour: true },
            where: eq(cards.tenant, isBase ? "BASE" : "OP"),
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

      const [markets, plugins] = await Promise.all([
        publicClient
          .readContract({ address: exaPreviewerAddress, functionName: "markets", abi: exaPreviewerAbi })
          .then(
            (p) =>
              new Map<Hex, (typeof p)[number] & { displayPrice: bigint }>(
                p.map((m) => [
                  m.market.toLowerCase() as Hex,
                  { ...m, displayPrice: dollars.has(m.symbol) ? WAD : m.usdPrice },
                ]),
              ),
          ),
        !ignore("repay") || !ignore("sent") || !ignore("pay") || !ignore("received")
          ? publicClient
              .getContractEvents({
                abi: upgradeableModularAccountAbi,
                eventName: "PluginInstalled",
                address: account,
                toBlock: "latest",
                fromBlock: 0n,
                strict: true,
              })
              .then((logs) => new Set(logs.map(({ args }) => args.plugin.toLowerCase() as Hex)))
          : Promise.resolve(forbid(new Set<Hex>())),
      ]);

      const market = (address: Hex) => {
        const found = markets.get(address.toLowerCase() as Hex);
        if (!found) throw new Error("market not found");
        return found;
      };

      const repayPromise =
        !ignore("repay") || !ignore("received")
          ? publicClient.getContractEvents({
              abi: marketAbi,
              eventName: "RepayAtMaturity",
              address: [...markets.keys()],
              args: { caller: [...plugins, debtManagerAddress], borrower: account },
              toBlock: "latest",
              fromBlock: 0n,
              strict: true,
            })
          : Promise.resolve(forbid([]));

      const borrowed =
        ignore("card") && ignore("pay")
          ? Promise.resolve([])
          : publicClient.getContractEvents({
              abi: marketAbi,
              eventName: "BorrowAtMaturity",
              address: marketUSDCAddress,
              args: { borrower: account },
              toBlock: "latest",
              fromBlock: 0n,
              strict: true,
            });
      const [deposits, repays, withdraws, borrows, lent, userOperations] = await Promise.all([
        ignore("received")
          ? []
          : Promise.all([
              publicClient
                .getContractEvents({
                  abi: marketAbi,
                  eventName: "Deposit",
                  address: [...markets.keys()],
                  args: { caller: account, owner: account },
                  toBlock: "latest",
                  fromBlock: 0n,
                  strict: true,
                })
                .then((logs) =>
                  logs.map((log) =>
                    parse(DepositActivity, { ...log, market: market(log.address) } satisfies InferInput<
                      typeof DepositActivity
                    >),
                  ),
                ),
              repayPromise,
            ]).then(([deposit, repay]) =>
              deposit.filter(
                ({ transactionHash }) => !repay.some(({ transactionHash: repayHash }) => repayHash === transactionHash),
              ),
            ),
        ignore("repay")
          ? []
          : repayPromise.then((logs) =>
              logs
                .filter(({ args }) => maturity === undefined || Number(args.maturity) === maturity)
                .map((log) =>
                  parse(RepayActivity, {
                    ...log,
                    market: market(log.address),
                  } satisfies InferInput<typeof RepayActivity>),
                ),
            ),
        ignore("sent") && ignore("pay")
          ? []
          : publicClient.getBlockNumber({ cacheTime: 0 }).then((toBlock) =>
              Promise.all([
                publicClient.getContractEvents({
                  abi: marketAbi,
                  eventName: "Withdraw",
                  address: [...markets.keys()],
                  args: { caller: account, owner: account },
                  toBlock,
                  fromBlock: 0n,
                  strict: true,
                }),
                publicClient.getContractEvents({
                  abi: proposalManagerAbi,
                  eventName: "Proposed",
                  address: proposalManagerAddress,
                  args: { account, market: marketWETHAddress },
                  toBlock,
                  fromBlock: 0n,
                  strict: true,
                }),
                publicClient.getContractEvents({
                  abi: proposalManagerAbi,
                  eventName: "ProposalNonceSet",
                  address: proposalManagerAddress,
                  args: { account, executed: true },
                  toBlock,
                  fromBlock: 0n,
                  strict: true,
                }),
              ]).then(async ([withdraw, proposed, executed]) => {
                const sent = (nonce: bigint | undefined) =>
                  proposed.find(
                    ({ args }) =>
                      args.nonce === nonce &&
                      (args.proposalType === (ProposalType.Withdraw as number) ||
                        args.proposalType === (ProposalType.Redeem as number)),
                  );
                const executions = Map.groupBy(executed, ({ transactionHash }) => transactionHash);
                const withdrawal = [
                  marketWETHAddress.toLowerCase(),
                  ...encodeEventTopics({
                    abi: marketAbi,
                    eventName: "Withdraw",
                    args: { caller: account, owner: account },
                  }).filter((topic) => topic !== null),
                ].join(":");
                function frame(to: null | string, input: Hex, context?: bigint | null) {
                  if (to?.toLowerCase() !== account.toLowerCase()) return context;
                  if (input.startsWith("0x3ccfd60b")) return null;
                  return input.startsWith(
                    toFunctionSelector(getAbiItem({ abi: exaPluginAbi, name: "executeProposal" })),
                  )
                    ? hexToBigInt(slice(input, 4, 36))
                    : context;
                }
                function walk({ to, input, error, logs: events = [], calls = [] }: CallFrame, context?: bigint | null) {
                  if (error) return [];
                  const current = frame(to, input, context);
                  return [
                    ...events
                      .filter(({ address, topics }) => {
                        const [signature, from, , holder] = String(topics).split(",");
                        return `${address.toLowerCase()}:${signature}:${from}:${holder}` === withdrawal;
                      })
                      .map(() => current),
                    ...calls.flatMap((call): (bigint | null | undefined)[] => walk(call, current)),
                  ];
                }
                const resolved = new Map<string, (typeof proposed)[number] | Hex | undefined>();
                let legacy:
                  | Promise<{ address: Hex; args: { receiver?: Hex }; blockNumber: bigint; logIndex: number }[]>
                  | undefined;
                await Promise.all(
                  [
                    ...Map.groupBy(
                      withdraw.filter(({ address }) => address.toLowerCase() === marketWETHAddress.toLowerCase()),
                      ({ transactionHash }) => transactionHash,
                    ),
                  ].map(async ([hash, logs]) => {
                    const pending = logs
                      .filter(({ args }) => plugins.has(args.receiver.toLowerCase() as Hex))
                      .filter((log) => {
                        const nonce = executions.get(hash)?.findLast(({ logIndex }) => logIndex < log.logIndex)
                          ?.args.nonce;
                        const proposal = nonce === undefined ? undefined : sent(nonce - 1n);
                        if (proposal) resolved.set(`${hash}:${log.logIndex}`, proposal);
                        return !proposal;
                      });
                    if (pending.length === 0) return;
                    const scopes = await publicClient
                      .getTransaction({ hash })
                      .then(async ({ to, input }) => {
                        if (
                          to?.toLowerCase() === account.toLowerCase() &&
                          input.startsWith(
                            toFunctionSelector(getAbiItem({ abi: exaPluginAbi, name: "collectCollateral" })),
                          )
                        ) {
                          return logs.map(() => undefined);
                        }
                        const direct = frame(to, input);
                        if (direct !== undefined) return logs.map(() => direct);
                        const result = walk(await traceClient.traceTransaction(hash));
                        if (result.length !== logs.length) throw new Error("withdraw trace mismatch");
                        return result;
                      })
                      .catch((error: unknown) => {
                        captureException(error, { level: "error" });
                      });
                    if (!scopes) return;
                    for (const log of pending) {
                      const scope = scopes[logs.indexOf(log)];
                      resolved.set(
                        `${hash}:${log.logIndex}`,
                        scope === null
                          ? await (legacy ??= publicClient
                              .getContractEvents({
                                abi: parseAbi([
                                  "event Proposed(address indexed account, address indexed market, address indexed receiver, uint256 amount, uint256 unlock)",
                                ]),
                                eventName: "Proposed",
                                address: [...plugins] as Hex[],
                                args: { account, market: marketWETHAddress },
                                fromBlock: 0n,
                                toBlock,
                                strict: true,
                              })
                              .catch((error: unknown) => {
                                captureException(error, { level: "error" });
                                return [];
                              })).then(
                              (proposals) =>
                                proposals.findLast(
                                  ({ address, blockNumber, logIndex }) =>
                                    address.toLowerCase() === log.args.receiver.toLowerCase() &&
                                    (blockNumber << 32n) + BigInt(logIndex) <
                                      (log.blockNumber << 32n) + BigInt(log.logIndex),
                                )?.args.receiver ?? log.args.receiver,
                            )
                          : sent(scope),
                      );
                    }
                  }),
                );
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
                return withdraw
                  .map((log) => {
                    const receiver = log.args.receiver.toLowerCase() as Hex;
                    if (!collectors.has(receiver) && !plugins.has(receiver) && receiver !== account.toLowerCase()) {
                      return log;
                    }
                    if (log.address.toLowerCase() === marketWETHAddress.toLowerCase() && plugins.has(receiver)) {
                      const resolution = resolved.get(`${log.transactionHash}:${log.logIndex}`);
                      if (!resolution) return;
                      return {
                        ...log,
                        args: {
                          ...log.args,
                          receiver: typeof resolution === "string" ? resolution : decodeWithdraw(resolution.args.data),
                        },
                      } satisfies Log<bigint, number, false, undefined, true, typeof marketAbi, "Withdraw">;
                    }
                  })
                  .filter((log) => !!log)
                  .map((log) => {
                    const offramp =
                      log.address.toLowerCase() === marketUSDCAddress.toLowerCase()
                        ? offramps.get(log.transactionHash)
                        : undefined;
                    return {
                      ...parse(WithdrawActivity, { ...log, market: market(log.address) } satisfies InferInput<
                        typeof WithdrawActivity
                      >),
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
            ),
        ignore("card")
          ? undefined
          : borrowed.then((logs) =>
              logs.reduce((map, { args, transactionHash, blockNumber }) => {
                const data = map.get(transactionHash);
                if (!data) return map.set(transactionHash, { blockNumber, events: [args] });
                data.events.push(args);
                return map;
              }, new Map<Hash, { blockNumber: bigint; events: (typeof logs)[number]["args"][] }>()),
            ),
        ignore("pay") ? [] : borrowed,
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
      ]);
      const sends = new Map(withdraws.map((withdraw) => [withdraw.id, withdraw]));
      const loans = new Map(
        lent.map((loan) => [`${chain.id}:${loan.blockNumber}:${loan.transactionIndex}:${loan.logIndex}`, loan]),
      );
      const pays: (Omit<InferOutput<typeof PayActivity>, "withdraws"> & {
        credit: typeof lent;
        funding: (Omit<WithdrawActivity, "blockNumber" | "offramp" | "receiver" | "type"> & { blockNumber?: bigint })[];
        hash: string;
        id: string;
      })[] = [];
      const usdc = market(marketUSDCAddress);
      for (const { id, hashes, payload } of credential.transactions) {
        if (is(OfframpRecord, payload)) continue;
        const pay = safeParse(PayActivity, payload);
        if (!pay.success) {
          captureException(new Error("bad pay transaction"), {
            level: "error",
            contexts: { pay: { id, ...flatten(pay.issues) } },
          });
          continue;
        }
        const { withdraws: recorded, ...details } = pay.output;
        const ids = recorded.map(({ id: sent }) => sent);
        const [hash] = hashes;
        if (ids.length > 0 && ids.every((sent) => !sent.startsWith(`${chain.id}:`))) {
          if (
            hash &&
            maturity === undefined &&
            !ignore("pay") &&
            [...chains.keys()].some((network) => ids.every((sent) => sent.startsWith(`${network}:`)))
          ) {
            const transactionHash = parse(Hash, hash);
            const unit = 10 ** usdc.decimals;
            pays.push({
              ...details,
              id,
              hash,
              funding: recorded.flatMap(({ id: sent, assets }) =>
                assets === undefined
                  ? []
                  : [
                      {
                        id: sent,
                        currency: usdc.symbol,
                        amount: Number(assets) / unit,
                        usdAmount: Number((BigInt(assets) * usdc.displayPrice) / WAD) / unit,
                        transactionHash,
                      },
                    ],
              ),
              credit: [],
            });
          }
          continue;
        }
        const funding = ids.flatMap((sent) => {
          const send = sends.get(sent);
          return send && hashes.includes(send.transactionHash) ? [send] : [];
        });
        const credit = ids.flatMap((sent) => {
          const loan = loans.get(sent);
          return loan && hashes.includes(loan.transactionHash) ? [loan] : [];
        });
        if (ignore("pay") || !hash) continue;
        for (const send of funding) sends.delete(send.id);
        if (maturity !== undefined && !credit.some(({ args }) => Number(args.maturity) === maturity)) continue;
        pays.push({
          ...details,
          id,
          hash,
          funding: funding.map(({ offramp: _, receiver: __, type: ___, ...send }) => send),
          credit,
        });
      }
      const stored = new Set(credential.transactions.map(({ id }) => id));
      const batched = new Set(
        Map.groupBy(userOperations, ({ transactionHash }) => transactionHash)
          .entries()
          .filter(([, operations]) => operations.length > 1)
          .map(([hash]) => hash),
      );
      for (const { args, transactionHash: hash } of userOperations) {
        const { nonce, userOpHash } = args;
        if (batched.has(hash) || stored.has(userOpHash) || decodeNonceKey(nonce) === undefined) continue;
        const funding = sends
          .values()
          .filter(
            ({ currency, transactionHash }) =>
              transactionHash === hash && currency === market(marketUSDCAddress).symbol,
          )
          .toArray();
        const credit = lent.filter(({ transactionHash }) => transactionHash === hash);
        if (funding.length === 0 && credit.length === 0) continue;
        for (const send of funding) sends.delete(send.id);
        if (maturity !== undefined && !credit.some(({ args: loan }) => Number(loan.maturity) === maturity)) continue;
        const { withdraws: _, ...pending } = parse(PayActivity, { type: "pay", bodies: [] });
        pays.push({
          ...pending,
          status: "COMPLETED",
          id: userOpHash,
          hash,
          funding: funding.map(({ offramp: __, receiver: ___, type: ____, ...send }) => send),
          credit,
        });
      }
      const blocks = await Promise.all(
        [
          ...new Set(
            [
              ...deposits,
              ...repays,
              ...withdraws,
              ...(borrows?.values() ?? []),
              ...pays.flatMap(({ credit }) => credit),
            ].map(({ blockNumber }) => blockNumber),
          ),
        ].map((blockNumber) => publicClient.getBlock({ blockNumber })),
      );
      const timestamps = new Map(blocks.map(({ number: block, timestamp }) => [block, timestamp]));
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
                where: and(eq(cards.credentialId, credentialId), eq(cards.tenant, isBase ? "BASE" : "OP")),
                columns: { id: true, lastFour: true },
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
                ...new Set(
                  purchases.flatMap(({ transactions: txs }) =>
                    txs.flatMap(({ hashes, payload }) => retried(hashes, payload)),
                  ),
                ),
              ]
                .filter((hash) => hash !== zeroHash && !borrows?.has(hash))
                .map((hash) =>
                  receipts.runExclusive(() =>
                    failed
                      ? undefined
                      : publicClient.getTransactionReceipt({ hash }).then(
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

      const response = [
        ...purchases.flatMap(({ id: cardId, lastFour, transactions: txs }) =>
          txs.map(({ hashes, payload }) => {
            const panda = safeParse(PandaActivity, {
              ...(payload as object),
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
                  timestamp: b.blockNumber && timestamps.get(b.blockNumber),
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
                blockTimestamp: borrow?.blockNumber && timestamps.get(borrow.blockNumber),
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
        ),
        ...pays.map(({ amount, createdAt, credit, funding, hash, id, ...pay }) => {
          const trimmed = maturity !== undefined && !pdf;
          const owed = credit.filter(({ args }) => !trimmed || Number(args.maturity) === maturity);
          const operations = [
            ...(trimmed ? [] : funding).map(({ blockNumber, ...send }) => {
              const timestamp = blockNumber === undefined ? undefined : timestamps.get(blockNumber);
              return {
                ...send,
                mode: 0,
                timestamp: timestamp === undefined ? undefined : new Date(Number(timestamp) * 1000).toISOString(),
              };
            }),
            ...credit.slice(0, 1).map((first) => {
              const { blockNumber, ...loan } = transformActivity(
                {
                  ...first,
                  args: {
                    assets: owed.reduce((sum, { args }) => sum + args.assets, 0n),
                  },
                  market: usdc,
                },
                usdc.displayPrice,
              );
              const timestamp = timestamps.get(blockNumber)!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
              if (credit.length === 1) {
                return {
                  ...loan,
                  mode: 1,
                  timestamp: new Date(Number(timestamp) * 1000).toISOString(),
                  borrow: transformBorrow(first.args, timestamp),
                };
              }
              const plan = schedule(
                credit.map(({ args }) => args),
                timestamp,
              );
              const due = plan.installments.filter((installment) => installment.maturity === maturity);
              return {
                ...loan,
                mode: credit.length,
                timestamp: new Date(Number(timestamp) * 1000).toISOString(),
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
          const timestamp = operations.find((operation) => operation.timestamp !== undefined)?.timestamp ?? createdAt;
          if (timestamp === undefined) {
            captureException(new Error("pay without timestamp"), { level: "error", contexts: { pay: { id } } });
            return;
          }
          return {
            ...pay,
            amount:
              trimmed && amount !== undefined
                ? (amount * owed.reduce((sum, { args }) => sum + Number(args.assets) / 1e6, 0)) /
                  (credit.reduce((sum, { args }) => sum + Number(args.assets) / 1e6, 0) +
                    funding.reduce((sum, send) => sum + send.amount, 0))
                : amount,
            type: "pay" as const,
            id,
            timestamp,
            transactionHash: hash,
            usdAmount: operations.reduce((sum, { usdAmount }) => sum + usdAmount, 0),
            operations,
          };
        }),
        ...[...deposits, ...repays, ...(ignore("sent") ? [] : sends.values())].map(({ blockNumber, ...event }) => {
          const timestamp = timestamps.get(blockNumber);
          if (timestamp) return { ...event, timestamp: new Date(Number(timestamp) * 1000).toISOString() };
          captureException(new Error("block not found"), {
            level: "error",
            contexts: { event: { ...event, timestamp } },
          });
        }),
      ]
        .filter(<T>(value: T | undefined): value is T => value !== undefined)
        .toSorted((a, b) => b.timestamp.localeCompare(a.timestamp) || collator.compare(b.id, a.id));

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
            .filter((repay) => repay.currency === market(marketUSDCAddress).symbol)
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
  borrow: optional(Credit),
});

const Onchain = {
  id: string(),
  currency: string(),
  amount: number(),
  usdAmount: number(),
  transactionHash: string(),
  timestamp: string(),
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
      usdAmount: number(),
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
  ]),
);

const Attempts = object({ bodies: array(looseObject({ chainId: optional(number()), id: optional(string()) })) });

function retried(hashes: string[], payload: unknown) {
  const parsed = safeParse(Attempts, payload);
  if (!parsed.success) return [];
  const keys = parsed.output.bodies.map((body) => attempt(body));
  return hashes
    .filter((_, index) => {
      const key = keys[index];
      return key !== undefined && keys.indexOf(key) !== keys.lastIndexOf(key);
    })
    .map((hash) => hash as Hash);
}

function attempt(body?: { chainId?: number; id?: string }) {
  return body?.id === undefined ? undefined : `${body.id}:${body.chainId}`;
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
        id: optional(string()),
        reason: optional(string()),
        status: optional(string()),
      }),
    ),
    borrows: array(nullable(object({ timestamp: optional(bigint()), events: array(Borrow) }))),
    hashes: array(Hash),
    mined: optional(array(boolean()), []),
    type: literal("panda"),
  }),
  transform(({ bodies, borrows, hashes, mined, type }) => {
    const requestedBody = bodies.findLast((body) => body.action === "requested" && body.status === "declined");
    const requestedReason = requestedBody?.body.spend.declinedReason ?? requestedBody?.reason;
    const landed = (index: number) => !!borrows[index] || mined[index] === true;
    const attempts = Map.groupBy(
      hashes.keys().filter((index) => attempt(bodies[index]) !== undefined),
      (index) => attempt(bodies[index]),
    );
    const kept = new Set(
      attempts.values().flatMap((indexes) => {
        const settled = indexes.filter((index) => landed(index));
        const picked = settled.length > 0 ? settled : indexes.slice(0, 1);
        return picked.filter((index, n) => picked.findIndex((other) => hashes[other] === hashes[index]) === n);
      }),
    );
    const entries = hashes
      .map((hash, index) => ({ hash, index }))
      .filter(({ index }) => attempt(bodies[index]) === undefined || kept.has(index))
      .map(({ hash, index }) => {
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

    const details = flow.created ?? flow.completed;
    if (!details) throw new Error("invalid flow");

    const {
      id,
      timestamp,
      merchant: { city, country, mcc, name, state },
    } = details;
    const usdAmount = entries
      .filter(
        ({ index, operation }, n) =>
          operation.action !== "requested" &&
          (attempt(bodies[index]) === undefined ||
            entries.findIndex((other) => attempt(bodies[other.index]) === attempt(bodies[index])) === n),
      )
      .reduce((sum, { operation }) => sum + operation.usdAmount, 0);
    const latest = flow.completed ?? flow.updates.at(-1) ?? details;
    return {
      id,
      currency: latest.currency,
      amount: usdAmount * latest.exchangeRate,
      merchant: {
        name: name.trim(),
        city: city?.trim(),
        country: country?.trim(),
        state: state.trim(),
        icon: flow.completed?.merchant.icon ?? flow.updates.at(-1)?.merchant.icon,
        mcc,
      },
      markup: latest.currency === details.currency ? details.markup : latest.markup,
      operations: operations.filter(({ transactionHash }) => transactionHash !== zeroHash),
      timestamp,
      type,
      usdAmount,
      status: declined ? ("declined" as const) : flow.completed ? ("settled" as const) : ("pending" as const),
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
      timestamp: activity.createdAt,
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
    timestamp: activity.data.created_at,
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
  args: object({ assets: bigint() }),
  market: object({ decimals: number(), displayPrice: bigint(), symbol: string(), usdPrice: bigint() }),
  blockNumber: bigint(),
  transactionHash: Hash,
  transactionIndex: number(),
  logIndex: number(),
});

function transformActivity(
  {
    args: { assets: value },
    market: { decimals, symbol },
    blockNumber,
    transactionHash,
    transactionIndex,
    logIndex,
  }: InferOutput<typeof OnchainActivity>,
  usdPrice: bigint,
) {
  const baseUnit = 10 ** decimals;
  return {
    id: `${chain.id}:${blockNumber}:${transactionIndex}:${logIndex}`,
    currency: symbol,
    amount: Number(value) / baseUnit,
    usdAmount: Number((value * usdPrice) / WAD) / baseUnit,
    blockNumber,
    transactionHash,
  };
}

export const DepositActivity = pipe(
  OnchainActivity,
  transform((activity) => ({
    ...transformActivity(activity, activity.market.displayPrice),
    type: "received" as const,
  })),
);

export const RepayActivity = pipe(
  object({ ...OnchainActivity.entries, args: object({ assets: bigint(), positionAssets: bigint() }) }),
  transform((activity) => ({
    ...transformActivity(activity, activity.market.usdPrice),
    positionAmount: Number(activity.args.positionAssets) / 10 ** activity.market.decimals,
    type: "repay" as const,
  })),
);

export const WithdrawActivity = pipe(
  object({ ...OnchainActivity.entries, args: object({ assets: bigint(), receiver: Address }) }),
  transform((activity) => ({
    ...transformActivity(activity, activity.market.displayPrice),
    receiver: activity.args.receiver,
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
        withdraws: optional(array(object({ id: string(), assets: optional(pipe(string(), digits())) }))),
      }),
    ),
  }),
  transform(({ bodies }) => {
    const latest = bodies.reduce<(typeof bodies)[number]>((merged, body) => ({ ...merged, ...body }), {});
    return {
      withdraws: bodies.flatMap(({ withdraws }) => withdraws ?? []),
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

const collator = new Intl.Collator(undefined, { numeric: true });

function text(value?: null | string) {
  if (!value) return "";
  return value.replaceAll(/(^|[\t\n\r",;])(?=[\t\r+=@-])/g, "$1'");
}

export type CreditActivity = InferOutput<typeof CreditActivity>;
export type DebitActivity = InferOutput<typeof DebitActivity>;
export type DepositActivity = InferOutput<typeof DepositActivity>;
export type InstallmentsActivity = InferOutput<typeof InstallmentsActivity>;
export type OnchainActivity = InferOutput<typeof OnchainActivity>;
export type PandaActivity = InferOutput<typeof PandaActivity>;
export type RepayActivity = InferOutput<typeof RepayActivity>;
export type WithdrawActivity = InferOutput<typeof WithdrawActivity>;
