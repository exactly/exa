import { vValidator } from "@hono/valibot-validator";
import {
  captureEvent,
  captureException,
  captureMessage,
  continueTrace,
  dynamicSamplingContextToSentryBaggageHeader,
  getActiveSpan,
  getClient,
  getDynamicSamplingContextFromClient,
  getSpanStatusFromHttpCode,
  setUser,
  startSpan,
} from "@sentry/core";
import createDebug from "debug";
import { and, DrizzleQueryError, eq, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import { validator } from "hono/validator";
import { createHash, createVerify } from "node:crypto";
import { v5 } from "uuid";
import {
  literal,
  nullish,
  object,
  optional,
  parse,
  picklist,
  safeParse,
  string,
  unknown,
  ValiError,
  variant,
} from "valibot";
import { keccak256, toBytes } from "viem";

import { business } from "@exactly/common/tenants";
import { Address, Hash } from "@exactly/common/validation";

import { credentials, transactions } from "../database/schema";
import t, { f } from "../i18n";
import { emit } from "../utils/events";
import { bridgeCurrencies, publicKey } from "../utils/ramps/bridge";
import { Amount } from "../utils/ramps/manteca";
import { ramp } from "../utils/sardine";
import { tenant } from "../utils/segment";
import validatorHook from "../utils/validatorHook";

import type * as schema from "../database/schema";
import type createOnesignal from "../utils/onesignal";
import type createPersona from "../utils/persona";
import type createBridge from "../utils/ramps/bridge";
import type createSardine from "../utils/sardine";
import type createSegment from "../utils/segment";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";

const debug = createDebug("exa:bridge");
Object.assign(debug, { inspectOpts: { depth: undefined } });

export default function hook({
  bridge,
  bridgeWebhookKey = publicKey,
  database,
  onesignal,
  persona,
  redis,
  sardine,
  segment,
}: {
  bridge: ReturnType<typeof createBridge>;
  bridgeWebhookKey?: string;
  database: NodePgDatabase<typeof schema>;
  onesignal: ReturnType<typeof createOnesignal>;
  persona: ReturnType<typeof createPersona>;
  redis: Redis;
  sardine: ReturnType<typeof createSardine>;
  segment: ReturnType<typeof createSegment>;
}) {
  async function screen(credentialId: string, bridgeId: string, request: Parameters<typeof sardine.customer>[0]) {
    const { customer, level, status, transaction } = await sardine.customer(request);
    if (status !== "Success") throw new Error("sardine timeout");
    getActiveSpan()?.setAttributes({
      "exa.risk": level,
      "exa.score": customer?.score,
      "exa.aml": transaction?.amlLevel,
      "exa.reasons": customer?.reasonCodes,
    });
    if (level !== "very_high") return;
    const virtualAccounts = await bridge.deactivateVirtualAccounts(bridgeId);
    const blocked =
      virtualAccounts.length > 0 && virtualAccounts.every((virtualAccount) => virtualAccount.status === "deactivated");
    captureEvent({
      message: blocked ? "bridge customer blocked" : "bridge customer not blocked",
      level: blocked ? "warning" : "error",
      contexts: { details: { bridgeId, credentialId, level } },
    });
  }
  const app = new Hono().post(
    "/",
    headerValidator(bridgeWebhookKey),
    vValidator(
      "json",
      variant("event_type", [
        object({ event_type: literal("customer.created"), event_object: unknown() }),
        object({
          event_type: literal("customer.updated.status_transitioned"),
          event_object: object({
            client_reference_id: nullish(string()),
            id: string(),
            type: optional(string()),
            status: picklist([
              "active",
              "awaiting_questionnaire",
              "awaiting_ubo",
              "deposits_restricted",
              "incomplete",
              "not_started",
              "offboarded",
              "paused",
              "rejected",
              "under_review",
            ]),
          }),
        }),
        object({ event_type: literal("customer.updated"), event_object: object({ id: string() }) }),
        object({ event_type: literal("liquidation_address.drain.created"), event_object: unknown() }),
        object({
          event_type: literal("liquidation_address.drain.updated"),
          event_object: unknown(),
        }),
        object({
          event_type: literal("liquidation_address.drain.updated.status_transitioned"),
          event_object: object({
            currency: picklist(bridgeCurrencies),
            customer_id: string(),
            id: string(),
            state: picklist(["funds_received", "funds_scheduled", "payment_submitted", "payment_processed"]),
            receipt: object({ initial_amount: string(), outgoing_amount: string() }),
          }),
        }),
        object({
          event_type: literal("virtual_account.activity.created"),
          event_object: variant("type", [
            object({ type: literal("account_update"), id: string(), customer_id: string() }),
            object({ type: literal("activation"), id: string(), customer_id: string() }),
            object({ type: literal("deactivation"), id: string(), customer_id: string() }),
            object({
              amount: string(),
              currency: picklist(bridgeCurrencies),
              customer_id: string(),
              deposit_id: string(),
              id: string(),
              type: literal("funds_received"),
            }),
            object({
              type: literal("funds_scheduled"),
              id: string(),
              customer_id: string(),
              deposit_id: nullish(string()),
            }),
            object({
              type: literal("in_review"),
              id: string(),
              customer_id: string(),
              deposit_id: nullish(string()),
            }),
            object({ type: literal("microdeposit"), id: string(), customer_id: string() }), // cspell:ignore microdeposit
            object({
              customer_id: string(),
              currency: picklist(bridgeCurrencies),
              deposit_id: nullish(string()),
              id: string(),
              type: literal("payment_processed"),
              receipt: object({ initial_amount: string(), final_amount: string() }),
            }),
            object({
              customer_id: string(),
              currency: picklist(bridgeCurrencies),
              deposit_id: optional(string()),
              id: string(),
              type: literal("payment_submitted"),
              receipt: object({ initial_amount: string() }),
            }),
            object({ type: literal("refund"), id: string(), customer_id: string(), deposit_id: nullish(string()) }),
          ]),
        }),
        object({ event_type: literal("virtual_account.activity.updated"), event_object: unknown() }),
        object({ event_type: literal("external_account.created"), event_object: unknown() }),
        object({ event_type: literal("external_account.updated"), event_object: unknown() }),
        object({ event_type: literal("transfer.created"), event_object: unknown() }),
        object({ event_type: literal("transfer.updated"), event_object: unknown() }),
        object({
          event_type: literal("transfer.updated.status_transitioned"),
          event_object: object({
            currency: picklist(bridgeCurrencies),
            destination: object({ currency: string(), external_account_id: nullish(string()) }),
            id: string(),
            on_behalf_of: string(),
            receipt: optional(
              object({
                initial_amount: nullish(string()),
                final_amount: nullish(string()),
                source_tx_hash: nullish(string()),
              }),
            ),
            state: picklist([
              "awaiting_funds",
              "canceled",
              "funds_received",
              "in_review",
              "payment_processed",
              "payment_submitted",
              "refund_failed",
              "refund_in_flight",
              "refunded",
              "returned",
              "undeliverable",
            ]),
          }),
        }),
      ]),
      validatorHook({ code: "bad bridge", status: 200, debug }),
    ),
    (c, next) => {
      const payload = c.req.valid("json");
      const client = getClient();
      const [kind, id, status] =
        payload.event_type === "virtual_account.activity.created"
          ? [
              "deposit",
              "deposit_id" in payload.event_object && payload.event_object.deposit_id,
              payload.event_object.type,
            ]
          : payload.event_type === "liquidation_address.drain.updated.status_transitioned"
            ? ["drain", payload.event_object.id, payload.event_object.state]
            : payload.event_type === "transfer.updated.status_transitioned"
              ? [
                  "transfer",
                  payload.event_object.destination.external_account_id && payload.event_object.id,
                  payload.event_object.state,
                ]
              : [];
      if (!id || !client) return next();
      const hash = keccak256(toBytes(id));
      const traceId = hash.slice(2, 34);
      return continueTrace(
        {
          sentryTrace: `${traceId}-${hash.slice(34, 50)}`,
          baggage: dynamicSamplingContextToSentryBaggageHeader({
            ...getDynamicSamplingContextFromClient(traceId, client),
            sample_rand: String(Number.parseInt(hash.slice(-13), 16) / 2 ** 52),
          }),
        },
        () =>
          startSpan(
            { name: `bridge.${kind}.${status}`, op: `bridge.${kind}.${status}`, attributes: { "ramp.id": id } },
            async (span) => {
              await next();
              span.setStatus(getSpanStatusFromHttpCode(c.res.status));
            },
          ),
      );
    },
    async (c) => {
      const payload = c.req.valid("json");
      switch (payload.event_type) {
        case "customer.updated": {
          const credential = await database.query.credentials.findFirst({
            columns: { account: true },
            where: eq(credentials.bridgeId, payload.event_object.id),
          });
          if (credential) emit(redis, parse(Address, credential.account), "ramp");
          return c.json({ code: "ok" }, 200);
        }
        case "customer.created":
        case "liquidation_address.drain.created":
        case "liquidation_address.drain.updated":
        case "virtual_account.activity.updated":
        case "external_account.created":
        case "external_account.updated":
        case "transfer.created":
        case "transfer.updated":
          return c.json({ code: "ok" }, 200);
      }

      const bridgeId =
        payload.event_type === "customer.updated.status_transitioned"
          ? payload.event_object.id
          : payload.event_type === "transfer.updated.status_transitioned"
            ? payload.event_object.on_behalf_of
            : payload.event_object.customer_id;
      let credential = await database.query.credentials.findFirst({
        columns: { id: true, account: true, salt: true, source: true },
        where: eq(credentials.bridgeId, bridgeId),
      });
      if (
        !credential &&
        payload.event_type === "customer.updated.status_transitioned" &&
        payload.event_object.type !== "business" &&
        payload.event_object.type !== "individual"
      ) {
        captureMessage("untyped bridge customer", {
          level: "warning",
          contexts: { details: { bridgeId, type: payload.event_object.type } },
        });
      } else if (!credential && payload.event_type === "customer.updated.status_transitioned") {
        const isBusiness = payload.event_object.type === "business";
        credential = await (
          isBusiness
            ? Promise.resolve(payload.event_object.client_reference_id ?? undefined)
            : bridge
                .getCustomer(bridgeId)
                .then((customer) => (customer ? persona.searchAccounts(customer.email) : undefined))
                .then((accounts) => {
                  if (accounts && accounts.length > 1)
                    captureException(new Error("multiple persona accounts found"), {
                      level: "fatal",
                      contexts: { details: { bridgeId, matches: accounts.length } },
                    });
                  return accounts?.length === 1 ? accounts[0]?.attributes["reference-id"] : undefined;
                })
        ).then((referenceId) =>
          referenceId
            ? database
                .update(credentials)
                .set({ bridgeId })
                .where(
                  and(
                    eq(credentials.id, referenceId),
                    isNull(credentials.bridgeId),
                    isBusiness
                      ? sql`lower(${credentials.salt}) = ${business.toLowerCase()}`
                      : sql`lower(${credentials.salt}) <> ${business.toLowerCase()}`,
                  ),
                )
                .returning({
                  id: credentials.id,
                  account: credentials.account,
                  salt: credentials.salt,
                  source: credentials.source,
                })
                .then(([updated]) => {
                  if (!updated) return;
                  captureEvent({
                    message: "bridge credential paired",
                    level: "warning",
                    contexts: { details: { bridgeId, referenceId } },
                  });
                  return updated;
                })
                .catch((error: unknown): undefined => {
                  if (
                    error instanceof DrizzleQueryError &&
                    error.cause &&
                    "code" in error.cause &&
                    error.cause.code === "23505"
                  ) {
                    captureEvent({
                      message: "bridge credential already paired",
                      level: "fatal",
                      contexts: { details: { bridgeId } },
                    });
                    return;
                  }
                  throw error;
                })
            : undefined,
        );
      }
      if (!credential) {
        captureException(new Error("credential not found"), {
          level: "error",
          contexts: { details: { bridgeId } },
        });
        return c.json({ code: "credential not found" }, 200);
      }
      const account = parse(Address, credential.account);
      setUser({ id: account });
      emit(redis, account, "ramp");

      switch (payload.event_type) {
        case "customer.updated.status_transitioned":
          if (payload.event_object.status !== "active") return c.json({ code: "ok" }, 200);
          segment.track({
            userId: account,
            event: "RampAccount",
            messageId: v5(`https://exact.ly/bridge-customer/${payload.event_object.id}/active`, v5.URL),
            properties: { provider: "bridge", source: credential.source, tenant: tenant(credential.salt) },
          });
          onesignal
            .sendPushNotification({
              userId: account,
              headings: t("Fiat onramp activated"),
              contents: t("Your fiat onramp account has been activated"),
              idempotencyKey: v5(`https://exact.ly/bridge-customer/${payload.event_object.id}/active`, v5.URL),
            })
            .catch((error: unknown) => captureException(error, { level: "error" }));
          return c.json({ code: "ok" }, 200);
        case "virtual_account.activity.created":
          switch (payload.event_object.type) {
            case "funds_received": {
              const event = payload.event_object;
              bridge
                .getDepositEvents(event.deposit_id)
                .then(
                  ({ data }) =>
                    data.every(({ type }) => ["funds_scheduled", "funds_received", "in_review"].includes(type)),
                  (error: unknown) => {
                    captureException(error, { level: "warning" });
                    return true;
                  },
                )
                .then((pending) =>
                  pending
                    ? onesignal.sendPushNotification({
                        userId: account,
                        headings: t("Funds received"),
                        contents: t("We received your {{amount}} {{asset}} transfer.", {
                          amount: f(event.amount),
                          asset: event.currency.toUpperCase(),
                        }),
                        idempotencyKey: v5(`https://exact.ly/bridge-deposit/${event.deposit_id}`, v5.URL),
                        topic: `bridge-deposit/${event.deposit_id}`,
                      })
                    : undefined,
                )
                .catch((error: unknown) => captureException(error, { level: "error" }));

              break;
            }
            case "payment_submitted":
              onesignal
                .sendPushNotification({
                  userId: account,
                  headings: t("Deposited funds"),
                  contents: t("{{amount}} {{asset}} deposited", {
                    amount: f(payload.event_object.receipt.initial_amount),
                    asset: payload.event_object.currency.toUpperCase(),
                  }),
                  idempotencyKey: v5(`https://exact.ly/bridge-virtual-account/${payload.event_object.id}`, v5.URL),
                  topic: payload.event_object.deposit_id && `bridge-deposit/${payload.event_object.deposit_id}`,
                })
                .catch((error: unknown) => captureException(error, { level: "error" }));

              break;
            case "payment_processed":
              await screen(
                credential.id,
                bridgeId,
                ramp("bridge", "onramp", {
                  account,
                  credentialId: credential.id,
                  id: payload.event_object.id,
                  usdc: Number(payload.event_object.receipt.final_amount),
                  fiat: {
                    amount: Number(payload.event_object.receipt.initial_amount),
                    currency: payload.event_object.currency,
                  },
                }),
              );
              segment.track({
                userId: account,
                event: "Onramp",
                properties: {
                  currency: payload.event_object.currency,
                  amount: Number(payload.event_object.receipt.initial_amount),
                  provider: "bridge",
                  source: credential.source,
                  usdcAmount: Number(payload.event_object.receipt.final_amount),
                },
              });

              break;
          }
          return c.json({ code: "ok" }, 200);
        case "liquidation_address.drain.updated.status_transitioned":
          if (payload.event_object.state === "payment_processed") {
            await screen(
              credential.id,
              bridgeId,
              ramp("bridge", "onramp", {
                account,
                credentialId: credential.id,
                id: payload.event_object.id,
                usdc: Number(payload.event_object.receipt.outgoing_amount),
                fiat: {
                  amount: Number(payload.event_object.receipt.initial_amount),
                  currency: payload.event_object.currency,
                },
              }),
            );
            return c.json({ code: "ok" }, 200);
          }
          if (payload.event_object.state !== "payment_submitted") return c.json({ code: "ok" }, 200);
          onesignal
            .sendPushNotification({
              userId: account,
              headings: t("Deposited funds"),
              contents: t("{{amount}} {{asset}} deposited", {
                amount: f(payload.event_object.receipt.initial_amount),
                asset: payload.event_object.currency.toUpperCase(),
              }),
              idempotencyKey: v5(`https://exact.ly/bridge-drain/${payload.event_object.id}/payment_submitted`, v5.URL),
            })
            .catch((error: unknown) => captureException(error, { level: "error" }));
          segment.track({
            userId: account,
            event: "Onramp",
            properties: {
              currency: payload.event_object.currency,
              amount: Number(payload.event_object.receipt.initial_amount),
              provider: "bridge",
              source: credential.source,
              usdcAmount: Number(payload.event_object.receipt.outgoing_amount),
            },
          });
          return c.json({ code: "ok" }, 200);
        case "transfer.updated.status_transitioned": {
          if (!payload.event_object.destination.external_account_id) return c.json({ code: "ok" }, 200);
          const { id, state, destination, receipt } = payload.event_object;
          const status =
            state === "payment_processed"
              ? "COMPLETED"
              : (["canceled", "refunded", "returned", "undeliverable"] as string[]).includes(state)
                ? "CANCELLED"
                : "ACTIVE";
          const paid = safeParse(Amount, receipt?.final_amount);
          if (status === "COMPLETED" && receipt && !paid.success) {
            captureException(new ValiError(paid.issues), {
              level: "error",
              contexts: { offramp: { id, provider: "bridge" } },
            });
          }
          const record = {
            type: "offramp",
            provider: "bridge",
            status,
            currency: destination.currency.toUpperCase(),
            ...(status === "COMPLETED" && paid.success && { amount: Number(paid.output) }),
          };
          const merged = sql`${status === "COMPLETED" && !paid.success ? transactions.payload : sql`(${transactions.payload} - 'amount')`} || ${JSON.stringify(record)}::jsonb`;
          const ordered = sql`(${transactions.payload}->>'status' = 'ACTIVE' OR ${status} = 'CANCELLED' OR (${status} = 'COMPLETED' AND ${transactions.payload}->>'status' <> 'CANCELLED'))`;
          const deposit = safeParse(Hash, receipt?.source_tx_hash);
          if (deposit.success || (status !== "ACTIVE" && (receipt || state !== "canceled"))) {
            const hashes = deposit.success ? [deposit.output.toLowerCase()] : [];
            await database
              .insert(transactions)
              .values({ id, credentialId: credential.id, hashes, payload: record })
              .onConflictDoUpdate({
                target: transactions.id,
                set: {
                  ...(deposit.success && { hashes }),
                  payload: sql`CASE WHEN ${ordered} THEN ${merged} ELSE ${transactions.payload} END`,
                },
                setWhere: sql`${transactions.payload}->>'type' = 'offramp'`,
              });
            emit(redis, account, "activity");
          } else if (status !== "ACTIVE") {
            const updated = await database
              .update(transactions)
              .set({ payload: sql`CASE WHEN ${ordered} THEN ${merged} ELSE ${transactions.payload} END` })
              .where(and(eq(transactions.id, id), sql`${transactions.payload}->>'type' = 'offramp'`))
              .returning({ id: transactions.id });
            if (updated.length > 0) emit(redis, account, "activity");
          }
          switch (payload.event_object.state) {
            case "funds_received":
              onesignal
                .sendPushNotification({
                  userId: account,
                  headings: t("Withdrawal in progress"),
                  contents: t("Your funds are on the way to your bank"),
                  idempotencyKey: v5(
                    `https://exact.ly/bridge-transfer/${payload.event_object.id}/funds_received`,
                    v5.URL,
                  ),
                  topic: `bridge-transfer/${payload.event_object.id}`,
                })
                .catch((error: unknown) => captureException(error, { level: "error" }));
              return c.json({ code: "ok" }, 200);
            case "payment_processed":
              if (!receipt) return c.json({ code: "ok" }, 200);
              onesignal
                .sendPushNotification({
                  userId: account,
                  headings: t("Withdraw completed"),
                  contents: paid.success
                    ? t("{{amount}} {{asset}} withdrawn", {
                        amount: f(paid.output),
                        asset: destination.currency.toUpperCase(),
                      })
                    : t("Your funds are on the way to your bank"),
                  idempotencyKey: v5(
                    `https://exact.ly/bridge-transfer/${payload.event_object.id}/payment_processed`,
                    v5.URL,
                  ),
                  topic: `bridge-transfer/${payload.event_object.id}`,
                })
                .catch((error: unknown) => captureException(error, { level: "error" }));
              if (!receipt.initial_amount || !paid.success) return c.json({ code: "ok" }, 200);
              sardine
                .customer(
                  ramp("bridge", "offramp", {
                    account,
                    credentialId: credential.id,
                    id: payload.event_object.id,
                    usdc: Number(receipt.initial_amount),
                    fiat: {
                      amount: Number(paid.output),
                      currency: destination.currency,
                    },
                  }),
                )
                .catch((error: unknown) => captureException(error, { level: "error" }));
              segment.track({
                userId: account,
                event: "Offramp",
                messageId: v5(`https://exact.ly/bridge-transfer/${payload.event_object.id}/payment_processed`, v5.URL),
                properties: {
                  currency: destination.currency,
                  amount: Number(paid.output),
                  provider: "bridge",
                  source: credential.source,
                  usdcAmount: Number(receipt.initial_amount),
                },
              });
              return c.json({ code: "ok" }, 200);
            default:
              return c.json({ code: "ok" }, 200);
          }
        }
      }
    },
  );
  return { app, ready: Promise.resolve() };
}

function headerValidator(webhookKey: string) {
  return validator("header", async ({ "x-webhook-signature": signature }, c) => {
    if (typeof signature !== "string") return c.json({ code: "unauthorized" }, 401);
    const match = /^t=(\d+),v0=(.+)$/.exec(signature);
    if (!match) return c.json({ code: "unauthorized" }, 401);
    const [, timestamp, base64Signature] = match;
    if (!timestamp || !base64Signature || Math.abs(Date.now() - Number(timestamp)) > 600_000)
      return c.json({ code: "unauthorized" }, 401);
    const body = Buffer.from(await c.req.arrayBuffer()).toString("utf8");
    const digest = createHash("sha256").update(`${timestamp}.${body}`).digest();
    const verifier = createVerify("RSA-SHA256");
    verifier.update(digest);
    if (!verifier.verify(webhookKey, Buffer.from(base64Signature, "base64"))) {
      return c.json({ code: "unauthorized" }, 401);
    }
  });
}
