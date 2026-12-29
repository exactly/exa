import { brand, description, ip, object, optional, pipe, safeParse, string, transform } from "valibot";

import type { InferOutput, ObjectEntries } from "valibot";

export const IPAddress = pipe(string(), ip(), brand("IPAddress"));
export type IPAddress = InferOutput<typeof IPAddress>;

export default function clientIP<const E extends ObjectEntries>(entries: E) {
  return pipe(
    object({
      ...entries,
      "client-ip": optional(pipe(string(), description("Set by the ingress, not by clients."))),
    }),
    transform(({ "client-ip": address, ...headers }) => {
      const result = safeParse(IPAddress, address);
      return { ...headers, ip: result.success ? result.output : undefined };
    }),
  );
}
