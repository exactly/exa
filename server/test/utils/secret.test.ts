import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { createRequire } from "node:module";
import { env } from "node:process";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);

const mocks = vi.hoisted(() => ({
  accessSecretVersion:
    vi.fn<(request: { name: string }, options: { timeout: number }) => Promise<[{ payload?: { data?: Buffer } }]>>(),
  close: vi.fn<() => Promise<void>>(),
  getProjectId: vi.fn<() => Promise<string>>(),
  instances: [] as object[],
}));

vi.mock("@google-cloud/secret-manager", () => ({
  SecretManagerServiceClient: class {
    accessSecretVersion = mocks.accessSecretVersion;

    close = mocks.close;

    getProjectId = mocks.getProjectId;

    constructor() {
      mocks.instances.push(this);
    }
  },
}));

const secrets = new SecretManagerServiceClient();

afterAll(async () => {
  await secrets.close();
});

describe("secret", () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.accessSecretVersion.mockReset().mockResolvedValue([{ payload: { data: Buffer.from("secret-value") } }]);
    mocks.close.mockReset().mockResolvedValue();
    mocks.getProjectId.mockReset().mockResolvedValue("exa-test");
    delete env.APP_DOMAIN;
    env.APP_STACK = "sandbox";
    delete env.EXPO_PUBLIC_DOMAIN;
    delete env.EXPO_PUBLIC_STACK;
  });

  it("loads secret manager values through adc project detection and app stack", async () => {
    await expect((await load())("redis-url")).resolves.toBe("secret-value");

    expect(mocks.getProjectId).toHaveBeenCalledTimes(1);
    expect(mocks.instances).toStrictEqual([secrets]);
    expect(mocks.accessSecretVersion).toHaveBeenCalledWith(
      { name: "projects/exa-test/secrets/sandbox-redis-url/versions/latest" },
      { timeout: 240_000 },
    );
    expect(mocks.close).not.toHaveBeenCalled();
  });

  it("loads production stack secrets", async () => {
    env.APP_STACK = "production";

    const secret = await load();
    await secret("account-alchemy-webhooks-key");

    expect(mocks.accessSecretVersion).toHaveBeenCalledWith(
      { name: "projects/exa-test/secrets/production-account-alchemy-webhooks-key/versions/latest" },
      { timeout: 240_000 },
    );
  });

  it("loads preview stack secrets", async () => {
    env.APP_STACK = "preview";

    const secret = await load();
    await secret("redis-url");

    expect(mocks.accessSecretVersion).toHaveBeenCalledWith(
      { name: "projects/exa-test/secrets/preview-redis-url/versions/latest" },
      { timeout: 240_000 },
    );
  });

  it("loads public stack secrets before app stack secrets", async () => {
    env.APP_STACK = "sandbox";
    env.EXPO_PUBLIC_STACK = "preview";

    const secret = await load();
    await secret("redis-url");

    expect(mocks.accessSecretVersion).toHaveBeenCalledWith(
      { name: "projects/exa-test/secrets/preview-redis-url/versions/latest" },
      { timeout: 240_000 },
    );
  });

  it("loads legacy domain fallback secrets", async () => {
    delete env.APP_STACK;
    env.APP_DOMAIN = "web.exactly.app";

    const secret = await load();
    await secret("redis-url");

    expect(mocks.accessSecretVersion).toHaveBeenCalledWith(
      { name: "projects/exa-test/secrets/production-redis-url/versions/latest" },
      { timeout: 240_000 },
    );
  });

  it("loads domain stack secrets", async () => {
    delete env.APP_STACK;
    env.APP_DOMAIN = "base.exactly.app";

    const secret = await load();
    await secret("redis-url");

    expect(mocks.accessSecretVersion).toHaveBeenCalledWith(
      { name: "projects/exa-test/secrets/base-redis-url/versions/latest" },
      { timeout: 240_000 },
    );
  });

  it("fails on missing secret payloads", async () => {
    mocks.accessSecretVersion.mockResolvedValueOnce([{}]);

    const secret = await load();
    await expect(secret("redis-url")).rejects.toThrow("missing secret redis-url");
  });

  it("fails when legacy domain fallback is not stack shaped", async () => {
    delete env.APP_STACK;
    env.APP_DOMAIN = "api.sandbox.exactly.app";

    await expect(load()).rejects.toThrow("missing app stack");
    expect(mocks.accessSecretVersion).not.toHaveBeenCalled();
  });
});

async function load() {
  Reflect.deleteProperty(require.cache, require.resolve("@exactly/common/domain"));
  Reflect.deleteProperty(require.cache, require.resolve("@exactly/common/stack"));
  const current = await import("../../utils/secret");
  return (name: string) => current.default(name, secrets);
}
