import { env } from "node:process";
import { brand, description, ip, object, optional, pipe, safeParse, string, transform } from "valibot";

import type { InferOutput, ObjectEntries } from "valibot";

export const IPAddress = pipe(string(), ip(), brand("IPAddress"));
export type IPAddress = InferOutput<typeof IPAddress>;

const cloudRun = env.K_SERVICE !== undefined;

export default function clientIP<const E extends ObjectEntries>(entries: E) {
  return pipe(
    object({
      ...entries,
      "do-connecting-ip": optional(pipe(string(), description("Set by the ingress, not by clients."))),
      "x-forwarded-for": optional(pipe(string(), description("Set by the ingress, not by clients."))),
    }),
    transform(({ "do-connecting-ip": connecting, "x-forwarded-for": forwarded, ...headers }) => {
      const address = safeParse(IPAddress, cloudRun ? forwarded?.split(",").at(-1)?.trim() : connecting);
      return { ...headers, ip: address.success ? address.output : undefined };
    }),
  );
}
