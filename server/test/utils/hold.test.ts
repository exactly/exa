import "../mocks/segment";

import { eq } from "drizzle-orm";
import { padHex, zeroHash } from "viem";
import { generatePrivateKey, privateKeyToAddress } from "viem/accounts";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import deriveAddress from "@exactly/common/deriveAddress";
import { exaAccountFactoryAddress } from "@exactly/common/generated/chain";

import database, { cards, credentials } from "../../database";
import { heldSince, hold } from "../../utils/hold";
import createSegment from "../../utils/segment";

const segment = createSegment("segment");
const accounts = new Map<string, string>();

beforeAll(async () => {
  const ids = ["hold-active", "hold-frozen", "hold-empty", "hold-pending", "hold-pending-empty"];
  for (const id of ids) {
    accounts.set(
      id,
      deriveAddress(exaAccountFactoryAddress, { x: padHex(privateKeyToAddress(generatePrivateKey())), y: zeroHash }),
    );
  }
  await database.insert(credentials).values(
    ids.map((id) => ({
      id,
      publicKey: new Uint8Array(32),
      account: accounts.get(id) ?? zeroHash,
      factory: exaAccountFactoryAddress,
    })),
  );
  await database.insert(cards).values([
    { id: "hold-active", credentialId: "hold-active", tenant: "OP", lastFour: "4242" },
    { id: "hold-frozen", credentialId: "hold-frozen", tenant: "OP", lastFour: "4243", status: "FROZEN" },
    { id: "hold-pending", credentialId: "hold-pending", tenant: "OP", lastFour: "4244" },
  ]);
});

afterEach(() => vi.clearAllMocks());

describe("hold", () => {
  it.each(["active", "frozen"])("holds a %s card", async (state) => {
    const id = `hold-${state}`;
    const readAt = performance.now();

    await expect(hold({ database, segment }, id)).resolves.toStrictEqual([{ id }]);

    expect(heldSince(id, readAt)).toBe(true);
    await expect(status(id)).resolves.toBe("HELD");
    expect(segment.track).toHaveBeenCalledExactlyOnceWith({
      userId: accounts.get(id),
      event: "CardHeld",
      properties: { source: null },
    });
  });

  it("leaves a credential without cards unmarked", async () => {
    const readAt = performance.now();

    await expect(hold({ database, segment }, "hold-empty")).resolves.toStrictEqual([]);

    expect(heldSince("hold-empty", readAt)).toBe(false);
    expect(segment.track).not.toHaveBeenCalled();
  });

  it("leaves a credential unmarked when the hold fails", async () => {
    const readAt = performance.now();
    vi.spyOn(database.query.credentials, "findFirst").mockRejectedValueOnce(new Error("database"));

    await expect(hold({ database, segment }, "hold-failed")).rejects.toThrow("database");

    expect(heldSince("hold-failed", readAt)).toBe(false);
    expect(segment.track).not.toHaveBeenCalled();
  });

  it("stays held while a hold is pending", async () => {
    const gate = delayLookup();

    const pending = hold({ database, segment }, "hold-pending");

    expect(heldSince("hold-pending", performance.now() + 1)).toBe(true);
    await expect(status("hold-pending")).resolves.toBe("ACTIVE");

    gate.resolve(null);

    await expect(pending).resolves.toStrictEqual([{ id: "hold-pending" }]);
    await expect(status("hold-pending")).resolves.toBe("HELD");
    expect(segment.track).toHaveBeenCalledExactlyOnceWith({
      userId: accounts.get("hold-pending"),
      event: "CardHeld",
      properties: { source: null },
    });
  });

  it("leaves a credential unmarked when a pending hold moves no card", async () => {
    const gate = delayLookup();

    const pending = hold({ database, segment }, "hold-pending-empty");

    expect(heldSince("hold-pending-empty", performance.now() + 1)).toBe(true);

    gate.resolve(null);

    await expect(pending).resolves.toStrictEqual([]);
    expect(heldSince("hold-pending-empty", performance.now() + 1)).toBe(false);
    expect(segment.track).not.toHaveBeenCalled();
  });
});

function delayLookup() {
  const gate = Promise.withResolvers<null>();
  const findFirst = database.query.credentials.findFirst.bind(database.query.credentials);
  vi.spyOn(database.query.credentials, "findFirst").mockImplementationOnce((async (
    config: Parameters<typeof findFirst>[0],
  ) => {
    await gate.promise;
    return findFirst(config);
  }) as never);
  return gate;
}

async function status(id: string) {
  const card = await database.query.cards.findFirst({ columns: { status: true }, where: eq(cards.id, id) });
  return card?.status;
}
