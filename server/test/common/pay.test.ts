import { describe, expect, it } from "vitest";

import parsePay from "@exactly/common/pay";

describe("pay", () => {
  it("parses the currency, merchant, country and amount of an emv qr", () => {
    expect(parsePay("000201530303254071500.505802AR5912Ricardo Fort6304F1C9")).toStrictEqual({
      currency: "ARS",
      currencyCode: "032",
      merchant: "Ricardo Fort",
      country: "AR",
      amount: "1500.50",
      open: false,
    });
  });

  it.each([
    ["a zero amount", "0002015303986540105802BR630408C0"],
    ["a zero amount with decimals", "000201530398654040.005802BR63048785"],
    ["an amount in exponent notation", "000201530398654031e35802BR63045383"],
    ["a negative amount", "00020153039865402-55802BR6304D3AF"],
  ])("leaves out %s", (_, code) => {
    expect(parsePay(code)).toStrictEqual({
      currency: "BRL",
      currencyCode: "986",
      merchant: undefined,
      country: "BR",
      amount: undefined,
      open: false,
    });
  });

  it.each([
    ["an unknown currency", "00020153039995802XX6304B8E9", "999", "XX"],
    ["no currency", "0002015802AR63041F34", undefined, "AR"],
  ])("parses a qr with %s without currency", (_, code, currencyCode, country) => {
    expect(parsePay(code)).toStrictEqual({
      currency: undefined,
      currencyCode,
      merchant: undefined,
      country,
      amount: undefined,
      open: true,
    });
  });

  it.each([
    ["a non emv payload", "qr3"],
    ["a wrong checksum", "00020153030325802AR6304FFFF"],
    ["a payload after the checksum", "00020153030325802AR6304252E5802AR"],
  ])("rejects %s", (_, code) => {
    expect(parsePay(code)).toBeUndefined();
  });
});
