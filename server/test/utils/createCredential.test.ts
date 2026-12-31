import { customer } from "../mocks/sardine";
import "../mocks/sentry";

import { captureException } from "@sentry/node";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { zeroAddress } from "viem";
import { afterAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { exaAccountFactoryAddress } from "@exactly/common/generated/chain";
import { business } from "@exactly/common/tenants";

import database, { credentials, users } from "../../database";
import createBetterAuth from "../../utils/auth";
import createCredentialFactory from "../../utils/createCredential";
import redis from "../../utils/redis";
import createSardine from "../../utils/sardine";
import createSubscribe from "../../workers/subscribe/queue";

vi.mock("hono/cookie", () => ({ getCookie: vi.fn(), setSignedCookie: vi.fn() }));

const credentialId = "0x1234567890123456789012345678901234567888";
const subscribe = createSubscribe(redis);
const enqueue = vi.fn(subscribe.enqueue);
const segment = { close: vi.fn<() => Promise<void>>().mockResolvedValue(), identify: vi.fn(), track: vi.fn() };

afterAll(async () => {
  await database.delete(credentials).where(eq(credentials.id, credentialId));
  await subscribe.close();
});

describe("createCredential", () => {
  beforeEach(async () => {
    await database.delete(credentials).where(eq(credentials.id, credentialId));
  });

  it("keeps no credential when the session fails", async () => {
    const email = `${credentialId.toLowerCase()}@siwe.placeholder.invalid`;
    await database.insert(users).values({ id: "taken", name: "taken", email });
    onTestFinished(async () => {
      await database.delete(users).where(eq(users.id, "taken"));
    });

    const response = await request();

    expect(response.status).toBe(500);
    await expect(response.text()).resolves.toBe("Internal Server Error");
    expect(captureException).not.toHaveBeenCalled();
    await expect(
      database.query.credentials.findFirst({ where: eq(credentials.id, credentialId) }),
    ).resolves.toBeUndefined();
    expect(enqueue).not.toHaveBeenCalled();
    expect(customer).not.toHaveBeenCalled();
    expect(segment.identify).not.toHaveBeenCalled();
    expect(segment.track).not.toHaveBeenCalled();
  });

  it("creates a credential and enqueues account subscription", async () => {
    const pending = Symbol("pending");
    const deferred = Promise.withResolvers<undefined>();
    enqueue.mockImplementationOnce(async (account) => {
      await deferred.promise;
      return subscribe.enqueue(account);
    });
    const response = request();

    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledOnce());
    expect(await Promise.race([response, Promise.resolve(pending)])).toBe(pending);
    deferred.resolve(undefined); // eslint-disable-line unicorn/no-useless-undefined -- actually required

    const result = await response;
    expect(result.status).toBe(200);
    const row = await database.query.credentials.findFirst({
      where: eq(credentials.id, credentialId),
      columns: { account: true, factory: true, id: true, source: true },
    });
    if (!row) throw new Error("missing credential");
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(row.account);
    await expect(enqueue.mock.results[0]?.value).resolves.toBeUndefined();
    expect(row).toStrictEqual({
      account: row.account,
      factory: exaAccountFactoryAddress,
      id: credentialId,
      source: null,
    });
    expect(segment.track).toHaveBeenCalledExactlyOnceWith({
      userId: row.account,
      event: "AccountCreated",
      properties: { source: null, tenant: "personal" },
    });
    expect(vi.mocked(captureException)).not.toHaveBeenCalled();
  });

  it("tracks the source and tenant of a business account", async () => {
    const response = await request({ salt: business, source: "partner" });

    expect(response.status).toBe(200);
    const row = await database.query.credentials.findFirst({
      where: eq(credentials.id, credentialId),
      columns: { account: true, salt: true, source: true },
    });
    if (!row) throw new Error("missing credential");
    expect(row).toStrictEqual({ account: row.account, salt: business, source: "partner" });
    expect(segment.identify).toHaveBeenCalledExactlyOnceWith(row.account, business);
    expect(segment.track).toHaveBeenCalledExactlyOnceWith({
      userId: row.account,
      event: "AccountCreated",
      properties: { source: "partner", tenant: "business" },
    });
    expect(vi.mocked(captureException)).not.toHaveBeenCalled();
  });

  it("keeps the credential when account subscription fails", async () => {
    enqueue.mockRejectedValueOnce(new Error("subscription failed"));

    const response = await request();

    expect(response.status).toBe(200);
    const row = await database.query.credentials.findFirst({
      where: eq(credentials.id, credentialId),
      columns: { account: true },
    });
    if (!row) throw new Error("missing credential");
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(row.account);
    expect(segment.identify).toHaveBeenCalledExactlyOnceWith(row.account, zeroAddress);
    expect(vi.mocked(captureException)).not.toHaveBeenCalled();
  });

  it("keeps the credential when the sardine session write fails", async () => {
    const error = new Error("redis down");
    vi.spyOn(redis, "set").mockRejectedValueOnce(error);

    const response = await request();

    expect(response.status).toBe(200);
    await expect(
      database.query.credentials.findFirst({ where: eq(credentials.id, credentialId), columns: { id: true } }),
    ).resolves.toStrictEqual({ id: credentialId });
    expect(vi.mocked(captureException)).toHaveBeenCalledExactlyOnceWith(error, { level: "error" });
  });
});

function request(options?: Parameters<ReturnType<typeof createCredentialFactory>>[2]) {
  return new Hono()
    .post("/", async (c) => {
      await createCredentialFactory({
        betterAuth: createBetterAuth(database, "secret"),
        database,
        redis,
        sardine: createSardine("sardine", "https://api.sardine.ai"),
        segment,
        subscribe: { ...subscribe, enqueue },
      })(c, credentialId, options);
      return c.body(null);
    })
    .request("/", { method: "POST" });
}
