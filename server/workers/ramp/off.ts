import { captureException } from "@sentry/node";
import { UnrecoverableError } from "bullmq";
import { and, eq, or, sql } from "drizzle-orm";
import { v5 } from "uuid";
import * as v from "valibot";
import { formatUnits, isAddressEqual, parseUnits } from "viem";

import { chains } from "@exactly/common/generated/chain";

import { refundStatus } from "./job";
import { transactions } from "../../database/schema";
import t, { f } from "../../i18n";
import { emit } from "../../utils/events";
import { clients } from "../../utils/publicClient";
import {
  decodeOfframpNonceKey,
  entityOf,
  findOperation,
  OfframpQuote,
  offramps,
  outflows,
  payCountry,
  principal,
  recoverFiat,
  refundOfframp,
  topUpOfframp,
  words,
} from "../../utils/ramps/manteca";
import ServiceError from "../../utils/ServiceError";

import type db from "../../database";
import type createOnesignal from "../../utils/onesignal";
import type createManteca from "../../utils/ramps/manteca";
import type { Address, Hash } from "@exactly/common/validation";
import type { Span } from "@sentry/core";
import type { Redis } from "ioredis";

export const missingOperation = "offramp operation not found";

export default async function off(
  {
    bullmq,
    database,
    manteca,
    onesignal,
  }: {
    bullmq: Redis;
    database: typeof db;
    manteca: ReturnType<typeof createManteca>;
    onesignal: ReturnType<typeof createOnesignal>;
  },
  {
    account: sender,
    chainId,
    code: offrampId,
    credential,
    hash,
    userOpHash,
  }: {
    account: Address;
    chainId: number;
    code: string;
    credential: string;
    hash: Hash;
    userOpHash: Hash;
  },
  span: Span,
) {
  const deployment = chains.get(chainId);
  const client = clients.get(chainId);
  if (!deployment || !client) throw new UnrecoverableError("unsupported offramp network");
  const operation = await findOperation(userOpHash, client);
  if (!operation) throw new Error(missingOperation);
  if (
    !operation.success ||
    !isAddressEqual(operation.sender, sender) ||
    decodeOfframpNonceKey(BigInt(operation.nonce)) !== offrampId // eslint-disable-line @typescript-eslint/no-unnecessary-type-conversion -- viem keeps the rpc hex
  ) {
    span.setAttribute("offramp.outcome", "mismatch");
    captureException(new Error("offramp operation mismatch"), {
      level: "error",
      fingerprint: ["offramp-operation-mismatch"],
      contexts: { offramp: { id: offrampId, account: sender, transaction: hash, success: operation.success } },
    });
    return;
  }
  const withdraws = outflows(operation.logs, deployment.marketUSDC).filter(({ args: { owner } }) =>
    isAddressEqual(owner, sender),
  );
  const [settlements, row] = await Promise.all([
    manteca.getSettlements(chainId),
    database.query.transactions.findFirst({
      where: and(eq(transactions.id, offrampId), eq(transactions.credentialId, credential)),
      columns: { payload: true },
    }),
  ]);
  const quote = v.safeParse(OfframpQuote, row?.payload);
  const targets = quote.success
    ? (settlements[quote.output.sender ? entityOf(quote.output.currency) : offramps[quote.output.currency].group] ?? [])
    : [];
  const assets = withdraws
    .filter(({ args: { receiver } }) => targets.some((settlement) => isAddressEqual(settlement, receiver)))
    .reduce((total, { args: { assets: withdrawn } }) => total + withdrawn, 0n);
  if (!quote.success || assets === 0n) {
    span.setAttribute("offramp.outcome", "unquoted");
    captureException(new Error("usdc sent to settlement without offramp quote"), {
      level: "error",
      contexts: { offramp: { id: offrampId, account: sender, transaction: hash } },
    });
    return;
  }
  const { currency, usdc, to, holder, tin, sender: payer, pay } = quote.output;
  const giveBack = async () => {
    const existing = await manteca.getOfframp(offrampId);
    if (existing) {
      span.setAttribute("offramp.outcome", "executed");
      captureException(new Error("offramp refused while manteca pays it"), {
        level: "warning",
        contexts: { offramp: { id: offrampId, account: sender, transaction: hash } },
      });
      await database
        .update(transactions)
        .set({
          payload: sql`(${transactions.payload} - 'rejected') || jsonb_build_object('status', CASE WHEN ${transactions.payload}->>'status' = 'COMPLETED' THEN 'COMPLETED' ELSE ${existing.status === "COMPLETED" || existing.status === "CANCELLED" ? existing.status : "ACTIVE"} END)`,
        })
        .where(eq(transactions.id, offrampId));
      return;
    }
    const refund = await refundOfframp(manteca, offrampId, sender, assets, currency, chainId);
    const [stored] = await database
      .update(transactions)
      .set({
        payload: sql`${transactions.payload} || ${JSON.stringify(refund instanceof Error ? { support: refund.message } : { refund: refund.id })}::jsonb`,
      })
      .where(and(eq(transactions.id, offrampId), sql`NOT ${transactions.payload} ? 'refund'`))
      .returning({ id: transactions.id });
    if (!stored) return;
    if (refund instanceof Error) {
      captureException(refund, {
        level: "error",
        fingerprint: ["offramp-refund-failed", refund.message],
        contexts: {
          offramp: {
            id: offrampId,
            account: sender,
            assets: String(assets),
            refund: `refund-${offrampId}`,
          },
        },
      });
    }
    emit(bullmq, sender, "activity");
    if (pay) {
      emit(bullmq, sender, "pay", {
        data: { userOpHash, status: refund instanceof Error ? "EXPIRED" : refundStatus[refund.status] },
      });
    }
    onesignal
      .sendPushNotification({
        userId: sender,
        headings: pay ? t("The payment failed") : t("Withdraw canceled"),
        contents:
          refund instanceof Error
            ? t("Contact support to recover your funds.")
            : pay
              ? t("Your funds are on the way back to your account.")
              : t("{{amount}} USDC is on its way back to your account.", {
                  amount: f(formatUnits(assets, 6)),
                }),
        idempotencyKey: v5(`https://exact.ly/offramp/${offrampId}/rejected`, v5.URL),
      })
      .catch((error_: unknown) => captureException(error_, { level: "error" }));
    if (refund instanceof Error && refund.message === "no funds") {
      await topUpOfframp(manteca, offrampId, sender, assets, currency);
    }
  };
  if (v.is(v.object({ operation: v.literal(userOpHash), rejected: v.string() }), row?.payload)) {
    span.setAttribute("offramp.outcome", "rejected");
    if (!("refund" in row.payload) && !("support" in row.payload)) await giveBack();
    return;
  }
  const retried = v.is(v.object({ operation: v.literal(userOpHash) }), row?.payload);
  const { exchange, network } = offramps[currency];
  const [claimed] = await database
    .update(transactions)
    .set({
      hashes: [hash],
      payload: sql`'{"status":"ACTIVE"}'::jsonb || ${transactions.payload} || ${JSON.stringify({ provider: "manteca", operation: userOpHash, assets: String(assets), chainId })}::jsonb || CASE WHEN ${transactions.payload} ? 'operation' THEN '{}'::jsonb ELSE jsonb_build_object('quote', (${transactions.payload}->>'price')::numeric) END`,
    })
    .where(
      and(
        eq(transactions.id, offrampId),
        or(
          sql`cardinality(${transactions.hashes}) = 0`,
          sql`(${transactions.payload}->>'operation' = ${userOpHash} AND NOT ${transactions.payload} ? 'rejected')`,
        ),
      ),
    )
    .returning({
      priceCode: sql<string>`${transactions.payload}->>'priceCode'`,
      limit: sql<string>`coalesce(${transactions.payload}->>'limit', ${transactions.payload}->>'usdc')`,
    });
  if (!claimed) {
    span.setAttribute("offramp.outcome", "repeated");
    captureException(new Error("offramp withdrawn twice"), {
      level: "error",
      contexts: {
        offramp: { id: offrampId, account: sender, transaction: hash, assets: String(assets) },
      },
    });
    return;
  }
  emit(bullmq, sender, "activity");
  if (pay && !retried) emit(bullmq, sender, "pay", { data: { userOpHash, id: offrampId, status: "ACTIVE" } });
  const company = pay && principal(payCountry(currency));
  const ramp: Parameters<typeof manteca.createOfframp>[0] = {
    externalId: offrampId,
    userAnyId: company ?? sender.replace("0x", ""),
    asset: "USDC",
    against: currency,
    assetAmount: pay ? usdc : formatUnits(assets, 6),
    skipDeposit: true,
    disallowBalance: true,
    ...(tin !== undefined && {
      originDeclaration: {
        ownerCategory: "NON_VASP", // cspell:ignore VASP
        type: "SELF_CUSTODY",
        holder: { personType: "REAL", isNational: true, legalId: tin },
      },
    }),
    destination: { address: to, network },
    ...(payer && {
      sender: {
        legalIdNationality: payer.nationality ?? exchange,
        legalId: payer.legalId,
        name: payer.name,
        surname: payer.surname,
      },
      recipient: { legalIdNationality: exchange },
    }),
  };
  let overlapped = false;
  const create = async (order: typeof ramp) => {
    const current = await database.query.transactions.findFirst({
      where: eq(transactions.id, offrampId),
      columns: { payload: true },
    });
    if (v.is(v.object({ rejected: v.string() }), current?.payload)) {
      if (!("refund" in current.payload) && !("support" in current.payload)) {
        throw new Error("offramp refund pending");
      }
      overlapped = true;
      return;
    }
    await manteca.createOfframp(order);
  };
  await (retried ? manteca.getOfframp(offrampId) : Promise.resolve(null))
    .then(async (existing) => {
      if (existing) return;
      const found = await manteca.getDestination(to, exchange);
      if (
        !found?.recipientName ||
        words(found.recipientName).join(" ") !== words(holder.name ?? "").join(" ") ||
        found.recipientLegalId?.replaceAll(/\*+/g, "*") !== holder.legalId?.replaceAll(/\*+/g, "*")
      ) {
        if (await manteca.getOfframp(offrampId)) return;
        throw new Error("invalid destination");
      }
      if (pay) {
        if (!company) throw new Error("no principal");
        if (
          withdraws.some(
            ({ eventName, args: { receiver } }) =>
              eventName === "BorrowAtMaturity" && targets.some((settlement) => isAddressEqual(settlement, receiver)),
          )
        ) {
          throw new Error("borrowed");
        }
        if (assets !== parseUnits(usdc, 6)) throw new Error("wrong amount");
        return create({ ...ramp, priceCode: claimed.priceCode });
      }
      const market = async () => {
        span.setAttribute("offramp.price", "market");
        await database
          .update(transactions)
          .set({ payload: sql`${transactions.payload} - 'quote'` })
          .where(eq(transactions.id, offrampId));
        await create(ramp);
      };
      if (assets > (parseUnits(claimed.limit, 8) + 99n) / 100n) return market();
      return create({ ...ramp, priceCode: claimed.priceCode }).then(
        () => undefined,
        (error: unknown) => {
          if (!(error instanceof Error && error.message === "expired lock")) throw error;
          return market();
        },
      );
    })
    .then(
      () => span.setAttribute("offramp.outcome", overlapped ? "rejected" : "executed"),
      async (error: unknown) => {
        const status =
          pay &&
          error instanceof ServiceError &&
          error.status >= 400 &&
          error.status < 500 &&
          ![401, 403, 408, 429].includes(error.status)
            ? error
            : undefined;
        const refusal =
          status &&
          v.safeParse(v.pipe(v.string(), v.parseJson(), v.object({ internalStatus: v.string() })), status.cause);
        const denial =
          error instanceof Error &&
          [
            "blocked uif",
            "invalid destination",
            "invalid order size",
            "third party refused",
            "payer rejected",
            "wrong amount",
            ...(pay ? ["borrowed", "expired lock", "offramp unfunded"] : []),
          ].includes(error.message)
            ? error.message
            : refusal && (refusal.success ? refusal.output.internalStatus : `manteca ${String(status.status)}`);
        if (pay ? (retried || !denial) && Date.now() < Date.parse(quote.output.priceExpireAt) + 300_000 : !denial) {
          throw error;
        }
        if (!denial && (await manteca.getOfframp(offrampId))) {
          span.setAttribute("offramp.outcome", "executed");
          return;
        }
        const reason = denial ?? "unresolved";
        span.setAttribute("offramp.outcome", "rejected");
        captureException(error, {
          level: "error",
          fingerprint: ["offramp-not-executed", reason],
          tags: { reason },
          contexts: {
            offramp: {
              id: offrampId,
              account: sender,
              transaction: hash,
              assets: String(assets),
            },
          },
        });
        const [refused] = await database
          .update(transactions)
          .set({
            payload: sql`${transactions.payload} || ${JSON.stringify({ rejected: reason, status: "CANCELLED" })}::jsonb`,
          })
          .where(and(eq(transactions.id, offrampId), sql`${transactions.payload}->>'status' = 'ACTIVE'`))
          .returning({
            held: sql<boolean>`jsonb_array_length(coalesce(${transactions.payload}->'waiting', '[]'::jsonb)) > 0`,
          });
        if (!refused) {
          const current = await database.query.transactions.findFirst({
            where: eq(transactions.id, offrampId),
            columns: { payload: true },
          });
          if (
            v.is(v.object({ rejected: v.string() }), current?.payload) &&
            !("refund" in current.payload) &&
            !("support" in current.payload)
          ) {
            throw new Error("offramp refund pending");
          }
          return;
        }
        if (refused.held && !pay) {
          await recoverFiat(
            database,
            manteca,
            credential,
            sender.replace("0x", ""),
            undefined,
            undefined,
            onesignal,
          ).catch((error_: unknown) =>
            captureException(error_, {
              level: "error",
              contexts: { offramp: { id: offrampId, account: sender } },
            }),
          );
        }
        await giveBack();
      },
    );
}
