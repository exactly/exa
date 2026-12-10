import type { Address } from "@exactly/common/validation";

export const name = "convert";
export const attempts = 7 * 24;
export const retryDelay = 60 * 60_000;

export type Job = {
  account: Address;
  amount?: string;
  asset: string;
  id: string;
  kind: "deposit" | "order";
  sentryBaggage?: string;
  sentryTrace?: string;
  userNumberId: string;
};
