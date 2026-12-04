import { vValidator } from "@hono/valibot-validator";
import { captureEvent, captureException, setUser } from "@sentry/core";
import createDebug from "debug";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { validator } from "hono/validator";
import { v5 } from "uuid";
import {
  boolean,
  fallback,
  literal,
  nullish,
  number,
  object,
  optional,
  picklist,
  pipe,
  safeParse,
  startsWith,
  string,
  transform,
  unknown,
  variant,
  type InferInput,
} from "valibot";

import { Address } from "@exactly/common/validation";

import { credentials } from "../database/schema";
import t, { f } from "../i18n";
import {
  classify,
  ErrorCodes,
  Exchange,
  findOperation,
  OrderStatus,
  SyntheticStatus,
  UserStatus,
  WithdrawStatus,
} from "../utils/ramps/manteca";
import { eventTime, ramp } from "../utils/sardine";
import validatorHook from "../utils/validatorHook";
import verifySignature from "../utils/verifySignature";

import type * as schema from "../database/schema";
import type createOnesignal from "../utils/onesignal";
import type createManteca from "../utils/ramps/manteca";
import type createSardine from "../utils/sardine";
import type createSegment from "../utils/segment";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

const debug = createDebug("exa:manteca");
Object.assign(debug, { inspectOpts: { depth: undefined } });

const DepositDetectedData = object({
  id: string(),
  asset: string(),
  amount: string(),
  userExternalId: string(),
  userNumberId: string(),
  userLegalId: string(),
  network: string(),
});

const Payload = variant("event", [
  object({ event: literal("DEPOSIT_DETECTED"), data: DepositDetectedData }),
  object({ event: literal("USER_ONBOARDING_UPDATE"), data: unknown() }),
  object({
    event: literal("USER_CRIPTO_STATUS_UPDATE"), // cspell:ignore CRIPTO
    data: pipe(
      object({
        id: string(),
        externalId: optional(string()),
        exchange: string(),
        status: string(),
      }),
      transform((user) => ({ ...user, userExternalId: user.externalId })),
    ),
  }),
  object({ event: literal("USER_STATUS_UPDATE"), data: unknown() }),
  object({
    event: literal("WITHDRAW_STATUS_UPDATE"),
    data: object({
      id: string(),
      externalId: optional(string()),
      asset: string(),
      amount: string(),
      userExternalId: string(),
      status: picklist(WithdrawStatus),
      userNumberId: string(),
      destination: Address,
    }),
  }),
  object({
    event: literal("WITHDRAW_STATUS_UPDATE"),
    data: object({
      id: string(),
      externalId: optional(string()),
      asset: string(),
      amount: string(),
      userExternalId: optional(
        pipe(
          string(),
          startsWith("Exactly-"),
          transform(() => undefined),
        ),
      ),
      status: picklist(WithdrawStatus),
    }),
  }),
  object({
    event: literal("ORDER_STATUS_UPDATE"),
    data: object({
      id: string(),
      against: string(),
      asset: string(),
      assetAmount: string(),
      effectivePrice: string(),
      exchange: string(),
      status: picklist(OrderStatus),
      updatedAt: optional(unknown()),
      userExternalId: string(),
      userNumberId: string(),
    }),
  }),
  object({
    event: literal("COMPLIANCE_NOTICE"),
    data: variant("type", [
      object({
        type: literal("CLOSE_TO_OPERATION_LIMIT"),
        exchange: string(),
        legalId: string(),
        message: string(),
        payload: object({ limit: number(), operatedAmount: number(), timeframe: string() }),
      }),
      object({
        type: literal("OPERATION_LIMIT_UPDATED"),
        exchange: string(),
        message: string(),
        payload: object({
          expirationTime: string(),
          limitAction: string(),
          timeframe: string(),
          updateReason: string(),
        }),
      }),
      object({
        type: literal("USER_BLOCKED"),
        exchange: nullish(string()),
        payload: object({ platform: string(), expirationDate: nullish(string()) }),
      }),
      object({ type: literal("USER_UNBLOCKED"), exchange: nullish(string()), payload: object({ platform: string() }) }),
      object({ type: string(), exchange: nullish(string()) }),
    ]),
  }),
  object({
    event: literal("PAYMENT_REFUND"),
    data: object({
      amount: string(),
      amountToRefund: optional(string()),
      asset: string(),
      assetToRefund: optional(string()),
      partial: boolean(),
      paymentExternalId: optional(string()),
      paymentNumberId: string(),
      refundId: optional(string()),
      refundReason: string(),
      refundedAt: string(),
      userId: string(),
      userNumberId: string(),
    }),
  }),
  object({
    event: literal("SYNTHETIC_STATUS_UPDATE"),
    data: object({
      id: string(),
      externalId: optional(string()),
      status: picklist(SyntheticStatus),
      type: string(),
    }),
  }),
  object({
    event: literal("SYSTEM_NOTICE"),
    data: fallback(
      object({
        type: fallback(nullish(string()), null),
        entityType: fallback(nullish(string()), null),
        entity: fallback(
          nullish(object({ id: nullish(string()), externalId: nullish(string()), userExternalId: nullish(string()) })),
          null,
        ),
      }),
      { type: null, entityType: null, entity: null },
    ),
  }),
]);

export default function hook({
  database,
  manteca,
  mantecaWebhookKey,
  onesignal,
  sardine,
  segment,
}: {
  database: NodePgDatabase<typeof schema>;
  manteca: ReturnType<typeof createManteca>;
  mantecaWebhookKey: string;
  onesignal: ReturnType<typeof createOnesignal>;
  sardine: ReturnType<typeof createSardine>;
  segment: ReturnType<typeof createSegment>;
}) {
  const app = new Hono().post(
    "/",
    headerValidator(mantecaWebhookKey),
    vValidator("json", Payload, validatorHook({ code: "bad manteca", status: 200, debug })),
    async (c) => {
      const payload = c.req.valid("json");

      if (payload.event === "USER_STATUS_UPDATE") {
        return c.json({ code: "deprecated" }, 200);
      }

      if (payload.event === "USER_ONBOARDING_UPDATE") return c.json({ code: "ok" }, 200);

      if (payload.event === "SYSTEM_NOTICE") {
        captureEvent({
          message: "MantecaSystemNotice",
          level: "info",
          fingerprint: ["{{ default }}", String(payload.data.type)],
          contexts: { details: payload.data },
        });
        return c.json({ code: "ok" }, 200);
      }

      if (payload.event === "COMPLIANCE_NOTICE") {
        // TODO evaluate send a push notification
        captureEvent({
          message: "MantecaComplianceNotice",
          level: "info",
          fingerprint: ["{{ default }}", payload.data.type],
          contexts: {
            details: {
              type: payload.data.type,
              ...("exchange" in payload.data && payload.data.exchange && { exchange: payload.data.exchange }),
              ...("payload" in payload.data && payload.data.payload),
            },
          },
        });
        return c.json({ code: "ok" }, 200);
      }

      if (payload.event === "PAYMENT_REFUND") {
        const operation = await findOperation(payload.data.paymentExternalId).catch((error: unknown) => {
          captureException(error, { level: "warning" });
        });
        if (operation) setUser({ id: operation.sender });
        captureEvent({ message: "MantecaPaymentRefund", level: "error", contexts: { details: payload.data } });
        return c.json({ code: "ok" }, 200);
      }

      if (payload.event === "SYNTHETIC_STATUS_UPDATE") {
        const operation = await findOperation(payload.data.externalId).catch((error: unknown) => {
          captureException(error, { level: "warning" });
        });
        if (operation) setUser({ id: operation.sender });
        captureEvent({ message: "MantecaSyntheticStatusUpdate", level: "info", contexts: { details: payload.data } });
        return c.json({ code: "ok" }, 200);
      }

      if (payload.event === "WITHDRAW_STATUS_UPDATE" && payload.data.externalId?.startsWith("refund-")) {
        if (payload.data.status === "CANCELLED") {
          const userOpHash = payload.data.externalId.slice("refund-".length);
          const operation = await findOperation(userOpHash).catch((error: unknown) => {
            captureException(error, { level: "warning" });
          });
          if (operation) setUser({ id: operation.sender });
          captureEvent({
            message: "pay refund cancelled",
            level: "error",
            tags: { userOpHash },
            contexts: {
              refund: {
                userOpHash,
                withdraw: payload.data.id,
                amount: payload.data.amount,
              },
            },
          });
        }
        return c.json({ code: "ok" }, 200);
      }

      if (payload.data.userExternalId === undefined) {
        captureException(new Error("invalid account address"), {
          level: "error",
          contexts: { details: { event: payload.event, ...payload.data } },
        });
        return c.json({ code: "invalid account address" }, 200);
      }

      const rawAccount = `0x${payload.data.userExternalId}`;
      const result = safeParse(Address, rawAccount);
      if (!result.success) {
        captureException(new Error("invalid account address"), {
          level: "error",
          contexts: { details: { rawAccount } },
        });
        return c.json({ code: "invalid account address" }, 200);
      }
      const account = result.output;
      setUser({ id: account });

      const credential = await database.query.credentials.findFirst({
        columns: { id: true, account: true, source: true },
        where: eq(credentials.account, account),
      });
      if (!credential) {
        captureException(new Error("credential not found"), { level: "error", contexts: { details: { account } } });
        return c.json({ code: "credential not found" }, 200);
      }

      switch (payload.event) {
        case "DEPOSIT_DETECTED":
          await handleDepositDetected(payload.data, account, manteca, onesignal);
          return c.json({ code: "ok" }, 200);
        case "ORDER_STATUS_UPDATE":
          if (payload.data.status === "CANCELLED") {
            captureException(new Error("order cancelled"), { level: "error", contexts: { details: { account } } });
            await manteca.convertBalanceToUsdc(payload.data.userNumberId, payload.data.against);
            return c.json({ code: "ok" }, 200);
          }
          if (payload.data.status === "COMPLETED") {
            sardine
              .customer(
                ramp("manteca", "onramp", {
                  account,
                  credentialId: credential.id,
                  id: payload.data.id,
                  usdc: Number(payload.data.assetAmount),
                  fiat: {
                    amount: Number(payload.data.assetAmount) * Number(payload.data.effectivePrice),
                    currency: payload.data.against,
                  },
                  at: eventTime(payload.data.updatedAt),
                }),
              )
              .catch((error: unknown) => captureException(error, { level: "error" }));
            segment.track({
              userId: account,
              event: "Onramp",
              properties: {
                currency: payload.data.against,
                amount: Number(payload.data.assetAmount) * Number(payload.data.effectivePrice),
                provider: "manteca",
                source: credential.source,
                usdcAmount: Number(payload.data.assetAmount),
              },
            });
            await manteca.withdrawBalance(payload.data.userNumberId, payload.data.asset, account);
            return c.json({ code: "ok" }, 200);
          }
          return c.json({ code: "ok" }, 200);
        case "WITHDRAW_STATUS_UPDATE":
          if (payload.data.status === "CANCELLED") {
            await manteca.withdrawBalance(payload.data.userNumberId, payload.data.asset, account);
            return c.json({ code: "ok" }, 200);
          }
          return c.json({ code: "ok" }, 200);
        case "USER_CRIPTO_STATUS_UPDATE": // cspell:ignore CRIPTO
          if (classify("user", UserStatus, payload.data.status, "UNKNOWN") === "ACTIVE") {
            const id = v5(`https://exact.ly/manteca-user/${payload.data.id}/active`, v5.URL);
            segment.track({
              messageId: id,
              userId: account,
              event: "RampAccount",
              properties: { provider: "manteca", source: credential.source },
            });
            if (classify("exchange", Exchange, payload.data.exchange, "UNKNOWN") !== "BRAZIL") {
              onesignal
                .sendPushNotification({
                  userId: credential.account,
                  headings: t("Fiat onramp activated"),
                  contents: t("Your fiat onramp account has been activated"),
                  idempotencyKey: id,
                })
                .catch((error: unknown) => captureException(error, { level: "error" }));
            }
          }
          return c.json({ code: "ok" }, 200);
      }
    },
  );
  return { app, ready: Promise.resolve() };
}

async function handleDepositDetected(
  data: InferInput<typeof DepositDetectedData>,
  account: Address,
  manteca: ReturnType<typeof createManteca>,
  onesignal: ReturnType<typeof createOnesignal>,
) {
  switch (rampDirection(data.asset)) {
    case "offramp":
      break;
    case "onramp":
      await manteca
        .convertBalanceToUsdc(data.userNumberId, data.asset)
        .then(() => {
          onesignal
            .sendPushNotification({
              userId: account,
              headings: t("Deposited funds"),
              contents: t("{{amount}} {{asset}} deposited", { amount: f(data.amount), asset: data.asset }),
              idempotencyKey: v5(`https://exact.ly/manteca-deposit/${data.id}`, v5.URL),
            })
            .catch((error: unknown) => captureException(error, { level: "error" }));
        })
        .catch((error: unknown) => {
          if (error instanceof Error && error.message.includes(ErrorCodes.INVALID_ORDER_SIZE)) {
            // TODO send a push notification to the user
            captureEvent({ message: "MantecaInvalidOrderSize", level: "error", contexts: { data } });
            return;
          }
          throw error;
        });
  }
}

function rampDirection(asset: string): "offramp" | "onramp" {
  switch (asset) {
    case "USDC":
      return "offramp";
    default:
      return "onramp";
  }
}

function headerValidator(signingKey: string) {
  return validator("header", async ({ "md-webhook-signature": signature }, c) => {
    const payload = await c.req.arrayBuffer();
    if (verifySignature({ signature, signingKey, payload })) return;
    return c.json({ code: "unauthorized", legacy: "unauthorized" }, 401);
  });
}
