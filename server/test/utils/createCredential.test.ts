import { customer } from "../mocks/sardine";
import "../mocks/sentry";

import { captureException } from "@sentry/node";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { zeroAddress } from "viem";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { exaAccountFactoryAddress } from "@exactly/common/generated/chain";
import { business } from "@exactly/common/tenants";

import database, { credentials } from "../../database";
import createCredentialFactory from "../../utils/createCredential";
import redis from "../../utils/redis";
import createSardine from "../../utils/sardine";
import createSubscribe from "../../workers/subscribe/queue";

const credentialId = "0x1234567890123456789012345678901234567888";
const subscribe = createSubscribe(redis);
const enqueue = vi.fn(subscribe.enqueue);
const signIn = vi.fn<(c: unknown, id: string) => Promise<Date>>().mockResolvedValue(new Date(Date.now() + 60_000));
const segment = { close: vi.fn<() => Promise<void>>().mockResolvedValue(), identify: vi.fn(), track: vi.fn() };

afterAll(async () => {
  await database.delete(credentials).where(eq(credentials.id, credentialId));
  await subscribe.close();
});

describe("createCredential", () => {
  beforeEach(async () => {
    await database.delete(credentials).where(eq(credentials.id, credentialId));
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
    expect(signIn).toHaveBeenCalledExactlyOnceWith(expect.anything(), credentialId);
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
    expect(signIn).toHaveBeenCalledExactlyOnceWith(expect.anything(), credentialId);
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

  it("removes the credential when sign-in fails", async () => {
    signIn.mockRejectedValueOnce(new Error("session down"));

    const response = await request();

    expect(response.status).toBe(500);
    await expect(
      database.query.credentials.findFirst({ where: eq(credentials.id, credentialId), columns: { id: true } }),
    ).resolves.toBeUndefined();
    expect(customer).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(segment.identify).not.toHaveBeenCalled();
    expect(segment.track).not.toHaveBeenCalled();
    expect(vi.mocked(captureException)).not.toHaveBeenCalled();
  });

  it("reports the cleanup failure and keeps the sign-in error", async () => {
    const error = new Error("session down");
    const cleanup = new Error("cleanup down");
    signIn.mockRejectedValueOnce(error);
    const remove = vi
      .spyOn(database, "delete")
      .mockReturnValueOnce({ where: () => Promise.reject(cleanup) } as unknown as ReturnType<typeof database.delete>);
    const failed = Promise.withResolvers<unknown>();

    const response = await request(undefined, (thrown) => failed.resolve(thrown));

    expect(response.status).toBe(500);
    await expect(failed.promise).resolves.toBe(error);
    expect(remove).toHaveBeenCalledExactlyOnceWith(credentials);
    expect(vi.mocked(captureException)).toHaveBeenCalledExactlyOnceWith(cleanup, { level: "error" });
    expect(customer).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });
});

function request(
  options?: Parameters<ReturnType<typeof createCredentialFactory>>[2],
  onError?: (error: unknown) => void,
) {
  return new Hono()
    .onError((error, c) => {
      onError?.(error);
      return c.body(null, 500);
    })
    .post("/", async (c) => {
      await createCredentialFactory({
        database,
        redis,
        sardine: createSardine("sardine", "https://api.sardine.ai"),
        segment,
        signIn,
        subscribe: { ...subscribe, enqueue },
      })(c, credentialId, options);
      return c.body(null);
    })
    .request("/", { method: "POST" });
}
