import { Hono } from "hono";
import { createHmac } from "node:crypto";
import { parse } from "valibot";
import { padHex } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";

import chain from "@exactly/common/generated/chain";
import { Address } from "@exactly/common/validation";

import createAlchemy, { activityChain, headerValidator } from "../../utils/alchemy";
import ServiceError from "../../utils/ServiceError";

const account = parse(Address, padHex("0xb0b", { size: 20 }));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("activity chain", () => {
  it("finds activity chains by alchemy network", () => {
    expect(["ANVIL", "ANVIL2", "OPT_MAINNET"].map((name) => activityChain(name)?.id)).toStrictEqual([
      31_337,
      1281,
      undefined,
    ]);
  });
});

describe("header validator", () => {
  it("checks each network with its own signing keys", async () => {
    const keys: Record<string, Set<string>> = { "10": new Set(["first", "second"]), "8453": new Set(["third"]) };
    const app = new Hono().post(
      "/",
      headerValidator((c) => keys[c.req.query("chain") ?? ""] ?? new Set()),
      (c) => c.text("ok"),
    );
    const statuses = await Promise.all(
      ["10", "8453"].flatMap((network) =>
        ["first", "second", "third"].map(async (key) => {
          const response = await app.request(`/?chain=${network}`, {
            method: "POST",
            headers: { "x-alchemy-signature": createHmac("sha256", key).update("body").digest("hex") },
            body: "body",
          });
          return response.status;
        }),
      ),
    );

    expect(statuses).toStrictEqual([200, 200, 401, 401, 401, 200]);
  });
});

describe("alchemy", () => {
  it("adds addresses to the active webhook", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));

    await createAlchemy("update-key").addWebhookAddresses("activity", [account]);

    expect(fetch).toHaveBeenCalledExactlyOnceWith("https://dashboard.alchemy.com/api/update-webhook-addresses", {
      body: JSON.stringify({ webhook_id: "activity", addresses_to_add: [account], addresses_to_remove: [] }),
      headers: { "Content-Type": "application/json", "X-Alchemy-Token": "update-key" },
      method: "PATCH",
    });
    expect(bodies()).toStrictEqual([{ webhook_id: "activity", addresses_to_add: [account], addresses_to_remove: [] }]);
  });

  it("ignores empty address updates", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));

    await createAlchemy("key").addWebhookAddresses("activity", []);

    expect(fetch).not.toHaveBeenCalled();
  });

  it("retries rate limits and server errors with exponential backoff", async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(new Response("{}"));

    const update = createAlchemy("key").addWebhookAddresses("activity", [account]);

    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(update).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("fails without retrying rejected client requests", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("activity failed", { status: 400 }));

    await expect(createAlchemy("key").addWebhookAddresses("activity", [account])).rejects.toBeInstanceOf(ServiceError);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(bodies()).toStrictEqual([{ webhook_id: "activity", addresses_to_add: [account], addresses_to_remove: [] }]);
  });

  it("does not retry unexpected failures", async () => {
    const error = new Error("unexpected failure");
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(error);

    await expect(createAlchemy("key").addWebhookAddresses("activity", [account])).rejects.toBe(error);

    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("fails after exhausting rate limit retries", async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      Promise.resolve(new Response("rate limited", { status: 429 })),
    );

    const update = createAlchemy("key").addWebhookAddresses("activity", [account]);
    const failure = update.catch((error: unknown) => error);
    await vi.runAllTimersAsync();

    await expect(failure).resolves.toMatchObject({ name: "Alchemy429", status: 429 });
    expect(fetch).toHaveBeenCalledTimes(7);
  });

  it("lists webhooks", async () => {
    const hooks = [
      webhook("inactive", chain.alchemyNetwork, false),
      webhook("other", "ETH_MAINNET"),
      { ...webhook("named", "ETH_MAINNET"), name: "activity:1" },
      { ...webhook("unnamed", "ETH_MAINNET"), name: "" },
      webhook("unknown", "BNB_TESTNET"),
      { ...webhook("mined"), webhook_type: "MINED_TRANSACTION" },
      { ...webhook("graphql"), name: "block:31337", webhook_type: "GRAPHQL" as const },
      webhook("activity"),
    ];
    vi.spyOn(globalThis, "fetch").mockImplementation(() => Promise.resolve(Response.json({ data: hooks })));
    const alchemy = createAlchemy("key");

    await expect(alchemy.getWebhooks()).resolves.toStrictEqual(hooks);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenNthCalledWith(1, "https://dashboard.alchemy.com/api/team-webhooks", {
      headers: { "Content-Type": "application/json", "X-Alchemy-Token": "key" },
    });
  });

  it("fails when alchemy cannot list webhooks", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(() => Promise.resolve(new Response("failed", { status: 500 })));

    await expect(createAlchemy("key").getWebhooks()).rejects.toBeInstanceOf(ServiceError);

    expect(fetch).toHaveBeenCalledTimes(11);
  });

  it("creates webhooks with explicit and compiled networks", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ data: webhook("explicit", "OPT_SEPOLIA") }))
      .mockResolvedValueOnce(Response.json({ data: webhook("default") }));
    const alchemy = createAlchemy("key");

    await alchemy.createWebhook({
      addresses: [],
      name: "activity:1",
      network: "OPT_SEPOLIA",
      webhook_type: "ADDRESS_ACTIVITY",
      webhook_url: "https://example.com/activity",
    });
    await alchemy.createWebhook({
      addresses: [],
      name: "activity:1",
      webhook_type: "ADDRESS_ACTIVITY",
      webhook_url: "https://example.com/activity",
    });

    expect(bodies()).toStrictEqual([
      {
        addresses: [],
        name: "activity:1",
        network: "OPT_SEPOLIA",
        webhook_type: "ADDRESS_ACTIVITY",
        webhook_url: "https://example.com/activity",
      },
      {
        addresses: [],
        name: "activity:1",
        network: chain.alchemyNetwork,
        webhook_type: "ADDRESS_ACTIVITY",
        webhook_url: "https://example.com/activity",
      },
    ]);
  });

  it("deletes webhooks", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response())
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
    const alchemy = createAlchemy("key");

    await alchemy.deleteWebhook("stale");
    await expect(alchemy.deleteWebhook("stale")).rejects.toStrictEqual(new ServiceError("Alchemy", 503, "unavailable"));

    expect(fetch).toHaveBeenNthCalledWith(1, "https://dashboard.alchemy.com/api/delete-webhook?webhook_id=stale", {
      headers: { "Content-Type": "application/json", "X-Alchemy-Token": "key" },
      method: "DELETE",
    });
  });

  it("lists paginated webhook addresses", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      Promise.resolve(Response.json({ data: [account], pagination: { cursors: { after: "next" }, total_count: 1 } })),
    );
    const alchemy = createAlchemy("key");

    await expect(alchemy.getWebhookAddresses("activity")).resolves.toStrictEqual({
      data: [account],
      pagination: { cursors: { after: "next" }, total_count: 1 },
    });
    await alchemy.getWebhookAddresses("activity", "cursor");

    expect(fetch).toHaveBeenNthCalledWith(
      1,
      "https://dashboard.alchemy.com/api/webhook-addresses?webhook_id=activity&limit=100",
      { headers: { "Content-Type": "application/json", "X-Alchemy-Token": "key" } },
    );
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      "https://dashboard.alchemy.com/api/webhook-addresses?webhook_id=activity&limit=100&after=cursor",
      { headers: { "Content-Type": "application/json", "X-Alchemy-Token": "key" } },
    );
  });

  it("retries failed address reads", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(Response.json({ data: [account], pagination: { cursors: {}, total_count: 1 } }));

    await expect(createAlchemy("key").getWebhookAddresses("activity")).resolves.toStrictEqual({
      data: [account],
      pagination: { cursors: {}, total_count: 1 },
    });

    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("fails when alchemy cannot read addresses", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(() => Promise.resolve(new Response("failed", { status: 500 })));

    await expect(createAlchemy("key").getWebhookAddresses("activity")).rejects.toStrictEqual(
      new ServiceError("Alchemy", 500, "failed"),
    );

    expect(fetch).toHaveBeenCalledTimes(11);
  });

  it("activates webhooks", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));

    await createAlchemy("key").setWebhookActive("activity", true);

    expect(fetch).toHaveBeenCalledExactlyOnceWith("https://dashboard.alchemy.com/api/update-webhook", {
      body: JSON.stringify({ webhook_id: "activity", is_active: true }),
      headers: { "Content-Type": "application/json", "X-Alchemy-Token": "key" },
      method: "PUT",
    });
  });

  it.each([
    [
      "create",
      (alchemy: ReturnType<typeof createAlchemy>) =>
        alchemy.createWebhook({
          addresses: [],
          name: "activity:1",
          webhook_type: "ADDRESS_ACTIVITY",
          webhook_url: "https://example.com",
        }),
    ],
    ["activation", (alchemy: ReturnType<typeof createAlchemy>) => alchemy.setWebhookActive("activity", true)],
  ])("fails rejected %s requests", async (_, request) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("failed", { status: 500 }));

    await expect(request(createAlchemy("key"))).rejects.toBeInstanceOf(ServiceError);
  });
});

function bodies() {
  return vi.mocked(fetch).mock.calls.map(([, init]) => {
    if (!init || typeof init.body !== "string") throw new Error("missing body");
    return JSON.parse(init.body) as unknown;
  });
}

function webhook(id: string, current = chain.alchemyNetwork, active = true) {
  return {
    id,
    is_active: active,
    network: current,
    signing_key: `${id}-key`,
    webhook_type: "ADDRESS_ACTIVITY" as const,
    webhook_url: "https://example.com/activity",
  };
}
