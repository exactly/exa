import { captureException } from "@sentry/node";
import { and, eq } from "drizzle-orm";
import { parse } from "valibot";

import { isBase } from "@exactly/common/generated/chain";

import { emitLatest } from "./events";
import { ProductId } from "./panda";
import { cards } from "../database/schema";

import type createPanda from "./panda";
import type * as schema from "../database/schema";
import type { Address } from "@exactly/common/validation";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";

export default function publishCard(
  database: NodePgDatabase<typeof schema>,
  redis: Redis,
  panda: Pick<ReturnType<typeof createPanda>, "getCard">,
  account: Address,
  cardId: string,
  issued?: Awaited<ReturnType<ReturnType<typeof createPanda>["getCard"]>>,
) {
  emitLatest(redis, account, "card", cardId, async () => {
    const card = await database.query.cards.findFirst({
      columns: { mode: true, productId: true, status: true },
      where: and(eq(cards.id, cardId), eq(cards.tenant, isBase ? "BASE" : "OP")),
    });
    if (!card) return;
    const { expirationMonth, expirationYear, limit, status } = issued ?? (await panda.getCard(cardId));
    return {
      cardId,
      expirationMonth,
      expirationYear,
      limit,
      mode: card.mode,
      productId: parse(ProductId, card.productId),
      status: status === "canceled" ? "DELETED" : card.status,
    };
  }).catch((error: unknown) => captureException(error, { level: "error" }));
}
