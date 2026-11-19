import { captureException } from "@sentry/node";

import { PHYSICAL_SIGNATURE_PRODUCT_ID } from "@exactly/common/panda";

import { home, type Tenant } from "./panda";
import { cards } from "../database/schema";

import type createPanda from "./panda";
import type * as schema from "../database/schema";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

export default async function issueCard({
  credentialId,
  database,
  details,
  holder,
  idempotencyKey,
  known = [],
  panda,
  productId,
  shipping,
  source,
  tenant = home(),
}: {
  credentialId: string;
  database: NodePgDatabase<typeof schema>;
  details: () => Details | Promise<Details>;
  holder: string;
  idempotencyKey?: string;
  known?: readonly string[];
  panda: ReturnType<ReturnType<typeof createPanda>["program"]>;
  productId: Parameters<ReturnType<typeof createPanda>["createCard"]>[1];
  shipping?: Parameters<ReturnType<typeof createPanda>["createCard"]>[6];
  source?: null | string;
  tenant?: Tenant;
}) {
  const card = await panda
    .getCards(holder)
    .then((pandaCards) =>
      pandaCards.find(
        ({ id, status, type }) =>
          status === (productId === PHYSICAL_SIGNATURE_PRODUCT_ID ? "notActivated" : "active") &&
          type === (productId === PHYSICAL_SIGNATURE_PRODUCT_ID ? "physical" : "virtual") &&
          !known.includes(id),
      ),
    )
    .then(async (orphan) => {
      if (orphan) {
        captureException(new Error("orphan card adopted"), {
          level: "warning",
          fingerprint: ["orphan-card-adopted"],
          extra: { credentialId, pandaId: holder, cardId: orphan.id },
        });
        const { limit } = await details();
        if (limit !== undefined) {
          await panda.updateCard({ id: orphan.id, limit: { amount: limit, frequency: "per7DayPeriod" } });
        }
        return orphan;
      }
      const { limit, name } = await details();
      return panda.createCard(holder, productId, limit, idempotencyKey, source, await name(), shipping);
    });
  await database.insert(cards).values([
    {
      id: card.id,
      credentialId,
      tenant,
      lastFour: card.last4,
      status: productId === PHYSICAL_SIGNATURE_PRODUCT_ID ? "FROZEN" : "ACTIVE",
      productId,
    },
  ]);
  return card;
}

type Details = { limit?: number; name: () => Promise<string | undefined> | string | undefined };
