import { parse, string } from "valibot";
import { afterEach, describe, expect, it, vi } from "vitest";

async function load(service?: string) {
  if (service) vi.stubEnv("K_SERVICE", service);
  vi.resetModules();
  const { default: clientIP } = await import("../../utils/clientIP");
  return clientIP({ origin: string() });
}

describe("client ip", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each([
    [undefined, { "do-connecting-ip": "203.0.113.42" }, "203.0.113.42"],
    [undefined, { "do-connecting-ip": "203.0.113.42", "x-forwarded-for": "203.0.113.7" }, "203.0.113.42"],
    [undefined, { "x-forwarded-for": "203.0.113.7" }, undefined],
    [undefined, { "do-connecting-ip": "not-an-ip" }, undefined],
    ["api", { "x-forwarded-for": "203.0.113.7,198.51.100.1" }, "203.0.113.7"],
    ["api", { "x-forwarded-for": "1.2.3.4, 203.0.113.7, 198.51.100.1" }, "203.0.113.7"],
    ["api", { "x-forwarded-for": "unknown, 1.2.3.4, 203.0.113.7, 198.51.100.1" }, "203.0.113.7"],
    ["api", { "x-forwarded-for": "1.2.3.4, 2001:db8::7, 2001:db8::1" }, "2001:db8::7"],
    ["api", { "x-forwarded-for": "203.0.113.7" }, undefined],
    ["api", { "do-connecting-ip": "203.0.113.42", "x-forwarded-for": "203.0.113.7, 198.51.100.1" }, "203.0.113.7"],
    ["api", { "do-connecting-ip": "203.0.113.42" }, undefined],
    ["api", { "x-forwarded-for": "203.0.113.7, not-an-ip, 198.51.100.1" }, undefined],
  ])("reads the client ip on service %s from %j", async (service, headers, ip) => {
    const schema = await load(service);

    expect(parse(schema, { origin: "https://web.exactly.app", ...headers })).toStrictEqual({
      origin: "https://web.exactly.app",
      ip,
    });
  });
});
