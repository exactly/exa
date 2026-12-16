import { parse } from "valibot";
import { zeroAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { business } from "@exactly/common/tenants";
import { Address } from "@exactly/common/validation";

import createSegment, { tenant } from "../../utils/segment";

const identify = vi.hoisted(() => vi.fn());

vi.mock("@segment/analytics-node", () => ({
  Analytics: class {
    identify = identify;
    on = vi.fn();
  },
}));

const segment = createSegment("segment");

describe("identify", () => {
  let account: Address;

  beforeEach(() => {
    identify.mockClear();
    account = parse(Address, privateKeyToAccount(generatePrivateKey()).address);
  });

  it("tags business accounts with the tenant", () => {
    segment.identify(account, business);

    expect(identify).toHaveBeenCalledExactlyOnceWith({ userId: account, traits: { tenant: "business" } });
  });

  it("identifies personal accounts with the personal tenant", () => {
    segment.identify(account, parse(Address, zeroAddress));

    expect(identify).toHaveBeenCalledExactlyOnceWith({ userId: account, traits: { tenant: "personal" } });
  });
});

describe("tenant", () => {
  it.each([
    [business, "business"],
    [business.toLowerCase(), "business"],
    [zeroAddress, "personal"],
  ])("maps salt %s to %s", (salt, expected) => {
    expect(tenant(salt)).toBe(expected);
  });
});
