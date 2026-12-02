import { parse } from "valibot";
import { padHex } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";

import chain from "@exactly/common/generated/chain";
import { Address } from "@exactly/common/validation";

import createAlchemy, { activityChain } from "../../utils/alchemy";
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

  it("lists and finds the active webhook for the compiled network", async () => {
    const hooks = [
      webhook("inactive", chain.alchemyNetwork, false),
      webhook("other", "ETH_MAINNET"),
      webhook("unknown", "BNB_TESTNET"),
      { ...webhook("mined"), webhook_type: "MINED_TRANSACTION" },
      { ...webhook("graphql"), webhook_type: "GRAPHQL" as const },
      webhook("activity"),
    ];
    vi.spyOn(globalThis, "fetch").mockImplementation(() => Promise.resolve(Response.json({ data: hooks })));
    const alchemy = createAlchemy("key");

    await expect(alchemy.getWebhooks()).resolves.toStrictEqual(hooks);
    await expect(alchemy.findWebhook(({ webhook_type }) => webhook_type === "ADDRESS_ACTIVITY")).resolves.toStrictEqual(
      webhook("activity"),
    );

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenNthCalledWith(1, "https://dashboard.alchemy.com/api/team-webhooks", {
      headers: { "Content-Type": "application/json", "X-Alchemy-Token": "key" },
    });
  });

  it("finds the active webhook for an explicit network", async () => {
    const hooks = [
      webhook("compiled"),
      webhook("inactive", "OPT_SEPOLIA", false),
      { ...webhook("graphql", "OPT_SEPOLIA"), webhook_type: "GRAPHQL" as const },
      webhook("explicit", "OPT_SEPOLIA"),
    ];
    vi.spyOn(globalThis, "fetch").mockImplementation(() => Promise.resolve(Response.json({ data: hooks })));
    const alchemy = createAlchemy("key");

    await expect(alchemy.findWebhook(activity, "OPT_SEPOLIA")).resolves.toStrictEqual(
      webhook("explicit", "OPT_SEPOLIA"),
    );
    await expect(alchemy.findWebhook(activity)).resolves.toStrictEqual(webhook("compiled"));
    await expect(alchemy.findWebhook(activity, "BNB_TESTNET")).resolves.toBeUndefined();

    expect(fetch).toHaveBeenCalledTimes(3);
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
      network: "OPT_SEPOLIA",
      webhook_type: "ADDRESS_ACTIVITY",
      webhook_url: "https://example.com/activity",
    });
    await alchemy.createWebhook({
      addresses: [],
      webhook_type: "ADDRESS_ACTIVITY",
      webhook_url: "https://example.com/activity",
    });

    expect(bodies()).toStrictEqual([
      {
        addresses: [],
        network: "OPT_SEPOLIA",
        webhook_type: "ADDRESS_ACTIVITY",
        webhook_url: "https://example.com/activity",
      },
      {
        addresses: [],
        network: chain.alchemyNetwork,
        webhook_type: "ADDRESS_ACTIVITY",
        webhook_url: "https://example.com/activity",
      },
    ]);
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
        alchemy.createWebhook({ addresses: [], webhook_type: "ADDRESS_ACTIVITY", webhook_url: "https://example.com" }),
    ],
    ["addresses", (alchemy: ReturnType<typeof createAlchemy>) => alchemy.getWebhookAddresses("activity")],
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

function activity({ webhook_type }: { webhook_type: string }) {
  return webhook_type === "ADDRESS_ACTIVITY";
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
