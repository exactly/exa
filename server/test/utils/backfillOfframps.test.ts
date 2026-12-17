import "../mocks/sentry";

import { inArray } from "drizzle-orm";
import { hexToBytes, padHex, zeroHash } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import deriveAddress from "@exactly/common/deriveAddress";
import { exaAccountFactoryAddress } from "@exactly/common/generated/chain";

import database, { credentials, transactions } from "../../database";
import backfillOfframps from "../../utils/backfillOfframps";

import type createBridge from "../../utils/ramps/bridge";

type Bridge = ReturnType<typeof createBridge>;
type Transfer = Awaited<ReturnType<Bridge["getTemplateTransfers"]>>[number];

describe("backfill offramps", () => {
  const deposit = padHex("0xabc", { size: 32 });
  const other = padHex("0xdef", { size: 32 });
  const ids = ["tr_backfill_paid", "tr_backfill_returned", "tr_backfill_pending", "tr_backfill_kept"];
  const getStaticTemplates = vi.fn<Bridge["getStaticTemplates"]>();
  const getTemplateTransfers = vi.fn<Bridge["getTemplateTransfers"]>();
  const bridge = { getStaticTemplates, getTemplateTransfers };
  const wait = vi.fn<(attempt: number) => Promise<void>>(() => Promise.resolve());

  beforeAll(async () => {
    const owners = [padHex("0xbac1"), padHex("0xbac2")].map((key) => privateKeyToAddress(key));
    await database.insert(credentials).values(
      owners.map((owner, index) => ({
        id: `backfill-${index}`,
        publicKey: new Uint8Array(hexToBytes(owner)),
        account: deriveAddress(exaAccountFactoryAddress, { x: padHex(owner), y: zeroHash }),
        factory: exaAccountFactoryAddress,
        bridgeId: `backfill-customer-${index}`,
      })),
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await database.delete(transactions).where(inArray(transactions.id, ids));
  });

  function recorded() {
    return database.query.transactions.findMany({
      columns: { id: true, credentialId: true, hashes: true, payload: true },
      where: inArray(transactions.id, ids),
      orderBy: transactions.id,
    });
  }

  function stub() {
    getStaticTemplates.mockResolvedValue([template("tpl_bank", "ext_123"), template("tpl_wallet")]);
    getTemplateTransfers.mockResolvedValue([
      transfer("tr_backfill_paid", "payment_processed", { final_amount: "2.55", source_tx_hash: deposit }, "eur"),
      transfer("tr_backfill_returned", "returned", {
        final_amount: "0",
        source_tx_hash: `0x${other.slice(2).toUpperCase()}`,
      }),
      transfer("tr_backfill_pending", "awaiting_funds", { final_amount: "0" }),
    ]);
  }

  it("counts the cash-outs with a deposit without recording them on a dry run", async () => {
    stub();

    await expect(
      backfillOfframps(bridge, [{ bridgeId: "backfill-customer-0", credentialId: "backfill-0" }], false, wait),
    ).resolves.toStrictEqual({ customers: 1, found: 2, recorded: 0, failed: [] });

    await expect(recorded()).resolves.toStrictEqual([]);
    expect(getStaticTemplates).toHaveBeenCalledExactlyOnceWith("backfill-customer-0");
    expect(getTemplateTransfers).toHaveBeenCalledExactlyOnceWith("tpl_bank");
    expect(wait).not.toHaveBeenCalled();
  });

  it("records the cash-outs with a deposit and only adds the hash to rows already there", async () => {
    stub();
    getTemplateTransfers.mockResolvedValueOnce([
      transfer("tr_backfill_paid", "payment_processed", { final_amount: "2.55", source_tx_hash: deposit }, "eur"),
      transfer("tr_backfill_returned", "returned", {
        final_amount: "0",
        source_tx_hash: `0x${other.slice(2).toUpperCase()}`,
      }),
      transfer("tr_backfill_pending", "awaiting_funds", { final_amount: "0" }),
      transfer("tr_backfill_kept", "payment_processed", { final_amount: "9", source_tx_hash: deposit }),
    ]);
    const kept = { type: "offramp", provider: "bridge", status: "CANCELLED", currency: "USD" };
    await database
      .insert(transactions)
      .values({ id: "tr_backfill_kept", credentialId: "backfill-0", hashes: [], payload: kept });

    await expect(
      backfillOfframps(
        bridge,
        [
          { bridgeId: "backfill-customer-0", credentialId: "backfill-0" },
          { bridgeId: "backfill-customer-1", credentialId: "backfill-1" },
        ],
        true,
        wait,
      ),
    ).resolves.toStrictEqual({ customers: 2, found: 5, recorded: 3, failed: [] });

    await expect(recorded()).resolves.toStrictEqual([
      { id: "tr_backfill_kept", credentialId: "backfill-0", hashes: [deposit], payload: kept },
      {
        id: "tr_backfill_paid",
        credentialId: "backfill-0",
        hashes: [deposit],
        payload: { type: "offramp", provider: "bridge", status: "COMPLETED", currency: "EUR", amount: 2.55 },
      },
      {
        id: "tr_backfill_returned",
        credentialId: "backfill-0",
        hashes: [other],
        payload: { type: "offramp", provider: "bridge", status: "CANCELLED", currency: "USD" },
      },
    ]);
    expect(wait).not.toHaveBeenCalled();
  });

  it("skips the insert for a customer without cash-outs", async () => {
    getStaticTemplates.mockResolvedValue([template("tpl_wallet")]);
    const insert = vi.spyOn(database, "insert");

    await expect(
      backfillOfframps(bridge, [{ bridgeId: "backfill-customer-0", credentialId: "backfill-0" }], true, wait),
    ).resolves.toStrictEqual({ customers: 1, found: 0, recorded: 0, failed: [] });

    expect(getTemplateTransfers).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    await expect(recorded()).resolves.toStrictEqual([]);
  });

  it("retries a failed read and a failed write", async () => {
    stub();
    const error = new Error("bridge down");
    getStaticTemplates.mockRejectedValueOnce(error).mockRejectedValueOnce(error);
    const insert = database.insert.bind(database);
    vi.spyOn(database, "insert")
      .mockReturnValueOnce({
        values: () => ({ onConflictDoUpdate: () => ({ returning: () => Promise.reject(error) }) }),
      } as never)
      .mockImplementation(insert);

    await expect(
      backfillOfframps(bridge, [{ bridgeId: "backfill-customer-0", credentialId: "backfill-0" }], true, wait),
    ).resolves.toStrictEqual({ customers: 1, found: 2, recorded: 2, failed: [] });

    expect(getStaticTemplates).toHaveBeenCalledTimes(3);
    expect(wait.mock.calls).toStrictEqual([[1], [2], [1]]);
    await expect(recorded()).resolves.toStrictEqual([
      {
        id: "tr_backfill_paid",
        credentialId: "backfill-0",
        hashes: [deposit],
        payload: { type: "offramp", provider: "bridge", status: "COMPLETED", currency: "EUR", amount: 2.55 },
      },
      {
        id: "tr_backfill_returned",
        credentialId: "backfill-0",
        hashes: [other],
        payload: { type: "offramp", provider: "bridge", status: "CANCELLED", currency: "USD" },
      },
    ]);
  });

  it("lists a customer it can't finish and goes on with the next", async () => {
    stub();
    const error = new Error("bridge down");
    getStaticTemplates.mockRejectedValueOnce(error);
    getStaticTemplates.mockRejectedValueOnce(error);
    getStaticTemplates.mockRejectedValueOnce(error);
    getStaticTemplates.mockRejectedValueOnce(error);
    getStaticTemplates.mockRejectedValueOnce(error);

    await expect(
      backfillOfframps(
        bridge,
        [
          { bridgeId: "backfill-customer-0", credentialId: "backfill-0" },
          { bridgeId: "backfill-customer-1", credentialId: "backfill-1" },
        ],
        true,
        wait,
      ),
    ).resolves.toStrictEqual({ customers: 2, found: 2, recorded: 2, failed: [{ credentialId: "backfill-0", error }] });

    expect(getStaticTemplates.mock.calls).toStrictEqual([
      ...Array.from({ length: 5 }, () => ["backfill-customer-0"]),
      ["backfill-customer-1"],
    ]);
    expect(wait.mock.calls).toStrictEqual([[1], [2], [3], [4]]);
    await expect(recorded()).resolves.toStrictEqual([
      {
        id: "tr_backfill_paid",
        credentialId: "backfill-1",
        hashes: [deposit],
        payload: { type: "offramp", provider: "bridge", status: "COMPLETED", currency: "EUR", amount: 2.55 },
      },
      {
        id: "tr_backfill_returned",
        credentialId: "backfill-1",
        hashes: [other],
        payload: { type: "offramp", provider: "bridge", status: "CANCELLED", currency: "USD" },
      },
    ]);
  });
});

function template(id: string, externalAccountId?: string) {
  return { id, destination: { currency: "usd", external_account_id: externalAccountId } } as Transfer;
}

function transfer(id: string, state: string, receipt?: Transfer["receipt"], currency = "usd") {
  return { id, state, destination: { currency }, receipt } as Transfer;
}
