import "../mocks/sentry";

import { captureEvent, captureException } from "@sentry/core";
import { padHex } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { forget, heldKey, hold, release } from "../../utils/ramps/held";
import createManteca from "../../utils/ramps/manteca";
import redis from "../../utils/redis";
import ServiceError from "../../utils/ServiceError";

import type { Address } from "@exactly/common/validation";

vi.mock("@sentry/core", { spy: true });

const account = padHex("0x4e1d", { size: 20 }) as Address;
const manteca = createManteca("manteca", "https://manteca.test");
const deposit = { amount: "1000", asset: "ARS", id: "deposit-1", userNumberId: "456" };
const order = { amount: "250", asset: "BRL", id: "order-2", userNumberId: "456" };

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(captureException).mockClear();
  vi.mocked(captureEvent).mockClear();
  await redis.del(heldKey(account));
});

afterEach(async () => {
  await redis.del(heldKey(account));
});

describe("held manteca balances", () => {
  it("keeps each hold with its amount for thirty days", async () => {
    await hold(redis, account, deposit);

    await expect(redis.hgetall(heldKey(account))).resolves.toStrictEqual({
      "deposit-1": JSON.stringify({ amount: "1000", asset: "ARS", userNumberId: "456" }),
    });
    await expect(redis.ttl(heldKey(account))).resolves.toBe(30 * 24 * 60 * 60);
  });

  it("forgets the holds of an asset converted by a later deposit", async () => {
    await hold(redis, account, deposit);
    await hold(redis, account, order);

    await forget(redis, account, "ARS");

    await expect(redis.hgetall(heldKey(account))).resolves.toStrictEqual({
      "order-2": JSON.stringify({ amount: "250", asset: "BRL", userNumberId: "456" }),
    });
  });

  it("does nothing without a hold", async () => {
    const convert = vi.spyOn(manteca, "convertBalanceToUsdc");

    await release(redis, manteca, account);

    expect(convert).not.toHaveBeenCalled();
  });

  it.each([
    ["converts", () => Promise.resolve()],
    ["finds it below the minimum", () => Promise.reject(new Error("invalid order size"))],
  ])("releases a hold once manteca %s", async (_, outcome) => {
    await hold(redis, account, deposit);
    await hold(redis, account, order);
    const convert = vi.spyOn(manteca, "convertBalanceToUsdc").mockImplementation(outcome);

    await release(redis, manteca, account);

    expect(convert.mock.calls).toStrictEqual([
      ["456", "ARS", { skipEmpty: true, upTo: "1000" }],
      ["456", "BRL", { skipEmpty: true, upTo: "250" }],
    ]);
    await expect(redis.hgetall(heldKey(account))).resolves.toStrictEqual({});
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["blocked uif", new Error("blocked uif")],
    ["user needs extra doc", new Error("user needs extra doc")],
    ["no funds", new ServiceError("Manteca", 400, JSON.stringify({ internalStatus: "NO_FUNDS" }))],
  ])("keeps the hold while manteca answers %s", async (_, error) => {
    await hold(redis, account, deposit);
    vi.spyOn(manteca, "convertBalanceToUsdc").mockRejectedValueOnce(error);

    await release(redis, manteca, account);

    await expect(redis.hgetall(heldKey(account))).resolves.toHaveProperty("deposit-1");
    expect(captureException).not.toHaveBeenCalled();
  });

  it("reports an unexpected failure and keeps the hold", async () => {
    await hold(redis, account, deposit);
    const error = new ServiceError("Manteca", 500, "boom");
    vi.spyOn(manteca, "convertBalanceToUsdc").mockRejectedValueOnce(error);

    await release(redis, manteca, account);

    await expect(redis.hgetall(heldKey(account))).resolves.toHaveProperty("deposit-1");
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
      level: "error",
      fingerprint: ["manteca-held-release"],
      contexts: { held: { account, asset: "ARS", ids: ["deposit-1"] } },
    });
  });

  it("lets one of two overlapping releases convert a hold", async () => {
    await hold(redis, account, deposit);
    const convert = vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();

    await Promise.all([release(redis, manteca, account), release(redis, manteca, account)]);

    expect(convert).toHaveBeenCalledExactlyOnceWith("456", "ARS", { skipEmpty: true, upTo: "1000" });
    await expect(redis.hgetall(heldKey(account))).resolves.toStrictEqual({});
  });

  it("keeps the hold on a rejection that is not an error", async () => {
    await hold(redis, account, deposit);
    vi.spyOn(manteca, "convertBalanceToUsdc").mockRejectedValueOnce("boom");

    await release(redis, manteca, account);

    await expect(redis.hgetall(heldKey(account))).resolves.toHaveProperty("deposit-1");
    expect(captureException).toHaveBeenCalledOnce();
  });

  it("converts the holds of an asset in one order", async () => {
    await hold(redis, account, { ...deposit, amount: "1500" });
    await hold(redis, account, { ...deposit, amount: "500.5", id: "deposit-3" });
    const convert = vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();

    await release(redis, manteca, account);

    expect(convert).toHaveBeenCalledExactlyOnceWith("456", "ARS", { skipEmpty: true, upTo: "2000.5" });
    await expect(redis.hgetall(heldKey(account))).resolves.toStrictEqual({});
  });

  it("restores every hold of an asset that manteca refuses", async () => {
    await hold(redis, account, deposit);
    await hold(redis, account, { ...deposit, id: "deposit-3" });
    vi.spyOn(manteca, "convertBalanceToUsdc").mockRejectedValueOnce(new Error("blocked uif"));

    await release(redis, manteca, account);

    await expect(redis.hgetall(heldKey(account))).resolves.toStrictEqual({
      "deposit-1": JSON.stringify({ amount: "1000", asset: "ARS", userNumberId: "456" }),
      "deposit-3": JSON.stringify({ amount: "1000", asset: "ARS", userNumberId: "456" }),
    });
  });

  it.each([
    ["without an amount", undefined],
    ["with an unreadable amount", "1,5"],
  ])("converts the whole balance for a hold %s", async (_, amount) => {
    await hold(redis, account, deposit);
    await hold(redis, account, { asset: "ARS", id: "order-3", userNumberId: "456", ...(amount && { amount }) });
    const convert = vi.spyOn(manteca, "convertBalanceToUsdc").mockResolvedValue();

    await release(redis, manteca, account);

    expect(convert).toHaveBeenCalledExactlyOnceWith("456", "ARS", { skipEmpty: true });
  });

  it("goes on with the next asset when a restore fails", async () => {
    await hold(redis, account, deposit);
    await hold(redis, account, order);
    const convert = vi
      .spyOn(manteca, "convertBalanceToUsdc")
      .mockRejectedValueOnce(new Error("blocked uif"))
      .mockResolvedValueOnce();
    const error = new Error("connection lost");
    const multi = redis.multi.bind(redis);
    vi.spyOn(redis, "multi").mockImplementationOnce(() => {
      const pipeline = multi();
      vi.spyOn(pipeline, "exec").mockRejectedValueOnce(error);
      return pipeline;
    });

    await release(redis, manteca, account);

    expect(convert).toHaveBeenCalledTimes(2);
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
      level: "error",
      fingerprint: ["manteca-held-restore"],
      contexts: { held: { account, asset: "ARS", ids: ["deposit-1"] } },
    });
  });

  it("drops an unreadable hold", async () => {
    await redis.hset(heldKey(account), "deposit-3", "{"); // cspell:ignore hset
    const convert = vi.spyOn(manteca, "convertBalanceToUsdc");

    await release(redis, manteca, account);

    expect(convert).not.toHaveBeenCalled();
    await expect(redis.hgetall(heldKey(account))).resolves.toStrictEqual({});
  });
});

it("reports a hold released below the minimum", async () => {
  await hold(redis, account, deposit);
  vi.spyOn(manteca, "convertBalanceToUsdc").mockRejectedValueOnce(new Error("invalid order size"));
  vi.mocked(captureEvent).mockReturnValueOnce("");

  await release(redis, manteca, account);

  expect(captureEvent).toHaveBeenCalledExactlyOnceWith({
    message: "MantecaInvalidOrderSize",
    level: "error",
    contexts: { held: { asset: "ARS", ids: ["deposit-1"] } },
  });
});
