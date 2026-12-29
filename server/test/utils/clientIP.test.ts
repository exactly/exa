import { parse, string } from "valibot";
import { describe, expect, it } from "vitest";

import clientIP from "../../utils/clientIP";

describe("client ip", () => {
  it.each([
    [{ "client-ip": "203.0.113.7" }, "203.0.113.7"],
    [{ "client-ip": "2001:db8::7" }, "2001:db8::7"],
    [{ "client-ip": "203.0.113.7", "x-forwarded-for": "1.2.3.4, 198.51.100.1" }, "203.0.113.7"],
    [{ "client-ip": "not-an-ip" }, undefined],
    [{ "client-ip": "1.2.3.4, 203.0.113.7" }, undefined],
    [{ "client-ip": "" }, undefined],
    [{ "x-forwarded-for": "203.0.113.7, 198.51.100.1" }, undefined],
    [{}, undefined],
  ])("reads the client ip from %j", (headers, ip) => {
    expect(parse(clientIP({ origin: string() }), { origin: "https://web.exactly.app", ...headers })).toStrictEqual({
      origin: "https://web.exactly.app",
      ip,
    });
  });
});
