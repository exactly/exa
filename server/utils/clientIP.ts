import { brand, ip, pipe, string } from "valibot";

import type { InferOutput } from "valibot";

export const IPAddress = pipe(string(), ip(), brand("IPAddress"));
export type IPAddress = InferOutput<typeof IPAddress>;
